import { isDeepStrictEqual } from 'node:util';
import type { PromptobusHost } from '../dist/index.js';
import { isSupportedPosixShell, observeRootProcess, processExecutable, processParent } from './root-process.js';
import { readPrivate, recordOf, recordVersion, sameRecordVersion } from './service-state.js';
import { bindManagedNativeStart, driverByHarness, readClaudeStartupSession, REGISTRY } from './drivers.js';
import { CLIENT_FILE, readManagedServiceHookContext, realizeManagedServiceClient } from './service-launch.js';
import { logWarden, taskExists, withTaskLock, writeJsonAtomic } from './store.js';

async function hookParent(purpose?: 'cursor-hook') {
  let nativeProcess = await observeRootProcess(process.ppid);
  if (nativeProcess && (await isSupportedPosixShell(nativeProcess, purpose))) {
    const parent = await processParent(nativeProcess.pid);
    nativeProcess = parent ? await observeRootProcess(parent) : null;
  }
  return nativeProcess;
}

export async function authorizeManagedClaudeExecution(
  host: PromptobusHost,
  event: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  const file = env[CLIENT_FILE];
  if (!file) throw new Error('Claude execution requires its owned staged client');
  const context = readManagedServiceHookContext(host, file, { env, cwd });
  const record = readPrivate(context.record);
  const evidence = recordOf(record) ? (record.nativeAdmissionEvidence ?? record.nativeStartupCandidate) : null;
  const command = recordOf(record) && recordOf(record.nativeCommand) ? record.nativeCommand : null;
  if (
    context.harness !== 'claude' ||
    !recordOf(record) ||
    record.sessionId !== event.session_id ||
    !recordOf(evidence) ||
    evidence.kind !== 'native-session-start' ||
    evidence.source !== 'startup' ||
    !command ||
    evidence.nativeStore !== command.nativeStore ||
    !isDeepStrictEqual(evidence.executable, command.executable) ||
    (!record.nativeAdmissionEvidence && (evidence.launchId !== context.launchId || evidence.ref !== context.ref)) ||
    evidence.nativeId !== event.session_id ||
    typeof evidence.transcript !== 'string' ||
    (event.transcript_path !== undefined && event.transcript_path !== evidence.transcript) ||
    !isDeepStrictEqual(evidence.process, await hookParent())
  ) {
    throw new Error('Claude execution requires the same verified fresh startup and native process');
  }
  const published = await authorizeManagedNativeStart(
    host,
    {
      hook_event_name: 'SessionStart',
      source: 'startup',
      session_id: event.session_id,
      transcript_path: evidence.transcript,
    },
    env,
    cwd,
    { verifyClaudeRegistry: event.hook_event_name === 'UserPromptSubmit' },
  );
  if (!published) throw new Error('Claude execution has no complete native startup admission');
}

export async function authorizeManagedNativeStart(
  host: PromptobusHost,
  event: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
  cwd: string,
  { verifyClaudeRegistry = false } = {},
): Promise<boolean> {
  const file = env[CLIENT_FILE];
  const startEvents = new Set(
    Object.values(REGISTRY.drivers).map((driver) => driver.options.managedStartHook?.event ?? 'SessionStart'),
  );
  if (!file || typeof event.hook_event_name !== 'string' || !startEvents.has(event.hook_event_name)) return false;
  const context = readManagedServiceHookContext(host, file, { env, cwd });
  const driver = driverByHarness(context.harness);
  const startHook = driver.options.managedStartHook ?? { event: 'SessionStart', idField: 'session_id' };
  if (event.hook_event_name !== startHook.event) return false;
  const nativeId = event[startHook.idField];
  if (typeof nativeId !== 'string' || !/^\S+$/u.test(nativeId))
    throw new Error('Native start requires the actual hook session identity');
  let published: boolean;
  if (driver.proveManagedHookStart) {
    const result = await driver.proveManagedHookStart({
      ...context,
      nativeId,
      event,
      cwd,
      verifyClaudeRegistry,
      hookParent,
      processExecutable,
      readClaudeStartupSession,
      recordVersion,
      sameRecordVersion,
      readPrivate,
      logWarden,
      withTaskLock,
      writeJsonAtomic,
      taskExists,
      bind: bindManagedNativeStart,
    });
    if (!result.ready) return false;
    published = result.published;
  } else {
    ({ published } = bindManagedNativeStart({ ...context, nativeId, transcript: event.transcript_path }));
  }
  if (!published) return false;
  await realizeManagedServiceClient(host, file, nativeId, { env, cwd });
  return true;
}
