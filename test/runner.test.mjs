import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSandbox } from './sandbox.mjs';
import { HARNESS_IDENTITY_VARS, INHERITED_VARS, RUN_VARS, applyHygiene, envKey } from './hygiene.mjs';
import { testArgs, testFiles } from './discovery.mjs';
import { LEDGER_ENV, appendLedger, fileMedians, readLedger } from './ledger.mjs';
import { privateRunnerCopySource } from './runner-copy.mjs';

const SB = makeSandbox('promptobus-runner-');
const here = path.dirname(fileURLToPath(import.meta.url));
function verdictProcess(body) {
  const metadata = path.join(SB, 'summary.json');
  writeFileSync(path.join(SB, 'case.mjs'), "import test from 'node:test'; " + body);
  writeFileSync(metadata, '');
  const result = spawnSync(process.execPath, testArgs(SB, 'case.mjs', metadata), { encoding: 'utf8' });
  return { ...result, verdict: JSON.parse(readFileSync(metadata, 'utf8')) };
}

const src = privateRunnerCopySource();
const CAP_MS = 2000;
const copy = src.replace(/const FILE_TIMEOUT_MS = [\d_]+;/, `const FILE_TIMEOUT_MS = ${CAP_MS};`);
await test('file timeout in the copy is swapped — we exercise the shortened one, not the real one', () =>
  assert.ok(copy !== src && copy.includes(`const FILE_TIMEOUT_MS = ${CAP_MS};`)));

const sweepSrc = readFileSync(path.join(here, 'tmpdir-sweep.mjs'), 'utf8');
const RUNS_MOD = "'../scripts/canary-runs.mjs'";
const sweepCopy = sweepSrc
  .replace(RUNS_MOD, JSON.stringify(pathToFileURL(path.join(here, '..', 'scripts', 'canary-runs.mjs')).href))
  .replace(
    "'./service-test-directory.mjs'",
    JSON.stringify(pathToFileURL(path.join(here, 'service-test-directory.mjs')).href),
  );
await test('thresholds import in the sweep copy is rewritten to the real module', () =>
  assert.ok(sweepCopy !== sweepSrc && !sweepCopy.includes(RUNS_MOD)));

const homeSrc = readFileSync(path.join(here, 'home.mjs'), 'utf8');
const WATCHDOG_CAP_MS = 1500;
const homeCopy = homeSrc.replace(/const WATCHDOG_MS = [\d_]+;/, `const WATCHDOG_MS = ${WATCHDOG_CAP_MS};`);
await test('watchdog deadline in the helper copy is swapped — we exercise the shortened one, not the real one', () =>
  assert.ok(homeCopy !== homeSrc && homeCopy.includes(`const WATCHDOG_MS = ${WATCHDOG_CAP_MS};`)));

const ROOMY_CAP_MS = 6000;
const roomyCopy = src.replace(/const FILE_TIMEOUT_MS = [\d_]+;/, `const FILE_TIMEOUT_MS = ${ROOMY_CAP_MS};`);
await test('file timeout in the roomy copy is swapped — the watchdog probe is not racing the runner', () =>
  assert.ok(roomyCopy !== src && roomyCopy.includes(`const FILE_TIMEOUT_MS = ${ROOMY_CAP_MS};`)));

// Set the idle threshold below both reported durations in the copied helper.
const reporterSrc = readFileSync(path.join(here, 'verdict.mjs'), 'utf8');
const IDLE_CAP_MS = 300;
const reporterCopy = reporterSrc.replace(/const IDLE_REPORT_MS = [\d_]+;/, `const IDLE_REPORT_MS = ${IDLE_CAP_MS};`);
await test('idle threshold in the helper copy is swapped — we exercise the shortened one, not the real one', () =>
  assert.ok(reporterCopy !== reporterSrc && reporterCopy.includes(`const IDLE_REPORT_MS = ${IDLE_CAP_MS};`)));

function plant(dir, source, { watchdog = false, helper = reporterSrc } = {}) {
  writeFileSync(path.join(dir, 'run.mjs'), source);
  copyFileSync(path.join(here, 'hygiene.mjs'), path.join(dir, 'hygiene.mjs'));
  copyFileSync(path.join(here, 'kernel-read-shapes.mjs'), path.join(dir, 'kernel-read-shapes.mjs'));
  writeFileSync(path.join(dir, 'home.mjs'), watchdog ? homeCopy : homeSrc);
  writeFileSync(path.join(dir, 'verdict.mjs'), helper);
  for (const file of ['ledger.mjs', 'discovery.mjs']) copyFileSync(path.join(here, file), path.join(dir, file));
  writeFileSync(path.join(dir, 'tmpdir-sweep.mjs'), sweepCopy);
}
plant(SB, copy);
const skipCase = "test('socket-dependent group', {skip:'listen EPERM: probe'}, () => {});";
const skipped = [['socket-dependent group', 'listen EPERM: probe']];
await test('an ordinary failed verdict stays red when skip exists', () => {
  const result = verdictProcess("test('ordinary failure', () => { throw Error('probe'); });" + skipCase);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /✖ ordinary failure/);
  assert.match(result.stdout, /probe/);
  assert.doesNotMatch(result.stderr, /abort:/);
  assert.deepEqual(result.verdict, { passed: 0, skips: skipped });
});
await test('an explicit skip is not passed and exits cleanly with its reason', () => {
  const result = verdictProcess(skipCase);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.verdict, { passed: 0, skips: skipped });
});

writeFileSync(path.join(SB, 'a-visyachiy.test.mjs'), 'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n');
writeFileSync(
  path.join(SB, 'b-zhivoy.test.mjs'),
  "import test from 'node:test'; test('live file reached the end', () => {});\n",
);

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
  "import test from 'node:test'; test('socket-dependent group',{skip:'listen EPERM: denied'},()=>{});\n",
);
writeFileSync(
  path.join(SB_SKIP, 'b-live.test.mjs'),
  "import test from 'node:test'; test('unskipped file ran', () => {});\n",
);
const skippedRun = await runCopy(SB_SKIP);
await test('a run with a fully skipped file stays green but names the skip in its summary', () =>
  assert.ok(
    skippedRun.status === 0 &&
      /1\/2 test files passed; 1 check skipped in 1 file; 1 fully skipped file \(0 checks passed\): a-skip\.test\.mjs/.test(
        skippedRun.out,
      ),
    `status=${skippedRun.status} · ${skippedRun.out.slice(-500)}`,
  ));
await test('the runner names the skipped file, verdict, and permission reason', () =>
  assert.ok(
    /a-skip\.test\.mjs: ↷ SKIP socket-dependent group — listen EPERM: denied/.test(skippedRun.out) &&
      /unskipped file ran/.test(skippedRun.out),
    skippedRun.out.slice(-500),
  ));

const refusedCleanupSource = src.replace(
  'rmSync(RUN_TMP, { recursive: true, force: true });',
  "throw Object.assign(new Error('fixture directory not empty'), { code: 'ENOTEMPTY' });",
);
const cleanupFixture = makeSandbox('promptobus-runner-skip-');
plant(cleanupFixture, refusedCleanupSource);
writeFileSync(
  path.join(cleanupFixture, 'a-live.test.mjs'),
  "import test from 'node:test'; test('fixture ran', () => {});\n",
);
const refusedCleanup = await runCopy(cleanupFixture);
await test('a run-directory cleanup failure names the affected path and makes the runner fail', () =>
  assert.ok(
    refusedCleanupSource !== src &&
      refusedCleanup.status === 1 &&
      /✖ run sandbox cleanup failed for .*promptobus-test-run-.*: fixture directory not empty/.test(
        refusedCleanup.out,
      ) &&
      /1\/1 test files passed/.test(refusedCleanup.out),
    refusedCleanup.out.slice(-750),
  ));

const SB_IDLE = makeSandbox('promptobus-runner-idle-');
plant(SB_IDLE, src, { helper: reporterCopy });
for (const [name, elapsed] of [
  ['a-idle', 1200],
  ['b-idle', 2000],
  ['c-prompt', IDLE_CAP_MS - 1],
]) {
  writeFileSync(
    path.join(SB_IDLE, name + '.test.mjs'),
    "import test from 'node:test';\nlet clock = 1000; Date.now = () => clock;\n" +
      `await test('last verdict', () => {}); setImmediate(() => {clock += ${elapsed}});`,
  );
}
const idleRun = await runCopy(SB_IDLE);
const idleSection = /\n⏸ (\d+ files? idled after the last verdict.*\n(?: {2}.*\n?)*)/.exec(idleRun.out)?.[1] ?? '';
await test('the runner reports both file names with their measured idle durations', () =>
  assert.ok(
    idleRun.status === 0 &&
      /3\/3 test files passed/.test(idleRun.out) &&
      /^2 files idled after the last verdict/.test(idleSection) &&
      /^ {2}a-idle\.test\.mjs: 1\.2 s$/m.test(idleSection) &&
      /^ {2}b-idle\.test\.mjs: 2\.0 s$/m.test(idleSection),
    `status=${idleRun.status} · ${idleRun.out.slice(-600)}`,
  ));
await test('the runner omits the file that finished before the idle threshold', () =>
  assert.ok(!idleSection.includes('c-prompt.test.mjs'), idleSection));

// Time ledger: a seeded history sets the hand-out, a width of one makes the print order the
// hand-out order, and the slow threshold is swapped so a 1.5 s fixture crosses it.
const SLOW_CAP_MS = 200;
const slowCopy = src.replace(/const SLOW_MIN_DELTA_MS = [\d_]+;/, `const SLOW_MIN_DELTA_MS = ${SLOW_CAP_MS};`);
await test('slow threshold in the copy is swapped — we exercise the shortened one, not the real one', () =>
  assert.ok(slowCopy !== src && slowCopy.includes(`const SLOW_MIN_DELTA_MS = ${SLOW_CAP_MS};`)));
const SB_LEDGER = makeSandbox('promptobus-runner-ledger-');
plant(SB_LEDGER, slowCopy);
writeFileSync(
  path.join(SB_LEDGER, 'a-long.test.mjs'),
  "import test from 'node:test';\nawait new Promise((r) => { setTimeout(r, 1500); });\ntest('long', () => {});\n",
);
writeFileSync(path.join(SB_LEDGER, 'b-new.test.mjs'), "import test from 'node:test'; test('new file', () => {});\n");
writeFileSync(
  path.join(SB_LEDGER, 'c-short.test.mjs'),
  "import test from 'node:test'; test('short file', () => {});\n",
);
writeFileSync(
  path.join(SB_LEDGER, 'd-red.test.mjs'),
  "import test from 'node:test';\ntest('red', () => {throw Error('red')});\n",
);
const seededLedger = path.join(SB_LEDGER, 'ledger.jsonl');
await test('CI compaction keeps the last eight runs and preserves the dispatch medians', () => {
  const file = path.join(SB_LEDGER, 'cache.jsonl');
  const runs = Array.from({ length: 10 }, (_, i) => `run-${i}`);
  writeFileSync(file, 'broken\n');
  for (const [ms, run] of runs.entries()) {
    appendLedger(file, [
      { kind: 'file', run, file: 'a', outcome: 'pass', ms },
      { kind: 'file', run, file: 'b', outcome: ms % 2 ? 'pass' : 'skip', ms },
      { kind: 'run', run, files: 2 },
    ]);
  }
  const before = readLedger(file);
  const compact = spawnSync(process.execPath, [path.join(here, 'ledger.mjs'), '--compact'], {
    env: { ...process.env, [LEDGER_ENV]: file },
    encoding: 'utf8',
  });
  assert.equal(compact.status, 0, compact.stderr);
  const after = readLedger(file);
  assert.equal(before.lines.length, 30);
  assert.equal(after.broken, 0);
  assert.deepEqual(after.lines, before.lines.slice(6));
  assert.deepEqual(fileMedians(after.lines), fileMedians(before.lines));
});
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
await test('the pool hands out a file without history first, then from the longest ledger median to the shortest', () =>
  assert.ok(
    printed.every((at) => at >= 0) && printed.every((at, i) => i === 0 || at > printed[i - 1]),
    `${printed.join(', ')} · ${ledgerRun.out.slice(0, 600)}`,
  ));
await test('PROMPTOBUS_TEST_POOL sets the pool width', () =>
  assert.ok(
    /in a pool of 1,/.test(ledgerRun.out) && /▸ pool peak: 1\n/.test(ledgerRun.out),
    ledgerRun.out.slice(0, 600),
  ));
const written = readFileSync(seededLedger, 'utf8')
  .trim()
  .split('\n')
  .slice(6)
  .map((line) => JSON.parse(line));
const fileLines = written.filter((line) => line.kind === 'file');
const runLine = written.find((line) => line.kind === 'run');
await test('the run appends one ledger line per file with its outcome and time, and one line for the run', () =>
  assert.ok(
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
  ));
const slowSection = /\n▸ (\d+ files? took at least twice the median.*\n(?: {2}.*\n?)*)/.exec(ledgerRun.out)?.[1] ?? '';
await test('the summary names a file that took twice its ledger median, and not one that stayed under it', () =>
  assert.ok(
    ledgerRun.status === 1 &&
      /^1 file took at least twice/.test(slowSection) &&
      /\n {2}a-long\.test\.mjs: \d+\.\d s, median 0\.1 s/.test(slowSection) &&
      !slowSection.includes('c-short'),
    `status=${ledgerRun.status} · ${ledgerRun.out.slice(-600)}`,
  ));
const refusedWidth = await runCopy(SB_LEDGER, { PROMPTOBUS_TEST_POOL: '0' });
await test('an invalid pool width refuses before any file starts', () =>
  assert.ok(
    refusedWidth.status === 1 &&
      /✖ PROMPTOBUS_TEST_POOL=0: the pool width is a whole number from 1 to 99/.test(refusedWidth.out) &&
      !/▸ [a-d]-[a-z]+\.test\.mjs — /.test(refusedWidth.out) &&
      readFileSync(seededLedger, 'utf8').trim().split('\n').length === 11,
    refusedWidth.out.slice(-400),
  ));

writeFileSync(
  path.join(SB_SKIP, 'c-red.test.mjs'),
  `import test from 'node:test';
   await test('first completed', () => {});
   await test('first native', () => {});
   await new Promise(setImmediate);
   await test('last native', () => process.exit(0));`,
);
const skippedRedRun = await runCopy(SB_SKIP);
await test('an interrupted final scenario fails even after two completed tests', () => {
  assert.equal(skippedRedRun.status, 1, skippedRedRun.out);
  assert.match(skippedRedRun.out, /✔ first completed/);
  assert.match(skippedRedRun.out, /✔ first native/);
  assert.match(skippedRedRun.out, /notRun: premature exit/);
  assert.match(skippedRedRun.out, /c-red[.]test[.]mjs — failed /);
});
await test('a red run ends by naming every fully skipped file too', () =>
  assert.ok(
    skippedRedRun.status === 1 &&
      skippedRedRun.out.trimEnd().endsWith('↷ 1 fully skipped file (0 checks passed): a-skip.test.mjs'),
    `status=${skippedRedRun.status} · ${skippedRedRun.out.slice(-500)}`,
  ));

const { status, out: all } = await runCopy(SB);

await test('hung file is taken down at the file timeout, not waited on forever', () =>
  assert.ok(status !== null, `runner did not exit in 60 s · ${all.slice(-300)}`));
await test('the taken-down file is named and named hung, not "did not start"', () =>
  assert.ok(
    /a-visyachiy\.test\.mjs — failed \(did not finish in 2 s — taken down as hung\)/.test(all) &&
      !/did not start/.test(all),
    all.slice(-500),
  ));
await test('the run is red — a hang does not pass as success', () =>
  assert.ok(status === 1 && /1 of 2 files failed/.test(all), `status=${status} ${all.slice(-300)}`));
await test('the next file of the chain is still run', () =>
  assert.ok(/live file reached the end/.test(all), all.slice(-300)));
await test('without an auto-lift trace the gate stays silent', () =>
  assert.ok(!/wardens were raised/.test(all), all.slice(-300)));

// Three places, each failing on its own; the shape is asserted, not a value — the run does
// not choose its own load. Why the runner prints it: contributing.md § Worker path, gates.
const LOAD = String.raw`\d+\.\d\d \d+\.\d\d \d+\.\d\d`;
await test('the run names its cores and the load average before the pool and before the serial group', () =>
  assert.ok(
    new RegExp(`▸ \\d+ cores, load average ${LOAD} before the pool`).test(all) &&
      new RegExp(`▸ load average ${LOAD} before the serial group`).test(all),
    all
      .split('\n')
      .filter((l) => /load average/.test(l))
      .join(' | ') || '(no load line at all)',
  ));
await test('a failed file carries the load at its start and at its end, and how to read it', () =>
  assert.ok(
    new RegExp(`load average ${LOAD} at its start, ${LOAD} at its end, on \\d+ cores`).test(all) &&
      /the load average is the MACHINE, not this run/.test(all),
    all
      .split('\n')
      .filter((l) => /at its start|is the MACHINE/.test(l))
      .join(' | ') || '(no per-file load)',
  ));

const SB2 = makeSandbox('promptobus-runner-raised-');
plant(SB2, copy);
writeFileSync(
  path.join(SB2, 'a-podnyal.test.mjs'),
  "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.PROMPTOBUS_WARDEN_TRACE, 'warden auto-lift · task probe · pid 4242\\n');\n" +
    "import test from 'node:test'; test('file with a trace reached the end', () => {});\n",
);

writeFileSync(
  path.join(SB2, 'b-dom.test.mjs'),
  "import os from 'node:os';\n" +
    "import { test } from \'node:test\'; test(\'record environment\', () => {});\nconsole.log(`HOME: ${os.homedir()} :: ${process.env.USERPROFILE ?? ''} :: ${process.env.CLAUDE_CONFIG_DIR ?? '(dropped)'}`);\n" +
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

writeFileSync(
  path.join(SB2, 'c-nested.test.mjs'),
  "import './home.mjs';\n" +
    "import os from 'node:os';\n" +
    "import { test } from \'node:test\'; test(\'record environment\', () => {});\nconsole.log(`NESTED: ${process.env.CLAUDE_CONFIG_DIR ?? '(dropped)'} :: ${os.homedir()}`);\n",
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
  PROMPTOBUS_ROLE: 'worker:proba',
  PROMPTOBUS_TASK: 'proba-t20260902-000000',
  PROMPTOBUS_HOME: '/net/takogo/doma/.promptobus',
  ...Object.fromEntries(HARNESS_IDENTITY_VARS.map((name, index) => [name, `foreign-${index}`])),
  CLAUDE_CONFIG_DIR: '/net/takogo/konfiga/.claude',
});
await test('an auto-lift trace paints the run red, even though the files passed', () =>
  assert.ok(
    raised.status === 1 && /file with a trace reached the end/.test(raised.out) && !/files failed/.test(raised.out),
    `status=${raised.status} ${raised.out.slice(-400)}`,
  ));
await test('the gate names the count, the trace line itself, and the switch', () =>
  assert.ok(
    /wardens were raised under this run \(1\)/.test(raised.out) &&
      /pid 4242/.test(raised.out) &&
      /PROMPTOBUS_WARDEN=off/.test(raised.out),
    raised.out.slice(-400),
  ));

const [homeSeen = '', profileSeen = '', cfgSeen = ''] = (raised.out.match(/HOME: (.+)/)?.[1] ?? '').split(' :: ');
await test('a suite file sees home inside the run directory, not the real one', () =>
  assert.ok(
    /promptobus-test-run-[^\n]*[\\/]home-[^\n\\/]+$/.test(homeSeen) && homeSeen !== os.userInfo().homedir,
    `suite file home: ${homeSeen || '(unnamed)'}`,
  ));
// Windows looks at USERPROFILE, POSIX at HOME, and swapping only one
// of the two would leave a hole on the other platform entirely.
await test('USERPROFILE is diverted to the same place as HOME', () =>
  assert.ok(profileSeen === homeSeen && profileSeen !== '', `USERPROFILE: ${profileSeen || '(empty)'}`));
await test('CLAUDE_CONFIG_DIR is diverted into the run directory — stall parse does not read a person home', () =>
  assert.ok(
    homeSeen !== '' && cfgSeen === path.join(homeSeen, '.claude'),
    `CLAUDE_CONFIG_DIR=${cfgSeen || '(unnamed)'} · home ${homeSeen || '(unnamed)'}`,
  ));
// A separate suite file imports home.mjs and applies hygiene a second time. It
// must inherit the same live diversion, not drop it during its module-load apply.
const [nestedCfgSeen = '', nestedHomeSeen = ''] = (raised.out.match(/NESTED: (.+)/)?.[1] ?? '').split(' :: ');
await test('a nested hygiene apply keeps the runner-issued Claude config diversion', () =>
  assert.ok(
    nestedHomeSeen !== '' && nestedCfgSeen === path.join(nestedHomeSeen, '.claude'),
    `CLAUDE_CONFIG_DIR=${nestedCfgSeen || '(unnamed)'} · home ${nestedHomeSeen || '(unnamed)'}`,
  ));

const [pathSeen = '', harnessSeen = '', reachableSeen = ''] = (raised.out.match(/SEAL: (.+)/)?.[1] ?? '').split(' :: ');
await test('the runner hands a suite file one PATH directory — the seal, inside the run', () =>
  assert.ok(
    pathSeen !== '' && !pathSeen.includes(path.delimiter) && /promptobus-test-run-[^\n]*[\\/]seal$/.test(pathSeen),
    `PATH: ${pathSeen || '(unnamed)'}`,
  ));
await test('no harness binary resolves on the sealed PATH — an unstubbed name fails, it does not find the machine', () =>
  assert.ok(harnessSeen === '(none)', `resolved harness binaries: ${harnessSeen || '(unnamed)'}`));
await test('the binaries the suite may reach are still there — the seal links, it does not empty', () =>
  assert.ok(reachableSeen === 'git,node,sh', `resolved reachable binaries: ${reachableSeen || '(unnamed)'}`));
const [tmuxSeen = '', tmuxRunSeen = '', searchSeen = ''] = (raised.out.match(/TMUX: (.+)/)?.[1] ?? '').split(' :: ');
await test('an unstubbed tmux is not found under the seal — the Cursor search does not reach a machine tmux', () =>
  assert.ok(
    tmuxSeen === '(none)' && /^not found in PATH or in the known install locations/.test(tmuxRunSeen),
    `tmux: ${tmuxSeen || '(unnamed)'} · run: ${tmuxRunSeen || '(unnamed)'}`,
  ));
await test('every directory the Cursor binary search walks is inside the run — the install list is sealed too', () =>
  assert.ok(
    searchSeen !== '' && searchSeen.split(' ; ').every((dir) => /promptobus-test-run-/.test(dir)),
    `searched: ${searchSeen || '(unnamed)'}`,
  ));

const SBESC = makeSandbox('promptobus-runner-escaped-');
plant(SBESC, copy);
writeFileSync(
  path.join(SBESC, 'a-escaped.test.mjs'),
  "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.PROMPTOBUS_EXEC_TRACE, 'cursor\\t/Users/probe/.local/bin/cursor\\n');\n" +
    "appendFileSync(process.env.PROMPTOBUS_EXEC_TRACE, 'git\\t(unresolved)\\n');\n" +
    "import test from 'node:test'; test('file with an escape reached the end', () => {});\n",
);
const escapedRun = await runCopy(SBESC);
await test('a command resolved outside the run directory paints the run red, even though the files passed', () =>
  assert.ok(
    escapedRun.status === 1 &&
      /file with an escape reached the end/.test(escapedRun.out) &&
      !/files failed/.test(escapedRun.out),
    `status=${escapedRun.status} ${escapedRun.out.slice(-400)}`,
  ));
await test('the escape gate names the count, the command and the path it resolved to', () =>
  assert.ok(
    /1 command\(s\) started from outside the run directory/.test(escapedRun.out) &&
      /cursor → \/Users\/probe\/\.local\/bin\/cursor/.test(escapedRun.out),
    escapedRun.out.slice(-400),
  ));
await test('a name that resolved nowhere is not counted — that is the seal working', () =>
  assert.ok(!/git → /.test(escapedRun.out) && /1 command\(s\)/.test(escapedRun.out), escapedRun.out.slice(-400)));

const [wdnSeen = '', sockSeen = '', tokenSeen = '', e2eSeen = '', roleSeen = '', taskSeen = '', busHomeSeen = ''] = (
  raised.out.match(/HYGIENE: (.+)/)?.[1] ?? ''
).split(' :: ');
const harnessIdentitySeen = (raised.out.match(/HARNESS: (.+)/)?.[1] ?? '').split(' :: ');
await test('the copied runner gives each file the private temporary directory for short service sockets', () =>
  assert.ok(
    raised.out.includes('SOCKET-PARENT: ' + realpathSync(SB2) + '\n'),
    raised.out.match(/SOCKET-PARENT: .+/)?.[0],
  ));
await test('the runner drops every ambient harness identity before a fixture installs its own', () =>
  assert.ok(
    harnessIdentitySeen.length === HARNESS_IDENTITY_VARS.length &&
      harnessIdentitySeen.every((value) => value === '(dropped)'),
    JSON.stringify(
      Object.fromEntries(HARNESS_IDENTITY_VARS.map((name, i) => [name, harnessIdentitySeen[i] ?? '(missing)'])),
    ),
  ));
await test('the runner kills warden auto-lift and drops the session contact point', () =>
  assert.ok(
    wdnSeen === 'off' && sockSeen === '(dropped)' && tokenSeen === '(dropped)',
    `PROMPTOBUS_WARDEN=${wdnSeen || '(unnamed)'} · socket=${sockSeen} · token=${tokenSeen}`,
  ));
// The list is closed, not a list of known leaks: the copy was started with names no list knows, and
// a suite file must see none of them, nothing off the two lists, and still the inherited `TZ`.
const namesSeen = (raised.out.match(/NAMES: (.*)/)?.[1] ?? '').split(',').filter(Boolean);
const foreignSeen = Object.keys(FOREIGN_AMBIENT).filter((name) => namesSeen.includes(name));
await test('an ambient name on no list does not reach a suite file — a foreign lever, a location override, a tool location', () =>
  assert.ok(
    namesSeen.length > 0 && foreignSeen.length === 0,
    `reached: ${foreignSeen.join(', ') || '(none)'} · seen: ${namesSeen.join(',') || '(nothing)'}`,
  ));
const listed = new Set([...INHERITED_VARS, ...RUN_VARS].map(envKey));
const unlisted = namesSeen.filter((name) => !listed.has(envKey(name)));
await test('every name a suite file sees is inherited or issued by the run', () =>
  assert.ok(namesSeen.length > 0 && unlisted.length === 0, `off both lists: ${unlisted.join(', ') || '(none)'}`));
await test('an inherited name still reaches the file — the list filters, it does not empty', () =>
  assert.ok(namesSeen.includes('TZ'), `seen: ${namesSeen.join(',') || '(nothing)'}`));
// The apply every suite file makes at load (home.mjs) filters the same way, without a runner above it.
const loadApply = applyHygiene({ ...FOREIGN_AMBIENT, TZ: 'UTC' });
await test('the module-load apply drops the same foreign names and keeps the inherited one', () =>
  assert.ok(
    Object.keys(FOREIGN_AMBIENT).every((name) => !(name in loadApply)) && loadApply.TZ === 'UTC',
    JSON.stringify(loadApply),
  ));
await test('the runner drops the root of the mechanism under test', () =>
  assert.ok(e2eSeen === '(dropped)', `PROMPTOBUS_E2E_ROOT=${e2eSeen || '(unnamed)'}`));
await test('the runner drops participant identity — role, task, and bus home', () =>
  assert.ok(
    roleSeen === '(dropped)' && taskSeen === '(dropped)' && busHomeSeen === '(dropped)',
    `PROMPTOBUS_ROLE=${roleSeen || '(unnamed)'} · PROMPTOBUS_TASK=${taskSeen || '(unnamed)'}` +
      ` · PROMPTOBUS_HOME=${busHomeSeen || '(unnamed)'}`,
  ));

const SERIAL_NAMES = (() => {
  try {
    return JSON.parse(
      (src.match(/const SERIAL = (\[[^\]]*\]);/)?.[1] ?? '').replace(/,\s*(?=\])/g, '').replace(/'/g, '"'),
    );
  } catch {
    return null;
  }
})();
await test('the serial group is named in the runner as a list of names and it was read', () =>
  assert.ok(Array.isArray(SERIAL_NAMES) && SERIAL_NAMES.length > 0, JSON.stringify(SERIAL_NAMES)));
const names = testFiles(here).map((file) => path.posix.basename(file));
const strayNames = (SERIAL_NAMES ?? []).filter((n) => !names.includes(n));
await test('every serial-group file is in the suite directory', () =>
  assert.ok(strayNames.length === 0, `not in the directory: ${strayNames.join(', ')}`));

const SB3 = makeSandbox('promptobus-runner-pool-');
plant(SB3, src);
const TIMES = path.join(SB3, 'times');
mkdirSync(TIMES);
const probe = (name) => {
  const dir = SERIAL_NAMES?.includes(name) ? path.join(SB3, 'integration/serial') : SB3;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, name),
    "import { writeFileSync } from 'node:fs';\n" +
      "import { test } from 'node:test'; test('record environment', () => {});\nconst start = Date.now();\n" +
      'const pause = () => new Promise((r) => { setTimeout(r, 120); });\n' +
      `for (let i = 1; i <= 3; i += 1) { console.log('${name} ' + i); await pause(); }\n` +
      `writeFileSync(${JSON.stringify(path.join(TIMES, `${name}.json`))}, ` +
      'JSON.stringify({ start, end: Date.now() }));\n',
  );
};
const POOL_HERE = Math.max(1, Math.min(6, os.cpus().length - 2));
const POOLED = ['p-1.test.mjs', 'p-2.test.mjs', 'p-3.test.mjs'].slice(0, Math.min(3, POOL_HERE));
for (const name of [...POOLED, ...(SERIAL_NAMES ?? [])]) probe(name);
const pooled = await runCopy(SB3);
const peakLive = Number(pooled.out.match(/pool peak: (\d+)/)?.[1]);
await test('the pool probe ran in full — there is something to judge', () =>
  assert.ok(
    pooled.status === 0 && Number.isInteger(peakLive),
    `status=${pooled.status} peak=${peakLive} ${pooled.out.slice(-400)}`,
  ));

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
await test('every stub file marked its bounds — there is something to judge by', () =>
  assert.ok(noMark.length === 0, `no mark: ${noMark.join(', ') || '—'}`));

const WIDE_ENOUGH = os.cpus().length >= 4;
await test(
  WIDE_ENOUGH
    ? ': this machine pool is wider than one lane — there is parallelism to measure'
    : ': parallelism was NOT measured — this machine is too small to give a second lane',
  () => assert.ok(WIDE_ENOUGH ? POOL_HERE >= 2 : true, `${os.cpus().length} cores — pool is ${POOL_HERE} lanes`),
);
const starts = (list) => list.filter(Boolean).map((t) => t.start);
const ends = (list) => list.filter(Boolean).map((t) => t.end);
await test('pool files go concurrently, not one by one', () =>
  assert.ok(
    peakLive === POOLED.length,
    `peak ${peakLive} at ${POOLED.length} files on ${POOL_HERE} lanes: ${JSON.stringify(poolTimes)}`,
  ));

const lastPool = Math.max(...ends(poolTimes), 0);
const bound = (pick, list) => (list.length ? pick(...list) : '(no marks)');
await test('the serial group starts after the last pool file', () =>
  assert.ok(
    poolTimes.every(Boolean) && serialTimes.every(Boolean) && Math.min(...starts(serialTimes)) >= lastPool,
    `pool ended ${bound(Math.max, ends(poolTimes))}, ` + `group started ${bound(Math.min, starts(serialTimes))}`,
  ));
await test('inside the serial group files do not overlap — they have no neighbours', () =>
  assert.ok(
    serialTimes.every(Boolean) &&
      [...serialTimes].sort((a, b) => a.start - b.start).every((t, i, all) => i === 0 || t.start >= all[i - 1].end),
    JSON.stringify(serialTimes),
  ));

const marks = pooled.out
  .split('\n')
  .map((l) => l.match(/^(\S+\.test\.mjs) [123]$/)?.[1])
  .filter(Boolean);
const blocks = marks.filter((name, i) => i === 0 || marks[i - 1] !== name);
await test('file lines are printed contiguously — output is buffered per file', () =>
  assert.ok(
    marks.length === 3 * (POOLED.length + (SERIAL_NAMES ?? []).length) && blocks.length === new Set(blocks).size,
    `${marks.length} lines · ${blocks.join(',')}`,
  ));

const SB4 = makeSandbox('promptobus-runner-pipe-');
plant(SB4, src);
const LINES = 4000;
writeFileSync(
  path.join(SB4, 'a-mnogo.test.mjs'),
  `for (let i = 0; i < ${LINES}; i += 1) console.log('output line number ' + i);\n` + 'process.exit(1);\n',
);
const piped = spawnSync(process.execPath, [path.join(SB4, 'run.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
const arrived = (piped.stdout ?? '').split('\n').filter((l) => l.startsWith('output line number ')).length;
await test('the complete failure marker follows the long file output on the same pipe', () => {
  assert.match(piped.stdout, /output line number 3999[\s\S]*\n✖ a-mnogo[.]test[.]mjs — failed [(]code 1[)]\n/);
  assert.match(piped.stderr, /1 of 1 files failed/);
});
await test('a red run finishes the buffer into the pipe, and does not cut it off on exit', () =>
  assert.ok(arrived === LINES && piped.status === 1, `${arrived} of ${LINES} lines arrived, code ${piped.status}`));

const SB5 = makeSandbox('promptobus-runner-kids-');
plant(SB5, copy);
const KID_MARK = `pb166-kid-${process.pid}`;
const KID_PID_FILE = path.join(SB5, 'kid.pid');
// The mark goes in the child's source, not in `process.title`: `ps` prints argv, and
// a title rewrite is a platform courtesy rather than a contract.
writeFileSync(
  path.join(SB5, 'a-s-detmi.test.mjs'),
  "import { spawn } from 'node:child_process';\n" +
    `spawn(process.execPath, ['-e', '/* ${KID_MARK} */ import("node:fs").then(fs =>` +
    ` fs.writeFileSync(${JSON.stringify(KID_PID_FILE)}, String(process.pid)));` +
    ` setInterval(() => {}, 1000);'],\n` +
    "  { stdio: 'ignore' });\n" +
    'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n',
);
const kids = await runCopy(SB5);
await test('the file that spawned children is itself taken down at the deadline', () =>
  assert.ok(
    kids.status === 1 && /a-s-detmi\.test\.mjs — failed \(did not finish in 2 s — taken down as hung\)/.test(kids.out),
    `status=${kids.status} ${kids.out.slice(-400)}`,
  ));
// Positive control, and it must pass before the verdict below means anything.
let kidPid = null;
try {
  kidPid = Number(readFileSync(KID_PID_FILE, 'utf8').trim());
} catch {
  /* never started */
}
await test('the marked child really did start — otherwise "nothing is left" checks nothing', () =>
  assert.ok(Number.isInteger(kidPid) && kidPid > 0, `pid file: ${kidPid ?? '(absent)'}`));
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
await test('and its child goes with it — nothing is left at PPID 1', () =>
  assert.ok(
    !!kidRead && !kidRead.error && !kidRead.stderr?.trim() && [0, 1].includes(kidRead.status) && kidLines.length === 0,
    kidLines.join(' · ') || `status=${kidRead?.status} error=${kidRead?.error?.message ?? kidRead?.stderr ?? '(none)'}`,
  ));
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

const SB6 = makeSandbox('promptobus-runner-watchdog-');
plant(SB6, roomyCopy, { watchdog: true });
writeFileSync(
  path.join(SB6, 'a-storozh.test.mjs'),
  "import './home.mjs';\n" +
    "console.log('checks are done, the loop is not');\n" +
    'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n',
);
writeFileSync(
  path.join(SB6, 'b-zhivoy.test.mjs'),
  "import './home.mjs';\nimport test from 'node:test'; test('live file reached the end', () => {});\n",
);
const watched = await runCopy(SB6);
await test('under a run the watchdog fires before the runner deadline, so the file is reported and not just killed', () =>
  assert.ok(
    /✖ watchdog: still alive 1\.5 s after start/.test(watched.out) &&
      /a-storozh\.test\.mjs — failed \(code 1\)/.test(watched.out) &&
      !/taken down as hung/.test(watched.out),
    watched.out.slice(-600),
  ));
await test('the report names what holds the event loop, which a blind SIGKILL never does', () =>
  assert.ok(/what holds the loop: .*Timeout/.test(watched.out), watched.out.slice(-600)));
await test('the run is red and the rest of the chain still runs', () =>
  assert.ok(
    watched.status === 1 && /live file reached the end/.test(watched.out),
    `status=${watched.status} ${watched.out.slice(-300)}`,
  ));

// By hand: no runner, no deadline above the file, nobody to notice. This is the form
// the orphans came from, and the watchdog has to close it on its own.
const byHand = spawnSync(process.execPath, [path.join(SB6, 'a-storozh.test.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
await test('run by hand the file ends itself — it does not wait for a parent that is not there', () =>
  assert.ok(byHand.status === 1 && byHand.signal === null, `status=${byHand.status} signal=${byHand.signal}`));
await test('and says why, on stderr, past the console a suite file may have swapped', () =>
  assert.ok(
    /✖ watchdog: still alive 1\.5 s after start/.test(byHand.stderr ?? '') &&
      /Either the work is not done/.test(byHand.stderr ?? '') &&
      /something holds the loop\s+open/.test(byHand.stderr ?? ''),
    (byHand.stderr ?? '').slice(-400),
  ));
const sound = spawnSync(process.execPath, [path.join(SB6, 'b-zhivoy.test.mjs')], {
  encoding: 'utf8',
  timeout: 60_000,
  killSignal: 'SIGKILL',
});
await test('a sound file pays nothing for the watchdog — it exits 0, at once, and says nothing', () =>
  assert.ok(
    sound.status === 0 && !/watchdog/.test(`${sound.stdout ?? ''}${sound.stderr ?? ''}`),
    `status=${sound.status} ${(sound.stderr ?? '').slice(-200)}`,
  ));
