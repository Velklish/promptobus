import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox, makeSockDir, writeHostConfig } from './sandbox.mjs';
import { taskServiceFixture } from './task-service-fixture.mjs';
import { processState } from '../lib/service-state.js';
import { PROMPTOBUS_BIN, buildWorkspace, cli, store } from './scenario.mjs';
import { diagnoseTrace, installHarness, planParticipant, readTrace, serverDir } from './harness-cursor.mjs';
import { waitFor } from './harness.mjs';
test('a single Cursor pane receives idle and queued answers over one MCP session', async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SB = makeSandbox('promptobus-cursor-wake-');
  const { home: HARNESS, restore } = await installHarness({ binDir: path.join(SB, 'bin'), bundledRuntime: true });
  let service,
    env,
    closed = false,
    spawnedWorker = false;
  t.after(async () => {
    try {
      if (!service || closed) return;
      writeFileSync(RELEASE_FILE, 'release\n');
      if (spawnedWorker) cli(['done', '--task', TASK], { cwd: ws, env });
      await service.close();
    } finally {
      restore();
    }
  });
  const start = performance.now();
  const phase = (label) => t.diagnostic(label + ' at ' + Math.round(performance.now() - start) + 'ms');

  const { cursorDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-cursor.js')).href);
  const { readTmuxSessions, readSession, CURSOR_TMUX_SERVER } = await import(
    pathToFileURL(path.join(here, '..', 'lib', 'cursor-persist.js')).href
  );
  const { requiredTmuxSessions } = await import('../scripts/tmux-check.mjs');
  const tmuxSessions = (options) => requiredTmuxSessions(readTmuxSessions, options);
  const BIN_DIR = path.join(SB, 'bin');
  const resolvedTmux =
    (process.env.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, 'tmux'))
      .find((file) => existsSync(file)) ?? null;
  assert.ok(
    resolvedTmux !== null && path.dirname(resolvedTmux) === BIN_DIR,
    `the tmux this run resolves is the stand's stub, not the machine's binary — ${resolvedTmux} · stand bin ${BIN_DIR}`,
  );

  const TASK = 'cursorwake-t20260903-000000';
  const WORKER = 'worker:wake';
  const ORCH_SESSION = `orch-wake-${process.pid}`;
  const MARK = {
    first: 'WAKE-STATUS-1',
    second: 'WAKE-STATUS-2',
    third: 'WAKE-RESULT-3',
    answerA: 'WAKE-ANSWER-A',
    answerB: 'WAKE-ANSWER-B',
  };

  const RELEASE_FILE = path.join(SB, 'release-woken-turn');

  const { ws, repo } = buildWorkspace(SB);
  writeHostConfig(ws, { tools: ['claude', 'cursor'] });
  const home = path.join(ws, '.promptobus');
  const brief = path.join(SB, 'brief.md');
  writeFileSync(brief, '# Cursor participant wake\n\nFollow the stand script.\n');
  const report = (type, body) => ({ tool: 'promptobus_send', args: { to: 'orchestrator', type, body } });
  const mailbox = { tool: 'promptobus_mailbox' };
  planParticipant(HARNESS, WORKER, {
    turns: [
      { do: [report('status', MARK.first + ': first turn')] },
      { do: [mailbox, report('status', MARK.second + ': woken by the first message'), { untilFile: RELEASE_FILE }] },
      { do: [mailbox, report('result', MARK.third + ': delivered on the next turn')] },
    ],
  });
  service = await taskServiceFixture({
    workspace: ws,
    home,
    task: TASK,
    socketDirectory: makeSockDir('a2s-').dir,
  });
  env = { ...service.env, CLAUDE_CODE_SESSION_ID: ORCH_SESSION };
  const answer = (body) =>
    store.sendMessage(home, TASK, { from: 'orchestrator', to: WORKER, type: 'answer', body }).message;
  async function expectReport(marker, timeoutMs, tail) {
    const message = await waitFor(
      () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(marker)) ?? null,
      { timeoutMs },
    );
    if (!message)
      assert.fail(
        `missing ${marker}: ${JSON.stringify(message)} · warden journal: ${store.tailWardenLog(home, TASK).slice(-tail).join(' | ')} · ${diagnoseTrace(HARNESS, WORKER)}`,
      );
  }
  const wardenEnv = { ...env };
  delete wardenEnv.PROMPTOBUS_WARDEN;
  store.createTask(home, { id: TASK, title: 'waking a Cursor participant', owner: ORCH_SESSION });
  const wardenLog = path.join(SB, 'warden.out');
  const spawned = cli(
    ['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'wake', '--harness', 'cursor'],
    { cwd: ws, env },
  );
  spawnedWorker = spawned.status === 0;
  assert.ok(
    spawned.status === 0 && /worker worker:wake lifted/.test(spawned.out),
    `the Cursor participant is up, and its session is live — ${spawned.out.slice(-400)}`,
  );

  const wp = store.participantOf(store.readTask(home, TASK), WORKER);
  const ref = wp?.sessionRef ?? '';
  assert.ok(
    wp?.harness === 'cursor' && wp?.capabilities?.activation === 'push',
    `the participant capabilities snapshot declares push — the warden will wake it — ${JSON.stringify(wp?.capabilities)}`,
  );

  const record = readSession(ref, env);
  const panePid = record?.panePid ?? null;
  assert.ok(
    !!record?.sessionName &&
      existsSync(path.join(serverDir(HARNESS, CURSOR_TMUX_SERVER), 'sessions', `${record.sessionName}.json`)),
    `the session state sits in THIS run's stand home — a neighbouring run has its own — ${record?.sessionName} · ${path.join(serverDir(HARNESS, CURSOR_TMUX_SERVER), 'sessions')}`,
  );

  const wake0 = await waitFor(() => store.readWake(home, TASK, WORKER), { timeoutMs: 30000 });
  assert.ok(
    typeof wake0?.socket === 'string' && /#\d+$/.test(wake0.socket) && wake0.session === record?.chatId,
    `end of turn handed over a contact point with a turn counter — that is how the warden sees the change — ${JSON.stringify(wake0)} · chat ${record?.chatId}`,
  );

  await expectReport(MARK.first, 30000, 6);
  assert.ok(Number.isInteger(panePid) && panePid > 1, 'owned pane PID');
  function expectSamePane() {
    const sessions = tmuxSessions({ env });
    assert.equal(readSession(ref, env)?.panePid, panePid);
    assert.equal(sessions.filter((s) => s.name === record.sessionName).length, 1, JSON.stringify(sessions));
  }
  // The late-join heartbeat is exercised in shared-warden-lifecycle. Start with the real pane visible here.
  const warden = spawn(process.execPath, [PROMPTOBUS_BIN, 'warden', '--task', TASK], {
    cwd: ws,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: wardenEnv,
  });
  const keep = (c) => {
    try {
      appendFileSync(wardenLog, c);
    } catch {
      /* sandbox already gone */
    }
  };
  warden.stdout.on('data', keep);
  warden.stderr.on('data', keep);

  const live = await waitFor(() => store.liveWarden(home, TASK), { timeoutMs: 20000 });
  assert.ok(!!live?.pid, `the task warden is up as a real process — ${JSON.stringify(live)}`);

  phase('warden ready');
  const deliveredBeforeA = store.readHealth(home, TASK)[WORKER]?.deliveredAt ?? null;
  phase('idle answer sent');
  const answerA = answer(MARK.answerA + ': the session was idle').id;
  await expectReport(MARK.second, 60000, 6);
  phase('idle answer handled');
  expectSamePane();
  const deliveryA = await waitFor(
    () => {
      const health = store.readHealth(home, TASK)[WORKER];
      return (
        health?.deliveredAt &&
        health.deliveredAt !== deliveredBeforeA &&
        health.unread === 0 &&
        health.knockedAt === null &&
        store.historyHeaders(home, TASK, WORKER).some((message) => message.id === answerA)
      );
    },
    { timeoutMs: 30000 },
  );
  assert.ok(
    Boolean(deliveryA),
    `the warden acknowledged answer A before answer B was sent — ${JSON.stringify(store.readHealth(home, TASK)[WORKER])}`,
  );

  phase('busy answer sent');
  const answerB = answer(MARK.answerB + ': the answer arrived during a turn');
  // The stand's tmux Enter producer persists this queue before the held turn can consume it.
  // Notifications carry metadata, never message bodies: bind the receipt to B's actual preview.
  const queue = path.join(HARNESS, 'queue', `${String(record.sessionName).replace(/[^A-Za-z0-9._-]+/g, '-')}.jsonl`);
  const previewB = `— answer from orchestrator · ${answerB.ts}: text ${answerB.body.length} characters — fetch the mailbox`;
  const busyDelivery = await waitFor(
    () => {
      if (!existsSync(queue)) return null;
      return (
        readFileSync(queue, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((entry) => entry.text.includes(`address ${WORKER} on task ${TASK}`) && entry.text.includes(previewB)) ??
        null
      );
    },
    { timeoutMs: 20000 },
  );
  const heldTrace = readTrace(HARNESS, WORKER).filter(
    (entry) => entry.kind === 'release-file' || entry.kind === 'turn-end',
  );
  assert.ok(
    Boolean(busyDelivery) && !heldTrace.some((entry) => entry.kind === 'release-file' || entry.turn === 1),
    `delivery into a turn IN PROGRESS succeeds — the text is queued, not refused — ${JSON.stringify({ receipt: busyDelivery, trace: heldTrace })}`,
  );

  assert.ok(
    store.glanceInbox(home, TASK, WORKER).some((message) => message.id === answerB.id),
    `the turn in progress did not see it — the message is still unread — ${String(store.countInbox(home, TASK, WORKER))}`,
  );

  expectSamePane();
  phase('busy answer queued');
  writeFileSync(RELEASE_FILE, 'release\n');
  await expectReport(MARK.third, 90000, 14);
  // Other mail may arrive after the scripted fetch; require the two sent answers' read-acks.
  const readAnswers = await waitFor(
    () => {
      const read = store.historyHeaders(home, TASK, WORKER).map((message) => message.id);
      return read.includes(answerA) && read.includes(answerB.id);
    },
    { timeoutMs: 20000 },
  );
  assert.ok(
    readAnswers,
    `the participant fetched both sent answers — it confirms delivery, not the warden — ${
      readAnswers
        ? undefined
        : JSON.stringify({
            expectedIds: [answerA, answerB.id],
            mailbox: readTrace(HARNESS, WORKER).filter(
              (entry) => entry.tool === 'promptobus_mailbox' || entry.kind === 'action-failed',
            ),
            unread: store
              .glanceInbox(home, TASK, WORKER)
              .map(({ id, type, sender, recipients }) => ({ id, type, sender, recipients })),
          })
    }`,
  );

  assert.equal(readSession(ref, env)?.panePid, panePid, 'third turn changed the owned pane');
  const wakeAfter = store.readWake(home, TASK, WORKER);
  assert.equal(wakeAfter?.session, record.chatId);
  assert.match(wakeAfter.socket, /#\d+$/);
  assert.ok(
    Number(wakeAfter.socket.split('#').at(-1)) > Number(wake0.socket.split('#').at(-1)),
    `${wake0.socket} → ${wakeAfter.socket}`,
  );
  const busSessions = readTrace(HARNESS, WORKER).filter((entry) => entry.kind === 'mcp-session');
  assert.deepEqual(
    busSessions.map((entry) => entry.turn),
    [0, 1, 2],
    JSON.stringify(busSessions),
  );
  const sessionId = busSessions[0].sessionId;
  assert.equal(typeof sessionId, 'string');
  assert.ok(sessionId.length > 0);
  for (const entry of busSessions)
    assert.equal(entry.sessionId, sessionId, `MCP session changed at turn ${entry.turn}`);
  phase('third turn received');
  const done = cli(['done', '--task', TASK], { cwd: ws, env });
  spawnedWorker = false;
  assert.equal(done.status, 0, done.out.slice(-300));
  const inspected = cursorDriver.inspect(ref);
  assert.equal(inspected?.state, 'gone', `${JSON.stringify(inspected)}\n${done.out}`);
  assert.deepEqual(tmuxSessions({ env }), []);
  const gone = await waitFor(() => (store.liveWarden(home, TASK) ? null : true), { timeoutMs: 30000 });
  assert.equal(
    gone,
    true,
    `the warden of the closed task exited on its own — ${JSON.stringify(store.liveWarden(home, TASK))} · ${wardenLog}`,
  );

  const closedService = await service.close();
  closed = closedService.stopped;
  phase('service closed');
  assert.ok(
    closedService.stopped && processState(closedService.process) === 'dead',
    'the owned shared service physically exited after the task seat settled',
  );
});

test('a late Cursor turn hook leaves the registry revision pinned by done intact', async () => {
  const { registerWake } = await import('../lib/driver-cursor.js');
  const { SESSION_ENV_VAR, readSession, sessionFile, sessionRevision, writeSession } =
    await import('../lib/cursor-persist.js');
  const root = makeSandbox('promptobus-cursor-wake-');
  const home = path.join(root, '.promptobus');
  const task = 'cursorwake-t20260903-000001';
  const address = 'worker:wake';
  const ref = 'late-turn';
  const env = { PROMPTOBUS_CURSOR_HOME: path.join(root, 'state') };
  store.createTask(home, { id: task, title: 'Cursor turn during close', owner: 'owner' });
  store.upsertParticipant(
    home,
    task,
    store.participantRecord(address, { harness: 'cursor', mode: 'managed', sessionRef: ref, sessionId: 'chat' }),
  );
  writeSession({ home, task, address, ref, chatId: 'chat', turns: 0 }, env);
  env[SESSION_ENV_VAR] = sessionFile(ref, env);
  const handoff = (session = 'chat') => registerWake(home, task, address, env, session);
  handoff();
  const wake = store.readWake(home, task, address);
  assert.match(wake.socket, /#1$/);

  const revision = sessionRevision(ref, env);
  assert.ok(revision);
  assert.equal(handoff('foreign'), false);
  assert.equal(sessionRevision(ref, env), revision);
  assert.deepEqual(store.readWake(home, task, address), wake);

  // The hook saw an active task before done took the lock and closed it.
  store.closeTask(home, task);
  rmSync(store.wakeFile(home, task, address));
  const expectIgnored = () => {
    assert.equal(handoff(), null);
    assert.equal(sessionRevision(ref, env), revision);
    assert.equal(readSession(ref, env).turns, 1);
    assert.equal(store.readWake(home, task, address), null);
  };
  expectIgnored();
  expectIgnored();
  rmSync(store.taskFile(home, task));
  expectIgnored();
});
