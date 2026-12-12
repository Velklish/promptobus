import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proveStandIsolation, STUB_BIN } from '../scripts/live-entry.mjs';
import { standRouting } from './live-routing.mjs';
import { makeSandbox, makeSockPath } from './sandbox.mjs';
import { claudeConfigDir, harnessSessions, installHarness, planParticipant, stopAll, waitFor } from './harness.mjs';
import { LIVE_RECORD, processTable } from '../scripts/live-run.mjs';

function launchFailure(child, output, dir) {
  const details = {
    output: output.slice(-1000),
    dir,
    child: {
      pid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      exitObserved: child.exitCode !== null || child.signalCode !== null,
    },
  };
  if (dir) {
    try {
      details.record = JSON.parse(readFileSync(path.join(dir, LIVE_RECORD), 'utf8'));
    } catch (error) {
      details.recordReadError = error.code ?? error.message;
    }
    try {
      details.wardenTail = readFileSync(path.join(dir, 'warden.out'), 'utf8')
        .split('\n')
        .map((line) =>
          /bearer|authorization|token|api[_-]?key|secret/i.test(line)
            ? '[redacted credential line]'
            : line.replace(/\b(?:[a-f\d]{64}|sk-[a-z\d_-]+)\b/gi, '[redacted]'),
        )
        .join('\n')
        .slice(-1500);
    } catch (error) {
      details.wardenReadError = error.code ?? error.message;
    }
  }
  return JSON.stringify(details);
}

const SB = makeSandbox('promptobus-e2e-live-script-');
const runs = path.join(SB, 'runs');
mkdirSync(runs);
const binDir = path.join(SB, 'bin');
const harness = await installHarness({ binDir, sock: makeSockPath('a2h-') });
planParticipant(harness.home, 'worker:e2e', { turns: [{ detail: 'fixture idle', do: [] }] });
const proved = proveStandIsolation({
  binDir,
  names: ['claude'],
  homes: {
    PROMPTOBUS_E2E_HARNESS: harness.home,
    CLAUDE_CONFIG_DIR: claudeConfigDir(harness.home),
  },
  env: process.env,
});
await test('live-e2e stand proves stub claude and isolated homes before launch', () =>
  assert.ok(proved.ok, proved.reason ?? ''));
const env = proved.ok ? { ...process.env, TMPDIR: runs, TMP: runs, TEMP: runs, [STUB_BIN]: binDir } : null;
if (env) for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
const script = fileURLToPath(new URL('../scripts/live-e2e.mjs', import.meta.url));
const child = env
  ? spawn(process.execPath, [...standRouting, script], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  : null;
let output = '';
if (child) {
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
}
const own = [];
const owns = (row) => own.some((record) => record.pid === row.pid && record.birth === row.birth);
if (child)
  try {
    let observedRuns = [];
    const launched = await waitFor(
      () => {
        const sessions = harnessSessions(harness.home);
        const dirs = readdirSync(runs).filter((name) => name.startsWith('promptobus-live-e2e-'));
        observedRuns = dirs;
        if (!sessions.length || !dirs.length) return null;
        const dir = path.join(runs, dirs[0]);
        try {
          const record = JSON.parse(readFileSync(path.join(dir, LIVE_RECORD), 'utf8'));
          return { dir, record, sessions };
        } catch {
          return null;
        }
      },
      { timeoutMs: 30_000 },
    );
    const launchedOwnParticipants =
      !!launched && launched.sessions.every((s) => s.cwd.startsWith(realpathSync(SB) + path.sep));
    await test('actual live-e2e starts only stub participants in the private stand', () =>
      assert.ok(
        launchedOwnParticipants,
        launchedOwnParticipants
          ? undefined
          : launchFailure(
              child,
              output,
              launched?.dir ?? (observedRuns.length ? path.join(runs, observedRuns[0]) : null),
            ),
      ));
    if (launched) {
      own.push(
        ...launched.record.processes,
        ...processTable().filter((p) => launched.sessions.some((s) => s.pid === p.pid)),
      );
      child.kill('SIGTERM');
      const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, { timeoutMs: 30_000 });
      const lines = output.split('\n').filter((line) => line.startsWith('▸ aborted (SIGTERM): '));
      const result = lines.length ? JSON.parse(lines.at(-1).split(': ').slice(1).join(': ')) : null;
      await test('actual live-e2e abort awaits cleanup and reports held ancestry', () =>
        assert.ok(
          exited &&
            child.exitCode === 143 &&
            result?.safe === false &&
            result.livePids.length === 0 &&
            result.failures.some((reason) => reason.includes('ancestry')),
          output.slice(-1500),
        ));
      const standPresent = existsSync(launched.dir);
      const sessionsAfter = harnessSessions(harness.home);
      const ownProcessesAfter = processTable().filter(owns);
      await test('actual live-e2e preserves the stand after recorded session and process death', () =>
        assert.ok(
          standPresent && sessionsAfter.length === 0 && ownProcessesAfter.length === 0,
          JSON.stringify({
            standPresent,
            sessionCount: sessionsAfter.length,
            sessions: sessionsAfter.map(({ id, sessionId, name, pid }) => ({ id, sessionId, name, pid })),
            ownProcesses: ownProcessesAfter.map(({ pid, birth }) => ({ pid, birth })),
            output: output.slice(-1500),
          }),
        ));
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, { timeoutMs: 10_000 });
    await stopAll(harness.home);
    for (const record of own) {
      if (processTable().some((p) => p.pid === record.pid && p.birth === record.birth)) {
        try {
          process.kill(record.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }
    await waitFor(() => !processTable().some(owns), {
      timeoutMs: 10_000,
    });
    harness.restore();
  }
else harness.restore();
