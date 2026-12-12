import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { privateRunnerCopySource } from './runner-copy.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox } from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = makeSandbox('mutation-probe-');
const SCRIPT = path.join(REPO, 'scripts', 'mutation-probe.mjs');
const SUBJECT = path.join(REPO, 'subject.txt');
const MARKER = 'the-marker-the-check-looks-for';

const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' });

mkdirSync(path.join(REPO, 'scripts'), { recursive: true });
mkdirSync(path.join(REPO, 'test'));
for (const name of ['discovery.mjs', 'verdict.mjs']) copyFileSync(path.join(here, name), path.join(REPO, 'test', name));
copyFileSync(path.join(here, '..', 'scripts', 'mutation-probe.mjs'), SCRIPT);
writeFileSync(SUBJECT, `${MARKER}\n`);
// The stand's own check: green only while the subject still carries the marker. `other.txt` is
// what the check does NOT read, and is how the "does not see the file" outcome is reached.
writeFileSync(
  path.join(REPO, 'verify.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    `const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');`,
    `if (!text.includes(${JSON.stringify(MARKER)})) { console.log('✖ the marker is gone'); process.exit(1); }`,
    "console.log('✔ the marker is there');",
  ].join('\n'),
);
writeFileSync(path.join(REPO, 'other.txt'), 'nothing here is read by the check\n');
// Red without a line the probe treats as a named check: a build step, a module that fails to load.
writeFileSync(
  path.join(REPO, 'quiet-fail.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');",
    `if (!text.includes(${JSON.stringify(MARKER)})) { console.log('tsc refused the build'); process.exit(1); }`,
    "console.log('build ok');",
  ].join('\n'),
);
// Green on one line, red once a real newline has landed inside the subject.
writeFileSync(
  path.join(REPO, 'lines.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');",
    "const body = text.endsWith('\\n') ? text.slice(0, -1) : text;",
    "if (body.includes('\\n')) { console.log('✖ a real newline landed'); process.exit(1); }",
    "console.log('✔ one line');",
  ].join('\n'),
);
// A test file run by the default command, whose name is shell text: `$(…)` runs under a shell.
const SHELL_NAME = 'x $(: > pwned) y.mjs';
writeFileSync(
  path.join(REPO, SHELL_NAME),
  [
    "const verdict = 'green';",
    "if (verdict !== 'green') { console.log('✖ the verdict turned'); process.exit(1); }",
    "console.log('✔ green');",
  ].join('\n'),
);
writeFileSync(
  path.join(REPO, 'self-kill.mjs'),
  [
    "const verdict = 'green';",
    "if (verdict !== 'green') process.kill(process.pid, 'SIGTERM');",
    "console.log('✔ green');",
  ].join('\n'),
);
writeFileSync(
  path.join(REPO, 'test', 'optional.test.mjs'),
  "import test from 'node:test'; test('optional', { skip: false }, () => {});",
);
// Let the suite reporter identify a crash between tests.
writeFileSync(
  path.join(REPO, 'test', 'crash.test.mjs'),
  [
    "import test from 'node:test';",
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('../subject.txt', import.meta.url), 'utf8');",
    "await test('the subject is read', () => {});",
    `if (!text.includes(${JSON.stringify(MARKER)})) throw new Error('the setup broke before the verdict');`,
    "await test('the marker is there', () => {});",
  ].join('\n'),
);
writeFileSync(
  path.join(REPO, 'killed.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');",
    `if (!text.includes(${JSON.stringify(MARKER)})) process.kill(process.pid, 'SIGTERM');`,
    "console.log('✔ the marker is there');",
  ].join('\n'),
);
// Run by the default command, so its parent is the probe: the run signals the probe mid-run and
// then ends as a red that names its failing check.
writeFileSync(
  path.join(REPO, 'signals-probe.mjs'),
  [
    "const verdict = 'green';",
    "if (verdict !== 'green') { process.kill(process.ppid, verdict); console.log('✖ the verdict turned'); process.exit(1); }",
    "console.log('✔ green');",
  ].join('\n'),
);
// The real runner, planted with the neighbours it imports the way runner.test.mjs plants it, so the
// line the probe reads for a file the runner took down is the runner's own wording.
const RUNNER = path.join(REPO, 'runner');
const RUNNER_CAP_S = 3;
const runSrc = privateRunnerCopySource();
const runCopy = runSrc.replace(/const FILE_TIMEOUT_MS = [\d_]+;/, `const FILE_TIMEOUT_MS = ${RUNNER_CAP_S * 1000};`);
const sweepSrc = readFileSync(path.join(here, 'tmpdir-sweep.mjs'), 'utf8');
const RUNS_MOD = "'../scripts/canary-runs.mjs'";
const sweepCopy = sweepSrc
  .replace(RUNS_MOD, JSON.stringify(pathToFileURL(path.join(here, '..', 'scripts', 'canary-runs.mjs')).href))
  .replace(
    "'./service-test-directory.mjs'",
    JSON.stringify(pathToFileURL(path.join(here, 'service-test-directory.mjs')).href),
  );
await test('the planted runner has its file timeout cut and its sweep import pointed at the real module', () =>
  assert.ok(runCopy !== runSrc && sweepCopy !== sweepSrc && !sweepCopy.includes(RUNS_MOD)));
mkdirSync(RUNNER);
writeFileSync(path.join(RUNNER, 'run.mjs'), runCopy);
const SPAWN_FILE = 'spawn(process.execPath, testArgs(here, name, metadata)';
const unstartable = runCopy.replace(
  SPAWN_FILE,
  "spawn(path.join(here, 'no-such-node'), testArgs(here, name, metadata)",
);
await test('the unstartable runner copy has its file spawn pointed at a missing executable', () =>
  assert.ok(unstartable !== runCopy));
writeFileSync(path.join(RUNNER, 'run-unstartable.mjs'), unstartable);
writeFileSync(path.join(RUNNER, 'tmpdir-sweep.mjs'), sweepCopy);
copyFileSync(path.join(here, 'hygiene.mjs'), path.join(RUNNER, 'hygiene.mjs'));
copyFileSync(path.join(here, 'kernel-read-shapes.mjs'), path.join(RUNNER, 'kernel-read-shapes.mjs'));
for (const file of ['ledger.mjs', 'discovery.mjs', 'verdict.mjs'])
  copyFileSync(path.join(here, file), path.join(RUNNER, file));
writeFileSync(
  path.join(RUNNER, 'a-subject.test.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('../subject.txt', import.meta.url), 'utf8');",
    "if (text.includes('killed')) process.kill(process.pid, 'SIGKILL');",
    "else if (text.includes('hung')) setInterval(() => {}, 1000);",
    "else (await import('node:test')).test('the subject is read', () => {});",
  ].join('\n'),
);
// A red whose output quotes the cut-off lines as text — indented and mid-line, the way a report does.
writeFileSync(
  path.join(REPO, 'quotes.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');",
    `if (!text.includes(${JSON.stringify(MARKER)})) {`,
    "  console.log('✖ the marker is gone — the probe it ran printed:');",
    '  console.log(\'    ✖ abort: process exited with code 1 after check ": x" — checks below did not run\');',
    "  console.log('✖ probe: the run with the mutation was cut off (✖ a.test.mjs — failed (signal SIGKILL))');",
    '  process.exit(1);',
    '}',
    "console.log('✔ the marker is there');",
  ].join('\n'),
);
// Red with more output than the probe buffers: the spawn fails while the mutation is in place.
writeFileSync(
  path.join(REPO, 'flood.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('subject.txt', import.meta.url), 'utf8');",
    `if (!text.includes(${JSON.stringify(MARKER)})) { process.stdout.write('x'.repeat(65 * 1024 * 1024)); process.exitCode = 1; }`,
    "else console.log('✔ the marker is there');",
  ].join('\n'),
);
// Not valid UTF-8 on its third line: a text decode of the file would replace those bytes.
const RAW = path.join(REPO, 'raw.txt');
const RAW_BYTES = Buffer.concat([
  Buffer.from(`${MARKER}\nplain\nkeep `),
  Buffer.from([0xff, 0xfe, 0x80]),
  Buffer.from(' bytes\n'),
]);
writeFileSync(RAW, RAW_BYTES);
writeFileSync(
  path.join(REPO, 'raw-check.mjs'),
  [
    "import { readFileSync } from 'node:fs';",
    "const text = readFileSync(new URL('raw.txt', import.meta.url), 'latin1');",
    `if (!text.includes(${JSON.stringify(MARKER)})) { console.log('✖ the raw marker is gone'); process.exit(1); }`,
    "console.log('✔ the raw marker is there');",
  ].join('\n'),
);
git('init', '-q');
git('config', 'user.email', 'probe@example.invalid');
git('config', 'user.name', 'probe');
git('add', '-A');
git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'stand');

const fed = (input, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO, encoding: 'utf8', input });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const probe = (...args) => fed(undefined, ...args);
const subject = () => readFileSync(SUBJECT, 'utf8');
const RUN = ['--run', `${JSON.stringify(process.execPath)} verify.mjs`];
const runWith = (file, ...rest) => ['--run', [JSON.stringify(process.execPath), file, ...rest].join(' ')];
const status = () => git('status', '--porcelain');
const OTHER = path.join(REPO, 'other.txt');
const other = () => (existsSync(OTHER) ? readFileSync(OTHER, 'utf8') : 'other.txt is gone');
// Stand housekeeping after a case's own checks, never the probe's restore: a case that leaves the
// tree dirty must not have the next one refused for it.
const clean = () => {
  git('reset', '-q', '--hard');
  git('clean', '-qfd');
};

// --- the one pass: red with the mutation, green without ----------------------

const beforeGood = readFileSync(SUBJECT);
const good = probe('subject.txt', '--mutate', `s/${MARKER}/broken/`, ...RUN);
await test('a check that sees its subject is red with the mutation and green without it', () =>
  assert.ok(
    good.code === 0 && /✔ probe: red with the mutation \(exit 1\), green without it/.test(good.out),
    `exit ${good.code} · ${good.out}`,
  ));
await test('a red run that names a failing check does not warn that none was named', () =>
  assert.ok(!/no failing check was named/.test(good.out), good.out));
await test(": and the red run's own line is quoted, so the report says WHAT fired", () =>
  assert.ok(/✖ the marker is gone/.test(good.out), good.out));
await test('the subject is put back — from the snapshot, which is the whole point of the script', () =>
  assert.ok(subject() === `${MARKER}\n`, subject()));
await test('a successful probe restores the bytes of the UTF-8 text fixture and leaves a clean tree', () =>
  assert.ok(readFileSync(SUBJECT).equals(beforeGood) && status() === '', status()));

// --- the mutation that changed nothing ---------------------------------------

const inert = probe('subject.txt', '--mutate', 's/no-such-text-anywhere/x/', ...RUN);
await test('a mutation that changes nothing is a refusal, not a pass', () =>
  assert.ok(inert.code === 2 && /the mutation changed nothing/.test(inert.out), `exit ${inert.code} · ${inert.out}`));
await test('and it leaves the subject alone', () => assert.ok(subject() === `${MARKER}\n`, subject()));

// --- the check that does not see the file ------------------------------------

const blind = probe('other.txt', '--mutate', 's/nothing/something/', ...RUN);
await test('a check that stays green WITH the mutation in place is reported as not seeing the file', () =>
  assert.ok(
    blind.code === 1 && /passed WITH the mutation in place — it does not see other\.txt/.test(blind.out),
    `exit ${blind.code} · ${blind.out}`,
  ));
await test('and that file is restored too — a failed probe still puts the tree back', () =>
  assert.ok(readFileSync(path.join(REPO, 'other.txt'), 'utf8') === 'nothing here is read by the check\n'));

// --- the replacement half of --mutate ---------------------------------------

const escaped = probe('subject.txt', '--mutate', `s/${MARKER}/bro\\nken/`, ...RUN);
await test('a replacement containing the \\n escape is refused by name, and the message names --stdin-patch', () =>
  assert.ok(
    escaped.code === 2 && /the \\n escape/.test(escaped.out) && /--stdin-patch/.test(escaped.out),
    `exit ${escaped.code} · ${escaped.out}`,
  ));
await test('the refusal leaves the subject untouched and runs no check', () =>
  assert.ok(subject() === `${MARKER}\n` && !/mutated →/.test(escaped.out), escaped.out));

const piped = probe('subject.txt', '--mutate', `s|${MARKER}|broken|`, ...RUN);
await test('the separator is arbitrary — s|…|…| reddens the check the same way', () =>
  assert.ok(
    piped.code === 0 && /✔ probe: red with the mutation \(exit 1\), green without it/.test(piped.out),
    `exit ${piped.code} · ${piped.out}`,
  ));
await test('and the subject is put back after a pipe-separated mutation', () =>
  assert.ok(subject() === `${MARKER}\n`, subject()));

const realNl = probe(
  'subject.txt',
  '--mutate',
  `s|${MARKER}|two\nlines|`,
  '--run',
  `${JSON.stringify(process.execPath)} lines.mjs`,
);
await test('a replacement that already holds a real newline is applied, and the line break is real', () =>
  assert.ok(
    realNl.code === 0 && /✖ a real newline landed/.test(realNl.out) && !/the \\n escape/.test(realNl.out),
    `exit ${realNl.code} · ${realNl.out}`,
  ));
await test('the subject is put back after a real-newline mutation', () =>
  assert.ok(subject() === `${MARKER}\n`, subject()));

// A whole-marker `$&` writes the marker back, so the pattern is a piece in the middle.
const dollars = [
  ['$&XX', '$&'],
  ['$1XX', '$1'],
  ['$`XX', '$`'],
  ["$'XX", "$'"],
];
for (const [repl, label] of dollars) {
  const r = probe('subject.txt', '--mutate', `s/check-looks/${repl}/`, ...RUN);
  await test(`a replacement containing ${label} warns and the pass verdict stays`, () =>
    assert.ok(
      r.code === 0 &&
        /String\.replace replacement/.test(r.out) &&
        /✔ probe: red with the mutation \(exit 1\), green without it/.test(r.out),
      `exit ${r.code} · ${r.out}`,
    ));
  await test(`the subject is put back after a ${label} mutation`, () =>
    assert.ok(subject() === `${MARKER}\n`, subject()));
}

const literalDollar = probe('subject.txt', '--mutate', `s/${MARKER}/$$&/`, ...RUN);
await test('$$& is a literal dollar, not a substitution, so it draws no warning', () =>
  assert.ok(
    literalDollar.code === 0 &&
      !/--mutate: warning:/.test(literalDollar.out) &&
      /✔ probe: red with the mutation \(exit 1\)/.test(literalDollar.out),
    `exit ${literalDollar.code} · ${literalDollar.out}`,
  ));
await test('the subject is put back after a literal-dollar mutation', () =>
  assert.ok(subject() === `${MARKER}\n`, subject()));

// --- a red run that never named a check --------------------------------------

const quiet = probe(
  'subject.txt',
  '--mutate',
  `s/${MARKER}/broken/`,
  '--run',
  `${JSON.stringify(process.execPath)} quiet-fail.mjs`,
);
await test('a red run that names no failing check warns before the pass verdict', () =>
  assert.ok(
    quiet.code === 0 &&
      /no failing check was named/.test(quiet.out) &&
      /stops before the suite/.test(quiet.out) &&
      /✔ probe: red with the mutation \(exit 1\), green without it/.test(quiet.out) &&
      quiet.out.indexOf('no failing check was named') < quiet.out.indexOf('✔ probe: red with the mutation'),
    `exit ${quiet.code} · ${quiet.out}`,
  ));
await test('the subject is put back after a run that named no check', () =>
  assert.ok(subject() === `${MARKER}\n`, subject()));

// --- the default command runs the file, never its name as shell text ---------

const shellName = probe(SHELL_NAME, '--mutate', "s/'green';/'red';/");
await test(": the default command runs a file whose name holds $(…), and reads that file's own verdicts", () =>
  assert.ok(
    shellName.code === 0 &&
      /✖ the verdict turned/.test(shellName.out) &&
      /✔ probe: red with the mutation \(exit 1\), green without it/.test(shellName.out),
    `exit ${shellName.code} · ${shellName.out}`,
  ));
await test('and the $(…) in the name never ran — the file it would create is not there', () =>
  assert.ok(!existsSync(path.join(REPO, 'pwned')) && status() === '', status()));
clean();

// --- a patch the restore cannot put back is refused before it is applied -----

const EDIT = [
  'diff --git a/subject.txt b/subject.txt',
  '--- a/subject.txt',
  '+++ b/subject.txt',
  '@@ -1 +1 @@',
  `-${MARKER}`,
  '+broken',
];
const patched = (...lines) => `${lines.join('\n')}\n`;

const edit = fed(patched(...EDIT), 'subject.txt', '--stdin-patch', ...RUN);
await test('a patch that only changes the content of the subject is applied and probed', () =>
  assert.ok(
    edit.code === 0 && /✔ probe: red with the mutation \(exit 1\), green without it/.test(edit.out),
    `exit ${edit.code} · ${edit.out}`,
  ));
await test('and the subject is put back after it', () =>
  assert.ok(subject() === `${MARKER}\n` && status() === '', status()));
clean();

const escapes = [
  [
    'deletes the subject',
    /delete mode 100644 subject\.txt/,
    [
      'diff --git a/subject.txt b/subject.txt',
      'deleted file mode 100644',
      '--- a/subject.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      `-${MARKER}`,
    ],
  ],
  [
    'renames the subject',
    /rename subject\.txt => moved\.txt/,
    ['diff --git a/subject.txt b/moved.txt', 'similarity index 100%', 'rename from subject.txt', 'rename to moved.txt'],
  ],
  [
    'changes the subject and renames another file with no hunk',
    /rename other\.txt => renamed\.txt/,
    [
      ...EDIT,
      'diff --git a/other.txt b/renamed.txt',
      'similarity index 100%',
      'rename from other.txt',
      'rename to renamed.txt',
    ],
  ],
  [
    'changes the subject and copies another file',
    /copy other\.txt => copied\.txt/,
    [
      ...EDIT,
      'diff --git a/other.txt b/copied.txt',
      'similarity index 100%',
      'copy from other.txt',
      'copy to copied.txt',
    ],
  ],
  [
    'changes the subject and creates a file',
    /create mode 100644 created\.txt/,
    [
      ...EDIT,
      'diff --git a/created.txt b/created.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/created.txt',
      '@@ -0,0 +1 @@',
      '+new',
    ],
  ],
  [
    'changes the subject and its mode',
    /mode change 100644 => 100755 subject\.txt/,
    ['diff --git a/subject.txt b/subject.txt', 'old mode 100644', 'new mode 100755', ...EDIT.slice(1)],
  ],
  [
    'changes the subject and the content of another file',
    /this one touches other\.txt —/,
    [
      ...EDIT,
      'diff --git a/other.txt b/other.txt',
      '--- a/other.txt',
      '+++ b/other.txt',
      '@@ -1 +1 @@',
      '-nothing here is read by the check',
      '+something',
    ],
  ],
];
for (const [what, named, lines] of escapes) {
  const r = fed(patched(...lines), 'subject.txt', '--stdin-patch', ...RUN);
  await test(`a patch that ${what} is refused before it is applied, and the refusal names what escapes`, () =>
    assert.ok(
      r.code === 2 &&
        /may only change the content of subject\.txt/.test(r.out) &&
        named.test(r.out) &&
        !/mutated →/.test(r.out),
      `exit ${r.code} · ${r.out}`,
    ));
  await test(`the tree is as committed after a patch that ${what}`, () =>
    assert.ok(
      status() === '' && subject() === `${MARKER}\n` && other() === 'nothing here is read by the check\n',
      `${status()} · ${existsSync(SUBJECT) ? subject() : 'subject.txt is gone'} · ${other()}`,
    ));
  clean();
}

// --- a file that is not valid UTF-8 ----------------------------------------------

const RAW_RUN = runWith('raw-check.mjs');
const rawMutate = probe('raw.txt', '--mutate', `s/${MARKER}/broken/`, ...RAW_RUN);
await test('--mutate refuses a file that is not valid UTF-8 before writing it, and names --stdin-patch', () =>
  assert.ok(
    rawMutate.code === 2 &&
      /is not valid UTF-8 — nothing was written/.test(rawMutate.out) &&
      /--stdin-patch/.test(rawMutate.out) &&
      !/mutated →/.test(rawMutate.out),
    `exit ${rawMutate.code} · ${rawMutate.out}`,
  ));
await test('the refused file keeps its bytes and the tree stays clean', () =>
  assert.ok(readFileSync(RAW).equals(RAW_BYTES) && status() === '', status()));
clean();

const rawPatch = fed(
  patched(
    'diff --git a/raw.txt b/raw.txt',
    '--- a/raw.txt',
    '+++ b/raw.txt',
    '@@ -1,2 +1,2 @@',
    `-${MARKER}`,
    '+broken',
    ' plain',
  ),
  'raw.txt',
  '--stdin-patch',
  ...RAW_RUN,
);
await test('--stdin-patch probes a file that is not valid UTF-8', () =>
  assert.ok(
    rawPatch.code === 0 && /✖ the raw marker is gone/.test(rawPatch.out),
    `exit ${rawPatch.code} · ${rawPatch.out}`,
  ));
await test('and restores its original bytes exactly, the invalid sequence included', () =>
  assert.ok(
    readFileSync(RAW).equals(RAW_BYTES) && status() === '',
    `${status()} · ${readFileSync(RAW).toString('hex')}`,
  ));
clean();

// --- a failure with the mutation in place still restores the subject ---------

const flood = probe('subject.txt', '--mutate', `s/${MARKER}/broken/`, ...runWith('flood.mjs'));
await test('a run that fails to spawn with the mutation in place is refused, and the failure is named', () =>
  assert.ok(flood.code === 2 && /ENOBUFS/.test(flood.out), `exit ${flood.code} · ${flood.out.slice(0, 2000)}`));
await test('and the subject is put back on the way out of that failure', () =>
  assert.ok(subject() === `${MARKER}\n` && status() === '', `${status()} · ${subject()}`));
clean();

// --- a run cut off before its verdicts is not the red ------------------------

const BREAK = ['subject.txt', '--mutate', `s/${MARKER}/broken/`];
const cuts = [
  ['killed by a signal', /signal SIGTERM/, () => probe('self-kill.mjs', '--mutate', "s/'green';/'red';/")],
  [
    'ended by a signal its shell reports as 128 + N',
    /exit 143/,
    () => probe(...BREAK, '--run', `${JSON.stringify(process.execPath)} killed.mjs; exit $?`),
  ],
  [
    'that skipped all its tests',
    /notRun: all checks skipped/,
    () => probe('test/optional.test.mjs', '--mutate', 's/skip: false/skip: true/'),
  ],
  [
    'that crashed before its verdicts',
    /✖ abort: process exited with code 1/,
    () => probe('test/crash.test.mjs', '--mutate', `s/${MARKER}/broken/`),
  ],
  [
    'holding a file the runner took down by a signal',
    /a-subject\.test\.mjs — failed \(signal SIGKILL\)/,
    () => probe('subject.txt', '--mutate', `s/${MARKER}/killed/`, ...runWith('runner/run.mjs')),
  ],
  [
    'holding a file the runner took down at its timeout',
    new RegExp(`a-subject\\.test\\.mjs — failed \\(did not finish in ${RUNNER_CAP_S} s`),
    () => probe('subject.txt', '--mutate', `s/${MARKER}/hung/`, ...runWith('runner/run.mjs')),
  ],
  [
    'holding a file the runner could not start',
    /a-subject\.test\.mjs — failed \(did not start: /,
    () => probe(...BREAK, ...runWith('runner/run-unstartable.mjs')),
  ],
  [
    'during which the probe itself got SIGINT',
    /the probe got SIGINT/,
    () => probe('signals-probe.mjs', '--mutate', "s/'green';/'SIGINT';/"),
  ],
  [
    'during which the probe itself got SIGTERM',
    /the probe got SIGTERM/,
    () => probe('signals-probe.mjs', '--mutate', "s/'green';/'SIGTERM';/"),
  ],
];
for (const [what, why, run] of cuts) {
  const r = run();
  await test(`a run ${what} is refused as cut off, not counted as the red`, () =>
    assert.ok(
      r.code === 2 && /the run with the mutation was cut off/.test(r.out) && why.test(r.out) && !/✔ probe/.test(r.out),
      `exit ${r.code} · ${r.out}`,
    ));
  await test(`the tree is as committed after a run ${what}`, () =>
    assert.ok(status() === '' && subject() === `${MARKER}\n`, `${status()} · ${subject()}`));
  clean();
}

const quoted = probe(...BREAK, ...runWith('quotes.mjs'));
await test('a red whose output only quotes the cut-off lines, indented or mid-line, is counted as the red', () =>
  assert.ok(
    quoted.code === 0 && /✔ probe: red with the mutation \(exit 1\), green without it/.test(quoted.out),
    `exit ${quoted.code} · ${quoted.out}`,
  ));
await test('the subject is put back after a red that quotes the cut-off lines', () =>
  assert.ok(subject() === `${MARKER}\n` && status() === '', `${status()} · ${subject()}`));

// An exit right after a write to a pipe can cut the last line, so the probe sets its exit code and returns.
await test('the probe never calls process.exit', () =>
  assert.ok(!/process\.exit\(/.test(readFileSync(SCRIPT, 'utf8'))));

// --- commit first ------------------------------------------------------------

writeFileSync(path.join(REPO, 'uncommitted.txt'), 'an edit nobody committed\n');
const dirty = probe('subject.txt', '--mutate', `s/${MARKER}/broken/`, ...RUN);
await test('a dirty tree is refused before anything is touched, and what is dirty is named', () =>
  assert.ok(
    dirty.code === 2 && /the tree is not clean/.test(dirty.out) && /uncommitted\.txt/.test(dirty.out),
    `exit ${dirty.code} · ${dirty.out}`,
  ));
await test('the dirty-tree message explains the clean committed baseline and snapshot restoration, not Git restoration', () =>
  assert.ok(
    /commit before probing to establish a clean baseline/.test(dirty.out) &&
      /restoration uses the pre-mutation snapshot, not Git/i.test(dirty.out) &&
      !/restore takes your edit/i.test(dirty.out),
    dirty.out,
  ));
await test('the refusal ran no check at all — the subject was never mutated', () =>
  assert.ok(subject() === `${MARKER}\n` && !/mutated →/.test(dirty.out), dirty.out));

const protocol = readFileSync(path.join(here, '..', 'docs', 'reference', '04-protocol.md'), 'utf8');
const exitContract =
  protocol.split('**The probe wrapper and the mutated command have separate exit codes.**')[1]?.split('\n**')[0] ?? '';
await test('the protocol separates wrapper pass, failure and refusal from the mutated command exit', () =>
  assert.ok(
    /^- `0`: .*fails with the mutation and passes after restoration/m.test(exitContract) &&
      /^- `1`: .*passes with the mutation or fails after restoration/m.test(exitContract) &&
      /unhandled error in the wrapper itself also exits `1`.*I\/O error/.test(exitContract) &&
      /^- `2`: .*tree is dirty.*mutated run is cut off/m.test(exitContract) &&
      /`mutatedRunExit`, the exit code of the command run with the mutation in place, not the wrapper/.test(
        exitContract,
      ),
    exitContract || 'The protocol has no separate wrapper exit-code contract.',
  ));
await test('the protocol restores exact bytes and refuses --mutate on a file that is not valid UTF-8', () =>
  assert.ok(
    /pre-mutation byte snapshot/.test(exitContract) &&
      /every byte comes back exactly, invalid UTF-8 sequences included/.test(exitContract) &&
      /`2`: .*`--mutate` names a file that is not valid UTF-8/.test(exitContract),
    exitContract,
  ));

const guide = readFileSync(path.join(here, '..', 'docs', 'guides', 'contributing.md'), 'utf8');
await test('the contributing gate step requires a clean committed baseline and explains byte snapshot restoration', () => {
  const section = (name) => guide.split('## ' + name + '\n')[1]?.split('\n## ')[0] ?? '';
  const gate = section('Worker path').split(/^4\. /m)[1]?.split('\n\n')[0] ?? '';
  const claims = (text) =>
    text
      .replace(/\s+/g, ' ')
      .replace(/not valid UTF-8/gi, 'invalid UTF-8')
      .split(/[.!?]/)
      .filter((line) => !/\b(?:no|never|cannot|not(?! (?:from )?Git\b))\b/i.test(line));
  const assertProbeGuide = (step, quality) => {
    const baseline = claims(step).join('.');
    assert.match(baseline, /(?:refuse|reject)s? (?:a )?dirty (?:tree|checkout)/i);
    assert.match(baseline, /clean,? committed (?:baseline|tree|checkout)/i);
    assert.match(baseline, /snapshots? (?:the )?file's bytes|byte snapshot/i);
    assert.match(baseline, /restore[sd]? from (?:the )?snapshot,? (?:rather than|instead of|not) (?:from )?Git\b/i);
    const regex = claims(quality)
      .filter((line) => /regex|--mutate/i.test(line))
      .join('.');
    assert.match(
      regex,
      /(?:refuses?|rejects?) invalid UTF-8 before (?:writing|any write)|invalid UTF-8 is (?:refused|rejected) before (?:writing|anything is written)/i,
    );
  };
  assertProbeGuide(gate, section('Source quality'));
  const step =
    'Use a clean committed tree. Reject a dirty checkout. Save a byte snapshot. Restore from the snapshot, not Git.';
  const quality = 'For `--mutate`, reject invalid UTF-8\nbefore any write.';
  assertProbeGuide(step, quality);
  for (const missing of ['clean', 'committed', 'dirty', 'byte', 'not Git'])
    assert.throws(() => assertProbeGuide(step.replace(missing, ''), quality), assert.AssertionError);
  assert.throws(() => assertProbeGuide(step.replace('Reject', 'Do not reject'), quality), assert.AssertionError);
  assert.throws(
    () => assertProbeGuide(step.replace('snapshot, not Git', 'Git, not the snapshot'), quality),
    assert.AssertionError,
  );
  for (const wrong of ['', quality.replace('before', 'after'), quality.replace('reject', 'never reject')])
    assert.throws(() => assertProbeGuide(step, wrong), assert.AssertionError);
});
