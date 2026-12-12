import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { openEngine, REVIEWER } from 'promptobus';
import { createStandaloneHost } from 'promptobus/host';
import { createBbHostIntegration, createBbManagedAdmission } from 'promptobus/bb-host';
import type { BbHostIntegration } from 'promptobus/bb-host';
import type { PromptobusHost } from 'promptobus';
import type { Binding } from './protocol.js';
import { openBbReviewer, queryBbReviewer, reviewerFiles } from 'promptobus/bb-reviewer';
import { hostContract } from './contract.js';
import { BUILD_IDENTITY } from './build-identity.js';
import { loadRuntimePackage } from './runtime-package.js';
import { engineOperation, evaluateStrictHostLaunch } from './engine-host.js';
import type { StrictHostResolver } from './engine-host.js';
import { reviewerBridge } from './reviewer-bridge.js';
import { readCurrentControl, publishControl } from './control.js';

export interface HostEntryOptions {
  resolveStrictHost?: StrictHostResolver;
  requireStrictPolicy?: boolean;
}

export function createHostReviewerBridge(
  options?: {
    resolveStrictHost?: StrictHostResolver;
    resolveOwnerHost?: StrictHostResolver;
    resolveHost?: StrictHostResolver;
    requireStrictPolicy?: boolean;
  },
  write?: (line: string) => void,
  open = openBbReviewer,
  query = queryBbReviewer,
) {
  const coreVersion = BUILD_IDENTITY?.inputs.dependencies.find(
    (dependency) => dependency.name === 'promptobus',
  )?.version;
  const resolveStrict = options?.resolveStrictHost ?? options?.resolveOwnerHost ?? options?.resolveHost;
  const requireStrictPolicy = options?.requireStrictPolicy === true;
  if (!resolveStrict && !requireStrictPolicy) return reviewerBridge(write, open, query);
  return reviewerBridge(write, open, query, async (input, signal) => {
    const decision = await evaluateStrictHostLaunch(
      {
        phase: 'final',
        entryPoint: input.method === 'thread/resume' ? 'reviewer-resume' : 'participant-add',
        mode: input.method === 'thread/resume' ? 'resume' : 'new',
        cwd: input.cwd,
        projectId: input.threadId,
        environmentId: input.cwd,
        providerId: input.providerId,
        threadId: input.threadId,
        task: input.threadId,
        participant: REVIEWER,
        role: REVIEWER,
      },
      {
        resolveHost: resolveStrict,
        requireStrictPolicy,
        buildIdentity: BUILD_IDENTITY,
        defaultHostVersion: coreVersion ?? 'unknown',
        signal,
      },
    );
    if (decision.status !== 'allowed') {
      throw new Error(
        `Launch refused (${decision.code ?? 'policy-conflict'}): ${decision.detail ?? 'Strict Host launch policy refused reviewer launch'}`,
      );
    }
  });
}

function participantTask(b: Binding) {
  if (b.contextDeclaration && !b.contextPurpose) throw new Error('Explicit task context requires an explicit purpose');
  return b.contextPurpose
    ? {
        task: {
          id: b.task,
          purpose: b.contextPurpose,
          ...(b.contextDeclaration ? { context: b.contextDeclaration } : {}),
        },
      }
    : {};
}

export function createHostEntry(
  integration?: BbHostIntegration,
  resolveOwnerHost?: (root: string) => PromptobusHost | Promise<PromptobusHost>,
  strictOptions?: HostEntryOptions | StrictHostResolver,
) {
  const coreVersion = BUILD_IDENTITY?.inputs.dependencies.find(
    (dependency) => dependency.name === 'promptobus',
  )?.version;
  const standalone = (root: string) =>
    createStandaloneHost({ cwd: root, ...(coreVersion ? { version: coreVersion } : {}) });
  const selected = integration ?? createBbHostIntegration({ resolveHost: standalone });
  const ownerResolver = resolveOwnerHost ?? (integration ? undefined : standalone);
  const strictResolver =
    typeof strictOptions === 'function'
      ? strictOptions
      : (strictOptions?.resolveStrictHost ?? resolveOwnerHost ?? (integration ? undefined : standalone));
  const requireStrictPolicy =
    typeof strictOptions === 'object' && strictOptions !== null && strictOptions.requireStrictPolicy === true;
  const admission = async (dataDir?: string) => {
    if (!ownerResolver) throw new Error('A canonical owner Host resolver is required for BB root admission');
    if (!BUILD_IDENTITY) return createBbManagedAdmission(ownerResolver);
    if (!dataDir) throw new Error('Packaged root admission requires the BB Host data directory');
    const core = await loadRuntimePackage(dataDir);
    return core.createBbManagedAdmission(resolveOwnerHost ?? ((root) => core.createStandaloneHost({ cwd: root })));
  };
  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      launchAdmission: async (input, context) => {
        context.signal.throwIfAborted();
        return evaluateStrictHostLaunch(input, {
          resolveHost: strictResolver,
          requireStrictPolicy,
          buildIdentity: BUILD_IDENTITY,
          defaultHostVersion: coreVersion ?? 'unknown',
          signal: context.signal,
        });
      },
      rootScope: async ({ root }, context) => {
        context.signal.throwIfAborted();
        return (await admission(context.experimental_paths?.dataDir)).scope(root);
      },
      rootLaunch: async (input, context) => {
        context.signal.throwIfAborted();
        const selected = await admission(context.experimental_paths?.dataDir);
        return input.operation === 'begin'
          ? selected.begin(input.root, input.intent)
          : selected.complete(input.root, input.intent, input.threadId, input.ownerScope);
      },
      runtimeDescribe: async (_input, context) => {
        context.signal.throwIfAborted();
        return { identity: BUILD_IDENTITY };
      },
      messageOrderRebuild: async ({ root: suppliedRoot }, context) => {
        context.signal.throwIfAborted();
        if (!path.isAbsolute(suppliedRoot) || path.dirname(suppliedRoot) === suppliedRoot)
          throw new Error('Coordinator root must be bounded and absolute');
        const root = realpathSync(suppliedRoot),
          home = path.join(root, '.promptobus');
        if (path.resolve(suppliedRoot) !== root) throw new Error('Coordinator root must be its canonical local path');
        if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory() || realpathSync(home) !== home)
          throw new Error('Message-order rebuild requires an existing coordinator store without symlinks');
        const engine = openEngine({
          root,
          recover: false,
          policy: () => ({ deny: true, reason: 'Maintenance cannot route messages' }),
        });
        return { root, home: engine.home, ...engine.rebuildMessageOrder(), identity: BUILD_IDENTITY };
      },
      launchControl: async ({ binding, predecessor }, context) => {
        context.signal.throwIfAborted();
        return readCurrentControl(binding, predecessor);
      },
      controlPublish: async ({ publication, initialize, expectedRevision, binding, denyOnly = true }, context) => {
        context.signal.throwIfAborted();
        return publishControl(publication, { initialize, expectedRevision, binding, denyOnly });
      },
      read: async ({ root, name, args }) => reviewerFiles([root])(name, args),
      engine: async (input, context) => {
        context.signal.throwIfAborted();
        const result = await engineOperation(input, context.experimental_paths?.dataDir);
        if (input.operation === 'step')
          await selected.checkStep({
            ...(result as Parameters<BbHostIntegration['checkStep']>[0]),
            signal: context.signal,
          });
        return result;
      },
      prepareContext: async ({ binding: b }, context) =>
        selected.prepare({ root: b.environmentPath, role: b.role, ...participantTask(b), signal: context.signal }),
      hostContext: async ({ binding: b, args }, context) => {
        context.signal.throwIfAborted();
        await engineOperation({ binding: b, operation: 'check' });
        const input = {
          root: b.environmentPath,
          role: b.role,
          preparedContext: b.hostContext,
          ...participantTask(b),
          signal: context.signal,
        };
        return args.mode === 'inspect' ? selected.collect(input) : selected.read({ ...input, ...args });
      },
      canonical: async ({ binding: b, args }, context) => {
        context.signal.throwIfAborted();
        await engineOperation({ binding: b, operation: 'check' });
        return selected.invoke({
          root: b.environmentPath,
          role: b.role,
          ...args,
          preparedContext: b.hostContext,
          ...participantTask(b),
          actor: { task: b.task, participant: b.participant },
          signal: context.signal,
        });
      },
    },
  });
}
