import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { pathToFileURL } from 'node:url';

const { shellQuote } = await import('../dist/fs/shell.js');
const exec = await import('../lib/exec.js');
const fuzzy = await import('../lib/fuzzy.js');

const SB = makeSandbox('promptobus-copy-');
const BIN = path.join(SB, 'Program Files', 'bin');
mkdirSync(BIN, { recursive: true });
for (const f of ['claude.exe', 'npm.cmd', 'npm.ps1', 'tool.bat', 'tool.cmd', 'plain']) {
  writeFileSync(path.join(BIN, f), '');
}
const WIN = {
  platform: 'win32',
  env: { PATH: BIN, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' },
};

test('command resolution honours PATHEXT order on Windows only', () => {
  assert.ok(!('pathExtensions' in exec));
  assert.equal(exec.resolveCommand('claude', WIN), path.join(BIN, 'claude.exe'));
  assert.equal(exec.resolveCommand('npm', WIN), path.join(BIN, 'npm.cmd'));
  assert.equal(exec.resolveCommand('tool', WIN), path.join(BIN, 'tool.bat'));
  assert.equal(exec.resolveCommand('plain', WIN), null);
  assert.equal(exec.resolveCommand('claude', { platform: 'darwin', env: {} }), 'claude');
});
for (const [name, argument, expected] of [
  ['quotes a safe flag', '--print', '"--print"'],
  ['quotes spaces', 'a b', '"a b"'],
  ['quotes a path with spaces', 'C:\\Users\\Ivan Petrov\\ws', '"C:\\Users\\Ivan Petrov\\ws"'],
  ['doubles an embedded quote', 'a"b', '"a""b"'],
  ['doubles a trailing backslash', 'a\\', '"a\\\\"'],
  ['doubles two trailing backslashes', 'a\\\\', '"a\\\\\\\\"'],
  ['doubles a backslash before a quote', 'a\\"b', '"a\\\\""b"'],
  ['doubles two backslashes before a quote', 'a\\\\"b', '"a\\\\\\\\""b"'],
  ['keeps cmd metacharacters quoted', 'a&b|c<d>e^f!g(h)', '"a&b|c<d>e^f!g(h)"'],
  ['quotes JSON', '{"deny":["Bash"]}', '"{""deny"":[""Bash""]}"'],
]) {
  test(`quote cmd argument: ${name}`, () => assert.equal(exec.quoteCmdArg(argument), expected));
}

test('POSIX commands and Windows executables bypass the shell', () => {
  const posix = exec.planRun('git', ['status'], { platform: 'linux' });
  assert.deepEqual(posix, { ok: true, file: 'git', args: ['status'], verbatim: false });

  // english-authoring: input — a non-ASCII multi-line prompt on the Windows direct-spawn path
  const multilinePrompt = 'многострочный\nпромпт';
  // english-authoring: end
  const exe = exec.planRun('claude', ['-p', multilinePrompt], WIN);
  assert.deepEqual(exe, {
    ok: true,
    file: path.join(BIN, 'claude.exe'),
    args: ['-p', multilinePrompt],
    verbatim: false,
  });
});

test('Windows batch files quote paths through ComSpec', () => {
  const bat = exec.planRun('npm', ['publish', '--userconfig', 'C:\\tmp\\a b\\.npmrc'], WIN);
  assert.deepEqual(bat, {
    ok: true,
    file: WIN.env.ComSpec,
    args: [`/v:off /d /s /c ""${path.join(BIN, 'npm.cmd')}" "publish" "--userconfig" "C:\\tmp\\a b\\.npmrc""`],
    verbatim: true,
  });
});
for (const [name, argument] of [
  ['%', '%PATH%'],
  ['CR', 'a\rb'],
  ['LF', 'a\nb'],
]) {
  test(`batch command refuses ${name} without a plan`, () => {
    const refusal = exec.planRun('npm', ['run', argument], WIN);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.code, 'ERR_UNCARRIABLE_ARG');
    assert.ok(!('file' in refusal));
    assert.ok(!('args' in refusal));
    assert.ok(!('verbatim' in refusal));
  });
}
const PROBE = path.join(SB, 'exec-ceilings');
mkdirSync(PROBE, { recursive: true });
const execSource = readFileSync(new URL('../lib/exec.js', import.meta.url), 'utf8');

test('Windows execution and trace resolve the caller PATH and PATHEXT', async () => {
  const WIN_PROBE = path.join(SB, 'win32-env');
  const PARENT_BIN = path.join(WIN_PROBE, 'parent-bin');
  const CALLER_BIN = path.join(WIN_PROBE, 'caller-bin');
  mkdirSync(PARENT_BIN, { recursive: true });
  mkdirSync(CALLER_BIN, { recursive: true });
  writeFileSync(path.join(PARENT_BIN, 'chosen.exe'), 'parent');
  writeFileSync(path.join(CALLER_BIN, 'chosen.exe'), 'caller');
  const spawnImport = "import { spawnSync } from 'node:child_process';";
  const winExecSource = execSource
    .replace(spawnImport, 'const spawnSync = (file, args, options) => ({ status: 0, file, args, options });')
    .replaceAll('process.platform', "'win32'");
  assert.notEqual(winExecSource, execSource);
  assert.ok(!winExecSource.includes(spawnImport));
  assert.ok(!winExecSource.includes('process.platform'));
  const WIN_EXEC = path.join(WIN_PROBE, 'exec.js');
  writeFileSync(WIN_EXEC, winExecSource);
  const winExec = await import(pathToFileURL(WIN_EXEC).href);
  const WIN_TRACE = path.join(WIN_PROBE, 'trace.tsv');
  const savedParentPath = process.env.PATH;
  const savedTrace = process.env.PROMPTOBUS_EXEC_TRACE;
  try {
    process.env.PATH = PARENT_BIN;
    process.env.PROMPTOBUS_EXEC_TRACE = WIN_TRACE;
    const callerEnv = { PATH: CALLER_BIN, PATHEXT: '.EXE' };
    const planned = winExec.run('chosen', [], { env: callerEnv });
    assert.equal(planned.file, path.join(CALLER_BIN, 'chosen.exe'));

    assert.equal(readFileSync(WIN_TRACE, 'utf8'), `chosen\t${path.join(CALLER_BIN, 'chosen.exe')}\n`);
  } finally {
    if (savedParentPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedParentPath;
    if (savedTrace === undefined) delete process.env.PROMPTOBUS_EXEC_TRACE;
    else process.env.PROMPTOBUS_EXEC_TRACE = savedTrace;
  }
});
let asyncExec;
test.before(async () => {
  const probeExec = execSource
    .replace('export const PROC_TIMEOUT_MS = 60_000;', 'export const PROC_TIMEOUT_MS = 1_000;')
    .replace('export const PROC_MAX_OUTPUT = 32 * 1024 * 1024;', 'export const PROC_MAX_OUTPUT = 64;');
  assert.notEqual(probeExec, execSource);
  assert.ok(probeExec.includes('export const PROC_TIMEOUT_MS = 1_000;'));
  assert.ok(probeExec.includes('export const PROC_MAX_OUTPUT = 64;'));
  writeFileSync(path.join(PROBE, 'exec.js'), probeExec);
  asyncExec = await import(pathToFileURL(path.join(PROBE, 'exec.js')).href);
});

test('async timeout kills a hung command and leaves the event loop responsive', async (t) => {
  let ticks = 0;
  const tick = setInterval(() => {
    ticks += 1;
  }, 10);
  t.after(() => clearInterval(tick));
  const asyncStarted = Date.now();
  const asyncTimed = await asyncExec.runAsync('node', ['-e', 'setTimeout(() => {}, 30000)'], {
    timeoutMs: 200,
    encoding: 'utf8',
  });
  assert.equal(asyncTimed.error?.code, 'ETIMEDOUT');
  assert.equal(asyncTimed.signal, 'SIGKILL');
  assert.ok(ticks > 0);
  assert.ok(Date.now() - asyncStarted < 5000, JSON.stringify({ asyncTimed, ticks }));
});

test('async output stops at the byte ceiling', async () => {
  const asyncBuffered = await asyncExec.runAsync('node', ['-e', "process.stdout.write('x'.repeat(10000))"], {
    timeoutMs: exec.PROC_TIMEOUT_MS,
    encoding: 'utf8',
  });
  assert.equal(asyncBuffered.error?.code, 'ENOBUFS');
  assert.equal(Buffer.byteLength(asyncBuffered.stdout), 64);
});

test('async success preserves both streams and status', async () => {
  const asyncOk = await exec.runAsync('node', ['-e', "process.stdout.write('ok'); process.stderr.write('detail')"], {
    encoding: 'utf8',
  });
  assert.equal(asyncOk.status, 0);
  assert.equal(asyncOk.stdout, 'ok');
  assert.equal(asyncOk.stderr, 'detail');
  assert.equal(asyncOk.error, null);
});

test('bgSessions applies both production limits to the CLI reader', async () => {
  const liftoffSource = readFileSync(new URL('../lib/liftoff.js', import.meta.url), 'utf8');
  let probeLiftoff = liftoffSource;
  for (const relative of [
    '../dist/index.js',
    './util.js',
    './harness-home.js',
    './driver-common.js',
    './native-lifecycle.js',
    './store.js',
  ]) {
    const quoted = "'" + relative + "'";
    const target = new URL(relative, new URL('../lib/liftoff.js', import.meta.url));
    probeLiftoff = probeLiftoff.replaceAll(quoted, JSON.stringify(target.href));
    assert.ok(!probeLiftoff.includes(quoted), relative);
  }
  assert.notEqual(probeLiftoff, liftoffSource);
  writeFileSync(path.join(PROBE, 'liftoff.js'), probeLiftoff);

  const SLOW_BIN = path.join(PROBE, 'bin');
  mkdirSync(SLOW_BIN, { recursive: true });
  writeFileSync(
    path.join(SLOW_BIN, 'claude'),
    `#!/bin/sh
if [ "$PB_EXEC_PROBE" = "timeout" ]; then
  exec sleep 30
fi
printf '["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"]\\n'
`,
    { mode: 0o755 },
  );

  const probe = await import(pathToFileURL(path.join(PROBE, 'liftoff.js')).href);
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = `${SLOW_BIN}${path.delimiter}${savedPath ?? ''}`;
    process.env.PB_EXEC_PROBE = 'timeout';
    const started = Date.now();
    const timed = probe.bgSessions({ fresh: true });
    const elapsed = Date.now() - started;
    assert.equal(timed, null);
    assert.ok(elapsed < 10_000, `result=${JSON.stringify(timed)} · ${elapsed} ms`);

    process.env.PB_EXEC_PROBE = 'buffer';
    const buffered = probe.bgSessions({ fresh: true });
    assert.equal(buffered, null);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    delete process.env.PB_EXEC_PROBE;
  }
});

test('shell quoting distinguishes safe arguments from spaces', () => {
  assert.notEqual(shellQuote('a b'), 'a b');
  assert.equal(shellQuote('safe_ok'), 'safe_ok');
});

test('fuzzy names fold spaces and dots', () => {
  assert.equal(fuzzy.normalize('Demo Search'), fuzzy.normalize('demo.search'));
  assert.equal(fuzzy.normalize('demo.search'), 'demo-search', fuzzy.normalize('Demo Search'));
});
