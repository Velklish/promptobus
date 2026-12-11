import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refuseParticipantPrefix } from '../lib/spawn.js';
import { reviewerFor } from '../lib/review.js';
import { GateError, participantRecord } from '../lib/store.js';
import { SHIPPED_REGISTRY } from '../dist/index.js';

const unaddressed = (address) => {
  const record = participantRecord('worker:unaddressed');
  record.metadata.address = address;
  return record;
};

const scan = (registry, ...records) =>
  refuseParticipantPrefix('reviewer-orders-api', 'Choose another worker.', registry, [unaddressed(null), ...records]);

for (const address of [null, undefined, '', 42]) {
  test(`spawn ignores invalid participant address ${JSON.stringify(address)}`, () => {
    assert.equal(
      refuseParticipantPrefix('orders-api', 'Choose another worker.', SHIPPED_REGISTRY, [unaddressed(address)]),
      'orders-api',
    );
  });
}

test('invalid address cannot hide a retired reviewer sidecar', () => {
  const retired = { ...SHIPPED_REGISTRY, activeSteps: ['worker'] };
  assert.throws(
    () => scan(retired, participantRecord('reviewer:orders-api')),
    (e) => e instanceof GateError && /existing participant reviewer:orders-api/.test(e.message),
  );
});

test('invalid address cannot release the reviewer prefix', () => {
  assert.throws(
    () => scan(SHIPPED_REGISTRY),
    (e) => e instanceof GateError && /prefix is taken by the reviewer/.test(e.message),
  );
});

test('unaddressed participant does not own the review subject', () => {
  const cwd = process.cwd();
  const review = reviewerFor({ name: 'worker', kind: 'edits-tree' }, { participants: [unaddressed(null)] }, cwd, {
    abs: cwd,
  });
  assert.equal(review.owner, null);
  assert.match(review.address, /^reviewer:/);
});
