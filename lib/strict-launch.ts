import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { managedHttpRefusal, ORCHESTRATOR, requireManagedHttp, STRICT_LAUNCH_POLICY_VERSION } from '../dist/index.js';
import { GateError, registryOf, roleEntry, roleOf } from '../dist/index.js';
import type {
  HostHarnessSelection,
  HostLaunchAttempt,
  HostLaunchPreparation,
  HostLaunchTarget,
  HostParticipantContextPurpose,
  HostParticipantContextTask,
  PreparedHostParticipantContextSelection,
  PromptobusHost,
  StrictLaunchPolicy,
} from '../dist/index.js';
import type { StrictPreparationSnapshot, StrictWriteContext } from './checkout-write-plan.js';
import {
  assertNonSymlinkCheckout,
  assertPreparationSnapshotCurrent,
  ensureStrictCheckoutGitExcludes,
  reconcileStrictWriteContext,
  reportBlockedOptional,
  validateHostPreparation,
} from './checkout-write-plan.js';
import type { LibDriver, LibLaunchPlan } from './driver-runtime.js';
import { driverByHarness, liftDriver, REGISTRY, roleHarnessRefusal } from './drivers.js';
import { supportsManagedRoot } from './managed-root.js';
import type { GuardInput } from './guard.js';
import { normalizeContextDeclaration } from './participant-context.js';

const PURPOSES: readonly HostParticipantContextPurpose[] = ['technical', 'user-facing', 'author-voice'];

export type StrictHarnessChooser = (choices: readonly string[], context: { role: string }) => Promise<string | null>;

export interface StrictHarnessResolution {
  policy: StrictLaunchPolicy;
  selection: Extract<HostHarnessSelection, { status: 'ready' }>;
  harnesses: readonly string[];
  eligible: readonly string[];
}

export interface StrictLaunchAdmission {
  reuseLive?: false;
  policy: StrictLaunchPolicy;
  selection: Extract<HostHarnessSelection, { status: 'ready' }>;
  harnesses: readonly string[];
  eligible: readonly string[];
  driver: LibDriver;
  target: Extract<HostLaunchTarget, { kind: 'participant' }>;
  attempt: HostLaunchAttempt;
  catalogRole?: string;
  allowedHarnesses?: readonly string[];
  preparation?: Extract<HostLaunchPreparation, { status: 'prepared' }>;
  preparationSnapshot?: StrictPreparationSnapshot;
  finalAdmitted?: boolean;
}

const launchStrictContexts = new WeakMap<LibLaunchPlan, StrictLaunchContext>();

export function attachStrictLaunchToPlan(
  launch: LibLaunchPlan,
  strictLaunch: StrictLaunchContext | null | undefined,
): void {
  if (strictLaunch) launchStrictContexts.set(launch, strictLaunch);
}

export function strictLaunchOfPlan(launch: LibLaunchPlan): StrictLaunchContext | null {
  return launchStrictContexts.get(launch) ?? null;
}

export interface StrictLiveReuseMarker {
  reuseLive: true;
}

export type StrictLaunchContext = StrictLaunchAdmission | StrictLiveReuseMarker;

export function strictPolicyOf(host: PromptobusHost): StrictLaunchPolicy | null {
  const policy = host.strictLaunchPolicy;
  if (policy === undefined) return null;
  if (!policy || typeof policy !== 'object' || policy.version !== STRICT_LAUNCH_POLICY_VERSION) {
    const version = (policy as { version?: unknown } | null | undefined)?.version;
    throw new GateError(
      `Unsupported strictLaunchPolicy version: ${String(version)} (expected ${STRICT_LAUNCH_POLICY_VERSION})`,
    );
  }
  return policy;
}

export async function resolveStrictSelection(
  policy: StrictLaunchPolicy,
  input: Pick<HostLaunchTarget, 'kind' | 'cwd'>,
): Promise<Extract<HostHarnessSelection, { status: 'ready' }>> {
  const selection = await policy.resolveHarnesses(input);
  if (!selection || typeof selection !== 'object') {
    throw new GateError('Invalid host harness selection response');
  }
  if (selection.status === 'refused') {
    throw new GateError(`Launch refused (${selection.code}): ${selection.detail}`);
  }
  if (selection.status !== 'ready' || !Array.isArray(selection.harnesses)) {
    throw new GateError('Invalid host harness selection response');
  }
  for (const harness of selection.harnesses) {
    if (typeof harness !== 'string' || !Object.hasOwn(REGISTRY.drivers, harness)) {
      throw new GateError(
        `Launch refused (unknown-harness): unknown harness "${String(harness)}" in ${selection.sourcePath}`,
      );
    }
  }
  return selection;
}

interface LaunchRole {
  role: string;
  catalogRole: string;
  allowedHarnesses?: readonly string[];
}

interface LaunchHarnesses {
  strict: StrictHarnessResolution | null;
  harnesses: readonly string[];
  eligible: readonly string[];
  sourcePath: string;
  missing?: boolean;
}

function candidates(ids: readonly string[], { catalogRole, allowedHarnesses }: LaunchRole) {
  const harnesses = [...new Set(ids)];
  const eligible = harnesses.filter((id) => {
    if (!Object.hasOwn(REGISTRY.drivers, id) || (allowedHarnesses && !allowedHarnesses.includes(id))) return false;
    const driver = driverByHarness(id);
    if (managedHttpRefusal(driver)) return false;
    return catalogRole === ORCHESTRATOR && allowedHarnesses ? true : roleHarnessRefusal(driver, catalogRole) === null;
  });
  return { harnesses, eligible };
}

export function launchHarnesses(role: 'lead' | 'teamlead' | 'reporter') {
  const ids = Object.keys(REGISTRY.drivers);
  const catalogRole = role === 'lead' ? ORCHESTRATOR : role;
  const allowedHarnesses =
    role === 'lead'
      ? Object.values(REGISTRY.drivers)
          .filter(supportsManagedRoot)
          .map((driver) => driver.id)
      : undefined;
  return candidates(ids, { role: catalogRole, catalogRole, allowedHarnesses }).eligible.sort();
}

export async function resolveStrictHarnesses(
  host: PromptobusHost,
  input: LaunchRole & { cwd: string },
): Promise<StrictHarnessResolution | null> {
  const policy = strictPolicyOf(host);
  if (!policy) return null;
  const selection = await resolveStrictSelection(policy, { kind: 'participant', cwd: input.cwd });
  return { policy, selection, ...candidates(selection.harnesses, input) };
}

function declaredHarnesses(host: PromptobusHost, input: LaunchRole): LaunchHarnesses {
  return {
    strict: null,
    ...candidates(host.declaredTools(), input),
    sourcePath: host.toolsManifestRel(),
    missing: host.toolsDeclarationMissing,
  };
}

export function recheckDeclaredHarness(host: PromptobusHost, address: string, driver: LibDriver) {
  const role = roleOf(address);
  const catalogRole = roleEntry(registryOf(host), role)?.catalogRole ?? role;
  const allowedHarnesses = role === ORCHESTRATOR && !supportsManagedRoot(driver) ? [] : [driver.id];
  const input = { role, catalogRole, allowedHarnesses };
  validateLaunchHarness(declaredHarnesses(host, input), driver.id, input);
}

export async function resolveLaunchHarnesses(
  host: PromptobusHost,
  input: LaunchRole & { cwd: string },
): Promise<LaunchHarnesses> {
  const strict = await resolveStrictHarnesses(host, input);
  return strict
    ? { strict, harnesses: strict.harnesses, eligible: strict.eligible, sourcePath: strict.selection.sourcePath }
    : declaredHarnesses(host, input);
}

export async function authorizeStrictOwnerLaunch(
  host: PromptobusHost,
  { cwd, harness, profileId }: { cwd: string; harness: string; profileId: string },
): Promise<{ policy: StrictLaunchPolicy; selection: Extract<HostHarnessSelection, { status: 'ready' }> } | null> {
  const policy = strictPolicyOf(host);
  if (!policy) return null;
  const selection = await resolveStrictSelection(policy, { kind: 'owner', cwd });
  if (!selection.harnesses.includes(harness)) {
    throw new GateError(
      `Launch refused (harness-disabled): harness "${harness}" is not enabled in ${selection.sourcePath} ` +
        `(${selection.source}: ${selection.harnesses.join(', ') || 'none'})`,
    );
  }
  const decision = await policy.authorizeLaunch({
    phase: 'final',
    target: { kind: 'owner', cwd, harness, profileId },
  });
  if (!decision || decision.status !== 'allowed') {
    const code = decision?.status === 'refused' ? decision.code : 'policy-conflict';
    const detail = decision?.status === 'refused' ? decision.detail : 'Invalid host launch decision';
    throw new GateError(`Launch refused (${code}): ${detail}`);
  }
  return { policy, selection };
}

export function strictRoutingHost(host: PromptobusHost, harnesses: readonly string[]): PromptobusHost {
  return Object.create(host, { declaredTools: { value: () => [...harnesses] } });
}

function noCandidates(resolved: LaunchHarnesses, role: string): never {
  if (resolved.missing)
    throw new GateError(`Cannot launch ${role}: add a "tools" array of enabled harnesses to ${resolved.sourcePath}`);
  if (!resolved.harnesses.length)
    throw new GateError(
      `Cannot launch ${role}: no harnesses are enabled in ${resolved.sourcePath} (tools: []). Launch is disabled.`,
    );
  throw new GateError(
    `Cannot launch ${role}: enabled harnesses (${resolved.harnesses.join(', ')}) do not support ${role}`,
  );
}

export function validateLaunchHarness(
  resolved: LaunchHarnesses,
  explicitHarness: string,
  { role, catalogRole, allowedHarnesses }: LaunchRole,
) {
  if (!explicitHarness || explicitHarness.trim() !== explicitHarness)
    throw new GateError('--harness requires a non-empty harness id');
  const driver = liftDriver(explicitHarness);
  if (allowedHarnesses && !allowedHarnesses.includes(driver.id))
    throw new GateError(`--harness ${driver.id}: not supported for ${role}`);
  if (!resolved.strict && !resolved.harnesses.length) noCandidates(resolved, role);
  if (!resolved.harnesses.includes(driver.id)) {
    const reason = resolved.strict ? 'harness is not enabled' : 'tool is not declared';
    throw new GateError(
      `--harness ${driver.id}: ${reason} in ${resolved.sourcePath} (declared: ${resolved.harnesses.join(', ')}). Add "${driver.id}" to "tools" to enable it.`,
    );
  }
  if (!resolved.eligible.includes(driver.id)) {
    const refusal = roleHarnessRefusal(driver, catalogRole);
    if (refusal) throw new GateError(resolved.strict ? refusal : `--harness ${driver.id}: ${refusal}`);
    throw new GateError(managedHttpRefusal(driver) ?? `--harness ${driver.id}: not eligible for ${role}`);
  }
}

interface Choice {
  role: string;
  explicitHarness?: string | null;
  routedHarness?: string | null;
  chooseHarness?: StrictHarnessChooser;
  dryRun?: boolean;
}

function selection(resolved: LaunchHarnesses, { role, explicitHarness, routedHarness }: Choice): string | null {
  if (routedHarness != null && !resolved.eligible.includes(routedHarness)) {
    throw new GateError(
      `Routing strategy selected "${routedHarness}", which is not eligible for ${role} (${resolved.eligible.join(', ') || 'none'})`,
    );
  }
  if (explicitHarness != null && !resolved.eligible.includes(explicitHarness))
    throw new GateError(`--harness ${explicitHarness}: not eligible for ${role}`);
  if (explicitHarness != null && routedHarness != null && routedHarness !== explicitHarness) {
    throw new GateError(
      `Routing strategy selected "${routedHarness}", which conflicts with --harness ${explicitHarness}`,
    );
  }
  if (!resolved.eligible.length) noCandidates(resolved, role);
  return routedHarness ?? explicitHarness ?? (resolved.eligible.length === 1 ? resolved.eligible[0]! : null);
}

function ambiguous(role: string, choices: readonly string[]): never {
  throw new GateError(
    `Multiple harnesses are eligible for ${role} (${choices.join(', ')}); pass --harness <id> or configure a routing --strategy`,
  );
}

export function previewHarness(
  host: PromptobusHost,
  role: string,
  explicitHarness?: string | null,
  routedHarness?: string | null,
) {
  const input = { role, catalogRole: role };
  const resolved = declaredHarnesses(host, input);
  if (explicitHarness != null) validateLaunchHarness(resolved, explicitHarness, input);
  return selection(resolved, { role, explicitHarness, routedHarness }) ?? ambiguous(role, resolved.eligible);
}

export async function chooseLaunchHarness(resolved: LaunchHarnesses, options: Choice): Promise<string> {
  const chosen = selection(resolved, options);
  if (chosen) return chosen;
  const { role, chooseHarness, dryRun } = options;
  if (dryRun || !chooseHarness) ambiguous(role, resolved.eligible);
  const picked = await chooseHarness([...resolved.eligible], { role });
  if (!picked || !resolved.eligible.includes(picked))
    throw new GateError(`Harness selection required for ${role}: expected one of ${resolved.eligible.join(', ')}`);
  return picked;
}

export function validateStrictExplicitHarness(strict: StrictHarnessResolution, id: string, input: LaunchRole) {
  validateLaunchHarness({ ...strict, strict, sourcePath: strict.selection.sourcePath }, id, input);
}

export function chooseStrictHarness(strict: StrictHarnessResolution, options: Choice) {
  return chooseLaunchHarness({ ...strict, strict, sourcePath: strict.selection.sourcePath }, options);
}

export function resolveStrictContextTask(
  host: PromptobusHost,
  {
    taskId,
    options = {},
    participant = null,
  }: {
    taskId: string;
    options?: { dryRun?: boolean; contextDeclaration?: unknown; contextPurpose?: string; replaceContext?: boolean };
    participant?: { metadata?: Record<string, unknown> | null } | null;
  },
): HostParticipantContextTask {
  const prior = participant?.metadata?.participantContext as PreparedHostParticipantContextSelection | undefined;
  const replacing = Boolean(options.replaceContext);
  if (replacing && options.contextPurpose === undefined) {
    throw new GateError('--replace-context requires explicit --context-purpose');
  }
  let context = replacing ? undefined : prior?.task.context;
  if (options.contextDeclaration !== undefined) {
    try {
      context = normalizeContextDeclaration(options.contextDeclaration);
    } catch (error) {
      throw new GateError((error as Error).message);
    }
  }
  const purpose = options.contextPurpose ?? (replacing ? undefined : prior?.task.purpose);
  const requested =
    replacing ||
    purpose !== undefined ||
    context !== undefined ||
    prior ||
    typeof host.selectParticipantContext === 'function' ||
    (options.dryRun && typeof host.planParticipantContext === 'function');
  if (!requested) {
    return { id: taskId, purpose: 'technical' };
  }
  if (!PURPOSES.includes(purpose as HostParticipantContextPurpose)) {
    throw new GateError('Selected native context requires explicit --context-purpose or a recorded purpose');
  }
  if (participant && !prior && !replacing) {
    throw new GateError(
      'A legacy participant needs a new preparation and session before selected context can be delivered',
    );
  }
  const task: HostParticipantContextTask = {
    id: taskId,
    purpose: purpose as HostParticipantContextPurpose,
    ...(context === undefined ? {} : { context }),
  };
  if (prior && !replacing && !isDeepStrictEqual(prior.task, task)) {
    throw new GateError('Native participant context changed; prepare a new participant and session');
  }
  return task;
}

export async function authorizeStrictPreflight(
  resolved: StrictHarnessResolution,
  {
    cwd,
    driver,
    role,
    catalogRole,
    allowedHarnesses,
    task,
    mode,
    participant,
  }: {
    cwd: string;
    driver: LibDriver;
    role: string;
    catalogRole?: string;
    allowedHarnesses?: readonly string[];
    task: HostParticipantContextTask;
    mode: 'new' | 'resume' | 'replace';
    participant?: string;
  },
): Promise<StrictLaunchAdmission> {
  if ((mode === 'resume' || mode === 'replace') && !participant) {
    throw new GateError(`Strict launch ${mode} requires participant address`);
  }
  const target: Extract<HostLaunchTarget, { kind: 'participant' }> = {
    kind: 'participant',
    cwd,
    harness: driver.id,
    role,
    task,
    mode,
    ...(participant ? { participant } : {}),
  };
  const attempt: HostLaunchAttempt = {
    attemptId: randomUUID(),
    selectionRevision: resolved.selection.revision,
    requestedCwd: cwd,
  };
  const decision = await resolved.policy.authorizeLaunch({ phase: 'preflight', target, attempt });
  if (!decision || decision.status !== 'allowed') {
    const code = decision?.status === 'refused' ? decision.code : 'policy-conflict';
    const detail = decision?.status === 'refused' ? decision.detail : 'Invalid host launch decision';
    throw new GateError(`Launch refused (${code}): ${detail}`);
  }
  if ((mode === 'resume' || mode === 'replace') && !resolved.harnesses.includes(driver.id)) {
    throw new GateError(
      `Launch refused (harness-disabled): recorded harness "${driver.id}" is not enabled in ${resolved.selection.sourcePath}`,
    );
  }
  return {
    policy: resolved.policy,
    selection: resolved.selection,
    harnesses: resolved.harnesses,
    eligible: resolved.eligible,
    driver,
    target,
    attempt,
    ...(catalogRole ? { catalogRole } : {}),
    ...(allowedHarnesses ? { allowedHarnesses: [...allowedHarnesses] } : {}),
  };
}

export function assertStrictFinalPreconditions(
  strictLaunch: StrictLaunchContext | null | undefined,
  { driver, checkout }: { driver: LibDriver; checkout?: string },
): Extract<HostLaunchPreparation, { status: 'prepared' }> | null {
  if (!strictLaunch || strictLaunch.reuseLive) return null;
  if (!strictLaunch.preparation || !strictLaunch.preparationSnapshot) {
    throw new GateError('Launch refused (policy-conflict): missing checkout preparation for final admission');
  }
  const { preparation, preparationSnapshot } = strictLaunch;
  if (
    preparation.attemptId !== strictLaunch.attempt.attemptId ||
    preparation.selectionRevision !== strictLaunch.attempt.selectionRevision
  ) {
    throw new GateError('Launch refused (selection-changed): preparation receipt does not match launch attempt');
  }
  if (checkout !== undefined && assertNonSymlinkCheckout(checkout) !== preparation.checkout) {
    throw new GateError(`Launch refused (checkout-mismatch): expected ${preparation.checkout}, got ${checkout}`);
  }
  assertPreparationSnapshotCurrent(preparationSnapshot);
  if (strictLaunch.driver.id !== strictLaunch.target.harness || driver.id !== strictLaunch.target.harness) {
    throw new GateError(
      `Launch refused (policy-conflict): launch driver "${driver.id}" does not match admitted harness "${strictLaunch.target.harness}"`,
    );
  }
  if (!Object.hasOwn(REGISTRY.drivers, driver.id)) {
    throw new GateError(`Launch refused (role-unsupported): harness "${driver.id}" is not registered`);
  }
  const registered = REGISTRY.drivers[driver.id]!;
  requireManagedHttp(driver);
  requireManagedHttp(registered);
  if (strictLaunch.allowedHarnesses?.length) {
    if (!strictLaunch.allowedHarnesses.includes(driver.id)) {
      throw new GateError(
        `Launch refused (role-unsupported): harness "${driver.id}" is not supported for ${strictLaunch.target.role}`,
      );
    }
    for (const candidate of [driver, registered]) {
      if (
        !candidate.capabilities?.spawn ||
        typeof candidate.prepare !== 'function' ||
        typeof candidate.spawn !== 'function'
      ) {
        throw new GateError(
          `Launch refused (role-unsupported): harness "${driver.id}" cannot spawn ${strictLaunch.target.role}`,
        );
      }
    }
  } else {
    const role = strictLaunch.catalogRole ?? strictLaunch.target.role;
    const refusal = roleHarnessRefusal(driver, role) ?? roleHarnessRefusal(registered, role);
    if (refusal) throw new GateError(`Launch refused (role-unsupported): ${refusal}`);
  }
  return preparation;
}

export async function authorizeFinalStrictLaunch(
  strictLaunch: StrictLaunchContext | null | undefined,
  context: { driver: LibDriver; checkout?: string },
): Promise<Extract<HostLaunchPreparation, { status: 'prepared' }> | null> {
  const preparation = assertStrictFinalPreconditions(strictLaunch, context);
  if (!preparation || !strictLaunch || strictLaunch.reuseLive) return null;
  const target: Extract<HostLaunchTarget, { kind: 'participant' }> = {
    ...strictLaunch.target,
    cwd: preparation.checkout,
  };
  const decision = await strictLaunch.policy.authorizeLaunch({
    phase: 'final',
    target,
    attempt: strictLaunch.attempt,
    preparation,
  });
  if (!decision || typeof decision !== 'object' || (decision.status !== 'allowed' && decision.status !== 'refused')) {
    throw new GateError('Launch refused (policy-conflict): Invalid host launch decision');
  }
  if (decision.status === 'refused') {
    throw new GateError(`Launch refused (${decision.code}): ${decision.detail}`);
  }
  assertStrictFinalPreconditions(strictLaunch, context);
  strictLaunch.finalAdmitted = true;
  return preparation;
}

export async function ensureStrictFinalLaunchReady(
  strictLaunch: StrictLaunchContext | null | undefined,
  context: { driver: LibDriver; checkout?: string },
): Promise<Extract<HostLaunchPreparation, { status: 'prepared' }> | null> {
  if (!strictLaunch || strictLaunch.reuseLive) return null;
  if (!strictLaunch.finalAdmitted) return authorizeFinalStrictLaunch(strictLaunch, context);
  return assertStrictFinalPreconditions(strictLaunch, context);
}

export async function prepareStrictLaunch(
  strictLaunch: StrictLaunchContext | null | undefined,
  actualCheckout: string,
): Promise<Extract<HostLaunchPreparation, { status: 'prepared' }> | null> {
  if (!strictLaunch || strictLaunch.reuseLive) return null;
  const checkout = assertNonSymlinkCheckout(actualCheckout);
  const target: Extract<HostLaunchTarget, { kind: 'participant' }> = {
    ...strictLaunch.target,
    cwd: checkout,
  };
  const preparation = await strictLaunch.policy.prepareLaunch({
    target,
    attempt: strictLaunch.attempt,
  });
  if (!preparation || preparation.status !== 'prepared') {
    const code = preparation?.status === 'refused' ? preparation.code : 'policy-conflict';
    const detail = preparation?.status === 'refused' ? preparation.detail : 'Invalid host launch preparation';
    throw new GateError(`Launch preparation refused (${code}): ${detail}`);
  }
  if (
    preparation.attemptId !== strictLaunch.attempt.attemptId ||
    preparation.selectionRevision !== strictLaunch.attempt.selectionRevision
  ) {
    throw new GateError('Launch refused (selection-changed): preparation receipt does not match launch attempt');
  }
  const snapshot = validateHostPreparation(preparation, checkout);
  reportBlockedOptional(preparation);
  strictLaunch.preparation = preparation;
  strictLaunch.preparationSnapshot = snapshot;
  return preparation;
}

export async function prepareStrictCheckoutWrite(
  strictLaunch: StrictLaunchContext | null | undefined,
  launch: Pick<LibLaunchPlan, 'files'>,
  { priorLayer = null }: { priorLayer?: Record<string, unknown> | null } = {},
): Promise<StrictWriteContext | null> {
  if (!strictLaunch || strictLaunch.reuseLive || !strictLaunch.preparationSnapshot) return null;
  const checkout = strictLaunch.preparationSnapshot.preparation.checkout;
  const assignment = strictLaunch.driver.checkoutAssignment?.(checkout, launch.files);
  const context: StrictWriteContext = {
    snapshot: strictLaunch.preparationSnapshot,
    priorLayer,
    extraCheckoutPaths: assignment ? [assignment.path] : [],
  };
  reconcileStrictWriteContext(launch.files, context);
  await ensureStrictCheckoutGitExcludes(checkout, launch.files);
  return context;
}

export async function ensureStrictCursorAssignmentExclude(
  strictLaunch: StrictLaunchContext | null | undefined,
  launch: Pick<LibLaunchPlan, 'files' | 'service'>,
): Promise<void> {
  if (!strictLaunch || strictLaunch.reuseLive || !strictLaunch.preparationSnapshot || !launch.service) return;
  const checkout = strictLaunch.preparationSnapshot.preparation.checkout;
  const assignment = strictLaunch.driver.checkoutAssignment?.(checkout, launch.files);
  if (assignment) await ensureStrictCheckoutGitExcludes(checkout, [], [assignment.exclude]);
}

export function interactiveHarnessChooser(
  input: GuardInput | NodeJS.ReadableStream | undefined,
  dryRun?: boolean,
): StrictHarnessChooser | undefined {
  if (dryRun || !(input as { isTTY?: boolean } | undefined)?.isTTY) return undefined;
  if (input === process.stdin && !process.stdout.isTTY && !process.stderr.isTTY) return undefined;
  return async (choices, { role }) => {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({
      input: (input ?? process.stdin) as NodeJS.ReadableStream,
      output: process.stderr,
    });
    try {
      const answer = await rl.question(
        `Multiple harnesses are eligible for ${role} (${choices.join(', ')}). Enter harness: `,
      );
      const trimmed = String(answer ?? '').trim();
      return trimmed || null;
    } finally {
      rl.close();
    }
  };
}
