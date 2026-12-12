import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../scripts/build.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));

export async function relocatedHost(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pb-bb-packaged-core-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, 'source'),
    isolated = path.join(root, 'isolated');
  cpSync(source, copy, {
    recursive: true,
    filter: (file) => !['node_modules', '.runtime', '.test-build', 'dist'].includes(path.basename(file)),
  });
  symlinkSync(path.join(source, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  const receipt = await build(copy);
  mkdirSync(isolated);
  const artifact = path.join(isolated, 'host.mjs');
  cpSync(path.join(copy, receipt.installationDirectory, 'dist/host.js'), artifact);
  rmSync(copy, { recursive: true, force: true });
  const entry = (await import(pathToFileURL(artifact).href)).default;
  return { root, isolated, entry, receipt };
}
