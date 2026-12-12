import { shellQuote } from '../dist/fs/shell.js';
import { previewLaunch, type LaunchPreparationRequired } from './launch-preview.js';
import { finalizeManagedServiceLaunch, revokeFailedManagedLaunch } from './service-launch.js';
import { launchDirectManagedDriver, LiveAdmissionError } from './live-reservation.js';
import { renderReporterInstructions } from './prompts/roles.js';
import path from 'node:path';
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
import { randomUUID } from 'node:crypto';
import { GateError, registryOf, requireManagedHttp, REVIEWER, ROUTING_FIELD } from '../dist/index.js';
import {
  persistNativeParticipant,
  releaseNativeReservation,
  reserveNativeParticipant,
  restoreReplacedParticipant,
} from './native-lifecycle.js';
import { driverOf, driverReservesLaunchId, forgetSessions, REGISTRY, snapshotOf } from './drivers.js';
import { hostOf } from './host.js';
import { info, ok, fail, warn } from './util.js';
import {
  canonicalPath,
  contactsOf,
  participantMcpPath,
  participantOf,
  participantRecord,
  participantSettingsPath,
  pidAlive,
  readTask,
  upsertParticipant,
  withPlanningStore,
  withTaskLock,
} from './store.js';
import {
  contactsSection,
  dryRunToolNote,
  guardHookNote,
  liftHarness,
  mcpNote,
  mcpServerLines,
  normalizeLaunchTool,
  openLaunchStore,
  optionRefusal,
  participantMcp,
  participantPluginDir,
  PROMPTOBUS_SERVER,
  resolveEffort,
  resolvePermissionMode,
  sayMcp,
  sayTool,
  sessionEnvNote,
  shortTitle,
  participantSettingsSource,
  skillsNote,
  toolName,
  withToolVersion,
  writeLaunchFiles,
} from './spawn.js';
import { reviewerDenyTools } from './review.js';
import { managedGuardHookCommand } from '../dist/hooks.js';
import { routeLift, routingLine, sayDecision } from './models.js';
import { loadCatalog } from './model-routing/catalog.js';
import { participantSession, reportReliftArgs, unknownWhy } from './status.js';
import { launchProvenance, provenanceLine } from './provenance.js';
import { ensureWarden, handOverContactPoints } from './warden.js';

import type { DriverDenyTool, Participant, PromptobusHost, SessionSnapshot, Task } from '../dist/index.js';
import type { LibDriver, LibLaunchPlan, LibSpawnContext } from './driver-runtime.js';
import type { SpawnOptions } from './spawn.js';

type ReportOptions = SpawnOptions;
interface ReporterPromptPlan {
  host: PromptobusHost;
  home: string;
  task: string;
  root: string;
  rules: string[];
  driver: LibDriver;
  contacts: ReturnType<typeof contactsOf>;
}

type ReportRouting = NonNullable<Awaited<ReturnType<typeof routeLift>>>;
interface ReportPlan extends ReporterPromptPlan {
  meta: Task;
  former: Participant | null;
  formerSessions: SessionSnapshot;
  name: string;
  model: string;
  effort: ReturnType<typeof resolveEffort>;
  permissionMode: ReturnType<typeof resolvePermissionMode>;
  addDirs: string[];
  selectedContext: ReturnType<typeof prepareNativeContext>;
  mcpConfigPath: string;
  settingsPath: string;
  guardCommand: string;
  env: NodeJS.ProcessEnv;
  commonEnv: NodeJS.ProcessEnv;
  denyTools: DriverDenyTool[];
  mcpPermissions: ReturnType<typeof mcpPermissionsSnapshot>;
  pluginDir: string | null;
  mcpNote: ReturnType<typeof mcpNote>;
  routing: ReportRouting['metadata'] | null;
  decision: ReportRouting['decision'] | null;
  routingSkipped: string | null;
  prompt: string;
  launch: LibLaunchPlan;
  strictLaunch?: StrictLaunchAdmission | null;
}

export { reportQuestion } from './report-channel.js';

const REPORTER = 'reporter';

function requireFreeReporter(former: Participant | null, sessions: SessionSnapshot, driver: LibDriver, task: string) {
  if (!former) return;
  const pid = former.metadata?.launchPid;
  const unlaunched =
    typeof former.metadata?.nativeLaunchId === 'string' &&
    former.metadata.nativeLaunchId &&
    former.metadata.nativeUnlaunched === former.metadata.nativeLaunchId;
  if (former.metadata?.pending && !unlaunched && pidAlive(pid as number)) {
    throw new GateError(`reporter launch of task ${task} is already in progress (pid ${pid}); retry after it finishes`);
  }
  const state = participantSession(former, sessions);
  if (state !== 'dead') {
    const why = state === 'unknown' ? ` (${unknownWhy(former, sessions, driver)})` : '';
    throw new GateError(`reporter of task ${task} is already ${state}${why}; stop it before relifting`);
  }
}

function reporterPrompt(plan: ReporterPromptPlan) {
  const bus = (name: string) =>
    plan.driver.reporterTool?.(name) ?? toolName(plan.driver, PROMPTOBUS_SERVER, name, plan.host);
  return renderReporterInstructions({
    task: plan.task,
    root: plan.root,
    rules: plan.rules,
    bindings: {
      tools: Object.fromEntries(
        ['promptobus_send', 'promptobus_task', 'promptobus_digest', 'promptobus_status', 'promptobus_ask'].map(
          (name) => [name, bus(name)],
        ),
      ) as Parameters<typeof renderReporterInstructions>[0]['bindings']['tools'],
      contacts: contactsSection(plan.contacts, bus('promptobus_task')),
      journalSources: `The root task journal and its child journals under ${plan.home}/tasks are your sources.`,
      digestView: 'the same root-tree page as digest --json',
      journalBody: 'a journal message file',
      answerChannel: plan.driver.phrases.reporter?.answerChannel ?? 'in this window',
      fileBoundary: plan.driver.phrases.reporter?.fileBoundary ?? 'Bash and file writes are denied.',
    },
  });
}

export async function planReport(
  rootOrHost: unknown,
  opts: ReportOptions = {},
): Promise<ReportPlan | LaunchPreparationRequired> {
  const host = hostOf(rootOrHost);
  return previewLaunch(host, () => planReportImpl(host, { ...opts, dryRun: true, refresh: false }));
}

async function planReportImpl(host: PromptobusHost, opts: ReportOptions): Promise<ReportPlan> {
  const home = canonicalPath(host.promptobusHome());
  const task = opts.task;
  if (!task) throw new GateError('report needs --task <root>');
  const meta = readTask(home, task);
  if (meta.parent) throw new GateError(`report needs a root task; ${task} is a child of ${meta.parent}`);
  if (meta.status !== 'active') throw new GateError(`task ${task} is closed — there is nobody for the reporter to ask`);
  const root = canonicalPath(host.workspaceRoot());
  const resolved = await resolveLaunchHarnesses(host, {
    cwd: root,
    role: REPORTER,
    catalogRole: REPORTER,
  });
  const former = participantOf(meta, REPORTER);
  const formerDriver = former ? driverOf(former) : null;
  const requestedHarness = opts.harness ?? formerDriver?.id ?? null;
  if (formerDriver && requestedHarness !== formerDriver.id)
    throw new GateError(
      `reporter was lifted by harness ${formerDriver.id}; a relift cannot change its harness to ${requestedHarness}`,
    );
  const { eligible, strict: strictResolved } = resolved;
  if (requestedHarness !== null)
    validateLaunchHarness(resolved, requestedHarness, { role: REPORTER, catalogRole: REPORTER });
  if (!eligible.length) await chooseLaunchHarness(resolved, { role: REPORTER });
  if (former && !opts.dryRun && opts.sessions === undefined) forgetSessions();
  const sessions = former ? (opts.sessions === undefined ? snapshotOf([former], opts.dryRun) : opts.sessions) : null;
  if (formerDriver) requireFreeReporter(former, sessions, formerDriver, task);
  let unratedPicked: string | null = null;
  const routed = former
    ? null
    : await routeLift(strictRoutingHost(host, eligible), {
        role: REVIEWER,
        strategy: opts.strategy,
        harness: requestedHarness,
        model: opts.model,
        effort: opts.effort,
        allowPayg: opts.allowPayg,
        refresh: opts.refresh,
        dryRun: opts.dryRun,
        taskMeta: meta,
        address: REPORTER,
        adapterFor: opts.adapterFor,
        chooseHarness: opts.chooseHarness,
        onUnratedHarness: (picked) => {
          unratedPicked = picked;
        },
      });
  if (opts.model || routed) {
    const matches = loadCatalog({ host }).tuples.filter((tuple) => tuple.model === (opts.model ?? routed?.model));
    if (
      routed &&
      !matches.some(
        (tuple) => tuple.id === routed.metadata.tupleId && Array.isArray(tuple.roles) && tuple.roles.includes(REVIEWER),
      )
    )
      throw new GateError('reporter strategy requires a reviewer-rated tuple');
    if (matches.length) {
      resolved.eligible = eligible.filter((id) => matches.some((tuple) => tuple.harness === id));
      if (requestedHarness && !resolved.eligible.includes(requestedHarness))
        throw new GateError(`--model ${opts.model} is not rated for ${requestedHarness}`);
      if (!resolved.eligible.length)
        throw new GateError(`--model ${opts.model} is not rated for any eligible reporter harness`);
    }
  }
  const choice = {
    role: REPORTER,
    explicitHarness: unratedPicked ?? requestedHarness,
    routedHarness: routed?.harness ?? null,
    chooseHarness: opts.chooseHarness,
    dryRun: opts.dryRun,
  };
  const chosenHarness = await chooseLaunchHarness(resolved, choice);
  const driver = formerDriver ?? liftHarness(host, chosenHarness, resolved.harnesses);
  requireManagedHttp(driver);
  driver.validateReporterModel?.(opts.model ?? former?.metadata.model ?? routed?.model);
  const strictLaunch = strictResolved
    ? await authorizeStrictPreflight(strictResolved, {
        cwd: root,
        driver,
        role: REPORTER,
        catalogRole: REPORTER,
        task: resolveStrictContextTask(host, { taskId: task, options: opts, participant: former }),
        mode: !former ? 'new' : opts.replaceContext ? 'replace' : 'resume',
        participant: former ? REPORTER : undefined,
      })
    : null;
  const selectedContext = prepareNativeContext(host, {
    root,
    role: REPORTER,
    taskId: task,
    options: opts,
    participant: former,
  });
  assertNativeContextDriver(selectedContext, driver);
  const model = (opts.model ?? former?.metadata?.model ?? routed?.model ?? driver.options.defaultModel) as string;
  const effort = resolveEffort(
    (opts.effort ?? former?.metadata?.effort ?? routed?.effort ?? undefined) as string | null | undefined,
    driver,
  );
  const permissionMode = resolvePermissionMode(
    driver.options.readOnlyPermissionMode ?? opts.permissionMode,
    driver,
    null,
  );
  const name = `Reporter: ${shortTitle(meta.title) || meta.adapter?.slug || 'task'} (${task})`;
  const rules = contextRules(selectedContext, () => host.collectRules(root));
  const ruleDirs = [...new Set(rules.filter((file) => !file.startsWith(root + path.sep)).map(path.dirname))];
  const addDirs = [...new Set([...ruleDirs, home])];
  const mcpConfigPath = participantMcpPath(home, task, REPORTER);
  const settingsPath = participantSettingsPath(home, task, REPORTER);
  const guardCommand = managedGuardHookCommand(host, { address: REPORTER, taskId: task, home }, process.platform);
  const commonEnv = { ...process.env, ...host.extraEnv() };
  const env = driver.sessionEnv(commonEnv);
  const mcp = participantMcp(host, { address: REPORTER, taskId: task, home }, driver);
  const declaredServers = Object.keys(mcp.descriptor.servers ?? {}).filter((server) => server !== PROMPTOBUS_SERVER);
  const deny = reviewerDenyTools(host, driver, declaredServers);
  if (deny.refusal) throw new GateError(deny.refusal);
  const denyTools = [...deny.tools, ...driver.mcpDenyTools!([{ server: PROMPTOBUS_SERVER, tool: 'promptobus_send' }])];
  const mcpPermissions = mcpPermissionsSnapshot({ permissionMode, declaredServers, denyTools });
  if (former) verifyRecordedMcpPermissions(former, mcpPermissions, Boolean(opts.replaceContext));
  const plan = {
    host,
    home,
    root,
    task,
    meta,
    former,
    formerSessions: sessions,
    driver,
    name,
    model,
    effort,
    permissionMode,
    rules,
    addDirs,
    selectedContext,
    mcpConfigPath,
    settingsPath,
    guardCommand,
    env,
    commonEnv,
    denyTools,
    mcpPermissions,
    pluginDir: selectedContext ? null : participantPluginDir(host),
    mcpNote: mcpNote(mcp, 'reporter'),
    routing: routed?.metadata ?? null,
    decision: routed?.decision ?? null,
    routingSkipped: former && opts.strategy ? 'reporter: --strategy is ignored on a relift' : null,
    contacts: contactsOf(home, task, REPORTER, {
      registry: registryOf(host),
      seats: [
        {
          meta,
          sender: former ?? participantRecord(REPORTER, {}, registryOf(host)),
        },
      ],
    }),
  };
  const prompt = reporterPrompt(plan) + nativeContextPrompt(selectedContext);
  const launch = driver.prepare!({
    ref: name,
    role: REPORTER,
    mcp: mcp.descriptor,
    prompt,
    model,
    effort,
    permissionMode,
    addDirs,
    pluginDir: plan.pluginDir,
    mcpConfigPath,
    settingsPath,
    guardCommand,
    denyTools,
    settingsSource: selectedContext ? undefined : participantSettingsSource(host),
    selectedContext,
    skillsRoot: selectedContext ? null : root,
    readFiles: selectedContext ? [...rules, ...selectedContext.resources.map((resource) => resource.path)] : undefined,
    readSkillDirs: selectedContext ? selectedContext.skills.map((skill) => skill.root) : undefined,
    cwd: root,
    home,
    root,
    task,
    address: REPORTER,
    env,
    sharedCheckout: Boolean(strictLaunch),
  });
  return { ...plan, prompt, launch, strictLaunch };
}

export async function report(
  rootOrHost: unknown,
  opts: ReportOptions = {},
): Promise<ReportPlan | LaunchPreparationRequired> {
  const host = hostOf(rootOrHost);
  if (!opts.dryRun) return reportImpl(host, opts);
  return previewLaunch(host, () => reportImpl(host, opts), true);
}

async function reportImpl(host: PromptobusHost, opts: ReportOptions): Promise<ReportPlan> {
  const plan = await withPlanningStore(host, () => planReportImpl(host, opts));
  if (plan.routingSkipped) warn(plan.routingSkipped);
  if (plan.routing) info(routingLine(plan.routing));
  if (opts.dryRun) {
    info(`root task: ${plan.task} · reporter address: ${REPORTER} · session: "${plan.name}"`);
    info(
      `install root: ${plan.root} · harness: ${plan.driver.id} · model: ${plan.model}` +
        (plan.effort ? ` · effort: ${plan.effort}` : ''),
    );
    if (plan.decision) sayDecision(plan.decision);
    info(`mcp-config: ${plan.mcpConfigPath} · default task ${plan.task}`);
    for (const line of mcpServerLines(plan.launch.mcpConfig)) info(`  ${line}`);
    info(
      `deny tools: ${plan.denyTools.map((entry) => (typeof entry === 'string' ? entry : `${entry.server}/${entry.tool}`)).join(', ')}`,
    );
    info(`workspace skills: ${skillsNote(plan)}`);
    info(guardHookNote(plan));
    info(sessionEnvNote(plan.driver, plan.host));
    info(dryRunToolNote(plan.driver));
    info('command:');
    console.log(
      `  cd ${shellQuote(plan.root)} && ${plan.launch.dryRunCommand ?? `${plan.driver.options.tool} ${plan.launch.argv.slice(0, -1).map(shellQuote).join(' ')} <prompt>`}`,
    );
    info('prompt:');
    console.log(plan.prompt);
    ok('dry-run: nothing written to disk, reporter not started');
    return plan;
  }
  const rawTool = opts.tool ?? plan.host.resolveToolBin(plan.driver.options.tool);
  const tool = withToolVersion(plan.driver, plan.host, normalizeLaunchTool(plan.driver, rawTool, plan.env));
  sayTool(tool, { reason: false });
  if (!tool.ok) fail(tool.reason);
  const refused = optionRefusal(plan.driver, plan.effort, tool, plan.host);
  if (refused) fail(refused);
  plan.driver.validateReporterTool?.(tool.bin!, plan.launch.env ?? plan.env, plan.root);
  openLaunchStore(host, { ...plan, taskId: plan.task, address: REPORTER, participant: plan.former });
  const provenance = launchProvenance(plan.host, tool);
  info(provenanceLine(provenance));
  sayMcp(plan);
  const reservesLaunch = driverReservesLaunchId(plan.driver, REPORTER);
  const launchToken = randomUUID();
  let record: Participant;
  withTaskLock(plan.home, plan.task, () => {
    const currentMeta = readTask(plan.home, plan.task);
    if (currentMeta.parent || currentMeta.status !== 'active') {
      throw new GateError(`task ${plan.task} changed while planning the reporter; retry report`);
    }
    const current = participantOf(currentMeta, REPORTER);
    if (JSON.stringify(current) !== JSON.stringify(plan.former)) {
      throw new GateError(`reporter of task ${plan.task} changed while planning; retry report`);
    }
    requireFreeReporter(current, plan.formerSessions, plan.driver, plan.task);
    ({ record } = reserveNativeParticipant(
      plan.home,
      plan.task,
      participantRecord(
        REPORTER,
        {
          ...nativeContextMetadata(plan.selectedContext, {
            launchId: launchToken,
            root: plan.root,
            role: REPORTER,
          }),
          mcpPermissions: plan.mcpPermissions,
          harness: plan.driver.id,
          mode: 'managed',
          name: plan.name,
          sessionRef: plan.name,
          ...(plan.launch.sessionRecord ? { sessionRecord: plan.launch.sessionRecord } : {}),
          session: null,
          model: plan.model,
          ...(plan.effort ? { effort: plan.effort } : {}),
          ...(plan.routing ? { [ROUTING_FIELD]: plan.routing } : {}),
          started: new Date().toISOString(),
          pending: true,
          launchPid: process.pid,
          launchToken,
          mechanismPath: provenance.mechanismPath,
          mechanismPathIssue: provenance.mechanismPathIssue,
          mechanismVersion: plan.host.version,
          packagePath: provenance.packagePath,
          packageVersion: provenance.packageVersion,
          packageIssue: provenance.packageIssue,
          hostVersion: provenance.hostVersion,
          binaryPath: provenance.binaryPath,
          binaryVersion: provenance.binaryVersion,
        },
        registryOf(plan.host),
      ),
      current,
      REGISTRY,
    ));
  });
  if (reservesLaunch) plan.launch.launchId = record!.metadata.nativeLaunchId as string;
  else plan.launch.launchId ??= launchToken;
  try {
    await prepareStrictLaunch(plan.strictLaunch, plan.root);
    const strictWrite = await prepareStrictCheckoutWrite(plan.strictLaunch, plan.launch);
    plan.env = (
      await finalizeManagedServiceLaunch(plan.host, {
        ...plan,
        address: REPORTER,
        ref: plan.name,
        cwd: plan.root,
      })
    ).env;
    writeLaunchFiles(
      plan.launch.files,
      plan.driver.options.launchDirs,
      plan.launch.prepareMcpRoot,
      strictWrite ?? undefined,
    );
  } catch (error) {
    return revokeFailedManagedLaunch(plan.launch, error, () => {
      if (plan.former && (opts.replaceContext || plan.strictLaunch)) {
        restoreReplacedParticipant(plan.home, plan.task, record!, plan.former);
      } else {
        releaseNativeReservation(plan.home, plan.task, record!);
      }
    });
  }
  const repeat = plan.host.busCommand(reportReliftArgs(plan.task, plan.driver.id));
  let lostSession: string | null = null;
  let launched: Awaited<ReturnType<NonNullable<LibDriver['spawn']>>>;
  try {
    launched = await launchDirectManagedDriver(
      plan.driver,
      plan.launch,
      {
        tool: tool as LibSpawnContext['tool'],
        host: plan.host,
        home: plan.home,
        task: plan.task,
        address: REPORTER,
        cwd: plan.root,
        env: plan.env,
        ref: plan.name,
        role: REPORTER,
        noun: 'reporter',
        launchFailNote: ` Reporter record kept in task ${plan.task}; retry ${repeat}.`,
        deadNote: ` Retry ${repeat}.`,
        unboundNote: ` The launched session may be orphaned; inspect ${plan.driver.phrases.sessions} before retrying ${repeat}.`,
        awaitOptions: opts.awaitOptions,
        requireLaunchMatch: true,
        persist: (id, state, full) =>
          withTaskLock(plan.home, plan.task, () => {
            const current = participantOf(readTask(plan.home, plan.task), REPORTER);
            const deliveryPatch =
              state !== 'dead' && Boolean(id ?? full)
                ? deliveredContextState(plan.selectedContext, {
                    launchId:
                      (record.metadata.nativeLaunchId as string | undefined) ?? plan.launch.launchId ?? launchToken,
                    sessionId: full ?? id ?? null,
                    sessionRecord:
                      (current?.metadata?.sessionRecord as string | undefined) ??
                      (record.metadata.sessionRecord as string | undefined) ??
                      plan.launch.sessionRecord ??
                      null,
                  })
                : {};
            if (reservesLaunch)
              return persistNativeParticipant(plan.home, plan.task, record, {
                session: id ?? null,
                ...(full ? { sessionId: full } : {}),
                pending: state === 'dead' ? true : undefined,
                launchPid: undefined,
                launchToken: undefined,
                ...deliveryPatch,
              });
            if (current?.metadata?.launchToken !== launchToken) {
              lostSession = id ?? null;
              throw new GateError(
                `reporter reservation of task ${plan.task} changed during launch; refusing this session`,
              );
            }
            const metadata = { ...record.metadata };
            delete metadata.pending;
            delete metadata.launchPid;
            delete metadata.launchToken;
            return upsertParticipant(plan.home, plan.task, {
              ...record,
              metadata: {
                ...metadata,
                reporterLaunchId: plan.launch.launchId,
                session: id ?? null,
                ...(full ? { sessionId: full } : {}),
                ...(current.metadata?.sessionRecord ? { sessionRecord: current.metadata.sessionRecord } : {}),
                ...deliveryPatch,
                ...(state === 'dead' ? { pending: true } : {}),
              },
            });
          }),
      },
      plan.strictLaunch,
    ).catch((error) =>
      revokeFailedManagedLaunch(plan.launch, error, () => {
        if (error instanceof LiveAdmissionError) {
          if (plan.former) restoreReplacedParticipant(plan.home, plan.task, record!, plan.former);
          else releaseNativeReservation(plan.home, plan.task, record!);
        }
      }),
    );
  } catch (error) {
    return revokeFailedManagedLaunch(plan.launch, error, async () => {
      if (!lostSession) return;
      plan.driver.stopOrphanedSession?.(lostSession, { cwd: plan.root, env: plan.env, tool });
    });
  }
  const { output, session, seen } = launched;
  handOverContactPoints(plan.home, { env: process.env });
  await ensureWarden(plan.home, plan.task, { host: plan.host });
  ok(`reporter lifted for root task ${plan.task}${session ? ` (session ${session})` : ''}`);
  plan.driver.saidLiftoff!({ name: plan.name, seen, session, output });
  if (plan.driver.reporterQuestion)
    info(
      `Ask this reporter: ${plan.host.busCommand(['report', '--task', plan.task, '--question', shellQuote('What changed?')])}`,
    );
  return plan;
}
