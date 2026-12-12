// Mixed live script on isolated stubs: catalog refusal, awaited abort and a slow stop.
import './home.mjs';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { proveStandIsolation, STUB_BIN } from '../scripts/live-entry.mjs';
import { standRouting } from './live-routing.mjs';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import * as cursorStub from './harness-cursor.mjs';
import * as codexStub from './harness-codex.mjs';
import { store } from './scenario.mjs';
import { readCompleteJson, waitFor } from './harness.mjs';
import * as cursorSession from '../lib/cursor-persist.js';
import * as codexSession from '../lib/codex-session.js';
import { processState, requireProcess } from '../lib/service-state.js';
import { wardenMarkFile } from '../dist/sidecar.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'scripts', 'live-mixed.mjs');
const WORKER = 'worker:live';
const REVIEWER = 'reviewer:live';
const SB = makeSandbox('promptobus-promptobus-live-mixed-stand-');
const binDir = path.join(SB, 'bin');
const temp = path.join(SB, 'tmp');
mkdirSync(temp);
// The stand homes stay OUTSIDE the file sandbox: its exit hook removes the directory before
// the stands have killed their panes and holders (the mixed suite file does the same).
const cursorHarness = await cursorStub.installHarness({ binDir, bundledRuntime: true });
const codexHarness = await codexStub.installHarness({ binDir, scopePgrep: true });

after(() => {
  codexHarness.restore();
  cursorHarness.restore();
});

// Each child also runs guardStubLaunch. Reprove the parent's layout on fixture changes.
function proveLayout() {
  const proved = proveStandIsolation({
    binDir,
    names: ['agent', 'cursor', 'cursor-agent', { name: 'tmux', probe: ['-V'] }, 'codex'],
    homes: {
      [cursorStub.CURSOR_HOME_VAR]: cursorHarness.home,
      PROMPTOBUS_CURSOR_HOME: cursorHarness.stateHome,
      PROMPTOBUS_CURSOR_USER_HOME: cursorHarness.userHome,
      [codexStub.CODEX_HOME_VAR]: codexHarness.home,
      PROMPTOBUS_CODEX_HOME: codexHarness.stateHome,
    },
    env: process.env,
  });
  if (!proved.ok) throw new Error(`stub isolation refused: ${proved.reason}`);
  return { ...process.env, TMPDIR: temp, [STUB_BIN]: binDir };
}

function start(args = [], env = {}) {
  const child = spawn(process.execPath, [...standRouting, SCRIPT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...layout, ...env },
  });
  const run = { child, out: '', exit: null };
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      run.out += chunk;
    });
  run.done = once(child, 'close').then(([code, signal]) => {
    run.exit = { code, signal };
    return run.exit;
  });
  return run;
}

const line = (out, re) => re.exec(out)?.[1] ?? null;
const expiry = (ms) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });
const pidAlive = codexStub.pidAlive;
function listing(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const externalMechanism = path.join(SB, 'mechanism');
mkdirSync(externalMechanism);
for (const name of ['bin', 'dist', 'lib', 'schemas', 'skills', 'package.json']) {
  cpSync(path.join(here, '..', name), path.join(externalMechanism, name), { recursive: true });
}
appendFileSync(
  path.join(externalMechanism, 'bin', 'promptobus.js'),
  `
if (argv[0] === 'warden' && process.env.PROMPTOBUS_TEST_MIXED_COLD_START) {
  const { existsSync, renameSync, writeFileSync } = await import('node:fs');
  const { requireProcess } = await import('../lib/service-state.js');
  const { workspaceServiceStatus } = await import('../lib/service-client.js');
  const { readWardenMark } = await import('../dist/sidecar.js');
  const marker = process.env.PROMPTOBUS_TEST_MIXED_COLD_START;
  const release = marker + '.release';
  const home = process.env.PROMPTOBUS_HOME, task = argv[argv.indexOf('--task') + 1];
  let status, seat;
  do {
    if (existsSync(release)) throw new Error('Cold-start fixture released before the Worker acknowledged the task');
    status = await workspaceServiceStatus(host, { env: process.env });
    if (!status.running) throw new Error('Cold-start service exited before the Worker acknowledged the task');
    seat = readWardenMark(home, task);
    if (seat?.pid === status.process.pid && status.warden.tasks.some(row => row.task === task && row.state === 'running')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (true);
  writeFileSync(marker + '.pending', JSON.stringify({ cli: requireProcess(), owner: status.process,
    parent: process.ppid, cwd: process.cwd(), home, task, seat }));
  renameSync(marker + '.pending', marker);
  while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 10));
}
`,
);
const retainedSeat = '{invalid retained warden seat';
const retainSeatFlag = path.join(SB, 'retain-seat');
const retainedSeatProof = path.join(SB, 'retained-seat-file');
const sidecar = path.join(externalMechanism, 'dist', 'sidecar.js');
const sidecarSource = readFileSync(sidecar, 'utf8');
const dropSeat = 'export function dropWardenMark(home, id) {';
if (sidecarSource.split(dropSeat).length !== 2) throw new Error('Owned warden seat disposal seam changed');
writeFileSync(
  sidecar,
  sidecarSource.replace(
    dropSeat,
    `${dropSeat}
    if (existsSync(${JSON.stringify(retainSeatFlag)})) {
        writeFileAtomic(wardenMarkFile(home, id), ${JSON.stringify(retainedSeat)});
        writeFileAtomic(${JSON.stringify(retainedSeatProof)}, wardenMarkFile(home, id));
        return;
    }`,
  ),
);

// The worker plays its hello turn and nothing else: the run needs its result and the reviewer.
// Two identical turns — each raised session consumes one, and a run may raise more.
const HELLO_TURN = {
  do: [
    {
      tool: 'promptobus_send',
      args: { to: 'orchestrator', type: 'result', body: 'LIVE-MIXED-HELLO\nstand worker first turn' },
    },
  ],
};
cursorStub.planParticipant(cursorHarness.home, WORKER, { turns: [HELLO_TURN, HELLO_TURN] });
codexStub.planParticipant(codexHarness.home, REVIEWER, {
  turns: [{ do: [{ tool: 'promptobus_mailbox' }] }],
});

const stopBarrier = path.join(SB, 'stop-preflight');
appendFileSync(
  path.join(externalMechanism, 'lib', 'driver-cursor.js'),
  `
import { writeFileSync as writeBarrier } from 'node:fs';
const stopWithoutBarrier = cursorDriver.stop;
cursorDriver.stop = (ref, options) => {
  if (existsSync(${JSON.stringify(stopBarrier + '.enabled')})) {
    writeBarrier(${JSON.stringify(stopBarrier + '.armed')}, String(Date.now()));
  }
  return stopWithoutBarrier(ref, options);
};
`,
);
// The wrapper only holds the stub's read; the real driver must let Codex send its request.
stubCommand(
  binDir,
  'tmux',
  `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmuxMain } from ${JSON.stringify(path.join(here, 'harness-cursor.mjs'))};
const barrier = ${JSON.stringify(stopBarrier)};
if (process.argv.includes('list-sessions') && existsSync(barrier + '.armed') && !existsSync(barrier + '.released')) {
  const { receipt, launchId } = JSON.parse(readFileSync(barrier + '.enabled', 'utf8'));
  const startedAt = Date.now();
  let requested = null;
  while (Date.now() - startedAt < 5200) {
    let rows = [];
    try { rows = readFileSync(receipt, 'utf8').trim().split('\\n').map(line => JSON.parse(line)); }
    catch { /* The holder may still be appending; poll the next complete receipt. */ }
    if (rows[0]?.launchId === launchId) requested = rows.find(row => row.kind === 'stop/requested');
    if (requested) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  writeFileSync(barrier + '.released', JSON.stringify({ startedAt, releasedAt: Date.now(), requested }));
}
await tmuxMain(process.argv.slice(2), { ...process.env, ${cursorStub.CURSOR_HOME_VAR}: ${JSON.stringify(cursorHarness.home)} });
`,
);
const hungStop = path.join(SB, 'hung-stop');
appendFileSync(
  path.join(binDir, 'index.js'),
  `
if (process.argv[2] === 'persist' && process.argv[3] === 'stop' &&
    process.env.${cursorStub.STOP_HANG_VAR} === '60000' && process.getActiveResourcesInfo().includes('Timeout')) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(${JSON.stringify(hungStop)}, process.argv[4]);
}
`,
);
const layout = proveLayout();

async function waitForLineup(run, offset) {
  const failures = () =>
    cursorStub
      .readTrace(cursorHarness.home, WORKER)
      .slice(offset)
      .filter((row) => ['action-failed', 'turn-failed'].includes(row.kind));
  const ready = await waitFor(
    () => {
      if (run.exit || failures().length) return 'failed';
      return run.out.includes('✔ step 4: the reviewer thread landed in the Codex registry') && 'ready';
    },
    { timeoutMs: 180000 },
  );
  assert.equal(ready, 'ready', JSON.stringify({ exit: run.exit, errors: failures(), tail: run.out.slice(-800) }));
  const sandbox = line(run.out, /^▸ sandbox: (\S+) ·/m);
  const home = line(run.out, /^▸ sandbox: \S+ · store: (\S+)$/m);
  const task = line(run.out, /^▸ task: (\S+)$/m);
  assert.ok(home && task && sandbox && store.taskExists(home, task), run.out.slice(0, 1500));
  const view = store.readTask(home, task);
  const worker = store.participantOf(view, WORKER)?.sessionRef;
  const reviewer = store.participantOf(view, REVIEWER)?.sessionRef;
  assert.ok(worker && reviewer, JSON.stringify({ worker, reviewer }));
  const pane = cursorSession.readSession(worker);
  const server = pane.tmuxServer || cursorSession.CURSOR_TMUX_SERVER;
  const pid = cursorSession.findSession(pane.sessionName, { server })?.panePid;
  const record = codexSession.readSession(reviewer, { PROMPTOBUS_CODEX_HOME: path.join(sandbox, 'codex-state') });
  const pids = [pid, record?.holderPid, record?.appPid];
  assert.ok(
    pids.every((p) => Number.isInteger(p) && pidAlive(p)),
    JSON.stringify({ worker, reviewer, pids }),
  );
  assert.ok(record.launchId && record.threadId);
  return { sandbox, worker, reviewer, record, pane, pids, owned: pids.map((p) => requireProcess(p)) };
}

function verifyReceipts(out, record) {
  const barrier = readCompleteJson(stopBarrier + '.released');
  assert.equal(barrier?.requested?.kind, 'stop/requested', JSON.stringify(barrier));
  assert.ok(barrier.requested.deadlineAt > barrier.releasedAt, JSON.stringify(barrier));
  const logs = line(out, /^ {2}· turn logs: (.+)$/m);
  const file = path.join(logs, `${cursorStub.addrKey(REVIEWER)}.commands.jsonl`);
  const rows = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  assert.equal(rows[0].kind, 'launch');
  assert.equal(rows[0].launchId, record.launchId);
  const request = rows.findIndex((row) => row.kind === 'stop/requested');
  assert.ok(request > 0);
  assert.deepEqual(rows[request], barrier.requested);
  assert.equal(rows[request].threadId, record.threadId);
  const closed = rows.slice(request + 1).filter((row) => row.kind === 'app-server/close');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].code, 0);
  assert.equal(closed[0].signal, null);
  assert.equal(rows.at(-1).kind, 'stop/confirmed');
  assert.equal(rows.at(-1).launchId, record.launchId);
  assert.equal(rows.at(-1).threadId, record.threadId);
}

async function verifyCleanStop(run, lineup, sample) {
  const { sandbox, worker, reviewer, record, pids } = lineup;
  verifyReceipts(run.out, record);
  const note = (role, ref) => {
    const prefix = `  · stop returned for the ${role} ${ref}: `;
    return run.out
      .split('\n')
      .find((row) => row.startsWith(prefix))
      ?.slice(prefix.length);
  };
  assert.match(
    note('Cursor worker', worker),
    /persist session \S+ stopped, record dropped|session \S+ closed — the persist session was already gone, record dropped/,
  );
  assert.match(
    note('Codex reviewer', reviewer),
    /thread \S+ stopped, the record dropped|session \S+ closed — the holder was already gone, the record dropped/,
  );
  for (const [result, expected] of [
    [sample.worker, pids.slice(0, 1)],
    [sample.reviewer, pids.slice(1)],
  ]) {
    assert.deepEqual(result.pids, expected);
    assert.deepEqual(
      result.alive,
      expected.map(() => false),
    );
    assert.equal(result.stop.ok, true);
    assert.equal(result.stop.stopped, true);
  }
  const gone = () => pids.every((pid) => !pidAlive(pid)) && !existsSync(sandbox);
  assert.ok(await waitFor(gone, { timeoutMs: 6000 }), JSON.stringify({ pids, alive: pids.filter(pidAlive), sandbox }));
}

function verifyHungStop(run, lineup, sample, elapsed) {
  const { worker, reviewer, pane } = lineup;
  assert.equal(readFileSync(hungStop, 'utf8'), pane.sessionName);
  assert.ok(elapsed < 10000 && sample.elapsedMs < 10000, JSON.stringify({ elapsed, sample }));
  assert.ok(run.out.includes(`  · stop returned for the Cursor worker ${worker}: `));
  assert.ok(run.out.includes(`  · stop returned for the Codex reviewer ${reviewer}: `));
  assert.ok(run.out.includes('  · task warden and owned service physically stopped'));
  assert.ok(run.out.includes(`▸ mechanism: ${externalMechanism}\n`));
  assert.ok(run.out.includes('✔ step 1: the task warden is up as a real process'));
  const ready = cursorStub.readTrace(cursorHarness.home, WORKER).filter((row) => row.kind === 'native-ready');
  assert.deepEqual(
    ready.map((row) => row.turn),
    [0, 1],
  );
  for (const key of ['chatId', 'clientId']) {
    assert.ok(
      ready.every((row) => row[key]),
      JSON.stringify(ready),
    );
    assert.notEqual(ready[0][key], ready[1][key]);
  }
}

test('unknown reviewer model refuses the run before either lift or sandbox creation', async () => {
  const run = start(['--codex-model', 'no-such-stand-model']);
  const exit = await Promise.race([run.done, expiry(30000)]);
  if (!exit) {
    run.child.kill('SIGTERM');
    await run.done;
  }
  assert.deepEqual(exit, { code: 1, signal: null }, run.out.slice(-600));
  assert.match(run.out, /✖ live run not started:/);
  assert.match(run.out, /no-such-stand-model/);
  assert.match(run.out, /codex debug models/);
  assert.doesNotMatch(run.out, /^▸ sandbox: /m);
  assert.deepEqual(listing(cursorSession.sessionsDir()), []);
  assert.deepEqual(listing(path.join(codexHarness.home, 'threads')), []);
});

for (const malformed of [false, true]) {
  test(
    'SIGTERM during warden startup ' + (malformed ? 'retains a malformed seat' : 'removes the task seat'),
    async () => {
      if (malformed) writeFileSync(retainSeatFlag, 'retain malformed task warden seat');
      const barrier = path.join(SB, malformed ? 'cold-retained-seat.json' : 'cold-start.json');
      const run = start([], { PROMPTOBUS_E2E_ROOT: externalMechanism, PROMPTOBUS_TEST_MIXED_COLD_START: barrier });
      const owner = await waitFor(() => readCompleteJson(barrier), { timeoutMs: 60000 });
      const task = owner ? store.readTask(owner.home, owner.task) : null;
      const pending =
        owner?.cli &&
        owner?.owner &&
        owner.parent === run.child.pid &&
        owner.seat?.pid === owner.owner.pid &&
        processState(owner.cli) === 'alive' &&
        processState(owner.owner) === 'alive' &&
        !store.participantOf(task, WORKER) &&
        !store.participantOf(task, REVIEWER);
      run.child.kill('SIGTERM');
      writeFileSync(barrier + '.release', 'release');
      const exit = await Promise.race([run.done, expiry(30000)]);
      const { out } = run;
      const preExit = JSON.parse(line(run.out, /^ {2}· pre-exit: (.+)$/m) ?? 'null');
      const ownerExited = !!owner?.owner && processState(owner.owner) === 'dead';
      const sandboxRetained = !!owner?.cwd && existsSync(path.dirname(owner.cwd));
      const seatFile = owner ? wardenMarkFile(owner.home, owner.task) : null;
      const physicalSeat = seatFile && existsSync(seatFile) ? realpathSync(seatFile) : null;
      const seatContents = physicalSeat ? readFileSync(physicalSeat, 'utf8') : null;
      try {
        assert.ok(pending, JSON.stringify({ owner, out }));
        assert.equal(exit?.code, 143, out);
        assert.match(out, /run cut off by SIGTERM/);
        assert.equal(preExit.sandboxPresent, true);
        assert.equal(preExit.worker.ref, '');
        assert.equal(preExit.reviewer.ref, '');
        const { warden } = preExit;
        assert.equal(warden.stopped, true);
        assert.equal(warden.process.pid, owner.owner.pid);
        assert.equal(warden.process.birth, owner.owner.birth);
        assert.ok(ownerExited);
        assert.equal(warden.seat.file, seatFile);
        assert.equal(warden.seat.state, malformed ? 'present' : 'absent');
        assert.equal(sandboxRetained, malformed);
        if (malformed) {
          assert.equal(readFileSync(retainedSeatProof, 'utf8'), physicalSeat);
          assert.equal(seatContents, retainedSeat);
          assert.match(out, /owned service physically stopped. Task seat cleanup unconfirmed/);
          assert.match(out, /cleanup unconfirmed; sandbox retained/);
        }
      } finally {
        if (malformed) rmSync(retainSeatFlag);
        if (!exit) {
          run.child.kill('SIGKILL');
          await run.done;
        }
        for (const owned of [owner?.cli, owner?.owner]) {
          if (owned && processState(owned) === 'alive') {
            try {
              process.kill(owned.pid, 'SIGTERM');
            } catch {
              /* already gone */
            }
            await waitFor(() => processState(owned) === 'dead', { timeoutMs: 10000 });
          }
        }
        if (owner?.cwd) rmSync(path.dirname(owner.cwd), { recursive: true, force: true });
      }
    },
  );
}

for (const hang of [false, true]) {
  test(
    hang
      ? 'SIGTERM bounds a hung Cursor stop while stopping Codex and warden'
      : 'SIGTERM requests Codex shutdown during Cursor preflight and confirms both stops before exit',
    async (t) => {
      const offset = cursorStub.readTrace(cursorHarness.home, WORKER).length;
      const run = start([], {
        PROMPTOBUS_E2E_ROOT: externalMechanism,
        ...(hang ? { [cursorStub.STOP_HANG_VAR]: '60000' } : {}),
      });
      let lineup, sample;
      t.after(async () => {
        if (!run.exit) {
          run.child.kill('SIGTERM');
          if (!(await Promise.race([run.done, expiry(30000)]))) run.child.kill('SIGKILL');
          await run.done;
        }
        rmSync(stopBarrier + '.enabled', { force: true });
        const warden = sample?.warden?.process;
        if (warden && processState(warden) === 'alive') process.kill(warden.pid, 'SIGTERM');
        for (const identity of lineup?.owned ?? [])
          if (processState(identity) === 'alive') process.kill(identity.pid, 'SIGKILL');
        if (lineup) rmSync(lineup.sandbox, { recursive: true, force: true });
      });
      lineup = await waitForLineup(run, offset);
      const { record, worker, reviewer, sandbox } = lineup;
      if (!hang)
        writeFileSync(
          stopBarrier + '.enabled',
          JSON.stringify({ receipt: record.commandReceiptFile, launchId: record.launchId }),
        );
      const startTime = Date.now();
      run.child.kill('SIGTERM');
      const exit = await Promise.race([run.done, expiry(hang ? 120000 : 30000)]);
      const elapsed = Date.now() - startTime;
      assert.deepEqual(exit, { code: 143, signal: null }, run.out.slice(-800));
      assert.match(run.out, /run cut off by SIGTERM/);
      sample = JSON.parse(line(run.out, /^ {2}· pre-exit: (.+)$/m));
      assert.equal(sample.sandbox, sandbox);
      assert.equal(sample.sandboxPresent, true);
      assert.equal(sample.worker.ref, worker);
      assert.equal(sample.reviewer.ref, reviewer);
      assert.equal(sample.warden.stopped, true);
      assert.equal(sample.warden.seat.state, 'absent');
      assert.equal(processState(sample.warden.process), 'dead');
      if (hang) verifyHungStop(run, lineup, sample, elapsed);
      else await verifyCleanStop(run, lineup, sample);
    },
  );
}
