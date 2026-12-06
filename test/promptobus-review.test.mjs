// Regression test for a live reviewer on the Promptobus bus. Run: npm test
//
// Subject — the review plan: everything computed before the `claude --bg` exec — the
// address and task, the module's review-skill resolve, the prompt and its read-only
// invariants, the diff path and its tracked-tree state, the re-review branch to the same
// address. The exec itself is not under test: it raises a live session.
//
// **Names like `a2a-…` in fixtures are left in on purpose**: that's what the previous
// CLI called branches, worktree directories, and sessions, and they check that the hard
// rename didn't break what was already established.
import { mkdirSync, readdirSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { check } from './check.mjs';
import { commandReceipts, readStopConfirmation } from '../lib/codex-command-receipts.js';
import { codexStateHome, sessionKey } from '../lib/codex-session.js';
import { reviewerFiles } from '../lib/reviewer-files.js';
import { retainNativeStop } from '../lib/native-lifecycle.js';
import { ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
import { capture, expectThrow } from './console.mjs';
import { shellQuote } from '../lib/util.js';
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

function rulesBlock(text, role, expectedFiles) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((line) => line.trim() === `${role} rules:`);
  if (start < 0 || expectedFiles.length === 0) return null;
  const printed = lines.slice(start + 1, start + 1 + expectedFiles.length).map((line) => line.trim());
  if (printed.length !== expectedFiles.length || printed.some((line, index) => line !== expectedFiles[index]))
    return null;
  return [`${role} rules:`, ...printed].join('\n');
}

// realpath: the scheduler canonicalizes the root (macOS: /var → /private/var), and the
// test's expectations must be compared against canonical paths.
const SB = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-promptobus-review-')));
process.env.PROMPTOBUS_CODEX_HOME = path.join(SB, 'native-state');
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_PATH = path.join(here, '..', 'package.json');
const PACKAGE_VERSION = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).version;
const reviewUrl = new URL('../lib/review.js', import.meta.url).href;
const { planReview, review, requireStepResults, denyToolsRefusal, writeDiff } = await import(reviewUrl);
// The harness's vocabulary comes from the driver's home: effort levels, the variables
// stripped from the raised session, and the list of stripped tools — that one is its
// own, not the bus's.
const { EFFORT_LEVELS, REVIEWER_DENY, SESSION_ENV_DROP } = await import(
  path.join(here, '..', 'lib', 'driver-claude.js')
);
const store = await import(path.join(here, '..', 'lib', 'store.js'));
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
  check(
    'telemetry fixture: prior native generation has a bound terminal receipt',
    readStopConfirmation(file, record).ok,
  );
  store.withTaskLock(home, task, () => retainNativeStop(record, file));
}
const { status } = await import(path.join(here, '..', 'lib', 'status.js'));
const { hostOf } = await import(path.join(here, '..', 'lib', 'host.js'));
const { GUARD_HOOK_EVENT, managedGuardHookCommand } = await import(path.join(here, '..', 'dist', 'hooks.js'));
// The participant file path under `workers/` — in the journal, next to `workersDir`:
// spawn, review, and cleanup all compute it, and it's the only thing shared by these
// three.

// --- workspace: base, a module with a review skill, a skills plugin, a live git clone ---

const WS = path.join(SB, 'ws');
mkdirSync(WS, { recursive: true });
writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');
writeHostConfig(WS, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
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

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};
// The workspace root is a git repository itself, like in real life: without this, a
// group folder inside repos/ would not reproduce the toplevel walking up to the root.
//
// The standalone host's `cloneOf` descends from the workspace root — there is
// no dest-owned `repos/` layout. This file plants `WS/repos/<group>/<clone>` as
// fixture data so that walk finds a nested tree. Expected `nsPath` values therefore
// start with the planted `repos/` segment; that is not a dest default.
g(WS, 'init', '-b', 'main');
const REPO = path.join(WS, 'repos', 'demo_team', 'orders-api');
mkdirSync(REPO, { recursive: true });
g(REPO, 'init', '-b', 'main');
writeFileSync(path.join(REPO, 'AGENTS.md'), 'Repository rules.\n');
writeFileSync(path.join(REPO, 'a.txt'), 'v1\n');
g(REPO, 'add', '.');
g(REPO, 'commit', '-m', 'init', '-q');
// Origin refs, like a real clone: `git clone` sets both `origin/<default>` and
// `origin/HEAD` pointing at it. Default-branch detection reads `origin/HEAD` first and
// stops there; without the refs it walks a ladder of candidates — five `git` processes
// — while with the refs the plan pays for one more `merge-base`: two processes instead
// of five per plan, and there are more than forty plans against this clone in the file.
// After this, the `detectBase` ladder is exercised by `CLEAN` and `SUB` (both → null),
// `no-local-default` (→ origin/main) and `flood-api` (→ origin/master); the
// `baseRef === null` branch by `CLEAN` and `SUB`; the reachability of the
// `['master','main']` fallback in `localDefault` by `rebase-api` and `merged-api`, with
// the order within it covered by promptobus-review-ladder.test.mjs (here both have one
// local branch each); `dual-default` exercises the shared `defaultBranch`
// ladder ([standalone.ts](../src/standalone.ts)) (`origin/HEAD` → `origin/master`).
g(REPO, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
g(REPO, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
writeFileSync(path.join(REPO, 'a.txt'), 'v2\n');
writeFileSync(path.join(REPO, 'new.txt'), 'a new file\n');

// --- first call: spawn the reviewer ---------------------------------------------

const unnamed = expectThrow(() => planReview(WS, { target: REPO }));
check(
  'new task: without --title, a clear refusal naming the flag',
  unnamed.threw && /opens a new task/.test(unnamed.msg) && /--title/.test(unnamed.msg),
  unnamed.msg,
);
const blankTitle = expectThrow(() => planReview(WS, { target: REPO, title: '  ' }));
check(
  "new task: a blank --title doesn't count as a name either",
  blankTitle.threw && /--title/.test(blankTitle.msg),
  blankTitle.msg,
);

// The name gate doesn't take away the command's cheapest move: on a clean clone the
// "no changes — nothing to review" comes before the name requirement because no task is opened.
const CLEAN = path.join(WS, 'repos', 'demo_team', 'clean-api');
mkdirSync(CLEAN, { recursive: true });
g(CLEAN, 'init', '-b', 'main');
writeFileSync(path.join(CLEAN, 'a.txt'), 'v1\n');
g(CLEAN, 'add', '.');
g(CLEAN, 'commit', '-m', 'init', '-q');
// We catch the refusal ourselves: the gate, returning above the diff computation, throws
// from planReview, and without a catch the check wouldn't fail red — it would drop the
// whole file, and that diagnosis is more expensive.
let cleanOut = '';
let cleanThrew = null;
try {
  cleanOut = await capture(() => review(WS, { target: CLEAN }));
} catch (e) {
  cleanThrew = e.message;
}
check(
  'clean clone without --title: answers "no changes — nothing to review" instead of demanding a name',
  !cleanThrew && /nothing to review/.test(cleanOut) && /tree clean/.test(cleanOut) && !/--title/.test(cleanOut),
  cleanThrew ?? cleanOut.slice(-400),
);

// : a name that doesn't survive transliteration (CJK, emoji, punctuation only) used to
// give an "it has no name" refusal on a command where --title WAS named. The person
// called it again with the same name and got the same refusal. The name is named — the
// task is opened, the id stays a machine stamp (its legitimate form), and the name
// itself isn't lost.
// We catch the refusal ourselves, with the same trick as the clean clone above: the
// gate throws from planReview, and without a catch the check wouldn't fail red — it
// would drop the whole file.
let cjk = null;
let cjkErr = '';
try {
  cjk = planReview(WS, { target: REPO, title: '日本語の作業' });
} catch (e) {
  cjkErr = e.message;
}
check(
  ': a name without Latin letters no longer cancels the task — the "it has no name" refusal is gone',
  // There's no slug in the journal at all, not `null`: the journal carries no empty fields.
  !!cjk && cjk.createNew?.title === '日本語の作業' && cjk.createNew.adapter.slug === undefined,
  cjkErr || JSON.stringify(cjk?.createNew),
);
check(
  ': the id of such a task is a machine stamp, and that is said out loud, not silently',
  !!cjk &&
    /^t\d{8}-\d{6}$/.test(cjk.taskId) &&
    (cjk.warnings ?? []).some((w) => w.includes('日本語の作業') && /machine stamp/.test(w)),
  cjkErr || `${cjk?.taskId} · ${(cjk?.warnings ?? []).join(' | ')}`,
);
check(
  `: the name went entirely into the reviewer's session name`,
  !!cjk && cjk.name.includes('日本語の作業'),
  cjkErr || String(cjk?.name),
);

// --- : the path is required, there is no resolve by cwd ------------------------------
//
// The shape of the refusal is half the decision, so what's checked isn't just the fact
// of the refusal but its text: the repository is named, the ready-made command is
// printed exactly where the next gate would accept it, and it carries the same flags.
//
// A clone right under repos/ (without a group) is a legitimate fixture: the "expected
// repos/<group>/<repo>" gate rejects such a target, and there should be no ready-made
// command for it.
const LONELY = path.join(WS, 'repos', 'lonely-api');
mkdirSync(LONELY, { recursive: true });
g(LONELY, 'init', '-b', 'main');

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
  // The third shape of refusal — the current directory isn't in a git repository at
  // all (a sandbox outside the workspace). Run in this same process: with the path
  // gate removed, the call goes into `resolveRepoDir`, and that one, with , returns
  // the refusal as a field and doesn't carry the process away — a mutation fails the
  // check with an honest ✖, not the whole file past the verdict summary.
  process.chdir(SB);
  notARepo = expectThrow(() => planReview(WS, {}));
} finally {
  process.chdir(cwd0);
}

// The helper's refusal — as a value, not a process exit. Checked directly: a non-git
// target passes the path gate and goes into `resolveRepoDir`, and that one returns
// `refusal`. It used to call `fail()`, and a separate process for the neighboring check
// was built on that.
const NOT_A_REPO = path.join(SB, 'ne-repozitorij');
mkdirSync(NOT_A_REPO, { recursive: true });
const notGit = planReview(WS, { target: NOT_A_REPO });
check(
  ': a non-git target — the plan returns a refusal as a field instead of killing the process',
  notGit.refusal === `${NOT_A_REPO}: not a git repository`,
  JSON.stringify(notGit.refusal ?? null),
);
check(
  ': without a path the command refuses instead of taking the current directory',
  noTarget.threw &&
    /repository path is required/.test(noTarget.msg) &&
    /There is no resolve from the current directory/.test(noTarget.msg),
  noTarget.msg,
);
// It must specifically name the "repository": cwdRepo returns the git toplevel, and
// from repos/<group>/<repo>/src a person would read about a directory they aren't
// standing in.
check(
  ": the refusal names the current directory's repository and prints a ready-made command with it",
  noTarget.msg.includes('The repository of the current directory is repos/demo_team/orders-api') &&
    noTarget.msg.includes(`promptobus review "${REPO}"`),
  noTarget.msg,
);
check(
  ": the call's flags go into the hint — the repeat costs saying them once",
  noTargetFlags.threw &&
    noTargetFlags.msg.includes(`promptobus review "${REPO}" --task no-such --title "my work" --dry-run`),
  noTargetFlags.msg,
);
check(
  ": --dry-run doesn't cancel the path requirement — the gate comes before the plan",
  noTargetDry.threw && /repository path is required/.test(noTargetDry.msg),
  noTargetDry.msg,
);
check(
  ': cwd at the workspace root — a refusal with no ready-made command (toplevel workspace)',
  outsideRepos.threw && /outside the workspace/.test(outsideRepos.msg) && !outsideRepos.msg.includes('repeat with it'),
  outsideRepos.msg,
);
check(
  ': a clone sitting directly on the workspace disk — the refusal names the path and a ready-made command',
  shallowClone.threw &&
    /repository path is required/.test(shallowClone.msg) &&
    shallowClone.msg.includes('repeat with it'),
  shallowClone.msg,
);
check(
  ': a directory outside git — a refusal with no ready-made command',
  notARepo.threw && /not in a git repository/.test(notARepo.msg) && !notARepo.msg.includes('repeat with it'),
  notARepo.msg,
);
const plan = planReview(WS, { target: REPO, title: 'orchestrator work in orders-api' });
const splitRuntimeHost = hostOf(WS);
splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
const splitRuntimePlan = planReview(splitRuntimeHost, { target: REPO, title: 'orchestrator work in orders-api' });
check(
  'reviewer owned hooks use busArgv when the project guard has a distinct installed entry',
  splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`) &&
    !splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
  JSON.stringify(splitRuntimePlan.launch.settings.hooks),
);
check(
  `plan: the reviewer's address comes from the repository name`,
  plan.address === 'reviewer:orders-api',
  plan.address,
);
check(
  'prompt: the reviewer is told it may write only the orchestrator of its new task',
  plan.prompt.includes(
    `## Whom you may write\n\n- orchestrator (all seven types) in task ${plan.taskId}\n\nThe bus refuses`,
  ),
  plan.prompt.slice(plan.prompt.indexOf('## Whom you may write'), plan.prompt.indexOf('## Communication protocol')),
);
check(
  'plan: the task is opened with the name the person gave it',
  plan.createNew?.id === plan.taskId && plan.createNew.title === 'orchestrator work in orders-api',
  plan.createNew?.title,
);
// The name also produces the slug: the person copies the task id into wait and
// re-review commands, and it becomes readable together with the name.
check(
  'plan: the name went into the task slug, the id is readable',
  plan.createNew.adapter.slug === store.slugify(plan.createNew.title) &&
    plan.taskId.startsWith(`${plan.createNew.adapter.slug}-t`),
  `${plan.createNew.adapter.slug} · ${plan.taskId}`,
);
check(
  'plan: the diff is not empty and includes what is uncommitted',
  /a\.txt/.test(plan.diff) && plan.untracked.includes('new.txt'),
  plan.untracked.join(','),
);
check(
  'PB-157: purely uncommitted tracked work stays in the snapshot and is named as dirty',
  plan.snapshot.clean === false &&
    JSON.stringify(plan.snapshot.modifiedTracked) === JSON.stringify(['a.txt']) &&
    plan.diff ===
      spawnSync('git', ['-C', REPO, '-c', 'core.quotePath=false', 'diff', plan.baseRef], { encoding: 'utf8' }).stdout,
  JSON.stringify(plan.snapshot),
);
// The stat now comes out of the prefix of the same `--raw --stat --patch` read rather than
// from a call of its own, and the format is what silently drifts under that move: leading
// spaces, the summary line, the separator before the patch. Pinned byte-for-byte against
// the call it replaced.
check(
  'PB-157: the stat cut out of the single pass equals the stat of its own call',
  plan.stat ===
    spawnSync('git', ['-C', REPO, '-c', 'core.quotePath=false', 'diff', '--stat', plan.baseRef], {
      encoding: 'utf8',
    }).stdout.trim(),
  plan.stat,
);
// The title goes into the session name, and the tail carries a short stamp: the raw id
// there used to read as fifteen technical characters instead of a date and time.
check(
  `reviewer's session name: role as the first word, task name, short stamp in the tail`,
  /^Review: orchestrator work in orders-api \(\d{4}-\d{4}\)$/.test(plan.name) &&
    plan.argv[plan.argv.indexOf('--name') + 1] === plan.name,
  plan.name,
);
// The reviewer is raised without its own worktree — the subject of the review sits in
// someone else's tree, and it doesn't need a machine name at all: `--name` checks
// neither spaces nor length.
check(
  "reviewer: no worktree is opened, it doesn't need a machine name",
  !plan.argv.includes('--worktree') && plan.name.startsWith('Review: '),
  plan.argv.join(' '),
);
// The same lever as the worker's: the memory gate is unenforceable for a background
// session — there's no one there to confirm a candidate. The environment lives in the
// plan, otherwise `--dry-run` stays silent about it. The ancestor's leaking variables
// are stripped from both participants by one function: if the environment assembly for
// the worker and the reviewer diverged, two background sessions of the same run would
// come up with different environments.
check(
  `reviewer's environment: the ancestor's leaking variables are stripped`,
  SESSION_ENV_DROP.every((k) => !(k in plan.env)) &&
    Object.keys(process.env)
      .filter((k) => !SESSION_ENV_DROP.includes(k))
      .every((k) => k in plan.env),
  Object.keys(plan.env)
    .filter((k) => SESSION_ENV_DROP.includes(k))
    .join(','),
);
// : there's no bus identity in the reviewer's session environment — by the same
// function and for the same reason as the worker's. The harness hands the background
// session its environment from the run's first spawn, and the triple placed here would
// have gone to the neighbors. The Stop hook reads the identity, and it arrives as
// command arguments in the settings file (below).
check(
  `reviewer's environment: there's no bus identity in it`,
  ['PROMPTOBUS_ROLE', 'PROMPTOBUS_TASK', 'PROMPTOBUS_HOME'].every((k) => !(k in plan.env)),
  JSON.stringify({ role: plan.env.PROMPTOBUS_ROLE, task: plan.env.PROMPTOBUS_TASK, home: plan.env.PROMPTOBUS_HOME }),
);
check(
  "plan: the diff goes into the task's artifacts",
  plan.diffPath === path.join(WS, '.promptobus', 'tasks', plan.taskId, 'files', 'review-orders-api.diff'),
  plan.diffPath,
);
check(
  'plan: the standalone host does not resolve a module review skill',
  plan.skill == null,
  JSON.stringify(plan.skill),
);
check(
  'prompt: the repository is named, there is no foreign module layout',
  plan.prompt.includes(path.join(REPO, 'AGENTS.md')),
);
check(
  'prompt: a reviewer is told the machine lease is not its own and is not taught the command',
  plan.prompt.includes('machine lease is not yours to take') && !plan.prompt.includes(' lease --as '),
);
const unavailableTools = [
  ['search', 'facts'],
  ['save', 'fact'],
].map((parts) => parts.join('_'));
for (const [kind, prompt] of [
  ['review', plan.prompt],
  ['re-review', plan.reReview],
]) {
  const leaked = unavailableTools.filter((name) => prompt.includes(name));
  check(`prompt: standalone ${kind} does not name unavailable memory tools`, leaked.length === 0, leaked.join(', '));
}
// The reviewer gets the whole canon, and every name is pre-approved: there will be no
// permission request, there's no human behind the session, and the deny list does not
// cover writing MCP tools — it's about Edit/Write/NotebookEdit/Bash/WebFetch/WebSearch.
// The boundary here is held by the prompt, and it must be named in it, not implied
// (review note 2026-08-28).
check(
  'prompt: external-system MCP is read-only only — the boundary is held by the reviewer itself',
  plan.prompt.includes('read-only') &&
    /Do not create, change, delete or publish/.test(plan.prompt) &&
    plan.prompt.includes('pre-approved'),
);
// : the reviewer has nothing to wait with and doesn't need to — the warden wakes it.
// A gate paired with the worker's own prompt check elsewhere in this suite:
// the participant's prompt sits in its context always, so a surviving
// "wait" there outlives any rule removed elsewhere.
check(
  ": the reviewer's prompt does not instruct opening a wait — there's one alarm clock per task",
  /nothing to wait with/.test(plan.prompt) &&
    !/\bpromptobus wait\b/.test(plan.prompt) &&
    /listened to by the bus warden/.test(plan.prompt),
  plan.prompt,
);

// : the same norm as the worker's, adjusted for the reviewer's toolset — it has no
// background command at all, it declares a review that's dragging on.
check(
  ': the prompt requires announcing dragging-on work with a status carrying a time estimate',
  /Work stretches past a couple of minutes of silence/.test(plan.prompt) && /time estimate/.test(plan.prompt),
  plan.prompt,
);
check(
  'prompt: mechanical checks are declared unavailable; standalone procedure without a skill',
  plan.prompt.includes('were not run') && /No findings/.test(plan.prompt) && !plan.prompt.includes('report only'),
);
// PB-210: the built-in format used to list the labels and define none, and the reviewer
// filled the label by fix size — measured 154 `minor`, 123 of them `minor` by cost.
check(
  'PB-210: the built-in finding format defines the label as cost, not as the size of the fix',
  /The label is the finding's COST/.test(plan.prompt) &&
    /what breaks, or stays unverified, if nobody fixes it/.test(plan.prompt) &&
    /The size of the fix is not the label/.test(plan.prompt) &&
    /A two-line fix is `major` when the cost is high/.test(plan.prompt) &&
    /a large rewrite stays `minor` when the cost is low/.test(plan.prompt) &&
    /Do not write in prose that the cost is really higher than the label/.test(plan.prompt) &&
    /In doubt raise it/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => /COST/.test(l)) ?? plan.prompt,
);
// PB-210: the three boundaries are what the label is actually filled from, and each is
// bound to its own label here — deleting one or swapping two has to go red.
check(
  'PB-210: each of the three labels carries its own cost rule, and the rules are not interchangeable',
  /`critical`: it breaks in use, loses data, or grants a right nobody granted\./.test(plan.prompt) &&
    /`major`: a stated contract or rule is broken, or a case the change claims to cover stays unchecked\./.test(
      plan.prompt,
    ) &&
    /`minor`: the cost is local and nothing else depends on it\./.test(plan.prompt),
  plan.prompt.split('\n').find((l) => /`critical`:/.test(l)) ?? plan.prompt,
);
check(
  'prompt: rules — repository (standalone: without a workspace module)',
  plan.prompt.includes(path.join(REPO, 'AGENTS.md')) && !plan.prompt.includes(['.', 'agents/base/rules'].join('')),
);
// PB-201: the reviewer runs nothing, so a gate claim reaches it as a record it can read
// and compare. All four not-evidence cases are named, or the verdict has a silent branch.
check(
  'PB-201: the reviewer is told to read the gate record and compare its sha with the reviewed tree',
  plan.prompt.includes(GATE_RECORD_SCHEMA) &&
    /Compare a record's `tree` with the worktree HEAD/.test(plan.prompt) &&
    /Another sha, a dirty tree, a non-zero exit, or no record at all/.test(plan.prompt) &&
    /do not refuse over it/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => l.includes(GATE_RECORD_SCHEMA)) ?? plan.prompt,
);
check(
  'PB-232: the reviewer recomputes gates by command, and a verification run is named after the aggregate',
  plan.prompt.includes(GATE_LINE_COUNTS) && plan.prompt.includes(GATE_LINE_VERIFICATION),
  plan.prompt.split('\n').find((l) => /counts by command/.test(l)) ?? plan.prompt,
);
// The claim a matching sha supports is about the COMMIT. Uncommitted and untracked
// content of the subject is outside it, and HEAD does not move when either appears.
check(
  'PB-201: a matching sha is evidence about the commit, not about whatever else the subject holds',
  /evidence about the COMMIT at that sha, and about nothing else/.test(plan.prompt) &&
    /uncommitted changes and untracked files of the subject are outside it/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => /COMMIT at that sha/.test(l)) ?? plan.prompt,
);
// PB-213: the second record. The reviewer runs nothing, so it does not repeat the checks —
// it reads which of the five the author claims, and says which are absent or declared `notRun`.
check(
  'PB-213: the reviewer is told to read the handover record and name the checks that are not there',
  plan.prompt.includes(HANDOVER_RECORD_SCHEMA) &&
    /difference of verdict NAMES against the base commit/.test(plan.prompt) &&
    /mutation probe with the line it broke/.test(plan.prompt) &&
    /`git status --porcelain` at both ends of that probe/.test(plan.prompt) &&
    /every red called environmental with its run on the base commit/.test(plan.prompt) &&
    /every gate that was not run with its reason/.test(plan.prompt) &&
    /You produce no such record of your own/.test(plan.prompt) &&
    /you do not repeat these checks by hand/.test(plan.prompt) &&
    /neither reads as a pass/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => l.includes(HANDOVER_RECORD_SCHEMA)) ?? plan.prompt,
);
check(
  'PB-213: no handover record attached is said out loud, not left to be inferred',
  /No handover record is attached to this task/.test(plan.prompt) &&
    /that is not a refusal and not a green/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => /No handover record/.test(l)) ?? plan.prompt,
);
check(
  'PB-201: with no record attached the reviewer is told the claim has nothing behind it',
  plan.gateRecords.length === 0 &&
    /No gate record is attached to this task/.test(plan.prompt) &&
    /that is not a refusal and not a green/.test(plan.prompt),
  JSON.stringify(plan.gateRecords),
);
check(
  'PB-201: the limit of the record is stated where the claim is read, not only in the reference',
  /cannot do is prove the run happened/.test(plan.prompt) &&
    /only a re-run on that sha by someone allowed to run/.test(plan.prompt),
  plan.prompt.split('\n').find((l) => /prove the run happened/.test(l)) ?? plan.prompt,
);
// PB-204: the reviewer's own hand-off carries the same four lines and the same bound,
// and its Gate line is the permanent instance of "not run, because …".
const reviewHandoff = plan.prompt.slice(plan.prompt.indexOf('## Hand-off form'));
check(
  'PB-204: the reviewer preamble carries the same header and the same bound as the worker',
  plan.prompt.includes('## Hand-off form') &&
    ['Done', 'Gate', 'Open', 'Decide'].every(
      (word, i, all) => reviewHandoff.indexOf(`**${word}**`) > (i ? reviewHandoff.indexOf(`**${all[i - 1]}**`) : -1),
    ) &&
    reviewHandoff.includes(`at most ${RESULT_BODY_MAX} characters`) &&
    /not run, because a reviewer runs nothing/.test(reviewHandoff),
  reviewHandoff.slice(0, 800),
);
// The overflow path a worker has does not exist here: file writes are denied to this
// session, so a rule that sent findings into an attached file could never be obeyed.
check(
  'reviewer checkpoint: the preamble permits inline reports and still forbids filesystem artifacts',
  /produce no filesystem artifact of your own/.test(reviewHandoff) &&
    /artifact:\{content:/.test(reviewHandoff) &&
    /not a terminal result/.test(reviewHandoff) &&
    !/attached with artifactPath/.test(reviewHandoff) &&
    plan.settings.permissions.deny.includes('Write'),
  reviewHandoff.slice(0, 900),
);
check(
  "PB-204: the reviewer preamble may cite another participant's landed filename",
  /may \*\*cite\*\* a landed filename another participant sent/.test(reviewHandoff),
  reviewHandoff.slice(0, 900),
);
check(
  'read-only: deny overrides writing and executing',
  ['Edit', 'Write', 'NotebookEdit', 'Bash'].every((t) => plan.settings.permissions.deny.includes(t)) &&
    plan.settings.permissions.deny === REVIEWER_DENY,
);
const classifiedHost = {
  ...hostOf(WS),
  participantServers: () => ({
    servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } },
    external: [],
  }),
  participantDenyTools: (role) =>
    role === 'reviewer'
      ? { tools: [{ server: 'catalog', tool: 'create_entry' }], complete: true }
      : { tools: [], complete: true },
};
const classifiedPlan = planReview(classifiedHost, { target: REPO, title: 'classified MCP tools' });
check(
  'PB-87: Claude reviewer denies the host-classified MCP write tool',
  classifiedPlan.settings.permissions.deny.includes('mcp__catalog__create_entry'),
  JSON.stringify(classifiedPlan.settings.permissions.deny),
);
check(
  'PB-87: Claude reviewer keeps the bus tool out of host-derived denies',
  !classifiedPlan.settings.permissions.deny.includes('mcp__promptobus__promptobus_send'),
  JSON.stringify(classifiedPlan.settings.permissions.deny),
);
const emptyClassificationHost = {
  ...hostOf(WS),
  participantDenyTools: () => ({ tools: [], complete: true }),
};
const emptyClassificationPlan = planReview(emptyClassificationHost, {
  target: REPO,
  title: 'empty MCP classification',
});
check(
  'PB-87: an empty host classification preserves Claude built-in denies',
  JSON.stringify(emptyClassificationPlan.settings.permissions.deny) === JSON.stringify(REVIEWER_DENY),
  JSON.stringify(emptyClassificationPlan.settings.permissions.deny),
);
const hostWithoutClassification = { ...hostOf(WS) };
delete hostWithoutClassification.participantDenyTools;
const noClassificationPlan = planReview(hostWithoutClassification, {
  target: REPO,
  title: 'missing MCP classification',
});
check(
  'PB-87: a host without classification preserves Claude built-in denies',
  JSON.stringify(noClassificationPlan.settings.permissions.deny) === JSON.stringify(REVIEWER_DENY) &&
    noClassificationPlan.refusal == null,
  JSON.stringify({ deny: noClassificationPlan.settings.permissions.deny, refusal: noClassificationPlan.refusal }),
);
const noMemberCodexHost = { ...classifiedHost, commandName: 'missing-review-classification' };
delete noMemberCodexHost.participantDenyTools;
const noMemberCodexPlan = planReview(noMemberCodexHost, {
  target: REPO,
  title: 'missing Codex classification',
  harness: 'codex',
});
check(
  'PB-87.1: Codex refuses a host with declared servers and no classification member',
  typeof noMemberCodexPlan.refusal === 'string' &&
    noMemberCodexPlan.refusal.includes('missing-review-classification') &&
    noMemberCodexPlan.refusal.includes('catalog'),
  String(noMemberCodexPlan.refusal),
);
const noMemberCursorPlan = planReview(noMemberCodexHost, {
  target: REPO,
  title: 'missing Cursor classification',
  harness: 'cursor',
});
check(
  'PB-87: Cursor refuses a host with declared servers and no classification member',
  typeof noMemberCursorPlan.refusal === 'string' &&
    noMemberCursorPlan.refusal.includes('missing-review-classification') &&
    noMemberCursorPlan.refusal.includes('catalog'),
  String(noMemberCursorPlan.refusal),
);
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
check(
  'PB-87: Cursor refuses a malformed external write and still ignores the bus pair',
  typeof malformedCursorPlan.refusal === 'string' &&
    malformedCursorPlan.refusal.includes('malformed') &&
    malformedCursorPlan.refusal.includes('catalog'),
  String(malformedCursorPlan.refusal),
);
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
check(
  'PB-87.1: Codex refuses the legacy array classification shape',
  typeof legacyArrayCodexPlan.refusal === 'string' &&
    legacyArrayCodexPlan.refusal.includes('pre-{ tools, complete } shape'),
  String(legacyArrayCodexPlan.refusal),
);
const cursorClassifiedPlan = planReview(classifiedHost, {
  target: REPO,
  title: 'classified Cursor tools',
  harness: 'cursor',
});
const readSkill = path.join(WS, '.codex', 'skills', 'review-reader');
mkdirSync(readSkill, { recursive: true });
writeFileSync(path.join(readSkill, 'SKILL.md'), '# Review reader\n');
const skillHost = {
  ...classifiedHost,
  resolveRepoModule: () => ({ name: 'review-reader', meta: { review: { skill: 'review-reader' } } }),
  reviewSkillDir: () => readSkill,
};
const skillPrompts = Object.fromEntries(
  ['claude', 'cursor', 'codex'].map((harness) => [
    harness,
    planReview(skillHost, { target: REPO, title: `${harness} reader`, harness }).prompt,
  ]),
);
check(
  'reviewer prompt: Claude keeps its command-start denial',
  plan.prompt.includes('- File edits and command starts are disabled for you by the mechanism. Edit nothing') &&
    skillPrompts.claude.includes('Skip steps that need a write, a command start, or an unavailable MCP server') &&
    plan.prompt.includes('not run, because a reviewer runs nothing'),
  plan.prompt.split('\n').find((line) => line.includes('command starts')) ?? plan.prompt,
);
check(
  'reviewer prompt: Cursor keeps its command-start denial',
  cursorClassifiedPlan.prompt.includes(
    '- File edits and command starts are disabled for you by the mechanism. Edit nothing',
  ) &&
    skillPrompts.cursor.includes('Skip steps that need a write, a command start, or an unavailable MCP server') &&
    cursorClassifiedPlan.prompt.includes('not run, because a reviewer runs nothing'),
  cursorClassifiedPlan.prompt.split('\n').find((line) => line.includes('command starts')) ??
    cursorClassifiedPlan.prompt,
);
check(
  'PB-87: Cursor translates a host pair to Mcp(server:tool) and does not use the Claude spelling',
  cursorClassifiedPlan.settings.permissions.deny.includes('Mcp(catalog:create_entry)') &&
    cursorClassifiedPlan.settings.permissions.deny.includes('Write(**)') &&
    cursorClassifiedPlan.settings.permissions.deny.includes('Shell(**)') &&
    !JSON.stringify(cursorClassifiedPlan.settings).includes('mcp__catalog__create_entry') &&
    cursorClassifiedPlan.refusal == null,
  JSON.stringify(cursorClassifiedPlan.settings),
);
const codexClassifiedPlan = planReview(classifiedHost, {
  target: REPO,
  title: 'classified Codex tools',
  harness: 'codex',
});
check(
  'reviewer prompt: Codex reads through MCP without native execution or checks',
  codexClassifiedPlan.prompt.includes('Shell execution tools are disabled and the sandbox is read-only.') &&
    codexClassifiedPlan.prompt.includes('reviewer_files read_file, read_files, list_files and search_text MCP tools') &&
    codexClassifiedPlan.prompt.includes('Do not run builds, tests or analyzers') &&
    skillPrompts.codex.includes('Skip steps that need a write, a command that builds, tests or runs an analyzer') &&
    codexClassifiedPlan.prompt.includes('not run, because a reviewer runs no gates or mechanical checks') &&
    !codexClassifiedPlan.prompt.includes('File edits and command starts are disabled for you by the mechanism.'),
  codexClassifiedPlan.prompt.split('\n').find((line) => line.includes('read-only sandbox')) ??
    codexClassifiedPlan.prompt,
);
check(
  'PB-87.1: Codex applies its sandbox plan and mechanical MCP boundary',
  codexClassifiedPlan.settings.sandbox === 'read-only' &&
    codexClassifiedPlan.settings.approvalPolicy === 'on-request' &&
    !JSON.stringify(codexClassifiedPlan.settings).includes('mcp__catalog__create_entry') &&
    codexClassifiedPlan.mcpConfig.mcpServers.catalog.disabled_tools?.join(',') === 'create_entry' &&
    // Since PB-161 the sentence no longer carves out a personal set beside the
    // mechanism's entries: a Codex reviewer lifts in an isolated home and there is none.
    /no MCP server but the ones the mechanism gave it/.test(codexClassifiedPlan.prompt) &&
    /isolated Codex home/.test(codexClassifiedPlan.prompt) &&
    !/personal MCP set/.test(codexClassifiedPlan.prompt) &&
    // PB-87.3 turned the hedge into a measurement: the sentence now states the absence
    // from the thread inventory instead of saying enforcement was not observed.
    /absent from the thread's tool inventory, measured/.test(codexClassifiedPlan.prompt) &&
    !/was not observed/.test(codexClassifiedPlan.prompt) &&
    /[Ee]very external MCP write is forbidden by this prompt as well/.test(codexClassifiedPlan.prompt),
  `${JSON.stringify(codexClassifiedPlan.settings)}\n${codexClassifiedPlan.prompt}`,
);
const incompleteCodexHost = {
  ...hostOf(WS),
  commandName: 'incomplete-review-host',
  participantServers: () => ({
    servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } },
    external: [],
  }),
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
check(
  'PB-87.1: Codex refuses an incomplete external MCP classification before launch',
  typeof incompleteCodexPlan.refusal === 'string' &&
    incompleteCodexPlan.refusal.includes('incomplete-review-host') &&
    incompleteCodexPlan.refusal.includes('catalog'),
  String(incompleteCodexPlan.refusal),
);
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
check(
  'PB-87.1: a complete external MCP classification permits the Codex launch plan',
  completeCodexPlan.refusal == null &&
    completeCodexPlan.mcpConfig.mcpServers.catalog.disabled_tools?.join(',') === 'create_entry',
  JSON.stringify({ refusal: completeCodexPlan.refusal, mcp: completeCodexPlan.mcpConfig }),
);
// : read-only isn't a wish, it's a capability of the driver. A harness unable to strip
// tools would raise the reviewer with write access to the tree under review, so the
// refusal stands BEFORE the raise and before any write to disk. There's no live driver
// without `denyTools` in the map, and the branch is checked with a stand-in object —
// the same trick as `restampOutcome`.
const denyLess = denyToolsRefusal({ id: 'bezrukiy', capabilities: { denyTools: false } });
check(
  ': a harness without denyTools does not raise a review — the refusal names the harness and the reason',
  typeof denyLess === 'string' &&
    denyLess.includes('bezrukiy') &&
    /cannot strip/.test(denyLess) &&
    /would write/.test(denyLess),
  String(denyLess),
);
check(
  ': a driver with denyTools declared has no refusal',
  denyToolsRefusal(plan.driver) === null,
  String(denyToolsRefusal(plan.driver)),
);
// : the reviewer's file names under `workers/` are the same seam that cleanup
// (`promptobus done`) uses to remove them. If the plan and the cleanup diverged, the
// reviewer's config with substituted tokens would stay on disk forever, and silently:
// `done` would report success.
check(
  `: the reviewer's config path is derived from its address, not assembled separately`,
  plan.mcpConfigPath === store.participantMcpPath(store.promptobusHome(WS, hostOf(WS)), plan.taskId, plan.address) &&
    plan.settingsPath ===
      store.participantSettingsPath(store.promptobusHome(WS, hostOf(WS)), plan.taskId, plan.address) &&
    path.basename(plan.mcpConfigPath).startsWith('reviewer-'),
  `${path.basename(plan.mcpConfigPath)} · ${path.basename(plan.settingsPath)}`,
);
check(
  "settings: the repository's MCP servers are enabled without an interactive dialog",
  plan.settings.enableAllProjectMcpServers === true,
);
check(
  `settings: the compact transcript view, same as the worker's`,
  plan.settings.viewMode === 'focus',
  JSON.stringify(plan.settings),
);
check(
  'argv: settings and the bus are declared, the prompt comes last',
  plan.argv.includes('--settings') &&
    plan.argv[plan.argv.indexOf('--settings') + 1] === plan.settingsPath &&
    plan.argv[plan.argv.indexOf('--allowedTools') + 1] === 'mcp__promptobus' &&
    plan.argv[plan.argv.length - 1] === plan.prompt,
  plan.argv.slice(0, -1).join(' '),
);
// The reviewer's skill canon arrives as a plugin directory for one session, without an
// install: its own review procedure arrives as a module skill, and the rules require
// from it the same skills as from the worker. The former channel (enabledPlugins in the
// settings file) forced Claude Code to install the plugin at user scope — there is no
// project install for a background session's directory.
check(
  'argv: standalone — there is no plugin directory',
  plan.pluginDir == null && !plan.argv.includes('--plugin-dir'),
  String(plan.pluginDir),
);
check(
  `reviewer's settings: there are no plugin-install keys in the participant file`,
  plan.settings.enabledPlugins === undefined && plan.settings.extraKnownMarketplaces === undefined,
  JSON.stringify(plan.settings),
);
const standaloneDryRun = await capture(() =>
  review(WS, {
    target: REPO,
    title: 'standalone plugin warning',
    dryRun: true,
  }),
);
check(
  'PB-51: standalone review dry-run has no missing-plugin warning',
  !standaloneDryRun.includes('plugin directory is missing') &&
    /workspace skills: not attached — .*ships no workspace-skills plugin/.test(standaloneDryRun),
  standaloneDryRun,
);
check(
  `reviewer's settings: personal skill duplicates are suppressed by name`,
  plan.settings.skillOverrides?.['unneeded-skill'] === 'off',
  JSON.stringify(plan.settings),
);
// The reviewer's MCP set equals the worker's set (owner decision 2026-08-28).
// Read-only is held by a deny list on editing the working copy, not by a poor toolset.
const rsrv = plan.mcpConfig.mcpServers;
check(
  'mcp-config: the standalone reviewer receives only the bus server',
  Object.keys(rsrv).join(',') === 'promptobus',
  JSON.stringify(Object.keys(rsrv)),
);
const rallowed = plan.argv.slice(plan.argv.indexOf('--allowedTools') + 1, plan.argv.indexOf('--add-dir'));
check(
  'argv: every delivered server is pre-approved — the reviewer is raised without --permission-mode',
  Object.keys(rsrv).every((n) => rallowed.includes(`mcp__${n}`)) && rallowed.length === Object.keys(rsrv).length,
  rallowed.join(' '),
);
// The state of affairs on the module — a line next to the rules listing.
check(
  'module signal: standalone — the workspace module does not apply',
  plan.module.level === 'info' && /workspace module does not apply — standalone host/.test(plan.module.text),
  plan.module.text,
);
check('argv: the default model is opus', plan.argv[plan.argv.indexOf('--model') + 1] === 'opus');
// The base rules sit outside the copy under review, and reading outside Claude Code's
// working directory asks for permission: without --add-dir the reviewer would stall on
// the very first rules read, and no one would wait for a report. This doesn't open up
// writing — that's removed by the deny list.
const reviewAddDir = plan.argv.indexOf('--add-dir');
// : the diff sits in the task's artifacts — outside the reviewer's working directory
// and outside the rule directories. Per the access model recorded in this same file,
// reading from there requires permission that no one in a bg session can answer, and
// the prompt's very first instruction is exactly "read it in full".
check(
  ': the diff directory is opened with --add-dir alongside the rule directories',
  plan.argv.includes(path.dirname(plan.diffPath)) &&
    plan.argv.indexOf(path.dirname(plan.diffPath)) > plan.argv.indexOf('--add-dir'),
  plan.argv.slice(plan.argv.indexOf('--add-dir'), plan.argv.indexOf('--add-dir') + 6).join(' '),
);

check(
  'argv: rule directories are opened with --add-dir — the reviewer will not stall reading the rules',
  reviewAddDir > 0 && plan.ruleDirs.length > 0 && plan.ruleDirs.every((d, i) => plan.argv[reviewAddDir + 1 + i] === d),
  plan.ruleDirs.join(', '),
);
check(
  `mcp-config: the reviewer's identity is in env`,
  plan.mcpConfig.mcpServers['promptobus'].env.PROMPTOBUS_ROLE === plan.address &&
    plan.mcpConfig.mcpServers['promptobus'].env.PROMPTOBUS_TASK === plan.taskId,
);

// --- reviewer effort: mirrors the spawn contract ----------------

check(
  'command: without --effort the session is raised at the default effort — no flag in argv',
  plan.effort === null && !plan.argv.includes('--effort'),
);
// The reviewer's permission mode: without the flag — the binary's mode, the flag goes
// into argv for one raise.
check(
  ": without --permission-mode the reviewer goes on the binary's mode — no flag in argv",
  plan.permissionMode === null && !plan.argv.includes('--permission-mode'),
  plan.argv.join(' '),
);
let withMode;
await capture(async () => {
  withMode = await review(WS, {
    target: REPO,
    title: 'orchestrator work in orders-api',
    dryRun: true,
    permissionMode: 'acceptEdits',
  });
});
check(
  ": the reviewer's --permission-mode goes into the session's argv",
  withMode.permissionMode === 'acceptEdits' &&
    withMode.argv[withMode.argv.indexOf('--permission-mode') + 1] === 'acceptEdits',
  withMode.argv.slice(-6).join(' '),
);

// The plan for `--effort high` is computed once for three checks: `review()` returns
// the same plan as `planReview()` (`dryRun` is the input for the "repository path is
// required" refusal, it doesn't affect the computed plan), and computing it again would
// cost a dozen `git` processes . The same trick below pairs up "plan + its own
// --dry-run".
let withEffort;
const dryEffort = await capture(async () => {
  withEffort = await review(WS, {
    target: REPO,
    title: 'orchestrator work in orders-api',
    dryRun: true,
    effort: 'high',
  });
});
check(
  `command: the reviewer's --effort is passed to the session right after --model <value>`,
  withEffort.effort === 'high' &&
    withEffort.argv[withEffort.argv.indexOf('--effort') + 1] === 'high' &&
    withEffort.argv.indexOf('--effort') === withEffort.argv.indexOf('--model') + 2 &&
    withEffort.argv.at(-1) === withEffort.prompt,
  withEffort.argv.slice(-6).join(' '),
);

for (const level of EFFORT_LEVELS) {
  const p =
    level === 'high'
      ? withEffort
      : planReview(WS, { target: REPO, title: 'orchestrator work in orders-api', effort: level });
  check(`--effort: value "${level}" accepted`, p.effort === level);
}

const badEffort = expectThrow(() =>
  planReview(WS, { target: REPO, title: 'orchestrator work in orders-api', effort: 'super-high' }),
);
check(
  '--effort: unknown value → a clear refusal, not a silent default',
  badEffort.threw &&
    /--effort: unknown value/.test(badEffort.msg) &&
    badEffort.msg.includes('super-high') &&
    EFFORT_LEVELS.every((l) => badEffort.msg.includes(l)),
  badEffort.msg,
);

check(
  'dry-run: the given effort is printed as requested',
  /requested effort: high/.test(dryEffort) && !/effort: high \(not applied/.test(dryEffort),
  dryEffort,
);
check(
  `dry-run without a live reviewer: the model is also printed as being applied`,
  /model: opus/.test(dryEffort) && !/model: opus \(/.test(dryEffort),
  dryEffort,
);

// --- re-review: the same address, but only into a live session ----------------
//
// The scheduler checks the reviewer's liveness via `claude agents --json` — the binary
// is replaced with a PATH fake: the test doesn't need a live claude, but it does need to
// set the session's state.
const { readBgSessions, resetBgSessionsCache } = await import('../lib/liftoff.js');
const BIN = path.join(SB, 'bin');
mkdirSync(BIN, { recursive: true });
const PATH0 = process.env.PATH;
// Spawn goes through the same fake and it records its own argv: the last argument
// there is the prompt, and only from it can you see WHAT went to the raised reviewer —
// the plan's static fields say nothing about the chosen branch.
//
// The fake's script is in JS, via the sandbox's shared helper (sandbox.mjs): a
// `#!/bin/sh` without an extension isn't found at all on Windows, and the test would
// fail red there even with correct code . `claudeSays` takes what the fake PRINTS; a
// refusal is a separate call.
const BG_ARGV = path.join(SB, 'bg-argv.txt');
// Raising the reviewer is checked against the `claude agents` list: "backgrounded"
// without the session in the list no longer counts as success. So the fake answers
// `agents` differently before and after `--bg` — exactly like a live claude, where the
// session appears in the list only once launched. The fake takes the raised session's
// name from `--name`, i.e. from the same place claude takes it; the scenario
// (`claudeSays`, `claudeFails`) resets the previous raise — otherwise it would carry
// over into the next branch of the test.
const BG_RAISED = path.join(SB, 'bg-raised.txt');
const BG_NATIVE_ID = path.join(SB, 'bg-native-id.txt');
const claudeStub = (body, succeeds = true) => {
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
  );
  rmSync(BG_RAISED, { force: true });
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
  resetBgSessionsCache();
};
const claudeSays = (out) => {
  claudeStub(`process.stdout.write(${JSON.stringify(out)});`);
  // Explicit fixture observation before the preview. The planner uses the cached list.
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
  store.participantRecord('reviewer:orders-api', { repo: 'demo_team/orders-api', name: SESSION }),
);
writeFileSync(path.join(store.filesDir(home, task.id), 'review-orders-api.diff'), 'an old diff\n');

claudeSays(JSON.stringify([{ name: SESSION, status: 'running' }]));

// Resolving the binary isn't the subject of the branches below: "exactly which claude
// raised the reviewer" is checked by its own `tool`, while PATH search and version
// parsing are tools.test.mjs's. Every resolve runs `claude --version`, i.e. one more
// node start with the stand-in binary at a cost of about 71 ms; for the dozen runs that
// reach it, that's 0.85s of CPU. There are more runs in the file, but a re-review
// doesn't resolve the binary at all — the gate sits under `if (!plan.reuse)`, and the
// reuse branch returns before the second call. We ask once and hand out the answer
// through the `tool` seam declared for this by review() itself.
//
// `deadOut` below stays seamless — a run whose result feeds the "dead session: the new
// reviewer got the full prompt" checks and the ones after it. Return the wrong resolve
// (mutation probe 2026-08-31: a path to a nonexistent binary instead of the found one)
// and the file fails right at this call — "the binary vanished between the check and
// the launch". Three more runs go as separate processes (`liftoffRun` and the run with
// `FAIL_TITLE`), and the seam isn't passed there at all: each resolves the binary itself.
const TOOL = { ok: true, bin: path.join(BIN, 'claude') };

// Whether the live session gets a re-review specifically is decided by review() from
// plan.reuse — the plan's field says nothing about it: `prompt` and `reReview` are both
// always present in the plan. The plan is taken from this same call: there's no point
// computing it a second time.
let again;
const dryReuse = await capture(async () => {
  again = await review(WS, { target: REPO, task: task.id, dryRun: true });
});
check(
  `re-review: session is alive — the participant is found, there will be no second spawn`,
  !!again.participant && again.sessionState === 'alive' && again.reuse === true,
  again.sessionState,
);
check(
  're-review: a live session gets a re-review — about the new diff, without re-onboarding',
  dryReuse.includes(again.reReview) &&
    !dryReuse.includes('## Communication protocol') &&
    again.reReview.includes('Re-review') &&
    again.reReview.includes(again.diffPath),
  dryReuse,
);
check(
  "re-review: the old diff isn't overwritten — the name gets a number",
  again.diffPath.endsWith('review-orders-api-2.diff'),
  again.diffPath,
);

// : the record itself claims the name, not a check before it. Previously a free name
// was searched for by an `existsSync` loop, and the caller wrote it — between the check
// and the write, a second review of the same slug could sneak in and overwrite the diff
// the live reviewer might be reading right at that moment. The race can't be reproduced
// from inside one command (nothing foreign happens between the plan and its write), so
// the write itself is checked.
const RACE = path.join(SB, 'race-artifacts');
const firstDiff = writeDiff(RACE, 'gonka', 'the first diff\n');
const secondDiff = writeDiff(RACE, 'gonka', 'the second diff\n');
check(
  ': the second diff of the same slug claimed its own name instead of overwriting the other one',
  firstDiff.endsWith('review-gonka.diff') &&
    secondDiff.endsWith('review-gonka-2.diff') &&
    readFileSync(firstDiff, 'utf8') === 'the first diff\n' &&
    readFileSync(secondDiff, 'utf8') === 'the second diff\n',
  `${path.basename(firstDiff)} · ${path.basename(secondDiff)} · ${JSON.stringify(readFileSync(firstDiff, 'utf8'))}`,
);
check(
  ': the third one takes the next number instead of landing on the second',
  writeDiff(RACE, 'gonka', 'the third diff\n').endsWith('review-gonka-3.diff') &&
    readFileSync(secondDiff, 'utf8') === 'the second diff\n',
);

let againEffort;
const dryReuseEffort = await capture(async () => {
  againEffort = await review(WS, { target: REPO, task: task.id, dryRun: true, effort: 'max' });
});
check(
  're-review: --effort does not recreate the live session — the diff still goes to it',
  againEffort.reuse === true && againEffort.sessionState === 'alive' && againEffort.effort === 'max',
  `reuse=${againEffort.reuse} state=${againEffort.sessionState}`,
);
check(
  'dry-run re-review alive: effort is marked not applied — the session is already alive',
  /effort: max \(not applied — the session is already alive\)/.test(dryReuseEffort),
  dryReuseEffort,
);
// A re-review does not change the model of a live session, exactly like effort: argv
// is not executed, only the diff goes.
const dryReuseModel = await capture(() => review(WS, { target: REPO, task: task.id, dryRun: true, model: 'sonnet' }));
check(
  'dry-run re-review alive: --model is marked not applied, not passed off as applied',
  /model: sonnet \(not applied — the session is already alive\)/.test(dryReuseModel),
  dryReuseModel,
);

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
check(
  'OpenCode re-review refuses a changed model if only an older generation was stopped',
  expectThrow(() => planReview(WS, { ...variantReview, model: 'fixture-provider/new', effort: 'xhigh' })).threw,
);
opencodeReview({ launchId: 'current-launch', sessionId: 'old-session' });
const changedVariant = planReview(WS, { ...variantReview, model: 'fixture-provider/new', effort: 'xhigh' });
const retainedVariant = planReview(WS, variantReview);
check(
  'OpenCode re-review can select a new model after confirmed Stop of its exact generation',
  changedVariant.sessionState === 'dead' && !changedVariant.reuse && changedVariant.model === 'fixture-provider/new',
);
check(
  'OpenCode re-lift without new flags preserves the confirmed review model and effort',
  retainedVariant.sessionState === 'dead' &&
    !retainedVariant.reuse &&
    retainedVariant.model === 'fixture-provider/old' &&
    retainedVariant.effort === 'xhigh',
);

const liveForeign = expectThrow(() => planReview(WS, { target: REPO, task: task.id, harness: 'codex' }));
check(
  'live reviewer: --harness of another tool is refused and names stop',
  liveForeign.threw &&
    /was started by harness claude/.test(liveForeign.msg) &&
    liveForeign.msg.includes('the session is alive') &&
    liveForeign.msg.includes(`stop reviewer:orders-api --task ${task.id}`) &&
    /--harness codex/.test(liveForeign.msg) &&
    !/open it its own task/.test(liveForeign.msg) &&
    !/--title/.test(liveForeign.msg),
  liveForeign.msg,
);

// A pending reviewer with unconfirmed liveness must not receive a re-review assignment.
const pendingTask = store.createTask(home, { id: 't20260827-230000', title: 'a review with a failed launch' });
store.upsertParticipant(
  home,
  pendingTask.id,
  store.participantRecord('reviewer:orders-api', {
    repo: 'demo_team/orders-api',
    name: 'a2a-t20260827-230000-reviewer-orders-api',
    pending: true,
  }),
);
claudeStub('process.exit(1);');
const pendingUnknown = planReview(WS, { target: REPO, task: pendingTask.id });
check(
  'record before launch: liveness not confirmed — no re-review is sent, a reviewer is raised',
  pendingUnknown.sessionState === 'unknown' && pendingUnknown.unlaunched === true && pendingUnknown.reuse === false,
  `state=${pendingUnknown.sessionState} unlaunched=${pendingUnknown.unlaunched} reuse=${pendingUnknown.reuse}`,
);

// The flip side of the same fix: a marked record whose session WAS FOUND alive is an
// ordinary reviewer. Otherwise re-review would stop working every time the second
// upsert didn't get around to clearing the mark.
claudeSays(JSON.stringify([{ name: 'a2a-t20260827-230000-reviewer-orders-api', status: 'running' }]));
const pendingAlive = planReview(WS, { target: REPO, task: pendingTask.id });
check(
  'record before launch: the session was found alive — this is an ordinary re-review, not a second reviewer',
  pendingAlive.sessionState === 'alive' && pendingAlive.unlaunched === false && pendingAlive.reuse === true,
  `state=${pendingAlive.sessionState} reuse=${pendingAlive.reuse}`,
);

// The printout must say the same thing the real run will do: on a record before launch
// it will raise a new reviewer, while the old text promised "already on the bus — a new
// diff will go".
claudeStub('process.exit(1);');
const dryPending = await capture(() => review(WS, { target: REPO, task: pendingTask.id, dryRun: true }));
check(
  'dry-run on a record before launch: says the reviewer was not raised, not "already on the bus"',
  /record was made before start, the reviewer was not started/.test(dryPending) &&
    !/already on the bus/.test(dryPending),
  dryPending.slice(-600),
);

// The flip side of the mark, and it rests on something non-obvious: applyParticipant
// replaces the record wholesale, so a second upsert without pending erases it too. If
// someone changed it to a merge, the mark would stick, and every re-review would
// silently raise a second reviewer onto the live session: a bug mirroring the one just
// closed (second review-round note).
claudeSays('[]');
let relaunchedPlan;
await capture(async () => {
  relaunchedPlan = await review(WS, { tool: TOOL, target: REPO, task: pendingTask.id });
});
const relaunched = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api')?.metadata;
check(
  `: a successful launch clears pending — the record becomes an ordinary reviewer`,
  !!relaunched && !('pending' in relaunched) && typeof relaunched.assignmentAfterId === 'string',
  JSON.stringify(relaunched),
);

// : the reviewer needs the loop-warden hook for the same reason as the worker — it's
// the same kind of participant with a mailbox, and the workspace hook doesn't reach a
// session in someone else's directory. The FILE on disk is checked, and it's taken
// after the REAL launch: `review` writes it, not the plan, and a plan check would pass
// on an empty file. The command comes from the same function that places the hook in
// the layout: a second copy of it would have diverged silently (review note).
const reviewerSettings = JSON.parse(
  readFileSync(store.participantSettingsPath(home, pendingTask.id, 'reviewer:orders-api'), 'utf8'),
);
const reviewerGuard = reviewerSettings.hooks?.[GUARD_HOOK_EVENT]?.[0]?.hooks?.[0];
const reviewerIdentity = { address: 'reviewer:orders-api', taskId: pendingTask.id, home };
check(
  `: the reviewer's settings carry the loop-warden Stop hook — the current runtime command`,
  reviewerGuard?.type === 'command' && reviewerGuard?.command === managedGuardHookCommand(hostOf(WS), reviewerIdentity),
  JSON.stringify(reviewerSettings.hooks ?? null),
);
check(
  `the reviewer's SessionStart carries its scoped guard and exact owned service credential`,
  reviewerSettings.hooks?.SessionStart?.length === 1 &&
    reviewerSettings.hooks.SessionStart[0].hooks?.length === 1 &&
    reviewerSettings.hooks.SessionStart[0].hooks[0].type === 'command' &&
    reviewerSettings.hooks.SessionStart[0].hooks[0].command ===
      managedGuardHookCommand(hostOf(WS), reviewerIdentity) +
        ' ' +
        [
          '--client-file',
          relaunchedPlan.env.PROMPTOBUS_CLIENT_FILE,
          '--service-home',
          relaunchedPlan.env.PROMPTOBUS_SERVICE_HOME,
        ]
          .map(shellQuote)
          .join(' '),
  JSON.stringify(reviewerSettings.hooks ?? null),
);
// : the address in the hook command is the reviewer's, not the worker's. This is
// exactly what used to drift while the identity came from the environment: two
// sessions of one task resolved to the same address, and the second overwrote the
// first's contact point.
check(
  `: the reviewer's hook command carries ITS OWN address, task, and home`,
  reviewerGuard?.command?.includes(` --role reviewer:orders-api --task ${pendingTask.id} --home ${home}`) === true,
  String(reviewerGuard?.command),
);

// --task and --title together: the help declares them mutually exclusive, and a name
// silently vanishing used to give the person someone else's title in the session name
// (review note).
let bothFlags;
const dryBoth = await capture(async () => {
  bothFlags = await review(WS, { target: REPO, task: task.id, title: 'my name', dryRun: true });
});
check(
  '--task with --title: the name is not applied, and the plan says so',
  bothFlags.titleIgnored === true && bothFlags.createNew === null,
  String(bothFlags.titleIgnored),
);
check(
  '--task with --title: dry-run names the task journal as the source of the name',
  /--title is not applied — the name is taken from the journal/.test(dryBoth),
  dryBoth.slice(-500),
);

// The reviewer's session is closed (`claude stop`): a re-review would go to its inbox
// forever, and the caller would wait for a report that will never come.
claudeSays('[]');
const dead = planReview(WS, { target: REPO, task: task.id });
check(
  `dead session: re-review does not go into the inbox — the plan raises a new reviewer`,
  dead.sessionState === 'dead' && dead.reuse === false,
  dead.sessionState,
);
rmSync(BG_ARGV, { force: true });
const deadOut = await capture(() => review(WS, { target: REPO, task: task.id }));
check(
  `dead session: the new reviewer got the full prompt, not "check your prior findings"`,
  bgArgv().includes('## Communication protocol') && !bgArgv().includes('Re-review'),
  bgArgv().slice(0, 200) || 'claude --bg was not called at all',
);
check(
  "dead session: the warning names the session's death and the loss of prior findings",
  /is dead/.test(deadOut) && /prior findings/.test(deadOut) && /started/.test(deadOut),
  deadOut,
);
// The hint after spawn used to give the session name from `claude --bg`'s output, but
// `--task` does not accept it: we print ready-made commands with the real task id.
check(
  'spawn: hints print commands with the task id, not the session name',
  deadOut.includes(`task ${task.id}`) &&
    deadOut.includes(`promptobus review "${realpathSync(REPO)}" --task ${task.id}`) &&
    !/--task a2a-/.test(deadOut),
  deadOut,
);
// : there's nothing to wait for a report with, and no need — the bus warden will wake you.
check(
  ': the hint leads to the warden and the mailbox, not to waiting',
  /the bus warden will wake you/.test(deadOut) && !/promptobus wait/.test(deadOut),
  deadOut,
);
check(
  "dead session: nothing landed in the dead address's inbox",
  store.countInbox(home, task.id, 'reviewer:orders-api') === 0,
  String(store.countInbox(home, task.id, 'reviewer:orders-api')),
);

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
check(
  'dead session without a result: the full prompt is unchanged by other message types',
  promptSnapshot(withoutResult) === promptSnapshot(statusOnly) &&
    !statusOnly.prompt.includes('## Prior reviewer findings'),
  statusOnly.prompt,
);

const checkpointParticipant = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
check(
  'initial lift publishes the exact landed snapshot for checkpoint lookup',
  checkpointParticipant.metadata.diffPath === relaunchedPlan.diffPath,
);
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
const checkpointPlan = planReview(WS, { target: REPO, task: pendingTask.id });
for (const harness of ['claude', 'cursor']) {
  const recovery =
    harness === 'claude' ? checkpointPlan : planReview(WS, { target: REPO, task: pendingTask.id, harness });
  check(
    `${harness} replacement without selected context: aggregate report size stays out of argv`,
    !recovery.selectedContext &&
      recovery.checkpointRefs.length === 2 &&
      recovery.priorFindings === null &&
      Buffer.byteLength(checkpointReports[0]) === 1000000 &&
      recovery.argv.includes(recovery.prompt) &&
      Buffer.byteLength(recovery.argv.join(' ')) < 100000 &&
      recovery.prompt.includes(`${recovery.diffPath}.checkpoints`) &&
      recovery.addDirs.includes(path.dirname(recovery.diffPath)) &&
      !recovery.addDirs.includes(`${recovery.diffPath}.checkpoints`),
  );
}
const beforeCorruption = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
store.upsertParticipant(home, pendingTask.id, {
  ...beforeCorruption,
  metadata: { ...beforeCorruption.metadata, findingCheckpoints: beforeCorruption.metadata.findingCheckpoints.slice(1) },
});
const missingCheckpoint = expectThrow(() => planReview(WS, { target: REPO, task: pendingTask.id }));
check(
  'preterminal checkpoints: an omitted committed checkpoint refuses replacement before model launch',
  missingCheckpoint.threw && /checkpoint/.test(missingCheckpoint.msg),
  missingCheckpoint.msg,
);
store.upsertParticipant(home, pendingTask.id, beforeCorruption);

const earlierFindings = 'Earlier finding: obsolete detail';
// english-authoring: input — preserve the complete Unicode findings body during replacement.
const priorFindings =
  '\nmajor — Проверить закрытие α\n  keep  two spaces\n\n```text\nsecond finding → β\n```\n' +
  checkpointReports[0] +
  '\r\n\u0000end of terminal result\n';
// english-authoring: end
let findingsClock = Date.now();
const { boundSessionOf, openEngine } = await import('../dist/index.js');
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
check(
  'dead session: the later findings commit sorts after the earlier one through clock rollback',
  findingsMessages[1].id > findingsMessages[0].id && findingsMessages[1].ts < findingsMessages[0].ts,
  JSON.stringify(findingsMessages.map(({ id, ts }) => ({ id, ts }))),
);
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
const withResult = planReview(WS, { target: REPO, task: pendingTask.id });
const findingsSection = '## Prior reviewer findings';
for (const harness of ['claude', 'cursor']) {
  const recovery = harness === 'claude' ? withResult : planReview(WS, { target: REPO, task: pendingTask.id, harness });
  check(
    `${harness}: a large terminal result beside large checkpoints stays outside every process argument`,
    !recovery.selectedContext &&
      recovery.priorFindings === priorFindings &&
      recovery.checkpointRefs.length === 2 &&
      recovery.prompt.includes(`${recovery.diffPath}.result-1.jsonl`) &&
      recovery.prompt.includes(`${recovery.diffPath}.checkpoints`) &&
      recovery.argv.includes(recovery.prompt) &&
      Buffer.byteLength(recovery.argv.join(' ')) < 100000 &&
      !recovery.prompt.includes(priorFindings.slice(0, 64)) &&
      !recovery.prompt.includes('end of terminal result'),
  );
}
let replacement;
await capture(async () => {
  replacement = await review(WS, { tool: TOOL, target: REPO, task: pendingTask.id });
});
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
  const { header: ref, text } = readPage(path.join(`${replacement.diffPath}.checkpoints`, `${index + 1}.jsonl`));
  check(
    `replacement first turn can read complete checkpoint ${index + 1} through its existing root`,
    bgArgv().includes(`${replacement.diffPath}.checkpoints`) &&
      ref.messageId === checkpoints[index].message.id &&
      ref.artifactId === checkpoints[index].artifact.id &&
      text === expected,
  );
}
let terminal = '',
  page = 1;
while (page !== null) {
  const { header, text } = readPage(`${replacement.diffPath}.result-${page}.jsonl`);
  if (header.type !== 'result' || (header.nextPage !== null && header.nextPage !== page + 1))
    throw Error('invalid terminal result page');
  terminal += text;
  page = header.nextPage;
}
check(
  'replacement restores only the latest terminal result byte for byte, separately from both checkpoints',
  terminal === priorFindings &&
    bgArgv().includes(`${replacement.diffPath}.result-1.jsonl`) &&
    !bgArgv().includes('end of terminal result'),
);
const successor = store.participantOf(store.readTask(home, pendingTask.id), 'reviewer:orders-api');
const inherited = store.retainedReviewerCheckpoints(home, pendingTask.id, successor);
check(
  'replacement retains each original message and report for subsequent recovery',
  inherited.length === checkpoints.length &&
    inherited.every((ref, i) => ref.messageId === checkpoints[i].message.id && ref.report === checkpointReports[i]),
  inherited.map((ref) => ref.messageId).join(', '),
);
check(
  'dead session: the launched replacement receives prior findings before its first turn',
  replacement.prompt.includes(findingsSection) && bgArgv().includes(findingsSection),
  bgArgv(),
);
check(
  'dead session: prior findings need no asynchronous mailbox delivery after launch',
  store.countInbox(home, pendingTask.id, 'reviewer:orders-api') === 0,
  String(store.countInbox(home, pendingTask.id, 'reviewer:orders-api')),
);
const liveWithResult = planReview(WS, { target: REPO, task: pendingTask.id });
check(
  'live reviewer: prior findings stay in its session rather than being added to a new prompt',
  liveWithResult.reuse && !liveWithResult.prompt.includes(findingsSection),
  liveWithResult.prompt,
);
check(
  'replacement reviewer guidance carries the prior-result closure contract',
  ['../docs/reference/03-cli.md', '../skills/solo-review/SKILL.md', '../README.md', '../CHANGELOG.md']
    .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'))
    .every(
      (text) =>
        text.includes('terminal result') &&
        text.includes('beside the new diff') &&
        !text.includes('Nothing then confirms'),
    ),
);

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
  planReview(WS, {
    target: REPO,
    task: unknownTask.id,
    harness: 'codex',
  }),
);
check(
  'unknown reviewer liveness: --harness is refused and says it saw unknown',
  unknownForeign.threw &&
    /liveness of the session is unknown/.test(unknownForeign.msg) &&
    /This call saw unknown/.test(unknownForeign.msg) &&
    /claude agents --json is unreadable/.test(unknownForeign.msg) &&
    /Check claude agents/.test(unknownForeign.msg) &&
    !/promptobus stop/.test(unknownForeign.msg) &&
    !/open it its own task/.test(unknownForeign.msg) &&
    !/--title/.test(unknownForeign.msg),
  unknownForeign.msg,
);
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
let reboundErr = null;
stoppedCodexFixture(home, rebindTask.id);
let reboundOut = '';
try {
  reboundOut = await capture(() =>
    review(WS, {
      tool: TOOL,
      target: REPO,
      task: rebindTask.id,
      harness: 'claude',
    }),
  );
} catch (e) {
  reboundErr = e;
}
const rebound = store.participantOf(store.readTask(home, rebindTask.id), 'reviewer:orders-api');
const reboundHistory = rebound?.metadata?.harnessHistory ?? [];
check(
  're-bind: closed generation retains only its own recorded session log identity',
  reboundHistory[0]?.sessionId === 'fixture-review-codex-session' &&
    reboundHistory[0]?.tokenLog?.sessionId === 'fixture-review-codex-session' &&
    reboundHistory[0]?.tokenLog?.path === rebindTokenLog,
  JSON.stringify(reboundHistory),
);
check(
  're-bind: a gone reviewer session lifts on the harness named by --harness',
  !reboundErr &&
    rebound?.harness === 'claude' &&
    reboundHistory[0]?.harness === 'codex' &&
    reboundHistory[0]?.from === rebindFrom &&
    typeof reboundHistory[0]?.until === 'string' &&
    /re-bound from harness codex to claude/.test(reboundOut) &&
    bgArgv().includes('## Communication protocol'),
  reboundErr?.message ?? `${rebound?.harness} ${JSON.stringify(reboundHistory)} ${reboundOut.slice(-400)}`,
);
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
const staleRebind = expectThrow(rebindGate);
check(
  're-bind: a result from before the re-bind does not unlock the approver',
  !!rebound && staleRebind.threw && /reviewer:orders-api.*no result is recorded after/.test(staleRebind.msg),
  staleRebind.msg,
);
store.sendMessage(home, rebindTask.id, {
  from: 'reviewer:orders-api',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'round after rebind',
});
const freshRebind = expectThrow(rebindGate);
check('re-bind: the re-bound reviewer result counts for the current generation', !freshRebind.threw, freshRebind.msg);
const rebindStatus = await capture(() => status(WS, { task: rebindTask.id, sessions: {} }));
check(
  're-bind: status keeps the earlier rounds on the earlier harness',
  /harness claude/.test(rebindStatus) &&
    /prior harness codex until /.test(rebindStatus) &&
    /results 1/.test(rebindStatus) &&
    !/results 2/.test(rebindStatus),
  rebindStatus,
);
const { telemetryRecords, tallies } = await import(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js'));
const rebindRows = telemetryRecords(hostOf(WS), home, store.readTask(home, rebindTask.id)).filter(
  (row) => row.role === 'reviewer',
);
const codexRow = rebindRows.find((row) => row.harness === 'codex');
const claudeRow = rebindRows.find((row) => row.harness === 'claude');
check(
  're-bind: done telemetry reads the closed Codex log without borrowing the current Claude identity',
  codexRow?.tokens?.input === 40 &&
    codexRow?.tokens?.cacheRead === 60 &&
    codexRow?.tokens?.output === 4 &&
    claudeRow?.tokens?.input === null &&
    claudeRow?.tokens?.reason === 'session_log_unavailable',
  JSON.stringify(rebindRows),
);
check(
  're-bind: telemetry attributes each generation to its own harness',
  rebindRows.length === 2 &&
    codexRow?.resultCount === 1 &&
    claudeRow?.resultCount === 1 &&
    codexRow?.model === 'gpt-5.4',
  JSON.stringify(
    rebindRows.map((row) => ({
      harness: row.harness,
      model: row.model,
      resultCount: row.resultCount,
    })),
  ),
);

claudeSays('[]');
let reliftErr = null;
try {
  await capture(() => review(WS, { tool: TOOL, target: REPO, task: rebindTask.id }));
} catch (e) {
  reliftErr = e;
}
const relifted = store.participantOf(store.readTask(home, rebindTask.id), 'reviewer:orders-api');
const reliftHistory = relifted?.metadata?.harnessHistory ?? [];
const reliftStatus = await capture(() => status(WS, { task: rebindTask.id, sessions: {} }));
check(
  're-bind: a later lift of the same harness keeps the earlier harness in the history',
  !reliftErr &&
    relifted?.harness === 'claude' &&
    reliftHistory.some((row) => row.harness === 'codex') &&
    /prior harness codex until /.test(reliftStatus),
  reliftErr?.message ?? `${relifted?.harness} ${JSON.stringify(reliftHistory)} ${reliftStatus}`,
);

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
let tileSameErr = null;
try {
  await capture(() => review(WS, { tool: TOOL, target: REPO, task: tileTask.id }));
} catch (e) {
  tileSameErr = e;
}
const afterSame = store.participantOf(store.readTask(home, tileTask.id), 'reviewer:orders-api');
check(
  're-bind: a same-harness re-lift writes no history entry',
  !tileSameErr &&
    afterSame?.harness === 'claude' &&
    !(afterSame?.metadata?.harnessHistory ?? []).length &&
    afterSame?.metadata?.started !== tileStart,
  tileSameErr?.message ?? JSON.stringify(afterSame?.metadata?.harnessHistory),
);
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
let tileRebindErr = null;
stoppedCodexFixture(home, tileTask.id);
try {
  await capture(() =>
    review(WS, {
      tool: TOOL,
      target: REPO,
      task: tileTask.id,
      harness: 'claude',
    }),
  );
} catch (e) {
  tileRebindErr = e;
}
const tileRows = telemetryRecords(hostOf(WS), home, store.readTask(home, tileTask.id)).filter(
  (row) => row.role === 'reviewer',
);
const tileCodex = tileRows.find((row) => row.harness === 'codex');
const tileSum = tileRows.reduce((n, row) => n + row.resultCount, 0);
const tileAll = tallies(home, tileTask.id).get(beforeRebind.id)?.resultCount;
check(
  're-bind: a same-harness re-lift then a rebind counts every earlier round',
  !tileRebindErr &&
    tileSum === tileAll &&
    tileSum === 2 &&
    tileCodex?.resultCount === 2 &&
    tileCodex?.model === 'gpt-5.4' &&
    tileCodex?.tuple === 'codex-gpt' &&
    tileCodex?.strategy === 'quality' &&
    tileCodex?.strategySource === 'overlay:stand',
  tileRebindErr?.message ??
    JSON.stringify(
      tileRows.map((row) => ({
        harness: row.harness,
        model: row.model,
        resultCount: row.resultCount,
        tuple: row.tuple,
      })),
    ),
);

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
      review(WS, {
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
    telemetryRecords(hostOf(WS), home, store.readTask(home, producerTask.id)).filter((row) => row.role === 'reviewer');
  const tokenShape = (input, cacheRead, cacheWrite, output, reason = null) => ({
    input,
    cacheRead,
    cacheWrite,
    output,
    reason,
  });
  check(
    're-bind: same-harness replacement preserves the earlier session only in telemetry history',
    producerSame.metadata.tokenLogHistory?.length === 1 &&
      producerSame.metadata.tokenLogHistory[0].sessionId === producerIds[0],
    JSON.stringify(producerSame),
  );
  check(
    're-bind: two distinct Claude sessions in one harness generation both contribute once',
    JSON.stringify(projectProducer()[0]?.tokens) === JSON.stringify(tokenShape(3, 5, 7, 9)),
    JSON.stringify(projectProducer()),
  );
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
  check(
    're-bind: telemetry session history is frozen on the closed generation and reset on the active one',
    JSON.stringify(producerFinal.metadata.harnessHistory[0]) === closedClaude &&
      producerFinal.metadata.harnessHistory[0].tokenLogHistory?.length === 2 &&
      producerFinal.metadata.harnessHistory[1].tokenLogHistory?.[0]?.sessionId === producerIds[2] &&
      producerFinal.metadata.tokenLogHistory?.length === 0,
    JSON.stringify(producerFinal),
  );
  check(
    're-bind: producer Claude relift then Codex then reused Claude accounts all counters within exact generation boundaries',
    JSON.stringify(producerRows.map((row) => [row.generation, row.harness, row.tokens])) ===
      JSON.stringify(expectedProducer.map((value, index) => [index, index === 1 ? 'codex' : 'claude', value])) &&
      producerFinal.metadata.harnessHistory[0].until === new Date(producerStart + 2000).toISOString() &&
      producerFinal.metadata.harnessHistory[1].until === new Date(producerStart + 3000).toISOString(),
    JSON.stringify(producerRows),
  );
  producerLive = true;
  producerClock += 1000;
  await liftProducer('claude');
  check(
    're-bind: a live reuse starts no session and leaves closed and active token histories unchanged',
    producerLifts === 4 &&
      JSON.stringify(projectProducer().map((row) => row.tokens)) === JSON.stringify(expectedProducer),
    JSON.stringify({ producerLifts, rows: projectProducer() }),
  );
  rmSync(path.join(SB, `${producerIds[1]}.jsonl`));
  check(
    're-bind: unavailable earlier producer evidence stays unknown only in its own closed generation',
    JSON.stringify(projectProducer().map((row) => row.tokens)) ===
      JSON.stringify([tokenShape(null, null, null, null, 'session_log_unavailable'), ...expectedProducer.slice(1)]),
    JSON.stringify(projectProducer()),
  );
} finally {
  globalThis.Date = realDate;
  for (const saved of originalDrivers)
    Object.assign(saved.driver, { spawn: saved.spawn, inspect: saved.inspect, saidLiftoff: saved.saidLiftoff });
}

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
check(
  're-bind: a closed generation without its own model is not given the current one',
  !unlabeledRows.some((row) => row.harness === 'codex') &&
    unlabeledRows.some((row) => row.harness === 'claude' && row.model === 'sonnet'),
  JSON.stringify(unlabeledRows.map((row) => ({ harness: row.harness, model: row.model }))),
);

// --- : raising the reviewer is checked against the session registry -----------------------
//
// This block used to be a line-for-line copy of the worker's block, and it drifted from
// it exactly on the check: after launch the worker waited for the session to appear in
// `claude agents` (`awaitSession`), while the reviewer took the id from `claude --bg`'s
// output as-is. A silent daemon failure — "backgrounded", code 0, no session — reported
// success, and the orchestrator waited for a report that would never come. Checked in a
// separate process: the refusal goes through `fail()`, and that carries the process
// away past the verdict summary.
const liftoffRun = (opts, env = {}) => {
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(reviewUrl)});\n` +
        `await m.review(${JSON.stringify(WS)}, ${JSON.stringify(opts)});`,
    ],
    { encoding: 'utf8', cwd: SB, env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}`, ...env } },
  );
  return { status: r.status, text: `${r.stdout}${r.stderr}` };
};

claudeSays('[]');
const silentTask = store.createTask(home, { id: 't20260829-100000', title: 'a review with a silent daemon failure' });
const silent = liftoffRun(
  { target: REPO, task: silentTask.id, awaitOptions: { tries: 2, delayMs: 1 } },
  { STUB_SILENT_FAIL: '1' },
);
check(
  `: the reviewer's session isn't in claude agents — a refusal, not a report of success`,
  silent.status === 1 &&
    /there is no live session .* in claude agents — reviewer was NOT started/.test(silent.text) &&
    !/reviewer reviewer:orders-api started/.test(silent.text),
  `status=${silent.status} ${silent.text}`,
);
check(
  `: the refusal for a session that didn't happen names the route to re-raise the reviewer`,
  /Start the reviewer again: promptobus review/.test(silent.text) && silent.text.includes(`--task ${silentTask.id}`),
  silent.text,
);
const silentReviewer = store.participantOf(store.readTask(home, silentTask.id), 'reviewer:orders-api');
const silentPart = silentReviewer?.metadata;
check(
  `: the reviewer's record is in place even after the refusal — a repeat will raise it under the same address`,
  !!silentPart,
  JSON.stringify(store.readTask(home, silentTask.id).participants),
);
check(
  `: the silent reviewer record has no sender binding after rollback`,
  !!silentReviewer && boundSessionOf(silentReviewer) === null && !Object.hasOwn(silentPart, 'sessionId'),
  JSON.stringify(silentPart),
);
// A failed raise keeps the pending mark after rolling back the session binding.
check(
  "review note: a refusal for a session that didn't happen does not clear the pending mark",
  silentPart?.pending === true,
  JSON.stringify(silentPart),
);
// What it's all for: on an unparsed `claude agents --json`, a repeat without the mark
// would consider the reviewer alive and send `type=task` to a mailbox behind which
// there's nobody.
claudeStub('process.exit(1);');
const afterSilent = planReview(WS, { target: REPO, task: silentTask.id });
check(
  `review note: a repeat after a refusal raises a reviewer instead of sending a re-review into an empty mailbox`,
  afterSilent.unlaunched === true && afterSilent.reuse === false && afterSilent.sessionState === 'unknown',
  `unlaunched=${afterSilent.unlaunched} reuse=${afterSilent.reuse} state=${afterSilent.sessionState}`,
);
// Scenario back to normal: the next check raises a reviewer, and it needs `--bg` to succeed.
claudeSays('[]');

// A matching name isn't enough: a past session's record doesn't disappear from the
// list, and restarting the reviewer under the same address would report its id — the
// same live-ghost bug.
const ghostTask = store.createTask(home, { id: 't20260829-101500', title: 'a review on a ghost record' });
const ghost = liftoffRun(
  { target: REPO, task: ghostTask.id, awaitOptions: { tries: 2, delayMs: 1 } },
  { STUB_GHOST: '1' },
);
check(
  ": a ghost under the same name doesn't count as a raise — the refusal names it",
  ghost.status === 1 && /A record of a past session sits under this name \(ghost1\)/.test(ghost.text),
  `status=${ghost.status} ${ghost.text}`,
);

// The flip side of the check: the list isn't parsed — that's not death. The reviewer is
// raised, but the unconfirmed state is named out loud, same as for the worker.
const unverifiedTask = store.createTask(home, { id: 't20260829-103000', title: 'a review without parsing the list' });
// The launch succeeds, but the session list isn't obtained: `agents` answers with a
// non-zero code, and the fake doesn't set the raise mark — otherwise the check would
// see it instead of the unparsed list.
claudeStub("if (args[0] === 'agents') process.exit(1);\nprocess.stdout.write('backgrounded · abc123');");
process.env.STUB_HIDE_SESSION = '1';
const unverified = await capture(() =>
  review(WS, {
    tool: TOOL,
    target: REPO,
    task: unverifiedTask.id,
    awaitOptions: { tries: 2, delayMs: 1 },
  }),
);
delete process.env.STUB_HIDE_SESSION;
check(
  ": the session list isn't parsed — not a refusal, but an unconfirmed state named out loud",
  /reviewer reviewer:orders-api started/.test(unverified) && /lift of session .* is not confirmed/.test(unverified),
  unverified,
);

// Neither the list nor the output names the session. The chosen prelaunch id still binds it.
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
check(
  ': a Claude lift uses its preselected id when neither agents nor bg output names the session',
  unboundLift.status === 0 &&
    /reviewer reviewer:orders-api started/.test(unboundLift.text) &&
    !!unboundPart &&
    /^[0-9a-f-]{36}$/.test(unboundPart.sessionId) &&
    unboundPart.session === unboundPart.sessionId &&
    unboundPart.pending !== true &&
    unboundSend.threw &&
    /held by session/.test(unboundSend.msg),
  `status=${unboundLift.status} · ${JSON.stringify(unboundPart)} · ${unboundSend.msg} · ${unboundLift.text}`,
);

// The order of id sources is the same as the worker's (`spawnedSessionId`): a record
// from `claude agents` is the harness's direct answer, parsing `claude --bg`'s output
// remains the fallback.
claudeSays('[]');
const idTask = store.createTask(home, { id: 't20260829-104500', title: 'a review and a session id' });
await capture(() => review(WS, { tool: TOOL, target: REPO, task: idTask.id }));
const idPart = store.participantOf(store.readTask(home, idTask.id), 'reviewer:orders-api')?.metadata;
check(
  `: the reviewer's session id is taken from claude agents, not from parsing the output`,
  idPart?.session === 'sess-live',
  JSON.stringify(idPart),
);

// `claude agents --json`'s output isn't parsed: the state is unknown, not "dead" —
// conservatively we send to the former address, but say liveness isn't confirmed.
claudeFails();
const unknown = planReview(WS, { target: REPO, task: task.id });
check(
  `session state unknown — former address, no second reviewer raised`,
  unknown.sessionState === 'unknown' && unknown.reuse === true,
  unknown.sessionState,
);
const dryUnknownEffort = await capture(() =>
  review(WS, { target: REPO, task: task.id, dryRun: true, effort: 'high', model: 'sonnet' }),
);
check(
  "dry-run unknown: effort and model are neutral, they don't claim the session is alive",
  /effort: high \(not applied — the diff will go to the former address\)/.test(dryUnknownEffort) &&
    /model: sonnet \(not applied — the diff will go to the former address\)/.test(dryUnknownEffort) &&
    !/the session is already alive/.test(dryUnknownEffort) &&
    /session liveness is not confirmed/.test(dryUnknownEffort),
  dryUnknownEffort,
);
const unknownOut = await capture(() => review(WS, { target: REPO, task: task.id }));
check(
  'unknown state: the diff went to the former address with an honest warning',
  /cannot be confirmed/.test(unknownOut) && store.countInbox(home, task.id, 'reviewer:orders-api') === 1,
  unknownOut,
);
check(
  're-review: the hint also names the task id',
  unknownOut.includes(`task ${task.id}`) && !/promptobus wait/.test(unknownOut),
  unknownOut,
);

// --- unread counter -----------------------------------------
//
// `promptobus review` is a move by the orchestrator, and the command's output remains
// the last place to say something about what has piled up in its own mailbox. Zero
// isn't named: a line that always prints stops being readable alongside a non-empty one.
const quietReview = await capture(() => review(WS, { target: REPO, task: task.id }));
check(
  ": the orchestrator's empty mailbox is not named in `promptobus review`'s output",
  !/your mailbox|unread \d+ at the orchestrator/.test(quietReview),
  quietReview,
);
store.sendMessage(home, task.id, {
  from: 'reviewer:orders-api',
  to: 'orchestrator',
  type: 'result',
  body: `the reviewer's report sits unread`,
});
// This CLI process names no session (the suite drops the identity variables), so the
// counter takes the owner-gate's no-identity route rather than the owner's "fetch it".
const loudReview = await capture(() => review(WS, { target: REPO, task: task.id }));
check(
  `: unread mail in the orchestrator's mailbox is named in \`promptobus review\`'s output along with the route`,
  /unread 1 at the orchestrator: task .* carries no session identity/.test(loudReview) &&
    /hands a copy; the originals stay in the mailbox/.test(loudReview) &&
    /from any session that names itself/.test(loudReview),
  loudReview,
);
check(
  ': the counter is a notification, not a reader — the message stays in the inbox',
  store.countInbox(home, task.id, 'orchestrator') === 1,
  String(store.countInbox(home, task.id, 'orchestrator')),
);
store.readInbox(home, task.id, 'orchestrator');

claudeSays('backgrounded · cafe12 · a2a-reviewer');
const effortTask = store.createTask(home, { id: 't20260825-140000', title: 'review effort' });
await capture(() => review(WS, { tool: TOOL, target: REPO, task: effortTask.id, effort: 'high' }));
const effortPart = store.participantOf(store.readTask(home, effortTask.id), 'reviewer:orders-api')?.metadata;
check(
  `spawn reviewer: effort is written to the participant, same as for the worker`,
  effortPart?.effort === 'high',
  JSON.stringify(effortPart),
);

// A task that this same call opens (`--task` not given) does not get a counter: its
// mailbox is empty by construction, and whatever has piled up sits in the task it came
// from — and which one that is isn't known here. There's no guessing by "the single
// active task".
store.sendMessage(home, task.id, {
  from: 'reviewer:orders-api',
  to: 'orchestrator',
  type: 'result',
  body: 'sits in a foreign task',
});
const FRESH = path.join(WS, 'repos', 'demo_team', 'fresh-api');
mkdirSync(FRESH, { recursive: true });
g(FRESH, 'init', '-b', 'main');
writeFileSync(path.join(FRESH, 'a.txt'), 'v1\n');
g(FRESH, 'add', '.');
g(FRESH, 'commit', '-m', 'init', '-q');
writeFileSync(path.join(FRESH, 'a.txt'), 'v2\n');
let freshPlan;
const freshTaskOut = await capture(async () => {
  freshPlan = await review(WS, { tool: TOOL, target: FRESH, title: 'orchestrator work in fresh-api' });
});
check(
  ": a review opening its own task does not name someone else's counter",
  !/unread/.test(freshTaskOut),
  freshTaskOut,
);
store.closeTask(home, freshPlan.taskId);
store.readInbox(home, task.id, 'orchestrator');

const plainTask = store.createTask(home, { id: 't20260825-150000', title: 'a review without effort' });
await capture(() => review(WS, { tool: TOOL, target: REPO, task: plainTask.id }));
const plainPart = store.participantOf(store.readTask(home, plainTask.id), 'reviewer:orders-api')?.metadata;
check(
  'spawn without --effort: there is no effort field on the participant',
  plainPart && !('effort' in plainPart),
  JSON.stringify(plainPart),
);
// A review joins the worker's task: the task slug is taken from its journal and goes
// at the start of the reviewer's name, with the machine stamp left in the tail.
const slugged = store.createTask(home, {
  id: 'bl-076-imena-t20260825-160000',
  title: ' readable names',
  slug: 'bl-076-imena',
  stamp: 't20260825-160000',
});
const namedPlan = planReview(WS, { target: REPO, task: slugged.id });
check(
  `reviewer's session name: task title in words, stamp in parentheses`,
  namedPlan.name === 'Review: readable names (0825-1600)',
  namedPlan.name,
);
store.closeTask(home, slugged.id);

// A review without --task opens its own task even when a foreign active one is hanging
// nearby: a review sneaking into that one would put two unrelated subjects into one
// journal, and that task's warden would wake its orchestrator over someone else's
// messages.
const foreign = store.createTask(home, {
  id: 'chuzhaya-t20260825-170000',
  title: 'Brief: a foreign task',
  slug: 'chuzhaya',
  stamp: 't20260825-170000',
});
let own;
const secondOut = await capture(async () => {
  own = await review(WS, { target: FRESH, title: 'orchestrator work in fresh-api', dryRun: true });
});
check(
  'without --task: a review opens its own task instead of sneaking into a foreign active one',
  own.taskId !== foreign.id && own.createNew?.title === 'orchestrator work in fresh-api',
  `${own.taskId} vs ${foreign.id}`,
);
const joined = planReview(WS, { target: REPO, task: foreign.id });
check(
  '--task: joining an existing task happens only with an explicit flag',
  joined.taskId === foreign.id && joined.createNew === null,
  joined.taskId,
);
// There are now several active tasks, and the "single active task" resolve stops
// working: the command warns about this right away, not with a refusal on the next call.
check(
  'the plan knows about neighboring active tasks',
  own.otherActive.includes(foreign.id) && joined.otherActive.length === 0,
  own.otherActive.join(','),
);
check(
  'a warning about a second active task with a ready-made close command',
  /another task is also active|other tasks are also active/.test(secondOut) &&
    secondOut.includes(foreign.id) &&
    /--task/.test(secondOut) &&
    /promptobus done --task/.test(secondOut),
  secondOut,
);
store.closeTask(home, foreign.id);

store.closeTask(home, effortTask.id);
store.closeTask(home, plainTask.id);

// --- clone worktree: a legitimate target --------------------------------------------

const WT = path.join(REPO, '.claude', 'worktrees', 'a2a-worker');
g(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a', WT);
const wt = planReview(WS, { target: WT, task: task.id });
// nsPath includes planted `repos/` — standalone `cloneOf` walks from WS, see fixture note above.
check(
  "a clone's worktree is a legitimate target, the repository is taken from the path",
  wt.nsPath === 'repos/demo_team/orders-api' && wt.repoDir === realpathSync(WT),
  `${wt.nsPath} · ${wt.repoDir}`,
);

// --- a clone in a subgroup and its worktree ---------------------------------
//
// The namespace can be deeper than two segments, and a worktree has its own git
// toplevel — it points inside the clone, not at its root. The second path segment used
// to be taken as the repository, and a review of a live orchestration got an address by
// the intermediate subgroup: `reviewer:tools` instead of `reviewer:demo-skills`.
const SUB = path.join(WS, 'repos', 'demo-group', 'tools', 'demo-skills');
mkdirSync(SUB, { recursive: true });
g(SUB, 'init', '-b', 'main');
writeFileSync(path.join(SUB, 'a.txt'), 'v1\n');
g(SUB, 'add', '.');
g(SUB, 'commit', '-m', 'init', '-q');
writeFileSync(path.join(SUB, 'a.txt'), 'v2\n');
const sub = planReview(WS, { target: SUB, task: task.id });
check(
  'a clone in a subgroup: the repository is the clone itself, not the intermediate subgroup',
  sub.nsPath === 'repos/demo-group/tools/demo-skills' && sub.address === 'reviewer:demo-skills',
  `${sub.nsPath} · ${sub.address}`,
);

const SUBWT = path.join(SUB, '.claude', 'worktrees', 'a2a-demo-skills-0826-0215');
g(SUB, 'worktree', 'add', '-q', '-b', 'worktree-a2a-demo', SUBWT);
writeFileSync(path.join(SUBWT, 'a.txt'), 'v3\n');
const subWt = planReview(WS, { target: SUBWT, task: task.id });
check(
  'worktree of a clone in a subgroup: address by repository, diff by worktree',
  subWt.nsPath === 'repos/demo-group/tools/demo-skills' &&
    subWt.address === 'reviewer:demo-skills' &&
    subWt.repoDir === realpathSync(SUBWT),
  `${subWt.nsPath} · ${subWt.address} · ${subWt.repoDir}`,
);

// --- subject of the review: a worker's worktree --------------------------
//
// A live scenario from 2026-08-26. The orchestrator committed work locally without
// pushing, and the worker branched off the local default branch: `origin/main` doesn't
// contain that work, and it went entirely into the reviewer's diff — twelve files and
// 205 lines instead of three and 26. The fixture puts `origin/main` deliberately behind
// the local `main` — exactly that picture. A second worker of the same repository is
// right here too: before , the reviewer's slug was taken from the clone's root, and the
// second one's review went to the first one's live reviewer as a re-review.
const gOut = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).stdout.trim();
const OWN = path.join(WS, 'repos', 'demo_team', 'base-api');
mkdirSync(OWN, { recursive: true });
g(OWN, 'init', '-b', 'main');
writeFileSync(path.join(OWN, 'AGENTS.md'), 'Repository rules.\n');
writeFileSync(path.join(OWN, 'obshee.txt'), 'shared code\n');
g(OWN, 'add', '.');
g(OWN, 'commit', '-m', 'init', '-q');
const PUSHED = gOut(OWN, 'rev-parse', 'HEAD');
g(OWN, 'update-ref', 'refs/remotes/origin/main', PUSHED);
// `origin/HEAD` — for the same reason as orders-api above: default-branch detection
// stops at the first ref. It doesn't touch the  picture — `origin/main` stays behind
// the local `main` exactly as it was.
g(OWN, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
writeFileSync(path.join(OWN, 'orkestrator.txt'), 'unpushed orchestrator work\n');
g(OWN, 'add', '.');
g(OWN, 'commit', '-m', 'orchestrator work past origin', '-q');
const FORK = gOut(OWN, 'rev-parse', 'HEAD');

const W1 = path.join(OWN, '.claude', 'worktrees', 'a2a-pervyy');
g(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-pervyy', W1, 'main');
writeFileSync(path.join(W1, 'pervyy.txt'), `the first worker's work\n`);
writeFileSync(path.join(W1, 'probe.txt'), 'part of a commit, temporarily taken off by a mutation probe\n');
g(W1, 'add', '.');
g(W1, 'commit', '-m', 'the first one’s work', '-q');
const W2 = path.join(OWN, '.claude', 'worktrees', 'a2a-vtoroy');
g(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-vtoroy', W2, 'main');
writeFileSync(path.join(W2, 'vtoroy.txt'), `the second worker's work\n`);
g(W2, 'add', '.');
g(W2, 'commit', '-m', 'the second one’s work', '-q');
// The third worker hasn't done anything yet: its diff is empty.
const W3 = path.join(OWN, '.claude', 'worktrees', 'a2a-tretiy');
g(OWN, 'worktree', 'add', '-q', '-b', 'worktree-a2a-tretiy', W3, 'main');

const owned = store.createTask(home, {
  id: 'bl-118-baza-t20260826-120000',
  title: ' diff base',
  slug: 'bl-118-baza',
  stamp: 't20260826-120000',
});
// `title` is the title of the worker's piece of work: its session name is assembled
// from it, and its reviewer's session is named by it too. Without it — a record from
// the previous CLI: it has no such field, and the title is taken from the task, as before.
// The participant record assembles the mechanism's door: the address and the
// mechanism's fields go into `metadata`, v1's own fields are the role, harness, mode,
// session reference, and a capabilities snapshot.
const worker = (address, worktree, wtName, title = null, extra = {}) =>
  store.participantRecord(address, {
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

// PB-157: the branch commit contains two files, but a mutation probe has reverted one
// addition in the working tree. The review diff must keep comparing the base with the
// working tree, so `probe.txt` is deliberately absent from the patch. The tree-state
// record has to expose that omission from the SAME diff pass.
rmSync(path.join(W1, 'probe.txt'));
check(
  'PB-157 fixture: a committed path is reverted in the working tree and absent from the review diff',
  /^D probe\.txt$/.test(gOut(W1, 'status', '--short')) &&
    !gOut(W1, 'diff', FORK).includes('probe.txt') &&
    gOut(W1, 'diff', FORK, 'HEAD').includes('probe.txt'),
  gOut(W1, 'status', '--short'),
);

// The fixture must reproduce the bug, otherwise the checks below pass green for any
// reason: from the old base, the worker's diff really does drag in someone else's work.
check(
  `fixture: the orchestrator's work lands in the first worker's diff from origin/main`,
  gOut(W1, 'diff', gOut(W1, 'merge-base', 'origin/main', 'HEAD'), '--stat').includes('orkestrator.txt'),
  gOut(W1, 'diff', gOut(W1, 'merge-base', 'origin/main', 'HEAD'), '--stat'),
);

const first = planReview(WS, { target: W1, task: owned.id });
check(
  `: the reviewer's address follows the worker whose worktree it is, not the clone name`,
  first.address === 'reviewer:pervyy' && store.addressOf(first.owner) === 'worker:pervyy',
  first.address,
);
check(
  ': the diff base is the branch point from the journal, not origin/<default>',
  first.baseRef === FORK,
  `${first.baseRef} vs ${FORK}`,
);
check(
  `: the orchestrator's work bypassing origin does not land in the worker's diff`,
  first.diff.includes('pervyy.txt') && !first.diff.includes('orkestrator.txt'),
  first.stat,
);
check(
  'PB-157 stat: the summary came through with the patch from the snapshot pass',
  first.stat.includes('pervyy.txt') && !first.stat.includes('orkestrator.txt'),
  first.stat,
);
check(
  'PB-157 prompt: a dirty snapshot names the committed path omitted by the working tree in both review messages',
  first.snapshot.clean === false &&
    JSON.stringify(first.snapshot.modifiedTracked) === JSON.stringify(['probe.txt']) &&
    first.prompt.includes('modified tracked paths: probe.txt') &&
    first.prompt.includes('content committed at HEAD can be absent from the snapshot') &&
    first.prompt.includes('uncommitted content can be present') &&
    first.prompt.includes('whether the tracked-tree state below is clean or dirty') &&
    first.prompt.includes('do not run Git and do not file a finding') &&
    first.prompt.includes('report the discrepancy as unresolved') &&
    first.prompt.includes('git show <sha> -- <path>') &&
    first.reReview.includes('modified tracked paths: probe.txt'),
  JSON.stringify(first.snapshot),
);
check(
  `: the base is named out loud — in the plan, in the reviewer's prompt, and in the re-review message`,
  String(first.baseLine).includes(FORK) &&
    String(first.baseLine).includes('worker:pervyy') &&
    first.prompt.includes(String(first.baseLine)) &&
    first.reReview.includes(String(first.baseLine)),
  String(first.baseLine),
);

// PB-35: the diff file is written once, at the call, and the worker goes on committing —
// two reviewers of the 2026-09-06 run read an older state and reported findings the
// author had already closed. Nothing locks the worker's tree, so the file is not made to
// follow it: its age is named instead. Here — in the brief, and in the re-review message
// by the same sentence, because both are built from `subject()` and a snapshot named in
// one of them only would be exactly as wrong as naming it in neither.
check(
  'PB-35 prompt: the diff file is named a snapshot — its moment, the worktree HEAD, and the working copy as the current state',
  first.prompt.includes(`The file is a SNAPSHOT taken at ${first.snapshot.at}`) &&
    first.prompt.includes(`from worktree HEAD ${gOut(W1, 'rev-parse', 'HEAD')}`) &&
    first.prompt.includes(`The current state is the working copy ${W1} itself`) &&
    first.reReview.includes(`The file is a SNAPSHOT taken at ${first.snapshot.at}`),
  first.snapshot.line,
);

const dirtySnapshotOut = await capture(() => review(WS, { target: W1, task: owned.id, dryRun: true }));
check(
  'PB-157 output: a dirty snapshot warns the person beside the diff base and names the tracked path',
  /diff base:[^\n]*diff snapshot:[^\n]*tracked tree dirty/.test(dirtySnapshotOut) &&
    dirtySnapshotOut.includes('probe.txt') &&
    dirtySnapshotOut.includes('snapshot can omit committed content or include uncommitted content'),
  dirtySnapshotOut,
);
writeFileSync(path.join(W1, 'probe.txt'), 'part of a commit, temporarily taken off by a mutation probe\n');

const second = planReview(WS, { target: W2, task: owned.id });
check(
  'PB-157 prompt: a clean snapshot says so explicitly and carries no modified tracked paths',
  second.snapshot.clean === true &&
    second.snapshot.modifiedTracked.length === 0 &&
    second.prompt.includes('At snapshot time the tracked tree was clean.') &&
    second.prompt.includes('whether the tracked-tree state below is clean or dirty') &&
    second.prompt.includes('git show <sha> -- <path>') &&
    second.reReview.includes('At snapshot time the tracked tree was clean.'),
  JSON.stringify(second.snapshot),
);

const secondFile = path.join(W2, 'vtoroy.txt');
const secondContents = readFileSync(secondFile, 'utf8');
const touchedAt = new Date(Date.now() + 2000);
utimesSync(secondFile, touchedAt, touchedAt);
const touchedSnapshot = planReview(WS, { target: W2, task: owned.id });
check(
  'PB-157.1 snapshot: touching a tracked file without changing content stays clean',
  touchedSnapshot.snapshot.clean === true && touchedSnapshot.snapshot.modifiedTracked.length === 0,
  JSON.stringify(touchedSnapshot.snapshot),
);
writeFileSync(secondFile, secondContents);
const identicalSnapshot = planReview(WS, { target: W2, task: owned.id });
check(
  'PB-157.1 snapshot: rewriting identical content stays clean',
  identicalSnapshot.snapshot.clean === true && identicalSnapshot.snapshot.modifiedTracked.length === 0,
  JSON.stringify(identicalSnapshot.snapshot),
);
writeFileSync(secondFile, 'changed contents\n');
const changedSnapshot = planReview(WS, { target: W2, task: owned.id });
check(
  'PB-157.1 snapshot: rewriting different content lists the tracked path',
  changedSnapshot.snapshot.clean === false &&
    JSON.stringify(changedSnapshot.snapshot.modifiedTracked) === JSON.stringify(['vtoroy.txt']),
  JSON.stringify(changedSnapshot.snapshot),
);
writeFileSync(secondFile, secondContents);
g(W2, 'update-index', '-q', '--refresh');
check(
  ": a second worker of the same repository gets its own reviewer, not the first one's reviewer",
  second.address === 'reviewer:vtoroy' && second.address !== first.address,
  second.address,
);
check(
  ": the second one's reviewer sees its own diff",
  second.diff.includes('vtoroy.txt') && !second.diff.includes('pervyy.txt'),
  second.stat,
);
// The reviewer's name names the same piece as its worker's name: there are now several
// reviewers per task, and it must be visible from a line in `claude agents` whose work
// each one is looking at.
check(
  `: the reviewer's name names its worker's piece, not the task as a whole`,
  first.name === `Review: The worker's branch point (0826-1200)` &&
    second.name === 'Review: Reviewer of the review subject (0826-1200)' &&
    !first.name.includes(owned.title),
  `${first.name} · ${second.name}`,
);
check(
  `: the second one's diff does not overwrite the first one's diff — names follow the workers' slugs`,
  first.diffPath.endsWith('review-pervyy.diff') && second.diffPath.endsWith('review-vtoroy.diff'),
  `${first.diffPath} · ${second.diffPath}`,
);

// `--base` remains a manual override and outweighs a recorded one.
const forced = planReview(WS, { target: W1, task: owned.id, base: PUSHED });
check(
  '--base outweighs the recorded branch point, and the output says the base was given by a flag',
  forced.baseRef === PUSHED && /--base/.test(String(forced.baseLine)),
  String(forced.baseLine),
);

// A real run, not just `--dry-run`: the base and the address must be named there too —
// silence there was the other half of the  bug.
claudeSays('backgrounded · cafe34 · reviewer');
const liveOut = await capture(() => review(WS, { tool: TOOL, target: W2, task: owned.id }));
check(
  `: a real run names the base, the worker, and the reviewer's address`,
  liveOut.includes(FORK) &&
    /by the worker worker:vtoroy/.test(liveOut) &&
    liveOut.includes('reviewer:vtoroy') &&
    /diff base/.test(liveOut),
  liveOut,
);
// PB-35: and the age of the file it just wrote, on the same line as the base — the pair
// a person reads without opening the diff.
const SNAPSHOT_LINE = /diff base:[^\n]*diff snapshot: \d{4}-\d{2}-\d{2}T[^\n]*, worktree HEAD [0-9a-f]{7,}/;
check(
  'PB-35 output: the snapshot moment and the worktree HEAD stand beside the diff base',
  SNAPSHOT_LINE.test(liveOut) && liveOut.includes(gOut(W2, 'rev-parse', 'HEAD')),
  liveOut,
);
// The same shape on `--dry-run` (review note): the reference promises the pair beside the
// base without qualifying which mode, and a dry run whose plan the person reads to decide
// whether to lift is exactly where the age of the diff is a fact worth having.
const drySnapOut = await capture(() => review(WS, { target: W2, task: owned.id, dryRun: true }));
check(
  'PB-35 output: --dry-run prints the same pair beside the base',
  SNAPSHOT_LINE.test(drySnapOut) && drySnapOut.includes(gOut(W2, 'rev-parse', 'HEAD')),
  drySnapOut,
);
const dryReviewerRules = rulesBlock(drySnapOut, 'reviewer', second.rules);
const liveReviewerRules = rulesBlock(liveOut, 'reviewer', second.rules);
check(
  ': dry-run and real review print the same reviewer rules block',
  second.rules.length > 0 &&
    dryReviewerRules !== null &&
    liveReviewerRules !== null &&
    dryReviewerRules === liveReviewerRules,
  `dry-run=${dryReviewerRules} · real=${liveReviewerRules}`,
);

// A re-review of the same subject must stay the same: the same directory and the same
// --task go to the same reviewer, not raise a second one.
const revPart = store.participantOf(store.readTask(home, owned.id), 'reviewer:vtoroy')?.metadata;
check(
  `: the reviewer is recorded in the task journal under the worker's address, not the clone's name`,
  !!revPart,
  (store.readTask(home, owned.id).participants ?? []).map((p) => store.addressOf(p)).join(', '),
);
claudeSays(JSON.stringify([{ name: revPart?.name ?? 'no session', pid: 4242 }]));
const reReviewed = planReview(WS, { target: W2, task: owned.id });
check(
  're-review of the same subject — the same address and the same live session',
  reReviewed.address === 'reviewer:vtoroy' && reReviewed.reuse === true && reReviewed.sessionState === 'alive',
  `${reReviewed.address} · ${reReviewed.sessionState}`,
);

// The snapshot facts on the reviewer's record are what `promptobus status` and
// `promptobus_task` read to answer how far behind the file is and whether it matched
// HEAD. Shape first: an ISO moment, the worktree HEAD and a clean tracked-tree state.
const liftHead = gOut(W2, 'rev-parse', 'HEAD');
check(
  'PB-157 record: the lift writes the snapshot moment, head and clean tracked-tree state',
  /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(String(revPart?.diffAt)) &&
    revPart?.diffHead === liftHead &&
    revPart?.diffClean === true &&
    JSON.stringify(revPart?.diffModifiedTracked) === '[]',
  JSON.stringify({
    diffAt: revPart?.diffAt,
    diffHead: revPart?.diffHead,
    diffClean: revPart?.diffClean,
    diffModifiedTracked: revPart?.diffModifiedTracked,
    head: liftHead,
  }),
);

// And it MOVES on a re-review. The re-review branch does not rewrite the record — a live
// reviewer only gets a message — so without its own patch the record would keep naming
// the first snapshot for the whole review, which is the lag this answers. The worktree
// gains a commit first: with the same HEAD on both sides the check would pass on a
// record nobody touched.
writeFileSync(path.join(W2, 'vtoroy-2.txt'), 'a second batch of work\n');
g(W2, 'add', '.');
g(W2, 'commit', '-m', 'a second batch', '-q');
const afterHead = gOut(W2, 'rev-parse', 'HEAD');
writeFileSync(path.join(W2, 'vtoroy.txt'), 'an uncommitted edit after the commit\n');
claudeSays(JSON.stringify([{ name: revPart?.name ?? 'no session', pid: 4242 }]));
await capture(() => review(WS, { tool: TOOL, target: W2, task: owned.id }));
const reStamped = store.participantOf(store.readTask(home, owned.id), 'reviewer:vtoroy')?.metadata;
check(
  'PB-157 record: a re-review moves the snapshot and replaces its tracked-tree state',
  reStamped?.diffHead === afterHead &&
    afterHead !== liftHead &&
    existsSync(reStamped.diffPath) &&
    reStamped.diffPath !== revPart.diffPath &&
    reStamped?.diffAt !== revPart?.diffAt &&
    reStamped?.diffClean === false &&
    JSON.stringify(reStamped?.diffModifiedTracked) === JSON.stringify(['vtoroy.txt']) &&
    // The re-review patches the snapshot fields and nothing else: the session the record was lifted
    // with must survive it.
    reStamped?.name === revPart?.name &&
    reStamped?.session === revPart?.session,
  JSON.stringify({
    diffAt: reStamped?.diffAt,
    diffHead: reStamped?.diffHead,
    diffClean: reStamped?.diffClean,
    diffModifiedTracked: reStamped?.diffModifiedTracked,
    was: revPart?.diffHead,
  }),
);
const snapshotStatus = await capture(() => status(WS, { task: owned.id, sessions: {} }));
check(
  'PB-157 status: the reviewer line exposes the dirty snapshot and its tracked path',
  /reviewer:vtoroy[^\n]*tracked tree dirty \(modified tracked paths: vtoroy\.txt\)/.test(snapshotStatus),
  snapshotStatus,
);

// The main clone belongs to nobody in the worktree journal — a review of the
// orchestrator's own work stays on the prior behavior for both tasks.
const cloneWide = planReview(WS, { target: OWN, task: owned.id });
check(
  'main clone: address by clone name, base by the default branch — prior behavior',
  cloneWide.owner === null && cloneWide.address === 'reviewer:base-api' && cloneWide.baseRef === 'origin/main',
  `${cloneWide.address} · ${cloneWide.baseRef}`,
);
check(
  `main clone: the reviewer's name is the task title, this directory has no participant`,
  cloneWide.name === 'Review: diff base (0826-1200)',
  cloneWide.name,
);

// A participant record made by the previous CLI has no branch point — and that no
// longer means the base falls back to the default branch. The point is computed as the
// merge-base with the local default branch, so the orchestrator's work bypassing origin
// doesn't land in the diff here either. The address follows the worker —  doesn't
// depend on the recorded point.
store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy'));
const legacyBase = planReview(WS, { target: W1, task: owned.id });
check(
  'a previous-CLI record without a branch point: the base is the merge-base, no foreign work in the diff',
  legacyBase.baseRef === FORK &&
    !legacyBase.diff.includes('orkestrator.txt') &&
    legacyBase.diff.includes('pervyy.txt') &&
    legacyBase.address === 'reviewer:pervyy',
  `${legacyBase.baseRef} · ${legacyBase.address}`,
);
check(
  "a previous-CLI record: there is no warning about a guessed base — the base isn't a guess",
  (legacyBase.warnings ?? []).every((w) => !/the target is a worktree/.test(w)),
  (legacyBase.warnings ?? []).join(' | '),
);
// Such a record has no title of its own either — the reviewer's name stays the former
// one, the task title, and that isn't a refusal.
check(
  `a previous-CLI record without a piece title: the reviewer's name is the task title`,
  legacyBase.name === 'Review: diff base (0826-1200)',
  legacyBase.name,
);

// The recorded point is not taken on faith (review note). The branch might have been
// rebased, and the commit might not even be in the clone at all: `merge-base <no such
// sha> HEAD` refuses, and the command used to crash on it with git's raw text. The
// `--is-ancestor` check falls back to the default branch and says so — the base line
// can't promise more than the code actually verified.
const GONE = '0123456789abcdef0123456789abcdef01234567';
store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: GONE }));
const stale = planReview(WS, { target: W1, task: owned.id });
check(
  "a branch point not in HEAD's history: falls back to the computed base instead of crashing on git",
  stale.baseRef === FORK && !String(stale.baseLine).includes(GONE) && !stale.diff.includes('orkestrator.txt'),
  `${stale.baseRef} · ${(stale.warnings ?? []).join(' | ')}`,
);
// The second worker's branch is a real commit, but not an ancestor of the first one's
// HEAD: the same fork, only "rebased" instead of "the commit is gone".
const OTHER_TIP = gOut(W2, 'rev-parse', 'HEAD');
store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: OTHER_TIP }));
const rebased = planReview(WS, { target: W1, task: owned.id });
check(
  "a branch point from someone else's history is also rejected, not taken blindly",
  rebased.baseRef === FORK && !String(rebased.baseLine).includes(OTHER_TIP) && !rebased.diff.includes('vtoroy.txt'),
  `${rebased.baseRef} · ${(rebased.warnings ?? []).join(' | ')}`,
);
store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: FORK }));

// A directory not listed in the named task still gets an accurate base: it's computed
// as the merge-base, not read from the journal. There's nothing to warn about — no
// foreign work in the diff. The guessed-base gate is checked below, on a clone with no
// local default branch.
let forcedPlan;
const orphan = await capture(async () => {
  forcedPlan = await review(WS, { target: W1, task: task.id, dryRun: true });
});
check(
  "a worktree outside the named task's journal: the base is computed, no loud warning",
  !/the target is a worktree/.test(orphan) && orphan.includes(FORK),
  orphan,
);
// : a forgotten `--task` on one's own worker's worktree is no longer a bug. The command
// picks up on its own the active task in whose journal this directory is listed — and
// along with the task it takes the directory's owner, its address, and its branch
// point. It used to open its own second active task and warn about a drifted base.
let noTaskPlan;
const noTask = await capture(async () => {
  noTaskPlan = await review(WS, { target: W1, dryRun: true });
});
check(
  `: a worker's own worktree without --task picks up its active task`,
  !/the target is a worktree/.test(noTask) &&
    noTask.includes(owned.id) &&
    !/will be created/.test(noTask) &&
    /reviewer:pervyy/.test(noTask) &&
    noTask.includes(FORK),
  noTask,
);
check(
  ": the picked-up task is the same one --task would have named, and it doesn't open a second active one",
  noTaskPlan.taskId === owned.id &&
    noTaskPlan.createNew === null &&
    store.addressOf(noTaskPlan.owner) === 'worker:pervyy' &&
    noTaskPlan.baseRef === FORK,
  `${noTaskPlan.taskId} · ${noTaskPlan.baseRef}`,
);
// An explicit --task outweighs the pickup — it always outweighed everything before too.
// The plan is the same as `orphan`'s above (same target and --task, the journal hasn't
// changed between them), and is taken from there.
check(': an explicit --task outweighs the pickup', forcedPlan.taskId === task.id, forcedPlan.taskId);

// A reviewer's own main directory can be the only claim: its participant record names
// the literal directory in `repoAbs`, while no worker worktree record points at it.
// Directory pickup must still find the active review task instead of planning a second.
const reviewerOnly = store.createTask(home, {
  id: 'reviewer-only-t20260827-091000',
  title: 'a review of a directory without a worker',
});
store.upsertParticipant(
  home,
  reviewerOnly.id,
  store.participantRecord('reviewer:base-api', {
    repo: 'demo_team/base-api',
    repoAbs: W3,
    name: 'a2a-reviewer-only-t20260827-091000',
  }),
);
const reviewerPickup = planReview(WS, { target: W3 });
check(
  `: a reviewer's own directory without --task picks up its active task`,
  reviewerPickup.taskId === reviewerOnly.id &&
    reviewerPickup.createNew === null &&
    reviewerPickup.owner === null &&
    reviewerPickup.address === 'reviewer:base-api',
  `${reviewerPickup.taskId} · ${reviewerPickup.address}`,
);
store.closeTask(home, reviewerOnly.id);

// A worker worktree and a separate reviewer record may claim the same directory. The
// existing several-claims gate must see both records rather than choosing either one.
const reviewerClaim = store.createTask(home, {
  id: 'reviewer-claim-t20260827-091500',
  title: 'a second review of the directory',
});
store.upsertParticipant(
  home,
  reviewerClaim.id,
  store.participantRecord('reviewer:pervyy', {
    repo: 'demo_team/a2a-pervyy',
    repoAbs: W1,
    name: 'a2a-reviewer-claim-t20260827-091500',
  }),
);
let reviewerAmbiguous = '';
try {
  planReview(WS, { target: W1 });
} catch (e) {
  reviewerAmbiguous = e.message;
}
check(
  ': a worker and reviewer claim on one directory — a refusal names both tasks',
  /several active tasks at once/.test(reviewerAmbiguous) &&
    reviewerAmbiguous.includes(owned.id) &&
    reviewerAmbiguous.includes(reviewerClaim.id) &&
    /--task/.test(reviewerAmbiguous),
  reviewerAmbiguous,
);
store.closeTask(home, reviewerClaim.id);

// A foreign directory does not get a pickup: a review outside the current task is a
// legitimate move, which is what  was resolved for. There, the prior behavior applies —
// its own task and a warning that there will be several active ones.
const outsideTask = await capture(() =>
  review(WS, { target: OWN, title: 'orchestrator work in base-api', dryRun: true }),
);
check(
  ": a target outside active tasks' journals opens its own — and says so",
  /will be created/.test(outsideTask) &&
    !outsideTask.includes(`task: ${owned.id}`) &&
    new RegExp(`(?:another task is also active|other tasks are also active)[^\\n]*${owned.id}`).test(outsideTask),
  outsideTask,
);
// The command will not choose a task for the person no matter how the journal is
// arranged: the journal can also be edited by hand, and two live journals for one
// directory is no longer a pickup, it's a guess.
const twin = store.createTask(home, {
  id: 'twin-t20260827-090000',
  title: 'twin',
  slug: 'twin',
  stamp: 't20260827-090000',
});
store.upsertParticipant(home, twin.id, worker('worker:pervyy', W1, 'a2a-pervyy-twin'));
let ambiguous = '';
try {
  planReview(WS, { target: W1 });
} catch (e) {
  ambiguous = e.message;
}
check(
  ': a directory in two active journals — a refusal with a list, not a random pick',
  /several active tasks at once/.test(ambiguous) &&
    ambiguous.includes(twin.id) &&
    ambiguous.includes(owned.id) &&
    /--task/.test(ambiguous),
  ambiguous,
);
store.closeTask(home, twin.id);

// --- : the owner gate ON TOP OF the directory pickup -----------------------
//
// The tension with  is resolved by ordering, not by removal: a directory pickup
// remains a sign of "one's own", and its legitimate case — one's own worker, one's own
// task — isn't touched by the gate, because the mailbox owner there is this same
// session. What's caught is the reverse: the directory is listed in a task whose
// mailbox is claimed by ANOTHER session. Such a sneak-in used to go silently before,
// and the raised reviewer reported to a foreign task's orchestrator.
//
// We substitute the session identity: `sessionIdentity` reads
// `CLAUDE_CODE_SESSION_ID`, and without the substitution the check would behave
// differently in a Claude Code session versus in CI.
const withSession = (id, fn) => {
  const was = process.env.CLAUDE_CODE_SESSION_ID;
  if (id === null) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    return fn();
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = was;
  }
};
const REVIEW_OWNER = 'sess-hozyain-zahoda';
const ownerWas = store.taskOwner(home, owned.id);
store.claimOwnership(home, owned.id, REVIEW_OWNER);
const gatedReview = withSession('sess-gost', () => {
  try {
    planReview(WS, { target: W1 });
    return '';
  } catch (e) {
    return e.message;
  }
});
check(
  ': a directory pickup into a foreign task — a refusal with the owner and both routes',
  gatedReview.includes(REVIEW_OWNER) &&
    gatedReview.includes('sess-gost') &&
    gatedReview.includes(`--task ${owned.id}`) &&
    gatedReview.includes('mailbox {claim: true}') &&
    gatedReview.includes(W1),
  gatedReview,
);
// : the same refusal with the real command. `fail()` isn't available to the scheduler —
// it's also called as a pure function — so the mark of an expected  refusal is carried
// by the `GateError` class, and the top-level `agents.js` catch doesn't print a stack.
// Checked in a separate process with a real binary: in the shared process there's no
// top-level catch at all, and there's nothing there to see the output's shape with.
const gateCli = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'promptobus.js'), 'review', W1], {
  encoding: 'utf8',
  cwd: WS,
  env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sess-gost', PATH: `${BIN}${path.delimiter}${PATH0}` },
});
const gateCliText = `${gateCli.stdout}${gateCli.stderr}`;
check(
  ": the owner gate's refusal arrives without a stack — this is a legitimate outcome, not a breakage",
  gateCli.status === 1 &&
    gateCliText.includes(REVIEW_OWNER) &&
    gateCliText.includes('mailbox {claim: true}') &&
    !/\n\s+at /.test(gateCliText) &&
    !/^Error:/m.test(gateCliText),
  `status=${gateCli.status} ${gateCliText}`,
);

// --- : an explicit --task with no journal — with the real command, without a stack ----------
//
// `planReview` checks `taskExists` itself and used to throw a bare `Error`. The
// stack-free shape is visible only in a separate CLI process — the same seam as  / .
const reviewCli = (args) => {
  const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'promptobus.js'), 'review', ...args], {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` },
  });
  return { status: r.status, text: `${r.stdout}${r.stderr}` };
};
const noStack = (run) => run.status === 1 && !/\n\s+at /.test(run.text) && !/^Error:/m.test(run.text);
const missingReviewPath = reviewCli([]);
check(
  ': review without a path is a plain refusal without a stack',
  noStack(missingReviewPath) && /repository path is required/.test(missingReviewPath.text),
  `status=${missingReviewPath.status} ${missingReviewPath.text}`,
);
const missingReviewTask = reviewCli([REPO, '--task', 'net-takoy-bl394', '--dry-run']);
check(
  ': review --task on a nonexistent task is printed without a stack',
  noStack(missingReviewTask) && /there is no task net-takoy-bl394/.test(missingReviewTask.text),
  `status=${missingReviewTask.status} ${missingReviewTask.text}`,
);

// --- : an explicit --task on a closed journal — the same shape as spawn -------
//
// `planReview` only looked at `taskExists`: a closed file sits there until prune, and
// review went on. The stack-free shape is visible only in a separate CLI process.
const DONE_REVIEW = 'bl-395-zakryta-t20260831-120000';
store.createTask(home, {
  id: DONE_REVIEW,
  title: 'closed task ',
  slug: 'bl-395-zakryta',
  stamp: 't20260831-120000',
});
store.closeTask(home, DONE_REVIEW);
const closedReviewThrow = expectThrow(() => planReview(WS, { target: REPO, task: DONE_REVIEW, dryRun: true }));
check(
  ': planReview on a closed task throws GateError',
  closedReviewThrow.threw &&
    closedReviewThrow.name === 'GateError' &&
    /task bl-395-zakryta-t20260831-120000 is closed/.test(closedReviewThrow.msg) &&
    /worktree/.test(closedReviewThrow.msg),
  `${closedReviewThrow.name}: ${closedReviewThrow.msg}`,
);
check(
  ': the refusal names --title, not "without --task it will open one itself"',
  /--title/.test(closedReviewThrow.msg) &&
    /just not this id/.test(closedReviewThrow.msg) &&
    !/will open a task itself/.test(closedReviewThrow.msg),
  closedReviewThrow.msg,
);
const closedReviewTask = reviewCli([REPO, '--task', DONE_REVIEW, '--dry-run']);
check(
  ': review --task on a closed task is printed without a stack',
  noStack(closedReviewTask) && /task bl-395-zakryta-t20260831-120000 is closed/.test(closedReviewTask.text),
  `status=${closedReviewTask.status} ${closedReviewTask.text}`,
);

// An explicit `--task` is entry by agreement, and the gate doesn't know about it: the
// same order as in spawn.
const invitedReview = withSession('sess-gost', () => planReview(WS, { target: W1, task: owned.id }));
check(
  ': an explicit --task passes through — the gate only applies to an implicit pickup',
  invitedReview.taskId === owned.id && store.addressOf(invitedReview.owner) === 'worker:pervyy',
  invitedReview.taskId,
);
// The legitimate  scenario is unaffected by the gate: one's own worker, one's own task,
// the owner is this session.
const ownReview = withSession(REVIEW_OWNER, () => planReview(WS, { target: W1 }));
check(
  ": one's own worktree of one's own task is picked up without --task, as before",
  ownReview.taskId === owned.id && ownReview.createNew === null,
  ownReview.taskId,
);
// There's no identity at all — nothing to compare against, the gate stays silent: the
// same promise as .
const anonReview = withSession(null, () => planReview(WS, { target: W1 }));
check(
  ": a session that hasn't declared an identity — prior behavior, not a refusal",
  anonReview.taskId === owned.id,
  anonReview.taskId,
);
store.claimOwnership(home, owned.id, ownerWas);

// --- : which task becomes current for a session ----------------------
//
// The binding is written by `review()`, not by the plan, so the check runs against a
// REAL run. `withSession` above is synchronous: it would restore the environment
// before the promise finishes.
const withSessionAsync = async (id, fn) => {
  const was = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    return await fn();
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = was;
  }
};
const BIND_SESS = 'sess-vedyot-zahod';
const ownerWasBind = store.taskOwner(home, owned.id);
store.claimOwnership(home, owned.id, BIND_SESS);
check(
  ': fixture — the session runs its own run, the binding sits on its task',
  store.boundTaskId(home, BIND_SESS) === owned.id,
  String(store.boundTaskId(home, BIND_SESS)),
);

// A task opened by a review does not steal the binding. Had it bound, `mailbox` with no
// argument would go read the review task's box while the main run's worker messages
// pile up unnoticed, and the next `promptobus spawn` would seat a worker there too. It
// used to get a loud "several active tasks" refusal; the resolve silently steering
// there is the same bug without a word, and  comes back with it.
const strayReview = await withSessionAsync(BIND_SESS, () =>
  capture(() => review(WS, { tool: TOOL, target: OWN, title: 'a review of an unrelated directory' })),
);
check(
  ': a review of a foreign directory does not steal the session binding',
  store.boundTaskId(home, BIND_SESS) === owned.id,
  `${store.boundTaskId(home, BIND_SESS)} · ${strayReview.split('\n')[0]}`,
);

// Picking up one's own task writes the binding: it's usually already its own there, but
// a neighboring `promptobus done`'s cleanup removes the file, and the pickup restores it.
rmSync(store.sessionFile(home, BIND_SESS), { force: true });
await withSessionAsync(BIND_SESS, () => capture(() => review(WS, { tool: TOOL, target: W1 })));
check(
  `: picking up one's own worker's task writes the binding`,
  store.boundTaskId(home, BIND_SESS) === owned.id,
  String(store.boundTaskId(home, BIND_SESS)),
);
store.claimOwnership(home, owned.id, ownerWasBind);

// There's no owner in any live journal — and that's also not a reason to warn while the
// base is computed from the local default branch.
const orphanNoTask = await capture(() =>
  review(WS, { target: W3, title: 'a review of a worktree without an owner', dryRun: true }),
);
check(
  'a worktree with no owner in the live journals: the base is computed, no warning',
  !/the target is a worktree/.test(orphanNoTask),
  orphanNoTask,
);
// Legitimate targets get no warning: the main clone and a worktree with its own owner.
const quietClone = await capture(() => review(WS, { target: OWN, task: owned.id, dryRun: true }));
const quietOwned = await capture(() => review(WS, { target: W1, task: owned.id, dryRun: true }));
check(
  'the main clone and a worktree with its own owner get no warning',
  !/the target is a worktree/.test(quietClone) && !/the target is a worktree/.test(quietOwned),
  `${/the target is a worktree/.test(quietClone)} · ${/the target is a worktree/.test(quietOwned)}`,
);

// An empty diff is exactly the case where the base is the first thing under suspicion
// ("why empty?"), and the exit comes before any printing of the base.
store.upsertParticipant(home, owned.id, worker('worker:tretiy', W3, 'a2a-tretiy', null, { baseSha: FORK }));
const emptyOut = await capture(() => review(WS, { target: W3, task: owned.id }));
check(
  'empty diff: the "no changes — nothing to review" message names the base',
  /nothing to review/.test(emptyOut) && emptyOut.includes(FORK),
  emptyOut,
);

// --- refusals -------------------------------------------------------------------

const OUT = path.join(SB, 'outside');
mkdirSync(OUT, { recursive: true });
g(OUT, 'init', '-b', 'main');
const outside = expectThrow(() => planReview(WS, { target: OUT, title: 'an unrelated directory' }));
check(
  'outside the workspace — a refusal, not a review without rules',
  outside.threw && /outside the workspace/.test(outside.msg),
  outside.msg,
);

// A group folder: a path inside the workspace, but with no .git of its own — the
// toplevel goes up to the workspace root. The refusal must name the specific clone,
// not lie about being "outside the workspace".
const GROUP = path.join(WS, 'repos', 'demo_team');
const group = expectThrow(() => planReview(WS, { target: GROUP, title: 'a group folder' }));
check(
  'a group folder — a refusal about the clone, not "outside the workspace"',
  group.threw && /clone not found/.test(group.msg) && !/outside the workspace/.test(group.msg),
  group.msg,
);

check(
  'standalone: the module review skill does not resolve — built-in finding format',
  plan.skill === null && plan.prompt.includes('[critical|major|minor]'),
);

// --- base at review time: the worker merged in the default branch ------------------
//
// A second piece of work on the same branch requires merging in the default branch,
// otherwise it sits on top of stale code. The recorded branch point then stays behind
// everything that arrived with the merge — and it doesn't stop being an ancestor of
// HEAD, so the `--is-ancestor` check doesn't see the swap. A live case: 63 files of
// someone else's already-accepted work instead of 7 of one's own.
writeFileSync(path.join(OWN, 'chuzhaya.txt'), 'foreign accepted work\n');
g(OWN, 'add', '.');
g(OWN, 'commit', '-m', 'foreign work, already accepted into main', '-q');
const MERGED = gOut(OWN, 'rev-parse', 'HEAD');
g(W1, 'merge', '--no-edit', '-q', 'main');
store.upsertParticipant(home, owned.id, worker('worker:pervyy', W1, 'a2a-pervyy', null, { baseSha: FORK }));

check(
  `fixture: someone else's already-accepted work lands in the worker's diff from the recorded point`,
  gOut(W1, 'diff', FORK, '--stat').includes('chuzhaya.txt'),
  gOut(W1, 'diff', FORK, '--stat'),
);

const merged = planReview(WS, { target: W1, task: owned.id });
check(
  ': the base is computed at review time, not taken from the record',
  merged.baseRef === MERGED,
  `${merged.baseRef} vs ${MERGED} (recorded ${FORK})`,
);
check(
  ": someone else's already-accepted work does not land in the diff, one's own remains",
  !merged.diff.includes('chuzhaya.txt') && merged.diff.includes('pervyy.txt'),
  merged.stat,
);
check(
  ': the divergence between the recorded and the computed base is named out loud',
  String(merged.baseLine).includes(MERGED) &&
    String(merged.baseLine).includes(FORK) &&
    /was left behind/.test(String(merged.baseLine)),
  String(merged.baseLine),
);

// --- guessed-base gate: looks at the source, not at the record's fields ----
//
// A record with a worktree but without baseSha used to fall through both former
// conditions: the owner is found, so the first is false; baseSha is empty, so the
// second is false too. The base was silently taken from the default branch. Here the
// clone has no local default branch at all — there's nowhere to compute the point
// from, and this is the only arrangement where the base remains a guess.
const NOLOCAL = path.join(WS, 'repos', 'demo_team', 'no-local-default');
mkdirSync(NOLOCAL, { recursive: true });
g(NOLOCAL, 'init', '-b', 'work');
writeFileSync(path.join(NOLOCAL, 'AGENTS.md'), 'Repository rules.\n');
g(NOLOCAL, 'add', '.');
g(NOLOCAL, 'commit', '-m', 'init', '-q');
g(NOLOCAL, 'update-ref', 'refs/remotes/origin/main', gOut(NOLOCAL, 'rev-parse', 'HEAD'));
const NLWT = path.join(NOLOCAL, '.claude', 'worktrees', 'a2a-bez-bazy');
g(NOLOCAL, 'worktree', 'add', '-q', '-b', 'worktree-a2a-bez-bazy', NLWT, 'work');
writeFileSync(path.join(NLWT, 'rabota.txt'), `worker's work\n`);
g(NLWT, 'add', '.');
g(NLWT, 'commit', '-m', 'work', '-q');
store.upsertParticipant(
  home,
  owned.id,
  store.participantRecord('worker:bezbazy', {
    repo: 'demo_team/no-local-default',
    repoAbs: NOLOCAL,
    worktree: NLWT,
    worktreeName: 'a2a-bez-bazy',
    branch: 'worktree-a2a-bez-bazy',
    name: 'Worker: no base (0826-1200, bezbazy)',
  }),
);

const noBase = planReview(WS, { target: NLWT, task: owned.id });
check(
  ': a record with a worktree and no baseSha gives a warning, not a calm line',
  (noBase.warnings ?? []).some(
    (w) => /the target is a worktree/.test(w) && /has no branch point/.test(w) && /--base/.test(w),
  ),
  (noBase.warnings ?? []).join(' | '),
);
check(
  ': the base is honestly named a guess by the default branch in this case',
  noBase.baseRef === 'origin/main' && /repository default branch/.test(String(noBase.baseLine)),
  String(noBase.baseLine),
);

// --- : one default-branch detector shared by spawn and review ------------------------
//
// There used to be two detectors, and they answered differently: spawn's own
// (now folded into the shared ladder in [standalone.ts](../src/standalone.ts))
// went `origin/HEAD` → `origin/master` → `origin/main`, review.js went
// `origin/HEAD` → local `main` → `master`. In a clone where
// `origin/HEAD` isn't set but both local `main` and `master` exist, the worker branched
// off `master`, while the reviewer computed the diff from `main` — and the
// orchestrator's work sitting on `master` went into the worker's diff, i.e. the  bug
// via a diverged guess.
const DUAL = path.join(WS, 'repos', 'demo_team', 'dual-default');
mkdirSync(DUAL, { recursive: true });
g(DUAL, 'init', '-b', 'master');
writeFileSync(path.join(DUAL, 'AGENTS.md'), 'Repository rules.\n');
g(DUAL, 'add', '.');
g(DUAL, 'commit', '-m', 'init', '-q');
const D0 = gOut(DUAL, 'rev-parse', 'HEAD');
// Both local branches are in place, origin/HEAD isn't set, and only master exists from
// origin: exactly the clone on which the detectors diverged.
g(DUAL, 'branch', 'main');
g(DUAL, 'update-ref', 'refs/remotes/origin/master', D0);
writeFileSync(path.join(DUAL, 'ork.txt'), 'orchestrator work on master\n');
g(DUAL, 'add', '.');
g(DUAL, 'commit', '-m', 'orchestrator work', '-q');
const D1 = gOut(DUAL, 'rev-parse', 'HEAD');
const DW = path.join(DUAL, '.claude', 'worktrees', 'a2a-dual');
g(DUAL, 'worktree', 'add', '-q', '-b', 'worktree-a2a-dual', DW, 'master');
writeFileSync(path.join(DW, 'rabota.txt'), `worker's work\n`);
g(DW, 'add', '.');
g(DW, 'commit', '-m', 'work', '-q');
// A record without baseSha (made by the previous CLI) is the only arrangement in which
// the base is computed from the default branch instead of taken from the record: it's
// this one that exposes the detector.
store.upsertParticipant(
  home,
  owned.id,
  store.participantRecord('worker:dual', {
    repo: 'demo_team/dual-default',
    repoAbs: DUAL,
    worktree: DW,
    worktreeName: 'a2a-dual',
    branch: 'worktree-a2a-dual',
    name: 'Worker: two default branches (0826-1200, dual)',
  }),
);
check(
  "fixture: spawn would have branched off master — that's how the shared detector chooses it",
  gOut(DUAL, 'rev-parse', 'master') === D1 && gOut(DUAL, 'rev-parse', 'main') === D0,
  `master=${gOut(DUAL, 'rev-parse', 'master')} main=${gOut(DUAL, 'rev-parse', 'main')}`,
);

// An untracked file with Cyrillic in its name — right here: git returns such a path
// octal-escaped by default, and the reviewer got a name in its prompt that doesn't
// exist on disk.
// english-authoring: input — non-ASCII file names prove that git paths reach the reviewer unescaped
const UNTRACKED_NOTE = 'новая заметка.txt';
const TRACKED_NOTE = 'закоммиченная заметка.txt';
// english-authoring: end
writeFileSync(path.join(DW, UNTRACKED_NOTE), 'a note\n');
// And a tracked one too — with the same name the bug reaches the diff body and the
// --stat summary, and the setting was only applied to one call out of three (review note).
writeFileSync(path.join(DW, TRACKED_NOTE), 'staged\n');
g(DW, 'add', TRACKED_NOTE);
g(DW, 'commit', '-m', 'a staged note', '-q');

const dual = planReview(WS, { target: DW, task: owned.id });
check(
  ': the reviewer computes the base from the same branch spawn branches off',
  dual.baseRef === D1 && /merge-base with master/.test(String(dual.baseLine)),
  String(dual.baseLine),
);
check(
  `: the orchestrator's work on master does not land in the worker's diff`,
  !dual.diff.includes('ork.txt') && dual.diff.includes('rabota.txt'),
  dual.stat,
);
check(
  `: untracked files go to the reviewer under their own names, not octal-escaped`,
  dual.untracked.includes(UNTRACKED_NOTE) && !dual.untracked.some((f) => /\\3\d\d/.test(f)),
  JSON.stringify(dual.untracked),
);
check(
  `: the same name also appears in the reviewer's prompt — it's what it will read`,
  dual.prompt.includes(UNTRACKED_NOTE),
  dual.prompt
    .split('\n')
    .filter((l) => l.includes(UNTRACKED_NOTE) || /\\3/.test(l))
    .join(' | '),
);
check(
  "review note: a tracked file's name is not escaped in the diff body or in the summary",
  dual.diff.includes(TRACKED_NOTE) &&
    dual.stat.includes(TRACKED_NOTE) &&
    !/\\3\d\d/.test(dual.diff) &&
    !/\\3\d\d/.test(dual.stat),
  `${dual.stat} | ${dual.diff
    .split('\n')
    .filter((l) => /^\+\+\+|^---/.test(l))
    .join(' ')}`,
);

// --- a computed base isn't always better than a recorded one (review note) -------------
//
// Freshness alone doesn't mean accuracy. Two branches where the merge-base is worse
// than the recorded point: a rewritten local default branch (during the development
// phase a commit goes straight into main, and amending while workers are live is
// legitimate) and a worker's branch that's already been merged.
const REB = path.join(WS, 'repos', 'demo_team', 'rebase-api');
mkdirSync(REB, { recursive: true });
g(REB, 'init', '-b', 'main');
writeFileSync(path.join(REB, 'AGENTS.md'), 'Repository rules.\n');
g(REB, 'add', '.');
g(REB, 'commit', '-m', 'init', '-q');
writeFileSync(path.join(REB, 'ork.txt'), 'orchestrator work\n');
g(REB, 'add', '.');
g(REB, 'commit', '-m', 'orchestrator work', '-q');
const R_FORK = gOut(REB, 'rev-parse', 'HEAD');
const RW = path.join(REB, '.claude', 'worktrees', 'a2a-reb');
g(REB, 'worktree', 'add', '-q', '-b', 'worktree-a2a-reb', RW, 'main');
writeFileSync(path.join(RW, 'rabota.txt'), `worker's work\n`);
g(RW, 'add', '.');
g(RW, 'commit', '-m', `worker's work`, '-q');
store.upsertParticipant(
  home,
  owned.id,
  store.participantRecord('worker:reb', {
    repo: 'demo_team/rebase-api',
    repoAbs: REB,
    worktree: RW,
    worktreeName: 'a2a-reb',
    branch: 'worktree-a2a-reb',
    baseSha: R_FORK,
    name: 'Worker: a rewritten base (0826-1200, reb)',
  }),
);
g(REB, 'commit', '--amend', '-q', '-m', 'orchestrator work, rewritten');

check(
  'fixture: the merge-base with the rewritten default branch moved back from the recorded point',
  gOut(RW, 'merge-base', 'main', 'HEAD') !== R_FORK,
  `${gOut(RW, 'merge-base', 'main', 'HEAD')} vs ${R_FORK}`,
);
const rewound = planReview(WS, { target: RW, task: owned.id });
check(
  'review note: the computed base is behind the recorded one — the recorded one is taken',
  rewound.baseRef === R_FORK,
  `${rewound.baseRef} vs ${R_FORK}`,
);
check(
  "review note: the orchestrator's work does not come back into the diff",
  !rewound.diff.includes('ork.txt') && rewound.diff.includes('rabota.txt'),
  rewound.stat,
);
check(
  'review note: dest names the rewind as already-merged, not rewritten',
  /work already merged/.test(String(rewound.baseLine)),
  String(rewound.baseLine),
);

// The worker's branch was merged into the default branch — the normal end of a run.
// The merge-base becomes equal to HEAD, and the diff would be empty: re-review after a
// merge would stop working.
const MRG = path.join(WS, 'repos', 'demo_team', 'merged-api');
mkdirSync(MRG, { recursive: true });
g(MRG, 'init', '-b', 'main');
writeFileSync(path.join(MRG, 'AGENTS.md'), 'Repository rules.\n');
g(MRG, 'add', '.');
g(MRG, 'commit', '-m', 'init', '-q');
const M_FORK = gOut(MRG, 'rev-parse', 'HEAD');
const MW = path.join(MRG, '.claude', 'worktrees', 'a2a-mrg');
g(MRG, 'worktree', 'add', '-q', '-b', 'worktree-a2a-mrg', MW, 'main');
writeFileSync(path.join(MW, 'sdelano.txt'), `worker's work\n`);
g(MW, 'add', '.');
g(MW, 'commit', '-m', `worker's work`, '-q');
g(MRG, 'merge', '--ff-only', '-q', 'worktree-a2a-mrg');
store.upsertParticipant(
  home,
  owned.id,
  store.participantRecord('worker:mrg', {
    repo: 'demo_team/merged-api',
    repoAbs: MRG,
    worktree: MW,
    worktreeName: 'a2a-mrg',
    branch: 'worktree-a2a-mrg',
    baseSha: M_FORK,
    name: 'Worker: a merged branch (0826-1200, mrg)',
  }),
);

check(
  `fixture: after the merge, the merge-base with the default branch equals the worker's HEAD`,
  gOut(MW, 'merge-base', 'main', 'HEAD') === gOut(MW, 'rev-parse', 'HEAD'),
);
const mergedBack = planReview(WS, { target: MW, task: owned.id });
check(
  'review note: a merged branch is reviewed from the recorded point instead of yielding an empty diff',
  mergedBack.baseRef === M_FORK && mergedBack.diff.includes('sdelano.txt'),
  `${mergedBack.baseRef} · ${mergedBack.stat}`,
);
check(
  'review note: the base line says the work is already merged',
  /work already merged/.test(String(mergedBack.baseLine)),
  String(mergedBack.baseLine),
);

// The same merged branch, but there's no branch point in the journal: the diff is
// honestly empty, and the command says why — "no changes — nothing to review" without
// an explanation would be a lie.
store.upsertParticipant(
  home,
  owned.id,
  store.participantRecord('worker:mrg', {
    repo: 'demo_team/merged-api',
    repoAbs: MRG,
    worktree: MW,
    worktreeName: 'a2a-mrg',
    branch: 'worktree-a2a-mrg',
    name: 'Worker: a merged branch (0826-1200, mrg)',
  }),
);
const mergedNoBase = planReview(WS, { target: MW, task: owned.id });
check(
  'review note: an empty diff on a merged branch is explained, not passed off as no work at all',
  (mergedNoBase.warnings ?? []).some((w) => /matches/.test(w) && /--base/.test(w)) ||
    /matches/.test(String(mergedNoBase.baseLine)),
  `${(mergedNoBase.warnings ?? []).join(' | ')} · ${mergedNoBase.baseLine}`,
);

// A fresh worktree where the worker hasn't committed anything yet: HEAD equals the
// default branch's tip and the recorded point at the same time. "work already merged"
// would be a lie here — nothing went into the default branch (review note).
const untouched = planReview(WS, { target: W3, task: owned.id });
check(
  `review note: for a worker with not a single commit, the base line does not promise merged work`,
  untouched.baseRef === FORK &&
    !/already merged/.test(String(untouched.baseLine)) &&
    /worktree branch point of worker:tretiy/.test(String(untouched.baseLine)),
  String(untouched.baseLine),
);
// PB-225 contract 1: the subject lists every file the REVIEWED address attached — name,
// type and time — not only the two schema-shaped records. Both reviewers of the 2026-09-16
// run reported "no mutation probe on record" while the probe transcript sat in this folder
// as an `evidence.md` the subject never named. The list is taken from the journal, which
// binds sender to artifact, so a file cannot be attached and stay invisible here.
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
const attachedPlan = planReview(WS, { target: W1, task: owned.id });
const evidenceLine =
  String(attachedPlan.prompt)
    .split('\n')
    .find((line) => line.startsWith('- ') && line.includes('evidence.md')) ?? '';
check(
  'PB-225: an attached evidence.md enters the subject with its name, its type and its time',
  evidenceLine.includes(path.join(store.filesDir(home, owned.id), 'evidence.md')) &&
    / — other — /.test(evidenceLine) &&
    /\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*$/.test(evidenceLine),
  evidenceLine || String(attachedPlan.prompt),
);
check(
  'PB-225: the two records keep their own type in that list, and their own blocks below it',
  /- .*gates-pervyy\.json — gate record — /.test(String(attachedPlan.prompt)) &&
    /Gate records attached to this task, read them/.test(String(attachedPlan.prompt)),
  String(attachedPlan.attachments?.files.map((a) => `${path.basename(a.path)}:${a.kind}`).join(' ')),
);
check(
  "PB-225: a file another address attached is not the reviewed address's evidence and is not listed",
  !/chuzhoe\.md/.test(String(attachedPlan.prompt)) && !/chuzhoe\.md/.test(String(attachedPlan.reReview)),
  String(attachedPlan.attachments?.files.map((a) => path.basename(a.path)).join(' ')),
);
check(
  'PB-225: the contract is quoted word for word, and the re-review carries the same list',
  String(attachedPlan.prompt).includes(ATTACHMENT_CONTRACT) &&
    String(attachedPlan.reReview).includes(ATTACHMENT_CONTRACT) &&
    String(attachedPlan.reReview).includes(path.join(store.filesDir(home, owned.id), 'evidence.md')),
  `prompt=${String(attachedPlan.prompt).includes(ATTACHMENT_CONTRACT)} reReview=${String(attachedPlan.reReview).includes(ATTACHMENT_CONTRACT)}`,
);
// An address that attached nothing is said so out loud: an omitted block reads as "nothing
// attached", which is the very report the contract exists to make impossible.
const emptyPlan = planReview(WS, { target: W3, task: owned.id });
check(
  'PB-225: an address with no attachments gets the whole list rather than a silent gap',
  new RegExp(`worker:tretiy attached nothing as of ${emptyPlan.snapshot.at}`).test(String(emptyPlan.prompt)) &&
    Array.isArray(emptyPlan.attachments?.files) &&
    emptyPlan.attachments.files.length === 0,
  JSON.stringify(emptyPlan.attachments),
);

// PB-225 round 1: the list is read at plan time, like the diff beside it. Present tense here
// promises a completeness the snapshot cannot have — a file attached a minute later is invisible
// to this round, and the reviewer that trusted "the whole list" files the same false major.
check(
  'PB-225: the list names the moment it was read, and what a later attachment needs',
  String(attachedPlan.prompt).includes(`attached these as of ${attachedPlan.snapshot.at}`) &&
    /attached after that moment reaches you only with a re-review/.test(String(attachedPlan.prompt)) &&
    String(attachedPlan.reReview).includes(`attached these as of ${attachedPlan.snapshot.at}`),
  String(attachedPlan.prompt)
    .split('\n')
    .find((l) => /attached these as of/.test(l)) ?? '',
);

// The order is the order of SENDING, and evidence.md was sent before gates-pervyy.json.
check(
  'PB-225: the list holds send order, oldest first',
  String(attachedPlan.prompt).indexOf('evidence.md — other') <
    String(attachedPlan.prompt).indexOf('gates-pervyy.json — gate record'),
  String(attachedPlan.attachments?.files.map((a) => path.basename(a.path)).join(' → ')),
);

// The third branch: the main clone is nobody's worktree, so no address is the reviewed one. An
// empty list there would be a lie — the subject says why there is none instead.
const noOwnerPlan = planReview(WS, { target: REPO, task: task.id });
check(
  'PB-225: a subject that is no participant worktree is told why there is no list, not given an empty one',
  /This subject is not a participant worktree/.test(String(noOwnerPlan.prompt)) &&
    noOwnerPlan.attachments === null &&
    !/attached nothing as of/.test(String(noOwnerPlan.prompt)),
  String(noOwnerPlan.attachments),
);

const SEAT_WT = path.join(REPO, '.claude', 'worktrees', 'a2a-seat');
g(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-seat', SEAT_WT, 'main');
const seatTask = store.createTask(home, { id: 'pb250-seat', title: 'approver seat' });
store.upsertParticipant(
  home,
  seatTask.id,
  store.participantRecord('worker:seat', {
    repo: 'demo_team/orders-api',
    repoAbs: REPO,
    worktree: SEAT_WT,
    branch: 'worktree-a2a-seat',
  }),
);
store.upsertParticipant(
  home,
  seatTask.id,
  store.participantRecord('approver:seat', {
    repo: 'demo_team/orders-api',
    repoAbs: SEAT_WT,
    started: '2026-09-25T12:00:00.000Z',
  }),
);
const seatEvidence = path.join(SB, 'approver-evidence.md');
writeFileSync(seatEvidence, 'approver probe\n');
store.sendMessage(home, seatTask.id, {
  from: 'approver:seat',
  to: 'orchestrator',
  type: 'artifact',
  body: 'probe',
  artifactPath: seatEvidence,
});
const workerSeatFile = path.join(SB, 'worker-seat.md');
writeFileSync(workerSeatFile, 'worker probe\n');
store.sendMessage(home, seatTask.id, {
  from: 'worker:seat',
  to: 'orchestrator',
  type: 'artifact',
  body: 'worker',
  artifactPath: workerSeatFile,
});
const seatPlan = planReview(WS, { target: REPO, task: seatTask.id });
check(
  'PB-250: a clone-root subject lists the one approver attachments by name, type and time',
  seatPlan.reviewedAddress === 'approver:seat' &&
    seatPlan.attachmentSeat?.kind === 'one' &&
    /This subject selects approver:seat as its recorded approver/.test(String(seatPlan.prompt)) &&
    /approver:seat attached these as of/.test(String(seatPlan.prompt)) &&
    /approver-evidence\.md — other — /.test(String(seatPlan.prompt)) &&
    String(seatPlan.reReview).includes('approver-evidence.md') &&
    !/worker-seat\.md/.test(String(seatPlan.prompt)),
  String(seatPlan.prompt)
    .split('\n')
    .find((line) => line.includes('approver-evidence')) ?? String(seatPlan.reviewedAddress),
);
const workerSeatPlan = planReview(WS, { target: SEAT_WT, task: seatTask.id });
check(
  'PB-250: a worker worktree stays that worker list when an approver recorded the same path',
  workerSeatPlan.reviewedAddress === 'worker:seat' &&
    workerSeatPlan.attachmentSeat === null &&
    /worker:seat attached these as of/.test(String(workerSeatPlan.prompt)) &&
    /The approver approver:seat recorded this worktree/.test(String(workerSeatPlan.prompt)) &&
    /approver:seat attached these as of/.test(String(workerSeatPlan.prompt)) &&
    /approver-evidence\.md — other — /.test(String(workerSeatPlan.prompt)) &&
    String(workerSeatPlan.prompt).indexOf('worker:seat attached these') <
      String(workerSeatPlan.prompt).indexOf('The approver approver:seat recorded this worktree') &&
    !/one approver whose recorded repository/.test(String(workerSeatPlan.prompt)),
  String(workerSeatPlan.prompt)
    .split('\n')
    .find((line) => line.includes('recorded this worktree')) ?? String(workerSeatPlan.reviewedAddress),
);
store.upsertParticipant(
  home,
  seatTask.id,
  store.participantRecord('approver:later', {
    repo: 'demo_team/orders-api',
    repoAbs: SEAT_WT,
    started: '2026-09-25T18:00:00.000Z',
  }),
);
const laterEvidence = path.join(SB, 'later-evidence.md');
writeFileSync(laterEvidence, 'later probe\n');
store.sendMessage(home, seatTask.id, {
  from: 'approver:later',
  to: 'orchestrator',
  type: 'artifact',
  body: 'later',
  artifactPath: laterEvidence,
});
const latestPlan = planReview(WS, { target: REPO, task: seatTask.id });
check(
  'PB-250: several approvers at one clone root take the latest lift and name the others',
  latestPlan.reviewedAddress === 'approver:later' &&
    latestPlan.attachmentSeat?.kind === 'latest' &&
    /the latest lifted/.test(String(latestPlan.prompt)) &&
    /approver:seat \(started 2026-09-25T12:00:00.000Z\)/.test(String(latestPlan.prompt)) &&
    /later-evidence\.md — other — /.test(String(latestPlan.prompt)) &&
    !/approver-evidence\.md/.test(String(latestPlan.prompt)),
  String(latestPlan.attachmentSeat?.detail),
);
const besideLatest = planReview(WS, { target: SEAT_WT, task: seatTask.id });
check(
  'PB-250: a worktree subject lists the latest approver after the worker list',
  besideLatest.reviewedAddress === 'worker:seat' &&
    besideLatest.approverBeside?.kind === 'latest' &&
    /worker:seat attached these as of/.test(String(besideLatest.prompt)) &&
    /The approver list is approver:later, the latest lifted/.test(String(besideLatest.prompt)) &&
    /later-evidence\.md — other — /.test(String(besideLatest.prompt)) &&
    !/approver-evidence\.md/.test(String(besideLatest.prompt)) &&
    String(besideLatest.prompt).indexOf('worker:seat attached these') <
      String(besideLatest.prompt).indexOf('The approver list is approver:later'),
  String(besideLatest.approverBeside?.detail),
);
const tieTask = store.createTask(home, { id: 'pb250-tie', title: 'approver tie' });
store.upsertParticipant(
  home,
  tieTask.id,
  store.participantRecord('worker:tie', {
    repo: 'demo_team/orders-api',
    repoAbs: REPO,
    worktree: SEAT_WT,
    branch: 'worktree-a2a-seat',
  }),
);
const tieWorkerFile = path.join(SB, 'tie-worker.md');
writeFileSync(tieWorkerFile, 'worker tie\n');
store.sendMessage(home, tieTask.id, {
  from: 'worker:tie',
  to: 'orchestrator',
  type: 'artifact',
  body: 'worker',
  artifactPath: tieWorkerFile,
});
for (const slug of ['one', 'two']) {
  store.upsertParticipant(
    home,
    tieTask.id,
    store.participantRecord(`approver:${slug}`, {
      repo: 'demo_team/orders-api',
      repoAbs: SEAT_WT,
      started: '2026-09-25T12:00:00.000Z',
    }),
  );
}
const tiePlan = planReview(WS, { target: REPO, task: tieTask.id });
check(
  'PB-250: a tie between approvers at one clone root does not pick a reviewed address',
  tiePlan.attachmentSeat?.kind === 'several' &&
    tiePlan.attachments === null &&
    tiePlan.reviewedAddress === null &&
    /does not pick a reviewed address/.test(String(tiePlan.prompt)) &&
    /approver:one \(started/.test(String(tiePlan.prompt)) &&
    /approver:two \(started/.test(String(tiePlan.prompt)) &&
    !/This subject is not a participant worktree/.test(String(tiePlan.prompt)),
  String(tiePlan.prompt)
    .split('\n')
    .find((line) => /approvers lifted/.test(line)) ?? '',
);
const tieWt = planReview(WS, { target: SEAT_WT, task: tieTask.id });
check(
  "PB-250: a tie at the worktree builds no approver list and keeps the worker's",
  tieWt.reviewedAddress === 'worker:tie' &&
    tieWt.approverBeside?.kind === 'several' &&
    tieWt.approverFiles === null &&
    /no approver attachment list is built/.test(String(tieWt.prompt)) &&
    /worker:tie attached these as of/.test(String(tieWt.prompt)) &&
    /tie-worker\.md — other — /.test(String(tieWt.prompt)),
  String(tieWt.approverBeside?.detail),
);
const bareTask = store.createTask(home, { id: 'pb250-bare', title: 'approver without started' });
store.upsertParticipant(
  home,
  bareTask.id,
  store.participantRecord('worker:bare', {
    repo: 'demo_team/orders-api',
    repoAbs: REPO,
    worktree: SEAT_WT,
    branch: 'worktree-a2a-seat',
  }),
);
const bareWorkerFile = path.join(SB, 'bare-worker.md');
writeFileSync(bareWorkerFile, 'worker bare\n');
store.sendMessage(home, bareTask.id, {
  from: 'worker:bare',
  to: 'orchestrator',
  type: 'artifact',
  body: 'worker',
  artifactPath: bareWorkerFile,
});
store.upsertParticipant(
  home,
  bareTask.id,
  store.participantRecord('approver:stamped', {
    repo: 'demo_team/orders-api',
    repoAbs: SEAT_WT,
    started: '2026-09-25T12:00:00.000Z',
  }),
);
store.upsertParticipant(
  home,
  bareTask.id,
  store.participantRecord('approver:bare', {
    repo: 'demo_team/orders-api',
    repoAbs: SEAT_WT,
  }),
);
const barePlan = planReview(WS, { target: REPO, task: bareTask.id });
check(
  'PB-250: an approver with no started stamp does not take the seat',
  barePlan.attachmentSeat?.kind === 'several' &&
    barePlan.attachments === null &&
    barePlan.reviewedAddress === null &&
    /approver:bare/.test(String(barePlan.prompt)) &&
    /approver:stamped \(started/.test(String(barePlan.prompt)) &&
    /does not pick a reviewed address/.test(String(barePlan.prompt)),
  String(barePlan.attachmentSeat?.detail),
);
const bareWt = planReview(WS, { target: SEAT_WT, task: bareTask.id });
check(
  'PB-250: a missing started stamp at the worktree builds no approver list',
  bareWt.reviewedAddress === 'worker:bare' &&
    bareWt.approverBeside?.kind === 'several' &&
    bareWt.approverFiles === null &&
    /no approver attachment list is built/.test(String(bareWt.prompt)) &&
    /worker:bare attached these as of/.test(String(bareWt.prompt)) &&
    /bare-worker\.md — other — /.test(String(bareWt.prompt)),
  String(bareWt.approverBeside?.detail),
);
const quietTask = store.createTask(home, { id: 'pb250-quiet', title: 'approver attached nothing' });
store.upsertParticipant(
  home,
  quietTask.id,
  store.participantRecord('worker:quiet', {
    repo: 'demo_team/orders-api',
    repoAbs: REPO,
    worktree: SEAT_WT,
    branch: 'worktree-a2a-seat',
  }),
);
const quietWorkerFile = path.join(SB, 'quiet-worker.md');
writeFileSync(quietWorkerFile, 'worker quiet\n');
store.sendMessage(home, quietTask.id, {
  from: 'worker:quiet',
  to: 'orchestrator',
  type: 'artifact',
  body: 'worker',
  artifactPath: quietWorkerFile,
});
store.upsertParticipant(
  home,
  quietTask.id,
  store.participantRecord('approver:quiet', {
    repo: 'demo_team/orders-api',
    repoAbs: SEAT_WT,
    started: '2026-09-25T12:00:00.000Z',
  }),
);
const quietPlan = planReview(WS, { target: SEAT_WT, task: quietTask.id });
check(
  'PB-250: a worktree approver that attached nothing says so',
  quietPlan.reviewedAddress === 'worker:quiet' &&
    quietPlan.approverBeside?.kind === 'one' &&
    /worker:quiet attached these as of/.test(String(quietPlan.prompt)) &&
    /approver:quiet attached nothing as of/.test(String(quietPlan.prompt)) &&
    /whole approver list/.test(String(quietPlan.prompt)) &&
    String(quietPlan.prompt).indexOf('worker:quiet attached these') <
      String(quietPlan.prompt).indexOf('approver:quiet attached nothing'),
  String(quietPlan.prompt)
    .split('\n')
    .find((line) => line.includes('whole approver list')) ?? '',
);

// An artifact record that cannot be read drops its file out of the list. Silently is the one way
// it must not go: the message is in the journal, the file may be on disk, and a short list that
// says nothing is the defect PB-225 exists against, one layer down.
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
// Two of the reviewed address's records break and one of ANOTHER address's does: with only one
// broken the scoping check would pass for a list that never scoped at all. `gates-pervyy.json`
// is one of the two because the gate block reads the folder and will still name it.
for (const f of [brokenArtifactFile, gatesArtifactFile, foreignArtifactFile]) writeFileSync(f, '{ not json\n');
const brokenPlan = planReview(WS, { target: W1, task: owned.id });
check(
  'PB-225: an unreadable artifact record makes the list short OUT LOUD, not silently',
  /artifact record\(s\) of that address could not be read, so the list may be short/.test(String(brokenPlan.prompt)) &&
    !/evidence\.md/.test(String(brokenPlan.prompt)),
  JSON.stringify(brokenPlan.attachments?.broken),
);
// Another address's unreadable record is not a gap in THIS list: the subject is one address.
check(
  'PB-225: the short-list warning is scoped to the reviewed address',
  brokenPlan.attachments.broken.length === 2 &&
    brokenPlan.attachments.broken.every((n) =>
      [brokenArtifactFile, gatesArtifactFile].some((f) => n.includes(path.basename(f, '.json'))),
    ) &&
    !brokenPlan.attachments.broken.some((n) => n.includes(path.basename(foreignArtifactFile, '.json'))),
  JSON.stringify(brokenPlan.attachments?.broken),
);
// The FIRST read of a corrupt record moves it into `broken/artifacts` and only then throws, so
// the store's own note exists once — and any ordinary call spends it before the next review.
check(
  'PB-225: the corrupt record is set aside by the first read, which is why the note is spent',
  ![brokenArtifactFile, gatesArtifactFile].some(existsSync) &&
    [brokenArtifactFile, gatesArtifactFile].every((f) => existsSync(attic(f))),
  `in place: ${[brokenArtifactFile, gatesArtifactFile].filter(existsSync).length}`,
);
const brokenAgain = planReview(WS, { target: W1, task: owned.id });
check(
  'PB-225: a record already set aside is still counted, and by the journal rather than by the note',
  /artifact record\(s\) of that address could not be read, so the list may be short/.test(String(brokenAgain.prompt)) &&
    brokenAgain.attachments.broken.length === 2 &&
    brokenAgain.attachments.broken.some((n) => n.includes(path.basename(brokenArtifactFile, '.json'))),
  JSON.stringify(brokenAgain.attachments?.broken),
);
// The reviewer's own diagnostic: the gate block reads the files FOLDER and the attachment list
// reads the JOURNAL, so an unreadable record makes the two blocks name different sets.
check(
  'PB-225: blocks that disagree are named, not left for the reviewer to notice',
  brokenAgain.gateRecords.some((f) => path.basename(f) === 'gates-pervyy.json') &&
    /Gate records attached to this task/.test(String(brokenAgain.prompt)) &&
    !/- .*gates-pervyy\.json — gate record/.test(String(brokenAgain.prompt)) &&
    /the list may be short/.test(String(brokenAgain.prompt)),
  JSON.stringify(brokenAgain.gateRecords.map((f) => path.basename(f))),
);
// Put the records back where the store looks and take the isolated copies with them: a record
// lives in one place or the other, never both, and the fixture must leave a state the store makes.
writeFileSync(brokenArtifactFile, brokenArtifactBody);
writeFileSync(gatesArtifactFile, gatesArtifactBody);
writeFileSync(foreignArtifactFile, foreignArtifactBody);
for (const f of [brokenArtifactFile, gatesArtifactFile, foreignArtifactFile]) rmSync(attic(f), { force: true });
check(
  'PB-225: with the record readable again the file is back in the list',
  /evidence\.md — other — /.test(String(planReview(WS, { target: W1, task: owned.id }).prompt)),
  'restored',
);

// The third branch, and the only one a CLOSED piece takes: after a sweep the record, the link in
// the files folder and the blob leave together, so nothing is missing and a warning would be a
// lie. 03-cli § Review calls it silent on purpose, and a contract nobody checks is not one.
rmSync(brokenArtifactFile);
const sweptPlan = planReview(WS, { target: W1, task: owned.id });
check(
  'PB-225: a record gone from BOTH places is a swept piece — no line, and no warning either',
  !/evidence\.md/.test(String(sweptPlan.prompt)) &&
    !/the list may be short/.test(String(sweptPlan.prompt)) &&
    sweptPlan.attachments.broken.length === 0 &&
    /- .*gates-pervyy\.json — gate record/.test(String(sweptPlan.prompt)),
  JSON.stringify(sweptPlan.attachments?.broken),
);
writeFileSync(brokenArtifactFile, brokenArtifactBody);

// The id travels from the journal, which is read as raw JSON with nobody checking its grammar,
// into a PATH under `broken/artifacts`. That is the shape `safeRecord` exists against, and the
// journal is the one place a hand-written record reaches without passing the schema.
const messageDir = path.join(store.taskDir(home, owned.id), 'messages');
// The sender is taken from the reviewed address's OWN artifact message: cloned from any message
// in the folder, the forgery lands outside this list and the check passes for the wrong reason.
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
// The file the traversal would reach, so the check fails on a missing guard rather than on a
// missing file: `broken/artifacts` + four levels up is the store home itself.
const escapeTarget = path.join(home, 'evil.json');
writeFileSync(escapeTarget, '{"schemaVersion":1}\n');
const forgedPlan = planReview(WS, { target: W1, task: owned.id });
check(
  'PB-225: an artifact id that is no record id becomes no path, and no line',
  !/evil/.test(String(forgedPlan.prompt)) && forgedPlan.attachments.broken.length === 0,
  JSON.stringify(forgedPlan.attachments?.broken),
);
rmSync(forgedMessage);
rmSync(escapeTarget);

// owned.id was kept active: the diff-base checks name it with an explicit `--task`, and
// a closed journal is now a refusal, not a fixture.
store.closeTask(home, owned.id);

// --- : the participant is written BEFORE claude launches ------------------------
//
// `fail()` terminates the process, so the refusal branch runs separately. The new task
// has already received a diff and configs; after a failed launch it should keep a
// reviewer record with no fabricated session, and the refusal should name the orphan
// and the exact cleanup.
const FAIL_TITLE = 'a review that did not come up';
claudeFails();
const failed = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(reviewUrl)});\n` +
      `await m.review(${JSON.stringify(WS)}, ${JSON.stringify({ target: FRESH, title: FAIL_TITLE })});`,
  ],
  { encoding: 'utf8', env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const failText = `${failed.stdout}${failed.stderr}`;
const orphanTask = store.activeTasks(home).find((t) => t.title === FAIL_TITLE);
const orphanReviewer = store.participantOf(orphanTask, 'reviewer:fresh-api');
const failedReviewer = orphanReviewer?.metadata;
check(
  ': a failed launch refuses instead of staying silent',
  failed.status === 1 && /claude --bg exited with code 1/.test(failText),
  `status=${failed.status} ${failText}`,
);
check(
  ': the participant is recorded before launch and the session is not fabricated',
  !!failedReviewer &&
    failedReviewer.repo === 'repos/demo_team/fresh-api' &&
    failedReviewer.repoAbs === realpathSync(FRESH) &&
    failedReviewer.name?.startsWith('Review: ') &&
    boundSessionOf(orphanReviewer) === null &&
    !Object.hasOwn(failedReviewer, 'sessionId'),
  JSON.stringify(failedReviewer),
);
// review() itself sets the mark, not the test: without it a repeat of the command would
// take this record for a live reviewer and send the diff into a mailbox behind which
// there's nobody.
check(
  ': a record from a failed launch is marked pending',
  failedReviewer?.pending === true,
  JSON.stringify(failedReviewer),
);
check(
  ": the orphan task's diff and configs are kept for diagnostics",
  !!orphanTask &&
    existsSync(path.join(store.filesDir(home, orphanTask.id), 'review-fresh-api.diff')) &&
    existsSync(path.join(store.workersDir(home, orphanTask.id), 'reviewer-fresh-api.settings.json')) &&
    existsSync(path.join(store.workersDir(home, orphanTask.id), 'reviewer-fresh-api.mcp.json')),
  String(orphanTask?.id),
);
check(
  ': the refusal names the orphan and a ready-made close command',
  !!orphanTask &&
    /active orphan task/.test(failText) &&
    failText.includes('repeating review <path> without --task will skip this orphan') &&
    failText.includes(orphanTask.id) &&
    failText.includes(`promptobus done --task ${orphanTask.id}`),
  failText,
);
if (orphanTask) store.closeTask(home, orphanTask.id);

// --- : the gate comes before opening the task and before raising the session ----------
//
// Checked through `review()`, not `planReview()`: it's specifically `review()` that
// opens the task. The gate itself doesn't call `fail()` — it throws from `planReview`,
// and the subprocess returns the exit code through an explicit catch. A separate
// process is needed not for the refusal but for its mutation: with the gate removed,
// this call reaches `claude --bg` and from there `fail()`, which carries the process
// away past the verdict summary — meaning in the shared process the check couldn't fail
// red honestly. The process's directory is a clone, the task name is given: without
// the gate, the call would open a task by the current directory exactly the way it
// happened on 2026-08-27.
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
check(
  ': a call with no path from a clone directory refuses before anything else',
  gated.status === 1 && /repository path is required/.test(gateText),
  `status=${gated.status} ${gateText}`,
);
check(
  ': no task is opened by the current directory',
  store.activeTasks(home).length === activeBefore && !store.activeTasks(home).some((t) => t.title === GATE_TITLE),
  String(store.activeTasks(home).length),
);

// The plan's refusal is printed and exited by the COMMAND: the plan only returns it as
// a field. Same trick, same reason — what's checked is `fail()`'s home, not the
// refusal's text, and it can only be seen by the process's exit code. Were
// `fail(plan.refusal)` to vanish from the start of `review()`, the command would carry
// on down the refusal-plan path and crash with a TypeError on `plan.warnings`: same
// exit code, different message, so both are checked.
const refused = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(reviewUrl)});\n` +
      `await m.review(${JSON.stringify(WS)}, ${JSON.stringify({ target: NOT_A_REPO })});`,
  ],
  { encoding: 'utf8', cwd: REPO, env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const refusedText = `${refused.stdout}${refused.stderr}`;
check(
  ": the plan's refusal is printed and exited by the command, not by the plan",
  refused.status === 1 &&
    refusedText.includes(`${NOT_A_REPO}: not a git repository`) &&
    !/TypeError|plan\.warnings/.test(refusedText),
  `status=${refused.status} ${refusedText}`,
);

// --- /: the reviewer is raised with the binary the resolve named ----
//
// A directory with a SECOND stand-in `claude` outside PATH: spawning the reviewer must
// take the path from the resolve, not the name from PATH. Otherwise the "search known
// locations" fix would have reached the worker and silently not reached the reviewer.
const ALT = path.join(SB, 'alt-bin');
const ALT_ARGV = path.join(SB, 'alt-argv.txt');
// This binary raises the session, while the `claude agents` list is asked from the one
// on PATH: the second fake sets the same raise mark, otherwise the raise check would
// declare the reviewer not raised on correct code.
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
check(
  `: the reviewer was raised by the binary from the resolve, not the same-named one from PATH`,
  existsSync(ALT_ARGV) && readFileSync(ALT_ARGV, 'utf8').includes('--bg'),
  String(existsSync(ALT_ARGV)),
);
check(
  `: the reviewer's binary found outside PATH is named in the output`,
  altOut.includes(ALT),
  altOut
    .split('\n')
    .filter((l) => /claude/.test(l))
    .join(' | '),
);

const reviewHost = hostOf(WS);
check(
  ': reviewer lift line records launch provenance',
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
  altOut
    .split('\n')
    .filter((l) => /promptobus copy:/.test(l))
    .join(' | '),
);

// A version refusal carries the process away through fail() — a separate process, the
// same trick as the required-path gate below.
const oldTask = store.createTask(home, { id: 't20260828-124600', title: 'a review on an old binary' });
const oldRun = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(reviewUrl)});
` +
      `await m.review(${JSON.stringify(WS)}, ${JSON.stringify({
        target: REPO,
        task: oldTask.id,
        tool: { ok: false, found: true, reason: 'Claude Code: found version 2.1.100, need 2.1.169 or newer' },
      })});`,
  ],
  { encoding: 'utf8', cwd: SB, env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const oldText = `${oldRun.stdout}${oldRun.stderr}`;
check(
  ': a review on an old binary refuses with both versions named',
  oldRun.status === 1 && /2\.1\.100/.test(oldText) && /2\.1\.169/.test(oldText),
  `status=${oldRun.status} ${oldText}`,
);
check(
  `: a version refusal for the reviewer does not write to the journal`,
  !store.readTask(home, oldTask.id).participants.some((p) => String(store.addressOf(p)).startsWith('reviewer:')),
  JSON.stringify(store.readTask(home, oldTask.id).participants),
);

// The same refusal when review resolves the binary itself. A `tool` seam that already
// carries the version would pass with the read deleted.
const ULTRA_REVIEW_BIN = path.join(SB, 'ultra-review-bin');
stubCommand(
  ULTRA_REVIEW_BIN,
  'claude',
  `const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.0.0 (Claude Code)\\n'); process.exit(0); }
process.stdout.write('[]');
process.exit(0);`,
);
const ultraReviewTask = store.createTask(home, { id: 't20260828-170100', title: 'an ultracode review without a seam' });
const ultraReviewEnv = { ...process.env, PATH: `${ULTRA_REVIEW_BIN}${path.delimiter}${PATH0}` };
ownedServiceFixture(ultraReviewEnv);
const ultraReview = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(reviewUrl)});\n` +
      `await m.review(${JSON.stringify(WS)}, ${JSON.stringify({
        target: REPO,
        task: ultraReviewTask.id,
        effort: 'ultracode',
      })});`,
  ],
  {
    encoding: 'utf8',
    cwd: SB,
    env: ultraReviewEnv,
  },
);
const ultraReviewText = `${ultraReview.stdout}${ultraReview.stderr}`;
check(
  ': a review without a tool seam refuses unsupported managed hook capability',
  ultraReview.status === 1 &&
    ultraReviewText.includes('2.0.0') &&
    ultraReviewText.includes('Claude Code >=2.1.295') &&
    !/DEFAULT effort/.test(ultraReviewText),
  `status=${ultraReview.status} ${ultraReviewText}`,
);

// --- : on a re-review the MCP set isn't announced -----------------------------
//
// The line describes what GOES to a participant. On a re-review no new session is
// raised, and `mcpConfigPath` isn't even rewritten — the live reviewer works with the
// old config, and the line would describe a set that doesn't exist. Its own task: an
// extra re-review would shift the mailbox counters of neighboring checks.
const reuseTask = store.createTask(home, { id: 't20260828-130000', title: 'a re-review and the MCP set' });
const REUSE_SESSION = 'Review: a re-review and the MCP set (0828-1300)';
store.upsertParticipant(
  home,
  reuseTask.id,
  store.participantRecord('reviewer:orders-api', {
    repo: 'demo_team/orders-api',
    name: REUSE_SESSION,
    session: 'cafe12',
  }),
);
claudeSays(JSON.stringify([{ id: 'cafe12', name: REUSE_SESSION, state: 'working', pid: 4242 }]));
const reuseRun = await capture(() => review(WS, { target: REPO, task: reuseTask.id }));
check(
  ': on a re-review the line about the MCP set is not printed',
  /already on the bus/.test(reuseRun) && !/MCP the reviewer/.test(reuseRun),
  reuseRun
    .split('\n')
    .filter((l) => /MCP|on the bus/.test(l))
    .join(' | '),
);
claudeSays('[]');

// Exceed the default spawn buffer with real untracked files. Windows keeps short paths;
// POSIX uses longer basenames to reach the same payload with fewer filesystem entries.
const FLOOD = path.join(WS, 'repos', 'demo_team', 'flood-api');
const FLOOD_DIR = path.join(FLOOD, 'd'.repeat(30));
mkdirSync(FLOOD_DIR, { recursive: true });
g(FLOOD, 'init', '-b', 'master');
writeFileSync(path.join(FLOOD, 'AGENTS.md'), 'Repository rules.\n');
g(FLOOD, 'add', 'AGENTS.md');
g(FLOOD, 'commit', '-m', 'init', '-q');
g(FLOOD, 'update-ref', 'refs/remotes/origin/master', gOut(FLOOD, 'rev-parse', 'HEAD'));
const floodPrefix = 'f'.repeat(process.platform === 'win32' ? 50 : 210);
const floodBytes = 1_274_000;
const rowBytes = Buffer.byteLength(`${path.basename(FLOOD_DIR)}/${floodPrefix}000000.txt\n`);
const FLOOD_N = Math.ceil(floodBytes / rowBytes);
for (let i = 0; i < FLOOD_N; i += 1) {
  writeFileSync(path.join(FLOOD_DIR, `${floodPrefix}${String(i).padStart(6, '0')}.txt`), '');
}
// : the diff's name is chosen by the record, and the prompt is assembled by the plan
// before it — meaning the plan must be reassembled against the path that actually
// landed on disk. Its own task: raising a reviewer would shift the mailbox counters of
// neighboring checks.
const writtenTask = store.createTask(home, { id: 't20260829-113000', title: 'a review and a written diff' });
let writtenPlan = null;
await capture(async () => {
  writtenPlan = await review(WS, { tool: TOOL, target: REPO, task: writtenTask.id });
});
check(
  ': the prompt names the diff file that landed on disk, and it holds the same diff',
  !!writtenPlan &&
    writtenPlan.prompt.includes(writtenPlan.diffPath) &&
    existsSync(writtenPlan.diffPath) &&
    readFileSync(writtenPlan.diffPath, 'utf8') === writtenPlan.diff,
  String(writtenPlan && writtenPlan.diffPath),
);
check(
  ': the re-review message names the same file',
  !!writtenPlan && writtenPlan.reReview.includes(writtenPlan.diffPath),
  String(writtenPlan && writtenPlan.diffPath),
);
store.closeTask(home, writtenTask.id);

const floodTask = store.createTask(home, { id: 't20260829-120000', title: 'a review of a clone with a long listing' });
const flood = planReview(WS, { target: FLOOD, task: floodTask.id });
const untrackedBytes = flood.untracked.reduce((size, file) => size + Buffer.byteLength(file) + 1, 0);
check(
  ': an untracked-file list longer than a megabyte does not crash the command',
  flood.untracked.length === FLOOD_N && untrackedBytes >= floodBytes,
  `${flood.untracked.length} of ${FLOOD_N}, ${untrackedBytes} bytes`,
);
store.closeTask(home, floodTask.id);

// A failed git spawn must stay a legal no-base outcome. In particular, the
// current-branch probe in detectBase cannot read stdout after the shared gitIn
// helper reports ENOENT/EACCES, because Node returns no stdout for that failure.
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
let detectBaseError = null;
let detectBaseResult = null;
try {
  detectBaseResult = reviewProbe.detectBase('/unavailable');
} catch (e) {
  detectBaseError = e;
}
check(
  ': a git spawn error in detectBase is a refusal, not a stdout TypeError',
  detectBaseError === null && detectBaseResult === null,
  detectBaseError?.message ?? String(detectBaseResult),
);

// PB-201: the record is RESOLVED for the reviewer, not described to it. The files folder
// holds every worker's attachments and every review round's — "a JSON file in the diff's
// directory" is not an address, and the result that names the right one goes to the
// orchestrator alone (review note).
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
check(
  'PB-201: every attached record is resolved to an absolute path, and nothing else in the folder is',
  gatePlan.gateRecords.length === 3 &&
    gatePlan.gateRecords.every((f) => path.isAbsolute(f) && path.dirname(f) === gateDir) &&
    gatePlan.gateRecords.some((f) => path.basename(f) === 'gates-pb-guard.json') &&
    gatePlan.gateRecords.some((f) => path.basename(f) === 'gates-pb-prompts-2.json') &&
    !gatePlan.gateRecords.some((f) => /brief/.test(f)),
  JSON.stringify(gatePlan.gateRecords.map((f) => path.basename(f))),
);
check(
  'PB-201: the paths reach BOTH prompts — the first one and the re-review',
  gatePlan.gateRecords.every((f) => gatePlan.prompt.includes(f)) &&
    gatePlan.gateRecords.every((f) => gatePlan.reReview.includes(f)),
  `prompt=${gatePlan.gateRecords.filter((f) => gatePlan.prompt.includes(f)).length} reReview=${gatePlan.gateRecords.filter((f) => gatePlan.reReview.includes(f)).length}`,
);
// Three records and one tree: what tells them apart is the sha, which is why several
// being present is a normal state rather than an error the mechanism has to resolve.
check(
  'PB-201: with several records the reviewer is told the sha is what selects one',
  /Use the one whose `tree` equals the worktree HEAD named above/.test(gatePlan.prompt) &&
    /None matching that sha means no record covers this tree/.test(gatePlan.prompt),
  gatePlan.prompt.split('\n').find((l) => /Use the one whose/.test(l)) ?? gatePlan.prompt,
);
// PB-213: the handover record is resolved by its own stem, and by that stem alone — the
// gate record next to it answers a different question and is not a substitute for it.
check(
  'PB-213: the handover record is resolved beside the gate records and does not mix with them',
  gatePlan.handoverRecords.length === 1 &&
    path.isAbsolute(gatePlan.handoverRecords[0]) &&
    path.basename(gatePlan.handoverRecords[0]) === 'handover-pb-prompts.json' &&
    !gatePlan.gateRecords.some((f) => /handover/.test(f)) &&
    gatePlan.prompt.includes(gatePlan.handoverRecords[0]) &&
    gatePlan.reReview.includes(gatePlan.handoverRecords[0]),
  JSON.stringify(gatePlan.handoverRecords.map((f) => path.basename(f))),
);
check(
  'PB-213: with a record attached the reviewer is told the five names it must find in it',
  /Handover records attached to this task/.test(gatePlan.prompt) &&
    HANDOVER_CHECKS.every((name) => gatePlan.prompt.includes(name)) &&
    /a check that says `notRun` was not performed/.test(gatePlan.prompt),
  gatePlan.prompt.split('\n').find((l) => /Handover records attached/.test(l)) ?? gatePlan.prompt,
);
check(
  'handover record: both review prompts list and ask the reviewer to check each probe independently',
  [gatePlan.prompt, gatePlan.reReview].every(
    (prompt) =>
      prompt.includes('checks.mutationProbe[0]: "lib/handoff.ts:14"') &&
      prompt.includes('checks.mutationProbe[1]: "lib/review.ts:21"') &&
      prompt.includes('read and report each entry by its index and `mutated` file:line') &&
      prompt.includes('Apply the checks below to each entry independently'),
  ),
  gatePlan.reReview,
);
// PB-234: the field is optional, so a probe without it is a PRESENT check that passes in
// silence — and deleting it is the cheapest way out of a refusal over it. Named on both sides.
check(
  'PB-234: a probe that names no target is named too — an absent `expected` is not a passed check',
  /`mutationProbe` with no `expected`/.test(gatePlan.prompt) &&
    /cannot be told from a probe that reddened something else/.test(gatePlan.prompt) &&
    /Name its absence too/.test(gatePlan.prompt) &&
    /leaves no trace anywhere else/.test(gatePlan.prompt),
  gatePlan.prompt.split('\n').find((l) => /no `expected`/.test(l)) ?? gatePlan.prompt,
);
check(
  'PB-234.3: a present treeLag is named with both shas and is not a probe of HEAD',
  /A present `treeLag` is named together with both shas/.test(gatePlan.prompt) &&
    /checks\.mutationProbe\.tree/.test(gatePlan.prompt) &&
    gatePlan.prompt.includes('`checks.mutationProbe.treeLag`') &&
    gatePlan.prompt.includes('`checks.mutationProbe[i].tree`') &&
    gatePlan.prompt.includes('`checks.mutationProbe[i].treeLag`') &&
    /not a probe of HEAD/.test(gatePlan.prompt) &&
    /do not take the record as covering the tree being accepted/.test(gatePlan.prompt) &&
    /Hand the orchestrator the command `git log --oneline <probe\.tree>\.\.<tree> -- <mutated file> <files of the tests in reddened>`/.test(
      gatePlan.prompt,
    ) &&
    /whose empty output is what supports the reason/.test(gatePlan.prompt),
  gatePlan.prompt.split('\n').find((l) => /treeLag/.test(l)) ?? gatePlan.prompt,
);
check(
  'PB-234.5: a performed probe without coverage is named, and reddened is not the excluded claim',
  /A performed `mutationProbe` carries `coverage`/.test(gatePlan.prompt) &&
    /`establishes` and `doesNotEstablish`/.test(gatePlan.prompt) &&
    /Name a performed probe that has neither/.test(gatePlan.prompt) &&
    /do not read `reddened` as proof of what `doesNotEstablish` names/.test(gatePlan.prompt) &&
    /`notRun` is not that boundary/.test(gatePlan.prompt) &&
    /a mutation that reddens nothing is not saved by writing one/.test(gatePlan.prompt),
  gatePlan.prompt.split('\n').find((l) => /coverage/.test(l)) ?? gatePlan.prompt,
);

// PB-233: a session BOUND to task A lifts a review that opens task B. One binding stays, so B
// gets none — and the contact point used to be written only by the first bus call FOR THAT TASK,
// which for B never came: its warden knocked zero and the reviewer's first result reached nobody.
const wdn = await import(path.join(here, '..', 'lib', 'warden.js'));
const LIFT_SESSION = 'sess-pb233-orkestrator';
const LIFT_SOCK = path.join(SB, 'pb233-orch.sock');
// The suite drops the messaging variables from its own environment (hygiene.mjs), so the socket
// under test is this fixture's and never a live person's.
const asBoundSession = async (fn) => {
  const was = {
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    CLAUDE_CODE_MESSAGING_SOCKET: process.env.CLAUDE_CODE_MESSAGING_SOCKET,
    CLAUDE_CODE_MESSAGING_TOKEN: process.env.CLAUDE_CODE_MESSAGING_TOKEN,
  };
  process.env.CLAUDE_CODE_SESSION_ID = LIFT_SESSION;
  process.env.CLAUDE_CODE_MESSAGING_SOCKET = LIFT_SOCK;
  process.env.CLAUDE_CODE_MESSAGING_TOKEN = 'pb233';
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};
const pb233Knock = () => {
  const calls = [];
  const fn = async (endpoint, body) => {
    calls.push({ endpoint, body });
    return { ok: true };
  };
  fn.calls = calls;
  return fn;
};

const LIFT_A = 'pb233-a-t20260917-100000';
const LIFT_REPO = path.join(WS, 'repos', 'demo_team', 'lifted-api');
mkdirSync(LIFT_REPO, { recursive: true });
g(LIFT_REPO, 'init', '-b', 'main');
writeFileSync(path.join(LIFT_REPO, 'a.txt'), 'v1\n');
g(LIFT_REPO, 'add', '.');
g(LIFT_REPO, 'commit', '-m', 'init', '-q');
writeFileSync(path.join(LIFT_REPO, 'a.txt'), 'v2\n');

let liftPlan;
claudeSays(JSON.stringify([]));
await asBoundSession(async () => {
  store.createTask(home, { id: LIFT_A, title: 'task A' });
  store.bindSession(home, LIFT_A);
  await capture(async () => {
    liftPlan = await review(WS, { tool: TOOL, target: LIFT_REPO, title: 'a review from a linked session' });
  });
});
const LIFT_B = liftPlan.taskId;
const liftWake = store.readWake(home, LIFT_B, 'orchestrator');
check(
  'PB-233: review from a bound session opened a SECOND task, not a pickup of the bound one',
  !!liftPlan.createNew && LIFT_B !== LIFT_A && store.taskOwner(home, LIFT_B) === LIFT_SESSION,
  `${LIFT_B} owner=${store.taskOwner(home, LIFT_B)} createNew=${!!liftPlan.createNew}`,
);
check(
  'PB-233: the lifted task gets the session contact point at creation, before any bus call for it',
  liftWake?.socket === LIFT_SOCK && liftWake.session === LIFT_SESSION,
  JSON.stringify(liftWake),
);
check(
  'PB-233: one binding stays — the contact point follows the SESSION, not the binding',
  store.boundTaskId(home, LIFT_SESSION) === LIFT_A,
  String(store.boundTaskId(home, LIFT_SESSION)),
);

store.sendMessage(home, LIFT_B, { from: liftPlan.address, to: 'orchestrator', type: 'result', body: 'review ready' });
const liftKnock = pb233Knock();
await wdn.wardenRound(home, LIFT_B, { knock: liftKnock });
check(
  'PB-233: the FIRST result in the lifted task knocks on its orchestrator',
  liftKnock.calls.length === 1 &&
    liftKnock.calls[0].endpoint.socket === LIFT_SOCK &&
    store.readHealth(home, LIFT_B).orchestrator?.knocks === 1 &&
    store.tailWardenLog(home, LIFT_B, 20).some((l) => /notification orchestrator/.test(l)),
  `${liftKnock.calls.length} · ${JSON.stringify(store.readHealth(home, LIFT_B).orchestrator)}`,
);
const liftStatus = await capture(() => status(WS, { task: LIFT_B, sessions: {} }));
// The orchestrator LINE, not the whole print: the reviewer of this task has not started and its
// own `self-wake` is the correct state there.
const liftOrchLine = liftStatus.split('\n').find((l) => /^\s*orchestrator · /.test(l)) ?? '';
check(
  'PB-233: status of the lifted task no longer calls its orchestrator self-wake',
  !!liftOrchLine && !/self-wake/.test(liftOrchLine) && /unread 1/.test(liftOrchLine),
  liftStatus,
);

const lateTask = store.createTask(home, { id: 't20261024-193000', title: 'late reviewer publication' });
const lateSeat = liftPlan.address;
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
check(
  'original lift returning after a new checkpoint preserves the newer assignment and recoverable evidence',
  afterLateLift.metadata.assignmentAfterId === reassigned &&
    !afterLateLift.metadata.pending &&
    store.retainedReviewerCheckpoints(home, lateTask.id, afterLateLift)[0]?.messageId === lateCheckpoint.message.id,
);

// PATH stayed swapped until the end: the scheduler checks liveness on every call
// against an already-opened participant, and the test shouldn't call a live claude for that.
process.env.PATH = PATH0;
rmSync(SB, { recursive: true, force: true });
