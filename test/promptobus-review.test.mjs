import {
  cpSync,
  realpathSync,
  rmSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  utimesSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import './home.mjs';
import './routing-fixture.mjs';
import { shellQuote } from '../dist/fs/shell.js';
import {
  captureLaunch,
  assertOldClaude,
  assertRole,
  oldClaudeTool,
  assertRules,
  assertSessionStart,
  runRole,
  runCli,
  assertCliRefusal,
  git,
  withContact,
} from './role-launch.mjs';
import { commandReceipts, readStopConfirmation } from '../lib/codex-command-receipts.js';
import { codexStateHome, sessionKey } from '../lib/codex-session.js';
import { reviewerFiles } from '../lib/reviewer-files.js';
import { retainNativeStop } from '../lib/native-lifecycle.js';
import { makeSandbox, ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
import { capture, expectThrow, quiet } from './console.mjs';
import {
  ATTACHMENT_CONTRACT,
  GATE_LINE_COUNTS,
  GATE_LINE_VERIFICATION,
  GATE_RECORD_SCHEMA,
  HANDOVER_CHECKS,
  HANDOVER_RECORD_SCHEMA,
  RESULT_BODY_MAX,
} from '../lib/handoff.js';
ownedServiceFixture();
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
const SB = realpathSync(makeSandbox('promptobus-promptobus-review-'));
process.env.PROMPTOBUS_CODEX_HOME = path.join(SB, 'native-state');
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_PATH = path.join(here, '..', 'package.json');
const PACKAGE_VERSION = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).version;
const reviewUrl = new URL('../lib/review.js', import.meta.url).href;
const { planReview, review, requireStepResults, denyToolsRefusal, writeDiff } = await import(reviewUrl);
const { EFFORT_LEVELS, REVIEWER_DENY, SESSION_ENV_DROP } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href
);
const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
function stoppedCodexFixture(home, task) {
  const p = store.participantOf(store.readTask(home, task), 'reviewer:orders-api');
  const record = {
    home,
    task,
    address: 'reviewer:orders-api',
    ref: p.sessionRef,
    launchId: p.metadata.nativeLaunchId ?? 'fixture-' + task,
    threadId: p.metadata.sessionId,
    holderPid: 2147483646,
    appPid: 2147483645,
  };
  const file = path.join(codexStateHome(), 'receipts', sessionKey(record.ref), sessionKey(record.launchId) + '.jsonl');
  const receipt = commandReceipts(file, { format: 1, ...record });
  const deadlineAt = Date.now() + 5000;
  receipt.append('stop/requested', { threadId: record.threadId, deadlineAt });
  receipt.append('app-server/close', { code: 0, signal: null });
  receipt.append('stop/confirmed', {
    ...record,
    commands: [],
    appClose: { code: 0, signal: null },
    deadlineAt,
    originalToolReceipt: 'not synthesized',
  });
  assert.ok(readStopConfirmation(file, record).ok);
  store.withTaskLock(home, task, () => retainNativeStop(record, file));
}
const { status } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);
const { GUARD_HOOK_EVENT, managedGuardHookCommand } = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'hooks.js')).href
);
const WS = path.join(SB, 'ws');
mkdirSync(WS, { recursive: true });
writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');
writeHostConfig(WS, { tools: ['claude'] });
const multiHost = hostOf(WS, { config: { tools: ['claude', 'cursor', 'codex', 'opencode'] } });
mkdirSync(path.join(WS, '.claude'), { recursive: true });
writeFileSync(
  path.join(WS, '.claude', 'settings.json'),
  JSON.stringify(
    {
      skillOverrides: { 'unneeded-skill': 'off' },
    },
    null,
    2,
  ),
);
git(WS, 'init', '-b', 'main');
const REPO = path.join(WS, 'repos', 'demo_team', 'orders-api');
mkdirSync(REPO, { recursive: true });
git(REPO, 'init', '-b', 'main');
writeFileSync(path.join(REPO, 'AGENTS.md'), 'Repository rules.\n');
writeFileSync(path.join(REPO, 'a.txt'), 'v1\n');
git(REPO, 'add', '.');
git(REPO, 'commit', '-m', 'init', '-q');
git(REPO, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
git(REPO, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
writeFileSync(path.join(REPO, 'a.txt'), 'v2\n');
writeFileSync(path.join(REPO, 'new.txt'), 'a new file\n');

await test('A new reviewer requires a nonblank title', () => {
  const unnamed = expectThrow(() => planReview(WS, { target: REPO }));
  assert.ok(unnamed.threw);
  assert.match(unnamed.msg, /opens a new task/);
  assert.match(unnamed.msg, /--title/);

  const blankTitle = expectThrow(() => planReview(WS, { target: REPO, title: '  ' }));
  assert.ok(blankTitle.threw);
  assert.match(blankTitle.msg, /--title/);
});

const CLEAN = path.join(WS, 'repos', 'demo_team', 'clean-api');
// Copy only standalone repositories. Git creates each linked worktree against its own copy.
const template = path.join(SB, 'clean-template');
mkdirSync(template);
git(template, 'init', '-b', 'main');
writeFileSync(path.join(template, 'a.txt'), 'v1\n');
git(template, 'add', '.');
git(template, 'commit', '-m', 'init', '-q');
const copyCleanRepo = (dir) => cpSync(template, dir, { recursive: true, errorOnExist: true, force: false });
copyCleanRepo(CLEAN);
const NOT_A_REPO = path.join(SB, 'ne-repozitorij');
mkdirSync(NOT_A_REPO, { recursive: true });

await test('A clean checkout needs no title because it opens no task', async () => {
  const cleanOut = await capture(() => review(WS, { target: CLEAN }));
  assert.match(cleanOut, /nothing to review/);
  assert.match(cleanOut, /tree clean/);
  assert.doesNotMatch(cleanOut, /--title/);
});

await test('A non-Latin title survives even when the machine id has no slug', () => {
  const cjk = planReview(WS, { target: REPO, title: '日本語の作業' });
  assert.equal(cjk.createNew?.title, '日本語の作業');
  assert.equal(cjk.createNew.adapter.slug, undefined);
  assert.match(cjk.taskId, /^t\d{8}-\d{6}$/);
  assert.ok(
    (cjk.warnings ?? []).some((w) => w.includes('日本語の作業') && /machine stamp/.test(w)),
    'the id of such a task is a machine stamp, and that is said out loud, not silently',
  );
  assert.equal(cjk.name.includes('日本語の作業'), true);
});

await test('Missing targets suggest commands only for eligible working directories', () => {
  const LONELY = path.join(WS, 'repos', 'lonely-api');
  mkdirSync(LONELY, { recursive: true });
  git(LONELY, 'init', '-b', 'main');
  const cwd0 = process.cwd();
  let noTarget;
  let noTargetDry;
  let noTargetFlags;
  let outsideRepos;
  let shallowClone;
  let notARepo;
  try {
    process.chdir(REPO);
    noTarget = expectThrow(() => planReview(WS, {}));
    noTargetDry = expectThrow(() => planReview(WS, { dryRun: true }));
    noTargetFlags = expectThrow(() => planReview(WS, { task: 'no-such', title: 'my work', dryRun: true }));
    process.chdir(WS);
    outsideRepos = expectThrow(() => planReview(WS, {}));
    process.chdir(LONELY);
    shallowClone = expectThrow(() => planReview(WS, {}));

    process.chdir(SB);
    notARepo = expectThrow(() => planReview(WS, {}));
  } finally {
    process.chdir(cwd0);
  }

  const notGit = planReview(WS, { target: NOT_A_REPO });
  assert.equal(notGit.refusal, `${NOT_A_REPO}: not a git repository`);
  assert.ok(noTarget.threw);
  assert.match(noTarget.msg, /repository path is required/);
  assert.match(noTarget.msg, /There is no resolve from the current directory/);
  assert.match(noTarget.msg, /The repository of the current directory is repos\/demo_team\/orders-api/);
  assert.equal(noTarget.msg.includes(`promptobus review "${REPO}"`), true);
  assert.ok(noTargetFlags.threw);
  assert.equal(
    noTargetFlags.msg.includes(`promptobus review "${REPO}" --task no-such --title "my work" --dry-run`),
    true,
  );
  assert.ok(noTargetDry.threw);
  assert.match(noTargetDry.msg, /repository path is required/);
  assert.ok(outsideRepos.threw);
  assert.match(outsideRepos.msg, /outside the workspace/);
  assert.doesNotMatch(outsideRepos.msg, /repeat with it/);
  assert.ok(shallowClone.threw);
  assert.match(shallowClone.msg, /repository path is required/);
  assert.match(shallowClone.msg, /repeat with it/);
  assert.ok(notARepo.threw);
  assert.match(notARepo.msg, /not in a git repository/);
  assert.doesNotMatch(notARepo.msg, /repeat with it/);
});

let plan;

await test('Reviewer identity, hooks, diff and session name follow the selected repository', () => {
  plan = planReview(WS, { target: REPO, title: 'orchestrator work in orders-api' });
  const splitRuntimeHost = hostOf(WS);
  splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];

  const splitRuntimePlan = planReview(splitRuntimeHost, { target: REPO, title: 'orchestrator work in orders-api' });
  assert.equal(
    splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`),
    true,
  );
  assert.equal(
    splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
    false,
  );
  assert.equal(plan.address, 'reviewer:orders-api');
  assert.equal(
    plan.prompt.includes(
      `## Whom you may write\n\n- orchestrator (all seven types) in task ${plan.taskId}\n\nThe bus refuses`,
    ),
    true,
  );
  assert.equal(plan.createNew?.id, plan.taskId);
  assert.equal(plan.createNew.title, 'orchestrator work in orders-api');
  assert.equal(plan.createNew.adapter.slug, store.slugify(plan.createNew.title));
  assert.ok(plan.taskId.startsWith(`${plan.createNew.adapter.slug}-t`));
  assert.match(plan.diff, /a\.txt/);
  assert.equal(plan.untracked.includes('new.txt'), true);
  assert.equal(plan.snapshot.clean, false);
  assert.deepEqual(plan.snapshot.modifiedTracked, ['a.txt']);
  assert.equal(
    plan.diff,
    spawnSync('git', ['-C', REPO, '-c', 'core.quotePath=false', 'diff', plan.baseRef], { encoding: 'utf8' }).stdout,
  );
  assert.equal(
    plan.stat,
    spawnSync('git', ['-C', REPO, '-c', 'core.quotePath=false', 'diff', '--stat', plan.baseRef], {
      encoding: 'utf8',
    }).stdout.trim(),
  );
  assert.match(plan.name, /^Review: orchestrator work in orders-api \(\d{4}-\d{4}\)$/);
  assert.equal(plan.argv[plan.argv.indexOf('--name') + 1], plan.name);
  assert.equal(plan.argv.includes('--worktree'), false);
  assert.ok(plan.name.startsWith('Review: '));
});

await test('The preview strips inherited session identity and scopes its lease', () => {
  assert.ok(
    SESSION_ENV_DROP.every((k) => !(k in plan.env)),
    `reviewer's environment: the ancestor's leaking variables are stripped`,
  );
  assert.ok(
    Object.keys(process.env)
      .filter((k) => !SESSION_ENV_DROP.includes(k))
      .every((k) => k in plan.env),
    `reviewer's environment: the ancestor's leaking variables are stripped`,
  );
  assert.ok(
    ['PROMPTOBUS_ROLE', 'PROMPTOBUS_TASK', 'PROMPTOBUS_HOME'].every((k) => !(k in plan.env)),
    `reviewer's environment: there's no bus identity in it`,
  );
  assert.equal(plan.diffPath, path.join(WS, '.promptobus', 'tasks', plan.taskId, 'files', 'review-orders-api.diff'));
  assert.ok(plan.skill == null);
  assert.equal(plan.prompt.includes(path.join(REPO, 'AGENTS.md')), true);
  assert.match(plan.prompt, /machine lease is not yours to take/);
  assert.doesNotMatch(plan.prompt, / lease --as /);
});

await test('Reviewer prompts forbid external writes, waits and unavailable memory tools', () => {
  const unavailableTools = [
    ['search', 'facts'],
    ['save', 'fact'],
  ].map((parts) => parts.join('_'));
  for (const [kind, prompt] of [
    ['review', plan.prompt],
    ['re-review', plan.reReview],
  ]) {
    const leaked = unavailableTools.filter((name) => prompt.includes(name));
    assert.equal(leaked.length, 0, `prompt: standalone ${kind} does not name unavailable memory tools`);
  }
  assert.match(plan.prompt, /read-only/);
  assert.match(plan.prompt, /Do not create, change, delete or publish/);
  assert.match(plan.prompt, /pre-approved/);
  assert.match(plan.prompt, /nothing to wait with/);
  assert.doesNotMatch(plan.prompt, /\bpromptobus wait\b/);
  assert.match(plan.prompt, /listened to by the bus warden/);
  assert.match(plan.prompt, /Work stretches past a couple of minutes of silence/);
  assert.match(plan.prompt, /time estimate/);
  assert.match(plan.prompt, /were not run/);
  assert.match(plan.prompt, /No findings/);
  assert.doesNotMatch(plan.prompt, /report only/);
});

await test('Review criteria cover every finding classification and boundary', () => {
  assert.match(plan.prompt, /The label is the finding's COST/);
  assert.match(plan.prompt, /what breaks, or stays unverified, if nobody fixes it/);
  assert.match(plan.prompt, /The size of the fix is not the label/);
  assert.match(plan.prompt, /A two-line fix is `major` when the cost is high/);
  assert.match(plan.prompt, /a large rewrite stays `minor` when the cost is low/);
  assert.match(plan.prompt, /Do not write in prose that the cost is really higher than the label/);
  assert.match(plan.prompt, /In doubt raise it/);
  assert.match(plan.prompt, /`critical`: it breaks in use, loses data, or grants a right nobody granted\./);
  assert.match(
    plan.prompt,
    /`major`: a stated contract or rule is broken, or a case the change claims to cover stays unchecked\./,
  );
  assert.match(plan.prompt, /`minor`: the cost is local and nothing else depends on it\./);
  assert.equal(plan.prompt.includes(['.', 'agents/base/rules'].join('')), false);
});

await test('Review instructions distinguish committed gates from uncommitted changes', () => {
  assert.equal(plan.prompt.includes(GATE_RECORD_SCHEMA), true);
  assert.match(plan.prompt, /Compare a record's `tree` with the worktree HEAD/);
  assert.match(plan.prompt, /Another sha, a dirty tree, a non-zero exit, or no record at all/);
  assert.match(plan.prompt, /do not refuse over it/);
  assert.equal(plan.prompt.includes(GATE_LINE_COUNTS), true);
  assert.equal(plan.prompt.includes(GATE_LINE_VERIFICATION), true);
  assert.match(plan.prompt, /evidence about the COMMIT at that sha, and about nothing else/);
  assert.match(plan.prompt, /uncommitted changes and untracked files of the subject are outside it/);
  assert.equal(plan.prompt.includes(HANDOVER_RECORD_SCHEMA), true);
  assert.match(plan.prompt, /difference of verdict NAMES against the base commit/);
  assert.match(plan.prompt, /mutation probe with the line it broke/);
  assert.match(plan.prompt, /`git status --porcelain` at both ends of that probe/);
  assert.match(plan.prompt, /every red called environmental with its run on the base commit/);
  assert.match(plan.prompt, /every gate that was not run with its reason/);
  assert.match(plan.prompt, /You produce no such record of your own/);
  assert.match(plan.prompt, /you do not repeat these checks by hand/);
  assert.match(plan.prompt, /neither reads as a pass/);
  assert.match(plan.prompt, /No handover record is attached to this task/);
  assert.match(plan.prompt, /that is not a refusal and not a green/);
  assert.equal(plan.gateRecords.length, 0);
  assert.match(plan.prompt, /No gate record is attached to this task/);
  assert.match(plan.prompt, /cannot do is prove the run happened/);
  assert.match(plan.prompt, /only a re-run on that sha by someone allowed to run/);
});

await test('Reviewer handoff respects the body bound without writing overflow', () => {
  const reviewHandoff = plan.prompt.slice(plan.prompt.indexOf('## Hand-off form'));
  assert.match(plan.prompt, /## Hand-off form/);
  assert.ok(
    ['Done', 'Gate', 'Open', 'Decide'].every(
      (word, i, all) => reviewHandoff.indexOf(`**${word}**`) > (i ? reviewHandoff.indexOf(`**${all[i - 1]}**`) : -1),
    ),
    'the reviewer preamble carries the same header and the same bound as the worker',
  );
  assert.equal(reviewHandoff.includes(`at most ${RESULT_BODY_MAX} characters`), true);
  assert.match(reviewHandoff, /not run, because a reviewer runs nothing/);
  assert.match(reviewHandoff, /produce no filesystem artifact of your own/);
  assert.match(reviewHandoff, /artifact:\{content:/);
  assert.match(reviewHandoff, /not a terminal result/);
  assert.doesNotMatch(reviewHandoff, /attached with artifactPath/);
  assert.equal(plan.settings.permissions.deny.includes('Write'), true);
  assert.match(reviewHandoff, /may \*\*cite\*\* a landed filename another participant sent/);
  assert.ok(
    ['Edit', 'Write', 'NotebookEdit', 'Bash'].every((t) => plan.settings.permissions.deny.includes(t)),
    'read-only: deny overrides writing and executing',
  );
  assert.equal(plan.settings.permissions.deny, REVIEWER_DENY);
});

const classifiedHost = {
  ...multiHost,
  participantServers: () => ({
    servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } },
    external: [],
  }),
  participantDenyTools: (role) =>
    role === 'reviewer'
      ? { tools: [{ server: 'catalog', tool: 'create_entry' }], complete: true }
      : { tools: [], complete: true },
};

await test('MCP classification follows host declarations', () => {
  const classifiedPlan = planReview(classifiedHost, { harness: 'claude', target: REPO, title: 'classified MCP tools' });
  assert.equal(classifiedPlan.settings.permissions.deny.includes('mcp__catalog__create_entry'), true);
  assert.equal(classifiedPlan.settings.permissions.deny.includes('mcp__promptobus__promptobus_send'), false);

  const emptyClassificationHost = {
    ...hostOf(WS),
    participantDenyTools: () => ({ tools: [], complete: true }),
  };

  const emptyClassificationPlan = planReview(emptyClassificationHost, {
    target: REPO,
    title: 'empty MCP classification',
  });
  assert.deepEqual(emptyClassificationPlan.settings.permissions.deny, REVIEWER_DENY);

  const hostWithoutClassification = { ...hostOf(WS) };
  delete hostWithoutClassification.participantDenyTools;

  const noClassificationPlan = planReview(hostWithoutClassification, {
    target: REPO,
    title: 'missing MCP classification',
  });
  assert.deepEqual(noClassificationPlan.settings.permissions.deny, REVIEWER_DENY);
  assert.ok(noClassificationPlan.refusal == null);
});

for (const harness of ['codex', 'cursor']) {
  await test(`${harness} refuses an external server with no classification member`, () => {
    const host = { ...classifiedHost, commandName: 'missing-review-classification' };
    delete host.participantDenyTools;
    const { refusal } = planReview(host, { target: REPO, title: `missing ${harness} classification`, harness });
    assert.match(refusal, /missing-review-classification/);
    assert.match(refusal, /catalog/);
  });
}

await test('Malformed Cursor classifications cannot grant write access', () => {
  const malformedCursorHost = {
    ...classifiedHost,
    commandName: 'malformed-cursor-host',
    participantDenyTools: () => ({
      tools: [
        { server: 'catalog', tool: 'create_entry' },
        { server: 'catalog' },
        { server: 'promptobus', tool: 'promptobus_send' },
      ],
      complete: true,
    }),
  };

  const malformedCursorPlan = planReview(malformedCursorHost, {
    target: REPO,
    title: 'malformed Cursor classification',
    harness: 'cursor',
  });
  assert.equal(typeof malformedCursorPlan.refusal, 'string');
  assert.match(malformedCursorPlan.refusal, /malformed/);
  assert.match(malformedCursorPlan.refusal, /catalog/);
});

await test('Codex refuses legacy classification arrays', () => {
  const legacyArrayCodexHost = {
    ...classifiedHost,
    commandName: 'legacy-array-review-host',
    participantDenyTools: () => [{ server: 'catalog', tool: 'create_entry' }],
  };

  const legacyArrayCodexPlan = planReview(legacyArrayCodexHost, {
    target: REPO,
    title: 'legacy Codex classification',
    harness: 'codex',
  });
  assert.equal(typeof legacyArrayCodexPlan.refusal, 'string');
  assert.match(legacyArrayCodexPlan.refusal, /pre-\{ tools, complete \} shape/);
});

const readSkill = path.join(WS, '.codex', 'skills', 'review-reader');
mkdirSync(readSkill, { recursive: true });
writeFileSync(path.join(readSkill, 'SKILL.md'), '# Review reader\n');
const skillHost = {
  ...classifiedHost,
  resolveRepoModule: () => ({ name: 'review-reader', meta: { review: { skill: 'review-reader' } } }),
  reviewSkillDir: () => readSkill,
};

for (const harness of ['claude', 'cursor']) {
  await test(`${harness} disallows edits and command starts even with a review skill`, () => {
    const subject =
      harness === 'claude'
        ? plan
        : planReview(classifiedHost, { target: REPO, title: 'classified Cursor tools', harness });
    const reader = planReview(skillHost, { target: REPO, title: `${harness} reader`, harness });
    assert.match(
      subject.prompt,
      /- File edits and command starts are disabled for you by the mechanism\. Edit nothing/,
    );
    assert.match(reader.prompt, /Skip steps that need a write, a command start, or an unavailable MCP server/);
    assert.match(subject.prompt, /not run, because a reviewer runs nothing/);
    if (harness === 'claude') return;
    assert.equal(subject.settings.permissions.deny.includes('Mcp(catalog:create_entry)'), true);
    assert.equal(subject.settings.permissions.deny.includes('Write(**)'), true);
    assert.equal(subject.settings.permissions.deny.includes('Shell(**)'), true);
    assert.equal(JSON.stringify(subject.settings).includes('mcp__catalog__create_entry'), false);
    assert.ok(subject.refusal == null);
  });
}
await test('Codex uses a read-only sandbox and excludes classified writes from MCP', () => {
  const reader = planReview(skillHost, { target: REPO, title: 'codex reader', harness: 'codex' });

  const codexClassifiedPlan = planReview(classifiedHost, {
    target: REPO,
    title: 'classified Codex tools',
    harness: 'codex',
  });
  assert.equal(
    codexClassifiedPlan.prompt.includes('Shell execution tools are disabled and the sandbox is read-only.'),
    true,
  );
  assert.equal(
    codexClassifiedPlan.prompt.includes('reviewer_files read_file, read_files, list_files and search_text MCP tools'),
    true,
  );
  assert.match(codexClassifiedPlan.prompt, /Do not run builds, tests or analyzers/);
  assert.equal(
    reader.prompt.includes('Skip steps that need a write, a command that builds, tests or runs an analyzer'),
    true,
  );
  assert.equal(
    codexClassifiedPlan.prompt.includes('not run, because a reviewer runs no gates or mechanical checks'),
    true,
  );
  assert.equal(
    codexClassifiedPlan.prompt.includes('File edits and command starts are disabled for you by the mechanism.'),
    false,
  );
  assert.equal(codexClassifiedPlan.settings.sandbox, 'read-only');
  assert.equal(codexClassifiedPlan.settings.approvalPolicy, 'on-request');
  assert.equal(JSON.stringify(codexClassifiedPlan.settings).includes('mcp__catalog__create_entry'), false);
  assert.equal(codexClassifiedPlan.mcpConfig.mcpServers.catalog.disabled_tools?.join(','), 'create_entry');
  assert.match(codexClassifiedPlan.prompt, /no MCP server but the ones the mechanism gave it/);
  assert.match(codexClassifiedPlan.prompt, /isolated Codex home/);
  assert.doesNotMatch(codexClassifiedPlan.prompt, /personal MCP set/);
  assert.match(codexClassifiedPlan.prompt, /absent from the thread's tool inventory, measured/);
  assert.doesNotMatch(codexClassifiedPlan.prompt, /was not observed/);
  assert.match(codexClassifiedPlan.prompt, /[Ee]very external MCP write is forbidden by this prompt as well/);
});

await test('Codex requires complete classification for external servers', () => {
  const incompleteCodexHost = {
    ...classifiedHost,
    commandName: 'incomplete-review-host',
    participantDenyTools: () => ({
      tools: [],
      complete: false,
    }),
  };

  const incompleteCodexPlan = planReview(incompleteCodexHost, {
    target: REPO,
    title: 'incomplete Codex classification',
    harness: 'codex',
  });
  assert.equal(typeof incompleteCodexPlan.refusal, 'string');
  assert.match(incompleteCodexPlan.refusal, /incomplete-review-host/);
  assert.match(incompleteCodexPlan.refusal, /catalog/);

  const completeCodexHost = {
    ...incompleteCodexHost,
    participantDenyTools: () => ({
      tools: [{ server: 'catalog', tool: 'create_entry' }],
      complete: true,
    }),
  };

  const completeCodexPlan = planReview(completeCodexHost, {
    target: REPO,
    title: 'complete Codex classification',
    harness: 'codex',
  });
  assert.ok(completeCodexPlan.refusal == null);
  assert.equal(completeCodexPlan.mcpConfig.mcpServers.catalog.disabled_tools?.join(','), 'create_entry');
});

await test('Read-only launch refuses drivers without deny support', () => {
  const denyLess = denyToolsRefusal({ id: 'bezrukiy', capabilities: { denyTools: false } });
  assert.equal(typeof denyLess, 'string');
  assert.equal(denyLess.includes('bezrukiy'), true);
  assert.match(denyLess, /cannot strip/);
  assert.match(denyLess, /would write/);
  assert.equal(denyToolsRefusal(plan.driver), null);
  assert.equal(
    plan.mcpConfigPath,
    store.participantMcpPath(store.promptobusHome(WS, hostOf(WS)), plan.taskId, plan.address),
  );
  assert.equal(
    plan.settingsPath,
    store.participantSettingsPath(store.promptobusHome(WS, hostOf(WS)), plan.taskId, plan.address),
  );
  assert.ok(path.basename(plan.mcpConfigPath).startsWith('reviewer-'));
  assert.equal(plan.settings.enableAllProjectMcpServers, true);
  assert.equal(plan.settings.viewMode, 'focus');
  assert.equal(plan.argv.includes('--settings'), true);
  assert.equal(plan.argv[plan.argv.indexOf('--settings') + 1], plan.settingsPath);
  assert.equal(plan.argv[plan.argv.indexOf('--allowedTools') + 1], 'mcp__promptobus');
  assert.equal(plan.argv[plan.argv.length - 1], plan.prompt);
  assert.ok(plan.pluginDir == null);
  assert.equal(plan.argv.includes('--plugin-dir'), false);
  assert.equal(plan.settings.enabledPlugins, undefined);
  assert.equal(plan.settings.extraKnownMarketplaces, undefined);
});

await test('Standalone preview lists allowed tools, rules and directories', async () => {
  const standaloneDryRun = await capture(() =>
    review(WS, {
      target: REPO,
      title: 'standalone plugin warning',
      dryRun: true,
    }),
  );
  assert.equal(standaloneDryRun.includes('plugin directory is missing'), false);
  assert.match(standaloneDryRun, /workspace skills: not attached — .*ships no workspace-skills plugin/);
  assert.equal(plan.settings.skillOverrides?.['unneeded-skill'], 'off');

  const rsrv = plan.mcpConfig.mcpServers;
  assert.equal(Object.keys(rsrv).join(','), 'promptobus');

  const rallowed = plan.argv.slice(plan.argv.indexOf('--allowedTools') + 1, plan.argv.indexOf('--add-dir'));
  assert.ok(
    Object.keys(rsrv).every((n) => rallowed.includes(`mcp__${n}`)),
    'argv: every delivered server is pre-approved — the reviewer is raised without --permission-mode',
  );
  assert.equal(rallowed.length, Object.keys(rsrv).length);
  assert.equal(plan.module.level, 'info');
  assert.match(plan.module.text, /workspace module does not apply — standalone host/);
  assert.equal(plan.argv[plan.argv.indexOf('--model') + 1], 'opus');

  const reviewAddDir = plan.argv.indexOf('--add-dir');
  assert.equal(plan.argv.includes(path.dirname(plan.diffPath)), true);
  assert.ok(plan.argv.indexOf(path.dirname(plan.diffPath)) > plan.argv.indexOf('--add-dir'));
  assert.ok(reviewAddDir > 0);
  assert.ok(plan.ruleDirs.length > 0);
  assert.ok(
    plan.ruleDirs.every((d, i) => plan.argv[reviewAddDir + 1 + i] === d),
    'argv: rule directories are opened with --add-dir — the reviewer will not stall reading the rules',
  );
  assert.equal(plan.mcpConfig.mcpServers['promptobus'].env.PROMPTOBUS_ROLE, plan.address);
  assert.equal(plan.mcpConfig.mcpServers['promptobus'].env.PROMPTOBUS_TASK, plan.taskId);
});

await test('Default arguments omit effort and permission mode unless overridden', async () => {
  assert.equal(plan.effort, null);
  assert.equal(plan.argv.includes('--effort'), false);
  assert.equal(plan.permissionMode, null);
  assert.equal(plan.argv.includes('--permission-mode'), false);

  const withMode = await quiet(() =>
    review(WS, {
      target: REPO,
      title: 'orchestrator work in orders-api',
      dryRun: true,
      permissionMode: 'acceptEdits',
    }),
  );
  assert.equal(withMode.permissionMode, 'acceptEdits');
  assert.equal(withMode.argv[withMode.argv.indexOf('--permission-mode') + 1], 'acceptEdits');
});

await test('Requested effort appears in the preview without an effective-value claim', async () => {
  const { plan: withEffort, output: dryEffort } = await captureLaunch(() =>
    review(WS, {
      target: REPO,
      title: 'orchestrator work in orders-api',
      dryRun: true,
      effort: 'high',
    }),
  );
  assert.equal(withEffort.effort, 'high');
  assert.equal(withEffort.argv[withEffort.argv.indexOf('--effort') + 1], 'high');
  assert.equal(withEffort.argv.indexOf('--effort'), withEffort.argv.indexOf('--model') + 2);
  assert.equal(withEffort.argv.at(-1), withEffort.prompt);
  for (const level of EFFORT_LEVELS) {
    const p =
      level === 'high'
        ? withEffort
        : planReview(WS, { target: REPO, title: 'orchestrator work in orders-api', effort: level });
    assert.equal(p.effort, level, `--effort: value "${level}" accepted`);
  }
  assert.match(dryEffort, /requested effort: high/);
  assert.doesNotMatch(dryEffort, /effort: high \(not applied/);
  assert.match(dryEffort, /model: opus/);
  assert.doesNotMatch(dryEffort, /model: opus \(/);
});

await test('Unknown reviewer effort names every supported value', () => {
  const badEffort = expectThrow(() =>
    planReview(WS, { target: REPO, title: 'orchestrator work in orders-api', effort: 'super-high' }),
  );
  assert.ok(badEffort.threw);
  assert.match(badEffort.msg, /--effort: unknown value/);
  assert.match(badEffort.msg, /super-high/);
  assert.ok(
    EFFORT_LEVELS.every((l) => badEffort.msg.includes(l)),
    '--effort: unknown value → a clear refusal, not a silent default',
  );
});

const { readBgSessions, resetBgSessionsCache } = await import('../lib/liftoff.js');
const BIN = path.join(SB, 'bin');
mkdirSync(BIN, { recursive: true });
const PATH0 = process.env.PATH;
const BG_ARGV = path.join(SB, 'bg-argv.txt');
const BG_RAISED = path.join(SB, 'bg-raised.txt');
const BG_NATIVE_ID = path.join(SB, 'bg-native-id.txt');
const claudeStub = (body, succeeds = true, initial = null) => {
  const beforeLaunch =
    initial === null
      ? ''
      : `if [ "$1" = agents ] && [ ! -e ${shellQuote(BG_RAISED)} ]; then printf '%s' ${shellQuote(initial)}; exit; fi`;
  stubCommand(
    BIN,
    'claude',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.295 (Claude Code)'); process.exit(0); }
if (args[0] === '--bg') {
  writeFileSync(${JSON.stringify(BG_ARGV)}, args.join('\\n'));
  // STUB_SILENT_FAIL — a silent daemon failure: "backgrounded", code 0, no session.
  // Observed live and is the sole reason the raise check was set up at all.
  if (!process.env.STUB_SILENT_FAIL && !process.env.STUB_HIDE_SESSION) writeFileSync(${JSON.stringify(BG_RAISED)}, args[args.indexOf('--name') + 1] ?? '');
  if (${succeeds} && !process.env.STUB_SILENT_FAIL && !process.env.STUB_GHOST) {
    const nativeId = args[args.indexOf('--session-id') + 1];
    writeFileSync(${JSON.stringify(BG_NATIVE_ID)}, nativeId);
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
  }
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(BG_RAISED)})) {
  const raised = readFileSync(${JSON.stringify(BG_RAISED)}, 'utf8');
  // STUB_GHOST — a record of a past session sits under the name, having outlived its
  // daemon: the name matches, there's no pid, while the neighboring record has one
  // (sessionLiveness self-calibration).
  process.stdout.write(JSON.stringify(process.env.STUB_GHOST
    ? [{ id: 'ghost1', name: raised, state: 'blocked' }, { id: 'alive9', name: 'Worker: foreign', pid: 4242 }]
    : [{ id: 'sess-live', name: raised, status: 'running', sessionId: readFileSync(${JSON.stringify(BG_NATIVE_ID)}, 'utf8') }]));
  process.exit(0);
}
${body}`,
    {
      posix: `if [ "$1" = --version ]; then printf '%s\\n' '2.1.295 (Claude Code)'; exit; fi
${beforeLaunch}`,
    },
  );
  rmSync(BG_RAISED, { force: true });
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
  resetBgSessionsCache();
};
const claudeSays = (out) => {
  claudeStub(`process.stdout.write(${JSON.stringify(out)});`, true, out);

  if (out.startsWith('[')) readBgSessions({ fresh: true });
};
const claudeFails = () => claudeStub('process.exit(1);', false);
const bgArgv = () => (existsSync(BG_ARGV) ? readFileSync(BG_ARGV, 'utf8') : '');
const home = path.join(WS, '.promptobus');
const task = store.createTask(home, { id: 't20260824-100000', title: 'review of demo_team/orders-api' });
const SESSION = 'a2a-t20260824-100000-reviewer-orders-api';
store.upsertParticipant(
  home,
  task.id,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    model: 'opus',
    repo: 'demo_team/orders-api',
    name: SESSION,
  }),
);
writeFileSync(path.join(store.filesDir(home, task.id), 'review-orders-api.diff'), 'an old diff\n');
claudeSays(JSON.stringify([{ name: SESSION, status: 'running' }]));
const TOOL = { ok: true, bin: path.join(BIN, 'claude') };
const { boundSessionOf, openEngine } = await import('../dist/index.js');
const { telemetryRecords, tallies } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')).href
);

await test('A live reviewer receives a new diff and keeps its model and effort', async () => {
  const { plan: again, output: dryReuse } = await captureLaunch(() =>
    review(WS, { target: REPO, task: task.id, dryRun: true }),
  );
  assert.ok(again.participant);
  assert.equal(again.sessionState, 'alive');
  assert.equal(again.reuse, true);
  assert.equal(dryReuse.includes(again.reReview), true);
  assert.equal(dryReuse.includes('## Communication protocol'), false);
  assert.match(again.reReview, /Re-review/);
  assert.equal(again.reReview.includes(again.diffPath), true);
  assert.ok(again.diffPath.endsWith('review-orders-api-2.diff'));

  const RACE = path.join(SB, 'race-artifacts');
  const firstDiff = writeDiff(RACE, 'gonka', 'the first diff\n');
  const secondDiff = writeDiff(RACE, 'gonka', 'the second diff\n');
  assert.ok(firstDiff.endsWith('review-gonka.diff'));
  assert.ok(secondDiff.endsWith('review-gonka-2.diff'));
  assert.equal(readFileSync(firstDiff, 'utf8'), 'the first diff\n');
  assert.equal(readFileSync(secondDiff, 'utf8'), 'the second diff\n');
  assert.ok(writeDiff(RACE, 'gonka', 'the third diff\n').endsWith('review-gonka-3.diff'));
  assert.equal(readFileSync(secondDiff, 'utf8'), 'the second diff\n');

  const { plan: againEffort, output: dryReuseEffort } = await captureLaunch(() =>
    review(WS, { target: REPO, task: task.id, dryRun: true, effort: 'max' }),
  );
  assert.equal(againEffort.reuse, true);
  assert.equal(againEffort.sessionState, 'alive');
  assert.equal(againEffort.effort, 'max');
  assert.match(dryReuseEffort, /effort: max \(not applied — the session is already alive\)/);

  const dryReuseModel = await capture(() => review(WS, { target: REPO, task: task.id, dryRun: true, model: 'sonnet' }));
  assert.match(dryReuseModel, /model: sonnet \(not applied — the session is already alive\)/);
});

await test('OpenCode re-review respects the running variant', () => {
  const opencodeStopped = store.createTask(home, { id: 'opencode-stop-variant', title: 'OpenCode Stop receipt' });
  const openCodeAddress = 'reviewer:orders-api';
  const opencodeReview = (stop) =>
    store.upsertParticipant(
      home,
      opencodeStopped.id,
      store.participantRecord(openCodeAddress, {
        harness: 'opencode',
        repo: 'demo_team/orders-api',
        sessionRef: 'old OpenCode variant fixture',
        name: 'old OpenCode variant fixture',
        sessionId: 'old-session',
        reviewLaunchId: 'current-launch',
        model: 'fixture-provider/old',
        effort: 'xhigh',
        openCodeReviewStop: stop,
      }),
    );
  const variantReview = { target: REPO, task: opencodeStopped.id, harness: 'opencode', dryRun: true };
  opencodeReview({ launchId: 'old-launch', sessionId: 'old-session' });
  assert.ok(
    expectThrow(() => planReview(multiHost, { ...variantReview, model: 'fixture-provider/new', effort: 'xhigh' }))
      .threw,
    'OpenCode re-review refuses a changed model if only an older generation was stopped',
  );
  opencodeReview({ launchId: 'current-launch', sessionId: 'old-session' });

  const changedVariant = planReview(multiHost, { ...variantReview, model: 'fixture-provider/new', effort: 'xhigh' });

  const retainedVariant = planReview(multiHost, variantReview);
  assert.equal(changedVariant.sessionState, 'dead');
  assert.ok(!changedVariant.reuse);
  assert.equal(changedVariant.model, 'fixture-provider/new');
  assert.equal(retainedVariant.sessionState, 'dead');
  assert.ok(!retainedVariant.reuse);
  assert.equal(retainedVariant.model, 'fixture-provider/old');
  assert.equal(retainedVariant.effort, 'xhigh');
});

await test('A live foreign harness cannot be replaced', () => {
  const liveForeign = expectThrow(() => planReview(multiHost, { target: REPO, task: task.id, harness: 'codex' }));
  assert.ok(liveForeign.threw);
  assert.match(liveForeign.msg, /was started by harness claude/);
  assert.match(liveForeign.msg, /the session is alive/);
  assert.equal(liveForeign.msg.includes(`stop reviewer:orders-api --task ${task.id}`), true);
  assert.match(liveForeign.msg, /--harness codex/);
  assert.doesNotMatch(liveForeign.msg, /open it its own task/);
  assert.doesNotMatch(liveForeign.msg, /--title/);
});

const pendingTask = store.createTask(home, { id: 't20260827-230000', title: 'a review with a failed launch' });
store.upsertParticipant(
  home,
  pendingTask.id,
  store.participantRecord('reviewer:orders-api', {
    harness: 'claude',
    repo: 'demo_team/orders-api',
    model: 'opus',
    name: 'a2a-t20260827-230000-reviewer-orders-api',
    pending: true,
  }),
);

await test('Pending reviewers require confirmed liveness before reuse', async () => {
  claudeStub('process.exit(1);');

  const pendingUnknown = planReview(WS, { target: REPO, task: pendingTask.id });
  assert.equal(pendingUnknown.sessionState, 'unknown');
  assert.equal(pendingUnknown.unlaunched, true);
  assert.equal(pendingUnknown.reuse, false);
  claudeSays(JSON.stringify([{ name: 'a2a-t20260827-230000-reviewer-orders-api', status: 'running' }]));

  const pendingAlive = planReview(WS, { target: REPO, task: pendingTask.id });
  assert.equal(pendingAlive.sessionState, 'alive');
  assert.equal(pendingAlive.unlaunched, false);
  assert.equal(pendingAlive.reuse, true);
  claudeStub('process.exit(1);');

  const dryPending = await capture(() => review(WS, { target: REPO, task: pendingTask.id, dryRun: true }));
  assert.match(dryPending, /record was made before start, the reviewer was not started/);
  assert.doesNotMatch(dryPending, /already on the bus/);
});

let relaunchedPlan;
await test('Relaunch clears pending state and installs scoped guard hooks', async () => {
  claudeSays('[]');
  relaunchedPlan = await quiet(() => review(WS, { tool: TOOL, target: REPO, task: pendingTask.id }));
  const relaunched = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api')?.metadata;
  assert.ok(relaunched);
  assert.ok(!('pending' in relaunched));
  assert.equal(typeof relaunched.assignmentAfterId, 'string');

  const reviewerSettings = JSON.parse(
    readFileSync(store.participantSettingsPath(home, pendingTask.id, 'reviewer:orders-api'), 'utf8'),
  );
  const reviewerGuard = reviewerSettings.hooks?.[GUARD_HOOK_EVENT]?.[0]?.hooks?.[0];
  const reviewerIdentity = { address: 'reviewer:orders-api', taskId: pendingTask.id, home };
  assert.equal(reviewerGuard?.type, 'command');
  assert.equal(reviewerGuard?.command, managedGuardHookCommand(hostOf(WS), reviewerIdentity));
  assertSessionStart(reviewerSettings, reviewerGuard.command, [
    '--client-file',
    relaunchedPlan.env.PROMPTOBUS_CLIENT_FILE,
    '--service-home',
    relaunchedPlan.env.PROMPTOBUS_SERVICE_HOME,
  ]);
  assert.equal(
    reviewerGuard?.command?.includes(` --role reviewer:orders-api --task ${pendingTask.id} --home ${home}`),
    true,
  );
});

await test('An explicit task takes its name from the journal even with --title', async () => {
  const { plan: bothFlags, output: dryBoth } = await captureLaunch(() =>
    review(WS, { target: REPO, task: task.id, title: 'my name', dryRun: true }),
  );
  assert.equal(bothFlags.titleIgnored, true);
  assert.equal(bothFlags.createNew, null);
  assert.match(dryBoth, /--title is not applied — the name is taken from the journal/);
});

await test('A dead reviewer launches with a new session and prompt', async () => {
  claudeSays('[]');

  const dead = planReview(WS, { target: REPO, task: task.id });
  assert.equal(dead.sessionState, 'dead');
  assert.equal(dead.reuse, false);
  rmSync(BG_ARGV, { force: true });

  const deadOut = await capture(() => review(WS, { target: REPO, task: task.id }));
  assert.equal(bgArgv().includes('## Communication protocol'), true);
  assert.equal(bgArgv().includes('Re-review'), false);
  assert.match(deadOut, /is dead/);
  assert.match(deadOut, /prior findings/);
  assert.match(deadOut, /started/);
  assert.equal(deadOut.includes(`task ${task.id}`), true);
  assert.equal(deadOut.includes(`promptobus review "${realpathSync(REPO)}" --task ${task.id} --harness claude`), true);
  assert.doesNotMatch(deadOut, /--task a2a-/);
  assert.match(deadOut, /the bus warden will wake you/);
  assert.doesNotMatch(deadOut, /promptobus wait/);
  assert.equal(store.countInbox(home, task.id, 'reviewer:orders-api'), 0);
});

await test('Replacement prompts preserve checkpoint history and prior findings', async (t) => {
  await t.test('Status messages do not become findings', () => {
    const promptSnapshot = (plan) =>
      plan.prompt.replaceAll(plan.snapshot.at, '<snapshot>').replaceAll(plan.diffPath, '<diff>');
    claudeSays('[]');

    const withoutResult = planReview(WS, { target: REPO, task: pendingTask.id });
    store.sendMessage(home, pendingTask.id, {
      from: 'reviewer:orders-api',
      to: store.ORCHESTRATOR,
      type: 'status',
      body: 'review in progress',
    });

    const statusOnly = planReview(WS, { target: REPO, task: pendingTask.id });
    assert.equal(promptSnapshot(withoutResult), promptSnapshot(statusOnly));
    assert.doesNotMatch(statusOnly.prompt, /## Prior reviewer findings/);
  });
  const checkpointParticipant = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
  assert.equal(checkpointParticipant.metadata.diffPath, relaunchedPlan.diffPath);

  const checkpointSubject = {
    assignmentAfterId: checkpointParticipant.metadata.assignmentAfterId,
    head: relaunchedPlan.snapshot.head,
    base: relaunchedPlan.snapshot.base,
    diffSha256: relaunchedPlan.snapshot.diffSha256,
  };
  const checkpointReports = ['😀'.repeat(250000), '\r\n\u0000second finding\n'.repeat(50000)];
  const checkpoints = checkpointReports.map((content) =>
    store.sendMessage(home, pendingTask.id, {
      from: 'reviewer:orders-api',
      to: 'orchestrator',
      type: 'artifact',
      body: 'Finding checkpoint',
      session: store.sessionIdOf(checkpointParticipant),
      artifact: { content, subject: checkpointSubject },
    }),
  );

  function recoveryPlan(harness) {
    const recovery =
      harness === 'claude'
        ? planReview(WS, { target: REPO, task: pendingTask.id })
        : planReview(multiHost, { target: REPO, task: pendingTask.id, harness });
    assert.ok(!recovery.selectedContext, harness);
    assert.equal(recovery.checkpointRefs.length, 2);
    assert.ok(recovery.argv.includes(recovery.prompt));
    assert.ok(Buffer.byteLength(recovery.argv.join(' ')) < 100000);
    assert.ok(recovery.prompt.includes(`${recovery.diffPath}.checkpoints`));
    return recovery;
  }
  assert.equal(Buffer.byteLength(checkpointReports[0]), 1000000);
  for (const harness of ['claude', 'cursor']) {
    await t.test(`${harness} references large checkpoints through the existing root`, () => {
      const recovery = recoveryPlan(harness);
      assert.equal(recovery.priorFindings, null);
      assert.ok(recovery.addDirs.includes(path.dirname(recovery.diffPath)));
      assert.ok(!recovery.addDirs.includes(`${recovery.diffPath}.checkpoints`));
    });
  }
  await t.test('A missing checkpoint is refused', (t) => {
    const beforeCorruption = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
    t.after(() => store.upsertParticipant(home, pendingTask.id, beforeCorruption));
    store.upsertParticipant(home, pendingTask.id, {
      ...beforeCorruption,
      metadata: {
        ...beforeCorruption.metadata,
        findingCheckpoints: beforeCorruption.metadata.findingCheckpoints.slice(1),
      },
    });
    const missingCheckpoint = expectThrow(() => planReview(WS, { target: REPO, task: pendingTask.id }));
    assert.ok(missingCheckpoint.threw);
    assert.match(missingCheckpoint.msg, /checkpoint/);
  });
  const earlierFindings = 'Earlier finding: obsolete detail';
  // english-authoring: input — preserve Unicode bytes
  const priorFindings =
    '\nmajor — Проверить закрытие α\n  keep  two spaces\n\n```text\nsecond finding → β\n```\n' +
    checkpointReports[0] +
    '\r\n\u0000end of terminal result\n';
  // english-authoring: end
  let findingsClock = Date.now();
  const findingsEngine = openEngine({
    home,
    now: () => new Date(findingsClock),
    recover: false,
    policy: () => ({ allow: true }),
  });
  const findingsMessages = [];
  for (const body of [earlierFindings, priorFindings]) {
    findingsMessages.push(
      findingsEngine.sendSync(pendingTask.id, {
        from: store.addrDir('reviewer:orders-api'),
        to: [store.addrDir(store.ORCHESTRATOR)],
        type: 'result',
        body,
      }).message,
    );
    findingsClock -= 1_000;
  }
  assert.ok(findingsMessages[1].id > findingsMessages[0].id);
  assert.ok(findingsMessages[1].ts < findingsMessages[0].ts);
  store.upsertParticipant(home, pendingTask.id, store.participantRecord('reviewer:other', { repo: 'other' }));
  store.sendMessage(home, pendingTask.id, {
    from: 'reviewer:other',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'Another reviewer result',
  });
  store.sendMessage(home, pendingTask.id, {
    from: 'reviewer:orders-api',
    to: store.ORCHESTRATOR,
    type: 'status',
    body: 'Later status, not findings',
  });

  const findingsSection = '## Prior reviewer findings';
  for (const harness of ['claude', 'cursor']) {
    await t.test(`${harness} keeps the large terminal report outside argv beside checkpoints`, () => {
      const recovery = recoveryPlan(harness);
      assert.equal(recovery.priorFindings, priorFindings);
      assert.ok(recovery.prompt.includes(`${recovery.diffPath}.result-1.jsonl`));
      assert.ok(!recovery.prompt.includes(priorFindings.slice(0, 64)));
      assert.ok(!recovery.prompt.includes('end of terminal result'));
    });
  }

  const replacement = await quiet(() => review(WS, { tool: TOOL, target: REPO, task: pendingTask.id }));
  const readReport = reviewerFiles([path.dirname(replacement.diffPath)]);
  function readPage(file) {
    const lines = [];
    for (let start = 1; ; start += 200) {
      const part = readReport('read_file', { path: file, start_line: start, line_count: 200 });
      lines.push(...part.lines.map((line) => line.text));
      if (start + 200 > part.total_lines) break;
    }
    return {
      header: JSON.parse(lines.shift()),
      text: lines
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .join(''),
    };
  }
  for (const [index, expected] of checkpointReports.entries()) {
    await t.test(`Checkpoint ${index + 1} carries the exact content and message identity`, () => {
      const { header: ref, text } = readPage(path.join(`${replacement.diffPath}.checkpoints`, `${index + 1}.jsonl`));
      assert.equal(
        bgArgv().includes(`${replacement.diffPath}.checkpoints`),
        true,
        `replacement first turn can read complete checkpoint ${index + 1} through its existing root`,
      );
      assert.equal(ref.messageId, checkpoints[index].message.id);
      assert.equal(ref.artifactId, checkpoints[index].artifact.id);
      assert.equal(text, expected);
    });
  }
  await t.test('Review files reconstruct the exact terminal result page by page', () => {
    let terminal = '',
      page = 1;
    while (page !== null) {
      const { header, text } = readPage(`${replacement.diffPath}.result-${page}.jsonl`);
      if (header.type !== 'result' || (header.nextPage !== null && header.nextPage !== page + 1))
        throw Error('invalid terminal result page');
      terminal += text;
      page = header.nextPage;
    }
    assert.equal(terminal, priorFindings);
    assert.equal(bgArgv().includes(`${replacement.diffPath}.result-1.jsonl`), true);
    assert.equal(bgArgv().includes('end of terminal result'), false);
  });
  const successor = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
  const inherited = store.retainedReviewerCheckpoints(home, pendingTask.id, successor);
  assert.equal(inherited.length, checkpoints.length);
  assert.ok(
    inherited.every((ref, i) => ref.messageId === checkpoints[i].message.id && ref.report === checkpointReports[i]),
    'replacement retains each original message and report for subsequent recovery',
  );
  assert.equal(replacement.prompt.includes(findingsSection), true);
  assert.equal(bgArgv().includes(findingsSection), true);
  assert.equal(store.countInbox(home, pendingTask.id, 'reviewer:orders-api'), 0);

  const liveWithResult = planReview(WS, { target: REPO, task: pendingTask.id });
  assert.ok(liveWithResult.reuse);
  assert.equal(liveWithResult.prompt.includes(findingsSection), false);
});
for (const file of [
  '../docs/reference/03-cli.md',
  '../skills/solo-review/SKILL.md',
  '../README.md',
  '../CHANGELOG.md',
]) {
  await test(`${file} documents the replacement reviewer's prior result`, () => {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(text, /terminal result/);
    assert.match(text, /beside the new diff/);
    assert.doesNotMatch(text, /Nothing then confirms/);
  });
}

await test('Unknown liveness cannot authorize a harness change', () => {
  const unknownTask = store.createTask(home, { id: 't20260925-154800', title: 'reviewer liveness unknown' });
  store.upsertParticipant(
    home,
    unknownTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      name: 'a2a-unknown-reviewer',
      model: 'sonnet',
      started: '2026-09-17T08:00:00.000Z',
    }),
  );
  claudeFails();
  const unknownForeign = expectThrow(() =>
    planReview(multiHost, {
      target: REPO,
      task: unknownTask.id,
      harness: 'codex',
    }),
  );
  assert.ok(unknownForeign.threw);
  assert.match(unknownForeign.msg, /liveness of the session is unknown/);
  assert.match(unknownForeign.msg, /This call saw unknown/);
  assert.match(unknownForeign.msg, /claude agents --json is unreadable/);
  assert.match(unknownForeign.msg, /Check claude agents/);
  assert.doesNotMatch(unknownForeign.msg, /promptobus stop/);
  assert.doesNotMatch(unknownForeign.msg, /open it its own task/);
  assert.doesNotMatch(unknownForeign.msg, /--title/);
});

await test('Rebinding after confirmed Stop preserves telemetry and fences stale results', async (t) => {
  claudeSays('[]');

  const rebindTask = store.createTask(home, { id: 't20260925-154900', title: 'reviewer harness rebind' });
  const rebindFrom = '2026-09-17T08:00:00.000Z';
  store.upsertParticipant(
    home,
    rebindTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'codex',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      name: 'a2a-rebind-reviewer-pb235',
      sessionId: 'fixture-review-codex-session',
      model: 'gpt-5.4',
      started: rebindFrom,
      reviewAssignedAt: rebindFrom,
    }),
  );
  const rebindTokenLog = path.join(SB, 'rebind-token-rollout.jsonl');
  writeFileSync(
    rebindTokenLog,
    [
      { timestamp: rebindFrom, type: 'session_meta', payload: { id: 'fixture-review-codex-session' } },
      {
        timestamp: '2026-09-17T08:01:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 60,
              cache_write_input_tokens: 0,
              output_tokens: 4,
            },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  store.markTranscript(home, rebindTask.id, 'reviewer:orders-api', rebindTokenLog, 'fixture-review-codex-session');
  store.sendMessage(home, rebindTask.id, {
    from: 'reviewer:orders-api',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'round before rebind',
  });
  stoppedCodexFixture(home, rebindTask.id);

  const reboundOut = await capture(() =>
    review(WS, {
      tool: TOOL,
      target: REPO,
      task: rebindTask.id,
      harness: 'claude',
    }),
  );
  const rebound = store.participantOf(store.readTask(home, rebindTask.id), 'reviewer:orders-api');
  await t.test('The prior Codex session retains its exact transcript binding', () => {
    const reboundHistory = rebound?.metadata?.harnessHistory ?? [];
    assert.equal(reboundHistory[0]?.sessionId, 'fixture-review-codex-session');
    assert.equal(reboundHistory[0]?.tokenLog?.sessionId, 'fixture-review-codex-session');
    assert.equal(reboundHistory[0]?.tokenLog?.path, rebindTokenLog);
    assert.equal(rebound?.harness, 'claude');
    assert.equal(reboundHistory[0]?.harness, 'codex');
    assert.equal(reboundHistory[0]?.from, rebindFrom);
    assert.equal(typeof reboundHistory[0]?.until, 'string');
    assert.match(reboundOut, /re-bound from harness codex to claude/);
    assert.equal(bgArgv().includes('## Communication protocol'), true);
  });
  store
    .bus(home, { cli: PACKAGE_VERSION })
    .assignParticipant(
      rebindTask.id,
      store.participantRecord('worker:orders-api', { harness: 'claude', worktree: REPO }),
    );
  store.sendMessage(home, rebindTask.id, {
    from: 'worker:orders-api',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'owner done',
  });
  const rebindGate = () =>
    requireStepResults(hostOf(WS), {
      home,
      taskId: rebindTask.id,
      taskMeta: store.readTask(home, rebindTask.id),
      stepName: 'approver',
      slug: 'orders-api',
      repoDir: REPO,
    });
  await t.test('An earlier result cannot authorize this generation', () => {
    const staleRebind = expectThrow(rebindGate);
    assert.ok(rebound);
    assert.ok(staleRebind.threw);
    assert.match(staleRebind.msg, /reviewer:orders-api.*no result is recorded after/);
  });
  store.sendMessage(home, rebindTask.id, {
    from: 'reviewer:orders-api',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'round after rebind',
  });
  assert.doesNotThrow(rebindGate);

  await t.test('Status attributes only current results to Claude', async () => {
    const rebindStatus = await capture(() => status(WS, { task: rebindTask.id, sessions: {} }));
    assert.match(rebindStatus, /harness claude/);
    assert.match(rebindStatus, /prior harness codex until /);
    assert.match(rebindStatus, /results 1/);
    assert.doesNotMatch(rebindStatus, /results 2/);
  });
  await t.test('Telemetry keeps tokens and counts with the generation that earned them', () => {
    const rebindRows = telemetryRecords(hostOf(WS), home, store.readTask(home, rebindTask.id)).filter(
      (row) => row.role === 'reviewer',
    );
    const codexRow = rebindRows.find((row) => row.harness === 'codex');
    const claudeRow = rebindRows.find((row) => row.harness === 'claude');
    assert.equal(codexRow?.tokens?.input, 40);
    assert.equal(codexRow?.tokens?.cacheRead, 60);
    assert.equal(codexRow?.tokens?.output, 4);
    assert.equal(claudeRow?.tokens?.input, null);
    assert.equal(claudeRow?.tokens?.reason, 'session_log_unavailable');
    assert.equal(rebindRows.length, 2);
    assert.equal(codexRow?.resultCount, 1);
    assert.equal(claudeRow?.resultCount, 1);
    assert.equal(codexRow?.model, 'gpt-5.4');
  });
  claudeSays('[]');

  await capture(() => review(WS, { tool: TOOL, target: REPO, task: rebindTask.id }));
  const relifted = store.participantOf(store.readTask(home, rebindTask.id), 'reviewer:orders-api');
  const reliftHistory = relifted?.metadata?.harnessHistory ?? [];

  const reliftStatus = await capture(() => status(WS, { task: rebindTask.id, sessions: {} }));
  assert.equal(relifted?.harness, 'claude');
  assert.ok(
    reliftHistory.some((row) => row.harness === 'codex'),
    're-bind: a later lift of the same harness keeps the earlier harness in the history',
  );
  assert.match(reliftStatus, /prior harness codex until /);
});

await test('Same-driver and cross-driver replacements partition telemetry', async () => {
  const tileTask = store.createTask(home, { id: 't20260925-155100', title: 'reviewer generation windows' });
  const tileStart = '2026-09-17T08:00:00.000Z';
  writeFileSync(
    store.taskFile(home, tileTask.id),
    JSON.stringify({ ...store.readTask(home, tileTask.id), created: tileStart }),
  );
  store.upsertParticipant(
    home,
    tileTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      name: 'a2a-tile-reviewer-pb235',
      sessionId: 'fixture-tile-first',
      model: 'sonnet',
      started: tileStart,
      reviewAssignedAt: tileStart,
    }),
  );
  claudeSays('[]');
  store.sendMessage(home, tileTask.id, {
    from: 'reviewer:orders-api',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'generation one',
  });

  await capture(() => review(WS, { tool: TOOL, target: REPO, task: tileTask.id }));
  const afterSame = store.participantOf(store.readTask(home, tileTask.id), 'reviewer:orders-api');
  assert.equal(afterSame?.harness, 'claude');
  assert.ok(!(afterSame?.metadata?.harnessHistory ?? []).length);
  assert.notEqual(afterSame?.metadata?.started, tileStart);
  store.sendMessage(home, tileTask.id, {
    from: 'reviewer:orders-api',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'generation two',
  });
  claudeSays('[]');
  const beforeRebind = store.participantOf(store.readTask(home, tileTask.id), 'reviewer:orders-api');
  store.upsertParticipant(home, tileTask.id, {
    ...beforeRebind,
    harness: 'codex',
    metadata: {
      ...beforeRebind.metadata,
      model: 'gpt-5.4',
      routing: { tupleId: 'codex-gpt', strategy: 'quality', strategySource: 'overlay:stand' },
    },
  });
  stoppedCodexFixture(home, tileTask.id);

  await capture(() =>
    review(WS, {
      tool: TOOL,
      target: REPO,
      task: tileTask.id,
      harness: 'claude',
    }),
  );
  const tileRows = telemetryRecords(hostOf(WS), home, store.readTask(home, tileTask.id)).filter(
    (row) => row.role === 'reviewer',
  );
  const tileCodex = tileRows.find((row) => row.harness === 'codex');
  const tileSum = tileRows.reduce((n, row) => n + row.resultCount, 0);
  const tileAll = tallies(home, tileTask.id).get(beforeRebind.id)?.resultCount;
  assert.equal(tileSum, tileAll);
  assert.equal(tileSum, 2);
  assert.equal(tileCodex?.resultCount, 2);
  assert.equal(tileCodex?.model, 'gpt-5.4');
  assert.equal(tileCodex?.tuple, 'codex-gpt');
  const closed = store
    .participantOf(store.readTask(home, tileTask.id), 'reviewer:orders-api')
    .metadata.harnessHistory.at(-1);
  for (const entry of [closed, tileCodex])
    assert.ok(!Object.hasOwn(entry, 'strategy') && !Object.hasOwn(entry, 'strategySource'));
});

await test('Runtime producers keep distinct generations and session evidence', async () => {
  const producerTask = store.createTask(home, { id: 't20261019-100000', title: 'producer token generations' });
  store.upsertParticipant(
    home,
    producerTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      model: 'sonnet',
      pending: true,
    }),
  );
  const { REGISTRY: producerRegistry } = await import('../lib/drivers.js');
  const realDate = Date;
  let producerClock = Date.now();
  const producerStart = producerClock;
  let producerLive = false;
  let producerLifts = 0;
  const producerIds = [
    'fixture-producer-first',
    'fixture-producer-second',
    'fixture-producer-codex',
    'fixture-producer-first',
  ];
  const producerFiles = new Map();
  const originalDrivers = ['claude', 'codex'].map((harness) => {
    const driver = producerRegistry.drivers[harness];
    return { driver, spawn: driver.spawn, inspect: driver.inspect, saidLiftoff: driver.saidLiftoff };
  });
  try {
    globalThis.Date = class extends realDate {
      constructor(...args) {
        super(...(args.length ? args : [producerClock]));
      }
      static now() {
        return producerClock;
      }
    };
    for (const { driver } of originalDrivers) {
      driver.inspect = () => ({ state: producerLive ? 'alive' : 'gone', busy: false, id: 'fixture-producer' });
      driver.saidLiftoff = () => {};
      driver.spawn = async (_launch, ctx) => {
        const index = producerLifts++;
        const sessionId = producerIds[index];
        ctx.persist('fixture-short', 'alive', sessionId);
        const file = path.join(SB, `${sessionId}.jsonl`);
        const rows = producerFiles.get(sessionId) ?? [];
        const timestamp = new Date().toISOString();
        rows.push(
          ...(driver.id === 'codex'
            ? [
                { timestamp, type: 'session_meta', payload: { id: sessionId } },
                {
                  timestamp,
                  type: 'event_msg',
                  payload: {
                    type: 'token_count',
                    info: {
                      total_token_usage: {
                        input_tokens: 90,
                        cached_input_tokens: 50,
                        cache_write_input_tokens: 4,
                        output_tokens: 6,
                      },
                    },
                  },
                },
              ]
            : [
                {
                  type: 'assistant',
                  sessionId,
                  timestamp,
                  message: {
                    id: `fixture-message-${index}`,
                    role: 'assistant',
                    usage: {
                      input_tokens: index + 1,
                      cache_read_input_tokens: index + 2,
                      cache_creation_input_tokens: index + 3,
                      output_tokens: index + 4,
                    },
                  },
                },
              ]),
        );
        producerFiles.set(sessionId, rows);
        writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
        store.markTranscript(home, producerTask.id, ctx.address, file, sessionId);
        return { session: sessionId, output: '', seen: [] };
      };
    }
    const liftProducer = async (harness) =>
      capture(() =>
        review(hostOf(WS, { config: { tools: ['claude', 'codex'] } }), {
          tool: { ...TOOL, version: '0.162.1' },
          target: REPO,
          task: producerTask.id,
          harness,
          model: harness === 'codex' ? 'gpt-5.6-sol' : 'sonnet',
        }),
      );
    await liftProducer('claude');
    producerClock += 1000;
    await liftProducer('claude');
    const producerSame = store.participantOf(store.readTask(home, producerTask.id), 'reviewer:orders-api');
    const projectProducer = () =>
      telemetryRecords(hostOf(WS), home, store.readTask(home, producerTask.id)).filter(
        (row) => row.role === 'reviewer',
      );
    const tokenShape = (input, cacheRead, cacheWrite, output, reason = null) => ({
      input,
      cacheRead,
      cacheWrite,
      output,
      reason,
    });
    assert.equal(producerSame.metadata.tokenLogHistory?.length, 1);
    assert.equal(producerSame.metadata.tokenLogHistory[0].sessionId, producerIds[0]);
    assert.deepEqual(projectProducer()[0]?.tokens, tokenShape(3, 5, 7, 9));
    producerClock += 1000;
    await liftProducer('codex');
    const closedClaude = JSON.stringify(
      store.participantOf(store.readTask(home, producerTask.id), 'reviewer:orders-api').metadata.harnessHistory[0],
    );
    producerClock += 1000;
    stoppedCodexFixture(home, producerTask.id);
    await liftProducer('claude');
    const producerFinal = store.participantOf(store.readTask(home, producerTask.id), 'reviewer:orders-api');
    const expectedProducer = [tokenShape(3, 5, 7, 9), tokenShape(36, 50, 4, 6), tokenShape(4, 5, 6, 7)];
    const producerRows = projectProducer();
    assert.equal(JSON.stringify(producerFinal.metadata.harnessHistory[0]), closedClaude);
    assert.equal(producerFinal.metadata.harnessHistory[0].tokenLogHistory?.length, 2);
    assert.equal(producerFinal.metadata.harnessHistory[1].tokenLogHistory?.[0]?.sessionId, producerIds[2]);
    assert.equal(producerFinal.metadata.tokenLogHistory?.length, 0);
    assert.deepEqual(
      producerRows.map((row) => [row.generation, row.harness, row.tokens]),
      expectedProducer.map((value, index) => [index, index === 1 ? 'codex' : 'claude', value]),
    );
    assert.equal(producerFinal.metadata.harnessHistory[0].until, new Date(producerStart + 2000).toISOString());
    assert.equal(producerFinal.metadata.harnessHistory[1].until, new Date(producerStart + 3000).toISOString());
    producerLive = true;
    producerClock += 1000;
    await liftProducer('claude');
    assert.equal(producerLifts, 4);
    assert.deepEqual(
      projectProducer().map((row) => row.tokens),
      expectedProducer,
    );
    rmSync(path.join(SB, `${producerIds[1]}.jsonl`));
    assert.deepEqual(
      projectProducer().map((row) => row.tokens),
      [tokenShape(null, null, null, null, 'session_log_unavailable'), ...expectedProducer.slice(1)],
    );
  } finally {
    globalThis.Date = realDate;
    for (const saved of originalDrivers)
      Object.assign(saved.driver, { spawn: saved.spawn, inspect: saved.inspect, saidLiftoff: saved.saidLiftoff });
  }
});

await test('Missing model labels do not invent telemetry', () => {
  const unlabeledTask = store.createTask(home, { id: 't20260925-155200', title: 'closed generation without a model' });
  store.upsertParticipant(
    home,
    unlabeledTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      name: 'a2a-unlabeled-reviewer-pb235',
      model: 'sonnet',
      started: '2026-09-17T10:00:00.000Z',
      harnessHistory: [
        {
          harness: 'codex',
          from: '2026-09-17T08:00:00.000Z',
          until: '2026-09-17T09:00:00.000Z',
        },
      ],
    }),
  );
  const unlabeledRows = telemetryRecords(hostOf(WS), home, store.readTask(home, unlabeledTask.id)).filter(
    (row) => row.role === 'reviewer',
  );
  assert.ok(
    !unlabeledRows.some((row) => row.harness === 'codex'),
    're-bind: a closed generation without its own model is not given the current one',
  );
  assert.ok(
    unlabeledRows.some((row) => row.harness === 'claude' && row.model === 'sonnet'),
    're-bind: a closed generation without its own model is not given the current one',
  );
});

const liftoffRun = (options, env = {}) => {
  const result = runRole(
    'review',
    WS,
    options,
    { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}`, ...env },
    SB,
  );
  return { status: result.status, text: result.stdout + result.stderr };
};
const effortTask = store.createTask(home, { id: 't20260825-140000', title: 'review effort' });
const FRESH = path.join(WS, 'repos', 'demo_team', 'fresh-api');
const plainTask = store.createTask(home, { id: 't20260825-150000', title: 'a review without effort' });

await test('A silent lift rolls back its binding and keeps the pending marker', () => {
  claudeSays('[]');

  const silentTask = store.createTask(home, { id: 't20260829-100000', title: 'a review with a silent daemon failure' });
  const silent = liftoffRun(
    { target: REPO, task: silentTask.id, awaitOptions: { tries: 2, delayMs: 1 } },
    { STUB_SILENT_FAIL: '1' },
  );
  assert.equal(silent.status, 1, silent.text);
  assert.match(silent.text, /there is no live session .* in claude agents — reviewer was NOT started/);
  assert.doesNotMatch(silent.text, /reviewer reviewer:orders-api started/);
  assert.match(silent.text, /Start the reviewer again: promptobus review/);
  assert.equal(silent.text.includes(`--task ${silentTask.id} --harness claude`), true);

  const silentReviewer = store.participantOf(store.readTask(home, silentTask.id), 'reviewer:orders-api');
  const silentPart = silentReviewer?.metadata;
  assert.ok(silentPart);
  assert.ok(silentReviewer);
  assert.equal(boundSessionOf(silentReviewer), null);
  assert.ok(!Object.hasOwn(silentPart, 'sessionId'));
  assert.equal(silentPart?.pending, true);
  claudeStub('process.exit(1);');

  const afterSilent = planReview(WS, { target: REPO, task: silentTask.id });
  assert.equal(afterSilent.unlaunched, true);
  assert.equal(afterSilent.reuse, false);
  assert.equal(afterSilent.sessionState, 'unknown');
  claudeSays('[]');
});

await test('A stale matching name cannot confirm a new launch', () => {
  const ghostTask = store.createTask(home, { id: 't20260829-101500', title: 'a review on a ghost record' });
  const ghost = liftoffRun(
    { target: REPO, task: ghostTask.id, awaitOptions: { tries: 2, delayMs: 1 } },
    { STUB_GHOST: '1' },
  );
  assert.equal(ghost.status, 1, ghost.text);
  assert.match(ghost.text, /A record of a past session sits under this name \(ghost1\)/);
});

await test('Unparseable agent output leaves the session unconfirmed', async (t) => {
  const unverifiedTask = store.createTask(home, { id: 't20260829-103000', title: 'a review without parsing the list' });
  claudeStub("if (args[0] === 'agents') process.exit(1);\nprocess.stdout.write('backgrounded · abc123');");
  process.env.STUB_HIDE_SESSION = '1';
  t.after(() => {
    delete process.env.STUB_HIDE_SESSION;
  });

  const unverified = await capture(() =>
    review(WS, {
      tool: TOOL,
      target: REPO,
      task: unverifiedTask.id,
      awaitOptions: { tries: 2, delayMs: 1 },
    }),
  );

  assert.match(unverified, /reviewer reviewer:orders-api started/);
  assert.match(unverified, /lift of session .* is not confirmed/);
});

await test('The reserved session id survives missing output and registry entries', () => {
  claudeStub("if (args[0] === 'agents') process.exit(1);\nprocess.stdout.write('backgrounded');");

  const unboundTask = store.createTask(home, { id: 't20260926-110000', title: 'a review without a session id' });
  const unboundLift = liftoffRun(
    { target: REPO, task: unboundTask.id, awaitOptions: { tries: 2, delayMs: 1 } },
    { STUB_HIDE_SESSION: '1' },
  );
  const unboundPart = store.participantOf(store.readTask(home, unboundTask.id), 'reviewer:orders-api')?.metadata;
  const unboundSend = expectThrow(() =>
    store.senderFor(home, unboundTask.id, {
      session: 'the-live-session',
      hint: 'reviewer:orders-api',
      declaredTask: unboundTask.id,
    }),
  );
  assert.equal(unboundLift.status, 0, unboundLift.text);
  assert.match(unboundLift.text, /reviewer reviewer:orders-api started/);
  assert.ok(unboundPart);
  assert.match(unboundPart.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(unboundPart.session, unboundPart.sessionId);
  assert.notEqual(unboundPart.pending, true);
  assert.ok(unboundSend.threw);
  assert.match(unboundSend.msg, /held by session/);
});

await test('Registry session identity wins over launch output', async () => {
  claudeSays('[]');

  const idTask = store.createTask(home, { id: 't20260829-104500', title: 'a review and a session id' });
  await capture(() => review(WS, { tool: TOOL, target: REPO, task: idTask.id }));
  const idPart = store.participantOf(store.readTask(home, idTask.id), 'reviewer:orders-api')?.metadata;
  assert.equal(idPart?.session, 'sess-live');
});

await test('Unknown liveness retains a reviewer without relaunching', async () => {
  claudeFails();

  const unknown = planReview(WS, { target: REPO, task: task.id });
  assert.equal(unknown.sessionState, 'unknown');
  assert.equal(unknown.reuse, true);

  const dryUnknownEffort = await capture(() =>
    review(WS, { target: REPO, task: task.id, dryRun: true, effort: 'high', model: 'sonnet' }),
  );
  assert.match(dryUnknownEffort, /effort: high \(not applied — the diff will go to the former address\)/);
  assert.match(dryUnknownEffort, /model: sonnet \(not applied — the diff will go to the former address\)/);
  assert.doesNotMatch(dryUnknownEffort, /the session is already alive/);
  assert.match(dryUnknownEffort, /session liveness is not confirmed/);

  const unknownOut = await capture(() => review(WS, { target: REPO, task: task.id }));
  assert.match(unknownOut, /cannot be confirmed/);
  assert.equal(store.countInbox(home, task.id, 'reviewer:orders-api'), 1);
  assert.equal(unknownOut.includes(`task ${task.id}`), true);
  assert.doesNotMatch(unknownOut, /promptobus wait/);
});

await test('Existing tasks report unread messages until they are read', async () => {
  const quietReview = await capture(() => review(WS, { target: REPO, task: task.id }));
  assert.doesNotMatch(quietReview, /your mailbox|unread \d+ at the orchestrator/);
  store.sendMessage(home, task.id, {
    from: 'reviewer:orders-api',
    to: 'orchestrator',
    type: 'result',
    body: `the reviewer's report sits unread`,
  });

  const loudReview = await capture(() => review(WS, { target: REPO, task: task.id }));
  assert.match(loudReview, /unread 1 at the orchestrator: task .* carries no session identity/);
  assert.match(loudReview, /hands a copy; the originals stay in the mailbox/);
  assert.match(loudReview, /from any session that names itself/);
  assert.equal(store.countInbox(home, task.id, 'orchestrator'), 1);
  store.readInbox(home, task.id, 'orchestrator');
});

await test('Effort is recorded only when requested', async () => {
  claudeSays('backgrounded · cafe12 · a2a-reviewer');
  await capture(() => review(WS, { tool: TOOL, target: REPO, task: effortTask.id, effort: 'high' }));
  const effortPart = store.participantOf(store.readTask(home, effortTask.id), 'reviewer:orders-api')?.metadata;
  assert.equal(effortPart?.effort, 'high');
});

await test('Opening a task starts without an unread counter', async () => {
  store.sendMessage(home, task.id, {
    from: 'reviewer:orders-api',
    to: 'orchestrator',
    type: 'result',
    body: 'sits in a foreign task',
  });
  copyCleanRepo(FRESH);
  writeFileSync(path.join(FRESH, 'a.txt'), 'v2\n');
  const { plan: freshPlan, output: freshTaskOut } = await captureLaunch(() =>
    review(WS, { tool: TOOL, target: FRESH, title: 'orchestrator work in fresh-api' }),
  );
  assert.doesNotMatch(freshTaskOut, /unread/);
  store.closeTask(home, freshPlan.taskId);
  store.readInbox(home, task.id, 'orchestrator');
});

await test('A plain launch keeps the default effort unset', async () => {
  await capture(() => review(WS, { tool: TOOL, target: REPO, task: plainTask.id }));
  const plainPart = store.participantOf(store.readTask(home, plainTask.id), 'reviewer:orders-api')?.metadata;
  assert.ok(plainPart, 'spawn without --effort: there is no effort field on the participant');
  assert.ok(!('effort' in plainPart));
});

await test('Explicit review takes the task slug from the journal', () => {
  const slugged = store.createTask(home, {
    id: 'bl-076-imena-t20260825-160000',
    title: ' readable names',
    slug: 'bl-076-imena',
    stamp: 't20260825-160000',
  });

  const namedPlan = planReview(WS, { target: REPO, task: slugged.id });
  assert.equal(namedPlan.name, 'Review: readable names (0825-1600)');
  store.closeTask(home, slugged.id);
});

await test('Unrelated active tasks cannot capture a new review', async () => {
  const foreign = store.createTask(home, {
    id: 'chuzhaya-t20260825-170000',
    title: 'Brief: a foreign task',
    slug: 'chuzhaya',
    stamp: 't20260825-170000',
  });
  const { plan: own, output: secondOut } = await captureLaunch(() =>
    review(WS, { target: FRESH, title: 'orchestrator work in fresh-api', dryRun: true }),
  );
  assert.notEqual(own.taskId, foreign.id);
  assert.equal(own.createNew?.title, 'orchestrator work in fresh-api');

  const joined = planReview(WS, { target: REPO, task: foreign.id });
  assert.equal(joined.taskId, foreign.id);
  assert.equal(joined.createNew, null);
  assert.equal(own.otherActive.includes(foreign.id), true);
  assert.equal(joined.otherActive.length, 0);
  assert.match(secondOut, /another task is also active|other tasks are also active/);
  assert.equal(secondOut.includes(foreign.id), true);
  assert.match(secondOut, /--task/);
  assert.match(secondOut, /promptobus done --task/);
  store.closeTask(home, foreign.id);
  store.closeTask(home, effortTask.id);
  store.closeTask(home, plainTask.id);
});

await test('A linked worktree is a valid review target', () => {
  const WT = path.join(REPO, '.claude', 'worktrees', 'a2a-worker');
  git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a', WT);

  const wt = planReview(WS, { target: WT, task: task.id });
  assert.equal(wt.nsPath, 'repos/demo_team/orders-api');
  assert.equal(wt.repoDir, realpathSync(WT));
});

await test('Nested namespaces resolve clones and linked worktrees', () => {
  const SUB = path.join(WS, 'repos', 'demo-group', 'tools', 'demo-skills');
  copyCleanRepo(SUB);
  writeFileSync(path.join(SUB, 'a.txt'), 'v2\n');

  const sub = planReview(WS, { target: SUB, task: task.id });
  assert.equal(sub.nsPath, 'repos/demo-group/tools/demo-skills');
  assert.equal(sub.address, 'reviewer:demo-skills');

  const SUBWT = path.join(SUB, '.claude', 'worktrees', 'a2a-demo-skills-0826-0215');
  git(SUB, 'worktree', 'add', '-q', '-b', 'worktree-a2a-demo', SUBWT);
  writeFileSync(path.join(SUBWT, 'a.txt'), 'v3\n');

  const subWt = planReview(WS, { target: SUBWT, task: task.id });
  assert.equal(subWt.nsPath, 'repos/demo-group/tools/demo-skills');
  assert.equal(subWt.address, 'reviewer:demo-skills');
  assert.equal(subWt.repoDir, realpathSync(SUBWT));
});

const OWN = path.join(WS, 'repos', 'demo_team', 'base-api');
mkdirSync(OWN, { recursive: true });
git(OWN, 'init', '-b', 'main');
writeFileSync(path.join(OWN, 'AGENTS.md'), 'Repository rules.\n');
writeFileSync(path.join(OWN, 'obshee.txt'), 'shared code\n');
git(OWN, 'add', '.');
git(OWN, 'commit', '-m', 'init', '-q');
const PUSHED = git(OWN, 'rev-parse', 'HEAD');
git(OWN, 'update-ref', 'refs/remotes/origin/main', PUSHED);
git(OWN, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
writeFileSync(path.join(OWN, 'orkestrator.txt'), 'unpushed orchestrator work\n');
git(OWN, 'add', '.');
git(OWN, 'commit', '-m', 'orchestrator work past origin', '-q');
const FORK = git(OWN, 'rev-parse', 'HEAD');
const W1 = path.join(OWN, '.claude', 'worktrees', 'a2a-pervyy');
git(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-pervyy', W1, 'main');
writeFileSync(path.join(W1, 'pervyy.txt'), `the first worker's work\n`);
writeFileSync(path.join(W1, 'probe.txt'), 'part of a commit, temporarily taken off by a mutation probe\n');
git(W1, 'add', '.');
git(W1, 'commit', '-m', 'the first one’s work', '-q');
const W2 = path.join(OWN, '.claude', 'worktrees', 'a2a-vtoroy');
git(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-vtoroy', W2, 'main');
writeFileSync(path.join(W2, 'vtoroy.txt'), `the second worker's work\n`);
git(W2, 'add', '.');
git(W2, 'commit', '-m', 'the second one’s work', '-q');
const W3 = path.join(OWN, '.claude', 'worktrees', 'a2a-tretiy');
git(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-tretiy', W3, 'main');
const owned = store.createTask(home, {
  id: 'bl-118-baza-t20260826-120000',
  title: ' diff base',
  slug: 'bl-118-baza',
  stamp: 't20260826-120000',
});
const worker = (address, worktree, wtName, title = null, extra = {}) =>
  store.participantRecord(address, {
    harness: 'claude',
    repo: 'demo_team/base-api',
    repoAbs: OWN,
    worktree,
    worktreeName: wtName,
    branch: `worktree-${wtName}`,
    ...(title ? { title } : {}),
    name: `Worker: ${title ?? owned.title} (0826-1200, ${address.slice('worker:'.length)})`,
    ...extra,
  });
store.upsertParticipant(
  home,
  owned.id,
  worker('worker:pervyy', W1, 'a2a-pervyy', `The worker's branch point`, { baseSha: FORK }),
);
store.upsertParticipant(
  home,
  owned.id,
  worker('worker:vtoroy', W2, 'a2a-vtoroy', 'Reviewer of the review subject', { baseSha: FORK }),
);

let first;
await test('Review the working tree with a committed file temporarily removed', async (t) => {
  const probe = path.join(W1, 'probe.txt');
  const original = readFileSync(probe);
  t.after(() => writeFileSync(probe, original));
  rmSync(probe);

  await t.test('A reverted committed path disappears from the working diff', () => {
    assert.match(String(git(W1, 'status', '--short')), /^D probe\.txt$/);
    assert.equal(git(W1, 'diff', FORK).includes('probe.txt'), false);
    assert.equal(git(W1, 'diff', FORK, 'HEAD').includes('probe.txt'), true);
    assert.equal(
      git(W1, 'diff', git(W1, 'merge-base', 'origin/main', 'HEAD'), '--stat').includes('orkestrator.txt'),
      true,
    );
  });

  first = planReview(WS, { target: W1, task: owned.id });

  await t.test('Dirty tracked changes reach both the diff and the snapshot', async () => {
    assert.equal(first.address, 'reviewer:pervyy');
    assert.equal(store.addressOf(first.owner), 'worker:pervyy');
    assert.equal(first.baseRef, FORK);
    assert.match(first.diff, /pervyy\.txt/);
    assert.doesNotMatch(first.diff, /orkestrator\.txt/);
    assert.match(first.stat, /pervyy\.txt/);
    assert.doesNotMatch(first.stat, /orkestrator\.txt/);
    assert.equal(first.snapshot.clean, false);
    assert.deepEqual(first.snapshot.modifiedTracked, ['probe.txt']);
    assert.match(first.prompt, /modified tracked paths: probe\.txt/);
    assert.match(first.prompt, /content committed at HEAD can be absent from the snapshot/);
    assert.match(first.prompt, /uncommitted content can be present/);
    assert.match(first.prompt, /whether the tracked-tree state below is clean or dirty/);
    assert.match(first.prompt, /do not run Git and do not file a finding/);
    assert.match(first.prompt, /report the discrepancy as unresolved/);
    assert.match(first.prompt, /git show <sha> -- <path>/);
    assert.match(first.reReview, /modified tracked paths: probe\.txt/);
    assert.equal(String(first.baseLine).includes(FORK), true);
    assert.equal(String(first.baseLine).includes('worker:pervyy'), true);
    assert.equal(first.prompt.includes(String(first.baseLine)), true);
    assert.equal(first.reReview.includes(String(first.baseLine)), true);
    assert.equal(first.prompt.includes(`The file is a SNAPSHOT taken at ${first.snapshot.at}`), true);
    assert.equal(first.prompt.includes(`from worktree HEAD ${git(W1, 'rev-parse', 'HEAD')}`), true);
    assert.equal(first.prompt.includes(`The current state is the working copy ${W1} itself`), true);
    assert.equal(first.reReview.includes(`The file is a SNAPSHOT taken at ${first.snapshot.at}`), true);

    const dirtySnapshotOut = await capture(() => review(WS, { target: W1, task: owned.id, dryRun: true }));
    assert.match(dirtySnapshotOut, /diff base:[^\n]*diff snapshot:[^\n]*tracked tree dirty/);
    assert.match(dirtySnapshotOut, /probe\.txt/);
    assert.match(dirtySnapshotOut, /snapshot can omit committed content or include uncommitted content/);
  });
});

await test('Touching a tracked file or rewriting identical bytes leaves the tracked snapshot clean', (t) => {
  const secondFile = path.join(W2, 'vtoroy.txt');
  const secondContents = readFileSync(secondFile, 'utf8');
  t.after(() => {
    writeFileSync(secondFile, secondContents);
    git(W2, 'update-index', '-q', '--refresh');
  });
  const touchedAt = new Date(Date.now() + 2000);
  utimesSync(secondFile, touchedAt, touchedAt);

  const touchedSnapshot = planReview(WS, { target: W2, task: owned.id });
  assert.equal(touchedSnapshot.snapshot.clean, true);
  assert.equal(touchedSnapshot.snapshot.modifiedTracked.length, 0);
  writeFileSync(secondFile, secondContents);

  const identicalSnapshot = planReview(WS, { target: W2, task: owned.id });
  assert.equal(identicalSnapshot.snapshot.clean, true);
  assert.equal(identicalSnapshot.snapshot.modifiedTracked.length, 0);
  writeFileSync(secondFile, 'changed contents\n');

  const changedSnapshot = planReview(WS, { target: W2, task: owned.id });
  assert.equal(changedSnapshot.snapshot.clean, false);
  assert.deepEqual(changedSnapshot.snapshot.modifiedTracked, ['vtoroy.txt']);
});

await test('Explicit base overrides the recorded worker fork', () => {
  const forced = planReview(WS, { target: W1, task: owned.id, base: PUSHED });
  assert.equal(forced.baseRef, PUSHED);
  assert.match(forced.baseLine, /--base/);
});

await test('Reviewer plan, preview and launch agree on rules and tracked state', async (t) => {
  const rulesHost = hostOf(WS, { config: { rules: ['AGENTS.md'] } });
  const rulesOptions = { target: W2, task: owned.id, harness: 'claude' };

  const second = planReview(rulesHost, rulesOptions);
  await t.test('Reviewer eligibility and the clean snapshot', async () => {
    await assertRole('reviewer:vtoroy', rulesOptions.harness, second);
    assert.equal(second.snapshot.clean, true);
    assert.equal(second.snapshot.modifiedTracked.length, 0);
    assert.match(second.prompt, /At snapshot time the tracked tree was clean\./);
    assert.match(second.prompt, /whether the tracked-tree state below is clean or dirty/);
    assert.match(second.prompt, /git show <sha> -- <path>/);
    assert.match(second.reReview, /At snapshot time the tracked tree was clean\./);
  });
  await t.test('Distinct worker addresses have separate reviewers, names and diff files', () => {
    assert.equal(second.address, 'reviewer:vtoroy');
    assert.notEqual(second.address, first.address);
    assert.match(second.diff, /vtoroy\.txt/);
    assert.doesNotMatch(second.diff, /pervyy\.txt/);
    assert.equal(first.name, `Review: The worker's branch point (0826-1200)`);
    assert.equal(second.name, 'Review: Reviewer of the review subject (0826-1200)');
    assert.equal(first.name.includes(owned.title), false);
    assert.ok(first.diffPath.endsWith('review-pervyy.diff'));
    assert.ok(second.diffPath.endsWith('review-vtoroy.diff'));
  });
  claudeSays('backgrounded · cafe34 · reviewer');

  const liveOut = await capture(() => review(rulesHost, { ...rulesOptions, tool: TOOL }));
  assert.equal(liveOut.includes(FORK), true);
  assert.match(liveOut, /by the worker worker:vtoroy/);
  assert.match(liveOut, /reviewer:vtoroy/);
  assert.match(liveOut, /diff base/);

  const SNAPSHOT_LINE = /diff base:[^\n]*diff snapshot: \d{4}-\d{2}-\d{2}T[^\n]*, worktree HEAD [0-9a-f]{7,}/;
  const expectedHead = git(W2, 'rev-parse', 'HEAD');

  const drySnapOut = await capture(() => review(rulesHost, { ...rulesOptions, dryRun: true }));
  for (const output of [liveOut, drySnapOut]) {
    assert.match(output, SNAPSHOT_LINE);
    assert.ok(output.includes(expectedHead), output);
  }
  const expectedReviewerRules = [path.join(W2, 'AGENTS.md'), path.join(WS, 'AGENTS.md')];
  assertRules('reviewer', expectedReviewerRules, second, drySnapOut, liveOut);
});

await test('Re-review refreshes the same seat with the new worktree snapshot', async () => {
  const revPart = store.participantOf(store.readTask(home, owned.id), 'reviewer:vtoroy')?.metadata;
  assert.ok(revPart);
  claudeSays(JSON.stringify([{ name: revPart?.name ?? 'no session', pid: 4242 }]));

  const reReviewed = planReview(WS, { target: W2, task: owned.id });
  assert.equal(reReviewed.address, 'reviewer:vtoroy');
  assert.equal(reReviewed.reuse, true);
  assert.equal(reReviewed.sessionState, 'alive');

  const liftHead = git(W2, 'rev-parse', 'HEAD');
  assert.match(String(revPart?.diffAt), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  assert.equal(revPart?.diffHead, liftHead);
  assert.equal(revPart?.diffClean, true);
  assert.deepEqual(revPart.diffModifiedTracked, []);
  writeFileSync(path.join(W2, 'vtoroy-2.txt'), 'a second batch of work\n');
  git(W2, 'add', '.');
  git(W2, 'commit', '-m', 'a second batch', '-q');
  const afterHead = git(W2, 'rev-parse', 'HEAD');
  writeFileSync(path.join(W2, 'vtoroy.txt'), 'an uncommitted edit after the commit\n');
  claudeSays(JSON.stringify([{ name: revPart?.name ?? 'no session', pid: 4242 }]));
  await capture(() => review(WS, { tool: TOOL, target: W2, task: owned.id }));
  const reStamped = store.participantOf(store.readTask(home, owned.id), 'reviewer:vtoroy')?.metadata;
  assert.equal(reStamped?.diffHead, afterHead);
  assert.notEqual(afterHead, liftHead);
  assert.equal(existsSync(reStamped.diffPath), true);
  assert.notEqual(reStamped.diffPath, revPart.diffPath);
  assert.notEqual(reStamped?.diffAt, revPart?.diffAt);
  assert.equal(reStamped?.diffClean, false);
  assert.deepEqual(reStamped?.diffModifiedTracked, ['vtoroy.txt']);
  assert.equal(reStamped?.name, revPart?.name);
  assert.equal(reStamped?.session, revPart?.session);

  const snapshotStatus = await capture(() => status(WS, { task: owned.id, sessions: {} }));
  assert.match(snapshotStatus, /reviewer:vtoroy[^\n]*tracked tree dirty \(modified tracked paths: vtoroy\.txt\)/);
});

await test('A clone review uses the repository base', () => {
  const cloneWide = planReview(WS, { target: OWN, task: owned.id });
  assert.equal(cloneWide.owner, null);
  assert.equal(cloneWide.address, 'reviewer:base-api');
  assert.equal(cloneWide.baseRef, 'origin/main');
  assert.equal(cloneWide.name, 'Review: diff base (0826-1200)');
});

await test('Legacy, missing and unrelated fork points fall back to ancestry', () => {
  store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy'));

  const legacyBase = planReview(WS, { target: W1, task: owned.id });
  assert.equal(legacyBase.baseRef, FORK);
  assert.doesNotMatch(legacyBase.diff, /orkestrator\.txt/);
  assert.match(legacyBase.diff, /pervyy\.txt/);
  assert.equal(legacyBase.address, 'reviewer:pervyy');
  assert.ok(
    (legacyBase.warnings ?? []).every((w) => !/the target is a worktree/.test(w)),
    "a previous-CLI record: there is no warning about a guessed base — the base isn't a guess",
  );
  assert.equal(legacyBase.name, 'Review: diff base (0826-1200)');

  const GONE = '0123456789abcdef0123456789abcdef01234567';
  store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: GONE }));

  const stale = planReview(WS, { target: W1, task: owned.id });
  assert.equal(stale.baseRef, FORK);
  assert.equal(String(stale.baseLine).includes(GONE), false);
  assert.doesNotMatch(stale.diff, /orkestrator\.txt/);

  const OTHER_TIP = git(W2, 'rev-parse', 'HEAD');
  store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: OTHER_TIP }));

  const rebased = planReview(WS, { target: W1, task: owned.id });
  assert.equal(rebased.baseRef, FORK);
  assert.equal(String(rebased.baseLine).includes(OTHER_TIP), false);
  assert.doesNotMatch(rebased.diff, /vtoroy\.txt/);
  store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: FORK }));
});

await test('Explicit task selection overrides directory pickup', async () => {
  const { plan: forcedPlan, output: orphan } = await captureLaunch(() =>
    review(WS, { target: W1, task: task.id, dryRun: true }),
  );
  assert.doesNotMatch(orphan, /the target is a worktree/);
  assert.equal(orphan.includes(FORK), true);

  const { plan: noTaskPlan, output: noTask } = await captureLaunch(() => review(WS, { target: W1, dryRun: true }));
  assert.doesNotMatch(noTask, /the target is a worktree/);
  assert.equal(noTask.includes(owned.id), true);
  assert.doesNotMatch(noTask, /will be created/);
  assert.match(noTask, /reviewer:pervyy/);
  assert.equal(noTask.includes(FORK), true);
  assert.equal(noTaskPlan.taskId, owned.id);
  assert.equal(noTaskPlan.createNew, null);
  assert.equal(store.addressOf(noTaskPlan.owner), 'worker:pervyy');
  assert.equal(noTaskPlan.baseRef, FORK);
  assert.equal(forcedPlan.taskId, task.id);
});

await test('Reviewer-only ownership participates in pickup', (t) => {
  const reviewerOnly = store.createTask(home, {
    id: 'reviewer-only-t20260827-091000',
    title: 'a review of a directory without a worker',
  });
  t.after(() => store.closeTask(home, reviewerOnly.id));
  store.upsertParticipant(
    home,
    reviewerOnly.id,
    store.participantRecord('reviewer:base-api', {
      harness: 'claude',
      repo: 'demo_team/base-api',
      repoAbs: W3,
      name: 'a2a-reviewer-only-t20260827-091000',
    }),
  );

  const reviewerPickup = planReview(WS, { target: W3 });
  assert.equal(reviewerPickup.taskId, reviewerOnly.id);
  assert.equal(reviewerPickup.createNew, null);
  assert.equal(reviewerPickup.owner, null);
  assert.equal(reviewerPickup.address, 'reviewer:base-api');
});

await test('Competing reviewer claims require an explicit task', (t) => {
  const reviewerClaim = store.createTask(home, {
    id: 'reviewer-claim-t20260827-091500',
    title: 'a second review of the directory',
  });
  t.after(() => store.closeTask(home, reviewerClaim.id));
  store.upsertParticipant(
    home,
    reviewerClaim.id,
    store.participantRecord('reviewer:pervyy', {
      harness: 'claude',
      repo: 'demo_team/a2a-pervyy',
      repoAbs: W1,
      name: 'a2a-reviewer-claim-t20260827-091500',
    }),
  );
  const reviewerAmbiguous = expectThrow(() => planReview(WS, { target: W1 })).msg;
  assert.match(reviewerAmbiguous, /several active tasks at once/);
  assert.equal(reviewerAmbiguous.includes(owned.id), true);
  assert.equal(reviewerAmbiguous.includes(reviewerClaim.id), true);
  assert.match(reviewerAmbiguous, /--task/);
});

await test('Outside targets and tied worker claims cannot hijack pickup', async (t) => {
  const outsideTask = await capture(() =>
    review(WS, { target: OWN, title: 'orchestrator work in base-api', dryRun: true }),
  );
  assert.match(outsideTask, /will be created/);
  assert.equal(outsideTask.includes(`task: ${owned.id}`), false);
  assert.ok(
    new RegExp(`(?:another task is also active|other tasks are also active)[^\\n]*${owned.id}`).test(outsideTask),
    "a target outside active tasks' journals opens its own — and says so",
  );

  const twin = store.createTask(home, {
    id: 'twin-t20260827-090000',
    title: 'twin',
    slug: 'twin',
    stamp: 't20260827-090000',
  });
  t.after(() => store.closeTask(home, twin.id));
  store.upsertParticipant(home, twin.id, worker('worker:pervyy', W1, 'a2a-pervyy-twin'));
  const ambiguous = expectThrow(() => planReview(WS, { target: W1 })).msg;
  assert.match(ambiguous, /several active tasks at once/);
  assert.equal(ambiguous.includes(twin.id), true);
  assert.equal(ambiguous.includes(owned.id), true);
  assert.match(ambiguous, /--task/);
});

async function withSession(id, run) {
  const previous = process.env.CLAUDE_CODE_SESSION_ID;
  if (id === null) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previous;
  }
}
const REVIEW_OWNER = 'sess-hozyain-zahoda';
const ownerWas = store.taskOwner(home, owned.id);
store.claimOwnership(home, owned.id, REVIEW_OWNER);

await test('Foreign ownership blocks directory pickup and suggests an invitation', async () => {
  const gatedReview = await withSession('sess-gost', () => expectThrow(() => planReview(WS, { target: W1 })).msg);
  assert.equal(gatedReview.includes(REVIEW_OWNER), true);
  assert.equal(gatedReview.includes('sess-gost'), true);
  assert.equal(gatedReview.includes(`--task ${owned.id}`), true);
  assert.equal(gatedReview.includes('mailbox {claim: true}'), true);
  assert.equal(gatedReview.includes(W1), true);

  const gateCli = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'promptobus.js'), 'review', W1], {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sess-gost', PATH: `${BIN}${path.delimiter}${PATH0}` },
  });
  const gateCliText = `${gateCli.stdout}${gateCli.stderr}`;
  assert.equal(gateCli.status, 1, gateCliText);
  assert.equal(gateCliText.includes(REVIEW_OWNER), true);
  assert.match(gateCliText, /mailbox \{claim: true\}/);
  assert.doesNotMatch(gateCliText, /\n\s+at /);
  assert.doesNotMatch(gateCliText, /^Error:/m);
});

const reviewCli = (args) =>
  runCli(WS, ['review', ...args], { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` });
await test('Missing paths and task journals are CLI refusals', () => {
  const missingReviewPath = reviewCli([]);
  assertCliRefusal(missingReviewPath);
  assert.match(missingReviewPath.text, /repository path is required/);

  const missingReviewTask = reviewCli([REPO, '--task', 'net-takoy-bl394', '--dry-run']);
  assertCliRefusal(missingReviewTask);
  assert.match(missingReviewTask.text, /there is no task net-takoy-bl394/);
});

await test('A closed journal cannot accept review', () => {
  const DONE_REVIEW = 'bl-395-zakryta-t20260831-120000';
  store.createTask(home, {
    id: DONE_REVIEW,
    title: 'closed task ',
    slug: 'bl-395-zakryta',
    stamp: 't20260831-120000',
  });
  store.closeTask(home, DONE_REVIEW);
  const closedReviewThrow = expectThrow(() => planReview(WS, { target: REPO, task: DONE_REVIEW, dryRun: true }));
  assert.ok(closedReviewThrow.threw);
  assert.equal(closedReviewThrow.name, 'GateError');
  assert.match(closedReviewThrow.msg, /task bl-395-zakryta-t20260831-120000 is closed/);
  assert.match(closedReviewThrow.msg, /worktree/);
  assert.match(closedReviewThrow.msg, /--title/);
  assert.match(closedReviewThrow.msg, /just not this id/);
  assert.doesNotMatch(closedReviewThrow.msg, /will open a task itself/);

  const closedReviewTask = reviewCli([REPO, '--task', DONE_REVIEW, '--dry-run']);
  assertCliRefusal(closedReviewTask);
  assert.match(closedReviewTask.text, /task bl-395-zakryta-t20260831-120000 is closed/);
});

await test('Invited and anonymous sessions respect the owner gate', async (t) => {
  t.after(() => store.claimOwnership(home, owned.id, ownerWas));

  const invitedReview = await withSession('sess-gost', () => planReview(WS, { target: W1, task: owned.id }));
  assert.equal(invitedReview.taskId, owned.id);
  assert.equal(store.addressOf(invitedReview.owner), 'worker:pervyy');

  const ownReview = await withSession(REVIEW_OWNER, () => planReview(WS, { target: W1 }));
  assert.equal(ownReview.taskId, owned.id);
  assert.equal(ownReview.createNew, null);

  const anonReview = await withSession(null, () => planReview(WS, { target: W1 }));
  assert.equal(anonReview.taskId, owned.id);
});

await test('Review binds the session only to the selected task', async (t) => {
  const BIND_SESS = 'sess-vedyot-zahod';
  const ownerWasBind = store.taskOwner(home, owned.id);
  store.claimOwnership(home, owned.id, BIND_SESS);
  t.after(() => store.claimOwnership(home, owned.id, ownerWasBind));
  assert.equal(store.boundTaskId(home, BIND_SESS), owned.id);
  await withSession(BIND_SESS, () =>
    capture(() => review(WS, { tool: TOOL, target: OWN, title: 'a review of an unrelated directory' })),
  );
  assert.equal(store.boundTaskId(home, BIND_SESS), owned.id);
  rmSync(store.sessionFile(home, BIND_SESS), { force: true });
  await withSession(BIND_SESS, () => capture(() => review(WS, { tool: TOOL, target: W1 })));
  assert.equal(store.boundTaskId(home, BIND_SESS), owned.id);
});

await test('Unowned and empty targets report the correct task', async () => {
  const orphanNoTask = await capture(() =>
    review(WS, { target: W3, title: 'a review of a worktree without an owner', dryRun: true }),
  );
  assert.doesNotMatch(orphanNoTask, /the target is a worktree/);

  const quietClone = await capture(() => review(WS, { target: OWN, task: owned.id, dryRun: true }));

  const quietOwned = await capture(() => review(WS, { target: W1, task: owned.id, dryRun: true }));
  assert.doesNotMatch(quietClone, /the target is a worktree/);
  assert.doesNotMatch(quietOwned, /the target is a worktree/);
  store.upsertParticipant(home, owned.id, worker('worker:tretiy', W3, 'a2a-tretiy', null, { baseSha: FORK }));

  const emptyOut = await capture(() => review(WS, { target: W3, task: owned.id }));
  assert.match(emptyOut, /nothing to review/);
  assert.equal(emptyOut.includes(FORK), true);
});

await test('Paths outside a repository fail before review', () => {
  const OUT = path.join(SB, 'outside');
  mkdirSync(OUT, { recursive: true });
  git(OUT, 'init', '-b', 'main');
  const outside = expectThrow(() => planReview(WS, { target: OUT, title: 'an unrelated directory' }));
  assert.ok(outside.threw);
  assert.match(outside.msg, /outside the workspace/);

  const GROUP = path.join(WS, 'repos', 'demo_team');
  const group = expectThrow(() => planReview(WS, { target: GROUP, title: 'a group folder' }));
  assert.ok(group.threw);
  assert.match(group.msg, /clone not found/);
  assert.doesNotMatch(group.msg, /outside the workspace/);
  assert.equal(plan.skill, null);
  assert.match(plan.prompt, /\[critical\|major\|minor\]/);
});

await test('Merged default branch advances the comparison base', () => {
  writeFileSync(path.join(OWN, 'chuzhaya.txt'), 'foreign accepted work\n');
  git(OWN, 'add', '.');
  git(OWN, 'commit', '-m', 'foreign work, already accepted into main', '-q');
  const MERGED = git(OWN, 'rev-parse', 'HEAD');
  git(W1, 'merge', '--no-edit', '-q', 'main');
  store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: FORK }));
  assert.equal(git(W1, 'diff', FORK, '--stat').includes('chuzhaya.txt'), true);

  const merged = planReview(WS, { target: W1, task: owned.id });
  assert.equal(merged.baseRef, MERGED);
  assert.doesNotMatch(merged.diff, /chuzhaya\.txt/);
  assert.match(merged.diff, /pervyy\.txt/);
  assert.equal(String(merged.baseLine).includes(MERGED), true);
  assert.equal(String(merged.baseLine).includes(FORK), true);
  assert.match(merged.baseLine, /was left behind/);
});

const rulesTemplate = path.join(SB, 'rules-template');
mkdirSync(rulesTemplate);
git(rulesTemplate, 'init', '-b', 'main');
writeFileSync(path.join(rulesTemplate, 'AGENTS.md'), 'Repository rules.\n');
git(rulesTemplate, 'add', 'AGENTS.md');
git(rulesTemplate, 'commit', '-m', 'init', '-q');
function rulesRepository(name, branch = 'main') {
  const repo = path.join(WS, 'repos', 'demo_team', name);
  cpSync(rulesTemplate, repo, { recursive: true, errorOnExist: true, force: false });
  if (branch !== 'main') git(repo, 'branch', '-m', branch);
  return repo;
}

await test('A worktree without a fork warns when using origin/main', () => {
  const NOLOCAL = rulesRepository('no-local-default', 'work');

  git(NOLOCAL, 'update-ref', 'refs/remotes/origin/main', git(NOLOCAL, 'rev-parse', 'HEAD'));
  const NLWT = path.join(NOLOCAL, '.claude', 'worktrees', 'a2a-bez-bazy');
  git(NOLOCAL, 'worktree', 'add', '-q', '-b', 'worktree-a2a-bez-bazy', NLWT, 'work');
  writeFileSync(path.join(NLWT, 'rabota.txt'), `worker's work\n`);
  git(NLWT, 'add', '.');
  git(NLWT, 'commit', '-m', 'work', '-q');
  store.upsertParticipant(
    home,
    owned.id,
    store.participantRecord('worker:bezbazy', {
      harness: 'claude',
      repo: 'demo_team/no-local-default',
      repoAbs: NOLOCAL,
      worktree: NLWT,
      worktreeName: 'a2a-bez-bazy',
      branch: 'worktree-a2a-bez-bazy',
      name: 'Worker: no base (0826-1200, bezbazy)',
    }),
  );

  const noBase = planReview(WS, { target: NLWT, task: owned.id });
  assert.ok(
    (noBase.warnings ?? []).some(
      (w) => /the target is a worktree/.test(w) && /has no branch point/.test(w) && /--base/.test(w),
    ),
    'a record with a worktree and no baseSha gives a warning, not a calm line',
  );
  assert.equal(noBase.baseRef, 'origin/main');
  assert.match(noBase.baseLine, /repository default branch/);
});

await test('Remote HEAD wins over competing default branches', () => {
  const DUAL = rulesRepository('dual-default', 'master');

  const D0 = git(DUAL, 'rev-parse', 'HEAD');
  git(DUAL, 'branch', 'main');
  git(DUAL, 'update-ref', 'refs/remotes/origin/master', D0);
  writeFileSync(path.join(DUAL, 'ork.txt'), 'orchestrator work on master\n');
  git(DUAL, 'add', '.');
  git(DUAL, 'commit', '-m', 'orchestrator work', '-q');
  const D1 = git(DUAL, 'rev-parse', 'HEAD');
  const DW = path.join(DUAL, '.claude', 'worktrees', 'a2a-dual');
  git(DUAL, 'worktree', 'add', '-q', '-b', 'worktree-a2a-dual', DW, 'master');
  writeFileSync(path.join(DW, 'rabota.txt'), `worker's work\n`);
  git(DW, 'add', '.');
  git(DW, 'commit', '-m', 'work', '-q');
  store.upsertParticipant(
    home,
    owned.id,
    store.participantRecord('worker:dual', {
      harness: 'claude',
      repo: 'demo_team/dual-default',
      repoAbs: DUAL,
      worktree: DW,
      worktreeName: 'a2a-dual',
      branch: 'worktree-a2a-dual',
      name: 'Worker: two default branches (0826-1200, dual)',
    }),
  );
  assert.equal(git(DUAL, 'rev-parse', 'master'), D1);
  assert.equal(git(DUAL, 'rev-parse', 'main'), D0);
  // english-authoring: input — preserve Unicode bytes
  const UNTRACKED_NOTE = 'новая заметка.txt';
  const TRACKED_NOTE = 'закоммиченная заметка.txt';
  // english-authoring: end
  writeFileSync(path.join(DW, UNTRACKED_NOTE), 'a note\n');
  writeFileSync(path.join(DW, TRACKED_NOTE), 'staged\n');
  git(DW, 'add', TRACKED_NOTE);
  git(DW, 'commit', '-m', 'a staged note', '-q');

  const dual = planReview(WS, { target: DW, task: owned.id });
  assert.equal(dual.baseRef, D1);
  assert.match(dual.baseLine, /merge-base with master/);
  assert.doesNotMatch(dual.diff, /ork\.txt/);
  assert.match(dual.diff, /rabota\.txt/);
  assert.equal(dual.untracked.includes(UNTRACKED_NOTE), true);
  assert.ok(
    !dual.untracked.some((f) => /\\3\d\d/.test(f)),
    `untracked files go to the reviewer under their own names, not octal-escaped`,
  );
  assert.equal(dual.prompt.includes(UNTRACKED_NOTE), true);
  assert.equal(dual.diff.includes(TRACKED_NOTE), true);
  assert.equal(dual.stat.includes(TRACKED_NOTE), true);
  assert.doesNotMatch(dual.diff, /\\3\d\d/);
  assert.doesNotMatch(dual.stat, /\\3\d\d/);
});

await test('A rewound default cannot hide worker changes', () => {
  const REB = rulesRepository('rebase-api');

  writeFileSync(path.join(REB, 'ork.txt'), 'orchestrator work\n');
  git(REB, 'add', '.');
  git(REB, 'commit', '-m', 'orchestrator work', '-q');
  const R_FORK = git(REB, 'rev-parse', 'HEAD');
  const RW = path.join(REB, '.claude', 'worktrees', 'a2a-reb');
  git(REB, 'worktree', 'add', '-q', '-b', 'worktree-a2a-reb', RW, 'main');
  writeFileSync(path.join(RW, 'rabota.txt'), `worker's work\n`);
  git(RW, 'add', '.');
  git(RW, 'commit', '-m', `worker's work`, '-q');
  store.upsertParticipant(
    home,
    owned.id,
    store.participantRecord('worker:reb', {
      harness: 'claude',
      repo: 'demo_team/rebase-api',
      repoAbs: REB,
      worktree: RW,
      worktreeName: 'a2a-reb',
      branch: 'worktree-a2a-reb',
      baseSha: R_FORK,
      name: 'Worker: a rewritten base (0826-1200, reb)',
    }),
  );
  git(REB, 'commit', '--amend', '-q', '-m', 'orchestrator work, rewritten');
  assert.notEqual(git(RW, 'merge-base', 'main', 'HEAD'), R_FORK);

  const rewound = planReview(WS, { target: RW, task: owned.id });
  assert.equal(rewound.baseRef, R_FORK);
  assert.doesNotMatch(rewound.diff, /ork\.txt/);
  assert.match(rewound.diff, /rabota\.txt/);
  assert.match(rewound.baseLine, /work already merged/);
});

await test('Merged branches keep their original comparison point', () => {
  const MRG = rulesRepository('merged-api');

  const M_FORK = git(MRG, 'rev-parse', 'HEAD');
  const MW = path.join(MRG, '.claude', 'worktrees', 'a2a-mrg');
  git(MRG, 'worktree', 'add', '-q', '-b', 'worktree-a2a-mrg', MW, 'main');
  writeFileSync(path.join(MW, 'sdelano.txt'), `worker's work\n`);
  git(MW, 'add', '.');
  git(MW, 'commit', '-m', `worker's work`, '-q');
  git(MRG, 'merge', '--ff-only', '-q', 'worktree-a2a-mrg');
  store.upsertParticipant(
    home,
    owned.id,
    store.participantRecord('worker:mrg', {
      harness: 'claude',
      repo: 'demo_team/merged-api',
      repoAbs: MRG,
      worktree: MW,
      worktreeName: 'a2a-mrg',
      branch: 'worktree-a2a-mrg',
      baseSha: M_FORK,
      name: 'Worker: a merged branch (0826-1200, mrg)',
    }),
  );
  assert.equal(git(MW, 'merge-base', 'main', 'HEAD'), git(MW, 'rev-parse', 'HEAD'));

  const mergedBack = planReview(WS, { target: MW, task: owned.id });
  assert.equal(mergedBack.baseRef, M_FORK);
  assert.match(mergedBack.diff, /sdelano\.txt/);
  assert.match(mergedBack.baseLine, /work already merged/);
  store.upsertParticipant(
    home,
    owned.id,
    store.participantRecord('worker:mrg', {
      harness: 'claude',
      repo: 'demo_team/merged-api',
      repoAbs: MRG,
      worktree: MW,
      worktreeName: 'a2a-mrg',
      branch: 'worktree-a2a-mrg',
      name: 'Worker: a merged branch (0826-1200, mrg)',
    }),
  );

  const mergedNoBase = planReview(WS, { target: MW, task: owned.id });
  assert.ok(
    (mergedNoBase.warnings ?? []).some((w) => /matches/.test(w) && /--base/.test(w)) ||
      /matches/.test(String(mergedNoBase.baseLine)),
    'an empty diff on a merged branch is explained, not passed off as no work at all',
  );
});

await test('Untouched worktrees remain empty', () => {
  const untouched = planReview(WS, { target: W3, task: owned.id });
  assert.equal(untouched.baseRef, FORK);
  assert.doesNotMatch(untouched.baseLine, /already merged/);
  assert.match(untouched.baseLine, /worktree branch point of worker:tretiy/);
});

const EVIDENCE = path.join(SB, 'evidence.md');
writeFileSync(EVIDENCE, 'thirteen probes, line by line\n');
const ATTACHED_GATES = path.join(SB, 'gates-pervyy.json');
writeFileSync(
  ATTACHED_GATES,
  `${JSON.stringify({
    schemaVersion: 1,
    records: [
      {
        command: 'npm test',
        exit: 0,
        tree: FORK,
        dirty: false,
        at: '2026-09-16T12:00:00.000Z',
        by: 'worker:pervyy',
      },
    ],
  })}\n`,
);
const FOREIGN_EVIDENCE = path.join(SB, 'chuzhoe.md');
writeFileSync(FOREIGN_EVIDENCE, `the second worker's evidence\n`);
store.sendMessage(home, owned.id, {
  from: 'worker:pervyy',
  to: 'orchestrator',
  type: 'artifact',
  body: 'probe',
  artifactPath: EVIDENCE,
});
store.sendMessage(home, owned.id, {
  from: 'worker:pervyy',
  to: 'orchestrator',
  type: 'artifact',
  body: 'gates',
  artifactPath: ATTACHED_GATES,
});
store.sendMessage(home, owned.id, {
  from: 'worker:vtoroy',
  to: 'orchestrator',
  type: 'artifact',
  body: 'foreign',
  artifactPath: FOREIGN_EVIDENCE,
});

await test('Worker evidence stays scoped to the owning assignment', () => {
  const attachedPlan = planReview(WS, { target: W1, task: owned.id });
  const evidenceLine =
    String(attachedPlan.prompt)
      .split('\n')
      .find((line) => line.startsWith('- ') && line.includes('evidence.md')) ?? '';
  assert.equal(evidenceLine.includes(path.join(store.filesDir(home, owned.id), 'evidence.md')), true);
  assert.match(evidenceLine, / — other — /);
  assert.match(evidenceLine, /\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*$/);
  assert.match(attachedPlan.prompt, /- .*gates-pervyy\.json — gate record — /);
  assert.match(attachedPlan.prompt, /Gate records attached to this task, read them/);
  assert.doesNotMatch(attachedPlan.prompt, /chuzhoe\.md/);
  assert.doesNotMatch(attachedPlan.reReview, /chuzhoe\.md/);
  assert.equal(String(attachedPlan.prompt).includes(ATTACHMENT_CONTRACT), true);
  assert.equal(String(attachedPlan.reReview).includes(ATTACHMENT_CONTRACT), true);
  assert.equal(String(attachedPlan.reReview).includes(path.join(store.filesDir(home, owned.id), 'evidence.md')), true);

  const emptyPlan = planReview(WS, { target: W3, task: owned.id });
  assert.ok(
    new RegExp(`worker:tretiy attached nothing as of ${emptyPlan.snapshot.at}`).test(String(emptyPlan.prompt)),
    'an address with no attachments gets the whole list rather than a silent gap',
  );
  assert.ok(Array.isArray(emptyPlan.attachments?.files));
  assert.equal(emptyPlan.attachments.files.length, 0);
  assert.equal(String(attachedPlan.prompt).includes(`attached these as of ${attachedPlan.snapshot.at}`), true);
  assert.match(attachedPlan.prompt, /attached after that moment reaches you only with a re-review/);
  assert.equal(String(attachedPlan.reReview).includes(`attached these as of ${attachedPlan.snapshot.at}`), true);
  assert.ok(
    String(attachedPlan.prompt).indexOf('evidence.md — other') <
      String(attachedPlan.prompt).indexOf('gates-pervyy.json — gate record'),
    'the list holds send order, oldest first',
  );

  const noOwnerPlan = planReview(WS, { target: REPO, task: task.id });
  assert.match(noOwnerPlan.prompt, /This subject is not a participant worktree/);
  assert.equal(noOwnerPlan.attachments, null);
  assert.doesNotMatch(noOwnerPlan.prompt, /attached nothing as of/);
});

const SEAT_WT = path.join(REPO, '.claude', 'worktrees', 'a2a-seat');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-seat', SEAT_WT, 'main');
function seatWorker(task, slug) {
  store.upsertParticipant(
    home,
    task.id,
    store.participantRecord(`worker:${slug}`, {
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      worktree: SEAT_WT,
      branch: 'worktree-a2a-seat',
    }),
  );
}
function seatApprover(task, address, started) {
  store.upsertParticipant(
    home,
    task.id,
    store.participantRecord(address, {
      repo: 'demo_team/orders-api',
      repoAbs: SEAT_WT,
      ...(started === undefined ? {} : { started }),
    }),
  );
}
function seatEvidence(task, from, file, body, contents) {
  const artifactPath = path.join(SB, file);
  writeFileSync(artifactPath, contents);
  store.sendMessage(home, task.id, { from, to: 'orchestrator', type: 'artifact', body, artifactPath });
}

await test('Approver and worker seats keep their own evidence', () => {
  const seatTask = store.createTask(home, { id: 'pb250-seat', title: 'approver seat' });
  seatWorker(seatTask, 'seat');
  seatApprover(seatTask, 'approver:seat', '2026-09-25T12:00:00.000Z');
  seatEvidence(seatTask, 'approver:seat', 'approver-evidence.md', 'probe', 'approver probe\n');
  seatEvidence(seatTask, 'worker:seat', 'worker-seat.md', 'worker', 'worker probe\n');

  const seatPlan = planReview(WS, { target: REPO, task: seatTask.id });
  assert.equal(seatPlan.reviewedAddress, 'approver:seat');
  assert.equal(seatPlan.attachmentSeat?.kind, 'one');
  assert.match(seatPlan.prompt, /This subject selects approver:seat as its recorded approver/);
  assert.match(seatPlan.prompt, /approver:seat attached these as of/);
  assert.match(seatPlan.prompt, /approver-evidence\.md — other — /);
  assert.equal(String(seatPlan.reReview).includes('approver-evidence.md'), true);
  assert.doesNotMatch(seatPlan.prompt, /worker-seat\.md/);

  const workerSeatPlan = planReview(WS, { target: SEAT_WT, task: seatTask.id });
  assert.equal(workerSeatPlan.reviewedAddress, 'worker:seat');
  assert.equal(workerSeatPlan.attachmentSeat, null);
  assert.match(workerSeatPlan.prompt, /worker:seat attached these as of/);
  assert.match(workerSeatPlan.prompt, /The approver approver:seat recorded this worktree/);
  assert.match(workerSeatPlan.prompt, /approver:seat attached these as of/);
  assert.match(workerSeatPlan.prompt, /approver-evidence\.md — other — /);
  assert.ok(
    String(workerSeatPlan.prompt).indexOf('worker:seat attached these') <
      String(workerSeatPlan.prompt).indexOf('The approver approver:seat recorded this worktree'),
    'a worker worktree stays that worker list when an approver recorded the same path',
  );
  assert.doesNotMatch(workerSeatPlan.prompt, /one approver whose recorded repository/);
  seatApprover(seatTask, 'approver:later', '2026-09-25T18:00:00.000Z');
  seatEvidence(seatTask, 'approver:later', 'later-evidence.md', 'later', 'later probe\n');

  const latestPlan = planReview(WS, { target: REPO, task: seatTask.id });
  assert.equal(latestPlan.reviewedAddress, 'approver:later');
  assert.equal(latestPlan.attachmentSeat?.kind, 'latest');
  assert.match(latestPlan.prompt, /the latest lifted/);
  assert.match(latestPlan.prompt, /approver:seat \(started 2026-09-25T12:00:00.000Z\)/);
  assert.match(latestPlan.prompt, /later-evidence\.md — other — /);
  assert.doesNotMatch(latestPlan.prompt, /approver-evidence\.md/);

  const besideLatest = planReview(WS, { target: SEAT_WT, task: seatTask.id });
  assert.equal(besideLatest.reviewedAddress, 'worker:seat');
  assert.equal(besideLatest.approverBeside?.kind, 'latest');
  assert.match(besideLatest.prompt, /worker:seat attached these as of/);
  assert.match(besideLatest.prompt, /The approver list is approver:later, the latest lifted/);
  assert.match(besideLatest.prompt, /later-evidence\.md — other — /);
  assert.doesNotMatch(besideLatest.prompt, /approver-evidence\.md/);
  assert.ok(
    String(besideLatest.prompt).indexOf('worker:seat attached these') <
      String(besideLatest.prompt).indexOf('The approver list is approver:later'),
    'a worktree subject lists the latest approver after the worker list',
  );
});

await test('Tied seats cannot lend evidence', () => {
  const tieTask = store.createTask(home, { id: 'pb250-tie', title: 'approver tie' });
  seatWorker(tieTask, 'tie');
  seatEvidence(tieTask, 'worker:tie', 'tie-worker.md', 'worker', 'worker tie\n');
  for (const slug of ['one', 'two']) {
    seatApprover(tieTask, `approver:${slug}`, '2026-09-25T12:00:00.000Z');
  }

  const tiePlan = planReview(WS, { target: REPO, task: tieTask.id });
  assert.equal(tiePlan.attachmentSeat?.kind, 'several');
  assert.equal(tiePlan.attachments, null);
  assert.equal(tiePlan.reviewedAddress, null);
  assert.match(tiePlan.prompt, /does not pick a reviewed address/);
  assert.match(tiePlan.prompt, /approver:one \(started/);
  assert.match(tiePlan.prompt, /approver:two \(started/);
  assert.doesNotMatch(tiePlan.prompt, /This subject is not a participant worktree/);

  const tieWt = planReview(WS, { target: SEAT_WT, task: tieTask.id });
  assert.equal(tieWt.reviewedAddress, 'worker:tie');
  assert.equal(tieWt.approverBeside?.kind, 'several');
  assert.equal(tieWt.approverFiles, null);
  assert.match(tieWt.prompt, /no approver attachment list is built/);
  assert.match(tieWt.prompt, /worker:tie attached these as of/);
  assert.match(tieWt.prompt, /tie-worker\.md — other — /);
});

await test('Seats without a matching checkout do not claim evidence', () => {
  const bareTask = store.createTask(home, { id: 'pb250-bare', title: 'approver without started' });
  seatWorker(bareTask, 'bare');
  seatEvidence(bareTask, 'worker:bare', 'bare-worker.md', 'worker', 'worker bare\n');
  seatApprover(bareTask, 'approver:stamped', '2026-09-25T12:00:00.000Z');
  seatApprover(bareTask, 'approver:bare');

  const barePlan = planReview(WS, { target: REPO, task: bareTask.id });
  assert.equal(barePlan.attachmentSeat?.kind, 'several');
  assert.equal(barePlan.attachments, null);
  assert.equal(barePlan.reviewedAddress, null);
  assert.match(barePlan.prompt, /approver:bare/);
  assert.match(barePlan.prompt, /approver:stamped \(started/);
  assert.match(barePlan.prompt, /does not pick a reviewed address/);

  const bareWt = planReview(WS, { target: SEAT_WT, task: bareTask.id });
  assert.equal(bareWt.reviewedAddress, 'worker:bare');
  assert.equal(bareWt.approverBeside?.kind, 'several');
  assert.equal(bareWt.approverFiles, null);
  assert.match(bareWt.prompt, /no approver attachment list is built/);
  assert.match(bareWt.prompt, /worker:bare attached these as of/);
  assert.match(bareWt.prompt, /bare-worker\.md — other — /);
});

await test('An empty seat does not inherit foreign evidence', () => {
  const quietTask = store.createTask(home, { id: 'pb250-quiet', title: 'approver attached nothing' });
  seatWorker(quietTask, 'quiet');
  seatEvidence(quietTask, 'worker:quiet', 'quiet-worker.md', 'worker', 'worker quiet\n');
  seatApprover(quietTask, 'approver:quiet', '2026-09-25T12:00:00.000Z');

  const quietPlan = planReview(WS, { target: SEAT_WT, task: quietTask.id });
  assert.equal(quietPlan.reviewedAddress, 'worker:quiet');
  assert.equal(quietPlan.approverBeside?.kind, 'one');
  assert.match(quietPlan.prompt, /worker:quiet attached these as of/);
  assert.match(quietPlan.prompt, /approver:quiet attached nothing as of/);
  assert.match(quietPlan.prompt, /whole approver list/);
  assert.ok(
    String(quietPlan.prompt).indexOf('worker:quiet attached these') <
      String(quietPlan.prompt).indexOf('approver:quiet attached nothing'),
    'a worktree approver that attached nothing says so',
  );
});

const brokenArtifactDir = path.join(store.taskDir(home, owned.id), 'artifacts');
const artifactRecordOf = (filename) =>
  readdirSync(brokenArtifactDir)
    .map((n) => path.join(brokenArtifactDir, n))
    .find((f) => JSON.parse(readFileSync(f, 'utf8')).filename === filename);
const brokenArtifactFile = artifactRecordOf('evidence.md');
const foreignArtifactFile = artifactRecordOf('chuzhoe.md');
const brokenArtifactBody = readFileSync(brokenArtifactFile, 'utf8');
const foreignArtifactBody = readFileSync(foreignArtifactFile, 'utf8');
const gatesArtifactFile = artifactRecordOf('gates-pervyy.json');
const gatesArtifactBody = readFileSync(gatesArtifactFile, 'utf8');
const attic = (f) => path.join(store.brokenArtifactsDir(home, owned.id), path.basename(f));

await test('Corrupt and swept artifacts cannot be presented as verified', (t) => {
  function restoreRecords() {
    writeFileSync(brokenArtifactFile, brokenArtifactBody);
    writeFileSync(gatesArtifactFile, gatesArtifactBody);
    writeFileSync(foreignArtifactFile, foreignArtifactBody);
    for (const f of [brokenArtifactFile, gatesArtifactFile, foreignArtifactFile]) rmSync(attic(f), { force: true });
  }
  t.after(restoreRecords);
  for (const f of [brokenArtifactFile, gatesArtifactFile, foreignArtifactFile]) writeFileSync(f, '{ not json\n');

  const brokenPlan = planReview(WS, { target: W1, task: owned.id });
  assert.match(brokenPlan.prompt, /artifact record\(s\) of that address could not be read, so the list may be short/);
  assert.doesNotMatch(brokenPlan.prompt, /evidence\.md/);
  assert.equal(brokenPlan.attachments.broken.length, 2);
  assert.ok(
    brokenPlan.attachments.broken.every((n) =>
      [brokenArtifactFile, gatesArtifactFile].some((f) => n.includes(path.basename(f, '.json'))),
    ),
    'the short-list warning is scoped to the reviewed address',
  );
  assert.ok(
    !brokenPlan.attachments.broken.some((n) => n.includes(path.basename(foreignArtifactFile, '.json'))),
    'the short-list warning is scoped to the reviewed address',
  );
  assert.ok(
    ![brokenArtifactFile, gatesArtifactFile].some(existsSync),
    'the corrupt record is set aside by the first read, which is why the note is spent',
  );
  assert.ok(
    [brokenArtifactFile, gatesArtifactFile].every((f) => existsSync(attic(f))),
    'the corrupt record is set aside by the first read, which is why the note is spent',
  );

  const brokenAgain = planReview(WS, { target: W1, task: owned.id });
  assert.match(brokenAgain.prompt, /artifact record\(s\) of that address could not be read, so the list may be short/);
  assert.equal(brokenAgain.attachments.broken.length, 2);
  assert.ok(
    brokenAgain.attachments.broken.some((n) => n.includes(path.basename(brokenArtifactFile, '.json'))),
    'a record already set aside is still counted, and by the journal rather than by the note',
  );
  assert.ok(
    brokenAgain.gateRecords.some((f) => path.basename(f) === 'gates-pervyy.json'),
    'blocks that disagree are named, not left for the reviewer to notice',
  );
  assert.match(brokenAgain.prompt, /Gate records attached to this task/);
  assert.doesNotMatch(brokenAgain.prompt, /- .*gates-pervyy\.json — gate record/);
  assert.match(brokenAgain.prompt, /the list may be short/);
  restoreRecords();
  assert.match(String(String(planReview(WS, { target: W1, task: owned.id }).prompt)), /evidence\.md — other — /);
  rmSync(brokenArtifactFile);

  const sweptPlan = planReview(WS, { target: W1, task: owned.id });
  assert.doesNotMatch(sweptPlan.prompt, /evidence\.md/);
  assert.doesNotMatch(sweptPlan.prompt, /the list may be short/);
  assert.equal(sweptPlan.attachments.broken.length, 0);
  assert.match(sweptPlan.prompt, /- .*gates-pervyy\.json — gate record/);
});

await test('Forged message paths cannot escape the artifact directory', (t) => {
  const messageDir = path.join(store.taskDir(home, owned.id), 'messages');
  const sampleMessage = readdirSync(messageDir)
    .map((n) => JSON.parse(readFileSync(path.join(messageDir, n), 'utf8')))
    .find((m) => m.type === 'artifact' && m.artifact === path.basename(brokenArtifactFile, '.json'));
  const forgedMessage = path.join(messageDir, '20260826T120000000-9999-ffffff.json');
  writeFileSync(
    forgedMessage,
    JSON.stringify({
      ...sampleMessage,
      id: '20260826T120000000-9999-ffffff',
      type: 'artifact',
      body: 'a record whose identifier leads the path out of the task',
      artifact: '../../../../evil',
    }),
  );
  const escapeTarget = path.join(home, 'evil.json');
  writeFileSync(escapeTarget, '{"schemaVersion":1}\n');
  t.after(() => {
    rmSync(forgedMessage);
    rmSync(escapeTarget);
  });

  const forgedPlan = planReview(WS, { target: W1, task: owned.id });
  assert.doesNotMatch(forgedPlan.prompt, /evil/);
  assert.equal(forgedPlan.attachments.broken.length, 0);
});

store.closeTask(home, owned.id);
const reviewRun = (options, cwd, env = { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` }) =>
  runRole('review', WS, options, env, cwd);

await test('Launch failure preserves the pending journal for recovery', (t) => {
  const FAIL_TITLE = 'a review that did not come up';
  claudeFails();

  const failed = reviewRun({ target: FRESH, title: FAIL_TITLE });
  const failText = `${failed.stdout}${failed.stderr}`;
  const orphanTask = store.activeTasks(home).find((t) => t.title === FAIL_TITLE);
  assert.ok(orphanTask, failText);
  t.after(() => store.closeTask(home, orphanTask.id));
  const orphanReviewer = store.participantOf(orphanTask, 'reviewer:fresh-api');
  const failedReviewer = orphanReviewer?.metadata;
  assert.equal(failed.status, 1, failText);
  assert.match(failText, /claude --bg exited with code 1/);
  assert.ok(failedReviewer);
  assert.equal(failedReviewer.repo, 'repos/demo_team/fresh-api');
  assert.equal(failedReviewer.repoAbs, realpathSync(FRESH));
  assert.ok(failedReviewer.name?.startsWith('Review: '));
  assert.equal(boundSessionOf(orphanReviewer), null);
  assert.ok(!Object.hasOwn(failedReviewer, 'sessionId'));
  assert.equal(failedReviewer?.pending, true);
  assert.equal(existsSync(path.join(store.filesDir(home, orphanTask.id), 'review-fresh-api.diff')), true);
  assert.equal(existsSync(path.join(store.workersDir(home, orphanTask.id), 'reviewer-fresh-api.settings.json')), true);
  assert.equal(existsSync(path.join(store.workersDir(home, orphanTask.id), 'reviewer-fresh-api.mcp.json')), true);
  assert.match(failText, /active orphan task/);
  assert.match(failText, /repeating review <path> without --task will skip this orphan/);
  assert.equal(failText.includes(orphanTask.id), true);
  assert.equal(failText.includes(`promptobus done --task ${orphanTask.id}`), true);
});

await test('Admission failure creates no task or session', async () => {
  const GATE_TITLE = 'a review that must not exist';
  const activeBefore = store.activeTasks(home).length;
  const gated = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(reviewUrl)});\n` +
        `try { await m.review(${JSON.stringify(WS)}, ${JSON.stringify({ title: GATE_TITLE })}); }\n` +
        'catch (e) { console.error(e.message); process.exit(1); }',
    ],
    { encoding: 'utf8', cwd: REPO, env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
  );
  const gateText = `${gated.stdout}${gated.stderr}`;
  assert.equal(gated.status, 1);
  assert.match(gateText, /repository path is required/);
  assert.equal(store.activeTasks(home).length, activeBefore);
  assert.ok(!store.activeTasks(home).some((t) => t.title === GATE_TITLE), 'no task is opened by the current directory');

  const refused = reviewRun({ target: NOT_A_REPO }, REPO);
  const refusedText = `${refused.stdout}${refused.stderr}`;
  assert.equal(refused.status, 1);
  assert.equal(refusedText.includes(`${NOT_A_REPO}: not a git repository`), true);
  assert.doesNotMatch(refusedText, /TypeError|plan\.warnings/);
});

await test('The resolver selects the actual binary used for launch', async () => {
  const ALT = path.join(SB, 'alt-bin');
  const ALT_ARGV = path.join(SB, 'alt-argv.txt');
  stubCommand(
    ALT,
    'claude',
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--bg') {
  writeFileSync(${JSON.stringify(ALT_ARGV)}, args.join(' '));
  writeFileSync(${JSON.stringify(BG_RAISED)}, args[args.indexOf('--name') + 1] ?? '');
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(BG_NATIVE_ID)}, nativeId);
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
}
process.stdout.write('[]');`,
  );
  const ALT_BIN = path.join(ALT, process.platform === 'win32' ? 'claude.cmd' : 'claude');

  const altTask = store.createTask(home, { id: 't20260828-124500', title: 'a review with a foreign binary' });
  claudeSays('[]');

  const altOut = await capture(() =>
    review(WS, {
      target: REPO,
      task: altTask.id,
      tool: { ok: true, bin: ALT_BIN, version: '2.1.295', note: `claude not found in PATH — taken from ${ALT}` },
    }),
  );
  assert.equal(existsSync(ALT_ARGV), true);
  assert.equal(readFileSync(ALT_ARGV, 'utf8').includes('--bg'), true);
  assert.equal(altOut.includes(ALT), true);

  const reviewHost = hostOf(WS);
  assert.equal(
    altOut.includes(
      'promptobus copy: cli=' +
        reviewHost.binPath() +
        ' package=' +
        PACKAGE_PATH +
        '@' +
        PACKAGE_VERSION +
        ' host=' +
        reviewHost.version +
        ' participant=' +
        ALT_BIN +
        ' version=2.1.295',
    ),
    true,
  );
});

await test('An obsolete Claude binary is refused before launch', () => {
  const oldTask = store.createTask(home, { id: 't20260828-124600', title: 'a review on an old binary' });

  const oldRun = reviewRun({ target: REPO, task: oldTask.id, tool: oldClaudeTool }, SB);
  assertOldClaude('reviewer', oldRun);
  assert.ok(
    !store.readTask(home, oldTask.id).participants.some((p) => String(store.addressOf(p)).startsWith('reviewer:')),
    `a version refusal for the reviewer does not write to the journal`,
  );
});

await test('Unsupported effort is reported by the selected binary', () => {
  const ULTRA_REVIEW_BIN = path.join(SB, 'ultra-review-bin');
  stubCommand(
    ULTRA_REVIEW_BIN,
    'claude',
    `const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.0.0 (Claude Code)\\n'); process.exit(0); }
process.stdout.write('[]');
process.exit(0);`,
  );

  const ultraReviewTask = store.createTask(home, {
    id: 't20260828-170100',
    title: 'an ultracode review without a seam',
  });
  const ultraReviewEnv = { ...process.env, PATH: `${ULTRA_REVIEW_BIN}${path.delimiter}${PATH0}` };
  ownedServiceFixture(ultraReviewEnv);

  const ultraReview = reviewRun({ target: REPO, task: ultraReviewTask.id, effort: 'ultracode' }, SB, ultraReviewEnv);
  const ultraReviewText = `${ultraReview.stdout}${ultraReview.stderr}`;
  assert.equal(ultraReview.status, 1);
  assert.match(ultraReviewText, /2\.0\.0/);
  assert.match(ultraReviewText, /Claude Code >=2\.1\.295/);
  assert.doesNotMatch(ultraReviewText, /DEFAULT effort/);
});

await test('Re-review does not announce a new MCP set', async () => {
  const reuseTask = store.createTask(home, { id: 't20260828-130000', title: 'a re-review and the MCP set' });
  const REUSE_SESSION = 'Review: a re-review and the MCP set (0828-1300)';
  store.upsertParticipant(
    home,
    reuseTask.id,
    store.participantRecord('reviewer:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      name: REUSE_SESSION,
      session: 'cafe12',
    }),
  );
  claudeSays(JSON.stringify([{ id: 'cafe12', name: REUSE_SESSION, state: 'working', pid: 4242 }]));

  const reuseRun = await capture(() => review(WS, { target: REPO, task: reuseTask.id }));
  assert.match(reuseRun, /already on the bus/);
  assert.doesNotMatch(reuseRun, /MCP the reviewer/);
  claudeSays('[]');
});

await test('Large untracked sets retain their complete summary', async () => {
  const FLOOD = rulesRepository('flood-api', 'master');
  const FLOOD_DIR = path.join(FLOOD, 'd'.repeat(30));
  mkdirSync(FLOOD_DIR, { recursive: true });

  git(FLOOD, 'update-ref', 'refs/remotes/origin/master', git(FLOOD, 'rev-parse', 'HEAD'));
  const floodPrefix = 'f'.repeat(process.platform === 'win32' ? 50 : 210);
  const floodBytes = 1_274_000;
  const rowBytes = Buffer.byteLength(`${path.basename(FLOOD_DIR)}/${floodPrefix}000000.txt\n`);
  const FLOOD_N = Math.ceil(floodBytes / rowBytes);
  for (let i = 0; i < FLOOD_N; i += 1) {
    writeFileSync(path.join(FLOOD_DIR, `${floodPrefix}${String(i).padStart(6, '0')}.txt`), '');
  }

  const writtenTask = store.createTask(home, { id: 't20260829-113000', title: 'a review and a written diff' });
  let writtenPlan = null;
  await capture(async () => {
    writtenPlan = await review(WS, { tool: TOOL, target: REPO, task: writtenTask.id });
  });
  assert.ok(writtenPlan);
  assert.equal(writtenPlan.prompt.includes(writtenPlan.diffPath), true);
  assert.equal(existsSync(writtenPlan.diffPath), true);
  assert.equal(readFileSync(writtenPlan.diffPath, 'utf8'), writtenPlan.diff);
  assert.ok(writtenPlan);
  assert.equal(writtenPlan.reReview.includes(writtenPlan.diffPath), true);
  store.closeTask(home, writtenTask.id);

  const floodTask = store.createTask(home, {
    id: 't20260829-120000',
    title: 'a review of a clone with a long listing',
  });

  const flood = planReview(WS, { target: FLOOD, task: floodTask.id });
  const untrackedBytes = flood.untracked.reduce((size, file) => size + Buffer.byteLength(file) + 1, 0);
  assert.equal(flood.untracked.length, FLOOD_N);
  assert.ok(untrackedBytes >= floodBytes);
  store.closeTask(home, floodTask.id);
});

await test('A Git spawn failure yields no detected base instead of a stdout TypeError', async () => {
  const reviewProbeSource = readFileSync(path.join(here, '..', 'lib', 'review.js'), 'utf8')
    .replaceAll('gitIn(', 'reviewProbeGitIn(')
    .replace(
      'function detectBase(repoDir) {',
      `function reviewProbeGitIn(_dir, args) {
  if (args.includes('--abbrev-ref')) {
    const error = new Error('git unavailable');
    error.code = 'ENOENT';
    return { error, status: null, stdout: null, stderr: null };
  }
  return { error: null, status: 1, stdout: '', stderr: '' };
}
function detectBase(repoDir) {`,
    )
    .replace('function detectBase(repoDir) {', 'export function detectBase(repoDir) {')
    .replace(
      /from '(\.\.?\/[^']+)'/g,
      (_, spec) => `from ${JSON.stringify(pathToFileURL(path.resolve(here, '..', 'lib', spec)).href)}`,
    );
  const reviewProbePath = path.join(SB, 'review-spawn-error.mjs');
  writeFileSync(reviewProbePath, reviewProbeSource);

  const reviewProbe = await import(pathToFileURL(reviewProbePath).href);
  assert.equal(reviewProbe.detectBase('/unavailable'), null);
});

await test('Reviewer reads gate records without executing commands', async (t) => {
  const gateTask = store.createTask(home, { id: 'gates-t20260912-210000', title: 'gate records' });
  const gateDir = store.filesDir(home, gateTask.id);
  mkdirSync(gateDir, { recursive: true });
  writeFileSync(path.join(gateDir, 'gates-pb-prompts.json'), '{"schemaVersion":1,"records":[]}\n');
  writeFileSync(path.join(gateDir, 'gates-pb-guard.json'), '{"schemaVersion":1,"records":[]}\n');
  writeFileSync(path.join(gateDir, 'gates-pb-prompts-2.json'), '{"schemaVersion":1,"records":[]}\n');
  writeFileSync(path.join(gateDir, 'brief-pb-prompts.md'), 'not a gate record\n');
  writeFileSync(
    path.join(gateDir, 'handover-pb-prompts.json'),
    JSON.stringify({
      schemaVersion: 1,
      checks: { mutationProbe: [{ mutated: 'lib/handoff.ts:14' }, { mutated: 'lib/review.ts:21' }] },
    }),
  );
  claudeStub('process.exit(1);');

  const gatePlan = planReview(WS, { target: REPO, task: gateTask.id });
  await t.test('Only gate records appear in the gate list of both prompts', () => {
    const expected = ['gates-pb-prompts.json', 'gates-pb-guard.json', 'gates-pb-prompts-2.json'].map((file) =>
      path.join(gateDir, file),
    );
    assert.deepEqual([...gatePlan.gateRecords].sort(), expected.sort());
    for (const file of expected) {
      assert.ok(gatePlan.prompt.includes(file), file);
      assert.ok(gatePlan.reReview.includes(file), file);
    }
  });
  assert.match(gatePlan.prompt, /Use the one whose `tree` equals the worktree HEAD named above/);
  assert.match(gatePlan.prompt, /None matching that sha means no record covers this tree/);

  const record = path.join(gateDir, 'handover-pb-prompts.json');
  assert.deepEqual(gatePlan.handoverRecords, [record]);
  assert.ok(gatePlan.prompt.includes(record));
  assert.ok(gatePlan.reReview.includes(record));
  assert.match(gatePlan.prompt, /Handover records attached to this task/);
  assert.ok(
    HANDOVER_CHECKS.every((name) => gatePlan.prompt.includes(name)),
    'with a record attached the reviewer is told the five names it must find in it',
  );
  assert.match(gatePlan.prompt, /a check that says `notRun` was not performed/);
  for (const prompt of [gatePlan.prompt, gatePlan.reReview]) {
    assert.match(prompt, /checks\.mutationProbe\[0\]: "lib\/handoff\.ts:14"/);
    assert.match(prompt, /checks\.mutationProbe\[1\]: "lib\/review\.ts:21"/);
    assert.match(prompt, /read and report each entry by its index and `mutated` file:line/);
    assert.match(prompt, /Apply the checks below to each entry independently/);
  }
  assert.match(gatePlan.prompt, /`mutationProbe` with no `expected`/);
  assert.match(gatePlan.prompt, /cannot be told from a probe that reddened something else/);
  assert.match(gatePlan.prompt, /Name its absence too/);
  assert.match(gatePlan.prompt, /leaves no trace anywhere else/);
  await t.test('A probe of an earlier tree must identify both revisions and the file comparison', () => {
    assert.match(gatePlan.prompt, /A present `treeLag` is named together with both shas/);
    assert.match(gatePlan.prompt, /checks\.mutationProbe\.tree/);
    assert.match(gatePlan.prompt, /`checks\.mutationProbe\.treeLag`/);
    assert.match(gatePlan.prompt, /`checks\.mutationProbe\[i\]\.tree`/);
    assert.match(gatePlan.prompt, /`checks\.mutationProbe\[i\]\.treeLag`/);
    assert.match(gatePlan.prompt, /not a probe of HEAD/);
    assert.match(gatePlan.prompt, /do not take the record as covering the tree being accepted/);
    assert.match(
      gatePlan.prompt,
      /Hand the orchestrator the command `git log --oneline <probe\.tree>\.\.<tree> -- <mutated file> <files of the tests in reddened>`/,
    );
    assert.match(gatePlan.prompt, /whose empty output is what supports the reason/);
  });
  assert.match(gatePlan.prompt, /A performed `mutationProbe` carries `coverage`/);
  assert.match(gatePlan.prompt, /`establishes` and `doesNotEstablish`/);
  assert.match(gatePlan.prompt, /Name a performed probe that has neither/);
  assert.match(gatePlan.prompt, /do not read `reddened` as proof of what `doesNotEstablish` names/);
  assert.match(gatePlan.prompt, /`notRun` is not that boundary/);
  assert.match(gatePlan.prompt, /a mutation that reddens nothing is not saved by writing one/);
});

const wdn = await import(pathToFileURL(path.join(here, '..', 'lib', 'warden.js')).href);
const LIFT_SESSION = 'sess-pb233-orkestrator';
const LIFT_SOCK = path.join(SB, 'pb233-orch.sock');
const LIFT_A = 'pb233-a-t20260917-100000';
const LIFT_REPO = path.join(WS, 'repos', 'demo_team', 'lifted-api');
copyCleanRepo(LIFT_REPO);
writeFileSync(path.join(LIFT_REPO, 'a.txt'), 'v2\n');
await test('Review hands over its socket and receives a warden knock', async (t) => {
  claudeSays('[]');
  const liftPlan = await withContact(LIFT_SESSION, LIFT_SOCK, async () => {
    store.createTask(home, { id: LIFT_A, title: 'task A' });
    store.bindSession(home, LIFT_A);
    return quiet(() => review(WS, { tool: TOOL, target: LIFT_REPO, title: 'a review from a linked session' }));
  });
  const LIFT_B = liftPlan.taskId;
  const liftWake = store.readWake(home, LIFT_B, 'orchestrator');
  assert.equal(liftPlan.address, 'reviewer:lifted-api');
  assert.ok(liftPlan.createNew);
  assert.notEqual(LIFT_B, LIFT_A);
  assert.equal(store.taskOwner(home, LIFT_B), LIFT_SESSION);
  assert.equal(liftWake?.socket, LIFT_SOCK);
  assert.equal(liftWake.session, LIFT_SESSION);
  assert.equal(store.boundTaskId(home, LIFT_SESSION), LIFT_A);
  store.sendMessage(home, LIFT_B, { from: liftPlan.address, to: 'orchestrator', type: 'result', body: 'review ready' });
  const knock = t.mock.fn(async () => ({ ok: true }));
  await wdn.wardenRound(home, LIFT_B, { knock });
  assert.equal(knock.mock.callCount(), 1);
  assert.equal(knock.mock.calls[0].arguments[0].socket, LIFT_SOCK);
  assert.equal(store.readHealth(home, LIFT_B).orchestrator?.knocks, 1);
  assert.ok(
    store.tailWardenLog(home, LIFT_B, 20).some((l) => /notification orchestrator/.test(l)),
    'the FIRST result in the lifted task knocks on its orchestrator',
  );

  const liftStatus = await capture(() => status(WS, { task: LIFT_B, sessions: {} }));
  const liftOrchLine = liftStatus.split('\n').find((l) => /^\s*orchestrator · /.test(l)) ?? '';
  assert.ok(liftOrchLine);
  assert.doesNotMatch(liftOrchLine, /self-wake/);
  assert.match(liftOrchLine, /unread 1/);
});

await test('Late lift completion cannot overwrite a newer checkpoint', async () => {
  const lateTask = store.createTask(home, { id: 't20261024-193000', title: 'late reviewer publication' });
  const lateSeat = 'reviewer:lifted-api';
  let reassigned, lateCheckpoint;
  claudeSays('[]');
  await capture(() =>
    review(WS, {
      tool: TOOL,
      target: LIFT_REPO,
      task: lateTask.id,
      awaitOptions: {
        tries: 1,
        sessions: () => {
          const reviewer = store.participantOf(store.readTask(home, lateTask.id), lateSeat);
          const m = reviewer.metadata;
          const nextDiff = writeDiff(path.dirname(m.diffPath), 'lifted-api', 'new diff\n');
          reassigned = store.sendMessage(home, lateTask.id, {
            from: 'orchestrator',
            to: lateSeat,
            type: 'task',
            body: nextDiff,
          }).message.id;
          const next = {
            head: m.diffHead,
            base: m.diffBase,
            diffSha256: createHash('sha256').update('new diff\n').digest('hex'),
          };
          store.stampSnapshot(home, lateTask.id, lateSeat, {
            ...next,
            diffPath: nextDiff,
            at: new Date().toISOString(),
            clean: false,
            modifiedTracked: ['a.txt'],
          });
          lateCheckpoint = store.sendMessage(home, lateTask.id, {
            from: lateSeat,
            to: 'orchestrator',
            type: 'artifact',
            body: 'New finding',
            session: m.sessionId,
            artifact: { content: 'finding on the new assignment', subject: { ...next, assignmentAfterId: reassigned } },
          });
          return [{ name: m.name, id: 'sess-live', sessionId: m.sessionId, status: 'running' }];
        },
      },
    }),
  );
  const afterLateLift = store.participantOf(store.readTask(home, lateTask.id), lateSeat);
  assert.equal(afterLateLift.metadata.assignmentAfterId, reassigned);
  assert.ok(!afterLateLift.metadata.pending);
  assert.equal(
    store.retainedReviewerCheckpoints(home, lateTask.id, afterLateLift)[0]?.messageId,
    lateCheckpoint.message.id,
  );
});

process.env.PATH = PATH0;
