import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  addressOf,
  canonicalPath,
  GateError,
  participantOf,
  readTask,
  sameStoreHome,
  taskDir,
  taskExists,
  withTaskLock,
  writeJsonAtomic,
} from './store.js';
import { createHarnessRegistry } from './harness-registry.js';
import { harnessStateHome } from './harness-home.js';
import { readLayers } from './model-routing/catalog.js';
import { processIdentity, processState, recordOf, recordVersion, sameRecordVersion } from './service-state.js';
import type { ProcessIdentity } from './service-state.js';
import { REGISTRY } from './drivers.js';
import { stopOpenCodeSession } from './driver-opencode.js';
import { pidAlive } from '../dist/index.js';
import { releaseNativeReservation } from './native-lifecycle.js';
import type { ParticipantV1, PromptobusHost } from '../dist/index.js';
import type { LibDriver, LibLaunchPlan, LibSpawnContext } from './driver-runtime.js';
import { ensureStrictFinalLaunchReady, strictLaunchOfPlan } from './strict-launch.js';
import type { StrictLaunchContext } from './strict-launch.js';

type State = 'alive' | 'dead' | 'unknown';
export interface LiveSeat {
  token: string;
  address: string;
  harness: string;
  ref: string;
  owner: ProcessIdentity | null;
  phase: 'reserved' | 'launching' | 'registered';
  nativeId: string | null;
  record: string | null;
  nativeTask: string;
  nativeAddress: string;
  launchId: string | null;
}
interface Observation {
  state: State;
  nativeId: string | null;
  launchId?: string | null;
  settled?: boolean;
}
export const reservationFile = (home: string, task: string) => path.join(taskDir(home, task), 'live-reservations.json');
export class LiveAdmissionError extends GateError {}

export function liveReservations(home: string, task: string): LiveSeat[] {
  const file = reservationFile(home, task);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new GateError(`live reservations are unreadable: ${file}; repair the observation before retrying`);
  }
  if (
    !Array.isArray(value) ||
    value.some(
      (s) =>
        !recordOf(s) ||
        typeof s.token !== 'string' ||
        !s.token ||
        typeof s.address !== 'string' ||
        typeof s.ref !== 'string' ||
        typeof s.harness !== 'string' ||
        typeof s.nativeTask !== 'string' ||
        typeof s.nativeAddress !== 'string' ||
        (s.launchId !== null && typeof s.launchId !== 'string') ||
        (s.nativeId !== null && typeof s.nativeId !== 'string') ||
        (s.record !== null && typeof s.record !== 'string') ||
        !['reserved', 'launching', 'registered'].includes(String(s.phase)) ||
        (s.owner !== null &&
          (!recordOf(s.owner) || !Number.isSafeInteger(s.owner.pid) || typeof s.owner.birth !== 'string')),
    )
  )
    throw new GateError(`live reservations are malformed: ${file}; repair the observation before retrying`);
  return value as LiveSeat[];
}
const save = (home: string, task: string, seats: LiveSeat[]) =>
  writeJsonAtomic(reservationFile(home, task), seats, { mode: 0o600 });
const deadOwner = (seat: LiveSeat) => seat.owner !== null && processState(seat.owner) === 'dead';
const route = (host: PromptobusHost, task: string, seat: LiveSeat) =>
  `Stop the launcher pid ${seat.owner?.pid ?? 'unknown'} first, then ${host.busCommand(['stop', seat.address, '--task', task])}. ` +
  `Unknown observations retain the seat; restore the harness registry and repeat that recovery. Reservation ${seat.token}.`;

export function prepareRefusedOpenCodeSeatRetirement(
  home: string,
  task: string,
  address: string,
  proof: {
    file: string;
    ref?: string;
    launchId?: string;
    sessionId: string | null;
    launcherProcess?: ProcessIdentity | null;
  },
) {
  const seats = liveReservations(home, task);
  const [seat, duplicate] = seats.filter((s) => s.address === address);
  if (!seat) return;
  if (
    duplicate ||
    seat.harness !== 'opencode' ||
    seat.ref !== proof.ref ||
    seat.nativeTask !== task ||
    seat.nativeAddress !== address ||
    !seat.record ||
    canonicalPath(seat.record) !== canonicalPath(proof.file) ||
    seat.launchId !== proof.launchId ||
    !(
      (seat.phase === 'launching' && seat.nativeId === null) ||
      (seat.phase === 'registered' && proof.sessionId !== null && seat.nativeId === proof.sessionId)
    ) ||
    !isDeepStrictEqual(seat.owner, proof.launcherProcess)
  )
    throw new GateError(`OpenCode refused review reservation changed; retained: ${proof.file}`);
  if (!deadOwner(seat))
    throw new GateError(`OpenCode refused review launcher exit is unconfirmed; retained: ${proof.file}`);
  return () =>
    save(
      home,
      task,
      seats.filter((s) => s !== seat),
    );
}

export function observeLiveRef(
  harness: string,
  ref: string,
  env = process.env,
  primary: string | null = null,
): Observation {
  try {
    let nativeId: string | null = null,
      launchId: string | null = null,
      settled = false;
    if (harness !== 'claude') {
      const scan = createHarnessRegistry({ harness }).scanSessions(env);
      if (!scan.complete) return { state: 'unknown', nativeId };
      let record = scan.records.find((r) => r.ref === ref);
      const pointer = primary ?? (typeof record?.recordPath === 'string' ? record.recordPath : null);
      if (pointer) {
        try {
          const raw: unknown = JSON.parse(readFileSync(pointer, 'utf8'));
          if (!recordOf(raw) || raw.ref !== ref) return { state: 'unknown', nativeId };
          record = raw as typeof record;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'unknown', nativeId };
        }
      }
      if (record) {
        launchId = typeof record.launchId === 'string' ? record.launchId : null;
        const id = record.threadId ?? record.chatId ?? record.sessionId ?? record.sessionName;
        if (id !== undefined && id !== null && typeof id !== 'string') return { state: 'unknown', nativeId, launchId };
        nativeId = typeof id === 'string' && id ? id : null;
        if (harness === 'opencode' && record.refusedReviewLaunchId) return { state: 'unknown', nativeId, launchId };
        for (const field of ['holderPid', 'appPid', 'panePid']) {
          const pid = record[field];
          if (pid !== undefined && pid !== null && (!Number.isSafeInteger(pid) || Number(pid) <= 0))
            return { state: 'unknown', nativeId, launchId };
          if (pidAlive(pid as number)) return { state: 'alive', nativeId, launchId };
        }
        if (record.nativeCreationPending) return { state: 'unknown', nativeId, launchId };
        settled =
          Number.isSafeInteger(record.holderPid) &&
          Number(record.holderPid) > 0 &&
          Number.isSafeInteger(record.appPid) &&
          Number(record.appPid) > 0;
      }
      const driver = REGISTRY.drivers[harness],
        hook = driver?.reservationState;
      if (hook !== undefined) {
        const state =
          typeof hook === 'function'
            ? hook.call(driver, { ref, registryHome: harnessStateHome(harness, env) })
            : 'unknown';
        return { state: state === 'alive' || state === 'dead' ? state : 'unknown', nativeId, launchId, settled };
      }
      if (!record && harness === 'opencode') return { state: 'dead', nativeId };
    } else REGISTRY.drivers[harness]?.forgetSessions?.();
    const view = REGISTRY.drivers[harness]?.inspect?.(ref);
    return {
      state:
        !view || view.state === 'unknown'
          ? 'unknown'
          : view.state === 'gone' || view.state === 'stale'
            ? 'dead'
            : 'alive',
      nativeId: typeof view?.id === 'string' && view.id ? view.id : nativeId,
      launchId,
      settled,
    };
  } catch {
    return { state: 'unknown', nativeId: null };
  }
}

function reclaimable(seat: LiveSeat, env: NodeJS.ProcessEnv) {
  if (!deadOwner(seat)) return false;
  const seen = observeLiveRef(seat.harness, seat.ref, env, seat.record);
  return (
    seen.state === 'dead' &&
    (seat.phase === 'reserved' ||
      (seat.phase === 'registered' &&
        !!seat.nativeId &&
        (!seen.nativeId || seen.nativeId === seat.nativeId) &&
        (!seen.launchId || seen.launchId === seat.launchId)) ||
      (seat.phase === 'launching' &&
        seat.harness !== 'claude' &&
        !!seat.launchId &&
        seen.launchId === seat.launchId &&
        (!!seen.nativeId || seen.settled === true)))
  );
}

function capOf(host: PromptobusHost, harness: string) {
  let cap: number | null = null,
    overlay: string | null = null;
  for (const layer of readLayers(host).overlays) {
    const value = (layer.data as { caps?: { liveParticipants?: Record<string, unknown> } } | undefined)?.caps
      ?.liveParticipants?.[harness];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || Number(value) < 0)
      throw new GateError(`invalid caps.liveParticipants.${harness} in ${layer.path}`);
    cap = Number(value);
    overlay = layer.path;
  }
  return { cap, overlay };
}

function occupiedBy(
  home: string,
  task: string,
  harness: string,
  address: string,
  seats: LiveSeat[],
  env: NodeJS.ProcessEnv,
) {
  const occupied = new Set(seats.filter((s) => s.harness === harness).map((s) => s.address));
  for (const p of taskExists(home, task) ? readTask(home, task).participants : []) {
    const at = addressOf(p);
    if (!at || at === address || p.harness !== harness) continue;
    const ref = p.sessionRef;
    if (
      !ref ||
      observeLiveRef(harness, ref, env, typeof p.metadata.sessionRecord === 'string' ? p.metadata.sessionRecord : null)
        .state !== 'dead'
    )
      occupied.add(at);
  }
  return occupied;
}

export function liveCapNote(host: PromptobusHost, home: string, task: string, harness: string, address: string) {
  let limit;
  try {
    limit = capOf(host, harness);
  } catch (error) {
    if (!(error instanceof GateError)) throw error;
    return `live-cap preview unavailable: ${error.message}. Dry-run reserves no seat.`;
  }
  const { cap, overlay } = limit;
  if (cap === null) return null;
  const occupied = new Set(
    liveReservations(home, task)
      .filter((s) => s.harness === harness)
      .map((s) => s.address),
  );
  for (const p of taskExists(home, task) ? readTask(home, task).participants : []) {
    const at = addressOf(p);
    if (at && at !== address && p.harness === harness) occupied.add(at);
  }
  return (
    `caps.liveParticipants.${harness}=${cap} in ${overlay}: ${occupied.size} journal participants or reservations; ` +
    'a real lift checks fresh liveness. Dry-run reserves no seat.'
  );
}

export function reserveLiveSeat(
  host: PromptobusHost,
  home: string,
  task: string,
  address: string,
  harness: string,
  ref: string,
  env = process.env,
  record: string | null = null,
  native: { task?: string; address?: string; launchId?: string | null; previous?: ParticipantV1 | null } = {},
) {
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task);
    if (meta.status !== 'active') throw new GateError(`task ${task} is closed`);
    if (Object.hasOwn(native, 'previous')) {
      const current = participantOf(meta, address),
        previous = native.previous;
      const binding = (p: ParticipantV1) => [p.harness, p.sessionRef, p.metadata.sessionId];
      if ((!previous && current) || (previous && (!current || !isDeepStrictEqual(binding(current), binding(previous)))))
        throw new GateError(`${address} changed while its lift was planned; no harness was launched`);
    }
    const seats = liveReservations(home, task).filter((seat) => !reclaimable(seat, env));
    const former = seats.find((seat) => seat.address === address);
    if (former)
      throw new GateError(`live reservation for ${address} is active or unresolved. ${route(host, task, former)}`);
    const { cap, overlay } = capOf(host, harness);
    if (cap !== null) {
      const occupied = occupiedBy(home, task, harness, address, seats, env);
      if (occupied.size >= cap)
        throw new LiveAdmissionError(
          `caps.liveParticipants.${harness}=${cap} in ${overlay}: ${occupied.size} live or unresolved participants; ${address} was not launched`,
        );
    }
    const owner = processIdentity(process.pid);
    if (!owner)
      throw new GateError(
        'launcher process birth is unknown; restore process observation before admission. No harness was started',
      );
    const seat: LiveSeat = {
      token: randomUUID(),
      address,
      harness,
      ref,
      owner,
      phase: 'reserved',
      nativeId: null,
      record,
      nativeTask: native.task ?? task,
      nativeAddress: native.address ?? address,
      launchId: native.launchId ?? null,
    };
    save(home, task, [...seats, seat]);
    return seat;
  });
}

function changeSeat(home: string, task: string, seat: LiveSeat, update: (current: LiveSeat) => LiveSeat | null) {
  return withTaskLock(home, task, () => {
    const seats = liveReservations(home, task),
      current = seats.find((s) => s.token === seat.token && s.address === seat.address);
    if (!current) throw new GateError(`live reservation ${seat.token} changed before launch publication`);
    const next = update(current);
    save(
      home,
      task,
      seats.flatMap((s) => (s === current ? (next ? [next] : []) : [s])),
    );
  });
}

export async function launchDirectManagedDriver(
  driver: LibDriver,
  plan: LibLaunchPlan,
  context: LibSpawnContext,
  strictLaunch: StrictLaunchContext | null = strictLaunchOfPlan(plan),
) {
  if (strictLaunch) {
    try {
      await ensureStrictFinalLaunchReady(strictLaunch, { driver, checkout: context.cwd });
    } catch (error) {
      throw new LiveAdmissionError((error as Error).message, { cause: error });
    }
  }
  return driver.spawn!(plan, context);
}

export async function reservedSpawn(
  driver: LibDriver,
  plan: LibLaunchPlan,
  context: LibSpawnContext,
  {
    task = context.task,
    address = context.address,
    strictLaunch = strictLaunchOfPlan(plan),
    ...expected
  }: {
    task?: string;
    address?: string;
    previous?: ParticipantV1 | null;
    strictLaunch?: StrictLaunchContext | null;
  } = {},
) {
  if (strictLaunch) {
    try {
      await ensureStrictFinalLaunchReady(strictLaunch, { driver, checkout: context.cwd });
    } catch (error) {
      throw new LiveAdmissionError((error as Error).message, { cause: error });
    }
  }
  let seat: LiveSeat;
  try {
    seat = reserveLiveSeat(
      context.host,
      context.home,
      task,
      address,
      driver.id,
      context.ref,
      context.env,
      plan.sessionRecord ?? plan.prelaunchBinding?.sessionRecord ?? null,
      { task: context.task, address: context.address, launchId: plan.service?.launchId ?? plan.launchId, ...expected },
    );
  } catch (error) {
    throw new LiveAdmissionError((error as Error).message, { cause: error });
  }
  let stopped = false,
    retired = false,
    bound = false,
    starting = false;
  plan.liveSeat = {
    starting: () => {
      changeSeat(context.home, task, seat, (s) => ({ ...s, phase: 'launching' }));
      starting = true;
    },
    stopped: (retireNow) => {
      stopped = true;
      if (retireNow && !retired) {
        changeSeat(canonicalPath(context.home), task, seat, () => null);
        retired = true;
      }
    },
    staged: (record, launchId) => changeSeat(context.home, task, seat, (s) => ({ ...s, record, launchId })),
  };
  try {
    const result = await driver.spawn!(plan, {
      ...context,
      persist: (id, state, full) => {
        if (state === 'alive' && full) {
          changeSeat(context.home, task, seat, (s) => ({ ...s, phase: 'registered', nativeId: full }));
          bound = true;
        }
        return context.persist(id, state, full);
      },
    });
    if (bound)
      changeSeat(context.home, task, seat, (current) => {
        const published = participantOf(readTask(context.home, task), address);
        return published?.harness === driver.id &&
          published.sessionRef === context.ref &&
          published.metadata.sessionId === current.nativeId
          ? null
          : current;
      });
    return result;
  } catch (error) {
    if (!retired && (stopped || !starting)) changeSeat(context.home, task, seat, () => null);
    throw error;
  } finally {
    delete plan.liveSeat;
  }
}

export async function recoverLiveSeat(
  host: PromptobusHost,
  home: string,
  task: string,
  address: string,
  env = process.env,
  beforeClaim?: (seat: LiveSeat | undefined) => (() => Promise<void>) | null,
  verifySelection?: () => void,
) {
  const claim = withTaskLock(home, task, () => {
    const seats = liveReservations(home, task);
    const seat = seats.find((s) => s.address === address);
    const recover = beforeClaim?.(seat);
    if (recover) return { recover };
    if (!seat) return null;
    if (!deadOwner(seat)) throw new GateError(`live reservation owner is alive or unknown. ${route(host, task, seat)}`);
    const driver = REGISTRY.drivers[seat.harness];
    if (!driver?.stop) throw new GateError(`reservation harness ${seat.harness} has no Stop route`);
    const recoveryOwner = processIdentity(process.pid);
    if (!recoveryOwner) throw new GateError('recovery process birth is unknown; reservation retained');
    save(
      home,
      task,
      seats.map((s) => (s === seat ? { ...s, owner: recoveryOwner } : s)),
    );
    return { seat, stop: driver.stop.bind(driver), recoveryOwner };
  });
  if (!claim) return false;
  if (claim.recover) {
    await claim.recover();
    return true;
  }
  const { seat, stop, recoveryOwner } = claim;
  let retired = false;
  try {
    const verifyClaim = () => {
      verifySelection?.();
      const current = liveReservations(home, task).find((s) => s.token === seat.token);
      if (!isDeepStrictEqual(current, { ...seat, owner: recoveryOwner }))
        throw new GateError('reservation changed before unstarted retirement');
    };
    if (retireUnstartedRecord(home, task, seat, env, verifyClaim) === false)
      throw new GateError(`unstarted reservation proof is incomplete or changed. ${route(host, task, seat)}`);
    const seen = observeLiveRef(seat.harness, seat.ref, env, seat.record);
    if (
      (seen.launchId && seen.launchId !== seat.launchId) ||
      (seen.nativeId && seat.nativeId && seen.nativeId !== seat.nativeId)
    )
      throw new GateError(`reservation native generation changed. ${route(host, task, seat)}`);
    let stopped = false;
    if (seen.state !== 'dead' || seat.phase !== 'reserved') {
      const result = await (verifySelection
        ? withTaskLock(home, task, () => {
            verifySelection();
            if (seat.harness === 'opencode') {
              return stopOpenCodeSession(seat.ref, {
                home,
                task: seat.nativeTask,
                address: seat.nativeAddress,
                launchId: seat.launchId,
                sessionId: seat.nativeId,
                verify: verifySelection,
              });
            }
            return stop(seat.ref);
          })
        : stop(seat.ref));
      stopped = result.ok && result.stopped === true;
    }
    changeSeat(home, task, seat, (current) => {
      verifySelection?.();
      if (
        !isDeepStrictEqual(current, { ...seat, owner: recoveryOwner }) ||
        (!stopped && !reclaimable(seat, env)) ||
        observeLiveRef(current.harness, current.ref, env, current.record).state !== 'dead'
      )
        throw new GateError(`reservation session is live or unknown. ${route(host, task, seat)}`);
      return null;
    });
    retired = true;
  } finally {
    if (!retired)
      changeSeat(home, task, seat, (current) => {
        if (!isDeepStrictEqual(current.owner, recoveryOwner))
          throw new GateError('reservation changed during recovery');
        return { ...current, owner: seat.owner };
      });
  }
  return true;
}

function retireUnstartedRecord(
  home: string,
  task: string,
  seat: LiveSeat,
  env: NodeJS.ProcessEnv,
  verifyClaim: () => void,
): boolean | undefined {
  if (seat.harness === 'claude' || seat.phase !== 'reserved' || !seat.launchId || !deadOwner(seat)) return;
  return withTaskLock(home, task, () => {
    const retire = () => {
      verifyClaim();
      const driver = REGISTRY.drivers[seat.harness];
      const registry = createHarnessRegistry({ harness: seat.harness }),
        scan = registry.scanSessions(env);
      if (!scan.complete) return false;
      const entry = scan.records.find((r) => r.ref === seat.ref);
      const file = seat.record ?? registry.sessionFile(seat.ref, env);
      let record: Record<string, unknown>, version;
      try {
        version = recordVersion(file);
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!recordOf(raw) || raw.ref !== seat.ref) return false;
        record = raw;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' && !entry ? undefined : false;
      }
      if (driver?.retireUnstarted !== undefined) {
        if (typeof driver.retireUnstarted !== 'function') return false;
        let retired;
        try {
          retired = driver.retireUnstarted({
            home,
            task: seat.nativeTask,
            address: seat.nativeAddress,
            ref: seat.ref,
            registryHome: harnessStateHome(seat.harness, env),
            launchId: seat.launchId!,
            owner: seat.owner!,
          });
        } catch {
          return false;
        }
        if (retired !== true) return false;
        if (taskExists(home, seat.nativeTask)) {
          const p = participantOf(readTask(home, seat.nativeTask), seat.nativeAddress);
          if (p?.harness === 'codex' && p.sessionRef === seat.ref && p.metadata.nativeLaunchId === seat.launchId)
            releaseNativeReservation(home, seat.nativeTask, p);
        }
        return true;
      }
      if (
        entry &&
        (entry.launchId !== seat.launchId ||
          !sameStoreHome(entry.home, home) ||
          entry.task !== seat.nativeTask ||
          entry.address !== seat.nativeAddress)
      )
        return false;
      if (
        !sameStoreHome(record.home, home) ||
        record.task !== seat.nativeTask ||
        record.address !== seat.nativeAddress ||
        record.launchId !== seat.launchId ||
        !isDeepStrictEqual(record.launcherProcess, seat.owner) ||
        record.threadId ||
        record.sessionId ||
        record.chatId ||
        record.sessionName ||
        record.holderPid ||
        record.appPid ||
        record.panePid ||
        record.nativeCreationPending ||
        !sameRecordVersion(version)
      )
        return false;
      registry.dropSession(seat.ref, env);
      if (file !== registry.sessionFile(seat.ref, env)) rmSync(file, { force: true });
      return true;
    };
    return taskExists(home, seat.nativeTask) ? withTaskLock(home, seat.nativeTask, retire) : retire();
  });
}

export function requireReservationIdle(home: string, task: string, address: string, env = process.env) {
  return withTaskLock(home, task, () => {
    const original = liveReservations(home, task),
      seats = original.filter((s) => !reclaimable(s, env));
    if (seats.some((s) => s.address === address))
      throw new GateError(
        `${address} has an active or unresolved launch reservation; stop its recorded launcher and use the task owner's Stop recovery`,
      );
    if (seats.length !== original.length) save(home, task, seats);
  });
}

export function withReservationIdle<T>(home: string, task: string, address: string, fn: () => T) {
  return withTaskLock(home, task, () => {
    requireReservationIdle(home, task, address);
    return fn();
  });
}

export function requireNoLiveReservations(host: PromptobusHost, home: string, task: string) {
  const seat = liveReservations(home, task)[0];
  if (seat) throw new GateError(`task has a live or unresolved reservation. ${route(host, task, seat)}`);
}
