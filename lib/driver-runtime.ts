import { createRegistry, driverFor, openParticipant } from '../dist/index.js';
import type {
  Driver,
  Registry,
  LaunchPlan,
  SpawnContext,
  WakeProbe,
  ParticipantV1,
  PromptobusHost,
  HostToolBin,
  StepKind,
  HostMcpTool,
  StalledParticipant,
  DriverDenyTool,
} from '../dist/index.js';
import type { RoutingAdapter } from './model-routing/adapter-common.js';

export interface ManagedServiceLaunch {
  launchId: string;
  clientId: string;
  credentialFile: string;
  beforeStart(record: string): Promise<void>;
  realize(nativeId: string): Promise<void>;
  mcpReady(nativeId: string): boolean;
  revoke(): Promise<void>;
}
export interface LibLaunchPlan extends LaunchPlan {
  liveSeat?: { starting(): void; stopped(retireNow?: true): void; staged(record: string, launchId: string): void };
  service?: ManagedServiceLaunch;
  serviceScopes?: { server: string; task: string; address: string; record: string }[];
  serviceFiles?: { roots: string[]; canonicalFiles?: string[] };
  env?: NodeJS.ProcessEnv;
  mcpConfigPath?: string;
  prelaunchBinding?: { sessionId?: string; sessionRecord?: string };
  sessionRecord?: string | null;
  launchId?: string;
  rootSessionRecord?: string | null;
  skillsNote?: string | null;
  envNote?: string;
  configDir?: string;
  prepareMcpRoot?: () => void;
  sharedCheckout?: boolean;
}
export interface LibPrepareContext extends Pick<
  SpawnContext,
  | 'ref'
  | 'address'
  | 'task'
  | 'mcp'
  | 'prompt'
  | 'cwd'
  | 'role'
  | 'model'
  | 'effort'
  | 'permissionMode'
  | 'addDirs'
  | 'readFiles'
  | 'readSkillDirs'
  | 'skillsRoot'
  | 'selectedContext'
  | 'pluginDir'
  | 'mcpConfigPath'
  | 'settingsPath'
  | 'guardCommand'
  | 'extraSettings'
  | 'env'
> {
  denyTools?: readonly DriverDenyTool[] | null;
  model: string;
  mcpConfigPath: string;
  settingsPath: string;
  home?: string | null;
  root?: string | null;
  rootTask?: string | null;
  rootAddress?: string | null;
  executionKind?: StepKind | null;
  sessionId?: string;
  projectGuardCommand?: string | null;
  sharedCheckout?: boolean;
}
export type LibToolBin = Omit<HostToolBin, 'version'> & { version?: string | null };
export interface LibSpawnContext extends Pick<SpawnContext, 'ref' | 'home' | 'task' | 'address' | 'cwd'> {
  role: string;
  env: NodeJS.ProcessEnv;
  tool: LibToolBin & { bin: string };
  host: PromptobusHost;
  persist(id: string | null, state: 'alive' | 'dead' | 'unknown', full: string | null): unknown;
  awaitOptions?: { tries?: number; delayMs?: number };
  launchFailNote?: string;
  deadNote?: string;
  unboundNote?: string;
  noun?: string | null;
  requireFullSession?: boolean;
  requireLaunchMatch?: boolean;
}
export interface LibSpawnResult<TSeen extends object = object> {
  output: string;
  session: string | null;
  seen: TSeen;
}
export interface LibStall extends Pick<StalledParticipant, 'kind' | 'address' | 'repoAbs' | 'reset'> {
  task?: string | null;
  reviewCommand?: string;
  doneCommand?: string;
  statusCommand?: string;
}
export interface LibMcpServer {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  type?: string;
  url?: string;
  headers?: Record<string, string>;
  http_headers?: Record<string, string>;
  bearer_token_env_var?: string;
  env_http_headers?: Record<string, string>;
  oauth?: false;
  disabled_tools?: string[];
  [key: string]: unknown;
}
export interface LibMcpConfig {
  mcpServers: Record<string, LibMcpServer>;
}
export interface LibDriverOperations {
  validateReporterModel?(model: unknown): void;
  validateReporterTool?(bin: string, env: NodeJS.ProcessEnv, cwd: string): void;
  reporterTool?(name: string): string;
  reporterQuestion?: import('./report-channel.js').ReporterQuestion;
  checkoutAssignment?(
    checkout: string,
    files: LibLaunchPlan['files'],
  ): {
    path: string;
    exclude: import('./git-exclude.js').GitExcludeRule;
  } | null;
  confirmsManagedResume?(
    record: Record<string, unknown>,
    owner: ParticipantV1,
    input: import('./drivers.js').ManagedNativeStart,
  ): boolean;
  bindManagedStart?(
    context: {
      home: string;
      task: string;
      address: string;
      ref: string;
      file: string;
      launchId: string;
      nativeId: string;
      idField: string;
      deferTaskBinding: boolean;
      published: boolean;
      participant: ParticipantV1 | null;
      version: { file: string; version: string };
      record: Record<string, unknown>;
    } & Pick<import('./drivers.js').ManagedNativeStart, 'transcript' | 'nativeProof' | 'nativeProcessEvidence'>,
  ): { published: boolean };
}
export interface LibDriver
  extends
    LibDriverOperations,
    Omit<
      Driver,
      | 'availability'
      | 'prepare'
      | 'spawn'
      | 'checkWake'
      | 'saidLiftoff'
      | 'sessionEnv'
      | 'stallRoute'
      | 'registerWake'
      | 'bindHandshake'
      | 'optionRefusal'
      | 'sweepParticipant'
      | 'normalizeTool'
      | 'managedRoot'
      | 'resumeState'
      | 'refuseForeignProjectLayer'
      | 'shadowedUserServers'
      | 'reviewMcpLaunchRefusal'
      | 'reviewMcpReuseRefusal'
      | 'finalizeTeamleadLaunch'
      | 'stopOrphanedSession'
      | 'stageManagedLaunchProvenance'
      | 'verifyManagedAdmissionUnderLock'
      | 'proveManagedHookStart'
    > {
  readonly availability?: RoutingAdapter;
  readonly installHooks?: {
    rel: string;
    skillsRel: string;
    style: 'flat' | 'nested';
    busEvent: string;
    guardEvents: import('./install.js').HookIntent['event'][];
    validate?(hooks: Record<string, unknown[]>): string[];
    wrap(doc: Record<string, unknown>, hooks: Record<string, unknown[]>): Record<string, unknown>;
  };
  readonly managedRoot?: import('./managed-root.js').ManagedRootOperations;
  inspectPreview?: Driver['inspect'];
  replaceMcpServers?(plan: LibLaunchPlan, servers: Record<string, LibMcpServer>): void;
  resumeState?(
    ref: string,
    context: Parameters<NonNullable<Driver['resumeState']>>[1] & { deferProcessCheck?: boolean },
  ): { threadId?: string | null; sandbox?: string };
  normalizeTool?(tool: LibToolBin, context?: { env?: NodeJS.ProcessEnv }): LibToolBin;
  refuseForeignProjectLayer?(
    lookupDir: string,
    writtenDir: string,
    tool?: LibToolBin | null,
    guardCommand?: string | null,
    projectGuardCommand?: string | null,
    files?: Readonly<LaunchPlan['files']>,
  ): void;
  prepare?: (context: LibPrepareContext) => LibLaunchPlan;
  spawn?: (plan: LibLaunchPlan, runtime: LibSpawnContext) => Promise<LibSpawnResult>;
  saidLiftoff?: (result: LibSpawnResult & { name: string }) => void;
  checkWake?: (env?: NodeJS.ProcessEnv) => WakeProbe | Promise<WakeProbe>;
  sessionEnv: (base?: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  stallRoute?(stall: LibStall, id: string | null, ref: string | null): string;
  registerWake?(
    home: string,
    task: string,
    address: string,
    env?: NodeJS.ProcessEnv,
    session?: string | null,
    origin?: 'join',
  ): unknown;
  bindHandshake?(
    home: string,
    task: string,
    address: string,
    env?: NodeJS.ProcessEnv,
    session?: string | null,
    origin?: 'join',
  ): unknown;
  optionRefusal: (
    options: { effort?: string | null; statusCommand?: string | null },
    tool: LibToolBin,
  ) => string | null;
  shadowedUserServers: (names: string[]) => string[];
  sweepParticipant?(
    participant: ParticipantV1,
    taskId: string,
    env?: NodeJS.ProcessEnv,
    context?: { home: string; task: string; taskLocked?: true },
  ): unknown;
  mcpDenyTools?(tools: readonly HostMcpTool[]): DriverDenyTool[];
  reviewMcpLaunchRefusal?(tool: LibToolBin, plan: LibLaunchPlan | undefined, env: NodeJS.ProcessEnv): string | null;
  reviewMcpReuseRefusal?(plan: LibLaunchPlan): string | null;
  finalizeTeamleadLaunch?(context: {
    home: string;
    rootTask: string;
    address: string;
    launch: LibLaunchPlan;
    env: NodeJS.ProcessEnv;
    session: string | null;
  }): void;
  stopOrphanedSession?(sessionId: string, context: { cwd: string; env: NodeJS.ProcessEnv; tool: LibToolBin }): void;
  stageManagedLaunchProvenance?(context: { ownerEnv: NodeJS.ProcessEnv; actorEnv: NodeJS.ProcessEnv }): {
    state: 'candidate' | 'unknown';
    nativeStore: string | null;
    source: string;
    reason?: string;
  };
  verifyManagedAdmissionUnderLock?(context: {
    record: Record<string, unknown>;
    nativeId: string;
    nativeStore: string | null;
    process: { pid: number; birth: string } | null;
    env: NodeJS.ProcessEnv;
    deadline: number;
    stage: 'lock-acquired' | 'post-assert';
    fresh: boolean;
  }): Promise<void> | void;
  verifyManagedExecution?(context: {
    record: string;
    launchId: string;
    ref: string;
    event: Readonly<Record<string, unknown>>;
    hookParent: () => Promise<{ pid: number; birth: string } | null>;
  }): Promise<{ transcript: string; source: 'startup' | 'resume' }>;
  proveManagedHookStart?(context: {
    harness: string;
    home: string;
    task: string;
    address: string;
    ref: string;
    record: string;
    launchId: string;
    deferTaskBinding: boolean;
    nativeId: string;
    event: Readonly<Record<string, unknown>>;
    cwd: string;
    verifyClaudeRegistry?: boolean;
    hookParent: (purpose?: 'cursor-hook') => Promise<{ pid: number; birth: string } | null>;
    processExecutable: (identity: { pid: number; birth: string }) => Promise<string | null>;
    recordVersion: (file: string) => { file: string; version: string };
    sameRecordVersion: (expected: { file: string; version: string }) => boolean;
    readPrivate: (file: string) => unknown;
    logWarden: (home: string, task: string, line: string) => void;
    withTaskLock: <T>(home: string, task: string, fn: () => T) => T;
    writeJsonAtomic: (file: string, data: unknown, options?: { mode?: number }) => void;
    taskExists: (home: string, task: string) => boolean;
    bind: typeof import('./drivers.js').bindManagedNativeStart;
  }): Promise<{ published: boolean; ready: boolean }>;
}
// A spread copy that replaces the public two-argument hook cannot inherit private lock authority.
type SweepContext = { home: string; task: string; taskLocked?: true };
export const scopedSweeps = new WeakMap<LibDriver, (participant: ParticipantV1, context: SweepContext) => unknown>();

export function sweepRecordedParticipant(driver: LibDriver | null, participant: ParticipantV1, context: SweepContext) {
  if (!driver) return;
  const scoped = scopedSweeps.get(driver);
  return scoped ? scoped(participant, context) : driver.sweepParticipant?.(participant, context.task);
}

export interface LibRegistry extends Omit<Registry, 'drivers'> {
  readonly drivers: Readonly<Record<string, LibDriver>>;
}

// Only the common operations cross into the core.
export type CoreDriverPort = Pick<
  Driver,
  | 'id'
  | 'capabilities'
  | 'options'
  | 'phrases'
  | 'inspect'
  | 'stop'
  | 'stopBound'
  | 'stopSelf'
  | 'reviewStop'
  | 'activate'
  | 'awaitsUser'
>;
export interface CoreRegistryPort extends Omit<Registry, 'drivers'> {
  readonly drivers: Readonly<Record<string, CoreDriverPort>>;
}

export function coreDriver(driver: LibDriver): CoreDriverPort {
  const checked: CoreDriverPort = driver;
  return checked;
}
export function coreRegistry(registry: LibRegistry): CoreRegistryPort {
  const checked: CoreRegistryPort = registry;
  return checked;
}
export function createLibRegistry({
  drivers,
  fallback,
}: {
  drivers: Record<string, LibDriver>;
  fallback?: string | null;
}): LibRegistry {
  const checked: Record<string, CoreDriverPort> = drivers;
  const registry: CoreRegistryPort = createRegistry({ drivers: checked, fallback });
  // Core copies the map and retains each input driver reference (src/driver.ts, createRegistry).
  return registry as LibRegistry;
}
export function libDriverFor(registry: LibRegistry, harness: string | null | undefined): LibDriver {
  const driver: CoreDriverPort = driverFor(coreRegistry(registry), harness);
  // Core returns an unchanged member of this private registry (src/driver.ts, driverFor).
  return driver as LibDriver;
}
export function libOpenParticipant(
  home: string,
  task: string,
  participant: ParticipantV1,
  registry: LibRegistry,
  options?: Parameters<typeof openParticipant>[4],
): Omit<ReturnType<typeof openParticipant>, 'driver'> & { driver: LibDriver } {
  const opened: Omit<ReturnType<typeof openParticipant>, 'driver'> & { driver: CoreDriverPort } = openParticipant(
    home,
    task,
    participant,
    coreRegistry(registry),
    options,
  );
  // openParticipant returns the registry driver without replacing it (src/driver.ts).
  return opened as Omit<ReturnType<typeof openParticipant>, 'driver'> & { driver: LibDriver };
}

export function replaceLaunchMcpConfig(plan: LibLaunchPlan, config: unknown): void {
  plan.mcpConfig = config;
  if (!plan.mcpConfigPath) return;
  const file = plan.files.find((entry) => entry.path === plan.mcpConfigPath);
  if (!file) throw new Error('The launch plan has no file for its MCP configuration');
  file.text = `${JSON.stringify(config, null, 2)}\n`;
}
