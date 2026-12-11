import assert from 'node:assert/strict';
// The release guide and writer config keep CLI help and shipped skills in scope.
import './home.mjs';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(path.join(repo, 'backslop.json'), 'utf8'));
const guide = readFileSync(path.join(repo, 'docs', 'guides', 'releasing.md'), 'utf8');
const contributing = readFileSync(path.join(repo, 'docs', 'guides', 'contributing.md'), 'utf8');
const stepHeading = '## Technical-writer pass';
const step = guide.indexOf(stepHeading);
const release = guide.indexOf('## Release commit');
const nextHeading = step < 0 ? -1 : guide.indexOf('\n## ', step + stepHeading.length);
const section = step < 0 ? '' : guide.slice(step, nextHeading < 0 ? guide.length : nextHeading);
const localHeading = '### Local writer rules';
const localStart = contributing.indexOf(localHeading);
const localEnd = localStart < 0 ? -1 : contributing.indexOf('\n## ', localStart + localHeading.length);
const localRules = localStart < 0 ? '' : contributing.slice(localStart, localEnd < 0 ? contributing.length : localEnd);
const style = config.writer?.style ?? [];
const currency = config.writer?.currency ?? [];
const upgrade = contributing.split('\n\n').find((paragraph) => paragraph.startsWith('To update backslop,')) ?? '';

test('writer styles CLI help', () => assert.ok(style.includes('lib/cli.ts')));
test('writer checks shipped skills for currency only', () => {
  assert.ok(currency.includes('skills/**'));
  assert.ok(!style.includes('skills/**'));
});
test('release guide invokes backslop-writer before the release commit', () => {
  assert.ok(step >= 0);
  assert.ok(release > step);
  assert.ok(section.includes('`backslop-writer` in release mode'));
});
test('release guide names configured help and skill scope', () => {
  assert.ok(section.includes('`lib/cli.ts`'));
  assert.ok(section.includes('`helpText` block'));
  assert.ok(section.includes('every shipped skill under `skills/` to currency review only'));
});
test('local style rule confines the CLI glob to helpText', () => {
  assert.ok(localRules.includes('`writer.style` glob selects `lib/cli.ts`'));
  assert.ok(localRules.includes('only to its human-facing `helpText` block'));
  assert.ok(localRules.includes('Refusal strings and comments elsewhere in that file are outside the style pass'));
  assert.ok(section.includes('selects all of `lib/cli.ts`'));
  assert.ok(section.includes('narrows style review to the human-facing `helpText` block'));
});
test('release guide keeps no translated README in step', () => assert.ok(!/translation|README\.ru/.test(section)));
test('release guide names the writer ledgers', () => {
  assert.ok(section.includes('currency ledger row for each behaviour-changing commit'));
  assert.ok(section.includes('style ledger row for each `backslop-humanizer` pattern'));
});
test('release currency ledger covers CLI help and every shipped skill', () => {
  assert.ok(localRules.includes('one row for the CLI help and one row for every shipped skill'));
  assert.ok(localRules.includes('`no change touches it`'));
  assert.ok(section.includes('one row for the CLI help and one for every shipped skill'));
  assert.ok(section.includes('`no change touches it`'));
});
test('release ledgers live in the writer fixes commit body', () => {
  assert.ok(
    localRules.includes(
      'Releases have no writer task: put both ledgers in the message body of the commit carrying the writer fixes',
    ),
  );
  assert.ok(
    section.includes(
      'A release has no writer task, so put both ledgers in the message body of the commit carrying the writer fixes',
    ),
  );
});
test('backslop upgrade guide installs the selected tag before upgrade and pins', () => {
  const upgradeSteps = [
    '`devDependencies.backslop`',
    '`npm install`',
    '`npx --no-install backslop upgrade`',
    '`npm run pins`',
    '`upgrade --to X.Y.Z`',
  ];
  assert.ok(
    upgradeSteps.every(
      (step, index) =>
        upgrade.includes(step) && (index === 0 || upgrade.indexOf(step) > upgrade.indexOf(upgradeSteps[index - 1])),
    ) && upgrade.includes('when the chosen tag is older than the latest release'),
    upgrade,
  );
});
