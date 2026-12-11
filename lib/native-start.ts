import type { PromptobusHost } from '../dist/index.js';
import { isSupportedPosixShell, observeRootProcess, processExecutable, processParent } from './root-process.js';
import { readPrivate, recordVersion, sameRecordVersion } from './service-state.js';
import { bindManagedNativeStart, driverByHarness, REGISTRY } from './drivers.js';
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
  const verify = driverByHarness(context.harness).verifyManagedExecution;
  if (!verify) throw new Error('Claude execution requires its own startup verifier');
  const { transcript, source } = await verify({ ...context, event, hookParent });
  const published = await authorizeManagedNativeStart(
    host,
    {
      hook_event_name: 'SessionStart',
      source,
      session_id: event.session_id,
      transcript_path: transcript,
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
  if (
    !file ||
    typeof event.hook_event_name !== 'string' ||
    !Object.values(REGISTRY.drivers).some((driver) => driver.options.managedStartHook?.event === event.hook_event_name)
  )
    return false;
  const context = readManagedServiceHookContext(host, file, { env, cwd });
  const driver = driverByHarness(context.harness);
  const { managedBindingMode, managedStartHook: startHook } = driver.options;
  if (managedBindingMode !== 'hook' || !startHook || event.hook_event_name !== startHook.event) return false;
  if (!driver.proveManagedHookStart || !driver.bindManagedStart)
    throw new Error('Managed hook start requires native evidence and binding operations');
  const nativeId = event[startHook.idField];
  if (typeof nativeId !== 'string' || !/^\S+$/u.test(nativeId))
    throw new Error('Native start requires the actual hook session identity');
  const result = await driver.proveManagedHookStart({
    ...context,
    nativeId,
    event,
    cwd,
    verifyClaudeRegistry,
    hookParent,
    processExecutable,
    recordVersion,
    sameRecordVersion,
    readPrivate,
    logWarden,
    withTaskLock,
    writeJsonAtomic,
    taskExists,
    bind: bindManagedNativeStart,
  });
  if (!result.ready || !result.published) return false;
  await realizeManagedServiceClient(host, file, nativeId, { env, cwd });
  return true;
}
