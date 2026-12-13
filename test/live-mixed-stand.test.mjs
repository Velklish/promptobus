import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stubCommand } from './sandbox.mjs';
import * as cursorStub from './harness-cursor.mjs';
import * as codexStub from './harness-codex.mjs';
import { store } from './scenario.mjs';
import { readCompleteJson, waitFor } from './harness.mjs';
import * as cursorSession from '../lib/cursor-persist.js';
import * as codexSession from '../lib/codex-session.js';
import { processState, requireProcess } from '../lib/service-state.js';
import {
  here,
  WORKER,
  REVIEWER,
  SB,
  binDir,
  cursorHarness,
  externalMechanism,
  start,
  line,
  expiry,
} from './mixed-stand.mjs';

const pidAlive = codexStub.pidAlive;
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
import { tmuxMain } from ${JSON.stringify(path.join(here, 'harness-cursor-tmux.mjs'))};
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

async function waitForLineup(run, offset) {
  const failures = () =>
    cursorStub
      .readTrace(cursorHarness.home, WORKER)
      .slice(offset)
      .filter((row) => ['action-failed', 'turn-failed'].includes(row.kind));
  const ready = await waitFor(
    () => {
      if (run.exit || failures().length) return 'failed';
      if (
        !existsSync(run.workerReady) &&
        run.out.includes('✔ step 2: promptobus spawn --harness cursor raised a live worker')
      )
        writeFileSync(run.workerReady, '', { flag: 'wx' });
      return run.out.includes('✔ step 4: the reviewer thread landed in the Codex registry') && 'ready';
    },
    { timeoutMs: 180000 },
  );
  assert.equal(ready, 'ready', JSON.stringify({ exit: run.exit, errors: failures(), tail: run.out.slice(-800) }));
  const trace = cursorStub.readTrace(cursorHarness.home, WORKER).slice(offset);
  assert.ok(cursorStub.initializedAfterRelease(trace), 'Cursor must wait for spawn before opening its MCP session');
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
