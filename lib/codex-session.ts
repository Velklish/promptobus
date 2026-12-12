import { createHash } from 'node:crypto';
import { bufferObservation, openObservedSession, UnsupportedObservation } from './observed-session.js';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { GateError, REVIEWER } from '../dist/index.js';
import { withDirLock } from '../dist/fs/lock.js';
import { CodexRpc } from './codex-rpc.js';
import { createHarnessRegistry } from './harness-registry.js';
import { foreignSession, logWarden, sameStoreHome, writeWake } from './store.js';
import { provenanceFromRecord, provenanceLine } from './provenance.js';
import { createParticipantAuthGuard } from './codex-participant-auth.js';
import { commandReceipts } from './codex-command-receipts.js';
import {
  processIdentity,
  processRecord,
  processState,
  readPrivate,
  recordVersion,
  sameRecordVersion,
  writePrivate,
} from './service-state.js';
import type { ProcessIdentity, RecordVersion } from './service-state.js';

import type { HarnessSessionRecord } from './harness-registry.js';
import type { LibMcpServer } from './driver-runtime.js';
import type { PromptobusHost } from '../dist/index.js';

export interface CodexRateLimits {
  rateLimitReachedType?: string | null;
  primary?: CodexRateLimits | null;
  secondary?: CodexRateLimits | null;
  usedPercent?: unknown;
  resetsAt?: unknown;
  planType?: unknown;
  windowDurationMins?: unknown;
  lengthSec?: unknown;
  credits?: { balance?: unknown; hasCredits?: unknown; unlimited?: unknown } | null;
  spendControlReached?: unknown;
  [key: string]: unknown;
}
export interface CodexPendingRequest {
  id?: unknown;
  method?: string;
  at?: string;
  server?: string | null;
  mode?: string | null;
  kind?: string | null;
}
interface CodexError {
  code?: unknown;
  message?: string;
}
interface CodexTurn {
  id?: string;
  status?: string;
  error?: string | CodexError | null;
  items?: CodexItem[];
}
interface CodexItem {
  type?: string;
  id?: string;
  name?: string;
  input?: string | null;
  arguments?: string;
  output?: unknown;
  call_id?: unknown;
  command?: string;
  cwd?: string;
  processId?: string | null;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
  status?: string;
  error?: unknown;
  server?: string;
  tool?: string;
  content?: { type?: string; text?: string }[];
}
export interface CodexParams extends CodexRateLimits {
  id?: string;
  threadId?: string;
  turn?: CodexTurn;
  type?: string;
  status?: string;
  error?: string | CodexError | null;
  item?: CodexItem;
  run?: { eventName?: unknown; status?: unknown; sourcePath?: unknown };
  requestId?: unknown;
  questions?: { id: string }[];
  networkApprovalContext?: { host?: unknown; protocol?: unknown } | null;
  proposedNetworkPolicyAmendments?: { host?: unknown }[];
  permissions?: { fileSystem?: unknown; network?: { enabled?: unknown } } | null;
  sandbox?: unknown;
  approvalPolicy?: unknown;
  cwd?: unknown;
  fileChanges?: unknown;
  requestedSchema?: { type?: unknown; properties?: unknown } | null;
  _meta?: Record<string, unknown> | null;
  serverName?: unknown;
  environmentId?: unknown;
  server?: unknown;
  mode?: unknown;
  grantRoot?: unknown;
  kind?: unknown;
}
interface CodexResult {
  id?: string;
  turn?: CodexTurn;
  thread?: { id?: string; path?: string; turns?: CodexTurn[] };
  model?: string | null;
  reasoningEffort?: string | null;
  sandbox?: { type?: string; networkAccess?: boolean };
  approvalPolicy?: string | null;
  cwd?: string;
  [key: string]: unknown;
}
interface CodexRpcMessage {
  id?: unknown;
  method: string;
  params?: CodexParams;
  result?: CodexResult;
  error?: CodexError;
}
export interface CodexSessionRecord extends HarnessSessionRecord {
  ref: string;
  bin?: string;
  cwd?: string;
  role?: string;
  prompt?: string;
  name?: string;
  home?: string | null;
  task?: string | null;
  address?: string | null;
  hostName?: unknown;
  codexHome?: string;
  authOwnerHome?: string;
  rpcSocket?: string | null;
  launchId?: string | null;
  threadId?: string | null;
  sandbox?: string;
  approvalPolicy?: string;
  model?: string | null;
  effort?: string | null;
  addDirs?: string[];
  holderPid?: number | null;
  appPid?: number | null;
  state?: string;
  busy?: boolean;
  error?: string | null;
  holderProcess?: ProcessIdentity | null;
  appProcess?: ProcessIdentity | null;
  nativeAdmissionSchema?: 1;
  launcherProcess?: ProcessIdentity | null;
  turns?: number;
  stopping?: boolean;
  stopConfirmed?: boolean;
  stopError?: string | null;
  rawToolReceipts?: boolean;
  commandReceiptFile?: string;
  canonicalSkillsDir?: string | null;
  resumeThreadId?: string | null;
  startedAt?: string;
  mcpPrefix?: string;
  initialPrompt?: string;
  initialAssignmentInjected?: boolean;
  bindBeforeFirstTurn?: boolean;
  rolloutPath?: string | null;
  firstTurnStartedAt?: string;
  firstTurnEndedAt?: string;
  pendingRequests?: CodexPendingRequest[];
  pendingRequest?: CodexPendingRequest | null;
  lastUnknownApproval?: { method: string; at: string; why?: string } | null;
  rateLimits?: CodexRateLimits | null;
  nameSet?: boolean | null;
  methodsCalled?: string[];
  lastEvent?: string | null;
  lastEventAt?: string | null;
  compactionEpoch?: number;
  compactedAt?: string | null;
  currentTurnId?: string | null;
  lastTurn?: { id?: string | null; status?: string | null; at?: string; error?: string };
  nativeAdmission?: { harness: 'codex'; nativeStore: string; nativeId: string; process: ProcessIdentity };
  nativeAdmissionEvidence?: {
    kind: 'codex-thread-api';
    method: 'thread/start' | 'thread/resume';
    nativeStore: string;
    nativeId: string;
    process: ProcessIdentity;
  };
}

interface CodexAdmissionPublication {
  version: RecordVersion;
  launchId: string;
  home: string;
  task: string;
  address: string;
  nativeStore: string;
  nativeId: string;
  process: ProcessIdentity;
  method: 'thread/start' | 'thread/resume';
}

export type ManagedCodexResumeDeath = { kind: 'process-birth'; holder: ProcessIdentity; process: ProcessIdentity };

export function managedCodexResumeBinding(ref: string, record: CodexSessionRecord, env = process.env) {
  if (record.nativeAdmissionSchema !== 1) {
    throw new GateError(
      'Managed Codex resume requires a current-version native binding; start a new session without modifying the retained legacy state',
    );
  }
  const refuse = (): never => {
    throw new GateError('Managed Codex resume has incomplete or live native process proof');
  };
  let lockPid: number | null = null;
  try {
    const lock = JSON.parse(readFileSync(lockFile(ref, env), 'utf8')) as { pid?: unknown };
    if (!Number.isSafeInteger(lock?.pid) || Number(lock.pid) <= 0) refuse();
    lockPid = Number(lock.pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') refuse();
  }
  const holder = processRecord(record.holderProcess),
    app = processRecord(record.appProcess);
  const admission = record.nativeAdmission,
    evidence = record.nativeAdmissionEvidence;
  if (
    !holder ||
    !app ||
    holder.pid === app.pid ||
    holder.pid !== record.holderPid ||
    app.pid !== record.appPid ||
    !admission ||
    admission.harness !== 'codex' ||
    admission.nativeId !== record.threadId ||
    !record.codexHome ||
    admission.nativeStore !== realpathSync(record.codexHome) ||
    !isDeepStrictEqual(admission.process, app) ||
    !evidence ||
    evidence.kind !== 'codex-thread-api' ||
    !['thread/start', 'thread/resume'].includes(evidence.method) ||
    evidence.nativeId !== admission.nativeId ||
    evidence.nativeStore !== admission.nativeStore ||
    !isDeepStrictEqual(evidence.process, app)
  )
    refuse();
  // A reused PID or an unreaped zombie does not keep this captured lifetime alive.
  // The pid-only lock can describe this holder, but cannot prove a foreign lifetime.
  if (lockPid !== null && lockPid !== holder!.pid) refuse();
  return { holder: holder!, process: app! };
}

export function managedCodexResumeDeath(
  ref: string,
  record: CodexSessionRecord,
  env = process.env,
): ManagedCodexResumeDeath {
  const identity = managedCodexResumeBinding(ref, record, env);
  if (processState(identity.holder) !== 'dead' || processState(identity.process) !== 'dead')
    throw new GateError('Managed Codex resume has incomplete or live native process proof');
  return { kind: 'process-birth', ...identity };
}

// Called only while staging the approved successor under the task and session launch locks.
export function retireCodexResumeHolderLock(ref: string, record: CodexSessionRecord, env = process.env) {
  const version = recordVersion(sessionFile(ref, env));
  if (record.ref !== ref || !isDeepStrictEqual(readSession(ref, env), record))
    throw new GateError('Managed Codex resume changed its captured record before holder lock retirement');
  managedCodexResumeDeath(ref, record, env);
  if (!sameRecordVersion(version))
    throw new GateError('Managed Codex resume changed its captured record during holder lock retirement');
  rmSync(lockFile(ref, env), { force: true });
}

export function publishCodexNativeAdmission(ref: string, input: CodexAdmissionPublication, env = process.env) {
  return withSessionLaunch(ref, env, () => {
    if (input.version.file !== sessionFile(ref, env))
      throw new GateError('Codex native provenance names another record');
    const record = readPrivate(input.version.file) as CodexSessionRecord | null;
    if (
      !sameRecordVersion(input.version) ||
      !record ||
      record.ref !== ref ||
      record.launchId !== input.launchId ||
      record.home !== input.home ||
      record.task !== input.task ||
      record.address !== input.address ||
      record.threadId !== input.nativeId ||
      record.appPid !== input.process.pid ||
      !record.codexHome ||
      realpathSync(record.codexHome) !== input.nativeStore ||
      (record.nativeAdmissionSchema === 1 && !isDeepStrictEqual(record.appProcess, input.process)) ||
      processState(input.process) !== 'alive'
    )
      throw new GateError('Codex native provenance no longer owns its exact record and app-server');
    const admission = {
      harness: 'codex' as const,
      nativeStore: input.nativeStore,
      nativeId: input.nativeId,
      process: input.process,
    };
    if (record.nativeAdmission && !isDeepStrictEqual(record.nativeAdmission, admission))
      throw new GateError('Codex native provenance cannot replace its immutable native generation');
    if (!sameRecordVersion(input.version))
      throw new GateError('Codex native provenance record changed before publication');
    writePrivate(input.version.file, {
      ...record,
      codexHome: admission.nativeStore,
      nativeAdmission: admission,
      nativeAdmissionUnknown: undefined,
      nativeAdmissionEvidence: {
        kind: 'codex-thread-api',
        method: input.method,
        nativeStore: admission.nativeStore,
        nativeId: admission.nativeId,
        process: admission.process,
      },
    });
  });
}
export interface CodexHolderResult extends Partial<CodexSessionRecord> {
  ok?: boolean;
  stopped?: boolean;
  attempted?: boolean;
  deferred?: boolean;
  note?: string | null;
  receiptFile?: string;
  threadStatus?: string | { type?: string } | null;
  turnStarted?: boolean;
  activeTurns?: (string | null | undefined)[];
  appClosed?: boolean;
  holderExitRequested?: boolean;
  commandReceiptError?: string | null;
}
interface HolderEnvelope {
  id?: unknown;
  error?: string | CodexError;
  result?: CodexHolderResult;
}
interface HolderRequest {
  id?: unknown;
  op?: string;
  method: string;
  params?: CodexParams;
  timeoutMs?: number;
  launchId?: string;
  deadlineAt?: number;
  deferSelf?: boolean;
  requesterThreadId?: string;
}
interface HolderState {
  threadId: string | null | undefined;
  busy: boolean;
  activeTurns: Set<string | null | undefined>;
  turnStarted: boolean;
  currentTurnId: string | null | undefined;
  threadStatus: string | CodexParams | null;
  rateLimits: CodexRateLimits | null;
  lastUnknownApproval: CodexSessionRecord['lastUnknownApproval'];
  nameSet: boolean | null;
  turns: number;
  methodsCalled: string[];
  lastEvent: string | null;
  lastEventAt: string | null;
  lastTurn?: CodexParams;
  pendingRequests: CodexPendingRequest[];
  pendingRequest: CodexPendingRequest | null;
}
type ConfiguredServers = { ok: false; why: string; names?: never } | { ok: true; names: Set<string>; why?: never };
interface ApprovalDecision {
  allow: boolean;
  why?: string;
  unknown?: boolean;
}

// Codex participant thread registry and app-server holder; the driver and reporter channel
// use its public operations. [03-cli.md § The Codex holder](../docs/reference/03-cli.md#the-codex-holder)

export const SESSION_ENV_VAR = 'PROMPTOBUS_CODEX_SESSION';

// Participant argv. The bypass flag is a GLOBAL option and must precede the subcommand —
// why, and what it does and does not cover, in 03-cli § The Codex holder.
export const PARTICIPANT_ARGV = ['--dangerously-bypass-hook-trust', 'app-server', '--stdio'];

const here = path.dirname(fileURLToPath(import.meta.url));
const HOLD_JS = path.join(here, 'codex-hold.js');

function packageIdentity() {
  try {
    const pkg: { name?: unknown; version?: unknown } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    return {
      name: String(pkg.name ?? 'promptobus') || 'promptobus',
      version: String(pkg.version ?? '0.0.0') || '0.0.0',
    };
  } catch {
    return { name: 'promptobus', version: '0.0.0' };
  }
}

function hostClientInfo(record: CodexSessionRecord | null | undefined, env = process.env) {
  const named = String(record?.hostName ?? env.PROMPTOBUS_HOST_NAME ?? '').trim();
  const ver = String(record?.hostVersion ?? env.PROMPTOBUS_HOST_VERSION ?? '').trim();
  const pkg = packageIdentity();
  return { name: named || pkg.name, version: ver || pkg.version };
}

export function codexInitParams(record: CodexSessionRecord | null | undefined, env = process.env) {
  return {
    clientInfo: hostClientInfo(record, env),
    capabilities: {
      experimentalApi: true,
      optOutNotificationMethods: ['mcpServer/startupStatus/updated'],
    },
  };
}

/** Harness name the registry is keyed by — the same string the driver declares as its id. */
const CODEX_HARNESS = 'codex';

/** Registry of OUR threads and holders. `PROMPTOBUS_CODEX_HOME`, else the host, else a
 * refusal — never a guess under the real home ([harness-home.js](harness-home.js)). */
let dropParticipantHome: (home: string) => unknown = () => false;

const SOCK_MAX = 103;

function lockFile(ref: string, env = process.env): string {
  return path.join(sessionsDir(env), sessionKey(ref) + '.lock');
}

export function socketPath(ref: string, env = process.env, launchId?: string | null): string {
  const refText = String(ref ?? '') + (launchId ? '\0' + launchId : '');
  const name = createHash('sha1').update(refText).digest('hex').slice(0, 12) + '.sock';
  const nested = path.join(sessionsDir(env), name);
  if (Buffer.byteLength(nested) <= SOCK_MAX) return nested;
  const fallback =
    createHash('sha1')
      .update(sessionsDir(env) + '\0' + refText)
      .digest('hex')
      .slice(0, 12) + '.sock';
  return path.join('/tmp', 'pb-cdx-' + fallback);
}

export function selfStopLogFile(ref: string, launchId: string, env = process.env) {
  return path.join(
    sessionsDir(env),
    `${sessionKey(ref)}.self-stop-${createHash('sha256').update(launchId).digest('hex').slice(0, 16)}.log`,
  );
}

export function holderLogFile(ref: string, env = process.env) {
  return path.join(sessionsDir(env), sessionKey(ref) + '.log');
}

const codexRegistry: ReturnType<typeof createHarnessRegistry<CodexSessionRecord>> =
  createHarnessRegistry<CodexSessionRecord>({
    harness: CODEX_HARNESS,
    sidecars: (ref, env) => [lockFile(ref, env), holderLogFile(ref, env)],
    onDrop: (record) => {
      if (record?.codexHome) dropParticipantHome(record.codexHome);
    },
  });

export const codexStateHome = codexRegistry.stateHome;
export const sessionsDir = codexRegistry.sessionsDir;
export const sessionKey = codexRegistry.sessionKey;
export const sessionFile = codexRegistry.sessionFile;
export const readSession = codexRegistry.readSession;
export const writeSession = codexRegistry.writeSession;
export const patchSession = codexRegistry.patchSession;
export const dropSession = codexRegistry.dropSession;
export const registrySessions = codexRegistry.registrySessions;
export const scanSessions = codexRegistry.scanSessions;
export const pidAlive = codexRegistry.pidAlive;

export function findSessionByAddress(home: string, task: string, address: string, env = process.env) {
  return (
    registrySessions(env).find((r) => sameStoreHome(r.home, home) && r.task === task && r.address === address) ?? null
  );
}

// Set by the driver at import: the home is the driver's construct, and importing the driver
// here would close the one-way adapter boundary the gate stands on.
export function bindParticipantHomeRemoval(fn: ((home: string) => unknown) | null) {
  dropParticipantHome = typeof fn === 'function' ? fn : () => false;
}

// Holder preamble budget — the same timeouts that sit on the holdMain requests: five calls
// nearly filled the old 60 s window, and readiness only needs the wait for turn/started.
export const INIT_TIMEOUT_MS = 30_000;
export const MODEL_LIST_TIMEOUT_MS = 15_000;
export const THREAD_START_TIMEOUT_MS = 60_000;
export const NAME_SET_TIMEOUT_MS = 10_000;
export const TURN_STARTED_TIMEOUT_MS = 15_000;

export function turnWaitMs(env = process.env) {
  const named = Number(env.PROMPTOBUS_CODEX_TURN_MS);
  return Number.isFinite(named) && named > 0 ? named : 120_000;
}

export function limitWaitMs(env = process.env) {
  const named = Number(env.PROMPTOBUS_CODEX_LIMIT_MS);
  return Number.isFinite(named) && named > 0 ? named : 3_000;
}

export function preambleMs(env = process.env) {
  return INIT_TIMEOUT_MS + limitWaitMs(env) + MODEL_LIST_TIMEOUT_MS + THREAD_START_TIMEOUT_MS + NAME_SET_TIMEOUT_MS;
}

export function readyMs(env = process.env) {
  const named = Number(env.PROMPTOBUS_CODEX_READY_MS);
  return Number.isFinite(named) && named > 0 ? named : preambleMs(env) + TURN_STARTED_TIMEOUT_MS;
}

/** Live silence budget for a running Codex turn. Cursor's watchdog is the same 180 s. */
export const TURN_IDLE_MS = 180_000;

export function turnIdleMs(env = process.env) {
  const named = Number(env.PROMPTOBUS_CODEX_IDLE_MS);
  return Number.isFinite(named) && named > 0 ? named : TURN_IDLE_MS;
}

/** Error text app-server put on turn/completed. Message only — never a params blob. */
export function turnErrorText(params: CodexParams | null | undefined) {
  const err = params?.error ?? params?.turn?.error;
  if (err == null || err === '') return null;
  if (typeof err === 'string') return err.slice(0, 400);
  if (typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message.slice(0, 400);
  }
  return null;
}

export function turnFailed(status: unknown) {
  return status === 'failed' || status === 'error';
}

/** Drop only the matching server-request id. Number `1` and string `"1"` stay distinct. */
export function outstandingAfterResolved(
  pendingRequests: readonly CodexPendingRequest[] | null | undefined,
  requestId: unknown,
) {
  const list: CodexPendingRequest[] = Array.isArray(pendingRequests) ? pendingRequests : [];
  if (requestId === undefined || requestId === null) return list;
  return list.filter((r) => r?.id !== requestId);
}

export function oldestPending(pendingRequests: readonly CodexPendingRequest[] | null | undefined) {
  const list: CodexPendingRequest[] = Array.isArray(pendingRequests) ? pendingRequests : [];
  return list[0] ?? null;
}

export const STOP_TIMEOUT_MS = 10_000;
export const STOP_STEP_MS = 100;

export function rateLimitReached(snap: CodexRateLimits | null | undefined) {
  if (!snap || typeof snap !== 'object') return false;
  if (snap.rateLimitReachedType) return true;
  const windows = [snap.primary, snap.secondary, snap].filter(Boolean);
  return windows.some((w) => Number(w!.usedPercent) >= 100);
}

export function rateLimitNote(snap: CodexRateLimits | null | undefined) {
  if (!snap) return null;
  const pct = snap.primary?.usedPercent ?? snap.usedPercent;
  const resets = snap.primary?.resetsAt ?? snap.resetsAt;
  const parts = [
    pct != null ? `limit ${pct}%` : null,
    resets ? `resets ${resets}` : null,
    snap.planType ? `plan ${snap.planType}` : null,
    snap.rateLimitReachedType ? `reached (${snap.rateLimitReachedType})` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/** `model/list` rows as names, with the mark app-server puts on hidden ones. Filtering is
 * the caller's: a hidden model a person named is still a model they named (ADR-005). */
export function listedModels(result: unknown) {
  const payload = result as { data?: unknown; models?: unknown } | null | undefined;
  const rows = payload?.data ?? payload?.models ?? result ?? [];
  if (!Array.isArray(rows)) return [];
  return rows.map((raw) => {
    const row = raw as
      | string
      | {
          id?: unknown;
          model?: unknown;
          hidden?: unknown;
          isDefault?: boolean;
          defaultReasoningEffort?: string;
          supportedReasoningEfforts?: { reasoningEffort: string }[];
        }
      | null;
    return typeof row === 'string'
      ? { model: row, hidden: false }
      : {
          model: row?.id ?? row?.model ?? '',
          hidden: row?.hidden === true,
          ...(row?.isDefault === true ? { isDefault: true } : {}),
          ...(Array.isArray(row?.supportedReasoningEfforts)
            ? {
                efforts: row.supportedReasoningEfforts.map((e) => e.reasoningEffort),
                defaultEffort: row.defaultReasoningEffort,
              }
            : {}),
        };
  });
}

// --- lock of one holder on a thread ------------------------------------------------

export function withSessionLaunch<T>(
  ref: string,
  env: NodeJS.ProcessEnv | undefined,
  fn: () => T,
  { waitMs }: { waitMs?: number } = {},
): T {
  const dir = sessionsDir(env);
  if (!existsSync(dir)) return fn();
  return withDirLock(path.join(dir, `${sessionKey(ref)}.transition`), fn, {
    waitMs,
    retryMs: Math.min(20, Math.max(1, waitMs ?? 20)),
    onMissing: () => new GateError(`Codex session ${ref} registry disappeared`),
    onBusy: () => new GateError(`Codex session ${ref} is changing launch ownership`),
  });
}

export function takeHolderLock(ref: string, env = process.env) {
  return withSessionLaunch(ref, env, () => {
    const file = lockFile(ref, env);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      return { ok: true, file };
    } catch {
      let held: { pid?: unknown } | null = null;
      try {
        held = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        held = null;
      }
      if (held && pidAlive(Number(held.pid))) {
        return { ok: false, file, error: `thread is already held by process ${held.pid}` };
      }
      rmSync(file, { force: true });
      try {
        writeFileSync(file, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, {
          flag: 'wx',
          mode: 0o600,
        });
        return { ok: true, file };
      } catch {
        return { ok: false, file, error: `holder lock cannot be taken: ${file}` };
      }
    }
  });
}

export function dropHolderLock(ref: string, env = process.env) {
  return withSessionLaunch(ref, env, () => {
    if (holderLockPid(ref, env) === process.pid) rmSync(lockFile(ref, env), { force: true });
  });
}

// --- holder client -------------------------------------------------------------

export function sendHolder(sock: string, obj: unknown, timeoutMs = 30_000, dispatch = (send: () => void) => send()) {
  return new Promise<HolderEnvelope>((resolve, reject) => {
    const client = net.connect(sock);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`the holder did not reply in ${timeoutMs} ms`));
    }, timeoutMs);
    client.setEncoding('utf8');
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    client.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf.slice(0, nl)));
      } catch (caught) {
        const err = caught as NodeJS.ErrnoException;
        reject(err);
      }
      client.end();
    });
    client.on('connect', () => {
      try {
        dispatch(() => client.write(`${JSON.stringify(obj)}\n`));
      } catch (error) {
        clearTimeout(timer);
        client.destroy();
        reject(error);
      }
    });
  });
}

export async function holderAsk<T = CodexHolderResult>(
  ref: string,
  op: string,
  extra: Record<string, unknown> = {},
  env = process.env,
  timeoutMs = 30_000,
): Promise<T> {
  const rec = readSession(ref, env);
  const sock = rec?.rpcSocket;
  if (!sock) throw new Error('the session has no holder socket');
  const id = `${process.pid}-${Date.now()}`;
  const ans = await sendHolder(sock, { id, op, ...extra }, timeoutMs);
  if (ans?.error)
    throw new Error(typeof ans.error === 'string' ? ans.error : (ans.error.message ?? JSON.stringify(ans.error)));
  return (ans?.result ?? ans) as T;
}

export function holderAlive(ref: string, env = process.env) {
  const rec = readSession(ref, env);
  return !!(rec?.holderPid && pidAlive(rec.holderPid)) || pidAlive(holderLockPid(ref, env));
}

function holderLockPid(ref: string, env: NodeJS.ProcessEnv) {
  try {
    return Number((JSON.parse(readFileSync(lockFile(ref, env), 'utf8')) as { pid?: unknown }).pid);
  } catch {
    return null;
  }
}

export function holderLockState(ref: string, env = process.env): 'alive' | 'dead' | 'unknown' {
  try {
    const lock: unknown = JSON.parse(readFileSync(lockFile(ref, env), 'utf8'));
    const pid = (lock as { pid?: unknown } | null)?.pid;
    if (!Number.isSafeInteger(pid) || Number(pid) <= 0) return 'unknown';
    return pidAlive(pid as number) ? 'alive' : 'dead';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'dead' : 'unknown';
  }
}

export function startHolder(ref: string, expectedLaunch: string, env = process.env) {
  const file = sessionFile(ref, env);
  if (typeof expectedLaunch !== 'string' || !expectedLaunch.trim())
    throw new Error('Codex holder requires a launch identity');
  if (readSession(ref, env)?.launchId !== expectedLaunch)
    throw new Error('Codex holder launch identity changed before spawn');
  const child = spawn(process.execPath, [HOLD_JS, file, expectedLaunch], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, PROMPTOBUS_CODEX_HOME: codexStateHome(env) },
  });
  child.unref();
  traceHolder(env, `${child.pid}\t${file}`);
  return child;
}

/** How often the holder asks whether its session still exists — chosen against what it
 * reaps: a run directory removed at the end of a suite run. */
const RECORD_WATCH_MS = 5_000;

// Holder-start trace for the suite, read at the TAIL of a run: a holder may live during one,
// what is forbidden is one alive after it. Pid AND session file — a pid alone is reused.
function traceHolder(env: NodeJS.ProcessEnv, line: string) {
  const file = env?.PROMPTOBUS_HOLDER_TRACE;
  if (!file) return;
  try {
    appendFileSync(file, `${line}\n`);
  } catch {
    // Suite diagnostics: a write refusal is no reason to fail a participant lift.
  }
}

export async function waitReady(
  ref: string,
  env = process.env,
  timeoutMs = readyMs(env),
  readyState = 'alive',
  expectedLaunchId?: string,
) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const rec = readSession(ref, env);
    if (expectedLaunchId && rec?.launchId !== expectedLaunchId)
      return { ok: false, error: 'Codex launch identity changed while waiting for ' + readyState, record: rec };
    if (rec?.error) return { ok: false, error: rec.error, record: rec };
    if (rec?.state === readyState && rec.threadId) return { ok: true, record: rec };
    await new Promise((r) => {
      setTimeout(r, 50);
    });
  }
  const rec = readSession(ref, env);
  return {
    ok: false,
    error: rec?.error ?? `the holder did not confirm lift in ${timeoutMs} ms`,
    record: rec,
    log: tailLog(ref, env),
  };
}

export function tailLog(ref: string, env = process.env, n = 20) {
  try {
    return readFileSync(holderLogFile(ref, env), 'utf8').trim().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}

/** Stop the holder of `ref`: ask `shutdown` (bounded by `timeoutMs`, the ask also at most 5 s),
 *  then confirm its exit. A declined or unreadable native Stop retains the owned record. */
export async function reapHolder(ref: string, env = process.env, timeoutMs = STOP_TIMEOUT_MS) {
  const record = readSession(ref, env);
  if (!record) return;
  const ownsLaunch = () => readSession(ref, env)?.launchId === record.launchId;
  if (holderAlive(ref, env)) {
    if (!ownsLaunch()) throw new GateError(`Codex launch ${ref} changed before cleanup`);
    const stopped = await holderAsk(ref, 'shutdown', { launchId: record.launchId }, env, Math.min(5_000, timeoutMs));
    if (!stopped.ok || !stopped.stopped) {
      throw new GateError(`Codex launch ${ref} did not confirm native cleanup: ${stopped.note ?? 'shutdown refused'}`);
    }
    if (!(await waitStopped(ref, env, timeoutMs))) throw new GateError(`Codex holder ${ref} did not confirm exit`);
  }
  if (!ownsLaunch() || pidAlive(record.appPid))
    throw new GateError(`Codex launch ${ref} has unknown cleanup ownership or app-server exit`);
}

async function waitStopped(ref: string, env = process.env, timeoutMs = STOP_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!holderAlive(ref, env)) return true;
    await new Promise((r) => {
      setTimeout(r, STOP_STEP_MS);
    });
  }
  return !holderAlive(ref, env);
}

// --- contact point ----------------------------------------------------------------

export function writeParticipantWake(record: Partial<CodexSessionRecord>) {
  if (!record?.home || !record?.task || !record?.address || !record?.rpcSocket) return null;
  const session = record.threadId ?? null;
  if (session) {
    const held = foreignSession(record.home, record.task, record.address, session);
    if (held) return null;
  }
  const turns = Number(record.turns) || 0;
  return writeWake(record.home, record.task, record.address, {
    socket: `${record.rpcSocket}#${turns}`,
    token: null,
    session,
  });
}

// --- holder --------------------------------------------------------------------

const APPROVE: Record<string, { ok: object; no: object }> = {
  execCommandApproval: {
    ok: { decision: 'approved' },
    no: { decision: { denied: { rejection: 'approval denied' } } },
  },
  applyPatchApproval: {
    ok: { decision: 'approved' },
    no: { decision: { denied: { rejection: 'approval denied' } } },
  },
  'item/commandExecution/requestApproval': { ok: { decision: 'accept' }, no: { decision: 'decline' } },
  'item/fileChange/requestApproval': { ok: { decision: 'accept' }, no: { decision: 'decline' } },
  'item/permissions/requestApproval': {
    ok: { permissions: {}, scope: 'turn' },
    no: { permissions: {}, scope: 'turn' },
  },
  'mcpServer/elicitation/request': { ok: { action: 'accept', content: {} }, no: { action: 'decline' } },
  'item/tool/requestUserInput': { ok: { answers: {} }, no: { answers: {} } },
};

export function approvalReply(method: string, allow: boolean, params: CodexParams = {}) {
  const row = APPROVE[method];
  if (method === 'item/tool/requestUserInput' && allow) {
    const questions = Array.isArray(params?.questions) ? params.questions : [];
    return { answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: [] }])) };
  }
  if (row) return allow ? row.ok : row.no;
  return { __error: { code: -32601, message: `no handler for server request ${method}` } };
}

// `currentTime/read` has no static APPROVE row: its response is computed per request, so
// `decideApproval` recognises it before this table.

function looksLikeConfigRead(method: string) {
  return method === 'config/read';
}

const MUTATION_APPROVALS = new Set([
  'execCommandApproval',
  'applyPatchApproval',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);

// Command approvals that ask to leave the network sandbox. Checked BY FIELD, not by method:
// the legacy pair is the same kind of request, and a later field must not arrive unread.
const COMMAND_APPROVALS = new Set(['execCommandApproval', 'item/commandExecution/requestApproval']);

/** Why a command approval is a network escalation, or `null`. A participant does not leave
 * its sandbox on request, and the plain `decline` applies no amendment either way. */
function networkEscalationWhy(params: CodexParams | null | undefined) {
  const context = params?.networkApprovalContext;
  if (context && typeof context === 'object') {
    const host = context.host == null || context.host === '' ? 'an unnamed host' : String(context.host).slice(0, 200);
    const protocol =
      context.protocol == null || context.protocol === ''
        ? 'an unnamed protocol'
        : String(context.protocol).slice(0, 40);
    return `network egress denied: ${protocol} to ${host}`;
  }
  const amendments = params?.proposedNetworkPolicyAmendments;
  if (Array.isArray(amendments) && amendments.length) {
    const hosts = amendments
      .map((rule) => (rule && typeof rule === 'object' ? String(rule.host ?? '') : ''))
      .filter(Boolean)
      .slice(0, 5)
      .join(', ');
    return `network policy amendment denied${hosts ? `: ${hosts}` : ''}`;
  }
  return null;
}

// Codex config vocabulary is checked only in the named top-level fields: on the measured
// 0.146.0 approval shapes none of them nests these under `item`.
const DANGEROUS_SANDBOX_VALUES = new Set([
  'danger-full-access',
  'dangerously-bypass',
  'dangerously-bypass-approvals',
  'dangerously-bypass-approvals-and-sandbox',
]);

const DANGEROUS_APPROVAL_POLICY_VALUES = new Set(['on-failure', 'never']);

const DANGEROUS_PERMISSION_VALUES = new Set([
  'danger-full-access',
  'dangerously-bypass',
  'dangerously-bypass-approvals',
  'dangerously-bypass-approvals-and-sandbox',
]);

function permissionValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(permissionValues);
  if (value && typeof value === 'object') {
    return [...Object.keys(value), ...Object.values(value).flatMap(permissionValues)];
  }
  return [];
}

function permissionRequestWhy(params: CodexParams | null | undefined) {
  const permissions = params?.permissions;
  const bounded = (value: unknown) => {
    const serialized = String(JSON.stringify(value));
    return serialized.length > 400 ? `${serialized.slice(0, 397)}...` : serialized;
  };
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    return `permission request denied: permissions=${bounded(permissions)}`;
  }
  const profile = permissions;
  const fileSystem = profile.fileSystem ?? null;
  const network = profile.network?.enabled ?? null;
  return `permission request denied: permissions.fileSystem=${bounded(fileSystem)}; permissions.network.enabled=${bounded(network)}`;
}

function asksForEscalatedPermission(params: CodexParams | null | undefined, record: CodexSessionRecord) {
  // Keep this slot list explicit: scanning params wholesale would reopen blob matching.
  const slots = [
    { value: params?.sandbox, denied: DANGEROUS_SANDBOX_VALUES, running: record?.sandbox },
    { value: params?.permissions, denied: DANGEROUS_PERMISSION_VALUES },
    { value: params?.approvalPolicy, denied: DANGEROUS_APPROVAL_POLICY_VALUES, running: record?.approvalPolicy },
  ];
  return slots.some(({ value, denied, running }) =>
    permissionValues(value).some((candidate) => {
      const normalized = String(candidate).toLowerCase();
      if (!denied.has(normalized)) return false;
      if (running != null && normalized === String(running).toLowerCase()) {
        return normalized === 'danger-full-access';
      }
      return true;
    }),
  );
}

function pathsOfApproval(params: CodexParams | null | undefined) {
  const out: string[] = [];
  const add = (p: unknown) => {
    if (p != null && p !== '') out.push(String(p));
  };
  add(params?.cwd);
  const changes = params?.fileChanges;
  if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
    for (const k of Object.keys(changes)) add(k);
  }
  return out;
}

function resolveTarget(raw: unknown, cwd: unknown) {
  const s = String(raw ?? '');
  if (!s) return null;
  if (path.isAbsolute(s)) return s;
  if (!cwd) return null;
  const base = String(cwd);
  return `${base}${base.endsWith('/') || base.endsWith('\\') ? '' : path.sep}${s}`;
}

function absolutePath(value: unknown) {
  const s = String(value ?? '');
  if (!s) return null;
  if (path.isAbsolute(s)) return s;
  const base = process.cwd();
  return `${base}${base.endsWith('/') || base.endsWith('\\') ? '' : path.sep}${s}`;
}

// Not store.js's canonicalPath: that falls back to abs on failure, this gate returns null and
// denies. `realpathSync` keeps the caller's case — measured on macOS APFS with Node 25.2.1.
function containmentPath(value: unknown) {
  const abs = absolutePath(value);
  if (!abs) return null;
  const parsed = path.parse(abs);
  let resolved = parsed.root;
  const pending = abs
    .slice(parsed.root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  const missing: string[] = [];
  let linkCount = 0;
  while (pending.length) {
    const segment = pending.shift()!;
    if (missing.length) {
      if (segment === '.') continue;
      if (segment === '..') {
        missing.pop();
        continue;
      }
      missing.push(segment);
      continue;
    }
    if (segment === '.') continue;
    if (segment === '..') {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, segment);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (caught) {
      const error = caught as NodeJS.ErrnoException;
      if (error.code !== 'ENOENT') return null;
      missing.push(segment);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    if (linkCount >= 64) return null;
    linkCount += 1;
    let target;
    try {
      target = String(readlinkSync(candidate));
    } catch {
      return null;
    }
    if (!target) return null;
    if (path.isAbsolute(target)) {
      const targetParsed = path.parse(target);
      resolved = targetParsed.root;
      pending.unshift(
        ...target
          .slice(targetParsed.root.length)
          .split(/[\\/]+/)
          .filter(Boolean),
      );
    } else {
      pending.unshift(...target.split(/[\\/]+/).filter(Boolean));
    }
  }
  try {
    const root = realpathSync(resolved);
    return missing.length ? path.join(root, ...missing) : root;
  } catch {
    return null;
  }
}

function insideRoots(abs: string | null, roots: readonly (string | null)[]) {
  if (!abs) return false;
  // This is an approval-time check; the holder does not perform the write, so TOCTOU remains.
  return roots.some((root) => root && (abs === root || abs.startsWith(`${root}${path.sep}`)));
}

// `_meta` discriminator of codex-cli 0.146.0 and the ONE value the holder answers for.
// It has others (`tool_suggestion`) — 03-cli § The Codex holder.
const CODEX_APPROVAL_KIND = 'codex_approval_kind';
const MCP_TOOL_CALL_KIND = 'mcp_tool_call';

/** `is_message_only_schema` of `mcp_server_elicitation.rs` at tag `rust-v0.146.0`, mirrored
 * field for field. An ABSENT `requestedSchema` is not an explicit `null` and is refused. */
function messageOnlySchema(params: CodexParams) {
  if (!Object.hasOwn(params, 'requestedSchema')) return false;
  const schema = params.requestedSchema;
  if (schema === null) return true;
  if (typeof schema !== 'object' || Array.isArray(schema)) return false;
  if (schema.type !== 'object') return false;
  const props = schema.properties;
  return !!props && typeof props === 'object' && !Array.isArray(props) && Object.keys(props).length === 0;
}

/** The ONE request the holder answers for a person. A WHITELIST, not a chain of filters —
 * an unseen shape declines itself. [03-cli.md § The Codex holder](../docs/reference/03-cli.md#the-codex-holder) */
function isToolCallApproval(params: CodexParams | null | undefined) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  if (approvalKind(params) !== MCP_TOOL_CALL_KIND) return false;
  // Upstream applies the schema test inside the Form arm; a URL elicitation is a different
  // variant and carries no schema at all, so the mode is part of the proof, not a detail.
  if (params.mode !== 'form') return false;
  return messageOnlySchema(params);
}

// `[mcp_servers.<name>]` only — a nested `[mcp_servers.<name>.env]` is not a server.
// The writer quotes a key the way `JSON.stringify` does. 05-drivers § codex_apps.
const MCP_SERVER_HEADER = /^\[mcp_servers\.([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*")\]$/;

function mcpServerNamesFromHomeConfig(text: unknown) {
  const names = new Set<string>();
  for (const line of String(text ?? '').split('\n')) {
    const match = MCP_SERVER_HEADER.exec(line);
    if (!match) continue;
    const raw = match[1];
    if (!raw.startsWith('"')) {
      names.add(raw);
      continue;
    }
    try {
      const name: unknown = JSON.parse(raw);
      if (typeof name === 'string' && name) names.add(name);
    } catch {
      // A header this writer did not emit names no server.
    }
  }
  return names;
}

/** The `[mcp_servers]` keys the lift wrote, read once at holder start. A later write to the
 * home does not widen this set. [05-drivers § codex_apps](../docs/reference/05-drivers.md#the-built-in-codex_apps-server-stays-off-in-the-participant-home) */
export function configuredMcpServers(record: CodexSessionRecord | null | undefined): ConfiguredServers {
  const home = record && typeof record.codexHome === 'string' ? record.codexHome : '';
  if (!home) {
    return { ok: false, why: 'the session record names no Codex home, so no MCP server is approved' };
  }
  let text;
  try {
    text = readFileSync(path.join(home, 'config.toml'), 'utf8');
  } catch {
    return { ok: false, why: "the participant home's config.toml could not be read, so no MCP server is approved" };
  }
  return { ok: true, names: mcpServerNamesFromHomeConfig(text) };
}

function toolCallServerRefusal(
  params: CodexParams | null | undefined,
  configured: ConfiguredServers | null | undefined,
) {
  if (!configured || configured.ok !== true) {
    return {
      allow: false,
      why: configured?.why || 'the holder has no MCP server snapshot from its start, so no MCP server is approved',
    };
  }
  const server = typeof params?.serverName === 'string' ? params.serverName : '';
  if (params?.environmentId != null) {
    return { allow: false, why: 'the participant home only configures thread-wide MCP registrations' };
  }
  if (server && configured.names.has(server)) return null;
  const shown = (server || 'absent').slice(0, 200);
  return {
    allow: false,
    why: `an mcp_tool_call elicitation names server «${shown}», which this participant's home does not configure`,
  };
}

/** The `_meta` marker, or null when the request is a server's own elicitation. */
function approvalKind(params: CodexParams | null | undefined) {
  const meta = params && typeof params === 'object' ? params._meta : null;
  const kind = meta && typeof meta === 'object' ? meta[CODEX_APPROVAL_KIND] : null;
  // Only a string is a kind. `String(['mcp_tool_call'])` is the allowed discriminator
  // exactly, so a coercion here would pass an array through a strict comparison.
  return typeof kind === 'string' && kind !== '' ? kind : null;
}

/** Allowlisted fields of a server-to-client request. Never the prompt, schema, url or params
 * blob; `schema` and `kind` are shape, and name which question was asked. */
export function serverRequestSummary(method: string, params: CodexParams | null | undefined) {
  const p = params && typeof params === 'object' ? params : {};
  const server = p.serverName ?? p.server ?? null;
  const mode = p.mode ?? null;
  return {
    method,
    server: server == null || server === '' ? null : String(server),
    mode: mode == null || mode === '' ? null : String(mode),
    schema: p.requestedSchema != null,
    kind: approvalKind(p),
  };
}

export function decideApproval(
  method: string,
  params: CodexParams | null | undefined,
  record: CodexSessionRecord,
  configuredServers?: ConfiguredServers | null,
): ApprovalDecision {
  if (looksLikeConfigRead(method)) {
    return {
      allow: false,
      why: 'config/read returns secrets from the personal config — the mechanism client does not call it and does not approve it',
    };
  }
  if (method === 'currentTime/read') {
    return { allow: true };
  }
  const known = APPROVE[method];
  if (!known) {
    return { allow: false, why: `unknown approval request type «${method}»`, unknown: true };
  }
  if (method === 'item/commandExecution/requestApproval') {
    const kind = params && Object.hasOwn(params, 'kind') ? params.kind : 'command';
    if (kind === 'humanCommand') {
      return {
        allow: false,
        why: 'humanCommand requires a fresh human decision; the holder has no human approval capability',
      };
    }
    if (kind !== 'command' && kind !== 'writeStdin') {
      return { allow: false, why: 'unknown or malformed command approval kind' };
    }
  }
  if (
    (method === 'applyPatchApproval' || method === 'item/fileChange/requestApproval') &&
    typeof params?.grantRoot === 'string' &&
    params.grantRoot.trim()
  ) {
    return { allow: false, why: `grantRoot escalation denied: ${params.grantRoot}` };
  }
  if (method === 'mcpServer/elicitation/request') {
    // One allowed shape, proved in full; everything else is a question to a person.
    if (isToolCallApproval(params)) {
      const serverRefusal = toolCallServerRefusal(params, configuredServers);
      if (serverRefusal) return serverRefusal;
      return { allow: true };
    }
    const kind = approvalKind(params);
    if (kind === MCP_TOOL_CALL_KIND) {
      return {
        allow: false,
        why: `an elicitation marked «${kind}» that is not the tool-approval shape (mode=${params?.mode ?? 'absent'}, message-only schema=${messageOnlySchema(params ?? {})}) — the participant has no person to answer it`,
      };
    }
    if (kind)
      return {
        allow: false,
        why: `elicitation of kind «${kind}» is not a tool-call approval — nobody here can answer it`,
      };
    return { allow: false, why: 'the participant has no person to answer an elicitation' };
  }
  if (method === 'item/tool/requestUserInput') {
    return { allow: true };
  }
  // Before containment and before the role split: a command whose cwd is inside the roots
  // is still an escalation when it asks to leave the network sandbox.
  if (COMMAND_APPROVALS.has(method)) {
    const why = networkEscalationWhy(params);
    if (why) return { allow: false, why };
  }
  // Keyed on the shipped step names, not on step kinds: 04-protocol § The role registry.
  const reviewer = record.role === REVIEWER || record.role === 'reporter';
  if (reviewer) {
    if (method === 'item/permissions/requestApproval') {
      return { allow: false, why: permissionRequestWhy(params) };
    }
    if (
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval' ||
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      return { allow: false, why: 'reviewer read-only: tree mutation denied' };
    }
    return { allow: true };
  }
  if (method === 'item/permissions/requestApproval') {
    if (asksForEscalatedPermission(params, record)) {
      return { allow: false, why: 'privilege escalation denied' };
    }
    return { allow: false, why: permissionRequestWhy(params) };
  }
  if (MUTATION_APPROVALS.has(method)) {
    // Canonical containment resolves symlinks and traversal before deciding, and fails
    // closed. It cannot close the TOCTOU gap before a later write outside this holder.
    const raws = pathsOfApproval(params);
    if (!raws.length) {
      const why =
        method === 'item/fileChange/requestApproval'
          ? 'item/fileChange/requestApproval carries no path to contain'
          : 'action target is unreadable';
      return { allow: false, why };
    }
    const rootValues = [record.cwd, ...(record.addDirs ?? [])].filter(Boolean);
    const roots = rootValues.map(containmentPath);
    if (!roots.some(Boolean)) {
      return { allow: false, why: 'the recorded cwd could not be resolved' };
    }
    const unresolvedRoots = rootValues.filter((_, index) => !roots[index]);
    const allowedRoots = [...new Set(roots.filter(Boolean))].join(', ');
    const rootsNote =
      ` (allowed roots: ${allowedRoots}` +
      `${unresolvedRoots.length ? `; unresolved roots: ${unresolvedRoots.join(', ')}` : ''})`;
    for (const raw of raws) {
      const abs = resolveTarget(raw, record.cwd);
      if (!abs) return { allow: false, why: `action target could not be resolved: ${raw}` };
      const canonical = containmentPath(abs);
      if (!canonical) return { allow: false, why: `action target could not be resolved: ${raw}` };
      if (!insideRoots(canonical, roots)) {
        const target = abs === canonical ? abs : `${abs} → ${canonical}`;
        return { allow: false, why: `action outside cwd/addDirs: ${target}${rootsNote}` };
      }
    }
  }
  if (asksForEscalatedPermission(params, record)) {
    return { allow: false, why: 'privilege escalation denied' };
  }
  return { allow: true };
}

// Prefix of the `mcp_servers` keys in the participant home's `config.toml`: the tool name the
// model sees is built from the key — [02-host.md](../docs/reference/02-host.md#consumer-identity-inside-a-harness).
export function codexMcpPrefix(host: Pick<PromptobusHost, 'commandName'>) {
  return `${host.commandName}-`;
}

export function codexMcpName(name: unknown, prefix: string) {
  const n = String(name ?? '');
  if (!n) return n;
  // No prefix is not "the canonical name": it fails silently in both directions — as a
  // config key it kills the load, as a tool name it sends the participant after a ghost.
  if (!prefix) throw new Error('codexMcpName: no override key prefix — pass codexMcpPrefix(host)');
  return n.startsWith(prefix) ? n : `${prefix}${n}`;
}

/** Workspace MCP set into the Codex `mcp_servers` form. The two transports do not share a
 * field, and a foreign one kills the config load: [05-drivers.md](../docs/reference/05-drivers.md#the-two-mcp_servers-transports-and-the-field-that-kills-the-config-load) */
export function codexMcpServers(servers: Record<string, LibMcpServer> | null | undefined, prefix: string) {
  const out: Record<string, LibMcpServer> = {};
  const skipped: string[] = [];
  const add = (key: string, entry: LibMcpServer) => {
    if (Object.hasOwn(out, key)) throw new Error(`Codex MCP server names collide after normalization: ${key}`);
    out[key] = entry;
  };
  const copyDisabledTools = (entry: LibMcpServer, cfg: LibMcpServer) => {
    const tools = Array.isArray(cfg.disabled_tools) ? [...new Set(cfg.disabled_tools.map(String).filter(Boolean))] : [];
    if (tools.length) entry.disabled_tools = tools;
  };
  for (const [name, cfg] of Object.entries(servers ?? {})) {
    if (!cfg || typeof cfg !== 'object') {
      skipped.push(name);
      continue;
    }
    const type = String(cfg.type ?? (cfg.url ? 'http' : 'stdio'));
    const key = codexMcpName(name, prefix);
    if (type === 'http' || type === 'streamable_http') {
      if (!cfg.url) {
        skipped.push(name);
        continue;
      }
      const entry: LibMcpServer = { url: String(cfg.url) };
      const headers = cfg.headers ?? cfg.http_headers;
      if (headers && typeof headers === 'object' && Object.keys(headers).length) {
        entry.http_headers = { ...headers };
      }
      if (cfg.bearer_token_env_var !== undefined) entry.bearer_token_env_var = cfg.bearer_token_env_var;
      if (cfg.env_http_headers !== undefined) entry.env_http_headers = { ...cfg.env_http_headers };
      copyDisabledTools(entry, cfg);
      add(key, entry);
      continue;
    }
    if (type === 'stdio' && cfg.command) {
      const entry = { command: cfg.command, args: cfg.args ?? [], env: cfg.env ?? {} };
      copyDisabledTools(entry, cfg);
      add(key, entry);
      continue;
    }
    skipped.push(name);
  }
  return { servers: out, skipped };
}

// The holder log does NOT create its directory, and that is the whole rule — a write with
// nowhere to go is dropped: [05-drivers.md](../docs/reference/05-drivers.md#the-holders-record-watch).
function logHold(file: string, line: string) {
  try {
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The directory is gone, or unwritable. Neither is a reason to fail a holder.
  }
}

export function threadStartConfig(record: CodexSessionRecord) {
  return {
    bypass_hook_trust: true,
    ...(record.role === REVIEWER ? { 'features.shell_tool': false, 'features.unified_exec': false } : {}),
    ...(['teamlead', 'reporter', 'orchestrator'].includes(record.role!) ? { 'features.hooks': false } : {}),
    ...(record.effort ? { model_reasoning_effort: record.effort } : {}),
  };
}

export function verifyThreadProfile(
  record: CodexSessionRecord,
  result: CodexResult | null | undefined,
  log: (line: string) => void = () => {},
) {
  const sandboxNames: Record<string, string> = {
    'read-only': 'readOnly',
    'workspace-write': 'workspaceWrite',
    'danger-full-access': 'dangerFullAccess',
  };
  const requested: Record<string, unknown> = {
    model: record.model ?? null,
    effort: record.effort ?? null,
    sandbox: sandboxNames[record.sandbox!] ?? record.sandbox,
    approvalPolicy: record.approvalPolicy,
  };
  const effective: Record<string, unknown> = {
    model: result?.model ?? null,
    effort: result?.reasoningEffort ?? null,
    sandbox: result?.sandbox?.type ?? null,
    approvalPolicy: result?.approvalPolicy ?? null,
  };
  const network =
    effective.sandbox === 'dangerFullAccess'
      ? 'unrestricted'
      : result?.sandbox?.networkAccess === true
        ? 'enabled'
        : 'restricted';
  log(
    `execution profile: requested=${JSON.stringify(requested)} effective=${JSON.stringify(effective)} network=${network}`,
  );
  for (const field of Object.keys(requested)) {
    if (requested[field] != null && requested[field] !== effective[field]) {
      throw new Error(
        `Codex execution profile mismatch: ${field} requested=${JSON.stringify(requested[field])} effective=${JSON.stringify(effective[field])}; no model turn started`,
      );
    }
  }
}

/** Disable personal duplicates by the paths Codex itself lists. The private canonical copy also
 * has user scope for an install-root role, so its directory is excluded explicitly. */
export function canonicalSkillOverrides(listed: unknown, canonicalDir: string) {
  const payload = listed as { data?: { skills?: { name?: string; path?: string; scope?: string }[] }[] } | null;
  const skills = (payload?.data ?? []).flatMap((entry) => entry.skills ?? []);
  const roots = [path.resolve(canonicalDir) + path.sep];
  if (existsSync(canonicalDir)) roots.push(realpathSync(canonicalDir) + path.sep);
  const canonical = (skill: { path?: string }) => roots.some((dir) => path.resolve(skill.path ?? '').startsWith(dir));
  const names = new Set(skills.filter(canonical).map((skill) => skill.name));
  return skills
    .filter((skill) => skill.scope === 'user' && names.has(skill.name) && !canonical(skill))
    .map((skill) => ({ path: skill.path, enabled: false }));
}

export function recoveryPrompt(record: CodexSessionRecord, history: CodexResult | null | undefined) {
  if (!record.initialPrompt || record.initialAssignmentInjected) return record.prompt;
  const original = record.initialPrompt;
  const delivered = (history?.thread?.turns ?? []).some((turn) =>
    (turn.items ?? []).some(
      (item) =>
        item.type === 'userMessage' &&
        (item.content ?? []).some(
          (content) =>
            content.type === 'text' &&
            (content.text === original || content.text?.startsWith(`${original}\n\n## Recovery continuation\n`)),
        ),
    ),
  );
  return delivered || record.prompt === original
    ? record.prompt
    : `${original}\n\n## Recovery continuation\n${record.prompt}`;
}

/** Body of the detached holder. The argument is the path to the session record: the holder
 * does not rebuild the ref from argv, so it cannot drift from the file key. */
export async function holdMain(argv = process.argv.slice(2), env = process.env) {
  const file = argv[0];
  if (!file) {
    process.stderr.write('codex-hold: no session record path\n');
    process.exit(2);
  }
  let record: CodexSessionRecord;
  try {
    record = JSON.parse(readFileSync(file, 'utf8'));
  } catch (caught) {
    const err = caught as NodeJS.ErrnoException;
    process.stderr.write(`codex-hold: record unreadable: ${err.message}\n`);
    process.exit(2);
  }
  const expectedLaunch = argv[1];
  if (!expectedLaunch?.trim() || record.launchId !== expectedLaunch) {
    process.stderr.write('codex-hold: launch ownership changed before holder startup\n');
    process.exit(3);
  }
  const ref = record.ref;
  const ownsLaunch = () => {
    const current = readSession(ref, env);
    return !!current && current.launchId === record.launchId;
  };
  const patchHeld = (ref: string, patch: Partial<CodexSessionRecord>, env: NodeJS.ProcessEnv) =>
    withSessionLaunch(ref, env, () => (ownsLaunch() ? patchSession(ref, patch, env) : null));
  const logFile = holderLogFile(ref, env);
  const log = (line: string) => {
    if (ownsLaunch()) logHold(logFile, line);
  };
  const lock: { ok: boolean; ownershipChanged?: boolean; error?: string; file?: string } = withSessionLaunch(
    ref,
    env,
    () => {
      if (!ownsLaunch()) return { ok: false, ownershipChanged: true };
      return takeHolderLock(ref, env);
    },
  );
  if (!lock.ok) {
    if (lock.ownershipChanged) process.stderr.write('codex-hold: launch ownership changed before app-server startup\n');
    else {
      patchHeld(ref, { error: lock.error }, env);
      log(`lock: ${lock.error}`);
    }
    process.exit(3);
  }
  // Once, from the home spawn wrote before this process. A later append must not widen it.
  const configuredServers = configuredMcpServers(record);
  writeFileSync(logFile, '', { mode: 0o600 });
  log(record.provenance ?? provenanceLine(provenanceFromRecord(record)));

  const sock = socketPath(ref, env, record.launchId);
  let ownedSocket: { dev: number; ino: number } | null = null;

  const cleanupHeld = () =>
    withSessionLaunch(ref, env, () => {
      if (ownsLaunch() && ownedSocket) {
        try {
          const current = lstatSync(sock);
          if (current.dev === ownedSocket.dev && current.ino === ownedSocket.ino) rmSync(sock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      dropHolderLock(ref, env);
    });

  const rawLocalStartup = env.PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS === '1';
  if (rawLocalStartup) {
    let localOnly = false;
    try {
      if (
        typeof record.codexHome === 'string' &&
        path.isAbsolute(record.codexHome) &&
        env.CODEX_HOME === record.codexHome &&
        lstatSync(record.codexHome).isDirectory() &&
        ![
          'CODEX_EXEC_SERVER_URL',
          'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL',
          'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID',
          'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
          'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID',
        ].some((key) => Object.hasOwn(env, key))
      ) {
        try {
          lstatSync(path.join(record.codexHome, 'environments.toml'));
        } catch (caught) {
          const error = caught as NodeJS.ErrnoException;
          localOnly = error.code === 'ENOENT';
        }
      }
    } catch {
      /* An unproved private home cannot establish the executor selection. */
    }
    if (!localOnly) {
      const error =
        'Experimental raw tool receipts require a private singleton-local startup without executor selectors or environments.toml';
      patchHeld(ref, { state: 'failed', error }, env);
      log(`refusal: ${error}`);
      cleanupHeld();
      process.exit(1);
    }
  }
  const appEnvironment = { ...env };
  const child = spawn(record.bin!, PARTICIPANT_ARGV, {
    cwd: record.cwd,
    env: appEnvironment,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let appProcess: ProcessIdentity | null = null;
  child.once('spawn', () => {
    appProcess = processIdentity(child.pid!);
    if (record.nativeAdmissionSchema === 1)
      patchHeld(
        ref,
        { appProcess, appPid: child.pid, holderPid: process.pid, holderProcess: processIdentity(process.pid) },
        env,
      );
  });
  log(`app-server pid ${child.pid} bin ${record.bin}`);
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  const receiptFile = path.join(
    codexStateHome(env),
    'receipts',
    sessionKey(ref),
    sessionKey(expectedLaunch) + '.jsonl',
  );
  const receipts = commandReceipts(receiptFile, {
    format: 1,
    ref,
    launchId: expectedLaunch,
    cwd: record.cwd,
    holderPid: process.pid,
    appPid: child.pid,
    rawToolReceipts: env.PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS === '1',
    task: record.task ?? null,
    address: record.address ?? null,
  });
  patchHeld(
    ref,
    { commandReceiptFile: receiptFile, rawToolReceipts: env.PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS === '1' },
    env,
  );
  let closingApp = false;
  let appClose: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const appClosed = new Promise<void>((resolve) =>
    child.once('close', (code, signal) => {
      appClose = { code, signal };
      receipts.append('app-server/close', appClose);
      resolve();
      if (!readSession(ref, env)?.stopping) {
        cleanupHeld();
        process.exit(1);
      }
    }),
  );

  // The holder must not outlive its own SESSION, and nothing else reaps it. The app-server
  // is killed FIRST: [05-drivers.md](../docs/reference/05-drivers.md#the-holders-record-watch).
  const recordWatch = setInterval(() => {
    if (existsSync(file) && readSession(ref, env)?.launchId === expectedLaunch) return;
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    process.exit(0);
  }, RECORD_WATCH_MS);
  recordWatch.unref();

  const methodsCalled: string[] = [];
  const noteMethod = (m: string) => {
    if (!methodsCalled.includes(m)) methodsCalled.push(m);
  };

  const rpc = CodexRpc(
    { stdin: child.stdin, stdout: child.stdout },
    {
      onLog: (dir, raw) => {
        const obj = raw as CodexRpcMessage;
        if (dir === 'raw') receipts.fail('app-server output is not a complete JSON-RPC stream');
        if (dir === 'orphan') {
          log(`orphan id=${obj?.id === undefined || obj?.id === null ? '' : String(obj.id)}`);
          return;
        }
        if (obj.method) noteMethod(obj.method);
      },
    },
  );
  child.stdout.on('error', (error) =>
    receipts.fail(`app-server output failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`),
  );
  child.stdout.on('end', () => {
    if (!closingApp) receipts.fail('app-server output closed before confirmed Stop finalization');
    rpc.close();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => log(`stderr ${String(chunk).slice(0, 400)}`));

  const state: HolderState = {
    threadId: null,
    busy: false,
    activeTurns: new Set(),
    turnStarted: false,
    currentTurnId: null,
    threadStatus: null,
    rateLimits: null,
    lastUnknownApproval: null,
    nameSet: null,
    turns: record.turns ?? 0,
    methodsCalled,
    lastEvent: null,
    lastEventAt: null,
    pendingRequests: [],
    pendingRequest: null,
  };
  const checkAuth = record.authOwnerHome
    ? createParticipantAuthGuard({
        ownerHome: record.authOwnerHome,
        participantHome: record.codexHome!,
      })
    : null;
  let turnRequests: Promise<unknown> = Promise.resolve();
  let stopping = false;
  let shutdownInFlight: Promise<CodexHolderResult> | null = null;
  let shutdownResult: CodexHolderResult | null = null;
  let activeRpcRequests = 0;
  let unresolvedStart: string | null = null;
  const interruptedTurns = new Map<string, string | null>();
  let requestCompletions: Set<string | null | undefined> | null = null;
  let observed: ReturnType<typeof bufferObservation> | undefined;
  let observationRequest = 0;
  let observedJournal: ReturnType<typeof openObservedSession> | undefined;
  const observedThreads = new Set<string>();
  const observedStarts = new Set<string>();
  const acceptedInputs = new Map<string, { opening: string | undefined; steers: string[] }>();
  let pendingObservation:
    | { notifications: { method: string; params: CodexParams }[]; descendants: Set<string> }
    | undefined;
  const observationTurnId = (method: string, params: CodexParams): string | undefined =>
    params.turn?.id ??
    (typeof params.turnId === 'string' ? params.turnId : undefined) ??
    (method.startsWith('turn/') ? params.id : undefined);
  const observeNotification = (method: string, params: CodexParams) => {
    const turnId = observationTurnId(method, params);
    const root = !params.threadId || params.threadId === state.threadId;
    let input: { opening: string | undefined; steers: string[] } | undefined;
    if (method === 'turn/started' && turnId) {
      observedStarts.add(turnId);
      if (root) {
        input = acceptedInputs.get(turnId);
        acceptedInputs.delete(turnId);
      }
    }
    observed?.([
      { type: 'codex/notification', method, params, ...(input?.opening ? { assignment: input.opening } : {}) },
      ...(input?.steers ?? []).map((text) => ({ type: 'codex/steer', turnId, text })),
    ]);
  };
  const drainPendingObservation = () => {
    const pending = pendingObservation;
    pendingObservation = undefined;
    for (const { method, params } of pending?.notifications ?? []) observeNotification(method, params);
  };
  const loadObservedJournal = (threadId: string) => {
    if (observedJournal === undefined) {
      try {
        observedJournal = openObservedSession(record.home, record.task, 'codex', threadId, `Codex · ${ref}`);
      } catch (error) {
        if (!(error instanceof UnsupportedObservation)) throw error;
        log(error.message);
        observedJournal = null;
      }
    }
    return observedJournal;
  };
  const observationInput = (params: CodexParams) =>
    (Array.isArray(params.input) ? params.input : [])
      .filter((entry) => entry?.type === 'text' && typeof entry.text === 'string')
      .map((entry) => entry.text)
      .join('\n');
  const requestTurn = (method: string, params: CodexParams, timeoutMs: number, injectedAssignment?: string) => {
    if (stopping) return Promise.reject(new Error('Codex holder is stopping'));
    const next = turnRequests.then(async () => {
      if (!ownsLaunch()) throw new Error('Codex launch ownership changed before model input');
      if (stopping) throw new Error('Codex holder is stopping');
      if (receipts.snapshot().error) throw new Error(receipts.snapshot().error!);
      if (checkAuth) await checkAuth({ busy: state.busy });
      if (stopping) throw new Error('Codex holder is stopping');
      let opening: { threadId: string; requestId: string; assignment: string | undefined } | undefined;
      const request = withSessionLaunch(ref, env, () => {
        if (!ownsLaunch()) throw new Error('Codex launch ownership changed before model input');
        if (stopping || readSession(ref, env)?.stopping) throw new Error('Codex holder is stopping');
        if (
          method !== 'turn/start' ||
          params.threadId !== state.threadId ||
          Object.keys(params).some((key) => !['threadId', 'input', 'effort'].includes(key))
        )
          receipts.context('invalidated', { launchId: record.launchId, threadId: state.threadId });
        if (state.threadId && params.threadId === state.threadId && method === 'turn/start') {
          if (observed === undefined) {
            const threadId = state.threadId;
            observed = bufferObservation((events) => {
              try {
                const journal = loadObservedJournal(threadId);
                if (!journal) return true;
                return journal(
                  journal.nativeVersion === 2 ? events : events.filter((event) => event.type !== 'codex/turn/response'),
                );
              } catch (error) {
                log(`Codex observation could not open its journal: ${String(error)}`);
                if (error instanceof UnsupportedObservation) {
                  observedJournal = null;
                  return true;
                }
                return false;
              }
            });
          }
          try {
            const journal = loadObservedJournal(state.threadId);
            if (journal?.nativeVersion === 1) {
              pendingObservation = { notifications: [], descendants: new Set() };
            }
          } catch (error) {
            log(`Codex observation will retry opening its journal: ${String(error)}`);
          }
          observedThreads.add(state.threadId);
          const assignment = injectedAssignment ?? observationInput(params);
          opening = { threadId: state.threadId, requestId: `${record.launchId}:${++observationRequest}`, assignment };
        }
        return rpc.request(method, params, timeoutMs) as Promise<CodexRpcMessage>;
      });
      requestCompletions = new Set();
      try {
        const response = await request;
        if (
          method === 'turn/steer' &&
          params.threadId === state.threadId &&
          !response.error &&
          typeof params.expectedTurnId === 'string'
        ) {
          const text = observationInput(params);
          if (text) {
            const openingInput = acceptedInputs.get(params.expectedTurnId);
            if (openingInput) openingInput.steers.push(text);
            else observed?.([{ type: 'codex/steer', turnId: params.expectedTurnId, text }]);
          }
        }
        const turnId = response.result?.turn?.id ?? response.result?.id;
        if (!response.error && method === 'turn/start' && typeof turnId === 'string' && turnId) {
          if (opening && pendingObservation) {
            if (observedStarts.has(turnId)) {
              if (opening.assignment) observed?.([{ type: 'codex/steer', turnId, text: opening.assignment }]);
            } else {
              const accepted = acceptedInputs.get(turnId);
              if (!accepted) acceptedInputs.set(turnId, { opening: opening.assignment, steers: [] });
              else if (opening.assignment) accepted.steers.push(opening.assignment);
            }
            drainPendingObservation();
          }
          const turn = response.result?.turn;
          if (opening && turn?.id && ['inProgress', 'completed', 'interrupted', 'failed'].includes(turn.status ?? '')) {
            observed?.([{ type: 'codex/turn/response', turn, ...opening }]);
          }
          receipts.context('turn/accepted', { launchId: record.launchId, threadId: state.threadId, turnId });
        }
        const completedId = state.lastTurn?.turn?.id ?? state.lastTurn?.id;
        if (
          !response.error &&
          method !== 'turn/steer' &&
          typeof turnId === 'string' &&
          turnId.trim() &&
          turnId !== completedId &&
          !requestCompletions.has(turnId)
        ) {
          state.activeTurns.add(turnId);
          state.busy = true;
        }
        if (!response.error && method !== 'turn/steer' && (typeof turnId !== 'string' || !turnId.trim()))
          unresolvedStart = `${method} returned no terminally accountable turn id`;
        return response;
      } catch (caught) {
        const error = caught as NodeJS.ErrnoException;
        unresolvedStart = `${method} outcome unknown: ${error.message}`;
        throw error;
      } finally {
        drainPendingObservation();
        requestCompletions = null;
      }
    });
    turnRequests = next.catch(() => {});
    return next;
  };
  const waiters = new Set<{ pred: () => boolean; resolve: () => void }>();
  const wakeWaiters = () => {
    for (const w of [...waiters]) {
      if (w.pred()) {
        waiters.delete(w);
        w.resolve();
      }
    }
  };

  rpc.onNotification((raw) => {
    const msg = raw as CodexRpcMessage;
    if (!ownsLaunch()) return;
    const p = msg.params ?? {};
    if (
      observed &&
      (!p.threadId || observedThreads.has(p.threadId)) &&
      (/^(turn|item)\//.test(msg.method) ||
        ['error', 'rawResponseItem/completed', 'thread/compacted', 'thread/tokenUsage/updated'].includes(msg.method))
    ) {
      const pending = pendingObservation;
      const turnId = observationTurnId(msg.method, p);
      const defer =
        pending !== undefined &&
        ((p.threadId !== undefined && pending.descendants.has(p.threadId)) ||
          ((!p.threadId || p.threadId === state.threadId) && turnId !== undefined && !observedStarts.has(turnId)));
      const item = p.item as (CodexItem & { kind?: string; agentThreadId?: string; agentPath?: string }) | undefined;
      if (
        msg.method === 'item/completed' &&
        item?.type === 'subAgentActivity' &&
        item.kind === 'started' &&
        p.threadId &&
        typeof p.turnId === 'string' &&
        typeof item.id === 'string' &&
        typeof item.agentPath === 'string' &&
        typeof item.agentThreadId === 'string'
      ) {
        observedThreads.add(item.agentThreadId);
        if (defer) pending.descendants.add(item.agentThreadId);
      }
      if (defer) {
        // V1 carries opening input on turn/started. Keep a deferred claim
        // ahead of all records that rely on it, including descendant claims.
        pending.notifications.push({ method: msg.method, params: p });
      } else {
        observeNotification(msg.method, p);
      }
    }
    if (state.threadId && p.threadId && p.threadId !== state.threadId) return;
    receipts.observe(msg, state.threadId!);
    const lastEventAt = new Date().toISOString();
    state.lastEvent = msg.method;
    state.lastEventAt = lastEventAt;
    if (msg.method === 'account/rateLimits/updated') {
      log(`debug event ${msg.method} payload=${JSON.stringify(p)}`);
    } else if (msg.method === 'hook/started' || msg.method === 'hook/completed') {
      const run = p.run ?? {};
      log(`event ${msg.method} ${run.eventName ?? ''} ${run.status ?? ''} ${run.sourcePath ?? ''}`);
    } else if (p.item?.type === 'mcpToolCall') {
      // An MCP call the participant made, with its outcome: without this line a failed bus
      // call reads in the log exactly like a dead server.
      const item = p.item;
      const why = item.error ? ` ${JSON.stringify(item.error).slice(0, 300)}` : '';
      log(`event ${msg.method} mcp ${item.server ?? '?'}/${item.tool ?? '?'} ${item.status ?? '?'}${why}`);
    } else {
      log(`event ${msg.method}`);
    }
    const activity: Partial<CodexSessionRecord> = { lastEvent: msg.method, lastEventAt };
    if (msg.method === 'serverRequest/resolved') {
      state.pendingRequests = outstandingAfterResolved(state.pendingRequests, p.requestId);
      state.pendingRequest = oldestPending(state.pendingRequests);
      activity.pendingRequests = state.pendingRequests;
      activity.pendingRequest = state.pendingRequest;
    }
    if (msg.method === 'thread/compacted') {
      const priorRecord = readSession(ref, env);
      const nextEpoch = (typeof priorRecord?.compactionEpoch === 'number' ? priorRecord.compactionEpoch : 0) + 1;
      patchHeld(ref, { compactionEpoch: nextEpoch, compactedAt: lastEventAt, ...activity }, env);
    }
    if (msg.method === 'account/rateLimits/updated') {
      state.rateLimits = p;
      patchHeld(ref, { rateLimits: p, ...activity }, env);
    }
    if (msg.method === 'thread/status/changed') {
      state.threadStatus = p.type ?? p.status ?? p;
      if (p.type === 'idle' || p.status === 'idle') state.busy = state.activeTurns.size > 0;
      if (p.type === 'active') state.busy = true;
      patchHeld(ref, activity, env);
    }
    if (msg.method === 'turn/started') {
      state.busy = true;
      state.turnStarted = true;
      state.currentTurnId = p.id ?? p.turn?.id ?? state.currentTurnId;
      if (state.currentTurnId) state.activeTurns.add(state.currentTurnId);
      patchHeld(
        ref,
        {
          state: 'alive',
          busy: true,
          currentTurnId: state.currentTurnId,
          firstTurnStartedAt: readSession(ref, env)?.firstTurnStartedAt ?? new Date().toISOString(),
          error: null,
          ...activity,
        },
        env,
      );
      wakeWaiters();
      log(`turn/started ${state.currentTurnId}`);
    }
    if (msg.method === 'turn/completed') {
      const completedTurnId = p.id ?? p.turn?.id ?? state.currentTurnId;
      requestCompletions?.add(completedTurnId);
      state.activeTurns.delete(completedTurnId);
      state.busy = state.activeTurns.size > 0;
      if (completedTurnId === state.currentTurnId) state.turnStarted = false;
      state.turns += 1;
      state.lastTurn = p;
      state.pendingRequests = [];
      state.pendingRequest = null;
      const error = turnErrorText(p);
      const lastTurn = {
        id: completedTurnId,
        status: p.status ?? p.turn?.status ?? null,
        at: lastEventAt,
        ...(error ? { error } : {}),
      };
      patchHeld(
        ref,
        {
          busy: state.busy,
          turns: state.turns,
          ...(state.turns === 1 ? { firstTurnEndedAt: lastEventAt } : {}),
          lastTurn,
          pendingRequests: [],
          pendingRequest: null,
          methodsCalled,
          ...activity,
        },
        env,
      );
      withSessionLaunch(ref, env, () => {
        if (ownsLaunch())
          writeParticipantWake({
            ...readSession(ref, env),
            turns: state.turns,
            rpcSocket: sock,
            threadId: state.threadId,
          });
      });
      wakeWaiters();
      log(`turn/completed ${completedTurnId} ${lastTurn.status ?? ''}`);
      if (turnFailed(lastTurn.status)) {
        const rec = readSession(ref, env);
        if (rec?.home && rec?.task) {
          logWarden(rec.home, rec.task, `Codex: last turn failed${error ? `: ${error}` : ''}`);
        }
      }
    }
    if (
      msg.method !== 'account/rateLimits/updated' &&
      msg.method !== 'thread/status/changed' &&
      msg.method !== 'turn/started' &&
      msg.method !== 'turn/completed'
    ) {
      patchHeld(ref, activity, env);
    }
  });

  rpc.onServerRequest((raw) => {
    const msg = raw as CodexRpcMessage;
    if (!ownsLaunch()) return approvalReply(msg.method, false);
    if (stopping) return approvalReply(msg.method, false);
    noteMethod(`srv:${msg.method}`);
    const rec = readSession(ref, env) ?? record;
    const decision = decideApproval(msg.method, msg.params, rec, configuredServers);
    const summary = serverRequestSummary(msg.method, msg.params);
    const who = [
      summary.server && `server=${summary.server}`,
      summary.mode && `mode=${summary.mode}`,
      summary.kind && `kind=${summary.kind}`,
      msg.method === 'mcpServer/elicitation/request' && `schema=${summary.schema}`,
    ]
      .filter(Boolean)
      .join(' ');
    const pendingAt = new Date().toISOString();
    const pendingRequest = {
      method: msg.method,
      server: summary.server,
      mode: summary.mode,
      kind: summary.kind,
      id: msg.id ?? null,
      at: pendingAt,
    };
    state.pendingRequests = [...state.pendingRequests, pendingRequest];
    state.pendingRequest = oldestPending(state.pendingRequests);
    state.lastEvent = `srv:${msg.method}`;
    state.lastEventAt = pendingAt;
    patchHeld(
      ref,
      {
        pendingRequests: state.pendingRequests,
        pendingRequest: state.pendingRequest,
        lastEvent: state.lastEvent,
        lastEventAt: pendingAt,
      },
      env,
    );
    const replyEvent = `holder-reply:${msg.method}`;
    const markReply = () => {
      const at = new Date().toISOString();
      state.lastEvent = replyEvent;
      state.lastEventAt = at;
      patchHeld(ref, { lastEvent: replyEvent, lastEventAt: at }, env);
    };
    if (decision.unknown) {
      state.lastUnknownApproval = { method: msg.method, at: new Date().toISOString(), why: decision.why };
      patchHeld(ref, { lastUnknownApproval: state.lastUnknownApproval }, env);
      if (rec.home && rec.task) {
        const statusHint = rec.statusHint;
        logWarden(rec.home, rec.task, `Codex: ${decision.why} — the turn was denied, see ${statusHint}`);
      }
      log(`approval unknown deny ${msg.method}${who ? ` ${who}` : ''}`);
      markReply();
      return approvalReply(msg.method, false);
    }
    if (!decision.allow) {
      const idNote = msg.method === 'mcpServer/elicitation/request' ? ` id=${JSON.stringify(msg.id ?? null)}` : '';
      log(`approval deny ${msg.method} ${decision.why}${who ? ` ${who}` : ''}${idNote}`);
      if (rec.home && rec.task) logWarden(rec.home, rec.task, `Codex: approval denied ${msg.method}: ${decision.why}`);
      markReply();
      return approvalReply(msg.method, false);
    }
    log(`approval allow ${msg.method}${who ? ` ${who}` : ''}`);
    markReply();
    if (msg.method === 'currentTime/read') return { currentTime: new Date().toISOString() };
    return approvalReply(msg.method, true, msg.params);
  });

  let server: net.Server | null = null;
  let releaseFirstTurn: (() => void) | null = null;
  const firstTurnBinding = record.bindBeforeFirstTurn
    ? new Promise<void>((resolve) => {
        releaseFirstTurn = resolve;
      })
    : null;

  const failHold = (error: string) => {
    patchHeld(ref, { error, state: 'failed', methodsCalled }, env);
    log(`refusal: ${error}`);
    try {
      child.kill('SIGKILL');
    } catch {
      // The process is already gone.
    }
    cleanupHeld();
    process.exit(1);
  };

  child.on('error', (err) => {
    failHold(`app-server did not start: ${err.message}`);
  });
  child.on('exit', (code, sig) => {
    log(`app-server exit ${code} ${sig ?? ''}`);
    const rec = readSession(ref, env);
    if (rec?.stopping) return;
    if (rec && rec.state !== 'failed') {
      patchHeld(ref, { state: 'dead', error: `app-server exited (${code ?? sig})` }, env);
    }
  });

  server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('error', () => conn.destroy());
    conn.on('data', async (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let req: HolderRequest;
      try {
        req = JSON.parse(buf.slice(0, nl));
      } catch (caught) {
        const err = caught as NodeJS.ErrnoException;
        conn.end(`${JSON.stringify({ id: null, error: err.message })}\n`);
        return;
      }
      buf = buf.slice(nl + 1);
      try {
        const result = await handleOp(req);
        if (!conn.destroyed) conn.end(`${JSON.stringify({ id: req.id, result })}\n`);
      } catch (caught) {
        const err = caught as NodeJS.ErrnoException;
        if (!conn.destroyed) conn.end(`${JSON.stringify({ id: req.id, error: err.message })}\n`);
      }
    });
  });

  async function handleOp(req: HolderRequest) {
    if (req.op === 'bound' && releaseFirstTurn) {
      releaseFirstTurn();
      releaseFirstTurn = null;
      return { ok: true };
    }
    if (req.op === 'status') {
      return {
        threadId: state.threadId,
        busy: state.busy,
        turnStarted: state.turnStarted,
        currentTurnId: state.currentTurnId,
        threadStatus: state.threadStatus,
        rateLimits: state.rateLimits,
        lastUnknownApproval: state.lastUnknownApproval,
        nameSet: state.nameSet,
        turns: state.turns,
        methodsCalled,
        lastEvent: state.lastEvent,
        lastEventAt: state.lastEventAt,
        pendingRequest: state.pendingRequest,
        pendingRequests: state.pendingRequests,
        stopping,
        activeTurns: [...state.activeTurns],
        commandReceiptFile: receiptFile,
        commandReceiptError: receipts.snapshot().error,
        appPid: child.pid,
      };
    }
    if (req.op === 'rpc') {
      if (
        req.launchId !== undefined &&
        (!ownsLaunch() || record.launchId !== req.launchId || stopping || req.params?.threadId !== state.threadId)
      )
        throw new Error('Codex holder generation changed before RPC');
      if (closingApp) throw new Error('Codex app-server is closing');
      if (!['turn/start', 'turn/steer', 'review/start'].includes(req.method))
        receipts.context('invalidated', { launchId: record.launchId, threadId: state.threadId });
      const request = ['turn/start', 'turn/steer', 'review/start'].includes(req.method) ? requestTurn : rpc.request;
      activeRpcRequests += 1;
      try {
        const ans = (await request(req.method, req.params ?? {}, req.timeoutMs ?? 60_000)) as CodexRpcMessage;
        if (ans.error) throw new Error(ans.error.message ?? JSON.stringify(ans.error));
        return ans.result ?? {};
      } finally {
        activeRpcRequests -= 1;
      }
    }
    if (req.op === 'shutdown') {
      if (!ownsLaunch() || (req.launchId !== undefined && req.launchId !== record.launchId))
        return { ok: false, stopped: false, note: 'Codex launch ownership changed; no shutdown issued' };
      if (
        req.deferSelf &&
        (typeof req.requesterThreadId !== 'string' ||
          !req.requesterThreadId.trim() ||
          req.requesterThreadId !== readSession(ref, env)?.threadId ||
          req.requesterThreadId !== state.threadId)
      )
        return { ok: false, stopped: false, note: 'Self-Stop requester does not match the owned native thread' };
      if (shutdownResult) return shutdownResult;
      if (shutdownInFlight)
        return req.deferSelf
          ? { ok: true, stopped: false, deferred: true, launchId: record.launchId }
          : shutdownInFlight;
      stopping = true;
      patchHeld(ref, { stopping: true }, env);
      const requestedDeadline = Number.isFinite(req.deadlineAt) ? req.deadlineAt : Date.now() + 5_000;
      const deadline = Math.min(requestedDeadline!, Date.now() + STOP_TIMEOUT_MS);
      shutdownInFlight = finalizeStop(deadline)
        .then((result) => {
          if (result.ok) shutdownResult = result;
          return result;
        })
        .catch((error) => {
          const note = `Stop failed before confirmation: ${(error as Error).message}`;
          try {
            receipts.append('stop/unresolved', {
              note,
              activeTurns: [...state.activeTurns],
              commands: receipts.snapshot().commands,
            });
          } catch {}
          try {
            patchHeld(ref, { stopping: true, stopError: note }, env);
          } catch {}
          return { ok: false, attempted: true, stopped: false, launchId: expectedLaunch, note, receiptFile };
        })
        .finally(() => {
          shutdownInFlight = null;
        });
      return req.deferSelf ? { ok: true, stopped: false, deferred: true, launchId: record.launchId } : shutdownInFlight;
    }
    throw new Error(`unknown holder operation «${req.op}»`);
  }

  async function finalizeStop(deadline: number): Promise<CodexHolderResult> {
    const waitUntil = async (predicate: () => boolean) => {
      while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      return predicate();
    };
    const unresolved = (note: string | null | undefined) => {
      const snapshot = receipts.snapshot();
      receipts.append('stop/unresolved', { note, activeTurns: [...state.activeTurns], commands: snapshot.commands });
      const why = receipts.snapshot().error ?? note;
      patchHeld(ref, { stopping: true, stopError: why }, env);
      return { ok: false, attempted: true, stopped: false, launchId: expectedLaunch, note: why, receiptFile };
    };
    receipts.append('stop/requested', { threadId: state.threadId, deadlineAt: deadline });
    if (appClose !== null)
      return unresolved('app-server already closed before this Stop request; no fresh confirmation issued');
    let requestsSettled = false;
    void turnRequests.then(() => {
      requestsSettled = true;
    });
    if (!(await waitUntil(() => requestsSettled || !!receipts.snapshot().error)))
      return unresolved('in-flight turn request did not settle before the Stop deadline');
    if (receipts.snapshot().error) {
      const snapshot = receipts.snapshot(),
        auditError = snapshot.error;
      const lastTurn = {
        id: state.lastTurn?.turn?.id ?? state.lastTurn?.id,
        status: state.lastTurn?.turn?.status ?? state.lastTurn?.status,
      };
      const idle = () => {
        const current = receipts.snapshot();
        const envelopes = current.rawTools?.refusedEnvelopes;
        const boundEnvelopes =
          Array.isArray(envelopes) &&
          envelopes.length > 0 &&
          new Set(envelopes.map((envelope) => envelope.callId)).size === envelopes.length &&
          envelopes.every(
            (envelope) =>
              envelope.threadId === state.threadId &&
              envelope.turnId === lastTurn.id &&
              typeof envelope.callId === 'string' &&
              !!envelope.callId.trim() &&
              !current.rawTools!.calls.some((call) => call.callId === envelope.callId),
          );
        return (
          current.envelopeOnlyFailure === true &&
          boundEnvelopes &&
          requestsSettled &&
          !unresolvedStart &&
          activeRpcRequests === 0 &&
          state.busy === false &&
          state.turnStarted === false &&
          state.activeTurns.size === 0 &&
          typeof lastTurn.id === 'string' &&
          !!lastTurn.id.trim() &&
          state.currentTurnId === lastTurn.id &&
          ['completed', 'interrupted', 'failed'].includes(lastTurn.status!) &&
          (state.lastTurn?.turn?.id ?? state.lastTurn?.id) === lastTurn.id &&
          (state.lastTurn?.turn?.status ?? state.lastTurn?.status) === lastTurn.status &&
          (state.threadStatus === 'idle' || (state.threadStatus as { type?: string } | null)?.type === 'idle') &&
          state.pendingRequests.length === 0 &&
          state.pendingRequest === null &&
          current.pending.length === 0 &&
          Array.isArray(current.rawTools?.pending) &&
          current.rawTools.pending.length === 0
        );
      };
      // This audit-only refusal permits resource cleanup only with independent idle lifecycle proof.
      // Its raw ledger stays failed; the retained record is never a Stop confirmation.
      if (
        auditError !== 'original code-mode envelope is outside the supported single literal call shape' ||
        typeof record.launchId !== 'string' ||
        !record.launchId.trim() ||
        !state.threadId ||
        !idle() ||
        !ownsLaunch() ||
        Date.now() >= deadline
      )
        return unresolved(auditError);
      const cleanup = {
        format: 1,
        ref,
        launchId: record.launchId,
        threadId: state.threadId,
        holderPid: process.pid,
        appPid: child.pid,
        receiptFile,
        auditError,
        deadlineAt: deadline,
        requestedAt: new Date().toISOString(),
        appClosed: false,
        holderExitRequested: false,
        terminal: {
          lastTurn,
          busy: state.busy,
          activeTurns: [...state.activeTurns],
          pendingRequests: state.pendingRequests,
          commands: snapshot.commands,
          rawTools: snapshot.rawTools,
        },
      };
      const persist = (value: unknown) =>
        withSessionLaunch(ref, env, () => {
          if (!ownsLaunch()) return false;
          patchSession(
            ref,
            { state: 'failed', stopConfirmed: false, stopError: auditError, failedStopCleanup: value },
            env,
          );
          const fd = openSync(file, 'r+');
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          return true;
        });
      try {
        if (!persist(cleanup) || Date.now() >= deadline) return unresolved(auditError);
        closingApp = true;
        child.stdin.end();
        if (!(await waitUntil(() => appClose !== null))) return unresolved(auditError);
        await appClosed;
        if (!idle() || !ownsLaunch() || Date.now() >= deadline) return unresolved(auditError);
        if (
          !persist({
            ...cleanup,
            appClosed: true,
            appClose,
            closedAt: new Date().toISOString(),
            holderExitRequested: true,
          }) ||
          Date.now() >= deadline
        )
          return unresolved(auditError);
      } catch (caught) {
        const error = caught as NodeJS.ErrnoException;
        receipts.fail(`failed Stop resource cleanup failed: ${error.message}`);
        log(`failed Stop resource cleanup retained holder: ${error.message}`);
        return unresolved(auditError);
      }
      setTimeout(() => {
        cleanupHeld();
        process.exit(1);
      }, 50);
      return {
        ok: false,
        attempted: true,
        stopped: false,
        launchId: record.launchId,
        note: auditError,
        receiptFile,
        appClosed: true,
        holderExitRequested: true,
      };
    }
    if (unresolvedStart) return unresolved(unresolvedStart);
    if (receipts.snapshot().pending.length) {
      receipts.append('stop/waiting-commands', { itemIds: receipts.snapshot().pending });
      if (!(await waitUntil(() => !!receipts.snapshot().error || !receipts.snapshot().pending.length)))
        return unresolved('active command outcomes were not confirmed before the Stop deadline; no interrupt issued');
      if (receipts.snapshot().error) return unresolved(receipts.snapshot().error);
    }
    if (receipts.snapshot().rawTools?.pending.length) {
      receipts.append('stop/waiting-original-tools', { callIds: receipts.snapshot().rawTools!.pending });
      if (!(await waitUntil(() => !!receipts.snapshot().error || !receipts.snapshot().rawTools!.pending.length)))
        return unresolved(
          'original selected tool receipts were not confirmed before the Stop deadline; no interrupt issued',
        );
      if (receipts.snapshot().error) return unresolved(receipts.snapshot().error);
    }
    if (Date.now() >= deadline) return unresolved('Stop deadline elapsed before interrupt');
    const turnIds = [...state.activeTurns].filter((id): id is string => typeof id === 'string' && Boolean(id.trim()));
    await Promise.all(
      turnIds.map(async (turnId) => {
        if (interruptedTurns.has(turnId)) return;
        interruptedTurns.set(turnId, 'interrupt outcome pending');
        try {
          const answer = (await rpc.request(
            'turn/interrupt',
            { threadId: state.threadId, turnId },
            Math.max(1, deadline - Date.now()),
          )) as CodexRpcMessage;
          interruptedTurns.set(turnId, answer.error ? (answer.error.message ?? 'interrupt refused') : null);
          receipts.append('stop/interrupt', { turnId, error: interruptedTurns.get(turnId) });
        } catch (caught) {
          const error = caught as NodeJS.ErrnoException;
          interruptedTurns.set(turnId, error.message);
          receipts.append('stop/interrupt', { turnId, error: error.message });
        }
      }),
    );
    const interruptError = [...interruptedTurns.values()].find(Boolean);
    if (interruptError) return unresolved(interruptError);
    if (
      !(await waitUntil(
        () =>
          !!receipts.snapshot().error ||
          (!state.activeTurns.size &&
            !receipts.snapshot().pending.length &&
            !receipts.snapshot().rawTools?.pending.length),
      ))
    )
      return unresolved('terminal turn/command outcomes were not confirmed before the Stop deadline');
    if (receipts.snapshot().error) return unresolved(receipts.snapshot().error);
    if (!ownsLaunch()) return unresolved('Codex launch ownership changed during Stop');
    if (Date.now() >= deadline) return unresolved('Stop deadline elapsed before app-server finalization');
    closingApp = true;
    child.stdin.end();
    if (!(await waitUntil(() => appClose !== null)))
      return unresolved('app-server exit and output closure were not confirmed');
    await appClosed;
    if (Date.now() >= deadline) return unresolved('Stop deadline elapsed before durable confirmation');
    const snapshot = receipts.snapshot();
    if (
      snapshot.error ||
      snapshot.pending.length ||
      snapshot.rawTools?.pending.length ||
      state.activeTurns.size ||
      appClose!.code !== 0
    )
      return unresolved(snapshot.error ?? 'app-server closure did not preserve terminal command accounting');
    if (!ownsLaunch()) return unresolved('Codex launch ownership changed before Stop confirmation');
    if (observed && !(await waitUntil(() => observed!.flush())))
      return unresolved('Codex observation history could not be saved before Stop confirmation');
    if (
      !receipts.append('stop/confirmed', {
        threadId: state.threadId,
        launchId: expectedLaunch,
        holderPid: process.pid,
        appPid: child.pid,
        commands: snapshot.commands,
        rawTools: snapshot.rawTools,
        appClose,
        deadlineAt: deadline,
        originalToolReceipt: 'not synthesized',
      })
    )
      return unresolved(receipts.snapshot().error);
    if (Date.now() >= deadline) return unresolved('Stop deadline elapsed while persisting confirmation');
    if (!patchHeld(ref, { stopConfirmed: true, stopError: null }, env))
      return unresolved('Codex launch ownership changed before Stop confirmation was recorded');
    setTimeout(() => {
      cleanupHeld();
      process.exit(0);
    }, 50);
    return { ok: true, attempted: true, stopped: true, launchId: expectedLaunch, receiptFile };
  }

  const listenHolder = () =>
    new Promise<void>((resolve, reject) => {
      server!.on('error', reject);
      server!.listen(sock, () => {
        const entry = lstatSync(sock);
        ownedSocket = { dev: entry.dev, ino: entry.ino };
        try {
          chmodSync(sock, 0o600);
        } catch {
          /* platform without chmod on a socket */
        }
        log(`listen ${sock}`);
        resolve();
      });
    });

  try {
    const init = (await rpc.request('initialize', codexInitParams(record, env), INIT_TIMEOUT_MS)) as CodexRpcMessage;
    if (init.error) throw new Error(init.error.message ?? JSON.stringify(init.error));
    log('initialize ok');

    try {
      const lim = (await rpc.waitNotification(
        'account/rateLimits/updated',
        () => true,
        limitWaitMs(env),
      )) as CodexRpcMessage;
      state.rateLimits = lim.params ?? null;
    } catch {
      log('rateLimits: no notification — not a refusal');
    }
    if (rateLimitReached(state.rateLimits)) {
      const note = rateLimitNote(state.rateLimits);
      failHold(`Codex account limit${note ? `: ${note}` : ''} — lift deferred until reset`);
      return;
    }

    if (record.model) {
      try {
        const listed = (await rpc.request(
          'model/list',
          { includeHidden: true },
          MODEL_LIST_TIMEOUT_MS,
        )) as CodexRpcMessage;
        const ids = listedModels(listed.result).map((m) => m.model);
        if (ids.length && !ids.includes(record.model)) {
          failHold(`model «${record.model}» is unknown to app-server (model/list)`);
          return;
        }
      } catch (caught) {
        const err = caught as NodeJS.ErrnoException;
        log(`model/list: ${err.message} — check skipped`);
      }
    }

    // No `config.mcp_servers` override: the isolated home removed the merge it existed for.
    // `bypass_hook_trust` is this request's override — the CLI flag does not reach app-server.
    const config: Record<string, unknown> = threadStartConfig(record);
    if (record.canonicalSkillsDir) {
      const skills = (await rpc.request(
        'skills/list',
        { cwds: [record.cwd], forceReload: true },
        NAME_SET_TIMEOUT_MS,
      )) as CodexRpcMessage;
      if (skills.error)
        throw new Error(`cannot establish canonical skills: ${skills.error.message ?? 'skills/list refused'}`);
      const suppressed = canonicalSkillOverrides(skills.result, record.canonicalSkillsDir);
      if (suppressed.length) config['skills.config'] = suppressed;
      log(`canonical skills: ${record.canonicalSkillsDir}; personal duplicates suppressed=${suppressed.length}`);
    }
    const startParams: Record<string, unknown> = {
      cwd: record.cwd,
      sandbox: record.sandbox,
      approvalPolicy: record.approvalPolicy,
      model: record.model,
      config,
    };
    const startMethod = record.resumeThreadId ? 'thread/resume' : 'thread/start';
    if (env.PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS === '1') {
      if (record.resumeThreadId) throw new Error('Experimental raw tool receipts require a fresh native thread');
      config['features.stable_environment_tools'] = false;
      startParams.experimentalRawEvents = true;
    }
    if (record.resumeThreadId) {
      startParams.threadId = record.resumeThreadId;
      startParams.excludeTurns = !record.initialPrompt;
    } else if (record.addDirs?.length) startParams.runtimeWorkspaceRoots = record.addDirs;
    const started = (await rpc.request(startMethod, startParams, THREAD_START_TIMEOUT_MS)) as CodexRpcMessage;
    if (started.error) throw new Error(started.error.message ?? JSON.stringify(started.error));
    state.threadId = started.result?.thread?.id ?? started.result?.id;
    if (typeof state.threadId !== 'string' || !/^\S+$/u.test(state.threadId))
      throw new Error(`${startMethod} did not return a thread id`);
    if (record.nativeAdmissionSchema === 1 && started.result?.thread?.id !== state.threadId) {
      throw new GateError(`${startMethod} did not return an owned native thread object`);
    }
    if (record.resumeThreadId && state.threadId !== record.resumeThreadId) {
      throw new Error('thread/resume returned a different thread; refusing to replace the owner');
    }
    patchHeld(
      ref,
      { threadId: state.threadId, rolloutPath: started.result?.thread?.path ?? record.rolloutPath ?? null },
      env,
    );
    let actualStore: string | null = null;
    try {
      if (
        record.codexHome &&
        appEnvironment.CODEX_HOME &&
        realpathSync(record.codexHome) === realpathSync(appEnvironment.CODEX_HOME)
      )
        actualStore = realpathSync(appEnvironment.CODEX_HOME);
    } catch {
      /* Missing actual store provenance remains unresolved; the route is unchanged. */
    }
    if (
      record.nativeAdmissionSchema === 1 &&
      actualStore &&
      appProcess &&
      record.launchId &&
      record.home &&
      record.task &&
      record.address &&
      started.result?.thread?.id === state.threadId
    ) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new GateError('Codex native API process exited before provenance publication');
      publishCodexNativeAdmission(
        ref,
        {
          version: recordVersion(file),
          launchId: record.launchId,
          home: record.home,
          task: record.task,
          address: record.address,
          nativeStore: actualStore,
          nativeId: state.threadId,
          process: appProcess,
          method: startMethod,
        },
        env,
      );
    } else if (record.nativeAdmissionSchema === 1) {
      patchHeld(
        ref,
        {
          nativeAdmissionUnknown: {
            harness: 'codex',
            nativeId: state.threadId,
            reason: 'owned app-server birth, actual CODEX_HOME or managed launch context is unavailable',
          },
        },
        env,
      );
      throw new GateError('Managed Codex launch cannot prove its owned native API process and actual store');
    }
    verifyThreadProfile(record, started.result, log);
    if (
      startMethod === 'thread/start' &&
      started.result?.cwd === record.cwd &&
      path.isAbsolute(record.cwd!) &&
      rawLocalStartup
    )
      receipts.context('thread/accepted', {
        launchId: record.launchId,
        threadId: state.threadId,
        cwd: started.result!.cwd,
        profile: 'fixed-single-local',
      });
    const echoedEffort = started.result?.reasoningEffort;
    log(
      echoedEffort
        ? `${startMethod} ${state.threadId} reasoningEffort=${echoedEffort}`
        : `${startMethod} ${state.threadId}`,
    );

    try {
      const named = (await rpc.request(
        'thread/name/set',
        { threadId: state.threadId, name: record.name ?? ref },
        NAME_SET_TIMEOUT_MS,
      )) as CodexRpcMessage;
      state.nameSet = !named.error;
      if (named.error) log(`thread/name/set: ${named.error.message ?? 'refused'} — name layer unobserved`);
    } catch (caught) {
      const err = caught as NodeJS.ErrnoException;
      state.nameSet = false;
      log(`thread/name/set: ${err.message} — name layer unobserved`);
    }

    if (record.role === 'orchestrator' && !record.resumeThreadId) {
      const injected = (await rpc.request(
        'thread/inject_items',
        {
          threadId: state.threadId,
          items: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: record.initialPrompt ?? record.prompt }],
            },
          ],
        },
        THREAD_START_TIMEOUT_MS,
      )) as CodexRpcMessage;
      if (injected.error)
        throw new Error(
          `cannot preserve original assignment: ${injected.error.message ?? 'thread/inject_items refused'}`,
        );
      record.initialAssignmentInjected = true;
    }

    patchHeld(
      ref,
      {
        holderPid: process.pid,
        appPid: child.pid,
        rpcSocket: sock,
        threadId: state.threadId,
        rolloutPath: started.result?.thread?.path ?? record.rolloutPath ?? null,
        initialAssignmentInjected: record.initialAssignmentInjected === true,
        nameSet: state.nameSet,
        rateLimits: state.rateLimits,
        methodsCalled,
        state: 'starting',
        busy: true,
      },
      env,
    );

    await listenHolder();
    if (firstTurnBinding) {
      patchHeld(ref, { state: 'binding', busy: false }, env);
      log('thread waiting for bus owner binding before its first turn');
      await firstTurnBinding;
      log('bus owner bound; starting first turn');
    }

    const originalAssignmentInjected = record.initialAssignmentInjected && !record.resumeThreadId;
    const firstPrompt = originalAssignmentInjected
      ? 'Begin the original assignment already recorded in this conversation. Read the mailbox before doing its work and follow its approval boundaries.'
      : record.resumeThreadId && record.initialPrompt
        ? recoveryPrompt(record, started.result)
        : record.prompt;
    const firstRequestAt = Date.now();
    // Both roles use turn/start so bus tools stay on the participant thread; read-only is the
    // sandbox, and effort rides on thread/start config and here.
    const first = await requestTurn(
      'turn/start',
      {
        threadId: state.threadId,
        ...(record.effort ? { effort: record.effort } : {}),
        input: [{ type: 'text', text: firstPrompt }],
      },
      TURN_STARTED_TIMEOUT_MS,
      originalAssignmentInjected ? (record.initialPrompt ?? record.prompt) : undefined,
    );
    if (first.error) throw new Error(first.error.message ?? JSON.stringify(first.error));
    state.currentTurnId = first.result?.turn?.id ?? first.result?.id ?? state.currentTurnId;
    state.busy = true;

    const turnStartedRemaining = Math.max(1, TURN_STARTED_TIMEOUT_MS - (Date.now() - firstRequestAt));
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        pred: () => state.turnStarted,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('the first turn did not start'));
      }, turnStartedRemaining);
      waiters.add(waiter);
      if (state.turnStarted) {
        waiters.delete(waiter);
        clearTimeout(timer);
        resolve();
      }
    });

    patchHeld(
      ref,
      {
        // Not a literal: turn/started and turn/completed can arrive in one stdout
        // chunk, and the completed handler has then already written busy: false.
        busy: state.busy,
        threadId: state.threadId,
        holderPid: process.pid,
        appPid: child.pid,
        rpcSocket: sock,
        nameSet: state.nameSet,
        turns: state.turns,
        rateLimits: state.rateLimits,
        methodsCalled,
        error: null,
      },
      env,
    );
    log('alive');
  } catch (caught) {
    const err = caught as NodeJS.ErrnoException;
    failHold(err.message);
  }
}
