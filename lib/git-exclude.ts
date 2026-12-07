import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { LockReclamationError, withDirLockAsync } from '../dist/fs/lock.js';

export type GitExcludeRule = { owner: 'workspace' | 'promptobus'; key: string; pattern: string };
export type GitExcludeRuleState = 'absent' | 'owned' | 'foreign';
export type GitExcludeChange = { rule: GitExcludeRule; expected: GitExcludeRuleState; action: 'ensure' | 'remove' };
export type GitExcludeRuleResult = { rule: GitExcludeRule; before: GitExcludeRuleState; after: GitExcludeRuleState };
type Refusal = 'git-unavailable' | 'unsafe-path' | 'conflict' | 'busy' | 'io-failed';
export type GitExcludeResult =
  | { status: 'inspected' | 'changed' | 'unchanged'; code: 'ok'; file: string; rules: readonly GitExcludeRuleResult[] }
  | { status: 'refused'; code: Refusal; file: string | null; reason: string };

class ExcludeError extends Error {
  constructor(
    readonly code: Refusal,
    message: string,
  ) {
    super(message);
  }
}

function unsafe(message: string): never {
  throw new ExcludeError('unsafe-path', message);
}

function conflict(message: string): never {
  throw new ExcludeError('conflict', message);
}

export function registeredCheckout(metadata: string, common: string, dotGit: string): boolean {
  if (path.dirname(metadata) !== path.join(common, 'worktrees')) return false;
  const backlinkFile = path.join(metadata, 'gitdir');
  try {
    if (!lstatSync(backlinkFile, { throwIfNoEntry: false })?.isFile()) return false;
    const backlink = readFileSync(backlinkFile, 'utf8').replace(/\r?\n$/, '');
    return realpathSync(path.resolve(metadata, backlink)) === dotGit;
  } catch {
    return false;
  }
}

function locate(checkout: string) {
  if (!path.isAbsolute(checkout)) unsafe('Expected an absolute checkout root');
  const root = realpathSync(checkout);
  const identity = statSync(root, { bigint: true });
  if (!identity.isDirectory()) unsafe('Expected a checkout directory');
  const dotGit = path.join(root, '.git');
  if (lstatSync(dotGit, { throwIfNoEntry: false })?.isSymbolicLink()) unsafe('Expected physical checkout metadata');
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = spawnSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
      '--git-path',
      'info/exclude',
    ],
    {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  if (git.status !== 0)
    throw new ExcludeError(
      'git-unavailable',
      git.error?.message || git.stderr?.trim() || 'Git did not identify the checkout',
    );
  const paths = git.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  const [top, metadata, common, reported] = paths;
  if (
    paths.length !== 4 ||
    realpathSync(top) !== root ||
    !path.isAbsolute(common) ||
    !path.isAbsolute(reported) ||
    path.normalize(reported) !== path.join(common, 'info', 'exclude')
  ) {
    unsafe('Git did not confirm the checkout root and common exclude file');
  }
  const physicalCommon = realpathSync(common);
  const physicalMetadata = realpathSync(metadata);
  const local = lstatSync(dotGit);
  if (physicalMetadata !== physicalCommon) {
    if (!local.isFile() || !registeredCheckout(physicalMetadata, physicalCommon, dotGit))
      unsafe('Git registration does not bind this checkout to the common directory');
  } else if (local.isFile()) {
    const worktree = spawnSync(
      'git',
      ['config', '--file', path.join(physicalCommon, 'config'), '--path', '--get', 'core.worktree'],
      { cwd: root, env, encoding: 'utf8', timeout: 5000 },
    );
    if (
      worktree.status !== 0 ||
      realpathSync(path.resolve(physicalCommon, worktree.stdout.replace(/\r?\n$/, ''))) !== root
    )
      unsafe('Separate Git metadata does not identify this checkout');
  } else if (!local.isDirectory() || realpathSync(dotGit) !== physicalCommon) {
    unsafe('Common Git directory belongs to another checkout');
  }
  const file = path.join(physicalCommon, 'info', 'exclude');
  const dir = path.dirname(file);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) unsafe(`Expected a physical directory at ${dir}`);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) unsafe(`Expected a regular file at ${file}`);
  const commonId = statSync(physicalCommon, { bigint: true });
  const metadataId = statSync(physicalMetadata, { bigint: true });
  return {
    root,
    dev: String(identity.dev),
    ino: String(identity.ino),
    file,
    registration: JSON.stringify([
      physicalMetadata,
      String(metadataId.dev),
      String(metadataId.ino),
      physicalCommon,
      String(commonId.dev),
      String(commonId.ino),
    ]),
  };
}

type Checkout = ReturnType<typeof locate>;
const keySyntax = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const prefix = '# promptobus-exclude:v1 ';
function unfinishedEscape(pattern: string, end = pattern.length) {
  let start = end;
  while (start > 0 && pattern[start - 1] === '\\') start--;
  return (end - start) % 2 === 1;
}

function effectivePattern(pattern: string) {
  let end = pattern.length;
  while (end > 0 && pattern[end - 1] === ' ') end--;
  if (end === pattern.length) return pattern;
  return pattern.slice(0, unfinishedEscape(pattern, end) ? end + 1 : end);
}

const activeLine = (pattern: string) => !pattern.startsWith('#') && !/^!?\/? *$/.test(pattern);
const validPattern = (pattern: string) =>
  typeof pattern === 'string' &&
  !/[\0\r\n\ud800-\udfff]/u.test(pattern) &&
  activeLine(pattern) &&
  !unfinishedEscape(pattern);

function snapshotRule(rule: GitExcludeRule): GitExcludeRule {
  return { owner: rule?.owner, key: rule?.key, pattern: rule?.pattern };
}

function encode(rule: GitExcludeRule, { root, dev, ino }: Checkout) {
  if (
    !rule ||
    !['workspace', 'promptobus'].includes(rule.owner) ||
    typeof rule.key !== 'string' ||
    !keySyntax.test(rule.key) ||
    !validPattern(rule.pattern)
  ) {
    conflict('Invalid exclude rule');
  }
  const key =
    rule.owner === 'workspace'
      ? createHash('sha256')
          .update(JSON.stringify([root, dev, ino, rule.key]))
          .digest('hex')
      : rule.key;
  return { marker: prefix + rule.owner + ' ' + key, pattern: Buffer.from(rule.pattern).toString('latin1') };
}

type Entry = { marker?: string; pattern: string; raw: string };

const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]).toString('latin1');

function parse(file: string) {
  const snapshot = lstatSync(file, { throwIfNoEntry: false }) ? readFileSync(file).toString('latin1') : '';
  const bom = snapshot.startsWith(utf8Bom) ? utf8Bom : '';
  const lines = snapshot.slice(bom.length).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\r?\n$/, '');
    if (!line.startsWith('# promptobus-exclude:')) {
      entries.push({ pattern: line, raw });
      continue;
    }
    const match = /^# promptobus-exclude:v1 (workspace|promptobus) ([a-z0-9][a-z0-9._-]{0,127})$/.exec(line);
    const next = lines[++i];
    const pattern = next?.replace(/\r?\n$/, '');
    if (
      !match ||
      (match[1] === 'workspace' && !/^[0-9a-f]{64}$/.test(match[2])) ||
      !pattern ||
      !validPattern(pattern) ||
      seen.has(line)
    ) {
      conflict(`Ambiguous exclude marker: ${line}`);
    }
    seen.add(line);
    entries.push({ marker: line, pattern, raw: raw + next });
  }
  return { bom, entries };
}

type Encoded = ReturnType<typeof encode>;

function state(entries: Entry[], { marker, pattern }: Encoded): GitExcludeRuleState {
  const own = entries.find((entry) => entry.marker === marker);
  if (own) {
    if (own.pattern !== pattern) conflict(`Pattern changed for ${marker}`);
    return 'owned';
  }
  const effective = effectivePattern(pattern);
  const peers = entries.filter((entry) => effectivePattern(entry.pattern) === effective);
  if (
    marker.startsWith(prefix + 'workspace ') &&
    peers.some((entry) => entry.marker?.startsWith(prefix + 'workspace '))
  )
    return 'absent';
  return peers.length ? 'foreign' : 'absent';
}

function update(entries: Entry[], encoded: Encoded, action: GitExcludeChange['action']) {
  const { marker, pattern } = encoded;
  if (action === 'remove') {
    const index = entries.findIndex((entry) => entry.marker === marker);
    const effective = effectivePattern(pattern);
    const equivalent = (entry: Entry) => effectivePattern(entry.pattern) === effective;
    if (!entries.slice(index + 1).some(equivalent)) {
      const previous = entries.slice(0, index).findLastIndex(equivalent);
      if (previous >= 0 && entries.slice(previous + 1, index).some((entry) => activeLine(entry.pattern)))
        conflict('Matching patterns are separated by other rules');
    }
    entries.splice(index, 1);
  } else {
    const effective = effectivePattern(pattern);
    const peer = entries.findIndex((entry) => entry.marker && effectivePattern(entry.pattern) === effective);
    const tail = entries.at(-1);
    const unterminated = tail && !tail.raw.endsWith('\n');
    if (peer < 0 && unterminated && activeLine(tail.pattern))
      conflict('Cannot append after an unterminated rule while preserving its bytes and priority');
    const end = unterminated ? entries.length - 1 : entries.length;
    entries.splice(peer < 0 ? end : peer, 0, { marker, pattern, raw: marker + '\n' + pattern + '\n' });
  }
}

const lockPath = (file: string) => file + '.promptobus.lock';

type PlanChanges = (entries: Entry[], inspected: GitExcludeRuleResult[]) => readonly GitExcludeChange[];

function evaluate(target: Checkout, rules: readonly GitExcludeRule[], plan?: PlanChanges): GitExcludeResult {
  const { bom, entries } = parse(target.file);
  const encoded = rules.map((rule) => encode(rule, target));
  const results = rules.map((rule, i) => {
    const before = state(entries, encoded[i]);
    return { rule, before, after: before };
  });
  if (!plan) return { status: 'inspected', code: 'ok', file: target.file, rules: results };
  const changes = plan(entries, results);
  const seen = new Set<string>();
  const additions = new Set(
    changes.flatMap(({ action }, i) =>
      action === 'ensure' && results[i].before === 'absent' ? [effectivePattern(encoded[i].pattern)] : [],
    ),
  );
  const removals: Encoded[] = [];
  let changed = false;
  for (const [i, { action, expected }] of changes.entries()) {
    const { before } = results[i];
    const item = encoded[i];
    if (seen.has(item.marker)) conflict(`Repeated change for ${item.marker}`);
    seen.add(item.marker);
    if (action === 'ensure') {
      if (before === 'owned' && expected === 'absent') continue;
      if (before !== expected) conflict(`Expected ${expected}, found ${before}: ${item.marker}`);
      if (before !== 'absent') continue;
    } else if (action === 'remove' && expected === 'owned') {
      if (before !== 'owned') continue;
    } else conflict('Removal requires expected ownership and a valid action');
    if (action === 'remove' && additions.has(effectivePattern(item.pattern))) removals.push(item);
    else update(entries, item, action);
    changed = true;
  }
  // The old pair anchors its replacement until all equivalent additions are in place.
  for (const item of removals) update(entries, item, 'remove');
  for (const [i, result] of results.entries()) {
    result.after = state(entries, encoded[i]);
    const change = changes[i];
    if (change?.action === 'ensure' && result.after !== (result.before === 'foreign' ? 'foreign' : 'owned'))
      conflict(`Batch cannot retain the ensured rule: ${encoded[i].marker}`);
    if (change?.action === 'remove' && result.after === 'owned')
      conflict(`Batch cannot remove the owned rule: ${encoded[i].marker}`);
  }
  if (changed) {
    const mode = lstatSync(target.file, { throwIfNoEntry: false });
    const temp = path.join(lockPath(target.file), 'next');
    const data = Buffer.from(bom + entries.map((entry) => entry.raw).join(''), 'latin1');
    const permissions = mode ? mode.mode & 0o7777 : 0o644;
    writeFileSync(temp, data, { mode: permissions, flag: 'wx' });
    chmodSync(temp, permissions);
    renameSync(temp, target.file);
  }
  return { status: changed ? 'changed' : 'unchanged', code: 'ok', file: target.file, rules: results };
}

async function run(checkout: string, rules: readonly GitExcludeRule[], plan?: PlanChanges): Promise<GitExcludeResult> {
  let file: string | null = null;
  try {
    const target = locate(checkout);
    file = target.file;
    if (!plan) return evaluate(target, rules.map(snapshotRule));
    mkdirSync(path.dirname(file), { recursive: true });
    const lock = lockPath(file);
    const lockEntry = lstatSync(lock, { throwIfNoEntry: false });
    if (lockEntry && !lockEntry.isDirectory()) unsafe(`Expected a physical lock directory at ${lock}`);
    return await withDirLockAsync(
      lock,
      async () => {
        file = null;
        const current = locate(checkout);
        if (
          current.file !== target.file ||
          current.root !== target.root ||
          current.dev !== target.dev ||
          current.ino !== target.ino ||
          current.registration !== target.registration
        )
          unsafe('Checkout identity changed while waiting for the lock');
        file = current.file;
        return evaluate(current, rules, plan);
      },
      {
        requireRelease: true,
        onMissing: () => new ExcludeError('unsafe-path', 'Exclude directory disappeared'),
        onBusy: () => new ExcludeError('busy', `Cannot acquire ${lock}`),
      },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const code =
      error instanceof LockReclamationError
        ? 'busy'
        : error instanceof ExcludeError
          ? error.code
          : file === null
            ? 'unsafe-path'
            : 'io-failed';
    return { status: 'refused', code, file, reason };
  }
}

export function inspectGitExclude(checkout: string, rules: readonly GitExcludeRule[]): Promise<GitExcludeResult> {
  return run(checkout, rules);
}

export function applyGitExclude(checkout: string, changes: readonly GitExcludeChange[]): Promise<GitExcludeResult> {
  const batch = changes.map(({ rule, expected, action }) => ({
    rule: snapshotRule(rule),
    expected,
    action,
  }));
  return run(
    checkout,
    batch.map((change) => change.rule),
    () => batch,
  );
}

export function ensureServiceWorktrees(
  checkout: string,
  pattern: string,
  legacyPattern: string,
  key = 'service-worktrees',
): Promise<GitExcludeResult> {
  const rule = { owner: 'promptobus', key, pattern } as const;
  return run(checkout, [rule], (entries, [inspected]) => {
    const present = entries.some((entry) =>
      [pattern, legacyPattern].includes(entry.marker ? entry.pattern : effectivePattern(entry.pattern)),
    );
    return present ? [] : [{ rule, action: 'ensure', expected: inspected.before }];
  });
}
