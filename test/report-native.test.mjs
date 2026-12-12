import './home.mjs';
import './routing-fixture.mjs';
import test from 'node:test';
import { transcriptAnswer } from '../lib/report-transcript.js';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { REGISTRY } from '../lib/drivers.js';
import { hostOf } from '../lib/host.js';
import { createTask, participantRecord, upsertParticipant, writeWake } from '../lib/store.js';
import { planReport, reportQuestion } from '../lib/report.js';
import { processIdentity } from '../lib/service-state.js';
import { makeSandbox, makeSockPath, writeHostConfig, stubCommand } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-test-report-native-')),
  home = root + '/.promptobus';
writeHostConfig(root, { tools: ['opencode', 'claude', 'cursor'] });
const host = hostOf(root),
  nativeId = 'ses_report',
  ref = 'Reporter';
function fixture(harness) {
  const task = `report-${harness}-t20261102-000001`;
  createTask(home, { id: task, owner: 'owner' });
  const file = root + '/' + harness + '.json';
  const participant = participantRecord('reporter', {
    harness,
    sessionId: nativeId,
    sessionRef: ref,
    sessionRecord: file,
    reporterLaunchId: 'launch',
  });
  upsertParticipant(home, task, participant);
  const binding = { nativeId, nativeStore: root, process: processIdentity(process.pid) };
  const bind = (evidence, extra = {}) =>
    writeFileSync(
      file,
      JSON.stringify({
        home,
        task,
        ref,
        address: 'reporter',
        sessionId: nativeId,
        launchId: 'launch',
        nativeAdmission: { harness, ...binding },
        nativeAdmissionEvidence: { ...binding, ...evidence },
        ...extra,
      }),
      { mode: 0o600 },
    );
  return { task, bind, ask: (question) => reportQuestion(host, { task, question }, { env: {}, cwd: root }) };
}

test('a question follows the registered reporter and requires a channel and launch operations', async (t) => {
  const id = 'pilotreport';
  const sent = [];
  const driver = {
    id,
    options: {},
    capabilities: { spawn: true, reporterLift: true, denyTools: true, mcpDenyTools: true },
    prepare: assert.fail,
    spawn: assert.fail,
    mcpDenyTools: assert.fail,
    async reporterQuestion({ question, dispatch, nativeId }) {
      dispatch(() => sent.push(question));
      return { nativeId, turnId: 'reply', text: 'recorded', verify() {} };
    },
  };
  assert.ok(!Object.hasOwn(REGISTRY.drivers, id));
  REGISTRY.drivers[id] = driver;
  t.after(() => delete REGISTRY.drivers[id]);
  const { ask } = fixture(id);
  assert.deepEqual(await ask('first'), { threadId: nativeId, turnId: 'reply', text: 'recorded' });
  REGISTRY.drivers[id] = { ...driver, prepare: undefined };
  await assert.rejects(ask('second'), /cannot spawn reporter/);
  REGISTRY.drivers[id] = { ...driver, reporterQuestion: undefined };
  await assert.rejects(ask('third'), /question channel/);
  assert.deepEqual(sent, ['first']);
});

test('OpenCode reporter isolates configuration, restricts tools and cannot route a worker-only tuple', async () => {
  const task = 'report-plan-t20261102-000001';
  createTask(home, { id: task, owner: 'owner' });
  const opts = { task, harness: 'opencode' };
  const workerOnly = 'fixture/one';
  writeFileSync(
    host.routingPaths().overlays.at(-1).path,
    JSON.stringify({ schemaVersion: 2, deny: { byRole: { reviewer: { models: [workerOnly] } } } }),
  );
  await assert.rejects(planReport(host, { ...opts, model: workerOnly }), /policy workspace/);
  await assert.rejects(planReport(host, opts), /requires --model|choose once/);
  const { launch, driver, prompt } = await planReport(host, { ...opts, model: 'fixture/local' });
  const { permission } = JSON.parse(launch.files[0].text);
  assert.equal(launch.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(launch.env.XDG_CONFIG_HOME, launch.env.OPENCODE_CONFIG_DIR + '/config');
  assert.equal(permission['*'], 'deny');
  for (const key of ['edit', 'write', 'bash', 'promptobus_promptobus_send']) assert.equal(permission[key], 'deny', key);
  for (const key of [
    'read',
    'promptobus_promptobus_ask',
    'promptobus_promptobus_status',
    'promptobus_promptobus_digest',
  ])
    assert.equal(permission[key], 'allow', key);
  assert.match(prompt, /promptobus_promptobus_ask/);
  stubCommand(root, 'unverified', "console.log('2.3.1')");
  assert.throws(() => driver.validateReporterTool(root + '/unverified', {}, root), /2\.3\.2/);
  const model = 'opencode-go/minimax-m3';
  assert.equal((await planReport(host, { ...opts, model })).model, model);
  await assert.rejects(planReport(host, { ...opts, model, effort: 'unknown' }), /unknown value|constraint-mismatch/);
  await assert.rejects(planReport(host, { ...opts, strategy: 'balanced' }), /Remove strategy/);
  assert.equal(
    (await planReport(host, { ...opts, model: 'fixture/local', prefer: 'speed' })).decision.chosen.model,
    'fixture/local',
  );
});

test('OpenCode correlates the acknowledged user message, not the last idle reply', async (t) => {
  const { bind, ask } = fixture('opencode');
  let rows = [{ type: 'idle' }],
    posts = 0,
    offset = 0;
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + offset);
  const modelSelection = { providerID: 'fixture', id: 'local' };
  const server = createServer(async (req, res) => {
    let data =
      req.url === '/api/session/' + nativeId
        ? { id: nativeId, model: { ...modelSelection, variant: 'default' } }
        : rows;
    if (req.method === 'POST') {
      assert.equal(req.url, '/api/session/' + nativeId + '/prompt');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { text } = JSON.parse(raw);
      posts++;
      if (text === 'redirect') {
        res.writeHead(307, { Location: req.url }).end();
        return;
      }
      if (text === 'timeout') offset = 181000;
      const id = text === 'replay' ? 'question-2' : 'question-' + posts;
      data = { id, type: 'user', sessionID: text === 'foreign' ? 'another' : nativeId, payload: { text } };
      const turn = (id, text, reply) => [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', content: [{ type: 'text', text: reply }] },
        { type: 'user', id, text },
      ];
      rows =
        posts < 3 ? turn(id, text, 'LATE') : [...turn('question-2', 'timeout', 'LATE'), ...turn(id, text, 'current')];
    }
    res.end(JSON.stringify({ data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const record = {
    url,
    modelSelection,
    password: 'fixture',
    holderPid: process.pid,
    holderProcess: processIdentity(process.pid),
  };
  const evidence = { kind: 'opencode-session-api', method: 'session/create', endpoint: url };
  bind(evidence, record);
  await assert.rejects(ask('foreign'), /acknowledge/);
  await assert.rejects(ask('timeout'), /timed out/);
  await assert.rejects(ask('replay'), /acknowledge/);
  assert.deepEqual(await ask('next'), { threadId: nativeId, turnId: 'question-4', text: 'current' });
  await assert.rejects(ask('redirect'), /acknowledge/);
  for (const patch of [{ launchId: 'next' }, { nativeMcpPending: true }, { holderPid: 1 }, { holderProcess: null }]) {
    bind(evidence, { ...record, ...patch });
    await assert.rejects(ask('refused'), /unproved/);
  }
  assert.equal(posts, 5);
});

test('Claude requires the injected user message and a completed descendant in its own transcript', async (t) => {
  const { task, bind, ask } = fixture('claude');
  const transcript = root + '/' + nativeId + '.jsonl',
    socket = makeSockPath('a2s-')('report');
  writeFileSync(transcript, '');
  bind({ kind: 'native-session-start', source: 'startup', transcript });
  writeWake(home, task, 'reporter', { session: nativeId, socket });
  const server = net.createServer((client) => {
    let raw = '';
    client.on('data', (chunk) => (raw += chunk));
    client.on('end', () => {
      const [, request] = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const body = request.message.content;
      assert.match(body, /^\[report question [a-f0-9-]+\]\n(good|foreign)$/);
      const append = (event) => appendFileSync(transcript, JSON.stringify({ sessionId: nativeId, ...event }) + '\n');
      append({ type: 'user', uuid: request.msg_id, message: { content: body } });
      append({
        type: 'assistant',
        uuid: 'answer',
        parentUuid: body.endsWith('good') ? request.msg_id : 'old',
        message: { stop_reason: 'end_turn', content: 'confirmed' },
      });
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => server.close());
  assert.equal((await ask('good')).text, 'confirmed');
  await assert.rejects(ask('foreign'), /ancestry/);
});

test('Cursor cannot inject a question with unproved project isolation', async () => {
  const { ask } = fixture('cursor');
  await assert.rejects(ask('refused'), /ADR-024/);
});

test('Cursor transcript requires the exact user query and successful turn end', () => {
  const event = (role, text) => ({ role, message: { content: [{ type: 'text', text }] } });
  const end = { type: 'turn_ended', status: 'success' };
  const rows = [
    event('assistant', 'old'),
    end,
    event('user', '<user_query>\ncurrent\n</user_query>'),
    event('assistant', 'new'),
  ];
  const answer = (...tail) => transcriptAnswer([...rows, ...tail], 'current', nativeId, false);
  assert.equal(answer(), null);
  assert.equal(answer(end), 'new');
  assert.throws(() => answer({ ...end, status: 'error' }), /failed/);
  assert.throws(() => answer(event('user', 'different'), end), /overlapping/);
});
