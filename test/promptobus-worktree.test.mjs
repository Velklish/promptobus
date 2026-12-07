// Regression suite for worktree truth and session liveness (). Run: npm test
//
// Two subjects. First — git as the source of truth: the branch name is taken from it, not
// from the task journal, and it also decides the directory's fate when the task closes. The
// fixtures are real: a repository with a worktree in a temp folder, no git mocks — we verify
// exactly what it does. Second — parsing a session record from `claude agents --json`: here
// it's the opposite, the records are synthetic, because what matters is the logic, not a
// live claude.
//
// **Names of the form `a2a-…` in fixtures are left in place on purpose**: that's what the
// previous CLI called branches, worktree directories, and sessions, and they verify that the
// hard rename didn't break what was already established.
import {
  appendFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  existsSync,
  statSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { check } from './check.mjs';
import { applyGitExclude, inspectGitExclude } from 'promptobus/integration';
import { sourceFile } from './source-files.mjs';

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-wt-'));
const here = path.dirname(fileURLToPath(import.meta.url));
const {
  LEGACY_WORKTREE_DIR_REL,
  PROMPTOBUS_WORKTREE_DIR_REL,
  WORKTREE_DIR_REL,
  WORKTREE_MARKER_FILE,
  branchLine,
  createWorktree,
  defaultRefs,
  excludeWorktrees,
  inspectWorktree,
  removeWorktree,
  verifyWorktreeCloneRoot,
  verifyWorktreeGeneration,
  worktreeBranch,
  worktreeDisposition,
  worktreeExcludeRoot,
} = await import(path.join(here, '..', 'lib', 'worktree.js'));
// The session registry and liftoff live behind the driver's contract: `spawn.js` no longer
// re-exports them — it doesn't import `liftoff.js` or the driver at all, and this guards the
// adapter boundary gate. The suite takes them from their own home.
const { sessionLiveness, awaitSession, findSession, spawnedSessionId, parseSessionId } = await import(
  path.join(here, '..', 'lib', 'liftoff.js')
);

const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

// --- fixture: a repository with two worktrees ------------------------------------
const REPO = path.join(SB, 'repo');
mkdirSync(REPO, { recursive: true });
git(REPO, 'init', '-q', '-b', 'master');
writeFileSync(path.join(REPO, 'f'), 'first\n');
git(REPO, 'add', '.');
git(REPO, 'commit', '-qm', 'first');

// A worker's worktree that changed nothing: its branch is entirely contained in master.
const CLEAN = path.join(REPO, '.claude', 'worktrees', 'clean');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-clean', CLEAN);
// A worker's worktree with its own work: a commit that master doesn't have.
const AHEAD = path.join(REPO, '.claude', 'worktrees', 'ahead');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-ahead', AHEAD);
writeFileSync(path.join(AHEAD, 'f'), `worker's work\n`);
git(AHEAD, 'add', '.');
git(AHEAD, 'commit', '-qm', 'work');
// A worktree that the worker moved to its own branch per the brief's request — the exact
// case that made MR !37 open up empty.
const MOVED = path.join(REPO, '.claude', 'worktrees', 'moved');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-moved', MOVED);
git(MOVED, 'checkout', '-q', '-b', 'feat/diagnostics-domain');

// --- branch: from git, not by naming convention ----------------------------
check(
  'worktree branch is taken from git',
  worktreeBranch(CLEAN) === 'worktree-a2a-clean',
  String(worktreeBranch(CLEAN)),
);
check(
  'worker changed branch — git returns the one it is currently on',
  worktreeBranch(MOVED) === 'feat/diagnostics-domain',
  String(worktreeBranch(MOVED)),
);
check('no directory — null, not a made-up branch', worktreeBranch(path.join(REPO, 'none')) === null);
check(
  'detached HEAD — null, not the string «HEAD»',
  (() => {
    const head = git(MOVED, 'rev-parse', 'HEAD').stdout.trim();
    git(MOVED, 'checkout', '-q', head);
    const got = worktreeBranch(MOVED);
    git(MOVED, 'checkout', '-q', 'feat/diagnostics-domain');
    return got === null;
  })(),
);

check(
  'branch line: journal and git agree — no noise',
  branchLine('worktree-a2a-clean', 'worktree-a2a-clean') === 'branch worktree-a2a-clean',
);
check(
  'branch line: a mismatch is called out loudly, naming both branches',
  (() => {
    const line = branchLine('worktree-a2a-moved', 'feat/diagnostics-domain');
    return (
      line.includes('WORKER CHANGED BRANCH') &&
      line.includes('worktree-a2a-moved') &&
      line.includes('feat/diagnostics-domain')
    );
  })(),
  branchLine('worktree-a2a-moved', 'feat/diagnostics-domain'),
);
check(
  'branch line: git stays silent — we say so, rather than printing the journal one as fact',
  branchLine('worktree-a2a-clean', null).includes('git did not answer'),
  branchLine('worktree-a2a-clean', null),
);

// --- directory fate when the task closes ------------------------------
const disp = (p) => worktreeDisposition(inspectWorktree(REPO, p, 'master'));
check('merged and clean worktree — remove', disp(CLEAN).action === 'remove', JSON.stringify(disp(CLEAN)));
check(
  'has its own commits — keep it and name how many',
  (() => {
    const d = disp(AHEAD);
    return d.action === 'keep' && d.reason.includes('1 commit');
  })(),
  JSON.stringify(disp(AHEAD)),
);
check(
  "the check goes by git's branch, not the journal's: a moved-off worktree is not removed",
  (() => {
    writeFileSync(path.join(MOVED, 'f'), 'an edit on its own branch\n');
    git(MOVED, 'add', '.');
    git(MOVED, 'commit', '-qm', 'its own branch');
    const d = disp(MOVED);
    return d.action === 'keep' && d.reason.includes('feat/diagnostics-domain');
  })(),
  JSON.stringify(disp(MOVED)),
);
check(
  'uncommitted changes — keep',
  (() => {
    writeFileSync(path.join(CLEAN, 'f'), 'unfinished\n');
    const d = disp(CLEAN);
    writeFileSync(path.join(CLEAN, 'f'), 'first\n');
    return d.action === 'keep' && d.reason.includes('uncommitted');
  })(),
);
// The `adds` tri-state is kept honest: `false` means "we checked merge-tree, there's
// nothing to merge in" — a verdict against the directory. Wherever no check was made (a
// dirty tree, git staying silent, a merged branch), the answer must be `null` — "don't
// know".
check(
  'adds does not invent "nothing to merge in" where it never checked',
  (() => {
    const clean = inspectWorktree(REPO, CLEAN, 'master');
    writeFileSync(path.join(AHEAD, 'f'), 'unfinished\n');
    const dirty = inspectWorktree(REPO, AHEAD, 'master');
    writeFileSync(path.join(AHEAD, 'f'), `worker's work\n`);
    return clean.adds === null && dirty.adds === null && worktreeDisposition(dirty).action === 'keep';
  })(),
  JSON.stringify(inspectWorktree(REPO, CLEAN, 'master')),
);
// No directory — the same answer as git staying silent: "don't know" → `keep`.
// The resolver no longer has a separate 'gone' verdict, and that's not cosmetic: the
// production consumer (cleanup in spawn.js) filters out a nonexistent directory earlier,
// and drives everything that isn't 'keep' into `removeWorktree` — meaning the old branch
// was a landmine.
check(
  'no directory — keep it, do not drive it into removal',
  (() => {
    const d = worktreeDisposition(inspectWorktree(REPO, path.join(REPO, 'none'), 'master'));
    return d.action === 'keep' && /git did not answer/.test(d.reason);
  })(),
  JSON.stringify(worktreeDisposition(inspectWorktree(REPO, path.join(REPO, 'none'), 'master'))),
);
check(
  'nothing to compare against — keep it, do not remove it just in case',
  worktreeDisposition(inspectWorktree(REPO, CLEAN, 'no-such-branch')).action === 'keep',
  JSON.stringify(inspectWorktree(REPO, CLEAN, 'no-such-branch')),
);

// The removal itself: the directory goes, and the merged branch goes with it. The directory
// is locked on purpose — `claude --bg --worktree` locks its own worktrees, and a live
// `promptobus done` used to trip on exactly this.
git(REPO, 'worktree', 'lock', CLEAN);
const rm = removeWorktree(REPO, CLEAN, 'worktree-a2a-clean');
check('removal: the directory is gone', rm.removed && !existsSync(CLEAN), JSON.stringify(rm));
check(
  'removal: the merged branch was deleted along with the directory',
  rm.branchDeleted && !git(REPO, 'rev-parse', '--verify', '-q', 'worktree-a2a-clean').stdout.trim(),
);
// An unmerged branch never reaches removal: the content disposition keeps both the
// directory and its worktree-created branch, so the force delete below is not used.
const aheadInfo = inspectWorktree(REPO, AHEAD, 'master');
const aheadDisposition = worktreeDisposition(aheadInfo);
check(
  'an unmerged branch keeps both directory and branch',
  aheadDisposition.action === 'keep' &&
    existsSync(AHEAD) &&
    !!git(REPO, 'rev-parse', '--verify', '-q', 'worktree-a2a-ahead').stdout.trim(),
  JSON.stringify({ info: aheadInfo, disposition: aheadDisposition }),
);

// Directory removal does not touch a branch that spawn did not create: the worker moved
// onto it at the task's request, a human named it for some reason, and whether it's merged
// decides nothing here.
const movedBranch = 'feat/diagnostics-domain';
git(REPO, 'merge', '-q', '--no-edit', movedBranch);
// We check that it is merged explicitly, rather than assuming it: without this, `-d` would
// have refused on its own, and the check below would pass for the wrong reason — "the
// branch was not touched" instead of "we chose not to touch it".
check(
  'fixture: the foreign branch really is merged into master',
  git(REPO, 'branch', '--merged', 'master').stdout.includes(movedBranch),
  git(REPO, 'branch', '--merged', 'master').stdout,
);
const rmMoved = removeWorktree(REPO, MOVED, movedBranch);
check(
  'removal: we do not delete a foreign branch, even a merged one — and we say we kept it',
  rmMoved.removed &&
    rmMoved.branchKept === movedBranch &&
    rmMoved.branchDeleted === false &&
    !!git(REPO, 'rev-parse', '--verify', '-q', movedBranch).stdout.trim(),
  JSON.stringify(rmMoved),
);

// --- directory lock: lift our own, leave someone else's alone ---------------------
//
// A lock comes in two breeds. Without a reason — a trace of the old mechanism (`claude
// --bg --worktree` used to lock its own directories), cleanup lifts it and takes the
// directory with it: proven above by removing CLEAN. With a reason — a human set it, and
// cleanup leaves alone a lock that explains itself out loud.
const LOCKED = path.join(REPO, '.claude', 'worktrees', 'locked');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-locked', LOCKED);
git(REPO, 'worktree', 'lock', '--reason', 'sorting it out by hand', LOCKED);
const rmLocked = removeWorktree(REPO, LOCKED, 'worktree-a2a-locked');
check(
  "lock with a reason — refusal, and the human's reason is named in it",
  !rmLocked.removed && String(rmLocked.error).includes('sorting it out by hand') && existsSync(LOCKED),
  JSON.stringify(rmLocked),
);
check("someone else's lock stayed put — cleanup did not lift it", git(REPO, 'worktree', 'unlock', LOCKED).status === 0);
git(REPO, 'worktree', 'remove', '--force', LOCKED);
git(REPO, 'branch', '-D', 'worktree-a2a-locked');

// A reasonless lock was lifted, but removing the directory still failed — the lock goes
// back in place: cleanup did not set it, and leaving the directory unlocked would mean
// silently lifting someone else's protection.
const STUCK = path.join(REPO, '.claude', 'worktrees', 'stuck');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-stuck', STUCK);
writeFileSync(path.join(STUCK, 'new'), 'uncommitted\n');
git(REPO, 'worktree', 'lock', STUCK);
const rmStuck = removeWorktree(REPO, STUCK, 'worktree-a2a-stuck');
check(
  'removal failed — the lock was put back, not left lifted',
  !rmStuck.removed && git(REPO, 'worktree', 'unlock', STUCK).status === 0,
  JSON.stringify(rmStuck),
);
check(
  'the refusal reason is non-empty even on an ordinary git refusal',
  typeof rmStuck.error === 'string' && rmStuck.error.length > 0,
  JSON.stringify(rmStuck.error),
);
// An empty stderr is not just theory: a git killed by timeout, or one that never started
// at all, leaves no line at all, and the consumer used to print "removal failed: " with no
// reason. We reproduce it directly: a PATH without git, meaning ENOENT and an empty stderr.
check(
  'git never started at all — the reason is still named, not an empty string',
  (() => {
    const noGit = path.join(SB, 'no-git');
    mkdirSync(noGit, { recursive: true });
    const saved = process.env.PATH;
    process.env.PATH = noGit;
    const r = removeWorktree(REPO, STUCK, 'worktree-a2a-stuck');
    process.env.PATH = saved;
    return !r.removed && typeof r.error === 'string' && r.error.trim().length > 0;
  })(),
);
git(REPO, 'worktree', 'remove', '--force', STUCK);
git(REPO, 'branch', '-D', 'worktree-a2a-stuck');

// --- squash merge: no commits in the base, but nothing to merge in ---------------
//
// The check relies on `git merge-tree --write-tree` — that's git 2.38 and newer. We name
// the version in a separate check: otherwise the block fails unintelligibly on old git, and
// the reader has to guess whether it's the logic or the environment.
const gitVer = (git(REPO, '--version').stdout.match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
const mergeTreeOk = gitVer.length === 2 && (gitVer[0] > 2 || (gitVer[0] === 2 && gitVer[1] >= 38));
check(
  'environment: git supports merge-tree --write-tree (2.38+) — otherwise a squash cannot be recognized',
  mergeTreeOk,
  git(REPO, '--version').stdout.trim(),
);
//
// A live case: MR !37 of the canon was merged as a squash — master has one commit with all
// the content, while the branch's ten commits are permanently listed as "outside master".
// Checking by ancestry alone is not enough here.
const SQ = path.join(REPO, '.claude', 'worktrees', 'squashed');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-squashed', SQ);
writeFileSync(path.join(SQ, 'sq1'), 'first part of the work\n');
git(SQ, 'add', '.');
git(SQ, 'commit', '-qm', 'part 1');
writeFileSync(path.join(SQ, 'sq2'), 'second part of the work\n');
git(SQ, 'add', '.');
git(SQ, 'commit', '-qm', 'part 2');
// Before the squash there is something to merge in — and that needs to be pinned down,
// otherwise the check below would pass green for any reason at all, including "the
// function always answers false".
check(
  'work not yet taken in: there is something to merge — the directory stays',
  inspectWorktree(REPO, SQ, 'master').adds === true &&
    worktreeDisposition(inspectWorktree(REPO, SQ, 'master')).action === 'keep',
  JSON.stringify(inspectWorktree(REPO, SQ, 'master')),
);
// Squash: the branch's content moves into master as one commit, the history does not.
git(REPO, 'merge', '-q', '--squash', 'worktree-a2a-squashed');
git(REPO, 'commit', '-qm', 'squash: the branch work as one commit');
const sq = inspectWorktree(REPO, SQ, 'master');
check(
  "fixture: after the squash, the branch's commits are still listed outside master",
  sq.unmerged === 2,
  String(sq.unmerged),
);
check(
  'squash merge: the branch adds nothing to the base — the directory is removed',
  sq.adds === false && worktreeDisposition(sq).action === 'remove' && /squash/.test(worktreeDisposition(sq).reason),
  JSON.stringify(worktreeDisposition(sq)),
);
// Removal goes through the production path: content measurements proved the squash, so the
// mechanism-created branch goes with its worktree even though ancestry cannot see the merge.
const rmSq = removeWorktree(REPO, SQ, 'worktree-a2a-squashed');
check(
  'squashed branch: the directory and mechanism branch are removed',
  rmSq.removed &&
    rmSq.branchDeleted === true &&
    rmSq.branchStuck === null &&
    !git(REPO, 'rev-parse', '--verify', '-q', 'worktree-a2a-squashed').stdout.trim(),
  JSON.stringify(rmSq),
);
git(REPO, 'branch', '-D', 'worktree-a2a-squashed');

// --- squash merge, and then the base moves over the same file --------------------
//
// The reported live shape (PB-6): the orchestrator squashes a worker branch, the next
// worker lands on the same file, `done` runs after both. `merge-tree` then conflicts —
// both sides changed the same lines, and one of the two sides IS the squash of this very
// branch — so the merge measurement says "don't know", and on it alone the directory of
// an accepted branch stays behind while the report names a conflict that decides nothing.
// Patch identity does not care what the base did after the squash.
const SQ2 = path.join(REPO, '.claude', 'worktrees', 'squashed-then-moved');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-squashed-2', SQ2);
writeFileSync(path.join(SQ2, 'shared'), 'shared file\nbranch line\n');
git(SQ2, 'add', '.');
git(SQ2, 'commit', '-qm', 'branch work in the shared file');
git(REPO, 'merge', '-q', '--squash', 'worktree-a2a-squashed-2');
// The squash commit carries something else as well — an edit the orchestrator made while
// merging, in a file the branch never touched. The patch-id comparison is restricted to
// the BRANCH's own paths, so a wider commit must still be recognised as carrying it; an
// unrestricted comparison would not match this commit at all.
writeFileSync(path.join(REPO, 'unrelated'), 'an edit beside the merge\n');
git(REPO, 'add', 'unrelated');
git(REPO, 'commit', '-qm', 'squash: the second branch work and an edit beside it');
const squashGitlinks = git(REPO, 'ls-tree', '-r', 'HEAD')
  .stdout.split('\n')
  .filter((line) => line.startsWith('160000 '));
check(
  'fixture: the squash commit carries no worker worktree gitlink',
  squashGitlinks.length === 0,
  squashGitlinks.join(' | '),
);
// The next worker lands on the same file, in the same place.
writeFileSync(path.join(REPO, 'shared'), 'shared file\nbranch line\nnext worker line\n');
git(REPO, 'add', 'shared');
git(REPO, 'commit', '-qm', 'the next work in the same file');
const sq2 = inspectWorktree(REPO, SQ2, 'master');
check(
  'fixture: the base moved over the same file, and the merge measurement can no longer answer',
  sq2.unmerged === 1 && sq2.adds === null,
  JSON.stringify(sq2),
);
check(
  "a squash the merge cannot see: patch identity finds the branch's own patch in the base",
  sq2.squashed === true,
  JSON.stringify(sq2),
);
check(
  'the directory goes, the report says "merged as a squash", and no conflict is named',
  (() => {
    const d = worktreeDisposition(sq2);
    return d.action === 'remove' && /merged as a squash/.test(d.reason) && !/conflict/.test(d.reason);
  })(),
  JSON.stringify(worktreeDisposition(sq2)),
);
git(REPO, 'worktree', 'remove', '--force', SQ2);
git(REPO, 'branch', '-D', 'worktree-a2a-squashed-2');

// A third state: it cannot be merged — a conflict. That is "don't know", and it must
// resolve in favor of "keep", naming the reason.
const CF = path.join(REPO, '.claude', 'worktrees', 'conflict');
git(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-conflict', CF);
writeFileSync(path.join(CF, 'f'), 'branch version\n');
git(CF, 'add', '.');
git(CF, 'commit', '-qm', 'its own version of the shared file');
writeFileSync(path.join(REPO, 'f'), 'master version\n');
git(REPO, 'add', 'f');
git(REPO, 'commit', '-qm', 'another version of the same file');
const cf = inspectWorktree(REPO, CF, 'master');
check('merge conflict — "don\'t know", not "nothing to merge in"', cf.adds === null, String(cf.adds));
check(
  'a branch the base never took: patch identity does not find its patch either',
  cf.squashed === false,
  JSON.stringify(cf),
);
check(
  'uncertainty resolves in favor of "keep", and the report says what was measured',
  (() => {
    const d = worktreeDisposition(cf);
    // The branch is NAMED `…-conflict` here, so the word is subtracted before looking for
    // it: what must be gone is a conflict offered as the REASON, not the fixture's name.
    const said = d.reason.split(cf.branch).join('');
    return (
      d.action === 'keep' && /is not merged/.test(d.reason) && /patch-id/.test(d.reason) && !said.includes('conflict')
    );
  })(),
  JSON.stringify(worktreeDisposition(cf)),
);
git(REPO, 'worktree', 'remove', '--force', CF);
git(REPO, 'branch', '-D', 'worktree-a2a-conflict');

// --- an edited squash, named by the acceptance commit's trailer ------------------
// A conflict resolved at the squash hides the branch from both measurements; `Squash-of` is the third proof.

// One repository per case: a shared base would let one case's commit name another's head.
const acceptanceOf = (repo) => git(repo, 'log', '-1', '--format=%h').stdout.trim();
const squashRepo = (name) => {
  const repo = path.join(SB, `squash-${name}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'master');
  writeFileSync(path.join(repo, 'shared'), 'shared line\n');
  git(repo, 'add', 'shared');
  git(repo, 'commit', '-qm', 'base');
  const tree = path.join(repo, '.claude', 'worktrees', name);
  const branch = `worktree-a2a-${name}`;
  git(repo, 'worktree', 'add', '-q', '-b', branch, tree);
  return { repo, tree, branch };
};
const trailerArgs = (sha) => (sha ? ['--trailer', `Squash-of: ${sha}`] : []);
function editedSquash(name, trailerOf) {
  const { repo, tree, branch } = squashRepo(name);
  writeFileSync(path.join(tree, 'shared'), 'branch line\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'branch work');
  writeFileSync(path.join(tree, 'own'), 'second branch commit\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'more branch work');
  writeFileSync(path.join(repo, 'shared'), 'base line\n');
  git(repo, 'add', 'shared');
  git(repo, 'commit', '-qm', 'the base changes the same line');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  const foreign = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  const merged = git(repo, 'merge', '-q', '--squash', branch);
  writeFileSync(path.join(repo, 'shared'), 'base line\nbranch line\n');
  git(repo, 'add', 'shared');
  git(repo, 'commit', '-qm', 'PB-1: closed — accepted work', ...trailerArgs(trailerOf?.({ head, foreign })));
  return { repo, tree, branch, head, conflicted: merged.status !== 0, acceptance: acceptanceOf(repo) };
}
const notMergedExactly = (branch) =>
  `branch ${branch} is not merged: 2 commit(s) are not in master, and neither the ` +
  'merge nor the patch-id comparison with master could confirm the work was taken — take them (merge/MR) or delete yourself';

const named = editedSquash('named', ({ head }) => head);
const namedInfo = inspectWorktree(named.repo, named.tree, 'master');
check(
  'fixture: the squash conflicted and was resolved by hand — neither content measurement sees the branch',
  named.conflicted && namedInfo.unmerged === 2 && namedInfo.adds === null && namedInfo.squashed === false,
  JSON.stringify({ conflicted: named.conflicted, ...namedInfo }),
);
check(
  'an edited squash whose acceptance commit names the branch head in Squash-of — the directory goes',
  (() => {
    const d = worktreeDisposition(namedInfo);
    return (
      namedInfo.namedBy === named.acceptance &&
      d.action === 'remove' &&
      d.reason ===
        `branch ${named.branch} is merged as a squash — named by the acceptance commit ${named.acceptance} (Squash-of)`
    );
  })(),
  JSON.stringify({ acceptance: named.acceptance, ...worktreeDisposition(namedInfo) }),
);
const rmNamed = removeWorktree(named.repo, named.tree, named.branch);
check(
  'the named branch: the directory and the mechanism branch are removed',
  rmNamed.removed &&
    rmNamed.branchDeleted === true &&
    !existsSync(named.tree) &&
    git(named.repo, 'rev-parse', '--verify', '-q', named.branch).status !== 0,
  JSON.stringify(rmNamed),
);

const unnamed = editedSquash('unnamed', null);
const unnamedInfo = inspectWorktree(unnamed.repo, unnamed.tree, 'master');
check(
  'the same edited squash with no trailer keeps the directory, with the not-merged sentence unchanged',
  unnamed.conflicted &&
    unnamedInfo.namedBy === false &&
    worktreeDisposition(unnamedInfo).action === 'keep' &&
    worktreeDisposition(unnamedInfo).reason === notMergedExactly(unnamed.branch),
  JSON.stringify({ ...unnamedInfo, ...worktreeDisposition(unnamedInfo) }),
);

const foreign = editedSquash('foreign', ({ foreign: sha }) => sha);
const foreignInfo = inspectWorktree(foreign.repo, foreign.tree, 'master');
check(
  'a trailer naming another sha is no proof — the directory stays',
  foreign.conflicted &&
    foreignInfo.namedBy === false &&
    worktreeDisposition(foreignInfo).action === 'keep' &&
    worktreeDisposition(foreignInfo).reason === notMergedExactly(foreign.branch),
  JSON.stringify({ ...foreignInfo, ...worktreeDisposition(foreignInfo) }),
);

const moved = editedSquash('moved-on', ({ head }) => head);
writeFileSync(path.join(moved.tree, 'after'), 'a commit after the accepted head\n');
git(moved.tree, 'add', '.');
git(moved.tree, 'commit', '-qm', 'work after acceptance');
const movedInfo = inspectWorktree(moved.repo, moved.tree, 'master');
check(
  'a branch one commit past the named head has work the base lacks — the directory stays',
  (() => {
    const d = worktreeDisposition(movedInfo);
    return (
      movedInfo.unmerged === 3 && movedInfo.namedBy === false && d.action === 'keep' && /is not merged/.test(d.reason)
    );
  })(),
  JSON.stringify({ ...movedInfo, ...worktreeDisposition(movedInfo) }),
);

// An acceptance that archives the card: the base takes the branch's edit and not its card, so
// `merge-tree` proves the work OUT, and only the trailer can prove it in.
function archivedCard(name, trailered) {
  const { repo, tree, branch } = squashRepo(name);
  writeFileSync(path.join(tree, 'card'), 'task card\n');
  git(tree, 'add', 'card');
  git(tree, 'commit', '-qm', 'PB-1: filed and taken');
  writeFileSync(path.join(tree, 'shared'), 'branch line\n');
  git(tree, 'add', 'shared');
  git(tree, 'commit', '-qm', 'branch work');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  git(repo, 'merge', '-q', '--squash', branch);
  git(repo, 'rm', '-q', '-f', 'card');
  git(repo, 'commit', '-qm', 'PB-1: closed — the card went to the archive', ...trailerArgs(trailered ? head : null));
  return { repo, tree, branch, acceptance: acceptanceOf(repo) };
}
const archived = archivedCard('archived', true);
const archivedInfo = inspectWorktree(archived.repo, archived.tree, 'master');
check(
  'an acceptance that archived the card: merge-tree proves the work out, and the trailer naming the head removes the directory',
  (() => {
    const d = worktreeDisposition(archivedInfo);
    return (
      archivedInfo.adds === true &&
      archivedInfo.namedBy === archived.acceptance &&
      d.action === 'remove' &&
      d.reason ===
        `branch ${archived.branch} is merged as a squash — named by the acceptance commit ${archived.acceptance} (Squash-of)`
    );
  })(),
  JSON.stringify({ acceptance: archived.acceptance, ...archivedInfo, ...worktreeDisposition(archivedInfo) }),
);
const unarchived = archivedCard('archived-unnamed', false);
const unarchivedInfo = inspectWorktree(unarchived.repo, unarchived.tree, 'master');
check(
  'the same archived-card squash with no trailer keeps the directory, with the would-add sentence unchanged',
  unarchivedInfo.adds === true &&
    unarchivedInfo.namedBy === false &&
    worktreeDisposition(unarchivedInfo).action === 'keep' &&
    worktreeDisposition(unarchivedInfo).reason ===
      `branch ${unarchived.branch} is not merged: 2 commit(s) are not in master, ` +
        'and merging them into master would add changes it does not have — take them (merge/MR) or delete yourself',
  JSON.stringify({ ...unarchivedInfo, ...worktreeDisposition(unarchivedInfo) }),
);

// A clean squash carrying the trailer too: the earlier measurements answer first, with their
// own sentences, and the trailer is not even read.
function cleanSquash(name, moveAfter) {
  const { repo, tree, branch } = squashRepo(name);
  writeFileSync(path.join(tree, 'shared'), 'shared line\nbranch line\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'branch work');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  git(repo, 'merge', '-q', '--squash', branch);
  git(repo, 'commit', '-qm', 'PB-2: closed — a clean squash', ...trailerArgs(head));
  if (moveAfter) {
    writeFileSync(path.join(repo, 'shared'), 'shared line\nbranch line\nnext worker line\n');
    git(repo, 'add', 'shared');
    git(repo, 'commit', '-qm', 'the next work on the same line');
  }
  return { repo, tree, branch };
}
const byPatch = cleanSquash('clean-moved', true);
const byPatchInfo = inspectWorktree(byPatch.repo, byPatch.tree, 'master');
check(
  'a clean squash the base moved over is still proven by patch-id first, in the same words',
  (() => {
    const d = worktreeDisposition(byPatchInfo);
    return (
      byPatchInfo.squashed === true &&
      byPatchInfo.namedBy === null &&
      d.action === 'remove' &&
      d.reason ===
        `branch ${byPatch.branch} is merged as a squash — master holds a commit with this ` +
          "branch's own patch (patch-id), though its 1 commit(s) are not in master"
    );
  })(),
  JSON.stringify({ ...byPatchInfo, ...worktreeDisposition(byPatchInfo) }),
);
const byMerge = cleanSquash('clean', false);
const byMergeInfo = inspectWorktree(byMerge.repo, byMerge.tree, 'master');
check(
  'a clean squash is still proven by merge-tree first, in the same words',
  (() => {
    const d = worktreeDisposition(byMergeInfo);
    return (
      byMergeInfo.adds === false &&
      byMergeInfo.namedBy === null &&
      d.action === 'remove' &&
      d.reason ===
        `branch ${byMerge.branch} is merged as a squash — its 1 commit(s) are not in master, ` +
          'and merging them into master would add nothing'
    );
  })(),
  JSON.stringify({ ...byMergeInfo, ...worktreeDisposition(byMergeInfo) }),
);

// --- base of a new worktree: local default ahead of origin -----------
//
// The task's central fork: a worker must see commits that a human has not pushed yet. The
// fixture deliberately puts origin/master behind local master — exactly the picture under
// which a past worker never saw the orchestrator's code.
const OLD = git(REPO, 'rev-parse', 'master').stdout.trim();
writeFileSync(path.join(REPO, 'f'), 'unpushed work\n');
git(REPO, 'add', 'f');
git(REPO, 'commit', '-qm', 'a local commit on top of origin');
const AHEAD_SHA = git(REPO, 'rev-parse', 'master').stdout.trim();
git(REPO, 'update-ref', 'refs/remotes/origin/master', OLD);

check(
  'preference order: local default ahead of the origin version',
  defaultRefs(REPO, 'master')[0] === 'master' && defaultRefs(REPO, 'master')[1] === 'origin/master',
  JSON.stringify(defaultRefs(REPO, 'master')),
);
check('nonexistent refs are not returned', defaultRefs(REPO, 'no-such').length === 0);

const FRESH = path.join(REPO, '.claude', 'worktrees', 'fresh');
const madeFresh = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', defaultRefs(REPO, 'master')[0]);
check(
  'a new worktree is created from the local default branch, not from origin/<default>',
  madeFresh.created && !madeFresh.reused && git(FRESH, 'rev-parse', 'HEAD').stdout.trim() === AHEAD_SHA,
  `${JSON.stringify(madeFresh)} · expected ${AHEAD_SHA.slice(0, 7)}`,
);
// The branch point is a sha, not the base's name: a name catches up on someone else's
// commits, while the worker's diff `promptobus review` must be computed from exactly what
// the worker inherited. That is exactly what `master` does in this fixture: origin/master
// sits behind it.
check(
  "createWorktree names the branch point as a sha, not as the base's name",
  madeFresh.baseSha === AHEAD_SHA,
  `${madeFresh.baseSha} vs ${AHEAD_SHA}`,
);

// Restarting a dead worker at the same address: the branch survived, the directory did not.
// `-b` on such a branch would refuse — the tree must be set up ON it, not next to it.
git(REPO, 'worktree', 'remove', FRESH);
const remade = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', 'master');
check(
  `the branch survived from a past run — we set up on it, rather than refusing`,
  remade.created && remade.reused === true && worktreeBranch(FRESH) === 'worktree-a2a-fresh',
  JSON.stringify(remade),
);
// The HEAD of a surviving branch is no longer the branch point: the worker worked on it.
// Passing it off as the point would mean cutting the worker's own work out of the
// reviewer's diff — here it is more honest to say "don't know": only the task journal
// knows such a branch's point.
check(
  'surviving branch: createWorktree does not invent a branch point',
  remade.baseSha === null,
  String(remade.baseSha),
);
check(
  'an orphaned registration does not get in the way: the directory was removed by hand — we set it up again',
  (() => {
    rmSync(FRESH, { recursive: true, force: true });
    const again = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', 'master');
    return again.created && existsSync(FRESH);
  })(),
);
git(REPO, 'worktree', 'remove', '--force', FRESH);

// --- the service directory does not dirty the clone --------------------------------
const DIRT = path.join(REPO, '.promptobus-worktrees', 'dirt');
createWorktree(REPO, DIRT, 'worktree-a2a-dirt', 'master');
check(
  'fixture: before exclusion, the service directory shows up as an uncommitted change',
  git(REPO, 'status', '--porcelain').stdout.includes('.promptobus-worktrees'),
  git(REPO, 'status', '--porcelain').stdout.trim(),
);
check(
  'after excludeWorktrees, git status does not see the directory',
  (await excludeWorktrees(REPO)).status === 'added' &&
    !git(REPO, 'status', '--porcelain').stdout.includes('.promptobus-worktrees'),
  git(REPO, 'status', '--porcelain').stdout.trim(),
);
// A tri-state, not a boolean: "already there" and "the write failed" are different
// outcomes, and giving them the same answer used to hide from the human exactly the
// failure this step was set up to catch.
check(
  'a repeat call appends nothing and says so through its own outcome',
  (await excludeWorktrees(REPO)).status === 'present',
  JSON.stringify(await excludeWorktrees(REPO)),
);
check(
  'the line is marked with its own marker — you can see who put it there',
  readFileSync(path.join(REPO, '.git', 'info', 'exclude'), 'utf8').includes(
    '# promptobus-exclude:v1 promptobus service-worktrees-promptobus',
  ),
);
check(
  'a write failure is its own outcome, with a reason, not a silent "already there"',
  await (async () => {
    const notRepo = path.join(SB, 'not-a-repository');
    mkdirSync(notRepo, { recursive: true });
    const r = await excludeWorktrees(notRepo);
    return r.status === 'failed' && typeof r.error === 'string' && r.error.length > 0;
  })(),
  JSON.stringify(await excludeWorktrees(path.join(SB, 'not-a-repository'))),
);

// The file belongs to someone else: it holds a human's own exclude lines, and it used to
// get rewritten in place. We check both that the foreign lines survive and the
// permissions — `rename` swaps out the whole file.
const EXCL = path.join(SB, 'excl');
mkdirSync(EXCL, { recursive: true });
git(EXCL, 'init', '-q', '-b', 'master');
const exclFile = path.join(EXCL, '.git', 'info', 'exclude');
mkdirSync(path.dirname(exclFile), { recursive: true });
writeFileSync(exclFile, '# a human line\nmy-junk/\n');
// `mode` on writeFileSync only takes effect when the file is CREATED, and `git init`
// already laid down its own `info/exclude` — we set the permissions with a separate
// chmod (the same trick as writeSecret).
chmodSync(exclFile, 0o600);
const exclAdded = await excludeWorktrees(EXCL);
check(
  "someone else's exclude lines survive the append",
  exclAdded.status === 'added' &&
    readFileSync(exclFile, 'utf8').includes('my-junk/') &&
    readFileSync(exclFile, 'utf8').includes('**/.promptobus-worktrees/'),
  readFileSync(exclFile, 'utf8'),
);
check(
  "someone else's file permissions do not slide to the defaults after the swap",
  (statSync(exclFile).mode & 0o777) === 0o600,
  (statSync(exclFile).mode & 0o777).toString(8),
);
check(
  'no temp write file is left behind',
  !readdirSync(path.dirname(exclFile)).some((f) => f.startsWith('.tmp-exclude')),
  readdirSync(path.dirname(exclFile)).join(', '),
);

// Write atomicity — via a hard link to the previous file. `rename` swaps out the
// directory entry: the old inode, and the link along with it, keeps its previous content.
// Writing in place would also change the link — that is, it would rewrite the file out
// from under whoever is reading it at that moment, and a process death in the middle of it
// would carry away someone else's lines.
const EXCL2 = path.join(SB, 'excl2');
mkdirSync(EXCL2, { recursive: true });
git(EXCL2, 'init', '-q', '-b', 'master');
const excl2File = path.join(EXCL2, '.git', 'info', 'exclude');
mkdirSync(path.dirname(excl2File), { recursive: true });
writeFileSync(excl2File, '# a human line\n');
const excl2Alias = path.join(SB, 'exclude-before-write');
linkSync(excl2File, excl2Alias);
check(
  "the write goes through tmp+rename, not over someone else's file",
  (await excludeWorktrees(EXCL2)).status === 'added' &&
    readFileSync(excl2Alias, 'utf8') === '# a human line\n' &&
    readFileSync(excl2File, 'utf8').includes('**/.promptobus-worktrees/'),
  readFileSync(excl2Alias, 'utf8'),
);

// The child calls the installed public interface from the linked checkout.
const linked = path.join(SB, 'exclude-linked');
git(REPO, 'worktree', 'add', '-q', '--detach', linked);
const shared = path.join(REPO, '.git', 'info', 'exclude');
const lock = shared + '.promptobus.lock';
const original = Buffer.from([35, 255, 13, 10]);
writeFileSync(shared, original);
chmodSync(shared, 0o640);
const rule = { owner: 'workspace', key: 'layout', pattern: '*.local' };
const ensure = { rule, action: 'ensure', expected: 'absent' };
const remove = { rule, action: 'remove', expected: 'owned' };
const stored = (dir) => {
  const root = realpathSync(dir);
  const { dev, ino } = statSync(root, { bigint: true });
  return createHash('sha256')
    .update(JSON.stringify([root, String(dev), String(ino), rule.key]))
    .digest('hex');
};
const marker = (dir) => '# promptobus-exclude:v1 workspace ' + stored(dir);
const text = () => readFileSync(shared, 'latin1');
const snap = await inspectGitExclude(linked, [rule]);
check(
  'public inspection reads the common file without modifying it',
  snap.status === 'inspected' &&
    snap.file === realpathSync(shared) &&
    snap.rules[0].before === 'absent' &&
    snap.rules[0].after === 'absent' &&
    original.equals(readFileSync(shared)) &&
    !existsSync(lock),
);

const { registeredCheckout } = await import('../lib/git-exclude.js');
const registration = realpathSync(git(linked, 'rev-parse', '--absolute-git-dir').stdout.trimEnd());
const common = realpathSync(path.join(REPO, '.git'));
const otherCommon = realpathSync(path.join(EXCL, '.git'));
const linkedFile = path.join(realpathSync(linked), '.git');
check(
  'registration belongs to the physical common directory and points back to this checkout',
  registeredCheckout(registration, common, linkedFile) &&
    !registeredCheckout(registration, otherCommon, linkedFile) &&
    !registeredCheckout(registration, common, path.join(realpathSync(REPO), '.git')),
);

const separateRoot = path.join(SB, 'separate-root');
const separateMetadata = path.join(SB, 'separate-metadata');
git(SB, 'init', '-q', '--separate-git-dir', separateMetadata, separateRoot);
const separateFile = path.join(separateMetadata, 'info', 'exclude');
const originalSeparate = readFileSync(separateFile);
const unbound = await applyGitExclude(separateRoot, [ensure]);
git(separateRoot, 'config', '--local', 'core.worktree', separateRoot);
const bound = await inspectGitExclude(separateRoot, [rule]);
check(
  'separate metadata requires independent confirmation of the physical checkout',
  unbound.code === 'unsafe-path' &&
    unbound.file === null &&
    originalSeparate.equals(readFileSync(separateFile)) &&
    !existsSync(separateFile + '.promptobus.lock') &&
    bound.status === 'inspected' &&
    bound.file === realpathSync(path.join(separateMetadata, 'info', 'exclude')),
);

function startWriter(checkout, change) {
  const args = [path.join(here, 'fixtures/git-exclude-writer.mjs'), checkout, realpathSync(lock)];
  if (change) args.push(JSON.stringify(change));
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  const result = once(child, 'close').then(([code]) => {
    if (code !== 0) throw new Error(`exclude writer exited ${code}: ${stdout}`);
    return JSON.parse(stdout);
  });
  const contended = Promise.race([
    once(child, 'message').then(([msg]) => msg === 'contended'),
    result.then(() => false),
  ]);
  return { contended, result };
}

mkdirSync(lock);
const workspaceWriter = startWriter(linked, ensure);
const serviceWriter = startWriter(REPO);
const blocked = await Promise.all([workspaceWriter.contended, serviceWriter.contended]);
const beforeRelease = text();
appendFileSync(shared, 'human/\n');
rmSync(lock, { recursive: true });
const [result, serviceResult] = await Promise.all([workspaceWriter.result, serviceWriter.result]);
check(
  'both writer processes meet EEXIST before the shared file changes and retain the subsequent edit',
  blocked.every(Boolean) &&
    beforeRelease === original.toString('latin1') &&
    result.status === 'changed' &&
    result.rules[0].after === 'owned' &&
    serviceResult.status === 'added' &&
    text().startsWith(beforeRelease + 'human/\n') &&
    text().includes(marker(linked)) &&
    text().includes('# promptobus-exclude:v1 promptobus service-worktrees') &&
    (statSync(shared).mode & 0o777) === 0o640,
);
const alias = path.join(SB, 'exclude-alias');
symlinkSync(linked, alias, 'junction');
const beforeReplay = text();
check(
  'checkout alias replays the original ensure without duplicating its marker',
  (await applyGitExclude(alias, [ensure])).status === 'unchanged' && text() === beforeReplay,
);

appendFileSync(shared, '!keep.local\n');
const selected = (name) => [
  git(REPO, 'check-ignore', '-q', '--', name).status,
  git(REPO, 'check-ignore', '-v', '--', name).stdout.split('\t')[0].split(':').at(-1),
];
const selection = () => JSON.stringify([selected('other.local'), selected('keep.local')]);
const beforeGroup = selection();
const second = await applyGitExclude(REPO, [ensure]);
check(
  'a second checkout owns a distinct hash and retains the Git pattern and negation',
  second.status === 'changed' &&
    second.rules[0].before === 'absent' &&
    second.rules[0].after === 'owned' &&
    stored(REPO) !== stored(linked) &&
    text().includes(marker(REPO)) &&
    text().includes(marker(linked)) &&
    beforeGroup ===
      JSON.stringify([
        [0, '*.local'],
        [1, '!keep.local'],
      ]) &&
    selection() === beforeGroup,
);

const both = text();
const firstPair = marker(REPO) + '\n' + rule.pattern + '\n';
writeFileSync(shared, both.replace(firstPair, firstPair + '!other.local\n'), 'latin1');
const split = text();
check(
  'removal refuses separated copies whose priority could change',
  (await applyGitExclude(linked, [remove])).code === 'conflict' && text() === split,
);
const laterSelection = selection();
const earlyRemoval = await applyGitExclude(REPO, [remove]);
check(
  'rollback of an earlier separated pair preserves the later Git selection',
  earlyRemoval.status === 'changed' &&
    earlyRemoval.rules[0].after === 'absent' &&
    text() === split.replace(firstPair, '') &&
    selection() === laterSelection,
);

const third = path.join(SB, 'exclude-third');
git(REPO, 'worktree', 'add', '-q', '--detach', third);
writeFileSync(shared, split, 'latin1');
const beforeThird = selection();
const thirdPair = marker(third) + '\n' + rule.pattern + '\n';
const addThird = await applyGitExclude(third, [ensure]);
check(
  'a third checkout inserts before separated copies and preserves Git selection',
  addThird.status === 'changed' &&
    text() === split.replace(firstPair, thirdPair + firstPair) &&
    beforeThird ===
      JSON.stringify([
        [0, '*.local'],
        [1, '!keep.local'],
      ]) &&
    selection() === beforeThird,
);
const crName = 'a\rb.local';
const crFile = firstPair + '!' + crName + '\n' + marker(linked) + '\n' + rule.pattern + '\n';
writeFileSync(shared, crFile);
const crBefore = selected(crName);
const crRemoval = await applyGitExclude(linked, [remove]);
check(
  'rollback keeps a later pair that overrides a user negation containing CR',
  crRemoval.code === 'conflict' &&
    text() === crFile &&
    JSON.stringify(crBefore) === JSON.stringify([0, '*.local']) &&
    JSON.stringify(selected(crName)) === JSON.stringify(crBefore),
);

for (const [pattern, name] of [
  ['*.local', 'x.local'],
  ['tail\\ ', 'tail '],
  ['tail\\\\', 'tail\\'],
]) {
  const withSpaces = pattern + '  \n!' + name.replace(/([\\ ])/g, '\\$1') + '\n';
  writeFileSync(shared, withSpaces);
  const padded = { ...rule, pattern };
  const state = (await inspectGitExclude(REPO, [padded])).rules[0].before;
  const before = selected(name);
  const kept = await applyGitExclude(REPO, [{ ...ensure, expected: state, rule: padded }]);
  check(
    'foreign trailing spaces preserve the selected negation for ' + JSON.stringify(pattern),
    state === 'foreign' &&
      kept.status === 'unchanged' &&
      text() === withSpaces &&
      before[0] === 1 &&
      before[1].startsWith('!') &&
      JSON.stringify(selected(name)) === JSON.stringify(before),
  );
}
writeFileSync(shared, '# user\n');
const prototypeRule = Object.create({
  get owner() {
    return rule.owner;
  },
  get key() {
    return rule.key;
  },
  get pattern() {
    return rule.pattern;
  },
});
const appliedPrototype = await applyGitExclude(REPO, [{ ...ensure, rule: prototypeRule }]);
check(
  'apply snapshots inherited public rule fields',
  appliedPrototype.status === 'changed' && text() === '# user\n' + firstPair,
);

for (const count of [1, 2, 3, 4]) {
  const pattern = '*.tmp' + '\\'.repeat(count);
  const filename = 'x.tmp' + '\\'.repeat(Math.floor(count / 2));
  writeFileSync(shared, '# user\n' + pattern + '\n');
  const native = selected(filename);
  writeFileSync(shared, '# user\n');
  const before = selected(filename);
  const write = await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, pattern } }]);
  const after = selected(filename);
  check(
    'Git and apply agree on ' + count + ' final backslashes',
    count % 2 === 1
      ? native[0] === 1 &&
          write.code === 'conflict' &&
          text() === '# user\n' &&
          JSON.stringify(after) === JSON.stringify(before)
      : native[0] === 0 &&
          before[0] === 1 &&
          write.status === 'changed' &&
          text() === '# user\n' + marker(REPO) + '\n' + pattern + '\n' &&
          JSON.stringify(after) === JSON.stringify(native),
  );
}

const keyReplacement = { ...rule, key: 'replacement' };
const replacementChange = { ...ensure, rule: keyReplacement };
for (const removeFirst of [true, false]) {
  const prior = '# user\n' + firstPair + '!keep.local\n';
  writeFileSync(shared, prior);
  const before = selection();
  const order = removeFirst ? [remove, replacementChange] : [replacementChange, remove];
  const replaced = await applyGitExclude(REPO, order);
  const after = selection();
  check(
    'replacing a key preserves the pattern position with remove first ' + removeFirst,
    replaced.status === 'changed' &&
      replaced.rules.find((r) => r.rule.key === keyReplacement.key)?.after === 'owned' &&
      !text().includes(marker(REPO)) &&
      text().startsWith('# user\n# promptobus-exclude:v1 workspace ') &&
      text().endsWith('\n*.local\n!keep.local\n') &&
      before ===
        JSON.stringify([
          [0, '*.local'],
          [1, '!keep.local'],
        ]) &&
      after === before,
  );
}

const paddedRule = { ...rule, pattern: rule.pattern + '  ' };
const paddedPair = marker(REPO) + '\n' + paddedRule.pattern + '\n';
const paddedFile = paddedPair + '!keep.local\n';
writeFileSync(shared, paddedFile);
const paddedSelection = selection();
const peerBefore = await inspectGitExclude(linked, [rule]);
const addPeer = await applyGitExclude(linked, [ensure]);
const peerSelection = selection();
check(
  'equivalent workspace spelling owns a separate pair before the original',
  peerBefore.rules?.[0].before === 'absent' &&
    addPeer.status === 'changed' &&
    text() === marker(linked) + '\n' + rule.pattern + '\n' + paddedFile &&
    paddedSelection ===
      JSON.stringify([
        [0, '*.local'],
        [1, '!keep.local'],
      ]) &&
    peerSelection === paddedSelection,
);
const peerBytes = readFileSync(shared);
check(
  'ownership still requires the exact bytes of the workspace pattern',
  (await inspectGitExclude(REPO, [paddedRule])).rules?.[0].before === 'owned' &&
    (await inspectGitExclude(REPO, [rule])).code === 'conflict' &&
    (await applyGitExclude(REPO, [remove])).code === 'conflict' &&
    readFileSync(shared).equals(peerBytes),
);
for (const surrogate of ['\ud800', '\udfff']) {
  writeFileSync(shared, '# user\n');
  const bytes = readFileSync(shared);
  const malformed = { ...rule, pattern: 'part' + surrogate + '.local' };
  const inspected = await inspectGitExclude(REPO, [malformed]);
  const applied = await applyGitExclude(REPO, [{ ...ensure, rule: malformed }]);
  check(
    'unpaired surrogate refuses inspection and apply without writing ' + surrogate.charCodeAt(0).toString(16),
    inspected.code === 'conflict' && applied.code === 'conflict' && readFileSync(shared).equals(bytes),
  );
}
for (const pattern of ['valid-\u{1f682}', 'valid-\ufffd']) {
  writeFileSync(shared, '# user\n');
  const applied = await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, pattern } }]);
  check(
    'UTF-8 rule round-trips ' + pattern,
    applied.status === 'changed' &&
      readFileSync(shared).equals(Buffer.from('# user\n' + marker(REPO) + '\n' + pattern + '\n')) &&
      selected(pattern)[0] === 0,
  );
}

writeFileSync(shared, firstPair);
const queried = { ...rule };
const inspectedRule = Object.create({
  get owner() {
    return queried.owner;
  },
  get key() {
    return queried.key;
  },
  get pattern() {
    return queried.pattern;
  },
});
const inspection = inspectGitExclude(REPO, [inspectedRule]);
Object.assign(queried, { owner: 'promptobus', key: 'other', pattern: '/different/' });
const answer = await inspection;
check(
  'inspection returns the original owned rule after the caller reuses its object',
  answer.status === 'inspected' &&
    answer.rules[0].before === 'owned' &&
    answer.rules[0].after === 'owned' &&
    answer.rules[0].rule.owner === rule.owner &&
    answer.rules[0].rule.key === rule.key &&
    answer.rules[0].rule.pattern === rule.pattern &&
    (await inspectGitExclude(REPO, [queried])).rules?.[0].before === 'absent' &&
    text() === firstPair,
);
for (const pattern of ['/', '!/', '/  ', '!/  ']) {
  const prior = '# user\n!cache/\n';
  writeFileSync(shared, prior);
  const inactive = { ...rule, pattern };
  const inspected = await inspectGitExclude(REPO, [inactive]);
  const applied = await applyGitExclude(REPO, [{ ...ensure, rule: inactive }]);
  check(
    'root-only pattern refuses inspection and apply ' + JSON.stringify(pattern),
    inspected.code === 'conflict' && applied.code === 'conflict' && text() === prior,
  );
}
writeFileSync(shared, '# user\n');
const cacheRule = { ...rule, pattern: '/cache/' };
const cacheWrite = await applyGitExclude(REPO, [{ ...ensure, rule: cacheRule }]);
check(
  'anchored directory pattern still matches only the root cache',
  cacheWrite.status === 'changed' &&
    cacheWrite.rules[0].after === 'owned' &&
    text() === '# user\n' + marker(REPO) + '\n/cache/\n' &&
    JSON.stringify(selected('cache/file')) === JSON.stringify([0, '/cache/']) &&
    selected('nested/cache/file')[0] === 1,
);
writeFileSync(shared, both, 'latin1');

const removed = await applyGitExclude(linked, [remove]);
const remaining = text();
check(
  'rollback preserves the other checkout, service pair, user bytes and Git selection',
  removed.status === 'changed' &&
    removed.rules[0].after === 'absent' &&
    !remaining.includes(marker(linked)) &&
    remaining.includes(firstPair) &&
    remaining.includes('# promptobus-exclude:v1 promptobus service-worktrees') &&
    remaining.startsWith(original.toString('latin1') + 'human/\n') &&
    selection() === beforeGroup,
);
check(
  'replaying checkout rollback is byte-identical',
  (await applyGitExclude(linked, [remove])).status === 'unchanged' && text() === remaining,
);

writeFileSync(shared, firstPair + rule.pattern + '\n');
const firstRemoval = await applyGitExclude(REPO, [remove]);
const repeatedRemoval = await applyGitExclude(REPO, [remove]);
check(
  'rollback replay leaves an identical user pattern foreign and byte-identical',
  firstRemoval.status === 'changed' &&
    firstRemoval.rules[0].after === 'foreign' &&
    repeatedRemoval.status === 'unchanged' &&
    repeatedRemoval.rules[0].before === 'foreign' &&
    repeatedRemoval.rules[0].after === 'foreign' &&
    text() === rule.pattern + '\n',
);

const legacy = '# promptobus: service worktrees of Promptobus workers\r\n**/.claude/worktrees/\r\n';
const legacyRule = { owner: 'promptobus', key: 'service-worktrees', pattern: '**/.claude/worktrees/' };
writeFileSync(shared, legacy);
const historical = await inspectGitExclude(REPO, [legacyRule]);
check(
  'a historical pattern remains foreign to both the public API and the service writer',
  historical.rules[0].before === 'foreign' &&
    (await applyGitExclude(REPO, [{ rule: legacyRule, expected: 'foreign', action: 'ensure' }])).status ===
      'unchanged' &&
    (await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status === 'present' &&
    text() === legacy,
);
writeFileSync(shared, '.claude/worktrees/\n');
check(
  'the previous service-directory spelling stays in place',
  (await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status === 'present' && text() === '.claude/worktrees/\n',
);

for (const ending of ['\n', '']) {
  const negative = '!**/.promptobus-worktrees/' + ending;
  writeFileSync(shared, negative);
  const added = await excludeWorktrees(REPO);
  const ignored = git(REPO, 'check-ignore', '-q', '--', '.promptobus-worktrees/example/file').status;
  const pattern = selected('.promptobus-worktrees')[1];
  check(
    `service exclusion supersedes a negation or refuses without writing (final LF: ${!!ending})`,
    ending
      ? added.status === 'added' && ignored === 0 && pattern === '**/.promptobus-worktrees/'
      : (added.status === 'failed' &&
          text() === negative &&
          ignored === 1 &&
          pattern === '!**/.promptobus-worktrees/') ||
          (added.status === 'added' && ignored === 0 && pattern === '**/.promptobus-worktrees/'),
  );
}

for (const spelling of ['.claude/worktrees/', '**/.claude/worktrees/']) {
  const userRules = spelling + '  \n!.claude/worktrees/\n';
  writeFileSync(shared, userRules);
  const service = await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL);
  check(
    `historical ${spelling} with trailing spaces preserves the following negation`,
    service.status === 'present' &&
      text() === userRules &&
      git(REPO, 'check-ignore', '-q', '--', '.claude/worktrees/example/file').status === 1,
  );
}
for (const initialLegacy of [false, true]) {
  const line = '.promptobus-worktrees/\n';
  writeFileSync(shared, initialLegacy ? line : '');
  mkdirSync(lock);
  const service = startWriter(REPO);
  const waited = await service.contended;
  writeFileSync(shared, initialLegacy ? '' : line);
  rmSync(lock, { recursive: true });
  const verdict = await service.result;
  check(
    `service decides under lock after a historical line is ${initialLegacy ? 'removed' : 'added'}`,
    waited &&
      (initialLegacy
        ? verdict.status === 'added' && text().includes('promptobus service-worktrees-promptobus')
        : verdict.status === 'present' && text() === line),
  );
}

const alternateService = { ...rule, pattern: '.claude/worktrees/' };
writeFileSync(shared, '');
await applyGitExclude(REPO, [{ ...ensure, rule: alternateService }]);
appendFileSync(shared, '!.claude/worktrees/\n');
const managedHistorical = text();
const historicalSelection = selected('.claude/worktrees');
check(
  'service recognizes an exact historical spelling in a foreign managed pair',
  (await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status === 'present' &&
    text() === managedHistorical &&
    historicalSelection[0] === 1 &&
    JSON.stringify(selected('.claude/worktrees')) === JSON.stringify(historicalSelection),
);

const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const bomRules = Buffer.concat([bom, Buffer.from('*.local\r\n!keep.local\r\n')]);
writeFileSync(shared, bomRules);
const bomSelection = selection();
const bomBefore = await inspectGitExclude(REPO, [rule]);
const bomEnsure = await applyGitExclude(REPO, [{ ...ensure, expected: 'foreign' }]);
check(
  'Git and the API recognize the first foreign pattern after a UTF-8 BOM',
  bomBefore.rules[0].before === 'foreign' &&
    bomEnsure.status === 'unchanged' &&
    bomRules.equals(readFileSync(shared)) &&
    selection() === bomSelection &&
    selected('keep.local')[1] === '!keep.local',
);
const leadingPair = Buffer.concat([bom, Buffer.from(firstPair + '!keep.local\n')]);
writeFileSync(shared, leadingPair);
const bomOwn = await inspectGitExclude(REPO, [rule]);
const bomRemove = await applyGitExclude(REPO, [remove]);
check(
  'removing the first owned pair leaves the UTF-8 BOM at byte zero',
  bomOwn.rules[0].before === 'owned' &&
    bomRemove.status === 'changed' &&
    Buffer.concat([bom, Buffer.from('!keep.local\n')]).equals(readFileSync(shared)),
);
writeFileSync(shared, bom);
const bomOnlyAdd = await applyGitExclude(REPO, [ensure]);
const bomOnlyPair = readFileSync(shared);
const bomOnlyRemove = await applyGitExclude(REPO, [remove]);
check(
  'a BOM-only file round-trips through adding and removing its first pair',
  bomOnlyAdd.status === 'changed' &&
    bomOnlyPair.equals(Buffer.concat([bom, Buffer.from(firstPair)])) &&
    bomOnlyRemove.status === 'changed' &&
    readFileSync(shared).equals(bom),
);

const provider = { owner: 'promptobus', key: 'local-provider', pattern: '*.local' };
const subscriber = { ...provider, key: 'local-subscriber' };
for (const reversed of [false, true]) {
  writeFileSync(shared, '');
  await applyGitExclude(REPO, [{ rule: provider, expected: 'absent', action: 'ensure' }]);
  const starting = text();
  const changes = [
    { rule: provider, expected: 'owned', action: 'remove' },
    { rule: subscriber, expected: 'foreign', action: 'ensure' },
  ];
  const incompatible = await applyGitExclude(REPO, reversed ? changes.reverse() : changes);
  check(
    `a batch cannot remove the only pattern retained by another ensure (reversed: ${reversed})`,
    incompatible.code === 'conflict' && text() === starting,
  );
}
writeFileSync(shared, '');
await applyGitExclude(REPO, [{ rule: provider, expected: 'absent', action: 'ensure' }]);
appendFileSync(shared, '*.local\n');
const compatible = await applyGitExclude(REPO, [
  { rule: provider, expected: 'owned', action: 'remove' },
  { rule: subscriber, expected: 'foreign', action: 'ensure' },
]);
check(
  'a batch can remove one owner while the promised foreign pattern survives',
  compatible.status === 'changed' &&
    compatible.rules.every((item) => item.after === 'foreign') &&
    text() === '*.local\n',
);

writeFileSync(shared, '');
const submitted = [
  { ...ensure, rule: { ...rule } },
  { ...ensure, rule: { ...rule, key: 'second', pattern: 'second/' } },
];
const intended = structuredClone(submitted);
mkdirSync(lock);
const pending = applyGitExclude(REPO, submitted);
submitted.reverse();
submitted[0].expected = 'foreign';
submitted[1].rule.pattern = 'updated/';
submitted.length = 0;
rmSync(lock, { recursive: true });
const captured = await pending;
const capturedRules = await inspectGitExclude(
  REPO,
  intended.map((item) => item.rule),
);
check(
  'queued ensures use a private snapshot of the submitted tuples and nested rules',
  captured.status === 'changed' &&
    captured.rules.length === intended.length &&
    captured.rules.every(
      (item, i) =>
        item.rule.key === intended[i].rule.key &&
        item.rule.pattern === intended[i].rule.pattern &&
        item.before === 'absent' &&
        item.after === 'owned',
    ) &&
    capturedRules.rules.every((item) => item.before === 'owned'),
);

writeFileSync(shared, firstPair + '# user');
const mismatch = { rule: { ...rule, pattern: 'other' }, expected: 'owned', action: 'remove' };
const saved = text();
check(
  'a changed ownership proof refuses the whole batch before writing',
  (await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, key: 'earlier', pattern: 'other/' } }, mismatch]))
    .code === 'conflict' && text() === saved,
);
appendFileSync(shared, '\n' + firstPair);
const duplicate = text();
check(
  'a duplicate marker refuses inspection and apply without changing bytes',
  (await inspectGitExclude(REPO, [rule])).code === 'conflict' &&
    (await applyGitExclude(REPO, [remove])).code === 'conflict' &&
    text() === duplicate,
);
writeFileSync(shared, '# user text without newline');
const invalid = [
  { ...rule, key: 'Upper' },
  { ...rule, pattern: '# inert' },
  { ...rule, pattern: 'x\ny' },
  { ...rule, pattern: '' },
];
check(
  'invalid keys and inactive or multiline patterns refuse the write',
  (await Promise.all(invalid.map((item) => applyGitExclude(REPO, [{ ...ensure, rule: item }])))).every(
    (r) => r.code === 'conflict',
  ) && text() === '# user text without newline',
);
const escaped = { ...rule, pattern: '\\#literal\\ ' };
const inserted = await applyGitExclude(REPO, [{ ...ensure, rule: escaped }]);
const escapedPresent = text().includes('\n\\#literal\\ \n');
const rolledBack = await applyGitExclude(REPO, [{ ...remove, rule: escaped }]);
check(
  'escaped patterns round-trip beside a final unterminated user line',
  inserted.status === 'changed' &&
    escapedPresent &&
    rolledBack.status === 'changed' &&
    text() === '# user text without newline',
);

const externalFile = path.join(SB, 'foreign-exclude-file');
writeFileSync(externalFile, 'outside');
rmSync(shared);
symlinkSync(externalFile, shared);
const redirected = await applyGitExclude(REPO, [ensure]);
const suppliedFile = await applyGitExclude(externalFile, [ensure]);
check(
  'a redirected exclude file and a supplied external file path confer no write authority',
  redirected.code === 'unsafe-path' &&
    redirected.file === null &&
    suppliedFile.code === 'unsafe-path' &&
    suppliedFile.file === null &&
    readFileSync(externalFile, 'utf8') === 'outside' &&
    !existsSync(lock),
);
rmSync(shared);
const missing = await inspectGitExclude(REPO, [rule]);
check('inspecting a missing file leaves it missing', missing.status === 'inspected' && !existsSync(shared));
mkdirSync(lock);
const busy = await applyGitExclude(linked, [ensure]);
check(
  'a held common lock returns busy without creating the missing file',
  busy.status === 'refused' && busy.code === 'busy' && !existsSync(shared) && existsSync(lock),
);
rmSync(lock, { recursive: true });

mkdirSync(path.join(lock, '.reclaim'), { recursive: true });
writeFileSync(path.join(lock, '.reclaim', 'owner'), JSON.stringify({ pid: process.pid }));
const reclaimBusy = await applyGitExclude(linked, [ensure]);
check(
  'live lock reclamation reports busy with its reason and leaves the target missing',
  reclaimBusy.code === 'busy' &&
    reclaimBusy.reason.includes('live reclamation holder') &&
    !existsSync(shared) &&
    existsSync(path.join(lock, '.reclaim', 'owner')),
);
rmSync(lock, { recursive: true });

mkdirSync(lock);
const originalCheckout = startWriter(linked, ensure);
const generationWaited = await originalCheckout.contended;
const movedRegistration = git(REPO, 'worktree', 'move', linked, path.join(SB, 'previous-exclude-linked'));
const replaced = git(REPO, 'worktree', 'add', '-q', '--detach', linked);
rmSync(lock, { recursive: true });
const generationResult = await originalCheckout.result;
check(
  'queued writer refuses a new checkout registered at the original path',
  generationWaited &&
    movedRegistration.status === 0 &&
    replaced.status === 0 &&
    generationResult.code === 'unsafe-path' &&
    generationResult.file === null &&
    !existsSync(shared) &&
    !existsSync(lock),
);

// --- git output ceiling -----------------------------------------------
//
// `spawnSync`'s default megabyte cap swaps out the answer on exactly the directory that
// needs it most: a truly dirty worktree exceeds it, the process gets killed, and the clone
// reads as "git did not answer" instead of "has uncommitted changes". The fixture is real:
// five thousand files with long names produce more than a megabyte of `status --porcelain`
// (measured at 1.2 MB, the whole check takes about 0.4 s).
const BIG = path.join(SB, 'big');
mkdirSync(BIG, { recursive: true });
git(BIG, 'init', '-q', '-b', 'master');
writeFileSync(path.join(BIG, 'f'), 'first\n');
git(BIG, 'add', '.');
git(BIG, 'commit', '-qm', 'first');
const BIGWT = path.join(BIG, '.claude', 'worktrees', 'big');
git(BIG, 'worktree', 'add', '-q', '-b', 'worktree-a2a-big', BIGWT);
const longName = 'x'.repeat(240);
for (let i = 0; i < 5000; i += 1) writeFileSync(path.join(BIGWT, `${longName}-${i}`), '');
const bigStatus = git(BIGWT, 'status', '--porcelain');
check(
  'fixture: status output exceeds the default megabyte',
  bigStatus.stdout.length > 1024 * 1024,
  String(bigStatus.stdout.length),
);
const bigInfo = inspectWorktree(BIG, BIGWT, 'master');
check(
  'a very dirty worktree reads as dirty, not as "git did not answer"',
  bigInfo.dirty === true,
  JSON.stringify(bigInfo),
);

// --- session liveness: "alive" versus "stale" -------------------------
// A live background session prints a pid; a record that has outlived its daemon does not
// (captured from a live spawn and stop on claude 2.1.241).
const LIVE = { id: 'a6110205', kind: 'background', pid: 7506, status: 'idle', state: 'done' };
const GHOST = { id: '72c77534', kind: 'background', state: 'blocked' };
check('a record with a pid — alive', sessionLiveness(LIVE, [LIVE, GHOST]) === 'alive');
check(
  'a record without a pid, where pid is otherwise printed — stale',
  sessionLiveness(GHOST, [LIVE, GHOST]) === 'stale',
  sessionLiveness(GHOST, [LIVE, GHOST]),
);
check('no record at all — dead', sessionLiveness(null, [LIVE]) === 'dead');
// Self-calibration: a claude build that does not print pid at all must not turn every live
// session into a ghost — no signal means no evidence.
check(
  'nobody prints a pid — the previous behavior, not mass death',
  sessionLiveness({ name: 'x', status: 'running' }, [{ name: 'x', status: 'running' }]) === 'alive',
);
check('no list passed — also the previous behavior', sessionLiveness({ name: 'x' }) === 'alive');

// The session name is deterministic, and a ghost does not vanish from the list: after
// restarting a worker at the same address, two records sit under one name. Taking the
// first match means handing back the ghost — spawn would report its id, and status would
// call the live one "stale".
const DUP = 'a2a · task · repo · 0826-1048';
const dupList = [
  { id: 'old', name: DUP, state: 'blocked' },
  { id: 'new-one', name: DUP, pid: 999, state: 'working' },
];
check(
  'two records under one name: the live one is chosen, not the first match',
  findSession(dupList, DUP)?.id === 'new-one',
  JSON.stringify(findSession(dupList, DUP)),
);
check(
  'no live record among the matches — return what is there, not null',
  findSession([dupList[0], { id: 'x', pid: 7, name: 'another' }], DUP)?.id === 'old',
);

// --- confirming a session's liftoff -------------------------------------
const seenAfter = (n) => {
  let i = 0;
  return () => (i++ < n ? [] : [{ id: 'z', name: 'a2a · test', pid: 5 }]);
};
check(
  'spawn: the session did not appear right away — we wait for it, rather than burying it',
  (await awaitSession('a2a · test', { tries: 3, delayMs: 1, sessions: seenAfter(2) })).state === 'alive',
);
const ghostOnly = () => [
  { id: 'ghost', name: 'a2a · test', state: 'blocked' },
  { id: 'foreign', name: 'another', pid: 3 },
];
const onlyGhost = await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: ghostOnly });
check(
  'spawn: only a ghost sits under the name — that is NOT "raised"',
  onlyGhost.state === 'dead' && onlyGhost.ghost?.id === 'ghost',
  JSON.stringify(onlyGhost),
);

check(
  'spawn: no session across every attempt — dead',
  (await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: () => [] })).state === 'dead',
);
check(
  'spawn: claude agents output was not parsed — unknown, not dead',
  (await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: () => null })).state === 'unknown',
);
check(
  'spawn: session found — awaitSession returns the record itself, not just the state',
  (await awaitSession('a2a · test', { tries: 1, delayMs: 1, sessions: seenAfter(0) })).session?.id === 'z',
);
// Two sources of id need an order, not just presence: parsing `claude --bg` output guesses
// the id from free text, while a record from the session list actually knows it. A
// reversed order would silently write the guessed value into the participant — with a live
// record right there for the taking.
const BG_OUT = 'backgrounded · cafe12 · a2a-worker';
check(
  'spawn: the session id comes from the list, not from parsing output',
  spawnedSessionId({ state: 'alive', session: { id: 'z' } }, BG_OUT) === 'z' && parseSessionId(BG_OUT) !== 'z',
  `${spawnedSessionId({ state: 'alive', session: { id: 'z' } }, BG_OUT)} vs ${parseSessionId(BG_OUT)}`,
);
check(
  'spawn: no list — the id still comes from parsing output, it does not vanish',
  spawnedSessionId({ state: 'unknown', session: null }, BG_OUT) === parseSessionId(BG_OUT),
  String(spawnedSessionId({ state: 'unknown', session: null }, BG_OUT)),
);
// A token the spare pattern pulls out of free text is not an identifier, and no record takes it as one.
const TOKEN_OUT = 'agent: run42x started';
check(
  'spawn: a parsed token that is not in the shape of a session id binds nothing',
  parseSessionId(TOKEN_OUT) === 'run42x' && spawnedSessionId({ state: 'unknown', session: null }, TOKEN_OUT) === null,
  `${parseSessionId(TOKEN_OUT)} · ${spawnedSessionId({ state: 'unknown', session: null }, TOKEN_OUT)}`,
);

// Review note: the session registry moved into liftoff.js so the two files would not
// import each other. A cycle in ESM is harmless today, and the suite is green with it —
// there is no way to see it except by looking at the imports. So the check is mechanical:
// it is what keeps the boundary going forward, and the price of the cycle is that the very
// first edit reading the other module at the top level will hit a TDZ. The names, though,
// remain available from spawn.js: this very file takes them from there (the import above),
// meaning the re-export is verified by every check in this block.
const liftoffSrc = readFileSync(sourceFile(path.join(here, '..', 'lib', 'liftoff.js')), 'utf8');
check(
  'review note: liftoff.js does not import spawn.js — there is no cycle between them',
  !/^\s*import\s[^;]*from\s+'\.\/spawn\.js'/m.test(liftoffSrc),
  liftoffSrc
    .split('\n')
    .filter((l) => /from '\.\/spawn\.js'/.test(l))
    .join(' | ') || 'no imports',
);

// --- worktree generation, dual-root excludes, resume, continuity, and prune ----------
const { ownedServiceFixture, snapshotOfList, stubCommand, writeHostConfig } = await import('./sandbox.mjs');
const { capture, expectFail } = await import('./console.mjs');
const store = await import(path.join(here, '..', 'lib', 'store.js'));
const { planSpawn, spawn: spawnWorker } = await import(path.join(here, '..', 'lib', 'spawn.js'));
const { done } = await import(path.join(here, '..', 'lib', 'done.js'));
const { sweep } = await import(path.join(here, '..', 'lib', 'sweep.js'));
const { prune, sweepJournals, PRUNE_DEFAULT_DAYS } = await import(path.join(here, '..', 'lib', 'prune.js'));
const { createRegistry } = await import(path.join(here, '..', 'dist', 'index.js'));
const { claudeDriver } = await import(path.join(here, '..', 'lib', 'driver-claude.js'));

const GEN_SB = path.join(realpathSync(SB), 'generation-suite');
mkdirSync(GEN_SB, { recursive: true });
const WS_GEN = path.join(GEN_SB, 'ws');
mkdirSync(WS_GEN, { recursive: true });
writeHostConfig(WS_GEN, { tools: ['claude'] });
writeFileSync(path.join(WS_GEN, 'AGENTS.md'), 'workspace\n');
const HOME_GEN = path.join(WS_GEN, '.promptobus');
const CLONE_GEN = path.join(WS_GEN, 'repos', 'team', 'svc');
mkdirSync(CLONE_GEN, { recursive: true });
git(CLONE_GEN, 'init', '-q', '-b', 'main');
writeFileSync(path.join(CLONE_GEN, 'AGENTS.md'), 'repo\n');
writeFileSync(path.join(CLONE_GEN, 'a.txt'), 'v1\n');
git(CLONE_GEN, 'add', '.');
git(CLONE_GEN, 'commit', '-qm', 'init');

const OTHER_CLONE = path.join(GEN_SB, 'foreign-clone');
mkdirSync(OTHER_CLONE, { recursive: true });
git(OTHER_CLONE, 'init', '-q', '-b', 'main');
writeFileSync(path.join(OTHER_CLONE, 'b.txt'), 'foreign\n');
git(OTHER_CLONE, 'add', '.');
git(OTHER_CLONE, 'commit', '-qm', 'foreign');

// 1. Neutral creation root & independent exclude rules for both roots
check(
  'new worktrees use .promptobus-worktrees while legacy .claude/worktrees remains recognized',
  WORKTREE_DIR_REL === PROMPTOBUS_WORKTREE_DIR_REL &&
    WORKTREE_DIR_REL === '.promptobus-worktrees' &&
    LEGACY_WORKTREE_DIR_REL === path.join('.claude', 'worktrees'),
);

const EXCL_DUAL = path.join(GEN_SB, 'excl-dual');
mkdirSync(EXCL_DUAL, { recursive: true });
git(EXCL_DUAL, 'init', '-q', '-b', 'main');
const dualExcludeFile = path.join(EXCL_DUAL, '.git', 'info', 'exclude');
writeFileSync(dualExcludeFile, '# user comment\n!.claude/worktrees/\n');
const legacyExclAdd = await excludeWorktrees(EXCL_DUAL, LEGACY_WORKTREE_DIR_REL);
const newExclAdd = await excludeWorktrees(EXCL_DUAL, PROMPTOBUS_WORKTREE_DIR_REL);
const newExclRepeat = await excludeWorktrees(EXCL_DUAL, PROMPTOBUS_WORKTREE_DIR_REL);
const dualText = readFileSync(dualExcludeFile, 'utf8');
check(
  'excludeWorktrees manages .claude/worktrees and .promptobus-worktrees independently without conflating rules',
  legacyExclAdd.status === 'added' &&
    legacyExclAdd.pattern === '**/.claude/worktrees/' &&
    newExclAdd.status === 'added' &&
    newExclAdd.pattern === '**/.promptobus-worktrees/' &&
    newExclRepeat.status === 'present' &&
    dualText.includes('# user comment\n') &&
    dualText.includes('# promptobus-exclude:v1 promptobus service-worktrees\n**/.claude/worktrees/\n') &&
    dualText.includes('# promptobus-exclude:v1 promptobus service-worktrees-promptobus\n**/.promptobus-worktrees/\n') &&
    git(EXCL_DUAL, 'check-ignore', '-q', '--', '.claude/worktrees/x/f').status === 0 &&
    git(EXCL_DUAL, 'check-ignore', '-q', '--', '.promptobus-worktrees/x/f').status === 0,
  dualText,
);

const EXCL_ONLY_OLD = path.join(GEN_SB, 'excl-only-old');
mkdirSync(EXCL_ONLY_OLD, { recursive: true });
git(EXCL_ONLY_OLD, 'init', '-q', '-b', 'main');
writeFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), '.claude/worktrees/\n');
const onlyOldNew = await excludeWorktrees(EXCL_ONLY_OLD, PROMPTOBUS_WORKTREE_DIR_REL);
check(
  'presence of legacy .claude/worktrees/ rule does not satisfy .promptobus-worktrees',
  onlyOldNew.status === 'added' &&
    readFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), 'utf8').includes('**/.promptobus-worktrees/') &&
    readFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), 'utf8').includes('.claude/worktrees/\n'),
);

check(
  'worktreeExcludeRoot selects the matching root for each path',
  worktreeExcludeRoot(CLONE_GEN, path.join(CLONE_GEN, '.promptobus-worktrees', 'w1')) === PROMPTOBUS_WORKTREE_DIR_REL &&
    worktreeExcludeRoot(CLONE_GEN, path.join(CLONE_GEN, '.claude', 'worktrees', 'w1')) === LEGACY_WORKTREE_DIR_REL,
);

// 2. Generation marker written in git rev-parse --absolute-git-dir, invisible to git status, distinct across recreation
const GEN_WT = path.join(CLONE_GEN, '.claude', 'worktrees', 'gen-probe');
const genBranch = 'worktree-promptobus-gen-probe';
const madeGen1 = createWorktree(CLONE_GEN, GEN_WT, genBranch, 'main');
const adminDir1 = realpathSync(git(GEN_WT, 'rev-parse', '--absolute-git-dir').stdout.trim());
const markerPath1 = path.join(adminDir1, WORKTREE_MARKER_FILE);
const markerJson1 = existsSync(markerPath1) ? JSON.parse(readFileSync(markerPath1, 'utf8')) : null;
check(
  'createWorktree writes random generation marker into git admin dir without dirtying git status',
  madeGen1.created &&
    typeof madeGen1.generation === 'string' &&
    madeGen1.generation.length > 0 &&
    existsSync(markerPath1) &&
    markerJson1?.generation === madeGen1.generation &&
    verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen1.generation).ok &&
    git(GEN_WT, 'status', '--porcelain', '--untracked-files=all').stdout.trim() === '',
  JSON.stringify({ madeGen1, markerJson1 }),
);
git(CLONE_GEN, 'worktree', 'remove', GEN_WT);
const madeGen2 = createWorktree(CLONE_GEN, GEN_WT, genBranch, 'main');
check(
  'recreating worktree at same path and branch generates a different generation',
  madeGen2.created &&
    madeGen2.reused &&
    typeof madeGen2.generation === 'string' &&
    madeGen2.generation !== madeGen1.generation &&
    verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen2.generation).ok &&
    !verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen1.generation).ok,
  JSON.stringify({ g1: madeGen1.generation, g2: madeGen2.generation }),
);
git(CLONE_GEN, 'worktree', 'remove', GEN_WT);
git(CLONE_GEN, 'branch', '-D', genBranch);

// 3. spawn writes generation to both task and participant, resumes both roots, and prints exclude hint by actual rule
const STUB_BIN = path.join(GEN_SB, 'bin');
const STUB_BG = path.join(GEN_SB, 'spawned.json');
stubCommand(
  STUB_BIN,
  'claude',
  `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1] ?? '';
  const nativeId = args[args.indexOf('--session-id') + 1];
  writeFileSync(${JSON.stringify(STUB_BG)}, JSON.stringify({ name, nativeId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId, argv: args, pid: ${process.pid} });
  process.stdout.write('backgrounded · cafe88 · ' + name + '\\n');
  process.exit(0);
}
if (args[0] === 'agents' && existsSync(${JSON.stringify(STUB_BG)})) {
  const raised = JSON.parse(readFileSync(${JSON.stringify(STUB_BG)}, 'utf8'));
  process.stdout.write(JSON.stringify([{ id: 'sess-gen-spawn', name: raised.name, status: 'running', sessionId: raised.nativeId }]));
  process.exit(0);
}
process.stdout.write('[]');`,
);
const SPAWN_BRIEF = path.join(GEN_SB, 'brief.md');
writeFileSync(SPAWN_BRIEF, '# Worktree generation check\n\nVerify resume and continuity.\n');
const priorHome = process.env.PROMPTOBUS_HOME;
const priorPath = process.env.PATH;
const priorWarden = process.env.PROMPTOBUS_WARDEN;
const priorClaudeConfig = process.env.CLAUDE_CONFIG_DIR;
const claudeConfigDir = path.join(GEN_SB, 'claude-config');
mkdirSync(claudeConfigDir, { mode: 0o700, recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.PROMPTOBUS_HOME = HOME_GEN;
process.env.PATH = `${STUB_BIN}${path.delimiter}${path.join(here, '..', 'node_modules', '.bin')}${path.delimiter}${priorPath ?? ''}`;
process.env.PROMPTOBUS_WARDEN = 'off';
const spawnService = ownedServiceFixture();
store.bindSessionIdentity(() => ({ id: 'owner-gen-suite' }));
try {
  const SPAWN_TASK = 'wtgen-spawn-t20261206-010000';
  store.createTask(HOME_GEN, { id: SPAWN_TASK, title: 'worktree generation spawn', owner: 'owner-gen-suite' });
  await capture(() =>
    spawnWorker(WS_GEN, {
      repo: 'repos/team/svc',
      brief: SPAWN_BRIEF,
      task: SPAWN_TASK,
      worker: 'genone',
      harness: 'claude',
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  const spawnedTask = store.readTask(HOME_GEN, SPAWN_TASK);
  const spawnedP = store.participantOf(spawnedTask, 'worker:genone');
  const spawnedAdmin = realpathSync(git(spawnedP.metadata.worktree, 'rev-parse', '--absolute-git-dir').stdout.trim());
  const spawnedMarker = JSON.parse(readFileSync(path.join(spawnedAdmin, WORKTREE_MARKER_FILE), 'utf8'));
  check(
    'spawn records worktreeGeneration in both participant and task records matching promptobus-owner.json under .promptobus-worktrees',
    typeof spawnedP?.metadata?.worktreeGeneration === 'string' &&
      spawnedP.metadata.worktree.startsWith(path.join(CLONE_GEN, '.promptobus-worktrees') + path.sep) &&
      spawnedTask.adapter?.worktreeGenerations?.['worker:genone'] === spawnedP.metadata.worktreeGeneration &&
      spawnedMarker.generation === spawnedP.metadata.worktreeGeneration,
    JSON.stringify({
      p: spawnedP?.metadata?.worktreeGeneration,
      t: spawnedTask.adapter?.worktreeGenerations,
      m: spawnedMarker,
    }),
  );

  // Resume a participant recorded under .promptobus-worktrees even while WORKTREE_DIR_REL is .claude/worktrees
  const NEW_ROOT_TASK = 'wtgen-newroot-t20261206-020000';
  store.createTask(HOME_GEN, { id: NEW_ROOT_TASK, title: 'resume new root', owner: 'owner-gen-suite' });
  const newRootWt = path.join(CLONE_GEN, PROMPTOBUS_WORKTREE_DIR_REL, 'promptobus-svc-newroot');
  const newRootBranch = 'worktree-promptobus-svc-newroot';
  const newRootMade = createWorktree(CLONE_GEN, newRootWt, newRootBranch, 'main');
  writeFileSync(path.join(newRootWt, 'kept-diff.txt'), 'resumed work\n');
  git(newRootWt, 'add', 'kept-diff.txt');
  git(newRootWt, 'commit', '-qm', 'resumed work');
  store.upsertParticipant(
    HOME_GEN,
    NEW_ROOT_TASK,
    store.participantRecord('worker:newroot', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'dead-newroot-ref',
      repo: 'repos/team/svc',
      repoAbs: CLONE_GEN,
      worktree: newRootWt,
      worktreeName: 'promptobus-svc-newroot',
      branch: newRootBranch,
      worktreeGeneration: newRootMade.generation,
    }),
  );
  store.recordWorktreeGeneration(HOME_GEN, NEW_ROOT_TASK, 'worker:newroot', newRootMade.generation);
  const resumedNewPlan = await planSpawn(WS_GEN, {
    repo: 'repos/team/svc',
    brief: SPAWN_BRIEF,
    task: NEW_ROOT_TASK,
    worker: 'newroot',
    harness: 'claude',
    sessions: {},
  });
  check(
    'planSpawn resumes recorded absolute metadata.worktree under .promptobus-worktrees',
    resumedNewPlan.worktreePath === newRootWt && resumedNewPlan.knownWorktreeGeneration === newRootMade.generation,
    JSON.stringify({ path: resumedNewPlan.worktreePath, expected: newRootWt }),
  );

  // Manual exclude hint names the actual rule for the tree being lifted (.promptobus-worktrees vs .claude/worktrees)
  const excludeFilePath = path.join(CLONE_GEN, '.git', 'info', 'exclude');
  const excludeLock = `${excludeFilePath}.promptobus.lock`;
  mkdirSync(excludeLock, { recursive: true });
  rmSync(STUB_BG, { force: true });
  const hintNewRootOut = await capture(() =>
    spawnWorker(WS_GEN, {
      repo: 'repos/team/svc',
      brief: SPAWN_BRIEF,
      task: NEW_ROOT_TASK,
      worker: 'newroot',
      harness: 'claude',
      sessions: {},
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  rmSync(excludeLock, { recursive: true, force: true });
  check(
    'spawn manual exclude hint names **/.promptobus-worktrees/ when resuming a .promptobus-worktrees tree',
    hintNewRootOut.includes('**/.promptobus-worktrees/ in .git/info/exclude') &&
      !hintNewRootOut.includes('**/.claude/worktrees/ in .git/info/exclude'),
    hintNewRootOut,
  );
  const resumedNewRecord = store.participantOf(store.readTask(HOME_GEN, NEW_ROOT_TASK), 'worker:newroot');
  check(
    'resumed .promptobus-worktrees worker keeps its path, worktreeGeneration, and branch commit',
    resumedNewRecord?.metadata?.worktree === newRootWt &&
      resumedNewRecord?.metadata?.worktreeGeneration === newRootMade.generation &&
      existsSync(path.join(newRootWt, 'kept-diff.txt')),
  );

  // Resume a legacy participant without worktreeGeneration — allowed, and does NOT invent generation or marker
  const LEGACY_RESUME_TASK = 'wtgen-legacy-res-t20261206-030000';
  store.createTask(HOME_GEN, { id: LEGACY_RESUME_TASK, title: 'legacy resume', owner: 'owner-gen-suite' });
  const legacyWt = path.join(CLONE_GEN, '.claude', 'worktrees', 'legacy-resume');
  const legacyBranch = 'worktree-promptobus-legacy-resume';
  git(CLONE_GEN, 'worktree', 'add', '-q', '-b', legacyBranch, legacyWt, 'main');
  const legacyAdmin = realpathSync(git(legacyWt, 'rev-parse', '--absolute-git-dir').stdout.trim());
  store.upsertParticipant(
    HOME_GEN,
    LEGACY_RESUME_TASK,
    store.participantRecord('worker:legres', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'dead-legres-ref',
      repo: 'repos/team/svc',
      repoAbs: CLONE_GEN,
      worktree: legacyWt,
      worktreeName: 'legacy-resume',
      branch: legacyBranch,
    }),
  );
  rmSync(STUB_BG, { force: true });
  await capture(() =>
    spawnWorker(WS_GEN, {
      repo: 'repos/team/svc',
      brief: SPAWN_BRIEF,
      task: LEGACY_RESUME_TASK,
      worker: 'legres',
      harness: 'claude',
      sessions: {},
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  const legResTask = store.readTask(HOME_GEN, LEGACY_RESUME_TASK);
  const legResP = store.participantOf(legResTask, 'worker:legres');
  check(
    'legacy resume continues at recorded worktree without fabricating generation or marker',
    legResP?.metadata?.worktree === legacyWt &&
      legResP?.metadata?.worktreeGeneration === undefined &&
      legResTask.adapter?.worktreeGenerations === undefined &&
      !existsSync(path.join(legacyAdmin, WORKTREE_MARKER_FILE)),
  );

  // Ambiguity / mismatch refusals on resume BEFORE any new git worktree add
  const foreignResumeWt = path.join(OTHER_CLONE, '.claude', 'worktrees', 'foreign-res');
  git(OTHER_CLONE, 'worktree', 'add', '-q', '-b', 'worktree-foreign-res', foreignResumeWt, 'main');
  const AMBIG_TASK = 'wtgen-ambig-t20261206-040000';
  store.createTask(HOME_GEN, { id: AMBIG_TASK, title: 'ambiguous resume', owner: 'owner-gen-suite' });
  store.upsertParticipant(
    HOME_GEN,
    AMBIG_TASK,
    store.participantRecord('worker:foreignwt', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'dead-foreignwt',
      repo: 'repos/team/svc',
      repoAbs: CLONE_GEN,
      worktree: foreignResumeWt,
      worktreeName: 'foreign-res',
      branch: 'worktree-foreign-res',
    }),
  );
  const foreignResumeErr = await planSpawn(WS_GEN, {
    repo: 'repos/team/svc',
    brief: SPAWN_BRIEF,
    task: AMBIG_TASK,
    worker: 'foreignwt',
    harness: 'claude',
    sessions: {},
  }).then(
    () => null,
    (e) => e.message,
  );
  check(
    'planSpawn refuses a recorded worktree belonging to a different Git repository',
    typeof foreignResumeErr === 'string' && /different git repository/.test(foreignResumeErr),
    String(foreignResumeErr),
  );

  const missingWtPath = path.join(CLONE_GEN, '.promptobus-worktrees', 'missing-branch-elsewhere');
  const elsewhereWtPath = path.join(CLONE_GEN, '.claude', 'worktrees', 'elsewhere-holder');
  const conflictBranch = 'worktree-promptobus-svc-conflict';
  git(CLONE_GEN, 'worktree', 'add', '-q', '-b', conflictBranch, elsewhereWtPath, 'main');
  store.upsertParticipant(
    HOME_GEN,
    AMBIG_TASK,
    store.participantRecord('worker:elsewhere', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'dead-elsewhere',
      repo: 'repos/team/svc',
      repoAbs: CLONE_GEN,
      worktree: missingWtPath,
      worktreeName: 'missing-branch-elsewhere',
      branch: conflictBranch,
    }),
  );
  const wtCountBeforeAmbig = git(CLONE_GEN, 'worktree', 'list', '--porcelain').stdout;
  const branchElsewhereErr = await planSpawn(WS_GEN, {
    repo: 'repos/team/svc',
    brief: SPAWN_BRIEF,
    task: AMBIG_TASK,
    worker: 'elsewhere',
    harness: 'claude',
    sessions: {},
  }).then(
    () => null,
    (e) => e.message,
  );
  check(
    'planSpawn diagnoses branch checked out elsewhere before any git worktree add',
    typeof branchElsewhereErr === 'string' &&
      branchElsewhereErr.includes(conflictBranch) &&
      !existsSync(missingWtPath) &&
      git(CLONE_GEN, 'worktree', 'list', '--porcelain').stdout === wtCountBeforeAmbig,
    String(branchElsewhereErr),
  );

  // 4. Continuity matrix in BOTH done and sweep
  const deadSnapshot = (participants) => snapshotOfList(participants, []);
  const sweepStandDriver = {
    ...claudeDriver,
    inspect: () => ({ state: 'gone', busy: false, stall: null, id: null, note: null }),
    sweepParticipant: () => {},
  };
  const sweepRegistry = createRegistry({ drivers: { claude: sweepStandDriver }, fallback: 'claude' });
  const branchExists = (repo, branch) => git(repo, 'rev-parse', '--verify', '--quiet', branch).status === 0;

  for (const mode of ['sweep', 'done']) {
    const setupCase = (slug, rootRel, { make, mutate }) => {
      const taskId = `cont-${mode}-${slug}-t20261206-050000`;
      store.createTask(HOME_GEN, { id: taskId, title: `continuity ${mode} ${slug}`, owner: 'owner-gen-suite' });
      const addr = `worker:${slug}`;
      const wt = path.join(CLONE_GEN, rootRel, `${mode}-${slug}`);
      const branch = `worktree-promptobus-${mode}-${slug}`;
      const res = make(wt, branch);
      store.upsertParticipant(
        HOME_GEN,
        taskId,
        store.participantRecord(addr, {
          harness: 'claude',
          mode: 'managed',
          sessionRef: `sess-${mode}-${slug}`,
          repoAbs: res.repoAbs ?? CLONE_GEN,
          worktree: wt,
          worktreeName: `${mode}-${slug}`,
          branch,
          ...(res.generation ? { worktreeGeneration: res.generation } : {}),
        }),
      );
      if (res.taskGen ?? res.generation) {
        store.recordWorktreeGeneration(HOME_GEN, taskId, addr, res.taskGen ?? res.generation);
      }
      if (mutate) mutate(wt, branch, taskId, addr);
      return { taskId, addr, wt, branch };
    };

    const runCheck = async (c, { expectAlive = false } = {}) => {
      if (mode === 'sweep') {
        if (expectAlive) {
          const aliveReg = createRegistry({
            drivers: {
              claude: {
                ...claudeDriver,
                inspect: (ref) => ({ state: 'alive', busy: false, stall: null, id: ref, note: 'running' }),
                sweepParticipant: () => {},
              },
            },
            fallback: 'claude',
          });
          return expectFail(() => sweep(WS_GEN, { task: c.taskId, address: c.addr }, { registry: aliveReg }));
        }
        return {
          failed: false,
          out: await capture(() => sweep(WS_GEN, { task: c.taskId, address: c.addr }, { registry: sweepRegistry })),
        };
      }
      const snap = expectAlive
        ? (participants) =>
            snapshotOfList(
              participants,
              participants.map((p) => ({ id: p.sessionRef, name: p.sessionRef, pid: process.pid, state: 'working' })),
            )
        : deadSnapshot;
      return {
        failed: false,
        out: await capture(() => done(WS_GEN, { task: c.taskId, 'keep-sessions': true, snapshot: snap })),
      };
    };

    // (a) Recreated at same path & same branch -> old generation lost, must keep tree & branch
    const recreated = setupCase('recreated', PROMPTOBUS_WORKTREE_DIR_REL, {
      make: (wt, branch) => createWorktree(CLONE_GEN, wt, branch, 'main'),
      mutate: (wt, branch) => {
        git(CLONE_GEN, 'worktree', 'remove', wt);
        git(CLONE_GEN, 'worktree', 'add', '-q', wt, branch);
      },
    });
    const recRes = await runCheck(recreated);
    check(
      `${mode}: recreated worktree at same path and branch is preserved with diagnosis`,
      existsSync(recreated.wt) && branchExists(CLONE_GEN, recreated.branch) && /left in place/.test(recRes.out),
      recRes.out,
    );

    // (b) Legacy without generation (even if a foreign marker file was planted by hand) -> preserved
    const legacyNoGen = setupCase('legacynogen', LEGACY_WORKTREE_DIR_REL, {
      make: (wt, branch) => {
        git(CLONE_GEN, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
        return { generation: null };
      },
      mutate: (wt) => {
        const adm = realpathSync(git(wt, 'rev-parse', '--absolute-git-dir').stdout.trim());
        writeFileSync(path.join(adm, WORKTREE_MARKER_FILE), JSON.stringify({ version: 1, generation: 'planted' }));
      },
    });
    const legRes = await runCheck(legacyNoGen);
    check(
      `${mode}: legacy worktree without journal generation is preserved even with planted marker`,
      existsSync(legacyNoGen.wt) &&
        branchExists(CLONE_GEN, legacyNoGen.branch) &&
        /legacy worktree record has no recorded generation/.test(legRes.out),
      legRes.out,
    );

    // (c) Unknown / mismatched task vs participant generation -> preserved
    const badGen = setupCase('badgen', PROMPTOBUS_WORKTREE_DIR_REL, {
      make: (wt, branch) => {
        const made = createWorktree(CLONE_GEN, wt, branch, 'main');
        return { generation: made.generation, taskGen: 'different-task-generation' };
      },
    });
    const badGenRes = await runCheck(badGen);
    check(
      `${mode}: unknown/mismatched task vs participant generation is preserved`,
      existsSync(badGen.wt) &&
        branchExists(CLONE_GEN, badGen.branch) &&
        /generation does not match/.test(badGenRes.out),
      badGenRes.out,
    );

    // (d) Foreign clone worktree (marker matches participant, but belongs to OTHER_CLONE) -> preserved
    const foreignClone = setupCase('foreign', LEGACY_WORKTREE_DIR_REL, {
      make: (wt, branch) => createWorktree(OTHER_CLONE, wt, branch, 'main'),
    });
    const foreignRes = await runCheck(foreignClone);
    check(
      `${mode}: worktree registered to a foreign clone is preserved`,
      existsSync(foreignClone.wt) &&
        branchExists(OTHER_CLONE, foreignClone.branch) &&
        /different git repository/.test(foreignRes.out),
      foreignRes.out,
    );

    // (e) Branch changed (even onto another merged branch) -> preserved
    const movedBranch = setupCase('movedbr', PROMPTOBUS_WORKTREE_DIR_REL, {
      make: (wt, branch) => createWorktree(CLONE_GEN, wt, branch, 'main'),
      mutate: (wt) => {
        git(wt, 'checkout', '-q', '-b', `worktree-moved-${mode}`);
      },
    });
    const movedRes = await runCheck(movedBranch);
    check(
      `${mode}: worktree whose branch changed is preserved with branch mismatch diagnosis`,
      existsSync(movedBranch.wt) &&
        branchExists(CLONE_GEN, movedBranch.branch) &&
        branchExists(CLONE_GEN, `worktree-moved-${mode}`) &&
        /worktree branch changed/.test(movedRes.out),
      movedRes.out,
    );

    // (f) Dirty tree with valid generation -> preserved
    const dirtyTree = setupCase('dirty', PROMPTOBUS_WORKTREE_DIR_REL, {
      make: (wt, branch) => createWorktree(CLONE_GEN, wt, branch, 'main'),
      mutate: (wt) => {
        writeFileSync(path.join(wt, 'uncommitted.txt'), 'dirty\n');
      },
    });
    const dirtyRes = await runCheck(dirtyTree);
    check(
      `${mode}: dirty owned worktree is preserved`,
      existsSync(dirtyTree.wt) && branchExists(CLONE_GEN, dirtyTree.branch) && /uncommitted changes/.test(dirtyRes.out),
      dirtyRes.out,
    );

    // (g) Live session with valid generation -> preserved
    const aliveTree = setupCase('alive', LEGACY_WORKTREE_DIR_REL, {
      make: (wt, branch) => createWorktree(CLONE_GEN, wt, branch, 'main'),
    });
    const aliveRes = await runCheck(aliveTree, { expectAlive: true });
    check(
      `${mode}: owned worktree with live session is preserved`,
      existsSync(aliveTree.wt) && branchExists(CLONE_GEN, aliveTree.branch) && /still alive/.test(aliveRes.out),
      aliveRes.out,
    );

    // (h) Proven continuity under BOTH roots (.claude/worktrees and .promptobus-worktrees) -> removed
    for (const [label, rel] of [
      ['legacyroot', LEGACY_WORKTREE_DIR_REL],
      ['newroot', PROMPTOBUS_WORKTREE_DIR_REL],
    ]) {
      const okTree = setupCase(label, rel, {
        make: (wt, branch) => createWorktree(CLONE_GEN, wt, branch, 'main'),
      });
      const okRes = await runCheck(okTree);
      check(
        `${mode}: proven owned ${label} worktree and branch are removed`,
        !existsSync(okTree.wt) && !branchExists(CLONE_GEN, okTree.branch) && /removed/.test(okRes.out),
        okRes.out,
      );
    }
  }

  // 5. prune regression: holds journal when worktree exists, removes expired journal without touching git
  const PRUNE_WS = path.join(GEN_SB, 'prune-ws');
  const PRUNE_HOME = path.join(PRUNE_WS, '.promptobus');
  mkdirSync(PRUNE_HOME, { recursive: true });
  writeHostConfig(PRUNE_WS);
  writeFileSync(path.join(PRUNE_WS, 'AGENTS.md'), 'prune\n');
  const oldIso = new Date(Date.now() - (PRUNE_DEFAULT_DAYS + 5) * 24 * 60 * 60 * 1000).toISOString();

  const heldPruneTask = 'prune-held-t20261206-060000';
  store.createTask(PRUNE_HOME, { id: heldPruneTask, title: 'held by worktree', owner: 'owner-gen-suite' });
  const heldWt = path.join(CLONE_GEN, PROMPTOBUS_WORKTREE_DIR_REL, 'prune-held-tree');
  const heldBranch = 'worktree-promptobus-prune-held';
  createWorktree(CLONE_GEN, heldWt, heldBranch, 'main');
  store.upsertParticipant(
    PRUNE_HOME,
    heldPruneTask,
    store.participantRecord('worker:held', {
      harness: 'claude',
      repoAbs: CLONE_GEN,
      worktree: heldWt,
      branch: heldBranch,
    }),
  );
  store.closeTask(PRUNE_HOME, heldPruneTask);
  store.patchTask(PRUNE_HOME, heldPruneTask, { adapter: { closed: oldIso } });

  const expiredPruneTask = 'prune-expired-t20261206-060001';
  store.createTask(PRUNE_HOME, { id: expiredPruneTask, title: 'expired without tree', owner: 'owner-gen-suite' });
  const missingPruneWt = path.join(CLONE_GEN, PROMPTOBUS_WORKTREE_DIR_REL, 'prune-gone-tree');
  const survivingGitWt = path.join(CLONE_GEN, PROMPTOBUS_WORKTREE_DIR_REL, 'unrelated-surviving');
  const survivingGitBranch = 'worktree-promptobus-unrelated';
  createWorktree(CLONE_GEN, survivingGitWt, survivingGitBranch, 'main');
  store.upsertParticipant(
    PRUNE_HOME,
    expiredPruneTask,
    store.participantRecord('worker:expired', {
      harness: 'claude',
      repoAbs: CLONE_GEN,
      worktree: missingPruneWt,
      branch: survivingGitBranch,
    }),
  );
  store.closeTask(PRUNE_HOME, expiredPruneTask);
  store.patchTask(PRUNE_HOME, expiredPruneTask, { adapter: { closed: oldIso } });

  const pruneOut = await capture(() =>
    prune(PRUNE_WS, { olderThan: PRUNE_DEFAULT_DAYS, yes: true, task: expiredPruneTask }),
  );
  check(
    'prune holds closed journal with existing worktree, cleans expired journal, and touches no git tree or branch',
    existsSync(store.taskDir(PRUNE_HOME, heldPruneTask)) &&
      !existsSync(store.taskDir(PRUNE_HOME, expiredPruneTask)) &&
      existsSync(heldWt) &&
      branchExists(CLONE_GEN, heldBranch) &&
      existsSync(survivingGitWt) &&
      branchExists(CLONE_GEN, survivingGitBranch) &&
      pruneOut.includes(heldPruneTask),
    pruneOut,
  );
  sweepJournals(PRUNE_HOME, PRUNE_DEFAULT_DAYS);
  check(
    'sweepJournals also retains held journal and preserves git state',
    existsSync(store.taskDir(PRUNE_HOME, heldPruneTask)) && existsSync(heldWt) && branchExists(CLONE_GEN, heldBranch),
  );

  // 6. Dual-root coexistence, git check-ignore -v with user rules, and workspace root / zone refusal
  const COEXIST_SB = realpathSync(mkdtempSync(path.join(GEN_SB, 'coexist-')));
  const COEXIST_WS = path.join(COEXIST_SB, 'ws');
  const COEXIST_CLONE = path.join(COEXIST_WS, 'repos', 'team', 'dual');
  const COEXIST_SANDBOX_CLONE = path.join(COEXIST_WS, 'sandbox', 'exp');
  const COEXIST_SUBDIR = path.join(COEXIST_CLONE, 'nested');
  mkdirSync(COEXIST_CLONE, { recursive: true });
  mkdirSync(COEXIST_SANDBOX_CLONE, { recursive: true });
  mkdirSync(COEXIST_SUBDIR, { recursive: true });
  writeHostConfig(COEXIST_WS, { tools: ['claude'] });
  writeFileSync(path.join(COEXIST_WS, 'AGENTS.md'), 'workspace root rules\n');
  git(COEXIST_WS, 'init', '-q', '-b', 'main');
  git(COEXIST_WS, 'add', 'AGENTS.md');
  git(COEXIST_WS, 'commit', '-qm', 'ws root init');
  for (const dir of [COEXIST_CLONE, COEXIST_SANDBOX_CLONE]) {
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), 'init\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-qm', 'init');
  }
  const coexistExclude = path.join(COEXIST_CLONE, '.git', 'info', 'exclude');
  const coexistUserRules = '# user exclude comment\ncustom-ignore/\n.claude/worktrees/\n';
  writeFileSync(coexistExclude, coexistUserRules);

  const coexistTask = 'dualroot-coexist-t20261206-070000';
  const coexistHome = path.join(COEXIST_WS, '.promptobus');
  store.createTask(coexistHome, { id: coexistTask, title: 'dual root coexistence', owner: 'owner-gen-suite' });
  const oldCoexistWt = path.join(COEXIST_CLONE, LEGACY_WORKTREE_DIR_REL, 'promptobus-dual-old');
  const oldCoexistBranch = 'worktree-promptobus-dual-old';
  const oldCoexistMade = createWorktree(COEXIST_CLONE, oldCoexistWt, oldCoexistBranch, 'main');
  writeFileSync(path.join(oldCoexistWt, 'old-work.txt'), 'old root diff\n');
  git(oldCoexistWt, 'add', 'old-work.txt');
  git(oldCoexistWt, 'commit', '-qm', 'old root work');
  store.upsertParticipant(
    coexistHome,
    coexistTask,
    store.participantRecord('worker:oldone', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'dead-oldone',
      repo: 'repos/team/dual',
      repoAbs: COEXIST_CLONE,
      worktree: oldCoexistWt,
      worktreeName: 'promptobus-dual-old',
      branch: oldCoexistBranch,
      worktreeGeneration: oldCoexistMade.generation,
    }),
  );
  store.recordWorktreeGeneration(coexistHome, coexistTask, 'worker:oldone', oldCoexistMade.generation);

  // Spawn a brand-new worker in the SAME clone -> lands in .promptobus-worktrees while legacy tree stays in place
  rmSync(STUB_BG, { force: true });
  await capture(() =>
    spawnWorker(COEXIST_WS, {
      repo: 'repos/team/dual',
      brief: SPAWN_BRIEF,
      task: coexistTask,
      worker: 'newone',
      harness: 'claude',
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  const newOneRecord = store.participantOf(store.readTask(coexistHome, coexistTask), 'worker:newone');
  const newCoexistWt = newOneRecord?.metadata?.worktree;
  const newCoexistBranch = newOneRecord?.metadata?.branch;
  check(
    'new worker lands in .promptobus-worktrees alongside existing .claude/worktrees tree in the same clone without migrating it',
    typeof newCoexistWt === 'string' &&
      newCoexistWt.startsWith(path.join(COEXIST_CLONE, PROMPTOBUS_WORKTREE_DIR_REL) + path.sep) &&
      existsSync(newCoexistWt) &&
      existsSync(oldCoexistWt) &&
      existsSync(path.join(oldCoexistWt, 'old-work.txt')),
    JSON.stringify({ oldCoexistWt, newCoexistWt }),
  );

  // Verify git check-ignore -v for BOTH roots and preserved user rules
  const ciOld = git(COEXIST_CLONE, 'check-ignore', '-v', '--', '.claude/worktrees/a/file');
  const ciNew = git(COEXIST_CLONE, 'check-ignore', '-v', '--', '.promptobus-worktrees/b/file');
  const ciUser = git(COEXIST_CLONE, 'check-ignore', '-v', '--', 'custom-ignore/file');
  const excludeAfterSpawn = readFileSync(coexistExclude, 'utf8');
  check(
    'git check-ignore -v confirms both roots in info/exclude while preserving legacy and user rules',
    ciOld.status === 0 &&
      ciOld.stdout.includes('.git/info/exclude') &&
      ciOld.stdout.includes('.claude/worktrees/') &&
      ciNew.status === 0 &&
      ciNew.stdout.includes('.git/info/exclude') &&
      ciNew.stdout.includes('**/.promptobus-worktrees/') &&
      ciUser.status === 0 &&
      ciUser.stdout.includes('custom-ignore/') &&
      excludeAfterSpawn.includes('# user exclude comment\ncustom-ignore/\n.claude/worktrees/\n') &&
      excludeAfterSpawn.includes(
        '# promptobus-exclude:v1 promptobus service-worktrees-promptobus\n**/.promptobus-worktrees/\n',
      ),
    JSON.stringify({ ciOld: ciOld.stdout, ciNew: ciNew.stdout, ciUser: ciUser.stdout, excludeAfterSpawn }),
  );

  // Relaunch / resume BOTH old (.claude/worktrees) and new (.promptobus-worktrees) workers in the same clone
  writeFileSync(path.join(newCoexistWt, 'new-work.txt'), 'new root diff\n');
  git(newCoexistWt, 'add', 'new-work.txt');
  git(newCoexistWt, 'commit', '-qm', 'new root work');
  rmSync(STUB_BG, { force: true });
  await capture(() =>
    spawnWorker(COEXIST_WS, {
      repo: 'repos/team/dual',
      brief: SPAWN_BRIEF,
      task: coexistTask,
      worker: 'oldone',
      harness: 'claude',
      sessions: {},
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  rmSync(STUB_BG, { force: true });
  await capture(() =>
    spawnWorker(COEXIST_WS, {
      repo: 'repos/team/dual',
      brief: SPAWN_BRIEF,
      task: coexistTask,
      worker: 'newone',
      harness: 'claude',
      sessions: {},
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  const afterRelaunchTask = store.readTask(coexistHome, coexistTask);
  const oldAfter = store.participantOf(afterRelaunchTask, 'worker:oldone');
  const newAfter = store.participantOf(afterRelaunchTask, 'worker:newone');
  check(
    'relaunching both old and new workers in the same clone keeps each recorded path, generation, and commit',
    oldAfter?.metadata?.worktree === oldCoexistWt &&
      oldAfter?.metadata?.worktreeGeneration === oldCoexistMade.generation &&
      existsSync(path.join(oldCoexistWt, 'old-work.txt')) &&
      newAfter?.metadata?.worktree === newCoexistWt &&
      newAfter?.metadata?.worktreeGeneration === newOneRecord?.metadata?.worktreeGeneration &&
      existsSync(path.join(newCoexistWt, 'new-work.txt')),
  );

  // Merge both branches into main, replace registration on oldCoexistWt (same path & branch) -> sweep refuses old, removes proven new
  git(COEXIST_CLONE, 'merge', '--ff-only', oldCoexistBranch);
  git(COEXIST_CLONE, 'merge', '-q', '--no-edit', newCoexistBranch);
  git(COEXIST_CLONE, 'worktree', 'remove', oldCoexistWt);
  git(COEXIST_CLONE, 'worktree', 'add', '-q', oldCoexistWt, oldCoexistBranch);
  const sweepOldReplaced = await capture(() =>
    sweep(COEXIST_WS, { task: coexistTask, address: 'worker:oldone' }, { registry: sweepRegistry }),
  );
  const sweepNewProven = await capture(() =>
    sweep(COEXIST_WS, { task: coexistTask, address: 'worker:newone' }, { registry: sweepRegistry }),
  );
  check(
    'sweep preserves replaced registration at same path and branch under .claude/worktrees and removes proven .promptobus-worktrees tree',
    existsSync(oldCoexistWt) &&
      branchExists(COEXIST_CLONE, oldCoexistBranch) &&
      /left in place/.test(sweepOldReplaced) &&
      !existsSync(newCoexistWt) &&
      !branchExists(COEXIST_CLONE, newCoexistBranch) &&
      /removed/.test(sweepNewProven),
    JSON.stringify({ sweepOldReplaced, sweepNewProven }),
  );

  // Workspace root and non-allowed zone refusal before git worktree add / info/exclude writes
  const { hostOf } = await import(path.join(here, '..', 'lib', 'host.js'));
  const { planApprover } = await import(path.join(here, '..', 'lib', 'approver.js'));
  const baseZoneHost = hostOf(COEXIST_WS);
  const wsExcludeFile = path.join(COEXIST_WS, '.git', 'info', 'exclude');
  const wsExcludeBefore = existsSync(wsExcludeFile) ? readFileSync(wsExcludeFile, 'utf8') : null;
  const zoneHost = {
    ...baseZoneHost,
    id: 'zone-checked-host',
    workspaceRoot: () => COEXIST_WS,
    inWorkspace: (abs) => {
      const resolved = realpathSync(abs);
      return (
        resolved.startsWith(path.join(COEXIST_WS, 'repos') + path.sep) ||
        resolved.startsWith(path.join(COEXIST_WS, 'external') + path.sep)
      );
    },
    cloneOf: (abs) => {
      const resolved = realpathSync(abs);
      if (resolved === COEXIST_CLONE || resolved.startsWith(COEXIST_CLONE + path.sep)) {
        return { abs: COEXIST_CLONE, nsPath: 'team/dual' };
      }
      return null;
    },
    resolveRepo: async (query) => {
      if (query === 'ws-root') return { nsPath: '.', abs: COEXIST_WS, via: 'root' };
      if (query === 'sandbox-exp') return { nsPath: 'sandbox/exp', abs: COEXIST_SANDBOX_CLONE, via: 'sandbox' };
      if (query === 'nested-sub') return { nsPath: 'repos/team/dual/nested', abs: COEXIST_SUBDIR, via: 'nested' };
      return { nsPath: 'team/dual', abs: COEXIST_CLONE, via: 'zone' };
    },
    repoAbsPath: (nsPath) => {
      if (nsPath === '.') return COEXIST_WS;
      if (nsPath === 'sandbox/exp') return COEXIST_SANDBOX_CLONE;
      if (nsPath === 'repos/team/dual/nested') return COEXIST_SUBDIR;
      return COEXIST_CLONE;
    },
    isClone: (abs) => existsSync(path.join(abs, '.git')) || realpathSync(abs) === COEXIST_SUBDIR,
    reviewLayoutError: (kind, ctx = {}) => {
      if (kind === 'outside') return `${ctx.repoDir}: outside allowed clone zones`;
      if (kind === 'no-clone') return `${ctx.repoDir}: no allowed clone root here`;
      return baseZoneHost.reviewLayoutError(kind, ctx);
    },
  };
  const linkToClone = path.join(GEN_SB, 'clone-link');
  symlinkSync(COEXIST_CLONE, linkToClone);
  const prevGitDir = process.env.GIT_DIR;
  const prevWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = path.join(COEXIST_WS, '.git');
  process.env.GIT_WORK_TREE = COEXIST_WS;
  try {
    check(
      'verifyWorktreeCloneRoot ignores ambient GIT_DIR/GIT_WORK_TREE and worktreeExcludeRoot resolves absent symlinked paths',
      verifyWorktreeCloneRoot(zoneHost, COEXIST_CLONE, { requireGit: true }).ok &&
        worktreeExcludeRoot(COEXIST_CLONE, path.join(linkToClone, '.claude', 'worktrees', 'absent-wt')) ===
          LEGACY_WORKTREE_DIR_REL &&
        worktreeExcludeRoot(COEXIST_CLONE, path.join(linkToClone, '.promptobus-worktrees', 'absent-wt')) ===
          PROMPTOBUS_WORKTREE_DIR_REL,
    );
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prevWorkTree;
  }
  check(
    'verifyWorktreeCloneRoot refuses workspace root, outside-zone clone, and nested subdir while accepting allowed clone root',
    !verifyWorktreeCloneRoot(zoneHost, COEXIST_WS, { requireGit: true }).ok &&
      !verifyWorktreeCloneRoot(zoneHost, COEXIST_SANDBOX_CLONE, { requireGit: true }).ok &&
      !verifyWorktreeCloneRoot(zoneHost, COEXIST_SUBDIR, { requireGit: true }).ok &&
      verifyWorktreeCloneRoot(zoneHost, COEXIST_CLONE, { requireGit: true }).ok,
  );
  const wsRootSpawnErr = await spawnWorker(zoneHost, {
    repo: 'ws-root',
    brief: SPAWN_BRIEF,
    task: coexistTask,
    worker: 'rootbad',
    harness: 'claude',
    tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
  }).then(
    () => null,
    (e) => e.message,
  );
  const sandboxSpawnErr = await spawnWorker(zoneHost, {
    repo: 'sandbox-exp',
    brief: SPAWN_BRIEF,
    task: coexistTask,
    worker: 'sandboxbad',
    harness: 'claude',
    tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
  }).then(
    () => null,
    (e) => e.message,
  );
  const nestedSpawnErr = await spawnWorker(zoneHost, {
    repo: 'nested-sub',
    brief: SPAWN_BRIEF,
    task: coexistTask,
    worker: 'nestedbad',
    harness: 'claude',
    tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
  }).then(
    () => null,
    (e) => e.message,
  );
  let wsRootApprErr = null;
  try {
    planApprover(zoneHost, { target: COEXIST_WS, task: coexistTask, dryRun: true, harness: 'claude' });
  } catch (e) {
    wsRootApprErr = e.message;
  }
  const wsExcludeAfter = existsSync(wsExcludeFile) ? readFileSync(wsExcludeFile, 'utf8') : null;
  check(
    'workspace root, outside-zone clone, and nested subdir are refused before exclude writes or git worktree add',
    typeof wsRootSpawnErr === 'string' &&
      wsRootSpawnErr.includes(COEXIST_WS) &&
      typeof sandboxSpawnErr === 'string' &&
      sandboxSpawnErr.includes('outside allowed clone zones') &&
      typeof nestedSpawnErr === 'string' &&
      nestedSpawnErr.includes('no allowed clone root here') &&
      typeof wsRootApprErr === 'string' &&
      !existsSync(path.join(COEXIST_WS, PROMPTOBUS_WORKTREE_DIR_REL)) &&
      !existsSync(path.join(COEXIST_SANDBOX_CLONE, PROMPTOBUS_WORKTREE_DIR_REL)) &&
      wsExcludeAfter === wsExcludeBefore,
    JSON.stringify({ wsRootSpawnErr, sandboxSpawnErr, nestedSpawnErr, wsRootApprErr }),
  );
  rmSync(STUB_BG, { force: true });
  await capture(() =>
    spawnWorker(zoneHost, {
      repo: 'team/dual',
      brief: SPAWN_BRIEF,
      task: coexistTask,
      worker: 'zoneok',
      harness: 'claude',
      tool: { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' },
    }),
  );
  const zoneOkP = store.participantOf(store.readTask(coexistHome, coexistTask), 'worker:zoneok');
  check(
    'zone-checked host places new worktree inside the allowed clone under .promptobus-worktrees, never in workspace root',
    typeof zoneOkP?.metadata?.worktree === 'string' &&
      zoneOkP.metadata.worktree.startsWith(path.join(COEXIST_CLONE, PROMPTOBUS_WORKTREE_DIR_REL) + path.sep) &&
      !existsSync(path.join(COEXIST_WS, PROMPTOBUS_WORKTREE_DIR_REL)),
    JSON.stringify(zoneOkP?.metadata),
  );
} finally {
  spawnService.restore();
  store.bindSessionIdentity(null);
  if (priorHome === undefined) delete process.env.PROMPTOBUS_HOME;
  else process.env.PROMPTOBUS_HOME = priorHome;
  process.env.PATH = priorPath;
  if (priorWarden === undefined) delete process.env.PROMPTOBUS_WARDEN;
  else process.env.PROMPTOBUS_WARDEN = priorWarden;
  if (priorClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = priorClaudeConfig;
}

rmSync(SB, { recursive: true, force: true });
