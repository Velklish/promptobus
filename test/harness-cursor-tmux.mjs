// The tmux stub runs once per command. Keep it independent of the agent and its driver imports.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/** Stand home in the environment: both stub binaries and the test read it. */
export const CURSOR_HOME_VAR = 'PROMPTOBUS_E2E_CURSOR';

/**
 * Enter-loss threshold. Live measurement: without a pause Enter is lost, with 0.3–0.4 s
 * it always goes through (REPORT §4.3). The stand takes the middle: a driver with its
 * own 400 ms pause passes, a driver without a pause does not, and two messages glued
 * into one show up in the transcript exactly as the spike saw them.
 */
const STUB_ENTER_MIN_MS = 250;

/** Version the stub tmux answers with: the one the whole spike protocol was taken from. */
export const TMUX_VERSION = 'tmux 3.6b';
export const LIST_FORMAT =
  '#{session_name}|#{session_attached}|#{session_created}|#{pane_pid}|#{@cursor_managed}|' +
  '#{@cursor_workspace_hash}|#{@cursor_chat_id}|#{@promptobus_task}|#{@promptobus_address}';

// --- stand layout ----------------------------------------------------------------

/**
 * Where the stand keeps the sessions of one tmux server. The name of the server is
 * only a key inside the stand home, and the home is a fresh `mkdtemp` per file — so
 * two runs on one machine asking the same `cursor-agent` server look at two different
 * directories, and neither can stop the other's session. That is the whole per-run
 * scoping of the tmux side, and it is why the production name stays `cursor-agent`:
 * the mechanism must keep sharing the server with a person's own persist sessions
 * (`CURSOR_TMUX_SERVER` in [cursor-persist.js](../lib/cursor-persist.js)), and only
 * the stand is allowed to know better.
 *
 * The one route out of this scoping is a suite process whose PATH lost the stand's
 * stub `tmux`: it would reach the machine's real binary and the real, shared
 * `cursor-agent` server. That route is closed by the sealed PATH (PB-2), and
 * [promptobus-cursor-wake.test.mjs](promptobus-cursor-wake.test.mjs) checks the seal
 * from the other end — that the `tmux` its run resolved is this stand's.
 */
export function serverDir(home, server) {
  return path.join(home, 'tmux', String(server).replace(/[^A-Za-z0-9._-]+/g, '-'));
}

function sessionPath(home, server, name) {
  return path.join(serverDir(home, server), 'sessions', `${String(name).replace(/[^A-Za-z0-9._-]+/g, '-')}.json`);
}

export function readSess(home, server, name) {
  try {
    return JSON.parse(readFileSync(sessionPath(home, server, name), 'utf8'));
  } catch {
    return null;
  }
}

export function writeSess(home, server, sess) {
  const file = sessionPath(home, server, sess.name);
  mkdirSync(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const json = JSON.stringify(sess);
    writeFileSync(pending, json + '\n');
    renameSync(pending, file);
    // The launcher only uses a row matching the complete published record and a live pane.
    const row = renderFormat(LIST_FORMAT, sess);
    if (Number.isInteger(sess.panePid) && sess.panePid > 0 && !/[\r\n\0]/.test(row)) {
      writeFileSync(pending, `${json}\n${sess.panePid}\n${row}\n`);
      renameSync(pending, file + '.list');
    }
  } finally {
    rmSync(pending, { force: true });
  }
  return sess;
}

/** Read-modify-write under a per-session lock. A stale whole-file write drops options. */
export function withSession(home, server, name, mutate) {
  const lock = `${sessionPath(home, server, name)}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let held = false;
  for (let i = 0; i < 50 && !held; i += 1) {
    try {
      mkdirSync(lock);
      held = true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      Atomics.wait(pause, 0, 0, 2);
    }
  }
  if (!held) return false;
  try {
    const sess = readSess(home, server, name);
    if (!sess) return null;
    mutate(sess);
    return writeSess(home, server, sess);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function listSess(home, server) {
  const dir = path.join(serverDir(home, server), 'sessions');
  let files = [];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function dropSess(home, server, name) {
  const file = sessionPath(home, server, name);
  rmSync(file, { force: true });
  rmSync(file + '.list', { force: true });
}

/** Session message queue: `send-keys Enter` writes it, the stub `agent` reads it. */
export function queueFile(home, name) {
  return path.join(home, 'queue', `${String(name).replace(/[^A-Za-z0-9._-]+/g, '-')}.jsonl`);
}

/** Whether the process is alive — the same sign the whole mechanism uses to judge liveness. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function killTree(pid) {
  if (!pidAlive(pid)) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // No group, or the process is already dead — both branches are legal.
    }
  }
}

// --- stub tmux ------------------------------------------------------------------

export function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/**
 * Stub `tmux`. Parses exactly the subcommands the mechanism uses to talk to a
 * persist session; everything else is a refusal with a non-zero code, because a silent
 * success on an unknown command would hide a divergence from the real binary.
 */
export async function tmuxMain(argv, env = process.env) {
  const home = env[CURSOR_HOME_VAR];
  if (!home) {
    process.stderr.write(`stub tmux: ${CURSOR_HOME_VAR} is unset — there is no stand home\n`);
    process.exitCode = 1;
    return;
  }
  // ONLY `-V` prints the version, and that is not a stand nit: live tmux on `--version`
  // answers with usage and code 1 (measurement 2026-09-03, 3.6b). If the mechanism asks
  // with the wrong flag — the version is «undefined», that is the `minVersion` gate never
  // fires; the stand must go red on that, not play along.
  if (argv[0] === '-V') {
    process.stdout.write(`${TMUX_VERSION}\n`);
    return;
  }
  // Global flags: we parse `-L <server>`, we swallow `-u` and `-f <file>` — they do not
  // affect stand behaviour, and they always sit in the mechanism argv.
  const rest = [];
  let server = 'default';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '-L') {
      server = argv[i + 1];
      i += 1;
      continue;
    }
    if (argv[i] === '-f') {
      i += 1;
      continue;
    }
    if (argv[i] === '-u') continue;
    rest.push(...argv.slice(i));
    break;
  }
  const cmd = rest[0];
  const args = rest.slice(1);
  if (cmd === 'new-session') return tmuxNewSession(home, server, args, env);
  if (cmd === 'list-sessions') return tmuxList(home, server, args);
  if (cmd === 'set-option') return tmuxSetOption(home, server, args);
  if (cmd === 'show-options') return tmuxShowOptions(home, server, args);
  if (cmd === 'kill-session') return tmuxKillSession(home, server, args);
  if (cmd === 'capture-pane') return tmuxCapture(home, server, args);
  if (cmd === 'load-buffer') return tmuxLoadBuffer(home, args);
  if (cmd === 'paste-buffer') return tmuxPasteBuffer(home, server, args);
  if (cmd === 'send-keys') return tmuxSendKeys(home, server, args);
  process.stderr.write(`stub tmux: subcommand «${cmd ?? ''}» is not supported\n`);
  process.exitCode = 1;
  return undefined;
}

function tmuxNewSession(home, server, args, env) {
  const name = argValue(args, '-s') ?? `unnamed-${process.pid}`;
  const cwd = argValue(args, '-c') ?? process.cwd();
  // The pane command is everything left after the flags: the mechanism calls `... -c <cwd> sh <script>`.
  const flags = new Set(['-s', '-c', '-x', '-y']);
  const command = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-d') continue;
    if (flags.has(args[i])) {
      i += 1;
      continue;
    }
    command.push(...args.slice(i));
    break;
  }
  if (!command.length) {
    process.stderr.write('stub tmux: new-session without a pane command\n');
    process.exitCode = 1;
    return;
  }
  // `TMUX` in the pane environment is exactly why the mechanism calls `env -u TMUX`: live
  // `persist` inside a foreign tmux session SILENTLY does not persist (REPORT §4.2). Drop
  // `-u TMUX` from the start script — and the session will not appear, as it did not
  // appear live.
  const child = spawn(command[0], command.slice(1), {
    cwd,
    detached: true,
    stdio: 'ignore',
    env: { ...env, TMUX: `${serverDir(home, server)}/socket,${process.pid},0`, TMUX_PANE: '%0' },
  });
  child.unref();
  writeSess(home, server, {
    name,
    server,
    created: Math.floor(Date.now() / 1000),
    attached: 0,
    panePid: child.pid ?? null,
    cwd,
    options: {},
    pending: '',
    pastedAt: 0,
    busy: false,
  });
}

// Expand a `#{...}` format: the same fields live tmux gives the mechanism.
function renderFormat(fmt, sess) {
  return String(fmt).replace(/#\{([^}]+)\}/g, (_, key) => {
    if (key.startsWith('@')) return String(sess.options?.[key] ?? '');
    if (key === 'session_name') return sess.name;
    if (key === 'session_attached') return String(sess.attached ?? 0);
    if (key === 'session_created') return String(sess.created ?? 0);
    if (key === 'pane_pid') return String(sess.panePid ?? '');
    if (key === 'session_path') return String(sess.cwd ?? '');
    return '';
  });
}

function tmuxList(home, server, args) {
  const sessions = listSess(home, server).filter((s) => pidAlive(s.panePid));
  if (!sessions.length) {
    process.stderr.write(`no server running on ${serverDir(home, server)}/socket\n`);
    process.exitCode = 1;
    return;
  }
  const fmt = argValue(args, '-F') ?? '#{session_name}';
  process.stdout.write(`${sessions.map((s) => renderFormat(fmt, s)).join('\n')}\n`);
}

function sessionMiss(name, updated) {
  if (updated === false) {
    process.stderr.write('stub tmux: session lock not taken\n');
    process.exitCode = 1;
    return true;
  }
  if (!updated) {
    process.stderr.write(`no such session: ${name}\n`);
    process.exitCode = 1;
    return true;
  }
  return false;
}

function tmuxSetOption(home, server, args) {
  const name = argValue(args, '-t');
  const tail = args.slice(args.indexOf('-t') + 2);
  const updated = withSession(home, server, name, (sess) => {
    sess.options = { ...sess.options, [tail[0]]: tail.slice(1).join(' ') };
  });
  sessionMiss(name, updated);
}

function tmuxShowOptions(home, server, args) {
  const name = argValue(args, '-t');
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-t') {
      i += 1;
      continue;
    }
    if (String(args[i]).startsWith('-')) continue;
    positional.push(args[i]);
  }
  const opt = positional[0];
  const updated = withSession(home, server, name, () => {});
  if (sessionMiss(name, updated)) return;
  if (!opt || !Object.prototype.hasOwnProperty.call(updated.options ?? {}, opt)) {
    process.stderr.write(`invalid option: ${opt}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${updated.options[opt]}\n`);
}

function tmuxKillSession(home, server, args) {
  const name = argValue(args, '-t');
  const sess = readSess(home, server, name);
  if (!sess) {
    process.stderr.write(`stub tmux: session ${name} does not exist\n`);
    process.exitCode = 1;
    return;
  }
  killTree(sess.panePid);
  dropSess(home, server, name);
}

/**
 * What is visible in the pane. Two lines, and both are labels the driver's input
 * protocol sits on: the input field (the prompt or the text in it) and the in-progress
 * turn marker.
 */
function tmuxCapture(home, server, args) {
  const name = argValue(args, '-t');
  const sess = readSess(home, server, name);
  if (!sess) {
    process.stderr.write(`stub tmux: session ${name} does not exist\n`);
    process.exitCode = 1;
    return;
  }
  // The in-progress turn marker sits on THE SAME line as the input field — that is how
  // the live TUI draws it (measurement 2026-09-03: `→ Add a follow-up …spaces… ctrl+c to
  // stop`). If the stand does not repeat this — a driver that reads the input field as
  // busy on every in-progress turn would pass the suite green: that is exactly how the
  // first live run under persist gave three delivery refusals out of three.
  const input = sess.pending ? sess.pending.split('\n')[0] : 'Add a follow-up';
  const lines = [
    '  Cursor Agent (stand)',
    `  → ${input}${sess.busy ? `${' '.repeat(20)}ctrl+c to stop` : ''}`,
    '  Cursor Model · 1.0%',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function bufferPath(home, name) {
  return path.join(home, 'tmux', 'buffers', String(name).replace(/[^A-Za-z0-9._-]+/g, '-'));
}

function tmuxLoadBuffer(home, args) {
  const buf = argValue(args, '-b') ?? 'default';
  const file = args[args.length - 1];
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    process.stderr.write(`stub tmux: buffer not read (${e.message})\n`);
    process.exitCode = 1;
    return;
  }
  mkdirSync(path.dirname(bufferPath(home, buf)), { recursive: true });
  writeFileSync(bufferPath(home, buf), text);
}

/**
 * Paste a buffer into the input field. `-p` (bracketed paste) puts multiline text as ONE
 * message — line-by-line input would send it as several; `-d` drops the buffer.
 */
function tmuxPasteBuffer(home, server, args) {
  const buf = argValue(args, '-b') ?? 'default';
  const name = argValue(args, '-t');
  let text = '';
  try {
    text = readFileSync(bufferPath(home, buf), 'utf8');
  } catch {
    process.stderr.write(`stub tmux: buffer ${buf} does not exist\n`);
    process.exitCode = 1;
    return;
  }
  const updated = withSession(home, server, name, (sess) => {
    sess.pending = `${sess.pending}${text}`;
    sess.pastedAt = Date.now();
  });
  if (updated === false) {
    process.stderr.write('stub tmux: session lock not taken\n');
    process.exitCode = 1;
    return;
  }
  if (!updated) {
    process.stderr.write(`stub tmux: session ${name} does not exist\n`);
    process.exitCode = 1;
    return;
  }
  if (args.includes('-d')) rmSync(bufferPath(home, buf), { force: true });
}

/**
 * Keys into the pane. Two forms, both live: `Enter` sends the input field, `C-u` clears
 * it.
 *
 * **Enter is lost if it arrives right after a paste** — that is the live miss the
 * driver's pause exists for (REPORT §4.3): the text stays in the field and rides out
 * with the next message as one glue.
 */
function tmuxSendKeys(home, server, args) {
  const name = argValue(args, '-t');
  const keys = args.slice(args.indexOf('-t') + 2);
  const updated = withSession(home, server, name, (sess) => {
    if (keys.includes('C-u')) {
      sess.pending = '';
      return;
    }
    if (!keys.includes('Enter')) {
      // The stand accepts `send-keys -l <text>`, but puts it into the input field as-is:
      // the driver does not use it, and a silent refusal would hide its appearance.
      const i = keys.indexOf('-l');
      if (i >= 0) {
        sess.pending = `${sess.pending}${keys.slice(i + 1).join(' ')}`;
        sess.pastedAt = Date.now();
      }
      return;
    }
    if (Date.now() - Number(sess.pastedAt || 0) < STUB_ENTER_MIN_MS) return;
    if (!sess.pending) return;
    const file = queueFile(home, sess.name);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ text: sess.pending, at: Date.now() })}\n`);
    sess.pending = '';
  });
  if (updated === false) {
    process.stderr.write('stub tmux: session lock not taken\n');
    process.exitCode = 1;
    return;
  }
  if (!updated) {
    process.stderr.write(`stub tmux: session ${name} does not exist\n`);
    process.exitCode = 1;
  }
}
