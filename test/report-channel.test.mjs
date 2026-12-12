import './home.mjs';
import './routing-fixture.mjs';
import test from 'node:test';
import { planningJournal, planningTreeHash } from './planning-journal.mjs';
import { driverOf } from '../lib/drivers.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';
import { runPromptobus } from '../lib/cli.js';
import { hostOf } from '../lib/host.js';
import { closeTask, createTask, participantRecord, upsertParticipant } from '../lib/store.js';
import { socketPath, writeSession } from '../lib/codex-session.js';
import * as reporting from '../lib/report.js';

const root = makeSandbox('promptobus-report-channel-');
const home = path.join(root, '.promptobus');
process.env.PROMPTOBUS_CODEX_HOME = path.join(root, 'registry');
writeHostConfig(root, { tools: ['codex'] });
const host = hostOf(root);
const task = 'report-channel-t20261001-000000';
const ref = 'Reporter: channel fixture';
createTask(home, { id: task, title: 'Report channel', owner: 'owner' });
const participant = participantRecord('reporter', {
  harness: 'codex',
  mode: 'managed',
  sessionRef: ref,
  sessionId: 'native-thread',
});
upsertParticipant(home, task, participant);
const socket = socketPath(ref);
const record = {
  ref,
  role: 'reporter',
  address: 'reporter',
  home,
  task,
  threadId: 'native-thread',
  rpcSocket: socket,
  holderPid: process.pid,
  state: 'alive',
};
writeSession(record);
const calls = [];
let reads = 0;
const ask = (question) => reporting.reportQuestion(host, { task, question });
const answer = 'Answer from source message msg-42.';
const turn = (id, text, status = 'completed') => ({ id, status, items: [{ type: 'agentMessage', text }] });
let turns = [];
let delayed;
const server = net.createServer((connection) => {
  let buffer = '';
  connection.setEncoding('utf8');
  connection.on('data', (chunk) => {
    buffer += chunk;
    if (!buffer.includes('\n')) return;
    const request = JSON.parse(buffer);
    calls.push(request);
    const reply = (result) => connection.end(JSON.stringify({ id: request.id, result }) + '\n');
    if (request.method === 'thread/read') {
      reads++;
      if (reads === 1) turns[0].status = 'inProgress';
      if (reads === 2) turns[0].status = 'completed';
      reply({ thread: { id: 'native-thread', turns: [turn('stale', 'STALE_REPLY'), ...turns] } });
      return;
    }
    assert.equal(request.method, 'turn/start');
    const text = request.params.input[0].text;
    const id = text === 'no id' ? null : request.id;
    const current = turn(id, text === 'blank' ? ' ' : answer);
    if (text === 'failed') Object.assign(current, { status: 'failed', error: { message: 'model failed' } });
    if (text === 'first' || text === 'second') current.items[0].text = text;
    turns.push(current);
    if (text === 'first' || text === 'second') {
      delayed ??= {};
      delayed[text] = () => reply({ turn: { id } });
      if (delayed.first && delayed.second) {
        delayed.second();
        delayed.first();
      }
    } else reply({ turn: { id } });
  });
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(socket, resolve);
});
test.after(() => new Promise((resolve) => server.close(resolve)));

test('a human question reaches the existing reporter and silently returns only its completed turn', async () => {
  assert.equal(typeof reporting.reportQuestion, 'function', 'report must expose a follow-up channel');
  let answer;
  const output = await capture(async () => {
    answer = await reporting.reportQuestion(host, { task, question: 'What changed?' });
  });
  assert.deepEqual(answer, {
    threadId: 'native-thread',
    turnId: calls[0].id,
    text: 'Answer from source message msg-42.',
  });
  assert.equal(output, '');
  assert.equal(reads, 2);
  assert.equal(calls.filter((call) => call.method === 'turn/start').length, 1);
  assert.deepEqual(calls[0].params, { threadId: 'native-thread', input: [{ type: 'text', text: 'What changed?' }] });
  assert(calls.every((call) => call.op === 'rpc' && ['turn/start', 'thread/read'].includes(call.method)));
});

test('Codex holder replacement after connect prevents the first socket write', async (t) => {
  const count = calls.length;
  const connect = net.connect;
  t.mock.method(net, 'connect', (path) =>
    connect(path).prependOnceListener('connect', () => writeSession({ ...record, launchId: 'replacement' })),
  );
  t.after(() => writeSession(record));
  await assert.rejects(ask('do not send'), /stale/);
  assert.equal(calls.length, count);
});

test('out-of-order RPC replies resolve only their own turns', async () => {
  const results = await Promise.all([ask('first'), ask('second')]);
  assert.deepEqual(
    results.map((x) => x.text),
    ['first', 'second'],
  );
  assert.notEqual(results[0].turnId, results[1].turnId);
});

test('ordinary CLI prints the answer once', async () => {
  const bin = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
  const result = await promisify(execFile)(process.execPath, [bin, 'report', '--task', task, '--question', 'plain'], {
    cwd: root,
    env: { ...process.env, PROMPTOBUS_HOME: home },
    timeout: 10000,
  });
  assert.equal(result.stdout, answer + '\n');
});

for (const [question, error] of [
  ['no id', /turn id/],
  ['blank', /without an answer/],
  ['failed', /model failed/],
])
  test(`reject ${question} instead of returning an older answer`, () => assert.rejects(ask(question), error));

test('empty questions and launch flags are refused before contacting the holder', async () => {
  const before = calls.length;
  await assert.rejects(reporting.reportQuestion(host, { task, question: '  ' }), /non-empty/);
  await assert.rejects(reporting.reportQuestion(host, { task, question: 'Question', model: 'other' }), /launch flags/);
  assert.equal(calls.length, before);
});

test('a stale or cross-task registry record cannot receive this reporter question', async () => {
  const before = calls.length;
  for (const patch of [
    { role: 'worker' },
    { task: 'another-task' },
    { home: root },
    { threadId: 'other-thread' },
    { state: 'dead' },
    { holderPid: null },
    { stopping: true },
    { launchId: 'other' },
    { sandbox: 'workspace-write' },
  ]) {
    writeSession({ ...record, ...patch });
    await assert.rejects(reporting.reportQuestion(host, { task, question: 'Question' }), /reporter|session/);
  }
  writeSession(record);
  assert.equal(calls.length, before);
});

test('question mode refuses a missing reporter, another harness, a child and a closed task', async () => {
  const missing = 'report-missing-t20261001-000000';
  createTask(home, { id: missing, owner: 'owner' });
  await assert.rejects(reporting.reportQuestion(host, { task: missing, question: 'Question' }), /reporter/);
  upsertParticipant(home, task, { ...participant, harness: 'claude' });
  await assert.rejects(reporting.reportQuestion(host, { task, question: 'Question' }), /reporter/);
  upsertParticipant(home, task, participant);
  const child = 'report-child-t20261001-000000';
  createTask(home, { id: child, owner: 'child-owner', parent: task, teamlead: 'teamlead:one' });
  await assert.rejects(reporting.reportQuestion(host, { task: child, question: 'Question' }), /root task/);
  closeTask(home, missing);
  await assert.rejects(reporting.reportQuestion(host, { task: missing, question: 'Question' }), /closed/);
});

async function refuseCaller(env, ...patterns) {
  const before = calls.length;
  const result = await expectFail(() =>
    reporting.reportQuestion(host, { task, question: 'Borrowed question' }, { env, cwd: root }),
  );
  assert.equal(result.failed, true, Object.keys(env).join(','));
  for (const pattern of patterns) assert.match(result.out, pattern);
  assert.equal(calls.length, before, 'caller identity must be refused before any holder RPC');
}

test('participant role and inherited native identities cannot ask the reporter', async () => {
  for (const key of ['PROMPTOBUS_ROLE', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CURSOR_CONVERSATION_ID'])
    await refuseCaller({ [key]: 'worker:one' }, /person at a terminal/);
});

test('a Host using a trusted store alias can ask its planned reporter with canonical or legacy record roots', async () => {
  const directory = path.join(root, 'followup-store');
  mkdirSync(directory);
  const canonical = realpathSync(directory),
    alias = `${canonical}-alias`;
  symlinkSync(canonical, alias, 'dir');
  const scoped = Object.create(host);
  scoped.promptobusHome = () => path.join(alias, 'store');
  const id = 'report-alias-t20261030-000001';
  createTask(scoped.promptobusHome(), { id, title: 'Alias follow-up', owner: 'owner' });
  const plan = await reporting.planReport(scoped, { task: id, harness: 'codex', dryRun: true });
  upsertParticipant(
    plan.home,
    id,
    participantRecord('reporter', {
      harness: 'codex',
      mode: 'managed',
      sessionRef: plan.name,
      sessionId: 'native-thread',
    }),
  );
  for (const recordHome of new Set([plan.home, scoped.promptobusHome()])) {
    writeSession({ ...record, ref: plan.name, home: recordHome, task: id });
    const before = calls.length;
    let answer;
    await capture(async () => {
      answer = await reporting.reportQuestion(scoped, { task: id, question: 'Same physical store?' });
    });
    assert.equal(answer.text, 'Answer from source message msg-42.');
    assert.deepEqual(
      calls.slice(before).map((call) => call.method),
      ['turn/start', 'thread/read'],
    );
  }
  const foreign = path.join(canonical, 'foreign'),
    foreignAlias = `${foreign}-alias`;
  mkdirSync(foreign);
  symlinkSync(foreign, foreignAlias, 'dir');
  writeSession({ ...record, ref: plan.name, home: foreignAlias, task: id });
  const before = calls.length;
  await assert.rejects(
    reporting.reportQuestion(scoped, { task: id, question: 'Foreign store?' }),
    /stale|another task/,
  );
  assert.equal(calls.length, before);
});

test('resolved MCP session identities and contested records cannot ask the reporter', async () => {
  const env = { PROMPTOBUS_TASK: task };
  for (const [harness, variable, idField] of [
    ['codex', 'PROMPTOBUS_CODEX_SESSION', 'threadId'],
    ['cursor', 'PROMPTOBUS_CURSOR_SESSION', 'chatId'],
  ]) {
    const file = path.join(root, `${harness}-caller.json`);
    writeFileSync(file, JSON.stringify({ home, task, address: 'orchestrator', [idField]: 'owner' }));
    env[variable] = file;
    await refuseCaller({ PROMPTOBUS_TASK: task, [variable]: file }, new RegExp(variable));
  }
  await refuseCaller(env, /PROMPTOBUS_CODEX_SESSION/, /PROMPTOBUS_CURSOR_SESSION/);
});

test('CLI passes caller env and cwd to question mode; a plain terminal still works', async () => {
  const before = calls.length;
  const refusal = await expectFail(() =>
    runPromptobus(['report', '--task', task, '--question', 'Borrowed'], {
      host,
      cwd: root,
      env: { CODEX_THREAD_ID: 'participant-thread' },
    }),
  );
  assert.equal(refusal.failed, true);
  assert.match(refusal.out, /CODEX_THREAD_ID/);
  assert.equal(calls.length, before);
  const chunks = [];
  const output = await capture(() =>
    runPromptobus(['report', '--task', task, '--question', 'Human'], {
      host,
      cwd: root,
      env: {},
      output: { write: (chunk) => chunks.push(chunk) },
    }),
  );
  assert.equal(output, '');
  assert.deepEqual(chunks, ['Answer from source message msg-42.\n']);
  assert.equal(calls.slice(before).filter((call) => call.method === 'turn/start').length, 1);
});

test('incompatible flags and absent reporter leave an interrupted task link untouched', async () => {
  const scoped = Object.create(host);
  scoped.promptobusHome = () => path.join(root, 'pending');
  planningJournal(scoped.promptobusHome(), task);
  const before = planningTreeHash(scoped.promptobusHome());
  for (const flags of [
    ['--question', 'q', '--refresh'],
    ['--question', 'q'],
    ['--harness', 'unknown'],
  ]) {
    const result = await expectFail(() =>
      runPromptobus(['report', '--task', task, ...flags], { host: scoped, cwd: root, env: {} }),
    );
    assert.equal(result.failed, true);
    assert.equal(planningTreeHash(scoped.promptobusHome()), before);
  }
});

for (const phase of ['before', 'after']) {
  for (const change of ['stop', 'replace', 'close']) {
    test(`${change} ${phase} dispatch suppresses output`, async (t) => {
      const id = `report-${change}-${phase}-t20261001-000000`;
      createTask(home, { id, owner: 'owner' });
      upsertParticipant(home, id, participant);
      const driver = driverOf(participant);
      let sent = 0;
      const mutate = () =>
        change === 'close'
          ? closeTask(home, id)
          : upsertParticipant(home, id, {
              ...participant,
              metadata: {
                ...participant.metadata,
                ...(change === 'stop' ? { nativeStop: { launchId: 'old' } } : { nativeLaunchId: 'new' }),
              },
            });
      t.mock.method(driver, 'reporterQuestion', async ({ dispatch, nativeId }) => {
        if (phase === 'before') mutate();
        dispatch(() => sent++);
        if (phase === 'after') mutate();
        return { nativeId, turnId: 'one', text: 'STALE_REPLY', verify() {} };
      });
      const chunks = [];
      const result = await expectFail(() =>
        runPromptobus(['report', '--task', id, '--question', 'q'], {
          host,
          cwd: root,
          env: {},
          output: { write: (chunk) => chunks.push(chunk) },
        }),
      );
      assert.equal(result.failed, true);
      assert.match(result.out, /closed|binding changed|bound managed/);
      assert.equal(sent, phase === 'before' ? 0 : 1);
      assert.deepEqual(chunks, []);
    });
  }
}
