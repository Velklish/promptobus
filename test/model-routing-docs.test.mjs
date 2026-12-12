import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { REGISTRY } from '../lib/drivers.js';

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

const section = (text, heading) => text.split(heading)[1]?.split(/\n#+ /)[0] ?? '';
const registryPassages = [
  glossary.match(/^\| harness \|.*$/m)?.[0],
  roadmap.match(/^2\. \*\*.*harnesses in one CLI\..*$/m)?.[0],
  drivers.match(/The CLI registry contains [\s\S]*?\. This is a source inventory/)?.[0],
];
test('routing docs: current harness inventories match the registry', () => {
  for (const passage of registryPassages)
    assert.deepEqual(
      [...passage.matchAll(/`([a-z]+)`/g)].map((m) => m[1]),
      Object.keys(REGISTRY.drivers),
    );
});
test('routing skill and reference require evidence, permission and deliberate changes', () => {
  for (const doc of [guide, cli, orchestrate]) {
    assert.match(doc, /--prefer/);
    assert.match(doc, /--allow-payg/);
    assert.match(doc, /feedback/);
    assert.doesNotMatch(doc, /models strategy|models calibrate/);
  }
  assert.match(cli, /New records omit both historical fields/);
  assert.match(guide, /cannot add another vote/);
  assert.match(guide, /separates cached inventory, usage and exhaustion/);
  assert.match(adr, /90 days/);
  assert.match(guide, /without linked feedback/);
  assert.match(guide, /declared routed step inherits the restrictions on its catalog role/);
  assert.match(cli, /declared routed step with a catalog role/);
});
test('routing docs: consumer validation uses exported entries', () => {
  const entries = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).exports;
  for (const doc of [guide, cli]) {
    for (const [name, entry] of [
      ['routingDiagnosis', 'integration'],
      ['runPromptobus', 'cli'],
    ]) {
      assert.ok(entries['./' + entry]);
      assert.ok(doc.includes('`' + name + '` from `promptobus/' + entry + '`'));
    }
    assert.ok(doc.includes("await runPromptobus(['models', 'validate'], { host })"));
  }
});
const inventory = section(guide, '**The inventory is not a binary listing.**');
const lateLimit = guide;
const telemetry = section(guide, '### Participant telemetry: the collecting half');
const cacheGuide = section(guide, '### The availability cache: the first disk boundary of routing');
test('routing docs: expiry retains dated cache readings without confirming availability', () => {
  assert.match(cacheGuide, /returns `unknown` \/ `stale_cache`/);
  assert.match(cacheGuide, /retains the last model inventory and window readings/);
  assert.match(cacheGuide, /original `checkedAt` timestamps.*original age.*labels\s+their source `cache`, not `probe`/);
  assert.match(cacheGuide, /not fresh telemetry or confirmation of\s+current availability/);
  assert.match(cacheGuide, /`checkedAt` in\s+`cache.json`.*`models --refresh` to request a new reading/);
});

test('routing docs: Codex duration selects a kind before the snapshot and display', () => {
  assert.match(
    glossary,
    /^\| window \|.*Codex selects the kind from source duration.*seven days or longer.*`weekly`.*shorter positive duration.*`session`.*\|/m,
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

test('routing docs: Claude inventory includes IDs and aliases without inventing a client default', () => {
  assert.match(inventory, /full (?:model )?IDs/i);
  assert.match(inventory, /aliases/);
  assert.match(inventory, /default does not establish a client preference/);
  assert.match(guide, /models history --no-probe/);
  assert.match(guide, /environmentHostId/);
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
