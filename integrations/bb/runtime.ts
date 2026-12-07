import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { cliCommand, defineCli } from '@get-bb/plugin-sdk';
import type { BbPluginApi, PluginAgentConfigurationContext, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { createBbInstructionDelivery, BB_ROLE_SKILLS } from 'promptobus/instructions';
import { BB_REVIEWER_HOST_TOOLS, BB_REVIEWER_TOOLS } from 'promptobus/bb-reviewer';
import { renderBbHostContext } from 'promptobus/bb-host';
import { normalizeContextDeclaration } from 'promptobus/participant-context';
import { ORCHESTRATOR, REVIEWER, APPROVER } from 'promptobus';
import { engineInput, hostContract, launchAdmissionOutputSchema } from './contract.js';
import type { LaunchAdmissionInput } from './contract.js';
import { BUILD_IDENTITY } from './build-identity.js';
import { collectionIdentityOf } from './engine-host.js';
import { inspectInstallation } from './installation.js';
import { bindingStore } from './bindings.js';
import {
  artifactSchema,
  bindingSchema,
  COMMAND_ADMISSION_FORMAT,
  emptySchema,
  hostCallSchema,
  hostContextSchema,
  hostReadSchema,
  mailboxSchema,
  reasoningSchema,
  roleSchema,
  sendSchema,
  toolsFor,
} from './protocol.js';
import type { Binding } from './protocol.js';
import { captureBbWorkspace, observeBbParticipant, recordBbWorkspace, stopBbParticipant } from './lifecycle.js';
import { registerDelivery, effectiveRuntimeLiveness, LAUNCH_HEADER } from './delivery.js';
import { REVIEWER_PROVIDER, selectBbExecution, SUPPORTED_PROVIDERS } from './routing.js';
import { launchContextSchema, underRoots, validateLaunchContext } from './launch-context.js';
import { controlOutcomeSchema, controlPublicationSchema } from './control-schema.js';
import type { CommandGrant } from './control-schema.js';
import { digest, evidenceManifestSchema, validateReviewEvidence } from './review-evidence.js';
import type { EvidenceArtifact } from './review-evidence.js';
import { readBbGitStatus } from './git-reads.js';
import { lookupBbRoot } from './root-lookup.js';
export { REVIEWER_PROVIDER } from './routing.js';

export function registerRuntime(bb: BbPluginApi) {
  const store = bindingStore(bb);
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const participantTools = (b: Binding) => [
    ...toolsFor(b.role),
    ...(b.hostContext &&
    (b.hostContext.rules.length ||
      b.hostContext.skills.length ||
      b.hostContext.resources?.length ||
      b.hostContext.tools.length)
      ? [BB_REVIEWER_HOST_TOOLS[0]]
      : []),
    ...(b.hostContext?.tools.length ? [BB_REVIEWER_HOST_TOOLS[1]] : []),
    ...(b.role === REVIEWER ? BB_REVIEWER_TOOLS : []),
  ];
  const prepareContext = async (b: Binding, signal?: AbortSignal) => {
    b.hostContext = hostContextSchema.parse(
      await host.call('prepareContext', { binding: b }, { hostId: b.hostId, signal }),
    );
  };
  const boundedJson = (value: string | undefined, field: string) => {
    if (value === undefined) return undefined;
    if (Buffer.byteLength(value) > 256 * 1024) throw new Error(`${field} exceeds 256 KiB`);
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new Error(`${field} requires JSON`);
    }
  };
  const contextFile = (file: string | undefined) => {
    if (file === undefined) return undefined;
    if (!file.trim() || !statSync(file).isFile()) throw new Error('--context-file requires a declaration JSON file');
    if (statSync(file).size > 256 * 1024) throw new Error('Task context declaration exceeds 256 KiB');
    return normalizeContextDeclaration(boundedJson(readFileSync(file, 'utf8'), 'Task context declaration'));
  };
  const currentControl = async (b: Binding, signal?: AbortSignal, predecessor?: CommandGrant) => {
    const owner = store.task(b.task);
    if (
      owner &&
      (owner.launchContext?.control.mode !== 'current' ||
        b.launchContext?.control.mode !== 'current' ||
        !isDeepStrictEqual(owner.launchContext.control.reference, b.launchContext.control.reference))
    ) {
      throw new Error(
        'Current control blocked: canonical owner current reference mismatch; legacy task requires explicit new-task migration',
      );
    }
    const result = controlOutcomeSchema.parse(
      await host.call(
        'launchControl',
        { binding: b, ...(predecessor ? { predecessor } : {}) },
        { hostId: b.hostId, signal },
      ),
    );
    if (result.outcome !== 'allowed') throw new Error(`Current control ${result.outcome}: ${result.message}`);
    return result;
  };
  const admit = async (b: Binding, signal?: AbortSignal) => {
    if (!b.launchContext || b.launchContext.control.mode !== 'current') {
      throw new Error(
        'Current control blocked: legacy or missing current launch context requires explicit new-task migration; retain its status and evidence',
      );
    }
    try {
      b.launchContext = validateLaunchContext(b, b.launchContext, participantTools(b));
    } catch (error) {
      throw new Error(`Current control blocked: ${String((error as Error).message)}`);
    }
    await currentControl(b, signal);
    signal?.throwIfAborted();
  };
  const checkEvidence = async (
    b: Binding,
    reader: Binding,
    signal?: AbortSignal,
    snapshot = true,
    requirePassingGates = false,
  ) => {
    const review = b.launchContext?.review;
    if (!review)
      throw new Error(
        'review evidence manifest requires the bounded original producer/source environment/base/gate scope',
      );
    const producer = store.participant(b.task, review.producer);
    if (review.producerBinding === 'participant' && (!producer || producer.phase !== 'ready'))
      throw new Error('review evidence manifest: original producer is not bound');
    if (review.producerBinding === 'owner-declaration') {
      const owner = store.task(b.task);
      if (!owner || !review.ownerDeclaration)
        throw new Error('review evidence manifest: canonical owner declaration is required');
      const declaration = (await onHost(
        reader,
        { operation: 'artifact', args: { id: review.ownerDeclaration } },
        signal,
      )) as EvidenceArtifact;
      const expected = {
        version: 1,
        task: b.task,
        reviewer: b.participant,
        grantToken: b.launchContext!.grant.token,
        producer: review.producer,
        sourceEnvironmentId: review.sourceEnvironmentId,
        manifestSha256: digest(JSON.stringify(evidenceManifestSchema.parse(b.evidenceManifest))),
      };
      if (
        declaration.id !== review.ownerDeclaration ||
        declaration.sender !== owner.participant ||
        !declaration.filename.endsWith('.txt') ||
        digest(declaration.content) !== declaration.sha256 ||
        Buffer.byteLength(declaration.content) !== declaration.size ||
        !isDeepStrictEqual(JSON.parse(declaration.content), expected)
      ) {
        throw new Error('review evidence manifest: canonical owner declaration sender/scope mismatch');
      }
    }
    const source = await bb.sdk.environments.get({ environmentId: review.sourceEnvironmentId, signal });
    if (source.hostId !== b.hostId || !source.path || !underRoots(source.path, b.launchContext!.readRoots))
      throw new Error('review evidence manifest: source environment outside declared read roots');
    const workspace = await readBbGitStatus(bb, { environmentId: source.id }, signal);
    if (
      workspace.outcome !== 'available' ||
      !workspace.workspace ||
      !('headSha' in workspace.workspace.checkout) ||
      !workspace.workspace.checkout.headSha
    )
      throw new Error('review evidence manifest: source SHA is unreadable');
    if (workspace.workspace.workingTree.files.some((file) => !['?', '??'].includes(file.status)))
      throw new Error('review evidence manifest: source tracked files are dirty');
    if (snapshot) {
      const environment = await bb.sdk.environments.get({ environmentId: b.environmentId, signal });
      const actual = await readBbGitStatus(bb, { environmentId: b.environmentId }, signal);
      if (
        environment.hostId !== b.hostId ||
        environment.path !== b.environmentPath ||
        !environment.path ||
        !underRoots(environment.path, b.launchContext!.readRoots) ||
        actual.outcome !== 'available' ||
        !actual.workspace ||
        !('headSha' in actual.workspace.checkout) ||
        actual.workspace.checkout.headSha !== workspace.workspace.checkout.headSha ||
        actual.workspace.workingTree.files.some((file) => !['?', '??'].includes(file.status))
      ) {
        throw new Error(
          'review evidence manifest: reviewer snapshot source SHA mismatch or unreadable/dirty read root',
        );
      }
    }
    b.evidenceManifest = await validateReviewEvidence(
      b.evidenceManifest,
      {
        source: workspace.workspace.checkout.headSha,
        base: review.base,
        producer: review.producer,
        requiredGates: review.requiredGates,
        requirePassingGates: requirePassingGates || review.requirePassingGates,
      },
      async (id) => (await onHost(reader, { operation: 'artifact', args: { id } }, signal)) as EvidenceArtifact,
    );
  };
  const onHost = async (binding: Binding, request: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await host.call('engine', engineInput.parse({ binding, ...request }), {
      hostId: binding.hostId,
      signal,
    });
    bb.log.info(
      `Promptobus ${request.operation} host=${binding.hostId} task=${binding.task} participant=${binding.participant}`,
    );
    return result;
  };
  const requireThread = async (b: Binding, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const thread = await bb.sdk.threads.get({ threadId: b.threadId!, signal });
    signal?.throwIfAborted();
    if (
      thread.id !== b.threadId ||
      thread.projectId !== b.projectId ||
      thread.environmentId !== b.environmentId ||
      thread.providerId !== b.providerId ||
      thread.parentThreadId !== b.parentThreadId ||
      thread.lifecycleOwnerThreadId !== b.lifecycleOwnerThreadId
    )
      throw new Error('BB thread binding mismatch');
    const environment = await bb.sdk.environments.get({ environmentId: b.environmentId, signal });
    signal?.throwIfAborted();
    const local = (await bb.sdk.system.config({ signal })).primaryHostId;
    signal?.throwIfAborted();
    if (environment.hostId !== b.hostId || environment.path !== b.environmentPath || b.hostId !== local)
      throw new Error('BB environment binding mismatch');
  };
  const strictLaunchAdmission = async (
    b: Binding,
    input: {
      phase: LaunchAdmissionInput['phase'];
      entryPoint: LaunchAdmissionInput['entryPoint'];
      mode: LaunchAdmissionInput['mode'];
      cwd?: string;
      attemptId?: string;
      signal?: AbortSignal;
    },
  ) => {
    const collection = collectionIdentityOf(BUILD_IDENTITY);
    const cwd = input.cwd ?? b.environmentPath;
    const response = launchAdmissionOutputSchema.parse(
      await host.call(
        'launchAdmission',
        {
          phase: input.phase,
          entryPoint: input.entryPoint,
          mode: input.mode,
          cwd,
          projectId: b.projectId,
          environmentId: b.environmentId,
          providerId: b.providerId,
          threadId: b.threadId,
          task: b.task,
          participant: b.participant,
          role: b.role,
          ...(b.contextPurpose ? { contextPurpose: b.contextPurpose } : {}),
          ...(b.contextDeclaration ? { contextDeclaration: b.contextDeclaration } : {}),
          ...(input.attemptId ? { attemptId: input.attemptId } : {}),
          collection,
        },
        { hostId: b.hostId, signal: input.signal },
      ),
    );
    if (
      response.binding.projectId !== b.projectId ||
      response.binding.environmentId !== b.environmentId ||
      response.binding.providerId !== b.providerId ||
      response.binding.threadId !== b.threadId ||
      response.binding.task !== b.task ||
      response.binding.participant !== b.participant ||
      response.binding.role !== b.role ||
      !isDeepStrictEqual(response.collection, collection)
    ) {
      throw new Error('Strict Host launch admission binding or collection identity mismatch');
    }
    if (response.status !== 'allowed') {
      throw new Error(
        `Launch refused (${response.code ?? 'policy-conflict'}): ${response.detail ?? 'Strict Host launch policy refused launch'}`,
      );
    }
    return response;
  };
  const recovery = registerDelivery(bb, store, onHost, {
    hostPolicyMode: async (b, signal) =>
      (
        await strictLaunchAdmission(b, {
          phase: 'mode',
          entryPoint: 'delivery',
          mode: 'resume',
          cwd: b.environmentPath,
          signal,
        })
      ).mode,
  });
  const participantTransitions = new Map<string, Promise<unknown>>();
  const withParticipantTransition = async <T>(parentId: string, operation: () => Promise<T>) => {
    const previous = participantTransitions.get(parentId);
    const work = (previous ?? Promise.resolve()).catch(() => {}).then(operation);
    participantTransitions.set(parentId, work);
    try {
      return await work;
    } finally {
      if (participantTransitions.get(parentId) === work) participantTransitions.delete(parentId);
    }
  };
  const syncChildNotifications = async (parent: Binding) => {
    for (const child of store
      .list()
      .filter((child) => child.parentThreadId === parent.threadId && child.phase !== 'archived')) {
      if (!child.threadId) {
        if (store.launchIntent(child)?.status === 'unknown')
          throw new Error('BB child notifications incomplete: unknown spawn requires operator recovery');
        continue;
      }
      const actual = await bb.sdk.threads.get({ threadId: child.threadId });
      if (
        actual.id !== child.threadId ||
        actual.projectId !== child.projectId ||
        actual.providerId !== child.providerId ||
        actual.parentThreadId !== parent.threadId ||
        actual.lifecycleOwnerThreadId !== child.lifecycleOwnerThreadId
      )
        throw new Error('BB child notification binding mismatch');
      const parentNotifications = store.delivery(parent.threadId!).paused ? 'off' : 'stuck';
      if (actual.parentNotifications === parentNotifications) continue;
      const updated = await bb.sdk.threads.update({ threadId: child.threadId!, parentNotifications });
      if (
        updated.id !== child.threadId ||
        updated.projectId !== child.projectId ||
        updated.providerId !== child.providerId ||
        updated.parentThreadId !== parent.threadId ||
        updated.lifecycleOwnerThreadId !== child.lifecycleOwnerThreadId ||
        updated.parentNotifications !== parentNotifications
      )
        throw new Error('BB child parent notifications were not confirmed');
    }
  };
  const stopWithChildNotifications = async (b: Binding, nativeStop = stopBbParticipant(bb, b)) => {
    const [stopping, notifications] = await Promise.allSettled([nativeStop, syncChildNotifications(b)]);
    if (stopping.status === 'rejected') throw stopping.reason;
    const error =
      notifications.status === 'rejected' ? String(notifications.reason?.message ?? notifications.reason) : null;
    const observation = await observeBbParticipant(bb, b);
    const confirmed =
      stopping.value.confirmed &&
      observation.view.state === 'alive' &&
      observation.status === 'idle' &&
      observation.thread?.status === 'idle' &&
      observation.thread.activeBackgroundAgentCount === 0 &&
      observation.thread.queuedMessageCount === 0;
    return { confirmed, observation, childNotifications: { complete: notifications.status === 'fulfilled', error } };
  };
  const withAdmittedLaunch = async <T>(target: Binding, launchEpoch: number, work: () => Promise<T>): Promise<T> => {
    recovery.recordAdmittedLaunch(target, launchEpoch);
    try {
      return await work();
    } finally {
      recovery.clearAdmittedLaunch(target, launchEpoch);
    }
  };
  const resumeDelivery = async (b: Binding, wake: boolean, epoch: number) => {
    const resumed = await recovery.resume(b, false, epoch);
    try {
      await syncChildNotifications(b);
    } catch (error) {
      recovery.pause(b, 'Child notifications unavailable; explicit resume is required');
      const stopped = await stopWithChildNotifications(b);
      if (!stopped.confirmed || !stopped.childNotifications.complete)
        bb.log.warn(
          `Promptobus resume rollback incomplete: ${stopped.childNotifications.error ?? 'parent Stop unconfirmed'}`,
        );
      throw error;
    }
    if (store.delivery(b.threadId!).paused || store.delivery(b.threadId!).epoch !== resumed.epoch)
      throw new Error('A newer Stop wins over child notification restore');
    if (wake) {
      return await withAdmittedLaunch(b, resumed.epoch, async () => {
        await recovery.run(b.threadId!);
        const state = store.delivery(b.threadId!);
        if (
          !state.paused &&
          state.epoch === resumed.epoch &&
          state.admittedLaunchPending &&
          typeof state.reason === 'string' &&
          /strict launch admission is required/.test(state.reason)
        ) {
          await recovery.run(b.threadId!);
        }
        return store.delivery(b.threadId!);
      });
    }
    recovery.recordAdmittedLaunch(b, resumed.epoch);
    return store.delivery(b.threadId!);
  };
  const sendPhaseAssignment = async (b: Binding, signal?: AbortSignal) => {
    const epoch = store.delivery(b.threadId!).epoch;
    b.phaseAssignmentPending = true;
    b.phaseAssignmentDelivery = { state: 'sending', epoch, queuedId: null, requestId: null, cancelledQueueIds: [] };
    store.save(b);
    signal?.throwIfAborted();
    const sent = await bb.sdk.threads.send({
      threadId: b.threadId!,
      mode: 'auto',
      input: [{ type: 'text', text: b.phaseAssignment!, mentions: [] }],
    });
    if (store.delivery(b.threadId!).paused || store.delivery(b.threadId!).epoch !== epoch)
      throw new Error('Stop superseded the fresh phase assignment');
    const current = store.thread(b.threadId!)!;
    const receipt = current.phaseAssignmentDelivery!;
    if (sent.delivery === 'sent' || receipt.state === 'sent') {
      receipt.state = 'sent';
      current.phaseAssignmentPending = false;
    } else if (sent.delivery === 'queued') {
      receipt.queuedId = sent.queuedMessage.id;
      if (receipt.cancelledQueueIds.includes(sent.queuedMessage.id)) {
        receipt.state = 'cancelled';
        store.save(current);
        recovery.pause(current, 'User cancelled the queued initial assignment');
        return sent;
      }
      receipt.state = 'queued';
    } else throw new Error('Fresh initial assignment delivery is unknown; complete context remains fenced');
    store.save(current);
    return sent;
  };
  const requirePredecessors = async (owner: Binding, workerId: string, reviewerId: string, signal?: AbortSignal) => {
    const worker = store.participant(owner.task, workerId);
    const reviewer = store.participant(owner.task, reviewerId);
    if (
      !worker?.threadId ||
      worker.phase !== 'ready' ||
      worker.role !== 'worker' ||
      !reviewer?.threadId ||
      reviewer.phase !== 'ready' ||
      reviewer.role !== REVIEWER ||
      worker.task !== owner.task ||
      reviewer.task !== owner.task ||
      worker.projectId !== owner.projectId ||
      reviewer.projectId !== owner.projectId ||
      worker.hostId !== owner.hostId ||
      reviewer.hostId !== owner.hostId ||
      worker.lifecycleOwnerThreadId !== owner.threadId ||
      reviewer.lifecycleOwnerThreadId !== owner.threadId
    )
      throw new Error('BB predecessor binding mismatch');
    await requireThread(worker, signal);
    await requireThread(reviewer, signal);
    return worker;
  };
  const checkStep = async (b: Binding, signal?: AbortSignal) => {
    if (b.role !== APPROVER) return;
    if (!b.predecessors) throw new Error('The approver requires explicit worker and reviewer predecessors');
    const owner = store.task(b.task);
    if (!owner?.threadId || owner.phase !== 'ready') throw new Error('Task has no ready plugin-owned orchestrator');
    await requireThread(owner, signal);
    await requirePredecessors(owner, b.predecessors.worker, b.predecessors.reviewer, signal);
    await onHost(b.phase === 'ready' ? b : owner, { operation: 'step', ...b.predecessors }, signal);
  };
  const authorize = async (context: PluginAgentToolContext, tool: string) => {
    context.signal.throwIfAborted();
    const b = store.thread(context.threadId);
    if (!b || b.phase !== 'ready') throw new Error('Promptobus participant is not bound');
    if (b.projectId !== context.projectId) throw new Error('BB project binding mismatch');
    if (!participantTools(b).includes(tool)) throw new Error('Tool is not available to this role');
    await requireThread(b, context.signal);
    await checkStep(b, context.signal);
    await admit(b, context.signal);
    context.signal.throwIfAborted();
    return b;
  };
  for (const [name, parameters, operation] of [
    ['promptobus_send', sendSchema, 'send'],
    ['promptobus_mailbox', mailboxSchema, 'mailbox'],
    ['promptobus_task', emptySchema, 'task'],
    ['promptobus_artifact', artifactSchema, 'artifact'],
  ] as const) {
    bb.agents.registerTool({
      name,
      description: `Promptobus ${operation} for the authenticated participant. Identity is supplied by the runtime.`,
      parameters,
      async execute(args, context) {
        const binding = await authorize(context, name);
        const result = await onHost(binding, { operation, args }, context.signal);
        if (operation === 'send')
          for (const recipient of (args as { to: string[] }).to) {
            const target = store.participant(binding.task, recipient);
            if (target?.threadId) void recovery.run(target.threadId);
          }
        return JSON.stringify(result);
      },
    });
  }
  bb.agents.registerTool({
    name: 'promptobus_host_context',
    description:
      'Read declared Host rules, skills, canonical catalog or bounded context resources. Identity is runtime-owned.',
    parameters: hostReadSchema,
    async execute(args, context) {
      const binding = await authorize(context, 'promptobus_host_context');
      return JSON.stringify(
        await host.call('hostContext', { binding, args }, { hostId: binding.hostId, signal: context.signal }),
      );
    },
  });
  bb.agents.registerTool({
    name: 'promptobus_host_call',
    description:
      'Call an admitted canonical Host tool by server/tool pair. Reviewer writes are mechanically refused before invocation.',
    parameters: hostCallSchema,
    async execute(args, context) {
      const binding = await authorize(context, 'promptobus_host_call');
      return JSON.stringify(
        await host.call('canonical', { binding, args }, { hostId: binding.hostId, signal: context.signal }),
      );
    },
  });
  bb.experimental_hooks.on('message.dispatch', async (context) => {
    const b = store.thread(context.thread.id);
    if (!b)
      return context.originPluginId === 'promptobus'
        ? { action: 'wait', reason: 'Waiting for authoritative Promptobus participant binding' }
        : { action: 'proceed' };
    if (
      b.phase === 'provisioning' &&
      b.bootstrap &&
      context.thread.projectId === b.projectId &&
      context.thread.providerId === b.providerId &&
      context.host?.id === b.hostId &&
      context.input.blocks.length === 1 &&
      context.input.blocks[0]?.type === 'text' &&
      context.input.text === b.bootstrap
    )
      return { action: 'proceed' };
    if (b.phase !== 'ready')
      return { action: 'wait', reason: `Promptobus binding is ${b.phase}; operator recovery is required` };
    const owned = context.queuedMessages.length
      ? context.queuedMessages
          .filter(
            (entry) =>
              entry.originPluginId === 'promptobus' || recovery.owns(b.threadId!, entry.content, entry.originPluginId),
          )
          .map((entry) =>
            entry.content
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join('\n'),
          )
      : context.originPluginId === 'promptobus' ||
          recovery.owns(b.threadId!, context.input.blocks, context.originPluginId)
        ? [context.input.text]
        : [];
    const system =
      context.initiator === 'system' || context.queuedMessages.some((entry) => entry.initiator === 'system');
    const automatic = owned.length > 0 || system;
    const epoch = store.delivery(b.threadId!).epoch;
    const grouped =
      automatic &&
      context.queuedMessages.length > 1 &&
      (owned.length > 0 || context.queuedMessages.some((entry) => entry.initiator !== 'system'));
    const fenced = () => {
      const state = store.delivery(b.threadId!);
      return state.paused || state.epoch !== epoch;
    };
    const refusal = () =>
      grouped
        ? {
            action: 'wait' as const,
            reason: 'Waiting for stopped or superseded automatic BB dispatch',
            sendAt: Date.now() + 1000,
          }
        : {
            action: 'reject' as const,
            message: owned.length
              ? recovery.rejection(b.threadId!, owned[0])
              : system && fenced()
                ? recovery.automaticRefusal
                : 'Promptobus dispatch was stopped or superseded; operator recovery is required',
          };
    const admits = () => {
      const state = store.delivery(b.threadId!);
      return (
        store.thread(b.threadId!)?.phase === 'ready' &&
        recovery.admits(b.threadId!, context.input.text, false) &&
        owned.every((text) => recovery.admits(b.threadId!, text)) &&
        (!automatic || (!state.paused && state.epoch === epoch))
      );
    };
    if (!admits()) return refusal();
    const controller = new AbortController(),
      signal = controller.signal;
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        (async () => {
          await requireThread(b, signal);
          signal.throwIfAborted();
          await onHost(b, { operation: 'check' }, signal);
          signal.throwIfAborted();
          await checkStep(b, signal);
          signal.throwIfAborted();
          await recovery.recheckMail(b, owned, epoch, signal);
          signal.throwIfAborted();
          await recovery.replay(b, signal);
          signal.throwIfAborted();
          await admit(b, signal);
          signal.throwIfAborted();
          const policy = await strictLaunchAdmission(b, {
            phase: 'mode',
            entryPoint: 'delivery',
            mode: 'resume',
            cwd: b.environmentPath,
            signal,
          });
          signal.throwIfAborted();
          if (policy.mode === 'strict') {
            const currentBinding = store.thread(b.threadId!) ?? b;
            const currentDelivery = store.delivery(b.threadId!);
            const isExplicitAdmitted =
              (currentDelivery.admittedLaunchPending && currentDelivery.admittedLaunchEpoch === epoch) ||
              (currentDelivery.admittedLaunchMarker !== null &&
                context.input.text.includes(currentDelivery.admittedLaunchMarker));
            const isAdmittedPendingPhase =
              currentBinding.phaseAssignmentPending === true &&
              currentBinding.phaseAssignmentDelivery?.epoch === epoch &&
              !!currentBinding.phaseAssignment &&
              context.input.text === currentBinding.phaseAssignment;
            if (!isExplicitAdmitted) {
              const observed = await observeBbParticipant(bb, currentBinding, signal);
              signal.throwIfAborted();
              const liveness = effectiveRuntimeLiveness(observed, store.delivery(b.threadId!));
              if (liveness === 'released' || (liveness !== 'live' && !isAdmittedPendingPhase)) {
                throw new Error(
                  liveness === 'released'
                    ? 'Current control blocked: BB runtime was released outside participant resume; strict launch admission is required'
                    : 'Current control blocked: BB runtime liveness is unknown; strict launch admission is required',
                );
              }
            }
          }
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Promptobus dispatch validation exceeded 5000 ms');
            controller.abort(error);
            reject(error);
          }, 5000);
        }),
      ]);
      if (!admits()) return refusal();
      return { action: 'proceed' };
    } catch (error) {
      const message = String((error as Error).message);
      return /Current control blocked|Launch refused|Strict Host launch admission|binding mismatch|task is closed|requires explicit|requires the shipped.*pipeline/i.test(
        message,
      )
        ? { action: 'reject', message }
        : { action: 'wait', reason: `Promptobus validation unavailable: ${message}`, sendAt: Date.now() + 1000 };
    } finally {
      clearTimeout(timer!);
    }
  });
  const displayOptions = {
    'display-label': {
      type: 'string',
      description: 'Card/task label or explicit related pair; defaults to the canonical task id.',
    },
    'display-subject': { type: 'string', description: 'Short display subject; defaults to the participant id.' },
    'repository-label': {
      type: 'string',
      description: 'Repository display label; defaults to the verified coordinator workspace name.',
    },
  } as const;
  const titleFor = (b: Binding) =>
    `${b.display?.label ?? b.task} · ${
      b.role === APPROVER ? 'Acceptance' : b.role === REVIEWER ? 'Review' : b.role[0].toUpperCase() + b.role.slice(1)
    } · ${b.display?.subject ?? b.participant}`;
  const nameEnvironment = async (b: Binding, provision: boolean) => {
    if (!provision) return { status: 'preserved', reason: 'existing environment' };
    const environment = await bb.sdk.environments.get({ environmentId: b.environmentId });
    if (environment.name?.trim()) return { status: 'preserved', reason: 'existing name', name: environment.name };
    if (environment.environmentProviderInstanceKey !== b.threadId)
      return { status: 'preserved', reason: 'ownership not confirmed' };
    if (
      store
        .list()
        .some(
          (other) =>
            other.environmentId === b.environmentId &&
            other.phase !== 'archived' &&
            (other.task !== b.task || other.participant !== b.participant),
        )
    )
      return { status: 'preserved', reason: 'shared environment' };
    for (let offset = 0; ; offset += 200) {
      const threads = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 200, offset });
      if (threads.some((thread) => thread.environmentId === b.environmentId && thread.id !== b.threadId))
        return { status: 'preserved', reason: 'shared environment' };
      if (threads.length < 200) break;
    }
    await requireThread(b);
    const current = await bb.sdk.environments.get({ environmentId: b.environmentId });
    if (current.name?.trim() || current.environmentProviderInstanceKey !== b.threadId)
      return { status: 'preserved', reason: 'metadata changed', name: current.name };
    const name = `${b.display?.label ?? b.task} · ${b.display?.repository ?? path.basename(b.root)}`;
    const updated = await bb.sdk.environments.update({ environmentId: b.environmentId, name });
    const confirmed = await bb.sdk.environments.get({ environmentId: b.environmentId });
    if (updated.id !== b.environmentId || updated.name !== name || confirmed.name !== name)
      throw new Error('BB environment naming was not confirmed');
    await requireThread(b);
    return { status: 'named', name };
  };
  const spawn = async (
    b: Binding,
    assignment: string,
    baseBranch?: string,
    environmentPath?: string,
    displayOverrides: Partial<NonNullable<Binding['display']>> = {},
    entryPoint: 'task-create' | 'participant-add' = 'participant-add',
  ) => {
    let recorded = false;
    const provision = Boolean(baseBranch || environmentPath);
    if (!provision) await admit(b);
    const prepare = provision || b.providerId === 'acp-cursor' || b.providerId === 'acp-opencode';
    const { model, reasoningLevel } = b.execution!;
    const intent = {
      attemptId: randomUUID(),
      assignment,
      model,
      reasoningLevel,
      ownerScope: undefined as { root: string; home: string } | undefined,
      ...(baseBranch ? { baseBranch } : {}),
      ...(environmentPath ? { environmentPath } : {}),
      status: 'requested' as const,
    };
    const preSpawnCwd = provision ? (environmentPath ?? b.root) : b.environmentPath;
    await strictLaunchAdmission(b, {
      phase: provision ? 'preflight' : 'final',
      entryPoint,
      mode: 'new',
      cwd: preSpawnCwd,
      attemptId: intent.attemptId,
    });
    store.launch(b, intent);
    const delivery = () =>
      createBbInstructionDelivery(b.role, {
        taskId: b.task,
        address: b.participant,
        environmentId: b.environmentId,
        workspace: b.environmentPath,
        assignment,
        launchContext: b.launchContext,
        evidenceManifest: b.evidenceManifest,
        commandAdmission: { format: COMMAND_ADMISSION_FORMAT, role: b.role },
        bridgeCheck:
          'First turn: call the bound promptobus_task with {} and promptobus_mailbox with {"mode":"read"}; use the returned message bodies; report a refusal once. No native fallback, substitute identity or diagnostic model session.',
        tools: Object.fromEntries(participantTools(b).map((name) => [name, name])),
      });
    const initialPrompt = () =>
      `${LAUNCH_HEADER}${intent.attemptId}\n${delivery().initialPrompt}\n\n${b.hostContext ? renderBbHostContext(b.hostContext) : ''}`;
    if (prepare)
      b.bootstrap = `Prepare the BB environment only. Do not use any tools, read files, edit files or perform an assignment. Reply READY and end the turn. Preparation token: ${randomUUID()}`;
    try {
      await checkStep(b);
      const scope = b.launchContext!.grant.scope;
      await currentControl(
        provision ? { ...b, environmentPath: scope.repository, branch: scope.branch, baseSha: scope.base } : b,
      );
      if (b.role === REVIEWER) await checkEvidence(b, store.task(b.task)!, undefined, !provision);
      const ownerScope = await host.call(
        'rootLaunch',
        { operation: 'begin', root: b.root, intent: intent.attemptId },
        { hostId: b.hostId },
      );
      intent.ownerScope = ownerScope;
      store.launch(b, intent);
      await checkStep(b);
      if (b.role === REVIEWER) await checkEvidence(b, store.task(b.task)!, undefined, !provision);
      await currentControl(
        provision ? { ...b, environmentPath: scope.repository, branch: scope.branch, baseSha: scope.base } : b,
      );
      const launch = async () => {
        const parentNotifications = b.parentThreadId && store.delivery(b.parentThreadId).paused ? 'off' : 'stuck';
        const thread = await bb.sdk.threads
          .spawn({
            projectId: b.projectId,
            environment: baseBranch
              ? {
                  type: 'host',
                  hostId: b.hostId,
                  workspace: { type: 'managed-worktree', baseBranch: { kind: 'named', name: baseBranch } },
                }
              : environmentPath
                ? { type: 'host', hostId: b.hostId, workspace: { type: 'unmanaged', path: environmentPath } }
                : { type: 'reuse', environmentId: b.environmentId },
            providerId: b.providerId,
            model,
            reasoningLevel,
            serviceTier: 'default',
            permissionMode: 'accept-edits',
            pluginMetadata: { launchAttemptId: intent.attemptId },
            ...(b.parentThreadId ? { parentThreadId: b.parentThreadId, parentNotifications } : {}),
            ...(b.lifecycleOwnerThreadId ? { lifecycleOwnerThreadId: b.lifecycleOwnerThreadId } : {}),
            prompt: b.bootstrap ?? initialPrompt(),
            title: titleFor(b),
          })
          .catch((error) => {
            store.launch(b, { ...intent, status: 'unknown' });
            throw error;
          });
        b.threadId = thread.id;
        store.save(b);
        recorded = true;
        store.launch(b, { ...intent, status: 'recorded' });
        if (b.parentThreadId && thread.parentNotifications !== parentNotifications)
          throw new Error('BB child parent notifications were not confirmed');
        return thread;
      };
      const thread = b.parentThreadId ? await withParticipantTransition(b.parentThreadId, launch) : await launch();
      b.threadId = thread.id;
      await host.call(
        'rootLaunch',
        { operation: 'complete', root: b.root, intent: intent.attemptId, threadId: thread.id, ownerScope },
        { hostId: b.hostId },
      );
      if (prepare) {
        b.phase = 'provisioning';
        store.save(b);
        await bb.experimental_hooks.recheck('message.dispatch');
        const prepared = await bb.sdk.threads.wait({ threadId: b.threadId, status: 'idle', timeoutMs: 120_000 });
        if (!prepared.matched) throw new Error('BB preparation did not become idle');
        const actual = await bb.sdk.threads.get({ threadId: b.threadId });
        if (
          actual.id !== b.threadId ||
          actual.projectId !== b.projectId ||
          actual.providerId !== b.providerId ||
          !actual.environmentId ||
          actual.parentThreadId !== b.parentThreadId ||
          actual.lifecycleOwnerThreadId !== b.lifecycleOwnerThreadId
        )
          throw new Error('BB provisioning binding mismatch');
        if (
          actual.status !== 'idle' ||
          actual.runtime.displayStatus !== 'idle' ||
          actual.activeBackgroundAgentCount !== 0 ||
          actual.archivedAt !== null ||
          actual.deletedAt !== null
        )
          throw new Error('BB preparation is not idle');
        if (!provision && actual.environmentId !== b.environmentId)
          throw new Error('BB preparation environment changed');
        b.environmentId = actual.environmentId;
        const environment = await recordBbWorkspace(bb, b, undefined, environmentPath);
        if (provision && (baseBranch ? !environment.managed : environment.managed))
          throw new Error('BB returned an unexpected managed environment mode');
        if (environmentPath) {
          const selected = await selectBbExecution(bb, b, {
            model: b.execution!.requestedModel,
            reasoningLevel,
            provider: b.execution!.providerSource === 'explicit' ? b.providerId : undefined,
          });
          if (selected.model !== model) throw new Error('BB preparation model selection changed');
          b.execution = { ...selected, reasoningSource: b.execution!.reasoningSource };
        }
        if (!(await stopBbParticipant(bb, b)).confirmed) throw new Error('BB preparation Stop was not confirmed');
        await prepareContext(b);
        await admit(b);
        if (b.evidenceManifest) {
          const source = await readBbGitStatus(bb, { environmentId: b.environmentId });
          if (
            source.outcome !== 'available' ||
            !source.workspace ||
            !('headSha' in source.workspace.checkout) ||
            source.workspace.checkout.headSha !== b.evidenceManifest.source
          )
            throw new Error('review evidence manifest: prepared snapshot source SHA mismatch');
        }
        await bb.sdk.threads.clearContext({ threadId: b.threadId });
        delete b.bootstrap;
        b.phase = 'pending';
        store.save(b);
        if (provision) await onHost(b, { operation: 'reserve', create: false, title: b.task });
      }
      await requireThread(b);
      if (provision && b.role === REVIEWER) {
        const workers = store
          .list()
          .filter(
            (other) =>
              other.task === b.task &&
              other.role === 'worker' &&
              other.phase === 'ready' &&
              other.environmentId === b.environmentId,
          );
        if (workers.length === 1 && workers[0].display) {
          await requireThread(workers[0]);
          b.display = bindingSchema.parse({ ...b, display: { ...workers[0].display, ...displayOverrides } }).display;
          store.save(b);
          const updated = await bb.sdk.threads.update({ threadId: b.threadId, title: titleFor(b) });
          if (updated.id !== b.threadId || updated.title !== titleFor(b))
            throw new Error('BB thread naming was not confirmed');
          await requireThread(b);
        }
      }
      if ((await bb.sdk.threads.get({ threadId: b.threadId })).title !== titleFor(b))
        throw new Error('BB thread naming was not confirmed');
      const naming = await nameEnvironment(b, provision);
      await checkStep(b);
      await admit(b);
      if (b.role === REVIEWER) await checkEvidence(b, store.task(b.task)!);
      await onHost(b, { operation: 'finalize' });
      await recovery.arm(b);
      if (store.delivery(b.threadId!).paused)
        throw new Error('Participant stopped during launch; operator recovery is required');
      b.phase = 'ready';
      store.save(b);
      if (b.parentThreadId)
        await withParticipantTransition(b.parentThreadId, () =>
          syncChildNotifications(store.thread(b.parentThreadId!)!),
        );
      if (prepare) {
        await strictLaunchAdmission(b, {
          phase: 'final',
          entryPoint,
          mode: 'new',
          cwd: b.environmentPath,
          attemptId: intent.attemptId,
        });
      }
      const sendEpoch = store.delivery(b.threadId!).epoch;
      await withAdmittedLaunch(b, sendEpoch, async () => {
        if (prepare) {
          b.phaseAssignment = initialPrompt();
          await sendPhaseAssignment(b);
        }
        await bb.experimental_hooks.recheck('message.dispatch');
      });
      store.launch(b, { ...intent, status: 'ready' });
      return {
        task: b.task,
        participant: b.participant,
        threadId: b.threadId,
        phase: b.phase,
        execution: b.execution,
        display: { title: titleFor(b), environment: naming },
      };
    } catch (error) {
      if (!recorded) b.threadId = null;
      b.phase = 'orphan';
      store.save(b);
      store.launch(b, { ...intent, status: recorded ? 'recorded' : 'unknown' });
      if (b.threadId) await bb.sdk.threads.stop({ threadId: b.threadId }).catch(() => {});
      throw error;
    }
  };
  const createOptions = {
    ...displayOptions,
    task: { type: 'string', required: true, description: 'Canonical v1 task id.' },
    title: { type: 'string', required: true, description: 'Task title.' },
    project: { type: 'string', required: true, description: 'Existing BB project id.' },
    environment: { type: 'string', required: true, description: 'Existing local coordinator environment id.' },
    model: { type: 'string', required: true, description: 'Explicit model from the selected BB provider.' },
    provider: {
      type: 'enum',
      values: SUPPORTED_PROVIDERS,
      description: 'Explicit BB provider; must match the role policy.',
    },
    'reasoning-level': {
      type: 'enum',
      values: reasoningSchema.options,
      description: 'Supported model reasoning level; defaults to its SDK catalog value.',
    },
    assignment: { type: 'string', required: true, stdin: true, description: 'Initial assignment text.' },
    'context-purpose': {
      type: 'enum',
      values: ['technical', 'user-facing', 'author-voice'],
      description: 'Owner-selected context purpose; new tasks default to technical.',
    },
    'context-file': {
      type: 'string',
      description: 'JSON file declaring the complete additional skills and exact resources for this participant.',
    },
    'launch-context': {
      type: 'string',
      description:
        'Required bounded JSON: complete role literal, owned/read roots, grant, current control route, preparation and owner quota policy.',
    },
  } as const;
  const participantOptions = {
    task: createOptions.task,
    participant: { type: 'string', required: true, description: 'Independent participant id.' },
  } as const;
  const boundParticipant = (task: string, participant: string) => {
    const b = store.participant(task, participant);
    if (!b || !b.threadId) throw new Error('Participant has no recorded BB thread');
    return b;
  };
  const archiving = new Set<string>();
  bb.cli.register(
    defineCli({
      name: 'promptobus',
      summary: 'Local engine-backed BB task participants.',
      commands: {
        doctor: cliCommand({
          summary: 'Check both plugin release sources, versions and SDK compatibility without changing installation.',
          async run(_input, context) {
            const { plugins } = await bb.sdk.plugins.list({ signal: context.signal });
            const entries = await Promise.all(
              ['promptobus', 'promptobus-native-panel']
                .filter((id) => plugins.some((plugin) => plugin.id === id))
                .map(async (pluginId) => {
                  try {
                    return [pluginId, await bb.sdk.plugins.getSource({ pluginId, signal: context.signal })] as const;
                  } catch (error) {
                    if (
                      error instanceof Error &&
                      error.name === 'BbHttpError' &&
                      'status' in error &&
                      error.status === 404 &&
                      'body' in error &&
                      typeof error.body === 'object' &&
                      error.body !== null &&
                      'error' in error.body &&
                      error.body.error === 'unknown plugin'
                    )
                      return [pluginId, undefined] as const;
                    throw error;
                  }
                }),
            );
            const report = inspectInstallation(plugins, Object.fromEntries(entries), BUILD_IDENTITY);
            return { exitCode: report.status === 'complete' ? 0 : 1, stdout: JSON.stringify(report, null, 2) };
          },
        }),
        'root lookup': cliCommand({
          summary:
            'Resolve one ordinary native root from latest public identities and complete managed launch history.',
          options: {
            root: {
              type: 'string',
              required: true,
              description: 'Canonical owner workspace approved for the root profile.',
            },
            'native-thread': {
              type: 'string',
              required: true,
              description: 'Actual native thread from the first owned transcript record.',
            },
          },
          async run({ options }, context) {
            const local = (await bb.sdk.system.config({ signal: context.signal })).primaryHostId;
            if (!local) throw new Error('Root lookup requires the local host');
            const scope = await host.call(
              'rootScope',
              { root: options.root },
              { hostId: local, signal: context.signal },
            );
            if (scope.root !== options.root) throw new Error('Root lookup canonical workspace changed');
            const result = await lookupBbRoot(bb, store, {
              root: scope.root,
              home: scope.home,
              nativeThreadId: options['native-thread'],
              hostId: local,
              signal: context.signal,
              resolveOwnerScope: (executionPath) =>
                host.call('rootScope', { root: executionPath }, { hostId: local, signal: context.signal }),
            });
            const current = await host.call(
              'rootScope',
              { root: options.root },
              { hostId: local, signal: context.signal },
            );
            if (current.root !== scope.root || current.home !== scope.home)
              throw new Error('Canonical owner workspace or store changed during root lookup');
            return { exitCode: 0, stdout: JSON.stringify({ ...result, root: scope.root, home: scope.home }) };
          },
        }),
        'control publish': cliCommand({
          summary: 'Explicitly initialize or revision-check owner current authority; never grants BB permissions.',
          options: {
            task: createOptions.task,
            input: {
              type: 'string',
              required: true,
              stdin: true,
              description:
                'Complete owner-declared reference, confirmation, flags and active grants JSON; at most 1 MiB.',
            },
            initialize: {
              type: 'boolean',
              description: 'Explicit bootstrap before canonical task creation; no inferred owner confirmation.',
            },
            'expected-revision': {
              type: 'string',
              description: 'Exact positive revision for updates; required without --initialize.',
            },
          },
          async run({ options }, context) {
            if (Buffer.byteLength(options.input) > 1024 * 1024)
              throw new Error('Current control publication exceeds 1 MiB');
            let input: unknown;
            try {
              input = JSON.parse(options.input);
            } catch {
              throw new Error('Current control publication requires JSON');
            }
            const parsed = controlPublicationSchema.safeParse(input);
            if (!parsed.success)
              throw new Error(
                'Current control publication requires the complete strict reference, confirmation, flags and active grant schema',
              );
            const publication = parsed.data;
            if (publication.reference.owner.task !== options.task)
              throw new Error('Current control owner task mismatch');
            const initialize = options.initialize === true;
            const revision = options['expected-revision'];
            if (initialize ? revision !== undefined : revision === undefined || !/^[1-9][0-9]*$/.test(revision))
              throw new Error('Select --initialize or an exact --expected-revision');
            const expectedRevision = initialize ? null : Number(revision);
            if (expectedRevision !== null && !Number.isSafeInteger(expectedRevision))
              throw new Error('Current control revision must be a safe positive integer');
            const binding = initialize ? undefined : store.task(options.task);
            if (!initialize && !binding)
              throw new Error('Current control update requires the persisted task owner binding');
            let denyOnly = true;
            if (binding?.phase === 'ready') {
              const observation = await observeBbParticipant(bb, binding, context.signal);
              denyOnly =
                observation.view.state !== 'alive' ||
                !['idle', 'active'].includes(observation.status) ||
                !['idle', 'active'].includes(observation.thread?.status ?? 'unknown');
            }
            const local = (await bb.sdk.system.config({ signal: context.signal })).primaryHostId;
            if (!local || publication.reference.owner.hostId !== local || (binding && binding.hostId !== local))
              throw new Error('Current control requires the declared local host');
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                await host.call(
                  'controlPublish',
                  { publication, initialize, expectedRevision, denyOnly, ...(binding ? { binding } : {}) },
                  { hostId: local, signal: context.signal },
                ),
              ),
            };
          },
        }),
        'runtime describe': cliCommand({
          summary: 'Read executing server and selected host build identities; incomplete exits 1.',
          options: {
            host: {
              type: 'string',
              description: 'Host id; defaults to the invoking thread environment, otherwise the primary host.',
            },
            json: { type: 'boolean', description: 'Emit JSON (also the default output).' },
          },
          async run({ options }, context) {
            const signal = context.signal;
            signal?.throwIfAborted();
            let hostId = options.host ?? null;
            let identity = null;
            let reason = 'host-unavailable-or-incompatible';
            try {
              if (!hostId && context.threadId) {
                const thread = await bb.sdk.threads.get({ threadId: context.threadId, signal });
                if (!thread.environmentId) throw new Error('Thread has no environment');
                hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId, signal })).hostId;
              } else if (!hostId) hostId = (await bb.sdk.system.config({ signal })).primaryHostId;
              signal?.throwIfAborted();
              if (hostId) {
                identity = (await host.call('runtimeDescribe', {}, { hostId, signal, timeoutMs: 5000 })).identity;
                reason = !identity
                  ? 'host-unbuilt'
                  : !BUILD_IDENTITY
                    ? 'server-unbuilt'
                    : identity.buildId !== BUILD_IDENTITY.buildId || identity.inputSha256 !== BUILD_IDENTITY.inputSha256
                      ? 'build-mismatch'
                      : 'matching';
              }
            } catch {
              signal?.throwIfAborted();
            }
            signal?.throwIfAborted();
            const complete = reason === 'matching';
            return {
              exitCode: complete ? 0 : 1,
              stdout: JSON.stringify(
                {
                  status: complete ? 'complete' : 'incomplete',
                  server: { identity: BUILD_IDENTITY },
                  host: { id: hostId, identity, reason },
                },
                null,
                2,
              ),
            };
          },
        }),
        'coordinator storage': cliCommand({
          summary: 'Discover the actual local controller thread storage without provisioning or model calls.',
          options: {
            thread: {
              type: 'string',
              required: true,
              description: 'Existing controller thread with a local environment.',
            },
          },
          async run({ options }, context) {
            const location = await bb.sdk.threads.storageLocation({ threadId: options.thread, signal: context.signal });
            const local = (await bb.sdk.system.config({ signal: context.signal })).primaryHostId;
            if (
              !local ||
              location.hostId !== local ||
              !path.isAbsolute(location.storageRootPath) ||
              path.dirname(location.storageRootPath) === location.storageRootPath ||
              path.resolve(location.storageRootPath) !== location.storageRootPath
            )
              throw new Error('A local controller storage location is required');
            return { exitCode: 0, stdout: JSON.stringify({ threadId: options.thread, ...location }) };
          },
        }),
        'message-order rebuild': cliCommand({
          summary: 'Rebuild retained journal ordering after backup and writer quiescence; starts no actors.',
          options: {
            environment: {
              type: 'string',
              required: true,
              description: 'Existing stable local unmanaged coordinator environment.',
            },
          },
          async run({ options }, context) {
            const environment = await bb.sdk.environments.get({
              environmentId: options.environment,
              signal: context.signal,
            });
            const local = (await bb.sdk.system.config({ signal: context.signal })).primaryHostId;
            if (
              !environment?.path ||
              environment.id !== options.environment ||
              !local ||
              environment.hostId !== local ||
              environment.managed ||
              !path.isAbsolute(environment.path) ||
              path.dirname(environment.path) === environment.path ||
              path.resolve(environment.path) !== environment.path
            )
              throw new Error('A stable local unmanaged coordinator environment is required');
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                await host.call(
                  'messageOrderRebuild',
                  { root: environment.path },
                  { hostId: local, signal: context.signal },
                ),
              ),
            };
          },
        }),
        'task create': cliCommand({
          summary: 'Create a local task and bind a new Codex orchestrator thread.',
          options: createOptions,
          async run({ options }, context) {
            const contextDeclaration = contextFile(options['context-file']);
            const environment = await bb.sdk.environments.get({
              environmentId: options.environment,
              signal: context.signal,
            });
            const local = (await bb.sdk.system.config()).primaryHostId;
            if (!environment.path || !local || environment.hostId !== local || environment.managed)
              throw new Error('A stable local unmanaged coordinator environment is required');
            const b = bindingSchema.parse({
              task: options.task,
              participant: ORCHESTRATOR,
              role: ORCHESTRATOR,
              projectId: options.project,
              environmentId: options.environment,
              environmentPath: environment.path,
              hostId: local,
              providerId: 'codex',
              root: environment.path,
              token: randomUUID(),
              threadId: null,
              phase: 'pending',
              contextPurpose: options['context-purpose'] ?? 'technical',
              ...(contextDeclaration ? { contextDeclaration } : {}),
              display: {
                label: options['display-label'] ?? options.task,
                subject: options['display-subject'] ?? options.title,
                repository: options['repository-label'] ?? path.basename(environment.path),
              },
            });
            await recordBbWorkspace(bb, b, context.signal);
            b.execution = await selectBbExecution(
              bb,
              b,
              { model: options.model, provider: options.provider, reasoningLevel: options['reasoning-level'] },
              context.signal,
            );
            b.providerId = b.execution.providerId;
            const hostPreflight = await strictLaunchAdmission(b, {
              phase: 'preflight',
              entryPoint: 'task-create',
              mode: 'new',
              cwd: b.environmentPath,
              signal: context.signal,
            });
            b.hostPolicyMode = hostPreflight.mode;
            await prepareContext(b, context.signal);
            b.launchContext = validateLaunchContext(
              b,
              boundedJson(options['launch-context'], 'launch context'),
              participantTools(b),
            );
            const origin =
              'experimental_openObservedNativeThread' in bb &&
              typeof bb.experimental_openObservedNativeThread === 'function'
                ? context.threadId
                : undefined;
            const nativeVersion =
              'experimental_observedNativeProtocolVersion' in bb && bb.experimental_observedNativeProtocolVersion === 2
                ? 2
                : 1;
            const location = origin
              ? await bb.sdk.threads.storageLocation({ threadId: origin, signal: context.signal })
              : null;
            await admit(b, context.signal);
            store.reserve(b, true);
            try {
              const result = (await onHost(
                b,
                {
                  operation: 'reserve',
                  create: true,
                  title: options.title,
                  ...(origin && location?.hostId === b.hostId
                    ? {
                        bbObservation: {
                          threadId: origin,
                          storage: location.storageRootPath,
                          protocol: 'native',
                          nativeVersion,
                        },
                      }
                    : {}),
                },
                context.signal,
              )) as { root: string };
              b.root = result.root;
              store.save(b);
              return {
                exitCode: 0,
                stdout: JSON.stringify(await spawn(b, options.assignment, undefined, undefined, {}, 'task-create')),
              };
            } catch (error) {
              b.phase = 'orphan';
              store.save(b);
              throw error;
            }
          },
        }),
        'participant add': cliCommand({
          summary: 'Bind a new role thread to an existing plugin-owned task.',
          options: {
            ...participantOptions,
            ...displayOptions,
            role: { type: 'enum', values: roleSchema.options, required: true, description: 'Instruction role.' },
            model: createOptions.model,
            provider: createOptions.provider,
            'reasoning-level': createOptions['reasoning-level'],
            assignment: createOptions.assignment,
            'context-purpose': createOptions['context-purpose'],
            'context-file': createOptions['context-file'],
            'launch-context': createOptions['launch-context'],
            'evidence-manifest': {
              type: 'string',
              description:
                'Required reviewer original-artifact manifest JSON; every part must be readable before launch.',
            },
            environment: {
              type: 'string',
              description: 'Reuse an existing local BB environment; defaults to the coordinator.',
            },
            'environment-path': {
              type: 'string',
              description: 'Provision an existing absolute local Git worktree path in this task project.',
            },
            'new-environment': { type: 'boolean', description: 'Let BB create and own a managed worktree.' },
            'base-branch': { type: 'string', description: 'Required branch for a new managed worktree.' },
            worker: {
              type: 'string',
              description: 'Required for approver: recorded worker participant for this subject.',
            },
            reviewer: {
              type: 'string',
              description: 'Required for approver: recorded isolated reviewer of the same subject.',
            },
          },
          async run({ options }, context) {
            const contextDeclaration = contextFile(options['context-file']);
            const owner = store.task(options.task);
            if (!owner || owner.phase !== 'ready') throw new Error('Task has no ready plugin-owned orchestrator');
            if (options.role === ORCHESTRATOR) throw new Error('The task already has its orchestrator');
            if (
              options['environment-path'] !== undefined
                ? options.environment !== undefined ||
                  options['new-environment'] ||
                  options['base-branch'] !== undefined
                : options['new-environment']
                  ? options.environment || !options['base-branch']
                  : options['base-branch']
            ) {
              throw new Error(
                'Select either --environment, --environment-path or --new-environment with --base-branch',
              );
            }
            const environmentPath = options['environment-path'];
            if (environmentPath !== undefined && (!environmentPath.trim() || !path.isAbsolute(environmentPath)))
              throw new Error('--environment-path requires an absolute local path');
            const provision = Boolean(options['new-environment'] || environmentPath);
            await requireThread(owner, context.signal);
            await onHost(owner, { operation: 'check' }, context.signal);
            let worker: Binding | undefined;
            if (options.role === APPROVER) {
              if (!options.worker || !options.reviewer)
                throw new Error('The approver requires --worker and --reviewer');
              worker = await requirePredecessors(owner, options.worker, options.reviewer, context.signal);
              await onHost(
                owner,
                { operation: 'step', worker: options.worker, reviewer: options.reviewer },
                context.signal,
              );
            } else if (options.worker || options.reviewer)
              throw new Error('Predecessors are only selected for the approver');
            const sharedWorkers =
              options.role === REVIEWER && !provision
                ? store
                    .list()
                    .filter(
                      (other) =>
                        other.task === owner.task &&
                        other.role === 'worker' &&
                        other.phase === 'ready' &&
                        other.environmentId === (options.environment ?? owner.environmentId),
                    )
                : [];
            const inherited = worker?.display ?? (sharedWorkers.length === 1 ? sharedWorkers[0].display : undefined);
            const b = bindingSchema.parse({
              ...owner,
              participant: options.participant,
              role: options.role,
              ...(contextDeclaration ? { contextDeclaration } : {}),
              ...(options['context-purpose'] !== undefined ? { contextPurpose: options['context-purpose'] } : {}),
              display: {
                label: options['display-label'] ?? inherited?.label ?? owner.display?.label ?? options.task,
                subject: options['display-subject'] ?? inherited?.subject ?? options.participant,
                repository:
                  options['repository-label'] ??
                  inherited?.repository ??
                  owner.display?.repository ??
                  path.basename(owner.root),
              },
              providerId: options.role === REVIEWER ? REVIEWER_PROVIDER : 'codex',
              token: randomUUID(),
              threadId: null,
              phase: 'pending',
              parentThreadId: worker?.threadId ?? owner.threadId,
              lifecycleOwnerThreadId: owner.threadId,
              environmentId: options.environment ?? owner.environmentId,
              environmentOwner: options['new-environment'] ? 'bb' : 'existing',
            });
            if (!contextDeclaration) delete b.contextDeclaration;
            delete b.predecessors;
            if (options.role === APPROVER) b.predecessors = { worker: options.worker!, reviewer: options.reviewer! };
            delete b.preservation;
            delete b.hostContext;
            delete b.launchContext;
            delete b.evidenceManifest;
            delete b.phaseAssignment;
            delete b.phaseAssignmentPending;
            delete b.phaseAssignmentDelivery;
            if (!provision) await recordBbWorkspace(bb, b, context.signal);
            b.execution = await selectBbExecution(
              bb,
              provision ? { ...b, environmentOwner: 'bb' } : b,
              { model: options.model, provider: options.provider, reasoningLevel: options['reasoning-level'] },
              context.signal,
            );
            b.providerId = b.execution.providerId;
            const hostPreflight = await strictLaunchAdmission(b, {
              phase: 'preflight',
              entryPoint: 'participant-add',
              mode: 'new',
              cwd: provision ? (environmentPath ? path.normalize(environmentPath) : owner.root) : b.environmentPath,
              signal: context.signal,
            });
            b.hostPolicyMode = hostPreflight.mode;
            if (!provision) await prepareContext(b, context.signal);
            b.launchContext = boundedJson(options['launch-context'], 'launch context') as Binding['launchContext'];
            if (!provision) await admit(b, context.signal);
            else {
              const declared = launchContextSchema.parse(b.launchContext);
              b.launchContext = validateLaunchContext(
                {
                  ...b,
                  environmentPath: declared.grant.scope.repository,
                  branch: declared.grant.scope.branch,
                  baseSha: declared.grant.scope.base,
                },
                declared,
                participantTools(b),
              );
            }
            if (b.role === REVIEWER) {
              b.evidenceManifest = boundedJson(
                options['evidence-manifest'],
                'review evidence manifest',
              ) as Binding['evidenceManifest'];
              await checkEvidence(b, owner, context.signal, !provision);
            } else if (options['evidence-manifest'] !== undefined)
              throw new Error('review evidence manifest is only used for a reviewer');
            if (b.predecessors) await onHost(owner, { operation: 'step', ...b.predecessors }, context.signal);
            if (store.task(options.task)?.phase !== 'ready')
              throw new Error('Task orchestrator is no longer ready for a child launch');
            store.reserve(b, false);
            try {
              if (!provision)
                await onHost(b, { operation: 'reserve', create: false, title: options.task }, context.signal);
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  await spawn(
                    b,
                    options.assignment,
                    options['base-branch'],
                    environmentPath && path.normalize(environmentPath),
                    {
                      ...(options['display-label'] !== undefined ? { label: options['display-label'] } : {}),
                      ...(options['display-subject'] !== undefined ? { subject: options['display-subject'] } : {}),
                      ...(options['repository-label'] !== undefined ? { repository: options['repository-label'] } : {}),
                    },
                  ),
                ),
              };
            } catch (error) {
              b.phase = 'orphan';
              store.save(b);
              throw error;
            }
          },
        }),
        'participant get': cliCommand({
          summary: 'Resolve SDK state before returning a plain SessionView.',
          options: participantOptions,
          async run({ options }, context) {
            const b = boundParticipant(options.task, options.participant);
            const observation = await observeBbParticipant(bb, b, context.signal);
            const currentExecution =
              observation.view.state === 'alive'
                ? await bb.sdk.threads.defaultExecutionOptions({ threadId: b.threadId!, signal: context.signal })
                : null;
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                participant: b.participant,
                phase: b.phase,
                environmentId: b.environmentId,
                environmentPath: b.environmentPath,
                hostId: b.hostId,
                branch: b.branch,
                baseSha: b.baseSha,
                parentThreadId: b.parentThreadId,
                lifecycleOwnerThreadId: b.lifecycleOwnerThreadId,
                execution: b.execution ?? null,
                currentExecution,
                ...observation,
              }),
            };
          },
        }),
        'routing inspect': cliCommand({
          summary: 'Read scoped BB provider/model selection and account windows without launching.',
          options: {
            environment: createOptions.environment,
            model: createOptions.model,
            provider: createOptions.provider,
            'reasoning-level': createOptions['reasoning-level'],
            role: { type: 'enum', values: roleSchema.options, required: true, description: 'Role policy to check.' },
          },
          async run({ options }, context) {
            const environment = await bb.sdk.environments.get({
              environmentId: options.environment,
              signal: context.signal,
            });
            const local = (await bb.sdk.system.config()).primaryHostId;
            if (!local || environment.hostId !== local) throw new Error('A local BB environment is required');
            const execution = await selectBbExecution(
              bb,
              { role: options.role, hostId: local, environmentId: environment.id, environmentOwner: 'existing' },
              { model: options.model, provider: options.provider, reasoningLevel: options['reasoning-level'] },
              context.signal,
            );
            return { exitCode: 0, stdout: JSON.stringify(execution) };
          },
        }),
        'evidence upload': cliCommand({
          summary: 'Land complete bounded UTF-8 evidence as original opaque parts and return actual artifact IDs.',
          options: {
            task: createOptions.task,
            file: { type: 'string', required: true, description: 'Exact file inside declared owned roots.' },
            to: {
              type: 'string',
              required: true,
              description: 'Existing canonical recipient; no participant is started.',
            },
          },
          async run({ options }, context) {
            const b = store.task(options.task);
            if (!b || b.phase !== 'ready') throw new Error('Task has no ready plugin-owned orchestrator');
            await requireThread(b, context.signal);
            await admit(b, context.signal);
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                await onHost(b, { operation: 'uploadEvidence', file: options.file, to: options.to }, context.signal),
              ),
            };
          },
        }),
        'task accept': cliCommand({
          summary:
            'Record logical exact-source acceptance after independent PASS and current passing evidence; does not close or stop the task.',
          options: {
            task: createOptions.task,
            reviewer: { type: 'string', required: true, description: 'Bound independent reviewer participant id.' },
            result: {
              type: 'string',
              required: true,
              description: 'Exact latest canonical reviewer result message id.',
            },
          },
          async run({ options }, context) {
            const owner = store.task(options.task),
              reviewer = store.participant(options.task, options.reviewer);
            if (
              !owner?.threadId ||
              owner.phase !== 'ready' ||
              !reviewer?.threadId ||
              reviewer.phase !== 'ready' ||
              reviewer.role !== REVIEWER ||
              reviewer.threadId === owner.threadId ||
              reviewer.projectId !== owner.projectId ||
              reviewer.hostId !== owner.hostId ||
              reviewer.lifecycleOwnerThreadId !== owner.threadId
            )
              throw new Error('Logical acceptance requires the ready owner and an independent bound reviewer');
            await requireThread(owner, context.signal);
            await requireThread(reviewer, context.signal);
            await admit(owner, context.signal);
            await checkEvidence(reviewer, owner, context.signal, true, true);
            await admit(owner, context.signal);
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                await onHost(owner, { operation: 'accept', reviewer, resultId: options.result }, context.signal),
              ),
            };
          },
        }),
        'participant stop': cliCommand({
          summary: 'Request Stop and check fresh runtime state; preserve the environment.',
          options: participantOptions,
          async run({ options }) {
            const b = boundParticipant(options.task, options.participant);
            recovery.pause(b, 'Operator Stop; explicit resume is required');
            recovery.markReleased(b, 'Operator Stop; explicit resume is required');
            const stopping = stopBbParticipant(bb, b);
            void stopping.catch(() => {});
            return withParticipantTransition(b.threadId!, async () => {
              await recovery
                .cancelQueued(b)
                .catch((error) => bb.log.warn(`Promptobus queued wake retained: ${(error as Error).message}`));
              const result = await stopWithChildNotifications(b, stopping);
              return {
                exitCode: result.confirmed && result.childNotifications.complete ? 0 : 1,
                stdout: JSON.stringify({ ...result, deliveryPaused: true }),
                stderr: result.childNotifications.error ?? '',
              };
            });
          },
        }),
        'participant resume': cliCommand({
          summary: 'Explicitly re-enable bounded delivery, or supply a fresh complete phase for the same actor.',
          options: {
            ...participantOptions,
            'launch-context': createOptions['launch-context'],
            assignment: { ...createOptions.assignment, required: false },
            'evidence-manifest': {
              type: 'string',
              description: 'Complete original manifest for a fresh reviewer phase.',
            },
          },
          async run({ options }, context) {
            const b = boundParticipant(options.task, options.participant);
            if (!b.launchContext || b.launchContext.control.mode !== 'current')
              throw new Error(
                'Current control blocked: legacy binding requires explicit new-task migration; retain its status and evidence',
              );
            const startEpoch = store.delivery(b.threadId!).epoch;
            return withParticipantTransition(b.threadId!, async () => {
              if (store.delivery(b.threadId!).epoch !== startEpoch) throw new Error('A newer Stop wins over resume');
              await requireThread(b, context.signal);
              await onHost(b, { operation: 'check' }, context.signal);
              if (options['launch-context'] !== undefined) {
                if (!options.assignment || !b.launchContext)
                  throw new Error('A fresh phase requires its complete assignment and previous bounded grant');
                if (b.role === REVIEWER && options['evidence-manifest'] === undefined)
                  throw new Error('review evidence manifest is required before a fresh phase');
                const next = bindingSchema.parse({
                  ...b,
                  launchContext: boundedJson(options['launch-context'], 'launch context'),
                  ...(b.role === REVIEWER
                    ? { evidenceManifest: boundedJson(options['evidence-manifest'], 'review evidence manifest') }
                    : {}),
                });
                next.launchContext = validateLaunchContext(next, next.launchContext, participantTools(next));
                if (
                  next.launchContext.grant.token === b.launchContext.grant.token ||
                  next.launchContext.grant.phase === b.launchContext.grant.phase
                ) {
                  throw new Error('A terminal grant requires a fresh token and bounded phase; old token cannot resume');
                }
                await currentControl(next, context.signal, b.launchContext.grant);
                await strictLaunchAdmission(next, {
                  phase: 'final',
                  entryPoint: 'participant-resume',
                  mode: 'resume',
                  cwd: next.environmentPath,
                  signal: context.signal,
                });
                if (b.role === REVIEWER) await checkEvidence(next, store.task(b.task)!, context.signal);
                if (store.delivery(b.threadId!).epoch !== startEpoch)
                  throw new Error('A newer Stop wins over phase transfer');
                const transferEpoch = recovery.pause(b, 'Fresh bounded phase transfer').epoch;
                const stopped = await stopWithChildNotifications(b);
                if (!stopped.confirmed || !stopped.childNotifications.complete)
                  throw new Error(stopped.childNotifications.error ?? 'Fresh phase Stop was not confirmed');
                await bb.sdk.threads.clearContext({ threadId: b.threadId!, signal: context.signal });
                await admit(next, context.signal);
                if (b.role === REVIEWER) await checkEvidence(next, store.task(b.task)!, context.signal);
                await onHost(next, { operation: 'assignment' }, context.signal);
                const intent = store.launchIntent(next)!;
                const delivery = createBbInstructionDelivery(next.role, {
                  taskId: next.task,
                  address: next.participant,
                  environmentId: next.environmentId,
                  workspace: next.environmentPath,
                  assignment: options.assignment,
                  launchContext: next.launchContext,
                  evidenceManifest: next.evidenceManifest,
                  commandAdmission: { format: COMMAND_ADMISSION_FORMAT, role: next.role },
                  tools: Object.fromEntries(participantTools(next).map((name) => [name, name])),
                });
                const prompt = `${LAUNCH_HEADER}${intent.attemptId}\n${delivery.initialPrompt}\n\n${next.hostContext ? renderBbHostContext(next.hostContext) : ''}`;
                next.phaseAssignment = prompt;
                next.phaseAssignmentPending = true;
                store.save(next);
                const resumed = await resumeDelivery(next, false, transferEpoch);
                let sent;
                try {
                  if (store.delivery(next.threadId!).paused)
                    throw new Error('Fresh phase remains paused; no assignment sent');
                  sent = await sendPhaseAssignment(next, context.signal);
                } finally {
                  recovery.clearAdmittedLaunch(next, resumed.epoch);
                }
                store.launch(next, { ...intent, assignment: options.assignment });
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ...store.delivery(next.threadId!),
                    phase: next.launchContext.grant.phase,
                    sent,
                  }),
                };
              }
              if (options.assignment !== undefined || options['evidence-manifest'] !== undefined)
                throw new Error('Fresh assignment/evidence requires --launch-context');
              await admit(b, context.signal);
              await strictLaunchAdmission(b, {
                phase: 'final',
                entryPoint: 'participant-resume',
                mode: 'resume',
                cwd: b.environmentPath,
                signal: context.signal,
              });
              if (b.phaseAssignmentPending) {
                if (!b.phaseAssignment) throw new Error('Pending initial assignment has no complete context');
                if (b.phaseAssignmentDelivery?.state === 'queued')
                  throw new Error('Complete initial assignment is still queued; cancel or wait before retry');
                if (b.role === REVIEWER) await checkEvidence(b, store.task(b.task)!, context.signal);
                const resumed = await resumeDelivery(b, false, startEpoch);
                let sent;
                try {
                  sent = await sendPhaseAssignment(b, context.signal);
                } finally {
                  recovery.clearAdmittedLaunch(b, resumed.epoch);
                }
                return { exitCode: 0, stdout: JSON.stringify({ ...store.delivery(b.threadId!), sent }) };
              }
              return { exitCode: 0, stdout: JSON.stringify(await resumeDelivery(b, true, startEpoch)) };
            });
          },
        }),
        'recovery run': cliCommand({
          summary:
            'Reconcile recorded threads, history and canonical unread mail without resuming paused participants.',
          async run(_args, context) {
            for (const b of store.list())
              if (b.threadId && b.phase === 'ready') {
                if (store.delivery(b.threadId).paused)
                  await withParticipantTransition(b.threadId, () => syncChildNotifications(b));
                await recovery.run(b.threadId, context.signal);
              }
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                store
                  .list()
                  .filter((b) => b.threadId)
                  .map((b) => ({
                    participant: b.participant,
                    task: b.task,
                    phase: b.phase,
                    delivery: store.delivery(b.threadId!),
                  })),
              ),
            };
          },
        }),
        'participant archive': cliCommand({
          summary: 'Stop, preserve a complete workspace snapshot in the coordinator, then archive through BB.',
          options: participantOptions,
          async run({ options }, context) {
            let b = boundParticipant(options.task, options.participant);
            if (b.phase === 'archived')
              return { exitCode: 0, stdout: JSON.stringify({ phase: b.phase, preservation: b.preservation }) };
            if (b.phase !== 'ready' && b.phase !== 'archiving')
              throw new Error('Participant is not ready for preservation');
            if (store.list().some((child) => child.lifecycleOwnerThreadId === b.threadId && child.phase !== 'archived'))
              throw new Error('Preserve and archive lifecycle children first');
            for (let offset = 0; ; offset += 200) {
              const threads = await bb.sdk.threads.list({
                archived: false,
                includeHidden: true,
                limit: 200,
                offset,
                signal: context.signal,
              });
              if (threads.some((thread) => thread.lifecycleOwnerThreadId === b.threadId))
                throw new Error('A BB lifecycle child is still unarchived');
              if (threads.length < 200) break;
            }
            b = boundParticipant(options.task, options.participant);
            if (b.phase === 'archived')
              return { exitCode: 0, stdout: JSON.stringify({ phase: b.phase, preservation: b.preservation }) };
            if (b.phase !== 'ready' && b.phase !== 'archiving')
              throw new Error('Participant is not ready for preservation');
            if (store.list().some((child) => child.lifecycleOwnerThreadId === b.threadId && child.phase !== 'archived'))
              throw new Error('Preserve and archive lifecycle children first');
            if (archiving.has(b.threadId!)) throw new Error('Participant is already being archived');
            archiving.add(b.threadId!);
            try {
              recovery.pause(b, 'Participant archive');
              b.phase = 'archiving';
              store.save(b);
              const stopResult = await withParticipantTransition(b.threadId!, () => stopWithChildNotifications(b));
              if (!stopResult.confirmed || !stopResult.childNotifications.complete)
                throw new Error(
                  stopResult.childNotifications.error ?? 'BB Stop was not confirmed; environment remains in place',
                );
              const excludeCanonicalStore = store.task(b.task)?.environmentId === b.environmentId;
              const content = JSON.stringify(await captureBbWorkspace(bb, b, context.signal, excludeCanonicalStore));
              const result = (await onHost(b, { operation: 'preserve', content }, context.signal)) as {
                artifact: { id: string; sha256: string };
              };
              b.preservation = {
                artifactId: result.artifact.id,
                sha256: result.artifact.sha256,
                at: new Date().toISOString(),
              };
              store.save(b);
              const stopped = await observeBbParticipant(bb, b, context.signal);
              if (
                stopped.view.state !== 'alive' ||
                stopped.status !== 'idle' ||
                stopped.thread?.activeBackgroundAgentCount !== 0
              )
                throw new Error('BB runtime restarted before archive');
              if (content !== JSON.stringify(await captureBbWorkspace(bb, b, context.signal, excludeCanonicalStore)))
                throw new Error('Workspace changed after preservation; environment remains in place');
              await bb.sdk.threads.archive({ threadId: b.threadId!, signal: context.signal });
              const actual = await bb.sdk.threads.get({ threadId: b.threadId!, signal: context.signal });
              if (actual.archivedAt === null) throw new Error('BB archive was not confirmed');
              b.phase = 'archived';
              store.save(b);
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  phase: b.phase,
                  preservation: b.preservation,
                  environmentOwner: 'BB',
                  accepted: false,
                }),
              };
            } finally {
              archiving.delete(b.threadId!);
            }
          },
        }),
        bindings: cliCommand({
          summary: 'Page binding identity and phase summaries, including orphaned launches; at most 64 KiB.',
          options: {
            task: { type: 'string', description: 'Exact task id filter.' },
            participant: { type: 'string', description: 'Exact participant id filter, within a task or across tasks.' },
            limit: { type: 'string', description: 'Page size: decimal integer from 1 to 100; default 50.' },
            cursor: {
              type: 'string',
              description: 'Nonnegative numeric row cursor; reuse nextCursor with unchanged filters.',
            },
          },
          run({ options }) {
            if (
              (options.limit !== undefined && !/^\d+$/.test(options.limit)) ||
              (options.cursor !== undefined && !/^\d+$/.test(options.cursor))
            )
              throw new Error('bindings limit and cursor must be decimal integers');
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                store.inventory({
                  task: options.task,
                  participant: options.participant,
                  limit: Number(options.limit ?? 50),
                  cursor: Number(options.cursor ?? 0),
                }),
              ),
            };
          },
        }),
        'recovery inspect': cliCommand({
          summary: 'Inspect durable launch intent and candidate threads without binding or spawning.',
          options: participantOptions,
          async run({ options }, context) {
            const b = store.participant(options.task, options.participant);
            if (!b) throw new Error('Participant is not owned by this plugin');
            const intent = store.launchIntent(b);
            const candidates: { threadId: string; environmentId: string | null; status: string }[] = [];
            if (!b.threadId && intent)
              for (let offset = 0; ; offset += 200) {
                const threads = await bb.sdk.threads.list({
                  projectId: b.projectId,
                  includeHidden: true,
                  archived: false,
                  limit: 200,
                  offset,
                  signal: context.signal,
                });
                for (const thread of threads)
                  if (
                    thread.providerId === b.providerId &&
                    thread.parentThreadId === b.parentThreadId &&
                    thread.lifecycleOwnerThreadId === b.lifecycleOwnerThreadId
                  ) {
                    const metadata = await bb.sdk.threads.getPluginMetadata({
                      threadId: thread.id,
                      signal: context.signal,
                    });
                    if (metadata.launchAttemptId === intent.attemptId)
                      candidates.push({
                        threadId: thread.id,
                        environmentId: thread.environmentId,
                        status: thread.status,
                      });
                  }
                if (threads.length < 200) break;
              }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                participant: b.participant,
                phase: b.phase,
                threadId: b.threadId,
                launch: intent
                  ? {
                      attemptId: intent.attemptId,
                      status: intent.status,
                      model: intent.model,
                      reasoningLevel: intent.reasoningLevel ?? null,
                      baseBranch: intent.baseBranch,
                      environmentPath: intent.environmentPath,
                    }
                  : null,
                delivery: b.threadId ? store.delivery(b.threadId) : null,
                candidates,
                automaticallyRebound: false,
              }),
            };
          },
        }),
      },
    }),
  );
  return {
    async checkReviewer(context: PluginAgentToolContext) {
      const b = store.thread(context.threadId);
      if (b) {
        if (b.phase !== 'ready' || b.role !== REVIEWER || b.projectId !== context.projectId)
          throw new Error('Reviewer participant is not bound');
        await requireThread(b, context.signal);
        await onHost(b, { operation: 'check' }, context.signal);
        await admit(b, context.signal);
      }
    },
    configuration(context: PluginAgentConfigurationContext) {
      const b = store.thread(context.thread.id);
      if (!b) return undefined;
      if (
        b.phase !== 'ready' ||
        b.projectId !== context.project.id ||
        b.environmentId !== context.environment.id ||
        b.environmentPath !== context.environment.path ||
        b.hostId !== context.host.id ||
        b.providerId !== context.provider.id
      )
        return { tools: [], skills: [] };
      return {
        tools: participantTools(b),
        skills: [BB_ROLE_SKILLS[b.role]],
        instructions: `Authenticated Promptobus task ${b.task}, participant ${b.participant}, role ${b.role}. Use promptobus_task for current contacts. Identity fields are not tool arguments. Use the complete initial context and the selected role skill. ${b.launchContext ? 'Bounded launch context admitted; actual provider bridge remains unmeasured until the first authenticated task/mailbox calls.' : 'Legacy binding: launch context notMeasured; no readiness certification.'} BB owns Stop and continuation; end the turn when waiting.`,
      };
    },
  };
}
