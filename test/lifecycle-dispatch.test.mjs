import './home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { provedSessionRecordHarness, stopParticipant, liveParticipant } from '../dist/index.js';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createStandaloneHost } from '../lib/host.js';
import { done } from '../lib/done.js';
import { sweep } from '../lib/sweep.js';
import { quiet, expectFail } from './console.mjs';
import { REGISTRY } from '../lib/drivers.js';
import { guard } from '../lib/guard.js';
import { handOverContactPoints, handOverWake } from '../lib/warden.js';
import * as store from '../lib/store.js';
import { makeSandbox } from './sandbox.mjs';

const session = 'fixture-owner';
const env = { PROMPTOBUS_WARDEN: 'off' };
function setup(t) {
  const cwd = makeSandbox('promptobus-lifecycle-');
  const host = createStandaloneHost({ cwd });
  const home = host.promptobusHome();
  REGISTRY.drivers.poll = { id: 'poll', capabilities: { activation: 'pull' } };
  t.after(() => delete REGISTRY.drivers.poll);
  const task = store.createTask(home, { id: 'poll-t20261110-000000', title: 'polling guard', owner: session }).id;
  return { cwd, host, home, task };
}

test('polling guard still returns an unread turn without a wake hook', async (t) => {
  const { cwd, host, home, task } = setup(t);
  const role = 'worker:api';
  store.upsertParticipant(home, task, store.participantRecord(role, { harness: 'poll' }));
  store.sendMessage(home, task, { from: 'orchestrator', to: role, type: 'task', body: 'unread' });
  const previous = process.exitCode;
  t.after(() => {
    process.exitCode = previous;
  });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  await guard({ host, home, task, role }, env, cwd, Readable.from([JSON.stringify({ session_id: session })]));
  assert.equal(process.exitCode, 2);
  assert.match(stderr.mock.calls[0].arguments[0], /mailbox/);
});

test('a polling owner cannot interrupt wake handover to the next task', (t) => {
  const { home } = setup(t);
  store.createTask(home, { id: 'next-t20261110-000001', title: 'next', owner: session });
  const [first, next] = store.orchestratedTasks(home, session);
  const owner = store.participantOf(first, 'orchestrator');
  store.upsertParticipant(home, first.id, { ...owner, harness: 'poll' });
  store.upsertParticipant(home, next.id, { ...store.participantOf(next, 'orchestrator'), harness: 'claude' });
  const wake = t.mock.method(REGISTRY.drivers.claude, 'registerWake', () => true);
  assert.deepEqual(handOverContactPoints(home, { env, session }), [next.id]);
  assert.deepEqual(wake.mock.calls[0].arguments, [home, next.id, 'orchestrator', env, session]);
});

test('wake handover preserves refusal and requires a push hook', () => {
  const driver = { capabilities: { activation: 'pull' }, registerWake: () => false };
  assert.equal(handOverWake(driver), false);
  driver.capabilities.activation = 'push';
  assert.equal(handOverWake(driver), false);
  delete driver.registerWake;
  assert.throws(() => handOverWake(driver), /registerWake/);
});

test('historical origin must agree across the record and launch', (t) => {
  const { cwd } = setup(t);
  const sessionRecord = path.join(cwd, 'session.json');
  const p = store.participantRecord('worker:api', { harness: 'unknown', sessionRecord, nativeLaunchId: 'current' });
  const prove = (harness, launchId) => {
    writeFileSync(sessionRecord, JSON.stringify({ harness, launchId, nativeAdmission: { harness: 'poll' } }));
    return provedSessionRecordHarness(p, REGISTRY.drivers);
  };
  assert.equal(prove('poll', 'current'), 'poll');
  assert.equal(prove('poll', 'previous'), null);
  assert.equal(prove('claude', 'current'), null);
  assert.equal(prove('missing', 'current'), null);
});

test('a deferred Stop stays pending and a changed selection gets no action', async (t) => {
  const { home, task } = setup(t);
  const address = 'orchestrator';
  const p = store.participantRecord(address, { harness: 'poll', sessionRef: 'ref' });
  const pending = { ok: true, stopped: false, deferred: true, note: 'pending' };
  const stopSelf = t.mock.fn(() => pending);
  const stop = t.mock.fn();
  const registry = { drivers: { poll: { id: 'poll', capabilities: { stop: true }, stopSelf, stop } } };
  const selection = { home, task, address, verify() {} };
  assert.equal(await stopParticipant(p, registry, { selection, deferSelf: true }), pending);
  assert.deepEqual(stopSelf.mock.calls[0].arguments, ['ref', selection]);
  selection.verify = () => {
    throw Error('new generation');
  };
  await assert.rejects(stopParticipant(p, registry, { selection }), /new generation/);
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(liveParticipant(p, { [address]: { state: 'invalid' } }), 'unknown');
});

test('sweep and repeated done keep files when a former driver is missing', async (t) => {
  const { home, task, host } = setup(t);
  const address = 'worker:api';
  const file = store.participantSessionPath(home, task, address);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'retained');
  store.upsertParticipant(home, task, store.participantRecord(address, { harness: 'missing', sessionRef: 'old' }));
  const previous = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = session;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previous;
  });
  const refusal = await expectFail(() => sweep(host, { task, address }));
  assert.match(refusal.out, /harness is unknown/);
  assert.equal(readFileSync(file, 'utf8'), 'retained');
  store.closeTask(home, task);
  await quiet(() =>
    done(host, {
      task,
      snapshot: () => {
        throw Error('unexpected fallback');
      },
    }),
  );
  assert.equal(readFileSync(file, 'utf8'), 'retained');
});
