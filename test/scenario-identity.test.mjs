import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// The E2E loop's task identity: its own on every run, and distinct session names within one
// UTC minute. Judged by the package's own name builder. Run: npm test
import { sessionName } from '../lib/spawn.js';
import { E2E_TASK_SLUG, e2eTaskId, loopTitle, store } from './scenario.mjs';

const names = (at) => {
  const id = e2eTaskId(new Date(at));
  const task = { id, title: 'E2E orchestration loop', adapter: { stamp: store.stampOfId(id) } };
  const worker = sessionName(task, { slug: 'e2e', title: loopTitle(id) });
  return { id, worker, reviewer: sessionName(task, { slug: 'e2e', reviewer: true, title: loopTitle(id) }) };
};
const first = names('2026-09-06T01:31:10Z');
const sameMinute = names('2026-09-06T01:31:44Z');
const later = names('2026-09-06T03:01:10Z');
const bracket = (name) => /\(([^)]*)\)$/.exec(name)?.[1] ?? null;

test('identity: the id is the package task identity with the loop slug and a seconds stamp', () =>
  assert.equal(first.id, store.newTaskIdentity(E2E_TASK_SLUG, new Date('2026-09-06T01:31:10Z')).id));
test('identity: the machine stamp retains seconds', () => assert.equal(first.id, 'e2ebus-t20260906-013110'));
test('identity: control — within one UTC minute the readable stamp of the two names is the same', () => {
  assert.equal(bracket(first.worker), '0906-0131', first.worker);
  assert.equal(bracket(sameMinute.worker), '0906-0131', sameMinute.worker);
});
test('identity: two runs within one UTC minute get different ids and different worker and reviewer names', () => {
  for (const key of ['id', 'worker', 'reviewer']) assert.notEqual(first[key], sameMinute[key], key);
});
test('identity: runs hours apart differ too, and a stampless id keeps the plain title', () => {
  assert.notEqual(later.worker, first.worker);
  assert.equal(loopTitle('e2ebus'), 'E2E orchestration loop');
});
