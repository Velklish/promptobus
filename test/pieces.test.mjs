// Piece placement, the one rule the digest and the BB native panel board both read.
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { currentResult, piecesOf } = await import('../dist/index.js');

const AFTER = '20261119T000000000-0000-000000';
const id = (n) => `20261119T0000000${String(n).padStart(2, '0')}-0000-00000${n % 10}`;
const participant = (address, assignmentAfterId = AFTER) => ({
  id: address.replace(':', '-'),
  role: address.split(':')[0],
  harness: 'bb',
  mode: 'managed',
  sessionRef: null,
  metadata: { address, assignmentAfterId },
});
const message = (n, sender, type, recipients = ['orchestrator']) => ({ id: id(n), sender, type, recipients });
const STEPS = ['worker', 'reviewer', 'approver'];
const placed = (participants, messages, steps = STEPS) =>
  Object.fromEntries(piecesOf(participants, messages, steps).map((piece) => [piece.slug, piece.step]));

const people = [
  participant('orchestrator'),
  participant('worker:alpha'),
  participant('worker:beta'),
  participant('reviewer:beta'),
  participant('worker:gamma'),
  participant('reviewer:gamma'),
  participant('approver:gamma'),
  participant('reviewer:solo'),
];
const journal = [
  message(1, 'worker-beta', 'result'),
  message(2, 'worker-gamma', 'result'),
  message(3, 'reviewer-gamma', 'result'),
  message(4, 'approver-gamma', 'result'),
];
test('pipeline order excludes governance, starts solo reviews and puts completed pieces last', () => {
  const pieces = piecesOf(people, journal, STEPS);
  assert.deepEqual(
    pieces.map(({ slug, step }) => [slug, step]),
    [
      ['alpha', 'worker'],
      ['beta', 'reviewer'],
      ['solo', 'reviewer'],
      ['gamma', null],
    ],
  );
  assert.deepEqual(pieces.at(-1).participants, [
    { step: 'worker', id: 'worker-gamma' },
    { step: 'reviewer', id: 'reviewer-gamma' },
    { step: 'approver', id: 'approver-gamma' },
  ]);
});

test('a later assignment reopens the worker step', () => {
  const reassigned = [...journal, message(5, 'orchestrator', 'task', ['worker-beta'])];
  assert.equal(placed(people, reassigned).beta, 'worker');
});

test('only declared steps participate in placement', () => {
  const declared = [participant('worker:delta'), participant('security:delta'), participant('approver:delta')];
  const result = message(1, 'worker-delta', 'result');
  assert.equal(placed(declared, [result], ['worker', 'security', 'approver']).delta, 'security');
  assert.equal(placed([participant('security:only')], []).only, undefined);
});

const results = [message(1, 'worker-x', 'result'), message(2, 'worker-x', 'result')];
for (const boundary of [null, 'bogus', id(2), id(3)]) {
  test(`no current result for missing, invalid or superseding boundary ${boundary}`, () => {
    assert.equal(currentResult(participant('worker:x', boundary), results), null);
  });
}
test('only the newest result strictly after assignment counts', () => {
  assert.equal(currentResult(participant('worker:x'), results)?.id, id(2));
  assert.equal(currentResult(participant('worker:x', id(1)), results)?.id, id(2));
});
