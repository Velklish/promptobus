import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cli, leadFixture } from './lead-cli.mjs';
import { PROBE_VAR, readTrace, THREAD_DELAY_VAR } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { bus, participantOf, taskExists } from '../lib/store.js';
import { codexDriver, participantCodexHome } from '../lib/driver-codex.js';
import { holderAlive, holderAsk, pidAlive, readSession } from '../lib/codex-session.js';

test('same-task launch and resume serialize ownership of the private home', async (t) => {
  const task = 'lead-concurrency-t20261001-000001';
  const { root, harness, env, host, start, resume, run, sessions } = await leadFixture(
    t,
    task,
    '# Concurrent root\nKeep the only launcher alive.\n',
  );
  const home = host.promptobusHome();
  const lease = path.join(home, 'lead-launches', task);
  const privateHome = participantCodexHome({ task, address: 'orchestrator' }, env);
  const authFile = path.join(privateHome, 'auth.json');
  function launch(args, extra) {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...env, ...extra } });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        output += chunk;
      });
    const done = new Promise((resolve) => child.once('close', resolve));
    return { done, output: () => output };
  }

  let auth;
  const winner = launch(start, { [THREAD_DELAY_VAR]: '1500' });
  await t.test('second launcher cannot overwrite credentials before task birth', async () => {
    assert.ok(
      await waitFor(() => existsSync(authFile) && !taskExists(home, task), { timeoutMs: 10000 }),
      winner.output(),
    );
    auth = readFileSync(authFile, 'utf8');
    const loser = run([cli, ...start], 20000);
    assert.equal(loser.status, 1, loser.output);
    assert.match(loser.output, /another live root launcher/);
    assert.equal(readFileSync(authFile, 'utf8'), auth);
  });
  assert.equal(await winner.done, 0, winner.output());
  const owner = participantOf(bus(home, { cli: host.version }).readTask(task), 'orchestrator');
  const ref = owner.sessionRef;
  const first = readSession(ref, env);
  assert.deepEqual(
    sessions().map((s) => s.ref),
    [ref],
  );
  assert.equal(first.threadId, owner.metadata.owner);
  assert.equal(existsSync(lease), false);
  assert.equal(readFileSync(authFile, 'utf8'), auth);
  const shutdown = await holderAsk(ref, 'shutdown', { launchId: first.launchId }, env);
  assert.equal(shutdown.ok, true);
  assert.equal(shutdown.stopped, true);
  assert.equal(shutdown.launchId, first.launchId);
  assert.ok(await waitFor(() => !holderAlive(ref, env) && !pidAlive(first.appPid), { timeoutMs: 10000 }));

  await t.test('only the winning generation reaches thread/resume and confirms the retained history', async () => {
    const history = path.join(harness.home, 'threads', first.threadId + '.json');
    const before = readFileSync(history, 'utf8');
    const held = () => readTrace(harness.home, 'orchestrator').filter((e) => e.kind === 'native-api-held');
    const resumed = launch(resume, { [PROBE_VAR]: 'thread-resume-held' });
    let staged;
    try {
      assert.ok(
        await waitFor(() => held().some((e) => e.method === 'thread/resume' && e.threadId === first.threadId), {
          timeoutMs: 10000,
        }),
        resumed.output(),
      );
      staged = readSession(ref, env);
      const refused = run([cli, ...resume], 20000);
      assert.equal(refused.status, 1, refused.output);
      assert.match(refused.output, /still has a live Codex/);
      const unchanged = readSession(ref, env);
      assert.notEqual(staged.launchId, first.launchId);
      assert.equal(unchanged.launchId, staged.launchId);
      assert.equal(unchanged.threadId, first.threadId);
      assert.equal(readFileSync(history, 'utf8'), before);
      assert.equal(readFileSync(authFile, 'utf8'), auth);
      assert.equal(held().length, 1);
    } finally {
      mkdirSync(path.join(harness.home, 'resume-release'), { recursive: true });
      writeFileSync(path.join(harness.home, 'resume-release', first.threadId), 'release\n');
      await resumed.done;
    }
    assert.equal(await resumed.done, 0, resumed.output());
    const next = readSession(ref, env);
    assert.equal(next.launchId, staged.launchId);
    assert.equal(next.threadId, first.threadId);
    assert.equal(next.codexHome, first.codexHome);
    assert.equal(next.nativeAdmissionTransition.previousLaunchId, first.launchId);
    assert.equal(next.nativeAdmissionEvidence.method, 'thread/resume');
    assert.equal(next.nativeAdmission.nativeId, first.threadId);
    assert.notEqual(next.nativeAdmission.process.pid, first.nativeAdmission.process.pid);
    assert.equal(existsSync(lease), false);
    const stopped = await codexDriver.stop(ref);
    assert.equal(stopped.ok, true, stopped.note);
    assert.equal(stopped.stopped, true, stopped.note);
  });
});
