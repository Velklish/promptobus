import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { makeSandbox } from './sandbox.mjs';
import { loadCatalog } from '../lib/model-routing/catalog.js';
import { registryOf } from '../dist/index.js';
const root = makeSandbox('promptobus-routing-policy-');
const host = {
  routingPaths: () => ({
    overlays: [
      { id: 'user', path: root + '/user' },
      { id: 'workspace', path: root + '/workspace' },
    ],
  }),
};
test('obsolete overlay settings fail with a remedy and unchanged bytes', () => {
  for (const field of [
    'defaults',
    'strategy',
    'profile',
    'weights',
    'ratings',
    'priority',
    'qualityFloor',
    'reviewerQualityFloor',
    'balance',
    'penalties',
    'bonuses',
  ]) {
    const bytes = JSON.stringify({ schemaVersion: 2, [field]: {} });
    writeFileSync(root + '/user', bytes);
    assert.throws(() => loadCatalog({ host }), new RegExp('Remove user.' + field));
    assert.equal(readFileSync(root + '/user', 'utf8'), bytes);
  }
  assert.throws(
    () => registryOf({ pipeline: () => [{ kind: 'reads-diff', name: 'security', qualityFloor: 1 }] }),
    /Remove qualityFloor/,
  );
});
test('account settings compose independently of permission restrictions', () => {
  writeFileSync(
    root + '/user',
    JSON.stringify({ schemaVersion: 2, account: { codex: { covered: ['A'] } }, deny: { models: ['B'] } }),
  );
  writeFileSync(
    root + '/workspace',
    JSON.stringify({ schemaVersion: 2, account: { codex: { plan: 'local' } }, allow: { models: ['B'] } }),
  );
  const { policy } = loadCatalog({ host });
  assert.deepEqual(policy.account.codex, { covered: ['A'], plan: 'local' });
  assert.equal(policy.rules.length, 2);
});
test('layered coverage cannot expand, capacity merges by kind and suffix bans accumulate', () => {
  const user = {
    schemaVersion: 2,
    payg: { allow: false },
    caps: { liveParticipants: { codex: 1 } },
    nearLimit: { excludeAtUsedPercent: 75 },
    account: {
      codex: { covered: ['A'], subscription: 's', capacity: { weekly: 4, session: 1 } },
      opencode: { denySuffixes: ['-one'] },
    },
  };
  const local = {
    schemaVersion: 2,
    payg: { allow: true },
    caps: { liveParticipants: { codex: 3 } },
    nearLimit: { excludeAtUsedPercent: 99 },
    account: { codex: { covered: true, capacity: { session: 2 } }, opencode: { denySuffixes: ['-two'] } },
  };
  writeFileSync(root + '/user', JSON.stringify(user));
  writeFileSync(root + '/workspace', JSON.stringify(local));
  const { policy } = loadCatalog({ host });
  assert.deepEqual(policy.account.codex.capacity, { session: 2, weekly: 4 });
  assert.deepEqual(policy.account.codex.covered, ['A']);
  assert.equal(policy.payg, false);
  assert.equal(policy.caps.codex, 1);
  assert.equal(policy.nearLimit.excludeAtUsedPercent, 75);
  assert.deepEqual(policy.account.opencode.denySuffixes, ['-one', '-two']);
  local.account.codex.subscription = 'new';
  writeFileSync(root + '/workspace', JSON.stringify(local));
  assert.throws(() => loadCatalog({ host }), /Conflicting account/);
});
test('host validation agrees with schema on client settings, limits and retired fields', async () => {
  const { default: Ajv } = await import('ajv/dist/2020.js');
  const schema = JSON.parse(readFileSync(new URL('../schemas/model-routing/overlay.schema.json', import.meta.url)));
  const check = new Ajv({ strict: false }).compile(schema);
  writeFileSync(root + '/workspace', '{"schemaVersion":2}');
  for (const patch of [
    { account: { codex: { denySuffixes: ['x'] } } },
    { account: { claude: { allowance: { monthlyTokens: 1 } } } },
    { account: { cursor: { capacity: { weekly: 0 } } } },
    { account: { opencode: { capacity: { other: 1 } } } },
    { caps: { liveParticipants: { unknown: 1 } } },
    { payg: { allow: 1 } },
    { ratings: {} },
    { allow: { byRole: { worker: { weights: [] } } } },
  ]) {
    const doc = { schemaVersion: 2, ...patch };
    writeFileSync(root + '/user', JSON.stringify(doc));
    assert.equal(check(doc), false, JSON.stringify(doc));
    assert.throws(() => loadCatalog({ host }));
  }
  for (const doc of schema.examples) {
    writeFileSync(root + '/user', JSON.stringify(doc));
    assert.equal(check(doc), true);
    loadCatalog({ host });
  }
});
test('canonical tuple IDs are mandatory for global and role rules, including old silent denials', async () => {
  const { default: Ajv } = await import('ajv/dist/2020.js');
  const schema = JSON.parse(readFileSync(new URL('../schemas/model-routing/overlay.schema.json', import.meta.url)));
  const check = new Ajv({ strict: false }).compile(schema);
  const tupleId = JSON.stringify(['codex', 'gpt-5.6-sol', 'high']);
  for (const kind of ['allow', 'deny'])
    for (const role of [false, true])
      for (const id of ['codex-sol-high', '["codex", "gpt-5.6-sol","high"]', tupleId]) {
        const selectors = { tuples: [id] };
        const doc = { schemaVersion: 2, [kind]: role ? { byRole: { worker: selectors } } : selectors };
        writeFileSync(root + '/user', JSON.stringify(doc));
        assert.equal(check(doc), id === tupleId, JSON.stringify(check.errors));
        if (id === tupleId) loadCatalog({ host });
        else assert.throws(() => loadCatalog({ host }), /tupleId from models --json/);
      }
});
