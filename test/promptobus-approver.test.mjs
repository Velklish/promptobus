import './home.mjs';
import './routing-fixture.mjs';
import test, { before, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { capture, expectFail } from './console.mjs';
import { makeSandbox, snapshotOfList, ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
ownedServiceFixture();
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

const SB = realpathSync(makeSandbox('promptobus-approver-'));
const here = path.dirname(fileURLToPath(import.meta.url));
const NODE_BIN = path.join(here, '..', 'node_modules', '.bin');
const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { approverLayer, planApprover, approverLift } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'approver.js')).href
);
const { codexDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-codex.js')).href);
const { ATTACHMENT_CONTRACT, GATE_LINE_COUNTS, GATE_LINE_VERIFICATION } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'handoff.js')).href
);
const { planReview, review } = await import(pathToFileURL(path.join(here, '..', 'lib', 'review.js')).href);
const { readBgSessions } = await import(pathToFileURL(path.join(here, '..', 'lib', 'liftoff.js')).href);
const { helpText } = await import(pathToFileURL(path.join(here, '..', 'lib', 'cli.js')).href);
const { routingContext, models } = await import(pathToFileURL(path.join(here, '..', 'lib', 'models.js')).href);
const { PROMPTOBUS_SERVER } = await import(pathToFileURL(path.join(here, '..', 'lib', 'contract.js')).href);
const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);
const { PROMPTOBUS_WORKTREE_DIR_REL, WORKTREE_MARKER_FILE, createWorktree } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href
);
const { done } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);

  return r.stdout.trim();
};
function workspace(name, tools) {
  const root = path.join(SB, name);
  mkdirSync(root, { recursive: true });
  writeHostConfig(root, { tools });
  writeFileSync(path.join(root, 'AGENTS.md'), 'workspace\n');
  return root;
}
function repository(root, relative, files = {}) {
  const repo = path.join(root, 'repos', relative);
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-b', 'main');
  for (const [name, text] of Object.entries({ 'AGENTS.md': 'repo\n', ...files }))
    writeFileSync(path.join(repo, name), text);
  g(repo, 'add', '.');
  g(repo, 'commit', '-m', 'init', '-q');
  return repo;
}
const WS = workspace('ws', ['claude', 'cursor', 'codex']);
g(WS, 'init', '-b', 'main');
const REPO = repository(WS, 'demo_team/orders-api', { 'a.txt': 'v1\n' });
const OTHER_REPO = repository(WS, 'other/orders-api', { 'AGENTS.md': 'other\n' });
const CLI = path.join(here, '..', 'bin', 'promptobus.js');
const PATH0 = process.env.PATH ?? '';
const ASSIGN = path.join(SB, 'approver-assign.md');
writeFileSync(ASSIGN, 'Accept the piece. Do not push.\n');
const HOME = path.join(WS, '.promptobus');
process.env.PROMPTOBUS_HOME = HOME;
const host = hostOf(WS);
const TASK = 'pb2065-t20260913-120000';
const assignedAt = '2026-09-13T12:00:00.000Z';
const assignParticipant = (home, task, participant) =>
  store.bus(home, { cli: '0.28.0' }).assignParticipant(task, participant);
function recordOwnerResult(home, task, repo, slug = 'orders-api') {
  const address = `worker:${slug}`;
  const existing = store.participantOf(store.readTask(home, task), address);
  assignParticipant(
    home,
    task,
    store.participantRecord(address, {
      ...(existing?.metadata ?? {}),
      harness: existing?.harness ?? 'claude',
      worktree: repo,
      started: assignedAt,
    }),
  );
  store.sendMessage(home, task, {
    from: address,
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'owner done',
  });
}
const claudePreview = { harness: 'claude', target: REPO, task: TASK, dryRun: true };
const briefNames = (home, taskId) =>
  existsSync(store.filesDir(home, taskId))
    ? readdirSync(store.filesDir(home, taskId)).filter((name) => name.startsWith('brief-'))
    : [];
const { claudeDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href);
const { stop } = await import(pathToFileURL(path.join(here, '..', 'lib', 'stop.js')).href);
const { sweep } = await import(pathToFileURL(path.join(here, '..', 'lib', 'sweep.js')).href);
const { createRegistry } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);

function reviewResult(home, task, slug = 'orders-api', body = 'review done') {
  store.sendMessage(home, task, { from: `reviewer:${slug}`, to: store.ORCHESTRATOR, type: 'result', body });
}
function assignReviewer(home, task, repoAbs, slug = 'orders-api', repo = path.relative(WS, repoAbs)) {
  assignParticipant(
    home,
    task,
    store.participantRecord(`reviewer:${slug}`, {
      harness: 'claude',
      repo,
      repoAbs,
      started: assignedAt,
      reviewAssignedAt: assignedAt,
    }),
  );
}
function ordersTask(id, stamp, { repo = REPO, owner = true, reviewed = true, slug = 'pb2065' } = {}) {
  store.createTask(HOME, { id, title: id, status: 'active', adapter: { slug, stamp }, participants: [] });
  if (owner) recordOwnerResult(HOME, id, repo);
  assignReviewer(HOME, id, repo);
  if (reviewed) reviewResult(HOME, id);
  return { ...claudePreview, task: id, target: repo };
}
function registerApprover(task, fields) {
  store.upsertParticipant(
    HOME,
    task,
    store.participantRecord('approver:orders-api', {
      harness: 'claude',
      repo: 'repos/demo_team/orders-api',
      repoAbs: REPO,
      ...fields,
    }),
  );
}
function runReview(cwd, home, target, task, args, bin) {
  const result = spawnSync(
    process.execPath,
    [CLI, 'promptobus', 'review', target, '--task', task, '--approver', ...args],
    {
      encoding: 'utf8',
      cwd,
      env: {
        ...process.env,
        PROMPTOBUS_HOME: home,
        PROMPTOBUS_WARDEN: 'off',
        ...(bin ? { PATH: [bin, NODE_BIN, process.env.PATH].join(path.delimiter) } : {}),
      },
    },
  );
  assert.ifError(result.error);
  return result;
}
function success({ status, stdout, stderr }) {
  assert.equal(status, 0, stderr + stdout);
  return stdout;
}
function branchExists(repo, branch) {
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', branch], { encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  return r.status === 0;
}

test('launch layer refuses a foreign file and a symlinked parent without writing', () => {
  const layerBox = path.join(SB, 'layer-guard');
  const foreignLaunch = path.join(layerBox, '.codex', 'hooks.json');
  mkdirSync(path.dirname(foreignLaunch), { recursive: true });
  writeFileSync(foreignLaunch, 'owner hook\n');
  assert.throws(
    () => approverLayer({ files: [{ path: foreignLaunch }] }, layerBox),
    (e) => e.message.includes(foreignLaunch),
  );
  assert.equal(readFileSync(foreignLaunch, 'utf8'), 'owner hook\n');
  const linkedOwner = path.join(SB, 'linked-owner');
  mkdirSync(linkedOwner);
  symlinkSync(linkedOwner, path.join(layerBox, '.cursor'));
  const linkedLaunch = path.join(layerBox, '.cursor', 'hooks.json');
  assert.throws(
    () => approverLayer({ files: [{ path: linkedLaunch }] }, layerBox),
    (e) => e.message.includes(path.dirname(linkedLaunch)),
  );
  assert.equal(existsSync(path.join(linkedOwner, 'hooks.json')), false);
});

before(() => {
  store.createTask(HOME, {
    id: TASK,
    title: 'approver lift',
    status: 'active',
    adapter: { slug: 'pb2065', stamp: 't20260913-120000' },
    participants: [],
  });

  const worker = store.participantRecord('worker:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    branch: 'worktree-pb2065',
    worktree: REPO,
    baseSha: 'abc',
  });
  store.upsertParticipant(HOME, TASK, worker);
  assignReviewer(HOME, TASK, REPO);

  store.upsertParticipant(HOME, TASK, {
    ...worker,
    metadata: {
      ...worker.metadata,
      session: 'sess-worker',
      sessionId: '00000000-0000-4000-8000-000000000002',
    },
  });
  recordOwnerResult(HOME, TASK, REPO);

  reviewResult(HOME, TASK);
});

test('only a result after the current published review unlocks approval', async () => {
  const preview = ordersTask('causal-review', 't20260913-120006', { reviewed: false });
  const approval = () => planApprover(WS, preview);
  assert.throws(approval, /type=result message from reviewer:orders-api/);
  reviewResult(HOME, preview.task);
  assert.doesNotThrow(approval);
  const { tallies } = await import(pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')).href);
  const firstResultAt = tallies(HOME, preview.task).get('reviewer-orders-api')?.lastResultAt;
  const nextAssignment = new Date(Date.parse(firstResultAt) + 1).toISOString();
  store.stampReviewAssignment(HOME, preview.task, 'reviewer:orders-api', null);
  store.stampSnapshot(HOME, preview.task, 'reviewer:orders-api', {
    at: nextAssignment,
    head: null,
    clean: true,
    modifiedTracked: [],
  });

  assert.throws(approval, /reviewer:orders-api.*pending publication/);
  const reAssignment = store.sendMessage(HOME, preview.task, {
    from: store.ORCHESTRATOR,
    to: 'reviewer:orders-api',
    type: 'task',
    body: 'review again',
  });
  store.stampReviewAssignment(HOME, preview.task, 'reviewer:orders-api', reAssignment.message.id, nextAssignment);

  assert.throws(approval, /reviewer:orders-api.*no result is recorded after/);
  reviewResult(HOME, preview.task, 'orders-api', 're-review done');
  assert.doesNotThrow(approval);
});

test('a different harness cannot replace an approver of unknown health', () => {
  const preview = ordersTask('pb235-approver-harness', 't20260925-154900', { slug: 'pb235' });
  registerApprover(preview.task, { started: assignedAt });
  assert.throws(
    () => planApprover(WS, { ...preview, harness: 'cursor' }),
    (e) => {
      assert.match(e.message, /does not change an approver's harness/);
      assert.match(e.message, /saw the session as unknown/);
      assert.doesNotMatch(e.message, /separate task|--title/);
      return true;
    },
  );
});

test('a matching slug cannot authorize another repository or reuse its approver', () => {
  assert.throws(
    () => planApprover(WS, { target: OTHER_REPO, task: TASK, dryRun: true }),
    (e) => e.message.includes(REPO) && /recorded subject/.test(e.message),
  );
  const preview = ordersTask('pb2065-wrong-reuse', 't20260913-120004', { repo: OTHER_REPO });
  registerApprover(preview.task, { session: 'sess-wrong-reuse', started: assignedAt });
  assert.throws(() => planApprover(WS, preview), /another subject cannot be reused/);
});

test('a reviewer result alone cannot authorize an ownerless piece', () => {
  const preview = ordersTask('pb2065-ownerless', 't20260913-120001', { owner: false });
  assert.throws(() => planApprover(WS, preview), /type=result message from worker:orders-api/);
});

test('approver routing offers Cursor and Codex and excludes below-floor tuples', async () => {
  const { ERROR_CODES } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
  const { eligibleHarnessesForRole } = await import(pathToFileURL(path.join(here, '..', 'lib', 'drivers.js')).href);

  assert.ok(ERROR_CODES.includes('harness-refused'));
  const eligible = eligibleHarnessesForRole(hostOf(WS), 'approver');
  for (const harness of ['cursor', 'claude', 'codex']) assert.ok(eligible.includes(harness), harness);
  const options = { role: 'approver', prefer: 'speed', dryRun: true };
  const catalog = (await routingContext(WS, options)).decide([]).candidates;
  const gemini = (c) => c.model === 'gemini-3.8-high' && !c.excluded;
  assert.ok(catalog.some(gemini));
  assert.ok(catalog.some((c) => c.harness === 'codex' && !c.excluded?.code));
  const cursor = workspace('cursor-only', ['cursor']);
  const routed = await routingContext(cursor, { ...options, harness: 'cursor' });
  assert.ok(routed.decide([]).candidates.some(gemini));
  await routingContext(workspace('codex-only', ['codex']), { ...options, harness: 'codex' });
  let json = '';
  const code = await models(hostOf(cursor), {
    role: 'approver',
    noProbe: true,
    json: true,
    output: {
      write: (chunk) => {
        json += chunk;
      },
    },
  });
  assert.equal(code, 0, json);
  const ids = JSON.parse(json)
    .candidates.filter((c) => c.harness === 'cursor' && c.excluded?.code !== 'role-not-allowed')
    .map((c) => c.tupleId);
  assert.ok(ids.length > 0, ids.join(', '));
});

test('Claude approver retains edit and shell, isolated worktree and bus-owned Stop hooks', () => {
  const { address, cloneRoot, worktreePath, launch, settingsPath } = planApprover(WS, claudePreview);
  assert.equal(address, 'approver:orders-api');
  assert.equal(cloneRoot, REPO);
  assert.ok(worktreePath.startsWith(path.join(REPO, '.promptobus-worktrees') + path.sep), worktreePath);
  assert.equal(launch.cwd, undefined);
  assert.ok(!launch.settings?.permissions?.deny?.length);
  assert.equal(JSON.parse(launch.files.find((f) => f.path === settingsPath).text).worktree?.bgIsolation, undefined);
  const splitRuntimeHost = hostOf(WS);
  splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
  const splitRuntimePlan = planApprover(splitRuntimeHost, claudePreview);

  const command = splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command;
  assert.ok(command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`), command);
  assert.doesNotMatch(command, /installed\/layout-entry/);
});

test('the prompt limits recipients and publication, and spells out hand-off and gate evidence', () => {
  const { prompt, branch } = planApprover(WS, claudePreview);
  for (const required of [
    `## Whom you may write\n\n- orchestrator (all seven types) in task ${TASK}\n- worker:orders-api (all seven types) in task ${TASK}\n\nThe bus refuses`,
    'You never push, never force-push, and never rewrite commits that are already on the remote: the orchestrator pushes.',
    `promptobus lease --as approver:orders-api --task ${TASK} -- <command…>`,
    'generic machine lease remains opt-in',
    'not required for ordinary full suites or gates',
    `promptobus lease --as approver:orders-api --task ${TASK} --key ${REPO} -- git -C ${REPO} merge --ff-only ${branch}`,
    ATTACHMENT_CONTRACT,
    '**cite** a landed artifact filename sent by another participant',
    "worker's gate record in the **Gate** line",
    'binds only to your own send',
    GATE_LINE_COUNTS,
    GATE_LINE_VERIFICATION,
  ])
    assert.ok(prompt.includes(required), `Missing prompt text: ${required}`);
});

test('only an approver can receive a brief and previews never persist it', async () => {
  const { prompt } = planApprover(WS, { ...claudePreview, brief: ASSIGN });
  assert.match(prompt, /## Assignment/);
  assert.ok(prompt.includes('Accept the piece. Do not push.'));
  assert.throws(
    () => planApprover(WS, { ...claudePreview, brief: path.join(SB, 'no-assign.md') }),
    /no assignment file/,
  );
  assert.throws(() => planApprover(WS, { ...claudePreview, brief: '' }), /needed --brief/);
  for (const brief of [ASSIGN, ''])
    await assert.rejects(
      () => review(WS, { target: REPO, task: TASK, brief }),
      (e) => {
        assert.match(e.message, /refused without --approver/);
        assert.match(e.message, /reviewer's subject is the diff/);
        return true;
      },
    );
  const help = helpText(host);
  assert.ok(help.includes('[--approver] [--brief <file>]'));
  assert.match(help, /without --approver it is refused/);
  await capture(() => approverLift(WS, { ...claudePreview, brief: ASSIGN }));
  assert.deepEqual(briefNames(HOME, TASK), []);
});

test('explicit approver model retains the routing decision', async () => {
  const out = await capture(() => approverLift(WS, { ...claudePreview, prefer: 'speed', model: 'claude-next-9' }));
  assert.match(out, /model: claude-next-9/);
  assert.match(out, /routing: .*explicit selection/);
});

test('missing reviewer names the subject and keeps no brief', () => {
  const task = 'pb250-no-reviewer';
  store.createTask(HOME, { id: task, title: 'no reviewer', status: 'active', participants: [] });
  assert.throws(
    () => planApprover(WS, { target: REPO, task, dryRun: true, brief: ASSIGN }),
    (e) => {
      assert.ok(e.message.includes(REPO), e.message);
      assert.match(e.message, /type=result message from reviewer:orders-api/);
      assert.match(e.message, /no participant is recorded/);
      return true;
    },
  );
  assert.deepEqual(briefNames(HOME, task), []);
});

for (const harness of ['cursor', 'codex']) {
  test(`${harness} CLI preview uses its own project layer without registering a participant`, () => {
    const { refusal, launch, worktreePath, prompt } = planApprover(WS, { ...claudePreview, harness });
    assert.equal(refusal, null);
    assert.equal(launch.cwd, worktreePath);
    const projectFile = (name) => launch.files.find((f) => f.path === path.join(worktreePath, '.' + harness, name));
    assert.ok(projectFile('hooks.json'));
    const preview = (...args) => success(runReview(WS, HOME, REPO, TASK, ['--harness', harness, ...args, '--dry-run']));
    const out = preview();
    assert.ok(out.includes(harness === 'cursor' ? `approver cwd: ${worktreePath}` : worktreePath), out);
    assert.ok(!store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api'));
    if (harness === 'cursor') {
      const config = (name) => JSON.parse(projectFile(name).text);
      assert.ok(Object.hasOwn(config('mcp.json').mcpServers, PROMPTOBUS_SERVER));
      assert.ok(config('hooks.json').hooks.stop.some((h) => h.command.includes('--role approver:orders-api')));
      assert.deepEqual(config('cli.json').permissions.deny, []);
      for (const text of [
        'Mcp(server:tool)',
        '2026.11.05-86047df',
        '2026.11.22-e9042b2',
        'forbidden by this prompt as well',
      ])
        assert.ok(prompt.includes(text), text);
      preview('--brief', ASSIGN);
      assert.deepEqual(briefNames(HOME, TASK), []);
    }
  });
}

test('Codex parses clone config before worktree creation', (t) => {
  const codexPlan = planApprover(WS, { ...claudePreview, harness: 'codex' });
  const foreignCodexConfig = path.join(REPO, '.codex', 'config.toml');
  mkdirSync(path.dirname(foreignCodexConfig), { recursive: true });
  const codexParseDir = path.join(SB, 'codex-parse-bin');
  stubCommand(
    codexParseDir,
    'codex-parse',
    `import { readFileSync } from 'node:fs';
import path from 'node:path';
const config = readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
if (config.startsWith('[features\\n')) {
  process.stderr.write('TOML parse error at line 1, column 10: unclosed table\\n');
  process.exitCode = 1;
} else process.stdout.write('hooks stable true\\n');`,
  );
  const codexParseTool = { bin: path.join(codexParseDir, 'codex-parse') };

  t.after(() => rmSync(foreignCodexConfig, { force: true }));
  const validate = () => codexDriver.refuseForeignProjectLayer(REPO, codexPlan.worktreePath, codexParseTool);
  writeFileSync(foreignCodexConfig, '[features]\napps = true\n');
  assert.doesNotThrow(validate);
  writeFileSync(foreignCodexConfig, '[features\napps = true\n');
  assert.throws(
    validate,
    (e) => e.message.includes(foreignCodexConfig) && e.message.includes('cannot parse clone-root project config'),
  );
  assert.equal(existsSync(codexPlan.worktreePath), false);
});

test('only an alive approver is reused and its brief is not redelivered', async (t) => {
  const preview = ordersTask('pb2065-reuse', 't20260913-120003');
  const { task } = preview;
  const BIN = path.join(SB, 'bin');
  mkdirSync(BIN, { recursive: true });
  const BG_RAISED = path.join(SB, 'bg-raised.txt');
  const sessionId = '00000000-0000-4000-8000-000000000010';
  stubClaude(BIN, BG_RAISED, 'sess-reuse', { fail: true });
  writeFileSync(BG_RAISED, JSON.stringify({ name: 'Approver: reuse', nativeId: sessionId }));
  process.env.PATH = `${BIN}${path.delimiter}${NODE_BIN}${path.delimiter}${PATH0}`;
  readBgSessions({ fresh: true });

  t.after(() => {
    process.env.PATH = PATH0;
    claudeDriver.forgetSessions();
  });
  registerApprover(task, {
    name: 'Approver: reuse',
    session: 'sess-reuse',
    sessionId,
  });
  const alive = planApprover(WS, preview);
  assert.equal(alive.reuse, true);
  assert.equal(alive.sessionState, 'alive');
  const out = await capture(() => approverLift(WS, { target: REPO, task, harness: 'claude', brief: ASSIGN }));
  assert.match(out, /--brief is not delivered to approver:orders-api/);
  assert.match(out, /already on the bus/);
  assert.deepEqual(briefNames(HOME, task), []);
  registerApprover(task, { name: 'Approver: pending', pending: true });
  const pending = planApprover(WS, preview);
  assert.equal(pending.unlaunched, true);
  assert.equal(pending.reuse, false);
  registerApprover(task, {
    name: 'Approver: dead',
    session: 'gone',
    sessionId: '00000000-0000-4000-8000-000000000011',
  });
  const dead = planApprover(WS, preview);
  assert.equal(dead.sessionState, 'dead');
  assert.equal(dead.reuse, false);
});

test('spawn reserves the approver prefix', () => {
  const CLI_PATH0 = process.env.PATH ?? '';
  const BRIEF = path.join(SB, 'brief.md');
  writeFileSync(BRIEF, 'brief\n');
  const spawnReserved = spawnSync(
    process.execPath,
    [
      CLI,
      'promptobus',
      'spawn',
      '--repo',
      'repos/demo_team/orders-api',
      '--brief',
      BRIEF,
      '--task',
      TASK,
      '--worker',
      'approver-x',
      '--dry-run',
    ],
    {
      encoding: 'utf8',
      cwd: WS,
      env: { ...process.env, PROMPTOBUS_HOME: HOME, PATH: `${NODE_BIN}${path.delimiter}${CLI_PATH0}` },
    },
  );

  assert.notEqual(spawnReserved.status, 0);
  assert.match(spawnReserved.stderr, /prefix is taken by the approver/);
});

test('resolving an old Claude binary refuses managed hooks before effort fallback', () => {
  const { task: ULTRA_TASK } = ordersTask('pb2065-ultra', 't20260913-170100');
  const ULTRA_BIN = path.join(SB, 'ultra-bin');
  stubCommand(
    ULTRA_BIN,
    'claude',
    `const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.0.0 (Claude Code)\\n'); process.exit(0); }
process.stdout.write('[]');
process.exit(0);`,
  );
  const approverUrl = pathToFileURL(path.join(here, '..', 'lib', 'approver.js')).href;
  const ultraApprover = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(approverUrl)});\n` +
        `await m.approverLift(${JSON.stringify(WS)}, ${JSON.stringify({
          target: REPO,
          task: ULTRA_TASK,
          harness: 'claude',
          effort: 'ultracode',
        })});`,
    ],
    {
      encoding: 'utf8',
      cwd: WS,
      env: { ...process.env, PROMPTOBUS_HOME: HOME, PATH: `${ULTRA_BIN}${path.delimiter}${PATH0}` },
    },
  );
  const ultraApproverText = `${ultraApprover.stdout}${ultraApprover.stderr}`;

  assert.equal(ultraApprover.status, 1, ultraApproverText);
  assert.ok(ultraApproverText.includes('2.0.0'), ultraApproverText);
  assert.ok(ultraApproverText.includes('Claude Code >=2.1.295'), ultraApproverText);
  assert.doesNotMatch(ultraApproverText, /DEFAULT effort/);
});

function stubClaude(bin, file, id, { fail = false } = {}) {
  stubCommand(
    bin,
    'claude',
    `import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295\\n'); process.exit(0); }
if (args[0] === '--bg') {
  if (${fail} || existsSync(${JSON.stringify(file + '.refuse')})) { process.stderr.write('launch refused\\n'); process.exit(1); }
  const name = args[args.indexOf('--name') + 1] ?? '';
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(file)}, JSON.stringify({ name, nativeId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
  process.stdout.write('backgrounded · cafe34 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(file)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'));
  process.stdout.write(JSON.stringify([{ id: ${JSON.stringify(id)}, name: raised.name, status: 'running', sessionId: raised.nativeId }]));
  process.exit(0);
}
if (args[0] === 'stop') { rmSync(${JSON.stringify(file)}, { force: true }); process.exit(0); }
process.stdout.write('[]');`,
  );
}
test('a refused relift retains ownership until the original bytes are restored', async (t) => {
  t.after(() => store.bindSessionIdentity(null));
  const RETRY_BIN = path.join(SB, 'retry-bin');
  const RETRY_BG = path.join(SB, 'retry-session.txt');

  stubClaude(RETRY_BIN, RETRY_BG, 'sess-retry');
  const originalPrepare = claudeDriver.prepare;
  const priorPath = process.env.PATH;
  const priorWarden = process.env.PROMPTOBUS_WARDEN;
  claudeDriver.prepare = (context) => {
    const launch = originalPrepare(context);
    if (context.task === TASK && context.role === 'approver') {
      launch.files.push({ path: path.join(context.cwd, '.claude', 'role-layer.txt'), text: 'bus layer\n' });
    }
    return launch;
  };
  process.env.PATH = `${RETRY_BIN}${path.delimiter}${NODE_BIN}${path.delimiter}${priorPath ?? ''}`;
  process.env.PROMPTOBUS_WARDEN = 'off';
  const retryService = ownedServiceFixture();
  try {
    const liftOptions = {
      target: REPO,
      task: TASK,
      harness: 'claude',
      tool: { ok: true, bin: path.join(RETRY_BIN, 'claude'), version: '2.1.295' },
    };
    await capture(() => approverLift(WS, liftOptions));
    const first = store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api');
    const layerFile = path.join(first.metadata.worktree, '.claude', 'role-layer.txt');
    const originalBytes = readFileSync(layerFile);
    store.bindSessionIdentity(() => ({ id: first.metadata.sessionId }));
    await capture(() => stop(WS, { task: TASK, address: 'approver:orders-api' }));
    claudeDriver.forgetSessions();
    writeFileSync(layerFile, 'foreign edit\n');

    await assert.rejects(
      () => capture(() => approverLift(WS, liftOptions)),
      (e) => e.message.includes(layerFile),
    );
    const pending = store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api');

    assert.equal(pending.metadata.pending, true);
    assert.ok(first.metadata.launchLayer);
    assert.deepEqual(pending.metadata.launchLayer, first.metadata.launchLayer);
    assert.equal(readFileSync(layerFile, 'utf8'), 'foreign edit\n');
    writeFileSync(layerFile, originalBytes);
    await capture(() => approverLift(WS, liftOptions));
    const restored = store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api');

    assert.notEqual(restored.metadata.pending, true);
    assert.ok(restored.metadata.session);
    assert.equal(restored.metadata.worktree, first.metadata.worktree);
    assert.deepEqual(readFileSync(layerFile), originalBytes);
  } finally {
    retryService.restore();
    claudeDriver.prepare = originalPrepare;
    process.env.PATH = priorPath;
    if (priorWarden === undefined) delete process.env.PROMPTOBUS_WARDEN;
    else process.env.PROMPTOBUS_WARDEN = priorWarden;
  }
});
function mcpSend(role, sendArgs, { home = HOME, task = TASK, cwd = WS, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'mcp'], {
      cwd,
      env: {
        ...process.env,
        PROMPTOBUS_HOME: home,
        PROMPTOBUS_ROLE: role,
        PROMPTOBUS_TASK: task,
        PROMPTOBUS_WARDEN: 'off',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp timeout for ${role}`));
    }, 15000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.write(
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {} },
        }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'promptobus_send', arguments: sendArgs },
        }),
      ].join('\n') + '\n',
    );
    child.stdin.end();
  });
}

describe('approver lifted from the worker worktree', () => {
  const LIVE = path.join(SB, 'live');
  const LIVE_WS = workspace('live/ws', ['claude']);
  g(LIVE_WS, 'init', '-b', 'main');
  const LIVE_REPO = repository(LIVE_WS, 'external/promptobus');
  const LIVE_WT = path.join(LIVE_REPO, '.claude', 'worktrees', 'a2a warden');
  const LIVE_HOME = path.join(LIVE_WS, '.promptobus');
  const LIVE_TASK = 'pb2065-live-cli';
  const LIVE_BIN = path.join(LIVE, 'bin');
  mkdirSync(LIVE_BIN, { recursive: true });
  const LIVE_BG = path.join(LIVE, 'bg-raised.txt');

  const workerSession = '00000000-0000-4000-8000-000000000099';
  const workerBranch = 'worktree-promptobus-a2a-warden';
  const repo = 'repos/external/promptobus';
  const worker = { harness: 'claude', repo, repoAbs: LIVE_WT, branch: workerBranch, worktree: LIVE_WT };
  function reviewedTask(id, generation, stamp) {
    const adapter = generation ? { slug: 'pb2065', stamp: 't20260913-120002' } : { slug: 'pb250', stamp };
    store.createTask(LIVE_HOME, { id, title: id, status: 'active', adapter, participants: [] });
    const register = (fields) =>
      store.upsertParticipant(LIVE_HOME, id, store.participantRecord('worker:warden', { ...worker, ...fields }));
    register(generation ? { worktreeGeneration: generation } : {});
    if (generation) store.recordWorktreeGeneration(LIVE_HOME, id, 'worker:warden', generation);
    else recordOwnerResult(LIVE_HOME, id, LIVE_WT, 'warden');
    assignReviewer(LIVE_HOME, id, LIVE_WT, 'warden', repo);
    reviewResult(LIVE_HOME, id, 'warden');
    if (generation) {
      register({ worktreeGeneration: generation, sessionId: workerSession });
      recordOwnerResult(LIVE_HOME, id, LIVE_WT, 'warden');
    }
  }
  let liveApprover, output;
  before(() => {
    const liveWorkerMade = createWorktree(LIVE_REPO, LIVE_WT, 'worktree-promptobus-a2a-warden', 'main');
    if (!liveWorkerMade.created) throw new Error(`createWorktree failed: ${liveWorkerMade.error}`);
    writeFileSync(path.join(LIVE_WT, 'warden.txt'), 'work\n');
    g(LIVE_WT, 'add', '.');
    g(LIVE_WT, 'commit', '-m', 'work', '-q');

    assert.ok(liveWorkerMade.generation);
    reviewedTask(LIVE_TASK, liveWorkerMade.generation);
    stubClaude(LIVE_BIN, LIVE_BG, 'sess-live');
    output = success(runReview(LIVE_WS, LIVE_HOME, LIVE_WT, LIVE_TASK, [], LIVE_BIN));
    liveApprover = store.participantOf(store.readTask(LIVE_HOME, LIVE_TASK), 'approver:warden');
    assert.ok(liveApprover?.sessionRef, output);
    assert.ok(liveApprover.metadata.sessionId);
  });

  test('CLI registers the durable clone, worktree cwd and separate review subject', () => {
    assert.match(output, /approver:warden/);
    const parent = path.join(LIVE_REPO, '.promptobus-worktrees');
    assert.ok(output.includes(`approver cwd: ${parent}`), output);
    assert.doesNotMatch(output, /approver cwd: undefined/);
    const { repoAbs, assignmentAfterId, reviewSubject, worktree } = liveApprover.metadata;
    assert.equal(repoAbs, LIVE_REPO);
    assert.equal(typeof assignmentAfterId, 'string');
    assert.equal(reviewSubject, LIVE_WT);
    assert.ok(worktree.startsWith(parent + path.sep), worktree);
    assert.ok(existsSync(worktree));
  });

  test('only current review results suggest the quoted worktree command', () => {
    const plan = (task, target) => () => planApprover(LIVE_WS, { target, task, dryRun: true });
    const reviewedCommand = `promptobus review '${LIVE_WT.replaceAll("'", "'\\''")}' --approver --task ${LIVE_TASK}`;

    assert.throws(plan(LIVE_TASK, LIVE_REPO), (e) => {
      assert.ok(e.message.includes(LIVE_REPO), e.message);
      assert.match(e.message, /type=result message from reviewer:promptobus.*no participant is recorded/);
      assert.ok(e.message.split('\n').includes(`  ${LIVE_WT}: ${reviewedCommand}`), e.message);
      return true;
    });
    const staleTask = 'reviewed-subject-with-stale-result';
    store.createTask(LIVE_HOME, { id: staleTask, title: 'stale review', status: 'active' });
    recordOwnerResult(LIVE_HOME, staleTask, LIVE_WT, 'warden');
    assignParticipant(
      LIVE_HOME,
      staleTask,
      store.participantRecord('reviewer:warden', {
        harness: 'claude',
        reviewSubject: LIVE_WT,
      }),
    );
    store.sendMessage(LIVE_HOME, staleTask, {
      from: 'reviewer:warden',
      to: store.ORCHESTRATOR,
      type: 'result',
      body: 'earlier round',
    });
    store.sendMessage(LIVE_HOME, staleTask, {
      from: store.ORCHESTRATOR,
      to: 'reviewer:warden',
      type: 'task',
      body: 'review again',
    });

    assert.throws(plan(staleTask, LIVE_REPO), (e) => !e.message.includes(LIVE_WT));
    assert.throws(plan(staleTask, LIVE_WT), (e) => {
      assert.match(e.message, /no result is recorded after its current assignment/);
      assert.doesNotMatch(e.message, /--approver --task/);
      return true;
    });
  });

  function briefCase(task, stamp) {
    reviewedTask(task, null, stamp);
    const dir = store.filesDir(LIVE_HOME, task);
    mkdirSync(dir, { recursive: true });
    const original = path.join(dir, 'brief-warden.md');
    const kept = path.join(dir, 'brief-approver-warden.md');
    const brief = path.join(LIVE, task + '.md');
    writeFileSync(original, 'the worker assignment\n');
    writeFileSync(brief, 'Accept the warden piece.\n');
    function lift(target) {
      const result = runReview(LIVE_WS, LIVE_HOME, target, task, ['--brief', brief], LIVE_BIN);
      assert.equal(readFileSync(original, 'utf8'), 'the worker assignment\n');
      return result;
    }
    const names = () => briefNames(LIVE_HOME, task).sort();
    return { kept, lift, names };
  }

  test('only the owning task keeps the assignment after subject and worktree refusals', () => {
    const stamp = 't20260925-183000';
    const owner = briefCase('pb250-brief', stamp);
    success(owner.lift(LIVE_WT));
    assert.ok(readFileSync(owner.kept, 'utf8').includes('Accept the warden piece.'));
    const refused = owner.lift(LIVE_REPO);
    assert.notEqual(refused.status, 0, refused.stdout);
    assert.ok(refused.stderr.includes(LIVE_REPO), refused.stderr);
    assert.match(refused.stderr, /reviewer:promptobus/);
    const foreign = briefCase('pb250-brief-conflict', stamp);
    const conflict = foreign.lift(LIVE_WT);
    assert.notEqual(conflict.status, 0, conflict.stdout);
    assert.match(conflict.stderr, /worktree directory exists without a record for approver:warden/);
    assert.deepEqual(foreign.names(), ['brief-warden.md']);
    assert.equal(existsSync(foreign.kept), false);
    assert.deepEqual(owner.names(), ['brief-approver-warden.md', 'brief-warden.md']);
  });

  test('failed Claude launch keeps only the worker brief', (t) => {
    const refusal = LIVE_BG + '.refuse';
    writeFileSync(refusal, '');
    t.after(() => rmSync(refusal));
    const failed = briefCase('pb250-brief-fail', 't20260925-183001');
    const result = failed.lift(LIVE_WT);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /claude --bg exited with code 1: launch refused/);
    assert.deepEqual(failed.names(), ['brief-warden.md']);
    assert.equal(existsSync(failed.kept), false);
  });

  test('status points relift at the worker worktree and its recorded address', async () => {
    const { stallLine } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
    const reliftLine = stallLine(
      {
        kind: 'gone',
        address: 'approver:warden',
        repoAbs: liveApprover.metadata.repoAbs,
        harness: 'claude',
        ref: liveApprover.metadata.name,
        reason: 'not in the list',
      },
      LIVE_TASK,
      hostOf(LIVE_WS),
    );

    assert.match(reliftLine, /approver:warden/);
    assert.match(reliftLine, /--approver/);
    assert.match(reliftLine, /--harness claude/);
    assert.ok(reliftLine.includes(`"${LIVE_WT}"`), reliftLine);
    assert.ok(!reliftLine.includes(`"${LIVE_REPO}"`), reliftLine);
    assert.doesNotMatch(reliftLine, /approver:promptobus/);
  });

  test('MCP delivers status, hand-off and worker reply under the sending session', async () => {
    for (const [role, to, type, body] of [
      ['approver:warden', 'orchestrator', 'status', 'approver live via mcp'],
      ['approver:warden', 'worker:warden', 'question', 'hand-off'],
      ['worker:warden', 'approver:warden', 'answer', 'here'],
    ]) {
      const session = role === 'worker:warden' ? workerSession : liveApprover.metadata.sessionId;
      const result = await mcpSend(
        role,
        { to, type, body },
        { home: LIVE_HOME, task: LIVE_TASK, cwd: LIVE_WS, env: { CLAUDE_CODE_SESSION_ID: session } },
      );
      const text = success(result) + result.stderr;
      assert.ok(text.includes('sent ' + type), text);
      if (type !== 'answer') assert.match(text, /· id /);
      if (to !== 'orchestrator') assert.equal(store.countInbox(LIVE_HOME, LIVE_TASK, to), 1, to);
    }
  });

  function lifecycle() {
    const stops = [];
    function closeApprover(method, ref) {
      stops.push({ method, ref });
      return { ok: true, stopped: true, note: 'closed' };
    }
    const registry = createRegistry({
      drivers: {
        claude: {
          ...claudeDriver,
          inspect: (ref) => ({
            state: ref === liveApprover.sessionRef && !stops.length ? 'alive' : 'gone',
            busy: false,
            stall: null,
            id: ref,
            note: null,
          }),
          stop: (ref) => closeApprover('stop', ref),
          stopBound(ref, selection) {
            selection.verify();
            assert.equal(selection.home, LIVE_HOME);
            assert.equal(selection.task, LIVE_TASK);
            assert.equal(selection.address, 'approver:warden');
            assert.equal(selection.sessionId, liveApprover.metadata.sessionId);
            assert.equal(selection.launchId, liveApprover.metadata.nativeLaunchId);
            assert.equal(selection.inactive, false);
            return closeApprover('stopBound', ref);
          },
          sweepParticipant() {},
        },
      },
    });
    const sweepAddress = (address) => sweep(LIVE_WS, { task: LIVE_TASK, address }, { registry });
    return { registry, stops, sweepAddress };
  }
  function publish(lifecycleTree, lifecycleBranch) {
    const workerHead = g(LIVE_WT, 'rev-parse', 'HEAD');
    writeFileSync(path.join(lifecycleTree, 'warden.txt'), 'work\n');
    g(lifecycleTree, 'add', 'warden.txt');
    g(lifecycleTree, 'commit', '-m', 'accepted work', '-m', `Squash-of: ${workerHead}`, '-q');
    const published = spawnSync(
      process.execPath,
      [
        CLI,
        'lease',
        '--as',
        'approver:warden',
        '--task',
        LIVE_TASK,
        '--key',
        LIVE_REPO,
        '--',
        'git',
        '-C',
        LIVE_REPO,
        'merge',
        '--ff-only',
        lifecycleBranch,
      ],
      {
        encoding: 'utf8',
        cwd: LIVE_WS,
        env: { ...process.env, PROMPTOBUS_LEASE_DIR: path.join(LIVE, 'publication-lease'), PROMPTOBUS_WARDEN: 'off' },
      },
    );

    success(published);
    assert.equal(g(LIVE_REPO, 'rev-parse', 'HEAD'), g(lifecycleTree, 'rev-parse', 'HEAD'));
  }
  test('publication retains the review diff and sweep requires exactly one stop of the lifted session', async (t) => {
    const lifecycleTree = liveApprover.metadata.worktree;
    const lifecycleBranch = liveApprover.metadata.branch;

    publish(lifecycleTree, lifecycleBranch);
    const postPublication = planReview(LIVE_WS, { target: lifecycleTree, task: LIVE_TASK, dryRun: true });
    const reviewOutput = await capture(() => review(LIVE_WS, { target: lifecycleTree, task: LIVE_TASK, dryRun: true }));

    assert.ok(postPublication.baseLine.includes(liveApprover.metadata.baseSha), postPublication.baseLine);
    assert.match(postPublication.diff, /warden\.txt/);
    assert.ok(reviewOutput.trim());
    assert.doesNotMatch(reviewOutput, /no changes — nothing to review/);
    const workerForSweep = store.participantOf(store.readTask(LIVE_HOME, LIVE_TASK), 'worker:warden');
    store.upsertParticipant(LIVE_HOME, LIVE_TASK, {
      ...workerForSweep,
      sessionRef: 'worker-warden-ref',
      metadata: { ...workerForSweep.metadata, repoAbs: LIVE_REPO },
    });

    const { registry, stops, sweepAddress } = lifecycle();
    store.bindSessionIdentity(() => ({ id: liveApprover.metadata.sessionId }));
    t.after(() => store.bindSessionIdentity(null));
    const workerSweep = await capture(() => sweepAddress('worker:warden'));
    assert.equal(existsSync(LIVE_WT), false, workerSweep);
    assert.equal(branchExists(LIVE_REPO, workerBranch), false, workerSweep);
    const address = 'approver:warden';
    const liveSweep = await expectFail(() => sweepAddress(address));
    assert.ok(liveSweep.failed, liveSweep.out);
    assert.match(liveSweep.out, /session is still alive/);
    assert.ok(existsSync(lifecycleTree));
    assert.deepEqual(stops, []);
    await capture(() => stop(LIVE_WS, { task: LIVE_TASK, address }, { registry }));
    assert.equal(typeof claudeDriver.stopBound, 'function');
    assert.deepEqual(stops, [{ method: 'stopBound', ref: liveApprover.sessionRef }]);
    const out = await capture(() => sweepAddress(address));
    assert.equal(existsSync(lifecycleTree), false, out);
    assert.equal(branchExists(LIVE_REPO, lifecycleBranch), false, out);
    assert.equal(stops.length, 1);
  });

  test('sweep preserves an unmerged approver branch and worktree', async (t) => {
    store.bindSessionIdentity(() => ({ id: liveApprover.metadata.sessionId }));
    t.after(() => store.bindSessionIdentity(null));
    const unmergedTree = path.join(LIVE_REPO, '.claude', 'worktrees', 'unmerged-approver');
    const unmergedBranch = 'worktree-promptobus-unmerged-approver';
    const unmergedMade = createWorktree(LIVE_REPO, unmergedTree, unmergedBranch, 'main');
    if (!unmergedMade.created) throw new Error(`createWorktree failed: ${unmergedMade.error}`);
    writeFileSync(path.join(unmergedTree, 'unmerged.txt'), 'unaccepted\n');
    g(unmergedTree, 'add', '.');
    g(unmergedTree, 'commit', '-m', 'unaccepted', '-q');
    store.upsertParticipant(
      LIVE_HOME,
      LIVE_TASK,
      store.participantRecord('approver:unmerged', {
        harness: 'claude',
        sessionRef: 'unmerged-ref',
        sessionId: '00000000-0000-4000-8000-0000000000bb',
        repoAbs: LIVE_REPO,
        worktree: unmergedTree,
        branch: unmergedBranch,
        worktreeGeneration: unmergedMade.generation,
      }),
    );
    store.recordWorktreeGeneration(LIVE_HOME, LIVE_TASK, 'approver:unmerged', unmergedMade.generation);

    const { sweepAddress } = lifecycle();
    const out = await capture(() => sweepAddress('approver:unmerged'));
    assert.ok(existsSync(unmergedTree), out);
    assert.ok(branchExists(LIVE_REPO, unmergedBranch), out);
    assert.match(out, /left in place/);
  });
});
const GEN_ADAPTER = 'generated-adapter.md';
const GEN_TOOL = path.join('node_modules', 'gen-tool', 'gen.js');
const GEN_TOOL_CODE = `require('node:fs').writeFileSync(${JSON.stringify(GEN_ADAPTER)}, 'adapter');`;
const GEN_BIN = path.join(SB, 'gen-bin');
const GEN_BG = path.join(SB, 'gen-session.txt');

async function liftWithGenerator(name, generate, npmSource, { enclosing = false } = {}) {
  const repo = path.join(WS, 'repos', 'demo_team', name);
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-b', 'main');
  writeFileSync(path.join(repo, 'AGENTS.md'), 'repo\n');
  writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({ name, private: true })}\n`);
  writeFileSync(
    path.join(repo, 'package-lock.json'),
    `${JSON.stringify({
      name,
      lockfileVersion: 3,
      requires: true,
      packages: {},
    })}\n`,
  );
  writeFileSync(path.join(repo, '.gitignore'), `node_modules\n${GEN_ADAPTER}\n`);
  writeFileSync(path.join(repo, 'promptobus.json'), `${JSON.stringify({ generate })}\n`);
  g(repo, 'add', '.');
  g(repo, 'commit', '-m', 'declare a generator', '-q');
  if (enclosing) {
    mkdirSync(path.join(repo, path.dirname(GEN_TOOL)), { recursive: true });
    writeFileSync(path.join(repo, GEN_TOOL), GEN_TOOL_CODE);
  }
  const task = `pb326-approver-${name}`;
  store.createTask(HOME, {
    id: task,
    title: `approver generator ${name}`,
    status: 'active',
    adapter: { slug: 'pb326', stamp: 't20261004-000000' },
    participants: [],
  });
  store.upsertParticipant(
    HOME,
    task,
    store.participantRecord(`worker:${name}`, {
      harness: 'claude',
      repo: `repos/demo_team/${name}`,
      repoAbs: repo,
      branch: `worktree-${name}`,
      worktree: repo,
    }),
  );
  recordOwnerResult(HOME, task, repo, name);

  assignReviewer(HOME, task, repo, name);
  reviewResult(HOME, task, name);
  stubClaude(GEN_BIN, GEN_BG, 'sess-gen');
  stubCommand(GEN_BIN, 'npm', npmSource);
  rmSync(GEN_BG, { force: true });
  const priorPath = process.env.PATH;
  const priorWarden = process.env.PROMPTOBUS_WARDEN;
  process.env.PATH = `${GEN_BIN}${path.delimiter}${NODE_BIN}${path.delimiter}${priorPath ?? ''}`;
  process.env.PROMPTOBUS_WARDEN = 'off';
  const generatorService = ownedServiceFixture();
  let out = '';
  try {
    out = await capture(() =>
      approverLift(WS, {
        target: repo,
        task,
        harness: 'claude',
        tool: { ok: true, bin: path.join(GEN_BIN, 'claude'), version: '2.1.295' },
      }),
    );
  } finally {
    generatorService.restore();
    process.env.PATH = priorPath;
    if (priorWarden === undefined) delete process.env.PROMPTOBUS_WARDEN;
    else process.env.PROMPTOBUS_WARDEN = priorWarden;
  }
  const tree = store.participantOf(store.readTask(HOME, task), `approver:${name}`)?.metadata?.worktree;
  return { repo, tree, out };
}

test('fresh worktree installs dependencies before generation and stays clean', async () => {
  const installed = await liftWithGenerator(
    'gen-api',
    ['node', GEN_TOOL],
    `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync(${JSON.stringify(path.dirname(GEN_TOOL))}, { recursive: true });
writeFileSync(${JSON.stringify(GEN_TOOL)}, ${JSON.stringify(GEN_TOOL_CODE)});`,
  );

  assert.equal(readFileSync(path.join(installed.tree, GEN_ADAPTER), 'utf8'), 'adapter');
  assert.equal(g(installed.tree, 'status', '--porcelain'), '');
  const install = installed.out.indexOf('worktree dependencies installed');
  assert.ok(
    install >= 0 && install < installed.out.indexOf('repository skills generated in the worktree'),
    installed.out,
  );
});
test('successful generation from enclosing dependencies still reports the failed install', async () => {
  const refused = await liftWithGenerator(
    'gen-upward',
    ['node', '-e', "require('gen-tool/gen.js')"],
    "process.stderr.write('ERESOLVE unable to resolve dependency tree\\n'); process.exit(7);",
    { enclosing: true },
  );

  assert.equal(readFileSync(path.join(refused.tree, GEN_ADAPTER), 'utf8'), 'adapter');
  assert.match(
    refused.out,
    /repository skills generated in the worktree \(.*\), but the dependency install refused before it/,
  );
});

describe('approver worktree generations', () => {
  const APPR_GEN_TASK = 'pb301-approver-gen-t20261206-010000';

  const APPR_REPO = repository(WS, 'demo_team/appr-gen', { 'AGENTS.md': 'appr-gen\n' });
  const APPR_WORKER_WT = path.join(APPR_REPO, PROMPTOBUS_WORKTREE_DIR_REL, 'worker-subject');
  const workerSubjectMade = createWorktree(APPR_REPO, APPR_WORKER_WT, 'worktree-promptobus-worker-subject', 'main');
  writeFileSync(path.join(APPR_WORKER_WT, 'piece.txt'), 'worker piece\n');
  g(APPR_WORKER_WT, 'add', 'piece.txt');
  g(APPR_WORKER_WT, 'commit', '-m', 'worker piece', '-q');

  const workerTree = {
    harness: 'claude',
    mode: 'managed',
    repo: 'repos/demo_team/appr-gen',
    repoAbs: APPR_REPO,
    worktree: APPR_WORKER_WT,
    worktreeName: 'worker-subject',
    branch: 'worktree-promptobus-worker-subject',
    worktreeGeneration: workerSubjectMade.generation,
  };
  const apprNewRootWt = path.join(APPR_REPO, PROMPTOBUS_WORKTREE_DIR_REL, 'approver-newroot');
  const apprNewRootBranch = 'worktree-promptobus-approver-newroot';

  function recordApprover(previousGeneration) {
    const apprNewRootMade = createWorktree(APPR_REPO, apprNewRootWt, apprNewRootBranch, 'main', previousGeneration);
    store.upsertParticipant(
      HOME,
      APPR_GEN_TASK,
      store.participantRecord('approver:appr-gen', {
        harness: 'claude',
        mode: 'managed',
        sessionRef: 'dead-appr-gen',
        repo: 'repos/demo_team/appr-gen',
        repoAbs: APPR_REPO,
        reviewSubject: APPR_WORKER_WT,
        worktree: apprNewRootWt,
        worktreeName: 'approver-newroot',
        branch: apprNewRootBranch,
        worktreeGeneration: apprNewRootMade.generation,
      }),
    );
    store.recordWorktreeGeneration(HOME, APPR_GEN_TASK, 'approver:appr-gen', apprNewRootMade.generation);

    assert.ok(apprNewRootMade.generation);
    return apprNewRootMade.generation;
  }
  before(() => {
    store.createTask(HOME, {
      id: APPR_GEN_TASK,
      title: 'approver generation continuity',
      status: 'active',
      owner: 'owner-appr-gen',
      adapter: { slug: 'pb301', stamp: 't20261206-010000' },
      participants: [],
    });

    assignParticipant(
      HOME,
      APPR_GEN_TASK,
      store.participantRecord('worker:appr-gen', {
        ...workerTree,
        sessionRef: 'dead-worker-appr-gen',
        started: assignedAt,
      }),
    );
    store.recordWorktreeGeneration(HOME, APPR_GEN_TASK, 'worker:appr-gen', workerSubjectMade.generation);
    store.sendMessage(HOME, APPR_GEN_TASK, {
      from: 'worker:appr-gen',
      to: store.ORCHESTRATOR,
      type: 'result',
      body: 'done',
    });

    assignReviewer(HOME, APPR_GEN_TASK, APPR_WORKER_WT, 'appr-gen', workerTree.repo);
    reviewResult(HOME, APPR_GEN_TASK, 'appr-gen', 'ok');
  });
  test('resume and sweep require the recorded generation even at the same path and branch', async (t) => {
    const generation = recordApprover();
    const preview = () => planApprover(WS, { ...claudePreview, target: APPR_WORKER_WT, task: APPR_GEN_TASK });
    const resumed = preview();
    assert.equal(resumed.worktreePath, apprNewRootWt);
    assert.equal(resumed.knownWorktreeGeneration, generation);
    const marker = path.join(realpathSync(g(apprNewRootWt, 'rev-parse', '--absolute-git-dir')), WORKTREE_MARKER_FILE);
    const original = readFileSync(marker);
    writeFileSync(marker, JSON.stringify({ version: 1, generation: 'tampered' }));
    assert.throws(preview, /generation marker does not match/);
    writeFileSync(marker, original);
    g(APPR_REPO, 'worktree', 'remove', apprNewRootWt);
    const strayApprWt = path.join(APPR_REPO, '.claude', 'worktrees', 'stray-approver-branch');
    g(APPR_REPO, 'worktree', 'add', '-q', strayApprWt, apprNewRootBranch);

    assert.throws(preview, (e) => e.message.includes(apprNewRootBranch));
    assert.equal(existsSync(apprNewRootWt), false);
    g(APPR_REPO, 'worktree', 'remove', strayApprWt);
    g(APPR_REPO, 'worktree', 'add', '-q', apprNewRootWt, apprNewRootBranch);
    const deadApprDriver = {
      ...claudeDriver,
      inspect: () => ({ state: 'gone', busy: false, stall: null, id: null, note: null }),
      sweepParticipant: () => {},
    };
    const deadApprReg = createRegistry({ drivers: { claude: deadApprDriver } });
    store.bindSessionIdentity(() => ({ id: 'owner-appr-gen' }));

    t.after(() => store.bindSessionIdentity(null));
    const sweepTree = () =>
      capture(() => sweep(WS, { task: APPR_GEN_TASK, address: 'approver:appr-gen' }, { registry: deadApprReg }));
    assert.match(await sweepTree(), /left in place/);
    assert.ok(existsSync(apprNewRootWt));
    assert.ok(branchExists(APPR_REPO, apprNewRootBranch));
    g(APPR_REPO, 'worktree', 'remove', apprNewRootWt);
    assert.notEqual(recordApprover(generation), generation);
    const out = await sweepTree();
    assert.equal(existsSync(apprNewRootWt), false, out);
    assert.equal(branchExists(APPR_REPO, apprNewRootBranch), false, out);
    assert.ok(existsSync(APPR_WORKER_WT), out);
    assert.ok(branchExists(APPR_REPO, workerTree.branch), out);
  });
  test('done protects a worker tree even when the approver points at the same path', async (t) => {
    store.bindSessionIdentity(() => ({ id: 'owner-appr-gen' }));
    t.after(() => store.bindSessionIdentity(null));
    const PROTECT_TASK = 'pb301-appr-protect-t20261206-020000';
    store.createTask(HOME, {
      id: PROTECT_TASK,
      title: 'done protects worker tree from approver',
      status: 'active',
      owner: 'owner-appr-gen',
      adapter: { slug: 'pb301', stamp: 't20261206-020000' },
      participants: [],
    });

    for (const [role, fields] of [
      ['worker', { sessionRef: 'alive-worker-protect' }],
      ['approver', { sessionRef: 'dead-appr-protect', reviewSubject: APPR_WORKER_WT }],
    ]) {
      const address = role + ':appr-gen';
      store.upsertParticipant(HOME, PROTECT_TASK, store.participantRecord(address, { ...workerTree, ...fields }));
      store.recordWorktreeGeneration(HOME, PROTECT_TASK, address, workerTree.worktreeGeneration);
    }
    const protectOut = await capture(() =>
      done(WS, {
        task: PROTECT_TASK,
        'keep-sessions': true,
        snapshot: (participants) =>
          snapshotOfList(
            participants,
            participants
              .filter((p) => p.sessionRef === 'alive-worker-protect')
              .map((p) => ({ id: p.sessionRef, name: p.sessionRef, pid: process.pid, state: 'working' })),
          ),
      }),
    );

    assert.ok(existsSync(APPR_WORKER_WT), protectOut);
    assert.match(protectOut, /belongs to the owner step and stays in place/);
  });
});
