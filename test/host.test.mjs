// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sourceFile } from './source-files.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

function workspace(t, prefix) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createStandaloneHost lifts two independent hosts in one process', async (t) => {
  const { createStandaloneHost, isPromptobusHost, HOST_KIND } = await import('../dist/host-index.js');
  const dirA = workspace(t, 'promptobus-host-a-');
  const dirB = workspace(t, 'promptobus-host-b-');
  const a = createStandaloneHost({ cwd: dirA, commandName: 'alpha', extraEnv: { MARK: 'a' } });
  const b = createStandaloneHost({ cwd: dirB, commandName: 'beta', extraEnv: { MARK: 'b' } });
  assert.equal(a.kind, HOST_KIND);
  assert.equal(isPromptobusHost(a), true);
  assert.notEqual(a, b);
  assert.equal(a.commandName, 'alpha');
  assert.equal(b.commandName, 'beta');
  assert.equal(a.extraEnv().MARK, 'a');
  assert.equal(b.extraEnv().MARK, 'b');
  assert.equal(
    a.memorySection(() => 'x'),
    null,
  );
  assert.deepEqual(a.participantDenyTools('approver'), { tools: [], complete: true });
  assert.equal(b.toolsManifestRel(), 'promptobus.json');
  assert.notEqual(a.workspaceRoot(), b.workspaceRoot());
  assert.equal(a.version, JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.equal(a.locale, 'en');
  assert.equal(a.inWorkspace(dirA), true);
  assert.equal(a.inWorkspace(dirB), false);
  // cloneOf: a clone below the root by its path, the root itself and the outside — null.
  mkdirSync(path.join(dirA, 'g', 'r', '.git'), { recursive: true });
  assert.deepEqual(a.cloneOf(path.join(dirA, 'g', 'r', 'src')), { abs: path.join(dirA, 'g', 'r'), nsPath: 'g/r' });
  assert.equal(a.cloneOf(path.join(dirA, 'g')), null);
  assert.equal(a.cloneOf(dirA), null);
  assert.equal(a.cloneOf(dirB), null);
  assert.equal(a.findRoot(dirA), path.resolve(dirA));
  assert.equal(a.cloneHint('x'), 'git clone <url> x');
  assert.equal(a.formatNpx(['clone', 'x']), 'npx alpha clone x');
  assert.equal(a.installManifestRel(), path.join('.promptobus', 'manifest.json'));
  assert.equal(a.promptobusHome(), path.join(dirA, '.promptobus'));
});

test('every type src/host.ts exports leaves through both entry points', () => {
  // A type declared in `src/host.ts` and forgotten in an entry point is invisible
  // to `tsc` — the interface compiles, the package builds, and only a consumer
  // writing `import type { … } from 'promptobus/host'` finds out. That is the
  // same shape of drift the `bin` field of HostToolBin carries a comment about.
  // Checked on the emitted declarations, not the source: the entry point's job
  // is what reaches `dist/`.
  //
  // The names are READ from the source, not listed here. A list is a second place
  // to remember, and it was already forgotten once: this check named two types on
  // purpose while `HostClone` — older than both — was in neither entry point.
  const src = readFileSync(path.join(ROOT, 'src', 'host.ts'), 'utf8');
  const declared = [...src.matchAll(/^export (?:interface|type) (\w+)/gm)].map((m) => m[1]);
  // The floor is the count at the time of writing: a regex that stopped matching
  // would leave the loop below with nothing to check and the file green.
  assert.ok(declared.length >= 12, declared.join(' '));
  for (const entry of ['host-index.d.ts', 'index.d.ts']) {
    const text = readFileSync(path.join(ROOT, 'dist', entry), 'utf8');
    for (const name of declared) {
      assert.match(text, new RegExp(`\\b${name}\\b`), `${entry} does not re-export ${name}`);
    }
  }
});

/**
 * Fields an `export interface` declares, doc comments stripped. Two-space indent
 * only, which is what keeps a nested object literal's keys out of the set.
 */
function interfaceFields(src, name) {
  const start = src.indexOf(`export interface ${name} {`);
  assert.notEqual(start, -1, `src/host.ts declares no interface ${name}`);
  const body = src.slice(start, src.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Set([...body.matchAll(/^ {2}([A-Za-z_$][\w$]*)\??\s*:/gm)].map((m) => m[1]));
}

test('every HostToolBin field a driver or an adapter reads is declared', () => {
  // The drift `HostToolBin.bin` carries its own comment about, checked instead of
  // described. `lib/**` is JavaScript: a driver reading `tool.whatever` compiles,
  // builds and ships, and a host implementor is never told to fill the field —
  // `version` lived that way through three drivers and three adapters.
  //
  // Holders are found rather than listed: an identifier this file binds from
  // `resolveToolBin`, plus the parameter named `tool` of `optionRefusal`, which is
  // the driver-contract member (src/driver.ts) the resolved bin is HANDED to — the
  // resolve happened in the caller, so no binding in the driver can reveal it.
  const declared = interfaceFields(readFileSync(path.join(ROOT, 'src', 'host.ts'), 'utf8'), 'HostToolBin');
  const readers = [
    ...readdirSync(path.join(ROOT, 'lib'))
      .filter((n) => /^driver-.+\.(?:js|ts)$/.test(n) && !n.endsWith('.d.ts'))
      .map((n) => path.relative(ROOT, sourceFile(path.join(ROOT, 'lib', n)))),
    ...readdirSync(path.join(ROOT, 'lib', 'model-routing'))
      .filter((n) => /^adapter-.+\.(?:js|ts)$/.test(n) && !n.endsWith('.d.ts'))
      .map((n) => path.relative(ROOT, sourceFile(path.join(ROOT, 'lib', 'model-routing', n)))),
    path.relative(ROOT, sourceFile(path.join(ROOT, 'lib', 'harness-home.js'))),
  ];
  const sourceReaders = [...new Set(readers)].sort();

  const seen = new Map();
  let toolBinReaders = 0;
  for (const rel of sourceReaders) {
    const src = readFileSync(path.join(ROOT, rel), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const readsToolBin =
      /\bresolveToolBin\b|\btoolBin\b/.test(src) || /\bfunction\s+optionRefusal\s*\([^)]*\btool\b/.test(src);
    if (!readsToolBin) continue;
    toolBinReaders += 1;
    const holders = new Set();
    for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\bresolveToolBin\b/g)) holders.add(m[1]);
    if (/\bfunction\s+optionRefusal\s*\([^)]*\btool\b/.test(src)) holders.add('tool');
    // Since the preflight resolves binaries once up front (PB-16.2), an adapter is
    // HANDED its bin as `request.toolBin`: the identifier it binds that field to, or
    // the field itself where it is read in place, is the holder there.
    for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\btoolBin\b/g)) holders.add(m[1]);
    if (/\{[^}]*\btoolBin\b[^}]*\}\s*=/.test(src)) holders.add('toolBin');
    if (/\btoolBin\s*\./.test(src)) holders.add('toolBin');
    // The four adapters destructure it with a rename in the parameter list:
    // `{ toolBin: tool, timeoutMs }`.
    for (const m of src.matchAll(/\btoolBin\s*:\s*([A-Za-z_$][\w$]*)/g)) holders.add(m[1]);
    assert.ok(holders.size, `${rel} holds no tool bin — the scan lost a reader`);
    for (const holder of holders) {
      for (const m of src.matchAll(new RegExp(`\\b${holder}\\??\\.([A-Za-z_$][\\w$]*)`, 'g'))) {
        assert.ok(
          declared.has(m[1]),
          `${rel} reads \`${holder}.${m[1]}\` off a HostToolBin, and src/host.ts declares no such field`,
        );
        seen.set(m[1], (seen.get(m[1]) ?? new Set()).add(rel));
      }
    }
  }

  // This is a reader inventory, not a quota: a changed count needs inspection.
  // The shared driver leaf is not a HostToolBin reader.
  const expectedToolBinReaders = 5;
  assert.equal(
    toolBinReaders,
    expectedToolBinReaders,
    `${toolBinReaders} tool-bin readers: ${sourceReaders.join(' ')}`,
  );
  assert.equal(seen.get('version')?.size, 3, [...(seen.get('version') ?? [])].join(' '));
  assert.ok(
    seen.get('bin')?.size >= 3 && seen.get('ok')?.size >= 3,
    [...seen].map(([f, files]) => `${f}:${files.size}`).join(' '),
  );
});

test('routingPaths keeps the account files out of the per-workspace store', async (t) => {
  // Cache and user overlay follow the account. Only the workspace overlay is writable.
  const { createStandaloneHost } = await import('../dist/host-index.js');
  const dirA = workspace(t, 'promptobus-routing-a-');
  const dirB = workspace(t, 'promptobus-routing-b-');
  const a = createStandaloneHost({ cwd: dirA, commandName: 'alpha' });
  const b = createStandaloneHost({ cwd: dirB, commandName: 'beta' });
  const pa = a.routingPaths();
  const pb = b.routingPaths();

  assert.equal(pa.cacheFile, path.join(homedir(), '.promptobus', 'model-routing', 'cache.json'));
  assert.equal(pa.cacheFile, pb.cacheFile);
  assert.equal(pa.cacheFile.startsWith(a.promptobusHome()), false);

  assert.deepEqual(
    pa.overlays.map((o) => o.id),
    ['user', 'workspace'],
  );
  assert.equal(pa.overlays[0].path, path.join(homedir(), '.promptobus', 'model-routing.json'));
  assert.equal(pa.overlays[0].path, pb.overlays[0].path);
  assert.equal(pa.overlays[1].path, path.join(a.promptobusHome(), 'model-routing.json'));
  assert.equal(pb.overlays[1].path, path.join(b.promptobusHome(), 'model-routing.json'));
  assert.equal(pa.overlays[1].path.startsWith(dirA), true, 'the workspace layer still follows the root');
  assert.notEqual(pa.overlays[1].path, pb.overlays[1].path);
  assert.equal(pa.overlays[1].path, path.join(dirA, '.promptobus', 'model-routing.json'));
  assert.equal(
    pa.overlays
      .filter((o) => o.writable)
      .map((o) => o.id)
      .join(),
    'workspace',
    'exactly one layer is writable, and it is the one the tool writes',
  );
});

test('entry point ./hooks returns a plan without a foreign workspace layout', async () => {
  const { createStandaloneHost } = await import('../dist/host-index.js');
  const { planPromptobusHooks, GUARD_HOOK_EVENT, GUARD_START_EVENT, BUS_HOOK_EVENT } = await import('../dist/hooks.js');
  const host = createStandaloneHost({ cwd: '.', commandName: 'promptobus', binPath: '/bin/pb' });
  const planned = planPromptobusHooks(host);
  assert.ok(planned.settings[GUARD_HOOK_EVENT]);
  assert.ok(planned.settings[GUARD_START_EVENT]);
  // PB-173: the plan is the guard and nothing else. It carried a runner file
  // (`rel`/`text`) and a feed hook, and both are gone.
  assert.deepEqual(Object.keys(planned), ['settings']);
  assert.equal(Object.hasOwn(planned.settings, BUS_HOOK_EVENT), false);
});

for (const [tool, version] of [
  ['alpha', '1.2.3'],
  ['claude', '9.9.9'],
]) {
  test(`explicit cwd reads ${tool} config before applying overrides`, async (t) => {
    const { createStandaloneHost } = await import('../dist/host-index.js');
    const dir = workspace(t, 'promptobus-host-json-');
    if (tool === 'claude') mkdirSync(path.join(dir, 'skills'));
    writeFileSync(
      path.join(dir, 'promptobus.json'),
      `${JSON.stringify({
        commandName: 'fromfile',
        tools: [tool],
        skills: 'skills',
        locale: 'ru',
        version,
      })}\n`,
    );
    const host = createStandaloneHost({ cwd: dir });
    assert.equal(host.commandName, 'fromfile');
    assert.deepEqual(host.declaredTools(), [tool]);
    assert.equal(host.skillsDir(), path.join(dir, 'skills'));
    assert.equal(host.locale, 'ru');
    assert.equal(host.version, version);
    const over = createStandaloneHost({ cwd: dir, config: { commandName: 'over' } });
    assert.equal(over.commandName, 'over');
    assert.deepEqual(over.declaredTools(), [tool]);
    const pinned = createStandaloneHost({ cwd: dir, config: { tools: ['beta'] } });
    writeFileSync(path.join(dir, 'promptobus.json'), '{}');
    assert.equal(host.toolsDeclarationMissing, true);
    assert.deepEqual(host.declaredTools(), []);
    assert.deepEqual(over.declaredTools(), [tool]);
    assert.deepEqual(pinned.declaredTools(), ['beta']);
  });
}

test('standalone answers harnessStateHome for every harness it is asked about', async (t) => {
  const { createStandaloneHost } = await import('../dist/host-index.js');
  const dir = workspace(t, 'promptobus-harness-home-');
  const host = createStandaloneHost({ cwd: dir });
  // The same path the package used to guess: a single-user checkout sets no variable
  // and notices no change. What moved is WHO says it.
  assert.equal(host.harnessStateHome('cursor'), path.join(homedir(), '.promptobus', 'cursor'));
  assert.equal(host.harnessStateHome('codex'), path.join(homedir(), '.promptobus', 'codex'));
});

test('the environment wins over the host, and a host that names none refuses by name', async () => {
  const { bindHarnessHomes, harnessStateHome } = await import('../lib/harness-home.js');
  const { cursorStateHome } = await import('../lib/cursor-persist.js');
  const { codexStateHome } = await import('../lib/codex-session.js');
  try {
    bindHarnessHomes({ harnessStateHome: (h) => `/from-host/${h}` });
    assert.equal(
      cursorStateHome({ PROMPTOBUS_CURSOR_HOME: '/from-env' }),
      '/from-env',
      'the environment is the most local thing anyone said, and it wins',
    );
    assert.equal(cursorStateHome({}), '/from-host/cursor');
    assert.equal(codexStateHome({}), '/from-host/codex');

    // The FIRST binding of a process wins: a second host is ignored rather than
    // moving the registries out from under a run already going. `hostOf` builds a
    // standalone host for a bare root string, and inside a process that entered
    // through `runPromptobus` with a consumer's host that overwrite would send
    // `inspect` somewhere the writes never went.
    bindHarnessHomes({ harnessStateHome: () => '/second-host' });
    assert.equal(cursorStateHome({}), '/from-host/cursor', 'the second binding is ignored');

    // A host that answers `null` is the consumer case the refusal exists for: it named
    // its own variables, the package sees neither, and a guess would land in the real
    // home in silence. Unbinding first is how a caller that MEANS to rebind says so.
    bindHarnessHomes(null);
    bindHarnessHomes({ harnessStateHome: () => null });
    assert.throws(
      () => cursorStateHome({}),
      (e) => {
        assert.equal(e.constructor.name, 'GateError');
        assert.match(e.message, /PROMPTOBUS_CURSOR_HOME/, 'the refusal names the variable');
        assert.match(e.message, /harnessStateHome\('cursor'\)/, 'and the host method');
        return true;
      },
    );
    assert.throws(() => codexStateHome({}), /PROMPTOBUS_CODEX_HOME/);
    // No host bound at all is the same refusal: a host was never asked, not asked and
    // silent — the reader needs the same two names either way.
    bindHarnessHomes(null);
    assert.throws(() => harnessStateHome('cursor', {}), /PROMPTOBUS_CURSOR_HOME/);
  } finally {
    bindHarnessHomes(null);
  }
});

test('registry reads distinguish an undeclared home from a named empty registry', async (t) => {
  const { GateError } = await import('../dist/index.js');
  const { bindHarnessHomes } = await import('../lib/harness-home.js');
  const { readSession: readCursorSession, sessionsDir: cursorSessionsDir } = await import('../lib/cursor-persist.js');
  const {
    registrySessions: listCodexSessions,
    readSession: readCodexSession,
    sessionsDir: codexSessionsDir,
  } = await import('../lib/codex-session.js');
  const { cursorDriver } = await import('../lib/driver-cursor.js');
  const { codexDriver } = await import('../lib/driver-codex.js');
  const dir = workspace(t, 'promptobus-host-empty-registries-');
  const env = process.env;
  t.after(() => {
    process.env = env;
    bindHarnessHomes(null);
  });
  process.env = { ...env };
  delete process.env.PROMPTOBUS_CURSOR_HOME;
  delete process.env.PROMPTOBUS_CODEX_HOME;
  bindHarnessHomes(null);
  const refusal = (harness) => (e) => {
    assert.ok(e instanceof GateError);
    assert.match(e.message, new RegExp(`PROMPTOBUS_${harness.toUpperCase()}_HOME`));
    assert.match(e.message, new RegExp(`harnessStateHome\\('${harness}'\\)`));
    return true;
  };
  for (const [name, driver, readSession, sessionsDir] of [
    ['Cursor', cursorDriver, readCursorSession, cursorSessionsDir],
    ['Codex', codexDriver, readCodexSession, codexSessionsDir],
  ]) {
    const id = name.toLowerCase();
    const missing = refusal(id);
    assert.throws(() => readSession('x'), missing);
    if (id === 'codex') assert.throws(() => listCodexSessions(), missing);
    assert.throws(() => driver.inspect('x'), missing);
    await assert.rejects(driver.stop('x'), missing);
    await assert.rejects(driver.activate({ ref: 'x' }, {}), missing);
    process.env[`PROMPTOBUS_${id.toUpperCase()}_HOME`] = path.join(dir, id);
    mkdirSync(sessionsDir(), { recursive: true });
    assert.equal(readSession('x'), null);
    if (id === 'codex') assert.deepEqual(listCodexSessions(), []);
    const seen = driver.inspect('x');
    assert.equal(seen.state, 'gone');
    assert.match(seen.stall.reason, new RegExp(`no session record in the ${name} registry`));
  }
});

test('the built host declaration carries the writable layer flag a consumer compiles against', () => {
  // `dist/host.d.ts` is what a consumer's `tsc` reads, and `pretest` rebuilds it
  // — so this is not a check that the build ran, it is a check that the FIELD is
  // in the public declaration and not only in a comment. The first consumer's
  // suite compares this declaration, and a layer flag that never reached it
  // would make `readLayers` refuse a host whose types said nothing was missing
  // (ADR-005, PB-25).
  const dts = readFileSync(path.join(ROOT, 'dist', 'host.d.ts'), 'utf8');
  const block = dts.slice(dts.indexOf('interface HostRoutingOverlay'));
  assert.ok(block, 'dist/host.d.ts declares no HostRoutingOverlay');
  assert.match(block.slice(0, block.indexOf('}')), /writable\?: boolean/);
});

const AUTH_OK = JSON.stringify({ loggedIn: true });

test('standalone models --refresh keeps static Claude inventory across version telemetry', async (t) => {
  const { createStandaloneHost } = await import('../dist/host-index.js');
  const { models } = await import('../lib/models.js');
  const { claudeAvailability } = await import('../lib/model-routing/adapter-claude.js');
  const { inventoryFor, MODEL_SCOPE_IDS, claudeDriver } = await import('../lib/driver-claude.js');
  const { stubCommand, writeHostConfig, withStubPath } = await import('./sandbox.mjs');
  const adapterFor = (harness) => {
    assert.equal(harness, 'claude');
    return claudeAvailability(inventoryFor, MODEL_SCOPE_IDS, {
      readCredential: async () => null,
      getJson: async () => {
        throw new Error('the suite does not call the usage endpoint');
      },
    });
  };

  const ask = async (versionLine, { failVersion = false, empty = false, versionReadMs = 0 } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-host-ver-'));
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'calls.log');
    const versionBody = versionReadMs
      ? 'setTimeout(() => process.exit(0), 30_000);'
      : failVersion
        ? 'process.exit(1);'
        : empty
          ? 'process.stdout.write("\\n"); process.exit(0);'
          : `process.stdout.write(${JSON.stringify(`${versionLine}\n`)}); process.exit(0);`;
    stubCommand(
      bin,
      'claude',
      `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (args[0] === '--version') { ${versionBody} }
if (args[0] === 'auth') { process.stdout.write(${JSON.stringify(AUTH_OK)}); process.exit(0); }
process.exit(2);
`,
    );
    writeHostConfig(dir, { tools: ['claude'] });
    const restore = withStubPath(bin);
    try {
      const host = createStandaloneHost({
        cwd: dir,
        commandName: 'promptobus',
        home: path.join(dir, 'home'),
        ...(versionReadMs ? { versionReadMs } : {}),
      });
      assert.equal(host.resolveToolBin('claude').version, undefined);
      assert.equal(existsSync(log), false, 'resolveToolBin must not start claude');
      const refresh = (write) =>
        models(host, { allowPayg: true, refresh: true, json: true, adapterFor, output: { write } });
      const first = [];
      await refresh((chunk) => first.push(String(chunk)));
      const decision = JSON.parse(first.join(''));
      await refresh(() => {});
      const opus = decision.candidates.filter((row) => row.model === 'claude-opus-5-5');
      const calls = readFileSync(log, 'utf8');
      const tool = host.resolveToolBin('claude');
      const versionReads = (calls.match(/^--version$/gm) ?? []).length;
      assert.equal(versionReads, failVersion || empty || versionReadMs ? 2 : 1, calls);
      return {
        opus,
        version: tool.version,
        refusal: claudeDriver.optionRefusal({ effort: 'ultracode', statusCommand: 'status' }, tool),
        calls,
      };
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  for (const [version, options] of [
    ['2.1.263 (Claude Code)'],
    ['2.1.280 (Claude Code)'],
    ['2.1.100 (Claude Code)'],
    ['future Claude build'],
    [undefined, { failVersion: true }],
    [undefined, { empty: true }],
    [undefined, { versionReadMs: 1500 }],
  ]) {
    await t.test(version ?? JSON.stringify(options), async () => {
      const result = await ask(version, options);
      assert.equal(result.version, version);
      assert.ok(result.opus.length > 0, 'the inventory has no claude-opus-5-5 rows');
      for (const row of result.opus) assert.notEqual(row.excluded?.code, 'model-not-in-inventory');
      if (version === '2.1.280 (Claude Code)') {
        assert.ok(
          result.opus.some((row) => !row.excluded),
          'no eligible Opus 5.5 row',
        );
      } else if (version) assert.equal(result.refusal, null);
    });
  }
});
