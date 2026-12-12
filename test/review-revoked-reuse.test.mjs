import './home.mjs';
import './routing-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { stopWorkspaceService } from '../lib/service-client.js';
import { hostOf } from '../lib/host.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { claudeDriver } from '../lib/driver-claude.js';
import {
  contextDeliveryStatus,
  mcpPermissionsSnapshot,
  nativeContextMetadata,
  prepareNativeContext,
  verifyGitCheckoutLinkage,
  verifyRecordedMcpPermissions,
} from '../lib/native-participant-context.js';
import { STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
import { approverLift } from '../lib/approver.js';
import { planReview, review } from '../lib/review.js';
import { spawn } from '../lib/spawn.js';
import * as store from '../lib/store.js';

function dirtyCheckout(root, name) {
  const repo = path.join(root, name);
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-qb', 'main');
  writeFileSync(path.join(repo, 'a'), 'old');
  git('add', 'a');
  git('commit', '-qm', 'base');
  writeFileSync(path.join(repo, 'a'), 'new');
  return repo;
}

test('review planning uses the recorded driver receipt only when the session is not alive', (t) => {
  const root = realpathSync(makeSandbox('promptobus-test-review-revoked-reuse-'));
  writeHostConfig(root, { tools: ['claude'] });
  const repo = dirtyCheckout(root, 'orders');
  const host = hostOf(root);
  const home = host.promptobusHome();
  const task = store.createTask(home, { id: 't20261024-180000', title: 'Review receipt' }).id;
  const receipt = { launchId: 'generation', sessionId: 'native' };
  const address = 'reviewer:orders';
  const reviewer = store.participantRecord(address, {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'review-orders',
    sessionId: receipt.sessionId,
    reviewLaunchId: receipt.launchId,
    receipt,
  });
  store.upsertParticipant(home, task, reviewer);
  const plan = () => planReview(host, { target: repo, task, base: 'HEAD', harness: 'claude' });
  assert.equal(plan().sessionState, 'unknown');
  claudeDriver.reviewStop = (p) => p.metadata.receipt;
  t.after(() => delete claudeDriver.reviewStop);
  const stopped = plan();
  assert.equal(stopped.sessionState, 'dead');
  assert.equal(stopped.reuse, false);
  store.upsertParticipant(home, task, {
    ...reviewer,
    metadata: { ...reviewer.metadata, receipt: { ...receipt, sessionId: 'other' } },
  });
  assert.equal(plan().sessionState, 'unknown');
});

for (const phase of ['before plan', 'before publication', 'active binding', 'live despite receipt'])
  test(`live reviewer reuse: ${phase}`, async (t) => {
    const root = realpathSync(makeSandbox('promptobus-test-review-revoked-reuse-'));
    writeHostConfig(root, { tools: phase === 'live despite receipt' ? ['claude'] : ['opencode'] });
    const repo = dirtyCheckout(root, 'orders');
    const host = hostOf(root),
      home = host.promptobusHome(),
      address = 'reviewer:orders';
    const task = store.createTask(home, { id: 't20261024-170000', title: 'Re-review binding' }).id;
    const participant = () => store.participantOf(store.readTask(home, task), address);
    store.upsertParticipant(
      home,
      task,
      store.participantRecord(address, {
        harness: 'opencode',
        mode: 'managed',
        sessionRef: 'review-orders',
        sessionId: 'ses_active',
        reviewLaunchId: 'this-launch',
        revokedReviewLaunchId: 'older-launch',
        ...(phase === 'live despite receipt'
          ? { openCodeReviewStop: { launchId: 'this-launch', sessionId: 'ses_active' } }
          : {}),
      }),
    );
    store.sendMessage(home, task, { from: 'orchestrator', to: address, type: 'task', body: 'original assignment' });
    t.mock.method(opencodeDriver, 'inspect', () => ({ state: 'alive', busy: false }));
    t.mock.method(opencodeDriver, 'spawn', () => assert.fail('unexpected lift'));
    t.mock.method(opencodeDriver, 'stop', () => assert.fail('unexpected Stop'));
    const revoke = () => {
      const p = participant();
      store.upsertParticipant(home, task, {
        ...p,
        metadata: { ...p.metadata, sessionId: null, revokedReviewLaunchId: p.metadata.reviewLaunchId },
      });
    };
    const evidence = () => ({
      assignment: participant().metadata.assignmentAfterId,
      messages: store.strictTaskFacts(home, task).messages,
      inbox: store.countInbox(home, task, address),
      files: readdirSync(store.filesDir(home, task)),
    });
    const before = evidence(),
      opts = { target: repo, task, base: 'HEAD', harness: 'opencode' };
    const refusal = /no active sender binding.*stop reviewer:orders --task .*replacement/i;
    if (phase === 'before plan') {
      revoke();
      assert.throws(() => planReview(host, opts), refusal);
    } else if (phase === 'before publication') {
      const prepare = opencodeDriver.prepare;
      t.mock.method(opencodeDriver, 'prepare', function (...args) {
        const result = prepare.apply(this, args);
        revoke();
        return result;
      });
      await assert.rejects(review(host, opts), refusal);
    } else {
      const result = await review(host, opts);
      assert.equal(result.reuse, true);
      const after = evidence();
      assert.notEqual(after.assignment, before.assignment);
      assert.equal(after.messages.length, before.messages.length + 1);
      assert.equal(after.inbox, before.inbox + 1);
      return;
    }
    assert.deepEqual(evidence(), before);
  });

test('live re-review delivers without new admission after harness disable; allowed vs forbidden harness replacement preserves binding & grants cleanly', async (t) => {
  const root = realpathSync(makeSandbox('promptobus-test-review-revoked-reuse-'));
  const svcHome = makeServiceTestDirectory('pb-service-stores-');
  let hostForStop = null;
  t.after(async () => {
    if (hostForStop) await stopWorkspaceService(hostForStop).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(svcHome, { recursive: true, force: true });
  });
  const repo = dirtyCheckout(root, 'orders');
  const ruleFile = path.join(root, 'AGENTS.md');
  writeFileSync(ruleFile, 'Workspace rules.\n');
  let enabledHarnesses = ['opencode'];
  let finalPolicy = { status: 'allowed' };
  const authEvents = [];
  const hostBase = hostOf(root);
  const strictHost = Object.assign(Object.create(hostBase), {
    extraEnv: () => ({ PROMPTOBUS_SERVICE_HOME: svcHome }),
    collectRules: () => [ruleFile],
    selectParticipantContext: () => ({
      rules: [{ path: ruleFile, reason: 'Workspace rule' }],
      skills: [],
      resources: [],
    }),
    strictLaunchPolicy: {
      version: STRICT_LAUNCH_POLICY_VERSION,
      resolveHarnesses: async () => ({
        status: 'ready',
        harnesses: enabledHarnesses,
        source: 'declared',
        sourcePath: path.join(root, 'promptobus.json'),
        revision: 'rev-rev-1',
      }),
      authorizeLaunch: async (input) => {
        authEvents.push(input);
        if (input.phase === 'final') return finalPolicy;
        return { status: 'allowed' };
      },
      prepareLaunch: async ({ attempt }) => ({
        status: 'prepared',
        checkout: repo,
        attemptId: attempt.attemptId,
        selectionRevision: attempt.selectionRevision,
        contextRevision: 'ctx-1',
        receiptId: 'rcpt-1',
        managedPaths: [],
      }),
    },
  });
  hostForStop = strictHost;
  const home = strictHost.promptobusHome();
  const address = 'reviewer:orders';
  const taskId = 't20261206-170001';
  store.createTask(home, { id: taskId, title: 'Rebind & live reuse' });
  const ctx = prepareNativeContext(strictHost, {
    root: repo,
    role: 'reviewer',
    taskId,
    options: { contextPurpose: 'technical' },
  });
  const initialRecord = store.participantRecord(address, {
    ...nativeContextMetadata(ctx, { launchId: 'launch-oc-1', root: repo, role: 'reviewer' }),
    harness: 'opencode',
    repo: 'orders',
    repoAbs: repo,
    name: 'Review: orders',
    sessionRef: 'Review: orders',
    sessionId: 'oc-live-1',
    reviewLaunchId: 'launch-oc-1',
    model: opencodeDriver.options.defaultModel,
  });
  store.upsertParticipant(home, taskId, initialRecord);
  store.sendMessage(home, taskId, { from: 'orchestrator', to: address, type: 'task', body: 'queued item' });

  const participant = () => store.participantOf(store.readTask(home, taskId), address);
  const inbox = () => store.peekInbox(home, taskId, address).messages;
  const request = { target: repo, task: taskId, contextPurpose: 'technical' };
  const replacement = { ...request, harness: 'claude' };
  const tool = { ok: true, bin: process.execPath, version: '2.1.295' };
  let claudeSpawns = 0;
  let preSpawnDeliveryStatus = null;
  let ocState = 'alive';
  t.mock.method(opencodeDriver, 'inspect', () => ({ state: ocState, busy: false, stall: null, id: 'oc-live-1' }));
  t.mock.method(claudeDriver, 'spawn', async (_plan, spawnCtx) => {
    claudeSpawns += 1;
    preSpawnDeliveryStatus = store.participantOf(store.readTask(home, taskId), address)?.metadata?.contextDelivery
      ?.status;
    await spawnCtx?.persist?.('claude-new-1', 'alive', 'claude-new-1');
    return {
      output: 'ok',
      session: 'claude-new-1',
      sessionId: 'claude-new-1',
      seen: { state: 'alive', id: 'claude-new-1' },
    };
  });

  enabledHarnesses = [];
  const liveReuse = await review(strictHost, request);
  assert.equal(liveReuse.reuse, true);
  assert.equal(authEvents.length, 0, 'live re-review must not require new admission');
  const queued = inbox();
  assert.equal(queued.length, 2);

  ocState = 'dead';
  const live = participant();
  const openCodeReviewStop = { launchId: 'launch-oc-1', sessionId: 'oc-live-1', refusedBeforeAdmission: false };
  store.upsertParticipant(home, taskId, { ...live, metadata: { ...live.metadata, openCodeReviewStop } });
  const stopped = participant();
  for (const [phase, options, reason] of [
    ['disabled', replacement, /not allowed|not enabled|harness-disabled/],
    ['final', { ...replacement, tool }, /phase2 replacement denied/],
  ]) {
    if (phase === 'final') {
      enabledHarnesses = ['claude'];
      finalPolicy = { status: 'refused', code: 'policy-conflict', detail: 'phase2 replacement denied' };
    }
    authEvents.length = 0;
    await assert.rejects(review(strictHost, options), reason);
    assert.equal(claudeSpawns, 0, phase);
    assert.equal(participant().harness, 'opencode', phase);
    assert.equal(participant().metadata.sessionId, 'oc-live-1', phase);
    assert.equal(participant().metadata.reviewLaunchId, stopped.metadata.reviewLaunchId, phase);
    assert.deepEqual(inbox(), queued, phase);
  }

  finalPolicy = { status: 'allowed' };
  authEvents.length = 0;
  const replaced = await review(strictHost, { ...replacement, tool });
  assert.equal(replaced.reuse, false);
  assert.equal(claudeSpawns, 1);
  assert.ok(authEvents.some((e) => e.phase === 'preflight' && e.target.mode === 'replace'));
  assert.ok(authEvents.some((e) => e.phase === 'final' && e.target.harness === 'claude'));
  const updated = participant();
  assert.ok(updated.metadata.reviewLaunchId);
  assert.notEqual(updated.metadata.reviewLaunchId, stopped.metadata.reviewLaunchId);
  assert.equal(updated.harness, 'claude');
  assert.equal(updated.metadata.harnessHistory[0].harness, 'opencode');
  assert.equal(preSpawnDeliveryStatus, 'unknown');
  assert.equal(updated.metadata.contextDelivery?.status, 'delivered');
  assert.equal(updated.metadata.contextDelivery?.launchId, updated.metadata.reviewLaunchId);
  assert.equal(updated.metadata.contextDelivery?.sessionId, 'claude-new-1');
  assert.equal(contextDeliveryStatus(updated), 'delivered');
  assert.equal(contextDeliveryStatus(updated, { compactionEpoch: 1 }), 'unknown');
  assert.equal(
    contextDeliveryStatus({ ...updated, metadata: { ...updated.metadata, reviewLaunchId: 'relaunch-2' } }),
    'unknown',
  );
  assert.equal(inbox().length, 2);

  // Unsupported strictLaunchPolicy version on live reuse refuses cleanly via strictPolicyOf(host).
  const invalidPolicyHost = Object.assign(Object.create(strictHost), {
    strictLaunchPolicy: { version: 99 },
  });
  for (const lift of [review, approverLift]) {
    await assert.rejects(lift(invalidPolicyHost, request), /Unsupported strictLaunchPolicy version/);
  }

  // spawn --replace-context refuses when previous participant runtime is unknown (must be confirmed dead).
  const unkTaskId = 't20261206-170099';
  store.createTask(home, { id: unkTaskId, title: 'Unknown replace test' });
  const unkAddr = 'worker:orders';
  store.upsertParticipant(
    home,
    unkTaskId,
    store.participantRecord(unkAddr, {
      ...nativeContextMetadata(ctx, { launchId: 'w-l1', root: repo, role: 'worker' }),
      harness: 'claude',
      repo: 'orders',
      repoAbs: repo,
      worktree: repo,
      branch: 'main',
      name: 'worker-orders-unk',
      sessionRef: 'worker-orders-unk',
    }),
  );
  const briefFile = path.join(root, 'worker-brief.md');
  writeFileSync(briefFile, 'Worker brief\n');
  await assert.rejects(
    spawn(strictHost, {
      repo,
      task: unkTaskId,
      harness: 'claude',
      brief: briefFile,
      replaceContext: true,
      contextPurpose: 'technical',
      sessions: null,
    }),
    /--replace-context requires a confirmed dead session/,
  );
  assert.equal(claudeSpawns, 1);
});

test('saved participantContext preserves canonical catalog moves, rejects tampering/purpose/legacy, and permits --replace-context', async (t) => {
  const root = realpathSync(makeSandbox('promptobus-test-ctx-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = dirtyCheckout(root, 'svc');
  const ruleFile = path.join(root, 'AGENTS.md');
  writeFileSync(ruleFile, 'Base rules.\n');
  const catV1 = path.join(root, 'catalog-v1', 'mod-review');
  const catV2 = path.join(root, 'catalog-v2', 'mod-review');
  mkdirSync(catV1, { recursive: true });
  mkdirSync(catV2, { recursive: true });
  writeFileSync(path.join(catV1, 'SKILL.md'), 'Review procedure v1.\n');
  writeFileSync(path.join(catV2, 'SKILL.md'), 'Review procedure v1.\n');

  let activeCatalogSkill = catV1;
  let extraRules = [];
  const host = Object.assign(Object.create(hostOf(root)), {
    collectRules: () => [ruleFile, ...extraRules],
    resolveRepoModule: () => ({ name: 'mod-a', meta: { review: { skill: 'mod-review' } } }),
    reviewSkillDir: () => activeCatalogSkill,
    selectParticipantContext: () => ({
      rules: [{ path: ruleFile, reason: 'Workspace rule' }, ...extraRules.map((p) => ({ path: p, reason: 'Extra' }))],
      skills: [],
      resources: [],
    }),
  });
  const taskId = 't20261206-180001';
  const ctx = prepareNativeContext(host, {
    root: repo,
    role: 'reviewer',
    taskId,
    options: { contextPurpose: 'technical' },
  });
  const pWithCtx = store.participantRecord('reviewer:svc', {
    ...nativeContextMetadata(ctx, { root: repo, role: 'reviewer', launchId: 'l1' }),
    harness: 'claude',
    repo: 'svc',
    repoAbs: repo,
  });

  const resume = (options = {}, participant = pWithCtx) =>
    prepareNativeContext(host, {
      root: repo,
      role: 'reviewer',
      taskId,
      options: { contextPurpose: 'technical', ...options },
      participant,
    });
  activeCatalogSkill = catV2;
  assert.equal(resume().skills[0].root, catV1);
  writeFileSync(path.join(catV2, 'SKILL.md'), 'Substituted malicious skill.\n');
  assert.throws(() => resume(), /Same-named skill mod-review content or revision changed/);
  writeFileSync(path.join(catV2, 'SKILL.md'), 'Review procedure v1.\n');

  const extraRule = path.join(root, 'extra.md');
  writeFileSync(extraRule, 'Extra\n');
  extraRules = [extraRule];
  assert.throws(() => resume(), /composition changed/);
  const replacement = resume({ contextPurpose: 'user-facing', replaceContext: true });
  assert.equal(replacement.task.purpose, 'user-facing');
  assert.equal(replacement.rules.length, 2);
  extraRules = [];
  assert.throws(() => resume({ contextPurpose: 'user-facing' }), /Native participant context changed/);
  const legacy = { metadata: { participantContext: JSON.parse(JSON.stringify(ctx)) } };
  assert.throws(() => resume({}, legacy), /lacks provenance and integrity proof/);

  const brokenCheckout = path.join(root, 'detached-svc');
  mkdirSync(brokenCheckout);
  assert.throws(
    () => verifyGitCheckoutLinkage({ repoDir: brokenCheckout, cloneRoot: repo }),
    /Git checkout linkage verification failed/,
  );
  execFileSync('git', ['-C', brokenCheckout, 'init', '-qb', 'main']);
  assert.throws(
    () => verifyGitCheckoutLinkage({ repoDir: brokenCheckout, cloneRoot: repo }),
    /git registration does not match/,
  );
});

const permissions = {
  permissionMode: 'acceptEdits',
  declaredServers: ['promptobus', 'docs-mcp'],
  denyTools: ['Edit', { server: 'github', tool: 'push' }],
};
const recorded = { metadata: { mcpPermissions: mcpPermissionsSnapshot(permissions) } };

test('MCP permissions ignore server and tool ordering', () => {
  verifyRecordedMcpPermissions(
    recorded,
    mcpPermissionsSnapshot({
      ...permissions,
      declaredServers: permissions.declaredServers.toReversed(),
      denyTools: permissions.denyTools.toReversed(),
    }),
  );
});

for (const change of [
  { permissionMode: 'full-access' },
  { declaredServers: ['promptobus'] },
  { denyTools: ['Edit'] },
]) {
  test(`MCP ${Object.keys(change)[0]} change requires explicit replacement`, () => {
    const changed = mcpPermissionsSnapshot({ ...permissions, ...change });
    assert.throws(() => verifyRecordedMcpPermissions(recorded, changed, false), /MCP permissions changed/);
    verifyRecordedMcpPermissions(recorded, changed, true);
  });
}
