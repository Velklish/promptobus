import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';
import * as store from '../lib/store.js';
import { createRegistry } from '../dist/index.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { sweep } from '../lib/sweep.js';

const SB = makeSandbox('promptobus-sweep-');
writeHostConfig(SB);
const home = path.join(SB, '.promptobus');
const address = 'worker:accepted';
store.bindSessionIdentity(() => ({ id: 'fixture-owner' }));

function fixture(task, hook) {
  store.createTask(home, { id: task, title: 'async sweep fixture', owner: 'fixture-owner' });
  store.upsertParticipant(
    home,
    task,
    store.participantRecord(address, { harness: 'opencode', sessionRef: 'dead-fixture' }),
  );
  const sidecar = store.participantSessionPath(home, task, address);
  mkdirSync(path.dirname(sidecar), { recursive: true });
  writeFileSync(sidecar, 'fixture');
  const registry = createRegistry({
    drivers: {
      opencode: {
        ...opencodeDriver,
        inspect: () => ({ state: 'gone', busy: false, stall: null, id: null }),
        sweepParticipant: hook,
      },
    },
  });
  return {
    sidecar,
    lock: path.join(store.taskDir(home, task), '.lock'),
    run: () => sweep(SB, { task, address }, { registry }),
  };
}

function checkPublicArguments(args, task) {
  assert.equal(args.length, 2, 'custom hook received private cleanup context');
  assert.equal(args[0].sessionRef, 'dead-fixture');
  assert.equal(args[1], task);
}

function checkFreshRead(task, title) {
  const file = path.join(store.taskDir(home, task), 'task.json');
  store.withTaskCache(() => {
    store.readTask(home, task);
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    meta.title = title;
    writeFileSync(file, JSON.stringify(meta));
    assert.equal(store.readTask(home, task).title, title, 'journal cache remained active during async lock');
  });
}

test('sweep holds the lock against local and external relifts until the custom hook settles', async () => {
  const task = 'async-sweep-t20261013-140000';
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const { sidecar, lock, run } = fixture(task, async (...args) => {
    calls.push(args);
    entered.resolve(existsSync(lock));
    await release.promise;
    checkFreshRead(task, 'adapter reread');
  });
  let code,
    finished = false;
  const pending = capture(async () => {
    code = await run();
    finished = true;
  });
  try {
    assert.equal(await Promise.race([entered.promise, pending]), true, 'hook entered without journal lock');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(readFileSync(sidecar, 'utf8'), 'fixture');
    assert.ok(existsSync(lock));
    let relifted = false;
    assert.throws(
      () =>
        store.withTaskLock(
          home,
          task,
          () => {
            relifted = true;
          },
          { waitMs: 20 },
        ),
      /lock|journal/,
    );
    assert.equal(relifted, false);
    const script = `import { withTaskLock } from ${JSON.stringify(new URL('../lib/store.js', import.meta.url).href)};
try { withTaskLock(${JSON.stringify(home)}, ${JSON.stringify(task)}, () => {}, {waitMs: 30}); }
catch (error) { console.error(error.message); process.exitCode = 7; }`;
    const concurrent = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(concurrent.status, 7, concurrent.stderr);
    assert.match(concurrent.stderr, /journal is busy/);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(calls.length, 1);
  checkPublicArguments(calls[0], task);
  assert.equal(code, 0);
  assert.equal(finished, true);
  assert.equal(existsSync(sidecar), false);
  assert.equal(existsSync(lock), false);
  assert.equal(store.readTask(home, task).status, 'active');
});

test('rejected sweep retains the participant and its files until a successful retry', async (t) => {
  const task = 'async-retry-t20261013-140000';
  const calls = [];
  const { sidecar, lock, run } = fixture(task, async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error('fixture cleanup rejected');
  });
  const pointer = () => JSON.stringify(store.participantOf(store.readTask(home, task), address));
  const before = pointer();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const rejection = await expectFail(run);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejection.failed, true, rejection.out);
  assert.match(
    rejection.out,
    /could not clear the harness state of participant worker:accepted: fixture cleanup rejected; participant files retained/,
  );
  assert.deepEqual(unhandled, []);
  assert.equal(calls.length, 1);
  checkPublicArguments(calls[0], task);
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(sidecar, 'utf8'), 'fixture');
  assert.equal(pointer(), before);
  assert.equal(store.readTask(home, task).status, 'active');
  assert.ok(!store.readTask(home, task).adapter.worktreesSwept);
  await capture(async () => assert.equal(await run(), 0));
  assert.equal(calls.length, 2);
  checkPublicArguments(calls[1], task);
  assert.equal(existsSync(sidecar), false);
  assert.equal(existsSync(lock), false);
});

test('overlapping locks suspend the journal cache until the last release', async () => {
  const task = 'async-overlap-t20261013-140000';
  const other = 'async-other-t20261013-140000';
  for (const id of [task, other])
    store.createTask(home, { id, title: 'overlapping lock fixture', owner: 'fixture-owner' });
  function hold(id) {
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const pending = store.withTaskLockAsync(home, id, async () => {
      entered.resolve();
      await release.promise;
    });
    return { entered: Promise.race([entered.promise, pending]), release: release.resolve, pending };
  }
  const first = hold(task),
    second = hold(other);
  try {
    await Promise.all([first.entered, second.entered]);
    first.release();
    await first.pending;
    checkFreshRead(task, 'overlap adapter');
  } finally {
    first.release();
    second.release();
    await Promise.all([first.pending, second.pending]);
  }
  store.withTaskCache(() => assert.equal(store.readTask(home, task), store.readTask(home, task)));
});

test('a throwing lock callback releases the journal and restores the cache', async () => {
  const task = 'async-throw-t20261013-140000';
  store.createTask(home, { id: task, title: 'throwing lock fixture', owner: 'fixture-owner' });
  await assert.rejects(
    store.withTaskLockAsync(home, task, () => {
      throw new Error('lock callback rejected');
    }),
    { message: 'lock callback rejected' },
  );
  assert.equal(existsSync(path.join(store.taskDir(home, task), '.lock')), false);
  store.withTaskCache(() => assert.equal(store.readTask(home, task), store.readTask(home, task)));
});
