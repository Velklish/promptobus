import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { SessionView } from 'promptobus';
import type { Binding, RuntimeLiveness } from './protocol.js';
import { readBbGitPatches, readBbGitStatus } from './git-reads.js';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type Environment = Awaited<ReturnType<BbPluginApi['sdk']['environments']['get']>>;
type Host = Awaited<ReturnType<BbPluginApi['sdk']['hosts']['get']>>;
export interface BbRuntimeLiveness {
  state: RuntimeLiveness;
  reason: string;
  source: 'thread-runtime' | 'event' | 'provider' | 'delivery-state' | 'none';
  seq?: number;
}
export interface BbObservation {
  view: SessionView;
  status: string;
  runtimeLiveness: BbRuntimeLiveness;
  thread?: Thread;
  environment?: Environment;
  host?: Host;
}
const unknown = (b: Binding, note: string): BbObservation => ({
  status: note,
  runtimeLiveness: { state: 'unknown', reason: note, source: 'none' },
  view: { state: 'unknown', busy: false, stall: null, id: b.threadId, note },
});

export function classifyThreadRuntimeLiveness(thread: Thread): BbRuntimeLiveness {
  if (thread.deletedAt !== null) {
    return { state: 'released', reason: 'BB thread is deleted', source: 'thread-runtime' };
  }
  if (thread.archivedAt !== null) {
    return { state: 'released', reason: 'BB thread is archived', source: 'thread-runtime' };
  }
  const status = thread.runtime.displayStatus;
  if (status === 'error' || status === 'stopping') {
    return { state: 'released', reason: `BB runtime is ${status}`, source: 'thread-runtime' };
  }
  const runtime = thread.runtime as Record<string, unknown>;
  const explicitState = runtime.state ?? runtime.executorState ?? runtime.processState;
  if (
    runtime.released === true ||
    runtime.live === false ||
    explicitState === 'released' ||
    typeof runtime.releasedAt === 'number'
  ) {
    return { state: 'released', reason: 'BB runtime reported released', source: 'thread-runtime' };
  }
  if (runtime.live === true || explicitState === 'live') {
    return { state: 'live', reason: 'BB runtime reported live', source: 'thread-runtime' };
  }
  if (runtime.live === null || explicitState === 'unknown') {
    return { state: 'unknown', reason: 'BB runtime reported unknown liveness', source: 'thread-runtime' };
  }
  if (thread.status === 'active' && status === 'active') {
    return { state: 'live', reason: 'BB thread has an active turn', source: 'thread-runtime' };
  }
  return { state: 'unknown', reason: `BB ${status} status alone does not confirm a live runtime`, source: 'none' };
}

export async function observeBbParticipant(
  bb: BbPluginApi,
  b: Binding,
  signal?: AbortSignal,
  options?: {
    observeLiveness?: (
      binding: Binding,
      thread: Thread,
      signal?: AbortSignal,
    ) => BbRuntimeLiveness | null | Promise<BbRuntimeLiveness | null>;
  },
): Promise<BbObservation> {
  if (!b.threadId) return unknown(b, 'BB unbound');
  let observed: Thread | undefined;
  try {
    const thread = await bb.sdk.threads.get({ threadId: b.threadId, signal });
    if (
      thread.id !== b.threadId ||
      thread.projectId !== b.projectId ||
      thread.environmentId !== b.environmentId ||
      thread.providerId !== b.providerId ||
      thread.parentThreadId !== (b.parentThreadId ?? null) ||
      thread.lifecycleOwnerThreadId !== (b.lifecycleOwnerThreadId ?? null)
    )
      return unknown(b, 'BB binding mismatch');
    observed = thread;
    const [environment, host] = await Promise.all([
      bb.sdk.environments.get({ environmentId: b.environmentId, signal }),
      bb.sdk.hosts.get({ hostId: b.hostId, signal }),
    ]);
    if (
      environment.id !== b.environmentId ||
      environment.hostId !== b.hostId ||
      environment.path !== b.environmentPath ||
      host.id !== b.hostId ||
      host.status !== 'connected' ||
      host.lifecycle.phase !== 'active' ||
      environment.status !== 'ready' ||
      environment.lifecycle.phase !== 'active'
    )
      return {
        ...unknown(b, 'BB unavailable'),
        status: thread.runtime.displayStatus,
        thread,
        environment,
        host,
      };
    const status = thread.runtime.displayStatus;
    let runtimeLiveness = classifyThreadRuntimeLiveness(thread);
    if (runtimeLiveness.state === 'unknown' && options?.observeLiveness) {
      const probed = await options.observeLiveness(b, thread, signal);
      if (probed) runtimeLiveness = probed;
    }
    const view: SessionView = {
      state:
        thread.deletedAt !== null
          ? 'gone'
          : thread.archivedAt !== null
            ? 'stale'
            : status === 'active' || status === 'idle' || status === 'starting'
              ? 'alive'
              : 'unknown',
      busy: status === 'active' || status === 'starting',
      stall: null,
      id: b.threadId,
      note: `BB ${status}`,
    };
    return { view, status, runtimeLiveness, thread, environment, host };
  } catch (error) {
    return {
      ...unknown(b, `BB unknown: ${(error as Error).message}`),
      ...(observed ? { status: observed.runtime.displayStatus, thread: observed } : {}),
    };
  }
}

export async function stopBbParticipant(bb: BbPluginApi, b: Binding) {
  const before = await observeBbParticipant(bb, b);
  if (!before.thread) throw new Error(before.view.note ?? 'BB participant observation unavailable');
  await bb.sdk.threads.stop({ threadId: b.threadId! });
  const observation = await observeBbParticipant(bb, b);
  const confirmed =
    observation.view.state === 'alive' &&
    observation.status === 'idle' &&
    observation.thread?.status === 'idle' &&
    observation.thread.activeBackgroundAgentCount === 0 &&
    observation.thread.queuedMessageCount === 0;
  return { confirmed, observation };
}

export async function captureBbWorkspace(
  bb: BbPluginApi,
  b: Binding,
  signal?: AbortSignal,
  excludeCanonicalStore = false,
) {
  if (!b.baseSha) throw new Error('No recorded base SHA; leave the environment in place');
  const read = async () => {
    const status = await readBbGitStatus(bb, { environmentId: b.environmentId, mergeBaseBranch: b.baseSha! }, signal);
    if (status.outcome !== 'available' || !status.workspace.mergeBase)
      throw new Error('Workspace snapshot is unavailable');
    if (status.workspace.mergeBase.baseRef !== b.baseSha || status.workspace.mergeBase.behindCount !== 0)
      throw new Error('Workspace diverged from the recorded base; leave the environment in place');
    const checkout = status.workspace.checkout;
    if ((checkout.kind !== 'branch' && checkout.kind !== 'detached') || !checkout.headSha)
      throw new Error('Workspace HEAD is unavailable');
    const paths = [
      ...new Set([...status.workspace.mergeBase.files, ...status.workspace.workingTree.files].map((file) => file.path)),
    ]
      .filter((file) => !excludeCanonicalStore || (file !== '.promptobus' && !file.startsWith('.promptobus/')))
      .sort();
    const patches = await readBbGitPatches(bb, b.environmentId, b.baseSha!, paths, signal, excludeCanonicalStore);
    if (
      patches.length !== paths.length ||
      patches.some(
        (p) =>
          p.truncated ||
          !paths.includes(p.path) ||
          !p.patch.trim() ||
          /^Binary files |^[+-]Subproject commit|^Submodule /m.test(p.patch),
      ) ||
      new Set(patches.map((p) => p.path)).size !== paths.length
    )
      throw new Error('Incomplete patch; leave the environment in place');
    return {
      baseSha: b.baseSha,
      headSha: checkout.headSha,
      branch: status.workspace.branch.currentBranch,
      patches: patches.sort((a, c) => a.path.localeCompare(c.path)),
    };
  };
  const first = await read();
  if (JSON.stringify(first) !== JSON.stringify(await read()))
    throw new Error('Workspace changed during preservation; leave it in place');
  return {
    ...first,
    environmentId: b.environmentId,
    environmentPath: b.environmentPath,
    hostId: b.hostId,
    threadId: b.threadId,
  };
}

export async function recordBbWorkspace(bb: BbPluginApi, b: Binding, signal?: AbortSignal, expectedPath?: string) {
  const environment = await bb.sdk.environments.get({ environmentId: b.environmentId, signal });
  if (
    environment.id !== b.environmentId ||
    environment.projectId !== b.projectId ||
    environment.hostId !== b.hostId ||
    !environment.path ||
    environment.status !== 'ready' ||
    environment.lifecycle.phase !== 'active'
  )
    throw new Error('BB environment is not ready');
  if (expectedPath && environment.path !== expectedPath) throw new Error('BB environment path binding mismatch');
  const status = await readBbGitStatus(bb, { environmentId: b.environmentId }, signal);
  if (
    status.outcome !== 'available' ||
    (status.workspace.checkout.kind !== 'branch' && status.workspace.checkout.kind !== 'detached') ||
    !status.workspace.checkout.headSha
  )
    throw new Error('A Git environment with an actual HEAD is required');
  b.environmentPath = environment.path;
  b.branch = status.workspace.branch.currentBranch;
  b.baseSha = status.workspace.checkout.headSha;
  return environment;
}
