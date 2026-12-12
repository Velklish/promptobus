import { previewLaunch, type LaunchPreparationRequired } from './launch-preview.js';
import { finalizeManagedServiceLaunch, revokeFailedManagedLaunch } from './service-launch.js';
import { launchDirectManagedDriver } from './live-reservation.js';
import { renderOrchestratorInstructions } from './prompts/roles.js';
import { mkdirSync } from 'node:fs';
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
  withPlanningStore,
} from './store.js';
import {
  mcpNote,
  openLaunchStore,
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
  writeLaunchFiles,
} from './spawn.js';
import { managedGuardHookCommand } from '../dist/hooks.js';
import { boundSelection, assertOptions, routeLift, routingLine } from './models.js';
import { launchProvenance, provenanceLine } from './provenance.js';
import { ensureWarden } from './warden.js';
import { withDirLockAsync } from '../dist/fs/lock.js';
import { ownerOf, registryOf, requireManagedHttp, requireTaskId, sessionRefOf } from '../dist/index.js';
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
  chooseLaunchHarness,
  prepareStrictCheckoutWrite,
  prepareStrictLaunch,
  resolveStrictContextTask,
  resolveLaunchHarnesses,
  strictRoutingHost,
  validateLaunchHarness,
} from './strict-launch.js';
import type { StrictLaunchAdmission } from './strict-launch.js';
import { REGISTRY, provedRecordHarness } from './drivers.js';
import { recordVersion, sameRecordVersion } from './service-state.js';
import { supportsManagedRoot, type RootDriver, type RootHistory } from './managed-root.js';
import { harnessName } from './contract.js';
import { isDeepStrictEqual } from 'node:util';

import type { PromptobusHost, Participant, Task } from '../dist/index.js';
import type { SpawnOptions } from './spawn.js';
import type { LibToolBin } from './driver-runtime.js';
import type { ParticipantTools } from './prompts/roles.js';
import type { LibLaunchPlan } from './driver-runtime.js';

type Selection = ReturnType<typeof prepareNativeContext>;
type RootOwner = Omit<Participant, 'metadata'> & {
  metadata: Participant['metadata'] & { launcherPid?: number; model?: string; effort?: string };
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
    meta: Task;
    owner: RootOwner;
    record: RootHistory;
    processCheck: 'deferred' | 'verified';
  } | null;
  address: string;
  title: string | undefined;
  slug: string;
  brief: string;
  selectedContext: Selection;
  driver: RootDriver;
  model: string;
  effort: string | null;
  permissionMode: string;
  rules: string[];
  env: NodeJS.ProcessEnv;
  commonEnv: NodeJS.ProcessEnv;
  name: string;
  launch: LibLaunchPlan;
  prompt: string;
  mcpPermissions: ReturnType<typeof mcpPermissionsSnapshot>;
  mcpNote: ReturnType<typeof mcpNote>;
  routing: NonNullable<Awaited<ReturnType<typeof routeLift>>>['metadata'] | null;
  strictLaunch?: StrictLaunchAdmission | null;
}

function retainedOwner(host: PromptobusHost, task: string) {
  const home = canonicalPath(host.promptobusHome());
  const meta = bus(home, { cli: host.version }).readTask(task);
  const owner = participantOf(meta, ORCHESTRATOR) as RootOwner | null;
  const ref = sessionRefOf(owner);
  const nativeId = ownerOf(owner);
  const harness = provedRecordHarness(owner);
  if (
    meta.status !== 'active' ||
    meta.parent ||
    owner?.mode !== 'managed' ||
    !ref ||
    !nativeId ||
    !harness ||
    !Object.hasOwn(REGISTRY.drivers, harness) ||
    owner.metadata.nativeStop ||
    (owner.metadata.sessionId && owner.metadata.sessionId !== nativeId)
  ) {
    throw new GateError(`task ${task} has no matching active managed root owner to resume`);
  }
  return { meta, owner, harness, ref, nativeId, home };
}

function resumeOwner(
  host: PromptobusHost,
  retained: ReturnType<typeof retainedOwner>,
  driver: RootDriver,
  env: NodeJS.ProcessEnv,
  deferProcessCheck = false,
): NonNullable<LeadPlan['resume']> {
  const { home, meta, owner, ref, nativeId, harness } = retained;
  if (harness !== driver.id) throw new GateError('Managed root resume cannot switch harness');
  if (!driver.managedRoot.resumeState) throw new GateError(`${driver.id} cannot resume managed root history`);
  const record = driver.managedRoot.resumeState({
    ref,
    home,
    cwd: canonicalPath(host.workspaceRoot()),
    task: meta.id,
    address: ORCHESTRATOR,
    nativeId,
    launcherPid: owner.metadata.launcherPid,
    deferProcessCheck,
    env,
  });
  if (
    record.nativeId !== nativeId ||
    !record.nativeStore ||
    !record.launchId ||
    (owner.metadata.sessionRecord !== undefined && owner.metadata.sessionRecord !== record.version.file) ||
    (owner.metadata.nativeLaunchId !== undefined && owner.metadata.nativeLaunchId !== record.launchId) ||
    !sameRecordVersion(record.version)
  )
    throw new GateError('Managed root resume changed its previous record or current owner pointer');
  return { meta, owner, record, processCheck: deferProcessCheck ? 'deferred' : 'verified' };
}

/** A new root owner uses the same holder and private-home protocol as a teamlead. */
export async function planLead(
  rootOrHost: unknown,
  opts: LeadOptions = {},
): Promise<LeadPlan | LaunchPreparationRequired> {
  assertOptions(opts);
  const host = hostOf(rootOrHost);
  return previewLaunch(host, () => planLeadImpl(host, { ...opts, dryRun: true, refresh: false }));
}

async function planLeadImpl(host: PromptobusHost, opts: LeadOptions): Promise<LeadPlan> {
  if (opts.task !== undefined) requireTaskId(opts.task);
  if (opts.resume && !opts.task) throw new GateError('lead --resume requires --task <existing-id>');
  const root = canonicalPath(host.workspaceRoot());
  const retained = opts.resume ? retainedOwner(host, opts.task!) : null;
  if (retained && opts.harness !== undefined && opts.harness !== retained.harness)
    throw new GateError('Managed root resume cannot switch harness');
  const allowedHarnesses = Object.values(REGISTRY.drivers)
    .filter(supportsManagedRoot)
    .map((driver) => driver.id);
  const request = { cwd: root, role: ORCHESTRATOR, catalogRole: ORCHESTRATOR, allowedHarnesses };
  const explicit = retained?.harness ?? opts.harness;
  if (explicit !== undefined && !allowedHarnesses.includes(explicit))
    throw new GateError(
      `managed root lead supports only ${allowedHarnesses.map(harnessName).join(', ') || 'drivers with managed root operations'}; another harness can own a task from its existing session`,
    );
  const resolved = await resolveLaunchHarnesses(host, request);
  const { strict: strictResolved, eligible } = resolved;
  // The strict Host authorizes a retained owner in resume mode, including a disabled harness.
  const requested = strictResolved ? opts.harness : explicit;
  if (requested !== undefined) validateLaunchHarness(resolved, requested, request);
  const select = () =>
    routeLift(strictRoutingHost(host, eligible), {
      role: ORCHESTRATOR,
      harness: explicit,
      ...boundSelection(retained?.owner, opts),
      prefer: opts.prefer,
      complexity: opts.complexity,
      allowPayg: opts.allowPayg,
      refresh: opts.refresh,
      dryRun: opts.dryRun,
      address: ORCHESTRATOR,
      taskMeta: retained?.meta,
      adapterFor: opts.adapterFor,
      chooseHarness: opts.chooseHarness,
    });
  let routed = retained ? null : await select();
  const harness =
    retained?.harness ??
    (await chooseLaunchHarness(resolved, {
      role: ORCHESTRATOR,
      explicitHarness: explicit,
      routedHarness: routed?.harness,
      chooseHarness: opts.chooseHarness,
      dryRun: opts.dryRun,
    }));
  const driver = REGISTRY.drivers[harness];
  if (!driver || !supportsManagedRoot(driver)) throw new GateError('Missing managed root operations');
  requireManagedHttp(driver);
  const commonEnv = { ...process.env, ...host.extraEnv() };
  const env = driver.sessionEnv(commonEnv);
  const resumed = retained ? resumeOwner(host, retained, driver, env, opts.dryRun) : null;
  const permissionMode = driver.managedRoot.permission(opts.permissionMode ?? resumed?.record.permissionMode);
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
  const strictLaunch = strictResolved
    ? await authorizeStrictPreflight(strictResolved, {
        ...request,
        driver,
        task: resolveStrictContextTask(host, { taskId: task, options: opts, participant: resumed?.owner }),
        mode: !resumed ? 'new' : opts.replaceContext ? 'replace' : 'resume',
        participant: resumed ? ORCHESTRATOR : undefined,
      })
    : null;
  if (retained) routed = await select();
  const selectedContext = prepareNativeContext(host, {
    root,
    role: ORCHESTRATOR,
    taskId: task,
    options: opts,
    participant: resumed?.owner,
  });
  assertNativeContextDriver(selectedContext, driver);
  if (!routed) throw new GateError('Model selection is missing');
  const model = routed.model;
  const effort = resolveEffort(routed.effort ?? undefined, driver);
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
        preamble: driver.phrases.rootPreamble!({ task, root }),
        delivery:
          'The holder and warden deliver postcards for actionable owner mail. Readable progress-only status does not start a turn;',
        operationalRules: driver.phrases.promptRulesFor!(ORCHESTRATOR),
      },
    }) + nativeContextPrompt(selectedContext);
  const name = resumed ? sessionRefOf(resumed.owner)! : `Orchestrator: ${shortTitle(title) || slug} (${task})`;
  const launch = driver.managedRoot.prepare(
    {
      ref: name,
      home,
      role: ORCHESTRATOR,
      task,
      address: ORCHESTRATOR,
      root,
      cwd: root,
      mcp: mcp.descriptor,
      guardCommand: managedGuardHookCommand(host, { address: ORCHESTRATOR, taskId: task, home }, process.platform),
      prompt,
      model,
      effort,
      permissionMode,
      addDirs,
      env,
      selectedContext,
      skillsRoot: selectedContext ? null : root,
      readFiles: selectedContext
        ? [...rules, ...selectedContext.resources.map((resource) => resource.path)]
        : undefined,
      readSkillDirs: selectedContext ? selectedContext.skills.map((skill) => skill.root) : undefined,
      sharedCheckout: Boolean(strictLaunch),
    },
    resumed?.record,
  );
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
  assertOptions(opts);
  const host = hostOf(rootOrHost);
  if (!opts.dryRun) return leadImpl(host, opts);
  return previewLaunch(host, () => leadImpl(host, opts), true);
}

async function leadImpl(host: PromptobusHost, opts: LeadOptions): Promise<LeadPlan> {
  const plan = await withPlanningStore(host, () => planLeadImpl(host, opts));
  if (plan.routing) info(routingLine(plan.routing));
  if (opts.dryRun) {
    info(
      `root task: ${plan.task} · owner: ${harnessName(plan.driver.id)} · model: ${plan.model} · effort: ${plan.effort ?? 'default'}`,
    );
    info(
      `install root: ${plan.root} · sandbox: ${(plan.launch.settings as { sandbox?: string } | null)?.sandbox ?? plan.permissionMode}`,
    );
    if (plan.resume?.processCheck === 'deferred')
      info('resume will verify that the previous launcher and native processes have stopped');
    sayMcp(plan);
    info(`workspace skills: ${skillsNote(plan)}`);
    info(plan.prompt);
    ok('dry-run: nothing written to disk, root orchestrator not started');
    return plan;
  }
  openLaunchStore(host, {
    ...plan,
    taskId: plan.task,
    address: ORCHESTRATOR,
    participant: plan.resume?.owner ?? null,
  });
  const rawTool = opts.tool ?? plan.host.resolveToolBin(plan.driver.id);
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
      const { owner, record, meta } = resumeOwner(
        plan.host,
        retainedOwner(plan.host, plan.task),
        plan.driver,
        plan.env,
      );
      const before = plan.resume!;
      if (
        !isDeepStrictEqual(owner, before.owner) ||
        meta.created !== before.meta.created ||
        !sameRecordVersion(before.record.version) ||
        record.version.file !== before.record.version.file ||
        record.nativeStore !== before.record.nativeStore ||
        record.launchId !== before.record.launchId ||
        owner.metadata.sessionRecord !== record.version.file ||
        owner.metadata.nativeLaunchId !== record.launchId
      )
        throw new GateError('Managed root resume changed its previous record or current owner pointer');
      record.reserve(plan.launch);
      upsertParticipant(plan.home, plan.task, {
        ...owner,
        metadata: {
          ...owner.metadata,
          sessionRecord: record.version.file,
          nativeLaunchId: record.launchId,
          launcherPid: process.pid,
        },
      });
    });
  } else if (taskExists(plan.home, plan.task)) {
    throw new GateError(`task ${plan.task} already exists; lead opens a new root and cannot replace its mailbox owner`);
  } else {
    plan.driver.prepareRootLaunch({ home: plan.home, task: plan.task, env: plan.env });
  }
  const clearResumeLauncher = () => {
    if (plan.resume) {
      withTaskLock(plan.home, plan.task, () => {
        const current = bus(plan.home, { cli: plan.host.version }).readTask(plan.task);
        const owner = participantOf(current, ORCHESTRATOR);
        if (current.status === 'active' && owner?.metadata?.launcherPid === process.pid) {
          const resume = plan.resume!.record;
          if (
            current.created !== plan.resume!.meta.created ||
            provedRecordHarness(owner) !== plan.driver.id ||
            owner.mode !== 'managed' ||
            owner.sessionRef !== plan.name ||
            owner.metadata.owner !== resume.nativeId ||
            owner.metadata.sessionId !== resume.nativeId ||
            owner.metadata.sessionRecord !== resume.version.file ||
            (owner.metadata.nativeLaunchId !== resume.launchId &&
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
  let published: string | undefined;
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
    writeLaunchFiles(
      plan.launch.files,
      plan.driver.options.launchDirs,
      plan.launch.prepareMcpRoot,
      strictWrite ?? undefined,
    );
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
          if (state === 'dead') return;
          if (!full || published || (plan.resume && full !== plan.resume.record.nativeId))
            throw new GateError('Managed root requires one confirmed native owner');
          const version = recordVersion(plan.launch.sessionRecord!);
          const launchId = plan.launch.service!.launchId;
          plan.driver.managedRoot.verifyPublication({
            ref: plan.name,
            env: plan.env,
            home: plan.home,
            task: plan.task,
            cwd: plan.root,
            address: ORCHESTRATOR,
            version,
            nativeId: full,
            launchId,
            history: plan.resume?.record,
          });
          const owner = participantRecord(
            ORCHESTRATOR,
            {
              ...nativeContextMetadata(plan.selectedContext, {
                launchId,
                root: plan.root,
                role: ORCHESTRATOR,
              }),
              ...deliveredContextState(plan.selectedContext, {
                launchId,
                sessionId: full,
                sessionRecord: plan.launch.sessionRecord,
              }),
              mcpPermissions: plan.mcpPermissions,
              healthGeneration: launchId,
              owner: full,
              sessionId: full,
              session: id,
              sessionRef: plan.name,
              sessionRecord: plan.launch.sessionRecord,
              nativeLaunchId: launchId,
              harness: plan.driver.id,
              mode: 'managed',
              name: plan.name,
              model: plan.model,
              ...(plan.routing ? { routing: plan.routing } : {}),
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
                provedRecordHarness(former) !== plan.driver.id ||
                ownerOf(former) !== full ||
                sessionRefOf(former) !== plan.name ||
                former.metadata.sessionRecord !== plan.launch.sessionRecord ||
                former.metadata.nativeLaunchId !== plan.resume!.record.launchId ||
                current.created !== plan.resume!.meta.created ||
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
          published = full;
          mkdirSync(inboxDir(plan.home, plan.task, ORCHESTRATOR), { recursive: true });
          mkdirSync(filesDir(plan.home, plan.task), { recursive: true });
        },
      },
      plan.strictLaunch,
    ).catch((error) => revokeFailedManagedLaunch(plan.launch, error));
    if (!published) throw new GateError('Managed root did not confirm a native owner');
  } catch (error) {
    return revokeFailedManagedLaunch(plan.launch, error, clearResumeLauncher);
  }
  clearResumeLauncher();
  const { session, seen, output } = spawned;
  await ensureWarden(plan.home, plan.task, { host: plan.host });
  ok(`root task ${plan.task} owned by ${harnessName(plan.driver.id)} thread ${session}`);
  plan.driver.saidLiftoff?.({ name: plan.name, seen, session, output });
  return plan;
}
