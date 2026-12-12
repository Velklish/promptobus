import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { table } from './doc-table.mjs';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
test('existing path setup documents provisioning timing, refusal and fixture-only evidence', () => {
  const lifecycle = readme.split('## Lifecycle')[1].split('\n## ')[0];
  assert.match(lifecycle, /participant\s+add\s+--environment-path\s+<absolute-path>/);
  const registration = table(lifecycle, 'Existing path registration', 'Result');
  assert.equal(registration.get('Provisioning trigger'), 'First prompt');
  assert.equal(registration.get('Deferred spawn'), 'Deferred provisioning');
  assert.equal(registration.get('Null environment ID'), 'Launch refused');
  assert.equal(registration.get('`environmentOwner`'), '`existing`');
  assert.equal(registration.get('Live registration'), 'Unverified');
  assert.equal(table(readme, 'Preparation', 'Contract').get('Helper threads'), '0');
});

test('consumer generator builds a fresh packed Host integration without generated developer files', (t) => {
  const source = fileURLToPath(new URL('..', import.meta.url));
  const root = mkdtempSync(path.join(os.tmpdir(), 'pb-bb-engine-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'npm-cache');
  const env = { ...process.env, npm_config_cache: cache, NPM_CONFIG_CACHE: cache };
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, env, stdio: 'pipe', timeout: 120_000 });
  const effectiveCache = run('npm', ['config', 'get', 'cache'], root).toString().trim();
  assert.ok(effectiveCache.startsWith(root + path.sep), 'npm cache must belong to the setup fixture');
  const packed = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', root], path.resolve(source, '../..')),
  )[0];
  const core = JSON.parse(readFileSync(path.resolve(source, '../../package.json'), 'utf8'));
  assert.equal(packed.name, core.name);
  assert.equal(packed.version, core.version);
  const helper = path.join(root, 'consumer-helper.mjs');
  writeFileSync(helper, "export const description = 'GRAPH_ORIGINAL';\n");
  const integration = path.join(root, 'consumer.mjs');
  writeFileSync(
    integration,
    `import path from 'node:path';
import {description} from './consumer-helper.mjs';
export default {
  resolveHost(root) { return {
    collectRules: () => [path.join(root, 'AGENTS.md')], skillsDir: () => null,
    resolveRepoModule: () => null, reviewSkillDir: () => null, pipeline: () => null,
    participantServers: () => ({servers:{canonical:{command:'fiction'}}, external:[]}),
    participantDenyToolsByKind: () => ({complete:true, tools:[{server:'canonical',tool:'write'}]}),
  }; },
  async listTools() { return ['read','write'].map(name => ({name, description:description+':'+name, inputSchema:{type:'object'}, access:name})); },
  async invokeTool(input) { return {role:input.role, tool:input.tool, actor:input.actor}; },
};\n`,
  );
  const directory = path.join(root, 'plugin');
  run(
    process.execPath,
    [
      path.join(source, 'scripts/create-host-plugin.mjs'),
      '--directory',
      directory,
      '--integration',
      integration,
      '--promptobus',
      `file:${path.join(root, packed.filename)}`,
    ],
    source,
  );
  assert.equal(existsSync(path.join(directory, '.test-build')), false);
  assert.equal(existsSync(path.join(directory, 'node_modules')), false);
  assert.equal(existsSync(path.join(directory, 'dist')), false);
  assert.equal(existsSync(path.join(directory, '.runtime')), false);
  assert.equal(existsSync(path.join(directory, 'test')), false);
  assert.equal(
    readFileSync(path.join(directory, 'skills/promptobus-worker/SKILL.md'), 'utf8'),
    readFileSync(path.join(source, 'skills/promptobus-worker/SKILL.md'), 'utf8'),
  );
  assert.throws(
    () =>
      run(
        process.execPath,
        [
          path.join(source, 'scripts/create-host-plugin.mjs'),
          '--directory',
          directory,
          '--integration',
          integration,
          '--promptobus',
          'unused',
        ],
        source,
      ),
    /existing files are never overwritten/,
  );
  run('npm', ['install', '--no-audit', '--no-fund'], directory);
  const installedCore = JSON.parse(readFileSync(path.join(directory, 'node_modules/promptobus/package.json'), 'utf8'));
  assert.equal(installedCore.version, core.version);
  for (const script of ['check', 'skills:check', 'build']) run('npm', ['run', script], directory);
  const build = JSON.parse(readFileSync(path.join(directory, 'dist/build-manifest.json'), 'utf8'));
  const installed = path.join(directory, build.installationDirectory);
  assert.equal(build.installationDirectory, `.runtime/${build.identity.buildId}`);
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'package.json'))).bb.server, undefined);
  for (const entry of ['server.js', 'host.js']) assert.ok(existsSync(path.join(installed, 'dist', entry)), entry);
  assert.equal(build.identity.inputs.consumerIntegrationSha256.length, 64);
  assert.equal(build.identity.inputs.consumerBundleSha256.length, 64);
  assert.equal(build.snapshot.sha256.length, 64);
  const captured = readFileSync(path.join(installed, 'consumer-options.mjs'), 'utf8');
  assert.ok(captured.includes('GRAPH_ORIGINAL'));
  assert.doesNotMatch(captured, /from\s*['"](?:\.{1,2}\/|\/|promptobus|zod)/);
  assert.doesNotMatch(captured, /\bimport\s*\(/);
  for (const entry of ['server.js', 'host.js'])
    assert.equal(
      build.artifacts[entry],
      createHash('sha256')
        .update(readFileSync(path.join(installed, 'dist', entry)))
        .digest('hex'),
    );
  assert.ok(
    build.identity.inputs.dependencies.some((input) => input.name === 'promptobus' && input.version === core.version),
  );
  assert.equal(JSON.stringify(build).includes(root), false);
  assert.ok(
    readFileSync(path.join(directory, 'build-identity.ts'), 'utf8').includes(
      '__PROMPTOBUS_BUILD_IDENTITY_UNBUILT_V1__',
    ),
  );
  const fixture = path.join(root, 'fixture');
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, 'AGENTS.md'), 'FICTION_RULE_FROM_PACKED_HOST');
  const probe = path.join(directory, 'probe.mjs');
  writeFileSync(
    probe,
    `import assert from 'node:assert/strict';
import entry from ${JSON.stringify(pathToFileURL(path.join(installed, 'dist/host.js')).href)};
import {createBbHostIntegration} from 'promptobus/bb-host';
import options from ${JSON.stringify(pathToFileURL(integration).href)};
const context={signal:new AbortController().signal};
const identity=await entry.handlers.runtimeDescribe({},context);
assert.equal(identity.identity.buildId,${JSON.stringify(build.identity.buildId)});
assert.equal(identity.identity.inputSha256,${JSON.stringify(build.identity.inputSha256)});
const collected=await entry.handlers.prepareContext({binding:{environmentPath:${JSON.stringify(fixture)},role:'reviewer'}},context);
assert.equal(collected.rules[0].text,'FICTION_RULE_FROM_PACKED_HOST');
assert.deepEqual(collected.tools.map(t=>t.tool),['read']);
assert.equal(collected.tools[0].description,'GRAPH_ORIGINAL:read');
const host=createBbHostIntegration(options);
const input={root:${JSON.stringify(fixture)},role:'reviewer',server:'canonical',tool:'write',args:{},actor:{task:'fiction',participant:'reviewer'}};
await assert.rejects(host.invoke(input),/not admitted/);
assert.equal((await host.invoke({...input,role:'worker'})).tool,'write');\n`,
  );
  run(process.execPath, [probe], directory);
  writeFileSync(helper, "export const description = 'GRAPH_EDITED';\n");
  run(process.env.BB_CLI || 'bb', ['plugin', 'build'], installed);
  run(process.execPath, [probe], directory);
  run('npm', ['run', 'build'], directory);
  const next = JSON.parse(readFileSync(path.join(directory, 'dist/build-manifest.json'), 'utf8'));
  assert.equal(next.identity.inputs.consumerIntegrationSha256, build.identity.inputs.consumerIntegrationSha256);
  assert.notEqual(next.identity.inputs.consumerBundleSha256, build.identity.inputs.consumerBundleSha256);
  assert.notEqual(next.identity.inputSha256, build.identity.inputSha256);
  assert.notEqual(next.identity.buildId, build.identity.buildId);
  run(process.execPath, [probe], directory);
  writeFileSync(
    probe,
    readFileSync(probe, 'utf8')
      .replaceAll(build.identity.buildId, next.identity.buildId)
      .replaceAll(build.identity.inputSha256, next.identity.inputSha256)
      .replaceAll('GRAPH_ORIGINAL', 'GRAPH_EDITED'),
  );
  run(process.execPath, [probe], directory);
});

test('ACP reuse setup documents the session catalog reset and evidence boundary', () => {
  const preparation = table(readme, 'Preparation', 'Contract');
  for (const route of ['New worktree or existing path', 'Reused `acp-cursor` or `acp-opencode`'])
    assert.equal(preparation.get(route), 'Participant bootstrap');
  assert.equal(preparation.get('Tool catalog refresh'), 'Next provider session start');
  assert.equal(preparation.get('Live bridge recovery'), 'Unverified');
});
