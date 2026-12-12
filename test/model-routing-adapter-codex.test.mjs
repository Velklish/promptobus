// Every stub response includes stderr noise. The harness must never acquire a thread.
import './home.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import { codexDriver } from '../lib/driver-codex.js';
import { adapterOf } from '../lib/drivers.js';
import { preflight } from '../lib/model-routing/preflight.js';
import { listedModels } from '../lib/codex-session.js';
import { isoStamp, snapshotEntry } from '../lib/model-routing/cache.js';
import {
  accountCredits,
  accountTier,
  rateLimitSnapshot,
  rateLimitWindows,
  reachedResetAt,
  resetCreditCount,
  resetIso,
  unsupportedMethod,
} from '../lib/model-routing/adapter-codex.js';
import { makeSandbox, resolveToolBin } from './sandbox.mjs';
import { assertTimeoutPipeCleanup } from './model-routing-pipe-fixture.mjs';
import {
  HARNESS_VERSION,
  LIMIT_VAR,
  PROBE_VAR,
  STUB_RESET_CREDITS,
  STUB_RESET_PRIMARY,
  STUB_RESET_SECONDARY,
  INIT_CAPTURE_VAR,
  installHarness,
} from './harness-codex.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SB = makeSandbox('promptobus-adapter-codex-');
const { home: HARNESS, restore } = await installHarness({ binDir: path.join(SB, 'bin') });

after(restore);
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validSnapshot = ajv.compile(
  JSON.parse(readFileSync(path.join(ROOT, 'schemas', 'model-routing', 'snapshot.schema.json'), 'utf8')),
);
const validates = (doc) => (validSnapshot(doc) ? true : ajv.errorsText(validSnapshot.errors));

/** The one thing the adapter asks a host for. The version is read from the stub's own `--version`. */
const host = { resolveToolBin: (name) => resolveToolBin(name) };

// Probe flags reach the app-server through the driver’s isolated environment.
async function probe({ flags = '', limit = false, timeoutMs = 10_000, using = host } = {}) {
  process.env[PROBE_VAR] = ['stderr', ...(flags ? flags.split(',') : [])].join(',');
  if (limit) process.env[LIMIT_VAR] = '1';
  try {
    // Called the way the preflight calls it: the binary is resolved ONCE, before the
    // probe, and travels in the request ([preflight.js](../lib/model-routing/preflight.js)).
    // A host with no `resolveToolBin`, or one whose call throws, is `null` there —
    // the same reading the preflight applies, so what the checks below see is what
    // a real run would hand this adapter.
    const adapter = codexDriver.availability;
    let toolBin = null;
    try {
      if (typeof using?.resolveToolBin === 'function') toolBin = using.resolveToolBin(adapter.tool);
    } catch {
      toolBin = null;
    }
    return await adapter.probe({ host: using, toolBin, timeoutMs, refresh: false });
  } finally {
    delete process.env[PROBE_VAR];
    delete process.env[LIMIT_VAR];
  }
}

function codexPipeFixture(t, announce) {
  return assertTimeoutPipeCleanup(t, {
    dir: path.join(SB, announce ? 'pipe-ready' : 'pipe-silent'),
    tool: 'codex',
    announce,
    probe: (bin, timeoutMs) =>
      probe({ timeoutMs, using: { resolveToolBin: () => ({ ok: true, bin, version: HARNESS_VERSION }) } }),
  });
}

const names = (verdict) => (verdict.models ?? []).map((m) => m.model);
const windowById = (verdict, id) => (verdict.windows ?? []).find((w) => w.id === id);

// --- the parts, before the process ------------------------------------------

test('the limit snapshot is found whether it came wrapped or flat', () => {
  // `account/rateLimits/read` wraps it in `rateLimits`; the notification carries
  // it flat, which is the shape `rateLimitReached` has always read. One
  // classification, two carriers.
  const flat = { primary: { usedPercent: 3 } };
  assert.deepEqual(rateLimitSnapshot({ rateLimits: flat }), flat);
  assert.deepEqual(rateLimitSnapshot(flat), flat);
  assert.equal(rateLimitSnapshot(null), null);
});

test('a reset moment is read from unix seconds and from an ISO string, and from nothing else', () => {
  // Codex names the field `resetsAt` and gives seconds on the request, an ISO
  // string on the notification. A value that is neither is unknown — `null` is
  // the snapshot's own word for that, and a number invented here would read as a
  // measurement.
  assert.equal(resetIso(STUB_RESET_PRIMARY), '2100-01-01T00:00:00.000Z');
  assert.equal(resetIso('2099-01-01T00:00:00Z'), '2099-01-01T00:00:00.000Z');
  assert.equal(resetIso('soon'), null);
  assert.equal(resetIso(undefined), null);
});

test('a reset outside the range a timestamp can have is unknown, not a repaired one', () => {
  // The trap is `resetsAt` handed over in MILLISECONDS: multiplied again it lands
  // tens of thousands of years out, the entry stops validating against the
  // schema's four-digit year, and an exhaustion held by that reset would never
  // expire by itself. Dividing it by a thousand here would be a time this file
  // invented, so the answer is `null` — the snapshot's own word for unknown.
  assert.equal(resetIso(STUB_RESET_PRIMARY * 1000), null);
  assert.equal(resetIso(-1), null);
  assert.equal(resetIso(0), '1970-01-01T00:00:00.000Z');
});

test('windows keep the harness names and the harness numbers', () => {
  const windows = rateLimitWindows({
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: STUB_RESET_PRIMARY },
    secondary: { usedPercent: 46, windowDurationMins: 10080, resetsAt: null },
    tertiary: { usedPercent: 1 },
  });
  assert.deepEqual(windows, [
    {
      id: 'primary',
      kind: 'session',
      lengthSec: 18_000,
      usedPercent: 12,
      resetAt: '2100-01-01T00:00:00.000Z',
      scope: null,
    },
    { id: 'secondary', kind: 'weekly', lengthSec: 604_800, usedPercent: 46, resetAt: null, scope: null },
  ]);
});

test('a Codex window kind follows its duration even when the slot names disagree', () => {
  assert.deepEqual(
    rateLimitWindows({
      primary: { usedPercent: 12, windowDurationMins: 10080 },
      secondary: { usedPercent: 46, windowDurationMins: 300 },
    }).map(({ id, kind, lengthSec }) => ({ id, kind, lengthSec })),
    [
      { id: 'primary', kind: 'weekly', lengthSec: 604_800 },
      { id: 'secondary', kind: 'session', lengthSec: 18_000 },
    ],
  );
  assert.deepEqual(
    rateLimitWindows({ usedPercent: 12, lengthSec: 604_800 }).map(({ id, kind, lengthSec }) => ({
      id,
      kind,
      lengthSec,
    })),
    [{ id: 'primary', kind: 'weekly', lengthSec: 604_800 }],
  );
  assert.deepEqual(rateLimitWindows({ usedPercent: 12, windowDurationMins: Number.MAX_VALUE }), []);
});

test('a snapshot that names no window is the primary window, and it needs a length like any other', () => {
  // A flat notification is primary only when its duration is known.
  assert.deepEqual(rateLimitWindows({ usedPercent: 100, windowDurationMins: 300, resetsAt: '2099-01-01T00:00:00Z' }), [
    {
      id: 'primary',
      kind: 'session',
      lengthSec: 18_000,
      usedPercent: 100,
      resetAt: '2099-01-01T00:00:00.000Z',
      scope: null,
    },
  ]);
  assert.deepEqual(rateLimitWindows({ usedPercent: 100, resetsAt: '2099-01-01T00:00:00Z' }), []);

  // And the fear that made the flat reading matter is answered elsewhere, which
  // is why dropping a lengthless one costs nothing: the exhaustion's reset comes
  // from `reachedResetAt(snap)`, not from the window list, so a timed limit stays
  // timed and does not turn into the sticky kind.
  assert.equal(reachedResetAt({ usedPercent: 100, resetsAt: '2099-01-01T00:00:00Z' }), '2099-01-01T00:00:00.000Z');
  // A named window still wins: the flat reading is the fallback, not the rule.
  assert.deepEqual(rateLimitWindows({ usedPercent: 99, primary: { usedPercent: 12, windowDurationMins: 300 } }), [
    { id: 'primary', kind: 'session', lengthSec: 18_000, usedPercent: 12, resetAt: null, scope: null },
  ]);
});

test('the reset of an exhaustion is the reset of the window that was reached', () => {
  const snap = {
    primary: { usedPercent: 100, resetsAt: STUB_RESET_PRIMARY },
    secondary: { usedPercent: 46, resetsAt: STUB_RESET_SECONDARY },
  };
  assert.equal(reachedResetAt({ ...snap, rateLimitReachedType: 'secondary' }), '2100-01-02T00:00:00.000Z');
  assert.equal(reachedResetAt(snap), '2100-01-01T00:00:00.000Z');
  assert.equal(reachedResetAt({ primary: { usedPercent: 100 } }), null);
});

test("an unknown method and a refusal to answer are told apart by serde's own words", () => {
  // Both come back as -32600 on codex-cli 0.146.0, so the code cannot separate
  // them: `unknown variant` is a binary WITHOUT the method, and every other
  // refusal of that call is an account nobody is logged into.
  assert.equal(unsupportedMethod({ message: 'Invalid request: unknown variant `account/rateLimits/read`' }), true);
  assert.equal(unsupportedMethod({ message: 'codex account authentication required to read rate limits' }), false);
  assert.equal(unsupportedMethod(undefined), false);
});

test('hidden is carried by the shared model parse, not filtered inside it', () => {
  // The start path checks a NAMED model against these names and must still see a
  // hidden one; the adapter is what drops them. One parse, two readings.
  const parsed = listedModels({ data: [{ id: 'a' }, { id: 'b', hidden: true }, 'c'] });
  assert.deepEqual(parsed, [
    { model: 'a', hidden: false },
    { model: 'b', hidden: true },
    { model: 'c', hidden: false },
  ]);
  assert.deepEqual(listedModels({ data: 'not a list' }), []);
});

// --- the probe, against the stub app-server ---------------------------------

test('no binary is unavailable / binary_missing, and nothing is started', async () => {
  const verdict = await probe({ using: { resolveToolBin: () => ({ ok: false, reason: 'not on PATH' }) } });
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'binary_missing');
  assert.equal(verdict.source, 'probe');
  assert.equal(verdict.windows, undefined);
});

test('a host that says ok about a binary that is not there answers, and does not crash', async () => {
  // The SHIPPED standalone host answers `{ ok: true, bin: name }` for any name at
  // all, so a machine without `codex` reaches `spawn` with the host's blessing.
  // ENOENT then arrives on the child and on its pipes, and a pipe error with no
  // listener is an uncaught exception — the command dies instead of reporting.
  const verdict = await probe({
    using: { resolveToolBin: (name) => ({ ok: true, bin: path.join(SB, 'nowhere', name) }) },
    timeoutMs: 4_000,
  });
  assert.equal(verdict.state, 'unknown');
  assert.equal(verdict.reason, 'probe_failed');
  assert.match(verdict.message, /could not be started/);
});

test('a binary the preflight could not resolve is answered with a verdict, not with a throw', async () => {
  const verdict = await probe({
    using: {
      resolveToolBin: () => {
        throw new Error('the host blew up');
      },
    },
  });
  assert.equal(verdict.state, 'unknown');
  assert.equal(verdict.reason, 'probe_failed');
  assert.ok(!verdict.message.includes('blew up'), 'foreign text must not reach the message');
});

test('authenticated limits retain inventory, tier and reset credits without leaking stderr', async () => {
  const verdict = await probe();
  assert.equal(verdict.state, 'available');
  assert.equal(verdict.reason, null, verdict.message);
  assert.equal(verdict.version, HARNESS_VERSION);
  assert.deepEqual(names(verdict), ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-5.4-mini']);
  assert.deepEqual(windowById(verdict, 'primary'), {
    id: 'primary',
    kind: 'session',
    lengthSec: 18_000,
    usedPercent: 12,
    resetAt: '2100-01-01T00:00:00.000Z',
    scope: null,
  });
  assert.deepEqual(windowById(verdict, 'secondary'), {
    id: 'secondary',
    kind: 'weekly',
    lengthSec: 604_800,
    usedPercent: 46,
    resetAt: '2100-01-02T00:00:00.000Z',
    scope: null,
  });
  assert.deepEqual(verdict.tier, { name: 'plus', source: 'probe' });
  assert.deepEqual(verdict.resetCredits, { available: STUB_RESET_CREDITS });
  assert.match(verdict.message, new RegExp(`${STUB_RESET_CREDITS} reset credits available`));
  assert.equal(verdict.spendControlReached, false);
  assert.equal(/spend control/.test(verdict.message), false);
  assert.ok(!verdict.message.includes('base_instructions'), 'harness output must not reach the message');
  assert.ok(!verdict.message.includes('codex_models_manager'), 'harness output must not reach the message');
});

test('the probe initializes with the package version', async () => {
  const capture = path.join(SB, 'probe-initialize.json');
  process.env[INIT_CAPTURE_VAR] = capture;
  let verdict;
  try {
    verdict = await probe();
  } finally {
    delete process.env[INIT_CAPTURE_VAR];
  }
  const init = JSON.parse(readFileSync(capture, 'utf8'));
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(verdict.state, 'available', verdict.message);
  assert.equal(init.clientInfo?.version, pkg.version);
});

test('a model app-server hides is KEPT, with the mark on it', async () => {
  // Hidden models stay in the inventory so validation can distinguish hidden from absent.
  const verdict = await probe({ flags: 'hidden' });
  assert.equal(verdict.state, 'available');
  assert.deepEqual(names(verdict), ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-5.4-mini', 'gpt-5.6-internal']);
  // The mark is written only where it is true: the absent case and the
  // explicit-false case are one fact, and one spelling of a fact is the rule.
  assert.equal(verdict.models[0].isDefault, true);
  assert.deepEqual(
    verdict.models.map((m) => m.efforts.length),
    [6, 6, 4, 5],
  );
  assert.ok(verdict.models.every((m) => m.defaultEffort === 'medium'));
  assert.deepEqual(
    verdict.models.map(({ model, hidden }) => ({ model, ...(hidden ? { hidden } : {}) })),
    [
      { model: 'gpt-5.6-sol' },
      { model: 'gpt-6-astra' },
      { model: 'gpt-5.4-mini' },
      { model: 'gpt-5.6-internal', hidden: true },
    ],
  );
});

// --- what the account says about itself beside its windows -------------------

test('the plan comes off the limits answer, and account/read is not called for it', async () => {
  // Read the tier from limits. A separate account/read would expose the email.
  assert.deepEqual(accountTier({ planType: 'plus' }), { name: 'plus', source: 'probe' });
  assert.deepEqual(accountTier({ planType: '  pro  ' }), { name: 'pro', source: 'probe' });
  assert.equal(accountTier({}), null, 'a snapshot that names no plan reports no tier');
  assert.equal(accountTier(null), null);
});

test('credits are two booleans and the balance stops at the adapter', async () => {
  // The snapshot's contract is booleans only: a count is a fact about the account
  // rather than about the plan, and nothing in the package reads a balance. It IS
  // consulted — an account with credits and no `hasCredits` flag still has them —
  // and the number does not travel.
  assert.deepEqual(accountCredits({ credits: { hasCredits: false, unlimited: false, balance: '0' } }), {
    available: false,
    unlimited: false,
  });
  assert.deepEqual(accountCredits({ credits: { hasCredits: true, unlimited: false, balance: '2' } }), {
    available: true,
    unlimited: false,
  });
  assert.deepEqual(
    accountCredits({ credits: { hasCredits: false, unlimited: false, balance: '7' } }),
    { available: true, unlimited: false },
    'a balance with no flag is still credits',
  );
  assert.deepEqual(accountCredits({ credits: { unlimited: true } }), { available: false, unlimited: true });
  assert.equal(accountCredits({}), null);

  const rich = await probe({ flags: 'credits' });
  assert.deepEqual(rich.credits, { available: true, unlimited: false });
  assert.equal(JSON.stringify(rich).includes('"balance"'), false, 'the balance travelled');
  assert.match(rich.message, /credits available/);
});

test('the reset credits are counted from the payload, surfaced, and never spent', async () => {
  // They sit at the TOP level of the answer rather than inside `rateLimits`, which
  // is why the adapter keeps the payload as well as the snapshot. Spending one is
  // money-adjacent and a person's decision — ADR-005 puts it among the things not
  // in v1.
  assert.deepEqual(resetCreditCount({ rateLimitResetCredits: { availableCount: 2 } }), { available: 2 });
  assert.deepEqual(resetCreditCount({ rateLimitResetCredits: { availableCount: 0 } }), { available: 0 });
  assert.equal(resetCreditCount({ rateLimitResetCredits: {} }), null);
  assert.equal(resetCreditCount({}), null);
  assert.equal(resetCreditCount({ rateLimitResetCredits: { availableCount: -1 } }), null);
});

test('the spend control is named only when it is at its ceiling', async () => {
  const capped = await probe({ flags: 'spend-control' });
  assert.equal(capped.spendControlReached, true);
  assert.match(capped.message, /spend control is at its ceiling/);
  // It qualifies the account, it does not decide it: the state is still what the
  // windows say.
  assert.equal(capped.state, 'available', capped.message);
});

test('a spent limit still carries the plan, the credits and the reset count', async () => {
  // The exhausted branch is exactly where a person wants to know there are reset
  // credits sitting unused, so it must not be the branch that drops them.
  const verdict = await probe({ limit: true, flags: 'credits' });
  assert.equal(verdict.state, 'exhausted');
  assert.deepEqual(verdict.tier, { name: 'plus', source: 'probe' });
  assert.deepEqual(verdict.credits, { available: true, unlimited: false });
  assert.deepEqual(verdict.resetCredits, { available: STUB_RESET_CREDITS });
  assert.match(verdict.message, new RegExp(`${STUB_RESET_CREDITS} reset credits available`));
});

test('a spent limit is exhausted / subscription_exhausted, with the reset that clears it', async () => {
  const verdict = await probe({ limit: true });
  assert.equal(verdict.state, 'exhausted');
  assert.equal(verdict.reason, 'subscription_exhausted');
  assert.equal(verdict.resetAt, '2100-01-01T00:00:00.000Z');
  assert.equal(windowById(verdict, 'primary').usedPercent, 100);
  // A reset is what keeps the entry from being the sticky kind: with one, the
  // cache expires it by itself instead of waiting for --clear-exhausted.
  assert.ok(verdict.resetAt, 'an exhaustion with no reset is cleared only by hand');
});

test('an account nobody is logged into is unavailable / not_authenticated', async () => {
  // Measured on codex-cli 0.146.0 with an empty CODEX_HOME: `model/list` still
  // answers a full catalog, so the model list proves nothing about auth — the
  // limit read is what refuses.
  const verdict = await probe({ flags: 'unauthenticated' });
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'not_authenticated');
  assert.equal(verdict.models, undefined, 'a logged-out account exposes no inventory of its own');
});

test('a binary without the limit read falls back to the notification, and that payload names no length', async () => {
  const verdict = await probe({ flags: 'unsupported' });
  assert.equal(verdict.state, 'available');
  assert.equal(verdict.reason, null, verdict.message);
  assert.deepEqual(verdict.windows, [], 'a payload with no duration states no window');
});

test('a flat notification of a spent limit keeps its RESET, which is the half that decides stickiness', async () => {
  const verdict = await probe({ flags: 'unsupported,flat', limit: true });
  assert.equal(verdict.state, 'exhausted');
  assert.equal(verdict.reason, 'subscription_exhausted');
  assert.equal(verdict.resetAt, '2099-01-01T00:00:00.000Z', 'a timed limit must not become the sticky kind');
  assert.deepEqual(verdict.windows, []);
});

test('a model list that refuses costs the inventory and nothing else', async () => {
  const verdict = await probe({ flags: 'no-models' });
  assert.equal(verdict.state, 'available');
  assert.equal(verdict.reason, null, verdict.message);
  assert.equal(verdict.models, undefined, 'an inventory that was refused is absent, not empty');
  assert.equal(windowById(verdict, 'primary').usedPercent, 12, 'the limit was known and stays known');
});

test('no limit source at all is unknown / quota_unknown, and the inventory still comes back', async () => {
  // "No notification" is not a refusal — that is the meaning the start path has
  // always given it when model/list succeeds.
  const verdict = await probe({ flags: 'unsupported,no-notify' });
  assert.equal(verdict.state, 'unknown');
  assert.equal(verdict.reason, 'quota_unknown');
  assert.equal(verdict.windows, undefined, 'no stable limit source means no windows, not invented ones');
  assert.deepEqual(names(verdict), ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-5.4-mini']);
});

test('an app-server that never answers ends on the budget as unknown / probe_timeout', async () => {
  const started = Date.now();
  const verdict = await probe({ flags: 'hang', timeoutMs: 400 });
  const spent = Date.now() - started;
  assert.equal(verdict.state, 'unknown');
  assert.equal(verdict.reason, 'probe_timeout');
  assert.ok(spent < 10_000, `the probe held ${spent} ms past a 400 ms budget`);
});

test('the probe does not block the event loop, so the preflight budget can still fire', async () => {
  const capture = path.join(SB, 'pending-initialize.json');
  process.env[INIT_CAPTURE_VAR] = capture;
  let ticks = 0;
  const beat = setInterval(() => {
    if (existsSync(capture) && ++ticks === 9) unlinkSync(capture);
  }, 20);
  try {
    const verdict = await probe({ flags: 'hold-init' });
    assert.equal(verdict.state, 'available', verdict.message);
    assert.equal(ticks, 9, 'the timer must progress while initialize is awaiting a reply');
  } finally {
    clearInterval(beat);
    delete process.env[INIT_CAPTURE_VAR];
  }
});

test('the deadline holds when a grandchild keeps the pipe open, and the pipes are let go', async (t) => {
  await codexPipeFixture(t, true);
});

test('missing descendant pipe readiness fails Codex fixture setup', async (t) => {
  await assert.rejects(codexPipeFixture(t, false), /fixture setup: descendant pipe readiness missing after 200 ms/);
});

// --- through the preflight, onto disk ---------------------------------------

test('the verdict passes the contract gate and validates as a snapshot entry', async () => {
  // `verdictOf` turns anything outside the closed lists into `probe_failed` with
  // the field named, so a `probe_failed` here IS the failure: the adapter would
  // have answered a state, a reason or a source the schema does not have.
  const dir = path.join(SB, 'snapshot');
  const routingHost = {
    ...host,
    routingPaths: () => ({ cacheFile: path.join(dir, 'cache.json'), overlays: [] }),
  };
  process.env[PROBE_VAR] = 'stderr';
  let snapshot;
  try {
    snapshot = await preflight({
      host: routingHost,
      harnesses: ['codex'],
      adapterFor: adapterOf,
      budgetMs: 10_000,
    });
  } finally {
    delete process.env[PROBE_VAR];
  }
  const entry = snapshot.harnesses.codex;
  assert.notEqual(entry.reason, 'probe_failed', entry.message);
  assert.equal(entry.state, 'available');
  assert.ok(validSnapshot(snapshot), ajv.errorsText(validSnapshot.errors));
  // What the projection let onto disk is what the schema declares, and the file
  // is the document, not the verdict.
  const written = JSON.parse(readFileSync(path.join(dir, 'cache.json'), 'utf8'));
  assert.ok(validSnapshot(written), ajv.errorsText(validSnapshot.errors));
  assert.equal(written.harnesses.codex.state, 'available');
});

test('not one of those probes started a thread', async () => {
  // The whole preflight is worth nothing if it costs what it is meant to avoid.
  // The stub writes a file per thread; after every check above there must be none.
  const dir = path.join(HARNESS, 'threads');
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});

test('a Codex window survives the cache projection — kind, length and scope are stated, not guessed', () => {
  // A malformed window disappears only after projection into the cache.
  const snap = rateLimitSnapshot({
    rateLimits: {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1788668319 },
      secondary: { usedPercent: 46, windowDurationMins: 10080, resetsAt: 1789040909 },
    },
  });
  const windows = rateLimitWindows(snap);
  assert.deepEqual(
    windows.map((w) => [w.id, w.kind, w.lengthSec, w.scope]),
    [
      ['primary', 'session', 18000, null],
      ['secondary', 'weekly', 604800, null],
    ],
  );

  const projected = snapshotEntry({
    state: 'available',
    reason: null,
    message: 'ok',
    checkedAt: isoStamp(),
    source: 'probe',
    windows,
  });
  assert.deepEqual(
    projected.windows,
    windows.map((w) => ({ ...w, checkedAt: projected.checkedAt, source: 'probe' })),
    'the projection dropped a window the adapter reported',
  );
  assert.equal(validates({ schemaVersion: 2, takenAt: isoStamp(), harnesses: { codex: projected } }), true);

  // A window whose length app-server did not state is left out by the adapter
  // rather than given one: without a length there is no pace, and a number
  // invented here would be one the harness never said.
  assert.deepEqual(
    rateLimitWindows(
      rateLimitSnapshot({
        rateLimits: { primary: { usedPercent: 12, resetsAt: 1788668319 } },
      }),
    ),
    [],
  );
});

test('failed model/list cannot renew an old inventory when the account RPC has no fallback', async () => {
  const { createStandaloneHost } = await import('../dist/host-index.js');
  const { routeLift } = await import('../lib/models.js');
  const local = createStandaloneHost({
    cwd: SB,
    config: { tools: ['codex'] },
    routingStateDir: path.join(SB, 'missing-inventory'),
  });
  local.resolveToolBin = host.resolveToolBin;
  const options = { harness: 'codex', model: 'gpt-6-astra', allowPayg: true, refresh: true };
  try {
    process.env[PROBE_VAR] = 'unsupported,no-notify';
    assert.equal((await routeLift(local, options)).model, options.model);
    process.env[PROBE_VAR] = 'unsupported,no-notify,no-models';
    await assert.rejects(routeLift(local, options), /harness-unknown/);
  } finally {
    delete process.env[PROBE_VAR];
  }
});
