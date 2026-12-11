import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MIN_CODEX_VERSION, PROVEN_CODEX_VERSION } from '../lib/driver-codex.js';
import {
  consumedSchemaNames,
  readConsumedContract,
  validateConsumedContract,
} from '../scripts/codex-schema-contract.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'codex-app-server');
const contractVersions = [MIN_CODEX_VERSION, '0.166.0', '0.167.2', '0.170.0', '0.173.0', PROVEN_CODEX_VERSION];
await test('Codex contract preserves the minimum, historical and selected versions', () =>
  assert.equal(
    JSON.stringify(
      readdirSync(root)
        .filter((version) => existsSync(path.join(root, version, 'contract-provenance.json')))
        .sort(),
    ),
    JSON.stringify([...contractVersions].sort()),
  ));
await test('Codex harness selects the proven contract through its version constant', () => {
  const harnessSource = readFileSync(path.join(here, 'harness-codex.mjs'), 'utf8');
  assert.match(String(harnessSource), /'codex-app-server', PROVEN_CODEX_VERSION/);
});

for (const version of contractVersions) {
  const schemas = readConsumedContract(path.join(root, version), version);
  await test(`Codex ${version} contract contains exactly the consumed schemas`, () => {
    assert.equal(schemas.size, consumedSchemaNames.length);
    assert.ok(schemas.has('ClientRequest.json'));
    assert.ok(schemas.has('ServerRequest.json'));
  });
  const label = `Codex ${version} contract preserves methods and notifications`;
  await test(label, () => {
    const counts = validateConsumedContract(schemas);
    assert.partialDeepStrictEqual(counts, { requests: 16, serverRequests: 10, notifications: 4, responses: 16 });
  });
}
for (const file of ['docs/reference/05-drivers.md', 'docs/guides/contributing.md']) {
  await test(`${file} names the current consumed contract and version-scoped evidence`, () => {
    const content = readFileSync(path.join(here, '..', file), 'utf8');
    assert.ok(content.includes(PROVEN_CODEX_VERSION));
    assert.ok(content.includes('Native evidence is version-scoped.'));
  });
}
await test('Codex live evidence remains outside the schema contract documents', () =>
  assert.ok(existsSync(path.join(root, PROVEN_CODEX_VERSION, 'README.md'))));
const availabilityDocs = readFileSync(path.join(here, '../docs/reference/03-cli.md'), 'utf8');
const routingGuide = readFileSync(path.join(here, '../docs/guides/model-routing.md'), 'utf8');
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
