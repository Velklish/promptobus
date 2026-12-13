import './home.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  symlinkSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { parseSync, Visitor } from 'oxc-parser';
import * as selector from './groups.mjs';
import { testFiles, selectFiles, suiteSources } from './discovery.mjs';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import { waitFor } from './harness.mjs';
import { privateRunnerCopySource } from './runner-copy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const files = [
  'cli.test.mjs',
  'model-routing-sources.test.mjs',
  'model-routing-resolver.test.mjs',
  'promptobus-review.test.mjs',
  'lead-lifecycle.test.mjs',
  'promptobus-adapter.test.mjs',
  'scenario-delivery.test.mjs',
  'documentation-contract.test.mjs',
  'reviewer-files.test.mjs',
  'store.test.mjs',
  'bus-engine.test.mjs',
  'bus-validate.test.mjs',
];
const select = (paths) => selector.selectTests(paths, files);

test('local edits to integration tests select those files and preserve other required groups', () => {
  const nested = 'integration/cli/driver.test.mjs';
  const all = [...files, nested];
  const paths = ['test/' + nested, 'test/cli.test.mjs'];
  const focused = selector.selectTests(paths, all);
  assert.deepEqual(focused.files, ['cli.test.mjs', nested]);
  assert.deepEqual(focused.focusedFiles, focused.files);
  assert.equal(focused.full, false);
  assert.deepEqual(selector.selectTests([...paths, 'lib/stop.ts'], all).files, [
    'cli.test.mjs',
    'documentation-contract.test.mjs',
    nested,
    'lead-lifecycle.test.mjs',
    'promptobus-adapter.test.mjs',
    'scenario-delivery.test.mjs',
  ]);
  for (const extra of ['test/deleted.test.mjs', 'test/home.mjs', 'lib/cli.ts']) {
    const plan = selector.selectTests([...paths, extra], all);
    assert.equal(plan.full, true);
    assert.deepEqual(plan.files, [...all].sort());
  }
});

test('one subsystem selects its group and reports omitted groups and files', () => {
  const plan = select(['test/model-routing-sources.test.mjs']);
  assert.equal(plan.full, false);
  assert.deepEqual(plan.selectedGroups, ['model-routing']);
  assert.deepEqual(plan.files, ['model-routing-resolver.test.mjs', 'model-routing-sources.test.mjs']);
  assert.deepEqual(plan.omittedGroups, ['integration', 'lifecycle', 'reviewer-files', 'store']);
  assert.equal(plan.omittedFiles.length, 10);
});

for (const rel of [
  'lib/model-routing/history.js',
  'lib/model-routing/history.ts',
  'lib/fuzzy.ts',
  'lib/model-routing/render.ts',
]) {
  test(`known production dependency ${rel} selects routing and CLI integration together`, () => {
    const plan = select([rel]);
    assert.equal(plan.full, false);
    assert.deepEqual(plan.selectedGroups, ['integration', 'lifecycle', 'model-routing']);
    assert.ok(plan.files.includes('model-routing-sources.test.mjs'));
    assert.ok(plan.files.includes('cli.test.mjs'));
    assert.ok(plan.files.includes('promptobus-review.test.mjs'));
  });
}

test('lifecycle paths select the historic failures and neighbouring contracts', () => {
  for (const rel of ['lib/stop.ts', 'lib/codex-retire.ts', 'lib/lead.ts']) {
    const plan = select([rel]);
    assert.equal(plan.full, false, rel);
    assert.deepEqual(plan.selectedGroups, ['lifecycle']);
    for (const name of [
      'lead-lifecycle.test.mjs',
      'promptobus-adapter.test.mjs',
      'scenario-delivery.test.mjs',
      'documentation-contract.test.mjs',
    ])
      assert.ok(plan.files.includes(name), name);
    assert.ok(plan.omittedFiles.includes('cli.test.mjs'));
    assert.ok(plan.reasons.some((reason) => reason.includes(rel)));
  }
});

test('the lead diff and explicit lifecycle set cover managed launches and Stop', () => {
  const all = testFiles(here);
  const lead = selector.selectTests(['lib/lead.ts'], all);
  assert.deepEqual(lead.selectedGroups, ['lifecycle']);
  assert.deepEqual(selector.selectTests([], all, true).files, lead.files);
  assert.deepEqual(selector.selectTests(['test/lead-cli.mjs'], all).files, lead.files);
  assert.deepEqual(selector.selectTests(['test/registry.test.mjs'], all).selectedGroups, ['integration', 'lifecycle']);
  const selected = lead.files.map((file) => path.posix.basename(file));
  for (const name of [
    'lead-concurrency.test.mjs',
    'lead-empty-recovery.test.mjs',
    'lead-lifecycle.test.mjs',
    'lead-startup-cleanup-race.test.mjs',
    'lead-startup-ownership.test.mjs',
    'lead-unbound-launcher.test.mjs',
    'cursor-shared-root.test.mjs',
    'driver-service.test.mjs',
    'lead-contract.test.mjs',
    'lifecycle-dispatch.test.mjs',
    'managed-root-claude.test.mjs',
    'managed-launch-cleanup.test.mjs',
    'managed-role-launch.test.mjs',
    'native-participant-context.test.mjs',
    'native-resume.test.mjs',
    'registry.test.mjs',
    'shared-warden-lifecycle.test.mjs',
    'native-role-matrix.test.mjs',
    'opencode-root-stop.test.mjs',
    'unrated-selection.test.mjs',
  ])
    assert.ok(selected.includes(name), name);
});

test('shared protocol and transport dependencies require the complete suite', () => {
  for (const rel of ['src/protocol.ts', 'src/bus/model.ts', 'src/mcp/tools.ts', 'lib/exec.js']) {
    const plan = select([rel]);
    assert.equal(plan.full, true, rel);
    assert.deepEqual(plan.files, [...files].sort(), rel);
    assert.deepEqual(plan.omittedGroups, []);
  }
});

test('unmapped production, fixture, runner, config, dependency and documentation changes require full', () => {
  for (const rel of [
    'lib/new-module.js',
    'test/fixtures/model-routing/snapshot.json',
    'test/home.mjs',
    'test/run.mjs',
    'test/groups.mjs',
    'scripts/test-local.mjs',
    'package.json',
    'package-lock.json',
    'backslop.json',
    'docs/archive/LOG.md',
    'README.md',
  ]) {
    const plan = select([rel]);
    assert.equal(plan.full, true, rel);
    assert.ok(
      plan.reasons.some((reason) => reason.includes(rel)),
      rel,
    );
  }
});

test('the Codex Stop receipt helper selects all of its consumers', () => {
  const consumers = [
    'native-lifecycle-closure.test.mjs',
    'native-teamlead-stop.test.mjs',
    'shared-service-stop-retirement.test.mjs',
  ];
  const plan = selector.selectTests(['test/codex-stop-receipt.mjs'], [...consumers, 'store.test.mjs']);
  assert.deepEqual(plan.selectedGroups, ['integration', 'lifecycle']);
  assert.deepEqual(plan.files, consumers);
});

test('empty input runs the complete suite instead of certifying zero tests', () => {
  assert.equal(select([]).full, true);
  assert.deepEqual(select([]).files, [...files].sort());
});

function git(dir, ...args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function repo() {
  const dir = makeSandbox('promptobus-runner-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  for (const rel of ['lib/fuzzy.js', 'lib/model-routing/history.js', 'test/store.test.mjs']) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), 'export const original = true;\n');
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}
function changes(dir, base) {
  return selector.changedPaths(dir, base);
}

test('Git rename selection includes both old and new names and unions groups', () => {
  const { dir, base } = repo();
  git(dir, 'mv', 'test/store.test.mjs', 'test/model-routing-resolver.test.mjs');
  const input = changes(dir, base);
  assert.ok(input.paths.includes('test/store.test.mjs'));
  assert.ok(input.paths.includes('test/model-routing-resolver.test.mjs'));
  assert.deepEqual(select(input.paths).selectedGroups, ['model-routing', 'store']);
});

test('Git deletion retains the removed production path for dependent selection', () => {
  const { dir, base } = repo();
  git(dir, 'rm', '-q', 'lib/model-routing/history.js');
  const input = changes(dir, base);
  assert.ok(input.paths.includes('lib/model-routing/history.js'));
  assert.deepEqual(select(input.paths).selectedGroups, ['integration', 'lifecycle', 'model-routing']);
});

test('Git selection includes committed, staged, unstaged and untracked dirty input', () => {
  const { dir, base } = repo();
  writeFileSync(path.join(dir, 'lib/fuzzy.js'), 'export const original = false;\n');
  git(dir, 'add', 'lib/fuzzy.js');
  git(dir, 'commit', '-qm', 'change');
  writeFileSync(path.join(dir, 'test/store.test.mjs'), 'export const staged = true;\n');
  git(dir, 'add', 'test/store.test.mjs');
  writeFileSync(path.join(dir, 'lib/model-routing/history.js'), 'export const dirty = true;\n');
  writeFileSync(path.join(dir, 'unknown file\nwith space.js'), 'export const unknown = true;\n');
  const input = changes(dir, base);
  assert.equal(input.base, base);
  assert.deepEqual(
    input.paths,
    ['lib/fuzzy.js', 'lib/model-routing/history.js', 'test/store.test.mjs', 'unknown file\nwith space.js'].sort(),
  );
  assert.equal(select(input.paths).full, true);
});

test('invalid explicit Git base refuses before running tests', () => {
  const { dir } = repo();
  assert.throws(() => changes(dir, 'missing-base'), /base/);
});

function runnerCopy() {
  const dir = makeSandbox('promptobus-runner-');
  for (const name of [
    'hygiene.mjs',
    'home.mjs',
    'kernel-read-shapes.mjs',
    'ledger.mjs',
    'discovery.mjs',
    'verdict.mjs',
  ]) {
    copyFileSync(path.join(here, name), path.join(dir, name));
  }
  writeFileSync(path.join(dir, 'run.mjs'), privateRunnerCopySource());
  const sweep = readFileSync(path.join(here, 'tmpdir-sweep.mjs'), 'utf8')
    .replace(
      "'../scripts/canary-runs.mjs'",
      JSON.stringify(pathToFileURL(path.join(here, '..', 'scripts/canary-runs.mjs')).href),
    )
    .replace(
      "'./service-test-directory.mjs'",
      JSON.stringify(pathToFileURL(path.join(here, 'service-test-directory.mjs')).href),
    );
  writeFileSync(path.join(dir, 'tmpdir-sweep.mjs'), sweep);
  return dir;
}
function run(dir, names, env = {}) {
  return spawnSync(process.execPath, [path.join(dir, 'run.mjs'), '--files', ...names], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

test('selected runner files omit unselected failing tests and keep their output counts', () => {
  const dir = runnerCopy();
  writeFileSync(path.join(dir, 'chosen.test.mjs'), "import test from 'node:test'; test('selected', () => {});\n");
  writeFileSync(path.join(dir, 'omitted.test.mjs'), "console.log('UNSELECTED FILE RAN'); process.exitCode = 1;\n");
  const result = run(dir, ['chosen.test.mjs']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /1\/1 test files passed/);
  assert.doesNotMatch(result.stdout, /UNSELECTED FILE RAN/);
});

test(
  'both copied runner sweeps stay private even when the inherited TMPDIR points elsewhere',
  { skip: process.platform === 'win32' },
  () => {
    const dir = runnerCopy(),
      ambient = makeSandbox('promptobus-runner-');
    const aged = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const sandboxName = 'promptobus-sweep-copy-control',
      socketName = 'a2s-copy-control';
    for (const parent of [dir, ambient])
      for (const name of [sandboxName, socketName]) {
        const target = path.join(parent, name);
        mkdirSync(target);
        utimesSync(target, aged, aged);
      }
    writeFileSync(path.join(dir, 'chosen.test.mjs'), "import test from 'node:test'; test('selected', () => {});\n");
    const child = spawnSync(process.execPath, [path.join(dir, 'run.mjs'), '--files', 'chosen.test.mjs'], {
      env: { ...process.env, TMPDIR: ambient },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.equal(existsSync(path.join(dir, sandboxName)), false, 'private sandbox root was not swept');
    assert.equal(existsSync(path.join(dir, socketName)), false, 'private socket root was not swept');
    assert.equal(existsSync(path.join(ambient, sandboxName)), true, 'inherited sandbox root was touched');
    assert.equal(existsSync(path.join(ambient, socketName)), true, 'inherited socket root was touched');
  },
);

test('a deliberately broken dependent test is selected and actually reddens its verdict', () => {
  const plan = select(['lib/model-routing/history.js']);
  const dir = runnerCopy();
  for (const name of files)
    writeFileSync(path.join(dir, name), "import test from 'node:test'; test('selected', () => {});\n");
  writeFileSync(
    path.join(dir, 'promptobus-review.test.mjs'),
    "import assert from 'node:assert/strict'; import test from 'node:test'; test('dependent review verdict', () => assert.equal(1, 2));\n",
  );
  const result = run(dir, plan.files);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /dependent review verdict/);
  assert.match(result.stdout, /1 !== 2/);
  assert.match(result.stderr, /1 of 8 files failed/);
  assert.doesNotMatch(result.stdout, /▸ store.test.mjs/);
});

test('runner refuses empty, unknown, duplicate and escaping file selections before execution', () => {
  const dir = runnerCopy();
  writeFileSync(path.join(dir, 'chosen.test.mjs'), "console.log('FILE EXECUTED');\n");
  for (const names of [
    [],
    ['*.test.mjs'],
    ['missing.test.mjs'],
    ['../chosen.test.mjs'],
    ['chosen.test.mjs', 'chosen.test.mjs'],
  ]) {
    const result = run(dir, names);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /FILE EXECUTED/);
    assert.match(result.stderr, /selection/);
  }
});

test(
  'runner dispatches only a complete contained-service opt-in and bypasses the suite sweep',
  { skip: process.platform === 'win32' },
  () => {
    const dir = runnerCopy(),
      bin = path.join(dir, 'stub-bin');
    const control = path.join(dir, 'promptobus-sweep-contained-control');
    const aged = new Date(Date.now() - 2 * 60 * 60 * 1000);
    mkdirSync(control);
    utimesSync(control, aged, aged);
    writeFileSync(path.join(dir, 'chosen.test.mjs'), "console.log('FILE EXECUTED');\n");
    stubCommand(bin, 'python3', 'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 7;');
    const args = [
      '--contained-service',
      '--disposable-linux',
      '--work',
      '/pb-contained-check',
      '--uid',
      '20001',
      '--gid',
      '20002',
    ];
    const invoke = (options) =>
      spawnSync(process.execPath, [path.join(dir, 'run.mjs'), ...options], {
        env: { ...process.env, PATH: bin },
        encoding: 'utf8',
        timeout: 20_000,
      });
    for (const options of [
      args.slice(0, -1),
      args.filter((_, index) => index !== 1),
      [...args, '--files', 'chosen.test.mjs'],
      ['--files', 'chosen.test.mjs', ...args],
      args.map((x) => (x === '20001' ? '0' : x)),
      args.map((x) => (x === '20002' ? '4294967295' : x)),
      args.map((x) => (x === '20002' ? '1\n' : x)),
      args.map((x) => (x === '/pb-contained-check' ? '/tmp/elsewhere' : x)),
    ]) {
      const denied = invoke(options);
      assert.equal(denied.status, 1, JSON.stringify(options) + denied.stderr);
      assert.match(denied.stderr, /✖ (use --contained-service|invalid test file selection)/);
      assert.equal(denied.stdout, '');
      assert.ok(existsSync(control));
    }
    const accepted = invoke(args);
    assert.equal(accepted.status, 7, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), [
      '-I',
      path.join(realpathSync(dir), 'contained-service-job.py'),
      ...args.slice(1),
    ]);
    assert.ok(existsSync(control));
  },
);

test('default runner still executes every test file and propagates failure', () => {
  const dir = runnerCopy();
  writeFileSync(path.join(dir, 'a.test.mjs'), "console.log('DEFAULT A');\n");
  writeFileSync(path.join(dir, 'b.test.mjs'), "console.log('DEFAULT B'); process.exitCode = 1;\n");
  const result = spawnSync(process.execPath, [path.join(dir, 'run.mjs')], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /DEFAULT A/);
  assert.match(result.stdout, /DEFAULT B/);
});

test('local command requires an explicit base instead of guessing a remote', () => {
  const result = spawnSync(process.execPath, [path.join(here, '..', 'scripts/test-local.mjs')], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--base/);
});

function localCopy() {
  const dir = runnerCopy();
  mkdirSync(path.join(dir, 'test'));
  mkdirSync(path.join(dir, 'scripts'));
  for (const name of [
    'run.mjs',
    'hygiene.mjs',
    'home.mjs',
    'tmpdir-sweep.mjs',
    'kernel-read-shapes.mjs',
    'ledger.mjs',
    'discovery.mjs',
    'verdict.mjs',
  ]) {
    copyFileSync(path.join(dir, name), path.join(dir, 'test', name));
  }
  copyFileSync(path.join(here, 'groups.mjs'), path.join(dir, 'test/groups.mjs'));
  copyFileSync(path.join(here, '../scripts/test-local.mjs'), path.join(dir, 'scripts/test-local.mjs'));
  writeFileSync(path.join(dir, 'build.cjs'), "require('fs').writeFileSync('built', 'yes')");
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ scripts: { build: 'node build.cjs', 'test:local': 'node scripts/test-local.mjs' } }),
  );
  return dir;
}

function commitFixture(dir) {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'local command base');
  return git(dir, 'rev-parse', 'HEAD');
}

test('local command executes its selected scope and propagates the dependent failure', () => {
  const dir = localCopy();
  for (const name of files)
    writeFileSync(path.join(dir, 'test', name), "import test from 'node:test'; test('selected', () => {});\n");
  const base = commitFixture(dir);
  writeFileSync(
    path.join(dir, 'test/model-routing-sources.test.mjs'),
    "import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; import test from 'node:test'; test('local dependent verdict', () => { assert.ok(existsSync('built')); assert.equal(1, 2); });\n",
  );
  const invoke = (...args) =>
    spawnSync(process.execPath, [path.join(dir, 'scripts/test-local.mjs'), '--base', base, ...args], {
      encoding: 'utf8',
      timeout: 20_000,
    });
  const listed = invoke('--list');
  assert.equal(listed.status, 0, listed.stderr);
  const plan = JSON.parse(listed.stdout);
  assert.deepEqual(plan.selectedGroups, ['model-routing']);
  assert.equal(plan.selectedFileCount, 2);
  assert.equal(plan.omittedFileCount, 10);
  assert.notEqual(plan.dirty, '');
  assert.equal(existsSync(path.join(dir, 'built')), false);
  const result = invoke();
  assert.equal(existsSync(path.join(dir, 'built')), true);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /local dependent verdict/);
  assert.match(result.stdout, /1 !== 2/);
  assert.match(result.stdout, /local command .*test\/run.mjs.*: exit 1/);
  assert.doesNotMatch(result.stdout, /▸ store.test.mjs/);
});

test('local selection is documented with explicit base and full acceptance coverage', () => {
  for (const rel of ['README.md', 'docs/guides/contributing.md', 'docs/reference/README.md']) {
    const text = readFileSync(path.join(here, '..', rel), 'utf8');
    assert.match(text, /npm run test:local -- --base <commit>/, rel);
    assert.match(text, /full (?:suite|acceptance)/, rel);
  }
});

function gitTests(dir) {
  return git(dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.')
    .split('\0')
    .filter((file) => file.endsWith('.test.mjs') && !file.split('/').includes('fixtures'))
    .sort();
}

test('Git inventory independently covers every runnable file and excludes fixtures', () => {
  const tracked = gitTests(here);
  assert.ok(tracked.length > 0);
  assert.deepEqual(testFiles(here), tracked);
  assert.deepEqual(selector.selectTests([], tracked).files, tracked);
});

function verifySuiteSource(file, source) {
  const { program, errors } = parseSync(file, source);
  assert.deepEqual(errors, [], file);
  const declarations = program.body.filter((node) => node.type === 'ImportDeclaration');
  if (file.endsWith('.test.mjs')) {
    assert.ok(
      declarations.some(
        (node) =>
          node.source.value === 'node:test' &&
          node.specifiers.some((s) => s.type === 'ImportDefaultSpecifier' || ['test', 'it'].includes(s.imported?.name)),
      ),
      file + ': missing node:test',
    );
  }
  function checkBinding(id, fn) {
    const [label, condition] = fn.params;
    if (!condition) return;
    if (
      id?.name === 'check' ||
      (['name', 'title', 'label'].includes(label.name) &&
        ['ok', 'passed', 'cond', 'condition'].includes(condition.name))
    ) {
      assert.fail(file + ': verdict wrapper ' + id?.name);
    }
  }
  function dependency({ source }) {
    assert.doesNotMatch(source?.value ?? '', /\/check[.]mjs(?:[?#]|$)/, file + ': old verdict import');
  }
  new Visitor({
    ImportDeclaration: dependency,
    ImportExpression: dependency,
    ExportNamedDeclaration: dependency,
    ExportAllDeclaration: dependency,
    FunctionDeclaration(fn) {
      checkBinding(fn.id, fn);
    },
    VariableDeclarator({ id, init }) {
      if (init?.params) checkBinding(id, init);
    },
    CallExpression({ callee, arguments: args }) {
      if (callee.name === 'check' && ['Literal', 'TemplateLiteral'].includes(args[0]?.type))
        assert.fail(file + ': check call');
    },
  }).visit(program);
}

test('discovered tests use node:test and suite helpers cannot restore a verdict wrapper', () => {
  for (const file of suiteSources(here)) verifySuiteSource(file, readFileSync(path.join(here, file), 'utf8'));
});
test('the suite policy rejects a missing registration import and renamed verdict wrappers', () => {
  assert.throws(() => verifySuiteSource('empty.test.mjs', "import {mock} from 'node:test'"), /missing node:test/);
  assert.throws(
    () => verifySuiteSource('helper.mjs', "import {check as foo} from './check.mjs'"),
    /old verdict import/,
  );
  assert.throws(() => verifySuiteSource('helper.mjs', 'function check(a,b){}'), /verdict wrapper/);
  assert.throws(
    () => verifySuiteSource('helper.mjs', 'const verdict = (name, condition, detail) => {}'),
    /verdict wrapper/,
  );
  assert.throws(() => verifySuiteSource('helper.mjs', "check('case', true)"), /check call/);
  assert.doesNotThrow(() => verifySuiteSource('helper.mjs', 'const check = files => inspect(files); check([])'));
});

test('nested selection preserves identity and excludes fixtures and symlink targets', () => {
  const dir = runnerCopy();
  const file = 'unit/domain/nested.test.mjs';
  mkdirSync(path.join(dir, 'unit/domain/fixtures'), { recursive: true });
  writeFileSync(
    path.join(dir, file),
    "import '../../home.mjs'; import test from 'node:test'; test('nested', () => {});",
  );
  writeFileSync(path.join(dir, 'unit/domain/fixtures/data.test.mjs'), 'throw Error()');
  symlinkSync(path.join(dir, 'unit/domain'), path.join(dir, 'alias'), 'junction');
  assert.deepEqual(testFiles(dir), [file]);
  assert.throws(() => selectFiles([file], [file, 'nested.test.mjs']), /selection/);
  const ledger = path.join(dir, 'ledger.jsonl');
  writeFileSync(
    ledger,
    JSON.stringify({ kind: 'file', file: 'nested.test.mjs', run: 'old', outcome: 'pass', ms: 50 }) + '\n',
  );
  const result = run(dir, ['nested.test.mjs'], { PROMPTOBUS_TEST_LEDGER: ledger });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /▸ unit\/domain\/nested.test.mjs/);
  assert.match(result.stdout, /0 of 1 files have history/);
  const [, record, summary] = readFileSync(ledger, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(record.file, file);
  assert.equal(record.outcome, 'pass');
  assert.equal(summary.run, record.run);
  assert.equal(summary.partial, true);
  writeFileSync(path.join(dir, 'nested.test.mjs'), '');
  assert.throws(() => testFiles(dir), /duplicate/);
});

test('a summary on stdout cannot certify an empty file or an interrupted final scenario', () => {
  const dir = runnerCopy();
  const cases = {
    empty: "console.log('1/1 passed')",
    early: "import test from 'node:test'; await test('first', () => {}); await test('last', () => process.exit(0))",
    broken: "import './missing.mjs'",
    signal: "process.kill(process.pid, 'SIGKILL')",
    code: 'process.exit(7)',
    cancelled:
      "import test from 'node:test'; test('ordinary failure',()=>{throw Error()}); test('interrupted',{signal:AbortSignal.abort()},()=>{})",
    unnamed: "import test from 'node:test'; test(() => {})",
    unsettled: "import test from 'node:test'; await test('read input',()=>{}); await new Promise(()=>{})",
  };
  const names = Object.keys(cases).map((key) => key + '.test.mjs');
  for (const [key, body] of Object.entries(cases)) writeFileSync(path.join(dir, key + '.test.mjs'), body);
  const result = run(dir, names);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /notRun: premature exit/);
  assert.match(result.stdout, /notRun: no completed checks/);
  assert.match(result.stdout, /ERR_MODULE_NOT_FOUND/);
  assert.match(result.stderr, /signal SIGKILL/);
  assert.match(result.stderr, /code 7/);
  assert.match(result.stdout, /notRun: unnamed test/);
  assert.match(result.stdout, /notRun: cancelled test/);
  assert.match(result.stdout, /abort: process exited with code 13 after "read input"/);
  assert.match(result.stderr, /8 of 8 files failed/);
});

test('a truncated verdict record cannot certify an otherwise successful process', () => {
  const dir = runnerCopy();
  writeFileSync(
    path.join(dir, 'incomplete.test.mjs'),
    `
    import { writeFileSync } from 'node:fs';
    import test from 'node:test';
    test('completed', () => {});
    const metadata = new URL(process.execArgv[process.execArgv.indexOf('--import')+1]).searchParams.get('metadata');
    process.on('exit', () => writeFileSync(metadata, '{"passed":1}'));
  `,
  );
  const result = run(dir, ['incomplete.test.mjs']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^✖ incomplete[.]test[.]mjs — failed [(]notRun: incomplete verdict metadata[)]$/m);
});

test('a skipped node:test file preserves its multiline reason and cannot certify a run', () => {
  const dir = runnerCopy();
  writeFileSync(
    path.join(dir, 'skip.test.mjs'),
    "import test from 'node:test'; test('socket', {skip:'denied\\nby sandbox'}, () => {});",
  );
  const ledger = path.join(dir, 'ledger.jsonl');
  const result = run(dir, ['skip.test.mjs'], { PROMPTOBUS_TEST_LEDGER: ledger });
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8').split('\n')[0]).outcome, 'skip');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /↷ SKIP socket — denied by sandbox/);
  assert.match(result.stderr, /notRun: all checks skipped/);
});

for (const nested of [false, true]) {
  test(`lead-only diff and --lifecycle run the same ${nested ? 'nested' : 'flat'} case exactly once`, () => {
    const dir = localCopy();
    const file = (nested ? 'integration/lead/' : '') + 'lead-lifecycle.test.mjs';
    for (const name of [file, 'cli.test.mjs', 'fixtures/lead-lifecycle.test.mjs', 'scenario-delivery.test.mjs']) {
      const target = path.join(dir, 'test', name);
      mkdirSync(path.dirname(target), { recursive: true });
      if (name.startsWith('fixtures/')) writeFileSync(target, Buffer.from([0, 255]));
      else writeFileSync(target, `import test from 'node:test'; test('executed ${path.basename(name)}', () => {});`);
    }
    mkdirSync(path.join(dir, 'lib'));
    writeFileSync(path.join(dir, 'lib/lead.ts'), '');
    writeFileSync(path.join(dir, '.gitignore'), 'built\n');
    const base = commitFixture(dir);
    const root = path.join(dir, 'test');
    const expected = [file, 'cli.test.mjs', 'scenario-delivery.test.mjs'].sort();
    assert.deepEqual(gitTests(root), expected);
    assert.deepEqual(testFiles(root), expected);
    writeFileSync(path.join(dir, 'lib/lead.ts'), 'export {};');
    for (const flags of [[], ['--lifecycle']]) {
      const result = spawnSync('npm', ['run', 'test:local', '--', '--base', base, ...flags], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const plan = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.indexOf('\n}') + 2));
      assert.equal(plan.full, false);
      assert.deepEqual(plan.paths, ['lib/lead.ts']);
      assert.deepEqual(plan.selectedGroups, ['lifecycle']);
      assert.deepEqual(plan.files, [file, 'scenario-delivery.test.mjs'].sort());
      assert.deepEqual([...result.stdout.matchAll(/^✔ executed (\S+)/gm)].map((m) => m[1]).sort(), [
        'lead-lifecycle.test.mjs',
        'scenario-delivery.test.mjs',
      ]);
    }
  });
}

test(
  'interrupt names unstarted files and removes the active run home',
  { skip: process.platform === 'win32' && 'POSIX signals' },
  async () => {
    const dir = runnerCopy();
    const marker = path.join(dir, 'ready');
    writeFileSync(
      path.join(dir, 'a.test.mjs'),
      `import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, process.env.HOME); setTimeout(() => {}, 15000);`,
    );
    writeFileSync(path.join(dir, 'b.test.mjs'), "throw Error('must not start')");
    const child = spawn(process.execPath, [path.join(dir, 'run.mjs')], {
      env: { ...process.env, PROMPTOBUS_TEST_POOL: '1' },
      timeout: 20000,
    });
    const closed = once(child, 'close');
    let error = '';
    child.stderr.on('data', (data) => {
      error += data;
    });
    try {
      assert.ok(await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8'), { timeoutMs: 10000 }), error);
      const home = readFileSync(marker, 'utf8');
      assert.ok(existsSync(home));
      child.kill('SIGINT');
      assert.deepEqual(await closed, [130, null], error);
      assert.match(error, /run interrupted \(SIGINT\) on a.test.mjs/);
      assert.match(error, /notRun: b.test.mjs/);
      assert.equal(existsSync(home), false);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
      await closed;
    }
  },
);
