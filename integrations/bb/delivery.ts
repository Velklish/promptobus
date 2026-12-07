import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { observeBbParticipant } from './lifecycle.js';
import type { BbObservation, BbRuntimeLiveness } from './lifecycle.js';
import { pendingSchema } from './protocol.js';
import type { Binding, DeliveryState, RuntimeLiveness } from './protocol.js';
import type { bindingStore } from './bindings.js';

const HEADER = 'Promptobus mailbox wake: ';
export const LAUNCH_HEADER = 'Promptobus launch: ';
const MAIL_ATTEMPTS = 3;
const CONTINUATIONS = 2;
const RECONCILE_MS = 30_000;
type Store = ReturnType<typeof bindingStore>;
type OnHost = (binding: Binding, request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;

export interface DeliveryOptions {
  hostPolicyMode?: (binding: Binding, signal?: AbortSignal) => Promise<'standalone' | 'strict'>;
  observeLiveness?: (
    binding: Binding,
    thread: Thread,
    signal?: AbortSignal,
  ) => BbRuntimeLiveness | null | Promise<BbRuntimeLiveness | null>;
}

function operationRuntimeState(data: {
  operation?: string;
  metadata?: Record<string, unknown>;
}): RuntimeLiveness | null {
  const metadata = data.metadata;
  if (metadata?.runtimeReleased === true || metadata?.runtimeState === 'released' || metadata?.runtimeLive === false) {
    return 'released';
  }
  if (
    typeof data.operation === 'string' &&
    /(?:^|[/:_.-])(release|released|evict|evicted|stop|stopped|close|closed|shutdown|disconnect|disconnected|terminate|terminated)(?:$|[/:_.-])/i.test(
      data.operation,
    )
  ) {
    return 'released';
  }
  if (metadata?.runtimeLive === true || metadata?.runtimeState === 'live') return 'live';
  if (metadata?.runtimeLive === null || metadata?.runtimeState === 'unknown') return 'unknown';
  return null;
}

export function effectiveRuntimeLiveness(observation: BbObservation, state: DeliveryState): RuntimeLiveness {
  if (observation.runtimeLiveness.state === 'released' || state.runtimeLiveness === 'released') return 'released';
  if (observation.status === 'active' && observation.thread?.status === 'active') return 'live';
  if (observation.runtimeLiveness.state === 'live' || state.runtimeLiveness === 'live') return 'live';
  return 'unknown';
}

export function registerDelivery(bb: BbPluginApi, store: Store, onHost: OnHost, options?: DeliveryOptions) {
  const running = new Map<string, Promise<void>>();
  let disposed = false;
  const matches = (
    blocks: readonly { type: string; text?: string; visibility?: string }[],
    text: string,
    visibility: 'agent-only' | null,
  ) =>
    blocks.length === 1 &&
    blocks[0].type === 'text' &&
    blocks[0].text === text &&
    (blocks[0].visibility ?? null) === visibility;
  const owns = (
    id: string,
    blocks: readonly { type: string; text?: string; visibility?: string }[],
    originPluginId: string | null,
  ) => {
    if (originPluginId && originPluginId !== 'promptobus') return false;
    const state = store.delivery(id);
    return [...state.retired, ...(state.pending ? [state.pending] : [])].some(
      (receipt) =>
        (originPluginId === 'promptobus' || receipt.visibility === 'agent-only') &&
        matches(blocks, receipt.text, receipt.visibility),
    );
  };
  const obsoleteMessage = (marker: string) => `Promptobus cancelled wake was superseded: ${marker}`;
  const automaticRefusal = 'Promptobus refused automatic BB input while delivery was stopped or superseded';
  const retire = (state: ReturnType<Store['delivery']>) => {
    if (state.pending && !state.retired.some((receipt) => receipt.marker === state.pending!.marker)) {
      state.retired.push({
        marker: state.pending.marker,
        text: state.pending.text,
        visibility: state.pending.visibility,
        requests: [
          ...new Set([...state.pending.requests, ...(state.pending.requestId ? [state.pending.requestId] : [])]),
        ],
      });
    }
    state.pending = null;
  };
  const sweepRetired = async (b: Binding, signal?: AbortSignal) => {
    const retired = store.delivery(b.threadId!).retired;
    if (!retired.length) return;
    const entries = await bb.sdk.threads.queuedMessages.list({ threadId: b.threadId!, signal });
    for (const entry of entries)
      if (
        owns(b.threadId!, entry.content, entry.originPluginId) &&
        retired.some((receipt) => matches(entry.content, receipt.text, receipt.visibility))
      ) {
        signal?.throwIfAborted();
        await bb.sdk.threads.queuedMessages.delete({ threadId: b.threadId!, queuedMessageId: entry.id });
        signal?.throwIfAborted();
      }
  };
  const pause = (b: Binding, reason: string) =>
    store.updateDelivery(b.threadId!, (state) => {
      state.paused = true;
      state.epoch += 1;
      state.reason = reason;
      state.admittedLaunchPending = false;
      state.admittedLaunchEpoch = null;
      state.admittedLaunchMarker = null;
    });
  const markReleased = (b: Binding, reason: string) =>
    store.updateDelivery(b.threadId!, (state) => {
      state.runtimeLiveness = 'released';
      state.runtimeLivenessSeq = state.cursor;
      state.runtimeLivenessReason = reason;
      state.admittedLaunchPending = false;
      state.admittedLaunchEpoch = null;
      state.admittedLaunchMarker = null;
    });
  const recordAdmittedLaunch = (b: Binding, epoch: number) =>
    store.updateDelivery(b.threadId!, (state) => {
      if (state.epoch !== epoch) return;
      state.admittedLaunchEpoch = epoch;
      state.admittedLaunchCursor = state.cursor;
      state.admittedLaunchPending = true;
      state.admittedLaunchMarker = null;
      if (state.runtimeLiveness === 'released') {
        state.runtimeLiveness = 'unknown';
        state.runtimeLivenessReason = 'Strict launch admission granted for resume';
      }
    });
  const clearAdmittedLaunch = (b: Binding, epoch: number) =>
    store.updateDelivery(b.threadId!, (state) => {
      if (state.admittedLaunchEpoch === epoch) {
        state.admittedLaunchPending = false;
        state.admittedLaunchEpoch = null;
      }
    });
  const replay = async (b: Binding, signal?: AbortSignal) => {
    for (;;) {
      const cursor = store.delivery(b.threadId!).cursor;
      const rows = await bb.sdk.threads.events.list({
        threadId: b.threadId!,
        afterSeq: String(cursor),
        order: 'asc',
        limit: '100',
        signal,
        types: [
          'system/thread/interrupted',
          'turn/completed',
          'client/turn/requested',
          'client/turn/rejected',
          'system/interaction/lifecycle',
          'system/operation',
          'provider/error',
          'system/error',
          'thread/context/cleared',
          'thread/started',
          'turn/started',
        ],
      });
      signal?.throwIfAborted();
      if (disposed) return;
      store.updateDelivery(b.threadId!, (state) => {
        for (const row of rows) {
          if (row.threadId !== b.threadId) throw new Error('BB event thread mismatch');
          if (row.seq <= state.cursor) continue;
          state.cursor = row.seq;
          if (row.type === 'client/turn/requested' && row.data.input)
            for (const receipt of state.retired) {
              if (
                receipt.visibility === 'agent-only' &&
                matches(row.data.input, receipt.text, receipt.visibility) &&
                !receipt.requests.includes(row.data.requestId)
              )
                receipt.requests.push(row.data.requestId);
            }
          const obsolete =
            row.type === 'client/turn/rejected' &&
            (row.data.message === automaticRefusal ||
              state.retired.some(
                (receipt) =>
                  receipt.requests.includes(row.data.requestId) || row.data.message === obsoleteMessage(receipt.marker),
              ));
          const interaction = row.type === 'system/interaction/lifecycle' ? row.data.interaction : null;
          if (
            row.type === 'system/thread/interrupted' ||
            (row.type === 'client/turn/rejected' && !obsolete) ||
            (row.type === 'turn/completed' && row.data.status !== 'completed') ||
            (interaction &&
              (interaction.status === 'interrupted' ||
                (interaction.resolution &&
                  'decision' in interaction.resolution &&
                  interaction.resolution.decision === 'deny')))
          ) {
            state.paused = true;
            state.epoch += 1;
            state.reason = `BB ${row.type}; explicit resume is required`;
            state.admittedLaunchPending = false;
            state.admittedLaunchEpoch = null;
            state.admittedLaunchMarker = null;
          }
          if (
            row.type === 'system/thread/interrupted' ||
            row.type === 'thread/context/cleared' ||
            row.type === 'provider/error' ||
            row.type === 'system/error' ||
            (row.type === 'turn/completed' && row.data.status !== 'completed')
          ) {
            state.runtimeLiveness = 'released';
            state.runtimeLivenessSeq = row.seq;
            state.runtimeLivenessReason = `BB ${row.type}`;
            if (state.admittedLaunchCursor === null || row.seq > state.admittedLaunchCursor) {
              state.admittedLaunchPending = false;
              state.admittedLaunchEpoch = null;
              state.admittedLaunchMarker = null;
            }
          } else if (row.type === 'system/operation') {
            const opState = operationRuntimeState(
              row.data as { operation?: string; metadata?: Record<string, unknown> },
            );
            if (opState) {
              state.runtimeLiveness = opState;
              state.runtimeLivenessSeq = row.seq;
              state.runtimeLivenessReason = `BB system/operation ${String((row.data as { operation?: string }).operation ?? '')}`;
              if (
                opState === 'released' &&
                (state.admittedLaunchCursor === null || row.seq > state.admittedLaunchCursor)
              ) {
                state.admittedLaunchPending = false;
                state.admittedLaunchEpoch = null;
                state.admittedLaunchMarker = null;
              }
            }
          } else if (
            (row.type === 'thread/started' || row.type === 'turn/started') &&
            state.runtimeLiveness === 'released' &&
            row.seq > state.runtimeLivenessSeq
          ) {
            state.runtimeLiveness = 'unknown';
            state.runtimeLivenessSeq = row.seq;
            state.runtimeLivenessReason = `BB ${row.type}`;
          }
          if (row.type === 'turn/completed' && row.data.status === 'completed') state.lastCompleted = row.seq;
          const initial = store.thread(b.threadId!);
          if (
            row.type === 'client/turn/requested' &&
            row.data.input &&
            initial?.phaseAssignmentPending &&
            initial.phaseAssignmentDelivery?.epoch === state.epoch &&
            !state.paused &&
            matches(row.data.input, initial.phaseAssignment!, null)
          ) {
            initial.phaseAssignmentPending = false;
            initial.phaseAssignmentDelivery.state = 'sent';
            initial.phaseAssignmentDelivery.requestId = row.data.requestId;
            initial.phaseAssignmentDelivery.queuedId = null;
            store.save(initial);
          }
          if (
            row.type === 'client/turn/requested' &&
            state.pending?.visibility === 'agent-only' &&
            row.data.input &&
            matches(row.data.input, state.pending.text, state.pending.visibility)
          ) {
            state.pending.requestSeq = row.seq;
            state.pending.state = 'sent';
            state.pending.queuedId = null;
            state.pending.requestId ??= row.data.requestId;
            if (!state.pending.requests.includes(row.data.requestId)) state.pending.requests.push(row.data.requestId);
          }
        }
      });
      if (rows.length < 100) return;
    }
  };
  const cancelQueued = async (b: Binding) => {
    store.updateDelivery(b.threadId!, retire);
    await sweepRetired(b);
    const current = store.thread(b.threadId!)!;
    if (current.phaseAssignmentDelivery?.queuedId && current.phaseAssignment) {
      const entries = await bb.sdk.threads.queuedMessages.list({ threadId: b.threadId! });
      const initial = entries.find(
        (entry) =>
          entry.id === current.phaseAssignmentDelivery!.queuedId &&
          (!entry.originPluginId || entry.originPluginId === 'promptobus') &&
          matches(entry.content, current.phaseAssignment!, null),
      );
      if (initial) await bb.sdk.threads.queuedMessages.delete({ threadId: b.threadId!, queuedMessageId: initial.id });
    }
  };
  const reconcile = async (id: string, outerSignal?: AbortSignal) => {
    let b = store.thread(id);
    if (disposed || !b || b.phase !== 'ready') return;
    const signal = outerSignal ? AbortSignal.any([outerSignal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    await replay(b, signal);
    b = store.thread(id)!;
    if (b.phaseAssignmentPending) return;
    if (store.delivery(id).paused) store.updateDelivery(id, retire);
    await sweepRetired(b, signal);
    let state = store.delivery(id);
    if (disposed || state.paused) return;
    const epoch = state.epoch;
    if ((await bb.sdk.system.config()).primaryHostId !== b.hostId) {
      pause(b, 'BB primary host changed');
      return;
    }
    const observation = await observeBbParticipant(bb, b, signal, { observeLiveness: options?.observeLiveness });
    if (
      (observation.thread?.archivedAt !== null && observation.thread?.archivedAt !== undefined) ||
      (observation.thread?.deletedAt !== null && observation.thread?.deletedAt !== undefined)
    ) {
      pause(b, 'BB thread archived or deleted');
      return;
    }
    if (observation.status === 'error' || observation.status === 'stopping') {
      pause(b, `BB ${observation.status}`);
      return;
    }
    if (
      observation.view.state !== 'alive' ||
      observation.thread?.activeBackgroundAgentCount !== 0 ||
      observation.thread.status !== observation.status ||
      !['active', 'idle'].includes(observation.status)
    )
      return;
    if ((await bb.sdk.threads.interactions.list({ threadId: id, signal })).length) return;
    const mail = pendingSchema.parse(await onHost(b, { operation: 'pending' }, signal));
    const entries = await bb.sdk.threads.queuedMessages.list({ threadId: id, signal });
    await replay(b, signal);
    if (
      disposed ||
      store.thread(id)?.phase !== 'ready' ||
      store.delivery(id).epoch !== epoch ||
      store.delivery(id).paused
    )
      return;
    state = store.updateDelivery(id, (current) => {
      if (current.key !== mail.revision) {
        current.key = mail.revision;
        current.attempts = 0;
      }
      if (current.obligation !== mail.obligation) {
        current.obligation = mail.obligation;
        current.continuations = 0;
      }
    });
    if (!mail.ids.length && !mail.obligation) {
      await cancelQueued(b);
      return;
    }
    if (!mail.ids.length) {
      if (state.pending?.key.startsWith('mail:') && state.pending.requestSeq === null) {
        store.updateDelivery(id, retire);
        await sweepRetired(b, signal);
        return;
      }
      if (observation.status === 'active') return;
    }
    if (state.pending) {
      const pending = state.pending;
      const queued = entries.find(
        (entry) =>
          owns(id, entry.content, entry.originPluginId) && matches(entry.content, pending.text, pending.visibility),
      );
      if (queued && pending.requestSeq === null) {
        store.updateDelivery(id, (current) => {
          if (current.epoch === epoch && current.pending?.marker === pending.marker) {
            current.pending.state = 'queued';
            current.pending.queuedId = queued.id;
          }
        });
        return;
      }
      if (
        pending.requestSeq !== null ? state.lastCompleted <= pending.requestSeq : Date.now() - pending.at < RECONCILE_MS
      )
        return;
    }
    if (entries.length) return;
    const isMail = mail.ids.length > 0;
    if (isMail ? state.attempts >= MAIL_ATTEMPTS : state.continuations >= CONTINUATIONS) {
      store.updateDelivery(id, (current) => {
        if (current.epoch === epoch) current.reason = 'Continuation budget exhausted; explicit resume is required';
      });
      return;
    }
    const policyMode = options?.hostPolicyMode ? await options.hostPolicyMode(b, signal) : 'standalone';
    const currentState = store.delivery(id);
    if (disposed || store.thread(id)?.phase !== 'ready' || currentState.epoch !== epoch || currentState.paused) return;
    let consumeAdmittedLaunch = false;
    if (policyMode === 'strict') {
      const liveness = effectiveRuntimeLiveness(observation, currentState);
      const admitted = currentState.admittedLaunchPending && currentState.admittedLaunchEpoch === epoch;
      if (liveness !== 'live' && !admitted) {
        store.updateDelivery(id, (current) => {
          if (current.epoch === epoch) {
            current.runtimeLiveness = liveness;
            current.reason =
              liveness === 'released'
                ? 'BB runtime was released outside participant resume; strict launch admission is required before delivery'
                : 'BB runtime liveness is unknown; delivery waits until live runtime or strict launch admission is confirmed';
          }
        });
        return;
      }
      consumeAdmittedLaunch = liveness !== 'live';
    }
    const marker = `${HEADER}${randomUUID()}`;
    const key = isMail ? `mail:${mail.revision}` : `result:${mail.obligation}`;
    const text =
      `${marker}\nTask ${b.task}; participant ${b.participant}; mailbox revision ${mail.revision}.\n` +
      (isMail
        ? `Canonical unread IDs: ${JSON.stringify(mail.ids)}. Read promptobus_mailbox with mode read. Process each canonical ID once; a repeated wake does not repeat an acknowledged assignment.`
        : `Assignment boundary ${mail.obligation} has no result/review. Finish the supplied assignment or report a blocker to orchestrator; do not repeat completed source work. This boundary may name an initial prompt rather than a mailbox message.`) +
      '\nUse the supplied assignment, canonical messages and artifacts as the source of work. This hint is not mailbox ACK or acceptance. End the turn when waiting.';
    const saved = store.updateDelivery(id, (current) => {
      if (current.epoch !== epoch || current.paused) return;
      if (consumeAdmittedLaunch) {
        if (!current.admittedLaunchPending || current.admittedLaunchEpoch !== epoch) return;
        current.admittedLaunchPending = false;
        current.admittedLaunchEpoch = null;
        current.admittedLaunchMarker = marker;
      } else {
        current.admittedLaunchMarker = null;
      }
      if (isMail) current.attempts += 1;
      else current.continuations += 1;
      retire(current);
      current.reason = '';
      current.pending = {
        marker,
        text,
        key,
        afterSeq: current.cursor,
        at: Date.now(),
        state: 'sending',
        queuedId: null,
        requestSeq: null,
        requestId: null,
        requests: [],
        visibility: 'agent-only',
      };
    });
    if (saved.pending?.marker !== marker || disposed || store.thread(id)?.phase !== 'ready') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sent = bb.sdk.threads
        .send({
          threadId: id,
          mode: 'queue-if-active',
          input: [{ type: 'text', text, mentions: [], visibility: 'agent-only' }],
        })
        .then(async (result) => {
          if (!disposed && store.delivery(id).retired.some((receipt) => receipt.marker === marker)) {
            await sweepRetired(b).catch((error) =>
              bb.log.warn(`Promptobus queued wake retained: ${(error as Error).message}`),
            );
          }
          return result;
        });
      const result = await Promise.race([
        sent,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('BB send response deadline exceeded')), 5000);
        }),
      ]);
      if (disposed) return;
      store.updateDelivery(id, (current) => {
        if (current.epoch === epoch && current.pending?.marker === marker && current.pending.requestSeq === null) {
          current.pending.state = result.delivery;
          current.pending.queuedId = result.delivery === 'queued' ? result.queuedMessage.id : null;
        }
      });
    } catch (error) {
      if (!disposed)
        store.updateDelivery(id, (current) => {
          if (current.epoch === epoch && current.pending?.marker === marker && current.pending.requestSeq === null) {
            current.pending.state = 'unknown';
            current.reason = `Ambiguous BB send: ${(error as Error).message}`;
          }
        });
    } finally {
      clearTimeout(timer);
    }
  };
  const run = (id: string, signal?: AbortSignal) => {
    const existing = running.get(id);
    if (existing) return existing;
    const work = reconcile(id, signal)
      .catch((error) => {
        if (!disposed && !signal?.aborted) bb.log.warn(`Promptobus recovery ${id}: ${(error as Error).message}`);
      })
      .finally(() => running.delete(id));
    running.set(id, work);
    return work;
  };
  for (const event of [
    'experimental_thread.events',
    'thread.idle',
    'thread.active',
    'thread.failed',
    'thread.archived',
    'thread.deleted',
    'interaction.pending',
  ] as const) {
    bb.events.on(event, ({ thread }) => run(thread.id));
  }
  bb.events.on('message.cancelled', ({ entry }) => {
    const b = store.thread(entry.threadId);
    const pending = b && store.delivery(entry.threadId).pending;
    if (
      b?.phaseAssignmentDelivery &&
      (b.phaseAssignmentDelivery.queuedId === entry.id ||
        (b.phaseAssignmentDelivery.state === 'sending' && entry.originPluginId === 'promptobus')) &&
      b.phaseAssignment &&
      (!entry.originPluginId || entry.originPluginId === 'promptobus') &&
      matches(entry.content, b.phaseAssignment, null)
    ) {
      b.phaseAssignmentPending = true;
      b.phaseAssignmentDelivery.state = 'cancelled';
      store.save(b);
      pause(b, 'User cancelled the queued initial assignment');
    } else if (
      b?.phaseAssignmentDelivery?.state === 'sending' &&
      b.phaseAssignment &&
      (!entry.originPluginId || entry.originPluginId === 'promptobus') &&
      matches(entry.content, b.phaseAssignment, null) &&
      !b.phaseAssignmentDelivery.cancelledQueueIds.includes(entry.id)
    ) {
      b.phaseAssignmentDelivery.cancelledQueueIds.push(entry.id);
      store.save(b);
    }
    if (
      b &&
      pending &&
      owns(entry.threadId, entry.content, entry.originPluginId) &&
      matches(entry.content, pending.text, pending.visibility)
    )
      pause(b, 'User cancelled the queued wake');
  });
  bb.background.service('delivery-recovery', {
    async start(signal) {
      while (!signal.aborted && !disposed) {
        for (const b of store.list()) if (b.threadId && b.phase === 'ready') await run(b.threadId, signal);
        try {
          await sleep(1000, undefined, { signal });
        } catch {
          return;
        }
      }
    },
  });
  bb.onDispose(() => {
    disposed = true;
  });
  return {
    owns,
    async recheckMail(b: Binding, owned: string[], epoch: number, signal: AbortSignal) {
      const id = b.threadId!,
        pending = store.delivery(id).pending;
      if (!pending?.key.startsWith('mail:') || !owned.includes(pending.text)) return;
      const mail = pendingSchema.parse(await onHost(b, { operation: 'pending' }, signal));
      signal.throwIfAborted();
      if (!mail.ids.length)
        store.updateDelivery(id, (state) => {
          if (state.epoch === epoch && state.pending?.marker === pending.marker) retire(state);
        });
    },
    run,
    replay,
    pause,
    markReleased,
    recordAdmittedLaunch,
    clearAdmittedLaunch,
    cancelQueued,
    rejection(id: string, text: string) {
      const receipt = store.delivery(id).retired.find((receipt) => receipt.text === text);
      return receipt
        ? obsoleteMessage(receipt.marker)
        : 'Promptobus dispatch was stopped or superseded; operator recovery is required';
    },
    automaticRefusal,
    async arm(b: Binding) {
      await replay(b, AbortSignal.timeout(5000));
      store.updateDelivery(b.threadId!, (state) => {
        if (state.epoch === 0) {
          state.paused = false;
          state.reason = '';
        }
      });
    },
    async resume(b: Binding, wake = true, expectedEpoch = store.delivery(b.threadId!).epoch) {
      if (b.phase !== 'ready') throw new Error('Participant is not ready for resume');
      await replay(b);
      const epoch = expectedEpoch;
      const observation = await observeBbParticipant(bb, b);
      if (
        observation.view.state !== 'alive' ||
        observation.status !== 'idle' ||
        observation.thread?.status !== 'idle' ||
        observation.thread.activeBackgroundAgentCount !== 0 ||
        (await bb.sdk.threads.interactions.list({ threadId: b.threadId! })).length
      )
        throw new Error('Resume requires an available idle thread without pending interactions');
      await cancelQueued(b);
      store.updateDelivery(b.threadId!, (state) => {
        if (state.epoch !== epoch) throw new Error('A newer Stop wins over resume');
        state.epoch += 1;
        state.paused = false;
        state.pending = null;
        state.key = null;
        state.attempts = 0;
        state.obligation = null;
        state.continuations = 0;
        state.reason = '';
      });
      if (wake) await run(b.threadId!);
      return store.delivery(b.threadId!);
    },
    admits(id: string, text: string, ownedWake = true) {
      const state = store.delivery(id);
      if (text.includes(LAUNCH_HEADER)) {
        const b = store.thread(id);
        const intent = b && store.launchIntent(b);
        return (
          !state.paused &&
          !!intent &&
          text.includes(`${LAUNCH_HEADER}${intent.attemptId}`) &&
          (!b?.phaseAssignment || text === b.phaseAssignment)
        );
      }
      if (!ownedWake || !text.includes(HEADER)) return true;
      return (
        !store.thread(id)?.phaseAssignmentPending &&
        !state.paused &&
        !!state.pending &&
        text.includes(state.pending.marker)
      );
    },
  };
}
