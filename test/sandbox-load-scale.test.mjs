import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadScale, loadScaleProbe, makeSandbox } from './sandbox.mjs';

const reports = (ms) => ['-e', `console.log(${ms})`];
const root = makeSandbox('promptobus-test-load-scale-');

test('the measured load factor stays between 1 and 10', async () => {
  const factor = await loadScale();
  assert.ok(typeof factor === 'number' && factor >= 1 && factor <= 10, String(factor));
});
test('the real burn script answers below the failure cap', async () => {
  const factor = await loadScale({ cap: 1e6, maxAgeMs: 0 });
  assert.ok(typeof factor === 'number' && factor >= 1 && factor < 1e6, String(factor));
});
const burned = spawnSync(process.execPath, loadScaleProbe(150), { encoding: 'utf8', timeout: 60000 });
const wall = Number(burned.stdout);
await test('the burn script keeps a child busy for the CPU time it was asked for: 150 ms of CPU needs at least 140 ms on the clock', () =>
  assert.ok(
    burned.stdout.trim() !== '' && Number.isFinite(wall) && wall >= 140,
    JSON.stringify({ stdout: burned.stdout, stderr: burned.stderr }),
  ));

const stalled = spawnSync(process.execPath, loadScaleProbe(1e9, 300), { encoding: 'utf8', timeout: 20000 });
const stalledWall = Number(stalled.stdout);
await test('a burn that cannot reach its CPU time leaves by the wall-clock bound instead of spinning', () =>
  assert.ok(
    stalled.stdout.trim() !== '' && stalledWall >= 290 && stalledWall < 15000,
    JSON.stringify({ stdout: stalled.stdout, signal: stalled.signal }),
  ));

function controlledProbe(cpuTarget, wallLimit) {
  let cpuMs = -2,
    wallMs = -10,
    elapsed;
  const [, script] = loadScaleProbe(cpuTarget, wallLimit);
  runInNewContext(
    script,
    {
      process: {
        cpuUsage() {
          cpuMs += 2;
          return { user: cpuMs * 1000, system: 0 };
        },
      },
      Date: {
        now() {
          wallMs += 10;
          return wallMs;
        },
      },
      console: {
        log(value) {
          elapsed = value;
        },
      },
    },
    { timeout: 1000 },
  );
  return { cpuMs, elapsed };
}
const cpuFirst = controlledProbe(10, 1000);
await test('the probe waits for CPU consumption even when elapsed time already exceeds the CPU target', () =>
  assert.ok(cpuFirst.cpuMs >= 10 && cpuFirst.elapsed > 10 && cpuFirst.elapsed < 1000, JSON.stringify(cpuFirst)));
const wallFirst = controlledProbe(1000, 30);
await test('the wall limit ends the probe while CPU consumption is still below target', () =>
  assert.ok(wallFirst.cpuMs < 1000 && wallFirst.elapsed >= 30, JSON.stringify(wallFirst)));

const marker = path.join(root, 'first-run-done');
const alternating = [
  '-e',
  `const fs=require('fs'),f=${JSON.stringify(marker)};console.log(fs.existsSync(f)?400:(fs.writeFileSync(f,''),100))`,
];

await test('the slowest of the two runs counts: 100 ms then 400 ms for 100 ms of CPU is 4', async () => {
  assert.equal(await loadScale({ cpuMs: 100, args: alternating }), 4);
  assert.ok(existsSync(marker));
});

for (const [label, options, expected] of [
  ['a fast answer cannot shrink the window', { cpuMs: 40, args: reports(1) }, 1],
  ['zero is a fast answer', { cpuMs: 40, cap: 9, args: reports(0) }, 1],
  ['400 ms for 100 ms of CPU', { cpuMs: 100, args: reports(400) }, 4],
  ['default cap', { cpuMs: 100, args: reports(100000) }, 10],
  ['custom cap', { cpuMs: 100, cap: 3, args: reports(100000) }, 3],
  ['failed start', { cap: 7, command: '/nonexistent/node' }, 7],
  ['non-numeric output', { cap: 6, args: ['-e', 'console.log("not a number")'] }, 6],
  ['empty output', { cap: 5, args: ['-e', ''] }, 5],
])
  test(`${label} yields factor ${expected}`, async () => assert.equal(await loadScale(options), expected));
