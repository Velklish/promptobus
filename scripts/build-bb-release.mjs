import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../integrations/bb/scripts/build.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
function portableSourceMaps(directory) {
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.map'))) {
    const file = path.join(directory, name);
    const map = readJson(file);
    const sources = map.sources.map((source) => {
      if (!source.startsWith('bb-zod-locale-stub:')) return source;
      return source
        .replaceAll('\\', '/')
        .replace(/^bb-zod-locale-stub:.*\/node_modules\//, 'bb-zod-locale-stub:../node_modules/');
    });
    if (sources.some((source, index) => source !== map.sources[index])) {
      writeFileSync(file, JSON.stringify({ ...map, sources }));
    }
  }
}
const args = process.argv.slice(2);
let directoryArg = null;
let integrationArg = null;
let requireStrictHost = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--directory' && args[i + 1]) {
    directoryArg = args[++i];
  } else if (arg === '--integration' && args[i + 1]) {
    integrationArg = args[++i];
  } else if (arg === '--require-strict-host') {
    requireStrictHost = true;
  } else {
    throw new Error('Use --directory <new release directory> [--integration <source module> [--require-strict-host]]');
  }
}
if (!directoryArg) {
  throw new Error('Use --directory <new release directory> [--integration <source module> [--require-strict-host]]');
}
if (requireStrictHost && !integrationArg) {
  throw new Error('--require-strict-host requires --integration <source module>');
}
const destination = path.resolve(directoryArg);
const integrationFile = integrationArg ? path.resolve(integrationArg) : null;
if (integrationFile && !existsSync(integrationFile)) {
  throw new Error(`Host integration module does not exist: ${integrationFile}`);
}
if (existsSync(destination)) throw new Error('Release directory must not already exist');
const state = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' });
if (state.status !== 0 || state.stdout.trim()) throw new Error('BB release requires a clean committed source checkout');
const initialRevision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
if (initialRevision.status !== 0) throw new Error('BB release requires a committed source revision');
const adapter = path.join(root, 'integrations/bb'),
  panel = path.join(root, 'integrations/bb-native-observer');
const adapterManifest = readJson(path.join(adapter, 'package.json')),
  panelManifest = readJson(path.join(panel, 'package.json'));
if (adapterManifest.version !== panelManifest.version)
  throw new Error('Both BB plugins must use the same release version');
const receipt = await build(adapter, { integrationFile, requireStrictPolicy: requireStrictHost }),
  generation = path.join(adapter, receipt.installationDirectory);
const revision = receipt.identity.inputs.sourceRevision;
if (!revision || revision !== initialRevision.stdout.trim()) throw new Error('source changed during BB release');
const result = spawnSync('npm', ['run', 'build'], { cwd: panel, stdio: 'inherit' });
if (result.status !== 0) throw new Error(`Native panel build failed (${result.status})`);
mkdirSync(destination, { recursive: true });
for (const [name, source, manifest] of [
  ['promptobus', generation, adapterManifest],
  ['native-panel', panel, panelManifest],
]) {
  const target = path.join(destination, 'plugins', name);
  mkdirSync(target, { recursive: true });
  const bundle = path.join(target, 'bundle');
  cpSync(path.join(source, 'dist'), bundle, { recursive: true });
  portableSourceMaps(bundle);
  cpSync(path.join(source, 'skills'), path.join(target, 'skills'), { recursive: true });
  for (const file of ['README.md', 'PLUGIN_OVERVIEW.md']) {
    const text = readFileSync(path.join(name === 'promptobus' ? adapter : panel, file), 'utf8').replace(
      /\]\(\.\.\/\.\.\/((?:docs|scripts)\/[^)]+)\)/g,
      `](https://github.com/Velklish/promptobus/blob/${revision}/$1)`,
    );
    writeFileSync(path.join(target, file), text);
  }
  cpSync(path.join(root, 'LICENSE'), path.join(target, 'LICENSE'));
  const bb = { ...manifest.bb, server: './server.mjs', host: './host.mjs', skills: ['skills'] };
  writeFileSync(path.join(target, 'server.mjs'), "export { default } from './bundle/server.js';\n");
  writeFileSync(
    path.join(target, 'host.mjs'),
    "export { default } from './bundle/host.js';\n" +
      (name === 'promptobus' ? "export { experimental_providerBridge } from './bundle/host.js';\n" : ''),
  );
  if (name === 'native-panel') {
    bb.app = './app.mjs';
    writeFileSync(path.join(target, 'app.mjs'), "export { default } from './bundle/app.js';\n");
  } else {
    cpSync(path.join(generation, 'commands'), path.join(target, 'commands'), { recursive: true });
    cpSync(path.join(generation, 'node_modules/promptobus'), path.join(target, 'core'), { recursive: true });
  }
  json(path.join(target, 'package.json'), {
    name: manifest.name,
    version: manifest.version,
    type: 'module',
    license: 'MIT',
    engines: manifest.engines,
    bb,
    dependencies: { ...manifest.dependencies, ...(name === 'promptobus' ? { promptobus: 'file:./core' } : {}) },
    devDependencies: { '@get-bb/plugin-sdk': manifest.devDependencies['@get-bb/plugin-sdk'] },
  });
}
mkdirSync(path.join(destination, '.bb'));
json(path.join(destination, '.bb/plugins.json'), {
  schemaVersion: 1,
  name: 'promptobus',
  plugins: [
    { name: 'promptobus', source: './plugins/promptobus' },
    { name: 'native-panel', source: './plugins/native-panel' },
  ],
});
const files = [];
function visit(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) visit(file);
    else files.push([path.relative(destination, file), createHash('sha256').update(readFileSync(file)).digest('hex')]);
  }
}
visit(destination);
const finalState = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
  cwd: root,
  encoding: 'utf8',
});
const finalRevision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
if (
  finalState.status !== 0 ||
  finalState.stdout.trim() ||
  finalRevision.status !== 0 ||
  finalRevision.stdout.trim() !== revision
) {
  throw new Error('source changed during BB release');
}
json(path.join(destination, 'release.json'), {
  format: 1,
  version: adapterManifest.version,
  hostMode: integrationFile ? 'host-resolved' : 'standalone',
  requireStrictPolicy: requireStrictHost,
  sourceRevision: receipt.identity.inputs.sourceRevision,
  adapterIdentity: receipt.identity,
  files,
});
console.log(
  JSON.stringify({
    directory: destination,
    version: adapterManifest.version,
    hostMode: integrationFile ? 'host-resolved' : 'standalone',
    requireStrictPolicy: requireStrictHost,
    sourceRevision: receipt.identity.inputs.sourceRevision,
    files: files.length,
  }),
);
