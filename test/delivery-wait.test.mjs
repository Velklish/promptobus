import './home.mjs';
import assert from 'node:assert/strict';
import { test, after as afterTests } from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scheduled, receipt } from './fixture-order.mjs';
import { makeSandbox } from './sandbox.mjs';
import { deliveryBarrier } from './delivery-wait.mjs';
import { REVIEW_ROUND_TURN, REVIEWER, REVIEWER_SCRIPT, WORKER_SCRIPT, store } from './scenario.mjs';
import { createRegistry, lastActivation, readHealth, stallStands, supervisorRound } from '../dist/index.js';

const task = 'delivery-wait-t20261027-000001';
const address = 'worker:e2e';
const watchdog = setTimeout(() => {
  throw new Error('delivery wait experiment exceeded 10 seconds');
}, 10_000);

afterTests(() => clearTimeout(watchdog));
const earlier = '2026-10-27T12:00:02.000Z';
const before = '2026-10-27T12:00:03.000Z';
const after = '2026-10-27T12:00:04.000Z';

async function pauseObserver(kind, result, started, bound) {
  receipt(`${kind}: wait returned`, { result, elapsedMs: Date.now() - started });
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + bound + 1 - Date.now())));
  receipt(`${kind}: controller samples elapsed`, { elapsedMs: Date.now() - started });
}

function sandbox(t) {
  const root = makeSandbox('promptobus-test-delivery-wait-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function health(t) {
  const home = path.join(sandbox(t), 'bus');
  const file = path.join(home, 'tasks', task, 'health.json');
  mkdirSync(path.dirname(file), { recursive: true });
  function writeMark(at) {
    writeFileSync(file, `${JSON.stringify({ [address]: { deliveredAt: at } })}\n`);
  }

  return { home, file, writeMark };
}

if (!scheduled('paused-observer')) {
  for (const [phase, initial, update, expectedAt] of [
    ['update', before, after, 40],
    ['torn', before, after, 40],
    ['absent', null, after, 40],
    ['deadline', before, null, 60],
    ['older mark', before, earlier, 60],
    ['unreadable', undefined, null, 60],
  ]) {
    test(`delivery polls: ${phase} settles at ${expectedAt} ms`, async (t) => {
      const { home, file, writeMark } = health(t);
      if (initial === undefined) writeFileSync(file, '{');
      else if (initial === null) writeFileSync(file, '{}');
      else writeMark(initial);
      let time = 0;
      const barrier = await deliveryBarrier(home, task, address, 60, {
        clock: () => time,
        poll: async () => {
          time += 20;
          assert.ok(time <= 60, `${phase}: exceeded three polls`);
          if (phase === 'torn' && time === 20) writeFileSync(file, '{');
          if (time === 40 && update) writeMark(update);
        },
      });
      const result = barrier.ok ? await barrier.wait() : barrier;
      assert.equal(time, expectedAt);
      assert.equal(result.file, file);
      if (expectedAt === 40) {
        assert.equal(result.ok, true, result.note);
        assert.equal(result.deliveredAt, after);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.deliveredAt, update ?? initial ?? null);
        const why =
          phase === 'unreadable'
            ? 'no readable deliveredAt baseline before reading mail'
            : 'the warden had not written a newer deliveredAt';
        assert.equal(result.note, `TIMEOUT after 60 ms waiting for ${file} — ${why} for ${address}`);
      }
    });
  }

  for (const publishNew of [false, true]) {
    test(
      publishNew
        ? 'reply waits for a new delivery after recovering the baseline'
        : 'restored old mark consumes the same deadline without authorizing a reply',
      async (t) => {
        const { home, file, writeMark } = health(t);
        writeFileSync(file, '{');
        let time = 0;
        const barrier = await deliveryBarrier(home, task, address, 60, {
          clock: () => time,
          poll: async () => {
            time += 20;
            if (time > 60) throw new Error('initially torn: exceeded three polls');
            if (time === 20) writeMark(before);
            if (time === 40 && publishNew) writeMark(after);
          },
        });

        assert.equal(barrier.ok, true, barrier.note);
        assert.equal(time, 20);
        assert.equal(barrier.deliveredAt, before);
        const result = await barrier.wait();
        assert.equal(time, publishNew ? 40 : 60);
        assert.equal(result.ok, publishNew);
        assert.equal(result.deliveredAt, publishNew ? after : before);
        if (!publishNew) assert.match(result.note, /newer deliveredAt/);
      },
    );
  }
} else {
  for (const phase of ['update', 'torn', 'deadline']) {
    test(`paused observer: ${phase} checks elapsed time after recording the result`, async (t) => {
      const { home, file, writeMark } = health(t);
      const missed = phase === 'deadline';
      const torn = phase === 'torn';
      writeMark(before);
      if (torn) {
        const tear = setTimeout(() => writeFileSync(file, '{'), 10);
        t.after(() => clearTimeout(tear));
      }
      const started = Date.now();
      if (!missed) {
        const publish = setTimeout(() => writeMark(after), 80);
        t.after(() => clearTimeout(publish));
      }
      const barrier = await deliveryBarrier(home, task, address, missed ? 200 : 2000);
      const result = barrier.ok ? await barrier.wait() : barrier;
      const bound = missed ? 1000 : 1500;
      await pauseObserver(phase, result, started, bound);
      const elapsed = Date.now() - started;
      assert.equal(result.ok, !missed, result.note);
      if (missed) {
        assert.ok(result.note.includes(`TIMEOUT after 200 ms waiting for ${file}`), result.note);
        assert.ok(result.note.includes(address), result.note);
        assert.ok(elapsed >= 200, `${elapsed} ms`);
      } else assert.equal(result.deliveredAt, after);
      assert.ok(elapsed < bound, `${elapsed} ms exceeded ${bound} ms`);
    });
  }
}

test('no home means no health file to wait on', async () => {
  const none = await deliveryBarrier('', task, address, 50);
  assert.equal(none.ok, false);
  assert.equal(none.file, null);
  assert.equal(none.note, 'no health file to wait on');
});

function review(t, address) {
  const root = sandbox(t);
  const registry = createRegistry({
    drivers: {
      fake: {
        id: 'fake',
        capabilities: { activation: 'push' },
        activate: async () => ({ ok: true }),
      },
    },
  });
  const ownHome = path.join(root, 'warden');

  const id = 'barrier-t20261027-000001';
  store.createTask(ownHome, { id, title: 'Delivery barrier' });
  const participant = store.participantRecord(address, {
    harness: 'fake',
    sessionRef: 'fixture',
    reviewLaunchId: 'review',
    sessionId: 'session',
  });
  store.upsertParticipant(ownHome, id, participant);
  store.writeWake(ownHome, id, address, { socket: path.join(root, 'unused.sock') });
  const mail = store.sendMessage(ownHome, id, {
    from: 'orchestrator',
    to: address,
    type: 'review',
    body: 'review note',
  });
  const driver = registry.drivers.fake;
  const sessions = { [address]: { state: 'unknown' } };

  return { ownHome, id, participant, mail, registry, driver, sessions };
}

for (const holdRound of [false, true]) {
  const order = holdRound ? 'reply before delivery' : 'delivery before reply';

  test(`review Stop holds only its generation: ${order}`, async (t) => {
    const address = REVIEWER;
    const { ownHome, id, participant, mail, registry, driver, sessions } = review(t, address);
    const stall = { kind: 'unknown', reason: 'turn yielded' };
    driver.reviewStop = () => ({ launchId: 'review', sessionId: 'session' });
    const held = await supervisorRound(ownHome, id, { registry, sessions });
    assert.deepEqual(held.knocked, []);
    assert.equal(readHealth(ownHome, id)[address].channel, 'stopped');
    assert.deepEqual(
      store.peekInbox(ownHome, id, address).messages.map((m) => m.id),
      [mail.message.id],
    );
    driver.reviewStop = () => ({ launchId: 'prior', sessionId: 'session' });
    const stale = await supervisorRound(ownHome, id, { registry, sessions });
    assert.deepEqual(stale.knocked, []);
    assert.equal(readHealth(ownHome, id)[address].channel, 'unknown');
    sessions[address].state = 'alive';
    const knock = await supervisorRound(ownHome, id, { registry, sessions });
    const barrier = await deliveryBarrier(ownHome, id, address, 500);
    assert.equal(barrier.ok, true, barrier.note);
    const taken = store.readInbox(ownHome, id, address).messages;
    const reply = () =>
      store.sendMessage(ownHome, id, { from: address, to: 'orchestrator', type: 'result', body: 'reply' });
    if (holdRound) assert.ok(reply());
    const priorSend = store.lastSentAt(ownHome, id, address);
    const roundAt = holdRound ? priorSend + 20 : Date.now() - 1;
    const delivery = await supervisorRound(ownHome, id, { registry, now: roundAt });
    const confirmed = await barrier.wait();
    if (!holdRound && confirmed.ok) reply();
    const sent = store.lastSentAt(ownHome, id, address);
    const since = lastActivation(ownHome, id, participant);
    const predicate = stallStands(ownHome, id, participant, stall);
    assert.deepEqual(knock.knocked, [address], order);
    assert.deepEqual(
      taken.map((m) => m.id),
      [mail.message.id],
      order,
    );
    assert.ok(
      delivery.events.some((e) => e.startsWith(`delivered ${address}:`)),
      JSON.stringify(delivery.events),
    );
    assert.deepEqual(delivery.knocked, [], order);
    assert.equal(confirmed.ok, true, confirmed.note);
    assert.equal(confirmed.deliveredAt, new Date(roundAt).toISOString(), order);
    assert.equal(since, roundAt, order);
    assert.ok(holdRound ? sent < since : sent >= since, JSON.stringify({ order, sent, since }));
    assert.equal(predicate, holdRound, order);
  });
}

test('knocked turns wait for delivery, busy holds wait for explicit release', () => {
  const text = (name) => readFileSync(path.join(import.meta.dirname, name), 'utf8');
  const scenario = text('scenario.mjs');
  assert.equal(scenario.match(/untilDelivered: TURN_PAUSE_MS/g)?.length, 3);
  assert.ok(!scenario.includes('{ wait: TURN_PAUSE_MS }'));
  const wake = text('promptobus-cursor-wake.test.mjs');
  assert.ok(wake.includes('{ untilFile: RELEASE_FILE }'));
  assert.doesNotMatch(wake, /untilDelivered/);
  for (const name of ['participant.mjs', 'harness-cursor.mjs', 'harness-codex.mjs']) {
    const src = text(name);
    for (const key of ['action.untilDelivered', 'deliveryBarrier(', 'action.wait', 'setTimeout(r, action.wait)']) {
      assert.ok(src.includes(key), `${name} missing ${key}`);
    }
  }
  const waits = (turn) => turn.do.some((action) => action.untilDelivered);
  const launched = [WORKER_SCRIPT.turns[0], REVIEWER_SCRIPT.turns[0]];
  const knocked = [WORKER_SCRIPT.turns[1], WORKER_SCRIPT.turns[2], REVIEW_ROUND_TURN];

  assert.deepEqual(launched.map(waits), [false, false]);
  assert.deepEqual(knocked.map(waits), [true, true, true]);
});
