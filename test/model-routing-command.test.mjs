import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expectFail } from './console.mjs';
import { runPromptobus } from '../lib/cli.js';
import { bindHarnessBins, bindHarnessHomes } from '../lib/harness-home.js';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import { boundSelection, routeLift, models } from '../lib/models.js';
import { createStandaloneHost } from '../dist/host-index.js';
import { listedModels } from '../lib/codex-session.js';
import Ajv2020 from 'ajv/dist/2020.js';
const bin = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
// The first Host binding wins for the lifetime of a CLI process.
function resetHarnessBindings() {
  bindHarnessBins(null);
  bindHarnessHomes(null);
}
test.afterEach(resetHarnessBindings);

function fixture() {
  const root = makeSandbox('promptobus-routing-command-');
  const state = path.join(root, 'state');
  writeFileSync(path.join(root, 'promptobus.json'), JSON.stringify({ tools: ['codex'] }));
  const host = createStandaloneHost({ cwd: root, routingStateDir: state });
  const layer = host.routingPaths().overlays.at(-1).path;
  mkdirSync(path.dirname(layer), { recursive: true });
  const cover = () => writeFileSync(layer, JSON.stringify({ schemaVersion: 2, account: { codex: { covered: true } } }));
  const rows = listedModels({
    data: [
      {
        id: 'A',
        isDefault: true,
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }],
      },
    ],
  });
  const opts = {
    refresh: true,
    adapterFor: () => ({
      probe: () => ({
        state: 'available',
        reason: null,
        source: 'probe',
        checkedAt: new Date().toISOString(),
        message: 'fixture',
        models: rows,
      }),
    }),
  };
  const env = { ...process.env, CODEX_HOME: path.join(root, 'client'), PROMPTOBUS_ROUTING_STATE_DIR: state };
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: 'utf8' });
  const run = (...args) => {
    const r = cli('models', ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const local = async (...args) => {
    resetHarnessBindings();
    const commandHost = createStandaloneHost({ cwd: root, routingStateDir: state });
    let stdout = '';
    const output = { write: (text) => (stdout += text) };
    const previous = process.env.CODEX_HOME;
    // Feedback refreshes the connected source, which reads CODEX_HOME directly.
    const feedback = args[0] === 'feedback';
    if (feedback) process.env.CODEX_HOME = env.CODEX_HOME;
    try {
      const result = await expectFail(() =>
        runPromptobus(['models', ...args], { host: commandHost, cwd: root, env: { ...env }, output }),
      );
      assert.equal(result.failed, false, result.out);
      assert.equal(result.value, 0, result.out);
      if (args[0] !== '--clear-exhausted') return JSON.parse(stdout);
    } finally {
      if (feedback) {
        if (previous === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previous;
      }
      resetHarnessBindings();
    }
  };
  return { root, state, host, cover, rows, opts, cli, run, local };
}
test('empty cache, unknown billing, covered client default and explicit effort through host and CLI', async () => {
  const { host, cover, opts, cli } = fixture();
  await assert.rejects(routeLift(host, { dryRun: true }), /inventory unavailable/);
  await assert.rejects(routeLift(host, opts), /billing unconfirmed/);
  cover();
  const lift = await routeLift(host, opts);
  assert.equal(lift.model, 'A');
  assert.equal(lift.effort, 'high');
  assert.equal((await routeLift(host, { ...opts, effort: 'low' })).effort, 'low');
  await assert.rejects(routeLift(host, { ...opts, effort: 'max' }), /constraint-mismatch/);
  const result = cli('models', '--no-probe', '--json');
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.deepEqual(decision.chosen, lift.decision.chosen);
  const validate = new Ajv2020({ strict: false }).compile(
    JSON.parse(readFileSync(new URL('../schemas/model-routing/decision.schema.json', import.meta.url))),
  );
  assert.ok(validate(decision), JSON.stringify(validate.errors));
  const bad = cli('models', '--strategy', 'quality');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--prefer/);
  await assert.rejects(models(host, { strategy: 'quality' }), /--prefer/);
});
test('ambiguous start is saved once, offers need consent and declines survive a new process', async () => {
  const { host, cover, rows, opts, cli } = fixture();
  cover();
  rows[0].isDefault = false;
  await assert.rejects(routeLift(host, opts), /choose once/);
  const init = cli('models', 'initial', '--no-probe', '--harness', 'codex', '--model', 'A', '--effort', 'low');
  assert.equal(init.status, 0, init.stderr);
  assert.equal((await routeLift(host, opts)).effort, 'low');
  rows.push({ model: 'B' });
  let lift = await routeLift(host, opts);
  assert.equal(lift.model, 'A');
  assert.equal(lift.decision.offer.model, 'B');
  lift = await routeLift(host, {
    ...opts,
    stdin: { isTTY: true },
    ask: async (q) => {
      assert.match(q, /B.*A/);
      return 'no';
    },
  });
  assert.equal(lift.model, 'A');
  const result = cli('models', '--no-probe', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).offer, null);
  assert.equal((await routeLift(host, { ...opts, model: 'B' })).model, 'B');
  rows.push({ model: 'C' });
  assert.equal((await routeLift(host, { ...opts, stdin: { isTTY: true }, ask: async () => 'yes' })).model, 'C');
});
test('CLI changes its explanation and choice on confirmed history alone, then forgets it', async () => {
  const { root, state, host, cover, rows, opts, cli, run, local } = fixture();
  cover();
  rows.push({ model: 'B' });
  await routeLift(host, opts);
  const sessions = path.join(root, 'client', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const timestamp = new Date(Date.now() - 1000).toISOString();
  const events = [{ type: 'session_meta', payload: { id: 'session', cwd: root } }];
  for (const model of ['A', 'B'])
    for (let i = 0; i < (model === 'A' ? 4 : 6); i++)
      events.push({
        type: 'turn_context',
        payload: { model, turn_id: model + i, ...(model === 'A' ? { effort: 'high' } : {}) },
      });
  writeFileSync(
    path.join(sessions, 'events.jsonl'),
    events.map((e) => JSON.stringify({ ...e, timestamp })).join('\n') + '\n',
  );
  const pick = () => run('--no-probe', '--json');
  const { attempts } = run('connect', '--source', 'codex');
  assert.equal(attempts.length, 10);
  const mark = (command, attempt, outcome = 'first') =>
    command(
      'feedback',
      '--role',
      'worker',
      '--attempt',
      attempt.id,
      '--work',
      attempt.id,
      '--revision',
      'r',
      '--outcome',
      outcome,
    );
  const previousHome = process.env.CODEX_HOME;
  mark(run, attempts[0]);
  for (const a of attempts.slice(1, 5)) await mark(local, a);
  assert.equal(process.env.CODEX_HOME, previousHome);
  assert.equal(pick().chosen.model, 'A');
  for (const a of attempts.slice(5)) await mark(local, a);
  assert.equal(run('history').attempts.length, 10);
  const result = pick();
  assert.equal(result.chosen.model, 'B');
  assert.equal(result.chosen.stats.confirmed, 6);
  assert.match(result.reason, /confirmed.*6.*4/);
  assert.equal(result.chosen.stats.tokens, null);
  mark(run, attempts.at(-1), 'rejected');
  assert.equal(pick().chosen.model, 'A');
  mark(run, attempts.at(-1), 'unknown');
  assert.equal(pick().chosen.stats.confirmed, 5);
  mark(run, attempts.at(-1));
  assert.equal(pick().chosen.model, 'B');
  const file = path.join(state, 'outcomes.json'),
    before = readFileSync(file);
  for (const args of [
    ['--clear'],
    ['history', '--clear', '--source', 'codex'],
    ['forget', '--model', 'B'],
    ['history', '--clear', '--clear-exhausted', 'codex'],
  ]) {
    assert.equal(cli('models', ...args).status, 1);
    assert.deepEqual(readFileSync(file), before);
  }
  const clear = cli('models', 'history', '--clear');
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(pick().chosen.model, 'A');
});
test('an inventory without variant metadata cannot supply a made-up automatic effort', async () => {
  const { host, cover, rows, opts } = fixture();
  cover();
  rows[0] = { model: 'A', isDefault: true };
  const launch = await routeLift(host, opts);
  assert.equal(launch.effort, null);
  assert.equal(launch.decision.candidates.length, 1);
  await assert.rejects(routeLift(host, { ...opts, effort: 'low' }), /constraint-mismatch/);
});

test('step eligibility and verified inventory constrain an explicit initial choice', async () => {
  const root = makeSandbox('promptobus-routing-step-eligibility-');
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['cursor', 'claude'] },
    routingStateDir: path.join(root, 'state'),
  });
  for (const role of ['teamlead', 'reporter'])
    await assert.rejects(
      models(host, { role, harness: 'cursor', model: 'auto', allowPayg: true, subcommand: 'initial', noProbe: true }),
      /not eligible/,
    );
  const opts = {
    harness: 'claude',
    refresh: true,
    allowPayg: true,
    adapterFor: () => ({
      probe: () => ({
        state: 'available',
        checkedAt: new Date().toISOString(),
        reason: null,
        source: 'probe',
        message: 'fixture',
        models: [{ model: 'opus' }],
      }),
    }),
  };
  await assert.rejects(routeLift(host, opts), /choose once/);
  assert.equal((await routeLift(host, { ...opts, model: 'opus' })).model, 'opus');
  await assert.rejects(
    routeLift(host, {
      ...opts,
      model: 'opus',
      adapterFor: () => ({
        probe: () => ({
          state: 'unknown',
          reason: 'probe_failed',
          message: 'auth failure',
          source: 'probe',
          checkedAt: new Date().toISOString(),
        }),
      }),
    }),
    /harness-unknown/,
  );
});

test('relaunch binds recorded effort and rechecks policy before admission', async () => {
  const { host, cover, opts } = fixture();
  const previous = { metadata: { model: 'A', effort: 'low' } };
  const request = { ...opts, ...boundSelection(previous, {}) };
  await assert.rejects(routeLift(host, request), /billing unconfirmed/);
  cover();
  const lift = await routeLift(host, request);
  assert.deepEqual([lift.model, lift.effort], ['A', 'low']);
  assert.throws(() => boundSelection(previous, { model: 'B' }), /cannot change/);
  assert.throws(() => boundSelection(previous, { effort: 'high' }), /cannot change/);
  assert.throws(() => boundSelection({ metadata: {} }, {}), /without the recorded/);
  writeFileSync(
    host.routingPaths().overlays.at(-1).path,
    JSON.stringify({ schemaVersion: 2, account: { codex: { covered: true } }, deny: { efforts: ['low'] } }),
  );
  await assert.rejects(routeLift(host, request), /policy/);
});

test('OpenCode lists ids without variants, only an explicit selection asks the holder for xhigh', async (t) => {
  const root = makeSandbox('promptobus-routing-opencode-inventory-');
  const model = 'opencode-go/minimax-m3';
  const paid = 'opencode-go/muse-spark-1.3-contributor';
  stubCommand(
    root,
    'opencode',
    `const command=process.argv[2];if(command==='models')console.log('${model}\\n${paid}');else if(command==='--version') console.log('2.0.20');else if(command==='stats')console.log('{"models":[]}');else process.exit(1);`,
  );
  const prev = process.env.PATH;
  t.after(() => {
    process.env.PATH = prev;
  });
  process.env.PATH = root + path.delimiter + prev;
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['opencode'] },
    routingStateDir: path.join(root, 'state'),
  });
  const layer = host.routingPaths().overlays.at(-1).path;
  mkdirSync(path.dirname(layer), { recursive: true });
  writeFileSync(layer, JSON.stringify({ schemaVersion: 2, account: { opencode: { covered: true } } }));
  const options = { harness: 'opencode', role: 'reviewer' };
  assert.equal((await routeLift(host, { ...options, model, refresh: true })).effort, null);
  assert.equal((await routeLift(host, { ...options, model, effort: 'xhigh' })).effort, 'xhigh');
  await assert.rejects(routeLift(host, { ...options, effort: 'xhigh' }), /constraint-mismatch/);
  await assert.rejects(routeLift(host, { ...options, model: paid, allowPayg: true }), /off-allowance/);
});

test('one contribution cannot be confirmed on several turns of the same performer', async () => {
  const { root, host, cover, rows, opts, cli, run, local } = fixture();
  cover();
  rows.push({ model: 'B' });
  await routeLift(host, opts);
  const dir = path.join(root, 'client', 'sessions');
  mkdirSync(dir, { recursive: true });
  const events = [];
  for (const id of ['one', 'two']) {
    events.push({ type: 'session_meta', payload: { id, cwd: root } });
    for (const turn_id of ['x', 'y', 'z']) events.push({ type: 'turn_context', payload: { model: 'B', turn_id } });
  }
  writeFileSync(
    path.join(dir, 'rollout.jsonl'),
    events.map((e) => JSON.stringify({ ...e, timestamp: new Date(Date.now() - 1000).toISOString() })).join('\n') + '\n',
  );
  const { attempts } = run('connect', '--source', 'codex');
  assert.equal(attempts.length, 6);
  const vote = (i, role = 'worker', revision = 'r', outcome = 'first') => [
    'feedback',
    '--role',
    role,
    '--attempt',
    attempts[i].id,
    '--work',
    'one-change',
    '--revision',
    revision,
    '--outcome',
    outcome,
  ];
  run(...vote(0));
  run(...vote(0));
  for (const i of [1, 2]) {
    const result = cli('models', ...vote(i));
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(attempts[0].id), result.stderr);
  }
  const pick = (role) => run('--no-probe', '--json', '--role', role);
  assert.equal(pick('worker').chosen.model, 'A');
  await local(...vote(0, 'worker', 'r', 'unknown'));
  await local(...vote(0, 'worker', 'r', 'rejected'));
  await local(...vote(3));
  await local(...vote(1, 'worker', 'r2'));
  await local(...vote(2, 'reviewer'));
  assert.equal(pick('worker').candidates.find((c) => c.model === 'B').stats.confirmed, 3);
  assert.equal(pick('reviewer').candidates.find((c) => c.model === 'B').stats.confirmed, 1);
});
test('external feedback binds the declared step and its meaning when classified', async () => {
  const { root, host, cover, rows, opts, run, local } = fixture();
  cover();
  rows.push({ model: 'B' });
  await routeLift(host, opts);
  const configure = (kind) =>
    writeFileSync(
      path.join(root, 'promptobus.json'),
      JSON.stringify({
        tools: ['codex'],
        pipeline: { owner: { name: 'worker', kind: 'edits-tree' }, gates: [{ name: 'security', kind }] },
      }),
    );
  const dir = path.join(root, 'client', 'sessions');
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: 'session_meta', payload: { id: 's', cwd: root } },
    ...[1, 2, 3].map((i) => ({ type: 'turn_context', payload: { model: 'B', turn_id: String(i) } })),
  ];
  writeFileSync(
    path.join(dir, 'rollout.jsonl'),
    events.map((e) => JSON.stringify({ ...e, timestamp: new Date(Date.now() - 1000).toISOString() })).join('\n') + '\n',
  );
  const { attempts } = run('connect', '--source', 'codex');
  configure('reads-diff');
  for (const a of attempts)
    await local(
      'feedback',
      '--role',
      'security',
      '--attempt',
      a.id,
      '--work',
      a.id,
      '--revision',
      'r',
      '--outcome',
      'first',
    );
  const pick = () => run('--role', 'security', '--no-probe', '--json');
  assert.equal(pick().chosen.model, 'B');
  configure('writes-main-tree');
  assert.equal(pick().candidates.find((c) => c.model === 'B').stats.confirmed, 0);
  configure('reads-diff');
  assert.equal(pick().chosen.model, 'B');
});
test('OpenCode shared cache cannot transfer an allowance percentage between workspaces', async (t) => {
  const root = makeSandbox('promptobus-routing-opencode-budget-');
  const model = 'opencode-go/minimax-m3';
  const row = {
    model: { providerID: 'opencode-go', id: 'minimax-m3' },
    tokens: { input: 190, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  stubCommand(
    root,
    'opencode',
    `const command=process.argv[2];if(command==='models')console.log('${model}');else if(command==='--version') console.log('2.0.20');else if(command==='stats')console.log(JSON.stringify({models:[${JSON.stringify(row)}]}));else process.exit(1);`,
  );
  const prev = process.env.PATH;
  t.after(() => {
    process.env.PATH = prev;
  });
  process.env.PATH = root + path.delimiter + prev;
  const workspace = (id, monthlyTokens) => {
    const cwd = path.join(root, id);
    mkdirSync(cwd, { recursive: true });
    const host = createStandaloneHost({
      cwd,
      config: { tools: ['opencode'] },
      routingStateDir: path.join(root, 'shared'),
    });
    const layer = host.routingPaths().overlays.at(-1).path;
    mkdirSync(path.dirname(layer), { recursive: true });
    writeFileSync(
      layer,
      JSON.stringify({
        schemaVersion: 2,
        account: { opencode: { covered: true, subscription: id, allowance: { monthlyTokens } } },
      }),
    );
    return host;
  };
  const options = { harness: 'opencode', model };
  const first = workspace('a', 10000);
  assert.equal((await routeLift(first, options)).decision.chosen.used, 9.5);
  await assert.rejects(routeLift(workspace('b', 1000), options), /account limit/);
  assert.equal((await routeLift(first, options)).decision.chosen.used, 9.5);
  await assert.rejects(routeLift(workspace('a', 1000), options), /account limit/);
});
test('Codex refresh without model list cannot admit cached inventory on unknown quota', async () => {
  const { host, cover, opts } = fixture();
  cover();
  await routeLift(host, opts);
  await assert.rejects(
    routeLift(host, {
      ...opts,
      harness: 'codex',
      model: 'A',
      adapterFor: () => ({
        probe: () => ({
          state: 'unknown',
          reason: 'quota_unknown',
          source: 'probe',
          checkedAt: new Date().toISOString(),
          message: 'unreadable list',
        }),
      }),
    }),
    /harness-unknown/,
  );
  await assert.rejects(routeLift(host, { harness: 'codex', model: 'A', dryRun: true }), /harness-unknown/);
});

for (const [harness, model] of Object.entries({
  codex: 'gpt-5.4',
  claude: 'claude-opus-5-5',
  cursor: 'auto',
  opencode: 'opencode-go/minimax-m3',
}))
  test(harness + ' separates subscriptions across cache hits, offline decisions and sticky exhaustion', async () => {
    const { root, host, cli, run, local } = fixture();
    writeFileSync(path.join(root, 'promptobus.json'), JSON.stringify({ tools: [harness] }));
    const client = createStandaloneHost({ cwd: root, routingStateDir: path.dirname(host.routingPaths().cacheFile) });
    const policy = client.routingPaths().overlays.at(-1).path;
    const switchTo = (subscription, covered = true) =>
      writeFileSync(policy, JSON.stringify({ schemaVersion: 2, account: { [harness]: { subscription, covered } } }));
    let calls = 0,
      usedPercent = 12;
    const pick = () =>
      routeLift(client, {
        harness,
        model,
        adapterFor: () => ({
          probe: () => {
            calls++;
            return {
              state: 'available',
              checkedAt: new Date().toISOString(),
              reason: null,
              source: 'probe',
              message: 'sample',
              models: [{ model }],
              ...(harness === 'cursor' ? { autoPoolModels: ['auto'] } : {}),
              windows: [{ id: 'current', kind: 'session', scope: null, lengthSec: 18000, usedPercent }],
            };
          },
        }),
      });
    const command = harness === 'codex' ? run : local;
    const offline = () => command('--harness', harness, '--model', model, '--no-probe', '--json');
    const clear = async () => {
      if (harness === 'codex') assert.equal(cli('models', '--clear-exhausted', harness).status, 0);
      else await local('--clear-exhausted', harness);
    };
    switchTo('team-A');
    const first = (await pick()).decision.chosen;
    assert.equal(first.used, 12);
    assert.equal((await offline()).chosen.subscription, first.subscription);
    switchTo('team-B');
    assert.deepEqual((await offline()).candidates, []);
    usedPercent = 93;
    await assert.rejects(pick(), /account limit/);
    assert.equal((await offline()).candidates[0].used, 93);
    switchTo('team-A');
    assert.equal((await offline()).chosen.used, 12);
    assert.equal((await pick()).decision.chosen.used, 12);
    assert.equal(calls, 2);
    const { markExhausted } = await import('../lib/model-routing/cache.js');
    if (harness === 'claude') {
      const { markLimitAtStart } = await import('../lib/driver-claude.js');
      assert.match(markLimitAtStart(client, "You've hit your weekly limit."), /marked exhausted/);
    } else markExhausted(client, harness, { subscription: first.subscription });
    const validate = new Ajv2020({ strict: false }).compile(
      JSON.parse(readFileSync(new URL('../schemas/model-routing/snapshot.schema.json', import.meta.url))),
    );
    assert.ok(validate(JSON.parse(readFileSync(client.routingPaths().cacheFile))), JSON.stringify(validate.errors));
    await assert.rejects(pick(), /harness-exhausted/);
    switchTo('team-B');
    await assert.rejects(pick(), /account limit/);
    await clear();
    switchTo('team-A');
    await assert.rejects(pick(), /harness-exhausted/);
    assert.equal(calls, 2);
    await clear();
    assert.deepEqual((await offline()).candidates, []);
    switchTo('team-C', false);
    usedPercent = 1;
    await assert.rejects(pick(), /billing unconfirmed/);
    assert.equal(calls, 3);
    assert.doesNotMatch(readFileSync(client.routingPaths().cacheFile, 'utf8'), /team-[ABC]/);
  });
