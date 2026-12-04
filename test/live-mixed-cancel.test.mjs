// Execute the production scenario and abort block with a held hello and stop, without binaries.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { check } from './check.mjs';
import { makeSandbox } from './sandbox.mjs';
import * as cursorPersist from '../lib/cursor-persist.js';
import { recordVersion, sameRecordVersion } from '../lib/service-state.js';
import { wardenMarkFile } from '../dist/sidecar.js';
import { markRunOwner, RUN_OWNER_FILE, runOwnerIsLive } from '../scripts/canary-runs.mjs';
import { optionalEntries } from '../scripts/live-home.mjs';

const source = readFileSync(new URL('../scripts/live-mixed.mjs', import.meta.url), 'utf8');
const block = source.slice(
  source.indexOf('const ABORT_STOP_MS ='),
  source.indexOf('if (!aborted) {\n  // --- hygiene:'),
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const seatStart = source.indexOf('function observeWardenSeat() {');
const seatEnd = source.indexOf('\nconst wardenEnv =', seatStart);
if (seatStart < 0 || seatEnd <= seatStart) throw new Error('Mixed warden seat observation boundary is missing');
const seatObserver = source.slice(seatStart, seatEnd);
const seatRoot = makeSandbox('promptobus-promptobus-live-mixed-stand-');
const seatTask = 'fixture-t20261120-000000';
const seatHomes = Object.fromEntries(
  ['absent', 'present', 'unknown'].map((state) => [state, path.join(seatRoot, state)]),
);
const retainedMark = wardenMarkFile(seatHomes.present, seatTask);
mkdirSync(path.dirname(retainedMark), { recursive: true });
writeFileSync(retainedMark, '{malformed warden mark');
const blockedParent = path.dirname(wardenMarkFile(seatHomes.unknown, seatTask));
mkdirSync(path.dirname(blockedParent), { recursive: true });
writeFileSync(blockedParent, 'not a directory');

function executeMixed(context, body, seatState = 'absent') {
  const execute = new AsyncFunction(
    'lstatSync',
    'wardenMarkFile',
    'home',
    'TASK',
    ...Object.keys(context),
    seatObserver + '\n' + body,
  );
  return execute(lstatSync, wardenMarkFile, seatHomes[seatState], seatTask, ...Object.values(context));
}

const transcriptStart = source.indexOf('function rememberTranscript() {');
const transcriptEnd = source.indexOf('\n}', transcriptStart) + 2;
if (transcriptStart < 0 || transcriptEnd <= transcriptStart)
  throw new Error('Mixed transcript bookkeeping boundary is missing');
const rememberTranscript = new AsyncFunction(
  'cursorPersist',
  'workerRef',
  'existsSync',
  `let transcriptPath = null; ${source.slice(transcriptStart, transcriptEnd)}; return rememberTranscript();`,
);
const transcriptRoot = makeSandbox('promptobus-promptobus-live-mixed-stand-');
const transcriptEnv = {
  ...process.env,
  PROMPTOBUS_CURSOR_HOME: path.join(transcriptRoot, 'state'),
  PROMPTOBUS_CURSOR_USER_HOME: path.join(transcriptRoot, 'user'),
};
const chatId = 'owned-transcript',
  ref = 'owned transcript bookkeeping';
const transcript = path.join(
  transcriptEnv.PROMPTOBUS_CURSOR_USER_HOME,
  'projects',
  'owned',
  'agent-transcripts',
  chatId,
  `${chatId}.jsonl`,
);
mkdirSync(path.dirname(transcript), { recursive: true });
writeFileSync(transcript, JSON.stringify({ role: 'user', message: { content: [] } }) + '\n');
const knownTranscript = path.join(transcriptRoot, 'known.jsonl');
copyFileSync(transcript, knownTranscript);
const transcriptContext = {
  readSession: (owned) => cursorPersist.readSession(owned, transcriptEnv),
  findTranscript: (id) => cursorPersist.findTranscript(id, transcriptEnv),
};
for (const cache of ['known', 'absent', 'deleted']) {
  cursorPersist.writeSession(
    {
      ref,
      chatId,
      transcript:
        cache === 'known'
          ? knownTranscript
          : cache === 'deleted'
            ? path.join(transcriptRoot, 'deleted.jsonl')
            : undefined,
    },
    transcriptEnv,
  );
  const file = cursorPersist.sessionFile(ref, transcriptEnv),
    before = readFileSync(file),
    revision = recordVersion(file);
  const remembered = await rememberTranscript(transcriptContext, ref, existsSync);
  check(
    `mixed transcript logs: ${cache} cache resolves the actual file without changing registry bytes or revision`,
    remembered === (cache === 'known' ? knownTranscript : transcript) &&
      sameRecordVersion(revision) &&
      readFileSync(file).equals(before),
    JSON.stringify({ cache, remembered, transcript, unchanged: sameRecordVersion(revision) }),
  );
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

async function runCase(boundary) {
  const hello = deferred(),
    stop = deferred(),
    waiting = deferred(),
    stopping = deferred();
  const actions = [],
    lines = [];
  let abort,
    waits = 0,
    aborted = false,
    stopCalls = 0;
  const context = {
    onAbort: (fn) => {
      abort = fn;
    },
    writeSync: (_fd, line) => lines.push(line),
    wardenDemand: { status: 0, out: '' },
    taskService: { status: async () => ({ running: true, process: { pid: 42, birth: 'owned-fixture' } }) },
    closeService: async () => {
      actions.push('warden stop');
      return { stopped: true };
    },
    waitFor: async (probe) => {
      waits += 1;
      if (waits === 2) {
        waiting.resolve();
        await hello.promise;
      }
      return probe();
    },
    store: {
      createTask: () => actions.push('task create'),
      liveWarden: () => ({ pid: 42 }),
      readTask: () => ({}),
      participantOf: (_task, address) => ({
        sessionRef: address === 'worker:live' ? 'owned-worker' : 'owned-reviewer',
        metadata: { harness: 'cursor', worktree: '/fixture' },
      }),
      tailWardenLog: () => [],
      sendMessage: () => actions.push('bus send'),
    },
    cli: ([command]) => {
      actions.push(command);
      return { status: 0, out: 'worker worker:live lifted reviewer reviewer:live started' };
    },
    cursorDriver: {
      id: 'cursor',
      inspect: () => ({ state: 'alive' }),
      stop: async (ref) => {
        stopCalls += 1;
        actions.push(`worker stop ${ref}`);
        stopping.resolve();
        if (stopCalls === 1) await stop.promise;
        return { ok: true, stopped: true };
      },
    },
    codexDriver: {
      stop: async (ref) => {
        actions.push(`reviewer stop ${ref}`);
        return { ok: true, stopped: true };
      },
    },
    cursorPersist: { readSession: () => ({ sessionName: 'pane' }), pidAlive: () => false },
    codexSession: {
      readSession: () => ({ threadId: 'thread', state: 'alive', holderPid: 44, sandbox: 'read-only' }),
      pidAlive: () => false,
      tailLog: () => '',
    },
    keepLogs: () => {},
    keepCommandReceipts: () => {},
    panePidOf: () => 43,
    holderPidsOf: () => [44, 45],
    existsSync: () => true,
    rememberTranscript: () => {},
    rememberProbeMark: () => {},
    at_: () => {},
    check: (name) => actions.push(`check ${name}`),
    commitSubject: () => {
      actions.push('commit subject');
      return { status: 0 };
    },
    said: () => (boundary === 'timeout' ? null : { body: 'hello' }),
    orchInbox: () => [],
    optionalEntries: () => [],
    checkRegistries: () => {},
    checkMachineCleanup: () => true,
    sentBy: () => false,
    messageKey: () => '',
    unseenResult: () => null,
    reportMentionsDiff: () => false,
    rmSync: () => actions.push('remove sandbox'),
    retainSandbox: () => actions.push('retain sandbox'),
    path: { join: (...parts) => parts.join('/') },
    requiredTmuxSessions: () => [],
  };
  const prelude = `let workerRef = '', reviewerRef = '';
    const SB = '/sandbox', KEPT_LOGS = '/logs', WORKER = 'worker:live', REVIEWER = 'reviewer:live';
    const repo = 'repo', repoAbs = '/fixture', ws = '/fixture', ORCH_SESSION = 'orch-fixture';
    const env = {}, wardenEnv = {}, workerBrief = '/brief', identity = { title: 'fixture' }, CURSOR_MODEL = 'stub', CODEX_MODEL = 'stub';
    const CODEX_STATE = '/codex', MARK = { hello: 'hello', reviewA: 'a', fix: 'fix', reviewB: 'b' };
  `;
  const main = executeMixed(context, prelude + block);
  await waiting.promise;
  const cleanup = abort('SIGTERM');
  aborted = true;
  await stopping.promise;
  const atAbort = actions.length;
  hello.resolve();
  await main;
  const afterHello = actions.slice(atAbort);
  const held = stopCalls === 1 && !actions.includes('remove sandbox');
  const retainedBeforeStop = actions.includes('retain sandbox');
  stop.resolve();
  await main;
  await cleanup;
  return { aborted, held, retainedBeforeStop, stopCalls, afterHello, actions, lines };
}

for (const boundary of ['result', 'timeout']) {
  const run = await runCase(boundary);
  check(
    `mixed pending retention: ${boundary} transfers owned sandbox exit cleanup before awaiting the held native Stop`,
    run.retainedBeforeStop && run.actions.filter((action) => action === 'retain sandbox').length === 1,
    JSON.stringify(run),
  );
  check(
    `mixed cancellation: ${boundary} released while worker stop is held cannot raise a reviewer or perform later actions`,
    run.aborted &&
      run.held &&
      run.afterHello.length === 0 &&
      !run.actions.includes('review') &&
      !run.actions.includes('bus send'),
    JSON.stringify(run),
  );
  check(
    `mixed cancellation: ${boundary} leaves cleanup with the owned worker and sandbox until its stop completes`,
    run.stopCalls === 1 && run.held && run.lines.some((line) => line.includes('"ref":"owned-worker"')),
    JSON.stringify(run),
  );
}

const abortBlock = source.slice(source.indexOf('const ABORT_STOP_MS ='), source.indexOf('const t0 = Date.now();'));
{
  const root = makeSandbox('promptobus-promptobus-live-mixed-stand-');
  const RUN_PREFIX = 'promptobus-live-mixed-run-';
  const SB = path.join(root, `${RUN_PREFIX}earlier`),
    later = path.join(root, `${RUN_PREFIX}later`);
  mkdirSync(SB);
  markRunOwner(SB);
  const earlier = statSync(SB);
  const neighbor = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("ready")'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(neighbor, 'close');
  try {
    await once(neighbor.stdout, 'data');
    mkdirSync(later);
    markRunOwner(later, neighbor.pid);
    const marker = path.join(later, RUN_OWNER_FILE),
      neighborBefore = readFileSync(marker);
    const born = Math.floor(earlier.birthtimeMs || earlier.mtimeMs);
    const bornAfter = (file) => {
      const stat = statSync(file);
      return (stat.birthtimeMs || stat.mtimeMs) >= born;
    };
    const failures = [];
    let processesGone = false;
    const context = {
      SB,
      RUN_PREFIX,
      tmpdir: () => root,
      path,
      optionalEntries,
      bornAfter,
      rmSync,
      ws: SB,
      probeMarks: [],
      panesBefore: [],
      cursorPersist: {},
      cursorProcessVerdict: () => ({ ok: processesGone }),
      tmuxAbsenceVerdict: () => ({ ok: true }),
      CODEX_CONFIG: '/unused',
      codexBefore: null,
      checkCodexHygiene: () => ({ ok: true }),
      check: (name, ok, detail) => {
        if (!ok) failures.push(`${name}: ${detail}`);
      },
    };
    const machineCleanup = source.slice(source.indexOf('let codexHygiene;'), source.indexOf('const ABORT_STOP_MS ='));
    const normalRemoval = source.match(/^[ \t]*if \(checkMachineCleanup\(\)\) rmSync\(SB, .*\);$/m)?.[0];
    if (!normalRemoval) throw new Error('Mixed normal sandbox removal boundary is missing');
    await executeMixed(context, machineCleanup + normalRemoval);
    check(
      'mixed shared TMPDIR: unconfirmed cleanup retains both stands',
      existsSync(SB) && runOwnerIsLive(later) && readFileSync(marker).equals(neighborBefore),
      JSON.stringify(failures),
    );
    failures.length = 0;
    processesGone = true;
    await executeMixed(context, machineCleanup + normalRemoval);
    check(
      'mixed shared TMPDIR: confirmed cleanup removes only the earlier owned stand',
      !existsSync(SB) && runOwnerIsLive(later) && readFileSync(marker).equals(neighborBefore),
      JSON.stringify(failures),
    );
  } finally {
    neighbor.stdin.end();
    await closed;
  }
}
for (const unavailable of ['status', 'close']) {
  const actions = [],
    lines = [];
  let abort;
  const context = {
    onAbort: (fn) => {
      abort = fn;
    },
    writeSync: (_fd, line) => lines.push(line),
    keepLogs: () => {},
    keepCommandReceipts: () => {},
    panePidOf: () => 43,
    holderPidsOf: () => [44, 45],
    taskService: {
      status: async () => {
        throw new Error('service status unavailable');
      },
    },
    closeService: async () => {
      actions.push('service close');
      if (unavailable === 'close') throw new Error('service close unavailable');
      return { stopped: true, process: { pid: 42, birth: 'owned-fixture' } };
    },
    cursorDriver: {
      stop: async (ref) => {
        actions.push(`worker stop ${ref}`);
        return { ok: true, stopped: true };
      },
    },
    codexDriver: {
      stop: async (ref) => {
        actions.push(`reviewer stop ${ref}`);
        return { ok: true, stopped: true };
      },
    },
    cursorPersist: { pidAlive: () => false },
    codexSession: { pidAlive: () => false },
    existsSync: () => true,
    store: { liveWarden: () => null },
    retainSandbox: () => actions.push('retain sandbox'),
    rmSync: () => actions.push('remove sandbox'),
  };
  const prelude = `const workerRef = 'owned-worker', reviewerRef = 'owned-reviewer';
    const SB = '/sandbox', KEPT_LOGS = '/logs';`;
  await executeMixed(context, prelude + abortBlock);
  let error = null;
  await abort('SIGTERM').catch((failure) => {
    error = failure.message;
  });
  check(
    `mixed abort: unavailable service ${unavailable} still attempts both native stops and service close`,
    error === null &&
      actions.includes('worker stop owned-worker') &&
      actions.includes('reviewer stop owned-reviewer') &&
      actions.includes('service close') &&
      lines.some((line) => line.includes('stop returned for the Cursor worker owned-worker')) &&
      lines.some((line) => line.includes('stop returned for the Codex reviewer owned-reviewer')),
    JSON.stringify({ error, actions, lines }),
  );
}

const cleanupCases = [
  [true, false],
  [true, true],
  [false, true],
  [false, false],
  ...['present', 'unknown'].flatMap((state) => [
    [true, false, state],
    [false, false, state],
  ]),
];
for (const [abortDuringClose, failClose, seatState = 'absent'] of cleanupCases) {
  const closing = deferred(),
    closed = deferred();
  const actions = [],
    lines = [];
  let abort,
    workerStops = 0,
    serviceCloses = 0;
  const context = {
    onAbort: (fn) => {
      abort = fn;
    },
    writeSync: (_fd, line) => lines.push(line),
    keepLogs: () => {},
    keepCommandReceipts: () => {},
    panePidOf: () => 43,
    holderPidsOf: () => [44, 45],
    taskService: {
      status: async () => ({ running: true, process: { pid: 42, birth: 'owned-fixture' } }),
      close: async () => {
        serviceCloses += 1;
        closing.resolve();
        await closed.promise;
        return { stopped: true, process: { pid: 42, birth: 'owned-fixture' } };
      },
    },
    cursorDriver: {
      stop: async () => {
        workerStops += 1;
        return { ok: true, stopped: true };
      },
    },
    codexDriver: { stop: async () => ({ ok: true, stopped: true }) },
    cursorPersist: { pidAlive: () => false },
    codexSession: { pidAlive: () => false },
    existsSync: () => true,
    store: { liveWarden: () => null },
    check() {},
    optionalEntries: () => [],
    checkRegistries: () => {},
    checkMachineCleanup: () => true,
    rmSync: () => actions.push('remove sandbox'),
    retainSandbox: () => actions.push('retain sandbox'),
  };
  const hygiene = source.indexOf('if (!aborted) {\n  // --- hygiene:');
  const cleanupBlock = source.slice(source.lastIndexOf('} finally {', hygiene) + 2, hygiene);
  const closeBlock = source.slice(source.indexOf('let serviceClosed ='), source.indexOf("process.once('exit'"));
  const prelude = `const workerRef = 'owned-worker', reviewerRef = 'owned-reviewer';
    const SB = '/sandbox', KEPT_LOGS = '/logs', CODEX_STATE = '/codex';
    let codexHygiene, runFailed = false, runFailure;`;
  const cleanup = await executeMixed(
    context,
    prelude + closeBlock + abortBlock + `return async () => { try {} ${cleanupBlock} };`,
    seatState,
  );
  const normal = cleanup().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error: error.message, causes: error.errors?.map((cause) => cause.message) }),
  );
  await closing.promise;
  let cancelling;
  if (abortDuringClose) cancelling = abort('SIGTERM');
  const heldBeforeClose = !actions.includes('remove sandbox');
  if (failClose) closed.reject(new Error('held service close failed'));
  else closed.resolve();
  const normalResult = await normal;
  if (cancelling) await cancelling;
  const sandboxKept = !actions.includes('remove sandbox');
  const retainedSeat = seatState !== 'absent';
  const name = retainedSeat
    ? `mixed ${abortDuringClose ? 'abort' : 'normal cleanup'}: ${seatState} warden seat retains the sandbox after physical service stop`
    : abortDuringClose
      ? failClose
        ? 'mixed abort: rejected shared service close cannot escape normal teardown or claim a physical stop'
        : 'mixed abort: a signal during normal service close keeps the sandbox until abort stops complete'
      : failClose
        ? 'mixed normal cleanup: rejected service close still fails the run and preserves the sandbox'
        : 'mixed normal cleanup: successful service close removes the sandbox without an abort';
  const receipt = lines.find((line) => line.startsWith('  · pre-exit: '));
  const warden = receipt ? JSON.parse(receipt.slice('  · pre-exit: '.length)).warden : null;
  const seatErrorPrefix = 'Task warden seat cleanup unconfirmed: ';
  const seatError = normalResult.causes?.find((cause) => cause.startsWith(seatErrorPrefix));
  const seat = abortDuringClose ? warden?.seat : seatError ? JSON.parse(seatError.slice(seatErrorPrefix.length)) : null;
  check(
    name,
    serviceCloses === 1 &&
      workerStops === 1 &&
      normalResult.ok === (abortDuringClose || !(failClose || retainedSeat)) &&
      heldBeforeClose &&
      sandboxKept === (failClose || retainedSeat) &&
      (!(abortDuringClose || retainedSeat) ||
        (seat?.state === seatState && seat.file === wardenMarkFile(seatHomes[seatState], seatTask))) &&
      (seatState !== 'unknown' || seat?.code === 'ENOTDIR') &&
      (!abortDuringClose ||
        failClose ||
        (warden?.stopped === true &&
          warden.process?.pid === 42 &&
          warden.process?.birth === 'owned-fixture' &&
          lines.some((line) =>
            line.includes(
              retainedSeat
                ? 'owned service physically stopped. Task seat cleanup unconfirmed'
                : 'task warden and owned service physically stopped',
            ),
          ))) &&
      (!failClose ||
        !abortDuringClose ||
        (lines.some((line) => line.includes('owned service stop unconfirmed: held service close failed')) &&
          !lines.some((line) => line.includes('physically stopped')))),
    JSON.stringify({ actions, workerStops, serviceCloses, normalResult, lines }),
  );
}

{
  const workerStarted = deferred(),
    reviewerStarted = deferred(),
    released = deferred();
  const actions = [],
    budgets = {},
    lines = [];
  let now = 10_000,
    abort,
    workerStops = 0,
    reviewerStops = 0;
  const context = {
    Date: { now: () => now },
    onAbort: (fn) => {
      abort = fn;
    },
    writeSync: (_fd, line) => lines.push(line),
    keepLogs: () => {},
    keepCommandReceipts: () => {},
    panePidOf: () => 43,
    holderPidsOf: () => [44, 45],
    closeService: async () => {
      actions.push('service close');
      return { stopped: true };
    },
    cursorDriver: {
      stop: async (_ref, options) => {
        workerStops += 1;
        budgets.cursor = options.timeoutMs;
        now += 1_500;
        workerStarted.resolve();
        await released.promise;
        return { ok: true, stopped: true };
      },
    },
    codexDriver: {
      stop: async (_ref, options) => {
        reviewerStops += 1;
        budgets.codex = options.timeoutMs;
        reviewerStarted.resolve();
        return { ok: true, stopped: true };
      },
    },
    cursorPersist: { pidAlive: () => false },
    codexSession: { pidAlive: () => false },
    existsSync: () => true,
    store: { liveWarden: () => null },
    check() {},
    optionalEntries: () => [],
    checkRegistries: () => {},
    checkMachineCleanup: () => true,
    rmSync: () => actions.push('remove sandbox'),
    retainSandbox: () => {
      actions.push('retain sandbox');
      now += 1_250;
    },
  };
  const hygiene = source.indexOf('if (!aborted) {\n  // --- hygiene:');
  const cleanupBlock = source.slice(source.lastIndexOf('} finally {', hygiene) + 2, hygiene);
  const prelude = `const workerRef = 'owned-worker', reviewerRef = 'owned-reviewer';
    const SB = '/sandbox', KEPT_LOGS = '/logs', CODEX_STATE = '/codex';
    let codexHygiene, runFailed = false, runFailure;`;
  const cleanup = await executeMixed(context, prelude + abortBlock + `return async () => { try {} ${cleanupBlock} };`);
  const normal = cleanup();
  await Promise.all([workerStarted.promise, reviewerStarted.promise]);
  check(
    'mixed normal cleanup: both native Stops start while Cursor remains held',
    workerStops === 1 &&
      reviewerStops === 1 &&
      actions.includes('retain sandbox') &&
      !actions.includes('service close') &&
      !actions.includes('remove sandbox'),
    JSON.stringify({ workerStops, reviewerStops, budgets, actions }),
  );
  check(
    'mixed normal cleanup: Cursor and Codex receive the exact remaining budgets from one 5s deadline',
    budgets.cursor === 3_750 && budgets.codex === 2_250,
    JSON.stringify({ budgets, expected: { cursor: 3_750, codex: 2_250 } }),
  );
  const cancelling = abort('SIGTERM');
  await Promise.resolve();
  const sameStops = workerStops === 1 && reviewerStops === 1 && !actions.includes('remove sandbox');
  released.resolve();
  await Promise.all([normal, cancelling]);
  check(
    'mixed abort: a signal during normal native Stop reuses both outcomes without another Stop or early sandbox removal',
    sameStops &&
      workerStops === 1 &&
      reviewerStops === 1 &&
      actions.filter((action) => action === 'remove sandbox').length === 1,
    JSON.stringify({ workerStops, reviewerStops, budgets, actions, lines }),
  );
}

check(
  'mixed cancellation docs: pending waits and synchronous lift ownership are explicit',
  readFileSync(new URL('../docs/guides/contributing.md', import.meta.url), 'utf8').includes(
    'Each synchronous lift records its owned session reference before the event loop can deliver a signal.',
  ) &&
    readFileSync(new URL('../docs/guides/contributing.md', import.meta.url), 'utf8').includes(
      'Service inspection cannot prevent either native stop attempt.',
    ),
);
