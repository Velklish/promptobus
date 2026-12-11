import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { scheduled, observe, receipt } from './fixture-order.mjs';
import { holderFixture, continueThread } from './codex-holder-fixture.mjs';
import { makeSandbox } from './sandbox.mjs';
import { FIRST_DELAY_VAR, planParticipant, traceFile } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { holderAlive, holderAsk, pidAlive, readSession } from '../lib/codex-session.js';

const root = makeSandbox('promptobus-turn-reservation-');
const { harness, ownerHome, auth, env, start } = await holderFixture(root, 'owner-only');
env[FIRST_DELAY_VAR] = scheduled('started-B') || scheduled('held-B') ? '1000' : '0';
const holdB = !scheduled('started-B');
const releaseA = path.join(root, 'release-A');
const releaseB = path.join(root, 'release-B');
if (holdB) env.CODEX_STUB_RESERVATION_GATE = releaseB;
const task = 'turn-reservation-t20261001-000001';
let ref, initial;
await test('managed holder starts turn A', () => {
  const brief = path.join(root, 'brief.md');
  writeFileSync(brief, '# Turn reservation\nRead task metadata.\n');
  planParticipant(harness.home, 'orchestrator', {
    turns: [{ do: [{ untilFile: releaseA }] }, { do: [{ wait: 500 }] }, { do: [] }],
  });
  ref = start(task, brief);
  initial = readSession(ref, env);
  assert.ok(initial, 'missing managed holder record');
});
const pids = [initial.holderPid, initial.appPid];
try {
  const turnA = initial.currentTurnId;
  const privateAuth = path.join(initial.codexHome, 'auth.json');
  const trace = traceFile(harness.home, 'orchestrator');
  const events = () =>
    existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const turn = () => continueThread(ref, initial.threadId, env);
  await test(`overlapping turns retain the reservation through credential changes`, async (t) => {
    const acceptedB = await turn();
    await t.test('A has not ended when the controller observes B acceptance', () => {
      assert.ok(!!turnA);
      assert.ok(!events().some((e) => e.kind === 'turn-end' && e.turnId === turnA));
    });
    const reserved = await holderAsk(ref, 'status', {}, env);
    await t.test('the holder has reserved B while A is still active', () => {
      const context = JSON.stringify(reserved.activeTurns);
      assert.ok(reserved.activeTurns?.includes(turnA), context);
      assert.ok(reserved.activeTurns.includes(acceptedB.turn.id), context);
    });
    writeFileSync(releaseA, 'accepted B');
    {
      receipt('accepted B', { turnA, turnB: acceptedB.turn.id });
      const reached = await observe(
        'B controller resumes',
        () =>
          events().find(
            (event) => event.turnId === acceptedB.turn.id && event.kind === (holdB ? 'reservation-gate' : 'turn-start'),
          ),
        10000,
      );
      await t.test('controller delay reached the selected B event', () =>
        assert.ok(!!reached, JSON.stringify(events())),
      );
    }
    const pendingB = await holderAsk(ref, 'status', {}, env);
    await t.test('native acceptance reserves turn B before its started notification', () => {
      const context = JSON.stringify({ acceptedB, busy: pendingB.busy, currentTurnId: pendingB.currentTurnId, turnA });
      assert.ok(acceptedB.turn?.id, context);
      assert.notEqual(acceptedB.turn.id, turnA, context);
      assert.equal(pendingB.busy, true, context);
      assert.ok(!events().some((event) => event.kind === 'turn-start' && event.turnId === acceptedB.turn.id), context);
    });
    await t.test('producer completed A', async () =>
      assert.ok(
        await waitFor(() => events().some((event) => event.kind === 'turn-end' && event.turnId === turnA), {
          timeoutMs: 10000,
        }),
      ),
    );
    let afterA;
    await waitFor(
      async () => {
        afterA = await holderAsk(ref, 'status', {}, env, 1000);
        return Array.isArray(afterA.activeTurns) && !afterA.activeTurns.includes(turnA);
      },
      { timeoutMs: 2000 },
    );
    await t.test('delayed completion of A preserves the accepted B reservation', () => {
      const context = JSON.stringify({
        busy: afterA.busy,
        currentTurnId: afterA.currentTurnId,
        acceptedB: acceptedB.turn.id,
      });
      assert.equal(afterA.busy, true, context);
      assert.ok(afterA.activeTurns?.includes(acceptedB.turn.id), context);
      assert.ok(!afterA.activeTurns.includes(turnA), context);
      assert.ok(!events().some((event) => event.kind === 'turn-start' && event.turnId === acceptedB.turn.id), context);
    });
    const before = readFileSync(privateAuth, 'utf8');
    writeFileSync(path.join(ownerHome, 'auth.json'), auth('fresh'));
    let refusal = '';
    try {
      await turn();
    } catch (error) {
      refusal = error.message;
    }
    await t.test('changed owner auth cannot reload while accepted B awaits its started notification', () => {
      const context = JSON.stringify({ refusal, privateAuthChanged: readFileSync(privateAuth, 'utf8') !== before });
      assert.match(String(refusal), /active turn/, context);
      assert.equal(readFileSync(privateAuth, 'utf8'), before, context);
    });
    receipt('after reservation and auth checks', {
      activeTurns: afterA.activeTurns,
      pendingBusy: pendingB.busy,
      afterABusy: afterA.busy,
      refusal,
      privateAuthUnchanged: readFileSync(privateAuth, 'utf8') === before,
      turns: events().filter((e) => ['turn-end', 'turn-start', 'reservation-gate'].includes(e.kind)),
    });
    if (holdB) {
      await t.test('B stayed unstarted through the auth check', () =>
        assert.ok(!events().some((e) => e.kind === 'turn-start' && e.turnId === acceptedB.turn.id)),
      );
      writeFileSync(releaseB, 'checked');
      await t.test('B starts after release', async () =>
        assert.ok(
          !!(await observe(
            'released B',
            () => events().find((e) => e.kind === 'turn-start' && e.turnId === acceptedB.turn.id),
            4000,
          )),
        ),
      );
    }
  });
} finally {
  writeFileSync(releaseA, 'release');
  if (holdB) writeFileSync(releaseB, 'release');
  try {
    await holderAsk(ref, 'shutdown', {}, env, 10000);
  } finally {
    const gone = () => !holderAlive(ref, env) && pids.every((pid) => !pidAlive(pid));
    const stopped = await waitFor(gone, { timeoutMs: 3000 });
    if (!stopped)
      for (const pid of pids)
        if (pidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
    const cleaned = stopped || (await waitFor(gone, { timeoutMs: 2000 }));
    receipt('reservation cleanup', { pids, stopped, cleaned });
    await test('fixture holder and app exited', () => {
      assert.ok(cleaned);
      assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 0));
    });
  }
}
