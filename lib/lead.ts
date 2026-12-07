import { previewLaunch, type LaunchPreparationRequired } from './launch-preview.js';
import { finalizeManagedServiceLaunch, revokeFailedManagedLaunch } from './service-launch.js';
import { launchDirectManagedDriver } from './live-reservation.js';
import { renderOrchestratorInstructions } from './prompts/roles.js';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { hostOf, pipelineSnapshot } from './host.js';
import { info, ok } from './util.js';
import { bbObservationFields } from './observed-session.js';
import {
  bus,
  canonicalPath,
  filesDir,
  GateError,
  inboxDir,
  newTaskIdentity,
  ORCHESTRATOR,
  participantOf,
  participantRecord,
  slugify,
  taskExists,
  upsertParticipant,
  withTaskLock,
} from './store.js';
import {
  liftHarness,
  mcpNote,
  normalizeLaunchTool,
  optionRefusal,
  participantMcp,
  readBrief,
  resolveEffort,
  sayMcp,
  shortTitle,
  skillsNote,
  toolName,
  withToolVersion,
} from './spawn.js';
import { routeLift, routingLine } from './models.js';
import { launchProvenance, provenanceLine } from './provenance.js';
import { ensureWarden } from './warden.js';
import { withDirLockAsync } from '../dist/fs/lock.js';
import { ownerOf, registryOf, requireManagedHttp, requireTaskId, sessionRefOf, WORKER } from '../dist/index.js';
import {
  assertNativeContextDriver,
  contextRules,
  deliveredContextState,
  mcpPermissionsSnapshot,
  nativeContextMetadata,
  nativeContextPrompt,
  prepareNativeContext,
  verifyRecordedMcpPermissions,
} from './native-participant-context.js';
import {
  authorizeStrictPreflight,
  chooseStrictHarness,
  prepareStrictCheckoutWrite,
  prepareStrictLaunch,
  resolveStrictContextTask,
  resolveStrictHarnesses,
  strictRoutingHost,
  validateStrictExplicitHarness,
} from './strict-launch.js';
import { reconcileStrictWriteContext } from './checkout-write-plan.js';
import type { StrictLaunchAdmission } from './strict-launch.js';
import { driverByHarness } from './drivers.js';
import { recordVersion, sameRecordVersion } from './service-state.js';
import { managedCodexResumeDeath, readSession } from './codex-session.js';

import type { PromptobusHost, ParticipantV1, TaskV1 } from '../dist/index.js';
import type { SpawnOptions } from './spawn.js';
import type { LibToolBin } from './driver-runtime.js';
import type { ParticipantTools } from './prompts/roles.js';
import type { CodexDriver } from './drivers.js';

type Selection = ReturnType<typeof prepareNativeContext>;
type RootOwner = Omit<ParticipantV1, 'metadata'> & {
  metadata: ParticipantV1['metadata'] & { launcherPid?: number; model?: string; effort?: string };
};
export interface LeadOptions extends SpawnOptions {
  resume?: boolean;
}
export interface LeadPlan {
  host: PromptobusHost;
  home: string;
  root: string;
  task: string;
  resume: {
    meta: TaskV1;
    owner: RootOwner;
    record: ReturnType<CodexDriver['resumeState']>;
    processCheck: 'deferred' | 'verified';
  } | null;
  address: string;
  title: string | undefined;
  slug: string;
  brief: string;
  selectedContext: Selection;
  driver: CodexDriver;
  model: string;
  effort: string | null;
  permissionMode: string;
  rules: string[];
  env: NodeJS.ProcessEnv;
  commonEnv: NodeJS.ProcessEnv;
  name: string;
  launch: ReturnType<CodexDriver['prepare']>;
  prompt: string;
  mcpPermissions: ReturnType<typeof mcpPermissionsSnapshot>;
  mcpNote: ReturnType<typeof mcpNote>;
  routing: NonNullable<Awaited<ReturnType<typeof routeLift>>>['metadata'] | null;
  strictLaunch?: StrictLaunchAdmission | null;
}

function resumeOwner(
  host: PromptobusHost,
  task: string,
  driver: CodexDriver,
  env: NodeJS.ProcessEnv,
  deferProcessCheck = false,
): NonNullable<LeadPlan['resume']> {
  const home = canonicalPath(host.promptobusHome());
  const meta = bus(home, { cli: host.version }).readTask(task);
  const owner = participantOf(meta, ORCHESTRATOR) as RootOwner | null;
  const ref = sessionRefOf(owner);
  const threadId = ownerOf(owner);
  if (
    meta.status !== 'active' ||
    meta.parent ||
    owner?.harness !== 'codex' ||
    owner?.mode !== 'managed' ||
    !ref ||
    !threadId
  ) {
    throw new GateError(`task ${task} has no matching active managed Codex root owner to resume`);
  }
  const record = driver.resumeState(ref, {
    home,
    cwd: canonicalPath(host.workspaceRoot()),
    task,
    address: ORCHESTRATOR,
    threadId,
    launcherPid: owner.metadata?.launcherPid,
    deferProcessCheck,
    env,
  });
  return { meta, owner, record, processCheck: deferProcessCheck ? 'deferred' : 'verified' };
}

/** A new root owner uses the same holder and private-home protocol as a teamlead. */
export async function planLead(
  rootOrHost: unknown,
  opts: LeadOptions = {},
): Promise<LeadPlan | LaunchPreparationRequired> {
  const host = hostOf(rootOrHost);
  return previewLaunch(host, () => planLeadImpl(host, { ...opts, dryRun: true, refresh: false }));
}

async function planLeadImpl(host: PromptobusHost, opts: LeadOptions): Promise<LeadPlan> {
  if (opts.harness && opts.harness !== 'codex') {
    throw new GateError(
      'managed root lead supports only Codex; another harness can own a task from its existing session',
    );
  }
  if (opts.task !== undefined) requireTaskId(opts.task);
  if (opts.resume && !opts.task) throw new GateError('lead --resume requires --task <existing-id>');
  const root = canonicalPath(host.workspaceRoot());
  const strictResolved = await resolveStrictHarnesses(host, {
    cwd: root,
    role: ORCHESTRATOR,
    catalogRole: ORCHESTRATOR,
    allowedHarnesses: ['codex'],
  });
  let driver: CodexDriver;
  if (strictResolved) {
    if (opts.harness) {
      validateStrictExplicitHarness(strictResolved, opts.harness, {
        role: ORCHESTRATOR,
        catalogRole: ORCHESTRATOR,
        allowedHarnesses: ['codex'],
      });
    }
    if (!opts.resume && !strictResolved.eligible.length) {
      await chooseStrictHarness(strictResolved, { role: ORCHESTRATOR });
    }
    driver = (
      opts.resume ? driverByHarness('codex') : liftHarness(host, 'codex', strictResolved.harnesses)
    ) as CodexDriver;
  } else {
    driver = liftHarness(host, 'codex');
  }
  requireManagedHttp(driver);
  const commonEnv = { ...process.env, ...host.extraEnv() };
  const env = driver.sessionEnv(commonEnv);
  const resumed = opts.resume ? resumeOwner(host, opts.task!, driver, env, opts.dryRun) : null;
  const requestedPermission = opts.permissionMode ?? resumed?.record.sandbox;
  if (!['full-access', 'danger-full-access'].includes(requestedPermission!)) {
    throw new GateError(
      'managed Codex root lead requires explicit --permission-mode full-access; workspace-write cannot lift participants or provide the required network route. Participant permissions remain separate',
    );
  }
  const brief =
    resumed && !opts.brief
      ? 'Continue the previous assignment and its approval boundaries from this same thread. Read the mailbox and answer pending questions before continuing.'
      : readBrief(opts.brief);
  const title =
    resumed?.meta.title ??
    opts.title ??
    brief
      .split('\n')
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find(Boolean);
  const slug = (resumed?.meta.adapter?.slug as string | undefined) ?? slugify(title!);
  const task = opts.task ?? newTaskIdentity(slug).id;
  const home = canonicalPath(host.promptobusHome());
  if (!resumed && taskExists(home, task)) {
    throw new GateError(`task ${task} already exists; lead opens a new root and cannot replace its mailbox owner`);
  }
  let selectedContext: Selection;
  let routed: Awaited<ReturnType<typeof routeLift>>;
  let strictLaunch: StrictLaunchAdmission | null = null;
  if (strictResolved) {
    const taskObj = resolveStrictContextTask(host, { taskId: task, options: opts, participant: resumed?.owner });
    const preflightInput = {
      cwd: root,
      driver,
      role: ORCHESTRATOR,
      catalogRole: ORCHESTRATOR,
      allowedHarnesses: ['codex'],
      task: taskObj,
      mode: (!resumed ? 'new' : opts.replaceContext ? 'replace' : 'resume') as 'new' | 'replace' | 'resume',
      participant: resumed ? ORCHESTRATOR : undefined,
    };
    if (resumed && !strictResolved.eligible.includes('codex')) {
      strictLaunch = await authorizeStrictPreflight(strictResolved, preflightInput);
    }
    const routingHost = strictRoutingHost(host, strictResolved.eligible);
    routed = await routeLift(routingHost, {
      role: WORKER,
      harness: 'codex',
      model: opts.model ?? resumed?.owner.metadata?.model,
      effort: opts.effort ?? resumed?.owner.metadata?.effort,
      strategy: opts.strategy,
      allowPayg: opts.allowPayg,
      refresh: opts.refresh,
      dryRun: opts.dryRun,
      address: ORCHESTRATOR,
      adapterFor: opts.adapterFor,
    });
    if (routed && routed.harness !== 'codex') {
      throw new GateError(`Routing strategy selected "${routed.harness}", which is not supported for lead`);
    }
    strictLaunch ??= await authorizeStrictPreflight(strictResolved, preflightInput);
    selectedContext = prepareNativeContext(host, {
      root,
      role: ORCHESTRATOR,
      taskId: task,
      options: opts,
      participant: resumed?.owner,
    });
    assertNativeContextDriver(selectedContext, driver);
  } else {
    selectedContext = prepareNativeContext(host, {
      root,
      role: ORCHESTRATOR,
      taskId: task,
      options: opts,
      participant: resumed?.owner,
    });
    assertNativeContextDriver(selectedContext, driver);
    routed = await routeLift(host, {
      role: WORKER,
      harness: 'codex',
      model: opts.model ?? resumed?.owner.metadata?.model,
      effort: opts.effort ?? resumed?.owner.metadata?.effort,
      strategy: opts.strategy,
      allowPayg: opts.allowPayg,
      refresh: opts.refresh,
      dryRun: opts.dryRun,
      address: ORCHESTRATOR,
      adapterFor: opts.adapterFor,
    });
  }
  const model = opts.model ?? resumed?.owner.metadata?.model ?? routed?.model ?? driver.options.defaultModel;
  const effort = resolveEffort(opts.effort ?? resumed?.owner.metadata?.effort ?? routed?.effort, driver);
  const permissionMode = 'full-access';
  const rules = contextRules(selectedContext, () => host.collectRules(root));
  const addDirs = [...new Set(rules.filter((file) => !file.startsWith(root + path.sep)).map(path.dirname))];
  const mcp = participantMcp(host, { address: ORCHESTRATOR, taskId: task, home }, driver);
  const declaredServers = Object.keys(mcp.descriptor.servers ?? {}).filter((server) => server !== 'promptobus');
  const mcpPermissions = mcpPermissionsSnapshot({ permissionMode, declaredServers, denyTools: [] });
  if (resumed) verifyRecordedMcpPermissions(resumed.owner, mcpPermissions, Boolean(opts.replaceContext));
  const call = (name: string) => toolName(driver, 'promptobus', name, host);
  const prompt =
    renderOrchestratorInstructions({
      rules,
      brief,
      bindings: {
        tools: Object.fromEntries(
          ['promptobus_send', 'promptobus_mailbox', 'promptobus_task'].map((name) => [name, call(name)]),
        ) as Record<keyof ParticipantTools, string>,
        preamble: driver.phrases.rootPreamble({ task, root }),
        delivery:
          'The holder and warden deliver postcards for actionable owner mail. Readable progress-only status does not start a turn;',
        operationalRules: driver.phrases.promptRulesFor(ORCHESTRATOR),
      },
    }) + nativeContextPrompt(selectedContext);
  const name = resumed ? sessionRefOf(resumed.owner)! : `Orchestrator: ${shortTitle(title) || slug} (${task})`;
  const launch = driver.prepare({
    ref: name,
    role: ORCHESTRATOR,
    task,
    address: ORCHESTRATOR,
    root,
    cwd: root,
    mcp: mcp.descriptor,
    prompt,
    model,
    effort,
    permissionMode,
    addDirs,
    env,
    selectedContext,
    skillsRoot: selectedContext ? null : root,
    readFiles: selectedContext ? [...rules, ...selectedContext.resources.map((resource) => resource.path)] : undefined,
    readSkillDirs: selectedContext ? selectedContext.skills.map((skill) => skill.root) : undefined,
    sharedCheckout: Boolean(strictLaunch),
  });
  launch.retainFailedSession = true;
  if (resumed) launch.resumeThreadId = resumed.record.threadId!;
  return {
    host,
    home,
    root,
    task,
    resume: resumed,
    address: ORCHESTRATOR,
    title,
    slug,
    brief,
    selectedContext,
    driver,
    model,
    effort,
    permissionMode,
    rules,
    env,
    commonEnv,
    name,
    launch,
    prompt,
    mcpPermissions,
    mcpNote: mcpNote(mcp, 'orchestrator'),
    routing: routed?.metadata ?? null,
    strictLaunch,
  };
}

export async function lead(rootOrHost: unknown, opts: LeadOptions = {}): Promise<LeadPlan | LaunchPreparationRequired> {
  const host = hostOf(rootOrHost);
  if (!opts.dryRun) return leadImpl(host, opts);
  return previewLaunch(host, () => leadImpl(host, opts), true);
}

async function leadImpl(host: PromptobusHost, opts: LeadOptions): Promise<LeadPlan> {
  const plan = await planLeadImpl(host, opts);
  if (plan.routing) info(routingLine(plan.routing));
  if (opts.dryRun) {
    info(`root task: ${plan.task} · owner: Codex · model: ${plan.model} · effort: ${plan.effort ?? 'default'}`);
    info(`install root: ${plan.root} · sandbox: ${plan.launch.settings.sandbox}`);
    if (plan.resume?.processCheck === 'deferred')
      info('resume will verify that the previous launcher, holder and app-server have stopped');
    sayMcp(plan);
    info(`workspace skills: ${skillsNote(plan)}`);
    info(plan.prompt);
    ok('dry-run: nothing written to disk, root orchestrator not started');
    return plan;
  }
  const rawTool = opts.tool ?? plan.host.resolveToolBin('codex');
  const tool = withToolVersion(plan.driver, plan.host, normalizeLaunchTool(plan.driver, rawTool, plan.env));
  if (!tool.ok) throw new GateError(tool.reason);
  const refusal = optionRefusal(plan.driver, plan.effort, tool, plan.host);
  if (refusal) throw new GateError(refusal);
  const provenance = launchProvenance(plan.host, tool);
  info(provenanceLine(provenance));
  const leases = path.join(plan.home, 'lead-launches');
  mkdirSync(leases, { recursive: true });
  return withDirLockAsync(path.join(leases, plan.task), () => startLead(plan, tool, provenance), {
    waitMs: 0,
    onMissing: () => new GateError(`task ${plan.task} launch lease parent is missing`),
    onBusy: () => new GateError(`task ${plan.task} has another live root launcher; no session files were touched`),
  });
}

async function startLead(
  plan: LeadPlan,
  tool: LibToolBin,
  provenance: ReturnType<typeof launchProvenance>,
): Promise<LeadPlan> {
  if (plan.resume) {
    withTaskLock(plan.home, plan.task, () => {
      const version = recordVersion(plan.launch.sessionRecord!);
      const { owner, record } = resumeOwner(plan.host, plan.task, plan.driver, plan.env);
      managedCodexResumeDeath(plan.name, record, plan.env);
      if (
        !record.launchId ||
        !record.codexHome ||
        !record.threadId ||
        !sameRecordVersion(version) ||
        owner.metadata.sessionRecord !== version.file ||
        owner.metadata.nativeLaunchId !== record.launchId
      ) {
        throw new GateError('Managed Codex resume changed its previous record or current owner pointer');
      }
      plan.launch.managedResume = {
        version,
        ref: plan.name,
        home: plan.home,
        task: plan.task,
        address: ORCHESTRATOR,
        nativeId: record.threadId,
        nativeStore: realpathSync(record.codexHome),
        cwd: canonicalPath(record.cwd!),
        previousLaunchId: record.launchId,
        previous: record.nativeAdmission ?? null,
        launcherPid: process.pid,
        previousLauncherPid: owner.metadata.launcherPid ?? null,
      };
      upsertParticipant(plan.home, plan.task, {
        ...owner,
        metadata: {
          ...owner.metadata,
          sessionRecord: version.file,
          nativeLaunchId: record.launchId,
          launcherPid: process.pid,
        },
      });
    });
  } else if (taskExists(plan.home, plan.task)) {
    throw new GateError(`task ${plan.task} already exists; lead opens a new root and cannot replace its mailbox owner`);
  } else {
    if (typeof plan.driver.prepareRootLaunch !== 'function')
      throw new GateError('Codex driver cannot verify retained unbound roots before launch');
    plan.driver.prepareRootLaunch({ home: plan.home, task: plan.task, env: plan.env });
  }
  bus(plan.home, { cli: plan.host.version });
  const clearResumeLauncher = () => {
    if (plan.resume) {
      withTaskLock(plan.home, plan.task, () => {
        const current = bus(plan.home, { cli: plan.host.version }).readTask(plan.task);
        const owner = participantOf(current, ORCHESTRATOR);
        if (current.status === 'active' && owner?.metadata?.launcherPid === process.pid) {
          const resume = plan.launch.managedResume;
          if (
            !resume ||
            owner.harness !== 'codex' ||
            owner.mode !== 'managed' ||
            owner.sessionRef !== plan.name ||
            owner.metadata.owner !== resume.nativeId ||
            owner.metadata.sessionId !== resume.nativeId ||
            owner.metadata.sessionRecord !== resume.version.file ||
            (owner.metadata.nativeLaunchId !== resume.previousLaunchId &&
              (!plan.launch.service || owner.metadata.nativeLaunchId !== plan.launch.service.launchId))
          ) {
            throw new GateError(`task ${plan.task} changed its owner before resume reservation cleanup`);
          }
          const metadata = { ...owner.metadata };
          delete metadata.launcherPid;
          upsertParticipant(plan.home, plan.task, { ...owner, metadata });
        }
      });
    }
  };
  let spawned;
  try {
    await prepareStrictLaunch(plan.strictLaunch, plan.root);
    const strictWrite = await prepareStrictCheckoutWrite(plan.strictLaunch, plan.launch);
    plan.env = (
      await finalizeManagedServiceLaunch(plan.host, {
        ...plan,
        ref: plan.name,
        cwd: plan.root,
        deferTaskBinding: true,
      })
    ).env;
    if (strictWrite) reconcileStrictWriteContext(plan.launch.files, strictWrite);
    spawned = await launchDirectManagedDriver(
      plan.driver,
      plan.launch,
      {
        tool: tool as LibToolBin & { bin: string },
        host: plan.host,
        home: plan.home,
        task: plan.task,
        address: ORCHESTRATOR,
        cwd: plan.root,
        env: plan.env,
        ref: plan.name,
        role: ORCHESTRATOR,
        launchFailNote: ` A bound root keeps its thread history; recover with lead --resume --task ${plan.task}.`,
        persist: (id, state, full) => {
          if (state === 'dead' || !full) return;
          const version = recordVersion(plan.launch.sessionRecord!);
          const record = readSession(plan.name, plan.env);
          if (
            !record ||
            record.launchId !== plan.launch.service!.launchId ||
            record.threadId !== full ||
            record.ref !== plan.name ||
            record.home !== plan.home ||
            record.task !== plan.task ||
            record.address !== ORCHESTRATOR ||
            !sameRecordVersion(version)
          ) {
            throw new GateError(`task ${plan.task} changed native launch before owner publication`);
          }
          const owner = participantRecord(
            ORCHESTRATOR,
            {
              ...nativeContextMetadata(plan.selectedContext, {
                launchId: record.launchId,
                root: plan.root,
                role: ORCHESTRATOR,
              }),
              ...deliveredContextState(plan.selectedContext, {
                launchId: record.launchId,
                sessionId: full,
                sessionRecord: plan.launch.sessionRecord,
              }),
              mcpPermissions: plan.mcpPermissions,
              healthGeneration: record.launchId,
              owner: full,
              sessionId: full,
              session: id,
              sessionRef: plan.name,
              sessionRecord: plan.launch.sessionRecord,
              nativeLaunchId: record.launchId,
              harness: 'codex',
              mode: 'managed',
              name: plan.name,
              model: plan.model,
              ...(plan.effort ? { effort: plan.effort } : {}),
              mechanismPath: provenance.mechanismPath,
              mechanismVersion: plan.host.version,
              packagePath: provenance.packagePath,
              packageVersion: provenance.packageVersion,
              hostVersion: provenance.hostVersion,
              binaryPath: tool.bin,
              binaryVersion: tool.version,
              capabilities: plan.driver.capabilities,
            },
            registryOf(plan.host),
          );
          if (plan.resume) {
            withTaskLock(plan.home, plan.task, () => {
              const current = bus(plan.home, { cli: plan.host.version }).readTask(plan.task);
              const former = participantOf(current, ORCHESTRATOR);
              if (
                current.status !== 'active' ||
                former?.mode !== 'managed' ||
                former?.harness !== 'codex' ||
                ownerOf(former) !== full ||
                sessionRefOf(former) !== plan.name ||
                former.metadata.sessionRecord !== plan.launch.sessionRecord ||
                former.metadata.nativeLaunchId !== plan.launch.managedResume?.previousLaunchId ||
                former.metadata.launcherPid !== plan.launch.managedResume?.launcherPid ||
                former.metadata.launcherPid !== process.pid ||
                !sameRecordVersion(version)
              ) {
                throw new GateError(`task ${plan.task} changed owner while resuming; no new model turn started`);
              }
              upsertParticipant(plan.home, plan.task, {
                ...owner,
                metadata: { ...owner.metadata, launcherPid: former.metadata.launcherPid },
              });
            });
          } else {
            if (!sameRecordVersion(version))
              throw new GateError(`task ${plan.task} changed native record before creation`);
            bus(plan.home, { cli: plan.host.version }).createTask({
              id: plan.task,
              title: plan.title!,
              adapter: { ...pipelineSnapshot(plan.host), slug: plan.slug, ...bbObservationFields() },
              owner,
            });
          }
          mkdirSync(inboxDir(plan.home, plan.task, ORCHESTRATOR), { recursive: true });
          mkdirSync(filesDir(plan.home, plan.task), { recursive: true });
        },
      },
      plan.strictLaunch,
    ).catch((error) => revokeFailedManagedLaunch(plan.launch, error));
  } catch (error) {
    return revokeFailedManagedLaunch(plan.launch, error, clearResumeLauncher);
  }
  clearResumeLauncher();
  const { session, seen, output } = spawned;
  await ensureWarden(plan.home, plan.task, { host: plan.host });
  ok(`root task ${plan.task} owned by Codex thread ${session}`);
  plan.driver.saidLiftoff({ name: plan.name, seen, session, output });
  return plan;
}
