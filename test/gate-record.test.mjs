// The gate record (PB-201): shape by ajv, the bounds against lib/handoff.js, and the
// shipped reader `send` refuses by: 04-protocol.md § The gate record.
import './home.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GATE_LINE_COUNTS,
  GATE_LINE_VERIFICATION,
  GATE_RECORD_SCHEMA,
  GATE_RECORD_STEM,
  RESULT_BODY_MAX,
} from '../lib/handoff.js';
import { schemaErrors, unsupportedKeywords } from '../lib/schema.js';
import { validate } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const schema = JSON.parse(readFileSync(path.join(ROOT, GATE_RECORD_SCHEMA), 'utf8'));
const GATE_TAIL_MAX = 2000;

// `strict: false` for the reason the neighbouring routing and v1 files give: the own
// vocabulary reads as suspicious to ajv in strict mode, and the subject is the verdict.
const ajv = new Ajv2020({ strict: false, allErrors: true });
const accepts = ajv.compile(schema);
function assertRecord(value, expected) {
  assert.equal(accepts(value), expected, JSON.stringify({ value, ajv: accepts.errors }));
  const errors = schemaErrors(schema, value);
  assert.equal(errors.length === 0, expected, JSON.stringify({ value, errors }));
}

const record = (over = {}) => ({
  command: 'npx --no-install backslop gates',
  exit: 0,
  counts: { gates: 4, green: 4 },
  tree: '93c140dc3c583bb74ec5c1ad8b7f26e6187c45c9',
  dirty: false,
  at: '2026-09-12T20:41:07.000Z',
  by: 'worker:pb-prompts',
  tail: 'gates 4, green 4',
  ...over,
});
const doc = (...records) => ({ schemaVersion: 1, records });
const ABOUT = { tree: '93c140dc3c583bb74ec5c1ad8b7f26e6187c45c9', dirty: false };

// The line a reviewer reads. docs/reference/04-protocol.md § The result hand-off.
function gateAggregate(records, about) {
  const commands = new Map();
  let runner = null;
  for (const entry of records ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'verification') continue;
    if (entry.tree !== about.tree || entry.dirty !== about.dirty) continue;
    const counts = entry.counts;
    if (counts && typeof counts === 'object' && Object.hasOwn(counts, 'gates') && Object.hasOwn(counts, 'green')) {
      if (!runner || String(entry.at) >= String(runner.at)) runner = entry;
      continue;
    }
    const prev = commands.get(entry.command);
    if (!prev || String(entry.at) >= String(prev.at)) commands.set(entry.command, entry);
  }
  if (commands.size === 0) {
    return {
      gates: runner ? runner.counts.gates : 0,
      green: runner ? runner.counts.green : 0,
      agrees: true,
    };
  }
  let green = 0;
  for (const entry of commands.values()) if (entry.exit === 0) green += 1;
  const agrees = !runner || (runner.counts.gates === commands.size && runner.counts.green === green);
  return { gates: commands.size, green, agrees };
}

const refuses = (value) => !accepts(value);

test('the record the preambles ask for is a document this schema accepts', () => {
  assertRecord(doc(record()), true);
});

test('one entry per gate command — four commands are four entries, not four documents', () => {
  assertRecord(
    doc(
      record({ command: 'npm test', counts: { files: 64, tests: 1902 } }),
      record({ command: 'npm run audit', counts: { files: 872 } }),
      record({ command: 'npm run pins', exit: 1, tail: 'pins: 871 of 872' }),
      record(),
    ),
    true,
  );
});

// Each required field, one at a time: a schema that required only some of them would
// still accept the good document above and prove nothing.
const required = ['command', 'exit', 'tree', 'dirty', 'at', 'by'];
const dropped = required.filter((field) => {
  const one = record();
  delete one[field];
  return refuses(doc(one));
});
test('every field the record is defined by is required, not merely documented', () => {
  assert.equal(
    dropped.length,
    required.length,
    `not required: ${required.filter((f) => !dropped.includes(f)).join(', ')}`,
  );
});

// An abbreviation is schema-valid hex and is never equal to what `rev-parse HEAD` prints,
// so a record carrying one could pass the schema and fail the comparison for ever.
test('the sha is full length — an abbreviation is a record that can never match', () => {
  assertRecord(doc(record({ tree: 'a'.repeat(40) })), true);
  assertRecord(doc(record({ tree: 'a'.repeat(64) })), true);
  assertRecord(doc(record({ tree: '1966ace' })), false);
  assertRecord(doc(record({ tree: '1966aceb629304e23519ca4eef1d7ef98e65b6d' })), false);
  assertRecord(doc(record({ tree: 'a'.repeat(41) })), false);
});

test('the sha is a sha and the exit code is a number — a claim in prose is refused', () => {
  assertRecord(doc(record({ tree: 'HEAD' })), false);
  assertRecord(doc(record({ tree: 'zzzz140dc3c583bb74ec5c1ad8b7f26e6187c45c9' })), false);
  assertRecord(doc(record({ exit: '0' })), false);
  assertRecord(doc(record({ exit: -1 })), false);
  assertRecord(doc(record({ dirty: 'no' })), false);
});

test('the address is an address, in bus spelling and not as a participant id', () => {
  assertRecord(doc(record({ by: 'orchestrator' })), true);
  assertRecord(doc(record({ by: 'reviewer:pb-prompts' })), true);
  assertRecord(doc(record({ by: 'approver:pb-prompts' })), true);
  assertRecord(doc(record({ by: 'worker-pb-prompts' })), false);
  assertRecord(doc(record({ by: 'Worker:PB' })), false);
});

test('counts are open by name and closed by type — the next runner names its own', () => {
  assertRecord(doc(record({ counts: { 'test-files': 64 } })), true);
  assertRecord(doc(record({ counts: { files: '64' } })), false);
  assertRecord(doc(record({ counts: { Files: 64 } })), false);
});

test('an unfamiliar field is refused rather than carried — the record has no free-text seam', () => {
  assertRecord(doc(record({ note: 'trust me' })), false);
  assertRecord({ schemaVersion: 1, records: [record()], note: 'trust me' }, false);
  assertRecord({ records: [record()] }, false);
  assertRecord(doc(), false);
});

// Absent means gate: a record written before the field is the same document the check above
// already accepts. `verification` is the card's own run; anything else is not a kind.
test('kind is optional, gate or verification, and an entry without it still passes', () => {
  assert.ok(
    !schema.$defs.record.required.includes('kind') &&
      accepts(doc(record())) &&
      accepts(doc(record({ kind: 'gate' }))) &&
      accepts(doc(record({ kind: 'verification' }))) &&
      refuses(doc(record({ kind: 'card' }))) &&
      refuses({ ...doc(record()), kind: 'verification' }),
    JSON.stringify(accepts.errors),
  );
});

const kindFaults = (value) =>
  schemaErrors(schema, value)
    .map((e) => e.at)
    .join(' ');
test('a kind the schema does not define is refused by field name, and so is kind at the root', () => {
  assert.ok(
    /\/records\/0\/kind/.test(kindFaults(doc(record({ kind: 'card' })))) &&
      /\/kind/.test(kindFaults({ ...doc(record()), kind: 'verification' })) &&
      !/\/records\/0\/kind/.test(kindFaults({ ...doc(record()), kind: 'verification' })),
    kindFaults(doc(record({ kind: 'card' }))),
  );
});

// A repeat of one command, a runner entry that prints the aggregate, and a card run.
// Counting entries would say 6 or 7; the line says 5, which is what the runner printed.
const withoutCounts = (over) => {
  const one = record(over);
  delete one.counts;
  return one;
};
const counted = doc(
  record({
    command: 'npm test',
    exit: 1,
    at: '2026-09-25T20:04:26.811Z',
    counts: { files: 72, passed: 70 },
    tail: '70/72',
  }),
  record({
    command: 'npm test',
    exit: 0,
    at: '2026-09-25T20:08:31.463Z',
    counts: { files: 72, passed: 72 },
    tail: '72/72',
  }),
  withoutCounts({ command: 'npx --no-install backslop lint', at: '2026-09-25T20:11:36.492Z', tail: 'lint: no errors' }),
  record({ command: 'npm run audit', at: '2026-09-25T20:11:39.344Z', counts: { files: 416, packed: 137 } }),
  record({ command: 'npm run pins', at: '2026-09-25T20:11:41.010Z', counts: { files: 416 } }),
  record({ command: 'npm run codex-schema', at: '2026-09-25T20:11:41.346Z', counts: { files: 15 } }),
  record({
    command: 'npx --no-install backslop gates',
    at: '2026-09-25T20:11:41.866Z',
    counts: { gates: 5, green: 5 },
    tail: 'gates 5, green 5',
  }),
  withoutCounts({
    command: 'node test/gate-record.test.mjs',
    exit: 1,
    kind: 'verification',
    at: '2026-09-25T20:12:00.000Z',
  }),
);
const runner = counted.records.find((r) => r.counts && Object.hasOwn(r.counts, 'gates'));
const redLater = {
  ...counted,
  records: counted.records.map((r) => (r.command === 'npm test' && r.exit === 0 ? { ...r, exit: 1 } : r)),
};
const line = gateAggregate(counted.records, ABOUT);
const later = gateAggregate(redLater.records, ABOUT);
test("a repeated command and a runner entry recompute to the runner's own gates 5, green 5", () => {
  assert.ok(
    accepts(counted) &&
      schemaErrors(schema, counted).length === 0 &&
      counted.records.length === 8 &&
      line.gates === runner.counts.gates &&
      line.green === runner.counts.green &&
      line.agrees &&
      later.gates === 5 &&
      later.green === 4 &&
      later.agrees === false,
    JSON.stringify({ line, later }),
  );
});

const runnerOnly = gateAggregate(doc(record()).records, ABOUT);
test("a record whose only gate entry is the runner uses that entry's own gates and green", () => {
  assert.ok(
    accepts(doc(record())) && runnerOnly.gates === 4 && runnerOnly.green === 4 && runnerOnly.agrees,
    JSON.stringify(runnerOnly),
  );
});

const otherTree = 'b'.repeat(40);
const scoped = doc(
  withoutCounts({ command: 'npm test', exit: 1, at: '2026-09-25T20:00:00.000Z' }),
  withoutCounts({ command: 'npm test', exit: 0, tree: otherTree, at: '2026-09-25T20:01:00.000Z' }),
  withoutCounts({ command: 'npm test', exit: 0, dirty: true, at: '2026-09-25T20:02:00.000Z' }),
  withoutCounts({ command: 'npm run lint', exit: 0, at: '2026-09-25T20:03:00.000Z' }),
  record({ at: '2026-09-25T20:04:00.000Z', counts: { gates: 2, green: 1 }, tail: 'gates 2, green 1' }),
);
const scopedLine = gateAggregate(scoped.records, ABOUT);
test('entries on another tree are history, and the line counts the tree it is about', () => {
  assert.ok(
    accepts(scoped) && scopedLine.gates === 2 && scopedLine.green === 1 && scopedLine.agrees,
    JSON.stringify(scopedLine),
  );
});

const protocol = readFileSync(path.join(ROOT, 'docs/reference/04-protocol.md'), 'utf8');
const glossary = readFileSync(path.join(ROOT, 'docs/GLOSSARY.md'), 'utf8');
const handoffDoc = readFileSync(path.join(ROOT, 'docs/reference/03-cli.md'), 'utf8');
test('the gate record example counts the latest exit per command and reports verification separately', () => {
  const section = protocol.split('### The gate record\n')[1].split('\n### ')[0];
  const example = JSON.parse(section.split('```json\n')[1].split('\n```')[0]);
  const records = example.map((entry) => ({ ...ABOUT, by: 'worker:example', ...entry }));
  assertRecord(doc(...records), true);
  const gates = gateAggregate(records, ABOUT);
  const checks = records.filter((entry) => entry.kind === 'verification');
  assert.ok(gates.agrees);
  assert.ok(checks.length && gates.gates && gates.green < gates.gates);
  assert.ok(new Set(records.map((entry) => entry.command)).size < records.length, 'repeated command');
  const output =
    section
      .split('```')[2]
      .split('\n\n')
      .find((part) => part.includes('`gates ')) ?? '';
  assert.doesNotMatch(output, /\b(?:not|never|incorrect)\b/i);
  assert.ok(output.includes(`gates ${gates.gates}, green ${gates.green}`));
  assert.ok(
    output.includes(`verification ${checks.length}, green ${checks.filter((entry) => entry.exit === 0).length}`),
  );
  assert.match(section.replace(/\s+/g, ' '), /(?:missing|absent) `kind` (?:means|defaults to) `gate`/i);
});

test('the hand-off and glossary point to the gate rule shared by the schema and preambles', () => {
  const definition = glossary.split('\n').find((line) => line.startsWith('| kind |'));
  assert.match(definition, /reference\/04-protocol\.md#the-gate-record/);
  assert.match(definition, /[.] (?:defaults to|omission means) `gate`/i);
  assert.match(definition, /`verification` (?:entry )?(?:reports|lists) [^|.]*separately/i);
  const handoff = handoffDoc.split(/\n\s*\n/).find((part) => part.includes('`gates-<worker slug>.json`'));
  assert.ok(handoff.includes('04-protocol.md#the-gate-record'));
  assert.ok(handoff.includes('04-protocol.md#the-handover-record'));
  assert.ok(
    protocol.split('### The result hand-off')[1].split('### The gate record')[0].includes('](#the-gate-record)'),
  );
  const kind = schema.$defs.record.properties.kind;
  assert.deepEqual(kind.oneOf.map((branch) => branch.const).sort(), ['gate', 'verification']);
  assert.ok(!schema.$defs.record.required.includes('kind'));
  const description = kind.description;
  for (const field of ['gates N, green M', '`tree`', '`dirty`', '`command`', '`verification`']) {
    assert.ok(description.includes(field) && GATE_LINE_COUNTS.includes(field), field);
  }
  for (const summary of [GATE_LINE_VERIFICATION, description]) assert.ok(summary.includes('verification K, green L'));
});

// The size bound is the whole answer to "small enough to read", and nothing else in the
// package bounds an artifact — so it has to hold here or it holds nowhere.
test(`the tail is bounded at ${GATE_TAIL_MAX} characters, and the document at 16 entries`, () => {
  assertRecord(doc(record({ tail: 'x'.repeat(GATE_TAIL_MAX) })), true);
  assertRecord(doc(record({ tail: 'x'.repeat(GATE_TAIL_MAX + 1) })), false);
  assertRecord({ schemaVersion: 1, records: Array.from({ length: 16 }, () => record()) }, true);
  assertRecord({ schemaVersion: 1, records: Array.from({ length: 17 }, () => record()) }, false);
});

test('the schema publishes the documented limit and the attachment stem is stable', () => {
  assert.ok(
    schema.$defs.record.properties.tail.maxLength === GATE_TAIL_MAX &&
      schema.properties.records.maxItems === 16 &&
      GATE_RECORD_STEM === 'gates',
    `${schema.$defs.record.properties.tail.maxLength} vs ${GATE_TAIL_MAX}`,
  );
});

// The trap this file exists to keep shut: `schemas/bus/` is where the four engine models
// live, and a fifth file there invites the reading that the engine validates it too.
test('the engine does not know this model — an artifact payload stays opaque bytes', () => {
  assert.ok(
    validate('gate-record', doc(record())).ok === false &&
      /unknown model/.test(validate('gate-record', doc(record())).note ?? ''),
    JSON.stringify(validate('gate-record', doc(record()))),
  );
});

test('the body bound is a number the package states once', () => {
  assert.ok(Number.isInteger(RESULT_BODY_MAX) && RESULT_BODY_MAX === 2400, String(RESULT_BODY_MAX));
});

// --- the reader `send` refuses by, against the reference it must not drift from --------
//
// `ajv` is a devDependency and the package ships with none, so the check that refuses a
// record at send reads the schema FILE itself. Two verdicts over one fixture set: the
// reference above and the shipped reader, and they have to agree on every document.

test('the reader implements every keyword this schema uses', () => {
  assert.equal(unsupportedKeywords(schema).length, 0, unsupportedKeywords(schema).join('; '));
});

// A word the reader knows is not a word it reads WHEREVER it stands: `$ref` and `oneOf`
// answer the whole node and drop its siblings, and `items` is read as one schema.
const refuses_ = (s) => {
  try {
    schemaErrors(s, {});
    return false;
  } catch {
    return true;
  }
};
test('a shape the reader reads only bare is refused, not answered half-way', () => {
  assert.ok(
    refuses_({ $defs: { a: { type: 'string' } }, $ref: '#/$defs/a', minLength: 3 }) &&
      refuses_({ oneOf: [{ type: 'string' }], maxLength: 4 }) &&
      refuses_({ type: 'array', items: [{ type: 'string' }, { type: 'number' }] }) &&
      refuses_({ type: 'object', properties: { a: { type: 'array', items: [{ type: 'string' }] } } }) &&
      refuses_({ type: ['string', 'null'] }) &&
      refuses_({ type: 'object', properties: { a: { type: ['string', 'null'] } } }) &&
      !refuses_({ $defs: { a: { type: 'string' } }, description: 'bare', $ref: '#/$defs/a' }) &&
      !refuses_({ description: 'bare', oneOf: [{ type: 'string' }, { type: 'number' }] }),
    'a node the reader reads only bare was answered anyway',
  );
});

// `propertyNames` is a schema, not a `pattern` field: a bound or a `$ref` beside the
// pattern was read as no constraint, and a key the schema refuses went through.
const boundedNames = {
  type: 'object',
  propertyNames: { type: 'string', pattern: '^[a-z-]+$', maxLength: 6 },
  additionalProperties: { type: 'integer' },
};
const refNames = {
  $defs: { name: { type: 'string', pattern: '^[a-z]+$' } },
  type: 'object',
  propertyNames: { $ref: '#/$defs/name' },
  additionalProperties: { type: 'integer' },
};
const agreed = (s, v) => ajv.compile(s)(v) === (schemaErrors(s, v).length === 0);
test('the whole of `propertyNames` judges a field name, not its pattern alone', () => {
  assert.ok(
    schemaErrors(boundedNames, { gates: 4 }).length === 0 &&
      schemaErrors(boundedNames, { 'a-very-long-name': 4 }).length > 0 &&
      schemaErrors(boundedNames, { Gates: 4 }).length > 0 &&
      schemaErrors(refNames, { gates: 4 }).length === 0 &&
      schemaErrors(refNames, { 'gates-2': 4 }).length > 0 &&
      [{ gates: 4 }, { 'a-very-long-name': 4 }, { Gates: 4 }].every((v) => agreed(boundedNames, v)) &&
      [{ gates: 4 }, { 'gates-2': 4 }].every((v) => agreed(refNames, v)),
    'a field name the schema refuses was let through, or the reference disagreed',
  );
});

test('additional records agree with the reference reader', () => {
  const fixtures = [
    doc(record({ command: 'npm test', counts: { files: 64, tests: 1902 } }), record()),
    ...required.map((field) => {
      const one = record();
      delete one[field];
      return doc(one);
    }),
    doc(record({ exit: 256 })),
    doc(record({ exit: 1.5 })),
    doc(record({ counts: { files: -1 } })),
    doc(record({ command: '' })),
    doc(record({ command: 'x'.repeat(513) })),
    doc(record({ kind: 'gate' })),
    doc(record({ kind: 'verification' })),
    doc(record({ kind: 'card' })),
    { ...doc(record()), kind: 'verification' },
    { schemaVersion: 2, records: [record()] },
    { schemaVersion: 1, records: 'four green' },
    [record()],
    'gates 4, green 4',
  ];
  const verdicts = new Set();
  for (const fixture of fixtures) {
    const expected = accepts(fixture);
    verdicts.add(expected);
    assertRecord(fixture, expected);
  }
  assert.equal(verdicts.size, 2);
});
