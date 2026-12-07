import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { newTaskIdentity, openEngine, STRICT_LAUNCH_POLICY_VERSION } from 'promptobus';
import { createStandaloneHost } from 'promptobus/host';
import { createBbHostIntegration } from 'promptobus/bb-host';
import { openBbReviewer } from 'promptobus/bb-reviewer';
import plugin from '../.test-build/server.js';
import { engineOperation, evaluateStrictHostLaunch } from '../.test-build/engine-host.js';
import { createHostEntry, createHostReviewerBridge } from '../.test-build/host-integration.js';
import { bindingStore } from '../.test-build/bindings.js';
import { launchFixture, evidenceFixture } from './evidence-fixture.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

function makeStrictHost(root, state) {
  const base = createStandaloneHost({ cwd: root, version: '0.38.1-strict-fixture' });
  const calls = {
    resolveHarnesses: [],
    preflight: [],
    prepareLaunch: [],
    final: [],
  };
  const policy = {
    version: STRICT_LAUNCH_POLICY_VERSION,
    async resolveHarnesses(input) {
      calls.resolveHarnesses.push(structuredClone(input));
      if (state.selectionRefusal) return state.selectionRefusal;
      return {
        status: 'ready',
        harnesses: [...state.harnesses],
        source: 'declared',
        sourcePath: path.join(root, 'workspace.json'),
        revision: state.revision ?? 'rev-1',
      };
    },
    async authorizeLaunch(input) {
      if (input.phase === 'preflight') {
        calls.preflight.push(structuredClone(input));
        return state.preflightRefusal ?? { status: 'allowed' };
      }
      calls.final.push(structuredClone(input));
      return state.finalRefusal ?? { status: 'allowed' };
    },
    async prepareLaunch(input) {
      calls.prepareLaunch.push(structuredClone(input));
      if (state.prepareRefusal) return state.prepareRefusal;
      return {
        status: 'prepared',
        checkout: state.preparedCheckout ?? input.target.cwd,
        attemptId: input.attempt.attemptId,
        selectionRevision: input.attempt.selectionRevision,
        contextRevision: 'ctx-rev-1',
        receiptId: `rcpt-${calls.prepareLaunch.length}`,
        managedPaths: [],
      };
    },
  };
  const host = Object.assign(Object.create(base), {
    id: 'strict-fixture-host',
    version: '0.38.1-strict-fixture',
    strictLaunchPolicy: policy,
  });
  return { host, calls };
}

async function createSdkFixture(t, { strict = true, initialHarnesses = ['codex'], requireStrictPolicy = false } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pb-bb-strict-host-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const policyState = { harnesses: [...initialHarnesses], revision: 'rev-1' };
  const strictSetup = strict ? makeStrictHost(root, policyState) : null;
  const hostEntry = strict
    ? createHostEntry(createBbHostIntegration({ resolveHost: () => strictSetup.host }), () => strictSetup.host, {
        resolveStrictHost: () => strictSetup.host,
        requireStrictPolicy,
      })
    : createHostEntry();

  const threads = new Map();
  const history = new Map();
  const queues = new Map();
  const interactions = new Map();
  const metadata = new Map();
  const spawns = [];
  const sends = [];
  const rootLaunches = [];
  const admissionCalls = [];
  let nextThread = 0;

  const appendEvent = (threadId, type, data = {}) => {
    const rows = history.get(threadId) ?? [];
    const seq = (rows.at(-1)?.seq ?? 0) + 1;
    if (type === 'client/turn/requested' || type === 'client/turn/rejected') {
      data = { requestId: `req-${threadId}-${seq}`, ...data };
    }
    const row = {
      id: `evt-${threadId}-${seq}`,
      threadId,
      seq,
      createdAt: Date.now(),
      scope: { kind: 'thread' },
      type,
      data,
    };
    rows.push(row);
    history.set(threadId, rows);
    return row;
  };

  const environment = {
    id: 'env-1',
    projectId: 'proj-1',
    path: root,
    hostId: 'local',
    managed: false,
    status: 'ready',
    lifecycle: { phase: 'active' },
    name: null,
    environmentProviderInstanceKey: null,
  };
  const headSha = 'a'.repeat(40);
  const workspace = {
    outcome: 'available',
    workspace: {
      checkout: { kind: 'branch', headSha },
      branch: { currentBranch: 'main' },
      mergeBase: { files: [], behindCount: 0, baseRef: headSha },
      workingTree: { files: [] },
    },
  };

  let fake;
  fake = createFakePluginHost({
    pluginId: 'promptobus',
    agentSkillIds: [
      'promptobus-worker',
      'promptobus-reviewer',
      'promptobus-approver',
      'promptobus-teamlead',
      'promptobus-reporter',
      'promptobus-orchestrator',
    ],
    sdk: {
      system: {
        config: async () => ({ primaryHostId: 'local' }),
        providerStates: async () => ({ providers: [{ providerId: 'codex', status: 'ready' }] }),
        usageLimits: async () => ({
          codex: { status: 'ok', windows: [{ label: '5h', usedPercent: 10, resetsAt: null }] },
        }),
      },
      providers: {
        list: async () =>
          ['codex', 'promptobus-codex-reviewer', 'acp-cursor', 'acp-opencode'].map((id) => ({
            id,
            available: true,
            family: id.startsWith('acp-') ? 'acp' : 'codex',
            capabilities: { modelCatalogScope: 'host', permissionModes: ['accept-edits'] },
            maintenance: { health: id === 'codex', usage: id === 'codex' },
          })),
        models: async () => ({
          modelLoadError: null,
          models: [
            {
              id: 'test-model',
              model: 'test-model',
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            },
          ],
        }),
      },
      environments: {
        get: async ({ environmentId }) => {
          assert.equal(environmentId, environment.id);
          return environment;
        },
        update: async () => environment,
      },
      plugins: {
        callRpc: async ({ pluginId, method }) => {
          assert.equal(pluginId, 'bb--git');
          if (method === 'workspaceStatus') return workspace;
          return { outcome: 'available', truncated: false, mergeBaseRef: headSha, files: [] };
        },
      },
      hosts: {
        get: async () => ({ id: 'local', status: 'connected', lifecycle: { phase: 'active' } }),
      },
      threads: {
        events: {
          list: async ({ threadId, afterSeq = '0', order = 'asc', limit = '100', types }) => {
            const rows = (history.get(threadId) ?? []).filter(
              (row) => row.seq > Number(afterSeq) && (!types || types.includes(row.type)),
            );
            return (order === 'desc' ? [...rows].reverse() : rows).slice(0, Number(limit));
          },
        },
        interactions: { list: async ({ threadId }) => interactions.get(threadId) ?? [] },
        queuedMessages: {
          list: async ({ threadId }) => queues.get(threadId) ?? [],
          delete: async ({ threadId, queuedMessageId }) => {
            queues.set(
              threadId,
              (queues.get(threadId) ?? []).filter((entry) => entry.id !== queuedMessageId),
            );
            return { ok: true };
          },
        },
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error(`Thread not found: ${threadId}`);
          return thread;
        },
        update: async ({ threadId, title, parentNotifications }) => {
          const thread = threads.get(threadId);
          if (title !== undefined) thread.title = title;
          if (parentNotifications !== undefined) thread.parentNotifications = parentNotifications;
          return thread;
        },
        defaultExecutionOptions: async () => null,
        spawn: async (args) => {
          spawns.push(structuredClone(args));
          const thread = makeThreadResponse({
            id: `thr_${++nextThread}`,
            projectId: args.projectId,
            environmentId: args.environment.type === 'reuse' ? args.environment.environmentId : environment.id,
            providerId: args.providerId,
            parentThreadId: args.parentThreadId ?? null,
            lifecycleOwnerThreadId: args.lifecycleOwnerThreadId ?? null,
            parentNotifications: args.parentNotifications ?? 'auto',
            title: args.title,
          });
          threads.set(thread.id, thread);
          metadata.set(thread.id, args.pluginMetadata ?? {});
          return thread;
        },
        getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
        stop: async ({ threadId }) => {
          const thread = threads.get(threadId);
          thread.status = 'idle';
          thread.runtime = { displayStatus: 'idle', state: 'released', live: false };
          return { ok: true };
        },
        send: async ({ threadId, input, mode }) => {
          sends.push({ threadId, mode, text: input[0]?.text ?? '' });
          const hook = fake.harness.inspection.registrations.hooks['message.dispatch'];
          const decision = await hook(
            makeMessageDispatchHookContext({
              thread: threads.get(threadId),
              originPluginId: null,
              input: { blocks: input, text: input[0].text },
            }),
          );
          assert.equal(decision.action, 'proceed', `Unexpected dispatch decision: ${JSON.stringify(decision)}`);
          appendEvent(threadId, 'client/turn/requested', { input });
          const thread = threads.get(threadId);
          thread.status = 'active';
          thread.runtime = { displayStatus: 'active', live: true };
          return { ok: true, delivery: 'sent' };
        },
        list: async () => [...threads.values()].filter((row) => row.archivedAt === null && row.deletedAt === null),
      },
    },
    experimental_callHostRpc: async ({ method, input, signal }) => {
      const ctx = { signal: signal ?? new AbortController().signal };
      if (method === 'rootLaunch') {
        rootLaunches.push(structuredClone(input));
        return { root: input.root, home: path.join(input.root, '.promptobus') };
      }
      if (method === 'launchAdmission') {
        const result = await hostEntry.handlers.launchAdmission(input, ctx);
        admissionCalls.push({ input: structuredClone(input), result: structuredClone(result) });
        return result;
      }
      if (method !== 'engine') {
        return hostEntry.handlers[method](input, ctx);
      }
      return engineOperation(input);
    },
  });
  t.after(() => fake.harness.lifecycle.dispose());
  plugin(fake.bb);

  const task = newTaskIdentity('strict-bb').id;
  const reference = {
    directory: path.join(root, 'current-control'),
    owner: {
      task,
      participant: 'orchestrator',
      projectId: environment.projectId,
      environmentId: environment.id,
      hostId: environment.hostId,
      root,
    },
    readRoots: [root],
  };
  let revision = 0;
  const activeGrants = {};
  const publishControl = async (launch) => {
    const file = path.join(reference.directory, 'current.json');
    const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    if (previous && JSON.stringify(previous.grants[launch.grant.actor]) === JSON.stringify(launch.grant)) {
      launch.control = { mode: 'current', reference };
      return;
    }
    activeGrants[launch.grant.actor] = structuredClone(launch.grant);
    const publication = {
      reference,
      ownerConfirmed: true,
      STOP: false,
      noNewStages: false,
      grants: activeGrants,
    };
    const args =
      revision === 0
        ? ['control', 'publish', '--task', task, '--initialize', '--input', JSON.stringify(publication)]
        : [
            'control',
            'publish',
            '--task',
            task,
            '--expected-revision',
            String(revision),
            '--input',
            JSON.stringify(publication),
          ];
    const res = await fake.harness.behavior.runCli(args);
    assert.equal(res.exitCode, 0, res.stderr);
    revision = JSON.parse(res.stdout).revision;
    launch.control = { mode: 'current', reference };
  };

  const makeLaunch = async (participant, role) => {
    const launch = launchFixture(task, participant, role, root, 'main', headSha);
    await publishControl(launch);
    return launch;
  };

  const createTask = async () => {
    const launch = await makeLaunch('orchestrator', 'orchestrator');
    return fake.harness.behavior.runCli([
      'task',
      'create',
      '--task',
      task,
      '--title',
      'Strict Host fixture task',
      '--project',
      environment.projectId,
      '--environment',
      environment.id,
      '--model',
      'test-model',
      '--assignment',
      'Coordinate strict BB task.',
      '--launch-context',
      JSON.stringify(launch),
    ]);
  };

  const addWorker = async (participant = 'worker-1', extraArgs = []) => {
    const launch = await makeLaunch(participant, 'worker');
    return fake.harness.behavior.runCli([
      'participant',
      'add',
      '--task',
      task,
      '--participant',
      participant,
      '--role',
      'worker',
      '--model',
      'test-model',
      '--assignment',
      'Run strict worker task.',
      '--launch-context',
      JSON.stringify(launch),
      ...extraArgs,
    ]);
  };

  const addReviewer = async (participant = 'reviewer-1') => {
    const ev = await evidenceFixture(root, task, headSha, headSha);
    const launch = launchFixture(task, participant, 'reviewer', root, 'main', headSha);
    launch.review = {
      producer: 'orchestrator',
      producerBinding: 'participant',
      sourceEnvironmentId: environment.id,
      base: headSha,
      requiredGates: [['fiction', 'gate']],
      requirePassingGates: true,
    };
    await publishControl(launch);
    return fake.harness.behavior.runCli([
      'participant',
      'add',
      '--task',
      task,
      '--participant',
      participant,
      '--role',
      'reviewer',
      '--model',
      'test-model',
      '--assignment',
      'Review strict BB task.',
      '--launch-context',
      JSON.stringify(launch),
      '--evidence-manifest',
      JSON.stringify(ev.manifest),
    ]);
  };

  const sendCanonicalMail = async (to, body) => {
    const engine = openEngine({ root, recover: false, policy: () => ({ allow: true }) });
    return engine.send(task, { from: 'orchestrator', to: [to], type: 'task', body });
  };

  const unreadMail = (participant) =>
    openEngine({ root, recover: false, policy: () => ({ allow: true }) }).glance(task, participant);

  return {
    root,
    task,
    fake,
    hostEntry,
    policyState,
    strictSetup,
    threads,
    history,
    spawns,
    sends,
    rootLaunches,
    admissionCalls,
    appendEvent,
    createTask,
    addWorker,
    addReviewer,
    sendCanonicalMail,
    unreadMail,
    store: bindingStore(fake.bb),
    runCli: (args) => fake.harness.behavior.runCli(args),
  };
}

test('strict Host gates task create and participant add before any spawn or grant and binds exact identity', async (t) => {
  const s = await createSdkFixture(t, { strict: true, initialHarnesses: [] });

  const refusedCreate = await s.createTask();
  assert.equal(refusedCreate.exitCode, 1);
  assert.match(refusedCreate.stderr, /Launch refused \(harness-disabled\)/);
  assert.equal(s.spawns.length, 0, 'Refused task create must start 0 threads');
  assert.equal(s.rootLaunches.length, 0, 'Refused task create must issue 0 root grants');
  assert.equal(s.store.list().length, 0, 'Refused task create must not leave orphan bindings');
  assert.equal(s.admissionCalls.at(-1).result.binding.projectId, 'proj-1');
  assert.equal(s.admissionCalls.at(-1).result.binding.environmentId, 'env-1');
  assert.equal(s.admissionCalls.at(-1).result.binding.providerId, 'codex');
  assert.equal(s.admissionCalls.at(-1).result.binding.threadId, null);

  s.policyState.harnesses = ['codex'];
  const created = await s.createTask();
  assert.equal(created.exitCode, 0, created.stderr);
  assert.equal(s.spawns.length, 1);
  assert.equal(s.rootLaunches.filter((call) => call.operation === 'begin').length, 1);
  assert.equal(s.strictSetup.calls.prepareLaunch.length, 1);
  assert.equal(s.strictSetup.calls.final.length, 1);

  s.policyState.finalRefusal = {
    status: 'refused',
    code: 'trust-required',
    detail: 'Workspace trust missing for worker launch',
  };
  const refusedAdd = await s.addWorker('worker-blocked');
  assert.equal(refusedAdd.exitCode, 1);
  assert.match(refusedAdd.stderr, /Launch refused \(trust-required\)/);
  assert.equal(s.spawns.length, 1, 'Final refusal must block threads.spawn');
  assert.equal(
    s.rootLaunches.filter((call) => call.operation === 'begin').length,
    1,
    'Final refusal must issue 0 new root grants',
  );
  delete s.policyState.finalRefusal;

  s.policyState.harnesses = [];
  const refusedReviewer = await s.addReviewer('reviewer-blocked');
  assert.equal(refusedReviewer.exitCode, 1);
  assert.match(refusedReviewer.stderr, /Launch refused \(harness-disabled\)/);
  assert.equal(s.spawns.length, 1);

  s.policyState.harnesses = ['codex'];
  const addedReviewer = await s.addReviewer('reviewer-1');
  assert.equal(addedReviewer.exitCode, 0, addedReviewer.stderr);
  assert.equal(s.spawns.length, 2);
  const reviewerAdmission = s.admissionCalls.findLast(
    (entry) => entry.input.participant === 'reviewer-1' && entry.input.phase === 'final',
  );
  assert.equal(reviewerAdmission.result.status, 'allowed');
  assert.equal(reviewerAdmission.result.binding.providerId, 'promptobus-codex-reviewer');
  assert.equal(reviewerAdmission.result.binding.harness, 'codex');
});

test('strict Host distinguishes idle proven live, idle external release, and unknown liveness with disabled harness', async (t) => {
  const s = await createSdkFixture(t, { strict: true, initialHarnesses: ['codex'] });
  assert.equal((await s.createTask()).exitCode, 0);
  const added = await s.addWorker('worker-1');
  assert.equal(added.exitCode, 0, added.stderr);
  const workerThreadId = JSON.parse(added.stdout).threadId;
  const workerThread = s.threads.get(workerThreadId);
  const baselineRootLaunches = s.rootLaunches.length;

  // Disable harness after worker is running.
  s.policyState.harnesses = [];
  const resolveBefore = s.strictSetup.calls.resolveHarnesses.length;
  const finalBefore = s.strictSetup.calls.final.length;

  // 1) idle + proven live runtime -> delivers without new launch admission even with disabled harness.
  workerThread.status = 'idle';
  workerThread.runtime = { displayStatus: 'idle', live: true };
  await s.sendCanonicalMail('worker-1', 'Deliver to proven live idle runtime.');
  const liveRun = await s.runCli(['recovery', 'run']);
  assert.equal(liveRun.exitCode, 0, liveRun.stderr);
  assert.equal(s.sends.length, 1);
  assert.equal(s.sends[0].threadId, workerThreadId);
  assert.equal(s.sends[0].mode, 'queue-if-active');
  assert.equal(s.strictSetup.calls.resolveHarnesses.length, resolveBefore, 'Live idle delivery runs 0 re-admissions');
  assert.equal(s.strictSetup.calls.final.length, finalBefore, 'Live idle delivery runs 0 final admissions');
  assert.equal(s.rootLaunches.length, baselineRootLaunches, 'Live idle delivery issues 0 new grants');

  // Complete turn and acknowledge first mail.
  s.appendEvent(workerThreadId, 'turn/completed', { status: 'completed', providerThreadId: 'native-1' });
  openEngine({ root: s.root, recover: false, policy: () => ({ allow: true }) }).read(s.task, 'worker-1');

  // 2) idle after external release outside participant resume -> keeps mail in mailbox, 0 queue-if-active.
  workerThread.status = 'idle';
  workerThread.runtime = { displayStatus: 'idle' };
  s.appendEvent(workerThreadId, 'system/operation', {
    operation: 'runtime/release',
    operationId: 'op-rel-1',
    status: 'completed',
    message: 'External daemon idle release',
    metadata: { runtimeReleased: true },
  });
  await s.sendCanonicalMail('worker-1', 'Must wait after external release.');
  const releasedRun = await s.runCli(['recovery', 'run']);
  assert.equal(releasedRun.exitCode, 0, releasedRun.stderr);
  assert.equal(s.sends.length, 1, 'External release must not call queue-if-active');
  assert.equal(s.rootLaunches.length, baselineRootLaunches, 'External release must issue 0 grants');
  assert.equal(s.unreadMail('worker-1').length, 1, 'Queued message must stay in canonical mailbox');
  assert.match(s.store.delivery(workerThreadId).reason, /released outside participant resume/i);

  // Also check explicit thread.runtime released state without an event.
  const hook = s.fake.harness.inspection.registrations.hooks['message.dispatch'];
  const releasedDispatch = await hook(
    makeMessageDispatchHookContext({
      thread: workerThread,
      originPluginId: null,
      input: { blocks: [{ type: 'text', text: 'Manual wake after release' }], text: 'Manual wake after release' },
    }),
  );
  assert.equal(releasedDispatch.action, 'reject');
  assert.match(releasedDispatch.message, /released outside participant resume/i);

  // Explicit released state wins even when thread/observation status reports active.
  workerThread.status = 'active';
  workerThread.runtime = { displayStatus: 'active', live: false, state: 'released' };
  const releasedOverActive = await hook(
    makeMessageDispatchHookContext({
      thread: workerThread,
      originPluginId: null,
      input: { blocks: [{ type: 'text', text: 'Active status while released' }], text: 'Active status while released' },
    }),
  );
  assert.equal(releasedOverActive.action, 'reject');
  assert.match(releasedOverActive.message, /released outside participant resume/i);

  // Non-prepare replay carrying LAUNCH_HEADER must not bypass strict admission after release.
  const workerBinding = s.store.thread(workerThreadId);
  const workerIntent = s.store.launchIntent(workerBinding);
  const replayLaunchHeader = await hook(
    makeMessageDispatchHookContext({
      thread: workerThread,
      originPluginId: 'promptobus',
      input: {
        blocks: [{ type: 'text', text: `Promptobus launch: ${workerIntent.attemptId}\nreplay` }],
        text: `Promptobus launch: ${workerIntent.attemptId}\nreplay`,
      },
    }),
  );
  assert.equal(replayLaunchHeader.action, 'reject');
  assert.match(replayLaunchHeader.message, /released outside participant resume/i);

  // Queued phaseAssignmentPending must not bypass strict admission after external release,
  // and strict Launch refused during message.dispatch mode check rejects immediately instead of waiting.
  const origPhaseAssignment = workerBinding.phaseAssignment;
  const origPhaseAssignmentPending = workerBinding.phaseAssignmentPending;
  const origPhaseAssignmentDelivery = workerBinding.phaseAssignmentDelivery;
  workerBinding.phaseAssignment = 'Initial phase assignment after release';
  workerBinding.phaseAssignmentPending = true;
  workerBinding.phaseAssignmentDelivery = {
    state: 'queued',
    epoch: s.store.delivery(workerThreadId).epoch,
    queuedId: 'q-rel',
    requestId: null,
    cancelledQueueIds: [],
  };
  s.store.save(workerBinding);
  const queuedAfterRelease = await hook(
    makeMessageDispatchHookContext({
      thread: workerThread,
      originPluginId: 'promptobus',
      input: {
        blocks: [{ type: 'text', text: workerBinding.phaseAssignment }],
        text: workerBinding.phaseAssignment,
      },
    }),
  );
  assert.equal(queuedAfterRelease.action, 'reject');
  assert.match(queuedAfterRelease.message, /released outside participant resume/i);
  workerBinding.phaseAssignment = origPhaseAssignment;
  workerBinding.phaseAssignmentPending = origPhaseAssignmentPending;
  if (origPhaseAssignmentDelivery === undefined) delete workerBinding.phaseAssignmentDelivery;
  else workerBinding.phaseAssignmentDelivery = origPhaseAssignmentDelivery;
  s.store.save(workerBinding);

  const origAdmission = s.hostEntry.handlers.launchAdmission;
  s.hostEntry.handlers.launchAdmission = async (input, ctx) => {
    const baseRes = await origAdmission(input, ctx);
    return {
      ...baseRes,
      status: 'refused',
      code: 'harness-disabled',
      detail: 'Launch refused from host mode gate',
    };
  };
  try {
    const modeRefusedDispatch = await hook(
      makeMessageDispatchHookContext({
        thread: workerThread,
        originPluginId: null,
        input: {
          blocks: [{ type: 'text', text: 'Manual input while mode refused' }],
          text: 'Manual input while mode refused',
        },
      }),
    );
    assert.equal(modeRefusedDispatch.action, 'reject');
    assert.match(modeRefusedDispatch.message, /Launch refused \(harness-disabled\)/);
  } finally {
    s.hostEntry.handlers.launchAdmission = origAdmission;
  }

  // 3) unknown liveness (plain idle status without live proof) -> keeps mail in mailbox, 0 queue-if-active.
  const added2 = await (async () => {
    s.policyState.harnesses = ['codex'];
    const res = await s.addWorker('worker-2');
    s.policyState.harnesses = [];
    return res;
  })();
  assert.equal(added2.exitCode, 0, added2.stderr);
  const worker2ThreadId = JSON.parse(added2.stdout).threadId;
  const worker2Thread = s.threads.get(worker2ThreadId);
  worker2Thread.status = 'idle';
  worker2Thread.runtime = { displayStatus: 'idle' };

  // Non-prepare worker with lastCompleted === 0 must reject LAUNCH_HEADER replays when liveness is unknown or released.
  const worker2Binding = s.store.thread(worker2ThreadId);
  const worker2Intent = s.store.launchIntent(worker2Binding);
  const worker2ReplayUnknown = await hook(
    makeMessageDispatchHookContext({
      thread: worker2Thread,
      originPluginId: 'promptobus',
      input: {
        blocks: [{ type: 'text', text: `Promptobus launch: ${worker2Intent.attemptId}\nreplay` }],
        text: `Promptobus launch: ${worker2Intent.attemptId}\nreplay`,
      },
    }),
  );
  assert.equal(worker2ReplayUnknown.action, 'reject');
  assert.match(worker2ReplayUnknown.message, /liveness is unknown/i);

  worker2Thread.runtime = { displayStatus: 'idle', live: false, state: 'released' };
  const worker2ReplayReleased = await hook(
    makeMessageDispatchHookContext({
      thread: worker2Thread,
      originPluginId: 'promptobus',
      input: {
        blocks: [{ type: 'text', text: `Promptobus launch: ${worker2Intent.attemptId}\nreplay` }],
        text: `Promptobus launch: ${worker2Intent.attemptId}\nreplay`,
      },
    }),
  );
  assert.equal(worker2ReplayReleased.action, 'reject');
  assert.match(worker2ReplayReleased.message, /released outside participant resume/i);

  worker2Thread.runtime = { displayStatus: 'idle' };
  const sendsBeforeUnknown = s.sends.length;
  await s.sendCanonicalMail('worker-2', 'Must wait while liveness is unknown.');
  const unknownRun = await s.runCli(['recovery', 'run']);
  assert.equal(unknownRun.exitCode, 0, unknownRun.stderr);
  assert.equal(s.sends.length, sendsBeforeUnknown, 'Unknown liveness must not call queue-if-active');
  assert.equal(s.unreadMail('worker-2').length, 1, 'Queued message must remain in canonical mailbox');
  assert.match(s.store.delivery(worker2ThreadId).reason, /liveness is unknown/i);

  // Once liveness is proven live, delivery succeeds even while harness stays disabled.
  worker2Thread.runtime = { displayStatus: 'idle', live: true };
  const confirmedRun = await s.runCli(['recovery', 'run']);
  assert.equal(confirmedRun.exitCode, 0, confirmedRun.stderr);
  assert.equal(s.sends.length, sendsBeforeUnknown + 1, 'Confirmed live runtime delivers without re-admission');
  assert.equal(s.sends.at(-1).threadId, worker2ThreadId);
  assert.equal(s.sends.at(-1).mode, 'queue-if-active');
});

test('strict Host blocks participant resume when harness is disabled and preserves mailbox and history until re-enabled', async (t) => {
  const s = await createSdkFixture(t, { strict: true, initialHarnesses: ['codex'] });
  assert.equal((await s.createTask()).exitCode, 0);
  const added = await s.addWorker('worker-1');
  assert.equal(added.exitCode, 0, added.stderr);
  const workerThreadId = JSON.parse(added.stdout).threadId;
  const baselineRootLaunches = s.rootLaunches.length;

  const stopped = await s.runCli(['participant', 'stop', '--task', s.task, '--participant', 'worker-1']);
  assert.equal(stopped.exitCode, 0, stopped.stderr);
  assert.equal(s.store.delivery(workerThreadId).paused, true);
  assert.equal(s.store.delivery(workerThreadId).runtimeLiveness, 'released');

  await s.sendCanonicalMail('worker-1', 'Queued while stopped.');

  s.policyState.harnesses = [];
  const refusedResume = await s.runCli(['participant', 'resume', '--task', s.task, '--participant', 'worker-1']);
  assert.equal(refusedResume.exitCode, 1);
  assert.match(refusedResume.stderr, /Launch refused \(harness-disabled\)/);
  assert.equal(s.sends.length, 0, 'Refused resume must call 0 queue-if-active sends');
  assert.equal(s.rootLaunches.length, baselineRootLaunches, 'Refused resume must issue 0 grants');
  assert.equal(s.store.delivery(workerThreadId).paused, true, 'Refused resume must stay paused');
  assert.equal(s.unreadMail('worker-1').length, 1, 'Refused resume must preserve queued mailbox message');
  assert.equal(s.store.participant(s.task, 'worker-1').threadId, workerThreadId, 'Participant history preserved');

  const refusedAdmission = s.admissionCalls.at(-1);
  assert.equal(refusedAdmission.input.entryPoint, 'participant-resume');
  assert.equal(refusedAdmission.result.binding.threadId, workerThreadId);
  assert.equal(refusedAdmission.result.binding.projectId, 'proj-1');
  assert.equal(refusedAdmission.result.binding.environmentId, 'env-1');
  assert.equal(refusedAdmission.result.binding.providerId, 'codex');

  s.policyState.harnesses = ['codex'];
  const resumed = await s.runCli(['participant', 'resume', '--task', s.task, '--participant', 'worker-1']);
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  assert.equal(s.store.delivery(workerThreadId).paused, false);
  assert.equal(s.sends.length, 1, 'Admitted resume delivers the waiting canonical message');
  assert.equal(s.sends[0].threadId, workerThreadId);
  assert.equal(s.sends[0].mode, 'queue-if-active');
});

test('strict Host gates reviewer thread/start and thread/resume while allowing turns on a proven live reviewer session', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pb-bb-strict-reviewer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const policyState = { harnesses: ['codex'], revision: 'rev-1' };
  const { host, calls } = makeStrictHost(root, policyState);

  let opens = 0;
  let turns = 0;
  const messages = [];
  const bridge = createHostReviewerBridge(
    { resolveStrictHost: () => host, requireStrictPolicy: true },
    (line) => messages.push(JSON.parse(line)),
    async (options) => {
      opens += 1;
      return {
        threadId: options.threadId ?? `native-rev-${opens}`,
        pid: 1000 + opens,
        profile: { model: options.model, effort: options.effort ?? null },
        request: async (method) => {
          if (method === 'turn/start') return { turn: { id: `turn-${++turns}` } };
          return {};
        },
        close: async () => {},
      };
    },
  );
  bridge.start({ pluginId: 'promptobus', dataDir: root, tempDir: root });
  t.after(() => bridge.onClose());

  let rpcId = 0;
  const callBridge = async (method, params) => {
    const id = ++rpcId;
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    for (let i = 0; i < 100; i++) {
      const found = messages.find((entry) => entry.id === id);
      if (found) return found;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`No bridge response for ${method}`);
  };

  const baseParams = {
    threadId: 'thr_rev_1',
    cwd: root,
    instructionMode: 'append',
    options: {
      model: 'gpt-5-codex',
      permissionMode: 'accept-edits',
      permissionScope: 'workspace',
      approvalReviewer: 'user',
      permissionEscalation: 'deny',
    },
  };

  const started = await callBridge('thread/start', baseParams);
  assert.equal(started.result.providerThreadId, 'native-rev-1');
  assert.equal(opens, 1);
  assert.equal(calls.final.length, 1);

  // Disable codex while reviewer runtime is still live -> turn/start proceeds with 0 re-admissions.
  policyState.harnesses = [];
  const liveTurn = await callBridge('turn/start', {
    threadId: 'thr_rev_1',
    providerThreadId: 'native-rev-1',
    clientRequestId: 'creq_abcdefghjk',
    input: [{ type: 'text', text: 'Re-review on live runtime' }],
    options: baseParams.options,
  });
  assert.deepEqual(liveTurn.result, {});
  assert.equal(turns, 1);
  assert.equal(opens, 1);
  assert.equal(calls.final.length, 1);

  // Release reviewer runtime via thread/stop -> thread/resume must be blocked while codex is disabled.
  const stopped = await callBridge('thread/stop', {
    threadId: 'thr_rev_1',
    providerThreadId: 'native-rev-1',
    activeTurnId: null,
    intent: 'release',
  });
  assert.deepEqual(stopped.result, {});

  const blockedResume = await callBridge('thread/resume', {
    ...baseParams,
    providerThreadId: 'native-rev-1',
  });
  assert.match(blockedResume.error?.message ?? '', /Launch refused \(harness-disabled\)/);
  assert.equal(opens, 1, 'Blocked thread/resume must not open a new Codex reviewer process');

  // Direct openBbReviewer beforeStart guard refuses before spawning any child process.
  await assert.rejects(
    openBbReviewer({
      directory: path.join(root, 'direct-rev'),
      model: 'gpt-5-codex',
      threadId: 'native-rev-1',
      executable: path.join(root, 'nonexistent-codex-binary'),
      beforeStart: async (ctx) => {
        assert.equal(ctx.mode, 'resume');
        assert.equal(ctx.harness, 'codex');
        assert.equal(ctx.role, 'reviewer');
        throw new Error('Launch refused (harness-disabled): codex disabled');
      },
      invoke: async () => ({}),
    }),
    /Launch refused \(harness-disabled\)/,
  );
  assert.equal(existsSync(path.join(root, 'direct-rev')), false, 'Refused openBbReviewer must not touch disk or spawn');

  // Re-enable codex -> thread/resume passes strict admission and resumes the recorded providerThreadId.
  policyState.harnesses = ['codex'];
  const admittedResume = await callBridge('thread/resume', {
    ...baseParams,
    providerThreadId: 'native-rev-1',
  });
  assert.equal(admittedResume.result.providerThreadId, 'native-rev-1');
  assert.equal(opens, 2);
  assert.equal(calls.final.length, 2);
  assert.equal(calls.final[1].target.mode, 'resume');
});

test('strict launch evaluator refuses collection build-identity mismatch and missing required strict policy', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pb-bb-strict-identity-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const standalone = createStandaloneHost({ cwd: root });
  const request = {
    phase: 'final',
    entryPoint: 'task-create',
    mode: 'new',
    cwd: root,
    projectId: 'proj-1',
    environmentId: 'env-1',
    providerId: 'codex',
    threadId: null,
    task: 'task-1',
    participant: 'orchestrator',
    role: 'orchestrator',
  };

  const refusedMissingStrict = await evaluateStrictHostLaunch(request, {
    resolveHost: () => standalone,
    requireStrictPolicy: true,
  });
  assert.equal(refusedMissingStrict.status, 'refused');
  assert.equal(refusedMissingStrict.code, 'policy-conflict');

  const hostBuild = {
    format: 1,
    buildId: '11111111-1111-4111-8111-111111111111',
    pluginVersion: '0.2.3',
    inputSha256: 'a'.repeat(64),
    inputs: {
      sourceSha256: 'a'.repeat(64),
      sourceRevision: 'a'.repeat(40),
      sourceDirty: false,
      lockSha256: 'a'.repeat(64),
      builderVersion: '0.51.0',
      dependencies: [],
      consumerIntegrationSha256: 'b'.repeat(64),
      consumerBundleSha256: 'c'.repeat(64),
    },
  };
  const mismatched = await evaluateStrictHostLaunch(
    {
      ...request,
      collection: {
        buildId: '22222222-2222-4222-8222-222222222222',
        pluginVersion: '0.2.3',
        inputSha256: 'a'.repeat(64),
        sourceRevision: 'a'.repeat(40),
        consumerIntegrationSha256: 'b'.repeat(64),
        consumerBundleSha256: 'c'.repeat(64),
      },
    },
    { resolveHost: () => standalone, buildIdentity: hostBuild },
  );
  assert.equal(mismatched.status, 'refused');
  assert.equal(mismatched.code, 'policy-conflict');
  assert.match(mismatched.detail, /build identities do not match/i);

  const legacySelectionHost = {
    ...standalone,
    harnessSelection: () => ({
      status: 'ready',
      source: 'verified-legacy',
      sourcePath: path.join(root, '.agents', 'tools.json'),
      revision: 'legacy-rev',
      harnesses: ['codex'],
    }),
    strictLaunchPolicy: {
      version: 1,
      resolveHarnesses: async () => ({
        status: 'ready',
        selection: {
          status: 'ready',
          source: 'verified-legacy',
          sourcePath: path.join(root, '.agents', 'tools.json'),
          revision: 'legacy-rev',
          harnesses: ['codex'],
        },
        harnesses: ['codex'],
      }),
      authorizeLaunch: async () => ({ status: 'allowed' }),
      prepareLaunch: async () => ({ status: 'prepared', checkout: root, contextRevision: 'rev', receiptId: 'r-1' }),
    },
  };
  const refusedLegacySelection = await evaluateStrictHostLaunch(request, {
    resolveHost: () => legacySelectionHost,
    requireStrictPolicy: true,
  });
  assert.equal(refusedLegacySelection.status, 'refused');
  assert.equal(refusedLegacySelection.code, 'policy-conflict');
  assert.match(refusedLegacySelection.detail, /explicit declared harness selection/i);
});

test('control: standard standalone BB collection preserves default standalone lifecycle untouched', async (t) => {
  const s = await createSdkFixture(t, { strict: false });
  const created = await s.createTask();
  assert.equal(created.exitCode, 0, created.stderr);
  const added = await s.addWorker('worker-standalone');
  assert.equal(added.exitCode, 0, added.stderr);
  const workerThreadId = JSON.parse(added.stdout).threadId;
  assert.equal(s.store.participant(s.task, 'worker-standalone').hostPolicyMode, 'standalone');

  // Plain idle thread without runtime.live still delivers in standalone mode.
  const workerThread = s.threads.get(workerThreadId);
  workerThread.status = 'idle';
  workerThread.runtime = { displayStatus: 'idle' };
  await s.sendCanonicalMail('worker-standalone', 'Standalone plain idle delivery.');
  const delivered = await s.runCli(['recovery', 'run']);
  assert.equal(delivered.exitCode, 0, delivered.stderr);
  assert.equal(s.sends.length, 1);
  assert.equal(s.sends[0].threadId, workerThreadId);
  assert.equal(s.sends[0].mode, 'queue-if-active');
});

test('bb:release supports an explicit strict host-resolved collection build without altering standalone default', async (t) => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'pb-bb-strict-release-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const fixture = path.join(work, 'source');
  mkdirSync(fixture);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    copyFileSync(path.join(repoRoot, file), path.join(fixture, file));
  }
  for (const component of ['', 'integrations/bb', 'integrations/bb-native-observer']) {
    symlinkSync(path.join(repoRoot, component, 'node_modules'), path.join(fixture, component, 'node_modules'), 'dir');
  }
  const git = (args) =>
    execFileSync('git', args, { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['add', '-A']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Strict release fixture',
  ]);
  const revision = git(['rev-parse', 'HEAD']);

  const resolverFile = path.join(work, 'strict-resolver.mjs');
  writeFileSync(
    resolverFile,
    `export default {
  requireStrictPolicy: true,
  resolveHost(root) {
    return {
      id: 'strict-collection-host',
      version: '1.0.0',
      strictLaunchPolicy: {
        version: 1,
        async resolveHarnesses() {
          return { status: 'ready', harnesses: ['codex'], source: 'declared', sourcePath: root + '/workspace.json', revision: 'strict-rev-1' };
        },
        async authorizeLaunch({ target }) {
          return target.harness === 'codex'
            ? { status: 'allowed' }
            : { status: 'refused', code: 'harness-disabled', detail: 'Only codex is enabled' };
        },
        async prepareLaunch({ target, attempt }) {
          return { status: 'prepared', checkout: target.cwd, attemptId: attempt.attemptId, selectionRevision: attempt.selectionRevision, contextRevision: 'ctx-1', receiptId: 'rcpt-1', managedPaths: [] };
        },
      },
      collectRules: () => [],
      skillsDir: () => null,
      resolveRepoModule: () => null,
      reviewSkillDir: () => '',
      participantServers: () => ({ servers: {}, external: [] }),
    };
  },
};\n`,
  );

  const missingIntegration = spawnSync(
    process.execPath,
    [
      path.join(fixture, 'scripts/build-bb-release.mjs'),
      '--directory',
      path.join(work, 'bad'),
      '--require-strict-host',
    ],
    { cwd: fixture, encoding: 'utf8' },
  );
  assert.equal(missingIntegration.status, 1);
  assert.match(missingIntegration.stderr, /requires --integration/);

  const strictDir = path.join(work, 'strict-collection');
  execFileSync(
    process.execPath,
    [
      path.join(fixture, 'scripts/build-bb-release.mjs'),
      '--directory',
      strictDir,
      '--integration',
      resolverFile,
      '--require-strict-host',
    ],
    { cwd: fixture, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const strictRelease = JSON.parse(readFileSync(path.join(strictDir, 'release.json'), 'utf8'));
  assert.equal(strictRelease.hostMode, 'host-resolved');
  assert.equal(strictRelease.requireStrictPolicy, true);
  assert.equal(strictRelease.sourceRevision, revision);
  assert.equal(strictRelease.adapterIdentity.inputs.consumerIntegrationSha256.length, 64);
  assert.equal(strictRelease.adapterIdentity.inputs.consumerBundleSha256.length, 64);

  const probeFile = path.join(work, 'probe-strict-host.mjs');
  writeFileSync(
    probeFile,
    `import assert from 'node:assert/strict';
import hostEntry from ${JSON.stringify(pathToFileURL(path.join(strictDir, 'plugins/promptobus/host.mjs')).href)};
const ctx = { signal: new AbortController().signal };
const allowed = await hostEntry.handlers.launchAdmission(
  {
    phase: 'final',
    entryPoint: 'task-create',
    mode: 'new',
    cwd: ${JSON.stringify(work)},
    projectId: 'proj-strict',
    environmentId: 'env-strict',
    providerId: 'codex',
    threadId: null,
    task: 'task-strict',
    participant: 'orchestrator',
    role: 'orchestrator',
  },
  ctx,
);
assert.equal(allowed.mode, 'strict');
assert.equal(allowed.status, 'allowed');
assert.equal(allowed.host.id, 'strict-collection-host');
assert.equal(allowed.collection.buildId, ${JSON.stringify(strictRelease.adapterIdentity.buildId)});
assert.equal(allowed.binding.projectId, 'proj-strict');
assert.equal(allowed.binding.providerId, 'codex');

const refusedCursor = await hostEntry.handlers.launchAdmission(
  {
    phase: 'final',
    entryPoint: 'participant-add',
    mode: 'new',
    cwd: ${JSON.stringify(work)},
    projectId: 'proj-strict',
    environmentId: 'env-strict',
    providerId: 'acp-cursor',
    threadId: null,
    task: 'task-strict',
    participant: 'worker-1',
    role: 'worker',
  },
  ctx,
);
assert.equal(refusedCursor.mode, 'strict');
assert.equal(refusedCursor.status, 'refused');
assert.equal(refusedCursor.code, 'harness-disabled');
`,
  );
  execFileSync(process.execPath, [probeFile], { cwd: work, encoding: 'utf8', timeout: 30_000 });
});
