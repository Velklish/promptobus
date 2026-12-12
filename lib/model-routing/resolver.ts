import { OPENCODE_DENIED_SUFFIXES } from './adapter-opencode.js';
import { driverByHarness, REGISTRY } from '../drivers.js';
import { GateError } from '../../dist/index.js';
import {
  type SnapshotDocument,
  type SnapshotEntry as Entry,
  type AvailabilityWindow,
  OFF_ALLOWANCE_FLAG,
} from './cache.js';
import type { Policy } from './catalog.js';
import { DAY, key, distinct, totals, type History, type Attempt } from './history.js';

function windowBinds(window: AvailabilityWindow, model: string | undefined, entry: Entry) {
  const scope = window.scope ?? null;
  if (scope === null) return true;
  if (entry.poolWindowsUnbound === true && (scope.pool === 'auto' || scope.pool === 'api')) return false;
  if (scope.pool === 'auto') return autoModelsOf(entry)?.includes(model as string) ?? false;
  if (scope.pool === 'api') {
    const autoModels = autoModelsOf(entry);
    return autoModels ? !autoModels.includes(model as string) : false;
  }
  return scope.model === model || (Array.isArray(scope.models) && scope.models.includes(model as string));
}

function autoModelsOf(entry: Entry | null | undefined) {
  if (Array.isArray(entry?.autoPoolModels) && entry.autoPoolModels.length) return entry.autoPoolModels;
  return (entry?.windows ?? []).find((w) => w.scope?.pool === 'auto')?.scope!.models ?? null;
}

/** The windows that apply to one tuple: the account-wide ones plus the scope covering it.
 * Exported because a lift records the same set, and two definitions would measure two things. */
export function applicableWindows(entry: Entry, model: string | undefined) {
  return (Array.isArray(entry.windows) ? entry.windows : []).filter((w) => windowBinds(w, model, entry));
}

export function poolOf(entry: Entry | null | undefined, model: string | undefined, harness: string) {
  if (harness !== 'cursor') return null;
  const autoModels = autoModelsOf(entry);
  if (!autoModels) return null;
  return autoModels.includes(model as string) ? 'auto' : 'api';
}
export interface Request {
  role: string;
  step: string;
  policy: Policy;
  snapshot: SnapshotDocument;
  data: History;
  project: string;
  now: number;
  harness?: string | null;
  model?: string | null;
  effort?: string | null;
  allowPayg?: boolean;
  bound?: boolean;
  prefer?: string;
  complexity?: string;
  liveParticipants?: { harness: string }[];
}
function median(values: (number | null)[]) {
  if (!values.length || values.includes(null)) return null;
  const sorted = (values as number[]).sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}
function evidence(rows: Attempt[], q: Request, account: string | null) {
  const local = rows.filter((a) => a.project === q.project);
  const selected = local.length >= 5 ? local : rows;
  let weight = 0,
    accepted = 0,
    first = 0;
  const completed = [];
  for (const a of selected) {
    const w = 2 ** ((a.at - q.now) / (30 * DAY));
    weight += w;
    if (a.outcome === 'first') first += w;
    if (a.outcome === 'first' || a.outcome === 'corrected') {
      accepted += w;
      const total = totals(q.data, a);
      completed.push({ ...total, tokens: account && account === a.account ? total.tokens : null });
    }
  }
  return {
    confirmed: selected.length,
    scope: selected === local ? 'project' : 'user',
    first: selected.filter((a) => a.outcome === 'first').length,
    corrected: selected.filter((a) => a.outcome === 'corrected').length,
    changes: selected.filter((a) => a.outcome === 'changes').length,
    rejected: selected.filter((a) => a.outcome === 'rejected').length,
    seconds: median(completed.map((a) => a.seconds)),
    tokens: median(completed.map((a) => a.tokens)),
    reliability: weight ? (accepted + first + 2) / (2 * weight + 4) : null,
  };
}
function variant(harness: string, id: string) {
  const suffix = id.endsWith('-fast') ? '-fast' : '';
  const raw = id.slice(0, id.length - suffix.length);
  const level =
    harness === 'cursor'
      ? [...driverByHarness('cursor').options.effortLevels]
          .sort((a, b) => b.length - a.length)
          .find((e) => raw.endsWith('-' + e) && raw.length > e.length + 1)
      : undefined;
  return { base: level ? raw.slice(0, -level.length - 1) + suffix : id, level, suffix };
}
export function discoveryKey(harness: string, model: string) {
  return key(harness, variant(harness, model).base);
}
export function inventory(data: History, snapshot: SnapshotDocument) {
  for (const [h, e] of Object.entries(snapshot.harnesses)) {
    if (!e.models?.length || e.inventorySource !== 'probe' || !['available', 'unknown'].includes(e.state)) continue;
    const models = [...new Set(e.models.filter((m) => !m.hidden).map((m) => variant(h, m.model).base))];
    if (!models.length) continue;
    const seen = data.seen[h];
    if (seen) for (const m of models) if (!seen.includes(m)) data.pending.push(key(h, m));
    data.seen[h] = [...new Set([...(seen ?? []), ...models])];
  }
}
export function resolve(q: Request) {
  const { snapshot, policy, role, step, data, now } = q;
  const prefer = q.prefer ?? 'auto';
  if (!['auto', 'reliability', 'speed', 'economy'].includes(prefer))
    throw new GateError('Use --prefer reliability|speed|economy');
  if (q.complexity && !['low', 'medium', 'high'].includes(q.complexity))
    throw new GateError('Use --complexity low|medium|high');
  const rows = distinct(data)
    .map(([, a]) => a)
    .filter(
      (a) =>
        a.role === step &&
        (['teamlead', 'orchestrator', 'reporter'].includes(step) || (a.catalogRole ?? a.role) === role) &&
        a.at <= now &&
        a.at >= now - 90 * DAY &&
        (!q.complexity || q.complexity === a.complexity) &&
        a.outcome &&
        a.outcome !== 'unknown',
    );
  const warnings: { code: string; message: string }[] = [];
  const candidates = [];
  const initialKey = key(q.project, step);
  for (const [harness, e] of Object.entries(snapshot.harnesses)) {
    const account = policy.account[harness];
    const subscription = account?.subscription ? key(harness, account.subscription) : null;
    if (!e.models?.length) warnings.push({ code: 'missing-inventory', message: harness + ': inventory unavailable' });
    for (const m of e.models ?? []) {
      const { base, level, suffix } = variant(harness, m.model);
      const split = !suffix && level && q.effort === level && (!q.model || q.model === base);
      const model = split ? base : m.model;
      const aliases = REGISTRY.drivers[harness]?.options.modelAliases ?? {};
      const names = [
        ...new Set([
          base,
          m.model,
          ...Object.entries(aliases).flatMap(([alias, ids]) =>
            alias === m.model || ids.includes(m.model) ? [alias, ...ids] : [],
          ),
        ]),
      ];
      const siblings = (e.models ?? []).filter((row) => names.includes(row.model));
      const flags = siblings.flatMap((row) => row.flags ?? []);
      const pool = poolOf(e, m.model, harness);
      const windows = (harness === 'cursor' ? [m.model] : names)
        .flatMap((id) => applicableWindows(e, id))
        .filter((w) => !(Date.parse(w.resetAt ?? '') <= now));
      const measured = windows.filter((w) => w.usedPercent != null).sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
      const used = measured?.usedPercent ?? null;
      const reset = measured?.resetAt ? Date.parse(measured.resetAt) : null;
      const pace =
        used !== null && reset && reset > now && measured.lengthSec
          ? ((account?.capacity?.[measured.kind] ?? 1) * (100 - used)) / ((reset - now) / DAY)
          : null;
      const covered =
        (account?.covered === true ||
          (Array.isArray(account?.covered) &&
            names.some((id) => Array.isArray(account.covered) && account.covered.includes(id)))) &&
        !flags.includes(OFF_ALLOWANCE_FLAG);
      const efforts =
        m.efforts ??
        (harness === 'opencode' || harness === 'claude'
          ? driverByHarness(harness).options.effortLevels.filter((effort) =>
              q.model
                ? q.model === m.model && q.effort === effort
                : data.initial[initialKey] === JSON.stringify([harness, m.model, effort]),
            )
          : []);
      const offered = level
        ? [split ? level : null]
        : efforts.length
          ? m.defaultEffort
            ? efforts
            : [null, ...efforts]
          : [null];
      for (const effort of offered) {
        const effective = level ?? effort;
        const tupleId = JSON.stringify([harness, base, effective]);
        const spellings = level
          ? [tupleId, JSON.stringify([harness, m.model, null])]
          : names.map((id) => JSON.stringify([harness, id, effort]));
        const fields = {
          harnesses: [harness],
          models: names,
          efforts: effective ? [effective] : [],
          tuples: spellings,
          flags,
          pools: pool ? [harness + ':' + pool] : [],
        };
        const denied = policy.rules.find(
          (rule) =>
            (!rule.role || [role, step].includes(rule.role)) &&
            Object.entries(rule.selectors).some(([k, v]) => {
              const names = fields[k as keyof typeof fields];
              const match = names.some((n) => v.includes(n));
              return rule.kind === 'allow'
                ? !match
                : match || (k === 'pools' && harness === 'cursor' && !pool && v.length > 0);
            }),
        );
        const excluded =
          flags.includes(OFF_ALLOWANCE_FLAG) ||
          (harness === 'opencode' && OPENCODE_DENIED_SUFFIXES.some((s) => model.endsWith(s))) ||
          account?.denySuffixes?.some((s) => model.endsWith(s))
            ? 'off-allowance'
            : siblings.some((row) => row.hidden)
              ? 'hidden'
              : (q.harness && q.harness !== harness) ||
                  (q.model && q.model !== model) ||
                  ((q.effort || q.bound) && (q.effort ?? null) !== effort)
                ? 'constraint-mismatch'
                : denied
                  ? 'policy ' + denied.layer
                  : !covered && !q.allowPayg && !policy.payg
                    ? 'billing unconfirmed'
                    : e.state !== 'available' && !(e.state === 'unknown' && e.reason === 'quota_unknown')
                      ? 'harness-' + e.state
                      : e.spendControlReached || (used !== null && used >= policy.nearLimit.excludeAtUsedPercent)
                        ? 'account limit'
                        : (q.liveParticipants ?? []).filter((p) => p.harness === harness).length >= policy.caps[harness]
                          ? 'caps.liveParticipants.' +
                            harness +
                            '=' +
                            policy.caps[harness] +
                            ' in ' +
                            (policy.capPaths?.[harness] ?? 'policy')
                          : null;
        const stats = evidence(
          Object.hasOwn(aliases, model)
            ? []
            : rows.filter(
                (a) =>
                  a.harness === harness &&
                  ((a.model === base && a.effort === effective) ||
                    (!!level && a.model === m.model && a.effort === null)),
              ),
          q,
          subscription,
        );
        candidates.push({
          tupleId,
          harness,
          model,
          effort,
          excluded,
          stats,
          used,
          pace,
          subscription,
          isDefault: m.isDefault === true && (effort === null || effort === m.defaultEffort || !!q.effort),
          preferred: effort === null || effort === m.defaultEffort,
          novel: data.pending.includes(discoveryKey(harness, model)),
        });
      }
    }
  }
  const eligible = candidates.filter((c) => !c.excluded);
  const known = eligible.filter((c) => !c.novel && !data.declined.includes(discoveryKey(c.harness, c.model)));
  const ranked = known
    .filter((c) => c.stats.confirmed >= 3 && c.stats.reliability! > 0.5)
    .sort(
      (a, b) =>
        b.stats.reliability! - a.stats.reliability! ||
        b.stats.confirmed - a.stats.confirmed ||
        a.tupleId.localeCompare(b.tupleId),
    );
  const best = ranked[0];
  const close = ranked.filter(
    (c) => c.stats.reliability! >= 0.6 && best.stats.reliability! - c.stats.reliability! <= 0.05,
  );
  const comparable = close.every(
    (c) => c.stats.tokens !== null && c.subscription && c.subscription === close[0].subscription,
  );
  const timed = close.every((c) => c.stats.seconds !== null);
  const paced = close.every((c) => c.pace !== null);
  function tie(a: typeof best, b: typeof best) {
    const speed =
      timed && a.stats.seconds !== b.stats.seconds
        ? {
            delta: a.stats.seconds! - b.stats.seconds!,
            reason:
              'shorter median time through acceptance (' + a.stats.seconds + ' vs ' + b.stats.seconds + ' seconds)',
          }
        : null;
    const cost =
      paced && a.pace !== b.pace
        ? { delta: b.pace! - a.pace!, reason: 'more remaining capacity per day until reset' }
        : comparable && a.stats.tokens !== b.stats.tokens
          ? {
              delta: a.stats.tokens! - b.stats.tokens!,
              reason:
                'lower median usage on the same subscription (' + a.stats.tokens + ' vs ' + b.stats.tokens + ' tokens)',
            }
          : null;
    return prefer === 'economy' ? (cost ?? speed) : (speed ?? cost);
  }
  if (prefer !== 'reliability') close.sort((a, b) => tie(a, b)?.delta ?? 0);
  const only = <T>(a: T[]) => (a.length === 1 ? a[0] : undefined);

  const explicit = q.model ? (only(eligible) ?? only(eligible.filter((c) => c.preferred))) : undefined;
  const learned = close[0] ?? best;
  const saved = known.find((c) => c.tupleId === data.initial[initialKey]);
  const chosen = q.model ? explicit : (learned ?? saved ?? only(known.filter((c) => c.isDefault)));
  const offer = eligible.find((c) => c.novel && c.preferred) ?? eligible.find((c) => c.novel);
  const peer = close[1] ?? ranked.find((row) => row !== learned);
  const criterion = prefer !== 'reliability' && close[1] ? tie(close[0], close[1])?.reason : null;
  const summary = (row: typeof best) =>
    row.tupleId +
    ' (' +
    row.stats.confirmed +
    ' confirmed, ' +
    row.stats.first +
    ' first, ' +
    row.stats.corrected +
    ' corrected, ' +
    row.stats.changes +
    ' changes, ' +
    row.stats.rejected +
    ' rejected)';
  const comparison = learned
    ? 'confirmed outcomes: ' +
      summary(learned) +
      (peer ? ' vs ' + summary(peer) : ' (no other qualified history)') +
      '. ' +
      (criterion
        ? 'Near tie, ' + criterion
        : peer && learned.stats.reliability === peer.stats.reliability
          ? 'Equal reliability, evidence count then stable tuple order'
          : 'Recent first-pass acceptances carry the most weight')
    : '';
  const reason =
    q.model && !explicit
      ? 'explicit selection unavailable or ambiguous'
      : explicit
        ? 'explicit selection'
        : learned
          ? comparison
          : saved
            ? 'saved initial choice'
            : chosen
              ? 'client default'
              : 'choose once with models initial --harness <id> --model <id> [--effort <level>]';
  if (chosen && chosen.used === null)
    warnings.push({ code: 'unknown-remaining', message: 'Remaining allowance unknown' });
  if (chosen?.stats.confirmed && chosen.stats.seconds === null)
    warnings.push({ code: 'unknown-time', message: 'Time through acceptance unknown' });
  if (chosen?.stats.confirmed && chosen.stats.tokens === null)
    warnings.push({ code: 'unknown-tokens', message: 'Comparable subscription usage unknown' });
  if (!chosen?.stats.confirmed)
    warnings.push({ code: 'unknown-quality', message: 'No confirmed quality for this choice' });
  if (chosen?.used != null && chosen.used >= policy.nearLimit.usedPercent)
    warnings.push({ code: 'near-limit', message: chosen.harness + ' near limit' });
  const project = (c: (typeof eligible)[number]) => {
    const { reliability, ...stats } = c.stats;
    return {
      tupleId: c.tupleId,
      harness: c.harness,
      model: c.model,
      effort: c.effort,
      excluded: c.excluded,
      stats,
      subscription: c.subscription,
      used: c.used,
    };
  };
  return {
    role,
    step,
    prefer,
    complexity: q.complexity ?? null,
    reason,
    chosen: chosen ? project(chosen) : null,
    offer: offer && !q.model ? project(offer) : null,
    candidates: candidates.map(project),
    warnings,
  };
}
