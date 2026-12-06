import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { mkdtempSync, realpathSync } from 'node:fs';
import { check } from './check.mjs';
import { capture, expectFail } from './console.mjs';
import { ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';

ownedServiceFixture();
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

function thrown(fn) {
  try {
    fn();
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: e.message ?? String(e) };
  }
}

const SB = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-approver-')));
const here = path.dirname(fileURLToPath(import.meta.url));
const NODE_BIN = path.join(here, '..', 'node_modules', '.bin');
const store = await import(path.join(here, '..', 'lib', 'store.js'));
const { approverLayer, planApprover, approverLift } = await import(path.join(here, '..', 'lib', 'approver.js'));
const { codexDriver } = await import(path.join(here, '..', 'lib', 'driver-codex.js'));
const { ATTACHMENT_CONTRACT, GATE_LINE_COUNTS, GATE_LINE_VERIFICATION } = await import(
  path.join(here, '..', 'lib', 'handoff.js')
);
const { planReview, review } = await import(path.join(here, '..', 'lib', 'review.js'));
const { readBgSessions } = await import(path.join(here, '..', 'lib', 'liftoff.js'));
const { helpText } = await import(path.join(here, '..', 'lib', 'cli.js'));
const { routingContext, models } = await import(path.join(here, '..', 'lib', 'models.js'));
const { PROMPTOBUS_SERVER } = await import(path.join(here, '..', 'lib', 'contract.js'));
const { hostOf } = await import(path.join(here, '..', 'lib', 'host.js'));
const { PROMPTOBUS_WORKTREE_DIR_REL, WORKTREE_MARKER_FILE, createWorktree } = await import(
  path.join(here, '..', 'lib', 'worktree.js')
);
const { done } = await import(path.join(here, '..', 'lib', 'done.js'));
const { snapshotOfList } = await import('./sandbox.mjs');

const WS = path.join(SB, 'ws');
mkdirSync(WS, { recursive: true });
const layerBox = path.join(SB, 'layer-guard');
const foreignLaunch = path.join(layerBox, '.codex', 'hooks.json');
mkdirSync(path.dirname(foreignLaunch), { recursive: true });
writeFileSync(foreignLaunch, 'owner hook\n');
const foreignLayer = thrown(() => approverLayer({ files: [{ path: foreignLaunch }] }, layerBox));
check(
  ': an approver refuses a launch file it did not write',
  foreignLayer.threw &&
    foreignLayer.msg.includes(foreignLaunch) &&
    readFileSync(foreignLaunch, 'utf8') === 'owner hook\n',
  foreignLayer.msg,
);
const linkedOwner = path.join(SB, 'linked-owner');
mkdirSync(linkedOwner);
symlinkSync(linkedOwner, path.join(layerBox, '.cursor'));
const linkedLaunch = path.join(layerBox, '.cursor', 'hooks.json');
const linkedLayer = thrown(() => approverLayer({ files: [{ path: linkedLaunch }] }, layerBox));
check(
  ': an approver refuses a symlinked launch parent before writing through it',
  linkedLayer.threw &&
    linkedLayer.msg.includes(path.join(layerBox, '.cursor')) &&
    !existsSync(path.join(linkedOwner, 'hooks.json')),
  linkedLayer.msg,
);
writeHostConfig(WS, { tools: ['claude', 'cursor', 'codex'] });
writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};
g(WS, 'init', '-b', 'main');
const REPO = path.join(WS, 'repos', 'demo_team', 'orders-api');
mkdirSync(REPO, { recursive: true });
g(REPO, 'init', '-b', 'main');
writeFileSync(path.join(REPO, 'AGENTS.md'), 'repo\n');
writeFileSync(path.join(REPO, 'a.txt'), 'v1\n');
g(REPO, 'add', '.');
g(REPO, 'commit', '-m', 'init', '-q');

const HOME = path.join(WS, '.promptobus');
process.env.PROMPTOBUS_HOME = HOME;
const host = hostOf(WS);
const TASK = 'pb2065-t20260913-120000';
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
const reviewer = store.participantRecord('reviewer:orders-api', {
  harness: 'claude',
  repo: 'repos/demo_team/orders-api',
  repoAbs: REPO,
  started: assignedAt,
  reviewAssignedAt: assignedAt,
});
assignParticipant(HOME, TASK, reviewer);

store.upsertParticipant(HOME, TASK, {
  ...worker,
  metadata: {
    ...worker.metadata,
    session: 'sess-worker',
    sessionId: '00000000-0000-4000-8000-000000000002',
  },
});
recordOwnerResult(HOME, TASK, REPO);

const approval = () => thrown(() => planApprover(WS, { target: REPO, task: TASK, dryRun: true }));
const noResult = approval();
check(
  ': planApprover refuses without a reviewer result',
  noResult.threw && /type=result message from reviewer:orders-api/.test(noResult.msg),
  noResult.msg,
);

store.sendMessage(HOME, TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});

const initialApproval = approval();
check(': the reviewer result unlocks approval planning', !initialApproval.threw, initialApproval.msg);

const { tallies } = await import(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js'));
const firstResultAt = tallies(HOME, TASK).get('reviewer-orders-api')?.lastResultAt;
const nextAssignment = new Date(Date.parse(firstResultAt) + 1).toISOString();
store.stampReviewAssignment(HOME, TASK, 'reviewer:orders-api', null);
store.stampSnapshot(HOME, TASK, 'reviewer:orders-api', {
  at: nextAssignment,
  head: null,
  clean: true,
  modifiedTracked: [],
});
const pendingApproval = approval();
check(
  ': a prior-round result does not unlock a pending assignment',
  pendingApproval.threw && /reviewer:orders-api.*pending publication/.test(pendingApproval.msg),
  pendingApproval.msg,
);
const reAssignment = store.sendMessage(HOME, TASK, {
  from: store.ORCHESTRATOR,
  to: 'reviewer:orders-api',
  type: 'task',
  body: 'review again',
});
store.stampReviewAssignment(HOME, TASK, 'reviewer:orders-api', reAssignment.message.id, nextAssignment);
const staleApproval = approval();
check(
  ': a prior-round result does not unlock a published assignment',
  staleApproval.threw && /reviewer:orders-api.*no result is recorded after/.test(staleApproval.msg),
  staleApproval.msg,
);
store.sendMessage(HOME, TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 're-review done',
});
const freshApproval = approval();
check(
  ': a reviewer result after the causal assignment boundary unlocks the approver again',
  !freshApproval.threw,
  freshApproval.msg,
);

const HARNESS_TASK = 'pb235-approver-harness';
store.createTask(HOME, {
  id: HARNESS_TASK,
  title: 'approver harness stays',
  status: 'active',
  adapter: { slug: 'pb235', stamp: 't20260925-154900' },
  participants: [],
});
recordOwnerResult(HOME, HARNESS_TASK, REPO);
assignParticipant(
  HOME,
  HARNESS_TASK,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, HARNESS_TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'reviewed',
});
store.upsertParticipant(
  HOME,
  HARNESS_TASK,
  store.participantRecord('approver:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    started: assignedAt,
  }),
);
const approverHarness = thrown(() =>
  planApprover(WS, {
    target: REPO,
    task: HARNESS_TASK,
    dryRun: true,
    harness: 'cursor',
  }),
);
check(
  ': an approver harness change names the session state and no separate task',
  approverHarness.threw &&
    /does not change an approver's harness/.test(approverHarness.msg) &&
    /saw the session as unknown/.test(approverHarness.msg) &&
    !/separate task/.test(approverHarness.msg) &&
    !/--title/.test(approverHarness.msg),
  approverHarness.msg,
);

const OTHER_REPO = path.join(WS, 'repos', 'other', 'orders-api');
mkdirSync(OTHER_REPO, { recursive: true });
g(OTHER_REPO, 'init', '-b', 'main');
writeFileSync(path.join(OTHER_REPO, 'AGENTS.md'), 'other\n');
g(OTHER_REPO, 'add', '.');
g(OTHER_REPO, 'commit', '-m', 'init', '-q');
const wrongRepoPlan = thrown(() => planApprover(WS, { target: OTHER_REPO, task: TASK, dryRun: true }));
check(
  ': same slug at a different repository refuses before lift',
  wrongRepoPlan.threw && /recorded subject/.test(wrongRepoPlan.msg) && wrongRepoPlan.msg.includes(REPO),
  wrongRepoPlan.msg,
);

const WRONG_REUSE_TASK = 'pb2065-wrong-reuse';
store.createTask(HOME, {
  id: WRONG_REUSE_TASK,
  title: 'approver wrong-repo reuse',
  status: 'active',
  adapter: { slug: 'pb2065', stamp: 't20260913-120004' },
  participants: [],
});
recordOwnerResult(HOME, WRONG_REUSE_TASK, OTHER_REPO);
assignParticipant(
  HOME,
  WRONG_REUSE_TASK,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'repos/other/orders-api',
    repoAbs: OTHER_REPO,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, WRONG_REUSE_TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done at other repo',
});
store.upsertParticipant(
  HOME,
  WRONG_REUSE_TASK,
  store.participantRecord('approver:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    session: 'sess-wrong-reuse',
    started: assignedAt,
  }),
);
const wrongReuse = thrown(() => planApprover(WS, { target: OTHER_REPO, task: WRONG_REUSE_TASK, dryRun: true }));
check(
  ': an approver recorded at another repoAbs is not reused for a different subject',
  wrongReuse.threw && /another subject cannot be reused/.test(wrongReuse.msg),
  wrongReuse.msg,
);
const { ERROR_CODES } = await import(path.join(here, '..', 'dist', 'index.js'));
check(
  ': harness-refused is a declared PromptobusError code',
  ERROR_CODES.includes('harness-refused'),
  ERROR_CODES.join(','),
);
const modelsCursorOnly = path.join(SB, 'models-cursor-only');
mkdirSync(modelsCursorOnly, { recursive: true });
writeHostConfig(modelsCursorOnly, { tools: ['cursor'] });
writeFileSync(path.join(modelsCursorOnly, 'AGENTS.md'), 'workspace\n');
let modelsJson = '';
const modelsCode = await models(hostOf(modelsCursorOnly), {
  role: 'approver',
  json: true,
  output: {
    write: (chunk) => {
      modelsJson += chunk;
    },
  },
});
const modelsDecision = JSON.parse(modelsJson.trim());
const cursorCandidates = modelsDecision.candidates.filter(
  (c) => c.harness === 'cursor' && c.excluded?.code !== 'role-not-allowed',
);
check(
  ': models --role approver offers 12 Cursor tuples on a Cursor-only workspace',
  modelsCode === 0 && cursorCandidates.length === 12,
  JSON.stringify({ code: modelsCode, ids: cursorCandidates.map((c) => c.tupleId) }),
);
const cursorRouting = await routingContext(modelsCursorOnly, {
  strategy: 'balanced',
  role: 'approver',
  harness: 'cursor',
  dryRun: true,
});
check(
  ': routed approver --harness cursor passes harness eligibility',
  cursorRouting
    .decide([])
    .candidates.some((c) => c.tupleId === 'cursor-gemini-38-high' && c.excluded?.code !== 'role-not-allowed'),
);

const CLI = path.join(here, '..', 'bin', 'promptobus.js');

const plan = planApprover(WS, { target: REPO, task: TASK, dryRun: true });
check(
  ': the approver is told whom it may write — the orchestrator and the worker of its task, not the reviewer',
  plan.prompt.includes(
    `## Whom you may write\n\n- orchestrator (all seven types) in task ${TASK}\n` +
      `- worker:orders-api (all seven types) in task ${TASK}\n\nThe bus refuses`,
  ),
  plan.prompt.slice(plan.prompt.indexOf('## Whom you may write'), plan.prompt.indexOf('## Communication protocol')),
);
check(
  ': planApprover names an approver worktree under the clone',
  plan.address === 'approver:orders-api' &&
    plan.cloneRoot === REPO &&
    plan.worktreePath.startsWith(path.join(REPO, '.promptobus-worktrees') + path.sep) &&
    plan.launch.cwd === undefined,
  JSON.stringify({ address: plan.address, cloneRoot: plan.cloneRoot, worktree: plan.worktreePath }),
);

const claudePlan = planApprover(WS, { target: REPO, task: TASK, dryRun: true, harness: 'claude' });
const splitRuntimeHost = hostOf(WS);
splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
const splitRuntimePlan = planApprover(splitRuntimeHost, { target: REPO, task: TASK, dryRun: true, harness: 'claude' });
check(
  'approver owned hooks use busArgv when the project guard has a distinct installed entry',
  splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`) &&
    !splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
  JSON.stringify(splitRuntimePlan.launch.settings.hooks),
);
check(
  ': approver on Claude keeps edit and shell — package deny list is empty',
  !claudePlan.launch.settings?.permissions?.deny?.length,
  JSON.stringify(claudePlan.launch.settings),
);
check(
  ': approver on Claude keeps background worktree isolation',
  JSON.parse(claudePlan.launch.files.find((f) => f.path === claudePlan.settingsPath).text).worktree?.bgIsolation ===
    undefined,
  JSON.stringify(claudePlan.launch.settings),
);
check(
  ': the approver preamble forbids push and force-push and leaves the push to the orchestrator',
  claudePlan.prompt.includes(
    'You never push, never force-push, and never rewrite commits that are already on the remote: the orchestrator pushes.',
  ),
  claudePlan.prompt.slice(0, 700),
);

check(
  ': the approver receives an opt-in machine lease without serializing ordinary gates',
  claudePlan.prompt.includes(`promptobus lease --as approver:orders-api --task ${TASK} -- <command…>`) &&
    claudePlan.prompt.includes('generic machine lease remains opt-in') &&
    claudePlan.prompt.includes('not required for ordinary full suites or gates'),
  claudePlan.prompt.slice(
    claudePlan.prompt.indexOf('## Machine lease'),
    claudePlan.prompt.indexOf('## Machine lease') + 300,
  ),
);
check(
  ': the approver preamble places the clone fast-forward under its canonical publication key',
  claudePlan.prompt.includes(
    `promptobus lease --as approver:orders-api --task ${TASK} --key ${REPO} -- git -C ${REPO} merge --ff-only ${claudePlan.branch}`,
  ),
  claudePlan.prompt.slice(0, 800),
);

check(
  ': the approver preamble quotes the attachment contract',
  claudePlan.prompt.includes(ATTACHMENT_CONTRACT),
  claudePlan.prompt.slice(claudePlan.prompt.indexOf('Hand-off'), claudePlan.prompt.indexOf('Hand-off') + 400),
);

const ASSIGN = path.join(SB, 'approver-assign.md');
writeFileSync(ASSIGN, 'Accept the piece. Do not push.\n');
const briefed = planApprover(WS, { target: REPO, task: TASK, dryRun: true, brief: ASSIGN });
check(
  ': --brief is the approver assignment in the lift prompt',
  briefed.prompt.includes('## Assignment') && briefed.prompt.includes('Accept the piece. Do not push.'),
  briefed.prompt.slice(briefed.prompt.indexOf('## Assignment'), briefed.prompt.indexOf('## Assignment') + 160),
);
const missingBrief = thrown(() =>
  planApprover(WS, {
    target: REPO,
    task: TASK,
    dryRun: true,
    brief: path.join(SB, 'no-assign.md'),
  }),
);
check(
  ': --brief names a file that has to exist',
  missingBrief.threw && /no assignment file/.test(missingBrief.msg),
  missingBrief.msg,
);
let briefWithoutApprover = '';
try {
  await review(WS, { target: REPO, task: TASK, brief: ASSIGN });
} catch (e) {
  briefWithoutApprover = e.message ?? String(e);
}
check(
  ': --brief without --approver is refused because a reviewer subject is the diff',
  /refused without --approver/.test(briefWithoutApprover) &&
    /reviewer's subject is the diff/.test(briefWithoutApprover),
  briefWithoutApprover,
);
check(
  ': review help offers --brief as the approver assignment',
  helpText(host).includes('[--approver] [--brief <file>]') && /without --approver it is refused/.test(helpText(host)),
  helpText(host)
    .split('\n')
    .find((line) => line.includes('--brief')) ?? '',
);
const emptyBrief = thrown(() => planApprover(WS, { target: REPO, task: TASK, dryRun: true, brief: '' }));
check(
  ': an empty --brief is refused the way spawn refuses it',
  emptyBrief.threw && /needed --brief/.test(emptyBrief.msg),
  emptyBrief.msg,
);
let emptyWithoutApprover = '';
try {
  await review(WS, { target: REPO, task: TASK, brief: '' });
} catch (e) {
  emptyWithoutApprover = e.message ?? String(e);
}
check(
  ': an empty --brief without --approver is refused',
  /refused without --approver/.test(emptyWithoutApprover) &&
    /reviewer's subject is the diff/.test(emptyWithoutApprover),
  emptyWithoutApprover,
);
const briefNames = (home, taskId) =>
  existsSync(store.filesDir(home, taskId))
    ? readdirSync(store.filesDir(home, taskId)).filter((name) => name.startsWith('brief-'))
    : [];
await capture(() => approverLift(WS, { target: REPO, task: TASK, dryRun: true, brief: ASSIGN }));
check(
  ': a dry-run approver lift keeps no brief',
  briefNames(HOME, TASK).length === 0,
  briefNames(HOME, TASK).join(', '),
);
let unratedApprover;
try {
  unratedApprover = await capture(() =>
    approverLift(WS, {
      target: REPO,
      task: TASK,
      dryRun: true,
      strategy: 'balanced',
      model: 'claude-next-9',
    }),
  );
} catch (e) {
  unratedApprover = e.message ?? String(e);
}
check(
  ': a routed approver with an unrated --model lifts that id without a decision',
  /model: claude-next-9/.test(unratedApprover) &&
    /no tuple of the merged catalog rates it/.test(unratedApprover) &&
    !/routing decision:/.test(unratedApprover),
  unratedApprover,
);

const NO_REVIEWER = 'pb250-no-reviewer';
store.createTask(HOME, {
  id: NO_REVIEWER,
  title: 'no reviewer',
  status: 'active',
  participants: [],
});
const noReviewer = thrown(() =>
  planApprover(WS, {
    target: REPO,
    task: NO_REVIEWER,
    dryRun: true,
    brief: ASSIGN,
  }),
);
check(
  ': no such reviewer names the passed path and that the task has no reviewer',
  noReviewer.threw &&
    noReviewer.msg.includes(REPO) &&
    /type=result message from reviewer:orders-api/.test(noReviewer.msg) &&
    /no participant is recorded/.test(noReviewer.msg),
  noReviewer.msg,
);
const refusedBriefs = existsSync(store.filesDir(HOME, NO_REVIEWER))
  ? readdirSync(store.filesDir(HOME, NO_REVIEWER)).filter((name) => name.startsWith('brief-'))
  : [];
check(': a refused approver lift keeps no brief', refusedBriefs.length === 0, refusedBriefs.join(', '));

const cursorPlan = planApprover(WS, { target: REPO, task: TASK, dryRun: true, harness: 'cursor' });
check(
  ': approver on Cursor plans its MCP, deny and hook files in its own worktree',
  cursorPlan.refusal === null &&
    cursorPlan.launch.cwd === cursorPlan.worktreePath &&
    ['mcp.json', 'cli.json', 'hooks.json'].every((name) =>
      cursorPlan.launch.files.some((f) => f.path === path.join(cursorPlan.worktreePath, '.cursor', name)),
    ),
  JSON.stringify({ refusal: cursorPlan.refusal, files: cursorPlan.launch.files.map((f) => f.path) }),
);
const cursorProjectFile = (name) =>
  JSON.parse(cursorPlan.launch.files.find((f) => f.path === path.join(cursorPlan.worktreePath, '.cursor', name)).text);
check(
  ': Cursor approver project layer names the bus and role guard with empty package denies',
  Object.hasOwn(cursorProjectFile('mcp.json').mcpServers, PROMPTOBUS_SERVER) &&
    cursorProjectFile('hooks.json').hooks.stop.some((hook) => hook.command.includes('--role approver:orders-api')) &&
    cursorProjectFile('cli.json').permissions.deny.length === 0,
);
check(
  ': Cursor approver keeps the external MCP write boundary',
  cursorPlan.prompt.includes('Mcp(server:tool)') &&
    cursorPlan.prompt.includes('2026.11.05-86047df') &&
    cursorPlan.prompt.includes('2026.11.22-e9042b2') &&
    /forbidden by this prompt as well/.test(cursorPlan.prompt),
  cursorPlan.prompt.slice(cursorPlan.prompt.indexOf('MCP'), 400),
);
const cursorCliDryRun = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', REPO, '--task', TASK, '--approver', '--harness', 'cursor', '--dry-run'],
  {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, PROMPTOBUS_HOME: HOME, PROMPTOBUS_WARDEN: 'off' },
  },
);
check(
  ': CLI review --approver --harness cursor dry-runs without a participant',
  cursorCliDryRun.status === 0 &&
    cursorCliDryRun.stdout.includes(`approver cwd: ${cursorPlan.worktreePath}`) &&
    !store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api'),
  `${cursorCliDryRun.status} ${cursorCliDryRun.stderr} ${cursorCliDryRun.stdout}`,
);
const cursorBrief = spawnSync(
  process.execPath,
  [
    CLI,
    'promptobus',
    'review',
    REPO,
    '--task',
    TASK,
    '--approver',
    '--harness',
    'cursor',
    '--brief',
    ASSIGN,
    '--dry-run',
  ],
  {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, PROMPTOBUS_HOME: HOME, PROMPTOBUS_WARDEN: 'off' },
  },
);
check(
  ': Cursor approver dry-run with --brief keeps no brief',
  cursorBrief.status === 0 && briefNames(HOME, TASK).length === 0,
  `${cursorBrief.status} ${cursorBrief.stderr} names=${briefNames(HOME, TASK).join(',')}`,
);

const { eligibleHarnessesForRole } = await import(path.join(here, '..', 'lib', 'drivers.js'));
check(
  ': approver routing preflight includes Cursor after live proof',
  eligibleHarnessesForRole(hostOf(WS), 'approver').includes('cursor') &&
    eligibleHarnessesForRole(hostOf(WS), 'approver').includes('claude') &&
    eligibleHarnessesForRole(hostOf(WS), 'approver').includes('codex'),
  eligibleHarnessesForRole(hostOf(WS), 'approver').join(','),
);
const routedCtx = await routingContext(WS, { strategy: 'balanced', role: 'approver', dryRun: true });
const routedDecision = routedCtx.decide([]);
check(
  ': routed approver catalog includes Cursor tuples',
  routedDecision.candidates.some(
    (c) => c.tupleId === 'cursor-gemini-38-high' && c.excluded?.code !== 'role-not-allowed',
  ),
);

const cursorOnlyWs = path.join(SB, 'cursor-only');
mkdirSync(cursorOnlyWs, { recursive: true });
writeHostConfig(cursorOnlyWs, { tools: ['cursor'] });
writeFileSync(path.join(cursorOnlyWs, 'AGENTS.md'), 'workspace\n');
const cursorOnlyCtx = await routingContext(cursorOnlyWs, {
  strategy: 'balanced',
  role: 'approver',
  harness: 'cursor',
  dryRun: true,
});
check(
  ': routed approver --harness cursor is declared and eligible',
  cursorOnlyCtx
    .decide([])
    .candidates.some((c) => c.tupleId === 'cursor-gemini-38-high' && c.excluded?.code !== 'role-not-allowed'),
);
check(
  ': routed approver catalog excludes Cursor GLM max with a below-floor base row',
  routedDecision.candidates.find((c) => c.tupleId === 'cursor-glm-max')?.excluded?.code === 'role-not-allowed',
);
check(
  ': routed approver catalog offers Codex tuples after live proof',
  routedDecision.candidates.some((c) => c.harness === 'codex' && !c.excluded?.code),
  routedDecision.candidates
    .filter((c) => c.harness === 'codex')
    .map((c) => c.excluded?.code)
    .join(','),
);
check(
  ': approver hand-off may cite another participant landed artifact by name',
  plan.prompt.includes('**cite** a landed artifact filename sent by another participant') &&
    plan.prompt.includes("worker's gate record in the **Gate** line") &&
    plan.prompt.includes('binds only to your own send'),
  plan.prompt.slice(plan.prompt.indexOf('Hand-off form'), plan.prompt.indexOf('Hand-off form') + 900),
);
check(
  'PB-232: the approver preamble counts gates by command, and names each verification run after the aggregate',
  plan.prompt.includes(GATE_LINE_COUNTS) && plan.prompt.includes(GATE_LINE_VERIFICATION),
  plan.prompt.slice(plan.prompt.indexOf('Hand-off form')),
);

const codexPlan = planApprover(WS, { target: REPO, task: TASK, dryRun: true, harness: 'codex' });
check(
  ': approver on Codex plans its project files in its own worktree',
  codexPlan.refusal === null &&
    codexPlan.launch.cwd === codexPlan.worktreePath &&
    codexPlan.launch.files.some((f) => f.path === path.join(codexPlan.worktreePath, '.codex', 'hooks.json')),
  JSON.stringify({
    refusal: codexPlan.refusal,
    cwd: codexPlan.launch.cwd,
    files: codexPlan.launch.files.map((f) => f.path),
  }),
);
const codexCliRefusal = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', REPO, '--task', TASK, '--approver', '--harness', 'codex', '--dry-run'],
  {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, PROMPTOBUS_HOME: HOME, PROMPTOBUS_WARDEN: 'off' },
  },
);
check(
  ': CLI review --approver --harness codex dry-runs without registering a participant',
  codexCliRefusal.status === 0 &&
    codexCliRefusal.stdout.includes(codexPlan.worktreePath) &&
    !store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api'),
  `${codexCliRefusal.status} ${codexCliRefusal.stderr} ${codexCliRefusal.stdout}`,
);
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
writeFileSync(foreignCodexConfig, '[features]\napps = true\n');
const validCodexConfig = thrown(() =>
  codexDriver.refuseForeignProjectLayer(REPO, codexPlan.worktreePath, codexParseTool),
);
check(
  ': a valid clone-root Codex config permits an approver lift preflight',
  !validCodexConfig.threw,
  validCodexConfig.msg,
);
writeFileSync(foreignCodexConfig, '[features\napps = true\n');
const codexForeign = thrown(() => codexDriver.refuseForeignProjectLayer(REPO, codexPlan.worktreePath, codexParseTool));
check(
  ': Codex approver refuses malformed clone-root config before it can create a worktree',
  codexForeign.threw &&
    codexForeign.msg.includes(foreignCodexConfig) &&
    codexForeign.msg.includes('cannot parse clone-root project config') &&
    !existsSync(codexPlan.worktreePath),
  codexForeign.msg,
);
rmSync(foreignCodexConfig);
const codexOnlyWs = path.join(SB, 'codex-only');
mkdirSync(codexOnlyWs, { recursive: true });
writeHostConfig(codexOnlyWs, { tools: ['codex'] });
writeFileSync(path.join(codexOnlyWs, 'AGENTS.md'), 'workspace\n');
const codexOnlyRefusal = await (async () => {
  try {
    await routingContext(codexOnlyWs, {
      strategy: 'balanced',
      role: 'approver',
      harness: 'codex',
      dryRun: true,
    });
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: e.message ?? String(e) };
  }
})();
check(': routed approver --harness codex is eligible', !codexOnlyRefusal.threw, codexOnlyRefusal.msg);

const REUSE_TASK = 'pb2065-reuse';
store.createTask(HOME, {
  id: REUSE_TASK,
  title: 'approver reuse',
  status: 'active',
  adapter: { slug: 'pb2065', stamp: 't20260913-120003' },
  participants: [],
});
recordOwnerResult(HOME, REUSE_TASK, REPO);
assignParticipant(
  HOME,
  REUSE_TASK,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, REUSE_TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
const BIN = path.join(SB, 'bin');
mkdirSync(BIN, { recursive: true });
const BG_RAISED = path.join(SB, 'bg-raised.txt');
stubCommand(
  BIN,
  'claude',
  `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1] ?? '';
  writeFileSync(${JSON.stringify(BG_RAISED)}, name);
  process.stdout.write('backgrounded · cafe34 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(BG_RAISED)})) {
  const raised = readFileSync(${JSON.stringify(BG_RAISED)}, 'utf8');
  process.stdout.write(JSON.stringify([{
    id: 'sess-reuse',
    name: raised,
    status: 'running',
    sessionId: '00000000-0000-4000-8000-000000000010',
  }]));
  process.exit(0);
}
if (args[0] === 'agents') {
  process.stdout.write('[]');
  process.exit(0);
}
process.exit(0);`,
);
writeFileSync(BG_RAISED, 'Approver: reuse');
const PATH0 = process.env.PATH ?? '';
process.env.PATH = `${BIN}${path.delimiter}${NODE_BIN}${path.delimiter}${PATH0}`;
readBgSessions({ fresh: true });
store.upsertParticipant(
  HOME,
  REUSE_TASK,
  store.participantRecord('approver:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    name: 'Approver: reuse',
    session: 'sess-reuse',
    sessionId: '00000000-0000-4000-8000-000000000010',
  }),
);
const aliveAgain = planApprover(WS, {
  target: REPO,
  task: REUSE_TASK,
  dryRun: true,
  harness: 'claude',
});
check(
  ': repeat approver lift reuses an alive session',
  aliveAgain.reuse === true && aliveAgain.sessionState === 'alive',
  JSON.stringify({ reuse: aliveAgain.reuse, state: aliveAgain.sessionState }),
);
const reuseBrief = await capture(() =>
  approverLift(WS, {
    target: REPO,
    task: REUSE_TASK,
    harness: 'claude',
    brief: ASSIGN,
  }),
);
check(
  ': a reused approver is told --brief is not delivered and keeps no copy',
  /--brief is not delivered to approver:orders-api/.test(reuseBrief) &&
    /already on the bus/.test(reuseBrief) &&
    briefNames(HOME, REUSE_TASK).length === 0,
  `${reuseBrief} names=${briefNames(HOME, REUSE_TASK).join(',')}`,
);

store.upsertParticipant(
  HOME,
  REUSE_TASK,
  store.participantRecord('approver:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    name: 'Approver: pending',
    pending: true,
  }),
);
const pendingAgain = planApprover(WS, {
  target: REPO,
  task: REUSE_TASK,
  dryRun: true,
  harness: 'claude',
});
check(
  ': repeat approver lift treats a pending unlaunched record as not reusable',
  pendingAgain.unlaunched === true && pendingAgain.reuse === false,
  JSON.stringify({ unlaunched: pendingAgain.unlaunched, reuse: pendingAgain.reuse }),
);

store.upsertParticipant(
  HOME,
  REUSE_TASK,
  store.participantRecord('approver:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    name: 'Approver: dead',
    session: 'gone',
    sessionId: '00000000-0000-4000-8000-000000000011',
  }),
);
const deadAgain = planApprover(WS, {
  target: REPO,
  task: REUSE_TASK,
  dryRun: true,
  harness: 'claude',
});
check(
  ': repeat approver lift does not reuse a dead session',
  deadAgain.sessionState === 'dead' && deadAgain.reuse === false,
  JSON.stringify({ state: deadAgain.sessionState, reuse: deadAgain.reuse }),
);

const OWNERLESS = 'pb2065-ownerless';
store.createTask(HOME, {
  id: OWNERLESS,
  title: 'ownerless approver',
  status: 'active',
  adapter: { slug: 'pb2065', stamp: 't20260913-120001' },
  participants: [],
});
assignParticipant(
  HOME,
  OWNERLESS,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, OWNERLESS, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
const ownerlessPlan = thrown(() => planApprover(WS, { target: REPO, task: OWNERLESS, dryRun: true }));
check(
  ': an ownerless piece cannot lift a writes-main-tree gate',
  ownerlessPlan.threw && /type=result message from worker:orders-api/.test(ownerlessPlan.msg),
  ownerlessPlan.msg,
);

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

const LIVE = path.join(SB, 'live');
mkdirSync(LIVE, { recursive: true });
const LIVE_WS = path.join(LIVE, 'ws');
mkdirSync(LIVE_WS, { recursive: true });
writeHostConfig(LIVE_WS, { tools: ['claude', 'cursor', 'codex'] });
writeFileSync(path.join(LIVE_WS, 'AGENTS.md'), 'workspace\n');
g(LIVE_WS, 'init', '-b', 'main');
const LIVE_REPO = path.join(LIVE_WS, 'repos', 'external', 'promptobus');
mkdirSync(LIVE_REPO, { recursive: true });
g(LIVE_REPO, 'init', '-b', 'main');
writeFileSync(path.join(LIVE_REPO, 'AGENTS.md'), 'repo\n');
g(LIVE_REPO, 'add', '.');
g(LIVE_REPO, 'commit', '-m', 'init', '-q');
const LIVE_WT = path.join(LIVE_REPO, '.claude', 'worktrees', 'a2a warden');
const liveWorkerMade = createWorktree(LIVE_REPO, LIVE_WT, 'worktree-promptobus-a2a-warden', 'main');
if (!liveWorkerMade.created) throw new Error(`createWorktree failed: ${liveWorkerMade.error}`);
writeFileSync(path.join(LIVE_WT, 'warden.txt'), 'work\n');
g(LIVE_WT, 'add', '.');
g(LIVE_WT, 'commit', '-m', 'work', '-q');
const LIVE_HOME = path.join(LIVE_WS, '.promptobus');
const LIVE_TASK = 'pb2065-live-cli';
store.createTask(LIVE_HOME, {
  id: LIVE_TASK,
  title: 'live approver cli',
  status: 'active',
  adapter: { slug: 'pb2065', stamp: 't20260913-120002' },
  participants: [],
});
store.upsertParticipant(
  LIVE_HOME,
  LIVE_TASK,
  store.participantRecord('worker:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    branch: 'worktree-promptobus-a2a-warden',
    worktree: LIVE_WT,
    worktreeGeneration: liveWorkerMade.generation,
  }),
);
store.recordWorktreeGeneration(LIVE_HOME, LIVE_TASK, 'worker:warden', liveWorkerMade.generation);
assignParticipant(
  LIVE_HOME,
  LIVE_TASK,
  store.participantRecord('reviewer:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(LIVE_HOME, LIVE_TASK, {
  from: 'reviewer:warden',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
store.upsertParticipant(
  LIVE_HOME,
  LIVE_TASK,
  store.participantRecord('worker:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    branch: 'worktree-promptobus-a2a-warden',
    worktree: LIVE_WT,
    worktreeGeneration: liveWorkerMade.generation,
    sessionId: '00000000-0000-4000-8000-000000000099',
  }),
);
recordOwnerResult(LIVE_HOME, LIVE_TASK, LIVE_WT, 'warden');

const LIVE_BIN = path.join(LIVE, 'bin');
mkdirSync(LIVE_BIN, { recursive: true });
const LIVE_BG = path.join(LIVE, 'bg-raised.txt');
stubCommand(
  LIVE_BIN,
  'claude',
  `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1] ?? '';
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(LIVE_BG)}, JSON.stringify({ name, nativeId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
  process.stdout.write('backgrounded · cafe34 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(LIVE_BG)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(LIVE_BG)}, 'utf8'));
  process.stdout.write(JSON.stringify([{
    id: 'sess-live',
    name: raised.name,
    status: 'running',
    sessionId: raised.nativeId,
  }]));
  process.exit(0);
}
process.exit(0);`,
);
const LIVE_NODE_BIN = path.join(here, '..', 'node_modules', '.bin');
const liveLift = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', LIVE_WT, '--task', LIVE_TASK, '--approver'],
  {
    encoding: 'utf8',
    cwd: LIVE_WS,
    env: {
      ...process.env,
      PROMPTOBUS_HOME: LIVE_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${LIVE_BIN}${path.delimiter}${LIVE_NODE_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  },
);
check(
  ': CLI review --approver registers approver:warden from the worktree command',
  liveLift.status === 0 &&
    liveLift.stdout.includes('approver:warden') &&
    !!store.participantOf(store.readTask(LIVE_HOME, LIVE_TASK), 'approver:warden'),
  `${liveLift.status} ${liveLift.stderr} ${liveLift.stdout}`,
);
check(
  ': approver lift names its own worktree cwd',
  liveLift.stdout.includes(`approver cwd: ${path.join(LIVE_REPO, '.promptobus-worktrees')}`) &&
    !liveLift.stdout.includes('approver cwd: undefined'),
  liveLift.stdout,
);

const liveApprover = store.participantOf(store.readTask(LIVE_HOME, LIVE_TASK), 'approver:warden');
check(
  ': approver record separates the durable clone and the review subject',
  liveApprover?.metadata?.repoAbs === LIVE_REPO &&
    typeof liveApprover?.metadata.assignmentAfterId === 'string' &&
    liveApprover?.metadata?.reviewSubject === LIVE_WT &&
    liveApprover?.metadata?.worktree?.startsWith(path.join(LIVE_REPO, '.promptobus-worktrees') + path.sep) &&
    existsSync(liveApprover.metadata.worktree),
  JSON.stringify(liveApprover?.metadata),
);

const wrongSubject = thrown(() => planApprover(LIVE_WS, { target: LIVE_REPO, task: LIVE_TASK, dryRun: true }));
const reviewedCommand = `promptobus review '${LIVE_WT.replaceAll("'", "'\\''")}' --approver --task ${LIVE_TASK}`;
check(
  ': a clone-root approver lift refuses and gives the exact command for the reviewed worktree',
  wrongSubject.threw &&
    wrongSubject.msg.includes(LIVE_REPO) &&
    /type=result message from reviewer:promptobus.*no participant is recorded/.test(wrongSubject.msg) &&
    wrongSubject.msg.split('\n').includes(`  ${LIVE_WT}: ${reviewedCommand}`),
  wrongSubject.msg,
);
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
const noCurrentSuggestion = thrown(() => planApprover(LIVE_WS, { target: LIVE_REPO, task: staleTask, dryRun: true }));
const noCurrentResult = thrown(() => planApprover(LIVE_WS, { target: LIVE_WT, task: staleTask, dryRun: true }));
check(
  ': stale results and a current result in another task do not supply a hint or unlock the gate',
  noCurrentSuggestion.threw &&
    !noCurrentSuggestion.msg.includes(LIVE_WT) &&
    noCurrentResult.threw &&
    /no result is recorded after its current assignment/.test(noCurrentResult.msg) &&
    !noCurrentResult.msg.includes('--approver --task'),
  `${noCurrentSuggestion.msg}\n${noCurrentResult.msg}`,
);

const BRIEF_TASK = 'pb250-brief';
const BRIEF_FILE = path.join(LIVE, 'assign.md');
writeFileSync(BRIEF_FILE, 'Accept the warden piece.\n');
store.createTask(LIVE_HOME, {
  id: BRIEF_TASK,
  title: 'approver brief',
  status: 'active',
  adapter: { slug: 'pb250', stamp: 't20260925-183000' },
  participants: [],
});
store.upsertParticipant(
  LIVE_HOME,
  BRIEF_TASK,
  store.participantRecord('worker:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    branch: 'worktree-promptobus-a2a-warden',
    worktree: LIVE_WT,
  }),
);
recordOwnerResult(LIVE_HOME, BRIEF_TASK, LIVE_WT, 'warden');
assignParticipant(
  LIVE_HOME,
  BRIEF_TASK,
  store.participantRecord('reviewer:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(LIVE_HOME, BRIEF_TASK, {
  from: 'reviewer:warden',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
const workerBrief = path.join(store.filesDir(LIVE_HOME, BRIEF_TASK), 'brief-warden.md');
mkdirSync(store.filesDir(LIVE_HOME, BRIEF_TASK), { recursive: true });
writeFileSync(workerBrief, 'the worker assignment\n');
const briefLift = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', LIVE_WT, '--task', BRIEF_TASK, '--approver', '--brief', BRIEF_FILE],
  {
    encoding: 'utf8',
    cwd: LIVE_WS,
    env: {
      ...process.env,
      PROMPTOBUS_HOME: LIVE_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${LIVE_BIN}${path.delimiter}${LIVE_NODE_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  },
);
const keptBrief = path.join(store.filesDir(LIVE_HOME, BRIEF_TASK), 'brief-approver-warden.md');
check(
  ': an approver lifted with --brief keeps that assignment in the task files',
  briefLift.status === 0 &&
    existsSync(keptBrief) &&
    readFileSync(keptBrief, 'utf8').includes('Accept the warden piece.') &&
    readFileSync(workerBrief, 'utf8') === 'the worker assignment\n',
  `${briefLift.status} ${briefLift.stderr} ${briefLift.stdout}`,
);
const refusedSubject = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', LIVE_REPO, '--task', BRIEF_TASK, '--approver', '--brief', BRIEF_FILE],
  {
    encoding: 'utf8',
    cwd: LIVE_WS,
    env: {
      ...process.env,
      PROMPTOBUS_HOME: LIVE_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${LIVE_BIN}${path.delimiter}${LIVE_NODE_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  },
);
const refusedNames = readdirSync(store.filesDir(LIVE_HOME, BRIEF_TASK))
  .filter((name) => name.startsWith('brief-'))
  .sort();
check(
  ': a refused approver lift after a kept brief does not write another copy',
  refusedSubject.status !== 0 &&
    refusedSubject.stderr.includes(LIVE_REPO) &&
    refusedSubject.stderr.includes('reviewer:promptobus') &&
    refusedNames.join(',') === 'brief-approver-warden.md,brief-warden.md' &&
    readFileSync(workerBrief, 'utf8') === 'the worker assignment\n',
  `${refusedSubject.status} ${refusedSubject.stderr} names=${refusedNames.join(',')}`,
);
const FAIL_TASK = 'pb250-brief-fail';
store.createTask(LIVE_HOME, {
  id: FAIL_TASK,
  title: 'approver brief fails to start',
  status: 'active',
  adapter: { slug: 'pb250', stamp: 't20260925-183000' },
  participants: [],
});
store.upsertParticipant(
  LIVE_HOME,
  FAIL_TASK,
  store.participantRecord('worker:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    branch: 'worktree-promptobus-a2a-warden',
    worktree: LIVE_WT,
  }),
);
recordOwnerResult(LIVE_HOME, FAIL_TASK, LIVE_WT, 'warden');
assignParticipant(
  LIVE_HOME,
  FAIL_TASK,
  store.participantRecord('reviewer:warden', {
    harness: 'claude',
    repo: 'repos/external/promptobus',
    repoAbs: LIVE_WT,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(LIVE_HOME, FAIL_TASK, {
  from: 'reviewer:warden',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
const failWorkerBrief = path.join(store.filesDir(LIVE_HOME, FAIL_TASK), 'brief-warden.md');
mkdirSync(store.filesDir(LIVE_HOME, FAIL_TASK), { recursive: true });
writeFileSync(failWorkerBrief, 'the worker assignment\n');
const FAIL_BIN = path.join(LIVE, 'fail-bin');
mkdirSync(FAIL_BIN, { recursive: true });
stubCommand(
  FAIL_BIN,
  'claude',
  `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === '--bg') { process.stderr.write('launch refused\\n'); process.exit(1); }
if (args[0] === 'agents' && existsSync(${JSON.stringify(LIVE_BG)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(LIVE_BG)}, 'utf8'));
  process.stdout.write(JSON.stringify([{ id: 'sess-live', name: raised.name, status: 'running', sessionId: raised.nativeId }]));
  process.exit(0);
}
process.exit(0);`,
);
const failedLift = spawnSync(
  process.execPath,
  [CLI, 'promptobus', 'review', LIVE_WT, '--task', FAIL_TASK, '--approver', '--brief', BRIEF_FILE],
  {
    encoding: 'utf8',
    cwd: LIVE_WS,
    env: {
      ...process.env,
      PROMPTOBUS_HOME: LIVE_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${FAIL_BIN}${path.delimiter}${LIVE_NODE_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  },
);
const failedNames = readdirSync(store.filesDir(LIVE_HOME, FAIL_TASK)).filter((name) => name.startsWith('brief-'));
check(
  ': a launch that fails keeps no approver brief',
  failedLift.status !== 0 &&
    failedNames.join(',') === 'brief-warden.md' &&
    readFileSync(failWorkerBrief, 'utf8') === 'the worker assignment\n' &&
    !existsSync(path.join(store.filesDir(LIVE_HOME, FAIL_TASK), 'brief-approver-warden.md')),
  `${failedLift.status} ${failedLift.stderr} names=${failedNames.join(',')}`,
);

const { stallLine } = await import(path.join(here, '..', 'lib', 'status.js'));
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
check(
  ': status relift names the worktree path and approver:warden, not approver:promptobus',
  reliftLine.includes('approver:warden') &&
    reliftLine.includes('--approver') &&
    reliftLine.includes(`"${LIVE_WT}"`) &&
    !reliftLine.includes(`"${LIVE_REPO}"`) &&
    !reliftLine.includes('approver:promptobus'),
  reliftLine,
);

const mcpOrchestrator = await mcpSend(
  'approver:warden',
  { to: 'orchestrator', type: 'status', body: 'approver live via mcp' },
  {
    home: LIVE_HOME,
    task: LIVE_TASK,
    cwd: LIVE_WS,
    env: { CLAUDE_CODE_SESSION_ID: liveApprover.metadata.sessionId },
  },
);
check(
  ': live approver MCP mail reaches the orchestrator with a bus message id',
  mcpOrchestrator.status === 0 &&
    /sent status/.test(`${mcpOrchestrator.stdout}${mcpOrchestrator.stderr}`) &&
    /· id /.test(`${mcpOrchestrator.stdout}${mcpOrchestrator.stderr}`),
  `${mcpOrchestrator.status} ${mcpOrchestrator.stderr} ${mcpOrchestrator.stdout}`,
);

const mcpToWorker = await mcpSend(
  'approver:warden',
  { to: 'worker:warden', type: 'question', body: 'hand-off' },
  {
    home: LIVE_HOME,
    task: LIVE_TASK,
    cwd: LIVE_WS,
    env: { CLAUDE_CODE_SESSION_ID: liveApprover.metadata.sessionId },
  },
);
check(
  ': live approver MCP mail reaches the worker with a bus message id',
  mcpToWorker.status === 0 &&
    /sent question/.test(`${mcpToWorker.stdout}${mcpToWorker.stderr}`) &&
    /· id /.test(`${mcpToWorker.stdout}${mcpToWorker.stderr}`) &&
    store.countInbox(LIVE_HOME, LIVE_TASK, 'worker:warden') === 1,
  `${mcpToWorker.status} ${mcpToWorker.stderr} ${mcpToWorker.stdout}`,
);

const mcpWorkerReply = await mcpSend(
  'worker:warden',
  { to: 'approver:warden', type: 'answer', body: 'here' },
  {
    home: LIVE_HOME,
    task: LIVE_TASK,
    cwd: LIVE_WS,
    env: { CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-000000000099' },
  },
);
check(
  ': live worker MCP mail reaches the approver',
  mcpWorkerReply.status === 0 &&
    /sent answer/.test(`${mcpWorkerReply.stdout}${mcpWorkerReply.stderr}`) &&
    store.countInbox(LIVE_HOME, LIVE_TASK, 'approver:warden') === 1,
  `${mcpWorkerReply.status} ${mcpWorkerReply.stderr} ${mcpWorkerReply.stdout}`,
);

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
check(
  ': spawn --worker approver- still refuses with the reserved prefix words',
  spawnReserved.status !== 0 && spawnReserved.stderr.includes('prefix is taken by the approver'),
  `status=${spawnReserved.status} ${spawnReserved.stderr}`,
);

// A lift that resolves the binary itself, on a build below the ultracode floor.
// Passing `tool` with a version would stay green if the read were deleted.
const ULTRA_TASK = 'pb2065-ultra';
store.createTask(HOME, {
  id: ULTRA_TASK,
  title: 'approver ultracode',
  status: 'active',
  adapter: { slug: 'pb2065', stamp: 't20260913-170100' },
  participants: [],
});
recordOwnerResult(HOME, ULTRA_TASK, REPO);
assignParticipant(
  HOME,
  ULTRA_TASK,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'repos/demo_team/orders-api',
    repoAbs: REPO,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, ULTRA_TASK, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'review done',
});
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
check(
  ': an approver without a tool seam refuses unsupported managed hook capability',
  ultraApprover.status === 1 &&
    ultraApproverText.includes('2.0.0') &&
    ultraApproverText.includes('Claude Code >=2.1.295') &&
    !/DEFAULT effort/.test(ultraApproverText),
  `status=${ultraApprover.status} ${ultraApproverText}`,
);

const { claudeDriver } = await import(path.join(here, '..', 'lib', 'driver-claude.js'));
const { stop } = await import(path.join(here, '..', 'lib', 'stop.js'));
const RETRY_BIN = path.join(SB, 'retry-bin');
const RETRY_BG = path.join(SB, 'retry-session.txt');
stubCommand(
  RETRY_BIN,
  'claude',
  `import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1] ?? '';
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(RETRY_BG)}, JSON.stringify({ name, nativeId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
  process.stdout.write('backgrounded · cafe34 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(RETRY_BG)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(RETRY_BG)}, 'utf8'));
  process.stdout.write(JSON.stringify([{ id: 'sess-retry', name: raised.name, status: 'running', sessionId: raised.nativeId }]));
  process.exit(0);
}
if (args[0] === 'stop') { rmSync(${JSON.stringify(RETRY_BG)}, { force: true }); process.exit(0); }
process.stdout.write('[]');`,
);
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
  let refused = '';
  try {
    await capture(() => approverLift(WS, liftOptions));
  } catch (e) {
    refused = e.message ?? String(e);
  }
  const pending = store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api');
  check(
    ': a refused relift retains the previous launch-layer ownership in its pending record',
    refused.includes(layerFile) &&
      pending?.metadata?.pending === true &&
      JSON.stringify(pending.metadata.launchLayer) === JSON.stringify(first.metadata.launchLayer) &&
      readFileSync(layerFile, 'utf8') === 'foreign edit\n',
    `${refused} ${JSON.stringify(pending?.metadata)}`,
  );
  writeFileSync(layerFile, originalBytes);
  await capture(() => approverLift(WS, liftOptions));
  const restored = store.participantOf(store.readTask(HOME, TASK), 'approver:orders-api');
  check(
    ': restoring the bytes permits relift of the same approver worktree',
    restored?.metadata?.pending !== true &&
      !!restored?.metadata?.session &&
      restored.metadata.worktree === first.metadata.worktree &&
      readFileSync(layerFile).equals(originalBytes),
    JSON.stringify(restored?.metadata),
  );
} finally {
  retryService.restore();
  claudeDriver.prepare = originalPrepare;
  process.env.PATH = priorPath;
  if (priorWarden === undefined) delete process.env.PROMPTOBUS_WARDEN;
  else process.env.PROMPTOBUS_WARDEN = priorWarden;
}

const { sweep } = await import(path.join(here, '..', 'lib', 'sweep.js'));
const { createRegistry } = await import(path.join(here, '..', 'dist', 'index.js'));
const lifecycleTree = liveApprover.metadata.worktree;
const lifecycleBranch = liveApprover.metadata.branch;
const workerHead = spawnSync('git', ['-C', LIVE_WT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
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
check(
  ': the real approver branch publishes by a clone-keyed fast-forward',
  published.status === 0 &&
    spawnSync('git', ['-C', LIVE_REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() ===
      spawnSync('git', ['-C', lifecycleTree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
  `${published.status} ${published.stderr} ${published.stdout}`,
);

const postPublication = planReview(LIVE_WS, { target: lifecycleTree, task: LIVE_TASK, dryRun: true });
const reviewOutput = await capture(() => review(LIVE_WS, { target: lifecycleTree, task: LIVE_TASK, dryRun: true }));
check(
  ': reviewing the published approver worktree uses its recorded base and still sees the acceptance diff',
  postPublication.baseLine.includes(liveApprover.metadata.baseSha) &&
    postPublication.diff.includes('warden.txt') &&
    !reviewOutput.includes('no changes — nothing to review'),
  `${postPublication.baseLine}\n${postPublication.diff.slice(0, 400)}\n${reviewOutput.slice(0, 400)}`,
);

const workerForSweep = store.participantOf(store.readTask(LIVE_HOME, LIVE_TASK), 'worker:warden');
store.upsertParticipant(LIVE_HOME, LIVE_TASK, {
  ...workerForSweep,
  sessionRef: 'worker-warden-ref',
  metadata: { ...workerForSweep.metadata, repoAbs: LIVE_REPO },
});
let approverAlive = true;
const lifecycleDriver = {
  ...claudeDriver,
  inspect: (ref) => ({
    state: ref === liveApprover.sessionRef && approverAlive ? 'alive' : 'gone',
    busy: false,
    stall: null,
    id: ref,
    note: null,
  }),
  stop: async () => {
    approverAlive = false;
    return { ok: true, stopped: true, note: 'closed' };
  },
  sweepParticipant: () => {},
};
const lifecycleRegistry = createRegistry({ drivers: { claude: lifecycleDriver }, fallback: 'claude' });
store.bindSessionIdentity(() => ({ id: liveApprover.metadata.sessionId }));
const workerSweep = await capture(() =>
  sweep(LIVE_WS, { task: LIVE_TASK, address: 'worker:warden' }, { registry: lifecycleRegistry }),
);
check(
  ': the published acceptance lets sweep remove the worker branch before the approver',
  !existsSync(LIVE_WT) &&
    spawnSync('git', ['-C', LIVE_REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-a2a-warden'], {
      encoding: 'utf8',
    }).status !== 0,
  workerSweep,
);

const liveSweep = await expectFail(() =>
  sweep(LIVE_WS, { task: LIVE_TASK, address: 'approver:warden' }, { registry: lifecycleRegistry }),
);
check(
  ': an approver worktree stays while its real lifted session is alive',
  liveSweep.failed && liveSweep.out.includes('session is still alive') && existsSync(lifecycleTree),
  liveSweep.out,
);
await capture(() => stop(LIVE_WS, { task: LIVE_TASK, address: 'approver:warden' }, { registry: lifecycleRegistry }));
const approverSweep = await capture(() =>
  sweep(LIVE_WS, { task: LIVE_TASK, address: 'approver:warden' }, { registry: lifecycleRegistry }),
);
check(
  ': stop then sweep removes the accepted approver worktree and branch',
  !existsSync(lifecycleTree) &&
    spawnSync('git', ['-C', LIVE_REPO, 'rev-parse', '--verify', '--quiet', lifecycleBranch], { encoding: 'utf8' })
      .status !== 0,
  approverSweep,
);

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
const unmergedSweep = await capture(() =>
  sweep(LIVE_WS, { task: LIVE_TASK, address: 'approver:unmerged' }, { registry: lifecycleRegistry }),
);
check(
  ': sweep keeps an unmerged approver worktree and branch',
  existsSync(unmergedTree) &&
    spawnSync('git', ['-C', LIVE_REPO, 'rev-parse', '--verify', '--quiet', unmergedBranch], { encoding: 'utf8' })
      .status === 0 &&
    unmergedSweep.includes('left in place'),
  unmergedSweep,
);

// The approver lift runs a declared generator after its dependency install, as spawn does: the
// npm stub installs the tool the generator names, so the earlier order fails with "Cannot find module".
const GEN_ADAPTER = 'generated-adapter.md';
const GEN_TOOL = path.join('node_modules', 'gen-tool', 'gen.js');
const GEN_TOOL_CODE = `require('node:fs').writeFileSync(${JSON.stringify(GEN_ADAPTER)}, 'adapter');`;
const GEN_BIN = path.join(SB, 'gen-bin');
const GEN_BG = path.join(SB, 'gen-session.txt');
stubCommand(
  GEN_BIN,
  'claude',
  `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1] ?? '';
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(GEN_BG)}, JSON.stringify({ name, nativeId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
  process.stdout.write('backgrounded · cafe35 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(GEN_BG)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(GEN_BG)}, 'utf8'));
  process.stdout.write(JSON.stringify([{ id: 'sess-gen', name: raised.name, status: 'running', sessionId: raised.nativeId }]));
  process.exit(0);
}
process.stdout.write('[]');`,
);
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
  assignParticipant(
    HOME,
    task,
    store.participantRecord(`reviewer:${name}`, {
      harness: 'claude',
      repo: `repos/demo_team/${name}`,
      repoAbs: repo,
      started: assignedAt,
      reviewAssignedAt: assignedAt,
    }),
  );
  store.sendMessage(HOME, task, {
    from: `reviewer:${name}`,
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'review done',
  });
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

const installed = await liftWithGenerator(
  'gen-api',
  ['node', GEN_TOOL],
  `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync(${JSON.stringify(path.dirname(GEN_TOOL))}, { recursive: true });
writeFileSync(${JSON.stringify(GEN_TOOL)}, ${JSON.stringify(GEN_TOOL_CODE)});`,
);
const installedStatus = installed.tree
  ? spawnSync('git', ['-C', installed.tree, 'status', '--porcelain'], { encoding: 'utf8' })
  : null;
check(
  ': a fresh approver worktree runs the declared generator after npm ci, and tracked files stay clean',
  !!installed.tree &&
    existsSync(path.join(installed.tree, GEN_ADAPTER)) &&
    installedStatus?.status === 0 &&
    installedStatus.stdout.trim() === '' &&
    installed.out.indexOf('worktree dependencies installed') >= 0 &&
    installed.out.indexOf('worktree dependencies installed') <
      installed.out.indexOf('repository skills generated in the worktree'),
  `${installed.tree} · ${installedStatus?.stdout ?? ''} · ${installed.out.slice(-600)}`,
);

// A refused install on the approver path: the generator resolves its tool upward to the clone
// root's copy and succeeds, and the lift says the install refused before it.
const refused = await liftWithGenerator(
  'gen-upward',
  ['node', '-e', "require('gen-tool/gen.js')"],
  "process.stderr.write('ERESOLVE unable to resolve dependency tree\\n'); process.exit(7);",
  { enclosing: true },
);
check(
  ': an approver generator that succeeds after a refused install is reported with the refusal',
  !!refused.tree &&
    existsSync(path.join(refused.tree, GEN_ADAPTER)) &&
    /repository skills generated in the worktree \(.*\), but the dependency install refused before it/.test(
      refused.out,
    ),
  `${refused.tree} · ${refused.out.slice(-600)}`,
);

// --- approver worktree resume, generation continuity, and reviewSubject protection ---
const APPR_GEN_TASK = 'pb301-approver-gen-t20261206-010000';
const APPR_REPO = path.join(WS, 'repos', 'demo_team', 'appr-gen');
mkdirSync(APPR_REPO, { recursive: true });
g(APPR_REPO, 'init', '-b', 'main');
writeFileSync(path.join(APPR_REPO, 'AGENTS.md'), 'appr-gen\n');
g(APPR_REPO, 'add', '.');
g(APPR_REPO, 'commit', '-m', 'init', '-q');
const APPR_WORKER_WT = path.join(APPR_REPO, PROMPTOBUS_WORKTREE_DIR_REL, 'worker-subject');
const workerSubjectMade = createWorktree(APPR_REPO, APPR_WORKER_WT, 'worktree-promptobus-worker-subject', 'main');
writeFileSync(path.join(APPR_WORKER_WT, 'piece.txt'), 'worker piece\n');
g(APPR_WORKER_WT, 'add', 'piece.txt');
g(APPR_WORKER_WT, 'commit', '-m', 'worker piece', '-q');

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
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'dead-worker-appr-gen',
    repo: 'repos/demo_team/appr-gen',
    repoAbs: APPR_REPO,
    worktree: APPR_WORKER_WT,
    worktreeName: 'worker-subject',
    branch: 'worktree-promptobus-worker-subject',
    worktreeGeneration: workerSubjectMade.generation,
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
assignParticipant(
  HOME,
  APPR_GEN_TASK,
  store.participantRecord('reviewer:appr-gen', {
    harness: 'claude',
    repo: 'repos/demo_team/appr-gen',
    repoAbs: APPR_WORKER_WT,
    started: assignedAt,
    reviewAssignedAt: assignedAt,
  }),
);
store.sendMessage(HOME, APPR_GEN_TASK, {
  from: 'reviewer:appr-gen',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'ok',
});

// 1. Resume approver recorded under .promptobus-worktrees
const apprNewRootWt = path.join(APPR_REPO, PROMPTOBUS_WORKTREE_DIR_REL, 'approver-newroot');
const apprNewRootBranch = 'worktree-promptobus-approver-newroot';
const apprNewRootMade = createWorktree(APPR_REPO, apprNewRootWt, apprNewRootBranch, 'main');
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
const resumedApprPlan = planApprover(WS, {
  target: APPR_WORKER_WT,
  task: APPR_GEN_TASK,
  dryRun: true,
  harness: 'claude',
});
check(
  ': planApprover resumes recorded absolute metadata.worktree under .promptobus-worktrees',
  resumedApprPlan.worktreePath === apprNewRootWt &&
    resumedApprPlan.knownWorktreeGeneration === apprNewRootMade.generation,
  JSON.stringify({ wt: resumedApprPlan.worktreePath, expected: apprNewRootWt }),
);

// 2. Approver refuses mismatched generation marker before reuse or new git worktree add
const apprAdminDir = realpathSync(
  spawnSync('git', ['-C', apprNewRootWt, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim(),
);
writeFileSync(path.join(apprAdminDir, WORKTREE_MARKER_FILE), JSON.stringify({ version: 1, generation: 'tampered' }));
const tamperedAppr = thrown(() =>
  planApprover(WS, { target: APPR_WORKER_WT, task: APPR_GEN_TASK, dryRun: true, harness: 'claude' }),
);
check(
  ': planApprover diagnoses generation mismatch on existing approver worktree',
  tamperedAppr.threw && /generation marker does not match/.test(tamperedAppr.msg),
  tamperedAppr.msg,
);
writeFileSync(
  path.join(apprAdminDir, WORKTREE_MARKER_FILE),
  JSON.stringify({ version: 1, generation: apprNewRootMade.generation }),
);

// 3. Approver refuses ambiguous branch checked out elsewhere before new git worktree add
g(APPR_REPO, 'worktree', 'remove', apprNewRootWt);
const strayApprWt = path.join(APPR_REPO, '.claude', 'worktrees', 'stray-approver-branch');
g(APPR_REPO, 'worktree', 'add', '-q', strayApprWt, apprNewRootBranch);
const strayAppr = thrown(() =>
  planApprover(WS, { target: APPR_WORKER_WT, task: APPR_GEN_TASK, dryRun: true, harness: 'claude' }),
);
check(
  ': planApprover diagnoses branch checked out elsewhere before creating another worktree',
  strayAppr.threw && strayAppr.msg.includes(apprNewRootBranch) && !existsSync(apprNewRootWt),
  strayAppr.msg,
);
g(APPR_REPO, 'worktree', 'remove', strayApprWt);

// 4. Recreated approver worktree at same path & branch is preserved by sweep; valid generation removes ONLY approver tree while keeping reviewSubject worker tree
g(APPR_REPO, 'worktree', 'add', '-q', apprNewRootWt, apprNewRootBranch);
const deadApprDriver = {
  ...claudeDriver,
  inspect: () => ({ state: 'gone', busy: false, stall: null, id: null, note: null }),
  sweepParticipant: () => {},
};
const deadApprReg = createRegistry({ drivers: { claude: deadApprDriver }, fallback: 'claude' });
store.bindSessionIdentity(() => ({ id: 'owner-appr-gen' }));
const recreatedApprSweep = await capture(() =>
  sweep(WS, { task: APPR_GEN_TASK, address: 'approver:appr-gen' }, { registry: deadApprReg }),
);
check(
  ': sweep preserves recreated approver worktree at same path and branch',
  existsSync(apprNewRootWt) &&
    spawnSync('git', ['-C', APPR_REPO, 'rev-parse', '--verify', '--quiet', apprNewRootBranch], { encoding: 'utf8' })
      .status === 0 &&
    /left in place/.test(recreatedApprSweep),
  recreatedApprSweep,
);

// Restore valid generation via createWorktree so continuity is proven, then sweep approver:
// approver's own worktree is removed, while worker's reviewSubject worktree stays untouched!
g(APPR_REPO, 'worktree', 'remove', apprNewRootWt);
const restoredApprMade = createWorktree(APPR_REPO, apprNewRootWt, apprNewRootBranch, 'main');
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
    worktreeGeneration: restoredApprMade.generation,
  }),
);
store.recordWorktreeGeneration(HOME, APPR_GEN_TASK, 'approver:appr-gen', restoredApprMade.generation);
const ownedApprSweep = await capture(() =>
  sweep(WS, { task: APPR_GEN_TASK, address: 'approver:appr-gen' }, { registry: deadApprReg }),
);
check(
  ': sweep removes proven owned approver worktree while preserving worker reviewSubject tree',
  !existsSync(apprNewRootWt) &&
    existsSync(APPR_WORKER_WT) &&
    spawnSync('git', ['-C', APPR_REPO, 'rev-parse', '--verify', '--quiet', apprNewRootBranch], { encoding: 'utf8' })
      .status !== 0 &&
    spawnSync('git', ['-C', APPR_REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-worker-subject'], {
      encoding: 'utf8',
    }).status === 0,
  ownedApprSweep,
);

// 5. done on approver pointing to worker's tree protects worker's tree from approver step removal
const PROTECT_TASK = 'pb301-appr-protect-t20261206-020000';
store.createTask(HOME, {
  id: PROTECT_TASK,
  title: 'done protects worker tree from approver',
  status: 'active',
  owner: 'owner-appr-gen',
  adapter: { slug: 'pb301', stamp: 't20261206-020000' },
  participants: [],
});
store.upsertParticipant(
  HOME,
  PROTECT_TASK,
  store.participantRecord('worker:appr-gen', {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'alive-worker-protect',
    repo: 'repos/demo_team/appr-gen',
    repoAbs: APPR_REPO,
    worktree: APPR_WORKER_WT,
    worktreeName: 'worker-subject',
    branch: 'worktree-promptobus-worker-subject',
    worktreeGeneration: workerSubjectMade.generation,
  }),
);
store.recordWorktreeGeneration(HOME, PROTECT_TASK, 'worker:appr-gen', workerSubjectMade.generation);
store.upsertParticipant(
  HOME,
  PROTECT_TASK,
  store.participantRecord('approver:appr-gen', {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'dead-appr-protect',
    repo: 'repos/demo_team/appr-gen',
    repoAbs: APPR_REPO,
    reviewSubject: APPR_WORKER_WT,
    worktree: APPR_WORKER_WT,
    worktreeName: 'worker-subject',
    branch: 'worktree-promptobus-worker-subject',
    worktreeGeneration: workerSubjectMade.generation,
  }),
);
store.recordWorktreeGeneration(HOME, PROTECT_TASK, 'approver:appr-gen', workerSubjectMade.generation);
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
check(
  ': done protects worker tree when approver record shares its path',
  existsSync(APPR_WORKER_WT) && /belongs to the owner step and stays in place/.test(protectOut),
  protectOut,
);
store.bindSessionIdentity(null);
