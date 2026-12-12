import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compact, table } from './doc-table.mjs';
import { REVIEW_FILE_TOOLS } from 'promptobus/bb-reviewer';
import { executionSchema, roleSchema } from '../.test-build/protocol.js';
import { selectBbExecution } from '../.test-build/routing.js';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const drivers = readFileSync(new URL('../../../docs/reference/05-drivers.md', import.meta.url), 'utf8');
const selection = drivers.split('## BB provider selection')[1].split('\n## ')[0];

function checkWorkspace(doc, reference) {
  const limits = table(doc, 'Operation or evidence', 'Rule');
  for (const [key, value] of [
    ['Explicit `--provider`', 'No substitution'],
    ['Unlisted role/provider pair', 'Refuse'],
    ['Remote environment', 'Refuse'],
    ['Worker commands', "Worker's native provider"],
    ['Host execution of worker commands', 'No'],
    ['Sandbox grants from `ownedRoots`, `readRoots` or preflight', 'None'],
    ['Rebuild backup', 'Operator'],
    ['Writer quiescence', 'Operator'],
    ['Byte/ID/order verification', 'Operator'],
    ['Rebuild recovery', 'Disabled'],
    ['Rebuild routing', 'Denied'],
    ['Rebuild actor starts', '0'],
    ['Live acceptance from SDK fixtures', 'No'],
    ['Live acceptance from public SDK type compatibility', 'No'],
  ])
    assert.equal(limits.get(key), value, key);

  assert.ok(doc.includes('### Workspace limits'));
  const profile = reference.split('## BB standard workspace profile')[1].split('\n## ')[0];
  for (const text of [compact(doc), compact(profile)]) {
    assert.match(text, /bb promptobus coordinator storage --thread [\w-]+/);
    assert.match(text, /bb promptobus message-order rebuild --environment [\w-]+/);
    assert.ok(text.includes('`serviceTier: default`'));
    for (const { name } of REVIEW_FILE_TOOLS) assert.ok(text.includes('`pb_review_' + name + '`'), name);
  }
  for (const anchor of ['shared-coordinator-storage', 'message-order-maintenance', 'workspace-limits'])
    assert.ok(profile.includes('../../integrations/bb/README.md#' + anchor), anchor);
  assert.doesNotMatch(
    compact(doc),
    /role threads use (?:built-in )?Codex except reviewers|provider substitution and remote environments refuse/i,
  );
}

test('standard BB workspace documentation carries storage, maintenance and native permission boundaries', () => {
  checkWorkspace(readme, drivers);
});

test('BB workspace checks allow reflow and reject inverted or conflicting policy', () => {
  const reworded = drivers
    .replace(/[^.\n]*`serviceTier: default`[^.\n]*\./, 'The SDK uses `serviceTier: default` for participants.')
    .replace(/coordinator\s+storage\s+--thread/, 'coordinator storage\n--thread');
  assert.notEqual(reworded, drivers);
  const padded = readme.replaceAll(' | ', '   |   ');
  checkWorkspace(padded, reworded);
  const normalized = padded.replace(/[ \t]*\|[ \t]*/g, ' | ');
  for (const [before, after] of [
    ['Operation or evidence | Rule', 'Operation or evidence | Prohibited rule'],
    ['Host execution of worker commands | No', 'Host execution of worker commands | Yes'],
    ['preflight | None', 'preflight | Write'],
    ['verification | Operator', 'verification | Host'],
    ['Rebuild recovery | Disabled', 'Rebuild recovery | Enabled'],
    ['Rebuild routing | Denied', 'Rebuild routing | Allowed'],
    ['SDK fixtures | No', 'SDK fixtures | Yes'],
    ['type compatibility | No', 'type compatibility | Yes'],
    ['No substitution', 'Replace with Codex'],
    ['Remote environment | Refuse', 'Remote environment | Allow |\n| Remote environment | Refuse'],
    ['Unlisted role/provider pair | Refuse', 'Unlisted role/provider pair | Allow'],
  ]) {
    const changed = normalized.replace(before, after);
    assert.notEqual(changed, normalized, before);
    assert.throws(() => checkWorkspace(changed, drivers), assert.AssertionError, before);
  }
});

const providers = executionSchema.shape.providerId.options;
const sdk = {
  hosts: { get: async () => ({ id: 'host', status: 'connected', lifecycle: { phase: 'active' } }) },
  providers: {
    list: async () =>
      providers.map((id) => ({
        id,
        available: true,
        capabilities: { permissionModes: ['accept-edits'], modelCatalogScope: 'host' },
        maintenance: {},
      })),
    models: async () => ({
      models: [
        {
          id: 'm',
          model: 'm',
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
        },
      ],
    }),
  },
};
const select = (role, provider) =>
  selectBbExecution({ sdk }, { role, hostId: 'host', environmentOwner: 'bb' }, { model: 'm', provider });
const roles = (cell) => cell.split(/,\s*/).sort();

test('BB role documentation follows actual provider admission, defaults and explicit selections', async () => {
  const policy = readme.split('## Provider and model selection')[1].split('\n## ')[0];
  assert.ok(selection.includes('../../integrations/bb/README.md#provider-and-model-selection'));
  const matrix = table(policy, 'Provider', 'Supported roles', 'Selection', 'Usage', 'ACP evidence');
  const reference = table(selection, 'BB provider', 'Admitted roles', 'Model/effort source', 'Account windows');
  for (const mapping of [matrix, reference])
    assert.deepEqual([...mapping.keys()].sort(), providers.map((id) => '`' + id + '`').sort());
  const harnesses = new Set();
  const byDefault = new Map();
  for (const role of roleSchema.options) byDefault.set(role, (await select(role)).providerId);
  for (const provider of providers) {
    const admitted = [];
    const defaults = [];
    for (const role of roleSchema.options) {
      if (byDefault.get(role) === provider) defaults.push(role);
      let result;
      try {
        result = await select(role, provider);
      } catch (error) {
        assert.match(error.message, /requires provider/);
        continue;
      }
      assert.equal(result.providerId, provider);
      assert.equal(result.providerSource, 'explicit');
      harnesses.add(result.harness);
      admitted.push(role);
    }
    const id = '`' + provider + '`';
    const [listed, mode, , coverage] = matrix.get(id);
    assert.deepEqual(roles(listed), admitted.sort(), provider);
    assert.deepEqual(roles(reference.get(id)[0]), admitted, provider);
    assert.equal(mode, defaults.length ? 'Default' : 'Explicit', provider);
    if (defaults.length) assert.deepEqual(admitted, defaults.sort(), provider);
    if (provider.startsWith('acp-')) assert.equal(coverage, 'SDK fixtures', provider);
  }
  assert.deepEqual(harnesses, new Set(executionSchema.shape.harness.options));
  assert.deepEqual(new Set([...selection.matchAll(/`harness: ([a-z]+)`/g)].map((m) => m[1])), harnesses);
  for (const text of [selection, policy]) assert.ok(text.includes('`accept-edits`'));
});
