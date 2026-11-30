// The canonical live Codex scenario, driven whole on the stub `codex app-server`: a neutral caller
// of the real script for its task identity and for an abort after the participant is up. Run: npm test
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './check.mjs';
import { proveStandIsolation, STUB_BIN } from '../scripts/live-entry.mjs';
import { makeSandbox } from './sandbox.mjs';
import {
  HANG_AFTER_START_VAR,
  installHarness,
  parseHomeToml,
  pidAlive,
  planParticipant,
  PROBE_VAR,
  readTrace,
} from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { store } from './scenario.mjs';
import { MIN_AGE_MS, RUN_OWNER_FILE } from '../scripts/canary-runs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'scripts', 'live-codex.mjs');
const SB = makeSandbox('promptobus-promptobus-live-codex-stand-');
const { home: HARNESS, restore } = await installHarness({ binDir: path.join(SB, 'bin'), scopePgrep: true });
const WORKER = 'worker:live';
const HELLO_TURN = {
  do: [
    { tool: 'promptobus_task' },
    { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'LIVE-CODEX-HELLO from the stand' } },
  ],
};
// Each raised session consumes one turn of the plan, and several runs share one stand.
planParticipant(HARNESS, WORKER, { turns: [HELLO_TURN, HELLO_TURN, HELLO_TURN, HELLO_TURN] });

function start(args = [], env = {}) {
  const binDir = path.join(SB, 'bin');
  const proved = proveStandIsolation({
    binDir,
    names: ['codex'],
    homes: {
      PROMPTOBUS_E2E_CODEX: HARNESS,
      PROMPTOBUS_CODEX_HOME: path.join(HARNESS, 'state'),
    },
    env: process.env,
  });
  if (!proved.ok) throw new Error(`stub isolation refused: ${proved.reason}`);
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, [STUB_BIN]: binDir },
  });
  const run = { child, out: '', exit: null };
  child.stdout.on('data', (c) => {
    run.out += c;
  });
  child.stderr.on('data', (c) => {
    run.out += c;
  });
  run.done = new Promise((resolve) =>
    child.on('close', (code, signal) => {
      run.exit = { code, signal };
      resolve(run.exit);
    }),
  );
  return run;
}
const line = (out, re) => re.exec(out)?.[1] ?? null;
const passed = (out, name) => out.split('\n').some((l) => l.startsWith(`✔ ${name}`));
const busOfThread = () =>
  readdirSync(path.join(HARNESS, 'threads')).flatMap((n) => {
    try {
      const thread = JSON.parse(readFileSync(path.join(HARNESS, 'threads', n), 'utf8'));
      return Object.values(parseHomeToml(thread.codexHome?.config).mcp_servers ?? {}).filter(
        (server) => server?.bearer_token_env_var === 'PROMPTOBUS_CLIENT_TOKEN',
      );
    } catch {
      return [];
    }
  });
const tasksFromBus = () =>
  readTrace(HARNESS, WORKER)
    .filter((event) => event.kind === 'tool' && event.tool === 'promptobus_task' && !event.isError)
    .map((event) => /^task (\S+) ·/u.exec(event.text)?.[1])
    .filter(Boolean);

// --- a refused model: the binary catalog is asked before anything is raised ------------------------

const refused = start(['--model', 'no-such-stand-model']);
const refusedExit = await Promise.race([
  refused.done,
  new Promise((r) => {
    setTimeout(() => r(null), 30000).unref();
  }),
]);
check(
  'preflight: a model the binary catalog does not know refuses the run before anything is raised',
  refusedExit?.code === 1 &&
    refused.out.includes('✖ live run not started:') &&
    refused.out.includes('no-such-stand-model') &&
    refused.out.includes('codex debug models'),
  `${JSON.stringify(refusedExit)} · ${refused.out.slice(-500)}`,
);
check(
  'preflight: the refusal raised no app-server and created no sandbox',
  !/^▸ sandbox: /m.test(refused.out) && readdirSync(path.join(HARNESS, 'threads')).length === 0,
  `sandbox line ${/^▸ sandbox: /m.test(refused.out)} · threads ${readdirSync(path.join(HARNESS, 'threads')).join(', ')}`,
);
if (!refusedExit) {
  refused.child.kill('SIGTERM');
  await refused.done;
}

const noCatalog = start(['--model', 'gpt-5.4-mini'], { [PROBE_VAR]: 'no-catalog' });
const noCatalogExit = await Promise.race([
  noCatalog.done,
  new Promise((r) => {
    setTimeout(() => r(null), 30000).unref();
  }),
]);
check(
  'preflight: a catalog that cannot be read refuses the run the same way',
  noCatalogExit?.code === 1 &&
    noCatalog.out.includes('✖ live run not started:') &&
    noCatalog.out.includes('no model catalog'),
  `${JSON.stringify(noCatalogExit)} · ${noCatalog.out.slice(-500)}`,
);
if (!noCatalogExit) {
  noCatalog.child.kill('SIGTERM');
  await noCatalog.done;
}

// --- a whole run: the id the script prints is the id its participant was handed -------------------

const whole = start(['--model', 'gpt-5.4-mini']);
await Promise.race([
  whole.done,
  new Promise((r) => {
    setTimeout(r, 120000).unref();
  }),
]);
if (!whole.exit) whole.child.kill('SIGKILL');
const task = line(whole.out, /^▸ task: (\S+)$/m);
const steps = [
  'step 1: promptobus spawn --harness codex --permission-mode read-only raised a participant',
  'step 1: the thread landed in the mechanism registry, the holder is alive',
  'step 2: status reached the orchestrator — the bus loop from Codex closed',
  'step 3: stop kills the holder and drops the record',
  'personal ~/.codex/config.toml did not change over the run (sha)',
];
check(
  'stand: the live Codex scenario closes its loop on the stub — spawn, status, stop, personal config',
  steps.every((name) => passed(whole.out, name)),
  whole.out.slice(-1500),
);
check(
  'stand: the whole run names the model it verified from the binary catalog',
  /^▸ model: gpt-5\.4-mini ·/m.test(whole.out),
  whole.out.slice(-500),
);
const buses = busOfThread();
check(
  'stand: the authenticated HTTP participant reads the same task id the run names',
  /^livecodex-[a-f0-9]{8}-t\d{8}-\d{6}$/.test(task ?? '') &&
    tasksFromBus().includes(task) &&
    buses.length === 1 &&
    buses.every(
      (server) => /^http:\/\/127\.0\.0\.1:\d+\/mcp\/bus$/u.test(server.url) && !server.command && !server.env,
    ),
  `${task} · returned tasks ${JSON.stringify(tasksFromBus())} · servers ${JSON.stringify(buses)}`,
);
const sandbox = line(whole.out, /^▸ sandbox: (\S+) ·/m);
check('stand: the whole run leaves no sandbox', !!sandbox && !existsSync(sandbox), sandbox);

// --- an abort after the participant is up, beside two foreign sandboxes ---------------------------

const plant = (name, pid, ageMs) => {
  const dir = path.join(os.tmpdir(), `promptobus-live-codex-${name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, RUN_OWNER_FILE), JSON.stringify({ pid, path: dir }));
  utimesSync(dir, (Date.now() - ageMs) / 1000, (Date.now() - ageMs) / 1000);
  return dir;
};
const deadNeighbour = plant(`dead-${process.pid}`, 2 ** 22 + 1, 0);
const liveNeighbour = plant(`live-${process.pid}`, process.pid, 2 * MIN_AGE_MS);

const cut = start([], { [HANG_AFTER_START_VAR]: '1' });
const up = await waitFor(() => (/participant start/.test(cut.out) ? true : null), { timeoutMs: 60000 });
const cutBox = line(cut.out, /^▸ sandbox: (\S+) ·/m);
// The session ref the cleanup stops is the participant record's own, read BEFORE the signal:
// the exit hook takes the store with the sandbox, and after it there is nothing to ask.
const cutHome = line(cut.out, /^▸ sandbox: \S+ · store: (\S+)$/m);
const cutTask = line(cut.out, /^▸ task: (\S+)$/m);
const cutRef =
  cutHome && cutTask ? (store.participantOf(store.readTask(cutHome, cutTask), WORKER)?.sessionRef ?? '') : '';
let record = null;
try {
  const sessions = path.join(cutBox, 'codex-state', 'sessions');
  const file = readdirSync(sessions).find((n) => n.endsWith('.json'));
  record = JSON.parse(readFileSync(path.join(sessions, file), 'utf8'));
} catch {
  record = null;
}
const pids = [record?.holderPid, record?.appPid].filter(Number.isInteger);
check(
  'abort: before the signal the participant is up — its holder and app-server are alive',
  !!up && pids.length === 2 && pids.every(pidAlive),
  `${cut.out.slice(-800)} · record ${JSON.stringify(record)}`,
);
check(
  "abort: the start sweep took the dead owner's sandbox and held the live owner's",
  !existsSync(deadNeighbour) && existsSync(liveNeighbour) && /held, their owner is alive: .*live-/.test(cut.out),
  cut.out
    .split('\n')
    .filter((l) => l.startsWith('▸'))
    .join(' | '),
);
cut.child.kill('SIGTERM');
const exit = await Promise.race([
  cut.done,
  new Promise((r) => {
    setTimeout(() => r(null), 30000).unref();
  }),
]);
// Stop results and liveness come from the child before teardown; parent PID reads are delayed.
const streamNote = (
  cut.out.split('\n').find((l) => l.startsWith(`  · stop returned for the stream ${cutRef}: `)) ?? ''
).slice(`  · stop returned for the stream ${cutRef}: `.length);
check(
  'abort: SIGTERM ends the run through its cleanup — exit 143 and the cut-off line',
  exit?.code === 143 && /run cut off by SIGTERM/.test(cut.out),
  `${JSON.stringify(exit)} · ${cut.out.slice(-600)}`,
);
check(
  "abort: the stop note is the stream's own — its line carries its own success",
  !!cutRef &&
    /thread \S+ stopped, the record dropped|session \S+ closed — the holder was already gone, the record dropped/.test(
      streamNote,
    ),
  `note «${streamNote}» · ref ${cutRef}`,
);
const preExit = JSON.parse(line(cut.out, /^ {2}· pre-exit: (.+)$/m) ?? 'null');
check(
  'abort: the child sampled its own stream before teardown — matching sandbox and PIDs already gone',
  preExit?.sandbox === cutBox &&
    preExit?.sandboxPresent === true &&
    preExit.stream.ref === cutRef &&
    pids.length === 2 &&
    JSON.stringify(preExit.stream.pids) === JSON.stringify(pids) &&
    preExit.stream.alive.every((alive) => alive === false) &&
    preExit.stream.stop?.ok === true &&
    preExit.stream.stop?.stopped === true,
  JSON.stringify({ preExit, sandbox: cutBox, pids }),
);
// The parent view is insurance; only the child's pre-exit sample proves Stop.
await waitFor(() => !!cutBox && !existsSync(cutBox) && pids.length === 2 && pids.every((p) => !pidAlive(p)), {
  timeoutMs: 6000,
});
const gone = pids.length === 2 && pids.every((p) => !pidAlive(p));
check(
  'abort: the parent observes the sandbox removed and both owned processes gone',
  !!cutBox && !existsSync(cutBox) && gone,
  `sandbox ${cutBox} · alive ${pids.filter(pidAlive).join(', ') || 'none'}`,
);
check("abort: the live owner's sandbox beside it is untouched", existsSync(liveNeighbour), liveNeighbour);
if (!exit) cut.child.kill('SIGKILL');
for (const pid of pids.filter(pidAlive)) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}
rmSync(liveNeighbour, { recursive: true, force: true });
restore();
