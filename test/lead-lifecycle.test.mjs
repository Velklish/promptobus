import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cli, leadFixture } from './lead-cli.mjs';
import { planParticipant, readTrace, HANG_FIRST_VAR } from './harness-codex.mjs';
import { readCompleteJson, waitFor } from './harness.mjs';
import { bus, participantOf } from '../lib/store.js';
import { ownerOf } from '../dist/index.js';
import { holderAsk, holderAlive, pidAlive, readSession, writeSession } from '../lib/codex-session.js';
import { processState } from '../lib/service-state.js';
// Above the holder's 60s thread-start budget. A 45s kill left the journal
// uncreated, and the next read aborted the file with "task is not in".
const CLI_MS = 120_000;

async function taskMetadata(core, task) {
  const meta = await waitFor(
    () => {
      try {
        return core.readTask(task);
      } catch {
        return null;
      }
    },
    { timeoutMs: 5000 },
  );
  assert.ok(meta, 'task not published within 5000 ms: ' + task);
  return meta;
}

test('managed orchestrator retains its native thread across resume, recovery and Stop', async (t) => {
  const task = 'lead-lifecycle-t20261001-000001';
  const { root, host, env, ownerHome, harness, brief, run, start, resume } = await leadFixture(
    t,
    task,
    '# Recover this root\nRead the task metadata.\n',
  );
  writeFileSync(path.join(root, 'AGENTS.md'), 'Read task metadata before doing the assignment.\n');
  const owner = () => participantOf(core.readTask(task), 'orchestrator');
  const readHistory = () => waitFor(() => readCompleteJson(history), { timeoutMs: 10000 });
  const turn = async (number) => {
    const current = await waitFor(
      () => {
        const record = readSession(ref, env);
        return record?.turns >= number && record.busy === false ? record : null;
      },
      { timeoutMs: 15000 },
    );
    assert.ok(current, 'timeout waiting for turn ' + number);
    return current;
  };
  async function shutdown() {
    const current = readSession(ref, env);
    const stopped = await holderAsk(ref, 'shutdown', { launchId: current.launchId }, env);
    assert.equal(stopped.launchId, current.launchId);
    assert.ok(
      await waitFor(() => !holderAlive(ref, env) && !pidAlive(readSession(ref, env)?.appPid), { timeoutMs: 10000 }),
    );
  }
  const action = { do: [{ tool: 'promptobus_task', args: { task } }] };
  planParticipant(harness.home, 'orchestrator', { turns: [action, action] });
  const started = run([cli, ...start], CLI_MS);
  assert.equal(started.status, 0, started.output);
  const core = bus(host.promptobusHome(), { cli: host.version });
  const initialTask = await taskMetadata(core, task);
  const initialOwner = participantOf(initialTask, 'orchestrator');
  const original = ownerOf(initialOwner);
  const ref = initialOwner.sessionRef;
  const creation = initialTask.created;
  const first = await turn(1);
  const history = path.join(harness.home, 'threads', first.threadId + '.json');

  await t.test('first turn reads its own task over HTTP without repeating the injected assignment', async () => {
    assert.equal(first.lastTurn.status, 'completed');
    const tools = readTrace(harness.home, 'orchestrator').filter(
      (e) => e.kind === 'tool' || e.kind === 'action-failed',
    );
    assert.ok(
      tools.some((e) => e.kind === 'tool' && e.tool === 'promptobus_task' && !e.isError && e.text.includes(task)),
      JSON.stringify(tools),
    );
    const initial = await readHistory();
    assert.ok(initial, 'timeout reading ' + history);
    assert.equal(first.initialAssignmentInjected, true);
    assert.equal(initial.injectedItems[0].content[0].text, first.initialPrompt);
    assert.doesNotMatch(initial.firstRpc.params.input[0].text, /Recover this root/);
  });
  await t.test('live holder blocks resume and keeps both process identities on exit', async () => {
    const live = run([cli, ...resume], CLI_MS);
    assert.equal(live.status, 1, live.output);
    assert.match(live.output, /Managed Codex resume has incomplete or live native process proof/);
    const kept = readSession(ref, env);
    assert.equal(kept.launchId, first.launchId);
    assert.equal(kept.threadId, first.threadId);
    assert.ok(existsSync(first.codexHome));
    await shutdown();
    const terminal = readSession(ref, env);
    assert.notEqual(terminal.holderPid, terminal.appPid);
    for (const pid of [terminal.holderPid, terminal.appPid]) {
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.equal(pidAlive(pid), false);
    }
  });
  unlinkSync(brief);
  const resumed = run([cli, ...resume], CLI_MS);
  assert.equal(resumed.status, 0, resumed.output);
  const second = await turn(2);
  await t.test('resume without a brief proves the previous generation and a new process in the same store', () => {
    assert.equal(second.threadId, first.threadId);
    assert.equal(second.turns, 2);
    assert.equal(ownerOf(owner()), original);
    assert.equal(core.readTask(task).created, creation);
    const transition = second.nativeAdmissionTransition;
    assert.equal(transition.kind, 'managed-root-resume');
    assert.equal(transition.previousLaunchId, first.launchId);
    assert.equal(transition.previous.nativeId, first.threadId);
    assert.equal(second.nativeAdmission.nativeStore, first.nativeAdmission.nativeStore);
    assert.equal(second.nativeAdmission.nativeId, first.nativeAdmission.nativeId);
    assert.notEqual(second.launchId, first.launchId);
    assert.notEqual(second.nativeAdmission.process.pid, first.nativeAdmission.process.pid);
    assert.equal(second.nativeAdmissionEvidence.method, 'thread/resume');
    assert.equal(processState(first.nativeAdmission.process), 'dead');
    assert.equal(transition.launcherReservation.current, second.launcherPid);
    assert.equal(transition.launcherReservation.previous, null);
  });
  await shutdown();
  await t.test('missing assignment delivery replays immutable scope with the continuation', async () => {
    const content = await readHistory();
    assert.ok(content, 'timeout reading ' + history);
    writeFileSync(history, JSON.stringify({ ...content, turns: [], injectedItems: [] }));
    writeSession({ ...second, initialAssignmentInjected: false }, env);
    const recovered = run([cli, ...resume], CLI_MS);
    assert.equal(recovered.status, 0, recovered.output);
    const third = await turn(3);
    assert.equal(third.initialPrompt, first.initialPrompt);
    const restored = await readHistory();
    assert.ok(restored, 'timeout reading ' + history);
    const text = restored.turns[0].items[0].content[0].text;
    assert.match(text, /Recover this root/);
    assert.match(text, /Recovery continuation/);
  });
  await shutdown();
  await t.test('short-lived credentials cannot replace the retained home or owner', async () => {
    const config = () =>
      waitFor(
        () => {
          try {
            return readFileSync(path.join(second.codexHome, 'config.toml'), 'utf8');
          } catch {
            return null;
          }
        },
        { timeoutMs: 10000 },
      );
    const before = await config();
    assert.ok(before);
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 20 })).toString('base64url');
    const tokens = { access_token: 'fixture.' + payload + '.fixture', refresh_token: 'owner-retained' };
    writeFileSync(path.join(ownerHome, 'auth.json'), JSON.stringify({ tokens }));
    const expired = run([cli, ...resume], CLI_MS);
    assert.equal(expired.status, 1, expired.output);
    assert.match(expired.output, /ten minutes|10 minutes/);
    assert.equal(readSession(ref, env).threadId, first.threadId);
    assert.ok(existsSync(second.codexHome));
    assert.equal(await config(), before);
    assert.equal(ownerOf(owner()), original);
  });
  await t.test('synchronous self Stop removes the dead home and leaves proof on the active task', () => {
    const stopped = run([cli, 'stop', 'orchestrator', '--task', task], CLI_MS, { CODEX_THREAD_ID: first.threadId });
    assert.equal(stopped.status, 0, stopped.output);
    assert.doesNotMatch(stopped.stdout, /completion is pending/);
    assert.equal(existsSync(second.codexHome), false);
    assert.ok(!readSession(ref, env));
    assert.equal(core.readTask(task).status, 'active');
    assert.ok(owner().metadata.nativeStop);
  });
});

test('first turn timeout retains the bound owner and private history for resume', async (t) => {
  const task = 'lead-lifecycle-t20261001-000002';
  const { host, env, start, run } = await leadFixture(t, task, '# Failed first turn\nKeep recovery history.\n');
  const failed = run([cli, ...start], CLI_MS, { [HANG_FIRST_VAR]: '1', PROMPTOBUS_CODEX_READY_MS: '20000' });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /lead --resume/);
  const core = bus(host.promptobusHome(), { cli: host.version });
  const meta = await taskMetadata(core, task);
  const owner = participantOf(meta, 'orchestrator');
  assert.ok(owner.sessionRef);
  const record = readSession(owner.sessionRef, env);
  assert.equal(record.threadId, ownerOf(owner));
  assert.ok(existsSync(record.codexHome));
  assert.equal(holderAlive(owner.sessionRef, env), false);
});
