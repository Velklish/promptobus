import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { hostOf } from '../lib/host.js';
import * as store from '../lib/store.js';
import { commandReceipts, readStopConfirmation } from '../lib/codex-command-receipts.js';
import { retainNativeStop, requireNativeIdle } from '../lib/native-lifecycle.js';
import { codexStateHome, sessionKey } from '../lib/codex-session.js';

function launch(t) {
  const previous = process.env.PROMPTOBUS_CODEX_HOME;
  const root = makeSandbox('promptobus-codex-');
  t.after(() => {
    if (previous === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
    else process.env.PROMPTOBUS_CODEX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  writeHostConfig(root, { tools: ['codex'] });
  const home = hostOf(root).promptobusHome(),
    task = 'implicit-retention-t20261024-000001';
  process.env.PROMPTOBUS_CODEX_HOME = path.join(root, 'native');
  store.createTask(home, { id: task, title: 'Synthetic receipt retention', owner: 'fixture' });
  const record = {
    home,
    task,
    address: 'worker:one',
    ref: 'implicit-fixture',
    launchId: 'launch',
    threadId: 'thread',
    cwd: root,
    holderPid: 2147483646,
    appPid: 2147483645,
    rawToolReceipts: true,
  };
  store.upsertParticipant(
    home,
    task,
    store.participantRecord(record.address, {
      harness: 'codex',
      mode: 'managed',
      sessionRef: record.ref,
      sessionId: record.threadId,
      nativeLaunchId: record.launchId,
    }),
  );
  const file = path.join(
    codexStateHome(process.env),
    'receipts',
    sessionKey(record.ref),
    sessionKey(record.launchId) + '.jsonl',
  );

  writeProof(file, record);
  return { file, record, home, task };
}

function writeProof(file, record) {
  const root = record.cwd;
  const receipts = commandReceipts(file, { format: 1, ...record });
  receipts.context('thread/accepted', {
    launchId: record.launchId,
    threadId: record.threadId,
    cwd: root,
    profile: 'fixed-single-local',
  });
  receipts.context('turn/accepted', { launchId: record.launchId, threadId: record.threadId, turnId: 'turn' });
  const raw = (item) =>
    receipts.observe(
      { method: 'rawResponseItem/completed', params: { threadId: record.threadId, turnId: 'turn', item } },
      record.threadId,
    );
  raw({ type: 'function_call', name: 'exec_command', call_id: 'call', arguments: '{"cmd":"fixture"}' });
  raw({ type: 'function_call_output', call_id: 'call', output: 'Process exited with code 0\nOutput:\n' });
  receipts.observe(
    {
      method: 'item/completed',
      params: {
        threadId: record.threadId,
        turnId: 'turn',
        item: { type: 'commandExecution', id: 'call', command: 'fixture', cwd: root, status: 'completed', exitCode: 0 },
      },
    },
    record.threadId,
  );
  const deadlineAt = Date.now() + 5000,
    { commands, rawTools } = receipts.snapshot();
  receipts.append('stop/requested', { threadId: record.threadId, deadlineAt });
  receipts.append('app-server/close', { code: 0, signal: null });
  receipts.append('stop/confirmed', {
    ...record,
    commands,
    rawTools,
    appClose: { code: 0, signal: null },
    deadlineAt,
    originalToolReceipt: 'not synthesized',
  });
}

function retire(t) {
  const { home, task, file, record } = launch(t);
  const proof = readStopConfirmation(file, record);
  assert.equal(proof.ok, true, proof.note);
  store.withTaskLock(home, task, () => retainNativeStop(record, file));
  const retained = store.participantOf(store.readTask(home, task), record.address).metadata.nativeStop;

  return { home, task, file, record, retained };
}

test('retirement preserves the implicit launch cwd for replay without the session record', (t) => {
  const { file, record, retained } = retire(t);
  assert.equal(retained.cwd, record.cwd);
  const replay = readStopConfirmation(file, retained);
  assert.equal(replay.ok, true, replay.note);
});

test('Stop confirmation rejects a different cwd or launch generation', (t) => {
  const { file, record } = launch(t);
  const moved = readStopConfirmation(file, { ...record, cwd: path.join(record.cwd, 'other') });
  const previous = readStopConfirmation(file, { ...record, launchId: 'previous' });
  assert.equal(moved.ok, false);
  assert.match(moved.note, /execution context launch cwd does not match/);
  assert.equal(previous.ok, false);
  assert.match(previous.note, /receipt launch\/thread identity does not match/);
});

test('retained proof resolves only with an explicit or registered Codex driver', async (t) => {
  const { home, task } = retire(t);
  const idle = (registry) => requireNativeIdle(home, store.readTask(home, task), null, { registry });
  assert.throws(() => idle(), /unresolved/, 'isolated lifecycle has no implicit driver');
  const { codexDriver } = await import('../lib/driver-codex.js');
  assert.throws(() => idle({ drivers: { other: codexDriver } }), /unresolved/);
  assert.doesNotThrow(() => idle({ drivers: { codex: codexDriver } }));
  await import('../lib/drivers.js');
  assert.doesNotThrow(() => idle(), 'registered driver consumes the retained implicit proof');
});
