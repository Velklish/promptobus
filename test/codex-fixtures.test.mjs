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
await test('Codex availability documents the measured notification duration and the remaining fallback limit', () => {
  assert.ok(
    availabilityDocs.includes(
      'a live worker turn produced a notification with nested `rateLimits.primary.windowDurationMins: 10080`',
    ),
  );
  assert.ok(availabilityDocs.includes('the missing-method fallback itself remains unmeasured'));
});
await test('model routing documents the completed hidden-model turn', () =>
  assert.ok(routingGuide.includes('a live `gpt-reserve` turn completed')));
