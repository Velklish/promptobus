import './home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, captureSplit } from './console.mjs';
import { hostOf } from '../lib/host.js';
import { nativeContextMetadata } from '../lib/native-participant-context.js';
import * as store from '../lib/store.js';
import { planApprover } from '../lib/approver.js';
import { planReview, review, step, worktreeOwner } from '../lib/review.js';
import { STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
import { addressList, admitsAddress, registryOf } from '../dist/index.js';

const box = realpathSync(makeSandbox('promptobus-test-registry-'));
const ws = path.join(box, 'ws');
const clone = path.join(ws, 'repos', 'demo', 'project');
const subject = path.join(clone, '.claude', 'worktrees', 'piece');
const pipeline = {
  owner: { name: 'worker', kind: 'edits-tree' },
  gates: [
    { name: 'reviewer', kind: 'reads-diff' },
    { name: 'security', kind: 'reads-diff' },
    { name: 'approver', kind: 'writes-main-tree' },
  ],
};
mkdirSync(clone, { recursive: true });
writeHostConfig(ws, { pipeline });
const git = (at, ...args) => {
  const run = spawnSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};
git(clone, 'init', '-b', 'main');
writeFileSync(path.join(clone, 'change.txt'), 'before\n');
git(clone, 'add', '.');
git(clone, 'commit', '-qm', 'initial');
const base = git(clone, 'rev-parse', 'HEAD');
git(clone, 'worktree', 'add', '-qb', 'piece', subject, 'main');
writeFileSync(path.join(subject, 'change.txt'), 'after\n');
git(subject, 'add', '.');
git(subject, 'commit', '-qm', 'change');
const host = hostOf(ws);
const cli = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const home = host.promptobusHome();
const task = 'step-t20260927-000000';
store.createTask(home, { id: task, title: 'gate steps', status: 'active', participants: [] });
const assignedAt = '2026-09-26T00:00:00.000Z';
const registry = registryOf(host);
const participant = (address, fields) =>
  store
    .bus(home, { cli: '0.28.0' })
    .assignParticipant(
      task,
      store.participantRecord(address, { harness: 'claude', started: assignedAt, ...fields }, registry),
    );
const result = (address) =>
  store.sendMessage(home, task, {
    from: address,
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reported',
  });
participant('worker:piece', { repoAbs: clone, worktree: subject, baseSha: base });

test('the first gate lifts without a predecessor, and a later gate names the missing result', () => {
  const first = planReview(host, { target: subject, task, stepName: 'reviewer', dryRun: true });
  assert.equal(first.address, 'reviewer:piece');
  assert.throws(
    () => planReview(host, { target: subject, task, stepName: 'security', dryRun: true }),
    /step security requires a type=result message from reviewer:piece/,
  );
  assert.throws(
    () => planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true }),
    /step approver requires a type=result message from security:piece/,
  );
});

test('a later gate requires the current result at the same subject', () => {
  participant('reviewer:piece', { repoAbs: subject, reviewAssignedAt: assignedAt });
  result('reviewer:piece');
  const security = planReview(host, { target: subject, task, stepName: 'security', dryRun: true });
  assert.equal(security.address, 'security:piece');
  assert.ok(security.diffPath.includes('security-piece.diff'));
  store.bus(home).assignParticipant(task, store.participantOf(store.readTask(home, task), 'reviewer:piece'));
  assert.throws(
    () => planReview(host, { target: subject, task, stepName: 'security', dryRun: true }),
    /no result is recorded after its current assignment/,
  );
  result('reviewer:piece');
  participant('security:piece', { repoAbs: clone, reviewAssignedAt: assignedAt });
  result('security:piece');
  assert.throws(
    () => planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true }),
    /recorded subject is .*project, not .*piece/,
  );
  participant('security:piece', { repoAbs: subject, reviewAssignedAt: assignedAt });
});

test('a main-tree gate needs both predecessor and owner results', () => {
  result('security:piece');
  assert.throws(
    () => planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true }),
    /step approver requires a type=result message from worker:piece/,
  );
  result('worker:piece');
  const planned = planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true });
  assert.equal(planned.address, 'approver:piece');
  assert.equal(planned.repoDir, subject);
  assert.ok(planned.worktreePath.startsWith(path.join(clone, '.promptobus-worktrees')));
  assert.ok(planned.addDirs.includes(subject));
});

test('a named reads-diff gate keeps the reviewer sandbox and accepts kind or legacy role classification', () => {
  const denyTask = 'step-denies-t20260927-000005';
  store.createTask(home, { id: denyTask, title: 'kind denies', status: 'active', participants: [] });
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    denyTask,
    store.participantRecord(
      'worker:piece',
      {
        harness: 'claude',
        worktree: subject,
        baseSha: base,
        started: assignedAt,
      },
      registry,
    ),
  );
  const shippedHost = { ...host, pipeline: () => [pipeline.owner, pipeline.gates[0]] };
  const namedHost = { ...host, pipeline: () => [pipeline.owner, pipeline.gates[1]] };
  for (const harness of ['claude', 'cursor', 'codex']) {
    const shipped = planReview(shippedHost, {
      target: subject,
      task: denyTask,
      stepName: 'reviewer',
      harness,
      dryRun: true,
    });
    const named = planReview(namedHost, {
      target: subject,
      task: denyTask,
      stepName: 'security',
      harness,
      dryRun: true,
    });
    assert.equal(named.repoDir, shipped.repoDir, harness);
    assert.deepEqual(named.settings.permissions?.deny, shipped.settings.permissions?.deny, harness);
    assert.equal(named.settings.sandbox, shipped.settings.sandbox, harness);
    assert.equal(named.settings.approvalPolicy, shipped.settings.approvalPolicy, harness);
  }
  const calls = [];
  const servers = () => ({ servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } }, external: [] });
  const kindHost = {
    ...namedHost,
    participantServers: servers,
    participantDenyToolsByKind: (kind) => {
      calls.push(kind);
      return { tools: [{ server: 'catalog', tool: 'create_entry' }], complete: true };
    },
  };
  const kindPlan = planReview(kindHost, {
    target: subject,
    task: denyTask,
    stepName: 'security',
    harness: 'codex',
    dryRun: true,
  });
  assert.deepEqual(kindPlan.mcpConfig.mcpServers.catalog.disabled_tools, ['create_entry']);
  assert.equal(kindPlan.refusal, null);
  assert.deepEqual(calls, ['reads-diff']);

  const legacyHost = {
    ...namedHost,
    participantServers: servers,
    participantDenyTools: (role) => {
      if (role !== 'reviewer' && role !== 'approver') throw new Error(`unknown deny role ${role}`);
      calls.push(role);
      return {
        tools: [{ server: 'catalog', tool: role === 'reviewer' ? 'create_entry' : 'merge_entry' }],
        complete: true,
      };
    },
  };
  const legacyReview = planReview(legacyHost, {
    target: subject,
    task: denyTask,
    stepName: 'security',
    harness: 'codex',
    dryRun: true,
  });
  assert.deepEqual(legacyReview.mcpConfig.mcpServers.catalog.disabled_tools, ['create_entry']);
  assert.equal(legacyReview.refusal, null);
  const writerHost = { ...legacyHost, pipeline: () => [pipeline.owner, pipeline.gates[2]] };
  const writerTask = 'step-legacy-writer-t20260927-000006';
  store.createTask(home, { id: writerTask, title: 'strict legacy classifier', status: 'active', participants: [] });
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    writerTask,
    store.participantRecord(
      'worker:piece',
      {
        harness: 'claude',
        worktree: subject,
        started: assignedAt,
      },
      registryOf(writerHost),
    ),
  );
  store.sendMessage(home, writerTask, {
    from: 'worker:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reported',
  });
  const legacyWriter = planApprover(writerHost, {
    target: subject,
    task: writerTask,
    stepName: 'approver',
    harness: 'codex',
    dryRun: true,
  });
  assert.equal(legacyWriter.refusal, null);
  assert.deepEqual(legacyWriter.mcpConfig.mcpServers.catalog.disabled_tools, ['merge_entry']);
  assert.deepEqual(calls, ['reads-diff', 'reviewer', 'approver']);
});

test('a cleared predecessor assignment refuses the next gate until a new result', async () => {
  store.stampReviewAssignment(home, task, 'security:piece', null);
  const missing = /step approver requires a type=result message from security:piece.*pending publication/;
  assert.throws(() => planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true }), missing);
  await assert.rejects(() => step(host, { stepName: 'approver', target: subject, task, dryRun: true }), missing);
  const assignment = store.sendMessage(home, task, {
    from: store.ORCHESTRATOR,
    to: 'security:piece',
    type: 'task',
    body: 'review again',
  });
  store.stampReviewAssignment(home, task, 'security:piece', assignment.message.id, assignment.message.ts);
  result('security:piece');
  assert.equal(
    planApprover(host, { target: subject, task, stepName: 'approver', dryRun: true }).address,
    'approver:piece',
  );
});

test('step and the review aliases print the selected declared step', async () => {
  const selected = await capture(() => step(host, { stepName: 'security', target: subject, task, dryRun: true }));
  assert.match(selected, /step security \(reads-diff\)/);
  const reviewed = await capture(() => review(host, { target: subject, task, dryRun: true }));
  assert.match(reviewed, /step reviewer \(reads-diff\)/);
  const accepted = await capture(() => review(host, { target: subject, task, approver: true, dryRun: true }));
  assert.match(accepted, /step approver \(writes-main-tree\)/);
  await assert.rejects(
    () => step(host, { stepName: 'worker', target: subject, task, dryRun: true }),
    /not a gate in the declared pipeline/,
  );
});

test('the checkout CLI accepts step and prints the selected step', () => {
  const run = spawnSync(process.execPath, [cli, 'step', 'security', subject, '--task', task, '--dry-run'], {
    cwd: ws,
    encoding: 'utf8',
    env: { ...process.env, PROMPTOBUS_HOME: home },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /step security \(reads-diff\)/);
  assert.match(run.stdout, /security:piece/);
});

test('an approver-only declaration has no review alias and waits for the owner result', async () => {
  const onlyHost = { ...host, pipeline: () => [pipeline.owner, pipeline.gates[2]] };
  await assert.rejects(
    () => review(onlyHost, { target: subject, task, dryRun: true }),
    /review has no reads-diff gate in the declared pipeline/,
  );
  const out = await capture(() => review(onlyHost, { target: subject, task, approver: true, dryRun: true }));
  assert.match(out, /step approver \(writes-main-tree\)/);
  const noOwnerTask = 'step-no-owner-t20260927-000001';
  store.createTask(home, { id: noOwnerTask, title: 'missing owner result', status: 'active', participants: [] });
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    noOwnerTask,
    store.participantRecord(
      'worker:piece',
      {
        harness: 'claude',
        worktree: subject,
        started: assignedAt,
      },
      registryOf(onlyHost),
    ),
  );
  assert.throws(
    () => planApprover(onlyHost, { target: subject, task: noOwnerTask, stepName: 'approver', dryRun: true }),
    /type=result message from worker:piece/,
  );
});

test('a renamed owner is the recorded worktree owner and its result opens the main-tree gate', () => {
  const renamedHost = {
    ...host,
    pipeline: () => [
      { name: 'builder', kind: 'edits-tree' },
      { name: 'approver', kind: 'writes-main-tree' },
    ],
  };
  const renamedRegistry = registryOf(renamedHost);
  assert.ok(!admitsAddress(renamedRegistry, 'worker:piece'));
  assert.ok(admitsAddress(renamedRegistry, 'builder:piece'));
  assert.equal(renamedRegistry.activeSteps.join(','), 'builder,approver');
  assert.equal(addressList(renamedRegistry), 'orchestrator, builder:<slug> or approver:<slug>');
  const noOwnerTask = 'step-renamed-owner-t20260927-000002';
  store.createTask(home, {
    id: noOwnerTask,
    title: 'renamed owner without result',
    status: 'active',
    participants: [],
  });
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    noOwnerTask,
    store.participantRecord(
      'builder:piece',
      {
        harness: 'claude',
        worktree: subject,
        started: assignedAt,
      },
      renamedRegistry,
    ),
  );
  assert.throws(
    () => planApprover(renamedHost, { target: subject, task: noOwnerTask, stepName: 'approver', dryRun: true }),
    /type=result message from builder:piece/,
  );
  store.sendMessage(home, noOwnerTask, {
    from: 'builder:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reported',
  });
  const planned = planApprover(renamedHost, { target: subject, task: noOwnerTask, stepName: 'approver', dryRun: true });
  assert.equal(planned.address, 'approver:piece');
  assert.equal(planned.workerAddress, 'builder:piece');
});

test('the one direct route joins the declared owner and writes-main-tree step only', () => {
  const routedHost = {
    ...host,
    pipeline: () => [
      { name: 'builder', kind: 'edits-tree' },
      { name: 'security', kind: 'reads-diff' },
      { name: 'merge', kind: 'writes-main-tree' },
    ],
  };
  const routedTask = 'step-rights-t20260927-000004';
  const routedRegistry = registryOf(routedHost);
  assert.throws(
    () => planReview(routedHost, { target: subject, task, stepName: 'merge', dryRun: true }),
    /step merge is writes-main-tree, not reads-diff/,
  );
  assert.throws(
    () => planApprover(routedHost, { target: subject, task, stepName: 'security', dryRun: true }),
    /step security is reads-diff, not writes-main-tree/,
  );
  store.createTask(home, { id: routedTask, title: 'kind routes', status: 'active', participants: [] });
  const addresses = [
    ['builder:piece', '00000000-0000-4000-8000-000000000021'],
    ['security:piece', '00000000-0000-4000-8000-000000000022'],
    ['merge:piece', '00000000-0000-4000-8000-000000000023'],
  ];
  for (const [address, sessionId] of addresses) {
    store.bus(home, { cli: '0.28.0' }).assignParticipant(
      routedTask,
      store.participantRecord(
        address,
        {
          harness: 'claude',
          sessionId,
          started: assignedAt,
          ...(address.startsWith('builder:') ? { worktree: subject } : {}),
          ...(address.startsWith('security:') ? { repoAbs: subject, reviewAssignedAt: assignedAt } : {}),
          ...(address.startsWith('merge:') ? { reviewSubject: subject } : {}),
        },
        routedRegistry,
      ),
    );
  }
  const send = (from, to, type = 'question', artifactPath = undefined) =>
    store.sendMessage(
      home,
      routedTask,
      {
        from,
        to,
        type,
        body: 'route',
        artifactPath,
        session: store.participantOf(store.readTask(home, routedTask), from).metadata.sessionId,
      },
      { registry: routedRegistry, status: 'promptobus status' },
    );
  assert.ok(send('builder:piece', 'merge:piece').message.id);
  assert.ok(send('merge:piece', 'builder:piece').message.id);
  assert.throws(() => send('security:piece', 'builder:piece'), /through the orchestrator/);
  assert.throws(() => send('builder:piece', 'security:piece'), /through the orchestrator/);
  const attachment = path.join(box, 'security-attachment.txt');
  writeFileSync(attachment, 'not sent');
  assert.throws(() => send('security:piece', 'builder:piece', 'artifact', attachment), {
    message: 'reviewer checkpoint: reviewers cannot attach filesystem paths',
  });
  store.sendMessage(home, routedTask, {
    from: 'builder:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reported',
  });
  store.sendMessage(home, routedTask, {
    from: 'security:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reported',
  });
  const keyedHost = {
    ...routedHost,
    participantServers: () => ({
      servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } },
      external: [],
    }),
    participantDenyToolsByKind: (kind) => ({
      tools: kind === 'writes-main-tree' ? [{ server: 'catalog', tool: 'create_entry' }] : [],
      complete: true,
    }),
  };
  const merge = planApprover(keyedHost, { target: subject, task: routedTask, stepName: 'merge', dryRun: true });
  assert.ok(merge.worktreePath.startsWith(path.join(clone, '.promptobus-worktrees')));
  assert.ok(merge.prompt.includes(`session cwd is the approver worktree ${merge.worktreePath}`));
  assert.ok(merge.addDirs.includes(subject));
  assert.ok(merge.settings.permissions.deny.includes('mcp__catalog__create_entry'));
});

test('only the declared edits-tree owner is selected from matching worktrees', () => {
  const nonOwner = { role: 'security', metadata: { worktree: subject } };
  const worker = { role: 'worker', metadata: { worktree: subject } };
  const builder = { role: 'builder', metadata: { worktree: subject } };
  const builderStep = { name: 'builder', kind: 'edits-tree' };
  assert.equal(worktreeOwner(pipeline.owner, { participants: [nonOwner, worker] }, subject), worker);
  assert.equal(worktreeOwner(builderStep, { participants: [nonOwner, builder] }, subject), builder);
  assert.equal(worktreeOwner(builderStep, { participants: [nonOwner] }, subject), null);
});

test('a renamed first review gate keeps solo review pickup on repeat', async () => {
  const soloHost = { ...host, pipeline: () => [pipeline.owner, pipeline.gates[1]] };
  const soloTask = 'step-solo-t20260927-000003';
  store.createTask(home, { id: soloTask, title: 'solo security review', status: 'active', participants: [] });
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    soloTask,
    store.participantRecord(
      'security:project',
      {
        harness: 'claude',
        repoAbs: clone,
        started: assignedAt,
        reviewAssignedAt: assignedAt,
      },
      registryOf(soloHost),
    ),
  );
  const picked = planReview(soloHost, { target: clone, stepName: 'security', dryRun: true });
  assert.equal(picked.taskId, soloTask);
  assert.equal(picked.address, 'security:project');
  const repeated = await captureSplit(() => review(soloHost, { target: clone, strategy: 'balanced', dryRun: true }));
  assert.equal(repeated.value.taskId, soloTask);
  assert.equal(repeated.value.address, 'security:project');
  assert.match(repeated.value.routingSkipped, /--strategy routes a lift/);
});

test('strict launch policy admits step/review/approver before selector and preserves sync planners', async () => {
  const strictTask = 'step-strict-t20260927-000010';
  store.createTask(home, { id: strictTask, title: 'strict step gates', status: 'active', participants: [] });
  store
    .bus(home, { cli: '0.28.0' })
    .assignParticipant(
      strictTask,
      store.participantRecord(
        'worker:piece',
        { harness: 'claude', worktree: subject, baseSha: base, started: assignedAt },
        registry,
      ),
    );
  store.sendMessage(home, strictTask, {
    from: 'worker:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'done',
  });
  const contextSkill = path.join(box, 'strict-step-skill');
  mkdirSync(contextSkill, { recursive: true });
  writeFileSync(path.join(contextSkill, 'SKILL.md'), '# STRICT_STEP_SKILL\n');
  writeFileSync(path.join(ws, 'AGENTS.md'), '# Workspace rule\n');

  const events = [];
  let preflightMode = 'allow';
  let resolvedSelection = {
    status: 'ready',
    harnesses: ['codex'],
    source: 'declared',
    sourcePath: path.join(ws, 'promptobus.json'),
    revision: 'rev-step-1',
  };
  const strictHost = {
    ...host,
    strictLaunchPolicy: {
      version: STRICT_LAUNCH_POLICY_VERSION,
      resolveHarnesses: async (input) => {
        events.push({ op: 'resolveHarnesses', ...input });
        return resolvedSelection;
      },
      authorizeLaunch: async (input) => {
        events.push({ op: 'authorizeLaunch', phase: input.phase, target: input.target, attempt: input.attempt });
        if (preflightMode === 'refuse') {
          return { status: 'refused', code: 'trust-required', detail: 'trust missing for step' };
        }
        return { status: 'allowed' };
      },
      prepareLaunch: async () => {
        throw new Error('dryRun must not call prepareLaunch');
      },
    },
    planParticipantContext: (req) => {
      events.push({ op: 'planParticipantContext', req });
      return { status: 'ready' };
    },
    selectParticipantContext: (req) => {
      events.push({ op: 'selectParticipantContext', req });
      return {
        rules: [{ path: path.join(ws, 'AGENTS.md'), reason: 'Workspace rule' }],
        skills: [{ name: 'strict-step-skill', root: contextSkill, reason: 'Step skill' }],
        resources: [],
      };
    },
  };

  // Direct synchronous calls refuse cleanly before touching selector on a strict host.
  assert.throws(
    () =>
      planReview(strictHost, { target: subject, task: strictTask, stepName: 'reviewer', contextPurpose: 'technical' }),
    /Strict launch policy requires async/,
  );
  assert.throws(
    () =>
      planApprover(strictHost, {
        target: subject,
        task: strictTask,
        stepName: 'approver',
        contextPurpose: 'technical',
      }),
    /Strict launch policy requires async/,
  );
  assert.equal(events.length, 0);

  // Refusals from resolveHarnesses and authorizeLaunch stop before selector and writes.
  resolvedSelection = {
    status: 'ready',
    harnesses: [],
    source: 'declared',
    sourcePath: path.join(ws, 'promptobus.json'),
    revision: 'rev-empty',
  };
  await assert.rejects(
    () =>
      step(strictHost, {
        stepName: 'reviewer',
        target: subject,
        task: strictTask,
        contextPurpose: 'technical',
        dryRun: true,
      }),
    /tools: \[\]/,
  );
  assert.deepEqual(
    events.map((e) => e.op),
    ['resolveHarnesses'],
  );

  events.length = 0;
  resolvedSelection = {
    status: 'ready',
    harnesses: ['codex'],
    source: 'declared',
    sourcePath: path.join(ws, 'promptobus.json'),
    revision: 'rev-step-1',
  };
  preflightMode = 'refuse';
  await assert.rejects(
    () =>
      step(strictHost, {
        stepName: 'reviewer',
        target: subject,
        task: strictTask,
        contextPurpose: 'technical',
        dryRun: true,
      }),
    /Launch refused \(trust-required\): trust missing for step/,
  );
  assert.deepEqual(
    events.map((e) => e.op),
    ['resolveHarnesses', 'authorizeLaunch'],
  );

  // Allowed path auto-selects sole codex before contextPreflightOnly selector and approverLift.
  events.length = 0;
  preflightMode = 'allow';
  const revPlan = await captureSplit(() =>
    step(strictHost, {
      stepName: 'reviewer',
      target: subject,
      task: strictTask,
      contextPurpose: 'technical',
      dryRun: true,
    }),
  );
  assert.equal(revPlan.value.driver.id, 'codex');
  assert.equal(events[0].op, 'resolveHarnesses');
  assert.equal(events[1].op, 'authorizeLaunch');
  assert.equal(events[1].target.harness, 'codex');
  assert.equal(events[1].target.mode, 'new');
  assert.ok(events.findIndex((e) => e.op === 'selectParticipantContext') > 1);

  // Dead reviewer rebind sends mode: 'replace' with participant address.
  store.bus(home, { cli: '0.28.0' }).assignParticipant(
    strictTask,
    store.participantRecord(
      'reviewer:piece',
      {
        harness: 'opencode',
        repoAbs: subject,
        reviewAssignedAt: assignedAt,
        sessionRef: 'dead-oc-reviewer',
        sessionId: 'oc-dead-1',
        reviewLaunchId: 'old-oc-launch',
        openCodeReviewStop: { launchId: 'old-oc-launch', sessionId: 'oc-dead-1', refusedBeforeAdmission: false },
        ...nativeContextMetadata(revPlan.value.selectedContext),
      },
      registry,
    ),
  );
  store.sendMessage(home, strictTask, {
    from: 'reviewer:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'reviewed',
  });
  // Dead security step unlocks approver while testing replace on dead reviewer.
  resolvedSelection = {
    status: 'ready',
    harnesses: ['claude', 'codex'],
    source: 'declared',
    sourcePath: path.join(ws, 'promptobus.json'),
    revision: 'rev-step-2',
  };
  events.length = 0;
  const rebindPlan = await captureSplit(() =>
    review(strictHost, {
      target: subject,
      task: strictTask,
      harness: 'codex',
      contextPurpose: 'technical',
      dryRun: true,
    }),
  );
  assert.equal(rebindPlan.value.driver.id, 'codex');
  assert.equal(events[1].target.mode, 'replace');
  assert.equal(events[1].target.participant, 'reviewer:piece');

  // Approver through step uses the same preflight ordering.
  store
    .bus(home, { cli: '0.28.0' })
    .assignParticipant(
      strictTask,
      store.participantRecord(
        'security:piece',
        { harness: 'claude', repoAbs: subject, reviewAssignedAt: assignedAt },
        registry,
      ),
    );
  store.sendMessage(home, strictTask, {
    from: 'security:piece',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'security ok',
  });
  resolvedSelection = {
    status: 'ready',
    harnesses: ['codex'],
    source: 'declared',
    sourcePath: path.join(ws, 'promptobus.json'),
    revision: 'rev-step-3',
  };
  events.length = 0;
  const appPlan = await captureSplit(() =>
    step(strictHost, {
      stepName: 'approver',
      target: subject,
      task: strictTask,
      contextPurpose: 'technical',
      dryRun: true,
    }),
  );
  assert.equal(appPlan.value.driver.id, 'codex');
  assert.equal(events[0].op, 'resolveHarnesses');
  assert.equal(events[0].target, undefined);
  assert.equal(events[1].op, 'authorizeLaunch');
  assert.equal(events[1].target.role, 'approver');
  assert.ok(events.findIndex((e) => e.op === 'selectParticipantContext') > 1);
});
