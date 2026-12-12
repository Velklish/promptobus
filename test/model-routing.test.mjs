import './home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import { liftHarness, resolveEffort, resolvePermissionMode } from '../lib/spawn.js';
import { resolveLaunchHarnesses, chooseLaunchHarness } from '../lib/strict-launch.js';
import { createStandaloneHost } from '../dist/host-index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SCHEMAS = path.join(ROOT, 'schemas', 'model-routing');
const FIXTURES = path.join(here, 'fixtures', 'model-routing');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const schemaFiles = readdirSync(SCHEMAS)
  .filter((n) => n.endsWith('.schema.json'))
  .sort();

// `strict: false` for the same reason as the protocol v1 parity file: the own
// vocabulary (`$defs` cross-references between sibling schemas, `oneOf` beside
// `null`) is suspicious to ajv in strict mode, and the subject is the verdict.
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const name of schemaFiles) ajv.addSchema(readJson(path.join(SCHEMAS, name)));
const validatorFor = (id) => {
  const v = ajv.getSchema(id);
  assert.ok(v, `no schema registered under ${id}`);
  return v;
};

// --- schemas validate their own examples ------------------------------------

test('every routing schema validates the examples it carries', () => {
  assert.ok(schemaFiles.length >= 4, `expected the four routing schemas, found ${schemaFiles.join(', ')}`);
  for (const name of schemaFiles) {
    const schema = readJson(path.join(SCHEMAS, name));
    for (const [i, example] of (schema.examples ?? []).entries()) {
      const validate = validatorFor(schema.$id);
      assert.equal(validate(example), true, `${name} example ${i}: ${ajv.errorsText(validate.errors)}`);
    }
  }
});

test('no routing schema is left without a document that exercises it', () => {
  // A schema with neither examples nor a fixture is a shape nobody has read
  // back. The fixture side of the pairing is named here so that adding a fifth
  // schema forces a decision rather than passing in silence.
  const byFixture = {
    'snapshot.schema.json': 'snapshot.json',
    'decision.schema.json': 'decision.json',
  };
  for (const name of schemaFiles) {
    const schema = readJson(path.join(SCHEMAS, name));
    const examples = (schema.examples ?? []).length;
    assert.ok(
      examples > 0 || byFixture[name],
      `${name} has no examples and no fixture — nothing validates this schema`,
    );
  }
});

test('the golden fixtures validate against their schemas', () => {
  const pairs = [
    ['snapshot.json', 'urn:promptobus:model-routing:snapshot'],
    ['decision.json', 'urn:promptobus:model-routing:decision'],
  ];
  for (const [file, id] of pairs) {
    const validate = validatorFor(id);
    assert.equal(validate(readJson(path.join(FIXTURES, file))), true, `${file}: ${ajv.errorsText(validate.errors)}`);
  }
});

// --- snapshot v2: the shapes ADR-005 added, and the ones it refuses ----------

test('the snapshot schema is version 2, and a version 1 document is not one', () => {
  // ADR-005 decision D: a v1 cache is discarded rather than migrated, and the
  // schema is where that is a fact rather than a policy — a document of the old
  // version does not validate, so nothing can write one back half-converted.
  const validate = validatorFor('urn:promptobus:model-routing:snapshot');
  const v2 = readJson(path.join(FIXTURES, 'snapshot.json'));
  assert.equal(v2.schemaVersion, 2);
  assert.equal(validate(v2), true, ajv.errorsText(validate.errors));
  assert.equal(validate({ ...v2, schemaVersion: 1 }), false, 'a v1 document still validates');
});

test('a window states its kind, its length and what it binds — or it is not a window', () => {
  // ADR-005 requires separate kind, length and scope fields; the schema derives
  // none. Codex may choose kind from source duration before writing those fields.
  const validate = validatorFor('urn:promptobus:model-routing:snapshot');
  const doc = readJson(path.join(FIXTURES, 'snapshot.json'));
  const withWindow = (w) => {
    const out = structuredClone(doc);
    out.harnesses.example.windows = [w];
    return out;
  };
  const ok = { id: 'w', kind: 'session', lengthSec: 18000, usedPercent: 40, scope: null };
  assert.equal(validate(withWindow(ok)), true, ajv.errorsText(validate.errors));

  const refused = {
    'no kind': { ...ok, kind: undefined },
    'a kind outside the three': { ...ok, kind: 'daily' },
    'no length': { ...ok, lengthSec: undefined },
    'a length of zero': { ...ok, lengthSec: 0 },
    'no scope at all': { ...ok, scope: undefined },
    'an auto pool with no model list': { ...ok, scope: { pool: 'auto' } },
    'an api pool carrying a model list': { ...ok, scope: { pool: 'api', models: ['x'] } },
    'a scope that is neither': { ...ok, scope: { bucket: 'x' } },
  };
  for (const [why, w] of Object.entries(refused)) {
    assert.equal(validate(withWindow(JSON.parse(JSON.stringify(w)))), false, `${why}: accepted`);
  }
  // A model scope without its resolved ids is the one case that STAYS: the
  // adapter could not resolve the harness's display name, and the window is
  // printed for a person while binding nothing.
  assert.equal(
    validate(withWindow({ ...ok, scope: { model: 'Example Deep' } })),
    true,
    ajv.errorsText(validate.errors),
  );
});

test('the tier and the flag list are closed vocabularies, not free text', () => {
  // The tier is the second adapter-authored string that reaches disk, and it is
  // shaped like a code so it cannot carry an address or a line of harness
  // output. The flag list is closed because an overlay may deny by a flag
  // (ADR-005), and a name checked against nothing would let a typo ban silently
  // nothing.
  const validate = validatorFor('urn:promptobus:model-routing:snapshot');
  const doc = readJson(path.join(FIXTURES, 'snapshot.json'));
  const withTier = (tier) => {
    const o = structuredClone(doc);
    o.harnesses.example.tier = tier;
    return o;
  };
  assert.equal(validate(withTier({ name: 'plus', source: 'probe' })), true, ajv.errorsText(validate.errors));
  assert.equal(validate(withTier(null)), true, 'a harness that names no plan');
  for (const [why, tier] of [
    ['a source outside the four', { name: 'plus', source: 'guess' }],
    ['a name with a space', { name: 'Team Plan', source: 'user' }],
    ['an address', { name: 'a@example.invalid', source: 'probe' }],
    ['no source', { name: 'plus' }],
  ])
    assert.equal(validate(withTier(tier)), false, `${why}: accepted`);

  const withFlags = (flags) => {
    const o = structuredClone(doc);
    o.harnesses.example.models = [{ model: 'm', flags }];
    return o;
  };
  assert.equal(validate(withFlags(['no-zdr'])), true, ajv.errorsText(validate.errors));
  assert.equal(validate(withFlags(['no-zdrr'])), false, 'a flag outside the closed list was accepted');
});

test('new launches require a valid decision and never retry with another driver', async () => {
  const role = 'worker';
  const resolve = (tools) =>
    resolveLaunchHarnesses(createStandaloneHost({ cwd: here, config: { tools } }), {
      role,
      catalogRole: role,
      cwd: here,
    });
  const pick = (resolved, options) => chooseLaunchHarness(resolved, { role, ...options });
  await assert.rejects(pick(await resolve(undefined)), /add a "tools" array.*promptobus.json/);
  await assert.rejects(pick(await resolve([])), /tools: \[\].*disabled/);
  for (const tools of [
    ['codex', 'claude'],
    ['claude', 'codex'],
  ]) {
    const choices = await resolve(tools);
    const chooseHarness = () => assert.fail('a second choice would bypass a refusal');
    await assert.rejects(pick(choices, { dryRun: true, chooseHarness }), /Multiple harnesses.*--harness/);
    await assert.rejects(
      pick(choices, { explicitHarness: 'codex', routedHarness: 'claude', chooseHarness }),
      /conflicts/,
    );
    for (const field of ['explicitHarness', 'routedHarness']) {
      for (const id of ['', 'cursor', 'unknown'])
        await assert.rejects(pick(choices, { [field]: id, chooseHarness }), /not eligible/);
      assert.equal(await pick(choices, { [field]: 'codex', chooseHarness }), 'codex');
    }
    await assert.rejects(
      pick(choices, {
        chooseHarness: async (list) => {
          list.push('cursor');
          return 'cursor';
        },
      }),
      /selection required/,
    );
    assert.equal(await pick(choices, { chooseHarness: async () => 'claude' }), 'claude');
  }
  assert.equal(await pick(await resolve(['codex', 'codex'])), 'codex');
});

test('the sole declared driver supplies the unrouted defaults', () => {
  const host = createStandaloneHost({ cwd: here, config: { tools: ['codex'] } });
  const driver = liftHarness(host);
  assert.equal(driver.id, 'codex');
  for (const id of ['constructor', '__proto__', 'toString']) assert.throws(() => liftHarness(host, id), /unknown/);
  assert.throws(
    () => liftHarness(createStandaloneHost({ cwd: here, config: { tools: ['codex', 'claude'] } })),
    /explicit harness/,
  );

  assert.equal(resolveEffort(undefined, driver), null, 'no --effort must stay null — the driver is not given one');
  assert.equal(
    resolvePermissionMode(undefined, driver),
    driver.options.defaultPermissionMode,
    'no --permission-mode must fall back to the driver default',
  );
  assert.equal(typeof driver.options.defaultModel, 'string');
  assert.ok(
    driver.options.defaultModel.length,
    'no --model resolves to driver.options.defaultModel (lib/spawn.js) — it must exist',
  );

  // The gates themselves are unchanged: a value outside the driver's list still
  // refuses, and it refuses before anything is written.
  assert.throws(() => resolveEffort('no-such-effort', driver), /unknown value/);
  assert.throws(() => resolvePermissionMode('no-such-mode', driver), /unknown value/);
});

test('golden decision and text reproduce the same explicit selection', async () => {
  const { resolve } = await import('../lib/model-routing/resolver.js');
  const { render } = await import('../lib/model-routing/render.js');
  const { emptyHistory } = await import('../lib/model-routing/history.js');
  const snapshot = readJson(path.join(FIXTURES, 'snapshot.json'));
  const decision = resolve({
    role: 'worker',
    step: 'worker',
    model: 'example-deep',
    snapshot,
    data: emptyHistory(),
    now: Date.parse(snapshot.takenAt),
    policy: {
      account: { example: { covered: true } },
      rules: [],
      caps: {},
      nearLimit: { usedPercent: 80, excludeAtUsedPercent: 90 },
    },
  });
  assert.deepEqual(decision, readJson(path.join(FIXTURES, 'decision.json')));
  assert.equal(render(decision) + '\n', readFileSync(path.join(FIXTURES, 'models.txt'), 'utf8'));
});
test('review help: title requirements distinguish new, active and empty reviews', () => {
  const help = execFileSync(process.execPath, [path.join(ROOT, 'bin/promptobus.js'), '--help'], { encoding: 'utf8' });
  const review = help.split(/\n\s*promptobus\s+/).find((block) => block.startsWith('review '));
  assert.ok(review);
  const text = review.replace(/\s+/g, ' ');
  for (const flag of ['[--task <id>]', '[--title <name>]']) assert.ok(text.includes(flag), flag);
  const rows = review.split('\n').filter((line) => line.trimStart().startsWith('|'));
  const [header, ...cases] = rows.map((row) =>
    row
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
  assert.deepEqual(header, ['Task', 'Changes', '--title']);
  assert.deepEqual(cases.sort(), [
    ['active', 'any', 'ignored'],
    ['new', 'diff', 'required'],
    ['new', 'untracked only', 'required'],
    ['none opened', 'none', 'unnecessary'],
  ]);
});

test('routing error codes and CLI help match the current interface', async () => {
  const { ERROR_CODES } = await import('../dist/index.js');
  const doc = readFileSync(path.join(ROOT, 'docs/reference/03-cli.md'), 'utf8')
    .split('### Error codes')[1]
    .split('### Files')[0];
  const table = doc.split('| Code | When |\n|---|---|\n')[1].split('\n\n')[0];
  const codes = [...table.matchAll(/^\| `([a-z-]+)` \| .+ \|$/gm)].map((m) => m[1]);
  assert.deepEqual(codes.sort(), [
    'candidates-empty',
    'harness-unknown',
    'limit-hit-at-start',
    'overlay-invalid',
    'pipeline-invalid',
    'role-unknown',
  ]);
  assert.ok(ERROR_CODES.includes('harness-refused'));
  assert.match(doc, /reserves `harness-refused`/);
  assert.match(table, /^\| `harness-unknown` \| .*--clear-exhausted/m);
  for (const code of codes) assert.ok(ERROR_CODES.includes(code), code);
  const help = execFileSync(process.execPath, [path.join(ROOT, 'bin/promptobus.js'), '--help'], { encoding: 'utf8' });
  const commands = help.split(/\n\s*promptobus\s+/);
  const variants = commands.filter((line) => /^models\b/.test(line));
  const signature = (cmd, required = '', optional = '') => [
    cmd,
    required.split(' ').filter(Boolean).sort(),
    optional.split(' ').filter(Boolean).sort(),
  ];
  const flags = (text) => [...text.matchAll(/--([a-z-]+)/g)].map((m) => m[1]).join(' ');
  const options = (command, usage) =>
    signature(command, flags(usage.replace(/\[[^\]]+\]/g, '')), flags(usage.match(/\[[^\]]+\]/g)?.join(' ') ?? ''));
  const leads = commands
    .filter((line) => /^lead\b/.test(line))
    .map((line) => {
      const usage = line.match(/^lead(?:\s+(?:\[[^\]]+\]|--[a-z-]+|<[^>]+>))+/)?.[0] ?? '';
      return options('lead', usage);
    });
  const common = 'harness model effort permission-mode prefer complexity allow-payg refresh dry-run';
  assert.deepEqual(
    leads.sort(),
    [signature('lead', 'brief', 'task title ' + common), signature('lead', 'resume task', 'brief ' + common)].sort(),
  );
  const actual = variants.map((line) => {
    const usage = line.split(/\n\s*\n/)[0].replace(/\s+/g, ' ');
    const command = usage.match(/^models(?:\s+([a-z]+))?/)?.[1] ?? '';
    return options(command, usage);
  });
  assert.deepEqual(
    actual.sort(),
    [
      signature('', '', 'role harness model effort allow-payg prefer complexity refresh no-probe json'),
      signature('validate'),
      signature('initial', 'harness model', 'role effort no-probe'),
      signature('decline', 'harness model', 'effort no-probe'),
      signature('connect', 'source'),
      signature('disconnect', 'source'),
      signature('history', '', 'no-probe'),
      signature('history', 'clear'),
      signature('forget'),
      signature('feedback', 'attempt work revision outcome', 'previous role complexity'),
      signature('feedback', 'task participant work revision outcome', 'previous complexity'),
      signature('', 'clear-exhausted'),
    ].sort(),
  );
  assert.match(
    variants.find((line) => line.includes('--prefer')),
    /\[--(?:refresh\s*\|\s*--no-probe|no-probe\s*\|\s*--refresh)\]/,
  );
  assert.doesNotMatch(help, /--strategy/);
});
