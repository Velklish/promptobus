import './home.mjs';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';

const ROOT = makeSandbox('promptobus-promptobus-history-');
const here = path.dirname(fileURLToPath(import.meta.url));

const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);

writeHostConfig(ROOT);
writeFileSync(path.join(ROOT, 'AGENTS.md'), 'history probe\n');

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { history } = await import(pathToFileURL(path.join(here, '..', 'lib', 'history.js')).href);

const HOME = store.promptobusHome(ROOT, hostOf(ROOT));
const TASK = 'istoriya-t20260902-120000';
const SECOND = 'sosedka-t20260902-130000';
const WORKER = 'worker:api';
const REVIEWER = 'reviewer:api';
const firstLineFields = ` · ${TASK} · status ${WORKER} → orchestrator — STEP-ONE: took the assignment`;

function isFirstHistoryLine(line) {
  const match = /^  (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(line);
  if (!match || line.slice(match[0].length) !== firstLineFields) return false;
  const timestamp = new Date(match[1]);
  return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === match[1];
}

for (const year of [2026, 2027]) {
  test(`history line accepts a valid ${year} recording time`, () => {
    const line = `  ${year}-03-01T12:34:56.789Z${firstLineFields}`;
    assert.ok(isFirstHistoryLine(line), line);
  });
}
for (const date of ['2026-not-a-date', '2026-02-30T12:34:56.789Z']) {
  test(`history line rejects malformed recording time ${date}`, () => {
    const line = `  ${date}${firstLineFields}`;
    assert.ok(!isFirstHistoryLine(line), line);
  });
}
for (const [field, wrong] of [
  [TASK, SECOND],
  ['status', 'review'],
  [WORKER, REVIEWER],
  ['orchestrator', REVIEWER],
  ['took the assignment', ''],
]) {
  test(`history line rejects a wrong or missing ${field} field`, () => {
    const line = `  2026-03-01T12:34:56.789Z${firstLineFields.replace(field, wrong)}`;
    assert.ok(!isFirstHistoryLine(line), line);
  });
}

store.createTask(HOME, { id: TASK, title: 'correspondence journal', owner: 'sess-orch' });
store.upsertParticipant(HOME, TASK, store.participantRecord(WORKER, { repo: 'demo_team/orders-api' }));
store.upsertParticipant(HOME, TASK, store.participantRecord(REVIEWER));
store.createTask(HOME, { id: SECOND, title: 'neighbouring task', owner: 'sess-orch' });
store.upsertParticipant(HOME, SECOND, store.participantRecord(WORKER));

// Five messages in the task: three worker statuses, an orchestrator answer, and a
// reviewer note. The first body is multiline: the journal line must take the first
// paragraph, not "\n".
store.sendMessage(HOME, TASK, {
  from: WORKER,
  to: 'orchestrator',
  type: 'status',
  body: 'STEP-ONE: took the assignment\n\nsecond paragraph',
});
store.sendMessage(HOME, TASK, { from: WORKER, to: 'orchestrator', type: 'status', body: 'STEP-TWO' });
store.sendMessage(HOME, TASK, { from: WORKER, to: 'orchestrator', type: 'status', body: 'STEP-THREE' });
store.sendMessage(HOME, TASK, { from: 'orchestrator', to: WORKER, type: 'answer', body: 'ANSWER' });
store.sendMessage(HOME, TASK, { from: REVIEWER, to: 'orchestrator', type: 'review', body: 'REVIEW-NOTE' });
// Message with an artifact: in v1 it carries a metadata-record id, and the journal must
// print the FILE NAME — a person will not find the file in the task folder by id
// (review note). The name is deliberately unlike either the id or the path: a substring
// of the path would pass on the raw field too.
const ARTIFACT = path.join(ROOT, 'diff-obzora.patch');
writeFileSync(ARTIFACT, 'diff --git a/x b/x\n');
store.sendMessage(HOME, SECOND, {
  from: WORKER,
  to: 'orchestrator',
  type: 'result',
  body: 'NEIGHBOUR',
  artifactPath: ARTIFACT,
});

// History gets FETCHED mail. The orchestrator fetches both tasks, the worker theirs —
// not: their `ANSWER` stays unread and measures that history does not touch it.
store.readInbox(HOME, TASK, 'orchestrator');
store.readInbox(HOME, SECOND, 'orchestrator');

test('history renders read messages in order without consuming unread mail', () => {
  const unreadBefore = store.countInbox(HOME, TASK, WORKER);
  assert.equal(unreadBefore, 1);
  const all = capture(() => history(ROOT, {}));
  const lines = all.split('\n').filter((l) => l.includes(' · '));
  assert.equal(lines.length, 5, all);
  assert.match(lines[0], /STEP-ONE/);
  assert.match(lines[4], /NEIGHBOUR/);
  assert.ok(isFirstHistoryLine(lines[0]), lines[0]);
  assert.doesNotMatch(all, /second paragraph/);
  assert.match(lines[4], / · artifact diff-obzora\.patch/);
  const artId = store.history(HOME, { task: SECOND }).entries[0].message.artifact;
  assert.equal(typeof artId, 'string');
  assert.ok(artId.length > 0 && !lines[4].includes(artId), `${artId} · ${lines[4]}`);
  assert.equal(store.countInbox(HOME, TASK, WORKER), unreadBefore);
  assert.equal(store.countInbox(HOME, TASK, 'orchestrator'), 0);
});

test('task and participant constrain history', () => {
  const one = capture(() => history(ROOT, { task: TASK }));
  assert.match(one, /REVIEW-NOTE/);
  assert.doesNotMatch(one, /NEIGHBOUR/);
  const boxed = capture(() => history(ROOT, { task: TASK, participant: 'orchestrator' }));
  assert.equal(boxed.split('\n').filter((l) => l.includes(' · ')).length, 4, boxed);
  assert.match(
    capture(() => history(ROOT, { task: TASK, participant: WORKER })),
    /history is empty/,
  );
});

test('limit returns the newest entries and indicates truncation', () => {
  const limited = capture(() => history(ROOT, { limit: '2' }));
  const tail = limited.split('\n').filter((l) => l.includes(' · '));
  assert.equal(tail.length, 2, limited);
  assert.match(tail[1], /NEIGHBOUR/);
  assert.match(limited, /older ones exist/);
  assert.doesNotMatch(
    capture(() => history(ROOT, { all: true })),
    /older ones exist/,
  );
});

test('all and limit conflict', () => {
  const both = expectFail(() => history(ROOT, { all: true, limit: '3' }));
  assert.ok(
    both.failed && /--all and --limit together are not accepted/.test(both.out),
    '--all and --limit together — a refusal, not a silent pick of one of the two' + ' — ' + both.out,
  );
});

for (const bad of ['0', '-1', 'abc', '2.5']) {
  test(`--limit "${bad}" — refusal with the value itself in the text`, () => {
    const r = expectFail(() => history(ROOT, { limit: bad }));
    assert.ok(r.failed && r.out.includes(`"${bad}"`), r.out);
  });
}
test('unknown task names known tasks', () => {
  const ghost = expectFail(() => history(ROOT, { task: 'net-takoy' }));
  assert.ok(
    ghost.failed && /task "net-takoy" is not in the journal/.test(ghost.out) && ghost.out.includes(TASK),
    'unknown task — the refusal lists the known ones, rather than returning emptiness' + ' — ' + ghost.out,
  );
});

test('invalid participant reports the address grammar', () => {
  const badAddr = expectFail(() => history(ROOT, { participant: 'boss' }));
  assert.ok(
    badAddr.failed && /worker:<slug>/.test(badAddr.out),
    'invalid participant address — refusal by address grammar, not an empty page' + ' — ' + badAddr.out,
  );
});
