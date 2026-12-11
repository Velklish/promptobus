import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cli, exitAfterFork, leadFixture } from './lead-cli.mjs';
import { scheduled, receipt } from './fixture-order.mjs';
import { THREAD_DELAY_VAR } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { codexDriver } from '../lib/driver-codex.js';
import { dropSession, pidAlive, sessionFile, sessionKey, sessionsDir, writeSession } from '../lib/codex-session.js';
for (const [index, title] of ['Original cleanup scope', 'Different cleanup scope'].entries()) {
  test(title + ': stale cleanup excludes holder acquisition across the transition lock', async (t) => {
    const task = `lead-cleanup-t20261001-00000${index + 1}`;

    const { root, env, start, run, sessions } = await leadFixture(
      t,
      task,
      '# Original cleanup scope\nPreserve exactly one native owner.\n',
    );
    const release = path.join(root, `release-${index}`),
      nativeStarted = path.join(root, `native-${index}`);
    const pidFile = path.join(root, `pid-${index}`);
    const oldAppFile = path.join(root, `old-app-${index}`);
    const attempt = path.join(root, `transition-attempt-${index}`);
    const poised = path.join(root, `before-transition-${index}`);
    const resumed = path.join(root, `cleanup-resumed-${index}`);
    const target = path.join(root, `transition-path-${index}`);
    const late = scheduled('late-contender');
    const schedule = JSON.stringify({ attempt, poised, resumed, target, late });
    const helpers = JSON.stringify(new URL('./fixture-transition-order.mjs', import.meta.url).href);
    const delayed = path.join(root, `delayed-${index}.mjs`);
    writeFileSync(
      delayed,
      `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const deadline = Date.now() + 15000;
while (!fs.existsSync(${JSON.stringify(release)})) {
  if (Date.now() >= deadline) throw new Error('old holder never released');
  await new Promise(resolve => setTimeout(resolve, 5));
}
(await import(${helpers})).instrumentContender(${schedule});
const original = cp.spawn;
cp.spawn = (...args) => {
  fs.writeFileSync(${JSON.stringify(nativeStarted)}, String(process.pid));
  const child = original(...args);
  if (child.pid) fs.writeFileSync(${JSON.stringify(oldAppFile)}, String(child.pid));
  return child;
};
syncBuiltinESMExports();
`,
    );
    const launcher = exitAfterFork(root, delayed, pidFile);
    try {
      const launched = run([launcher, ...start], 15000);
      assert.equal(launched.status, 0, launched.output);
      assert.ok(await waitFor(() => existsSync(pidFile), { timeoutMs: 10000 }));
      const [original] = sessions();
      assert.equal(original.holderPid, null);
      assert.equal(existsSync(nativeStarted), false);
      const lock = path.join(sessionsDir(env), `${sessionKey(original.ref)}.lock`);
      writeFileSync(target, path.join(sessionsDir(env), `${sessionKey(original.ref)}.transition`));
      const retryScript = path.join(root, `retry-${index}.mjs`);
      writeFileSync(
        retryScript,
        `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readFileSync;
const { awaitContender, recordObservation } = await import(${helpers});
let released = false;
fs.readFileSync = (...args) => {
  try { return original(...args); }
  catch (error) {
    if (!released && String(args[0]) === ${JSON.stringify(lock)} && error.code === 'ENOENT') {
      released = true;
      fs.writeFileSync(${JSON.stringify(release)}, 'start old holder after liveness read');
      awaitContender(${schedule});
      ${late ? 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);' : ''}
      recordObservation(${schedule}, ${JSON.stringify(nativeStarted)});
    }
    throw error;
  }
};
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(cli).href)});
`,
      );

      const retried = run([retryScript, ...start, '--title', title], 30000, { [THREAD_DELAY_VAR]: '500' });
      assert.equal(retried.status, 0, retried.output);
      const records = sessions();
      assert.equal(records.length, 1);
      const [current] = records;
      const keys = {
        original: sessionKey(original.ref),
        retry: sessionKey(current.ref),
        oldRef: original.ref,
        retryRef: current.ref,
      };

      assert.equal(current.task, original.task);
      assert.equal(current.address, original.address);
      assert.equal(original.ref === current.ref, index === 0);
      assert.equal(keys.original === keys.retry, index === 0);
      const snapshot = existsSync(resumed) && JSON.parse(readFileSync(resumed, 'utf8'));
      const tried = await waitFor(() => existsSync(attempt), { timeoutMs: 4000 });
      receipt('cleanup observation', { title, keys, snapshot, firstAttempt: tried && readFileSync(attempt, 'utf8') });

      assert.ok(tried, 'contender never attempted the transition');
      assert.ok(snapshot, 'missing cleanup observation');
      assert.equal(snapshot.native, false);
      assert.equal(snapshot.attempt, late ? null : 'EEXIST');
      const contenderPid = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(await waitFor(() => !pidAlive(contenderPid), { timeoutMs: 4000 }), String(contenderPid));
      assert.equal(existsSync(nativeStarted), false);
      assert.notEqual(current.launchId, original.launchId);
      assert.ok(current.threadId);
      assert.ok(pidAlive(current.holderPid));
    } finally {
      const [current] = sessions();
      const oldPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
      const oldApp = existsSync(oldAppFile) ? Number(readFileSync(oldAppFile, 'utf8')) : null;
      const pids = [oldPid, oldApp, current?.holderPid, current?.appPid];
      try {
        if (current?.holderPid) await codexDriver.stop(current.ref, { timeoutMs: 3000 });
      } finally {
        for (const pid of pids) {
          if (pidAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {}
          }
        }
        const gone = await waitFor(() => pids.every((pid) => !pidAlive(pid)), { timeoutMs: 4000 });
        receipt('owned cleanup processes exited', { title, pids, gone });

        assert.ok(gone, 'fixture holders still live');
      }
    }
  });
}
test('late native exit preserves the replacement record, holder lock and socket', async (t) => {
  const callbackTask = 'lead-cleanup-t20261001-000003';

  const { env, run, start, sessions } = await leadFixture(
    t,
    callbackTask,
    '# Callback ownership\nKeep replacement records and sidecars unchanged.\n',
  );
  const launch = run([cli, ...start], 15000);
  assert.equal(launch.status, 0, launch.output);
  const [callbackRecord] = sessions();
  assert.ok(pidAlive(callbackRecord.appPid));
  await t.test('live root protects dead siblings sharing its private home', () => {
    const deadSibling = {
      ...callbackRecord,
      ref: '000-dead-sibling',
      launchId: 'dead-sibling',
      holderPid: null,
      appPid: null,
    };
    writeSession(deadSibling, env);
    const deadBytes = readFileSync(sessionFile(deadSibling.ref, env), 'utf8');
    const liveAuth = readFileSync(path.join(callbackRecord.codexHome, 'auth.json'), 'utf8');

    assert.throws(
      () => codexDriver.prepareRootLaunch({ home: callbackRecord.home, task: callbackTask, env }),
      /live unbound Codex root/,
    );
    assert.equal(readFileSync(sessionFile(deadSibling.ref, env), 'utf8'), deadBytes);
    assert.equal(readFileSync(path.join(callbackRecord.codexHome, 'auth.json'), 'utf8'), liveAuth);
    rmSync(sessionFile(deadSibling.ref, env));
  });
  const replacement = { ...callbackRecord, launchId: 'replacement-callback-owner', scopeMarker: 'do not rewrite' };
  writeSession(replacement, env);
  const replacementBytes = readFileSync(sessionFile(replacement.ref, env), 'utf8');
  const callbackLock = path.join(sessionsDir(env), `${sessionKey(replacement.ref)}.lock`);
  const lockBytes = JSON.stringify({ pid: process.pid, at: 'replacement-lock' });
  writeFileSync(callbackLock, lockBytes);
  rmSync(replacement.rpcSocket, { force: true });
  writeFileSync(replacement.rpcSocket, 'replacement-socket');
  process.kill(callbackRecord.appPid, 'SIGKILL');

  assert.ok(await waitFor(() => !pidAlive(callbackRecord.holderPid), { timeoutMs: 10000 }));
  assert.equal(readFileSync(sessionFile(replacement.ref, env), 'utf8'), replacementBytes);
  assert.equal(readFileSync(callbackLock, 'utf8'), lockBytes);
  assert.equal(readFileSync(replacement.rpcSocket, 'utf8'), 'replacement-socket');
  dropSession(replacement.ref, env);
});
