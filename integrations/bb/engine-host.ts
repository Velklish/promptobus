import { existsSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  openEngine,
  withTaskLock,
  ORCHESTRATOR,
  WORKER,
  REVIEWER,
  APPROVER,
  STRICT_LAUNCH_POLICY_VERSION,
} from 'promptobus';
import type { HostLaunchAttempt, HostLaunchTarget, Participant, StrictLaunchPolicy } from 'promptobus';
import { createStandaloneHost } from 'promptobus/host';
import { reviewIntegration } from './runtime-package.js';
import { executionSchema } from './protocol.js';
import { engineInput, launchAdmissionInputSchema, launchAdmissionOutputSchema } from './contract.js';
import type { CollectionIdentity, LaunchAdmissionInput, LaunchAdmissionOutput } from './contract.js';
import type { BuildIdentity } from './build-identity.js';
import { readCurrentControl } from './control.js';
import { readDeclaredFile } from './launch-context.js';
import { parseReviewDecision, reviewEvidenceIdentity } from './task-acceptance.js';
import { validateReviewEvidence } from './review-evidence.js';
import type { EvidenceArtifact } from './review-evidence.js';

export interface StrictPolicyHost {
  readonly id?: string;
  readonly version?: string;
  readonly strictLaunchPolicy?: StrictLaunchPolicy;
}

export type StrictHostResolver = (root: string) => StrictPolicyHost | Promise<StrictPolicyHost>;

export function collectionIdentityOf(identity: BuildIdentity | null | undefined): CollectionIdentity | null {
  if (!identity) return null;
  return {
    buildId: identity.buildId,
    pluginVersion: identity.pluginVersion,
    inputSha256: identity.inputSha256,
    sourceRevision: identity.inputs.sourceRevision,
    consumerIntegrationSha256: identity.inputs.consumerIntegrationSha256,
    consumerBundleSha256: identity.inputs.consumerBundleSha256,
  };
}

export function bbProviderToHarness(providerId: string): 'codex' | 'cursor' | 'opencode' | null {
  if (providerId === 'codex' || providerId === 'promptobus-codex-reviewer') return 'codex';
  if (providerId === 'acp-cursor') return 'cursor';
  if (providerId === 'acp-opencode') return 'opencode';
  return null;
}

export async function evaluateStrictHostLaunch(
  rawInput: unknown,
  {
    resolveHost,
    requireStrictPolicy = false,
    buildIdentity = null,
    defaultHostVersion = 'unknown',
    signal,
  }: {
    resolveHost?: StrictHostResolver;
    requireStrictPolicy?: boolean;
    buildIdentity?: BuildIdentity | null;
    defaultHostVersion?: string;
    signal?: AbortSignal;
  },
): Promise<LaunchAdmissionOutput> {
  signal?.throwIfAborted();
  const request: LaunchAdmissionInput = launchAdmissionInputSchema.parse(rawInput);
  const collection = collectionIdentityOf(buildIdentity);
  const harness = bbProviderToHarness(request.providerId);
  const makeResponse = (
    overrides: Partial<LaunchAdmissionOutput> & {
      mode: 'standalone' | 'strict';
      status: 'allowed' | 'refused';
      cwd?: string;
      host?: LaunchAdmissionOutput['host'];
    },
  ): LaunchAdmissionOutput =>
    launchAdmissionOutputSchema.parse({
      mode: overrides.mode,
      status: overrides.status,
      code: overrides.code ?? null,
      detail: overrides.detail ?? null,
      host: overrides.host ?? { id: 'unknown', version: defaultHostVersion, policyVersion: null },
      collection,
      binding: {
        projectId: request.projectId,
        environmentId: request.environmentId,
        providerId: request.providerId,
        harness,
        threadId: request.threadId,
        task: request.task,
        participant: request.participant,
        role: request.role,
        cwd: overrides.cwd ?? request.cwd,
      },
      selection: overrides.selection ?? null,
      attemptId: overrides.attemptId ?? null,
      preparation: overrides.preparation ?? null,
    });

  if (!path.isAbsolute(request.cwd)) {
    return makeResponse({
      mode: requireStrictPolicy ? 'strict' : 'standalone',
      status: 'refused',
      code: 'checkout-mismatch',
      detail: 'Strict Host launch admission requires an absolute checkout path',
    });
  }
  const cwdExists = existsSync(request.cwd);
  const canonicalCwd = cwdExists ? realpathSync(request.cwd) : request.cwd;
  if (request.collection !== undefined && !isDeepStrictEqual(request.collection, collection)) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'policy-conflict',
      detail: 'Collection server and Host build identities do not match',
      cwd: canonicalCwd,
    });
  }
  if (!resolveHost) {
    if (requireStrictPolicy) {
      return makeResponse({
        mode: 'strict',
        status: 'refused',
        code: 'policy-conflict',
        detail: 'An explicit strict Host resolver is required for this BB collection build',
        cwd: canonicalCwd,
      });
    }
    return makeResponse({ mode: 'standalone', status: 'allowed', cwd: canonicalCwd });
  }
  const resolved = await resolveHost(canonicalCwd);
  signal?.throwIfAborted();
  const hostInfo = {
    id: typeof resolved?.id === 'string' && resolved.id ? resolved.id : 'custom',
    version: typeof resolved?.version === 'string' && resolved.version ? resolved.version : defaultHostVersion,
    policyVersion:
      typeof resolved?.strictLaunchPolicy?.version === 'number' ? resolved.strictLaunchPolicy.version : null,
  };
  const policy = resolved?.strictLaunchPolicy;
  if (policy === undefined) {
    if (requireStrictPolicy) {
      return makeResponse({
        mode: 'strict',
        status: 'refused',
        code: 'policy-conflict',
        detail: 'Strict Host launch policy is required for this BB collection build',
        cwd: canonicalCwd,
        host: hostInfo,
      });
    }
    return makeResponse({ mode: 'standalone', status: 'allowed', cwd: canonicalCwd, host: hostInfo });
  }
  if (!policy || typeof policy !== 'object' || policy.version !== STRICT_LAUNCH_POLICY_VERSION) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'policy-conflict',
      detail: `Unsupported strictLaunchPolicy version: ${String((policy as { version?: unknown } | null)?.version)} (expected ${STRICT_LAUNCH_POLICY_VERSION})`,
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  if (request.phase === 'mode') {
    return makeResponse({ mode: 'strict', status: 'allowed', cwd: canonicalCwd, host: hostInfo });
  }
  if (request.phase === 'final' && !cwdExists) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'checkout-mismatch',
      detail: `Checkout path does not exist for final launch admission: ${request.cwd}`,
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  if (!harness) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'role-unsupported',
      detail: `Unsupported BB provider for strict launch admission: ${request.providerId}`,
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  const selection = await policy.resolveHarnesses({ kind: 'participant', cwd: canonicalCwd });
  signal?.throwIfAborted();
  if (!selection || typeof selection !== 'object') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'policy-conflict',
      detail: 'Invalid host harness selection response',
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  if (selection.status === 'refused') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: selection.code,
      detail: selection.detail,
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  if (selection.status !== 'ready' || !Array.isArray(selection.harnesses)) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'policy-conflict',
      detail: 'Invalid host harness selection response',
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  if (selection.source !== 'declared') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'policy-conflict',
      detail: 'Strict BB launch admission requires an explicit declared harness selection',
      cwd: canonicalCwd,
      host: hostInfo,
    });
  }
  const selectionSummary = {
    source: selection.source,
    sourcePath: selection.sourcePath,
    revision: selection.revision,
    harnesses: [...selection.harnesses],
  };
  if (!selection.harnesses.includes(harness)) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'harness-disabled',
      detail: `Harness "${harness}" (provider "${request.providerId}") is not enabled in ${selection.sourcePath} (${selection.source}: ${selection.harnesses.join(', ') || 'none'})`,
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
    });
  }
  const target: Extract<HostLaunchTarget, { kind: 'participant' }> = {
    kind: 'participant',
    cwd: canonicalCwd,
    harness,
    role: request.role,
    task: {
      id: request.task,
      purpose: request.contextPurpose ?? 'technical',
      ...(request.contextDeclaration ? { context: request.contextDeclaration } : {}),
    },
    mode: request.mode,
    participant: request.participant,
  };
  const attempt: HostLaunchAttempt = {
    attemptId: request.attemptId ?? randomUUID(),
    selectionRevision: selection.revision,
    requestedCwd: canonicalCwd,
  };
  const preflight = await policy.authorizeLaunch({ phase: 'preflight', target, attempt });
  signal?.throwIfAborted();
  if (!preflight || preflight.status !== 'allowed') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: preflight?.status === 'refused' ? preflight.code : 'policy-conflict',
      detail: preflight?.status === 'refused' ? preflight.detail : 'Invalid host launch decision',
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  if (request.phase === 'preflight') {
    return makeResponse({
      mode: 'strict',
      status: 'allowed',
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  const preparation = await policy.prepareLaunch({ target, attempt });
  signal?.throwIfAborted();
  if (!preparation || preparation.status !== 'prepared') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: preparation?.status === 'refused' ? preparation.code : 'policy-conflict',
      detail: preparation?.status === 'refused' ? preparation.detail : 'Invalid host launch preparation',
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  if (preparation.attemptId !== attempt.attemptId || preparation.selectionRevision !== attempt.selectionRevision) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'selection-changed',
      detail: 'Preparation receipt does not match launch attempt',
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  if (
    !path.isAbsolute(preparation.checkout) ||
    !existsSync(preparation.checkout) ||
    realpathSync(preparation.checkout) !== canonicalCwd
  ) {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: 'checkout-mismatch',
      detail: `Prepared checkout mismatch: expected ${canonicalCwd}, got ${preparation.checkout}`,
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  const finalDecision = await policy.authorizeLaunch({
    phase: 'final',
    target: { ...target, cwd: preparation.checkout },
    attempt,
    preparation,
  });
  signal?.throwIfAborted();
  if (!finalDecision || finalDecision.status !== 'allowed') {
    return makeResponse({
      mode: 'strict',
      status: 'refused',
      code: finalDecision?.status === 'refused' ? finalDecision.code : 'policy-conflict',
      detail: finalDecision?.status === 'refused' ? finalDecision.detail : 'Invalid host launch decision',
      cwd: canonicalCwd,
      host: hostInfo,
      selection: selectionSummary,
      attemptId: attempt.attemptId,
    });
  }
  return makeResponse({
    mode: 'strict',
    status: 'allowed',
    cwd: preparation.checkout,
    host: hostInfo,
    selection: selectionSummary,
    attemptId: attempt.attemptId,
    preparation: {
      checkout: preparation.checkout,
      contextRevision: preparation.contextRevision,
      receiptId: preparation.receiptId,
    },
  });
}

export async function engineOperation(input: unknown, dataDir?: string) {
  const request = engineInput.parse(input);
  const b = request.binding;
  if (!path.isAbsolute(b.root)) throw new Error('Coordinator root must be absolute');
  const root = realpathSync(b.root);
  const engine = openEngine({
    root,
    recover: false,
    policy: (sender, recipient) => {
      if (sender.role === 'reporter') return { deny: true, reason: 'Reporter cannot send' };
      return sender.role === ORCHESTRATOR || recipient.role === ORCHESTRATOR
        ? { allow: true }
        : { deny: true, reason: 'Route through the task orchestrator' };
    },
  });
  function reviewAuthor(binding: typeof b, participants: Participant[]) {
    const review = binding.launchContext?.review;
    if (review?.producerBinding !== 'participant') return null;
    const producer = participants.find((p) => p.id === review.producer);
    const metadata = producer?.metadata.bb as Record<string, unknown> | undefined;
    const execution = executionSchema.safeParse(metadata?.execution);
    if (
      !producer?.sessionRef ||
      producer.harness !== 'bb' ||
      producer.mode !== 'managed' ||
      !metadata?.token ||
      !execution.success ||
      metadata.hostId !== binding.hostId ||
      metadata.projectId !== binding.projectId ||
      metadata.providerId !== execution.data.providerId ||
      bbProviderToHarness(execution.data.providerId) !== execution.data.harness ||
      !Number.isFinite(Date.parse(execution.data.observedAt))
    )
      return null;
    return createHash('sha256')
      .update(JSON.stringify([producer.id, producer.role, producer.sessionRef, metadata.token, execution.data]))
      .digest('hex');
  }
  if (request.operation === 'reserve') {
    const participant: Participant = {
      id: b.participant,
      role: b.role,
      harness: 'bb',
      mode: 'managed',
      sessionRef: null,
      capabilities: null,
      metadata: {
        bb: {
          token: b.token,
          projectId: b.projectId,
          environmentId: b.environmentId,
          hostId: b.hostId,
          providerId: b.providerId,
          environmentPath: b.environmentPath,
          environmentOwner: b.environmentOwner,
          branch: b.branch,
          baseSha: b.baseSha,
          parentThreadId: b.parentThreadId,
          lifecycleOwnerThreadId: b.lifecycleOwnerThreadId,
          ...(b.contextPurpose ? { contextPurpose: b.contextPurpose } : {}),
          ...(b.contextDeclaration ? { contextDeclaration: b.contextDeclaration } : {}),
          ...(reviewEvidenceIdentity(b) ? { reviewEvidence: reviewEvidenceIdentity(b) } : {}),
          assignedAt: new Date().toISOString(),
          ...(b.predecessors ? { predecessors: b.predecessors } : {}),
          ...(b.execution ? { execution: b.execution } : {}),
        },
      },
    };
    if (request.create) {
      if (b.role !== ORCHESTRATOR || b.participant !== ORCHESTRATOR)
        throw new Error('Task owner must be the orchestrator');
      const control = readCurrentControl(b);
      if (control.outcome !== 'allowed' || b.launchContext?.control.mode !== 'current')
        throw new Error(control.outcome === 'allowed' ? 'Current reference required' : control.message);
      engine.createTask({
        id: b.task,
        title: request.title,
        owner: participant,
        adapter: {
          bb: { hostId: b.hostId, root, currentControl: b.launchContext.control.reference },
          ...(request.bbObservation &&
          path.isAbsolute(request.bbObservation.storage) &&
          path.basename(request.bbObservation.storage) === request.bbObservation.threadId
            ? { bbObservation: request.bbObservation }
            : {}),
        },
      });
      engine.assignParticipant(b.task, participant);
    } else {
      const task = engine.readTask(b.task);
      const coordinator = task.adapter.bb as { hostId?: string; root?: string } | undefined;
      if (task.status !== 'active' || coordinator?.hostId !== b.hostId || coordinator.root !== root)
        throw new Error('Coordinator binding mismatch');
      withTaskLock(engine.home, b.task, () => {
        if (engine.readTask(b.task).participants.some((p) => p.id === b.participant))
          throw new Error('Canonical participant already exists');
        if (reviewEvidenceIdentity(b))
          Object.assign(participant.metadata.bb as object, {
            reviewAuthor: reviewAuthor(b, engine.readTask(b.task).participants),
          });
        engine.assignParticipant(b.task, participant);
      });
    }
    return { root };
  }
  const task = engine.readTask(b.task);
  if (task.status !== 'active') throw new Error('Promptobus task is closed');
  const coordinator = task.adapter.bb as { hostId?: string; root?: string } | undefined;
  if (coordinator?.hostId !== b.hostId || coordinator.root !== root) throw new Error('Coordinator binding mismatch');
  const participant = task.participants.find((p) => p.id === b.participant);
  const metadata = participant?.metadata.bb as Record<string, unknown> | undefined;
  if (
    !participant ||
    participant.role !== b.role ||
    participant.harness !== 'bb' ||
    participant.mode !== 'managed' ||
    metadata?.token !== b.token ||
    metadata.projectId !== b.projectId ||
    metadata.environmentId !== b.environmentId ||
    metadata.hostId !== b.hostId ||
    metadata.providerId !== b.providerId ||
    metadata.contextPurpose !== b.contextPurpose ||
    !isDeepStrictEqual(metadata.contextDeclaration, b.contextDeclaration)
  )
    throw new Error('Canonical binding mismatch');
  if (request.operation === 'finalize') {
    if (!b.threadId || (participant.sessionRef !== null && participant.sessionRef !== b.threadId))
      throw new Error('Canonical binding mismatch');
    engine.patchParticipant(b.task, b.participant, { sessionRef: b.threadId });
    return { ready: true };
  }
  if (
    (b.phase !== 'ready' && !(b.phase === 'archiving' && request.operation === 'preserve')) ||
    !b.threadId ||
    participant.sessionRef !== b.threadId
  )
    throw new Error('Canonical binding mismatch');
  switch (request.operation) {
    case 'accept': {
      if (b.role !== ORCHESTRATOR || task.owner !== b.participant)
        throw new Error('Logical acceptance requires the canonical task owner');
      const reviewer = request.reviewer,
        review = reviewer.launchContext?.review;
      const identity = reviewEvidenceIdentity(reviewer);
      if (
        reviewer.role !== REVIEWER ||
        reviewer.phase !== 'ready' ||
        !reviewer.threadId ||
        !identity ||
        !review ||
        reviewer.task !== b.task ||
        reviewer.projectId !== b.projectId ||
        reviewer.hostId !== b.hostId ||
        reviewer.lifecycleOwnerThreadId !== b.threadId ||
        reviewer.threadId === b.threadId ||
        reviewer.participant === identity.producer
      )
        throw new Error('Logical acceptance requires an independent bound reviewer');
      await validateReviewEvidence(
        reviewer.evidenceManifest,
        {
          source: identity.source,
          base: review.base,
          producer: review.producer,
          requiredGates: review.requiredGates,
          requirePassingGates: true,
        },
        async (id) => (await engineOperation({ binding: b, operation: 'artifact', args: { id } })) as EvidenceArtifact,
      );
      const { PACKAGE_VERSION, recordReviewedWork } = await reviewIntegration(dataDir);
      return withTaskLock(engine.home, b.task, () => {
        const facts = engine.facts(b.task);
        const owner = facts.task.participants.find((p) => p.id === b.participant);
        const ownerBound = owner?.metadata.bb as Record<string, unknown> | undefined;
        if (
          facts.task.owner !== b.participant ||
          owner?.role !== ORCHESTRATOR ||
          owner.harness !== 'bb' ||
          owner.mode !== 'managed' ||
          owner.sessionRef !== b.threadId ||
          ownerBound?.token !== b.token ||
          ownerBound.projectId !== b.projectId ||
          ownerBound.environmentId !== b.environmentId ||
          ownerBound.environmentPath !== b.environmentPath ||
          ownerBound.hostId !== b.hostId ||
          ownerBound.providerId !== b.providerId ||
          ownerBound.contextPurpose !== b.contextPurpose ||
          !isDeepStrictEqual(ownerBound.contextDeclaration, b.contextDeclaration)
        ) {
          throw new Error('Logical acceptance canonical owner binding changed');
        }
        const canonical = facts.task.participants.find((p) => p.id === reviewer.participant);
        const author = facts.task.participants.find((p) => p.id === identity.producer);
        const bound = canonical?.metadata.bb as Record<string, unknown> | undefined;
        if (
          !canonical ||
          canonical.role !== REVIEWER ||
          canonical.harness !== 'bb' ||
          canonical.mode !== 'managed' ||
          canonical.sessionRef !== reviewer.threadId ||
          canonical.sessionRef === author?.sessionRef ||
          bound?.token !== reviewer.token ||
          bound.projectId !== reviewer.projectId ||
          bound.environmentId !== reviewer.environmentId ||
          bound.environmentPath !== reviewer.environmentPath ||
          bound.lifecycleOwnerThreadId !== b.threadId ||
          bound.hostId !== reviewer.hostId ||
          bound.providerId !== reviewer.providerId ||
          bound.contextPurpose !== reviewer.contextPurpose ||
          !isDeepStrictEqual(bound.contextDeclaration, reviewer.contextDeclaration) ||
          !isDeepStrictEqual(bound.reviewEvidence, identity)
        )
          throw new Error('Logical acceptance reviewer/source binding mismatch');
        const persisted = canonical.metadata.assignmentAfterId;
        if (typeof persisted !== 'string')
          throw new Error('Logical acceptance requires a current causal review assignment');
        const boundary = facts.messages
          .filter((m) => m.recipients.includes(canonical.id) && (m.type === 'task' || m.type === 'review'))
          .reduce((latest, m) => (m.id > latest ? m.id : latest), persisted);
        const result = facts.messages
          .filter((m) => m.sender === canonical.id && m.type === 'result' && m.id > boundary)
          .sort((a, c) => a.id.localeCompare(c.id))
          .at(-1);
        if (!result || result.id !== request.resultId || !result.recipients.includes(b.participant))
          throw new Error('Logical acceptance requires the exact latest result after the current review assignment');
        const decision = parseReviewDecision(result.body);
        if (
          decision.task !== b.task ||
          decision.reviewer !== canonical.id ||
          decision.assignmentAfterId !== boundary ||
          decision.source !== identity.source ||
          decision.base !== identity.base ||
          decision.producer !== identity.producer ||
          decision.evidenceManifestSha256 !== identity.evidenceManifestSha256
        )
          throw new Error('Logical acceptance decision source/base/producer/evidence/assignment mismatch');
        const control = readCurrentControl(b);
        if (control.outcome !== 'allowed') throw new Error(control.message);
        const remember = (changes: boolean) => {
          const selection = executionSchema.safeParse(
            (author?.metadata.bb as Record<string, unknown> | undefined)?.execution,
          );
          if (
            !author?.sessionRef ||
            !selection.success ||
            !bound.reviewAuthor ||
            bound.reviewAuthor !== reviewAuthor(reviewer, facts.task.participants)
          )
            return;
          const { harness, nativeModel, reasoningLevel } = selection.data;
          try {
            const host = createStandaloneHost({
              version: PACKAGE_VERSION,
              cwd: root,
              config: { tools: [] },
              routingStateDir: process.env.PROMPTOBUS_ROUTING_STATE_DIR,
            });
            recordReviewedWork(host, {
              task: b.task,
              base: identity.base,
              review: JSON.stringify([reviewer.threadId, identity.sourceEnvironmentId]),
              thread: author.sessionRef,
              start: Date.parse(selection.data.observedAt),
              producer: author.id,
              role: author.role,
              harness,
              model: nativeModel,
              effort: reasoningLevel ?? null,
              revision: identity.source,
              changes,
            });
          } catch {
            console.warn('Local model evidence unavailable');
          }
        };
        if (decision.decision !== 'pass' || decision.findings.critical !== 0 || decision.findings.major !== 0) {
          if (decision.decision === 'changes-required') remember(true);
          throw new Error('Logical acceptance requires PASS with zero critical and major findings');
        }
        const acceptance = {
          format: 'bb-task-acceptance-v1',
          task: b.task,
          reviewer: reviewer.participant,
          resultId: result.id,
          assignmentAfterId: boundary,
          ...identity,
          physicalClose: false,
        };
        const recorded = engine.sendSync(b.task, {
          from: b.participant,
          to: [b.participant],
          type: 'status',
          body: JSON.stringify(acceptance),
        });
        remember(false);
        return { accepted: true, ...acceptance, messageId: recorded.message.id };
      });
    }
    case 'uploadEvidence': {
      const launch = b.launchContext;
      if (!launch || b.role !== ORCHESTRATOR) throw new Error('Evidence upload requires the bounded task coordinator');
      const bytes = readDeclaredFile(request.file, launch.ownedRoots, 64 * 1024 * 1024);
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const parts = [];
      for (let offset = 0; offset < bytes.length || (offset === 0 && bytes.length === 0);) {
        let end = Math.min(offset + 900_000, bytes.length);
        while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
        const part = bytes.subarray(offset, end);
        const sent = await engine.send(b.task, {
          from: b.participant,
          to: [request.to],
          type: 'artifact',
          body: `Original opaque evidence part ${parts.length + 1}; attachment acceptance does not certify a schema.`,
          artifact: {
            filename: `${path.basename(request.file)}.part-${parts.length + 1}.txt`,
            stream: Readable.from([part]),
          },
        });
        if (!sent.artifact) throw new Error('Evidence attachment did not land');
        parts.push({ ...sent.artifact, sender: b.participant });
        offset = end;
        if (bytes.length === 0) break;
      }
      return { parts, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }
    case 'step': {
      if (b.role !== ORCHESTRATOR && b.role !== APPROVER)
        throw new Error('Only the coordinator or approver may check this step');
      if (
        b.role === APPROVER &&
        (b.predecessors?.worker !== request.worker || b.predecessors.reviewer !== request.reviewer)
      )
        throw new Error('Approver predecessor binding mismatch');
      const factsSnapshot = engine.facts(b.task);
      const worker = factsSnapshot.task.participants.find(
        (p) => p.id === request.worker && p.role === WORKER && p.harness === 'bb',
      );
      const reviewer = factsSnapshot.task.participants.find(
        (p) => p.id === request.reviewer && p.role === REVIEWER && p.harness === 'bb',
      );
      if (!worker || !reviewer) throw new Error('The approver requires recorded BB worker and reviewer participants');
      const subject = (worker.metadata.bb as { environmentPath?: string }).environmentPath;
      if (!subject || (reviewer.metadata.bb as { environmentPath?: string }).environmentPath !== subject)
        throw new Error('Reviewer and worker subjects differ');
      const facts = [worker, reviewer].map((p) => {
        return {
          ...p,
          metadata: { ...p.metadata, address: `${p.role}:${worker.id}`, worktree: subject, reviewSubject: subject },
        };
      });
      return {
        home: engine.home,
        taskId: b.task,
        taskMeta: { ...factsSnapshot.task, participants: facts },
        facts: factsSnapshot,
        stepName: APPROVER,
        slug: worker.id,
        repoDir: subject,
      };
    }
    case 'pending': {
      const facts = engine.facts(b.task);
      const messages = facts.messages;
      const persisted = facts.task.participants.find((current) => current.id === b.participant)?.metadata
        .assignmentAfterId;
      const unread = engine.glance(b.task, b.participant);
      const latestAssignment = messages
        .filter(
          (message) =>
            message.recipients.includes(b.participant) && (message.type === 'task' || message.type === 'review'),
        )
        .sort((a, c) => a.id.localeCompare(c.id))
        .at(-1);
      if (b.role !== ORCHESTRATOR && b.role !== 'reporter' && typeof persisted !== 'string') {
        throw new Error(
          persisted === null
            ? 'Canonical assignment boundary is pending publication'
            : 'Canonical assignment boundary requires explicit fresh assignment',
        );
      }
      const boundary =
        typeof persisted === 'string'
          ? latestAssignment && latestAssignment.id > persisted
            ? latestAssignment.id
            : persisted
          : null;
      const terminal =
        boundary &&
        messages.some(
          (message) =>
            message.sender === b.participant &&
            (message.type === 'result' || message.type === 'review') &&
            message.id > boundary,
        );
      const actionable = b.role === ORCHESTRATOR ? unread.filter((message) => message.type !== 'status') : unread;
      const ids = actionable.length ? unread.map((message) => message.id).sort() : [];
      return {
        ids,
        revision: createHash('sha256')
          .update(JSON.stringify(actionable.map((message) => message.id).sort()))
          .digest('hex'),
        obligation: boundary && !terminal && b.role !== 'reporter' && b.role !== ORCHESTRATOR ? boundary : null,
      };
    }
    case 'preserve':
      return engine.send(b.task, {
        from: ORCHESTRATOR,
        to: [ORCHESTRATOR],
        type: 'artifact',
        body: `BB lifecycle snapshot for ${b.participant}; this is not acceptance.`,
        artifact: {
          filename: `${b.participant}-bb-snapshot.json`,
          stream: Readable.from([Buffer.from(request.content, 'utf8')]),
        },
      });
    case 'assignment': {
      const identity = reviewEvidenceIdentity(b);
      const assigned = engine.assignParticipant(
        b.task,
        identity
          ? {
              ...participant,
              metadata: {
                ...participant.metadata,
                bb: { ...metadata, reviewEvidence: identity, reviewAuthor: reviewAuthor(b, task.participants) },
              },
            }
          : participant,
      );
      return {
        assignmentAfterId: assigned.participants.find((p) => p.id === b.participant)!.metadata.assignmentAfterId,
      };
    }
    case 'check':
      return { ready: true };
    case 'task':
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        owner: task.owner,
        participant: b.participant,
        role: b.role,
        assignmentAfterId: participant.metadata.assignmentAfterId ?? null,
        ...(metadata.reviewEvidence ? { reviewEvidence: metadata.reviewEvidence } : {}),
        contacts: task.participants.map((p) => ({ id: p.id, role: p.role, threadId: p.sessionRef })),
      };
    case 'mailbox': {
      if (request.args.mode !== 'review-part')
        return request.args.mode === 'read' ? engine.read(b.task, b.participant) : engine.peek(b.task, b.participant);
      if (b.role !== ORCHESTRATOR || task.owner !== b.participant)
        throw new Error('Review part lookup requires the bound task owner');
      const authority = readCurrentControl(b);
      if (authority.outcome !== 'allowed') throw new Error(authority.message);
      const message = engine.acknowledgedMessage(b.task, b.participant, request.args.id!);
      const marker = /^Review \S+ part ([1-9]\d*)\/([1-9]\d*)\n/.exec(message.body);
      if (
        (message.originTask && message.originTask !== b.task) ||
        message.type !== 'status' ||
        message.body.length > 2400 ||
        !marker ||
        !Number.isSafeInteger(Number(marker[2])) ||
        Number(marker[1]) > Number(marker[2]) ||
        !task.participants.some(
          (p) => p.id === message.sender && p.role === REVIEWER && p.harness === 'bb' && p.mode === 'managed',
        )
      )
        throw new Error('Not an acknowledged BB review part');
      return message;
    }
    case 'artifact': {
      const artifact = engine.readArtifact(b.task, request.args.id);
      if (artifact.size > 1_000_000) throw new Error('Artifact exceeds the BB tool read limit');
      const history = engine.history({ task: b.task, all: true, strict: true });
      const inboxes = task.participants.map((p) => engine.inspectInbox(b.task, p.id));
      if (history.broken.length || inboxes.some((box) => box.broken.length))
        throw new Error('Artifact provenance history is incomplete');
      const messages = [...history.entries.map((entry) => entry.message), ...inboxes.flatMap((box) => box.messages)];
      const senders = new Set(messages.filter((m) => m.artifact === artifact.id).map((m) => m.sender));
      if (senders.size !== 1) throw new Error('Artifact provenance sender is missing or ambiguous');
      return {
        ...artifact,
        sender: [...senders][0],
        content: engine.readArtifactContent(b.task, artifact.id).toString('utf8'),
      };
    }
    case 'send':
      return engine.send(b.task, {
        from: b.participant,
        to: request.args.to,
        type: request.args.type,
        body: request.args.body,
        ...(request.args.artifact
          ? {
              artifact: {
                filename: request.args.artifact.filename,
                stream: Readable.from([Buffer.from(request.args.artifact.content, 'utf8')]),
              },
            }
          : {}),
      });
  }
}
