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
import { openInstallDirectory, type DirectoryIdentity as Identity } from './install-directory.js';
import type { InstallStage, InstallStaging } from './install-files.js';
import { lockHolder, LockReclamationError, withDirLockAsync } from '../dist/fs/lock.js';

export type InstallRootOwner = 'workspace' | 'standalone';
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
export const OWNER_PREVIOUS = '.agents/promptobus-install-owner.previous.json';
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
type InFlight = Exclude<Operation, { state: 'active' }>;
function transition(r: InstallRootRequest, m: InstallRootMarker | null): InFlight {
  if (!isOwner(r.owner) || !isId(r.operationId)) reject('operation-conflict', 'Expected an owner and operation ID');
  if (m && m.state !== 'active') {
    if (
      r.mode === 'recover' &&
      r.operationId === m.operationId &&
      r.owner === (m.state === 'handoff' ? m.from : m.owner)
    )
      return m.state === 'pending'
        ? { state: 'pending', owner: m.owner, operationId: m.operationId }
        : { state: 'handoff', from: m.from, to: m.to, operationId: m.operationId };
    reject('operation-conflict', 'Only the original owner can recover this operation with its recorded ID');
  }
  if (m && m.owner !== r.owner) reject('owner-conflict', 'Install root belongs to ' + m.owner);
  if (r.mode === 'write') return { state: 'pending', owner: r.owner, operationId: r.operationId };
  if (r.mode === 'handoff' && m && isOwner(r.to) && r.to !== r.owner)
    return { state: 'handoff', from: r.owner, to: r.to, operationId: r.operationId };
  reject('operation-conflict', 'Expected a matching operation or an active owner for handoff');
}
function replaceFile(lock: string, file: string, bytes: Buffer | string, mode: number) {
  const temp = path.join(lock, randomUUID());
  writeFileSync(temp, bytes, { flag: 'wx', mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}
type Previous = { bytes: string; mode: number } | null;
type Terminal = { action: 'active' | 'release' | 'rollback'; mode: number };
type Journal = {
  version: 1;
  root: string;
  rootIdentity: Identity;
  parent: Identity;
  createdParent: boolean;
  operation: InFlight;
  previous: Previous;
  stage?: InstallStage;
  terminal?: Terminal;
};
function readJournal(file: string, s: InstallRootSnapshot, parent: Identity): Journal | null {
  if (!regular(file)) return null;
  const j = JSON.parse(readFileSync(file, 'utf8')) as Journal;
  if (
    !j ||
    j.version !== 1 ||
    j.root !== s.root ||
    !isDeepStrictEqual(j.rootIdentity, s.rootIdentity) ||
    !isDeepStrictEqual(j.parent, parent) ||
    typeof j.createdParent !== 'boolean' ||
    !j.operation ||
    !(
      (j.operation.state === 'pending' && isOwner(j.operation.owner)) ||
      (j.operation.state === 'handoff' &&
        isOwner(j.operation.from) &&
        isOwner(j.operation.to) &&
        j.operation.from !== j.operation.to)
    ) ||
    (j.operation.state === 'handoff' && !j.previous) ||
    !isId(j.operation.operationId)
  )
    reject('operation-conflict', 'Unconfirmed install recovery journal');
  if (j.previous !== null) {
    const p = j.previous;
    if (!p || typeof p.bytes !== 'string' || !Number.isInteger(p.mode) || p.mode < 0 || p.mode > 0o7777)
      reject('operation-conflict', 'Invalid previous marker evidence');
    const bytes = Buffer.from(p.bytes, 'base64');
    const owner = j.operation.state === 'handoff' ? j.operation.from : j.operation.owner;
    if (
      bytes.toString('base64') !== p.bytes ||
      !isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), {
        version: 1,
        root: s.root,
        rootIdentity: s.rootIdentity,
        state: 'active',
        owner,
      })
    )
      reject('operation-conflict', 'Invalid previous owner marker');
  }
  return j;
}
function markerFile(file: string): Previous {
  const stat = regular(file);
  return stat ? { bytes: readFileSync(file).toString('base64'), mode: stat.mode & 0o7777 } : null;
}
function terminalMarker(j: Journal, terminal: Terminal): Previous {
  if (j.stage || !Number.isInteger(terminal.mode) || terminal.mode < 0 || terminal.mode > 0o7777)
    reject('operation-conflict', 'Invalid terminal install journal');
  if (terminal.action === 'rollback') return j.previous;
  if (terminal.action === 'release' && j.operation.state === 'pending') return null;
  if (terminal.action !== 'active') reject('operation-conflict', 'Invalid terminal install action');
  const owner = j.operation.state === 'handoff' ? j.operation.to : j.operation.owner;
  const active = { version: 1, root: j.root, rootIdentity: j.rootIdentity, state: 'active', owner };
  return { bytes: Buffer.from(JSON.stringify(active, null, 2) + '\n').toString('base64'), mode: terminal.mode };
}
function publishTerminal(lock: string, file: string, marker: Previous) {
  if (marker) replaceFile(lock, file, Buffer.from(marker.bytes, 'base64'), marker.mode);
  else unlinkSync(file);
}
function bindDirectory(file: string, expected: Identity) {
  try {
    return openInstallDirectory(file, expected);
  } catch (e) {
    return reject('unsafe-root', message(e));
  }
}
function checkWriter(r: InstallRootRequest, s: InstallRootSnapshot) {
  if (r.owner !== 'standalone') return;
  if (r.mode === 'recover' && s.marker?.state === 'handoff') {
    transition(r, s.marker);
    return;
  }
  checkLegacy(s);
}
export async function withInstallRootOwnership<T>(
  request: InstallRootRequest,
  prepare: (snapshot: Readonly<InstallRootSnapshot>) => InstallRootPreparation<T> | Promise<InstallRootPreparation<T>>,
): Promise<InstallRootOutcome<T> | InstallRootRefusal> {
  return runInstallTransaction(request, async (snapshot) => {
    const plan = await prepare(snapshot);
    return plan.status === 'prepared' ? { status: 'prepared', apply: () => plan.apply() } : plan;
  });
}

type InstallApply = InstallStaging & { check: () => void };
type Preparation<T> =
  | { status: 'prepared'; apply: (held: InstallApply) => InstallRootOutcome<T> | Promise<InstallRootOutcome<T>> }
  | { status: 'refused'; reason: string };

export async function runInstallTransaction<T>(
  request: InstallRootRequest,
  prepare: (snapshot: Readonly<InstallRootSnapshot>) => Preparation<T> | Promise<Preparation<T>>,
  standalone?: {
    value: T;
    matchesCommitted: (operationId: string) => boolean;
    recoverStage: (held: InstallStaging) => void;
  },
): Promise<InstallRootOutcome<T> | InstallRootRefusal> {
  const r = { ...request };
  let created: { path: string; identity: Identity } | undefined;
  let unfinished = false;
  let finalized: InstallRootOutcome<T> | undefined;
  const handles: ReturnType<typeof openInstallDirectory>[] = [];
  let result: InstallRootRefusal | InstallRootOutcome<T>;
  try {
    const initial = inspect(r.root);
    checkWriter(r, initial);
    const rootHandle = bindDirectory(initial.root, initial.rootIdentity);
    handles.push(rootHandle);
    const dir = path.join(rootHandle.address, '.agents');
    const existing = directory(dir);
    if (!existing) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        created = { path: dir, identity: physicalIdentity(dir) };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    const parent = existing ? { dev: String(existing.dev), ino: String(existing.ino) } : physicalIdentity(dir);
    const parentHandle = bindDirectory(dir, parent);
    handles.push(parentHandle);
    const child = (rel: string) => path.join(parentHandle.address, path.basename(rel));
    const lock = child(OWNER_LOCK),
      file = child(OWNER_MARKER),
      backup = child(OWNER_PREVIOUS);
    let held: { identity: Identity; nonce: string } | undefined;
    const check = () => {
      const s = inspect(r.root);
      const holder = held && lockHolder(lock);
      if (
        s.root !== initial.root ||
        s.rootIdentity.dev !== initial.rootIdentity.dev ||
        s.rootIdentity.ino !== initial.rootIdentity.ino ||
        !isDeepStrictEqual(physicalIdentity(dir), parent) ||
        (held &&
          (!isDeepStrictEqual(physicalIdentity(lock), held.identity) ||
            holder?.nonce !== held.nonce ||
            holder.pid !== process.pid))
      )
        reject('unsafe-root', 'Install directory changed');
      return s;
    };
    check();
    result = await withDirLockAsync<InstallRootOutcome<T>>(
      lock,
      async (nonce) => {
        held = { identity: physicalIdentity(lock), nonce };
        const current = check();
        checkWriter(r, current);
        let journal = readJournal(backup, current, parent);
        if (journal?.terminal) {
          const terminal = journal.terminal;
          const destination = terminalMarker(journal, terminal);
          const origin = journal.operation.state === 'handoff' ? journal.operation.from : journal.operation.owner;
          const duplicate =
            r.operationId === journal.operation.operationId &&
            r.owner === origin &&
            (r.mode === 'recover' ||
              (r.mode === 'write' && journal.operation.state === 'pending') ||
              (r.mode === 'handoff' && journal.operation.state === 'handoff' && r.to === journal.operation.to));
          const inFlight = current.marker && current.marker.state !== 'active';
          if (r.mode === 'recover' && !inFlight)
            reject('operation-conflict', 'Recovery requires an unfinished operation');
          const same =
            duplicate ||
            (!inFlight &&
              terminal.action !== 'rollback' &&
              r.mode === 'write' &&
              origin === r.owner &&
              journal.operation.state === 'pending' &&
              standalone?.matchesCommitted(journal.operation.operationId));
          if (inFlight) {
            if (!same || r.mode !== 'recover' || !isDeepStrictEqual(transition(r, current.marker), journal.operation))
              reject('operation-conflict', 'Only the original operation can finish marker publication');
            unfinished = true;
            publishTerminal(lock, file, destination);
          } else if (!isDeepStrictEqual(markerFile(file), destination))
            reject('operation-conflict', 'Terminal install marker changed before cleanup');
          else if (!same) transition(r, current.marker);
          if (same && terminal.action === 'rollback')
            finalized = {
              status: 'rolled-back',
              restore: destination ? 'active' : 'absent',
              reason: 'Previous rollback confirmed',
            };
          else if (same && standalone)
            finalized = {
              status: 'committed',
              value: standalone.value,
              ...(destination ? {} : { releaseOwnership: true }),
            };
          if (journal.createdParent) created = { path: dir, identity: parent };
          unlinkSync(backup);
          journal = null;
          unfinished = false;
          if (finalized) return finalized;
          if (same)
            reject('operation-conflict', 'Operation already committed; callback result is unavailable after restart');
        }
        const op = transition(r, current.marker);
        const previous = r.mode !== 'recover' ? markerFile(file) : null;
        const expected = { version: 1, root: current.root, rootIdentity: current.rootIdentity, ...op };
        if (r.mode === 'recover' && journal && !isDeepStrictEqual(op, journal.operation))
          reject('operation-conflict', 'Recovery journal belongs to another operation');
        if (r.mode !== 'recover' && journal) {
          if (
            !isDeepStrictEqual(journal.operation, op) ||
            !isDeepStrictEqual(journal.previous, previous) ||
            journal.stage
          )
            reject('operation-conflict', 'Existing install journal does not confirm this operation');
          if (journal.createdParent) created = { path: dir, identity: parent };
        }
        const checkPending = () => {
          if (
            !isDeepStrictEqual(check().marker, expected) ||
            !isDeepStrictEqual(readJournal(backup, current, parent), journal)
          )
            throw new Error('Install recovery evidence changed during apply');
        };
        const heldInstall: InstallApply = {
          check: checkPending,
          stage: () => journal?.stage,
          record: (stage) => {
            checkPending();
            if (!journal) throw new Error('Missing install journal for staged output');
            const next = { ...journal };
            if (stage) next.stage = stage;
            else delete next.stage;
            replaceFile(lock, backup, JSON.stringify(next), 0o600);
            journal = next;
          },
        };
        if (r.mode === 'recover' && journal?.stage?.publication && standalone) {
          checkPending();
          unfinished = true;
          standalone.recoverStage(heldInstall);
        }
        const preparation = await prepare(structuredClone(current));
        if (preparation.status !== 'prepared') reject('operation-conflict', preparation.reason);
        if (
          !isDeepStrictEqual(check().marker, current.marker) ||
          (previous &&
            (previous.mode !== (regular(file)!.mode & 0o7777) ||
              previous.bytes !== readFileSync(file).toString('base64'))) ||
          !isDeepStrictEqual(readJournal(backup, current, parent), journal)
        )
          reject('operation-conflict', 'Install marker changed during preparation');
        checkWriter(r, current);
        const mode = (regular(file)?.mode ?? 0o600) & 0o7777;
        if (r.mode !== 'recover') {
          journal ??= {
            version: 1,
            root: current.root,
            rootIdentity: current.rootIdentity,
            parent,
            createdParent: !!created,
            operation: op,
            previous,
          };
          replaceFile(lock, backup, JSON.stringify(journal), 0o600);
          try {
            replaceFile(lock, file, JSON.stringify(expected, null, 2) + '\n', mode);
          } catch (e) {
            if (isDeepStrictEqual(check().marker, current.marker)) unlinkSync(backup);
            else unfinished = true;
            throw e;
          }
        } else if (journal?.createdParent) created = { path: dir, identity: parent };
        unfinished = true;
        checkPending();
        const outcome = await preparation.apply(heldInstall);
        checkPending();
        if (outcome.status === 'unresolved') return outcome;
        if (journal?.stage) throw new Error('Unconfirmed staged install output');
        let action: Terminal['action'];
        if (outcome.status === 'committed') {
          if (outcome.releaseOwnership !== undefined && outcome.releaseOwnership !== true)
            throw new Error('Unconfirmed ownership release');
          if (outcome.releaseOwnership && op.state === 'handoff')
            throw new Error('Handoff requires a confirmed recipient');
          action = outcome.releaseOwnership ? 'release' : 'active';
        } else if (outcome.status === 'rolled-back' && ['absent', 'active'].includes(outcome.restore)) {
          if (
            (journal?.previous ? 'active' : 'absent') !== outcome.restore ||
            (op.state === 'handoff' && outcome.restore === 'absent')
          )
            throw new Error('Rollback contradicts previous ownership');
          action = 'rollback';
        } else throw new Error('Unconfirmed install outcome');
        journal = {
          ...(journal ?? {
            version: 1,
            root: current.root,
            rootIdentity: current.rootIdentity,
            parent,
            createdParent: !!created,
            operation: op,
            previous,
          }),
          terminal: { action, mode },
        };
        const target = terminalMarker(journal, journal.terminal!);
        replaceFile(lock, backup, JSON.stringify(journal), 0o600);
        publishTerminal(lock, file, target);
        finalized = outcome;
        unlinkSync(backup);
        return outcome;
      },
      {
        requireRelease: true,
        beforeAsyncAttempt: check,
        onBusy: () => new OwnershipError('busy', 'Install owner lock is held'),
        onMissing: () => new OwnershipError('unsafe-root', 'Install directory disappeared'),
      },
    );
  } catch (e) {
    if (finalized) process.emitWarning('Install outcome recorded; cleanup failed: ' + message(e));
    result = finalized ?? (unfinished ? { status: 'unresolved', reason: message(e) } : refusal(e));
  }
  if (created) {
    try {
      if (isDeepStrictEqual(physicalIdentity(created.path), created.identity)) rmdirSync(created.path);
    } catch (e) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code!)) {
        if (finalized) process.emitWarning('Install outcome recorded; directory cleanup failed: ' + message(e));
        else result = unfinished ? { status: 'unresolved', reason: message(e) } : refusal(e);
      }
    }
  }
  for (const handle of handles.reverse()) {
    try {
      handle.close();
    } catch (e) {
      process.emitWarning('Install directory handle cleanup failed: ' + message(e));
    }
  }
  return result;
}
