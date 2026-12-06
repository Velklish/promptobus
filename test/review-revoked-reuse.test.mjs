import './home.mjs';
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

for (const phase of ['before plan', 'before publication', 'active binding'])
  test(`live reviewer reuse: ${phase}`, async (t) => {
    const root = realpathSync(makeSandbox('promptobus-test-review-revoked-reuse-')),
      repo = path.join(root, 'orders');
    writeHostConfig(root, { tools: ['opencode'] });
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    git('init', '-qb', 'main');
    writeFileSync(path.join(repo, 'a'), 'old');
    git('add', 'a');
    git('commit', '-qm', 'base');
    writeFileSync(path.join(repo, 'a'), 'new');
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
  const repo = path.join(root, 'orders');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-qb', 'main');
  writeFileSync(path.join(repo, 'a'), 'old');
  git('add', 'a');
  git('commit', '-qm', 'base');
  writeFileSync(path.join(repo, 'a'), 'new');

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

  // Stub live OpenCode inspection for ordinary live re-review while opencode is disabled in policy.
  const origOcInspect = opencodeDriver.inspect;
  const origClaudeSpawn = claudeDriver.spawn;
  let claudeSpawns = 0;
  let preSpawnDeliveryStatus = null;
  let ocState = 'alive';
  opencodeDriver.inspect = () => ({ state: ocState, busy: false, stall: null, id: 'oc-live-1' });
  claudeDriver.spawn = async (_plan, spawnCtx) => {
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
  };
  try {
    enabledHarnesses = [];
    const liveReuse = await review(strictHost, { target: repo, task: taskId, contextPurpose: 'technical' });
    assert.equal(liveReuse.reuse, true);
    assert.equal(authEvents.length, 0, 'ordinary live re-review must not require new admission');
    assert.equal(store.peekInbox(home, taskId, address).messages.length, 2);

    // After Stop, forbidden replacement (disabled claude or final-phase refusal) preserves original binding & queue.
    ocState = 'dead';
    const stoppedRecord = {
      ...store.participantOf(store.readTask(home, taskId), address),
      metadata: {
        ...store.participantOf(store.readTask(home, taskId), address).metadata,
        openCodeReviewStop: { launchId: 'launch-oc-1', sessionId: 'oc-live-1', refusedBeforeAdmission: false },
      },
    };
    store.upsertParticipant(home, taskId, stoppedRecord);

    await assert.rejects(
      review(strictHost, { target: repo, task: taskId, harness: 'claude', contextPurpose: 'technical' }),
      /not allowed|not enabled|harness-disabled/,
    );
    assert.equal(store.participantOf(store.readTask(home, taskId), address).harness, 'opencode');
    assert.equal(store.peekInbox(home, taskId, address).messages.length, 2);

    // Enable claude, refuse in phase 2 final -> original binding, queue, and history remain completely intact.
    enabledHarnesses = ['claude'];
    finalPolicy = { status: 'refused', code: 'policy-conflict', detail: 'phase2 replacement denied' };
    authEvents.length = 0;
    await assert.rejects(
      review(strictHost, {
        target: repo,
        task: taskId,
        harness: 'claude',
        contextPurpose: 'technical',
        tool: { ok: true, bin: process.execPath, version: '2.1.295' },
      }),
      /phase2 replacement denied/,
    );
    assert.equal(claudeSpawns, 0);
    assert.equal(store.participantOf(store.readTask(home, taskId), address).harness, 'opencode');
    assert.equal(store.participantOf(store.readTask(home, taskId), address).metadata.sessionId, 'oc-live-1');
    assert.equal(store.peekInbox(home, taskId, address).messages.length, 2);

    // Allow both phases -> admitted replacement binds to new attempt and keeps prior history & queue.
    finalPolicy = { status: 'allowed' };
    authEvents.length = 0;
    const replaced = await review(strictHost, {
      target: repo,
      task: taskId,
      harness: 'claude',
      contextPurpose: 'technical',
      tool: { ok: true, bin: process.execPath, version: '2.1.295' },
    });
    assert.equal(replaced.reuse, false);
    assert.equal(claudeSpawns, 1);
    assert.ok(authEvents.some((e) => e.phase === 'preflight' && e.target.mode === 'replace'));
    assert.ok(authEvents.some((e) => e.phase === 'final' && e.target.harness === 'claude'));
    const updated = store.participantOf(store.readTask(home, taskId), address);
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
    assert.equal(store.peekInbox(home, taskId, address).messages.length, 2);

    // Unsupported strictLaunchPolicy version on live reuse refuses cleanly via strictPolicyOf(host).
    const invalidPolicyHost = Object.assign(Object.create(strictHost), {
      strictLaunchPolicy: { version: 99 },
    });
    await assert.rejects(
      review(invalidPolicyHost, { target: repo, task: taskId, contextPurpose: 'technical' }),
      /Unsupported strictLaunchPolicy version/,
    );
    await assert.rejects(
      approverLift(invalidPolicyHost, { target: repo, task: taskId, contextPurpose: 'technical' }),
      /Unsupported strictLaunchPolicy version/,
    );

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
        brief: briefFile,
        replaceContext: true,
        contextPurpose: 'technical',
        sessions: null,
      }),
      /--replace-context requires a confirmed dead session/,
    );
    assert.equal(claudeSpawns, 1);
  } finally {
    opencodeDriver.inspect = origOcInspect;
    claudeDriver.spawn = origClaudeSpawn;
  }
});

test('saved participantContext preserves canonical catalog moves, rejects tampering/purpose/MCP/legacy, and permits --replace-context', async (t) => {
  const root = realpathSync(makeSandbox('promptobus-test-ctx-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'svc');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-qb', 'main');
  writeFileSync(path.join(repo, 'f.txt'), 'a');
  git('add', 'f.txt');
  git('commit', '-qm', 'init');
  writeFileSync(path.join(repo, 'f.txt'), 'b');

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

  // 1. Canonical catalog move preserves prior confirmed skill root when contents match.
  activeCatalogSkill = catV2;
  const preserved = prepareNativeContext(host, {
    root: repo,
    role: 'reviewer',
    taskId,
    options: { contextPurpose: 'technical' },
    participant: pWithCtx,
  });
  assert.equal(preserved.skills[0].root, catV1);

  // 2. Same-name skill substitution (changed bytes in new catalog) refuses.
  writeFileSync(path.join(catV2, 'SKILL.md'), 'Substituted malicious skill.\n');
  assert.throws(
    () =>
      prepareNativeContext(host, {
        root: repo,
        role: 'reviewer',
        taskId,
        options: { contextPurpose: 'technical' },
        participant: pWithCtx,
      }),
    /Same-named skill mod-review content or revision changed/,
  );
  writeFileSync(path.join(catV2, 'SKILL.md'), 'Review procedure v1.\n');

  // 3. Composition change (extra rule) refuses.
  const extraRule = path.join(root, 'extra.md');
  writeFileSync(extraRule, 'Extra\n');
  extraRules = [extraRule];
  assert.throws(
    () =>
      prepareNativeContext(host, {
        root: repo,
        role: 'reviewer',
        taskId,
        options: { contextPurpose: 'technical' },
        participant: pWithCtx,
      }),
    /composition changed/,
  );

  // 4. Explicit --replace-context accepts new composition & purpose while keeping caller free to retain history.
  const replacedCtx = prepareNativeContext(host, {
    root: repo,
    role: 'reviewer',
    taskId,
    options: { contextPurpose: 'user-facing', replaceContext: true },
    participant: pWithCtx,
  });
  assert.equal(replacedCtx.task.purpose, 'user-facing');
  assert.equal(replacedCtx.rules.length, 2);
  extraRules = [];

  // 5. Purpose mismatch without --replace-context refuses.
  assert.throws(
    () =>
      prepareNativeContext(host, {
        root: repo,
        role: 'reviewer',
        taskId,
        options: { contextPurpose: 'user-facing' },
        participant: pWithCtx,
      }),
    /Native participant context changed/,
  );

  // 6. Unprovable legacy participantContext (missing participantContextProof) refuses.
  assert.throws(
    () =>
      prepareNativeContext(host, {
        root: repo,
        role: 'reviewer',
        taskId,
        options: { contextPurpose: 'technical' },
        participant: { metadata: { participantContext: JSON.parse(JSON.stringify(ctx)) } },
      }),
    /lacks provenance and integrity proof/,
  );

  // 7. Recorded MCP permissions diff (mode, servers, denyTools) and broken git checkout linkage refuse unless boolean replaceContext=true.
  const baseSnap = mcpPermissionsSnapshot({
    permissionMode: 'acceptEdits',
    declaredServers: ['promptobus', 'docs-mcp'],
    denyTools: ['Edit', { server: 'github', tool: 'push' }],
  });
  const identicalOrderDiffSnap = mcpPermissionsSnapshot({
    permissionMode: 'acceptEdits',
    declaredServers: ['docs-mcp', 'promptobus'],
    denyTools: [{ server: 'github', tool: 'push' }, 'Edit'],
  });
  const recordedMcp = { metadata: { mcpPermissions: baseSnap } };
  verifyRecordedMcpPermissions(recordedMcp, identicalOrderDiffSnap);
  for (const [label, mutated] of [
    [
      'permissionMode',
      mcpPermissionsSnapshot({
        permissionMode: 'full-access',
        declaredServers: ['promptobus', 'docs-mcp'],
        denyTools: ['Edit', { server: 'github', tool: 'push' }],
      }),
    ],
    [
      'servers',
      mcpPermissionsSnapshot({
        permissionMode: 'acceptEdits',
        declaredServers: ['promptobus'],
        denyTools: ['Edit', { server: 'github', tool: 'push' }],
      }),
    ],
    [
      'denyTools',
      mcpPermissionsSnapshot({
        permissionMode: 'acceptEdits',
        declaredServers: ['promptobus', 'docs-mcp'],
        denyTools: ['Edit'],
      }),
    ],
  ]) {
    assert.throws(() => verifyRecordedMcpPermissions(recordedMcp, mutated, false), /MCP permissions changed/, label);
    verifyRecordedMcpPermissions(recordedMcp, mutated, true);
  }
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
