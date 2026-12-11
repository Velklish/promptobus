import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cli, leadFixture } from './lead-cli.mjs';
import { THREAD_DELAY_VAR } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { taskExists } from '../lib/store.js';
import { participantCodexHome } from '../lib/driver-codex.js';
import { holderLogFile, pidAlive, sessionFile } from '../lib/codex-session.js';
for (const [index, title] of ['Original root', 'Different root'].entries()) {
  test(`${title}: retry waits for both unbound processes to exit before reusing the home`, async (t) => {
    const task = `lead-unbound-t20261001-00000${index + 1}`;
    const { host, env, root, sessions, start, run } = await leadFixture(
      t,
      task,
      '# Original root\nKeep its holder isolated.\n',
    );
    const launcher = spawn(process.execPath, [cli, ...start], {
      cwd: root,
      env: { ...env, [THREAD_DELAY_VAR]: '3000' },
      stdio: 'ignore',
    });
    const completion = new Promise((resolve) => launcher.once('exit', resolve));
    let retained;
    try {
      retained = await waitFor(
        () => {
          const record = sessions().find((record) => pidAlive(record.holderPid));
          if (!record || !existsSync(holderLogFile(record.ref, env))) return null;
          const appPid = Number(
            readFileSync(holderLogFile(record.ref, env), 'utf8').match(/app-server pid (\d+)/)?.[1],
          );
          return pidAlive(appPid) ? { ...record, appPid } : null;
        },
        { timeoutMs: 10000 },
      );

      assert.ok(retained, 'expected a detached holder with a live app-server');
      assert.equal(taskExists(host.promptobusHome(), task), false);
    } finally {
      launcher.kill('SIGKILL');
      await completion;
    }
    const privateHome = participantCodexHome({ task, address: 'orchestrator' }, env);
    const file = sessionFile(retained.ref, env);
    const original = JSON.parse(readFileSync(file, 'utf8'));
    const authFile = path.join(privateHome, 'auth.json');
    const auth = readFileSync(authFile, 'utf8');
    const retryArgs = [cli, ...start, '--title', title];
    const retry = run(retryArgs, 20000);
    assert.equal(retry.status, 1, retry.output);
    assert.match(retry.output, /live unbound Codex root/);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    for (const key of ['ref', 'launchId', 'launcherPid', 'holderPid', 'codexHome', 'prompt', 'startedAt'])
      assert.equal(after[key], original[key], key);
    assert.equal(readFileSync(authFile, 'utf8'), auth);
    assert.ok(pidAlive(retained.holderPid));
    assert.ok(pidAlive(retained.appPid));
    assert.equal(sessions().length, 1);

    process.kill(retained.appPid, 'SIGKILL');
    assert.ok(await waitFor(() => !pidAlive(retained.appPid) && !pidAlive(retained.holderPid), { timeoutMs: 10000 }));
    const replacement = run(retryArgs, 30000);
    assert.equal(replacement.status, 0, replacement.output);
    assert.ok(taskExists(host.promptobusHome(), task));
    assert.ok(existsSync(privateHome));
    const records = sessions();
    assert.equal(records.length, 1);
    assert.notEqual(records[0].launchId, original.launchId);
  });
}
