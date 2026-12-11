import { cpSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));

// The stand patches its own entrypoint and driver. Only test helpers run inside it.
export function copyMechanism(root) {
  const target = path.join(root, 'mechanism');
  for (const name of ['bin', 'dist', 'lib', 'models', 'schemas', 'skills', 'scripts', 'package.json'])
    cpSync(path.join(packageRoot, name), path.join(target, name), { recursive: true });
  const helpers = path.join(packageRoot, 'test');
  cpSync(helpers, path.join(target, 'test'), {
    recursive: true,
    filter: (file) => file === helpers || (file.endsWith('.mjs') && !file.endsWith('.test.mjs')),
  });
  symlinkSync(path.join(packageRoot, 'node_modules'), path.join(target, 'node_modules'), 'dir');
  return target;
}

export function observeStand(child) {
  const run = { child, out: '', exit: null };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      run.out += chunk;
    });
  }
  run.done = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      run.closedAt = Date.now();
      run.exit = { code, signal };
      resolve(run.exit);
    });
  });
  run.wait = (timeoutMs) => Promise.race([run.done, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  return run;
}
