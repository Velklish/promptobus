import type { PromptobusHost } from '../../dist/index.js';
import { GateError } from '../../dist/index.js';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { DAY, history, key, observe, type Attempt, type History } from './history.js';

export const SOURCES = ['codex', 'bb', 'cursor', 'opencode', 'claude'];
type Row = Record<string, unknown>;
const obj = (x: unknown): Row => (x && typeof x === 'object' ? (x as Row) : {});
const name = (x: unknown) =>
  typeof x === 'string' && /^[\w.:-]+(?:\/[\w.:-]+)?$/.test(x) && x.length < 180 ? x : null;
const time = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' ? Date.parse(x) : NaN);
const amount = (x: unknown) => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null);
function sum(...values: unknown[]) {
  return values.every((x) => amount(x) !== null) ? (values as number[]).reduce((a, b) => a + b, 0) : null;
}
function base(source: string, run: string | null, at: number): Attempt {
  return {
    source,
    run,
    at,
    model: null,
    harness: source,
    effort: null,
    account: null,
    project: null,
    role: null,
    complexity: null,
    seconds: null,
    tokens: null,
  };
}

interface Counter {
  cumulative?: number;
}
function usageDelta(c: Counter, last: unknown, total: unknown) {
  const n = amount(total),
    value = amount(last);
  const previous = c.cumulative;
  c.cumulative = n ?? undefined;
  if (n === null || value === null || value > n) return null;
  if (previous === n) return undefined;
  if (previous !== undefined && n - previous !== value) return null;
  return value;
}
const MAX_BYTES = 16 * 1024 * 1024;
function jsonLines(
  data: History,
  source: string,
  file: string,
  now: number,
  budget: { bytes: number; pending: boolean },
) {
  const stat = statSync(file);
  if (stat.mtimeMs < Math.max(now - 90 * DAY, data.since)) return;
  const id = key(source, file, stat.ino);
  const cursor = (data.cursors[id] ??= { offset: 0, at: now });
  if (cursor.offset > stat.size) data.cursors[id] = { offset: 0, at: now };
  const c = data.cursors[id];
  if (c.offset === stat.size) return;
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(stat.size - c.offset, budget.bytes));
    const read = readSync(fd, bytes, 0, bytes.length, c.offset);
    budget.bytes -= read;
    let start = 0;
    while (start < read) {
      const end = bytes.indexOf(10, start);
      if (end < 0) {
        if (read >= MAX_BYTES && start === 0) {
          c.offset += read;
          c.skipping = true;
        }
        if (start === 0 && c.offset + read < stat.size) budget.bytes = 0;
        budget.pending = true;
        break;
      }
      const position = c.offset;
      c.offset += end - start + 1;
      const line = bytes.toString('utf8', start, end);
      start = end + 1;
      if (c.skipping) {
        c.skipping = false;
        continue;
      }
      let r: Row;
      try {
        r = obj(JSON.parse(line));
      } catch {
        continue;
      }
      const p = obj(r.payload);
      const at = time(r.timestamp);
      c.at = now;
      if (source === 'codex') {
        if (r.type === 'session_meta' && name(p.id)) {
          if (c.run !== key(source, p.id)) {
            delete c.cumulative;
            delete c.turn;
          }
          c.run = key(source, p.id);
          c.project = typeof p.cwd === 'string' ? key(p.cwd) : undefined;
        }
        if (!c.run) continue;
        if (r.type === 'turn_context') {
          const next = key(key(c.run, p.turn_id ?? position), p.model);
          if (next !== c.turn) {
            c.missing = false;
            c.steps = 0;
            c.spent = 0;
          }
          c.turn = next;
          c.model = name(p.model);
          c.effort = name(p.effort);
          if (c.model && (!data.attempts[c.turn] || data.attempts[c.turn].source === 'bb'))
            observe(
              data,
              c.turn,
              {
                ...base(source, c.run, at),
                providerTurn: p.turn_id ? key(c.run, p.turn_id) : undefined,
                project: c.project ?? null,
                model: c.model,
                effort: c.effort,
                seconds: data.attempts[c.turn]?.seconds ?? null,
                tokens: data.attempts[c.turn]?.tokens ?? null,
              },
              now,
            );
        }
        if (r.type === 'event_msg' && p.type === 'token_count' && c.turn && data.attempts[c.turn]) {
          const info = obj(p.info);
          const tokens = usageDelta(
            c,
            obj(info.last_token_usage).total_tokens,
            obj(info.total_token_usage).total_tokens,
          );
          if (tokens === undefined) continue;
          if (tokens === null) c.missing = true;
          const a = data.attempts[c.turn];
          c.steps = (c.steps ?? 0) + 1;
          c.spent = (c.spent ?? 0) + (tokens ?? 0);
          if (c.steps >= (a.measuredSteps ?? 0)) {
            a.measuredSteps = c.steps;
            a.tokens = c.missing ? null : c.spent;
          }
        }
      } else if (source === 'claude' && r.type === 'assistant' && name(r.sessionId)) {
        const message = obj(r.message),
          usage = obj(message.usage);
        const run = key(source, r.sessionId);
        if (!name(message.id) || !name(message.model)) continue;
        observe(
          data,
          key(run, message.id),
          {
            ...base(source, run, at),
            model: name(message.model),
            project: typeof r.cwd === 'string' ? key(r.cwd) : null,
            tokens: sum(
              usage.input_tokens,
              usage.output_tokens,
              usage.cache_creation_input_tokens,
              usage.cache_read_input_tokens,
            ),
          },
          now,
        );
      } else if (source === 'cursor' && r.role === 'assistant') {
        const run = key(source, path.basename(file, '.jsonl'));
        const message = obj(r.message);
        if (!Number.isFinite(at)) {
          c.undated = true;
          continue;
        }
        observe(
          data,
          key(run, r.uuid ?? position),
          {
            ...base(source, run, at),
            model: name(message.model ?? r.model),
            effort: name(r.effort),
            tokens: amount(obj(message.usage).total_tokens),
          },
          now,
        );
      }
    }
    if (c.offset < stat.size) budget.pending = true;
  } finally {
    closeSync(fd);
  }
}
function openCode(data: History, now: number, issues: string[]) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (
      file: string,
      opts: { readOnly: boolean },
    ) => { prepare(q: string): { all(...args: (number | string)[]): Row[] }; close(): void };
  };
  const db = new DatabaseSync(
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'opencode/opencode.db'),
    { readOnly: true },
  );
  const id = key('opencode');
  const c = (data.cursors[id] ??= { offset: Math.max(now - 90 * DAY, data.since), at: now });
  c.at = now;
  try {
    const rows = db
      .prepare(`SELECT rowid AS position,id,session_id,time_created,time_updated,json_extract(data,'$.modelID') model,
 json_extract(data,'$.providerID') provider,json_extract(data,'$.variant') variant,json_extract(data,'$.tokens.total') tokens,
 json_extract(data,'$.time.completed') completed FROM message WHERE (time_updated>? OR (time_updated=? AND rowid>?)) AND time_updated<=? AND json_valid(data) AND json_extract(data,'$.role')='assistant' ORDER BY time_updated,rowid LIMIT 128`)
      .all(c.offset, c.offset, c.lastId ?? 0, now);
    if (rows.length === 128) issues.push('opencode: import pending');
    for (const r of rows) {
      c.offset = time(r.time_updated);
      c.lastId = Number(r.position);
      const run = key('opencode', r.session_id);
      const at = time(r.time_created);
      const elapsed = time(r.completed) - at;
      if (!name(r.provider) || !name(r.model) || !r.id || !r.session_id) continue;
      observe(
        data,
        key(run, r.id),
        {
          ...base('opencode', run, at),
          model: r.provider + '/' + r.model,
          effort: name(r.variant),
          tokens: amount(r.tokens),
          seconds: elapsed >= 0 ? elapsed / 1000 : null,
        },
        now,
      );
    }
  } finally {
    db.close();
  }
}
function bbRows(...args: string[]) {
  return JSON.parse(
    execFileSync('bb', [...args, '--json'], {
      encoding: 'utf8',
      timeout: 1200,
      maxBuffer: 8388608,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  ) as Row[];
}
export function localMachine() {
  try {
    const machines = bbRows('machine', 'list').filter((row) => row.machineProviderId === null && name(row.id));
    if (machines.length === 1) return String(machines[0].id);
  } catch {
    /* Report no CLI output or machine names. */
  }
  throw new GateError('Cannot identify the local BB machine. Check bb machine list --json before connecting.');
}
function bb(data: History, now: number, issues: string[]) {
  const machine = localMachine();
  if (data.sources.bb !== key(machine)) throw new GateError('Reconnect BB on this machine');
  const read = (...args: string[]) => bbRows('thread', ...args);
  const page = (data.cursors[key('bb-page')] ??= { offset: 0, at: now });
  const threads = read(
    'list',
    '--machine',
    machine,
    '--include-archived',
    '--limit',
    '50',
    '--offset',
    String(page.offset),
  );
  let calls = 0;
  page.at = now;
  for (const t of threads) {
    if (calls === 2) {
      issues.push('bb: import pending');
      return;
    }
    page.offset++;
    const updated = time(t.updatedAt);
    if (
      t.environmentHostId !== machine ||
      !name(t.id) ||
      !Number.isFinite(updated) ||
      updated < Math.max(data.since, now - 90 * DAY)
    )
      continue;
    const harness =
      t.providerId === 'codex' || t.providerId === 'promptobus-codex-reviewer'
        ? 'codex'
        : t.providerId === 'acp-opencode'
          ? 'opencode'
          : t.providerId === 'acp-cursor'
            ? 'cursor'
            : null;
    if (!harness) {
      issues.push('bb: unmapped provider');
      continue;
    }
    const id = key('bb', machine, t.id);
    const c = (data.cursors[id] ??= { offset: 0, at: now });
    if (!c.missing && c.at === updated && c.offset) continue;
    calls++;
    try {
      const events = read('log', String(t.id), '--after-seq', String(c.offset), '--limit', '100');
      for (const event of events) {
        const seq = amount(event.seq);
        if (!seq || seq <= c.offset) continue;
        c.offset = seq;
        const turnId = name(obj(event.scope).turnId);
        if (event.threadId !== t.id || obj(event.scope).kind !== 'turn' || !turnId) continue;
        const d = obj(event.data);
        const k = key(t.id, turnId);
        const turns = (c.turns ??= {});
        if (event.type === 'turn/started' && !d.parentToolCallId && name(d.providerThreadId)) {
          turns[k] ??= { start: time(event.createdAt), run: key(harness, d.providerThreadId) };
        }
        const turn = turns[k];
        if (!turn || !name(t.providerId)) continue;
        if (d.providerThreadId && turn.run !== key(harness, d.providerThreadId)) continue;
        if (event.type === 'thread/tokenUsage/updated') {
          const usage = obj(d.tokenUsage);
          const last = usageDelta(c, obj(usage.last).totalTokens, obj(usage.total).totalTokens);
          if (last === undefined) continue;
          turn.tokens = last === null || turn.tokens === null ? null : (turn.tokens ?? 0) + last;
        }
        if (event.type === 'provider/modelFallback') {
          turn.model = name(d.fallbackModel);
          turn.canonical = turn.providerTurn ? key(turn.providerTurn, turn.model) : undefined;
        }
        if (event.type === 'thread/contextWindowUsage/updated') {
          const snap = obj(obj(d.contextWindowUsage).snapshot);
          if (name(d.providerThreadId) && snap.providerSessionId === d.providerThreadId && name(snap.providerTurnId)) {
            turn.providerTurn = key(turn.run, snap.providerTurnId);
            turn.canonical = key(turn.providerTurn, name(snap.model));
            turn.model = name(snap.model);
          }
        }
        if (event.type === 'turn/completed') {
          const end = time(event.createdAt);
          const duration = end - (turn.start ?? NaN);
          const identity = d.status === 'completed' && turn.canonical ? turn.canonical : k;
          if (!data.attempts[identity] || data.attempts[identity].source === 'bb')
            observe(
              data,
              identity,
              {
                ...base('bb', turn.run ?? null, end),
                thread: key('bb-thread', t.id),
                providerTurn: turn.providerTurn,
                harness,
                model: d.status === 'completed' ? (turn.model ?? null) : null,
                seconds: duration >= 0 ? duration / 1000 : null,
                tokens: turn.tokens ?? null,
              },
              now,
            );
          const eventAttempt = data.attempts[identity];
          if (eventAttempt) {
            eventAttempt.thread = key('bb-thread', t.id);
            if (!eventAttempt.measuredSteps) eventAttempt.tokens ??= turn.tokens ?? null;
            if (duration >= 0) eventAttempt.seconds = duration / 1000;
          }
          delete turns[k];
        }
      }
      c.missing = events.length === 100;
      if (c.missing) issues.push('bb: log pending');
      c.at = updated;
    } catch {
      issues.push('bb: thread unavailable');
    }
  }
  if (threads.length < 50) page.offset = 0;
  else issues.push('bb: import pending');
}
function collect(data: History, now: number) {
  const issues: string[] = [];
  for (const source of Object.keys(data.sources)) {
    if (!SOURCES.includes(source)) continue;
    try {
      if (source === 'opencode') openCode(data, now, issues);
      else if (source === 'bb') bb(data, now, issues);
      else {
        const root =
          source === 'codex'
            ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
            : path.join(
                source === 'cursor'
                  ? process.env.CURSOR_CONFIG_DIR || path.join(os.homedir(), '.cursor')
                  : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
                'projects',
              );
        const page = (data.cursors[key(source, 'page')] ??= { offset: 0, at: now });
        page.at = now;
        const stack = (page.stack ??= [0]);
        const budget = { bytes: MAX_BYTES, pending: false };
        let visited = 0;
        function scan(dir: string, depth: number): boolean {
          const files = readdirSync(dir, { withFileTypes: true });
          while (stack[depth] < files.length) {
            if (visited++ >= 128 || budget.bytes <= 0) return false;
            const f = files[stack[depth]];
            const file = path.join(dir, f.name);
            try {
              if (
                f.isDirectory() &&
                depth < 3 &&
                !(source === 'cursor' && depth === 1 && f.name !== 'agent-transcripts') &&
                !(source === 'claude' && depth > 0) &&
                !(
                  source === 'codex' &&
                  depth === 2 &&
                  Date.parse(path.relative(root, file).split(path.sep).join('-')) < now - 91 * DAY
                )
              ) {
                stack[depth + 1] ??= 0;
                if (!scan(file, depth + 1)) return false;
                stack.length = depth + 1;
              } else if (f.isFile() && f.name.endsWith('.jsonl') && (source !== 'cursor' || depth === 3))
                jsonLines(data, source, file, now, budget);
            } catch {
              issues.push(source + ': entry unavailable');
              stack.length = depth + 1;
            }
            stack[depth]++;
          }
          return true;
        }
        if (scan(root, 0)) page.stack = [0];
        else budget.pending = true;
        if (budget.pending) issues.push(source + ': import pending');
        if (source === 'cursor' && Object.values(data.cursors).some((c) => c.undated))
          issues.push('cursor: undated rows omitted');
      }
    } catch {
      issues.push(source + ' unavailable or incomplete');
    }
  }
  return issues;
}

export function refreshSources(host: PromptobusHost, now: number) {
  const data = history(host, now, false, (x) => x);
  if (!Object.keys(data.sources).length) return [];
  const stamp = key(data.cursors, data.sources, data.since);
  const issues = collect(data, now);
  return history(host, now, true, (current) => {
    if (stamp !== key(current.cursors, current.sources, current.since))
      return ['Concurrent import, retry on next command'];
    current.cursors = data.cursors;
    for (const [id, a] of Object.entries(data.attempts)) {
      if (a.source === 'native') continue;
      const { work, revision, previous, outcome, role, catalogRole, complexity } = current.attempts[id] ?? {};
      current.attempts[id] = {
        ...a,
        work,
        revision,
        previous,
        outcome,
        role: role ?? null,
        catalogRole,
        complexity: complexity ?? null,
      };
    }
    return issues;
  });
}
