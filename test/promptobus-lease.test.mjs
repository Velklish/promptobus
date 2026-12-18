import './home.mjs';
// `promptobus lease -- <command…>` on real processes: two measuring runs never overlap, and a holder
// killed with SIGKILL does not keep a waiter out. Run: npm test
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSandbox } from './sandbox.mjs';

const SB = makeSandbox('promptobus-lease-');
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'promptobus.js');
const ROOT = path.join(SB, 'lease');
const lease = await import(pathToFileURL(path.join(here, '..', 'lib', 'lease.js')).href);

const ENV = { ...process.env, [lease.LEASE_DIR_VAR]: ROOT };

// One CLI run, with stderr collected and a promise for its end. Every run names a short --wait,
// so a broken lease fails its own check instead of holding the file to the watchdog.
function run(args, { waitFor = null, env = {}, drainStdio = false } = {}) {
  const started = performance.now();
  const child = spawn(process.execPath, [CLI, 'lease', ...args], {
    cwd: SB,
    env: { ...ENV, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  let seen = null;
  const saw = new Promise((resolve) => {
    seen = resolve;
  });
  child.stderr.on('data', (d) => {
    err += d;
    if (waitFor && err.includes(waitFor)) seen();
  });
  child.stdout.resume();
  const done = new Promise((resolve) => {
    let spawnError;
    child.once('error', (error) => {
      spawnError = error.message;
    });
    const finish = (code, signal) =>
      resolve({ code, signal, err, ms: Math.round(performance.now() - started), spawnError });
    if (!drainStdio) child.once('exit', finish);
    child.once('close', finish);
  });
  return { child, done, saw, err: () => err };
}

const until = async (cond, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => {
      setTimeout(r, 25);
    });
  }
  return true;
};

// A measuring command: stamps its entry, holds the machine, stamps its exit.
const STAMPS = path.join(SB, 'stamps.log');
const measure = (name) => [
  'node',
  '-e',
  `const f=${JSON.stringify(STAMPS)},fs=require('fs');fs.appendFileSync(f,'enter ${name} '+Date.now()+'\\n');` +
    `setTimeout(()=>{fs.appendFileSync(f,'exit ${name} '+Date.now()+'\\n')},600)`,
];

// A holder that sits until killed, writing its own pid so the orphan can be cleaned up.
const sitter = (pidFile) => [
  'node',
  '-e',
  `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid)+'\\n');setTimeout(()=>{},60000)`,
];
const orphans = [];
function readPid(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { raw: null, pid: null };
  }
  const pid = Number(raw);
  return { raw, pid: Number.isSafeInteger(pid) && pid > 0 && raw === `${pid}\n` ? pid : null };
}
const pidPublished = (file) => readPid(file).pid !== null;
async function waitForPid(file) {
  if (!(await until(() => pidPublished(file)))) {
    throw new Error(`PID publication did not complete: ${JSON.stringify({ file, ...readPid(file) })}`);
  }
  return readPid(file);
}
function killPositivePid(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  process.kill(pid, signal);
}
// The orphan holds this file's stdio pipes open, so it is killed as soon as its check is done.
const reap = (file, kill = killPositivePid) => {
  try {
    const { pid } = readPid(file);
    if (pid === null) return;
    kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
};
process.on('exit', () => {
  for (const f of orphans) reap(f);
});

test('PID publication rejects incomplete and invalid records', async (t) => {
  const file = path.join(SB, 'pid-publication.pid');
  const producer = spawn(
    process.execPath,
    [
      '-e',
      `
    const fs = require('fs'), pid = String(process.pid);
    const fd = fs.openSync(${JSON.stringify(file)}, 'w');
    process.on('message', (phase) => {
      if (phase === 'partial') {
        fs.writeSync(fd, pid[0]);
        process.send('partial');
      } else if (phase === 'complete') {
        fs.writeSync(fd, pid.slice(1) + '\\n');
        fs.closeSync(fd);
        process.send('complete');
        process.disconnect();
      }
    });
    process.send('opened');
  `,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(producer, 'exit');
  t.after(async () => {
    if (producer.exitCode === null && producer.signalCode === null) producer.kill('SIGKILL');
    await exited;
  });
  const [opened] = await once(producer, 'message');
  assert.ok(
    opened === 'opened' && !pidPublished(file) && readPid(file).raw === '',
    'PID readiness waits while an owned producer has opened an empty file' + ' — ' + JSON.stringify(readPid(file)),
  );
  const partial = once(producer, 'message');
  producer.send('partial');
  const [part] = await partial;
  assert.ok(
    part === 'partial' && !pidPublished(file) && Number(readPid(file).raw) > 0,
    'PID readiness refuses partial positive digits without the publication newline' +
      ' — ' +
      JSON.stringify(readPid(file)),
  );
  const completed = once(producer, 'message');
  producer.send('complete');
  const [complete] = await completed;
  const [code] = await exited;
  assert.ok(
    complete === 'complete' && code === 0 && pidPublished(file) && readPid(file).pid === producer.pid,
    'PID readiness accepts the complete newline-terminated producer PID' +
      ' — ' +
      JSON.stringify({ code, expected: producer.pid, ...readPid(file) }),
  );
});

test('cleanup targets only positive published PIDs', () => {
  const file = path.join(SB, 'pid-cleanup.pid');
  const invalid = [
    '',
    '\n',
    '0\n',
    '-1\n',
    '1',
    '12x\n',
    '1.5\n',
    '9007199254740992\n',
    '12\nextra',
    '12\n\n',
    '0012\n',
  ];
  const calls = [];
  const kill = (...args) => {
    calls.push(args);
  };
  reap(path.join(SB, 'pid-cleanup-missing.pid'), kill);
  for (const raw of invalid) {
    writeFileSync(file, raw);
    reap(file, kill);
  }
  assert.equal(
    calls.length,
    0,
    'PID cleanup skips missing, incomplete and invalid records without signalling' +
      ' — ' +
      JSON.stringify({ invalid, calls }),
  );
  writeFileSync(file, '123\n');
  reap(file, kill);
  assert.equal(
    JSON.stringify(calls),
    JSON.stringify([[123, 'SIGKILL']]),
    'PID cleanup signals only a complete positive safe PID' + ' — ' + JSON.stringify(calls),
  );
});

function measuredSpans(prefix = '') {
  const spans = {};
  for (const line of readFileSync(STAMPS, 'utf8').trim().split('\n')) {
    const [what, who, at] = line.split(' ');
    if (who.startsWith(prefix)) (spans[who] ??= { who })[what] = Number(at);
  }
  return Object.values(spans).sort((a, b) => a.enter - b.enter);
}

// Two participants of one task, both measuring, started in the same tick.
test('machine lease serializes commands and reports waits', async () => {
  const a = run(['--as', 'worker:a', '--task', 'lease-t1', '--wait', '30', '--', ...measure('a')]);
  const b = run(['--as', 'worker:b', '--task', 'lease-t1', '--wait', '30', '--', ...measure('b')]);
  const [ra, rb] = await Promise.all([a.done, b.done]);
  const [first, second] = measuredSpans();
  assert.ok(
    ra.code === 0 && rb.code === 0 && first && second && second.enter >= first.exit,
    'two measuring runs of one task under the lease do not overlap: the second enters after the first exits' +
      ' — ' +
      JSON.stringify({ spans: [first, second], codes: [ra.code, rb.code], stderr: [ra.err, rb.err] }),
  );
  const waited = [ra, rb].find((r) => r.err.includes('waiting'));
  assert.ok(
    /machine lease is held by worker:[ab] \(task lease-t1\) · node -e .* · since \d{4}-\d\d-\d\dT.* · pid \d+ — waiting, up to 30 s/.test(
      waited?.err ?? '',
    ),
    'the one that waited printed who held the machine: address, task, command and since when' +
      ' — ' +
      JSON.stringify([ra.err, rb.err]),
  );
});

// Two approval branches start from one main tip. Only one publisher may touch its index at a time.
test(
  'keyed publications serialize fast-forwards and preserve refusal evidence',
  { skip: process.platform === 'win32' && 'keyed publication lease currently requires a POSIX shell on win32' },
  async () => {
    const repo = path.join(SB, 'publication');
    mkdirSync(repo);
    const git = (...args) =>
      spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    const mustGit = (...args) => {
      const r = git(...args);
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    mustGit('init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, '.gitignore'), '.claude/worktrees/\n');
    writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    mustGit('add', '.');
    mustGit('commit', '-qm', 'base');
    const branch = (name) => {
      const at = path.join(repo, '.claude', 'worktrees', name);
      mustGit('worktree', 'add', '-q', '-b', `accept-${name}`, at, 'main');
      writeFileSync(path.join(at, `${name}.txt`), `${name}\n`);
      const r = spawnSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], {
        encoding: 'utf8',
      });
      if (r.status !== 0) throw new Error(r.stderr);
      const committed = spawnSync(
        'git',
        ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', name],
        {
          encoding: 'utf8',
        },
      );
      if (committed.status !== 0) throw new Error(committed.stderr);
    };
    branch('a');
    branch('b');
    writeFileSync(path.join(repo, 'owner-untracked.txt'), 'owner bytes\n');
    const stamps = path.join(SB, 'publish-stamps.log');
    const events = () =>
      existsSync(stamps)
        ? readFileSync(stamps, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    const result = (name) => path.join(SB, `publish-${name}.json`);
    const evidence = (name, cli, allEvents = events()) => ({
      cli,
      events: allEvents.filter((event) => event.name === name),
      file: result(name),
      exists: existsSync(result(name)),
    });
    const resultReady = ({ cli, events, exists }, code) =>
      cli.code === code &&
      cli.signal === null &&
      exists &&
      events.map((event) => event.event).join(',') === 'enter,exit';
    const neverEntered = ({ cli, events, exists }) => cli.signal === null && !exists && events.length === 0;
    const release = path.join(SB, 'release-publisher-a');
    const publisherScript = path.join(SB, 'publisher.cjs');
    writeFileSync(
      publisherScript,
      `
    const fs = require('fs'), cp = require('child_process'), path = require('path');
    const [name, releaseFile] = process.argv.slice(2);
    const repo = ${JSON.stringify(repo)};
    const stamp = (event) => fs.appendFileSync(${JSON.stringify(stamps)}, JSON.stringify({ name, event, at: Date.now() }) + ${JSON.stringify('\n')});
    const git = (...args) => cp.spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    const state = () => ({
      head: git('rev-parse', 'HEAD').stdout.trim(),
      status: git('status', '--porcelain', '--untracked-files=all').stdout,
      index: fs.readFileSync(path.join(repo, '.git', 'index')).toString('base64'),
      tracked: fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'),
      untracked: fs.readFileSync(path.join(repo, 'owner-untracked.txt'), 'utf8'),
    });
    stamp('enter');
    const publish = () => {
      const before = state();
      const merged = git('merge', '--ff-only', 'accept-' + name);
      const after = state();
      fs.writeFileSync(path.join(__dirname, 'publish-' + name + '.json'), JSON.stringify({ before, after, code: merged.status, stderr: merged.stderr }));
      stamp('exit');
      process.exitCode = merged.status ?? 1;
    };
    if (releaseFile) {
      const timer = setInterval(() => { if (fs.existsSync(releaseFile)) { clearInterval(timer); publish(); } }, 20);
    } else { publish(); }
  `,
    );
    const publisher = (name, ...args) => [process.execPath, publisherScript, name, ...args];
    const publishUnderLease = (name, key, wait, command) =>
      run(['--as', `approver:${name}`, '--key', key, '--wait', String(wait), '--', ...command], {
        drainStdio: true,
        waitFor: ' — waiting, up to ',
        env: { LC_ALL: 'C' },
      });
    const a = publishUnderLease('a', repo, 30, publisher('a', release));
    let b, ra, rb;
    try {
      await until(() => existsSync(stamps) || a.child.exitCode !== null || a.child.signalCode !== null);
      const alias = path.join(SB, 'publication-alias');
      symlinkSync(repo, alias);
      const timedOut = evidence('timeout', await publishUnderLease('timeout', alias, 0, publisher('timeout')).done);
      assert.ok(
        neverEntered(timedOut) &&
          timedOut.cli.code === 1 &&
          /clone publication lease is held by approver:a .* — waited .* the bound; your command was not run/.test(
            timedOut.cli.err,
          ),
        'a keyed lease wait refusal leaves no publisher entry, exit or result' + ' — ' + JSON.stringify(timedOut),
      );
      b = publishUnderLease('b', alias, 30, publisher('b'));
      await Promise.race([b.saw, b.done]);
      const otherRepo = path.join(SB, 'other-publication');
      mkdirSync(otherRepo);
      const otherMarker = path.join(SB, 'other-publisher.ran');
      const other = await publishUnderLease('other', otherRepo, 5, [
        process.execPath,
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(otherMarker)}, '1')`,
      ]).done;
      const aHolding = (seen) => seen.length === 1 && seen[0].name === 'a' && seen[0].event === 'enter';
      const duringOther = events();
      assert.ok(
        other.code === 0 && existsSync(otherMarker) && aHolding(duringOther),
        'a different clone key can publish while the first publisher is held' +
          ' — ' +
          JSON.stringify({ other, events: duringOther }),
      );
      const machineA = run(['--as', 'worker:machine-a', '--wait', '10', '--', ...measure('within-a')]);
      const machineB = run(['--as', 'worker:machine-b', '--wait', '10', '--', ...measure('within-b')]);
      const machineResults = await Promise.all([machineA.done, machineB.done]);
      const machineSpans = measuredSpans('within-');
      const [machineFirst, machineSecond] = machineSpans;
      const duringMachine = events();
      assert.ok(
        machineResults.every((r) => r.code === 0) &&
          machineSecond?.enter >= machineFirst?.exit &&
          aHolding(duringMachine),
        'machine holders still exclude each other while a keyed publisher holds the clone' +
          ' — ' +
          JSON.stringify({ machineResults, machineSpans, events: duringMachine }),
      );
    } finally {
      writeFileSync(release, 'go');
      [ra, rb] = await Promise.all([a.done, b?.done]);
    }
    const finished = events();
    const first = evidence('a', ra, finished);
    const second = evidence('b', rb, finished);
    assert.ok(resultReady(first, 0), JSON.stringify(first));
    assert.ok(resultReady(second, 128), JSON.stringify(second));
    const aExit = first.events.find((event) => event.event === 'exit')?.at;
    const bEnter = second.events.find((event) => event.event === 'enter')?.at;
    assert.ok(
      bEnter >= aExit && rb.err.includes('clone publication lease is held by approver:a'),
      'two publishers keyed by the canonical clone root, including a symlink alias, do not overlap' +
        ' — ' +
        JSON.stringify({ a: first, b: second }),
    );
    const accepted = JSON.parse(readFileSync(first.file, 'utf8'));
    const rejected = JSON.parse(readFileSync(second.file, 'utf8'));
    const target = mustGit('rev-parse', 'accept-a');
    assert.equal(accepted.code, 0);
    assert.notEqual(accepted.before.head, accepted.after.head);
    assert.equal(accepted.after.head, target);
    assert.equal(rejected.code, rb.code);
    assert.match(rejected.stderr, /not possible to fast-forward/i);
    assert.equal(JSON.stringify(rejected.before), JSON.stringify(rejected.after));
    assert.equal(rejected.before.head, target);
    assert.equal(rejected.before.status, '?? owner-untracked.txt\n');
    const missingCommand = path.join(SB, 'publisher-executable-does-not-exist');
    const failedLaunch = evidence('launch', await publishUnderLease('launch', repo, 0, [missingCommand]).done);
    assert.ok(
      neverEntered(failedLaunch) &&
        [126, 127].includes(failedLaunch.cli.code) &&
        failedLaunch.cli.err.includes(missingCommand) &&
        /not found|no such file/i.test(failedLaunch.cli.err),
      'a keyed child launch failure leaves no publisher entry, exit or result' + ' — ' + JSON.stringify(failedLaunch),
    );
    const missingMarker = path.join(SB, 'missing-key-command.ran');
    const missing = await run([
      '--key',
      path.join(SB, 'no-such-clone'),
      '--',
      'node',
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(missingMarker)}, '1')`,
    ]).done;
    assert.ok(
      missing.code === 1 && missing.err.includes('--key') && !existsSync(missingMarker),
      'a missing clone key refuses before running the publication command' + ' — ' + JSON.stringify(missing),
    );
  },
);

// A dead wrapper cannot free a clone lock while its exec'd publication command survives.
test(
  'keyed holder lasts until its child exits',
  { skip: process.platform === 'win32' && 'keyed publication lease currently requires a POSIX shell on win32' },
  async () => {
    const repo = path.join(SB, 'surviving-publication');
    mkdirSync(repo);
    const pidFile = path.join(SB, 'surviving-publisher.pid');
    const release = path.join(SB, 'release-survivor');
    const ran = path.join(SB, 'after-survivor.ran');
    orphans.push(pidFile);
    const survivor = [
      'node',
      '-e',
      `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 20);
  `,
    ];
    const holder = run(['--as', 'approver:killed-wrapper', '--key', repo, '--wait', '10', '--', ...survivor]);
    const { pid: commandPid, raw: rawPidBytes } = await waitForPid(pidFile);
    holder.child.kill('SIGKILL');
    await holder.done;
    const held = lease.readLease(ROOT, repo).holder;
    const waiter = run([
      '--as',
      'approver:after-kill',
      '--key',
      repo,
      '--wait',
      '10',
      '--',
      'node',
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(ran)}, '1')`,
    ]);
    let next;
    try {
      await until(() => waiter.err().includes('waiting') || existsSync(ran), 5000);
      assert.ok(held?.alive, JSON.stringify(held));
      assert.equal(held.childPid, commandPid, rawPidBytes);
      assert.match(waiter.err(), /waiting/);
      assert.equal(existsSync(ran), false);
    } finally {
      writeFileSync(release, 'go');
      next = await waiter.done;
    }
    assert.ok(
      next.code === 0 &&
        existsSync(ran) &&
        /^clone publication lease: free/.test(lease.leaseLines(ROOT, Date.now(), repo)[0]),
      'the next keyed publisher runs after the surviving child exits' +
        ' — ' +
        JSON.stringify({ next, lines: lease.leaseLines(ROOT, Date.now(), repo) }),
    );
  },
);

test(
  'keyed publication refuses on win32 without running the command or leaving a lock',
  { skip: process.platform !== 'win32' && 'Windows refusal check' },
  async () => {
    const repo = path.join(SB, 'win32-keyed-refusal');
    mkdirSync(repo);
    const marker = path.join(SB, 'win32-keyed-refusal.ran');
    const result = await run([
      '--as',
      'approver:win32',
      '--key',
      repo,
      '--wait',
      '5',
      '--',
      process.execPath,
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`,
    ]).done;
    const scope = createHash('sha256').update(realpathSync(repo)).digest('hex');
    const lock = path.join(ROOT, 'keys', `${scope}.lock`);
    assert.ok(
      result.code !== 0 &&
        result.err.includes('requires a POSIX shell') &&
        !existsSync(marker) &&
        !existsSync(lock) &&
        lease.readLease(ROOT, repo).holder === null,
      'win32 keyed publication refuses cleanly — ' + JSON.stringify({ result, lockExists: existsSync(lock) }),
    );
  },
);

// If the wrapper died before its child registered, automatic recovery has no safe proof.
test('a dead wrapper without a known child requires explicit recovery', async () => {
  const repo = path.join(SB, 'ambiguous-publication');
  mkdirSync(repo);
  const scope = createHash('sha256').update(realpathSync(repo)).digest('hex');
  const lock = path.join(ROOT, 'keys', `${scope}.lock`);
  mkdirSync(lock, { recursive: true });
  writeFileSync(
    path.join(lock, 'owner'),
    `${JSON.stringify({ pid: 2 ** 22 + 12345, since: new Date().toISOString() })}\n`,
  );
  const ran = path.join(SB, 'ambiguous-publisher.ran');
  const result = await run([
    '--as',
    'approver:ambiguous',
    '--key',
    repo,
    '--wait',
    '1',
    '--',
    'node',
    '-e',
    `require('fs').writeFileSync(${JSON.stringify(ran)}, '1')`,
  ]).done;
  assert.ok(
    result.code === 1 &&
      result.err.includes(lock) &&
      result.err.includes('verify the publisher and child are dead') &&
      !existsSync(ran) &&
      existsSync(lock),
    'a dead wrapper without a known child pid requires explicit recovery and runs no publisher' +
      ' — ' +
      JSON.stringify(result),
  );
});

// A holder killed mid-measurement: the waiter proceeds by liveness, well inside its bound.
test('status tracks the holder and recovery after SIGKILL', async () => {
  const pidFile = path.join(SB, 'killed-child.pid');
  orphans.push(pidFile);
  const holder = run(['--as', 'worker:dies', '--task', 'lease-t1', '--wait', '30', '--', ...sitter(pidFile)]);
  await waitForPid(pidFile);
  const ran = path.join(SB, 'after-kill.ran');
  const waiter = run(
    [
      '--as',
      'worker:next',
      '--task',
      'lease-t1',
      '--wait',
      '30',
      '--',
      'node',
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(ran)},'1')`,
    ],
    { waitFor: 'waiting' },
  );
  await waiter.saw;
  const seen = lease.leaseLines(ROOT);
  holder.child.kill('SIGKILL');
  const r = await waiter.done;
  await holder.done;
  reap(pidFile);
  assert.ok(
    /^machine lease: held by worker:dies \(task lease-t1\) · node -e .* · pid \d+$/.test(seen[0]) &&
      seen.length === 2 &&
      /^machine lease: waiting — worker:next \(task lease-t1\) · node -e /.test(seen[1]),
    'status names the holder and the waiter while one waits on the other' + ' — ' + JSON.stringify(seen),
  );
  assert.ok(
    r.code === 0 && existsSync(ran) && r.ms < 20_000,
    'a holder killed with SIGKILL does not block the waiter: it runs its command, far inside its 30 s bound' +
      ' — ' +
      JSON.stringify({ code: r.code, ms: r.ms, err: r.err }),
  );
  assert.ok(
    /^machine lease: free/.test(lease.leaseLines(ROOT).join('\n')) && lease.leaseLines(ROOT).length === 1,
    'after both, the machine reads free and no waiter is left listed' + ' — ' + JSON.stringify(lease.leaseLines(ROOT)),
  );
});

// The bound: a live holder that outlasts it is named in the refusal, and nothing is run.
test('timeout and signal preserve holder and child exit semantics', async () => {
  const pidFile = path.join(SB, 'bound-child.pid');
  orphans.push(pidFile);
  const holder = run(['--as', 'worker:long', '--task', 'lease-t2', '--wait', '30', '--', ...sitter(pidFile)]);
  await waitForPid(pidFile);
  const ran = path.join(SB, 'bound.ran');
  const r = await run([
    '--as',
    'worker:short',
    '--wait',
    '1',
    '--',
    'node',
    '-e',
    `require('fs').writeFileSync(${JSON.stringify(ran)},'1')`,
  ]).done;
  const ranBeforeRelease = existsSync(ran);
  holder.child.kill('SIGTERM');
  const h = await holder.done;
  assert.ok(
    r.code === 1 &&
      !ranBeforeRelease &&
      /machine lease is held by worker:long \(task lease-t2\) · .* — waited \d+ s, the bound; your command was not run/.test(
        r.err,
      ),
    "past the bound the waiter fails with the holder's line and does not run its command" + ' — ' + JSON.stringify(r),
  );
  assert.ok(
    h.code === 143 && /^machine lease: free/.test(lease.leaseLines(ROOT)[0]),
    "a signal to the holder reaches its command, the wrapper exits with that command's code, and the lease is free" +
      ' — ' +
      JSON.stringify({ h, lines: lease.leaseLines(ROOT) }),
  );
});

// Exit code of the command, and a refusal with nothing to run.
test('command exit code and missing command refusal', async () => {
  const r = await run(['--wait', '30', '--', 'node', '-e', 'process.exit(7)']).done;
  assert.equal(r.code, 7, "the wrapper exits with the command's own code" + ' — ' + JSON.stringify(r));
  const none = await run(['--as', 'worker:x']).done;
  assert.ok(
    none.code === 1 && none.err.includes('lease: no command to run'),
    'no command is a refusal that shows the form' + ' — ' + JSON.stringify(none),
  );
});

// A waiter that meets a holder between its `mkdir` and its record names it once the record lands.
test('waiter identifies a holder that publishes its record late', async () => {
  const root = path.join(SB, 'early');
  const pidFile = path.join(SB, 'early-holder.pid');
  orphans.push(pidFile);
  const sleeper = spawn(
    process.execPath,
    [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid)+'\\n');setTimeout(()=>{},60000)`,
    ],
    { stdio: 'ignore' },
  );
  await waitForPid(pidFile);
  const lock = path.join(root, 'machine.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(
    path.join(lock, 'owner'),
    `${JSON.stringify({ pid: sleeper.pid, session: null, since: new Date().toISOString() })}\n`,
  );
  const child = spawn(
    process.execPath,
    [CLI, 'lease', '--as', 'worker:early', '--wait', '30', '--', 'node', '-e', ''],
    { cwd: SB, env: { ...ENV, [lease.LEASE_DIR_VAR]: root }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let err = '';
  child.stderr.on('data', (d) => {
    err += d;
  });
  const done = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code));
  });
  await until(() => lease.readLease(root).waiters.length === 1);
  await new Promise((r) => {
    setTimeout(r, 600);
  });
  writeFileSync(
    path.join(lock, 'holder.json'),
    `${JSON.stringify({ address: 'worker:late', task: 'lease-t4', command: 'npm test' })}\n`,
  );
  await until(() => err.includes('waiting'));
  rmSync(lock, { recursive: true, force: true });
  const code = await done;
  reap(pidFile);
  assert.ok(
    code === 0 &&
      /^machine lease is held by worker:late \(task lease-t4\) · npm test · /.test(err) &&
      !err.includes('named no address'),
    'a holder caught before its record is written is named by the wait line once the record lands, not as a nameless caller' +
      ' — ' +
      JSON.stringify({ code, err }),
  );
});

// A lock left by a dead process reads as such in `status` until the next taker drops it.
test('status distinguishes a dead PID from a held lease', () => {
  const root = path.join(SB, 'dead');
  mkdirSync(path.join(root, 'machine.lock'), { recursive: true });
  writeFileSync(
    path.join(root, 'machine.lock', 'owner'),
    `${JSON.stringify({ pid: 2 ** 22 + 12345, session: null, since: '2026-09-25T10:00:00.000Z' })}\n`,
  );
  writeFileSync(
    path.join(root, 'machine.lock', 'holder.json'),
    `${JSON.stringify({ address: 'worker:gone', task: 'lease-t3', command: 'npm test' })}\n`,
  );
  const lines = lease.leaseLines(root);
  assert.ok(
    /^machine lease: left by a dead process — worker:gone \(task lease-t3\) · npm test · since 2026-09-25T10:00:00.000Z/.test(
      lines[0],
    ),
    'status says a lock of a dead pid was left, names it, and does not call it held' + ' — ' + JSON.stringify(lines),
  );
});

// A lease directory this user does not own is refused before anything is created in it.
if (process.getuid?.() !== 0 && process.platform !== 'win32') {
  test('foreign and symlink lease roots are refused before command execution', async () => {
    const marker = path.join(SB, 'foreign.ran');
    const foreign = await run(
      [
        '--as',
        'worker:x',
        '--wait',
        '5',
        '--',
        'node',
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(marker)},'1')`,
      ],
      { env: { [lease.LEASE_DIR_VAR]: '/' } },
    ).done;
    assert.ok(
      foreign.code === 1 &&
        !existsSync(marker) &&
        /lease directory \/ belongs to uid 0, not to this user .* your command was not run/.test(foreign.err) &&
        !existsSync('/machine.lock') &&
        !existsSync('/waiters'),
      'a lease directory owned by another user is refused: nothing runs and nothing is created in it' +
        ' — ' +
        JSON.stringify(foreign),
    );
    const target = path.join(SB, 'link-target');
    mkdirSync(target);
    const link = path.join(SB, 'link');
    symlinkSync(target, link);
    const linked = await run(['--wait', '5', '--', 'node', '-e', 'process.exit(0)'], {
      env: { [lease.LEASE_DIR_VAR]: link },
    }).done;
    assert.ok(
      linked.code === 1 && linked.err.includes('is a symbolic link') && readdirSync(target).length === 0,
      'a lease directory that is a symbolic link is refused, and nothing is created behind it' +
        ' — ' +
        JSON.stringify(linked),
    );
  });
}

// The default place is outside every store home and one per user of the machine.
test('default lease root is per user', () => {
  const env = { ...process.env };
  delete env[lease.LEASE_DIR_VAR];
  const root = lease.leaseRoot(env);
  assert.ok(
    process.platform === 'win32' ? root.endsWith('promptobus-lease') : root === `/tmp/promptobus-${process.getuid()}`,
    'without the override the lease lives in one machine-wide place per user, not in a store home' + ' — ' + root,
  );
});
