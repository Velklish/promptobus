// Leftovers of mechanism runs in `$TMPDIR`. Run: npm test
//
// There are two subjects, and both are directories piling up in shared
// machine temporary areas. The suite leaves a sandbox of a cut-off run —
// Ctrl-C, taken down at the file timeout, a process crash never reaches
// the exit hook — and its socket helpers leave directories directly under
// `/tmp`. Both are healed by the runner's shared
// `sweepPreviousRuns` sweep ([canary-runs.mjs](../scripts/canary-runs.mjs))
// with one prefix per resource and `keep = 0`: there is nothing to read
// after the suite run, so only the age cutoff and a liveness proof hold a
// neighbouring run.
//
// Checked on a sandbox, not on the real `$TMPDIR`: the sweep removes
// directories, and a foreign run on the same machine the suite has
// no right to touch. Times are planted with `utimesSync` and counted
// FROM `Date.now()` — the sweep has an age cut-off, and calendar
// literals would make verdicts depend on the day of the run.
//
// The runner cannot be imported here: it starts the whole suite. Its two
// sweep calls are checked against source, so removing one cannot make this
// fixture file paint green while the production cleanup disappears.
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
import { check, skip } from './check.mjs';
import { listenTestSocket, makeSandbox, makeSockDir } from './sandbox.mjs';
import { SOCK_PREFIXES } from './sock-prefixes.mjs';
import { SUITE_PREFIXES, sweepTestSandboxes, sweepTestSockets } from './tmpdir-sweep.mjs';
import { LIVE_SERVICE_PREFIXES, SERVICE_TEST_PREFIXES, makeServiceTestDirectory } from './service-test-directory.mjs';
import {
  KEEP_RUNS,
  RUN_OWNER_FILE,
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

// ── Release gates: own prefix, canary thresholds ──────────────────────────────────────
//
// All planted directories are older than the age cut-off, so only
// "the three newest" judges them. Expectations are a list of names,
// NOT derived from `KEEP_RUNS`: a check that computes the expected
// from the same number it checks passes at any value of it.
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

check(
  `: the gates sweep keeps ${KEEP_RUNS} newest run directories and its own current`,
  listOf(TMP).join(',') ===
    [
      'promptobus-canary-abc123',
      `${GATES_PREFIX}current`,
      `${GATES_PREFIX}keep-2h`,
      `${GATES_PREFIX}keep-3h`,
      `${GATES_PREFIX}keep-4h`,
    ].join(','),
  `left: ${listOf(TMP).join(', ')}`,
);

check(
  ': the oldest gates directories were swept, and the swept are returned as a list',
  sweptGates.join(',') === [`${GATES_PREFIX}gone-5h`, `${GATES_PREFIX}gone-3d`].join(','),
  `swept: ${sweptGates.join(', ') || 'none'}`,
);

check(
  ': the current gates-run directory the sweep does not touch',
  existsSync(CURRENT) && !sweptGates.includes(path.basename(CURRENT)),
  CURRENT,
);

check(
  ': a canary directory the gates sweep does not touch',
  existsSync(CANARY) && !sweptGates.includes(path.basename(CANARY)),
  CANARY,
);

// The sweep call in the script itself — against the source: it cannot
// be imported, and without this check a removed call would paint no
// check. Here it is also checked that the prefix of `mkdtempSync` and
// of the sweep is ONE: drifted, they would give the script a run that
// sweeps foreign things or does not sweep at all.
const gatesFile = path.join(here, '..', 'scripts', 'release-gates.mjs');
const gatesPresent = existsSync(gatesFile);
const gatesSrc = gatesPresent ? readFileSync(gatesFile, 'utf8') : '';
if (gatesPresent) {
  const literals = gatesSrc.split(`'${GATES_PREFIX}'`).length - 1;
  check(
    ': release-gates sweeps previous directories, and its prefix has one home',
    /const RUN_PREFIX = 'promptobus-release-gates-';/.test(gatesSrc) &&
      /mkdtempSync\(path\.join\(os\.tmpdir\(\), RUN_PREFIX\)\)/.test(gatesSrc) &&
      /sweepPreviousRuns\(os\.tmpdir\(\), \{ prefix: RUN_PREFIX[^)]*\)/.test(gatesSrc) &&
      literals === 1,
    `prefix literals: ${literals} · sweep: ${/sweepPreviousRuns/.test(gatesSrc)}`,
  );
} else {
  check(
    ': release-gates.mjs is not in this repository — suite sweep is owned by run.mjs',
    /sweepTestSandboxes\(os\.tmpdir\(\),[\s\S]*?current:\s*RUN_TMP/.test(
      readFileSync(path.join(here, 'run.mjs'), 'utf8'),
    ) &&
      /new Set\(\[realpathSync\('\/tmp'\), realpathSync\(os\.tmpdir\(\)\)\]\)/.test(
        readFileSync(path.join(here, 'run.mjs'), 'utf8'),
      ) &&
      /flatMap\(\s*\(?parent\)?\s*=>\s*sweepTestSockets\(parent,/.test(
        readFileSync(path.join(here, 'run.mjs'), 'utf8'),
      ),
  );
}

// The summary line is one for every caller, and its empty case must
// name BOTH thresholds: gates can have nothing to sweep by count and
// by age, and "nothing beyond the three kept" only talks about the
// count — i.e. it lies in exactly half the cases. Thresholds in the
// verdict are given as numbers, not derived from constants: otherwise
// it would pass at any value of them.
check(
  ': an empty sweep summary names both thresholds, and at keep = 0 — only age',
  /nothing to sweep: everything is within 3 kept or younger than 60 minutes/.test(sweptLine('a', [], { keep: 3 })) &&
    /nothing to sweep: everything is younger than 60 minutes/.test(sweptLine('b', [], { keep: 0 })) &&
    !/kept/.test(sweptLine('b', [], { keep: 0 })),
  `${sweptLine('a', [], { keep: 3 })} · ${sweptLine('b', [], { keep: 0 })}`,
);

// ── Suite sandboxes: everything of ours older than the cut-off is swept ────────────────────────────────
//
// `keep = 0` lifts the count protection: a fresh sandbox is held ONLY
// by the age cut-off. So the scene has young directories, old ones,
// and foreign ones: without the young, sweeping everything in a row
// would be green; without the old — a sweep that removed nothing
// at all.
const BOXES = makeSandbox('promptobus-sweep-tmp-');
const OLD = [
  'promptobus-telemetry-old',
  'promptobus-promptobus spawn-old',
  'promptobus-ambient-old',
  'promptobus-cursor-wake-old',
  'promptobus-test-run-old',
  'promptobus-test-canary-abort-runs-old',
  // Nested-package suite sandbox: a hand `npm test --prefix` pours
  // it into the same system `$TMPDIR`, and it is swept on a par with
  // our own.
  'promptobus-store-old',
];
for (const name of OLD) plant(BOXES, name, 3 * DAY);
// Young: a neighbouring file's own sandbox and the run directory of
// a parallel `npm test`.
const FRESH = ['promptobus-sync-fresh', 'promptobus-test-run-fresh'];
for (const name of FRESH) plant(BOXES, name, 5 * MIN);
// Foreign: live runs, release gates, canary, and production CLI code.
// All old — i.e. they would have been swept if it were about age,
// not prefix.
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
// A neighbouring run can be older than the age cutoff and still own live
// holders. Its owner marker is the liveness evidence; the six children model
// the four Codex holders and two Claude reviewers that must remain together.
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

check(
  ': suite sandboxes older than the cut-off were swept — all own prefixes, including a space in the name',
  swept.join(',') === [...OLD].sort().join(','),
  `swept: ${swept.join(', ') || 'none'}`,
);

check(
  ': a fresh sandbox is not swept — the age cut-off holds it, not the count',
  FRESH.every((n) => existsSync(path.join(BOXES, n))),
  `left: ${listOf(BOXES).join(', ')}`,
);

check(
  ': directories of foreign prefixes the suite sweep does not touch',
  FOREIGN.every((n) => existsSync(path.join(BOXES, n))),
  `swept: ${swept.join(', ') || 'none'}`,
);

const legacyChanges = LEGACY.filter((name) => {
  const file = path.join(BOXES, name, 'run.md');
  return !existsSync(file) || readFileSync(file, 'utf8') !== `# ${name}\n`;
});
check(
  ': old directories with former fixture prefixes keep their contents',
  legacyChanges.length === 0,
  `changed: ${legacyChanges.join(', ') || 'none'}`,
);

check(
  ': the current run directory is not swept, even though it is old',
  existsSync(RUN_TMP) && !swept.includes(path.basename(RUN_TMP)),
  RUN_TMP,
);

check(
  ': a live neighbouring run keeps its owner tree and all six live holders',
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
);

// A second pass over the same directory: there is nothing more to
// sweep, and the sweep says so with an empty list, not by sweeping
// the remainder.
check(
  ': a second pass has nothing to sweep — the remainder is not touched',
  sweepTestSandboxes(BOXES, { current: RUN_TMP, isLive: runOwnerIsLive }).length === 0 &&
    listOf(BOXES).length === FRESH.length + FOREIGN.length + LEGACY.length + 2,
  listOf(BOXES).join(', '),
);

// The marker's path is resolved before it is compared: a realpath spelling
// difference is harmless, but a dead pid or a different existing directory
// is not ownership evidence. Both negative cases must stay removable.
const OWNER_FIXTURE = mkdtempSync(path.join(os.tmpdir(), 'promptobus-sweep-owner-'));
const DEAD_OWNER = plant(OWNER_FIXTURE, 'dead', 3 * DAY);
writeFileSync(path.join(DEAD_OWNER, RUN_OWNER_FILE), `${JSON.stringify({ pid: 2147483647, path: DEAD_OWNER })}\n`);
const MISMATCH_OWNER = plant(OWNER_FIXTURE, 'mismatch', 3 * DAY);
const MISMATCH_TARGET = plant(OWNER_FIXTURE, 'other', 3 * DAY);
writeFileSync(
  path.join(MISMATCH_OWNER, RUN_OWNER_FILE),
  `${JSON.stringify({ pid: process.pid, path: MISMATCH_TARGET })}\n`,
);
check(': a dead owner pid is not live', !runOwnerIsLive(DEAD_OWNER), DEAD_OWNER);
check(': an owner path mismatch is not live', !runOwnerIsLive(MISMATCH_OWNER), MISMATCH_TARGET);
rmSync(OWNER_FIXTURE, { recursive: true, force: true });

// A prefix and an old mtime are not proof that a neighbouring run is gone.
// The fixture supplies liveness evidence for one directory and leaves a second
// one genuinely abandoned; the sweep must hold the first while removing the
// second. This is deliberately a private fixture, never the machine's `/tmp`.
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

check(
  ': liveness evidence preserves a live neighbouring socket directory',
  existsSync(LIVE_NEIGHBOUR) &&
    existsSync(CURRENT_SOCKET_RUN) &&
    !existsSync(STALE_SOCKET_RUN) &&
    sweptWithLiveness.join(',') === path.basename(STALE_SOCKET_RUN) &&
    heldLive.join(',') === path.basename(LIVE_NEIGHBOUR),
  `swept: ${sweptWithLiveness.join(', ') || 'none'} · held: ${heldLive.join(', ') || 'none'}`,
);

// Exercise the default probe, not only the injected predicate above. The
// fixture uses a short relative root so the Unix socket path stays below
// sun_path even when the runner diverts the suite's normal TMPDIR.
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
check(
  ': the socket skip primitive recognizes only measured permission refusals',
  permissionRefusals.every((result) => result.ok === false && /listen E(?:ACCES|PERM)/.test(result.reason)),
  JSON.stringify(permissionRefusals),
);
let ordinaryBindError = null;
try {
  await listenTestSocket(fakeListenError('EINVAL'), 'ignored');
} catch (error) {
  ordinaryBindError = error;
}
check(
  ': the socket skip primitive rejects a non-permission listen error',
  ordinaryBindError?.code === 'EINVAL',
  ordinaryBindError?.message ?? '(no error)',
);

if (process.platform !== 'win32') {
  const socketFixture = makeSockDir('a2s-');
  const server = net.createServer();
  const plain = path.join(socketFixture.dir, 'plain');
  const empty = path.join(socketFixture.dir, 'empty');
  mkdirSync(plain);
  mkdirSync(empty);
  writeFileSync(path.join(plain, 'plain.sock'), 'not a socket\n');
  check(': a plain .sock file is not a live socket', !socketDirIsLive(plain), plain);
  check(': an empty socket directory is not live', !socketDirIsLive(empty), empty);
  let listening = false;
  let probeError = null;
  try {
    const bound = await listenTestSocket(server, socketFixture.sock('live'));
    if (!bound.ok) {
      skip(': default liveness checks require a local Unix socket', bound.reason);
    } else {
      listening = true;
      check(': a live Unix socket is held by the default probe', socketDirIsLive(socketFixture.dir), socketFixture.dir);
    }
  } catch (error) {
    probeError = error;
    check(': the socket probe fixture starts', false, error?.message ?? String(error));
  } finally {
    if (listening) await new Promise((resolve) => server.close(resolve));
    rmSync(socketFixture.dir, { recursive: true, force: true });
  }
  if (probeError) console.error(`socket probe fixture: ${probeError.message ?? probeError}`);
} else {
  check(': the default socket probe is fail-closed on win32', socketDirIsLive('missing') === true, 'not held');
}

// The sweep calls in the runner — against the source, for the same reason
// as the absent release-gate script above: [run.mjs](run.mjs) cannot be
// imported, it runs the whole suite. Without these checks a removed call
// would paint nothing — the sweeps themselves are checked by fixture
// scenes, and the runner is their only production call site.
const runSrc = readFileSync(path.join(here, 'run.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
check(
  ': the runner sweeps sandboxes and sockets at start, with an owner check',
  /sweepTestSandboxes\(os\.tmpdir\(\),[\s\S]*?current:\s*RUN_TMP[\s\S]*?isLive:\s*runOwnerIsLive/.test(runSrc) &&
    /flatMap\(\s*\(?parent\)?\s*=>\s*sweepTestSockets\(parent,/.test(runSrc),
  `import: ${/from '.\/tmpdir-sweep.mjs'/.test(runSrc)} · sandboxes: ${/sweepTestSandboxes\(/.test(runSrc)} · sockets: ${/sweepTestSockets\(/.test(runSrc)}`,
);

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

check(
  ': live-canary narrates only current checks and keeps its whole-run home snapshot',
  !/\bsync\b|\bdoctor\b/.test(canarySrc) &&
    !/release-gates\.mjs|base\.js/.test(canarySrc) &&
    !/homeAfterSync|syncDiff/.test(canarySrc) &&
    /homeBefore/.test(canarySrc) &&
    /homeAfterRun/.test(canarySrc),
  'live-canary still names a removed command/file or its redundant intermediate snapshot',
);

// An options object may follow RUN_PREFIX (the awaited abort cleanup opts its sandbox out of
// the sandbox helper's signal cleanup); anything else is not a sandbox this list can sweep.
const ownSweep = (src, prefix) =>
  new RegExp(`const RUN_PREFIX = ['"]${prefix}['"]`).test(src) &&
  /const SB = makeSandbox\(RUN_PREFIX(?:, \{[^}]*\})?\);\s*markRunOwner\(SB\);/.test(src) &&
  /sweepLiveRuns\((?:os\.)?tmpdir\(\), \{ prefix: RUN_PREFIX, current: SB \}\)/.test(src);
check(
  ': live-codex sweeps old sandbox directories with its own prefix',
  ownSweep(codexSrc, 'promptobus-live-codex-'),
  'live-codex has no sweep for its sandbox prefix',
);
check(
  ': live-e2e sweeps old sandbox directories with its own prefix',
  /const RUN_PREFIX = ['"]promptobus-live-e2e-['"]/.test(e2eSrc) &&
    /mkdtempSync\(path\.join\(os\.tmpdir\(\), RUN_PREFIX\)\)/.test(e2eSrc) &&
    /sweepPreviousRuns\(os\.tmpdir\(\), \{\s*prefix: RUN_PREFIX,\s*current: SB/.test(e2eSrc) &&
    /isLive: priorRunIsLive,\s*held: refusedRuns/.test(e2eSrc),
  'live-e2e has no sweep for its sandbox prefix',
);
check(
  ': live-cursor sweeps old sandbox directories with its own prefix',
  ownSweep(cursorSrc, 'promptobus-live-cursor-run-'),
  'live-cursor has no sweep for its sandbox prefix',
);
check(
  ': live-mixed sweeps old sandbox directories with its own prefix',
  ownSweep(mixedSrc, 'promptobus-live-mixed-run-'),
  'live-mixed has no sweep for its sandbox prefix',
);

const refusedSweep = (src) =>
  /const refused\w*\s*=\s*\[\]/.test(src) &&
  /sweepPreviousRuns\([\s\S]*?refused:\s*refused\w*/.test(src) &&
  /sweep refused/.test(src);
check(': live-mixed reports refused log sweeps', refusedSweep(mixedSrc), 'live-mixed drops refused names');
check(': live-cursor reports refused log sweeps', refusedSweep(cursorSrc), 'live-cursor drops refused names');

// ── A sweep refusal does not fail the suite ───────────────────────────────────────────────────────
//
// A directory is in use or there are no permissions for it — sweep
// here is hygiene, not a gate, and the run must not go red because
// of it. The scene is mixed: next to the unyielding directory sits
// an ordinary one, and the verdict requires that the swept one be
// NAMED. A guard around the whole walk would erase that name — the
// runner would print "swept: 0" on a run that did sweep.
//
// Unyieldingness is planted as permissions of an INNER directory,
// not the parent: `rmSync` goes inward and trips on a file inside a
// closed directory, and a neighbouring directory of the same
// `$TMPDIR` is swept as if nothing happened.
//
// Both scene directories are of ONE prefix, and the one to be swept
// goes first (it is younger, and the walk goes from fresh to old).
// Different prefixes go into different sweep calls, and a guard
// around the whole call would pass such a scene unnoticed — and
// that is exactly what is caught here.
//
// The guard is double. On Windows this form of permissions does not
// exist at all. Under root permission bits mean nothing — `rmSync`
// will remove even a closed one — and the "sweep did not throw"
// verdict would go green on nothing; the official node image in CI
// runs as root.
if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  const LOCKED = makeSandbox('promptobus-sweep-tmp-');
  const stuck = plant(LOCKED, 'promptobus-telemetry-locked', 3 * DAY);
  const lock = path.join(stuck, 'lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(path.join(lock, 'held'), 'held\n');
  chmodSync(lock, 0o555);
  // Directory time is set AFTER contents were put into it: directory
  // mtime grows on every write inside, and a planted age without
  // that would reset to "just now" — the age cut-off would then
  // protect the directory itself, and the scene would not be
  // checking a sweep refusal.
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

  check(
    ': a sweep refusal the sweep swallows — the suite does not fail from it',
    threw === null,
    `threw: ${threw?.message ?? '—'}`,
  );

  check(
    ': a refusal does not take the name of a swept neighbour — the list names it',
    sweptLocked.join(',') === 'promptobus-telemetry-doomed' && !existsSync(doomed),
    `swept: ${sweptLocked.join(', ') || 'none'}`,
  );

  check(
    ': the unyielding directory is named in a separate list and stayed in place',
    refused.join(',') === 'promptobus-telemetry-locked' && existsSync(stuck),
    `refused: ${refused.join(', ') || 'none'} · ${existsSync(stuck)}`,
  );
}

// ── Prefix-list sentinel ──────────────────────────────────────────────────────────
//
// The list is hand-built by grepping the directory, and a new prefix
// would leak past the sweep in silence. The check repeats the same
// grep in both directions: every `makeSandbox('…')` and every `mkdtemp`
// of a temp directory literal in `test/` must be covered by the list,
// and every list entry must cover a literal. The same way
// [runner.test.mjs](runner.test.mjs) checks `SERIAL` against the
// directory.
//
// **The temp directory is spelled two ways, and the pattern takes
// both.** While it demanded the qualified `os.tmpdir()`, a file that
// did `import { tmpdir } from 'node:os'` and wrote
// `join(tmpdir(), '…')` was invisible to the sentinel: its prefix was
// never demanded of the list and never swept, and the check stayed
// green on an incomplete list. Measured 2026-09-05 on this tree: the
// qualified pattern found 44 literals and reported nothing uncovered;
// the widened one finds 61 and reported eight uncovered prefixes,
// among them `promptobus-routing-`, which four files were already
// creating. So the `os.` qualifier is optional, and so is the `path.`
// on `join`.
//
// Non-literal arguments (the `prefix` variable in
// [sandbox.mjs](sandbox.mjs) itself) grep does not take by
// construction — there is nothing to search for. `makeSockDir` lives
// under `/tmp` past `os.tmpdir()` and is not the subject of THIS
// sweep: its prefixes are watched by the section below.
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
const SCAN = [here, scriptsDir];
for (const dir of SCAN) {
  for (const file of readdirSync(dir).filter((n) => n.endsWith('.mjs') && (dir === here || n.startsWith('live-')))) {
    // Comment lines are stripped: prose quotes the same calls in
    // this file and in [tmpdir-sweep.mjs](tmpdir-sweep.mjs) itself,
    // and a quoted sandbox does not create one.
    const src = readFileSync(path.join(dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    // Any of the three quotes, closed by itself (back-reference): a
    // literal moved into backticks would otherwise slip past the
    // sentinel in silence — and they are moved in this repository
    // in batches, whole waves.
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

check(
  ': the sweep prefix list covers every suite sandbox',
  declared.length > 0 && uncovered.length === 0,
  `literals found: ${declared.length} · uncovered: ` + `${uncovered.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
);

check(
  ': every live script that names its sandbox prefix by variable declares it as a literal RUN_PREFIX',
  undeclaredRun.length === 0 && runPrefixes.length > 0,
  `undeclared: ${undeclaredRun.join(', ') || '—'} · declared: ` +
    `${runPrefixes.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
);

// Three, the samples: assembled from fragments, because this file is inside the walk.
const call = (arg) => `mkdtemp${'Sync'}(${arg})`;
const bare = literalMkdtemps(call("'pb-x-'"));
const absolute = literalMkdtemps(call("'/tmp/pb-x-'"));
const joined = literalMkdtemps(call('path.join(os.tmpdir(), "pb-x-")'));
check(
  ': the bare-prefix detector fires on a relative literal and on neither of the sound forms',
  bare.join(',') === 'pb-x-' &&
    isBare(bare[0]) &&
    absolute.join(',') === '/tmp/pb-x-' &&
    !isBare(absolute[0]) &&
    joined.length === 0,
  `relative: ${JSON.stringify(bare)} · absolute: ${JSON.stringify(absolute)}` + ` · joined: ${JSON.stringify(joined)}`,
);

// Counted by THIS detector, and with no floor of its own: zero is the lawful answer today.
check(
  ': no suite or live file builds a temp directory from a bare prefix',
  relative.length === 0,
  `mkdtemp calls with a literal first argument: ${literalArgs} · bare prefixes: ` +
    `${relative.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
);

const dead = SUITE_PREFIXES.filter((known) => !declared.some(([, pre]) => pre.startsWith(known)));
check(': the sweep prefix list has no dead entries', dead.length === 0, `dead: ${dead.join(', ') || '—'}`);

// ── Socket-prefix sentinel of the runner sweep ────────────────────────────
//
// Check both socket inventories against their callers, including live scripts.
// The source check connects the tested sweep functions to the runner entry point.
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
  for (const file of readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const src = readFileSync(path.join(dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/makeSock(?:Path|Dir)\(\s*(['"`])([^'"`]+)\1/g)) {
      sockDeclared.push([file, m[2]]);
    }
    for (const prefix of serviceCalls(src)) serviceDeclared.push({ dir, file, prefix });
  }
}
const sockUncovered = sockDeclared.filter(([, pre]) => !SOCK_PREFIXES.some((known) => pre.startsWith(known)));
const sockDead = SOCK_PREFIXES.filter((known) => !sockDeclared.some(([, pre]) => pre.startsWith(known)));

check(
  ': the socket-prefix list covers every makeSockPath/makeSockDir',
  sockDeclared.length > 0 && sockUncovered.length === 0,
  `literals found: ${sockDeclared.length} · uncovered: ` +
    `${sockUncovered.map(([f, p]) => `${p} (${f})`).join(', ') || '—'}`,
);

check(': the socket-prefix list has no dead entries', sockDead.length === 0, `dead: ${sockDead.join(', ') || '—'}`);

for (const [dir, prefixes] of serviceInventory) {
  const calls = serviceDeclared.filter((call) => call.dir === dir);
  const uncovered = calls.filter(({ prefix }) => !prefixes.includes(prefix));
  const unused = prefixes.filter((prefix) => !calls.some((call) => call.prefix === prefix));
  check(
    `: service fixture calls match the ${path.basename(dir)} inventory`,
    calls.length > 0 && uncovered.length === 0 && unused.length === 0,
    `literals: ${calls.length} · uncovered: ${uncovered.map(({ file, prefix }) => `${prefix} (${file})`).join(', ') || '—'}` +
      ` · unused: ${unused.join(', ') || '—'}`,
  );
}
const servicePrefixes = serviceInventory.flatMap(([, prefixes]) => prefixes);
check(
  ': service fixture prefixes cannot enter a generic prefix-only sweep',
  new Set(servicePrefixes).size === servicePrefixes.length &&
    servicePrefixes
      .flatMap((prefix) => [prefix, `.${prefix}`])
      .every((prefix) => !genericPrefixes.some((known) => prefix.startsWith(known) || known.startsWith(prefix))),
);

const unknownServicePrefix = 'pb-unregistered-fixture-';
const serviceSample = `makeServiceTest${'Directory'} ('${unknownServicePrefix}', 'nested')`;
let unknownRefused = false;
try {
  makeServiceTestDirectory(unknownServicePrefix, '', { temporary: TMP, fallback: TMP });
} catch (error) {
  unknownRefused = error.message === `Unregistered service fixture prefix: ${unknownServicePrefix}`;
}
check(
  ': an unregistered service helper prefix is detected and refused before allocation',
  serviceCalls(serviceSample)[0] === unknownServicePrefix &&
    unknownRefused &&
    !listOf(TMP).some((name) => name.startsWith(unknownServicePrefix)),
);

check(
  ': the runner sends both socket roots through the guarded service fixture sweep',
  /\[\.\.\.socketParents\]\.flatMap\(\s*(?:parent|\(parent\))\s*=>\s*sweepTestServiceHomes\(parent,/.test(runSrc),
);

if (gatesPresent) {
  check(
    ': release-gates looks at sockets by SOCK_PREFIXES, not by a literal',
    /from '\.\.\/test\/sock-prefixes\.mjs'/.test(gatesSrc) && /younger\('\/tmp',\s*SOCK_PREFIXES\)/.test(gatesSrc),
    `import: ${/sock-prefixes/.test(gatesSrc)} · younger: ${/younger\('\/tmp'/.test(gatesSrc)}`,
  );
} else {
  check(
    ': the runner sweeps sockets with the shared prefix list and liveness probe',
    /flatMap\(\s*\(?parent\)?\s*=>\s*sweepTestSockets\(parent,/.test(runSrc) &&
      /SOCK_PREFIXES/.test(readFileSync(path.join(here, 'sock-prefixes.mjs'), 'utf8')) &&
      /socketDirIsLive/.test(readFileSync(path.join(here, 'tmpdir-sweep.mjs'), 'utf8')),
    'the runner socket sweep or its liveness seam is missing',
  );
}

// ── Home-diversion sentinel ───────────────────────────────────────────────
//
// The third footprint of the suite on a machine, after `$TMPDIR` sandboxes and
// sockets: the operator's HOME. It is diverted in two places, and only one of
// them covers a file run BY HAND — [run.mjs](run.mjs) builds a per-file home for
// every child of a run, and [home.mjs](home.mjs) applies the shared hygiene list
// at module load for whoever imports it. A file that imports neither sees
// `os.homedir()` and writes there.
//
// The apply is not visible from the outside — no directory, no trace file, just
// an import — so this is a source check, like the two sentinels above, and like
// them it reads the directory rather than a list. Comment lines are stripped:
// prose in this repository quotes these imports, and a quoted import diverts
// nothing.
//
// `check.mjs` is accepted in place of `home.mjs` because it imports it, and the
// second check is what makes that a fact rather than a claim. Without it the
// first check would go on passing after someone moved the apply back out of the
// verdict helper, and half the suite names only the helper.
const suiteFiles = readdirSync(here).filter((n) => n.endsWith('.test.mjs'));
// Every static import of a file, in source order, with what it names. Comment
// lines are stripped first: prose in this repository quotes these imports, and a
// quoted import diverts nothing.
const importsOf = (name) =>
  [
    ...readFileSync(path.join(here, name), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .matchAll(/^import\s+(?:[^;]*?\s+from\s+)?'([^']+)';/gm),
  ].map((m) => m[1]);
const APPLY = ['./home.mjs', './check.mjs'];
const placed = suiteFiles.map((name) => [name, importsOf(name)]);
const noApply = placed.filter(([, imports]) => !imports.some((i) => APPLY.includes(i))).map(([n]) => n);

check(
  ': every suite file reaches the home diversion — by home.mjs or by check.mjs',
  suiteFiles.length > 20 && noApply.length === 0,
  `suite files: ${suiteFiles.length} · with no apply: ${noApply.join(', ') || '—'}`,
);

// Reaching it is not enough — it has to be reached FIRST. A module that resolved a
// home path at load would capture the real one, and an import placed after such a
// module diverts nothing that module already read. Node built-ins are not the
// hazard: importing `node:os` captures nothing, `os.homedir()` is a function. The
// rule is therefore about everything else, which is the set that can hold state.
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

check(
  ': the apply point is imported before any module that is not a Node built-in',
  placed.length > 20 && tooLate.length === 0,
  `late in: ${tooLate.join(' · ') || '—'}`,
);

check(
  ': check.mjs reaches the diversion by importing home.mjs, so naming the helper is enough',
  importsOf('check.mjs')[0] === './home.mjs',
  importsOf('check.mjs').join(', '),
);

// And `home.mjs` itself borrows nothing that could read home before it runs. It is
// the first thing every suite file loads, so its own imports are evaluated before
// the diversion: one suite module, which carries the shared list and imports only
// built-ins itself. `makeSandbox` would be the natural reuse and is the thing this
// forbids — sandbox.mjs statically imports three package modules.
const homeImports = importsOf('home.mjs');
const hygieneImports = importsOf('hygiene.mjs');
check(
  ': home.mjs imports only built-ins and hygiene.mjs, which imports only built-ins',
  homeImports.length > 0 &&
    homeImports.every((i) => i.startsWith('node:') || i === './hygiene.mjs') &&
    hygieneImports.every((i) => i.startsWith('node:')),
  `home.mjs: ${homeImports.join(', ')} · hygiene.mjs: ${hygieneImports.join(', ')}`,
);
