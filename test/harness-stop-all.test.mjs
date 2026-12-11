import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { makeSandbox } from './sandbox.mjs';
import { harnessSessions, pidAlive, stopAll, writeSession } from './harness.mjs';

const home = makeSandbox('promptobus-test-stop-all-');

async function withChildren(work) {
  const children = new Map();
  async function start(id, source) {
    const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.set(child, new Promise((resolve) => child.once('close', resolve)));
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error(id + ' exited before ready: ' + (code ?? signal))));
      child.stdout.once('data', resolve);
    });
    writeSession(home, { id, name: id, pid: child.pid, startedAt: Date.now() });
    return child;
  }
  try {
    await work(start);
  } finally {
    for (const child of children.keys())
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.values());
  }
}

const participant = (handler) =>
  "process.on('SIGTERM', () => {" + handler + "}); console.log('up'); setInterval(() => {}, 1000);";

await test('Stop waits for slow SIGTERM exit', async () => {
  await withChildren(async (start) => {
    const slow = await start('slow', participant('setTimeout(() => process.exit(0), 1500);'));
    const left = await stopAll(home);
    assert.deepEqual(left, []);
    assert.deepEqual(harnessSessions(home), []);
    assert.ok(!pidAlive(slow.pid), 'a participant that was waited for is gone');
  });
});

await test('Stop reports every survivor of the shared deadline', async () => {
  await withChildren(async (start) => {
    await start('stuck-a', participant(''));
    await start('stuck-b', participant(''));
    const stillLeft = await stopAll(home, { timeoutMs: 100 });
    assert.deepEqual(stillLeft, ['stuck-a', 'stuck-b']);
    assert.equal(harnessSessions(home).length, 0, 'stopAll removes both stuck session records');
  });
});

for (const [spent, remaining] of [
  [60, 40],
  [130, 0],
]) {
  await test(`After ${spent} ms Stop passes only ${remaining} ms to the next participant`, async () => {
    const allowances = [];
    let clock = 1000;
    for (const [id, pid] of [
      ['a', -1],
      ['b', -2],
    ])
      writeSession(home, { id, pid });
    await stopAll(home, {
      timeoutMs: 100,
      now: () => clock,
      waitForDeath: (pid, allowance) => {
        allowances.push([pid, allowance]);
        clock += spent;
        return false;
      },
    });
    assert.deepEqual(allowances, [
      [-1, 100],
      [-2, remaining],
    ]);
  });
}

await test('Partial startup waits for child close before returning', async () => {
  let firstClosed = false;
  await assert.rejects(
    withChildren(async (start) => {
      const first = await start('first', participant(''));
      first.once('close', () => {
        firstClosed = true;
      });
      await start('second', 'process.exit(7)');
    }),
    { message: 'second exited before ready: 7' },
  );
  assert.equal(firstClosed, true);
});
