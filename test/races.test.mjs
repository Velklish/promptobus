import './home.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { child as runChild, racers as runRace, exitedZero } from './journal-race.mjs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

const store = await import('../dist/index.js');

// A routing policy is required when the engine opens, and its rule is the
// adapter's business: there is no adapter here, and the suite plays it. The
// example policy ("a worker must not write to a worker") lives in the CLI and
// is checked there.
const DIST = new URL('../dist/index.js', import.meta.url).href;

// There is no adapter here, and the suite plays it: turning an address into a
// participant record is its business. The same turn goes into the child
// process: it opens its own engine and lays its own records, and the names
// and fields must match the parent's.
const RECIPE = `const at = (home) => m.openEngine({ home, policy: () => ({ allow: true }) });
const rec = (address, fields = {}) => ({
  id: m.addrDir(address), role: m.roleOf(address), harness: 'proba',
  mode: fields.sessionRef ? 'managed' : 'attached', sessionRef: fields.sessionRef ?? null,
  capabilities: null, metadata: { address, ...fields },
});
`;
const { at, rec } = await import(
  `data:text/javascript,${encodeURIComponent(
    `const m = await import(${JSON.stringify(DIST)});\n${RECIPE}export { at, rec };`,
  )}`
);

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-races-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

const J = JSON.stringify;

const prelude = `const m = await import(${J(DIST)});\n` + RECIPE;
const child = (body) => runChild(prelude + body);
const racers = (n, body) => runRace(n, prelude, body);

test('two processes write participants — no record is lost', async () => {
  // Without the lock the second writer lays the list it read before the
  // foreign write, and the participant is lost in silence — the worker is up,
  // and it is not in the journal. Addresses are all different: a lost record
  // is not restored by the next round.
  const home = path.join(SB, 'race-participants');
  const RACE_N = 120;
  const raceTask = at(home).createTask({
    id: 't20260827-100003',
    title: 'participant race',
    owner: rec(store.ORCHESTRATOR),
  });
  const joiner = (prefix) =>
    child(
      `const e = at(${J(home)});\n` +
        `for (let i = 0; i < ${RACE_N}; i += 1) e.putParticipant(${J(raceTask.id)}, ` +
        `rec('worker:${prefix}' + i, { repo: 'ns/repo' }));`,
    );
  const joiners = await Promise.all([joiner('a'), joiner('b')]);
  const joined = at(home).readTask(raceTask.id).participants;
  exitedZero(joiners, (i) => ['a', 'b'][i]);
  assert.equal(joined.length, RACE_N * 2 + 1, `participants ${joined.length} of ${RACE_N * 2 + 1}`);
  assert.ok(!existsSync(path.join(store.taskDir(home, raceTask.id), '.lock')), 'lock released');
  assert.ok(
    readdirSync(store.taskDir(home, raceTask.id)).every((n) => !n.startsWith('.tmp-')),
    'no temporary files left',
  );
});

// --- atomicity and "the first one wins" -------------------------------

const atomicHome = path.join(SB, 'race-atomic');

test('message names are unique on disk, not in process memory', async (t) => {
  // `seq` is its own in each process, and two senders under one address in
  // one millisecond assembled one name, and `rename` overwrote in silence.
  // The address is the same for every child — that is the whole subject.
  const NAME_TASK = 'imena-t20260829-030100';
  const engine = at(atomicHome);
  engine.createTask({ id: NAME_TASK, title: 'name uniqueness', owner: rec(store.ORCHESTRATOR) });
  engine.putParticipant(NAME_TASK, rec('worker:a'));
  const WRITERS = 6;
  const PER_WRITER = 30;
  const kids = await racers(
    WRITERS,
    `const e = at(${J(atomicHome)});\n` +
      `for (let k = 0; k < ${PER_WRITER}; k += 1) e.sendSync(${J(NAME_TASK)}, ` +
      "{ from: 'worker-a', to: ['orchestrator'], type: 'status', body: i + '#' + k });",
  );
  const { messages: sameFrom } = engine.peek(NAME_TASK, 'orchestrator');
  await t.test('senders under one address — no message is overwritten', () => {
    exitedZero(kids);
    assert.equal(sameFrom.length, WRITERS * PER_WRITER, `${sameFrom.length} of ${WRITERS * PER_WRITER}`);
  });
  await t.test('no temporary files left after the name race', () => {
    exitedZero(kids);
    assert.equal(
      readdirSync(engine.inboxPath(NAME_TASK, 'orchestrator')).filter((n) => n.startsWith('.tmp-')).length,
      0,
    );
  });
});

test('parallel senders of the same content do not lose records', async (t) => {
  // The record name was taken by a check before the copy, and two senders
  // that saw one free name laid the file over each other. In store v1 the
  // content is addressed by SHA-256 and deduplicated, and the visible part is
  // the metadata record: thirty sends of one file yield thirty records and
  // one blob, and no record is lost. The race for the HUMAN name in the task
  // files folder is the adapter's business, and it is checked there.
  const ART_TASK = 'artefakty-t20260829-030200';
  const engine = at(atomicHome);
  engine.createTask({ id: ART_TASK, title: 'artifact race', owner: rec(store.ORCHESTRATOR) });
  engine.putParticipant(ART_TASK, rec('worker:a'));
  const artRace = path.join(SB, 'race-artifact.json');
  writeFileSync(artRace, '{"event":"OrderCreated"}\n');
  const kids = await racers(
    6,
    `const e = at(${J(atomicHome)});\n` +
      `for (let k = 0; k < 5; k += 1) e.sendSync(${J(ART_TASK)}, ` +
      "{ from: 'worker-a', to: ['orchestrator'], type: 'artifact', body: 'a' + i + k, " +
      `artifact: { path: ${J(artRace)} } });`,
  );
  await t.test('parallel senders — as many metadata records as sends', () => {
    exitedZero(kids);
    const { artifacts, broken } = engine.listArtifacts(ART_TASK);
    assert.equal(broken.length, 0, broken.join(', '));
    assert.equal(artifacts.length, 30, `${artifacts.length} of 30`);
  });
  await t.test('record ids do not repeat, and the content is deduplicated into one blob', () => {
    exitedZero(kids);
    const seen = engine.peek(ART_TASK, 'orchestrator').messages.map((msg) => msg.artifact);
    assert.equal(new Set(seen).size, 30);
    assert.equal(new Set(engine.listArtifacts(ART_TASK).artifacts.map((a) => a.sha256)).size, 1);
  });
});

test('the warden mark is not written over itself', async () => {
  // It arrives in place through rename, like the journal: a hard link to the
  // former file holds the former content. Written over itself, it would
  // change by the link too — and between the truncate and the write a reader
  // sees an empty file and answers "there is no warden", which is the
  // opposite of the truth.
  const MARK_TASK = 'otmetka-t20260829-030300';
  at(atomicHome).createTask({ id: MARK_TASK, title: 'mark atomicity', owner: rec(store.ORCHESTRATOR) });
  store.claimWarden(atomicHome, MARK_TASK, { cli: 'probe' });
  const heldMark = path.join(SB, 'race-mark.json');
  linkSync(store.wardenMarkFile(atomicHome, MARK_TASK), heldMark);
  const heldBeat = JSON.parse(readFileSync(heldMark, 'utf8')).beat;
  // The heartbeat carries time: without a pause both writes would land in one
  // millisecond, and there would be nothing to compare.
  await new Promise((r) => {
    setTimeout(r, 5);
  });
  const beaten = store.beatWarden(atomicHome, MARK_TASK);
  assert.equal(JSON.parse(readFileSync(heldMark, 'utf8')).beat, heldBeat);
  assert.equal(JSON.parse(readFileSync(store.wardenMarkFile(atomicHome, MARK_TASK), 'utf8')).beat, beaten.beat);
  assert.notEqual(beaten.beat, heldBeat);
});

test('exactly one of eight takes the warden place', async () => {
  // The liveness check and the mark write are one decision under the lock.
  // Without the lock eight parallel bus commands see "there is no warden" and
  // lift eight processes: one task would be watched by eight delivery loops,
  // and every message would go to the recipient eight times.
  const CLAIM_TASK = 'nadziratel-t20260829-030400';
  at(atomicHome).createTask({
    id: CLAIM_TASK,
    title: 'the first one wins the warden seat',
    owner: rec(store.ORCHESTRATOR),
  });
  // The mark is set on the PARENT pid, not one of its own per child. The
  // place is held by the owner being alive: `liveWarden` asks `pidAlive`, and
  // an exited winner frees it for real. While the children marked themselves,
  // the winner had to be held alive by a sleep, and under the runner pool
  // that sleep did not cover the spread — the first exited before the last
  // reached `claimWarden`, and that one took a FREE place lawfully. That is
  // how the file failed in the shared run and passed alone: `mark, busy,
  // busy, busy, busy, mark, busy, busy`, test 4.3 s with a 900 ms hold. The
  // parent pid is alive for the whole test, so holding the place by sleep is
  // no longer needed at all — and what is checked is exactly what the title
  // names: the decision under the lock, not the lifetime of a foreign
  // process.
  const kids = await racers(
    8,
    `const r = m.claimWarden(${J(atomicHome)}, ${J(CLAIM_TASK)}, { pid: ${process.pid} });\n` +
      "console.log(r.busy ? 'busy' : 'mark');",
  );
  exitedZero(kids);
  const claims = kids.map((k) => k.out);
  assert.equal(claims.filter((r) => r === 'mark').length, 1, claims.join(', '));
});

test('clearing the mark goes under the task lock', async (t) => {
  // Clearing the mark is read-check-delete, and it is under the lock too:
  // between reading "is it mine" and the delete a foreign `claimWarden` fits,
  // and a fresh foreign mark would be cleared. The lock sign is the wait
  // itself: a stranger drops the holder after 400 ms, and the clear sits that
  // long too. The holder is live (our pid), so the lock is not counted as an
  // orphan.
  const LOCK_TASK = 'snyatie-t20260829-030500';
  at(atomicHome).createTask({ id: LOCK_TASK, title: 'removal under the lock', owner: rec(store.ORCHESTRATOR) });
  store.claimWarden(atomicHome, LOCK_TASK);
  const clearLock = path.join(store.taskDir(atomicHome, LOCK_TASK), '.lock');
  mkdirSync(clearLock, { recursive: true });
  writeFileSync(path.join(clearLock, 'owner'), `${JSON.stringify({ pid: process.pid, session: null, since: null })}\n`);
  const releaser = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'await new Promise((r) => setTimeout(r, 400));\n' +
        `(await import('node:fs')).rmSync(${J(clearLock)}, { recursive: true, force: true });`,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const clearStart = Date.now();
  const cleared = store.clearWarden(atomicHome, LOCK_TASK);
  const clearMs = Date.now() - clearStart;
  await new Promise((r) => releaser.on('exit', r));
  await t.test('clearing the mark waits for the task lock — read-check-delete does not bypass it', () => {
    assert.equal(cleared, true);
    assert.ok(clearMs >= 350, `${clearMs}ms`);
    assert.ok(!existsSync(store.wardenMarkFile(atomicHome, LOCK_TASK)));
  });
  // The task is already gone from disk — there is nothing to clear, and
  // nothing to take the lock on: this is called from the `finally` of the
  // warden loop, and a refusal from there would take a lawful exit with it.
  rmSync(store.taskDir(atomicHome, LOCK_TASK), { recursive: true, force: true });
  await t.test('a task wiped from disk — clear stays silent, it does not fail on the lock', () => {
    let threw = false;
    try {
      store.clearWarden(atomicHome, LOCK_TASK);
    } catch {
      threw = true;
    }
    assert.ok(!threw);
  });
});
