import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cli, exitAfterFork, leadFixture } from './lead-cli.mjs';
import { waitFor } from './harness.mjs';
import { bus, participantRecord, taskExists } from '../lib/store.js';
import { codexDriver } from '../lib/driver-codex.js';
import { readStopConfirmation } from '../lib/codex-command-receipts.js';
import { holderAlive, holderLogFile, pidAlive, readSession, sessionFile, writeSession } from '../lib/codex-session.js';
const readyForStop = (record, launchId) =>
  record?.launchId === launchId &&
  record.state === 'binding' &&
  record.rpcSocket &&
  record.threadId &&
  record.holderPid &&
  record.appPid
    ? record
    : null;

function listenerBarrier(root, harness) {
  const preload = path.join(root, 'hold-listen.cjs');
  writeFileSync(
    preload,
    `
const { readFileSync, writeFileSync, renameSync, existsSync } = require('node:fs');
const path = require('node:path');
const { Server } = require('node:net');
const file = process.argv[2], launchId = process.argv[3];
if (process.argv[1] !== ${JSON.stringify(path.resolve('lib/codex-hold.js'))}
  || path.dirname(file) !== ${JSON.stringify(path.join(realpathSync(harness.stateHome), 'sessions'))}
  || JSON.parse(readFileSync(file, 'utf8')).launchId !== launchId) throw new Error('unowned holder barrier');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const spawn = cp.spawn;
cp.spawn = (...args) => {
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const child = spawn(...args);
  if (args[0] === record.bin && args[1]?.includes('app-server')) {
    const release = path.join(${JSON.stringify(root)}, record.task + '.fork-release');
    const marker = path.join(${JSON.stringify(root)}, record.task + '.forked');
    writeFileSync(marker + '.tmp', JSON.stringify({ ref: record.ref, launchId, appPid: child.pid }));
    renameSync(marker + '.tmp', marker);
    const until = Date.now() + 10000, pause = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(release)) {
      if (Date.now() >= until) throw new Error('owned app fork barrier was not released');
      Atomics.wait(pause, 0, 0, 10);
    }
  }
  return child;
};
syncBuiltinESMExports();
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const record = JSON.parse(readFileSync(file, 'utf8'));
  if (args[0] !== record.rpcSocket || record.launchId !== launchId) throw new Error('holder barrier ownership changed');
  const release = path.join(${JSON.stringify(root)}, record.task + '.release');
  let poll, released = false;
  const cleanup = () => { clearInterval(poll); clearTimeout(timer); process.off('exit', cleanup); };
  const resume = () => {
    if (released || !existsSync(release)) return;
    released = true;
    try { listen.apply(this, args); } finally { cleanup(); }
  };
  const timer = setTimeout(() => {
    resume();
    if (released) return;
    try { this.emit('error', new Error('owned listener barrier was not released')); } finally { cleanup(); }
  }, 10000);
  process.once('exit', cleanup);
  try {
    poll = setInterval(resume, 20);
    const marker = path.join(${JSON.stringify(root)}, record.task + '.listening');
    writeFileSync(marker + '.tmp', JSON.stringify(record));
    renameSync(marker + '.tmp', marker);
    resume();
  } catch (error) { cleanup(); throw error; }
  return this;
};
`,
  );

  return preload;
}
for (const present of [true, false]) {
  test(
    present
      ? 'listener deadline consumes a durable release before the delayed poll'
      : 'listener deadline refuses a missing release before the delayed poll',
    async (t) => {
      const { root, harness, env, run } = await leadFixture(t, 'controlled-listener-' + present);
      const preload = listenerBarrier(root, harness);
      const controlled = path.join(root, 'delayed-poll.cjs');
      writeFileSync(
        controlled,
        `
const fs = require('node:fs');
const { Server } = require('node:net');
const file = process.argv[2], present = process.argv[3] === 'present';
const record = JSON.parse(fs.readFileSync(file, 'utf8'));
const release = ${JSON.stringify(root)} + '/' + record.task + '.release';
const { mock } = require('node:test');
mock.timers.enable({ apis: ['setTimeout'] });
const events = [];
const note = event => events.push({ event, ns: process.hrtime.bigint().toString(), release: fs.existsSync(release) });
const rename = fs.renameSync, listen = Server.prototype.listen, timeout = setTimeout;
let heldPoll;
global.setInterval = (callback, ms) => {
  if (heldPoll || !(ms > 0 && ms < 10000)) throw new Error('unexpected owned listener poll');
  note('poll-held');
  heldPoll = callback;
  return callback;
};
global.clearInterval = handle => {
  if (handle !== heldPoll) throw new Error('unexpected owned listener poll handle');
  note('poll-cleared');
};
fs.renameSync = (...args) => { rename(...args); if (args[1].endsWith('.listening')) note('marker'); };
Server.prototype.listen = function (...args) { note('actual-listen'); return listen.apply(this, args); };
global.setTimeout = (callback, ms) => {
  if (ms !== 10000) throw new Error('unexpected owned listener deadline');
  note('timer-armed');
  return timeout(() => {
    note('timer');
    try { callback(); } finally {
      note('poll-delivered'); heldPoll();
    }
  }, ms);
};
process.argv = [process.execPath, ${JSON.stringify(path.resolve('lib/codex-hold.js'))}, file, record.launchId];
require(${JSON.stringify(preload)});
const server = new Server();
server.on('error', error => { note('error:' + error.message); if (server.listening) server.close(); });
server.on('listening', () => { note('listening'); server.close(() => note('server-closed')); });
note('listen');
server.listen(record.rpcSocket, '127.0.0.1');
note('listen-return');
if (present) { fs.writeFileSync(release, 'release\\n'); note('release'); }
mock.timers.tick(9999);
note('before-deadline');
mock.timers.tick(1);
mock.timers.reset();
process.once('beforeExit', () => console.log(JSON.stringify(events)));
`,
      );
      const record = {
        ref: 'controlled-listener-' + present,
        launchId: 'owned-listener-' + present,
        task: 'controlled-listener-' + present,
        rpcSocket: 0,
      };
      const file = sessionFile(record.ref, env);
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(record), { mode: 0o600 });

      t.after(() => rmSync(file, { force: true }));
      const result = run([controlled, file, present ? 'present' : 'absent'], 15000);
      assert.equal(result.status, 0, result.output);
      const events = JSON.parse(result.stdout);
      t.diagnostic('controlled owned listener schedule: ' + JSON.stringify({ present, events }));
      assert.deepEqual(
        events.map((e) => e.event),
        [
          'listen',
          'timer-armed',
          'poll-held',
          'marker',
          'listen-return',
          ...(present ? ['release'] : []),
          'before-deadline',
          'timer',
          ...(present ? ['actual-listen'] : ['error:owned listener barrier was not released']),
          'poll-cleared',
          'poll-delivered',
          ...(present ? ['listening', 'server-closed'] : []),
        ],
      );
      assert.equal(events.find((e) => e.event === 'listen-return').release, false);
      assert.equal(events.find((e) => e.event === 'timer').release, present);
    },
  );
}
for (const [index, title] of ['Startup root', 'Different startup root', 'Unbound startup root'].entries()) {
  test(title + ': lock excludes retry before PID publication and Stop waits for the owned listener', async (t) => {
    const task = `lead-startup-t20261001-00000${index + 1}`;

    const { root, harness, env, host, run, start, sessions } = await leadFixture(
      t,
      task,
      '# Startup root\nPreserve its only native holder.\n',
    );
    const preload = listenerBarrier(root, harness);
    const child = exitAfterFork(root, preload);
    const launched = run([child, ...start], 15000);
    assert.equal(launched.status, 0, launched.output);
    const retained = await waitFor(
      () => {
        const marker = path.join(root, task + '.forked');
        if (!existsSync(marker)) return null;
        const fork = JSON.parse(readFileSync(marker, 'utf8'));
        const record = readSession(fork.ref, env);
        return record?.launchId === fork.launchId && pidAlive(fork.appPid) ? { record, appPid: fork.appPid } : null;
      },
      { timeoutMs: 10000 },
    );

    assert.ok(retained, 'timeout at app-server fork barrier');
    const before = retained.record;
    assert.equal(before.holderPid, null);
    assert.equal(before.appPid, null);
    assert.equal(taskExists(host.promptobusHome(), task), false);
    assert.ok(holderAlive(before.ref, env));
    const retry = run([cli, ...start, '--title', title], 15000);
    assert.equal(retry.status, 1, retry.output);
    assert.match(retry.output, /live unbound Codex root/);
    const after = readSession(before.ref, env);
    assert.equal(after.launchId, before.launchId);
    assert.equal(after.prompt, before.prompt);
    assert.equal(sessions().length, 1);
    writeFileSync(path.join(root, task + '.fork-release'), 'release\n');
    const published = await waitFor(
      () => {
        const file = path.join(root, task + '.listening');
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
      },
      { timeoutMs: 10000 },
    );

    assert.ok(published, 'timeout at listener barrier');
    assert.equal(published.launchId, before.launchId);
    assert.ok(published.threadId);
    assert.ok(published.holderPid);
    assert.equal(published.appPid, retained.appPid);
    assert.equal(published.state, 'starting');
    assert.equal(existsSync(published.rpcSocket), false);
    if (index < 2)
      bus(host.promptobusHome(), { cli: host.version }).createTask({
        id: task,
        title,
        owner: participantRecord('orchestrator', {
          harness: 'codex',
          mode: 'managed',
          owner: published.threadId,
          sessionRef: published.ref,
          sessionId: published.threadId,
          nativeLaunchId: published.launchId,
        }),
      });
    let stopCalls = 0;
    const cleanup = (async () => {
      const bound = await waitFor(() => readyForStop(readSession(before.ref, env), before.launchId), {
        timeoutMs: 10000,
      });

      assert.ok(bound, 'listener did not publish binding for ' + before.launchId);
      stopCalls += 1;
      return { bound, stopped: await codexDriver.stop(before.ref) };
    })();
    await new Promise(setImmediate);

    assert.equal(stopCalls, 0);
    writeFileSync(path.join(root, task + '.release'), 'release\n');
    const { bound, stopped } = await cleanup;

    assert.equal(stopCalls, 1);
    assert.equal(holderAlive(bound.ref, env), false);
    assert.equal(pidAlive(bound.appPid), false);
    assert.ok(readStopConfirmation(bound.commandReceiptFile, bound).ok);
    if (index < 2) {
      assert.equal(stopped.ok, true, stopped.note);
      assert.equal(stopped.stopped, true, stopped.note);
      return;
    }
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, false);
    assert.equal(stopped.attempted, true);
    assert.match(stopped.note, /record retirement unresolved: task .* is not in/);
    const files = [sessionFile(bound.ref, env), path.join(bound.codexHome, 'auth.json'), bound.commandReceiptFile];
    const bytes = files.map((file) => readFileSync(file, 'utf8'));
    await new Promise(setImmediate);
    assert.equal(taskExists(host.promptobusHome(), task), false);
    assert.equal(readSession(bound.ref, env).launchId, bound.launchId);
    assert.ok(existsSync(bound.codexHome));
    assert.ok(readStopConfirmation(bound.commandReceiptFile, bound).ok);
    for (const [i, file] of files.entries()) assert.equal(readFileSync(file, 'utf8'), bytes[i], file);
  });
}
test('delayed holder refuses a replacement nonce before writing its log', async (t) => {
  const { root, env, run } = await leadFixture(t, 'delayed-old-holder');
  const ref = 'delayed-old-holder';
  const replacement = {
    ref,
    launchId: 'replacement-nonce',
    state: 'starting',
    prompt: 'Replacement scope',
    bin: '/fixture/must-not-start',
    cwd: root,
    codexHome: path.join(root, 'replacement-private'),
  };
  writeSession(replacement, env);
  const file = sessionFile(ref, env);
  const originalBytes = readFileSync(file, 'utf8');

  const old = run([path.resolve('lib/codex-hold.js'), file, 'original-nonce'], 10000);
  assert.equal(old.status, 3, old.output);
  assert.match(old.stderr, /launch ownership changed/);
  assert.equal(readFileSync(file, 'utf8'), originalBytes);
  assert.equal(existsSync(holderLogFile(ref, env)), false);
});
