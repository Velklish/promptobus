import assert from 'node:assert/strict';
// Gate: tracked Markdown links resolve without task dependencies or delivery misses.
// What it covers: guides/contributing.md § Documentation links.
import './home.mjs';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_SKILLS_REL, CODEX_SKILLS_REL, CURSOR_SKILLS_REL } from '../lib/drivers.js';
import { packageSkills } from '../lib/install.js';
import {
  INSTALL_LAYOUT,
  anchorsOf,
  audit,
  classifyHttpStatus,
  classifyTransportFailure,
  collect,
  isConsumerDoc,
  packedPaths,
  skillFiles,
  uniqueSlugs,
} from '../scripts/docs-links.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function ctxFor(docs, over = {}) {
  return {
    root: ROOT,
    tracked: new Set(over.tracked ?? docs.map((doc) => doc.rel)),
    packed: new Set(over.packed ?? []),
    skills: over.skills ?? [],
    installed: new Set(over.installed ?? []),
  };
}

const live = audit(ROOT);
process.stdout.write(`docs-links: ${live.files} files, ${live.links} links, ${live.external} external\n`);

test('the inventory names files and links', () =>
  assert.ok(live.files > 0 && live.links > 0, `${live.files} files, ${live.links} links`));

test('an empty inventory is a failure', () => {
  const none = collect([], ctxFor([]));
  const quiet = collect([{ rel: 'README.md', text: 'No links here.\n' }], ctxFor([{ rel: 'README.md' }]));
  assert.ok(
    none.empty && none.files === 0 && quiet.empty && quiet.links === 0,
    `files ${none.files}, links ${quiet.links}`,
  );
});

test('local links resolve in the source tree', () =>
  assert.equal(live.sourceFailures.length, 0, live.sourceFailures.slice(0, 8).join(' | ')));

test('consumer documents have no task dependencies', () =>
  assert.equal(live.taskDependencies.length, 0, live.taskDependencies.join(' | ')));

test('ROLES is tracker documentation, not a consumer dependency', () => {
  const roles = collect(
    [{ rel: 'docs/ROLES.md', text: '[tracker](backlog/README.md)\n' }],
    ctxFor([{ rel: 'docs/ROLES.md' }, { rel: 'docs/backlog/README.md', text: '# Tracker\n' }]),
  );
  assert.ok(
    !isConsumerDoc('docs/ROLES.md') && roles.sourceFailures.length === 0 && roles.taskDependencies.length === 0,
    roles.taskDependencies.join(' | '),
  );
});

test('delivered documents have no missing delivery links', () =>
  assert.equal(live.deliveryMisses.length, 0, live.deliveryMisses.join(' | ')));

function inspectLinks(text, rel = 'docs/guide.md', others = []) {
  const docs = [{ rel, text }];
  return collect(docs, ctxFor([...docs, ...others]));
}

test('a missing file is reported', () => {
  const { sourceFailures } = inspectLinks('[gone](no-such.md)\n', 'README.md');
  assert.equal(sourceFailures.length, 1, sourceFailures.join(' | '));
});
test('a renamed heading is reported', () => {
  const { sourceFailures } = inspectLinks('# Old title\n\n[here](#old-title)\n[there](#new-title)\n');
  assert.equal(sourceFailures.length, 1, sourceFailures.join(' | '));
  assert.match(sourceFailures[0], /missing anchor/);
});
test('a broken reference-style link is reported', () => {
  const { sourceFailures } = inspectLinks('See [the note][note].\n\n[note]: missing.md\n');
  assert.match(sourceFailures.join(' | '), /missing\.md/);
});
test('a broken HTML link is reported', () => {
  const { sourceFailures } = inspectLinks('<a href="missing.html">x</a>\n');
  assert.equal(sourceFailures.length, 1, sourceFailures.join(' | '));
});
test('a longer fence stays closed across a shorter one', () => {
  const { sourceFailures } = inspectLinks(
    '````markdown\n```bash\nnpm i\n```\n\n[gone](missing.md)\n````\n\n[real](also-missing.md)\n',
  );
  assert.equal(sourceFailures.length, 1, sourceFailures.join(' | '));
  assert.match(sourceFailures[0], /-> also-missing\.md/);
  assert.doesNotMatch(sourceFailures[0], /-> missing\.md/);
});
test('a badge keeps its outer destination', () => {
  const result = inspectLinks(
    '[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](missing-license)\n',
    'README.md',
  );
  assert.equal(result.links, 2);
  assert.equal(result.external, 1);
  assert.match(result.sourceFailures.join(' | '), /missing-license/);
});
test('the first reference definition is the one that is used', () => {
  const { sourceFailures } = inspectLinks('See [read][r].\n\n[r]: missing.md\n\n[r]: README.md\n', 'docs/guide.md', [
    { rel: 'README.md', text: '# Readme\n' },
  ]);
  assert.ok(
    sourceFailures.some((line) => line.startsWith('docs/guide.md:1 ') && line.includes('missing.md')),
    sourceFailures.join(' | '),
  );
});
test('a commented-out heading does not keep its anchor', () => {
  const { sourceFailures } = inspectLinks(
    '<!--\n## Documentation links\n-->\n\nSee [the section](#documentation-links).\n',
    'docs/guides/contributing.md',
  );
  assert.match(sourceFailures.join(' | '), /missing anchor/);
});
test('a heading inside a comment is not an anchor', () => {
  const { sourceFailures } = inspectLinks('# Foo\n\n<!--\n# Foo\n-->\n\n# Foo\n\n[second](#foo-1)\n[third](#foo-2)\n');
  const summary = sourceFailures.join(' | ');
  assert.match(summary, /#foo-2/);
  assert.doesNotMatch(summary, /#foo-1/);
});

test('duplicate headings take GitHub suffixes', () => {
  const dupes = anchorsOf('# Foo\n\n# Foo\n\n[second](#foo-1)\n');
  assert.ok(
    uniqueSlugs(['foo', 'foo', 'foo']).join(',') === 'foo,foo-1,foo-2' && dupes.has('foo') && dupes.has('foo-1'),
    [...dupes].join(','),
  );
});

test('an explicit id is an anchor', () => {
  const named = anchorsOf('<a id="kept"></a>\n\n[id](#kept)\n');
  assert.ok(named.has('kept'));
});

const retired = collect(
  [
    { rel: 'CHANGELOG.md', text: 'See [a](docs/guides/model-routing.md#participant-telemetry).\n' },
    { rel: 'docs/guides/model-routing.md', text: '### Participant telemetry: the collecting half\n' },
  ],
  ctxFor([{ rel: 'CHANGELOG.md' }, { rel: 'docs/guides/model-routing.md' }]),
);
test('the retired changelog anchors are rejected', () =>
  assert.ok(
    retired.sourceFailures.length === 1 && retired.sourceFailures[0].includes('missing anchor'),
    retired.sourceFailures.join(' | '),
  ));

test('external failures stay unverified or dead', () => {
  assert.equal(classifyHttpStatus(200), 'ok');
  assert.equal(classifyHttpStatus(302), 'ok');
  assert.equal(classifyHttpStatus(404), 'dead');
  assert.equal(classifyHttpStatus(410), 'dead');
  assert.equal(classifyHttpStatus(401), 'unverified');
  assert.equal(classifyHttpStatus(403), 'unverified');
  assert.equal(classifyHttpStatus(429), 'unverified');
  assert.equal(classifyHttpStatus(503), 'unverified');
  assert.equal(classifyTransportFailure(), 'unverified');
  assert.notEqual(classifyHttpStatus(429), 'dead');
  assert.notEqual(classifyHttpStatus(503), 'ok');
});

const packRoot = mkdtempSync(path.join(tmpdir(), 'docs-links-pack-'));
mkdirSync(path.join(packRoot, 'docs'));
writeFileSync(
  path.join(packRoot, 'package.json'),
  JSON.stringify({
    name: 'docs-links-pack',
    version: '1.0.0',
    files: ['docs'],
  }),
);
writeFileSync(path.join(packRoot, 'docs', 'guide.md'), '[pkg](../package.json)\n[secret](secret.md)\n');
writeFileSync(path.join(packRoot, 'docs', 'secret.md'), 'hidden\n');
writeFileSync(path.join(packRoot, 'docs', '.npmignore'), 'secret.md\n');
const packSet = new Set(packedPaths(packRoot));
const packedDoc = collect([{ rel: 'docs/guide.md', text: '[pkg](../package.json)\n[secret](secret.md)\n' }], {
  root: packRoot,
  tracked: new Set(['docs/guide.md', 'docs/secret.md', 'package.json']),
  packed: packSet,
  skills: [],
  installed: new Set(),
});
rmSync(packRoot, { recursive: true, force: true });
test('a link to package.json is delivered', () =>
  assert.ok(
    packSet.has('package.json') && !packedDoc.deliveryMisses.some((line) => line.includes('package.json')),
    packedDoc.deliveryMisses.join(' | '),
  ));
test('an ignored file under a packed directory is not delivered', () =>
  assert.ok(
    !packSet.has('docs/secret.md') && packedDoc.deliveryMisses.some((line) => line.includes('secret.md')),
    `packed ${[...packSet].join(', ')} misses ${packedDoc.deliveryMisses.join(' | ')}`,
  ));

test('install layout matches the drivers', () =>
  assert.equal(
    INSTALL_LAYOUT.map((place) => place.skillsRel).join('\n'),
    [CLAUDE_SKILLS_REL, CURSOR_SKILLS_REL, CODEX_SKILLS_REL].join('\n'),
  ));

test('skill files match the installer', () => {
  const packedSkills = packageSkills().map((skill) => `${skill.name}:${skill.files.map((file) => file.rel).join(',')}`);
  const walkedSkills = skillFiles(ROOT).map((skill) => `${skill.name}:${skill.files.join(',')}`);
  assert.equal(packedSkills.join('\n'), walkedSkills.join('\n'), walkedSkills.join(' | '));
});
