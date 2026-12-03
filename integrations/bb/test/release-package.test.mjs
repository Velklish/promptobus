import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import semver from 'semver';

const source = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(import.meta.url);

async function checkServerCacheEntry(plugin, sdkFixture) {
  const manifest = JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8'));
  const outfile = path.join(plugin, 'server-cache.cjs');
  symlinkSync(sdkFixture, path.join(plugin, 'node_modules'), 'dir');
  await build({
    entryPoints: [path.join(plugin, manifest.bb.server)],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    external: ['@get-bb/plugin-sdk', 'better-sqlite3'],
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(plugin, 'bundle/server.js')).href) },
  });
  assert.equal(typeof require(outfile).default, 'function', `${manifest.name} CJS default server export`);
}

test('release collection loads CommonJS server factories, pins documentation to its clean source, and refuses dirty input', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'pb-bb-release-package-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = path.join(directory, 'source'),
    collection = path.join(directory, 'collection');
  mkdirSync(fixture);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: source, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    copyFileSync(path.join(source, file), path.join(fixture, file));
  }
  for (const component of ['', 'integrations/bb', 'integrations/bb-native-observer']) {
    symlinkSync(path.join(source, component, 'node_modules'), path.join(fixture, component, 'node_modules'), 'dir');
  }
  const panelBuild = path.join(fixture, 'integrations/bb-native-observer/scripts/build.mjs');
  writeFileSync(
    panelBuild,
    readFileSync(panelBuild, 'utf8') +
      `
if (process.env.PB_BB_TEST_CHANGE_SOURCE === '1') {
  writeFileSync(${JSON.stringify(path.join(fixture, 'integrations/bb/README.md'))}, readFileSync(${JSON.stringify(path.join(fixture, 'integrations/bb/README.md'))}, 'utf8') + '\\n[New guide](../../docs/guides/during-build.md)\\n');
  writeFileSync(${JSON.stringify(path.join(fixture, 'docs/guides/during-build.md'))}, 'Uncommitted guide\\n');
}\n`,
  );
  const git = (args) =>
    execFileSync('git', args, { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['add', '-A']);
  git([
    '-c',
    'user.name=BB fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Captured release source',
  ]);
  const revision = git(['rev-parse', 'HEAD']);
  const command = (output) => [path.join(fixture, 'scripts/build-bb-release.mjs'), '--directory', output];
  execFileSync(process.execPath, command(collection), {
    cwd: fixture,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const release = JSON.parse(readFileSync(path.join(collection, 'release.json'), 'utf8'));
  assert.equal(release.sourceRevision, revision);
  assert.equal(release.adapterIdentity.inputs.sourceDirty, false);
  assert.equal(
    release.adapterIdentity.inputs.dependencies.find((dep) => dep.name === '@get-bb/plugin-sdk').version,
    '0.6.157',
  );
  const catalog = JSON.parse(readFileSync(path.join(collection, '.bb/plugins.json'), 'utf8'));
  assert.deepEqual(catalog.plugins, [
    { name: 'promptobus', source: './plugins/promptobus' },
    { name: 'native-panel', source: './plugins/native-panel' },
  ]);
  for (const [component, folder] of [
    ['promptobus', 'bb'],
    ['native-panel', 'bb-native-observer'],
  ]) {
    const manifest = JSON.parse(readFileSync(path.join(collection, 'plugins', component, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.engines, { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157', node: '>=26' });
    assert.equal(manifest.devDependencies['@get-bb/plugin-sdk'], '0.6.157');
    for (const version of ['0.50.1', '0.51.0', '1.0.0']) assert(semver.satisfies(version, manifest.engines.bb));
    for (const version of ['0.50.0', '0.51.0-rc.1']) assert(!semver.satisfies(version, manifest.engines.bb));
    for (const file of ['README.md', 'PLUGIN_OVERVIEW.md']) {
      const text = readFileSync(path.join(collection, 'plugins', component, file), 'utf8');
      assert.doesNotMatch(text, /\]\(\.\.\/\.\.\/(?:docs|scripts)\//);
      const original = readFileSync(path.join(fixture, 'integrations', folder, file), 'utf8');
      for (const [, target] of original.matchAll(/\]\(\.\.\/\.\.\/((?:docs|scripts)\/[^)]+)\)/g)) {
        assert(text.includes(`https://github.com/Velklish/promptobus/blob/${revision}/${target}`), target);
      }
    }
    assert(existsSync(path.join(collection, 'plugins', component, 'host.mjs')));
    assert(existsSync(path.join(collection, 'plugins', component, 'bundle/host.js')));
    for (const file of ['server.js.map', 'host.js.map']) {
      const { sources } = JSON.parse(readFileSync(path.join(collection, 'plugins', component, 'bundle', file), 'utf8'));
      for (const source of sources.filter((entry) => entry.startsWith('bb-zod-locale-stub:'))) {
        assert.match(source, /^bb-zod-locale-stub:\.\.\/node_modules\//);
      }
    }
    await checkServerCacheEntry(
      path.join(collection, 'plugins', component),
      path.join(source, 'integrations', folder, 'node_modules'),
    );
  }
  assert.equal(git(['tag', '--list']), '', 'building performs no release publication');
  writeFileSync(
    path.join(fixture, 'README.md'),
    readFileSync(path.join(fixture, 'README.md'), 'utf8') + '\nUncommitted input\n',
  );
  const refused = spawnSync(process.execPath, command(path.join(directory, 'dirty-collection')), {
    cwd: fixture,
    encoding: 'utf8',
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /requires a clean committed source checkout/);
  assert.equal(existsSync(path.join(directory, 'dirty-collection')), false);
  git(['checkout', '--', 'README.md']);
  const changedCollection = path.join(directory, 'changed-collection');
  const changed = spawnSync(process.execPath, command(changedCollection), {
    cwd: fixture,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PB_BB_TEST_CHANGE_SOURCE: '1' },
  });
  assert.equal(changed.status, 1, changed.stderr);
  assert.match(changed.stderr, /source changed during BB release/);
  assert.equal(existsSync(path.join(changedCollection, 'release.json')), false);
});
