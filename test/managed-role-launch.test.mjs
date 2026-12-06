import { check } from './check.mjs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createStandaloneHost } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { codexDriver } from '../lib/driver-codex.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { eligibleHarnessesForRole, REGISTRY } from '../lib/drivers.js';
import { readSession } from '../lib/codex-session.js';
import { approverLift } from '../lib/approver.js';
import { lead } from '../lib/lead.js';
import { review } from '../lib/review.js';
import { report } from '../lib/report.js';
import { spawn } from '../lib/spawn.js';
import { bus, participantOf, participantRecord, readTask, sendMessage } from '../lib/store.js';
import { readPrivate } from '../lib/service-state.js';
import { abortTaskWarden, stopWorkspaceService, workspaceServiceStatus } from '../lib/service-client.js';
import { installHarness, planParticipant, readTrace } from './harness-codex.mjs';
import { installHarness as installCursorHarness, planParticipant as planCursorParticipant } from './harness-cursor.mjs';
import { capture } from './console.mjs';
import { waitFor } from './harness.mjs';
import { buildWorkspace } from './scenario.mjs';
import { makeSandbox, resetCliCaches } from './sandbox.mjs';

const scratch = realpathSync(makeSandbox('promptobus-managed-roles-'));
const { ws, repoAbs } = buildWorkspace(scratch, { repo: 'role-review', tools: ['codex'] });
const harness = await installHarness({ binDir: path.join(scratch, 'bin') });
const ownerHome = path.join(scratch, 'owner-home');
mkdirSync(ownerHome);
writeFileSync(path.join(ownerHome, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture"}\n');
const priorOwner = process.env.PROMPTOBUS_CODEX_OWNER_HOME;
process.env.PROMPTOBUS_CODEX_OWNER_HOME = ownerHome;
const extraEnv = {
  PROMPTOBUS_CODEX_OWNER_HOME: ownerHome,
  PROMPTOBUS_SERVICE_HOME: process.env.PROMPTOBUS_SERVICE_HOME,
  PROMPTOBUS_CODEX_HOME: process.env.PROMPTOBUS_CODEX_HOME,
  PROMPTOBUS_WARDEN: 'off',
};
const host = createStandaloneHost({ cwd: ws, extraEnv });
const home = host.promptobusHome();
const skill = path.join(scratch, 'installed', 'selected-procedure');
const resource = path.join(scratch, 'installed', '_shared', 'standard.md');
mkdirSync(skill, { recursive: true });
mkdirSync(path.dirname(resource), { recursive: true });
const skillText = '# MANAGED_REVIEW_SKILL\nRead [the exact standard](../_shared/standard.md).\n';
writeFileSync(path.join(skill, 'SKILL.md'), skillText);
writeFileSync(resource, 'MANAGED_REVIEW_STANDARD\n');
const outside = path.join(scratch, 'outside-review-ceiling.md');
writeFileSync(outside, 'outside the exact review roots\n');
writeFileSync(path.join(repoAbs, 'AGENTS.md'), 'Repository rules changed for this review.\n');
const selectedHost = Object.create(host);
selectedHost.selectParticipantContext = ({ task }) => ({
  rules: [
    { path: path.join(ws, 'AGENTS.md'), reason: 'Workspace rule' },
    { path: path.join(repoAbs, 'AGENTS.md'), reason: 'Repository rule' },
  ],
  skills: (task.context?.skills ?? []).map((entry) => ({ ...entry, root: skill })),
  resources: task.context?.resources ?? [],
});
const selected = {
  contextPurpose: 'technical',
  contextDeclaration: {
    skills: [
      { name: 'selected-procedure', reason: 'Review procedure', requires: [{ kind: 'resource', path: resource }] },
    ],
    resources: [{ path: resource, reason: 'Exact review standard' }],
  },
};
const options = { env: { ...process.env, ...extraEnv }, cwd: ws };
const originalSpawn = codexDriver.spawn;
const launches = [];
let observedRole;
codexDriver.spawn = async (launch, runtime) => {
  launches.push({ launch, runtime });
  const beforeStart = launch.service.beforeStart.bind(launch.service);
  launch.service.beforeStart = async (file) => {
    const record = readPrivate(file),
      participant = participantOf(readTask(home, runtime.task), runtime.address);
    check(
      `${observedRole} publishes its exact pending native record and generation before strict service bind`,
      record.threadId === null &&
        record.launchId === launch.service.launchId &&
        record.ref === runtime.ref &&
        participant?.metadata.sessionRecord === file &&
        participant.metadata.nativeLaunchId === record.launchId &&
        !participant.metadata.sessionId,
      JSON.stringify({
        ref: record.ref,
        launchId: record.launchId,
        threadId: record.threadId,
        record: file,
        publishedRecord: participant?.metadata.sessionRecord,
        publishedGeneration: participant?.metadata.nativeLaunchId,
      }),
    );
    return beforeStart(file);
  };
  if (observedRole === 'reviewer') {
    const canonical = launch.serviceFiles.canonicalFiles;
    check(
      'cold Codex review materializes future copied roots and canonical files before provider start',
      launch.serviceFiles.roots.every((file) => existsSync(file)) &&
        canonical.every((file) => realpathSync(file) === file) &&
        canonical.some(
          (file) =>
            file.endsWith(path.join('selected-procedure', 'SKILL.md')) && readFileSync(file, 'utf8') === skillText,
        ),
    );
    check(
      'the same final Codex review plan carries owned HTTP descriptors before provider start',
      typeof launch.mcpConfig.mcpServers.promptobus.url === 'string' &&
        typeof launch.mcpConfig.mcpServers.reviewer_files.url === 'string' &&
        launch.mcpConfig.mcpServers.promptobus.command === undefined,
    );
  }
  return originalSpawn(launch, runtime);
};

async function readGrantedFile(plan, nativeId, copied) {
  const server = plan.launch.mcpConfig.mcpServers.reviewer_files;
  const token = plan.env[server.bearer_token_env_var];
  let session = null,
    sequence = 0;
  const rpc = async (method, params, notification = false) => {
    const response = await fetch(server.url, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(notification ? {} : { id: ++sequence }),
        method,
        params: method === 'tools/call' ? { ...params, _meta: { threadId: nativeId } } : params,
      }),
    });
    session = response.headers.get('mcp-session-id') ?? session;
    return { status: response.status, body: response.status === 202 ? null : await response.json() };
  };
  try {
    const initialized = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'managed-role-fixture', version: '1' },
    });
    await rpc('notifications/initialized', {}, true);
    const allowed = await rpc('tools/call', { name: 'read_file', arguments: { path: copied } });
    check(
      'the actual Codex reviewer reads its materialized canonical skill through owned HTTP files',
      initialized.status === 200 &&
        allowed.status === 200 &&
        !allowed.body?.result?.isError &&
        JSON.stringify(allowed.body).includes('MANAGED_REVIEW_SKILL'),
      JSON.stringify(allowed),
    );
    const denied = await rpc('tools/call', { name: 'read_file', arguments: { path: outside } });
    check(
      'the same realized reviewer grant still refuses a path outside its exact roots',
      denied.status === 200 && denied.body?.result?.isError === true && JSON.stringify(denied.body).includes('outside'),
      JSON.stringify(denied),
    );
  } finally {
    if (session) {
      const response = await fetch(server.url, {
        method: 'DELETE',
        signal: AbortSignal.timeout(5000),
        headers: {
          authorization: `Bearer ${token}`,
          'mcp-session-id': session,
          'mcp-protocol-version': '2025-06-18',
        },
      });
      if (!response.ok && response.status !== 404 && response.status !== 401) {
        // oxlint-disable-next-line no-unsafe-finally -- The fixture must refuse an unverified session close.
        throw new Error(`Fixture files MCP close: ${response.status}`);
      }
    }
  }
}

try {
  for (const role of ['reviewer', 'reporter']) {
    observedRole = role;
    const task = `${role}-cold-t20261101-000001`,
      address = role === 'reviewer' ? 'reviewer:role-review' : 'reporter';
    bus(home, { cli: host.version }).createTask({
      id: task,
      title: `cold managed ${role}`,
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    planParticipant(harness.home, address, { turns: [{ do: [{ tool: 'promptobus_task', args: { task } }] }] });
    try {
      let plan, failure;
      try {
        plan =
          role === 'reviewer'
            ? await review(selectedHost, { target: repoAbs, task, harness: 'codex', ...selected })
            : await report(host, { task, harness: 'codex' });
      } catch (error) {
        failure = error;
      }
      check(`cold managed Codex ${role} launches through the public caller`, !!plan && !failure, failure?.stack);
      if (plan) {
        const native = await waitFor(
          () => {
            const record = readSession(plan.name, plan.env);
            return record?.turns >= 1 && record.busy === false ? record : null;
          },
          { timeoutMs: 15000 },
        );
        const participant = participantOf(readTask(home, task), address),
          grant = readPrivate(plan.launch.service.credentialFile);
        check(
          `${role} keeps the actual native thread, record pointer and reserved generation in one owned launch`,
          native?.lastTurn?.status === 'completed' &&
            participant.metadata.sessionId === native.threadId &&
            participant.metadata.sessionRecord === plan.launch.sessionRecord &&
            participant.metadata.nativeLaunchId === native.launchId &&
            native.launchId === plan.launch.service.launchId &&
            grant.nativeBinding.kind === 'codex' &&
            grant.nativeBinding.threadId === native.threadId &&
            grant.lifetime.kind === 'managed' &&
            grant.lifetime.record === plan.launch.sessionRecord,
        );
        check(
          `${role} publishes actual owned API provenance without waiting for a first-turn rollout`,
          native.nativeAdmission?.harness === 'codex' &&
            native.nativeAdmission.nativeId === native.threadId &&
            native.nativeAdmission.nativeStore === realpathSync(native.codexHome) &&
            native.nativeAdmission.process.pid === native.appPid &&
            !!native.nativeAdmission.process.birth &&
            native.nativeAdmissionEvidence?.kind === 'codex-thread-api' &&
            native.nativeAdmissionEvidence.method === 'thread/start' &&
            native.nativeAdmission.nativeStore !== native.authOwnerHome,
        );
        const trace = readTrace(harness.home, address);
        check(
          `${role} first task read crosses real HTTP with its actual native authority`,
          trace.some(
            (entry) =>
              entry.kind === 'tool' && entry.tool === 'promptobus_task' && !entry.isError && entry.text.includes(task),
          ),
          JSON.stringify(trace.filter((entry) => ['tool', 'action-failed'].includes(entry.kind))),
        );
        check(
          `${role} provider home receives the refreshed final HTTP config without bearer bytes`,
          native?.codexHome &&
            readFileSync(path.join(native.codexHome, 'config.toml'), 'utf8').includes(
              plan.launch.mcpConfig.mcpServers.promptobus.url,
            ) &&
            !readFileSync(path.join(native.codexHome, 'config.toml'), 'utf8').includes(
              plan.env.PROMPTOBUS_CLIENT_TOKEN,
            ),
        );
        if (role === 'reviewer' && native)
          await readGrantedFile(
            plan,
            native.threadId,
            path.join(native.cwd, '.codex', 'skills', 'selected-procedure', 'SKILL.md'),
          );
      }
    } finally {
      for (const { launch, runtime } of launches.splice(0)) {
        if (readSession(runtime.ref, runtime.env)) {
          const stopped = await codexDriver.stop(runtime.ref);
          check(
            `${role} fixture confirms native cleanup before retiring its owned service`,
            stopped.ok === true,
            stopped.note,
          );
        }
        if (existsSync(launch.service.credentialFile)) await launch.service.revoke();
      }
      await abortTaskWarden(host, task, options);
      const status = await workspaceServiceStatus(host, options);
      if (status.running) {
        const stopped = await stopWorkspaceService(host, options);
        check(`${role} fixture confirms physical exit of its own HTTP owner`, stopped.stopped === true);
      }
    }
  }

  codexDriver.spawn = originalSpawn;
  const { repoAbs: roleRepoAbs } = buildWorkspace(path.join(scratch, 'extra'), {
    repo: 'extra-role-repo',
    root: ws,
    tools: ['codex'],
  });
  const roleBrief = path.join(scratch, 'role-brief.md');
  writeFileSync(roleBrief, '# Role lift brief\nVerify standard role launch.\n');

  const fakeCounts = { prepare: 0, spawn: 0 };
  const fakeLaunches = [];
  const fakeDriver = {
    id: 'fake-role',
    capabilities: {
      spawn: true,
      attach: false,
      activation: 'push',
      inspect: true,
      stop: true,
      denyTools: true,
      mcpDenyTools: true,
      systemPrompt: true,
      sessionList: true,
      enter: false,
      workerLift: true,
      reviewerLift: true,
      teamleadLift: true,
      reporterLift: true,
      approverLift: true,
      launchReservation: false,
      managedHttp: true,
    },
    options: {
      tool: 'codex',
      effortLevels: ['low', 'medium', 'high'],
      permissionModes: ['read-only', 'workspace-write'],
      defaultPermissionMode: 'workspace-write',
      defaultModel: 'fake-model',
      denyTools: ['Edit', 'Write'],
      provenVersion: '1.0.0',
      knockChannel: 'socket',
      identityVar: null,
      mcpIdentity: null,
      envDrop: [],
      launchDirs: [],
      selectedContext: true,
    },
    phrases: { ...claudeDriver.phrases },
    availability: { probe: () => ({ state: 'available', reason: null, detail: null, windows: [] }) },
    sessionEnv: (base) => ({ ...(base ?? {}) }),
    optionRefusal: () => null,
    shadowedUserServers: () => [],
    saidLiftoff: () => {},
    inspect: () => ({ state: 'gone', busy: false, stall: null, id: null }),
    stop: () => ({ ok: true, stopped: true, note: 'stopped' }),
    mcpDenyTools: (tools) => tools.map((entry) => `${entry.server}:${entry.tool}`),
    replaceMcpServers: () => {
      throw new Error('fixture managed launch stopped after reserve');
    },
    verifyManagedNativeAdmission: () => {},
    isFreshManagedNativeAdmission: () => false,
    prepare: () => {
      fakeCounts.prepare += 1;
      return { argv: ['--fake'], mcpConfig: { mcpServers: {} }, settings: {}, files: [] };
    },
    spawn: async (launch, runtime) => {
      fakeCounts.spawn += 1;
      fakeLaunches.push({ launch, runtime });
      runtime.persist('fake-sess', 'alive', 'fake-sess-full');
      return { output: 'ok', session: 'fake-sess', seen: {} };
    },
  };

  REGISTRY.drivers['fake-role'] = fakeDriver;
  try {
    const capHost = Object.create(host);
    capHost.declaredTools = () => ['fake-role', 'codex'];
    capHost.participantDenyToolsByKind = () => ({ tools: [], complete: true });

    for (const [role, flag] of [
      ['worker', 'workerLift'],
      ['teamlead', 'teamleadLift'],
      ['reviewer', 'reviewerLift'],
      ['approver', 'approverLift'],
      ['reporter', 'reporterLift'],
    ]) {
      fakeDriver.capabilities[flag] = true;
      check(
        `eligibleHarnessesForRole includes fake-role when ${flag} is enabled`,
        eligibleHarnessesForRole(capHost, role).includes('fake-role'),
      );
      fakeDriver.capabilities[flag] = false;
      check(
        `eligibleHarnessesForRole excludes fake-role when ${flag} is disabled`,
        !eligibleHarnessesForRole(capHost, role).includes('fake-role'),
      );
      fakeDriver.capabilities[flag] = true;
    }

    const fakeHost = Object.create(host);
    fakeHost.declaredTools = () => ['fake-role'];
    fakeHost.participantDenyToolsByKind = () => ({ tools: [], complete: true });
    const fakeTool = { ok: true, bin: process.execPath, version: '1.0.0' };
    const refusedTask = 'fake-refusal-t20261101-000001';
    bus(home, { cli: host.version }).createTask({
      id: refusedTask,
      title: 'fake capability refusals',
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    const fakeReviewRepo = path.join(ws, 'extra-role-repo');
    const dirFile = path.join(fakeReviewRepo, 'dirty-for-fake.txt');
    writeFileSync(dirFile, 'pending diff for fake reviewer\n');
    const reviewTask = 'fake-review-gate-t20261101-000002';
    bus(home, { cli: host.version }).createTask({
      id: reviewTask,
      title: 'fake approver gate',
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    const revRec = participantRecord(
      'reviewer:extra-role-repo',
      { harness: 'fake-role', mode: 'managed', sessionRef: 'rev-ref', repoAbs: fakeReviewRepo },
      bus(home, { cli: host.version }).registry,
    );
    bus(home, { cli: host.version }).putParticipant(reviewTask, revRec);
    bus(home, { cli: host.version }).sendSync(reviewTask, {
      from: 'reviewer-extra-role-repo',
      to: ['orchestrator'],
      type: 'result',
      body: 'Done: reviewed\nGate: not run\nOpen: none\nDecide: approve',
    });

    const expectRefusedNoSideEffects = async (label, fn) => {
      const beforeTasks = readdirSync(path.join(home, 'tasks')).sort();
      const beforeRefused = readFileSync(path.join(home, 'tasks', refusedTask, 'task.json'), 'utf8');
      const beforeReview = readFileSync(path.join(home, 'tasks', reviewTask, 'task.json'), 'utf8');
      const beforePrepare = fakeCounts.prepare;
      const beforeSpawn = fakeCounts.spawn;
      let err = null;
      try {
        await fn();
      } catch (e) {
        err = e;
      }
      check(
        label,
        err !== null &&
          fakeCounts.prepare === beforePrepare &&
          fakeCounts.spawn === beforeSpawn &&
          JSON.stringify(readdirSync(path.join(home, 'tasks')).sort()) === JSON.stringify(beforeTasks) &&
          readFileSync(path.join(home, 'tasks', refusedTask, 'task.json'), 'utf8') === beforeRefused &&
          readFileSync(path.join(home, 'tasks', reviewTask, 'task.json'), 'utf8') === beforeReview,
        err?.message ?? 'expected refusal',
      );
    };

    for (const [label, toggle, runCall] of [
      [
        'worker refuses with 0 writes/spawns when workerLift is false',
        () => (fakeDriver.capabilities.workerLift = false),
        () =>
          spawn(fakeHost, {
            repo: 'extra-role-repo',
            brief: roleBrief,
            task: refusedTask,
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'teamlead refuses with 0 writes/spawns when teamleadLift is false',
        () => (fakeDriver.capabilities.teamleadLift = false),
        () =>
          spawn(fakeHost, {
            teamlead: true,
            task: refusedTask,
            brief: roleBrief,
            slug: 'fake-tl',
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'reviewer refuses with 0 writes/spawns when reviewerLift is false',
        () => (fakeDriver.capabilities.reviewerLift = false),
        () => review(fakeHost, { target: fakeReviewRepo, task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'approver refuses with 0 writes/spawns when approverLift is false',
        () => (fakeDriver.capabilities.approverLift = false),
        () =>
          approverLift(fakeHost, {
            target: fakeReviewRepo,
            task: reviewTask,
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'reporter refuses with 0 writes/spawns when reporterLift is false',
        () => (fakeDriver.capabilities.reporterLift = false),
        () => report(fakeHost, { task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'reviewer refuses with 0 writes/spawns when denyTools (read-only) is false',
        () => (fakeDriver.capabilities.denyTools = false),
        () => review(fakeHost, { target: fakeReviewRepo, task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'reporter refuses with 0 writes/spawns when denyTools (read-only) is false',
        () => (fakeDriver.capabilities.denyTools = false),
        () => report(fakeHost, { task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'reviewer refuses with 0 writes/spawns when mcpDenyTools is false',
        () => (fakeDriver.capabilities.mcpDenyTools = false),
        () => review(fakeHost, { target: fakeReviewRepo, task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'reporter refuses with 0 writes/spawns when mcpDenyTools is false',
        () => (fakeDriver.capabilities.mcpDenyTools = false),
        () => report(fakeHost, { task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'approver refuses with 0 writes/spawns when mcpDenyTools is false',
        () => (fakeDriver.capabilities.mcpDenyTools = false),
        () =>
          approverLift(fakeHost, {
            target: fakeReviewRepo,
            task: reviewTask,
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'worker refuses with 0 writes/spawns when managedHttp is false',
        () => (fakeDriver.capabilities.managedHttp = false),
        () =>
          spawn(fakeHost, {
            repo: 'extra-role-repo',
            brief: roleBrief,
            task: refusedTask,
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'teamlead refuses with 0 writes/spawns when managedHttp is false',
        () => (fakeDriver.capabilities.managedHttp = false),
        () =>
          spawn(fakeHost, {
            teamlead: true,
            task: refusedTask,
            brief: roleBrief,
            slug: 'fake-tl',
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'reviewer refuses with 0 writes/spawns when managedHttp is false',
        () => (fakeDriver.capabilities.managedHttp = false),
        () => review(fakeHost, { target: fakeReviewRepo, task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
      [
        'approver refuses with 0 writes/spawns when managedHttp is false',
        () => (fakeDriver.capabilities.managedHttp = false),
        () =>
          approverLift(fakeHost, {
            target: fakeReviewRepo,
            task: reviewTask,
            harness: 'fake-role',
            tool: fakeTool,
          }),
      ],
      [
        'reporter refuses with 0 writes/spawns when managedHttp is false',
        () => (fakeDriver.capabilities.managedHttp = false),
        () => report(fakeHost, { task: refusedTask, harness: 'fake-role', tool: fakeTool }),
      ],
    ]) {
      const saved = { ...fakeDriver.capabilities };
      try {
        toggle();
        await expectRefusedNoSideEffects(label, runCall);
      } finally {
        Object.assign(fakeDriver.capabilities, saved);
      }
    }

    // Driver launch reservation decision in spawn and review
    for (const reserve of [true, false]) {
      const reserveCalls = [];
      fakeDriver.reservesLaunchId = (role) => {
        reserveCalls.push(role);
        return reserve && (role === 'worker' || role === 'reviewer');
      };
      const wTask = `fake-w-${reserve ? 'res' : 'no'}-t20261101-000003`;
      bus(home, { cli: host.version }).createTask({
        id: wTask,
        title: `fake worker reserve=${reserve}`,
        owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
      });
      let wErr = null;
      try {
        await spawn(fakeHost, {
          repo: 'extra-role-repo',
          worker: `w-${reserve ? 'res' : 'no'}`,
          brief: roleBrief,
          task: wTask,
          harness: 'fake-role',
          tool: fakeTool,
        });
      } catch (e) {
        wErr = e;
      }
      const wPart = participantOf(readTask(home, wTask), `worker:w-${reserve ? 'res' : 'no'}`);
      check(
        `spawn respects fake-role reservesLaunchId=${reserve}`,
        wErr?.message === 'Invalid native binding' &&
          reserveCalls.includes('worker') &&
          (reserve
            ? typeof wPart?.metadata?.nativeLaunchId === 'string' &&
              wPart.metadata.nativeUnlaunched === wPart.metadata.nativeLaunchId
            : wPart?.metadata?.nativeLaunchId === undefined),
        JSON.stringify({ err: wErr?.message, reserveCalls, metadata: wPart?.metadata }),
      );

      reserveCalls.length = 0;
      const rTask = `fake-r-${reserve ? 'res' : 'no'}-t20261101-000004`;
      bus(home, { cli: host.version }).createTask({
        id: rTask,
        title: `fake review reserve=${reserve}`,
        owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
      });
      let rErr = null;
      try {
        await review(fakeHost, {
          target: fakeReviewRepo,
          task: rTask,
          harness: 'fake-role',
          tool: fakeTool,
        });
      } catch (e) {
        rErr = e;
      }
      const rPart = participantOf(readTask(home, rTask), 'reviewer:extra-role-repo');
      check(
        `review respects fake-role reservesLaunchId=${reserve}`,
        rErr?.message === 'Invalid native binding' &&
          reserveCalls.includes('reviewer') &&
          (reserve
            ? typeof rPart?.metadata?.nativeLaunchId === 'string' &&
              rPart.metadata.nativeUnlaunched === rPart.metadata.nativeLaunchId
            : rPart?.metadata?.nativeLaunchId === undefined),
        JSON.stringify({ err: rErr?.message, reserveCalls, metadata: rPart?.metadata }),
      );
    }
    delete fakeDriver.reservesLaunchId;
    writeFileSync(dirFile, '');
    await import('node:fs/promises').then((fs) => fs.rm(dirFile, { force: true }));
  } finally {
    delete REGISTRY.drivers['fake-role'];
  }

  // Standard routes for worker, approver, teamlead, and lead (Codex-only delivery preserved)
  const stdTask = 'std-roles-t20261101-000005';
  const stdRuns = [];
  try {
    bus(home, { cli: host.version }).createTask({
      id: stdTask,
      title: 'standard worker and approver',
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    planParticipant(harness.home, 'worker:std-w', {
      turns: [{ do: [{ tool: 'promptobus_task', args: { task: stdTask } }] }],
    });
    const workerPlan = await spawn(host, {
      repo: 'extra-role-repo',
      worker: 'std-w',
      brief: roleBrief,
      task: stdTask,
      harness: 'codex',
    });
    stdRuns.push(workerPlan);
    const workerNative = await waitFor(
      () => {
        const rec = readSession(workerPlan.name, workerPlan.env);
        return rec?.turns >= 1 && rec.busy === false ? rec : null;
      },
      { timeoutMs: 15000 },
    );
    const workerPart = participantOf(readTask(home, stdTask), workerPlan.address);
    check(
      'standard Codex worker launches and records nativeLaunchId + threadId',
      workerNative?.lastTurn?.status === 'completed' &&
        workerPart?.metadata?.sessionId === workerNative.threadId &&
        typeof workerPart?.metadata?.nativeLaunchId === 'string',
    );
    const workerStop = await codexDriver.stop(workerPlan.name);
    check('standard Codex worker stops cleanly before approver', workerStop.ok === true, workerStop.note);
    if (existsSync(workerPlan.launch.service.credentialFile)) await workerPlan.launch.service.revoke();

    const stdBus = bus(home, { cli: host.version });
    for (const [address, body] of [
      ['worker:extra-role-repo', 'Done: seeded\nGate: not run\nOpen: none'],
      ['reviewer:extra-role-repo', 'Done: reviewed\nGate: not run\nOpen: none\nDecide: approve'],
    ]) {
      stdBus.assignParticipant(
        stdTask,
        participantRecord(
          address,
          { harness: 'codex', repoAbs: roleRepoAbs, worktree: roleRepoAbs, reviewSubject: roleRepoAbs },
          stdBus.registry,
        ),
      );
      stdBus.sendSync(stdTask, { from: address.replace(':', '-'), to: ['orchestrator'], type: 'result', body });
    }
    planParticipant(harness.home, 'approver:extra-role-repo', {
      turns: [{ do: [{ tool: 'promptobus_task', args: { task: stdTask } }] }],
    });
    const approverPlan = await approverLift(host, {
      target: roleRepoAbs,
      task: stdTask,
      harness: 'codex',
    });
    stdRuns.push(approverPlan);
    const approverNative = await waitFor(
      () => {
        const rec = readSession(approverPlan.name, approverPlan.env);
        return rec?.turns >= 1 && rec.busy === false ? rec : null;
      },
      { timeoutMs: 15000 },
    );
    const approverPart = participantOf(readTask(home, stdTask), approverPlan.address);
    check(
      'standard Codex approver launches and records nativeLaunchId + threadId',
      approverNative?.lastTurn?.status === 'completed' &&
        approverPart?.metadata?.sessionId === approverNative.threadId &&
        typeof approverPart?.metadata?.nativeLaunchId === 'string',
    );
    const approverStop = await codexDriver.stop(approverPlan.name);
    check('standard Codex approver stops cleanly', approverStop.ok === true, approverStop.note);
    if (existsSync(approverPlan.launch.service.credentialFile)) await approverPlan.launch.service.revoke();
  } finally {
    for (const run of stdRuns) {
      if (readSession(run.name, run.env)) await codexDriver.stop(run.name);
      if (existsSync(run.launch.service.credentialFile)) await run.launch.service.revoke();
    }
    await abortTaskWarden(host, stdTask, options);
  }

  const tlRootTask = 'std-tl-root-t20261101-000006';
  const priorClaudeSession = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'fixture-root-owner';
  let tlPlan;
  try {
    bus(home, { cli: host.version }).createTask({
      id: tlRootTask,
      title: 'standard teamlead',
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    planParticipant(harness.home, 'teamlead:std-tl', {
      turns: [{ do: [{ tool: 'promptobus_task', args: { task: tlRootTask } }] }],
    });
    tlPlan = await spawn(host, {
      teamlead: true,
      task: tlRootTask,
      brief: roleBrief,
      slug: 'std-tl',
      harness: 'codex',
    });
    const tlNative = await waitFor(
      () => {
        const rec = readSession(tlPlan.name, tlPlan.env);
        return rec?.turns >= 1 && rec.busy === false ? rec : null;
      },
      { timeoutMs: 15000 },
    );
    const tlPart = participantOf(readTask(home, tlRootTask), tlPlan.address);
    check(
      'standard Codex teamlead launches and binds root + child tasks',
      tlNative?.lastTurn?.status === 'completed' &&
        tlPart?.metadata?.sessionId === tlNative.threadId &&
        typeof tlPart?.metadata?.nativeLaunchId === 'string',
    );
  } finally {
    if (priorClaudeSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = priorClaudeSession;
    if (tlPlan) {
      if (readSession(tlPlan.name, tlPlan.env)) {
        const stopped = await codexDriver.stop(tlPlan.name);
        check('standard Codex teamlead stops cleanly', stopped.ok === true, stopped.note);
      }
      if (existsSync(tlPlan.launch.service.credentialFile)) await tlPlan.launch.service.revoke();
      await abortTaskWarden(host, tlPlan.childTask, options);
    }
    await abortTaskWarden(host, tlRootTask, options);
  }

  let leadRefusal = null;
  try {
    await lead(host, { brief: roleBrief, harness: 'claude', permissionMode: 'full-access' });
  } catch (e) {
    leadRefusal = e;
  }
  check(
    'lead preserves current Codex-only delivery restriction',
    leadRefusal !== null && /supports only Codex/.test(leadRefusal.message),
    leadRefusal?.message,
  );
  const leadTask = 'std-lead-t20261101-000007';
  let leadPlan;
  try {
    planParticipant(harness.home, 'orchestrator', {
      turns: [{ do: [{ tool: 'promptobus_task', args: { task: leadTask } }] }],
    });
    leadPlan = await lead(host, {
      task: leadTask,
      brief: roleBrief,
      permissionMode: 'full-access',
    });
    const leadNative = await waitFor(
      () => {
        const rec = readSession(leadPlan.name, leadPlan.env);
        return rec?.turns >= 1 && rec.busy === false ? rec : null;
      },
      { timeoutMs: 15000 },
    );
    const leadOwner = participantOf(readTask(home, leadTask), 'orchestrator');
    check(
      'standard Codex lead launches and binds orchestrator',
      leadNative?.lastTurn?.status === 'completed' &&
        leadOwner?.metadata?.sessionId === leadNative.threadId &&
        typeof leadOwner?.metadata?.nativeLaunchId === 'string',
    );
  } finally {
    if (leadPlan) {
      if (readSession(leadPlan.name, leadPlan.env)) {
        const stopped = await codexDriver.stop(leadPlan.name);
        check('standard Codex lead stops cleanly', stopped.ok === true, stopped.note);
      }
      if (existsSync(leadPlan.launch.service.credentialFile)) await leadPlan.launch.service.revoke();
    }
    await abortTaskWarden(host, leadTask, options);
    const finalStatus = await workspaceServiceStatus(host, options);
    if (finalStatus.running) {
      const stopped = await stopWorkspaceService(host, options);
      check('final fixture confirms physical exit of its own HTTP owner', stopped.stopped === true);
    }
  }

  // Strict launch policy check across all six roles (worker, teamlead, reviewer, approver, reporter, lead).
  {
    const { STRICT_LAUNCH_POLICY_VERSION } = await import('../dist/host-index.js');
    const strictTrace = [];
    let strictHarnesses = [];
    let strictDecision = { status: 'allowed' };
    const strictRoleHost = Object.create(selectedHost);
    strictRoleHost.selectParticipantContext = (req) => {
      strictTrace.push({ op: 'selectParticipantContext', role: req.role });
      return selectedHost.selectParticipantContext(req);
    };
    strictRoleHost.strictLaunchPolicy = {
      version: STRICT_LAUNCH_POLICY_VERSION,
      resolveHarnesses: async (input) => {
        strictTrace.push({ op: 'resolveHarnesses', ...input });
        return {
          status: 'ready',
          harnesses: strictHarnesses,
          source: 'declared',
          sourcePath: path.join(ws, 'promptobus.json'),
          revision: 'rev-roles-1',
        };
      },
      authorizeLaunch: async (input) => {
        strictTrace.push({ op: 'authorizeLaunch', phase: input.phase, target: input.target, attempt: input.attempt });
        return strictDecision;
      },
      prepareLaunch: async (input) => {
        strictTrace.push({ op: 'prepareLaunch', target: input.target, attempt: input.attempt });
        return {
          status: 'prepared',
          checkout: input.target.cwd,
          attemptId: input.attempt.attemptId,
          selectionRevision: input.attempt.selectionRevision,
          contextRevision: 'ctx-roles-1',
          receiptId: 'rcpt-roles-1',
          managedPaths: [],
        };
      },
    };

    const strictTask = 'strict-roles-t20261101-000008';
    bus(home, { cli: host.version }).createTask({
      id: strictTask,
      title: 'strict all roles',
      owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
    });
    bus(home, { cli: host.version }).assignParticipant(
      strictTask,
      participantRecord('worker:strict-role-piece', {
        harness: 'codex',
        repoAbs,
        worktree: repoAbs,
        started: new Date().toISOString(),
      }),
    );
    sendMessage(home, strictTask, {
      from: 'worker:strict-role-piece',
      to: 'orchestrator',
      type: 'result',
      body: 'worker done',
    });
    bus(home, { cli: host.version }).assignParticipant(
      strictTask,
      participantRecord('reviewer:strict-role-piece', {
        harness: 'codex',
        repoAbs,
        reviewAssignedAt: new Date().toISOString(),
      }),
    );
    sendMessage(home, strictTask, {
      from: 'reviewer:strict-role-piece',
      to: 'orchestrator',
      type: 'result',
      body: 'review done',
    });

    const launchCountBefore = launches.length;
    const priorClaudeSid = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = 'fixture-root-owner';
    try {
      const roleRuns = [
        [
          'worker',
          () =>
            spawn(strictRoleHost, {
              repo: 'role-review',
              brief: roleBrief,
              task: strictTask,
              worker: 'w2',
              contextPurpose: 'technical',
            }),
        ],
        [
          'teamlead',
          () =>
            spawn(strictRoleHost, {
              teamlead: true,
              task: strictTask,
              brief: roleBrief,
              slug: 'tl2',
              contextPurpose: 'technical',
            }),
        ],
        ['reviewer', () => review(strictRoleHost, { target: repoAbs, task: strictTask, contextPurpose: 'technical' })],
        [
          'approver',
          () => approverLift(strictRoleHost, { target: repoAbs, task: strictTask, contextPurpose: 'technical' }),
        ],
        ['reporter', () => report(strictRoleHost, { task: strictTask, contextPurpose: 'technical' })],
        [
          'lead',
          () => lead(strictRoleHost, { brief: roleBrief, permissionMode: 'full-access', contextPurpose: 'technical' }),
        ],
      ];

      // With tools: [], every role refuses before selector, prepareLaunch, and driver spawn.
      strictHarnesses = [];
      for (const [roleName, fn] of roleRuns) {
        strictTrace.length = 0;
        let refused = null;
        try {
          await fn();
        } catch (err) {
          refused = err;
        }
        check(
          `strict launch refusal with tools: [] blocks ${roleName} before selector and driver`,
          !!refused && strictTrace.every((e) => e.op === 'resolveHarnesses') && launches.length === launchCountBefore,
          JSON.stringify({ roleName, msg: refused?.message, strictTrace }),
        );
      }

      // With tools: ['claude'], lead refuses before selector (Codex-only restriction).
      strictHarnesses = ['claude'];
      strictTrace.length = 0;
      let leadClaudeErr = null;
      try {
        await lead(strictRoleHost, {
          brief: roleBrief,
          permissionMode: 'full-access',
          contextPurpose: 'technical',
          dryRun: true,
        });
      } catch (err) {
        leadClaudeErr = err;
      }
      check(
        'strict lead refuses before selector when codex is absent from resolveHarnesses',
        !!leadClaudeErr && strictTrace.every((e) => e.op === 'resolveHarnesses'),
        JSON.stringify({ msg: leadClaudeErr?.message, strictTrace }),
      );

      // With tools: ['codex'] and empty --harness, teamlead, reporter and lead auto-select codex before selector.
      strictHarnesses = ['codex'];
      strictDecision = { status: 'allowed' };
      for (const [roleName, fn] of [
        [
          'teamlead',
          () =>
            spawn(strictRoleHost, {
              teamlead: true,
              task: strictTask,
              brief: roleBrief,
              slug: 'tl3',
              contextPurpose: 'technical',
              dryRun: true,
            }),
        ],
        ['reporter', () => report(strictRoleHost, { task: strictTask, contextPurpose: 'technical', dryRun: true })],
        [
          'lead',
          () =>
            lead(strictRoleHost, {
              brief: roleBrief,
              permissionMode: 'full-access',
              contextPurpose: 'technical',
              dryRun: true,
            }),
        ],
      ]) {
        strictTrace.length = 0;
        const plan = await fn();
        check(
          `strict ${roleName} auto-selects sole codex with empty --harness before selector`,
          plan.driver.id === 'codex' &&
            strictTrace[0]?.op === 'resolveHarnesses' &&
            strictTrace[1]?.op === 'authorizeLaunch' &&
            strictTrace[1]?.target?.harness === 'codex' &&
            strictTrace[2]?.op === 'selectParticipantContext' &&
            !strictTrace.some((e) => e.op === 'prepareLaunch'),
          JSON.stringify({ roleName, strictTrace }),
        );
      }

      // Real reporter launch passes exact same HostLaunchAttempt to prepareLaunch.
      strictTrace.length = 0;
      let liveStrictReporter;
      try {
        planParticipant(harness.home, 'reporter', {
          turns: [{ do: [{ tool: 'promptobus_task', args: { task: strictTask } }] }],
        });
        liveStrictReporter = await report(strictRoleHost, { task: strictTask, contextPurpose: 'technical' });
        const pre = strictTrace.find((e) => e.op === 'authorizeLaunch');
        const prep = strictTrace.find((e) => e.op === 'prepareLaunch');
        check(
          'strict live reporter passes same HostLaunchAttempt from preflight to prepareLaunch',
          !!pre &&
            !!prep &&
            prep.attempt.attemptId === pre.attempt.attemptId &&
            prep.attempt.selectionRevision === pre.attempt.selectionRevision &&
            prep.attempt.requestedCwd === pre.attempt.requestedCwd &&
            prep.target.cwd === liveStrictReporter.root,
          JSON.stringify({ pre, prep }),
        );
      } finally {
        if (liveStrictReporter) {
          if (readSession(liveStrictReporter.name, liveStrictReporter.env)) {
            await codexDriver.stop(liveStrictReporter.name);
          }
          if (existsSync(liveStrictReporter.launch.service.credentialFile)) {
            await liveStrictReporter.launch.service.revoke();
          }
        }
        await abortTaskWarden(host, strictTask, options);
        const strictService = await workspaceServiceStatus(host, options);
        if (strictService.running) await stopWorkspaceService(host, options);
      }

      // PB-203 live strict launch checks: blockedOptional, private Codex home layer, Cursor point-wise excludes, and pre-write refusal with 0 spawns.
      {
        const { ws: pb203Ws, repoAbs: pb203Repo } = buildWorkspace(scratch, {
          repo: 'pb203-live',
          tools: ['codex', 'cursor'],
        });
        const pb203Home = path.join(pb203Ws, '.promptobus');
        const pb203Skill = path.join(scratch, 'pb203-skill');
        mkdirSync(pb203Skill, { recursive: true });
        writeFileSync(path.join(pb203Skill, 'SKILL.md'), '# PB203 SKILL\n');
        writeFileSync(path.join(pb203Repo, 'AGENTS.md'), 'Repo rules for pb203.\n');
        writeFileSync(path.join(pb203Repo, 'src.txt'), 'tracked line\n');
        const userCodex = path.join(pb203Repo, '.codex', 'user-note.md');
        const userCursor = path.join(pb203Repo, '.cursor', 'rules', 'user.mdc');
        mkdirSync(path.dirname(userCodex), { recursive: true });
        mkdirSync(path.dirname(userCursor), { recursive: true });
        writeFileSync(userCodex, 'user codex keep\n');
        writeFileSync(userCursor, 'user cursor keep\n');
        chmodSync(userCursor, 0o640);
        const pb203Git = (...args) => {
          const r = spawnSync('git', ['-C', pb203Repo, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args], {
            encoding: 'utf8',
          });
          if (r.status !== 0) throw new Error(r.stderr || r.stdout);
          return r.stdout.trim();
        };
        pb203Git('add', 'src.txt', 'AGENTS.md');
        pb203Git('commit', '-m', 'pb203 commit');
        writeFileSync(path.join(pb203Repo, 'src.txt'), 'tracked diff for review\n');

        let pb203Harness = 'codex';
        let pb203Blocked = [{ resource: 'optional-telemetry', code: 'opt-skipped', detail: 'skipped optional' }];
        let pb203Managed = [];
        let pb203OnPrepare = null;
        const pb203Base = createStandaloneHost({ cwd: pb203Ws, extraEnv });
        const pb203Host = Object.create(pb203Base);
        pb203Host.selectParticipantContext = ({ task }) => ({
          rules: [
            { path: path.join(pb203Ws, 'AGENTS.md'), reason: 'Workspace rule' },
            { path: path.join(pb203Repo, 'AGENTS.md'), reason: 'Repository rule' },
          ],
          skills: (task.context?.skills ?? []).map((entry) => ({ ...entry, root: pb203Skill })),
          resources: [],
        });
        pb203Host.strictLaunchPolicy = {
          version: STRICT_LAUNCH_POLICY_VERSION,
          resolveHarnesses: () => ({
            status: 'ready',
            harnesses: [pb203Harness],
            source: 'declared',
            sourcePath: path.join(pb203Ws, 'promptobus.json'),
            revision: 'pb203-rev',
          }),
          authorizeLaunch: () => ({ status: 'allowed' }),
          prepareLaunch: async ({ target, attempt }) => {
            const extra = pb203OnPrepare ? await pb203OnPrepare(target.cwd) : null;
            return {
              status: 'prepared',
              attemptId: attempt.attemptId,
              selectionRevision: attempt.selectionRevision,
              contextRevision: 'pb203-ctx',
              receiptId: 'pb203-rcpt',
              checkout: target.cwd,
              managedPaths: typeof pb203Managed === 'function' ? pb203Managed(target.cwd) : pb203Managed,
              blockedOptional: pb203Blocked,
              ...(extra ?? {}),
            };
          },
        };

        const pb203Task = 'pb203-live-t20261101-000011';
        bus(pb203Home, { cli: pb203Base.version }).createTask({
          id: pb203Task,
          title: 'pb203 live shared launch',
          owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
        });
        const pb203Brief = path.join(pb203Ws, 'pb203-brief.md');
        writeFileSync(pb203Brief, '# PB203 task brief\n');
        const pb203Sel = {
          contextPurpose: 'technical',
          contextDeclaration: { skills: [{ name: 'selected-procedure', reason: 'Strict shared test' }], resources: [] },
        };

        // Live strict Codex worker + isolated reviewer + approver.
        const pb203Options = { env: { ...process.env, ...extraEnv }, cwd: pb203Ws };
        let liveCodexWorker;
        let liveCodexReviewer;
        let liveCodexApprover;
        try {
          planParticipant(harness.home, 'worker:pb203w1', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203Task } }] }],
          });
          const codexWorkerOut = await capture(async () => {
            liveCodexWorker = await spawn(pb203Host, {
              repo: 'pb203-live',
              brief: pb203Brief,
              task: pb203Task,
              worker: 'pb203w1',
              harness: 'codex',
              ...pb203Sel,
            });
          });
          check(
            'PB-203 live Codex worker prints blockedOptional and isolates .codex into private home',
            /skipped optional resource optional-telemetry \(opt-skipped\): skipped optional/.test(codexWorkerOut) &&
              !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', '.gitignore')) &&
              !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', 'hooks.json')) &&
              !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', 'skills')) &&
              statSync(path.join(liveCodexWorker.launch.codexHome, 'hooks.json')).isFile() &&
              statSync(
                path.join(liveCodexWorker.launch.codexHome, 'skills', 'selected-procedure', 'SKILL.md'),
              ).isFile(),
            codexWorkerOut,
          );

          // Isolated Codex reviewer leaves clone clean.
          planParticipant(harness.home, 'reviewer:pb203-live', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203Task } }] }],
          });
          liveCodexReviewer = await review(pb203Host, {
            target: pb203Repo,
            task: pb203Task,
            harness: 'codex',
            ...pb203Sel,
          });
          sendMessage(pb203Home, pb203Task, {
            from: liveCodexReviewer.address,
            to: 'orchestrator',
            type: 'result',
            body: 'pb203 codex review result',
          });
          check(
            'PB-203 live Codex reviewer preserves neighbor user files and isolated private catalog',
            readFileSync(userCodex, 'utf8') === 'user codex keep\n' &&
              readFileSync(userCursor, 'utf8') === 'user cursor keep\n' &&
              statSync(path.join(liveCodexReviewer.launch.codexHome, 'hooks.json')).isFile(),
          );

          // Live Codex approver in shared repo isolates .codex into private home.
          bus(pb203Home, { cli: pb203Base.version }).assignParticipant(
            pb203Task,
            participantRecord('worker:pb203-live', {
              harness: 'codex',
              repoAbs: pb203Repo,
              worktree: pb203Repo,
              started: new Date().toISOString(),
            }),
          );
          sendMessage(pb203Home, pb203Task, {
            from: 'worker:pb203-live',
            to: 'orchestrator',
            type: 'result',
            body: 'pb203 worker done',
          });
          planParticipant(harness.home, 'approver:pb203-live', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203Task } }] }],
          });
          liveCodexApprover = await approverLift(pb203Host, {
            target: pb203Repo,
            task: pb203Task,
            harness: 'codex',
            ...pb203Sel,
          });
          check(
            'PB-203 live Codex approver writes private home resources without .codex checkout pollution',
            !existsSync(path.join(liveCodexApprover.worktreePath, '.codex', '.gitignore')) &&
              !existsSync(path.join(liveCodexApprover.worktreePath, '.codex', 'hooks.json')) &&
              statSync(path.join(liveCodexApprover.launch.codexHome, 'hooks.json')).isFile(),
          );
        } finally {
          for (const live of [liveCodexApprover, liveCodexReviewer, liveCodexWorker]) {
            if (!live) continue;
            if (readSession(live.name, live.env)) await codexDriver.stop(live.name);
            if (live.launch?.service?.credentialFile && existsSync(live.launch.service.credentialFile)) {
              await live.launch.service.revoke();
            }
          }
          await abortTaskWarden(pb203Base, pb203Task, pb203Options);
          const pbCodexSvc = await workspaceServiceStatus(pb203Base, pb203Options);
          if (pbCodexSvc.running) await stopWorkspaceService(pb203Base, pb203Options);
        }

        // Refusal before write + live shared-checkout Cursor worker/reviewer with clean workspace service.
        const originalCursorSpawn = cursorDriver.spawn;
        const cursorLaunches = [];
        cursorDriver.spawn = async (launch, runtime) => {
          cursorLaunches.push({ launch, runtime });
          return originalCursorSpawn(launch, runtime);
        };
        const curBinDir = path.join(scratch, 'pb203-cursor-bin');
        const cursorHarness = await installCursorHarness({ binDir: curBinDir, bundledRuntime: true });
        resetCliCaches();
        const { ws: pb203CurWs, repoAbs: pb203CurRepo } = buildWorkspace(scratch, {
          repo: 'pb203-cur-live',
          tools: ['codex', 'cursor'],
        });
        const pb203CurHome = path.join(pb203CurWs, '.promptobus');
        writeFileSync(path.join(pb203CurRepo, 'AGENTS.md'), 'Repo rules for pb203 cursor.\n');
        writeFileSync(path.join(pb203CurRepo, 'src.txt'), 'tracked cursor line\n');
        const userCurClone = path.join(pb203CurRepo, '.cursor', 'rules', 'user.mdc');
        mkdirSync(path.dirname(userCurClone), { recursive: true });
        writeFileSync(userCurClone, 'user cursor keep\n');
        chmodSync(userCurClone, 0o640);
        const curGit = (...args) => {
          const r = spawnSync(
            'git',
            ['-C', pb203CurRepo, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args],
            {
              encoding: 'utf8',
            },
          );
          if (r.status !== 0) throw new Error(r.stderr || r.stdout);
          return r.stdout.trim();
        };
        curGit('add', 'src.txt', 'AGENTS.md');
        curGit('commit', '-m', 'pb203 cursor commit');
        writeFileSync(path.join(pb203CurRepo, 'src.txt'), 'tracked cursor diff for review\n');
        const pb203CurOptions = { cwd: pb203CurWs };
        const pb203CurBase = createStandaloneHost({ cwd: pb203CurWs });
        const pb203CurHost = Object.create(pb203CurBase);
        pb203CurHost.selectParticipantContext = ({ task }) => ({
          rules: [
            { path: path.join(pb203CurWs, 'AGENTS.md'), reason: 'Workspace rule' },
            { path: path.join(pb203CurRepo, 'AGENTS.md'), reason: 'Repository rule' },
          ],
          skills: (task.context?.skills ?? []).map((entry) => ({ ...entry, root: pb203Skill })),
          resources: [],
        });
        pb203Harness = 'cursor';
        pb203Blocked = [{ resource: 'opt-cursor', code: 'blocked-opt', detail: 'cursor optional blocked' }];
        pb203CurHost.strictLaunchPolicy = pb203Host.strictLaunchPolicy;
        const pb203CurTask = 'pb203-cur-t20261101-000012';
        bus(pb203CurHome, { cli: pb203CurBase.version }).createTask({
          id: pb203CurTask,
          title: 'pb203 cursor live shared launch',
          owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
        });
        const pb203CurBrief = path.join(pb203CurWs, 'pb203-cur-brief.md');
        writeFileSync(pb203CurBrief, '# PB203 cursor brief\n');
        try {
          const spawnsCodexBefore = launches.length;
          const spawnsCursorBefore = cursorLaunches.length;
          pb203Managed = (dir) => [path.join(dir, '.cursor', 'hooks.json')];
          let refusedCursor = null;
          try {
            await spawn(pb203CurHost, {
              repo: 'pb203-cur-live',
              brief: pb203CurBrief,
              task: pb203CurTask,
              worker: 'pb203cur-refuse',
              harness: 'cursor',
              ...pb203Sel,
            });
          } catch (err) {
            refusedCursor = err;
          }
          check(
            'PB-203 live strict Cursor refuses managedPaths collision before write with 0 spawns',
            !!refusedCursor &&
              /managed path|overlap|collision/i.test(refusedCursor.message) &&
              launches.length === spawnsCodexBefore &&
              cursorLaunches.length === spawnsCursorBefore,
            JSON.stringify({ msg: refusedCursor?.message }),
          );

          // Live strict Cursor worker + reviewer with clean point-wise info/exclude and intact neighbor files.
          pb203Managed = [];
          const swappedTarget = path.join(scratch, 'pb203-swapped-target');
          mkdirSync(swappedTarget, { recursive: true });
          pb203OnPrepare = (dir) => {
            mkdirSync(path.dirname(path.join(dir, '.cursor')), { recursive: true });
            symlinkSync(swappedTarget, path.join(dir, '.cursor'));
          };
          let swapErr = null;
          try {
            await spawn(pb203CurHost, {
              repo: 'pb203-cur-live',
              brief: pb203CurBrief,
              task: pb203CurTask,
              worker: 'pb203cur-swap',
              harness: 'cursor',
              ...pb203Sel,
            });
          } catch (err) {
            swapErr = err;
          }
          check(
            'PB-203 live strict Cursor refuses symlinked .cursor created at prepare with 0 writes and 0 spawns',
            !!swapErr &&
              /symbolic link|symlink/i.test(swapErr.message) &&
              readdirSync(swappedTarget).length === 0 &&
              cursorLaunches.length === spawnsCursorBefore,
            JSON.stringify({ msg: swapErr?.message }),
          );

          pb203OnPrepare = (dir) => {
            const wtUserCursor = path.join(dir, '.cursor', 'rules', 'user.mdc');
            mkdirSync(path.dirname(wtUserCursor), { recursive: true });
            writeFileSync(wtUserCursor, 'user cursor keep\n');
            chmodSync(wtUserCursor, 0o640);
          };
          planCursorParticipant(cursorHarness.home, 'worker:pb203curw', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203CurTask } }] }],
          });
          const liveCursorWorker = await spawn(pb203CurHost, {
            repo: 'pb203-cur-live',
            brief: pb203CurBrief,
            task: pb203CurTask,
            worker: 'pb203curw',
            harness: 'cursor',
            ...pb203Sel,
          });
          const wtCursorStatus = spawnSync(
            'git',
            ['-C', liveCursorWorker.worktreePath, 'status', '--porcelain', '--untracked-files=all'],
            { encoding: 'utf8' },
          );
          const wtExcludeCheck = spawnSync(
            'git',
            ['-C', liveCursorWorker.worktreePath, 'check-ignore', '-v', '--', '.cursor/hooks.json'],
            { encoding: 'utf8' },
          );
          const wtNeighborCheck = spawnSync(
            'git',
            ['-C', liveCursorWorker.worktreePath, 'check-ignore', '-v', '--', '.cursor/rules/user.mdc'],
            { encoding: 'utf8' },
          );
          check(
            'PB-203 live Cursor worker omits .cursor/.gitignore and leaves neighbor visible via point-wise info/exclude',
            !existsSync(path.join(liveCursorWorker.worktreePath, '.cursor', '.gitignore')) &&
              wtExcludeCheck.status === 0 &&
              wtNeighborCheck.status === 1 &&
              wtCursorStatus.stdout.includes('?? .cursor/rules/user.mdc') &&
              readFileSync(path.join(liveCursorWorker.worktreePath, '.cursor', 'rules', 'user.mdc'), 'utf8') ===
                'user cursor keep\n' &&
              (statSync(path.join(liveCursorWorker.worktreePath, '.cursor', 'rules', 'user.mdc')).mode & 0o777) ===
                0o640,
            wtCursorStatus.stdout,
          );
          await cursorDriver.stop(liveCursorWorker.name);
          if (
            liveCursorWorker.launch?.service?.credentialFile &&
            existsSync(liveCursorWorker.launch.service.credentialFile)
          ) {
            await liveCursorWorker.launch.service.revoke();
          }

          pb203OnPrepare = null;
          planCursorParticipant(cursorHarness.home, 'reviewer:pb203-cur-live', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203CurTask } }] }],
          });
          const liveCursorReviewer = await review(pb203CurHost, {
            target: pb203CurRepo,
            task: pb203CurTask,
            harness: 'cursor',
            ...pb203Sel,
          });
          check(
            'PB-203 live Cursor reviewer leaves clone .cursor untouched',
            readFileSync(userCurClone, 'utf8') === 'user cursor keep\n' &&
              !existsSync(path.join(pb203CurRepo, '.cursor', 'hooks.json')),
          );
          await cursorDriver.stop(liveCursorReviewer.name);
          if (
            liveCursorReviewer.launch?.service?.credentialFile &&
            existsSync(liveCursorReviewer.launch.service.credentialFile)
          ) {
            await liveCursorReviewer.launch.service.revoke();
          }

          bus(pb203CurHome, { cli: pb203CurBase.version }).assignParticipant(
            pb203CurTask,
            participantRecord('worker:pb203-cur-live', {
              harness: 'cursor',
              repoAbs: pb203CurRepo,
              worktree: pb203CurRepo,
              started: new Date().toISOString(),
            }),
          );
          sendMessage(pb203CurHome, pb203CurTask, {
            from: 'worker:pb203-cur-live',
            to: 'orchestrator',
            type: 'result',
            body: 'pb203 cursor worker done',
          });
          sendMessage(pb203CurHome, pb203CurTask, {
            from: liveCursorReviewer.address,
            to: 'orchestrator',
            type: 'result',
            body: 'pb203 cursor review result',
          });
          planCursorParticipant(cursorHarness.home, 'approver:pb203-cur-live', {
            turns: [{ do: [{ tool: 'promptobus_task', args: { task: pb203CurTask } }] }],
          });
          const liveCursorApprover = await approverLift(pb203CurHost, {
            target: pb203CurRepo,
            task: pb203CurTask,
            harness: 'cursor',
            ...pb203Sel,
          });
          const appExclude = spawnSync(
            'git',
            ['-C', liveCursorApprover.worktreePath, 'check-ignore', '-v', '--', '.cursor/hooks.json'],
            { encoding: 'utf8' },
          );
          check(
            'PB-203 live Cursor approver isolates with point-wise info/exclude and no .cursor/.gitignore',
            !existsSync(path.join(liveCursorApprover.worktreePath, '.cursor', '.gitignore')) && appExclude.status === 0,
            appExclude.stderr,
          );
          await cursorDriver.stop(liveCursorApprover.name);
          if (
            liveCursorApprover.launch?.service?.credentialFile &&
            existsSync(liveCursorApprover.launch.service.credentialFile)
          ) {
            await liveCursorApprover.launch.service.revoke();
          }
        } finally {
          cursorDriver.spawn = originalCursorSpawn;
          await abortTaskWarden(pb203CurBase, pb203CurTask, pb203CurOptions);
          const pbSvc = await workspaceServiceStatus(pb203CurBase, pb203CurOptions);
          if (pbSvc.running) await stopWorkspaceService(pb203CurBase, pb203CurOptions);
          cursorHarness.restore();
          resetCliCaches();
        }
      }
    } finally {
      if (priorClaudeSid === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = priorClaudeSid;
    }
  }
} finally {
  codexDriver.spawn = originalSpawn;
  if (priorOwner === undefined) delete process.env.PROMPTOBUS_CODEX_OWNER_HOME;
  else process.env.PROMPTOBUS_CODEX_OWNER_HOME = priorOwner;
  harness.restore();
}
