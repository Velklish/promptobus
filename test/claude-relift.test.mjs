import './home.mjs';
await import('./routing-fixture.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
// Relift stand: a Claude Code worker lifted again on its address hears the warden before its
// first turn ends, on a stub `--bg` that ignores `--session-id` as claude 2.1.284 does. Run: npm test

import { scheduled, observe, receipt } from './fixture-order.mjs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { listenTestSocket, makeSandbox, makeSockPath } from './sandbox.mjs';
import {
  BG_SESSION_ID_WARNING,
  harnessSessions,
  installHarness,
  pidAlive,
  planParticipant,
  readLog,
  readTrace,
  setHarnessMode,
  stopAll,
  waitFor,
} from './harness.mjs';
import { buildWorkspace, cli, store } from './scenario.mjs';

const { wardenRound } = await import('../lib/warden.js');
const { snapshotOf } = await import('../lib/drivers.js');

const SB = makeSandbox('promptobus-test-relift-');
const sock = makeSockPath('a2h-');
const probe = net.createServer();
const permission = await listenTestSocket(probe, sock('sandbox-bind-probe'));
if (permission.ok) await new Promise((resolve) => probe.close(resolve));

const { home: HARNESS, restore } = await installHarness({ binDir: path.join(SB, 'bin'), sock });
const { ws, repo } = buildWorkspace(SB);
const HOME = path.join(ws, '.promptobus');
const TASK = 'relift-t20261004-120000';
const ORCH = 'orch-relift-stand';
const WORKER = 'worker:relift';
const NOID = 'worker:noid';
const orchEnv = { ...process.env, CLAUDE_CODE_SESSION_ID: ORCH, PROMPTOBUS_HOME: HOME };
const brief = path.join(SB, 'brief.md');
writeFileSync(brief, '# Relift stand\n\nA scripted participant; nothing to do.\n');
store.createTask(HOME, { id: TASK, title: 'relift stand', owner: ORCH });

const recordOf = (addr) => store.participantOf(store.readTask(HOME, TASK), addr);
const liveSession = (addr) => {
  const ref = recordOf(addr)?.sessionRef;
  return harnessSessions(HARNESS).find((s) => s.name === ref && pidAlive(s.pid)) ?? null;
};
const notesOf = (addr, session, kind) =>
  readTrace(HARNESS, addr).filter((n) => n.session === session && n.kind === kind);
const spawnWorker = (worker) =>
  cli(['spawn', '--harness', 'claude', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', worker], {
    cwd: ws,
    env: orchEnv,
  });
const settle = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const releaseTurn = path.join(SB, 'release-relift');
const holdTurn = !scheduled('guard-first');
async function runStand() {
  if (!permission.ok) {
    await test('Claude Code relift stand', { skip: permission.reason }, () => {});
    return;
  }
  let s1, s2;
  await test(`Claude relift replaces a dead session with a stale contact`, async (t) => {
    setHarnessMode(HARNESS, { bgIgnoresSessionId: true, bgAwaitsHandshake: true });
    const hold = holdTurn ? { untilFile: releaseTurn } : { wait: 9000 };
    planParticipant(HARNESS, WORKER, { turns: [{ do: [hold], detail: 'first turn' }, { do: [] }] });

    const first = spawnWorker('relift');
    await t.test('stand: the first lift of the worker succeeds', () =>
      assert.equal(first.status, 0, first.out.slice(-600)),
    );
    s1 = liveSession(WORKER);
    const held = await waitFor(
      () => (store.readWake(HOME, TASK, WORKER)?.session === s1?.sessionId ? s1.sessionId : null),
      { timeoutMs: 20000 },
    );
    await t.test('stand: before the relift the contact point names the first session', () => {
      const context = `${JSON.stringify(store.readWake(HOME, TASK, WORKER))} · ${JSON.stringify(s1)}`;
      assert.ok(!!held, context);
      assert.equal(held, s1?.sessionId, context);
    });

    spawnSync('claude', ['stop', s1?.id ?? 'none'], { encoding: 'utf8', env: process.env });
    const dead = await waitFor(() => !pidAlive(s1?.pid) && !harnessSessions(HARNESS).some((s) => s.id === s1?.id), {
      timeoutMs: 10000,
    });
    await t.test('stand: the first session is dead and its record is gone, while its contact point stays', () => {
      const context = JSON.stringify(store.readWake(HOME, TASK, WORKER));
      assert.ok(dead, context);
      assert.equal(store.readWake(HOME, TASK, WORKER)?.session, s1?.sessionId, context);
    });
  });

  await test(`the first warden knock reaches the replacement before its guard`, async (t) => {
    await t.test(
      'stand: the relift succeeds, and the stub --bg ignored --session-id with the warning 2.1.284 prints',
      () => {
        const again = spawnWorker('relift');
        const context = JSON.stringify({
          output: again.out,
          trace: readTrace(HARNESS, WORKER),
          sessions: harnessSessions(HARNESS).map((session) => ({ ...session, log: readLog(HARNESS, session.id, 20) })),
        });
        assert.equal(again.status, 0, context);
        assert.ok(again.out.includes(BG_SESSION_ID_WARNING), context);
      },
    );
    s2 = liveSession(WORKER);
    if (holdTurn) {
      await t.test('held the new session before delaying send', async () => {
        const reached = await observe('relift turn held', () => notesOf(WORKER, s2?.id, 'turn-held')[0], 10000);
        assert.ok(!!reached);
      });
      if (scheduled('held-turn')) await settle(9010);
    }
    if (scheduled('guard-first')) {
      const guard = await observe('relift guard before send', () => notesOf(WORKER, s2?.id, 'guard')[0], 20000);
      await t.test('schedule reached the relifted session guard', () =>
        assert.ok(!!guard, JSON.stringify(readTrace(HARNESS, WORKER))),
      );
    }
    const sent = cli(['send', WORKER, '--task', TASK, '--type', 'task', '--body', 'mail after the relift'], {
      cwd: ws,
      env: orchEnv,
    });
    await t.test('stand: the orchestrator sends to the relifted worker', () => assert.equal(sent.status, 0, sent.out));

    const mail = store
      .peekInbox(HOME, TASK, WORKER)
      .messages.find((m) => m.body === 'mail after the relift' && m.sender === store.addrDir('orchestrator'));
    await t.test('the sent task is identifiable in the mailbox', () => assert.ok(!!mail?.ts, sent.out));
    let knocked = [];
    for (let i = 0; i < 20 && !knocked.length; i += 1) {
      await wardenRound(HOME, TASK, { sessions: snapshotOf(store.readTask(HOME, TASK).participants) });
      knocked = notesOf(WORKER, s2?.id, 'knock').filter(
        (n) => mail && n.tokenOk && n.body?.includes(`task from orchestrator · ${mail.ts}:`),
      );
      if (!knocked.length) await settle(200);
    }
    const ended = notesOf(WORKER, s2?.id, 'guard');
    if (scheduled('guard-first') || scheduled('held-turn'))
      receipt('after send and warden round', { sent: sent.status, knocked, ended });
    await t.test('relift: the warden knock reaches the new session before its first turn ends', () => {
      const context = `knocks ${JSON.stringify(knocked)} · turn ends ${JSON.stringify(ended)} · log: ${readLog(HARNESS, s2?.id, 8)}`;
      assert.ok(knocked.length > 0, context);
      assert.ok(!ended.length || knocked[0].at < ended[0].at, context);
    });
    if (holdTurn) {
      await t.test('the relift barrier still holds at the ordering assertion', () => assert.ok(!ended.length));
      writeFileSync(releaseTurn, 'checked');
      await t.test('the released turn reached the guard', async () =>
        assert.ok(!!(await observe('released guard', () => notesOf(WORKER, s2?.id, 'guard')[0], 10000))),
      );
      const trace = readTrace(HARNESS, WORKER).filter((n) => n.session === s2.id);
      const ack = trace.findIndex((n) => n.kind === 'turn-released' && n.value === 'checked');
      await t.test('the participant acknowledged release before the guard without an action failure', () => {
        const context = JSON.stringify(trace);
        assert.ok(ack >= 0, context);
        assert.ok(ack < trace.findIndex((n) => n.kind === 'guard'), context);
        assert.ok(!trace.some((n) => n.kind === 'action-failed'), context);
      });
      receipt('release acknowledgment', { ack: trace[ack], mail: mail?.ts });
    }
  });
  await test(`handshake and status use the replacement identity`, async (t) => {
    const record = recordOf(WORKER);
    await t.test("relift: the participant record names the session's own id, not the UUID chosen before launch", () => {
      const context = JSON.stringify({ record: record?.metadata, s2 });
      assert.ok(!!s2?.sessionId, context);
      assert.equal(record?.metadata?.sessionId, s2.sessionId, context);
    });
    await t.test('relift: the contact point names the new session', () =>
      assert.equal(
        store.readWake(HOME, TASK, WORKER)?.session,
        s2?.sessionId,
        JSON.stringify(store.readWake(HOME, TASK, WORKER)),
      ),
    );
    const before = notesOf(WORKER, s2?.id, 'wake-before-handshake')[0];
    await t.test('relift: verified SessionStart replaced the dead contact before the HTTP handshake', () => {
      const context = JSON.stringify(before);
      assert.ok(!!before, context);
      assert.equal(before.held, s2?.sessionId, context);
    });

    // Past the spawn grace a point held by another session reads as a deaf channel; the stand
    // moves `started` back rather than wait out the grace.
    store.upsertParticipant(HOME, TASK, {
      ...record,
      metadata: { ...record.metadata, started: new Date(Date.now() - 120000).toISOString() },
    });
    await t.test('relift: status prints no deaf channel for the relifted worker', () => {
      const printed = cli(['status', '--task', TASK], { cwd: ws, env: orchEnv });
      const context = printed.out.slice(-1500);
      assert.equal(printed.status, 0, context);
      assert.doesNotMatch(String(printed.out), /deaf/, context);
      assert.ok(!printed.out.includes(`held by session ${s1?.sessionId}`), context);
    });
  });

  await test(`handshake establishes identity when the agent list omits the id`, async (t) => {
    setHarnessMode(HARNESS, { bgIgnoresSessionId: true, bgAwaitsHandshake: true, listsNoSessionId: true });
    planParticipant(HARNESS, NOID, { turns: [{ do: [{ wait: 3000 }], detail: 'first turn' }] });
    const noid = spawnWorker('noid');
    const s3 = liveSession(NOID);
    await t.test('no-id harness: the lift succeeds when claude agents names no session id', () => {
      const context = JSON.stringify({
        output: noid.out,
        trace: readTrace(HARNESS, NOID),
        sessions: harnessSessions(HARNESS).map((session) => ({ ...session, log: readLog(HARNESS, session.id, 20) })),
      });
      assert.equal(noid.status, 0, context);
      assert.ok(!!s3, context);
    });
    await t.test("no-id harness: the record is bound to the session's own id from its handshake", () => {
      const context = JSON.stringify({ record: recordOf(NOID)?.metadata, wake: store.readWake(HOME, TASK, NOID), s3 });
      assert.ok(!!s3?.sessionId, context);
      assert.equal(recordOf(NOID)?.metadata?.sessionId, s3.sessionId, context);
      assert.equal(store.readWake(HOME, TASK, NOID)?.session, s3.sessionId, context);
    });
  });
}

try {
  await runStand();
} finally {
  if (holdTurn) writeFileSync(releaseTurn, 'release');
  const left = await stopAll(HARNESS);
  await test('no participant processes left after the stand', () => assert.equal(left.length, 0, JSON.stringify(left)));
  restore();
}
