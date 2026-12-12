import './home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { markLimitAtStart } from '../lib/driver-claude.js';
import { liftoffParticipant } from '../lib/liftoff.js';
import { readSnapshot } from '../lib/model-routing/cache.js';
import { loadCatalog } from '../lib/model-routing/catalog.js';
import { readTelemetry, telemetryFileOf } from '../lib/model-routing/telemetry.js';
import { preflight } from '../lib/model-routing/preflight.js';
import * as store from '../lib/store.js';
import { liveRoutingEnv } from '../scripts/live-entry.mjs';
import { answeringStub } from './routing-stubs.mjs';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const bin = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));

async function exhaustAtLift(host, workspace) {
  await preflight({
    host,
    harnesses: ['claude'],
    adapterFor: () =>
      answeringStub({
        state: 'available',
        reason: null,
        message: 'fixture',
        source: 'probe',
        checkedAt: new Date().toISOString(),
        resetAt: null,
      }),
  });
  assert.equal(readSnapshot(host).harnesses.claude.state, 'available');

  await assert.rejects(
    liftoffParticipant({
      tool: { bin: 'node' },
      argv: ['-e', 'console.error("You hit your fixture limit"); process.exit(7)'],
      cwd: workspace,
      env: process.env,
      name: 'fixture',
      role: 'worker',
      sayLimit: (output) => markLimitAtStart(host, output),
    }),
    /exited with code 7.*now marked exhausted/,
  );
  assert.equal(readSnapshot(host).harnesses.claude.state, 'exhausted');
}

async function exercise(t, isolated) {
  const root = makeSandbox('promptobus-telemetry-');
  const userHome = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const routingStateDir = path.join(root, 'model-routing');
  const userRouting = path.join(userHome, '.promptobus', 'model-routing');
  const userOverlay = path.join(userHome, '.promptobus', 'model-routing.json');
  mkdirSync(path.dirname(userOverlay), { recursive: true });
  mkdirSync(workspace);
  writeHostConfig(workspace);
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = userHome;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });

  const options = { cwd: workspace };
  const base = createStandaloneHost(options);
  const host = isolated ? createStandaloneHost({ ...options, routingStateDir }) : base;
  const stateDir = isolated ? routingStateDir : userRouting;
  const home = host.promptobusHome();
  assert.deepEqual(host.routingPaths().overlays, [
    { id: 'user', path: userOverlay },
    { id: 'workspace', path: path.join(home, 'model-routing.json'), writable: true },
  ]);
  assert.equal(host.harnessStateHome('claude'), path.join(userHome, '.promptobus', 'claude'));

  const overlay = (strategy) => `${JSON.stringify({ schemaVersion: 1, account: { claude: { plan: strategy } } })}\n`;
  writeFileSync(userOverlay, overlay('economy'));
  assert.equal(loadCatalog({ host }).policy.account.claude.plan, 'economy');
  mkdirSync(home, { recursive: true });
  const workspaceOverlay = path.join(home, 'model-routing.json');
  writeFileSync(workspaceOverlay, overlay('speed'));
  assert.equal(loadCatalog({ host }).policy.account.claude.plan, 'speed');
  assert.equal(existsSync(userRouting), false);
  assert.equal(existsSync(routingStateDir), false);
  t.diagnostic(`before: neither ${userRouting} nor ${routingStateDir} exists`);
  await exhaustAtLift(host, workspace);
  const id = 'routing-fixture';
  const owner = 'fixture-owner';
  store.createTask(home, { id, title: 'Fixture', owner });
  store.upsertParticipant(
    home,
    id,
    store.participantRecord('worker:fixture', {
      harness: 'claude',
      model: 'fake-model',
      sessionId: 'fixture-session',
    }),
  );
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: owner, CODEX_HOME: path.join(userHome, 'codex-auth') };
  const isolatedEnv = liveRoutingEnv(root, { ...env, PROMPTOBUS_ROUTING_STATE_DIR: path.join(root, 'foreign') });
  assert.deepEqual(isolatedEnv, { ...env, PROMPTOBUS_ROUTING_STATE_DIR: routingStateDir });
  const mark = (revision, outcome, ...extra) => {
    const confirmed = spawnSync(
      process.execPath,
      [
        bin,
        'models',
        'feedback',
        '--task',
        id,
        '--participant',
        'worker:fixture',
        '--work',
        'issue',
        '--revision',
        revision,
        '--outcome',
        outcome,
        ...extra,
      ],
      { cwd: workspace, encoding: 'utf8', env: isolated ? isolatedEnv : env },
    );
    assert.equal(confirmed.status, 0, confirmed.stderr);
    return JSON.parse(confirmed.stdout).attempts;
  };
  const [event] = mark('a', 'changes');
  const corrected = () => mark('b', 'corrected', '--previous', event.id);
  const [a, b] = corrected();
  assert.equal(a.outcome, 'changes');
  assert.equal(b.outcome, 'corrected');
  assert.equal(a.generation, b.generation);
  assert.notEqual(a.id, b.id);
  assert.equal(b.total.tokens, null);
  assert.deepEqual(corrected(), [a, b]);
  assert.deepEqual(
    mark('a', 'unknown').map((r) => r.outcome),
    ['unknown', 'unknown'],
  );
  mark('a', 'changes');
  corrected();
  const closed = spawnSync(process.execPath, [bin, 'done', '--task', id, '--keep-sessions'], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 5000,
    env: isolated ? isolatedEnv : env,
  });
  assert.equal(closed.status, 0, `${closed.error ?? ''}\n${closed.stdout}${closed.stderr}`);
  t.diagnostic(`done CLI exited ${closed.status}: ${closed.stdout.trim()}`);
  const learned = JSON.parse(readFileSync(path.join(stateDir, 'outcomes.json'), 'utf8')).attempts;
  assert.deepEqual(Object.keys(learned), [event.id, b.id]);
  assert.equal(learned[event.id].outcome, 'changes');
  assert.equal(learned[b.id].outcome, 'corrected');
  assert.equal(host.routingPaths().cacheFile, path.join(stateDir, 'cache.json'));
  assert.equal(path.dirname(telemetryFileOf(host)), stateDir);
  assert.deepEqual(
    readTelemetry(host)
      .records.filter((row) => row.role === 'worker')
      .map((row) => row.model),
    ['fake-model'],
  );
  assert.deepEqual(readdirSync(stateDir).sort(), ['cache.json', 'outcomes.json', 'telemetry.jsonl']);
  assert.equal(existsSync(isolated ? userRouting : routingStateDir), false);
  assert.deepEqual(
    readdirSync(path.dirname(userOverlay)).sort(),
    isolated ? ['model-routing.json'] : ['model-routing', 'model-routing.json'],
  );
  assert.equal(readFileSync(userOverlay, 'utf8'), overlay('economy'));
  assert.equal(readFileSync(workspaceOverlay, 'utf8'), overlay('speed'));
  t.diagnostic(`after: cache.json and telemetry.jsonl in ${stateDir}; fixture overlay unchanged`);
}

test('standalone defaults put preflight, refused-lift and done state in the fixture home', (t) => exercise(t, false));
test('standalone explicit routing state isolates the same writes from the fixture home', (t) => exercise(t, true));

test('standalone refuses a relative routing state directory instead of falling back', () => {
  assert.throws(() => createStandaloneHost({ routingStateDir: 'relative-fixture' }), /must be absolute/);
});
for (const mode of ['directory', 'link'])
  test('routing fixture preserves an inherited home ' + mode, () => {
    const root = makeSandbox('promptobus-routing-inherited-');
    writeHostConfig(root, { tools: ['codex'] });
    const foreign = path.join(root, 'foreign');
    const state = path.join(foreign, '.promptobus', 'model-routing');
    mkdirSync(state, { recursive: true });
    const files = [path.join(foreign, '.promptobus', 'model-routing.json'), path.join(state, 'cache.json')];
    const contents = [
      '{"schemaVersion":2,"account":{"codex":{"covered":["test-only"]}}}',
      '{"schemaVersion":2,"harnesses":{}}',
    ];
    files.forEach((f, i) => writeFileSync(f, contents[i]));
    const home = mode === 'directory' ? foreign : path.join(root, 'link');
    if (mode === 'link') symlinkSync(foreign, home, 'junction');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PROMPTOBUS_ROUTING_STATE_DIR: state,
      CLAUDE_CONFIG_DIR: foreign,
      CODEX_HOME: foreign,
    };
    const run = (args) => {
      const child = spawnSync(process.execPath, args, { env, encoding: 'utf8', cwd: root });
      assert.equal(child.status, 0, child.stderr + child.stdout);
      assert.deepEqual(
        files.map((f) => readFileSync(f, 'utf8')),
        contents,
      );
    };
    run([
      '--test',
      '--test-name-pattern=^registry rejects incomplete drivers and isolates its own keys$',
      fileURLToPath(new URL('./driver.test.mjs', import.meta.url)),
    ]);
    run([
      '--input-type=module',
      '-e',
      `
    import { seedDriver } from ${JSON.stringify(new URL('./routing-fixture.mjs', import.meta.url).href)};
    import { createStandaloneHost } from ${JSON.stringify(new URL('../dist/host-index.js', import.meta.url).href)};
    import { readFileSync, renameSync, symlinkSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    import os from 'node:os';
    import path from 'node:path';
    seedDriver('mock','local');
    const paths=createStandaloneHost({cwd:process.cwd()}).routingPaths();
    assert.equal(process.env.HOME,process.env.USERPROFILE);
    assert.equal(process.env.CLAUDE_CONFIG_DIR,path.join(os.homedir(),'.claude'));
    assert.equal(process.env.CODEX_HOME,undefined);
    assert.equal(process.env.PROMPTOBUS_ROUTING_STATE_DIR,undefined);
    assert.equal(JSON.parse(readFileSync(paths.cacheFile)).harnesses.mock.models[0].model,'local');
    const result=execFileSync(process.execPath,[process.argv[1],'models','--harness','codex','--model','gpt-5.4','--no-probe','--json'],{encoding:'utf8'});
    assert.equal(JSON.parse(result).chosen.model,'gpt-5.4');
    const own=path.dirname(paths.cacheFile);
    renameSync(own,own+'-saved');
    symlinkSync(process.argv[2],own,'junction');
    assert.throws(()=>seedDriver('second','other'),/Routing fixture directory changed/);
  `,
      bin,
      state,
    ]);
  });
