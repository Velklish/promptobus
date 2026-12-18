import './home.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { stubCommand } from './sandbox.mjs';

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-promptobus-mcp-'));
const ROOT = realpathSync(SB);
const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'promptobus.js');
const HOME = path.join(ROOT, '.promptobus');
const HOME_ALIAS_ROOT = path.join(ROOT, 'workspace-alias');
symlinkSync(ROOT, HOME_ALIAS_ROOT, process.platform === 'win32' ? 'junction' : 'dir');
const HOME_ALIAS = path.join(HOME_ALIAS_ROOT, '.promptobus');
const TASK = 't20260813-090000';
const WRONG_ROOT = path.join(ROOT, 'other-workspace');
const WRONG_HOME = path.join(WRONG_ROOT, '.promptobus');
const MCP_CHILD_GENERIC_NAMES = [
  'HOME',
  'LOGNAME',
  'PATH',
  'PWD',
  'SHELL',
  'SHLVL',
  'TERM',
  'TMPDIR',
  'USER',
  '_',
  '__CF_USER_TEXT_ENCODING',
];
const MCP_CHILD_BASE_ENV = Object.fromEntries(
  MCP_CHILD_GENERIC_NAMES.map((name) => [
    name,
    name === 'HOME' || name === 'PWD' || name === 'TMPDIR' ? ROOT : String(process.env[name] ?? ''),
  ]),
);
const HARNESS_IDENTITY_NAMES = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID'];

for (const root of [SB, WRONG_ROOT]) {
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'AGENTS.md'), '# workspace\n');
  writeFileSync(
    path.join(root, 'promptobus.json'),
    `${JSON.stringify({
      commandName: 'promptobus',
      tools: ['claude'],
    })}\n`,
  );
}

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);

const { MECHANISM_VERSION_FIELD } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);

const SUITE_ORCHESTRATOR = 'mcp-suite-orchestrator';
const SUITE_WORKER = 'mcp-suite-worker';
store.createTask(HOME, { id: TASK, title: 'the OrderCreated event in two services', owner: SUITE_ORCHESTRATOR });
store.createTask(WRONG_HOME, { id: TASK, title: 'another task with the same id' });

const joinWorker = (home, id) =>
  store.upsertParticipant(
    home,
    id,
    store.participantRecord('worker:orders-api', { harness: 'claude', repo: 'orders-api', sessionId: SUITE_WORKER }),
  );
joinWorker(HOME, TASK);
joinWorker(WRONG_HOME, TASK);
const { PROMPTOBUS_TOOLS, PROTOCOL_VERSIONS } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'contract.js')).href
);
const { blockedParticipants } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
const canonicalPromptobus = {
  command: process.execPath,
  args: [BIN, 'mcp'],
  env: { PROMPTOBUS_HOME: HOME },
};

const strays = [];
const children = new Set();
after(async () => {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise((resolve) => {
          child.once('close', resolve);
          child.kill();
        }),
    ),
  );
  rmSync(SB, { recursive: true, force: true });
});

function startServer(role, { config = null, cwd = SB, task = TASK, baseEnv = process.env, env = {} } = {}) {
  const named = HARNESS_IDENTITY_NAMES.some((name) => Object.hasOwn(env, name) || String(baseEnv[name] ?? '').trim());
  const pointed = ['PROMPTOBUS_CODEX_SESSION', 'PROMPTOBUS_CURSOR_SESSION'].some((name) => Object.hasOwn(env, name));
  const sessionDefault =
    role === 'orchestrator' && !named
      ? { CLAUDE_CODE_SESSION_ID: SUITE_ORCHESTRATOR }
      : role === 'worker:orders-api' && !named && !pointed && baseEnv === process.env
        ? { CLAUDE_CODE_SESSION_ID: SUITE_WORKER }
        : {};
  const child = spawn(config?.command ?? process.execPath, config?.args ?? [BIN, 'mcp'], {
    cwd,
    env: {
      ...baseEnv,
      ...(config?.env ?? {}),
      PROMPTOBUS_ROLE: role,
      PROMPTOBUS_TASK: task,
      ...(config ? {} : { PROMPTOBUS_HOME: HOME }),
      ...sessionDefault,

      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  const pending = new Map();
  const unsolicited = [];

  const arrived = [];
  let stderr = '';
  let buf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        strays.push({ role, line });
        continue;
      }
      arrived.push(msg.id);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      } else unsolicited.push(msg);
    }
  });
  let seq = 0;

  const request = (method, params) => {
    const id = (seq += 1);
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 20000);
      pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
    return { line: JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', answer };
  };
  const call = (method, params) => {
    const { line, answer } = request(method, params);
    child.stdin.write(line);
    return answer;
  };

  // A single write forces the server to parse the entire pipeline in one tick.

  const batch = (reqs) => {
    const made = reqs.map((r) => request(r.method, r.params));
    child.stdin.write(made.map((m) => m.line).join(''));
    return made.map((m) => m.answer);
  };
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');

  const raw = (line) => child.stdin.write(line);
  const stop = () => {
    child.stdin.end();
    child.kill();
  };
  const tool = (name, args = {}) => call('tools/call', { name, arguments: args });
  return { call, tool, batch, notify, raw, stop, unsolicited, arrived, stderr: () => stderr };
}

const text = (res) => res.result?.content?.map((c) => c.text).join('\n') ?? '';
const boot = async (srv) => {
  await srv.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  srv.notify('notifications/initialized');
  return srv;
};

const OWNER = 'owner-1111-2222';
const orch = startServer('orchestrator', { config: canonicalPromptobus, cwd: WRONG_ROOT });
const worker = startServer('worker:orders-api');

test('initialize negotiates the advertised protocol and tool surface', async () => {
  assert.equal(
    canonicalPromptobus?.env?.PROMPTOBUS_HOME,
    HOME,
    'canonical MCP config pins an absolute PROMPTOBUS_HOME',
  );

  const aliasIdentity = store.resolveIdentity(
    {
      PROMPTOBUS_ROLE: 'orchestrator',
      PROMPTOBUS_TASK: TASK,
      PROMPTOBUS_HOME: HOME_ALIAS,
    },
    WRONG_ROOT,
    { host: hostOf(WRONG_ROOT) },
  );
  assert.ok(
    HOME_ALIAS !== HOME && realpathSync(HOME_ALIAS) === HOME && aliasIdentity.home === HOME,
    'identity: a symlink alias of PROMPTOBUS_HOME resolves to the same physical form' +
      ' — ' +
      `${HOME_ALIAS} -> ${realpathSync(HOME_ALIAS)}; identity ${aliasIdentity.home}`,
  );

  const init = await orch.call('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1' },
  });
  assert.equal(
    init.result?.protocolVersion,
    '2025-03-26',
    'initialize: the protocol version comes from the client request, since the server supports it',
  );

  const future = startServer('orchestrator');
  const initFuture = await future.call('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
  assert.equal(
    initFuture.result?.protocolVersion,
    PROTOCOL_VERSIONS[0],
    'an unfamiliar protocol version is not echoed back — the server names its own',
  );

  future.stop();
  assert.ok(
    init.result?.serverInfo?.name === 'promptobus' && !!init.result?.capabilities?.tools,
    'initialize: the server announced itself and its tools',
  );

  orch.notify('notifications/initialized');
  await boot(worker);

  const ping = await orch.call('ping', {});
  assert.ok(ping.result && Object.keys(ping.result).length === 0, 'ping: empty result');

  const tools = await orch.call('tools/list', {});
  const names = (tools.result?.tools ?? []).map((t) => t.name).sort();
  assert.equal(
    names.join(','),
    [...PROMPTOBUS_TOOLS].sort().join(','),
    'tools/list: the server announces exactly the set from contract.js' +
      ' — ' +
      `${names.join(',')} vs ${[...PROMPTOBUS_TOOLS].sort().join(',')}`,
  );
  assert.ok(
    (tools.result?.tools ?? []).every((t) => t.description && t.inputSchema?.type === 'object'),
    'tools/list: every tool has a description and an input schema',
  );

  const sendSchema = tools.result.tools.find((t) => t.name === 'promptobus_send').inputSchema;
  assert.ok(
    sendSchema.required.join(',') === 'to,type,body' &&
      sendSchema.properties.type.enum.join(',') === store.MESSAGE_TYPES.join(','),
    'tools/list: send requires to/type/body and knows the protocol types',
  );

  const unknown = await orch.call('resources/list', {});
  assert.equal(unknown.error?.code, -32601, 'unknown method → JSON-RPC error -32601');
});

test('cross-process mail stays in the configured workspace despite a foreign cwd', async () => {
  const empty = await worker.tool('promptobus_mailbox');
  assert.ok(
    text(empty).startsWith('empty') &&
      text(empty).includes(`PROMPTOBUS_HOME=${HOME}`) &&
      text(empty).includes(`task=${TASK}`) &&
      text(empty).includes('address=worker:orders-api'),
    'inbox: an empty mailbox names the home, task, and address',
  );

  const sent = await orch.tool('promptobus_send', {
    to: 'worker:orders-api',
    type: 'task',
    body: 'Add a source field to the OrderCreated event',
  });

  const got = await worker.tool('promptobus_mailbox');
  assert.ok(
    text(got).includes('task from orchestrator') && text(got).includes('a source field'),
    `inbox: the orchestrator's message reached the worker`,
  );
  assert.ok(
    text(got).includes('### task from the orchestrator · address orchestrator · '),
    'the orchestrator has no session name — the header names it by the plain word',
  );

  const again = await worker.tool('promptobus_mailbox');
  assert.ok(text(again).startsWith('empty'), 'inbox: a message already read is not delivered again');

  await orch.tool('promptobus_send', { to: 'worker:orders-api', type: 'task', body: 'as the only channel' });
  const onlyChannel = await worker.tool('promptobus_mailbox');
  const onlyId = /^message (\S+) · /m.exec(text(onlyChannel))?.[1];
  const onlyBody = await worker.tool('promptobus_mailbox', { message: onlyId });
  assert.ok(
    !!onlyId && text(onlyBody).includes('as the only channel'),
    'mailbox is the only channel there is, and it delivered the body by the id its header named' +
      ' — ' +
      `${text(onlyChannel)} · ${text(onlyBody)}`,
  );

  await worker.tool('promptobus_task');
  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'no hint needed here' });
  await orch.tool('promptobus_mailbox');

  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'first unread' });
  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'result', body: 'second unread' });
  assert.ok(
    store.countInbox(HOME, TASK, 'orchestrator') === 2 && store.countInbox(WRONG_HOME, TASK, 'orchestrator') === 0,
    'the messages landed in HOME, not the workspace the server was started from',
  );

  const sameInbox = await orch.tool('promptobus_mailbox');
  const sameHead = text(sameInbox).split('\n')[0];
  assert.ok(
    sameHead.startsWith('messages 2: status from worker:orders-api, result from worker:orders-api ·'),
    'the first line of a live response names the sender and both types' + ' — ' + sameHead,
  );
  assert.ok(
    sameHead.includes(`PROMPTOBUS_HOME=${HOME}`) &&
      sameHead.includes('address=orchestrator') &&
      sameHead.includes(TASK),
    'the machine-readable tail of the first line is preserved in full' + ' — ' + sameHead,
  );
  assert.match(
    text(sent),
    /^sent task → orders-api · address worker:orders-api/,
    'the send response starts with what went where and to whom',
  );
  assert.ok(
    text(sameInbox).includes('messages 2:') &&
      text(sameInbox).includes('first unread') &&
      text(sameInbox).includes('second unread') &&
      text(sameInbox).includes(`PROMPTOBUS_HOME=${HOME}`) &&
      store.countInbox(HOME, TASK, 'orchestrator') === 0 &&
      store.countInbox(WRONG_HOME, TASK, 'orchestrator') === 0,
    'the MCP inbox for the same identity delivers the same two messages',
  );

  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'result', body: 'Done: contract.cs, publisher.cs' });
  const delivered = await orch.tool('promptobus_mailbox');
  assert.ok(
    text(delivered).includes('result from worker:orders-api') && text(delivered).includes('contract.cs'),
    'mailbox: what came from the worker is listed by sender, type and first line',
  );

  const emptyBox = await orch.tool('promptobus_mailbox');
  assert.ok(
    text(emptyBox).startsWith('empty') && text(emptyBox).includes(`PROMPTOBUS_HOME=${HOME}`),
    'mailbox: empty — with identity, not an error',
  );
});

test('headers, bodies and postcards have distinct read effects', async () => {
  const { guardVerdict } = await import(pathToFileURL(path.join(here, '..', 'lib', 'guard.js')).href);
  const { renderNotification: claudePostcard } = await import(
    pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href
  );
  const TWO_LINES = 'Short task: first line\nsecond line, only in the body';
  await orch.tool('promptobus_send', { to: 'worker:orders-api', type: 'task', body: TWO_LINES });
  const pending = store.glanceInbox(HOME, TASK, 'worker:orders-api').find((m) => m.body === TWO_LINES);
  const card = claudePostcard({
    kind: 'unread',
    task: TASK,
    address: 'worker:orders-api',
    unread: 1,
    messages: [
      { id: pending?.id, type: 'task', from: 'orchestrator', ts: pending?.ts, body: TWO_LINES, artifact: null },
    ],
  });
  assert.ok(
    card.includes(
      `— task from orchestrator · ${pending?.ts}: text ${TWO_LINES.length} characters — fetch the mailbox`,
    ) && !card.includes('first line'),
    'postcard: a short message rides as its stub — sender, type and size — never its text' + ' — ' + card,
  );

  const early = await worker.tool('promptobus_mailbox', { message: pending?.id });
  const toldByTask = await worker.tool('promptobus_task');
  const verdictBefore = guardVerdict(HOME, TASK, 'worker:orders-api', null);
  assert.ok(
    early.result?.isError === true &&
      store.countInbox(HOME, TASK, 'worker:orders-api') === 1 &&
      verdictBefore?.key === 'mailbox:1' &&
      text(toldByTask).includes('your mailbox: unread 1'),
    'read marks: after the postcard alone a body asked by id is refused, and the participant is still told it has unread mail',
  );

  const heads = await worker.tool('promptobus_mailbox');
  const verdictAfter = guardVerdict(HOME, TASK, 'worker:orders-api', null);
  assert.ok(
    text(heads).includes(`message ${pending?.id} · ${TWO_LINES.length} characters: Short task: first line`) &&
      !text(heads).includes('only in the body') &&
      store.countInbox(HOME, TASK, 'worker:orders-api') === 0 &&
      !String(verdictAfter?.key ?? '').startsWith('mailbox:'),
    'read marks: the mailbox header read marks it read, and the header carries only the first line' +
      ' — ' +
      `${text(heads)} · ${JSON.stringify(verdictAfter)}`,
  );

  const opened = await worker.tool('promptobus_mailbox', { message: pending?.id });
  assert.ok(
    opened.result?.isError !== true &&
      text(opened).includes(TWO_LINES) &&
      store.countInbox(HOME, TASK, 'worker:orders-api') === 0,
    'body by id: after the header read the whole body comes back, and it marks nothing',
  );

  const foreignRead = store.history(HOME, { task: TASK, participant: 'orchestrator', all: true }).entries[0]?.message
    .id;
  const climbed = await worker.call('tools/call', {
    name: 'promptobus_mailbox',
    arguments: { message: `../orchestrator/${foreignRead}` },
  });
  const nul = await worker.tool('promptobus_mailbox', { message: 'a\u0000b' });
  assert.ok(
    !!foreignRead &&
      climbed.result?.isError === true &&
      /no message/.test(text(climbed)) &&
      nul.result?.isError === true &&
      /no message/.test(text(nul)) &&
      !/ERR_INVALID_ARG_VALUE/.test(text(nul)),
    'body by id: an id that is not a bare name reads no file outside the address history' +
      ' — ' +
      `${text(climbed)} · ${text(nul)}`,
  );

  const cutFile = path.join(store.historyDir(HOME, TASK, 'worker:orders-api'), `${pending?.id}.json`);
  const cutWhole = readFileSync(cutFile, 'utf8');
  writeFileSync(cutFile, cutWhole.slice(0, Math.floor(cutWhole.length / 2)));
  const cut = await worker.tool('promptobus_mailbox', { message: pending?.id });
  writeFileSync(cutFile, cutWhole);
  assert.ok(
    cut.result?.isError === true &&
      text(cut).includes(`history record ${pending?.id} of worker:orders-api does not read`) &&
      !/SyntaxError|Unexpected end/.test(text(cut)),
    'body by id: a truncated history record is refused by the bus, naming the record',
  );
});

test('invalid calls preserve mailbox ownership and delivery state', async (t) => {
  const wrongKeyFile = path.join(ROOT, 'attached-record.json');
  writeFileSync(wrongKeyFile, '{"schemaVersion":1}\n');
  const inboxBeforeRefusals = store.countInbox(HOME, TASK, 'worker:orders-api');
  const artifact = { to: 'worker:orders-api', type: 'artifact', body: 'gate record attached' };
  for (const [reason, name, args, pattern] of [
    ['unknown type', 'promptobus_send', { to: 'worker:orders-api', type: 'gossip', body: 'text' }, /protocol/i],
    ['unknown address', 'promptobus_send', { to: 'boss', type: 'task', body: 'text' }],
    ['unknown tool', 'a2a_teleport', {}, /a2a_teleport/],
    ['missing file', 'promptobus_send', artifact, /artifactPath/],
    ['misspelt file', 'promptobus_send', { ...artifact, artifactName: wrongKeyFile }, /artifactName/],
    [
      'undeclared key on valid status',
      'promptobus_send',
      {
        to: 'worker:orders-api',
        type: 'status',
        body: 'a key with a typo, everything else lawful',
        artifactName: wrongKeyFile,
      },
      /artifactName/,
    ],
  ]) {
    await t.test(reason, async () => {
      const reply = await orch.tool(name, args);
      assert.equal(reply.result?.isError, true);
      if (pattern) assert.match(text(reply), pattern);
      assert.equal(store.countInbox(HOME, TASK, 'worker:orders-api'), inboxBeforeRefusals);
    });
  }
  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'must not be read through a typo' });
  const unreadBeforeClaim = store.countInbox(HOME, TASK, 'orchestrator');
  const misspeltClaim = await orch.tool('promptobus_mailbox', { claimed: true });
  assert.ok(
    misspeltClaim.result?.isError === true &&
      /claimed/.test(text(misspeltClaim)) &&
      unreadBeforeClaim === 1 &&
      store.countInbox(HOME, TASK, 'orchestrator') === unreadBeforeClaim,
    'mailbox: an undeclared key is refused there too, and the refusal takes nothing',
  );

  await orch.tool('promptobus_mailbox');
  assert.equal(
    store.countInbox(HOME, TASK, 'worker:orders-api'),
    inboxBeforeRefusals,
    'send: neither refusal delivered anything — the mailbox is where it was',
  );

  const stillAlive = await orch.tool('promptobus_task');
  assert.ok(
    text(stillAlive).includes(TASK) &&
      text(stillAlive).includes('orchestrator') &&
      text(stillAlive).includes('the OrderCreated event'),
    'task: task composition after errors',
  );
  assert.ok(
    orch.unsolicited.length === 0 && worker.unsolicited.length === 0 && orch.stderr() === '' && worker.stderr() === '',
    'server: nothing stray in stdout, quiet on stderr — for both connections',
  );
});

test('unread count follows delivery and consumption', async () => {
  const quietSend = await orch.tool('promptobus_send', {
    to: 'worker:orders-api',
    type: 'task',
    body: 'the orchestrator mailbox is empty',
  });
  assert.ok(
    !/your mailbox/.test(text(quietSend)),
    'send does not name an empty own mailbox — an "always" line stops being readable',
  );

  const quietTask = await orch.tool('promptobus_task');
  assert.ok(!/your mailbox/.test(text(quietTask)), 'task does not name an empty own mailbox');

  await worker.tool('promptobus_mailbox');
  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'sitting and waiting' });
  const loudSend = await orch.tool('promptobus_send', {
    to: 'worker:orders-api',
    type: 'task',
    body: 'and the mailbox has unread mail',
  });
  assert.ok(
    /your mailbox: unread 1 — fetch it with the promptobus_mailbox tool/.test(loudSend.result ? text(loudSend) : ''),
    `send names its own mailbox's unread count and the route to it`,
  );

  const loudTask = await orch.tool('promptobus_task');
  assert.ok(
    /your mailbox: unread 1/.test(text(loudTask)) && /^- orchestrator .*unread 1$/m.test(text(loudTask)),
    'task keeps its own mailbox separate from participant counters',
  );
  assert.ok(
    text(loudTask).indexOf('your mailbox:') < text(loudTask).indexOf('participants:'),
    'the own mailbox is named in the header, before the participant list',
  );

  const afterInbox = await orch.tool('promptobus_mailbox');
  assert.ok(
    !/your mailbox/.test(text(afterInbox)) && text(afterInbox).includes('sitting and waiting'),
    'inbox does not print the counter — it just fetched the messages',
  );
});

test('explicit task selection requires identity in the destination', async (t) => {
  const SECOND = 'revyu-t20260813-100000';
  store.createTask(HOME, {
    id: SECOND,
    title: 'review of demo_team/orders-api',
    slug: 'revyu',
    stamp: 't20260813-100000',
  });
  store.upsertParticipant(
    HOME,
    SECOND,
    store.participantRecord('approver:orders-api', { harness: 'claude', sessionId: 'approver-second-session' }),
  );

  const declared = await worker.tool('promptobus_mailbox');
  assert.ok(
    text(declared).includes(`task=${TASK}`),
    `backward compatibility: without an argument, the session's declared task is used`,
  );

  const loose = startServer('orchestrator', { task: '' });
  await boot(loose);

  const ambiguous = await loose.tool('promptobus_task');
  assert.ok(
    ambiguous.result?.isError === true && text(ambiguous).includes(SECOND) && text(ambiguous).includes(TASK),
    'several active tasks with no argument — a refusal with a list, not a random pick',
  );

  const picked = await loose.tool('promptobus_task', { task: SECOND });
  assert.ok(
    text(picked).includes(`task ${SECOND}`) && text(picked).includes('review of demo_team/orders-api'),
    'task: the task argument picks a task when several are active',
  );

  const publishCodexPointer = (file, task, threadId) =>
    writeFileSync(file, JSON.stringify({ home: HOME_ALIAS, task, address: 'worker:orders-api', threadId }) + '\n');
  const codexMcpRecord = path.join(ROOT, 'codex-mcp-session.json');
  publishCodexPointer(codexMcpRecord, TASK, null);
  assert.ok(
    Object.keys(MCP_CHILD_BASE_ENV).sort().join(',') === [...MCP_CHILD_GENERIC_NAMES].sort().join(',') &&
      HARNESS_IDENTITY_NAMES.every((name) => !(name in MCP_CHILD_BASE_ENV)),
    'the measured MCP child base has eleven generic names and no harness identity',
  );

  const question = (server, body) =>
    server.tool('promptobus_send', { to: 'approver:orders-api', type: 'question', body, task: SECOND });
  const directCrossTask = startServer('worker:orders-api', {
    baseEnv: MCP_CHILD_BASE_ENV,
    env: { PROMPTOBUS_HOME: HOME_ALIAS, PROMPTOBUS_CODEX_SESSION: codexMcpRecord, PROMPTOBUS_WARDEN: 'off' },
  });
  await boot(directCrossTask);

  publishCodexPointer(codexMcpRecord, TASK, 'direct-worker-session');
  const sourceWorker = store.participantOf(store.readTask(HOME, TASK), 'worker:orders-api');
  store.upsertParticipant(HOME, TASK, {
    ...sourceWorker,
    metadata: { ...sourceWorker.metadata, session: 'direct-worker', sessionId: null, sessionRecord: codexMcpRecord },
  });

  const unknownDirectCrossTask = await question(directCrossTask, 'foreign direct');
  assert.ok(
    unknownDirectCrossTask.result?.isError === true &&
      /no participant of it is bound to session direct-worker-session/.test(text(unknownDirectCrossTask)) &&
      store.participantOf(store.readTask(HOME, SECOND), 'worker:orders-api') === null,
    'send: an explicit foreign task cannot auto-register a sender for direct worker↔approver traffic',
  );

  store.upsertParticipant(
    HOME,
    SECOND,
    store.participantRecord('worker:orders-api', {
      harness: 'claude',
      sessionId: SUITE_WORKER,
      dismissed: new Date().toISOString(),
    }),
  );
  const sentSecond = await worker.tool('promptobus_send', {
    to: 'orchestrator',
    type: 'status',
    body: 'a report on the second task',
    task: SECOND,
  });
  assert.ok(
    /sent status/.test(text(sentSecond)) &&
      store.countInbox(HOME, SECOND, 'orchestrator') === 1 &&
      store.countInbox(HOME, TASK, 'orchestrator') === 0,
    'send: the task argument overrides the declared session — the message went to the named task',
  );
  assert.equal(
    (
      blockedParticipants(HOME, SECOND, store.readTask(HOME, SECOND).participants, {
        'worker:orders-api': { state: 'gone', busy: false, stall: null, id: null },
      }) ?? []
    ).length,
    0,
    'a guest dismissed from monitoring does not appear in the stall report',
  );

  store.upsertParticipant(
    HOME,
    SECOND,
    store.participantRecord('worker:orders-api', { harness: 'claude', sessionId: 'other-worker-session' }),
  );
  const borrowedDirectCrossTask = await question(directCrossTask, 'borrowed direct');
  assert.ok(
    borrowedDirectCrossTask.result?.isError === true &&
      /held by session other-worker-session/.test(text(borrowedDirectCrossTask)) &&
      store.countInbox(HOME, SECOND, 'approver:orders-api') === 0,
    'send: a matching foreign-task address held by another session cannot be borrowed',
  );

  store.upsertParticipant(
    HOME,
    SECOND,
    store.participantRecord('worker:orders-api', { harness: 'claude', sessionId: 'direct-worker-session' }),
  );
  const heldDirectCrossTask = await question(directCrossTask, 'held direct');
  assert.ok(
    heldDirectCrossTask.result?.isError !== true &&
      /sent question/.test(text(heldDirectCrossTask)) &&
      store.countInbox(HOME, SECOND, 'approver:orders-api') === 1,
    'a symlink-spelled Codex home proves the same physical held address',
  );

  directCrossTask.stop();
  store.upsertParticipant(HOME, TASK, sourceWorker);

  await t.test('Codex pointer remains valid through participant and driver publication', async () => {
    const POINTER_DIRECT_TASK = 'pointer-direct-t20260926-235800';
    store.createTask(HOME, { id: POINTER_DIRECT_TASK, title: 'direct pointer binding' });
    const pointerDirectRecord = path.join(ROOT, 'pointer-direct-session.json');
    publishCodexPointer(pointerDirectRecord, POINTER_DIRECT_TASK, null);
    store.upsertParticipant(
      HOME,
      POINTER_DIRECT_TASK,
      store.participantRecord('worker:orders-api', {
        session: null,
        sessionId: null,
        sessionRecord: pointerDirectRecord,
      }),
    );
    store.upsertParticipant(
      HOME,
      POINTER_DIRECT_TASK,
      store.participantRecord('approver:orders-api', { harness: 'claude', sessionId: 'direct-pointer-approver' }),
    );
    const pointerDirect = startServer('worker:orders-api', {
      task: POINTER_DIRECT_TASK,
      baseEnv: MCP_CHILD_BASE_ENV,
      env: { PROMPTOBUS_HOME: HOME_ALIAS, PROMPTOBUS_CODEX_SESSION: pointerDirectRecord, PROMPTOBUS_WARDEN: 'off' },
    });
    await boot(pointerDirect);
    async function deliverQuestion(body) {
      const before = store.countInbox(HOME, POINTER_DIRECT_TASK, 'approver:orders-api');
      const reply = await pointerDirect.tool('promptobus_send', {
        to: 'approver:orders-api',
        type: 'question',
        body,
        task: POINTER_DIRECT_TASK,
      });
      assert.notEqual(reply.result?.isError, true, body);
      assert.match(text(reply), /sent question/, body);
      assert.equal(store.countInbox(HOME, POINTER_DIRECT_TASK, 'approver:orders-api'), before + 1, body);
    }
    await deliverQuestion('pointer before id');
    const pointerWorker = store.participantOf(store.readTask(HOME, POINTER_DIRECT_TASK), 'worker:orders-api');
    store.upsertParticipant(HOME, POINTER_DIRECT_TASK, {
      ...pointerWorker,
      metadata: { ...pointerWorker.metadata, session: 'direct-pointer', sessionId: 'direct-pointer-thread' },
    });

    await deliverQuestion('pointer after id');
    publishCodexPointer(pointerDirectRecord, POINTER_DIRECT_TASK, 'direct-pointer-thread');
    await deliverQuestion('id after pointer');
    pointerDirect.stop();
    store.closeTask(HOME, POINTER_DIRECT_TASK);
  });
  const noProof = async (label, env) => {
    const peer = await boot(
      startServer('worker:orders-api', { baseEnv: MCP_CHILD_BASE_ENV, env: { ...env, PROMPTOBUS_WARDEN: 'off' } }),
    );
    const reply = await question(peer, label);
    peer.stop();
    assert.equal(reply.result?.isError, true, label);
    assert.match(text(reply), /calling harness supplied no session identity/, label);
  };
  await noProof('no proof', {});
  await t.test('conflicting session claims name both variables', async () => {
    const contestedDirect = startServer('worker:orders-api', {
      baseEnv: MCP_CHILD_BASE_ENV,
      env: {
        CLAUDE_CODE_SESSION_ID: 'parent-session',
        CODEX_THREAD_ID: 'own-thread',
        PROMPTOBUS_WARDEN: 'off',
      },
    });
    await boot(contestedDirect);
    const contestedRefusal = await question(contestedDirect, 'two claimants');
    assert.ok(
      contestedRefusal.result?.isError === true &&
        /CLAUDE_CODE_SESSION_ID/.test(text(contestedRefusal)) &&
        /CODEX_THREAD_ID/.test(text(contestedRefusal)) &&
        !/calling harness supplied no session identity/.test(text(contestedRefusal)),
      'two identity variables at once are not reported as none — the refusal names both',
    );
    assert.match(text(contestedRefusal), /removing it answers/, 'and it says what to remove, not what to add');

    contestedDirect.stop();

    const contestedOrch = startServer('orchestrator', {
      task: SECOND,
      baseEnv: MCP_CHILD_BASE_ENV,
      env: { CLAUDE_CODE_SESSION_ID: 'parent-session', CODEX_THREAD_ID: 'own-thread', PROMPTOBUS_WARDEN: 'off' },
    });
    await boot(contestedOrch);
    const contestedTail = await contestedOrch.tool('promptobus_task');
    assert.ok(
      /CLAUDE_CODE_SESSION_ID/.test(text(contestedTail)) &&
        /CODEX_THREAD_ID/.test(text(contestedTail)) &&
        /hands a copy; the originals stay in the mailbox/.test(text(contestedTail)) &&
        !/carries no session identity/.test(text(contestedTail)) &&
        /Clear the environment down to one identity variable/.test(text(contestedTail)),
      'the unread tail for two identity variables names both too, and is not called none',
    );

    contestedOrch.stop();
  });
  await noProof('relative proof', { PROMPTOBUS_CODEX_SESSION: path.basename(codexMcpRecord) });
  for (const [label, record] of [
    ['home', { home: WRONG_HOME, task: TASK, address: 'worker:orders-api', chatId: null }],
    ['task', { home: HOME, task: SECOND, address: 'worker:orders-api', chatId: null }],
    ['address', { home: HOME, task: TASK, address: 'worker:other', chatId: null }],
  ]) {
    const file = path.join(ROOT, `cursor-mcp-wrong-${label}.json`);
    writeFileSync(file, `${JSON.stringify(record)}\n`);
    await noProof(`wrong ${label}`, { PROMPTOBUS_CURSOR_SESSION: file });
  }
  await t.test('Cursor session record proves an existing held address', async () => {
    const cursorMcpRecord = path.join(ROOT, 'cursor-mcp-session.json');
    writeFileSync(
      cursorMcpRecord,
      `${JSON.stringify({
        home: HOME,
        task: TASK,
        address: 'worker:orders-api',
        chatId: 'cursor-worker-session',
      })}\n`,
    );
    store.upsertParticipant(HOME, TASK, {
      ...sourceWorker,
      harness: 'cursor',
      metadata: { ...sourceWorker.metadata, sessionId: 'cursor-worker-session', sessionRecord: cursorMcpRecord },
    });
    store.upsertParticipant(
      HOME,
      SECOND,
      store.participantRecord('worker:orders-api', { harness: 'cursor', sessionId: 'cursor-worker-session' }),
    );
    const cursorDirect = startServer('worker:orders-api', {
      baseEnv: MCP_CHILD_BASE_ENV,
      env: { PROMPTOBUS_CURSOR_SESSION: cursorMcpRecord, PROMPTOBUS_WARDEN: 'off' },
    });
    await boot(cursorDirect);
    const cursorHeldDirect = await question(cursorDirect, 'cursor held direct');
    assert.ok(
      cursorHeldDirect.result?.isError !== true &&
        /sent question/.test(text(cursorHeldDirect)) &&
        store.countInbox(HOME, SECOND, 'approver:orders-api') === 2,
      'a real-shape Cursor MCP child proves its held address through the session record',
    );

    cursorDirect.stop();
    store.upsertParticipant(HOME, TASK, sourceWorker);
  });
  const inboxSecond = await loose.tool('promptobus_mailbox', { task: SECOND });
  assert.ok(
    text(inboxSecond).includes('a report on the second task') && text(inboxSecond).includes(`task=${SECOND}`),
    'inbox: the task argument fetches the mailbox of the named task',
  );

  const emptySecond = await loose.tool('promptobus_mailbox', { task: SECOND });
  assert.ok(
    text(emptySecond).startsWith('empty') && text(emptySecond).includes(`task=${SECOND}`),
    'inbox: an empty mailbox of the named task names that same task',
  );

  const schemas = await loose.call('tools/list', {});
  assert.ok(
    (schemas.result?.tools ?? []).every((t) => t.inputSchema?.properties?.task?.type === 'string'),
    'tools/list: the task argument is declared on all bus tools',
  );

  loose.stop();
  store.closeTask(HOME, SECOND);
});

test('mail and send identify the selected task by title', async () => {
  const picking = startServer('orchestrator', { task: '' });
  await boot(picking);

  const pickedInbox = await picking.tool('promptobus_mailbox');
  assert.ok(
    text(pickedInbox).includes(`task=${TASK} "the OrderCreated event in two services"`),
    'an empty inbox names the task by title, not just by id',
  );

  await worker.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'a message into the picked task' });
  const pickedMsgs = await picking.tool('promptobus_mailbox');
  assert.ok(
    text(pickedMsgs).includes('a message into the picked task') &&
      text(pickedMsgs).includes(`PROMPTOBUS_HOME=${HOME}`) &&
      text(pickedMsgs).includes(`task=${TASK} "the OrderCreated event in two services"`) &&
      text(pickedMsgs).includes('address=orchestrator'),
    'a non-empty mailbox names the home, the task with its title, and the address',
  );

  picking.stop();

  const namedSend = await worker.tool('promptobus_send', {
    to: 'orchestrator',
    type: 'status',
    body: 'checking the sending mailbox',
  });
  assert.ok(
    /sent status → orchestrator · address orchestrator/.test(text(namedSend)) &&
      text(namedSend).includes(`PROMPTOBUS_HOME=${HOME}`) &&
      text(namedSend).includes(`task=${TASK} "the OrderCreated event in two services"`) &&
      text(namedSend).includes('address=worker:orders-api'),
    'send names the mailbox the message landed in',
  );

  store.readInbox(HOME, TASK, 'orchestrator');

  const NAMELESS = 't20260813-110000';
  store.createTask(HOME, { id: NAMELESS });
  assert.equal(
    store.identityLabel(HOME, NAMELESS, 'orchestrator'),
    `PROMPTOBUS_HOME=${HOME} · task=${NAMELESS} · address=orchestrator`,
    'a task with no name prints a single id, without quotes' +
      ' — ' +
      store.identityLabel(HOME, NAMELESS, 'orchestrator'),
  );

  store.closeTask(HOME, NAMELESS);
});

test('mailbox ownership changes only through an authorized claim', async () => {
  const OWNED = 'owned-t20260827-000000';

  const STRANGER = 'stranger-3333-4444';
  store.createTask(HOME, { id: OWNED, title: 'a mailbox with an owner', owner: OWNER });
  assert.equal(
    store.taskOwner(HOME, OWNED),
    OWNER,
    'the owner is recorded on the orchestrator participant when the task is created' +
      ' — ' +
      String(store.taskOwner(HOME, OWNED)),
  );

  const mailboxClient = (id) => boot(startServer('orchestrator', { task: OWNED, env: { CLAUDE_CODE_SESSION_ID: id } }));
  const owns = await mailboxClient(OWNER);
  const alien = await mailboxClient(STRANGER);
  const anon = await mailboxClient('');

  store.upsertParticipant(
    HOME,
    OWNED,
    store.participantRecord('worker:orders-api', { dismissed: new Date().toISOString() }),
  );
  const putOwned = (body) =>
    store.sendMessage(HOME, OWNED, { from: 'worker:orders-api', to: 'orchestrator', type: 'result', body });

  putOwned('the owner original');
  const alienInbox = await alien.tool('promptobus_mailbox');
  assert.ok(
    /FOREIGN MAILBOX/.test(text(alienInbox)) &&
      text(alienInbox).includes(OWNER) &&
      text(alienInbox).includes(STRANGER) &&
      text(alienInbox).includes('the owner original') &&
      /claim/.test(text(alienInbox)),
    'a foreign session gets a copy with a loud header, both ids, and a route',
  );
  assert.equal(
    store.countInbox(HOME, OWNED, 'orchestrator'),
    1,
    `the original stayed in the owner's mailbox` + ' — ' + String(store.countInbox(HOME, OWNED, 'orchestrator')),
  );

  const wakeEnv = (id) => ({
    CLAUDE_CODE_SESSION_ID: id,
    CLAUDE_CODE_MESSAGING_SOCKET: `/tmp/promptobus-mcp-wake-${id}.sock`,
    CLAUDE_CODE_MESSAGING_TOKEN: `tok-${id}`,
  });
  const alienWake = await boot(startServer('orchestrator', { task: OWNED, env: wakeEnv(STRANGER) }));
  await alienWake.tool('promptobus_task');
  assert.equal(
    store.readWake(HOME, OWNED, 'orchestrator'),
    null,
    'a foreign session does not register a contact point',
  );

  const ownerWake = await boot(startServer('orchestrator', { task: OWNED, env: wakeEnv(OWNER) }));
  await ownerWake.tool('promptobus_task');
  assert.equal(
    store.readWake(HOME, OWNED, 'orchestrator')?.socket,
    `/tmp/promptobus-mcp-wake-${OWNER}.sock`,
    `the mailbox's owner does register a contact point`,
  );

  const THIEF = 'thief-5555-6666';
  const anonWake = await boot(
    startServer('orchestrator', {
      task: OWNED,
      env: {
        CLAUDE_CODE_SESSION_ID: '',
        CLAUDE_CODE_MESSAGING_SOCKET: `/tmp/promptobus-mcp-wake-${THIEF}.sock`,
        CLAUDE_CODE_MESSAGING_TOKEN: `tok-${THIEF}`,
      },
    }),
  );
  await anonWake.tool('promptobus_task');
  assert.ok(
    store.readWake(HOME, OWNED, 'orchestrator')?.socket === `/tmp/promptobus-mcp-wake-${OWNER}.sock` &&
      store.readWake(HOME, OWNED, 'orchestrator')?.token === `tok-${OWNER}` &&
      store.readWake(HOME, OWNED, 'orchestrator')?.session === OWNER,
    "a no-identity session does not replace the owner's contact point",
  );

  const CONTESTED = 'contested-7777-8888';
  const contestedWake = await boot(
    startServer('orchestrator', {
      task: OWNED,
      env: {
        CLAUDE_CODE_SESSION_ID: CONTESTED,
        CODEX_THREAD_ID: 'own-thread',
        CLAUDE_CODE_MESSAGING_SOCKET: `/tmp/promptobus-mcp-wake-${CONTESTED}.sock`,
        CLAUDE_CODE_MESSAGING_TOKEN: `tok-${CONTESTED}`,
      },
    }),
  );
  await contestedWake.tool('promptobus_task');
  assert.ok(
    store.readWake(HOME, OWNED, 'orchestrator')?.socket === `/tmp/promptobus-mcp-wake-${OWNER}.sock` &&
      store.readWake(HOME, OWNED, 'orchestrator')?.token === `tok-${OWNER}` &&
      store.readWake(HOME, OWNED, 'orchestrator')?.session === OWNER,
    'a session whose identity is contested does not register a contact point either',
  );

  alienWake.stop();
  ownerWake.stop();
  anonWake.stop();
  contestedWake.stop();
  rmSync(store.wakeFile(HOME, OWNED, 'orchestrator'), { force: true });
  assert.equal(
    store.countInbox(HOME, OWNED, 'orchestrator'),
    1,
    'reading the foreign mailbox did not carry off the original' +
      ' — ' +
      String(store.countInbox(HOME, OWNED, 'orchestrator')),
  );

  const anonInbox = await anon.tool('promptobus_mailbox');
  assert.ok(
    !/FOREIGN MAILBOX/.test(text(anonInbox)) &&
      /carries no session identity/.test(text(anonInbox)) &&
      /A copy is below; the originals stayed in the mailbox/.test(text(anonInbox)) &&
      !/owner's mailbox/.test(text(anonInbox)) &&
      /from the session that owns the task/.test(text(anonInbox)) &&
      text(anonInbox).includes('the owner original') &&
      store.countInbox(HOME, OWNED, 'orchestrator') === 1,
    'no session identity gets a copy and the owner-gate line, and the originals stay',
  );

  store.upsertParticipant(HOME, OWNED, store.participantRecord('worker:orders-api', { repo: 'orders-api' }));

  const anonSend = await anon.tool('promptobus_task');
  assert.ok(
    !/your mailbox: unread \d+ — fetch it with the promptobus_mailbox tool/.test(text(anonSend)) &&
      !/FOREIGN MAILBOX/.test(text(anonSend)) &&
      /unread 1 at the orchestrator: task .* carries no session identity/.test(text(anonSend)) &&
      /hands a copy; the originals stay in the mailbox/.test(text(anonSend)) &&
      /from the session that owns the task/.test(text(anonSend)),
    'no session identity in the unread tail gets the owner-gate line and the copy note, not "fetch it"',
  );

  const namelessWorker = await boot(
    startServer('worker:orders-api', {
      task: OWNED,
      env: { CLAUDE_CODE_SESSION_ID: '' },
    }),
  );
  store.sendMessage(HOME, OWNED, {
    from: 'orchestrator',
    to: 'worker:orders-api',
    type: 'task',
    body: 'its own mailbox without a session',
  });
  const namelessWorkerInbox = await namelessWorker.tool('promptobus_mailbox');
  assert.ok(
    text(namelessWorkerInbox).includes('its own mailbox without a session') &&
      !/carries no session identity/.test(text(namelessWorkerInbox)) &&
      store.countInbox(HOME, OWNED, 'worker:orders-api') === 0,
    'a participant address with no session identity still fetches its own mailbox',
  );

  namelessWorker.stop();

  putOwned('a second original');
  const ownerInbox = await owns.tool('promptobus_mailbox');
  assert.ok(
    !/FOREIGN MAILBOX/.test(text(ownerInbox)) &&
      text(ownerInbox).includes('a second original') &&
      store.countInbox(HOME, OWNED, 'orchestrator') === 0,
    'the owner reads its own mailbox as before — originals get consumed',
  );

  putOwned('for the successor');
  const claimed = await alien.tool('promptobus_mailbox', { claim: true });
  assert.ok(
    /MAILBOX CLAIMED/.test(text(claimed)) &&
      text(claimed).includes(OWNER) &&
      text(claimed).includes(STRANGER) &&
      text(claimed).includes('for the successor') &&
      store.taskOwner(HOME, OWNED) === STRANGER &&
      store.countInbox(HOME, OWNED, 'orchestrator') === 0,
    'claim binds the mailbox to the successor, names the previous owner, and delivers the originals',
  );
  assert.ok(
    store.boundTaskId(HOME, STRANGER) === OWNED &&
      /from now on the task resolves without an argument/.test(text(claimed)),
    'claiming an active task bound the session and promised argument-free resolution',
  );

  const CLOSED_TASK = 'zakrytaya-t20260829-040000';
  store.createTask(HOME, { id: CLOSED_TASK, title: 'a closed run', owner: OWNER });
  store.closeTask(HOME, CLOSED_TASK);
  const claimedClosed = await alien.tool('promptobus_mailbox', { claim: true, task: CLOSED_TASK });
  assert.ok(
    /MAILBOX CLAIMED/.test(text(claimedClosed)) &&
      !/from now on the task resolves without an argument/.test(text(claimedClosed)) &&
      store.boundTaskId(HOME, STRANGER) === OWNED,
    'claiming a closed task succeeds, but does not promise argument-free resolution',
  );

  const CLAIM_WAKE = 'claimwake-t20260904-030000';
  const CLAIM_OLD = 'claim-old-sess';
  const CLAIM_NEW = 'claim-new-sess';
  store.createTask(HOME, { id: CLAIM_WAKE, title: 'claim hands over the socket', owner: CLAIM_OLD });
  store.writeWake(HOME, CLAIM_WAKE, 'orchestrator', {
    socket: '/tmp/promptobus-mcp-wake-old.sock',
    token: 'old',
    session: CLAIM_OLD,
  });
  const heirMcp = await boot(startServer('orchestrator', { task: CLAIM_WAKE, env: wakeEnv(CLAIM_NEW) }));
  const claimedWake = await heirMcp.tool('promptobus_mailbox', { claim: true });
  assert.ok(
    /MAILBOX CLAIMED/.test(text(claimedWake)) &&
      store.readWake(HOME, CLAIM_WAKE, 'orchestrator')?.session === CLAIM_NEW &&
      store.readWake(HOME, CLAIM_WAKE, 'orchestrator')?.socket === `/tmp/promptobus-mcp-wake-${CLAIM_NEW}.sock`,
    'successor: the same claim call rewrites the contact point to the new session',
  );

  heirMcp.stop();

  putOwned('after the claim');
  const afterClaim = await alien.tool('promptobus_mailbox');
  assert.ok(
    !/FOREIGN MAILBOX/.test(text(afterClaim)) && text(afterClaim).includes('after the claim'),
    'after the claim, the successor reads without copies',
  );

  putOwned('no longer yours');
  const wmailboxClient = await owns.tool('promptobus_mailbox');
  assert.ok(
    /FOREIGN MAILBOX/.test(text(wmailboxClient)) && store.countInbox(HOME, OWNED, 'orchestrator') === 1,
    'the former owner itself becomes a stranger after the claim — one mailbox, one owner',
  );

  store.readInbox(HOME, OWNED, 'orchestrator');

  const emptyForeignInbox = await owns.tool('promptobus_mailbox');
  assert.ok(
    text(emptyForeignInbox).startsWith('FOREIGN MAILBOX') && /claim/.test(text(emptyForeignInbox)),
    'an empty foreign mailbox is also named as foreign — with a route to claim',
  );

  putOwned('a counter for a stranger');
  const foreignCount = await owns.tool('promptobus_task');
  assert.ok(
    /FOREIGN MAILBOX: unread 1/.test(text(foreignCount)) &&
      !/your mailbox/.test(text(foreignCount)) &&
      /claim/.test(text(foreignCount)),
    'for a stranger, the counter does not call for inbox — the signal does not work against the gate',
  );

  joinWorker(HOME, OWNED);
  const foreignSend = await owns.tool('promptobus_send', {
    to: 'worker:orders-api',
    type: 'status',
    body: 'a counter in the send reply',
  });
  assert.ok(
    foreignSend.result?.isError === true &&
      /belongs to session stranger-3333-4444/.test(text(foreignSend)) &&
      store.countInbox(HOME, OWNED, 'worker:orders-api') === 0,
    'a former owner cannot send as the orchestrator — the refusal names the session on record',
  );

  store.readInbox(HOME, OWNED, 'orchestrator');

  const ownedTask = await alien.tool('promptobus_task');
  assert.ok(
    new RegExp(`- orchestrator · owner ${STRANGER}`).test(text(ownedTask)),
    'the owner is named in the participant list — it needs no separate rendering',
  );

  const LEGACY = 'legacy-t20260827-000000';
  store.createTask(HOME, { id: LEGACY, title: 'a task without an owner', owner: null });
  store.upsertParticipant(
    HOME,
    LEGACY,
    store.participantRecord('worker:orders-api', { dismissed: new Date().toISOString() }),
  );
  store.sendMessage(HOME, LEGACY, {
    from: 'worker:orders-api',
    to: 'orchestrator',
    type: 'status',
    body: 'inheritance',
  });
  const legacyRead = await alien.tool('promptobus_mailbox', { task: LEGACY });
  assert.ok(
    !/FOREIGN MAILBOX/.test(text(legacyRead)) &&
      text(legacyRead).includes('inheritance') &&
      store.countInbox(HOME, LEGACY, 'orchestrator') === 0,
    'a task without an owner behaves as before — no copies, no warnings',
  );

  const legacyClaim = await alien.tool('promptobus_mailbox', { task: LEGACY, claim: true });
  assert.ok(
    /has no owner/.test(text(legacyClaim)) && store.taskOwner(HOME, LEGACY) === null,
    'claim on an ownerless task — refused, we do not switch on the gate retroactively',
  );

  const anonClaim = await anon.tool('promptobus_mailbox', { claim: true });
  assert.ok(
    /nothing to claim the mailbox with/.test(text(anonClaim)) && store.taskOwner(HOME, OWNED) === STRANGER,
    'claim with no session identity — a loud refusal, not a silent no-op',
  );

  const workerClaim = await worker.tool('promptobus_mailbox', { claim: true });
  assert.match(
    text(workerClaim),
    /^claim is for the orchestrator address: this call reads worker:orders-api in task \S+, a mailbox that has no owner and needs no claim/,
    `claim on the worker — a loud refusal: claim is for the orchestrator, and its address has no owner`,
  );

  store.closeTask(HOME, OWNED);
  store.closeTask(HOME, LEGACY);
  owns.stop();
  alien.stop();
  anon.stop();
});

test('missing task returns an actionable protocol response', async () => {
  const lost = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      cwd: SB,
      env: {
        ...process.env,
        PROMPTOBUS_ROLE: 'orchestrator',
        PROMPTOBUS_HOME: path.join(SB, 'empty'),
        PROMPTOBUS_TASK: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      out += c;
      if (out.includes('\n')) {
        child.kill();
        resolve(JSON.parse(out.split('\n')[0]));
      }
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'promptobus_task', arguments: {} },
      }) + '\n',
    );
  });
  assert.ok(
    lost.result?.isError === true && /promptobus spawn/.test(lost.result.content[0].text),
    'with no active task: the tool explains how to create one' + ' — ' + lost.result?.content?.[0]?.text?.slice(0, 120),
  );
});

test('status does not invent activity', async () => {
  const gapSend = await orch.tool('promptobus_send', {
    to: 'worker:orders-api',
    type: 'status',
    body: 'no ring, and none needed',
  });
  assert.match(
    text(gapSend),
    /^sent status → orders-api · address worker:orders-api/,
    'send starts with what went where and to whom',
  );

  const gapTask = await orch.tool('promptobus_task');
  assert.ok(text(gapTask).split('\n')[0].startsWith(`task ${TASK}`), 'task starts with the task, not with an alarm');
});

test('named sessions retain readable and machine addresses', async () => {
  const NAMED = 'worker:gates';
  const NAMED_FULL = 'Worker: Lint gates: blind spots, contract marker';
  store.upsertParticipant(
    HOME,
    TASK,
    store.participantRecord(NAMED, {
      harness: 'claude',
      repo: 'demo_team/promptobus',
      name: `${NAMED_FULL} (0829-1208)`,
      sessionId: 'mcp-suite-gates',
    }),
  );
  const toNamed = await orch.tool('promptobus_send', { to: NAMED, type: 'status', body: 'name check' });
  assert.ok(
    text(toNamed).startsWith(`sent status → ${NAMED_FULL} · address ${NAMED} · id `),
    `send names the recipient's readable name — without the trailing parenthesized stamp`,
  );
  assert.ok(
    text(toNamed).includes(` · address ${NAMED} · id `) && /· id \S+ · PROMPTOBUS_HOME=/.test(text(toNamed)),
    'the machine address and id remain in the send response',
  );

  const gates = startServer(NAMED, { env: { CLAUDE_CODE_SESSION_ID: 'mcp-suite-gates' } });
  await gates.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  await gates.tool('promptobus_send', { to: 'orchestrator', type: 'result', body: 'gates closed' });
  gates.stop();
  const fromNamed = await orch.tool('promptobus_mailbox');
  assert.ok(
    text(fromNamed).includes(`### result from ${NAMED_FULL} · address ${NAMED} · `),
    `the mailbox header names the session, with the machine address following`,
  );
});

test('stalled participants route only to the orchestrator', async () => {
  const STALLED = 'stalled-t20260828-150000';
  const GHOST_NAME = 'Worker: ghost';
  store.createTask(HOME, { id: STALLED, title: 'a stalled participant' });
  store.upsertParticipant(
    HOME,
    STALLED,
    store.participantRecord('worker:orders-api', { harness: 'claude', name: GHOST_NAME }),
  );

  const STALL_BIN = path.join(ROOT, 'stall-bin');

  const SDAL_NAME = 'Worker: handed over';
  store.upsertParticipant(
    HOME,
    STALLED,
    store.participantRecord('worker:sdal', { harness: 'claude', name: SDAL_NAME }),
  );
  const sdalMsg = store.sendMessage(HOME, STALLED, {
    from: 'worker:sdal',
    to: 'orchestrator',
    type: 'result',
    body: 'piece result',
  });
  store.writeHealth(HOME, STALLED, {
    'worker:sdal': { deliveredAt: new Date(Date.parse(sdalMsg.message.ts) - 60000).toISOString() },
  });
  stubCommand(
    STALL_BIN,
    'claude',
    `process.stdout.write(${JSON.stringify(
      JSON.stringify([
        { id: 'live9', name: 'Worker: alive', state: 'working', pid: 9191 },
        { id: 'ghost9', name: GHOST_NAME, state: 'blocked' },
        { id: 'sdal9', name: SDAL_NAME, state: 'blocked', pid: 7777 },
      ]),
    )});`,
  );
  const watcher = startServer('orchestrator', {
    task: STALLED,
    env: { PATH: `${STALL_BIN}${path.delimiter}${process.env.PATH}` },
  });
  await boot(watcher);
  const stalledInbox = text(await watcher.tool('promptobus_mailbox'));
  assert.ok(
    /worker:orders-api LISTED, but no process behind it/.test(stalledInbox) &&
      /claude logs ghost9/.test(stalledInbox) &&
      /each has its own route/.test(stalledInbox),
    'inbox reports the stalled participant — in the same words as the command' + ' — ' + stalledInbox,
  );
  assert.ok(
    !/worker:sdal stalled/.test(stalledInbox) && /worker:orders-api LISTED/.test(stalledInbox),
    'review note: the mailbox response does not call stalled someone who just sent a message' + ' — ' + stalledInbox,
  );

  watcher.stop();

  const watcherWorker = startServer('worker:orders-api', {
    task: STALLED,
    env: { PATH: `${STALL_BIN}${path.delimiter}${process.env.PATH}` },
  });
  await boot(watcherWorker);
  const workerInbox = text(await watcherWorker.tool('promptobus_mailbox'));
  assert.ok(
    !/LISTED/.test(workerInbox),
    `the worker gets no stall report — it has no one to watch` + ' — ' + workerInbox,
  );
  watcherWorker.stop();
});

test('one damaged participant cannot hide the remaining mailbox', async () => {
  const BADREC = 'negodnaya-t20260829-060000';
  const badTask = store.createTask(HOME, { id: BADREC, title: 'an invalid participant record' });

  const spoiled = (id, address, repo) => ({
    id,
    role: 'worker',
    harness: 'claude',
    mode: 'attached',
    sessionRef: null,
    capabilities: null,
    metadata: { address, repo },
  });
  badTask.participants.push(spoiled('worker-ne-adres', 'worker:NOT AN ADDRESS', 'ns/repo'));
  badTask.participants.push(spoiled('worker-orders-api', 'worker:orders-api', 'demo_team/orders-api'));
  writeFileSync(store.taskFile(HOME, BADREC), JSON.stringify(badTask, null, 2) + '\n');
  const badServer = startServer('orchestrator', { task: BADREC });
  await boot(badServer);
  const badOut = await badServer.tool('promptobus_task');
  const badText = text(badOut);
  assert.ok(
    badOut.result?.isError !== true && /task negodnaya-t20260829-060000/.test(badText),
    'one bad record does not bring task down — a response came back, not an error' + ' — ' + badText,
  );
  assert.ok(
    /INVALID PARTICIPANT RECORD/.test(badText) && badText.includes('worker:NOT AN ADDRESS'),
    'the bad record is named in the response in full — it is used to fix the journal' + ' — ' + badText,
  );
  assert.ok(
    /- orchestrator .*unread 0/.test(badText) && /- worker:orders-api .*unread 0/.test(badText),
    'the other participants survive — orchestrator and worker are present with their counters' + ' — ' + badText,
  );

  badServer.stop();
});

test('broken mail is reported even without readable messages', async () => {
  const BROKEN = 'bitoe-t20260829-071000';
  store.createTask(HOME, { id: BROKEN, title: 'the broken reaches the agent' });
  joinWorker(HOME, BROKEN);
  const brokenBox = store.inboxDir(HOME, BROKEN, 'worker:orders-api');
  mkdirSync(brokenBox, { recursive: true });

  const BROKEN_NAME = '20260829T071000000-0001-orchestrator.json';
  writeFileSync(path.join(brokenBox, BROKEN_NAME), 'not json at all');
  store.sendMessage(HOME, BROKEN, {
    from: 'orchestrator',
    to: 'worker:orders-api',
    type: 'status',
    body: 'whole beside the broken',
  });
  const brokenSrv = startServer('worker:orders-api', { task: BROKEN });
  await boot(brokenSrv);
  const brokenInbox = text(await brokenSrv.tool('promptobus_mailbox'));
  assert.ok(
    brokenInbox.includes('BROKEN MESSAGE') && brokenInbox.includes(BROKEN_NAME),
    'inbox names the broken message in the RESPONSE, not only in stderr' + ' — ' + brokenInbox,
  );
  assert.ok(
    brokenInbox.startsWith('BROKEN MESSAGE'),
    'the report comes as the first line — it is a finding, and the tail of a long response is not always read' +
      ' — ' +
      brokenInbox.split('\n')[0],
  );
  assert.ok(
    brokenInbox.includes('whole beside the broken'),
    'an intact message next to the broken one arrived in the same response' + ' — ' + brokenInbox,
  );

  const SECOND_BROKEN = '20260829T071500000-0001-orchestrator.json';
  writeFileSync(path.join(brokenBox, SECOND_BROKEN), '{"cut off');
  const brokenEmpty = text(await brokenSrv.tool('promptobus_mailbox'));
  assert.ok(
    brokenEmpty.includes('BROKEN MESSAGE') && brokenEmpty.includes(SECOND_BROKEN) && brokenEmpty.includes('empty'),
    'mailbox names the broken message even on an empty response' + ' — ' + brokenEmpty,
  );
  assert.ok(
    store.countInbox(HOME, BROKEN, 'worker:orders-api') === 0 &&
      readdirSync(store.brokenDir(HOME, BROKEN, 'worker:orders-api')).length === 2,
    'both broken messages moved into broken/, the mailbox is not clogged' +
      ' — ' +
      readdirSync(store.brokenDir(HOME, BROKEN, 'worker:orders-api')).join(','),
  );

  brokenSrv.stop();
});

test('one batch drains together and replies in request order', async () => {
  const RACE = 'pachka-t20260829-070500';
  store.createTask(HOME, { id: RACE, title: 'a batch in one reply' });
  joinWorker(HOME, RACE);
  const racer = startServer('worker:orders-api', { task: RACE });
  await boot(racer);

  for (const body of ['first of the batch', 'second of the batch', 'third of the batch']) {
    store.sendMessage(HOME, RACE, { from: 'orchestrator', to: 'worker:orders-api', type: 'status', body });
  }
  assert.equal(
    store.countInbox(HOME, RACE, 'worker:orders-api'),
    3,
    `the whole batch sits in the mailbox — there's no one to split it` +
      ' — ' +
      String(store.countInbox(HOME, RACE, 'worker:orders-api')),
  );

  const whole = await racer.tool('promptobus_mailbox');
  assert.ok(
    ['first of the batch', 'second of the batch', 'third of the batch'].every((b) => text(whole).includes(b)) &&
      store.countInbox(HOME, RACE, 'worker:orders-api') === 0,
    'the whole batch arrives in one response',
  );

  const ordered = racer.batch([
    { method: 'ping', params: {} },
    { method: 'tools/call', params: { name: 'promptobus_task', arguments: {} } },
    { method: 'tools/list', params: {} },
    { method: 'tools/call', params: { name: 'promptobus_mailbox', arguments: {} } },
    {
      method: 'tools/call',
      params: { name: 'promptobus_send', arguments: { to: 'orchestrator', type: 'status', body: 'in turn' } },
    },
    { method: 'ping', params: {} },
  ]);
  const answers = await Promise.all(ordered);
  const asked = answers.map((a) => a.id);
  const came = racer.arrived.filter((id) => asked.includes(id));
  assert.equal(
    came.join(','),
    asked.join(','),
    'method order is preserved — responses arrived in request order' +
      ' — ' +
      `${came.join(',')} vs ${asked.join(',')}`,
  );
  assert.ok(
    answers.every((a) => a.result !== undefined && a.result.isError !== true),
    'and every one of them got a reply, with no tool error',
  );

  racer.stop();
});

test('stdio rejects stray bytes and records a deliberately noisy peer', async () => {
  assert.equal(
    strays.length,
    0,
    'the servers wrote nothing to stdout except line-delimited JSON-RPC' +
      ' — ' +
      strays
        .slice(0, 3)
        .map((x) => `${x.role}: ${x.line}`)
        .join(' | '),
  );

  const straysBefore = strays.length;
  const noisy = startServer('worker:orders-api', {
    config: { command: process.execPath, args: ['-e', "process.stdout.write('not json at all\\n')"] },
  });
  for (let i = 0; i < 200 && strays.length === straysBefore; i += 1)
    await new Promise((r) => {
      setTimeout(r, 20);
    });
  noisy.stop();
  assert.ok(
    strays.length - straysBefore === 1 && strays[strays.length - 1].line === 'not json at all',
    'a stray line from the server is recorded and named, and the file survives',
  );
});

test('parse and dispatch failures preserve the protocol channel', async () => {
  const words = startServer('orchestrator');
  await words.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const noMethod = await words.call('resources/list', {});
  assert.equal(
    noMethod.error?.message,
    'method "resources/list" is not supported',
    'the unknown-method text is unchanged, word for word',
  );

  const noTool = await words.tool('teleport');
  assert.equal(text(noTool), 'error: unknown tool "teleport"', 'the unknown-tool text is unchanged, word for word');

  const failedTool = await words.tool('promptobus_send', { to: 'worker:orders-api', type: 'gossip', body: 'text' });
  assert.ok(
    text(failedTool).startsWith('error: ') && !/\n\s+at /.test(text(failedTool)),
    'a tool failure starts with "error: " and carries no stack trace',
  );

  words.raw('{ this is not json\n');
  for (let i = 0; i < 200 && words.unsolicited.length === 0; i += 1)
    await new Promise((r) => {
      setTimeout(r, 20);
    });
  const parseFail = words.unsolicited[0];
  assert.ok(
    parseFail?.id === null && parseFail?.error?.code === -32700 && parseFail?.error?.message === 'not parsed as JSON',
    'an unparsable line — -32700 with the same text and id null',
  );

  const afterParse = await words.call('ping', {});
  assert.ok(
    afterParse.result && Object.keys(afterParse.result).length === 0,
    'the connection survived the unparsable line',
  );

  words.stop();
});

test('participant decoration reflects real Git worktree state', async () => {
  const DECOR = 'decor-t20260902-130000';
  const DECOR_REPO = path.join(ROOT, 'repo-decor');
  const DECOR_BRANCH = 'worktree-promptobus-decor';
  const DECOR_WT = path.join(DECOR_REPO, '.claude', 'worktrees', 'promptobus-decor');

  const git = (...args) => {
    const r = spawnSync('git', args, { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr ?? r.error?.message ?? 'no diagnosis'}`);
    return r;
  };
  mkdirSync(DECOR_REPO, { recursive: true });
  git('init', '-q', '-b', 'main', DECOR_REPO);
  git('-C', DECOR_REPO, 'config', 'user.email', 'stend@example.invalid');
  git('-C', DECOR_REPO, 'config', 'user.name', 'stend');
  git('-C', DECOR_REPO, 'commit', '-q', '--allow-empty', '-m', 'init');
  git('-C', DECOR_REPO, 'worktree', 'add', '-q', '-b', DECOR_BRANCH, DECOR_WT);
  store.createTask(HOME, { id: DECOR, title: 'participant lines in the task reply', owner: OWNER });
  store.upsertParticipant(
    HOME,
    DECOR,
    store.participantRecord('worker:orders-api', {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      worktree: DECOR_WT,
      branch: DECOR_BRANCH,
      session: 'ab12cd34',
      diffAt: '2026-09-07T20:00:00.000Z',
      diffHead: '0123456789abcdef',
      diffClean: false,
      diffModifiedTracked: ['src/a.ts'],
    }),
  );

  store.upsertParticipant(HOME, DECOR, store.participantRecord('worker:web'));
  const decorSrv = startServer('orchestrator', { task: DECOR });
  await boot(decorSrv);
  const decorOut = text(await decorSrv.tool('promptobus_task'));
  decorSrv.stop();
  const decorLine = decorOut.split('\n').find((l) => l.startsWith('- worker:orders-api')) ?? '';
  const bareLine = decorOut.split('\n').find((l) => l.startsWith('- worker:web')) ?? '';
  assert.ok(
    decorLine.includes('repository demo_team/orders-api'),
    `the task response prints the participant's repository` + ' — ' + (decorLine || decorOut),
  );
  assert.ok(
    decorLine.includes(`worktree ${DECOR_WT} (branch ${DECOR_BRANCH}) · bg-session ab12cd34`),
    `the task response prints the participant's worktree with the real git branch — before bg-session` +
      ' — ' +
      (decorLine || decorOut),
  );
  assert.ok(
    decorLine.includes(
      'diff snapshot 2026-09-07T20:00:00.000Z at 0123456789abcdef, ' +
        'tracked tree dirty (modified tracked paths: src/a.ts)',
    ),
    'PB-157 task response: the snapshot line carries its dirty tracked-tree path' + ' — ' + (decorLine || decorOut),
  );
  assert.ok(
    bareLine.startsWith('- worker:web · unread') && !/(repository |worktree |bg-session)/.test(bareLine),
    'a participant with no repository, worktree, or session has none of these lines' + ' — ' + (bareLine || decorOut),
  );
});

test('mixed mechanism versions refuse reads and writes', async () => {
  const MIXED = 'smes-t20260903-090000';
  store.createTask(HOME, { id: MIXED, title: 'a mix of mechanism versions', owner: OWNER });
  store.upsertParticipant(HOME, MIXED, store.participantRecord('worker:orders-api', { repo: 'demo_team/orders-api' }));
  {
    const file = path.join(HOME, 'tasks', MIXED, 'task.json');
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify(
        {
          ...meta,
          participants: meta.participants.map((p) =>
            p.role === 'worker'
              ? {
                  ...p,

                  capabilities: { ...(p.capabilities ?? {}), resume: true },
                  metadata: { ...p.metadata, [MECHANISM_VERSION_FIELD]: '99.0.0' },
                }
              : p,
          ),
        },
        null,
        2,
      ) + '\n',
    );
  }
  const mixedSrv = startServer('worker:orders-api', { task: MIXED });
  await boot(mixedSrv);
  const mixedSend = await mixedSrv.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'probe' });
  const mixedBox = await mixedSrv.tool('promptobus_mailbox');
  mixedSrv.stop();
  const sendText = text(mixedSend);
  const boxText = text(mixedBox);
  assert.ok(
    mixedSend.result?.isError === true &&
      /written by mechanism 99\.0\.0/.test(sendText) &&
      /start a new session/.test(sendText) &&
      !/does not match the schema/.test(sendText),
    'promptobus_send answers "start a new session", not "journal does not match the schema"' + ' — ' + sendText,
  );
  assert.ok(
    mixedBox.result?.isError === true &&
      /start a new session/.test(boxText) &&
      /the bus MCP server starts from the installed release/.test(boxText),
    'promptobus_mailbox answers with the same text — there is one path for the refusal' + ' — ' + boxText,
  );
});

test('turn zero requires the exact home, task and address', async () => {
  const EARLY = 'early-t20260926-000000';
  const earlyPointer = path.join(ROOT, 'codex-early-session.json');
  store.createTask(HOME, { id: EARLY, title: 'prelaunch binding', owner: SUITE_ORCHESTRATOR });
  store.upsertParticipant(
    HOME,
    EARLY,
    store.participantRecord('worker:orders-api', {
      sessionRecord: earlyPointer,
    }),
  );
  writeFileSync(
    earlyPointer,
    `${JSON.stringify({ home: HOME_ALIAS, task: EARLY, address: 'worker:orders-api', threadId: null })}\n`,
  );
  const earlyChild = startServer('worker:orders-api', {
    task: EARLY,
    baseEnv: MCP_CHILD_BASE_ENV,
    env: { PROMPTOBUS_HOME: HOME_ALIAS, PROMPTOBUS_CODEX_SESSION: earlyPointer, PROMPTOBUS_WARDEN: 'off' },
  });
  await boot(earlyChild);
  const earlySend = await earlyChild.tool('promptobus_send', { to: 'orchestrator', type: 'status', body: 'turn zero' });
  assert.ok(
    earlySend.result?.isError !== true &&
      /sent status/.test(text(earlySend)) &&
      store.countInbox(HOME, EARLY, 'orchestrator') === 1,
    'send: a matching Codex record pointer binds turn 0 while threadId is null',
  );

  earlyChild.stop();
  const earlyParticipant = store.participantOf(store.readTask(HOME, EARLY), 'worker:orders-api');
  for (const [label, other] of [
    ['home', { home: WRONG_HOME, task: EARLY, address: 'worker:orders-api' }],
    ['task', { home: HOME, task: TASK, address: 'worker:orders-api' }],
    ['address', { home: HOME, task: EARLY, address: 'worker:other' }],
  ]) {
    const pointer = path.join(ROOT, `codex-early-wrong-${label}.json`);
    writeFileSync(pointer, `${JSON.stringify({ ...other, threadId: null })}\n`);
    store.upsertParticipant(HOME, EARLY, {
      ...earlyParticipant,
      metadata: { ...earlyParticipant.metadata, sessionRecord: pointer },
    });
    const child = startServer('worker:orders-api', {
      task: EARLY,
      baseEnv: MCP_CHILD_BASE_ENV,
      env: { PROMPTOBUS_HOME: HOME_ALIAS, PROMPTOBUS_CODEX_SESSION: pointer, PROMPTOBUS_WARDEN: 'off' },
    });
    await boot(child);
    const refused = await child.call('tools/call', {
      name: 'promptobus_send',
      arguments: { to: 'orchestrator', type: 'status', body: `wrong ${label}` },
    });
    assert.ok(
      refused.result?.isError === true &&
        /cannot name its own session|no session identity/.test(text(refused)) &&
        store.countInbox(HOME, EARLY, 'orchestrator') === 1,
      `send: a pointer to another ${label} proves no turn-0 sender`,
    );

    child.stop();
  }
  store.upsertParticipant(HOME, EARLY, earlyParticipant);
});
