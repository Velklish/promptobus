import { existsSync } from 'node:fs';
import { discoveryKey } from './model-routing/resolver.js';
import {
  GateError,
  requireTaskId,
  REVIEWER,
  PromptobusError,
  registryOf,
  roleEntry,
  WORKER,
  type Task,
  type PromptobusHost,
  type Participant,
} from '../dist/index.js';
import { adapterOf, driverByHarness, eligibleHarnessesForRole } from './drivers.js';
import { occupiedSeats } from './live-reservation.js';
import { launchHarnesses, type StrictHarnessChooser } from './strict-launch.js';
import { hostOf } from './host.js';
import { bad, info, ok } from './util.js';
import { cacheScopes, loadCatalog, subscriptionKeys } from './model-routing/catalog.js';
import { clearExhausted, type SnapshotDocument } from './model-routing/cache.js';
import { preflight } from './model-routing/preflight.js';
import { render } from './model-routing/render.js';
import { applicableWindows, resolve, inventory, type Request } from './model-routing/resolver.js';
import { validate } from './model-routing/validate.js';
import {
  history,
  projectOf,
  key,
  feedback,
  participantFeedback,
  distinct,
  totals,
  emptyHistory,
  type Feedback,
} from './model-routing/history.js';
import { participantOf, readTask } from './store.js';
import { recordParticipants, telemetryRecords, taskHash } from './model-routing/telemetry.js';
import { localMachine, refreshSources, SOURCES } from './model-routing/sources.js';

interface Options extends Feedback, Pick<Request, 'model' | 'effort' | 'harness' | 'prefer' | 'allowPayg'> {
  refresh?: boolean;
  dryRun?: boolean;
  noProbe?: boolean;
  json?: boolean;
  subcommand?: string;
  source?: string;
  task?: string;
  participant?: string;
  clear?: boolean;
  clearExhausted?: string;
  output?: CommandOutput;
  adapterFor?: Parameters<typeof preflight>[0]['adapterFor'];
  now?: number;
  ask?: (question: string) => Promise<string>;
  stdin?: { isTTY?: boolean };
  permitEmptyCandidates?: boolean;
}
interface CommandOutput {
  write: (text: string) => unknown;
}
interface LiftOptions extends Options {
  chooseHarness?: StrictHarnessChooser;
  taskMeta?: (Pick<Task, 'participants'> & Partial<Pick<Task, 'id'>>) | null;
  bound?: boolean;
  address?: string | null;
}
type RoutingContext = Awaited<ReturnType<typeof routingContext>>;
type ModelDecision = ReturnType<typeof resolve>;
async function defaultAsk(question: string) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question, { signal: AbortSignal.timeout(5000) }).catch((e: Error) => {
      if (e.name === 'AbortError') return '';
      throw e;
    });
  } finally {
    rl.close();
  }
}

/** Write one already-terminated block to the command's output stream. */
function emit(output: CommandOutput | undefined, text: string) {
  const chunk = text.endsWith('\n') ? text : `${text}\n`;
  if (output && typeof output.write === 'function') output.write(chunk);
  else process.stdout.write(chunk);
}
export function assertOptions(o: object) {
  for (const obsolete of [
    'strategy',
    'ratings',
    'weights',
    'qualityFloor',
    'profile',
    'catalogFile',
    'defaults',
    'write',
    'set',
    'yes',
  ]) {
    if (Object.hasOwn(o, obsolete) && Reflect.get(o, obsolete) !== undefined)
      throw new GateError('Remove ' + obsolete + ' and use --prefer reliability|speed|economy or models feedback');
  }
}
export function boundSelection(previous: Participant | null | undefined, options: Pick<Request, 'model' | 'effort'>) {
  if (!previous) return { model: options.model ?? undefined, effort: options.effort ?? undefined };
  const { model, effort } = previous.metadata;
  if (typeof model !== 'string' || !model)
    throw new GateError('Cannot relaunch without the recorded model. Use a new participant.');
  if ((options.model && options.model !== model) || (options.effort && options.effort !== effort))
    throw new GateError('A relaunch cannot change its recorded model or effort. Use a new participant.');
  return { model, effort: typeof effort === 'string' ? effort : undefined, bound: true };
}
export async function routingContext(rootOrHost: unknown, o: LiftOptions = {}) {
  assertOptions(o);
  const host = hostOf(rootOrHost);
  const registry = registryOf(host);
  const step = o.role ?? WORKER;
  const role =
    step === 'orchestrator' || step === 'teamlead'
      ? WORKER
      : step === 'reporter'
        ? REVIEWER
        : roleEntry(registry, step)?.catalogRole;
  if (!role) throw new PromptobusError('role-unknown', 'Unknown routing step ' + step);
  const special = step === 'orchestrator' ? 'lead' : step === 'reporter' || step === 'teamlead' ? step : null;
  const eligible = eligibleHarnessesForRole(host, role).filter((h) => !special || launchHarnesses(special).includes(h));
  if (o.harness && !eligible.includes(o.harness)) throw new GateError('Harness not eligible for ' + step);
  const { policy } = loadCatalog({ host });
  if (!o.permitEmptyCandidates && o.harness && policy.caps[o.harness] === 0)
    throw new GateError('caps.liveParticipants.' + o.harness + '=0 in ' + policy.capPaths[o.harness]);
  const now = o.now ?? Date.now();
  const snapshot = await preflight({
    host,
    harnesses: o.harness ? [o.harness] : eligible,
    adapterFor: o.adapterFor ?? adapterOf,
    refresh: o.refresh,
    dryRun: o.dryRun,
    recheckTimedExhaustion: true,
    ...cacheScopes(host, policy),
  });
  for (const [h, e] of Object.entries(snapshot.harnesses)) {
    const driver = driverByHarness(h);
    for (const m of e.models ?? []) {
      if (m.efforts) m.efforts = m.efforts.filter((level) => driver.options.effortLevels.includes(level));
    }
  }
  if (
    o.effort &&
    !eligible
      .filter((h) => !o.harness || o.harness === h)
      .some((h) => driverByHarness(h).options.effortLevels.includes(o.effort!))
  )
    throw new GateError(
      '--effort: unknown value "' +
        o.effort +
        '" — allowed: ' +
        [...new Set(eligible.flatMap((h) => driverByHarness(h).options.effortLevels))].join(', '),
    );
  const issues = o.dryRun ? [] : refreshSources(host, now);
  const data = history(host, now, !o.dryRun, (d) => {
    inventory(d, snapshot);
    return d;
  });
  const project = projectOf(host);
  let override: string | undefined;
  const live = (taskMeta: LiftOptions['taskMeta'], address?: string | null) =>
    taskMeta?.id
      ? occupiedSeats(
          host,
          taskMeta.id,
          address ?? '',
          Object.fromEntries(Object.entries(policy.caps).filter(([h]) => Object.hasOwn(snapshot.harnesses, h))),
          o.dryRun,
        )
      : [];
  const decide = (liveParticipants: Request['liveParticipants'] = []) => {
    const d = resolve({ ...o, snapshot, policy, role, step, project, data, now, liveParticipants });
    if (override) {
      const pick = d.candidates.find((c) => c.tupleId === override && !c.excluded);
      if (!pick) throw new GateError('Confirmed selection is no longer available');
      d.chosen = pick;
      d.reason = 'confirmed selection';
    }
    d.warnings.push(...issues.map((message) => ({ code: 'source-incomplete', message })));
    return d;
  };
  if (!o.dryRun && !o.permitEmptyCandidates && o.chooseHarness && !o.harness) {
    const d = decide(live(o.taskMeta, o.address));
    const options = d.candidates.filter(
      (c) => !c.excluded && !data.declined.includes(discoveryKey(c.harness, c.model)),
    );
    const choices = [...new Set(options.map((c) => c.harness))];
    if (!d.chosen && choices.length > 1) {
      const picked = await o.chooseHarness(choices, { role: step });
      if (!picked || !choices.includes(picked)) throw new GateError('Harness selection required for ' + step);
      const selected = resolve({ ...o, harness: picked, snapshot, policy, role, step, project, data, now });
      override = selected.chosen?.tupleId;
      if (override && !o.model)
        history(host, now, true, (x) => {
          x.initial[key(project, step)] = override!;
        });
    }
  }
  if (!override && !o.dryRun && !o.permitEmptyCandidates && (o.stdin ?? process.stdin).isTTY) {
    const d = decide(live(o.taskMeta, o.address));
    const ask = async (question: string) => {
      if (!o.ask) return defaultAsk(question);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          o.ask(question),
          new Promise<string>((done) => {
            timer = setTimeout(() => done(''), 5000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    if (d.offer && d.chosen) {
      const answer = await ask('Try ' + d.offer.tupleId + ' or keep ' + d.chosen.tupleId + '? [y/N] ');
      if (/^y(es)?$/i.test(answer)) override = d.offer.tupleId;
      if (/^(y(es)?|no?)$/i.test(answer)) {
        const id = discoveryKey(d.offer.harness, d.offer.model);
        history(host, now, true, (x) => {
          if (!override) x.declined.push(id);
          x.pending = x.pending.filter((k) => k !== id);
        });
        data.pending = data.pending.filter((k) => k !== id);
        if (!override) data.declined.push(id);
      }
    } else if (!d.chosen) {
      const list = d.candidates.filter((c) => !c.excluded && !data.declined.includes(discoveryKey(c.harness, c.model)));
      if (list.length) {
        const answer = await ask(
          'Choose a starting model once: ' + list.map((c, i) => i + 1 + ' ' + c.tupleId).join(', ') + ' ',
        );
        override = list[Number(answer) - 1]?.tupleId;
        if (override)
          history(host, now, true, (x) => {
            x.initial[key(project, step)] = override!;
            const selected = list[Number(answer) - 1];
            x.pending = x.pending.filter((k) => k !== discoveryKey(selected.harness, selected.model));
          });
      }
    }
  }
  return { host, registry, snapshot, policy, decide, live };
}
function noCandidate(d: ModelDecision) {
  const choices = [...new Set(d.candidates.filter((c) => !c.excluded).map((c) => c.harness))];
  return new PromptobusError(
    'candidates-empty',
    (choices.length > 1
      ? 'Multiple harnesses are eligible for ' +
        d.step +
        ' (' +
        choices.join(', ') +
        '). Use --harness or choose once.\n'
      : '') + render(d),
  );
}
export function routingMetadata(d: ModelDecision, snapshot: SnapshotDocument) {
  const c = d.chosen!;
  const windows = applicableWindows(
    snapshot.harnesses[c.harness],
    c.harness === 'cursor' && c.effort ? c.model + '-' + c.effort : c.model,
  )
    .filter((w) => w.usedPercent !== undefined)
    .map(({ id, kind, scope, usedPercent }) => ({ id, kind, scope, usedPercent }));
  return {
    prefer: d.prefer,
    role: d.role,
    step: d.step,
    complexity: d.complexity,
    tupleId: c.tupleId,
    harness: c.harness,
    model: c.model,
    effort: c.effort,
    reason: d.reason,
    windows,
  };
}
/** The pick, from a context already built and the task the lift joins. Synchronous on purpose —
 * `planReview` is called as a pure function by the suite and may not await. */
export function decideLift(
  ctx: RoutingContext | null,
  { taskMeta = null, address = null }: Pick<LiftOptions, 'taskMeta' | 'address'> = {},
) {
  if (!ctx) return null;
  const decision = ctx.decide(ctx.live(taskMeta, address));
  if (!decision.chosen) throw noCandidate(decision);
  return {
    decision,
    harness: decision.chosen!.harness,
    model: decision.chosen!.model,
    effort: decision.chosen!.effort,
    metadata: { ...routingMetadata(decision, ctx.snapshot), subscription: decision.chosen.subscription },
  };
}
export async function routeLift(rootOrHost: unknown, o: LiftOptions = {}) {
  return decideLift(await routingContext(rootOrHost, o), o);
}
export function routingLine(r: Record<string, unknown> | null | undefined) {
  return r ? 'routing: ' + r.tupleId + ' — ' + (r.reason ?? 'bound selection') : null;
}
export function sayDecision(d: ModelDecision) {
  info(render(d));
}
function clearCommand(host: PromptobusHost, harness: string) {
  const declared = host.declaredTools();
  if (!declared.includes(harness)) {
    throw new PromptobusError(
      'harness-unknown',
      `--clear-exhausted ${harness}: this workspace declares no such harness ` +
        `(declared: ${declared.join(', ') || 'none'})`,
    );
  }
  const { cacheFile } = host.routingPaths();
  if (clearExhausted(host, harness, { subscription: subscriptionKeys(loadCatalog({ host }).policy)[harness] })) {
    ok(
      `${harness}: the exhaustion mark is cleared — the harness counts as unknown until the next --refresh probes it again (${cacheFile})`,
    );
    return 0;
  }
  info(
    `${harness}: nothing to clear — the cache holds no exhaustion without a reset for it. ` +
      'An exhaustion that names its reset expires by itself and this flag leaves it alone' +
      `${existsSync(cacheFile) ? '' : `; there is no cache file yet (${cacheFile})`}`,
  );
  return 0;
}
export async function models(rootOrHost: unknown, o: Options = {}) {
  assertOptions(o);
  const host = hostOf(rootOrHost);
  const now = o.now ?? Date.now();
  if (o.clear && o.subcommand !== 'history') throw new GateError('Use models history --clear to erase local evidence');
  const cmd = o.clear ? 'forget' : o.subcommand;
  const options = Object.entries(o).filter(
    ([k, v]) =>
      v !== undefined &&
      v !== false &&
      v !== null &&
      [
        'task',
        'participant',
        'attempt',
        'work',
        'source',
        'previous',
        'revision',
        'outcome',
        'model',
        'effort',
        'role',
        'harness',
        'prefer',
        'complexity',
        'allowPayg',
        'refresh',
        'noProbe',
      ].includes(k),
  );
  if ((cmd === 'forget' || o.clearExhausted) && options.length) throw new GateError('Use the clear operation alone');
  if (o.noProbe && cmd && !['history', 'initial', 'decline'].includes(cmd))
    throw new GateError('Use --no-probe with models, history, initial or decline');
  if (o.clearExhausted && cmd) throw new GateError('Use --clear-exhausted separately');
  if (o.clearExhausted) return clearCommand(host, o.clearExhausted);
  if (o.noProbe && o.refresh) throw new GateError('Choose --no-probe or --refresh');
  if (cmd === 'validate') {
    const v = validate({ host });
    if (!v.ok) {
      for (const e of v.errors) bad(e.message);
      const what = v.errors.some((e) => e.code === 'overlay-invalid')
        ? v.errors.some((e) => e.code === 'pipeline-invalid')
          ? 'the routing policy and the pipeline declaration do not hold'
          : 'the routing policy does not hold'
        : 'the pipeline declaration does not hold';
      throw new PromptobusError(v.errors[0].code, what + ': ' + v.errors.length + ' finding(s) above');
    }
    info('pipeline: ' + v.pipeline?.map((s) => s.name).join(' → '));
    return 0;
  }
  if (cmd && ['connect', 'disconnect', 'forget', 'feedback', 'history'].includes(cmd)) {
    const connection = cmd === 'connect' && o.source === 'bb' ? key(localMachine()) : 'enabled';
    const change = history(host, now, !o.noProbe, (d) => {
      if (cmd === 'forget') {
        Object.assign(d, emptyHistory(), { since: now + 1, sources: d.sources });
        return { cleared: true };
      }
      if (cmd === 'connect' || cmd === 'disconnect') {
        if (!o.source || !SOURCES.includes(o.source)) throw new GateError('Choose --source ' + SOURCES.join('|'));
        if (cmd === 'connect') d.sources[o.source] = connection;
        else delete d.sources[o.source];
      }
      return null;
    });
    if (change) {
      emit(o.output, JSON.stringify(change));
      return 0;
    }
    const issues = o.noProbe ? [] : refreshSources(host, now);
    const result = history(host, now, !o.noProbe, (d) => {
      if (cmd === 'feedback') {
        if (
          o.role &&
          !['reporter', 'teamlead', 'orchestrator'].includes(o.role) &&
          !roleEntry(registryOf(host), o.role)?.routed
        )
          throw new GateError('Unknown feedback role');
        if (o.task || o.participant) {
          if (!o.task || !o.participant || o.attempt)
            throw new GateError('Specify --task and --participant together or use --attempt');
          const home = host.promptobusHome();
          requireTaskId(o.task);
          const meta = readTask(home, o.task);
          const performer = participantOf(meta, o.participant);
          if (!performer) throw new GateError('No attributable participant in this task');
          const rows = telemetryRecords(host, home, meta, { at: now }).filter(
            (r) => r.participant === taskHash(performer.id),
          );
          const r = rows.at(-1);
          if (!r) throw new GateError('No attributable participant in this task');
          const measured = emptyHistory();
          recordParticipants(host, meta, [r], now, measured);
          const id = key(r.task, r.participant, r.generation, r.spawnedAt);
          if (!measured.attempts[id] || measured.attempts[id].at < d.since)
            throw new GateError('Participant measurement outside learning window');
          participantFeedback(d, id, measured.attempts[id], o);
        } else {
          const role = o.role;
          const classified =
            role &&
            (['teamlead', 'reporter', 'orchestrator'].includes(role)
              ? role
              : roleEntry(registryOf(host), role)?.catalogRole);
          feedback(d, o, classified ?? undefined);
        }
      }
      return {
        sources: Object.keys(d.sources),
        issues,
        attempts: distinct(d).map(([id, a]) => ({
          id,
          source: a.source,
          task: a.task,
          performer: a.performer,
          generation: a.generation,
          at: a.at,
          harness: a.harness,
          model: a.model,
          effort: a.effort,
          role: a.role,
          outcome: a.outcome ?? 'unknown',
          seconds: a.seconds,
          tokens: a.tokens,
          total: totals(d, a),
        })),
      };
    });
    emit(o.output, JSON.stringify(result));
    return 0;
  }
  if (cmd && cmd !== 'initial' && cmd !== 'decline')
    throw new GateError('Use models initial, feedback or --prefer instead of ' + cmd);
  const ctx = await routingContext(host, { ...o, refresh: !o.noProbe, dryRun: o.noProbe, permitEmptyCandidates: true });
  const d = ctx.decide();
  if (cmd) {
    if (!o.model || !o.harness || !d.chosen) throw noCandidate(d);
    history(host, now, true, (x) => {
      x.pending = x.pending.filter((k) => k !== discoveryKey(o.harness!, o.model!));
      if (cmd === 'decline') x.declined.push(discoveryKey(o.harness!, o.model!));
      else {
        x.declined = x.declined.filter((k) => k !== discoveryKey(o.harness!, o.model!));
        x.initial[key(projectOf(host), d.step)] = d.chosen!.tupleId;
      }
    });
  }
  emit(o.output, o.json ? JSON.stringify(d) : render(d));
  return 0;
}
