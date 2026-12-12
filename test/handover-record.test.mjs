// The handover record (PB-213): the five pre-handover checks by ajv, the bounds against
// lib/handoff.js, and the shipped reader `send` refuses by: 04-protocol.md § the handover record.
import './home.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import assert from 'node:assert/strict';
import test from 'node:test';
import { HANDOVER_CHECKS, HANDOVER_RECORD_SCHEMA, HANDOVER_RECORD_STEM } from '../lib/handoff.js';
import { schemaErrors, unsupportedKeywords } from '../lib/schema.js';
import { validate } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const schema = JSON.parse(readFileSync(path.join(ROOT, HANDOVER_RECORD_SCHEMA), 'utf8'));

// `strict: false` for the reason the neighbouring gate-record file gives: the own
// vocabulary reads as suspicious to ajv in strict mode, and the subject is the verdict.
const ajv = new Ajv2020({ strict: false, allErrors: true });
const accepts = ajv.compile(schema);
function assertRecord(value, expected) {
  assert.equal(accepts(value), expected, JSON.stringify({ value, ajv: accepts.errors }));
  const errors = schemaErrors(schema, value);
  assert.equal(errors.length === 0, expected, JSON.stringify({ value, errors }));
}
const refuses = (value) => !accepts(value);

const BRANCH = '93c140dc3c583bb74ec5c1ad8b7f26e6187c45c9';
const BASE = '1966aceb629304e23519ca4eef1d7ef98e65b6de';

const probe = (over = {}) => ({
  tree: BRANCH,
  mutated: 'lib/handoff.js:14',
  mutatedRunExit: 1,
  applied: true,
  // 26 − 25 − 1 = 0: one name in `reddened`. A copied fixture is what `send` accepts.
  verdicts: { baseTotal: 26, passed: 25, unaccounted: 0 },
  reddened: ['PB-201: the bound the schema publishes is the bound lib/handoff.js hands the preambles'],
  coverage: {
    establishes: 'Link consistency of the mutated check.',
    doesNotEstablish: 'Recipe semantics of the accompanying edit.',
  },
  ...over,
});

const checks = (over = {}) => ({
  verdictNames: { removed: [] },
  mutationProbe: probe(),
  treeState: { beforeProbe: '', afterRestore: '' },
  environmentalRed: { claims: [] },
  gatesNotRun: { gates: [] },
  ...over,
});

const doc = (over = {}) => ({
  schemaVersion: 1,
  tree: BRANCH,
  base: BASE,
  at: '2026-09-16T14:41:07.000Z',
  by: 'worker:t5pb',
  checks: checks(),
  ...over,
});

const notRun = { notRun: 'this repository has no runner that prints verdict names' };

test('the record the preambles ask for is a document this schema accepts', () => {
  assertRecord(doc(), true);
});

const withChecks = (over) => doc({ checks: checks(over) });
const probeRecord = (changes) => withProbeCheck(probe(changes));
const withProbeCheck = (mutationProbe) => doc({ checks: checks({ mutationProbe }) });
for (const [name, entry, valid] of [
  ['one performed probe', probe(), true],
  ['a one-entry list', [probe()], true],
  ['two performed probes', [probe(), probe({ mutated: 'lib/review.js:21' })], true],
  ['a whole-check notRun', notRun, true],
  ['an empty list', [], false],
  ['a notRun mixed into a list', [probe(), notRun], false],
  ['a nested list', [probe(), [probe()]], false],
]) {
  test(`handover probe shape: ${name} is ${valid ? 'accepted' : 'refused'} by both readers`, () => {
    const record = withProbeCheck(entry);
    const fault = schemaErrors(schema, record);
    assert.ok(
      accepts(record) === valid && (fault.length === 0) === valid,
      JSON.stringify({ ajv: accepts.errors, runtime: fault }),
    );
  });
}

// The rule PB-201 wrote for a gate that was not run, held here per check: the record has
// no silent gap, and the only way past a check is the branch that says so out loud.
const missing = HANDOVER_CHECKS.filter((name) => {
  const one = checks();
  delete one[name];
  return refuses(doc({ checks: one }));
});
test('all five checks are required — a check left out is not a check passed', () => {
  assert.ok(
    missing.length === HANDOVER_CHECKS.length && HANDOVER_CHECKS.length === 5,
    `not required: ${HANDOVER_CHECKS.filter((n) => !missing.includes(n)).join(', ')}`,
  );
});

// The negative control the card names: a form with no honest way to say "impossible here"
// is a form that rewards invented numbers — the very defect the gate record was written against.
const declarable = HANDOVER_CHECKS.filter((name) => accepts(withChecks({ [name]: notRun })));
test('a check honestly declared impossible with a reason passes, on every one of the five', () => {
  assert.equal(
    declarable.length,
    HANDOVER_CHECKS.length,
    `refused a declared check: ${HANDOVER_CHECKS.filter((n) => !declarable.includes(n)).join(', ')}`,
  );
});

test('the declaration carries a reason — `notRun` alone, or empty, is not a declaration', () => {
  assertRecord(withProbeCheck({ notRun: '' }), false);
  assertRecord(withProbeCheck({ notRun: true }), false);
  assertRecord(withProbeCheck({ notRun: 'no' }), false);
  assertRecord(withProbeCheck({ notRun: 'ran out of time', tree: BRANCH }), false);
});

test('a removed verdict name carries why it went — an empty list is the explicit `none`', () => {
  assertRecord(withChecks({ verdictNames: { removed: [] } }), true);
  assertRecord(
    withChecks({
      verdictNames: {
        removed: [{ name: 'a stale case', reason: 'the contract it asserted was removed by this change' }],
      },
    }),
    true,
  );
  assertRecord(withChecks({ verdictNames: { removed: ['a stale case'] } }), false);
  assertRecord(withChecks({ verdictNames: { removed: [{ name: 'a stale case' }] } }), false);
  assertRecord(withChecks({ verdictNames: {} }), false);
  assertRecord(withChecks({ verdictNames: { removed: [], added: ['a new case'] } }), false);
});

// "26/26 → 0/1" beside a base of 26 reads as catastrophe and means interruption. The
// subtraction is the author's and the remainder is stated, because JSON Schema cannot do it.
test('a probe that stopped before the base total is refused — the remainder is stated, not inferred', () => {
  assertRecord(probeRecord(), true);
  assertRecord(probeRecord({ verdicts: { baseTotal: 26, passed: 0, unaccounted: 25 } }), false);
  assertRecord(probeRecord({ verdicts: { baseTotal: 26, passed: 24 } }), false);
  assertRecord(probeRecord({ verdicts: { baseTotal: 0, passed: 0, unaccounted: 0 } }), false);
});

test('a mutation that never applied is not a probe, and neither is one that reddened nothing', () => {
  assertRecord(probeRecord({ applied: false }), false);
  assertRecord(probeRecord({ applied: 'yes' }), false);
  assertRecord(probeRecord({ reddened: [] }), false);
  assertRecord(probeRecord({ reddened: 'the bound check' }), false);
});

// PB-234: `expected` is the intent, `reddened` the outcome. The SHAPE is the schema's; the
// comparison of the two is `recordRefusal`'s, and the send door asserts it in the adapter file.
const TARGET = 'PB-201: the bound the schema publishes is the bound lib/handoff.js hands the preambles';

test('the probe may name what it was made to redden, as one name or as several', () => {
  assertRecord(probeRecord({ expected: [TARGET] }), true);
  assertRecord(probeRecord({ expected: [TARGET, 'a second verdict'] }), true);
  assertRecord(probeRecord({ expected: [] }), false);
  assertRecord(probeRecord({ expected: TARGET }), false);
  assertRecord(probeRecord({ expected: [{ name: TARGET }] }), false);
});

// The consumer holds records written by the previous version and is mid-run. A field that
// refused them would break the mechanism reading them, so absence is the old record, not a gap.
test('a record written before the field keeps passing — the field is optional, not a migration', () => {
  assert.ok(
    accepts(doc()) && doc().checks.mutationProbe.expected === undefined,
    'a record of the previous version was refused by a field it could not have carried',
  );
});

// The restored run: `passed` equals `baseTotal`, `reddened` is non-empty, `unaccounted` is 0.
// Schema-valid on purpose — the subtraction is `recordRefusal`'s, asserted at send.
test('the schema still accepts counts that do not subtract to the stated remainder', () => {
  assertRecord(probeRecord({ verdicts: { baseTotal: 26, passed: 26, unaccounted: 0 } }), true);
});

// The two shas may differ only when the record says why. The SHAPE of `treeLag` is
// the schema's; whether the shas agree is `recordRefusal`'s, asserted at send in the adapter file.
const EARLIER = 'c'.repeat(40);
const LAG = 'the commits since the probe did not touch the mutated file or the reddened tests';

test('the probe may say why its sha is not the tree being handed over', () => {
  assertRecord(probeRecord({ tree: EARLIER, treeLag: LAG }), true);
  assertRecord(probeRecord({ treeLag: LAG }), true);
  assertRecord(probeRecord({ tree: EARLIER }), true);
  assertRecord(probeRecord({ treeLag: 'short' }), false);
  assertRecord(probeRecord({ treeLag: '' }), false);
  assertRecord(probeRecord({ treeLag: true }), false);
});

const NARROW = {
  establishes: 'Link consistency of the mutated check.',
  doesNotEstablish: 'Recipe semantics of the accompanying edit.',
};
const withoutCoverage = () => {
  const one = probe();
  delete one.coverage;
  return one;
};

test('a performed probe carries what it establishes and what it does not', () => {
  assertRecord(probeRecord({ coverage: NARROW }), true);
  assertRecord(withProbeCheck(withoutCoverage()), false);
  assertRecord(probeRecord({ coverage: { establishes: NARROW.establishes } }), false);
  assertRecord(probeRecord({ coverage: { establishes: NARROW.establishes, doesNotEstablish: 'short' } }), false);
  assertRecord(probeRecord({ scope: 'Covers link consistency, not recipe semantics' }), false);
  assertRecord(
    withProbeCheck({ notRun: 'this repository has no runner that prints verdict names', coverage: NARROW }),
    false,
  );
  assertRecord(probeRecord({ reddened: [], coverage: NARROW }), false);
  assertRecord(withProbeCheck({ notRun: 'this repository has no runner that prints verdict names' }), true);
  assertRecord(
    probeRecord({ coverage: { establishes: NARROW.establishes, doesNotEstablish: NARROW.establishes } }),
    true,
  );
});

test('the probe names a sha and a `file:line`, not a description of either', () => {
  assertRecord(probeRecord({ tree: 'HEAD' }), false);
  assertRecord(probeRecord({ tree: '1966ace' }), false);
  assertRecord(probeRecord({ mutated: 'the bound constant' }), false);
  assertRecord(probeRecord({ mutated: 'lib/handoff.js' }), false);
  assertRecord(probeRecord({ mutatedRunExit: '1' }), false);
});

// Two exit codes meet here and only one belongs in the record. `npm run probe` leaves 0 on
// its single passing outcome; the run made WITH the mutation is the one the numbers describe.
test("the exit recorded is the mutated run's, and a mutated run that exited 0 saw nothing", () => {
  assertRecord(probeRecord({ mutatedRunExit: 0 }), false);
  assertRecord(probeRecord({ exit: 1 }), false);
  assertRecord(probeRecord({ mutatedRunExit: 255 }), true);
  assertRecord(probeRecord({ mutatedRunExit: 256 }), false);
});

test('the tree is empty at both ends of the probe, and anything else is refused', () => {
  assertRecord(withChecks({ treeState: { beforeProbe: '', afterRestore: '' } }), true);
  assertRecord(withChecks({ treeState: { beforeProbe: ' M lib/handoff.js', afterRestore: '' } }), false);
  assertRecord(withChecks({ treeState: { beforeProbe: '', afterRestore: ' M lib/handoff.js' } }), false);
  assertRecord(withChecks({ treeState: { beforeProbe: '' } }), false);
});

const claim = (over = {}) => ({
  name: 'PB-9: the holder answers a wake inside the budget',
  assertion: 'AssertionError [ERR_ASSERTION]: no thread id after 133 s',
  onBase: { command: 'node --test test/promptobus-codex-hold.test.mjs', exit: 1, red: true },
  failures: { branchOnly: [], baseOnly: [] },
  ...over,
});

test('a red called environmental comes with the base run and the symmetric difference', () => {
  assertRecord(withChecks({ environmentalRed: { claims: [] } }), true);
  assertRecord(withChecks({ environmentalRed: { claims: [claim()] } }), true);
  assertRecord(withChecks({ environmentalRed: { claims: [claim({ onBase: undefined })] } }), false);
  assertRecord(withChecks({ environmentalRed: { claims: [claim({ failures: undefined })] } }), false);
  assertRecord(withChecks({ environmentalRed: { claims: [claim({ failures: { branchOnly: [] } })] } }), false);
  assertRecord(withChecks({ environmentalRed: { claims: ['flaky on CI'] } }), false);
});

test("red on the branch and green on base is the author's own change, not an environment", () => {
  assertRecord(
    withChecks({ environmentalRed: { claims: [claim({ onBase: { command: 'npm test', exit: 0, red: false } })] } }),
    false,
  );
  assertRecord(
    withChecks({ environmentalRed: { claims: [claim({ onBase: { command: 'npm test', exit: 0 } })] } }),
    false,
  );
});

test('a gate that was not run carries its reason — the machine half of "not run, because …"', () => {
  assertRecord(withChecks({ gatesNotRun: { gates: [] } }), true);
  assertRecord(
    withChecks({
      gatesNotRun: { gates: [{ command: 'npm run pins', because: 'the registry is unreachable from this sandbox' }] },
    }),
    true,
  );
  assertRecord(withChecks({ gatesNotRun: { gates: [{ command: 'npm run pins' }] } }), false);
  assertRecord(withChecks({ gatesNotRun: { gates: ['npm run pins'] } }), false);
  assertRecord(withChecks({ gatesNotRun: {} }), false);
});

test('the record binds to one tree and one base, both at full length', () => {
  assertRecord(doc({ tree: undefined }), false);
  assertRecord(doc({ base: undefined }), false);
  assertRecord(doc({ tree: '1966ace' }), false);
  assertRecord(doc({ base: 'main' }), false);
  assertRecord(doc({ tree: 'a'.repeat(64) }), true);
});

test('the address is an address, in bus spelling and not as a participant id', () => {
  assertRecord(doc({ by: 'approver:t5pb' }), true);
  assertRecord(doc({ by: 'worker-t5pb' }), false);
  assertRecord(doc({ by: undefined }), false);
  assertRecord(doc({ at: '2026-09-16T14:41:07Z' }), false);
});

test('an unfamiliar field is refused rather than carried — the record has no free-text seam', () => {
  assertRecord(doc({ note: 'trust me' }), false);
  assertRecord(doc({ checks: { ...checks(), note: 'trust me' } }), false);
  assertRecord(doc({ schemaVersion: 2 }), false);
  assertRecord(doc({ schemaVersion: undefined }), false);
});

test('the five names the schema requires are the five lib/handoff.js hands the preambles', () => {
  assert.ok(
    Object.keys(schema.properties.checks.properties).join() === HANDOVER_CHECKS.join() &&
      schema.properties.checks.required.join() === HANDOVER_CHECKS.join() &&
      HANDOVER_RECORD_STEM === 'handover',
    `${Object.keys(schema.properties.checks.properties).join()} vs ${HANDOVER_CHECKS.join()}`,
  );
});

// The trap the gate-record file keeps shut, kept shut for the second record too: `schemas/bus/`
// is where the engine models live, and a file there invites the reading that the engine checks it.
test('the engine does not know this model either — an artifact payload stays opaque bytes', () => {
  assert.ok(
    validate('handover-record', doc()).ok === false &&
      /unknown model/.test(validate('handover-record', doc()).note ?? ''),
    JSON.stringify(validate('handover-record', doc())),
  );
});

// --- the reader `send` refuses by, against the reference it must not drift from --------
//
// The same pairing the gate-record file makes: `ajv` is a devDependency and the package
// ships with none, so the check that runs at send reads the schema FILE. One fixture set,
// two verdicts, and a disagreement means the shipped reader refuses the wrong documents.

test('the reader implements every keyword this schema uses', () => {
  assert.equal(unsupportedKeywords(schema).length, 0, unsupportedKeywords(schema).join(', '));
});

test('additional records agree with the reference reader', () => {
  const fixtures = [
    ...HANDOVER_CHECKS.map((name) => {
      const one = checks();
      delete one[name];
      return doc({ checks: one });
    }),
    ...HANDOVER_CHECKS.map((name) => withChecks({ [name]: notRun })),
    probeRecord({ expected: ['a verdict that never reddened'] }),
    probeRecord({ scope: 'Covers link consistency, not recipe semantics' }),
    probeRecord({ coverage: { establishes: NARROW.establishes, doesNotEstablish: NARROW.establishes } }),
    withChecks({
      verdictNames: { removed: [{ name: 'a stale case', reason: 'the contract it asserted was removed' }] },
    }),
    withChecks({ environmentalRed: { claims: [claim({ onBase: { command: 'npm test', exit: 0, red: false } })] } }),
    withChecks({ gatesNotRun: { gates: [{ command: 'npm run pins', because: 'the registry is unreachable' }] } }),
    'handover done',
  ];
  const verdicts = new Set();
  for (const fixture of fixtures) {
    const expected = accepts(fixture);
    verdicts.add(expected);
    assertRecord(fixture, expected);
  }
  assert.equal(verdicts.size, 2);
});
