import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Package packing gates for the public promptobus repo. Does not recurse into npm test.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { installDeclaration, hookImports, specifiersOf, tsFiles } from './package-sources.mjs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { run } from '../lib/exec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(here, '..');
const SRC = path.join(REPO, 'src');

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-package-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

const DEPS = path.join(REPO, 'node_modules', 'typescript');
await test('build dependencies are installed', () => {
  const depsReady = existsSync(DEPS);
  assert.ok(depsReady, `missing ${DEPS} — run npm install at the repo root`);
});

const COPY_ROOT = path.join(SB, 'repo');
// The fixture is the tree git knows — tracked files and new unignored ones — not the whole checkout:
// ignored trees (`dist/`, generated output, agent worktrees) stay out, whatever their size.
const listed = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: REPO,
  encoding: 'utf8',
});
await test('the fixture file list comes from git', () =>
  assert.equal(listed.status, 0, listed.error?.message ?? listed.stderr));
const copied = [...new Set(listed.stdout.split('\0').filter(Boolean))].filter((rel) =>
  existsSync(path.join(REPO, rel)),
);
for (const rel of copied) {
  mkdirSync(path.dirname(path.join(COPY_ROOT, rel)), { recursive: true });
  cpSync(path.join(REPO, rel), path.join(COPY_ROOT, rel));
}
await test('the copy holds exactly the files git lists, no ignored or generated one', () => {
  const inCopy = readdirSync(COPY_ROOT, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(COPY_ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  const expectedFiles = new Set(copied);
  const strays = inCopy.filter((rel) => !expectedFiles.has(rel));
  assert.ok(
    copied.length > 0 && inCopy.length === copied.length && strays.length === 0,
    `${inCopy.length} in the copy, ${copied.length} listed; first strays: ${strays.slice(0, 5).join(', ')}`,
  );
});
symlinkSync(path.join(REPO, 'node_modules'), path.join(COPY_ROOT, 'node_modules'), 'junction');
const BIN = path.join(REPO, 'node_modules', '.bin');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const env = {
  ...process.env,
  [PATH_KEY]: `${BIN}${path.delimiter}${process.env[PATH_KEY] ?? ''}`,
};
const npm = (args, cwd) => run('npm', args, { cwd, encoding: 'utf8', env });

const tsconfig = JSON.parse(readFileSync(path.join(REPO, 'tsconfig.json'), 'utf8'));
await test('package tsconfig does not emit dist on type errors', () =>
  assert.equal(tsconfig.compilerOptions?.noEmitOnError, true, JSON.stringify(tsconfig.compilerOptions ?? {})));

const tail = (text, lines) =>
  (text || '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('npm notice'))
    .slice(-lines)
    .join('\n');
const why = (r) => (r.error ? r.error.message : [tail(r.stderr, 8), tail(r.stdout, 30)].filter(Boolean).join('\n'));

function forbidden(spec, fileAbs) {
  if (isBuiltin(spec)) return null;
  if (!spec.startsWith('.')) return 'external package';
  const target = path.resolve(path.dirname(fileAbs), spec);
  const roots = fileAbs.startsWith(SRC + path.sep) ? [SRC] : ['lib', 'bin', 'dist'].map((dir) => path.join(REPO, dir));
  if (roots.some((root) => target === root || target.startsWith(root + path.sep))) return null;
  return 'path outside package code';
}

const TRAPS = path.join(here, 'fixtures', 'import-scan');
await test('import scan reads every declaration past strings, regexes and comments that look like imports', () => {
  const TRAP_SPECS = [
    'node:fs',
    'node:path',
    'node:os',
    './neighbour.js',
    './lazy.js',
    'node:url',
    'node:assert',
    'node:events',
    'node:tty',
    'node:querystring',
    'node:url',
    'node:url',
  ];
  const trapSeen = specifiersOf(readFileSync(path.join(TRAPS, 'trap.ts'), 'utf8'));
  assert.deepEqual(trapSeen, TRAP_SPECS);
});

for (const statement of [
  "import 'external'",
  "import type { T } from 'external'",
  "export * from 'external'",
  "export type { T } from 'external'",
  "type Lazy = typeof import('external')",
  "const lazy = () => import('external')",
  "import legacy = require('external')",
  "const value = require('external')",
  "export { value } from 'external'",
  'const lazy = () => import(`external`)',
  "module.require('external')",
]) {
  test(`package boundary detects ${statement}`, () => {
    const source = `/* import 'ignored' */ const sample = "export * from 'ignored'"; ${statement};`;
    const found = specifiersOf(source);
    assert.deepEqual(found, ['external']);
    assert.equal(forbidden(found[0], path.join(SRC, 'stand-in.ts')), 'external package');
  });
}

// The half that matters for the gate: seeing the file is worth nothing if the verdict
// about it is still green. `forbidden` is asked about a path INSIDE src — the fixture
// stands in for a package source, and its own directory would change the answer.
await test('an external import placed after such a string is reported, not passed over', () => {
  const afterTrap = specifiersOf(readFileSync(path.join(TRAPS, 'external-after-trap.ts'), 'utf8'));
  const caught = afterTrap.filter((spec) => forbidden(spec, path.join(SRC, 'stand-in.ts')));
  assert.ok(
    caught.length === 1 && caught[0] === 'zod',
    `saw: ${afterTrap.join(', ')} · reported: ${caught.join(', ')}`,
  );
});
await test('the runtime import scan rejects external packages and paths outside package code', () =>
  assert.ok(
    forbidden('zod', path.join(REPO, 'lib', 'stand-in.ts')) === 'external package' &&
      forbidden('../test/home.mjs', path.join(REPO, 'lib', 'stand-in.ts')) === 'path outside package code' &&
      forbidden('../dist/index.js', path.join(REPO, 'lib', 'stand-in.ts')) === null,
    'runtime sources may import their own lib/bin/dist files and Node built-ins',
  ));

await test('package sources import only Node built-ins and their own files', () => {
  const breaches = [];
  for (const dir of ['src', 'lib', 'bin']) {
    for (const file of tsFiles(path.join(REPO, dir))) {
      for (const spec of specifiersOf(readFileSync(file, 'utf8'), file)) {
        const reason = forbidden(spec, file);
        if (reason) breaches.push(`${path.relative(REPO, file)}: ${spec} — ${reason}`);
      }
    }
  }
  assert.deepEqual(breaches, []);
});

const untypedRuntime = ['lib', 'bin'].flatMap((dir) =>
  readdirSync(path.join(COPY_ROOT, dir), { recursive: true })
    .filter((name) => /\.[cm]?js$/i.test(String(name)))
    .map((name) => `${dir}/${String(name).split(path.sep).join('/')}`),
);
await test('maintained runtime implementations are TypeScript', () =>
  assert.equal(untypedRuntime.length, 0, untypedRuntime.join(', ')));

const built = npm(['run', 'build'], COPY_ROOT);
await test('copy of the repo builds', () => assert.equal(built.status, 0, why(built)));
if (process.platform === 'win32')
  test('fresh build emits an executable CLI', (t) => {
    const reason = 'POSIX executable mode is unavailable on Windows';
    console.log(`↷ SKIP ${t.name} — ${reason}`);
    t.skip(reason);
  });
else {
  const cli = path.join(COPY_ROOT, 'bin', 'promptobus.js');
  await test('fresh build emits an executable CLI', () =>
    assert.ok(built.status === 0 && existsSync(cli) && (statSync(cli).mode & 0o100) !== 0, cli));
}

const copyLib = (rel) => import(pathToFileURL(path.join(COPY_ROOT, 'lib', rel)).href);
const hooks = await import(pathToFileURL(path.join(COPY_ROOT, 'dist', 'hooks.js')).href);
const copyInstall = await copyLib('install.js');
const copyContract = await copyLib('contract.js');
await test('PB-119 server contract: the shipped server name is promptobus on both doors', () => {
  assert.equal(copyContract.PROMPTOBUS_SERVER, 'promptobus');
  assert.equal(hooks.BUS_SERVER, copyContract.PROMPTOBUS_SERVER);
});

function installedHooks() {
  const root = path.join(SB, 'hook-plan');
  const host = {
    commandName: 'promptobus',
    syncHint: () => 'promptobus install',
    nodePath: () => process.execPath,
    guardArgv: () => ['/bin/promptobus.js', 'guard'],
    workspaceRoot: () => root,
    busHookRel: () => path.join('.promptobus', 'hooks', 'bus.mjs'),
    installManifestRel: () => path.join('.promptobus', 'manifest.json'),
  };
  const plan = copyInstall.planHookInstall(host, root, ['claude']);
  const settings = plan.writes.find((write) => write.rel === path.join('.claude', 'settings.json'));
  assert.ok(settings, 'missing Claude settings in install plan');
  return JSON.parse(settings.text).hooks;
}

const installerSource = readFileSync(path.join(COPY_ROOT, 'lib', 'install.js'), 'utf8');
const events = ['BUS_HOOK_EVENT', 'GUARD_HOOK_EVENT', 'GUARD_START_EVENT'];
const declarations = ['claude', 'codex'].map((harness) => {
  const source = readFileSync(path.join(COPY_ROOT, 'lib', `driver-${harness}.js`), 'utf8');
  return { harness, names: hookImports(source), declaration: installDeclaration(source, harness) };
});

await test('PB-119.1 installed hook events follow the compiled hook declarations', () => {
  assert.deepEqual(Object.keys(installedHooks()), [hooks.GUARD_HOOK_EVENT, hooks.GUARD_START_EVENT]);
  assert.doesNotMatch(installerSource, /(['"`])(PostToolUse|Stop|SessionStart)\1/);
  for (const { harness, names, declaration } of declarations) {
    for (const event of events) assert.ok(names.includes(event), `${harness}: missing import ${event}`);
    assert.deepEqual(declaration.guardEvents, ['GUARD_HOOK_EVENT', 'GUARD_START_EVENT'], harness);
    assert.doesNotMatch(declaration.text, /(['"`])(PostToolUse|Stop|SessionStart)\1/, harness);
  }
});

await test('PB-173 the bus event name is still declared and imported, and nothing writes it', () => {
  assert.equal(hooks.BUS_HOOK_EVENT, 'PostToolUse');
  for (const { harness, names, declaration } of declarations) {
    assert.ok(names.includes('BUS_HOOK_EVENT'), harness);
    assert.equal(declaration.busEvent, 'BUS_HOOK_EVENT', harness);
  }
  assert.equal(Object.hasOwn(installedHooks(), hooks.BUS_HOOK_EVENT), false);
});

const packDir = path.join(SB, 'pack');
mkdirSync(packDir);
function packList() {
  const r = npm(['pack', '--json', '--ignore-scripts', '--pack-destination', packDir], COPY_ROOT);
  if (r.status !== 0) return { ok: false, files: [], filename: null, detail: why(r) };
  try {
    const result = JSON.parse(r.stdout)[0];
    return { ok: true, files: result.files.map((f) => f.path), filename: result.filename, detail: '' };
  } catch (e) {
    return { ok: false, files: [], filename: null, detail: `${e.message}: ${r.stdout.slice(0, 300)}` };
  }
}

const orphan = path.join(COPY_ROOT, 'dist', 'v1');
mkdirSync(orphan, { recursive: true });
writeFileSync(path.join(orphan, 'index.js'), 'throw new Error("stale output");');
const packed = packList();
await test('npm pack created the artifact and its file inventory', () => assert.ok(packed.ok, packed.detail));
const files = packed.files;

await test('tarball contains package.json', () => assert.ok(files.includes('package.json'), files.join(', ')));
await test('tarball contains built dist with declarations', () =>
  assert.ok(
    files.includes('dist/index.js') &&
      files.includes('dist/index.d.ts') &&
      files.includes('dist/driver.js') &&
      files.includes('dist/host-index.js') &&
      files.includes('dist/hooks.js') &&
      files.includes('dist/contract.js') &&
      files.includes('dist/telemetry.js') &&
      files.includes('dist/telemetry.d.ts'),
    files.filter((f) => f.startsWith('dist/')).join(', '),
  ));
// PB-173: the feed hook was the only template, and it is gone. A tarball that ships
// one again means someone brought the hook back without re-deciding it.
await test('PB-173 the tarball ships no hook template', () =>
  assert.ok(
    packed.ok && files.filter((f) => f.startsWith('templates/')).length === 0,
    files.filter((f) => f.startsWith('templates/')).join(', ') || '(none)',
  ));
await test('tarball contains all eight bus schemas and excludes stale outputs', () => {
  assert.deepEqual(
    files.filter((file) => /^(dist|schemas)\/v1\//.test(file)),
    [],
  );
  const BUS_SCHEMAS = [
    'task',
    'participant',
    'message',
    'artifact',
    'digest',
    'gate-record',
    'handover-record',
    'pipeline',
  ].map((model) => `schemas/bus/${model}.schema.json`);
  const missingSchemas = BUS_SCHEMAS.filter((f) => !files.includes(f));
  assert.ok(packed.ok && missingSchemas.length === 0, `missing: ${missingSchemas.join(', ')}`);
});
await test('tarball omits the model catalog', () =>
  assert.ok(
    packed.ok && !files.includes('models/catalog.json'),
    files.filter((f) => f.startsWith('models/')).join(', ') || files.join(', '),
  ));

const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const publicityAudit = readFileSync(path.join(REPO, 'scripts', 'audit-public.mjs'), 'utf8');
const {
  absoluteOwnerHomePath,
  authoringFindings,
  isTextContent,
  MANIFEST_REMAINDER,
  organizationLeaks,
  originLeaks,
  staleAuthoringSnapshots,
  trackerLeaks,
} = await import(pathToFileURL(path.join(REPO, 'scripts', 'audit-public.mjs')).href);
const homePath = (...parts) => parts.join('');
await test('publicity audit rejects a bare owner-home fixture', () =>
  assert.equal(
    absoluteOwnerHomePath('test/fixtures/owner-home.txt', homePath('/', 'home', '/', 'someone')),
    true,
    'a home path with no child segment must be a finding',
  ));
const syntheticHomeFixtures = [
  [
    'test/model-routing-adapter-claude.test.mjs',
    homePath('/', 'home', '/', 'someone'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  [
    'test/model-routing-preflight.test.mjs',
    homePath('/', 'home', '/', 'someone', '/promptobus.json'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  [
    'test/runner.test.mjs',
    homePath('/', 'Users', '/', 'probe', '/.local/bin/cursor'),
    homePath('/', 'Users', '/', 'different/foreign'),
  ],
  [
    'test/session-env.test.mjs',
    homePath('/', 'home', '/', 'parent', '/.promptobus'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  ['test/session-env.test.mjs', homePath('/', 'home', '/', 'parent'), homePath('/', 'home', '/', 'different/foreign')],
];
await test('publicity audit exempts only named synthetic home literals', () =>
  assert.ok(
    syntheticHomeFixtures.every(([name, value]) => absoluteOwnerHomePath(name, value) === false),
    syntheticHomeFixtures.map(([name]) => name).join(', '),
  ));
await test('publicity audit does not exempt a whole synthetic fixture file', () =>
  assert.ok(
    syntheticHomeFixtures.every(([name, , other]) => absoluteOwnerHomePath(name, other) === true),
    syntheticHomeFixtures.map(([name]) => name).join(', '),
  ));
// Detection and stripping read the SAME token boundary: every character the
// detector accepts, and a delimiter it does not, against each exemption.
await test('publicity audit reports a longer path built on an exempt prefix, whatever joins them', () => {
  const samePrefixTails = ['~', '%', ':', '\\', '/', '.', '-', 'x'];
  const boundaryEscapes = syntheticHomeFixtures.flatMap(([name, value]) =>
    samePrefixTails
      .filter((tail) => absoluteOwnerHomePath(name, `${value}${tail}leak`) !== true)
      .map((tail) => `${name} + ${JSON.stringify(tail)}`),
  );
  assert.equal(boundaryEscapes.length, 0, boundaryEscapes.join(', '));
});
await test('publicity audit still exempts the literal against a delimiter the detector refuses', () =>
  assert.ok(
    syntheticHomeFixtures.every(([name, value]) =>
      ['"', "'", '<', '>', ' '].every((edge) => absoluteOwnerHomePath(name, `${edge}${value}${edge}`) === false),
    ),
    syntheticHomeFixtures.map(([name]) => name).join(', '),
  ));
await test('publicity audit recognizes extensionless text by contents', () => {
  const extensionlessHome = Buffer.from(homePath('/', 'home', '/', 'extensionless', '/secret'));
  assert.ok(
    isTextContent(extensionlessHome) && absoluteOwnerHomePath('LICENSE', extensionlessHome.toString('utf8')) === true,
    'a LICENSE-like UTF-8 surface must be checked without an extension allowlist',
  );
});
await test('publicity audit does not mistake a nested home directory for an owner home', () =>
  assert.equal(
    absoluteOwnerHomePath(
      'test/promptobus-driver-cursor.test.mjs',
      homePath('/', 'tmp', '/', 'home', '/tasks/t/workers/cur.mcp.json'),
    ),
    false,
    'the /home segment is nested below /tmp',
  ));
// No fragment is the brand word alone: the publicity audit reads this file for it.
const brand = ['A', 'TI'].join('');
const organizationSamples = [
  [
    'test/scenario.mjs',
    `{ ns = '${['loads', '_search'].join('')}', repo = '${['cargos', '-api'].join('')}' }`,
    ['organization namespace', 'organization service'],
  ],
  [
    'test/promptobus-driver-codex.test.mjs',
    `'${brand.toLowerCase()}-${['kai', 'ten'].join('')}-mcp'`,
    ['organization brand', 'organization tools'],
  ],
  ['test/promptobus-spawn.test.mjs', `'${['LS', '-235543'].join('')}: refresh flags'`, ['organization tracker ids']],
  [
    'test/promptobus-mcp.test.mjs',
    `repo: '${['agent', '-workspace'].join('')}/promptobus'`,
    ['organization forge group'],
  ],
  ['CHANGELOG.md', `the ${brand} host member already routes through the store door`, ['organization brand']],
  ['docs/backlog/queue/PB-1-sample.md', `The ${brand} developer workspace's task journal`, ['organization brand']],
  ['docs/archive/LOG.md', `two literal ${brand.toLowerCase()}-workspace-0a1b ids`, ['organization brand']],
  ['tarball:package/dist/store.js', `export const ${brand.toLowerCase()}Routing = {};`, ['organization brand']],
  ['test/promptobus-guard.test.mjs', `'${brand.toLowerCase()}_agents_root'`, ['organization brand']],
  ['docs/archive/LOG.md', `the ${brand.toLowerCase()}_workspace_0a1b id`, ['organization brand']],
];
await test('publicity audit refuses the organization in a fixture, the changelog and a tracker record', () => {
  const organizationMisses = organizationSamples
    .filter(([name, text, labels]) => organizationLeaks(name, text).join() !== labels.join())
    .map(([name, text]) => `${name}: ${organizationLeaks(name, text).join(', ') || '(none)'}`);
  assert.equal(organizationMisses.length, 0, organizationMisses.join(' · '));
});
const everyDirectory = [
  'bin/x.js',
  'lib/x.js',
  'scripts/x.mjs',
  'test/x.mjs',
  'test/fixtures/x.json',
  'docs/guides/x.md',
  'docs/backlog/x.md',
  'docs/archive/x.md',
  'README.md',
  'CHANGELOG.md',
  'tarball:package/README.md',
];
await test('publicity audit reads the organization under every directory alike', () => {
  const labelSamples = [
    ['organization brand', `the ${brand} host`],
    ['organization namespace', `repos/${['loads', '_search'].join('')}/x`],
    ['organization service', `repos/x/${['cargos', '-api'].join('')}`],
    ['organization forge group', `${['agent', '-workspace'].join('')}/x`],
    ['organization tracker ids', `${['LS', '-1'].join('')}: x`],
    ['organization tools', `${['team', 'ly'].join('')}-mcp`],
  ];
  const exemptDirectories = everyDirectory.flatMap((name) =>
    labelSamples
      .filter(([label, text]) => !organizationLeaks(name, text).includes(label))
      .map(([label]) => `${name}: ${label}`),
  );
  assert.equal(exemptDirectories.length, 0, exemptDirectories.join(', '));
});
await test('publicity audit passes the fictional workspace and fragment-built detectors', () => {
  const neutralSamples = [
    "{ ns = 'demo_team', repo = 'orders-api' }",
    "pkg: ['a', 'ti-agents'].join(''), gitlab: ['gitlab.a', 'ti'].join('')",
    "'tracker-mcp': { url: 'http://tracker.invalid/mcp' } · payloads-search and uploads_search · TLS-1.3",
  ];
  const neutralHits = neutralSamples
    .map((text) => `${text}: ${organizationLeaks('test/x.mjs', text).join(', ')}`)
    .filter((line) => !line.endsWith(': '));
  assert.equal(neutralHits.length, 0, neutralHits.join(' · '));
});
// The tracker boundary reads packed entries: the samples are the README, skill and manifest lines
// that once shipped, and the shipped code comments and schema descriptions that carried task ids.
const manifest = (fields) => JSON.stringify({ name: 'promptobus', ...fields }, null, 2);
await test('publicity audit refuses the tracker in a packed README, installed skill, manifest, comment and schema', () => {
  const trackerSamples = [
    [
      'tarball:package/README.md',
      'npm run audit\nnpm run lint:backslop\n',
      ['tracker name in a packed entry: tarball:package/README.md:2'],
    ],
    [
      'tarball:package/README.md',
      'run `npx --no-install backslop init --hooks claude` after `npm ci`.',
      ['tracker name in a packed entry: tarball:package/README.md:1'],
    ],
    [
      'tarball:package/README.md',
      'The gates are listed under `gates` in [backslop.json](https://github.com/Velklish/promptobus/blob/v0.24.0/backslop.json).',
      ['tracker name in a packed entry: tarball:package/README.md:1'],
    ],
    [
      'tarball:package/README.md',
      'Commit subjects start with the task number: `PB-N: <what was done>`.',
      ['tracker task id in a packed entry: tarball:package/README.md:1'],
    ],
    [
      'tarball:package/skills/orchestrate/SKILL.md',
      '## Not this skill\n\n- Contribution tracker: [docs/guides/contributing.md](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md)\n',
      ['contributor procedure in an installed skill: tarball:package/skills/orchestrate/SKILL.md:3'],
    ],
    [
      'tarball:package/package.json',
      manifest({ scripts: { 'lint:backslop': 'npx --no-install backslop lint' } }),
      ['tracker name in a packed entry: tarball:package/package.json scripts.lint:backslop'],
    ],
    [
      'tarball:package/package.json',
      manifest({ dependencies: { backslop: '1.0.0' } }),
      ['tracker name in a packed entry: tarball:package/package.json dependencies.backslop'],
    ],
    [
      'tarball:package/lib/install.js',
      '// an install that finds one deletes it (PB-173).\n',
      ['tracker task id in a packed entry: tarball:package/lib/install.js:1'],
    ],
    [
      'tarball:package/dist/host.d.ts',
      '/** the path `install` recognises an older feed hook by (PB-161.4). */\n',
      ['tracker task id in a packed entry: tarball:package/dist/host.d.ts:1'],
    ],
    [
      'tarball:package/schemas/model-routing/catalog.schema.json',
      '"evidence": "the shipped catalog is PB-13"',
      ['tracker task id in a packed entry: tarball:package/schemas/model-routing/catalog.schema.json:1'],
    ],
    [
      'tarball:package/lib/exec.js',
      '// Resolve trace: the sealed-PATH gate reads\n// it — [contributing.md § Suite isolation](../docs/guides/contributing.md#suite-isolation).\n',
      ['unshipped contributor procedure in a packed entry: tarball:package/lib/exec.js:2'],
    ],
    [
      'tarball:package/README.md',
      'Full procedure: [docs/guides/contributing.md](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md).',
      ['unshipped contributor procedure in a packed entry: tarball:package/README.md:1'],
    ],
    [
      'tarball:package/package.json',
      '{ "name": "promptobus",',
      ['unreadable manifest in a packed entry: tarball:package/package.json'],
    ],
  ];
  const trackerMisses = trackerSamples
    .filter(([name, text, expected]) => trackerLeaks(name, text).join() !== expected.join())
    .map(([name, text]) => `${name}: ${trackerLeaks(name, text).join(', ') || '(none)'}`);
  assert.equal(trackerMisses.length, 0, trackerMisses.join(' · '));
});
await test('publicity audit passes the manifest remainder, a contributor pointer in the README and a consumer tracker', () => {
  const trackerNeutral = [
    ['tarball:package/package.json', manifest({ devDependencies: { backslop: '1.0.0' } })],
    [
      'tarball:package/README.md',
      'Full procedure: [contributing guide](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md).',
    ],
    ['tarball:package/skills/solo-review/SKILL.md', 'name each finding you filed in your tracker (with its id)'],
    ['tarball:package/skills/orchestrate/SKILL.md', '- One diff, no workers: [solo-review](../solo-review/SKILL.md)'],
    ['tarball:package/lib/x.js', "const SUBJECT = 'PB-NOTE'; // PBX-12, APB-3"],
  ];
  const trackerHits = trackerNeutral
    .map(([name, text]) => `${name}: ${trackerLeaks(name, text).join(', ')}`)
    .filter((line) => !line.endsWith(': '));
  assert.equal(trackerHits.length, 0, trackerHits.join(' · '));
});
await test('the manifest remainder is the one tracker field the source manifest carries', () =>
  assert.ok(
    MANIFEST_REMAINDER === 'devDependencies.backslop' &&
      typeof pkg.devDependencies?.backslop === 'string' &&
      Object.keys(pkg.scripts ?? {})
        .concat(Object.values(pkg.scripts ?? {}))
        .every((s) => !/backslop/i.test(s)),
    `remainder ${MANIFEST_REMAINDER}; devDependencies ${JSON.stringify(pkg.devDependencies ?? {})}`,
  ));
await test('publicity audit reads the tracker boundary in packed entries and not in tracked files', () => {
  const packedSurface = publicityAudit.slice(publicityAudit.indexOf('// --- surface 2'));
  const trackedSurface = publicityAudit.slice(
    publicityAudit.indexOf('// --- surface 1'),
    publicityAudit.indexOf('// --- surface 2'),
  );
  assert.ok(
    /scanTracker\('tarball:' \+ entry, text\)/.test(packedSurface) && !trackedSurface.includes('scanTracker('),
    'scanTracker must run in the packed-entry loop alone',
  );
});
// The family named without its trailing underscore is the sample a needle ending in `_` let through.
await test('publicity audit refuses the origin memory service environment prefix, with or without its underscore', () => {
  const memoryPrefix = ['CONTEXT', '_STORE'].join('');
  const originMisses = [`the ${memoryPrefix} family`, `${memoryPrefix}_STOP_GATE=0`].filter(
    (text) => !originLeaks('test/x.mjs', text).includes('origin memory service environment prefix'),
  );
  assert.equal(originMisses.length, 0, originMisses.join(' · '));
});
// English authoring is read under every directory alike; Cyrillic passes only in a named
// snapshot or, outside the runtime paths, inside a region whose marker says why.
// english-authoring: input — the Russian review instruction a live harness script carried, and a Russian note
const RU_INSTRUCTION =
  'Пометка автора правки для ревьюера: начни свой отчёт первой строкой «${mark}» —\n' +
  'по ней автор поймёт, какую редакцию диффа ты смотрел.';
const RU_NOTE = 'пояснение';
// english-authoring: end
const authoredIn = (name, text) => authoringFindings(name, text).filter((f) => f.startsWith('Cyrillic authored text:'));
await test('publicity audit refuses a Russian review instruction under every directory', () => {
  const authoringDirectories = [
    ...everyDirectory,
    'scripts/live-mixed.mjs',
    'test/scenario.mjs',
    'README.ru.md',
    'skills/orchestrate/SKILL.md',
    'schemas/bus/task.schema.json',
    'tarball:package/dist/protocol.js',
  ];
  const unread = authoringDirectories.filter(
    (name) =>
      authoredIn(name, `const note = \`\n${RU_INSTRUCTION}\n\`;\n`).join() !== `Cyrillic authored text: ${name}:2`,
  );
  assert.equal(unread.length, 0, unread.join(', '));
});
const opener = ['//', 'english-authoring:'].join(' ');
const region = (reason, body) => [`${opener} input${reason}`, body, `${opener} end`].join('\n');
await test('publicity audit excuses Cyrillic only inside a marked region that gives its reason', () => {
  const regionCases = [
    ['a reasoned region excuses its Cyrillic', region(' — a deliberate input', `'${RU_NOTE}'`), []],
    [
      'Cyrillic after the region is still refused',
      `${region(' — a deliberate input', `'${RU_NOTE}'`)}\n'${RU_NOTE}'`,
      ['Cyrillic authored text: test/x.mjs:4'],
    ],
    [
      'a region without a reason is a finding',
      region('', `'${RU_NOTE}'`),
      ['english-authoring region without a reason: test/x.mjs:1'],
    ],
    [
      'a region that excuses nothing is a finding',
      region(' — a deliberate input', "'english'"),
      ['english-authoring region excuses nothing: test/x.mjs:1'],
    ],
    [
      'a region never closed is a finding',
      `${opener} input — a deliberate input\n'${RU_NOTE}'`,
      ['english-authoring region never closed: test/x.mjs:1'],
    ],
    [
      'an end without a region is a finding',
      `'english'\n${opener} end`,
      ['english-authoring end without a region: test/x.mjs:2'],
    ],
  ];
  const regionMisses = regionCases
    .filter(([, text, expected]) => authoringFindings('test/x.mjs', text).join() !== expected.join())
    .map(([what, text]) => `${what}: ${authoringFindings('test/x.mjs', text).join(', ') || '(none)'}`);
  assert.equal(regionMisses.length, 0, regionMisses.join(' · '));
});
await test('publicity audit refuses a marked region in a runtime path and still reads the Cyrillic in it', () => {
  const runtimeRegion = region(' — a deliberate input', `'${RU_NOTE}'`);
  const runtimeMisses = ['lib/x.js', 'src/x.ts', 'schemas/x.json', 'tarball:package/dist/x.js'].filter(
    (name) =>
      authoringFindings(name, runtimeRegion).join() !==
      [`english-authoring region in a runtime path: ${name}:1`, `Cyrillic authored text: ${name}:2`].join(),
  );
  assert.equal(
    runtimeMisses.length,
    0,
    runtimeMisses.map((name) => `${name}: ${authoringFindings(name, runtimeRegion).join(', ')}`).join(' · '),
  );
});
await test('publicity audit keeps the transliteration table and nothing more of protocol.ts', () => {
  const protocolSource = readFileSync(path.join(REPO, 'src', 'protocol.ts'), 'utf8');
  const protocolBuilt = path.join(REPO, 'dist', 'protocol.js');
  assert.ok(
    authoringFindings('src/protocol.ts', protocolSource).length === 0 &&
      authoredIn('src/protocol.ts', `${protocolSource}// ${RU_NOTE}\n`).length === 1 &&
      (!existsSync(protocolBuilt) ||
        authoringFindings('tarball:package/dist/protocol.js', readFileSync(protocolBuilt, 'utf8')).length === 0),
    authoringFindings('src/protocol.ts', protocolSource).join(', '),
  );
});
await test('publicity audit refuses the former trace in a live card', () => {
  const traceCard = 'docs/backlog/queue/PB-278.1-mixed-step7-delivered-after-own-send.md';
  const returnedTrace = `# x\n✖ step 7: the worker closed the note and sent a second result — ${RU_NOTE}\n${RU_NOTE}\n`;
  assert.equal(
    authoredIn(traceCard, returnedTrace).join(),
    `Cyrillic authored text: ${traceCard}:2`,
    authoringFindings(traceCard, returnedTrace).join(', '),
  );
});
await test('publicity audit names a snapshot that no longer excuses anything as stale', () =>
  assert.ok(
    staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', 'history in English']])).includes('docs/archive/LOG.md') &&
      !staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', RU_NOTE]])).includes('docs/archive/LOG.md'),
    staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', 'history in English']])).join(', '),
  ));
const contributingRule = readFileSync(path.join(REPO, 'docs', 'guides', 'contributing.md'), 'utf8');
const readmeRule = readFileSync(path.join(REPO, 'README.md'), 'utf8');
await test('contributing guide and README hold every tracked surface to English, with no translated README', () =>
  assert.ok(
    contributingRule.includes('**Everything the repository tracks and ships is written in English.**') &&
      contributingRule.includes('`english-authoring: input — <reason>`') &&
      !/README\.ru|exempt from the current sweep/.test(contributingRule) &&
      readmeRule.includes('Everything the repository tracks and ships is English') &&
      !/README\.ru|\[Russian\]/.test(readmeRule) &&
      !existsSync(path.join(REPO, 'README.ru.md')) &&
      !pkg.files.includes('README.ru.md'),
    'contributing, README or package.json still carry the runtime-only rule or the translated README',
  ));
await test('the contributing guide lists every declared gate the README points to', () => {
  const declaredGates = JSON.parse(readFileSync(path.join(REPO, 'backslop.json'), 'utf8')).gates.map((entry) =>
    typeof entry === 'string' ? entry : entry.command,
  );
  const gateStep =
    contributingRule.split('\n').find((line) => line.startsWith('4. **Gates on an unchanged tree.**')) ?? '';
  const gateList = gateStep.match(/must exit 0: (.*?)\.(?: |$)/u)?.[1] ?? '';
  const unlistedGates = declaredGates.filter((command) => !gateList.includes(`\`${command}\``));
  assert.ok(
    declaredGates.length > 0 &&
      unlistedGates.length === 0 &&
      readmeRule.includes('every gate the contributing guide lists exits 0'),
    `unlisted: ${unlistedGates.join(', ') || '(none)'}`,
  );
});
await test('publicity audit derives its root through import.meta.url', () =>
  assert.ok(
    /path\.dirname\(fileURLToPath\(import\.meta\.url\)\)/.test(publicityAudit),
    'audit-public.mjs must use path.dirname(fileURLToPath(import.meta.url))',
  ));
await test('publicity audit launches npm and tar through the shared process runner', () => {
  const rawAuditLaunches = [...publicityAudit.matchAll(/\bexecFileSync\(\s*['"](npm|tar)['"]/g)].map(
    (match) => match[1],
  );
  assert.ok(
    rawAuditLaunches.length === 0 &&
      /\brun\(\s*['"]npm['"]/.test(publicityAudit) &&
      /\brun\(\s*['"]tar['"]/.test(publicityAudit),
    rawAuditLaunches.length ? `raw launchers: ${rawAuditLaunches.join(', ')}` : 'missing run() launchers',
  );
});
const failingNpmDir = path.join(SB, 'failing-audit-bin');
mkdirSync(failingNpmDir);
const npmFailure = process.platform === 'win32' ? path.join(failingNpmDir, 'npm.cmd') : path.join(failingNpmDir, 'npm');
writeFileSync(
  npmFailure,
  process.platform === 'win32'
    ? ['@echo off', 'exit /b 17', ''].join('\r\n')
    : '#!/usr/bin/env node\nprocess.exit(17);\n',
);
if (process.platform !== 'win32') chmodSync(npmFailure, 0o755);
await test('publicity audit refuses a failed build', () => {
  const failingAudit = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'audit-public.mjs')], {
    cwd: REPO,
    encoding: 'utf8',
    env: {
      ...env,
      [PATH_KEY]: `${failingNpmDir}${path.delimiter}${env[PATH_KEY] ?? ''}`,
    },
  });
  const failureOutput = `${failingAudit.stdout ?? ''}${failingAudit.stderr ?? ''}`;
  assert.ok(failingAudit.status !== 0 && failureOutput.includes('npm run build failed'), failureOutput.slice(-400));
});
// The overview writes the version out by hand and says it moves only with a release
// (PB-20.2): this is the gate that line said it did not have. Both READMEs and the
// install guide had drifted a whole minor version before anything noticed.
const overview = readFileSync(path.join(REPO, 'docs', 'reference', '01-overview.md'), 'utf8');
await test('docs/reference/01-overview.md names the version package.json carries', () => {
  const overviewVersion = overview.match(/Version in `package\.json` is `([^`]+)`/)?.[1] ?? null;
  assert.equal(overviewVersion, pkg.version, `overview says ${overviewVersion}, package.json says ${pkg.version}`);
});
const changelog = readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
await test('CHANGELOG first release heading names package version and a date', () => {
  const firstReleaseHeading = changelog.match(/^## \[(\d+\.\d+\.\d+)\]\s+(?:-|—)\s+([^\r\n]+)$/m);
  const changelogVersion = firstReleaseHeading?.[1] ?? null;
  const changelogDate = firstReleaseHeading?.[2] ?? null;
  assert.ok(
    changelogVersion === pkg.version && /^\d{4}-\d{2}-\d{2}$/.test(changelogDate ?? ''),
    `CHANGELOG says ${changelogVersion ?? 'none'} — ${changelogDate ?? 'none'}, package.json says ${pkg.version}`,
  );
});
await test('exact git tag matches package version when HEAD has one', () => {
  const exactTag = run('git', ['describe', '--exact-match', '--tags', 'HEAD'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  const tagName = exactTag.status === 0 ? exactTag.stdout.trim() : null;
  assert.ok(
    exactTag.status !== 0 || tagName === `v${pkg.version}`,
    exactTag.status === 0 ? `tag ${tagName}, package.json says ${pkg.version}` : 'HEAD is not exactly tagged',
  );
});
const workflow = readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
await test('CI pins ast-grep to an exact version', () => {
  const astGrepVersion = workflow.match(/^\s+run: npm install -g @ast-grep\/cli@(\d+\.\d+\.\d+)$/m)?.[1] ?? null;
  assert.equal(astGrepVersion, '0.45.3', `CI says ${astGrepVersion ?? 'no exact version'}, wanted 0.45.3`);
});
// The pin gate checks the devDependency; this check covers CI's use of that installation.
await test('CI initializes and lints with the installed backslop, and no package script calls it', () => {
  const installedBackslop = 'npx --no-install backslop';
  assert.ok(
    workflow.includes(`run: ${installedBackslop} init --hooks claude`) &&
      workflow.includes(`run: ${installedBackslop} lint`) &&
      !Object.values(pkg.scripts ?? {}).some((script) => script.includes(installedBackslop)),
    `package scripts: ${JSON.stringify(pkg.scripts ?? {})}`,
  );
});
await test('CI builds once before packing the BB dependency and still installs native dependencies', () => {
  const install = workflow.indexOf('run: npm ci --ignore-scripts\n');
  const build = workflow.indexOf('- name: Build\n        run: npm run build\n');
  const bb = workflow.indexOf('npm ci --prefix integrations/bb --ignore-scripts\n');
  const rebuild = workflow.indexOf('npm rebuild --prefix integrations/bb\n');
  const testStep = workflow.indexOf('- name: Test\n');
  assert.ok(install >= 0 && install < build, 'skip root prepare before the named Build step');
  assert.ok(
    build < bb && bb < rebuild && rebuild < testStep,
    'pack the build and run native install hooks before Test',
  );
  assert.equal(workflow.match(/\bnpm run build\b/g)?.length, 1);
  assert.equal(pkg.scripts.prepare, 'npm run build');
  assert.equal(pkg.scripts.pretest, 'npm run build');
  assert.equal(pkg.scripts.test, 'node test/run.mjs');
});
await test('CI restores only the timing ledger after installing dependencies and bounds the next snapshot', () => {
  const install = workflow.indexOf('npm ci --prefix integrations/bb-native-observer\n');
  const cache = workflow.indexOf('uses: actions/cache@');
  const testStep = workflow.indexOf('- name: Test\n');
  assert.ok(install >= 0 && install < cache && cache < testStep, 'restore the ledger after installs and before Test');
  const timingCache = workflow.slice(cache, testStep);
  assert.match(timingCache, /path: node_modules\/\.cache\/promptobus-test-ledger\.jsonl\n/);
  assert.match(timingCache, /key: (\S.+-pool\$\{\{ matrix\.pool \}\}-)\$\{\{ github\.sha \}\}\n\s+restore-keys: \1\n/);
  assert.match(workflow.slice(testStep), /continue-on-error: true\n\s+run: node test\/ledger.mjs --compact\n/);
  assert.equal(workflow.match(/continue-on-error:/g)?.length, 1, 'only timing compaction may fail');
});
await test('CI covers the declared Node 26 minimum', () => {
  const nodeMatrix =
    workflow
      .match(/^\s+node:\s*\[([^\]]+)\]$/m)?.[1]
      ?.split(',')
      .map((major) => Number(major.trim()))
      .filter(Number.isInteger) ?? [];
  assert.ok(
    nodeMatrix.length === 1 && nodeMatrix[0] === 26 && pkg.engines?.node === '>=26',
    `Node matrix: ${nodeMatrix.join(', ') || 'none'}; package engines: ${pkg.engines?.node ?? 'none'}`,
  );
});
await test('CI does not duplicate package tarball coverage', () =>
  assert.ok(
    !/^\s+- name: Pack dry-run$/m.test(workflow) && !/^\s+run: npm pack --dry-run$/m.test(workflow),
    'remove the standalone Pack dry-run step; package tests already pack and install the tarball',
  ));
await test('package has no runtime dependencies', () => {
  const runtimeDeps = ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies'].flatMap(
    (field) => Object.keys(pkg[field] ?? {}),
  );
  assert.equal(runtimeDeps.length, 0, runtimeDeps.join(', '));
});
await test('package.json declares ./host and ./hooks entry points', () =>
  assert.ok(Boolean(pkg.exports?.['./host']) && Boolean(pkg.exports?.['./hooks']), JSON.stringify(pkg.exports ?? {})));

await test('tarball does not include source, tests, or tsconfig', () => {
  const leaked = files.filter(
    (f) =>
      f.startsWith('src/') ||
      f.startsWith('test/') ||
      /^tsconfig.*\.json$/.test(f) ||
      (/^(lib|bin)\/.+\.ts$/.test(f) && !f.endsWith('.d.ts')),
  );
  assert.ok(packed.ok && leaked.length === 0, leaked.join(', '));
});

const target = path.join(SB, 'install');
mkdirSync(target);
const tgz = packed.filename;
await test('npm pack produced a tarball', () =>
  assert.ok(packed.ok && !!tgz && existsSync(path.join(packDir, tgz)), packed.detail));

const installed = tgz
  ? npm(['install', '--no-audit', '--no-fund', '--ignore-scripts', '--offline', path.join(packDir, tgz)], target)
  : { status: 1, stderr: 'tarball was not built' };
const installedPkg = path.join(target, 'node_modules', 'promptobus');
const entry = path.join(installedPkg, 'dist', 'index.js');
await test('the tarball installs without the reference validator or compiler', () => {
  const targetModules = path.join(target, 'node_modules');
  const strangers = existsSync(targetModules)
    ? readdirSync(targetModules).filter((n) => !n.startsWith('.') && n !== 'promptobus')
    : ['no node_modules'];
  assert.ok(
    installed.status === 0 && strangers.length === 0,
    installed.status === 0 ? strangers.join(', ') : why(installed),
  );
});
await test('installed tree has no package source or tests', () =>
  assert.ok(
    existsSync(installedPkg) &&
      !existsSync(path.join(installedPkg, 'src')) &&
      !existsSync(path.join(installedPkg, 'test')),
    installedPkg,
  ));

// A project hook record is kept only by the repository's own trust declaration: in the installed
// package a tracker config naming its cli trusts nothing, and no runtime file names that tracker.
const TRACKER_CLI = 'npx --no-install backslop';
const trackerProject = path.join(SB, 'tracker-project');
mkdirSync(trackerProject);
writeFileSync(path.join(trackerProject, 'backslop.json'), `${JSON.stringify({ cli: TRACKER_CLI })}\n`);
const trackerRecord = (event) => ({
  hooks: [{ type: 'command', command: `${TRACKER_CLI} hook ${event} --harness codex` }],
});
const trackerHooks = JSON.stringify({
  hooks: { SessionStart: [trackerRecord('session-start')], Stop: [trackerRecord('stop')] },
});
const installedHookRule = path.join(installedPkg, 'lib', 'project-hooks.js');
const trackerJudged = existsSync(installedHookRule)
  ? spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { judgeHookRecords } = await import(${JSON.stringify(pathToFileURL(installedHookRule).href)});` +
          `process.stdout.write(JSON.stringify(judgeHookRecords(${JSON.stringify(trackerHooks)}, ` +
          `${JSON.stringify(trackerProject)}, 'codex')));`,
      ],
      { encoding: 'utf8' },
    )
  : { status: 1, stdout: '', stderr: `missing ${installedHookRule}` };
let trackerVerdict = null;
try {
  trackerVerdict = JSON.parse(trackerJudged.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
await test('installed package refuses tracker hook records that only a tracker config names', () =>
  assert.ok(
    trackerJudged.status === 0 && trackerVerdict?.accepted?.length === 0 && trackerVerdict?.refused?.length === 2,
    trackerJudged.stdout || why(trackerJudged),
  ));
await test('installed runtime files name no development tracker', () => {
  const runtimeFiles = ['bin', 'dist', 'lib']
    .flatMap((dir) => {
      const abs = path.join(installedPkg, dir);
      return existsSync(abs) ? readdirSync(abs, { recursive: true }).map((rel) => path.join(dir, String(rel))) : [];
    })
    .filter((rel) => statSync(path.join(installedPkg, rel)).isFile());
  const namesTracker = runtimeFiles.filter((rel) =>
    readFileSync(path.join(installedPkg, rel), 'utf8').includes('backslop'),
  );
  assert.ok(
    runtimeFiles.length > 0 && namesTracker.length === 0,
    namesTracker.join(', ') || `${runtimeFiles.length} files`,
  );
});
// What a consumer receives, every text file of it, judged by the audit's own tracker boundary.
await test('the installed package carries no tracker name, task id or contributor procedure', () => {
  const installedTexts = existsSync(installedPkg)
    ? readdirSync(installedPkg, { recursive: true })
        .map((rel) => String(rel).split(path.sep).join('/'))
        .filter(
          (rel) =>
            statSync(path.join(installedPkg, rel)).isFile() &&
            isTextContent(readFileSync(path.join(installedPkg, rel))),
        )
    : [];
  const installedLeaks = installedTexts.flatMap((rel) =>
    trackerLeaks(`tarball:package/${rel}`, readFileSync(path.join(installedPkg, rel), 'utf8')),
  );
  assert.ok(
    installedTexts.includes('package.json') &&
      installedTexts.includes('skills/orchestrate/SKILL.md') &&
      installedLeaks.length === 0,
    installedLeaks.join(' · ') || `${installedTexts.length} text files`,
  );
});

// The exports map is the list: a pattern key resolves through one concrete file under it, and a
// pattern key with no sample stays a pattern, which the install probe below refuses to resolve.
const exportKeys = Object.keys(pkg.exports ?? {});
const specifierOf = (key) => (key === '.' ? 'promptobus' : `promptobus/${key.slice(2)}`);
const PATTERN_SAMPLES = { './schemas/*': 'promptobus/schemas/bus/task.schema.json' };
const exportedSpecifiers = exportKeys.map((key) => PATTERN_SAMPLES[key] ?? specifierOf(key));
await test('README Library table names every exports key and nothing else', () => {
  const readme = readFileSync(path.join(REPO, 'README.md'), 'utf8');
  const librarySection = readme.split('\n## Library\n')[1]?.split('\n## ')[0] ?? '';
  const libraryRows = [...librarySection.matchAll(/^\| `(promptobus[^`]*)` \|/gm)].map((m) => m[1]).sort();
  const exportRows = exportKeys.map(specifierOf).sort();
  assert.ok(
    librarySection !== '' && JSON.stringify(libraryRows) === JSON.stringify(exportRows),
    `table: ${libraryRows.join(', ')} · exports: ${exportRows.join(', ')}`,
  );
});
await test('01-overview Entry points table maps a source to every exports key and nothing else', () => {
  const entrySection = overview.split('\n## Entry points\n')[1]?.split(/\n#{2,3} /)[0] ?? '';
  const entryKeys = [...entrySection.matchAll(/→ `(\.\/[^`]*|\.)`/g)].map((m) => m[1]).sort();
  assert.ok(
    entrySection !== '' && JSON.stringify(entryKeys) === JSON.stringify([...exportKeys].sort()),
    `table: ${entryKeys.join(', ')} · exports: ${[...exportKeys].sort().join(', ')}`,
  );
});
const specifierProbe =
  installed.status === 0
    ? spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { readFile } from 'node:fs/promises';

    const specifiers = ${JSON.stringify(exportedSpecifiers)};
    const results = [];
    for (const specifier of specifiers) {
      try {
        const resolved = import.meta.resolve(specifier);
        if (specifier.endsWith('.json')) {
          JSON.parse(await readFile(new URL(resolved), 'utf8'));
        } else {
          const module = await import(specifier);
          if (specifier === 'promptobus'
            && (module.PACKAGE_NAME !== 'promptobus' || module.PROTOCOL_VERSION !== 1)) {
            throw new Error('root exports do not identify promptobus protocol 1');
          }
          if (specifier === 'promptobus/driver' && typeof module.createRegistry !== 'function') {
            throw new Error('driver factory createRegistry is missing');
          }
          if (specifier === 'promptobus/host' && typeof module.isPromptobusHost !== 'function') {
            throw new Error('host export isPromptobusHost is missing');
          }
          if (specifier === 'promptobus/hooks' && typeof module.planPromptobusHooks !== 'function') {
            throw new Error('hook planner planPromptobusHooks is missing');
          }
          if (specifier === 'promptobus/integration' && typeof module.planHookInstall !== 'function') {
            throw new Error('install planner planHookInstall is missing');
          }
          if (specifier === 'promptobus/telemetry'
            && (typeof module.telemetryStats !== 'function'
              || typeof module.telemetrySummary !== 'function')) {
            throw new Error('telemetry summary exports are missing');
          }
        }
        results.push({ specifier, ok: true });
      } catch (error) {
        results.push({
          specifier,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    process.stdout.write(JSON.stringify(results));
  `,
        ],
        { cwd: target, encoding: 'utf8', env },
      )
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
let resolvedSpecifiers = [];
try {
  resolvedSpecifiers = JSON.parse(specifierProbe.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
for (const specifier of exportedSpecifiers) {
  const result = resolvedSpecifiers.find((entry) => entry.specifier === specifier);
  await test(`installed package specifier ${specifier} resolves through exports`, () =>
    assert.ok(specifierProbe.status === 0 && result?.ok === true, result?.error || why(specifierProbe)));
}

const probe = existsSync(entry)
  ? spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(pathToFileURL(entry).href)});` +
          'process.stdout.write(`${m.PACKAGE_NAME} ${m.PROTOCOL_VERSION}`);',
      ],
      { encoding: 'utf8' },
    )
  : { stdout: '', stderr: `missing ${entry}` };
await test('package imports from the installed tree', () =>
  assert.equal(probe.stdout.trim(), 'promptobus 1', `${probe.stdout.trim()} ${why(probe)}`));

// Each operation a host integration takes from the package, run by a consumer fixture from the
// installed tree through public specifiers; the expected values come from the packed copy's modules.
const [copyDrivers, copyStatus, copyWorktree, copyCli] = await Promise.all(
  ['drivers.js', 'status.js', 'worktree.js', 'cli.js'].map(copyLib),
);
const PRIVATE_SPECIFIERS = [
  'lib/contract.js',
  'lib/drivers.js',
  'lib/status.js',
  'lib/worktree.js',
  'lib/install.js',
  'lib/integration.js',
  'lib/model-routing/validate.js',
  'lib/model-routing/cache.js',
  'lib/models.js',
  'dist/index.js',
  'package.json',
  'lib/root-launch.js',
  'lib/root-admission.js',
  'lib/root-native.js',
  'lib/launch-exec.js',
  'lib/standalone-root.js',
  'lib/standalone-root-state.js',
  'lib/root-process.js',
  'lib/native-admission.js',
  'lib/bb-host.js',
].map((rel) => `promptobus/${rel}`);
const INTEGRATION_NAMES = [
  'BRANCH_CHANGED_MARK',
  'DRIVER_DECLARATIONS',
  'INSTALL_TARGETS',
  'KNOCK_TEXT_MAX',
  'MAILBOX_UNREAD_MARK',
  'PACKAGE_VERSION',
  'PROMPTOBUS_TOOLS',
  'PROTOCOL_VERSIONS',
  'PRUNE_DEFAULT_DAYS',
  'SKILL_OWNERSHIP_MARKER',
  'WORKTREE_BRANCH_TEMPLATE',
  'applyGitExclude',
  'approveCodexRootProfile',
  'approveStandaloneRootProfile',
  'checkWake',
  'inspectGitExclude',
  'inspectInstallRootOwnership',
  'inspectStoreMigrationState',
  'npmCiCommand',
  'packageSkills',
  'planHookInstall',
  'planHookIntents',
  'recordReviewedWork',
  'routingDiagnosis',
  'withInstallRootOwnership',
];
await test('02-host names every host integration export in its table', () => {
  const hostReference = readFileSync(path.join(REPO, 'docs', 'reference', '02-host.md'), 'utf8');
  const integrationTable = hostReference.split('\n## The host integration entry point\n')[1]?.split('\n### ')[0] ?? '';
  const undocumented = INTEGRATION_NAMES.filter(
    (name) =>
      !new RegExp(`^\\| \`${name}[\`(]`, 'm').test(integrationTable) && !integrationTable.includes(`, \`${name}\``),
  );
  assert.ok(integrationTable !== '' && undocumented.length === 0, undocumented.join(', ') || 'section not found');
});
const fixtureSandbox = path.join(SB, 'host-integration');
const fixtureHome = makeServiceTestDirectory('pb-host-consumer-');
process.on('exit', () => rmSync(fixtureHome, { recursive: true, force: true }));
const fixtureInput = path.join(SB, 'host-integration.json');
writeFileSync(
  fixtureInput,
  JSON.stringify({
    sandbox: fixtureSandbox,
    expected: {
      version: pkg.version,
      printed: {
        PROMPTOBUS_TOOLS: copyContract.PROMPTOBUS_TOOLS,
        PROTOCOL_VERSIONS: copyContract.PROTOCOL_VERSIONS,
        PRUNE_DEFAULT_DAYS: copyContract.PRUNE_DEFAULT_DAYS,
        KNOCK_TEXT_MAX: copyContract.KNOCK_TEXT_MAX,
        MAILBOX_UNREAD_MARK: copyStatus.MAILBOX_UNREAD_MARK,
        BRANCH_CHANGED_MARK: copyWorktree.BRANCH_CHANGED_MARK,
        WORKTREE_BRANCH_TEMPLATE: copyWorktree.WORKTREE_BRANCH_TEMPLATE,
        npmCiCommand: copyWorktree.npmCiCommand(),
      },
      busServer: copyContract.PROMPTOBUS_SERVER,
      drivers: {
        drivers: Object.fromEntries(
          Object.entries(copyDrivers.REGISTRY.drivers).map(([harness, driver]) => [
            harness,
            { id: driver.id, capabilities: driver.capabilities, options: driver.options },
          ]),
        ),
      },
      installTargets: copyInstall.INSTALL_TARGETS,
      skills: readdirSync(path.join(COPY_ROOT, 'skills')).sort(),
      commands: copyCli.COMMANDS,
      names: INTEGRATION_NAMES,
      privateSpecifiers: PRIVATE_SPECIFIERS,
    },
  }),
);
const HOST_INTEGRATION_VERDICTS = 21;
const runtimeFixture = path.join(target, 'consumer.mjs');
cpSync(path.join(here, 'fixtures', 'host-integration', 'consumer.mjs'), runtimeFixture);
const fixtureEnv = { ...env, HOME: fixtureHome, USERPROFILE: fixtureHome };
delete fixtureEnv.PROMPTOBUS_SERVICE_HOME;
const fixtureRun =
  installed.status === 0
    ? spawnSync(process.execPath, [runtimeFixture, fixtureInput], {
        cwd: target,
        encoding: 'utf8',
        env: fixtureEnv,
      })
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
let fixtureVerdicts = [];
try {
  fixtureVerdicts = JSON.parse(fixtureRun.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
await test(`host integration fixture ran all ${HOST_INTEGRATION_VERDICTS} operations from the installed tree`, () =>
  assert.ok(
    fixtureRun.status === 0 && fixtureVerdicts.length === HOST_INTEGRATION_VERDICTS,
    `${fixtureVerdicts.length} verdicts · ${why(fixtureRun)}`,
  ));
for (const v of fixtureVerdicts) await test(v.name, () => assert.ok(v.ok, v.detail));

// The same fixture's typed half: the `types` condition resolves and the declarations hold against dist.
const typedFixture = path.join(target, 'consumer.ts');
cpSync(path.join(here, 'fixtures', 'host-integration', 'consumer.ts'), typedFixture);
writeFileSync(
  path.join(target, 'tsconfig.json'),
  `${JSON.stringify({
    compilerOptions: {
      target: 'es2023',
      lib: ['es2023'],
      module: 'nodenext',
      moduleResolution: 'nodenext',
      strict: true,
      noEmit: true,
      types: ['node'],
      typeRoots: [path.join(REPO, 'node_modules', '@types')],
      skipLibCheck: false,
    },
    files: ['consumer.ts'],
  })}\n`,
);
const typed =
  installed.status === 0
    ? spawnSync(process.execPath, [path.join(DEPS, 'bin', 'tsc'), '-p', path.join(target, 'tsconfig.json')], {
        cwd: target,
        encoding: 'utf8',
        env,
      })
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
await test('host integration: TypeScript verifies the exact exported names and their declared types', () =>
  assert.equal(typed.status, 0, why(typed)));

const invalidRuntime = path.join(COPY_ROOT, 'lib', 'type-error.ts');
let invalidBuild = { status: 1, stderr: 'the clean build failed' };
try {
  if (built.status === 0) {
    writeFileSync(
      invalidRuntime,
      'export const invalidRuntime: string = 1;\n' + 'export function untypedRuntime(value) { return value; }\n',
    );
    invalidBuild = npm(['run', 'build'], COPY_ROOT);
  }
  await test('runtime type errors fail the build', () =>
    assert.ok(
      built.status === 0 &&
        invalidBuild.status !== 0 &&
        /type-error\.ts[^\n]*TS2322/.test(`${invalidBuild.stdout}\n${invalidBuild.stderr}`) &&
        /type-error\.ts[^\n]*TS7006/.test(`${invalidBuild.stdout}\n${invalidBuild.stderr}`),
      why(invalidBuild),
    ));
  await test('runtime type errors do not emit JavaScript or declarations', () =>
    assert.ok(
      built.status === 0 &&
        !existsSync(invalidRuntime.replace(/\.ts$/, '.js')) &&
        !existsSync(invalidRuntime.replace(/\.ts$/, '.d.ts')),
      'the invalid runtime source must have no emitted counterpart',
    ));
} finally {
  rmSync(invalidRuntime, { force: true });
}
