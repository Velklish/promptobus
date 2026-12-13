import './home.mjs';
import { seedDriver } from './routing-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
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
import { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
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
import {
  bus,
  glanceInbox,
  participantOf,
  participantRecord,
  readTask,
  sendMessage,
  writeJsonAtomic,
} from '../lib/store.js';
import { readPrivate, servicePaths } from '../lib/service-state.js';
import { registerServiceClient, revokeServiceClient } from '../lib/service-client.js';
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
    assert.ok(
      record.threadId === null &&
        record.launchId === launch.service.launchId &&
        record.ref === runtime.ref &&
        participant?.metadata.sessionRecord === file &&
        participant.metadata.nativeLaunchId === record.launchId &&
        !participant.metadata.sessionId,
      `${observedRole} publishes its exact pending native record and generation before strict service bind` +
        ': ' +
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
    assert.ok(
      launch.serviceFiles.roots.every((file) => existsSync(file)) &&
        canonical.every((file) => realpathSync(file) === file) &&
        canonical.some(
          (file) =>
            file.endsWith(path.join('selected-procedure', 'SKILL.md')) && readFileSync(file, 'utf8') === skillText,
        ),
      'cold Codex review materializes future copied roots and canonical files before provider start',
    );
    assert.ok(
      typeof launch.mcpConfig.mcpServers.promptobus.url === 'string' &&
        typeof launch.mcpConfig.mcpServers.reviewer_files.url === 'string' &&
        launch.mcpConfig.mcpServers.promptobus.command === undefined,
      'the same final Codex review plan carries owned HTTP descriptors before provider start',
    );
  }
  return originalSpawn(launch, runtime);
};

async function withMcpSession(url, token, name, exercise) {
  const protocolVersion = '2025-06-18';
  let session,
    sequence = 0;
  const headers = { authorization: `Bearer ${token}` };
  const rpc = async (method, params, notify = false) => {
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++sequence }), method, params }),
    });
    session = response.headers.get('mcp-session-id') ?? session;
    if (session) Object.assign(headers, { 'mcp-session-id': session, 'mcp-protocol-version': protocolVersion });
    return { status: response.status, text: await response.text() };
  };
  try {
    const init = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name, version: '1' } });
    assert.equal(init.status, 200, init.text);
    assert.ok(session, 'MCP initialization did not issue a session');
    const notification = await rpc('notifications/initialized', {}, true);
    assert.equal(notification.status, 202, notification.text);
    return await exercise((params) => rpc('tools/call', params));
  } finally {
    if (session) {
      const close = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(5000), headers });
      assert.ok(close.ok || [401, 404].includes(close.status), `MCP close: ${close.status}`);
    }
  }
}
async function readGrantedFile(plan, nativeId, copied) {
  const server = plan.launch.mcpConfig.mcpServers.reviewer_files;
  return withMcpSession(server.url, plan.env[server.bearer_token_env_var], 'managed-role-fixture', async (call) => {
    for (const [file, expected, denied] of [
      [copied, /MANAGED_REVIEW_SKILL/, false],
      [outside, /outside/, true],
    ]) {
      const { status, text } = await call({
        name: 'read_file',
        arguments: { path: file },
        _meta: { threadId: nativeId },
      });
      assert.equal(status, 200, text);
      const body = JSON.parse(text);
      if (denied) assert.equal(body.result?.isError, true, text);
      else assert.ok(!body.result?.isError, text);
      assert.match(JSON.stringify(body), expected);
    }
  });
}

function taskTurn(task) {
  return { turns: [{ do: [{ tool: 'promptobus_task', args: { task } }] }] };
}
async function assertCompleted(plan, task, address = plan.address, taskHome = home) {
  const native = await waitFor(
    () => {
      const session = readSession(plan.name, plan.env);
      return session?.turns >= 1 && session.busy === false ? session : null;
    },
    { timeoutMs: 15000 },
  );
  const { metadata } = participantOf(readTask(taskHome, task), address);
  assert.equal(native?.lastTurn?.status, 'completed', address);
  assert.equal(metadata.sessionId, native.threadId, address);
  assert.equal(typeof metadata.nativeLaunchId, 'string', address);
  return native;
}
function commitFixture(repo, message) {
  for (const args of [
    ['add', 'src.txt', 'AGENTS.md'],
    ['commit', '-m', message],
  ]) {
    const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
}
function selectContext(workspace, repo, skill) {
  return ({ task }) => ({
    rules: [
      { path: path.join(workspace, 'AGENTS.md'), reason: 'Workspace rule' },
      { path: path.join(repo, 'AGENTS.md'), reason: 'Repository rule' },
    ],
    skills: (task.context?.skills ?? []).map((entry) => ({ ...entry, root: skill })),
    resources: [],
  });
}
async function retireCodex(...runs) {
  for (const live of runs) {
    if (!live) continue;
    if (readSession(live.name, live.env)) await codexDriver.stop(live.name);
    if (live.launch?.service?.credentialFile && existsSync(live.launch.service.credentialFile))
      await live.launch.service.revoke();
  }
}
try {
  for (const role of ['reviewer', 'reporter']) {
    await test(`Cold Codex ${role} publishes one native generation before HTTP access and retires its owner`, async () => {
      observedRole = role;
      const task = `${role}-cold-t20261101-000001`,
        address = role === 'reviewer' ? 'reviewer:role-review' : 'reporter';
      bus(home, { cli: host.version }).createTask({
        id: task,
        title: `cold managed ${role}`,
        owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
      });
      planParticipant(harness.home, address, taskTurn(task));
      try {
        const plan =
          role === 'reviewer'
            ? await review(selectedHost, { target: repoAbs, task, harness: 'codex', ...selected })
            : await report(host, { task, harness: 'codex' });
        const native = await assertCompleted(plan, task, address);
        const participant = participantOf(readTask(home, task), address),
          grant = readPrivate(plan.launch.service.credentialFile);
        assert.ok(
          participant.metadata.sessionRecord === plan.launch.sessionRecord &&
            participant.metadata.nativeLaunchId === native.launchId &&
            native.launchId === plan.launch.service.launchId &&
            grant.nativeBinding.kind === 'codex' &&
            grant.nativeBinding.threadId === native.threadId &&
            grant.lifetime.kind === 'managed' &&
            grant.lifetime.record === plan.launch.sessionRecord,
          `${role} keeps the actual native thread, record pointer and reserved generation in one owned launch`,
        );
        assert.ok(
          native.nativeAdmission?.harness === 'codex' &&
            native.nativeAdmission.nativeId === native.threadId &&
            native.nativeAdmission.nativeStore === realpathSync(native.codexHome) &&
            native.nativeAdmission.process.pid === native.appPid &&
            !!native.nativeAdmission.process.birth &&
            native.nativeAdmissionEvidence?.kind === 'codex-thread-api' &&
            native.nativeAdmissionEvidence.method === 'thread/start' &&
            native.nativeAdmission.nativeStore !== native.authOwnerHome,
          `${role} publishes actual owned API provenance without waiting for a first-turn rollout`,
        );
        const trace = readTrace(harness.home, address);
        assert.ok(
          trace.some(
            (entry) =>
              entry.kind === 'tool' && entry.tool === 'promptobus_task' && !entry.isError && entry.text.includes(task),
          ),
          `${role} first task read crosses real HTTP with its actual native authority` +
            ': ' +
            JSON.stringify(trace.filter((entry) => ['tool', 'action-failed'].includes(entry.kind))),
        );
        const config = readFileSync(path.join(native.codexHome, 'config.toml'), 'utf8');
        assert.ok(config.includes(plan.launch.mcpConfig.mcpServers.promptobus.url), 'missing managed URL');
        assert.ok(!config.includes(plan.env.PROMPTOBUS_CLIENT_TOKEN), 'provider config contains bearer bytes');
        if (role === 'reviewer')
          await readGrantedFile(
            plan,
            native.threadId,
            path.join(native.cwd, '.codex', 'skills', 'selected-procedure', 'SKILL.md'),
          );
      } finally {
        for (const { launch, runtime } of launches.splice(0)) {
          if (readSession(runtime.ref, runtime.env)) {
            const stopped = await codexDriver.stop(runtime.ref);
            assert.equal(
              stopped.ok,
              true,
              `${role} fixture confirms native cleanup before retiring its owned service` + ': ' + stopped.note,
            );
          }
          if (existsSync(launch.service.credentialFile)) await launch.service.revoke();
        }
        await abortTaskWarden(host, task, options);
        const status = await workspaceServiceStatus(host, options);
        if (status.running) {
          const stopped = await stopWorkspaceService(host, options);
          assert.equal(stopped.stopped, true, `${role} fixture confirms physical exit of its own HTTP owner`);
        }
      }
    });
  }

  let codexSpawns = 0;
  codexDriver.spawn = (...args) => {
    codexSpawns++;
    return originalSpawn(...args);
  };
  const { repoAbs: roleRepoAbs } = buildWorkspace(path.join(scratch, 'extra'), {
    repo: 'extra-role-repo',
    root: ws,
    tools: ['codex'],
  });
  const roleBrief = path.join(scratch, 'role-brief.md');
  writeFileSync(roleBrief, '# Role lift brief\nVerify standard role launch.\n');

  const fakeCounts = { prepare: 0, spawn: 0 };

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
    spawn: async (_launch, runtime) => {
      fakeCounts.spawn += 1;

      runtime.persist('fake-sess', 'alive', 'fake-sess-full');
      return { output: 'ok', session: 'fake-sess', seen: {} };
    },
  };

  REGISTRY.drivers['fake-role'] = fakeDriver;
  seedDriver('fake-role', fakeDriver.options.defaultModel);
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
      await test(`Eligibility for ${role} follows its ${flag} capability`, async () => {
        fakeDriver.capabilities[flag] = true;
        assert.ok(
          eligibleHarnessesForRole(capHost, role).includes('fake-role'),
          `eligibleHarnessesForRole includes fake-role when ${flag} is enabled`,
        );
        fakeDriver.capabilities[flag] = false;
        assert.ok(
          !eligibleHarnessesForRole(capHost, role).includes('fake-role'),
          `eligibleHarnessesForRole excludes fake-role when ${flag} is disabled`,
        );
        fakeDriver.capabilities[flag] = true;
      });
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

    const snapshot = () => ({
      counts: { ...fakeCounts },
      tasks: readdirSync(path.join(home, 'tasks')).sort(),
      journals: [refusedTask, reviewTask].map((id) => readFileSync(path.join(home, 'tasks', id, 'task.json'), 'utf8')),
    });
    const common = { task: refusedTask, harness: 'fake-role', tool: fakeTool, allowPayg: true };
    const calls = {
      worker: () => spawn(fakeHost, { ...common, repo: 'extra-role-repo', brief: roleBrief }),
      teamlead: () => spawn(fakeHost, { ...common, teamlead: true, brief: roleBrief, slug: 'fake-tl' }),
      reviewer: () => review(fakeHost, { ...common, target: fakeReviewRepo }),
      approver: () => approverLift(fakeHost, { ...common, target: fakeReviewRepo, task: reviewTask }),
      reporter: () => report(fakeHost, common),
    };
    for (const [role, capabilities] of Object.entries({
      worker: ['workerLift', 'managedHttp'],
      teamlead: ['teamleadLift', 'managedHttp'],
      reviewer: ['reviewerLift', 'denyTools', 'mcpDenyTools', 'managedHttp'],
      approver: ['approverLift', 'mcpDenyTools', 'managedHttp'],
      reporter: ['reporterLift', 'denyTools', 'mcpDenyTools', 'managedHttp'],
    })) {
      for (const flag of capabilities) {
        await test(`${role} without ${flag} refuses before prepare, spawn or journal writes`, async (t) => {
          const saved = fakeDriver.capabilities[flag];
          t.after(() => {
            fakeDriver.capabilities[flag] = saved;
          });
          fakeDriver.capabilities[flag] = false;
          const before = snapshot();
          await assert.rejects(async () => calls[role]());
          assert.deepEqual(snapshot(), before);
        });
      }
    }

    // Driver launch reservation decision in spawn and review
    for (const reserve of [true, false]) {
      const reserveCalls = [];
      fakeDriver.reservesLaunchId = (role) => {
        reserveCalls.push(role);
        return reserve && (role === 'worker' || role === 'reviewer');
      };
      const suffix = reserve ? 'res' : 'no';
      for (const [role, task, address, launch] of [
        [
          'worker',
          `fake-w-${suffix}-t20261101-000003`,
          `worker:w-${suffix}`,
          (task) =>
            spawn(fakeHost, { ...common, task, repo: 'extra-role-repo', worker: `w-${suffix}`, brief: roleBrief }),
        ],
        [
          'reviewer',
          `fake-r-${suffix}-t20261101-000004`,
          'reviewer:extra-role-repo',
          (task) => review(fakeHost, { ...common, task, target: fakeReviewRepo }),
        ],
      ]) {
        await test(`${role} marks only a reserved generation unlaunched (reservesLaunchId=${reserve})`, async () => {
          reserveCalls.length = 0;
          bus(home, { cli: host.version }).createTask({
            id: task,
            title: `fake ${role} reserve=${reserve}`,
            owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
          });
          await assert.rejects(() => launch(task), { message: 'Invalid native binding' });
          assert.ok(reserveCalls.includes(role));
          const metadata = participantOf(readTask(home, task), address)?.metadata;
          if (reserve) {
            assert.equal(typeof metadata?.nativeLaunchId, 'string');
            assert.equal(metadata.nativeUnlaunched, metadata.nativeLaunchId);
          } else assert.equal(metadata?.nativeLaunchId, undefined);
        });
      }
    }
    delete fakeDriver.reservesLaunchId;
    writeFileSync(dirFile, '');
    await import('node:fs/promises').then((fs) => fs.rm(dirFile, { force: true }));
  } finally {
    delete REGISTRY.drivers['fake-role'];
  }

  await test(`Codex worker stops before the approver binds its own thread`, async () => {
    const stdTask = 'std-roles-t20261101-000005';
    const stdRuns = [];
    try {
      bus(home, { cli: host.version }).createTask({
        id: stdTask,
        title: 'standard worker and approver',
        owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
      });
      planParticipant(harness.home, 'worker:std-w', taskTurn(stdTask));

      const workerPlan = await spawn(host, {
        repo: 'extra-role-repo',
        worker: 'std-w',
        brief: roleBrief,
        task: stdTask,
        harness: 'codex',
      });
      stdRuns.push(workerPlan);
      await assertCompleted(workerPlan, stdTask);

      const workerStop = await codexDriver.stop(workerPlan.name);
      assert.equal(workerStop.ok, true, 'standard Codex worker stops cleanly before approver' + ': ' + workerStop.note);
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
      planParticipant(harness.home, 'approver:extra-role-repo', taskTurn(stdTask));

      const approverPlan = await approverLift(host, {
        target: roleRepoAbs,
        task: stdTask,
        harness: 'codex',
      });
      stdRuns.push(approverPlan);
      await assertCompleted(approverPlan, stdTask);

      const approverStop = await codexDriver.stop(approverPlan.name);
      assert.equal(approverStop.ok, true, 'standard Codex approver stops cleanly' + ': ' + approverStop.note);
      if (existsSync(approverPlan.launch.service.credentialFile)) await approverPlan.launch.service.revoke();
    } finally {
      await retireCodex(...stdRuns);

      await abortTaskWarden(host, stdTask, options);
    }
  });

  await test('Codex teamlead can send to its root as soon as the child grant binds, then retires both wardens', async (t) => {
    const tlRootTask = 'root-t20261101-000006';
    const priorClaudeSession = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = 'fixture-root-owner';
    let tlPlan;
    try {
      bus(home, { cli: host.version }).createTask({
        id: tlRootTask,
        title: 'standard teamlead',
        owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
      });
      planParticipant(harness.home, 'teamlead:std-tl', taskTurn(tlRootTask));

      const body = 'first reply after admission';
      let reply;
      const start = codexDriver.spawn;
      t.mock.method(codexDriver, 'spawn', (launch, runtime) => {
        const realize = launch.service.realize.bind(launch.service);
        launch.service.realize = async (threadId) => {
          const bound = await realize(threadId);
          const server = launch.mcpConfig.mcpServers.promptobus;
          reply = await withMcpSession(server.url, runtime.env[server.bearer_token_env_var], 'first-reply', (call) =>
            call({
              name: 'promptobus_send',
              arguments: { to: 'root:' + tlRootTask, type: 'status', body },
              _meta: { threadId },
            }),
          );
          return bound;
        };
        return start(launch, runtime);
      });
      tlPlan = await spawn(host, {
        teamlead: true,
        task: tlRootTask,
        brief: roleBrief,
        slug: 'std-tl',
        harness: 'codex',
      });
      assert.equal(reply?.status, 200, reply?.text);
      const response = JSON.parse(reply.text);
      assert.ok(response.result && !response.result.isError, reply.text);
      assert.deepEqual(
        glanceInbox(home, tlRootTask, 'orchestrator').map(({ sender, body }) => [sender, body]),
        [['teamlead-std-tl', body]],
      );
      await assertCompleted(tlPlan, tlRootTask);
    } finally {
      if (priorClaudeSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = priorClaudeSession;
      if (tlPlan) {
        if (readSession(tlPlan.name, tlPlan.env)) {
          const stopped = await codexDriver.stop(tlPlan.name);
          assert.equal(stopped.ok, true, 'standard Codex teamlead stops cleanly' + ': ' + stopped.note);
        }
        if (existsSync(tlPlan.launch.service.credentialFile)) await tlPlan.launch.service.revoke();
        await abortTaskWarden(host, tlPlan.childTask, options);
      }
      await abortTaskWarden(host, tlRootTask, options);
    }
  });

  await test(`Lead rejects a driver without shared checkout isolation and binds Codex explicitly`, async () => {
    await assert.rejects(
      () => lead(host, { brief: roleBrief, harness: 'cursor', permissionMode: 'full-access' }),
      /managed root|not supported/,
    );

    const leadTask = 'std-lead-t20261101-000007';
    let leadPlan;
    try {
      planParticipant(harness.home, 'orchestrator', taskTurn(leadTask));

      leadPlan = await lead(host, {
        harness: 'codex',
        task: leadTask,
        brief: roleBrief,
        permissionMode: 'full-access',
      });
      await assertCompleted(leadPlan, leadTask, 'orchestrator');
    } finally {
      if (leadPlan) {
        if (readSession(leadPlan.name, leadPlan.env)) {
          const stopped = await codexDriver.stop(leadPlan.name);
          assert.equal(stopped.ok, true, 'standard Codex lead stops cleanly' + ': ' + stopped.note);
        }
        if (existsSync(leadPlan.launch.service.credentialFile)) await leadPlan.launch.service.revoke();
      }
      await abortTaskWarden(host, leadTask, options);
      const finalStatus = await workspaceServiceStatus(host, options);
      if (finalStatus.running) {
        const stopped = await stopWorkspaceService(host, options);
        assert.equal(stopped.stopped, true, 'final fixture confirms physical exit of its own HTTP owner');
      }
    }
  });

  // Strict launch policy check across all six roles (worker, teamlead, reviewer, approver, reporter, lead).
  {
    const strictTrace = [];
    let strictHarnesses = [];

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
        return { status: 'allowed' };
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

    const launchCountBefore = codexSpawns;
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
        await test(`Strict policy with no tools rejects ${roleName} before context selection`, async () => {
          strictTrace.length = 0;
          await assert.rejects(async () => fn());
          assert.ok(
            strictTrace.every((e) => e.op === 'resolveHarnesses'),
            JSON.stringify(strictTrace),
          );
          assert.equal(codexSpawns, launchCountBefore);
        });
      }

      await test(`Strict lead refuses before selection when no eligible root driver is present`, async () => {
        strictHarnesses = ['cursor'];
        strictTrace.length = 0;
        await assert.rejects(() =>
          lead(strictRoleHost, {
            brief: roleBrief,
            permissionMode: 'full-access',
            contextPurpose: 'technical',
            dryRun: true,
          }),
        );
        assert.ok(
          strictTrace.every((e) => e.op === 'resolveHarnesses'),
          JSON.stringify(strictTrace),
        );
      });

      // With tools: ['codex'] and empty --harness, teamlead, reporter and lead auto-select codex before selector.
      strictHarnesses = ['codex'];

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
        await test(`${roleName} selects the sole eligible Codex before requesting context`, async () => {
          strictTrace.length = 0;
          const plan = await fn();
          assert.ok(
            plan.driver.id === 'codex' &&
              strictTrace[0]?.op === 'resolveHarnesses' &&
              strictTrace[1]?.op === 'authorizeLaunch' &&
              strictTrace[1]?.target?.harness === 'codex' &&
              strictTrace[2]?.op === 'selectParticipantContext' &&
              !strictTrace.some((e) => e.op === 'prepareLaunch'),
            `strict ${roleName} auto-selects sole codex with empty --harness before selector` +
              ': ' +
              JSON.stringify({ roleName, strictTrace }),
          );
        });
      }

      // Real reporter launch passes exact same HostLaunchAttempt to prepareLaunch.
      await test(`Live reporter preparation receives the same attempt as preflight`, async () => {
        strictTrace.length = 0;
        let liveStrictReporter;
        try {
          planParticipant(harness.home, 'reporter', taskTurn(strictTask));

          liveStrictReporter = await report(strictRoleHost, { task: strictTask, contextPurpose: 'technical' });
          const pre = strictTrace.find((e) => e.op === 'authorizeLaunch');
          const prep = strictTrace.find((e) => e.op === 'prepareLaunch');
          assert.ok(
            !!pre &&
              !!prep &&
              prep.attempt.attemptId === pre.attempt.attemptId &&
              prep.attempt.selectionRevision === pre.attempt.selectionRevision &&
              prep.attempt.requestedCwd === pre.attempt.requestedCwd &&
              prep.target.cwd === liveStrictReporter.root,
            'strict live reporter passes same HostLaunchAttempt from preflight to prepareLaunch' +
              ': ' +
              JSON.stringify({ pre, prep }),
          );
        } finally {
          await retireCodex(liveStrictReporter);
          await abortTaskWarden(host, strictTask, options);
          const strictService = await workspaceServiceStatus(host, options);
          if (strictService.running) await stopWorkspaceService(host, options);
        }
      });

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
        commitFixture(pb203Repo, 'pb203 commit');

        writeFileSync(path.join(pb203Repo, 'src.txt'), 'tracked diff for review\n');

        let pb203Harness = 'codex';
        let pb203Blocked = [{ resource: 'optional-telemetry', code: 'opt-skipped', detail: 'skipped optional' }];
        let pb203Managed = [];
        let pb203OnPrepare = null;
        const pb203Base = createStandaloneHost({ cwd: pb203Ws, extraEnv });
        const pb203Host = Object.create(pb203Base);
        pb203Host.selectParticipantContext = selectContext(pb203Ws, pb203Repo, pb203Skill);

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
        await test(`Strict Codex isolates worker, reviewer and approver resources from checkout files`, async () => {
          try {
            planParticipant(harness.home, 'worker:pb203w1', taskTurn(pb203Task));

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
            assert.ok(
              /skipped optional resource optional-telemetry \(opt-skipped\): skipped optional/.test(codexWorkerOut) &&
                !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', '.gitignore')) &&
                !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', 'hooks.json')) &&
                !existsSync(path.join(liveCodexWorker.worktreePath, '.codex', 'skills')) &&
                statSync(path.join(liveCodexWorker.launch.codexHome, 'hooks.json')).isFile() &&
                statSync(
                  path.join(liveCodexWorker.launch.codexHome, 'skills', 'selected-procedure', 'SKILL.md'),
                ).isFile(),
              'live Codex worker prints blockedOptional and isolates .codex into private home' + ': ' + codexWorkerOut,
            );

            // Isolated Codex reviewer leaves clone clean.
            planParticipant(harness.home, 'reviewer:pb203-live', taskTurn(pb203Task));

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
            assert.ok(
              readFileSync(userCodex, 'utf8') === 'user codex keep\n' &&
                readFileSync(userCursor, 'utf8') === 'user cursor keep\n' &&
                statSync(path.join(liveCodexReviewer.launch.codexHome, 'hooks.json')).isFile(),
              'live Codex reviewer preserves neighbor user files and isolated private catalog',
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
            planParticipant(harness.home, 'approver:pb203-live', taskTurn(pb203Task));

            liveCodexApprover = await approverLift(pb203Host, {
              target: pb203Repo,
              task: pb203Task,
              harness: 'codex',
              ...pb203Sel,
            });
            assert.ok(
              !existsSync(path.join(liveCodexApprover.worktreePath, '.codex', '.gitignore')) &&
                !existsSync(path.join(liveCodexApprover.worktreePath, '.codex', 'hooks.json')) &&
                statSync(path.join(liveCodexApprover.launch.codexHome, 'hooks.json')).isFile(),
              'live Codex approver writes private home resources without .codex checkout pollution',
            );
          } finally {
            await retireCodex(liveCodexApprover, liveCodexReviewer, liveCodexWorker);

            await abortTaskWarden(pb203Base, pb203Task, pb203Options);
            const pbCodexSvc = await workspaceServiceStatus(pb203Base, pb203Options);
            if (pbCodexSvc.running) await stopWorkspaceService(pb203Base, pb203Options);
          }
        });

        // Refusal before write + live shared-checkout Cursor worker/reviewer with clean workspace service.
        await test(`Strict Cursor fences collisions and symlinks before writing its point-wise excludes`, async () => {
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
          commitFixture(pb203CurRepo, 'pb203 cursor commit');

          writeFileSync(path.join(pb203CurRepo, 'src.txt'), 'tracked cursor diff for review\n');
          const pb203CurOptions = { cwd: pb203CurWs };
          const pb203CurBase = createStandaloneHost({ cwd: pb203CurWs });
          const pb203CurHost = Object.create(pb203CurBase);
          pb203CurHost.selectParticipantContext = selectContext(pb203CurWs, pb203CurRepo, pb203Skill);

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
          const closeCursor = async ({ name, launch }) => {
            await cursorDriver.stop(name);
            const service = launch?.service;
            if (service?.credentialFile && existsSync(service.credentialFile)) await service.revoke();
          };
          const stopCursorService = async () => {
            await abortTaskWarden(pb203CurBase, pb203CurTask, pb203CurOptions);
            for (let attempt = 0; attempt < 20; attempt += 1) {
              const pbSvc = await workspaceServiceStatus(pb203CurBase, pb203CurOptions);
              if (!pbSvc.running) break;
              try {
                await stopWorkspaceService(pb203CurBase, pb203CurOptions);
                break;
              } catch (error) {
                if (!/activeWork|pendingObservations/.test(error?.message ?? '') || attempt === 19) throw error;
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            }
          };
          try {
            const spawnsCodexBefore = codexSpawns;
            const spawnsCursorBefore = cursorLaunches.length;
            pb203Managed = (dir) => [path.join(dir, '.cursor', 'hooks.json')];
            const launchWorker = (worker) =>
              spawn(pb203CurHost, {
                repo: 'pb203-cur-live',
                brief: pb203CurBrief,
                task: pb203CurTask,
                worker,
                harness: 'cursor',
                ...pb203Sel,
              });
            await assert.rejects(() => launchWorker('pb203cur-refuse'), /managed path|overlap|collision/i);
            assert.equal(codexSpawns, spawnsCodexBefore);
            assert.equal(cursorLaunches.length, spawnsCursorBefore);

            // Live strict Cursor worker + reviewer with clean point-wise info/exclude and intact neighbor files.
            pb203Managed = [];
            const swappedTarget = path.join(scratch, 'pb203-swapped-target');
            mkdirSync(swappedTarget, { recursive: true });
            pb203OnPrepare = (dir) => {
              mkdirSync(path.dirname(path.join(dir, '.cursor')), { recursive: true });
              symlinkSync(swappedTarget, path.join(dir, '.cursor'));
            };
            await assert.rejects(() => launchWorker('pb203cur-swap'), /symbolic link|symlink/i);
            assert.deepEqual(readdirSync(swappedTarget), []);
            assert.equal(cursorLaunches.length, spawnsCursorBefore);

            pb203OnPrepare = (dir) => {
              const wtUserCursor = path.join(dir, '.cursor', 'rules', 'user.mdc');
              mkdirSync(path.dirname(wtUserCursor), { recursive: true });
              writeFileSync(wtUserCursor, 'user cursor keep\n');
              chmodSync(wtUserCursor, 0o640);
            };
            planCursorParticipant(cursorHarness.home, 'worker:pb203curw', taskTurn(pb203CurTask));

            const liveCursorWorker = await launchWorker('pb203curw');

            const gitIn = (worktree, ...args) => spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
            const ignored = (worktree, file) => gitIn(worktree, 'check-ignore', '-v', '--', file);
            const wt = liveCursorWorker.worktreePath;
            const wtCursorStatus = gitIn(wt, 'status', '--porcelain', '--untracked-files=all');
            const index = gitIn(wt, 'ls-files', '--stage', '--', '.cursor');
            const assignment = ignored(wt, '.cursor/promptobus-assignment.md');
            assert.ok(
              index.status === 0 &&
                !index.stdout &&
                assignment.status === 0 &&
                assignment.stdout.includes('/.cursor/promptobus-*.md'),
              'Cursor assignment is excluded by the owned rule and no Cursor file is staged' +
                ': ' +
                JSON.stringify({ index: index.stdout, assignment: assignment.stdout }),
            );
            assert.ok(
              !existsSync(path.join(liveCursorWorker.worktreePath, '.cursor', '.gitignore')) &&
                wtCursorStatus.status === 0 &&
                ignored(wt, '.cursor/hooks.json').status === 0 &&
                ignored(wt, '.cursor/rules/user.mdc').status === 1 &&
                wtCursorStatus.stdout.includes('?? .cursor/rules/user.mdc') &&
                readFileSync(path.join(liveCursorWorker.worktreePath, '.cursor', 'rules', 'user.mdc'), 'utf8') ===
                  'user cursor keep\n' &&
                (statSync(path.join(liveCursorWorker.worktreePath, '.cursor', 'rules', 'user.mdc')).mode & 0o777) ===
                  0o640,
              'live Cursor worker omits .cursor/.gitignore and leaves neighbor visible via point-wise info/exclude' +
                ': ' +
                wtCursorStatus.stdout,
            );
            await closeCursor(liveCursorWorker);

            pb203OnPrepare = null;
            planCursorParticipant(cursorHarness.home, 'reviewer:pb203-cur-live', taskTurn(pb203CurTask));

            const liveCursorReviewer = await review(pb203CurHost, {
              target: pb203CurRepo,
              task: pb203CurTask,
              harness: 'cursor',
              ...pb203Sel,
            });
            assert.ok(
              readFileSync(userCurClone, 'utf8') === 'user cursor keep\n' &&
                !existsSync(path.join(pb203CurRepo, '.cursor', 'hooks.json')),
              'live Cursor reviewer leaves clone .cursor untouched',
            );
            await closeCursor(liveCursorReviewer);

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
            planCursorParticipant(cursorHarness.home, 'approver:pb203-cur-live', taskTurn(pb203CurTask));

            const liveCursorApprover = await approverLift(pb203CurHost, {
              target: pb203CurRepo,
              task: pb203CurTask,
              harness: 'cursor',
              ...pb203Sel,
            });
            const appExclude = ignored(liveCursorApprover.worktreePath, '.cursor/hooks.json');
            assert.ok(
              !existsSync(path.join(liveCursorApprover.worktreePath, '.cursor', '.gitignore')) &&
                appExclude.status === 0,
              'live Cursor approver isolates with point-wise info/exclude and no .cursor/.gitignore' +
                ': ' +
                appExclude.stderr,
            );
            await closeCursor(liveCursorApprover);
          } finally {
            cursorDriver.spawn = originalCursorSpawn;
            await stopCursorService();
            cursorHarness.restore();
            resetCliCaches();
          }
        });
      }

      {
        const { ws: pb204Ws, repoAbs: pb204Repo } = buildWorkspace(scratch, {
          repo: 'pb204-live',
          tools: ['codex'],
        });
        const pb204Home = path.join(pb204Ws, '.promptobus');
        const pb204Skill = path.join(scratch, 'pb204-skill');
        mkdirSync(pb204Skill, { recursive: true });
        writeFileSync(path.join(pb204Skill, 'SKILL.md'), '# PB204 SKILL\n');
        writeFileSync(path.join(pb204Repo, 'AGENTS.md'), 'Repo rules for pb204.\n');
        writeFileSync(path.join(pb204Repo, 'src.txt'), 'pb204 base\n');
        commitFixture(pb204Repo, 'pb204 commit');

        writeFileSync(path.join(pb204Repo, 'src.txt'), 'pb204 review diff\n');

        const pb204Base = createStandaloneHost({ cwd: pb204Ws, extraEnv });
        const pb204Options = { env: { ...process.env, ...extraEnv }, cwd: pb204Ws };
        const pb204Paths = servicePaths(pb204Base, pb204Options.env);
        const pb204Trace = [];
        let pb204Harnesses = ['codex'];
        let pb204FinalMode = 'allow';
        let pb204OnPrepare = null;
        let pb204PendingProbe = null;
        let pb204PendingCheckNeeded = false;

        const readClientFiles = () =>
          existsSync(pb204Paths.clients)
            ? readdirSync(pb204Paths.clients).filter((name) => name.endsWith('.json'))
            : [];

        const probePendingToolsCall = async () => {
          const files = readClientFiles();
          assert.equal(files.length, 1, 'expected exactly one pending credential');
          const grant = readPrivate(path.join(pb204Paths.clients, files[0]));
          assert.equal(grant.id + '.json', files[0]);
          const discovery = readPrivate(pb204Paths.discovery);
          const url = `${discovery.url}mcp/bus`;
          const denied = await withMcpSession(url, grant.token, 'pending-probe', (call) =>
            call({ name: 'promptobus_task', arguments: {} }),
          );
          return {
            status: denied.status,
            text: denied.text,
            clientId: grant.id,
            bindingState: grant.nativeBinding?.state,
            lifetimeKind: grant.lifetime?.kind,
          };
        };

        const pb204Host = Object.create(pb204Base);
        pb204Host.selectParticipantContext = selectContext(pb204Ws, pb204Repo, pb204Skill);

        pb204Host.strictLaunchPolicy = {
          version: STRICT_LAUNCH_POLICY_VERSION,
          resolveHarnesses: async (input) => {
            pb204Trace.push({ op: 'resolveHarnesses', ...input });
            return {
              status: 'ready',
              harnesses: pb204Harnesses,
              source: 'declared',
              sourcePath: path.join(pb204Ws, 'promptobus.json'),
              revision: 'pb204-rev-1',
            };
          },
          authorizeLaunch: async (input) => {
            pb204Trace.push({ op: 'authorizeLaunch', input });
            if (input.phase === 'final') {
              if (pb204PendingCheckNeeded) {
                pb204PendingCheckNeeded = false;
                pb204PendingProbe = await probePendingToolsCall();
              }
              if (pb204FinalMode === 'refuse') {
                return { status: 'refused', code: 'harness-disabled', detail: 'codex disabled at final admission' };
              }
            }
            return { status: 'allowed' };
          },
          prepareLaunch: async ({ target, attempt }) => {
            pb204Trace.push({ op: 'prepareLaunch', target, attempt });
            const prepared = {
              status: 'prepared',
              checkout: target.cwd,
              attemptId: attempt.attemptId,
              selectionRevision: attempt.selectionRevision,
              contextRevision: 'pb204-ctx-1',
              receiptId: 'pb204-rcpt-1',
              managedPaths: [],
            };
            if (pb204OnPrepare) await pb204OnPrepare(prepared);
            return prepared;
          },
        };

        const pb204Task = 'pb204-live-t20261101-000021';
        bus(pb204Home, { cli: pb204Base.version }).createTask({
          id: pb204Task,
          title: 'pb204 final admission',
          owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
        });
        const pb204Brief = path.join(pb204Ws, 'pb204-brief.md');
        writeFileSync(pb204Brief, '# PB204 brief\n');
        const pb204Sel = {
          contextPurpose: 'technical',
          contextDeclaration: { skills: [{ name: 'selected-procedure', reason: 'PB204 test' }], resources: [] },
        };

        let pb204Lead;
        const activeRuns = new Set();
        function stopAfterTest(t, run) {
          activeRuns.add(run);
          t.after(async () => {
            try {
              const stopped = await codexDriver.stop(run.name);
              assert.equal(stopped.ok && stopped.stopped, true, stopped.note);
            } finally {
              await run.launch.service.revoke();
            }
            activeRuns.delete(run);
          });
        }
        let pb204Spawns = 0;
        const pb204OrigSpawn = codexDriver.spawn;
        codexDriver.spawn = async (...args) => {
          pb204Spawns += 1;
          return pb204OrigSpawn(...args);
        };
        try {
          // 1. Happy path with Codex enabled: worker (reservedSpawn) verifies pending 403 before grant completion, one final authorizeLaunch, one spawn, and realized grant.
          await test(`Reserved worker crosses pending denial and one final authorization before binding`, async (t) => {
            pb204Trace.length = 0;
            pb204PendingCheckNeeded = true;
            pb204PendingProbe = null;
            const spawnsBeforeOk = pb204Spawns;
            planParticipant(harness.home, 'worker:pb204-ok', taskTurn(pb204Task));

            const pb204Worker = await spawn(pb204Host, {
              repo: 'pb204-live',
              brief: pb204Brief,
              task: pb204Task,
              worker: 'pb204-ok',
              harness: 'codex',
              ...pb204Sel,
            });
            stopAfterTest(t, pb204Worker);
            await assertCompleted(pb204Worker, pb204Task, 'worker:pb204-ok', pb204Home);
            const preAuth = pb204Trace.find((e) => e.op === 'authorizeLaunch' && e.input.phase === 'preflight');
            const prepCall = pb204Trace.find((e) => e.op === 'prepareLaunch');
            const finalCalls = pb204Trace.filter((e) => e.op === 'authorizeLaunch' && e.input.phase === 'final');
            const finalGrant = readPrivate(pb204Worker.launch.service.credentialFile);
            assert.ok(
              pb204PendingProbe?.status === 403 &&
                pb204PendingProbe.clientId === pb204Worker.launch.service.clientId &&
                pb204PendingProbe.bindingState === 'pending' &&
                pb204PendingProbe.lifetimeKind === 'reservation' &&
                finalCalls.length === 1 &&
                finalCalls[0].input.attempt.attemptId === preAuth.input.attempt.attemptId &&
                finalCalls[0].input.attempt.selectionRevision === preAuth.input.attempt.selectionRevision &&
                finalCalls[0].input.target.cwd === prepCall.target.cwd &&
                finalCalls[0].input.preparation.receiptId === 'pb204-rcpt-1' &&
                pb204Spawns === spawnsBeforeOk + 1 &&
                finalGrant?.nativeBinding?.state === 'bound' &&
                finalGrant?.lifetime?.kind === 'managed',
              'enabled Codex worker calls authorizeLaunch(final) once after pending 403 and completes one spawn' +
                ': ' +
                JSON.stringify({
                  pb204PendingProbe,
                  phases: finalCalls.map((call) => call.input.phase),
                  pb204Spawns,
                  spawnsBeforeOk,
                  state: finalGrant?.nativeBinding?.state,
                }),
            );
          });
          await test(`A registered managed lifetime is still denied until native realization`, async () => {
            const task = 'pb204-pending-managed-t20261101-000022',
              address = 'worker:pending-managed',
              ref = 'pending-managed-ref',
              launchId = 'pending-managed-launch';
            const record = path.join(pb204Ws, 'pending-managed-record.json');
            const journal = bus(pb204Home, { cli: pb204Base.version });
            journal.createTask({
              id: task,
              title: 'pending managed 403',
              owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
            });
            writeJsonAtomic(record, { home: pb204Home, task, address, ref, launchId }, { mode: 0o600 });
            journal.assignParticipant(
              task,
              participantRecord(address, {
                harness: 'codex',
                mode: 'managed',
                sessionRef: ref,
                sessionRecord: record,
                nativeLaunchId: launchId,
              }),
            );
            const credential = await registerServiceClient(
              pb204Host,
              {
                cwd: pb204Ws,
                env: {
                  ...pb204Options.env,
                  PROMPTOBUS_HOME: pb204Home,
                  PROMPTOBUS_TASK: task,
                  PROMPTOBUS_ROLE: address,
                },
                pollEnv: pb204Options.env,
                nativeBinding: { kind: 'codex', state: 'pending' },
                lifetime: { kind: 'managed', task, address, ref, launchId, record },
              },
              pb204Options,
            );
            try {
              const probe = await probePendingToolsCall();
              assert.equal(probe.clientId, credential.clientId);
              assert.equal(probe.status, 403);
              assert.equal(probe.bindingState, 'pending');
              assert.equal(probe.lifetimeKind, 'managed');
            } finally {
              await revokeServiceClient(pb204Host, credential.clientId, pb204Options);
            }
          });

          await test(`Direct approver rechecks its exact checkout at final admission`, async (t) => {
            // Direct driver.spawn happy path: approver + lead.
            bus(pb204Home, { cli: pb204Base.version }).assignParticipant(
              pb204Task,
              participantRecord('worker:pb204-live', {
                harness: 'codex',
                repoAbs: pb204Repo,
                worktree: pb204Repo,
                started: new Date().toISOString(),
              }),
            );
            sendMessage(pb204Home, pb204Task, {
              from: 'worker:pb204-live',
              to: 'orchestrator',
              type: 'result',
              body: 'seed worker done',
            });
            bus(pb204Home, { cli: pb204Base.version }).assignParticipant(
              pb204Task,
              participantRecord('reviewer:pb204-live', {
                harness: 'codex',
                repoAbs: pb204Repo,
                reviewAssignedAt: new Date().toISOString(),
              }),
            );
            sendMessage(pb204Home, pb204Task, {
              from: 'reviewer:pb204-live',
              to: 'orchestrator',
              type: 'result',
              body: 'seed review done',
            });

            pb204Trace.length = 0;
            const spawnsBeforeApprover = pb204Spawns;
            planParticipant(harness.home, 'approver:pb204-live', taskTurn(pb204Task));

            const pb204Approver = await approverLift(pb204Host, {
              target: pb204Repo,
              task: pb204Task,
              harness: 'codex',
              ...pb204Sel,
            });
            stopAfterTest(t, pb204Approver);
            await assertCompleted(pb204Approver, pb204Task, pb204Approver.address, pb204Home);
            const appFinal = pb204Trace.filter((e) => e.op === 'authorizeLaunch' && e.input.phase === 'final');
            assert.ok(
              appFinal.length === 1 &&
                appFinal[0].input.target.role === 'approver' &&
                appFinal[0].input.target.cwd === pb204Approver.worktreePath &&
                pb204Spawns === spawnsBeforeApprover + 1,
              'direct driver.spawn approver passes final admission once and starts once',
            );
          });

          // 2. Disable Codex AFTER preparation across all 6 role entry points -> 0 spawns, 0 grants.
          pb204OnPrepare = () => {
            pb204FinalMode = 'refuse';
            pb204Harnesses = [];
          };
          const spawnsBeforeAfterPrep = pb204Spawns;
          const pb204ReviewTask = 'pb204-rev-prep-t20261101-000023';
          bus(pb204Home, { cli: pb204Base.version }).createTask({
            id: pb204ReviewTask,
            title: 'pb204 reviewer after-prep refusal',
            owner: participantRecord('orchestrator', { owner: 'fixture-root-owner' }),
          });
          const afterPrepCases = [
            [
              'worker',
              () =>
                spawn(pb204Host, {
                  repo: 'pb204-live',
                  brief: pb204Brief,
                  task: pb204Task,
                  worker: 'pb204-after-prep',
                  ...pb204Sel,
                }),
            ],
            [
              'teamlead',
              () =>
                spawn(pb204Host, {
                  teamlead: true,
                  task: pb204Task,
                  brief: pb204Brief,
                  slug: 'pb204-tl-prep',
                  ...pb204Sel,
                }),
            ],
            ['reviewer', () => review(pb204Host, { target: pb204Repo, task: pb204ReviewTask, ...pb204Sel })],
            ['approver', () => approverLift(pb204Host, { target: pb204Repo, task: pb204Task, ...pb204Sel })],
            ['reporter', () => report(pb204Host, { task: pb204Task, ...pb204Sel })],
            [
              'lead',
              () =>
                lead(pb204Host, {
                  brief: pb204Brief,
                  permissionMode: 'full-access',
                  ...pb204Sel,
                }),
            ],
          ];
          for (const [roleName, runRole] of afterPrepCases) {
            await test(`Disabling Codex after prepare blocks ${roleName} with zero spawns and grants`, async () => {
              pb204Harnesses = ['codex'];
              pb204FinalMode = 'allow';
              pb204Trace.length = 0;
              await assert.rejects(runRole, /harness-disabled/);
              assert.ok(pb204Trace.some((e) => e.op === 'authorizeLaunch' && e.input.phase === 'final'));
              assert.equal(pb204Spawns, spawnsBeforeAfterPrep);
              assert.deepEqual(readClientFiles(), []);
            });
          }

          // 3. Disable Codex AFTER preliminary registration (replaceMcpServers) -> pending 403 observed, 0 spawns, 0 grants, retry succeeds.
          await test(`Revocation after preliminary registration fences the worker and allows one retry`, async (t) => {
            pb204OnPrepare = null;
            pb204Harnesses = ['codex'];
            pb204FinalMode = 'allow';
            const origReplaceMcp = codexDriver.replaceMcpServers;
            pb204PendingProbe = null;
            codexDriver.replaceMcpServers = (...args) => {
              origReplaceMcp(...args);
              pb204FinalMode = 'refuse';
              pb204Harnesses = [];
              pb204PendingCheckNeeded = true;
            };
            const launchRetry = () =>
              spawn(pb204Host, {
                repo: 'pb204-live',
                brief: pb204Brief,
                task: pb204Task,
                worker: 'pb204-after-prelim',
                ...pb204Sel,
              });
            try {
              await assert.rejects(launchRetry, /harness-disabled/);
            } finally {
              codexDriver.replaceMcpServers = origReplaceMcp;
            }
            const prelimProbe = pb204PendingProbe;
            const refusedWorkerRec = participantOf(readTask(pb204Home, pb204Task), 'worker:pb204-after-prelim');
            assert.equal(prelimProbe?.status, 403);
            assert.equal(prelimProbe.bindingState, 'pending');
            assert.equal(prelimProbe.lifetimeKind, 'reservation');
            assert.equal(pb204Spawns, spawnsBeforeAfterPrep);
            assert.deepEqual(readClientFiles(), []);
            const refused = refusedWorkerRec.metadata;
            assert.ok(!refused.sessionId);
            assert.equal(typeof refused.nativeLaunchId, 'string');
            assert.equal(refused.nativeUnlaunched, refused.nativeLaunchId);

            // Retry same worker operation after re-enabling Codex -> one grant, one spawn.
            pb204Harnesses = ['codex'];
            pb204FinalMode = 'allow';
            planParticipant(harness.home, 'worker:pb204-after-prelim', taskTurn(pb204Task));

            const pb204Worker = await launchRetry();
            stopAfterTest(t, pb204Worker);
            await assertCompleted(pb204Worker, pb204Task, 'worker:pb204-after-prelim', pb204Home);
            assert.ok(
              pb204Spawns === spawnsBeforeAfterPrep + 1 &&
                readClientFiles().length === 1 &&
                readPrivate(pb204Worker.launch.service.credentialFile)?.nativeBinding?.state === 'bound',
              'retrying previously refused worker after re-enabling Codex yields 1 spawn and 1 bound grant',
            );
          });

          // Also verify lead happy path (deferTaskBinding + direct driver.spawn).
          await test(`Direct lead authorizes once and binds its deferred grant`, async (t) => {
            pb204Trace.length = 0;
            const spawnsBeforeLead = pb204Spawns;
            planParticipant(harness.home, 'orchestrator', taskTurn('pb204-lead'));

            pb204Lead = await lead(pb204Host, {
              brief: pb204Brief,
              permissionMode: 'full-access',
              ...pb204Sel,
            });
            stopAfterTest(t, pb204Lead);
            await assertCompleted(pb204Lead, pb204Lead.task, 'orchestrator', pb204Home);
            const leadFinal = pb204Trace.filter((e) => e.op === 'authorizeLaunch' && e.input.phase === 'final');
            assert.ok(
              leadFinal.length === 1 &&
                leadFinal[0].input.target.role === 'orchestrator' &&
                pb204Spawns === spawnsBeforeLead + 1 &&
                readPrivate(pb204Lead.launch.service.credentialFile)?.nativeBinding?.state === 'bound',
              'direct driver.spawn lead passes final admission once and binds its grant',
            );
          });
        } finally {
          codexDriver.spawn = pb204OrigSpawn;
          await retireCodex(...activeRuns);

          await abortTaskWarden(pb204Base, pb204Task, pb204Options);
          if (pb204Lead?.task) await abortTaskWarden(pb204Base, pb204Lead.task, pb204Options);
          const pb204Svc = await workspaceServiceStatus(pb204Base, pb204Options);
          if (pb204Svc.running) await stopWorkspaceService(pb204Base, pb204Options);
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
