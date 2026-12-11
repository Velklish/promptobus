import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before } from 'node:test';
import { ownedServiceFixture } from './sandbox.mjs';
import { codexLeadFixture } from './lead-fixture.mjs';
import { hostOf } from '../lib/host.js';
import { pidAlive, registrySessions } from '../lib/codex-session.js';
import { codexDriver } from '../lib/driver-codex.js';

export const cli = path.resolve('bin/promptobus.js');

// One service per file. Each scenario still owns its registry, task and working directory.
let service;
before(() => {
  service = ownedServiceFixture();
});
after(() => service.restore());

export async function leadFixture(t, task, assignment) {
  const fixture = await codexLeadFixture();
  const { root, harness, env } = fixture;
  const sessions = () => registrySessions(env).filter((record) => record.task === task);
  t.after(async () => {
    try {
      for (const record of sessions()) {
        if (pidAlive(record.holderPid) || pidAlive(record.appPid)) await codexDriver.stop(record.ref);
      }
    } finally {
      harness.restore();
    }
  });
  const brief = path.join(root, 'brief.md');
  if (assignment) writeFileSync(brief, assignment);
  const start = ['lead', '--permission-mode', 'full-access', '--brief', brief, '--task', task];
  const resume = ['lead', '--resume', '--task', task];
  function run(args, timeout, extra = {}) {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout,
    });
    if (result.error) throw result.error;
    return { ...result, output: result.stdout + result.stderr };
  }
  return { ...fixture, host: hostOf(root), sessions, brief, start, resume, run };
}

// Exit the launcher immediately after detaching the instrumented holder.
export function exitAfterFork(root, preload, pidFile) {
  const launcher = path.join(root, 'fork-exit.mjs');
  writeFileSync(
    launcher,
    `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (bin, argv, options) => {
  if (!argv?.[0]?.endsWith('/codex-hold.js')) return original(bin, argv, options);
  const child = original(bin, ['--import', ${JSON.stringify(pathToFileURL(preload).href)}, ...argv], options);
  const marker = ${JSON.stringify(pidFile)};
  if (marker) fs.writeFileSync(marker, String(child.pid));
  process.exit(0);
};
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(cli).href)});
`,
  );
  return launcher;
}
