import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stubCommand } from './sandbox.mjs';

const realDelay = delay;
const probeMs = 700;
const callerLimitMs = 2000;
const readinessMs = 15_000;
const releaseMs = 10_000;
const pipes = () => process.getActiveResourcesInfo().filter((r) => r === 'PipeWrap').length;

async function waitForReceipt(file, timeoutMs, milestone) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (existsSync(file)) return;
    await realDelay(10);
  }
  throw new Error(`fixture setup: ${milestone} missing after ${timeoutMs} ms`);
}

async function verdictWithinCallerLimit(pending) {
  const stop = new AbortController();
  try {
    return await Promise.race([pending, realDelay(callerLimitMs - probeMs, null, { signal: stop.signal })]);
  } finally {
    stop.abort();
  }
}

export async function assertTimeoutPipeCleanup(t, { dir, tool, probe, announce = true }) {
  const ready = path.join(dir, 'pipe-ready');
  const receipt = announce ? ready : path.join(dir, 'pipe-held-without-readiness');
  const release = path.join(dir, 'pipe-release');
  const released = path.join(dir, 'pipe-released');
  const descendant = `
    import { closeSync, existsSync, openSync, writeSync } from 'node:fs';
    const [receipt, release, released] = process.argv.slice(1);
    function acknowledgeRelease() {
      closeSync(1);
      closeSync(openSync(released, 'wx'));
    }
    if (existsSync(release)) {
      acknowledgeRelease();
      process.exit(0);
    }
    writeSync(1, 'fixture holds stdout\\n');
    closeSync(openSync(receipt, 'wx'));
    const deadline = performance.now() + 40_000;
    const hold = setInterval(() => {
      if (performance.now() >= deadline) clearInterval(hold);
      else if (existsSync(release)) {
        acknowledgeRelease();
        clearInterval(hold);
      }
    }, 10);
  `;
  stubCommand(
    dir,
    tool,
    `import { spawn } from 'node:child_process';
     spawn(process.execPath, ${JSON.stringify([
       '--input-type=module',
       '-e',
       descendant,
       receipt,
       release,
       released,
     ])}, { stdio: 'inherit' });`,
  );

  await realDelay(150);
  const before = pipes();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let answered = false;
  const pending = probe(path.join(dir, tool), probeMs).then((verdict) => {
    answered = true;
    return verdict;
  });
  let advanced = false;
  let failure;
  let cleanupFailure;
  try {
    if (!announce) await waitForReceipt(receipt, readinessMs, 'silent descendant startup');
    await waitForReceipt(ready, announce ? readinessMs : 200, 'descendant pipe readiness');
    assert.equal(answered, false, 'fixture setup: adapter already answered before pipe readiness');
    assert.ok(pipes() > before, 'fixture setup: no adapter pipe handle at readiness');
    const started = performance.now();
    t.mock.timers.tick(probeMs);
    advanced = true;
    const verdict = await verdictWithinCallerLimit(pending);
    const took = probeMs + performance.now() - started;
    assert.ok(
      verdict && took < callerLimitMs,
      `the probe did not answer within ${callerLimitMs} ms (budget ${probeMs} ms)`,
    );
    assert.equal(verdict.state, 'unknown', verdict.message);
    assert.equal(verdict.reason, 'probe_timeout', verdict.message);
    await realDelay(150);
    assert.equal(pipes(), before, 'the probe left unread pipes holding the event loop open');
  } catch (error) {
    failure = error;
  } finally {
    try {
      writeFileSync(release, '', { flag: 'wx' });
      if (!advanced) {
        t.mock.timers.tick(probeMs);
        await verdictWithinCallerLimit(pending);
      }
      await waitForReceipt(released, releaseMs, 'descendant release acknowledgement');
    } catch (error) {
      cleanupFailure = error;
    } finally {
      t.mock.timers.reset();
    }
  }
  if (failure && cleanupFailure) {
    throw new AggregateError([failure, cleanupFailure], 'fixture cleanup failed after an earlier error');
  }
  if (cleanupFailure) throw cleanupFailure;
  if (failure) throw failure;
}
