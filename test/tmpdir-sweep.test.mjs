import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { suiteSources } from './discovery.mjs';
import { listenTestSocket, makeSandbox, makeSockDir } from './sandbox.mjs';
import { SUITE_PREFIXES, sweepTestSandboxes, sweepTestSockets } from './tmpdir-sweep.mjs';
import { LIVE_SERVICE_PREFIXES, SERVICE_TEST_PREFIXES, makeServiceTestDirectory } from './service-test-directory.mjs';
import {
  KEEP_RUNS,
  RUN_OWNER_FILE,
  SOCK_PREFIXES,
  runOwnerIsLive,
  socketDirIsLive,
  sweepPreviousRuns,
  sweptLine,
} from '../scripts/canary-runs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();

// A non-empty directory with a file inside: the sweep removes it
// whole, and a non-empty directory is what it actually meets.
function plant(dir, name, ageMs) {
  const box = path.join(dir, name);
  mkdirSync(box, { recursive: true });
  writeFileSync(path.join(box, 'run.md'), `# ${name}\n`);
  const at = new Date(NOW - ageMs);
  utimesSync(box, at, at);
  return box;
}
const listOf = (dir) => readdirSync(dir).sort();

const GATES_PREFIX = 'promptobus-release-gates-';
const TMP = makeSandbox('promptobus-sweep-tmp-');
for (const [name, age] of [
  ['keep-2h', 2 * HOUR],
  ['keep-3h', 3 * HOUR],
  ['keep-4h', 4 * HOUR],
  ['gone-5h', 5 * HOUR],
  ['gone-3d', 3 * DAY],
])
  plant(TMP, `${GATES_PREFIX}${name}`, age);
// Current gates-run directory: by mtime it is the newest, but the
// sweep does not count it at all.
const CURRENT = plant(TMP, `${GATES_PREFIX}current`, 0);
// A canary directory in the same `$TMPDIR`: a different prefix — not
// the gates sweep's business.
const CANARY = plant(TMP, 'promptobus-canary-abc123', 3 * DAY);

const sweptGates = sweepPreviousRuns(TMP, { prefix: GATES_PREFIX, current: CURRENT });

await test(`the gates sweep keeps ${KEEP_RUNS} newest run directories and its own current`, () =>
  assert.ok(
    listOf(TMP).join(',') ===
      [
        'promptobus-canary-abc123',
        `${GATES_PREFIX}current`,
        `${GATES_PREFIX}keep-2h`,
        `${GATES_PREFIX}keep-3h`,
        `${GATES_PREFIX}keep-4h`,
      ].join(','),
    `left: ${listOf(TMP).join(', ')}`,
  ));

await test('the oldest gates directories were swept, and the swept are returned as a list', () =>
  assert.ok(
    sweptGates.join(',') === [`${GATES_PREFIX}gone-5h`, `${GATES_PREFIX}gone-3d`].join(','),
    `swept: ${sweptGates.join(', ') || 'none'}`,
  ));

await test('the current gates-run directory the sweep does not touch', () =>
  assert.ok(existsSync(CURRENT) && !sweptGates.includes(path.basename(CURRENT)), CURRENT));

await test('a canary directory the gates sweep does not touch', () =>
  assert.ok(existsSync(CANARY) && !sweptGates.includes(path.basename(CANARY)), CANARY));

await test('an empty sweep summary names both thresholds, and at keep = 0 — only age', () =>
  assert.ok(
    /nothing to sweep: everything is within 3 kept or younger than 60 minutes/.test(sweptLine('a', [], { keep: 3 })) &&
      /nothing to sweep: everything is younger than 60 minutes/.test(sweptLine('b', [], { keep: 0 })) &&
      !/kept/.test(sweptLine('b', [], { keep: 0 })),
    `${sweptLine('a', [], { keep: 3 })} · ${sweptLine('b', [], { keep: 0 })}`,
  ));

const BOXES = makeSandbox('promptobus-sweep-tmp-');
const OLD = [
  'promptobus-telemetry-old',
  'promptobus-promptobus spawn-old',
  'promptobus-ambient-old',
  'promptobus-cursor-wake-old',
  'promptobus-test-run-old',
  'promptobus-test-canary-abort-runs-old',
  'promptobus-store-old',
];
for (const name of OLD) plant(BOXES, name, 3 * DAY);
// Young: a neighbouring file's own sandbox and the run directory of
// a parallel `npm test`.
const FRESH = ['promptobus-sync-fresh', 'promptobus-test-run-fresh'];
for (const name of FRESH) plant(BOXES, name, 5 * MIN);
const FOREIGN = [
  'promptobus-canary-old',
  'promptobus-release-gates-old',
  'promptobus-live-e2e-old',
  'promptobus-live-cursor-logs-42',
  'agents-review-old',
  'promptobus-testimonial-old',
];
for (const name of FOREIGN) plant(BOXES, name, 3 * DAY);
const LEGACY = [
  'pb-digest-',
  'pb-acquisition-',
  'pb-owner-proof-',
  'pb-native-fifo-',
  'pb-checkpoint-',
  'canary-abort-fixture-',
  'canary-abort-runs-',
  'codex-capture-contract-',
  'review-reuse-',
  'promptobus-canonical-skills-',
  'promptobus-integration-preflight-',
  'promptobus-observe-',
  'promptobus-request-',
].map((prefix) => `${prefix}outside`);
for (const name of LEGACY) plant(BOXES, name, 3 * DAY);
// Directory of THIS run: old by mtime, but the runner itself created
// it — the sweep does not count it.
const RUN_TMP = plant(BOXES, 'promptobus-test-run-current', 3 * DAY);
const LIVE_RUN = plant(BOXES, 'promptobus-test-run-live', 3 * DAY);
writeFileSync(path.join(LIVE_RUN, RUN_OWNER_FILE), `${JSON.stringify({ pid: process.pid, path: LIVE_RUN })}\n`);
for (const holder of [
  'codex-holder-1',
  'codex-holder-2',
  'codex-holder-3',
  'codex-holder-4',
  'claude-reviewer-1',
  'claude-reviewer-2',
]) {
  mkdirSync(path.join(LIVE_RUN, holder), { recursive: true });
  writeFileSync(path.join(LIVE_RUN, holder, 'live'), 'held\n');
}
utimesSync(LIVE_RUN, new Date(NOW - 3 * DAY), new Date(NOW - 3 * DAY));

const heldRuns = [];
const swept = sweepTestSandboxes(BOXES, { current: RUN_TMP, isLive: runOwnerIsLive, held: heldRuns });

await test('suite sandboxes older than the cut-off were swept — all own prefixes, including a space in the name', () =>
  assert.ok(swept.join(',') === [...OLD].sort().join(','), `swept: ${swept.join(', ') || 'none'}`));

await test('a fresh sandbox is not swept — the age cut-off holds it, not the count', () =>
  assert.ok(
    FRESH.every((n) => existsSync(path.join(BOXES, n))),
    `left: ${listOf(BOXES).join(', ')}`,
  ));

await test('directories of foreign prefixes the suite sweep does not touch', () =>
  assert.ok(
    FOREIGN.every((n) => existsSync(path.join(BOXES, n))),
    `swept: ${swept.join(', ') || 'none'}`,
  ));

const legacyChanges = LEGACY.filter((name) => {
  const file = path.join(BOXES, name, 'run.md');
  return !existsSync(file) || readFileSync(file, 'utf8') !== `# ${name}\n`;
});
await test('old directories with former fixture prefixes keep their contents', () =>
  assert.ok(legacyChanges.length === 0, `changed: ${legacyChanges.join(', ') || 'none'}`));

await test('the current run directory is not swept, even though it is old', () =>
  assert.ok(existsSync(RUN_TMP) && !swept.includes(path.basename(RUN_TMP)), RUN_TMP));

await test('a live neighbouring run keeps its owner tree and all six live holders', () =>
  assert.ok(
    existsSync(LIVE_RUN) &&
      [
        'codex-holder-1',
        'codex-holder-2',
        'codex-holder-3',
        'codex-holder-4',
        'claude-reviewer-1',
        'claude-reviewer-2',
      ].every((holder) => existsSync(path.join(LIVE_RUN, holder))) &&
      heldRuns.join(',') === path.basename(LIVE_RUN),
    `held: ${heldRuns.join(', ') || 'none'}`,
  ));

await test('a second pass has nothing to sweep — the remainder is not touched', () =>
  assert.ok(
    sweepTestSandboxes(BOXES, { current: RUN_TMP, isLive: runOwnerIsLive }).length === 0 &&
      listOf(BOXES).length === FRESH.length + FOREIGN.length + LEGACY.length + 2,
    listOf(BOXES).join(', '),
  ));

const OWNER_FIXTURE = mkdtempSync(path.join(os.tmpdir(), 'promptobus-sweep-owner-'));
const DEAD_OWNER = plant(OWNER_FIXTURE, 'dead', 3 * DAY);
writeFileSync(path.join(DEAD_OWNER, RUN_OWNER_FILE), `${JSON.stringify({ pid: 2147483647, path: DEAD_OWNER })}\n`);
const MISMATCH_OWNER = plant(OWNER_FIXTURE, 'mismatch', 3 * DAY);
const MISMATCH_TARGET = plant(OWNER_FIXTURE, 'other', 3 * DAY);
writeFileSync(
  path.join(MISMATCH_OWNER, RUN_OWNER_FILE),
  `${JSON.stringify({ pid: process.pid, path: MISMATCH_TARGET })}\n`,
);
await test('a dead owner pid is not live', () => assert.ok(!runOwnerIsLive(DEAD_OWNER), DEAD_OWNER));
await test('an owner path mismatch is not live', () => assert.ok(!runOwnerIsLive(MISMATCH_OWNER), MISMATCH_TARGET));
rmSync(OWNER_FIXTURE, { recursive: true, force: true });

const LIVE_FIXTURE = makeSandbox('promptobus-sweep-live-');
const LIVE_PREFIX = SOCK_PREFIXES[0];
const LIVE_NEIGHBOUR = plant(LIVE_FIXTURE, `${LIVE_PREFIX}live-neighbour`, 3 * DAY);
const CURRENT_SOCKET_RUN = plant(LIVE_FIXTURE, `${LIVE_PREFIX}current`, 3 * DAY);
const STALE_SOCKET_RUN = plant(LIVE_FIXTURE, `${LIVE_PREFIX}stale`, 3 * DAY);
const heldLive = [];
const sweptWithLiveness = sweepTestSockets(LIVE_FIXTURE, {
  current: CURRENT_SOCKET_RUN,
  isLive: (dir) => dir === LIVE_NEIGHBOUR,
  held: heldLive,
});

await test('liveness evidence preserves a live neighbouring socket directory', () =>
  assert.ok(
    existsSync(LIVE_NEIGHBOUR) &&
      existsSync(CURRENT_SOCKET_RUN) &&
      !existsSync(STALE_SOCKET_RUN) &&
      sweptWithLiveness.join(',') === path.basename(STALE_SOCKET_RUN) &&
      heldLive.join(',') === path.basename(LIVE_NEIGHBOUR),
    `swept: ${sweptWithLiveness.join(', ') || 'none'} · held: ${heldLive.join(', ') || 'none'}`,
  ));

const fakeListenError = (code) => {
  const server = new EventEmitter();
  server.listen = () =>
    queueMicrotask(() => {
      const error = Object.assign(new Error(`listen ${code}: probe`), { code, syscall: 'listen' });
      server.emit('error', error);
    });
  return server;
};
const permissionRefusals = await Promise.all(
  ['EACCES', 'EPERM'].map((code) => listenTestSocket(fakeListenError(code), 'ignored')),
);
await test('the socket skip primitive recognizes only measured permission refusals', () =>
  assert.ok(
    permissionRefusals.every((result) => result.ok === false && /listen E(?:ACCES|PERM)/.test(result.reason)),
    JSON.stringify(permissionRefusals),
  ));
let ordinaryBindError = null;
try {
  await listenTestSocket(fakeListenError('EINVAL'), 'ignored');
} catch (error) {
  ordinaryBindError = error;
}
await test('the socket skip primitive rejects a non-permission listen error', () =>
  assert.ok(ordinaryBindError?.code === 'EINVAL', ordinaryBindError?.message ?? '(no error)'));

if (process.platform !== 'win32') {
  const socketFixture = makeSockDir('a2s-');
  const server = net.createServer();
  const plain = path.join(socketFixture.dir, 'plain');
  const empty = path.join(socketFixture.dir, 'empty');
  const live = path.join(socketFixture.dir, 'a2s-live');
  const liveSocket = path.join(live, 'live.sock');
  const stale = plant(socketFixture.dir, 'a2s-stale', 3 * DAY);
  mkdirSync(plain);
  mkdirSync(empty);
  mkdirSync(live);
  writeFileSync(path.join(plain, 'plain.sock'), 'not a socket\n');
  await test('a plain .sock file is not a live socket', () => assert.ok(!socketDirIsLive(plain), plain));
  await test('an empty socket directory is not live', () => assert.ok(!socketDirIsLive(empty), empty));
  let listening = false;
  let probeError = null;
  try {
    const bound = await listenTestSocket(server, liveSocket);
    if (!bound.ok) {
      await test('default liveness checks require a local Unix socket', { skip: bound.reason }, () => {});
    } else {
      listening = true;
      const old = new Date(NOW - 3 * DAY);
      utimesSync(live, old, old);
      const held = [];
      const swept = sweepTestSockets(socketFixture.dir, { now: NOW, held });
      await test('the default socket sweep holds an old live listener and removes its stale neighbor', () =>
        assert.ok(
          existsSync(liveSocket) &&
            !existsSync(stale) &&
            held.join(',') === 'a2s-live' &&
            swept.join(',') === 'a2s-stale',
          JSON.stringify({ held, swept }),
        ));
    }
  } catch (error) {
    probeError = error;
    await test('the socket probe fixture starts', () => assert.ok(false, error?.message ?? String(error)));
  } finally {
    if (listening) await new Promise((resolve) => server.close(resolve));
    rmSync(socketFixture.dir, { recursive: true, force: true });
  }
  if (probeError) console.error(`socket probe fixture: ${probeError.message ?? probeError}`);
} else {
  await test('the default socket probe is fail-closed on win32', () =>
    assert.ok(socketDirIsLive('missing') === true, 'not held'));
}

// Source check: importing [run.mjs](run.mjs) would start the whole suite.
const runSrc = readFileSync(path.join(here, 'run.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
await test('the runner sweeps sandboxes with an owner check and sockets in both roots', () =>
  assert.ok(
    /sweepTestSandboxes\(os\.tmpdir\(\),[\s\S]*?current:\s*RUN_TMP[\s\S]*?isLive:\s*runOwnerIsLive/.test(runSrc) &&
      /new Set\(\[realpathSync\('\/tmp'\), realpathSync\(os\.tmpdir\(\)\)\]\)/.test(runSrc) &&
      /flatMap\(\s*\(?parent\)?\s*=>\s*sweepTestSockets\(parent,/.test(runSrc),
    `import: ${/from '.\/tmpdir-sweep.mjs'/.test(runSrc)} · sandboxes: ${/sweepTestSandboxes\(/.test(runSrc)} · sockets: ${/sweepTestSockets\(/.test(runSrc)}`,
  ));

// Live scripts refuse an import. Read their source, and keep their cleanup
// checks next to the suite sentinel so a new prefix cannot hide from every sweep.
const scriptsDir = path.join(here, '..', 'scripts');
const sourceOf = (name) => readFileSync(path.join(scriptsDir, name), 'utf8');
const mixedSrc = sourceOf('live-mixed.mjs');
const cursorSrc = sourceOf('live-cursor.mjs');
const codexSrc = sourceOf('live-codex.mjs');
const e2eSrc = sourceOf('live-e2e.mjs');
const canarySrc = sourceOf('live-canary.mjs');
const LIVE_PREFIXES = [
  'promptobus-live-codex-',
  'promptobus-live-cursor-',
  'promptobus-live-e2e-',
  'promptobus-live-mixed-',
];

await test('live-canary narrates only current checks and keeps its whole-run home snapshot', () =>
  assert.ok(
    !/\bsync\b|\bdoctor\b/.test(canarySrc) &&
      !/release-gates\.mjs|base\.js/.test(canarySrc) &&
      !/homeAfterSync|syncDiff/.test(canarySrc) &&
      /homeBefore/.test(canarySrc) &&
      /homeAfterRun/.test(canarySrc),
    'live-canary still names a removed command/file or its redundant intermediate snapshot',
  ));

// An options object may follow RUN_PREFIX (the awaited abort cleanup opts its sandbox out of
// the sandbox helper's signal cleanup); anything else is not a sandbox this list can sweep.
const ownSweep = (src, prefix) =>
  new RegExp(`const RUN_PREFIX = ['"]${prefix}['"]`).test(src) &&
  /const SB = makeSandbox\(RUN_PREFIX(?:, \{[^}]*\})?\);\s*markRunOwner\(SB\);/.test(src) &&
  /sweepLiveRuns\((?:os\.)?tmpdir\(\), \{ prefix: RUN_PREFIX, current: SB \}\)/.test(src);
await test('live-codex sweeps old sandbox directories with its own prefix', () =>
  assert.ok(ownSweep(codexSrc, 'promptobus-live-codex-'), 'live-codex has no sweep for its sandbox prefix'));
await test('live-e2e sweeps old sandbox directories with its own prefix', () =>
  assert.ok(
    /const RUN_PREFIX = ['"]promptobus-live-e2e-['"]/.test(e2eSrc) &&
      /mkdtempSync\(path\.join\(os\.tmpdir\(\), RUN_PREFIX\)\)/.test(e2eSrc) &&
      /sweepPreviousRuns\(os\.tmpdir\(\), \{\s*prefix: RUN_PREFIX,\s*current: SB/.test(e2eSrc) &&
      /isLive: priorRunIsLive,\s*held: refusedRuns/.test(e2eSrc),
    'live-e2e has no sweep for its sandbox prefix',
  ));
await test('live-cursor sweeps old sandbox directories with its own prefix', () =>
  assert.ok(ownSweep(cursorSrc, 'promptobus-live-cursor-run-'), 'live-cursor has no sweep for its sandbox prefix'));
await test('live-mixed sweeps old sandbox directories with its own prefix', () =>
  assert.ok(ownSweep(mixedSrc, 'promptobus-live-mixed-run-'), 'live-mixed has no sweep for its sandbox prefix'));

const refusedSweep = (src) =>
  /const refused\w*\s*=\s*\[\]/.test(src) &&
  /sweepPreviousRuns\([\s\S]*?refused:\s*refused\w*/.test(src) &&
  /sweep refused/.test(src);
await test('live-mixed reports refused log sweeps', () =>
  assert.ok(refusedSweep(mixedSrc), 'live-mixed drops refused names'));
await test('live-cursor reports refused log sweeps', () =>
  assert.ok(refusedSweep(cursorSrc), 'live-cursor drops refused names'));

if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  const LOCKED = makeSandbox('promptobus-sweep-tmp-');
  const stuck = plant(LOCKED, 'promptobus-telemetry-locked', 3 * DAY);
  const lock = path.join(stuck, 'lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(path.join(lock, 'held'), 'held\n');
  chmodSync(lock, 0o555);
  const aged = new Date(NOW - 3 * DAY);
  utimesSync(stuck, aged, aged);
  const doomed = plant(LOCKED, 'promptobus-telemetry-doomed', 2 * DAY);

  let threw = null;
  let sweptLocked = [];
  const refused = [];
  try {
    sweptLocked = sweepTestSandboxes(LOCKED, { refused });
  } catch (e) {
    threw = e;
  }
  chmodSync(lock, 0o755);

  await test('a sweep refusal the sweep swallows — the suite does not fail from it', () =>
    assert.ok(threw === null, `threw: ${threw?.message ?? '—'}`));

  await test('a refusal does not take the name of a swept neighbour — the list names it', () =>
    assert.ok(
      sweptLocked.join(',') === 'promptobus-telemetry-doomed' && !existsSync(doomed),
      `swept: ${sweptLocked.join(', ') || 'none'}`,
    ));

  await test('the unyielding directory is named in a separate list and stayed in place', () =>
    assert.ok(
      refused.join(',') === 'promptobus-telemetry-locked' && existsSync(stuck),
      `refused: ${refused.join(', ') || 'none'} · ${existsSync(stuck)}`,
    ));
}

const declared = [];
const runPrefixes = [];
const undeclaredRun = [];
const relative = [];
let literalArgs = 0;
// The walk also refuses a `mkdtemp` given a BARE prefix, in three parts — the reason each
// is its own part: contributing.md § Suite isolation. One, the extraction:
const BARE_MKDTEMP = /mkdtemp(?:Sync)?\(\s*(['"`])([^'"`]*)\1/g;
const literalMkdtemps = (text) => [...text.matchAll(BARE_MKDTEMP)].map((m) => m[2]);
// Two, the verdict, beside it so the same samples reach both:
const isBare = (pre) => !pre.startsWith('/');
const sources = suiteSources(here);
const SCAN = [here, scriptsDir];
for (const dir of SCAN) {
  for (const file of (dir === here ? sources : readdirSync(dir)).filter(
    (n) => n.endsWith('.mjs') && (dir === here || n.startsWith('live-')),
  )) {
    const src = readFileSync(path.join(dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/makeSandbox\(\s*(['"`])([^'"`]+)\1/g)) declared.push([file, m[2]]);
    if (dir === scriptsDir && /makeSandbox\(\s*[A-Za-z_$]/.test(src)) {
      const run = src.match(/const RUN_PREFIX = (['"`])([^'"`$]+)\1;/);
      if (run && /makeSandbox\(\s*RUN_PREFIX(?:\s*,\s*\{[^}]*\})?\s*\)/.test(src)) runPrefixes.push([file, run[2]]);
      else undeclaredRun.push(file);
    }
    for (const m of src.matchAll(/mkdtempSync\(\s*(?:path\.)?join\(\s*(?:os\.)?tmpdir\(\)\s*,\s*(['"`])([^'"`]+)\1/g)) {
      declared.push([file, m[2]]);
    }
    for (const pre of literalMkdtemps(src)) {
      literalArgs += 1;
      if (isBare(pre)) relative.push([file, pre]);
    }
  }
}
declared.push(...runPrefixes);
const uncovered = declared.filter(
  ([, pre]) =>
    !SUITE_PREFIXES.some((known) => pre.startsWith(known)) && !LIVE_PREFIXES.some((known) => pre.startsWith(known)),
);

await test('the sweep prefix list covers every suite sandbox', () =>
  assert.ok(
    declared.length > 0 && uncovered.length === 0,
    `literals found: ${declared.length} · uncovered: ` +
      `${uncovered.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
  ));

await test('every live script that names its sandbox prefix by variable declares it as a literal RUN_PREFIX', () =>
  assert.ok(
    undeclaredRun.length === 0 && runPrefixes.length > 0,
    `undeclared: ${undeclaredRun.join(', ') || '—'} · declared: ` +
      `${runPrefixes.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
  ));

// Three, the samples: assembled from fragments, because this file is inside the walk.
const call = (arg) => `mkdtemp${'Sync'}(${arg})`;
const bare = literalMkdtemps(call("'pb-x-'"));
const absolute = literalMkdtemps(call("'/tmp/pb-x-'"));
const joined = literalMkdtemps(call('path.join(os.tmpdir(), "pb-x-")'));
await test('the bare-prefix detector fires on a relative literal and on neither of the sound forms', () =>
  assert.ok(
    bare.join(',') === 'pb-x-' &&
      isBare(bare[0]) &&
      absolute.join(',') === '/tmp/pb-x-' &&
      !isBare(absolute[0]) &&
      joined.length === 0,
    `relative: ${JSON.stringify(bare)} · absolute: ${JSON.stringify(absolute)}` +
      ` · joined: ${JSON.stringify(joined)}`,
  ));

// Counted by THIS detector, and with no floor of its own: zero is the lawful answer today.
await test('no suite or live file builds a temp directory from a bare prefix', () =>
  assert.ok(
    relative.length === 0,
    `mkdtemp calls with a literal first argument: ${literalArgs} · bare prefixes: ` +
      `${relative.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
  ));

const dead = SUITE_PREFIXES.filter((known) => !declared.some(([, pre]) => pre.startsWith(known)));
await test('the sweep prefix list has no dead entries', () =>
  assert.ok(dead.length === 0, `dead: ${dead.join(', ') || '—'}`));

const sockDeclared = [];
const serviceDeclared = [];
const serviceCalls = (src) =>
  [...src.matchAll(/\bmakeServiceTestDirectory\s*\(\s*(['"`])([^'"`]+)\1/g)].map((m) => m[2]);
const serviceInventory = [
  [here, SERVICE_TEST_PREFIXES],
  [scriptsDir, LIVE_SERVICE_PREFIXES],
];
const genericPrefixes = [...SUITE_PREFIXES, ...SOCK_PREFIXES];
const SOCK_SCAN = [here, path.join(here, '..', 'scripts')];
for (const dir of SOCK_SCAN) {
  for (const file of (dir === here ? sources : readdirSync(dir)).filter((n) => n.endsWith('.mjs'))) {
    const src = readFileSync(path.join(dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/makeSock(?:Path|Dir)\(\s*(['"`])([^'"`]+)\1/g)) {
      sockDeclared.push([file, m[2]]);
    }
    for (const prefix of serviceCalls(src)) serviceDeclared.push({ dir, file, prefix });
  }
}
const sockUncovered = sockDeclared.filter(([, pre]) => !SOCK_PREFIXES.some((known) => pre.startsWith(known)));
const sockDead = SOCK_PREFIXES.filter((known) => !sockDeclared.some(([, pre]) => pre.startsWith(known)));

await test('the socket-prefix list covers every makeSockPath/makeSockDir', () =>
  assert.ok(
    sockDeclared.length > 0 && sockUncovered.length === 0,
    `literals found: ${sockDeclared.length} · uncovered: ` +
      `${sockUncovered.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
  ));

await test('the socket-prefix list has no dead entries', () =>
  assert.ok(sockDead.length === 0, `dead: ${sockDead.join(', ') || '—'}`));

for (const [dir, prefixes] of serviceInventory) {
  const calls = serviceDeclared.filter((call) => call.dir === dir);
  const uncovered = calls.filter(({ prefix }) => !prefixes.includes(prefix));
  const unused = prefixes.filter((prefix) => !calls.some((call) => call.prefix === prefix));
  await test(`service fixture calls match the ${path.basename(dir)} inventory`, () =>
    assert.ok(
      calls.length > 0 && uncovered.length === 0 && unused.length === 0,
      `literals: ${calls.length} · uncovered: ${uncovered.map(({ file, prefix }) => `${prefix} (${file})`).join(', ') || '—'}` +
        ` · unused: ${unused.join(', ') || '—'}`,
    ));
}
const servicePrefixes = serviceInventory.flatMap(([, prefixes]) => prefixes);
await test('service fixture prefixes cannot enter a generic prefix-only sweep', () =>
  assert.ok(
    new Set(servicePrefixes).size === servicePrefixes.length &&
      servicePrefixes
        .flatMap((prefix) => [prefix, `.${prefix}`])
        .every((prefix) => !genericPrefixes.some((known) => prefix.startsWith(known) || known.startsWith(prefix))),
  ));

const unknownServicePrefix = 'pb-unregistered-fixture-';
const serviceSample = `makeServiceTest${'Directory'} ('${unknownServicePrefix}', 'nested')`;
let unknownRefused = false;
try {
  makeServiceTestDirectory(unknownServicePrefix, '', { temporary: TMP, fallback: TMP });
} catch (error) {
  unknownRefused = error.message === `Unregistered service fixture prefix: ${unknownServicePrefix}`;
}
await test('an unregistered service helper prefix is detected and refused before allocation', () =>
  assert.ok(
    serviceCalls(serviceSample)[0] === unknownServicePrefix &&
      unknownRefused &&
      !listOf(TMP).some((name) => name.startsWith(unknownServicePrefix)),
  ));

await test('the runner sends both socket roots through the guarded service fixture sweep', () =>
  assert.ok(
    /\[\.\.\.socketParents\]\.flatMap\(\s*(?:parent|\(parent\))\s*=>\s*sweepTestServiceHomes\(parent,/.test(runSrc),
  ));

const suiteFiles = sources.filter((n) => n.endsWith('.test.mjs'));
const importsOf = (name) =>
  [
    ...readFileSync(path.join(here, name), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .matchAll(/^import\s+(?:[^;]*?\s+from\s+)?'([^']+)';/gm),
  ].map(([, spec]) => (spec.startsWith('.') ? './' + path.posix.join(path.posix.dirname(name), spec) : spec));
const APPLY = ['./home.mjs', './check.mjs'];
const placed = suiteFiles.map((name) => [name, importsOf(name)]);
const noApply = placed.filter(([, imports]) => !imports.some((i) => APPLY.includes(i))).map(([n]) => n);

await test('every suite file reaches the home diversion — by home.mjs or by check.mjs', () =>
  assert.ok(
    suiteFiles.length > 20 && noApply.length === 0,
    `suite files: ${suiteFiles.length} · with no apply: ${noApply.join(', ') || '—'}`,
  ));

const tooLate = placed
  .filter(([, imports]) => {
    const at = imports.findIndex((i) => APPLY.includes(i));
    return at >= 0 && imports.slice(0, at).some((i) => !i.startsWith('node:'));
  })
  .map(
    ([name, imports]) =>
      `${name} (${imports
        .slice(
          0,
          imports.findIndex((i) => APPLY.includes(i)),
        )
        .filter((i) => !i.startsWith('node:'))
        .join(', ')})`,
  );

await test('the apply point is imported before any module that is not a Node built-in', () =>
  assert.ok(placed.length > 20 && tooLate.length === 0, `late in: ${tooLate.join(' · ') || '—'}`));

await test('check.mjs reaches the diversion by importing home.mjs, so naming the helper is enough', () =>
  assert.ok(importsOf('check.mjs')[0] === './home.mjs', importsOf('check.mjs').join(', ')));

const homeImports = importsOf('home.mjs');
const hygieneImports = importsOf('hygiene.mjs');
await test('home.mjs imports only built-ins and hygiene.mjs, which imports only built-ins', () =>
  assert.ok(
    homeImports.length > 0 &&
      homeImports.every((i) => i.startsWith('node:') || i === './hygiene.mjs') &&
      hygieneImports.every((i) => i.startsWith('node:')),
    `home.mjs: ${homeImports.join(', ')} · hygiene.mjs: ${hygieneImports.join(', ')}`,
  ));
