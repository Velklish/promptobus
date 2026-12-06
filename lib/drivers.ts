import path from 'node:path';
import {
  hasFeature,
  harnessOf,
  holdsSession,
  reservesLaunchId,
  roleCapabilityRefusal,
  sessionRefOf,
  snapshotSessions,
} from '../dist/index.js';
import { harnessName } from './contract.js';
import {
  bindSessionIdentity,
  canonicalPath,
  GateError,
  participantOf,
  readTask,
  taskExists,
  upsertParticipant,
  withTaskLock,
  writeJsonAtomic,
} from './store.js';
import { readRecordAt } from './driver-common.js';
import { processState, readPrivate, recordOf, recordVersion, sameRecordVersion } from './service-state.js';
import { isDeepStrictEqual } from 'node:util';
import type { ProcessIdentity, RecordVersion } from './service-state.js';
import { realpathSync } from 'node:fs';
import {
  CLAUDE,
  CLAUDE_SKILLS_REL,
  SESSION_RECORD_VAR,
  claudeDriver,
  readClaudeStartupSession,
} from './driver-claude.js';
import { CURSOR, CURSOR_SKILLS_REL, cursorDriver } from './driver-cursor.js';
import { CODEX, CODEX_SKILLS_REL, codexDriver } from './driver-codex.js';
import { OPENCODE, opencodeDriver } from './driver-opencode.js';
import { verdict } from './model-routing/adapter-common.js';
import {
  createLibRegistry as createRegistry,
  libDriverFor as driverFor,
  coreDriver,
  coreRegistry,
} from './driver-runtime.js';
import type { LibDriver, LibLaunchPlan, LibMcpServer, LibToolBin } from './driver-runtime.js';
import type {
  ActivationTarget,
  ActivateResult,
  Notification,
  ParticipantV1,
  PromptobusHost,
  StalledParticipant,
} from '../dist/index.js';

interface IdentityScope {
  home: string;
  task: string | null;
  address: string | null;
}
export type CodexDriver = typeof codexDriver;
interface IdentityCandidate {
  harness: string;
  variable: string | null;
  id: string;
  record?: string;
}
interface IdentityRecord {
  home?: unknown;
  task?: unknown;
  address?: unknown;
  [key: string]: unknown;
}

// Driver registry of this CLI — the `harness → driver` map it passes into the state machine
// explicitly, and the only door from the mechanism to drivers. Four of them today.

/** `fallback` is the harness for a record that names none at all — a pre-task participant
 * or the task owner. A non-empty unknown name is not saved by it: it refuses. */
export const REGISTRY = createRegistry({
  drivers: {
    [CLAUDE]: claudeDriver,
    [CURSOR]: cursorDriver,
    [CODEX]: codexDriver,
    [OPENCODE]: opencodeDriver,
  },
  fallback: CLAUDE,
});
export { readClaudeStartupSession };
export { CURSOR_TMUX_SERVER, readTmuxSessionsAsync, freshPersistCommand, workspaceHash } from './cursor-persist.js';

export function reviewMcpLaunchRefusal(
  driver: LibDriver,
  tool: LibToolBin,
  plan: LibLaunchPlan | undefined,
  env: NodeJS.ProcessEnv,
) {
  return driver.reviewMcpLaunchRefusal?.(tool, plan, env) ?? null;
}

export function reviewMcpReuseRefusal(driver: LibDriver, plan: LibLaunchPlan) {
  return driver.reviewMcpReuseRefusal?.(plan) ?? null;
}

export function driverReservesLaunchId(driver: LibDriver, role: string): boolean {
  return reservesLaunchId(driver, role);
}

export function replaceManagedMcpServers(
  driver: LibDriver,
  launch: LibLaunchPlan,
  servers: Record<string, LibMcpServer>,
): void {
  if (!driver.replaceMcpServers) throw new Error('Harness cannot replace its prepared MCP configuration');
  driver.replaceMcpServers(launch, servers);
}

export interface ManagedNativeStart {
  harness: 'claude' | 'cursor' | 'codex' | 'opencode';
  home: string;
  task: string;
  address: string;
  ref: string;
  record: string;
  launchId: string;
  nativeId: string;
  deferTaskBinding?: boolean;
  transcript?: unknown;
  nativeProcessEvidence?: { version: RecordVersion; process: ProcessIdentity; executable: RecordVersion };
  nativeProof?: {
    version: RecordVersion;
    binding: { harness: 'claude'; nativeStore: string; nativeId: string; process: ProcessIdentity };
    evidence: {
      kind: 'native-session-start';
      source: 'startup';
      nativeStore: string;
      nativeId: string;
      process: ProcessIdentity;
      transcript: string;
      executable: RecordVersion;
      registry?: { sessionId: string; name: string; cwd: string };
    };
  };
}

export function bindManagedNativeStart(input: ManagedNativeStart): { published: boolean } {
  const { harness, home, task, address, ref, record: file, launchId, nativeId, deferTaskBinding = false } = input;
  if (!/^\S+$/u.test(nativeId) || !path.isAbsolute(file))
    throw new GateError('Managed native start has no owned native identity');
  const bind = () => {
    const version = recordVersion(file);
    const record = readPrivate(file);
    if (
      !recordOf(record) ||
      typeof record.home !== 'string' ||
      canonicalPath(record.home) !== canonicalPath(home) ||
      record.task !== task ||
      record.address !== address ||
      record.ref !== ref ||
      record.launchId !== launchId
    ) {
      throw new GateError('Managed native start does not match its owned launch record');
    }
    const meta = taskExists(home, task) ? readTask(home, task) : null;
    if (meta && meta.status !== 'active') throw new GateError('Managed native start task is not active');
    const participant = meta ? participantOf(meta, address) : null;
    const published =
      participant?.harness === harness &&
      sessionRefOf(participant) === ref &&
      participant.metadata.sessionRecord === file &&
      (!deferTaskBinding || participant.metadata.sessionId === nativeId);
    if (!published && !deferTaskBinding)
      throw new GateError('Managed native start has no matching published participant');
    const idField = driverByHarness(harness).options.mcpIdentity?.idField ?? 'sessionId';
    const nativeProof = input.nativeProof;
    const observed = input.nativeProcessEvidence;
    if (
      observed &&
      (harness !== 'cursor' ||
        observed.version.file !== file ||
        !sameRecordVersion(observed.version) ||
        !recordOf(record.nativeCommand) ||
        !isDeepStrictEqual(record.nativeCommand.executable, observed.executable) ||
        !sameRecordVersion(observed.executable) ||
        processState(observed.process) !== 'alive')
    ) {
      throw new GateError('Cursor hook physical process evidence changed its exact owned generation');
    }
    const pendingPersist =
      recordOf(record.nativeCreationPending) && record.nativeCreationPending.command === 'persist'
        ? record.nativeCreationPending
        : null;
    const createdPersist =
      recordOf(record.nativeCreationEvidence) && record.nativeCreationEvidence.kind === 'cursor-persist';
    if (harness === 'cursor' && record.nativePersistNonce !== undefined) {
      if (!observed) return { published: false };
      if (participant?.metadata.nativeLaunchId !== undefined && participant.metadata.nativeLaunchId !== launchId)
        throw new GateError('Cursor hook launch owner changed');
      if (!pendingPersist && !createdPersist) throw new GateError('Cursor persist has not issued its owned launch');
      const start = { kind: 'native-hook', harness, nativeId, process: observed.process };
      if (
        (pendingPersist &&
          (pendingPersist.launchId !== launchId ||
            pendingPersist.nonce !== record.nativePersistNonce ||
            record[idField] != null ||
            record.nativeAdmission)) ||
        (createdPersist && (record[idField] !== nativeId || !record.nativeStartEvidence)) ||
        (record.nativeStartEvidence && !isDeepStrictEqual(record.nativeStartEvidence, start))
      ) {
        throw new GateError('Cursor hook changed its pending fresh launch observation');
      }
      if (!sameRecordVersion(version)) throw new GateError('Cursor pending hook record changed before publication');
      if (!record.nativeStartEvidence)
        writeJsonAtomic(file, { ...record, nativeStartEvidence: start }, { mode: 0o600 });
      return { published: false };
    }
    if (
      nativeProof &&
      (harness !== 'claude' ||
        nativeProof.binding.harness !== harness ||
        nativeProof.binding.nativeId !== nativeId ||
        !sameRecordVersion(nativeProof.version) ||
        nativeProof.version.file !== file ||
        !sameRecordVersion(nativeProof.evidence.executable) ||
        processState(nativeProof.binding.process) !== 'alive' ||
        !recordOf(record.nativeCommand) ||
        !isDeepStrictEqual(record.nativeCommand.executable, nativeProof.evidence.executable) ||
        (record.nativeAdmission !== undefined && !isDeepStrictEqual(record.nativeAdmission, nativeProof.binding)))
    ) {
      throw new GateError('Managed native proof changed its owned record, executable or process generation');
    }
    if (record[idField] && record[idField] !== nativeId) {
      throw new GateError('Managed native start disagrees with the owned native identity');
    }
    if (harness === 'codex' || harness === 'opencode') {
      if (record[idField] !== nativeId)
        throw new GateError('Managed native start precedes the owned native API binding');
    } else {
      let transcript: string | null = null;
      if (typeof input.transcript === 'string' && path.isAbsolute(input.transcript)) {
        try {
          transcript = realpathSync(input.transcript);
        } catch {
          /* A missing transcript is not native-store proof. */
        }
      }
      const previousStart = recordOf(record.nativeStartEvidence) ? record.nativeStartEvidence : null;
      if (
        harness === 'claude' &&
        input.transcript === undefined &&
        previousStart?.kind === 'native-hook' &&
        previousStart.harness === harness &&
        previousStart.nativeId === nativeId &&
        typeof previousStart.transcript === 'string'
      ) {
        transcript = previousStart.transcript;
      }
      if (!sameRecordVersion(version)) throw new GateError('Managed native start record changed before publication');
      const next: Record<string, unknown> = {
        ...record,
        [idField]: nativeId,
        boundAt: record.boundAt ?? new Date().toISOString(),
        nativeStartEvidence: {
          kind: 'native-hook',
          harness,
          nativeId,
          transcript,
          ...(observed ? { process: observed.process } : {}),
        },
        ...(nativeProof ? { nativeAdmission: nativeProof.binding, nativeAdmissionEvidence: nativeProof.evidence } : {}),
        ...(!record.nativeAdmission && !nativeProof
          ? {
              nativeAdmissionUnknown: {
                harness,
                nativeId,
                reason: 'actual native store and process birth require owned launch readback',
              },
            }
          : {}),
      };
      if (nativeProof) {
        delete next.nativeAdmissionUnknown;
        delete next.nativeStartupCandidate;
      }
      if (!isDeepStrictEqual(record, next)) writeJsonAtomic(file, next, { mode: 0o600 });
      if (published && participant!.metadata.sessionId !== nativeId) {
        upsertParticipant(home, task, { ...participant!, metadata: { ...participant!.metadata, sessionId: nativeId } });
      }
    }
    return { published };
  };
  return taskExists(home, task) ? withTaskLock(home, task, bind) : bind();
}

/** Availability adapter of a harness — the one door from the routing preflight to drivers.
 * No adapter means `unknown` / `probe_failed`, which the resolver penalises, never blocks. */
export function adapterOf(harness: string | null | undefined) {
  const driver = driverByHarness(harness);
  return driver.availability ?? standInAdapter(driver);
}

/** The adapter a driver gets when it declares none: `unknown` / `probe_failed`, never a
 * throw. Exported so the suite pins this stand-in rather than whichever driver lacks one. */
export function standInAdapter(driver: Pick<LibDriver, 'id'>) {
  return {
    probe: () => verdict('unknown', 'probe_failed', `no availability adapter for ${driver.id}`),
  };
}

const previewRegistry = {
  ...coreRegistry(REGISTRY),
  drivers: Object.fromEntries(
    Object.entries(REGISTRY.drivers).map(([id, driver]) => [
      id,
      { ...coreDriver(driver), inspect: driver.inspectPreview },
    ]),
  ),
};

/** Snapshot of participant sessions. Preview observations use local proof only. */
export function snapshotOf(participants: ParticipantV1[] | null | undefined, preview = false) {
  return snapshotSessions(participants, preview ? previewRegistry : coreRegistry(REGISTRY));
}

/** Driver of a participant record, by the harness that record declared. A former-CLI record
 * carries no field and gets `fallback`; a non-empty unknown name refuses. */
export function driverOf(participant: ParticipantV1 | null | undefined) {
  return driverFor(REGISTRY, harnessOf(participant, coreRegistry(REGISTRY)));
}

/** Lift driver: the harness a command uses to spawn. No name — the map `fallback`; a name —
 * the one a person gave with `--harness`. An unknown one refuses before any write to disk. */
export function liftDriver(harness: string | null = null) {
  const named = String(harness ?? '').trim();
  return driverFor(REGISTRY, named || REGISTRY.fallback);
}

/** Driver of a record; on a FOREIGN harness — the lift driver. A door for where refusing
 * costs more than imprecision: it gives WORDS, and everything that acts uses `driverOf`. */
export function driverOrLift(participant: ParticipantV1 | null | undefined) {
  try {
    return driverOf(participant);
  } catch {
    return liftDriver();
  }
}

/** Driver by the harness name from a stall report. No field means `fallback`: the report is
 * built from a participant record, and a former-CLI record has no harness. */
export function driverByHarness(harness: typeof CODEX): typeof codexDriver;
export function driverByHarness(harness: string | null | undefined): LibDriver;
export function driverByHarness(harness: string | null | undefined): LibDriver {
  return driverFor(REGISTRY, harness || REGISTRY.fallback);
}

/** Registered harness ids that satisfy all capability requirements for `role`. */
export function harnessesForRole(role: string): string[] {
  return Object.values(REGISTRY.drivers)
    .filter((driver) => roleCapabilityRefusal(driver, role) === null)
    .map((driver) => driver.id);
}

/** Harnesses eligible to route a lift for the role, filtered by driver role capabilities. */
export function eligibleHarnessesForRole(host: Pick<PromptobusHost, 'declaredTools'>, role: string) {
  return host.declaredTools().filter((h) => roleHarnessRefusal(driverByHarness(h), role) === null);
}

/** Refusal when a declared harness cannot lift the role — explicit `--harness` and routing diagnostics. */
export function roleHarnessRefusal(driver: LibDriver, role: string) {
  const refusal = roleCapabilityRefusal(driver, role);
  if (!refusal) return null;
  if (role === 'teamlead' && !hasFeature(coreDriver(driver), 'teamleadLift') && !driver.roleRefusal?.(role)) {
    return `teamlead lift is supported only on ${harnessesForRole('teamlead').map(harnessName).join(' and ')}`;
  }
  if (role === 'reporter' && !hasFeature(coreDriver(driver), 'reporterLift') && !driver.roleRefusal?.(role)) {
    return `Explicit --harness choices: ${harnessesForRole('reporter').join(', ')}.`;
  }
  return refusal;
}

/** Forget cached session lists on every driver, after a lift or a stop: the next reader
 * would otherwise see a closed session as live. A driver holding no registry has nothing. */
export function forgetSessions() {
  for (const driver of Object.values(REGISTRY.drivers)) driver.forgetSessions?.();
}

/** Registry with substituted delivery — a suite seam. Another registry rather than a
 * module variable: the suite runs loops in parallel, and a shared one would mix them. */
export function knockRegistry(
  knock:
    | ((endpoint: ActivationTarget['endpoint'], body: string) => ActivateResult | Promise<ActivateResult>)
    | null
    | undefined,
) {
  if (!knock) return REGISTRY;
  const drivers = Object.fromEntries(
    Object.entries(REGISTRY.drivers).map(([harness, driver]) => [
      harness,
      // Substituted ONLY where delivery is truly a socket: elsewhere `endpoint` points at a
      // turn-registry record. The flag asked is the declared one, not one inferred.
      driver.options.knockChannel === 'socket'
        ? {
            ...driver,
            activate: (target: ActivationTarget, notification: Notification) =>
              knock(target.endpoint, driver.renderNotification!(notification)),
          }
        : driver,
    ]),
  );
  return { ...REGISTRY, drivers };
}

/** Stall route — from the driver of the participant whose state was just read; the shared
 * line text stays with [stalls.js](stalls.js), so all three surfaces advise the same thing. */
export function stallRouteOf(stalled: StalledParticipant, task: string) {
  const driver = driverByHarness(stalled.harness);
  return driver.stallRoute!({ ...stalled, task }, stalled.id ?? stalled.ref, stalled.ref);
}

/** Every declared harness identity the environment carries, with the driver that declared
 * the variable. More than one answer is not a tie to break — 02-host.md § Session identity. */
export function identityCandidates(env = process.env): IdentityCandidate[] {
  return Object.entries(REGISTRY.drivers ?? {}).flatMap(([harness, driver]) => {
    const variable = driver?.options?.identityVar ?? null;
    const id = variable ? String(env?.[variable] ?? '').trim() : '';
    return id ? [{ harness, variable, id }] : [];
  });
}

export function actorIdentityVariables(): string[] {
  // Claude's handshake pointer carries a record but is not MCP identity fallback.
  return [
    SESSION_RECORD_VAR,
    ...Object.values(REGISTRY.drivers).flatMap((driver) => [
      driver.options.identityVar,
      driver.options.mcpIdentity?.recordVar,
    ]),
  ].filter((name): name is string => typeof name === 'string');
}

/** Session records named by an MCP child, after the record proves the same bus identity: a
 * readable record is not enough — another task or address is another participant. */
export function mcpIdentityCandidates(env = process.env, scope: IdentityScope | null = null): IdentityCandidate[] {
  if (!scope?.home || !scope?.task || !scope?.address) return [];
  const scopeHome = canonicalPath(scope.home);
  return Object.entries(REGISTRY.drivers ?? {}).flatMap(([harness, driver]) => {
    const proof = driver?.options?.mcpIdentity ?? null;
    const variable = proof?.recordVar ?? null;
    const file = variable ? String(env?.[variable] ?? '').trim() : '';
    if (!file || !path.isAbsolute(file)) return [];
    const record = readRecordAt<IdentityRecord>(file);
    const recordHome = typeof record?.home === 'string' ? record.home : '';
    if (
      !recordHome ||
      canonicalPath(recordHome) !== scopeHome ||
      String(record?.task ?? '') !== scope.task ||
      String(record?.address ?? '') !== scope.address
    )
      return [];
    const harnessId = proof?.idField ? String(record?.[proof.idField] ?? '').trim() : '';
    let participant = null;
    try {
      participant = participantOf(readTask(scope.home, scope.task!), scope.address!);
    } catch {
      // A valid driver record does not itself create a task participant.
    }
    const namedId = harnessId && holdsSession(participant, harnessId);
    return [{ harness, variable, id: harnessId && namedId ? harnessId : file, record: file }];
  });
}

/** What to repair when there is too much rather than too little: the contested reasons name
 * the variables themselves, and the move is to remove, never to add. */
function namesToDrop(candidates: IdentityCandidate[]) {
  return (
    `clear this environment down to one of ${candidates.map((c) => c.variable).join(', ')} ` +
    '— what is missing here is nothing, what is extra is a variable, and only removing it answers'
  );
}

/** Who the session running this process is. `null` is an answer and not a silence, and
 * `reason` names which one — 02-host.md § Session identity. */
export function resolveSessionIdentity(env = process.env, scope: IdentityScope | null = null) {
  const candidates = identityCandidates(env);
  if (candidates.length === 1) {
    return {
      id: candidates[0].id,
      ...(candidates[0] as Partial<IdentityCandidate>),
      candidates,
      reason: 'resolved',
      why: null,
    };
  }
  if (!candidates.length) {
    const records = mcpIdentityCandidates(env, scope);
    if (records.length === 1) {
      return {
        id: records[0].id,
        ...(records[0] as Partial<IdentityCandidate>),
        candidates: records,
        reason: 'resolved',
        why: null,
      };
    }
    if (records.length > 1) {
      return {
        id: null,
        harness: null,
        variable: null,
        candidates: records,
        reason: 'contested-records',
        why: `${records.length} MCP session records prove this address at once (${records
          .map((c) => `${c.harness} via ${c.variable}`)
          .join(', ')}) — picking one would hand out an unproven participant binding; ${namesToDrop(records)}`,
      };
    }
    return {
      id: null,
      harness: null,
      variable: null,
      candidates,
      reason: 'none',
      why: `no declared harness names itself in this environment (looked at ${
        Object.values(REGISTRY.drivers ?? {})
          .map((d) => d?.options?.identityVar)
          .filter(Boolean)
          .join(', ') || 'nothing'
      })`,
    };
  }
  return {
    id: null,
    harness: null,
    variable: null,
    candidates,
    reason: 'contested',
    why:
      `${candidates.length} harnesses name themselves at once (${candidates
        .map((c) => `${c.harness} via ${c.variable}`)
        .join(', ')}) — an ancestor's identity leaked into this session, and picking one would hand out someone ` +
      `else's id; ${namesToDrop(candidates)}`,
  };
}

// Bound at import: the core cannot import this file (the cycle is real), and whoever loads
// the registry is exactly who can answer — 02-host.md § Session identity.
bindSessionIdentity(resolveSessionIdentity);

export { CLAUDE_SKILLS_REL, CURSOR_SKILLS_REL, CODEX_SKILLS_REL };
