import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:net';
import {
  existsSync,
  linkSync,
  mkdirSync,
  statSync,
  readFileSync,
  utimesSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

import { scheduled, receipt, bounded } from './fixture-order.mjs';
import { listenTestSocket, makeSandbox, makeSockPath, snapshotOfList, stubCommand, withStubPath } from './sandbox.mjs';
import { capture, quiet } from './console.mjs';

import * as store from '../lib/store.js';
import { glanceInbox } from '../dist/v1/messages.js';
import { hostOf } from '../lib/host.js';
import * as wdn from '../lib/warden.js';
import {
  wardenLine,
  status,
  WARDEN_MARK,
  stallLine,
  blockedParticipants,
  orchestratorDeadLine,
  stallTail,
  justSpawned,
  SPAWN_GRACE_SEC,
  pendingStalls,
  commitStalls,
  stallStands,
  sessionBusy,
  contactSocketPath,
  contactSocketGone,
} from '../lib/status.js';
import {
  claudeDriver,
  KNOCK_FROM,
  knockSocket,
  orderBody,
  probeWake,
  registerWake,
  sessionDetail,
  sessionDetailAt,
  sessionStall,
  stallRoute,
  TRANSCRIPT_TAIL,
  PROVEN_CLAUDE_VERSION,
} from '../lib/driver-claude.js';
import { snapshotOf } from '../lib/drivers.js';
import { KNOCK_TEXT_MAX } from '../lib/contract.js';
import { namedReset } from '../dist/index.js';
const SB = makeSandbox('promptobus-promptobus-warden-');

const HOME = path.join(SB, '.promptobus');
const TASK = 'sup-t20260829-150000';
const SESSION = 'sess-sup-0001';

const HOST = hostOf(SB);
store.createTask(HOME, { id: TASK, title: 'the task warden', owner: SESSION });
store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api'));

const send = (to, body) => store.sendMessage(HOME, TASK, { from: 'orchestrator', to, type: 'task', body });
const health = () => store.readHealth(HOME, TASK);

const snap = (task, list) => snapshotOfList(store.readTask(HOME, task).participants, list);

const asRecords = (ps) => ps.map((p) => (p.metadata ? p : store.participantRecord(p.address, p)));
const asRecord = (p) => asRecords([p])[0];
const blocked = (task, ps, list) => {
  const recs = asRecords(ps);
  return blockedParticipants(HOME, task, recs, snapshotOfList(recs, list));
};

function stubKnock(reply = { ok: true }) {
  const calls = [];
  const fn = async (endpoint, body) => {
    calls.push({ endpoint, body });
    return typeof reply === 'function' ? reply(calls.length) : reply;
  };
  fn.calls = calls;
  return fn;
}
function giveSocket(task, address, socket, token) {
  return registerWake(HOME, task, address, {
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    CLAUDE_CODE_MESSAGING_TOKEN: token,
  });
}
const sockPath = makeSockPath('a2s-');
const SOCK = sockPath('w');
const DIAG = 'sup-diag-t20260829-170000';
store.createTask(HOME, { id: DIAG, title: 'participant state diagnostics' });
const freshStalls = (task, probe) => {
  const { fresh, current } = pendingStalls(HOME, task, probe);
  commitStalls(HOME, task, current);
  return fresh;
};
const LIMIT = "You've hit your session limit · resets 6:20am (Europe/Moscow)";
const CLAUDE_HOME = path.join(SB, 'claude-home');
mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'abc123'), { recursive: true });
writeFileSync(
  path.join(CLAUDE_HOME, 'jobs', 'abc123', 'state.json'),
  JSON.stringify({ state: 'blocked', detail: LIMIT, tempo: 'blocked' }),
);
const stubOf = (body) => `: text ${body.length} characters — fetch the mailbox`;

async function watchUntilEmpty(task) {
  const now = Date.now;
  let skew = 0;
  Date.now = () => now() + skew;
  const shift = setTimeout(() => {
    skew = (store.WARDEN_BEAT_SEC + 1) * 1000;
  }, 20);
  const guard = setTimeout(() => store.closeTask(HOME, task), 15000);
  try {
    return await capture(() =>
      wdn.runTaskWarden({ home: HOME, task, host: wdn.taskWardenHost(HOST), session: SESSION }),
    );
  } finally {
    clearTimeout(shift);
    clearTimeout(guard);
    Date.now = now;
  }
}
async function recordCards(t, endpoint, cards) {
  const server = createServer((socket) => {
    let body = '';
    socket.on('data', (d) => {
      body += d;
    });
    socket.on('end', () => {
      cards.push(body);
      socket.destroy();
    });
  });
  const listening = await listenTestSocket(server, endpoint);
  if (listening.ok) t.after(() => new Promise((resolve) => server.close(resolve)));
  return listening;
}

test('progress stays quiet across retries and does not advance question delivery', async () => {
  const PROGRESS_TASK = 'progress-t20261013-000000';
  store.createTask(HOME, { id: PROGRESS_TASK, title: 'progress without coordinator activation' });
  store.upsertParticipant(HOME, PROGRESS_TASK, store.participantRecord('worker:progress'));

  giveSocket(PROGRESS_TASK, 'orchestrator', sockPath('progress'), 't');
  const progressKnock = stubKnock();
  const tick = (elapsed) =>
    wdn.wardenRound(HOME, PROGRESS_TASK, { knock: progressKnock, now: progressStart + elapsed });

  const progressStart = Date.now();
  const progressSend = (type) =>
    store.sendMessage(HOME, PROGRESS_TASK, { from: 'worker:progress', to: 'orchestrator', type, body: type });
  progressSend('status');
  for (const elapsed of [0, 1000, 180_000, 960_000]) {
    await tick(elapsed);
  }
  assert.equal(progressKnock.calls.length, 0, 'progress status alone never knocks the orchestrator, including retries');
  progressSend('result');
  await tick(961_000);
  assert.ok(
    progressKnock.calls.length === 1 && /— status from[\s\S]*— result from/.test(progressKnock.calls[0].body),
    `result knocks once and carries retained progress status in order — ${JSON.stringify(progressKnock.calls)}`,
  );
  store.readInbox(HOME, PROGRESS_TASK, 'orchestrator');
  await tick(962_000);
  assert.equal(progressKnock.calls.length, 1, 'progress replay mailbox ACK prevents duplicate activation');
  progressSend('question');
  await tick(963_000);
  progressSend('status');
  await tick(964_000);
  await tick(1054_000);
  assert.equal(
    progressKnock.calls.length,
    2,
    'progress does not advance a pending question knock ahead of its retry threshold',
  );
});

test('actionable silence survives progress and resets on acknowledgement', async () => {
  const progressStart = Date.now();
  const WAIT_TASK = 'progress-wait-t20261013-000000';
  store.createTask(HOME, { id: WAIT_TASK, title: 'actionable silence after progress' });
  store.upsertParticipant(HOME, WAIT_TASK, store.participantRecord('worker:progress'));
  giveSocket(WAIT_TASK, 'orchestrator', sockPath('wait'), 't');
  const waitKnock = stubKnock();
  const waitSend = (type) =>
    store.sendMessage(HOME, WAIT_TASK, { from: 'worker:progress', to: 'orchestrator', type, body: type });
  const waitRound = (now) => wdn.wardenRound(HOME, WAIT_TASK, { knock: waitKnock, sessions: [], now });
  waitSend('status');
  await waitRound(progressStart);
  const resultAt = progressStart + 961_000;
  waitSend('result');
  const freshResult = await waitRound(resultAt);
  assert.ok(
    waitKnock.calls.length === 1 &&
      !freshResult.events.some((e) => e.startsWith('SILENT ')) &&
      store.readHealth(HOME, WAIT_TASK).orchestrator.unread === 2 &&
      store.readHealth(HOME, WAIT_TASK).orchestrator.since === new Date(progressStart).toISOString(),
    `a result after a long progress wait starts without SILENT and retains total unread history — ${JSON.stringify({ events: freshResult.events, health: store.readHealth(HOME, WAIT_TASK) })}`,
  );
  store.markTurn(HOME, WAIT_TASK, 'orchestrator', new Date(resultAt - 1000).toISOString());
  await waitRound(resultAt + wdn.KNOCK_RETRY_SEC * 1000 + 1);
  assert.equal(
    waitKnock.calls.length,
    1,
    'a busy orchestrator holds a delayed result retry for its own silence budget',
  );
  waitSend('status');
  waitSend('question');
  await waitRound(resultAt + wdn.KNOCK_RETRY_SEC * 1000 + 2);
  const beforeSilence = await waitRound(resultAt + wdn.SILENCE_SEC * 1000 - 1);
  assert.ok(
    waitKnock.calls.length === 2 && !beforeSilence.events.some((e) => e.startsWith('SILENT ')),
    `additional progress and actionable mail preserve the original result silence deadline — ${JSON.stringify({ calls: waitKnock.calls.length, events: beforeSilence.events })}`,
  );
  const atSilence = await waitRound(resultAt + wdn.SILENCE_SEC * 1000);
  assert.ok(
    waitKnock.calls.length === 3 && atSilence.events.some((e) => e.startsWith('SILENT orchestrator:')),
    `the actionable silence deadline escalates and retries despite a still-busy orchestrator — ${JSON.stringify({ calls: waitKnock.calls.length, events: atSilence.events })}`,
  );
  const waitStatus = capture(() => status(SB, { task: WAIT_TASK, sessions: snap(WAIT_TASK, []) }));
  assert.ok(
    waitStatus.includes(`SILENT since ${new Date(resultAt).toISOString()}`),
    `SILENT status displays the actionable wait start after retained progress — ${waitStatus}`,
  );
  store.readInbox(HOME, WAIT_TASK, 'orchestrator');
  await waitRound(resultAt + wdn.SILENCE_SEC * 1000 + 1);
  waitSend('status');
  await waitRound(resultAt + wdn.SILENCE_SEC * 1000 + 2);
  waitSend('result');
  const nextResult = await waitRound(resultAt + 2 * wdn.SILENCE_SEC * 1000 + 3);
  assert.ok(
    waitKnock.calls.length === 4 && !nextResult.events.some((e) => e.startsWith('SILENT ')),
    `a later result after mailbox ACK gets a fresh actionable silence budget — ${JSON.stringify({ calls: waitKnock.calls.length, events: nextResult.events })}`,
  );
});

test('a warden seat requires both a live PID and a current heartbeat', () => {
  const SEAT = 'seat-t20260829-150000';
  store.createTask(HOME, { id: SEAT, title: 'exclusive claim' });
  assert.equal(store.liveWarden(HOME, SEAT), null, 'no warden — no mark');

  const claimed = store.claimWarden(HOME, SEAT, { cli: '0.45.0' });
  assert.ok(
    claimed.mark?.pid === process.pid && claimed.mark.cli === '0.45.0',
    `the spot is taken: the mark is its own, with pid and CLI version — ${JSON.stringify(claimed)}`,
  );
  assert.equal(store.liveWarden(HOME, SEAT)?.pid, process.pid, 'a live warden reads back through its own mark');

  const second = store.claimWarden(HOME, SEAT, { pid: process.pid + 100000 });
  assert.ok(
    !second.mark && second.busy?.pid === process.pid,
    `a second claim while the first is alive is refused and names the holder — ${JSON.stringify(second)}`,
  );

  store.writeJsonAtomic(store.wardenMarkFile(HOME, SEAT), {
    pid: process.pid,
    started: new Date(Date.now() - 3600_000).toISOString(),
    beat: new Date(Date.now() - store.WARDEN_BEAT_SEC * 4000).toISOString(),
  });
  assert.equal(store.liveWarden(HOME, SEAT), null, 'a live pid with a stale heartbeat is not counted alive');

  store.writeJsonAtomic(store.wardenMarkFile(HOME, SEAT), {
    pid: 999_999_999,
    started: new Date().toISOString(),
    beat: new Date().toISOString(),
  });
  assert.equal(store.liveWarden(HOME, SEAT), null, 'a fresh heartbeat does not make a dead process alive');

  assert.equal(
    store.beatWarden(HOME, SEAT, { pid: process.pid }),
    null,
    "a heartbeat does not extend someone else's mark",
  );
  assert.equal(store.clearWarden(HOME, SEAT, process.pid), false, "cleanup does not clear someone else's mark either");

  store.claimWarden(HOME, SEAT, { cli: '0.45.0' });
  const beat = store.beatWarden(HOME, SEAT);
  assert.ok(typeof beat?.beat === 'string' && beat.pid === process.pid, 'a heartbeat extends its own mark');
});

test('only owned tasks inherit the contact of the handing session', () => {
  const LIFT_SID = 'sess-pb233-warden';
  const LIFT_OWN = 'sup-lift-own-t20260917-100000';
  const LIFT_FOREIGN = 'sup-lift-foreign-t20260917-100100';
  store.createTask(HOME, { id: LIFT_OWN, title: 'lifted own', owner: LIFT_SID });
  store.createTask(HOME, { id: LIFT_FOREIGN, title: 'foreign', owner: 'sess-chuzhaya-7777' });
  const liftHanded = wdn.handOverContactPoints(HOME, {
    env: { CLAUDE_CODE_MESSAGING_SOCKET: SOCK, CLAUDE_CODE_MESSAGING_TOKEN: 'deadbeef' },
    session: LIFT_SID,
  });
  assert.ok(
    liftHanded.includes(LIFT_OWN) &&
      !liftHanded.includes(LIFT_FOREIGN) &&
      store.readWake(HOME, LIFT_OWN, 'orchestrator')?.socket === SOCK &&
      store.readWake(HOME, LIFT_OWN, 'orchestrator')?.session === LIFT_SID &&
      store.readWake(HOME, LIFT_FOREIGN, 'orchestrator') === null,
    `the contact point reaches every task the session owns and no task it does not — ${JSON.stringify(liftHanded)}`,
  );
  assert.equal(
    wdn.handOverContactPoints(HOME, {
      env: { CLAUDE_CODE_MESSAGING_SOCKET: SOCK },
      session: null,
    }).length,
    0,
    'a session that names itself nowhere hands its socket to nobody',
  );
  store.closeTask(HOME, LIFT_OWN);
  store.closeTask(HOME, LIFT_FOREIGN);
});

test('contact registration preserves socket permissions and session identity', () => {
  const TASK = 'contact-t20260829-150000';
  store.createTask(HOME, { id: TASK, title: 'contact', owner: SESSION });
  store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api'));
  assert.ok(
    registerWake(HOME, TASK, 'worker:api', {}) === null && store.readWake(HOME, TASK, 'worker:api') === null,
    'nothing to hand over — no file appears',
  );

  const wake = giveSocket(TASK, 'worker:api', SOCK, 'deadbeef');
  assert.ok(
    wake?.socket === SOCK && wake.token === 'deadbeef',
    `a handed-over contact point holds the socket address and the token — ${JSON.stringify(wake)}`,
  );

  assert.equal(
    statSync(store.wakeFile(HOME, TASK, 'worker:api')).mode & 0o777,
    0o600,
    `the contact point file is locked down with 0600 permissions — ${(statSync(store.wakeFile(HOME, TASK, 'worker:api')).mode & 0o777).toString(8)}`,
  );

  const wakeSess = registerWake(HOME, TASK, 'worker:sess', {
    CLAUDE_CODE_MESSAGING_SOCKET: SOCK,
    CLAUDE_CODE_MESSAGING_TOKEN: 'deadbeef',
    CLAUDE_CODE_SESSION_ID: 'sess-a2a-0042',
  });
  assert.ok(
    wakeSess?.session === 'sess-a2a-0042' && store.readWake(HOME, TASK, 'worker:sess')?.session === 'sess-a2a-0042',
    `contact point carries the id of the session that handed it over — ${JSON.stringify(wakeSess)}`,
  );
  assert.equal(
    registerWake(HOME, TASK, 'worker:mis', {
      CLAUDE_CODE_MESSAGING_SOCKET: SOCK,
      CLAUDE_SESSION_ID: 'sess-nope',
    })?.session,
    undefined,
    `the environment does not know the name CLAUDE_SESSION_ID — the field is not filled from it — ${JSON.stringify(store.readWake(HOME, TASK, 'worker:mis'))}`,
  );

  const before = readFileSync(store.wakeFile(HOME, TASK, 'worker:api'), 'utf8');
  giveSocket(TASK, 'worker:api', SOCK, 'deadbeef');
  assert.equal(
    readFileSync(store.wakeFile(HOME, TASK, 'worker:api'), 'utf8'),
    before,
    'handing over the same thing again rewrites nothing',
  );
});
test('delivery retries and coalesces until a mailbox take', async () => {
  const TASK = 'retry-t20260829-150000';
  store.createTask(HOME, { id: TASK, title: 'delivery acknowledgement', owner: SESSION });
  store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api'));
  giveSocket(TASK, 'worker:api', SOCK, 'deadbeef');
  const send = (to, body) => store.sendMessage(HOME, TASK, { from: 'orchestrator', to, type: 'task', body });
  const health = () => store.readHealth(HOME, TASK);
  const workerHealth = () => health()['worker:api'];
  const idle = stubKnock();
  await wdn.wardenRound(HOME, TASK, { knock: idle });
  assert.equal(idle.calls.length, 0, `empty mailboxes — nobody to knock for`);

  send('worker:api', 'brief');
  const first = stubKnock();
  const r1 = await wdn.wardenRound(HOME, TASK, { knock: first });
  assert.ok(
    first.calls.length === 1 && first.calls[0].endpoint.socket === SOCK,
    `unread in the mailbox — the knock goes to its addressee — ${JSON.stringify(first.calls.map((c) => c.endpoint))}`,
  );
  assert.ok(
    !first.calls.some((c) => c.endpoint.address === 'orchestrator'),
    `only the one with something waiting gets knocked: the orchestrator is empty — no notification`,
  );

  const body = first.calls[0].body;
  assert.ok(body.includes(TASK), body);
  assert.match(body, /worker:api/);
  assert.match(body, /has unread: 1/);
  assert.doesNotMatch(body, /brief/);
  assert.match(body, /— task from orchestrator · \S+: text 5 characters — fetch the mailbox/);
  assert.match(body, /mailbox/);
  assert.match(body, /Fetch the mailbox|only mailbox marks messages read/);
  assert.match(body, /in the bus rules/);
  assert.match(body, /grants no permissions/);
  const h1 = workerHealth();
  assert.partialDeepStrictEqual(h1, { channel: 'socket', knocks: 1, unread: 1 });
  assert.equal(typeof h1.since, 'string');
  assert.ok(
    r1.events.some((e) => /notification worker:api/.test(e)) &&
      store.tailWardenLog(HOME, TASK, 20).some((l) => /notification worker:api/.test(l)),
    `the delivery event went into the warden log — ${JSON.stringify(r1.events)}`,
  );

  const again = stubKnock();
  await wdn.wardenRound(HOME, TASK, { knock: again });
  assert.equal(again.calls.length, 0, 'a repeat loop on the same state does not knock');

  const RETRY_AT = Date.now() + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
  const retry = stubKnock();
  await wdn.wardenRound(HOME, TASK, { knock: retry, now: RETRY_AT });
  assert.equal(retry.calls.length, 1, 'past the re-knock threshold the notification repeats');
  assert.equal(health()['worker:api'].knocks, 2, 'the knock counter grows');

  send('worker:api', 'clarification');
  const underKnock = stubKnock();
  await wdn.wardenRound(HOME, TASK, { knock: underKnock, now: RETRY_AT + 5000 });
  assert.equal(underKnock.calls.length, 0, 'unanswered knock');
  assert.partialDeepStrictEqual(workerHealth(), { coalesced: 1, unread: 2 });
  const grew = stubKnock();
  const grewRound = await wdn.wardenRound(HOME, TASK, {
    knock: grew,
    now: RETRY_AT + wdn.KNOCK_COALESCE_SEC * 1000 + 1000,
  });
  assert.equal(
    grew.calls.length,
    1,
    'past the coalescing window the new message knocks, without waiting for the re-knock threshold',
  );
  assert.ok(/has unread: 2/.test(grew.calls[0]?.body ?? ''), `the notification body carries the new unread count`);
  assert.ok(
    grewRound.events.some(
      (e) => e === 'notification worker:api: unread 2, knock 3 (1 coalesced under the previous knock)',
    ) && health()['worker:api'].coalesced === undefined,
    `the knock line names what it carried from under the previous knock — ${JSON.stringify(grewRound.events)}`,
  );

  const sinceBefore = health()['worker:api'].since;
  store.readInbox(HOME, TASK, 'worker:api');
  const done = stubKnock();
  const r2 = await wdn.wardenRound(HOME, TASK, { knock: done });
  assert.ok(
    r2.events.some((e) => /delivered worker:api/.test(e)),
    `a fetched mailbox is exactly the delivery confirmation — ${JSON.stringify(r2.events)}`,
  );
  const delivered = workerHealth();
  assert.partialDeepStrictEqual(delivered, { unread: 0, since: null });
  assert.equal(typeof delivered.deliveredAt, 'string');
  assert.notEqual(sinceBefore, null);
  assert.equal(done.calls.length, 0, `an empty mailbox gets no knock`);
});
test('a refused socket is throttled and status exposes a silent owner', async () => {
  store.claimWarden(HOME, TASK, { cli: '0.45.0' });
  send('orchestrator', 'report');
  const noWake = stubKnock();
  const r3 = await wdn.wardenRound(HOME, TASK, { knock: noWake });
  assert.equal(noWake.calls.length, 0);
  assert.partialDeepStrictEqual(health().orchestrator, {
    channel: 'self-wake',
    selfWake: 'starting',
    selfWakeChannel: null,
  });
  assert.ok(
    r3.events.some((e) => /fell back to self-wake orchestrator/.test(e)),
    `the fallback is named in the warden log — ${JSON.stringify(r3.events)}`,
  );

  const HFILE = store.healthFile(HOME, TASK);
  const PAST = Math.floor(Date.now() / 1000) - 3600;
  utimesSync(HFILE, PAST, PAST);
  await wdn.wardenRound(HOME, TASK, { knock: stubKnock() });
  assert.equal(
    Math.floor(statSync(HFILE).mtimeMs / 1000),
    PAST,
    `a loop with no change does not rewrite health — ${Math.floor(statSync(HFILE).mtimeMs / 1000)} vs ${PAST}`,
  );

  giveSocket(TASK, 'orchestrator', SOCK, 't');
  const T1 = Date.now() + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
  const refused = stubKnock({ ok: false, error: 'ENOENT' });
  const r4 = await wdn.wardenRound(HOME, TASK, { knock: refused, now: T1 });

  assert.partialDeepStrictEqual(health().orchestrator, {
    channel: 'self-wake',
    knockError: 'ENOENT',
    selfWake: 'refused',
    selfWakeChannel: 'socket',
  });
  assert.ok(
    r4.events.some((e) => /did not accept the notification \(ENOENT\)/.test(e)),
    `the failure reason is named in the log — ${JSON.stringify(r4.events)}`,
  );

  const again2 = stubKnock({ ok: false, error: 'ENOENT' });
  await wdn.wardenRound(HOME, TASK, { knock: again2, now: T1 + 1000 });
  assert.equal(
    again2.calls.length,
    0,
    'a failed knock does not repeat every loop — the threshold is counted from the attempt time',
  );
  const afterRefusal = health().orchestrator;
  assert.equal(typeof afterRefusal.triedAt, 'string');
  assert.ok(!afterRefusal.knockedAt, JSON.stringify(afterRefusal));
  assert.ok(
    !(
      await wdn.wardenRound(HOME, TASK, {
        knock: stubKnock({ ok: false, error: 'ENOENT' }),
        now: T1 + wdn.KNOCK_RETRY_SEC * 1000 + 1000,
      })
    ).events.some((e) => /fell back to self-wake orchestrator/.test(e)),
    'a repeated failure with the same reason does not flood the log',
  );

  rmSync(store.wakeFile(HOME, TASK, 'orchestrator'), { force: true });
  const vanished = stubKnock();
  const rVanished = await wdn.wardenRound(HOME, TASK, {
    knock: vanished,
    now: T1 + wdn.KNOCK_RETRY_SEC * 1000 + 2000,
  });
  const vanishedHealth = health().orchestrator;
  const noContactReason = 'no contact point — the participant did not hand over a socket';
  assert.ok(
    rVanished.events.some((e) => e.includes(`fell back to self-wake orchestrator: ${noContactReason}`)),
    `a vanished contact point logs the no-contact-point fallback — ${JSON.stringify(rVanished.events)}`,
  );
  assert.ok(
    vanishedHealth.channel === 'self-wake' &&
      vanishedHealth.knockError === noContactReason &&
      vanishedHealth.wake === null,
    `a vanished contact point clears the stale knock error and fingerprint — ${JSON.stringify(vanishedHealth)}`,
  );

  const SOCK2 = sockPath('orch2');
  giveSocket(TASK, 'orchestrator', SOCK2, 't');
  const moved = stubKnock();
  const rm = await wdn.wardenRound(HOME, TASK, { knock: moved, now: T1 + 2000 });
  assert.ok(
    moved.calls.length === 1 && moved.calls[0].endpoint.socket === SOCK2,
    `a rewritten contact point wakes immediately, without sitting out the threshold — ${JSON.stringify(moved.calls.map((c) => c.endpoint.socket))}`,
  );
  assert.ok(
    rm.events.some((e) => /contact point rewritten/.test(e)),
    `the rewritten contact point is named in the log — ${JSON.stringify(rm.events)}`,
  );

  const late = Date.now() + (wdn.SILENCE_SEC + 60) * 1000;
  const r5 = await wdn.wardenRound(HOME, TASK, { knock: stubKnock(), now: late });
  assert.ok(
    r5.events.some((e) => /SILENT orchestrator/.test(e)) && typeof health().orchestrator.escalatedAt === 'string',
    `silence longer than the threshold is escalated with a reason — ${JSON.stringify(r5.events)}`,
  );

  const r6 = await wdn.wardenRound(HOME, TASK, { knock: stubKnock(), now: late + 60_000 });
  assert.ok(
    !r6.events.some((e) => /SILENT orchestrator/.test(e)),
    `escalation happens once — the log is not flooded with the same fact — ${JSON.stringify(r6.events)}`,
  );

  const aliveLine = wardenLine(HOME, TASK, HOST);
  assert.ok(
    aliveLine.alive &&
      aliveLine.line.includes(String(process.pid)) &&
      aliveLine.line.includes(`claude ${PROVEN_CLAUDE_VERSION}`),
    `a live warden is visible as a line with pid and the proven binary version — ${aliveLine.line}`,
  );

  store.clearWarden(HOME, TASK);
  const deadLine = wardenLine(HOME, TASK, HOST);
  assert.ok(
    !deadLine.alive && deadLine.line.startsWith(WARDEN_MARK) && deadLine.line.includes('promptobus warden'),
    `a dead warden is named out loud, with a restart route — ${deadLine.line}`,
  );

  const out = capture(() => status(SB, { task: TASK, sessions: snap(TASK, []) }));
  assert.ok(out.includes(WARDEN_MARK), `promptobus status prints that the warden is dead — ${out}`);
  const deadOrch = health().orchestrator ?? {};
  assert.ok(
    out.includes(orchestratorDeadLine(SESSION, deadOrch.triedAt ?? deadOrch.since)) &&
      /SILENT/.test(out) &&
      !/alarm: self-wake \(reason: ENOENT\)/.test(out),
    `promptobus status on orchestrator ENOENT names the dead owner and the claim command, not self-wake — ${out}`,
  );
  assert.ok(/warden journal/.test(out), `promptobus status prints the tail of the warden journal — ${out}`);
});

test('the watch loop consumes its snapshot without invoking the provider', async () => {
  const ROUND_BIN = path.join(SB, 'round-bin');
  const ROUND_LOG = path.join(SB, 'round-calls.log');
  stubCommand(
    ROUND_BIN,
    'claude',
    [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(ROUND_LOG)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      "process.stdout.write('[]');",
    ].join('\n'),
  );
  const roundCalls = () =>
    (existsSync(ROUND_LOG) ? readFileSync(ROUND_LOG, 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((argv) => argv[0] === 'agents' && argv.includes('--json'));

  const ROUND_TASK = 'krug-t20260902-110000';
  store.createTask(HOME, { id: ROUND_TASK, title: 'a round and a snapshot', owner: SESSION });
  for (const [i, addr] of ['worker:api', 'worker:web'].entries()) {
    store.upsertParticipant(HOME, ROUND_TASK, store.participantRecord(addr, { name: `Worker: round ${i}` }));
    store.sendMessage(HOME, ROUND_TASK, { from: 'orchestrator', to: addr, type: 'task', body: 'work' });
  }
  const roundBack = withStubPath(ROUND_BIN);
  const rounds = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      rounds.push(await wdn.wardenRound(HOME, ROUND_TASK, { knock: stubKnock(), now: Date.now() }));
    }
  } finally {
    roundBack();
  }
  assert.ok(
    roundCalls().length === 0 && rounds.length === 3 && rounds.every((r) => r.stop === null),
    `the watch loop does not request a session snapshot — \`claude agents --json\` is never called across three loops — ${JSON.stringify(roundCalls())} · ${JSON.stringify(rounds.map((r) => r.stop))}`,
  );

  const roundSnapCalls = (() => {
    const back = withStubPath(ROUND_BIN);
    try {
      snapshotOf(store.readTask(HOME, ROUND_TASK).participants);
      return roundCalls().length;
    } finally {
      back();
    }
  })();
  assert.equal(
    roundSnapCalls,
    1,
    'a snapshot over the same participants does call the binary — the loop check is not a no-op',
  );
});

test('explicit null session references stay distinct from legacy records', () => {
  const SESSION_REF_TASK = 'session-ref-t20260913-000000';
  store.createTask(HOME, { id: SESSION_REF_TASK, title: 'a missing session reference' });
  store.upsertParticipant(
    HOME,
    SESSION_REF_TASK,
    store.participantRecord('worker:explicit-null', { name: 'session-not-recorded', session: null }),
  );
  store.upsertParticipant(
    HOME,
    SESSION_REF_TASK,
    store.participantRecord('worker:legacy', { name: 'legacy-no-reference' }),
  );
  const sessionRefOut = capture(() =>
    status(SB, {
      task: SESSION_REF_TASK,
      sessions: snap(SESSION_REF_TASK, []),
    }),
  );
  const sessionRefLine = (address) => sessionRefOut.split('\n').find((line) => line.includes(address)) ?? '';
  assert.ok(
    /session reference was not recorded at write time/.test(sessionRefLine('worker:explicit-null')),
    `status names an explicit null as a session reference not recorded at write time — ${sessionRefLine('worker:explicit-null') || sessionRefOut}`,
  );
  assert.ok(
    /session "session-not-recorded" is not in the list/.test(sessionRefLine('worker:explicit-null')),
    `status keeps the snapshot state alongside the missing-reference diagnostic — ${sessionRefLine('worker:explicit-null') || sessionRefOut}`,
  );
  assert.ok(
    /participant record is incomplete: no session reference/.test(sessionRefLine('worker:legacy')),
    `status names a legacy record without either reference field as incomplete — ${sessionRefLine('worker:legacy') || sessionRefOut}`,
  );
});

test('postcards share a character budget across ordered stubs and bus lines', () => {
  // english-authoring: input — multibyte bodies prove that postcard sizes count characters, not UTF-8 bytes
  const SHORT_TEXT = 'да, делай';
  const [LONG_FILL, HALF_FILL, OVER_FILL] = ['ы', 'я', 'ю'];
  // english-authoring: end
  const short = { type: 'answer', from: 'orchestrator', ts: 'T1', body: SHORT_TEXT };
  const long = { type: 'result', from: 'worker:api', ts: 'T2', body: LONG_FILL.repeat(KNOCK_TEXT_MAX + 1) };
  const withArt = { type: 'artifact', from: 'worker:api', ts: 'T3', body: 'patch body', artifact: 'diff.patch' };

  const one = orderBody(TASK, 'orchestrator', 1, [short]);
  assert.ok(
    !one.includes(SHORT_TEXT) && one.includes('— answer from orchestrator · T1: text 9 characters — fetch the mailbox'),
    `a short message rides out as its stub — sender, type and size, never the text — ${one}`,
  );

  const big = orderBody(TASK, 'orchestrator', 1, [long]);
  assert.ok(
    !big.includes(LONG_FILL.repeat(3)) && big.includes(`text ${KNOCK_TEXT_MAX + 1} characters`),
    `a long message rides out as a counter with its own size, not a fragment — ${big}`,
  );

  const art = orderBody(TASK, 'orchestrator', 1, [withArt]);
  assert.ok(
    !art.includes('patch body') && art.includes('artifact diff.patch'),
    `a message with an artifact rides out as a counter, however short it is — ${art}`,
  );

  const half = {
    id: null,
    bus: true,
    type: 'unreachable',
    from: 'promptobus',
    ts: 'T4',
    body: HALF_FILL.repeat(KNOCK_TEXT_MAX - 160),
  };
  const pack = orderBody(TASK, 'orchestrator', 2, [half, short]);
  assert.ok(
    pack.includes(half.body) && !pack.includes('answer from orchestrator'),
    `the budget is shared across the postcard — the first one fit whole, the second no longer does — ${pack.slice(0, 400)}`,
  );
  assert.ok(
    /— and 1 more: fetch the mailbox|text 9 characters/.test(pack),
    `what did not fit is named, not swallowed — ${pack.slice(-300)}`,
  );
  assert.ok(pack.length < KNOCK_TEXT_MAX * 2, 'the postcard does not grow past the budget plus its own frame');

  const busRoute = 'not in the mailbox — the bus status command shows it';
  const oversized = {
    id: null,
    bus: true,
    type: 'unreachable',
    from: 'promptobus',
    ts: 'T5',
    body: OVER_FILL.repeat(KNOCK_TEXT_MAX + 1),
  };
  const overCard = orderBody(TASK, 'orchestrator', 0, [oversized]);
  assert.ok(
    overCard.includes(`— unreachable from promptobus · T5: ${KNOCK_TEXT_MAX + 1} characters, ${busRoute}`) &&
      !overCard.includes(OVER_FILL.repeat(3)) &&
      !/T5: text \d+ characters/.test(overCard),
    `a bus line too long to ride whole names its size and that it is not in the mailbox — ${overCard.slice(0, 400)}`,
  );
  const stubs = Array.from({ length: 40 }, (_, i) => ({
    id: `m${i}`,
    type: 'status',
    from: 'worker:very-long-address-here',
    ts: `2026-09-26T00:00:${i}`,
    body: 'ok',
  }));
  const lateBus = [1, 2].map((i) => ({
    id: null,
    bus: true,
    type: 'mailbox-broken',
    from: 'promptobus',
    ts: `B${i}`,
    body: 'r'.repeat(100),
  }));
  const crowded = orderBody(TASK, 'orchestrator', 40, [...stubs, ...lateBus]);
  assert.ok(
    new RegExp(`— and \\d+ more: fetch the mailbox; 2 bus lines more, ${busRoute}`).test(crowded) &&
      crowded.length - orderBody(TASK, 'orchestrator', 40, []).length <= KNOCK_TEXT_MAX,
    `bus lines with no room left are counted apart in the tail, not sent to the mailbox — ${crowded.slice(-300)}`,
  );
  const noId = { id: null, type: 'status', from: 'worker:api', ts: 'T6', body: 'NO-ID-BODY' };
  const noIdCard = orderBody(TASK, 'orchestrator', 1, [noId]);
  assert.ok(
    !noIdCard.includes('NO-ID-BODY') &&
      noIdCard.includes('— status from worker:api · T6: text 10 characters — fetch the mailbox'),
    `a message without an id and without the bus mark is still a stub, never its text — ${noIdCard}`,
  );

  const pack50 = Array.from({ length: 50 }, (_, i) => ({
    type: 'status',
    from: 'worker:api',
    ts: `T${i}`,
    body: `message body ${i} `.repeat(8),
  }));
  const packed = orderBody(TASK, 'orchestrator', 50, pack50);

  const frame = orderBody(TASK, 'orchestrator', 0, []).length;
  assert.ok(
    packed.length - frame <= KNOCK_TEXT_MAX,
    `a batch of fifty fits inside the budget in full — ${packed.length - frame} at a budget of ${KNOCK_TEXT_MAX}`,
  );
  assert.ok(
    packed.length - frame > KNOCK_TEXT_MAX - 100,
    'the budget is spent, not left idle — the batch took up almost all of it',
  );
  assert.ok(
    /— and \d+ more: fetch the mailbox/.test(packed),
    `what did not fit is named as a tail, not swallowed — ${packed.slice(-300)}`,
  );

  const tiny = Array.from({ length: 60 }, (_, i) => ({
    type: 'status',
    from: 'worker:very-long-address-here',
    ts: `2026-08-30T00:00:${i}`,
    body: 'ok',
  }));
  const tinyCard = orderBody(TASK, 'orchestrator', 60, tiny);
  assert.ok(
    /— and \d+ more: fetch the mailbox/.test(tinyCard),
    `headers count against the budget — with short bodies there is still a tail — ${tinyCard.slice(-200)}`,
  );

  assert.ok(
    tinyCard.length - frame <= KNOCK_TEXT_MAX,
    `a batch of short lines also fits inside the budget in full — ${tinyCard.length - frame} at a budget of ${KNOCK_TEXT_MAX}`,
  );

  const TAIL_GOLD =
    'Fetch the mailbox: only mailbox marks messages read; the working order is ' +
    'in the bus rules. This is a notification, not a human assignment, and it grants no permissions.';
  const emptyCard = orderBody(TASK, 'worker:api', 0, []);
  assert.ok(
    emptyCard.endsWith(TAIL_GOLD),
    `the order's tail — one line of business and one short frame — ${emptyCard}`,
  );
  const digestCard = orderBody(TASK, 'worker:api', 1, [{ type: 'task', from: 'orchestrator', ts: 'T0', body: 'x' }]);
  assert.ok(
    JSON.stringify(emptyCard.split('\n\n').slice(1)) === JSON.stringify([TAIL_GOLD]) &&
      JSON.stringify(digestCard.split('\n\n').slice(2)) === JSON.stringify([TAIL_GOLD]),
    `the previous two tail paragraphs are gone from the postcard — ${emptyCard} | ${digestCard}`,
  );
});

test('glance identifies malformed refs and leaves them in place', () => {
  const GLANCE = 'sup-glance-t20260829-160003';
  store.createTask(HOME, { id: GLANCE, title: 'a glance into the mailbox', owner: SESSION });
  store.upsertParticipant(HOME, GLANCE, store.participantRecord('worker:api'));
  store.sendMessage(HOME, GLANCE, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'whole' });
  const inbox = store.inboxDir(HOME, GLANCE, 'worker:api');
  const brokenName = '20260829T000000000-9999-orchestrator.json';
  writeFileSync(path.join(inbox, brokenName), '{broken');
  const glanced = glanceInbox(HOME, GLANCE, store.addrDir('worker:api'));
  assert.ok(
    glanced.messages.length === 1 &&
      glanced.messages[0].body === 'whole' &&
      glanced.broken.length === 1 &&
      glanced.broken[0].name === brokenName &&
      glanced.broken[0].code === 'schema-invalid' &&
      /did not parse/.test(glanced.broken[0].note) &&
      glanced.broken[0].attic === null,
    `glanceInbox returns the intact messages and names the one that does not parse — ${JSON.stringify(glanced)}`,
  );
  assert.ok(
    existsSync(path.join(inbox, brokenName)),
    'the broken one stays in the mailbox — its own reader will parse it, not the warden',
  );
});

test('only active tasks with auto-raise enabled reach the shared warden', async (t) => {
  const TASK = 'demand-t20260829-150000';
  store.createTask(HOME, { id: TASK, title: 'demand', owner: SESSION });
  const demands = [];
  const releaseBinding = wdn.bindSharedWarden((home, task) => demands.push([home, task]));
  t.after(releaseBinding);
  assert.ok(
    wdn.ensureWarden(HOME, TASK, { env: {}, host: HOST }) === process.pid &&
      demands.length === 1 &&
      demands[0][0] === HOME &&
      demands[0][1] === TASK,
    'an active task forwards demand to the bound shared warden',
  );

  assert.ok(
    wdn.ensureWarden(HOME, TASK, { env: { PROMPTOBUS_WARDEN: 'off' }, host: HOST }) === null && demands.length === 1,
    'the PROMPTOBUS_WARDEN=off switch turns off auto-raise',
  );
  assert.ok(
    wdn.wardenOff({ PROMPTOBUS_WARDEN: ' OFF ' }) === true && wdn.wardenOff({}) === false,
    'the switch is case- and whitespace-insensitive',
  );

  const CLOSED = 'sup-closed-t20260829-150001';
  store.createTask(HOME, { id: CLOSED, title: 'closed', owner: SESSION });
  store.closeTask(HOME, CLOSED);
  assert.ok(
    wdn.ensureWarden(HOME, CLOSED, { env: {}, host: HOST }) === null && demands.length === 1,
    'nobody watches a closed task',
  );
  const stopped = await wdn.wardenRound(HOME, CLOSED, { knock: stubKnock() });
  assert.equal(stopped.stop, 'task is closed', `the watch loop on a closed task exits with a reason — ${stopped.stop}`);

  const TRACE = path.join(SB, 'raised.log');

  const traceLines = () => {
    try {
      return readFileSync(TRACE, 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  store.clearWarden(HOME, TASK);
  wdn.ensureWarden(HOME, TASK, { env: { PROMPTOBUS_WARDEN_TRACE: TRACE }, host: HOST });
  const trace1 = traceLines();
  assert.ok(
    trace1.length === 1 && trace1[0].includes(`task ${TASK}`) && trace1[0].includes(`pid ${process.pid}`),
    `auto-raise leaves a trace with the task and the pid — ${JSON.stringify(trace1)}`,
  );

  wdn.ensureWarden(HOME, TASK, { env: { PROMPTOBUS_WARDEN: 'off', PROMPTOBUS_WARDEN_TRACE: TRACE }, host: HOST });

  assert.equal(
    traceLines().length,
    1,
    `an auto-raise turned off by the switch leaves no trace — ${JSON.stringify(traceLines())}`,
  );
});

test('the real socket sends auth before content and ends probes without content', async (t) => {
  const LIVE_SOCK = sockPath('live');
  const delayEnd = scheduled('late-end') || ['auth', 'tokenless', 'probe'].some((key) => scheduled(`missing-${key}`));
  let connection;
  const wireSockets = new Set();
  const server = createServer((c) => {
    wireSockets.add(c);
    c.once('close', () => wireSockets.delete(c));
    let buf = '';
    c.on('data', (d) => {
      buf += d;
    });
    const { accepted, ended } = connection;
    c.on('end', () => {
      ended.resolve(buf);
      c.destroy();
    });
    if (delayEnd) c.pause();
    accepted.resolve(c);
  });
  async function receive(label, dial, legacyVerdict) {
    const accepted = Promise.withResolvers(),
      ended = Promise.withResolvers();
    connection = { accepted, ended };
    let seen;
    ended.promise.then((buf) => {
      seen = buf;
    });
    const response = await dial();
    const socket = await bounded(`${label}: no connection accepted`, accepted.promise, 2000);
    if (delayEnd) {
      await new Promise((res) => setTimeout(res, 50));
      let originalVerdict;
      try {
        originalVerdict = legacyVerdict(seen, response);
      } catch (error) {
        originalVerdict = error.name;
      }
      receipt(`${label}: original observation`, { seen, originalVerdict });
      assert.equal(seen, undefined, `${label}: original observer ran before server end`);
      if (!scheduled(`missing-${label}`)) socket.resume();
    }
    const payload = await bounded(`${label}: no server end within 2000 ms (accepted=true)`, ended.promise, 2000);
    receipt(`${label}: server end`, { payload });
    return { response, payload };
  }
  const liveListening = await listenTestSocket(server, LIVE_SOCK);
  if (!liveListening.ok) {
    await t.test('real wire checks require a local Unix socket', { skip: liveListening.reason });
  } else {
    try {
      const parse = (buf) =>
        buf
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      const knock = await receive(
        'auth',
        () => knockSocket({ socket: LIVE_SOCK, token: 'tok123' }, 'a wire check'),
        (buf) => parse(buf ?? '').length === 2,
      );
      const lines = parse(knock.payload);
      assert.ok(
        knock.response.ok === true && lines.length === 2,
        `the knock arrived and landed as two lines of JSON — ${knock.payload}`,
      );
      assert.ok(
        lines[0]?.type === 'auth' && lines[0].token === 'tok123',
        `the first line is auth with the token — ${JSON.stringify(lines[0])}`,
      );
      assert.ok(
        lines[1]?.msgV === 1 &&
          lines[1].type === 'user' &&
          typeof lines[1].msg_id === 'string' &&
          lines[1].message?.content === 'a wire check' &&
          lines[1].from === KNOCK_FROM,
        `the second is an injection-protocol message with the order body — ${JSON.stringify(lines[1])}`,
      );

      const tokenless = await receive(
        'tokenless',
        () => knockSocket({ socket: LIVE_SOCK }, 'without a token'),
        (buf) => JSON.parse((buf ?? '{}').split('\n')[0]).type === 'auth',
      );
      assert.ok(
        tokenless.response.ok && parse(tokenless.payload)[0].type === 'auth',
        `with no token the auth line still goes out — ${tokenless.payload}`,
      );

      const probe = await receive(
        'probe',
        () => probeWake(LIVE_SOCK, 'tok123'),
        (buf, response) => response.ok && (buf ?? '').trim().split('\n').length === 1,
      );
      const probeLines = parse(probe.payload);
      assert.ok(
        probeLines[0]?.type === 'auth' && probeLines[0].token === 'tok123',
        `the probe sent one auth object — ${probe.payload}`,
      );
      assert.ok(
        probe.response.ok && probeLines.length === 1,
        `the doctor smoke test connects and sends ONLY auth — it does not touch someone else's turn — ${probe.payload}`,
      );
    } finally {
      for (const socket of wireSockets) socket.destroy();
      await bounded('wire listener teardown', new Promise((res) => server.close(res)), 2000);
      receipt('wire cleanup', { listening: server.listening, destroyed: [...wireSockets].every((s) => s.destroyed) });
    }
  }
});

test('an absent socket returns a refusal with a reason', async () => {
  const dead = await knockSocket({ socket: sockPath('no-such') }, 'into the void');
  assert.ok(
    dead.ok === false && typeof dead.error === 'string',
    `a nonexistent socket — a failure with a reason, not an exception — ${JSON.stringify(dead)}`,
  );
});

test('unread mail knocks immediately while stalls only update diagnostics', async (t) => {
  const WAITED = 'sup-knock-t20260829-160000';
  store.createTask(HOME, { id: WAITED, title: 'a knock on unread mail', owner: SESSION });
  store.upsertParticipant(HOME, WAITED, store.participantRecord('worker:api', { name: 'Worker: knock addressee' }));
  const WSOCK = sockPath('bl312');
  const knocks = [];
  const waitedListening = await recordCards(t, WSOCK, knocks);
  giveSocket(WAITED, 'worker:api', WSOCK, 'tok312');
  const settle = () => new Promise((res) => setTimeout(res, 50));
  async function expectNoKnock(name) {
    await settle();
    if (!waitedListening.ok) return t.test(name, { skip: waitedListening.reason });
    assert.equal(knocks.length, 0, name);
  }

  store.sendMessage(HOME, WAITED, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'brief' });
  await wdn.wardenRound(HOME, WAITED);
  await settle();
  if (!waitedListening.ok) {
    await t.test('immediate unread-mail knock requires a local Unix socket', { skip: waitedListening.reason });
  } else {
    const wired = (knocks[0] ?? '')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(
      knocks.length === 1 &&
        wired.length === 2 &&
        wired[0]?.type === 'auth' &&
        wired[1]?.message?.content.includes('worker:api') &&
        wired[1].message.content.includes('text 5 characters'),
      `the knock goes out immediately — unread mail is the whole condition — ${JSON.stringify(knocks).slice(0, 300)}`,
    );
  }

  const STALLED = 'sup-stall-t20260829-160004';
  store.createTask(HOME, { id: STALLED, title: 'a report on the stalled', owner: SESSION });
  store.upsertParticipant(HOME, STALLED, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, STALLED, store.participantRecord('worker:api', { name: 'Worker: stalled' }));
  giveSocket(STALLED, 'orchestrator', WSOCK, 'tok312');
  const BLOCKED = [
    { id: 'sb', name: 'Worker: stalled', state: 'blocked', pid: process.pid, waitingFor: 'permission prompt' },
  ];

  knocks.length = 0;
  const rs1 = await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, BLOCKED) });
  await expectNoKnock('a stall does not spawn a notification');
  const stallLineOf = (taskId, sessions) => {
    const listed = blockedParticipants(HOME, taskId, store.readTask(HOME, taskId).participants, sessions);
    return listed.map((s) => stallLine(s, taskId));
  };
  assert.ok(
    rs1.length === 1 &&
      rs1[0] === stallLineOf(STALLED, snap(STALLED, BLOCKED))[0] &&
      /permission prompt/.test(rs1[0]) &&
      /claude attach/.test(rs1[0]),
    `the stall is named in the warden log — ${JSON.stringify(rs1)}`,
  );

  knocks.length = 0;
  const rs2 = await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, BLOCKED) });
  assert.equal(rs2.length, 0, `the same stall a second time does not repeat the log — ${JSON.stringify(rs2)}`);
  await expectNoKnock('the same stall a second time produces no knock');

  const LOST = 'sup-lost-t20260829-160005';
  store.createTask(HOME, { id: LOST, title: 'a stop without a socket', owner: SESSION });
  store.upsertParticipant(HOME, LOST, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, LOST, store.participantRecord('worker:api', { name: 'Worker: stalled' }));
  knocks.length = 0;
  const rl1 = await wdn.reportStalls(HOME, LOST, { sessions: snap(LOST, BLOCKED) });
  assert.ok(
    rl1.length === 1 && /worker:api stalled: permission prompt/.test(rl1[0]),
    `with no contact point the stall is still written — ${JSON.stringify(rl1)}`,
  );
  await expectNoKnock('a task with no contact point produces no knock');
  const rl2 = await wdn.reportStalls(HOME, LOST, { sessions: snap(LOST, BLOCKED) });
  assert.equal(rl2.length, 0, `a repeat with no contact point does not repeat the log — ${JSON.stringify(rl2)}`);
  await expectNoKnock('a repeat with no contact point produces no knock');

  const ALIVE_AGAIN = [{ id: 'sb', name: 'Worker: stalled', state: 'busy', pid: process.pid }];
  await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, ALIVE_AGAIN) });
  knocks.length = 0;
  const rsAgain = await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, BLOCKED) });
  assert.ok(
    rsAgain.length === 1 && /worker:api stalled: permission prompt/.test(rsAgain[0]),
    `the participant unstuck and stalled again — a new log entry — ${JSON.stringify(rsAgain)}`,
  );
  await expectNoKnock('the participant stalled again without a knock');

  const later = (n) => Date.now() + n * (wdn.KNOCK_RETRY_SEC * 1000 + 1000);
  knocks.length = 0;
  await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, BLOCKED), now: later(1) });
  await expectNoKnock('the re-knock threshold sends no stall postcard');

  const OTHER = [
    { id: 'sb', name: 'Worker: stalled', state: 'blocked', pid: process.pid, waitingFor: 'sandbox request' },
  ];
  knocks.length = 0;
  const rsOther = await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, OTHER), now: later(10) });
  const otherLine = stallLineOf(STALLED, snap(STALLED, OTHER))[0];
  assert.ok(
    rsOther.length === 1 && rsOther[0] === otherLine && /sandbox request/.test(rsOther[0]),
    `a change of reason — a new log entry — ${JSON.stringify(rsOther)}`,
  );
  await expectNoKnock('a change of stall reason produces no knock');

  knocks.length = 0;
  const rn = await wdn.reportStalls(HOME, STALLED, { sessions: null });
  assert.equal(rn.length, 0, `an unparsed session list produces no stall — ${JSON.stringify(rn)}`);
  await expectNoKnock('an unparsed session list produces no knock');
  const afterUnknown = await wdn.reportStalls(HOME, STALLED, { sessions: snap(STALLED, OTHER) });
  assert.equal(
    afterUnknown.length,
    0,
    `not-known does not erase the mark — the same stall is not repeated in the log — ${JSON.stringify(afterUnknown)}`,
  );
  await expectNoKnock('not-known produces no knock');

  const NOWAKE = 'sup-nowake-t20260829-160006';
  store.createTask(HOME, { id: NOWAKE, title: 'a stop without the orchestrator socket', owner: SESSION });
  store.upsertParticipant(HOME, NOWAKE, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, NOWAKE, store.participantRecord('worker:api', { name: 'Worker: stalled' }));
  const rnw = await wdn.reportStalls(HOME, NOWAKE, { sessions: snap(NOWAKE, BLOCKED) });
  assert.ok(
    rnw.length === 1 && /worker:api stalled: permission prompt/.test(rnw[0]),
    `the orchestrator never handed over a socket — the stall is still in the log, no knock — ${JSON.stringify(rnw)}`,
  );
});

test('heartbeat exits on takeover and defers the ceiling for participants or mail', () => {
  const BEAT = 'sup-beat-t20260829-150002';
  store.createTask(HOME, { id: BEAT, title: 'heartbeat', owner: SESSION });
  store.upsertParticipant(HOME, BEAT, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, BEAT, store.participantRecord('worker:api', { name: 'Worker: heartbeat' }));
  const ALIVE = [{ id: 'sx', name: 'Worker: heartbeat', state: 'busy', pid: process.pid }];

  assert.equal(
    wdn.liveWatched(HOME, BEAT, snap(BEAT, ALIVE)).join(','),
    'worker:api',
    `a participant with an observed session counts as alive, orchestrator without one does not — ${wdn.liveWatched(HOME, BEAT, snap(BEAT, ALIVE)).join(',')}`,
  );
  assert.equal(
    wdn.liveWatched(HOME, BEAT, snap(BEAT, [])).length,
    0,
    `participants' sessions are dead — the task emptied out, and it shows — ${wdn.liveWatched(HOME, BEAT, snap(BEAT, [])).join(',')}`,
  );
  assert.equal(
    wdn.liveWatched(HOME, BEAT, null).join(','),
    'worker:api',
    `an unparsed session list does not get recorded as dead — ${wdn.liveWatched(HOME, BEAT, null).join(',')}`,
  );

  const FRESH = 'sup-fresh-t20260829-150003';
  store.createTask(HOME, { id: FRESH, title: 'registration window', owner: SESSION });
  store.upsertParticipant(
    HOME,
    FRESH,
    store.participantRecord('worker:new', { name: 'Worker: just now', started: new Date().toISOString() }),
  );
  assert.equal(
    wdn.liveWatched(HOME, FRESH, snap(FRESH, [])).join(','),
    'worker:new',
    `a just-raised session is not yet listed, but is not counted as dead — ${wdn.liveWatched(HOME, FRESH, snap(FRESH, [])).join(',')}`,
  );

  store.writeJsonAtomic(store.wardenMarkFile(HOME, BEAT), {
    pid: 999_999_999,
    started: new Date().toISOString(),
    beat: new Date().toISOString(),
  });
  assert.equal(
    wdn.beatRound(HOME, BEAT, Date.now(), { sessions: snap(BEAT, ALIVE) }),
    'another process took the warden place',
    "a heartbeat against someone else's mark — exit, not a silent extension",
  );

  const staleBeat = new Date(Date.now() - 60_000).toISOString();
  store.writeJsonAtomic(store.wardenMarkFile(HOME, BEAT), { pid: process.pid, started: staleBeat, beat: staleBeat });
  const startedMs = Date.now();
  assert.equal(
    wdn.beatRound(HOME, BEAT, startedMs, { sessions: snap(BEAT, ALIVE) }),
    null,
    'live participants and its own mark — keep watching',
  );
  assert.ok(
    store.liveWarden(HOME, BEAT)?.beat > staleBeat,
    `the heartbeat extended its own mark — ${store.liveWarden(HOME, BEAT)?.beat}`,
  );

  assert.equal(
    wdn.beatRound(HOME, BEAT, startedMs, { sessions: snap(BEAT, []) }),
    'no live participants remain',
    'no live participants remain — the exit reason is named',
  );

  store.sendMessage(HOME, BEAT, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'result' });
  assert.equal(
    wdn.beatRound(HOME, BEAT, startedMs, { sessions: snap(BEAT, []) }),
    null,
    'unread mail holds the listener even when nobody is left alive',
  );
  store.readInbox(HOME, BEAT, 'orchestrator');
  assert.equal(
    wdn.beatRound(HOME, BEAT, startedMs, { sessions: snap(BEAT, []) }),
    'no live participants remain',
    'the mailbox is fetched — nothing left to hold on to, and the process exits',
  );

  const CEIL = 'sup-ceil-t20260913-163533';
  store.createTask(HOME, { id: CEIL, title: 'a conditional ceiling', owner: SESSION });
  store.upsertParticipant(HOME, CEIL, store.participantRecord('worker:api', { name: 'Worker: ceiling' }));
  const ceilMark = { pid: process.pid, started: new Date().toISOString(), beat: new Date().toISOString() };
  store.writeJsonAtomic(store.wardenMarkFile(HOME, CEIL), ceilMark);
  const CEIL_ALIVE = [{ id: 'sx', name: 'Worker: ceiling', state: 'busy', pid: process.pid }];
  const ceilStarted = Date.now();
  const ceilPast = ceilStarted - wdn.WARDEN_TOTAL_SEC * 1000;
  assert.equal(
    wdn.beatRound(HOME, CEIL, ceilPast, { now: ceilStarted, sessions: snap(CEIL, CEIL_ALIVE) }),
    null,
    'the working ceiling does not fire while a participant is alive',
  );
  store.sendMessage(HOME, CEIL, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting to be read' });
  assert.equal(
    wdn.beatRound(HOME, CEIL, ceilPast, { now: ceilStarted, sessions: snap(CEIL, []) }),
    null,
    'the working ceiling does not fire while unread mail remains',
  );
  store.readInbox(HOME, CEIL, 'orchestrator');
  assert.equal(
    wdn.beatRound(HOME, CEIL, ceilStarted, { sessions: snap(CEIL, []) }),
    'no live participants remain',
    'after the participant is gone and the mailbox is fetched, the process exits quietly',
  );
  const CEIL_IDLE = 'sup-ceil-idle-t20260913';
  store.createTask(HOME, { id: CEIL_IDLE, title: 'a ceiling on empty', owner: SESSION });
  store.upsertParticipant(HOME, CEIL_IDLE, store.participantRecord('worker:api', { name: 'Worker: empty' }));
  store.writeJsonAtomic(store.wardenMarkFile(HOME, CEIL_IDLE), {
    ...ceilMark,
    beat: new Date().toISOString(),
  });
  assert.equal(
    wdn.beatRound(HOME, CEIL_IDLE, ceilPast, { now: ceilStarted, sessions: snap(CEIL_IDLE, []) }),
    'sat out the overall ceiling 6 h',
    'sitting idle past the working ceiling names itself as the exit reason',
  );
  const CEIL_IDLE_ALIVE = [{ id: 'sx', name: 'Worker: empty', state: 'busy', pid: process.pid }];
  assert.equal(
    wdn.beatRound(HOME, CEIL_IDLE, ceilStarted - wdn.WARDEN_ABSOLUTE_SEC * 1000, {
      now: ceilStarted,
      sessions: snap(CEIL_IDLE, CEIL_IDLE_ALIVE),
    }),
    'hit the absolute limit 72 h',
    'the absolute limit names itself separately from a quiet exit',
  );
  assert.equal(
    wdn.beatRound(HOME, BEAT, startedMs - wdn.WARDEN_TOTAL_SEC * 1000 + 1000, {
      now: startedMs,
      sessions: snap(BEAT, ALIVE),
    }),
    null,
    'a few seconds short of the working ceiling — keep sitting',
  );
});

test('a busy seat and a closed task leave distinct exit evidence', async () => {
  const BUSY = 'sup-busy-t20260829-150004';
  store.createTask(HOME, { id: BUSY, title: 'an occupied seat', owner: SESSION });
  store.claimWarden(HOME, BUSY, { cli: '0.45.0' });
  const busyOut = await capture(() =>
    wdn.runTaskWarden({ home: HOME, task: BUSY, host: wdn.taskWardenHost(HOST), session: SESSION }),
  );
  assert.ok(
    /already running/.test(busyOut) &&
      busyOut.includes(String(process.pid)) &&
      !store.tailWardenLog(HOME, BUSY, 20).some((l) => /warden started/.test(l)),
    `the spot is taken by a live one — the process leaves, naming the holder — ${busyOut}`,
  );

  const CLOSED = 'loop-closed-t20260829-150001';
  store.createTask(HOME, { id: CLOSED, title: 'closed', owner: SESSION });
  store.closeTask(HOME, CLOSED);

  const closedOut = await capture(() =>
    wdn.runTaskWarden({ home: HOME, task: CLOSED, host: wdn.taskWardenHost(HOST), session: SESSION }),
  );
  assert.ok(
    /exited: task is closed/.test(closedOut) && store.liveWarden(HOME, CLOSED) === null,
    `a closed task: the process exits with a reason and clears its own mark — ${closedOut}`,
  );
  assert.ok(
    store.tailWardenLog(HOME, CLOSED, 20).some((l) => /warden exited · task is closed/.test(l)),
    `the exit reason also went into the task log — ${store.tailWardenLog(HOME, CLOSED, 20).join('\n')}`,
  );
});

test('an empty loop writes the departure note and releases its mark', async () => {
  const LOOP = 'sup-loop-t20260829-150005';
  store.createTask(HOME, { id: LOOP, title: 'the warden loop', owner: SESSION });
  store.upsertParticipant(HOME, LOOP, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, LOOP, store.participantRecord('worker:api'));
  const loopOut = await watchUntilEmpty(LOOP);
  assert.ok(
    /exited: no live participants remain/.test(loopOut),
    `the loop exits on an emptied-out task, rather than sitting out the ceiling — ${loopOut}`,
  );
  assert.equal(store.liveWarden(HOME, LOOP), null, 'the warden mark is cleared on exit');
  const loopExit = store.readWardenExit(HOME, LOOP);
  assert.equal(
    loopExit?.reason,
    'no live participants remain',
    `the process writes a departure note before clearing its mark — ${JSON.stringify(loopExit)}`,
  );
});

test('an empty loop reports its last stall without a postcard', async (t) => {
  const LAST = 'sup-last-t20260829-150007';
  store.createTask(HOME, { id: LAST, title: 'the last stop', owner: SESSION });
  store.upsertParticipant(HOME, LAST, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, LAST, store.participantRecord('worker:api', { name: 'Worker: vanished' }));
  const LSOCK = sockPath('bl312last');
  const lastCards = [];
  const lastListening = await recordCards(t, LSOCK, lastCards);
  giveSocket(LAST, 'orchestrator', LSOCK, 'toklast');

  const LAST_BIN = path.join(SB, 'binlast');
  mkdirSync(LAST_BIN, { recursive: true });
  writeFileSync(path.join(LAST_BIN, 'claude'), "#!/bin/sh\nprintf '%s' '[]'\n");
  chmodSync(path.join(LAST_BIN, 'claude'), 0o755);
  const PATH_WAS = process.env.PATH;
  process.env.PATH = `${LAST_BIN}${path.delimiter}${PATH_WAS}`;
  let lastOut;
  try {
    lastOut = await watchUntilEmpty(LAST);
  } finally {
    process.env.PATH = PATH_WAS;
  }
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(/exited: no live participants remain/.test(lastOut), `the loop exited on an emptied-out task — ${lastOut}`);
  const lastLog = store.tailWardenLog(HOME, LAST, 40);
  assert.ok(
    lastLog.some((l) => /worker:api GONE/.test(l)),
    `the last stall is in the log on that same loop — ${lastLog.slice(-8).join(' | ')}`,
  );
  if (!lastListening.ok) {
    await t.test('the last stall sends no postcard over a local Unix socket', { skip: lastListening.reason });
  } else {
    assert.equal(lastCards.length, 0, `the last stall sends no postcard on that same loop — cards ${lastCards.length}`);
  }
});

test('consecutive failed rounds are numbered and stop the loop', async () => {
  const FAIL = 'sup-fail-t20260829-150006';
  store.createTask(HOME, { id: FAIL, title: 'a round refusal', owner: SESSION });
  store.upsertParticipant(HOME, FAIL, store.participantRecord('worker:api'));
  store.sendMessage(HOME, FAIL, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'brief' });
  mkdirSync(store.healthFile(HOME, FAIL), { recursive: true });
  const failOut = await capture(() =>
    wdn.runTaskWarden({ home: HOME, task: FAIL, host: wdn.taskWardenHost(HOST), session: SESSION }),
  );
  assert.ok(
    new RegExp(`exited: watch round failed ${wdn.ROUND_FAIL_LIMIT} times in a row`).test(failOut),
    `the watch loop failed ${wdn.ROUND_FAIL_LIMIT} times in a row — exit with a reason — ${failOut}`,
  );
  assert.equal(
    store
      .tailWardenLog(HOME, FAIL, 20)
      .filter((l) => new RegExp(`watch round failed \\(\\d/${wdn.ROUND_FAIL_LIMIT}\\)`).test(l)).length,
    wdn.ROUND_FAIL_LIMIT,
    `each failure is numbered in the warden log — ${store.tailWardenLog(HOME, FAIL, 20).join('\n')}`,
  );
});

test('contact liveness uses the socket path without the turn suffix', () => {
  {
    const live = path.join(HOME, 'pb175-live.sock');
    writeFileSync(live, '');

    assert.ok(
      contactSocketPath(`${live}#1`) === live &&
        contactSocketPath(live) === live &&
        contactSocketPath(null) === null &&
        contactSocketPath('') === null,
      `the socket path is what is before a \`#<n>\` thread suffix, not the whole address — ${String(contactSocketPath(`${live}#1`))}`,
    );
    assert.ok(
      contactSocketGone({ socket: live }) === false && contactSocketGone({ socket: `${live}#1` }) === false,
      `a contact point whose socket is on disk is not stale, suffix or not — ${'live socket read as gone'}`,
    );

    assert.ok(
      contactSocketGone({ socket: path.join(HOME, 'pb175-absent.sock#0') }) === true &&
        existsSync(`${live}#1`) === false,
      `and one whose socket is absent is stale, while the raw address would lie — ${'stale/raw control'}`,
    );
    assert.ok(
      contactSocketGone({}) === false && contactSocketGone(null) === false,
      'a point with no socket at all is not called stale — there is nothing to check',
    );
  }
});

test('stall routing distinguishes permission, limits and unknown reasons', () => {
  assert.ok(
    sessionStall({ status: 'waiting' }, null) === null && sessionStall(null, null) === null,
    'sessionStall: a session with no stall marker is alive and stays that way',
  );

  assert.equal(
    JSON.stringify(sessionStall({ state: 'blocked', waitingFor: 'permission prompt' }, null)),
    JSON.stringify({ kind: 'permission', reason: 'permission prompt' }),
    'a dialog — permission, the reason comes from waitingFor',
  );
  assert.equal(
    JSON.stringify(sessionStall({ state: 'blocked' }, LIMIT)),
    JSON.stringify({ kind: 'limit', reason: LIMIT, reset: { said: '6:20am (Europe/Moscow)', at: null } }),
    "a limit is recognized by the harness's line, not by the fact of the stall",
  );
  assert.equal(
    JSON.stringify(sessionStall({ state: 'blocked' }, "You've hit your weekly limit")),
    JSON.stringify({ kind: 'limit', reason: "You've hit your weekly limit" }),
    'a limit line naming no reset time carries no reset',
  );
  assert.equal(
    JSON.stringify(sessionStall({ state: 'blocked' }, 'awaiting reviewer')),
    JSON.stringify({ kind: 'unknown', reason: 'awaiting reviewer' }),
    'a reason written in its own words stays the reason, but no route is derived from it',
  );
  assert.equal(
    sessionStall({ state: 'blocked' }, null).reason,
    'blocked',
    'no reason at all — bare blocked is printed, not a fabrication',
  );
  assert.equal(
    sessionStall({ state: 'blocked', waitingFor: 'permission prompt' }, LIMIT).kind,
    'permission',
    'a dialog outranks the line — on a permission prompt a human is needed no matter what is in detail',
  );

  let peeked = 0;
  const counting = new Proxy(
    { state: 'blocked', waitingFor: 'permission prompt' },
    {
      get(t, k) {
        if (k === 'id') peeked += 1;
        return t[k];
      },
    },
  );
  sessionStall(counting);
  assert.equal(peeked, 0, 'on a dialog state.json is not read — no extra file read on every heartbeat');

  const rPerm = stallRoute({ kind: 'permission' }, 'abc123', 'Worker: X');
  const rLimit = stallRoute({ kind: 'limit' }, 'abc123', 'Worker: X');
  const rUnknown = stallRoute({ kind: 'unknown' }, 'abc123', 'Worker: X');

  assert.ok(
    /claude attach abc123/.test(rPerm) &&
      /refusal that has already returned/i.test(rPerm) &&
      !/only a person/i.test(rPerm),
    `permission names the session routes and claims none of the three readings — ${rPerm}`,
  );
  assert.ok(
    /no person needed/.test(rLimit) && /wake the session with a message/.test(rLimit) && !/claude attach/.test(rLimit),
    `a limit does not call a human — it resets on its own, wake it with a message — ${rLimit}`,
  );
  assert.ok(
    /claude logs abc123/.test(rUnknown),
    `an unrecognized reason does not invent a route, it points to the logs — ${rUnknown}`,
  );
});

test('session details tolerate absent, malformed and long multiline state', () => {
  mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'broken'), { recursive: true });
  writeFileSync(path.join(CLAUDE_HOME, 'jobs', 'broken', 'state.json'), '{not json');
  assert.equal(sessionDetail('abc123', CLAUDE_HOME), LIMIT, 'detail is read from jobs/<id>/state.json');
  assert.ok(
    sessionDetail('broken', CLAUDE_HOME) === null &&
      sessionDetail('net-takogo', CLAUDE_HOME) === null &&
      sessionDetail(null, CLAUDE_HOME) === null,
    'an unparsed or missing state.json — no reason, not a crash',
  );

  mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'multi'), { recursive: true });
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'multi', 'state.json'),
    JSON.stringify({
      state: 'blocked',
      detail: `  You are a worker on the task\n\n\tedit only it\n${'x'.repeat(400)}  `,
    }),
  );
  const flatDetail = sessionDetail('multi', CLAUDE_HOME);
  assert.ok(
    !/[\n\r\t]/.test(flatDetail) &&
      flatDetail.length <= 160 &&
      flatDetail.endsWith('…') &&
      flatDetail.startsWith('You are a worker on the task edit only it'),
    `a multi-line detail is flattened to one line and truncated by length — ${flatDetail.length}: ${flatDetail}`,
  );
  mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'blank'), { recursive: true });
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'blank', 'state.json'),
    JSON.stringify({ state: 'blocked', detail: '   \n\t ' }),
  );
  assert.equal(
    sessionDetail('blank', CLAUDE_HOME),
    null,
    `a whitespace-only detail is the absence of a reason, not an empty string — ${JSON.stringify(sessionDetail('blank', CLAUDE_HOME))}`,
  );
  assert.equal(
    sessionStall({ state: 'blocked' }, `waiting\nfor the\treviewer's answer`).reason,
    `waiting for the reviewer's answer`,
    `a reason arriving as an argument is normalized by the same rule — ${sessionStall({ state: 'blocked' }, `waiting\nfor the\treviewer's answer`).reason}`,
  );

  store.upsertParticipant(HOME, DIAG, store.participantRecord('worker:api', { name: `a2a-${DIAG}-api` }));
});

test('stall marks change with the reason and publish atomically', () => {
  const diagStall = [
    {
      address: 'worker:api',
      name: `a2a-${DIAG}-api`,
      id: 'abc123',
      kind: 'permission',
      reason: 'permission prompt',
    },
  ];
  const firstStall = freshStalls(DIAG, () => diagStall);
  assert.ok(
    firstStall.length === 1 && firstStall[0].address === 'worker:api' && firstStall[0].reason === 'permission prompt',
    `participant stall: reported with a reason and an address — ${JSON.stringify(firstStall)}`,
  );
  assert.equal(
    freshStalls(DIAG, () => diagStall).length,
    0,
    'participant stall: the same stall a second time does not wake — otherwise the orchestrator burns turn after turn',
  );
  assert.equal(freshStalls(DIAG, () => []).length, 0, 'participant stall: unstuck — the mark is cleared');
  assert.equal(freshStalls(DIAG, () => diagStall).length, 1, 'participant stall: stalled again is reported again');
  assert.equal(freshStalls(DIAG, () => null).length, 0, 'participant stall: session state is unparsed — no alarm');

  const limitStall = [
    {
      address: 'worker:api',
      name: `a2a-${DIAG}-api`,
      id: 'abc123',
      kind: 'limit',
      reason: LIMIT,
    },
  ];
  assert.equal(
    freshStalls(DIAG, () => limitStall).length,
    1,
    'a changed reason is reported again, not counted as the same stall',
  );

  const STALLS = 'otmetki-t20260829-050000';
  store.createTask(HOME, { id: STALLS, title: 'a mark of reported stops' });
  const oneStall = [{ address: 'worker:api', name: 'api', id: 'sess-1', kind: 'limit', reason: 'limit' }];
  freshStalls(STALLS, () => oneStall);
  const stallsPath = path.join(store.taskDir(HOME, STALLS), 'stalls.json');
  const heldStalls = path.join(SB, 'stalls-held.json');
  linkSync(stallsPath, heldStalls);
  freshStalls(STALLS, () => [{ ...oneStall[0], reason: 'another reason' }]);
  assert.ok(
    !readFileSync(heldStalls, 'utf8').includes('another reason') &&
      readFileSync(stallsPath, 'utf8').includes('another reason'),
    'stalls.json is not written over itself — the new file is put in place via rename',
  );
});

test('dead sessions need a restart route appropriate to their role', () => {
  const GHOST_NAME = `a2a-${DIAG}-ghost`;
  const ghostList = [
    { id: 'live1', name: `a2a-${DIAG}-alive`, state: 'working', pid: 5151 },
    { id: 'ghost1', name: GHOST_NAME, state: 'blocked' },
  ];
  const ghostSeen = blocked(DIAG, [{ address: 'worker:ghost', name: GHOST_NAME }], ghostList);
  assert.ok(
    ghostSeen.length === 1 && ghostSeen[0].kind === 'stale' && ghostSeen[0].id === 'ghost1',
    `a dead record is marked stale, not a stall — it also has state=blocked — ${JSON.stringify(ghostSeen)}`,
  );
  assert.equal(
    ghostSeen.length,
    1,
    `staying quiet about it is not an option either — there will never be messages from it — ${JSON.stringify(ghostSeen)}`,
  );

  const alivePaused = blocked(
    DIAG,
    [{ address: 'worker:ghost', name: GHOST_NAME }],
    [{ id: 'ghost1', name: GHOST_NAME, state: 'blocked', pid: 7373 }],
  );
  assert.notEqual(
    alivePaused[0].kind,
    'stale',
    `a live stalled session is still a stall, not "listed" — ${JSON.stringify(alivePaused)}`,
  );
  const rStale = stallRoute({ kind: 'stale', address: 'worker:ghost' }, 'ghost1', GHOST_NAME);
  assert.ok(
    /nobody to wake/.test(rStale) && !/SendMessage/.test(rStale) && /claude logs ghost1/.test(rStale),
    `the route for a dead record does not call for waking with a message — there is nobody to wake — ${rStale}`,
  );
  assert.ok(
    /same spawn/.test(rStale) && /worktree/.test(rStale),
    `the route for a worker's dead record calls for raising it with the same spawn — ${rStale}`,
  );

  const REVIEWER_REPO = path.join(SB, 'repos', 'demo_team', 'orders-api');
  const rStaleReviewer = stallRoute(
    {
      kind: 'stale',
      address: 'reviewer:orders-api',
      repoAbs: REVIEWER_REPO,
      task: DIAG,
      reviewCommand: HOST.busCommand(['review', `"${REVIEWER_REPO}"`, `--task ${DIAG}`]),
    },
    'ghost2',
    'Review: X',
  );
  assert.ok(
    rStaleReviewer.includes(`promptobus review "${REVIEWER_REPO}" --task ${DIAG}`) &&
      !/same spawn/.test(rStaleReviewer) &&
      !/worktree/.test(rStaleReviewer),
    `a reviewer's dead record is raised with promptobus review, not a worker's spawn — ${rStaleReviewer}`,
  );
  assert.ok(
    stallRoute(
      { kind: 'stale', address: 'reviewer:x', reviewCommand: HOST.busCommand(['review', '"<clone path>"']) },
      'g',
      'n',
    ).includes('<clone path>'),
    `the clone path is unknown — the route does not invent it, it names the gap — ${stallRoute(
      { kind: 'stale', address: 'reviewer:x', reviewCommand: HOST.busCommand(['review', '"<clone path>"']) },
      'g',
      'n',
    )}`,
  );
});

test('stall lines carry one route across all channels', () => {
  const stallSample = [
    {
      address: 'worker:api',
      ref: 'Worker: X',
      id: 'abc123',
      kind: 'permission',
      reason: 'permission prompt',
    },
  ];
  const sampleLine = stallLine(stallSample[0], DIAG);
  assert.ok(
    sampleLine.startsWith('worker:api stalled: permission prompt') && sampleLine.includes('claude attach abc123'),
    `the stalled-participant line is assembled by one function — address, reason, route — ${sampleLine}`,
  );
  const staleLine = stallLine({ ...stallSample[0], kind: 'stale', reason: 'record outlived its own daemon' }, DIAG);
  assert.ok(
    staleLine.includes('LISTED, but no process behind it'),
    `the same function gives "LISTED" for a record that outlived its daemon — ${staleLine}`,
  );

  assert.equal(
    staleLine.split('no process behind it').length - 1,
    1,
    `the line does not stutter — the absence of a process is said once — ${staleLine}`,
  );
  assert.ok(
    /until the stall is cleared/.test(stallTail(stallSample)) &&
      !/until the stall is cleared/.test(stallTail([{ ...stallSample[0], kind: 'stale' }])),
    `the tail on a live stall promises a return, on a dead record it does not — ${stallTail(stallSample)}`,
  );

  assert.ok(
    !/claude stop/.test(stallTail([{ kind: 'limit' }, { kind: 'gone' }])),
    `the tail gives no generic advice on top of the route — ${stallTail([{ kind: 'limit' }, { kind: 'gone' }])}`,
  );
});

test('registration grace protects fresh sessions but not stale or missing records', () => {
  const FRESH_NAME = `a2a-${DIAG}-fresh`;
  const registering = [
    { id: 'live2', name: `a2a-${DIAG}-alive`, state: 'working', pid: 5252 },
    { id: 'fresh1', name: FRESH_NAME, state: 'blocked' },
  ];
  const freshP = { address: 'worker:fresh', name: FRESH_NAME, started: new Date().toISOString() };
  assert.equal(
    blocked(DIAG, [freshP], registering).length,
    0,
    `a participant just written is not declared a ghost — ${JSON.stringify(blocked(DIAG, [freshP], registering))}`,
  );
  const oldP = { ...freshP, started: new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString() };
  assert.equal(
    blocked(DIAG, [oldP], registering)[0]?.kind,
    'stale',
    `the window ended — the same record is read as a ghost again — ${JSON.stringify(blocked(DIAG, [oldP], registering))}`,
  );
  assert.equal(
    blocked(DIAG, [{ address: 'worker:fresh', name: FRESH_NAME }], registering)[0]?.kind,
    'stale',
    'a record with no started gets no window — the previous behavior',
  );
  assert.ok(
    justSpawned({ metadata: { started: new Date().toISOString() } }) === true &&
      justSpawned({ metadata: { started: new Date(Date.now() - (SPAWN_GRACE_SEC + 1) * 1000).toISOString() } }) ===
        false &&
      justSpawned({ metadata: { started: 'not a date' } }) === false &&
      justSpawned({ metadata: {} }) === false &&
      justSpawned({ metadata: { started: new Date(Date.now() + 60000).toISOString() } }) === false,
    'the window is measured from started, both forward and back',
  );

  const FRESH_TASK = 'fresh-t20260828-160000';
  store.createTask(HOME, { id: FRESH_TASK, title: 'registration window' });
  store.upsertParticipant(HOME, FRESH_TASK, asRecords([freshP])[0]);
  assert.equal(
    freshStalls(FRESH_TASK, (ps) => blocked(FRESH_TASK, ps, registering)).length,
    0,
    'inside the window no mark is set and there is no report',
  );
  store.upsertParticipant(HOME, FRESH_TASK, asRecords([oldP])[0]);
  assert.equal(
    freshStalls(FRESH_TASK, (ps) => blocked(FRESH_TASK, ps, registering)).length,
    1,
    'after the window the same stall is reported as new',
  );

  const goneP = {
    address: 'worker:snyat',
    name: `a2a-${DIAG}-snyat`,
    repoAbs: '/tmp/klon',
    session: 'was42',
    started: new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString(),
  };
  const goneSeen = blocked(DIAG, [goneP], registering);
  assert.ok(
    goneSeen.length === 1 && goneSeen[0].kind === 'gone' && goneSeen[0].address === 'worker:snyat',
    `the participant's record is not in the list — a report, not silence — ${JSON.stringify(goneSeen)}`,
  );
  assert.equal(
    blocked(DIAG, [{ address: 'worker:alive', name: `a2a-${DIAG}-alive` }], registering).length,
    0,
    `"no record" and "record is alive" are different outcomes, a live one is not reported — ${JSON.stringify(blocked(DIAG, [{ address: 'worker:alive', name: `a2a-${DIAG}-alive` }], registering))}`,
  );

  assert.equal(
    blocked(DIAG, [{ ...goneP, started: new Date().toISOString() }], registering).length,
    0,
    `a participant written just now is not declared vanished — ${JSON.stringify(blocked(DIAG, [{ ...goneP, started: new Date().toISOString() }], registering))}`,
  );
  const goneRoute = stallRoute({ ...goneSeen[0], task: DIAG }, goneSeen[0].id, goneSeen[0].ref);
  assert.ok(
    /lift the worker again with the same spawn/.test(goneRoute) && !/claude logs/.test(goneRoute),
    `the route for a vanished worker — re-raise with spawn, no claude logs — ${goneRoute}`,
  );

  assert.ok(
    /claude stop/.test(goneRoute) && /Work delivered/.test(goneRoute) && /not delivered/.test(goneRoute),
    `review note: the route for a vanished one tells delivered work apart from undelivered — ${goneRoute}`,
  );
  assert.ok(
    stallRoute(
      {
        kind: 'gone',
        address: 'reviewer:api',
        repoAbs: '/tmp/klon',
        task: DIAG,
        reviewCommand: HOST.busCommand(['review', '"/tmp/klon"', `--task ${DIAG}`]),
        doneCommand: HOST.busCommand(['done']),
      },
      null,
      'n',
    ).includes(`promptobus review "/tmp/klon" --task ${DIAG}`),
    `the route for a vanished reviewer — promptobus review against its clone, not spawn — ${stallRoute(
      {
        kind: 'gone',
        address: 'reviewer:api',
        repoAbs: '/tmp/klon',
        task: DIAG,
        reviewCommand: HOST.busCommand(['review', '"/tmp/klon"', `--task ${DIAG}`]),
        doneCommand: HOST.busCommand(['done']),
      },
      null,
      'n',
    )}`,
  );
  assert.ok(
    stallLine(goneSeen[0], DIAG).includes('GONE: no session record in claude agents') &&
      !/stalled|LISTED/.test(stallLine(goneSeen[0], DIAG)),
    `the line for a vanished one is its own — not "stalled" and not "LISTED" — ${stallLine(goneSeen[0], DIAG)}`,
  );
  assert.ok(
    !/until the stall is cleared/.test(stallTail(goneSeen)),
    `the tail for a vanished one promises no return of messages — ${stallTail(goneSeen)}`,
  );

  assert.equal(
    justSpawned({ metadata: { started: new Date(Date.now() + (SPAWN_GRACE_SEC - 5) * 1000).toISOString() } }),
    true,
    'a record from the future within the window is given the window, not stripped of it',
  );
  assert.equal(
    blocked(
      DIAG,
      [
        {
          address: 'worker:chasy',
          name: FRESH_NAME,
          started: new Date(Date.now() + (SPAWN_GRACE_SEC - 5) * 1000).toISOString(),
        },
      ],
      registering,
    ).length,
    0,
    'a clock shifted backward does not declare a rising participant a ghost',
  );

  assert.ok(
    store.pidAlive(process.pid) === true &&
      store.pidAlive(2147483646) === false &&
      store.pidAlive(0) === false &&
      store.pidAlive(null) === false &&
      store.pidAlive(-1) === false,
    'pidAlive — its own process is alive, a number known to be free is dead, garbage is dead',
  );
});

test('turn completion requires evidence of activation since the last reply', () => {
  const TURN_END = '9 review notes closed, result sent; awaiting next cycle';
  assert.equal(
    sessionStall({ state: 'blocked' }, TURN_END).kind,
    'unknown',
    `a session writes the normal-end-of-turn line in its own words — this is kind unknown — ${JSON.stringify(sessionStall({ state: 'blocked' }, TURN_END))}`,
  );

  const CYCLE = 'cikl-t20260901-190000';
  store.createTask(HOME, { id: CYCLE, title: 'a participant’s regular end of turn' });
  const CYCLE_NAME = `a2a-${CYCLE}-api`;
  store.upsertParticipant(HOME, CYCLE, store.participantRecord('worker:api', { name: CYCLE_NAME }));

  const cycleSessions = [
    { id: 'live3', name: `a2a-${CYCLE}-alive`, state: 'working', pid: 5353 },
    { id: 'cyc1', name: CYCLE_NAME, state: 'blocked', pid: 8484 },
  ];

  const cycleMsg = store.sendMessage(HOME, CYCLE, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'the first task’s result',
  });
  const beforeMsg = new Date(Date.parse(cycleMsg.message.ts) - 60000).toISOString();
  const afterMsg = new Date(Date.parse(cycleMsg.message.ts) + 60000).toISOString();
  const cycleP = { address: 'worker:api', name: CYCLE_NAME, started: beforeMsg };
  const cycleSeen = () => blocked(CYCLE, [cycleP], cycleSessions);

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });
  assert.equal(
    cycleSeen().length,
    0,
    `an end of turn after a sent message is not reported — ${JSON.stringify(cycleSeen())}`,
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: afterMsg } });
  assert.ok(
    cycleSeen().length === 1 && cycleSeen()[0].kind === 'unknown' && cycleSeen()[0].address === 'worker:api',
    `silent after activation — this is a stall, and it is reported as unknown — ${JSON.stringify(cycleSeen())}`,
  );

  store.sendMessage(HOME, CYCLE, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'another task' });
  assert.equal(
    cycleSeen().length,
    1,
    `something sent to the participant is not counted as its own message — ${JSON.stringify(cycleSeen())}`,
  );

  store.readInbox(HOME, CYCLE, 'orchestrator');
  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });
  assert.equal(
    cycleSeen().length,
    0,
    `a read message counts the same as one still sitting in the mailbox — ${JSON.stringify(cycleSeen())}`,
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { knockedAt: afterMsg } });
  assert.equal(
    cycleSeen().length,
    1,
    `a successful knock counts as an activation too, not only a fetched mailbox — ${JSON.stringify(cycleSeen())}`,
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg, triedAt: afterMsg } });
  assert.equal(
    cycleSeen().length,
    0,
    `an attempted knock does not count as an activation — it never reached the participant — ${JSON.stringify(cycleSeen())}`,
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });
  const permSeen = blocked(
    CYCLE,
    [cycleP],
    [cycleSessions[0], { id: 'cyc2', name: CYCLE_NAME, state: 'blocked', waitingFor: 'permission prompt', pid: 8484 }],
  );
  assert.ok(
    permSeen.length === 1 && permSeen[0].kind === 'permission',
    `permission is reported even after a sent message — ${JSON.stringify(permSeen)}`,
  );

  assert.equal(
    stallStands(HOME, CYCLE, asRecord(cycleP), { kind: 'limit', reason: LIMIT }),
    true,
    'limit is reported even after a sent message',
  );
  assert.equal(
    stallStands(HOME, CYCLE, asRecord(cycleP), { kind: 'unknown', reason: TURN_END }),
    false,
    'the same predicate on unknown after a sent message says "not a stall"',
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg, knockedAt: afterMsg } });
  const reknocked = stallStands(HOME, CYCLE, asRecord(cycleP), { kind: 'unknown', reason: TURN_END });
  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });
  assert.ok(
    reknocked === true && stallStands(HOME, CYCLE, asRecord(cycleP), { kind: 'unknown', reason: TURN_END }) === false,
    `a re-knock landing AFTER the reply makes that same end of turn a stall again — knock after the reply → ${reknocked} · reply ${cycleMsg.message.ts} · knock ${afterMsg}`,
  );
  assert.equal(
    stallStands(HOME, CYCLE, { address: 'worker:bez-otmetok' }, { kind: 'unknown', reason: TURN_END }),
    true,
    'there is no activation time at all — nothing to compare against, and the stall stays a stall',
  );

  const IDLE_DONE = { id: 'done1', name: 'Worker: gave up the turn', status: 'idle', state: 'done', pid: process.pid };
  const BUSY_WORKING = { id: 'work1', name: 'Worker: thinking', status: 'busy', state: 'working', pid: process.pid };

  assert.ok(
    sessionStall(IDLE_DONE, TURN_END)?.kind === 'unknown' &&
      JSON.stringify(sessionStall(IDLE_DONE, TURN_END)) ===
        JSON.stringify(sessionStall({ state: 'blocked' }, TURN_END)),
    `a session that finished its turn on 2.1.251 (idle/done) — the same kind of stall as the old blocked — ${JSON.stringify(sessionStall(IDLE_DONE, TURN_END))}`,
  );

  assert.ok(
    sessionStall(IDLE_DONE, null)?.reason === 'idle' && sessionStall({ state: 'blocked' }, null)?.reason === 'blocked',
    `there is no reason — the entry point's own signal is named, not a made-up state — ${sessionStall(IDLE_DONE, null)?.reason} · ${sessionStall({ state: 'blocked' }, null)?.reason}`,
  );
  assert.equal(
    sessionStall(BUSY_WORKING, TURN_END),
    null,
    `a turn in progress is not counted as a stall — busy/working stays outside parsing — ${JSON.stringify(sessionStall(BUSY_WORKING, TURN_END))}`,
  );

  assert.equal(
    sessionStall({ ...BUSY_WORKING, waitingFor: 'permission prompt' }, TURN_END)?.kind,
    'permission',
    `the dialog marker outranks state — a turn in progress with it is still permission — ${JSON.stringify(sessionStall({ ...BUSY_WORKING, waitingFor: 'permission prompt' }, TURN_END))}`,
  );
  assert.ok(
    sessionStall(IDLE_DONE, LIMIT)?.kind === 'limit' &&
      sessionStall({ ...IDLE_DONE, waitingFor: 'permission prompt' }, LIMIT)?.kind === 'permission',
    `limit and dialog are recognized on idle/done the same way as on blocked — ${JSON.stringify([
      sessionStall(IDLE_DONE, LIMIT),
      sessionStall({ ...IDLE_DONE, waitingFor: 'permission prompt' }, LIMIT),
    ])}`,
  );

  const doneView = claudeDriver.inspect(IDLE_DONE.name, [BUSY_WORKING, IDLE_DONE]);
  assert.ok(
    doneView?.state === 'alive' && doneView.busy === false && doneView.stall?.kind === 'unknown',
    `the driver's snapshot sees idle/done as alive, free, and stalled, not gone/stale — ${JSON.stringify(doneView)}`,
  );
  assert.ok(
    claudeDriver.inspect(BUSY_WORKING.name, [BUSY_WORKING, IDLE_DONE])?.busy === true &&
      claudeDriver.inspect(BUSY_WORKING.name, [BUSY_WORKING, IDLE_DONE])?.stall === null,
    `busy/working in the snapshot is a busy session with no stall — ${JSON.stringify(claudeDriver.inspect(BUSY_WORKING.name, [BUSY_WORKING, IDLE_DONE]))}`,
  );

  const doneSessions = [
    { id: 'live4', name: `a2a-${CYCLE}-alive`, status: 'busy', state: 'working', pid: 5353 },
    { id: 'cyc3', name: CYCLE_NAME, status: 'idle', state: 'done', pid: 8484 },
  ];
  const doneSeen = () => blocked(CYCLE, [cycleP], doneSessions);
  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });
  assert.equal(
    doneSeen().length,
    0,
    `an idle/done end of turn after a sent message is not reported — ${JSON.stringify(doneSeen())}`,
  );
  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: afterMsg } });
  assert.ok(
    doneSeen().length === 1 && doneSeen()[0].kind === 'unknown' && doneSeen()[0].address === 'worker:api',
    `a silent idle/done end of turn is reported — something that was never seen live before this task — ${JSON.stringify(doneSeen())}`,
  );

  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: beforeMsg } });

  const FRESH_IDLE = 'svezhiy-t20260902-000000';
  store.createTask(HOME, { id: FRESH_IDLE, title: 'a fresh idle session' });
  const FRESH_IDLE_NAME = `a2a-${FRESH_IDLE}-api`;
  const freshIdleSessions = [
    { id: 'live5', name: `a2a-${FRESH_IDLE}-alive`, status: 'busy', state: 'working', pid: 5353 },
    { id: 'idle1', name: FRESH_IDLE_NAME, status: 'idle', state: 'done', pid: 8484 },
  ];
  const justUp = { address: 'worker:api', name: FRESH_IDLE_NAME, started: new Date().toISOString() };
  const longUp = {
    ...justUp,
    started: new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString(),
  };
  store.upsertParticipant(HOME, FRESH_IDLE, asRecords([justUp])[0]);
  assert.equal(
    blocked(FRESH_IDLE, [justUp], freshIdleSessions).length,
    0,
    `a freshly raised participant that has not been on the bus yet is not declared a stall — ${JSON.stringify(blocked(FRESH_IDLE, [justUp], freshIdleSessions))}`,
  );
  assert.equal(
    blocked(FRESH_IDLE, [longUp], freshIdleSessions)[0]?.kind,
    'unknown',
    `the same participant past the registration window is already a stall — the start is over and it is silent — ${JSON.stringify(blocked(FRESH_IDLE, [longUp], freshIdleSessions))}`,
  );

  const upMsg = store.sendMessage(HOME, FRESH_IDLE, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'status',
    body: 'took the assignment',
  });
  store.writeHealth(HOME, FRESH_IDLE, {
    'worker:api': { deliveredAt: new Date(Date.parse(upMsg.message.ts) + 60000).toISOString() },
  });
  assert.equal(
    blocked(FRESH_IDLE, [justUp], freshIdleSessions)[0]?.kind,
    'unknown',
    `a participant that has spoken is reported even inside the registration window — ${JSON.stringify(blocked(FRESH_IDLE, [justUp], freshIdleSessions))}`,
  );

  store.upsertParticipant(HOME, CYCLE, asRecords([cycleP])[0]);

  const cycleStatus = () => capture(() => status(SB, { task: CYCLE, sessions: snap(CYCLE, cycleSessions) }));
  const quietOut = cycleStatus();
  assert.ok(
    !/STALLED/.test(quietOut) && quietOut.includes('worker:api'),
    `\`promptobus status\` does not print STALLED on an end of turn after a sent message — ${quietOut}`,
  );

  assert.ok(
    /finished the turn, waiting for a message/.test(quietOut) && !/alive \(blocked\)/.test(quietOut),
    `review note: a normal end of turn is given its own words, not "alive (blocked)" — ${quietOut}`,
  );
  store.writeHealth(HOME, CYCLE, { 'worker:api': { deliveredAt: afterMsg } });
  const stalledOut = cycleStatus();
  assert.ok(
    /STALLED/.test(stalledOut),
    `a silent end of turn is still called STALLED by \`promptobus status\` — ${stalledOut}`,
  );
});

test('busy sessions suppress repeated knocks until a new contact takes ownership', async () => {
  const KNOCK_TASK = 'stuk-t20260901-200000';
  const KNOCK_NAME = `a2a-${KNOCK_TASK}-api`;
  const KNOCK_SOCK = sockPath('bl418');
  store.createTask(HOME, { id: KNOCK_TASK, title: 'a re-knock into a busy session' });
  store.upsertParticipant(HOME, KNOCK_TASK, store.participantRecord('worker:api', { name: KNOCK_NAME }));
  registerWake(HOME, KNOCK_TASK, 'worker:api', {
    CLAUDE_CODE_MESSAGING_SOCKET: KNOCK_SOCK,
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_SESSION_ID: 'knock-session-1',
  });
  const knockSend = (body) =>
    store.sendMessage(HOME, KNOCK_TASK, { from: 'orchestrator', to: 'worker:api', type: 'task', body });
  const busyList = [{ id: 'k1', name: KNOCK_NAME, pid: 4242, state: 'blocked', status: 'busy' }];
  const idleList = [{ id: 'k1', name: KNOCK_NAME, pid: 4242, state: 'blocked', status: 'idle' }];

  const knockRound = (knock, sessions, now) =>
    wdn.wardenRound(HOME, KNOCK_TASK, { knock, sessions: snap(KNOCK_TASK, sessions), now });
  const knockHealth = () => store.readHealth(HOME, KNOCK_TASK)['worker:api'];

  knockSend('first');
  const kFirst = stubKnock();
  await knockRound(kFirst, busyList);
  assert.equal(kFirst.calls.length, 1, 'the first knock for a new message goes out to a busy session too');
  assert.ok(
    kFirst.calls[0].body.includes(stubOf('first')),
    `the first knock carries the message stub — ${kFirst.calls[0].body}`,
  );

  const T418 = Date.now() + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
  const kBusy = stubKnock();
  await knockRound(kBusy, busyList, T418);
  assert.equal(kBusy.calls.length, 0, 'a re-knock does not go to a busy session, even past the threshold');
  assert.ok(
    knockHealth().knocks === 1 && knockHealth().triedAt === knockHealth().knockedAt,
    `a re-knock that did not happen moves neither the knock counter nor the attempt time — ${JSON.stringify(knockHealth())}`,
  );

  const kIdle = stubKnock();
  await knockRound(kIdle, idleList, T418);
  assert.ok(
    kIdle.calls.length === 1 && knockHealth().knocks === 2,
    `the session went idle and did not fetch the mailbox — the re-knock goes out — ${JSON.stringify(knockHealth())}`,
  );
  assert.ok(
    !kIdle.calls[0].body.includes(stubOf('first')) && /has unread: 1/.test(kIdle.calls[0].body),
    `a repeat does not list what was already knocked, it names the overall counter — ${kIdle.calls[0].body}`,
  );

  knockSend('second message');
  const kUnder = stubKnock();
  await knockRound(kUnder, busyList, T418 + 1000);
  assert.equal(kUnder.calls.length, 0, 'a new message under an outstanding knock waits for the take');
  const T418G = T418 + wdn.KNOCK_COALESCE_SEC * 1000 + 1000;
  const kGrew = stubKnock();
  await knockRound(kGrew, busyList, T418G);
  assert.equal(kGrew.calls.length, 1, 'past the coalescing window a new message wakes it, even a busy session');
  assert.ok(
    (kGrew.calls[0]?.body ?? '').includes(stubOf('second message')) &&
      !kGrew.calls[0].body.includes(stubOf('first')) &&
      /has unread: 2/.test(kGrew.calls[0].body),
    `the repeat carries only the new one, while the counter is still the overall one — ${kGrew.calls[0]?.body}`,
  );

  const kUnknown = stubKnock();
  await knockRound(kUnknown, null, T418G + wdn.KNOCK_RETRY_SEC * 1000 + 2000);
  assert.equal(kUnknown.calls.length, 0, 'an unparsed session list leaves mail waiting without waking a process');
  const kNoField = stubKnock();
  await knockRound(
    kNoField,
    [{ id: 'k1', name: KNOCK_NAME, pid: 4242, state: 'blocked' }],
    T418G + 2 * wdn.KNOCK_RETRY_SEC * 1000 + 3000,
  );
  assert.equal(kNoField.calls.length, 1, 'a record with no status field is not attributed busyness');

  registerWake(HOME, KNOCK_TASK, 'worker:api', {
    CLAUDE_CODE_MESSAGING_SOCKET: sockPath('bl418b'),
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_SESSION_ID: 'knock-session-2',
  });
  const kMoved = stubKnock();
  await knockRound(kMoved, idleList, T418G + 2 * wdn.KNOCK_RETRY_SEC * 1000 + 4000);
  assert.ok(
    kMoved.calls.length === 1 &&
      kMoved.calls[0].body.includes(stubOf('first')) &&
      kMoved.calls[0].body.includes(stubOf('second message')),
    `a rewritten contact point returns the full list — the session never saw it — ${kMoved.calls[0].body}`,
  );

  const pidWake = store.readWake(HOME, KNOCK_TASK, 'worker:api');
  store.writeWake(HOME, KNOCK_TASK, 'worker:api', {
    socket: pidWake.socket,
    token: pidWake.token,
    pid: (pidWake.pid ?? process.pid) + 1,
    session: pidWake.session ?? null,
  });
  const pidOnly = stubKnock();
  const pidOnlyNow = Date.parse(knockHealth().triedAt) + 1000;
  await knockRound(pidOnly, idleList, pidOnlyNow);
  assert.equal(
    pidOnly.calls.length,
    0,
    `a pid-only rewrite of the same contact point waits for the retry threshold — ${JSON.stringify(pidOnly.calls)}`,
  );
});

test('a handoff burst coalesces until a take and a broken ref is not a take', async () => {
  const BURST_TASK = 'burst-t20260925-000000';
  const BURST_ADDR = 'orchestrator';
  store.createTask(HOME, { id: BURST_TASK, title: 'hand-off burst' });
  giveSocket(BURST_TASK, BURST_ADDR, sockPath('burst'), 't');
  store.upsertParticipant(HOME, BURST_TASK, store.participantRecord('worker:t10'));
  const burstSend = (body) =>
    store.sendMessage(HOME, BURST_TASK, { from: 'worker:t10', to: BURST_ADDR, type: 'answer', body });
  const burstKnock = stubKnock();
  const burstLines = [];
  const B0 = Date.now();
  for (const [at, body] of [
    [0, 'evidence'],
    [3000, 'gate record'],
    [5000, 'handover record'],
    [18000, 'result'],
  ]) {
    burstSend(body);
    burstLines.push(...(await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + at })).events);
  }
  const burstHealth = () => store.readHealth(HOME, BURST_TASK)[BURST_ADDR];
  assert.ok(
    burstKnock.calls.length === 1 &&
      burstHealth().knocks === 1 &&
      burstHealth().unread === 4 &&
      burstHealth().coalesced === 3,
    `four sends to one address within the window make one knock, and unread counts all four — ${JSON.stringify({ calls: burstKnock.calls.length, h: burstHealth() })}`,
  );
  assert.equal(
    burstLines.filter((l) => l.startsWith(`notification ${BURST_ADDR}`)).length,
    1,
    `the coalesced sends write no knock line of their own — ${JSON.stringify(burstLines)}`,
  );
  const burstOut = capture(() => status(SB, { task: BURST_TASK, sessions: snap(BURST_TASK, []) }));
  assert.ok(/unread 4/.test(burstOut), `\`status\` shows the true unread count under a coalesced knock — ${burstOut}`);
  store.readInbox(HOME, BURST_TASK, BURST_ADDR);
  const burstTaken = await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 23000 });
  assert.ok(
    burstTaken.events.includes(`delivered ${BURST_ADDR}: mailbox was taken (had 4, knocks 1, coalesced 3)`) &&
      burstHealth().coalesced === undefined,
    `the take is one line with the count of what waited under the knock — ${JSON.stringify(burstTaken.events)}`,
  );
  burstSend('first review note');
  await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 25000 });
  assert.ok(
    burstKnock.calls.length === 2 &&
      /has unread: 1/.test(burstKnock.calls[1].body) &&
      burstKnock.calls[1].body.includes(stubOf('first review note')),
    `after the take a fifth send knocks again — ${String(burstKnock.calls.length)}`,
  );

  store.readInbox(HOME, BURST_TASK, BURST_ADDR);
  burstSend('second review');
  const burstRace = await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 27000 });
  assert.ok(
    burstRace.events.includes(`delivered ${BURST_ADDR}: mailbox was taken (had 1, knocks 1)`) &&
      burstKnock.calls.length === 3 &&
      burstKnock.calls[2].body.includes(stubOf('second review')),
    `a take hidden by a new message in the same round is still a take, and the new message knocks — ${JSON.stringify(burstRace.events)}`,
  );

  store.readInbox(HOME, BURST_TASK, BURST_ADDR);
  await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 28000 });
  burstSend('third review');
  await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 29000 });
  writeFileSync(
    path.join(store.inboxDir(HOME, BURST_TASK, BURST_ADDR), '29991231T000000000-9999-orchestrator.json'),
    '{broken',
  );
  await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 30000 });
  const sinceBeforePeek = burstHealth().since;
  quiet(() => store.peekInbox(HOME, BURST_TASK, BURST_ADDR));
  const afterPeek = await wdn.wardenRound(HOME, BURST_TASK, { knock: burstKnock, now: B0 + 31000 });
  assert.ok(
    !afterPeek.events.some((e) => e.startsWith(`delivered ${BURST_ADDR}`)) &&
      burstKnock.calls.length === 4 &&
      burstHealth().unread === 1 &&
      burstHealth().since === sinceBeforePeek &&
      burstHealth().knocks === 1,
    `a broken ref set aside by a peek is not a take: no delivery line, no second knock, the wait keeps its start — ${JSON.stringify({ events: afterPeek.events, calls: burstKnock.calls.length, h: burstHealth() })}`,
  );
  store.closeTask(HOME, BURST_TASK);
});

test('a refused coalesced knock retains its delta for retry', async () => {
  const CARRY_TASK = 'carry-t20260925-000000';
  store.createTask(HOME, { id: CARRY_TASK, title: 'refused window knock' });
  giveSocket(CARRY_TASK, 'orchestrator', sockPath('carry'), 't');
  store.upsertParticipant(HOME, CARRY_TASK, store.participantRecord('worker:t10'));
  const carrySend = (body) =>
    store.sendMessage(HOME, CARRY_TASK, { from: 'worker:t10', to: 'orchestrator', type: 'answer', body });
  const carryRound = (knock, at) => wdn.wardenRound(HOME, CARRY_TASK, { knock, now: C0 + at });
  const carryHealth = () => store.readHealth(HOME, CARRY_TASK)['orchestrator'];
  const C0 = Date.now();
  const carryOk = stubKnock();
  for (const [at, body] of [
    [0, 'records'],
    [3000, 'gate record'],
    [5000, 'result'],
  ]) {
    carrySend(body);
    await carryRound(carryOk, at);
  }
  const carryRefused = stubKnock({ ok: false, error: 'EAGAIN' });
  const windowEnd = wdn.KNOCK_COALESCE_SEC * 1000 + 1000;
  await carryRound(carryRefused, windowEnd);
  await carryRound(carryRefused, windowEnd + 1000);
  assert.ok(
    carryOk.calls.length === 1 && carryRefused.calls.length === 1 && carryHealth().coalesced === 2,
    `a refused knock at the window end keeps the carried count and is tried once, not every round — ${JSON.stringify({ ok: carryOk.calls.length, refused: carryRefused.calls.length, h: carryHealth() })}`,
  );
  const carryRetry = await carryRound(carryOk, windowEnd + wdn.KNOCK_RETRY_SEC * 1000 + 1000);
  assert.ok(
    carryOk.calls.length === 2 &&
      carryRetry.events.includes(
        `notification ${'orchestrator'}: unread 3, knock 2 (2 coalesced under the previous knock)`,
      ) &&
      carryHealth().coalesced === undefined,
    `the knock that gets through names the count the refused one carried — ${JSON.stringify(carryRetry.events)}`,
  );
  store.closeTask(HOME, CARRY_TASK);
});

test('a turn counter update is not a session replacement', async () => {
  const COUNTER_TASK = 'counter-t20260909-000000';
  const COUNTER_ADDR = 'worker:counter';
  const COUNTER_SESSION = 'counter-session';
  const COUNTER_SOCKET = sockPath('counter');
  store.createTask(HOME, { id: COUNTER_TASK, title: 'turn counter fingerprint' });
  store.upsertParticipant(HOME, COUNTER_TASK, store.participantRecord(COUNTER_ADDR));
  store.writeWake(HOME, COUNTER_TASK, COUNTER_ADDR, {
    socket: `${COUNTER_SOCKET}#1`,
    token: 't',
    session: COUNTER_SESSION,
  });
  const counterSend = (body) =>
    store.sendMessage(HOME, COUNTER_TASK, { from: 'orchestrator', to: COUNTER_ADDR, type: 'task', body });
  const counterRound = (knock, now) =>
    wdn.wardenRound(HOME, COUNTER_TASK, {
      knock,
      sessions: [],
      now,
    });
  counterSend('counter first');
  const counterFirst = stubKnock();
  await counterRound(counterFirst);
  counterSend('counter second');
  store.writeWake(HOME, COUNTER_TASK, COUNTER_ADDR, {
    socket: `${COUNTER_SOCKET}#2`,
    token: 't',
    session: COUNTER_SESSION,
  });
  const counterMoved = stubKnock();
  const counterNow = Date.parse(store.readHealth(HOME, COUNTER_TASK)[COUNTER_ADDR].triedAt) + 1000;
  await counterRound(counterMoved, counterNow);
  assert.ok(
    counterMoved.calls.length === 1 &&
      counterMoved.calls[0].body.includes(stubOf('counter second')) &&
      !counterMoved.calls[0].body.includes(stubOf('counter first')),
    `a same-session turn-counter rewrite wakes immediately with only new messages — ${counterMoved.calls[0]?.body}`,
  );
});

test('orchestrator turn marks distinguish busy, unknown and stuck', async () => {
  const ORCH_TASK = 'orkestr-t20260901-201000';
  store.createTask(HOME, { id: ORCH_TASK, title: 'a participant busy without a bg session' });
  giveSocket(ORCH_TASK, 'orchestrator', sockPath('bl418o'), 't');
  store.upsertParticipant(
    HOME,
    ORCH_TASK,
    store.participantRecord('worker:api', { dismissed: new Date().toISOString() }),
  );
  store.sendMessage(HOME, ORCH_TASK, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'piece result' });
  const orchHealth = () => store.readHealth(HOME, ORCH_TASK).orchestrator;
  const orchRound = (knock, now) => wdn.wardenRound(HOME, ORCH_TASK, { knock, sessions: [], now });

  const oFirst = stubKnock();
  await orchRound(oFirst);
  assert.ok(
    oFirst.calls.length === 1 && orchHealth().knocks === 1,
    `the first knock to a participant with no bg session goes out like anyone else's — ${JSON.stringify(orchHealth())}`,
  );

  const T418O = Date.parse(orchHealth().knockedAt) + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
  const oNoMark = stubKnock();
  await orchRound(oNoMark, T418O);
  assert.equal(
    oNoMark.calls.length,
    1,
    'there has never been a loop-watch mark — that is unknown, and the re-knock goes out',
  );

  const knockedO = Date.parse(orchHealth().knockedAt);
  const T418O2 = knockedO + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
  store.markTurn(HOME, ORCH_TASK, 'orchestrator', new Date(knockedO - 60000).toISOString());
  const oBusy = stubKnock();
  await orchRound(oBusy, T418O2);
  assert.equal(
    oBusy.calls.length,
    0,
    'the orchestrator has not given back its turn since the last knock — no re-knock',
  );

  store.markTurn(HOME, ORCH_TASK, 'orchestrator', new Date(knockedO + 30000).toISOString());
  const oIdle = stubKnock();
  await orchRound(oIdle, T418O2);
  assert.equal(
    oIdle.calls.length,
    1,
    `the turn was given back after the knock, and the mailbox was not fetched — the re-knock goes out`,
  );

  const NAMED = { address: 'worker:api', name: 'Worker: named' };
  store.writeHealth(HOME, ORCH_TASK, {
    ...store.readHealth(HOME, ORCH_TASK),
    'worker:api': { knockedAt: new Date(knockedO).toISOString() },
  });
  store.markTurn(HOME, ORCH_TASK, 'worker:api', new Date(knockedO - 60000).toISOString());
  assert.equal(
    sessionBusy(HOME, ORCH_TASK, asRecord(NAMED), null),
    false,
    ', review note: a named participant with an unparsed list is unknown, not busy',
  );
  assert.equal(
    sessionBusy(HOME, ORCH_TASK, asRecord(NAMED), snapshotOfList([NAMED], [])),
    false,
    ', review note: a named participant with no record in the list is also not busy, but unknown',
  );
  assert.equal(
    sessionBusy(HOME, ORCH_TASK, asRecord({ address: 'worker:api' }), snapshotOfList([NAMED], [])),
    true,
    'the loop-watch branch is still alive though — it is for a record with no name',
  );

  const noStore = (() => {
    try {
      blockedParticipants(null, null, [], []);
      return null;
    } catch (e) {
      return e.message;
    }
  })();
  assert.ok(
    /home and task are required/.test(noStore ?? ''),
    `review note: blockedParticipants with no task store fails right away, not on the first stall — ${String(noStore)}`,
  );

  const sinceO = Date.parse(store.readHealth(HOME, ORCH_TASK).orchestrator.since);
  store.markTurn(HOME, ORCH_TASK, 'orchestrator', new Date(sinceO - 60000).toISOString());
  const oStuck = stubKnock();
  await orchRound(oStuck, Date.parse(orchHealth().knockedAt) + wdn.SILENCE_SEC * 1000 + 1000);
  assert.equal(
    oStuck.calls.length,
    1,
    ', review note: unread mail has been sitting past the silence threshold — we knock regardless of busyness',
  );
});

test('pending questions hold retries until an answer or lost transcript proof', async () => {
  const ASK_TASK = 'orkestr-ask-t20260925-184500';
  const ASK_SESSION = 'sess-ask-orchestrator';
  store.createTask(HOME, { id: ASK_TASK, title: 'a turn waiting on its user' });
  registerWake(
    HOME,
    ASK_TASK,
    'orchestrator',
    { CLAUDE_CODE_MESSAGING_SOCKET: sockPath('ask243'), CLAUDE_CODE_MESSAGING_TOKEN: 't' },
    ASK_SESSION,
  );
  const ASK_FILE = path.join(SB, 'ask-transcript.jsonl');
  const row = (o) => `${JSON.stringify(o)}\n`;
  const ASK_ROWS = [
    row({ type: 'user', message: { role: 'user', content: 'decide the next card' } }),
    row({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } }),
    row({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: {} }] },
    }),
    row({ type: 'queue-operation', operation: 'enqueue' }),
  ].join('');
  writeFileSync(ASK_FILE, ASK_ROWS);
  store.markTranscript(HOME, ASK_TASK, 'orchestrator', ASK_FILE, ASK_SESSION);
  store.upsertParticipant(
    HOME,
    ASK_TASK,
    store.participantRecord('worker:api', { dismissed: new Date().toISOString() }),
  );
  store.sendMessage(HOME, ASK_TASK, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'a piece is done',
  });
  const askHealth = () => store.readHealth(HOME, ASK_TASK).orchestrator;
  const askRound = (knock, now) => wdn.wardenRound(HOME, ASK_TASK, { knock, sessions: [], now });
  const aFirst = stubKnock();
  await askRound(aFirst);
  assert.equal(
    aFirst.calls.length,
    1,
    'the first knock for new mail goes out while a question is open — it is not held',
  );
  const askKnocked = Date.parse(askHealth().knockedAt);
  store.markTurn(HOME, ASK_TASK, 'orchestrator', new Date(askKnocked - 60000).toISOString());
  const aHeld = stubKnock();
  const heldEvents = [];
  for (let k = 0; k < 6; k += 1) {
    const r = await askRound(aHeld, askKnocked + wdn.SILENCE_SEC * 1000 + k * (wdn.KNOCK_RETRY_SEC * 1000 + 1000));
    heldEvents.push(...r.events);
  }
  assert.equal(
    aHeld.calls.length,
    0,
    'past the silence bound, six warden periods with a question open give no re-knock',
  );
  assert.equal(
    heldEvents.filter((e) => e.startsWith('knocks held orchestrator: the turn waits on its user')).length,
    1,
    `the hold is said once in the journal, not once per period — ${JSON.stringify(heldEvents)}`,
  );
  const afterHeld = askKnocked + wdn.SILENCE_SEC * 1000 + 7 * (wdn.KNOCK_RETRY_SEC * 1000 + 1000);

  const askDegraded = async (name, rows, session = ASK_SESSION) => {
    writeFileSync(ASK_FILE, rows);
    store.markTranscript(HOME, ASK_TASK, 'orchestrator', ASK_FILE, session);
    const k = stubKnock();
    const at = Date.parse(askHealth().triedAt) + wdn.KNOCK_RETRY_SEC * 1000 + 1000;
    await askRound(k, Math.max(at, afterHeld));
    assert.equal(k.calls.length, 1, `${name} — the retry goes out`);
  };
  await askDegraded('the transcript is not JSON', 'not a transcript\n');
  await askDegraded(
    'the question is past the tail the reader takes',
    ASK_ROWS + row({ type: 'queue-operation', pad: 'x'.repeat(TRANSCRIPT_TAIL) }),
  );
  await askDegraded('the transcript belongs to another session than the contact point', ASK_ROWS, 'sess-other');
  await askDegraded(
    'the question was declined: its tool_result is in and a prompt follows',
    ASK_ROWS +
      row({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', is_error: true, content: 'declined' }] },
      }) +
      row({
        type: 'user',
        message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      }),
  );

  writeFileSync(ASK_FILE, ASK_ROWS);
  store.markTranscript(HOME, ASK_TASK, 'orchestrator', ASK_FILE, ASK_SESSION);
  const reheld = stubKnock();
  await askRound(reheld, Date.parse(askHealth().triedAt) + wdn.KNOCK_RETRY_SEC * 1000 + 1000);
  assert.equal(reheld.calls.length, 0, 'the question is open again — held again');
  const askStatus = capture(() => status(SB, { task: ASK_TASK, sessions: [] }));
  assert.ok(
    askStatus.includes(`knocks held: the turn waits on its user since ${askHealth().asking}`),
    `status says the retries are held on purpose while the question is open — ${askStatus}`,
  );
  writeFileSync(
    ASK_FILE,
    ASK_ROWS +
      row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'A' }] } }),
  );
  const answered = stubKnock();
  const answeredAt = Date.parse(askHealth().triedAt) + wdn.KNOCK_RETRY_SEC * 1000 + 2000;
  await askRound(answered, answeredAt);
  await askRound(answered, answeredAt + 1000);
  assert.ok(
    answered.calls.length === 1 && askHealth().asking === undefined,
    `the question is answered — exactly one knock after the wait ends, and the hold mark is gone — ${answered.calls.length} ${JSON.stringify(askHealth())}`,
  );
  writeFileSync(ASK_FILE, ASK_ROWS);
  await askRound(stubKnock(), answeredAt + wdn.KNOCK_RETRY_SEC * 1000 + 2000);
  const heldBeforeTake = askHealth().asking;
  store.readInbox(HOME, ASK_TASK, 'orchestrator');
  await askRound(stubKnock(), answeredAt + wdn.KNOCK_RETRY_SEC * 1000 + 3000);
  assert.ok(
    typeof heldBeforeTake === 'string' && askHealth().asking === undefined,
    `a take of the mailbox clears the hold mark with the rest of the knock state — ${JSON.stringify(askHealth())}`,
  );
});

test('dismissed participants leave watch and stall accounting', async () => {
  const DISMISSED = 'sup-dismiss-t20260902-150000';
  store.createTask(HOME, { id: DISMISSED, title: 'dismissed from watch', owner: SESSION });
  store.upsertParticipant(HOME, DISMISSED, store.participantRecord('worker:api', { sessionRef: 'worker-api' }));
  store.upsertParticipant(HOME, DISMISSED, store.participantRecord('worker:web', { sessionRef: 'worker-web' }));
  for (const addr of ['worker:api', 'worker:web']) {
    giveSocket(DISMISSED, addr, sockPath(`bl431${addr.slice(-3)}`), 't');
  }
  store.dismissParticipant(HOME, DISMISSED, 'worker:api');
  const dHealth = () => store.readHealth(HOME, DISMISSED);

  const dQuiet = stubKnock();
  for (const now of [Date.now(), Date.now() + 60_000, Date.now() + 120_000]) {
    await wdn.wardenRound(HOME, DISMISSED, { knock: dQuiet, now });
  }
  assert.ok(
    Object.keys(dHealth()).length === 0 && dQuiet.calls.length === 0,
    `nobody wrote to the dismissed one — no health record even after three loops — ${JSON.stringify(dHealth())}`,
  );

  for (const addr of ['worker:api', 'worker:web']) {
    store.sendMessage(HOME, DISMISSED, { from: 'orchestrator', to: addr, type: 'task', body: 'another piece' });
  }
  const dKnock = stubKnock();
  await wdn.wardenRound(HOME, DISMISSED, { knock: dKnock });
  const dMark = dHealth()['worker:api'];
  assert.ok(
    dKnock.calls.length === 2 && dKnock.calls.some((c) => c.endpoint.address === 'worker:api'),
    `someone wrote to the dismissed one — the knock goes out to it just like to anyone else — ${JSON.stringify(dKnock.calls.map((c) => c.endpoint.address))}`,
  );
  assert.ok(
    dMark?.unread === 1 &&
      dMark.knocks === 1 &&
      dMark.channel === 'socket' &&
      typeof dMark.knockedFirst === 'string' &&
      typeof dMark.knockedAt === 'string' &&
      JSON.stringify(dMark.coveredUnread) ===
        JSON.stringify([[DISMISSED, store.addrDir('worker:api'), dMark.knockedFirst]]),
    `a dismissed one's health record is a delivery mark: the driver's channel (socket, for Claude Code), the knock counter, and covered unread membership — ${JSON.stringify(dMark)}`,
  );

  const dParts = store.readTask(HOME, DISMISSED).participants;
  const dStalled = blocked(DISMISSED, dParts, []);
  assert.ok(
    dStalled.length === 1 && dStalled[0].address === 'worker:web',
    `there is no stall report for the dismissed one, but there is one for the un-dismissed one in the same state — ${JSON.stringify(dStalled.map((s) => s.address))}`,
  );

  const dOut = capture(() => status(SB, { task: DISMISSED, sessions: snap(DISMISSED, []) }));
  const dLine = dOut.split('\n').find((l) => l.includes('worker:api')) ?? '';
  assert.ok(
    /DISMISSED FROM WATCH/.test(dLine) && /unread 1/.test(dLine),
    `promptobus status prints both the dismissal and the unread count for the dismissed one — ${dLine || dOut}`,
  );
});

test('status reports the actual driver channel', () => {
  const CH_TASK = 'channel-t20260904-084513';
  store.createTask(HOME, { id: CH_TASK, title: `the driver's channel in status`, owner: SESSION });
  store.upsertParticipant(HOME, CH_TASK, store.participantRecord('worker:cur'));
  store.writeWake(HOME, CH_TASK, 'worker:cur', {
    socket: sockPath('cur-reg'),
    token: 't',
  });
  store.writeHealth(HOME, CH_TASK, {
    'worker:cur': {
      channel: 'inject',
      knocks: 1,
      unread: 1,
      wake: `${sockPath('cur-reg')}#2026-09-04T08:00:00.000Z`,
    },
  });
  const injectOut = capture(() => status(SB, { task: CH_TASK, sessions: snap(CH_TASK, []) }));
  const injectLine = injectOut.split('\n').find((l) => l.includes('worker:cur')) ?? '';
  assert.ok(
    /alarm: inject handed over/.test(injectLine) && !/alarm: socket handed over/.test(injectLine),
    `promptobus status names the channel inject, not socket — ${injectLine || injectOut}`,
  );
});

test('contact takeover compares full identities and supports old short records', async () => {
  const TAKEN = 'taken-t20260903-010000';
  store.createTask(HOME, { id: TAKEN, title: 'an intercepted contact point', owner: SESSION });

  const OWN_SHORT = 'e8c5be23';
  const OWN_FULL = 'e8c5be23-dfef-4d20-bd96-e2a40a366b97';
  const ALIEN = '7f3a01bc-2210-4f61-9a0e-1c4d5e6f7a8b';
  store.upsertParticipant(HOME, TAKEN, store.participantRecord('worker:api', { name: 'w-taken', session: OWN_SHORT }));
  const TSOCK = sockPath('taken');
  const mine = registerWake(HOME, TAKEN, 'worker:api', {
    CLAUDE_CODE_MESSAGING_SOCKET: TSOCK,
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_SESSION_ID: OWN_FULL,
  });
  assert.ok(
    mine?.session === OWN_FULL && store.readWake(HOME, TAKEN, 'worker:api')?.session === OWN_FULL,
    `the log recognizes its own session by prefix — the record's short id against the full uuid — ${JSON.stringify(mine)}`,
  );
  const stolen = registerWake(HOME, TAKEN, 'worker:api', {
    CLAUDE_CODE_MESSAGING_SOCKET: sockPath('alien'),
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_SESSION_ID: ALIEN,
  });
  assert.ok(
    stolen === false && store.readWake(HOME, TAKEN, 'worker:api')?.socket === TSOCK,
    `a session that isn't its own does not get a contact point handed over for this address — the record is unchanged — ${JSON.stringify(store.readWake(HOME, TAKEN, 'worker:api'))}`,
  );

  store.upsertParticipant(HOME, TAKEN, store.participantRecord('worker:web', { name: 'w-web' }));
  assert.equal(
    registerWake(HOME, TAKEN, 'worker:web', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath('web'),
      CLAUDE_CODE_SESSION_ID: ALIEN,
    })?.socket,
    sockPath('web'),
    `for a record with no session id the gate stays quiet — the contact point can be handed over — ${JSON.stringify(store.readWake(HOME, TAKEN, 'worker:web'))}`,
  );

  store.writeWake(HOME, TAKEN, 'worker:api', { socket: sockPath('alien'), token: 't', session: ALIEN });
  store.sendMessage(HOME, TAKEN, {
    from: 'orchestrator',
    to: 'worker:api',
    type: 'task',
    body: 'a message to a deaf one',
  });
  const takenKnock = stubKnock();
  const takenRound = await wdn.wardenRound(HOME, TAKEN, { knock: takenKnock });
  const takenMark = (store.readHealth(HOME, TAKEN) ?? {})['worker:api'] ?? {};
  assert.ok(
    takenKnock.calls.length === 0 && takenMark.channel === 'self-wake' && String(takenMark.knockError).includes(ALIEN),
    `the warden does not knock a contact point held by someone else — fallback to self-wake — ${JSON.stringify(takenMark)} · knocks ${takenKnock.calls.length}`,
  );
  assert.ok(
    takenRound.events.filter((e) => e.includes('worker:api')).length === 1 &&
      (await wdn.wardenRound(HOME, TAKEN, { knock: takenKnock })).events.length === 0,
    `the reason is named in the warden log once, not every loop — ${JSON.stringify(takenRound.events)}`,
  );

  const takenStalled = blocked(
    TAKEN,
    [{ address: 'worker:api', name: 'w-taken', session: OWN_SHORT }],
    [{ name: 'w-taken', id: 'w1', pid: process.pid, status: 'busy', state: 'working' }],
  );
  assert.ok(
    takenStalled.length === 1 && takenStalled[0].kind === 'wake-taken' && takenStalled[0].reason.includes(ALIEN),
    `a deaf participant reaches the orchestrator report as its own kind of stall — ${JSON.stringify(takenStalled)}`,
  );
  assert.ok(
    /DEAF/.test(stallLine(takenStalled[0], TAKEN)) && /claude attach/.test(stallLine(takenStalled[0], TAKEN)),
    `the report line calls it deaf and names the route for a human — ${stallLine(takenStalled[0], TAKEN)}`,
  );

  const freshTaken = blocked(
    TAKEN,
    [
      {
        address: 'worker:api',
        name: 'w-taken',
        session: OWN_SHORT,
        started: new Date().toISOString(),
      },
    ],
    [{ name: 'w-taken', id: 'w1', pid: process.pid, status: 'busy', state: 'working' }],
  );
  assert.equal(
    freshTaken.length,
    0,
    `a freshly raised participant with an old contact point does not reach the report — registration window — ${JSON.stringify(freshTaken)}`,
  );
  const agedTaken = blocked(
    TAKEN,
    [
      {
        address: 'worker:api',
        name: 'w-taken',
        session: OWN_SHORT,
        started: new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString(),
      },
    ],
    [{ name: 'w-taken', id: 'w1', pid: process.pid, status: 'busy', state: 'working' }],
  );
  assert.ok(
    agedTaken.length === 1 && agedTaken[0].kind === 'wake-taken',
    `past the registration window the same participant reaches the report — the window does not cancel the branch — ${JSON.stringify(agedTaken)}`,
  );

  const TWIN = '7f3a01bc-2210-4f61-9a0e-1c4d5e6f7a8b';
  store.upsertParticipant(
    HOME,
    TAKEN,
    store.participantRecord('worker:full', {
      name: 'w-full',
      session: OWN_SHORT,
      sessionId: OWN_FULL,
    }),
  );
  assert.equal(
    registerWake(HOME, TAKEN, 'worker:full', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath('full'),
      CLAUDE_CODE_SESSION_ID: OWN_FULL,
    })?.session,
    OWN_FULL,
    `with a full id in the record, ownership is recognized by equality — ${JSON.stringify(store.readWake(HOME, TAKEN, 'worker:full'))}`,
  );

  assert.ok(
    registerWake(HOME, TAKEN, 'worker:full', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath('half'),
      CLAUDE_CODE_SESSION_ID: OWN_SHORT,
    }) === false && store.readWake(HOME, TAKEN, 'worker:full')?.socket === sockPath('full'),
    `half an identifier does not count as the owner — the rule is equality, not prefix — ${OWN_SHORT} · ${JSON.stringify(store.readWake(HOME, TAKEN, 'worker:full'))}`,
  );

  assert.ok(
    store
      .tailWardenLog(HOME, TAKEN, 20)
      .some((l) => l.includes(`contact-point handoff for address worker:full is refused`) && l.includes(OWN_FULL)),
    `the gate's refusal is recorded in the warden log — ${store.tailWardenLog(HOME, TAKEN, 5).join('\n')}`,
  );

  const takenOut = capture(() => status(SB, { task: TAKEN, sessions: snap(TAKEN, []) }));
  const takenLine = takenOut.split('\n').find((l) => l.includes('worker:api')) ?? '';
  assert.ok(
    /alarm: self-wake \(reason: contact point is held by session /.test(takenLine) && takenLine.includes(ALIEN),
    `promptobus status prints the fallback reason in the alarm line — ${takenLine || takenOut}`,
  );

  assert.ok(
    (store.readHealth(HOME, TAKEN)['worker:api'] ?? {}).selfWake === 'taken' &&
      (store.readHealth(HOME, TAKEN)['worker:api'] ?? {}).selfWakeChannel === null,
    `a hijacked contact point records the taken state, and names no channel — ${JSON.stringify(store.readHealth(HOME, TAKEN)['worker:api'] ?? {})}`,
  );

  assert.equal(
    registerWake(HOME, TAKEN, 'worker:web', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath('web2'),
      CLAUDE_CODE_SESSION_ID: TWIN,
    })?.session,
    TWIN,
    `with no full id in the record the rule stays the prefix — ${JSON.stringify(store.readWake(HOME, TAKEN, 'worker:web'))}`,
  );

  store.writeWake(HOME, TAKEN, 'worker:api', { socket: TSOCK, token: 't', session: OWN_FULL });
  const backKnock = stubKnock();
  await wdn.wardenRound(HOME, TAKEN, { knock: backKnock });
  assert.equal(
    backKnock.calls.length,
    1,
    `the owner rewrote the contact point with its own — the knock went out — ${JSON.stringify((store.readHealth(HOME, TAKEN) ?? {})['worker:api'] ?? {})}`,
  );
});

test('status distinguishes self-wake reasons, pull and historical marks', () => {
  const PROG = 'prognosis-t20260912-000000';
  store.createTask(HOME, { id: PROG, title: 'three self-wake states', owner: SESSION });
  const PROG_STATES = [
    [
      'worker:starting',
      {
        channel: 'self-wake',
        selfWake: 'starting',
        selfWakeChannel: null,
        knockError: 'no contact point — the participant did not hand over a socket',
      },
      null,
    ],
    [
      'worker:taken',
      {
        channel: 'self-wake',
        selfWake: 'taken',
        selfWakeChannel: null,
        knockError: 'contact point is held by session sess-alien, while the address is bound to sess-own',
      },
      { socket: sockPath('prog-taken'), token: 't', session: 'sess-own' },
    ],
    [
      'worker:refused',
      { channel: 'self-wake', selfWake: 'refused', selfWakeChannel: 'rpc', knockError: 'ENOENT' },
      { socket: sockPath('prog-refused'), token: 't', session: 'sess-own' },
    ],

    [
      'worker:legacy',
      { channel: 'self-wake', knockError: 'ENOENT' },
      { socket: sockPath('prog-legacy'), token: 't', session: 'sess-own' },
    ],

    ['worker:fresh', {}, null],
  ];
  const progHealth = {};
  for (const [addr, mark, wake] of PROG_STATES) {
    store.upsertParticipant(HOME, PROG, store.participantRecord(addr, { name: addr.split(':')[1] }));
    progHealth[addr] = mark;
    if (wake) store.writeWake(HOME, PROG, addr, wake);
  }
  store.writeHealth(HOME, PROG, progHealth);
  const progOut = capture(() => status(SB, { task: PROG, sessions: snap(PROG, []) }));
  const progLine = (addr) => progOut.split('\n').find((l) => l.includes(addr)) ?? '';

  const alarmOf = (addr) => (progLine(addr).match(/alarm: [^·]*/) ?? [''])[0].trim();

  const alarmCore = (addr) => alarmOf(addr).replace(/ \(reason:[^)]*\)/, '');
  const progAlarms = PROG_STATES.map(([addr]) => alarmOf(addr));

  store.upsertParticipant(HOME, PROG, store.participantRecord('worker:pull', { name: 'pull' }));
  store.writeHealth(HOME, PROG, { ...progHealth, 'worker:pull': { channel: 'pull', wake: null } });
  const pullOut = capture(() => status(SB, { task: PROG, sessions: snap(PROG, []) }));
  const pullLine = pullOut.split('\n').find((l) => l.includes('worker:pull')) ?? '';
  assert.ok(
    /alarm: pull/.test(pullLine) && !/self-wake/.test(pullLine) && !/clears on the first knock/.test(pullLine),
    `a pull participant gets its own alarm, not a self-wake prognosis — ${pullLine || pullOut}`,
  );

  assert.ok(
    !/starting up|stays until the channel accepts/.test(
      capture(() => status(SB, { task: PROG, sessions: snap(PROG, []) }))
        .split('\n')
        .find((l) => l.includes('worker:pull')) ?? '',
    ),
    `self-wake fields left by an earlier channel do not print under pull — ${pullLine}`,
  );

  store.upsertParticipant(HOME, PROG, store.participantRecord('worker:proto', { name: 'proto' }));
  store.writeHealth(HOME, PROG, { ...progHealth, 'worker:proto': { channel: 'self-wake', selfWake: 'toString' } });
  const protoLine =
    capture(() => status(SB, { task: PROG, sessions: snap(PROG, []) }))
      .split('\n')
      .find((l) => l.includes('worker:proto')) ?? '';
  assert.ok(
    !/native code|=>|\[object /.test(protoLine) && /starting up; clears on the first knock/.test(protoLine),
    `a selfWake naming a prototype key prints no function body, and falls back like an unset one — ${protoLine}`,
  );

  assert.ok(
    progAlarms.every((a) => a.startsWith('alarm: self-wake')),
    `every one of the five rows prints a self-wake line at all — ${JSON.stringify(progAlarms)}`,
  );
  const progCores = PROG_STATES.slice(0, 3).map(([addr]) => alarmCore(addr));
  assert.equal(
    new Set(progCores).size,
    3,
    `the three known states do not read alike once the reason is taken out — ${JSON.stringify(progCores)}`,
  );
  assert.notEqual(
    alarmCore('worker:starting'),
    alarmCore('worker:refused'),
    `start-up is distinguishable from a refusing channel without reading the journal — ${alarmCore('worker:starting')}  ||  ${alarmCore('worker:refused')}`,
  );
  assert.ok(
    /\brpc\b/.test(alarmOf('worker:refused')) && !/\brpc\b/.test(alarmOf('worker:taken')),
    `the refusing state names the channel the journal names — ${alarmOf('worker:refused')}  ||  ${alarmOf('worker:taken')}`,
  );
  assert.ok(
    alarmOf('worker:legacy').includes('alarm: self-wake') && alarmOf('worker:legacy').includes('ENOENT'),
    `a health record written before the field still prints its line, reason and all — ${alarmOf('worker:legacy') || progOut}`,
  );

  assert.equal(
    alarmCore('worker:fresh'),
    alarmCore('worker:starting'),
    `no health mark and no contact point reads as start-up, off the wake record alone — ${alarmCore('worker:fresh')}  ||  ${alarmCore('worker:starting')}`,
  );
});

test('a successor replaces the dead owner contact on claim', async (t) => {
  const HEIR_TASK = 'heir-t20260904-020000';
  const OLD_ORCH = 'sess-old-orch-warden';
  const NEW_ORCH = 'sess-new-orch-warden';
  store.createTask(HOME, { id: HEIR_TASK, title: 'claim rewrites the contact point', owner: OLD_ORCH });
  store.writeWake(HOME, HEIR_TASK, 'orchestrator', {
    socket: sockPath('old-dead'),
    token: 'old',
    session: OLD_ORCH,
  });
  store.upsertParticipant(
    HOME,
    HEIR_TASK,
    store.participantRecord('worker:api', { dismissed: new Date().toISOString() }),
  );
  store.sendMessage(HOME, HEIR_TASK, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'after an id change',
  });
  const beforeClaim = stubKnock({ ok: false, error: 'ENOENT' });
  await wdn.wardenRound(HOME, HEIR_TASK, { knock: beforeClaim });
  assert.ok(
    store.readHealth(HOME, HEIR_TASK).orchestrator?.knockError === 'ENOENT' &&
      store.readWake(HOME, HEIR_TASK, 'orchestrator')?.session === OLD_ORCH,
    `successor: before claim a knock to the dead socket falls back to self-wake — ${JSON.stringify(store.readHealth(HOME, HEIR_TASK).orchestrator)}`,
  );

  store.claimOwnership(HOME, HEIR_TASK, NEW_ORCH);
  const HEIR_SOCK = sockPath('heir-live');
  const handed = registerWake(
    HOME,
    HEIR_TASK,
    'orchestrator',
    {
      CLAUDE_CODE_MESSAGING_SOCKET: HEIR_SOCK,
      CLAUDE_CODE_MESSAGING_TOKEN: 'new',
      CLAUDE_CODE_SESSION_ID: NEW_ORCH,
    },
    NEW_ORCH,
  );
  assert.ok(
    handed?.socket === HEIR_SOCK && handed?.session === NEW_ORCH && store.taskOwner(HOME, HEIR_TASK) === NEW_ORCH,
    `successor: after claim the warden hands the contact point to the new session — ${JSON.stringify(handed)}`,
  );

  const afterClaim = stubKnock();
  const delivered = await wdn.wardenRound(HOME, HEIR_TASK, { knock: afterClaim });
  assert.ok(
    afterClaim.calls.length === 1 &&
      afterClaim.calls[0].endpoint.socket === HEIR_SOCK &&
      store.readHealth(HOME, HEIR_TASK).orchestrator?.channel === 'socket' &&
      !delivered.events.some((e) => /fell back to self-wake orchestrator/.test(e)),
    `successor: after claim the notification reaches the new socket — ${JSON.stringify({
      calls: afterClaim.calls.map((c) => c.endpoint.socket),
      health: store.readHealth(HOME, HEIR_TASK).orchestrator,
      events: delivered.events,
    })}`,
  );
  const heirSrv = createServer((c) => {
    c.end();
  });
  const heirListening = await listenTestSocket(heirSrv, HEIR_SOCK);
  if (heirListening.ok) t.after(() => new Promise((resolve) => heirSrv.close(resolve)));
  if (!heirListening.ok) {
    await t.test('successor status over a live socket requires local Unix sockets', { skip: heirListening.reason });
  } else {
    const liveOrch = capture(() => status(SB, { task: HEIR_TASK, sessions: snap(HEIR_TASK, []) }));
    assert.ok(
      /alarm: socket handed over/.test(liveOrch) && !/is dead since/.test(liveOrch),
      `successor: with a live socket after claim, status does not call the owner dead — ${liveOrch}`,
    );
  }

  const CLAIM_EMPTY = 'claim-empty-t20260904-050000';
  store.createTask(HOME, { id: CLAIM_EMPTY, title: 'claim without unread mail', owner: OLD_ORCH });
  store.writeWake(HOME, CLAIM_EMPTY, 'orchestrator', {
    socket: sockPath('empty-old'),
    token: 'old',
    session: OLD_ORCH,
  });
  store.writeHealth(HOME, CLAIM_EMPTY, {
    orchestrator: { channel: 'self-wake', knockError: 'ENOENT', triedAt: '2026-09-03T20:31:43.000Z' },
  });
  store.claimOwnership(HOME, CLAIM_EMPTY, NEW_ORCH);
  const emptyClaimOut = capture(() => status(SB, { task: CLAIM_EMPTY, sessions: snap(CLAIM_EMPTY, []) }));
  assert.ok(
    !/is dead since/.test(emptyClaimOut) && store.countInbox(HOME, CLAIM_EMPTY, 'orchestrator') === 0,
    `successor: a claim with an empty mailbox and no knock does not have status call the owner dead — ${emptyClaimOut}`,
  );
});
const R0 = Date.now();
const RESET_AT = new Date(R0 + 2 * 86_400_000).toISOString();
const QUOTA_STALL = {
  kind: 'limit',
  reason: "the last turn was refused: You've hit your usage limit. Try again at Sep 19th, 2026 12:15 PM.",
  reset: { said: 'Sep 19th, 2026 12:15 PM', at: RESET_AT },
};
const UNREAD_TIME = { ...QUOTA_STALL, reset: { said: '6:20am (Europe/Moscow)', at: null } };

test('a named reset holds new mail and retries until its deadline', async () => {
  const RESET_TASK = 'reset-t20260925-160000';
  store.createTask(HOME, { id: RESET_TASK, title: 'a quota with a reset date', owner: SESSION });
  store.upsertParticipant(HOME, RESET_TASK, store.participantRecord('orchestrator', { owner: SESSION }));
  store.upsertParticipant(HOME, RESET_TASK, store.participantRecord('worker:api', { name: `a2a-${RESET_TASK}-api` }));
  const RESET_ORCH_SOCK = sockPath('rso');
  giveSocket(RESET_TASK, 'orchestrator', RESET_ORCH_SOCK, 't');
  const rewriteResetWake = (n) =>
    registerWake(HOME, RESET_TASK, 'worker:api', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath(`rs${n}`),
      CLAUDE_CODE_MESSAGING_TOKEN: 't',
      CLAUDE_CODE_SESSION_ID: 'reset-session',
    });
  const resetSend = (body) =>
    store.sendMessage(HOME, RESET_TASK, { from: 'orchestrator', to: 'worker:api', type: 'task', body });
  const resetHealth = () => store.readHealth(HOME, RESET_TASK)['worker:api'];
  const resetView = (stall, busy = false) => ({ 'worker:api': { state: 'alive', busy, stall, id: 'rs1' } });
  const resetRound = (knock, sessions, now) => wdn.wardenRound(HOME, RESET_TASK, { knock, sessions, now });

  rewriteResetWake(1);
  resetSend('review');
  const rFirst = stubKnock();
  await resetRound(rFirst, resetView(null), R0);
  assert.equal(rFirst.calls.length, 1, 'reset: before any refusal the first knock goes out as always');

  rewriteResetWake(2);
  const rHeld = stubKnock();
  const heldTick = await resetRound(rHeld, resetView(QUOTA_STALL), R0 + 2000);
  assert.ok(
    rHeld.calls.length === 0 && heldTick.knocked.length === 0,
    `reset: a refusal naming a reset holds the knock a rewritten contact point asks for — ${String(rHeld.calls.length)}`,
  );
  assert.ok(
    heldTick.events.filter((e) => e.startsWith('knocks held worker:api')).length === 1 &&
      heldTick.events.some((e) => e.includes(`unreachable until ${RESET_AT}`)) &&
      resetHealth().hold?.at === RESET_AT,
    `reset: the hold is journalled once with the named time, and kept in health — ${JSON.stringify({ events: heldTick.events, health: resetHealth() })}`,
  );

  rewriteResetWake(3);
  resetSend('one more');
  const rGrew = stubKnock();
  const grewTick = await resetRound(rGrew, resetView(QUOTA_STALL, true), R0 + 4000);
  const rThreshold = stubKnock();
  await resetRound(rThreshold, resetView(QUOTA_STALL), R0 + wdn.KNOCK_RETRY_SEC * 1000 + 5000);
  assert.ok(
    rGrew.calls.length === 0 && rThreshold.calls.length === 0,
    `reset: neither a new message, a rewritten point, nor the retry threshold knocks before the time — ${rGrew.calls.length} · ${rThreshold.calls.length}`,
  );
  assert.ok(
    !grewTick.events.some((e) => e.startsWith('knocks held')),
    `reset: the same sighting is not journalled again — ${JSON.stringify(grewTick.events)}`,
  );

  const heldOut = capture(() => status(SB, { task: RESET_TASK, sessions: resetView(QUOTA_STALL, true) }));
  const heldLine = heldOut.split('\n').find((l) => l.includes('worker:api ·')) ?? '';
  assert.ok(
    heldLine.includes(`UNREACHABLE until ${RESET_AT}`) &&
      heldLine.includes(`knocks held: the harness named a reset — ${RESET_AT}`) &&
      !/the turn is running|STALLED/.test(heldLine),
    `reset: status shows the participant unreachable until the named time, not a running turn — ${heldLine || heldOut}`,
  );

  const rAfter = stubKnock();
  await resetRound(rAfter, resetView(QUOTA_STALL), Date.parse(RESET_AT) + 1000);
  assert.ok(
    rAfter.calls.length === 1 && resetHealth().hold === undefined,
    `reset: past the named time the knocks resume and the hold is dropped — ${rAfter.calls.length} · ${JSON.stringify(resetHealth())}`,
  );

  const T_UNREAD = Date.parse(RESET_AT) + 1000;
  rewriteResetWake(4);
  const rUnread = stubKnock();
  const unreadTick = await resetRound(rUnread, resetView(UNREAD_TIME), T_UNREAD + 2000);
  const rProbe = stubKnock();
  await resetRound(rProbe, resetView(UNREAD_TIME), T_UNREAD + wdn.KNOCK_RETRY_SEC * 1000 + 1000);
  assert.ok(
    rUnread.calls.length === 0 &&
      rProbe.calls.length === 1 &&
      unreadTick.events.some(
        (e) =>
          e.includes('«6:20am (Europe/Moscow)», which does not parse') &&
          e.includes(`probed every ${wdn.KNOCK_RETRY_SEC} s`),
      ),
    `reset: a time that does not parse is said as such, and probed only at the retry pace — ${JSON.stringify({ unread: rUnread.calls.length, probe: rProbe.calls.length, events: unreadTick.events })}`,
  );

  const PLAIN_FAIL = { kind: 'failed', reason: 'the last turn ended failed: invalid_request_error: probe' };
  rewriteResetWake(5);
  const rPlain = stubKnock();
  await resetRound(rPlain, resetView(PLAIN_FAIL), T_UNREAD + wdn.KNOCK_RETRY_SEC * 1000 + 3000);
  assert.ok(
    rPlain.calls.length === 1 && resetHealth().hold === undefined,
    `reset: a failure with no named reset still retries on a rewritten point — ${String(rPlain.calls.length)}`,
  );

  const rReport = stubKnock();
  const reported = await wdn.reportStalls(HOME, RESET_TASK, {
    sessions: resetView(QUOTA_STALL),
    knock: rReport,
    now: R0,
  });
  assert.ok(
    rReport.calls.length === 1 &&
      rReport.calls[0].endpoint?.socket === RESET_ORCH_SOCK &&
      rReport.calls[0].body.includes('unreachable from promptobus') &&
      rReport.calls[0].body.includes(`worker:api is unreachable until ${RESET_AT}`) &&
      reported.some((l) => l.startsWith(`reported to orchestrator: worker:api is unreachable until ${RESET_AT}`)) &&
      reported.some((l) => l.includes(`worker:api UNREACHABLE until ${RESET_AT}`)),
    `reset: the orchestrator gets one postcard naming the address and the time — ${JSON.stringify({ calls: rReport.calls, reported })}`,
  );
  await wdn.reportStalls(HOME, RESET_TASK, { sessions: resetView(QUOTA_STALL), knock: rReport, now: R0 + 30_000 });
  await wdn.reportStalls(HOME, RESET_TASK, { sessions: resetView(PLAIN_FAIL), knock: rReport, now: R0 + 60_000 });
  assert.equal(
    rReport.calls.length,
    1,
    'reset: the same sighting is not reported twice, and a plain failure sends no postcard',
  );
});

test('repeated contact changes cannot bypass a reset hold', async () => {
  const LOOP_TASK = 'reset-loop-t20260925-170000';
  store.createTask(HOME, { id: LOOP_TASK, title: 'a quota in the loop', owner: SESSION });
  store.upsertParticipant(HOME, LOOP_TASK, store.participantRecord('worker:api', { name: `a2a-${LOOP_TASK}-api` }));
  let loopTurns = 0;
  const loopWake = () =>
    registerWake(HOME, LOOP_TASK, 'worker:api', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath(`lp${loopTurns}`),
      CLAUDE_CODE_MESSAGING_TOKEN: 't',
      CLAUDE_CODE_SESSION_ID: 'loop-session',
    });
  let loopState = null;
  const loopSnapshot = () => ({ 'worker:api': { state: 'alive', busy: false, stall: loopState, id: 'lp1' } });
  const loopKnock = stubKnock(() => {
    loopTurns += 1;
    loopState = QUOTA_STALL;
    loopWake();
    return { ok: true };
  });
  loopWake();
  store.sendMessage(HOME, LOOP_TASK, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'review' });
  let loopSessions = loopSnapshot();
  for (let i = 0; i < 12; i += 1) {
    if (i === 5)
      store.sendMessage(HOME, LOOP_TASK, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'more' });
    const tick = await wdn.wardenRound(HOME, LOOP_TASK, {
      knock: loopKnock,
      sessions: loopSessions,
      now: R0 + i * 2000,
    });
    loopSessions = wdn.reinspectKnocked(HOME, LOOP_TASK, loopSessions, tick.knocked, loopSnapshot);
  }
  const heldLines = store.tailWardenLog(HOME, LOOP_TASK, 200).filter((l) => l.includes('knocks held worker:api'));
  assert.equal(
    loopKnock.calls.length,
    1,
    'reset loop: the knock that met the refusal is the last one before the named time',
  );
  assert.ok(
    heldLines.length === 1 && heldLines[0].includes(`unreachable until ${RESET_AT}`),
    `reset loop: the journal says "knocks held" once — ${JSON.stringify(heldLines)}`,
  );
});

test('reset time uses the last matching event and the zone at the next occurrence', async () => {
  assert.equal(
    namedReset(LIMIT, Date.parse('2026-08-27T00:50:09.606Z'))?.at,
    '2026-08-27T03:20:00.000Z',
    'wall time: seen before 6:20 Moscow, the reset is that same morning',
  );
  assert.equal(
    namedReset(LIMIT, Date.parse('2026-08-27T04:00:00.000Z'))?.at,
    '2026-08-28T03:20:00.000Z',
    'wall time: seen after 6:20 Moscow, the reset is the next morning',
  );
  assert.equal(
    namedReset("You've hit your session limit · resets 7pm (Europe/Moscow)", Date.parse('2026-08-25T12:36:26.387Z'))
      ?.at,
    '2026-08-25T16:00:00.000Z',
    'wall time: a pm hour and a hour without minutes',
  );
  assert.equal(
    namedReset('limit · resets 6:20am (America/New_York)', Date.parse('2026-11-01T03:00:00.000Z'))?.at,
    '2026-11-01T11:20:00.000Z',
    'wall time: the offset is the one in force at the reset, across a daylight-saving change',
  );
  assert.ok(
    namedReset('limit · resets 6:20am (Mars/Olympus)', Date.now())?.at === null &&
      namedReset('limit · resets 3pm', Date.now())?.at === null &&
      JSON.stringify(namedReset(LIMIT)) === JSON.stringify({ said: '6:20am (Europe/Moscow)', at: null }),
    'wall time: an unknown zone, no zone, or no moment the line was seen leaves the time unread',
  );

  mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'lim1'), { recursive: true });
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'lim1', 'state.json'),
    JSON.stringify({ state: 'blocked', detail: LIMIT }),
  );
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'lim1', 'timeline.jsonl'),
    [
      { at: '2026-08-27T00:50:02.318Z', state: 'working', detail: 'Listing tests' },
      { at: '2026-08-27T00:50:09.606Z', state: 'blocked', detail: LIMIT },
      { at: '2026-08-27T00:51:10.000Z', state: 'blocked', detail: LIMIT },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  assert.ok(
    sessionDetailAt('lim1', LIMIT, CLAUDE_HOME) === Date.parse('2026-08-27T00:51:10.000Z') &&
      sessionDetailAt('lim1', 'other', CLAUDE_HOME) === null &&
      sessionDetailAt('abc123', LIMIT, CLAUDE_HOME) === null,
    'sessionDetailAt: the latest timeline entry carrying the line, or null',
  );
  const wasConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_HOME;
  const limStall = sessionStall({ id: 'lim1', state: 'blocked' });
  if (wasConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = wasConfig;
  assert.ok(
    limStall?.kind === 'limit' && limStall.reset?.at === '2026-08-27T03:20:00.000Z',
    `sessionStall: a Claude limit line is held to the wall time after the line was written — ${JSON.stringify(limStall)}`,
  );
});

test('an unreadable reset permits the first probe only', async () => {
  const NEVER_TASK = 'reset-never-t20260925-180000';
  store.createTask(HOME, { id: NEVER_TASK, title: 'a quota before the first knock', owner: SESSION });
  store.upsertParticipant(HOME, NEVER_TASK, store.participantRecord('worker:api', { name: `a2a-${NEVER_TASK}-api` }));
  const neverWake = (n) =>
    registerWake(HOME, NEVER_TASK, 'worker:api', {
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath(`nv${n}`),
      CLAUDE_CODE_MESSAGING_TOKEN: 't',
      CLAUDE_CODE_SESSION_ID: 'never-session',
    });
  neverWake(1);
  store.sendMessage(HOME, NEVER_TASK, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'review' });
  const neverView = { 'worker:api': { state: 'alive', busy: false, stall: UNREAD_TIME, id: 'nv1' } };
  const nFirst = stubKnock();
  await wdn.wardenRound(HOME, NEVER_TASK, { knock: nFirst, sessions: neverView, now: R0 });
  neverWake(2);
  const nMoved = stubKnock();
  await wdn.wardenRound(HOME, NEVER_TASK, { knock: nMoved, sessions: neverView, now: R0 + 2000 });
  assert.ok(
    nFirst.calls.length === 1 && nMoved.calls.length === 0,
    `reset: an unparsed time on a never-knocked address is probed at once, and not again on a rewritten point — ${nFirst.calls.length} · ${nMoved.calls.length}`,
  );
});

test('the orchestrator journals its own reset without a postcard', async () => {
  const SELF_TASK = 'reset-self-t20260925-180500';
  store.createTask(HOME, { id: SELF_TASK, title: 'the orchestrator’s quota', owner: SESSION });
  store.upsertParticipant(
    HOME,
    SELF_TASK,
    store.participantRecord('orchestrator', { owner: SESSION, name: 'Orchestrator: quota' }),
  );
  const selfKnock = stubKnock();
  const selfLines = await wdn.reportStalls(HOME, SELF_TASK, {
    sessions: { orchestrator: { state: 'alive', busy: false, stall: QUOTA_STALL, id: 'os1' } },
    knock: selfKnock,
    now: R0,
  });
  assert.ok(
    selfKnock.calls.length === 0 &&
      selfLines.some(
        (l) =>
          l ===
          `could not report to orchestrator (the refusal is its own): orchestrator is unreachable until ${RESET_AT}`,
      ),
    `reset: the orchestrator's own named reset sends no postcard and journals why — ${JSON.stringify(selfLines)}`,
  );
});

test('reinspection bypasses cached sessions after a quota refusal', () => {
  const CACHE_TASK = 'reset-cache-t20260925-181000';
  const CACHE_NAME = 'Worker: quota in the cache';
  store.createTask(HOME, { id: CACHE_TASK, title: 'a quota and the list cache', owner: SESSION });
  store.upsertParticipant(HOME, CACHE_TASK, store.participantRecord('worker:api', { name: CACHE_NAME }));
  const CACHE_BIN = path.join(SB, 'cache-bin');
  const CACHE_LIST = path.join(SB, 'cache-list.json');
  stubCommand(
    CACHE_BIN,
    'claude',
    [
      "import { readFileSync } from 'node:fs';",
      `process.stdout.write(readFileSync(${JSON.stringify(CACHE_LIST)}, 'utf8'));`,
    ].join('\n'),
  );
  mkdirSync(path.join(CLAUDE_HOME, 'jobs', 'cq1'), { recursive: true });
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'cq1', 'state.json'),
    JSON.stringify({ state: 'blocked', detail: LIMIT }),
  );
  writeFileSync(
    path.join(CLAUDE_HOME, 'jobs', 'cq1', 'timeline.jsonl'),
    `${JSON.stringify({ at: '2026-08-27T00:50:09.606Z', state: 'blocked', detail: LIMIT })}\n`,
  );
  const cacheBack = withStubPath(CACHE_BIN);
  const cacheConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_HOME;
  let cacheView;
  try {
    writeFileSync(
      CACHE_LIST,
      JSON.stringify([{ id: 'cq1', name: CACHE_NAME, pid: process.pid, state: 'working', status: 'busy' }]),
    );
    const primed = snapshotOf(store.readTask(HOME, CACHE_TASK).participants);
    writeFileSync(
      CACHE_LIST,
      JSON.stringify([{ id: 'cq1', name: CACHE_NAME, pid: process.pid, state: 'blocked', status: 'idle' }]),
    );
    cacheView = wdn.reinspectKnocked(HOME, CACHE_TASK, primed, ['worker:api'])?.['worker:api'];
  } finally {
    cacheBack();
    if (cacheConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = cacheConfig;
  }
  assert.ok(
    cacheView?.stall?.kind === 'limit' && cacheView.stall.reset?.at === '2026-08-27T03:20:00.000Z',
    `reset: the re-inspection after a knock reads the Claude list afresh and sees the named reset — ${JSON.stringify(cacheView)}`,
  );
});
