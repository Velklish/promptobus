import { check } from './check.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { makeSandbox } from './sandbox.mjs';
import { capture } from './console.mjs';
import { REGISTRY, driverOf, snapshotOf } from '../lib/drivers.js';
import { status } from '../lib/status.js';
import { stop } from '../lib/stop.js';
import { runTaskWarden, wardenRound } from '../lib/warden.js';
import { supervisorRound, readHealth } from '../dist/index.js';
import {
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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (predicate) => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('owned warden fixture condition did not occur');
    await wait(5);
  }
};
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
const watcherCount = () => process.getActiveResourcesInfo().filter((kind) => kind === 'FSEventWrap').length;
const baselineWatchers = watcherCount();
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
  check(
    'two task loops own separate journal seats under one physical PID',
    tasks.slice(0, 2).every((task) => readWardenMark(HOME, task)?.pid === process.pid) &&
      wardenMarkFile(HOME, tasks[0]) !== wardenMarkFile(HOME, tasks[1]),
  );
  await new Promise((resolve) => setImmediate(resolve));
  controllers[0].abort();
  const promptlyAborted = await Promise.race([
    first.then(() => true),
    new Promise((resolve) => setImmediate(() => resolve(false))),
  ]);
  check(
    'abort wakes an idle watcher without waiting for its poll timer',
    promptlyAborted && !existsSync(wardenMarkFile(HOME, tasks[0])),
  );
  sendMessage(HOME, tasks[1], {
    from: 'orchestrator',
    to: 'worker:fixture',
    type: 'task',
    body: 'wake the remaining task',
  });
  await until(() => wakes.includes(tasks[1]));
  check(
    'aborting one task leaves the other seat and its delivery working',
    readWardenMark(HOME, tasks[1])?.pid === process.pid &&
      wakes.filter((task) => task === tasks[0]).length === 0 &&
      wakes.filter((task) => task === tasks[1]).length === 1,
  );
  controllers[1].abort();
  await second;

  await until(() => watcherCount() === baselineWatchers);
  sendMessage(HOME, tasks[2], { from: 'orchestrator', to: 'worker:fixture', type: 'task', body: 'hold activation' });
  const pending = start(2);
  await until(() => active === 1);
  const activeWatchers = watcherCount();
  check(
    process.platform === 'darwin'
      ? 'Darwin creates no watcher handles while the owned task activation is held'
      : 'non-Darwin has watcher handles while the owned task activation is held',
    readWardenMark(HOME, tasks[2])?.pid === process.pid &&
      (process.platform === 'darwin' ? activeWatchers === baselineWatchers : activeWatchers > baselineWatchers),
    JSON.stringify({ platform: process.platform, baselineWatchers, activeWatchers }),
  );
  controllers[2].abort();
  let settled = false;
  pending.finally(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const contender = await runTaskWarden({ home: HOME, task: tasks[2], host, session: null, registry });
  check(
    'abort retains the task seat until its actual activation settles and refuses an overlapping generation',
    !settled && readWardenMark(HOME, tasks[2])?.pid === process.pid && contender.kind === 'busy' && peak === 1,
  );
  pendingRelease();
  await pending;
  check('only settled activation permits task cleanup', active === 0 && !existsSync(wardenMarkFile(HOME, tasks[2])));

  legacy = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stdin.resume()"], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  await new Promise((resolve, reject) => {
    legacy.once('error', reject);
    legacy.stdout.once('data', resolve);
  });
  if (!Number.isInteger(legacy.pid) || legacy.pid <= 1)
    throw new Error('owned legacy holder did not publish a valid PID');
  const stale = new Date(Date.now() - 600_000).toISOString();
  writeJsonAtomic(wardenMarkFile(HOME, tasks[3]), { pid: legacy.pid, beat: stale, started: stale });
  const before = readFileSync(wardenMarkFile(HOME, tasks[3]));
  const refused = await runTaskWarden({ home: HOME, task: tasks[3], host, session: null, registry });
  check(
    'a physically live legacy warden is busy even with a stale heartbeat and its mark is preserved',
    refused.kind === 'busy' &&
      refused.mark.pid === legacy.pid &&
      readFileSync(wardenMarkFile(HOME, tasks[3])).equals(before),
  );
  const legacyExit = new Promise((resolve) => legacy.once('close', resolve));
  legacy.stdin.end();
  await legacyExit;
  legacy = null;
  const recovered = start(3);
  controllers[3].abort();
  await recovered;
  check(
    'only actual legacy process exit permits a new task loop to claim and clean its seat',
    !existsSync(wardenMarkFile(HOME, tasks[3])),
  );
  await until(() => watcherCount() === baselineWatchers);
  check('all task watcher handles were released after cleanup', watcherCount() === baselineWatchers);
} finally {
  pendingRelease();
  controllers.forEach((controller) => controller.abort());
  await Promise.allSettled(loops);
  if (legacy && Number.isInteger(legacy.pid) && legacy.pid > 1) {
    const done = new Promise((resolve) => legacy.once('close', resolve));
    legacy.stdin.end();
    await done;
  }
}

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
check(
  'isolated non-Darwin watch branch opens the owned inbox and wakes before its poll',
  opened.length === 1 && opened[0] === inbox && pollArmed && wokeWithoutPoll && closeCalls === 1,
  JSON.stringify({ opened, pollArmed, wokeWithoutPoll, closeCalls }),
);

// Warden runtime liveness states (confirmed live vs released/stopped vs unknown) and historical harness provenance.
const LIFE_TASK = 'warden-life-t20261206-010000';
createTask(HOME, { id: LIFE_TASK, title: 'warden runtime liveness' });
const sockDir = path.join(ROOT, 'socks');
mkdirSync(sockDir, { recursive: true });
writeJsonAtomic(path.join(ROOT, 'promptobus.json'), { tools: [] });
const liveRec = participantRecord('worker:live', { harness: 'claude', name: 'live-sess', sessionRef: 'live-sess' });
const deadRec = participantRecord('worker:dead', { harness: 'claude', name: 'dead-sess', sessionRef: 'dead-sess' });
const unkRec = participantRecord('worker:unk', { harness: 'claude', name: 'unk-sess', sessionRef: 'unk-sess' });
upsertParticipant(HOME, LIFE_TASK, liveRec);
upsertParticipant(HOME, LIFE_TASK, deadRec);
upsertParticipant(HOME, LIFE_TASK, unkRec);
writeWake(HOME, LIFE_TASK, 'worker:live', { socket: path.join(sockDir, 'live.sock'), token: 't', session: 'live-1' });
writeWake(HOME, LIFE_TASK, 'worker:dead', { socket: path.join(sockDir, 'dead.sock'), token: 't', session: 'dead-1' });
writeWake(HOME, LIFE_TASK, 'worker:unk', { socket: path.join(sockDir, 'unk.sock'), token: 't', session: 'unk-1' });
sendMessage(HOME, LIFE_TASK, { from: 'orchestrator', to: 'worker:live', type: 'task', body: 'for live' });
sendMessage(HOME, LIFE_TASK, { from: 'orchestrator', to: 'worker:dead', type: 'task', body: 'for dead' });
sendMessage(HOME, LIFE_TASK, { from: 'orchestrator', to: 'worker:unk', type: 'task', body: 'for unk' });

const knockedAddresses = [];
const lifeSessions = {
  'worker:live': { state: 'alive', busy: false, stall: null, id: 'live-1' },
  'worker:dead': { state: 'gone', busy: false, stall: null, id: null },
  'worker:unk': { state: 'unknown', busy: false, stall: null, id: null },
};
await wardenRound(HOME, LIFE_TASK, {
  sessions: lifeSessions,
  knock: async (endpoint) => {
    knockedAddresses.push(endpoint.address);
    return { ok: true };
  },
});
const lifeHealth = readHealth(HOME, LIFE_TASK);
check(
  'warden delivers only to confirmed live runtime even when its harness is disabled in workspace config',
  JSON.stringify(knockedAddresses) === JSON.stringify(['worker:live']) &&
    lifeHealth['worker:dead']?.channel === 'stopped' &&
    lifeHealth['worker:unk']?.channel === 'unknown' &&
    peekInbox(HOME, LIFE_TASK, 'worker:dead').messages.length === 1 &&
    peekInbox(HOME, LIFE_TASK, 'worker:unk').messages.length === 1,
  JSON.stringify({ knockedAddresses, lifeHealth }),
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
await wardenRound(HOME, LIFE_TASK, {
  sessions: lifeSessions,
  knock: async (endpoint) => {
    afterStopKnocks.push(endpoint.address);
    return { ok: true };
  },
});
check(
  'warden stops knocking once runtime stop is recorded and leaves mail waiting in mailbox',
  afterStopKnocks.length === 0 && readHealth(HOME, LIFE_TASK)['worker:live']?.channel === 'stopped',
  JSON.stringify({ afterStopKnocks, h: readHealth(HOME, LIFE_TASK)['worker:live'] }),
);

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
  check(
    'proved historical record without harness field resolves its proven driver',
    driverOf(provedRec).id === 'codex',
  );
  let unprovedThrew = false;
  try {
    driverOf(unprovedRec);
  } catch (e) {
    unprovedThrew = /harness «unknown» is unknown/.test(e.message);
  }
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
    registry: { drivers: { claude: REGISTRY.drivers.claude, codex: REGISTRY.drivers.codex }, fallback: null },
    sessions: { 'worker:proved': { state: 'gone', busy: false, stall: null, id: null } },
  });
  check(
    'unproven historical record shows unknown harness, never guesses claude, refuses stop, and leaves mail in mailbox',
    unprovedThrew &&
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
    JSON.stringify({ unprovedThrew, claudeInspectCalls, snapHist, statusOut, stopFailed, roundUnproved }),
  );
} finally {
  REGISTRY.drivers.claude.inspect = origClaudeInspect;
  REGISTRY.drivers.codex.inspect = origCodexInspect;
}
