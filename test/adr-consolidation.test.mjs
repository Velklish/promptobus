import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const adrDir = path.join(root, 'docs/adr');
const files = readdirSync(adrDir).filter((name) => /^adr-\d{3}-[a-z0-9-]+\.md$/.test(name));
const decisions = new Map(files.map((file) => [file, readFileSync(path.join(adrDir, file), 'utf8')]));
const textOf = (name) => decisions.get(name);

test('adr: no record carries a Superseded status', () => {
  for (const [file, text] of decisions) assert.match(text, /^\*\*Status:\*\* Accepted\b/m, file);
});

const adr021 = textOf('adr-021-task-tree-and-governance-routes.md');
test('adr: the teamlead refusal ADR-021 documents matches launch eligibility', async () => {
  const { launchHarnesses } = await import('../lib/strict-launch.js');
  const cli = readFileSync(path.join(root, 'docs/reference/03-cli.md'), 'utf8');
  assert.ok(cli.includes('../adr/adr-021-task-tree-and-governance-routes.md#install-root-isolation'));
  const isolation = adr021.split('## Install-root isolation')[1]?.split('## ')[0];
  assert.ok(isolation?.includes('../reference/05-drivers.md#cursor-in-a-shared-install-root'));
  assert.ok(!launchHarnesses('teamlead').includes('cursor'));
});

const index = readFileSync(path.join(root, 'docs/README.md'), 'utf8');
test('adr: the index lists exactly the ADR files present', () => {
  const candidates = [...index.matchAll(/^\| \[adr\//gm)];
  const rows = [
    ...index.matchAll(
      /^\| \[adr\/(adr-\d{3}-[a-z0-9-]+\.md)\]\(adr\/(adr-\d{3}-[a-z0-9-]+\.md)\) \| ([^|]+) \| ([^|]+) \|$/gm,
    ),
  ];
  const listed = rows.map((row) => row[1]);
  assert.ok(
    rows.length === candidates.length &&
      listed.length === files.length &&
      files.every((name) => listed.includes(name)) &&
      rows.every((row) => row[1] === row[2]) &&
      new Set(listed).size === listed.length,
    `files ${files.length}, candidates ${candidates.length}, rows ${listed.length}`,
  );
});

const adr005 = textOf('adr-005-local-evidence-for-native-model-selection.md');
test('adr: selection needs confirmed work and authority independent of learning', () => {
  assert.match(adr005, /Learning cannot grant permission/);
  assert.match(adr005, /Attribute requested changes/);
  assert.match(adr005, /Overlay schemaVersion 2/);
  assert.match(adr005, /Version 1 remains readable for supported constraints/);
});

test('adr: the ownerless exception covers done, stop and dismiss, and sweep does not', () => {
  const adr017 = textOf('adr-017-the-owner-gate-is-a-positive-proof.md');
  assert.ok(
    adr017.includes('`done`, `stop` and `dismiss` all read this answer') &&
      adr017.includes('`requireSweeper` demands a recorded owner or a proven approver') &&
      !/on `done` only/.test(adr017),
    'the ownerless exception was narrowed to done',
  );
});
