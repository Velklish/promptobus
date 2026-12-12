import { key } from './history.js';
import { MODEL_FLAGS } from './cache.js';
import { existsSync, readFileSync } from 'node:fs';
import { GateError, registryOf, routedCatalogRoles, SHIPPED_REGISTRY, type PromptobusHost } from '../../dist/index.js';
export const ROUTED_ROLES = routedCatalogRoles(SHIPPED_REGISTRY);
const kinds = ['harnesses', 'models', 'efforts', 'tuples', 'flags', 'pools'] as const;
type Selectors = Partial<Record<(typeof kinds)[number], string[]>>;
interface Layer {
  schemaVersion: number;
  note?: string;
  allow?: Selectors & { byRole?: Record<string, Selectors> };
  deny?: Selectors & { byRole?: Record<string, Selectors> };
  account?: Record<
    string,
    {
      covered?: boolean | string[];
      subscription?: string;
      plan?: string;
      capacity?: Record<string, number>;
      allowance?: { monthlyTokens: number };
      denySuffixes?: string[];
    }
  >;
  caps?: { liveParticipants: Record<string, number> };
  payg?: { allow: boolean };
  nearLimit?: { usedPercent?: number; excludeAtUsedPercent?: number };
}
export function readLayers(host: Pick<PromptobusHost, 'routingPaths'>) {
  const overlays = host.routingPaths().overlays.map((l) => {
    const present = existsSync(l.path);
    try {
      return {
        ...l,
        present,
        writable: !!l.writable,
        data: present ? (JSON.parse(readFileSync(l.path, 'utf8')) as Layer) : null,
      };
    } catch {
      throw new GateError('Cannot read JSON in routing layer ' + l.id);
    }
  });
  return { overlays };
}
function check(v: unknown, keys: readonly string[], where: string) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new GateError('Expected object in ' + where);
  for (const k of Object.keys(v))
    if (!keys.includes(k))
      throw new GateError(
        'Remove ' + where + '.' + k + ' and use account coverage, allow/deny or --prefer reliability|speed|economy',
      );
}
const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim());
const clients = ['codex', 'cursor', 'claude', 'opencode'];
const efforts = ['none', 'low', 'medium', 'high', 'extra-high', 'xhigh', 'max', 'ultra', 'ultracode'];
const modelName = /^[^\s"\\]+$/u;
function tuple(value: string) {
  let parts: unknown;
  try {
    parts = JSON.parse(value);
  } catch {
    return false;
  }
  return (
    Array.isArray(parts) &&
    parts.length === 3 &&
    clients.includes(parts[0]) &&
    typeof parts[1] === 'string' &&
    modelName.test(parts[1]) &&
    (parts[2] === null || efforts.includes(parts[2])) &&
    JSON.stringify(parts) === value
  );
}
function validateSelectors(selectors: Selectors, where: string) {
  const admitted = { harnesses: clients, flags: MODEL_FLAGS, efforts, pools: ['cursor:auto', 'cursor:api'] };
  for (const kind of kinds) {
    const list = selectors[kind];
    if (list === undefined) continue;
    if (!strings(list) || !list.length || new Set(list).size !== list.length)
      throw new GateError('Use nonempty unique string arrays in ' + where + '.' + kind);
    for (const value of list) {
      if (kind === 'tuples') {
        if (!tuple(value))
          throw new GateError('Replace ' + where + '.tuples entry with the exact tupleId from models --json');
      } else if (kind === 'models' ? !modelName.test(value) : !admitted[kind].includes(value))
        throw new GateError('Invalid ' + where + '.' + kind + ' entry, check models --json');
    }
  }
}
export function loadCatalog({ host }: { host: Pick<PromptobusHost, 'routingPaths' | 'pipeline'> }) {
  const roles = registryOf(host)
    .entries.filter((e) => e.routed || ['orchestrator', 'teamlead', 'reporter'].includes(e.name))
    .map((e) => e.name);
  const policy = {
    account: Object.create(null) as NonNullable<Layer['account']>,
    capPaths: {} as Record<string, string>,
    caps: {} as Record<string, number>,
    payg: false,
    nearLimit: { usedPercent: 80, excludeAtUsedPercent: 90 },
    rules: [] as { layer: string; kind: 'allow' | 'deny'; role: string | null; selectors: Selectors }[],
  };
  let forbidPayg = false;
  const thresholds = new Set<string>();

  for (const { data: d, id, present, path } of readLayers(host).overlays) {
    if (!present) continue;
    check(d, ['schemaVersion', 'note', 'allow', 'deny', 'account', 'caps', 'nearLimit', 'payg'], id);
    if (d?.note !== undefined && typeof d.note !== 'string') throw new GateError('Invalid policy note');
    if (!d || ![1, 2].includes(d.schemaVersion)) throw new GateError('Set schemaVersion to 2 in ' + id);
    for (const kind of ['allow', 'deny'] as const) {
      const block = d[kind];
      if (block === undefined) continue;
      check(block, [...kinds, 'byRole'], kind);
      if (block.byRole !== undefined) check(block.byRole, roles, kind + '.byRole');
      const { byRole, ...global } = block;
      for (const [role, selectors] of Object.entries({ '': global, ...byRole })) {
        check(selectors, kinds, kind);
        validateSelectors(selectors, id + '.' + kind + (role ? '.byRole.' + role : ''));
        policy.rules.push({ layer: id, kind, role: role || null, selectors });
      }
    }
    if (d.caps !== undefined) {
      check(d.caps, ['liveParticipants'], 'caps');
      check(d.caps.liveParticipants, clients, 'caps.liveParticipants');
      for (const [h, n] of Object.entries(d.caps.liveParticipants ?? {})) {
        if (!Number.isSafeInteger(n) || n < 0) throw new GateError('Invalid caps.liveParticipants.' + h);
        if (n <= (policy.caps[h] ?? n)) policy.capPaths[h] = path;
        policy.caps[h] = Math.min(policy.caps[h] ?? n, n);
      }
    }
    if (d.account !== undefined) check(d.account, ['codex', 'claude', 'cursor', 'opencode'], 'account');
    for (const [h, a] of Object.entries(d.account ?? {})) {
      check(a, ['plan', 'capacity', 'allowance', 'denySuffixes', 'subscription', 'covered'], 'account.' + h);
      if (
        (a.covered !== undefined && typeof a.covered !== 'boolean' && !strings(a.covered)) ||
        (a.subscription !== undefined && (typeof a.subscription !== 'string' || !a.subscription.trim())) ||
        (a.denySuffixes !== undefined && !strings(a.denySuffixes))
      )
        throw new GateError('Invalid account coverage or subscription');
      if (a.allowance !== undefined) {
        check(a.allowance, ['monthlyTokens'], 'allowance');
        if (!Number.isSafeInteger(a.allowance.monthlyTokens) || a.allowance.monthlyTokens <= 0)
          throw new GateError('Invalid monthlyTokens');
      }
      if (Array.isArray(a.covered) && a.covered.some((v) => !modelName.test(v)))
        throw new GateError('Invalid covered model ID');
      if (a.denySuffixes?.some((v) => !/^-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)))
        throw new GateError('Invalid denySuffixes entry');
      if (a.plan !== undefined && (typeof a.plan !== 'string' || !a.plan.trim()))
        throw new GateError('Invalid account plan');
      if (h !== 'opencode' && (a.allowance || a.denySuffixes))
        throw new GateError('allowance and denySuffixes require opencode');
      if (a.capacity !== undefined) {
        check(a.capacity, ['session', 'weekly', 'monthly'], 'capacity');
        if (
          !Object.keys(a.capacity).length ||
          !Object.values(a.capacity).every((n) => Number.isFinite(n) && n > 0 && n <= 1e9)
        )
          throw new GateError('Invalid capacity');
      }
      const prior = policy.account[h] ?? {};
      if (prior.subscription && a.subscription && prior.subscription !== a.subscription)
        throw new GateError('Conflicting account subscription for ' + h);
      const merged = { ...prior, ...a };
      if (a.capacity) merged.capacity = { ...prior.capacity, ...a.capacity };
      if (a.denySuffixes) merged.denySuffixes = [...new Set([...(prior.denySuffixes ?? []), ...a.denySuffixes])];
      if (a.subscription && !prior.subscription && prior.covered !== undefined && a.covered === undefined)
        delete merged.covered;
      if (prior.covered === false) merged.covered = false;
      if (Array.isArray(prior.covered) && a.covered !== undefined && a.covered !== false)
        merged.covered = prior.covered.filter(
          (model) => a.covered === true || (Array.isArray(a.covered) && a.covered.includes(model)),
        );
      policy.account[h] = merged;
    }
    if (d.payg !== undefined) {
      check(d.payg, ['allow'], 'payg');
      if (typeof d.payg.allow !== 'boolean') throw new GateError('Use boolean payg.allow');
      forbidPayg ||= !d.payg.allow;
      policy.payg = !forbidPayg;
    }
    if (d.nearLimit !== undefined) {
      check(d.nearLimit, ['usedPercent', 'excludeAtUsedPercent'], 'nearLimit');
      if (!Object.values(d.nearLimit).every((n) => Number.isFinite(n) && n >= 0 && n <= 100))
        throw new GateError('Invalid nearLimit percentage');
      for (const name of ['usedPercent', 'excludeAtUsedPercent'] as const) {
        const value = d.nearLimit[name];
        if (value !== undefined) {
          policy.nearLimit[name] = thresholds.has(name) ? Math.min(policy.nearLimit[name], value) : value;
          thresholds.add(name);
        }
      }
    }
  }
  return { policy };
}
export type Policy = ReturnType<typeof loadCatalog>['policy'];

export const isRoutedRole = (role: string) => ROUTED_ROLES.some((r) => r === role);

export function subscriptionKeys(policy: Policy) {
  const subscriptions: Record<string, string> = Object.create(null);
  for (const [harness, account] of Object.entries(policy.account))
    if (account.subscription) subscriptions[harness] = key(harness, account.subscription);
  return subscriptions;
}
export function cacheScopes(host: PromptobusHost, policy = loadCatalog({ host }).policy) {
  return { subscriptions: subscriptionKeys(policy), openCodeScope: key(host.workspaceRoot(), policy.account.opencode) };
}
