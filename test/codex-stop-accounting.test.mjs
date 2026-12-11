import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { makeSandbox, makeSockDir } from './sandbox.mjs';
import { commandReceipts } from '../lib/codex-command-receipts.js';
import { codexDriver } from '../lib/driver-codex.js';
import { readSession, writeSession, dropSession } from '../lib/codex-session.js';

const root = makeSandbox('promptobus-stop-accounting-');
const file = path.join(root, 'retained', 'launch.jsonl');
const ledger = commandReceipts(file, { ref: 'fixture', launchId: 'launch' });
const event = (method, item) => ({ method, params: { threadId: 'owned', turnId: 'turn', item } });
const item = {
  type: 'commandExecution',
  id: 'cmd',
  command: 'fixture',
  cwd: root,
  status: 'inProgress',
  exitCode: null,
};

await test('Command exits require matching thread, durable order and complete output', () => {
  ledger.observe(event('item/started', item), 'owned');
  ledger.observe(event('item/completed', { ...item, exitCode: 0, status: 'completed' }), 'foreign');
  assert.equal(ledger.snapshot().pending.length, 1, 'command ledger: foreign thread cannot terminalize owned work');
  for (const exitCode of [null, -1]) {
    ledger.observe(event('item/completed', { ...item, exitCode, status: 'failed' }), 'owned');
    assert.equal(ledger.snapshot().pending[0], 'cmd', `command ledger: exit ${exitCode} remains unresolved`);
  }
  ledger.observe(
    event('item/completed', { ...item, exitCode: 9, status: 'failed', aggregatedOutput: 'actual output' }),
    'owned',
  );
  assert.ok(
    ledger.snapshot().pending.length === 0 && ledger.snapshot().commands[0].exitCode === 9,
    'command ledger: a genuine nonzero outcome remains factual and terminal',
  );
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(
    rows[0].launchId === 'launch' &&
      rows.every((r, i) => r.sequence === i + 1) &&
      rows.at(-1).aggregatedOutput === 'actual output',
    'command ledger: durable rows preserve launch, order, and selected output',
  );
  const duplicate = commandReceipts(file, { ref: 'other' });
  assert.ok(
    /EEXIST/.test(duplicate.snapshot().error) && readFileSync(file, 'utf8').trim().split('\n').length === rows.length,
    'command ledger: a second writer cannot reuse the launch receipt',
  );
  ledger.observe(
    { method: 'item/commandExecution/outputDelta', params: { threadId: 'owned', itemId: 'cmd', delta: 'late' } },
    'owned',
  );
  assert.ok(ledger.snapshot().error, 'command ledger: output after completion invalidates complete accounting');
});

await test('Malformed command identities latch an error', () => {
  const malformed = commandReceipts(path.join(root, 'malformed.jsonl'), {});
  malformed.observe(event('item/started', { ...item, id: null }), 'owned');
  assert.ok(malformed.snapshot().error, 'command ledger: malformed command identity cannot be forgotten');
});

await test('Unwritable receipts cannot confirm Stop', () => {
  const blocked = path.join(root, 'blocked');
  mkdirSync(blocked);
  const unwritable = commandReceipts(blocked, {});
  assert.ok(
    !!unwritable.snapshot().error && !unwritable.append('stop/confirmed', {}),
    'command ledger: persistence refusal remains latched',
  );
});

await test('Missing turn identity cannot certify Stop', () => {
  const brokenTurn = commandReceipts(path.join(root, 'bad-turn.jsonl'), {});
  brokenTurn.observe({ method: 'turn/completed', params: { status: 'completed' } }, 'owned');
  assert.ok(brokenTurn.snapshot().error, 'command ledger: a missing terminal turn identity cannot certify Stop');
});

const oldHome = process.env.PROMPTOBUS_CODEX_HOME;
process.env.PROMPTOBUS_CODEX_HOME = path.join(root, 'registry');
const calls = [];
const originalKill = process.kill;
const ref = 'stop-boundary';
const home = path.join(root, 'participant-home');
mkdirSync(home);
writeFileSync(path.join(home, 'retained-rollout'), 'must survive unknown Stop');
const base = { ref, launchId: 'owned-launch', codexHome: home, state: 'alive', holderPid: process.pid };
const socket = makeSockDir('pb-stop-account-').sock('holder');
let answer = { ok: true, stopped: true, launchId: 'foreign-launch' };
let mutate = () => {};
const server = net.createServer((conn) =>
  conn.once('data', (bytes) => {
    const request = JSON.parse(String(bytes));
    calls.push(request);
    mutate();
    conn.end(JSON.stringify({ id: request.id, result: answer }) + '\n');
  }),
);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(socket, resolve);
});
try {
  await test('Legacy records refuse Stop before dispatch', async () => {
    writeSession({ ...base, launchId: null });
    const result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(
      !result.ok && result.attempted && !result.stopped && calls.length === 0 && !!readSession(ref),
      'driver Stop: a legacy/unknown launch is unresolved without a request',
    );
  });

  await test('Foreign and unresolved replies preserve the rollout', async () => {
    writeSession({ ...base, rpcSocket: socket });
    let result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(
      !result.ok && readSession(ref)?.launchId === base.launchId && calls.at(-1).launchId === base.launchId,
      'driver Stop: matching transport with a foreign launch reply cannot retire the record',
    );
    answer = { ok: false, stopped: false, note: 'unknown command exit' };
    result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(
      !result.ok &&
        !result.stopped &&
        readFileSync(path.join(home, 'retained-rollout'), 'utf8') === 'must survive unknown Stop',
      'driver Stop: explicit unresolved response preserves home and rollout',
    );
  });

  await test('EPERM permits only liveness probes', async (t) => {
    t.after(() => {
      process.kill = originalKill;
    });
    answer = { ok: true, stopped: true, launchId: base.launchId };
    const pid = 987654321;
    const signals = [];
    process.kill = (target, signal) => {
      signals.push([target, signal]);
      if (target === pid) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill.call(process, target, signal);
    };
    writeSession({ ...base, rpcSocket: socket, holderPid: pid, stopConfirmed: true });
    const result = await codexDriver.stop(ref, { timeoutMs: 80 });
    assert.ok(
      !result.ok && !!readSession(ref) && signals.length > 0 && signals.every(([, signal]) => signal === 0),
      'driver Stop: EPERM process observation is not physical death or signal authority',
    );
  });

  await test('Missing holder and concurrent replacement retain the record', async () => {
    writeSession({ ...base, rpcSocket: socket, holderPid: null, stopConfirmed: false });
    let result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(
      !result.ok && !!readSession(ref),
      'driver Stop: absent/reused holder PID alone cannot replace durable finalization',
    );
    mutate = () =>
      writeSession({ ...base, rpcSocket: socket, holderPid: null, launchId: 'replacement', stopConfirmed: true });
    result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(
      !result.ok && readSession(ref)?.launchId === 'replacement',
      'driver Stop: replacement launch survives the retirement race',
    );
  });

  await test('Absent Stop is idempotent', async () => {
    mutate = () => {};
    dropSession(ref);
    const result = await codexDriver.stop(ref, { timeoutMs: 100 });
    assert.ok(result.ok && !result.stopped && !result.attempted, 'driver Stop: repeated absent Stop is a scoped no-op');
  });
} finally {
  process.kill = originalKill;
  dropSession(ref);
  await new Promise((resolve) => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
  if (oldHome === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
  else process.env.PROMPTOBUS_CODEX_HOME = oldHome;
}
