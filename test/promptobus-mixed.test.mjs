import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { listenTestSocket, makeSandbox, makeSockPath, writeHostConfig } from './sandbox.mjs';
import * as cursorStub from './harness-cursor.mjs';
import * as codexStub from './harness-codex.mjs';
import { MARK, REVIEWER, runStubScenario, sentBy, store, WORKER } from './scenario.mjs';
import { cursorDriver } from '../lib/driver-cursor.js';
import { codexDriver } from '../lib/driver-codex.js';
import * as cursorSession from '../lib/cursor-persist.js';
import * as codexSession from '../lib/codex-session.js';
import { requiredTmuxSessions } from '../scripts/tmux-check.mjs';

test('v1 store keeps worker and reviewer results distinguishable after dismissal', () => {
  const home = path.join(makeSandbox('promptobus-promptobus-mixed-'), '.promptobus');
  const task = 'mixedmatcher-t20260909-000000';
  store.createTask(home, { id: task, title: 'mixed matcher' });
  const messages = [
    [WORKER, 'LIVE-MIXED-HELLO: worker reply'],
    [REVIEWER, 'LIVE-MIXED-REVIEW-A: reviewer reply'],
  ];
  for (const [from, body] of messages) {
    store.upsertParticipant(home, task, store.participantRecord(from, { dismissed: new Date().toISOString() }));
    store.sendMessage(home, task, { from, to: 'orchestrator', type: 'result', body });
  }
  const inbox = store.glanceInbox(home, task, 'orchestrator');
  for (const [address, body] of messages)
    assert.deepEqual(
      inbox.filter((m) => sentBy(m, address) && m.type === 'result').map((m) => m.body),
      [body],
    );
});

function participant(driver, session, pidOf) {
  return {
    id: driver.id,
    scripted: true,
    blocks: false,
    stalls: false,
    files: false,
    liveSessions: (refs) => refs.filter((ref) => driver.inspect(ref)?.state === 'alive'),
    pidsOf: (refs) => refs.map(pidOf).filter(Number.isInteger),
    pidAlive: session.pidAlive,
    idle(ref) {
      const view = driver.inspect(ref);
      return view?.state === 'alive' && view.busy === false;
    },
    inspect: (ref) => driver.inspect(ref),
  };
}
function cursorPid(ref) {
  const record = cursorSession.readSession(ref);
  if (!record?.sessionName) return null;
  const server = record.tmuxServer || cursorSession.CURSOR_TMUX_SERVER;
  return cursorSession.findSession(record.sessionName, { server })?.panePid ?? null;
}

test('Cursor worker and Codex reviewer handle two diffs in one task', async (t) => {
  const SB = makeSandbox('promptobus-promptobus-mixed-');
  const binDir = path.join(SB, 'bin');
  const cursorHarness = await cursorStub.installHarness({ binDir, bundledRuntime: true });
  let codexHarness;
  t.after(() => {
    codexHarness?.restore();
    cursorHarness.restore();
  });
  codexHarness = await codexStub.installHarness({ binDir });
  const tmuxPath = cursorSession.tmuxBin();
  if (tmuxPath !== path.join(binDir, 'tmux'))
    throw new Error(`Mixed fixture did not resolve its own tmux: ${tmuxPath}`);
  const tmuxVersion = spawnSync(tmuxPath, ['-V'], { encoding: 'utf8', timeout: 5000 });
  if (tmuxVersion.status !== 0)
    throw new Error(`Mixed fixture could not run ${tmuxPath}: ${tmuxVersion.error ?? tmuxVersion.stderr}`);

  const workspace = path.join(SB, 'ws');
  writeHostConfig(workspace, { tools: ['claude', 'cursor', 'codex'] });
  const worker = {
    ...participant(cursorDriver, cursorSession, cursorPid),
    guard: true,
    spawnFlags: ['--harness', 'cursor'],
    plan(address, script) {
      const plan = structuredClone(script);
      const review = plan.turns.find((turn) =>
        turn.do.some((action) => action.tool === 'promptobus_send' && action.args.body.startsWith(`${MARK.result2}:`)),
      );
      review.do.find((action) => action.untilDelivered).proveReviewDelivery = true;
      cursorStub.planParticipant(cursorHarness.home, address, plan);
    },
    diagnose: (address) =>
      `${cursorStub.diagnoseTrace(cursorHarness.home, address)}` +
      ` · tmux panes: ${JSON.stringify(cursorSession.readTmuxSessions())}`,
  };

  const reviewer = {
    ...participant(codexDriver, codexSession, (ref) => codexSession.readSession(ref)?.holderPid),
    guard: false,
    reviewFlags: ['--harness', 'codex'],
    plan: (address, script) => codexStub.planParticipant(codexHarness.home, address, script),
    diagnose: (address) =>
      `${codexStub.diagnoseTrace(codexHarness.home, address)}` +
      ` · threads: ${JSON.stringify(codexSession.registrySessions().map((r) => [r.threadId, r.holderPid, r.state]))}`,
  };

  const report = await runStubScenario(t, {
    sandbox: SB,
    workspace,
    reviewRounds: 2,
    listenSocket: listenTestSocket,
    timeouts: { step: 90000, stall: 75000 },
    harness: {
      label: 'mixed',
      sock: makeSockPath('a2m-'),
      at: (address) => {
        if (address === WORKER) return worker;
        if (address === REVIEWER) return reviewer;
        throw new Error('Unknown mixed participant ' + address);
      },
      cleanup: () => {},
    },
    trace: (line) => {
      if (line.startsWith('step 7 evidence:')) console.log(line);
    },
  });
  if (report.skipped) return;
  const workerTrace = cursorStub.readTrace(cursorHarness.home, WORKER);
  await t.test('Cursor took this review and observed delivery before replying', () => {
    const evidence = cursorStub.reviewDelivery(workerTrace, report.step7);
    assert.ok(evidence, JSON.stringify({ expected: report.step7, observed: evidence }));
    console.log('Cursor delivery trace: ' + JSON.stringify(evidence));
  });
  for (const [name, trail] of [
    ['Cursor', workerTrace],
    ['Codex', codexStub.readTrace(codexHarness.home, REVIEWER)],
  ])
    await t.test(name + ' completed a turn and used the bus', () => {
      const events = trail.map((row) => row.kind);
      for (const event of ['turn-end', 'tool']) assert.ok(events.includes(event), JSON.stringify(events));
    });
  await t.test('both clients used only their isolated homes', () => {
    for (const [dir, home] of [
      [cursorSession.cursorStateHome(), cursorHarness.home],
      [cursorSession.cursorUserHome(), cursorHarness.home],
      [codexSession.codexStateHome(), codexHarness.home],
    ]) {
      const relative = path.relative(realpathSync(home), realpathSync(dir));
      assert.ok(!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep), dir);
    }
  });
  await t.test('no Cursor pane, Codex thread or live holder remains', () => {
    const panes = requiredTmuxSessions(cursorSession.readTmuxSessions);
    const threads = codexSession.registrySessions();
    assert.deepEqual(
      {
        panes: panes.map((s) => s.name),
        threads: threads.map((r) => r.threadId),
        holders: threads.map((r) => r.holderPid).filter((pid) => codexSession.pidAlive(pid)),
      },
      { panes: [], threads: [], holders: [] },
    );
  });
});
