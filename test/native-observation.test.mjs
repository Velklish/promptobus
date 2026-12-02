import './home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { makeSandbox } from './sandbox.mjs';
import { openEngine } from '../dist/index.js';
import { participantRecord } from '../lib/store.js';
import { bbObservationFields, bufferObservation, openObservedSession } from '../lib/observed-session.js';
import {
  finishOpenCodeObservation,
  openCodeObservation,
  readOpenCodeObservationHistory,
  startOpenCodeObservation,
} from '../lib/opencode-observation.js';

test('BB origin follows the immutable parent link and appends resumed sessions to the same file', () => {
  const root = makeSandbox('promptobus-observation-');
  const home = path.join(root, 'bus');
  const storage = path.join(root, 'thr_parent');
  mkdirSync(storage);
  const bbEnv = {
    BB_THREAD_ID: 'thr_parent',
    BB_THREAD_STORAGE: storage,
    BB_PROJECT_ID: 'proj',
    BB_ENVIRONMENT_ID: 'env',
  };
  const v1 = bbObservationFields({ ...bbEnv, BB_NATIVE_OBSERVATION: '1' });
  assert.equal(v1.bbObservation.nativeVersion, 1);
  const fields = bbObservationFields({ ...bbEnv, BB_NATIVE_OBSERVATION: '1', BB_NATIVE_OBSERVATION_VERSION: '2' });
  assert.equal(fields.bbObservation.nativeVersion, 2);
  assert.deepEqual(bbObservationFields(bbEnv), {});
  assert.equal(fields.bbObservation.protocol, 'native');
  assert.deepEqual(bbObservationFields({ ...bbEnv, BB_OBSERVED_THREADS: '1' }), {});
  const engine = openEngine({ home, policy: () => ({ allowed: true }), recover: false });
  const first = 'root-t20261201-000000';
  const child = 'nested-t20261201-000000';
  engine.createTask({ id: first, title: 'root', owner: participantRecord('orchestrator'), adapter: fields });
  engine.createTask({
    id: child,
    title: 'nested',
    owner: participantRecord('orchestrator', { owner: 'child-session' }),
    parent: first,
    teamlead: participantRecord('teamlead:nested', { sessionId: 'child-session', childTask: child }),
  });
  const observed = openObservedSession(home, child, 'codex', 'native-id', 'nested');
  assert.ok(observed);
  observed([{ type: 'turn/started', turnId: 'one' }]);
  const resumed = openObservedSession(home, child, 'codex', 'native-id', 'nested');
  resumed([{ type: 'turn/started', turnId: 'two' }]);
  assert.equal(observed.file, resumed.file);
  const fresh = openObservedSession(home, child, 'codex', 'new-id', 'nested');
  assert.notEqual(fresh.file, observed.file);
  assert.equal(readdirSync(path.dirname(path.dirname(observed.file))).length, 2);
  const events = ['0.json', '1.json'].flatMap(
    (name) => JSON.parse(readFileSync(path.join(path.dirname(observed.file), name), 'utf8')).events,
  );
  assert.deepEqual(
    events.map((event) => event.turnId),
    ['one', 'two'],
  );
  const taskFile = engine.taskFile(first);
  renameSync(taskFile, `${taskFile}.fixture`);
  try {
    assert.throws(() => openObservedSession(home, child, 'codex', 'native-id', 'nested'), { code: 'task-not-found' });
  } finally {
    renameSync(`${taskFile}.fixture`, taskFile);
  }
  assert.equal(openObservedSession(home, child, 'codex', 'native-id', 'nested').file, observed.file);

  const stopped = { type: 'turn/completed', turnId: 'two', status: 'interrupted' };
  assert.ok(resumed([stopped], 'launch'));
  assert.equal(observed.isFinished('launch'), true);
  assert.deepEqual([...observed.history()].at(-1), stopped);
});

test('Codex buffers failed writes in original order until the entire batch can be saved', () => {
  let ready = false;
  const persisted = [];
  const observe = bufferObservation((events) => {
    if (!ready) return false;
    persisted.push(...events);
    return true;
  });
  const started = { type: 'turn/started', turnId: 'one' };
  const completed = { type: 'turn/completed', turnId: 'one', status: 'completed' };
  observe([started]);
  observe([completed]);
  ready = true;
  assert.equal(observe.flush(), true);
  assert.equal(observe.flush(), true);
  assert.deepEqual(persisted, [started, completed]);
});

test('OpenCode snapshot polling appends incremental output, final result and exactly one idle event', () => {
  const project = openCodeObservation();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  const assistant = (status, output, done) => ({
    type: 'assistant',
    id: 'reply',
    time: done ? { completed: 1 } : {},
    content: [
      {
        type: 'tool',
        id: 'child',
        name: 'shell',
        state: { status, input: '{"command":"print"}', metadata: { output, ...(done ? { exit: 0 } : {}) } },
      },
    ],
  });
  assert.deepEqual(
    project({ data: [assistant('running', 'first', false), user] }).map((event) => event.type),
    ['opencode/turn/started', 'opencode/update', 'opencode/update'],
  );
  const update = project({ data: [assistant('running', 'first second', false), user] });
  assert.equal(update[0].update.rawOutput.stdout, 'first second');
  const finishedRows = [
    { type: 'idle', id: 'idle', outcome: 'succeeded' },
    assistant('completed', 'first second', true),
    user,
  ];
  const completed = project(finishedRows);
  assert.deepEqual(
    completed.map((event) => event.type),
    ['opencode/update', 'opencode/turn/completed'],
  );
  assert.equal(completed[0].update.rawOutput.exitCode, 0);
  assert.deepEqual(project(finishedRows), []);
});

test('OpenCode gives BB structured arguments even when native tool input is a partial JSON string', () => {
  const project = openCodeObservation();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  const assistant = {
    type: 'assistant',
    id: 'reply',
    content: [{ type: 'tool', id: 'call', name: 'glob', state: { status: 'pending', input: '{"pattern":' } }],
  };
  const tool = project([assistant, user]).at(-1);
  assert.equal(tool.update.sessionUpdate, 'tool_call');
  assert.deepEqual(tool.update.rawInput, { input: '{"pattern":' });
});

test('OpenCode uses ACP text results and retains mixed tool content', () => {
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  const content = [
    { type: 'text', text: 'first' },
    { type: 'text', text: 'second' },
  ];
  const tool = (id, content) => ({ id, type: 'tool', name: 'read', state: { status: 'completed', content } });
  const mixed = [...content, { type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/png' }];
  const assistant = { type: 'assistant', id: 'reply', content: [tool('plain', content), tool('mixed', mixed)] };
  const records = openCodeObservation()([assistant, user]);
  assert.equal(records[1].update.rawOutput, 'first\nsecond');
  assert.deepEqual(records[2].update.rawOutput, { content: mixed });
});

test('OpenCode waits for shell input and publishes output while the command is running', () => {
  const project = openCodeObservation();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  const reply = (state) => ({
    type: 'assistant',
    id: 'reply',
    content: [{ type: 'tool', id: 'call', name: 'shell', state }],
  });
  assert.deepEqual(
    project([reply({ status: 'streaming', input: '{' }), user]).map((event) => event.type),
    ['opencode/turn/started'],
  );
  const shells = new Map([['reply:call', { id: 'shell-id', cursor: 9, output: 'streamed\n' }]]);
  const rows = [reply({ status: 'running', input: { command: 'print' }, metadata: {} }), user];
  const events = project(rows, false, undefined, shells);
  assert.equal(events[0].update.kind, 'execute');
  assert.equal(events[1].update.sessionUpdate, 'tool_call_update');
  assert.equal(events[1].update.rawOutput.stdout, 'streamed\n');
  assert.deepEqual(project(rows, false, undefined, shells), []);
});

test('OpenCode records an interruption when observation closes during a turn', () => {
  const project = openCodeObservation();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  project([user]);
  assert.deepEqual(project([user], true), [
    { type: 'opencode/turn/completed', turnId: 'prompt', status: 'interrupted' },
  ]);
  assert.deepEqual(project([user], true), []);
});

test('OpenCode resumes a sampled turn from the journal without duplicating text or a settled turn', () => {
  const first = { type: 'user', id: 'first', text: 'first assignment' };
  const idle = { type: 'idle', id: 'idle' };
  const second = { type: 'user', id: 'second', text: 'second assignment' };
  const reply = (text) => ({ type: 'assistant', id: 'reply', content: [{ type: 'text', text }] });
  const project = openCodeObservation();
  const history = project([reply('live'), second, idle, first]);
  const resumed = openCodeObservation(history);
  assert.deepEqual(resumed([reply('live and final'), second, idle, first], true), [
    {
      type: 'opencode/update',
      turnId: 'second',
      partId: 'reply:0',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' and final' } },
    },
    { type: 'opencode/turn/completed', turnId: 'second', status: 'interrupted' },
  ]);
});

test('OpenCode keeps the final sample eligible for replay until the journal write succeeds', () => {
  const project = openCodeObservation();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  assert.equal(
    project([user], true, () => false),
    null,
  );
  assert.deepEqual(
    project([user], true).map((event) => event.type),
    ['opencode/turn/started', 'opencode/turn/completed'],
  );
});

test('OpenCode retrieves pages back to the last saved message', async () => {
  const pages = new Map([
    [undefined, { data: [{ id: 'latest' }], cursor: { next: 'older' } }],
    ['older', { data: [{ id: 'missed' }, { id: 'known' }], cursor: { next: 'unused' } }],
  ]);
  const rows = await readOpenCodeObservationHistory(
    async (cursor) => ({ status: 200, data: pages.get(cursor) }),
    'known',
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ['latest', 'missed', 'known'],
  );
});

test('OpenCode Stop waits for final history after interrupt while an earlier snapshot is delayed', async (t) => {
  const root = makeSandbox('promptobus-observation-stop-');
  const home = path.join(root, 'bus');
  const storage = path.join(root, 'thr_parent');
  mkdirSync(storage);
  const task = 'observation-stop-t20261201-000000';
  const engine = openEngine({ home, policy: () => ({ allowed: true }), recover: false });
  engine.createTask({
    id: task,
    title: 'Stop fixture',
    owner: participantRecord('orchestrator'),
    adapter: { bbObservation: { threadId: 'thr_parent', storage, protocol: 'native', nativeVersion: 2 } },
  });
  let first = true;
  let interrupted = false;
  let eventRequests = 0;
  const firstRead = Promise.withResolvers();
  const user = { type: 'user', id: 'prompt', text: 'assignment' };
  const idle = { type: 'idle', id: 'idle', outcome: 'interrupted' };
  const server = createServer((request, response) => {
    if (request.url.includes('/interrupt?')) {
      interrupted = true;
      response.end('{}');
    } else if (request.url.startsWith('/api/event?')) {
      eventRequests += 1;
      response.writeHead(503).end();
    } else if (first) {
      first = false;
      firstRead.resolve();
      setTimeout(() => response.end(JSON.stringify({ data: [user] })), 2100);
    } else {
      setTimeout(() => response.end(JSON.stringify({ data: interrupted ? [idle, user] : [user] })), 2100);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const source = {
    home,
    task,
    sessionId: 'native',
    launchId: 'one',
    holderPid: process.pid,
    url: `http://127.0.0.1:${server.address().port}`,
    password: 'fixture-only',
  };
  const record = path.join(root, 'record.json');
  writeFileSync(record, JSON.stringify(source));
  startOpenCodeObservation(record, source);
  await firstRead.promise;
  await finishOpenCodeObservation(source);
  const observed = openObservedSession(home, task, 'opencode', source.sessionId, 'Test');
  assert.ok(observed);
  assert.ok(eventRequests >= 2);
  assert.equal(observed.isFinished(source.launchId), true);
  const history = [...observed.history()];
  assert.deepEqual(
    history.map((event) => event.type),
    ['opencode/turn/started', 'opencode/turn/completed'],
  );
  assert.deepEqual(history.at(-1), {
    type: 'opencode/turn/completed',
    turnId: 'prompt',
    status: 'interrupted',
    idleId: 'idle',
  });

  const orphaned = { ...source, sessionId: 'native-without-recorder', launchId: 'two' };
  const journal = openObservedSession(home, task, 'opencode', orphaned.sessionId, 'Test');
  assert.ok(journal(history.slice(0, 1)));
  await finishOpenCodeObservation(orphaned);
  const recovered = openObservedSession(home, task, 'opencode', orphaned.sessionId, 'Test');
  assert.deepEqual([...recovered.history()], history);
});

test('OpenCode keeps the answer when the previous idle overlaps the active turn on a page boundary', async () => {
  const assistant = (id, text) => ({ type: 'assistant', id, content: [{ type: 'text', id: 'text', text }] });
  const a = { type: 'user', id: 'a', text: 'first' };
  const b = { type: 'user', id: 'b', text: 'second' };
  const idleA = { type: 'idle', id: 'idle-a' };
  const idleB = { type: 'idle', id: 'idle-b' };
  const rows = [a, ...Array.from({ length: 98 }, (_, index) => assistant('earlier-' + index, String(index))), idleA, b];
  const prefix = openCodeObservation()([...rows].reverse());
  for (const history of [prefix, prefix.map(({ idleId: _idleId, ...event }) => event)]) {
    // The second prefix represents journals that predate recording idle IDs.
    const project = openCodeObservation(history);
    const page = [assistant('answer', 'answer B'), ...[...rows].reverse()].slice(0, 100);
    let requests = 0;
    const sampled = await readOpenCodeObservationHistory(async () => {
      requests++;
      return { status: 200, data: { data: page, cursor: { next: 'older' } } };
    }, b.id);
    assert.equal(requests, 1);
    const tail = project(sampled);
    assert.deepEqual(
      tail.map((event) => [event.type, event.turnId, event.update?.content?.text]),
      [['opencode/update', b.id, 'answer B']],
    );
    // The user boundary is now outside the current window.
    const final = project([idleB, assistant('answer', 'answer B extended')]);
    assert.deepEqual(
      final.map((event) => [event.type, event.turnId, event.update?.content?.text]),
      [
        ['opencode/update', b.id, ' extended'],
        ['opencode/turn/completed', b.id, undefined],
      ],
    );
    assert.deepEqual(project([idleB, ...page]), []);
  }
});

test('OpenCode finishes an active legacy journal through the Stop HTTP path before switching formats', async (t) => {
  const root = makeSandbox('promptobus-observation-upgrade-');
  const home = path.join(root, 'bus');
  const storage = path.join(root, 'thr_upgrade');
  mkdirSync(storage);
  const task = 'observation-upgrade-t20261201-000000';
  const engine = openEngine({ home, policy: () => ({ allowed: true }), recover: false });
  engine.createTask({
    id: task,
    title: 'Upgrade fixture',
    owner: participantRecord('orchestrator'),
    adapter: { bbObservation: { threadId: 'thr_upgrade', storage, protocol: 'native', nativeVersion: 2 } },
  });
  const user = { type: 'user', id: 'opening', text: 'assignment' };
  const assistant = (text) => ({ type: 'assistant', id: 'reply', content: [{ type: 'text', id: 'part', text }] });
  const idle = { type: 'idle', id: 'idle', outcome: 'interrupted' };
  const previous = openCodeObservation([], undefined, 'legacy')([assistant('prefix'), user]);
  const journal = openObservedSession(home, task, 'opencode', 'native-upgrade', 'OpenCode');
  assert.ok(journal(previous));
  let interrupted = false;
  const server = createServer((request, response) => {
    if (request.url.includes('/interrupt?')) {
      interrupted = true;
      response.end('{}');
    } else {
      response.end(
        JSON.stringify({ data: interrupted ? [idle, assistant('prefix tail'), user] : [assistant('prefix'), user] }),
      );
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await finishOpenCodeObservation({
    home,
    task,
    sessionId: 'native-upgrade',
    launchId: 'legacy-launch',
    holderPid: process.pid,
    url: `http://127.0.0.1:${server.address().port}`,
    password: 'fixture-only',
  });
  assert.equal(journal.isFinished('legacy-launch'), true);
  const history = [...journal.history()];
  assert.deepEqual(history.slice(previous.length), [
    { type: 'item/agentMessage/delta', turnId: 'opening', itemId: 'reply:part', delta: ' tail' },
    {
      type: 'item/completed',
      turnId: 'opening',
      item: { type: 'agentMessage', id: 'reply:part', text: 'prefix tail' },
    },
    { type: 'turn/completed', turnId: 'opening', status: 'interrupted', idleId: 'idle' },
  ]);
  const project = openCodeObservation(history, undefined, journal.protocol);
  assert.deepEqual(project([{ type: 'user', id: 'next', text: 'next turn' }, idle, assistant('prefix tail'), user]), [
    { type: 'opencode/turn/started', turnId: 'next', assignment: 'next turn' },
  ]);
});
