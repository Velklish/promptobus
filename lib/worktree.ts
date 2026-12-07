import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import type { ParticipantV1, PromptobusHost, TaskV1 } from '../dist/index.js';

interface WorktreeInspection {
  branch?: string | null;
  dirty?: boolean | null;
  unmerged: number | null;
  base?: string | null;
  adds?: boolean | null;
  squashed?: boolean | null;
  namedBy?: string | false | null;
}
import { PROC_INSTALL_TIMEOUT_MS, gitIn, runLogged, shellQuote, toPosix } from './util.js';
import { ensureServiceWorktrees, registeredCheckout } from './git-exclude.js';
import { canonicalPath } from './store.js';

// git is the source of truth about a worker's worktree: a worker told to make their own
// branch moves the tree onto it, and the journal keeps the service one.

// Prefix of the branch spawn creates: here it is used to decide whether the branch is
// ours or someone else's.
export const WORKTREE_BRANCH_PREFIX = 'worktree-';
export const WORKTREE_MARKER_FILE = 'promptobus-owner.json';
export const LEGACY_WORKTREE_DIR_REL = path.join('.claude', 'worktrees');
export const PROMPTOBUS_WORKTREE_DIR_REL = '.promptobus-worktrees';

// Neutral worktree root for new entries; legacy .claude/worktrees trees stay readable by recorded path.
export const WORKTREE_DIR_REL = PROMPTOBUS_WORKTREE_DIR_REL;

// Full template of the service branch name, as prose cites it (`<!-- contract:worktree-branch -->`).
// Built FROM the prefix: otherwise a rename would leave the template and the citations behind.
export const WORKTREE_BRANCH_TEMPLATE: string = `${WORKTREE_BRANCH_PREFIX}promptobus-<task-slug>-<worker-slug>-t<date>-<time>`;

const git = (dir: string, ...args: string[]) => gitIn(dir, args);
const out = (r: SpawnSyncReturns<string>) => (r.status === 0 ? (r.stdout ?? '').trim() : null);

// Why git failed — one line and never empty: a process killed by timeout or hitting the
// output ceiling leaves neither stderr nor a status, the reason sits in `error`.
const gitWhy = (r: SpawnSyncReturns<string>) =>
  (r.stderr ?? '').trim().split('\n').filter(Boolean).pop() || r.error?.message || 'git did not explain';

// Default-branch refs in preference order: local, then origin. Existing ones only, and the
// order is one for all consumers — there must not be a second copy of this ladder.
export function defaultRefs(repoAbs: string, def: string | null | undefined) {
  return [def, def && `origin/${def}`]
    .filter((r): r is string => Boolean(r))
    .filter((r) => out(git(repoAbs, 'rev-parse', '--verify', '--quiet', r)) !== null);
}

// Branch the worktree is on now. null — no directory, git is silent, or HEAD is detached.
export function worktreeBranch(worktreePath: string | null | undefined) {
  if (!worktreePath || !existsSync(worktreePath)) return null;
  const branch = out(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'));
  return branch && branch !== 'HEAD' ? branch : null;
}

// Header of journal-vs-git divergence, cited verbatim by prose, so it lives as a constant:
// the contract-quote gate checks the citation against it.
export const BRANCH_CHANGED_MARK: string = 'WORKER CHANGED BRANCH';

// Line about a participant's branch: journal versus git. They diverged — loud: the
// result must be taken from the branch git named.
export function branchLine(journalBranch: string | null | undefined, actualBranch: string | null | undefined) {
  if (!actualBranch) return journalBranch ? `branch ${journalBranch} (git did not answer — worktree removed?)` : null;
  if (!journalBranch || journalBranch === actualBranch) return `branch ${actualBranch}`;
  return `branch ${actualBranch} — ${BRANCH_CHANGED_MARK} (in the journal ${journalBranch}): take the result from ${actualBranch}`;
}

// What is known before cleanup. `unmerged` is a fact about ANCESTRY and decides nothing on
// its own — after a squash merge it counts a branch whose work is entirely in.
export function inspectWorktree(
  repoAbs: string,
  worktreePath: string | null | undefined,
  def: string | null | undefined,
) {
  // No directory — answer with the same "I don't know" as on git silence: `dirty: null`
  // sends the decision to `keep`.
  if (!worktreePath || !existsSync(worktreePath))
    return { branch: null, dirty: null, unmerged: null, base: null, adds: null };
  const branch = worktreeBranch(worktreePath);
  const dirty = out(git(worktreePath, 'status', '--porcelain'));
  // Compare against BOTH default branches: work merged into origin with a stale local
  // master would otherwise hold the directory as unclaimed.
  const refs = defaultRefs(repoAbs, def);
  const counts = branch
    ? refs.map((r) => ({ ref: r, n: out(git(repoAbs, 'rev-list', '--count', `${r}..${branch}`)) }))
    : [];
  const known = counts.filter((c) => c.n !== null).map((c) => ({ ref: c.ref, n: Number(c.n) }));
  const best = known.length ? known.reduce((a, b) => (b.n < a.n ? b : a)) : null;
  const needAdds = !!best && best.n > 0 && dirty !== null && dirty.length === 0 && !!branch;
  const adds = needAdds ? branchAdds(repoAbs, best!.ref, branch!) : null;
  // Asked only where the merge could not answer. Two measurements, not two opinions:
  // this one is about patch identity and does not care what the base did afterwards.
  const squashed = needAdds && adds === null ? squashedInto(repoAbs, best!.ref, branch!) : null;
  return {
    branch,
    dirty: dirty === null ? null : dirty.length > 0,
    unmerged: best ? best.n : null,
    base: best ? best.ref : null,
    // Counted only where the answer is needed: `merge-tree --write-tree` is a full three-way
    // merge. Not counted is `null`, not `false` — `false` would claim a comparison.
    adds,
    squashed,
    // Asked last, wherever neither measurement proved the work in — `adds === true` included.
    namedBy: needAdds && adds !== false && squashed !== true ? namedBySquash(repoAbs, best!.ref, branch!) : null,
  };
}

// Whether the branch adds anything when merged. Ancestry is not enough — a squash merge
// leaves no history. Conflict, old git or refusal is `null`, and the decision is "keep".
function branchAdds(repoAbs: string, base: string, branch: string) {
  const r = git(repoAbs, 'merge-tree', '--write-tree', base, branch);
  if (r.status !== 0) return null;
  const merged = (r.stdout ?? '').trim().split('\n')[0];
  const baseTree = out(git(repoAbs, 'rev-parse', `${base}^{tree}`));
  if (!merged || !baseTree) return null;
  return merged !== baseTree;
}

/** Was the branch's work taken into the base as ONE commit?
 * [reference/03-cli.md#squashedinto--was-the-branchs-work-taken-into-the-base-as-one-commit](../docs/reference/03-cli.md#squashedinto--was-the-branchs-work-taken-into-the-base-as-one-commit) */
function squashedInto(repoAbs: string, base: string, branch: string) {
  const fork = out(git(repoAbs, 'merge-base', base, branch));
  if (!fork) return null;
  // Restricted to the branch's own paths: unrestricted, `log -p` prints every commit the
  // base gained since the fork — megabytes past the ceiling, and every sweep says "unsure".
  const listed = out(git(repoAbs, 'diff', '--name-only', fork, branch));
  if (listed === null) return null;
  const paths = listed.split('\n').filter(Boolean);
  // Nothing changed, or more paths than fit an argv: both answer "cannot say" and keep the
  // directory. An empty branch is `branchAdds`' business.
  if (!paths.length || paths.length > PATCH_PATHS_MAX) return null;
  const mine = patchIds(repoAbs, gitIn(repoAbs, ['diff', '--full-index', fork, branch, '--', ...paths]));
  // No id at all means an empty diff, not a failed read: `branchAdds` would have said
  // `false` for that, and answering `true` here would be an id compared with nothing.
  if (mine === null || mine.length !== 1) return null;
  const theirs = patchIds(
    repoAbs,
    gitIn(repoAbs, ['log', '--format=%H', '-p', '--full-index', `${fork}..${base}`, '--', ...paths]),
  );
  if (theirs === null) return null;
  return theirs.includes(mine[0]);
}

/** Ceiling on the pathspec of that scan — an argv guard, not a judgement about the branch. */
const PATCH_PATHS_MAX = 2000;

/** Did a base commit since the fork name the branch head in its `Squash-of` trailer?
 * [reference/03-cli.md#namedbysquash--did-an-acceptance-commit-name-the-branch-head](../docs/reference/03-cli.md#namedbysquash--did-an-acceptance-commit-name-the-branch-head) */
function namedBySquash(repoAbs: string, base: string, branch: string): string | false | null {
  const fork = out(git(repoAbs, 'merge-base', base, branch));
  const head = out(git(repoAbs, 'rev-parse', '--verify', '--quiet', `${branch}^{commit}`));
  if (!fork || !head) return null;
  const log = out(
    git(repoAbs, 'log', '--format=%h%x1f%(trailers:key=Squash-of,valueonly,separator=%x1f)%x1e', `${fork}..${base}`),
  );
  if (log === null) return null;
  for (const entry of log.split('\x1e')) {
    const [commit, ...named] = entry.trim().split('\x1f');
    if (named.some((sha) => sha.trim() === head)) return commit;
  }
  return false;
}

// Patch ids of a diff or a `log -p` stretch. `null` — a side of the pipe refused, and the
// caller may not turn that into a verdict. `--stable` is required: order changes the id.
function patchIds(repoAbs: string, produced: SpawnSyncReturns<string>) {
  if (produced.status !== 0) return null;
  const r = gitIn(repoAbs, ['patch-id', '--stable'], produced.stdout ?? '');
  if (r.status !== 0) return null;
  return (r.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);
}

// Fate of the directory — a pure function of what was found. Remove only the proven
// empty; keep everything else: a directory is cheap to delete and impossible to return.
export function worktreeDisposition(info: WorktreeInspection | null | undefined) {
  if (info?.dirty == null) return { action: 'keep', reason: 'git did not answer about the tree state' };
  if (info.dirty) return { action: 'keep', reason: 'uncommitted changes in the tree' };
  if (!info.branch) return { action: 'keep', reason: 'git did not name the branch (detached HEAD?)' };
  if (info.unmerged === null)
    return { action: 'keep', reason: 'nothing to compare against: the repository default branch is not visible' };
  if (info.unmerged > 0) {
    // A squash merge leaves NONE of the branch's commits in the base, so the count above
    // says nothing. The measurements answer in order, and the message names which one.
    if (info.adds === false) {
      return {
        action: 'remove',
        reason:
          `branch ${info.branch} is merged as a squash — its ${info.unmerged} commit(s) are not in ` +
          `${info.base}, and merging them into ${info.base} would add nothing`,
      };
    }
    if (info.squashed === true) {
      return {
        action: 'remove',
        reason:
          `branch ${info.branch} is merged as a squash — ${info.base} holds a commit with this ` +
          `branch's own patch (patch-id), though its ${info.unmerged} commit(s) are not in ${info.base}`,
      };
    }
    if (info.namedBy) {
      return {
        action: 'remove',
        reason: `branch ${info.branch} is merged as a squash — named by the acceptance commit ${info.namedBy} (Squash-of)`,
      };
    }
    // Not merged, or not measurable. Both keep the directory, and they are different
    // sentences: one is about the branch, the other about the comparison.
    const measured =
      info.adds === true
        ? `merging them into ${info.base} would add changes it does not have`
        : `neither the merge nor the patch-id comparison with ${info.base} could confirm the work was taken`;
    return {
      action: 'keep',
      reason:
        `branch ${info.branch} is not merged: ${info.unmerged} commit(s) are not in ${info.base}, ` +
        `and ${measured} — take them (merge/MR) or delete yourself`,
    };
  }
  return { action: 'remove', reason: `branch ${info.branch} is entirely in ${info.base}` };
}

// Worktree lock: `git worktree list --porcelain` prints `locked`, with `--reason` the text.
// Paths compare by realpath — on macOS a temp directory arrives as `/var/…` and `/private/var/…`.
function realOrSelf(p: string) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function worktreeLock(repoAbs: string, worktreePath: string) {
  const list = out(git(repoAbs, 'worktree', 'list', '--porcelain'));
  if (list === null) return null;
  const target = realOrSelf(worktreePath);
  let here = false;
  let found = false;
  for (const line of list.split('\n')) {
    if (line.startsWith('worktree ')) {
      here = realOrSelf(line.slice('worktree '.length).trim()) === target;
      found = found || here;
      continue;
    }
    if (!here) continue;
    if (line.trim() === 'locked') return { locked: true, reason: '' };
    if (line.startsWith('locked ')) return { locked: true, reason: line.slice('locked '.length).trim() };
  }
  // The directory is in the list, there is no `locked` line — not locked. The directory
  // is not in the list at all — that is "I don't know", not "not locked".
  return found ? { locked: false, reason: '' } : null;
}

// Removing the directory and the branch; reached only after the content measurements prove
// it removable. A force delete is required because ancestry cannot confirm a squash merge.
export function removeWorktree(repoAbs: string, worktreePath: string, branch: string | null | undefined) {
  let rm = git(repoAbs, 'worktree', 'remove', worktreePath);
  // A lock with a reason was set by a person and is not lifted; one without a reason is a
  // leftover of the former mechanism — unlock and retry. `-f` also lifts the dirt guard.
  if (rm.status !== 0) {
    const lock = worktreeLock(repoAbs, worktreePath);
    if (lock?.locked && lock.reason) {
      return {
        removed: false,
        error:
          `directory locked by a person (${lock.reason}) — cleanup will not lift someone else's lock.` +
          ` The lock is no longer needed: git -C ${shellQuote(repoAbs)} worktree unlock ${shellQuote(worktreePath)}`,
        branchKept: null,
      };
    }
    if (lock?.locked && git(repoAbs, 'worktree', 'unlock', worktreePath).status === 0) {
      rm = git(repoAbs, 'worktree', 'remove', worktreePath);
      // Still could not remove — put the lock back: we did not set it, and an unlocked
      // directory would mean cleanup silently lost someone else's protection.
      if (rm.status !== 0) git(repoAbs, 'worktree', 'lock', worktreePath);
    }
  }
  if (rm.status !== 0) return { removed: false, error: gitWhy(rm), branchKept: null };
  // Only the branch spawn created: a branch a worker moved to is not ours, and the same
  // path would put the default branch under deletion. The prefix is the ownership check.
  const ours = typeof branch === 'string' && branch.startsWith(WORKTREE_BRANCH_PREFIX);
  const br = ours ? git(repoAbs, 'branch', '-D', branch!) : null;
  const deleted = br ? br.status === 0 : false;
  // A force-delete refusal is still named by the caller; cleanup must not pretend the
  // branch went away when Git did not remove it.
  return {
    removed: true,
    branchDeleted: deleted,
    branchKept: ours ? null : (branch ?? null),
    branchStuck: ours && !deleted ? branch : null,
  };
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  prunable: boolean;
}

type WorktreeMarker =
  | { status: 'absent'; generation: null; reason: string }
  | { status: 'present'; generation: string; reason: null }
  | { status: 'invalid'; generation: null; reason: string };

type WorktreeRegistration =
  | {
      ok: true;
      physicalTree: string;
      physicalRepo: string;
      adminDir: string;
      commonDir: string;
      branch: string | null;
      marker: WorktreeMarker;
    }
  | { ok: false; missing: boolean; reason: string };

function gitWorktreeEntries(repoAbs: string): WorktreeEntry[] | null {
  const list = out(git(repoAbs, 'worktree', 'list', '--porcelain'));
  if (list === null) return null;
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const rawLine of list.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null, prunable: false };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function readWorktreeMarker(adminDir: string): WorktreeMarker {
  const file = path.join(adminDir, WORKTREE_MARKER_FILE);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { status: 'absent', generation: null, reason: 'worktree owner marker is absent' };
  if (!stat.isFile())
    return { status: 'invalid', generation: null, reason: 'worktree owner marker is not a regular file' };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed.version !== undefined && parsed.version !== 1) ||
      typeof parsed.generation !== 'string' ||
      !parsed.generation
    ) {
      return { status: 'invalid', generation: null, reason: 'worktree owner marker has invalid format' };
    }
    return { status: 'present', generation: parsed.generation, reason: null };
  } catch {
    return { status: 'invalid', generation: null, reason: 'worktree owner marker could not be parsed' };
  }
}

function writeWorktreeMarker(adminDir: string, generation: string) {
  const file = path.join(adminDir, WORKTREE_MARKER_FILE);
  const temp = path.join(adminDir, `${WORKTREE_MARKER_FILE}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, generation })}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      /* temp already renamed or never created */
    }
  }
}

function inspectWorktreeRegistration(repoAbs: string, worktreePath: string): WorktreeRegistration {
  if (!path.isAbsolute(repoAbs) || !path.isAbsolute(worktreePath)) {
    return { ok: false, missing: false, reason: 'repository and worktree paths must be absolute' };
  }
  const treeStat = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (!treeStat) return { ok: false, missing: true, reason: 'worktree directory does not exist' };
  if (!treeStat.isDirectory()) {
    return { ok: false, missing: false, reason: 'worktree path is not a physical directory' };
  }
  const repoStat = lstatSync(repoAbs, { throwIfNoEntry: false });
  if (!repoStat?.isDirectory()) {
    return { ok: false, missing: false, reason: 'repository path is not a physical directory' };
  }
  let physicalTree: string;
  let physicalRepo: string;
  try {
    physicalTree = realpathSync(worktreePath);
    physicalRepo = realpathSync(repoAbs);
  } catch {
    return { ok: false, missing: false, reason: 'could not resolve worktree or repository path' };
  }
  const dotGit = path.join(physicalTree, '.git');
  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
    return { ok: false, missing: false, reason: 'worktree has no linked .git file' };
  }
  const repoCommonRaw = out(git(physicalRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const wtTopRaw = out(git(physicalTree, 'rev-parse', '--path-format=absolute', '--show-toplevel'));
  const wtAdminRaw = out(git(physicalTree, 'rev-parse', '--absolute-git-dir'));
  const wtCommonRaw = out(git(physicalTree, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!repoCommonRaw || !wtTopRaw || !wtAdminRaw || !wtCommonRaw) {
    return { ok: false, missing: false, reason: 'git could not confirm worktree registration' };
  }
  const repoCommon = realOrSelf(repoCommonRaw);
  const wtTop = realOrSelf(wtTopRaw);
  const adminDir = realOrSelf(wtAdminRaw);
  const wtCommon = realOrSelf(wtCommonRaw);
  if (wtTop !== physicalTree) {
    return { ok: false, missing: false, reason: 'worktree path is not a registered git checkout root' };
  }
  if (wtCommon !== repoCommon) {
    return { ok: false, missing: false, reason: 'worktree belongs to a different git repository' };
  }
  if (!registeredCheckout(adminDir, repoCommon, dotGit)) {
    return { ok: false, missing: false, reason: 'git registration does not point back to this worktree' };
  }
  const entries = gitWorktreeEntries(physicalRepo);
  const matches = (entries ?? []).filter((e) => !e.prunable && realOrSelf(e.path) === physicalTree);
  if (matches.length !== 1) {
    return { ok: false, missing: false, reason: 'git worktree list does not unambiguously confirm this worktree' };
  }
  return {
    ok: true,
    physicalTree,
    physicalRepo,
    adminDir,
    commonDir: repoCommon,
    branch: worktreeBranch(physicalTree),
    marker: readWorktreeMarker(adminDir),
  };
}

export function verifyWorktreeCloneRoot(
  host: Pick<PromptobusHost, 'workspaceRoot' | 'inWorkspace' | 'cloneOf' | 'isClone' | 'reviewLayoutError'>,
  repoAbs: string,
  { requireGit = false, checkCloneOf = true }: { requireGit?: boolean; checkCloneOf?: boolean } = {},
): { ok: true; cloneRoot: string } | { ok: false; code: 'no-clone' | 'outside' | 'not-cloned'; reason: string } {
  const root = realOrSelf(host.workspaceRoot());
  const target = realOrSelf(repoAbs);
  if (target === root) {
    return {
      ok: false,
      code: 'no-clone',
      reason:
        host.reviewLayoutError('no-clone', { repoDir: target }) ??
        `${target}: workspace root cannot be used for worktree placement`,
    };
  }
  if (!host.inWorkspace(target)) {
    return {
      ok: false,
      code: 'outside',
      reason:
        host.reviewLayoutError('outside', { repoDir: target }) ?? `${target}: outside allowed workspace clone zones`,
    };
  }
  if (!host.isClone(target)) {
    return {
      ok: false,
      code: 'not-cloned',
      reason: host.reviewLayoutError('no-clone', { repoDir: target }) ?? `${target}: not a cloned git repository`,
    };
  }
  if (!checkCloneOf) return { ok: true, cloneRoot: target };
  const clone = host.cloneOf(target);
  if (!clone) {
    return {
      ok: false,
      code: 'no-clone',
      reason:
        host.reviewLayoutError('no-clone', { repoDir: target }) ??
        `${target}: not an allowed clone root for worktree placement`,
    };
  }
  const cloneRoot = realOrSelf(clone.abs);
  if (cloneRoot === root || cloneRoot !== target) {
    return {
      ok: false,
      code: 'no-clone',
      reason:
        host.reviewLayoutError('no-clone', { repoDir: target }) ??
        `${target}: worktree target must be a clone root, not ${cloneRoot === root ? 'the workspace root' : cloneRoot}`,
    };
  }
  if (requireGit) {
    const top = out(git(target, 'rev-parse', '--path-format=absolute', '--show-toplevel'));
    if (!top || realOrSelf(top) !== target) {
      return {
        ok: false,
        code: 'no-clone',
        reason: `${target}: git did not confirm a clone root for worktree placement`,
      };
    }
  }
  return { ok: true, cloneRoot };
}

export function verifyWorktreeGeneration(repoAbs: string, worktreePath: string, expectedGeneration: string) {
  const reg = inspectWorktreeRegistration(repoAbs, worktreePath);
  if (!reg.ok) return { ok: false as const, reason: reg.reason };
  if (reg.marker.status !== 'present' || reg.marker.generation !== expectedGeneration) {
    return { ok: false as const, reason: reg.marker.reason ?? 'worktree generation marker mismatch' };
  }
  return { ok: true as const, adminDir: reg.adminDir, branch: reg.branch };
}

function branchConflict(repoAbs: string, worktreePath: string, branch: string) {
  const entries = gitWorktreeEntries(repoAbs);
  if (!entries) return 'git could not list registered worktrees';
  const target = realOrSelf(worktreePath);
  const pathTaken = entries.filter((e) => !e.prunable && realOrSelf(e.path) === target);
  if (pathTaken.length > 0) return `git worktree registration already occupies ${worktreePath}`;
  const branchTaken = entries.find((e) => !e.prunable && e.branch === branch && realOrSelf(e.path) !== target);
  if (branchTaken) return `branch ${branch} is already checked out at ${branchTaken.path}`;
  return null;
}

export function resolveWorktreeForResume({
  repoAbs,
  participant,
  address,
  defaultWtName,
  defaultWorktreePath,
  defaultBranch,
  taskGenerations,
}: {
  repoAbs: string;
  participant: ParticipantV1 | null | undefined;
  address: string;
  defaultWtName: () => string;
  defaultWorktreePath: (wtName: string) => string;
  defaultBranch: (wtName: string) => string;
  taskGenerations?: Record<string, unknown> | null;
}) {
  const was = (participant?.metadata ?? {}) as Record<string, unknown>;
  const hasRecordedTree = typeof was.worktree === 'string' && was.worktree.length > 0;
  const hasRecordedName = typeof was.worktreeName === 'string' && was.worktreeName.length > 0;
  if (participant && was.worktree !== undefined && !hasRecordedTree) {
    return { ok: false as const, kind: 'invalid' as const, reason: `recorded worktree for ${address} is invalid` };
  }
  if (participant && (hasRecordedTree || hasRecordedName)) {
    let worktreePath: string;
    if (hasRecordedTree) {
      if (!path.isAbsolute(was.worktree as string)) {
        return {
          ok: false as const,
          kind: 'invalid' as const,
          reason: `recorded worktree path for ${address} is not absolute: ${was.worktree}`,
        };
      }
      worktreePath = was.worktree as string;
    } else {
      const name = was.worktreeName as string;
      const candidates = [
        path.join(repoAbs, PROMPTOBUS_WORKTREE_DIR_REL, name),
        path.join(repoAbs, LEGACY_WORKTREE_DIR_REL, name),
      ];
      const present = candidates.filter((c) => lstatSync(c, { throwIfNoEntry: false }) !== undefined);
      if (present.length > 1) {
        return {
          ok: false as const,
          kind: 'ambiguous' as const,
          reason: `ambiguous worktree directories exist for ${address}: ${present.join(', ')}`,
        };
      }
      worktreePath = present[0] ?? defaultWorktreePath(name);
    }
    if (typeof was.repoAbs === 'string' && was.repoAbs && realOrSelf(was.repoAbs) !== realOrSelf(repoAbs)) {
      return {
        ok: false as const,
        kind: 'mismatch' as const,
        reason: `recorded repository ${was.repoAbs} for ${address} does not match ${repoAbs}`,
      };
    }
    const wtName = hasRecordedName ? (was.worktreeName as string) : path.basename(worktreePath);
    const branch = typeof was.branch === 'string' && was.branch ? was.branch : defaultBranch(wtName);
    const recordedGen =
      typeof was.worktreeGeneration === 'string' && was.worktreeGeneration ? was.worktreeGeneration : null;
    if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
      const reg = inspectWorktreeRegistration(repoAbs, worktreePath);
      if (!reg.ok) {
        return {
          ok: false as const,
          kind: 'unverified' as const,
          reason: `recorded worktree ${worktreePath} for ${address} failed Git verification: ${reg.reason}`,
        };
      }
      if (recordedGen) {
        if (taskGenerations && Object.hasOwn(taskGenerations, address) && taskGenerations[address] !== recordedGen) {
          return {
            ok: false as const,
            kind: 'mismatch' as const,
            reason: `task generation for ${address} disagrees with participant record`,
          };
        }
        if (reg.marker.status !== 'present' || reg.marker.generation !== recordedGen) {
          return {
            ok: false as const,
            kind: 'mismatch' as const,
            reason: `worktree ${worktreePath} generation marker does not match ${address}: ${reg.marker.reason ?? 'generation changed'}`,
          };
        }
      } else if (reg.marker.status !== 'absent') {
        return {
          ok: false as const,
          kind: 'mismatch' as const,
          reason: `legacy worktree ${worktreePath} holds an unrecorded owner marker`,
        };
      }
      const entries = gitWorktreeEntries(repoAbs);
      const conflict = (entries ?? []).find(
        (e) => !e.prunable && e.branch === branch && realOrSelf(e.path) !== reg.physicalTree,
      );
      if (conflict) {
        return {
          ok: false as const,
          kind: 'ambiguous' as const,
          reason: `branch ${branch} is also checked out at ${conflict.path}`,
        };
      }
      return {
        ok: true as const,
        worktreePath,
        wtName,
        branch,
        generation: recordedGen,
        wasWorktree: hasRecordedTree,
        exists: true,
      };
    }
    const conflict = branchConflict(repoAbs, worktreePath, branch);
    if (conflict) {
      return {
        ok: false as const,
        kind: 'ambiguous' as const,
        reason: `cannot resume ${address} at ${worktreePath}: ${conflict}`,
      };
    }
    return {
      ok: true as const,
      worktreePath,
      wtName,
      branch,
      generation: null,
      wasWorktree: hasRecordedTree,
      exists: false,
    };
  }
  const wtName = defaultWtName();
  const worktreePath = defaultWorktreePath(wtName);
  const branch = defaultBranch(wtName);
  if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
    return {
      ok: false as const,
      kind: 'taken' as const,
      worktreePath,
      wtName,
      branch,
      reason: `${worktreePath} exists`,
    };
  }
  return { ok: true as const, worktreePath, wtName, branch, generation: null, wasWorktree: false, exists: false };
}

export function verifyWorktreeContinuity(
  meta: Pick<TaskV1, 'adapter'>,
  p: ParticipantV1,
  repoAbs: string,
  worktreePath: string,
) {
  const m = p.metadata ?? {};
  const address = typeof m.address === 'string' ? m.address : '';
  if (!address) return { ok: false as const, reason: 'participant record has no address — preserving tree and branch' };
  if (typeof m.repoAbs !== 'string' || !path.isAbsolute(m.repoAbs) || realOrSelf(m.repoAbs) !== realOrSelf(repoAbs)) {
    return { ok: false as const, reason: 'participant repoAbs does not match repository — preserving tree and branch' };
  }
  if (
    typeof m.worktree !== 'string' ||
    !path.isAbsolute(m.worktree) ||
    realOrSelf(m.worktree) !== realOrSelf(worktreePath)
  ) {
    return { ok: false as const, reason: 'participant worktree path does not match — preserving tree and branch' };
  }
  const recordedBranch = typeof m.branch === 'string' && m.branch ? m.branch : null;
  if (!recordedBranch) {
    return { ok: false as const, reason: 'legacy worktree record has no recorded branch — preserving tree and branch' };
  }
  const participantGen = typeof m.worktreeGeneration === 'string' && m.worktreeGeneration ? m.worktreeGeneration : null;
  if (!participantGen) {
    return {
      ok: false as const,
      reason: 'legacy worktree record has no recorded generation — preserving tree and branch',
    };
  }
  const taskGens = meta.adapter?.worktreeGenerations;
  const taskGen =
    taskGens && typeof taskGens === 'object' && !Array.isArray(taskGens)
      ? (taskGens as Record<string, unknown>)[address]
      : undefined;
  if (typeof taskGen !== 'string' || taskGen !== participantGen) {
    return {
      ok: false as const,
      reason: 'task journal generation does not match participant generation — preserving tree and branch',
    };
  }
  const reg = inspectWorktreeRegistration(repoAbs, worktreePath);
  if (!reg.ok) return { ok: false as const, reason: `${reg.reason} — preserving tree and branch` };
  if (!reg.branch) return { ok: false as const, reason: 'git did not name the branch (detached HEAD?)' };
  if (reg.branch !== recordedBranch) {
    return {
      ok: false as const,
      reason: `worktree branch changed to ${reg.branch} (recorded ${recordedBranch}) — preserving tree and branch`,
    };
  }
  if (reg.marker.status !== 'present' || reg.marker.generation !== participantGen) {
    return {
      ok: false as const,
      reason: 'worktree generation marker is missing or does not match the journal — preserving tree and branch',
    };
  }
  return { ok: true as const, branch: reg.branch, adminDir: reg.adminDir, generation: participantGen };
}

// The working tree is created here, not with the `claude --worktree` flag: the flag takes
// the base from origin, and the worker would not see unpushed local commits.
export function createWorktree(repoAbs: string, worktreePath: string, branch: string, base: string | null | undefined) {
  // Two live leftovers of past runs on which `worktree add` refuses where it could go on:
  // an orphaned registration, and a surviving `worktree-…` branch — then no `-b`.
  pruneWorktrees(repoAbs);
  const exists = out(git(repoAbs, 'rev-parse', '--verify', '--quiet', branch)) !== null;
  const args = exists
    ? ['worktree', 'add', '-q', worktreePath, branch]
    : ['worktree', 'add', '-q', '-b', branch, worktreePath, ...(base ? [base] : [])];
  const r = git(repoAbs, ...args);
  if (r.status !== 0) return { created: false, error: gitWhy(r), reused: false, baseSha: null, generation: null };
  // The branch point is the sha right after creation: a base NAME catches up with other
  // people's commits. On a surviving branch only the journal knows it, so `null`.
  const baseSha = exists ? null : out(git(repoAbs, 'rev-parse', '--verify', '--quiet', `${branch}^{commit}`));
  const reg = inspectWorktreeRegistration(repoAbs, worktreePath);
  if (!reg.ok) return { created: false, error: reg.reason, reused: false, baseSha: null, generation: null };
  const generation = randomUUID();
  writeWorktreeMarker(reg.adminDir, generation);
  const verified = verifyWorktreeGeneration(repoAbs, worktreePath, generation);
  if (!verified.ok) return { created: false, error: verified.reason, reused: false, baseSha: null, generation: null };
  return { created: true, reused: exists, baseSha, generation };
}

// The install sign and command, one for spawn and `--dry-run`. No lock, no step at all: a
// repository without npm must not see a foreign toolchain. `npm` on Windows is a `.cmd`.
const WORKTREE_LOCK = 'package-lock.json';
const NPM_CI_ARGS = ['ci', '--no-audit', '--no-fund'];

export function worktreeHasLock(dir: string | null | undefined) {
  return !!dir && existsSync(path.join(dir, WORKTREE_LOCK));
}

export function npmCiCommand() {
  return `npm ${NPM_CI_ARGS.join(' ')}`;
}

// A repository where `node_modules` is not ignored is dirty forever after install: `done`
// will not remove such a tree, and `git add -A` takes the dependencies into a commit.
function nodeModulesIgnored(worktreePath: string) {
  const r = git(worktreePath, 'check-ignore', '-q', 'node_modules');
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

/** Installs dependencies in a just-created worktree. A refusal is not a spawn refusal; npm
 * output goes to a log beside the directory, whose path the warning names. */
// `env` is an ENOENT-check seam: spawnSync without an explicit env takes the process PATH,
// and the runner often leaves the system PATH to the child.
export function installWorktreeDeps(worktreePath: string, { env }: { env?: NodeJS.ProcessEnv } = {}) {
  if (!worktreeHasLock(worktreePath)) return { ran: false };
  const logPath = `${worktreePath}.npm-ci.log`;
  const result = runLogged(['npm', ...NPM_CI_ARGS], {
    cwd: worktreePath,
    timeout: PROC_INSTALL_TIMEOUT_MS,
    logPath,
    ...(env ? { env } : {}),
  });
  const ignored = nodeModulesIgnored(worktreePath);
  if (result.status === 0) return { ran: true, ok: true, ms: result.ms, logPath, ignored };
  return { ran: true, ok: false, ms: result.ms, why: result.why, command: npmCiCommand(), logPath, ignored };
}

const EXCLUDE_RULES: Record<string, { key: string; pattern: string; barePattern: string }> = {
  '.claude/worktrees': {
    key: 'service-worktrees',
    pattern: '**/.claude/worktrees/',
    barePattern: '.claude/worktrees/',
  },
  '.promptobus-worktrees': {
    key: 'service-worktrees-promptobus',
    pattern: '**/.promptobus-worktrees/',
    barePattern: '.promptobus-worktrees/',
  },
};

export function worktreeExcludeRoot(repoAbs: string, worktreePath: string | null | undefined): string {
  if (!worktreePath) return WORKTREE_DIR_REL;
  const resolvedTree = canonicalPath(worktreePath);
  const resolvedRepo = canonicalPath(repoAbs);
  for (const rel of [PROMPTOBUS_WORKTREE_DIR_REL, LEGACY_WORKTREE_DIR_REL]) {
    const root = path.join(resolvedRepo, rel);
    if (resolvedTree.startsWith(root + path.sep)) return rel;
  }
  return WORKTREE_DIR_REL;
}

// A service directory must not look like an uncommitted change, or the clone stays dirty
// and `fresh` will not touch it. Three-state: added, present, failed — a boolean merges two.
export async function excludeWorktrees(repoAbs: string, rootRel: string = WORKTREE_DIR_REL) {
  const posixRel = toPosix(rootRel).replace(/\/+$/, '');
  const spec = EXCLUDE_RULES[posixRel] ?? {
    key: 'service-worktrees',
    pattern: `**/${posixRel}/`,
    barePattern: `${posixRel}/`,
  };
  const result = await ensureServiceWorktrees(repoAbs, spec.pattern, spec.barePattern, spec.key);
  if (result.status === 'refused') return { status: 'failed', error: result.reason, pattern: spec.pattern };
  return { status: result.status === 'changed' ? 'added' : 'present', error: null, pattern: spec.pattern };
}

/** What git calls uncommitted or untracked here; `null` is "git did not answer", not clean.
 * Exported because a generator leaving unignored files must be said out loud at spawn. */
export function worktreeDirt(worktreePath: string) {
  const r = git(worktreePath, 'status', '--porcelain', '--untracked-files=all');
  return r.status === 0 ? (r.stdout ?? '').split('\n').filter(Boolean) : null;
}

// Orphaned registrations in .git/worktrees, from directories removed outside git. While the
// record lives, git considers the branch taken and refuses a worktree on the same path.
export function pruneWorktrees(repoAbs: string) {
  return git(repoAbs, 'worktree', 'prune').status === 0;
}
