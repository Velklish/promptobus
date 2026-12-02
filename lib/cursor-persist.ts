import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { run, runAsync } from './exec.js';
import { shellQuote } from '../dist/fs/shell.js';
import { GateError } from '../dist/index.js';
import { createHarnessRegistry } from './harness-registry.js';
import { readPrivate, recordOf, sameRecordVersion, writePrivate } from './service-state.js';
import { taskExists, withTaskLock } from './store.js';
import { PROMPTOBUS_SERVER } from './contract.js';
import type { HarnessSessionRecord } from './harness-registry.js';

interface CursorSessionRecord extends HarnessSessionRecord {
  sessionName?: string | null;
  tmuxServer?: string;
  cwd?: string;
  chatId?: string | null;
  transcript?: string;
  panePid?: number | null;
  workspaceHash?: string | null;
}
interface TmuxSession {
  name: string;
  attached: number;
  created: number;
  panePid: number | null;
  managed: boolean;
  hash: string | null;
  chatId: string | null;
  task: string | null;
  address: string | null;
}
interface LiftSessionResult {
  ok: boolean;
  session: TmuxSession | null;
  paneStarted: boolean;
  launchPane: string;
  error?: string;
  failure?: unknown;
}
interface TmuxOptions {
  server?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer | null;
}
interface TmuxContext {
  server: string;
  env: NodeJS.ProcessEnv;
}
interface ProcessReadResult {
  status: number | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
  error?: Error | null;
  signal?: NodeJS.Signals | null;
}
interface McpConfig {
  mcpServers?: Record<string, { type?: string; command?: unknown; args?: unknown } | null | undefined>;
}
type CursorRecord = CursorSessionRecord | null | undefined;
// Cursor: the persist session.
// [reference/05-drivers.md#cursor-the-persist-session](../docs/reference/05-drivers.md#cursor-the-persist-session)

/** Environment variable that marks the session for process reap and contact-point handoff. */
export const SESSION_ENV_VAR = 'PROMPTOBUS_CURSOR_SESSION';

/** Tmux server persist sessions live on. The name is `persist`'s own and is not changed: participants
 * share a server so a person needs `agent persist list` and nothing in the environment. */
export const CURSOR_TMUX_SERVER = 'cursor-agent';

/** Harness name the registry is keyed by — the same string the driver declares as its id. */
const CURSOR_HARNESS = 'cursor';

/** Server of one-shot pty provider panes. Its own, because a pane is lift machinery rather than a
 * participant session: it has no place in `agent persist list`. */
export const LAUNCH_TMUX_SERVER = 'promptobus-launch';

/** `persist` lifts its server with `TMUX_TMPDIR=/tmp`, and talk with it must come from there: the
 * socket is looked up by that variable, whose default differs across systems. */
export const TMUX_TMPDIR = '/tmp';

/** Options the mechanism stamps on ITS sessions. The server is shared, so "stop everything found"
 * would take a person's own work: `inspect` and cleanup tell ours apart by these. */
export const TASK_OPT = '@promptobus_task';
export const ADDRESS_OPT = '@promptobus_address';

/** Pause between pasting text and `Enter`. Without it Enter is LOST and the text glues onto the next
 * message; measured, every run passed at 0.3–0.4 s, and this is the top of the measurement. */
export const ENTER_PAUSE_MS = 400;

/** How long we wait for the input field to empty: a broken case is the ceiling, a normal one is a tick or two. */
export const INPUT_WAIT_MS = 5_000;
export const INPUT_STEP_MS = 100;
export const ENTER_SETTLE_MS = 400;

/** Ceiling of SILENCE in the transcript, not of a turn's total time — a real turn runs for minutes.
 * It kills nothing: the threshold gives `inspect` a verdict, and the decision stays with a person. */
export const TURN_IDLE_MS = 180_000;

/** Window in which an injection counts as a started turn while the transcript is silent after it:
 * measured 3.09 and 8.03 s to the first line, and without it the warden would wake twice. */
export const INJECT_GRACE_MS = 20_000;

/** How long we wait for the persist session to appear in the tmux list; measured 1.17–1.39 s. The
 * wait form is `{tries, delayMs}`, the same as the neighbouring driver's `awaitOptions`. */
export const LIFT_TRIES = 240;
export const LIFT_STEP_MS = 250;

/** How long we wait for the session to vanish after `persist stop`. Measurement of stop itself: 0.14–0.15 s. */
export const STOP_TIMEOUT_MS = 10_000;
export const STOP_STEP_MS = 100;

/** Suite seam: the live silence threshold is measured in minutes and there is nothing to wait those
 * out in the suite. Read only here; unset in life, so the threshold stays live. */
export function turnIdleMs(env = process.env) {
  const named = Number(env.PROMPTOBUS_CURSOR_IDLE_MS);
  return Number.isFinite(named) && named > 0 ? named : TURN_IDLE_MS;
}

// --- session registry ---------------------------------------------------------------

/** Registry of OUR persist sessions. The shared registry owns the record format and the atomic
 * write; this file keeps only Cursor's tmux and buffer sidecars. */
export function cursorUserHome(env = process.env) {
  const named = String(env.PROMPTOBUS_CURSOR_USER_HOME ?? '').trim();
  return named || path.join(homedir(), '.cursor');
}

function launchScriptFile(ref: string, env = process.env): string {
  return path.join(sessionsDir(env), sessionKey(ref) + '.launch.sh');
}

export function lockFile(ref: string, env = process.env): string {
  return path.join(sessionsDir(env), sessionKey(ref) + '.inject.lock');
}

export function cursorAssignment(nonce: string) {
  const file = `.cursor/promptobus-${nonce}.md`;
  return { file, argument: `Read the complete task instructions in ${file} before doing any work.` };
}

const cursorRegistry = createHarnessRegistry<CursorSessionRecord>({
  harness: CURSOR_HARNESS,
  onDrop(record) {
    const bootstrap = record.nativeBootstrap;
    if (
      typeof record.nativePersistNonce !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(record.nativePersistNonce) ||
      !recordOf(record.nativeCommand) ||
      typeof record.nativeCommand.cwd !== 'string' ||
      !recordOf(bootstrap) ||
      typeof bootstrap.version !== 'string'
    )
      return;
    const file = path.join(record.nativeCommand.cwd, cursorAssignment(record.nativePersistNonce).file);
    if (
      file === bootstrap.file &&
      sameRecordVersion({ file, version: bootstrap.version }) &&
      realpathSync(file) === file
    )
      rmSync(file);
  },
  sidecars: (ref, env): string[] => [
    launchScriptFile(ref, env),
    lockFile(ref, env),
    bufferFile(ref, env),
    injectionActivityFile(ref, env),
  ],
});

export const cursorStateHome = cursorRegistry.stateHome;
export const sessionsDir = cursorRegistry.sessionsDir;
export const sessionKey = cursorRegistry.sessionKey;
export const sessionFile = cursorRegistry.sessionFile;
export const readSession = cursorRegistry.readSession;
export const writeSession = cursorRegistry.writeSession;
export const patchSession = cursorRegistry.patchSession;
export const dropSession = cursorRegistry.dropSession;
export const pidAlive = cursorRegistry.pidAlive;

export function injectionActivityFile(ref: string, env = process.env): string {
  return path.join(sessionsDir(env), sessionKey(ref) + '.injection');
}

/** Activity is separate from the native ownership record; a queued turn must not invalidate its proof. */
export function markInjected(record: CursorSessionRecord, env = process.env): boolean {
  if (
    typeof record.home !== 'string' ||
    typeof record.task !== 'string' ||
    !taskExists(record.home, record.task) ||
    typeof record.launchId !== 'string' ||
    !record.launchId ||
    !record.chatId
  )
    return false;
  return withTaskLock(record.home, record.task, () => {
    const current = readSession(record.ref, env);
    if (
      !current ||
      current.ref !== record.ref ||
      current.launchId !== record.launchId ||
      current.chatId !== record.chatId ||
      current.home !== record.home ||
      current.task !== record.task ||
      current.address !== record.address ||
      current.sessionName !== record.sessionName
    )
      return false;
    writePrivate(injectionActivityFile(record.ref, env), {
      ref: record.ref,
      launchId: record.launchId,
      chatId: record.chatId,
      injectedAt: new Date().toISOString(),
    });
    return true;
  });
}

function injectedAt(record: CursorRecord, env: NodeJS.ProcessEnv): number {
  if (!record?.ref || !record.launchId || !record.chatId) return NaN;
  try {
    const activity = readPrivate(injectionActivityFile(record.ref, env));
    return recordOf(activity) &&
      activity.ref === record.ref &&
      activity.launchId === record.launchId &&
      activity.chatId === record.chatId &&
      typeof activity.injectedAt === 'string'
      ? Date.parse(activity.injectedAt)
      : NaN;
  } catch {
    return NaN;
  }
}

export function sessionRevision(ref: string, env = process.env): string | null {
  try {
    const value = statSync(sessionFile(ref, env), { bigint: true });
    return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String).join(':');
  } catch {
    return null;
  }
}

/** How long a lock is considered live without its process: an injection takes a second, a broken
 * one about five, and a minute is ten times smaller than the participant silence threshold. */
export const LOCK_STALE_MS = 60_000;

/** Take the inject lock or say who holds it. **An ownerless lock is taken over**: a writer that dies
 * between take and drop would otherwise refuse every later delivery into that session. */
function takeLock(file: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, { flag: 'wx' });
      return { ok: true };
    } catch {
      // Lock is taken — see whether its holder is alive.
    }
    let held: { pid?: number; at?: string } | null = null;
    try {
      held = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      held = null;
    }
    const age = Date.now() - Date.parse(held?.at ?? '');
    const alive = pidAlive(Number(held?.pid));
    if (alive && !(Number.isFinite(age) && age > LOCK_STALE_MS)) {
      return {
        ok: false,
        error:
          `process ${held?.pid ?? '(pid not named)'} is already writing into this session — two injections at once would glue ` +
          `into one message. The lock drops itself; if it is stuck, drop it by hand: ${file}`,
      };
    }
    rmSync(file, { force: true });
  }
  return {
    ok: false,
    error: `inject lock cannot be taken: someone else grabbed it between the two attempts — ${file}`,
  };
}

/** File the text leaves through into the tmux buffer: multiline does not ride through argv. */
function bufferFile(ref: string, env = process.env): string {
  return path.join(sessionsDir(env), `${sessionKey(ref)}.buf`);
}

async function settle(ms: number) {
  await new Promise((r) => {
    setTimeout(r, ms);
  });
}

// --- binaries: PATH, then the install directories ------------------------------------

/** Where a Cursor install puts binaries besides PATH; tmux is looked for there too. */
const CURSOR_INSTALL_DIRS = ['~/.local/bin', '/opt/homebrew/bin', '/usr/local/bin'];

/** Suite seam: replaces `CURSOR_INSTALL_DIRS`, whose absolute entries no sandboxed HOME covers. */
const INSTALL_DIRS_VAR = 'PROMPTOBUS_CURSOR_INSTALL_DIRS';

export const TMUX_NOT_FOUND =
  'not found in PATH or in the known install locations ' + `(${CURSOR_INSTALL_DIRS.join(', ')})`;

function expandHomeDir(dir: string, home: string) {
  return dir.startsWith('~/') ? path.join(home, dir.slice(2)) : dir;
}

export function binInDir(dir: string, bin: string) {
  const p = path.join(dir, bin);
  try {
    if (!existsSync(p)) return null;
    if (process.platform === 'win32') return p;
    if (statSync(p).mode & 0o111) return p;
  } catch {
    /* gone between checks */
  }
  return null;
}

export function searchPath({ env = process.env, home = homedir() } = {}) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathDirs = String(env.PATH || env.Path || '')
    .split(sep)
    .filter(Boolean);
  const named = env[INSTALL_DIRS_VAR];
  const installs = named === undefined ? CURSOR_INSTALL_DIRS : String(named).split(sep).filter(Boolean);
  const extra = installs.map((d) => expandHomeDir(d, home));
  return { sep, dirs: [...pathDirs, ...extra] };
}

/** The tmux every call runs, by absolute path, or `null`: the search the lift's check makes.
 * [reference/05-drivers.md#cursor-tmux-by-absolute-path](../docs/reference/05-drivers.md#cursor-tmux-by-absolute-path) */
export function tmuxBin({ env = process.env } = {}) {
  for (const dir of searchPath({ env }).dirs) {
    const hit = binInDir(dir.replace(/^"|"$/g, ''), 'tmux');
    if (hit) return hit;
  }
  return null;
}

// --- talk with tmux -----------------------------------------------------------------

/** Tmux call on the named server, with the caller's environment. `-f /dev/null`, the same flag
 * `persist` uses: a person's `~/.tmux.conf` would otherwise change what the mechanism pastes and reads. */
export function tmux(
  args: string[],
  { server = CURSOR_TMUX_SERVER, env = process.env, input = null }: TmuxOptions = {},
): ProcessReadResult {
  const bin = tmuxBin({ env });
  if (!bin) return { status: null, stdout: '', stderr: '', error: new Error(TMUX_NOT_FOUND) };
  return run(bin, ['-u', '-L', server, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
    env: { ...env, TMUX_TMPDIR },
    ...(input === null ? {} : { input }),
  });
}

/** Fields tmux returns session state by, and the separator between them: there is no need to parse
 * the human text of `persist list`. No paths are listed — a separator can appear in one. */
const LIST_SEP = '|';
const LIST_FIELDS = [
  '#{session_name}',
  '#{session_attached}',
  '#{session_created}',
  '#{pane_pid}',
  '#{@cursor_managed}',
  '#{@cursor_workspace_hash}',
  '#{@cursor_chat_id}',
  `#{${TASK_OPT}}`,
  `#{${ADDRESS_OPT}}`,
];

/** The two no-server wordings measured on tmux 3.6b, matched by stable substring rather than by
 * the socket path they carry, which differs on every call. */
function isNoServerLine(line: string) {
  return (
    line.includes('no server running on') ||
    (line.includes('error connecting to') && line.includes('No such file or directory'))
  );
}

/** Server sessions, machine-readable, and `missing` when tmux could not be run, or exited
 * non-zero without a measured no-server line — a live server could still be behind that. */
export function readTmuxSessions({ server = CURSOR_TMUX_SERVER, env = process.env } = {}):
  | { sessions: TmuxSession[]; missing: null }
  | { sessions: null; missing: string } {
  const r = tmux(['list-sessions', '-F', LIST_FIELDS.join(LIST_SEP)], { server, env });
  return parseTmuxSessions(r);
}

/** Stop preflight yields while tmux runs, so another participant can issue its shutdown. */
export async function readTmuxSessionsAsync({
  server = CURSOR_TMUX_SERVER,
  env = process.env,
  timeoutMs = STOP_TIMEOUT_MS,
  deadlineAt,
}: {
  server?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  deadlineAt?: number;
} = {}) {
  const bin = tmuxBin({ env });
  const remaining = deadlineAt === undefined ? timeoutMs : Math.min(timeoutMs, deadlineAt - Date.now());
  if (deadlineAt !== undefined && remaining <= 0)
    return { sessions: null, missing: 'Stop deadline elapsed before native observation' };
  const r = bin
    ? await runAsync(bin, ['-u', '-L', server, '-f', '/dev/null', 'list-sessions', '-F', LIST_FIELDS.join(LIST_SEP)], {
        encoding: 'utf8',
        env: { ...env, TMUX_TMPDIR },
        timeoutMs: remaining,
      })
    : { status: null, stdout: '', stderr: '', error: new Error(TMUX_NOT_FOUND) };
  return parseTmuxSessions(r);
}

function parseTmuxSessions(
  r: ProcessReadResult,
): { sessions: TmuxSession[]; missing: null } | { sessions: null; missing: string } {
  if (r.error) return { sessions: null, missing: `tmux could not be run: ${r.error.message}` };
  if (r.status !== 0) {
    const line = String(r.stderr ?? '')
      .split('\n')[0]
      .trim();
    if (isNoServerLine(line)) return { sessions: [], missing: null };
    return { sessions: null, missing: `tmux list-sessions exited ${r.status ?? r.signal}: ${line || '(no stderr)'}` };
  }
  const sessions = String(r.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, attached, created, panePid, managed, hash, chatId, task, address] = line.split(LIST_SEP);
      return {
        name,
        attached: Number(attached) || 0,
        created: Number(created) || 0,
        panePid: Number(panePid) || null,
        managed: managed === '1',
        hash: hash || null,
        chatId: chatId || null,
        task: task || null,
        address: address || null,
      };
    });
  return { sessions, missing: null };
}

/** The list alone, for the lift: a tmux that cannot run fails its `new-session` with the reason. */
export function tmuxSessions({ server = CURSOR_TMUX_SERVER, env = process.env } = {}) {
  return readTmuxSessions({ server, env }).sessions ?? [];
}

function optionWriteError(r: ProcessReadResult | null | undefined) {
  if (!r?.error && r?.status === 0) return null;
  return r?.error?.message ?? (String(r?.stderr ?? '').trim() || `code ${r?.status}`);
}

/** Read one user option back. An unset option is exit 1 `invalid option: @…` on tmux 3.6b;
 * any other non-zero is unreadable and is not treated as an empty server. */
function optionRead(name: string, opt: string, env: NodeJS.ProcessEnv) {
  const r = tmux(['show-options', '-t', name, '-v', opt], { env });
  if (!r.error && r.status === 0) {
    return { value: String(r.stdout ?? '').replace(/\n$/, ''), absent: false, detail: null };
  }
  const detail = r.error?.message ?? (String(r.stderr ?? '').trim() || `code ${r.status}`);
  return { value: null, absent: detail === `invalid option: ${opt}`, detail };
}

/** Set one mark, read it back, try once more, then refuse. The refusal names the option. */
function stampMark(name: string, opt: string, value: string, env: NodeJS.ProcessEnv) {
  const write = () => tmux(['set-option', '-t', name, opt, value], { env });
  let why = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    why = optionWriteError(write());
    if (why) continue;
    const read = optionRead(name, opt, env);
    if (read.value === value) return null;
    why = read.absent
      ? `set-option exited 0 and ${opt} was absent (${read.detail})`
      : `set-option exited 0 and ${opt} was ${read.detail ? `unreadable (${read.detail})` : `not ${JSON.stringify(value)}`}`;
  }
  return `${opt} did not take on persist session ${name}: ${why} — native cleanup belongs to the owned launch`;
}

/** One session by name, or `null` when the server does not have it. A tmux that could not be run
 * refuses instead: `null` there would read a live session as gone. */
export function findSession(name: string | null | undefined, { server = CURSOR_TMUX_SERVER, env = process.env } = {}) {
  if (!name) return null;
  const { sessions, missing } = readTmuxSessions({ server, env });
  if (missing) throw new GateError(`${missing} — the state of persist session ${name} cannot be read`);
  return sessions!.find((s) => s.name === name) ?? null;
}

/** Working-directory hash `persist` stamps on its session — how ours is found among foreigners.
 * **The path is taken RESOLVED**: on macOS `$TMPDIR` is a symlink, and the hashes differ. */
export function workspaceHash(cwd: unknown) {
  let flat = String(cwd);
  try {
    flat = realpathSync(flat);
  } catch {
    // The directory is not there yet, or it is unreachable — hash as-is: our session
    // then simply will not be found, and lift will say so with a refuse.
  }
  return createHash('sha256').update(flat).digest('hex').slice(0, 10);
}

/** What is visible in the pane now. Read for the input field and the running-turn label. */
export function capturePane(name: string, { server = CURSOR_TMUX_SERVER, env = process.env } = {}) {
  const r = tmux(['capture-pane', '-p', '-t', name], { server, env });
  if (r.error || r.status !== 0) return null;
  return String(r.stdout ?? '');
}

/** TUI labels the input protocol rests on. Neither is a documented interface — Cursor's TUI has no
 * version — so they are gathered in one place: if it breaks, it is fixed by a string. */
const INPUT_PROMPT = '→ ';
const INPUT_PLACEHOLDER = 'Add a follow-up';
const BUSY_LINE = 'ctrl+c to stop';

/** Text standing in the pane input field; an empty field is the prompt with no text. **The running-
 * turn label lives on the SAME line**, so unstripped it makes every running turn read as occupied. */
export function inputText(pane: string) {
  const lines = pane.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith(INPUT_PROMPT)) continue;
    let text = line.slice(INPUT_PROMPT.length).trim();
    if (text.endsWith(BUSY_LINE)) text = text.slice(0, -BUSY_LINE.length).trim();
    return text === INPUT_PLACEHOLDER ? '' : text;
  }
  return '';
}

// --- lift ---------------------------------------------------------------------------

// Names `-u` unsets do not go into assignments: `env` applies arguments left to right,
// and `TMUX=…` after `-u` would put a foreign session back.
const LAUNCH_UNSET = ['TMUX', 'TMUX_PANE'];

/** Pty provider pane script. The environment is materialised HERE: the pane inherits the tmux SERVER
 * environment, which a previous lift may have set. `env -u` guards a foreign `TMUX`. */
export function launchScript({ bin, argv, env }: { bin: string; argv: string[]; env?: NodeJS.ProcessEnv }) {
  const drop = new Set(LAUNCH_UNSET);
  const assignments = Object.entries(env ?? {})
    .filter(([k, v]) => v !== undefined && v !== null && !drop.has(k) && !k.startsWith('PROMPTOBUS_ROOT_'))
    .map(([k, v]) => `${k}=${shellQuote(String(v))}`);
  const unsetFlags = LAUNCH_UNSET.map((n) => `-u ${n}`).join(' ');
  return (
    `#!/bin/sh\nexec env ${unsetFlags} -i ${assignments.join(' ')} \\\n  ${shellQuote(bin)} ` +
    `${argv.map(shellQuote).join(' ')}\n`
  );
}

/** Managed launches use the driver's option grammar and a literal positional prompt. */
export function freshPersistCommand(argv: unknown, cwd: string, nonce: unknown): boolean {
  if (
    !Array.isArray(argv) ||
    !argv.every((s) => typeof s === 'string' && !s.includes('\0')) ||
    argv[0] !== 'persist' ||
    argv[1] !== '--workspace' ||
    argv[2] !== cwd ||
    argv[3] !== '--trust' ||
    argv[4] !== '--force'
  )
    return false;
  let next = 5;
  if (argv[next] === '--mode' && ['ask', 'plan'].includes(argv[next + 1])) next += 2;
  if (argv[next] !== '--model' || !argv[next + 1] || argv[next + 1].startsWith('-')) return false;
  next += 2;
  while (argv[next] === '--add-dir' && typeof argv[next + 1] === 'string' && path.isAbsolute(argv[next + 1])) next += 2;
  return (
    next === argv.length - 2 &&
    argv[next] === '--' &&
    typeof nonce === 'string' &&
    /^[a-f0-9-]{36}$/.test(nonce) &&
    argv[next + 1] === cursorAssignment(nonce).argument
  );
}

export function persistStartedName(fd: number): string | null {
  const buffer = Buffer.alloc(64 * 1024 + 1);
  const length = readSync(fd, buffer, 0, buffer.length, 0);
  if (length === buffer.length) throw new GateError('Cursor persist start receipt exceeds the observation limit');
  const names = new Set<string>();
  for (const line of buffer.toString('utf8', 0, length).split(/\r?\n/).slice(0, -1)) {
    const match =
      /^Started persistent session (cursor-[a-z0-9-]+)\. Use \/detach to leave it running; reconnect with agent persist list\.$/.exec(
        line,
      );
    if (match) names.add(match[1]!);
  }
  if (names.size > 1) throw new GateError('Cursor persist emitted conflicting start receipts');
  return [...names][0] ?? null;
}

/** Legacy selection uses the workspace hash, new pane name, non-empty chat ID and creation time.
 * Managed selection also requires a fresh start receipt, a new chat ID and the caller's ownership check. */
export async function liftSession({
  ref,
  bin,
  argv,
  cwd,
  env = process.env,
  launchEnv = null,
  task = null,
  address = null,
  tries = LIFT_TRIES,
  delayMs = LIFT_STEP_MS,
  acceptSession,
  receipt,
}: {
  ref: string;
  bin: string;
  argv: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  launchEnv?: NodeJS.ProcessEnv | null;
  task?: string | null;
  address?: string | null;
  tries?: number;
  delayMs?: number;
  acceptSession?: (session: TmuxSession) => Promise<boolean>;
  receipt?: { file: string; fd: number; beforeSpawn: () => void };
}): Promise<LiftSessionResult> {
  const script = launchScriptFile(ref, env);
  mkdirSync(path.dirname(script), { recursive: true });
  // The SESSION environment and the environment of our tmux calls are different things: the first is
  // materialised in the script, the second is needed only to find the server socket.
  const hash = workspaceHash(cwd);
  const before = readTmuxSessions({ env });
  if (before.missing) throw new GateError(before.missing);
  const known = new Set(before.sessions!.map((s) => s.name));
  const knownChats = new Set(before.sessions!.map((s) => s.chatId));
  const startedAt = Math.floor(Date.now() / 1000);
  const pane = `promptobus-${sessionKey(ref)}`;
  // Pane width is set explicitly: `capture-pane` reads what is drawn, and a narrow pane would break
  // input-field lines. A live session is later shrunk by whoever attaches, but lift must not depend on that.
  try {
    const command = launchScript({ bin, argv, env: launchEnv ?? env });
    writeFileSync(script, receipt ? command.trimEnd() + ` 2>>${shellQuote(receipt.file)}\n` : command, { mode: 0o600 });
    chmodSync(script, 0o600);
    receipt?.beforeSpawn();
  } catch (error) {
    rmSync(script, { force: true });
    throw error;
  }
  const started = tmux(['new-session', '-d', '-s', pane, '-x', '200', '-y', '50', '-c', cwd, 'sh', script], {
    server: LAUNCH_TMUX_SERVER,
    env,
  });
  if (started.error || started.status !== 0) {
    rmSync(script, { force: true });
    const why = started.error?.message ?? (String(started.stderr ?? '').trim() || `code ${started.status}`);
    return {
      ok: false,
      error: `pty provider pane did not lift: ${why}`,
      session: null,
      paneStarted: false,
      launchPane: pane,
    };
  }
  let seen: TmuxSession | null = null,
    failure: unknown,
    accepted = false;
  try {
    for (let i = 0; i < tries; i += 1) {
      const snapshot = readTmuxSessions({ env });
      if (snapshot.missing) throw new GateError(snapshot.missing);
      const startedName = receipt ? persistStartedName(receipt.fd) : null;
      seen =
        snapshot.sessions!.find(
          (s) =>
            s.hash === hash &&
            s.chatId &&
            !known.has(s.name) &&
            (!receipt || (s.managed && s.name === startedName && !knownChats.has(s.chatId))) &&
            s.created >= startedAt - 2,
        ) ?? null;
      if (seen && (!acceptSession || (await acceptSession(seen)))) {
        accepted = true;
        break;
      }
      if (i < tries - 1) await settle(delayMs);
    }
    if (!seen) throw new GateError('persist session did not appear in the tmux list; native launch state is unknown');
    if (!accepted)
      throw new GateError(
        'persist session did not finish its owned native identity proof; native launch state is unknown',
      );
    const markError =
      (task && stampMark(seen.name, TASK_OPT, task, env)) ||
      (address && stampMark(seen.name, ADDRESS_OPT, address, env));
    if (markError) throw new GateError(markError);
  } catch (error) {
    failure = error;
  }
  // Keep the discovered native identity even if marking or pty cleanup fails.
  try {
    tmux(['kill-session', '-t', pane], { server: LAUNCH_TMUX_SERVER, env });
    const after = readTmuxSessions({ server: LAUNCH_TMUX_SERVER, env });
    if (after.missing || after.sessions!.some((session) => session.name === pane)) {
      throw new GateError(`pty provider pane ${pane} exit is unknown: ${after.missing ?? 'still present'}`);
    }
    rmSync(script, { force: true });
  } catch (error) {
    failure =
      failure === undefined
        ? error
        : new AggregateError(
            [failure, error],
            `${failure instanceof Error ? failure.message : String(failure)}; pty cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: failure },
          );
  }
  return {
    ok: failure === undefined,
    session: seen,
    paneStarted: true,
    launchPane: pane,
    ...(failure === undefined ? {} : { failure, error: failure instanceof Error ? failure.message : String(failure) }),
  };
}

// --- input --------------------------------------------------------------------------

/** Deliver text into a live session, by the protocol the spike measured.
 * [reference/05-drivers.md#injecttext--deliver-text-into-a-live-session](../docs/reference/05-drivers.md#injecttext--deliver-text-into-a-live-session) */
export async function injectText(
  record: CursorRecord,
  text: string,
  { env = process.env, pauseMs = ENTER_PAUSE_MS } = {},
) {
  const name = record?.sessionName;
  const server = record?.tmuxServer || CURSOR_TMUX_SERVER;
  if (!name) return { ok: false, error: 'the session record has no persist session name — nothing to deliver' };
  const lock = lockFile(record!.ref, env);
  mkdirSync(path.dirname(lock), { recursive: true });
  const taken = takeLock(lock);
  if (!taken.ok) return taken;
  let buf = null;
  try {
    const cleared = await clearInput(name, { server, env });
    if (!cleared.ok) return cleared;
    buf = bufferFile(record!.ref, env);
    writeFileSync(buf, text, { mode: 0o600 });
    chmodSync(buf, 0o600);
    const bufName = `promptobus-${sessionKey(record!.ref)}`;
    const loaded = tmux(['load-buffer', '-b', bufName, buf], { server, env });
    if (loaded.error || loaded.status !== 0) {
      return {
        ok: false,
        error: `text did not go into the tmux buffer: ${String(loaded.stderr ?? '').trim() || `code ${loaded.status}`}`,
      };
    }
    // `-p` — bracketed paste (one message), `-d` — the buffer is dropped at once: the buffer name is
    // one per session, and leftovers would ride with the next paste.
    const pasted = tmux(['paste-buffer', '-p', '-d', '-b', bufName, '-t', name], { server, env });
    if (pasted.error || pasted.status !== 0) {
      return {
        ok: false,
        error: `text did not paste into the input field: ${String(pasted.stderr ?? '').trim() || `code ${pasted.status}`}`,
      };
    }
    // Pause before Enter — the step without which Enter is lost. Mutation-probe target: drop it and
    // the stand glues two messages into one, as the live run glued them.
    await settle(pauseMs);
    const sent = tmux(['send-keys', '-t', name, 'Enter'], { server, env });
    if (sent.error || sent.status !== 0) {
      return {
        ok: false,
        error: `Enter did not reach the session: ${String(sent.stderr ?? '').trim() || `code ${sent.status}`}`,
      };
    }
    // The field empties right after Enter — wait a tick, not the full ceiling: the warden loop waits
    // for this SYNCHRONOUSLY, and extra seconds cost every other participant a delivery delay.
    const input = await waitForEmptyInput(name, { server, env }, ENTER_SETTLE_MS);
    if (input === 'unreadable') {
      return { ok: false, error: 'could not read the tmux pane after Enter — delivery is unconfirmed' };
    }
    if (input === 'timeout') {
      return {
        ok: false,
        error:
          'text stayed in the input field after Enter — the message was not sent; the next delivery clears the field ' +
          'and sends again',
      };
    }
    return { ok: true };
  } finally {
    // Only taken locks reach here: a `takeLock` refuse returns earlier in the code.
    if (buf) rmSync(buf, { force: true });
    rmSync(lock, { force: true });
  }
}

/** Clear the input field before paste. A session that did not understand `C-u` leaves the text and
 * delivery honestly refuses: gluing onto someone else's leftover is worse than not delivering. */
async function clearInput(name: string, { server, env }: TmuxContext) {
  const pane = capturePane(name, { server, env });
  if (pane !== null) {
    if (inputText(pane) === '') return { ok: true };
    tmux(['send-keys', '-t', name, 'C-u'], { server, env });
    const input = await waitForEmptyInput(name, { server, env });
    if (input === 'empty') return { ok: true };
    if (input === 'timeout') {
      return {
        ok: false,
        error: 'text stayed in the session input field, and clearing it failed — a new message would glue onto it',
      };
    }
  }
  return {
    ok: false,
    error: 'could not read the tmux pane before pasting — no message was sent',
  };
}

async function waitForEmptyInput(name: string, { server, env }: TmuxContext, timeoutMs = INPUT_WAIT_MS) {
  const edge = Date.now() + timeoutMs;
  for (;;) {
    const pane = capturePane(name, { server, env });
    if (pane === null) return 'unreadable';
    if (inputText(pane) === '') return 'empty';
    if (Date.now() >= edge) return 'timeout';
    await settle(INPUT_STEP_MS);
  }
}

// --- transcript ---------------------------------------------------------------------

/** The chat transcript is the only machine source about a turn under persist. The mechanism does NOT
 * compute its path slug — Cursor truncates and hashes — so it is found by chat id once and recorded. */
export function findTranscript(chatId: string | null | undefined, env = process.env) {
  if (!chatId) return null;
  const root = path.join(cursorUserHome(env), 'projects');
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(root, dir, 'agent-transcripts', chatId, `${chatId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Transcript path of a record: from the record, and on first find — into the record. */
export function transcriptOf(record: CursorRecord, env = process.env) {
  const known = record?.transcript;
  if (known && existsSync(known)) return known;
  const found = findTranscript(record?.chatId, env);
  if (found && record?.ref) patchSession(record.ref, { transcript: found }, env);
  return found;
}

/** What the transcript says about the turn, read from the ORDER of lines. **`turn_ended` is an
 * end-of-FILE marker, not an event**: it cannot count turns, so only "running or not" is taken. */
export function readTranscript(file: string) {
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let busy = false;
  let ended = 0;
  let status: unknown = null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let event: { type?: unknown; role?: unknown; status?: unknown } | null;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'turn_ended') {
      busy = false;
      ended += 1;
      status = event.status ?? null;
      continue;
    }
    if (event?.role === 'user') busy = true;
  }
  let touchedAt = null;
  try {
    touchedAt = statSync(file).mtimeMs;
  } catch {
    touchedAt = null;
  }
  return { busy, ended, status, touchedAt };
}

/** Whether a session turn is running, and whether it has been silent past the threshold. An injection
 * counts as a turn before the transcript says so, or the warden would wake twice on one unread. */
export function turnState(record: CursorRecord, env = process.env) {
  const file =
    record?.transcript && existsSync(record.transcript) ? record.transcript : findTranscript(record?.chatId, env);
  const seen = file ? readTranscript(file) : null;
  const injected = injectedAt(record, env);
  const answered = seen?.touchedAt != null && Math.floor(seen.touchedAt) > injected;
  const fresh = Number.isFinite(injected) && Date.now() - injected < INJECT_GRACE_MS && !seen?.busy && !answered;
  const busy = !!seen?.busy || fresh;
  const idleMs = seen?.touchedAt ? Date.now() - seen.touchedAt : null;
  return {
    busy,
    ended: seen?.ended ?? 0,
    status: seen?.status ?? null,
    transcript: file,
    silentMs: idleMs,
    // Silence is judged only on a running turn: an idle session is silent lawfully, and a threshold
    // there would say "stalled" about every session waiting for a message.
    silent: !!(busy && !fresh && idleMs !== null && idleMs > turnIdleMs(env)),
  };
}

/** Cursor agent process. For the guard — runtime, not a tool. For cleanup — the `worker-server`
 * orphan, where one name is not enough and a session mark is needed too. */
const WORKER_SERVER_CMD = /worker-server/;

/** Bus needle beside `worker-server`, not read from `.cursor/mcp.json`: a refusal to read that file
 * would leave needles empty, and `promptobus mcp` would count as a tool, so nothing ever stalls. */
export const BUS_MCP_NEEDLE = `${PROMPTOBUS_SERVER} mcp`;

const INTERPRETERS = /^(?:node|nodejs|python\d*|python|ruby|perl|php|sh|bash|zsh|env|npx|npm|pnpm|yarn|deno|bun)$/i;

/** Command-line needles of stdio servers from the participant project MCP. */
export function mcpRuntimeNeedles(mcp: McpConfig | null | undefined) {
  const needles: string[] = [];
  for (const cfg of Object.values(mcp?.mcpServers ?? {})) {
    if (!cfg || (cfg.type && cfg.type !== 'stdio')) continue;
    const parts = [cfg.command, ...(Array.isArray(cfg.args) ? cfg.args : [])]
      .filter((p) => p != null && String(p).trim() !== '')
      .map(String);
    const distinctive = parts.filter((p) => !INTERPRETERS.test(path.basename(p.split(/\s+/)[0])));
    // A bare interpreter is not a needle, or every pane node process would become runtime. A server
    // with nothing distinctive is skipped; we do not fall back to parts.
    if (!distinctive.length) continue;
    needles.push(distinctive.join(' '));
  }
  return needles;
}

export function readParticipantMcp(record: CursorRecord): McpConfig | null {
  const cwd = record?.cwd;
  if (!cwd) return null;
  try {
    return JSON.parse(readFileSync(path.join(cwd, '.cursor', 'mcp.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function isRuntimeCmd(cmd: unknown, needles: string[] = []) {
  const s = String(cmd ?? '');
  if (WORKER_SERVER_CMD.test(s)) return true;
  if (s.includes(BUS_MCP_NEEDLE)) return true;
  return needles.some((n) => n && s.includes(n));
}

/** Process table in one `ps`. `ww` is required: BSD `ps` without it cuts the width, the 159-character
 * `promptobus mcp` line loses its tail, and the bus server is counted as a tool. */
function psTable(ps: typeof run, columns: string) {
  const listed = ps('ps', ['-Awwo', columns], { encoding: 'utf8' });
  return parsePsTable(listed);
}

function parsePsTable(listed: ProcessReadResult) {
  if (listed.error || listed.status !== 0) return null;
  const kids = new Map<number, number[]>();
  const cmd = new Map<number, string>();
  for (const line of String(listed.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const child = Number(m[1]);
    const parent = Number(m[2]);
    cmd.set(child, m[3] ?? '');
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent)!.push(child);
  }
  return { kids, cmd };
}

function walkKids(
  root: unknown,
  kids: Map<number, number[]>,
  {
    keep = () => true,
    descend = () => true,
  }: { keep?: (pid: number) => boolean; descend?: (pid: number) => boolean } = {},
): number[] {
  const base = Number(root);
  if (!Number.isInteger(base) || base <= 0) return [];
  const walk = [base];
  const seen = new Set([base]);
  const out: number[] = [];
  while (walk.length) {
    const next = walk.pop();
    for (const child of kids.get(next!) ?? []) {
      if (seen.has(child) || child === process.pid) continue;
      seen.add(child);
      if (keep(child)) out.push(child);
      if (descend(child)) walk.push(child);
    }
  }
  return out;
}

/** Instrumental descendants of the pane process — a sign of turn life wider than transcript silence.
 * The runtime subtree is not descended into: a descent would leave kids non-empty forever. */
export function toolKidsOf(pid: unknown, { ps = run, needles = [] }: { ps?: typeof run; needles?: string[] } = {}) {
  const table = psTable(ps, 'pid=,ppid=,command=');
  if (!table) return [];
  const runtime = (id: number) => isRuntimeCmd(table.cmd.get(id), needles);
  return walkKids(pid, table.kids, {
    keep: (id) => !runtime(id),
    descend: (id) => !runtime(id),
  });
}

/** Ceiling on the two questions the worktree signal asks git. Local reads of one directory, and a
 * hung git must not hold `inspect`, which the warden calls on every round. */
const TOUCH_GIT_TIMEOUT_MS = 5_000;

/** How many changed files are stat'ed. A repository handing back thousands gets the newest of the
 * first `TOUCH_SCAN_MAX`, which can only make the signal older — and it only ever lifts a verdict. */
export const TOUCH_SCAN_MAX = 500;

/** How long since the participant last WROTE in its own tree, in milliseconds.
 * [reference/05-drivers.md#worktreetouchedms--the-third-liveness-signal-and-what-the-first-two-miss](../docs/reference/05-drivers.md#worktreetouchedms--the-third-liveness-signal-and-what-the-first-two-miss) */
export function worktreeTouchedMs(record: CursorRecord, { exec = run, now = Date.now } = {}) {
  const cwd = record?.cwd;
  if (!cwd || !existsSync(cwd)) return null;
  const git = (args: string[]) =>
    exec('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: TOUCH_GIT_TIMEOUT_MS,
    });
  let newest: number | null = null;
  const head = git(['log', '-1', '--format=%ct', 'HEAD']);
  if (head.status === 0) {
    const sec = Number(String(head.stdout ?? '').trim());
    if (Number.isFinite(sec) && sec > 0) newest = sec * 1000;
  }
  const listed = git(['ls-files', '-m', '-o', '--exclude-standard', '-z']);
  if (listed.status !== 0) return newest === null ? null : Math.max(0, now() - newest);
  for (const rel of String(listed.stdout ?? '')
    .split('\0')
    .filter(Boolean)
    .slice(0, TOUCH_SCAN_MAX)) {
    try {
      const at = statSync(path.join(cwd, rel)).mtimeMs;
      if (newest === null || at > newest) newest = at;
    } catch {
      // Vanished between the list and the stat — a build output, most likely. The next
      // file answers, and an unreadable one is not a verdict.
    }
  }
  return newest === null ? null : Math.max(0, now() - newest);
}

/** A stall is silence AND no instrumental descendants AND no recent write in the working tree —
 * three signals because each covers a phase the others do not see. `null` decides nothing. */
export function silentIsStall(
  turn: { silent?: boolean } | null | undefined,
  kids: number[] | null | undefined,
  touchedMs: number | null = null,
  env = process.env,
) {
  if (!turn?.silent) return false;
  if (kids?.length) return false;
  return !(touchedMs !== null && touchedMs <= turnIdleMs(env));
}

// --- cleanup ------------------------------------------------------------------------

/** Session mark in the environment of its processes. Computed from the ref, not taken from the
 * record: by cleanup time there is already no record of the turn. */
export function sessionMarker(record: CursorRecord, env = process.env) {
  return record?.ref ? `${SESSION_ENV_VAR}=${sessionFile(record.ref, env)}` : null;
}

/** Orphaned `worker-server`, recognised by TWO marks at once — the subcommand name and the session
 * mark in the environment. It outlives a NORMAL end of turn: measured alive 11 minutes after one. */
export function reapOrphans(marker: string | null | undefined, { ps = run } = {}) {
  if (!marker) return [];
  const listed = ps('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' });
  if (listed.error || listed.status !== 0) return [];
  const killed: number[] = [];
  for (const line of String(listed.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!m || !WORKER_SERVER_CMD.test(m[2])) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    // Process environment is printed by `ps eww`; on a machine without it there will
    // be no reap at all — and that is better than a kill by one name.
    const dump = ps('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (dump.error || dump.status !== 0 || !String(dump.stdout ?? '').includes(marker)) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // The process died itself between the listing and the signal — a lawful outcome,
      // not a refuse.
    }
  }
  return killed;
}

/** TOOL children of a running turn: `agent persist stop` takes the pane down in 0.14 s and leaves
 * them alive. Found by the tree from the pane process, not by a mark — a tool builds its own environment. */
export function treeOf(pid: unknown, { ps = run } = {}) {
  const table = psTable(ps, 'pid=,ppid=');
  if (!table) return [];
  return walkKids(pid, table.kids);
}

/** Kill the named processes. Died itself between listing and signal — a lawful outcome. */
export function killPids(pids: number[] | null | undefined) {
  const killed: number[] = [];
  for (const pid of pids ?? []) {
    if (!pidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Died itself — nothing to count as a refuse.
    }
  }
  return killed;
}

/** Stop a persist session. **It returns AFTER the harness no longer HAS the session**: cleanup
 * follows stop, and an earlier return would leave the worktree in place. */
export async function stopSession(
  record: CursorRecord,
  {
    env = process.env,
    bin = null,
    timeoutMs = STOP_TIMEOUT_MS,
    stepMs = STOP_STEP_MS,
  }: { env?: NodeJS.ProcessEnv; bin?: string | null; timeoutMs?: number; stepMs?: number } = {},
) {
  const edge = Date.now() + timeoutMs;
  const server = record?.tmuxServer || CURSOR_TMUX_SERVER;
  const name = record?.sessionName ?? null;
  const marker = sessionMarker(record, env);
  const refused = (missing: string) => ({ stopped: false, missing, orphans: [], kids: [] });
  if (!name || !record?.chatId) return refused('persist session identity is incomplete');
  const revision = () => (record.ref ? sessionRevision(record.ref, env) : null);
  const initialRevision = revision();
  const ownsRecord = () => {
    if (!record.ref) return true;
    const current = readSession(record.ref, env);
    return (
      initialRevision !== null &&
      revision() === initialRevision &&
      current &&
      current.launchId === record.launchId &&
      current.sessionName === name &&
      current.chatId === record.chatId &&
      current.panePid === record.panePid &&
      current.workspaceHash === record.workspaceHash
    );
  };
  const owned = (seen: ReturnType<typeof readTmuxSessions>) => {
    if (!ownsRecord()) return { live: null, missing: 'persist registry revision changed during Stop' };
    const live = seen.sessions?.find((session) => session.name === name) ?? null;
    const mismatch =
      live &&
      (live.chatId !== record.chatId ||
        (record.panePid != null && live.panePid !== record.panePid) ||
        (record.workspaceHash != null && live.hash !== record.workspaceHash));
    return { live, missing: seen.missing ?? (mismatch ? `persist session ${name} identity changed` : null) };
  };
  const observe = async () => {
    if (!ownsRecord()) return { live: null, missing: 'persist registry revision changed during Stop' };
    const remaining = edge - Date.now();
    if (remaining <= 0) return { live: null, missing: 'Stop deadline elapsed before native observation' };
    const seen = owned(await readTmuxSessionsAsync({ server, env, timeoutMs: remaining, deadlineAt: edge }));
    return Date.now() >= edge ? { live: null, missing: 'Stop deadline elapsed during native observation' } : seen;
  };
  let observed = await observe();
  if (observed.missing) return refused(observed.missing);
  if (!observed.live) return { stopped: false, missing: null, orphans: reapOrphans(marker), kids: [] };
  // Tool children are listed BEFORE stop and killed after: stop kills the pane, orphaned children
  // move under PPID 1 at once, and the tree from the pane pid is empty after that.
  const panePid = observed.live.panePid;
  const preflightRemaining = edge - Date.now();
  if (preflightRemaining <= 0) return refused('Stop deadline elapsed before process preflight');
  const processRead = await runAsync('ps', ['-Awwo', 'pid=,ppid='], {
    encoding: 'utf8',
    timeoutMs: preflightRemaining,
  });
  if (!ownsRecord()) return refused('persist registry revision changed during Stop');
  if (Date.now() >= edge) return refused('Stop deadline elapsed during process preflight');
  const table = parsePsTable(processRead);
  if (!table) return refused('process-tree observation unavailable during Stop');
  const kids = table ? walkKids(panePid, table.kids) : [];
  observed = await observe();
  if (observed.missing) return refused(observed.missing);
  if (!observed.live) return refused(`persist session ${name} disappeared during Stop preflight`);
  const agent = bin || record?.bin;
  // One deadline covers the whole stop — the harness command and the polling after it: a
  // stop asked with a budget never waits a hung harness command past that budget.
  let said = null;
  let accepted = false;
  if (agent) {
    if (!ownsRecord()) return refused('persist registry revision changed during Stop');
    if (Date.now() >= edge) return refused('Stop deadline elapsed before native shutdown');
    const r = await runAsync(agent, ['persist', 'stop', name!], {
      encoding: 'utf8',
      env: { ...env, CURSOR_AGENT_TMUX_SERVER_NAME: server },
      cwd: record?.cwd,
      timeoutMs: Math.max(0, edge - Date.now()),
    });
    if (!ownsRecord()) return refused('persist registry revision changed during Stop');
    said = r.error ? r.error.message : String(r.stdout || r.stderr || '').trim();
    accepted = !r.error && r.status === 0;
  }
  const poll = async () => {
    let seen = await observe();
    while (!seen.missing && seen.live && Date.now() < edge) {
      await settle(Math.min(stepMs, Math.max(0, edge - Date.now())));
      seen = await observe();
    }
    return seen;
  };
  observed = accepted ? await poll() : await observe();
  if (observed.missing) return refused(observed.missing);
  let stopped = !observed.live;
  if (!stopped) {
    if (Date.now() >= edge) return refused('Stop deadline elapsed before named fallback');
    const fallbackBin = tmuxBin({ env });
    if (!fallbackBin) return refused(TMUX_NOT_FOUND);
    observed = await observe();
    if (observed.missing) return refused(observed.missing);
    if (!observed.live)
      return { stopped: true, missing: null, said, orphans: reapOrphans(marker), kids: killPids(kids) };
    // The harness command did not work — stop the pane directly. Not a bypass of the one-session-one-
    // mode gate: the binary holds that on ITS store, and picks the chat binding up on the next lift.
    if (!ownsRecord()) return refused('persist registry revision changed during Stop');
    const remaining = edge - Date.now();
    if (remaining <= 0) return refused('Stop deadline elapsed before named fallback');
    const fallback = await runAsync(fallbackBin, ['-u', '-L', server, '-f', '/dev/null', 'kill-session', '-t', name!], {
      encoding: 'utf8',
      env: { ...env, TMUX_TMPDIR },
      timeoutMs: remaining,
    });
    if (!ownsRecord()) return refused('persist registry revision changed during Stop');
    if (fallback.error || fallback.status !== 0)
      return refused(
        `tmux fallback outcome unconfirmed: ${
          fallback.error?.message ??
          String(fallback.stderr || fallback.stdout || `exit ${fallback.status ?? fallback.signal}`)
        }`,
      );
    observed = await poll();
    if (observed.missing) return refused(observed.missing);
    stopped = !observed.live;
  }
  if (!stopped) return refused('persist session absence unconfirmed before the Stop deadline');
  return {
    stopped,
    missing: null,
    said,
    orphans: reapOrphans(marker),
    kids: killPids(kids),
  };
}
