import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';
import * as store from '../lib/store.js';
import { createRegistry, provedSessionRecordHarness, stopParticipant } from '../dist/index.js';
import { stop } from '../lib/stop.js';
import { createStandaloneHost } from '../dist/host-index.js';

const task = 'stop-t20260912-020000';
const other = 'stop-t20260912-020001';
const caller = 'sess-stop-stand';

function workspace(t, owner = null) {
  const root = realpathSync(makeSandbox('promptobus-stop-'));
  const previous = process.env.CLAUDE_CODE_SESSION_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previous;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.CLAUDE_CODE_SESSION_ID = caller;
  const home = path.join(root, '.promptobus');
  const host = createStandaloneHost({ cwd: root, commandName: 'promptobus', home });
  store.createTask(home, { id: task, title: 'Stop one participant', owner });
  function add(address, sessionRef, fields = {}) {
    const participant = store.participantRecord(address, { harness: 'claude', mode: 'managed', sessionRef, ...fields });
    store.upsertParticipant(home, task, participant);
    return participant;
  }
  const run = (address, registry) => stop(host, { task, address }, { registry });
  return { root, home, add, run, read: () => store.readTask(home, task) };
}

function fakeRegistry(harness = 'claude', reply = { ok: true, stopped: true, note: 'closed' }) {
  const live = new Set(['sess-a', 'sess-b']);
  const calls = [];
  const driver = {
    id: harness,
    capabilities: { activation: 'push', inspect: true, stop: true },
    phrases: { sessions: 'claude agents', unreadable: 'unreadable' },
    inspect: (ref) =>
      live.has(ref)
        ? { state: 'alive', busy: false, stall: null, id: ref, note: 'idle' }
        : { state: 'gone', busy: false, stall: null, id: null, note: null },
    stop: (ref) => {
      calls.push(ref);
      if (reply.ok && reply.stopped) live.delete(ref);
      return reply;
    },
  };
  return { registry: createRegistry({ drivers: { [harness]: driver } }), driver, calls, live };
}

for (const [address, reason] of [
  ['worker:elsewhere', /has no participant "worker:elsewhere"/],
  ['worker:nobody', /worker:a/],
  ['orchestrator', /orchestrator/],
  ['worker:own', /not ours to close/],
]) {
  test(`Stop refuses ${address} before dispatching to a driver`, async (t) => {
    const { home, add, run } = workspace(t);
    add('worker:a', 'sess-a');
    add('worker:b', 'sess-b');
    add('worker:own', 'sess-own', { mode: 'attached' });
    store.createTask(home, { id: other, title: 'neighbouring task', owner: null });
    store.upsertParticipant(
      home,
      other,
      store.participantRecord('worker:elsewhere', { harness: 'claude', mode: 'managed', sessionRef: 'sess-elsewhere' }),
    );
    const { registry, calls } = fakeRegistry();
    const { failed, out } = await expectFail(() => run(address, registry));
    assert.equal(failed, true, out);
    assert.match(out, reason);
    assert.deepEqual(calls, []);
  });
}

test('Stop closes only the requested session and preserves the task and watch on retry', async (t) => {
  const { add, run, read } = workspace(t);
  add('worker:a', 'sess-a');
  add('worker:b', 'sess-b');
  const { registry, calls, live } = fakeRegistry();
  const out = await capture(() => run('worker:a', registry));
  assert.deepEqual(calls, ['sess-a']);
  assert.deepEqual([...live], ['sess-b']);
  const after = read();
  assert.equal(after.status, 'active');
  assert.ok(store.participantOf(after, 'worker:b'));
  const stopped = store.participantOf(after, 'worker:a');
  assert.ok(stopped && !stopped.dismissedAt, 'watch stays active');
  assert.match(out, /stays active/);
  assert.match(out, /dismiss/);
  assert.match(await capture(() => run('worker:a', registry)), /nothing to stop/);
  assert.deepEqual(calls, ['sess-a']);
});

test('a driver refusal leaves the session live and identifies the recovery command', async (t) => {
  const { add, run } = workspace(t);
  add('worker:a', 'sess-a');
  const { registry, calls, live } = fakeRegistry('claude', {
    ok: false,
    stopped: false,
    note: 'claude stop exited with code 1',
  });
  const refusal = await expectFail(() => run('worker:a', registry));
  assert.equal(refusal.failed, true, refusal.out);
  assert.match(refusal.out, /claude agents/);
  assert.match(refusal.out, /claude stop exited with code 1/);
  assert.deepEqual(calls, ['sess-a']);
  assert.ok(live.has('sess-a'));
});

test('attempted Stop without confirmation warns and returns 1', async (t) => {
  const { add, run } = workspace(t);
  add('worker:a', 'sess-a');
  const { registry, calls, live } = fakeRegistry('claude', {
    ok: true,
    stopped: false,
    attempted: true,
    note: 'record retained',
  });
  const warning = await capture(async () => assert.equal(await run('worker:a', registry), 1));
  assert.match(warning, /not confirmed/);
  assert.deepEqual(calls, ['sess-a']);
  assert.ok(live.has('sess-a'));
});

test('Stop requires positive owner identity even when the caller names the correct task', async (t) => {
  const { add, run } = workspace(t, caller);
  add('worker:a', 'sess-a');
  const { registry, calls } = fakeRegistry();
  delete process.env.CLAUDE_CODE_SESSION_ID;
  const refusal = await expectFail(() => run('worker:a', registry));
  assert.equal(refusal.failed, true, refusal.out);
  assert.match(refusal.out, /carries no session identity/);
  assert.deepEqual(calls, []);

  process.env.CLAUDE_CODE_SESSION_ID = caller;
  await capture(async () => assert.equal(await run('worker:a', registry), 0));
  assert.deepEqual(calls, ['sess-a']);
});

test('a foreign session cannot use the recorded approver’s Stop authority', async (t) => {
  const { add, run, read } = workspace(t, 'sess-stop-hozyain');
  add('worker:c', 'sess-c');
  add('approver:c', 'sess-approver-ref', { sessionId: caller });
  const { registry, calls, live } = fakeRegistry();
  live.add('sess-c');
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-stop-gost';
  const stranger = await expectFail(() => run('worker:c', registry));
  assert.equal(stranger.failed, true, stranger.out);
  assert.ok(live.has('sess-c'));
  assert.deepEqual(calls, []);
  assert.match(stranger.out, /is on record under sess-stop-stand/);
  assert.match(stranger.out, /sess-stop-gost/);

  process.env.CLAUDE_CODE_SESSION_ID = caller;
  await capture(() => run('worker:c', registry));
  assert.deepEqual(calls, ['sess-c']);
  assert.equal(live.has('sess-c'), false);
  assert.equal(read().status, 'active');
});

function stopWithHost(root, home, said) {
  const moduleUrl = (rel) => JSON.stringify(new URL(rel, import.meta.url).href);
  const script = `
    const { createStandaloneHost } = await import(${moduleUrl('../dist/host-index.js')});
    const { stop } = await import(${moduleUrl('../lib/stop.js')});
    const said = JSON.parse(process.env.STAND_TOOL_BIN);
    const base = createStandaloneHost({ cwd: ${JSON.stringify(root)}, commandName: 'promptobus', home: ${JSON.stringify(home)} });
    const host = said ? { ...base, resolveToolBin: () => said } : base;
    process.exitCode = await stop(host, { task: ${JSON.stringify(task)}, address: 'worker:offpath' });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, STAND_TOOL_BIN: JSON.stringify(said) },
  });
  assert.ifError(r.error);
  assert.equal(r.signal, null, r.stderr);
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

for (const variant of ['missing', 'bare', 'garbled']) {
  test(`Claude ${variant} binary or registry fails Stop with a specific diagnosis`, (t) => {
    const { root, home, add } = workspace(t);
    add('worker:offpath', 'sess-offpath');
    let said = null;
    if (variant === 'missing')
      said = { ok: false, reason: 'claude (Claude Code): not found in PATH or in ~/.local/bin' };
    if (variant === 'garbled') {
      const dir = path.join(root, 'garbled-bin');
      stubCommand(dir, 'claude', "process.stdout.write('not a list');");
      said = { ok: true, bin: path.join(dir, 'claude') };
    }
    const { code, out } = stopWithHost(root, home, said);
    assert.equal(code, 1, out);
    assert.doesNotMatch(out, /nothing to stop/);
    if (variant === 'missing') {
      assert.ok(out.includes('the harness binary was not found: ' + said.reason), out);
      assert.match(out, /Nothing was stopped/);
    } else if (variant === 'bare') assert.match(out, /looked for claude on this process's PATH/);
    else {
      assert.match(out, /its harness registry could not be read: claude agents --json is unreadable/);
      assert.doesNotMatch(out, /was not found/);
    }
  });
}

test('Claude resolves the host binary outside PATH and stops the listed session by ID', (t) => {
  const { root, home, add } = workspace(t);
  add('worker:offpath', 'sess-offpath');
  const CLAUDE_CALLS = path.join(root, 'claude-calls.log');
  const STOPPED = path.join(root, 'claude-stopped');
  const HIDDEN = path.join(root, 'hidden-bin');
  stubCommand(
    HIDDEN,
    'claude',
    `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [cmd, arg] = process.argv.slice(2);
appendFileSync(${JSON.stringify(CLAUDE_CALLS)}, process.argv.slice(2).join(' ') + '\\n');
const live = [{ name: 'sess-offpath', id: 'off-1', pid: 4242, status: 'idle' }];
if (cmd === 'agents') process.stdout.write(JSON.stringify(existsSync(${JSON.stringify(STOPPED)}) ? [] : live));
else if (cmd === 'stop' && arg === 'off-1') writeFileSync(${JSON.stringify(STOPPED)}, '');
else process.exit(2);`,
  );

  const { code, out } = stopWithHost(root, home, { ok: true, bin: path.join(HIDDEN, 'claude') });
  assert.equal(code, 0, out);
  assert.match(out, /session of participant worker:offpath closed/);
  assert.equal(existsSync(STOPPED), true);
  const calls = readFileSync(CLAUDE_CALLS, 'utf8');
  assert.match(calls, /^agents --json$/m);
  assert.match(calls, /^stop off-1$/m);
});

test('managed root Stop preserves workers and delegates cleanup even after the holder exits', async (t) => {
  const { add, run, read } = workspace(t);
  add('worker:a', 'sess-a');
  add('orchestrator', 'sess-root');
  const { registry, calls, live } = fakeRegistry();
  live.add('sess-root');
  await capture(() => run('orchestrator', registry));
  assert.deepEqual(calls, ['sess-root']);
  assert.equal(live.has('sess-root'), false);
  assert.ok(live.has('sess-a'));
  assert.equal(read().status, 'active');
  const cleanup = fakeRegistry('claude', { ok: true, stopped: false, note: 'retained private home cleaned' });
  await capture(() => run('orchestrator', cleanup.registry));
  assert.deepEqual(cleanup.calls, ['sess-root']);
});

test('an attached human root remains outside the Stop lifecycle', async (t) => {
  const { add, run } = workspace(t);
  add('orchestrator', 'human-window', { mode: 'attached' });
  const { registry, calls } = fakeRegistry();
  const { failed, out } = await expectFail(() => run('orchestrator', registry));
  assert.equal(failed, true, out);
  assert.match(out, /not ours to close/);
  assert.deepEqual(calls, []);
});

for (const harness of ['codex', 'counterexample']) {
  test(`stale ${harness} calls bound Stop and reports unresolved accounting`, async (t) => {
    const { add, run } = workspace(t);
    add('worker:native', 'native-stale', { harness });
    const { registry, driver, calls } = fakeRegistry(harness, {
      ok: false,
      attempted: true,
      stopped: false,
      note: 'final command exit unknown; retained',
    });
    driver.stopBound = driver.stop;
    driver.stop = () => {
      throw Error('unbound Stop');
    };
    const { failed, out } = await expectFail(() => run('worker:native', registry));
    assert.equal(failed, true, out);
    assert.deepEqual(calls, ['native-stale']);
    assert.match(out, /final command exit unknown/);
    assert.doesNotMatch(out, /nothing to stop/);
  });
}

const address = 'worker:origin';
const recordedDriver = 'counterexample';

function origin(t, harness = 'unknown', generation = { sessionId: 'current', nativeLaunchId: 'launch' }) {
  const { root, home, add, run } = workspace(t);
  const sessionRecord = path.join(root, 'origin.json');
  const ref = 'sess-a';
  const participant = add(address, ref, { harness, sessionRecord, ...generation });
  const pointer = { harness: recordedDriver, ref, address, task, home };
  const binding = { ...pointer, sessionId: 'current' };
  const original = { ...binding, launchId: 'launch' };
  const selection = { home, task, address, verify() {} };
  const write = (record) => writeFileSync(sessionRecord, JSON.stringify(record));
  return { participant, pointer, binding, original, selection, write, run };
}

for (const harness of ['unknown', recordedDriver]) {
  test(`Stop with ${harness} participant accepts the complete launch and session binding`, async (t) => {
    const { participant, original, selection, write, run } = origin(t, harness);
    write(original);
    const { registry, driver, calls } = fakeRegistry(recordedDriver);
    let bound;
    driver.stopBound = (ref, scope) => {
      bound = scope;
      return driver.stop(ref);
    };
    assert.equal(provedSessionRecordHarness(participant, registry.drivers, selection), recordedDriver);
    await capture(async () => assert.equal(await run(address, registry), 0));
    assert.deepEqual(calls, [original.ref]);
    assert.equal(bound.home, original.home);
    assert.equal(bound.task, original.task);
    assert.equal(bound.address, original.address);
    assert.equal(bound.sessionId, original.sessionId);
    assert.equal(bound.launchId, original.launchId);
  });
  for (const change of [
    { harness: 'claude' },
    { chatId: 'other' },
    { threadId: 'other' },
    { nativeAdmission: { nativeId: 'other' } },
    { nativeStartEvidence: { launchId: 'prior' } },
    { launchId: 'prior' },
  ]) {
    test(`Stop with ${harness} participant rejects conflicting ${Object.keys(change)[0]}`, async (t) => {
      const { participant, original, selection, write, run } = origin(t, harness);
      write({ ...original, ...change });
      const { registry, calls } = fakeRegistry(recordedDriver);
      if (harness === recordedDriver) assert.equal(provedSessionRecordHarness(participant, registry.drivers), harness);
      assert.equal(provedSessionRecordHarness(participant, registry.drivers, selection), null);
      const { failed, out } = await expectFail(() => run(address, registry));
      assert.equal(failed, true, out);
      assert.match(out, /refusing to guess another harness driver/);
      assert.deepEqual(calls, []);
    });
  }
}

for (const [label, record, authorized, sessionId = 'current', launchId] of [
  ['driver name alone', () => ({ harness: recordedDriver }), false],
  ['driver in admission alone', () => ({ nativeAdmission: { harness: recordedDriver } }), false],
  ['unrelated session', ({ binding }) => ({ ...binding, sessionId: 'different' }), false],
  ['same address in another task', ({ binding }) => ({ ...binding, task: other }), false],
  ['same task in another home', ({ binding }) => ({ ...binding, home: path.dirname(binding.home) }), false],
  ['complete session', ({ binding }) => binding, true],
  ['missing recorded launch', ({ binding }) => binding, false, 'current', 'launch'],
  ['chat ID', ({ pointer }) => ({ ...pointer, chatId: 'current' }), true],
  ['thread ID', ({ pointer }) => ({ ...pointer, threadId: 'current' }), true],
  [
    'native evidence',
    ({ pointer }) => ({ ...pointer, nativeStartEvidence: { harness: recordedDriver, nativeId: 'current' } }),
    true,
  ],
  ['unscoped ID', () => ({ harness: recordedDriver, threadId: 'current' }), false],
  ['name before session creation', () => ({ harness: recordedDriver }), false, null],
  ['pointer without generation', ({ pointer }) => pointer, false, null],
  ['current launch before session creation', ({ pointer }) => ({ ...pointer, launchId: 'new' }), true, null, 'new'],
  ['foreign launch before session creation', ({ pointer }) => ({ ...pointer, launchId: 'other' }), false, null, 'new'],
  ...['ref', 'address', 'task', 'home', 'sessionId'].map((key) => [
    `missing ${key}`,
    ({ binding }) => ({ ...binding, [key]: undefined }),
    false,
  ]),
]) {
  for (const entry of ['CLI unknown', 'library absent']) {
    test(`${entry} ${authorized ? 'accepts' : 'refuses'} ${label}`, async (t) => {
      const fixture = origin(t, 'unknown', { sessionId, nativeLaunchId: launchId });
      fixture.write(record(fixture));
      const { participant, selection, run } = fixture;
      const { registry, calls } = fakeRegistry(recordedDriver);
      if (entry === 'CLI unknown') {
        const result = await expectFail(() => run(address, registry));
        assert.equal(result.failed, !authorized, result.out);
        if (authorized) assert.equal(result.value, 0, result.out);
        else assert.match(result.out, /refusing to guess another harness driver/);
      } else {
        const action = () => stopParticipant({ ...participant, harness: undefined }, registry, { selection });
        if (authorized) assert.equal((await action()).stopped, true);
        else await assert.rejects(action, /participant harness is not named/);
      }
      assert.deepEqual(calls, authorized ? ['sess-a'] : []);
    });
  }
}

for (const [label, change] of [
  ['no selection', null],
  ['foreign address', { address: 'worker:other' }],
  ['foreign session', { sessionId: 'other' }],
  ['foreign launch', { launchId: 'other' }],
]) {
  test(`library unknown refuses ${label} even with a complete record`, async (t) => {
    const { participant, original, selection, write } = origin(t);
    write(original);
    const { registry, calls } = fakeRegistry(recordedDriver);
    const scope = change ? { ...selection, ...change } : undefined;
    await assert.rejects(
      () => stopParticipant(participant, registry, { selection: scope }),
      /participant harness is not named/,
    );
    assert.deepEqual(calls, []);
  });
}
