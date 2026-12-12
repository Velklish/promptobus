import '../../home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { store } from '../../scenario.mjs';
import { readCompleteJson, waitFor } from '../../harness.mjs';
import * as cursorSession from '../../../lib/cursor-persist.js';
import { processState } from '../../../lib/service-state.js';
import { wardenMarkFile } from '../../../dist/sidecar.js';
import { WORKER, REVIEWER, SB, codexHarness, externalMechanism, start, line, expiry } from '../../mixed-stand.mjs';

function listing(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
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
      const barrier = path.join(SB, malformed ? 'cold-retained-seat.json' : 'cold-start.json');
      let run, owner;
      try {
        if (malformed) writeFileSync(retainSeatFlag, 'retain malformed task warden seat');
        run = start([], { PROMPTOBUS_E2E_ROOT: externalMechanism, PROMPTOBUS_TEST_MIXED_COLD_START: barrier });
        await waitFor(() => existsSync(barrier) || run.exit, { timeoutMs: 60000 });
        owner = readCompleteJson(barrier);
        if (run.exit) assert.fail(JSON.stringify({ exit: run.exit, out: run.out }));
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
        if (malformed) rmSync(retainSeatFlag, { force: true });
        if (!existsSync(barrier + '.release')) writeFileSync(barrier + '.release', 'release');
        if (run && !run.exit) {
          run.child.kill('SIGKILL');
          await run.done;
        }
        owner ??= readCompleteJson(barrier);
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
