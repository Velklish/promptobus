// Chain runner: `npm test` = walk this directory. The old list in
// package.json depended on the author remembering — a file left off it
// never ran, in silence. Walk is in node, not a shell loop: npm scripts
// on Windows run under `cmd`.
//
// Files run as a pool of child processes, not one by one: per-file
// isolation is complete by construction — own process, own `mkdtemp`
// sandbox, own environment — and a sequential walk kept the machine at
// 40% of one core, because more than half the run the suite waits on
// holds and foreign processes. Measured 2026-08-30 on eight cores,
// `time npm test`: 47 files, 259.4 s wall-clock sequential at 105.6 s
// CPU (user+sys), 181.2 s with the pool.
//
// Files are handed to lanes longest first by the median of the time
// ledger ([ledger.mjs](ledger.mjs)), a file without history first, ties
// by name; without a ledger, by name. They print as they finish. The
// hand-out is deterministic for a given ledger. Who does not belong in
// the pool — below, at `SERIAL`.
//
// A file failure does not stop the chain: files are isolated from each
// other, and stopping on the first hid the picture behind one diagnosis
// — the developer fixed the suite one file per run. Failures accumulate
// and are listed in the end summary; the exit code stays non-zero on
// any failure.
//
// A check for a contract that has no code yet is marked PENDING, not
// commented out and not left red: a red suite stops being read, and a
// commented check is forgotten. The mark is `node:test`'s own `todo`
// — `test(name, { todo: 'why' }, fn)`. Such a check runs, its failure
// is printed with the reason, and the file still exits 0, so the run
// stays green while the pending work stays visible in the file's
// `todo N` line. Two rules go with it: the title says which task turns
// it green, and the `todo` reason says why it cannot be green yet.
// Files that use the shared verdict helper ([check.mjs](check.mjs))
// have no such mark — `check` has one axis, pass or fail — so a file
// with pending checks is written against `node:test`.
// Subject today: [model-routing.test.mjs](model-routing.test.mjs).
//
// Output is buffered per file and printed whole when the file ends:
// `stdio: 'inherit'` in parallel would mash six files' lines into one
// mess. Inside a file the order is unchanged — verdicts are printed by
// the shared helper [check.mjs](check.mjs) as they accumulate, so a
// cut-off file shows what passed and where it stopped.
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testFiles, selectFiles, testArgs } from './discovery.mjs';
import { applyHygiene } from './hygiene.mjs';
import { recognizeKernelRead } from './kernel-read-shapes.mjs';
import { appendLedger, dispatchOrder, fileMedians, ledgerPath, readLedger, slowFiles } from './ledger.mjs';
import {
  RUN_OWNER_FILE,
  runOwnerIsLive,
  sweepTestSandboxes,
  sweepTestServiceHomes,
  sweepTestSockets,
  sweptLine,
} from './tmpdir-sweep.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (args[0] === '--contained-service') {
  const exact = (pattern, value) => pattern.exec(value)?.[0] === value;
  const id = (value) => exact(/^[1-9][0-9]{0,9}$/, value) && Number(value) < 4294967295;
  if (
    args.length !== 8 ||
    args[1] !== '--disposable-linux' ||
    args[2] !== '--work' ||
    !exact(/^\/pb-contained-[A-Za-z0-9-]{1,14}$/, args[3]) ||
    args[4] !== '--uid' ||
    !id(args[5]) ||
    args[6] !== '--gid' ||
    !id(args[7])
  ) {
    console.error('✖ use --contained-service --disposable-linux --work /pb-contained-NAME --uid UID --gid GID');
    process.exit(1);
  }
  const job = spawnSync('python3', ['-I', path.join(here, 'contained-service-job.py'), ...args.slice(1)], {
    stdio: 'inherit',
  });
  if (job.error) console.error(`✖ contained service job could not start: ${job.error.message}`);
  process.exit(job.status ?? (job.signal ? 128 + (os.constants.signals[job.signal] ?? 0) : 1));
}
const allFiles = testFiles(here);
let files = allFiles;
if (args.length) {
  try {
    files = selectFiles(allFiles, args[0] === '--files' ? args.slice(1) : []);
  } catch (error) {
    console.error(`✖ ${error.message}`);
    process.exit(1);
  }
}
const POOL_ENV = 'PROMPTOBUS_TEST_POOL';
const poolRaw = process.env[POOL_ENV];
if (poolRaw !== undefined && poolRaw !== '' && !/^[1-9]\d?$/.test(poolRaw)) {
  console.error(`✖ ${POOL_ENV}=${poolRaw}: the pool width is a whole number from 1 to 99`);
  process.exit(1);
}
const runStarted = Date.now();

// Run sandboxes go into one directory, removed on exit — including
// failure and Ctrl+C. Each file does its own `mkdtemp` in `os.tmpdir()`,
// and `os.tmpdir()` reads TMPDIR (POSIX) and TEMP/TMP (Windows) — so
// swapping those variables sends EVERY sandbox into the run directory
// at once: those the test creates and those the consumer CLI's own hook
// and headless-review processes create. The files themselves need no edits.
//
// The runner cleans up, not each file: a file's trailing `rmSync` is
// exactly what does not run when it is needed — on a failed check
// (`process.exit` from `fail`) and on interrupt. Measured before the
// fix: 108 directories and 37 MB of real git repositories in system
// tmp. A green run does not leak — 33 files one by one into a clean
// TMPDIR leave zero directories; what leaks is exactly what never
// reaches the tail.
//
// Each launch has its own run directory (`mkdtemp`), so two parallel
// `npm test` runs do not collide and one cleanup does not touch the
// other's sandboxes.
const RUN_TMP = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-run-'));
writeFileSync(path.join(RUN_TMP, RUN_OWNER_FILE), `${JSON.stringify({ pid: process.pid, path: RUN_TMP })}\n`, {
  mode: 0o600,
});

// Sandboxes that survived a CUT-OFF run are swept at start. The exit
// hook ([sandbox.mjs](sandbox.mjs)) and the run-directory cleanup
// remove their own, but the run that leaves the garbage is exactly the
// one that never reaches them: Ctrl-C, file taken down at the file
// timeout, process crash. Measured 2026-09-03 on the owner's machine —
// 126 directories in system `$TMPDIR`.
//
// Sweep lives here, not in the home diversion [home.mjs](home.mjs):
// the runner is the only suite process that sees the real `$TMPDIR`;
// it sends children `TMPDIR` into the run directory on the line above.
// From `home.mjs` it would sweep the run directory with live sandboxes
// of neighbouring files, and would not touch what piled up in system
// `$TMPDIR` at all. Thresholds, prefix list, and rationale —
// [tmpdir-sweep.mjs](tmpdir-sweep.mjs); a run going on nearby is held
// by its owner marker and live pid, with the age cut-off as the fallback.
const refusedBoxes = [];
const heldBoxes = [];
const sweptBoxes = sweepTestSandboxes(os.tmpdir(), {
  current: RUN_TMP,
  refused: refusedBoxes,
  isLive: runOwnerIsLive,
  held: heldBoxes,
});
if (sweptBoxes.length) console.log(`▸ ${sweptLine('previous-run sandboxes', sweptBoxes, { keep: 0 })}`);
if (refusedBoxes.length) console.log(`▸ sweep refused (in use or foreign permissions): ${refusedBoxes.join(', ')}`);
if (heldBoxes.length) console.log(`▸ sweep preserved live runs: ${heldBoxes.join(', ')}`);

// Test sockets use the harness temporary root if the path fits, or `/tmp`.
// Neither root is the diverted per-run TMPDIR.
const refusedSockets = [];
const heldSockets = [];
const socketParents = process.platform === 'win32' ? [] : new Set([realpathSync('/tmp'), realpathSync(os.tmpdir())]);
const sweptSockets = [...socketParents].flatMap((parent) =>
  sweepTestSockets(parent, {
    refused: refusedSockets,
    held: heldSockets,
  }),
);
if (sweptSockets.length) {
  console.log(`▸ ${sweptLine('previous-run socket directories', sweptSockets, { keep: 0 })}`);
}
if (refusedSockets.length)
  console.log(`▸ socket sweep refused (in use or foreign permissions): ${refusedSockets.join(', ')}`);
if (heldSockets.length) console.log(`▸ socket sweep preserved live runs: ${heldSockets.join(', ')}`);
const refusedServiceHomes = [];
const heldServiceHomes = [];
const publishedServiceHomes = [];
const sweptServiceHomes = [...socketParents].flatMap((parent) =>
  sweepTestServiceHomes(parent, {
    refused: refusedServiceHomes,
    held: heldServiceHomes,
    published: publishedServiceHomes,
  }),
);
if (sweptServiceHomes.length)
  console.log(`▸ ${sweptLine('previous-run service fixture allocations', sweptServiceHomes, { keep: 0 })}`);
if (refusedServiceHomes.length) console.log(`▸ service fixture sweep refused: ${refusedServiceHomes.join(', ')}`);
if (heldServiceHomes.length)
  console.log(`▸ service fixture sweep preserved unverified staging: ${heldServiceHomes.join(', ')}`);
if (publishedServiceHomes.length)
  console.log(
    `▸ service fixture sweep preserved published homes without containment proof: ${publishedServiceHomes.join(', ')}`,
  );

const RAISED_LOG = 'wardens-raised.log';
// Every command `run` resolved under this run, appended by every child at once
// ([exec.js](../lib/exec.js)). Read by the sealed-PATH gate at the tail.
const RESOLVED_LOG = 'commands-resolved.log';
// Every Codex holder started under this run, appended by the driver at the moment
// it starts one ([codex-session.js](../lib/codex-session.js)). Read by the
// holder gate at the tail: a holder may live during a run, not past it.
const HOLDERS_LOG = 'holders-started.log';
// Sealed PATH of the run: one directory of symlinks to the binaries the suite may
// reach, and nothing else. Built by [hygiene.mjs](hygiene.mjs), which also carries
// the list and the reason. It sits beside the output buffers rather than among the
// sandboxes, for the same reason they do — the run directory is TMPDIR for the
// children.
const SEAL_DIR = path.join(RUN_TMP, 'seal');
const HOME_PREFIX = 'home-';
// Output buffers live in a separate folder: the run directory itself
// is TMPDIR for the children, and a file next to their sandboxes would
// be read as one more sandbox.
const OUT_DIR = path.join(RUN_TMP, 'out');
mkdirSync(OUT_DIR, { recursive: true });

// Environment of a suite file. The list of "what the suite must not
// touch" is shared with [home.mjs](home.mjs) and lives in one place
// in [hygiene.mjs](hygiene.mjs): that file also says why it holds the
// warden switch, the session contact point, the user home, and the
// closed list of inherited names. The runner adds its own — the sandbox directory
// and the auto-lift trace path.
//
// The auto-lift trace (`PROMPTOBUS_WARDEN_TRACE`) lives at the root of
// the run directory, not in the task store: the store is inside the
// sandbox the test file removes, and by the end of the run the trace
// would already be gone. One file per run; every child appends to it
// at once.
function testEnv(tmp) {
  // Home is per file, not one per run: under the pool several files
  // spawn the real CLI at once, and the CLI writes its registries under
  // home (measured: the home.mjs header) — a shared home would be a race of two writers.
  // The directory is created immediately: the installer and
  // `os.homedir()` want an existing path, not a promise. It lives
  // inside the run directory, so it is removed with it.
  const home = mkdtempSync(path.join(tmp, HOME_PREFIX));
  return applyHygiene(
    {
      ...process.env,
      PROMPTOBUS_TEST_SOCKET_PARENT: os.tmpdir(),
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      PROMPTOBUS_WARDEN_TRACE: path.join(tmp, RAISED_LOG),
      PROMPTOBUS_EXEC_TRACE: path.join(tmp, RESOLVED_LOG),
      PROMPTOBUS_HOLDER_TRACE: path.join(tmp, HOLDERS_LOG),
    },
    { home, seal: SEAL_DIR },
  );
}

// Pool width. Two cores are left for the machine: suite files themselves
// spawn processes — the real CLI, git, stub binaries — and a lane per
// core takes time from those children rather than adding parallelism.
// The cap of six is from the same measure: forty-seven files in six
// lanes already wait on the longest file, and lanes beyond that idle.
// `PROMPTOBUS_TEST_POOL` sets the width for a measurement; an invalid value refuses above.
const POOL = poolRaw ? Number(poolRaw) : Math.max(1, Math.min(6, os.cpus().length - 2));

// Machine load beside every red — a candidate explanation, never a verdict, and no
// classifying of assertions: contributing.md § Worker path, gates.
const CORES = os.cpus().length;
const loadLine = () =>
  os
    .loadavg()
    .map((n) => n.toFixed(2))
    .join(' ');

// Serial group: files whose checks measure wall-clock. Run last and
// without neighbours, on a still machine — under pool load their
// thresholds either go red on sound code or, worse, go green on
// nothing. Rationale per file, in parentheses — measured 2026-08-30:
//
// - `promptobus-warden.test.mjs` (5.3 s): the knock round goes over a
//   real unix socket, and the verdict is taken via `settle()` 50 ms
//   after it; process clocks are shifted by a 20 ms timer. Fifty
//   milliseconds under six neighbours may not be enough for a socket
//   round;
// - `promptobus-e2e.test.mjs` (32.7 s): a full orchestration round on
//   a stub harness. The knock round goes over a real unix socket
//   between four processes — CLI, warden, participant, its MCP server
//   — and the silent end-of-turn report arrives on the warden heartbeat
//   (`WARDEN_BEAT_SEC`, 30 s). Both costs are wall-clock, and under
//   pool load the knock round would hit the thresholds, while the file
//   itself spawns as many processes as a whole pool lane. What it waits
//   on is one place, named in the file: 25 s of 33 is waiting for that
//   heartbeat;
// - `live-mixed-stand.test.mjs`: a hung persist stop must end the
//   cut-off run inside 10 s — a 5 s stop budget plus a 5 s allowance,
//   measured with `Date.now()` around the signal;
// - `shared-service-standalone-root.test.mjs`: its native fixtures
//   observe cross-process contention and run a bounded missing-receipt control;
// - `cursor-stop-bounded.test.mjs`: Cursor Stop checks a 1500 ms
//   cross-process deadline, stretched by the load factor of the machine.
// - `model-routing-preflight.test.mjs`: its wall-clock guards cover a
//   200 ms budget, a 400 ms in-flight probe, a 1 s memoised binary
//   resolve, and 400 ms budgeted resolves. The counted interval check
//   is sound under load, but the elapsed guards measure the machine's
//   neighbours, so the whole file runs here without them.
//
// Who is not in the group, and why. `runner.test.mjs` raises nested
// runner copies with lanes of their own, but its verdicts read the
// peak of live children and contiguous output, not a clock: it takes
// a pool lane like any file. `promptobus-mcp.test.mjs` has no
// wall-clock thresholds left: its checks look at response contents and
// store counters. In `install.test.mjs` `Date.now()` only builds
// fixture age, and there is no clock threshold at all: load does not
// move that file.
// `model-routing-adapter-codex.test.mjs` has one threshold, written to
// the same shape: the probe of an app-server that never answers runs
// under a 400 ms budget and must end inside 10 000 ms — the same
// twenty-five-fold margin. What it catches is a probe that spent its
// OWN ceiling instead of the preflight's budget, and that ceiling is
// `INIT_TIMEOUT_MS` (30 s), three times past the verdict: load has to
// move the measurement by an order of magnitude before it reaches
// either side. Everything else in the file is verdict fields against
// a stub app-server, which load does not touch.
// `promptobus-package.test.mjs` runs its own child processes under a
// race barrier that releases them on readiness, not on a timestamp;
// each child's return code is checked, and the recovery window that
// made the file go red under the pool is closed in the store — the
// races have no wall-clock thresholds left. File measured under the
// pool: 186.5 s on a busy machine before vs 14.4 s after (2026-09-02,
// load average 8).
//
// The group is a list of names: a file renamed past this list would
// slip into the pool in silence. [runner.test.mjs](runner.test.mjs)
// watches that — it checks the list against the directory.
//
// **A second run on the same machine is the normal state, not an
// accident.** A worker run by tracks puts one `npm test` per worktree,
// and they overlap. The pool, the run directory and the per-file
// sandboxes separate two runs by construction; what does NOT separate
// them is any read of a machine-wide resource — the process table, a
// tmux server, a socket directory under `/tmp`. The register of such
// reads in the suite, and what each is scoped by:
//
// - `promptobus-driver-codex.test.mjs` — the holder and app-server
//   count after a refused lift. Scoped by the FILE'S OWN PATHS in the
//   process argv: the holder carries its session file (this stand's
//   state home), the stub app-server its bin directory (this file's
//   sandbox). It read `codex-hold.js` and `app-server --stdio` by
//   program name until 2026-09-05, and two runs started 3.2 s apart
//   reddened the check in BOTH at once — each counting the other's
//   pids (PB-14.4);
// - `promptobus-driver-cursor.test.mjs` — the orphan `worker-server`
//   and the pane's tool children. Scoped already: the orphan by the
//   session mark in the process environment (`ps eww`), the children
//   by the pane pid they hang off;
// - `promptobus-cursor-wake.test.mjs` and every Cursor file — the
//   tmux server `cursor-agent`. That name is machine-wide on purpose
//   in production, so the suite never reaches a real tmux: the stand
//   stubs the binary and keys sessions by its own home
//   ([harness-cursor.mjs](harness-cursor.mjs)). The wake file checks
//   both halves — that the resolved `tmux` is the stub, and that the
//   session state is in this run's stand home;
// - sockets under `/tmp` — a private `mkdtemp` root per file
//   ([sandbox.mjs](sandbox.mjs)), swept by prefix by this runner after
//   probing each listener, never by name;
// - the holder gate at the tail of this file — one `ps` of the whole
//   process table, matched against the pids this run's own holder
//   trace names AND the session file each of them was started for.
//   Both, not the pid alone: the system reuses process numbers, and a
//   recycled one would put a stranger's program in the verdict.
//
// The rule for a new one: read the machine only through something
// this run alone owns — a path, a pid it started, a mark it wrote.
// A program name is not that.
//
// The same register, other direction: what a run may LAUNCH. PATH is
// sealed to one directory of symlinks — the list and the reason are
// in [hygiene.mjs](hygiene.mjs) — so a harness binary nobody stubbed
// resolves to nothing instead of finding the operator's install. Two
// consequences worth knowing rather than rediscovering: a refusal
// branch that used to reach a real binary now says "not found in
// PATH" under the suite (the Cursor driver's `tmux` resolve is the
// visible one, and that is the intended reading of the branch), and
// the seal itself is watched by the gate at the tail of this file —
// whose boundary is `run` in [exec.js](../lib/exec.js), not a test
// file's own `spawnSync`.
const SERIAL = [
  'promptobus-e2e.test.mjs',
  'promptobus-mixed.test.mjs',
  'promptobus-cursor-wake.test.mjs',
  'promptobus-warden.test.mjs',
  'model-routing-preflight.test.mjs',
  'live-mixed-stand.test.mjs',
  'cursor-stop-bounded.test.mjs',
  'shared-service-standalone-root.test.mjs',
];

// File timeout. A hung file used to hang `npm test` forever: the runner
// waited on the child with no deadline, and anything can hang a file —
// an unresolved promise on swapped stdin, a live git over the network.
// A person sees a silent console and does not know whether the run is
// going or stuck.
//
// The number comes from the slowest suite file. That is now
// `promptobus-review.test.mjs`: 27.7 s alone and 32–45 s under the pool
// (measured 2026-08-30). All of that time is real work: the file builds
// git clones and diffs them, so it depends entirely on the machine and
// on lane neighbours — the spread under the pool shows that.
//
// Hence a 300 s file timeout: the worst pool run is given almost a
// seven-fold margin. A smaller one would turn a slow machine into a
// "hung file" diagnosis on a sound suite, and the timeout must catch a
// hang, not a slow machine.
//
// SIGKILL, not SIGTERM: suite files hang sandbox cleanup on SIGTERM
// ([sandbox.mjs](sandbox.mjs)), and a file stuck inside its own
// handler would survive a soft signal. Sandboxes still live in the run
// directory, which the runner removes.
//
// This is the SECOND deadline on a file, and the later of the two. The
// shared helper every suite file imports ([home.mjs](home.mjs)) arms an
// unref'd watchdog at 240 s, so under a run a file that is still alive
// names what holds its event loop before this one takes it down with no
// diagnosis at all. The order matters and the numbers must keep it: this
// deadline is the backstop for what a watchdog cannot reach — a file
// spinning inside synchronous work runs no timer of its own.
const FILE_TIMEOUT_MS = 300_000;

// Take a file down WITH its children. `child.kill` signals one process, and a
// suite file spawns them by the dozen — the real CLI, git, stub binaries, a
// nested runner. Whatever such a file had started when the signal arrived was
// reparented to `init` and stayed on the machine: the card's own table holds two
// pairs of exactly that shape, a file process and its child runner, both at
// `PPID 1` (PB-166). Reproduced on this tree 2026-09-12 — a fixture file that
// spawns a marked child and then hangs, under a runner copy with a 2 s deadline,
// left the child alive at `PPID 1`.
//
// So files are spawned `detached`: each becomes its own process-group leader, and
// the negative pid takes the whole group at once. This is not an invention here —
// [runner.test.mjs](runner.test.mjs) has done it for the nested runner copy since
// that probe was written, for the same reason, and this is the same solution on
// the neighbouring path. The single-process kill stays behind it as the fallback:
// on a platform with no process groups the negative pid refuses, and the file
// itself must still go.
function killTree(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* no group, or already dead */
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already dead */
  }
}

function cleanup() {
  try {
    rmSync(RUN_TMP, { recursive: true, force: true });
  } catch (error) {
    console.error(`✖ run sandbox cleanup failed for ${RUN_TMP}: ${error.message}`);
    if (!process.exitCode) process.exitCode = 1;
  }
}
process.on('exit', cleanup);

// Live children — so they can be taken down on interrupt. The signal
// handler marks the interrupt, kills the live ones, and ends there:
// cleanup is still the same `exit` hook, one for every exit path.
// Pool lanes stop taking from the queue; those in flight come back
// as taken down.
const live = new Map();
// Peak — how many children the runner held at once, at spawn. Not
// Date.now() in the child: that stamp is set when the process got CPU,
// and under machine neighbours the windows drift on a sound pool.
// The `live` counter does not know about neighbours.
let peakLive = 0;
let interrupted = null;
let interruptedOn = [];
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (interrupted) return;
    interrupted = sig;
    interruptedOn = [...live.keys()];
    for (const child of live.values()) killTree(child);
  });
}

// Zero files found is a failure, not a successful report of an empty
// chain: that is what a moved directory or a broken walk looks like.
if (!files.length) {
  console.error(`✖ no *.test.mjs in ${here} — nothing to run`);
  process.exit(1);
}

const failed = [];
const skipped = [];
const fullySkipped = [];
const idled = [];
const timings = [];
const FAILURE_TAIL_LINES = 20;

function failureTail(out) {
  const text = out.trimEnd();
  return text ? text.split(/\r?\n/).slice(-FAILURE_TAIL_LINES) : [];
}

// One file: own process, own environment, own output buffer. The buffer
// is a file on disk, not a string in memory: one descriptor for the
// child's stdout and stderr, so the two streams land in the order they
// were written — two pipes cannot reconstruct that order. The same
// removes the EAGAIN loop in the verdict helper ([check.mjs](check.mjs)):
// `writeSync` into a file does not refuse, and a non-blocking pipe
// under six writers overflows.
function runFile(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const loadAtStart = loadLine();
    const log = path.join(OUT_DIR, `${path.posix.basename(name)}.log`);
    const metadata = log + '.json';
    const fd = openSync(log, 'w');
    const child = spawn(process.execPath, testArgs(here, name, metadata), {
      stdio: ['ignore', fd, fd],
      env: testEnv(RUN_TMP),
      // Own process group, so a take-down reaches the file's children too —
      // the reason is at `killTree` above. The runner still waits on the
      // child, so it is not `unref`'d: detached here buys the group and
      // nothing else.
      detached: true,
    });
    live.set(name, child);
    if (live.size > peakLive) peakLive = live.size;
    let done = false;
    let timedOut = false;
    let error = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, FILE_TIMEOUT_MS);
    // `error` and `close` both fire when the child did not start at
    // all — the flag keeps the parse on the first of them.
    const finish = (status, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      live.delete(name);
      closeSync(fd);
      let out = '';
      try {
        out = readFileSync(log, 'utf8');
      } catch {
        /* nothing to write */
      }
      let why = null;
      // A file taken down at the file timeout is named separately: it
      // also has a signal, and the shared "killed by signal" branch
      // would send the reader looking for a foreign `kill` instead of
      // a hang.
      if (timedOut) why = `did not finish in ${FILE_TIMEOUT_MS / 1000} s — taken down as hung`;
      else if (error) why = `did not start: ${error.message}`;
      else if (signal) why = `signal ${signal}`;
      else if (status !== 0) why = `code ${status}`;
      let verdict;
      try {
        verdict = JSON.parse(readFileSync(metadata, 'utf8'));
      } catch {
        why ??= 'notRun: missing verdict metadata';
      }
      resolve({ name, verdict, ms: Date.now() - started, out, why, loadAtStart, loadAtEnd: loadLine() });
    };
    child.on('error', (e) => {
      error = e;
      finish(null, null);
    });
    child.on('close', (status, signal) => finish(status, signal));
  });
}

// File output in one piece: title with duration, buffer, failure
// diagnosis. File time is always printed — the run breakdown is built
// from it, and the serial group is decided from it.
function report({ name, verdict, ms, out, why, loadAtStart, loadAtEnd }) {
  timings.push({ name, ms, why });
  console.log(`\n▸ ${name} — ${(ms / 1000).toFixed(1)} s`);
  if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  const fileSkips = (verdict?.skips ?? []).map(([title, reason]) =>
    `↷ SKIP ${title} — ${reason || 'no reason given'}`.replace(/\s+/g, ' '),
  );
  if (fileSkips.length) skipped.push({ name, lines: fileSkips });
  const idle = /^⏸ idle (\d+(?:\.\d+)?) s after the last verdict$/m.exec(out);
  if (idle) idled.push({ name, seconds: idle[1] });
  if (!why && !verdict.passed) fullySkipped.push(name);
  if (why) {
    console.error(`✖ ${name} — failed (${why})`);
    failed.push({ name, why, tail: failureTail(out), loadAtStart, loadAtEnd });
  }
}

// Pool: `width` lanes share one queue. A lane takes the next file as
// soon as it has handed back the previous — so a long file holds its
// lane, not the whole run.
async function runGroup(names, width) {
  const queue = [...names];
  const lanes = Array.from({ length: Math.min(width, queue.length) }, async () => {
    while (queue.length && !interrupted) report(await runFile(queue.shift()));
  });
  await Promise.all(lanes);
}

// Slow is twice the ledger median and this much more; runner.test.mjs swaps the number.
const SLOW_MIN_DELTA_MS = 5000;
const LEDGER = ledgerPath(path.join(here, '..'));
let medians = new Map();
if (!LEDGER) console.log('▸ no time ledger: the checkout has no node_modules — the pool takes files in name order');
else {
  try {
    const { lines, broken } = readLedger(LEDGER);
    medians = fileMedians(lines);
    if (broken) console.log(`▸ time ledger: ${broken} unreadable line(s) skipped in ${LEDGER}`);
  } catch (e) {
    console.log(`▸ time ledger not read (${e.message}) — the pool takes files in name order`);
  }
}
const serial = files.filter((n) => SERIAL.includes(path.posix.basename(n)));
const pooled = dispatchOrder(
  files.filter((n) => !SERIAL.includes(path.posix.basename(n))),
  medians,
);
console.log(
  `▸ ${files.length} files: ${pooled.length} in a pool of ${POOL}, ` +
    `${serial.length} in the serial group at the end`,
);
console.log(`▸ ${CORES} cores, load average ${loadLine()} before the pool`);
console.log(
  `▸ pool hand-out: longest median first, ${pooled.filter((n) => medians.has(n)).length}` +
    ` of ${pooled.length} files have history in the time ledger`,
);

await runGroup(pooled, POOL);
console.log(`▸ pool peak: ${peakLive}`);
if (!interrupted) {
  console.log(`▸ load average ${loadLine()} before the serial group`);
  await runGroup(serial, 1);
}

// The exit code is SET, not issued via `process.exit`. File output
// goes through `process.stdout.write`, and on macOS a pipe write is
// async: exiting on the spot would cut the tail of the last printed
// buffers — exactly what the buffers were created for. There is no
// further work, the event loop is empty, and the process will exit
// itself after flushing.
// Gate: a run must not leave a Codex holder behind.
//
// The sibling of the warden gate below, and its mirror image. A warden may not be
// raised AT ALL, so that one judges the act; a holder is raised on purpose — the
// Codex file starts real ones and stops them — so this one judges the moment: any
// holder this run started and still holding a live session record when it ended.
//
// **Before the interrupt branch, not inside the clean one.** Ctrl-C is one of the
// two routes that leaks — the runner answers it with `killTree` (SIGKILL to the
// file's process group since PB-166), and no cleanup hook of a file survives that —
// so a gate that only ran on a clean finish would miss the case its own reproduction
// names first. The group kill does not change what this gate measures: a holder is
// started `detached` and is its own group leader, so it is not in the file's group
// and survives the take-down exactly as it did before.
//
// Established by reproduction rather than by reading (PB-2.1). Running the Codex
// file and taking it down three ways: SIGKILL leaves the holder and its
// app-server, SIGTERM leaves nothing, a clean finish leaves nothing. SIGKILL is
// what the runner itself uses, on both of its take-down routes — the file timeout
// and Ctrl-C. A 2026-09-04 run left twelve such processes alive into the next day.
//
// Judged on the pid AND on the session file the trace recorded for it, matched in
// the live argv. A pid alone is reused by the system, and a run of tracks puts a
// second `npm test` on the machine as a matter of course — the rule in the
// register above. `ps` is on the reachable-binaries list; a machine without it
// reports no holders rather than a false accusation.
//
// What it measures is the record, not the lifetime. A holder reaps ITSELF once its
// session record goes, and the record goes with the run directory this process
// removes on exit — so every holder named here is about to die anyway. What is
// wrong is not that it is alive; it is that at the end of the run it was still
// holding a session nobody had stopped. It reports; it does not kill. Killing from
// here would need the same care as the start-of-run sweep, and by the time the
// reaper has run there is nothing left to kill.
let heldOver = [];
try {
  const started = readFileSync(path.join(RUN_TMP, HOLDERS_LOG), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  if (started.length) {
    const argv = new Map(
      execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
        .split('\n')
        .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
        .filter(Boolean)
        .map((m) => [m[1], m[2]]),
    );
    heldOver = started
      .filter(([pid, session]) => session && (argv.get(pid) ?? '').includes(session))
      .map(([pid, session]) => `${pid} → ${session}`);
  }
} catch {
  // No trace — no holder was started under this run, which is most runs. An
  // unreadable process table is the same answer: this gate does not invent one.
}
if (heldOver.length) {
  console.error(
    `\n✖ ${heldOver.length} Codex holder(s) started under this run were still holding` +
      ' a live session record when the run ended:',
  );
  for (const line of heldOver) console.error(`  ✖ ${line}`);
  console.error(
    '  a holder exits when its session record goes (codex-session.js); one still holding' +
      ' a live record was never stopped and no cleanup hook reached it',
  );
}

if (interrupted) {
  const on = interruptedOn.length ? `on ${interruptedOn.join(', ')}` : 'between files';
  console.error(`\n✖ run interrupted (${interrupted}) ${on}` + ' — remaining files were not started');
  const pending = files.filter((name) => !timings.some((t) => t.name === name));
  if (pending.length) console.error(`notRun: ${pending.join(', ')}`);
  process.exitCode = 130;
} else {
  // Gate: a bus command must not start a process that outlives the
  // run. We judge by the auto-lift trace — the `PROMPTOBUS_WARDEN_TRACE`
  // file written by the warden lift point ([warden.js](../lib/warden.js)).
  // That trace is enough for two reasons at once: the warden journal
  // in the task store is removed with the sandbox by the test file
  // itself, and that journal is not written only on lift — an ordinary
  // watch round, which the suite calls a dozen and a half times, also
  // puts a line there.
  //
  // The gate looks at lift, not at a live pid: the process is detached
  // by construction — it outlives both the file and the run — and the
  // system reuses process numbers, so a "is it alive now" check would
  // go red on a foreign process with the same number.
  //
  // The gate has one boundary, named in [warden.js](../lib/warden.js):
  // a warden started by hand leaves no trace. The rule forbids
  // auto-lift, and the suite does not start one by hand.
  // The other boundary is the ENVIRONMENT: a child composing its own is
  // outside the gate unless named there (contributing.md § Suite isolation).
  let raised = [];
  try {
    raised = readFileSync(path.join(RUN_TMP, RAISED_LOG), 'utf8').split('\n').filter(Boolean);
  } catch {
    // no trace — nobody was raised
  }

  // Gate: no process started from outside this run's own directory.
  //
  // The suite runs with PATH sealed to `SEAL_DIR` — one directory of symlinks to the
  // binaries [hygiene.mjs](hygiene.mjs) lists, and nothing else — so a tool name
  // nobody stubbed cannot resolve. This gate is what watches that the seal held:
  // every command `run` resolved was appended to the trace by the child that ran it,
  // and every ordinary resolved path must be inside the run directory. Stub binaries are there
  // (each file's sandbox lives in it) and so are the seal's symlinks; what is not
  // there is the operator's machine.
  //
  // Judged on the resolved PATH, not on a pid: the resolve is what decides which
  // binary starts, and it is the step that used to reach `~/.local/bin/cursor`
  // (PB-2). A `(unresolved)` line is not a failure — that is exactly the seal
  // working, a name that found nothing and came back ENOENT.
  //
  // The boundary is `run` itself: a test file that calls `spawnSync` on its own does
  // not pass through it and is not in the trace. Those calls are `process.execPath`
  // and stub binaries in the file's own sandbox; the escape route the gate exists for
  // is the one through the bus boundary.
  //
  // Both spellings of the run directory are accepted, and that is not slack: on macOS
  // `os.tmpdir()` answers `/var/folders/…` while the real path is `/private/var/…`,
  // and a resolve that went through `realpathSync` anywhere on the way comes back in
  // the second spelling. Comparing against one of them called every stub binary in
  // the suite an escape — measured 2026-09-05, twelve of them, all inside the run.
  const insideRun = [RUN_TMP, realpathSync(RUN_TMP)].map((root) => `${root}${path.sep}`);
  let escaped = [];
  const kernelReads = [];
  try {
    escaped = [...new Set(readFileSync(path.join(RUN_TMP, RESOLVED_LOG), 'utf8').split('\n').filter(Boolean))]
      .filter((line) => {
        const [cmd, file] = line.split('\t');
        if (!file || file === '(unresolved)' || insideRun.some((root) => file.startsWith(root))) return false;
        const kernel = recognizeKernelRead(line);
        if (kernel) {
          kernelReads.push(`${cmd} → ${file}: ${kernel.shape}, pid ${kernel.pid} (${kernel.reason})`);
          return false;
        }
        return true;
      })
      .map((line) => {
        const [cmd, file] = line.split('\t');
        return `${cmd} → ${file}`;
      })
      .sort();
  } catch {
    // No trace — no command went through `run` at all. That is a broken run, and the
    // file count below says so; an empty gate must not add a second diagnosis.
  }

  const passed = files.length - failed.length - fullySkipped.length;
  const runMs = Date.now() - runStarted;
  const slow = slowFiles(
    timings.filter((t) => !t.why),
    medians,
    { minDeltaMs: SLOW_MIN_DELTA_MS },
  );
  const run = `${new Date(runStarted).toISOString()}-${process.pid}`;
  const at = new Date().toISOString();
  if (LEDGER)
    try {
      appendLedger(LEDGER, [
        ...timings.map(({ name, ms, why }) => ({
          kind: 'file',
          run,
          at,
          file: name,
          outcome: why ? 'fail' : fullySkipped.includes(name) ? 'skip' : 'pass',
          ms,
        })),
        {
          kind: 'run',
          run,
          at,
          ms: runMs,
          files: files.length,
          failed: failed.length,
          skipped: fullySkipped.length,
          pool: POOL,
          partial: args.length > 0,
        },
      ]);
    } catch (e) {
      console.log(`▸ time ledger not written (${e.message})`);
    }
  console.log(`\n▸ run took ${(runMs / 1000).toFixed(1)} s${LEDGER ? `; time ledger ${LEDGER}` : ''}`);
  if (slow.length) {
    console.log(
      `\n▸ ${slow.length} file${slow.length === 1 ? '' : 's'} took at least twice the median of the` +
        ` time ledger and ${SLOW_MIN_DELTA_MS / 1000} s more:`,
    );
    for (const f of slow)
      console.log(`  ${f.name}: ${(f.ms / 1000).toFixed(1)} s, median ${(f.median / 1000).toFixed(1)} s`);
  }
  const skippedChecks = skipped.reduce((sum, file) => sum + file.lines.length, 0);
  const skippedSummary =
    `${skippedChecks} check${skippedChecks === 1 ? '' : 's'} skipped in ` +
    `${skipped.length} file${skipped.length === 1 ? '' : 's'}`;
  const fullySkippedSummary =
    `${fullySkipped.length} fully skipped file${fullySkipped.length === 1 ? '' : 's'}` +
    ` (0 checks passed): ${fullySkipped.join(', ')}`;
  if (failed.length) {
    console.error(`\n✖ ${failed.length} of ${files.length} files failed, ${passed} passed:`);
    for (const f of failed) {
      console.error(`  ✖ ${f.name} — ${f.why}`);
      console.error(
        `    load average ${f.loadAtStart} at its start, ${f.loadAtEnd} at its end,` + ` on ${CORES} cores`,
      );
      if (f.tail.length) {
        console.error('    output tail:');
        for (const line of f.tail) console.error(`      ${line}`);
      }
    }
    console.error(
      '  the load average is the MACHINE, not this run: a check whose assertion is a' +
        ' wall-clock budget MAY go red because neighbours took the time. That is a candidate, not a' +
        ' verdict — discharge it with that file standalone twice AND on the base commit, exit codes' +
        ' for each; see contributing.md § Suite isolation',
    );
  }
  if (idled.length) {
    console.log(
      `\n⏸ ${idled.length} file${idled.length === 1 ? '' : 's'} idled after the last verdict` +
        ' — a timer or handle outlived the checks (check.mjs IDLE_REPORT_MS):',
    );
    for (const file of idled) console.log(`  ${file.name}: ${file.seconds} s`);
  }
  if (skippedChecks) {
    console.log(`\n↷ ${skippedSummary}:`);
    for (const file of skipped) {
      console.log(`  ${file.name}: ${file.lines.join(' | ')}`);
    }
  }
  if (raised.length) {
    console.error(`\n✖ wardens were raised under this run (${raised.length}) — these processes outlive the run:`);
    for (const line of raised) console.error(`  ✖ ${line}`);
    console.error(
      '  the PROMPTOBUS_WARDEN=off switch is in the shared hygiene.mjs list — the bus command did not read it',
    );
  }
  if (kernelReads.length) {
    console.log(`\n▸ ${kernelReads.length} distinct fixed Darwin kernel read trace(s) outside the run directory:`);
    for (const line of kernelReads.sort()) console.log(`  ▸ ${line}`);
  }
  if (escaped.length) {
    console.error(
      `\n✖ ${escaped.length} command(s) started from outside the run directory — the PATH seal has a hole:`,
    );
    for (const line of escaped) console.error(`  ✖ ${line}`);
    console.error(
      `  the run directory is ${RUN_TMP}; the sealed PATH is ${SEAL_DIR},` +
        ' and its contents are the REACHABLE_BINARIES list in hygiene.mjs',
    );
  }
  if (!passed && !failed.length) console.error('✖ notRun: all checks skipped');
  if (!passed || failed.length || raised.length || escaped.length || heldOver.length) {
    process.exitCode = 1;
    if (fullySkipped.length) console.log(`\n↷ ${fullySkippedSummary}`);
  } else
    console.log(
      `\n${passed}/${files.length} test files passed` +
        (skippedChecks ? `; ${skippedSummary}` : '') +
        (fullySkipped.length ? `; ${fullySkippedSummary}` : ''),
    );
}
