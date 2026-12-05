import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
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

export function physicalFile(root: string, rel: string) {
  const parts = process.platform === 'win32' ? rel.split(/[\\/]/) : rel.split('/');
  if (path.parse(rel).root || parts.some((p) => !p || p === '.' || p === '..'))
    throw new Error('Invalid install path ' + rel);
  let file = root;
  for (const [i, p] of parts.entries()) {
    file = path.join(file, p);
    const s = lstatSync(file, { throwIfNoEntry: false });
    if (!s) return;
    if (i === parts.length - 1) {
      if (!s.isFile() || s.nlink !== 1) throw new Error('Expected a single-link regular file at ' + rel);
      return s;
    }
    if (!s.isDirectory()) throw new Error('Expected a physical directory at ' + file);
  }
}
function digest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
type FileState = { hash: string; mode: number } | null;
type Evidence = { rel: string; before: FileState; after: FileState };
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

export type InstallStage = { target: string; name: string; identity?: string };
export type InstallStaging = { stage: () => InstallStage | undefined; record: (stage?: InstallStage) => void };

function fileIdentity(s: BigIntStats) {
  if (!s.isFile() || s.nlink !== 1n || s.ino <= 0n) throw new Error('Unconfirmed staging file');
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

function checkStageFile(file: string, stage: InstallStage) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (entry && fileIdentity(entry) !== stage.identity) throw new Error('Staging file identity changed: ' + stage.name);
  return !!entry;
}

export function clearInstallStage(root: string, staging: InstallStaging, evidence: readonly Evidence[]) {
  const stage = staging.stage();
  if (!stage) return;
  if (
    !/^\.promptobus-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/.test(stage.name) ||
    !evidence.some((e) => e.rel === stage.target && e.after)
  )
    throw new Error('Unconfirmed staging receipt');
  physicalFile(root, stage.target);
  const file = path.join(root, path.dirname(stage.target), stage.name);
  if (checkStageFile(file, stage)) unlinkSync(file);
  staging.record();
}

export function writeInstallFile(root: string, write: InstallWrite, staging: InstallStaging) {
  const mode = physicalFile(root, write.rel)?.mode;
  const dir = path.dirname(write.abs);
  mkdirSync(dir, { recursive: true });
  const stage: InstallStage = { target: write.rel, name: '.promptobus-' + randomUUID() + '.tmp' };
  const file = path.join(dir, stage.name);
  staging.record(stage);
  const fd = openSync(file, 'wx', 0o600);
  try {
    const identity = fileIdentity(fstatSync(fd, { bigint: true }));
    const owned = { ...stage, identity };
    try {
      staging.record(owned);
      writeFileSync(fd, write.buffer ?? write.text!);
      fchmodSync(fd, mode === undefined ? 0o666 & ~process.umask() : mode & 0o7777);
      if (!checkStageFile(file, owned)) throw new Error('Staging file disappeared');
      renameSync(file, write.abs);
    } finally {
      if (checkStageFile(file, owned)) unlinkSync(file);
      staging.record();
    }
  } finally {
    closeSync(fd);
  }
}
