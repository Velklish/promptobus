import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { notificationMark, store, WORKER } from './scenario.mjs';

function delivery() {
  const home = path.join(makeSandbox('promptobus-promptobus-delivery-'), '.promptobus');
  const task = 'delivery-t20261102-000001';
  store.createTask(home, { id: task, title: 'Delivery before first wake contact' });
  const bind = (sessionId) =>
    store.upsertParticipant(
      home,
      task,
      store.participantRecord(WORKER, {
        harness: 'cursor',
        mode: 'managed',
        sessionRef: 'fixture-worker',
        sessionId,
      }),
    );
  const snapshot = () => notificationMark(home, task, WORKER).session;
  bind('first-native-session');
  const before = snapshot();
  const wake = () =>
    store.writeWake(home, task, WORKER, { socket: 'fixture-worker#1', token: null, session: 'first-native-session' });
  return { before, bind, snapshot, wake, contact: () => store.readWake(home, task, WORKER) };
}

test('delivery snapshot retains the bound native identity before the first wake contact exists', () => {
  const f = delivery();
  assert.equal(f.contact(), null);
  assert.equal(f.before, 'first-native-session');
});
test('the actual first wake contact matches the earlier participant identity snapshot', () => {
  const f = delivery();
  f.wake();
  assert.equal(f.snapshot(), f.before);
});
test('an old wake contact cannot substitute for the currently bound native identity', () => {
  const f = delivery();
  f.wake();
  f.bind('replacement-native-session');
  assert.equal(f.snapshot(), 'replacement-native-session');
  assert.equal(f.contact().session, f.before);
});
