import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { makeSandbox } from './sandbox.mjs';
import { codexCatalogEntries, pickCodexModel } from '../scripts/codex-models.mjs';
import { ownerCodexHome } from '../lib/driver-codex.js';

const SB = makeSandbox('promptobus-promptobus-codex-models-');
const owner = path.join(SB, 'owner-a');
const ambient = path.join(SB, 'ambient-b');

for (const [dir, slug] of [
  [owner, 'owner-only-model'],
  [ambient, 'ambient-only-model'],
]) {
  mkdirSync(dir);
  const models = [slug, 'shared-model'].map((slug) => ({ slug, visibility: 'list' }));
  writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ models }));
}
const binDir = path.join(SB, 'bin');
mkdirSync(binDir, { recursive: true });
const bin = path.join(binDir, 'codex');
writeFileSync(
  bin,
  `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  const home = process.env.CODEX_HOME;
  try { process.stdout.write(readFileSync(home + '/models.json', 'utf8')); process.exit(0); }
  catch { process.stderr.write('no catalog in ' + home + '\\n'); process.exit(1); }
}
process.stderr.write('codex-fixture: not implemented\\n');
process.exit(2);
`,
);
chmodSync(bin, 0o755);

const envOf = (home, ownerHome) => {
  const env = { ...process.env, CODEX_HOME: home };
  delete env.PROMPTOBUS_CODEX_OWNER_HOME;
  if (ownerHome) env.PROMPTOBUS_CODEX_OWNER_HOME = ownerHome;
  return env;
};

test('catalog and lift use the same owner despite a different ambient account', () => {
  const env = envOf(ambient, owner);
  assert.equal(ownerCodexHome(env), owner);
  const catalog = codexCatalogEntries(bin, { env });
  assert.deepEqual(
    catalog?.map((m) => m.slug),
    ['owner-only-model', 'shared-model'],
  );
  const pick = (model) => pickCodexModel(catalog, model, 'shared-model');
  const { reason } = pick('ambient-only-model');
  assert.match(reason, /ambient-only-model/);
  assert.match(reason, /owner-only-model, shared-model/);
  assert.equal(pick('owner-only-model').model, 'owner-only-model');
  assert.equal(pick(null).model, 'shared-model');
});
test('without an override the ambient account owns the catalog', () => {
  const env = envOf(ambient);
  assert.equal(ownerCodexHome(env), ambient);
  assert.deepEqual(
    codexCatalogEntries(bin, { env })?.map((m) => m.slug),
    ['ambient-only-model', 'shared-model'],
  );
});
test('a missing catalog refuses even a named default and cannot borrow ambient models', () => {
  for (const home of [ambient, path.join(SB, 'no-such-home')]) {
    const env = envOf(home, path.join(SB, 'no-such-owner'));
    const catalog = codexCatalogEntries(bin, { env });
    assert.equal(catalog, null);
    assert.match(pickCodexModel(catalog, 'any-model', 'any-model').reason, /no model catalog/);
  }
});
