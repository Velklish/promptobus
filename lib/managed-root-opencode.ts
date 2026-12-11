import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { LibDriver } from './driver-runtime.js';
import type { ManagedRootOperations, RootScope } from './managed-root.js';
import {
  privateDirectory,
  processRecord,
  processState,
  readPrivate,
  recordOf,
  recordVersion,
  sameRecordVersion,
} from './service-state.js';
import { GateError } from './store.js';
import { readMessages, readSessionDetails, listHolderSessions } from './opencode-session.js';

const directory = (home: string, task: string) => path.join(home, 'opencode-roots', task);
export const rootFile = (home: string, task: string) => path.join(directory(home, task), 'owner.json');

export function databaseIdentity(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (
    !stat.isFile() ||
    realpathSync(file) !== file ||
    !stat.size ||
    stat.mode & 0o022n ||
    (process.getuid && Number(stat.uid) !== process.getuid())
  )
    throw new GateError('OpenCode root database is not private native history');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function prepareOpenCodeRoot({ home, task }: { home: string; task: string }) {
  if (existsSync(directory(home, task)))
    throw new GateError('OpenCode root has a retained unbound attempt; inspect it before retrying');
}

function binding(scope: RootScope & { nativeId: string }) {
  const { home, task, address, ref, cwd, nativeId } = scope;
  const file = rootFile(home, task);
  if (!existsSync(file)) throw new GateError('OpenCode root has no retained record');
  const version = recordVersion(file),
    record = readPrivate(file);
  const nativeStore = path.join(directory(home, task), 'history.db');
  if (
    !recordOf(record) ||
    record.ref !== ref ||
    record.task !== task ||
    record.home !== home ||
    record.address !== address ||
    record.cwd !== cwd ||
    record.sessionId !== nativeId ||
    typeof record.rootPrompt !== 'string' ||
    !record.rootPrompt ||
    !recordOf(record.nativeCommand) ||
    !recordOf(record.nativeCommand.nativeEnvironment) ||
    record.nativeCommand.nativeEnvironment.OPENCODE_DB !== nativeStore ||
    typeof record.url !== 'string' ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(record.url) ||
    !/^ses_[A-Za-z0-9_-]+$/.test(nativeId) ||
    typeof record.launchId !== 'string' ||
    !record.launchId ||
    !recordOf(record.nativeAdmission) ||
    record.nativeAdmission.harness !== 'opencode' ||
    record.nativeAdmission.nativeId !== nativeId ||
    record.nativeAdmission.nativeStore !== nativeStore ||
    record.rootDatabase !== databaseIdentity(nativeStore) ||
    !Number.isSafeInteger(record.rootCreated) ||
    !recordOf(record.nativeAdmissionEvidence) ||
    record.nativeAdmissionEvidence.kind !== 'opencode-session-api' ||
    record.nativeAdmissionEvidence.method !== (record.nativeAdmissionTransition ? 'session/get' : 'session/create') ||
    !recordOf(record.nativeCommand.executable) ||
    !isDeepStrictEqual(record.nativeAdmissionEvidence.executable, record.nativeCommand.executable) ||
    record.nativeAdmissionEvidence.endpoint !== record.url ||
    record.nativeAdmissionEvidence.nativeId !== nativeId ||
    record.nativeAdmissionEvidence.nativeStore !== nativeStore ||
    !isDeepStrictEqual(record.nativeAdmissionEvidence.process, record.holderProcess) ||
    !isDeepStrictEqual(record.nativeAdmission.process, record.holderProcess) ||
    !sameRecordVersion(version)
  )
    throw new GateError('OpenCode root does not match the retained session, store or generation');
  const holder = processRecord(record.holderProcess);
  if (!holder || holder.pid !== record.holderPid) throw new GateError('OpenCode root has no owned server process');
  return { version, nativeStore, record, holder, launchId: record.launchId };
}

export function openCodeRoot(prepare: NonNullable<LibDriver['prepare']>): ManagedRootOperations {
  return {
    permission(mode) {
      if (mode != null && mode !== 'auto') throw new GateError('OpenCode root supports --permission-mode auto only');
      return 'auto';
    },
    prepare(context) {
      const dir = directory(context.home, context.task);
      const config = path.join(dir, randomUUID(), 'opencode.json');
      const model = context.model.match(/^([^\s/#]+)\/([^\s#]+)$/u);
      if (!model) throw new GateError('OpenCode root requires a provider/model');
      const plan = prepare({
        ...context,
        mcp: { ...context.mcp, isolateProject: true },
        mcpConfigPath: config,
        settingsPath: config,
        env: { ...context.env, OPENCODE_DB: path.join(dir, 'history.db'), XDG_DATA_HOME: dir },
      });
      return Object.assign(plan, {
        prepareMcpRoot: () => {
          privateDirectory(path.dirname(dir));
          privateDirectory(dir);
          privateDirectory(path.dirname(config));
        },
        modelSelection: { providerID: model[1], id: model[2], variant: context.effort ?? 'default' },
      });
    },
    resumeState(scope) {
      const { nativeId, launcherPid, ref, home, task, address, cwd } = scope;
      const { record, version, nativeStore, holder, launchId } = binding(scope);
      const launcher = processRecord(record.launcherProcess);
      if (
        !scope.deferProcessCheck &&
        (processState(holder) !== 'dead' ||
          (launcherPid != null && (!launcher || launcher.pid !== launcherPid || processState(launcher) !== 'dead')))
      )
        throw new GateError('OpenCode root previous launcher or server is not confirmed dead');
      return {
        nativeId,
        nativeStore,
        version,
        launchId,
        permissionMode: 'auto',
        reserve(launch) {
          Object.assign(launch, {
            rootResume: {
              kind: 'managed-root-resume',
              record: version.file,
              previousLaunchId: launchId,
              previous: record.nativeAdmission,
              previousRecord: { version: version.version, ref, home, task, address, nativeId, nativeStore, cwd },
              launcherReservation: { previous: launcherPid ?? null, current: process.pid },
            },
          });
        },
      };
    },
    verifyPublication(scope) {
      const { record, holder, launchId, version, nativeStore } = binding(scope);
      if (
        launchId !== scope.launchId ||
        version.file !== scope.version.file ||
        !sameRecordVersion(scope.version) ||
        processState(holder) !== 'alive' ||
        Boolean(scope.history) !== Boolean(record.nativeAdmissionTransition) ||
        (scope.history &&
          (scope.history.nativeId !== scope.nativeId ||
            nativeStore !== scope.history.nativeStore ||
            !recordOf(record.nativeAdmissionTransition) ||
            record.nativeAdmissionTransition.previousLaunchId !== scope.history.launchId))
      )
        throw new GateError('OpenCode root changed before publication');
    },
  };
}

export type RootDelivery = 'unsubmitted' | 'sending' | 'accepted';

export async function confirmRootSession(
  url: string,
  password: string,
  id: string,
  cwd: string,
  previous?: { rootCreated?: number; rootDelivery?: RootDelivery } | null,
) {
  const response = await readSessionDetails(url, password, id);
  const data = recordOf(response.data) && response.data.data;
  if (
    response.status !== 200 ||
    !recordOf(data) ||
    data.id !== id ||
    !recordOf(data.time) ||
    !Number.isSafeInteger(data.time.created) ||
    (previous && previous.rootCreated !== data.time.created) ||
    !recordOf(data.location) ||
    data.location.directory !== cwd
  )
    throw new GateError('OpenCode server did not confirm the same native session');
  let cursor: string | undefined,
    hasEvents = false;
  for (let page = 0; page < 3; page++) {
    const history = await readMessages(url, password, id, 5, undefined, cursor);
    if (
      history.status !== 200 ||
      !recordOf(history.data) ||
      !Array.isArray(history.data.data) ||
      !recordOf(history.data.cursor)
    )
      throw new GateError('OpenCode session history is unavailable');
    const messages = history.data.data;
    if (!messages.every((item) => recordOf(item) && typeof item.type === 'string'))
      throw new GateError('OpenCode session history is invalid');
    if (messages.some((item) => item.type === 'user')) {
      if (!previous) throw new GateError('OpenCode returned a nonempty new session');
      return { created: data.time.created as number, empty: false };
    }
    if (!messages.every((item) => item.type === 'model-switched')) hasEvents = true;
    const next = history.data.cursor.next;
    if (next === null && !hasEvents) {
      if (previous && previous.rootDelivery !== 'unsubmitted')
        throw new GateError('OpenCode cannot prove the previously submitted history');
      return { created: data.time.created as number, empty: true };
    }
    if (typeof next !== 'string' || !next || cursor === next) break;
    cursor = next;
  }
  throw new GateError('OpenCode session history is ambiguous');
}

export async function rootServerEmpty(url: string, password: string) {
  const result = await listHolderSessions(url, password);
  return (
    result.status === 200 &&
    recordOf(result.data) &&
    Array.isArray(result.data.data) &&
    result.data.data.length === 0 &&
    recordOf(result.data.cursor) &&
    result.data.cursor.next === null &&
    result.data.cursor.previous === null
  );
}
