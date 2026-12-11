import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check } from './check.mjs';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';

const SB = makeSandbox('promptobus-stop-');
const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(SB, '.promptobus');

const store = await import(path.join(here, '..', 'lib', 'store.js'));
const bus = await import(path.join(here, '..', 'dist', 'index.js'));
const { stop } = await import(path.join(here, '..', 'lib', 'stop.js'));
const { createStandaloneHost } = await import(path.join(here, '..', 'dist', 'host-index.js'));

// The owner gate is a positive proof, and the suite strips harness identity from the
// environment: a file that cannot name its caller would only ever see the refusal.
process.env.CLAUDE_CODE_SESSION_ID = 'sess-stop-stand';

const HOST = createStandaloneHost({ cwd: SB, commandName: 'promptobus', home: HOME });

// Sessions the stand-in calls alive, and the records it has retired. A `stop` removes the ref
// from `live` — the same move the real drivers make with `dropSession`.
const live = new Set();
function fakeRegistry(reply = () => ({ ok: true, stopped: true, note: 'closed' }), harness = 'claude') {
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
      const r = reply(ref);
      if (r.ok && r.stopped) live.delete(ref);
      return r;
    },
  };
  return { registry: bus.createRegistry({ drivers: { [harness]: driver }, fallback: harness }), calls };
}

const TASK = 'stop-t20260912-020000';
const OTHER = 'stop-t20260912-020001';
const reset = () => {
  live.clear();
  ['sess-a', 'sess-b'].forEach((r) => live.add(r));
};
store.createTask(HOME, { id: TASK, title: 'one participant is stopped, the task lives on', owner: null });
for (const [worker, mode] of [
  ['a', 'managed'],
  ['b', 'managed'],
  ['own', 'attached'],
]) {
  const p = store.participantRecord('worker:' + worker, { harness: 'claude', mode, sessionRef: 'sess-' + worker });
  store.upsertParticipant(HOME, TASK, p);
}
store.createTask(HOME, { id: OTHER, title: 'neighbouring task', owner: null });
store.upsertParticipant(
  HOME,
  OTHER,
  store.participantRecord('worker:elsewhere', { harness: 'claude', mode: 'managed', sessionRef: 'sess-elsewhere' }),
);

reset();
for (const [address, reason] of [
  ['worker:elsewhere', /has no participant "worker:elsewhere"/],
  ['worker:nobody', /worker:a/],
  ['orchestrator', /orchestrator/],
  ['worker:own', /not ours to close/],
]) {
  const { registry, calls } = fakeRegistry();
  const { failed, out } = await expectFail(() => stop(HOST, { task: TASK, address }, { registry }));
  check(address + ' is refused', failed && reason.test(out), out);
  check(address + ' stopped nothing', calls.length === 0, calls.join(', '));
}

// --- the door itself ---------------------------------------------------------

reset();
const one = fakeRegistry();
const outOne = await capture(async () => stop(HOST, { task: TASK, address: 'worker:a' }, { registry: one.registry }));
assert.deepEqual(one.calls, ['sess-a']);
assert.deepEqual([...live], ['sess-b']);
const after = store.readTask(HOME, TASK);
assert.equal(after.status, 'active');
assert.ok(store.participantOf(after, 'worker:b'));
const stopped = store.participantOf(after, 'worker:a');
assert.ok(stopped && !stopped.dismissedAt, 'watch stays active');
assert.match(outOne, /stays active/);
assert.match(outOne, /dismiss/);

const stopA = ({ registry }) => stop(HOST, { task: TASK, address: 'worker:a' }, { registry });
const twice = fakeRegistry();
assert.match(await capture(() => stopA(twice)), /nothing to stop/);
assert.deepEqual(twice.calls, []);

reset();
const refusing = fakeRegistry(() => ({ ok: false, stopped: false, note: 'claude stop exited with code 1' }));
const refusal = await expectFail(() => stopA(refusing));
assert.ok(refusal.failed);
assert.match(refusal.out, /claude agents/);
assert.ok(live.has('sess-a'));

const unconfirmed = fakeRegistry(() => ({ ok: true, stopped: false, attempted: true, note: 'record retained' }));
const warning = await capture(async () => assert.equal(await stopA(unconfirmed), 1));
assert.match(warning, /not confirmed/);

const GATED = 'stop-t20260917-100500';
store.createTask(HOME, {
  id: GATED,
  title: 'the approver stops a participant of its own piece',
  owner: 'sess-stop-hozyain',
});
store.upsertParticipant(
  HOME,
  GATED,
  store.participantRecord('worker:c', { harness: 'claude', mode: 'managed', sessionRef: 'sess-c' }),
);
store.upsertParticipant(
  HOME,
  GATED,
  store.participantRecord('approver:c', {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'sess-approver-ref',
    sessionId: 'sess-stop-stand',
  }),
);

live.add('sess-c');
const strangerEnv = process.env.CLAUDE_CODE_SESSION_ID;
process.env.CLAUDE_CODE_SESSION_ID = 'sess-stop-gost';
const byStranger = fakeRegistry();
const outStranger = await expectFail(async () =>
  stop(HOST, { task: GATED, address: 'worker:c' }, { registry: byStranger.registry }),
);
process.env.CLAUDE_CODE_SESSION_ID = strangerEnv;
assert.ok(outStranger.failed && live.has('sess-c'), outStranger.out);
assert.deepEqual(byStranger.calls, []);
assert.match(outStranger.out, /is on record under sess-stop-stand/);
assert.match(outStranger.out, /sess-stop-gost/);

const byApprover = fakeRegistry();
await capture(() => stop(HOST, { task: GATED, address: 'worker:c' }, { registry: byApprover.registry }));
assert.deepEqual(byApprover.calls, ['sess-c']);
assert.ok(!live.has('sess-c'));
assert.equal(store.readTask(HOME, GATED).status, 'active');

// --- the harness binary is off this process's PATH ------------------------------
// The real Claude driver behind a `claude` only the host names; one process per host.
const OFFPATH = 'stop-offpath-t20260924-090000';
store.createTask(HOME, { id: OFFPATH, title: 'claude outside the lifted session PATH', owner: null });
store.upsertParticipant(
  HOME,
  OFFPATH,
  store.participantRecord('worker:offpath', {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'sess-offpath',
  }),
);

const CLAUDE_CALLS = path.join(SB, 'claude-calls.log');
const STOPPED = path.join(SB, 'claude-stopped');
const HIDDEN = path.join(SB, 'hidden-bin');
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
const GARBLED = path.join(SB, 'garbled-bin');
stubCommand(GARBLED, 'claude', "process.stdout.write('not a list');");
const calls = () => (existsSync(CLAUDE_CALLS) ? readFileSync(CLAUDE_CALLS, 'utf8') : '');

const moduleUrl = (...at) => JSON.stringify(pathToFileURL(path.join(here, '..', ...at)).href);
function stopWithHost(said) {
  const script = `
    const { createStandaloneHost } = await import(${moduleUrl('dist', 'host-index.js')});
    const { stop } = await import(${moduleUrl('lib', 'stop.js')});
    const said = JSON.parse(process.env.STAND_TOOL_BIN);
    const base = createStandaloneHost({ cwd: ${JSON.stringify(SB)}, commandName: 'promptobus', home: ${JSON.stringify(HOME)} });
    const host = said ? { ...base, resolveToolBin: () => said } : base;
    process.exitCode = await stop(host, { task: ${JSON.stringify(OFFPATH)}, address: 'worker:offpath' });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, STAND_TOOL_BIN: JSON.stringify(said) },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const notFound = stopWithHost({ ok: false, reason: 'claude (Claude Code): not found in PATH or in ~/.local/bin' });
check(
  'PB-239: a binary the host cannot find is a refusal naming it and where it looked — not "nothing to stop", not exit 0',
  notFound.code === 1 &&
    /the harness binary was not found: claude \(Claude Code\): not found in PATH or in ~\/\.local\/bin/.test(
      notFound.out,
    ) &&
    !/nothing to stop/.test(notFound.out),
  notFound.out.trim(),
);
check(
  ': and the line says nothing was stopped and the session may still run',
  /Nothing was stopped/.test(notFound.out),
  notFound.out.trim(),
);

const bare = stopWithHost(null);
check(
  ': a host that names the bare binary gets the PATH it was looked for on, named, and exit 1',
  bare.code === 1 && /looked for claude on this process's PATH/.test(bare.out) && !/nothing to stop/.test(bare.out),
  bare.out.trim(),
);

const garbled = stopWithHost({ ok: true, bin: path.join(GARBLED, 'claude') });
check(
  ': an unreadable registry is its own refusal — not a missing binary and not an empty one',
  garbled.code === 1 &&
    /its harness registry could not be read: claude agents --json is unreadable/.test(garbled.out) &&
    !/was not found/.test(garbled.out) &&
    !/nothing to stop/.test(garbled.out),
  garbled.out.trim(),
);

const lifted = stopWithHost({ ok: true, bin: path.join(HIDDEN, 'claude') });
check(
  ": the stop finds claude where the host says — the lift's door — and closes the live session",
  lifted.code === 0 && /session of participant worker:offpath closed/.test(lifted.out) && existsSync(STOPPED),
  lifted.out.trim(),
);
check(
  ": through the host's binary: it listed the session and ran claude stop on its id",
  /^agents --json$/m.test(calls()) && /^stop off-1$/m.test(calls()),
  calls(),
);

store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('orchestrator', { harness: 'claude', mode: 'managed', sessionRef: 'sess-root' }),
);
live.add('sess-root');
const rootStop = fakeRegistry();
await capture(() => stop(HOST, { task: TASK, address: 'orchestrator' }, { registry: rootStop.registry }));
check(
  ': a managed root holder is stopped while its task and workers stay active',
  rootStop.calls[0] === 'sess-root' && !live.has('sess-root') && store.readTask(HOME, TASK).status === 'active',
);
const deadRootStop = fakeRegistry(() => ({ ok: true, stopped: false, note: 'retained private home cleaned' }));
await capture(() => stop(HOST, { task: TASK, address: 'orchestrator' }, { registry: deadRootStop.registry }));
check(
  ': a dead managed root still invokes driver cleanup for its retained home',
  deadRootStop.calls[0] === 'sess-root',
);
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('orchestrator', { harness: 'claude', mode: 'attached', sessionRef: 'human-window' }),
);
const attachedRootStop = fakeRegistry();
const rootRefusal = await expectFail(() =>
  stop(HOST, { task: TASK, address: 'orchestrator' }, { registry: attachedRootStop.registry }),
);
check(
  ': an attached human root remains outside the stop lifecycle',
  rootRefusal.failed && attachedRootStop.calls.length === 0 && /not ours to close/.test(rootRefusal.out),
);

for (const harness of ['codex', 'counterexample']) {
  const address = 'worker:native';
  store.upsertParticipant(HOME, TASK, store.participantRecord(address, { harness, sessionRef: 'native-stale' }));
  const { registry, calls } = fakeRegistry(
    () => ({ ok: false, attempted: true, stopped: false, note: 'final command exit unknown; retained' }),
    harness,
  );
  const driver = registry.drivers[harness];
  driver.stopBound = driver.stop;
  driver.stop = () => {
    throw Error('unbound Stop');
  };
  const { failed, out } = await expectFail(() => stop(HOST, { task: TASK, address }, { registry }));
  check(
    `a stale ${harness} session still asks its driver and preserves unresolved accounting as failure`,
    failed &&
      calls.length === 1 &&
      calls[0] === 'native-stale' &&
      /final command exit unknown/.test(out) &&
      !/nothing to stop/.test(out),
    out,
  );
}

const sessionRecord = path.join(SB, 'origin.json');
const address = 'worker:origin';
const original = {
  harness: 'counterexample',
  ref: 'sess-a',
  sessionId: 'current',
  launchId: 'launch',
  address,
  task: TASK,
  home: HOME,
};
reset();
for (const harness of ['unknown', original.harness]) {
  const participant = store.participantRecord(address, {
    harness,
    sessionRecord,
    sessionRef: original.ref,
    sessionId: 'current',
    nativeLaunchId: 'launch',
  });
  store.upsertParticipant(HOME, TASK, participant);
  writeFileSync(sessionRecord, JSON.stringify(original));
  const ok = fakeRegistry(undefined, original.harness);
  await capture(() => stop(HOST, { task: TASK, address }, { registry: ok.registry }));
  assert.deepEqual(ok.calls, [original.ref], harness);
  reset();
  for (const change of [
    { harness: 'claude' },
    { chatId: 'other' },
    { threadId: 'other' },
    { nativeAdmission: { nativeId: 'other' } },
    { nativeStartEvidence: { launchId: 'prior' } },
    { launchId: 'prior' },
  ]) {
    writeFileSync(sessionRecord, JSON.stringify({ ...original, ...change }));
    const { registry, calls } = fakeRegistry(undefined, original.harness);
    if (harness === original.harness)
      assert.equal(bus.provedSessionRecordHarness(participant, registry.drivers), harness);
    const refusal = await expectFail(() => stop(HOST, { task: TASK, address }, { registry }));
    const label = JSON.stringify({ harness, change });
    check(label + ' refuses conflicting Stop', refusal.failed && !calls.length, refusal.out + JSON.stringify(calls));
    reset();
  }
}

const pointer = { harness: original.harness, ref: original.ref, address, task: TASK, home: HOME };
const binding = { ...pointer, sessionId: 'current' };
const selection = { home: HOME, task: TASK, address, verify() {} };
for (const [label, record, authorized, sessionId = 'current', nativeLaunchId] of [
  ['driver name alone', { harness: original.harness }, false],
  ['driver in admission alone', { nativeAdmission: { harness: original.harness } }, false],
  ['unrelated session', { ...binding, sessionId: 'different' }, false],
  ['same address in another task', { ...binding, task: OTHER }, false],
  ['same task in another home', { ...binding, home: SB }, false],
  ['complete session', binding, true],
  ['chat ID', { ...pointer, chatId: 'current' }, true],
  ['thread ID', { ...pointer, threadId: 'current' }, true],
  ['native evidence', { ...pointer, nativeStartEvidence: { harness: original.harness, nativeId: 'current' } }, true],
  ['unscoped ID', { harness: original.harness, threadId: 'current' }, false],
  ['name before session creation', { harness: original.harness }, false, null],
  ['pointer without generation', pointer, false, null],
  ['current launch before session creation', { ...pointer, launchId: 'new' }, true, null, 'new'],
  ['foreign launch before session creation', { ...pointer, launchId: 'other' }, false, null, 'new'],
  ...['ref', 'address', 'task', 'home', 'sessionId'].map((key) => [
    `missing ${key}`,
    { ...binding, [key]: undefined },
    false,
  ]),
]) {
  const historical = store.participantRecord(address, {
    harness: 'unknown',
    sessionRef: original.ref,
    sessionRecord,
    sessionId,
    nativeLaunchId,
  });
  store.upsertParticipant(HOME, TASK, historical);
  writeFileSync(sessionRecord, JSON.stringify(record));
  for (const [entry, run] of [
    ['CLI unknown', (registry) => stop(HOST, { task: TASK, address }, { registry })],
    [
      'library absent',
      (registry) => bus.stopParticipant({ ...historical, harness: undefined }, registry, { selection }),
    ],
  ]) {
    reset();
    const { registry, calls } = fakeRegistry(undefined, original.harness);
    const { failed } = await expectFail(() => run(registry));
    check(
      `${entry}: ${label}`,
      failed === !authorized && (authorized ? calls.length === 1 && calls[0] === original.ref : !calls.length),
      JSON.stringify({ failed, calls }),
    );
  }
}

writeFileSync(sessionRecord, JSON.stringify(original));
const unclassified = store.participantRecord(address, {
  harness: 'unknown',
  sessionRef: original.ref,
  sessionRecord,
  sessionId: original.sessionId,
  nativeLaunchId: original.launchId,
});
for (const [label, scope] of [
  ['no selection', undefined],
  ['foreign address', { ...selection, address: 'worker:other' }],
  ['foreign session', { ...selection, sessionId: 'other' }],
  ['foreign launch', { ...selection, launchId: 'other' }],
]) {
  reset();
  const { registry, calls } = fakeRegistry(undefined, original.harness);
  const { failed } = await expectFail(() => bus.stopParticipant(unclassified, registry, { selection: scope }));
  check(`library unknown: ${label}`, failed && !calls.length, JSON.stringify({ failed, calls }));
}
