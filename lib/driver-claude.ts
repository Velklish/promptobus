import { warn } from './util.js';
import { askClaudeReporter } from './report-transcript.js';
import { isDeepStrictEqual } from 'node:util';
import { shellQuote } from '../dist/fs/shell.js';
import { replaceLaunchMcpConfig } from './driver-runtime.js';
import {
  claudeRootFile,
  claudeRoot,
  matchesClaudeResumeClaim,
  restoreClaudeRoot,
  matchesClaudeStart,
  prepareClaudeRoot,
  claudeRootStopEvidence,
  writeClaudeRoot,
  type ClaudePlan,
} from './managed-root-claude.js';
import { randomUUID } from 'node:crypto';
import {
  writeFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { retainNativeStop, sameLaunch } from './native-lifecycle.js';
import { commonPollEnvironment, harnessBin } from './harness-home.js';
import { PROMPTOBUS_SERVER } from './contract.js';
import { assertNativePluginManifest, selectedNativeFiles, selectedNativePrompt } from './native-participant-context.js';
import {
  canonicalPath,
  foreignSession,
  participantOf,
  participantSessionPath,
  readTask,
  readWake,
  upsertParticipant,
  wakeAddressOf,
  taskExists,
  withTaskLock,
  writeJsonAtomic,
  writeDriverWake,
} from './store.js';
import { run, wouldResolve } from './exec.js';
import {
  contained,
  processRecord,
  processState,
  readPrivate,
  recordOf,
  recordVersion,
  sameRecordVersion,
} from './service-state.js';
import { processExecutable } from './root-process.js';
import { PARENT_SESSION_ENV } from './session-env.js';
import {
  findSession,
  liftoffParticipant,
  readBgSessions,
  resetBgSessionsCache,
  runClaude,
  sayLiftoff,
  sessionLiveness,
} from './liftoff.js';
import { claudeAvailability } from './model-routing/adapter-claude.js';
import { markExhausted } from './model-routing/cache.js';
import { BUS_HOOK_EVENT, GUARD_HOOK_EVENT, GUARD_START_EVENT } from '../dist/hooks.js';
import { APPROVER, GateError, KNOCK_RETRY_SEC, namedReset, registryOf, resetAhead, REVIEWER } from '../dist/index.js';
import { orderBody as commonOrderBody } from './notification.js';
import {
  parseVersion,
  readRecordAt,
  revokeFailedManagedLaunch,
  sayForeignWrite as commonSayForeignWrite,
  sessionEnvFor,
  versionLess,
  requireDriverReservation,
} from './driver-common.js';

import type { Socket } from 'node:net';
import type {
  DriverPhrases,
  StopSelection,
  Participant,
  HostMcpTool,
  Notification,
  NotificationMessage,
  SessionView,
  SessionStall,
  WakeProbe,
  ActivateResult,
  ActivationTarget,
  PromptobusHost,
} from '../dist/index.js';
import type { RawBgSession } from './liftoff.js';
import type {
  LibDriver,
  LibLaunchPlan,
  LibPrepareContext,
  LibSpawnContext,
  LibStall,
  LibMcpConfig,
  LibMcpServer,
} from './driver-runtime.js';

interface ClaudeLaunchPlan extends LibLaunchPlan {
  claudeStartHook: { command: string | null | undefined; settingsPath: string };
}

interface ClaudePrepareContext extends Omit<LibPrepareContext, 'role'> {
  role?: string | null;
}
interface ClaudeBindingRecord {
  [key: string]: unknown;
  home?: string;
  task?: string;
  address?: string;
  ref?: string;
  launchId?: string;
  sessionId?: string | null;
  expectedSessionId?: string | null;
  refused?: { session?: string }[];
}
interface TranscriptBlock {
  type?: unknown;
  name?: unknown;
  id?: unknown;
  tool_use_id?: unknown;
}

// Claude Code harness driver: EVERYTHING that knows about Claude lives here, and nothing outside
// imports this file — the engine reaches it through the registry ([drivers.js](drivers.js)).

/** Harness name in the participant record and the key in the registry map. */
export const CLAUDE = 'claude';

/** Project skills directory relative to project root: `.claude/skills` (https://docs.claude.com/en/docs/claude-code/skills). */
export const CLAUDE_SKILLS_REL = path.join('.claude', 'skills');

function claudeUserMcp(canonServerNames: string[]) {
  const file = path.join(homedir(), '.claude.json');
  let names: string[] = [];
  if (existsSync(file)) {
    try {
      names = Object.keys(JSON.parse(readFileSync(file, 'utf8'))?.mcpServers ?? {}).sort();
    } catch {
      names = [];
    }
  }
  const canon = new Set(canonServerNames);
  const extras: string[] = [];
  const shadowed: string[] = [];
  for (const name of names) (canon.has(name) ? shadowed : extras).push(name);
  return { extras, shadowed };
}

// --- harness dictionary: allowed option values and versions ------------------------
// One harness's dictionary; `contract.js` keeps only the harness-neutral parts.

// Allowed --effort values — same as the `claude --effort` flag. It also accepts `ultracode`:
// xhigh effort with dynamic workflow orchestration.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

// Allowed --permission-mode values, from `claude --help`. A worker defaults to `auto`:
// `acceptEdits` still asks on every ordinary Bash command, and a background worker would stall.
export const PERMISSION_MODES = ['auto', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'manual', 'plan'];
export const DEFAULT_PERMISSION_MODE = 'auto';

/** The modes a session bypasses permission prompts in, in the harness's own sense. **Measured, not
 * read off the names**: `dontAsk`, `acceptEdits` and `auto` all took a knocked message. */
export const PROMPT_BYPASS_MODES = ['bypassPermissions'];

/** Whether a lift in this mode would have the session hold an unattested peer message. */
export const bypassesPrompts = (mode: string | null | undefined) => PROMPT_BYPASS_MODES.includes(mode!);

// Participant model without a `--model` flag: harness dictionary, not a lift-command value. The
// engine names the model itself, because a person's session default may be more expensive.
export const DEFAULT_MODEL = 'opus';

// Model aliases the harness publishes under `--model`. **An alias names whatever the vendor points
// it at today, and that is why the catalog rates none of them** — rated rows name full ids.
export const MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'];

// Full model names this driver accepts under `--model` verbatim — the RATED half of the inventory.
// A name here the catalog stops rating shows up in `models` as an unrated runtime row.
export const MODEL_IDS = [
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-haiku-4-5',
];

// Display names on a model-scoped limit row, and the ids each resolves to. A scope names a FAMILY,
// so an entry carries every id of it: naming one would leave a sibling bound by no window.
export const MODEL_SCOPE_IDS = {
  fable: ['claude-fable-5-1', 'claude-fable-5'],
  opus: ['claude-opus-5-5', 'claude-opus-5'],
  sonnet: ['claude-sonnet-5'],
  haiku: ['claude-haiku-4-5'],
};

// The id each alias resolves to TODAY. A second table, not a second reading of the scope one: a
// SCOPE names a family and may name several ids, an ALIAS names exactly one, or it resolves to none.
export const MODEL_ALIAS_IDS = {
  fable: ['claude-fable-5-1'],
  opus: ['claude-opus-5-5'],
  sonnet: ['claude-sonnet-5'],
  haiku: ['claude-haiku-4-5'],
};

// What the availability adapter reports as the inventory: rated ids, published aliases and the
// model this driver lifts on — each is an answer to "what can this account run".
const PROBE_MODELS = [...new Set([...MODEL_IDS, ...MODEL_ALIASES, DEFAULT_MODEL])];

// Static driver dictionary; actual model availability is decided by the CLI/API.
export const inventoryFor = (_version: unknown) => [...PROBE_MODELS];

// Tools taken from the reviewer: it reads and writes a report on the bus, and does not edit or go
// outside. Pinned by test/promptobus-review.test.mjs (three checks).
export const REVIEWER_DENY = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch'];
export const REPORTER_DENY = [...REVIEWER_DENY, 'mcp__promptobus__promptobus_send'];

// The version warden delivery by socket injection was PROVEN on — a measurement, not a minimum and
// not a gate: the injection surface is undocumented, and a refusal only delays the mailbox.
export const PROVEN_CLAUDE_VERSION = '2.1.280';

// Parent variables that must not reach the participant: `CLAUDE_PID` points at a foreign session
// and `CLAUDE_EFFORT` leaks a stale value. Dropping the latter does not change session effort.
export const SESSION_ENV_DROP = [...PARENT_SESSION_ENV];

// The bus entry's pointer at the session record a lift bound before launch writes beside its mcp-config.
export const SESSION_RECORD_VAR = 'PROMPTOBUS_CLAUDE_SESSION';

/** Harness words the adapter inserts into its own strings: shared prose stays with it, the command
 * stays here, or everyone who prints a session line would know `claude attach`. */
export const PHRASES = {
  sessions: 'claude agents',
  unreadable: 'claude agents --json is unreadable',
  enter: (id: string | null) => `claude attach ${id}`,
  // Without an identifier — the bare command name: a vanished record names it as the REASON, not
  // as a line to copy, and there is no id to take there.
  stop: (id: string | null) => (id ? `claude stop ${id}` : 'claude stop'),
  logs: (id: string | null) => `claude logs ${id}`,
  // MCP tool name as the Claude Code session calls it: the client namespaces it itself, and the
  // short name is enough. A second harness writes it differently, so this is a driver word.
  tool: (_server: string, name: string) => name,
  mcpBoundary:
    '**Host-classified MCP write tools are mechanically denied by the harness; the remaining external MCP surface is read-only under this prompt, the second layer.**',
  reviewerCommands: {
    isolation: 'File edits and command starts are disabled for you by the mechanism.',
    procedureSkip: 'a command start',
    record: 'you run nothing',
    gate: 'not run, because a reviewer runs nothing',
  },
  // Claude Code appends no rules of its own: its background-session habits are described by the
  // prompt itself and the workspace rules.
  promptRules: '',
  rootPreamble: ({ task, root }) =>
    `You are the Claude Code root orchestrator of task ${task} in ${root}. Read the workspace rules and coordinate participants within the assignment's approval boundaries.`,
  promptRulesFor: (role) =>
    role === 'orchestrator'
      ? 'Verify your orchestrator mailbox and task before working. Read mail at each turn. Ask the owner only through an authorized contact. End the turn while waiting for mail.'
      : '',
  teamleadUnboundNote: ' Stop the unbound Claude session by name before repeating the lift.',
  reporter: {
    answerChannel: 'in this window',
    fileBoundary: 'Bash and file writes are denied.',
  },
} satisfies DriverPhrases;

// How long we wait on the socket: waiting forever on a dead socket would halt
// delivery to the others.
export const KNOCK_TIMEOUT_MS = 3000;

// Sender name in the injection `from` field: the recipient uses it to tell who
// wrote the turn.
export const KNOCK_FROM = 'promptobus-warden';

// --- session-state parse --------------------------------------------------

// Claude config directory — the same one that holds `jobs/` and `daemon/`.
function claudeHome(env = commonPollEnvironment()) {
  const home = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
  return env.CLAUDE_CONFIG_DIR || path.join(home || userInfo().homedir, '.claude');
}

// The reason goes into one-line output. `state.json` is not a contract — a whole paragraph used to
// land in `detail` — so it is flattened to one line and cut by length here.
const DETAIL_MAX = 160;

function oneLine(text: unknown) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > DETAIL_MAX ? `${flat.slice(0, DETAIL_MAX - 1)}…` : flat;
}

// `detail` line of a background session by its short id (the same one `claude
// attach` and `claude logs` take). Throws nothing: anything missing — null.
export function sessionDetail(id: unknown, home = claudeHome()) {
  if (!id) return null;
  try {
    const raw: { detail?: unknown } | null = JSON.parse(
      readFileSync(path.join(home, 'jobs', String(id), 'state.json'), 'utf8'),
    );
    return (typeof raw?.detail === 'string' ? oneLine(raw.detail) : '') || null;
  } catch {
    return null;
  }
}

// When the daemon last wrote this `detail` line: the `at` of its latest `timeline.jsonl` entry, read
// from the file's tail. It anchors a wall-time reset; anything missing — null, and the time stays unread.
export function sessionDetailAt(id: unknown, detail: string | null | undefined, home = claudeHome()) {
  if (!id || !detail) return null;
  const TAIL = 64 * 1024;
  let text;
  let fd;
  try {
    fd = openSync(path.join(home, 'jobs', String(id), 'timeline.jsonl'), 'r');
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    text = buf.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  for (const line of text.split('\n').reverse()) {
    let row: { detail?: unknown; at?: unknown } | null;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row?.detail === 'string' && oneLine(row.detail) === detail) {
      const at = Date.parse(String(row.at ?? ''));
      return Number.isFinite(at) ? at : null;
    }
  }
  return null;
}

const ASK_TOOL = 'AskUserQuestion';
export const TRANSCRIPT_TAIL = 1024 * 1024;
const askSeen = new Map<string, { size: number; mtimeMs: number; open: boolean }>();

// The transcript shape was measured on Claude Code 2.1.280; it is not a contract, so every doubt
// reads "not open". [05-drivers.md](../docs/reference/05-drivers.md#awaitsuser--whether-a-claude-transcript-holds-an-open-question)
export function awaitsUser(file: unknown) {
  if (typeof file !== 'string' || !file) return false;
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size, mtimeMs } = fstatSync(fd);
    const seen = askSeen.get(file);
    if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return seen.open;
    const buf = Buffer.alloc(Math.min(size, TRANSCRIPT_TAIL));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    const open = openQuestion(buf.toString('utf8').split('\n'));
    askSeen.set(file, { size, mtimeMs, open });
    return open;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// From the end: a tool_result is remembered, the newest question decides, a human prompt ends the search.
function openQuestion(lines: string[]) {
  const answered = new Set<unknown>();
  for (const line of lines.reverse()) {
    let row: { type?: unknown; message?: { content?: unknown } } | null;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const content = row?.message?.content;
    if (row?.type === 'user') {
      if (!Array.isArray(content)) return false;
      const results = (content as (TranscriptBlock | null)[]).filter(
        (b): b is TranscriptBlock => b?.type === 'tool_result',
      );
      if (!results.length) return false;
      for (const b of results) answered.add(b.tool_use_id);
    } else if (row?.type === 'assistant' && Array.isArray(content)) {
      const ask = (content as (TranscriptBlock | null)[]).find(
        (b) => b?.type === 'tool_use' && b.name === ASK_TOOL && typeof b.id === 'string',
      );
      if (ask) return !answered.has(ask.id);
    }
  }
  return false;
}

// An exhausted limit is known from the harness's own line; a template would call everything a
// limit. The late-start mark gates on that pattern and then checks the reset phrase separately.
const LIMIT_RESETS = /\blimit\b[^\n]*\bresets\b/i;
const LIMIT_DETAIL = new RegExp(`\\bhit your\\b[^\\n]*\\blimit\\b|${LIMIT_RESETS.source}`, 'i');

// A lift refused on a spent limit marks the harness exhausted and returns the line the
// refusal appends. Which code, why resetAt stays null: [reference/05-drivers.md#a-lift-that-fails-on-a-spent-limit](../docs/reference/05-drivers.md#a-lift-that-fails-on-a-spent-limit).
export function markLimitAtStart(
  host: Pick<PromptobusHost, 'routingPaths' | 'busCommand'> | null | undefined,
  output: unknown,
) {
  const said = String(output ?? '');
  const hit = host ? LIMIT_DETAIL.test(said) : false;
  if (!hit) return '';
  const named = LIMIT_RESETS.test(said);
  try {
    const { cacheFile } = host!.routingPaths();
    const clearCommand = host!.busCommand(['models', '--clear-exhausted', CLAUDE]);
    markExhausted(host!, CLAUDE, {
      reason: named ? 'subscription_exhausted' : 'manual_exhaustion',
      message: named
        ? 'limit hit at start; the harness said the limit resets but named no time to parse'
        : 'limit hit at start; the harness named no reset time',
    });
    return (
      ` The account limit was spent, so harness "${CLAUDE}" is now marked exhausted in ${cacheFile}:` +
      ` neither time nor a later probe lifts that mark. Clear it with \`${clearCommand}\`` +
      ', or delete that harness entry from the file.'
    );
  } catch {
    return '';
  }
}

// Stall of a session: null, or { kind, reason }. Where the reason's halves come from:
// [05-drivers.md § sessionStall](../docs/reference/05-drivers.md#sessionstall--sessionstall-answers-null-for-no-stall-otherwise--kind-reason--kind-is-permission).
export function sessionStall(
  session: RawBgSession | null | undefined,
  detail: unknown = undefined,
  seen: number | null | undefined = undefined,
): SessionStall | null {
  if (!session) return null;
  // The dialog mark is checked first and the file is not read for it: the warden polls state every
  // heartbeat, and `waitingFor` is issued only to a session standing at a dialog.
  if (session.waitingFor) return { kind: 'permission', reason: oneLine(session.waitingFor) };
  const blocked = session.state === 'blocked';
  const idle = String(session.status ?? '').toLowerCase() === 'idle';
  if (!blocked && !idle) return null;
  const said = detail === undefined ? sessionDetail(session.id) : oneLine(detail ?? '') || null;
  if (said && LIMIT_DETAIL.test(said)) {
    const reset = namedReset(
      said,
      seen === undefined && detail === undefined ? sessionDetailAt(session.id, said) : (seen ?? null),
    );
    return reset ? { kind: 'limit', reason: said, reset } : { kind: 'limit', reason: said };
  }
  // No reason — name the mark we entered the parse on, do not invent a state.
  return { kind: 'unknown', reason: said ?? (blocked ? 'blocked' : 'idle') };
}

// What to do with this stall — one line for every consumer. The routes are Claude-specific, so they
// live on the driver, and the commands come from `PHRASES`: a second home would drift.
export function stallRoute(
  { kind, address, repoAbs: _repoAbs, task: _task, reviewCommand, reset }: LibStall,
  id: string | null,
  name: string | null,
) {
  const review = reviewCommand;
  // A reviewer has a package command; an approver is lifted with review --approver.
  const relift = () =>
    address?.startsWith(`${REVIEWER}:`)
      ? `lift the reviewer again: ${review}`
      : address?.startsWith(`${APPROVER}:`)
        ? `lift the approver again: ${review}`
        : address === 'reporter'
          ? `lift the reporter again: ${review}`
          : `lift the worker again with the same spawn — it will sit in its own worktree and branch`;
  if (kind === 'stale') {
    return (
      `nobody to wake — no process behind the record. Check: ${PHRASES.logs(id)} (a «job not found» reply confirms), ` +
      `and ${relift()}`
    );
  }
  // No record at all: nothing to check with. Softer words than `stale` — `claude stop` drops the
  // record entirely after delivered work.
  if (kind === 'gone') {
    return (
      `the session is not in the list — nobody to wake. A person may have removed it: ${PHRASES.stop(null)} drops ` +
      `the record entirely. Work delivered — that is a normal end, nothing to do; not delivered — ${relift()}`
    );
  }
  // Contact point taken: the session is alive and working, deaf only to notifications. The record
  // repairs itself, but a person must know the addressee has not seen the messages.
  if (kind === 'wake-taken') {
    return (
      'the session is alive; only the channel is deaf: the contact point returns to it on its next ' +
      `turn end. Until then deliver the message yourself — ${PHRASES.enter(id)}; if another session ` +
      'keeps rewriting the channel, it has an old bus release — update the workspace'
    );
  }
  // One field, three readings, and it says which of none: own prompt, held peer message,
  // a refusal that already returned. 03-cli § Status, done… carries why.
  if (kind === 'permission') {
    return (
      'a dialog mark, and the record does not say which of three things stands behind it. ' +
      `A prompt of the session's own work — ${PHRASES.enter(id)} answers it, ${PHRASES.stop(id)} drops the session. ` +
      "A held message from another session — the participant was lifted without this mechanism's participant " +
      `settings file; deliver it at the session, and the next lift with \`--permission-mode ${PROMPT_BYPASS_MODES[0]}\` ` +
      'will carry "crossSessionInbound": "accept" and hold nothing. ' +
      'A refusal that has already returned — then nothing is standing, the session is working, and only a ' +
      `permission rule decided outside it changes anything. Read ${PHRASES.logs(id)} before calling a person`
    );
  }
  if (kind === 'limit' && resetAhead(reset)) {
    const probe = reset!.at === null ? ` and probes it every ${KNOCK_RETRY_SEC} s, since that time does not parse` : '';
    return (
      `no person needed: the limit resets on its own, and the warden holds its knocks until the time named here${probe}; ` +
      `after it you can wake the session with a message (in Claude Code — SendMessage to session «${name}»). ` +
      `If the run cannot wait that long, ${relift()}`
    );
  }
  if (kind === 'limit') {
    return (
      'no person needed: the limit resets on its own, and you can wake the session with a message ' +
      `(in Claude Code — SendMessage to session «${name}»)`
    );
  }
  return (
    `no route for this reason — see ${PHRASES.logs(id)}: ` +
    `next either answer the session (${PHRASES.enter(id)}) or wake it with a message`
  );
}

// --- notification text ------------------------------------------------------

// Inter-session message frame. Both its properties were proven live: it rests on the bus protocol
// rather than a person's authority, and it refuses to escalate permissions — silence reads as suspicious.
export function orderBody(task: string, addr: string, unread: number, msgs: NotificationMessage[] = []) {
  return commonOrderBody(task, addr, unread, msgs, {
    header: 'Promptobus service notification',
    fetchLine: 'Fetch the mailbox: only mailbox marks messages read; ',
    workingOrder: 'the working order is in the bus rules',
  });
}

export function renderNotification(n: Notification) {
  return orderBody(n.task, n.address, n.unread, n.messages ?? []);
}

// --- messaging socket ------------------------------------------------------------

// Knock on the participant's messaging socket: one connection, two lines of line-delimited JSON.
// The auth line is always sent — macOS does not check it, and code without it is not portable.
function dial(
  socketPath: string,
  lines: string[],
  timeoutMs: number,
  dispatch = (send: () => void) => send(),
): Promise<ActivateResult> {
  return new Promise<ActivateResult>((resolve) => {
    let done = false;
    const finish = (r: ActivateResult) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    let sock: Socket;
    try {
      sock = connect(socketPath);
    } catch (e) {
      finish({ ok: false, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      return;
    }
    sock.setTimeout(timeoutMs);
    sock.on('error', (e) => {
      finish({ ok: false, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      sock.destroy();
    });
    sock.on('timeout', () => {
      finish({ ok: false, error: 'socket did not reply' });
      sock.destroy();
    });
    sock.on('connect', () => {
      // `end` only HALF-closes: the listener holds it for its own thirty seconds and the injection
      // protocol has no reply, hence `destroy` at once.
      try {
        dispatch(() =>
          sock.end(`${lines.join('\n')}\n`, () => {
            finish({ ok: true });
            sock.destroy();
          }),
        );
      } catch (error) {
        sock.destroy();
        finish({ ok: false, error: (error as Error).message });
      }
    });
  });
}

function authLine(token: unknown) {
  return JSON.stringify({ type: 'auth', token: token ?? '' });
}

export function knockSocket(
  endpoint: ActivationTarget['endpoint'],
  body: string,
  { timeoutMs = KNOCK_TIMEOUT_MS, dispatch = (send: () => void) => send() } = {},
) {
  return dial(
    endpoint!.socket!,
    [
      authLine(endpoint!.token),
      JSON.stringify({
        msgV: 1,
        msg_id: randomUUID(),
        type: 'user',
        message: { role: 'user', content: body },
        priority: 'next',
        from: KNOCK_FROM,
      }),
    ],
    timeoutMs,
    dispatch,
  );
}

// Channel smoke for `doctor`: a connection and one auth line, no message. A connection without a
// second line is harmless to the listener.
export function probeWake(socketPath: string, token: unknown, { timeoutMs = KNOCK_TIMEOUT_MS } = {}) {
  return dial(socketPath, [authLine(token)], timeoutMs);
}

/** Wake channel of THIS session — the diagnostics entry. `doctor` asks for the outcome, not the
 * variables, and the smoke sends no real message: that would cost a record in a person's feed. */
export async function checkWake(env = process.env): Promise<WakeProbe> {
  const socket = env.CLAUDE_CODE_MESSAGING_SOCKET?.trim();
  if (!socket) return { endpoint: null, ok: false, error: 'CLAUDE_CODE_MESSAGING_SOCKET is empty' };
  const r = await probeWake(socket, env.CLAUDE_CODE_MESSAGING_TOKEN);
  return { endpoint: socket, ok: !!r.ok, error: r.ok ? null : String(r.error ?? '') };
}

// Hand off this session's contact point. **A write for a foreign address is refused**, here rather
// than on the two callers; the session arrives as an ARGUMENT, since a Stop hook may lack the variable.
export function registerWake(
  home: string,
  task: string,
  addr: string,
  env = process.env,
  session: string | null = null,
  origin?: 'join',
) {
  try {
    if (
      origin === 'join' &&
      env.CLAUDE_CODE_MESSAGING_SOCKET?.trim() &&
      (!session || env.CLAUDE_CODE_SESSION_ID?.trim() !== session)
    )
      return false;
    const who = session ?? env.CLAUDE_CODE_SESSION_ID?.trim() ?? null;
    const held = foreignSession(home, task, addr, who);
    if (held) {
      sayForeignWrite(home, task, addr, held, who, `contact-point handoff`);
      return false;
    }
    const at = wakeAddressOf(home, task, addr);
    const socket = env.CLAUDE_CODE_MESSAGING_SOCKET?.trim() || null;
    const token = env.CLAUDE_CODE_MESSAGING_TOKEN?.trim() || null;
    const previous = readWake(home, at.task, at.address);
    if (!socket || (!token && previous?.token && previous.session === who)) return null;
    return writeDriverWake(home, at.task, at.address, CLAUDE, env, {
      socket,
      token,
      session: who || null,
    });
  } catch {
    // A safety net must not drop a bus-tool call; a failure is not "nothing to hand over", so join asks again.
    return false;
  }
}

// The handshake binds the session's own id once through the lift's pointer; a later id is refused
// and kept in the session record. `bound`, `refused` or `null`: 02-host § Session identity.
export function bindHandshake(
  home: string,
  task: string,
  addr: string,
  env = process.env,
  session: string | null = null,
  expected: { ref: string; launchId: string; reservation?: Participant } | 'join' | null = null,
) {
  try {
    const file = String(env?.[SESSION_RECORD_VAR] ?? '').trim();
    const who = session ?? env?.CLAUDE_CODE_SESSION_ID?.trim() ?? null;
    if (!file || !path.isAbsolute(file) || !who) return null;
    return withTaskLock(home, task, () => {
      const meta = readTask(home, task),
        participant = participantOf(meta, addr);
      if (
        !participant ||
        participant.harness === 'codex' ||
        participant.metadata?.nativeLaunchId ||
        participant.metadata?.nativeStop ||
        participant.metadata?.sessionRecord !== file
      )
        return null;
      const record = readRecordAt<ClaudeBindingRecord>(file);
      if (
        typeof record?.home !== 'string' ||
        canonicalPath(record.home) !== canonicalPath(home) ||
        record.task !== task ||
        record.address !== addr
      )
        return expected === 'join' ? 'refused' : null;
      if (
        expected &&
        expected !== 'join' &&
        (meta.status !== 'active' ||
          record.ref !== expected.ref ||
          record.launchId !== expected.launchId ||
          participant.harness !== CLAUDE ||
          (expected.reservation &&
            (!sameLaunch(participant, expected.reservation) || participant.metadata.sessionId !== who)) ||
          participant.sessionRef !== expected.ref)
      )
        return 'refused';
      const at = new Date().toISOString();
      if (record.sessionId && record.sessionId !== who) {
        if (expected === 'join') return 'refused';
        const refused = (Array.isArray(record.refused) ? record.refused : []).filter((r) => r?.session !== who);
        writeJsonAtomic(file, { ...record, refused: [...refused, { session: who, at }] }, { mode: 0o600 });
        return 'refused';
      }
      if (!record.sessionId) writeJsonAtomic(file, { ...record, sessionId: who, boundAt: at }, { mode: 0o600 });
      if (participant.metadata.sessionId !== who) {
        upsertParticipant(home, task, { ...participant, metadata: { ...participant.metadata, sessionId: who } });
      }
      return 'bound';
    });
  } catch {
    return expected === 'join' ? 'refused' : null;
  }
}

// A gate refusal must be VISIBLE: a silent `null` looks like healthy work. Both doors speak — the
// handshake here and the loop guard — and the line is written once per reason per process.
const sayForeignWrite = commonSayForeignWrite;
export { sayForeignWrite };

// --- translate harness-neutral context into this harness's config and argv ------
// Config and argv are halves of ONE `prepare`: the caller names the subject, this file the form.

// Participant MCP config: a harness-neutral server list into the form the binary reads. Which
// servers is the lift's decision; how they sit in the file is this driver's.
function mcpConfig({ servers }: LibPrepareContext['mcp'], pointer: string | null = null): LibMcpConfig {
  const bus = pointer ? (servers[PROMPTOBUS_SERVER] as LibMcpServer) : null;
  if (!bus) return { mcpServers: { ...servers } as Record<string, LibMcpServer> };
  return {
    mcpServers: { ...servers, [PROMPTOBUS_SERVER]: { ...bus, env: { ...bus.env, [SESSION_RECORD_VAR]: pointer! } } },
  };
}

// A lift that binds before launch points its bus entry at a fresh session record; a teamlead gets none.
function sessionRecordFor(
  role: string | null | undefined,
  { home, task, address, servers }: Partial<LibPrepareContext['mcp']> = {},
) {
  if (role === 'teamlead' || !home || !task || !address || !servers?.[PROMPTOBUS_SERVER]) return null;
  return role === 'orchestrator' ? claudeRootFile(home, task) : participantSessionPath(home, task, address);
}

// Pre-approve delivered servers: the reviewer is lifted without `--permission-mode` and would
// stall on the first non-bus server. The bus first, the rest alphabetically — the order is stable.
function mcpAllowedTools(mcpCfg: LibMcpConfig) {
  const names = Object.keys(mcpCfg.mcpServers ?? {});
  return [PROMPTOBUS_SERVER, ...names.filter((n) => n !== PROMPTOBUS_SERVER).sort()].map((n) => `mcp__${n}`);
}

// Host MCP identities are canonical pairs; this permissions file takes the namespaced spelling.
// Deliberately separate from `PHRASES.tool`, which is the short name a participant types.
export function mcpDenyTools(tools: readonly HostMcpTool[]) {
  return tools.map(({ server, tool }) => `mcp__${server}__${tool}`);
}

// Binary argv from the lift context. `--mcp-config` and `--allowedTools` are variadic and eat
// positionals, so the prompt sits only after a non-variadic option and always last.
function spawnArgv({
  ref,
  mcpConfigPath,
  mcpConfig: cfg,
  addDirs = [],
  pluginDir = null,
  settingsPath,
  model,
  effort = null,
  permissionMode = null,
  prompt,
  sessionId,
  isolateProject,
}: Pick<
  ClaudePrepareContext,
  'ref' | 'mcpConfigPath' | 'addDirs' | 'pluginDir' | 'settingsPath' | 'model' | 'effort' | 'permissionMode' | 'prompt'
> & { mcpConfig: LibMcpConfig; sessionId: string; isolateProject?: boolean }) {
  return [
    '--bg',
    '--name',
    ref,
    ...(isolateProject ? ['--strict-mcp-config'] : []),
    '--mcp-config',
    mcpConfigPath,
    '--allowedTools',
    ...mcpAllowedTools(cfg),
    ...(addDirs.length ? ['--add-dir', ...addDirs] : []),
    ...(pluginDir ? ['--plugin-dir', pluginDir] : []),
    '--settings',
    settingsPath,
    '--model',
    model,
    // --effort — only when set explicitly: without the flag the session lifts on
    // the binary default.
    ...(effort ? ['--effort', effort] : []),
    ...(permissionMode ? ['--permission-mode', permissionMode] : []),
    '--session-id',
    sessionId,
    prompt,
  ];
}

// Hook event the loop guard stands on — a Claude Code contract declared in `src/hooks.ts`. The
// adapter builds the command, and the harness knows the form it lands in.

/** Participant settings file; every key of it and why, including the server-choice dialog a
 * background session cannot answer: [03-cli.md § Spawn](../docs/reference/03-cli.md#spawn). */
function settingsFile({
  role: _role = null,
  denyTools,
  guardCommand,
  permissionMode = null,
  settingsSource,
}: Pick<ClaudePrepareContext, 'role' | 'denyTools' | 'guardCommand' | 'permissionMode' | 'settingsSource'>) {
  return {
    ...(denyTools?.length ? { permissions: { deny: denyTools } } : {}),
    enableAllProjectMcpServers: true,
    disableRemoteControl: true,
    ...(bypassesPrompts(permissionMode) ? { crossSessionInbound: 'accept' } : {}),
    viewMode: 'focus',
    hooks: Object.fromEntries(
      [GUARD_HOOK_EVENT, 'SessionStart'].map((event) => [
        event,
        [{ hooks: [{ type: 'command', command: guardCommand }] }],
      ]),
    ),
    ...skillSettings(settingsSource),
  };
}

function skillSettings(source: ClaudePrepareContext['settingsSource']) {
  if (!source?.root) return {};
  const file = path.join(source.root, '.claude', 'settings.json');
  if (!existsSync(file)) return {};
  try {
    const { skillOverrides } = JSON.parse(readFileSync(file, 'utf8'));
    return skillOverrides === undefined ? {} : { skillOverrides };
  } catch {
    warn(
      `${file}: workspace settings could not be parsed — personal copies of same-named skills` +
        ` are not suppressed for the participant. Fix the file or run ${source.syncHint()}`,
    );
    return {};
  }
}

/** Lift plan from harness-neutral context. Writes nothing and starts nothing: `--dry-run` prints
 * exactly this object and the real lift executes it, so print and deed cannot split. */
function prepare({
  ref,
  role = null,
  mcp,
  prompt,
  model,
  effort = null,
  permissionMode = null,
  addDirs = [],
  pluginDir = null,
  selectedContext = null,
  mcpConfigPath,
  settingsPath,
  guardCommand,
  denyTools = null,
  settingsSource,
  sessionId = randomUUID(),
}: ClaudePrepareContext): ClaudeLaunchPlan {
  const pointer = sessionRecordFor(role, mcp);
  const cfg = mcpConfig(mcp, pointer);
  const settings = settingsFile({
    role,
    denyTools,
    guardCommand,
    permissionMode,
    settingsSource: selectedContext ? undefined : settingsSource,
  });
  const record = pointer ? { home: mcp.home, task: mcp.task, address: mcp.address, sessionId: null } : null;
  const selectedPlugin = selectedContext
    ? path.join(path.dirname(settingsPath), `${path.basename(settingsPath)}-context`)
    : null;
  const manifestText = `${JSON.stringify({ name: 'participant-context', version: '1.0.0' })}\n`;
  if (selectedPlugin) assertNativePluginManifest(selectedPlugin, selectedContext!, manifestText);
  const selectedFiles = selectedContext
    ? selectedNativeFiles(selectedContext, path.join(selectedPlugin!, 'skills'))
    : [];
  const bootstrap = selectedNativePrompt(
    selectedContext,
    prompt,
    selectedPlugin ? path.join(selectedPlugin, 'bootstrap') : null!,
  );
  return {
    argv: spawnArgv({
      ref,
      mcpConfigPath,
      mcpConfig: cfg,
      addDirs: [...new Set([...addDirs, ...bootstrap.addDirs])],
      pluginDir: selectedPlugin ?? pluginDir,
      settingsPath,
      model,
      effort,
      permissionMode,
      prompt: bootstrap.argument,
      sessionId,
      isolateProject: mcp.isolateProject,
    }),
    claudeStartHook: { command: guardCommand, settingsPath },
    prelaunchBinding: { sessionId, ...(pointer ? { sessionRecord: pointer } : {}) },
    mcpConfig: cfg,
    mcpConfigPath,
    settings,
    ...(bootstrap.files.length ? { prompt } : {}),
    ...(selectedContext ? { skillsNote: `${selectedContext.skills.length} selected skills → ${selectedPlugin}` } : {}),
    // File order is write order. The config carries substituted tokens and is marked secret:
    // placing it at `0600` is the caller's job, and the harness need not know about `chmod`.
    files: [
      ...selectedFiles,
      ...(selectedPlugin
        ? [
            {
              path: path.join(selectedPlugin, '.claude-plugin', 'plugin.json'),
              text: manifestText,
              selectedContext: selectedContext!,
              secret: false,
            },
          ]
        : []),
      ...bootstrap.files,
      { path: mcpConfigPath, text: `${JSON.stringify(cfg, null, 2)}\n`, secret: true },
      { path: settingsPath, text: `${JSON.stringify(settings, null, 2)}\n`, secret: false },
      ...(record ? [{ path: pointer!, text: `${JSON.stringify(record, null, 2)}\n`, secret: true }] : []),
    ],
  };
}

function replaceMcpServers(plan: LibLaunchPlan, servers: Record<string, LibMcpServer>): void {
  if (plan.service) {
    const owned = (plan as ClaudeLaunchPlan).claudeStartHook;
    const settings = plan.settings as ReturnType<typeof settingsFile>;
    const groups = settings.hooks?.SessionStart;
    const file = owned && plan.files.find((entry) => entry.path === owned.settingsPath);
    const hooks = groups
      ?.flatMap((group) => group.hooks)
      .filter((hook) => hook.type === 'command' && hook.command === owned?.command);
    if (!owned?.command || !file || hooks?.length !== 1 || !plan.env?.PROMPTOBUS_SERVICE_HOME) {
      throw new Error('Managed Claude launch requires its owned SessionStart hook');
    }
    hooks[0]!.command +=
      ' ' +
      ['--client-file', plan.service.credentialFile, '--service-home', plan.env.PROMPTOBUS_SERVICE_HOME]
        .map(shellQuote)
        .join(' ');
    const executionHook = { type: 'command', command: hooks[0]!.command, onFailure: 'block' };
    for (const event of ['UserPromptSubmit', 'PreToolUse']) {
      settings.hooks = {
        ...settings.hooks,
        [event]: [...(settings.hooks?.[event as keyof typeof settings.hooks] ?? []), { hooks: [executionHook] }],
      };
    }
    file.text = `${JSON.stringify(settings, null, 2)}\n`;
  }
  const former = plan.mcpConfig as LibMcpConfig;
  const { reviewer_files: previousFiles, ...kept } = former.mcpServers;
  replaceLaunchMcpConfig(plan, { ...former, mcpServers: { ...kept, ...servers } });
}

const sessionEnv = sessionEnvFor(SESSION_ENV_DROP);

function optionRefusal() {
  return null;
}

// Canonical-server names shadowed by a person's personal records. The personal config is a harness
// property: a second driver keeps it elsewhere and in another format.
function shadowedUserServers(names: string[]) {
  return claudeUserMcp(names).shadowed;
}

// --- driver operations ----------------------------------------------------------

export function readClaudeStartupSession(
  source: { executable: string; nativeStore: string },
  sessionId: string,
  name: string,
  cwd: string,
) {
  const { list } = readBgSessions({ fresh: true, source });
  const matches = list?.filter(
    (raw) =>
      recordOf(raw) && raw.sessionId === sessionId && raw.name === name && raw.cwd === cwd && raw.state === 'working',
  );
  return matches?.length === 1 ? { sessionId, name, cwd } : null;
}

// State of one session for a snapshot, off the registry cache — without it each participant would
// cost a `claude agents --json` run. An unreadable list is `null`: unknown is not death.
function inspect(ref: string, sessions: unknown[] | null | undefined = undefined): SessionView | null {
  let list = sessions;
  if (list === undefined) {
    // A binary nobody could start is a refusal with its reason, not an unparsed list: the
    // snapshot keeps the reason on this participant's line instead of dropping every line.
    const read = readBgSessions();
    if (read.missing) throw new GateError(read.missing);
    ({ list } = read);
  }
  if (list === null) return null;
  const hit = findSession(list, ref);
  // No record at all: `claude stop` drops it entirely, and a failed lift never creates one. The
  // words are ours — the state machine does not know about `claude agents` and must not.
  if (!hit) {
    return {
      state: 'gone',
      busy: false,
      stall: { kind: 'gone', reason: 'no session record in claude agents' },
      id: null,
      note: null,
    };
  }
  const live = sessionLiveness(hit, list);
  return {
    state: live === 'stale' ? 'stale' : 'alive',
    // Busyness is the record's `status` field: `busy` while thinking, `idle` after
    // giving up the turn.
    busy: String(hit.status ?? '').toLowerCase() === 'busy',
    // A record that outlived its daemon also has `blocked`, but there is no stall
    // to parse: nobody to wake, and that is a separate outcome with its own words.
    stall: live === 'stale' ? { kind: 'stale', reason: 'the record outlived its daemon' } : sessionStall(hit),
    id: (hit.id as string | null | undefined) ?? null,
    note: (hit.status ?? hit.state ?? 'running') as string,
  };
}

// Lift a background session from its plan. Start and the lifted check are shared with the reviewer
// role ([liftoff.js](liftoff.js)); argv comes from the plan, because the plan is what runs.
async function spawn(
  plan: LibLaunchPlan,
  {
    tool,
    ref,
    role,
    cwd,
    env,
    home,
    task,
    address,
    launchFailNote,
    deadNote,
    unboundNote,
    persist,
    awaitOptions,
    host,
    noun,
    requireFullSession,
    requireLaunchMatch,
  }: LibSpawnContext,
) {
  const pointer = plan.service ? (plan.prelaunchBinding?.sessionRecord ?? claudeRootFile(home, task)) : null;
  const root = (plan as ClaudePlan).claudeRoot;
  if (root && (!pointer || role !== 'orchestrator' || Boolean(root.resume) !== (plan.argv.at(-3) === '--resume')))
    throw new GateError('Claude root requires its managed launch and exact reservation');
  const deferred = role === 'teamlead' || Boolean(root);
  let launchTool = tool;
  let launchSource:
    | { executable: string; nativeStore: string; binary: ReturnType<typeof recordVersion>; dev: bigint; ino: bigint }
    | undefined;
  let actualId: string | null = null;
  let dispatched = false;
  try {
    if (plan.service && (!parseVersion(tool.version) || versionLess(tool.version, '2.1.295'))) {
      throw new GateError(
        `Managed Claude launch requires Claude Code >=2.1.295 for fail-closed prompt and tool hooks; found ${tool.version?.trim() || 'unknown'}`,
      );
    }
    const previousParticipant =
      deferred && taskExists(home, task)
        ? withTaskLock(home, task, () => structuredClone(participantOf(readTask(home, task), address) ?? null))
        : undefined;
    if (pointer) {
      const previous = root ? null : readRecordAt<ClaudeBindingRecord>(pointer);
      if (previous) delete previous.expectedSessionId;
      if (previous) {
        for (const key of [
          'nativeAdmission',
          'nativeAdmissionEvidence',
          'nativeStartEvidence',
          'nativeAdmissionUnknown',
          'nativeStartupCandidate',
        ])
          delete (previous as Record<string, unknown>)[key];
      }
      const selected = wouldResolve(tool.bin!, env, cwd);
      if (!selected) throw new GateError('Claude managed launch has no resolved native executable');
      const store = claudeHome(env);
      if (!path.isAbsolute(store)) throw new GateError('Claude managed native account store must be absolute');
      const executable = realpathSync(selected),
        nativeStore = realpathSync(store);
      const directory = statSync(nativeStore, { bigint: true });
      if (!directory.isDirectory()) throw new GateError('Claude managed native account store must be a directory');
      launchSource = {
        executable,
        nativeStore,
        binary: recordVersion(executable),
        dev: directory.dev,
        ino: directory.ino,
      };
      launchTool = { ...tool, bin: executable };
      const next = {
        ...previous,
        ref,
        home,
        task,
        address,
        launchId: plan.service!.launchId,
        sessionId: null,
        nativeCommand: {
          executable: launchSource.binary,
          argv: [...plan.argv],
          nativeStore,
          cwd: realpathSync(cwd),
        },
      };
      if (root) writeClaudeRoot(pointer, root, next, { home, task, address, ref, cwd, env }, nativeStore);
      else if (plan.driverReservation)
        withTaskLock(home, task, () => {
          requireDriverReservation(home, task, address, plan.driverReservation);
          writeJsonAtomic(pointer, next, { mode: 0o600 });
        });
      else writeJsonAtomic(pointer, next, { mode: 0o600 });
      plan.sessionRecord = pointer;
    }
    const rootSessions = () =>
      readBgSessions({
        fresh: true,
        source: { executable: launchSource!.executable, nativeStore: launchSource!.nativeStore },
        requireSessionIds: true,
      }).list;
    let registered: string | null = null;
    return await liftoffParticipant({
      tool: launchTool,
      argv: plan.argv,
      cwd,
      env,
      name: ref,
      role,
      registry: registryOf(host),
      launchFailNote,
      deadNote,
      unboundNote,
      persist: root
        ? (session) => {
            registered = session;
          }
        : persist,
      awaitOptions: root
        ? {
            ...awaitOptions,
            sessions: rootSessions,
          }
        : awaitOptions,
      home,
      task,
      address,
      launch: plan,
      preboundSessionId: deferred ? null : plan.prelaunchBinding?.sessionId,
      preboundSessionRecord: deferred ? null : (plan.prelaunchBinding?.sessionRecord ?? null),
      noun,
      requireFullSession: root ? true : requireFullSession,
      requireLaunchMatch: root ? true : requireLaunchMatch,
      ...(plan.service
        ? {
            expectedBinding: {
              reservation: plan.driverReservation,
              sessionHint: plan.prelaunchBinding?.sessionId,
              ref,
              record: pointer!,
              launchId: plan.service.launchId,
              deferTaskBinding: deferred,
              ...(previousParticipant !== undefined ? { previousParticipant } : {}),
            },
            beforeStart: async () => {
              await plan.service!.beforeStart(pointer!);
              dispatched = true;
            },
            afterBind: async (id: string) => {
              if (!root) actualId = id;
              if (
                !root &&
                bindHandshake(home, task, address, { ...env, [SESSION_RECORD_VAR]: pointer! }, id, {
                  ref,
                  launchId: plan.service!.launchId,
                  reservation: plan.driverReservation,
                }) !== 'bound'
              ) {
                throw new GateError('Claude native session did not bind its owned launch record');
              }
              const deadline = Date.now() + 10_000;
              for (;;) {
                const record = readPrivate(pointer!);
                if (
                  !recordOf(record) ||
                  record.launchId !== plan.service!.launchId ||
                  record.ref !== ref ||
                  (record.sessionId !== id && !(root && record.sessionId === null))
                ) {
                  throw new GateError('Claude launch changed before its verified native startup completed');
                }
                if (
                  recordOf(record.nativeAdmission) &&
                  record.nativeAdmission.nativeId === id &&
                  recordOf(record.nativeAdmissionEvidence) &&
                  record.nativeAdmissionEvidence.source === (root?.resume ? 'resume' : 'startup')
                ) {
                  if (root) {
                    const proc = processRecord(record.nativeAdmission.process);
                    const matches = rootSessions()?.filter((row) => recordOf(row) && row.sessionId === id);
                    const row = matches?.[0];
                    if (
                      !proc ||
                      matches?.length !== 1 ||
                      !recordOf(row) ||
                      row.name !== ref ||
                      row.cwd !== realpathSync(cwd) ||
                      row.id !== registered ||
                      row.pid !== proc.pid
                    )
                      throw new GateError('Claude root registry changed its native process');
                    actualId = id;
                    persist(registered, 'alive', id);
                  }
                  break;
                }
                if (Date.now() >= deadline)
                  throw new GateError('Claude native startup admission did not complete before the launch deadline');
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
              await plan.service!.realize(id);
            },
          }
        : {}),
      // The late-start hook. `host` names the availability cache; a caller that hands none simply
      // gets no mark, and the lift behaves exactly as before.
      sayLimit: (output) => markLimitAtStart(host, output),
    });
  } catch (error) {
    return revokeFailedManagedLaunch(plan, error, async () => {
      if (!pointer) return;
      if (root && !dispatched) return restoreClaudeRoot(root, pointer, plan.service!.launchId);
      if (!actualId) return;
      const record = readPrivate(pointer);
      if (
        !recordOf(record) ||
        record.launchId !== plan.service?.launchId ||
        record.ref !== ref ||
        record.sessionId !== actualId
      ) {
        throw new GateError('Failed Claude launch changed ownership before native stop; retain it for inspection');
      }
      const source = launchSource!;
      const { executable, nativeStore } = source;
      const registrySource = { executable, nativeStore };
      const sourceAvailable = () => {
        try {
          const current = statSync(nativeStore, { bigint: true });
          return (
            current.isDirectory() &&
            current.dev === source.dev &&
            current.ino === source.ino &&
            sameRecordVersion(source.binary) &&
            realpathSync(nativeStore) === nativeStore
          );
        } catch {
          return false;
        }
      };
      const sessions = () => {
        if (!sourceAvailable()) return null;
        const { list } = readBgSessions({ fresh: true, requireSessionIds: true, source: registrySource });
        return sourceAvailable() ? list : null;
      };
      const listed = sessions();
      if (listed === null) throw new GateError('Failed Claude launch has no readable native registry for stop');
      const owned = findSession(
        listed.filter((row) => recordOf(row) && row.sessionId === actualId),
        ref,
      );
      const proc = root && recordOf(record.nativeAdmission) && processRecord(record.nativeAdmission.process);
      if (
        root &&
        (!proc ||
          (owned &&
            (owned.pid !== proc.pid ||
              processState(proc) !== 'alive' ||
              listed.filter((row) => recordOf(row) && row.sessionId === actualId).length !== 1)))
      )
        throw new GateError('Claude root no longer owns the registered process');
      if (!owned) {
        if (listed.some((row) => recordOf(row) && (row.sessionId === actualId || row.id === actualId))) {
          throw new GateError('Failed Claude launch changed ownership before native stop; retain it for inspection');
        }
        if (root && proc && processState(proc) === 'dead') restoreClaudeRoot(root, pointer, plan.service!.launchId);
        return;
      }
      const stopped = sourceAvailable() ? runClaude(['stop', actualId], registrySource) : null;
      if (stopped?.r?.status !== 0 || (await awaitSessionGone(ref, { sessionId: actualId, sessions })) !== 'gone') {
        throw new GateError('Failed Claude native admission could not confirm its owned session stopped');
      }
      if (root) {
        if (!proc || processState(proc) !== 'dead') throw new GateError('Claude root process exit is unconfirmed');
        restoreClaudeRoot(root, pointer, plan.service!.launchId);
      }
      plan.liveSeat?.stopped();
    });
  }
}

// Ceiling for waiting on session death, and the poll step — both measured, not chosen:
// [05-drivers.md](../docs/reference/05-drivers.md#a-stop-returns-after-the-record-is-gone-not-after-the-command-returns).
const STOP_GONE_TIMEOUT_MS = 10_000;
const STOP_GONE_STEP_MS = 100;

// Wait until the session record is gone. A tristate — `gone`, `timeout`, `unreadable` — because
// saying "closed" on an unreadable registry asserts the unchecked. The list is taken fresh each probe.
async function awaitSessionGone(
  ref: string,
  {
    timeoutMs = STOP_GONE_TIMEOUT_MS,
    stepMs = STOP_GONE_STEP_MS,
    sessionId,
    sessions = () => readBgSessions({ fresh: true, requireSessionIds: !!sessionId }).list,
  }: {
    timeoutMs?: number;
    stepMs?: number;
    sessionId?: string;
    sessions?: () => unknown[] | null;
  } = {},
) {
  const edge = Date.now() + timeoutMs;
  for (;;) {
    const list = sessions();
    // No point repeating on an unreadable reply: a parse refusal is not cached, and the next probe
    // would ask the same external process with the same outcome until the ceiling.
    if (list === null) return 'unreadable';
    const present = sessionId
      ? list.some((row) => recordOf(row) && row.sessionId === sessionId)
      : findSession(list, ref);
    if (!present) return 'gone';
    if (Date.now() >= edge) return 'timeout';
    await new Promise((r) => {
      setTimeout(r, stepMs);
    });
  }
}

// Stop a background session. **Idempotent, and that is not a relaxation** — "nothing to stop" is an
// outcome with its own words. It returns after the RECORD is gone, not after the command returns.
async function stop(ref: string, waitOptions: { timeoutMs?: number; stepMs?: number } | undefined = undefined) {
  const read = readBgSessions();
  if (read.missing) return { ok: false, stopped: false, note: read.missing };
  const { list } = read;
  // Not "nothing to stop": an unread registry says nothing about the session, and it may run on.
  if (list === null)
    return { ok: false, stopped: false, note: `${PHRASES.unreadable} — session «${ref}» was not stopped` };
  const hit = findSession(list, ref);
  const id = hit?.id ?? null;
  if (!hit) return { ok: true, stopped: false, note: `session «${ref}» is not in the list` };
  // What stands behind a record without an identifier is not visible from here, and there is
  // nothing to assert about its process: said is exactly what is known.
  if (!id) return { ok: true, stopped: false, note: `record «${ref}» has no identifier — nothing to stop with` };
  const { r, missing } = runClaude(['stop', id as string]);
  if (missing) return { ok: false, stopped: false, note: `claude stop ${id}: ${missing}` };
  if (r!.error) return { ok: false, stopped: false, note: `claude stop ${id}: ${r!.error.message}` };
  if (r!.status !== 0) {
    const said = `${r!.stdout ?? ''}\n${r!.stderr ?? ''}`.trim().split('\n')[0] ?? '';
    return {
      ok: false,
      stopped: false,
      note: `claude stop ${id} exited with code ${r!.status}${said ? `: ${said}` : ''}`,
    };
  }
  // The list changes after `stop` — without a reset the next reader would see a
  // closed session as alive.
  resetBgSessionsCache();
  const seen = await awaitSessionGone(ref, waitOptions);
  if (seen !== 'gone') {
    // Stop ran with nothing to confirm it. Declaring it stopped is forbidden — directory cleanup
    // follows. `ok`, because the command ran: what failed is the CONFIRMATION, not the stop.
    return {
      ok: true,
      stopped: false,
      attempted: true,
      note:
        seen === 'unreadable'
          ? `claude stop ${id} ran, the registry after it is unreadable — stop not confirmed`
          : `claude stop ${id} ran, but the session record did not leave claude agents in ` +
            `${Math.round(STOP_GONE_TIMEOUT_MS / 1000)} s — the harness has not finished stopping it`,
    };
  }
  return { ok: true, stopped: true, note: `session ${id} closed` };
}

function stopEvidence(home: string, task: string, ref: string, owner: Participant | null, env: NodeJS.ProcessEnv) {
  const nativeStore = realpathSync(claudeHome(env));
  const evidence = claudeRootStopEvidence(home, task, ref, owner, nativeStore);
  const {
    executable,
    receipt: { version, proc, threadId },
  } = evidence;
  const bin = harnessBin('claude').bin;
  const selected = bin && wouldResolve(bin, commonPollEnvironment());
  if (!selected || realpathSync(selected) !== executable.file)
    throw new GateError('Claude root Stop lost its executable');
  const source = { executable: executable.file, nativeStore };
  const current = () => sameRecordVersion(executable) && sameRecordVersion(version);
  const sessions = () => {
    if (!current()) return null;
    const { list } = readBgSessions({ fresh: true, requireSessionIds: true, source });
    return current() ? list : null;
  };
  const gone = () =>
    processState(proc) === 'dead' &&
    sessions()?.every((row) => recordOf(row) && row.sessionId !== threadId && row.name !== ref) === true;
  return { ...evidence, source, sessions, gone, current };
}

async function stopClaudeRoot(ref: string, selection: StopSelection) {
  const { home, task, address, launchId, sessionId } = selection;
  const owner = participantOf(readTask(home, task), address);
  if (!owner || owner.metadata.owner !== owner.metadata.sessionId)
    throw new GateError('Claude root Stop lost the recorded owner');
  const target = stopEvidence(home, task, ref, owner, commonPollEnvironment());
  const { source, sessions, binding, receipt, receiptFile } = target;
  const rows = sessions()?.filter((row) => recordOf(row) && (row.sessionId === sessionId || row.name === ref));
  const row = rows?.[0];
  if (
    owner.metadata.nativeStop ||
    binding.launchId !== launchId ||
    binding.threadId !== sessionId ||
    rows?.length !== 1 ||
    !recordOf(row) ||
    row.sessionId !== sessionId ||
    row.name !== ref ||
    typeof owner.metadata.session !== 'string' ||
    row.id !== owner.metadata.session ||
    row.pid !== receipt.proc.pid ||
    row.cwd !== binding.cwd ||
    processState(receipt.proc) !== 'alive'
  )
    throw new GateError('Claude root Stop requires the same live registered generation');

  selection.verify();
  if (!target.current()) throw new GateError('Claude root Stop record changed');
  const result = runClaude(['stop', binding.threadId], source);
  resetBgSessionsCache();
  if (result.r?.status !== 0 || (await awaitSessionGone(ref, { sessionId: binding.threadId, sessions })) !== 'gone')
    throw new GateError('Claude root Stop was not confirmed');
  withTaskLock(home, task, () => {
    selection.verify();
    if (!isDeepStrictEqual(owner, participantOf(readTask(home, task), address)) || !target.gone())
      throw new GateError('Claude root Stop lost its owner or process confirmation');
    target.confirmHistory();
    writeFileSync(receiptFile, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    retainNativeStop(binding, receiptFile);
  });
  return { ok: true, stopped: true, note: 'Claude root session closed' };
}

/** Claude Code driver — capabilities including role lifts and tool/MCP denies. */
export const claudeDriver = {
  installHooks: {
    rel: path.join('.claude', 'settings.json'),
    skillsRel: CLAUDE_SKILLS_REL,
    style: 'nested',
    busEvent: BUS_HOOK_EVENT,
    guardEvents: [GUARD_HOOK_EVENT, GUARD_START_EVENT],
    wrap(doc, hooks) {
      const next = { ...doc };
      if (Object.keys(hooks).length) next.hooks = hooks;
      else delete next.hooks;
      return next;
    },
  },
  reporterQuestion: askClaudeReporter((endpoint, body, dispatch) => knockSocket(endpoint, body, { dispatch })),
  reservationSource: 'session-list',
  id: CLAUDE,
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
    // Binary name: the path is resolved by it, and the `--dry-run` command is
    // printed by it.
    tool: CLAUDE,
    readsVersion: true,
    effortLevels: EFFORT_LEVELS,
    permissionModes: PERMISSION_MODES,
    defaultPermissionMode: DEFAULT_PERMISSION_MODE,
    defaultModel: DEFAULT_MODEL,
    // Alias → the one id it resolves to today, handed over through the registry rather than
    // imported. This is `MODEL_ALIAS_IDS`, NOT the scope table the availability adapter gets.
    modelAliases: MODEL_ALIAS_IDS,
    denyTools: REVIEWER_DENY,
    provenVersion: PROVEN_CLAUDE_VERSION,
    // Channel — the messaging socket of a live session: a knock writes a turn
    // into it.
    knockChannel: 'socket',
    identityVar: 'CLAUDE_CODE_SESSION_ID',
    mcpIdentity: null,
    managedSessionRecordVar: SESSION_RECORD_VAR,
    managedHeadersHelper: true,
    nativeBindingField: 'sessionId' as const,
    standaloneRoot: true,
    managedBindingMode: 'hook' as const,
    managedStartHook: { event: 'SessionStart', idField: 'session_id' },
    envDrop: SESSION_ENV_DROP,
    // Claude Code takes the workspace skills directory as a flag on one lift.
    skillsDir: true,
    selectedContext: true,
    teamleadGuardScope: 'child' as const,
    // Nothing of this driver's lands in the participant's working directory: its mcp-config and
    // settings go to the task store, so there is no directory for a lift to overwrite.
    launchDirs: [],
  },
  phrases: PHRASES,
  // Availability adapter — the account question, asked before any session exists. The inventory is
  // handed over from here: it is this driver's dictionary, and the adapter must not import it back.
  availability: claudeAvailability(inventoryFor, MODEL_SCOPE_IDS),
  // Translating harness-neutral context into a lift plan has no capability of its own: without it
  // there is no `spawn`, and declaring it separately would declare half an operation.
  prepare,
  managedRoot: {
    ...claudeRoot(prepare, claudeHome, PERMISSION_MODES, DEFAULT_PERMISSION_MODE),
    confirmStop(proof, owner, env) {
      if (!proof.home || !proof.task) return false;
      const target = stopEvidence(proof.home, proof.task, proof.ref, owner, env);
      return (
        proof.receiptFile === target.receiptFile &&
        isDeepStrictEqual(readPrivate(target.receiptFile), target.receipt) &&
        target.gone()
      );
    },
  },
  prepareRootLaunch: prepareClaudeRoot,
  replaceMcpServers,
  managedHttpServer: ({ url, tokenVariable, credentialFile, serviceHome, host }) => {
    if (credentialFile && serviceHome && host) {
      const headersHelper = [
        host.nodePath(),
        ...host.busArgv(['service', 'headers', '--client-file', credentialFile, '--service-home', serviceHome]),
      ]
        .map(shellQuote)
        .join(' ');
      return { type: 'http', url, headersHelper };
    }
    return { type: 'http', url, headers: { Authorization: `Bearer ${'${' + tokenVariable + '}'}` } };
  },
  stageManagedLaunchProvenance: ({ ownerEnv, actorEnv }) => {
    const store = (source: NodeJS.ProcessEnv) =>
      source.CLAUDE_CONFIG_DIR ||
      ((process.platform === 'win32' ? source.USERPROFILE : source.HOME)
        ? path.join((process.platform === 'win32' ? source.USERPROFILE : source.HOME)!, '.claude')
        : null);
    let nativeStore: string | null = null;
    const trustedStore = store(ownerEnv),
      actualStore = store(actorEnv);
    if (trustedStore && actualStore && path.isAbsolute(trustedStore) && path.isAbsolute(actualStore)) {
      try {
        const trusted = realpathSync(trustedStore);
        if (trusted === realpathSync(actualStore)) nativeStore = trusted;
      } catch {
        /* Missing native state is not established by an environment default. */
      }
    }
    return {
      state: nativeStore ? 'candidate' : 'unknown',
      nativeStore,
      source: nativeStore
        ? ownerEnv.CLAUDE_CONFIG_DIR
          ? 'owner-environment/CLAUDE_CONFIG_DIR'
          : 'owner-environment/native-default'
        : 'unknown',
      ...(nativeStore
        ? {}
        : { reason: 'actual native identity store is not established by the trusted launch snapshot' }),
    };
  },
  verifyManagedNativeAdmission: async ({ record, nativeId, nativeStore, process: proc, observeCurrentProcess }) => {
    const evidence = record.nativeAdmissionEvidence,
      command = record.nativeCommand,
      provenance = record.nativeLaunchProvenance;
    if (
      !nativeStore ||
      !proc ||
      !recordOf(provenance) ||
      provenance.state !== 'candidate' ||
      provenance.nativeStore !== nativeStore ||
      !recordOf(evidence) ||
      evidence.kind !== 'native-session-start' ||
      !matchesClaudeStart(record, evidence.source, nativeId, evidence.transcript) ||
      (record.claudeRoot === true && (evidence.launchId !== record.launchId || evidence.ref !== record.ref)) ||
      evidence.nativeStore !== nativeStore ||
      evidence.nativeId !== nativeId ||
      !isDeepStrictEqual(evidence.process, proc) ||
      !recordOf(command) ||
      command.nativeStore !== nativeStore ||
      !recordOf(command.executable) ||
      typeof command.executable.file !== 'string' ||
      typeof command.executable.version !== 'string' ||
      !path.isAbsolute(command.executable.file) ||
      realpathSync(command.executable.file) !== command.executable.file ||
      !isDeepStrictEqual(evidence.executable, command.executable) ||
      !sameRecordVersion(command.executable as { file: string; version: string }) ||
      typeof evidence.transcript !== 'string' ||
      !path.isAbsolute(evidence.transcript) ||
      !contained(nativeStore, evidence.transcript) ||
      path.basename(evidence.transcript) !== `${nativeId}.jsonl` ||
      (evidence.registry !== undefined &&
        (!recordOf(evidence.registry) ||
          evidence.registry.sessionId !== nativeId ||
          evidence.registry.name !== record.ref ||
          typeof command.cwd !== 'string' ||
          evidence.registry.cwd !== command.cwd)) ||
      (observeCurrentProcess && (await processExecutable(proc)) !== command.executable.file)
    ) {
      throw new Error('Managed Claude requires its actual startup/owned command/store/process publication');
    }
  },
  isFreshManagedNativeAdmission: ({ record, nativeStore, process: proc }) =>
    nativeStore !== null &&
    proc !== null &&
    recordOf(record.nativeAdmissionEvidence) &&
    record.nativeAdmissionEvidence.kind === 'native-session-start' &&
    record.nativeAdmissionEvidence.source === 'startup',
  bindManagedStart: ({
    home,
    task,
    nativeId,
    idField,
    file,
    published,
    participant,
    version,
    record,
    transcript: rawTranscript,
    nativeProof,
  }) => {
    if (
      nativeProof &&
      (nativeProof.binding.harness !== CLAUDE ||
        nativeProof.binding.nativeId !== nativeId ||
        !sameRecordVersion(nativeProof.version) ||
        nativeProof.version.file !== file ||
        !sameRecordVersion(nativeProof.evidence.executable) ||
        processState(nativeProof.binding.process) !== 'alive' ||
        !recordOf(record.nativeCommand) ||
        !isDeepStrictEqual(record.nativeCommand.executable, nativeProof.evidence.executable) ||
        (record.nativeAdmission !== undefined && !isDeepStrictEqual(record.nativeAdmission, nativeProof.binding)))
    ) {
      throw new GateError('Managed native proof changed its owned record, executable or process generation');
    }
    if (
      record.claudeRoot === true &&
      record.nativeAdmissionTransition !== undefined &&
      participant?.metadata.nativeLaunchId !== record.launchId &&
      !matchesClaudeResumeClaim(record, participant, file, nativeId)
    )
      throw new GateError('Claude resume lost its previous owner or launcher claim');
    if (
      record.claudeRoot === true &&
      (!nativeProof ||
        (record.nativeAdmissionEvidence && !isDeepStrictEqual(record.nativeAdmissionEvidence, nativeProof.evidence)))
    )
      throw new GateError('Claude root requires its original SessionStart proof');
    if (record[idField] && record[idField] !== nativeId) {
      throw new GateError('Managed native start disagrees with the owned native identity');
    }
    let transcript: string | null = null;
    if (typeof rawTranscript === 'string' && path.isAbsolute(rawTranscript)) {
      try {
        transcript = realpathSync(rawTranscript);
      } catch {
        /* A missing transcript is not native-store proof. */
      }
    }
    const previousStart = recordOf(record.nativeStartEvidence) ? record.nativeStartEvidence : null;
    if (
      rawTranscript === undefined &&
      previousStart?.kind === 'native-hook' &&
      previousStart.harness === CLAUDE &&
      previousStart.nativeId === nativeId &&
      typeof previousStart.transcript === 'string'
    ) {
      transcript = previousStart.transcript;
    }
    if (!sameRecordVersion(version)) throw new GateError('Managed native start record changed before publication');
    const next: Record<string, unknown> = {
      ...record,
      [idField]: nativeId,
      boundAt: record.boundAt ?? new Date().toISOString(),
      nativeStartEvidence: { kind: 'native-hook', harness: CLAUDE, nativeId, transcript },
      ...(nativeProof ? { nativeAdmission: nativeProof.binding, nativeAdmissionEvidence: nativeProof.evidence } : {}),
      ...(!record.nativeAdmission && !nativeProof
        ? {
            nativeAdmissionUnknown: {
              harness: CLAUDE,
              nativeId,
              reason: 'actual native store and process birth require owned launch readback',
            },
          }
        : {}),
    };
    if (nativeProof) {
      delete next.nativeAdmissionUnknown;
      delete next.nativeStartupCandidate;
    }
    if (!isDeepStrictEqual(record, next)) writeJsonAtomic(file, next, { mode: 0o600 });
    if (record.claudeRoot === true && participant?.metadata.nativeLaunchId !== record.launchId)
      return { published: false };
    if (published && participant!.metadata.sessionId !== nativeId) {
      upsertParticipant(home, task, { ...participant!, metadata: { ...participant!.metadata, sessionId: nativeId } });
    }
    return { published };
  },
  confirmsManagedResume(record, owner, { nativeProof, record: file, nativeId }) {
    return (
      nativeProof?.evidence.source === 'resume' &&
      nativeProof.binding.harness === CLAUDE &&
      nativeProof.binding.nativeId === nativeId &&
      matchesClaudeResumeClaim(record, owner, file, nativeId)
    );
  },
  async verifyManagedExecution({ record: file, launchId, ref, event, hookParent }) {
    const version = recordVersion(file);
    const record = readPrivate(file);
    const evidence = recordOf(record) ? (record.nativeAdmissionEvidence ?? record.nativeStartupCandidate) : null;
    const command = recordOf(record) && recordOf(record.nativeCommand) ? record.nativeCommand : null;
    if (
      !recordOf(record) ||
      record.launchId !== launchId ||
      record.ref !== ref ||
      record.sessionId !== event.session_id ||
      !recordOf(evidence) ||
      evidence.kind !== 'native-session-start' ||
      (evidence.source !== 'startup' && !(record.claudeRoot === true && evidence.source === 'resume')) ||
      !command ||
      evidence.nativeStore !== command.nativeStore ||
      !isDeepStrictEqual(evidence.executable, command.executable) ||
      (!record.nativeAdmissionEvidence && (evidence.launchId !== launchId || evidence.ref !== ref)) ||
      evidence.nativeId !== event.session_id ||
      typeof evidence.transcript !== 'string' ||
      (event.transcript_path !== undefined && event.transcript_path !== evidence.transcript) ||
      !isDeepStrictEqual(evidence.process, await hookParent()) ||
      !sameRecordVersion(version)
    ) {
      throw new Error('Claude execution requires the same verified fresh startup and native process');
    }
    return { transcript: evidence.transcript, source: evidence.source };
  },
  proveManagedHookStart: async ({
    harness,
    home,
    task,
    address,
    ref,
    record: recordPath,
    launchId,
    deferTaskBinding,
    nativeId,
    event,
    cwd,
    verifyClaudeRegistry,
    hookParent,
    processExecutable: inspectExecutable,
    recordVersion: versionOf,
    sameRecordVersion: sameVersion,
    readPrivate: readPriv,
    withTaskLock: underTaskLock,
    writeJsonAtomic: writeAtomic,
    taskExists: hasTask,
    bind,
  }) => {
    const initial = deferTaskBinding ? readPriv(recordPath) : null;
    const root = recordOf(initial) && initial.claudeRoot === true;
    if (root && verifyClaudeRegistry && initial.nativeAdmissionEvidence) {
      const deadline = Date.now() + 10_000;
      while (
        !hasTask(home, task) ||
        participantOf(readTask(home, task), address)?.metadata.nativeLaunchId !== launchId
      ) {
        const current = readPriv(recordPath);
        if (!recordOf(current) || current.launchId !== launchId || Date.now() >= deadline)
          throw new GateError('Claude root execution has no current owner');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (
      root &&
      (initial.cwd !== realpathSync(cwd) ||
        initial.launchId !== launchId ||
        initial.ref !== ref ||
        event.source !== (initial.nativeAdmissionTransition ? 'resume' : 'startup'))
    )
      throw new GateError('Claude root hook changed its launch or conversation');
    let { published } = root
      ? { published: false }
      : bind({
          harness,
          home,
          task,
          address,
          ref,
          record: recordPath,
          launchId,
          nativeId,
          deferTaskBinding,
          transcript: event.transcript_path,
        });
    if (event.source !== 'startup' && !(root && event.source === 'resume')) return { published, ready: published };
    const version = versionOf(recordPath),
      record = readPriv(recordPath);
    const command = recordOf(record) && recordOf(record.nativeCommand) ? record.nativeCommand : null;
    const provenance =
      recordOf(record) && recordOf(record.nativeLaunchProvenance) ? record.nativeLaunchProvenance : null;
    if (
      !command ||
      !provenance ||
      provenance.state !== 'candidate' ||
      provenance.nativeStore !== command.nativeStore ||
      !recordOf(command.executable) ||
      typeof command.executable.file !== 'string' ||
      typeof command.executable.version !== 'string' ||
      !path.isAbsolute(command.executable.file) ||
      realpathSync(command.executable.file) !== command.executable.file ||
      !sameVersion(command.executable as { file: string; version: string }) ||
      !recordOf(record) ||
      !matchesClaudeStart(record, event.source, nativeId, event.transcript_path) ||
      typeof command.nativeStore !== 'string' ||
      !path.isAbsolute(command.nativeStore) ||
      realpathSync(command.nativeStore) !== command.nativeStore ||
      typeof event.transcript_path !== 'string' ||
      !path.isAbsolute(event.transcript_path) ||
      !contained(command.nativeStore, event.transcript_path) ||
      path.basename(event.transcript_path) !== `${nativeId}.jsonl`
    ) {
      throw new Error('Claude startup lacks its exact owned command and same-ID native transcript/store');
    }
    const nativeProcess = await hookParent();
    if (!nativeProcess || (await inspectExecutable(nativeProcess)) !== command.executable.file) {
      throw new Error('Claude startup has no exact owned native process/image generation');
    }
    const executable = { file: command.executable.file, version: command.executable.version };
    const evidence = {
      kind: 'native-session-start' as const,
      source: event.source as 'startup' | 'resume',
      ...(root ? { launchId, ref } : {}),
      nativeStore: command.nativeStore,
      nativeId,
      process: nativeProcess,
      transcript: event.transcript_path,
      executable,
    };
    const candidate = { ...evidence, launchId, ref };
    if (
      recordOf(record) &&
      record.nativeStartupCandidate !== undefined &&
      !isDeepStrictEqual(record.nativeStartupCandidate, candidate)
    ) {
      throw new Error('Claude startup candidate changed its exact launch, native process or store');
    }
    const staged = { ...(record as Record<string, unknown>), nativeStartupCandidate: candidate };
    const sameStagedCandidate = () => isDeepStrictEqual(readPriv(recordPath), staged);
    if (!sameVersion(version)) {
      if (sameStagedCandidate()) return { published: false, ready: false };
      throw new Error('Claude startup record changed during native observation');
    }
    let transcript = command.nativeStore;
    let missing = false;
    for (const part of path.relative(command.nativeStore, event.transcript_path).split(path.sep)) {
      transcript = path.join(transcript, part);
      let entry;
      try {
        entry = lstatSync(transcript);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        missing = true;
        break;
      }
      if (entry.isSymbolicLink() || (process.getuid && entry.uid !== process.getuid()) || (entry.mode & 0o022) !== 0)
        throw new Error('Claude native transcript path is not owned');
    }
    if (missing && root && event.source === 'resume') throw new GateError('Claude resume lost its transcript');
    if (missing && !root && !verifyClaudeRegistry) {
      const stage = () => {
        if (sameStagedCandidate()) return;
        if (!sameVersion(version)) throw new Error('Claude startup record changed before candidate publication');
        writeAtomic(recordPath, staged, { mode: 0o600 });
      };
      if (hasTask(home, task)) underTaskLock(home, task, stage);
      else stage();
      return { published: false, ready: false };
    }
    let registry;
    if (
      root &&
      recordOf(record) &&
      recordOf(record.nativeAdmissionEvidence) &&
      record.nativeAdmissionEvidence.registry
    ) {
      registry = record.nativeAdmissionEvidence.registry as { sessionId: string; name: string; cwd: string };
    } else if (missing) {
      const nativeCwd = realpathSync(cwd);
      registry = readClaudeStartupSession(
        { executable: command.executable.file, nativeStore: command.nativeStore },
        nativeId,
        ref,
        nativeCwd,
      );
      if (command.cwd !== nativeCwd || !registry)
        throw new Error('Claude startup has no exact owned native registry session');
    } else if (!lstatSync(transcript).isFile() || realpathSync(transcript) !== transcript) {
      throw new Error('Claude native transcript is not a regular file');
    }
    if (!sameVersion(version)) throw new Error('Claude startup record changed during native observation');
    ({ published } = bind({
      harness,
      home,
      task,
      address,
      ref,
      record: recordPath,
      launchId,
      nativeId,
      deferTaskBinding,
      transcript: event.transcript_path,
      nativeProof: {
        version,
        binding: { harness: CLAUDE, nativeStore: command.nativeStore, nativeId, process: nativeProcess },
        evidence: { ...evidence, ...(registry ? { registry } : {}) },
      },
    }));
    return { published, ready: published };
  },
  mcpDenyTools,
  spawn,
  saidLiftoff: sayLiftoff,
  inspect,
  inspectPreview: (ref: string) => inspect(ref, readBgSessions({ cachedOnly: true }).list),
  forgetSessions: resetBgSessionsCache,
  stop,
  stopBound(ref, selection) {
    if (selection.address === 'orchestrator' && !readTask(selection.home, selection.task).parent)
      return stopClaudeRoot(ref, selection);
    if (selection.inactive) return { ok: true, stopped: false, note: 'session is not live' };
    return stop(ref);
  },
  stopOrphanedSession: (
    sessionId: string,
    { cwd, env, tool }: { cwd: string; env: NodeJS.ProcessEnv; tool: { bin?: string | null } },
  ) => {
    const stopped = run(tool.bin!, ['stop', sessionId], { cwd, env, encoding: 'utf8' });
    if (stopped.error || stopped.status !== 0) {
      throw new GateError(
        `claude stop ${sessionId} failed: ${stopped.error?.message ?? stopped.stderr ?? stopped.status}`,
      );
    }
  },
  activate: (target: ActivationTarget, notification: Notification) =>
    knockSocket(target.endpoint, renderNotification(notification)),
  renderNotification,
  stallRoute,
  registerWake,
  bindHandshake,
  awaitsUser,
  sayForeignWrite,
  checkWake,
  sessionEnv,
  optionRefusal,
  shadowedUserServers,
} satisfies LibDriver;
