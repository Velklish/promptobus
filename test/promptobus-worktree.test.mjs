import './home.mjs';
import './routing-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import './install-git-env.mjs';
import {
  cpSync,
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
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

import { applyGitExclude, inspectGitExclude } from 'promptobus/integration';
import { sourceFile } from './source-files.mjs';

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
  resolveWorktreeForResume,
  verifyWorktreeCloneRoot,
  verifyWorktreeGeneration,
  worktreeBranch,
  worktreeDisposition,
  worktreeExcludeRoot,
} = await import(pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href);
const { sessionLiveness, awaitSession, findSession, spawnedSessionId, parseSessionId } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'liftoff.js')).href
);

const { ownedServiceFixture, snapshotOfList, stubCommand, writeHostConfig } = await import('./sandbox.mjs');
const { capture, expectFail } = await import('./console.mjs');
const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { planSpawn, spawn: spawnWorker } = await import(pathToFileURL(path.join(here, '..', 'lib', 'spawn.js')).href);
const { done } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);
const { sweep } = await import(pathToFileURL(path.join(here, '..', 'lib', 'sweep.js')).href);
const { prune, sweepJournals, PRUNE_DEFAULT_DAYS } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'prune.js')).href
);
const { createRegistry } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
const { claudeDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href);

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-wt-'));
const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

test.after(() => rmSync(SB, { recursive: true, force: true }));
function prepare(repo, ...args) {
  const run = git(repo, ...args);
  assert.equal(run.status, 0, args.join(' ') + ': ' + run.stderr);
  return run.stdout.trim();
}
// Copy only pristine standalone repositories. Linked worktrees must register with their own Git.
function seed(name, file, bytes, branch = 'master') {
  const dir = path.join(SB, name);
  mkdirSync(dir);
  prepare(dir, 'init', '-q', '-b', branch);
  writeFileSync(path.join(dir, file), bytes);
  prepare(dir, 'add', file);
  prepare(dir, 'commit', '-qm', 'base');
  return dir;
}
const master = seed('master', 'f', 'first\n');
function repository(name, source = master) {
  const repo = path.join(SB, name);
  cpSync(source, repo, { recursive: true, errorOnExist: true, force: false });
  return repo;
}
function checkout(repo, name) {
  const tree = path.join(repo, '.claude', 'worktrees', name);
  prepare(repo, 'worktree', 'add', '-q', '-b', 'worktree-a2a-' + name, tree);
  return tree;
}
function commitFile(dir, file, bytes, message) {
  writeFileSync(path.join(dir, file), bytes);
  prepare(dir, 'add', file);
  prepare(dir, 'commit', '-qm', message);
}
function branchExists(repo, branch) {
  const { status, stdout, stderr } = git(repo, 'rev-parse', '--verify', '--quiet', branch);
  assert.ok(status === 0 || status === 1, stderr);
  assert.equal(!!stdout.trim(), status === 0, branch);
  return status === 0;
}
const inspect = (repo, tree) => inspectWorktree(repo, tree, 'master');
test('Git branch follows a worker checkout and detached HEAD has no name', () => {
  const repo = repository('branch');
  const tree = checkout(repo, 'moved');
  assert.equal(worktreeBranch(tree), 'worktree-a2a-moved');
  prepare(tree, 'checkout', '-qb', 'feat/diagnostics-domain');
  assert.equal(worktreeBranch(tree), 'feat/diagnostics-domain');
  prepare(tree, 'checkout', '-q', '--detach');
  assert.equal(worktreeBranch(tree), null);
  assert.equal(worktreeBranch(path.join(repo, 'none')), null);
});
test('branch line reports disagreements and missing evidence explicitly', () => {
  const old = 'worktree-a2a-moved',
    actual = 'feat/diagnostics-domain';
  assert.equal(branchLine(old, old), 'branch ' + old);
  const line = branchLine(old, actual);
  for (const part of ['WORKER CHANGED BRANCH', old, actual]) assert.ok(line.includes(part), line);
  assert.match(branchLine(old, null), /git did not answer/);
});
test('only a clean merged tree and its managed branch can be removed', () => {
  const repo = repository('merged');
  const tree = checkout(repo, 'clean');
  const clean = inspect(repo, tree);
  assert.equal(clean.adds, null);
  assert.equal(worktreeDisposition(clean).action, 'remove');
  const unknown = worktreeDisposition(inspect(repo, path.join(repo, 'none')));
  assert.equal(unknown.action, 'keep');
  assert.match(unknown.reason, /git did not answer/);
  assert.equal(worktreeDisposition(inspectWorktree(repo, tree, 'no-such-branch')).action, 'keep');
  writeFileSync(path.join(tree, 'f'), 'unfinished\n');
  const dirty = worktreeDisposition(inspect(repo, tree));
  assert.equal(dirty.action, 'keep');
  assert.match(dirty.reason, /uncommitted/);
  writeFileSync(path.join(tree, 'f'), 'first\n');
  prepare(repo, 'worktree', 'lock', tree);
  const locked = prepare(repo, 'worktree', 'list', '--porcelain');
  assert.equal(removeWorktree(repo, tree, 'worktree-a2a-clean').removed, false);
  assert.equal(prepare(repo, 'worktree', 'list', '--porcelain'), locked);
  assert.ok(existsSync(tree) && branchExists(repo, 'worktree-a2a-clean'));
  prepare(repo, 'worktree', 'unlock', tree);
  const result = removeWorktree(repo, tree, 'worktree-a2a-clean');
  assert.ok(result.removed);
  assert.ok(result.branchDeleted);
  assert.ok(!existsSync(tree));
  assert.ok(!branchExists(repo, 'worktree-a2a-clean'));
});
test('unmerged and dirty work survive inspection without inferring an empty merge', () => {
  const repo = repository('ahead');
  const tree = checkout(repo, 'ahead');
  commitFile(tree, 'f', "worker's work\n", 'work');
  const disposition = worktreeDisposition(inspect(repo, tree));
  assert.equal(disposition.action, 'keep');
  assert.match(disposition.reason, /1 commit/);
  assert.ok(existsSync(tree));
  assert.ok(branchExists(repo, 'worktree-a2a-ahead'));
  writeFileSync(path.join(tree, 'f'), 'unfinished\n');
  const dirty = inspect(repo, tree);
  assert.equal(dirty.adds, null);
  assert.equal(worktreeDisposition(dirty).action, 'keep');
});
test('a worker-selected branch survives cleanup even after merge', () => {
  const REPO = repository('foreign');
  const MOVED = checkout(REPO, 'moved');
  const movedBranch = 'feat/diagnostics-domain';
  prepare(MOVED, 'checkout', '-qb', movedBranch);
  commitFile(MOVED, 'f', 'worker edit', 'work');
  const d = worktreeDisposition(inspect(REPO, MOVED));
  assert.equal(d.action, 'keep');
  assert.ok(d.reason.includes(movedBranch), d.reason);
  prepare(REPO, 'merge', '-q', '--no-edit', movedBranch);
  assert.ok(git(REPO, 'branch', '--merged', 'master').stdout.includes(movedBranch));
  const rmMoved = removeWorktree(REPO, MOVED, movedBranch);
  assert.ok(rmMoved.removed);
  assert.equal(rmMoved.branchKept, movedBranch);
  assert.equal(rmMoved.branchDeleted, false);
  assert.ok(!!git(REPO, 'rev-parse', '--verify', '-q', movedBranch).stdout.trim());
});
test('cleanup preserves locks on clean and dirty trees', () => {
  const REPO = repository('locks');
  const LOCKED = checkout(REPO, 'locked');
  prepare(REPO, 'worktree', 'lock', '--reason', 'sorting it out by hand', LOCKED);
  const rmLocked = removeWorktree(REPO, LOCKED, 'worktree-a2a-locked');
  assert.ok(!rmLocked.removed);
  assert.ok(String(rmLocked.error).includes('sorting it out by hand'));
  assert.ok(existsSync(LOCKED));
  assert.equal(git(REPO, 'worktree', 'unlock', LOCKED).status, 0);
  prepare(REPO, 'worktree', 'remove', '--force', LOCKED);
  const STUCK = checkout(REPO, 'stuck');
  writeFileSync(path.join(STUCK, 'new'), 'uncommitted\n');
  prepare(REPO, 'worktree', 'lock', STUCK);
  const rmStuck = removeWorktree(REPO, STUCK, 'worktree-a2a-stuck');
  assert.ok(!rmStuck.removed);
  assert.equal(git(REPO, 'worktree', 'unlock', STUCK).status, 0);
  assert.equal(typeof rmStuck.error, 'string');
  assert.ok(rmStuck.error.length > 0, JSON.stringify(rmStuck.error));

  const noGit = path.join(SB, 'no-git');
  mkdirSync(noGit);
  const saved = process.env.PATH;
  try {
    process.env.PATH = noGit;
    const refused = removeWorktree(REPO, STUCK, 'worktree-a2a-stuck');
    assert.equal(refused.removed, false);
    assert.equal(typeof refused.error, 'string');
    assert.ok(refused.error.trim());
  } finally {
    process.env.PATH = saved;
  }
});
test('merge-tree needs Git 2.38 or newer', () => {
  const version = prepare(master, '--version');
  const [major, minor] = version.match(/\d+/g).map(Number);
  assert.ok(major > 2 || (major === 2 && minor >= 38), version);
});
test('a squash changes the decision even though ancestry still lists both commits', () => {
  const REPO = repository('squashed');
  const SQ = checkout(REPO, 'squashed');
  commitFile(SQ, 'sq1', 'first part of the work\n', 'part 1');
  commitFile(SQ, 'sq2', 'second part of the work\n', 'part 2');
  const before = inspect(REPO, SQ);
  assert.equal(before.adds, true);
  assert.equal(worktreeDisposition(before).action, 'keep');
  prepare(REPO, 'merge', '-q', '--squash', 'worktree-a2a-squashed');
  prepare(REPO, 'commit', '-qm', 'squash: the branch work as one commit');
  const sq = inspectWorktree(REPO, SQ, 'master');
  assert.equal(sq.unmerged, 2);
  assert.equal(sq.adds, false);
  assert.equal(worktreeDisposition(sq).action, 'remove');
  assert.match(worktreeDisposition(sq).reason, /squash/, JSON.stringify(worktreeDisposition(sq)));
  const rmSq = removeWorktree(REPO, SQ, 'worktree-a2a-squashed');
  assert.ok(rmSq.removed);
  assert.equal(rmSq.branchDeleted, true);
  assert.equal(rmSq.branchStuck, null);
  assert.ok(!git(REPO, 'rev-parse', '--verify', '-q', 'worktree-a2a-squashed').stdout.trim());
  assert.ok(!existsSync(SQ));
});
test('patch identity survives unrelated squash edits and subsequent base edits', () => {
  const REPO = repository('later');
  const SQ2 = path.join(REPO, '.claude', 'worktrees', 'squashed-then-moved');
  prepare(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-squashed-2', SQ2);
  commitFile(SQ2, 'shared', 'shared file\nbranch line\n', 'branch work in the shared file');
  prepare(REPO, 'merge', '-q', '--squash', 'worktree-a2a-squashed-2');
  commitFile(REPO, 'unrelated', 'an edit beside the merge\n', 'squash: the second branch work and an edit beside it');
  const squashGitlinks = git(REPO, 'ls-tree', '-r', 'HEAD')
    .stdout.split('\n')
    .filter((line) => line.startsWith('160000 '));
  assert.equal(squashGitlinks.length, 0);
  commitFile(REPO, 'shared', 'shared file\nbranch line\nnext worker line\n', 'the next work in the same file');
  const sq2 = inspectWorktree(REPO, SQ2, 'master');
  assert.equal(sq2.unmerged, 1);
  assert.equal(sq2.adds, null);
  assert.equal(sq2.squashed, true);

  const verdict = worktreeDisposition(sq2);
  assert.equal(verdict.action, 'remove');
  assert.match(verdict.reason, /merged as a squash/);
  assert.doesNotMatch(verdict.reason, /conflict/);
});
test('a real conflict with no matching patch keeps the branch', () => {
  const REPO = repository('conflict');
  const CF = checkout(REPO, 'conflict');
  commitFile(CF, 'f', 'branch version\n', 'branch change');
  commitFile(REPO, 'f', 'master version\n', 'master change');
  const info = inspect(REPO, CF);
  assert.equal(info.adds, null);
  assert.equal(info.squashed, false);
  const verdict = worktreeDisposition(info);
  assert.equal(verdict.action, 'keep');
  assert.match(verdict.reason, /is not merged/);
  assert.match(verdict.reason, /patch-id/);
  assert.doesNotMatch(verdict.reason.split(info.branch).join(''), /conflict/);
});
const squashBase = seed('squash-base', 'shared', 'shared line\n');
function squashRepo(name) {
  const repo = repository('squash-' + name, squashBase);
  return { repo, tree: checkout(repo, name), branch: 'worktree-a2a-' + name };
}
const acceptanceOf = (repo) => git(repo, 'log', '-1', '--format=%h').stdout.trim();
const trailerArgs = (sha) => (sha ? ['--trailer', `Squash-of: ${sha}`] : []);
function editedSquash(name, trailerOf) {
  const { repo, tree, branch } = squashRepo(name);
  commitFile(tree, 'shared', 'branch line\n', 'branch work');
  commitFile(tree, 'own', 'second branch commit\n', 'more branch work');
  commitFile(repo, 'shared', 'base line\n', 'the base changes the same line');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  const foreign = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  const merged = git(repo, 'merge', '-q', '--squash', branch);
  writeFileSync(path.join(repo, 'shared'), 'base line\nbranch line\n');
  prepare(repo, 'add', 'shared');
  prepare(repo, 'commit', '-qm', 'PB-1: closed — accepted work', ...trailerArgs(trailerOf?.({ head, foreign })));
  return { repo, tree, branch, head, conflicted: merged.status !== 0, acceptance: acceptanceOf(repo) };
}
const notMergedExactly = (branch) =>
  `branch ${branch} is not merged: 2 commit(s) are not in master, and neither the ` +
  'merge nor the patch-id comparison with master could confirm the work was taken — take them (merge/MR) or delete yourself';

function archivedCard(name, trailered) {
  const { repo, tree, branch } = squashRepo(name);
  commitFile(tree, 'card', 'task card\n', 'PB-1: filed and taken');
  commitFile(tree, 'shared', 'branch line\n', 'branch work');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  prepare(repo, 'merge', '-q', '--squash', branch);
  prepare(repo, 'rm', '-q', '-f', 'card');
  prepare(
    repo,
    'commit',
    '-qm',
    'PB-1: closed — the card went to the archive',
    ...trailerArgs(trailered ? head : null),
  );
  return { repo, tree, branch, acceptance: acceptanceOf(repo) };
}
function cleanSquash(name, moveAfter) {
  const { repo, tree, branch } = squashRepo(name);
  commitFile(tree, 'shared', 'shared line\nbranch line\n', 'branch work');
  const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
  prepare(repo, 'merge', '-q', '--squash', branch);
  prepare(repo, 'commit', '-qm', 'PB-2: closed — a clean squash', ...trailerArgs(head));
  if (moveAfter) {
    commitFile(repo, 'shared', 'shared line\nbranch line\nnext worker line\n', 'the next work on the same line');
  }
  return { repo, tree, branch };
}

for (const [name, create] of [
  ['edited', () => editedSquash('named', ({ head }) => head)],
  ['archived', () => archivedCard('archived', true)],
]) {
  test('an exact Squash-of accepts the ' + name + ' branch', () => {
    const { repo, tree, branch, conflicted, acceptance } = create();
    const info = inspect(repo, tree);
    if (name === 'edited') {
      assert.ok(conflicted);
      assert.equal(info.unmerged, 2);
      assert.equal(info.adds, null);
      assert.equal(info.squashed, false);
    } else assert.equal(info.adds, true);
    assert.equal(info.namedBy, acceptance);
    const verdict = worktreeDisposition(info);
    assert.equal(verdict.action, 'remove');
    assert.equal(
      verdict.reason,
      `branch ${branch} is merged as a squash — named by the acceptance commit ${acceptance} (Squash-of)`,
    );
    const removed = removeWorktree(repo, tree, branch);
    assert.ok(removed.removed);
    assert.equal(removed.branchDeleted, true);
    assert.ok(!existsSync(tree));
    assert.ok(!branchExists(repo, branch));
  });
}
for (const [name, trailer] of [
  ['unnamed', null],
  ['foreign', ({ foreign }) => foreign],
]) {
  test(name + ' acceptance cannot prove an edited squash', () => {
    const { repo, tree, branch, conflicted } = editedSquash(name, trailer);
    assert.ok(conflicted);
    const info = inspect(repo, tree);
    assert.equal(info.namedBy, false);
    const verdict = worktreeDisposition(info);
    assert.equal(verdict.action, 'keep');
    assert.equal(verdict.reason, notMergedExactly(branch));
  });
}
test('a commit after the named head invalidates the trailer', () => {
  const moved = editedSquash('moved-on', ({ head }) => head);
  writeFileSync(path.join(moved.tree, 'after'), 'a commit after the accepted head\n');
  prepare(moved.tree, 'add', '.');
  prepare(moved.tree, 'commit', '-qm', 'work after acceptance');
  const movedInfo = inspectWorktree(moved.repo, moved.tree, 'master');

  const verdict = worktreeDisposition(movedInfo);
  assert.equal(movedInfo.unmerged, 3);
  assert.equal(movedInfo.namedBy, false);
  assert.equal(verdict.action, 'keep');
  assert.match(verdict.reason, /is not merged/);
});

test('archiving a card without an acceptance trailer keeps the branch', () => {
  const unarchived = archivedCard('archived-unnamed', false);
  const unarchivedInfo = inspectWorktree(unarchived.repo, unarchived.tree, 'master');
  assert.equal(unarchivedInfo.adds, true);
  assert.equal(unarchivedInfo.namedBy, false);
  assert.equal(worktreeDisposition(unarchivedInfo).action, 'keep');
  assert.equal(
    worktreeDisposition(unarchivedInfo).reason,
    `branch ${unarchived.branch} is not merged: 2 commit(s) are not in master, ` +
      'and merging them into master would add changes it does not have — take them (merge/MR) or delete yourself',
    JSON.stringify({ ...unarchivedInfo, ...worktreeDisposition(unarchivedInfo) }),
  );
});

for (const moved of [false, true]) {
  test((moved ? 'patch-id' : 'merge-tree') + ' takes precedence over the trailer', () => {
    const { repo, tree, branch } = cleanSquash(moved ? 'clean-moved' : 'clean', moved);
    const info = inspect(repo, tree);
    if (moved) assert.equal(info.squashed, true);
    else assert.equal(info.adds, false);
    assert.equal(info.namedBy, null);
    const d = worktreeDisposition(info);
    assert.equal(d.action, 'remove');
    const reason = moved
      ? "master holds a commit with this branch's own patch (patch-id), though its 1 commit(s) are not in master"
      : 'its 1 commit(s) are not in master, and merging them into master would add nothing';
    assert.equal(d.reason, 'branch ' + branch + ' is merged as a squash — ' + reason);
  });
}

test('default refs stop at a local match and fall back to origin when it is missing', () => {
  const repo = repository('default-refs');
  prepare(repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  prepare(repo, 'update-ref', 'refs/remotes/origin/other', 'HEAD');
  const original = childProcess.spawnSync;
  const probes = [];
  try {
    childProcess.spawnSync = (command, args, options) => {
      if (command === 'git' && args.includes(repo) && args.includes('--verify')) probes.push(args.at(-1));
      return original(command, args, options);
    };
    syncBuiltinESMExports();
    const [local] = defaultRefs(repo, 'master');
    assert.equal(local, 'master');
    assert.deepEqual(probes, ['master']);
    const [remote] = defaultRefs(repo, 'other');
    assert.equal(remote, 'origin/other');
    assert.deepEqual(probes, ['master', 'other', 'origin/other']);
    assert.deepEqual([...defaultRefs(repo, null)], []);
    assert.deepEqual(probes, ['master', 'other', 'origin/other']);
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
});

test('new worktrees start at local HEAD and branch reuse never invents a base SHA', () => {
  const REPO = repository('local');
  const OLD = prepare(REPO, 'rev-parse', 'master');
  commitFile(REPO, 'f', 'unpushed work\n', 'local change');
  const AHEAD_SHA = prepare(REPO, 'rev-parse', 'master');
  assert.notEqual(AHEAD_SHA, OLD);
  prepare(REPO, 'update-ref', 'refs/remotes/origin/master', OLD);
  const refs = [...defaultRefs(REPO, 'master')];
  assert.deepEqual(refs, ['master', 'origin/master']);
  assert.deepEqual([...defaultRefs(REPO, 'no-such')], []);
  const FRESH = path.join(REPO, '.claude', 'worktrees', 'fresh');
  const madeFresh = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', refs[0]);
  assert.ok(madeFresh.created);
  assert.ok(!madeFresh.reused);
  assert.equal(
    git(FRESH, 'rev-parse', 'HEAD').stdout.trim(),
    AHEAD_SHA,
    `${JSON.stringify(madeFresh)} · expected ${AHEAD_SHA.slice(0, 7)}`,
  );
  assert.equal(madeFresh.baseSha, AHEAD_SHA);

  prepare(REPO, 'worktree', 'remove', FRESH);
  const remade = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', 'master', madeFresh.generation);
  assert.ok(remade.created);
  assert.equal(remade.reused, true);
  assert.equal(worktreeBranch(FRESH), 'worktree-a2a-fresh');
  assert.equal(remade.baseSha, null);

  rmSync(FRESH, { recursive: true, force: true });
  const again = createWorktree(REPO, FRESH, 'worktree-a2a-fresh', 'master', remade.generation);
  assert.ok(again.created);
  assert.ok(existsSync(FRESH));
});

test('service exclusion changes Git status once and reports a non-repository failure', async () => {
  const REPO = repository('service');
  const DIRT = path.join(REPO, '.promptobus-worktrees', 'dirt');
  createWorktree(REPO, DIRT, 'worktree-a2a-dirt', 'master');
  assert.ok(git(REPO, 'status', '--porcelain').stdout.includes('.promptobus-worktrees'));
  assert.equal((await excludeWorktrees(REPO)).status, 'added');
  assert.ok(!git(REPO, 'status', '--porcelain').stdout.includes('.promptobus-worktrees'));
  assert.equal((await excludeWorktrees(REPO)).status, 'present');
  assert.ok(
    readFileSync(path.join(REPO, '.git', 'info', 'exclude'), 'utf8').includes(
      '# promptobus-exclude:v1 promptobus service-worktrees-promptobus',
    ),
  );

  const notRepo = path.join(SB, 'not-a-repository');
  mkdirSync(notRepo);
  const result = await excludeWorktrees(notRepo);
  assert.equal(result.status, 'failed');
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
});

test('atomic exclude writes preserve user bytes, permissions and the old inode', async () => {
  const EXCL = path.join(SB, 'excl');
  mkdirSync(EXCL, { recursive: true });
  prepare(EXCL, 'init', '-q', '-b', 'master');
  const exclFile = path.join(EXCL, '.git', 'info', 'exclude');
  mkdirSync(path.dirname(exclFile), { recursive: true });
  writeFileSync(exclFile, '# a human line\nmy-junk/\n');
  chmodSync(exclFile, 0o600);
  const exclAdded = await excludeWorktrees(EXCL);
  assert.equal(exclAdded.status, 'added');
  assert.ok(readFileSync(exclFile, 'utf8').includes('my-junk/'));
  assert.ok(readFileSync(exclFile, 'utf8').includes('**/.promptobus-worktrees/'), readFileSync(exclFile, 'utf8'));
  assert.equal(statSync(exclFile).mode & 0o777, 0o600);
  assert.ok(
    !readdirSync(path.dirname(exclFile)).some((f) => f.startsWith('.tmp-exclude')),
    readdirSync(path.dirname(exclFile)).join(', '),
  );

  const EXCL2 = path.join(SB, 'excl2');
  mkdirSync(EXCL2, { recursive: true });
  prepare(EXCL2, 'init', '-q', '-b', 'master');
  const excl2File = path.join(EXCL2, '.git', 'info', 'exclude');
  mkdirSync(path.dirname(excl2File), { recursive: true });
  writeFileSync(excl2File, '# a human line\n');
  const excl2Alias = path.join(SB, 'exclude-before-write');
  linkSync(excl2File, excl2Alias);
  assert.equal((await excludeWorktrees(EXCL2)).status, 'added');
  assert.equal(readFileSync(excl2Alias, 'utf8'), '# a human line\n');
  assert.ok(readFileSync(excl2File, 'utf8').includes('**/.promptobus-worktrees/'), readFileSync(excl2Alias, 'utf8'));
});

const REPO = repository('exclusions');
const linked = path.join(SB, 'exclude-linked');
prepare(REPO, 'worktree', 'add', '-q', '--detach', linked);
const shared = path.join(REPO, '.git', 'info', 'exclude');
const lock = shared + '.promptobus.lock';
const original = Buffer.from([35, 255, 13, 10]);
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
function winningRule(name) {
  const result = git(REPO, 'check-ignore', '-v', '--', name);
  assert.ok([0, 1].includes(result.status), result.stderr);
  return result.stdout.split('\t')[0].split(':').at(-1);
}
function selected(name) {
  const result = git(REPO, 'check-ignore', '-q', '--', name);
  assert.ok([0, 1].includes(result.status), result.stderr);
  return [result.status, winningRule(name)];
}
const localRules = [
  [0, '*.local'],
  [1, '!keep.local'],
];

// Ask Git for ignored paths and winning rules separately: verbose output includes negations.
function selection() {
  const paths = ['other.local', 'keep.local'];
  const ignored = git(REPO, 'check-ignore', '--', ...paths);
  assert.ok([0, 1].includes(ignored.status), ignored.stderr);
  const names = ignored.stdout.trim().split('\n');
  const verbose = git(REPO, 'check-ignore', '-v', '--', ...paths);
  assert.ok([0, 1].includes(verbose.status), verbose.stderr);
  const rules = new Map(
    verbose.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [rule, name] = line.split('\t');
        return [name, rule.split(':').at(-1)];
      }),
  );
  return paths.map((name) => [names.includes(name) ? 0 : 1, rules.get(name) ?? '']);
}
const firstPair = marker(REPO) + '\n' + rule.pattern + '\n';

test('inspection follows the linked registration and separately confirms independent metadata', async () => {
  writeFileSync(shared, original);
  chmodSync(shared, 0o640);
  const snap = await inspectGitExclude(linked, [rule]);
  assert.equal(snap.status, 'inspected');
  assert.equal(snap.file, realpathSync(shared));
  assert.equal(snap.rules[0].before, 'absent');
  assert.equal(snap.rules[0].after, 'absent');
  assert.ok(original.equals(readFileSync(shared)));
  assert.ok(!existsSync(lock));

  const { registeredCheckout } = await import('../lib/git-exclude.js');
  const registration = realpathSync(git(linked, 'rev-parse', '--absolute-git-dir').stdout.trimEnd());
  const common = realpathSync(path.join(REPO, '.git'));
  const otherCommon = realpathSync(path.join(master, '.git'));
  const linkedFile = path.join(realpathSync(linked), '.git');
  assert.ok(registeredCheckout(registration, common, linkedFile));
  assert.ok(!registeredCheckout(registration, otherCommon, linkedFile));
  assert.ok(!registeredCheckout(registration, common, path.join(realpathSync(REPO), '.git')));

  const separateRoot = path.join(SB, 'separate-root');
  const separateMetadata = path.join(SB, 'separate-metadata');
  prepare(SB, 'init', '-q', '--separate-git-dir', separateMetadata, separateRoot);
  const separateFile = path.join(separateMetadata, 'info', 'exclude');
  const originalSeparate = readFileSync(separateFile);
  const unbound = await applyGitExclude(separateRoot, [ensure]);
  prepare(separateRoot, 'config', '--local', 'core.worktree', separateRoot);
  const bound = await inspectGitExclude(separateRoot, [rule]);
  assert.equal(unbound.code, 'unsafe-path');
  assert.equal(unbound.file, null);
  assert.ok(originalSeparate.equals(readFileSync(separateFile)));
  assert.ok(!existsSync(separateFile + '.promptobus.lock'));
  assert.equal(bound.status, 'inspected');
  assert.equal(bound.file, realpathSync(path.join(separateMetadata, 'info', 'exclude')));
});

test('contending writers preserve concurrent edits and distinct ownership across physical aliases', async () => {
  writeFileSync(shared, original);
  chmodSync(shared, 0o640);
  mkdirSync(lock);
  const workspaceWriter = startWriter(linked, ensure);
  const serviceWriter = startWriter(REPO);
  const blocked = await Promise.all([workspaceWriter.contended, serviceWriter.contended]);
  const beforeRelease = text();
  appendFileSync(shared, 'human/\n');
  rmSync(lock, { recursive: true });
  const [result, serviceResult] = await Promise.all([workspaceWriter.result, serviceWriter.result]);
  assert.ok(blocked.every(Boolean));
  assert.equal(beforeRelease, original.toString('latin1'));
  assert.equal(result.status, 'changed');
  assert.equal(result.rules[0].after, 'owned');
  assert.equal(serviceResult.status, 'added');
  assert.ok(text().startsWith(beforeRelease + 'human/\n'));
  assert.ok(text().includes(marker(linked)));
  assert.ok(text().includes('# promptobus-exclude:v1 promptobus service-worktrees'));
  assert.equal(statSync(shared).mode & 0o777, 0o640);
  const alias = path.join(SB, 'exclude-alias');
  symlinkSync(linked, alias, 'junction');
  const beforeReplay = text();
  assert.equal((await applyGitExclude(alias, [ensure])).status, 'unchanged');
  assert.equal(text(), beforeReplay);

  appendFileSync(shared, '!keep.local\n');
  const beforeGroup = selection();
  const second = await applyGitExclude(REPO, [ensure]);
  assert.equal(second.status, 'changed');
  assert.equal(second.rules[0].before, 'absent');
  assert.equal(second.rules[0].after, 'owned');
  assert.notEqual(stored(REPO), stored(linked));
  assert.ok(text().includes(marker(REPO)));
  assert.ok(text().includes(marker(linked)));
  assert.deepEqual(beforeGroup, localRules);
  assert.deepEqual(selection(), beforeGroup);

  const both = text();
  writeFileSync(shared, both.replace(firstPair, firstPair + '!other.local\n'), 'latin1');
  const split = text();
  assert.equal((await applyGitExclude(linked, [remove])).code, 'conflict');
  assert.equal(text(), split);
  const laterSelection = selection();
  const earlyRemoval = await applyGitExclude(REPO, [remove]);
  assert.equal(earlyRemoval.status, 'changed');
  assert.equal(earlyRemoval.rules[0].after, 'absent');
  assert.equal(text(), split.replace(firstPair, ''));
  assert.deepEqual(selection(), laterSelection);

  const third = path.join(SB, 'exclude-third');
  prepare(REPO, 'worktree', 'add', '-q', '--detach', third);
  writeFileSync(shared, split, 'latin1');
  const beforeThird = selection();
  const thirdPair = marker(third) + '\n' + rule.pattern + '\n';
  const addThird = await applyGitExclude(third, [ensure]);
  assert.equal(addThird.status, 'changed');
  assert.equal(text(), split.replace(firstPair, thirdPair + firstPair));
  assert.deepEqual(beforeThird, localRules);
  assert.deepEqual(selection(), beforeThird);
  writeFileSync(shared, both, 'latin1');

  const removed = await applyGitExclude(linked, [remove]);
  const remaining = text();
  assert.equal(removed.status, 'changed');
  assert.equal(removed.rules[0].after, 'absent');
  assert.ok(!remaining.includes(marker(linked)));
  assert.ok(remaining.includes(firstPair));
  assert.ok(remaining.includes('# promptobus-exclude:v1 promptobus service-worktrees'));
  assert.ok(remaining.startsWith(original.toString('latin1') + 'human/\n'));
  assert.deepEqual(selection(), beforeGroup);
  assert.equal((await applyGitExclude(linked, [remove])).status, 'unchanged');
  assert.equal(text(), remaining);
});

test('an embedded CR does not let rollback reorder user negations', async () => {
  const crName = 'a\rb.local';
  const crFile = firstPair + '!' + crName + '\n' + marker(linked) + '\n' + rule.pattern + '\n';
  writeFileSync(shared, crFile);
  const crBefore = selected(crName);
  const crRemoval = await applyGitExclude(linked, [remove]);
  assert.equal(crRemoval.code, 'conflict');
  assert.equal(text(), crFile);
  assert.deepEqual(crBefore, [0, '*.local']);
  assert.deepEqual(selected(crName), crBefore);
});

test('trailing spaces preserve foreign patterns and negations', async () => {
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
    assert.equal(state, 'foreign');
    assert.equal(kept.status, 'unchanged');
    assert.equal(text(), withSpaces);
    assert.equal(before[0], 1);
    assert.ok(before[1].startsWith('!'));
    assert.deepEqual(selected(name), before);
  }
});

test('inherited rule properties survive the input snapshot', async () => {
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
  assert.equal(appliedPrototype.status, 'changed');
  assert.equal(text(), '# user\n' + firstPair);
});

test('final backslash parity agrees with Git', async () => {
  for (const count of [1, 2, 3, 4]) {
    const pattern = '*.tmp' + '\\'.repeat(count);
    const filename = 'x.tmp' + '\\'.repeat(Math.floor(count / 2));
    writeFileSync(shared, '# user\n' + pattern + '\n');
    const native = selected(filename);
    writeFileSync(shared, '# user\n');
    const before = selected(filename);
    const write = await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, pattern } }]);
    const after = selected(filename);
    const dangling = count % 2 === 1;
    assert.equal(native[0], dangling ? 1 : 0, pattern);
    assert.equal(before[0], 1, pattern);
    if (dangling) {
      assert.equal(write.code, 'conflict', pattern);
      assert.equal(text(), '# user\n');
    } else {
      assert.equal(write.status, 'changed', pattern);
      assert.equal(text(), '# user\n' + marker(REPO) + '\n' + pattern + '\n');
    }
    assert.deepEqual(after, dangling ? before : native, pattern);
  }
});

test('replacement preserves Git selection in either order', async () => {
  const keyReplacement = { ...rule, key: 'replacement' };
  const replacementChange = { ...ensure, rule: keyReplacement };
  for (const removeFirst of [true, false]) {
    const prior = '# user\n' + firstPair + '!keep.local\n';
    writeFileSync(shared, prior);
    const before = selection();
    const order = removeFirst ? [remove, replacementChange] : [replacementChange, remove];
    const replaced = await applyGitExclude(REPO, order);
    const after = selection();
    assert.equal(replaced.status, 'changed');
    assert.equal(replaced.rules.find((r) => r.rule.key === keyReplacement.key)?.after, 'owned');
    assert.ok(!text().includes(marker(REPO)));
    assert.ok(text().startsWith('# user\n# promptobus-exclude:v1 workspace '));
    assert.ok(text().endsWith('\n*.local\n!keep.local\n'));
    assert.deepEqual(before, localRules);
    assert.deepEqual(after, before);
  }
});

test('equivalent patterns still require exact ownership bytes', async () => {
  const paddedRule = { ...rule, pattern: rule.pattern + '  ' };
  const paddedPair = marker(REPO) + '\n' + paddedRule.pattern + '\n';
  const paddedFile = paddedPair + '!keep.local\n';
  writeFileSync(shared, paddedFile);
  const paddedSelection = selection();
  const peerBefore = await inspectGitExclude(linked, [rule]);
  const addPeer = await applyGitExclude(linked, [ensure]);
  const peerSelection = selection();
  assert.equal(peerBefore.rules?.[0].before, 'absent');
  assert.equal(addPeer.status, 'changed');
  assert.equal(text(), marker(linked) + '\n' + rule.pattern + '\n' + paddedFile);
  assert.deepEqual(paddedSelection, localRules);
  assert.deepEqual(peerSelection, paddedSelection);
  const peerBytes = readFileSync(shared);
  assert.equal((await inspectGitExclude(REPO, [paddedRule])).rules?.[0].before, 'owned');
  assert.equal((await inspectGitExclude(REPO, [rule])).code, 'conflict');
  assert.equal((await applyGitExclude(REPO, [remove])).code, 'conflict');
  assert.ok(readFileSync(shared).equals(peerBytes));
});

test('invalid surrogates refuse writes while valid Unicode round trips', async () => {
  for (const surrogate of ['\ud800', '\udfff']) {
    writeFileSync(shared, '# user\n');
    const bytes = readFileSync(shared);
    const malformed = { ...rule, pattern: 'part' + surrogate + '.local' };
    const inspected = await inspectGitExclude(REPO, [malformed]);
    const applied = await applyGitExclude(REPO, [{ ...ensure, rule: malformed }]);
    assert.equal(inspected.code, 'conflict');
    assert.equal(applied.code, 'conflict');
    assert.ok(readFileSync(shared).equals(bytes));
  }
  for (const pattern of ['valid-\u{1f682}', 'valid-\ufffd']) {
    writeFileSync(shared, '# user\n');
    const applied = await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, pattern } }]);
    assert.equal(applied.status, 'changed');
    assert.ok(readFileSync(shared).equals(Buffer.from('# user\n' + marker(REPO) + '\n' + pattern + '\n')));
    assert.equal(selected(pattern)[0], 0);
  }
});

test('inspection captures values before the caller can mutate its input', async () => {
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
  assert.equal(answer.status, 'inspected');
  assert.equal(answer.rules[0].before, 'owned');
  assert.equal(answer.rules[0].after, 'owned');
  assert.equal(answer.rules[0].rule.owner, rule.owner);
  assert.equal(answer.rules[0].rule.key, rule.key);
  assert.equal(answer.rules[0].rule.pattern, rule.pattern);
  assert.equal((await inspectGitExclude(REPO, [queried])).rules?.[0].before, 'absent');
  assert.equal(text(), firstPair);
});

test('inert directory patterns are rejected and anchored cache rules match only the root', async () => {
  for (const pattern of ['/', '!/', '/  ', '!/  ']) {
    const prior = '# user\n!cache/\n';
    writeFileSync(shared, prior);
    const inactive = { ...rule, pattern };
    const inspected = await inspectGitExclude(REPO, [inactive]);
    const applied = await applyGitExclude(REPO, [{ ...ensure, rule: inactive }]);
    assert.equal(inspected.code, 'conflict');
    assert.equal(applied.code, 'conflict');
    assert.equal(text(), prior);
  }
  writeFileSync(shared, '# user\n');
  const cacheRule = { ...rule, pattern: '/cache/' };
  const cacheWrite = await applyGitExclude(REPO, [{ ...ensure, rule: cacheRule }]);
  assert.equal(cacheWrite.status, 'changed');
  assert.equal(cacheWrite.rules[0].after, 'owned');
  assert.equal(text(), '# user\n' + marker(REPO) + '\n/cache/\n');
  assert.deepEqual(selected('cache/file'), [0, '/cache/']);
  assert.equal(selected('nested/cache/file')[0], 1);
});

test('replaying removal keeps an identical foreign rule', async () => {
  writeFileSync(shared, firstPair + rule.pattern + '\n');
  const firstRemoval = await applyGitExclude(REPO, [remove]);
  const repeatedRemoval = await applyGitExclude(REPO, [remove]);
  assert.equal(firstRemoval.status, 'changed');
  assert.equal(firstRemoval.rules[0].after, 'foreign');
  assert.equal(repeatedRemoval.status, 'unchanged');
  assert.equal(repeatedRemoval.rules[0].before, 'foreign');
  assert.equal(repeatedRemoval.rules[0].after, 'foreign');
  assert.equal(text(), rule.pattern + '\n');
});

test('legacy rules, negative patterns and final newlines retain Git priority', async () => {
  const legacy = '# promptobus: service worktrees of Promptobus workers\r\n**/.claude/worktrees/\r\n';
  const legacyRule = { owner: 'promptobus', key: 'service-worktrees', pattern: '**/.claude/worktrees/' };
  writeFileSync(shared, legacy);
  const historical = await inspectGitExclude(REPO, [legacyRule]);
  assert.equal(historical.rules[0].before, 'foreign');
  assert.equal(
    (await applyGitExclude(REPO, [{ rule: legacyRule, expected: 'foreign', action: 'ensure' }])).status,
    'unchanged',
  );
  assert.equal((await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status, 'present');
  assert.equal(text(), legacy);
  writeFileSync(shared, '.claude/worktrees/\n');
  assert.equal((await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status, 'present');
  assert.equal(text(), '.claude/worktrees/\n');

  // Git applies a directory-only pattern to a bare name only if the directory exists.
  mkdirSync(path.join(REPO, PROMPTOBUS_WORKTREE_DIR_REL), { recursive: true });
  for (const ending of ['\n', '']) {
    const negative = '!**/.promptobus-worktrees/' + ending;
    writeFileSync(shared, negative);
    const added = await excludeWorktrees(REPO);
    const ignored = git(REPO, 'check-ignore', '-q', '--', '.promptobus-worktrees/example/file').status;
    const pattern = winningRule('.promptobus-worktrees');
    if (!ending && added.status === 'failed') {
      assert.equal(text(), negative);
      assert.equal(ignored, 1);
      assert.equal(pattern, '!**/.promptobus-worktrees/');
    } else {
      assert.equal(added.status, 'added');
      assert.equal(ignored, 0);
      assert.equal(pattern, '**/.promptobus-worktrees/');
    }
  }

  for (const spelling of ['.claude/worktrees/', '**/.claude/worktrees/']) {
    const userRules = spelling + '  \n!.claude/worktrees/\n';
    writeFileSync(shared, userRules);
    const service = await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL);
    assert.equal(service.status, 'present');
    assert.equal(text(), userRules);
    assert.equal(git(REPO, 'check-ignore', '-q', '--', '.claude/worktrees/example/file').status, 1);
  }
});

test('service writer decides under lock after a concurrent legacy edit', async () => {
  for (const initialLegacy of [false, true]) {
    const line = '.promptobus-worktrees/\n';
    writeFileSync(shared, initialLegacy ? line : '');
    mkdirSync(lock);
    const service = startWriter(REPO);
    const waited = await service.contended;
    writeFileSync(shared, initialLegacy ? '' : line);
    rmSync(lock, { recursive: true });
    const verdict = await service.result;
    assert.ok(waited);
    assert.ok(
      initialLegacy
        ? verdict.status === 'added' && text().includes('promptobus service-worktrees-promptobus')
        : verdict.status === 'present' && text() === line,
    );
  }
});

test('a managed historical pair retains the user negation', async () => {
  const alternateService = { ...rule, pattern: '.claude/worktrees/' };
  writeFileSync(shared, '');
  await applyGitExclude(REPO, [{ ...ensure, rule: alternateService }]);
  appendFileSync(shared, '!.claude/worktrees/\n');
  const managedHistorical = text();
  const historicalSelection = selected('.claude/worktrees');
  assert.equal((await excludeWorktrees(REPO, LEGACY_WORKTREE_DIR_REL)).status, 'present');
  assert.equal(text(), managedHistorical);
  assert.equal(historicalSelection[0], 1);
  assert.deepEqual(selected('.claude/worktrees'), historicalSelection);
});

test('a UTF-8 BOM survives foreign, owned and empty rule changes', async () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const bomRules = Buffer.concat([bom, Buffer.from('*.local\r\n!keep.local\r\n')]);
  writeFileSync(shared, bomRules);
  const bomSelection = selection();
  const bomBefore = await inspectGitExclude(REPO, [rule]);
  const bomEnsure = await applyGitExclude(REPO, [{ ...ensure, expected: 'foreign' }]);
  assert.equal(bomBefore.rules[0].before, 'foreign');
  assert.equal(bomEnsure.status, 'unchanged');
  assert.ok(bomRules.equals(readFileSync(shared)));
  assert.deepEqual(selection(), bomSelection);
  assert.equal(selected('keep.local')[1], '!keep.local');
  const leadingPair = Buffer.concat([bom, Buffer.from(firstPair + '!keep.local\n')]);
  writeFileSync(shared, leadingPair);
  const bomOwn = await inspectGitExclude(REPO, [rule]);
  const bomRemove = await applyGitExclude(REPO, [remove]);
  assert.equal(bomOwn.rules[0].before, 'owned');
  assert.equal(bomRemove.status, 'changed');
  assert.ok(Buffer.concat([bom, Buffer.from('!keep.local\n')]).equals(readFileSync(shared)));
  writeFileSync(shared, bom);
  const bomOnlyAdd = await applyGitExclude(REPO, [ensure]);
  const bomOnlyPair = readFileSync(shared);
  const bomOnlyRemove = await applyGitExclude(REPO, [remove]);
  assert.equal(bomOnlyAdd.status, 'changed');
  assert.ok(bomOnlyPair.equals(Buffer.concat([bom, Buffer.from(firstPair)])));
  assert.equal(bomOnlyRemove.status, 'changed');
  assert.ok(readFileSync(shared).equals(bom));
});

test('a batch cannot remove the only pattern another change needs', async () => {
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
    assert.equal(incompatible.code, 'conflict');
    assert.equal(text(), starting);
  }
  writeFileSync(shared, '');
  await applyGitExclude(REPO, [{ rule: provider, expected: 'absent', action: 'ensure' }]);
  appendFileSync(shared, '*.local\n');
  const compatible = await applyGitExclude(REPO, [
    { rule: provider, expected: 'owned', action: 'remove' },
    { rule: subscriber, expected: 'foreign', action: 'ensure' },
  ]);
  assert.equal(compatible.status, 'changed');
  assert.ok(compatible.rules.every((item) => item.after === 'foreign'));
  assert.equal(text(), '*.local\n');
});

test('queued changes snapshot caller input before acquiring the lock', async () => {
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
  assert.equal(captured.status, 'changed');
  assert.equal(captured.rules.length, intended.length);
  assert.ok(
    captured.rules.every(
      (item, i) =>
        item.rule.key === intended[i].rule.key &&
        item.rule.pattern === intended[i].rule.pattern &&
        item.before === 'absent' &&
        item.after === 'owned',
    ),
  );
  assert.ok(capturedRules.rules.every((item) => item.before === 'owned'));
});

test('changed or duplicate markers refuse the batch and escaped patterns round trip', async () => {
  writeFileSync(shared, firstPair + '# user');
  const mismatch = { rule: { ...rule, pattern: 'other' }, expected: 'owned', action: 'remove' };
  const saved = text();
  assert.equal(
    (await applyGitExclude(REPO, [{ ...ensure, rule: { ...rule, key: 'earlier', pattern: 'other/' } }, mismatch])).code,
    'conflict',
  );
  assert.equal(text(), saved);
  appendFileSync(shared, '\n' + firstPair);
  const duplicate = text();
  assert.equal((await inspectGitExclude(REPO, [rule])).code, 'conflict');
  assert.equal((await applyGitExclude(REPO, [remove])).code, 'conflict');
  assert.equal(text(), duplicate);
  writeFileSync(shared, '# user text without newline');
  const invalid = [
    { ...rule, key: 'Upper' },
    { ...rule, pattern: '# inert' },
    { ...rule, pattern: 'x\ny' },
    { ...rule, pattern: '' },
  ];
  assert.ok(
    (await Promise.all(invalid.map((item) => applyGitExclude(REPO, [{ ...ensure, rule: item }])))).every(
      (r) => r.code === 'conflict',
    ),
  );
  assert.equal(text(), '# user text without newline');
  const escaped = { ...rule, pattern: '\\#literal\\ ' };
  const inserted = await applyGitExclude(REPO, [{ ...ensure, rule: escaped }]);
  const escapedPresent = text().includes('\n\\#literal\\ \n');
  const rolledBack = await applyGitExclude(REPO, [{ ...remove, rule: escaped }]);
  assert.equal(inserted.status, 'changed');
  assert.ok(escapedPresent);
  assert.equal(rolledBack.status, 'changed');
  assert.equal(text(), '# user text without newline');
});

test('external paths and symlinks are refused without writes', async () => {
  writeFileSync(shared, '# original');
  const externalFile = path.join(SB, 'foreign-exclude-file');
  writeFileSync(externalFile, 'outside');
  rmSync(shared);
  symlinkSync(externalFile, shared);
  const redirected = await applyGitExclude(REPO, [ensure]);
  const suppliedFile = await applyGitExclude(externalFile, [ensure]);
  assert.equal(redirected.code, 'unsafe-path');
  assert.equal(redirected.file, null);
  assert.equal(suppliedFile.code, 'unsafe-path');
  assert.equal(suppliedFile.file, null);
  assert.equal(readFileSync(externalFile, 'utf8'), 'outside');
  assert.ok(!existsSync(lock));
  rmSync(shared);
  const missing = await inspectGitExclude(REPO, [rule]);
  assert.equal(missing.status, 'inspected');
  assert.ok(!existsSync(shared));
});

test('a busy lock or live reclaim holder never creates the missing target', async () => {
  rmSync(shared, { force: true });
  mkdirSync(lock);
  const busy = await applyGitExclude(linked, [ensure]);
  assert.equal(busy.status, 'refused');
  assert.equal(busy.code, 'busy');
  assert.ok(!existsSync(shared));
  assert.ok(existsSync(lock));
  rmSync(lock, { recursive: true });

  mkdirSync(path.join(lock, '.reclaim'), { recursive: true });
  writeFileSync(path.join(lock, '.reclaim', 'owner'), JSON.stringify({ pid: process.pid }));
  const reclaimBusy = await applyGitExclude(linked, [ensure]);
  assert.equal(reclaimBusy.code, 'busy');
  assert.ok(reclaimBusy.reason.includes('live reclamation holder'));
  assert.ok(!existsSync(shared));
  assert.ok(existsSync(path.join(lock, '.reclaim', 'owner')));
  rmSync(lock, { recursive: true });
});

test('a queued writer cannot inherit a replaced registration', async () => {
  rmSync(shared, { force: true });
  mkdirSync(lock);
  const originalCheckout = startWriter(linked, ensure);
  const generationWaited = await originalCheckout.contended;
  const movedRegistration = git(REPO, 'worktree', 'move', linked, path.join(SB, 'previous-exclude-linked'));
  const replaced = git(REPO, 'worktree', 'add', '-q', '--detach', linked);
  rmSync(lock, { recursive: true });
  const generationResult = await originalCheckout.result;
  assert.ok(generationWaited);
  assert.equal(movedRegistration.status, 0);
  assert.equal(replaced.status, 0);
  assert.equal(generationResult.code, 'unsafe-path');
  assert.equal(generationResult.file, null);
  assert.ok(!existsSync(shared));
  assert.ok(!existsSync(lock));
});

test('status above one MiB is dirty rather than unknown', () => {
  const BIG = repository('big');
  const BIGWT = checkout(BIG, 'big');
  const longName = 'x'.repeat(240);
  for (let i = 0; i < 5000; i += 1) writeFileSync(path.join(BIGWT, `${longName}-${i}`), '');
  const bigStatus = git(BIGWT, 'status', '--porcelain');
  assert.ok(bigStatus.stdout.length > 1024 * 1024, String(bigStatus.stdout.length));
  const bigInfo = inspectWorktree(BIG, BIGWT, 'master');
  assert.equal(bigInfo.dirty, true);
});

test('session liveness distinguishes missing PID support and stale duplicate names', () => {
  const LIVE = { id: 'a6110205', kind: 'background', pid: 7506, status: 'idle', state: 'done' };
  const GHOST = { id: '72c77534', kind: 'background', state: 'blocked' };
  assert.equal(sessionLiveness(LIVE, [LIVE, GHOST]), 'alive');
  assert.equal(sessionLiveness(GHOST, [LIVE, GHOST]), 'stale');
  assert.equal(sessionLiveness(null, [LIVE]), 'dead');
  assert.equal(sessionLiveness({ name: 'x', status: 'running' }, [{ name: 'x', status: 'running' }]), 'alive');
  assert.equal(sessionLiveness({ name: 'x' }), 'alive');

  const DUP = 'a2a · task · repo · 0826-1048';
  const dupList = [
    { id: 'old', name: DUP, state: 'blocked' },
    { id: 'new-one', name: DUP, pid: 999, state: 'working' },
  ];
  assert.equal(findSession(dupList, DUP)?.id, 'new-one');
  assert.equal(findSession([dupList[0], { id: 'x', pid: 7, name: 'another' }], DUP)?.id, 'old');
});

test('liftoff polls distinguish delayed, dead, unknown and ghost sessions', async () => {
  const seenAfter = (n) => {
    let i = 0;
    return () => (i++ < n ? [] : [{ id: 'z', name: 'a2a · test', pid: 5 }]);
  };
  assert.equal((await awaitSession('a2a · test', { tries: 3, delayMs: 1, sessions: seenAfter(2) })).state, 'alive');
  const ghostOnly = () => [
    { id: 'ghost', name: 'a2a · test', state: 'blocked' },
    { id: 'foreign', name: 'another', pid: 3 },
  ];
  const onlyGhost = await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: ghostOnly });
  assert.equal(onlyGhost.state, 'dead');
  assert.equal(onlyGhost.ghost?.id, 'ghost');

  assert.equal((await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: () => [] })).state, 'dead');
  assert.equal((await awaitSession('a2a · test', { tries: 2, delayMs: 1, sessions: () => null })).state, 'unknown');
  assert.equal((await awaitSession('a2a · test', { tries: 1, delayMs: 1, sessions: seenAfter(0) })).session?.id, 'z');
});

test('a listed ID takes priority and a free-text token cannot bind a session', () => {
  const BG_OUT = 'backgrounded · cafe12 · a2a-worker';
  assert.equal(spawnedSessionId({ state: 'alive', session: { id: 'z' } }, BG_OUT), 'z');
  assert.notEqual(
    parseSessionId(BG_OUT),
    'z',
    `${spawnedSessionId({ state: 'alive', session: { id: 'z' } }, BG_OUT)} vs ${parseSessionId(BG_OUT)}`,
  );
  assert.equal(spawnedSessionId({ state: 'unknown', session: null }, BG_OUT), parseSessionId(BG_OUT));
  const TOKEN_OUT = 'agent: run42x started';
  assert.equal(parseSessionId(TOKEN_OUT), 'run42x');
  assert.equal(
    spawnedSessionId({ state: 'unknown', session: null }, TOKEN_OUT),
    null,
    `${parseSessionId(TOKEN_OUT)} · ${spawnedSessionId({ state: 'unknown', session: null }, TOKEN_OUT)}`,
  );
});

test('liftoff has no static dependency on spawn', () => {
  const liftoffSrc = readFileSync(sourceFile(path.join(here, '..', 'lib', 'liftoff.js')), 'utf8');
  assert.ok(
    !/^\s*import\s[^;]*from\s+'\.\/spawn\.js'/m.test(liftoffSrc),
    liftoffSrc
      .split('\n')
      .filter((l) => /from '\.\/spawn\.js'/.test(l))
      .join(' | ') || 'no imports',
  );
});

const GEN_SB = path.join(realpathSync(SB), 'generation-suite');
mkdirSync(GEN_SB, { recursive: true });
const WS_GEN = path.join(GEN_SB, 'ws');
mkdirSync(WS_GEN, { recursive: true });
writeHostConfig(WS_GEN, { tools: ['claude'] });
writeFileSync(path.join(WS_GEN, 'AGENTS.md'), 'workspace\n');
const HOME_GEN = path.join(WS_GEN, '.promptobus');
const CLONE_GEN = path.join(WS_GEN, 'repos', 'team', 'svc');
mkdirSync(CLONE_GEN, { recursive: true });
prepare(CLONE_GEN, 'init', '-q', '-b', 'main');
writeFileSync(path.join(CLONE_GEN, 'AGENTS.md'), 'repo\n');
writeFileSync(path.join(CLONE_GEN, 'a.txt'), 'v1\n');
prepare(CLONE_GEN, 'add', 'AGENTS.md', 'a.txt');
prepare(CLONE_GEN, 'commit', '-qm', 'init');

const OTHER_CLONE = path.join(GEN_SB, 'foreign-clone');
mkdirSync(OTHER_CLONE, { recursive: true });
prepare(OTHER_CLONE, 'init', '-q', '-b', 'main');
commitFile(OTHER_CLONE, 'b.txt', 'foreign\n', 'foreign');

test('new and legacy root exclusions stay independent', async () => {
  assert.equal(WORKTREE_DIR_REL, PROMPTOBUS_WORKTREE_DIR_REL);
  assert.equal(WORKTREE_DIR_REL, '.promptobus-worktrees');
  assert.equal(LEGACY_WORKTREE_DIR_REL, path.join('.claude', 'worktrees'));

  const EXCL_DUAL = path.join(GEN_SB, 'excl-dual');
  mkdirSync(EXCL_DUAL, { recursive: true });
  prepare(EXCL_DUAL, 'init', '-q', '-b', 'main');
  const dualExcludeFile = path.join(EXCL_DUAL, '.git', 'info', 'exclude');
  writeFileSync(dualExcludeFile, '# user comment\n!.claude/worktrees/\n');
  const legacyExclAdd = await excludeWorktrees(EXCL_DUAL, LEGACY_WORKTREE_DIR_REL);
  const newExclAdd = await excludeWorktrees(EXCL_DUAL, PROMPTOBUS_WORKTREE_DIR_REL);
  const newExclRepeat = await excludeWorktrees(EXCL_DUAL, PROMPTOBUS_WORKTREE_DIR_REL);
  const dualText = readFileSync(dualExcludeFile, 'utf8');
  assert.equal(legacyExclAdd.status, 'added');
  assert.equal(legacyExclAdd.pattern, '**/.claude/worktrees/');
  assert.equal(newExclAdd.status, 'added');
  assert.equal(newExclAdd.pattern, '**/.promptobus-worktrees/');
  assert.equal(newExclRepeat.status, 'present');
  assert.ok(dualText.includes('# user comment\n'));
  assert.ok(dualText.includes('# promptobus-exclude:v1 promptobus service-worktrees\n**/.claude/worktrees/\n'));
  assert.ok(
    dualText.includes('# promptobus-exclude:v1 promptobus service-worktrees-promptobus\n**/.promptobus-worktrees/\n'),
  );
  assert.equal(git(EXCL_DUAL, 'check-ignore', '-q', '--', '.claude/worktrees/x/f').status, 0);
  assert.equal(git(EXCL_DUAL, 'check-ignore', '-q', '--', '.promptobus-worktrees/x/f').status, 0, dualText);

  const EXCL_ONLY_OLD = path.join(GEN_SB, 'excl-only-old');
  mkdirSync(EXCL_ONLY_OLD, { recursive: true });
  prepare(EXCL_ONLY_OLD, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), '.claude/worktrees/\n');
  const onlyOldNew = await excludeWorktrees(EXCL_ONLY_OLD, PROMPTOBUS_WORKTREE_DIR_REL);
  assert.equal(onlyOldNew.status, 'added');
  assert.ok(
    readFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), 'utf8').includes('**/.promptobus-worktrees/'),
  );
  assert.ok(readFileSync(path.join(EXCL_ONLY_OLD, '.git', 'info', 'exclude'), 'utf8').includes('.claude/worktrees/\n'));

  assert.equal(
    worktreeExcludeRoot(CLONE_GEN, path.join(CLONE_GEN, '.promptobus-worktrees', 'w1')),
    PROMPTOBUS_WORKTREE_DIR_REL,
  );
  assert.equal(
    worktreeExcludeRoot(CLONE_GEN, path.join(CLONE_GEN, '.claude', 'worktrees', 'w1')),
    LEGACY_WORKTREE_DIR_REL,
  );
});

test('worktree registration requires one unambiguous three-path Git response', () => {
  const repo = repository('registration with spaces');
  const tree = path.join(repo, 'parent with space ', 'linked checkout');
  const { generation } = createWorktree(repo, tree, 'worktree-registration', 'master');
  const check = () => verifyWorktreeGeneration(repo, tree, generation);
  const physicalTree = realpathSync(tree);
  const original = childProcess.spawnSync;
  const calls = [];
  let reply;
  try {
    childProcess.spawnSync = (command, args, options) => {
      if (
        command === 'git' &&
        args.includes(physicalTree) &&
        args.includes('rev-parse') &&
        !args.includes('--abbrev-ref')
      ) {
        calls.push(args.slice(args.indexOf('rev-parse')));
        if (reply) return reply;
      }
      return original(command, args, options);
    };
    syncBuiltinESMExports();
    const valid = check();
    assert.ok(valid.ok, valid.reason);
    assert.deepEqual(calls, [
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
    ]);
    assert.deepEqual(verifyWorktreeGeneration(OTHER_CLONE, tree, generation), {
      ok: false,
      reason: 'worktree belongs to a different git repository',
    });
    const paths = [physicalTree, valid.adminDir, path.join(realpathSync(repo), '.git')];
    const layout = paths.join('\n') + '\n';
    for (const [status, stdout] of [
      [1, layout],
      [0, layout + '\n'],
      [0, layout + '/extra\n'],
      [0, layout.replace('linked', 'link\ned')],
      [0, layout.replace('linked', 'link\red')],
      [0, layout.replace(paths[1], '')],
      [0, layout.replace(paths[1], 'relative')],
      [0, paths.slice(0, 2).join('\n') + '\n'],
    ]) {
      reply = { status, stdout, stderr: '' };
      assert.deepEqual(
        check(),
        { ok: false, reason: 'git could not confirm worktree registration' },
        JSON.stringify(reply),
      );
    }
    reply = { status: 0, stdout: layout.slice(0, -1) + ' \n', stderr: '' };
    assert.deepEqual(check(), { ok: false, reason: 'worktree belongs to a different git repository' });
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
  assert.ok(check().ok);
});

test('recreating the same path and branch invalidates its old generation', () => {
  const GEN_WT = path.join(CLONE_GEN, '.claude', 'worktrees', 'gen-probe');
  const genBranch = 'worktree-promptobus-gen-probe';
  const madeGen1 = createWorktree(CLONE_GEN, GEN_WT, genBranch, 'main');
  const adminDir1 = realpathSync(git(GEN_WT, 'rev-parse', '--absolute-git-dir').stdout.trim());
  const markerPath1 = path.join(adminDir1, WORKTREE_MARKER_FILE);
  const markerJson1 = existsSync(markerPath1) ? JSON.parse(readFileSync(markerPath1, 'utf8')) : null;
  assert.ok(madeGen1.created);
  assert.equal(typeof madeGen1.generation, 'string');
  assert.ok(madeGen1.generation.length > 0);
  assert.ok(existsSync(markerPath1));
  assert.equal(markerJson1?.generation, madeGen1.generation);
  assert.ok(verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen1.generation).ok);
  assert.equal(
    git(GEN_WT, 'status', '--porcelain', '--untracked-files=all').stdout.trim(),
    '',
    JSON.stringify({ madeGen1, markerJson1 }),
  );
  prepare(CLONE_GEN, 'worktree', 'remove', GEN_WT);
  const madeGen2 = createWorktree(CLONE_GEN, GEN_WT, genBranch, 'main', madeGen1.generation);
  assert.ok(madeGen2.created);
  assert.ok(madeGen2.reused);
  assert.equal(typeof madeGen2.generation, 'string');
  assert.notEqual(madeGen2.generation, madeGen1.generation);
  assert.ok(verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen2.generation).ok);
  assert.ok(
    !verifyWorktreeGeneration(CLONE_GEN, GEN_WT, madeGen1.generation).ok,
    JSON.stringify({ g1: madeGen1.generation, g2: madeGen2.generation }),
  );
  prepare(CLONE_GEN, 'worktree', 'remove', GEN_WT);
  prepare(CLONE_GEN, 'branch', '-D', genBranch);
});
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

test.describe('managed worktrees', () => {
  let spawnService;
  test.before(() => {
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    process.env.PROMPTOBUS_HOME = HOME_GEN;
    process.env.PATH = `${STUB_BIN}${path.delimiter}${path.join(here, '..', 'node_modules', '.bin')}${path.delimiter}${priorPath ?? ''}`;
    process.env.PROMPTOBUS_WARDEN = 'off';
    spawnService = ownedServiceFixture();
    store.bindSessionIdentity(() => ({ id: 'owner-gen-suite' }));
  });
  test.after(() => {
    spawnService.restore();
    store.bindSessionIdentity(null);
    if (priorHome === undefined) delete process.env.PROMPTOBUS_HOME;
    else process.env.PROMPTOBUS_HOME = priorHome;
    process.env.PATH = priorPath;
    if (priorWarden === undefined) delete process.env.PROMPTOBUS_WARDEN;
    else process.env.PROMPTOBUS_WARDEN = priorWarden;
    if (priorClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorClaudeConfig;
  });
  const tool = { ok: true, bin: path.join(STUB_BIN, 'claude'), version: '2.1.295' };
  function launch(host, repo, task, worker, options = {}) {
    rmSync(STUB_BG, { force: true });
    return capture(() =>
      spawnWorker(host, { repo, brief: SPAWN_BRIEF, task, worker, harness: 'claude', tool, ...options }),
    );
  }
  const svc = 'repos/team/svc';
  const resume = (task, worker) =>
    planSpawn(WS_GEN, { repo: svc, brief: SPAWN_BRIEF, task, worker, harness: 'claude', sessions: {} });
  function record(home, task, worker, repo, repoAbs, worktree, branch, generation, sessionRef = 'dead-' + worker) {
    const address = 'worker:' + worker;
    store.upsertParticipant(
      home,
      task,
      store.participantRecord(address, {
        harness: 'claude',
        model: 'opus',
        mode: 'managed',
        sessionRef,
        repo,
        repoAbs,
        worktree,
        worktreeName: path.basename(worktree),
        branch,
        ...(generation ? { worktreeGeneration: generation } : {}),
      }),
    );
    if (generation) store.recordWorktreeGeneration(home, task, address, generation);
  }

  test('spawn matches the task and participant generation to the Git marker', async () => {
    const SPAWN_TASK = 'wtgen-spawn-t20261206-010000';
    store.createTask(HOME_GEN, { id: SPAWN_TASK, title: 'worktree generation spawn', owner: 'owner-gen-suite' });
    await launch(WS_GEN, svc, SPAWN_TASK, 'genone');
    const spawnedTask = store.readTask(HOME_GEN, SPAWN_TASK);
    const spawnedP = store.participantOf(spawnedTask, 'worker:genone');
    const spawnedAdmin = realpathSync(git(spawnedP.metadata.worktree, 'rev-parse', '--absolute-git-dir').stdout.trim());
    const spawnedMarker = JSON.parse(readFileSync(path.join(spawnedAdmin, WORKTREE_MARKER_FILE), 'utf8'));
    assert.equal(typeof spawnedP?.metadata?.worktreeGeneration, 'string');
    assert.ok(spawnedP.metadata.worktree.startsWith(path.join(CLONE_GEN, '.promptobus-worktrees') + path.sep));
    assert.equal(spawnedTask.adapter?.worktreeGenerations?.['worker:genone'], spawnedP.metadata.worktreeGeneration);
    assert.equal(
      spawnedMarker.generation,
      spawnedP.metadata.worktreeGeneration,
      JSON.stringify({
        p: spawnedP?.metadata?.worktreeGeneration,
        t: spawnedTask.adapter?.worktreeGenerations,
        m: spawnedMarker,
      }),
    );
  });

  test('resume preserves the new root, generation and work, and names the exact manual exclude rule', async () => {
    const NEW_ROOT_TASK = 'wtgen-newroot-t20261206-020000';
    store.createTask(HOME_GEN, { id: NEW_ROOT_TASK, title: 'resume new root', owner: 'owner-gen-suite' });
    const newRootWt = path.join(CLONE_GEN, PROMPTOBUS_WORKTREE_DIR_REL, 'promptobus-svc-newroot');
    const newRootBranch = 'worktree-promptobus-svc-newroot';
    const newRootMade = createWorktree(CLONE_GEN, newRootWt, newRootBranch, 'main');
    commitFile(newRootWt, 'kept-diff.txt', 'resumed work\n', 'resumed work');

    assert.ok(newRootMade.generation);
    record(
      HOME_GEN,
      NEW_ROOT_TASK,
      'newroot',
      svc,
      CLONE_GEN,
      newRootWt,
      newRootBranch,
      newRootMade.generation,
      'dead-newroot-ref',
    );
    const resumedNewPlan = await resume(NEW_ROOT_TASK, 'newroot');
    assert.equal(resumedNewPlan.worktreePath, newRootWt);
    assert.equal(
      resumedNewPlan.knownWorktreeGeneration,
      newRootMade.generation,
      JSON.stringify({ path: resumedNewPlan.worktreePath, expected: newRootWt }),
    );

    const excludeFilePath = path.join(CLONE_GEN, '.git', 'info', 'exclude');
    const excludeLock = `${excludeFilePath}.promptobus.lock`;
    mkdirSync(excludeLock, { recursive: true });

    const hintNewRootOut = await launch(WS_GEN, svc, NEW_ROOT_TASK, 'newroot', { sessions: {} });
    rmSync(excludeLock, { recursive: true, force: true });
    assert.ok(hintNewRootOut.includes('**/.promptobus-worktrees/ in .git/info/exclude'));
    assert.ok(!hintNewRootOut.includes('**/.claude/worktrees/ in .git/info/exclude'), hintNewRootOut);
    const resumedNewRecord = store.participantOf(store.readTask(HOME_GEN, NEW_ROOT_TASK), 'worker:newroot');
    assert.equal(resumedNewRecord?.metadata?.worktree, newRootWt);
    assert.equal(resumedNewRecord?.metadata?.worktreeGeneration, newRootMade.generation);
    assert.ok(existsSync(path.join(newRootWt, 'kept-diff.txt')));
  });

  test('resume of a legacy journal never invents a marker or generation', async () => {
    const LEGACY_RESUME_TASK = 'wtgen-legacy-res-t20261206-030000';
    store.createTask(HOME_GEN, { id: LEGACY_RESUME_TASK, title: 'legacy resume', owner: 'owner-gen-suite' });
    const legacyWt = path.join(CLONE_GEN, '.claude', 'worktrees', 'legacy-resume');
    const legacyBranch = 'worktree-promptobus-legacy-resume';
    prepare(CLONE_GEN, 'worktree', 'add', '-q', '-b', legacyBranch, legacyWt, 'main');
    const legacyAdmin = realpathSync(git(legacyWt, 'rev-parse', '--absolute-git-dir').stdout.trim());

    record(
      HOME_GEN,
      LEGACY_RESUME_TASK,
      'legres',
      svc,
      CLONE_GEN,
      legacyWt,
      legacyBranch,
      undefined,
      'dead-legres-ref',
    );
    const before = store.readTask(HOME_GEN, LEGACY_RESUME_TASK);
    await assert.rejects(resume(LEGACY_RESUME_TASK, 'legres'), /generation marker/);
    assert.deepEqual(store.readTask(HOME_GEN, LEGACY_RESUME_TASK), before);
    const legResTask = store.readTask(HOME_GEN, LEGACY_RESUME_TASK);
    const legResP = store.participantOf(legResTask, 'worker:legres');
    assert.equal(legResP?.metadata?.worktree, legacyWt);
    assert.equal(legResP?.metadata?.worktreeGeneration, undefined);
    assert.equal(legResTask.adapter?.worktreeGenerations, undefined);
    assert.ok(!existsSync(path.join(legacyAdmin, WORKTREE_MARKER_FILE)));
  });

  test('a name alone cannot select either worktree root', async () => {
    const task = 'name-only-t20261206-030001';
    store.createTask(HOME_GEN, { id: task, title: 'name only', owner: 'owner-gen-suite' });
    const name = 'same-name';
    store.upsertParticipant(
      HOME_GEN,
      task,
      store.participantRecord('worker:same', {
        sessionRef: 'dead-same',
        model: 'opus',
        harness: 'claude',
        repo: svc,
        repoAbs: CLONE_GEN,
        worktreeName: name,
        branch: 'name-only',
      }),
    );
    const before = store.readTask(HOME_GEN, task);
    const paths = [LEGACY_WORKTREE_DIR_REL, PROMPTOBUS_WORKTREE_DIR_REL].map((root) =>
      path.join(CLONE_GEN, root, name),
    );
    for (const dir of paths) {
      mkdirSync(dir, { recursive: true });
      await assert.rejects(resume(task, 'same'), /worktree name without an absolute path/);
      assert.deepEqual(store.readTask(HOME_GEN, task), before);
    }
    const result = await expectFail(() => sweep(WS_GEN, { task, address: 'worker:same' }, { registry: sweepRegistry }));
    assert.equal(result.failed, true, result.out);
    assert.match(result.out, /worktree name without an absolute path/);
    await assert.rejects(
      done(WS_GEN, { task, 'keep-sessions': true, snapshot: deadSnapshot }),
      /worktree name without an absolute path/,
    );
    assert.deepEqual(store.readTask(HOME_GEN, task), before);
    for (const dir of paths) assert.ok(existsSync(dir));
  });

  test('resume refuses a foreign checkout and a branch occupied elsewhere before adding a tree', async () => {
    const foreignResumeWt = path.join(OTHER_CLONE, '.claude', 'worktrees', 'foreign-res');
    prepare(OTHER_CLONE, 'worktree', 'add', '-q', '-b', 'worktree-foreign-res', foreignResumeWt, 'main');
    const AMBIG_TASK = 'wtgen-ambig-t20261206-040000';
    store.createTask(HOME_GEN, { id: AMBIG_TASK, title: 'ambiguous resume', owner: 'owner-gen-suite' });

    record(HOME_GEN, AMBIG_TASK, 'foreignwt', svc, CLONE_GEN, foreignResumeWt, 'worktree-foreign-res');
    await assert.rejects(resume(AMBIG_TASK, 'foreignwt'), /different git repository/);
    const missingWtPath = path.join(CLONE_GEN, '.promptobus-worktrees', 'missing-branch-elsewhere');
    const elsewhereWtPath = path.join(CLONE_GEN, '.claude', 'worktrees', 'elsewhere-holder');
    const conflictBranch = 'worktree-promptobus-svc-conflict';
    prepare(CLONE_GEN, 'worktree', 'add', '-q', '-b', conflictBranch, elsewhereWtPath, 'main');

    record(HOME_GEN, AMBIG_TASK, 'elsewhere', svc, CLONE_GEN, missingWtPath, conflictBranch);
    const worktrees = () => prepare(CLONE_GEN, 'worktree', 'list', '--porcelain');
    const before = worktrees();
    await assert.rejects(resume(AMBIG_TASK, 'elsewhere'), (error) => error.message.includes(conflictBranch));
    assert.ok(!existsSync(missingWtPath));
    assert.equal(worktrees(), before);
    const survivor = 'worktree-promptobus-survivor';
    const retry = (nativeUnlaunched) =>
      resolveWorktreeForResume({
        repoAbs: CLONE_GEN,
        address: 'worker:retry',
        participant: store.participantRecord('worker:retry', {
          harness: 'codex',
          repoAbs: CLONE_GEN,
          worktree: missingWtPath,
          branch: survivor,
          nativeLaunchId: 'reserved',
          nativeUnlaunched,
        }),
      });
    const unlaunched = retry('reserved');
    assert.equal(unlaunched.ok, true);
    assert.equal(retry('other').ok, false);
    prepare(CLONE_GEN, 'branch', survivor, 'main');
    assert.equal(retry('reserved').ok, false);
    record(HOME_GEN, AMBIG_TASK, 'survivor', svc, CLONE_GEN, missingWtPath, survivor);
    const journal = store.readTask(HOME_GEN, AMBIG_TASK);
    const branches = () => prepare(CLONE_GEN, 'show-ref', '--heads');
    const refs = branches();
    await assert.rejects(resume(AMBIG_TASK, 'survivor'), /missing worktree generation/);
    assert.equal(createWorktree(CLONE_GEN, missingWtPath, survivor, 'main', unlaunched.generation).created, false);
    assert.equal(branches(), refs);
    assert.equal(worktrees(), before);
    assert.ok(!existsSync(missingWtPath));
    assert.deepEqual(store.readTask(HOME_GEN, AMBIG_TASK), journal);
  });
  const deadSnapshot = (participants) => snapshotOfList(participants, []);
  const sweepStandDriver = {
    ...claudeDriver,
    inspect: () => ({ state: 'gone', busy: false, stall: null, id: null, note: null }),
    sweepParticipant: () => {},
  };
  const sweepRegistry = createRegistry({ drivers: { claude: sweepStandDriver } });

  for (const mode of ['sweep', 'done']) {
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

    for (const [slug, rel, reason] of [
      ['recreated', PROMPTOBUS_WORKTREE_DIR_REL, /left in place/],
      ['legacynogen', LEGACY_WORKTREE_DIR_REL, /legacy worktree record has no recorded generation/],
      ['badgen', PROMPTOBUS_WORKTREE_DIR_REL, /generation does not match/],
      ['foreign', LEGACY_WORKTREE_DIR_REL, /different git repository/],
      ['movedbr', PROMPTOBUS_WORKTREE_DIR_REL, /worktree branch changed/],
      ['dirty', PROMPTOBUS_WORKTREE_DIR_REL, /uncommitted changes/],
      ['alive', LEGACY_WORKTREE_DIR_REL, /still alive/],
      ['legacyroot', LEGACY_WORKTREE_DIR_REL, null],
      ['newroot', PROMPTOBUS_WORKTREE_DIR_REL, null],
    ]) {
      test(mode + ' ' + slug + ': ' + (reason?.source ?? 'remove proven tree and branch'), async () => {
        const taskId = `cont-${mode}-${slug}-t20261206-050000`;
        const addr = 'worker:' + slug;
        const name = mode + '-' + slug;
        const wt = path.join(CLONE_GEN, rel, name);
        const branch = 'worktree-promptobus-' + name;
        const repo = slug === 'foreign' ? OTHER_CLONE : CLONE_GEN;
        store.createTask(HOME_GEN, { id: taskId, title: name, owner: 'owner-gen-suite' });
        let generation;
        if (slug === 'legacynogen') {
          prepare(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
          const admin = prepare(wt, 'rev-parse', '--absolute-git-dir');
          writeFileSync(path.join(admin, WORKTREE_MARKER_FILE), JSON.stringify({ version: 1, generation: 'planted' }));
        } else {
          generation = createWorktree(repo, wt, branch, 'main').generation;
          assert.ok(generation);
        }
        store.upsertParticipant(
          HOME_GEN,
          taskId,
          store.participantRecord(addr, {
            harness: 'claude',
            mode: 'managed',
            sessionRef: 'sess-' + name,
            repoAbs: CLONE_GEN,
            worktree: wt,
            worktreeName: name,
            branch,
            ...(generation ? { worktreeGeneration: generation } : {}),
          }),
        );
        if (generation)
          store.recordWorktreeGeneration(
            HOME_GEN,
            taskId,
            addr,
            slug === 'badgen' ? 'different-task-generation' : generation,
          );
        const moved = 'worktree-moved-' + mode;
        if (slug === 'recreated') {
          prepare(repo, 'worktree', 'remove', wt);
          prepare(repo, 'worktree', 'add', '-q', wt, branch);
        }
        if (slug === 'movedbr') prepare(wt, 'checkout', '-qb', moved);
        if (slug === 'dirty') writeFileSync(path.join(wt, 'uncommitted.txt'), 'dirty\n');
        const { out } = await runCheck({ taskId, addr }, { expectAlive: slug === 'alive' });
        assert.match(out, reason ?? /removed/);
        assert.equal(existsSync(wt), !!reason, out);
        assert.equal(branchExists(repo, branch), !!reason, out);
        if (slug === 'movedbr') assert.ok(branchExists(repo, moved), out);
      });
    }
  }

  test('prune removes only expired journals and leaves all Git branches intact', async () => {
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

    const ambiguous = 'prune-ambiguous-t20261206-060002';
    store.createTask(PRUNE_HOME, { id: ambiguous, title: 'name alone', owner: 'owner-gen-suite' });
    store.upsertParticipant(
      PRUNE_HOME,
      ambiguous,
      store.participantRecord('worker:ambiguous', { worktreeName: 'ambiguous' }),
    );
    store.closeTask(PRUNE_HOME, ambiguous);
    store.patchTask(PRUNE_HOME, ambiguous, { adapter: { closed: oldIso } });
    const retained = store.readTask(PRUNE_HOME, ambiguous);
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
    assert.ok(existsSync(store.taskDir(PRUNE_HOME, heldPruneTask)));
    assert.ok(!existsSync(store.taskDir(PRUNE_HOME, expiredPruneTask)));
    assert.ok(existsSync(heldWt));
    assert.ok(branchExists(CLONE_GEN, heldBranch));
    assert.ok(existsSync(survivingGitWt));
    assert.ok(branchExists(CLONE_GEN, survivingGitBranch));
    assert.ok(pruneOut.includes(heldPruneTask), pruneOut);
    sweepJournals(PRUNE_HOME, PRUNE_DEFAULT_DAYS);
    assert.deepEqual(store.readTask(PRUNE_HOME, ambiguous), retained);
    assert.ok(existsSync(store.taskDir(PRUNE_HOME, heldPruneTask)));
    assert.ok(existsSync(heldWt));
    assert.ok(branchExists(CLONE_GEN, heldBranch));
  });

  const nestedSeed = seed('nested-seed', 'README.md', 'init\n', 'main');
  function workspace() {
    const COEXIST_SB = realpathSync(mkdtempSync(path.join(GEN_SB, 'coexist-')));
    const COEXIST_WS = path.join(COEXIST_SB, 'ws');
    const COEXIST_CLONE = path.join(COEXIST_WS, 'repos', 'team', 'dual');
    const COEXIST_SANDBOX_CLONE = path.join(COEXIST_WS, 'sandbox', 'exp');
    const COEXIST_SUBDIR = path.join(COEXIST_CLONE, 'nested');
    for (const dir of [COEXIST_CLONE, COEXIST_SANDBOX_CLONE]) {
      cpSync(nestedSeed, dir, { recursive: true, errorOnExist: true, force: false });
    }
    mkdirSync(COEXIST_SUBDIR, { recursive: true });
    writeHostConfig(COEXIST_WS, { tools: ['claude'] });
    writeFileSync(path.join(COEXIST_WS, 'AGENTS.md'), 'workspace root rules\n');
    prepare(COEXIST_WS, 'init', '-q', '-b', 'main');
    prepare(COEXIST_WS, 'add', 'AGENTS.md');
    prepare(COEXIST_WS, 'commit', '-qm', 'ws root init');
    const coexistExclude = path.join(COEXIST_CLONE, '.git', 'info', 'exclude');
    const coexistUserRules = '# user exclude comment\ncustom-ignore/\n.claude/worktrees/\n';
    writeFileSync(coexistExclude, coexistUserRules);

    const coexistTask = 'dualroot-coexist-t20261206-070000';
    const coexistHome = path.join(COEXIST_WS, '.promptobus');
    store.createTask(coexistHome, { id: coexistTask, title: 'dual root coexistence', owner: 'owner-gen-suite' });

    return {
      COEXIST_WS,
      COEXIST_CLONE,
      COEXIST_SUBDIR,
      COEXIST_SANDBOX_CLONE,
      coexistTask,
      coexistHome,
      coexistExclude,
    };
  }
  const dual = 'repos/team/dual';
  test('both roots coexist, resume their exact generation and only the proven one is swept', async () => {
    const { COEXIST_WS, COEXIST_CLONE, coexistTask, coexistHome, coexistExclude } = workspace();
    const oldCoexistWt = path.join(COEXIST_CLONE, LEGACY_WORKTREE_DIR_REL, 'promptobus-dual-old');
    const oldCoexistBranch = 'worktree-promptobus-dual-old';
    const oldCoexistMade = createWorktree(COEXIST_CLONE, oldCoexistWt, oldCoexistBranch, 'main');
    commitFile(oldCoexistWt, 'old-work.txt', 'old root diff\n', 'old root work');

    assert.ok(oldCoexistMade.generation);
    record(
      coexistHome,
      coexistTask,
      'oldone',
      dual,
      COEXIST_CLONE,
      oldCoexistWt,
      oldCoexistBranch,
      oldCoexistMade.generation,
    );
    await launch(COEXIST_WS, dual, coexistTask, 'newone');
    const newOneRecord = store.participantOf(store.readTask(coexistHome, coexistTask), 'worker:newone');
    const newCoexistWt = newOneRecord?.metadata?.worktree;
    const newCoexistBranch = newOneRecord?.metadata?.branch;
    assert.ok(newOneRecord.metadata.worktreeGeneration);
    assert.equal(typeof newCoexistWt, 'string');
    assert.ok(newCoexistWt.startsWith(path.join(COEXIST_CLONE, PROMPTOBUS_WORKTREE_DIR_REL) + path.sep));
    assert.ok(existsSync(newCoexistWt));
    assert.ok(existsSync(oldCoexistWt));
    assert.ok(existsSync(path.join(oldCoexistWt, 'old-work.txt')), JSON.stringify({ oldCoexistWt, newCoexistWt }));

    const ignored = prepare(
      COEXIST_CLONE,
      'check-ignore',
      '-v',
      '--',
      '.claude/worktrees/a/file',
      '.promptobus-worktrees/b/file',
      'custom-ignore/file',
    ).split('\n');
    assert.equal(ignored.length, 3);
    for (const [index, pattern] of ['.claude/worktrees/', '**/.promptobus-worktrees/', 'custom-ignore/'].entries()) {
      assert.ok(ignored[index].includes('.git/info/exclude'), ignored[index]);
      assert.ok(ignored[index].includes(pattern + '\t'), ignored[index]);
    }
    const file = readFileSync(coexistExclude, 'utf8');
    assert.ok(file.includes('# user exclude comment\ncustom-ignore/\n.claude/worktrees/\n'), file);
    assert.ok(
      file.includes('# promptobus-exclude:v1 promptobus service-worktrees-promptobus\n**/.promptobus-worktrees/\n'),
      file,
    );
    commitFile(newCoexistWt, 'new-work.txt', 'new root diff\n', 'new root work');

    for (const worker of ['oldone', 'newone']) await launch(COEXIST_WS, dual, coexistTask, worker, { sessions: {} });
    const afterRelaunchTask = store.readTask(coexistHome, coexistTask);
    const oldAfter = store.participantOf(afterRelaunchTask, 'worker:oldone');
    const newAfter = store.participantOf(afterRelaunchTask, 'worker:newone');
    assert.equal(oldAfter?.metadata?.worktree, oldCoexistWt);
    assert.equal(oldAfter?.metadata?.worktreeGeneration, oldCoexistMade.generation);
    assert.ok(existsSync(path.join(oldCoexistWt, 'old-work.txt')));
    assert.equal(newAfter?.metadata?.worktree, newCoexistWt);
    assert.equal(newAfter?.metadata?.worktreeGeneration, newOneRecord?.metadata?.worktreeGeneration);
    assert.ok(existsSync(path.join(newCoexistWt, 'new-work.txt')));

    prepare(COEXIST_CLONE, 'merge', '--ff-only', oldCoexistBranch);
    prepare(COEXIST_CLONE, 'merge', '-q', '--no-edit', newCoexistBranch);
    prepare(COEXIST_CLONE, 'worktree', 'remove', oldCoexistWt);
    prepare(COEXIST_CLONE, 'worktree', 'add', '-q', oldCoexistWt, oldCoexistBranch);
    const sweepOldReplaced = await capture(() =>
      sweep(COEXIST_WS, { task: coexistTask, address: 'worker:oldone' }, { registry: sweepRegistry }),
    );
    const sweepNewProven = await capture(() =>
      sweep(COEXIST_WS, { task: coexistTask, address: 'worker:newone' }, { registry: sweepRegistry }),
    );
    assert.ok(existsSync(oldCoexistWt));
    assert.ok(branchExists(COEXIST_CLONE, oldCoexistBranch));
    assert.match(sweepOldReplaced, /left in place/);
    assert.ok(!existsSync(newCoexistWt));
    assert.ok(!branchExists(COEXIST_CLONE, newCoexistBranch));
    assert.match(sweepNewProven, /removed/, JSON.stringify({ sweepOldReplaced, sweepNewProven }));
  });
  test('ambient Git pointers and symlinks cannot expand host clone zones', async () => {
    const { COEXIST_WS, COEXIST_CLONE, COEXIST_SUBDIR, COEXIST_SANDBOX_CLONE, coexistTask, coexistHome } = workspace();
    const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);
    const { planApprover } = await import(pathToFileURL(path.join(here, '..', 'lib', 'approver.js')).href);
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
      assert.ok(verifyWorktreeCloneRoot(zoneHost, COEXIST_CLONE, { requireGit: true }).ok);
      assert.equal(
        worktreeExcludeRoot(COEXIST_CLONE, path.join(linkToClone, '.claude', 'worktrees', 'absent-wt')),
        LEGACY_WORKTREE_DIR_REL,
      );
      assert.equal(
        worktreeExcludeRoot(COEXIST_CLONE, path.join(linkToClone, '.promptobus-worktrees', 'absent-wt')),
        PROMPTOBUS_WORKTREE_DIR_REL,
      );
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
    assert.ok(!verifyWorktreeCloneRoot(zoneHost, COEXIST_WS, { requireGit: true }).ok);
    assert.ok(!verifyWorktreeCloneRoot(zoneHost, COEXIST_SANDBOX_CLONE, { requireGit: true }).ok);
    assert.ok(!verifyWorktreeCloneRoot(zoneHost, COEXIST_SUBDIR, { requireGit: true }).ok);
    assert.ok(verifyWorktreeCloneRoot(zoneHost, COEXIST_CLONE, { requireGit: true }).ok);

    for (const [repo, worker, reason] of [
      ['ws-root', 'rootbad', COEXIST_WS],
      ['sandbox-exp', 'sandboxbad', 'outside allowed clone zones'],
      ['nested-sub', 'nestedbad', 'no allowed clone root here'],
    ]) {
      await assert.rejects(launch(zoneHost, repo, coexistTask, worker), (error) => error.message.includes(reason));
    }
    assert.throws(
      () => planApprover(zoneHost, { target: COEXIST_WS, task: coexistTask, dryRun: true, harness: 'claude' }),
      (error) => typeof error.message === 'string',
    );
    assert.ok(!existsSync(path.join(COEXIST_WS, PROMPTOBUS_WORKTREE_DIR_REL)));
    assert.ok(!existsSync(path.join(COEXIST_SANDBOX_CLONE, PROMPTOBUS_WORKTREE_DIR_REL)));
    assert.equal(existsSync(wsExcludeFile) ? readFileSync(wsExcludeFile, 'utf8') : null, wsExcludeBefore);
    await launch(zoneHost, 'team/dual', coexistTask, 'zoneok');
    const zoneOkP = store.participantOf(store.readTask(coexistHome, coexistTask), 'worker:zoneok');
    assert.equal(typeof zoneOkP?.metadata?.worktree, 'string');
    assert.ok(zoneOkP.metadata.worktree.startsWith(path.join(COEXIST_CLONE, PROMPTOBUS_WORKTREE_DIR_REL) + path.sep));
    assert.ok(!existsSync(path.join(COEXIST_WS, PROMPTOBUS_WORKTREE_DIR_REL)), JSON.stringify(zoneOkP?.metadata));
  });
});
