#!/usr/bin/env node
// Live read-only Codex check; see docs/guides/contributing.md#live-harness-scenarios.
import { existsSync, writeFileSync, rmSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { finishLiveArgs, parseLiveArgs } from './live-args.mjs';
import { guardStubLaunch, liveRoutingEnv, refuseImportedEntry } from './live-entry.mjs';
import { makeSandbox, retainSandbox, writeHostConfig, resolveToolBin } from '../test/sandbox.mjs';
import { dropSessionLeaks, SESSION_LEAK_VARS } from '../test/hygiene.mjs';
import { freshScenarioIdentity, buildWorkspace, cli, MECHANISM_ROOT, store } from '../test/scenario.mjs';
import { waitFor } from '../test/harness.mjs';
import { markRunOwner, sweepLiveRuns } from './canary-runs.mjs';
import { onAbort } from './live-abort.mjs';
import { optionalEntries } from './live-home.mjs';
import { checkCodexHygiene, readCodexHygiene } from './codex-hygiene.mjs';
import { codexCatalogEntries, pickCodexModel } from './codex-models.mjs';

refuseImportedEntry(import.meta.url);

const LIVE_FLAGS = {
  '--model': { key: 'model', display: '--model <id>', description: 'model of the live Codex session' },
};
const LIVE_ARGS = finishLiveArgs(parseLiveArgs(process.argv.slice(2), LIVE_FLAGS), {
  usage: 'scripts/live-codex.mjs [--model <id>]',
  purpose: 'check the Codex driver against a live codex app-server',
  price: 'raises a live Codex session and spends the account limit',
  flags: LIVE_FLAGS,
});

const { codexDriver, DEFAULT_MODEL } = await import(
  pathToFileURL(path.join(MECHANISM_ROOT, 'lib', 'driver-codex.js')).href
);
const { pidAlive, readSession, sessionsDir } = await import(
  pathToFileURL(path.join(MECHANISM_ROOT, 'lib', 'codex-session.js')).href
);

const RELIED = [
  'initialize',
  'account/rateLimits/updated',
  'model/list',
  'thread/start',
  'thread/name/set',
  'turn/start',
  'turn/steer',
  'review/start',
  'turn/interrupt',
];

const guarded = guardStubLaunch(process.env, {
  names: ['codex'],
  homes: ['PROMPTOBUS_E2E_CODEX', 'PROMPTOBUS_CODEX_HOME'],
});
if (guarded.stub && !guarded.ok) {
  console.error(`✖ live run not started: ${guarded.reason}`);
  process.exit(1);
}
const tool = guarded.stub ? guarded.tools.codex : resolveToolBin('codex');
if (!tool.ok) {
  console.error(`✖ nothing to drive the live run with: ${tool.reason}`);
  process.exit(1);
}

// The model is verified against the binary's own catalog BEFORE the paid raise: a session
// spent on a model the account cannot run turns on is a paid refusal (codex debug models).
const picked = pickCodexModel(codexCatalogEntries(tool.path), LIVE_ARGS.model, DEFAULT_MODEL);
if (picked.reason) {
  console.error(`✖ live run not started: ${picked.reason}`);
  process.exit(1);
}
const MODEL = picked.model;

const leaked = SESSION_LEAK_VARS.filter((name) => name in process.env);
dropSessionLeaks(process.env);

const verdicts = [];
const times = [];
function check(name, cond, detail = '') {
  const ok = !!cond;
  verdicts.push({ name, ok, detail: ok ? '' : String(detail).slice(0, 600) });
  process.stdout.write(`${ok ? '✔' : '✖'} ${name}${ok ? '' : ` — ${String(detail).slice(0, 600)}`}\n`);
}
function at_(name, ms) {
  times.push(`${name} ${(ms / 1000).toFixed(1)} s`);
  process.stdout.write(`  · ${name}: ${(ms / 1000).toFixed(1)} s\n`);
}

const CONFIG = path.join(homedir(), '.codex', 'config.toml');
let codexBefore;
try {
  codexBefore = readCodexHygiene(CONFIG);
} catch (error) {
  console.error(`✖ live run not started: could not observe Codex hygiene baseline: ${error.message}`);
  process.exit(1);
}

const RUN_PREFIX = 'promptobus-live-codex-';
// The run's own sandbox stays out of the sandbox helper's SIGNAL cleanup: the abort cleanup
// below is awaited, and that handler would remove it and exit 130 before the stop returns.
const SB = makeSandbox(RUN_PREFIX, { signalCleanup: false });
markRunOwner(SB);
// A surviving sandbox holds a thread record, and its holder keeps a live app-server while it does.
for (const line of sweepLiveRuns(tmpdir(), { prefix: RUN_PREFIX, current: SB })) process.stdout.write(`▸ ${line}\n`);
const identity = freshScenarioIdentity('livecodex');
const TASK = identity.id;
const WORKER = 'worker:live';
const ORCH_SESSION = `orch-live-codex-${process.pid}`;
const MARK = 'LIVE-CODEX-HELLO';
const stateHome = path.join(SB, 'codex-state');
process.env.PROMPTOBUS_CODEX_HOME = stateHome;

const { ws, repo } = buildWorkspace(SB);
writeHostConfig(ws, { tools: ['claude', 'codex'] });
const home = path.join(ws, '.promptobus');

const workerBrief = path.join(SB, 'worker-brief.md');
writeFileSync(
  workerBrief,
  `# Live check of the bus loop from Codex

You are a Promptobus bus participant. Do exactly this and nothing more:

1. Send the orchestrator a status message whose body starts with the line «${MARK}».
2. End the turn. Do not create or edit files.
`,
);

const env = {
  ...liveRoutingEnv(SB),
  PROMPTOBUS_HOME: home,
  CLAUDE_CODE_SESSION_ID: ORCH_SESSION,
  PROMPTOBUS_WARDEN: 'off',
  PROMPTOBUS_CODEX_HOME: stateHome,
};

store.createTask(home, { ...identity, owner: ORCH_SESSION });

process.stdout.write(`▸ live Codex run: ${tool.path}${tool.version ? ` (${tool.version})` : ''}\n`);
process.stdout.write(`▸ model: ${MODEL} · sandbox: read-only · approvalPolicy: on-request\n`);
process.stdout.write(`▸ mechanism: ${MECHANISM_ROOT}\n`);
process.stdout.write(`▸ sandbox: ${SB} · store: ${home}\n`);
process.stdout.write(`▸ task: ${TASK}\n`);
process.stdout.write(`▸ sha ~/.codex/config.toml before: ${codexBefore.sha ?? '(no file)'}\n`);
if (leaked.length) process.stdout.write(`▸ stripped from the run environment: ${leaked.join(', ')}\n`);

let ref = '';
let methodsCalled = [];
let codexHygiene;

/** The holder and app-server pids of the stream, read while its record still exists. */
function holderPidsOf(it) {
  try {
    const record = readSession(it, env);
    return [record?.holderPid, record?.appPid].filter(Number.isInteger);
  } catch {
    // No record — no pids to name; the pre-exit verdict below says unknown, never invents them.
    return [];
  }
}

// A run cut off by a signal cleans up what `finally` would, and the cleanup is awaited: the
// stream is stopped by its own driver within the budget, then verified cleanup releases the sandbox.
let sandboxRetained = false,
  normalStopConfirmed = false;
function retainOwnedSandbox() {
  if (!sandboxRetained) {
    retainSandbox(SB);
    sandboxRetained = true;
  }
}
function finishCleanup(stopped) {
  const confirmed =
    !ref ||
    (stopped?.ok === true &&
      (stopped.stopped === true ||
        (normalStopConfirmed && stopped.stopped === false && !stopped.attempted && !stopped.deferred)));
  check('final native Stop confirmed', confirmed, stopped?.note ?? 'no Stop result');
  let recordsClear = false;
  try {
    const records = optionalEntries(sessionsDir(env));
    recordsClear = !records.length;
    check('no entries remain in the owned Codex registry', recordsClear, records.join(', '));
  } catch (error) {
    check('owned Codex registry observed after Stop', false, error.message);
  }
  codexHygiene = checkCodexHygiene(CONFIG, codexBefore, check);
  if (confirmed && recordsClear && codexHygiene.ok) rmSync(SB, { recursive: true, force: true });
  else process.stdout.write(`▸ cleanup unconfirmed; sandbox retained: ${SB}\n`);
}
const ABORT_STOP_MS = 5_000;
let aborted = false;
const assertRunning = () => {
  if (aborted) throw new Error('live scenario cancelled');
};
async function waitForRunning(probe, options) {
  const result = await waitFor(() => (aborted ? true : probe()), options);
  assertRunning();
  return result;
}
onAbort(async (signal) => {
  aborted = true;
  retainOwnedSandbox();
  const say = (line) => writeSync(1, line);
  say(`\n▸ run cut off by ${signal}: stopping the Codex stream by its driver\n`);
  const pids = ref ? holderPidsOf(ref) : [];
  let stopped = null;
  if (ref) {
    try {
      stopped = await codexDriver.stop(ref, { timeoutMs: ABORT_STOP_MS });
    } catch (error) {
      stopped = { ok: false, note: error.message };
    }
    say(`  · stop returned for the stream ${ref}: ${stopped?.note ?? 'no stop result'}\n`);
  } else {
    say('  · no thread in the registry yet — nothing to stop\n');
  }
  // Sample before sandbox teardown: afterwards its record watch can end an unstopped holder.
  if (ref) {
    say(
      `  · pre-exit: ${JSON.stringify({
        sandbox: SB,
        sandboxPresent: existsSync(SB),
        stream: { ref, pids, alive: pids.map((pid) => pidAlive(pid)), stop: stopped },
      })}\n`,
    );
  }
  finishCleanup(stopped);
});
const t0 = Date.now();
try {
  const t2 = Date.now();
  const spawned = cli(
    [
      'spawn',
      '--repo',
      repo,
      '--brief',
      workerBrief,
      '--task',
      TASK,
      '--title',
      identity.title,
      '--worker',
      'live',
      '--harness',
      'codex',
      '--model',
      MODEL,
      '--permission-mode',
      'read-only',
    ],
    { cwd: ws, env },
  );
  check(
    'step 1: promptobus spawn --harness codex --permission-mode read-only raised a participant',
    spawned.status === 0 && /worker worker:live lifted/.test(spawned.out),
    spawned.out.slice(-800),
  );
  at_('participant start', Date.now() - t2);

  const wp = store.participantOf(store.readTask(home, TASK), WORKER);
  ref = wp?.sessionRef ?? '';
  const record = readSession(ref, env);
  methodsCalled = [...(record?.methodsCalled ?? [])];
  check(
    'step 1: the thread landed in the mechanism registry, the holder is alive',
    !!record?.threadId && record.state === 'alive' && typeof record.holderPid === 'number',
    JSON.stringify({ threadId: record?.threadId, state: record?.state, holder: record?.holderPid }),
  );
  check(
    'step 1: thread sandbox is read-only (the live run does not take write rights)',
    record?.sandbox === 'read-only',
    record?.sandbox,
  );

  const statusOut = cli(['status', '--task', TASK], { cwd: ws, env });
  check(
    'step 1: promptobus status shows the Codex session is alive',
    statusOut.status === 0 && statusOut.out.includes(WORKER),
    statusOut.out.slice(-400),
  );

  const t3 = Date.now();
  const hello = await waitForRunning(
    () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(MARK)) ?? null,
    { timeoutMs: 300000 },
  );
  check('step 2: status reached the orchestrator — the bus loop from Codex closed', !!hello, JSON.stringify(hello));
  at_('participant first turn', Date.now() - t3);

  const idle = await waitForRunning(
    () => {
      const view = codexDriver.inspect(ref);
      return view && view.state === 'alive' && view.busy === false ? view : null;
    },
    { timeoutMs: 30000 },
  );
  check(
    'step 2: the turn ended — the session is alive and not busy',
    idle?.state === 'alive' && idle?.busy === false,
    JSON.stringify(idle),
  );

  const live = readSession(ref, env);
  methodsCalled = [...new Set([...(methodsCalled ?? []), ...(live?.methodsCalled ?? [])])];

  const t6 = Date.now();
  const stopped = await codexDriver.stop(ref);
  normalStopConfirmed = stopped?.ok === true && stopped.stopped === true;
  assertRunning();
  check(
    'step 3: stop kills the holder and drops the record',
    stopped.ok && stopped.stopped && !readSession(ref, env),
    JSON.stringify(stopped),
  );
  check(
    'step 3: inspect after stop is gone',
    codexDriver.inspect(ref).state === 'gone',
    JSON.stringify(codexDriver.inspect(ref)),
  );
  at_('stop', Date.now() - t6);
} catch (e) {
  if (!aborted) check('the run reached the end without a break', false, e.stack ?? e.message);
} finally {
  if (!aborted) {
    retainOwnedSandbox();
    let stopped;
    try {
      if (ref) stopped = await codexDriver.stop(ref);
    } catch (error) {
      stopped = { ok: false, note: error.message };
    }
    if (!aborted) finishCleanup(stopped);
  }
}

if (!aborted) {
  const unobserved = RELIED.filter((m) => !methodsCalled.includes(m));

  const passed = verdicts.filter((v) => v.ok).length;
  process.stdout.write(`\n${passed}/${verdicts.length} verdicts passed\n`);
  process.stdout.write(`durations: ${times.join(' · ') || '—'} · total ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);
  process.stdout.write(`binary: ${tool.path}${tool.version ? ` (${tool.version})` : ''} · model: ${MODEL}\n`);
  process.stdout.write(`methods the holder saw: ${methodsCalled.join(', ') || '(empty)'}\n`);
  process.stdout.write(`declared surface not observed: ${unobserved.join(', ') || 'none'}\n`);
  process.stdout.write(`  (unobserved is not missing; the stand covers them)\n`);
  if (codexHygiene.summary) process.stdout.write(`${codexHygiene.summary}\n`);
  process.exitCode = passed === verdicts.length ? 0 : 1;
}
