import { checkPreviewGit, previewGitArgs, previewGitEnv } from '../dist/git-preview.js';
// Stateless bus helpers. Workspace paths are not here — the host owns those.

import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { PROC_MAX_OUTPUT, PROC_TIMEOUT_MS, run } from './exec.js';

// Keep the established legacy import surface for callers that take process ceilings
// from util.js; the definition lives at the launch boundary in exec.js.
export { PROC_MAX_OUTPUT, PROC_MAX_OUTPUT as GIT_MAX_OUTPUT, PROC_TIMEOUT_MS };

export interface ProcessResult {
  status?: number | null;
  signal?: string | null;
  error?: NodeJS.ErrnoException | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
}
interface LoggedRunOptions {
  cwd?: string;
  timeout?: number;
  logPath?: string;
  env?: NodeJS.ProcessEnv;
  exec?: (cmd: string, args: readonly string[], options: SpawnSyncOptions) => ProcessResult;
  summarize?: (output: string) => string | undefined;
}

const paintOn = (stream: { isTTY?: boolean }, code: number, s: string) =>
  stream.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s;
const out = (code: number, s: string) => paintOn(process.stdout, code, s);
const err = (code: number, s: string) => paintOn(process.stderr, code, s);

export function ok(msg: unknown) {
  console.log(`${out(32, '✔')} ${msg}`);
}
export function info(msg: unknown) {
  console.log(`  ${msg}`);
}
export function warn(msg: unknown) {
  console.warn(`${err(33, '⚠')} ${msg}`);
}
export function fail(msg: unknown): never {
  console.error(`${err(31, '✖')} ${msg}`);
  process.exit(1);
}
// Same level as fail, but without exit: diagnostics list EVERYTHING found.
export function bad(msg: unknown) {
  console.error(`${err(31, '✖')} ${msg}`);
}

// Network wait ceiling for git, shared by every caller: drifting would mean two different
// waits on one dropped VPN (in worktree.js the calls are local — a stuck index.lock).
export const GIT_NET_TIMEOUT_MS = 30_000;

const AMBIENT_GIT_ENV = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'] as const;

function cleanGitEnv(base: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  const source = base ?? process.env;
  if (!base && !AMBIENT_GIT_ENV.some((key) => source[key] !== undefined)) return undefined;
  const env = { ...source };
  for (const key of AMBIENT_GIT_ENV) delete env[key];
  return env;
}

// Git is deliberately direct rather than routed through `run`: Windows needs the native
// executable, not a possible `.cmd` wrapper. Output, wait and path contract are the same.
export const gitIn = (dir: string, args: readonly string[], input?: string | Buffer) => {
  const r = spawnSync('git', previewGitArgs(['-c', 'core.quotePath=false', '-C', dir, ...args]), {
    encoding: 'utf8',
    env: cleanGitEnv(previewGitEnv()),
    maxBuffer: PROC_MAX_OUTPUT,
    timeout: GIT_NET_TIMEOUT_MS,
    ...(input === undefined ? {} : { input }),
  });
  checkPreviewGit(r.status, r.stderr);
  return r;
};

// Package install gets its own timeout, ten times larger than the shared process
// ceiling.
export const PROC_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// Child-process convenience over `run`'s shared ceilings: verbose npm hit the default
// megabyte `maxBuffer` and killed hook install with an opaque refusal.
export function runProc(cmd: string, args: readonly string[] = [], options: SpawnSyncOptions = {}) {
  return run(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: PROC_TIMEOUT_MS,
    maxBuffer: PROC_MAX_OUTPUT,
    ...options,
  });
}

// A process killed by timeout leaves neither stderr nor a status — `spawnSync` puts
// ETIMEDOUT in `error`, the signal in `signal`. Without this fork a person gets "exited null".
export function procTimedOut(r: ProcessResult | null | undefined) {
  return r?.error?.code === 'ETIMEDOUT' || (!!r?.signal && r?.status === null);
}

// Output tail as the last `n` lines: npm and claude put the diagnosis second-to-last and
// advice last. The separator includes `\r\n`, or a Windows tail glues `\r` into a line.
export function lastLines(text: unknown, n = 2) {
  return String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .slice(-n)
    .join(' ');
}

export function runLogged(
  argv: readonly string[],
  { cwd, timeout = PROC_TIMEOUT_MS, logPath, exec = runProc, env, summarize }: LoggedRunOptions = {},
) {
  const started = Date.now();
  const r = exec(argv[0], argv.slice(1), { cwd, timeout, ...(env ? { env } : {}) });
  const ms = Date.now() - started;
  try {
    writeFileSync(logPath!, `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`);
  } catch {
    /* the log is convenience; a write refusal does not roll back the run */
  }
  if (r.status === 0) return { status: r.status, ms, logPath, why: null };
  let why;
  if (r.error?.code === 'ENOENT') why = `was not found in PATH (${argv[0]})`;
  else if (procTimedOut(r)) why = `did not respond in ${timeout / 1000} s`;
  else {
    const output = String(r.stderr || r.stdout || r.error?.message || '');
    const tail = summarize?.(output) ?? lastLines(output);
    const code = r.status ?? r.error?.code ?? '?';
    why = tail ? `exited with code ${code}: ${tail}` : `exited with code ${code}`;
  }
  return { status: r.status ?? null, ms, logPath, why };
}

// Kept as a compatibility export for existing adapter callers; the implementation
// belongs to the package source.
export { shellQuote } from '../dist/fs/shell.js';

export function toPosix(p: string) {
  return p.split(path.sep).join('/');
}
