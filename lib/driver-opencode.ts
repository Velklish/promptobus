import { askOpenCodeReporter } from './report-opencode.js';
import { replaceLaunchMcpConfig, scopedSweeps } from './driver-runtime.js';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { finishOpenCodeObservation, startOpenCodeObservation } from './opencode-observation.js';
import path from 'node:path';
import { PROMPTOBUS_SERVER } from './contract.js';
import { selectedNativeFiles } from './native-participant-context.js';
import {
  addressOf,
  canonicalPath,
  participantOf,
  participantSessionPath,
  readTask,
  taskExists,
  withTaskLock,
  withTaskLockAsync,
  workersDir,
  writeJsonAtomic,
} from './store.js';
import { PARENT_SESSION_ENV } from './session-env.js';
import { harnessBin } from './harness-home.js';
import { resolveCommand, run, wouldResolve } from './exec.js';
import { info, warn } from './util.js';
import { createHarnessRegistry } from './harness-registry.js';
import { orderBody as commonOrderBody } from './notification.js';
import { opencodeAvailability } from './model-routing/adapter-opencode.js';
import { GateError, REVIEWER } from '../dist/index.js';
import { writeTask } from '../dist/bus/store.js';
import {
  processIdentity,
  processRecord,
  processState,
  readPrivate,
  recordOf,
  recordVersion,
  sameRecordVersion,
} from './service-state.js';
import {
  type RootDelivery,
  openCodeRoot,
  rootFile,
  prepareOpenCodeRoot,
  confirmRootSession,
  databaseIdentity,
  deleteOpenCodeRoot,
} from './managed-root-opencode.js';
import { processHasOpenFile, processExecutable } from './root-process.js';
import type { ProcessIdentity, RecordVersion } from './service-state.js';
import { foreignSession, wakeAddressOf, writeDriverWake } from './store.js';
import {
  bindBeforeLaunch,
  joinWakeSession,
  readRecordAt,
  revokeFailedPointerLaunch,
  sayForeignWrite as commonSayForeignWrite,
  sessionEnvFor,
  requireDriverReservation,
} from './driver-common.js';
import {
  createSession,
  deleteSession,
  holderOffersModelVariant,
  holderPassword,
  holderRequestSync,
  holderUrl,
  idleOutcome,
  listMcpServers,
  listPermissions,
  parsePermissionList,
  pidAlive,
  portOfLog,
  readMessages,
  readSessionDetails,
  reapHolder,
  replyPermission,
  selectSessionModel,
  sendPrompt,
  sessionHasModel,
  startHolder,
  waitReady,
} from './opencode-session.js';
import type { HolderActionFence, OpenCodeModelSelection } from './opencode-session.js';

import type {
  ActivationTarget,
  HostMcpTool,
  HostToolBin,
  Notification,
  Participant,
  PromptobusHost,
  SessionView,
  StopResult,
} from '../dist/index.js';
import type {
  LibDriver,
  LibLaunchPlan,
  LibMcpServer,
  LibPrepareContext,
  LibSpawnContext,
  LibSpawnResult,
  LibStall,
} from './driver-runtime.js';
import type { HarnessSessionRecord } from './harness-registry.js';

type PermissionAsk = NonNullable<ReturnType<typeof parsePermissionList>>[number];
type HolderFetch = NonNullable<Parameters<typeof listPermissions>[3]>;
type OpenCodeLaunchResult = LibSpawnResult<{
  state: 'alive';
  session: { id: string; sessionId: string };
  ghost: null;
}>;
interface OpenCodeRecord {
  rootDatabase?: string;
  rootCreated?: number;
  rootPrompt?: string;
  rootDelivery?: RootDelivery;
  nativeAdmissionTransition?: OpenCodePlan['rootResume'];
  url: string | null;
  password: string | null;
  sessionId: string | null;
  holderPid?: number;
  holderProcess?: ProcessIdentity | null;
  launcherProcess?: ProcessIdentity | null;
  nativeAdmissionUnknown?: { harness: 'opencode'; nativeId: string; reason: string };
  nativeCommand?: {
    executable: RecordVersion;
    argv: string[];
    nativeEnvironment: { XDG_DATA_HOME: string; OPENCODE_DB: string; OPENCODE_SIMULATE?: string };
  };
  nativeCreationPending?: { endpoint: string };
  nativeMcpPending?: true;
  nativeAdmission?: { harness: 'opencode'; nativeStore: string; nativeId: string; process: ProcessIdentity };
  nativeAdmissionEvidence?: {
    kind: 'opencode-session-api';
    method: 'session/create' | 'session/get';
    nativeStore: string;
    nativeId: string;
    process: ProcessIdentity;
    endpoint: string;
    executable: RecordVersion;
  };

  log?: string | null;
  cwd?: string;
  roots?: string[];
  started: string;
  modelSelection?: OpenCodeModelSelection;
  refusedReviewLaunchId?: string;
  refusedReviewGrant?: { file: string; serviceHome?: string };
  home?: string | null;
  task?: string | null;
  address?: string | null;
  ref?: string;
  launchId?: string;
}
interface OpenCodeEntry extends HarnessSessionRecord {
  recordPath?: string | null;
  sessionId?: string;
  home?: string;
  task?: string;
  address?: string;
  launchId?: string;
}
interface OpenCodePlan extends LibLaunchPlan {
  rootResume?: { previousLaunchId: string; previousRecord: { version: string; nativeId: string; nativeStore: string } };
  prompt?: string;
  env?: NodeJS.ProcessEnv;
  roots?: string[];
  addDirs?: string[];
  holder?: { password?: string; title?: string };
  permissionPollMs?: number;
  managedMcpNames?: string[];
  modelSelection?: OpenCodeModelSelection;
}
interface OpenCodeSession {
  id?: unknown;
  time?: { idle?: unknown };
}
type McpTimeout = { startup?: number; catalog?: number; execution?: number };
type McpEntry =
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, string>;
      oauth?: false | Record<string, unknown>;
      timeout?: McpTimeout;
    }
  | { type: 'local'; command: string[]; environment?: NodeJS.ProcessEnv; timeout?: McpTimeout };

/** OpenCode release whose nested `mcp.servers` map this driver emits and confirms. */
export const OPENCODE_PROVEN_VERSION = '2.0.20';

export type OpenCodeMcpCompatibility =
  | { kind: 'v2'; version: typeof OPENCODE_PROVEN_VERSION }
  | { kind: 'v1'; diagnosis: string }
  | { kind: 'unsupported'; diagnosis: string }
  | { kind: 'undefined'; diagnosis: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveMillis(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function timeoutDiagnosis(timeout: unknown, where: string) {
  if (timeout === undefined) return null;
  if (!isRecord(timeout)) return `${where} timeout is not the proven millisecond object`;
  for (const [key, value] of Object.entries(timeout)) {
    if (key !== 'startup' && key !== 'catalog' && key !== 'execution')
      return `${where} timeout.${key} is not a proven ${OPENCODE_PROVEN_VERSION} field`;
    if (!positiveMillis(value)) return `${where} timeout.${key} must be a positive integer millisecond count`;
  }
  return null;
}

const LOCAL_FIELDS = new Set([
  'type',
  'command',
  'cwd',
  'environment',
  'disabled',
  'codemode',
  'timeout',
  'protocol',
  'pool',
]);
const REMOTE_FIELDS = new Set([
  'type',
  'url',
  'headers',
  'oauth',
  'disabled',
  'codemode',
  'timeout',
  'protocol',
  'pool',
]);
const OAUTH_FIELDS = new Set([
  'client_id',
  'client_secret',
  'scope',
  'callback_port',
  'redirect_uri',
  'auth_server_metadata_url',
]);

function serverDiagnosis(name: string, value: unknown) {
  if (!isRecord(value)) return `OpenCode MCP ${name} is not a server object`;
  const fields = value.type === 'local' ? LOCAL_FIELDS : value.type === 'remote' ? REMOTE_FIELDS : null;
  if (!fields) return `OpenCode MCP ${name} type is not local or remote`;
  for (const key of Object.keys(value)) {
    if (!fields.has(key))
      return `OpenCode MCP ${name} field ${key} is not in the proven ${OPENCODE_PROVEN_VERSION} server`;
  }
  const timeout = timeoutDiagnosis(value.timeout, `OpenCode MCP ${name}`);
  if (timeout) return timeout;
  const shape = fieldValueDiagnosis(name, value);
  if (shape) return shape;
  if (value.type === 'local') {
    if (!Array.isArray(value.command) || value.command.some((part) => typeof part !== 'string'))
      return `OpenCode MCP ${name} local command is not a string array`;
    return null;
  }
  if (typeof value.url !== 'string' || !value.url) return `OpenCode MCP ${name} remote url is missing`;
  if (value.headers !== undefined) {
    if (!isRecord(value.headers) || Object.values(value.headers).some((item) => typeof item !== 'string'))
      return `OpenCode MCP ${name} headers are not a string map`;
  }
  return oauthDiagnosis(name, value.oauth);
}

function oauthDiagnosis(name: string, oauth: unknown) {
  if (oauth === undefined || oauth === false) return null;
  if (!isRecord(oauth)) return `OpenCode MCP ${name} oauth is neither false nor an oauth object`;
  for (const [key, field] of Object.entries(oauth)) {
    if (!OAUTH_FIELDS.has(key))
      return `OpenCode MCP ${name} oauth.${key} is not in the proven ${OPENCODE_PROVEN_VERSION} oauth object`;
    if (key === 'callback_port') {
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 1 || field > 65535)
        return `OpenCode MCP ${name} oauth.callback_port must be an integer port`;
    } else if (typeof field !== 'string') return `OpenCode MCP ${name} oauth.${key} must be a string`;
  }
  return null;
}

const PROTOCOLS = new Set(['legacy', 'auto', '2026-07-28']);

function booleanDiagnosis(name: string, key: string, value: unknown) {
  if (value === undefined) return null;
  return typeof value === 'boolean' ? null : `OpenCode MCP ${name} ${key} must be a boolean`;
}

function stringMapDiagnosis(name: string, key: string, value: unknown) {
  if (value === undefined) return null;
  if (!isRecord(value) || Object.values(value).some((item) => typeof item !== 'string'))
    return `OpenCode MCP ${name} ${key} is not a string map`;
  return null;
}

// Proven field values, not only names. A string "false" is not the boolean the schema requires.
function fieldValueDiagnosis(name: string, value: Record<string, unknown>) {
  for (const key of ['disabled', 'codemode', 'pool'] as const) {
    const problem = booleanDiagnosis(name, key, value[key]);
    if (problem) return problem;
  }
  if (value.protocol !== undefined && (typeof value.protocol !== 'string' || !PROTOCOLS.has(value.protocol)))
    return `OpenCode MCP ${name} protocol is not a proven ${OPENCODE_PROVEN_VERSION} value`;
  if (value.cwd !== undefined && typeof value.cwd !== 'string') return `OpenCode MCP ${name} cwd must be a string`;
  return stringMapDiagnosis(name, 'environment', value.environment);
}

const FLAT_OAUTH = new Set(['clientId', 'clientSecret', 'scope', 'callbackPort', 'redirectUri']);

const FLAT_LOCAL = new Set(['type', 'command', 'cwd', 'environment', 'enabled', 'timeout']);
const FLAT_REMOTE = new Set(['type', 'url', 'enabled', 'headers', 'oauth', 'timeout']);

function flatCommand(value: unknown) {
  return Array.isArray(value) && value.every((part) => typeof part === 'string');
}

function flatOauthDiagnosis(name: string, value: Record<string, unknown>) {
  const oauth = value.oauth;
  if (oauth === undefined || oauth === false) return null;
  if (!isRecord(oauth)) return `OpenCode MCP ${name} oauth is neither false nor an oauth object`;
  for (const [key, field] of Object.entries(oauth)) {
    if (!FLAT_OAUTH.has(key)) return `OpenCode MCP ${name} oauth.${key} is not a flat V1 oauth field`;
    if (key === 'callbackPort') {
      if (typeof field === 'number' && field < 0) continue;
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 1 || field > 65535)
        return `OpenCode MCP ${name} flat V1 oauth.callbackPort is not an integer port from 1 to 65535`;
    } else if (typeof field !== 'string') return `OpenCode MCP ${name} oauth.${key} must be a string`;
  }
  return null;
}

// The whole flat entry, against the pinned V1 branch, before a v1 result.
function flatServerDiagnosis(name: string, value: Record<string, unknown>) {
  if (Object.keys(value).length === 1 && typeof value.enabled === 'boolean') return null;
  const allowed = value.type === 'local' ? FLAT_LOCAL : value.type === 'remote' ? FLAT_REMOTE : null;
  if (!allowed) return `OpenCode MCP ${name} is not a flat V1 server`;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return `OpenCode MCP ${name} field ${key} is not in the flat V1 server`;
  }
  if (value.type === 'local') {
    if (!flatCommand(value.command)) return `OpenCode MCP ${name} flat V1 local command is not a string array`;
    if (value.cwd !== undefined && typeof value.cwd !== 'string') return `OpenCode MCP ${name} cwd must be a string`;
    const environment = stringMapDiagnosis(name, 'environment', value.environment);
    if (environment) return environment;
    return booleanDiagnosis(name, 'enabled', value.enabled);
  }
  if (typeof value.url !== 'string' || !value.url) return `OpenCode MCP ${name} remote url is missing`;
  const enabled = booleanDiagnosis(name, 'enabled', value.enabled);
  if (enabled) return enabled;
  const headers = stringMapDiagnosis(name, 'headers', value.headers);
  if (headers) return headers;
  return flatOauthDiagnosis(name, value);
}

function negativeFlatField(value: Record<string, unknown>) {
  if (typeof value.timeout === 'number' && value.timeout < 0) return 'timeout';
  const oauth = value.oauth;
  if (isRecord(oauth) && typeof oauth.callbackPort === 'number' && oauth.callbackPort < 0) return 'oauth.callbackPort';
  return null;
}

function flatKind(value: unknown): 'v1' | 'nested-timeout' | 'negative' | 'other' {
  if (!isRecord(value)) return 'other';
  if (isRecord(value.timeout)) return 'nested-timeout';
  if (negativeFlatField(value)) return 'negative';
  if (value.timeout !== undefined && !positiveMillis(value.timeout)) return 'other';
  if (value.type === 'local' && Array.isArray(value.command)) return 'v1';
  if (value.type === 'remote' && typeof value.url === 'string') return 'v1';
  if (Object.keys(value).length === 1 && typeof value.enabled === 'boolean') return 'v1';
  return 'other';
}

/** Classify a document against proven OpenCode 2.0.20: nested `mcp.servers`, flat V1, or no confirmed reading. */
export function opencodeMcpCompatibility(
  doc: unknown,
  version: string = OPENCODE_PROVEN_VERSION,
): OpenCodeMcpCompatibility {
  if (version !== OPENCODE_PROVEN_VERSION) {
    return {
      kind: 'undefined',
      diagnosis: `OpenCode MCP compatibility is undefined for ${version}; the confirmed format is mcp.servers on ${OPENCODE_PROVEN_VERSION}`,
    };
  }
  if (!isRecord(doc) || !isRecord(doc.mcp)) {
    return { kind: 'undefined', diagnosis: 'OpenCode MCP compatibility is undefined: mcp is not an object' };
  }
  const mcp = doc.mcp;
  const extras = Object.keys(mcp).filter((key) => key !== 'servers' && key !== 'timeout');
  if (extras.length === 0 && (mcp.servers === undefined || isRecord(mcp.servers))) {
    const info = timeoutDiagnosis(mcp.timeout, 'OpenCode MCP');
    if (info) return { kind: 'unsupported', diagnosis: info };
    if (isRecord(mcp.servers)) {
      for (const [name, value] of Object.entries(mcp.servers)) {
        const problem = serverDiagnosis(name, value);
        if (problem) return { kind: 'unsupported', diagnosis: problem };
      }
    }
    return { kind: 'v2', version: OPENCODE_PROVEN_VERSION };
  }
  if (!('servers' in mcp) && extras.length > 0) {
    const kinds = extras.map((key) => ({ key, kind: flatKind(mcp[key]) }));
    if (kinds.every((item) => item.kind === 'v1')) {
      for (const item of kinds) {
        const problem = flatServerDiagnosis(item.key, mcp[item.key] as Record<string, unknown>);
        if (problem) return { kind: 'unsupported', diagnosis: problem };
      }
      return { kind: 'v1', diagnosis: 'OpenCode MCP uses the flat V1 map; proven 2.0.20 confirms mcp.servers' };
    }
    if (kinds.every((item) => item.kind === 'v1' || item.kind === 'nested-timeout')) {
      return {
        kind: 'unsupported',
        diagnosis: 'OpenCode MCP flat entry uses timeout.execution, which proven 2.0.20 accepts only under mcp.servers',
      };
    }
    const negative = kinds.find((item) => item.kind === 'negative');
    if (negative && kinds.every((item) => item.kind === 'v1' || item.kind === 'negative')) {
      const field = negativeFlatField(mcp[negative.key] as Record<string, unknown>);
      return {
        kind: 'unsupported',
        diagnosis: `OpenCode MCP flat V1 ${field} is negative; proven ${OPENCODE_PROVEN_VERSION} does not confirm it`,
      };
    }
  }
  return {
    kind: 'undefined',
    diagnosis: 'OpenCode MCP compatibility is undefined: the document is neither the flat V1 map nor mcp.servers',
  };
}
interface PermissionOptions {
  url: string;
  password: string;
  sessionId: string;
  roots: readonly unknown[];
  pollMs?: number;
  stepMs?: number;
  fetchFn?: HolderFetch;
  sleepFn?: (ms: number) => Promise<unknown>;
}

// OpenCode harness driver: EVERYTHING that knows about opencode lives here — the engine
// reaches it through the registry ([drivers.js](drivers.js)). Contract: 05-drivers.

/** Harness name in the participant record and the key in the registry map. */
export const OPENCODE = 'opencode';

/** Skills directory the driver names for a lift: carried by `OPENCODE_CONFIG_DIR`, so nothing of
 * the driver's lands in the participant's working directory. */
export const OPENCODE_SKILLS_REL = path.join('.opencode', 'skills');

// Allowed --permission-mode values: unattended turns run under `--auto` in the lift env; the
// denials themselves travel in the config permission map, so the list holds one mode.
export const PERMISSION_MODES = ['auto'];
export const DEFAULT_PERMISSION_MODE = 'auto';

export const EFFORT_LEVELS = ['xhigh'];

// The holder config carries the default model, not a session variant.
export const DEFAULT_MODEL = 'opencode-go/muse-spark-1.3-contributor';

// After the prompt returns, an external_directory ask can appear a few seconds later.
// One immediate read misses it; inspect still answers a later one. Contract: 05-drivers.
export const PERMISSION_POLL_MS = 4_000;
const PERMISSION_POLL_STEP_MS = 200;

// Tools taken from the reviewer: it reads a report on the bus and does not edit or run.
// The reviewer role itself arrives separately.
export const REVIEWER_DENY = ['edit', 'write', 'bash', 'webfetch', 'websearch'];

// Bus deny names in Claude spelling into opencode permission keys. Unmapped names pass lowercased.
const DENY_NAME_MAP: Record<string, string> = {
  Edit: 'edit',
  Write: 'write',
  NotebookEdit: 'edit',
  Bash: 'bash',
  Read: 'read',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
};
export function permissionDeny(denyTools: readonly unknown[] | null | undefined) {
  const out: Record<string, 'deny' | Record<string, 'allow'>> = {};
  for (const name of denyTools ?? []) {
    const key = DENY_NAME_MAP[name as string] ?? String(name).toLowerCase();
    out[key] = 'deny';
  }
  return out;
}

// 2.0.20 types external_directory as an action or a pattern-to-action map. A filesystem
// root is not expanded: that pattern would allow the whole disk.
export function permissionGrant(
  denyTools: readonly unknown[] | null | undefined,
  roots: readonly unknown[] | null | undefined,
) {
  const permission = permissionDeny(denyTools);
  const external: Record<string, 'allow'> = {};
  for (const root of roots ?? []) {
    if (typeof root !== 'string' || filesystemRoot(path.resolve(root))) continue;
    const base = root.endsWith(path.sep) ? root.slice(0, -1) : root;
    if (!base || filesystemRoot(base)) continue;
    external[`${base}/*`] = 'allow';
    external[`${base}/**`] = 'allow';
  }
  if (Object.keys(external).length) permission.external_directory = external;
  return permission;
}

// The bus entry's pointer at the session record a lift writes beside its config.
export const SESSION_RECORD_VAR = 'PROMPTOBUS_OPENCODE_SESSION';

// Host-classified MCP writes into opencode permission patterns, both tool-name spellings.
export function mcpDenyTools(tools: readonly HostMcpTool[] | null | undefined) {
  const out = [];
  for (const { server, tool } of tools ?? []) {
    if (!server || !tool) continue;
    out.push(`${server}_${tool}`, `mcp__${server}__${tool}`);
  }
  return out;
}

// Parent variables that must not reach the participant: foreign harness identities and the
// participant pointers of other drivers.
export const SESSION_ENV_DROP = [...PARENT_SESSION_ENV, 'PROMPTOBUS_CLAUDE_SESSION', 'PROMPTOBUS_CODEX_SESSION'];

/** Harness words the adapter inserts into its own strings: shared prose stays with it. */
export const PHRASES = {
  sessions: 'opencode session list',
  unreadable: 'opencode session list --format json is unreadable',
  enter: (id: string | null) => (id ? `opencode --session ${id}` : 'opencode'),
  stop: (id: string | null) => (id ? `opencode session delete ${id}` : 'opencode session delete'),
  logs: () => 'the holder log beside the session record',
  // MCP tools register as `mcp__server__tool`, the same convention as Claude Code.
  tool: (_server: string, name: string) => name,
  mcpBoundary:
    '**Host-classified MCP write tools are denied by the harness config; the remaining external MCP surface is read-only under this prompt, the second layer.**',
  reviewerCommands: {
    isolation: 'File edits and command starts are disabled for you by the mechanism.',
    procedureSkip: 'a command start',
    record: 'you run nothing',
    gate: 'not run, because a reviewer runs nothing',
  },
  promptRules: '',
  rootPreamble: ({ task, root }: { task: string; root: string }) =>
    `You are the OpenCode root orchestrator for task ${task} in ${root}.`,
  promptRulesFor: () => '',
  teamleadUnboundNote: ' Stop the unbound opencode session before repeating the lift.',
};

function executionTimeout(name: string, seconds: unknown): McpTimeout | undefined {
  if (seconds === undefined) return undefined;
  const execution = typeof seconds === 'number' ? Math.round(seconds * 1000) : Number.NaN;
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    !Number.isSafeInteger(execution) ||
    execution <= 0 ||
    execution / 1000 !== seconds
  ) {
    throw new GateError(
      `OpenCode MCP ${name}: tool_timeout_sec must convert to a positive integer timeout.execution in milliseconds`,
    );
  }
  return { execution };
}

/** Full version token from `opencode --version`. `2.0.20-rc.1` stays whole; unreadable output is `unknown`. */
export function openCodeVersionLabel(stdout: string) {
  const hit = String(stdout ?? '').match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/);
  return hit ? hit[1] : 'unknown';
}

// One absolute launch path for `--version` and the holder. A file symlink stays the link.
export function openCodeLaunchExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  let selected: string | null = null;
  if (platform === 'win32') {
    const rooted = /[\\/]/.test(bin) || /^[A-Za-z]:/.test(bin);
    if (rooted) selected = resolveCommand(path.resolve(cwd, bin), { platform, env });
    else {
      const list = String(env.PATH ?? env.Path ?? '')
        .split(';')
        .filter(Boolean)
        .map((dir) => path.resolve(cwd, dir.replace(/^"|"$/g, '')));
      const joined = list.join(';');
      selected = resolveCommand(bin, { platform, env: { ...env, PATH: joined, Path: joined } });
    }
  } else selected = wouldResolve(bin, env, cwd);
  if (!selected) return null;
  try {
    return path.join(realpathSync(path.dirname(selected)), path.basename(selected));
  } catch {
    return null;
  }
}

// The selected binary's version, not the proven default. A mismatch is a warning, and the launch still writes mcp.servers.
export function diagnoseSelectedOpenCode(
  executable: string | null,
  config: unknown,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): OpenCodeMcpCompatibility {
  let version = 'unknown';
  try {
    const answer = executable ? run(executable, ['--version'], { encoding: 'utf8', timeout: 2000, env, cwd }) : null;
    if (answer && !answer.error && answer.status === 0) version = openCodeVersionLabel(String(answer.stdout ?? ''));
  } catch {
    version = 'unknown';
  }
  const found = opencodeMcpCompatibility(config, version);
  if (found.kind !== 'v2') warn(`opencode: ${found.diagnosis}`);
  return found;
}

// Proven 2.0.20 reads servers from `mcp.servers` (`OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT`).
// The bus entry of a bound lift carries the session-record pointer for its MCP children.
function mcpServers(
  servers: Pick<LibPrepareContext['mcp'], 'servers'>['servers'] | Record<string, LibMcpServer> | null | undefined,
  pointer: string | null = null,
) {
  const mcp: Record<string, McpEntry> = {};
  for (const [name, raw] of Object.entries(servers ?? {})) {
    const entry = raw as LibMcpServer | null;
    if (!entry || typeof entry !== 'object') continue;
    const timeout = executionTimeout(name, entry.tool_timeout_sec);
    if (typeof entry.url === 'string' && entry.url) {
      mcp[name] = {
        type: 'remote',
        url: entry.url,
        ...(entry.headers ? { headers: entry.headers } : {}),
        ...(entry.oauth === false ? { oauth: false } : {}),
        ...(timeout ? { timeout } : {}),
      };
    } else if (typeof entry.command === 'string' && entry.command) {
      // The bus entry carries the binary twice (`command` plus a `busArgv` head) — dedupe, or the
      // holder would exec the runtime as a script of itself.
      const args = Array.isArray(entry.args) ? entry.args : [];
      const command = name === PROMPTOBUS_SERVER && args[0] === entry.command ? args : [entry.command, ...args];
      mcp[name] = {
        type: 'local',
        command,
        ...(entry.env ? { environment: entry.env } : {}),
        ...(timeout ? { timeout } : {}),
      };
    }
  }
  const bus = mcp[PROMPTOBUS_SERVER];
  if (bus?.type === 'local' && pointer) {
    bus.environment = { ...bus.environment, [SESSION_RECORD_VAR]: pointer };
  }
  return mcp;
}

function mcpConfig({ servers }: Pick<LibPrepareContext['mcp'], 'servers'>, pointer: string | null = null) {
  return { mcp: { servers: mcpServers(servers, pointer) } };
}

/** The workspace skills canon: `.opencode/skills` at the workspace root. No directory — null. */
export function workspaceSkillsDir(root: string | null | undefined) {
  if (!root) return null;
  const src = path.join(root, OPENCODE_SKILLS_REL);
  try {
    return existsSync(src) ? src : null;
  } catch {
    return null;
  }
}

function filesystemRoot(abs: string) {
  const root = path.parse(abs).root;
  return root !== '' && abs === root;
}

/** Session cwd and absolute addDirs. A relative path is not a root: resolving it would follow the wrong process. */
export function declaredRoots(cwd: unknown, addDirs: readonly unknown[] = []) {
  const roots: string[] = [];
  for (const dir of [cwd, ...(Array.isArray(addDirs) ? addDirs : [])]) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    const abs = path.resolve(dir);
    if (filesystemRoot(abs) || roots.includes(abs)) continue;
    roots.push(abs);
  }
  return roots;
}

/** The directory an external_directory resource names, after a trailing glob is stripped. */
export function resourceInRoots(resource: unknown, roots: readonly unknown[] | null | undefined) {
  if (typeof resource !== 'string') return false;
  const trimmed = resource.trim();
  const pattern = trimmed.endsWith('/**')
    ? trimmed.slice(0, -3)
    : trimmed.endsWith('/*')
      ? trimmed.slice(0, -2)
      : trimmed;
  if (!pattern || pattern.includes('*') || !path.isAbsolute(pattern)) return false;
  const abs = path.resolve(pattern);
  return (roots ?? []).some((root) => {
    if (typeof root !== 'string' || !root) return false;
    const base = path.resolve(root);
    if (filesystemRoot(base)) return false;
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    return abs === base || abs.startsWith(prefix);
  });
}

export function askResources(ask: Partial<PermissionAsk> | null | undefined) {
  const out = [];
  if (typeof ask?.resource === 'string') out.push(ask.resource);
  if (Array.isArray(ask?.resources)) {
    for (const resource of ask.resources) {
      if (typeof resource === 'string') out.push(resource);
    }
  }
  return out;
}

/** An external_directory ask whose every resource is a declared root or inside one. */
export function coveredExternalDirectory(
  ask: Partial<PermissionAsk> | null | undefined,
  roots: readonly unknown[] | null | undefined,
) {
  if (ask?.action !== 'external_directory') return false;
  const resources = askResources(ask);
  return resources.length > 0 && resources.every((resource) => resourceInRoots(resource, roots));
}

export function pendingPermissionNote(asks: readonly Partial<PermissionAsk>[] | null | undefined) {
  const parts = [];
  for (const ask of asks ?? []) {
    const action = typeof ask?.action === 'string' && ask.action ? ask.action : 'permission';
    const resources = askResources(ask);
    parts.push(resources.length ? `${action} ${resources.join(' ')}` : action);
  }
  const note = `permission ask pending: ${parts.join('; ')}`;
  return note.length > 400 ? `${note.slice(0, 397)}...` : note;
}

const pause = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function readPermissionAsks(url: string, password: string, sessionId: string, fetchFn?: HolderFetch) {
  const res = await listPermissions(url, password, sessionId, fetchFn);
  if (res?.status !== 200) return null;
  return parsePermissionList(res.data);
}

/** Reply for declared-root external_directory asks. Any ask still listed fails the lift. */
export async function settlePermissionAsks({
  url,
  password,
  sessionId,
  roots,
  pollMs = PERMISSION_POLL_MS,
  stepMs = PERMISSION_POLL_STEP_MS,
  fetchFn,
  sleepFn = pause,
}: PermissionOptions) {
  const deadline = Date.now() + Math.max(0, pollMs);
  for (;;) {
    let asks = await readPermissionAsks(url, password, sessionId, fetchFn);
    if (Array.isArray(asks)) {
      const answerable = asks.filter(
        (ask) => coveredExternalDirectory(ask, roots) && typeof ask.id === 'string' && ask.id,
      );
      for (const ask of answerable) {
        await replyPermission(url, password, sessionId, ask.id as string, fetchFn);
      }
      if (answerable.length) asks = await readPermissionAsks(url, password, sessionId, fetchFn);
      if (!Array.isArray(asks)) throw new GateError('permission list unreadable after a reply');
      if (asks.length) throw new GateError(pendingPermissionNote(asks));
    }
    if (Date.now() >= deadline) return;
    const wait = Math.min(stepMs, Math.max(0, deadline - Date.now()));
    if (wait > 0) await sleepFn(wait);
  }
}

/** Lift plan from harness-neutral context. Writes nothing and starts nothing. */
export function prepare({
  ref,
  role = null,
  mcp,
  prompt,
  model,
  effort = null,
  permissionMode: _permissionMode = null,
  mcpConfigPath,
  env = {},
  denyTools = null,
  root = null,
  skillsRoot = root,
  selectedContext = null,
  home = null,
  task = null,
  address = null,
  cwd = null,
  addDirs = [],
}: Omit<LibPrepareContext, 'role' | 'task' | 'address' | 'cwd'> & {
  role?: string | null;
  task?: string | null;
  address?: string | null;
  cwd?: string | null;
}): OpenCodePlan {
  let modelSelection: OpenCodeModelSelection | undefined;
  if (effort != null || role === 'reporter') {
    if (effort != null && !EFFORT_LEVELS.includes(effort))
      throw new GateError(`--effort ${effort}: OpenCode supports only xhigh`);
    const parts = model?.match(/^([^\s/#]+)\/([^\s#]+)$/u);
    if (!parts) throw new GateError(`--effort ${effort}: OpenCode needs a provider/model without a variant suffix`);
    modelSelection = { providerID: parts[1]!, id: parts[2]!, ...(effort != null ? { variant: effort } : {}) };
  }
  const configDir = path.dirname(mcpConfigPath!);
  const holderDir = path.join(configDir, role === 'reporter' ? '.opencode-reporter' : '.opencode');
  const skillsSrc = selectedContext ? null : workspaceSkillsDir(skillsRoot);
  const skillsDest = path.join(holderDir, 'skills');
  const password = holderPassword();
  const pointer =
    role === 'orchestrator' && home && task ? rootFile(home, task) : safeRecordPath(home, task, address, ref);
  const roots = declaredRoots(cwd, addDirs);
  const reporter = role === 'reporter';
  const permission = reporter
    ? {
        '*': 'deny',
        read: 'allow',
        glob: 'allow',
        grep: 'allow',
        promptobus_promptobus_digest: 'allow',
        promptobus_promptobus_status: 'allow',
        promptobus_promptobus_ask: 'allow',
        promptobus_promptobus_task: 'allow',
        ...permissionGrant(denyTools, roots),
      }
    : permissionGrant(denyTools, roots);
  const cfg = {
    $schema: 'https://opencode.ai/config.json',
    model: model ?? DEFAULT_MODEL,
    mcp: mcpConfig(mcp, pointer).mcp,
    ...(Object.keys(permission).length ? { permission } : {}),
  };
  return {
    argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
    ...(reporter ? { dryRunCommand: 'opencode serve --port 0 --hostname 127.0.0.1' } : {}),
    prompt,
    cwd: cwd!,
    roots,
    holder: { password, title: ref },
    ...(modelSelection ? { modelSelection } : {}),
    env: {
      ...env,
      OPENCODE_CONFIG: mcpConfigPath,
      OPENCODE_CONFIG_DIR: holderDir,
      ...(reporter
        ? {
            XDG_CONFIG_HOME: path.join(holderDir, 'config'),
            OPENCODE_PERMISSION: undefined,
            OPENCODE_CONFIG_CONTENT: undefined,
          }
        : {}),
      ...(mcp.isolateProject || reporter
        ? { OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1' }
        : {}),
      OPENCODE_SERVER_PASSWORD: password,
      ...(pointer ? { [SESSION_RECORD_VAR]: pointer } : {}),
    },
    mcpConfig: cfg,
    mcpConfigPath,
    settings: cfg,
    files: [
      { path: mcpConfigPath!, text: `${JSON.stringify(cfg, null, 2)}\n`, secret: true },
      ...(skillsSrc ? [{ path: skillsDest, copyFrom: skillsSrc, text: '', secret: false }] : []),
      ...(selectedContext ? selectedNativeFiles(selectedContext, skillsDest) : []),
    ],
  };
}

function replaceMcpServers(plan: OpenCodePlan, servers: Record<string, LibMcpServer>): void {
  const former = plan.mcpConfig as { mcp?: Record<string, unknown> };
  const layer = former.mcp;
  if (!isRecord(layer) || (!isRecord(layer.servers) && Object.keys(layer).some((key) => key !== 'timeout'))) {
    throw new GateError('OpenCode MCP compatibility is undefined: the launch file is neither empty nor mcp.servers');
  }
  const current = (isRecord(layer.servers) ? layer.servers : {}) as Record<string, McpEntry>;
  const { reviewer_files: _reviewerFiles, ...kept } = current;
  const previousBus = current[PROMPTOBUS_SERVER];
  const pointer = previousBus?.type === 'local' ? (previousBus.environment?.[SESSION_RECORD_VAR] ?? null) : null;
  const owned = mcpServers(servers, pointer);
  plan.managedMcpNames = Object.keys(owned);
  (plan.env ??= {}).OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: { servers: owned } });
  replaceLaunchMcpConfig(plan, { ...former, mcp: { servers: { ...kept, ...owned } } });
  plan.settings = plan.mcpConfig;
}

export async function waitManagedMcp(
  url: string,
  password: string,
  names: readonly string[],
  admittedConnections: () => boolean,
  {
    fetchFn,
    timeoutMs = 10_000,
    sleepFn = pause,
  }: { fetchFn?: HolderFetch; timeoutMs?: number; sleepFn?: (ms: number) => Promise<unknown> } = {},
) {
  if (!names.includes(PROMPTOBUS_SERVER)) throw new GateError('OpenCode managed MCP has no launch-owned bus');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await listMcpServers(url, password, fetchFn);
    const data = (result.data as { data?: unknown } | null)?.data;
    if (result.status !== 200 || !Array.isArray(data)) throw new GateError('OpenCode managed MCP status is unreadable');
    const states = names.map((name) => ({ name, state: data.find((entry) => entry?.name === name)?.status?.status }));
    for (const { name, state } of states) {
      if (state !== undefined && state !== 'pending' && state !== 'connected')
        throw new GateError(`OpenCode managed MCP ${name} did not connect`);
    }
    if (states.every(({ state }) => state === 'connected') && admittedConnections()) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new GateError('OpenCode managed MCP did not initialize its launch-owned connections');
    await sleepFn(Math.min(250, remaining));
  }
}

const sessionEnv = sessionEnvFor(SESSION_ENV_DROP);

const sayForeignWrite = commonSayForeignWrite;
export { sayForeignWrite };

function optionRefusal() {
  return null;
}

// Personal servers in the person's global config shadowing canonical names.
function opencodeUserMcp(canonServerNames: readonly string[]) {
  let names: string[] = [];
  try {
    const doc: unknown = JSON.parse(readFileSync(path.join(homedir(), '.config', 'opencode', 'opencode.json'), 'utf8'));
    const found = opencodeMcpCompatibility(doc);
    const mcp = isRecord(doc) && isRecord(doc.mcp) ? doc.mcp : null;
    if (found.kind === 'v2' && mcp && isRecord(mcp.servers)) names = Object.keys(mcp.servers).sort();
    else if (found.kind === 'v1' && mcp)
      names = Object.keys(mcp)
        .filter((key) => key !== 'timeout')
        .sort();
    else if (mcp && (found.kind === 'unsupported' || found.kind === 'undefined')) warn(`opencode: ${found.diagnosis}`);
  } catch {
    names = [];
  }
  const canon = new Set(canonServerNames);
  return { shadowed: names.filter((n) => canon.has(n)), extras: names.filter((n) => !canon.has(n)) };
}

function shadowedUserServers(names: readonly string[]) {
  return opencodeUserMcp(names).shadowed;
}

// The holder record before the first holder call: pid first, then url, then session id.
export function holderRecord({
  home,
  task,
  address,
  password,
  pid,
  log,
  cwd,
}: {
  home?: string | null;
  task?: string | null;
  address?: string | null;
  password?: string | null;
  pid?: number;
  log?: string | null;
  cwd?: string;
}): OpenCodeRecord {
  return {
    url: null,
    password: password ?? null,
    sessionId: null,
    holderPid: pid,
    log,
    cwd,
    started: new Date().toISOString(),
    home,
    task,
    address,
  };
}
// The harness session registry: ref → record path for ref-only `inspect` and `stop`.
const opencodeRegistry = createHarnessRegistry<OpenCodeEntry>({ harness: OPENCODE });

function recordPath(
  home: string | null | undefined,
  task: string | null | undefined,
  address: string | null | undefined,
  ref: string | null = null,
) {
  try {
    return participantSessionPath(home!, task!, address!);
  } catch {
    // Addresses without a file stem (the teamlead's `orchestrator` slot) fall back to the
    // lift ref: same file for every relift of it, and never a shared one.
    if (!home || !task || !ref) return null;
    try {
      const stem =
        String(ref)
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'session';
      return path.join(workersDir(home, task), `${stem}.session.json`);
    } catch {
      return null;
    }
  }
}

/** The pointer a lift binds before launch, or null outside a task store. */
function safeRecordPath(
  home: string | null | undefined,
  task: string | null | undefined,
  address: string | null | undefined,
  ref: string | null = null,
) {
  if (!home || !task || !address) return null;
  return recordPath(home, task, address, ref);
}

function opencodeBin(tool?: Pick<HostToolBin, 'bin'> | null) {
  if (tool?.bin) return tool.bin;
  const { bin } = harnessBin(OPENCODE);
  return bin ?? OPENCODE;
}

const APPEAR_TIMEOUT_MS = 30_000;
const bindingReleaseFile = (file: string) => `${file}.mcp-binding-released`;

function isBindingMcp(file: string, record: OpenCodeRecord) {
  if (
    !record.nativeMcpPending ||
    !record.launcherProcess ||
    !record.holderProcess ||
    processState(record.holderProcess) === 'dead'
  )
    return false;
  const released = readPrivate(bindingReleaseFile(file));
  if (recordOf(released) && released.launchId === record.launchId) return false;
  return processState(record.launcherProcess) !== 'dead';
}

function underRecordTask<T>(
  record: Pick<OpenCodeRecord, 'home' | 'task'>,
  fn: () => T,
  taskLocked?: { home: string; task: string },
  waitMs?: number,
): T {
  const home = record.home ? canonicalPath(record.home) : null;
  if (taskLocked && home === canonicalPath(taskLocked.home) && taskLocked.task === record.task) return fn();
  return home && record.task && taskExists(home, record.task) ? withTaskLock(home, record.task, fn, { waitMs }) : fn();
}

function captureRetirement(
  ref: string,
  file: string,
  record: OpenCodeRecord,
  env = process.env,
  taskLocked?: { home: string; task: string },
  failedLaunch = false,
  verifySelection?: () => void,
) {
  return underRecordTask(
    record,
    () => {
      verifySelection?.();
      const version = recordVersion(file),
        entry = opencodeRegistry.readSession(ref, env);
      const entryVersion = entry ? recordVersion(opencodeRegistry.sessionFile(ref, env)) : null;
      const participantState = () => {
        const p =
          record.home && record.task && taskExists(record.home, record.task)
            ? participantOf(readTask(record.home, record.task), record.address!)
            : null;
        return [
          p?.harness,
          p?.sessionRef,
          p?.metadata.sessionRecord,
          p?.metadata.nativeLaunchId,
          p?.metadata.sessionId,
        ];
      };
      const participant = participantState();
      const current = readRecordAt<OpenCodeRecord>(file);
      if (
        !current ||
        current.ref !== record.ref ||
        current.launchId !== record.launchId ||
        current.sessionId !== record.sessionId ||
        current.holderPid !== record.holderPid ||
        !isDeepStrictEqual(current.holderProcess, record.holderProcess) ||
        current.home !== record.home ||
        current.task !== record.task ||
        current.address !== record.address ||
        (entry &&
          (entry.recordPath !== file || entry.launchId !== record.launchId || entry.sessionId !== record.sessionId)) ||
        (record.rootDatabase && !failedLaunch && participant[3] !== record.launchId) ||
        (participant[0] !== undefined &&
          (participant[0] !== OPENCODE ||
            participant[1] !== ref ||
            (participant[2] !== undefined && participant[2] !== file) ||
            (record.sessionId && participant[4] !== undefined && participant[4] !== record.sessionId))) ||
        !sameRecordVersion(version) ||
        (entryVersion && !sameRecordVersion(entryVersion))
      ) {
        throw new GateError(`OpenCode launch ${ref} changed ownership before native cleanup: ${file}`);
      }
      if (!failedLaunch && isBindingMcp(file, current)) {
        throw new GateError(
          `OpenCode launch ${ref} is still binding its MCP connections; retry retirement after launch completes`,
        );
      }
      return <T = void>(cleanup?: () => T, release = true) =>
        underRecordTask(
          record,
          () => {
            verifySelection?.();
            if (
              !sameRecordVersion(version) ||
              !isDeepStrictEqual(participantState(), participant) ||
              (entryVersion ? !sameRecordVersion(entryVersion) : existsSync(opencodeRegistry.sessionFile(ref, env)))
            ) {
              throw new GateError(
                `OpenCode launch ${ref} changed ownership during native cleanup; replacement retained: ${file}`,
              );
            }
            if (!cleanup) return;
            const result = cleanup();
            if (release && record.nativeMcpPending) {
              const released = readPrivate(bindingReleaseFile(file));
              if (recordOf(released) && released.launchId === record.launchId)
                rmSync(bindingReleaseFile(file), { force: true });
            }
            return result;
          },
          taskLocked,
          release ? undefined : 0,
        );
    },
    taskLocked,
  );
}

function refusedReviewRegistry(file: string, record: OpenCodeRecord, env = process.env) {
  const entryFile = opencodeRegistry.sessionFile(record.ref!, env);
  const entry = readPrivate(entryFile) as OpenCodeEntry | null;
  if (entry === null) return null;
  if (
    entry.ref !== record.ref ||
    entry.launchId !== record.launchId ||
    entry.sessionId !== record.sessionId ||
    !entry.recordPath ||
    canonicalPath(entry.recordPath) !== canonicalPath(file) ||
    !entry.home ||
    canonicalPath(entry.home) !== canonicalPath(record.home!) ||
    entry.task !== record.task ||
    entry.address !== record.address
  )
    throw new GateError(`OpenCode refused review has a foreign registry entry; retained: ${file}`);
  return recordVersion(entryFile);
}

function refusedReviewState(
  {
    home,
    task,
    address,
    file,
  }: {
    home: string;
    task: string;
    address: string;
    file: string;
  },
  record: OpenCodeRecord,
  env = process.env,
  allowLiveHolder = false,
) {
  const meta = readTask(home, task);
  const p = participantOf(meta, address);
  const launchId = record.refusedReviewLaunchId;
  const revoked = p?.metadata.revokedReviewLaunchId === launchId && p?.metadata.sessionRecord == null;
  const staged =
    record.refusedReviewGrant &&
    p?.metadata.revokedReviewLaunchId == null &&
    typeof p?.metadata.sessionRecord === 'string' &&
    canonicalPath(p.metadata.sessionRecord) === canonicalPath(file);
  if (
    !launchId ||
    !record.launchId ||
    !record.sessionId ||
    !record.home ||
    canonicalPath(record.home) !== canonicalPath(home) ||
    record.task !== task ||
    record.address !== address ||
    !p?.sessionRef ||
    p.sessionRef !== record.ref ||
    p.harness !== OPENCODE ||
    p.metadata.reviewLaunchId !== launchId ||
    (!revoked && !staged)
  )
    throw new GateError(`OpenCode refused review ownership changed; retained: ${file}`);
  if (!revoked && (!record.launcherProcess || processState(record.launcherProcess) !== 'dead'))
    throw new GateError(`OpenCode refused review launcher exit is unconfirmed; retained: ${file}`);
  const entry = refusedReviewRegistry(file, record, env);
  if (
    (p.metadata.sessionId != null || p.metadata.session != null) &&
    (!staged || !entry || p.metadata.sessionId !== record.sessionId || p.metadata.session !== record.sessionId)
  )
    throw new GateError(`OpenCode refused review binding changed; retained: ${file}`);
  const holder = record.holderProcess;
  const holderState = holder && holder.pid === record.holderPid ? processState(holder) : 'unknown';
  if (
    holderState !== 'dead' &&
    !(
      allowLiveHolder &&
      holderState === 'alive' &&
      record.launcherProcess &&
      processState(record.launcherProcess) === 'dead' &&
      record.nativeAdmission?.nativeId === record.sessionId &&
      isDeepStrictEqual(record.nativeAdmission.process, holder)
    )
  )
    throw new GateError(`OpenCode refused review holder exit is unconfirmed; retained: ${file}`);
  return { meta, p, launchId, entry, liveHolder: holderState === 'alive' ? holder : null };
}

type RefusalScope = Parameters<typeof refusedReviewState>[0];

function finishRefusedReview(
  scope: RefusalScope,
  record: OpenCodeRecord,
  env = process.env,
  confirmedExit?: () => void,
  afterReceipt?: () => void,
) {
  const { home, file } = scope;
  const { meta, p, launchId, entry } = refusedReviewState(scope, record, env);
  confirmedExit?.();
  const receipt = { launchId, sessionId: record.sessionId, refusedBeforeAdmission: true };
  if (!isDeepStrictEqual(p.metadata.openCodeReviewStop, receipt)) {
    const metadata: Record<string, unknown> = {
      ...p.metadata,
      revokedReviewLaunchId: launchId,
      openCodeReviewStop: receipt,
    };
    delete metadata.sessionRecord;
    delete metadata.sessionId;
    delete metadata.session;
    const stopped = { ...p, metadata };
    writeTask(
      home,
      { ...meta, participants: meta.participants.map((p) => (p.id === stopped.id ? stopped : p)) },
      () => new Date(),
    );
  }
  afterReceipt?.();
  if (entry) {
    if (!sameRecordVersion(entry)) throw new GateError(`OpenCode refused review registry changed; retained: ${file}`);
    opencodeRegistry.dropSession(p.sessionRef!, env);
  }
  rmSync(`${file}.holder.log`, { force: true });
  const released = readPrivate(bindingReleaseFile(file));
  if (recordOf(released) && released.launchId === record.launchId) rmSync(bindingReleaseFile(file), { force: true });
  rmSync(file, { force: true });
}

type RefusalProof = Pick<OpenCodeRecord, 'ref' | 'launchId' | 'sessionId' | 'launcherProcess'> & { file: string };

export function prepareRefusedOpenCodeReviewRecoveryLocked(
  host: PromptobusHost,
  home: string,
  task: string,
  address: string,
  verifySelection: () => void,
  prepareRecovery: (proof: RefusalProof) => (() => void) | undefined,
) {
  const file = safeRecordPath(home, task, address);
  if (!file) return null;
  const record = readPrivate(file) as OpenCodeRecord | null;
  if (!record?.refusedReviewLaunchId) return null;
  const p = participantOf(readTask(home, task), address);
  const ordinary =
    p?.harness === OPENCODE &&
    p.sessionRef === record.ref &&
    p.metadata.reviewLaunchId === record.refusedReviewLaunchId &&
    p.metadata.revokedReviewLaunchId !== record.refusedReviewLaunchId &&
    p.metadata.sessionId === record.sessionId &&
    typeof p.metadata.sessionRecord === 'string' &&
    canonicalPath(p.metadata.sessionRecord) === canonicalPath(file);
  if (ordinary && refusedReviewRegistry(file, record)) {
    const grant = record.refusedReviewGrant && readPrivate(record.refusedReviewGrant.file);
    if (
      !record.refusedReviewGrant ||
      (recordOf(grant) &&
        recordOf(grant.nativeBinding) &&
        grant.nativeBinding.kind === OPENCODE &&
        grant.nativeBinding.state === 'bound' &&
        grant.nativeBinding.sessionId === record.sessionId &&
        recordOf(grant.lifetime) &&
        grant.lifetime.kind === 'managed' &&
        grant.lifetime.task === task &&
        grant.lifetime.address === address &&
        grant.lifetime.ref === record.ref &&
        grant.lifetime.launchId === record.launchId &&
        typeof grant.lifetime.record === 'string' &&
        canonicalPath(grant.lifetime.record) === canonicalPath(file))
    )
      return null;
  }
  const version = recordVersion(file);
  return () =>
    withTaskLockAsync(home, task, async () => {
      verifySelection();
      if (!sameRecordVersion(version))
        throw new GateError(`OpenCode refused review record changed before Stop: ${file}`);
      const scope = { home, task, address, file };
      const { ref, launchId, sessionId, launcherProcess, refusedReviewGrant } = record;
      const afterReceipt = prepareRecovery({ file, ref, launchId, sessionId, launcherProcess });
      const { liveHolder } = refusedReviewState(scope, record, process.env, true);
      if (refusedReviewGrant) {
        const { revokeRefusedOpenCodeGrant } = await import('./service-launch.js');
        await revokeRefusedOpenCodeGrant(
          host,
          refusedReviewGrant.file,
          { home, task, address, ref: ref!, launchId: launchId!, record: file },
          {
            env: { ...process.env, PROMPTOBUS_SERVICE_HOME: refusedReviewGrant.serviceHome },
          },
        );
      }
      if (liveHolder) await reapHolder(liveHolder.pid, { identity: liveHolder });
      finishRefusedReview(scope, record, process.env, undefined, afterReceipt);
    });
}

// The first teamlead stages a holder before publishing its child journal.
function stageTeamleadDirectory(workers: string) {
  function create(dir: string) {
    if (mkdirSync(dir, { recursive: true }) !== dir) return;
    const owned = lstatSync(dir, { bigint: true });
    return () => {
      const now = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      return (
        now?.isDirectory() && now.dev === owned.dev && now.ino === owned.ino && now.birthtimeNs === owned.birthtimeNs
      );
    };
  }
  const child = path.dirname(workers);
  const ownChild = create(child);
  const ownWorkers = create(workers);
  if (!ownChild || !ownWorkers) return;
  return () => {
    try {
      if (!ownChild() || !ownWorkers() || readdirSync(child).length !== 1) return;
      rmdirSync(workers);
      if (ownChild()) rmdirSync(child);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  };
}

// Lift a worker session from its plan: holder up, session created, first turn sent. The record
// binds holder port, password, holder pid and session id before the turn runs.
async function spawn(
  rawPlan: LibLaunchPlan,
  {
    tool,
    home,
    task,
    address,
    cwd,
    env,
    ref,
    role,
    launchFailNote = '',
    persist = null,
  }: Omit<LibSpawnContext, 'persist'> & { persist?: LibSpawnContext['persist'] | null },
): Promise<OpenCodeLaunchResult> {
  const plan = rawPlan as OpenCodePlan;
  const bin = opencodeBin(tool);
  const runEnv = { ...(plan.env ?? env ?? {}) };
  const launchCwd = plan.cwd ?? cwd ?? process.cwd();
  const executable = openCodeLaunchExecutable(bin, runEnv, launchCwd);
  if (role === 'reporter') opencodeDriver.validateReporterTool!(bin, runEnv, launchCwd);
  else diagnoseSelectedOpenCode(executable, plan.mcpConfig, runEnv, launchCwd);
  const root = role === 'orchestrator' && !!plan.service;
  const file = root ? rootFile(home, task) : recordPath(home, task, address, ref);
  const resume = plan.rootResume;
  const before = resume && file ? readRecordAt<OpenCodeRecord>(file) : null;
  const priorEntry = root ? opencodeRegistry.readSession(ref, env) : null;
  let published = false;
  if (root && !resume && (priorEntry || existsSync(file!))) throw new GateError('OpenCode root slot is occupied');
  const dir = file ? path.dirname(file) : null;
  if (dir && role !== 'teamlead') mkdirSync(dir, { recursive: true });
  const log = file ? `${file}.holder.log` : null;
  const reviewLaunchId =
    role === REVIEWER && home && task && address && taskExists(home, task)
      ? participantOf(readTask(home, task), address)?.metadata.reviewLaunchId
      : null;
  const record: OpenCodeRecord = {
    ...holderRecord({
      home,
      task,
      address,
      password: plan.holder?.password ?? runEnv.OPENCODE_SERVER_PASSWORD ?? null,
      log,
      cwd: plan.cwd ?? cwd,
    }),
    ref,
    launchId: plan.service?.launchId ?? plan.launchId ?? randomUUID(),
    ...(plan.service ? { nativeMcpPending: true as const } : {}),
    launcherProcess: processIdentity(process.pid),
    ...(plan.modelSelection ? { modelSelection: plan.modelSelection } : {}),
  };
  let discardEmptyChild: (() => void) | undefined;
  if (file)
    underRecordTask(record, () => {
      requireDriverReservation(home, task, address, plan.driverReservation);
      if (root) {
        if (resume) {
          const owner = participantOf(readTask(home, task), address);
          if (
            !before ||
            !priorEntry ||
            priorEntry.recordPath !== file ||
            priorEntry.launchId !== resume.previousLaunchId ||
            priorEntry.sessionId !== resume.previousRecord.nativeId ||
            before.launchId !== resume.previousLaunchId ||
            !sameRecordVersion({ file, version: resume.previousRecord.version }) ||
            !before.holderProcess ||
            processState(before.holderProcess) !== 'dead' ||
            runEnv.OPENCODE_DB !== resume.previousRecord.nativeStore ||
            databaseIdentity(runEnv.OPENCODE_DB) !== before.rootDatabase ||
            owner?.metadata.launcherPid !== process.pid ||
            owner.metadata.nativeLaunchId !== before.launchId ||
            owner.metadata.sessionRecord !== file ||
            owner.metadata.sessionId !== before.sessionId
          )
            throw new GateError('OpenCode previous root changed before resume');
          record.nativeAdmissionTransition = resume;
        } else if (taskExists(home, task) || existsSync(file) || existsSync(runEnv.OPENCODE_DB!))
          throw new GateError('OpenCode root launch lost its empty slot');
        record.rootPrompt = before?.rootPrompt ?? plan.prompt;
      }
      if (dir && role === 'teamlead') discardEmptyChild = stageTeamleadDirectory(dir);
      try {
        writeJsonAtomic(file, record, { mode: 0o600 });
      } catch (error) {
        discardEmptyChild?.();
        throw error;
      }
    });
  if (file) plan.liveSeat?.staged(file, record.launchId!);
  const ownsRecord = () =>
    !file ||
    (() => {
      const current = readRecordAt<OpenCodeRecord>(file);
      return (
        current?.ref === ref &&
        current.launchId === record.launchId &&
        current.home === home &&
        current.task === task &&
        current.address === address
      );
    })();
  const publishRecord = (expected?: RecordVersion | null) =>
    underRecordTask(record, () => {
      if (!ownsRecord() || (expected && !sameRecordVersion(expected)))
        throw new GateError(`OpenCode launch ${ref} changed its owned record`);
      if (file) writeJsonAtomic(file, record, { mode: 0o600 });
    });
  const initialVersion = file ? recordVersion(file) : null;
  if (plan.service) plan.sessionRecord = file;
  const undo =
    plan.service && file && role !== 'teamlead' && !root
      ? bindBeforeLaunch(
          home ? canonicalPath(home) : home,
          task,
          address,
          { sessionRecord: file },
          plan.driverReservation,
        )
      : () => {};
  let child: ReturnType<typeof startHolder> | null = null;
  let admitted = !plan.service;
  let selectionBeforeAdmission = false;
  let nativeBin = executable ?? bin;
  try {
    if (plan.service) {
      if (!file) throw new GateError('OpenCode shared HTTP launch requires its owned record');
      if (!executable || !isDeepStrictEqual(plan.argv, ['serve', '--port', '0', '--hostname', '127.0.0.1'])) {
        throw new GateError('OpenCode shared launch requires its owned local serve command');
      }
      if (runEnv.OPENCODE_SIMULATE)
        throw new GateError('OpenCode managed native admission does not support simulation');
      const dataHome = runEnv.XDG_DATA_HOME || (runEnv.HOME ? path.join(runEnv.HOME, '.local', 'share') : null);
      if (!dataHome || !path.isAbsolute(dataHome))
        throw new GateError('OpenCode managed launch requires its actual absolute native data root');
      const nativeDataHome = realpathSync(dataHome);
      const database = runEnv.OPENCODE_DB ?? path.join(nativeDataHome, 'opencode', 'opencode.db');
      if (!path.isAbsolute(database) || database === ':memory:')
        throw new GateError('OpenCode managed native admission requires an absolute filesystem database');
      const databaseParent = path.dirname(database);
      const nativeDatabase = existsSync(databaseParent)
        ? path.join(realpathSync(databaseParent), path.basename(database))
        : database;
      runEnv.XDG_DATA_HOME = nativeDataHome;
      runEnv.OPENCODE_DB = nativeDatabase;
      nativeBin = executable;
      // Launch keeps the symlink. The owned image is the canonical target and its file version.
      let image: string;
      try {
        image = realpathSync(nativeBin);
      } catch {
        throw new GateError('OpenCode managed launch cannot read the owned executable image');
      }
      record.nativeCommand = {
        executable: recordVersion(image),
        argv: [...plan.argv],
        nativeEnvironment: {
          XDG_DATA_HOME: nativeDataHome,
          OPENCODE_DB: nativeDatabase,
          ...(runEnv.OPENCODE_SIMULATE !== undefined ? { OPENCODE_SIMULATE: runEnv.OPENCODE_SIMULATE } : {}),
        },
      };
      publishRecord(initialVersion);
      await plan.service.beforeStart(file);
    }
    const stagedVersion = plan.service && file ? recordVersion(file) : null;
    plan.liveSeat?.starting();
    child = startHolder(nativeBin, plan.argv, { cwd: plan.cwd ?? cwd, env: runEnv, log });
    const started = await new Promise<Error | null>((resolve) => {
      child!.once('error', resolve);
      child!.once('spawn', () => resolve(null));
    });
    if (started) throw new GateError(`opencode serve did not start: ${started.message}.${launchFailNote}`);
    if (child.pid === undefined) throw new GateError(`opencode serve did not start.${launchFailNote}`);
    record.holderPid = child.pid;
    record.holderProcess = processIdentity(child.pid);
    publishRecord(stagedVersion);
    const holderVersion = plan.service && file ? recordVersion(file) : null;
    const fail: (note: string) => never = (note) => {
      throw new GateError(`${note}.${launchFailNote}`);
    };
    const url = await waitHolderUrl(child.pid, log);
    if (!url) fail('the holder never printed its listening port');
    const password = record.password!;
    if (!(await waitReady(url, password, { timeoutMs: APPEAR_TIMEOUT_MS }))) {
      fail('the holder never answered its session list');
    }
    record.url = url;
    publishRecord(holderVersion);
    const endpointVersion = plan.service && file ? recordVersion(file) : null;
    if (
      plan.service &&
      (!record.holderProcess ||
        processState(record.holderProcess) !== 'alive' ||
        !record.nativeCommand ||
        (await processExecutable(record.holderProcess)) !== record.nativeCommand.executable.file ||
        !sameRecordVersion(record.nativeCommand.executable))
    )
      fail('the owned serve process/image is not current');
    if (plan.service) {
      record.nativeCreationPending = { endpoint: url };
      publishRecord(endpointVersion);
    }
    const creationVersion = plan.service && file ? recordVersion(file) : null;
    const created = resume
      ? await readSessionDetails(url, password, resume.previousRecord.nativeId)
      : await createSession(url, password, plan.holder?.title ?? ref);
    const sessionId = (created?.data as { data?: { id?: string } } | null)?.data?.id ?? null;
    if (created?.status !== 200 || typeof sessionId !== 'string' || !/^\S+$/u.test(sessionId))
      fail(
        `session ${resume ? 'get' : 'create'} answered ${created?.status ?? 'nothing'} without its actual native ID`,
      );
    if (
      !ownsRecord() ||
      (creationVersion && !sameRecordVersion(creationVersion)) ||
      (record.holderProcess && processState(record.holderProcess) !== 'alive')
    )
      fail('the owned session creation record or process changed before publication');
    if (root) {
      if (
        !sessionId ||
        !/^ses_[A-Za-z0-9_-]+$/.test(sessionId) ||
        (resume && sessionId !== resume.previousRecord.nativeId)
      )
        fail('OpenCode did not return the requested session');
      const confirmed = await confirmRootSession(url, password, sessionId!, launchCwd, before);
      record.rootCreated = confirmed.created;
      record.rootDatabase = databaseIdentity(runEnv.OPENCODE_DB!);
      if (
        !record.holderProcess ||
        !(await processHasOpenFile(record.holderProcess, runEnv.OPENCODE_DB!)) ||
        (before && record.rootDatabase !== before.rootDatabase)
      )
        fail('OpenCode server changed the root database');
      record.rootDelivery = confirmed.empty ? 'unsubmitted' : 'accepted';
      if (resume && confirmed.empty) plan.prompt = record.rootPrompt + '\n\nRecovery continuation\n' + plan.prompt;
    }
    const roots = declaredRoots(plan.cwd ?? cwd, [...(plan.roots ?? []), ...(plan.addDirs ?? [])]);
    record.sessionId = sessionId;
    record.roots = roots;
    delete record.nativeCreationPending;
    if (plan.service) {
      record.nativeAdmissionUnknown = {
        harness: 'opencode',
        nativeId: sessionId,
        reason: 'native store/process admission proof is pending',
      };
      publishRecord(creationVersion);
    }
    const proofVersion = plan.service && file ? recordVersion(file) : null;
    if (plan.service) {
      const command = record.nativeCommand!,
        process = record.holderProcess!,
        nativeStore = command.nativeEnvironment.OPENCODE_DB;
      const database = lstatSync(nativeStore);
      if (
        !database.isFile() ||
        database.isSymbolicLink() ||
        (globalThis.process.getuid && database.uid !== globalThis.process.getuid()) ||
        (database.mode & 0o022) !== 0 ||
        realpathSync(nativeStore) !== nativeStore ||
        database.size === 0 ||
        processState(process) !== 'alive' ||
        (await processExecutable(process)) !== command.executable.file ||
        !sameRecordVersion(command.executable) ||
        (proofVersion && !sameRecordVersion(proofVersion))
      ) {
        fail('the actual filesystem database or owned serve generation is unavailable after create');
      }
      record.nativeAdmission = { harness: 'opencode', nativeStore, nativeId: sessionId, process };
      record.nativeAdmissionEvidence = {
        kind: 'opencode-session-api',
        method: resume ? 'session/get' : 'session/create',
        nativeStore,
        nativeId: sessionId,
        process,
        endpoint: url,
        executable: command.executable,
      };
      delete record.nativeAdmissionUnknown;
    } else
      record.nativeAdmissionUnknown = {
        harness: 'opencode',
        nativeId: sessionId,
        reason: 'this launch has no managed native-store publication',
      };
    const refusedReview =
      plan.service && record.modelSelection && typeof reviewLaunchId === 'string' && home && task && address && file;
    if (refusedReview) {
      selectionBeforeAdmission = true;
      record.refusedReviewLaunchId = reviewLaunchId as string;
      record.refusedReviewGrant = { file: plan.service!.credentialFile, serviceHome: runEnv.PROMPTOBUS_SERVICE_HOME };
    }
    publishRecord(proofVersion);
    if (record.modelSelection) {
      selectionBeforeAdmission = Boolean(plan.service);
      if (!(await holderOffersModelVariant(url, password, record.modelSelection))) {
        fail('the OpenCode holder does not offer the requested model/variant');
      }
      const selected = await selectSessionModel(url, password, sessionId, record.modelSelection);
      if (selected.status !== 204) fail(`the OpenCode model/variant selection answered ${selected.status}`);
      if (!(await sessionHasModel(url, password, sessionId, record.modelSelection))) {
        fail('the OpenCode session did not confirm the selected model/variant');
      }
      if (!refusedReview) selectionBeforeAdmission = false;
    }
    if (plan.service) {
      underRecordTask(record, () => {
        if (
          root &&
          (!persist || !ownsRecord() || !isDeepStrictEqual(priorEntry, opencodeRegistry.readSession(ref, env)))
        )
          fail('OpenCode root changed registry owner before publication');
        opencodeRegistry.writeSession(
          { ref, recordPath: file, sessionId, home, task, address, launchId: record.launchId },
          env,
        );
      });
      persist?.(sessionId, 'alive', sessionId);
      published = root;
      await plan.service.realize(sessionId);
      const client = readPrivate(plan.service.credentialFile);
      admitted =
        recordOf(client) &&
        recordOf(client.nativeBinding) &&
        client.nativeBinding.kind === 'opencode' &&
        client.nativeBinding.state === 'bound' &&
        client.nativeBinding.sessionId === sessionId;
      if (!admitted) fail('the exact native grant remains pending; the first prompt was not sent');
      if (refusedReview) {
        delete record.refusedReviewLaunchId;
        delete record.refusedReviewGrant;
        publishRecord();
        selectionBeforeAdmission = false;
      }
      await waitManagedMcp(url, password, plan.managedMcpNames ?? [], () => plan.service!.mcpReady(sessionId));
      delete record.nativeMcpPending;
      publishRecord();
    }
    if (root) {
      if (!record.modelSelection || !(await sessionHasModel(url, password, sessionId, record.modelSelection)))
        fail('OpenCode root model changed before prompt');
      underRecordTask(record, () => {
        const owner = participantOf(readTask(home, task), address);
        if (
          !ownsRecord() ||
          !owner ||
          owner.metadata.nativeLaunchId !== record.launchId ||
          owner.metadata.sessionId !== sessionId ||
          owner.metadata.sessionRecord !== file ||
          !record.holderProcess ||
          processState(record.holderProcess) !== 'alive'
        )
          fail('OpenCode root changed before prompt');
      });
    }
    if (file) startOpenCodeObservation(file, record);
    if (root) {
      record.rootDelivery = 'sending';
      publishRecord();
    }
    const sent = await sendPrompt(url, password, sessionId, plan.prompt!);
    if (sent?.status !== 200) fail(`the first turn answered ${sent?.status ?? 'nothing'}`);
    if (root) {
      record.rootDelivery = 'accepted';
      publishRecord();
    }
    try {
      await settlePermissionAsks({
        url,
        password,
        sessionId,
        roots,
        pollMs: plan.permissionPollMs ?? PERMISSION_POLL_MS,
      });
    } catch (caught) {
      const error = caught as Error;
      if (error instanceof GateError) fail(error.message);
      throw error;
    }
    if (!plan.service) {
      underRecordTask(record, () =>
        opencodeRegistry.writeSession(
          { ref, recordPath: file, sessionId, home, task, address, launchId: record.launchId },
          env,
        ),
      );
      persist?.(sessionId, 'alive', sessionId);
    }
    return {
      output: '',
      session: sessionId,
      seen: { state: 'alive', session: { id: sessionId, sessionId }, ghost: null },
    };
  } catch (caught) {
    const error = caught as Error;
    const owned = { sessionId: record.sessionId, session: record.sessionId };
    return await revokeFailedPointerLaunch(
      plan,
      error,
      owned,
      undo,
      async () => {
        if (root) {
          if (!file || !ownsRecord()) throw new GateError('OpenCode root generation changed during rollback');
          const version = recordVersion(file);
          if (child?.pid)
            await reapHolder(child.pid, {
              identity: record.holderProcess,
              perform: (action) => {
                if (!sameRecordVersion(version) || !ownsRecord())
                  throw new GateError('OpenCode root changed before retirement');
                return action();
              },
            });
          if (!published && before && priorEntry)
            underRecordTask(record, () => {
              const owner = participantOf(readTask(home, task), address);
              const current = opencodeRegistry.readSession(ref, env);
              if (
                !sameRecordVersion(version) ||
                owner?.metadata.launcherPid !== process.pid ||
                owner.metadata.nativeLaunchId !== before.launchId ||
                (current?.launchId !== record.launchId && !isDeepStrictEqual(current, priorEntry))
              )
                throw new GateError('OpenCode root changed during rollback; retained');
              writeJsonAtomic(file, before, { mode: 0o600 });
              opencodeRegistry.writeSession(priorEntry, env);
            });
          return;
        }
        if (
          record.nativeCreationPending ||
          (plan.service && record.sessionId && !admitted && !selectionBeforeAdmission)
        ) {
          throw new GateError(
            `OpenCode native creation/admission is unresolved; retained its primary record and owned holder: ${file}`,
          );
        }
        if (!ownsRecord()) throw new GateError(`OpenCode launch ${ref} changed ownership before cleanup`);
        const retire = file
          ? captureRetirement(ref, file, record, env, undefined, true)
          : (cleanup: () => void) => cleanup();
        undo(owned, 'check');
        if (child?.pid) await reapHolder(child.pid, { identity: record.holderProcess });
        retire(() => {
          undo(owned);
          if (selectionBeforeAdmission && typeof reviewLaunchId === 'string' && home && task && address && file) {
            finishRefusedReview(
              { home, task, address, file },
              record,
              env,
              () => plan.liveSeat?.stopped(),
              () => plan.liveSeat?.stopped(true),
            );
            return;
          }
          if (log) rmSync(log, { force: true });
          opencodeRegistry.dropSession(ref, env);
          if (file) rmSync(file, { force: true });
          discardEmptyChild?.();
        });
        plan.liveSeat?.stopped();
      },
      () => {
        if (!selectionBeforeAdmission || typeof reviewLaunchId !== 'string' || role !== REVIEWER || !file) return;
        underRecordTask(record, () => {
          const intent = readRecordAt<OpenCodeRecord>(file);
          if (
            !ownsRecord() ||
            intent?.refusedReviewLaunchId !== reviewLaunchId ||
            !intent.refusedReviewGrant ||
            intent.refusedReviewGrant.file !== plan.service?.credentialFile ||
            intent.sessionId !== record.sessionId
          )
            throw new GateError(`OpenCode refused review has no durable cleanup intent; retained: ${file}`);
          record.refusedReviewLaunchId = intent.refusedReviewLaunchId;
          record.refusedReviewGrant = intent.refusedReviewGrant;
        });
      },
    );
  } finally {
    if (file && record.nativeMcpPending) {
      try {
        underRecordTask(record, () => {
          if (ownsRecord()) writeJsonAtomic(bindingReleaseFile(file), { launchId: record.launchId }, { mode: 0o600 });
        });
      } catch {
        warn(`Could not release the OpenCode MCP launch guard for ${ref}; retry retirement after the launcher exits`);
      }
    }
  }
}

// The holder prints its port on stdout; `--port 0` lets it choose. A missing line after the
// ceiling is a failed lift, not a slow one.
async function waitHolderUrl(pid: number, log: string | null, { timeoutMs = APPEAR_TIMEOUT_MS, stepMs = 200 } = {}) {
  const edge = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return null;
    try {
      const port = portOfLog(log ? readFileSync(log, 'utf8') : '');
      if (port) return holderUrl(port);
    } catch {
      /* log not written yet */
    }
    if (Date.now() >= edge) return null;
    await new Promise((r) => {
      setTimeout(r, stepMs);
    });
  }
}

// Snapshot state, ref-only: the registry names the record. No entry — null, unknown is not
// death. Synchronous: the warden calls it on its beat, so the list call is one subprocess.
function inspect(ref: string): SessionView | null {
  const entry = opencodeRegistry.readSession(ref);
  const record = entry?.recordPath ? readRecordAt<OpenCodeRecord>(entry.recordPath) : null;
  if (!record?.holderPid) return null;
  if (!pidAlive(record.holderPid!)) {
    return { state: 'gone', busy: false, stall: null, id: record.sessionId ?? null, note: 'holder process is gone' };
  }
  if (!record.url || !record.sessionId || record.nativeMcpPending) {
    return {
      state: 'alive',
      busy: true,
      stall: null,
      id: record.sessionId ?? null,
      note: 'holder up, lift in progress',
    };
  }
  const list = listSessionsSync(record);
  if (list === null) {
    return { state: 'unknown', busy: false, stall: null, id: record.sessionId!, note: PHRASES.unreadable };
  }
  return viewOf(record, list, remainingPermissionAsks(record));
}

/** Pending asks after declared-root replies. Null when the permission route cannot be read. */
export function remainingPermissionAsks(record: OpenCodeRecord, runFn = run): PermissionAsk[] | null {
  const read = () => {
    const res = holderRequestSync(
      record.url!,
      record.password!,
      'GET',
      `/api/session/${record.sessionId}/permission`,
      undefined,
      runFn,
    );
    if (res?.status !== 200) return null;
    return parsePermissionList(res.data);
  };
  const first = read();
  if (!Array.isArray(first)) return null;
  const roots = Array.isArray(record.roots) && record.roots.length ? record.roots : declaredRoots(record.cwd);
  const answerable = first.filter(
    (ask) => coveredExternalDirectory(ask, roots) && typeof ask.id === 'string' && ask.id,
  );
  if (!answerable.length) return first;
  let repliedAll = true;
  for (const ask of answerable) {
    const replied = holderRequestSync(
      record.url!,
      record.password!,
      'POST',
      `/api/session/${record.sessionId}/permission/${ask.id}/reply`,
      { decision: 'once' },
      runFn,
    );
    if (replied?.status !== 200 && replied?.status !== 204) repliedAll = false;
  }
  const again = read();
  if (Array.isArray(again)) return again;
  return repliedAll ? null : first;
}

export function listSessionsSync(record: OpenCodeRecord, runFn = run) {
  const r = runFn(opencodeBin(), apiArgv(record), {
    cwd: record.cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: record.password! },
  });
  if (r.error || r.status !== 0) return null;
  return parseSessionList(r.stdout);
}

/** The argv reading the holder session list: one local subprocess per heartbeat. */
export function apiArgv(record: OpenCodeRecord) {
  return ['api', '--server', record.url!, 'session.list'];
}

/** The `{data:[...]}` envelope off the list call, or null when it does not parse. */
export function parseSessionList(text: unknown): unknown[] | null {
  try {
    const doc: { data?: unknown } | null = JSON.parse(String(text ?? ''));
    return Array.isArray(doc?.data) ? doc.data : null;
  } catch {
    return null;
  }
}

/** The snapshot view off a list the holder answered. A pending ask is not a model call. */
export function viewOf(
  record: OpenCodeRecord,
  list: readonly unknown[] | null | undefined,
  asks: PermissionAsk[] | null | undefined = undefined,
): SessionView {
  const hit = (list ?? []).find((raw) => (raw as { id?: unknown } | null)?.id === record.sessionId);
  if (!hit) {
    return { state: 'gone', busy: false, stall: null, id: record.sessionId!, note: 'session left the holder list' };
  }
  if (asks === null) {
    return { state: 'alive', busy: true, stall: null, id: record.sessionId!, note: 'permission list unreadable' };
  }
  if (Array.isArray(asks) && asks.length) {
    return { state: 'alive', busy: true, stall: null, id: record.sessionId!, note: pendingPermissionNote(asks) };
  }
  const busy = !(hit as Pick<OpenCodeSession, 'time'>)?.time?.idle;
  return { state: 'alive', busy, stall: null, id: record.sessionId!, note: busy ? 'turn running' : 'idle' };
}

// What is said about lift after success. The holder log carries the port; the session id names
// the turn to watch.
function saidLiftoff({ output, session }: Pick<LibSpawnResult, 'output' | 'session'>) {
  if (output) info(output);
  if (session) info(`opencode session ${session} on its holder — watch it with the record beside the task`);
}

async function stopOwnedServer(
  record: OpenCodeRecord,
  file: string,
  retire: ReturnType<typeof captureRetirement>,
  operation: 'bound' | 'stop' | 'sweep',
) {
  const selected = operation === 'bound';
  const managedRoot = record.home && record.task && file === rootFile(record.home, record.task);
  const perform: HolderActionFence | undefined =
    selected || managedRoot ? (action) => retire(action, false)! : undefined;
  if (record.rootDatabase && !managedRoot) throw new GateError('OpenCode root changed its primary record path');
  const active = managedRoot && record.holderProcess && processState(record.holderProcess);
  if (
    managedRoot &&
    (!record.rootDatabase ||
      !record.url ||
      !record.sessionId ||
      !record.password ||
      !record.nativeAdmission ||
      record.nativeAdmission.nativeStore !== path.join(path.dirname(file), 'history.db') ||
      !isDeepStrictEqual(record.nativeAdmission.process, record.holderProcess) ||
      record.nativeAdmission.nativeId !== record.sessionId ||
      record.nativeAdmissionEvidence?.endpoint !== record.url ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(record.url) ||
      record.rootDatabase !== databaseIdentity(record.nativeAdmission.nativeStore) ||
      (active === 'alive' && !(await processHasOpenFile(record.holderProcess!, record.nativeAdmission.nativeStore))))
  )
    throw new GateError('OpenCode root server or history changed before Stop');
  if (managedRoot && active !== 'alive' && active !== 'dead')
    throw new GateError('OpenCode root server identity is unknown');
  if (managedRoot && active === 'dead' && operation !== 'sweep')
    throw new GateError('OpenCode root holder is already dead without a confirmed Stop; use abandon');
  let publish;
  if (record.url && record.sessionId && (!managedRoot || active === 'alive')) {
    if (selected) retire();
    if (managedRoot) {
      publish = await deleteOpenCodeRoot(
        {
          home: record.home!,
          task: record.task!,
          address: record.address!,
          ref: record.ref!,
          nativeId: record.sessionId,
          cwd: record.cwd!,
          env: process.env,
        },
        record.password!,
        perform!,
        () => finishOpenCodeObservation(record, perform),
      );
    } else {
      await finishOpenCodeObservation(record, perform);
      const remove = () => deleteSession(record.url!, record.password!, record.sessionId!);
      const deletion = perform ? perform(remove) : remove();
      try {
        await deletion;
      } catch {
        /* holder already gone; the reap below is the cleanup */
      }
    }
  }
  if (selected) retire();
  await reapHolder(record.holderPid!, { identity: record.holderProcess, perform });
  return publish;
}

// Stop a session, ref-only. Idempotent: no entry is an outcome with its own words. The session
// is deleted first — the holder is its server, and after the reap no delete would reach it.
export async function stopOpenCodeSession(
  ref: string,
  selected?: {
    home: string;
    task: string;
    address: string;
    launchId?: string | null;
    sessionId?: unknown;
    verify: () => void;
  },
): Promise<StopResult> {
  selected?.verify();
  const entry = opencodeRegistry.readSession(ref);
  const record = entry?.recordPath ? readRecordAt<OpenCodeRecord>(entry.recordPath) : null;
  if (selected) {
    const matches = (scope: OpenCodeEntry | OpenCodeRecord) =>
      scope.ref === ref &&
      scope.home &&
      canonicalPath(scope.home) === selected.home &&
      scope.task === selected.task &&
      scope.address === selected.address &&
      (!selected.launchId || scope.launchId === selected.launchId) &&
      (selected.sessionId == null || scope.sessionId === selected.sessionId);
    if ((entry && !matches(entry)) || (record && !matches(record)))
      throw new GateError(`OpenCode Stop selected another launch at ${ref}; retained`);
  }
  if (!record) {
    if (entry) {
      const version = recordVersion(opencodeRegistry.sessionFile(ref));
      underRecordTask(entry, () => {
        selected?.verify();
        if (
          !sameRecordVersion(version) ||
          !isDeepStrictEqual(opencodeRegistry.readSession(ref), entry) ||
          (entry.recordPath && existsSync(entry.recordPath))
        )
          throw new GateError(`OpenCode launch ${ref} changed before empty retirement`);
        opencodeRegistry.dropSession(ref);
      });
    }
    return { ok: true, stopped: false, note: `no opencode session record for «${ref}»` };
  }
  const retire = captureRetirement(ref, entry!.recordPath!, record, process.env, undefined, false, selected?.verify);
  const publish = await stopOwnedServer(record, entry!.recordPath!, retire, selected ? 'bound' : 'stop');
  retire(() => {
    publish?.();
    if (record.home && record.task && record.address && record.sessionId && taskExists(record.home, record.task)) {
      const task = readTask(record.home, record.task);
      const p = participantOf(task, record.address);
      if (
        p?.harness === OPENCODE &&
        p.sessionRef === ref &&
        p.metadata.sessionId === record.sessionId &&
        p.metadata.reviewLaunchId &&
        (!p.metadata.sessionRecord || p.metadata.sessionRecord === entry!.recordPath)
      ) {
        const stopped = {
          ...p,
          metadata: {
            ...p.metadata,
            openCodeReviewStop: { launchId: p.metadata.reviewLaunchId, sessionId: record.sessionId },
          },
        };
        writeTask(
          record.home,
          { ...task, participants: task.participants.map((actor) => (actor.id === p.id ? stopped : actor)) },
          () => new Date(),
        );
      }
    }
    if (record.log) rmSync(record.log, { force: true });
    opencodeRegistry.dropSession(ref);
    if (entry!.recordPath) rmSync(entry!.recordPath, { force: true });
  });
  return { ok: true, stopped: true, note: `session ${record.sessionId} stopped` };
}

// Sweep only this participant's harness state; done walks a closed task participant by participant.
// The task and address must both match before a holder, record, log or registry entry is removed.
export async function sweepParticipant(
  participant: Participant,
  taskId: string,
  env = process.env,
  context?: { home: string; task: string; taskLocked?: true },
) {
  const address = addressOf(participant);
  if (!address || !taskId) return { swept: 0 };
  const scope = context ? { home: canonicalPath(context.home), task: context.task } : null;
  if (scope && scope.task !== taskId) throw new GateError('OpenCode cleanup context names a different task');
  const taskLocked = context?.taskLocked ? scope! : undefined;
  const records = opencodeRegistry.registrySessions(env).filter((r) => r?.task === taskId && r?.address === address);
  if (!records.length) {
    if (!scope)
      throw new GateError(
        `OpenCode cleanup cannot prove the owned primary record absent without its task scope: ${participant.sessionRef}`,
      );
    return underRecordTask(
      scope,
      () => {
        const current = participantOf(readTask(scope.home, taskId), address);
        if (
          !current ||
          current.harness !== OPENCODE ||
          current.sessionRef !== participant.sessionRef ||
          current.metadata.sessionId !== participant.metadata.sessionId ||
          current.metadata.sessionRecord !== participant.metadata.sessionRecord ||
          current.metadata.nativeLaunchId !== participant.metadata.nativeLaunchId
        ) {
          throw new GateError(
            `OpenCode cleanup selected participant changed before proving absence: ${participant.sessionRef}`,
          );
        }
        const primary = safeRecordPath(scope.home, taskId, address, participant.sessionRef ?? null);
        if (!primary)
          throw new GateError(`OpenCode cleanup has no exact owned primary path: ${participant.sessionRef}`);
        const selected = participant.sessionRef ? opencodeRegistry.sessionFile(participant.sessionRef, env) : null;
        for (const file of new Set([selected, primary, participant.metadata.sessionRecord].filter(Boolean))) {
          try {
            lstatSync(file as string);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw new GateError(`OpenCode cleanup cannot read its selected record; cleanup is unknown: ${file}`);
          }
          throw new GateError(
            `OpenCode cleanup has a selected record without a matching registry entry; retained: ${file}`,
          );
        }
        return { swept: 0 };
      },
      taskLocked,
    );
  }
  let swept = 0;
  for (const r of records) {
    const record = r.recordPath ? readRecordAt<OpenCodeRecord>(r.recordPath) : null;
    if (!record || !r.recordPath)
      throw new GateError(`OpenCode launch ${r.ref} has no readable owned record; cleanup is unknown: ${r.recordPath}`);
    if (scope && (!record.home || canonicalPath(record.home) !== scope.home || record.task !== scope.task)) {
      throw new GateError(`OpenCode launch ${r.ref} belongs to another task scope; retained: ${r.recordPath}`);
    }
    if (
      participant.sessionRef !== r.ref ||
      participant.metadata.sessionId !== record.sessionId ||
      record.launchId !== r.launchId ||
      record.sessionId !== r.sessionId
    ) {
      throw new GateError(
        `OpenCode launch ${r.ref} changed its selected native identity before cleanup: ${r.recordPath}`,
      );
    }
    const retire = captureRetirement(r.ref, r.recordPath, record, env, taskLocked);
    await stopOwnedServer(record, r.recordPath, retire, 'sweep');
    retire(() => {
      if (r.recordPath) rmSync(`${r.recordPath}.holder.log`, { force: true });
      opencodeRegistry.dropSession(r.ref, env);
      if (r.recordPath) rmSync(r.recordPath, { force: true });
    });
    swept += 1;
  }
  return { swept };
}

/** Contact point of an opencode participant: the session-record path. The record holds url,
 * password and session id behind mode 0600 — no secret travels the journal. */
export function registerWake(
  home: string,
  task: string,
  addr: string,
  env = process.env,
  session: string | null = null,
  origin?: 'join',
) {
  try {
    const file = String(env?.[SESSION_RECORD_VAR] ?? '').trim();
    if (!file) return null;
    if (origin === 'join' && !path.isAbsolute(file)) return false;
    const record = readRecordAt<OpenCodeRecord>(file);
    const at = wakeAddressOf(home, task, addr);
    const who =
      origin === 'join'
        ? record && joinWakeSession(home, { task, address: addr }, at, session, record, record.sessionId, file)
        : (session ?? record?.sessionId ?? null);
    if (origin === 'join' && !who) return false;
    if (!who || (origin !== 'join' && record?.sessionId && record.sessionId !== who)) return null;
    const held = foreignSession(home, task, addr, who);
    if (held) {
      sayForeignWrite(home, task, addr, held, who, 'contact-point handoff');
      return false;
    }
    return writeDriverWake(home, at.task, at.address, OPENCODE, env, { socket: file, token: null, session: who });
  } catch {
    return origin === 'join' ? false : null;
  }
}

/** Channel smoke: the holder process is up and the record names a session. It answers no
 * turn state — an optimistic smoke for doctor/integration; `activate` is the real gate. */
export function checkWake(env = process.env) {
  const file = String(env?.[SESSION_RECORD_VAR] ?? '').trim();
  if (!file)
    return { endpoint: null, ok: false, error: `${SESSION_RECORD_VAR} is empty — not an opencode participant session` };
  const record = readRecordAt<OpenCodeRecord>(file);
  if (!record?.url || !record?.sessionId)
    return { endpoint: file, ok: false, error: 'no holder url or session id at this path — lift is not confirmed' };
  if (!pidAlive(record.holderPid!)) return { endpoint: file, ok: false, error: 'holder process is gone' };
  return { endpoint: file, ok: true, error: null };
}

export function renderNotification(n: Notification) {
  return commonOrderBody(n.task, n.address, n.unread, n.messages ?? [], {
    fetchLine: `Fetch the mailbox with \`${PHRASES.tool(PROMPTOBUS_SERVER, 'promptobus_mailbox')}\`: only that tool marks messages read. `,
  });
}

/** Wake a participant with a follow-up turn on its session. An idle session takes the text; a
 * running turn refuses honestly, and the warden falls back to self-wake and retries. */
export async function activate(target: ActivationTarget, notification: Notification) {
  const file = target?.endpoint?.socket?.trim();
  if (!file) return { ok: false, error: 'the participant record has no contact point — nothing to wake' };
  const record = readRecordAt<OpenCodeRecord>(file);
  if (!record?.url || !record?.sessionId) {
    return { ok: false, error: 'no holder url or session id at the contact point' };
  }
  if (!pidAlive(record.holderPid!)) return { ok: false, error: 'holder process is gone — lift the participant again' };
  if (record.nativeMcpPending)
    return { ok: false, error: 'the launch is not ready; the message waits for the first turn' };
  let messages;
  try {
    messages = await readMessages(record.url!, record.password!, record.sessionId!, 3);
  } catch (caught) {
    const error = caught as Error;
    return { ok: false, error: `the preceding turn state could not be read: ${error.message}` };
  }
  const items = Array.isArray(messages?.data) ? messages.data : (messages?.data as { data?: unknown } | null)?.data;
  if (messages?.status !== 200 || !Array.isArray(items) || !items.length || typeof items[0]?.type !== 'string') {
    return { ok: false, error: 'the preceding turn state is unreadable — the message waits for proven idle' };
  }
  if (idleOutcome(items) === null) {
    return { ok: false, error: 'a turn is running — the message waits for its idle' };
  }
  if (record.modelSelection) {
    try {
      if (!(await sessionHasModel(record.url, record.password!, record.sessionId, record.modelSelection))) {
        return { ok: false, error: 'the OpenCode session changed its selected model/variant — lift it again' };
      }
    } catch {
      return { ok: false, error: 'the OpenCode session model/variant is unreadable — no follow-up was sent' };
    }
  }
  const sent = await sendPrompt(record.url!, record.password!, record.sessionId!, renderNotification(notification));
  if (sent?.status !== 200) return { ok: false, error: `the follow-up turn answered ${sent?.status ?? 'nothing'}` };
  try {
    await settlePermissionAsks({
      url: record.url,
      password: record.password!,
      sessionId: record.sessionId!,
      roots: Array.isArray(record.roots) && record.roots.length ? record.roots : declaredRoots(record.cwd),
      pollMs: 0,
    });
  } catch (caught) {
    const error = caught as Error;
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

/** Recovery instructions for a holder-backed session; no interactive attach is advertised. */
function stallRoute({ kind, reviewCommand }: Pick<LibStall, 'kind' | 'reviewCommand'>) {
  if (kind === 'gone' || kind === 'stale') {
    return (
      'the holder or its session is gone — nobody to wake. Work delivered — a normal end; ' +
      (reviewCommand
        ? `otherwise repeat the lift: ${reviewCommand}`
        : 'otherwise repeat the original lift with --harness opencode')
    );
  }
  if (kind === 'wake-taken') {
    return (
      'the session is alive, but another session holds its contact point. Check the session record ' +
      `and ${PHRASES.logs()}; the bound session restores its contact point on its next bus call`
    );
  }
  return (
    `inspect the session record and ${PHRASES.logs()}. A follow-up prompt runs when the session ` +
    'is idle; a running turn holds queued mail until it ends'
  );
}

/** OpenCode driver — worker, reviewer and approver lifts through a per-participant holder. */
export const opencodeDriver: LibDriver = {
  reporterQuestion: askOpenCodeReporter,
  reporterTool: (name) => 'promptobus_' + name,
  validateReporterModel(model) {
    if (typeof model !== 'string' || !/^[^\s/#]+\/[^\s#]+$/u.test(model))
      throw new GateError('OpenCode reporter requires --model provider/model or an eligible routed provider/model');
  },
  validateReporterTool(bin, env, cwd) {
    const executable = openCodeLaunchExecutable(bin, env, cwd);
    const version = executable && run(executable, ['--version'], { env, cwd, encoding: 'utf8', timeout: 2000 });
    if (!version || version.status !== 0 || openCodeVersionLabel(String(version.stdout)) !== '2.3.2')
      throw new GateError('OpenCode reporter isolation requires version 2.3.2');
  },
  id: OPENCODE,
  managedRoot: openCodeRoot(prepare, opencodeRegistry.sessionFile),
  prepareRootLaunch: prepareOpenCodeRoot,
  capabilities: {
    spawn: true,
    attach: false,
    activation: 'push',
    inspect: true,
    stop: true,
    denyTools: true,
    mcpDenyTools: true,
    systemPrompt: true,
    sessionList: true,
    enter: true,
    workerLift: true,
    reviewerLift: true,
    teamleadLift: true,
    reporterLift: true,
    approverLift: true,
    launchReservation: false,
    managedHttp: true,
  },
  options: {
    tool: OPENCODE,
    effortLevels: EFFORT_LEVELS,
    permissionModes: PERMISSION_MODES,
    defaultPermissionMode: DEFAULT_PERMISSION_MODE,
    defaultModel: DEFAULT_MODEL,
    provenVersion: OPENCODE_PROVEN_VERSION,
    denyTools: REVIEWER_DENY,
    knockChannel: 'http',
    identityVar: null,
    mcpIdentity: { recordVar: SESSION_RECORD_VAR, idField: 'sessionId' },
    nativeBindingField: 'sessionId',
    managedBindingMode: 'api',
    envDrop: SESSION_ENV_DROP,
    launchDirs: [],
    selectedContext: true,
    teamleadGuardScope: 'root',
  },
  phrases: PHRASES,
  availability: opencodeAvailability(),
  dryRunGuardLines: ({ mcpConfigPath }) => [
    `opencode config: ${mcpConfigPath} · no loop-guard hook: scope is prompt rules plus the permission map`,
  ],
  reuseSelection: ({ reuse, rebind, address, model, effort, recordedModel, recordedEffort }) => {
    if (reuse && ((model && model !== recordedModel) || (effort && effort !== recordedEffort))) {
      throw new GateError(
        `${address} already has an OpenCode session with a different or unrecorded model/effort — stop it before requesting a new selection`,
      );
    }
    if (!rebind && model == null && effort == null && recordedEffort === 'xhigh' && typeof recordedModel === 'string') {
      return { model: recordedModel, effort: 'xhigh' };
    }
    return undefined;
  },
  prepare,
  replaceMcpServers,
  managedHttpServer: ({ url, tokenVariable }) => ({
    type: 'http',
    url,
    oauth: false as const,
    headers: { Authorization: `Bearer ${'{env:' + tokenVariable + '}'}` },
  }),
  verifyManagedNativeAdmission: async ({ record, nativeId, nativeStore, process: proc, observeCurrentProcess }) => {
    const evidence = record.nativeAdmissionEvidence,
      command = record.nativeCommand;
    const holder = processRecord(record.holderProcess);
    if (!nativeStore || !proc) {
      throw new Error(
        'Managed OpenCode requires its own configured database/serve process and correlated create response',
      );
    }
    const database = lstatSync(nativeStore);
    if (
      !holder ||
      !isDeepStrictEqual(holder, proc) ||
      record.holderPid !== holder.pid ||
      typeof record.url !== 'string' ||
      !recordOf(evidence) ||
      evidence.kind !== 'opencode-session-api' ||
      evidence.method !== (record.nativeAdmissionTransition ? 'session/get' : 'session/create') ||
      (record.nativeAdmissionTransition !== undefined &&
        (!recordOf(record.nativeAdmissionTransition) ||
          record.nativeAdmissionTransition.kind !== 'managed-root-resume' ||
          record.address !== 'orchestrator' ||
          record.rootDatabase !== databaseIdentity(nativeStore))) ||
      evidence.nativeStore !== nativeStore ||
      evidence.nativeId !== nativeId ||
      !isDeepStrictEqual(evidence.process, proc) ||
      evidence.endpoint !== record.url ||
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(record.url) ||
      !recordOf(command) ||
      !recordOf(command.executable) ||
      typeof command.executable.file !== 'string' ||
      typeof command.executable.version !== 'string' ||
      !isDeepStrictEqual(evidence.executable, command.executable) ||
      !sameRecordVersion(command.executable as { file: string; version: string }) ||
      !isDeepStrictEqual(command.argv, ['serve', '--port', '0', '--hostname', '127.0.0.1']) ||
      !recordOf(command.nativeEnvironment) ||
      command.nativeEnvironment.OPENCODE_DB !== nativeStore ||
      command.nativeEnvironment.OPENCODE_SIMULATE ||
      typeof command.nativeEnvironment.XDG_DATA_HOME !== 'string' ||
      !path.isAbsolute(command.nativeEnvironment.XDG_DATA_HOME) ||
      !database.isFile() ||
      database.isSymbolicLink() ||
      (globalThis.process.getuid && database.uid !== globalThis.process.getuid()) ||
      (database.mode & 0o022) !== 0 ||
      database.size === 0 ||
      record.nativeCreationPending !== undefined ||
      (observeCurrentProcess && (await processExecutable(proc)) !== command.executable.file)
    ) {
      throw new Error(
        'Managed OpenCode requires its own configured database/serve process and correlated create response',
      );
    }
  },
  isFreshManagedNativeAdmission: ({ record, nativeStore, process: proc }) =>
    nativeStore !== null &&
    proc !== null &&
    recordOf(record.nativeAdmissionEvidence) &&
    record.nativeAdmissionEvidence.kind === 'opencode-session-api' &&
    record.nativeAdmissionEvidence.method === 'session/create',
  mcpDenyTools,
  spawn,
  saidLiftoff,
  inspect,
  reservationRecordState: (record) => (!record ? 'dead' : record.refusedReviewLaunchId ? 'unknown' : undefined),
  prepareReviewRecoveryLocked: prepareRefusedOpenCodeReviewRecoveryLocked,
  reviewStop: (p) => p.metadata.openCodeReviewStop as import('../dist/index.js').ReviewStop | undefined,
  stopBound(ref, selection) {
    if (selection.inactive && !(selection.reviewLaunchId && selection.sessionId))
      return { ok: true, stopped: false, note: 'no live session' };
    return stopOpenCodeSession(ref, selection);
  },
  stop: (ref) => stopOpenCodeSession(ref),
  sweepParticipant,
  activate,
  renderNotification,
  registerWake,
  checkWake,
  stallRoute,
  sayForeignWrite,
  sessionEnv,
  optionRefusal,
  shadowedUserServers,
};

scopedSweeps.set(opencodeDriver, (participant, context) =>
  opencodeDriver.sweepParticipant?.(participant, context.task, undefined, context),
);
