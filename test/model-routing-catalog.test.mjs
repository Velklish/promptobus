// The catalog, the overlay merge, and `validate` — PB-13. Run: npm test
//
// Three subjects, and they need different kinds of check:
//
// 1. **The shipped catalog is a document.** It validates against its own
//    schema, every harness it names is one this CLI drives, every effort it
//    names is in that driver's own dictionary, and the canonical-priority
//    convention the guide documents actually holds in the file. A catalog that
//    drifts from the drivers is unroutable, and nothing else would say so.
// 2. **The merge is a pure function of the layer ORDER.** Each field is
//    overridden by the layer above it, and swapping two layers changes the
//    result — that second property is what the mutation probe on this file
//    breaks.
// 3. **`validate` refuses.** Production reads no JSON Schema (ajv is a
//    devDependency), so the grammar in `lib/model-routing/validate.js` is
//    hand-written from the same schemas. Two descriptions of one contract
//    drift, so the parity check below runs both over one corpus of documents:
//    edit one, edit the other.
// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import { GateError } from '../dist/index.js';
import * as cacheRouting from '../lib/model-routing/cache.js';
import {
  CATALOG_FILE,
  DEFAULT_POLICY,
  DEFAULTS,
  STALE_RATING_DAYS,
  loadCatalog,
  mergeRouting,
  readLayers,
  rulesFor,
  rulesForRole,
  rulesLabel,
} from '../lib/model-routing/catalog.js';
import * as catalogRouting from '../lib/model-routing/catalog.js';
import {
  checkCatalogShape,
  checkOverlayShape,
  effortLevelsOf,
  knownHarnesses,
  validate,
  validateLayers,
} from '../lib/model-routing/validate.js';
import * as validateRouting from '../lib/model-routing/validate.js';
import { MODEL_ALIASES, MODEL_IDS, MODEL_SCOPE_IDS } from '../lib/driver-claude.js';
import { liveTuples, routingContext } from '../lib/models.js';
import * as resolverRouting from '../lib/model-routing/resolver.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SCHEMAS = path.join(ROOT, 'schemas', 'model-routing');
const CURSOR_LISTING = path.join(here, 'fixtures', 'model-catalog', 'cursor-models.txt');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const CATALOG = readJson(CATALOG_FILE);

// `strict: false` for the same reason the contract file gives: the schemas'
// own vocabulary is suspicious to ajv in strict mode, and the subject is the
// verdict.
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const name of readdirSync(SCHEMAS).filter((n) => n.endsWith('.schema.json'))) {
  ajv.addSchema(readJson(path.join(SCHEMAS, name)));
}
const ajvCatalog = ajv.getSchema('urn:promptobus:model-routing:catalog');
const ajvOverlay = ajv.getSchema('urn:promptobus:model-routing:overlay');

const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * Host stand-in: routing needs exactly one method of it, and naming paths is all
 * it does.
 *
 * The LAST layer is marked writable unless a caller marked one itself, because
 * that is what a lawful declaration looks like since ADR-005 — exactly one
 * writable layer whenever any is declared, and a host should mark the
 * highest-precedence one. A stand-in that declared none would make every test
 * here a test of the refusal.
 */
function hostWith(overlays, cacheFile = '/nowhere/cache.json') {
  const marked = overlays.some((o) => o.writable === true)
    ? overlays
    : overlays.map((o, i) => (i === overlays.length - 1 ? { ...o, writable: true } : o));
  overlays = marked;
  return {
    kind: 'promptobus-host',
    commandName: 'promptobus',
    routingPaths: () => ({ cacheFile, overlays }),
  };
}

function routedHost(overlays) {
  return {
    kind: 'promptobus-host',
    commandName: 'promptobus',
    workspaceRoot: () => ROOT,
    routingPaths: () => ({ cacheFile: '/nowhere/cache.json', overlays }),
    declaredTools: () => ['claude'],
  };
}

const overlayLayer = (id, data) => ({ id, path: `/layers/${id}.json`, present: true, data });
const absentLayer = (id) => ({ id, path: `/layers/${id}.json`, present: false, data: null });
const canonicalLayer = (doc = CATALOG) => ({ id: 'catalog', path: CATALOG_FILE, present: true, data: doc });

// --- the shipped catalog is a document ---------------------------------------

test('the shipped catalog validates against its own schema', () => {
  assert.equal(ajvCatalog(CATALOG), true, ajv.errorsText(ajvCatalog.errors));
  assert.ok(CATALOG.tuples.length >= 1);
});

test('the Codex GPT-5.6 and GPT-5.5 families rate every listed effort', () => {
  const ladders = {
    'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.5': ['low', 'medium', 'high', 'xhigh'],
  };
  for (const [model, expected] of Object.entries(ladders)) {
    const actual = CATALOG.tuples.filter((t) => t.harness === 'codex' && t.model === model).map((t) => t.effort);
    assert.deepEqual(actual.sort(), [...expected].sort(), model);
  }
});

test('ROADMAP catalog figures match shipped routing defaults', () => {
  const roadmap = readFileSync(path.join(ROOT, 'docs', 'ROADMAP.md'), 'utf8');
  const tupleCount = roadmap.match(/`models\/catalog\.json`[^\n.;]*?\b(\d+) rated tuples\b/);
  assert.ok(tupleCount, 'docs/ROADMAP.md rated tuple count statement not found');
  assert.equal(
    Number(tupleCount[1]),
    CATALOG.tuples.length,
    'docs/ROADMAP.md rated tuple count must match models/catalog.json',
  );

  const floors = roadmap.match(/`qualityFloor: \{ worker: (\d+), reviewer: (\d+), approver: (\d+) \}`/);
  assert.ok(floors, 'docs/ROADMAP.md qualityFloor statement not found');
  assert.deepEqual(
    { worker: Number(floors[1]), reviewer: Number(floors[2]), approver: Number(floors[3]) },
    DEFAULT_POLICY.qualityFloor,
    'docs/ROADMAP.md quality floors must match DEFAULT_POLICY',
  );
});

for (const [name, successorId, predecessorId] of [
  ['Fable 5.1', 'claude-fable-51-xhigh', 'claude-fable-xhigh'],
  ['Opus 5.5', 'claude-opus-55-xhigh', 'claude-opus-xhigh'],
  ['GPT-6 Sol', 'codex-gpt6-sol-max', 'codex-sol-max'],
  ['GPT-6 Luna', 'codex-gpt6-luna-max', 'codex-luna-max'],
  ['Grok 4.7', 'cursor-grok-47-high', 'cursor-grok-high'],
]) {
  test(`${name} keeps its predecessor quality band as a hypothesis`, () => {
    const successor = CATALOG.tuples.find((tuple) => tuple.id === successorId);
    const predecessor = CATALOG.tuples.find((tuple) => tuple.id === predecessorId);
    assert.equal(successor.ratings.quality, predecessor.ratings.quality);
    assert.ok(successor.evidence.hypothesis.includes('quality'));
  });
}

test('the entitled Haiku inventory is rated while refused Mythos stays out', () => {
  assert.ok(MODEL_IDS.includes('claude-haiku-4-5'));
  assert.equal(MODEL_IDS.includes('claude-mythos-5-1'), false);
  assert.ok(MODEL_ALIASES.includes('haiku'));
  assert.deepEqual(MODEL_SCOPE_IDS.haiku, ['claude-haiku-4-5']);
  const haiku = CATALOG.tuples.find(
    (tuple) => tuple.harness === 'claude' && tuple.model === 'claude-haiku-4-5' && tuple.effort === 'xhigh',
  );
  assert.ok(haiku, 'the startable Haiku model has no xhigh catalog row');
  assert.deepEqual(haiku.ratings, { quality: 4, speed: 2, quotaCost: 1 });
  assert.deepEqual(haiku.roles, ['worker']);
});

test('every shipped tuple names a harness this CLI drives and an effort that driver knows', () => {
  // The catalog is data and the effort dictionaries are code. Nothing else
  // connects them, so a driver that renames a level, or a catalog written
  // against a harness the registry does not hold, is unroutable in silence.
  for (const tuple of CATALOG.tuples) {
    assert.ok(
      knownHarnesses().includes(tuple.harness),
      `${tuple.id}: harness ${tuple.harness} is not in the driver registry`,
    );
    if (tuple.effort === null) continue;
    assert.ok(
      effortLevelsOf(tuple.harness).includes(tuple.effort),
      `${tuple.id}: effort ${tuple.effort} is not in the ${tuple.harness} EFFORT_LEVELS`,
    );
  }
});

test('Cursor tuples carry the level inside the model id and no separate effort', () => {
  // lib/driver-cursor.js appends `-<level>` to `--model` when it is given an
  // effort. A Cursor tuple whose model id already holds the level and ALSO
  // named an effort would lift `claude-opus-5-thinking-max-max`.
  for (const tuple of CATALOG.tuples.filter((t) => t.harness === 'cursor')) {
    assert.equal(tuple.effort, null, `${tuple.id}: a Cursor tuple must not name a separate effort`);
  }
});

test('every Cursor model id appears verbatim in the listing the binary printed', () => {
  // Nothing validates a Cursor model id before liftoff: lib/driver-cursor.js
  // records that a bad id is refused in about two seconds with empty stdout,
  // without opening a chat. So a mistyped or re-pointed id is a routed spawn
  // that fails silently and reads as a harness fault. This is where it goes
  // red instead. The listing and how to recapture it are the README beside it.
  //
  // The id, not the display name: `claude-opus-5-thinking-high` is displayed as
  // "Claude Opus 5 1M Thinking" with no level word, while `gpt-5.6-sol-high` is
  // displayed as "GPT-5.6 Sol 1M High". A row copied from a display name would
  // be wrong in the first case and right in the second.
  const ids = new Set(
    readFileSync(CURSOR_LISTING, 'utf8')
      .split('\n')
      .map((line) => line.split(' - ')[0].trim())
      .filter(Boolean),
  );
  assert.ok(ids.size > 100, `the captured listing has only ${ids.size} ids — it did not parse`);

  const cursorTuples = CATALOG.tuples.filter((t) => t.harness === 'cursor');
  assert.ok(cursorTuples.length, 'no Cursor tuple to check');
  for (const tuple of cursorTuples) {
    assert.ok(
      ids.has(tuple.model),
      `${tuple.id}: model "${tuple.model}" is not an id in ${path.relative(ROOT, CURSOR_LISTING)}`,
    );
  }
});

test('every Claude model id is one the driver reports, and no Claude row names an alias', () => {
  // The Claude sibling of the Cursor check above, and it needs a different source
  // because the harness has none: `claude` publishes no model listing at all — no
  // `models` subcommand, no `--list-models` (measured 2026-09-05 on 2.1.251) — so
  // what a row is checked against is the set the DRIVER accepts and reports as its
  // inventory. That set is the one the adapter hands the preflight, so a row and an
  // inventory that drifted apart would exclude every Claude tuple as
  // `model-not-in-inventory` and send the person to the catalog for it.
  //
  // The second half is PB-13.1 itself. `claude --model` takes an alias ('fable',
  // 'opus', 'sonnet') as readily as a full name, and a row keyed on one is a rating
  // of whatever the vendor points that alias at today: when it moves, the row keeps
  // its ratings, its `assessedAt` and its evidence and starts describing a model
  // nobody assessed, with nothing going red — the staleness warning fires on the
  // calendar, not on a re-point. This is where a row that goes back to an alias
  // reddens instead.
  const accepted = new Set(MODEL_IDS);
  const claudeTuples = CATALOG.tuples.filter((t) => t.harness === 'claude');
  assert.ok(claudeTuples.length, 'no Claude tuple to check');
  for (const tuple of claudeTuples) {
    assert.ok(
      !MODEL_ALIASES.includes(tuple.model),
      `${tuple.id}: model "${tuple.model}" is an alias, and an alias re-points under the rating`,
    );
    assert.ok(
      accepted.has(tuple.model),
      `${tuple.id}: model "${tuple.model}" is not one of MODEL_IDS in lib/driver-claude.js (${[...accepted].join(', ')})`,
    );
  }
});

test('every rating of every shipped row has a source, an interpolation, or a stated hypothesis', () => {
  // PB-37 / ADR-005 § Absolute bands. The v1 catalog was
  // rated from the models' own descriptions, and nothing could tell a number
  // with a published figure behind it from a number somebody liked. This is what
  // tells them apart, and it is checked per RATING rather than per row: one row
  // can have a published list price behind `quotaCost` and nothing at all behind
  // `speed`, and the honest catalog says which is which.
  const RATINGS = ['quality', 'speed', 'quotaCost'];
  for (const tuple of CATALOG.tuples) {
    assert.equal(
      typeof tuple.evidence,
      'object',
      `${tuple.id}: PB-29 rows carry the cited form of evidence, not the v1 string`,
    );
    if (tuple.evidence.interpolatedFrom) {
      assert.ok(
        CATALOG.tuples.some((t) => t.id === tuple.evidence.interpolatedFrom),
        `${tuple.id}: interpolated from "${tuple.evidence.interpolatedFrom}", which is not a tuple`,
      );
      continue;
    }
    const cited = new Set((tuple.evidence.sources ?? []).map((c) => c.rating));
    const supposed = new Set(tuple.evidence.hypothesis ?? []);
    for (const rating of RATINGS) {
      assert.ok(
        cited.has(rating) || supposed.has(rating),
        `${tuple.id}: "${rating}" is rated ${tuple.ratings[rating]} with neither a source nor a stated hypothesis`,
      );
      assert.ok(
        !(cited.has(rating) && supposed.has(rating)),
        `${tuple.id}: "${rating}" is both cited and called a hypothesis`,
      );
    }
    for (const citation of tuple.evidence.sources ?? []) {
      assert.match(citation.date, /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, `${tuple.id}: citation date`);
      assert.ok(citation.url.startsWith('https://'), `${tuple.id}: a citation names a page`);
      assert.equal(typeof citation.version, 'string', `${tuple.id}: a figure names its version`);
      assert.equal(typeof citation.agentHarness, 'string', `${tuple.id}: a figure names its agent harness`);
      assert.equal(Object.hasOwn(citation, 'fieldSize'), false, `${tuple.id}: absolute bands have no field`);
    }
  }
});

test('validate refuses a rated row whose rating has nothing behind it', () => {
  // The library half of the check above, and the one a consumer gets. Three
  // ways out and no fourth: cite it, interpolate it from a base row that cites
  // it, or say no figure is published.
  const base = clone(CATALOG);
  // A base row that no rung hangs off: the third way out below turns this row
  // into an interpolated one, and doing that to a row with dependents would
  // make THEM chains and report a different fault than the one under test.
  const row = base.tuples.find(
    (t) => !t.evidence.interpolatedFrom && !base.tuples.some((other) => other.evidence.interpolatedFrom === t.id),
  );
  assert.ok(row, 'the catalog has no standalone base row to drive this check with');
  row.evidence = { text: "rated from the model's own marketing copy" };
  const verdict = validateLayers({ canonical: canonicalLayer(base) });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.errors.length, 3, 'one error per unsupported rating');
  for (const error of verdict.errors) {
    assert.equal(error.code, 'catalog-invalid');
    assert.equal(error.at, `tuples.${row.id}.evidence`);
  }

  // ... and the three ways out all work.
  for (const evidence of [
    {
      text: 'cited',
      sources: ['quality', 'speed', 'quotaCost'].map((rating) => ({
        rating,
        basis: 'b',
        version: 'v',
        agentHarness: 'h',
        figure: 'f',
        url: 'https://example.invalid',
        date: '2026-09-06',
      })),
    },
    { text: 'no figure is published for this exact model', hypothesis: ['quality', 'speed', 'quotaCost'] },
    // A base row of its own, not merely another tuple: the exemption is one hop
    // to a row that carries figures, so pointing it at a rung would be a chain.
    {
      text: 'a rung of a ladder',
      interpolatedFrom: base.tuples.find((t) => t.id !== row.id && !t.evidence.interpolatedFrom).id,
    },
  ]) {
    const doc = clone(base);
    doc.tuples.find((t) => t.id === row.id).evidence = evidence;
    assert.deepEqual(
      validateLayers({ canonical: canonicalLayer(doc) }).errors,
      [],
      `this evidence should account for every rating: ${JSON.stringify(evidence).slice(0, 60)}`,
    );
  }
});

test('validate refuses an interpolated row whose base tuple is not in the catalog', () => {
  // `interpolatedFrom` is the one exemption from citing a figure, and it works
  // only because the base row carries the citations. A base row that is not
  // there turns the exemption into a hole.
  const base = clone(CATALOG);
  const row = base.tuples.find((t) => t.evidence.interpolatedFrom);
  row.evidence = { ...row.evidence, interpolatedFrom: 'no-such-tuple' };
  const verdict = validateLayers({ canonical: canonicalLayer(base) });
  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.errors.some((e) => e.at === `tuples.${row.id}.evidence.interpolatedFrom`),
    'the missing base row should be named',
  );
});

test('an interpolated row is exactly what the ADR-005 arithmetic makes of its base row', () => {
  // quality one band per step (signed), speed unchanged, quotaCost one band
  // per step with the SAME sign, all clamped to 1…10. The owner cut the
  // quotaCost step from two bands to one on 2026-09-06 (ADR-005 decision 3a):
  // two bands preserved ADR-005's relative movement and drove long ladders into
  // the clamp, where `claude-opus-medium` shared band 1 with `gpt-5.4-mini`. Written as arithmetic in
  // the ADR precisely so that replacing it by
  // measurement is one change; this is what stops a hand-edited rung drifting
  // off the rule in the meantime.
  //
  // The step count is recovered from the LADDER rather than from the ratings,
  // because the clamp erases it wherever a base row already sits at an end of
  // the scale — and it is recovered from the ladder the FAMILY publishes, not
  // from the driver's full `EFFORT_LEVELS`. Those differ where it matters:
  // `kimi-k3` offers low, high and max with no medium, and Cursor's list has
  // `extra-high` sitting between `high` and `xhigh`, so a driver-list distance
  // would call `glm-5.2-high` → `-max` three steps where the person sees one.
  // A step is a rung somebody can actually select.
  const byId = new Map(CATALOG.tuples.map((t) => [t.id, t]));
  const clamp = (n) => Math.max(1, Math.min(10, n));

  // Cursor carries the level inside the model id, so the family's ladder is the
  // set of level suffixes its own rows use, put in the driver's canonical order.
  const cursorLevels = effortLevelsOf('cursor');
  const levelOf = (tuple) => {
    if (tuple.effort !== null) return tuple.effort;
    const tail = tuple.model.slice(tuple.model.lastIndexOf('-') + 1);
    return cursorLevels.includes(tail) ? tail : null;
  };
  const familyLadder = (base) => {
    const family = [base, ...CATALOG.tuples.filter((t) => t.evidence?.interpolatedFrom === base.id)];
    const levels = [...new Set(family.map(levelOf))];
    assert.ok(
      levels.every((l) => l !== null),
      `${base.id}: a rung of this family names no level`,
    );
    return levels.sort((a, b) => cursorLevels.indexOf(a) - cursorLevels.indexOf(b));
  };

  let checked = 0;
  for (const tuple of CATALOG.tuples) {
    const from = tuple.evidence?.interpolatedFrom;
    if (!from) continue;
    const origin = byId.get(from);
    assert.ok(origin, `${tuple.id}: base row ${from} is missing`);
    assert.ok(
      !origin.evidence?.interpolatedFrom,
      `${tuple.id}: its base row ${from} is itself interpolated — the exemption is one hop`,
    );
    assert.equal(
      tuple.assessedAt,
      origin.assessedAt,
      `${tuple.id}: a ladder shares its base row's assessedAt so that it goes stale together`,
    );
    assert.equal(tuple.harness, origin.harness, `${tuple.id}: a ladder does not cross harnesses`);
    assert.equal(
      tuple.model.replace(/-[a-z-]+$/, ''),
      origin.model.replace(/-[a-z-]+$/, ''),
      `${tuple.id}: a ladder does not cross models`,
    );

    const ladder = tuple.harness === 'cursor' ? familyLadder(origin) : effortLevelsOf(tuple.harness);
    const here = ladder.indexOf(levelOf(tuple));
    const there = ladder.indexOf(levelOf(origin));
    assert.ok(
      here >= 0 && there >= 0,
      `${tuple.id}: "${levelOf(tuple)}" or "${levelOf(origin)}" is not on the ladder ${ladder.join(', ')}`,
    );
    const steps = here - there;
    assert.notEqual(steps, 0, `${tuple.id}: interpolated from a row at the same rung`);

    assert.deepEqual(
      tuple.ratings,
      {
        quality: clamp(origin.ratings.quality + steps),
        speed: origin.ratings.speed,
        quotaCost: clamp(origin.ratings.quotaCost + steps),
      },
      `${tuple.id}: ${steps} step(s) from ${from} ${JSON.stringify(origin.ratings)} on ladder ` +
        `[${ladder.join(', ')}] does not give ${JSON.stringify(tuple.ratings)}`,
    );
    checked += 1;
  }
  assert.ok(checked >= 25, `only ${checked} rungs were checked — the catalog has lost its ladders`);
});

test('validate refuses an interpolation chain, and a row with no evidence at all', () => {
  // Two holes the first cut of this check left. A base row that is itself
  // interpolated makes every rung of a chain exempt from citing anything, and a
  // chain can close into a ring; and `evidence` being optional in the schema
  // made "delete the field" the way past a rule about the field's contents.
  const chained = clone(CATALOG);
  const rung = chained.tuples.find((t) => t.evidence.interpolatedFrom);
  const base = chained.tuples.find((t) => t.id === rung.evidence.interpolatedFrom);
  base.evidence = { text: 'now a rung itself', interpolatedFrom: rung.id };
  const ring = validateLayers({ canonical: canonicalLayer(chained) });
  assert.equal(ring.ok, false);
  assert.ok(
    ring.errors.some((e) => e.at === `tuples.${rung.id}.evidence.interpolatedFrom` && e.message.includes('one hop')),
    'the chain should be named',
  );

  const bare = clone(CATALOG);
  const row = bare.tuples.find((t) => !t.evidence.interpolatedFrom);
  delete row.evidence;
  const verdict = validateLayers({ canonical: canonicalLayer(bare) });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.errors.length, 3, 'a row with no evidence has three unsupported ratings');
  for (const error of verdict.errors) assert.equal(error.at, `tuples.${row.id}.evidence`);
});

test('reviewer requires both the rung and its assessed base row at the ADR-005 floor', () => {
  // One-sided on purpose, and the asymmetry is the whole point. `roles` is a
  // HARD filter in the resolver, while the quality floor is a CHOICE rule that
  // an overlay can lower — so a biconditional here would quietly nail the two
  // together: with `reviewer` on exactly the quality-5 rows, an overlay that
  // sets `qualityFloor.reviewer` to 3 could never reach a single extra
  // candidate, because none of them is offered for the role at all. The floor
  // would be unlowerable in a file that says it is lowerable.
  //
  // So: nothing BELOW the floor may be offered — that keeps
  // `reviewer-floor-not-met` reachable and stops the catalog handing the
  // resolver a candidate the ADR forbids — and a row at or above it need not
  // be, which is the room a later pass has to take a role off a row for a
  // reason that is not its rating.
  for (const tuple of CATALOG.tuples) {
    if (tuple.roles.includes('reviewer')) {
      assert.ok(
        tuple.ratings.quality >= 9,
        `${tuple.id}: offered as a reviewer at quality ${tuple.ratings.quality}, below the floor of 9`,
      );
      const base = tuple.evidence.interpolatedFrom
        ? CATALOG.tuples.find((candidate) => candidate.id === tuple.evidence.interpolatedFrom)
        : tuple;
      assert.ok(base.ratings.quality >= 9, `${tuple.id}: upward interpolation from ${base.id} conferred reviewer`);
    }
    assert.ok(tuple.roles.includes('worker'), `${tuple.id}: every rated row is offered as a worker`);
  }

  // And the consequence a person has to know, pinned rather than left in prose:
  // Kimi K3 now reaches the measured floor, so all three harnesses participate.
  const reviewerHarnesses = new Set(CATALOG.tuples.filter((t) => t.roles.includes('reviewer')).map((t) => t.harness));
  assert.deepEqual(
    [...reviewerHarnesses].sort(),
    ['claude', 'codex', 'cursor'],
    'the reviewer harness set changed — say so in CHANGELOG and the guide, the diversity bonus depends on it',
  );
});

test('approver is offered only at its assessed floor, on 43 shipped tuples', () => {
  const offered = CATALOG.tuples.filter((tuple) => tuple.roles.includes('approver'));
  assert.equal(offered.length, 43);
  for (const tuple of offered) {
    assert.ok(
      tuple.ratings.quality >= 7,
      `${tuple.id}: offered as an approver at quality ${tuple.ratings.quality}, below the floor of 7`,
    );
    const base = tuple.evidence.interpolatedFrom
      ? CATALOG.tuples.find((candidate) => candidate.id === tuple.evidence.interpolatedFrom)
      : tuple;
    assert.ok(base.ratings.quality >= 7, `${tuple.id}: upward interpolation from ${base.id} conferred approver`);
  }

  const harnesses = new Set(offered.map((tuple) => tuple.harness));
  assert.deepEqual([...harnesses].sort(), ['claude', 'codex', 'cursor'], 'all three harnesses lift approvers');
});

test('the shipped catalog passes validate with no overlay present', () => {
  const verdict = validate({ host: hostWith([{ id: 'user', path: '/nowhere/user.json' }]) });
  assert.deepEqual(verdict.errors, []);
  assert.equal(verdict.ok, true);
  const priorityWarnings = verdict.warnings.filter((w) => w.code.startsWith('priority-'));
  assert.deepEqual(priorityWarnings, [], 'the shipped catalog breaks its own canonical-priority convention');
});

test('a model the harness exposes but the catalog does not rate produces no tuple', () => {
  // Measured 2026-09-06 (PB-29): `model/list` over `codex app-server` returns
  // the five visible models AND two hidden ones, `gpt-reserve` and
  // `codex-auto-review`, which ADR-005 keeps out of the catalog; `claude --help`
  // publishes the aliases fable, opus and sonnet; Haiku is the baked alias proven
  // in PB-34.1, and a row keyed on an alias is
  // a rating of whatever the vendor points it at today. An absent row is an
  // `unrated` runtime line (PB-14), never a tuple.
  //
  // gpt-5.5 left this list in PB-29: v1 could not rate it from a named source
  // and now it has one, so it is a tuple. The aliases never will be.
  const models = new Set(CATALOG.tuples.map((t) => t.model));
  for (const unrated of ['fable', 'opus', 'sonnet', 'gpt-reserve', 'codex-auto-review']) {
    assert.equal(models.has(unrated), false, `${unrated} has no maintainer rating and must not appear as a tuple`);
  }
  for (const rated of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.5', 'claude-fable-5']) {
    assert.equal(models.has(rated), true, `${rated} should be rated`);
  }
});

// --- the merge ---------------------------------------------------------------

test('every layer overrides the one below it, field by field', () => {
  const canonical = canonicalLayer();
  const first = overlayLayer('user', {
    schemaVersion: 2,
    weights: { balanced: { quality: 50, speed: 20, quotaCost: 15, remaining: 15 } },
    penalties: { unknownAvailability: 20 },
    bonuses: { reviewerDiversity: 9 },
    reviewerQualityFloor: 6,
    deny: { models: ['claude-opus-5'] },
    ratings: { 'codex-sol-high': { quality: 3 } },
    priority: { 'codex-sol-high': 999 },
    payg: { allow: true },
  });
  const second = overlayLayer('workspace', {
    schemaVersion: 2,
    penalties: { unknownAvailability: 30 },
    reviewerQualityFloor: 9,
    deny: { models: ['claude-sonnet-5'] },
    ratings: { 'codex-sol-high': { speed: 1 } },
  });

  const merged = mergeRouting({ canonical: canonical.data, overlays: [first, second] });

  // Taken from the higher layer.
  assert.equal(merged.policy.penalties.unknownAvailability, 30);
  assert.equal(merged.policy.qualityFloor.reviewer, 9, 'the alias still reaches the floor it names');
  assert.equal(merged.policy.qualityFloor.worker, 5, 'and leaves the worker floor at its default');
  // A deny list is the exception and ADR-005 is why: it ACCUMULATES. The higher
  // layer adds its ban to the lower one's rather than writing over it.
  assert.deepEqual(merged.policy.deny.models, ['claude-opus-5', 'claude-sonnet-5']);
  // Left alone by the higher layer, so the lower one still holds.
  assert.deepEqual(merged.policy.weights.balanced, { quality: 50, speed: 20, quotaCost: 15, remaining: 15 });
  assert.equal(merged.policy.bonuses.reviewerDiversity, 9);
  assert.equal(merged.policy.payg.allow, true);
  // Untouched by either: the default stands.
  assert.deepEqual(merged.policy.weights.quality, DEFAULT_POLICY.weights.quality);
  assert.equal(merged.policy.penalties.liveParticipantCap, DEFAULT_POLICY.penalties.liveParticipantCap);
  // Ratings merge per named rating; priority replaces.
  const tuple = merged.tuples.find((t) => t.id === 'codex-sol-high');
  assert.equal(tuple.ratings.quality, 3, 'the lower layer set quality and nobody overrode it');
  assert.equal(tuple.ratings.speed, 1, 'the higher layer set speed');
  assert.equal(
    tuple.ratings.quotaCost,
    CATALOG.tuples.find((t) => t.id === 'codex-sol-high').ratings.quotaCost,
    'a rating nobody named keeps its catalog value',
  );
  assert.equal(tuple.priority, 999);
  assert.deepEqual(merged.appliedOverlays, ['user', 'workspace']);
});

test('the layer order IS the precedence order — for the scalars it still governs', () => {
  // This is the check the mutation probe breaks: swap the two layers in the
  // call and the assertions below must go red. A merge that folded layers into
  // a set rather than a sequence would pass everything above and fail here.
  //
  // ADR-005 narrowed what the order governs, and deliberately: a deny list no
  // longer depends on it, because a ban written in any layer stands. What is
  // still ordered is every SCALAR — the highest layer that states one wins —
  // and that is the half this test now pins.
  const canonical = canonicalLayer();
  const low = overlayLayer('user', { schemaVersion: 2, reviewerQualityFloor: 2, deny: { harnesses: ['cursor'] } });
  const high = overlayLayer('workspace', { schemaVersion: 2, reviewerQualityFloor: 5, deny: { harnesses: ['codex'] } });

  const upward = mergeRouting({ canonical: canonical.data, overlays: [low, high] });
  const swapped = mergeRouting({ canonical: canonical.data, overlays: [high, low] });

  assert.equal(upward.policy.qualityFloor.reviewer, 5);
  assert.equal(swapped.policy.qualityFloor.reviewer, 2);
  assert.notDeepEqual(upward.policy, swapped.policy, 'the two orders must not produce one policy');

  // And the property that replaced the old assertion: both bans hold, whichever
  // way round the layers were read.
  assert.deepEqual([...upward.policy.deny.harnesses].sort(), ['codex', 'cursor']);
  assert.deepEqual([...swapped.policy.deny.harnesses].sort(), ['codex', 'cursor']);
});

// --- ADR-005: the merge is union, intersection and two selectors --------------

test('two layers with different deny lists — BOTH bans hold', () => {
  // The mutation probe of PB-31: make the merge replace again and this goes red.
  // It is the whole of ADR-005 decision 5 in one assertion — the first consumer
  // had to sit above a person's file and erase their `deny.tuples` to make its
  // own policy stand, and under union it does not.
  const canonical = canonicalLayer();
  const person = overlayLayer('user', { schemaVersion: 1, deny: { tuples: ['claude-opus-5-high'] } });
  const policy = overlayLayer('workspace', { schemaVersion: 1, deny: { tuples: ['codex-sol-high'] } });

  const merged = mergeRouting({ canonical: canonical.data, overlays: [person, policy] });
  assert.deepEqual(
    merged.policy.deny.tuples,
    ['claude-opus-5-high', 'codex-sol-high'],
    'a higher layer adds its ban to the one below rather than writing over it',
  );

  // And the provenance says who wrote which, because a ban is lifted only in the
  // layer that wrote it and a person has to know which file to open.
  assert.deepEqual(
    merged.sources.rules.map((r) => [r.layer, r.rule, r.role, r.kind, r.names]),
    [
      ['user', 'deny', null, 'tuples', ['claude-opus-5-high']],
      ['workspace', 'deny', null, 'tuples', ['codex-sol-high']],
    ],
  );
});

test('allow lists INTERSECT across layers, and an intersection may come out empty', () => {
  const canonical = canonicalLayer();
  const wide = overlayLayer('user', { schemaVersion: 1, allow: { harnesses: ['claude', 'codex'] } });
  const narrow = overlayLayer('workspace', { schemaVersion: 1, allow: { harnesses: ['codex', 'cursor'] } });
  const merged = mergeRouting({ canonical: canonical.data, overlays: [wide, narrow] });
  assert.deepEqual(
    merged.policy.allow.harnesses,
    ['codex'],
    'a tuple must be named by every allow list any layer states',
  );

  // Two layers narrowing different ways agree on nothing. The empty array is a
  // different fact from an absent key and the merge keeps them apart: absent is
  // "no allow list of this kind", empty is "an allow list that admits nothing".
  const disjoint = mergeRouting({
    canonical: canonical.data,
    overlays: [
      overlayLayer('user', { schemaVersion: 1, allow: { harnesses: ['claude'] } }),
      overlayLayer('workspace', { schemaVersion: 1, allow: { harnesses: ['codex'] } }),
    ],
  });
  assert.deepEqual(disjoint.policy.allow.harnesses, []);
  assert.equal(mergeRouting({ canonical: canonical.data, overlays: [] }).policy.allow.harnesses, undefined);
});

test('DEFAULT_POLICY.byRole accepts approver rules and keeps other roles separate', () => {
  const canonical = canonicalLayer();
  const merged = mergeRouting({
    canonical: canonical.data,
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 1,
        deny: {
          harnesses: ['cursor'],
          byRole: {
            reviewer: { harnesses: ['codex'] },
            approver: { models: ['claude-opus-5'] },
          },
        },
      }),
    ],
  });
  assert.deepEqual(merged.policy.deny.harnesses, ['cursor'], 'the unscoped list holds for every role');
  assert.deepEqual(merged.policy.byRole.reviewer.deny.harnesses, ['codex']);
  assert.deepEqual(merged.policy.byRole.approver.deny.models, ['claude-opus-5']);
  assert.deepEqual(merged.policy.byRole.worker.deny, {}, 'a rule scoped to one role does not reach the other');

  // And the effective lists the resolver asks for: the unscoped list unioned
  // with the role's own.
  assert.deepEqual([...rulesForRole(merged.policy, 'reviewer').deny.harnesses].sort(), ['codex', 'cursor']);
  assert.deepEqual(rulesForRole(merged.policy, 'approver').deny.models, ['claude-opus-5']);
  assert.deepEqual(rulesForRole(merged.policy, 'worker').deny.harnesses, ['cursor']);
});

test('validate names each ADR-005 check by its rule, on a layer pair that fires it', () => {
  // Every one of the three has to be reachable and has to name the layer that
  // wrote each half — the whole reason they exist is that an unsatisfiable
  // policy would otherwise reach a person as an empty candidate list.
  const empty = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 1, allow: { harnesses: ['claude'] } }),
      overlayLayer('workspace', { schemaVersion: 1, allow: { harnesses: ['codex'] } }),
    ],
  });
  const intersection = empty.errors.find((e) => e.rule === 'allow-intersection-empty');
  assert.ok(intersection, empty.errors.map((e) => `${e.rule}:${e.at}`).join(' | '));
  assert.equal(intersection.at, 'allow.harnesses', 'the path must be one a person can find in a file');
  assert.equal(intersection.layer, 'workspace');
  assert.match(intersection.message, /"user"/);
  assert.match(intersection.message, /"workspace"/);

  const covered = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 1, allow: { models: ['claude-opus-5'] } }),
      overlayLayer('workspace', { schemaVersion: 1, deny: { models: ['claude-opus-5'] } }),
    ],
  });
  assert.ok(covered.errors.some((e) => e.rule === 'deny-covers-allow'));
  const shadow = covered.warnings.find((w) => w.code === 'allow-shadowed-by-deny');
  assert.ok(shadow);
  assert.equal(shadow.at, 'deny.models');
});

test('a byRole rule does not make a finding name a path nobody wrote', () => {
  // The set checks run per role once any layer scopes a rule of that kind, and
  // the pairwise check runs once over the rules themselves. Without that split
  // an unscoped contradiction was reported twice, at `deny.byRole.<role>.<kind>`
  // — a path that is in no file.
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 1,
        allow: { harnesses: ['claude', 'codex'] },
        deny: { harnesses: ['codex'], byRole: { reviewer: { harnesses: ['claude'] } } },
      }),
    ],
  });
  const found = verdict.errors.filter((e) => e.message.includes('both allowed and denied'));
  assert.equal(found.length, 1, found.map((e) => `${e.at}: ${e.message}`).join('\n'));
  assert.equal(
    found[0].at,
    'deny.harnesses',
    'the finding names the rule that fired, and the unscoped pair is reported once rather than once per role',
  );

  // And the role-scoped half of the same file is NOT a second finding: allowing
  // two harnesses and keeping the reviewer off one of them is the rule `byRole`
  // exists to make writable, not a contradiction.
  assert.equal(
    verdict.warnings.some((w) => w.code === 'allow-shadowed-by-deny'),
    false,
    verdict.warnings.map((w) => `${w.code}: ${w.message}`).join('\n'),
  );
});

test('a rule scoped to one role does not contradict an allow scoped to the other', () => {
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 1,
        allow: { byRole: { worker: { harnesses: ['codex'] } } },
        deny: { byRole: { reviewer: { harnesses: ['codex'] } } },
      }),
    ],
  });
  assert.equal(
    verdict.errors.filter((e) => e.message.includes('both allowed and denied')).length,
    0,
    'two policies for two roles are not one contradiction',
  );
  assert.equal(
    verdict.warnings.some((w) => w.code === 'allow-shadowed-by-deny'),
    false,
  );
});

test('validate refuses a flag, a role and a floor the vocabulary does not have', () => {
  const cases = [
    ['flag typo', { schemaVersion: 1, deny: { flags: ['no-zdrr'] } }, /unknown flag/],
    ['pool typo', { schemaVersion: 1, deny: { pools: ['cursor:ap1'] } }, /unknown pool/],
    [
      'unknown role in byRole',
      { schemaVersion: 1, deny: { byRole: { architect: { harnesses: ['codex'] } } } },
      /unknown role/,
    ],
    ['unknown role in qualityFloor', { schemaVersion: 2, qualityFloor: { architect: 3 } }, /unknown role/],
    ['floor out of range', { schemaVersion: 2, qualityFloor: { worker: 11 } }, /integer from 1 to 10/],
    ['balance not a number', { schemaVersion: 1, balance: { band: 'wide' } }, /number not below zero/],
    ['balance unknown key', { schemaVersion: 1, balance: { width: 5 } }, /unknown key/],
  ];
  for (const [name, doc, pattern] of cases) {
    const verdict = validateLayers({ canonical: canonicalLayer(), overlays: [overlayLayer('user', doc)] });
    assert.equal(verdict.ok, false, `${name}: validate accepted it`);
    assert.equal(verdict.errors[0].layer, 'user', name);
    assert.match(verdict.errors.map((e) => e.message).join(' | '), pattern, name);
  }
});

test('the pool selector vocabulary is closed in both overlay validators', () => {
  const schema = readJson(path.join(SCHEMAS, 'overlay.schema.json'));
  assert.deepEqual(schema.$defs.poolList.items.enum, catalogRouting.ROUTING_POOLS);
  const valid = { schemaVersion: 1, deny: { pools: ['cursor:api'] } };
  assert.equal(ajvOverlay(valid), true);
  assert.deepEqual(checkOverlayShape(valid), []);
  const invalid = { schemaVersion: 1, deny: { pools: ['cursor:ap1'] } };
  assert.equal(ajvOverlay(invalid), false);
  assert.match(checkOverlayShape(invalid)[0].note, /unknown pool/);
});

test('a byRole block is checked against the catalog like an unscoped rule', () => {
  // `referenceChecks` has to walk into the nested block: a tuple id nobody rates
  // is as wrong there as it is at the top level, and it was reachable only
  // through the flat selectors before ADR-005.
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 1,
        deny: { byRole: { reviewer: { tuples: ['no-such-tuple'], harnesses: ['aider'] } } },
      }),
    ],
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual([...verdict.errors.map((e) => e.at)].sort(), [
    'deny.byRole.reviewer.harnesses',
    'deny.byRole.reviewer.tuples',
  ]);
});

test('a layer that states both spellings of the reviewer floor is a warning, and the explicit key wins', () => {
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 2,
        reviewerQualityFloor: 2,
        qualityFloor: { reviewer: 5 },
      }),
    ],
  });
  assert.equal(verdict.ok, true, 'lawful — the alias is still read, it just loses here');
  const warning = verdict.warnings.find((w) => w.code === 'quality-floor-alias');
  assert.ok(warning, verdict.warnings.map((w) => w.code).join(' | '));
  assert.equal(warning.layer, 'user');

  const merged = mergeRouting({
    canonical: CATALOG,
    overlays: [overlayLayer('user', { schemaVersion: 2, reviewerQualityFloor: 2, qualityFloor: { reviewer: 5 } })],
  });
  assert.equal(merged.policy.qualityFloor.reviewer, 5);
  assert.deepEqual(merged.sources.floorAlias, ['user']);

  // Across layers there is nothing to warn about: a floor is a scalar and the
  // highest layer that states one wins, whichever spelling it used.
  const across = mergeRouting({
    canonical: CATALOG,
    overlays: [
      overlayLayer('user', { schemaVersion: 2, qualityFloor: { reviewer: 5 } }),
      overlayLayer('workspace', { schemaVersion: 2, reviewerQualityFloor: 2 }),
    ],
  });
  assert.equal(across.policy.qualityFloor.reviewer, 2);
  assert.deepEqual(across.sources.floorAlias, []);
});

test('the constant, the overlay schema and the snapshot schema are ONE closed flag list', () => {
  // A flag is the one selector whose names are in no catalog, so a typo has
  // nothing to be caught against but this list — which therefore has to be one
  // list in three places rather than three lists. An overlay may select by a
  // flag the snapshot can never carry, and nothing would say so.
  const overlaySchema = readJson(path.join(SCHEMAS, 'overlay.schema.json'));
  const snapshotSchema = readJson(path.join(SCHEMAS, 'snapshot.schema.json'));
  assert.deepEqual(overlaySchema.$defs.flagList.items.enum, cacheRouting.MODEL_FLAGS);
  assert.deepEqual(snapshotSchema.$defs.model.properties.flags.items.enum, cacheRouting.MODEL_FLAGS);
  assert.deepEqual(
    overlaySchema.$defs.roleSelectors.properties.flags.$ref,
    overlaySchema.$defs.selectors.properties.flags.$ref,
    'a byRole block selects by the same flags as an unscoped rule',
  );
});

test('routing vocabularies and their schema enums stay one closed list', () => {
  const catalogSchema = readJson(path.join(SCHEMAS, 'catalog.schema.json'));
  const overlaySchema = readJson(path.join(SCHEMAS, 'overlay.schema.json'));
  const snapshotSchema = readJson(path.join(SCHEMAS, 'snapshot.schema.json'));
  const decisionSchema = readJson(path.join(SCHEMAS, 'decision.schema.json'));
  const telemetrySchema = readJson(path.join(SCHEMAS, 'telemetry.schema.json'));

  assert.ok(cacheRouting.TIER_NAME_RE, 'cache.js must export TIER_NAME_RE for schema parity');
  assert.ok(cacheRouting.HARNESS_RE, 'cache.js must export HARNESS_RE for schema parity');
  assert.ok(validateRouting.WEIGHT_KEYS, 'validate.js must export WEIGHT_KEYS for schema parity');
  assert.ok(resolverRouting.EXCLUSION_CODES, 'resolver.js must export EXCLUSION_CODES for schema parity');

  assert.deepEqual(snapshotSchema.$defs.window.properties.kind.enum, cacheRouting.WINDOW_KINDS);
  assert.deepEqual(telemetrySchema.$defs.windowDelta.properties.kind.enum, cacheRouting.WINDOW_KINDS);
  assert.deepEqual(snapshotSchema.$defs.tier.properties.source.enum, cacheRouting.TIER_SOURCES);
  assert.equal(snapshotSchema.$defs.tier.properties.name.pattern, cacheRouting.TIER_NAME_RE.source);
  assert.equal(snapshotSchema.properties.harnesses.propertyNames.pattern, cacheRouting.HARNESS_RE.source);
  assert.equal(overlaySchema.properties.account.propertyNames.pattern, cacheRouting.HARNESS_RE.source);
  assert.deepEqual(Object.keys(overlaySchema.properties.account.patternProperties), [cacheRouting.HARNESS_RE.source]);

  assert.deepEqual(overlaySchema.properties.defaults.properties.strategy.enum, catalogRouting.STRATEGIES);
  assert.deepEqual(decisionSchema.properties.strategy.enum, catalogRouting.STRATEGIES);

  const roles = [...catalogRouting.ROUTED_ROLES].sort();
  assert.ok(Object.isFrozen(catalogRouting.ROUTED_ROLES), 'routed roles are immutable');
  assert.strictEqual(catalogRouting.RULE_ROLES, catalogRouting.ROUTED_ROLES, 'catalog alias preserves identity');
  assert.strictEqual(resolverRouting.ROLES, catalogRouting.ROUTED_ROLES, 'resolver alias preserves identity');
  assert.deepEqual([...resolverRouting.ROLES].sort(), roles, 'resolver.js ROLES');
  assert.deepEqual(
    Object.keys(catalogRouting.DEFAULT_POLICY.qualityFloor).sort(),
    roles,
    'DEFAULT_POLICY.qualityFloor',
  );
  assert.deepEqual(Object.keys(catalogRouting.DEFAULT_POLICY.byRole).sort(), roles, 'DEFAULT_POLICY.byRole');
  assert.deepEqual(
    [...catalogSchema.$defs.tuple.properties.roles.items.enum].sort(),
    roles,
    'catalog.schema.json roles enum',
  );
  assert.deepEqual(
    Object.keys(catalogSchema.$defs.tuple.properties.roleRatings.properties).sort(),
    roles,
    'catalog.schema.json roleRatings properties',
  );
  assert.deepEqual(
    Object.keys(overlaySchema.properties.qualityFloor.properties).sort(),
    roles,
    'overlay.schema.json qualityFloor properties',
  );
  assert.deepEqual(
    Object.keys(overlaySchema.$defs.selectors.properties.byRole.properties).sort(),
    roles,
    'overlay.schema.json selectors.byRole properties',
  );
  assert.deepEqual([...decisionSchema.properties.role.enum].sort(), roles, 'decision.schema.json role enum');
  assert.deepEqual(
    [...telemetrySchema.properties.role.enum].sort(),
    [...roles, 'teamlead', 'orchestrator'].sort(),
    'telemetry.schema.json role enum',
  );

  const selectorKinds = [...catalogRouting.SELECTOR_KINDS].sort();
  assert.deepEqual(
    Object.keys(overlaySchema.$defs.selectors.properties)
      .filter((name) => name !== 'byRole')
      .sort(),
    selectorKinds,
  );
  assert.deepEqual(Object.keys(overlaySchema.$defs.roleSelectors.properties).sort(), selectorKinds);

  assert.deepEqual([...overlaySchema.$defs.weightSet.required].sort(), [...validateRouting.WEIGHT_KEYS].sort());
  assert.deepEqual([...decisionSchema.$defs.warningCode.enum].sort(), [...resolverRouting.DECISION_WARNINGS].sort());
  const roleFloorWarnings = roles.map((role) => `${role}-floor-not-met`);
  assert.deepEqual(
    resolverRouting.DECISION_WARNINGS.filter((code) => code.endsWith('-floor-not-met')).sort(),
    roleFloorWarnings,
    'DECISION_WARNINGS has one floor warning for every routed role',
  );
  assert.deepEqual(
    decisionSchema.$defs.warningCode.enum.filter((code) => code.endsWith('-floor-not-met')).sort(),
    roleFloorWarnings,
    'decision.schema.json has one floor warning for every routed role',
  );
  assert.deepEqual([...decisionSchema.$defs.exclusionCode.enum].sort(), [...resolverRouting.EXCLUSION_CODES].sort());
});

test('every routed role has a valid default quality floor', () => {
  for (const role of catalogRouting.ROUTED_ROLES) {
    const floor = catalogRouting.DEFAULT_POLICY.qualityFloor[role];
    assert.ok(
      Number.isInteger(floor) && floor >= 1 && floor <= 10,
      `${role}: default quality floor must be an integer from 1 to 10`,
    );
  }
});

test('a weight set is replaced whole, not field by field', () => {
  // Half-replacing a weight set is how it silently stops summing to 100, and
  // the resolver would then divide a component back by a weight nobody chose.
  const overlay = overlayLayer('user', {
    schemaVersion: 1,
    weights: { speed: { quality: 25, speed: 25, quotaCost: 25, remaining: 25 } },
  });
  const merged = mergeRouting({ canonical: CATALOG, overlays: [overlay] });
  assert.deepEqual(merged.policy.weights.speed, { quality: 25, speed: 25, quotaCost: 25, remaining: 25 });
  assert.deepEqual(merged.policy.weights.economy, DEFAULT_POLICY.weights.economy);
});
test('unknown and deliberately unrouted roles have explicit outcomes', () => {
  assert.equal(catalogRouting.isRoutedRole('orchestrator'), false);
  assert.equal(catalogRouting.isRoutedRole('architect'), false);
  assert.throws(() => rulesForRole(DEFAULT_POLICY, 'orchestrator'), /unknown role "orchestrator"/);
  assert.throws(
    () =>
      mergeRouting({
        canonical: CATALOG,
        overlays: [overlayLayer('user', { schemaVersion: 2, qualityFloor: { architect: 3 } })],
      }),
    /unknown role "?architect"?/,
  );
  assert.throws(
    () =>
      mergeRouting({
        canonical: CATALOG,
        overlays: [
          overlayLayer('user', {
            schemaVersion: 1,
            deny: { byRole: { architect: { models: ['claude-opus-5'] } } },
          }),
        ],
      }),
    /unknown role "?architect"?/,
  );
  assert.deepEqual(
    liveTuples({
      participants: [
        { role: 'worker', harness: 'claude', metadata: { address: 'worker:ok', model: 'm' } },
        { role: 'orchestrator', harness: 'claude', metadata: { address: 'orchestrator', model: 'm' } },
        { role: 'architect', harness: 'claude', metadata: { address: 'architect:future', model: 'm' } },
      ],
    }),
    [{ harness: 'claude', model: 'm', role: 'worker' }],
  );
});

test('policy overlay blocks keep their prototype when an overlay names __proto__', () => {
  // JSON.parse is deliberate: an object literal treats __proto__ as a setter,
  // while an overlay read from disk carries it as an own key.
  const overlay = overlayLayer(
    'user',
    JSON.parse(`{
    "schemaVersion": 2,
    "weights": { "__proto__": { "totallyNewField": "x" } },
    "penalties": { "__proto__": { "totallyNewField": "x" } },
    "bonuses": { "__proto__": { "totallyNewField": "x" } },
    "qualityFloor": { "__proto__": { "totallyNewField": "x" } },
    "balance": { "__proto__": { "totallyNewField": "x" } },
    "nearLimit": { "__proto__": { "totallyNewField": "x" } },
    "payg": { "__proto__": { "totallyNewField": "x" } }
  }`),
  );
  const merged = mergeRouting({ canonical: CATALOG, overlays: [overlay] });

  for (const name of ['weights', 'penalties', 'bonuses', 'qualityFloor', 'balance', 'nearLimit', 'payg']) {
    assert.equal(Object.getPrototypeOf(merged.policy[name]), Object.prototype, `${name} prototype moved`);
    assert.equal(merged.policy[name].totallyNewField, undefined, `${name} read through a moved prototype`);
  }
});

test('a missing overlay file is normal, not an error', () => {
  const merged = mergeRouting({ canonical: CATALOG, overlays: [absentLayer('user'), absentLayer('workspace')] });
  assert.deepEqual(merged.policy, JSON.parse(JSON.stringify(DEFAULT_POLICY)));
  assert.deepEqual(merged.appliedOverlays, []);
  assert.equal(merged.tuples.length, CATALOG.tuples.length);
});

test('CLI constraints are the top layer: --allow-payg changes policy, the named values are carried through', () => {
  const optedIn = overlayLayer('user', { schemaVersion: 1, payg: { allow: true } });
  const constraints = { harness: 'codex', model: 'gpt-5.6-sol', effort: 'high', allowPayg: true };

  const merged = mergeRouting({ canonical: CATALOG, overlays: [], constraints });
  assert.equal(merged.policy.payg.allow, true);
  assert.deepEqual(merged.constraints, { harness: 'codex', model: 'gpt-5.6-sol', effort: 'high' });

  // The flag is opt-in only: its absence must not undo an overlay that opted in.
  const quiet = mergeRouting({ canonical: CATALOG, overlays: [optedIn], constraints: { harness: 'codex' } });
  assert.equal(quiet.policy.payg.allow, true);
  assert.deepEqual(quiet.constraints, { harness: 'codex', model: null, effort: null });
});

test('loadCatalog reads the host layers in the host order and reports which were there', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-routing-'));
  try {
    const userFile = path.join(dir, 'user.json');
    const wsFile = path.join(dir, 'workspace.json');
    writeFileSync(userFile, JSON.stringify({ schemaVersion: 2, reviewerQualityFloor: 2 }));
    const host = hostWith([
      { id: 'user', path: userFile },
      { id: 'workspace', path: wsFile },
    ]);

    const loaded = loadCatalog({ host });
    assert.equal(loaded.policy.qualityFloor.reviewer, 2);
    assert.deepEqual(
      loaded.layers.map((l) => [l.id, l.present]),
      [
        ['catalog', true],
        ['user', true],
        ['workspace', false],
      ],
    );

    writeFileSync(wsFile, JSON.stringify({ schemaVersion: 2, reviewerQualityFloor: 4 }));
    assert.equal(
      loadCatalog({ host }).policy.qualityFloor.reviewer,
      4,
      'the workspace layer sits above the user layer',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a v1 policy overlay still loads, while any v1 value on the rating scale gives the migration route', () => {
  // The line between the two halves is what the whole migration rests on: a v1
  // file whose meaning did not move keeps working, and a v1 file holding a
  // value whose SCALE moved is refused, because the two are indistinguishable
  // by inspection. `reviewerQualityFloor: 5` meant the top band of five under
  // ADR-005 and reads as half way up ten under ADR-005 — read unchanged it
  // would lower a person's reviewer floor from 9 to 5 without a word, which is
  // the one direction a floor must never move by itself.
  const policyOnly = overlayLayer('user', {
    schemaVersion: 1,
    deny: { harnesses: ['cursor'] },
    allow: { models: ['claude-opus-5'] },
    defaults: { strategy: 'balance' },
    account: { cursor: { plan: 'example-ultra' } },
    payg: { allow: true },
  });
  const merged = mergeRouting({ canonical: CATALOG, overlays: [policyOnly] });
  assert.deepEqual(merged.policy.deny.harnesses, ['cursor']);
  assert.equal(merged.policy.defaults.strategy, 'balance');
  assert.equal(validateLayers({ canonical: canonicalLayer(), overlays: [policyOnly] }).ok, true);

  for (const [what, block] of [
    ['ratings', { ratings: { 'codex-sol-high': { speed: 5 } } }],
    ['qualityFloor', { qualityFloor: { reviewer: 5 } }],
    ['reviewerQualityFloor', { reviewerQualityFloor: 5 }],
    // Named together, and the message names both rather than stopping at one.
    ['qualityFloor and reviewerQualityFloor', { qualityFloor: { worker: 3 }, reviewerQualityFloor: 5 }],
  ]) {
    const scaled = overlayLayer('user', { schemaVersion: 1, ...block });
    const route = new RegExp(`rewrite .* on the 1–10 scale and set \`schemaVersion: 2\``);
    assert.throws(
      () => mergeRouting({ canonical: CATALOG, overlays: [scaled] }),
      route,
      `a v1 overlay carrying ${what} must be refused by the load`,
    );
    const verdict = validateLayers({ canonical: canonicalLayer(), overlays: [scaled] });
    assert.equal(verdict.ok, false, `a v1 overlay carrying ${what} must be refused by validate`);
    assert.match(verdict.errors[0].message, route);
    assert.equal(verdict.errors[0].at, 'schemaVersion');
    for (const key of Object.keys(block)) {
      assert.match(
        verdict.errors[0].message,
        new RegExp(`\`${key}\``),
        `the route must name ${key}, so a person knows which key to rewrite`,
      );
    }
  }

  // The same values on version 2 are read, which is what makes the refusal a
  // migration rather than a removal.
  const rewritten = overlayLayer('user', { schemaVersion: 2, qualityFloor: { reviewer: 9 } });
  assert.equal(mergeRouting({ canonical: CATALOG, overlays: [rewritten] }).policy.qualityFloor.reviewer, 9);
});

test('validate refuses a catalog where interpolation conferred the reviewer role', () => {
  // The check next door asserts the shipped rows; this one asserts the CHECK.
  // A catalog is data a maintainer edits by hand, so the rule that upward
  // interpolation never confers `reviewer` has to be refused rather than merely
  // absent from the file that ships today.
  const doc = clone(CATALOG);
  // A rung that interpolates UP to the floor from a base row below it — the
  // shape of `codex-gpt55-xhigh`, which is a worker row for exactly this reason.
  const rung = doc.tuples.find(
    (tuple) =>
      tuple.evidence?.interpolatedFrom &&
      !tuple.roles.includes('reviewer') &&
      doc.tuples.find((base) => base.id === tuple.evidence.interpolatedFrom).ratings.quality < 9,
  );
  assert.ok(rung, 'the catalog has no upward-interpolated non-reviewer rung to build the case from');
  rung.ratings.quality = 10;
  rung.roles = ['worker', 'reviewer'];
  const verdict = validateLayers({ canonical: canonicalLayer(doc) });
  assert.equal(verdict.ok, false);
  const error = verdict.errors.find((entry) => entry.at === `tuples.${rung.id}.roles`);
  assert.ok(error, verdict.errors.map((entry) => entry.at).join(' | '));
  assert.match(error.message, /upward interpolation never confers the reviewer role/);
  assert.equal(error.code, 'catalog-invalid');

  // And the rung's own rating is not enough on its own either: a BASE row below
  // the floor is refused however high the rung interpolates.
  const ok = clone(CATALOG);
  assert.equal(validateLayers({ canonical: canonicalLayer(ok) }).ok, true);
});

test('validate refuses upward interpolation that confers approver', () => {
  const doc = clone(CATALOG);
  const rung = doc.tuples.find(
    (tuple) =>
      tuple.evidence?.interpolatedFrom &&
      !tuple.roles.includes('approver') &&
      tuple.ratings.quality >= 7 &&
      doc.tuples.find((base) => base.id === tuple.evidence.interpolatedFrom).ratings.quality < 7,
  );
  assert.ok(rung, 'the catalog has no interpolated approver refusal case');
  rung.roles = [...rung.roles, 'approver'];
  const verdict = validateLayers({ canonical: canonicalLayer(doc) });
  assert.equal(verdict.ok, false);
  const error = verdict.errors.find((entry) => entry.at === `tuples.${rung.id}.roles`);
  assert.ok(error, verdict.errors.map((entry) => entry.at).join(' | '));
  assert.match(error.message, /upward interpolation never confers the approver role/);
  assert.equal(error.code, 'catalog-invalid');
});

test('validate applies roleRatings to assessed tuple and base-row quality in both directions', () => {
  const loweredTuple = clone(CATALOG);
  const lowered = loweredTuple.tuples.find((tuple) => tuple.id === 'claude-sonnet-xhigh');
  lowered.roleRatings = { approver: { quality: 6 } };
  const loweredTupleVerdict = validateLayers({ canonical: canonicalLayer(loweredTuple) });
  assert.equal(loweredTupleVerdict.ok, false);
  assert.match(
    loweredTupleVerdict.errors.find((entry) => entry.at === `tuples.${lowered.id}.roles`)?.message ?? '',
    /effective quality 6/,
  );

  const raisedTuple = clone(CATALOG);
  const raised = raisedTuple.tuples.find((tuple) => tuple.id === 'cursor-composer-2.5');
  raised.roles = [...raised.roles, 'approver'];
  raised.roleRatings = { approver: { quality: 7 } };
  assert.equal(
    validateLayers({ canonical: canonicalLayer(raisedTuple) }).ok,
    true,
    'an effective tuple rating at the floor is valid even when its general quality is lower',
  );

  const loweredBase = clone(CATALOG);
  const rungWithLoweredBase = loweredBase.tuples.find((tuple) => tuple.id === 'claude-opus-medium');
  const baseBelow = loweredBase.tuples.find((tuple) => tuple.id === rungWithLoweredBase.evidence.interpolatedFrom);
  baseBelow.roleRatings = { approver: { quality: 6 } };
  const loweredBaseVerdict = validateLayers({ canonical: canonicalLayer(loweredBase) });
  assert.equal(loweredBaseVerdict.ok, false);
  assert.match(
    loweredBaseVerdict.errors.find((entry) => entry.at === `tuples.${rungWithLoweredBase.id}.roles`)?.message ?? '',
    /base row .*effective quality 6/,
  );

  const raisedBase = clone(CATALOG);
  const rungWithRaisedBase = raisedBase.tuples.find((tuple) => tuple.id === 'cursor-glm-max');
  const baseAtFloor = raisedBase.tuples.find((tuple) => tuple.id === rungWithRaisedBase.evidence.interpolatedFrom);
  rungWithRaisedBase.roles = [...rungWithRaisedBase.roles, 'approver'];
  baseAtFloor.roleRatings = { approver: { quality: 7 } };
  assert.equal(
    validateLayers({ canonical: canonicalLayer(raisedBase) }).ok,
    true,
    'an effective base-row rating at the floor permits the assessed interpolation',
  );
});

test('indistinguishable ladder rungs remain and produce ladder-indistinguishable', () => {
  const doc = clone(CATALOG);
  const rung = doc.tuples.find((tuple) => tuple.evidence?.interpolatedFrom);
  const base = doc.tuples.find((tuple) => tuple.id === rung.evidence.interpolatedFrom);
  rung.ratings = clone(base.ratings);
  rung.roles = clone(base.roles);
  const verdict = validateLayers({ canonical: canonicalLayer(doc) });
  const warning = verdict.warnings.find(
    (entry) => entry.code === 'ladder-indistinguishable' && entry.tupleIds.includes(rung.id),
  );
  assert.ok(warning, verdict.warnings.map((entry) => entry.code).join(' | '));
  assert.equal(
    doc.tuples.some((tuple) => tuple.id === rung.id),
    true,
    'the rung was not collapsed',
  );
});

// --- validate ----------------------------------------------------------------

test('validate refuses a catalog whose shape is wrong', () => {
  const cases = [
    [
      'schemaVersion',
      (c) => {
        c.schemaVersion = 1;
      },
    ],
    [
      'updated',
      (c) => {
        c.updated = '2026-09-05';
      },
    ],
    [
      'unknown field',
      (c) => {
        c.notes = 'hello';
      },
    ],
    [
      'rating out of range',
      (c) => {
        c.tuples[0].ratings.quality = 11;
      },
    ],
    [
      'rating not an integer',
      (c) => {
        c.tuples[0].ratings.speed = 2.5;
      },
    ],
    [
      'role unknown',
      (c) => {
        c.tuples[0].roles = ['architect'];
      },
    ],
    [
      'billing unknown',
      (c) => {
        c.tuples[0].billing = 'invoice';
      },
    ],
    [
      'price negative',
      (c) => {
        c.tuples[0].prices.inputPerMTok = -1;
      },
    ],
    [
      'source empty',
      (c) => {
        c.tuples[0].source = '';
      },
    ],
    [
      'id grammar',
      (c) => {
        c.tuples[0].id = 'Not An Id';
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    const doc = clone(CATALOG);
    mutate(doc);
    const verdict = validateLayers({ canonical: canonicalLayer(doc) });
    assert.equal(verdict.ok, false, `${name}: validate accepted it`);
    assert.equal(verdict.errors[0].code, 'catalog-invalid', name);
  }
});

test('validate refuses a catalog whose references do not hold', () => {
  const duplicate = clone(CATALOG);
  duplicate.tuples.push(clone(duplicate.tuples[0]));
  const dupVerdict = validateLayers({ canonical: canonicalLayer(duplicate) });
  assert.equal(dupVerdict.ok, false);
  assert.ok(
    dupVerdict.errors.some((e) => e.message.includes('duplicate tuple id')),
    'duplicate id not caught',
  );

  const foreignHarness = clone(CATALOG);
  foreignHarness.tuples[0].harness = 'aider';
  const harnessVerdict = validateLayers({ canonical: canonicalLayer(foreignHarness) });
  assert.equal(harnessVerdict.ok, false);
  assert.ok(
    harnessVerdict.errors.some((e) => e.message.includes('unknown harness')),
    'foreign harness not caught',
  );

  const foreignEffort = clone(CATALOG);
  const claudeTuple = foreignEffort.tuples.find((t) => t.harness === 'claude');
  claudeTuple.effort = 'deep-think';
  const effortVerdict = validateLayers({ canonical: canonicalLayer(foreignEffort) });
  assert.equal(effortVerdict.ok, false);
  assert.ok(
    effortVerdict.errors.some((e) => e.at.endsWith('.effort')),
    'an effort outside the driver EFFORT_LEVELS not caught',
  );
});

test('validate refuses an overlay whose shape is wrong', () => {
  const cases = [
    ['schemaVersion', { schemaVersion: 3 }],
    ['unknown field', { schemaVersion: 1, weight: {} }],
    [
      'unknown strategy',
      { schemaVersion: 1, weights: { thorough: { quality: 25, speed: 25, quotaCost: 25, remaining: 25 } } },
    ],
    ['half a weight set', { schemaVersion: 1, weights: { speed: { quality: 50, speed: 50 } } }],
    ['floor out of range', { schemaVersion: 2, reviewerQualityFloor: 11 }],
    ['empty rule', { schemaVersion: 1, deny: {} }],
    ['empty name list', { schemaVersion: 1, deny: { models: [] } }],
    ['unknown selector', { schemaVersion: 1, deny: { providers: ['x'] } }],
    ['payg not a boolean', { schemaVersion: 1, payg: { allow: 'yes' } }],
    ['empty rating override', { schemaVersion: 2, ratings: { 'codex-sol-high': {} } }],
    ['empty caps block', { schemaVersion: 1, caps: {} }],
    ['caps names no harness', { schemaVersion: 1, caps: { liveParticipants: {} } }],
    ['unknown cap kind', { schemaVersion: 1, caps: { liveSessions: { claude: 2 } } }],
    ['a cap below zero', { schemaVersion: 1, caps: { liveParticipants: { claude: -1 } } }],
    ['a fractional cap', { schemaVersion: 1, caps: { liveParticipants: { claude: 1.5 } } }],
  ];
  for (const [name, doc] of cases) {
    const verdict = validateLayers({ canonical: canonicalLayer(), overlays: [overlayLayer('user', doc)] });
    assert.equal(verdict.ok, false, `${name}: validate accepted it`);
    assert.equal(verdict.errors[0].code, 'overlay-invalid', name);
    assert.equal(verdict.errors[0].layer, 'user', `${name}: the finding must name the layer`);
  }
});

test('validate refuses an overlay that names something the catalog does not have', () => {
  const cases = [
    ['ratings', { schemaVersion: 2, ratings: { 'no-such-tuple': { quality: 6 } } }],
    ['priority', { schemaVersion: 1, priority: { 'no-such-tuple': 10 } }],
    ['deny.tuples', { schemaVersion: 1, deny: { tuples: ['no-such-tuple'] } }],
    ['deny.harnesses', { schemaVersion: 1, deny: { harnesses: ['aider'] } }],
    ['deny.models', { schemaVersion: 1, deny: { models: ['gpt-4'] } }],
    ['allow.efforts', { schemaVersion: 1, allow: { efforts: ['deep-think'] } }],
  ];
  for (const [name, doc] of cases) {
    const verdict = validateLayers({ canonical: canonicalLayer(), overlays: [overlayLayer('workspace', doc)] });
    assert.equal(verdict.ok, false, `${name}: validate accepted it`);
    assert.equal(verdict.errors[0].code, 'overlay-invalid', name);
  }
});

test('validate refuses an account answer for an unknown harness', () => {
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 1,
        account: { aider: { plan: 'example-ultra' } },
      }),
    ],
  });
  assert.equal(verdict.ok, false);
  const finding = verdict.errors.find((e) => e.at === 'account.aider');
  assert.ok(finding, verdict.errors.map((e) => `${e.at}: ${e.message}`).join(' | '));
  assert.equal(finding.code, 'overlay-invalid');
  assert.equal(finding.layer, 'user');
  assert.match(finding.message, /unknown harness "aider"/);
});

test('validate refuses a live-participant cap on an unknown harness', () => {
  // The same class as a misspelt `account` key, and an error for the same
  // reason: a ceiling on a name nothing drives bounds nothing, and the person
  // who wrote it believes their run is held to two participants when it is not.
  const verdict = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 1,
        caps: { liveParticipants: { aider: 2 } },
      }),
    ],
  });
  assert.equal(verdict.ok, false);
  const finding = verdict.errors.find((e) => e.at === 'caps.liveParticipants.aider');
  assert.ok(finding, verdict.errors.map((e) => `${e.at}: ${e.message}`).join(' | '));
  assert.equal(finding.code, 'overlay-invalid');
  assert.equal(finding.layer, 'workspace');
  assert.match(finding.message, /unknown harness "aider"/);
});

test('a cap merges harness by harness, and the highest layer naming one wins for it alone', () => {
  const merged = mergeRouting({
    canonical: CATALOG,
    overlays: [
      overlayLayer('user', { schemaVersion: 1, caps: { liveParticipants: { codex: 2, cursor: 1 } } }),
      overlayLayer('workspace', { schemaVersion: 1, caps: { liveParticipants: { codex: 4 } } }),
    ],
  });
  assert.deepEqual(merged.policy.caps.liveParticipants, { codex: 4, cursor: 1 });

  // No layer names one — the defaults, and an empty block is what "unbounded"
  // looks like in the merged policy.
  const bare = mergeRouting({ canonical: CATALOG, overlays: [] });
  assert.deepEqual(bare.policy.caps, { liveParticipants: {} });
});

test('validate refuses weights that do not sum to 100, and rules that both allow and deny a name', () => {
  const weights = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 2,
        weights: { economy: { quality: 20, speed: 10, quotaCost: 50, remaining: 15 } },
      }),
    ],
  });
  assert.equal(weights.ok, false);
  assert.ok(
    weights.errors.some((e) => e.message.includes('sum to 95')),
    weights.errors.map((e) => e.message).join(' | '),
  );

  const contradiction = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 1,
        allow: { harnesses: ['codex', 'claude'] },
        deny: { harnesses: ['codex'] },
      }),
    ],
  });
  assert.equal(contradiction.ok, false);
  assert.ok(contradiction.errors.some((e) => e.message.includes('both allowed and denied')));

  // Across layers it is no longer that error. ADR-005 made it lawful — deny
  // wins — so it becomes a warning that sends the person to the file which took
  // their allow list away, and the error beside it is the one that actually
  // stops routing: every name the merged allow list admits is denied.
  const acrossLayers = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 1, allow: { models: ['claude-opus-5'] } }),
      overlayLayer('workspace', { schemaVersion: 1, deny: { models: ['claude-opus-5'] } }),
    ],
  });
  assert.equal(acrossLayers.ok, false);
  assert.ok(
    acrossLayers.warnings.some((w) => w.code === 'allow-shadowed-by-deny'),
    acrossLayers.warnings.map((w) => w.code).join(' | '),
  );
  assert.ok(
    acrossLayers.errors.some((e) => e.rule === 'deny-covers-allow'),
    acrossLayers.errors.map((e) => e.message).join(' | '),
  );
  assert.ok(
    !acrossLayers.errors.some((e) => e.message.includes('both allowed and denied')),
    'across layers is lawful under union and must not be the one-layer error',
  );
});

test('a stale assessedAt is a warning and never an exclusion', () => {
  const stale = clone(CATALOG);
  const old = new Date(Date.parse('2026-09-05T00:00:00.000Z') - (STALE_RATING_DAYS + 10) * 86_400_000);
  stale.tuples[0].assessedAt = old.toISOString();
  const now = Date.parse('2026-09-05T00:00:00.000Z');

  const merged = mergeRouting({ canonical: stale, now });
  assert.equal(merged.tuples.length, stale.tuples.length, 'a stale rating must not drop a tuple');
  const warning = merged.warnings.find((w) => w.code === 'stale-rating');
  assert.ok(warning, 'no stale-rating warning');
  assert.equal(warning.tupleId, stale.tuples[0].id);
  assert.equal(warning.ageDays, STALE_RATING_DAYS + 10);

  const verdict = validateLayers({ canonical: canonicalLayer(stale), now });
  assert.equal(verdict.ok, true, 'a stale rating must not make the catalog invalid');
  assert.ok(verdict.warnings.some((w) => w.code === 'stale-rating'));

  // Freshly assessed: no warning at all.
  assert.deepEqual(mergeRouting({ canonical: CATALOG, now }).warnings, []);
});

test('an expired promotional quota citation warns without invalidating the catalog', () => {
  const expired = clone(CATALOG);
  const row = expired.tuples.find((tuple) => tuple.id === 'codex-terra-max');
  const citation = row.evidence.sources.find((source) => source.rating === 'quotaCost');
  citation.figure = '$2.25 per 1M tokens (promotional blend)';
  citation.validUntil = '2026-09-06';
  citation.listFigure = '$4.50 per 1M tokens blended ($1.50 in / $7.50 out list)';
  citation.listBand = 2;
  const now = Date.parse('2026-09-09T00:00:00.000Z');

  const verdict = validateLayers({ canonical: canonicalLayer(expired), now });
  assert.equal(verdict.ok, true, verdict.errors.map((error) => error.message).join(' | '));
  const warning = verdict.warnings.find((entry) => entry.code === 'promotion-expired' && entry.tupleId === row.id);
  assert.ok(warning, verdict.warnings.map((entry) => entry.code).join(' | '));
  assert.match(warning.message, /codex-terra-max/);
  assert.match(warning.message, /\$2\.25/);
  assert.match(warning.message, /\$4\.50/);
  assert.match(warning.message, /band 2/);

  const future = clone(expired);
  for (const tuple of future.tuples) {
    for (const source of tuple.evidence.sources ?? []) {
      if (source.rating === 'quotaCost' && source.validUntil !== undefined) source.validUntil = '2026-09-10';
    }
  }
  const futureVerdict = validateLayers({ canonical: canonicalLayer(future), now });
  assert.equal(futureVerdict.ok, true);
  assert.equal(
    futureVerdict.warnings.some((entry) => entry.code === 'promotion-expired' && entry.tupleId === row.id),
    false,
  );
});

test('shipped Gemini promotion warnings distinguish promotional and list figures', () => {
  const now = Date.parse('2026-09-07T00:00:00.000Z');
  const verdict = validateLayers({ canonical: canonicalLayer(CATALOG), now });
  assert.equal(verdict.ok, true, verdict.errors.map((error) => error.message).join(' | '));

  for (const tupleId of ['cursor-gemini-38-high', 'cursor-gemini-37-high']) {
    const warning = verdict.warnings.find((entry) => entry.code === 'promotion-expired' && entry.tupleId === tupleId);
    assert.ok(warning, verdict.warnings.map((entry) => `${entry.code}:${entry.tupleId}`).join(' | '));
    assert.notEqual(
      warning.promotionalFigure,
      warning.listFigure,
      `${tupleId}: promotional and list figures must differ`,
    );
    assert.match(warning.promotionalFigure, /\$2\.25/, `${tupleId}: the promotional figure must name $2.25`);
  }
});

test('validate refuses a promotional citation without list replacement facts', () => {
  const incomplete = clone(CATALOG);
  const row = incomplete.tuples.find((tuple) => tuple.id === 'codex-terra-max');
  const citation = row.evidence.sources.find((source) => source.rating === 'quotaCost');
  citation.validUntil = '2026-09-06';

  const verdict = validateLayers({ canonical: canonicalLayer(incomplete) });
  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.errors.some((error) => error.at.endsWith('.listFigure')),
    verdict.errors.map((error) => error.message).join(' | '),
  );
  assert.ok(
    verdict.errors.some((error) => error.at.endsWith('.listBand')),
    verdict.errors.map((error) => error.message).join(' | '),
  );
});

test('validate refuses promotion metadata outside a quotaCost citation', () => {
  const invalid = clone(CATALOG);
  const row = invalid.tuples.find((tuple) => tuple.evidence?.sources?.some((source) => source.rating === 'quality'));
  const citation = row.evidence.sources.find((source) => source.rating === 'quality');
  citation.validUntil = '2026-09-06';
  citation.listFigure = '$4.50 per 1M tokens blended';
  citation.listBand = 2;

  const verdict = validateLayers({ canonical: canonicalLayer(invalid) });
  assert.equal(verdict.ok, false);
  for (const key of ['validUntil', 'listFigure', 'listBand']) {
    assert.ok(
      verdict.errors.some((error) => error.at.endsWith(`.${key}`) && error.message.includes('quotaCost')),
      `${key}: ${verdict.errors.map((error) => error.message).join(' | ')}`,
    );
  }
});

test('the canonical-priority convention is enforced as a warning, not an error', () => {
  const duplicate = clone(CATALOG);
  duplicate.tuples[1].priority = duplicate.tuples[0].priority;
  const dup = validateLayers({ canonical: canonicalLayer(duplicate) });
  assert.equal(dup.ok, true, 'a priority collision still routes — it is a convention, not a schema rule');
  assert.ok(dup.warnings.some((w) => w.code === 'priority-duplicate'));

  // Quality must not rise as priority rises inside a harness block.
  const inverted = clone(CATALOG);
  const claudeTuples = inverted.tuples.filter((t) => t.harness === 'claude').sort((a, b) => a.priority - b.priority);
  const top = claudeTuples[0].priority;
  claudeTuples[0].priority = claudeTuples[claudeTuples.length - 1].priority;
  claudeTuples[claudeTuples.length - 1].priority = top;
  const order = validateLayers({ canonical: canonicalLayer(inverted) });
  assert.equal(order.ok, true);
  assert.ok(order.warnings.some((w) => w.code === 'priority-not-canonical'));
});

test('a merged-catalog warning names the layer whose value raised it', () => {
  // The question a reader puts to these three is "is this mine?", and without
  // the field the catalog's warning and the reader's own are the same record.
  const shipped = validateLayers({ canonical: canonicalLayer() });
  const shippedLadder = shipped.warnings.filter((w) => w.code === 'ladder-indistinguishable');
  assert.ok(shippedLadder.length, shipped.warnings.map((w) => w.code).join(' | '));
  assert.ok(
    shippedLadder.every((w) => w.layer === 'catalog'),
    shippedLadder.map((w) => w.layer).join(' | '),
  );

  // The same code from a personal overlay that collapses a rung. The case the
  // consumer measured, and the one whose verdict flips with this field.
  const rung = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 2,
        ratings: { 'claude-fable-high': { quality: 10, speed: 2, quotaCost: 10 } },
      }),
    ],
  });
  const mine = rung.warnings.find(
    (w) => w.code === 'ladder-indistinguishable' && w.tupleIds.includes('claude-fable-high'),
  );
  assert.ok(mine, rung.warnings.map((w) => `${w.code}:${w.layer}`).join(' | '));
  assert.equal(mine.layer, 'user');

  // A duplicate the overlay made, against one the catalog carries: both codes
  // are attributable, and the two answers differ.
  const collided = validateLayers({
    canonical: canonicalLayer(),
    overlays: [overlayLayer('user', { schemaVersion: 2, priority: { 'claude-fable-high': 100 } })],
  });
  const duplicate = collided.warnings.find((w) => w.code === 'priority-duplicate');
  assert.ok(duplicate, collided.warnings.map((w) => w.code).join(' | '));
  assert.equal(duplicate.layer, 'user');
  const catalogDuplicate = clone(CATALOG);
  catalogDuplicate.tuples[1].priority = catalogDuplicate.tuples[0].priority;
  assert.equal(
    validateLayers({ canonical: canonicalLayer(catalogDuplicate) }).warnings.find(
      (w) => w.code === 'priority-duplicate',
    ).layer,
    'catalog',
  );

  // `priority-not-canonical` is raised from the priorities and the quality
  // ratings together, so a layer that patched either of them is the answer.
  const inverted = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', {
        schemaVersion: 2,
        priority: { 'claude-fable-51-xhigh': 175, 'claude-fable-high': 100 },
      }),
    ],
  });
  const canonicalWarning = inverted.warnings.find((w) => w.code === 'priority-not-canonical');
  assert.ok(canonicalWarning, inverted.warnings.map((w) => w.code).join(' | '));
  assert.equal(canonicalWarning.layer, 'user');

  // Layer order IS precedence order, and the field follows it: the higher layer
  // patched the value the lower one had already moved.
  const stacked = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 2, priority: { 'claude-fable-high': 105 } }),
      overlayLayer('workspace', { schemaVersion: 2, priority: { 'claude-fable-high': 100 } }),
    ],
  });
  assert.equal(stacked.warnings.find((w) => w.code === 'priority-duplicate').layer, 'workspace');
});

test('validate reports a broken file instead of throwing — that is when it is run', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-routing-'));
  try {
    const file = path.join(dir, 'user.json');
    writeFileSync(file, '{ "schemaVersion": 1, ');
    const verdict = validate({ host: hostWith([{ id: 'user', path: file }]) });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.errors[0].code, 'overlay-invalid');
    assert.equal(verdict.errors[0].layer, 'user');
    assert.ok(verdict.errors[0].message.startsWith('not valid JSON'));

    const missing = validate({ host: hostWith([]), catalogFile: path.join(dir, 'nowhere.json') });
    assert.equal(missing.ok, false);
    assert.equal(missing.errors[0].code, 'catalog-invalid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('routed layer failures name the same layer as validate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-routing-'));
  const layer = (id, writable = false) => ({
    id,
    path: path.join(dir, `${id}.json`),
    ...(writable ? { writable: true } : {}),
  });
  const cases = [
    {
      name: 'two writable overlays',
      overlays: [layer('user', true), layer('workspace', true)],
      expected: 'host',
      expectedCode: 'overlay-invalid',
      subject: 'the host routing declaration',
    },
    {
      name: 'zero writable overlays',
      overlays: [layer('user'), layer('workspace')],
      expected: 'host',
      expectedCode: 'overlay-invalid',
      subject: 'the host routing declaration',
    },
    {
      name: 'invalid JSON overlay',
      overlays: [layer('user'), layer('workspace', true)],
      content: '{',
      expected: 'workspace',
      expectedCode: 'overlay-invalid',
      subject: 'routing layer "workspace"',
    },
    {
      name: 'unsupported overlay schema',
      overlays: [layer('user'), layer('workspace', true)],
      content: JSON.stringify({ schemaVersion: 99 }),
      expected: 'workspace',
      expectedCode: 'overlay-invalid',
      subject: 'routing layer "workspace"',
    },
    {
      name: 'missing catalog',
      overlays: [layer('workspace', true)],
      catalogFile: path.join(dir, 'missing-catalog.json'),
      expected: 'catalog',
      expectedCode: 'catalog-invalid',
      subject: 'routing layer "catalog"',
    },
  ];

  try {
    for (const scenario of cases) {
      if (scenario.content) writeFileSync(scenario.overlays.at(-1).path, scenario.content);
      const host = routedHost(scenario.overlays);
      const catalogOptions = scenario.catalogFile ? { catalogFile: scenario.catalogFile } : {};
      const verdict = validate({ host, ...catalogOptions });
      assert.equal(verdict.ok, false, scenario.name);
      assert.equal(verdict.errors[0].code, scenario.expectedCode, scenario.name);
      assert.equal(verdict.errors[0].layer, scenario.expected, scenario.name);

      await assert.rejects(
        () => routingContext(host, { strategy: 'balanced', ...catalogOptions }),
        (error) => {
          assert.equal(error.code, verdict.errors[0].code, scenario.name);
          assert.ok(error.message.includes(scenario.subject), scenario.name);
          const expectedPath =
            scenario.catalogFile ?? (scenario.expected === 'host' ? null : scenario.overlays.at(-1).path);
          if (expectedPath) assert.ok(error.message.includes(expectedPath));
          return true;
        },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an overlay that is present and unreadable stops the load — it does not become "absent"', () => {
  // Absent and broken must not look alike. A person edited that file and got
  // the syntax wrong; treating it as missing would apply a policy they believe
  // is in force, and nothing would say otherwise.
  const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-routing-'));
  try {
    const file = path.join(dir, 'user.json');
    writeFileSync(file, '{ "schemaVersion": 2, "reviewerQualityFloor": ');
    const host = hostWith([{ id: 'user', path: file }]);
    assert.throws(() => loadCatalog({ host }), GateError);
    assert.throws(() => loadCatalog({ host }), /is not valid JSON/);

    // The same file, readable again: the load goes through, so the refusal was
    // about the content and not about the path. Version 2 because a floor is a
    // value on the rating scale, and ADR-005 refuses a v1 file carrying one.
    writeFileSync(file, '{ "schemaVersion": 2, "reviewerQualityFloor": 2 }');
    assert.equal(loadCatalog({ host }).policy.qualityFloor.reviewer, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every warning carries code and message, the two fields a decision may copy', () => {
  // `warnings` in decision.schema.json is closed on `code` and `message`. A
  // warning without both would need PB-18 to translate it, and a translation
  // is where a code quietly becomes a different code.
  const doctored = clone(CATALOG);
  doctored.tuples[0].assessedAt = '2020-01-01T00:00:00.000Z';
  doctored.tuples[2].priority = doctored.tuples[1].priority;
  const verdict = validateLayers({ canonical: canonicalLayer(doctored), now: Date.parse('2026-09-05T00:00:00.000Z') });

  const codes = new Set(verdict.warnings.map((w) => w.code));
  assert.ok(codes.has('stale-rating'), 'no stale-rating warning to check');
  assert.ok(codes.has('priority-duplicate'), 'no priority-duplicate warning to check');
  for (const warning of verdict.warnings) {
    assert.equal(typeof warning.code, 'string', JSON.stringify(warning));
    assert.ok(warning.code.length, JSON.stringify(warning));
    assert.equal(typeof warning.message, 'string', JSON.stringify(warning));
    assert.ok(warning.message.length, `${warning.code}: an empty message is not a message`);
  }
});

test('a finding names the layer that wrote the key it is about', () => {
  // 03-cli and ADR-005 promise a layer id — "denied by overlay \"workspace\"" —
  // so the merge records who wrote each weight set and every allow/deny list.
  // Without that the only honest answer would be the whole stack. Under ADR-005
  // a list has as many writers as there are layers that stated one, so the
  // record is a list of rules rather than one id per key.
  const weights = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 2, reviewerQualityFloor: 3 }),
      overlayLayer('workspace', {
        schemaVersion: 1,
        weights: { economy: { quality: 20, speed: 10, quotaCost: 50, remaining: 15 } },
      }),
    ],
  });
  const weightError = weights.errors.find((e) => e.at === 'weights.economy');
  assert.ok(weightError, 'no weight-sum finding');
  assert.equal(weightError.layer, 'workspace', 'the finding must name the layer that wrote that set');

  const contradiction = validateLayers({
    canonical: canonicalLayer(),
    overlays: [
      overlayLayer('user', { schemaVersion: 1, allow: { models: ['claude-opus-5'] } }),
      overlayLayer('workspace', { schemaVersion: 1, deny: { models: ['claude-opus-5'] } }),
    ],
  });
  const denyError = contradiction.errors.find((e) => e.at === 'deny.models');
  assert.ok(denyError, 'no contradiction finding');
  assert.equal(denyError.rule, 'deny-covers-allow');
  assert.equal(denyError.layer, 'workspace', 'deny is applied last, so the deny layer is named');
  assert.ok(denyError.message.includes('"user"'), 'the message must also name where the allow came from');

  // Nobody touched `quality`, so a finding about it would name the defaults, and
  // nobody wrote a rule at all — the rule list is where a deny finding reads its
  // layer from, and an empty one is how "the defaults" is said.
  const untouched = mergeRouting({ canonical: CATALOG, overlays: [] });
  assert.equal(untouched.sources.weights.quality, DEFAULTS);
  assert.deepEqual(untouched.sources.rules, []);
  assert.equal(rulesLabel(rulesFor(untouched.sources, { rule: 'deny', kind: 'models' })), 'the defaults');
});

test('a tuple whose id is a prototype key is not patched by an overlay that never named it', () => {
  // `ratings` and `priority` are plain objects keyed by a tuple id, and
  // TUPLE_ID_RE admits `constructor` — it is lower-case, and the schema has no
  // reason to forbid it. A bare `priority[tuple.id]` on such a tuple returns
  // Object.prototype.constructor, which is not undefined, so the tuple's
  // priority silently becomes a FUNCTION and the tie-break stops being a
  // number. The overlay below names a different tuple entirely.
  const doctored = clone(CATALOG);
  doctored.tuples[0] = { ...doctored.tuples[0], id: 'constructor' };
  const merged = mergeRouting({
    canonical: doctored,
    overlays: [
      overlayLayer('user', {
        schemaVersion: 2,
        ratings: { 'codex-sol-high': { speed: 1 } },
        priority: { 'codex-sol-high': 7 },
      }),
    ],
  });

  const trap = merged.tuples.find((t) => t.id === 'constructor');
  assert.equal(typeof trap.priority, 'number', 'the prototype leaked into priority');
  assert.equal(trap.priority, doctored.tuples[0].priority, 'a tuple nobody named must keep its priority');
  assert.equal(typeof trap.ratings.quality, 'number', 'the prototype leaked into ratings');
  // The tuple that WAS named still gets its patch, so the guard did not simply
  // switch patching off.
  const named = merged.tuples.find((t) => t.id === 'codex-sol-high');
  assert.equal(named.priority, 7);
  assert.equal(named.ratings.speed, 1);
});

// --- parity: the hand-written grammar and the schema are one grammar ----------

test('the hand-written grammar agrees with the JSON Schema on the same documents', () => {
  // Production has no ajv. The corpus below is deliberately the same set of
  // mutations the refusal checks above use: what those prove is refused, this
  // one proves is refused for the SAME reason the schema would refuse it.
  const catalogDocs = [
    CATALOG,
    { ...clone(CATALOG), schemaVersion: 1 },
    { ...clone(CATALOG), updated: '2026-09-05' },
    { ...clone(CATALOG), notes: 'hello' },
    { schemaVersion: 2, updated: CATALOG.updated, tuples: [] },
  ];
  for (const mutate of [
    (c) => {
      c.tuples[0].ratings.quality = 11;
    },
    (c) => {
      c.tuples[0].ratings.speed = 2.5;
    },
    (c) => {
      c.tuples[0].roles = ['architect'];
    },
    (c) => {
      c.tuples[0].roles = [];
    },
    (c) => {
      c.tuples[0].billing = 'invoice';
    },
    (c) => {
      c.tuples[0].prices.inputPerMTok = -1;
    },
    (c) => {
      delete c.tuples[0].prices.outputPerMTok;
    },
    (c) => {
      c.tuples[0].source = '';
    },
    (c) => {
      c.tuples[0].id = 'Not An Id';
    },
    (c) => {
      c.tuples[0].harness = 'Claude';
    },
    (c) => {
      c.tuples[0].effort = '';
    },
    (c) => {
      c.tuples[0].roleRatings = { architect: { quality: 3 } };
    },
    (c) => {
      c.tuples[0].roleRatings = { reviewer: {} };
    },
    (c) => {
      delete c.tuples[0].assessedAt;
    },
    // PB-29: the object form of `evidence`. The string form stays lawful, and
    // both descriptions of the object form have to refuse the same documents.
    (c) => {
      c.tuples[0].evidence = 'a bare string is still the v1 shape';
    },
    (c) => {
      c.tuples[0].evidence = { text: '' };
    },
    (c) => {
      c.tuples[0].evidence = { sources: [] };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', sources: [] };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', hypothesis: [] };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', hypothesis: ['latency'] };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', hypothesis: ['speed', 'speed'] };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', interpolatedFrom: 'Not An Id' };
    },
    (c) => {
      c.tuples[0].evidence = { text: 'x', somethingElse: 1 };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          {
            rating: 'quality',
            basis: 'b',
            version: 'v',
            agentHarness: 'h',
            figure: 'f',
            url: 'u',
            date: '2026-09-06',
            extra: true,
          },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          { rating: 'latency', basis: 'b', version: 'v', agentHarness: 'h', figure: 'f', url: 'u', date: '2026-09-06' },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          { rating: 'quality', basis: 'b', version: '', agentHarness: 'h', figure: 'f', url: 'u', date: '2026-09-06' },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          { rating: 'quality', basis: 'b', version: 'v', agentHarness: 'h', figure: 'f', url: 'u', date: '06-09-2026' },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          {
            rating: 'quality',
            basis: 'b',
            version: 'v',
            agentHarness: 'h',
            figure: 'f',
            url: 'u',
            date: '2026-09-06',
            validUntil: '2026-09-06',
            listFigure: '$4.50',
            listBand: 2,
          },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [
          {
            rating: 'quotaCost',
            basis: 'b',
            version: 'v',
            agentHarness: 'h',
            figure: 'f',
            url: 'u',
            date: '2026-09-06',
            validUntil: '2026-09-06',
          },
        ],
      };
    },
    (c) => {
      c.tuples[0].evidence = {
        text: 'x',
        sources: [{ rating: 'quality', basis: 'b', version: 'v', agentHarness: 'h', figure: 'f', url: 'u' }],
      };
    },
  ]) {
    const doc = clone(CATALOG);
    mutate(doc);
    catalogDocs.push(doc);
  }

  for (const [i, doc] of catalogDocs.entries()) {
    const bySchema = ajvCatalog(doc) === true;
    const byHand = checkCatalogShape(doc).length === 0;
    assert.equal(
      byHand,
      bySchema,
      `catalog document ${i}: schema says ${bySchema}, the hand-written grammar says ${byHand} ` +
        `(${ajv.errorsText(ajvCatalog.errors)})`,
    );
  }

  const overlayDocs = [
    { schemaVersion: 1 },
    { schemaVersion: 1, note: 'a person wrote this' },
    { schemaVersion: 1, weights: { balanced: { quality: 50, speed: 20, quotaCost: 15, remaining: 15 } } },
    { schemaVersion: 1, allow: { harnesses: ['claude'] }, deny: { models: ['claude-opus-5'] } },
    { schemaVersion: 2, ratings: { 'codex-sol-high': { speed: 8 } }, priority: { 'codex-sol-high': 5 } },
    // ADR-005's version rule, in the corpus so BOTH descriptions of it are
    // checked: the hand-written grammar refuses it at `schemaVersion`, and the
    // schema's `allOf` must refuse the same document. Without this row the
    // schema half was unchecked — a mutation of that `allOf` left the run green.
    { schemaVersion: 1, ratings: { 'codex-sol-high': { speed: 8 } } },
    { schemaVersion: 1, ratings: {} },
    // The floor keys are on the same scale as `ratings` and are refused the same
    // way: `reviewerQualityFloor: 5` meant the TOP band of five and would read
    // as half way up ten, lowering a person's reviewer floor without a word.
    { schemaVersion: 1, reviewerQualityFloor: 5 },
    { schemaVersion: 1, qualityFloor: { reviewer: 5 } },
    { schemaVersion: 1, qualityFloor: { worker: 3, reviewer: 5 }, deny: { harnesses: ['cursor'] } },
    {
      schemaVersion: 2,
      qualityFloor: { approver: 7 },
      deny: { byRole: { approver: { harnesses: ['codex'] } } },
    },
    // ADR-005's pace, default and account blocks belong to the same parity
    // corpus: each has one lawful document and one document the two shapes must
    // reject together.
    { schemaVersion: 1, balance: { band: 5, spendUnit: 5 } },
    { schemaVersion: 1, balance: { band: 'wide' } },
    { schemaVersion: 1, nearLimit: { usedPercent: 80, underspend: -15 } },
    { schemaVersion: 1, nearLimit: { usedPercent: 101 } },
    { schemaVersion: 1, nearLimit: { excludeAtUsedPercent: 95 } },
    { schemaVersion: 1, nearLimit: { excludeAtUsedPercent: -1 } },
    { schemaVersion: 1, defaults: { strategy: 'balance' } },
    { schemaVersion: 1, defaults: { strategy: 'auto' } },
    { schemaVersion: 1, account: { cursor: { plan: 'example-ultra' } } },
    { schemaVersion: 1, account: { cursor: { plan: '' } } },
    { schemaVersion: 2, account: { codex: { capacity: { weekly: 4 } } } },
    { schemaVersion: 2, account: { codex: { capacity: { weekly: 1e9 } } } },
    { schemaVersion: 2, account: { codex: { capacity: { weekly: 1e307 } } } },
    { schemaVersion: 2, account: { codex: { capacity: { weekly: 0 } } } },
    { schemaVersion: 2, account: { codex: { capacity: { weekly: -1 } } } },
    { schemaVersion: 2, account: { codex: { capacity: { yearly: 2 } } } },
    { schemaVersion: 2, account: { codex: { capacity: {} } } },
    // PB-162's ceiling belongs to the same corpus. Zero is LAWFUL — it is a
    // person saying "never this harness" — and both shapes have to accept it,
    // which a corpus of refusals alone would not prove.
    { schemaVersion: 1, caps: { liveParticipants: { codex: 2 } } },
    { schemaVersion: 1, caps: { liveParticipants: { codex: 0 } } },
    { schemaVersion: 1, caps: { liveParticipants: { codex: -1 } } },
    { schemaVersion: 1, caps: { liveParticipants: { codex: 1.5 } } },
    { schemaVersion: 1, caps: { liveParticipants: { 'Codex Plus': 2 } } },
    { schemaVersion: 1, caps: { liveParticipants: {} } },
    { schemaVersion: 1, caps: { liveSessions: { codex: 2 } } },
    { schemaVersion: 1, payg: { allow: true } },
    { schemaVersion: 3 },
    { schemaVersion: 1, weight: {} },
    { schemaVersion: 1, weights: { thorough: { quality: 25, speed: 25, quotaCost: 25, remaining: 25 } } },
    { schemaVersion: 1, weights: { speed: { quality: 50, speed: 50 } } },
    { schemaVersion: 1, weights: { speed: { quality: 150, speed: 0, quotaCost: 0, remaining: 0 } } },
    { schemaVersion: 2, reviewerQualityFloor: 11 },
    { schemaVersion: 2, reviewerQualityFloor: 2.5 },
    { schemaVersion: 1, deny: {} },
    { schemaVersion: 1, deny: { models: [] } },
    { schemaVersion: 1, deny: { models: ['claude-opus-5', 'claude-opus-5'] } },
    { schemaVersion: 1, deny: { providers: ['x'] } },
    { schemaVersion: 1, payg: { allow: 'yes' } },
    { schemaVersion: 1, payg: { enabled: true } },
    { schemaVersion: 2, ratings: {} },
    { schemaVersion: 2, ratings: { 'codex-sol-high': {} } },
    { schemaVersion: 2, ratings: { 'Codex Sol': { quality: 6 } } },
    { schemaVersion: 1, priority: { 'codex-sol-high': -1 } },
    { schemaVersion: 1, penalties: { unknownAvailability: -1 } },
    { schemaVersion: 1, penalties: { unknown: 1 } },
    { schemaVersion: 1, bonuses: { reviewerDiversity: 5 } },
    { schemaVersion: 1, bonuses: { somethingElse: 5 } },
  ];
  for (const [i, doc] of overlayDocs.entries()) {
    const bySchema = ajvOverlay(doc) === true;
    const byHand = checkOverlayShape(doc).length === 0;
    assert.equal(
      byHand,
      bySchema,
      `overlay document ${i}: schema says ${bySchema}, the hand-written grammar says ${byHand} ` +
        `(${ajv.errorsText(ajvOverlay.errors)})`,
    );
  }
});

test('the documented example overlay is a document the mechanism accepts', () => {
  // The guide hands a person a file to copy. A copyable example that does not
  // validate is worse than none: they would learn the shape from a broken one.
  const guide = readFileSync(path.join(ROOT, 'docs', 'guides', 'model-routing.md'), 'utf8');
  const blocks = [...guide.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length, 'the guide carries no JSON example');
  const examples = blocks.map((b) => JSON.parse(b)).filter((d) => d.schemaVersion === 2 && !d.tuples);
  assert.ok(examples.length, 'the guide carries no overlay example');
  for (const doc of examples) {
    assert.equal(ajvOverlay(doc), true, ajv.errorsText(ajvOverlay.errors));
    const verdict = validateLayers({ canonical: canonicalLayer(), overlays: [overlayLayer('workspace', doc)] });
    assert.deepEqual(verdict.errors, [], 'the example overlay does not survive validate');
  }
});

test('overlays cannot widen assessed roles through a roles field or rating patch', () => {
  const tuple = CATALOG.tuples.find((row) => row.id === 'codex-gpt6-luna-high');
  assert.deepEqual(tuple.roles, ['worker']);
  for (const fields of [
    { roles: { [tuple.id]: ['worker', 'approver'] } },
    { ratings: { [tuple.id]: { roles: ['worker', 'approver'] } } },
  ]) {
    const document = { schemaVersion: 2, ...fields };
    assert.equal(ajvOverlay(document), false);
    assert.ok(checkOverlayShape(document).length > 0);
    assert.equal(
      validateLayers({ canonical: canonicalLayer(), overlays: [overlayLayer('workspace', document)] }).ok,
      false,
    );
    const merged = mergeRouting({ canonical: CATALOG, overlays: [overlayLayer('workspace', document)] });
    assert.deepEqual(merged.tuples.find((row) => row.id === tuple.id).roles, ['worker']);
  }
});

test('the package ships the catalog', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  assert.ok(pkg.files.includes('models'), 'models/ is not in package.json files — the catalog would not ship');
  assert.ok(CATALOG_FILE.endsWith(path.join('models', 'catalog.json')));
});

// --- the writable layer -------------------------------------------------------

test('exactly one routing layer is writable, and the refusal names the layers', () => {
  // ADR-005 decision 6: the workspace overlay is state, so one layer — and only
  // one — is the file the tool writes. The check is at the DECLARATION, not at
  // the write: a person who learns their host names no writable layer from
  // `models strategy --set` learns it after making the edit it refuses to keep.
  //
  // Mutation probe: drop the count check in `readLayers` and both refusals below
  // stop being refusals.
  const box = mkdtempSync(path.join(tmpdir(), 'promptobus-routing-'));
  const layer = (id, writable) => ({ id, path: path.join(box, `${id}.json`), ...(writable ? { writable } : {}) });

  const one = readLayers(hostWith([layer('user'), layer('workspace', true)]), { catalogFile: CATALOG_FILE });
  assert.deepEqual(
    one.overlays.map((o) => [o.id, o.writable]),
    [
      ['user', false],
      ['workspace', true],
    ],
  );

  // The stand-in above marks the last layer, so the "none" case is built by hand.
  const raw = (overlays) => ({ routingPaths: () => ({ cacheFile: 'unused', overlays }) });
  assert.throws(
    () => readLayers(raw([layer('user'), layer('workspace')]), { catalogFile: CATALOG_FILE }),
    (e) => /none of them is writable/.test(e.message) && /user, workspace/.test(e.message),
  );
  assert.throws(
    () => readLayers(raw([layer('user', true), layer('workspace', true)]), { catalogFile: CATALOG_FILE }),
    (e) => /2 writable routing layers/.test(e.message) && /user, workspace/.test(e.message),
  );

  // A host that declares no layer declares nothing to write, and that is lawful:
  // it is what a consumer with no overlays has.
  assert.deepEqual(readLayers(raw([]), { catalogFile: CATALOG_FILE }).overlays, []);
});

test('`validate` reports a bad writable declaration as a finding, not as a throw', () => {
  // `readLayers` refuses; this call is the one a person makes when something is
  // wrong, so it must answer rather than throw — otherwise `models validate`
  // would say the stack holds while `models` refused to run on it.
  const raw = (overlays) => ({ routingPaths: () => ({ cacheFile: 'unused', overlays }) });
  const layer = (id, writable) => ({ id, path: `/layers/${id}.json`, ...(writable ? { writable } : {}) });

  const none = validate({ host: raw([layer('user'), layer('workspace')]), catalogFile: CATALOG_FILE });
  assert.equal(none.ok, false);
  assert.deepEqual(
    none.errors.map((e) => [e.code, e.layer]),
    [['overlay-invalid', 'host']],
  );
  assert.match(none.errors[0].message, /no declared layer is writable \(user, workspace\)/);
  assert.deepEqual(
    none.layers.map((l) => l.writable),
    [false, false, false],
    'the layers are still reported, so a person sees the stack the finding is about',
  );

  const two = validate({ host: raw([layer('user', true), layer('workspace', true)]), catalogFile: CATALOG_FILE });
  assert.equal(two.ok, false);
  assert.match(two.errors[0].message, /2 layers are writable \(user, workspace\)/);

  const one = validate({ host: raw([layer('user'), layer('workspace', true)]), catalogFile: CATALOG_FILE });
  assert.equal(one.ok, true, JSON.stringify(one.errors));
  assert.deepEqual(
    one.layers.map((l) => [l.id, l.writable]),
    [
      ['catalog', false],
      ['user', false],
      ['workspace', true],
    ],
  );
});

test('a reporter cannot route to the worker-only OpenCode tuple through a ratings overlay', () => {
  const id = 'opencode-minimax-m3';
  const policy = mergeRouting({
    canonical: CATALOG,
    overlays: [
      overlayLayer('workspace', {
        schemaVersion: 2,
        qualityFloor: { reviewer: 1 },
        ratings: { [id]: { quality: 10 } },
      }),
    ],
  });
  assert.equal(policy.tuples.find((tuple) => tuple.id === id).ratings.quality, 10);
  assert.equal(policy.policy.qualityFloor.reviewer, 1);
  const takenAt = '2026-11-20T00:00:00.000Z';
  const opencode = cacheRouting.snapshotEntry({ state: 'available', checkedAt: takenAt, source: 'cache' });
  const decision = resolverRouting.resolve({
    policy,
    role: 'reviewer',
    strategy: 'quality',
    snapshot: { schemaVersion: 2, takenAt, harnesses: { opencode } },
    now: Date.parse(takenAt),
  });
  assert.equal(decision.candidates.find((candidate) => candidate.tupleId === id).excluded.code, 'role-not-allowed');
});
