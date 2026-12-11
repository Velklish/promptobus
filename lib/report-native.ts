import { isDeepStrictEqual } from 'node:util';
import { GateError } from '../dist/index.js';
import { processRecord, processState, readPrivate, recordVersion, sameRecordVersion } from './service-state.js';
import { sameStoreHome } from './store.js';
import type { ReporterQuestion } from './report-channel.js';

export type Question = Parameters<ReporterQuestion>[0];

export function reporterRecord({ participant, home, task, nativeId, ref }: Question, harness: string) {
  const { sessionRecord: file, nativeLaunchId, reporterLaunchId } = participant.metadata;
  if (typeof file !== 'string' || participant.harness !== harness)
    throw new GateError('missing managed reporter session record');
  const version = recordVersion(file);
  const record = readPrivate(file) as Record<string, unknown> | null;
  const admission = record?.nativeAdmission as Record<string, unknown> | undefined;
  const evidence = record?.nativeAdmissionEvidence as Record<string, unknown> | undefined;
  const owner = processRecord(admission?.process);
  if (
    !record ||
    record.ref !== ref ||
    record.task !== task ||
    record.address !== 'reporter' ||
    typeof record.home !== 'string' ||
    !sameStoreHome(record.home, home) ||
    !record.launchId ||
    record.launchId !== (nativeLaunchId ?? reporterLaunchId) ||
    record.sessionId !== nativeId ||
    record.nativeAdmissionUnknown ||
    record.nativeMcpPending ||
    record.nativeCreationPending ||
    (reporterLaunchId !== undefined && reporterLaunchId !== record.launchId) ||
    admission?.harness !== harness ||
    admission.nativeId !== nativeId ||
    evidence?.nativeId !== nativeId ||
    !admission.nativeStore ||
    admission.nativeStore !== evidence.nativeStore ||
    !isDeepStrictEqual(evidence.process, admission.process) ||
    !owner
  )
    throw new GateError('unproved reporter session generation');
  const verify = () => {
    if (!sameRecordVersion(version) || processState(owner) !== 'alive')
      throw new GateError('reporter session or owner changed');
  };
  verify();
  return { record, evidence, verify, owner };
}
