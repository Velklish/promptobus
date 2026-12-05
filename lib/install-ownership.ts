import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LockReclamationError, withDirLockAsync } from '../dist/fs/lock.js';

export type InstallRootOwner = 'workspace' | 'standalone';
type Identity = { dev: string; ino: string };
type Operation =
  | { state: 'active'; owner: InstallRootOwner }
  | { state: 'pending'; owner: InstallRootOwner; operationId: string }
  | { state: 'handoff'; from: InstallRootOwner; to: InstallRootOwner; operationId: string };
export type InstallRootMarker = { version: 1; root: string; rootIdentity: Identity } & Operation;
export type InstallRootRequest = { root: string; owner: InstallRootOwner; operationId: string } & (
  | { mode: 'write' | 'recover' }
  | { mode: 'handoff'; to: InstallRootOwner }
);
export type InstallRootSnapshot = { root: string; rootIdentity: Identity; marker: InstallRootMarker | null };
export type InstallRootRefusal = {
  status: 'refused';
  code: 'unsafe-root' | 'legacy-workspace-root' | 'owner-conflict' | 'operation-conflict' | 'busy' | 'io-failed';
  reason: string;
};
export type InstallRootOutcome<T> =
  | { status: 'committed'; value: T; releaseOwnership?: true }
  | { status: 'rolled-back'; restore: 'active' | 'absent'; reason: string }
  | { status: 'unresolved'; reason: string };
export type InstallRootPreparation<T> =
  | { status: 'prepared'; apply: () => InstallRootOutcome<T> | Promise<InstallRootOutcome<T>> }
  | { status: 'refused'; reason: string };
export type InstallRootInspection = { status: 'inspected'; snapshot: InstallRootSnapshot } | InstallRootRefusal;

export const OWNER_MARKER = '.agents/promptobus-install-owner.json';
export const OWNER_LOCK = '.agents/promptobus-install-owner.lock';
const isOwner = (v: unknown): v is InstallRootOwner => v === 'workspace' || v === 'standalone';
const isId = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class OwnershipError extends Error {
  constructor(
    readonly code: InstallRootRefusal['code'],
    reason: string,
  ) {
    super(reason);
  }
}
function reject(code: InstallRootRefusal['code'], reason: string): never {
  throw new OwnershipError(code, reason);
}
function refusal(e: unknown): InstallRootRefusal {
  return {
    status: 'refused',
    code: e instanceof OwnershipError ? e.code : e instanceof LockReclamationError ? 'busy' : 'io-failed',
    reason: message(e),
  };
}
function directory(file: string) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) reject('unsafe-root', 'Expected a physical directory at ' + file);
  return entry;
}
function regular(file: string) {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1))
    reject('unsafe-root', 'Expected a single-link regular file at ' + file);
  return entry;
}
function physicalIdentity(file: string): Identity {
  const s = statSync(file, { bigint: true });
  if (!s.isDirectory() || s.ino <= 0n || s.dev < 0n) reject('unsafe-root', 'Cannot identify directory ' + file);
  return { dev: String(s.dev), ino: String(s.ino) };
}
function snapshot(input: string): InstallRootSnapshot {
  if (!path.isAbsolute(input)) reject('unsafe-root', 'Expected an absolute install root');
  const root = realpathSync(input),
    rootIdentity = physicalIdentity(root);
  directory(path.join(root, '.agents'));
  const lock = path.join(root, OWNER_LOCK);
  if (directory(lock)) {
    regular(path.join(lock, 'owner'));
    if (directory(path.join(lock, '.reclaim'))) regular(path.join(lock, '.reclaim/owner'));
  }
  const file = path.join(root, OWNER_MARKER);
  let marker: InstallRootMarker | null = null;
  if (regular(file)) {
    const m = JSON.parse(readFileSync(file, 'utf8')) as InstallRootMarker;
    if (
      !m ||
      m.version !== 1 ||
      m.root !== root ||
      m.rootIdentity?.dev !== rootIdentity.dev ||
      m.rootIdentity?.ino !== rootIdentity.ino ||
      Object.keys(m.rootIdentity).length !== 2 ||
      !(
        (m.state === 'active' && isOwner(m.owner) && Object.keys(m).length === 5) ||
        (m.state === 'pending' && isOwner(m.owner) && isId(m.operationId) && Object.keys(m).length === 6) ||
        (m.state === 'handoff' &&
          isOwner(m.from) &&
          isOwner(m.to) &&
          m.from !== m.to &&
          isId(m.operationId) &&
          Object.keys(m).length === 7)
      )
    )
      reject('unsafe-root', 'Invalid install owner marker or root identity');
    marker = m;
  }
  return { root, rootIdentity, marker };
}
export function inspectInstallRootOwnership(root: string): InstallRootInspection {
  try {
    return { status: 'inspected', snapshot: snapshot(root) };
  } catch (e) {
    return { status: 'refused', code: 'unsafe-root', reason: message(e) };
  }
}
function inspect(root: string) {
  const got = inspectInstallRootOwnership(root);
  if (got.status === 'refused') reject(got.code, got.reason);
  return got.snapshot;
}
function checkLegacy(snapshot: InstallRootSnapshot) {
  const { root, marker } = snapshot;
  if (marker && (marker.state === 'handoff' ? marker.from : marker.owner) !== 'standalone') return;
  const present = (rel: string) => !!lstatSync(path.join(root, rel), { throwIfNoEntry: false });
  if (
    present('.agents/installed.json') ||
    (present('modules.lock') &&
      present('AGENTS.md') &&
      ['.agents/base', '.agents/tools.json', '.agents/manifest.json'].some(present))
  )
    reject('legacy-workspace-root', 'Workspace installation evidence at ' + root);
}

export function inspectStandaloneRoot(root: string): InstallRootInspection {
  const result = inspectInstallRootOwnership(root);
  if (result.status === 'inspected') {
    try {
      checkLegacy(result.snapshot);
    } catch (e) {
      return refusal(e);
    }
  }
  return result;
}
function transition(r: InstallRootRequest, m: InstallRootMarker | null): Operation {
  if (!isOwner(r.owner) || !isId(r.operationId)) reject('operation-conflict', 'Expected an owner and operation ID');
  if (m && m.state !== 'active') {
    if (
      r.mode === 'recover' &&
      r.operationId === m.operationId &&
      r.owner === (m.state === 'handoff' ? m.from : m.owner)
    )
      return m;
    reject('operation-conflict', 'Only the original owner can recover this operation with its recorded ID');
  }
  if (m && m.owner !== r.owner) reject('owner-conflict', 'Install root belongs to ' + m.owner);
  if (r.mode === 'write') return { state: 'pending', owner: r.owner, operationId: r.operationId };
  if (r.mode === 'handoff' && m && isOwner(r.to) && r.to !== r.owner)
    return { state: 'handoff', from: r.owner, to: r.to, operationId: r.operationId };
  reject('operation-conflict', 'Expected a matching operation or an active owner for handoff');
}
function publish(s: InstallRootSnapshot, op: Operation | null, restoredBytes?: Buffer) {
  const file = path.join(s.root, OWNER_MARKER);
  if (!op) {
    unlinkSync(file);
    return;
  }
  const marker: InstallRootMarker = { version: 1, root: s.root, rootIdentity: s.rootIdentity, ...op };
  const temp = path.join(s.root, OWNER_LOCK, randomUUID());
  const mode = (regular(file)?.mode ?? 0o600) & 0o7777;
  writeFileSync(temp, restoredBytes ?? JSON.stringify(marker, null, 2) + '\n', { flag: 'wx', mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}
export async function withInstallRootOwnership<T>(
  request: InstallRootRequest,
  prepare: (snapshot: Readonly<InstallRootSnapshot>) => InstallRootPreparation<T> | Promise<InstallRootPreparation<T>>,
): Promise<InstallRootOutcome<T> | InstallRootRefusal> {
  const r = { ...request };
  let created: { path: string; identity: Identity } | undefined;
  let unfinished = false;
  let result: InstallRootRefusal | InstallRootOutcome<T>;
  try {
    const initial = inspect(r.root);
    if (r.owner === 'standalone') checkLegacy(initial);
    const dir = path.join(initial.root, '.agents');
    try {
      mkdirSync(dir, { mode: 0o700 });
      created = { path: dir, identity: physicalIdentity(dir) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const lock = path.join(initial.root, OWNER_LOCK);
    let held: Identity | undefined;
    const parent = physicalIdentity(dir);
    const check = () => {
      const s = inspect(r.root);
      if (
        s.root !== initial.root ||
        s.rootIdentity.dev !== initial.rootIdentity.dev ||
        s.rootIdentity.ino !== initial.rootIdentity.ino ||
        !isDeepStrictEqual(physicalIdentity(dir), parent) ||
        (held && !isDeepStrictEqual(physicalIdentity(lock), held))
      )
        reject('unsafe-root', 'Install directory changed');
      return s;
    };
    check();
    result = await withDirLockAsync<InstallRootOutcome<T>>(
      lock,
      async () => {
        held = physicalIdentity(lock);
        const current = check();
        if (r.owner === 'standalone') checkLegacy(current);
        const op = transition(r, current.marker);
        const previousBytes =
          current.marker && r.mode !== 'recover' ? readFileSync(path.join(current.root, OWNER_MARKER)) : undefined;
        const preparation = await prepare(structuredClone(current));
        if (preparation.status !== 'prepared') reject('operation-conflict', preparation.reason);
        if (!isDeepStrictEqual(check().marker, current.marker))
          reject('operation-conflict', 'Install marker changed during preparation');
        if (r.owner === 'standalone') checkLegacy(current);
        if (r.mode !== 'recover') publish(current, op);
        unfinished = true;
        const expected = { version: 1, root: current.root, rootIdentity: current.rootIdentity, ...op };
        if (!isDeepStrictEqual(check().marker, expected)) throw new Error('Cannot confirm pending install marker');
        const outcome = await preparation.apply();
        if (!isDeepStrictEqual(check().marker, expected)) throw new Error('Install marker changed during apply');
        if (outcome.status === 'unresolved') return outcome;
        if (outcome.status === 'committed') {
          if (outcome.releaseOwnership !== undefined && outcome.releaseOwnership !== true)
            throw new Error('Unconfirmed ownership release');
          if (outcome.releaseOwnership && op.state === 'handoff')
            throw new Error('Handoff requires a confirmed recipient');
          publish(
            current,
            outcome.releaseOwnership ? null : { state: 'active', owner: op.state === 'handoff' ? op.to : r.owner },
          );
        } else if (outcome.status === 'rolled-back' && ['absent', 'active'].includes(outcome.restore)) {
          if (
            (r.mode !== 'recover' && (current.marker === null) !== (outcome.restore === 'absent')) ||
            (op.state === 'handoff' && outcome.restore === 'absent')
          )
            throw new Error('Rollback contradicts previous ownership');
          publish(current, outcome.restore === 'absent' ? null : { state: 'active', owner: r.owner }, previousBytes);
        } else throw new Error('Unconfirmed install outcome');
        return outcome;
      },
      {
        requireRelease: true,
        onBusy: () => new OwnershipError('busy', 'Install owner lock is held'),
        onMissing: () => new OwnershipError('unsafe-root', 'Install directory disappeared'),
      },
    );
  } catch (e) {
    result = unfinished ? { status: 'unresolved', reason: message(e) } : refusal(e);
  }
  if (created) {
    try {
      if (isDeepStrictEqual(physicalIdentity(created.path), created.identity)) rmdirSync(created.path);
    } catch (e) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code!))
        return unfinished ? { status: 'unresolved', reason: message(e) } : refusal(e);
    }
  }
  return result;
}
