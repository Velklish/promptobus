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
import { withDirLockAsync } from '../dist/fs/lock.js';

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
  if (realpathSync(metadata) !== physicalCommon) {
    const backlink = readFileSync(path.join(metadata, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
    if (realpathSync(path.resolve(metadata, backlink)) !== realpathSync(dotGit))
      unsafe('Linked checkout registration changed');
  } else if (path.basename(physicalCommon) === '.git' && path.dirname(physicalCommon) !== root) {
    unsafe('Common Git directory belongs to another checkout');
  }
  const file = path.join(physicalCommon, 'info', 'exclude');
  const dir = path.dirname(file);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) unsafe(`Expected a physical directory at ${dir}`);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) unsafe(`Expected a regular file at ${file}`);
  return { root, dev: String(identity.dev), ino: String(identity.ino), file };
}

type Checkout = ReturnType<typeof locate>;
const keySyntax = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const prefix = '# promptobus-exclude:v1 ';
const validPattern = (pattern: string) =>
  typeof pattern === 'string' && !/[\0\r\n]/.test(pattern) && !pattern.startsWith('#') && !/^!? *$/.test(pattern);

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

function parse(file: string): Entry[] {
  const snapshot = lstatSync(file, { throwIfNoEntry: false }) ? readFileSync(file).toString('latin1') : '';
  const lines = snapshot.match(/[^\n]*\n|[^\n]+$/g) ?? [];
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
  return entries;
}

type Encoded = ReturnType<typeof encode>;

function state(entries: Entry[], { marker, pattern }: Encoded): GitExcludeRuleState {
  const own = entries.find((entry) => entry.marker === marker);
  if (own) {
    if (own.pattern !== pattern) conflict(`Pattern changed for ${marker}`);
    return 'owned';
  }
  const peers = entries.filter((entry) => entry.pattern === pattern);
  if (
    marker.startsWith(prefix + 'workspace ') &&
    peers.some((entry) => entry.marker?.startsWith(prefix + 'workspace '))
  )
    return 'absent';
  return peers.length ? 'foreign' : 'absent';
}

function update(entries: Entry[], encoded: Encoded, action: GitExcludeChange['action']) {
  const { marker, pattern } = encoded;
  const peers = entries.flatMap((entry, index) => (entry.marker && entry.pattern === pattern ? [index] : []));
  const last = peers.at(-1);
  if (
    last !== undefined &&
    entries.slice(peers[0], last).some((entry) => entry.pattern !== pattern && validPattern(entry.pattern))
  ) {
    conflict('Matching managed patterns are separated by other rules');
  }
  if (action === 'remove') {
    entries.splice(
      entries.findIndex((entry) => entry.marker === marker),
      1,
    );
  } else {
    // Insert before a matching group or the final unterminated line, preserving every existing byte.
    const end = entries.length && !entries.at(-1)!.raw.endsWith('\n') ? entries.length - 1 : entries.length;
    entries.splice(peers[0] ?? end, 0, { marker, pattern, raw: marker + '\n' + pattern + '\n' });
  }
}

const lockPath = (file: string) => file + '.promptobus.lock';

function evaluate(
  target: Checkout,
  rules: readonly GitExcludeRule[],
  changes?: readonly GitExcludeChange[],
): GitExcludeResult {
  const entries = parse(target.file);
  const encoded = rules.map((rule) => encode(rule, target));
  const results = rules.map((rule, i) => {
    const before = state(entries, encoded[i]);
    return { rule, before, after: before };
  });
  if (!changes) return { status: 'inspected', code: 'ok', file: target.file, rules: results };
  const seen = new Set<string>();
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
      if (before === 'absent') continue;
      if (before !== 'owned') conflict(`Cannot remove ${before} rule: ${item.marker}`);
    } else conflict('Removal requires expected ownership and a valid action');
    update(entries, item, action);
    changed = true;
  }
  for (const [i, result] of results.entries()) result.after = state(entries, encoded[i]);
  if (changed) {
    const mode = lstatSync(target.file, { throwIfNoEntry: false });
    const temp = path.join(lockPath(target.file), 'next');
    const data = Buffer.from(entries.map((entry) => entry.raw).join(''), 'latin1');
    const permissions = mode ? mode.mode & 0o7777 : 0o644;
    writeFileSync(temp, data, { mode: permissions, flag: 'wx' });
    chmodSync(temp, permissions);
    renameSync(temp, target.file);
  }
  return { status: changed ? 'changed' : 'unchanged', code: 'ok', file: target.file, rules: results };
}

async function run(
  checkout: string,
  rules: readonly GitExcludeRule[],
  changes?: readonly GitExcludeChange[],
): Promise<GitExcludeResult> {
  let file: string | null = null;
  try {
    const target = locate(checkout);
    file = target.file;
    if (!changes) return evaluate(target, rules);
    mkdirSync(path.dirname(file), { recursive: true });
    const lock = lockPath(file);
    const lockEntry = lstatSync(lock, { throwIfNoEntry: false });
    if (lockEntry && !lockEntry.isDirectory()) unsafe(`Expected a physical lock directory at ${lock}`);
    return await withDirLockAsync(
      lock,
      async () => {
        const current = locate(checkout);
        if (
          current.file !== file ||
          current.root !== target.root ||
          current.dev !== target.dev ||
          current.ino !== target.ino
        )
          unsafe('Checkout identity changed while waiting for the lock');
        return evaluate(current, rules, changes);
      },
      {
        requireRelease: true,
        onMissing: () => new ExcludeError('unsafe-path', 'Exclude directory disappeared'),
        onBusy: () => new ExcludeError('busy', `Cannot acquire ${lock}`),
      },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const code = error instanceof ExcludeError ? error.code : file === null ? 'unsafe-path' : 'io-failed';
    return { status: 'refused', code, file, reason };
  }
}

export function inspectGitExclude(checkout: string, rules: readonly GitExcludeRule[]): Promise<GitExcludeResult> {
  return run(checkout, rules);
}

export function applyGitExclude(checkout: string, changes: readonly GitExcludeChange[]): Promise<GitExcludeResult> {
  return run(
    checkout,
    changes.map((change) => change.rule),
    changes,
  );
}
