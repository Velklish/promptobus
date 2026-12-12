import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { GateError, type PromptobusHost } from '../../dist/index.js';
import { writeFileAtomic } from '../../dist/fs/atomic.js';
import { withDirLock } from '../../dist/fs/lock.js';

export const DAY = 86400000;
export const key = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const projectOf = (host: PromptobusHost) => key(host.workspaceRoot());
export type Outcome = 'first' | 'corrected' | 'rejected' | 'changes' | 'unknown';
export interface Attempt {
  at: number;
  source: string;
  harness: string;
  model: string | null;
  effort: string | null;
  project: string | null;
  account: string | null;
  role: string | null;
  catalogRole?: string;
  complexity: string | null;
  seconds: number | null;
  tokens: number | null;
  run: string | null;
  measuredSteps?: number;
  generationKey?: string;
  cumulativeSeconds?: number | null;
  cumulativeTokens?: number | null;
  thread?: string;
  providerTurn?: string;
  start?: number;
  task?: string;
  performer?: string;
  generation?: number;
  work?: string;
  revision?: string;
  outcome?: Outcome;
  previous?: string;
}
interface Turn {
  canonical?: string;
  start?: number;
  run?: string;
  model?: string | null;
  providerTurn?: string;
  tokens?: number | null;
  incomplete?: boolean;
}
export interface Cursor {
  stack?: number[];
  undated?: boolean;
  cumulative?: number;
  steps?: number;
  spent?: number;
  lastId?: number;
  turns?: Record<string, Turn>;
  offset: number;
  at: number;
  run?: string;
  project?: string;
  model?: string | null;
  effort?: string | null;
  turn?: string;
  missing?: boolean;
  skipping?: boolean;
}
export function emptyHistory() {
  return {
    attempts: {} as Record<string, Attempt>,
    sources: {} as Record<string, string>,
    cursors: {} as Record<string, Cursor>,
    seen: {} as Record<string, string[]>,
    declined: [] as string[],
    pending: [] as string[],
    initial: {} as Record<string, string>,
    since: 0,
  };
}
export type History = ReturnType<typeof emptyHistory>;
export function history<T>(host: PromptobusHost, now: number, write: boolean, action: (data: History) => T) {
  const file = path.join(path.dirname(host.routingPaths().cacheFile), 'outcomes.json');
  function update() {
    let data: History;
    try {
      data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : emptyHistory();
    } catch {
      throw new GateError('Cannot read local model evidence');
    }
    for (const group of [data.attempts, data.cursors])
      for (const [id, value] of Object.entries(group)) if (value.at < now - 90 * DAY) delete group[id];
    const result = action(data);
    if (write) writeFileAtomic(file, JSON.stringify(data), { mode: 0o600 });
    return result;
  }
  if (!write) return update();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const busy = () => new GateError('Local model evidence is busy, retry');
  return withDirLock(file + '.lock', update, { onMissing: busy, onBusy: busy });
}
export function observe(data: History, id: string, row: Attempt, now: number) {
  if (!Number.isFinite(row.at) || row.at < Math.max(now - 90 * DAY, data.since) || row.at > now) return;
  const prior = data.attempts[id];
  if (
    prior &&
    prior.source !== 'bb' &&
    (prior.model !== row.model || prior.effort !== row.effort || prior.harness !== row.harness)
  )
    return;
  data.attempts[id] = {
    ...prior,
    ...row,
    role: row.role ?? prior?.role ?? null,
    complexity: row.complexity ?? prior?.complexity ?? null,
  };
}
function contribution(a: Attempt) {
  const performer = a.performer ?? a.run ?? a.thread;
  if (!performer || !a.work || !a.revision || !a.role) return null;
  return key(a.project, a.task, performer, a.work, a.revision, a.role, a.catalogRole ?? a.role);
}
export function distinct(data: History) {
  const all = Object.entries(data.attempts);
  const native = all.filter(([, a]) => a.source === 'native');
  const matched = new Map<string, Attempt[]>();
  const hidden = new Set<string>();
  for (const [id, a] of all) {
    if (a.source === 'native' || (!a.thread && !a.run)) continue;
    const owners = native.filter(
      ([, n]) =>
        n.harness === a.harness &&
        n.model === a.model &&
        n.start !== undefined &&
        n.start <= a.at &&
        a.at <= n.at &&
        ((a.thread && n.thread === a.thread) || (a.run && n.run === a.run)),
    );
    if (owners.length !== 1) continue;
    const [owner, n] = owners[0];
    if (a.outcome && a.outcome !== 'unknown' && !n.outcome) {
      hidden.add(owner);
      continue;
    }
    hidden.add(id);
    const linked = matched.get(owner) ?? [];
    linked.push(a);
    matched.set(owner, linked);
  }
  for (const [id, n] of native) {
    const rows = matched.get(id);
    if (!rows) continue;
    if (n.thread) {
      const sum = (field: 'tokens' | 'seconds') =>
        rows.every((r) => r[field] !== null) ? rows.reduce((v, r) => v + r[field]!, 0) : null;
      n.tokens = sum('tokens');
      n.seconds = sum('seconds');
    }
  }
  const seen = new Set<string>();
  return all.filter(([id, a]) => {
    if (hidden.has(id)) return false;
    const identity = contribution(a);
    if (!identity) return true;
    if (seen.has(identity)) return !a.outcome || a.outcome === 'unknown';
    seen.add(identity);
    return true;
  });
}
export interface Feedback {
  attempt?: string;
  work?: string;
  revision?: string;
  outcome?: string;
  previous?: string;
  role?: string;
  complexity?: string;
}
export function feedback(data: History, f: Feedback, classifiedRole?: string) {
  const { attempt: id, work, revision, outcome, previous } = f;
  const a = distinct(data).find(([k]) => k === id)?.[1];
  if (
    !a ||
    !id ||
    !work ||
    !revision ||
    !a.model ||
    !(a.role || f.role) ||
    !outcome ||
    !['first', 'corrected', 'rejected', 'changes', 'unknown'].includes(outcome)
  )
    throw new GateError(
      'Use models feedback --attempt <id> --work <id> --revision <id> --outcome first|corrected|changes|rejected|unknown and --role for unclassified work',
    );
  if (f.complexity && !['low', 'medium', 'high'].includes(f.complexity))
    throw new GateError('Use --complexity low|medium|high');
  const linked = a.work && a.task && a.revision === key(revision) && a.task === key(work) ? a.work : key(work);
  const rev = key(revision);
  if ((a.work && a.work !== linked) || (a.revision && a.revision !== rev) || (f.role && a.role && a.role !== f.role))
    throw new GateError('Attempt already bound to another work, role or revision');
  const catalogRole = a.catalogRole ?? classifiedRole;
  const identity = contribution({ ...a, work: linked, revision: rev, role: a.role ?? f.role!, catalogRole });
  const original = identity && Object.entries(data.attempts).find(([, row]) => contribution(row) === identity);
  if (original && original[0] !== id)
    throw new GateError('This contribution already has a decision. Correct it using --attempt ' + original[0]);
  const prev = previous ? data.attempts[previous] : null;
  if (
    (outcome === 'corrected' && !previous) ||
    (previous &&
      (!prev ||
        prev.work !== linked ||
        prev.project !== a.project ||
        prev.task !== a.task ||
        prev.role !== (a.role ?? f.role) ||
        (prev.catalogRole ?? prev.role) !== (catalogRole ?? a.role ?? f.role) ||
        prev.revision === rev ||
        prev.at > a.at ||
        previous === id ||
        prev.outcome !== 'changes'))
  )
    throw new GateError('Link the earlier changes decision for this work with --previous <attempt>');
  if (outcome === 'unknown') {
    for (const child of Object.values(data.attempts))
      if (child.previous === id) {
        delete child.previous;
        if (child.outcome === 'corrected') child.outcome = 'unknown';
      }
  } else if (Object.values(data.attempts).some((r) => r.previous === id) && outcome !== 'changes')
    throw new GateError('Correct dependent decisions first');
  if (outcome === 'first' && previous) throw new GateError('A linked correction cannot be first-pass acceptance');
  if (Object.entries(data.attempts).some(([k, r]) => k !== id && r.previous === previous && previous))
    throw new GateError('Correction already linked');
  Object.assign(a, {
    work: linked,
    revision: rev,
    outcome,
    previous,
    role: a.role ?? f.role,
    catalogRole,
    complexity: f.complexity ?? a.complexity,
  });
}
export function totals(data: History, row: Attempt) {
  let seconds = row.seconds,
    tokens = row.tokens;
  const seen = new Set<string>();
  let current = row;
  while (current.previous) {
    const prev = data.attempts[current.previous];
    if (!prev || seen.has(current.previous) || prev.outcome !== 'changes') return { seconds: null, tokens: null };
    seen.add(current.previous);
    seconds = seconds === null || prev.seconds === null ? null : seconds + prev.seconds;
    tokens =
      !row.account || prev.account !== row.account || tokens === null || prev.tokens === null
        ? null
        : tokens + prev.tokens;
    current = prev;
  }
  return { seconds, tokens };
}

export interface ReviewedWork {
  task: string;
  producer: string;
  thread: string;
  base: string;
  review: string;
  start: number;
  revision: string;
  role: string;
  harness: string;
  model: string;
  effort: string | null;
  changes: boolean;
}
export function recordReviewedWork(host: PromptobusHost, input: ReviewedWork) {
  const now = Date.now();
  return history(host, now, true, (data) => {
    const project = projectOf(host);
    const task = key(input.task);
    const performer = key(input.producer);
    const work = key(project, task, input.review, input.base);
    const revision = key(input.revision);
    const id = key(work, revision);
    if (data.attempts[id]) return id;
    const previous = Object.entries(data.attempts)
      .filter(([, a]) => a.work === work && a.revision !== revision)
      .sort(([, a], [, b]) => b.at - a.at)[0];
    const prior = previous?.[1].outcome === 'changes' ? previous[0] : undefined;
    observe(
      data,
      id,
      {
        at: now,
        task,
        performer,
        work,
        revision,
        thread: key('bb-thread', input.thread),
        start: prior ? Math.max(input.start, data.attempts[prior].at + 1) : input.start,
        source: 'native',
        role: input.role,
        harness: input.harness,
        model: input.model,
        effort: input.effort,
        project,
        account: null,
        complexity: null,
        run: null,
        tokens: null,
        seconds: null,
        previous: prior,
        outcome: input.changes ? 'changes' : prior ? 'corrected' : 'first',
      },
      now,
    );
    return id;
  });
}

export function participantFeedback(data: History, generationKey: string, measurement: Attempt, f: Feedback) {
  const attempts = Object.entries(data.attempts).filter(([, a]) => a.generationKey === generationKey);
  const prior = attempts.find(([, a]) => a.revision === key(f.revision));
  if (prior) {
    feedback(data, { ...f, attempt: prior[0] });
    return;
  }
  const last = attempts.at(-1);
  const id = last?.[1].revision ? key(generationKey, f.revision) : generationKey;
  const earlier = last?.[1].revision ? last[1] : null;
  const delta = (current: number | null, before: number | null | undefined) =>
    !earlier ? current : current !== null && before != null && current >= before ? current - before : null;
  data.attempts[id] = {
    ...measurement,
    start: earlier ? earlier.at + 1 : measurement.start,
    generationKey,
    cumulativeSeconds: measurement.seconds,
    cumulativeTokens: measurement.tokens,
    seconds: delta(measurement.seconds, earlier?.cumulativeSeconds),
    tokens: delta(measurement.tokens, earlier?.cumulativeTokens),
  };
  feedback(data, { ...f, attempt: id });
}
