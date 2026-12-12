import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { validateConsumedContract } from '../scripts/codex-schema-contract.mjs';
import { protocol } from './codex-protocol.mjs';

test('offline Codex examples cover every consumed operation', () => {
  assert.deepEqual(validateConsumedContract(protocol), {
    requests: 16,
    serverRequests: 10,
    notifications: 4,
    responses: 16,
  });
});
for (const file of ['reference/05-drivers.md', 'guides/contributing.md']) {
  test(`${file} separates protocol checks from versioned native evidence`, () => {
    const doc = readFileSync(new URL('../docs/' + file, import.meta.url), 'utf8');
    assert.match(doc, /Native evidence is version-scoped\./);
    assert.ok(doc.includes('test/codex-protocol.mjs'));
  });
}
const availabilityDocs = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
const routingGuide = readFileSync(new URL('../docs/guides/model-routing.md', import.meta.url), 'utf8');
const capture = 'test/fixtures/codex-app-server/0.164.0/README.md';
const evidence = readFileSync(new URL('../' + capture, import.meta.url), 'utf8');
test('Codex availability documents the measured notification duration and the remaining fallback limit', () => {
  assert.ok(availabilityDocs.includes('../../' + capture));
  const { rateLimits } = JSON.parse(evidence.split('```json\n')[1].split('```')[0]);
  assert.equal(rateLimits.primary.windowDurationMins, 10080);
  assert.equal(typeof rateLimits.primary.resetsAt, 'number');
  const coverage = evidence.split('| Observed live |')[1].split('\n\n')[0];
  assert.match(coverage, /^\| `account\/rateLimits\/updated` [^|]+\| Yes \|$/m);
  assert.match(coverage, /^\| [^|]*`account\/rateLimits\/read` [^|]*fallback \| No \|$/m);
  const driver = readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8');
  assert.ok(driver.includes('../../' + capture));
  assert.doesNotMatch(driver, /The approver was lifted in its own worktree after/);
  for (const role of ['worker', 'reviewer', 'approver']) {
    const row = evidence.split('\n').find((l) => l.startsWith('| ' + role + ' |'));
    const times = row.match(/\d\d:\d\d:\d\d\.\d+Z/g);
    assert.equal(times.length, 3);
    assert.ok(times[0] < times[1] && times[1] < times[2], role);
  }
});
test('model routing documents the completed hidden-model turn', () => {
  assert.ok(routingGuide.includes('../../' + capture));
  const turn = evidence.split('\n\n').find((p) => p.includes('--model gpt-reserve'));
  for (const fact of ['includeHidden: true', 'hidden: true', '11/11', 'turn/completed'])
    assert.ok(turn.includes(fact), fact);
});
