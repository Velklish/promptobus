import './home.mjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

import assert from 'node:assert/strict';
import test, { before, describe } from 'node:test';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture } from './console.mjs';
import { releaseNativeReservation, reserveNativeParticipant } from '../lib/native-lifecycle.js';
import { REGISTRY } from '../lib/drivers.js';
import { readSession } from '../lib/codex-session.js';
import { sink, adapterMap, answeringStub, availableStub, counter } from './routing-stubs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SCHEMAS = path.join(ROOT, 'schemas', 'model-routing');

const store = await import(pathToFileURL(path.join(ROOT, 'lib', 'store.js')).href);
const { done } = await import(pathToFileURL(path.join(ROOT, 'lib', 'done.js')).href);
const { models, routingContext, routingMetadata } = await import(
  pathToFileURL(path.join(ROOT, 'lib', 'models.js')).href
);
const { hostOf } = await import(pathToFileURL(path.join(ROOT, 'lib', 'host.js')).href);
const telemetry = await import('../lib/model-routing/telemetry.js');
const { ROUTED_ROLES } = await import(pathToFileURL(path.join(ROOT, 'lib', 'model-routing', 'catalog.js')).href);
const publicTelemetry = await import(pathToFileURL(path.join(ROOT, 'dist', 'telemetry.js')).href);

// The owner gate is a positive proof, and the suite strips harness identity from the
// environment: a file that cannot name its caller would only ever see the refusal.
process.env.CLAUDE_CODE_SESSION_ID = 'sess-telemetry-stand';

const defaultTelemetryAdapter = adapterMap({ claude: refreshedWindow(55) });
const refusingTelemetryAdapter = adapterMap({
  claude: answeringStub({
    state: 'unknown',
    reason: 'probe_failed',
    message: 'stand-in refusal',
    checkedAt: new Date().toISOString(),
    source: 'probe',
    resetAt: null,
  }),
});
const close = (root, opts = {}) => done(root, { adapterFor: defaultTelemetryAdapter, ...opts });

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('Codex token counts and context limits cannot stand in for throughput', () => {
  const CODEX_USAGE_FIELDS = [
    'input_tokens',
    'cached_input_tokens',
    'cache_write_input_tokens',
    'output_tokens',
    'reasoning_output_tokens',
    'total_tokens',
  ];
  const codexRolloutFixture = readJson(
    path.join(here, 'fixtures', 'codex-app-server', '0.156.1', 'TokenUsage-0.156.1-2026-09-25.json'),
  );
  const codexUsage = [
    codexRolloutFixture.event?.payload?.info?.last_token_usage,
    codexRolloutFixture.event?.payload?.info?.total_token_usage,
  ];

  const { event } = codexRolloutFixture;
  assert.equal(event.type, 'event_msg');
  assert.equal(event.payload.type, 'token_count');
  for (const usage of codexUsage) for (const key of CODEX_USAGE_FIELDS) assert.equal(typeof usage[key], 'number', key);
  assert.notEqual(event.payload.info.model_context_window, undefined);
  assert.notEqual(event.payload.rate_limits, undefined);
  assert.equal(telemetry.throughputObservationOf(event), null);
});
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const name of readdirSync(SCHEMAS).filter((n) => n.endsWith('.schema.json'))) {
  ajv.addSchema(readJson(path.join(SCHEMAS, name)));
}
const validate = ajv.getSchema('urn:promptobus:model-routing:telemetry');

// The strings that must not travel. They are planted in the places a record is
// assembled from — a message body, a participant record, the task id — and the
// whole file is grepped for them at the end.
const TOKEN = 'sk-test-promptobus-9f3a2c-not-a-real-secret';
const SESSION = 'sess-worker-01HQZZ';
const EMAIL = 'someone@example.invalid';
const REPO = '/private/nowhere/secret-client-repo';

const SB = makeSandbox('promptobus-telemetry-');
writeHostConfig(SB);
const HOME = path.join(SB, '.promptobus');
const host = hostOf(SB);
const CACHE = host.routingPaths().cacheFile;
const FILE = telemetry.telemetryFileOf(host);

/** A v2 availability snapshot at the cache path, stamped `agoMs` ago. */
function seedCache({ cacheFile = CACHE, agoMs = 0, usedPercent = 55, state = 'available', resetAt = null } = {}) {
  const at = new Date(Date.now() - agoMs).toISOString();
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeFileSync(
    cacheFile,
    `${JSON.stringify(
      {
        schemaVersion: 2,
        takenAt: at,
        harnesses: {
          claude: {
            state,
            reason: state === 'exhausted' ? 'subscription_exhausted' : null,
            message: 'authenticated',
            checkedAt: at,
            source: 'probe',
            resetAt,
            windows: [{ id: 'session', kind: 'session', lengthSec: 18000, usedPercent, resetAt: null, scope: null }],
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

// The windows the routed lift records on the participant: the account-wide one
// and the model-scoped one that covers the tuple. The second is deliberately a
// window the cache entry does NOT carry — that is the `null` end reading.
const SPAWN_WINDOWS = [
  { id: 'session', kind: 'session', usedPercent: 40, scope: null },
  { id: 'weekly-opus', kind: 'weekly', usedPercent: 12, scope: { model: 'Opus', models: ['claude-opus'] } },
];

// Lift stamps are relative to the run's own clock: `durationSec` is measured
// against each participant's own result (or its dismissal/close), and a fixed
// date would be in the future on any machine reading this after it.
const NOW = Date.now();
const ago = (minutes) => new Date(NOW - minutes * 60 * 1000).toISOString();
const T0 = ago(180);
const T1 = ago(90);
const T2 = ago(45);
const TASK = 'telemetriya-t20260906-090000';

const noSessions = () => ({});
const readRows = (file = FILE) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
function registerManaged(home, task, address, metadata) {
  store.upsertParticipant(home, task, store.participantRecord(address, { mode: 'managed', ...metadata }));
}

function addWorker(home, task, sessionRef, windows = SPAWN_WINDOWS, address = 'worker:api') {
  registerManaged(home, task, address, {
    harness: 'claude',
    sessionRef,
    model: 'claude-opus',
    started: T1,
    routing: { strategy: 'balance', tupleId: 'claude.opus.high', windows },
  });
}
function writeTurns(address, turns) {
  const file = telemetry.throughputSidecarFile(HOME, TASK, address);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, turns.map((turn) => JSON.stringify(turn)).join('\n') + '\n', {
    mode: telemetry.THROUGHPUT_SIDECAR_MODE,
  });
}
function seedParticipants() {
  store.createTask(HOME, { id: TASK, title: 'telemetry record', owner: null });

  // Routed worker. Its record carries everything a record must not repeat: the
  // clone path, the worktree, the branch and the session ref.
  registerManaged(HOME, TASK, 'worker:api', {
    harness: 'claude',
    sessionRef: SESSION,
    name: SESSION,
    model: 'claude-opus',
    effort: 'high',
    started: T1,
    repoAbs: REPO,
    worktree: path.join(REPO, '.claude', 'worktrees', 'promptobus-api'),
    branch: 'worktree-promptobus-api',
    routing: {
      strategy: 'balance',
      role: 'worker',
      tupleId: 'claude.opus.high',
      harness: 'claude',
      model: 'claude-opus',
      effort: 'high',
      score: 71.25,
      strategySource: 'overlay:workspace',
      snapshot: { takenAt: T1, ageSec: 12, source: 'cache' },
      warnings: [],
      windows: SPAWN_WINDOWS,
    },
  });

  writeTurns('worker:api', [{ outputTokens: 300, generationDurationSec: 6 }]);
  const { record: nativeReviewer } = reserveNativeParticipant(
    HOME,
    TASK,
    store.participantRecord('reviewer:api', {
      harness: 'codex',
      mode: 'managed',
      sessionRef: 'sess-reviewer',
      model: 'gpt-x',
      started: T1,
      routing: {
        strategy: 'quality',
        role: 'reviewer',
        tupleId: 'codex.gpt-x',
        windows: [],
      },
    }),
    null,
    REGISTRY,
  );
  releaseNativeReservation(HOME, TASK, nativeReviewer);
  const coldReviewer = store.participantOf(store.readTask(HOME, TASK), 'reviewer:api');

  assert.ok(nativeReviewer.metadata.nativeLaunchId);
  assert.equal(coldReviewer.metadata.nativeLaunchId, nativeReviewer.metadata.nativeLaunchId);
  assert.equal(coldReviewer.metadata.nativeUnlaunched, nativeReviewer.metadata.nativeLaunchId);
  assert.ok(!readSession(nativeReviewer.sessionRef));
  store.dismissParticipant(HOME, TASK, 'reviewer:api', T2);
  registerManaged(HOME, TASK, 'approver:api', {
    harness: 'claude',
    sessionRef: 'sess-approver',
    model: 'claude-fable-5-1',
    started: T2,
    routing: { strategy: 'quality', role: 'approver', tupleId: 'claude-fable-51-high', windows: [] },
  });
  // Explicit `--model`, no routing at all. It gets a record too, so a hand-picked
  // tuple is measured beside a routed one.
  registerManaged(HOME, TASK, 'worker:hand', {
    harness: 'claude',
    sessionRef: 'sess-hand',
    model: 'claude-sonnet',
    started: T0,
  });
  // An address that only ever wrote to the task: `sendMessage` writes such a record
  // itself, already dismissed. It never lifted a session and must not be a row.
  store.upsertParticipant(HOME, TASK, store.participantRecord('worker:mimo', { dismissed: T1 }));

  // A model-bearing but deliberately unrouted participant must stay out of telemetry.
  store.upsertParticipant(HOME, TASK, {
    id: 'architect-future',
    role: 'architect',
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'sess-architect',
    capabilities: null,
    metadata: { address: 'architect:future', model: 'future-model', started: T1 },
  });

  // The mail. The bodies are the leak surface: one of them carries the token, the
  // address and the clone path all at once.
  const say = (from, to, type, body) =>
    store.sendMessage(HOME, TASK, {
      from,
      to,
      type,
      body,
    });
  say('worker:api', 'orchestrator', 'status', 'took the assignment, reading the code');
  say(
    'worker:api',
    'orchestrator',
    'question',
    `hit a wall: the config holds ${TOKEN}, write it into ${REPO}? write to ${EMAIL}`,
  );
  say('worker:api', 'orchestrator', 'result', 'done, the diff is on the branch');
  say('orchestrator', 'worker:api', 'review', 'first round of notes');
  say('orchestrator', 'worker:api', 'review', 'second round of notes');
  say('worker:hand', 'orchestrator', 'result', 'a hand-picked model, done');

  seedCache();
}
const staleMs = 2 * 60 * 60 * 1000;
const SB2 = makeSandbox('promptobus-telemetry-stale-');
writeHostConfig(SB2);
const HOME2 = path.join(SB2, '.promptobus');
const futureReset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

async function closeWorker(task, adapterFor, cache = {}) {
  store.createTask(HOME2, { id: task, title: task, owner: null });
  addWorker(HOME2, task, 'sess-' + task);
  seedCache({ agoMs: staleMs, ...cache });
  const output = await capture(() => close(SB2, { task, snapshot: noSessions, adapterFor }));
  const rows = readRows();
  assert.equal(rows.at(-1).task, telemetry.taskHash(task));
  return { output, row: rows.at(-1), count: rows.length };
}
describe('one account across workspaces', () => {
  let out, rows, worker, reviewer, approver, hand, stale;
  const closing = new Map();
  const exhausted = [
    ['future reset', futureReset, 'telemetriya-izraskhodovannyy-t20260906-100001'],
    ['sticky exhaustion', null, 'telemetriya-lipko-izraskhodovannyy-t20260906-100002'],
  ];
  before(async () => {
    seedParticipants();
    out = await capture(async () => close(SB, { task: TASK, snapshot: noSessions }));
    rows = readRows();
    const by = (role, model) => rows.find((r) => r.role === role && r.model === model);
    worker = by('worker', 'claude-opus');
    reviewer = by('reviewer', 'gpt-x');
    approver = by('approver', 'claude-fable-5-1');
    hand = by('worker', 'claude-sonnet');

    stale = await closeWorker('telemetriya-staryy-kesh-t20260906-100000', refusingTelemetryAdapter);
    for (const [, resetAt, id] of exhausted) {
      closing.set(id, await closeWorker(id, refusingTelemetryAdapter, { state: 'exhausted', resetAt }));
    }
  });
  test('done writes exactly one valid row for each of the four lifted participants', () => {
    const meta = store.readTask(HOME, TASK);
    const liftedOf = (p) =>
      ROUTED_ROLES.includes(p.role) && typeof p.metadata?.model === 'string' && Boolean(p.metadata.model);
    const lifted = meta.participants.filter(liftedOf);
    const unlifted = meta.participants.filter((p) => !liftedOf(p));
    const same = (r, p) => r.role === p.role && r.harness === p.harness && r.model === p.metadata.model;

    assert.equal(meta.participants.length, 7);
    assert.equal(lifted.length, 4);
    assert.equal(rows.length, 4);
    for (const p of lifted) assert.equal(rows.filter((r) => same(r, p)).length, 1, p.metadata.address);
    for (const row of rows) {
      assert.ok(lifted.some((p) => same(row, p)));
      assert.ok(!Object.hasOwn(row, 'strategy') && !Object.hasOwn(row, 'strategySource'));
      assert.equal(validate(row), true, ajv.errorsText(validate.errors));
    }
    assert.deepEqual(unlifted.map((p) => p.metadata.address).sort(), [
      'architect:future',
      'orchestrator',
      'worker:mimo',
    ]);
    for (const p of unlifted) {
      if (p.metadata.address === 'architect:future') assert.equal(p.metadata.model, 'future-model');
      else assert.ok(!p.metadata.model);
    }
    assert.ok(out.includes(`telemetry: 4 record(s) appended to ${FILE}`), out);
  });
  test('routed worker retains tuple, bus traffic and the last result as its end', () => {
    assert.partialDeepStrictEqual(worker, {
      tuple: 'claude.opus.high',
      effort: 'high',
      turns: 3,
      reviewRounds: 2,
      questions: 1,
      resultCount: 1,
      concurrentParticipants: 1,
      spawnedAt: T1,
    });
    assert.notEqual(worker.lastResultAt, null);
    assert.equal(worker.endedAt, worker.lastResultAt);
    assert.ok(worker.durationSec >= 90 * 60);
    assert.equal(worker.windows.length, 2);
    assert.partialDeepStrictEqual(worker.windows[0], { id: 'session', usedPercentAtSpawn: 40, usedPercentAtEnd: 55 });
    assert.partialDeepStrictEqual(worker.windows[1], {
      id: 'weekly-opus',
      usedPercentAtEnd: null,
      scope: { model: 'Opus' },
    });
  });
  test('dismissal, explicit model and routed approval keep their own metadata', () => {
    assert.partialDeepStrictEqual(approver, { role: 'approver', tuple: 'claude-fable-51-high' });
    assert.partialDeepStrictEqual(reviewer, {
      dismissedBeforeDone: true,
      lastResultAt: null,
      endedAt: T2,
      durationSec: 2700,
    });
    assert.partialDeepStrictEqual(hand, {
      tuple: null,
      dismissedBeforeDone: false,
      throughput: null,
      turns: 1,
      resultCount: 1,
    });
    assert.deepEqual(hand.windows, []);
  });
  test('calibration requires a positive rate or a complete generation pair', () => {
    assert.partialDeepStrictEqual(worker.throughput, {
      outputTokens: 300,
      generationDurationSec: 6,
      tokensPerSecond: null,
    });
    const partial = { outputTokens: 184, generationDurationSec: null, tokensPerSecond: null };
    assert.equal(validate({ ...worker, throughput: partial }), true, ajv.errorsText(validate.errors));
    assert.equal(telemetry.throughputRate(partial), null);
    assert.equal(telemetry.throughputRate({ outputTokens: 300, generationDurationSec: 6 }), 50);
    assert.equal(telemetry.throughputRate({ tokensPerSecond: 50 }), 50);
    assert.equal(telemetry.throughputObservationOf({}), null);
    assert.equal(validate({ ...worker, throughput: { ...partial, outputTokens: null, tokensPerSecond: 0 } }), false);
  });
  for (const [address, turns, outputTokens, tokensPerSecond] of [
    [
      'worker:direct-rate',
      [
        { outputTokens: 100, tokensPerSecond: 10 },
        { outputTokens: 300, tokensPerSecond: 20 },
      ],
      400,
      17.5,
    ],
    ['worker:mixed', [{ outputTokens: 5000 }, { generationDurationSec: 2 }], 5000, null],
  ]) {
    test(address + ' weights direct rates without pairing different turns', () => {
      writeTurns(address, turns);
      assert.partialDeepStrictEqual(telemetry.readThroughputSidecar(HOME, TASK, address), {
        outputTokens,
        generationDurationSec: null,
        tokensPerSecond,
      });
    });
  }
  test('repeating done appends nothing and stays silent', async () => {
    const afterFirst = readFileSync(FILE, 'utf8');
    const againOut = await capture(async () => close(SB, { task: TASK, snapshot: noSessions }));

    assert.equal(readFileSync(FILE, 'utf8'), afterFirst);
    assert.doesNotMatch(againOut, /telemetry:/);
  });
  test('private records expose one opaque task digest and no journal data', () => {
    const text = readFileSync(FILE, 'utf8');
    const leaks = [
      ['token from a message body', TOKEN],
      ['session ref of the participant', SESSION],
      ['account address from a message body', EMAIL],
      ['clone path', REPO],
      ['worktree directory', 'promptobus-api'],
      ['branch name', 'worktree-promptobus-api'],
      ['task id', TASK],
      ['message body', 'hit a wall'],
      ['bus home', HOME],
    ];
    for (const [what, needle] of leaks) {
      assert.equal(text.includes(needle), false, what);
    }
    assert.match(rows[0].task, /^[0-9a-f]{16}$/);
    assert.notEqual(rows[0].task, TASK);
    for (const row of rows) assert.equal(row.task, telemetry.taskHash(TASK));
    assert.equal(statSync(FILE).mode & 0o777, 0o600);
  });
  test('another workspace appends to this account and preserves only spawn readings after expiry', () => {
    assert.equal(stale.count, 5);
    assert.deepEqual(
      stale.row.windows.map((w) => [w.usedPercentAtSpawn, w.usedPercentAtEnd]),
      [
        [40, null],
        [12, null],
      ],
    );
  });
  for (const [label, resetAt, id] of exhausted) {
    test(label + ' retains no stale reading', () => {
      const { row, output } = closing.get(id);
      assert.deepEqual(
        row.windows.map((w) => w.usedPercentAtEnd),
        [null, null],
      );
      if (!resetAt)
        assert.match(output, /telemetry: claude window not re-read \(subscription_exhausted\) — end reading absent/);
    });
  }
  for (const json of [false, true]) {
    test('models keeps account totals outside the decision, json=' + json, async () => {
      const SB3 = makeSandbox('promptobus-telemetry-models-');
      writeHostConfig(SB3, { tools: ['example', 'other'] });
      const stubs = adapterMap({ example: availableStub(), other: availableStub() });

      const output = sink();
      const said = await capture(() =>
        models(hostOf(SB3), {
          role: 'worker',
          json,

          adapterFor: stubs,
          output,
        }),
      );
      assert.doesNotMatch(output.text, /telemetry:/);
      if (json) {
        assert.doesNotMatch(said, /telemetry:/);
        assert.equal(typeof JSON.parse(output.text), 'object');
      } else {
        assert.doesNotMatch(said, /telemetry:/);
      }
    });
  }
});

test('direct append without refresh cannot use a stale cache', () => {
  const SB_DIRECT = makeSandbox('promptobus-telemetry-direct-');
  writeHostConfig(SB_DIRECT);
  const directBase = hostOf(SB_DIRECT);
  const directCache = path.join(SB_DIRECT, 'routing', 'cache.json');
  const directHost = Object.create(directBase);
  directHost.routingPaths = () => ({ ...directBase.routingPaths(), cacheFile: directCache });
  const directHome = directHost.promptobusHome();
  const directTask = 'telemetriya-pryamaya-zapis-t20260906-100000';
  store.createTask(directHome, { id: directTask, title: 'a direct record', owner: null });

  addWorker(directHome, directTask, 'sess-direct');
  seedCache({ cacheFile: directCache, agoMs: 2 * 60 * 60 * 1000 });
  const directWrite = telemetry.appendTelemetry(directHost, directHome, store.readTask(directHome, directTask));

  const rows = readRows(directWrite.file);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    rows[0].windows.map((w) => w.usedPercentAtEnd),
    [null, null],
  );
});

function refreshedWindow(usedPercent, overrides = {}, count = null) {
  return answeringStub(
    {
      state: 'available',
      reason: null,
      message: 'refreshed',
      checkedAt: new Date().toISOString(),
      source: 'probe',
      resetAt: null,
      windows:
        usedPercent === null
          ? []
          : [{ id: 'session', kind: 'session', lengthSec: 18000, usedPercent, resetAt: null, scope: null }],
      ...overrides,
    },
    count,
  );
}
for (const [state, percent, overrides, id] of [
  ['available', 66, {}, 'telemetriya-avto-obnovlenie-t20260906-100003'],
  [
    'exhausted',
    61,
    { state: 'exhausted', reason: 'subscription_exhausted', message: 'limit spent', resetAt: futureReset },
    'telemetriya-svezhiy-izraskhodovannyy-t20260906-100003',
  ],
  [
    'empty inventory of windows',
    null,
    { message: 'no limits reported' },
    'telemetriya-svezhiy-pustoy-t20260906-100004',
  ],
]) {
  test('done refreshes only the recorded harness and reports missing windows: ' + state, async () => {
    const current = counter(),
      other = counter();
    const { output, row } = await closeWorker(
      id,
      adapterMap({ claude: refreshedWindow(percent, overrides, current), cursor: availableStub(other) }),
    );
    assert.equal(current.probes, 1);
    assert.equal(other.probes, 0);
    assert.deepEqual(
      row.windows.map((w) => w.usedPercentAtEnd),
      [percent, null],
    );
    assert.match(output, /telemetry: claude window weekly-opus not re-read \(no_window_reading\) — end reading absent/);
    if (percent === null)
      assert.match(output, /telemetry: claude window session not re-read \(no_window_reading\) — end reading absent/);
  });
}
test('partial coverage warns once and keeps the separate session reading', async () => {
  const SPLIT_TASK = 'telemetriya-raznye-okna-t20260906-100005';
  store.createTask(HOME2, { id: SPLIT_TASK, title: 'different windows', owner: null });

  addWorker(HOME2, SPLIT_TASK, 'sess-split-session', [SPAWN_WINDOWS[0]]);
  addWorker(HOME2, SPLIT_TASK, 'sess-split-weekly', [SPAWN_WINDOWS[1]], 'worker:other');
  seedCache({ agoMs: staleMs });
  const splitOut = await capture(() =>
    close(SB2, { task: SPLIT_TASK, snapshot: noSessions, adapterFor: adapterMap({ claude: refreshedWindow(70) }) }),
  );
  const splitRows = readRows().filter((row) => row.task === telemetry.taskHash(SPLIT_TASK));
  const splitSession = splitRows.find((row) => row.windows[0]?.id === 'session');
  const splitWeekly = splitRows.find((row) => row.windows[0]?.id === 'weekly-opus');
  const splitWarnings = splitOut.split('\n').filter((line) => line.includes('not re-read'));

  assert.equal(splitRows.length, 2);
  assert.equal(splitSession.windows[0].usedPercentAtEnd, 70);
  assert.equal(splitWeekly.windows[0].usedPercentAtEnd, null);
  assert.equal(splitWarnings.length, 1);
  assert.match(splitWarnings[0], /claude window weekly-opus not re-read \(no_window_reading\)/);
});

test('refused refresh leaves readings absent and closes the task with a warning', async () => {
  const REFUSAL_TASK = 'telemetriya-otkaz-obnovleniya-t20260906-100004';

  const { row, output } = await closeWorker(REFUSAL_TASK, refusingTelemetryAdapter);
  assert.equal(row.windows[0].usedPercentAtEnd, null);
  assert.match(output, /telemetry: claude window not re-read \(probe_failed\) — end reading absent/);
  assert.match(output, /closed/);
  assert.equal(store.readTask(HOME2, REFUSAL_TASK).status, 'done');
});

test('empty and unwritable tasks leave account records untouched', async () => {
  const SB4 = makeSandbox('promptobus-telemetry-empty-');
  writeHostConfig(SB4);
  const HOME4 = path.join(SB4, '.promptobus');
  const TASK4 = 'telemetriya-bez-uchastnikov-t20260906-110000';
  store.createTask(HOME4, { id: TASK4, title: 'nobody to record', owner: null });
  if (!existsSync(FILE)) {
    mkdirSync(path.dirname(FILE), { recursive: true });
    writeFileSync(FILE, '', { mode: 0o600 });
  }
  const before = readFileSync(FILE, 'utf8');
  const emptyOut = await capture(async () => close(SB4, { task: TASK4, snapshot: noSessions }));
  assert.equal(readFileSync(FILE, 'utf8'), before);
  assert.doesNotMatch(emptyOut, /telemetry:/);

  // A close must not fail on the telemetry file. The routing directory is made
  // unreachable — a regular file sits where it should be, which is what an
  // operator's own home looks like from here when it is not the shape we assume.
  const SB5 = makeSandbox('promptobus-telemetry-blocked-');
  writeHostConfig(SB5);
  const HOME5 = path.join(SB5, '.promptobus');
  const TASK5 = 'telemetriya-net-kataloga-t20260906-120000';
  store.createTask(HOME5, { id: TASK5, title: 'nowhere to write', owner: null });
  registerManaged(HOME5, TASK5, 'worker:api', {
    harness: 'claude',
    sessionRef: 'sess-ro',
    model: 'claude-opus',
    started: T1,
  });
  const wall = path.join(SB5, 'not-a-directory');
  writeFileSync(wall, 'a file where the routing directory should be\n');
  const blockedHost = {
    ...hostOf(SB5),
    routingPaths: () => ({ cacheFile: path.join(wall, 'model-routing', 'cache.json'), overlays: [] }),
  };
  const roOut = await capture(async () => close(blockedHost, { task: TASK5, snapshot: noSessions }));
  assert.match(roOut, /telemetry records were not written/);
  assert.match(roOut, /closed/);
  assert.equal(store.readTask(HOME5, TASK5).status, 'done');

  assert.ok(existsSync(FILE));
  assert.equal(readFileSync(FILE, 'utf8'), before);
});
/** A fresh snapshot of the fixture harness: one account-wide window, one scoped to the deep model. */
function seedExample(usedPercent) {
  const at = new Date().toISOString();
  const soon = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
  mkdirSync(path.dirname(CACHE), { recursive: true });
  writeFileSync(
    CACHE,
    `${JSON.stringify(
      {
        schemaVersion: 2,
        takenAt: at,
        harnesses: {
          claude: {
            state: 'available',
            reason: null,
            message: 'authenticated',
            checkedAt: at,
            source: 'probe',
            resetAt: null,
            models: [{ model: 'example-deep' }, { model: 'example-quick' }],
            windows: [
              { id: 'session', kind: 'session', lengthSec: 18000, usedPercent, resetAt: soon, scope: null },
              {
                id: 'weekly-example-deep',
                kind: 'weekly',
                lengthSec: 604800,
                usedPercent: 12,
                resetAt: soon,
                scope: { model: 'Example Deep', models: ['example-deep'] },
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}
async function closeRoutedWorker(switchAccount = false) {
  const SB6 = makeSandbox('promptobus-telemetry-routed-');
  writeHostConfig(SB6, { tools: ['claude'] });
  const HOME6 = path.join(SB6, '.promptobus');
  const host6 = hostOf(SB6);

  seedExample(40);
  const ctx = await routingContext(host6, {
    allowPayg: true,
    role: 'worker',
    model: 'example-deep',
    dryRun: true,

    adapterFor: adapterMap({ claude: availableStub() }),
  });
  const decision = ctx.decide();
  const routed = routingMetadata(decision, ctx.snapshot);
  assert.equal(routed.harness, 'claude');
  assert.equal(routed.windows.length, 2);
  assert.ok(routed.windows.every((w) => typeof w.usedPercent === 'number'));

  const TASK6 = 'telemetriya-marshrut-t20260906-130000';
  store.createTask(HOME6, { id: TASK6, title: 'a real routed lift', owner: null });
  registerManaged(HOME6, TASK6, 'worker:api', {
    harness: routed.harness,
    sessionRef: 'sess-routed',
    model: routed.model,
    ...(routed.effort ? { effort: routed.effort } : {}),
    started: T1,
    routing: routed,
  });
  // The account spent a quarter of its session window while the participant worked.
  seedExample(66);
  if (switchAccount)
    writeFileSync(
      host6.routingPaths().overlays.at(-1).path,
      JSON.stringify({ schemaVersion: 2, account: { claude: { subscription: 'new-account' } } }),
    );
  await capture(async () =>
    close(SB6, {
      task: TASK6,
      snapshot: noSessions,
      adapterFor: adapterMap({
        claude: answeringStub({
          state: 'available',
          reason: null,
          message: 'refreshed',
          checkedAt: new Date().toISOString(),
          source: 'probe',
          resetAt: null,
          windows: [
            { id: 'session', kind: 'session', lengthSec: 18000, usedPercent: 66, resetAt: null, scope: null },
            {
              id: 'weekly-example-deep',
              kind: 'weekly',
              lengthSec: 604800,
              usedPercent: 12,
              resetAt: new Date(Date.now() + 3_600_000).toISOString(),
              scope: { model: 'Example Deep', models: ['example-deep'] },
            },
          ],
        }),
      }),
    }),
  );
  return { decision, routed, row: readRows().at(-1) };
}
test('done never pairs a window with a different subscription', async () => {
  const { row } = await closeRoutedWorker(true);
  assert.deepEqual(
    row.windows.map((w) => w.usedPercentAtEnd),
    [null, null],
  );
});
test('done measures the actual resolver tuple against both original windows', async () => {
  const { decision, routed, row } = await closeRoutedWorker();
  assert.equal(validate(row), true, ajv.errorsText(validate.errors));
  assert.equal(row.tuple, routed.tupleId);
  assert.equal(row.tuple, decision.chosen.tupleId);
  assert.ok(!Object.hasOwn(row, 'strategy') && !Object.hasOwn(row, 'strategySource'));
  assert.equal(validate({ ...row, strategy: 'balance', strategySource: 'overlay:workspace' }), true);
  assert.deepEqual(JSON.parse(row.tuple), [row.harness, row.model, row.effort]);
  assert.equal(row.harness, routed.harness);
  assert.equal(row.model, routed.model);

  assert.equal(row.windows.length, routed.windows.length);
  assert.ok(
    routed.windows.every((w) =>
      row.windows.some((r) => r.id === w.id && r.kind === w.kind && r.usedPercentAtSpawn === w.usedPercent),
    ),
  );

  const session = row.windows.find((w) => w.id === 'session');
  const weekly = row.windows.find((w) => w.id === 'weekly-example-deep');
  assert.equal(session.usedPercentAtSpawn, 40);
  assert.equal(session.usedPercentAtEnd, 66);
  assert.equal(session.usedPercentAtEnd - session.usedPercentAtSpawn, 26);

  assert.equal(weekly.usedPercentAtSpawn, 12);
  assert.equal(weekly.usedPercentAtEnd, 12);
  assert.ok(weekly.scope.models.includes('example-deep'));
});

test('one invalid participant address preserves the valid throughput row', async () => {
  const badAddressSandbox = makeSandbox('promptobus-telemetry-invalid-');
  writeHostConfig(badAddressSandbox);
  const badAddressHome = path.join(badAddressSandbox, '.promptobus');
  const badAddressHost = hostOf(badAddressSandbox);
  const badAddressTask = 'telemetriya-invalid-t20260906-100000';
  const badAddressMeta = store.createTask(badAddressHome, {
    id: badAddressTask,
    title: 'an invalid address',
    owner: null,
  });
  badAddressMeta.participants.push(
    store.participantRecord('worker:good', {
      harness: 'claude',
      model: 'claude-opus',
      started: T1,
    }),
  );
  badAddressMeta.participants.push({
    id: 'worker-bad',
    role: 'worker',
    harness: 'claude',
    mode: 'attached',
    sessionRef: null,
    capabilities: null,
    metadata: { address: 'not-an-address', model: 'claude-opus', started: T1 },
  });
  writeFileSync(store.taskFile(badAddressHome, badAddressTask), JSON.stringify(badAddressMeta, null, 2) + '\n');
  store.sendMessage(badAddressHome, badAddressTask, {
    from: 'orchestrator',
    to: 'worker:good',
    type: 'task',
    body: 'canonical timing fixture',
  });
  telemetry.appendThroughputObservation(badAddressHome, badAddressTask, 'worker:good', { output_tokens: 42 });
  await capture(async () => close(badAddressSandbox, { task: badAddressTask, snapshot: noSessions }));
  const badAddressFile = telemetry.telemetryFileOf(badAddressHost);
  const badAddressRows = readRows(badAddressFile).filter((row) => row.task === telemetry.taskHash(badAddressTask));
  const goodAddressRow = badAddressRows.find(
    (row) => row.model === 'claude-opus' && row.throughput?.outputTokens === 42,
  );
  assert.equal(badAddressRows.length, 2);
  assert.equal(goodAddressRow?.throughput?.outputTokens, 42);
});

test('each duration ends at its own result despite a shared close', () => {
  const SB = makeSandbox('promptobus-telemetry-end-stamp-');
  writeHostConfig(SB);
  const HOME = path.join(SB, '.promptobus');
  const HOST = hostOf(SB);
  const TASK = 'telemetriya-sobstvennyy-konets-t20260906-140000';
  const WORKER56_START = ago(120);
  const REVIEWER56_START = ago(105);
  const WORKER56_RESULT = ago(45);
  const REVIEWER56_RESULT = ago(15);
  store.createTask(HOME, { id: TASK, title: 'the participant’s own end', owner: null });
  for (const [address, model, started] of [
    ['worker:stamp', 'claude-opus', WORKER56_START],
    ['reviewer:stamp', 'claude-opus', REVIEWER56_START],
  ]) {
    registerManaged(HOME, TASK, address, {
      harness: 'claude',
      sessionRef: `sess-${address.split(':')[1]}`,
      model,
      started,
    });
  }
  const setResultStamp = (address, stamp) => {
    const sent = store.sendMessage(HOME, TASK, {
      from: address,
      to: 'orchestrator',
      type: 'result',
      body: `${address} finished`,
    });
    const file = path.join(store.taskDir(HOME, TASK), 'messages', `${sent.message.id}.json`);
    const message = readJson(file);
    message.ts = stamp;
    writeFileSync(file, `${JSON.stringify(message, null, 2)}\n`);
  };
  setResultStamp('worker:stamp', WORKER56_RESULT);
  setResultStamp('reviewer:stamp', REVIEWER56_RESULT);
  const endStampRows = telemetry.telemetryRecords(HOST, HOME, store.readTask(HOME, TASK), { at: NOW });
  const worker = endStampRows.find((row) => row.role === 'worker');
  const reviewer = endStampRows.find((row) => row.role === 'reviewer');
  assert.equal(worker?.lastResultAt, WORKER56_RESULT);
  assert.equal(reviewer?.lastResultAt, REVIEWER56_RESULT);
  assert.equal(worker?.endedAt, WORKER56_RESULT);
  assert.equal(reviewer?.endedAt, REVIEWER56_RESULT);
  assert.equal(worker?.recordedAt, reviewer?.recordedAt);
  assert.equal(worker?.durationSec, 75 * 60);
  assert.equal(reviewer?.durationSec, 90 * 60);
});
function timedTask(prefix, TASK, title) {
  const SB = makeSandbox(prefix);
  writeHostConfig(SB);
  const HOME = path.join(SB, '.promptobus');
  const HOST = hostOf(SB);
  const CLOSE = Date.now();
  const stamp = (offset) => new Date(CLOSE + offset).toISOString();
  store.createTask(HOME, { id: TASK, title, owner: null });
  function deliver(address, offset, body = 'timing ' + address) {
    const sent = store.sendMessage(HOME, TASK, { from: 'orchestrator', to: address, type: 'task', body });
    const file = path.join(store.taskDir(HOME, TASK), 'messages', sent.message.id + '.json');
    writeFileSync(file, JSON.stringify({ ...readJson(file), ts: stamp(offset) }, null, 2) + '\n');
  }
  return { HOME, HOST, TASK, CLOSE, stamp, deliver };
}

function mailboxFixture() {
  const { HOME, HOST, TASK, CLOSE, stamp, deliver } = timedTask(
    'promptobus-telemetry-summary-',
    'telemetriya-summary-t20260906-150000',
    'telemetry summary',
  );
  registerManaged(HOME, TASK, 'worker:timed', {
    harness: 'claude',
    sessionRef: 'sess-timed',
    model: 'claude-opus',
    started: stamp(-100000),
    routing: {
      strategy: 'balance',
      tupleId: 'claude.opus.high',
      windows: [{ id: 'session', kind: 'session', usedPercent: 10, scope: null }],
    },
  });
  registerManaged(HOME, TASK, 'reviewer:timed', {
    harness: 'cursor',
    sessionRef: 'sess-reviewer-timed',
    model: 'cursor-model',
    started: stamp(-200000),
  });
  deliver('worker:timed', -40000, 'timed delivery fixture');
  store.sendMessage(HOME, TASK, {
    from: 'worker:timed',
    to: 'orchestrator',
    type: 'status',
    body: 'timed status',
  });
  writeFileSync(
    store.wardenLogFile(HOME, TASK),
    [
      stamp(-30000) + ' notification worker:timed: unread 1, knock 1',
      stamp(0) + ' delivered worker:timed: mailbox was taken (had 1, knocks 1)',
    ].join('\n') + '\n',
  );
  store.writeHealth(HOME, TASK, {
    'worker:timed': {
      unread: 0,
      since: null,
      knockedAt: null,
      deliveredAt: stamp(0),
      knocks: 0,
    },
    'reviewer:timed': {
      unread: 0,
      since: null,
      knockedAt: stamp(-60000),
      deliveredAt: stamp(0),
      knocks: 1,
    },
  });
  seedCache({ cacheFile: HOST.routingPaths().cacheFile, usedPercent: 20 });
  return { HOME, HOST, TASK, CLOSE, stamp };
}

test('mailbox timing, quota and bottleneck survive pruning the source journal', () => {
  const { HOME, HOST, TASK, CLOSE, stamp } = mailboxFixture();
  const written = telemetry.appendTelemetry(HOST, HOME, store.readTask(HOME, TASK), { at: CLOSE });
  const rows = readRows(written.file);
  const timed = rows.find((row) => row.role === 'worker' && row.task === telemetry.taskHash(TASK));
  const reviewer = rows.find((row) => row.role === 'reviewer' && row.task === telemetry.taskHash(TASK));
  assert.equal(written.written, 2);
  assert.equal(timed?.idleSec, 30);
  assert.equal(timed?.idleSamples, 1);
  assert.equal(timed?.deliveryLatencySec, 40);
  assert.equal(timed?.deliverySamples, 1);

  assert.equal(timed?.windows?.[0]?.usedPercentAtEnd, 20);

  const summaryStats = publicTelemetry.telemetryStats(HOST);
  const summary = summaryStats?.summary?.find((run) => run.task === telemetry.taskHash(TASK));
  assert.equal(summary?.roles?.worker?.records, 1);
  assert.equal(summary.roles.worker.wallClockSec, 100);
  assert.equal(summary.roles.worker.quotaCostPercent, null);
  assert.equal(summary.roles.worker.quotaCostState, 'ambiguous');
  assert.equal(summary.roles.worker.idleSec, 30);
  assert.equal(summary.roles.worker.deliveryLatencySec, 40);
  assert.equal(summary.roles.worker.busMessages, 1);
  assert.equal(summary.roles.reviewer.quotaCostPercent, null);
  assert.equal(summary.roles.reviewer.quotaCostState, 'unavailable');

  assert.equal(summary?.bottleneckRole, 'reviewer');
  assert.equal(reviewer?.durationSec, 200);
  assert.equal(reviewer?.idleSec, null);
  assert.equal(reviewer?.deliveryLatencySec, null);

  store.writeHealth(HOME, TASK, {
    'worker:timed': {
      unread: 1,
      since: stamp(-20000),
      knockedAt: null,
      deliveredAt: stamp(0),
      knocks: 1,
    },
  });
  const reopenedRows = telemetry.telemetryRecords(HOST, HOME, store.readTask(HOME, TASK), {
    at: CLOSE,
  });
  const reopenedTimed = reopenedRows.find((row) => row.role === 'worker');
  assert.equal(reopenedTimed?.idleSec, 50);
  assert.equal(reopenedTimed?.idleSamples, 2);

  const beforePrune = JSON.stringify(summaryStats?.summary);
  rmSync(store.taskDir(HOME, TASK), { recursive: true, force: true });
  const afterPruneStats = publicTelemetry.telemetryStats(HOST);
  assert.equal(beforePrune, JSON.stringify(afterPruneStats?.summary));
});

const sessionWindow = { id: 'session', kind: 'session', usedPercentAtSpawn: 10, usedPercentAtEnd: 20 };
const weeklyWindow = { ...sessionWindow, id: 'weekly', kind: 'weekly', scope: null };
const quotaRow = (task, window, role = 'worker', harness = 'claude') => ({
  task,
  role,
  harness,
  windows: window === undefined ? [] : [window],
});

test('overlapping windows remain run-wide evidence with per-role coverage', () => {
  const task = 'quota-overlap';
  const shared = { ...sessionWindow, scope: null };
  const [run] = publicTelemetry.telemetrySummary([
    quotaRow(task, shared),
    quotaRow(task, shared, 'reviewer'),
    quotaRow(task, undefined, 'reviewer'),
    quotaRow(task, { ...shared, usedPercentAtEnd: null }, 'approver'),
    quotaRow(task, { ...weeklyWindow, usedPercentAtSpawn: 30, usedPercentAtEnd: 40 }, 'worker', 'cursor'),
  ]);
  assert.equal(run.task, task);
  const claude = run.quotaEvidence.find((e) => e.harness === 'claude');
  assert.partialDeepStrictEqual(claude, { deltaPercent: 10, state: 'ambiguous' });
  assert.partialDeepStrictEqual(
    run.quotaEvidence.find((e) => e.harness === 'cursor'),
    { deltaPercent: 10, state: 'measured' },
  );
  for (const [role, records, measuredRecords, unavailableRecords, quotaCostState] of [
    ['worker', 1, 1, 0, 'ambiguous'],
    ['reviewer', 2, 1, 1, 'ambiguous'],
    ['approver', 1, 0, 1, 'unavailable'],
  ]) {
    assert.partialDeepStrictEqual(run.roles[role], { quotaCostPercent: null, quotaCostState }, role);
    assert.partialDeepStrictEqual(
      claude.coverage.find((row) => row.role === role),
      { records, measuredRecords, unavailableRecords },
      role,
    );
  }
});

test('malformed or unscoped windows never count as account-wide measurements', () => {
  const invalid = {
    missing: sessionWindow,
    invalid: { ...sessionWindow, scope: { pool: 'unknown' } },
    duplicate: { ...weeklyWindow, scope: { model: 'Example Deep', models: ['example-deep', 'example-deep'] } },
    empty: null,
    kind: { ...weeklyWindow, kind: 'quarterly' },
    low: { ...weeklyWindow, usedPercentAtSpawn: -10, usedPercentAtEnd: 10 },
    high: { ...weeklyWindow, usedPercentAtSpawn: 110, usedPercentAtEnd: 120 },
    extra: { ...weeklyWindow, extra: true },
    array: ['not-a-window'],
  };
  const runs = publicTelemetry.telemetrySummary(Object.entries(invalid).map(([id, w]) => quotaRow(id, w)));
  assert.deepEqual(runs.map((r) => r.task).sort(), Object.keys(invalid).sort());
  for (const run of runs) {
    assert.deepEqual(run.quotaEvidence, [], run.task);
    assert.equal(run.roles.worker.quotaCostState, 'unavailable', run.task);
  }
});

test('scope canonicalization unifies reversed keys and model order', () => {
  const scope = { model: 'Example Deep', models: ['example-deep', 'example-quick'] };
  const reversed = { models: ['example-quick', 'example-deep'], model: 'Example Deep' };
  const [run] = publicTelemetry.telemetrySummary([
    quotaRow('scope', { ...weeklyWindow, scope }),
    quotaRow('scope', { ...weeklyWindow, scope: reversed }, 'reviewer'),
  ]);
  assert.equal(run.task, 'scope');
  assert.equal(run.quotaEvidence.length, 1);
  assert.equal(run.quotaEvidence[0].state, 'ambiguous');
  assert.equal(JSON.stringify(run.quotaEvidence[0].scope), JSON.stringify(scope));
  for (const role of ['worker', 'reviewer']) assert.equal(run.roles[role].quotaCostState, 'ambiguous');
});

test('partial timing prevents choosing a bottleneck', () => {
  const partialInput = [
    { task: 'partial-summary-205', role: 'worker', durationSec: 100, idleSec: 30, deliveryLatencySec: 5 },
    { task: 'partial-summary-205', role: 'worker', durationSec: null, idleSec: null, deliveryLatencySec: null },
    { task: 'partial-summary-205', role: 'reviewer', durationSec: 200, idleSec: 40, deliveryLatencySec: 7 },
  ];
  const partialRows = publicTelemetry.telemetrySummary(partialInput);
  const partialRun = partialRows.find((run) => run.task === 'partial-summary-205');
  assert.ok(
    [
      partialRun?.roles?.worker?.wallClockSec === null,
      partialRun?.roles?.worker?.idleSec === null,
      partialRun?.roles?.worker?.deliveryLatencySec === null,
      partialRun?.roles?.reviewer?.wallClockSec === 200,
      partialRun?.roles?.reviewer?.idleSec === 40,
      partialRun?.bottleneckRole === null,
    ].every(Boolean),
  );
});

test('a relift retains prior samples while a rebound starts at the generation boundary', () => {
  // A same-harness re-lift moves `started` past samples that still belong to the open row.
  // A re-bound open row starts at the previous generation's `until`, as its round counts do.
  const { HOME, HOST, TASK, CLOSE, stamp, deliver } = timedTask(
    'promptobus-telemetry-relift-timing-',
    'telemetriya-relift-t20260925-171200',
    'repeat lift timings',
  );
  registerManaged(HOME, TASK, 'reviewer:relift', {
    harness: 'claude',
    sessionRef: 'sess-relift',
    model: 'sonnet',
    started: stamp(-10000),
  });
  registerManaged(HOME, TASK, 'reviewer:rebound', {
    harness: 'claude',
    sessionRef: 'sess-rebound',
    model: 'haiku',
    started: stamp(-10000),
    harnessHistory: [
      {
        harness: 'codex',
        model: 'gpt-5.4',
        from: stamp(-120000),
        until: stamp(-50000),
      },
    ],
  });
  deliver('reviewer:relift', -30000);
  deliver('reviewer:rebound', -80000);
  deliver('reviewer:rebound', -30000);
  writeFileSync(
    store.wardenLogFile(HOME, TASK),
    [
      `${stamp(-40000)} notification reviewer:relift: unread 1, knock 1`,
      `${stamp(-20000)} delivered reviewer:relift: mailbox was taken (had 1, knocks 1)`,
      `${stamp(-90000)} notification reviewer:rebound: unread 1, knock 1`,
      `${stamp(-70000)} delivered reviewer:rebound: mailbox was taken (had 1, knocks 1)`,
      `${stamp(-40000)} notification reviewer:rebound: unread 1, knock 1`,
      `${stamp(-20000)} delivered reviewer:rebound: mailbox was taken (had 1, knocks 1)`,
    ].join('\n') + '\n',
  );
  const rows = telemetry.telemetryRecords(HOST, HOME, store.readTask(HOME, TASK), { at: CLOSE });
  const relift = rows.find((row) => row.model === 'sonnet');
  const reboundOpen = rows.find((row) => row.model === 'haiku');
  assert.ok(Date.parse(relift?.spawnedAt ?? '') > Date.parse(stamp(-40000)));
  assert.equal(relift?.idleSamples, 1);
  assert.equal(relift?.idleSec, 20);
  assert.equal(relift?.deliverySamples, 1);
  assert.equal(relift?.deliveryLatencySec, 10);

  assert.ok(Date.parse(reboundOpen?.spawnedAt ?? '') > Date.parse(stamp(-20000)));
  assert.equal(reboundOpen?.idleSamples, 1);
  assert.equal(reboundOpen?.deliverySamples, 1);
});
