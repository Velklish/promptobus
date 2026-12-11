// Model routing contract: the schemas, the code lists, and the golden output —
// all of it before the resolver exists. Run: npm test
//
// The subject is a CONTRACT, not behaviour: nine tasks (PB-13…PB-21) implement
// against these files, and a shape decided wrong here is decided wrong nine
// times. So the checks are of three kinds, and the kinds do not mix.
//
// 1. The shapes: every schema validates its own examples, the golden fixtures
//    validate against their schemas, and the code lists in the schemas and in
//    the reference are the SAME list read from two places. The last one is the
//    "listed once" rule of the reference made mechanical — a code added to an
//    enum and forgotten in the table (or the reverse) goes red here.
// 2. Selection without routing keeps the chosen driver defaults.
// 3. The command against the goldens. Until PB-21 these four were `node:test`
//    `todo` entries — the runner reported them as todo and the file still
//    exited 0 (see the runner header in run.mjs) — because there was no
//    `models` command to run. PB-21 wired one, and they run for real: the
//    decision and the text are reproduced end to end from the fixture catalog
//    and the fixture cache, the reference error-code table is a subset of the
//    published `ERROR_CODES`, and `--help` names what the CLI now answers.
//    Behaviour UNDER the command — the gates, the metadata, the no-write
//    promises — is [model-routing-command.test.mjs](model-routing-command.test.mjs);
//    this file stays the contract.
//
// The golden pair is input-and-output: `catalog.json` and `snapshot.json` are
// the pinned inputs, `decision.json` and `models.txt` the pinned outputs. A
// golden output with no pinned input cannot be reproduced by the task that has
// to make it green. Two fields cannot be compared raw — the overlay paths and
// the clock-derived `ageSec` — so the fixtures carry placeholders and the
// comparison normalises them; which run produces the files, and exactly what is
// normalised, is [README.md](fixtures/model-routing/README.md) next to them.
// Normalised, not excluded: an excluded field is an unpinned field.
// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import { liftHarness, resolveEffort, resolvePermissionMode } from '../lib/spawn.js';
import { resolveLaunchHarnesses, chooseLaunchHarness } from '../lib/strict-launch.js';
import { models } from '../lib/models.js';
import { createStandaloneHost } from '../dist/host-index.js';
import { adapterMap, availableStub, counter } from './routing-stubs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SCHEMAS = path.join(ROOT, 'schemas', 'model-routing');
const FIXTURES = path.join(here, 'fixtures', 'model-routing');
const CLI_DOC = path.join(ROOT, 'docs', 'reference', '03-cli.md');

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
    'catalog.schema.json': 'catalog.json',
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
    ['catalog.json', 'urn:promptobus:model-routing:catalog'],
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
    o.harnesses.example.models = [{ model: 'm', rated: false, flags }];
    return o;
  };
  assert.equal(validate(withFlags(['no-zdr'])), true, ajv.errorsText(validate.errors));
  assert.equal(validate(withFlags(['no-zdrr'])), false, 'a flag outside the closed list was accepted');
});

test('the golden decision carries every window of every harness the snapshot held', () => {
  // The availability block travels IN the decision document rather than being
  // printed from a second source, which is what keeps `--json` and the text form
  // from drifting. This check is the "every window" half of that promise: the
  // decision must not summarise the snapshot it was made on.
  const snapshot = readJson(path.join(FIXTURES, 'snapshot.json'));
  const d = readJson(path.join(FIXTURES, 'decision.json'));
  assert.deepEqual(
    d.harnesses.map((h) => h.harness),
    Object.keys(snapshot.harnesses),
  );
  for (const h of d.harnesses) {
    const entry = snapshot.harnesses[h.harness];
    assert.deepEqual(h.windows ?? [], entry.windows ?? [], `${h.harness}: windows differ from the snapshot`);
    assert.deepEqual(h.tier ?? null, entry.tier ?? null, `${h.harness}: tier differs from the snapshot`);
  }
  const text = readFileSync(path.join(FIXTURES, 'models.txt'), 'utf8');
  for (const h of d.harnesses) {
    for (const w of h.windows ?? []) {
      assert.ok(text.includes(w.id), `${h.harness}/${w.id}: the window is in --json and not in the text form`);
    }
  }
});

// --- the code lists are one list, read from two places -----------------------

// Codes are taken from the reference by table, not by a grep of the whole file:
// the prose around the tables also mentions codes in backticks, and a grep would
// count those as declarations. A row's code is the first backticked token after
// the row's leading column.
function docSection(from, to) {
  const text = readFileSync(CLI_DOC, 'utf8');
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `${CLI_DOC} has no heading ${from}`);
  const end = to ? text.indexOf(to, start) : text.length;
  assert.notEqual(end, -1, `${CLI_DOC} has no heading ${to}`);
  return text.slice(start, end);
}

function tableCodes(section, kind = null) {
  const codes = [];
  for (const line of section.split('\n')) {
    if (
      !line.startsWith('|') ||
      line.startsWith('|---') ||
      line.startsWith('| Code') ||
      line.startsWith('| Kind') ||
      line.startsWith('| What')
    )
      continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (kind !== null && cells[0] !== kind) continue;
    const cell = kind === null ? cells[0] : cells[1];
    const m = cell.match(/^`([^`]+)`$/);
    if (m) codes.push(m[1]);
  }
  return codes;
}

test('the reference lists every code exactly once', () => {
  const sections = [
    tableCodes(docSection('### Reason codes', '### Exclusion')),
    tableCodes(docSection('### Exclusion', '### Error codes'), 'exclusion'),
    tableCodes(docSection('### Exclusion', '### Error codes'), 'adjustment'),
    tableCodes(docSection('### Exclusion', '### Error codes'), 'warning'),
    tableCodes(docSection('### Error codes', '### Files')),
  ];
  for (const codes of sections) {
    assert.ok(codes.length, 'a code table came back empty — the headings moved');
    assert.deepEqual([...new Set(codes)], codes, `duplicate code in one table: ${codes.join(', ')}`);
  }
});

test('the schema enums and the reference tables are the same lists', () => {
  const decision = readJson(path.join(SCHEMAS, 'decision.schema.json'));
  const snapshot = readJson(path.join(SCHEMAS, 'snapshot.schema.json'));
  const pairs = [
    ['reason', snapshot.$defs.reason.enum, tableCodes(docSection('### Reason codes', '### Exclusion'))],
    [
      'exclusion',
      decision.$defs.exclusionCode.enum,
      tableCodes(docSection('### Exclusion', '### Error codes'), 'exclusion'),
    ],
    [
      'adjustment',
      decision.$defs.adjustmentCode.enum,
      tableCodes(docSection('### Exclusion', '### Error codes'), 'adjustment'),
    ],
    ['warning', decision.$defs.warningCode.enum, tableCodes(docSection('### Exclusion', '### Error codes'), 'warning')],
  ];
  for (const [kind, fromSchema, fromDoc] of pairs) {
    assert.deepEqual(
      [...fromDoc].sort(),
      [...fromSchema].sort(),
      `${kind} codes drifted between the schema and 03-cli.md`,
    );
  }
});

// --- the golden decision says what the ADR says ------------------------------

test('the golden decision is the ADR arithmetic, not a shape with numbers in it', () => {
  // The golden exists to be reproduced by PB-18. A fixture whose components do
  // not add up to its own base would be reproduced by nothing, and the task
  // would "fix" the resolver until it matched a wrong number.
  const d = readJson(path.join(FIXTURES, 'decision.json'));
  assert.equal(d.strategy, 'balanced');
  assert.deepEqual(d.weights, { quality: 40, speed: 25, quotaCost: 20, remaining: 15 });
  assert.equal(
    Object.values(d.weights).reduce((a, b) => a + b, 0),
    100,
  );

  const scored = d.candidates.filter((c) => c.score);
  assert.ok(scored.length >= 2, 'the golden needs more than one scored candidate to pin an order');
  for (const c of scored) {
    const sum = Object.values(c.score.components).reduce((a, b) => a + b, 0);
    assert.equal(c.score.base, Math.round(sum * 100) / 100, `${c.tupleId}: components do not sum to base`);
    const adj = c.score.adjustments.reduce((a, x) => a + x.points, 0);
    assert.equal(
      c.score.total,
      Math.round((c.score.base + adj) * 100) / 100,
      `${c.tupleId}: base plus adjustments is not the total`,
    );
  }
  const totals = scored.map((c) => c.score.total);
  assert.deepEqual(
    totals,
    [...totals].sort((a, b) => b - a),
    'scored candidates are not in descending order',
  );
  assert.equal(
    d.candidates.findIndex((c) => c.excluded) > d.candidates.findLastIndex((c) => c.score),
    true,
    'excluded candidates must follow the scored ones',
  );

  const chosen = d.candidates.filter((c) => c.chosen);
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0].score.total, Math.max(...totals));
  assert.equal(d.chosen.tupleId, chosen[0].tupleId);
  // Every excluded candidate says why, and every unknown-availability candidate
  // carries the penalty the ADR fixed.
  for (const c of d.candidates.filter((x) => x.excluded)) assert.equal(c.score, null, c.tupleId);
  for (const c of scored.filter((x) => x.availability.state === 'unknown')) {
    assert.deepEqual(c.score.adjustments, [{ code: 'unknown-availability', points: -10 }], c.tupleId);
  }
});

test('the golden text output renders the golden decision, same order and same numbers', () => {
  const d = readJson(path.join(FIXTURES, 'decision.json'));
  const text = readFileSync(path.join(FIXTURES, 'models.txt'), 'utf8');
  assert.ok(text.endsWith('\n'), 'the golden text must end with exactly one newline');
  assert.equal(/[ \t]+\n/.test(text), false, 'the golden text has trailing whitespace on a line');
  // Rows are taken from the `candidates:` block only, up to the blank line that
  // ends it. A regex over the whole file would also catch the runtime-model
  // lines, which are indented the same way — and that false positive is exactly
  // what the first run of this check produced.
  const block = text.split('\ncandidates:\n')[1].split('\n\n')[0];
  const rows = block.split('\n').filter(Boolean);
  assert.deepEqual(
    rows.map(
      (l) =>
        l
          .trim()
          .replace(/^[*-] /, '')
          .split(/\s+/)[0],
    ),
    d.candidates.map((c) => c.tupleId),
    'the text prints candidates in a different order than the decision',
  );
  for (const c of d.candidates.filter((x) => x.score)) {
    assert.ok(text.includes(c.score.total.toFixed(2)), `${c.tupleId}: its score is not in the text output`);
  }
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

// --- the command: the goldens, reproduced end to end -------------------------

/**
 * The workspace the golden run happens in: a real standalone host, the fixture
 * snapshot seeded as its availability cache, and two placeholder harnesses in
 * its declaration.
 *
 * A real host and not a stand-in, because the fixtures README says what this
 * check is for: the overlay paths in the decision are the REAL ones this run
 * has — `os.homedir()` and the workspace root — and the comparison substitutes
 * them. A stand-in answering invented paths would test the substitution and not
 * the host. The suite runner gives every file a home of its own inside the run
 * directory, so "the real home" here holds no person's overlay file and the
 * golden's "no overlay present at either layer" is true by construction.
 */
function goldenBox() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-routing-'));
  writeFileSync(path.join(root, 'promptobus.json'), `${JSON.stringify({ tools: ['example', 'other'] }, null, 2)}\n`);
  const host = createStandaloneHost({ cwd: root, commandName: 'promptobus', version: '0.0.0' });
  const { cacheFile } = host.routingPaths();
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, readFileSync(path.join(FIXTURES, 'snapshot.json'), 'utf8'), { mode: 0o600 });
  return { root, host, cacheFile };
}

/** A stream that keeps what the command wrote, so stdout can be compared byte for byte. */
function sink() {
  const chunks = [];
  return {
    write: (c) => chunks.push(c),
    get text() {
      return chunks.join('');
    },
  };
}

/**
 * The clock the fixtures README freezes — twelve seconds after the snapshot was
 * taken, which is where each cached reading's `ageSec: 12` comes from.
 *
 * `Date.now` is replaced rather than a `now` argument passed, because the age is
 * not the only thing the clock decides: the cache TTLs are read against it too,
 * and an entry carrying limit windows is live for sixty seconds. With the real
 * clock the fixture would be long expired and the run would resolve on
 * `stale_cache` — a different document, and not the one pinned here.
 */
const FROZEN = Date.parse('2026-09-05T09:00:12.000Z');
async function atFrozenClock(fn) {
  const real = Date.now;
  Date.now = () => FROZEN;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

/** The README's two substitutions, longest prefix first. */
function normalise(box, text) {
  const pairs = [
    [box.host.workspaceRoot(), '<workspaceRoot>'],
    [os.homedir(), '~'],
  ].sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [from, to] of pairs) out = out.split(from).join(to);
  return out;
}

/**
 * The golden run: `models --strategy balanced --role worker --no-probe`, against the fixture
 * catalog and the fixture cache, with a probe counter in place of every adapter.
 *
 * The counter is the point of the stand-ins here rather than their answers: this
 * command reads the cache and asks no harness anything, so the count must stay
 * at zero — and a suite that started three real binaries to reproduce a fixture
 * would be measuring the machine it runs on.
 */
async function goldenRun({ json = false } = {}) {
  const box = goldenBox();
  const probes = counter();
  const out = sink();
  await atFrozenClock(() =>
    models(box.host, {
      strategy: 'balanced',
      role: 'worker',
      noProbe: true,
      json,
      catalogFile: path.join(FIXTURES, 'catalog.json'),
      adapterFor: adapterMap({ example: availableStub(probes), other: availableStub(probes) }),
      output: out,
    }),
  );
  assert.equal(probes.probes, 0, '`models --no-probe` must ask no harness anything');
  return { box, text: out.text };
}

test('`models --json` matches decision.json, normalised as the fixtures README says', async () => {
  const { box, text } = await goldenRun({ json: true });
  assert.deepEqual(JSON.parse(normalise(box, text)), readJson(path.join(FIXTURES, 'decision.json')));
});

test('`models` text matches models.txt, normalised as the fixtures README says', async () => {
  const { box, text } = await goldenRun();
  assert.equal(normalise(box, text), readFileSync(path.join(FIXTURES, 'models.txt'), 'utf8'));
});

test('the reference error-code table is a subset of ERROR_CODES', async () => {
  const { ERROR_CODES } = await import('../dist/index.js');
  const documented = tableCodes(docSection('### Error codes', '### Files'));
  assert.ok(documented.length, 'the error-code table came back empty');
  assert.deepEqual(
    documented.filter((c) => !ERROR_CODES.includes(c)),
    [],
  );
});

test('harness-refused is declared in ERROR_CODES and named in the reference table', async () => {
  const { ERROR_CODES } = await import('../dist/index.js');
  const documented = tableCodes(docSection('### Error codes', '### Files'));
  assert.ok(ERROR_CODES.includes('harness-refused'));
  assert.ok(documented.includes('harness-refused'));
});

test('--help names models, --strategy and --allow-payg', async () => {
  const { helpText } = await import('../lib/cli.js');
  const text = helpText({ kind: 'promptobus-host', commandName: 'promptobus', version: '0.0.0' });
  assert.match(text, /promptobus models /);
  assert.match(text, /--strategy /);
  assert.match(text, /--allow-payg/);
  assert.doesNotMatch(text, /Without --strategy\s+nothing\s+is routed and the command takes today's path/);
  assert.doesNotMatch(text, /--strategy defaults to balanced,\s+--role to worker/);
  assert.doesNotMatch(
    text,
    /effectiveStrategy/,
    'help must explain the helper behavior without exposing its code identifier',
  );
  assert.match(text, /recorded\s+workspace default\s+\(promptobus models strategy\) routes\s+the call/);
  assert.match(text, /Without --strategy, models uses the recorded default, balanced when\s+no layer records one/);
});
