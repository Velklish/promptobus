import './home.mjs';
import { observeStand } from './live-mechanism.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// The canonical live Codex scenario, driven whole on the stub `codex app-server`: a neutral caller
// of the real script for its task identity and for an abort after the participant is up. Run: npm test
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proveStandIsolation, STUB_BIN } from '../scripts/live-entry.mjs';
import { standRouting } from './live-routing.mjs';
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
  const child = spawn(process.execPath, [...standRouting, SCRIPT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, [STUB_BIN]: binDir },
  });
  return observeStand(child);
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

for (const [name, model, env, expected] of [
  [
    'preflight: a model the binary catalog does not know refuses the run before anything is raised',
    'no-such-stand-model',
    {},
    ['no-such-stand-model', 'codex debug models'],
  ],
  [
    'preflight: a catalog that cannot be read refuses the run the same way',
    'gpt-5.4-mini',
    { [PROBE_VAR]: 'no-catalog' },
    ['no model catalog'],
  ],
]) {
  await test(name, async (t) => {
    const run = start(['--model', model], env);
    t.after(async () => {
      if (!run.exit) run.child.kill('SIGTERM');
      await run.done;
    });
    const exit = await run.wait(30000);
    assert.equal(exit?.code, 1, run.out.slice(-500));
    for (const fragment of ['✖ live run not started:', ...expected])
      assert.ok(run.out.includes(fragment), run.out.slice(-500));
    const isolation = env[PROBE_VAR]
      ? 'preflight: an unreadable catalog raised no app-server and created no sandbox'
      : 'preflight: the refusal raised no app-server and created no sandbox';
    await t.test(isolation, () => {
      assert.doesNotMatch(run.out, /^▸ sandbox: /m);
      assert.deepEqual(readdirSync(path.join(HARNESS, 'threads')), []);
    });
  });
}

// --- a whole run: the id the script prints is the id its participant was handed -------------------

const whole = start(['--model', 'gpt-5.4-mini']);
await whole.wait(120000);
if (!whole.exit) whole.child.kill('SIGKILL');
const task = line(whole.out, /^▸ task: (\S+)$/m);
const steps = [
  'step 1: promptobus spawn --harness codex --permission-mode read-only raised a participant',
  'step 1: the thread landed in the mechanism registry, the holder is alive',
  'step 2: status reached the orchestrator — the bus loop from Codex closed',
  'step 3: stop kills the holder and drops the record',
  'personal ~/.codex/config.toml did not change over the run (sha)',
];
await test('stand: the live Codex scenario closes its loop on the stub — spawn, status, stop, personal config', () =>
  assert.ok(
    steps.every((name) => passed(whole.out, name)),
    whole.out.slice(-1500),
  ));
await test('stand: the whole run names the model it verified from the binary catalog', () =>
  assert.ok(/^▸ model: gpt-5\.4-mini ·/m.test(whole.out), whole.out.slice(-500)));
await test('stand: the authenticated HTTP participant reads the same task id the run names', () => {
  const buses = busOfThread();
  assert.ok(
    /^livecodex-[a-f0-9]{8}-t\d{8}-\d{6}$/.test(task ?? '') &&
      tasksFromBus().includes(task) &&
      buses.length === 1 &&
      buses.every(
        (server) => /^http:\/\/127\.0\.0\.1:\d+\/mcp\/bus$/u.test(server.url) && !server.command && !server.env,
      ),
    `${task} · returned tasks ${JSON.stringify(tasksFromBus())} · servers ${JSON.stringify(buses)}`,
  );
});
const sandbox = line(whole.out, /^▸ sandbox: (\S+) ·/m);
await test('stand: the whole run leaves no sandbox', () => assert.ok(!!sandbox && !existsSync(sandbox), sandbox));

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
await test('abort: before the signal the participant is up — its holder and app-server are alive', () =>
  assert.ok(
    !!up && pids.length === 2 && pids.every(pidAlive),
    `${cut.out.slice(-800)} · record ${JSON.stringify(record)}`,
  ));
await test("abort: the start sweep took the dead owner's sandbox and held the live owner's", () =>
  assert.ok(
    !existsSync(deadNeighbour) && existsSync(liveNeighbour) && /held, their owner is alive: .*live-/.test(cut.out),
    cut.out
      .split('\n')
      .filter((l) => l.startsWith('▸'))
      .join(' | '),
  ));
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
await test('abort: SIGTERM ends the run through its cleanup — exit 143 and the cut-off line', () =>
  assert.ok(
    exit?.code === 143 && /run cut off by SIGTERM/.test(cut.out),
    `${JSON.stringify(exit)} · ${cut.out.slice(-600)}`,
  ));
await test("abort: the stop note is the stream's own — its line carries its own success", () =>
  assert.ok(
    !!cutRef &&
      /thread \S+ stopped, the record dropped|session \S+ closed — the holder was already gone, the record dropped/.test(
        streamNote,
      ),
    `note «${streamNote}» · ref ${cutRef}`,
  ));
await test('abort: the child sampled its own stream before teardown — matching sandbox and PIDs already gone', () => {
  const preExit = JSON.parse(line(cut.out, /^ {2}· pre-exit: (.+)$/m) ?? 'null');
  assert.ok(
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
});
// The parent view is insurance; only the child's pre-exit sample proves Stop.
await waitFor(() => !!cutBox && !existsSync(cutBox) && pids.length === 2 && pids.every((p) => !pidAlive(p)), {
  timeoutMs: 6000,
});
const gone = pids.length === 2 && pids.every((p) => !pidAlive(p));
await test('abort: the parent observes the sandbox removed and both owned processes gone', () =>
  assert.ok(
    !!cutBox && !existsSync(cutBox) && gone,
    `sandbox ${cutBox} · alive ${pids.filter(pidAlive).join(', ') || 'none'}`,
  ));
await test("abort: the live owner's sandbox beside it is untouched", () =>
  assert.ok(existsSync(liveNeighbour), liveNeighbour));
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
