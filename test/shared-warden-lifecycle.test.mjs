import './home.mjs';
import { startHolder } from './warden-holder.mjs';
import { waitFor } from './harness.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { setImmediate as nextTurn } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { makeSandbox } from './sandbox.mjs';
import { capture } from './console.mjs';
import { REGISTRY, driverOf, snapshotOf } from '../lib/drivers.js';
import { status } from '../lib/status.js';
import { stop } from '../lib/stop.js';
import { runTaskWarden, wardenRound, TICK_MS } from '../lib/warden.js';
import { supervisorRound, readHealth } from '../dist/index.js';
import {
  WARDEN_BEAT_SEC,
  createTask,
  participantRecord,
  peekInbox,
  sendMessage,
  upsertParticipant,
  wardenMarkFile,
  writeJsonAtomic,
  writeWake,
} from '../lib/store.js';
import { readWardenMark } from '../dist/sidecar.js';

const ROOT = makeSandbox('promptobus-shared-warden-');
const HOME = path.join(ROOT, '.promptobus');
const tasks = ['one-t20261030-010000', 'two-t20261030-010000', 'pending-t20261030-010000', 'legacy-t20261030-010000'];
const sockDir = path.join(ROOT, 'socks');
mkdirSync(sockDir, { recursive: true });
writeJsonAtomic(path.join(ROOT, 'promptobus.json'), { tools: [] });

for (const outcome of ['knock ok=true', 'knock ok=false', 'still gone', 'foreign prefix']) {
  test(`Claude registration after a missing prebound session checks once before heartbeat, ${outcome}`, async (t) => {
    const ok = outcome === 'knock ok=true';
    const task = `prebound-${outcome.replace(/[^a-z]/g, '-')}-t20261030-010000`;
    const address = 'worker:bound';
    const sessionId = '12345678-1234-4321-8123-123456789abc';
    const fields = { harness: 'claude', sessionRef: 'job', sessionId, started: new Date().toISOString() };
    const controller = new AbortController();
    let listed = false;
    const checks = [],
      attempts = [];
    const start = Date.now();
    const claude = {
      ...REGISTRY.drivers.claude,
      inspect() {
        checks.push(Date.now() - start);
        return {
          state: listed ? 'alive' : 'gone',
          busy: false,
          id: listed ? sessionId.slice(0, 8) : null,
          stall: null,
        };
      },
      async activate() {
        attempts.push(Date.now() - start);
        return ok ? { ok } : { ok, error: 'fixture refusal' };
      },
    };
    createTask(HOME, { id: task, title: 'prebound session', owner: 'root-session' });
    upsertParticipant(HOME, task, participantRecord(address, { ...fields, session: null }));
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const loop = runTaskWarden({
      home: HOME,
      task,
      session: null,
      signal: controller.signal,
      host: { version: '0.31.0', formatStalls: () => [] },
      registry: { ...REGISTRY, drivers: { ...REGISTRY.drivers, claude } },
    });
    t.after(async () => {
      controller.abort();
      await loop;
    });
    const tick = async () => {
      t.mock.timers.tick(TICK_MS);
      await nextTurn();
    };
    await nextTurn();
    await tick();
    listed = outcome !== 'still gone' && outcome !== 'foreign prefix';
    writeWake(HOME, task, address, { socket: 'same', session: sessionId });
    sendMessage(HOME, task, { from: 'orchestrator', to: address, type: 'answer', body: 'unread' });
    await tick();
    assert.deepEqual(checks, [0]);
    assert.equal(readHealth(HOME, task)[address].channel, 'stopped');
    const session = outcome === 'foreign prefix' ? '87654321' : sessionId.slice(0, 8);
    upsertParticipant(HOME, task, participantRecord(address, { ...fields, session }));
    await tick();
    assert.deepEqual(attempts, [], 'publication alone does not prove liveness');
    const beat = WARDEN_BEAT_SEC * 1000;
    for (let elapsed = 4 * TICK_MS; elapsed <= beat + TICK_MS; elapsed += TICK_MS) await tick();
    t.diagnostic(JSON.stringify({ checks, attempts }));
    if (!listed) {
      assert.deepEqual(attempts, []);
      assert.deepEqual(checks, outcome === 'foreign prefix' ? [0, beat] : [0, 3 * TICK_MS, beat]);
      assert.equal(peekInbox(HOME, task, address).messages.length, 1);
      return;
    }
    assert.deepEqual(attempts, [4 * TICK_MS], 'one knock before the heartbeat, no retry on the same unread');
    assert.deepEqual(checks, [0, 3 * TICK_MS, ...(ok ? [4 * TICK_MS] : []), beat]);
    const health = readHealth(HOME, task)[address];
    assert.equal(Boolean(health.knockedAt), ok);
    assert.equal(Date.parse(health.triedAt), start + 4 * TICK_MS);
  });
}

for (const ok of [true, false]) {
  test(`session ID refinement preserves the retry clock after knock ok=${ok}`, async (t) => {
    const task = `refine-${ok}-t20261030-010000`;
    const address = 'worker:bound';
    const id = '12345678-1234-4321-8123-123456789abc';
    const fields = { harness: 'claude', sessionRef: 'job', session: id.slice(0, 8) };
    const controller = new AbortController();
    let attempts = 0;
    const claude = {
      ...REGISTRY.drivers.claude,
      inspect: () => ({ state: 'alive', busy: false, id, stall: null }),
      async activate() {
        attempts++;
        return ok ? { ok } : { ok, why: 'fixture refusal' };
      },
    };
    createTask(HOME, { id: task, title: 'session refinement', owner: 'root-session' });
    upsertParticipant(HOME, task, participantRecord(address, fields));
    writeWake(HOME, task, address, { socket: 'same', session: id });
    sendMessage(HOME, task, { from: 'orchestrator', to: address, type: 'answer', body: 'unread' });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const loop = runTaskWarden({
      home: HOME,
      task,
      session: null,
      signal: controller.signal,
      host: { version: '0.31.0', formatStalls: () => [] },
      registry: { ...REGISTRY, drivers: { ...REGISTRY.drivers, claude } },
    });
    t.after(async () => {
      controller.abort();
      await loop;
    });
    const tick = async () => {
      t.mock.timers.tick(TICK_MS);
      await nextTurn();
    };
    await nextTurn();
    assert.equal(attempts, 1);
    const first = readHealth(HOME, task)[address];
    assert.equal(first.wake, 'same');
    assert.equal(Boolean(first.knockedAt), ok);
    upsertParticipant(HOME, task, participantRecord(address, { ...fields, sessionId: id }));
    await tick();
    await tick();
    assert.equal(attempts, 1, 'full ID at the same endpoint must not bypass backoff');
    assert.equal(readHealth(HOME, task)[address].triedAt, first.triedAt);
    writeWake(HOME, task, address, { socket: 'moved', session: id });
    await tick();
    assert.equal(attempts, 2, 'a changed endpoint still receives the unread notice');
  });
}

for (const key of ['driverLaunchId', 'nativeLaunchId', 'reviewLaunchId', 'launchToken', 'healthGeneration']) {
  test(`replacing ${key} invalidates an otherwise identical live binding`, async (t) => {
    const task = 'replace-' + key.toLowerCase() + '-t20261030-010000';
    const address = 'worker:bound';
    const ref = 'same-pane';
    const fields = { harness: 'cursor', sessionRef: ref, sessionId: ref, started: new Date().toISOString() };
    const bind = (id) => upsertParticipant(HOME, task, participantRecord(address, { ...fields, [key]: id }));
    createTask(HOME, { id: task, title: 'replacement launch', owner: 'root-session' });
    bind('first');
    writeWake(HOME, task, address, { socket: 'same', session: ref });
    const controller = new AbortController();
    let inspections = 0,
      attempts = 0;
    const cursor = {
      ...REGISTRY.drivers.cursor,
      inspect() {
        return ++inspections === 1 ? { state: 'alive', busy: false, id: ref, stall: null } : null;
      },
      async activate() {
        attempts++;
        return { ok: true };
      },
    };
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const loop = runTaskWarden({
      home: HOME,
      task,
      session: null,
      signal: controller.signal,
      host: { version: '0.31.0', formatStalls: () => [] },
      registry: { ...REGISTRY, drivers: { ...REGISTRY.drivers, cursor } },
    });
    t.after(async () => {
      controller.abort();
      await loop;
    });
    await nextTurn();
    assert.equal(inspections, 1);
    bind('second');
    sendMessage(HOME, task, { from: 'orchestrator', to: address, type: 'answer', body: 'after replacement' });
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(TICK_MS);
      await nextTurn();
    }
    assert.equal(attempts, 0, 'a previous launch cannot authorize a knock');
    assert.equal(inspections, 2, 'one fresh inspection, no per-tick retry');
    assert.equal(readHealth(HOME, task)[address].channel, 'unknown');
    assert.equal(peekInbox(HOME, task, address).messages.length, 1);
  });
}

for (const initial of [
  'alive',
  'unknown',
  'gone',
  'unparsed',
  'error',
  'null-start',
  'null-refusal',
  'null-burst',
  'null-arrival',
  'null-moved',
]) {
  const recovering = initial.startsWith('null-');
  const refused = initial === 'null-refusal';
  const moved = initial === 'null-moved';
  const burst = initial === 'null-burst' || initial === 'null-arrival';
  const outcome = recovering ? 'retry after an unknown heartbeat' : 'one delivery and periodic refresh';
  test(`late Cursor inspection: ${initial}, ${outcome}`, async (t) => {
    const task = `late-${initial}-t20261030-010000`;
    const address = 'worker:late';
    const ref = 'late-pane';
    const controller = new AbortController();
    let unavailable = false,
      unresolvedReads = 0;
    const sockets = [];
    const inspections = [],
      deliveries = [];
    const cursor = {
      ...REGISTRY.drivers.cursor,
      inspect(session) {
        if (session === 'unparsed-pane') {
          if (++unresolvedReads <= 2) return null;
          return { state: 'alive', busy: false, id: session, stall: null };
        }
        inspections.push(session);
        if (unavailable) return null;
        if (inspections.length === 1) {
          if (initial === 'unparsed') return null;
          if (initial === 'error') throw Error('unavailable');
          return { state: recovering ? 'alive' : initial, busy: false, id: ref, stall: null };
        }
        return { state: 'alive', busy: false, id: ref, stall: null };
      },
      async activate(target, notice) {
        deliveries.push({ ref: target.ref, task: notice.task });
        sockets.push(target.endpoint.socket);
        return refused && deliveries.length === 1 ? { ok: false, error: 'fixture refusal' } : { ok: true };
      },
    };
    const registry = { ...REGISTRY, drivers: { ...REGISTRY.drivers, cursor } };
    const host = { version: '0.31.0', formatStalls: () => [] };
    createTask(HOME, { id: task, title: 'late Cursor registration', owner: 'root-session' });
    if (recovering) {
      upsertParticipant(
        HOME,
        task,
        participantRecord('worker:unknown', { harness: 'cursor', sessionRef: 'unparsed-pane' }),
      );
      sendMessage(HOME, task, { from: 'orchestrator', to: 'worker:unknown', type: 'answer', body: 'unknown' });
    }
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const loop = runTaskWarden({ home: HOME, task, host, session: null, registry, signal: controller.signal });
    t.after(async () => {
      controller.abort();
      await loop;
    });
    await nextTurn();
    assert.equal(readWardenMark(HOME, task)?.pid, process.pid);
    upsertParticipant(HOME, task, participantRecord(address, { harness: 'cursor', sessionRef: ref, sessionId: ref }));
    writeWake(HOME, task, address, { socket: 'fixture#1', session: ref });
    sendMessage(HOME, task, { from: 'orchestrator', to: address, type: 'answer', body: 'after start' });
    const tick = async (ms = TICK_MS) => {
      t.mock.timers.tick(ms);
      await nextTurn();
    };
    await tick();
    assert.equal(readHealth(HOME, task)[address]?.channel, recovering ? 'unknown' : 'stopped');
    assert.equal(peekInbox(HOME, task, address).messages.length, 1);
    assert.deepEqual(inspections, [ref]);
    assert.deepEqual(deliveries, []);
    await tick();
    const early = initial === 'alive' || recovering;
    assert.deepEqual(deliveries, early ? [{ ref, task }] : []);
    if (recovering) {
      const first = readHealth(HOME, task)[address];
      assert.equal(Boolean(first.knockedAt), !refused);
      const sendAnother = () =>
        sendMessage(HOME, task, { from: 'orchestrator', to: address, type: 'answer', body: 'second' });
      if (initial === 'null-burst') sendAnother();
      await tick();
      assert.equal(readHealth(HOME, task)['worker:unknown'].channel, 'unknown');
      assert.equal(unresolvedReads, 1);
      assert.deepEqual(inspections, refused ? [ref] : [ref, ref]);
      assert.deepEqual(deliveries, [{ ref, task }]);
      await tick(WARDEN_BEAT_SEC * 1000 - 3 * TICK_MS);
      assert.equal(unresolvedReads, 2, 'the heartbeat retries the full snapshot');
      if (moved) writeWake(HOME, task, address, { socket: 'fixture#2', session: ref });
      if (initial === 'null-arrival') sendAnother();
      await tick();
      const deferred = readHealth(HOME, task)[address];
      assert.equal(deferred.channel, 'unknown');
      assert.equal(deferred.wake, 'fixture#1', 'keep the last attempted socket until delivery can resume');
      if (burst) assert.equal(deferred.coalesced, 1);
      await tick(WARDEN_BEAT_SEC * 1000 - TICK_MS);
      assert.equal(unresolvedReads, 3);
      assert.deepEqual(sockets, ['fixture#1'], 'unknown liveness cannot authorize delivery');
      await tick();
      if (moved) {
        assert.deepEqual(sockets, ['fixture#1', 'fixture#2']);
        return;
      }
      assert.equal(sockets.length, 1, 'recovery at 61 s must not count as a moved endpoint');
      const resumed = readHealth(HOME, task)[address];
      assert.equal(resumed.triedAt, first.triedAt);
      const sessions = { [address]: { state: 'alive', busy: false, id: ref, stall: null } };
      const line = capture(() => status(ROOT, { task, sessions }))
        .split('\n')
        .find((row) => row.includes(address));
      assert.ok(line, 'status lists the participant');
      assert.doesNotMatch(line, /alarm: runtime liveness unknown/);
      if (refused) assert.match(line, /self-wake .*fixture refusal/);
      else assert.ok(line.includes(`alarm: ${first.channel} handed over`), line);
      for (const field of ['channel', 'knockError', 'selfWake', 'selfWakeChannel']) {
        assert.equal(resumed[field], first[field], field);
      }
      assert.equal(peekInbox(HOME, task, address).messages.length, burst ? 2 : 1);
      const due = Date.parse(first.triedAt) + (burst ? 90 : 120) * 1000;
      await tick(due - Date.now() - TICK_MS);
      assert.equal(sockets.length, 1, 'one tick before the deadline');
      await tick();
      assert.deepEqual(sockets, ['fixture#1', 'fixture#1'], 'retry at the original deadline');
      assert.equal(Date.parse(readHealth(HOME, task)[address].triedAt), due);
      return;
    }
    if (!early) assert.equal(peekInbox(HOME, task, address).messages.length, 1);
    await tick(WARDEN_BEAT_SEC * 1000 - 3 * TICK_MS);
    assert.equal(inspections.length, early ? 2 : 1, 'only a successful knock warrants a second inspection');
    await tick();
    assert.equal(inspections.length, early ? 3 : 2, 'heartbeat refreshes the snapshot');
    assert.equal(deliveries.length, early ? 1 : 0);
    await tick();
    assert.deepEqual(deliveries, [{ ref, task }]);
    await tick();
    assert.equal(deliveries.length, 1, 'unchanged unread mail did not trigger a second knock');
    if (!early) return;
    unavailable = true;
    for (const [sessionRef, sessionId] of [
      ['new-pane', 'new-id'],
      ['new-pane', 'rebound-id'],
    ]) {
      const before = inspections.length;
      upsertParticipant(HOME, task, participantRecord(address, { harness: 'cursor', sessionRef, sessionId }));
      writeWake(HOME, task, address, { socket: `fixture#${sessionId}`, session: sessionId });
      await tick();
      await tick();
      assert.deepEqual(inspections.slice(before), [sessionRef], sessionId);
      assert.deepEqual(deliveries, [{ ref, task }], 'the former live view cannot authorize a new binding');
    }
  });
}

test('task watchers isolate aborts and hold a seat until activation settles', async () => {
  const until = async (predicate) =>
    assert.ok(await waitFor(predicate, { timeoutMs: 5000, stepMs: 5 }), String(predicate));
  const host = { version: '0.31.0', formatStalls: () => [] };
  const controllers = tasks.map(() => new AbortController());
  const loops = [];
  const wakes = [];
  let pendingRelease,
    active = 0,
    peak = 0,
    legacy = null;
  const pendingActivation = new Promise((resolve) => {
    pendingRelease = resolve;
  });
  const registry = {
    ...REGISTRY,
    drivers: {
      ...REGISTRY.drivers,
      claude: {
        ...REGISTRY.drivers.claude,
        inspect: (ref) => ({ state: 'alive', busy: false, stall: null, id: ref, note: null }),
        activate: async (_target, notification) => {
          wakes.push(notification.task);
          if (notification.task === tasks[2]) {
            active += 1;
            peak = Math.max(peak, active);
            await pendingActivation;
            active -= 1;
          }
          return { ok: true };
        },
      },
    },
  };
  const start = (index) => {
    const loop = runTaskWarden({
      home: HOME,
      task: tasks[index],
      host,
      session: null,
      signal: controllers[index].signal,
      registry,
    });
    loops.push(loop);
    return loop;
  };
  // This file has its own process. Node can still list a previous watcher after its close event.
  const watcherCount = () => process.getActiveResourcesInfo().filter((kind) => kind === 'FSEventWrap').length;
  await until(() => watcherCount() === 0);
  try {
    for (const task of tasks) {
      createTask(HOME, { id: task, title: 'owned task loop', owner: 'root-session' });
      upsertParticipant(
        HOME,
        task,
        participantRecord('worker:fixture', { harness: 'claude', sessionRef: 'fixture-ref', sessionId: 'fixture-ref' }),
      );
      writeWake(HOME, task, 'worker:fixture', {
        socket: '/owned-fixture-socket',
        token: 'fixture',
        session: 'fixture-ref',
      });
    }
    const first = start(0),
      second = start(1);
    assert.ok(
      tasks.slice(0, 2).every((task) => readWardenMark(HOME, task)?.pid === process.pid) &&
        wardenMarkFile(HOME, tasks[0]) !== wardenMarkFile(HOME, tasks[1]),
      'two task loops own separate journal seats under one physical PID',
    );
    await new Promise((resolve) => setImmediate(resolve));
    controllers[0].abort();
    const promptlyAborted = await Promise.race([
      first.then(() => true),
      new Promise((resolve) => setImmediate(() => resolve(false))),
    ]);
    assert.ok(
      promptlyAborted && !existsSync(wardenMarkFile(HOME, tasks[0])),
      'abort wakes an idle watcher without waiting for its poll timer',
    );
    sendMessage(HOME, tasks[1], {
      from: 'orchestrator',
      to: 'worker:fixture',
      type: 'task',
      body: 'wake the remaining task',
    });
    await until(() => wakes.includes(tasks[1]));
    assert.ok(
      readWardenMark(HOME, tasks[1])?.pid === process.pid &&
        wakes.filter((task) => task === tasks[0]).length === 0 &&
        wakes.filter((task) => task === tasks[1]).length === 1,
      'aborting one task leaves the other seat and its delivery working',
    );
    controllers[1].abort();
    await second;

    await until(() => watcherCount() === 0);
    sendMessage(HOME, tasks[2], { from: 'orchestrator', to: 'worker:fixture', type: 'task', body: 'hold activation' });
    const pending = start(2);
    await until(() => active === 1);
    const activeWatchers = watcherCount();
    assert.ok(
      readWardenMark(HOME, tasks[2])?.pid === process.pid &&
        (process.platform === 'darwin' ? activeWatchers === 0 : activeWatchers > 0),
      [
        process.platform === 'darwin'
          ? 'Darwin creates no watcher handles while the owned task activation is held'
          : 'non-Darwin has watcher handles while the owned task activation is held',
        JSON.stringify({ platform: process.platform, activeWatchers }),
      ].join(' — '),
    );
    controllers[2].abort();
    let settled = false;
    pending.finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const contender = await runTaskWarden({ home: HOME, task: tasks[2], host, session: null, registry });
    assert.ok(
      !settled && readWardenMark(HOME, tasks[2])?.pid === process.pid && contender.kind === 'busy' && peak === 1,
      'abort retains the task seat until its actual activation settles and refuses an overlapping generation',
    );
    pendingRelease();
    await pending;
    assert.ok(
      active === 0 && !existsSync(wardenMarkFile(HOME, tasks[2])),
      'only settled activation permits task cleanup',
    );

    legacy = await startHolder();
    const stale = new Date(Date.now() - 600_000).toISOString();
    writeJsonAtomic(wardenMarkFile(HOME, tasks[3]), { pid: legacy.pid, beat: stale, started: stale });
    const before = readFileSync(wardenMarkFile(HOME, tasks[3]));
    const refused = await runTaskWarden({ home: HOME, task: tasks[3], host, session: null, registry });
    assert.ok(
      refused.kind === 'busy' &&
        refused.mark.pid === legacy.pid &&
        readFileSync(wardenMarkFile(HOME, tasks[3])).equals(before),
      'a physically live legacy warden is busy even with a stale heartbeat and its mark is preserved',
    );
    await legacy.close();
    legacy = null;
    const recovered = start(3);
    controllers[3].abort();
    await recovered;
    assert.ok(
      !existsSync(wardenMarkFile(HOME, tasks[3])),
      'only actual legacy process exit permits a new task loop to claim and clean its seat',
    );
    await until(() => watcherCount() === 0);
    assert.equal(watcherCount(), 0, 'all task watcher handles were released after cleanup');
  } finally {
    pendingRelease();
    controllers.forEach((controller) => controller.abort());
    await Promise.allSettled(loops);
    await legacy?.close();
  }
});

test('a file event cancels the polling fallback and releases the watcher', async () => {
  // The isolated model exercises production selection and wake wiring with stub OS calls.
  const source = readFileSync(new URL('../lib/warden.js', import.meta.url), 'utf8');
  const watchStart = source.indexOf('function watchInboxes(');
  const watchEnd = source.indexOf('\n}', watchStart) + 2;
  if (watchStart < 0 || watchEnd <= watchStart) throw new Error('Warden inbox watcher source boundary is missing');
  const inbox = path.join(ROOT, 'model-inbox');
  const opened = [];
  let onChange,
    pollTimer,
    closeCalls = 0;
  const watchInboxes = runInNewContext(source.slice(watchStart, watchEnd) + '\nwatchInboxes', {
    process: Object.freeze({ platform: 'linux' }),
    watchedDirs: () => [inbox],
    mkdirSync: () => {},
    watch: (dir, notify) => {
      opened.push(dir);
      onChange = notify;
      const watcher = new EventEmitter();
      watcher.close = () => {
        closeCalls += 1;
        watcher.emit('close');
      };
      return watcher;
    },
    setTimeout: (_callback, ms) => {
      pollTimer = { ms };
      return pollTimer;
    },
    clearTimeout: () => {
      pollTimer = null;
    },
  });
  const observer = watchInboxes(HOME, tasks[0], ['worker:fixture']);
  let woke = false;
  const next = observer.next(1000).then(() => {
    woke = true;
  });
  const pollArmed = pollTimer?.ms === 1000;
  onChange?.();
  await new Promise((resolve) => setImmediate(resolve));
  const wokeWithoutPoll = woke && pollTimer === null;
  await observer.close();
  await next;
  assert.ok(
    opened.length === 1 && opened[0] === inbox && pollArmed && wokeWithoutPoll && closeCalls === 1,
    `isolated non-Darwin watch branch opens the owned inbox and wakes before its poll — ${JSON.stringify({ opened, pollArmed, wokeWithoutPoll, closeCalls })}`,
  );
});

test('only live sessions receive pushes and a recorded Stop overrides a stale snapshot', async () => {
  const LIFE_TASK = 'warden-life-t20261206-010000';
  createTask(HOME, { id: LIFE_TASK, title: 'warden runtime liveness' });
  const participants = ['live', 'dead', 'unk'].map((name) => {
    const address = 'worker:' + name,
      session = name + '-sess';
    const record = participantRecord(address, { harness: 'claude', name: session, sessionRef: session });
    upsertParticipant(HOME, LIFE_TASK, record);
    writeWake(HOME, LIFE_TASK, address, {
      socket: path.join(sockDir, name + '.sock'),
      token: 't',
      session: name + '-1',
    });
    sendMessage(HOME, LIFE_TASK, { from: 'orchestrator', to: address, type: 'task', body: 'for ' + name });
    return record;
  });
  const [liveRec] = participants;
  const knockedAddresses = [];
  const lifeSessions = {
    'worker:live': { state: 'alive', busy: false, stall: null, id: 'live-1' },
    'worker:dead': { state: 'gone', busy: false, stall: null, id: null },
    'worker:unk': { state: 'unknown', busy: false, stall: null, id: null },
  };
  const deliver = (knocks) =>
    wardenRound(HOME, LIFE_TASK, {
      sessions: lifeSessions,
      knock: async (endpoint) => {
        knocks.push(endpoint.address);
        return { ok: true };
      },
    });
  await deliver(knockedAddresses);
  const lifeHealth = readHealth(HOME, LIFE_TASK);
  assert.ok(
    JSON.stringify(knockedAddresses) === JSON.stringify(['worker:live']) &&
      lifeHealth['worker:dead']?.channel === 'stopped' &&
      lifeHealth['worker:unk']?.channel === 'unknown' &&
      peekInbox(HOME, LIFE_TASK, 'worker:dead').messages.length === 1 &&
      peekInbox(HOME, LIFE_TASK, 'worker:unk').messages.length === 1,
    `warden delivers only to confirmed live runtime even when its harness is disabled in workspace config — ${JSON.stringify({ knockedAddresses, lifeHealth })}`,
  );

  // After Stop mark is retained on live participant, warden stops delivering even before session snapshot refreshes.
  upsertParticipant(HOME, LIFE_TASK, {
    ...liveRec,
    metadata: {
      ...liveRec.metadata,
      nativeLaunchId: 'l-live',
      sessionId: 'live-1',
      nativeStop: { launchId: 'l-live', threadId: 'live-1' },
    },
  });
  sendMessage(HOME, LIFE_TASK, { from: 'orchestrator', to: 'worker:live', type: 'task', body: 'after stop' });
  const afterStopKnocks = [];
  await deliver(afterStopKnocks);
  assert.ok(
    afterStopKnocks.length === 0 && readHealth(HOME, LIFE_TASK)['worker:live']?.channel === 'stopped',
    `warden stops knocking once runtime stop is recorded and leaves mail waiting in mailbox — ${JSON.stringify({ afterStopKnocks, h: readHealth(HOME, LIFE_TASK)['worker:live'] })}`,
  );
});

test('historical records without proof never reach the registered drivers', async () => {
  // Historical records without explicit harness: proved origin resolves its driver, unproved refuses without guessing.
  const HIST_TASK = 'hist-harness-t20261206-010000';
  createTask(HOME, { id: HIST_TASK, title: 'historical harness provenance' });
  const provedSessionFile = path.join(ROOT, 'proved-codex.session.json');
  writeJsonAtomic(provedSessionFile, {
    harness: 'codex',
    ref: 'hist-proved-ref',
    address: 'worker:proved',
    sessionId: 'th-proved-1',
  });
  const provedRec = {
    ...participantRecord('worker:proved', {
      harness: 'unknown',
      name: 'hist-proved-ref',
      sessionRef: 'hist-proved-ref',
      sessionId: 'th-proved-1',
      sessionRecord: provedSessionFile,
    }),
  };
  const unprovedRec = {
    ...participantRecord('worker:unproved', {
      harness: 'unknown',
      name: 'hist-unproved-ref',
      sessionRef: 'hist-unproved-ref',
      sessionId: 'sess-unproved-1',
    }),
  };
  upsertParticipant(HOME, HIST_TASK, {
    ...participantRecord('orchestrator', { harness: 'codex', sessionId: 'orch-hist-1' }),
    metadata: {
      ...participantRecord('orchestrator', { harness: 'codex', sessionId: 'orch-hist-1' }).metadata,
      owner: 'orch-hist-1',
    },
  });
  upsertParticipant(HOME, HIST_TASK, provedRec);
  upsertParticipant(HOME, HIST_TASK, unprovedRec);
  writeWake(HOME, HIST_TASK, 'worker:unproved', {
    socket: path.join(sockDir, 'unproved.sock'),
    token: 't',
    session: 's',
  });
  sendMessage(HOME, HIST_TASK, { from: 'orchestrator', to: 'worker:unproved', type: 'task', body: 'unproved mail' });

  let claudeInspectCalls = 0;
  const origClaudeInspect = REGISTRY.drivers.claude.inspect;
  REGISTRY.drivers.claude.inspect = () => {
    claudeInspectCalls += 1;
    return { state: 'gone', busy: false, stall: null, id: null };
  };
  const origCodexInspect = REGISTRY.drivers.codex.inspect;
  REGISTRY.drivers.codex.inspect = () => ({ state: 'gone', busy: false, stall: null, id: null });
  try {
    assert.equal(
      driverOf(provedRec).id,
      'codex',
      'proved historical record without harness field resolves its proven driver',
    );
    assert.throws(() => driverOf(unprovedRec), /participant harness is not named/);
    const snapHist = snapshotOf([provedRec, { ...unprovedRec, harness: undefined }]);
    const statusOut = capture(() => status(ROOT, { task: HIST_TASK }));
    let stopCode = 0;
    const origExitCode = process.exitCode;
    const origSessionEnv = process.env.CODEX_THREAD_ID;
    process.env.CODEX_THREAD_ID = 'orch-hist-1';
    let stopFailed = '';
    const origFailExit = process.exit;
    process.exit = (code) => {
      stopCode = code ?? 1;
      throw new Error('STOP_EXIT');
    };
    try {
      await (async () => {
        const chunks = [];
        const origErr = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c) => {
          chunks.push(String(c));
          return true;
        };
        try {
          await stop(ROOT, { task: HIST_TASK, address: 'worker:unproved' });
        } finally {
          process.stderr.write = origErr;
          stopFailed = chunks.join('');
        }
      })();
    } catch (e) {
      if (e.message !== 'STOP_EXIT') stopFailed += e.message;
    } finally {
      process.exit = origFailExit;
      process.exitCode = origExitCode;
      if (origSessionEnv === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = origSessionEnv;
    }
    const roundUnproved = await supervisorRound(HOME, HIST_TASK, {
      registry: { drivers: { claude: REGISTRY.drivers.claude, codex: REGISTRY.drivers.codex } },
      sessions: { 'worker:proved': { state: 'gone', busy: false, stall: null, id: null } },
    });
    assert.ok(
      claudeInspectCalls === 0 &&
        snapHist['worker:unproved']?.state === 'unknown' &&
        snapHist['worker:proved']?.state === 'gone' &&
        statusOut.includes('harness unknown') &&
        statusOut.includes('harness codex (proven from record)') &&
        !statusOut.includes('claude agents') &&
        stopCode !== 0 &&
        /harness is unknown/.test(stopFailed) &&
        !/claude/.test(stopFailed) &&
        roundUnproved.events.some((e) => e.includes('nothing to wake with worker:unproved')) &&
        peekInbox(HOME, HIST_TASK, 'worker:unproved').messages.length === 1,
      `unproven historical record shows unknown harness, never guesses claude, refuses stop, and leaves mail in mailbox — ${JSON.stringify({ claudeInspectCalls, snapHist, statusOut, stopFailed, roundUnproved })}`,
    );
  } finally {
    REGISTRY.drivers.claude.inspect = origClaudeInspect;
    REGISTRY.drivers.codex.inspect = origCodexInspect;
  }
});
