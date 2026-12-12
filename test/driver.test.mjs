// Stand-ins exercise the contract independently of installed harnesses.
import './home.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

const bus = await import('../dist/index.js');
const store = await import('../lib/store.js');
const { bindHarnessHomes } = await import('../lib/harness-home.js');
const { createStandaloneHost } = await import('../dist/host-index.js');
const { status } = await import('../lib/status.js');
const { previewBlock } = await import('../lib/notification.js');
const { capture } = await import('./console.mjs');

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-driver-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

const home = path.join(SB, 'ws', '.promptobus');
const engine = bus.openEngine({ home, policy: () => ({ allow: true }) });

function rec(address, { harness = 'fake', mode, sessionRef = null, ...fields } = {}) {
  return {
    id: bus.addrDir(address),
    role: bus.roleOf(address),
    harness: (typeof harness === 'string' && harness.trim()) || 'fake',
    mode: mode === undefined ? (sessionRef ? 'managed' : 'attached') : mode,
    sessionRef,
    capabilities: null,
    metadata: { address, ...fields },
  };
}

const put = (task, address, fields) => engine.putParticipant(task, rec(address, fields));
const send = (task, to, type, body) =>
  engine.sendSync(task, {
    from: bus.ORCHESTRATOR,
    to: [bus.addrDir(to)],
    type,
    body,
  });

let seq = 0;
function newTask(title = 'contract') {
  seq += 1;
  const id = `drv-t2026090${seq % 10}-${String(100000 + seq).slice(0, 6)}`;
  engine.createTask({ id, title, owner: rec(bus.ORCHESTRATOR) });
  return id;
}

function fakeDriver(
  id,
  {
    activation = 'push',
    spawn = true,
    attach = false,
    inspect = true,
    stop = false,
    features = null,
    reply = () => ({ ok: true }),
    view = () => ({ state: 'alive', busy: false, stall: null, id: null }),
    omit = [],
    knockChannel = 'socket',
  } = {},
) {
  const calls = { spawn: [], attach: [], inspect: [], activate: [], stop: [] };
  const d = {
    id,
    capabilities: { spawn, attach, activation, inspect, stop, ...(features ?? {}) },
    options: { knockChannel },
    calls,
  };
  if (!omit.includes('spawn'))
    d.spawn = async (ctx) => {
      calls.spawn.push(ctx);
      return { ok: true };
    };
  if (!omit.includes('attach'))
    d.attach = async (ctx) => {
      calls.attach.push(ctx);
      return { ok: true };
    };
  if (!omit.includes('inspect'))
    d.inspect = (ref) => {
      calls.inspect.push(ref);
      return view(ref);
    };
  if (!omit.includes('activate')) {
    d.activate = async (target, notification) => {
      calls.activate.push({ target, notification });
      return reply(target, notification);
    };
  }
  if (!omit.includes('stop'))
    d.stop = (ref) => {
      calls.stop.push(ref);
      return { ok: true, stopped: true, note: 'closed' };
    };
  return d;
}

const singleRegistry = (driver = fakeDriver('fake')) => bus.createRegistry({ drivers: { [driver.id]: driver } });
const gate = (message) => ({ constructor: bus.GateError, message });

test('registry rejects incomplete drivers and unknown defaults', () => {
  assert.throws(() => singleRegistry({ id: 'fake' }), gate(/no id or capabilities/));
  assert.throws(
    () => bus.createRegistry({ drivers: { fake: fakeDriver('fake') }, fallback: 'other' }),
    gate(/fallback/),
  );
});

test('unknown harnesses including inherited keys name the known drivers', () => {
  const registry = singleRegistry();
  for (const id of ['cursor', 'constructor', 'toString', '__proto__']) {
    assert.throws(() => bus.driverFor(registry, id), gate(`harness «${id}» is unknown — known: fake`));
  }
});

test('only legacy records without a harness use the configured fallback', () => {
  const drivers = { fake: fakeDriver('fake') };
  const registry = bus.createRegistry({ drivers, fallback: 'fake' });
  const strict = bus.createRegistry({ drivers });
  for (const record of [{}, { harness: '  ' }, rec('worker:a')]) {
    assert.equal(bus.harnessOf(record, registry), 'fake');
    assert.equal(bus.driverFor(registry, bus.harnessOf(record, registry)), drivers.fake);
  }
  assert.throws(() => bus.driverFor(registry, bus.harnessOf({ harness: 'cursor' }, registry)), gate(/unknown/));
  assert.throws(() => bus.driverFor(strict, bus.harnessOf({}, strict)), gate(/not named/));
});

test('stop requires both a declaration and an operation', () => {
  assert.throws(() => bus.requireCapability(fakeDriver('fake'), 'stop'), gate(/cannot stop/));
  const lying = fakeDriver('fake', { stop: true, omit: ['stop'] });
  assert.throws(() => bus.requireCapability(lying, 'stop'), gate(/declared stop but has no such operation/));
});

test('a harness property is asked by the flag, not by operation presence', () => {
  const full = fakeDriver('fake', {
    features: { denyTools: true, mcpDenyTools: true, systemPrompt: true, sessionList: true, enter: true },
  });
  for (const feature of ['denyTools', 'mcpDenyTools', 'systemPrompt', 'sessionList', 'enter']) {
    assert.equal(bus.hasFeature(full, feature), true, feature);
  }
  // Declared as false — "cannot", and that is the case the flag was introduced
  // for: a read-only participant does not exist on such a harness at all.
  const half = fakeDriver('fake', { features: { denyTools: false, sessionList: true } });
  assert.equal(bus.hasFeature(half, 'denyTools'), false);
  assert.equal(bus.hasFeature(half, 'sessionList'), true);
  // The flag is not there AT ALL — a driver of the previous contract edition.
  // It is read as "cannot": the silent "it probably can" is exactly what the
  // flag guards against.
  const old = fakeDriver('fake');
  for (const feature of ['denyTools', 'mcpDenyTools', 'systemPrompt', 'sessionList', 'enter']) {
    assert.equal(bus.hasFeature(old, feature), false, feature);
  }
});

test('the capabilities snapshot carries the new flags, and a former-edition record is read without them', () => {
  const task = newTask();
  const driver = fakeDriver('fake', {
    features: { denyTools: true, mcpDenyTools: true, systemPrompt: false, sessionList: true, enter: false },
  });
  const registry = singleRegistry(driver);
  const { meta } = bus.openParticipant(
    home,
    task,
    rec('worker:a', { harness: 'fake', sessionRef: 'sess-a' }),
    registry,
  );
  const p = meta.participants.find((x) => bus.addressOf(x) === 'worker:a');
  assert.deepEqual(p.capabilities, {
    spawn: true,
    attach: false,
    activation: 'push',
    inspect: true,
    stop: false,
    denyTools: true,
    mcpDenyTools: true,
    systemPrompt: false,
    sessionList: true,
    enter: false,
  });
  // A record made BEFORE the contract extension must be accepted by the schema
  // as-is: such records sit in live journals, and were it to require the new
  // fields, a task of the previous release would stop reading entirely —
  // together with its participants, mailboxes, and the cleanup after it.
  const { meta: old } = bus.openParticipant(
    home,
    task,
    rec('worker:b', { harness: 'fake', sessionRef: 'sess-b' }),
    bus.createRegistry({
      drivers: { fake: fakeDriver('fake') },
    }),
  );
  const q = old.participants.find((x) => bus.addressOf(x) === 'worker:b');
  assert.deepEqual(Object.keys(q.capabilities).sort(), ['activation', 'attach', 'inspect', 'spawn', 'stop']);
  // And such a journal is read whole, not "except this participant".
  assert.equal(engine.readTask(task).participants.length, old.participants.length);
});

// --- managed and attached: the participant record ------------------------------------

test('managed: the participant record carries harness, mode, ref, and the capabilities snapshot', () => {
  const task = newTask();
  const registry = singleRegistry();
  const { driver, meta } = bus.openParticipant(
    home,
    task,
    rec('worker:a', { harness: 'fake', sessionRef: 'sess-a' }),
    registry,
  );
  assert.equal(driver.id, 'fake');
  const p = meta.participants.find((x) => bus.addressOf(x) === 'worker:a');
  assert.equal(p.harness, 'fake');
  assert.equal(p.mode, 'managed');
  assert.equal(p.sessionRef, 'sess-a');
  assert.deepEqual(p.capabilities, { spawn: true, attach: false, activation: 'push', inspect: true, stop: false });
});

test('attaching requires the driver’s own attach capability', () => {
  const task = newTask();
  const open = (attach) =>
    bus.openParticipant(
      home,
      task,
      rec('worker:a', { sessionRef: 'sess-a' }),
      singleRegistry(fakeDriver('fake', { attach })),
      { mode: 'attached' },
    );
  assert.throws(() => open(false), gate(/cannot attach/));
  assert.equal(open(true).meta.participants.find((p) => bus.addressOf(p) === 'worker:a').mode, 'attached');
});

for (const [reason, participant, options, message] of [
  ['unknown harness', { harness: 'cursor', sessionRef: 'sess-a' }, {}, /unknown/],
  ['undeclared spawn', { sessionRef: 'sess-a' }, { spawn: false }, /cannot spawn/],
  ['missing session reference', {}, {}, /session reference/],
]) {
  test(`${reason} refuses before participant registration`, () => {
    const task = newTask();
    const registry = singleRegistry(fakeDriver('fake', options));
    const journal = () => readFileSync(engine.taskFile(task));
    const before = journal();
    assert.throws(() => bus.openParticipant(home, task, rec('worker:a', participant), registry), gate(message));
    assert.deepEqual(journal(), before);
    assert.equal(
      engine.readTask(task).participants.some((p) => bus.addressOf(p) === 'worker:a'),
      false,
    );
  });
}

test('stop only kills managed: attached refuses by mode, not by capability', async () => {
  const driver = fakeDriver('fake', { attach: true, stop: true });
  const registry = singleRegistry(driver);
  const managed = rec('worker:a', { harness: 'fake', mode: 'managed', sessionRef: 'sess-a' });
  const attached = rec('worker:b', { harness: 'fake', mode: 'attached', sessionRef: 'sess-b' });

  const stopped = await bus.stopParticipant(managed, registry);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.deepEqual(driver.calls.stop, ['sess-a']);
  await assert.rejects(bus.stopParticipant(attached, registry), gate(/(?=.*mode «attached»)(?=.*did not launch)/));
  assert.deepEqual(driver.calls.stop, ['sess-a']);
  for (const record of [
    { sessionRef: 'sess-c' },
    { sessionRef: 'sess-c', mode: '  ' },
    rec('worker:c', { sessionRef: 'sess-c' }),
  ]) {
    assert.equal(bus.modeOf(record), 'managed');
    assert.equal(bus.isManaged(record), true);
  }
  assert.equal(bus.modeOf(rec(bus.ORCHESTRATOR)), null);
  assert.equal(bus.isManaged(rec(bus.ORCHESTRATOR)), false);
});

test('an unfamiliar mode is not counted as managed — neither a case typo nor junk', async () => {
  const driver = fakeDriver('fake', { stop: true });
  const registry = singleRegistry(driver);
  // "If not attached, then managed" would stop a session the driver did not
  // launch: a hand-edited field can be a typo or junk.
  for (const mode of ['Attached', 'MANAGED', 'something else', 'managed ']) {
    const p = rec('worker:a', { harness: 'fake', mode, sessionRef: 'sess-a' });
    const known = mode.trim() === 'managed';
    assert.equal(bus.isManaged(p), known, `mode=${JSON.stringify(mode)}`);
    if (known) continue;

    await assert.rejects(bus.stopParticipant(p, registry), gate(/does not know this mode|mode «attached»/), mode);
  }
  assert.deepEqual(driver.calls.stop, []);
});

test('managed stop refuses an unavailable operation without calling the driver', async () => {
  for (const stop of [false, true]) {
    const driver = fakeDriver('fake', { stop, omit: ['stop'] });
    await assert.rejects(
      bus.stopParticipant(rec('worker:a', { sessionRef: 'sess-a' }), singleRegistry(driver)),
      gate(stop ? /declared stop but has no such operation/ : /cannot stop/),
    );
    assert.deepEqual(driver.calls.stop, []);
  }
});

test('the snapshot is assembled through the registry and keyed by participant address', () => {
  const task = newTask();
  const driver = fakeDriver('fake', {
    view: (ref) =>
      ref === 'sess-b'
        ? { state: 'stale', busy: false, stall: null, id: 'id-b' }
        : { state: 'alive', busy: true, stall: null, id: 'id-a', note: 'busy' },
  });
  const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a' });
  put(task, 'worker:b', { harness: 'fake', sessionRef: 'sess-b' });
  const snap = bus.snapshotSessions(engine.readTask(task).participants, registry);
  assert.deepEqual(Object.keys(snap).sort(), ['worker:a', 'worker:b']);
  assert.equal(snap['worker:a'].busy, true);
  assert.equal(snap['worker:b'].state, 'stale');
  // The task owner carries no session reference — it is not in the snapshot
  // at all, and that is not "vanished".
  assert.equal(Object.hasOwn(snap, bus.ORCHESTRATOR), false);
  assert.equal(bus.liveParticipant(rec(bus.ORCHESTRATOR), snap), 'unknown');
});

test('the driver did not parse the state — there is no snapshot at all', () => {
  const task = newTask();
  const registry = bus.createRegistry({ drivers: { fake: fakeDriver('fake', { view: () => null }) } });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a' });
  assert.equal(bus.snapshotSessions(engine.readTask(task).participants, registry), null);
  // Unknown is not death: the stalled list does not invent it.
  assert.equal(bus.blockedParticipants(home, task, engine.readTask(task).participants, null), null);
});

// --- unknown: there is no one to ask ------------------------------------------
//
// Two kinds of participant there is nothing to ask about: there is no driver
// for its harness in the map, and there is a driver but `inspect` is not
// declared. Both must be read as UNKNOWN, not as death: taking them for dead,
// the mechanism would stop a live task's listener, report "GONE" about a
// working session, and wipe its config in cleanup.

test('a foreign harness does not bring the snapshot down, it gives that participant unknown', () => {
  const task = newTask();
  const driver = fakeDriver('fake');
  const registry = singleRegistry(driver);
  put(task, 'worker:a', { harness: 'cursor', sessionRef: 'sess-a', started: '2020-01-01T00:00:00.000Z' });
  put(task, 'worker:b', { harness: 'fake', sessionRef: 'sess-b', started: '2020-01-01T00:00:00.000Z' });
  const ps = engine.readTask(task).participants;
  const snap = bus.snapshotSessions(ps, registry);
  assert.equal(snap['worker:a'].state, 'unknown', 'the snapshot assembled, it did not throw');
  assert.equal(snap['worker:b'].state, 'alive');
  assert.equal(
    bus.liveParticipant(
      ps.find((p) => bus.addressOf(p) === 'worker:a'),
      snap,
    ),
    'unknown',
  );
  // The unknown is not stopped and is not reported.
  assert.ok(bus.liveWatched(home, task, snap).includes('worker:a'));
  assert.deepEqual(bus.blockedParticipants(home, task, ps, snap), []);
});

test('a driver without inspect is also unknown: a live session is not given out as dead', (t) => {
  const task = newTask();
  const blind = fakeDriver('blind', { inspect: false, omit: ['inspect'] });
  const registry = bus.createRegistry({ drivers: { blind }, fallback: 'blind' });
  put(task, 'worker:a', { harness: 'blind', sessionRef: 'sess-a', started: '2020-01-01T00:00:00.000Z' });
  const ps = engine.readTask(task).participants;
  const snap = bus.snapshotSessions(ps, registry);
  assert.equal(snap['worker:a'].state, 'unknown');
  assert.equal(bus.liveParticipant(ps[0], snap), 'unknown');
  assert.deepEqual(bus.blockedParticipants(home, task, ps, snap), [], 'there is no GONE report');
  assert.deepEqual(bus.liveWatched(home, task, snap), ['worker:a'], 'not dropped from the live set');
  return t.test('the warden of a live task does not go out', () => {
    // The warden seat is taken for real: `beatRound` first of all extends its
    // own mark, and without it it would exit on "another process took the
    // seat", not on emptiness.
    bus.claimWarden(home, task);
    assert.equal(bus.beatRound(home, task, Date.now(), { sessions: snap }), null);
  });
});

const refusal = 'no state home for fake: set PROMPTOBUS_FAKE_HOME, or answer harnessStateHome';
for (const [error, stall] of [
  [new bus.GateError(refusal), { kind: 'unknown', reason: refusal }],
  [new Error('driver failed'), null],
]) {
  test(`${error.constructor.name} isolates the failed inspection and keeps the next session alive`, () => {
    const task = newTask();
    const failing = fakeDriver('failing', {
      view: () => {
        throw error;
      },
    });
    const registry = bus.createRegistry({ drivers: { failing, healthy: fakeDriver('healthy') } });
    put(task, 'worker:a', { harness: 'failing', sessionRef: 'sess-a' });
    put(task, 'worker:b', { harness: 'healthy', sessionRef: 'sess-b' });
    const snap = bus.snapshotSessions(engine.readTask(task).participants, registry);
    assert.deepEqual(snap['worker:a'], { state: 'unknown', busy: false, stall, id: null });
    assert.equal(snap['worker:b'].state, 'alive');
  });
}
test('status names a registry refusal and keeps the reasonless unknown sentence', () => {
  const root = path.join(SB, 'status-workspace');
  mkdirSync(root, { recursive: true });
  const standalone = createStandaloneHost({ cwd: root });
  // This host deliberately has no answer for the registry. It exercises the same
  // missing-home gate as a consumer host that has not declared one.
  const host = { ...standalone, harnessStateHome: () => null };
  const homeForStatus = store.promptobusHome(root, host);
  const task = 'status-t20260909-450001';
  store.createTask(homeForStatus, { id: task, title: 'registry refusal', owner: 'pb45-status-owner' });
  store.upsertParticipant(
    homeForStatus,
    task,
    store.participantRecord('worker:cursor', {
      harness: 'cursor',
      name: 'cursor-status-session',
    }),
  );

  const before = process.env.PROMPTOBUS_CURSOR_HOME;
  delete process.env.PROMPTOBUS_CURSOR_HOME;
  bindHarnessHomes(null);
  try {
    const refused = capture(() => status(host, { task }));
    assert.match(refused, /worker:cursor/);
    assert.match(refused, /PROMPTOBUS_CURSOR_HOME/);
    assert.match(refused, /harnessStateHome/);
    assert.doesNotMatch(refused, /there is nobody to ask about it/);

    const reasonless = capture(() =>
      status(host, {
        task,
        sessions: {
          'worker:cursor': { state: 'unknown', busy: false, stall: null, id: null },
        },
      }),
    );
    assert.match(
      reasonless,
      /session state "cursor-status-session" is unknown: harness "cursor" — there is nobody to ask about it/,
    );
  } finally {
    if (before === undefined) delete process.env.PROMPTOBUS_CURSOR_HOME;
    else process.env.PROMPTOBUS_CURSOR_HOME = before;
    bindHarnessHomes(null);
  }
});

// --- the stall report carries the record harness ----------------------------
//
// The stall route is a command of a SPECIFIC harness, and it must be asked of
// the driver that parsed the state. By this point the snapshot is already
// assembled, the registry is not passed into the parse at all, so the harness
// travels as a field of the stall record itself.

test('the stall record names the participant harness — the consumer takes the route driver by it', () => {
  const task = newTask();
  const stall = { state: 'alive', busy: false, stall: { kind: 'permission', reason: 'permission prompt' }, id: 'id-a' };
  const registry = bus.createRegistry({
    drivers: { fake: fakeDriver('fake', { view: () => stall }) },
    fallback: 'fake',
  });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a', started: '2020-01-01T00:00:00.000Z' });
  const ps = engine.readTask(task).participants;
  const snap = bus.snapshotSessions(ps, registry);
  const stalled = bus.blockedParticipants(home, task, ps, snap);
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].harness, 'fake');
  // Former-CLI records do not carry a `harness` field at all — then `null`,
  // and the consumer takes the `fallback` of its registry. Inventing a name
  // for them is not allowed: a foreign one would send the route to a driver
  // that did not raise this session.
  const legacy = [{ ...ps.find((x) => bus.addressOf(x) === 'worker:a'), harness: undefined }];
  const legacySnap = { 'worker:a': stall };
  assert.equal(bus.blockedParticipants(home, task, legacy, legacySnap)[0].harness, null);
});

// --- push: activation through the driver --------------------------------------------

test('a push-driver wakes the addressee of the unread, and the notification carries excerpts', async (t) => {
  const task = newTask();
  const driver = fakeDriver('fake');
  const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a' });
  bus.writeWake(home, task, 'worker:a', { socket: path.join(SB, 'a.sock') });
  send(task, 'worker:a', 'task', 'first');

  const r = await bus.supervisorRound(home, task, { registry });
  await t.test('the knock went once and to the addressee', () => {
    assert.equal(driver.calls.activate.length, 1);
    assert.equal(driver.calls.activate[0].target.ref, 'sess-a');
    assert.equal(driver.calls.activate[0].target.endpoint.socket, path.join(SB, 'a.sock'));
  });
  await t.test('the notification carries the task, the address, the count, and the message bodies', () => {
    const n = driver.calls.activate[0].notification;
    assert.equal(n.kind, 'unread');
    assert.equal(n.task, task);
    assert.equal(n.address, 'worker:a');
    assert.equal(n.unread, 1);
    assert.equal(n.messages.length, 1);
    assert.equal(n.messages[0].body, 'first');
    assert.equal(n.messages[0].type, 'task');
    assert.equal(n.messages[0].from, bus.ORCHESTRATOR);
    assert.ok(n.messages[0].id, 'the excerpt has an id — the repeat cutoff goes by it');
  });
  await t.test('the round event is named', () => {
    assert.ok(
      r.events.some((e) => /notification worker:a/.test(e)),
      r.events.join('\n'),
    );
  });
});

function workerStatus(task) {
  const text = capture(() => status(path.dirname(home), { task, sessions: {} }));
  const line = text.split('\n').find((line) => line.trimStart().startsWith('worker:a ·'));
  assert.ok(line, text);
  return line;
}

for (const code of ['EACCES', 'schema-invalid']) {
  test(`${code} inbox reference is reported until recovery or quarantine`, async () => {
    const task = newTask();
    const driver = fakeDriver('fake');
    const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
    put(task, 'worker:a', { sessionRef: 'sess-a' });
    bus.writeWake(home, task, 'worker:a', { socket: path.join(SB, code + '.sock') });
    const box = engine.inboxPath(task, 'worker-a');
    const transient = code === 'EACCES';
    if (transient) send(task, 'worker:a', 'task', 'the first message');
    const body = transient ? 'the second message' : 'the intact message';
    const intact = send(task, 'worker:a', 'task', body).message;
    const ref = transient ? readdirSync(box).sort()[0] : '20260926T000000000-0001-malformed.json';
    if (!transient) writeFileSync(path.join(box, ref), '{not json');
    assert.equal(readdirSync(box).length, 2);
    const faults = (step, info) => {
      if (transient && step === 'inbox-read' && info.mode === 'glance' && info.name === ref)
        throw Object.assign(new Error('EACCES: injected inbox read refusal'), { code });
    };
    const round = await bus.supervisorRound(home, task, { registry, faults });
    const note = driver.calls.activate[0].notification;
    const postcard = previewBlock(note.messages);
    assert.equal(note.unread, 2);
    assert.match(postcard, /— task from orchestrator · \S+: text 18 characters — fetch the mailbox/);
    assert.ok(!postcard.includes(body), postcard);
    for (const text of [code, ref]) assert.ok(postcard.includes(text), postcard);
    const broken = note.messages.find((m) => m.type === 'mailbox-broken');
    assert.ok(broken?.ts, postcard);
    if (!transient) assert.equal(broken.body, `unreadable ref ${ref}: schema-invalid`);
    assert.ok(
      round.events.some((e) => e.includes(`${code} ${ref}`)),
      round.events.join('\n'),
    );
    const line = workerStatus(task);
    assert.ok(line.includes(`unreadable refs: ${code} ${ref}`), line);
    assert.ok(existsSync(path.join(box, ref)), 'glance retains the ref');
    const health = () => bus.readHealth(home, task)['worker:a'];
    const retry = Date.parse(health().triedAt) + bus.KNOCK_RETRY_SEC * 1000 + 1;
    const covered = [[task, 'worker-a', intact.id]];
    if (!transient) assert.deepEqual(health().coveredUnread, covered);
    await bus.supervisorRound(home, task, { registry, now: retry });
    const second = driver.calls.activate[1].notification;
    if (transient) assert.ok(second.messages.some((m) => m.body === 'the first message'));
    else {
      const card = previewBlock(second.messages);
      assert.doesNotMatch(card, /task from orchestrator/);
      assert.ok(card.includes(ref), card);
      assert.deepEqual(health().coveredUnread, covered);
      const read = store.readInbox(home, task, 'worker:a');
      assert.ok(
        read.broken.some((line) => line.includes(ref)),
        read.broken.join('\n'),
      );
      assert.ok(!existsSync(path.join(box, ref)));
      assert.ok(existsSync(path.join(store.brokenDir(home, task, 'worker:a'), ref)));
      await bus.supervisorRound(home, task, { registry, now: retry + 1 });
    }
    assert.doesNotMatch(workerStatus(task), /unreadable refs:/);
  });
}
test('a pull-driver does not wake at all, but its unread is visible', async () => {
  const task = newTask();
  const driver = fakeDriver('fake', { activation: 'pull' });
  const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a' });
  bus.writeWake(home, task, 'worker:a', { socket: path.join(SB, 'pull.sock') });
  send(task, 'worker:a', 'task', 'waiting');

  await bus.supervisorRound(home, task, { registry });
  assert.equal(driver.calls.activate.length, 0, 'a pull-driver does not wake the session');
  const h = bus.readHealth(home, task)['worker:a'];
  assert.equal(h.unread, 1);
  assert.equal(h.channel, 'pull');
  // Silence of such a participant is visible by the same threshold as for
  // push: the channel has nothing to do with it.
  const late = Date.now() + (bus.SILENCE_SEC + 60) * 1000;
  const r = await bus.supervisorRound(home, task, { registry, now: late });
  assert.ok(
    r.events.some((e) => /SILENT worker:a/.test(e)),
    r.events.join('\n'),
  );
});

test('an activation refusal of one participant does not block the others', async (t) => {
  const task = newTask();
  const driver = fakeDriver('fake', {
    reply: (target) => {
      if (target.ref === 'sess-a') throw new Error('channel severed');
      return { ok: true };
    },
  });
  const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
  for (const [addr, ref] of [
    ['worker:a', 'sess-a'],
    ['worker:b', 'sess-b'],
  ]) {
    put(task, addr, { harness: 'fake', sessionRef: ref });
    bus.writeWake(home, task, addr, { socket: path.join(SB, `${ref}.sock`) });
    send(task, addr, 'task', `for ${addr}`);
  }
  const r = await bus.supervisorRound(home, task, { registry });
  await t.test('both participants were walked, the round was not cut short', () => {
    assert.equal(driver.calls.activate.length, 2);
    assert.equal(r.stop, null);
  });
  await t.test('the fallen one got a channel fallback with the reason', () => {
    const h = bus.readHealth(home, task);
    assert.equal(h['worker:a'].channel, 'self-wake');
    assert.equal(h['worker:a'].knockError, 'channel severed');
    // A successful knock writes `options.knockChannel`; on the stand-in
    // driver the default is `socket`, as on Claude Code.
    assert.equal(h['worker:b'].channel, 'socket');
    assert.equal(h['worker:b'].knocks, 1);
    // The refusal journal for channel `socket` is still the word "socket" —
    // the Claude Code form.
    assert.ok(
      r.events.some((e) => /socket did not accept the notification \(channel severed\)/.test(e)),
      r.events.join('\n'),
    );
  });
});

for (const ok of [true, false]) {
  test(`${ok ? 'accepted' : 'failed'} knock records the driver channel in health or diagnostics`, async () => {
    const task = newTask();
    const drivers = {};
    const channels = [
      ['a', 'cursor-like', 'inject', 'channel severed'],
      ['b', 'codex-like', 'rpc', 'holder gone'],
    ];
    for (const [name, harness, knockChannel, error] of channels) {
      const addr = `worker:${name}`;
      drivers[harness] = fakeDriver(harness, { knockChannel, reply: () => (ok ? { ok } : { ok, error }) });
      put(task, addr, { harness, sessionRef: `sess-${name}` });
      bus.writeWake(home, task, addr, { socket: path.join(SB, `${name}.sock`) });
      send(task, addr, 'task', `for ${addr}`);
    }
    const { events } = await bus.supervisorRound(home, task, { registry: bus.createRegistry({ drivers }) });
    const health = bus.readHealth(home, task);
    for (const [name, harness, channel, error] of channels) {
      assert.equal(drivers[harness].calls.activate.length, 1, harness);
      assert.equal(health[`worker:${name}`].channel, ok ? channel : 'self-wake');
      if (!ok)
        assert.ok(
          events.some((e) => e.includes(`worker:${name}: ${channel} did not accept the notification (${error})`)),
          events.join('\n'),
        );
    }
    assert.ok(!events.some((e) => e.includes('socket did not accept')), events.join('\n'));
  });
}
test('supervisor accepts only the recorded reviewer generation and prioritizes live sessions', async () => {
  const address = 'reviewer:orders';
  const launch = { reviewLaunchId: 'generation' };
  const admitted = { ...launch, sessionId: 'native' };
  const revoked = { ...launch, revokedReviewLaunchId: 'generation' };
  const stop = { launchId: 'generation', sessionId: 'native' };
  const refused = { ...stop, refusedBeforeAdmission: true };
  for (const [label, fields, receipt, state, channel] of [
    ['live', admitted, stop, 'alive', 'socket'],
    ['stopped', admitted, stop, 'unknown', 'stopped'],
    ['different session', admitted, { ...stop, sessionId: 'other' }, 'unknown', 'unknown'],
    ['admitted refusal', admitted, refused, 'unknown', 'unknown'],
    ['malformed refusal flag', admitted, { ...stop, refusedBeforeAdmission: 'true' }, 'unknown', 'unknown'],
    ['revoked admission', { ...admitted, ...revoked }, stop, 'unknown', 'unknown'],
    ['unrevoked launch', launch, refused, 'unknown', 'unknown'],
    ['refused', revoked, refused, 'unknown', 'stopped'],
    ['no session', revoked, { ...refused, sessionId: undefined }, 'unknown', 'unknown'],
    ['empty session', revoked, { ...refused, sessionId: '' }, 'unknown', 'unknown'],
    ['blank session', revoked, { ...refused, sessionId: ' ' }, 'unknown', 'unknown'],
    ['wrong launch', revoked, { ...refused, launchId: 'other' }, 'unknown', 'unknown'],
    ['blank launch', { ...admitted, reviewLaunchId: ' ' }, { ...stop, launchId: ' ' }, 'unknown', 'unknown'],
    ['retained record', { ...revoked, sessionRecord: '/record' }, refused, 'unknown', 'unknown'],
    ['retained session', { ...revoked, session: 'native' }, refused, 'unknown', 'unknown'],
  ]) {
    const task = newTask();
    const driver = fakeDriver('fake', { view: () => ({ state }) });
    driver.reviewStop = (p) => p.metadata.receipt;
    const registry = singleRegistry(driver);
    put(task, address, { sessionRef: 'ref', ...fields, receipt });
    bus.writeWake(home, task, address, { socket: path.join(SB, 'review.sock') });
    send(task, address, 'task', 'review');
    const sessions = bus.snapshotSessions(engine.readTask(task).participants, registry);
    await bus.supervisorRound(home, task, { registry, sessions });
    assert.equal(bus.readHealth(home, task)[address].channel, channel, label);
    assert.equal(driver.calls.activate.length, state === 'alive' ? 1 : 0, label);
  }
});

test('a participant with an unknown harness does not take the round, it stays a journal line', async () => {
  const task = newTask();
  const driver = fakeDriver('fake');
  const registry = singleRegistry(driver);
  put(task, 'worker:a', { harness: 'cursor', sessionRef: 'sess-a' });
  put(task, 'worker:b', { harness: 'fake', sessionRef: 'sess-b' });
  for (const addr of ['worker:a', 'worker:b']) {
    bus.writeWake(home, task, addr, { socket: path.join(SB, `${addr.replace(':', '-')}.sock`) });
    send(task, addr, 'task', 'hello');
  }
  const r = await bus.supervisorRound(home, task, { registry });
  assert.equal(r.stop, null);
  assert.equal(driver.calls.activate.length, 1, 'the known harness was woken');
  const h = bus.readHealth(home, task);
  assert.equal(h['worker:a'].channel, 'no-driver');
  assert.match(String(h['worker:a'].knockError), /«cursor» is unknown/);
  assert.ok(
    r.events.some((e) => /nothing to wake with worker:a/.test(e)),
    r.events.join('\n'),
  );
});

// --- state survives process death ------------------------------------

test('the warden fell and came back — the state is in place, there is no second knock', async (t) => {
  const task = newTask();
  const sock = path.join(SB, 'restart.sock');
  const first = fakeDriver('fake');
  const registry = (d) => bus.createRegistry({ drivers: { fake: d }, fallback: 'fake' });
  put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a' });
  bus.writeWake(home, task, 'worker:a', { socket: sock });
  const firstMessage = send(task, 'worker:a', 'task', 'first').message;
  await bus.supervisorRound(home, task, { registry: registry(first) });
  const covered = bus.readHealth(home, task)['worker:a'].coveredUnread;
  assert.deepEqual(covered, [[task, 'worker-a', firstMessage.id]]);

  // "Restart": a fresh driver and a fresh registry, as after process death.
  // The warden has no state of its own — everything it knew sits in the
  // task store.
  const second = fakeDriver('fake');
  await bus.supervisorRound(home, task, { registry: registry(second) });
  await t.test('the re-knock threshold survived the restart — there is no second knock', () => {
    assert.equal(second.calls.activate.length, 0);
    assert.equal(bus.readHealth(home, task)['worker:a'].knocks, 1);
    assert.deepEqual(bus.readHealth(home, task)['worker:a'].coveredUnread, covered);
  });

  // Past the coalescing window: under it the new message waits for the take instead.
  const secondMessage = send(task, 'worker:a', 'status', 'second').message;
  const third = fakeDriver('fake');
  await bus.supervisorRound(home, task, {
    registry: registry(third),
    now: Date.now() + bus.KNOCK_COALESCE_SEC * 1000 + 1000,
  });
  await t.test('unread coverage survived too: the notification has only the new identity', () => {
    assert.equal(third.calls.activate.length, 1);
    const msgs = third.calls.activate[0].notification.messages;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].body, 'second');
    assert.equal(msgs[0].id, secondMessage.id);
    assert.ok(
      !covered.some((key) => key[2] === secondMessage.id),
      'the new identity was not covered by the previous knock',
    );
    assert.deepEqual(bus.readHealth(home, task)['worker:a'].coveredUnread, [
      [task, 'worker-a', firstMessage.id],
      [task, 'worker-a', secondMessage.id],
    ]);
  });
});

for (const [contact, options] of [
  ['push', {}],
  ['no contact', { reply: () => ({ ok: false, error: 'socket did not reply' }) }],
  ['pull', { activation: 'pull' }],
]) {
  test(`permission stall with ${contact} owner is recorded once without activation`, async () => {
    const task = newTask();
    const stall = {
      state: 'alive',
      busy: false,
      stall: { kind: 'permission', reason: 'permission prompt' },
      id: 'id-a',
    };
    const driver = fakeDriver('fake', {
      ...options,
      view: (ref) => (ref === 'sess-a' ? stall : { state: 'alive', busy: false, stall: null, id: null }),
    });
    const registry = bus.createRegistry({ drivers: { fake: driver }, fallback: 'fake' });
    put(task, 'worker:a', { harness: 'fake', sessionRef: 'sess-a', started: '2020-01-01T00:00:00.000Z' });
    put(task, bus.ORCHESTRATOR, { harness: 'fake', sessionRef: 'sess-o' });
    if (contact !== 'no contact') bus.writeWake(home, task, bus.ORCHESTRATOR, { socket: path.join(SB, 'orch.sock') });
    const snap = bus.snapshotSessions(engine.readTask(task).participants, registry);

    const first = await bus.stallRound(home, task, { sessions: snap });
    assert.equal(driver.calls.activate.length, 0);
    assert.equal(first.length, 1);
    assert.equal(first[0].address, 'worker:a');
    assert.equal(first[0].kind, 'permission');
    assert.equal(first[0].reason, 'permission prompt');
    assert.equal(first[0].id, 'id-a');

    const journal = () => readFileSync(bus.stallsFile(home, task), 'utf8');
    const before = journal();
    assert.match(before, /permission prompt/);
    await bus.stallRound(home, task, { sessions: snap });
    assert.equal(driver.calls.activate.length, 0);
    assert.equal(journal(), before);
  });
}

test('the state-machine intervals are the same numbers that were in the CLI warden', () => {
  assert.equal(bus.TICK_MS, 1000);
  assert.equal(bus.KNOCK_RETRY_SEC, 120);
  assert.equal(bus.SILENCE_SEC, 900);
  assert.equal(bus.WARDEN_TOTAL_SEC, 6 * 3600);
  assert.equal(bus.WARDEN_ABSOLUTE_SEC, 72 * 3600);
  assert.equal(bus.ROUND_FAIL_LIMIT, 3);
  assert.equal(bus.SPAWN_GRACE_SEC, 30);
});

// --- role capabilities, read-only, MCP deny, and launch reservation --------

function roleDriver(id, { caps = {}, omit = [], roleRefusal, reservesLaunchId } = {}) {
  const counts = { prepare: 0, spawn: 0 };
  const base = fakeDriver(id, {
    stop: true,
    features: {
      denyTools: true,
      mcpDenyTools: true,
      workerLift: true,
      reviewerLift: true,
      teamleadLift: true,
      reporterLift: true,
      approverLift: true,
      ...caps,
    },
    omit,
  });
  if (!omit.includes('prepare')) {
    base.prepare = () => {
      counts.prepare += 1;
      return { argv: [], mcpConfig: {}, settings: {}, files: [] };
    };
  }
  if (!omit.includes('spawn')) {
    base.spawn = async () => {
      counts.spawn += 1;
      return { ok: true };
    };
  }
  if (!omit.includes('mcpDenyTools')) {
    base.mcpDenyTools = (tools) => tools.map((t) => `${t.server}:${t.tool}`);
  }
  if (roleRefusal) base.roleRefusal = roleRefusal;
  if (reservesLaunchId) base.reservesLaunchId = reservesLaunchId;
  base.counts = counts;
  return base;
}

test('driver selection by role capabilities and refusal when role support is absent', () => {
  const full = roleDriver('full');
  const workerOnly = roleDriver('worker-only', {
    caps: {
      reviewerLift: false,
      teamleadLift: false,
      reporterLift: false,
      approverLift: false,
      denyTools: false,
      mcpDenyTools: false,
    },
    roleRefusal: (role) => (role === 'teamlead' ? 'custom teamlead refusal' : null),
  });
  const registry = bus.createRegistry({ drivers: { full, 'worker-only': workerOnly } });

  assert.deepEqual(
    bus.eligibleDriversForRole(registry, 'worker').map((d) => d.id),
    ['full', 'worker-only'],
  );
  for (const role of ['reviewer', 'approver', 'teamlead', 'reporter']) {
    assert.deepEqual(
      bus.eligibleDriversForRole(registry, role).map((d) => d.id),
      ['full'],
      role,
    );
  }

  const task = newTask();
  const before = readFileSync(engine.taskFile(task), 'utf8');

  for (const role of ['reviewer', 'approver', 'teamlead', 'reporter']) {
    assert.throws(
      () => bus.requireRoleCapabilities(workerOnly, role),
      role === 'teamlead' ? gate('custom teamlead refusal') : bus.GateError,
      role,
    );
  }
  assert.equal(readFileSync(engine.taskFile(task), 'utf8'), before);
  assert.equal(workerOnly.counts.prepare, 0);
  assert.equal(workerOnly.counts.spawn, 0);
});

const allRoles = ['worker', 'teamlead', 'reviewer', 'reporter', 'approver'];
const restricted = ['reviewer', 'reporter', 'approver'];
for (const [reason, options, denied, message] of [
  ['read-only flag', { caps: { denyTools: false } }, ['reviewer', 'reporter'], /cannot strip session tools/],
  ['MCP denial flag', { caps: { mcpDenyTools: false } }, restricted, /mcpDenyTools/],
  ['MCP denial method', { omit: ['mcpDenyTools'] }, restricted, /mcpDenyTools/],
  ['prepare', { omit: ['prepare'] }, allRoles, /cannot spawn/],
  ['spawn', { omit: ['spawn'] }, allRoles, /cannot spawn/],
]) {
  test(`missing ${reason} excludes only dependent roles before prepare, spawn or journal writes`, () => {
    const task = newTask();
    const before = readFileSync(engine.taskFile(task));
    const driver = roleDriver('limited', options);
    const registry = singleRegistry(driver);
    for (const role of allRoles) {
      const eligible = bus.eligibleDriversForRole(registry, role);
      assert.deepEqual(
        eligible.map((d) => d.id),
        denied.includes(role) ? [] : ['limited'],
        role,
      );
      if (denied.includes(role)) assert.throws(() => bus.requireRoleCapabilities(driver, role), gate(message), role);
      else assert.equal(bus.roleCapabilityRefusal(driver, role), null, role);
    }
    assert.deepEqual(readFileSync(engine.taskFile(task)), before);
    assert.deepEqual(driver.counts, { prepare: 0, spawn: 0 });
  });
}
test('driver launchReservation flag and reservesLaunchId hook control launch reservation', () => {
  const plain = roleDriver('plain');
  const reserved = roleDriver('reserved', { caps: { launchReservation: true } });
  const selective = roleDriver('selective', {
    caps: { launchReservation: false },
    reservesLaunchId: (role) => role === 'worker' || role === 'reviewer',
  });
  assert.equal(bus.reservesLaunchId(plain, 'worker'), false);
  assert.equal(bus.reservesLaunchId(reserved, 'worker'), true);
  assert.equal(bus.reservesLaunchId(reserved, 'reviewer'), true);
  assert.equal(bus.reservesLaunchId(selective, 'worker'), true);
  assert.equal(bus.reservesLaunchId(selective, 'reviewer'), true);
  assert.equal(bus.reservesLaunchId(selective, 'reporter'), false);
});

test('legacy participant snapshots remain readable alongside new role capability snapshots', () => {
  const legacy = rec('worker:old', { harness: 'fake', mode: 'managed', sessionRef: 'old-1' });
  legacy.capabilities = {
    spawn: true,
    attach: false,
    activation: 'push',
    inspect: true,
    stop: true,
    denyTools: true,
    mcpDenyTools: true,
    approverLift: true,
  };
  assert.equal(bus.validate('participant', legacy).ok, true);

  const modern = rec('worker:new', { harness: 'fake', mode: 'managed', sessionRef: 'new-1' });
  modern.capabilities = {
    ...legacy.capabilities,
    workerLift: true,
    reviewerLift: true,
    teamleadLift: true,
    reporterLift: false,
    launchReservation: true,
  };
  assert.equal(bus.validate('participant', modern).ok, true);
});

test('managed HTTP requires every native admission operation independently', () => {
  assert.throws(() => bus.requireManagedHttp(roleDriver('no-http')), gate(/does not declare managedHttp/));
  const valid = {
    ...roleDriver('http', { caps: { managedHttp: true } }),
    replaceMcpServers() {},
    verifyManagedNativeAdmission() {},
    isFreshManagedNativeAdmission: () => true,
  };
  assert.equal(bus.managedHttpRefusal(valid), null);
  bus.requireManagedHttp(valid);
  for (const method of ['replaceMcpServers', 'verifyManagedNativeAdmission', 'isFreshManagedNativeAdmission']) {
    const incomplete = { ...valid };
    delete incomplete[method];
    assert.throws(
      () => bus.requireManagedHttp(incomplete),
      gate(method === 'replaceMcpServers' ? /replace its prepared MCP configuration/ : /verify native admission/),
      method,
    );
  }
  assert.throws(
    () =>
      bus.requireManagedHttp({ ...roleDriver('no-verify', { caps: { managedHttp: true } }), replaceMcpServers() {} }),
    gate(/verify native admission/),
  );
});
