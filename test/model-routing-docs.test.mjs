import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { REGISTRY } from '../lib/drivers.js';
import { CATALOG_FILE, mergeRouting } from '../lib/model-routing/catalog.js';
import { resolve } from '../lib/model-routing/resolver.js';

const guide = readFileSync(new URL('../docs/guides/model-routing.md', import.meta.url), 'utf8');
const cli = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
const glossary = readFileSync(new URL('../docs/GLOSSARY.md', import.meta.url), 'utf8');
const roadmap = readFileSync(new URL('../docs/ROADMAP.md', import.meta.url), 'utf8');
const drivers = readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8');
const adr = readFileSync(
  new URL('../docs/adr/adr-005-ten-point-scale-absolute-bands-calibrate.md', import.meta.url),
  'utf8',
);
const orchestrate = readFileSync(new URL('../skills/orchestrate/SKILL.md', import.meta.url), 'utf8');
const warningSchema = JSON.parse(
  readFileSync(new URL('../schemas/model-routing/decision.schema.json', import.meta.url), 'utf8'),
).properties.warnings.items;

test('routing skill: balance and calibration are conditional and writes require consent', () => {
  assert.ok(
    orchestrate.includes(
      'not a general default. Propose it for a long run across subscriptions or when an account runs short',
    ),
  );
  assert.ok(orchestrate.includes('when experience contradicts a pick or after a long series on one harness'));
  assert.ok(orchestrate.includes('`--yes` records prior consent; it cannot replace asking'));
});

const roleRule = guide.split('## Routed roles and the schema boundary')[1]?.split('## The layers')[0] ?? '';
const inventory = guide.split('**The inventory is not a binary listing.**')[1]?.split('**Where the tier')[0] ?? '';
const telemetry = guide.split('### Participant telemetry: the collecting half')[1]?.split('### ', 1)[0] ?? '';
const unknownRole = cli.match(/^\| `role-unknown` \| ([^\n]+)/m)?.[1] ?? '';
const warningGuide = guide.match(/^Warnings carry .*$/m)?.[0] ?? '';
const warningCli = cli.match(/^A finding carries .*$/m)?.[0] ?? '';
const lateLimit =
  guide.split('It RETURNS the line to append to the refusal')[1]?.split('It has to be called from HERE')[0] ?? '';
const optionalWarnings = Object.keys(warningSchema.properties).filter(
  (field) => !warningSchema.required.includes(field),
);
const fieldsIn = (text) => [...(text ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort();
const section = (text, heading) => text.split(`\n${heading}\n`)[1]?.split(/\n#{1,6} /, 1)[0] ?? '';

const harnesses = Object.keys(REGISTRY.drivers);
const { tuples } = JSON.parse(readFileSync(new URL('../models/catalog.json', import.meta.url), 'utf8'));
const bases = tuples.filter((tuple) => !tuple.evidence?.interpolatedFrom);
const qualityHypotheses = bases.filter((tuple) => tuple.evidence?.hypothesis?.includes('quality'));
const catalogOrder = [...new Set([...tuples].sort((a, b) => a.priority - b.priority).map((tuple) => tuple.harness))];
const documentedHarnesses = (text) => [...text.matchAll(/`([a-z]+)`/g)].map((match) => match[1]);
const registryPassages = [
  glossary.match(/^\| harness \|.*$/m)?.[0] ?? '',
  roadmap.match(/^2\. \*\*.*harnesses in one CLI\..*$/m)?.[0] ?? '',
  drivers.match(/The CLI registry contains [\s\S]*?\. This is a source inventory/)?.[0] ?? '',
];
const canonicalPriority = section(guide, '### Canonical priority').match(/^- tuples are grouped.*$/m)?.[0] ?? '';
test('routing docs: current harness and catalog inventories match their sources', () => {
  for (const text of registryPassages) assert.deepEqual(documentedHarnesses(text), harnesses);
  assert.deepEqual(documentedHarnesses(canonicalPriority), catalogOrder);
  assert.deepEqual(catalogOrder, harnesses);
  assert.ok(roadmap.includes(`${tuples.length} rated tuples`));
  assert.ok(section(guide, '## The catalog file').includes(`${tuples.length} rated tuples`));
  assert.ok(
    guide.includes(
      `Of the ${bases.length} base rows (rows without \`evidence.interpolatedFrom\`), ${qualityHypotheses.length} carry a \`quality\` hypothesis`,
    ),
  );
});

const { exports: packageExports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const validationRef = section(cli, '### Catalog and overlays');
const validationGuide = guide.match(/^Validate a policy layer .*$/m)?.[0] ?? '';
const internalValidator = section(guide, '### Validate: what a catalog or an overlay is refused for');
const supportedValidation = (text) => {
  const imports = [...text.matchAll(/import `([^`]+)` from `promptobus(\/[^`]+)`/g)];
  return (
    imports.length === 2 &&
    imports.every(([, , specifier]) => Object.hasOwn(packageExports, `.${specifier}`)) &&
    imports.some(([, name, specifier]) => name === 'routingDiagnosis' && specifier === '/integration') &&
    imports.some(([, name, specifier]) => name === 'runPromptobus' && specifier === '/cli') &&
    text.includes('await routingDiagnosis(host)') &&
    text.includes("await runPromptobus(['models', 'validate'], { host })")
  );
};
test('routing docs: consumer validation uses exported entries, not internal helpers', () => {
  assert.ok([validationRef, validationGuide].every(supportedValidation));
  assert.ok(
    [validationRef, internalValidator].every(
      (text) =>
        /internal implementation\s+details, not package entry points/.test(text) &&
        ['loadCatalog', 'validate', 'validateLayers'].every((name) => text.includes(`\`${name}`)),
    ),
  );
  assert.match(validationGuide, /does not export a pure validator/);
  assert.match(validationRef, /no exported pure validator/);
  assert.doesNotMatch(
    guide + cli,
    /so a consumer can check a policy layer|own can check that layer without a subprocess/,
  );
});

const cacheGuide = section(guide, '### The availability cache: the first disk boundary of routing');
test('routing docs: expiry retains dated cache readings without confirming availability', () => {
  assert.match(cacheGuide, /returns `unknown` \/ `stale_cache`/);
  assert.match(cacheGuide, /retains the last model inventory and window readings/);
  assert.match(cacheGuide, /original `checkedAt` timestamps.*original age.*labels\s+their source `cache`, not `probe`/);
  assert.match(cacheGuide, /not fresh telemetry or confirmation of\s+current availability/);
  assert.match(cacheGuide, /`windowsExpiry` is diagnostic only/);
  assert.match(
    cacheGuide,
    /If the resolver has no usable remaining reading, that\s+timestamp lets `unknown-remaining`/,
  );
  assert.doesNotMatch(cacheGuide, /carries nothing of\s+the entry but its `checkedAt`/);
});

const routingCommands = section(cli, '### Commands');
const telemetryRef = section(cli, '### Participant telemetry');
test('routing docs: descriptive telemetry readers are separate from confirmed rating writes', () => {
  assert.match(
    routingCommands,
    /`stats` reads local telemetry for its run report; `models` reads it for the record count and file size in text output, not in `--json`/,
  );
  assert.match(routingCommands, /`models calibrate` .* proposes `speed` and `quotaCost` ratings, never `quality`/);
  assert.match(
    routingCommands,
    /A proposal does not change any overlay\. Only `--write` with confirmation applies the proposed `ratings` to the `user` overlay/,
  );
  assert.match(routingCommands, /Without a terminal it refuses unless `--yes` is also given/);
  assert.match(telemetryRef, /Read paths are `stats`, the text count line of `models`/);
  assert.doesNotMatch(routingCommands + telemetryRef, /the only command that reads those records|The reading half is/);
});

test('routing docs: Codex duration selects a kind before the snapshot and display', () => {
  assert.match(
    glossary,
    /^\| window \|.*Codex selects the kind from source duration.*seven days or longer.*`weekly`.*shorter positive duration.*`session`.*\|/m,
  );
  assert.match(
    adr,
    /\*\*6\. The snapshot\*\*.*Codex adapter chooses that name from source duration.*seven days or longer.*`weekly`.*shorter positive duration.*`session`/,
  );
  assert.match(
    cli,
    /^A `kind` is a name.*Codex adapter selects its kind from source duration before writing the snapshot/m,
  );
  assert.match(guide, /The length determines `kind`: seven days or longer is `weekly`/);
});

test('routing docs: late-limit marks are read and clearable', () => {
  assert.match(lateLimit, /preflight reads this cache mark on the next routing decision/);
  assert.match(lateLimit, /A mark with a readable\s+reset expires at its reset time/);
  assert.match(lateLimit, /`promptobus models --clear-exhausted <harness>` clears a\s+reset-less mark\./);
});

test('routing docs: Claude inventory includes IDs, aliases and default at the binary version', () => {
  assert.match(inventory, /full (?:model )?IDs/i);
  assert.match(inventory, /aliases/);
  assert.match(inventory, /default\s+model/);
  assert.match(
    inventory,
    /The static inventory is independent of the binary's version label;\s+actual CLI\/API unavailable-model errors remain authoritative\./,
  );
  assert.doesNotMatch(inventory, /inventory reported here is the driver's own\s+alias set/);
});

test('routing docs: telemetry includes generations and explicit unrouted models', () => {
  assert.match(telemetry, /one JSON Lines record per harness generation/);
  assert.match(telemetry, /closed generation/);
  assert.match(telemetry, /unrouted/);
  assert.match(telemetry, /--model/);
  assert.doesNotMatch(telemetry, /one JSON Lines record per routed participant|one row per participant run/);
});

test('routing docs: declared routed steps map to catalog roles', () => {
  assert.match(roleRule, /declared routed step/);
  assert.match(roleRule, /catalog role/);
  assert.match(unknownRole, /declared routed step/);
  assert.match(unknownRole, /catalog role/);
});

test('routing docs: named role overrides retain automatic roles and overlay prohibition', () => {
  assert.ok(
    [guide, cli, orchestrate].every(
      (text) =>
        text.includes('role-not-rated-named') &&
        /[Uu]nnamed routing/.test(text) &&
        /[Oo]verlays (?:still )?cannot widen/.test(text) &&
        /before (?:policy|filtering)/.test(text) &&
        /subscription exhaustion/.test(text) &&
        /PAYG/.test(text),
    ),
  );
});

test('routing docs: decision warnings include schema optional fields', () => {
  assert.deepEqual(
    fieldsIn(warningGuide.match(/Warnings carry required (.*?);/)?.[1]),
    [...warningSchema.required].sort(),
  );
  assert.deepEqual(
    fieldsIn(warningGuide.match(/decision schema also permits optional (.*?) on a `near-limit` warning/)?.[1]),
    [...optionalWarnings].sort(),
  );
  assert.deepEqual(
    fieldsIn(warningCli.match(/A decision warning requires (.*?);/)?.[1]),
    [...warningSchema.required].sort(),
  );
  assert.deepEqual(
    fieldsIn(warningCli.match(/optional (.*?) carry the near-limit snapshot facts/)?.[1]),
    [...optionalWarnings].sort(),
  );
});

const fixtureDoc = readFileSync(new URL('./fixtures/model-routing/README.md', import.meta.url), 'utf8');
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/model-routing/${name}.json`, import.meta.url), 'utf8'));
const clock = Date.parse('2026-09-05T09:00:12.000Z');
const goldenCatalog = fixture('catalog');
const balanceCatalog = fixture('balance-catalog');

function fixtureDecision(catalog, snapshot, strategy) {
  const policy = mergeRouting({ canonical: catalog, overlays: [], now: clock });
  policy.layers = [{ id: 'catalog', path: CATALOG_FILE, present: true }];
  return resolve({
    role: 'worker',
    strategy,
    constraints: {},
    policy,
    snapshot,
    liveParticipants: [],
    now: clock,
    strategyCommands: { economy: 'promptobus models strategy --set economy' },
  });
}

const golden = fixtureDecision(goldenCatalog, fixture('snapshot'), 'balanced');
const balanceSnapshot = fixture('balance-snapshot');
const balancedPair = fixtureDecision(balanceCatalog, balanceSnapshot, 'balanced');
const balancePair = fixtureDecision(balanceCatalog, balanceSnapshot, 'balance');
const candidate = (decision, id) => decision.candidates.find((row) => row.tupleId === id);
const signed = (number) => `${number < 0 ? '−' : '+'}${Math.abs(number).toFixed(2)}`;
const goldenSummary = fixtureDoc.match(
  /That gives `example-quick` (\d+(?:\.\d+)?), `other-steady` (\d+(?:\.\d+)?) \((\d+(?:\.\d+)?) − (\d+(?:\.\d+)?) for unknown availability\), and `example-deep-high` (\d+(?:\.\d+)?)\./,
);
const balancedChoice = fixtureDoc.match(/`balanced` picks `([^`]+)` at (\d+(?:\.\d+)?) —/);
const balanceChoice = fixtureDoc.match(/`balance` picks `([^`]+)` at (\d+(?:\.\d+)?),/);

test('routing fixture docs: the rating formula uses the ten-point scale', () => {
  assert.match(fixtureDoc, /1–10 scale/);
  assert.match(fixtureDoc, /\(r − 1\) \/ 9 × 100/);
  assert.match(fixtureDoc, /\(10 − r\) \/ 9 × 100/);
  assert.match(fixtureDoc, /5 × \(quotaCost − 1\) \/ 9/);
  assert.doesNotMatch(fixtureDoc, /1–5 scale|\(5 − r\) \/ 4|\(quotaCost − 1\) \/ 4/);
});

test('routing fixture docs: golden scores match the resolver', () => {
  assert.notEqual(goldenSummary, null);
  assert.equal(Number(goldenSummary[1]), candidate(golden, 'example-quick').score.total);
  assert.equal(Number(goldenSummary[2]), candidate(golden, 'other-steady').score.total);
  assert.equal(Number(goldenSummary[3]), candidate(golden, 'other-steady').score.base);
  assert.equal(
    Number(goldenSummary[4]),
    candidate(golden, 'other-steady').score.base - candidate(golden, 'other-steady').score.total,
  );
  assert.equal(Number(goldenSummary[3]) - Number(goldenSummary[4]), Number(goldenSummary[2]));
  assert.equal(Number(goldenSummary[5]), candidate(golden, 'example-deep-high').score.total);
});

test('routing fixture docs: balance penalties and effective pace match the resolver', () => {
  assert.ok(
    balancePair.candidates
      .filter((row) => row.pace?.eligible)
      .every((row) => {
        const rating = balanceCatalog.tuples.find((tuple) => tuple.id === row.tupleId).ratings.quotaCost;
        return fixtureDoc.includes(
          `| \`${row.tupleId}\` | ${rating} | ${row.pace.spendPenalty.toFixed(2)} | ${signed(row.pace.effective)} |`,
        );
      }),
  );
});

test('routing fixture docs: balanced and balance choices match the resolver', () => {
  assert.notEqual(balancedChoice, null);
  assert.notEqual(balanceChoice, null);
  assert.equal(balancedChoice[1], balancedPair.chosen.tupleId);
  assert.equal(Number(balancedChoice[2]), candidate(balancedPair, balancedChoice[1]).score.total);
  assert.equal(balanceChoice[1], balancePair.chosen.tupleId);
  assert.equal(Number(balanceChoice[2]), candidate(balancePair, balanceChoice[1]).score.total);
});

test('routing fixture docs: the models command comparison is implemented', () => {
  assert.match(fixtureDoc, /The command check \(`test\/model-routing\.test\.mjs`\) runs the real command/);
  assert.doesNotMatch(fixtureDoc, /pending until the `models` command exists/);
});

const spendPenalty = (quotaCost) => {
  const catalog = structuredClone(balanceCatalog);
  catalog.tuples.find((tuple) => tuple.id === 'claude-opus').ratings.quotaCost = quotaCost;
  return candidate(fixtureDecision(catalog, balanceSnapshot, 'balance'), 'claude-opus').pace.spendPenalty;
};

test('routing CLI docs: quotaCost 1, 5 and 10 use resolver penalties', () => {
  assert.ok(
    cli.includes(
      `\`quotaCost\` 1, 5 and 10 give up ${spendPenalty(1)}, ${spendPenalty(5)} and ${spendPenalty(10)} percentage points`,
    ),
  );
  assert.doesNotMatch(cli, /quotaCost` of 5 gives up exactly one band/);
});
