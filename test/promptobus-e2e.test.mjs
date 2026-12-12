import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { listenTestSocket, makeSandbox, makeSockPath } from './sandbox.mjs';
import {
  diagnoseTrace,
  installHarness,
  harnessSessions,
  pidAlive,
  planParticipant,
  readLog,
  stopAll,
} from './harness.mjs';
import { loopTitle, runStubScenario } from './scenario.mjs';

test('Claude worker and reviewer complete one orchestration loop', async (t) => {
  const sandbox = makeSandbox('promptobus-e2e-');
  const sock = makeSockPath('a2e-');
  const { home, restore } = await installHarness({ binDir: path.join(sandbox, 'bin'), sock });
  const sessions = () => harnessSessions(home);
  t.after(async () => {
    try {
      const registered = sessions().map((s) => s.name);
      const survivors = await stopAll(home);
      assert.deepEqual({ registered, survivors }, { registered: [], survivors: [] });
    } finally {
      restore();
    }
  });

  const harness = {
    label: 'stub',
    scripted: true,
    consumeFirstResult: true,
    sock,
    spawnFlags: ['--harness', 'claude'],
    reviewFlags: ['--harness', 'claude'],
    plan: (address, script) => planParticipant(home, address, script),
    sessions,
    liveSessions: (refs) => sessions().filter((s) => refs.includes(s.name) && pidAlive(s.pid)),
    pidsOf: (refs) =>
      sessions()
        .filter((s) => refs.includes(s.name))
        .map((s) => s.pid),
    pidAlive,
    diagnose: (address) =>
      `${diagnoseTrace(home, address)} · logs: ${sessions()
        .map((s) => readLog(home, s.id, 6))
        .join(' | ')}`,
    cleanup: () => {},
  };
  const traced = [];
  const started = Date.now();
  const report = await runStubScenario(t, {
    sandbox,
    harness,
    listenSocket: listenTestSocket,
    trace: (line) => traced.push(line),
  });
  if (report.skipped) return;
  await t.test("identity: trace and both session names carry this run's task", () => {
    const { task, sessionNames } = report;
    assert.match(task, /^e2ebus-[a-f0-9]{8}-t\d{8}-\d{6}$/);
    const [, year, month, day, hour, minute, second] = /t(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(task);
    const stamp = Date.UTC(year, month - 1, day, hour, minute, second);
    assert.ok(stamp >= started - 1000 && stamp <= Date.now(), task);
    assert.ok(traced.includes(`loop task ${task}, slice "${loopTitle(task)}"`), traced.join('\n'));
    assert.equal(sessionNames.length, 2);
    for (const name of sessionNames) assert.ok(name?.includes(loopTitle(task)), JSON.stringify(sessionNames));
  });
});
