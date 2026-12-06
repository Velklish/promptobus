// Package at its own boundary, where the engine does not cover it: the bus
// dictionary (addresses, task identity), the task-journal lock, and the three
// mailbox reads that arrived with the compatibility-layer removal — `peekInbox`,
// `glanceInbox`, and `lastSentAt`. Run with the package's own command:
// `npm test`.
//
// **What is no longer here, and why.** This file used to check the
// compatibility layer — a legacy surface over engine v1 — and half of its
// checks called the same v1 operation through the facade. The layer is gone,
// and each such check moved to where its subject lives: store operations in
// [v1-engine.test.mjs](v1-engine.test.mjs), the mechanism door (the journal in
// addresses, the journal cache, the task files folder, refusal to a bad
// recipient) — in the consumer adapter suite.
// A named breakdown of what was removed is in the task result.
//
// Diagnostics and session identity arrive as ARGUMENTS: the package does not
// read the environment and does not write to process streams, and it no longer
// has a seam for substitution at all.
// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

const store = await import('../dist/index.js');
const coreStore = await import('../dist/v1/store.js');
const integration = await import('../lib/integration.js');

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-store-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

// A routing policy is required when the engine opens, and its rule is the
// adapter's business: there is no adapter here, and the suite plays it. The
// example policy ("a worker must not write to a worker") lives in the CLI and
// is checked there.
const engineAt = (home, faults) =>
  store.openEngine({
    home,
    policy: () => ({ allow: true }),
    ...(faults ? { faults } : {}),
  });

// A participant record as the adapter lays it: id is the mailbox-directory
// name, address is the `metadata` field by which a participant is named to a
// person and the warden files are keyed.
function participant(address, fields = {}) {
  return {
    id: store.addrDir(address),
    role: store.roleOf(address),
    harness: 'proba',
    mode: 'attached',
    sessionRef: null,
    capabilities: null,
    metadata: { address, ...fields },
  };
}

// What the call threw: class and text. The class is by constructor, as the
// upper CLI catch reads it (it recognises `GateError` by the class name, not
// `instanceof`).
function thrown(fn) {
  try {
    fn();
    return { threw: false, name: '', msg: '' };
  } catch (e) {
    return { threw: true, name: e?.constructor?.name, msg: e.message };
  }
}

// --- bus dictionary: addresses and task identity ------------------------------

test('address: orchestrator and all three participant roles are valid', () => {
  assert.ok(
    ['orchestrator', 'worker:orders-api', 'reviewer:orders-api', 'approver:orders-api'].every((address) =>
      store.isAddress(address),
    ),
  );
});

test('address: a stranger is rejected', () => {
  assert.ok(!store.isAddress('worker:') && !store.isAddress('boss') && !store.isAddress('worker:Bad Slug'));
});

test('address → directory: the colon does not go into the file name', () => {
  assert.equal(store.addrDir('worker:orders-api'), 'worker-orders-api');
  assert.equal(store.addrDir('orchestrator'), 'orchestrator');
});

// The role is counted ONCE, when the participant is written: store v1 holds it
// as a field and does not derive it from the id.
test('address → role: counted from the address and laid as a record field', () => {
  assert.equal(store.roleOf('worker:orders-api'), 'worker');
  assert.equal(store.roleOf('reviewer:orders-api'), 'reviewer');
  assert.equal(store.roleOf('orchestrator'), 'orchestrator');
  assert.equal(store.roleOf('approver:orders-api'), 'approver');
  assert.equal(store.approverAddress('orders-api'), 'approver:orders-api');
});

// Participant file name in `workers/`: spawn lays files by it, and cleanup
// sweeps them by it.
test('address → participant file name: reviewer and approver differ from a worker', () => {
  assert.equal(store.participantFileStem('worker:orders-api'), 'orders-api');
  assert.equal(store.participantFileStem('reviewer:orders-api'), 'reviewer-orders-api');
  assert.equal(store.participantFileStem('approver:orders-api'), 'approver-orders-api');
});

// An address with no slug yields no file name at all, and that used to be
// silent: the glue returned `undefined`, and the config path was assembled
// from it as `undefined.mcp.json` — a file nobody looked for and nobody
// cleaned up. The refusal must name the address: the route here is
// unreachable, and by the words "no slug" alone the caller cannot be found.
test('address with no slug: the participant file name is not assembled, the refusal names the address', () => {
  const stem = thrown(() => store.participantFileStem('orchestrator'));
  assert.ok(stem.threw && /orchestrator/.test(stem.msg), `${stem.threw} · ${stem.msg}`);
});

// Task identity and the message id live in one journal. A message is stamped
// through `toISOString`, that is UTC; the task used to take local getters. A
// stand-in clock splits the two zones independently of the test machine TZ: on
// a UTC machine a real Date would have hidden the former implementation.
const UTC_CLOCK = {
  getUTCFullYear: () => 2026,
  getUTCMonth: () => 7,
  getUTCDate: () => 31,
  getUTCHours: () => 11,
  getUTCMinutes: () => 6,
  getUTCSeconds: () => 52,
  getFullYear: () => 1999,
  getMonth: () => 0,
  getDate: () => 1,
  getHours: () => 23,
  getMinutes: () => 59,
  getSeconds: () => 58,
};

test('task id is stamped by UTC, not by local getters', () => {
  const utcIdentity = store.newTaskIdentity('utc-proba', UTC_CLOCK);
  assert.equal(utcIdentity.id, 'utc-proba-t20260831-110652');
  assert.equal(utcIdentity.stamp, 't20260831-110652');
});

test('tail format and reading of old ids did not change', () => {
  assert.equal(store.stampOfId('utc-proba-t20260831-110652'), 't20260831-110652');
  assert.equal(store.stampOfId('staryy-t20250102-030405'), 't20250102-030405');
});

test('task id: a path out is rejected', () => {
  assert.ok(thrown(() => store.taskDir(path.join(SB, 'ws'), '../../etc')).threw);
});

// --- adapter field accessors -------------------------------------
//
// A participant record has five fields of its own — role, harness, mode,
// session reference, and a capabilities snapshot; everything else is written
// by the adapter, and the core looks there by exactly these seven names.
// There is no scatter of `metadata.<field>` across the core: the door is one,
// and the check guards that it yields the field its name speaks of.
test('accessors read adapter fields and stay silent on empty', () => {
  const full = participant('worker:a', {
    started: '2026-09-03T10:00:00.000Z',
    repoAbs: '/tmp/repo',
    dismissed: '2026-09-03T11:00:00.000Z',
    session: 'bg-1',
    name: 'Worker: piece (0903-1000)',
    owner: 'sess-1',
  });
  assert.equal(store.addressOf(full), 'worker:a');
  assert.equal(store.startedOf(full), '2026-09-03T10:00:00.000Z');
  assert.equal(store.repoAbsOf(full), '/tmp/repo');
  assert.equal(store.dismissedOf(full), '2026-09-03T11:00:00.000Z');
  assert.equal(store.sessionOf(full), 'bg-1');
  assert.equal(store.nameOf(full), 'Worker: piece (0903-1000)');
  assert.equal(store.ownerOf(full), 'sess-1');
  const bare = participant('worker:b');
  for (const read of [
    store.startedOf,
    store.repoAbsOf,
    store.dismissedOf,
    store.sessionOf,
    store.nameOf,
    store.ownerOf,
  ]) {
    assert.equal(read(bare), null);
  }
  assert.equal(store.addressOf(null), null);
});

// --- task journal lock ------------------------------------

// Both callers guard the same task journal; a different path would allow two writers.
test('task locks: engine and sidecar callers use the same directory', () => {
  const home = path.join(SB, 'lock-parity', '.promptobus');
  const engine = engineAt(home);
  const task = engine.createTask({
    id: 'lock-parity-t20260912-000000',
    title: 'lock parity',
    owner: participant('orchestrator'),
  });
  const lock = path.join(store.taskDir(home, task.id), '.lock');
  const seen = () =>
    readdirSync(store.taskDir(home, task.id))
      .filter((name) => name === '.lock')
      .map((name) => path.join(store.taskDir(home, task.id), name));
  assert.deepEqual(coreStore.withTaskLock(home, task.id, seen), [lock]);
  assert.deepEqual(store.withTaskLock(home, task.id, seen), [lock]);
});

test('task journal lock', async (t) => {
  const home = path.join(SB, 'lock', '.promptobus');
  const engine = engineAt(home);
  const heldTask = engine.createTask({
    id: 't20260827-100004',
    title: 'held lock',
    owner: participant('orchestrator'),
  });
  const heldLock = path.join(store.taskDir(home, heldTask.id), '.lock');
  const holdLock = (holder) => {
    mkdirSync(heldLock, { recursive: true });
    writeFileSync(path.join(heldLock, 'owner'), typeof holder === 'string' ? holder : `${JSON.stringify(holder)}\n`);
  };
  // The wait is set by the `waitMs` seam: formerly this single check in the
  // suite sat out the whole `LOCK_WAIT_MS`, five seconds per run for one line.
  const takeLock = (opts = {}) => store.withTaskLock(home, heldTask.id, () => 'taken', { waitMs: 120, ...opts });

  // Entry through the lock is not reached by a command: `taskExists` stands
  // above on every route, and `task.json` lives INSIDE the task directory — a
  // state "the journal is there, the directory is not" does not happen without
  // a race. So the subject here is library-level and exactly what the upper
  // CLI catch reads: the class name (it recognises it by name, not
  // `instanceof`).
  await t.test('ENOENT under the lock answers with the words and the class of a refusal to a person', () => {
    const ghost = thrown(() => store.withTaskLock(home, 'net-takoy', () => 'will not reach'));
    assert.equal(ghost.name, 'GateError');
    assert.match(ghost.msg, /task net-takoy is not in/);
  });
  await t.test('an invalid task id is a GateError before the v1 lock path sees it', () => {
    const invalid = thrown(() => store.withTaskLock(home, 'not a task', () => 'will not reach'));
    assert.equal(invalid.name, 'GateError');
    assert.match(invalid.msg, /invalid task id/);
  });

  holdLock({ pid: process.pid, session: 'sess-derzhatel', since: '2026-08-28T10:00:00.000Z' });
  const busy = thrown(() => takeLock());
  await t.test('a busy lock is a refusal, not a write over a foreign read-modify-write', () => {
    assert.ok(busy.threw && busy.msg.includes(heldLock), busy.msg);
  });
  await t.test('the refusal names the holder — pid, session, and how long it waited', () => {
    assert.ok(busy.msg.includes(`process ${process.pid}`), busy.msg);
    assert.ok(busy.msg.includes('session sess-derzhatel'), busy.msg);
    assert.match(busy.msg, /waited \d+ ms/);
  });
  // A busy journal is a lawful refusal to a person ("wait for it and retry the
  // command"), and its class is shared with the rest of the dictionary: with a
  // stack it would be read as a CLI break.
  await t.test('a busy task journal is a refusal to a person, not a CLI break', () => {
    assert.equal(thrown(() => takeLock()).name, 'GateError');
  });

  // The lock itself writes the holder, and that is a separate subject: the
  // checks above plant the `owner` file by hand, so a session disappearing
  // from the record would have gone unseen — the refusal would simply stop
  // naming it (mutation probe 2026-08-28).
  rmSync(heldLock, { recursive: true, force: true });
  const ownerFile = () => JSON.parse(readFileSync(path.join(heldLock, 'owner'), 'utf8'));
  const insideOwner = store.withTaskLock(home, heldTask.id, ownerFile, { session: 'sess-moya' });
  await t.test('the lock names itself from inside — this process pid, session, and grab time', () => {
    assert.equal(insideOwner?.pid, process.pid);
    assert.equal(insideOwner.session, 'sess-moya');
    assert.ok(!Number.isNaN(Date.parse(insideOwner.since)), JSON.stringify(insideOwner));
  });

  // Session identity arrives as an ARGUMENT, and it has no other source: the
  // Claude Code session variable STANDS in the environment at the same time —
  // otherwise the check would only say that it is missing, and the subject
  // here is different. This check is the target of the mutation probe
  // "`process.env.CLAUDE_CODE_SESSION_ID` in the package source".
  const wasEnv = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-iz-okruzheniya';
  let noSession;
  try {
    noSession = store.withTaskLock(home, heldTask.id, ownerFile);
  } finally {
    if (wasEnv === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = wasEnv;
  }
  await t.test('the caller names the session to the lock — the package does not read the environment', () => {
    assert.equal(noSession.session, null);
    assert.equal(noSession.pid, process.pid);
  });

  // A lock with no owner mark is lawful leftover from the former version: the
  // route remains, but a number is not invented by guess. Such a lock is not
  // declared dead either: between `mkdir` and writing the file there is a
  // window, and in it an unnamed lock is a live grab, not an orphan.
  mkdirSync(heldLock, { recursive: true });
  await t.test('no holder in the lock — the refusal says so, it does not invent a number', () => {
    const anon = thrown(() => takeLock());
    assert.ok(anon.threw && /the lock did not name/.test(anon.msg), anon.msg);
  });
  // An orphaned lock is read by pid liveness, not by the directory being
  // there. A process that died mid-write would otherwise lock the task journal
  // forever: every next write would sit out the timeout and refuse. Lock age
  // means nothing here: the holder above has a year-old `since`, and the lock
  // stayed.
  rmSync(heldLock, { recursive: true, force: true });
  holdLock({ pid: 2147483646, session: 'sess-umershaya', since: '2026-08-28T10:00:00.000Z' });
  await t.test(
    'a dead-process lock is dropped by itself — the write goes through, and the directory does not stay',
    () => {
      assert.equal(takeLock(), 'taken');
      assert.ok(!existsSync(heldLock));
    },
  );
  // A former-CLI lock holds the bare pid as a string. It is read by the same
  // read: `JSON.parse('999999')` yields a number, not a record, and without
  // the object check such a lock would silently count as unnamed.
  holdLock('999999\n');
  await t.test('a former-format lock (bare pid) is read by the same read — a dead one is dropped', () => {
    assert.equal(takeLock(), 'taken');
    assert.ok(!existsSync(heldLock));
  });
  rmSync(heldLock, { recursive: true, force: true });

  // Re-entry of the same process. The door read-modify-write takes the task
  // lock, and a store operation inside it takes THE SAME ONE: without
  // accounting for its own locks the process would sit out `waitMs` on itself
  // and refuse with "journal is busy", naming its own pid as the holder (found
  // by a live run — `promptobus dismiss` failed exactly that way). Nesting is
  // lawful: the lock separates PROCESSES, and inside a process the stretch is
  // synchronous, so the nested call is the same section.
  await t.test('a nested lock of the same process enters the same section, it does not wait for itself', () => {
    // There is no need to check wall time: without accounting for its own
    // locks the nested call is not "slow", it is a refusal — it sits out its
    // `waitMs` and throws. The outcome is checked, not the duration: under
    // load from neighbouring runs the threshold would jitter, the refusal
    // would not.
    const seen = store.withTaskLock(
      home,
      heldTask.id,
      () => {
        const outerOwner = ownerFile();
        const innerOwner = store.withTaskLock(home, heldTask.id, () => ownerFile(), { waitMs: 120 });
        return { outerOwner, innerOwner, insideExists: existsSync(heldLock) };
      },
      { session: 'sess-vlozhennaya' },
    );
    assert.deepEqual(seen.innerOwner, seen.outerOwner, 'the inner call sees the same holder');
    assert.equal(seen.innerOwner.session, 'sess-vlozhennaya', 'the holder is still the outer call');
    assert.equal(seen.insideExists, true);
  });
  // Only the call that took the lock drops it: drop the inner one — the outer
  // would finish with no lock at all, and a neighbour would enter its critical
  // section.
  await t.test('the taker drops the lock — after the inner call it is still held', () => {
    const held = store.withTaskLock(home, heldTask.id, () => {
      store.withTaskLock(home, heldTask.id, () => 'inside');
      return existsSync(heldLock);
    });
    assert.equal(held, true, 'the inner call dropped a lock it did not take');
    assert.equal(existsSync(heldLock), false, 'the outer call did not drop the lock');
  });

  await t.test('the lock is dropped — no temporary files and no lock directory left in the task', () => {
    assert.ok(!existsSync(heldLock));
    assert.ok(readdirSync(store.taskDir(home, heldTask.id)).every((n) => !n.startsWith('.tmp-')));
  });
});

// --- three mailbox reads that `read` does not cover ----------------------
//
// `read` takes the mailbox and carries the refs into history. It does not
// serve these three operations: a foreign session is given a copy, the warden
// glances in silence, and a stall diagnosis asks "when this address last went
// out on the bus". All three used to live in the compatibility layer and
// nearly left with it.
test('peek, glance and lastSentAt — reads that do not take the mailbox', async (t) => {
  const home = path.join(SB, 'peek', '.promptobus');
  // The injected refusal is armed per case: the hook sees every step of every operation in
  // this test, and an unconditional throw would break the sends that set the mailbox up.
  let refusedPeek = null;
  let refusedCode = 'EACCES';
  const engine = engineAt(home, (step, info) => {
    if (step !== 'inbox-read' || info.mode !== 'peek' || info.name !== refusedPeek) return;
    throw Object.assign(new Error(`${refusedCode}: injected peek read refusal`), { code: refusedCode });
  });
  const task = engine.createTask({ id: 'peek-t20260903-000000', title: 'reads', owner: participant('orchestrator') });
  engine.addParticipant(task.id, participant('worker:a'));
  for (const n of [1, 2, 3]) {
    engine.sendSync(task.id, { from: 'worker-a', to: ['orchestrator'], type: 'status', body: `whole ${n}` });
  }

  await t.test('peek: messages are yielded, and the mailbox stays full', () => {
    const { messages, broken } = engine.peek(task.id, 'orchestrator');
    assert.equal(messages.map((m) => m.body).join(','), 'whole 1,whole 2,whole 3');
    assert.equal(broken.length, 0);
    assert.equal(engine.unread(task.id, 'orchestrator'), 3);
  });

  // This is what a file looks like after a process died mid-write in the
  // former CLI (no link/rename).
  const box = engine.inboxPath(task.id, 'orchestrator');
  const dirtyName = '20260903T000000000-9999-abcdef.json';
  writeFileSync(path.join(box, dirtyName), '{"id": "20260903T0000');
  await t.test('peek: the broken one is named structurally and set aside, the intact one arrived', () => {
    const { messages, broken } = engine.peek(task.id, 'orchestrator');
    assert.equal(messages.length, 3);
    assert.equal(broken.length, 1);
    assert.equal(broken[0].name, dirtyName);
    // Cause and place are split into fields, not glued into a string: the
    // adapter assembles the text for a person, and a glue would force it to
    // cut the string back with a regex.
    assert.match(broken[0].note, /did not parse/);
    assert.ok(broken[0].attic && !existsSync(path.join(box, dirtyName)));
  });

  // A dangling symlink is the ENOENT of the race with no seam to inject one:
  // the listing sees the name, the read does not find the file.
  const goneName = '20260903T000000000-8888-abcdef.json';
  symlinkSync(path.join(box, 'nothing-is-here.json'), path.join(box, goneName));
  await t.test('peek: a ref that vanished between the listing and the read is a silent skip', () => {
    const { messages, broken } = engine.peek(task.id, 'orchestrator');
    assert.equal(messages.length, 3);
    assert.equal(broken.length, 0, broken.map((b) => `${b.name} ${b.code}`).join(' | '));
  });
  // `unlinkSync` and not `rmSync`: a dangling symlink is ENOENT to the stat
  // `rm` takes its decision from, so `force` skips it and the ref would stay.
  unlinkSync(path.join(box, goneName));

  // The same two halves again, through the seam this time. The disk can only be made to
  // refuse one of them, and never on Windows or under `uid 0`, where `chmod` refuses nothing.
  const injectedName = readdirSync(box).sort()[1];
  await t.test('peek: an injected ENOENT on one ref is the same silent skip, with no skip of the case', () => {
    refusedPeek = injectedName;
    refusedCode = 'ENOENT';
    const { messages, broken } = engine.peek(task.id, 'orchestrator');
    refusedPeek = null;
    assert.equal(messages.length, 2, 'the ref the owner took is not counted as read here');
    assert.equal(broken.length, 0, broken.map((b) => `${b.name} ${b.code}`).join(' | '));
    assert.equal(engine.unread(task.id, 'orchestrator'), 3, 'and nothing left the mailbox');
  });

  await t.test('peek: an injected EACCES is named in broken, not counted as absent', () => {
    refusedPeek = injectedName;
    refusedCode = 'EACCES';
    const { messages, broken } = engine.peek(task.id, 'orchestrator');
    refusedPeek = null;
    assert.equal(messages.length, 2, 'the readable mail is unaffected');
    const note = broken.find((b) => b.name === injectedName);
    assert.ok(note, broken.map((b) => `${b.name} ${b.code}`).join(' | ') || '(nothing in broken)');
    assert.equal(note.code, 'EACCES', note.code);
    assert.equal(note.attic, null, 'the ref stays in place for a later visit');
    assert.ok(existsSync(path.join(box, injectedName)), 'and it is still in the inbox');
  });

  await t.test('glance: glances in silence — touches no refs and sets no broken aside', () => {
    writeFileSync(path.join(box, dirtyName), 'not json at all');
    const seen = engine.glance(task.id, 'orchestrator');
    assert.equal(seen.map((m) => m.body).join(','), 'whole 1,whole 2,whole 3');
    assert.ok(existsSync(path.join(box, dirtyName)), 'the broken file stayed in place');
    assert.equal(engine.unread(task.id, 'orchestrator'), 4);
    rmSync(path.join(box, dirtyName), { force: true });
  });

  await t.test('lastSentAt: time of the address last SEND, not of its unread', () => {
    const sent = engine.lastSentAt(task.id, 'worker-a');
    assert.ok(Number.isFinite(sent), String(sent));
    assert.equal(engine.lastSentAt(task.id, 'orchestrator'), null, 'the orchestrator has not sent yet');
    // The walk is incremental and survives an addition: the next send moves
    // the time.
    const before = sent;
    engine.sendSync(task.id, { from: 'orchestrator', to: ['worker-a'], type: 'task', body: 'answer' });
    assert.ok(engine.lastSentAt(task.id, 'orchestrator') >= before);
  });

  await t.test('read after peek: the mailbox is taken whole, a second read is empty', () => {
    const { messages } = engine.read(task.id, 'orchestrator');
    assert.equal(messages.map((m) => m.body).join(','), 'whole 1,whole 2,whole 3');
    assert.equal(engine.read(task.id, 'orchestrator').messages.length, 0);
    assert.equal(engine.unread(task.id, 'orchestrator'), 0);
  });
});

// --- hard link to a blob under the adapter name ---------------------
//
// The task files folder is the adapter's business, and the package does not
// yield the blob path outward. The door between them is one — `linkBlob`, and
// it also takes the name: `false` instead of a quiet overwrite.
test('linkBlob places the link and does not overwrite a taken name', () => {
  const home = path.join(SB, 'link', '.promptobus');
  const engine = engineAt(home);
  const task = engine.createTask({ id: 'link-t20260903-000000', title: 'links', owner: participant('orchestrator') });
  engine.addParticipant(task.id, participant('worker:a'));
  const src = path.join(SB, 'contract.json');
  writeFileSync(src, '{"event":"OrderCreated"}\n');
  let placed = null;
  const dir = path.join(SB, 'files');
  const sent = engine.sendSync(task.id, {
    from: 'worker-a',
    to: ['orchestrator'],
    type: 'artifact',
    body: 'contract',
    artifact: {
      path: src,
      name: (sha) => {
        placed = sha;
        return 'contract.json';
      },
    },
  });
  assert.equal(sent.artifact.filename, 'contract.json');
  assert.ok(engine.linkBlob(task.id, placed, path.join(dir, 'contract.json')));
  assert.match(readFileSync(path.join(dir, 'contract.json'), 'utf8'), /OrderCreated/);
  // A second time under the same name — `false`, not an overwrite: the caller
  // picks the next name.
  assert.equal(engine.linkBlob(task.id, placed, path.join(dir, 'contract.json')), false);
  assert.ok(engine.linkBlob(task.id, placed, path.join(dir, 'contract-2.json')));
});

function digestTree(root) {
  if (!existsSync(root)) return [];
  const walk = (dir) =>
    readdirSync(dir)
      .sort()
      .flatMap((name) => {
        const entry = path.join(dir, name);
        const rel = path.relative(root, entry);
        const stat = lstatSync(entry);
        if (stat.isSymbolicLink()) return [[rel, `symlink:${readlinkSync(entry)}`]];
        if (stat.isDirectory()) return [[rel, 'dir'], ...walk(entry)];
        return [[rel, createHash('sha256').update(readFileSync(entry)).digest('hex')]];
      });
  return walk(root);
}

test('store migration state inspection is exported consistently and never mutates disk', async (t) => {
  assert.equal(integration.inspectStoreMigrationState, store.inspectStoreMigrationState);

  const root = path.join(SB, 'migration-matrix');
  mkdirSync(root, { recursive: true });

  await t.test('clean, non-existent, and aliased clean homes return ok with identical snapshots', () => {
    const cleanRoot = path.join(root, 'clean-ws');
    const cleanHome = path.join(cleanRoot, '.promptobus');
    mkdirSync(cleanRoot, { recursive: true });
    const beforeMissing = digestTree(cleanRoot);
    assert.deepEqual(integration.inspectStoreMigrationState(cleanHome), {
      status: 'ok',
      home: path.resolve(cleanHome),
    });
    assert.deepEqual(digestTree(cleanRoot), beforeMissing);

    mkdirSync(cleanHome, { recursive: true });
    writeFileSync(path.join(cleanHome, 'migrated.json'), '{"completed":true}\n');
    const alias = path.join(root, 'clean-alias');
    symlinkSync(cleanHome, alias, 'junction');
    const beforePresent = digestTree(cleanRoot);
    assert.deepEqual(store.inspectStoreMigrationState(alias), {
      status: 'ok',
      home: path.resolve(alias),
    });
    assert.deepEqual(digestTree(cleanRoot), beforePresent);
  });

  await t.test('all unfinished marker variants and aliases match openEngine refusals without writes', () => {
    const scenarios = [
      {
        name: 'sibling .promptobus.migrating',
        make: (dir) => {
          const marker = path.join(dir, '.promptobus.migrating');
          mkdirSync(marker, { recursive: true });
          return { home: path.join(dir, '.promptobus'), reason: 'migrating-dir', markerBase: '.promptobus.migrating' };
        },
      },
      {
        name: 'sibling .promptobus.migrating.lock',
        make: (dir) => {
          writeFileSync(path.join(dir, '.promptobus.migrating.lock'), 'held\n');
          return {
            home: path.join(dir, '.promptobus'),
            reason: 'migrating-lock',
            markerBase: '.promptobus.migrating.lock',
          };
        },
      },
      {
        name: 'inside migrating.json',
        make: (dir) => {
          const home = path.join(dir, 'custom-store');
          mkdirSync(home, { recursive: true });
          writeFileSync(path.join(home, 'migrating.json'), '{"inProgress":true}\n');
          return { home, reason: 'migrating-marker', markerBase: 'migrating.json' };
        },
      },
      {
        name: 'dangling .promptobus.migrating symlink',
        make: (dir) => {
          symlinkSync(path.join(dir, 'missing-target'), path.join(dir, '.promptobus.migrating'));
          return { home: path.join(dir, '.promptobus'), reason: 'migrating-dir', markerBase: '.promptobus.migrating' };
        },
      },
      {
        name: 'symlink alias to dir with migrating.json',
        make: (dir) => {
          const target = path.join(dir, 'real-store');
          mkdirSync(target, { recursive: true });
          writeFileSync(path.join(target, 'migrating.json'), '{unfinished');
          const alias = path.join(dir, 'store-alias');
          symlinkSync(target, alias, 'junction');
          return { home: alias, reason: 'migrating-marker', markerBase: 'migrating.json' };
        },
      },
      {
        name: 'symlink alias to .promptobus with sibling .promptobus.migrating',
        make: (dir) => {
          const target = path.join(dir, 'target-ws');
          const realHome = path.join(target, '.promptobus');
          mkdirSync(realHome, { recursive: true });
          mkdirSync(path.join(target, '.promptobus.migrating'), { recursive: true });
          const alias = path.join(dir, 'home-alias');
          symlinkSync(realHome, alias, 'junction');
          return { home: alias, reason: 'migrating-dir', markerBase: '.promptobus.migrating' };
        },
      },
    ];

    scenarios.forEach((scenario, index) => {
      const dir = path.join(root, `case-${index}`);
      mkdirSync(dir, { recursive: true });
      const { home, reason, markerBase } = scenario.make(dir);
      const before = digestTree(dir);
      const state = integration.inspectStoreMigrationState(home);
      assert.equal(state.status, 'unfinished-migration', scenario.name);
      assert.equal(state.home, path.resolve(home), scenario.name);
      assert.equal(state.reason, reason, scenario.name);
      assert.equal(path.basename(state.marker), markerBase, scenario.name);

      const failure = thrown(() => engineAt(home));
      assert.equal(failure.threw, true, scenario.name);
      assert.match(failure.msg, /unfinished store conversion/, scenario.name);
      assert.ok(failure.msg.includes(state.marker), `${scenario.name}: ${failure.msg}`);
      assert.deepEqual(digestTree(dir), before, `${scenario.name}: disk state changed`);
    });
  });
});
