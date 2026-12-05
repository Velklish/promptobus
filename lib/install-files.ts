import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  rmdirSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { InstallWrite } from './install.js';

function physicalParent(root: string, rel: string) {
  const parts = process.platform === 'win32' ? rel.split(/[\\/]/) : rel.split('/');
  if (path.parse(rel).root || parts.some((p) => !p || p === '.' || p === '..'))
    throw new Error('Invalid install path ' + rel);
  let dir = root;
  for (const p of parts.slice(0, -1)) {
    dir = path.join(dir, p);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Expected a physical directory at ' + dir);
  }
  return dir;
}
export function physicalFile(root: string, rel: string) {
  const file = path.join(physicalParent(root, rel), path.basename(rel));
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (s && (!s.isFile() || s.nlink !== 1)) throw new Error('Expected a single-link regular file at ' + rel);
  return s;
}
function digest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
type FileState = { hash: string; mode: number } | null;
export type Evidence = { rel: string; before: FileState; after: FileState };
function state(root: string, rel: string): FileState {
  const s = physicalFile(root, rel);
  return s ? { hash: digest(readFileSync(path.join(root, rel))), mode: s.mode & 0o7777 } : null;
}
export function installEvidence(root: string, writes: readonly InstallWrite[], inputs: readonly string[]): Evidence[] {
  const evidence = new Map<string, Evidence>();
  for (const rel of inputs) {
    const before = state(root, rel);
    evidence.set(rel, { rel, before, after: before });
  }
  for (const w of writes) {
    const before = state(root, w.rel);
    evidence.set(w.rel, {
      rel: w.rel,
      before,
      after: w.remove
        ? null
        : {
            hash: digest(w.buffer ?? w.text!),
            mode: before?.mode ?? (process.platform === 'win32' ? 0o666 : 0o666 & ~process.umask()),
          },
    });
  }
  return [...evidence.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}
export function verifyInstallEvidence(
  root: string,
  evidence: readonly Evidence[],
  phase: 'before' | 'retry' | 'after',
) {
  for (const e of evidence) {
    const now = state(root, e.rel);
    const before = now?.hash === e.before?.hash && now?.mode === e.before?.mode;
    const after = now?.hash === e.after?.hash && now?.mode === e.after?.mode;
    if (!(phase === 'before' ? before : phase === 'after' ? after : before || after))
      throw new Error('Install input changed: ' + e.rel);
  }
}

export function standaloneOperation(intent: string, evidence: Evidence[], noop: boolean) {
  return 'standalone-v1.' + Buffer.from(JSON.stringify({ intent, evidence, noop })).toString('base64url');
}
export function retryEvidence(id: string, intent: string, fresh: Evidence[]) {
  if (!id.startsWith('standalone-v1.')) throw new Error('Missing standalone operation evidence');
  const stored = JSON.parse(Buffer.from(id.slice('standalone-v1.'.length), 'base64url').toString('utf8')) as {
    intent: string;
    noop?: boolean;
    evidence: Evidence[];
  };
  if (stored.intent !== intent || !Array.isArray(stored.evidence)) throw new Error('Different standalone operation');
  for (const record of fresh) {
    if (
      !stored.evidence.some(
        (e) => e.rel === record.rel && e.after?.hash === record.after?.hash && e.after?.mode === record.after?.mode,
      )
    )
      throw new Error('Unconfirmed retry output: ' + record.rel);
  }
  return { evidence: stored.evidence, noop: stored.noop };
}

export type InstallStage = {
  target: string;
  name: string;
  identity?: string;
  publication?: boolean;
  backupDir?: string;
  original?: string;
};
export type InstallStaging = { stage: () => InstallStage | undefined; record: (stage?: InstallStage) => void };

function identity(s: BigIntStats) {
  if (s.ino <= 0n) throw new Error('Unconfirmed staging identity');
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}
const entry = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
function checkStageFile(file: string, stage: InstallStage, target: string) {
  const stat = entry(file);
  if (!stat) return false;
  const peer = stat.nlink === 2n && stage.publication && entry(target);
  if (
    !stat.isFile() ||
    identity(stat) !== stage.identity ||
    (stat.nlink !== 1n && (!peer || identity(peer) !== stage.identity))
  )
    throw new Error('Staging file identity changed: ' + stage.name);
  return true;
}
function matches(file: string, expected: FileState) {
  const stat = entry(file);
  return stat
    ? !!expected &&
        stat.isFile() &&
        Number(stat.mode & 0o7777n) === expected.mode &&
        digest(readFileSync(file)) === expected.hash
    : expected === null;
}
function restoreInput(backup: string, target: string) {
  const source = entry(backup);
  if (!source?.isFile()) throw new Error('Unconfirmed saved input at ' + backup);
  const dest = entry(target);
  if (!dest) linkSync(backup, target);
  else if (identity(dest) !== identity(source)) throw new Error('Both files preserved: ' + backup + ' and ' + target);
  unlinkSync(backup);
}
function removeBackup(dir: string, stage: InstallStage, target: string, e: Evidence, published: boolean) {
  const found = entry(dir);
  if (!found) return;
  if (!found.isDirectory() || identity(found) !== stage.backupDir)
    throw new Error('Unconfirmed backup directory: ' + dir);
  const backup = path.join(dir, 'input');
  if (entry(backup)) {
    if (published && identity(entry(backup)!) === stage.original && matches(backup, e.before)) unlinkSync(backup);
    else restoreInput(backup, target);
  }
  rmdirSync(dir);
}
export function clearInstallStage(root: string, staging: InstallStaging, evidence: readonly Evidence[]) {
  const stage = staging.stage();
  if (!stage) return;
  const e = evidence.find((item) => item.rel === stage.target);
  if (!/^\.promptobus-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/.test(stage.name) || !e)
    throw new Error('Unconfirmed staging receipt');
  const target = path.join(root, stage.target);
  const file = path.join(physicalParent(root, stage.target), stage.name);
  const staged = checkStageFile(file, stage, target);
  const dest = entry(target);
  const published =
    !!stage.publication && (e.after ? !!dest && identity(dest) === stage.identity && matches(target, e.after) : !dest);
  if (stage.publication && dest && identity(dest) === stage.identity && !published)
    throw new Error('Published install output changed: ' + stage.target);
  removeBackup(file + '.old', stage, target, e, published);
  if (staged) unlinkSync(file);
  staging.record();
}

export function writeInstallFile(root: string, write: InstallWrite, staging: InstallStaging, evidence: Evidence) {
  const target = write.abs;
  const dir = path.dirname(target);
  verifyInstallEvidence(root, [evidence], 'before');
  mkdirSync(dir, { recursive: true });
  const stage: InstallStage = { target: write.rel, name: '.promptobus-' + randomUUID() + '.tmp' };
  const file = path.join(dir, stage.name);
  staging.record({ ...stage });
  const fd = openSync(file, 'wx', 0o600);
  try {
    stage.identity = identity(fstatSync(fd, { bigint: true }));
    staging.record({ ...stage });
    if (evidence.after) {
      writeFileSync(fd, write.buffer ?? write.text!);
      fchmodSync(fd, evidence.after.mode);
    }
    if (!checkStageFile(file, stage, target)) throw new Error('Staging file disappeared');
    verifyInstallEvidence(root, [evidence], 'before');
    stage.publication = true;
    staging.record({ ...stage });
    if (evidence.before) {
      const old = file + '.old';
      const original = entry(target);
      if (!original?.isFile() || original.nlink !== 1n)
        throw new Error('Unconfirmed original install file: ' + write.rel);
      stage.original = identity(original);
      mkdirSync(old, { mode: 0o700 });
      stage.backupDir = identity(lstatSync(old, { bigint: true }));
      staging.record({ ...stage });
      const backup = path.join(old, 'input');
      renameSync(target, backup);
      if (identity(entry(backup)!) !== stage.original || !matches(backup, evidence.before))
        throw new Error('Install input changed: ' + write.rel);
    }
    if (evidence.after) linkSync(file, target);
  } finally {
    try {
      clearInstallStage(root, staging, [evidence]);
    } finally {
      closeSync(fd);
    }
  }
}
