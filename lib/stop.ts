import { liveReservations, prepareRefusedSeatRetirement, recoverLiveSeat } from './live-reservation.js';
import { isDeepStrictEqual } from 'node:util';
import type { LibRegistry } from './driver-runtime.js';
// Stop ONE participant's session and leave the task open. Why a verb of its own rather
// than a flag on `done` or `dismiss`: ADR-012, and 03-cli § Status, done, dismiss…
import { ok, info, warn, fail } from './util.js';
import { hostOf } from './host.js';
import {
  addressesOf,
  approverHere,
  canonicalPath,
  GateError,
  ORCHESTRATOR,
  ownerRoute,
  ownership,
  participantOf,
  readTask,
  resolveTaskId,
  sessionIdentity,
  unprovenApproverLine,
  unprovenOwnerLine,
  withTaskLock,
} from './store.js';
import { isManaged, snapshotSessions, stopParticipant } from '../dist/index.js';
import { provedRecordHarness, recordCoreRegistry, REGISTRY } from './drivers.js';
import { participantSession, unknownWhy } from './status.js';

import type { ParticipantV1, StopSelection } from '../dist/index.js';

export const stopGeneration = (actor: ParticipantV1 | null | undefined) =>
  actor && [
    actor.id,
    actor.harness,
    actor.metadata.childTask,
    actor.mode,
    actor.sessionRef,
    actor.metadata.reviewLaunchId,
    actor.metadata.revokedReviewLaunchId,
    actor.metadata.nativeLaunchId,
    actor.metadata.sessionId,
    actor.metadata.sessionRecord,
  ];

export function stopSelection(
  home: string,
  id: string,
  address: string,
  p: ParticipantV1,
  verify: () => void,
): StopSelection {
  const child = p.role === 'teamlead' && typeof p.metadata.childTask === 'string' ? p.metadata.childTask : null;
  return {
    home,
    task: child ?? id,
    address: child ? ORCHESTRATOR : address,
    launchId: p.metadata.nativeLaunchId as string | undefined,
    reviewLaunchId: p.metadata.reviewLaunchId,
    sessionId: p.metadata.sessionId,
    verify,
  };
}

export async function stop(
  rootOrHost: unknown,
  { task, address }: { task?: string | null; address?: string } = {},
  { registry = REGISTRY }: { registry?: LibRegistry } = {},
) {
  const host = hostOf(rootOrHost);
  const home = canonicalPath(host.promptobusHome());
  const id = resolveTaskId(home, task, sessionIdentity(), {
    spawnRepo: host.busCommand(['spawn', '--repo', '<name>', '--brief', '<file>']),
    spawnNewTask: host.busCommand(['spawn', '--new-task']),
  });
  // The proof `sweep` and `dismiss` share: this closes a session the mechanism started for THIS
  // run, and a foreign hand would take a worker off work somebody else is watching.
  const session = sessionIdentity();
  const own = ownership(home, id, ORCHESTRATOR, session);
  const meta = readTask(home, id);
  if (!own.allowed && !approverHere(meta, session)) {
    const approver = unprovenApproverLine(meta, session);
    fail(
      `${unprovenOwnerLine(home, meta, own)}: a participant session is stopped by the task mailbox ` +
        'owner or by an approver of this task holding its own recorded session — the session belongs to ' +
        `that run. ${approver ? `${approver} ` : ''}${ownerRoute(home, meta, own, host.busCommand(['stop']))}`,
    );
  }
  const known = addressesOf(meta);
  const route = `${host.busCommand(['stop', '<address>', `--task ${id}`])}. Task participants: ${known.join(', ')}`;
  if (!address) fail(`name the participant address: ${route}`);
  const p = participantOf(meta, address!);
  const selectedSeat = liveReservations(home, id).find((seat) => seat.address === address);
  const verifyAuthority = () => {
    const current = readTask(home, id);
    if (!ownership(home, id, ORCHESTRATOR, session).allowed && !approverHere(current, session))
      throw new GateError('Stop authority changed; retry as the current task owner or approver');
    return participantOf(current, address!);
  };
  let selected = p;
  const verifySelection = () => {
    const current = verifyAuthority();
    if (!isDeepStrictEqual(stopGeneration(current), stopGeneration(selected)))
      throw new GateError('Participant generation changed before Stop; repeat Stop to select it again');
    if (provedRecordHarness(current, registry.drivers, selection) !== provedHarness)
      throw new GateError('Participant origin changed before Stop');
    return current;
  };
  const selection = p ? stopSelection(home, id, address!, p, verifySelection) : undefined;
  const provedHarness = provedRecordHarness(p, registry.drivers, selection);
  if (p && !provedHarness && selectedSeat) throw new GateError('Participant origin unproved before recovery');
  let refusedReview: string | undefined;
  if (
    await recoverLiveSeat(
      host,
      home,
      id,
      address!,
      process.env,
      (seat) => {
        const observed = verifyAuthority();
        const launch = p?.metadata.reviewLaunchId;
        // A concurrent revocation clears the pointer. Only exact refused-review recovery can use that transition.
        const revoked =
          p &&
          launch &&
          typeof p.metadata.sessionRecord === 'string' &&
          observed?.metadata.revokedReviewLaunchId === launch &&
          !observed.metadata.sessionRecord;
        if (revoked)
          selected = {
            ...p,
            metadata: { ...p.metadata, revokedReviewLaunchId: launch, sessionRecord: observed.metadata.sessionRecord },
          };
        const current = verifySelection();
        if (!isDeepStrictEqual(seat, selectedSeat))
          throw new GateError('Reservation generation changed before Stop; repeat Stop to select it again');
        const harness = current?.metadata.reviewLaunchId ? provedHarness : seat?.harness;
        if (!harness || !Object.hasOwn(registry.drivers, harness)) return null;
        const driver = registry.drivers[harness];
        const recover = driver.prepareReviewRecoveryLocked?.(host, home, id, address!, verifySelection, (proof) => {
          if (revoked && canonicalPath(proof.file) !== canonicalPath(p.metadata.sessionRecord as string))
            throw new GateError('Review record changed before recovery');
          return prepareRefusedSeatRetirement(home, id, address!, harness, proof);
        });
        if (revoked && !recover) throw new GateError('Revoked review recovery is unproved');
        if (recover) refusedReview = harness;
        return recover ?? null;
      },
      verifySelection,
      registry,
    )
  ) {
    ok(
      refusedReview
        ? `refused ${refusedReview} review at ${address} recovered after confirmed holder exit; the task stays open`
        : `reservation for ${address} recovered after verified launcher and session exit; the task stays open`,
    );
    return 0;
  }
  if (!p) fail(`task ${id} has no participant "${address}" — nobody to stop. ${route}`);
  if (!provedHarness || !Object.hasOwn(registry.drivers, provedHarness)) {
    const declared = typeof p.harness === 'string' && p.harness.trim() ? p.harness.trim() : null;
    fail(
      `participant ${address}: harness is unknown (${declared ?? 'not recorded and origin not proved'}) — ` +
        'refusing to guess another harness driver',
    );
  }
  const driver = registry.drivers[provedHarness];
  const recordParticipant = p.harness === provedHarness ? p : { ...p, harness: provedHarness };
  // A session the mechanism did not start is not the mechanism's to close: an attached
  // participant is a person's own window, and `spawn` never promised to own it.
  if (!isManaged(recordParticipant)) {
    fail(
      `participant ${address} was not started by this mechanism — its session is not ours to ` +
        `close. Close it yourself from ${driver.phrases.sessions}, or drop the watch: ` +
        `${host.busCommand(['dismiss', address!, `--task ${id}`])}`,
    );
  }
  const sessions = withTaskLock(home, id, () => {
    verifySelection();
    return snapshotSessions([recordParticipant], recordCoreRegistry(registry));
  });
  const state = participantSession(recordParticipant, sessions);
  if (state === 'unknown') {
    fail(
      `participant ${address}: its session state could not be read — ${unknownWhy(recordParticipant, sessions, driver)}. ` +
        `Nothing was stopped, and the session may still be running — check ${driver.phrases.sessions}`,
    );
  }
  const inactive = state !== 'alive' && address !== ORCHESTRATOR;
  if (inactive && driver.stopBound === undefined) {
    ok(`participant ${address} has no live session — nothing to stop; the task stays open`);
    info(`the watch is a separate thing: ${host.busCommand(['dismiss', address!, `--task ${id}`])} stops the reports`);
    return 0;
  }
  // Named before the call, as `done` names its list: the stop is irreversible, and a person
  // reading the output should see what is closing now rather than what closed.
  info(`stopping the session of participant ${address} — the task stays open and the other participants keep working`);
  const deferSelf =
    state === 'alive' &&
    address === ORCHESTRATOR &&
    driver.stopSelf !== undefined &&
    typeof session === 'string' &&
    session !== '' &&
    session === p!.metadata.sessionId;
  const r = await withTaskLock(home, id, () => {
    return stopParticipant(recordParticipant, recordCoreRegistry(registry), {
      deferSelf,
      selection: { ...selection!, inactive },
    });
  });
  if (r?.ok && r.deferred && !r.stopped) {
    info(
      `self-Stop requested for participant ${address}; completion is pending: ${r.note}; check status and retained Stop proof from another authorized session`,
    );
    return 0;
  }
  if (!r?.ok) {
    fail(
      `could not close the session of participant ${address}: ${r?.note ?? 'reason unknown'} ` +
        `— close it yourself from ${driver.phrases.sessions}`,
    );
  }
  if (r.attempted && !r.stopped) {
    // Not reported as success: the record may still say the session is alive, and that is the
    // exact state this door exists to stop leaving behind.
    warn(
      `stop of the session of participant ${address} was not confirmed: ${r.note} — its record ` +
        `may still read alive; check ${driver.phrases.sessions}`,
    );
    return 1;
  }
  // The driver's own `stop` retires the session record with the process. A hand `kill` is what
  // leaves one reading `alive`, and calling the driver instead of a person's `kill` is the point.
  if (r.stopped) ok(`session of participant ${address} closed: ${r.note}`);
  else ok(`participant ${address} had no session to stop: ${r.note}`);
  info(`task ${id} stays active; ${host.busCommand(['status'])} shows who is still in it`);
  info(
    'the watch is untouched — reports about this address stop with ' +
      `${host.busCommand(['dismiss', address!, `--task ${id}`])}, and its mailbox keeps working`,
  );
  return 0;
}
