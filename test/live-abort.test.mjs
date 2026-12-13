import './home.mjs';
await import('./routing-fixture.mjs');
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Abort cleanup and argv of the live scripts, on neutral fixtures: no harness binary is started.
// Run: npm test
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { listenTestSocket, makeSandbox, makeSockPath } from './sandbox.mjs';
import { harnessSessions, installHarness, pidAlive, planParticipant, stopAll, waitFor } from './harness.mjs';
import { runScenario, store } from './scenario.mjs';
import { liveRun, onAbort as onAwaitedAbort } from '../scripts/live-run.mjs';
import { ABORT_SIGNALS, exitCodeOf, onAbort } from '../scripts/live-abort.mjs';
import { parseLiveArgs } from '../scripts/live-args.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptsDir = path.join(here, '..', 'scripts');
const SB = makeSandbox('promptobus-promptobus-live-abort-');

// --- the helper on injected seams ---------------------------------------------------------------

test('abort: the exit code is 128 + the signal number, and 1 for a signal the table lacks', () => {
  const table = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
  assert.equal(exitCodeOf('SIGTERM', table), 143);
  assert.equal(exitCodeOf('SIGINT', table), 130);
  assert.equal(exitCodeOf('SIGNONE', table), 1);
});

function signals(cleanup, waitMs) {
  const handlers = new Map(),
    exits = [],
    said = [];
  onAbort(cleanup, {
    on: (sig, fn) => handlers.set(sig, fn),
    exit: (code) => exits.push(code),
    say: (line) => said.push(line),
    waitMs,
  });
  return { handlers, exits, said };
}

test('abort: handlers on SIGINT, SIGTERM and SIGHUP; the first signal cleans once, a second does not repeat it', async (t) => {
  const cleaned = [];
  const { handlers, exits, said } = signals((signal) => {
    cleaned.push(signal);
    if (cleaned.length === 1) throw new Error('cleanup fault');
  });
  assert.deepEqual([...handlers.keys()], ABORT_SIGNALS);
  handlers.get('SIGHUP')();
  handlers.get('SIGTERM')();
  assert.deepEqual(cleaned, ['SIGHUP']);
  assert.deepEqual(exits, [exitCodeOf('SIGHUP')]);
  await t.test('abort: a cleanup that throws still exits, and names its fault', () => {
    assert.ok(
      said.some((line) => line.includes('SIGHUP') && line.includes('cleanup fault')),
      said.join(''),
    );
  });
});

test('abort: an async cleanup that has not ended yet does not exit', async (t) => {
  const gate = Promise.withResolvers();
  const awaited = [];
  const { handlers, exits } = signals(async (signal) => {
    awaited.push(signal);
    await gate.promise;
    awaited.push('ended');
  });
  handlers.get('SIGINT')();
  assert.deepEqual(awaited, ['SIGINT']);
  assert.deepEqual(exits, []);
  gate.resolve();
  await t.test("abort: an ended async cleanup exits with the signal's code", async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(awaited, ['SIGINT', 'ended']);
    assert.deepEqual(exits, [exitCodeOf('SIGINT')]);
  });
});

test('abort: a cleanup that never ends is left at its budget, and the exit keeps its code', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { handlers, exits, said } = signals(() => new Promise(() => {}), 60);
  handlers.get('SIGHUP')();
  t.mock.timers.tick(59);
  assert.deepEqual(exits, []);
  assert.deepEqual(said, []);
  t.mock.timers.tick(1);
  assert.deepEqual(exits, [exitCodeOf('SIGHUP')]);
  assert.equal(said.length, 1, said.join(''));
  assert.match(said[0], /cleanup after SIGHUP did not end in 60 ms/);
});

test('abort: an async cleanup that rejects still exits, and names its fault', async () => {
  const { handlers, exits, said } = signals(async () => {
    throw new Error('async fault');
  });
  handlers.get('SIGTERM')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [exitCodeOf('SIGTERM')]);
  assert.ok(
    said.some((line) => line.includes('async fault')),
    said.join(''),
  );
});

// --- a real signal to a real process --------------------------------------------------------------

// The fixture raises a sandbox BEFORE its cleanup, as every live script does: the sandbox helper's
// own handler exits 130 and, registered first, would run first unless the cleanup is prepended.
function writeFixture(dir, register, { signalCleanup = true, awaited = false } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'fixture.mjs');
  const delay = awaited
    ? `
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(path.join(dir, 'trace2.json'), JSON.stringify({ signal }));`
    : '';
  writeFileSync(
    file,
    `import { existsSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from ${JSON.stringify(path.join(here, 'sandbox.mjs'))};
import { onAbort } from ${JSON.stringify(path.join(scriptsDir, 'live-abort.mjs'))};
const dir = ${JSON.stringify(dir)};
const sb = makeSandbox('promptobus-promptobus-live-abort-run-', ${awaited ? JSON.stringify({ signalCleanup }) : 'undefined'});
writeFileSync(path.join(sb, 'record.json'), '{}');
onAbort(${awaited ? 'async ' : ''}(signal) => {
  writeFileSync(path.join(dir, 'trace.json'), JSON.stringify({ signal, sandboxThere: existsSync(path.join(sb, 'record.json')) }));
  ${delay}
  rmSync(path.join(dir, 'owned'), { force: true });
}${register ? `, { on: ${register} }` : ''});
writeSync(1, 'READY ' + sb + '\\n');
setInterval(() => {}, 1000);
`,
  );
  return file;
}

async function abortRun(name, register = null, signal = 'SIGTERM', fixture = null, executable = process.execPath) {
  const dir = path.join(SB, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'owned'), 'resource the run owns\n');
  writeFileSync(path.join(dir, 'neighbour'), 'resource another run owns\n');
  const child = spawn(executable, [fixture ?? writeFixture(dir, register)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('close', (code, sig) => resolve({ code, sig })));
  let out = '';
  let err = '';
  child.once('error', (error) => {
    err += error.message;
  });
  child.stderr.on('data', (c) => {
    err += c;
  });
  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 15000);
    child.stdout.on('data', (c) => {
      out += c;
      const m = /READY (\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    exited.then(() => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  const traceBefore = existsSync(path.join(dir, 'trace.json'));
  if (ready) child.kill(signal);
  else child.kill('SIGKILL');
  let deadline;
  const timeout = new Promise((_, reject) => {
    deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`fixture ${name} did not close; stderr: ${err}`));
    }, 5000);
  });
  const { code, sig } = await Promise.race([exited, timeout]).finally(() => clearTimeout(deadline));
  let trace = null;
  try {
    trace = JSON.parse(readFileSync(path.join(dir, 'trace.json'), 'utf8'));
  } catch {
    trace = null;
  }
  return {
    ready,
    traceBefore,
    code,
    sig,
    trace,
    err,
    sandboxLeft: ready ? existsSync(ready) : null,
    owned: existsSync(path.join(dir, 'owned')),
    neighbour: existsSync(path.join(dir, 'neighbour')),
  };
}

const earlyFixture = path.join(SB, 'early.mjs');
writeFileSync(earlyFixture, "process.stderr.write('fixture refused before READY\\n'); process.exitCode = 17;");
for (const [name, executable, expected] of [
  ['early exit', process.execPath, 'fixture refused'],
  ['spawn error', path.join(SB, 'absent'), 'ENOENT'],
]) {
  const started = Date.now();
  const result = await abortRun(name, null, 'SIGTERM', earlyFixture, executable);
  await test(`abort: ${name} before READY keeps its diagnostic without exhausting the ready timeout`, () =>
    assert.ok(
      !result.ready &&
        result.err.includes(expected) &&
        (name !== 'early exit' || result.code === 17) &&
        Date.now() - started < 15000,
      JSON.stringify(result),
    ));
}

const term = await abortRun('prepended');
await test('abort: before the signal the fixture is up and has cleaned nothing', () =>
  assert.ok(!!term.ready && term.traceBefore === false, JSON.stringify(term)));
await test('abort: SIGTERM runs the cleanup while the sandbox is still there, and exits 143 — its own handler ended the process', () =>
  assert.ok(
    term.code === 143 && term.trace?.signal === 'SIGTERM' && term.trace?.sandboxThere === true,
    JSON.stringify(term),
  ));
await test('abort: the cleanup removed only what the run owns; the neighbour is intact and the exit hook took the sandbox', () =>
  assert.ok(term.owned === false && term.neighbour === true && term.sandboxLeft === false, JSON.stringify(term)));

await test('abort: SIGHUP takes the same cleanup and exits 129', async () => {
  const hup = await abortRun('hangup', null, 'SIGHUP');
  assert.ok(
    hup.code === 129 && hup.trace?.signal === 'SIGHUP' && hup.owned === false && hup.neighbour === true,
    JSON.stringify(hup),
  );
});

// Negative control: the same cleanup appended with `process.on` loses to the sandbox handler.
const appended = await abortRun('appended', '(sig, fn) => process.on(sig, fn)');
await test('abort: control — an appended cleanup never runs, the sandbox handler exits 130 first', () =>
  assert.ok(appended.code === 130 && appended.trace === null && appended.owned === true, JSON.stringify(appended)));

const asyncHeld = await abortRun(
  'awaited',
  null,
  'SIGTERM',
  writeFixture(path.join(SB, 'awaited'), null, { awaited: true, signalCleanup: false }),
);
await test('abort: an awaited cleanup ends before the exit — its async half ran, the owned went, exit 143', () =>
  assert.ok(
    asyncHeld.code === 143 &&
      asyncHeld.trace?.signal === 'SIGTERM' &&
      asyncHeld.trace?.sandboxThere === true &&
      existsSync(path.join(SB, 'awaited', 'trace2.json')) &&
      asyncHeld.owned === false,
    JSON.stringify(asyncHeld),
  ));
await test("abort: the awaited run's sandbox went on the exit hook, and the neighbour is intact", () =>
  assert.ok(asyncHeld.sandboxLeft === false && asyncHeld.neighbour === true, JSON.stringify(asyncHeld)));

await test("abort: control — an awaited cleanup inside the sandbox helper's signal handler never ends: exit 130, the async half never ran", async () => {
  const asyncSandboxed = await abortRun(
    'awaited-in-sandbox',
    null,
    'SIGTERM',
    writeFixture(path.join(SB, 'awaited-in-sandbox'), null, { awaited: true }),
  );
  assert.ok(
    asyncSandboxed.code === 130 &&
      asyncSandboxed.trace?.sandboxThere === true &&
      !existsSync(path.join(SB, 'awaited-in-sandbox', 'trace2.json')) &&
      asyncSandboxed.owned === true,
    JSON.stringify(asyncSandboxed),
  );
});

// --- argv of every live script, before anything is raised ---------------------------------------

await test('args: values by flag, --help, and refusals for an unknown flag and a flag without a value', () =>
  assert.ok(
    JSON.stringify(parseLiveArgs(['--model', 'm1'], { '--model': { key: 'model' } }).values) === '{"model":"m1"}' &&
      parseLiveArgs(['--help'], {}).help === true &&
      parseLiveArgs(['--bogus'], {}).errors[0] === 'unknown argument "--bogus"' &&
      parseLiveArgs(['--model', '--help'], { '--model': { key: 'model' } }).errors[0] === 'flag --model needs a value',
    JSON.stringify(parseLiveArgs(['--model', '--help'], { '--model': { key: 'model' } })),
  ));

const LIVE = {
  'live-codex.mjs': '--model',
  'live-cursor.mjs': '--model',
  'live-mixed.mjs': '--codex-model',
  'live-e2e.mjs': null,
};
for (const [script, flag] of Object.entries(LIVE)) {
  const tmp = path.join(SB, `tmp-${script}`);
  mkdirSync(tmp, { recursive: true });
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    });
  test(`args: ${script} --help prints purpose and price and exits 0 with nothing created`, () => {
    const help = run('--help');
    assert.equal(help.status, 0, help.stdout + help.stderr);
    assert.match(help.stdout, /^Purpose: /m);
    assert.match(help.stdout, /^Price of a run: /m);
    if (flag) assert.ok(help.stdout.includes(flag), help.stdout);
    assert.deepEqual(readdirSync(tmp), []);
  });
  test(`args: ${script} refuses an unknown flag with exit 1, naming the known ones, with nothing created`, () => {
    const bogus = run('--bogus');
    assert.equal(bogus.status, 1, bogus.stderr);
    assert.match(bogus.stderr, /unknown argument "--bogus"/);
    assert.match(bogus.stderr, /--help/);
    assert.deepEqual(readdirSync(tmp), []);
  });
}

// --- every live script wires the abort cleanup and owns its sandbox ------------------------------

const sourceOf = (script) => readFileSync(path.join(scriptsDir, script), 'utf8').replace(/^\s*\/\/.*$/gm, '');
for (const script of Object.keys(LIVE).filter((script) => script !== 'live-e2e.mjs')) {
  const src = sourceOf(script);
  await test(`wiring: ${script} registers an abort cleanup, marks its sandbox and sweeps only its own prefix`, () =>
    assert.ok(
      /\bonAbort\(\s*(?:async )?\(signal\) =>/.test(src) &&
        /markRunOwner\(SB\)/.test(src) &&
        /sweepLiveRuns\((?:os\.)?tmpdir\(\), \{ prefix: RUN_PREFIX, current: SB \}\)/.test(src) &&
        /const SB = makeSandbox\(RUN_PREFIX/.test(src),
      script,
    ));
}
for (const script of ['live-codex.mjs', 'live-mixed.mjs']) {
  const src = sourceOf(script);
  await test(`wiring: ${script} keeps its sandbox out of the sandbox helper's signal cleanup for its awaited stops`, () =>
    assert.ok(/makeSandbox\(RUN_PREFIX, \{ signalCleanup: false \}\)/.test(src), script));
}

await test('wiring: live-e2e awaits owned cleanup and preserves uncertain prior runs', async () => {
  const e2eSource = sourceOf('live-e2e.mjs');
  assert.ok(
    /onAbort\(async \(signal\) => \{\s*const result = await cleanup\(\)/.test(e2eSource) &&
      /cleanupResult = await run\.cleanup\(\)/.test(e2eSource) &&
      /liveRun\(\{\s*sandbox: SB,\s*socketDir: sockDir/.test(e2eSource) &&
      /prefix: RUN_PREFIX,\s*current: SB/.test(e2eSource) &&
      /isLive: priorRunIsLive,\s*held: refusedRuns/.test(e2eSource) &&
      !/\b(?:makeSandbox|sweepLiveRuns|markRunOwner)\(/.test(e2eSource),
    'live-e2e.mjs',
  );
});

// The ported fixes that no stand reaches are pinned by source, the way the suite already reads these scripts.
const PORTED = {
  'live-cursor.mjs': {
    'probe marks taken at both lifts':
      /\?\.sessionId\}`,?\s*\);\s*rememberProbeMarks\(\);[\s\S]*reviewer reviewer:live started[^\n]*\n(?:\s*reviewed\.out[^\n]*\n\s*\);\n)?\s*rememberProbeMarks\(\);/,
    'the review subject signed with its own marker': /live-note\.md'\), `# \$\{MARK\.review\}/,
    'a verdict that the report names the round diff':
      /reviewSaid && reportMentionsDiff\(reviewSaid\.body, diffs\[0\]\)/,
    'fail-closed tmux lists':
      /requiredTmuxSessions\(readTmuxSessions\)[\s\S]*tmuxAbsenceVerdict\(readTmuxSessions, sessionsBefore\)/,
    'an unread tmux list refused by name before the run':
      /try \{\s*sessionsBefore = new Set\(requiredTmuxSessions\(readTmuxSessions\)[^\n]*\n\} catch \(error\) \{\s*console\.error\([^\n]*\$\{error\.message\}[^\n]*\n\s*process\.exit\(1\);/,
  },
  'live-mixed.mjs': {
    'the Codex home under the sandbox before its registry is read':
      /const CODEX_HOME = path\.join\(SB, 'codex-state'\);\s*process\.env\.PROMPTOBUS_CODEX_HOME = CODEX_HOME;\s*const CODEX_STATE = codexSession\.sessionsDir\(\);/,
    'both review rounds by an unseen result naming the round diff':
      /unseenResult\(orchInbox\(\), seenA[\s\S]*reportMentionsDiff\(reviewA\.body, diffsA\[0\]\)[\s\S]*unseenResult\(orchInbox\(\), seenB[\s\S]*reportMentionsDiff\(reviewB\.body, diffsB\[0\]\)/,
    'fail-closed tmux lists':
      /requiredTmuxSessions\(cursorPersist\.readTmuxSessions\)[\s\S]*tmuxAbsenceVerdict\(cursorPersist\.readTmuxSessions, panesBefore\)/,
    'an unread tmux list refused by name before the run':
      /try \{\s*panesBefore = new Set\(requiredTmuxSessions\(cursorPersist\.readTmuxSessions\)[^\n]*\n\} catch \(error\) \{\s*console\.error\([^\n]*\$\{error\.message\}[^\n]*\n\s*process\.exit\(1\);/,
    'the reviewer model verified against the binary catalog before the first raise':
      /pickCodexModel\(codexCatalogEntries\(tools\.codex\.path\), LIVE_ARGS\.codexModel, CODEX_DEFAULT\)/,
    'the memoized worker cleanup forwards the original remaining deadline to its native Stop':
      /const stopWorker = \(deadline\) =>\s*\(?workerStopping \?\?= Promise\.resolve\(\)\.then\(\(\) =>\s*cursorDriver\.stop\(workerRef, \{ timeoutMs: Math\.max\(0, deadline - Date\.now\(\)\) \}\),?\s*\)/,
    'the memoized reviewer cleanup forwards its supplied allowance to its native Stop':
      /const stopReviewer = \(allowance\) =>\s*\(?reviewerStopping \?\?= Promise\.resolve\(\)\.then\(\(\) =>\s*codexDriver\.stop\(reviewerRef, \{ timeoutMs: allowance\(\) \}\)\)/,
    'a cut-off run starts both stops before awaiting either, sharing the remaining deadline':
      /const stopping = Promise\.all\(\s*\[\s*workerRef \? stopWorker\(deadline\) : null,\s*reviewerRef \? stopReviewer\(\(\) => Math\.max\(0, Math\.floor\(\(deadline - Date\.now\(\)\) \/ 2\)\)\) : null,[\s\S]*await stopping/,
    'the pre-exit sample includes the sandbox and each participant identity and stop result':
      /sandboxPresent: existsSync\(SB\)[\s\S]*worker: \{\s*ref: workerRef,[\s\S]*stop: workerStopped[\s\S]*reviewer: \{\s*ref: reviewerRef,[\s\S]*stop: reviewerStopped/,
  },
  'live-codex.mjs': {
    'the model verified against the binary catalog before the raise':
      /pickCodexModel\(codexCatalogEntries\(tool\.path\), LIVE_ARGS\.model, DEFAULT_MODEL\)/,
    'a cut-off run stops its stream by the driver, awaited with a bounded timeout':
      /stopped = await codexDriver\.stop\(ref, \{ timeoutMs: ABORT_STOP_MS \}\);/,
    'the pre-exit sample includes the sandbox and stream identity':
      /sandboxPresent: existsSync\(SB\)[\s\S]*stream: \{ ref, pids, alive: pids\.map/,
    'turn/steer on the declared relied surface': /'turn\/start',\s*'turn\/steer',\s*'review\/start',/,
  },
  'live-e2e.mjs': {
    'a fresh registry read before the cleanup stops':
      /readSessions: \(\) => \{\s*const \{ r, missing \} = runClaude\(\['agents', '--json'\]\);[\s\S]*return parseLiveSessions\(r\);/,
  },
};
for (const [script, wants] of Object.entries(PORTED)) {
  const src = sourceOf(script);
  const missing = Object.entries(wants)
    .filter(([, re]) => !re.test(src))
    .map(([name]) => name);
  await test(`ported: ${script} keeps ${Object.keys(wants).join('; ')}`, () =>
    assert.equal(missing.length, 0, `missing: ${missing.join('; ')}`));
}

const guide = readFileSync(path.join(here, '..', 'docs', 'guides', 'contributing.md'), 'utf8');
await test('guide: no real-binary run is in npm test or the gates, while the --help and stand runs are', () => {
  assert.ok(guide.includes('no run against a real binary is in `npm test` or in the gates'));
  assert.ok(!guide.includes('none of them is in `npm test`'));
});
await test('guide: the live-cursor review verdict is the report naming the round diff file, not a marker echo', () => {
  assert.ok(guide.includes("the reviewer's report has to name that diff file"));
  assert.ok(!guide.includes("and the reviewer's report has to name it."));
});
await test("guide: the abort stop budget is one shared deadline over command and polling, and the stop verdict is the run's own pre-exit sample", () => {
  assert.ok(guide.includes('under the SAME deadline as the polling after it'));
  assert.ok(guide.includes('pre-exit liveness sample'));
  assert.ok(!guide.includes("both are gone at the run's exit"));
});

// Hold an actual scenario postcard until awaited native-stop cleanup has begun.
async function scenarioPostcardAbort() {
  const dir = path.join(SB, 'scenario-abort');
  mkdirSync(dir);
  const sock = makeSockPath('a2e-');
  const installed = await installHarness({ binDir: path.join(dir, 'bin'), sock });
  const nativeCwd = path.join(dir, 'native');
  mkdirSync(nativeCwd);
  const native = { sessionId: 'fixture-native', id: 'fixture-native-id', cwd: nativeCwd, pid: 31001 };
  let registry = [native];
  let rows = [{ pid: 31001, parent: 1, group: 31001, birth: 'fixture-native-birth' }];
  let releaseStop;
  let cleanupHeld = false;
  let aborted = false;
  const run = liveRun({
    sandbox: dir,
    readSessions: () => registry,
    readProcesses: () => rows,
    stopSession: async () => {
      cleanupHeld = true;
      await new Promise((resolve) => {
        releaseStop = resolve;
      });
      registry = [];
      rows = [];
      return { ok: true, stopped: true };
    },
    kill: () => {},
    remove: () => {},
    timeoutMs: 0,
  });
  run.start({
    workspace: dir,
    participants: () => [{ metadata: { sessionId: native.sessionId, worktree: nativeCwd } }],
  });
  const emitter = new EventEmitter();
  const dispose = onAwaitedAbort(
    async () => {
      aborted = true;
      await run.cleanup();
    },
    { emitter, exit: () => {} },
  );
  const children = [];
  const resources = [];
  const held = [];
  const calls = [];
  let initialized = false;
  let firstStatus = false;
  const ready = Promise.withResolvers();
  const readyToAbort = () => {
    if (firstStatus && held.length > 0) ready.resolve(true);
  };
  let context;
  let releaseCards = false;
  const harness = {
    scripted: true,
    sock,
    spawnFlags: ['--harness', 'claude'],
    reviewFlags: ['--harness', 'claude'],
    plan: (address, script) => planParticipant(installed.home, address, script),
    sessions: () => harnessSessions(installed.home),
    liveSessions: (refs) => harnessSessions(installed.home).filter((s) => refs.includes(s.name) && pidAlive(s.pid)),
    pidsOf: (refs) =>
      harnessSessions(installed.home)
        .filter((s) => refs.includes(s.name))
        .map((s) => s.pid),
    pidAlive,
    diagnose: () => '',
    assertRunning: run.assertRunning,
    start: (value) => {
      context = value;
    },
    resource: (close) => resources.push(close),
    child: (child) => {
      children.push(child);
      if (!child.spawnargs.includes('mcp')) return;
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...args) => {
        const message = JSON.parse(String(chunk));
        if (message.method === 'initialize') initialized = true;
        if (message.method === 'tools/call') calls.push({ name: message.params.name, aborted, cleanupHeld });
        return write(chunk, ...args);
      };
    },
    cleanup: () => {},
  };
  const scenario = runScenario({
    harness,
    sandbox: dir,
    timeouts: { step: 30_000, stall: 30_000 },
    listenSocket: (server, file) => {
      server.on('connection', (connection) => {
        if (!releaseCards) {
          connection.pause();
          held.push(connection);
          readyToAbort();
        }
      });
      return listenTestSocket(server, file);
    },
    test: (name, verify) => {
      verify();
      if (name.startsWith('step 3: the first worker status')) {
        firstStatus = true;
        readyToAbort();
      }
    },
  }).then(
    (report) => ({ report }),
    (error) => ({ error }),
  );
  try {
    const delivery = await Promise.race([ready.promise, scenario]);
    if (delivery !== true) throw delivery.error ?? new Error('scenario never held its step 3 postcard');
    const worktree = context.participants().find((p) => store.addressOf(p) === 'worker:e2e')?.metadata.worktree;
    const note = path.join(worktree, 'e2e/note.md');
    const before = existsSync(note);
    emitter.emit('SIGTERM');
    if (!cleanupHeld || !releaseStop) throw new Error('native-stop barrier was not entered');
    releaseCards = true;
    for (const connection of held) connection.resume();
    const ended = await scenario;
    return {
      before,
      after: existsSync(note),
      calls,
      cleanupHeld,
      initialized,
      ended: ended.error?.message ?? ended.report?.skipped ?? 'scenario completed',
    };
  } finally {
    releaseStop?.();
    dispose();
    for (const connection of held) connection.destroy();
    await stopAll(installed.home);
    for (const close of resources.reverse()) await close();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await waitFor(() => children.every((child) => child.exitCode !== null || child.signalCode !== null), {
      timeoutMs: 10_000,
    });
    installed.restore();
  }
}

test('scenario abort: queued postcard cannot dispatch MCP while native stop is held', async (t) => {
  const result = await scenarioPostcardAbort();
  const detail = JSON.stringify(result);
  assert.equal(result.initialized, true, detail);
  assert.equal(result.cleanupHeld, true, detail);
  assert.equal(result.ended, 'live run aborted', detail);
  assert.deepEqual(result.calls, [], detail);
  await t.test('scenario abort: queued postcard cannot mutate the worker note while native stop is held', () => {
    assert.equal(result.before, false, detail);
    assert.equal(result.after, false, detail);
  });
});
