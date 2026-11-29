// Regression on the chain runner (run.mjs). Run: npm test
//
// The subject is runner decisions, not test contents:
//
//   • file timeout — one hung file used to hang `npm test` forever,
//     because the runner waited on the child with no deadline;
//   • warden auto-lift gate — a bus command must not start a process
//     that outlives the run, and a trace of such a lift must paint
//     the run red;
//   • suite-file home — diverted into the run directory, and per file;
//   • pool, serial group, and per-file output buffering.
//
// This cannot be checked on the real runner — it runs the whole suite
// — so a copy in a sandbox is taken, with stub test files next to it.
// The copy is the same code, not a retelling: under the file-timeout
// probe one number is swapped, under the pool probe nothing is swapped.
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check } from './check.mjs';
import { makeSandbox } from './sandbox.mjs';
import { HARNESS_IDENTITY_VARS, INHERITED_VARS, RUN_VARS, applyHygiene, envKey } from './hygiene.mjs';
import { LEDGER_ENV } from './ledger.mjs';
import { privateRunnerCopySource } from './runner-copy.mjs';

const SB = makeSandbox('promptobus-runner-');
const here = path.dirname(fileURLToPath(import.meta.url));
const checkUrl = JSON.stringify(pathToFileURL(path.join(here, 'check.mjs')).href);
const verdictProcess = (body) =>
  spawnSync(process.execPath, ['--input-type=module', '--eval', `import { check, skip } from ${checkUrl}; ${body}`], {
    encoding: 'utf8',
  });
const ordinaryFailure = verdictProcess(
  "check('ordinary failure', false, 'probe'); skip('socket-dependent group', 'listen EPERM: probe');",
);
// This audits check() itself, so its failure cannot depend on the helper under test.
if (ordinaryFailure.status !== 1) process.exitCode = 1;
check(
  ': an ordinary failed verdict stays red when skip exists',
  ordinaryFailure.status === 1 &&
    /✖ ordinary failure — probe/.test(ordinaryFailure.stdout) &&
    /↷ SKIP socket-dependent group — listen EPERM: probe/.test(ordinaryFailure.stdout) &&
    /0\/2 passed, 1 skipped/.test(ordinaryFailure.stdout),
  `status=${ordinaryFailure.status} · ${ordinaryFailure.stdout}`,
);
const explicitSkip = verdictProcess("skip('socket-dependent group', 'listen EPERM: probe');");
check(
  ': an explicit skip is not passed and exits cleanly with its reason',
  explicitSkip.status === 0 &&
    /↷ SKIP socket-dependent group — listen EPERM: probe/.test(explicitSkip.stdout) &&
    /0\/1 passed, 1 skipped/.test(explicitSkip.stdout),
  `status=${explicitSkip.status} · ${explicitSkip.stdout}`,
);

const src = privateRunnerCopySource();
const CAP_MS = 2000;
const copy = src.replace(/const FILE_TIMEOUT_MS = [\d_]+;/, `const FILE_TIMEOUT_MS = ${CAP_MS};`);
// Without this check a swap that missed the constant would go green
// on the real file timeout (`FILE_TIMEOUT_MS` in run.mjs) — i.e. a
// check that checks nothing.
check(
  'file timeout in the copy is swapped — we exercise the shortened one, not the real one',
  copy !== src && copy.includes(`const FILE_TIMEOUT_MS = ${CAP_MS};`),
);

// The runner copy is planted in the sandbox with the hygiene list, its
// module-load apply, and the `$TMPDIR` sweep: the probes import them by
// relative paths. Without the neighbour files, a failed import would
// point at the probe, not at its subject. One hand puts them so
// nothing can be forgotten.
//
// The sweep has its own transitive import — the shared thresholds
// module from a neighbouring directory that is not in the sandbox at
// all. There is no need to drag the whole tree after it: in the copy
// one import line is rewritten to an absolute path to the real module.
// A swap that missed would give a copy that fails on import, so its
// own check watches it — like the file-timeout swap above.
const sweepSrc = readFileSync(path.join(here, 'tmpdir-sweep.mjs'), 'utf8');
const RUNS_MOD = "'../scripts/canary-runs.mjs'";
const sweepCopy = sweepSrc
  .replace(RUNS_MOD, JSON.stringify(pathToFileURL(path.join(here, '..', 'scripts', 'canary-runs.mjs')).href))
  .replace(
    "'./service-test-directory.mjs'",
    JSON.stringify(pathToFileURL(path.join(here, 'service-test-directory.mjs')).href),
  );
check(
  ': thresholds import in the sweep copy is rewritten to the real module',
  sweepCopy !== sweepSrc && !sweepCopy.includes(RUNS_MOD),
);

// The watchdog in the shared helper is swapped the same way the file timeout is,
// and for the same reason: a probe that waited out the real 240 s would be a probe
// nobody runs. Its own check watches the swap — one that missed the constant would
// go green on the real deadline, i.e. on nothing.
const homeSrc = readFileSync(path.join(here, 'home.mjs'), 'utf8');
const WATCHDOG_CAP_MS = 1500;
const homeCopy = homeSrc.replace(/const WATCHDOG_MS = [\d_]+;/, `const WATCHDOG_MS = ${WATCHDOG_CAP_MS};`);
check(
  'watchdog deadline in the helper copy is swapped — we exercise the shortened one, not the real one',
  homeCopy !== homeSrc && homeCopy.includes(`const WATCHDOG_MS = ${WATCHDOG_CAP_MS};`),
);

// The watchdog probe needs the runner deadline WELL above the watchdog's, not just
// above it. The runner's timer starts at `spawn`; the watchdog's starts only once node
// has booted and `home.mjs` has evaluated — measured at 100–400 ms later. The real pair
// absorbs that in 60 s of slack (240 s against 300 s); a 1500/2000 pair has 500 ms, and
// under the two parallel `npm test` runs this suite treats as normal the shift can eat
// it and redden both conditions at once on healthy code. Four seconds of slack costs a
// green run nothing — the fixture still dies at its own 1.5 s — and keeps the
// discrimination: the watchdog must fire FIRST, and be seen to.
const ROOMY_CAP_MS = 6000;
const roomyCopy = src.replace(/const FILE_TIMEOUT_MS = [\d_]+;/, `const FILE_TIMEOUT_MS = ${ROOMY_CAP_MS};`);
check(
  'file timeout in the roomy copy is swapped — the watchdog probe is not racing the runner',
  roomyCopy !== src && roomyCopy.includes(`const FILE_TIMEOUT_MS = ${ROOMY_CAP_MS};`),
);

// Set the idle threshold below both reported durations in the copied helper.
const checkSrc = readFileSync(path.join(here, 'check.mjs'), 'utf8');
const IDLE_CAP_MS = 300;
const checkCopy = checkSrc.replace(
  /export const IDLE_REPORT_MS = [\d_]+;/,
  `export const IDLE_REPORT_MS = ${IDLE_CAP_MS};`,
);
check(
  'idle threshold in the helper copy is swapped — we exercise the shortened one, not the real one',
  checkCopy !== checkSrc && checkCopy.includes(`export const IDLE_REPORT_MS = ${IDLE_CAP_MS};`),
);

function plant(dir, source, { watchdog = false, helper = checkSrc } = {}) {
  writeFileSync(path.join(dir, 'run.mjs'), source);
  copyFileSync(path.join(here, 'hygiene.mjs'), path.join(dir, 'hygiene.mjs'));
  copyFileSync(path.join(here, 'kernel-read-shapes.mjs'), path.join(dir, 'kernel-read-shapes.mjs'));
  writeFileSync(path.join(dir, 'home.mjs'), watchdog ? homeCopy : homeSrc);
  writeFileSync(path.join(dir, 'check.mjs'), helper);
  copyFileSync(path.join(here, 'ledger.mjs'), path.join(dir, 'ledger.mjs'));
  writeFileSync(path.join(dir, 'tmpdir-sweep.mjs'), sweepCopy);
}
plant(SB, copy);

// Hangs in exactly the way the file timeout was created for: an
// unresolved promise with a live event loop. One promise without a
// timer does not hang the file — Node notices an empty loop and exits
// with code 13 (that branch is watched by check.test.mjs); what hangs
// it is what holds the loop: an open watcher, a stdin being read, an
// unanswered subprocess. The timer here stands in for those.
writeFileSync(path.join(SB, 'a-visyachiy.test.mjs'), 'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n');
writeFileSync(path.join(SB, 'b-zhivoy.test.mjs'), "console.log('live file reached the end');\n");

// The probe has its own deadline: a broken file timeout means eternal
// waiting, and without it red would look like a hung suite — i.e. the
// very problem we are fixing.
//
// Not `spawnSync` with its `timeout` and not pipes: a runner taken
// down at the deadline leaves the hung file alive (it was started as
// its own process), and the pipe stays open IN IT — and `spawnSync`
// keeps hanging on a read of an already-dead runner. Mutation-probe
// measure: a sixty-second deadline did not fire in three minutes.
// So output goes to a file, the copy has its own process group
// (`detached`), and at the deadline the whole group is taken down
// at once.
//
// The group holds the runner and no longer holds its files: since
// PB-166 the runner puts each file in a group of ITS own, so that a
// take-down reaches the file's children. That is right for the runner
// and it opens one hole here — the path this deadline exists for, a
// runner whose own file timeout is broken, is exactly the path on
// which the hung fixture could survive the group kill. We have no owned
// identity for that separate group: the timeout stays a failure and its
// cleanup stays unknown, without enumerating unrelated processes.

async function runCopy(dir, env = {}) {
  const log = path.join(dir, 'run.log');
  const fd = openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(dir, 'run.mjs')], {
    stdio: ['ignore', fd, fd],
    detached: true,
    env: { ...process.env, [LEDGER_ENV]: path.join(dir, 'ledger.jsonl'), ...env },
  });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* group already dead */
      }
      console.error(
        `runner fixture timeout: cleanup UNKNOWN after owned group kill; fixture ${dir} may be removed by the outer runner`,
      );
      resolve(null);
    }, 60_000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  closeSync(fd);
  return { status: code, out: readFileSync(log, 'utf8') };
}
const SB_SKIP = makeSandbox('promptobus-runner-skip-');
plant(SB_SKIP, src);
writeFileSync(
  path.join(SB_SKIP, 'a-skip.test.mjs'),
  "import { skip } from './check.mjs';\nskip('socket-dependent group', 'listen EPERM: denied');\n",
);
writeFileSync(path.join(SB_SKIP, 'b-live.test.mjs'), "console.log('unskipped file ran');\n");
const skippedRun = await runCopy(SB_SKIP);
check(
  ': a run with a fully skipped file stays green but names the skip in its summary',
  skippedRun.status === 0 &&
    /2\/2 test files passed; 1 check skipped in 1 file; 1 fully skipped file \(0 checks passed\): a-skip\.test\.mjs/.test(
      skippedRun.out,
    ),
  `status=${skippedRun.status} · ${skippedRun.out.slice(-500)}`,
);
check(
  ': the runner names the skipped file, verdict, and permission reason',
  /a-skip\.test\.mjs: ↷ SKIP socket-dependent group — listen EPERM: denied/.test(skippedRun.out) &&
    /unskipped file ran/.test(skippedRun.out),
  skippedRun.out.slice(-500),
);

const refusedCleanupSource = src.replace(
  'rmSync(RUN_TMP, { recursive: true, force: true });',
  "throw Object.assign(new Error('fixture directory not empty'), { code: 'ENOTEMPTY' });",
);
const cleanupFixture = makeSandbox('promptobus-runner-skip-');
plant(cleanupFixture, refusedCleanupSource);
writeFileSync(path.join(cleanupFixture, 'a-live.test.mjs'), "console.log('fixture ran');\n");
const refusedCleanup = await runCopy(cleanupFixture);
check(
  'a run-directory cleanup failure names the affected path and makes the runner fail',
  refusedCleanupSource !== src &&
    refusedCleanup.status === 1 &&
    /✖ run sandbox cleanup failed for .*promptobus-test-run-.*: fixture directory not empty/.test(refusedCleanup.out) &&
    /1\/1 test files passed/.test(refusedCleanup.out),
  refusedCleanup.out.slice(-750),
);

const SB_IDLE = makeSandbox('promptobus-runner-idle-');
plant(SB_IDLE, src, { helper: checkCopy });
for (const [name, elapsed] of [
  ['a-idle', 1200],
  ['b-idle', 2000],
  ['c-prompt', IDLE_CAP_MS - 1],
]) {
  writeFileSync(
    path.join(SB_IDLE, name + '.test.mjs'),
    "import { check } from './check.mjs';\nlet clock = 1000; Date.now = () => clock;\n" +
      "check('last verdict', true);\n" +
      'clock += ' +
      elapsed +
      ';\n',
  );
}
const idleRun = await runCopy(SB_IDLE);
const idleSection = /\n⏸ (\d+ files? idled after the last verdict.*\n(?: {2}.*\n?)*)/.exec(idleRun.out)?.[1] ?? '';
check(
  'the runner reports both file names with their measured idle durations',
  idleRun.status === 0 &&
    /3\/3 test files passed/.test(idleRun.out) &&
    /^2 files idled after the last verdict/.test(idleSection) &&
    /^ {2}a-idle\.test\.mjs: 1\.2 s$/m.test(idleSection) &&
    /^ {2}b-idle\.test\.mjs: 2\.0 s$/m.test(idleSection),
  `status=${idleRun.status} · ${idleRun.out.slice(-600)}`,
);
check(
  'the runner omits the file that finished before the idle threshold',
  !idleSection.includes('c-prompt.test.mjs'),
  idleSection,
);

// Time ledger: a seeded history sets the hand-out, a width of one makes the print order the
// hand-out order, and the slow threshold is swapped so a 1.5 s fixture crosses it.
const SLOW_CAP_MS = 200;
const slowCopy = src.replace(/const SLOW_MIN_DELTA_MS = [\d_]+;/, `const SLOW_MIN_DELTA_MS = ${SLOW_CAP_MS};`);
check(
  'slow threshold in the copy is swapped — we exercise the shortened one, not the real one',
  slowCopy !== src && slowCopy.includes(`const SLOW_MIN_DELTA_MS = ${SLOW_CAP_MS};`),
);
const SB_LEDGER = makeSandbox('promptobus-runner-ledger-');
plant(SB_LEDGER, slowCopy);
writeFileSync(
  path.join(SB_LEDGER, 'a-long.test.mjs'),
  "import { check } from './check.mjs';\nawait new Promise((r) => { setTimeout(r, 1500); });\ncheck('long', true);\n",
);
writeFileSync(path.join(SB_LEDGER, 'b-new.test.mjs'), "console.log('new file');\n");
writeFileSync(path.join(SB_LEDGER, 'c-short.test.mjs'), "console.log('short file');\n");
writeFileSync(path.join(SB_LEDGER, 'd-red.test.mjs'), "import { check } from './check.mjs';\ncheck('red', false);\n");
const seededLedger = path.join(SB_LEDGER, 'ledger.jsonl');
writeFileSync(
  seededLedger,
  ['r1', 'r2', 'r3']
    .flatMap((run) => [
      { kind: 'file', run, at: run, file: 'a-long.test.mjs', outcome: 'pass', ms: 100 },
      { kind: 'file', run, at: run, file: 'c-short.test.mjs', outcome: 'pass', ms: 5000 },
    ])
    .map((line) => `${JSON.stringify(line)}\n`)
    .join(''),
);
const ledgerRun = await runCopy(SB_LEDGER, { PROMPTOBUS_TEST_POOL: '1' });
const printed = ['b-new', 'd-red', 'c-short', 'a-long'].map((n) => ledgerRun.out.indexOf(`\n▸ ${n}.test.mjs — `));
check(
  ': the pool hands out a file without history first, then from the longest ledger median to the shortest',
  printed.every((at) => at >= 0) && printed.every((at, i) => i === 0 || at > printed[i - 1]),
  `${printed.join(', ')} · ${ledgerRun.out.slice(0, 600)}`,
);
check(
  ': PROMPTOBUS_TEST_POOL sets the pool width',
  /in a pool of 1,/.test(ledgerRun.out) && /▸ pool peak: 1\n/.test(ledgerRun.out),
  ledgerRun.out.slice(0, 600),
);
const written = readFileSync(seededLedger, 'utf8')
  .trim()
  .split('\n')
  .slice(6)
  .map((line) => JSON.parse(line));
const fileLines = written.filter((line) => line.kind === 'file');
const runLine = written.find((line) => line.kind === 'run');
check(
  ': the run appends one ledger line per file with its outcome and time, and one line for the run',
  written.length === 5 &&
    fileLines.length === 4 &&
    new Set(fileLines.map((line) => line.run)).size === 1 &&
    fileLines.find((line) => line.file === 'd-red.test.mjs')?.outcome === 'fail' &&
    fileLines.filter((line) => line.outcome === 'pass').length === 3 &&
    fileLines.find((line) => line.file === 'a-long.test.mjs')?.ms >= 1500 &&
    runLine?.run === fileLines[0].run &&
    runLine.files === 4 &&
    runLine.failed === 1 &&
    runLine.pool === 1 &&
    runLine.partial === false &&
    runLine.ms >= 1500,
  JSON.stringify(written),
);
const slowSection = /\n▸ (\d+ files? took at least twice the median.*\n(?: {2}.*\n?)*)/.exec(ledgerRun.out)?.[1] ?? '';
check(
  ': the summary names a file that took twice its ledger median, and not one that stayed under it',
  ledgerRun.status === 1 &&
    /^1 file took at least twice/.test(slowSection) &&
    /\n {2}a-long\.test\.mjs: \d+\.\d s, median 0\.1 s/.test(slowSection) &&
    !slowSection.includes('c-short'),
  `status=${ledgerRun.status} · ${ledgerRun.out.slice(-600)}`,
);
const refusedWidth = await runCopy(SB_LEDGER, { PROMPTOBUS_TEST_POOL: '0' });
check(
  ': an invalid pool width refuses before any file starts',
  refusedWidth.status === 1 &&
    /✖ PROMPTOBUS_TEST_POOL=0: the pool width is a whole number from 1 to 99/.test(refusedWidth.out) &&
    !/▸ [a-d]-[a-z]+\.test\.mjs — /.test(refusedWidth.out) &&
    readFileSync(seededLedger, 'utf8').trim().split('\n').length === 11,
  refusedWidth.out.slice(-400),
);

writeFileSync(
  path.join(SB_SKIP, 'c-red.test.mjs'),
  "import { check } from './check.mjs';\ncheck('ordinary failure', false, 'probe');\n",
);
const skippedRedRun = await runCopy(SB_SKIP);
check(
  ': a red run ends by naming every fully skipped file too',
  skippedRedRun.status === 1 &&
    skippedRedRun.out.trimEnd().endsWith('↷ 1 fully skipped file (0 checks passed): a-skip.test.mjs'),
  `status=${skippedRedRun.status} · ${skippedRedRun.out.slice(-500)}`,
);

const { status, out: all } = await runCopy(SB);

check(
  'hung file is taken down at the file timeout, not waited on forever',
  status !== null,
  `runner did not exit in 60 s · ${all.slice(-300)}`,
);
check(
  'the taken-down file is named and named hung, not "did not start"',
  /a-visyachiy\.test\.mjs — failed \(did not finish in 2 s — taken down as hung\)/.test(all) &&
    !/did not start/.test(all),
  all.slice(-500),
);
check(
  'the run is red — a hang does not pass as success',
  status === 1 && /1 of 2 files failed/.test(all),
  `status=${status} ${all.slice(-300)}`,
);
// The chain does not stop on the taken-down file: the rest must still
// run, otherwise the file timeout would hide the picture the same way
// as stopping on the first failure.
check('the next file of the chain is still run', /live file reached the end/.test(all), all.slice(-300));
// Negative control of the auto-lift gate: nobody left a trace — the
// gate must stay silent, otherwise red below would only prove that it
// always goes red.
check(': without an auto-lift trace the gate stays silent', !/wardens were raised/.test(all), all.slice(-300));

// Three places, each failing on its own; the shape is asserted, not a value — the run does
// not choose its own load. Why the runner prints it: contributing.md § Worker path, gates.
const LOAD = String.raw`\d+\.\d\d \d+\.\d\d \d+\.\d\d`;
check(
  ': the run names its cores and the load average before the pool and before the serial group',
  new RegExp(`▸ \\d+ cores, load average ${LOAD} before the pool`).test(all) &&
    new RegExp(`▸ load average ${LOAD} before the serial group`).test(all),
  all
    .split('\n')
    .filter((l) => /load average/.test(l))
    .join(' | ') || '(no load line at all)',
);
check(
  ': a failed file carries the load at its start and at its end, and how to read it',
  new RegExp(`load average ${LOAD} at its start, ${LOAD} at its end, on \\d+ cores`).test(all) &&
    /the load average is the MACHINE, not this run/.test(all),
  all
    .split('\n')
    .filter((l) => /at its start|is the MACHINE/.test(l))
    .join(' | ') || '(no per-file load)',
);

// --- warden auto-lift gate -----------------------------------
//
// A real lift is not needed here and is harmful: it would start a
// detached process that outlives the run — exactly what the rule
// forbids. The subject is the runner decision, not bus behaviour, so
// a stub file writes the trace itself, the same way the lift point
// does: it appends a line to the file from `PROMPTOBUS_WARDEN_TRACE`.
// The copy of the runner sets the variable, and it points into the
// COPY run directory — this probe's trace does not enter the real run.
const SB2 = makeSandbox('promptobus-runner-raised-');
plant(SB2, copy);
writeFileSync(
  path.join(SB2, 'a-podnyal.test.mjs'),
  "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.PROMPTOBUS_WARDEN_TRACE, 'warden auto-lift · task probe · pid 4242\\n');\n" +
    "console.log('file with a trace reached the end');\n",
);

// Suite-file home is diverted into the run directory. We ask the stub
// file for it, not ourselves: this file's home was swapped by the same
// runner, and a check against itself would pass without the swap. The
// file goes green and does not touch the failed counter — neighbouring
// trace checks do not depend on it.
//
// The same file also asks the rest of the hygiene list: the warden
// switch and this session's contact point. Asking them without setup
// is pointless — on a machine without a live session the variables
// are already absent, and the check would go green on nothing. So the
// runner copy is started with them set on purpose: the runner must
// cover them with its list, not inherit them.
writeFileSync(
  path.join(SB2, 'b-dom.test.mjs'),
  "import os from 'node:os';\n" +
    "console.log(`HOME: ${os.homedir()} :: ${process.env.USERPROFILE ?? ''} :: ${process.env.CLAUDE_CONFIG_DIR ?? '(dropped)'}`);\n" +
    "console.log('SOCKET-PARENT: ' + (process.env.PROMPTOBUS_TEST_SOCKET_PARENT ?? '(dropped)'));\n" +
    'console.log(`HYGIENE: ${process.env.PROMPTOBUS_WARDEN} :: ' +
    "${process.env.CLAUDE_CODE_MESSAGING_SOCKET ?? '(dropped)'} :: " +
    "${process.env.CLAUDE_CODE_MESSAGING_TOKEN ?? '(dropped)'} :: " +
    "${process.env.PROMPTOBUS_E2E_ROOT ?? '(dropped)'} :: " +
    "${process.env.PROMPTOBUS_ROLE ?? '(dropped)'} :: " +
    "${process.env.PROMPTOBUS_TASK ?? '(dropped)'} :: " +
    "${process.env.PROMPTOBUS_HOME ?? '(dropped)'}`);\n" +
    `console.log('HARNESS: ' + ${JSON.stringify(HARNESS_IDENTITY_VARS)}.map((name) => process.env[name] ?? '(dropped)').join(' :: '));\n` +
    "console.log(`NAMES: ${Object.keys(process.env).sort().join(',')}`);\n" +
    // The sealed PATH, asked from inside a suite file for the same reason home is:
    // this file's own PATH was sealed by the same runner, and a check against itself
    // would pass without the seal. The file reports the PATH it was handed and, for
    // two lists of names, which of them actually resolve on it — a harness binary
    // must resolve NOWHERE, and the reachable ones must still be there, otherwise the
    // seal would be "green because the suite cannot run anything at all".
    "import { existsSync } from 'node:fs';\n" +
    "import path from 'node:path';\n" +
    'const resolves = (n) => process.env.PATH.split(path.delimiter)\n' +
    '  .some((d) => d && existsSync(path.join(d, n)));\n' +
    "const hit = (names) => names.filter(resolves).join(',') || '(none)';\n" +
    'console.log(`SEAL: ${process.env.PATH} :: ' +
    "${hit(['claude', 'cursor', 'cursor-agent', 'agent', 'codex', 'tmux'])} :: " +
    "${hit(['git', 'node', 'sh'])}`);\n" +
    // The Cursor driver finds tmux on PATH and then in its install directories, which
    // no PATH seal covers: asked through the real module, from inside the sealed file.
    `const persist = await import(${JSON.stringify(pathToFileURL(path.join(here, '..', 'lib', 'cursor-persist.js')).href)});\n` +
    "console.log(`TMUX: ${persist.tmuxBin() ?? '(none)'} :: ${persist.tmux(['-V']).error?.message ?? '(ran)'} :: " +
    "${persist.searchPath().dirs.join(' ; ')}`);\n",
);

// Keep the second hygiene apply in its own file. If the broad runner probe above
// imported home.mjs, that apply would sanitize the neighbouring variables itself
// and let their runner assertions pass even when run.mjs leaked them.
writeFileSync(
  path.join(SB2, 'c-nested.test.mjs'),
  "import './home.mjs';\n" +
    "import os from 'node:os';\n" +
    "console.log(`NESTED: ${process.env.CLAUDE_CONFIG_DIR ?? '(dropped)'} :: ${os.homedir()}`);\n",
);

// Names on no list, one of each kind a host or a person leaves in a session: a foreign service's
// lever and home, a product location override, and two tools' locations. None may reach a suite file.
const FOREIGN_AMBIENT = {
  FOREIGN_SERVICE_STOP_GATE: '0',
  FOREIGN_SERVICE_HOME: '/net/takogo/servisa',
  PROMPTOBUS_SERVICE_HOME: '/net/takogo/shared-service',
  PROMPTOBUS_CURSOR_USER_HOME: '/net/takogo/kursora/.cursor',
  GIT_DIR: '/net/takogo/repo/.git',
  npm_config_userconfig: '/net/takogo/.npmrc',
};
const raised = await runCopy(SB2, {
  PROMPTOBUS_WARDEN: 'on',
  CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/poddelnyy-probe.sock',
  CLAUDE_CODE_MESSAGING_TOKEN: 'tok-probe',
  ...FOREIGN_AMBIENT,
  // Inherited: without one name that must arrive, an emptied environment would pass as a closed one.
  TZ: 'UTC',
  PROMPTOBUS_E2E_ROOT: '/net/takogo/kataloga',
  // Participant identity: under a mechanism worker and reviewer it
  // stands in the session environment before `npm test`, so the runner
  // copy is started with it set on purpose — on a machine without such
  // a session the variables are already absent, and the check would
  // go green on nothing. Home points at a directory that does not
  // exist: if the runner did not drop it, the run would look for the
  // task journal there, and on a real machine — in the live bus
  // journal.
  PROMPTOBUS_ROLE: 'worker:proba',
  PROMPTOBUS_TASK: 'proba-t20260902-000000',
  PROMPTOBUS_HOME: '/net/takogo/doma/.promptobus',
  ...Object.fromEntries(HARNESS_IDENTITY_VARS.map((name, index) => [name, `foreign-${index}`])),
  // Claude Code config directory: the harness puts it on a worker
  // session, and from there stall parse would read the state of a
  // person's live sessions. Points at a directory that does not exist.
  CLAUDE_CONFIG_DIR: '/net/takogo/konfiga/.claude',
});
check(
  ': an auto-lift trace paints the run red, even though the files passed',
  raised.status === 1 && /file with a trace reached the end/.test(raised.out) && !/files failed/.test(raised.out),
  `status=${raised.status} ${raised.out.slice(-400)}`,
);
check(
  ': the gate names the count, the trace line itself, and the switch',
  /wardens were raised under this run \(1\)/.test(raised.out) &&
    /pid 4242/.test(raised.out) &&
    /PROMPTOBUS_WARDEN=off/.test(raised.out),
  raised.out.slice(-400),
);

// --- the user home does not reach a suite file ----------------------
//
// A suite file spawns the real CLI, and the CLI writes its registries
// and the model-routing cache under home. The real home is
// visible from here as `os.userInfo().homedir` — that record comes
// from the system, not the environment, so the swap does not move it
// and the check stays honest.
const [homeSeen = '', profileSeen = '', cfgSeen = ''] = (raised.out.match(/HOME: (.+)/)?.[1] ?? '').split(' :: ');
check(
  ': a suite file sees home inside the run directory, not the real one',
  /promptobus-test-run-[^\n]*[\\/]home-[^\n\\/]+$/.test(homeSeen) && homeSeen !== os.userInfo().homedir,
  `suite file home: ${homeSeen || '(unnamed)'}`,
);
// Windows looks at USERPROFILE, POSIX at HOME, and swapping only one
// of the two would leave a hole on the other platform entirely.
check(
  ': USERPROFILE is diverted to the same place as HOME',
  profileSeen === homeSeen && profileSeen !== '',
  `USERPROFILE: ${profileSeen || '(empty)'}`,
);
// Claude Code config directory — the same place as home: participant
// stall parse reads `jobs/<id>/state.json` from it, and a leaked
// worker-session variable would send it into the state of a person's
// live sessions. The runner copy received the variable with a path
// that does not exist.
check(
  ': CLAUDE_CONFIG_DIR is diverted into the run directory — stall parse does not read a person home',
  homeSeen !== '' && cfgSeen === path.join(homeSeen, '.claude'),
  `CLAUDE_CONFIG_DIR=${cfgSeen || '(unnamed)'} · home ${homeSeen || '(unnamed)'}`,
);
// A separate suite file imports home.mjs and applies hygiene a second time. It
// must inherit the same live diversion, not drop it during its module-load apply.
const [nestedCfgSeen = '', nestedHomeSeen = ''] = (raised.out.match(/NESTED: (.+)/)?.[1] ?? '').split(' :: ');
check(
  ': a nested hygiene apply keeps the runner-issued Claude config diversion',
  nestedHomeSeen !== '' && nestedCfgSeen === path.join(nestedHomeSeen, '.claude'),
  `CLAUDE_CONFIG_DIR=${nestedCfgSeen || '(unnamed)'} · home ${nestedHomeSeen || '(unnamed)'}`,
);

// --- PATH is sealed: an unstubbed name reaches nothing ---------------
//
// Sandboxing `HOME` and `TMPDIR` seals nothing by itself — a child escapes through
// PATH. The live case: `spawn` resolved the Cursor driver's declared tool name
// through the standalone host, which hands the name back without searching, and
// `run('cursor')` found the operator's own `~/.local/bin/cursor` and waited on
// `cursor mcp enable`. The stand had stubbed `agent`, the name the driver documents
// (PB-2).
//
// So the runner hands children a PATH of exactly ONE directory — the seal, holding a
// symlink per binary `REACHABLE_BINARIES` names. Stub directories are prepended to
// that, and files that compose their own `${BIN}:${PATH}` compose it from the sealed
// one. Three things are asked, and each fails on its own: that the PATH is the seal
// and nothing else, that no harness binary resolves on it, and that the reachable
// ones still do — without the last one a seal that linked nothing would read as a
// success.
const [pathSeen = '', harnessSeen = '', reachableSeen = ''] = (raised.out.match(/SEAL: (.+)/)?.[1] ?? '').split(' :: ');
check(
  ': the runner hands a suite file one PATH directory — the seal, inside the run',
  pathSeen !== '' && !pathSeen.includes(path.delimiter) && /promptobus-test-run-[^\n]*[\\/]seal$/.test(pathSeen),
  `PATH: ${pathSeen || '(unnamed)'}`,
);
check(
  ': no harness binary resolves on the sealed PATH — an unstubbed name fails, it does not find the machine',
  harnessSeen === '(none)',
  `resolved harness binaries: ${harnessSeen || '(unnamed)'}`,
);
check(
  ': the binaries the suite may reach are still there — the seal links, it does not empty',
  reachableSeen === 'git,node,sh',
  `resolved reachable binaries: ${reachableSeen || '(unnamed)'}`,
);
const [tmuxSeen = '', tmuxRunSeen = '', searchSeen = ''] = (raised.out.match(/TMUX: (.+)/)?.[1] ?? '').split(' :: ');
check(
  ': an unstubbed tmux is not found under the seal — the Cursor search does not reach a machine tmux',
  tmuxSeen === '(none)' && /^not found in PATH or in the known install locations/.test(tmuxRunSeen),
  `tmux: ${tmuxSeen || '(unnamed)'} · run: ${tmuxRunSeen || '(unnamed)'}`,
);
check(
  ': every directory the Cursor binary search walks is inside the run — the install list is sealed too',
  searchSeen !== '' && searchSeen.split(' ; ').every((dir) => /promptobus-test-run-/.test(dir)),
  `searched: ${searchSeen || '(unnamed)'}`,
);

// --- nothing started from outside the run directory -----------------
//
// The seal is a property, and this is the gate that watches it: every command `run`
// resolved is appended to `PROMPTOBUS_EXEC_TRACE` by the child that ran it
// ([exec.js](../lib/exec.js)), and the runner refuses a run in which any of those
// paths lies outside its own run directory. Its own sandbox, like the auto-lift
// probe above: a real escape cannot be staged without launching something from the
// machine, which is the thing forbidden — so the stub writes the trace line itself,
// exactly as `run` writes it.
const SBESC = makeSandbox('promptobus-runner-escaped-');
plant(SBESC, copy);
writeFileSync(
  path.join(SBESC, 'a-escaped.test.mjs'),
  "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.PROMPTOBUS_EXEC_TRACE, 'cursor\\t/Users/probe/.local/bin/cursor\\n');\n" +
    "appendFileSync(process.env.PROMPTOBUS_EXEC_TRACE, 'git\\t(unresolved)\\n');\n" +
    "console.log('file with an escape reached the end');\n",
);
const escapedRun = await runCopy(SBESC);
check(
  ': a command resolved outside the run directory paints the run red, even though the files passed',
  escapedRun.status === 1 &&
    /file with an escape reached the end/.test(escapedRun.out) &&
    !/files failed/.test(escapedRun.out),
  `status=${escapedRun.status} ${escapedRun.out.slice(-400)}`,
);
check(
  ': the escape gate names the count, the command and the path it resolved to',
  /1 command\(s\) started from outside the run directory/.test(escapedRun.out) &&
    /cursor → \/Users\/probe\/\.local\/bin\/cursor/.test(escapedRun.out),
  escapedRun.out.slice(-400),
);
// Negative control: a name that resolved NOWHERE is the seal working, not a hole.
// Without this the gate could be "everything in the trace is an escape", and a run
// in which the seal did its job would go red for doing it.
check(
  ': a name that resolved nowhere is not counted — that is the seal working',
  !/git → /.test(escapedRun.out) && /1 command\(s\)/.test(escapedRun.out),
  escapedRun.out.slice(-400),
);

// --- the hygiene list is applied in full ------------------
//
// Home is only one item on the list, and a check of one item would
// stay silent about a dropped neighbour. The runner copy received the
// switch in the on position and a stub wake point: it must cover both.
const [wdnSeen = '', sockSeen = '', tokenSeen = '', e2eSeen = '', roleSeen = '', taskSeen = '', busHomeSeen = ''] = (
  raised.out.match(/HYGIENE: (.+)/)?.[1] ?? ''
).split(' :: ');
const harnessIdentitySeen = (raised.out.match(/HARNESS: (.+)/)?.[1] ?? '').split(' :: ');
check(
  'the copied runner gives each file the private temporary directory for short service sockets',
  raised.out.includes('SOCKET-PARENT: ' + realpathSync(SB2) + '\n'),
  raised.out.match(/SOCKET-PARENT: .+/)?.[0],
);
check(
  ': the runner drops every ambient harness identity before a fixture installs its own',
  harnessIdentitySeen.length === HARNESS_IDENTITY_VARS.length &&
    harnessIdentitySeen.every((value) => value === '(dropped)'),
  JSON.stringify(
    Object.fromEntries(HARNESS_IDENTITY_VARS.map((name, i) => [name, harnessIdentitySeen[i] ?? '(missing)'])),
  ),
);
check(
  ': the runner kills warden auto-lift and drops the session contact point',
  wdnSeen === 'off' && sockSeen === '(dropped)' && tokenSeen === '(dropped)',
  `PROMPTOBUS_WARDEN=${wdnSeen || '(unnamed)'} · socket=${sockSeen} · token=${tokenSeen}`,
);
// The list is closed, not a list of known leaks: the copy was started with names no list knows, and
// a suite file must see none of them, nothing off the two lists, and still the inherited `TZ`.
const namesSeen = (raised.out.match(/NAMES: (.*)/)?.[1] ?? '').split(',').filter(Boolean);
const foreignSeen = Object.keys(FOREIGN_AMBIENT).filter((name) => namesSeen.includes(name));
check(
  ': an ambient name on no list does not reach a suite file — a foreign lever, a location override, a tool location',
  namesSeen.length > 0 && foreignSeen.length === 0,
  `reached: ${foreignSeen.join(', ') || '(none)'} · seen: ${namesSeen.join(',') || '(nothing)'}`,
);
const listed = new Set([...INHERITED_VARS, ...RUN_VARS].map(envKey));
const unlisted = namesSeen.filter((name) => !listed.has(envKey(name)));
check(
  ': every name a suite file sees is inherited or issued by the run',
  namesSeen.length > 0 && unlisted.length === 0,
  `off both lists: ${unlisted.join(', ') || '(none)'}`,
);
check(
  ': an inherited name still reaches the file — the list filters, it does not empty',
  namesSeen.includes('TZ'),
  `seen: ${namesSeen.join(',') || '(nothing)'}`,
);
// The apply every suite file makes at load (home.mjs) filters the same way, without a runner above it.
const loadApply = applyHygiene({ ...FOREIGN_AMBIENT, TZ: 'UTC' });
check(
  ': the module-load apply drops the same foreign names and keeps the inherited one',
  Object.keys(FOREIGN_AMBIENT).every((name) => !(name in loadApply)) && loadApply.TZ === 'UTC',
  JSON.stringify(loadApply),
);
// The root of the mechanism under test is set by the release canary,
// and only it. Left in the environment after a hand run, it silently
// sends the whole suite onto a foreign tree: the script resolves the
// binary, the store, and the driver from it.
check(
  ': the runner drops the root of the mechanism under test',
  e2eSeen === '(dropped)',
  `PROMPTOBUS_E2E_ROOT=${e2eSeen || '(unnamed)'}`,
);
// Participant identity: spawn
// itself puts it into the session environment, and under a mechanism
// worker it stands there before `npm test`. The leak costs more than
// the neighbours: `PROMPTOBUS_HOME` beats a home search from cwd, and
// a suite file that does not declare its own home would go work in
// the LIVE bus journal of the workspace. All three are checked: a
// dropped pair without the third would leave a hole exactly where it
// costs the most.
check(
  ': the runner drops participant identity — role, task, and bus home',
  roleSeen === '(dropped)' && taskSeen === '(dropped)' && busHomeSeen === '(dropped)',
  `PROMPTOBUS_ROLE=${roleSeen || '(unnamed)'} · PROMPTOBUS_TASK=${taskSeen || '(unnamed)'}` +
    ` · PROMPTOBUS_HOME=${busHomeSeen || '(unnamed)'}`,
);

// --- pool, serial group, and output buffering ------------------------
//
// Three decisions at once, and all three are visible only from
// outside: pool files go concurrently, the serial group goes after
// the pool and one by one, each file's output is printed as one
// piece. The copy here is unpatched — the subject is exactly the
// real `POOL` and `SERIAL`, and swapped they would test the swap.
//
// Serial-group membership is read from the source, not repeated here
// as a list: a copy of the list would drift from the runner the same
// way hygiene drifted.
const SERIAL_NAMES = (() => {
  try {
    return JSON.parse(
      (src.match(/const SERIAL = (\[[^\]]*\]);/)?.[1] ?? '').replace(/,\s*(?=\])/g, '').replace(/'/g, '"'),
    );
  } catch {
    return null;
  }
})();
check(
  ': the serial group is named in the runner as a list of names and it was read',
  Array.isArray(SERIAL_NAMES) && SERIAL_NAMES.length > 0,
  JSON.stringify(SERIAL_NAMES),
);
// The group is a list of file names, and a renamed file would slip
// into the pool in silence — under the load it was taken out of.
// Red here is cheaper than a flaky test in a month.
const strayNames = (SERIAL_NAMES ?? []).filter((n) => !readdirSync(here).includes(n));
check(
  ': every serial-group file is in the suite directory',
  strayNames.length === 0,
  `not in the directory: ${strayNames.join(', ')}`,
);

const SB3 = makeSandbox('promptobus-runner-pool-');
plant(SB3, src);
const TIMES = path.join(SB3, 'times');
mkdirSync(TIMES);
// A stub file marks its real bounds on disk and prints three lines
// with pauses. The pauses are for the buffering verdict: without them
// neighbour lines would not have time to interleave into foreign
// output — contiguous output would only prove there was nothing to
// print. Pool concurrency is not judged by these stamps: Date.now()
// in the child measures when it got CPU.
const probe = (name) =>
  writeFileSync(
    path.join(SB3, name),
    "import { writeFileSync } from 'node:fs';\n" +
      'const start = Date.now();\n' +
      'const pause = () => new Promise((r) => { setTimeout(r, 120); });\n' +
      `for (let i = 1; i <= 3; i += 1) { console.log('${name} ' + i); await pause(); }\n` +
      `writeFileSync(${JSON.stringify(path.join(TIMES, `${name}.json`))}, ` +
      'JSON.stringify({ start, end: Date.now() }));\n',
  );

// Pool width is computed by the same formula as in the runner. There
// are exactly as many stub files as lanes, but no more than three:
// the probe requires that ALL of them be live at once, and four files
// on two lanes would paint a sound runner red. The cap of three is
// the cost of the probe: more files do not prove the same parallelism.
const POOL_HERE = Math.max(1, Math.min(6, os.cpus().length - 2));
const POOLED = ['p-1.test.mjs', 'p-2.test.mjs', 'p-3.test.mjs'].slice(0, Math.min(3, POOL_HERE));
for (const name of [...POOLED, ...(SERIAL_NAMES ?? [])]) probe(name);
const pooled = await runCopy(SB3);
const peakLive = Number(pooled.out.match(/pool peak: (\d+)/)?.[1]);
check(
  ': the pool probe ran in full — there is something to judge',
  pooled.status === 0 && Number.isInteger(peakLive),
  `status=${pooled.status} peak=${peakLive} ${pooled.out.slice(-400)}`,
);

// The mark is read softly: the file may not be there at all — the
// runner did not start the stub file, or it failed before the write.
// An exception from here would take the whole test file, and red
// would arrive as an abort without a verdict, i.e. without the name
// of what broke.
const at = (name) => {
  try {
    return JSON.parse(readFileSync(path.join(TIMES, `${name}.json`), 'utf8'));
  } catch {
    return null;
  }
};
const poolTimes = POOLED.map(at);
const serialTimes = (SERIAL_NAMES ?? []).map(at);
const noMark = [...POOLED, ...(SERIAL_NAMES ?? [])].filter((name) => at(name) === null);
check(
  ': every stub file marked its bounds — there is something to judge by',
  noMark.length === 0,
  `no mark: ${noMark.join(', ') || '—'}`,
);

// A one-lane machine the probe names outright, rather than staying
// silent about having checked nothing. It is named, not failed: on a
// machine that cannot give a second lane there is nothing to measure,
// and a red verdict there says the runner is broken when it is the
// hardware that is small. A machine wide enough to be measured and a
// pool that still collapsed to one lane is the real defect, and that
// one does fail.
const WIDE_ENOUGH = os.cpus().length >= 4;
check(
  WIDE_ENOUGH
    ? ': this machine pool is wider than one lane — there is parallelism to measure'
    : ': parallelism was NOT measured — this machine is too small to give a second lane',
  WIDE_ENOUGH ? POOL_HERE >= 2 : true,
  `${os.cpus().length} cores — pool is ${POOL_HERE} lanes`,
);
const starts = (list) => list.filter(Boolean).map((t) => t.start);
const ends = (list) => list.filter(Boolean).map((t) => t.end);
// Peak — how many children the runner held in `live` right after
// spawn, not an intersection of wall-clock windows. Windows go red
// when the scheduler spread the children, while the lanes are all
// open: the counter does not know about machine neighbours.
check(
  ': pool files go concurrently, not one by one',
  peakLive === POOLED.length,
  `peak ${peakLive} at ${POOLED.length} files on ${POOL_HERE} lanes: ${JSON.stringify(poolTimes)}`,
);

const lastPool = Math.max(...ends(poolTimes), 0);
// An empty mark list is printed as a word, not zero: `Math.min()`
// with no arguments returns infinity, and with an added zero —
// zero, and the red detail would lie about the start time.
const bound = (pick, list) => (list.length ? pick(...list) : '(no marks)');
check(
  ': the serial group starts after the last pool file',
  poolTimes.every(Boolean) && serialTimes.every(Boolean) && Math.min(...starts(serialTimes)) >= lastPool,
  `pool ended ${bound(Math.max, ends(poolTimes))}, ` + `group started ${bound(Math.min, starts(serialTimes))}`,
);
check(
  ': inside the serial group files do not overlap — they have no neighbours',
  serialTimes.every(Boolean) &&
    [...serialTimes].sort((a, b) => a.start - b.start).every((t, i, all) => i === 0 || t.start >= all[i - 1].end),
  JSON.stringify(serialTimes),
);

// Buffering: a file's lines must sit contiguously. We count blocks,
// not file order — output split by a neighbour gives a second block
// with the same name.
const marks = pooled.out
  .split('\n')
  .map((l) => l.match(/^(\S+\.test\.mjs) [123]$/)?.[1])
  .filter(Boolean);
const blocks = marks.filter((name, i) => i === 0 || marks[i - 1] !== name);
check(
  ': file lines are printed contiguously — output is buffered per file',
  marks.length === 3 * (POOLED.length + (SERIAL_NAMES ?? []).length) && blocks.length === new Set(blocks).size,
  `${marks.length} lines · ${blocks.join(',')}`,
);

// --- the exit code does not truncate the buffer --------------------------------------
//
// File output goes through `process.stdout.write`, and on macOS a
// pipe write is async: `process.exit()` at the runner tail takes the
// process before the pipe drains, and the tail of the last printed
// buffers vanishes — exactly what the buffers were created for.
// Probe measure: a stub file prints four thousand lines and goes
// red; through `process.exit(1)` 1586 of 4000 lines reach the
// reader, through `process.exitCode` — all four thousand, three
// times out of three.
//
// A pipe is safe here, unlike in `runCopy`: there are no hung files
// in this sandbox, and nobody is left to hold it open after the
// runner dies.
//
// The probe is platform-specific by subject. Node writes to a pipe
// asynchronously on macOS and Windows and synchronously on Linux —
// there is no truncate there at all, and the probe works as a
// negative control: it is green on sound code and on `process.exit`.
// Only the machine where the problem lives makes it red, and that
// is lawful — the gate is held by developers on macOS.
const SB4 = makeSandbox('promptobus-runner-pipe-');
plant(SB4, src);
const LINES = 4000;
writeFileSync(
  path.join(SB4, 'a-mnogo.test.mjs'),
  `for (let i = 0; i < ${LINES}; i += 1) console.log('output line number ' + i);\n` + 'process.exit(1);\n',
);
// Own deadline, for the same reason as `runCopy`: the probe starts
// the runner, and a hung runner without a file timeout hangs the
// whole suite file — and red would look like a hang, i.e. the
// problem that was being fixed.
const piped = spawnSync(process.execPath, [path.join(SB4, 'run.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
const arrived = (piped.stdout ?? '').split('\n').filter((l) => l.startsWith('output line number ')).length;
check(
  ': a red run finishes the buffer into the pipe, and does not cut it off on exit',
  arrived === LINES && piped.status === 1,
  `${arrived} of ${LINES} lines arrived, code ${piped.status}`,
);

// --- a take-down reaches the file's children ------------------------------------------
//
// `child.kill` signals one process. A suite file spawns them by the dozen — the
// real CLI, git, stub binaries, a nested runner — and whatever it had started when
// the deadline fired used to be reparented to `init` and stay on the machine. The
// card's own table holds two pairs of exactly that shape: a file process and its
// child runner, both at `PPID 1`, both older than the run (PB-166).
//
// The child is found by a mark in its own command line, never by program name: a
// second `npm test` on the same machine is the normal state, and `node` is the most
// common name on it. The mark carries this file's pid, so two probes running at once
// do not see each other — the register of machine-wide reads in
// [run.mjs](run.mjs) asks for exactly that.
const SB5 = makeSandbox('promptobus-runner-kids-');
plant(SB5, copy);
const KID_MARK = `pb166-kid-${process.pid}`;
// The child announces itself by writing its pid, and that file is a POSITIVE CONTROL
// rather than bookkeeping. Without it "nothing is left at PPID 1" is also green when
// the child never started — a `node -e` that died on its own is equally absent from
// `ps`, and the check would pass having checked nothing. The two neighbouring swap
// guards in this file exist for the same reason: a probe must first prove it has a
// subject.
const KID_PID_FILE = path.join(SB5, 'kid.pid');
// The mark goes in the child's source, not in `process.title`: `ps` prints argv, and
// a title rewrite is a platform courtesy rather than a contract.
writeFileSync(
  path.join(SB5, 'a-s-detmi.test.mjs'),
  "import { spawn } from 'node:child_process';\n" +
    // `import()`, not `require`: the child inherits a cwd under a `"type": "module"`
    // package, where `node -e` has no `require` at all — written with one first, and
    // the positive control below caught it on the first run, which is what it is for.
    `spawn(process.execPath, ['-e', '/* ${KID_MARK} */ import("node:fs").then(fs =>` +
    // One `JSON.stringify`, not two: the inner source sits inside single quotes in the
    // generated file, so the path needs quoting exactly once. Stringified twice it became
    // a path with literal quote characters in its name and the write went nowhere.
    ` fs.writeFileSync(${JSON.stringify(KID_PID_FILE)}, String(process.pid)));` +
    ` setInterval(() => {}, 1000);'],\n` +
    "  { stdio: 'ignore' });\n" +
    'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n',
);
const kids = await runCopy(SB5);
check(
  ': the file that spawned children is itself taken down at the deadline',
  kids.status === 1 && /a-s-detmi\.test\.mjs — failed \(did not finish in 2 s — taken down as hung\)/.test(kids.out),
  `status=${kids.status} ${kids.out.slice(-400)}`,
);
// Positive control, and it must pass before the verdict below means anything.
let kidPid = null;
try {
  kidPid = Number(readFileSync(KID_PID_FILE, 'utf8').trim());
} catch {
  /* never started */
}
check(
  ': the marked child really did start — otherwise "nothing is left" checks nothing',
  Number.isInteger(kidPid) && kidPid > 0,
  `pid file: ${kidPid ?? '(absent)'}`,
);
const readKid = () =>
  Number.isInteger(kidPid) && kidPid > 0
    ? spawnSync('ps', ['-p', String(kidPid), '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
    : null;
const markedLines = (result) => (result?.stdout ?? '').split('\n').filter((l) => l.includes(KID_MARK));
const reapingDeadline = Date.now() + 1500;
let kidRead = readKid();
while (markedLines(kidRead).length && Date.now() < reapingDeadline) {
  await new Promise((r) => {
    setTimeout(r, 25);
  });
  kidRead = readKid();
}
const kidLines = markedLines(kidRead);
check(
  ': and its child goes with it — nothing is left at PPID 1',
  !!kidRead && !kidRead.error && !kidRead.stderr?.trim() && [0, 1].includes(kidRead.status) && kidLines.length === 0,
  kidLines.join(' · ') || `status=${kidRead?.status} error=${kidRead?.error?.message ?? kidRead?.stderr ?? '(none)'}`,
);
// Whatever survived is this probe's own litter: leaving it would be the very leak
// under test. Nothing to kill on sound code — the check above is already green.
for (const line of kidLines) {
  const pid = Number(line.trim().split(/\s+/)[0]);
  if (pid === kidPid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

// --- the watchdog in the shared helper ------------------------------------------------
//
// The runner protects a run. A file run BY HAND — `node test/<file>.test.mjs`, the
// form the mutation-probe rule prescribes — has no runner at all, and when the
// session that started it dies it becomes an orphan nothing will collect. The
// watchdog in [home.mjs](home.mjs) is what covers that form, and every suite file
// imports the helper, so it needs no edit in any of them.
//
// Asked twice, because the two forms fail differently. Under a runner the file must
// be REPORTED rather than silently taken down; by hand there is nobody to report to
// and the file itself must go, with a diagnosis and a non-zero code.
const SB6 = makeSandbox('promptobus-runner-watchdog-');
plant(SB6, roomyCopy, { watchdog: true });
// Holds the loop with a timer and never resolves — the same shape as the hung file
// above, and the shape an unclosed socket or a live child leaves behind. The helper
// import is what arms the watchdog, and it is the whole of the file's protection.
writeFileSync(
  path.join(SB6, 'a-storozh.test.mjs'),
  "import './home.mjs';\n" +
    "console.log('checks are done, the loop is not');\n" +
    'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n',
);
// The sound neighbour IMPORTS the helper, and that import is what makes it a control
// rather than decoration. Written without it first, and the probe said so: dropping
// `.unref()` from the watchdog left every check here green, because a file that never
// arms the timer cannot observe it. A negative control has to sit on the same
// mechanism as the thing it controls for.
writeFileSync(path.join(SB6, 'b-zhivoy.test.mjs'), "import './home.mjs';\nconsole.log('live file reached the end');\n");
const watched = await runCopy(SB6);
check(
  ': under a run the watchdog fires before the runner deadline, so the file is reported and not just killed',
  /✖ watchdog: still alive 1\.5 s after start/.test(watched.out) &&
    /a-storozh\.test\.mjs — failed \(code 1\)/.test(watched.out) &&
    !/taken down as hung/.test(watched.out),
  watched.out.slice(-600),
);
check(
  ': the report names what holds the event loop, which a blind SIGKILL never does',
  /what holds the loop: .*Timeout/.test(watched.out),
  watched.out.slice(-600),
);
check(
  ': the run is red and the rest of the chain still runs',
  watched.status === 1 && /live file reached the end/.test(watched.out),
  `status=${watched.status} ${watched.out.slice(-300)}`,
);

// By hand: no runner, no deadline above the file, nobody to notice. This is the form
// the orphans came from, and the watchdog has to close it on its own.
const byHand = spawnSync(process.execPath, [path.join(SB6, 'a-storozh.test.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
check(
  ': run by hand the file ends itself — it does not wait for a parent that is not there',
  byHand.status === 1 && byHand.signal === null,
  `status=${byHand.status} signal=${byHand.signal}`,
);
// Both readings must be in the text, not just one. The watchdog cannot tell unfinished
// work from a leaked handle, so a message that named only the second would accuse a file
// that is merely slow — which is the defect review finding 1 was about.
check(
  ': and says why, on stderr, past the console a suite file may have swapped',
  /✖ watchdog: still alive 1\.5 s after start/.test(byHand.stderr ?? '') &&
    /Either the work is not done/.test(byHand.stderr ?? '') &&
    /something holds the loop\s+open/.test(byHand.stderr ?? ''),
  (byHand.stderr ?? '').slice(-400),
);
// Negative control, and the one that guards the single word the whole design rests
// on. Without `unref` the timer holds the loop open by itself, so EVERY suite file
// would sit out the deadline and then exit 1 — all 55 of them, since all 55 import
// this helper. That is not a tuning regression, it is the suite going unusable, and
// this file is where it has to be caught.
const sound = spawnSync(process.execPath, [path.join(SB6, 'b-zhivoy.test.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
check(
  ': a sound file pays nothing for the watchdog — it exits 0, at once, and says nothing',
  sound.status === 0 && !/watchdog/.test(`${sound.stdout ?? ''}${sound.stderr ?? ''}`),
  `status=${sound.status} ${(sound.stderr ?? '').slice(-200)}`,
);
