import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  addrDir,
  addressOf,
  canonicalPath,
  GateError,
  ORCHESTRATOR,
  participantOf,
  readTask,
  rootAddressOf,
  sameStoreHome,
  upsertParticipant,
  withTaskLock,
} from './store.js';
import { deliveredContextState, type Selection } from './native-participant-context.js';
import { ownerOf, reservesLaunchId, sessionIdOf } from '../dist/index.js';

import type { CapabilitiesSnapshot, Participant, Task, NativeRecord, NativeStopProof } from '../dist/index.js';
import { libOpenParticipant } from './driver-runtime.js';
import type { LibDriver, LibRegistry } from './driver-runtime.js';

let nativeRegistry: LibRegistry | undefined;
const proofOwners = new Map<string, LibDriver>();
export function bindNativeRegistry(registry: LibRegistry) {
  if (nativeRegistry && registry !== nativeRegistry) throw new GateError('Native registry already bound');
  if (nativeRegistry) return;
  nativeRegistry = registry;
  for (const [id, driver] of Object.entries(registry.drivers)) if (driver.nativeProof) proofOwners.set(id, driver);
}

type NativeLaunchView = Pick<Participant, 'harness' | 'sessionRef' | 'metadata'> & Partial<Pick<Participant, 'id'>>;
export type { NativeRecord, NativeStopProof } from '../dist/index.js';
interface NativeIdleOptions {
  registry?: LibRegistry;
  taskLocked?: boolean;
  sessionDead?: ((participant: Participant) => boolean) | null;
}

declare const NATIVE_BRAND: unique symbol;
const native = <
  T extends { harness?: unknown; capabilities?: CapabilitiesSnapshot | null; metadata?: Record<string, unknown> },
>(
  p: T | null | undefined,
): p is NonNullable<T> & { readonly [NATIVE_BRAND]: true } =>
  (typeof p?.harness === 'string' && proofOwners.has(p.harness)) ||
  p?.capabilities?.launchReservation === true ||
  (typeof p?.metadata?.nativeLaunchId === 'string' && Boolean(p.metadata.nativeLaunchId));
const refuse: (address: unknown) => never = (address) => {
  throw new GateError(
    'participant ' +
      address +
      ': native work is active or unresolved; confirm Stop before done or recovery. ' +
      'A session its own harness already reports dead is retired with abandon: the journal names the missing receipt and does not gain a Stop receipt.',
  );
};
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const binding = (p: Participant | null | undefined) => [
  p?.harness,
  p?.sessionRef,
  p?.metadata?.nativeLaunchId,
  p?.metadata?.sessionId,
];

export function sameLaunch(current: NativeLaunchView, expected: NativeLaunchView) {
  return (
    current.harness === expected.harness &&
    current.sessionRef === expected.sessionRef &&
    ['driverLaunchId', 'nativeLaunchId', 'reviewLaunchId', 'launchToken'].every(
      (key) => current.metadata[key] === expected.metadata[key],
    )
  );
}

export function sameSession(current: NativeLaunchView, expected: NativeLaunchView) {
  return ['sessionId', 'session', 'sessionRecord'].every((key) => current.metadata[key] === expected.metadata[key]);
}

export function requireCurrentNativeLaunch(
  current: NativeLaunchView | null | undefined,
  expected: NativeLaunchView | null | undefined,
) {
  if (!native(current) && !native(expected) && !current?.metadata?.nativeLaunchId && !current?.metadata?.nativeStop)
    return;
  if (
    !native(current) ||
    !native(expected) ||
    current.harness !== expected.harness ||
    current.sessionRef !== expected.sessionRef ||
    typeof expected.metadata?.nativeLaunchId !== 'string' ||
    !expected.metadata.nativeLaunchId ||
    current.metadata.nativeLaunchId !== expected.metadata.nativeLaunchId ||
    current.metadata.nativeStop ||
    current.metadata.nativeUnlaunched
  )
    refuse(current?.id ?? expected?.id);
}
function proofAdapter(p: Participant, registry = nativeRegistry) {
  if (!registry || !Object.hasOwn(registry.drivers, p.harness)) refuse(p.id);
  const driver = registry.drivers[p.harness];
  if (driver.id !== p.harness) refuse(p.id);
  const adapter = driver.nativeProof;
  if (proofOwners.has(p.harness) && !adapter) refuse(p.id);
  return adapter;
}

function terminalProof(
  home: string | undefined,
  task: string,
  address: string | null,
  participant: Participant,
  proof: NativeStopProof | null | undefined,
  env: NodeJS.ProcessEnv,
  subject = participant.id,
  adapter: LibDriver['nativeProof'],
) {
  const { nativeLaunchId, nativePendingLaunchId, nativeUnlaunched, sessionId } = participant.metadata;
  if (nativePendingLaunchId || typeof nativeLaunchId !== 'string' || !nativeLaunchId) refuse(subject);
  const ref = participant.sessionRef;
  if (nativeUnlaunched === nativeLaunchId) {
    if (adapter && (!ref || adapter.hasRecord(ref, env))) refuse(subject);
    return;
  }
  if (
    !proof ||
    !ref ||
    proof.launchId !== nativeLaunchId ||
    proof.ref !== ref ||
    !sameStoreHome(proof.home, home) ||
    proof.task !== task ||
    proof.address !== address ||
    proof.threadId !== sessionId
  )
    refuse(subject);
  try {
    if (
      (adapter && (adapter.hasRecord(ref, env) || adapter.confirmed(proof, env) !== true)) ||
      hash(proof.receiptFile) !== proof.sha256
    )
      refuse(subject);
  } catch {
    refuse(subject);
  }
}

function linkedTeamlead(
  home: string,
  child: Task,
  record: NativeRecord,
  { allowClosedClaim = false, subject = record.address }: { allowClosedClaim?: boolean; subject?: string | null } = {},
) {
  const parent = readTask(home, child.parent!);
  const leads = parent.participants.filter((p) => p.role === 'teamlead' && p.metadata.childTask === child.id);
  const owner = participantOf(child, ORCHESTRATOR),
    lead = leads[0];
  if (
    parent.parent !== undefined ||
    child.parent !== parent.id ||
    leads.length !== 1 ||
    !native(lead) ||
    !proofAdapter(lead) ||
    lead.mode !== 'managed' ||
    !native(owner) ||
    owner.harness !== lead.harness ||
    owner.mode !== 'attached' ||
    child.owner !== owner.id ||
    (owner.metadata.owner !== record.threadId && !(allowClosedClaim && child.status === 'done')) ||
    record.address !== ORCHESTRATOR ||
    record.task !== child.id ||
    [lead, owner].some(
      (p) =>
        p.sessionRef !== record.ref ||
        p.metadata.sessionId !== record.threadId ||
        (p.metadata.nativeLaunchId && p.metadata.nativeLaunchId !== record.launchId),
    )
  )
    refuse(subject);
  return { parent, lead, owner };
}

export function withNativeStopLocks<T>(
  record: NativeRecord,
  fn: () => T,
  { deadlineAt, adapter }: { deadlineAt?: number; adapter: NonNullable<LibDriver['nativeProof']> },
): T {
  const options = () => (deadlineAt === undefined ? {} : { waitMs: Math.max(0, deadlineAt - Date.now()) });
  const session = () => adapter.withSessionLaunch(record.ref, process.env, fn, options());
  if (!record.home || !record.task) return session();
  const parent = record.address === ORCHESTRATOR ? readTask(record.home!, record.task!).parent : undefined;
  const task = () =>
    withTaskLock(
      record.home!,
      record.task!,
      () => {
        if (record.address === ORCHESTRATOR && readTask(record.home!, record.task!).parent !== parent)
          refuse(record.address);
        return session();
      },
      options(),
    );
  return parent === undefined ? task() : withTaskLock(record.home, parent, task, options());
}

// Not a Stop receipt. Close may use it only while `sessionDead` still says the harness
// reports that session dead; a later live holder is unresolved again.
export function abandonmentAllowsClose(participant: Participant | null | undefined, sessionDead: boolean) {
  const mark = participant?.metadata?.abandoned as Record<string, unknown> | null | undefined;
  if (!mark || typeof mark !== 'object' || Array.isArray(mark)) return false;
  if (typeof mark.at !== 'string' || !mark.at.trim()) return false;
  if (typeof mark.by !== 'string' || !mark.by.trim()) return false;
  if (
    !Array.isArray(mark.unknown) ||
    !mark.unknown.length ||
    mark.unknown.some((item) => typeof item !== 'string' || !item.trim())
  )
    return false;
  if (!mark.unknown.includes('stop-receipt')) return false;
  return sessionDead === true;
}

export function requireNativeTerminal(
  home: string | undefined,
  meta: Pick<Task, 'id' | 'parent'>,
  participant: Participant,
  env = process.env,
  {
    taskLocked = false,
    onVerified,
    lockWaitMs,
    registry,
  }: { registry?: LibRegistry; taskLocked?: boolean; onVerified?: () => void; lockWaitMs?: number } = {},
) {
  const proof = participant.metadata.nativeStop as NativeStopProof | null | undefined;
  const subject =
    participant.role === 'teamlead'
      ? addressOf(participant) + ' (child task ' + participant.metadata.childTask + ')'
      : participant.id;
  const adapter = proofAdapter(participant, registry);
  if (!proof?.alias) {
    terminalProof(home, meta.id, addressOf(participant), participant, proof, env, subject, adapter);
    if (!adapter && participant.role === ORCHESTRATOR && participant.mode === 'managed') {
      const root = (registry ?? nativeRegistry)?.drivers[participant.harness]?.managedRoot;
      try {
        if (!proof || root?.confirmStop?.(proof, participant, env) !== true) refuse(subject);
      } catch {
        refuse(subject);
      }
    }
    return onVerified?.();
  }
  if (
    !adapter ||
    participant.role !== 'teamlead' ||
    meta.parent !== undefined ||
    proof.alias.task !== meta.id ||
    proof.alias.address !== addressOf(participant) ||
    Object.keys(proof.alias).length !== 2 ||
    typeof proof.task !== 'string' ||
    proof.task !== participant.metadata.childTask
  )
    refuse(subject);
  const inspect = () =>
    withTaskLock(
      home!,
      proof.task!,
      () =>
        adapter.withSessionLaunch(
          participant.sessionRef!,
          env,
          () => {
            const current = participantOf(readTask(home!, meta.id), addressOf(participant));
            const { alias, ...original } = proof;
            const { parent, lead, owner } = linkedTeamlead(home!, readTask(home!, proof.task!), original, {
              allowClosedClaim: true,
              subject,
            });
            if (
              parent.id !== meta.id ||
              lead.id !== participant.id ||
              JSON.stringify(binding(current)) !== JSON.stringify(binding(participant)) ||
              !isDeepStrictEqual(current!.metadata.nativeStop, proof) ||
              !isDeepStrictEqual(owner.metadata.nativeStop, original)
            )
              refuse(subject);
            terminalProof(home, proof.task!, ORCHESTRATOR, current!, original, env, subject, adapter);
            onVerified?.();
          },
          { waitMs: lockWaitMs },
        ),
      { waitMs: lockWaitMs },
    );
  return taskLocked ? inspect() : withTaskLock(home!, meta.id, inspect);
}

/** The caller holds the parent and child task locks, in that order. */
export function requireNativeRootRoute(home: string, child: Task, route: Participant, env = process.env) {
  const childOwner = participantOf(child, ORCHESTRATOR);
  const proof = childOwner?.metadata.nativeStop as NativeStopProof | undefined;
  if (
    !child.parent ||
    !proof ||
    route.role !== 'root' ||
    route.harness !== 'unknown' ||
    route.mode !== 'attached' ||
    route.sessionRef ||
    sessionIdOf(route) ||
    [
      'owner',
      'session',
      'sessionId',
      'sessionRef',
      'sessionRecord',
      'nativeLaunchId',
      'nativeStop',
      'nativePendingLaunchId',
      'nativeUnlaunched',
    ].some((key) => route.metadata[key] !== undefined && route.metadata[key] !== null) ||
    child.participants.filter((p) => p.role === 'root').length !== 1
  )
    refuse(route.id);
  const { parent, lead } = linkedTeamlead(home, child, proof, { allowClosedClaim: true, subject: route.id });
  const owner = participantOf(parent, ORCHESTRATOR);
  if (
    !(lead.metadata.nativeStop as NativeStopProof | undefined)?.alias ||
    lead.metadata.nativeUnlaunched === lead.metadata.nativeLaunchId ||
    parent.adapter?.bb ||
    route.metadata.rootTask !== parent.id ||
    addressOf(route) !== rootAddressOf(parent) ||
    route.id !== addrDir(rootAddressOf(parent)) ||
    !native(owner) ||
    owner.mode !== 'managed' ||
    parent.owner !== owner.id ||
    !ownerOf(owner) ||
    ownerOf(owner) !== sessionIdOf(owner) ||
    !owner.metadata.nativeStop ||
    owner.metadata.nativeUnlaunched === owner.metadata.nativeLaunchId
  )
    refuse(route.id);
  requireNativeIdle(home, parent, ORCHESTRATOR, { taskLocked: true });
  requireNativeTerminal(home, parent, lead, env, { taskLocked: true });
}

export function withVerifiedManagedNativeStop(
  home: string,
  proof: { task: string; address: string; ref: string; launchId: string; record: string },
  env: NodeJS.ProcessEnv,
  onVerified: (participant: Participant) => boolean,
) {
  return withTaskLock(
    home,
    proof.task,
    () => {
      const task = readTask(home, proof.task),
        participant = participantOf(task, proof.address);
      if (!participant) return false;
      const adapter = proofAdapter(participant);
      if (!adapter) return false;
      const nativeRecord = canonicalPath(adapter.sessionFile(proof.ref, env));
      const terminal = participant.metadata.nativeStop as NativeStopProof | null | undefined;
      if (
        task.status !== 'active' ||
        participant.sessionRef !== proof.ref ||
        participant.metadata.sessionRecord !== proof.record ||
        participant.metadata.nativeLaunchId !== proof.launchId ||
        participant.metadata.nativeUnlaunched === proof.launchId ||
        !terminal ||
        (!terminal.alias && nativeRecord !== canonicalPath(proof.record))
      )
        return false;
      let retired = false;
      const verified = () => {
        if (terminal.alias) {
          if (typeof terminal.task !== 'string') return;
          const owner = participantOf(readTask(home, terminal.task), ORCHESTRATOR);
          if (
            typeof owner?.metadata.sessionRecord !== 'string' ||
            canonicalPath(owner.metadata.sessionRecord) !== nativeRecord
          )
            return;
        }
        retired = onVerified(participant);
      };
      const verify = () =>
        requireNativeTerminal(home, task, participant, env, { taskLocked: true, onVerified: verified, lockWaitMs: 0 });
      if (terminal.alias) verify();
      else adapter.withSessionLaunch(proof.ref, env, verify, { waitMs: 0 });
      return retired;
    },
    { waitMs: 0 },
  );
}

export function requireNativeIdle(
  home: string,
  meta: Task,
  address: string | null = null,
  { taskLocked = false, sessionDead = null, registry = nativeRegistry }: NativeIdleOptions = {},
) {
  const dead = (participant: Participant) => typeof sessionDead === 'function' && sessionDead(participant) === true;
  for (const p of meta.participants) {
    if (address && addressOf(p) !== address) continue;
    if (meta.parent && p.role === 'root' && p.harness !== 'unknown') refuse(p.id);
    if (!native(p)) continue;
    const adapter = proofAdapter(p, registry);
    if (p.metadata.nativePendingLaunchId) refuse(p.id);
    if (abandonmentAllowsClose(p, dead(p))) continue;
    if (p.mode === 'managed') {
      if (!p.sessionRef) refuse(p.id);
      const verify = () => requireNativeTerminal(home, meta, p, process.env, { taskLocked, registry });
      if (!adapter || (p.metadata.nativeStop as NativeStopProof | undefined)?.alias) verify();
      else adapter.withSessionLaunch(p.sessionRef, process.env, verify);
    } else if (p.sessionRef && adapter?.hasRecord(p.sessionRef, process.env)) refuse(p.id);
  }
  if (!registry) refuse(meta.id);
  // An inspection override cannot hide an owned record behind a legacy participant.
  const owners = new Set([...proofOwners.values(), ...Object.values(registry.drivers)]);
  for (const driver of owners) {
    const adapter = driver.nativeProof;
    if (!adapter) continue;
    for (const record of adapter.records()) {
      if (
        sameStoreHome(record.home, home) &&
        record.task === meta.id &&
        (!address || !record.address || record.address === address)
      ) {
        const covered =
          typeof record.address === 'string' &&
          meta.participants.some(
            (p) =>
              p.harness === driver.id &&
              p.sessionRef === record.ref &&
              addressOf(p) === record.address &&
              p.metadata.sessionId === record.threadId &&
              (!record.launchId || p.metadata.nativeLaunchId === record.launchId) &&
              abandonmentAllowsClose(p, dead(p)) &&
              adapter.deadHolderRecord(record),
          );
        if (!covered) refuse(record.address ?? record.ref);
      }
    }
  }
}

export function retainNativeStop(record: NativeRecord, receiptFile: string) {
  if (!record.home || !record.task || !record.address) return;
  const meta = readTask(record.home!, record.task!);
  const p = participantOf(meta, record.address);
  if (
    !native(p) ||
    p.sessionRef !== record.ref ||
    p.metadata.sessionId !== record.threadId ||
    (p.metadata.nativeLaunchId && p.metadata.nativeLaunchId !== record.launchId)
  )
    refuse(record.address);
  const nativeStop = {
    home: record.home,
    task: record.task,
    address: record.address,
    ref: record.ref,
    threadId: record.threadId,
    launchId: record.launchId,
    holderPid: record.holderPid,
    appPid: record.appPid,
    rawToolReceipts: record.rawToolReceipts,
    cwd: record.cwd,
    receiptFile,
    sha256: hash(receiptFile),
  };
  const linked =
    record.address === ORCHESTRATOR && meta.parent !== undefined ? linkedTeamlead(record.home, meta, record) : null;
  const aliasProof = linked
    ? { ...nativeStop, alias: { task: linked.parent.id, address: addressOf(linked.lead) } }
    : null;
  if (p.metadata.nativeStop && !isDeepStrictEqual(p.metadata.nativeStop, JSON.parse(JSON.stringify(nativeStop))))
    refuse(record.address);
  if (
    linked?.lead.metadata.nativeStop &&
    !isDeepStrictEqual(linked.lead.metadata.nativeStop, JSON.parse(JSON.stringify(aliasProof)))
  )
    refuse(linked.lead.id);
  upsertParticipant(record.home, record.task, {
    ...p,
    metadata: { ...p.metadata, nativeLaunchId: record.launchId, nativeStop },
  });
  if (linked) {
    const { parent, lead } = linked;
    upsertParticipant(record.home, parent.id, {
      ...lead,
      metadata: { ...lead.metadata, nativeLaunchId: record.launchId, nativeStop: aliasProof },
    });
  }
}

export function reserveNativeParticipant(
  home: string,
  task: string,
  requested: Participant | ((task: Task) => Participant),
  expected: Participant | null | undefined,
  registry: LibRegistry,
) {
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task);
    if (meta.status !== 'active') throw new GateError('task ' + task + ' is closed');
    const participant = typeof requested === 'function' ? requested(meta) : requested;
    const current = participantOf(meta, addressOf(participant));
    const driver = registry.drivers[participant.harness];
    const reserves = driver ? reservesLaunchId(driver, participant.role) : native(participant);
    if (!reserves && !native(expected) && !native(current)) {
      if (!isDeepStrictEqual(current ?? null, expected ?? null))
        throw new GateError(
          `participant ${participant.id} changed while its lift was planned; no harness was launched`,
        );
      return libOpenParticipant(home, task, participant, registry, { assignment: true });
    }
    if (JSON.stringify(binding(current)) !== JSON.stringify(binding(expected))) refuse(participant.id);
    if (native(current)) requireNativeTerminal(home, meta, current, process.env, { registry });
    const launchId = reserves ? randomUUID() : null;
    const contextDelivery =
      launchId &&
      participant.metadata.contextDelivery &&
      typeof participant.metadata.contextDelivery === 'object' &&
      !Array.isArray(participant.metadata.contextDelivery)
        ? { ...(participant.metadata.contextDelivery as Record<string, unknown>), launchId }
        : undefined;
    const record = launchId
      ? {
          ...participant,
          metadata: {
            ...participant.metadata,
            nativeLaunchId: launchId,
            ...(contextDelivery ? { contextDelivery } : {}),
          },
        }
      : participant;
    return libOpenParticipant(home, task, record, registry, { assignment: true });
  });
}

export function persistNativeParticipant(
  home: string,
  task: string,
  reserved: Participant,
  metadata: Record<string, unknown>,
) {
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task),
      current = participantOf(meta, addressOf(reserved));
    if (
      meta.status !== 'active' ||
      !current ||
      current.harness !== reserved.harness ||
      current.sessionRef !== reserved.sessionRef ||
      current.metadata.nativeLaunchId !== reserved.metadata.nativeLaunchId ||
      current.metadata.nativeStop ||
      current.metadata.nativeUnlaunched
    )
      refuse(reserved.id);
    return upsertParticipant(home, task, { ...current, metadata: { ...current.metadata, ...metadata } });
  });
}

export function persistDriverParticipant(home: string, task: string, reserved: Participant, participant: Participant) {
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task),
      current = participantOf(meta, addressOf(participant));
    if (
      meta.status !== 'active' ||
      !current ||
      current.id !== reserved.id ||
      !sameLaunch(current, reserved) ||
      !sameLaunch(participant, reserved) ||
      ['sessionId', 'session', 'sessionRecord'].some(
        (key) =>
          current.metadata[key] !== reserved.metadata[key] && current.metadata[key] !== participant.metadata[key],
      ) ||
      native(current) ||
      current.metadata.nativeLaunchId ||
      current.metadata.nativeStop ||
      (participant.metadata.sessionRecord && current.metadata.sessionRecord !== participant.metadata.sessionRecord)
    )
      refuse(participant.id);
    return upsertParticipant(home, task, participant);
  });
}

export function persistReviewerSession(
  home: string,
  task: string,
  reserved: Participant,
  session: string | null | undefined,
  dead: boolean,
  sessionId?: string | null,
  delivery?: { selectedContext?: Selection; launchId?: string | null; sessionRecord?: string | null },
) {
  return withTaskLock(home, task, () => {
    const current = participantOf(readTask(home, task), addressOf(reserved));
    if (
      !current ||
      !reserved.metadata.reviewLaunchId ||
      current.metadata.reviewLaunchId !== reserved.metadata.reviewLaunchId ||
      current.metadata.revokedReviewLaunchId === reserved.metadata.reviewLaunchId ||
      current.harness !== reserved.harness ||
      current.sessionRef !== reserved.sessionRef ||
      (sessionId && current.metadata.sessionId && current.metadata.sessionId !== sessionId) ||
      (dead && current.metadata.assignmentAfterId !== reserved.metadata.assignmentAfterId)
    )
      throw new GateError(
        `reviewer ${reserved.id}: launch completion no longer matches the current session or assignment`,
      );
    const deliveryPatch =
      !dead && Boolean(session ?? sessionId) && delivery?.selectedContext
        ? deliveredContextState(delivery.selectedContext, {
            launchId:
              delivery.launchId ??
              (current.metadata.nativeLaunchId as string | undefined) ??
              (current.metadata.reviewLaunchId as string | undefined) ??
              null,
            sessionId: sessionId ?? session ?? null,
            sessionRecord: delivery.sessionRecord ?? (current.metadata.sessionRecord as string | undefined) ?? null,
          })
        : {};
    const fields = {
      session: session ?? current.metadata.session ?? null,
      ...(sessionId ? { sessionId } : {}),
      ...deliveryPatch,
    };
    if (native(reserved)) return persistNativeParticipant(home, task, reserved, { ...fields, pending: dead });
    const { pending: _pending, ...metadata } = current.metadata;
    return persistDriverParticipant(home, task, current, {
      ...current,
      metadata: { ...metadata, ...fields, ...(dead ? { pending: true } : {}) },
    });
  });
}

export function releaseNativeReservation(home: string, task: string, reserved: Participant, registry?: LibRegistry) {
  if (!native(reserved)) return;
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task),
      current = participantOf(meta, addressOf(reserved));
    if (
      meta.status !== 'active' ||
      !native(current) ||
      current.harness !== reserved.harness ||
      current.sessionRef !== reserved.sessionRef ||
      current.metadata.nativeLaunchId !== reserved.metadata.nativeLaunchId ||
      current.metadata.sessionId !== reserved.metadata.sessionId ||
      current.metadata.nativeStop
    )
      return;
    const markUnlaunched = () =>
      upsertParticipant(home, task, {
        ...current,
        metadata: { ...current.metadata, nativeUnlaunched: reserved.metadata.nativeLaunchId },
      });
    const adapter = proofAdapter(current, registry);
    if (!adapter) return markUnlaunched();
    return adapter.withSessionLaunch(current.sessionRef!, process.env, () => {
      if (adapter.hasRecord(current.sessionRef!, process.env)) return;
      return markUnlaunched();
    });
  });
}

export function restoreReplacedParticipant(
  home: string,
  task: string,
  reserved: Participant,
  prior: Participant | null | undefined,
) {
  if (!prior) return;
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task);
    const current = participantOf(meta, addressOf(reserved));
    if (
      meta.status !== 'active' ||
      !current ||
      !sameLaunch(current, reserved) ||
      !sameSession(current, reserved) ||
      current.metadata.nativeStop
    ) {
      return;
    }
    return upsertParticipant(home, task, prior);
  });
}
