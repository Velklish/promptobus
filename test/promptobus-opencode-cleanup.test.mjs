// Participant cleanup through the public sweep and closed-task done, with dummy holders.
import './home.mjs';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';
import * as store from '../lib/store.js';
import { createRegistry } from '../dist/index.js';
import { opencodeDriver, stopOpenCodeSession } from '../lib/driver-opencode.js';
import { sessionKey } from '../lib/harness-registry.js';
import { pidAlive, reapHolder } from '../lib/opencode-session.js';
import { openObservedSession } from '../lib/observed-session.js';
import { withDirLockAsync } from '../dist/fs/lock.js';
import { writeTask } from '../dist/bus/store.js';
import { processIdentity } from '../lib/service-state.js';
import { sweep } from '../lib/sweep.js';
import { createWorktree } from '../lib/worktree.js';
import { done } from '../lib/done.js';
import { waitFor } from './harness.mjs';

const SB = makeSandbox('promptobus-driver-opencode-cleanup-');
writeHostConfig(SB);
const HOME = store.canonicalPath(path.join(SB, '.promptobus'));
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'opencode-state');
const sessions = path.join(process.env.PROMPTOBUS_OPENCODE_HOME, 'sessions');
mkdirSync(sessions, { recursive: true });
const TASK = 'opencode-cleanup-t20261006-140000';
const OTHER = 'opencode-cleanup-other-t20261006-140000';
const OWNER = 'cleanup-owner';
store.bindSessionIdentity(() => ({ id: OWNER }));
store.createTask(HOME, { id: TASK, title: 'participant cleanup', owner: OWNER });
store.createTask(HOME, { id: OTHER, title: 'another task', owner: OWNER });

const deleted = [];
const interrupted = [];
const server = createServer((req, res) => {
  if (req.method === 'DELETE') deleted.push(req.url);
  if (req.method === 'POST' && req.url.includes('/interrupt?')) interrupted.push(req.url);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [] }));
});

let url, other, otherBefore;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  other = fixture(OTHER, 'worker:accepted', await holder(), 'other');
  otherBefore = snapshot(other);
});
after(async () => {
  try {
    await Promise.all(children.map((child) => reapHolder(child.pid, { identity: child.ownedIdentity })));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const children = [];
async function holder() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  children.push(child);
  await once(child, 'spawn');
  child.ownedIdentity = processIdentity(child.pid);
  return child;
}
function fixture(task, address, child, session) {
  const ref = `${task}:${address}`;
  const record = store.participantSessionPath(HOME, task, address);
  const log = `${record}.holder.log`;
  const registry = path.join(sessions, `${sessionKey(ref)}.json`);
  mkdirSync(path.dirname(record), { recursive: true });
  writeFileSync(
    record,
    JSON.stringify({
      home: HOME,
      task,
      address,
      holderPid: child.pid,
      holderProcess: child.ownedIdentity,
      url,
      sessionId: session,
      password: 'fixture',
      log,
    }),
    { mode: 0o600 },
  );
  writeFileSync(log, `${address} holder log\n`);
  writeFileSync(registry, JSON.stringify({ ref, task, address, recordPath: record, sessionId: session }), {
    mode: 0o600,
  });
  const participant = store.participantRecord(address, { harness: 'opencode', sessionRef: ref, sessionId: session });
  store.upsertParticipant(HOME, task, participant);
  return { participant, child, record, log, registry, session };
}
const files = (f) => [f.record, f.log, f.registry];
const snapshot = (f) => files(f).map((p) => readFileSync(p, 'utf8'));

async function deadHolder() {
  const child = await holder();
  const exited = once(child, 'exit');
  await reapHolder(child.pid, { identity: child.ownedIdentity });
  await exited;
  return child;
}

function assertPreserved(f, before) {
  assert.ok(pidAlive(f.child.pid), f.session);
  assert.deepEqual(snapshot(f), before, f.session);
}

function assertRemoved(f) {
  assert.equal(pidAlive(f.child.pid), false, f.session);
  for (const file of files(f)) assert.equal(existsSync(file), false, file);
}
const endedSessions = (participants) =>
  Object.fromEntries(
    participants.map((p) => [store.addressOf(p), { state: 'gone', busy: false, stall: null, id: p.sessionRef }]),
  );
const registry = createRegistry({ drivers: { opencode: opencodeDriver } });

async function scopedStopFixture(task, observed = false) {
  store.createTask(HOME, { id: task, title: 'Scoped Stop fixture', owner: OWNER });
  if (observed) {
    const storage = path.join(SB, 'thr_scoped');
    mkdirSync(storage, { recursive: true });
    writeTask(
      HOME,
      {
        ...store.readTask(HOME, task),
        adapter: { bbObservation: { threadId: 'thr_scoped', storage, protocol: 'native', nativeVersion: 2 } },
      },
      () => new Date(),
    );
  }
  const address = 'reviewer:scoped';
  const f = fixture(task, address, await holder(), task);
  const ref = f.participant.sessionRef;
  const launchId = `${task}-launch`;
  for (const [file, extra] of [
    [f.record, { ref, launchId }],
    [f.registry, { home: HOME, launchId }],
  ]) {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...extra }));
  }
  const selected = {
    home: HOME,
    task,
    address,
    launchId,
    sessionId: f.session,
    verify: () => {
      if (!store.ownership(HOME, task, 'orchestrator', OWNER).allowed)
        throw new Error('fixture Stop authority changed');
    },
  };
  return { ...f, task, ref, selected };
}

test('cleanup docs specify participant scope, awaited done and pending reviewers without worktrees', () => {
  const driverDoc = readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8');
  const cliDoc = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

  assert.ok(driverDoc.includes('registry records matching both task and\nparticipant address'), 'driver scope');
  assert.ok(cliDoc.includes('matches both task and participant address and preserves live peers'), 'CLI scope');
  assert.ok(readme.includes("`done` awaits each dead participant's cleanup"), 'README done');
  for (const [name, text] of Object.entries({ driverDoc, cliDoc, readme }))
    assert.ok(text.includes('keep the sweep pending, even without a worktree'), name);
});

test('a foreign context cannot borrow a held task lock or bypass self-refusal', async () => {
  const task = 'opencode-borrow-t20261006-140000';
  store.createTask(HOME, { id: task, title: 'foreign lock', owner: OWNER });
  const accepted = fixture(task, 'worker:accepted', await deadHolder(), 'borrow');
  const before = snapshot(accepted);
  const count = deleted.length;
  await store.withTaskLockAsync(HOME, task, async () => {
    await assert.rejects(
      opencodeDriver.sweepParticipant(accepted.participant, task, undefined, {
        home: `${HOME}-foreign`,
        task,
        taskLocked: true,
      }),
      /belongs to another task scope/,
    );
    await assert.rejects(opencodeDriver.sweepParticipant(accepted.participant, task), /asynchronous.*synchronous/);
  });
  assert.equal(deleted.length, count);
  assert.deepEqual(snapshot(accepted), before);
});

test('public sweep removes only the dead participant and done later removes the remaining task sessions', async () => {
  const accepted = fixture(TASK, 'worker:accepted', await deadHolder(), 'accepted');
  const peer = fixture(TASK, 'worker:peer', await holder(), 'peer');
  const peerBefore = snapshot(peer);

  assert.ok(pidAlive(peer.child.pid));
  assert.ok(pidAlive(other.child.pid));
  const count = deleted.length;
  await capture(async () => sweep(SB, { task: TASK, address: 'worker:accepted' }, { registry }));

  assertRemoved(accepted);
  assert.deepEqual(deleted.slice(count), ['/api/session/accepted']);
  assertPreserved(peer, peerBefore);
  assertPreserved(other, otherBefore);
  assert.equal(store.readTask(HOME, TASK).status, 'active');
  const repeated = await opencodeDriver.sweepParticipant(accepted.participant, TASK, undefined, {
    home: HOME,
    task: TASK,
  });

  assert.equal(repeated.swept, 0);
  assertPreserved(peer, peerBefore);
  assertPreserved(other, otherBefore);
  const unnamed = await opencodeDriver.sweepParticipant({ metadata: {} }, TASK);

  assert.equal(unnamed.swept, 0);
  await assert.rejects(
    opencodeDriver.sweepParticipant(peer.participant, OTHER, undefined, { home: HOME, task: OTHER }),
    /selected participant changed/,
  );
  assertPreserved(peer, peerBefore);
  assertPreserved(other, otherBefore);
  const remaining = fixture(TASK, 'reviewer:remaining', await holder(), 'remaining');
  await capture(async () => done(SB, { task: TASK, 'keep-sessions': true, snapshot: endedSessions }));
  await waitFor(() => !pidAlive(peer.child.pid) && !pidAlive(remaining.child.pid), { timeoutMs: 5000 });

  assertRemoved(peer);
  assertRemoved(remaining);
  assert.equal(store.readTask(HOME, TASK).status, 'done');
  assertPreserved(other, otherBefore);
  assert.deepEqual(deleted.slice(count).sort(), [
    '/api/session/accepted',
    '/api/session/peer',
    '/api/session/remaining',
  ]);
  await capture(async () => done(SB, { task: TASK, 'keep-sessions': true, snapshot: endedSessions }));

  assertPreserved(other, otherBefore);
  assert.equal(deleted.length, count + 3);
});

for (const state of ['alive', 'unknown']) {
  test(`done retains a ${state} reviewer without a worktree until a later snapshot proves it gone`, async () => {
    const task = `opencode-retained-${state}-t20261006-140000`;
    store.createTask(HOME, { id: task, title: 'retained reviewer cleanup', owner: OWNER });
    const worker = fixture(task, 'worker:finished', await deadHolder(), `finished-${state}`);
    const reviewer = fixture(task, 'reviewer:retained', await holder(), `retained-${state}`);
    const reviewerBefore = snapshot(reviewer);
    const deletionsBefore = deleted.length;
    const retainedSessions = (participants) =>
      Object.fromEntries(
        participants.map((p) => [
          store.addressOf(p),
          {
            state: p.sessionRef === reviewer.participant.sessionRef ? state : 'gone',
            busy: false,
            stall: null,
            id: p.sessionRef,
          },
        ]),
      );

    assert.ok(!reviewer.participant.metadata.worktree);
    assert.ok(!worker.participant.metadata.worktree);
    assert.equal(pidAlive(worker.child.pid), false);
    assert.ok(pidAlive(reviewer.child.pid));
    await capture(async () =>
      done(SB, { task, 'keep-sessions': true, snapshot: retainedSessions, 'older-than': 0, yes: true }),
    );

    assert.equal(store.readTask(HOME, task).status, 'done');
    assert.ok(!store.readTask(HOME, task).adapter.worktreesSwept);
    assertRemoved(worker);
    assertPreserved(reviewer, reviewerBefore);
    assertPreserved(other, otherBefore);
    assert.deepEqual(deleted.slice(deletionsBefore), [`/api/session/finished-${state}`]);
    await capture(async () => done(SB, { task, 'keep-sessions': true, snapshot: endedSessions }));
    await waitFor(() => !pidAlive(reviewer.child.pid), { timeoutMs: 5000 });

    assertRemoved(reviewer);
    assert.ok(store.readTask(HOME, task).adapter.worktreesSwept);
    assertPreserved(other, otherBefore);
    assert.deepEqual(deleted.slice(deletionsBefore), [
      `/api/session/finished-${state}`,
      `/api/session/retained-${state}`,
    ]);
    await capture(async () => done(SB, { task, 'keep-sessions': true, snapshot: endedSessions }));

    assertRemoved(worker);
    assertRemoved(reviewer);
    assertPreserved(other, otherBefore);
    assert.equal(deleted.length, deletionsBefore + 2);
  });
}

for (const operation of ['sweep', 'done', 'done-no-worktree']) {
  test(`${operation} preserves a replacement during native cleanup and removes only reconciled resources`, async () => {
    const withWorktree = operation !== 'done-no-worktree';
    const task = `opencode-race-${operation}-t20261101-000001`;
    store.createTask(HOME, { id: task, title: 'retained native replacement', owner: OWNER });

    const old = await deadHolder();
    const original = fixture(task, 'worker:race', old, `${operation}-old-native`),
      successor = await holder();
    const config = store.participantMcpPath(HOME, task, 'worker:race'),
      settings = store.participantSettingsPath(HOME, task, 'worker:race');
    const nativeHome = path.join(
      store.workersDir(HOME, task),
      `${store.participantFileStem('worker:race')}.native-home`,
    );
    mkdirSync(nativeHome);
    const account = path.join(nativeHome, 'auth.json');
    for (const file of [config, settings, account])
      writeFileSync(file, JSON.stringify({ ownedFixtureReference: file }), { mode: 0o600 });
    const secretBytes = [config, settings, account].map((file) => readFileSync(file, 'utf8'));
    const repo = path.join(SB, `race-repo-${operation}`),
      worktree = path.join(SB, `race-worktree-${operation}`);
    const git = (...args) => {
      const run = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      if (run.status !== 0) throw new Error(`owned worktree fixture git ${args.join(' ')}: ${run.stderr}`);
    };
    let worktreeGeneration = null;
    if (withWorktree) {
      mkdirSync(repo);
      git('init', '-q', '-b', 'main');
      writeFileSync(path.join(repo, 'README.md'), 'owned worktree baseline\n');
      git('add', '.');
      git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      const made = createWorktree(repo, worktree, `race-${operation}`, 'main');
      if (!made.created) throw new Error(`createWorktree failed: ${made.error}`);
      worktreeGeneration = made.generation;
    }
    original.participant = {
      ...original.participant,
      metadata: {
        ...original.participant.metadata,
        ...(withWorktree ? { worktree, repoAbs: repo, branch: `race-${operation}`, worktreeGeneration } : {}),
        sessionRecord: original.record,
      },
    };
    store.upsertParticipant(HOME, task, original.participant);
    if (worktreeGeneration) store.recordWorktreeGeneration(HOME, task, 'worker:race', worktreeGeneration);
    const ownerPointer = JSON.stringify(store.participantOf(store.readTask(HOME, task), 'worker:race'));
    const originalBytes = snapshot(original);
    const record = JSON.parse(readFileSync(original.record, 'utf8'));
    const sweepNative = opencodeDriver.sweepParticipant;
    let armed = true,
      replacement,
      outcome;
    const deletionsBefore = deleted.length;
    opencodeDriver.sweepParticipant = (...args) => {
      const result = sweepNative(...args);
      if (armed && args[0].sessionRef === original.participant.sessionRef) {
        armed = false;
        queueMicrotask(() => {
          writeFileSync(
            original.record,
            JSON.stringify({
              ...record,
              holderPid: successor.pid,
              holderProcess: successor.ownedIdentity,
              sessionId: `${operation}-replacement-native`,
              launchId: 'replacement-generation',
            }),
            { mode: 0o600 },
          );
          writeFileSync(
            original.registry,
            JSON.stringify({
              ref: original.participant.sessionRef,
              home: HOME,
              task,
              address: 'worker:race',
              recordPath: original.record,
              sessionId: `${operation}-replacement-native`,
              launchId: 'replacement-generation',
            }),
            { mode: 0o600 },
          );
          replacement = snapshot(original);
        });
      }
      return result;
    };
    try {
      outcome =
        operation === 'sweep'
          ? await expectFail(() => sweep(SB, { task, address: 'worker:race' }, { registry }))
          : await capture(() =>
              done(SB, { task, 'keep-sessions': true, snapshot: endedSessions, 'older-than': 0, yes: true }),
            );
    } finally {
      opencodeDriver.sweepParticipant = sweepNative;
    }

    assert.ok(replacement, 'replacement was not installed');
    assert.deepEqual(snapshot(original), replacement);
    for (const [i, file] of [config, settings, account].entries())
      assert.equal(readFileSync(file, 'utf8'), secretBytes[i], file);
    if (withWorktree) assert.equal(readFileSync(path.join(worktree, 'README.md'), 'utf8'), 'owned worktree baseline\n');
    else assert.ok(!store.participantOf(store.readTask(HOME, task), 'worker:race').metadata.worktree);
    assert.equal(JSON.stringify(store.participantOf(store.readTask(HOME, task), 'worker:race')), ownerPointer);
    assert.ok(pidAlive(successor.pid));
    assert.deepEqual(deleted.slice(deletionsBefore), [`/api/session/${operation}-old-native`]);
    if (operation === 'sweep') {
      assert.ok(outcome.failed);
      assert.match(outcome.out, /could not clear the harness state/);
    } else {
      assert.ok(store.taskExists(HOME, task));
      assert.ok(!store.readTask(HOME, task).adapter.worktreesSwept);
      assert.match(outcome, /could not clear the harness state/);
    }
    const successorExit = once(successor, 'exit');
    await reapHolder(successor.pid, { identity: successor.ownedIdentity });
    await successorExit;
    files(original).forEach((file, i) => writeFileSync(file, originalBytes[i], { mode: 0o600 }));
    if (operation === 'sweep') await capture(() => sweep(SB, { task, address: 'worker:race' }, { registry }));
    else await capture(() => done(SB, { task, 'keep-sessions': true, snapshot: endedSessions }));

    assertRemoved(original);
    for (const file of [config, settings, nativeHome, worktree]) assert.equal(existsSync(file), false, file);
    assert.equal(pidAlive(successor.pid), false);
    if (operation !== 'sweep') {
      assert.ok(store.taskExists(HOME, task));
      assert.ok(store.readTask(HOME, task).adapter.worktreesSwept);
    }
  });
}

for (const operation of ['sweep', 'done'])
  for (const state of ['absent', 'orphan', 'unreadable-entry', 'mismatched-entry']) {
    test(`${operation} with ${state} registry evidence ${operation === 'done' && state === 'absent' ? 'clears' : 'retains'} local secrets without native Stop`, async () => {
      const task = `opencode-empty-${operation}-${state}-t20261101-000001`;
      store.createTask(HOME, { id: task, title: 'exact empty registry proof', owner: OWNER });
      const owned = fixture(task, 'reviewer:empty', await deadHolder(), `${operation}-${state}`);
      const config = store.participantMcpPath(HOME, task, 'reviewer:empty');
      const localHome = path.join(
        store.workersDir(HOME, task),
        `${store.participantFileStem('reviewer:empty')}.native-home`,
      );
      mkdirSync(localHome);
      const secret = path.join(localHome, 'owned.json');
      writeFileSync(config, 'owned local config');
      writeFileSync(secret, 'owned local home');
      const pointer = JSON.stringify(store.participantOf(store.readTask(HOME, task), 'reviewer:empty'));
      // The actual legacy writer did not need metadata.sessionRecord; the caller must supply its scope.
      if (state === 'mismatched-entry') {
        const entry = JSON.parse(readFileSync(owned.registry, 'utf8'));
        writeFileSync(owned.registry, JSON.stringify({ ...entry, task: OTHER }), { mode: 0o600 });
      } else {
        rmSync(owned.registry);
        if (state === 'unreadable-entry') {
          mkdirSync(owned.registry);
          writeFileSync(path.join(owned.registry, 'retained'), 'unreadable as registry JSON');
        }
        if (state !== 'orphan') {
          rmSync(owned.record);
          rmSync(owned.log);
        }
      }
      const recordBytes = existsSync(owned.record) ? readFileSync(owned.record, 'utf8') : null;
      const entryBytes = state === 'mismatched-entry' ? readFileSync(owned.registry, 'utf8') : null;
      const beforeDeletes = deleted.length;
      const result =
        operation === 'sweep'
          ? await expectFail(() => sweep(SB, { task, address: 'reviewer:empty' }, { registry }))
          : await capture(() =>
              done(SB, {
                task,
                'keep-sessions': true,
                snapshot: endedSessions,
                'older-than': state === 'absent' ? 14 : 0,
                yes: true,
              }),
            );

      assert.equal(deleted.length, beforeDeletes);
      if (operation === 'done' && state === 'absent') {
        assert.equal(existsSync(config), false);
        assert.equal(existsSync(localHome), false);
        assertRemoved(owned);
        assert.ok(store.taskExists(HOME, task));
        assert.ok(store.readTask(HOME, task).adapter.worktreesSwept);
        return;
      }
      assert.equal(readFileSync(config, 'utf8'), 'owned local config');
      assert.equal(readFileSync(secret, 'utf8'), 'owned local home');
      if (recordBytes !== null) assert.equal(readFileSync(owned.record, 'utf8'), recordBytes);
      if (entryBytes !== null) assert.equal(readFileSync(owned.registry, 'utf8'), entryBytes);
      if (state === 'unreadable-entry')
        assert.equal(readFileSync(path.join(owned.registry, 'retained'), 'utf8'), 'unreadable as registry JSON');
      assert.equal(JSON.stringify(store.participantOf(store.readTask(HOME, task), 'reviewer:empty')), pointer);
      if (operation === 'sweep') {
        assert.ok(result.failed);
        assert.match(
          result.out,
          state === 'mismatched-entry'
            ? /selected record without a matching registry entry/
            : /session state could not be read/,
        );
      } else {
        assert.ok(store.taskExists(HOME, task));
        assert.ok(!store.readTask(HOME, task).adapter.worktreesSwept);
        assert.match(result, /cleanup remains pending/);
      }
    });
  }

test('Stop rechecks ownership after the observation writer wait before interrupt or delete', async () => {
  const observing = await scopedStopFixture('opencode-stop-writer', true);
  const observed = openObservedSession(HOME, observing.task, 'opencode', observing.session, 'Scoped Stop');
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const writer = withDirLockAsync(
    `${observed.file}.writer`,
    async () => {
      entered.resolve();
      await release.promise;
    },
    { waitMs: 1000 },
  );
  await entered.promise;
  const beforeWriter = snapshot(observing);
  const beforeInterrupts = interrupted.length,
    beforeDeletes = deleted.length;
  const waitingStop = stopOpenCodeSession(observing.ref, observing.selected).catch((error) => error);
  try {
    store.claimOwnership(HOME, observing.task, 'writer-successor');
  } finally {
    release.resolve();
    await writer;
  }
  const writerResult = await waitingStop;

  assert.match(writerResult.message, /Stop authority changed/);
  assert.equal(interrupted.length, beforeInterrupts);
  assert.equal(deleted.length, beforeDeletes);
  assertPreserved(observing, beforeWriter);
});

test('Stop rechecks authority after SIGTERM grace and the current owner can still stop the exact holder', async () => {
  const duringGrace = await scopedStopFixture('opencode-stop-grace');
  const graceBefore = snapshot(duringGrace);
  const signals = [];
  const kill = process.kill;
  let graceResult;
  try {
    process.kill = (pid, signal) => {
      if (Math.abs(pid) !== duringGrace.child.pid || (signal !== 'SIGTERM' && signal !== 'SIGKILL'))
        return kill(pid, signal);
      signals.push(signal);
      if (signal === 'SIGTERM') store.claimOwnership(HOME, duringGrace.task, 'grace-successor');
      return true;
    };
    graceResult = await stopOpenCodeSession(duringGrace.ref, duringGrace.selected).catch((error) => error);
  } finally {
    process.kill = kill;
  }

  assert.match(graceResult.message, /Stop authority changed/);
  assert.deepEqual(signals, ['SIGTERM']);
  assertPreserved(duringGrace, graceBefore);
  store.claimOwnership(HOME, duringGrace.task, OWNER);
  const graceHolderExit = once(duringGrace.child, 'exit');
  const scopedRetry = await stopOpenCodeSession(duringGrace.ref, duringGrace.selected);
  if (scopedRetry.stopped) await graceHolderExit;

  assert.ok(scopedRetry.stopped);
  assertRemoved(duringGrace);
});
