import { existsSync, realpathSync } from 'node:fs';
import { managedCodexResumeBinding, managedCodexResumeDeath, readSession, sessionFile } from './codex-session.js';
import type { CodexSessionRecord } from './codex-session.js';
import type { ManagedRootOperations } from './managed-root.js';
import { processState, recordVersion, sameRecordVersion } from './service-state.js';
import { GateError } from './store.js';

export function codexRoot(
  prepare: ManagedRootOperations['prepare'],
  resume: (
    ref: string,
    context: Parameters<NonNullable<ManagedRootOperations['resumeState']>>[0] & { threadId: string },
  ) => CodexSessionRecord,
): ManagedRootOperations {
  return {
    permission(mode) {
      if (mode !== 'full-access' && mode !== 'danger-full-access')
        throw new GateError(
          'managed Codex root lead requires explicit --permission-mode full-access; workspace-write cannot lift participants or provide the required network route. Participant permissions remain separate',
        );
      return 'full-access';
    },
    prepare(context, history) {
      const plan = prepare({ ...context, guardCommand: undefined });
      return Object.assign(plan, { retainFailedSession: true }, history ? { resumeThreadId: history.nativeId } : {});
    },
    resumeState(scope) {
      const { ref, env, nativeId, launcherPid, home, task, address, cwd } = scope;
      const file = sessionFile(ref, env);
      if (!existsSync(file)) throw new GateError('Managed Codex resume has no retained record');
      const version = recordVersion(file);
      const record = resume(ref, { ...scope, threadId: nativeId });
      if (!record.launchId || !record.codexHome || record.threadId !== nativeId)
        throw new GateError('Managed Codex resume lacks the previous native generation');
      const nativeStore = realpathSync(record.codexHome);
      const launchId = record.launchId;
      return {
        version,
        nativeId,
        nativeStore,
        launchId,
        permissionMode: record.sandbox,
        reserve(launch) {
          managedCodexResumeDeath(ref, record, env);
          Object.assign(launch, {
            managedResume: {
              version,
              ref,
              home,
              task,
              address,
              nativeId,
              nativeStore,
              cwd,
              previousLaunchId: launchId,
              previous: record.nativeAdmission,
              launcherPid: process.pid,
              previousLauncherPid: launcherPid ?? null,
            },
          });
        },
      };
    },
    verifyPublication({ ref, env, home, task, address, cwd, version, nativeId, launchId, history }) {
      const record = readSession(ref, env);
      if (
        !record ||
        version.file !== sessionFile(ref, env) ||
        record.launchId !== launchId ||
        record.threadId !== nativeId ||
        record.ref !== ref ||
        record.home !== home ||
        record.task !== task ||
        record.address !== address ||
        record.role !== address ||
        record.cwd !== cwd ||
        record.nativeAdmissionEvidence?.method !== (history ? 'thread/resume' : 'thread/start') ||
        (history &&
          (history.nativeStore !== record.codexHome ||
            history.nativeId !== nativeId ||
            history.launchId === launchId)) ||
        !sameRecordVersion(version)
      )
        throw new GateError(`task ${task} changed native launch before owner publication`);
      const { holder, process: app } = managedCodexResumeBinding(ref, record, env);
      if (processState(holder) !== 'alive' || processState(app) !== 'alive')
        throw new GateError('Managed Codex root publication requires its live holder and app-server');
    },
  };
}
