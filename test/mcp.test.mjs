// Exercise the factory over in-memory streams without the CLI adapter.
// The golden tool list comes from live v0.61.0, updated for the tool rename.
import './home.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import test from 'node:test';

const {
  addrDir,
  addressOf,
  createMcpServer,
  GateError,
  holdsSession,
  negotiateProtocol,
  openEngine,
  ORCHESTRATOR,
  ownerOf,
  PromptobusError,
  readableName,
  registryOf,
  roleOf,
  summarizeMessages,
  ADDR_MARK,
  MESSAGE_TYPES,
} = await import('../dist/index.js');

// The stand-in supplies identity and routing independently of the CLI.
const engines = new Map();
const at = (home) => {
  if (!engines.has(home)) engines.set(home, openEngine({ home, policy: () => ({ allow: true }) }));
  return engines.get(home);
};

// Translating an address into a v1 participant record is the adapter's job: the
// address lives in the `metadata` field.
const rec = (address, fields = {}) => ({
  id: addrDir(address),
  role: roleOf(address),
  harness: 'proba',
  mode: 'attached',
  sessionRef: null,
  capabilities: null,
  metadata: { address, ...fields },
});

const createTask = (home, { id, title, owner = null }) =>
  at(home).createTask({
    id,
    title,
    owner: rec(ORCHESTRATOR, owner ? { owner } : {}),
    adapter: {},
  });
const upsertParticipant = (home, task, { address, ...fields }) => at(home).putParticipant(task, rec(address, fields));
const taskFile = (home, task) => at(home).taskFile(task);
const filesDir = (home, task) => path.join(home, 'tasks', task, 'files');
const brokenLines = (notes) => notes.map((n) => `BROKEN MESSAGE ${n.name}: ${n.note}`);
// A damaged journal is a lawful entry refusal only when surfaced as GateError.
const readTask = (home, task) => {
  try {
    return at(home).readTask(task);
  } catch (e) {
    if (e instanceof PromptobusError) throw new GateError(e.message);
    throw e;
  }
};
const ownerOfTask = (home, task) =>
  ownerOf(readTask(home, task).participants.find((p) => addressOf(p) === ORCHESTRATOR));

const busService = {
  artifactsDir: filesDir,
  artifactName: (home, task, id) => {
    try {
      return at(home).readArtifact(task, id).filename;
    } catch {
      return undefined;
    }
  },
  bindSession: () => null,
  brokenNote: (broken) => (broken.length ? broken.join('\n') : null),
  claimOwnership: (home, task, session) => {
    const meta = at(home).readTask(task);
    const p = meta.participants.find((x) => addressOf(x) === ORCHESTRATOR);
    const was = ownerOf(p);
    at(home).patchParticipant(task, p.id, { metadata: { ...p.metadata, owner: session } });
    return was;
  },
  countInbox: (home, task, addr) => at(home).unread(task, addrDir(addr)),
  historyMessage: (home, task, addr, id) =>
    at(home)
      .history({ task, participant: addrDir(addr), all: true })
      .entries.find((e) => e.message.id === id)?.message ?? null,
  identityLabel: (home, task, addr) => `PROMPTOBUS_HOME=${home} · task=${task} · address=${addr}`,
  ownership: (home, task, addr, session) => {
    if (addr !== ORCHESTRATOR) return { gated: false, allowed: false, right: 'other-address', owner: null, session };
    const owner = ownerOfTask(home, task);
    if (!session) return { gated: false, allowed: false, right: 'no-identity', owner, session };
    if (!owner) return { gated: false, allowed: true, right: 'ownerless', owner, session };
    const mine = owner === session;
    return { gated: !mine, allowed: mine, right: mine ? 'owner' : 'foreign', owner, session };
  },
  noIdentityMailboxLine: (_home, _task, own) =>
    own?.right === 'no-identity'
      ? 'this call carries no session identity — the right here is proven, never assumed'
      : null,
  peekInbox: (home, task, addr) => {
    const { messages, broken } = at(home).peek(task, addrDir(addr));
    return { messages, broken: brokenLines(broken) };
  },
  readInbox: (home, task, addr) => {
    const { messages, broken } = at(home).read(task, addrDir(addr));
    return { messages, broken: brokenLines(broken) };
  },
  readTask,
  listTasks: (home) => at(home).listTasks().tasks,
  resolveTaskId: (home, declared) => {
    if (declared) return declared;
    const active = at(home)
      .listTasks()
      .tasks.filter((t) => t.status === 'active');
    if (active.length === 1) return active[0].id;
    throw new GateError(`active tasks: ${active.length}`);
  },
  send: (home, task, { from, to, type, body }) =>
    at(home).sendSync(task, { from: addrDir(from), to: [addrDir(to)], type, body }),
  senderFor: (home, task, { session }) => {
    const held = readTask(home, task).participants.filter((p) => holdsSession(p, session));
    if (held.length !== 1) throw new GateError(`session ${session} holds ${held.length} records in task ${task}`);
    return addressOf(held[0]);
  },
  unreadNote: (home, task, addr) => {
    const n = at(home).unread(task, addrDir(addr));
    return n ? `your mailbox: unread ${n}` : null;
  },
  withTaskCache: (fn) => fn(),
};

const GOLDEN_TOOLS = JSON.parse(readFileSync(new URL('fixtures/tools.json', import.meta.url), 'utf8'));

// The golden leaves the send enum to the shared protocol vocabulary.
function expectedTools() {
  const tools = structuredClone(GOLDEN_TOOLS);
  tools.find((t) => t.name === 'promptobus_send').inputSchema.properties.type.enum = [...MESSAGE_TYPES];
  return tools;
}

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-mcp-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

const home = path.join(SB, '.promptobus');
const TASK = 't20260813-090000';
const OWNER = 'session-orchestrator';
createTask(home, { id: TASK, title: 'the OrderCreated event in two services', owner: OWNER });
// A second task of the same home — so that entry by an EXPLICIT `task` is
// lawful even in a conversation where the session has already entered its own.
const SECOND = 't20260813-100000';
createTask(home, { id: SECOND, title: 'a second task in the same home', owner: OWNER });
upsertParticipant(home, TASK, {
  address: 'worker:orders-api',
  repo: 'demo_team/orders-api',
  session: 'bg-42',
});

// A caller-supplied list catches negotiation against built-in adapter versions.
const VERSIONS = ['2026-01-01', '2025-06-18', '2024-11-05'];

// The consumer owns event wording, the engine owns JSON-RPC codes.
function errorText(event) {
  switch (event.kind) {
    case 'parse':
      return 'not parsed as JSON';
    case 'unknown-method':
      return `method «${event.method}» is not supported`;
    case 'unknown-tool':
      return `error: unknown tool «${event.tool}»`;
    case 'tool-failed':
      return `error: ${event.cause.message}`;
    default:
      return 'error: protocol event not recognised';
  }
}

// One buffered input, with replies captured in wire order.
async function talk(lines, { role = 'orchestrator', session = OWNER, declaredTask = TASK, options = {} } = {}) {
  const calls = { identity: 0, info: 0, joins: [], decorated: [], stalls: [] };
  const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  const written = [];
  const server = createMcpServer({
    service: busService,
    protocolVersions: VERSIONS,
    resolveIdentity: () => {
      calls.identity += 1;
      return { role, home, declaredTask, session };
    },
    serverInfo: () => {
      calls.info += 1;
      return { name: 'promptobus', version: '0.62.0' };
    },
    onJoin: (join) => calls.joins.push(join),
    decorateParticipant: (p) => {
      calls.decorated.push(addressOf(p));
      return p.metadata.repo ? [`repository ${p.metadata.repo}`] : [];
    },
    stalls: (ctx) => {
      calls.stalls.push(ctx);
      return ctx.address === 'orchestrator' ? 'STALLED worker:orders-api' : null;
    },
    errorText,
    ...options,
  });
  await server.serve({
    input: Readable.from([text], { objectMode: false }),
    output: { write: (chunk) => written.push(chunk) },
  });
  return { calls, written, responses: written.map((l) => JSON.parse(l)) };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const callTool = (id, name, args = {}) => rpc(id, 'tools/call', { name, arguments: args });
const textOf = (res) => res.result?.content?.map((c) => c.text).join('\n') ?? '';

test('negotiation: a version from the served list is returned, an unknown one — the first of it', async () => {
  const { responses, calls } = await talk([
    rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} }),
    rpc(2, 'initialize', { protocolVersion: '2099-01-01', capabilities: {} }),
    rpc(3, 'initialize', { capabilities: {} }),
  ]);
  assert.equal(responses[0].result.protocolVersion, '2024-11-05');
  assert.equal(responses[1].result.protocolVersion, VERSIONS[0]);
  assert.equal(responses[2].result.protocolVersion, VERSIONS[0]);
  // Identity is connection-scoped, server information is refreshed on each initialize.
  assert.equal(calls.identity, 1);
  assert.equal(calls.info, 3);
});

test('an empty version list is a refusal at server creation, not undefined in initialize', () => {
  const opts = {
    service: busService,
    resolveIdentity: () => ({ role: 'orchestrator', home, declaredTask: TASK, session: OWNER }),
    serverInfo: () => ({ name: 'promptobus', version: '0.62.0' }),
    onJoin: () => {},
    decorateParticipant: () => [],
    stalls: () => null,
    errorText,
  };
  assert.throws(() => createMcpServer({ ...opts, protocolVersions: [] }), /protocolVersions is empty/);
  assert.throws(() => createMcpServer({ ...opts, protocolVersions: undefined }), /protocolVersions is empty/);
  assert.doesNotThrow(() => createMcpServer({ ...opts, protocolVersions: VERSIONS }));
});

test('the version agreement is a pure function of the served list, not of the client word', () => {
  assert.ok(VERSIONS.every((v) => negotiateProtocol(VERSIONS, v) === v));
  assert.equal(negotiateProtocol(VERSIONS, '2099-01-01'), VERSIONS[0]);
  assert.equal(negotiateProtocol(VERSIONS, undefined), VERSIONS[0]);
});

test('initialize: the server named itself by the consumer callback and declared the tools', async () => {
  const { responses } = await talk([rpc(1, 'initialize', { capabilities: {} })]);
  assert.deepEqual(responses[0].result.serverInfo, { name: 'promptobus', version: '0.62.0' });
  assert.deepEqual(responses[0].result.capabilities, { tools: {} });
});

test('the contact point is handed over on initialize and is not handed over a second time in the connection', async () => {
  const one = await talk([rpc(1, 'initialize', { capabilities: {} })]);
  assert.deepEqual(one.calls.joins, [
    { home, task: TASK, address: 'orchestrator', gated: false, mayRegister: true, session: OWNER },
  ]);
  // Repeated entry is suppressed per task, not per connection.
  const many = await talk([
    rpc(1, 'initialize', { capabilities: {} }),
    rpc(2, 'initialize', { capabilities: {} }),
    callTool(3, 'promptobus_task'),
    callTool(4, 'promptobus_task', { task: TASK }),
    callTool(5, 'promptobus_task', { task: SECOND }),
  ]);
  assert.deepEqual(many.calls.joins, [
    { home, task: TASK, address: 'orchestrator', gated: false, mayRegister: true, session: OWNER },
    { home, task: SECOND, address: 'orchestrator', gated: false, mayRegister: true, session: OWNER },
  ]);
});

test('a handover the binding gate refused is not an entry: the next call tries again, and stops once it lands', async () => {
  // `false` from `onJoin` is the gate's refusal; anything else — a written point or nothing to
  // hand over — marks the task entered.
  const answers = [false, false, null];
  const joins = [];
  await talk(
    [
      rpc(1, 'initialize', { capabilities: {} }),
      callTool(2, 'promptobus_task'),
      callTool(3, 'promptobus_task'),
      callTool(4, 'promptobus_task'),
    ],
    {
      options: {
        onJoin: (join) => {
          joins.push(join);
          return answers.shift();
        },
      },
    },
  );
  assert.equal(joins.length, 3);
});

test('an entry that refused on the handshake leaves no mark — the next call enters', async () => {
  //
  // Repair in serverInfo after entry. Readable buffers every line before the first handshake.
  const brokenHome = path.join(SB, 'broken', '.promptobus');
  createTask(brokenHome, { id: TASK, title: 'a journal repaired mid-conversation', owner: OWNER });
  const file = taskFile(brokenHome, TASK);
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, '{ this is not json');
  const { responses, calls } = await talk(
    [rpc(1, 'initialize', { capabilities: {} }), callTool(2, 'promptobus_task')],
    {
      options: {
        resolveIdentity: () => ({ role: 'orchestrator', home: brokenHome, declaredTask: TASK, session: OWNER }),
        serverInfo: () => {
          writeFileSync(file, good);
          return { name: 'promptobus', version: '0.62.0' };
        },
      },
    },
  );
  assert.equal(responses[0].result.protocolVersion, VERSIONS[0]);
  assert.deepEqual(calls.joins, [
    { home: brokenHome, task: TASK, address: 'orchestrator', gated: false, mayRegister: true, session: OWNER },
  ]);
  assert.match(textOf(responses[1]), new RegExp(`^task ${TASK} · a journal repaired`));
});

test('initialize without a resolvable task does not bring the handshake down — there is nowhere to enter', async () => {
  const empty = path.join(SB, 'no-tasks', '.promptobus');
  const { responses, calls } = await talk([rpc(1, 'initialize', { capabilities: {} }), rpc(2, 'ping', {})], {
    options: { resolveIdentity: () => ({ role: 'orchestrator', home: empty, declaredTask: null, session: OWNER }) },
  });
  assert.equal(responses[0].result.protocolVersion, VERSIONS[0]);
  assert.deepEqual(responses[1].result, {});
  assert.deepEqual(calls.joins, []);
});

test('notifications/initialized gets no reply, and ping — an empty result', async () => {
  const { responses } = await talk([{ jsonrpc: '2.0', method: 'notifications/initialized' }, rpc(1, 'ping', {})]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 1);
  assert.deepEqual(responses[0].result, {});
});

test('tools/list matches the documented surface and current message types', async () => {
  const { responses } = await talk([rpc(1, 'tools/list', {})]);
  assert.deepEqual(responses[0].result.tools, expectedTools());
});

test('tools/list names only recipients in the registry handed to this server', async () => {
  const registry = registryOf({
    pipeline: () => [
      { name: 'worker', kind: 'edits-tree' },
      { name: 'security', kind: 'reads-diff' },
    ],
  });
  const { responses } = await talk([rpc(1, 'tools/list', {})], { options: { registry } });
  const send = responses[0].result.tools.find((tool) => tool.name === 'promptobus_send');
  assert.match(send.description, /security:<slug>/);
  assert.doesNotMatch(send.description, /reviewer:<slug>|approver:<slug>/);
  assert.match(send.inputSchema.properties.to.description, /security:<slug>/);
  assert.doesNotMatch(send.inputSchema.properties.to.description, /reviewer:<slug>|approver:<slug>/);
});

test('tools/call: send puts the message and names the recipient, the address, and the mailbox', async () => {
  const { responses, calls } = await talk([
    callTool(1, 'promptobus_send', { to: 'worker:orders-api', type: 'task', body: 'go through the contract' }),
  ]);
  const said = textOf(responses[0]);
  assert.match(said, /^sent task → orders-api/);
  assert.ok(said.includes(`${ADDR_MARK}worker:orders-api`));
  assert.ok(said.includes(`task=${TASK}`));
  assert.deepEqual(calls.joins, [
    { home, task: TASK, address: 'orchestrator', gated: false, mayRegister: true, session: OWNER },
  ]);
});

test('tools/call: mailbox returns what arrived and glues on the stalled diagnostic', async () => {
  await talk([callTool(1, 'promptobus_send', { to: 'orchestrator', type: 'status', body: 'taking it on' })], {
    role: 'worker:orders-api',
    session: 'bg-42',
  });
  const { responses, calls } = await talk([callTool(1, 'promptobus_mailbox')]);
  const said = textOf(responses[0]);
  assert.match(said, /^messages 1: status from worker:orders-api/);
  assert.ok(said.endsWith('STALLED worker:orders-api'));
  assert.deepEqual(calls.stalls, [{ home, task: TASK, address: 'orchestrator' }]);
});

test('tools/call: an orchestrator mailbox with no session identity is a copy, and the originals stay', async () => {
  await talk([callTool(1, 'promptobus_send', { to: 'orchestrator', type: 'status', body: 'left for the owner' })], {
    role: 'worker:orders-api',
    session: 'bg-42',
  });
  const before = at(home).unread(TASK, addrDir('orchestrator'));
  const { responses, calls } = await talk([callTool(1, 'promptobus_mailbox'), callTool(2, 'promptobus_mailbox')], {
    session: null,
  });
  const said = textOf(responses[0]);
  assert.match(said, /carries no session identity/);
  assert.equal(said.includes('FOREIGN MAILBOX'), false);
  assert.equal(said.includes('left for the owner'), true);
  assert.equal(at(home).unread(TASK, addrDir('orchestrator')), before);
  assert.deepEqual(calls.stalls, []);
  // Not marked entered either: proving nothing, the second call in this
  // same connection is asked again, same as a foreign one.
  assert.deepEqual(calls.joins, [
    { home, task: TASK, address: 'orchestrator', gated: false, mayRegister: false, session: null },
    { home, task: TASK, address: 'orchestrator', gated: false, mayRegister: false, session: null },
  ]);
  // Consume "left for the owner" with a real owner read: `home` is shared
  // across this file's tests, and a peek would leave it unread for the next one.
  await talk([callTool(1, 'promptobus_mailbox')]);
});

test('tools/call: a participant address with no session identity still fetches its own mailbox', async () => {
  upsertParticipant(home, SECOND, {
    address: 'worker:orders-api',
    repo: 'demo_team/orders-api',
    session: 'bg-42',
  });
  await talk(
    [
      callTool(1, 'promptobus_send', {
        to: 'worker:orders-api',
        type: 'task',
        body: "the participant's own mail",
        task: SECOND,
      }),
    ],
    { declaredTask: SECOND },
  );
  const { responses, calls } = await talk([callTool(1, 'promptobus_mailbox', { task: SECOND })], {
    role: 'worker:orders-api',
    session: null,
    declaredTask: SECOND,
  });
  const said = textOf(responses[0]);
  assert.equal(said.includes("the participant's own mail"), true);
  assert.equal(/carries no session identity/.test(said), false);
  assert.equal(at(home).unread(SECOND, addrDir('worker:orders-api')), 0);
  assert.deepEqual(calls.joins, [
    { home, task: SECOND, address: 'worker:orders-api', gated: false, mayRegister: false, session: null },
  ]);
});

test('join permits contact handoff only for the listed participant held by this session', async () => {
  const address = 'worker:join-fixture';
  upsertParticipant(home, SECOND, { address, session: 'join-fixture-session' });
  const request = (task) => callTool(1, 'promptobus_task', { task });
  for (const [task, session, mayRegister] of [
    [TASK, 'join-fixture-session', false],
    [SECOND, 'another-session', false],
    [SECOND, 'join-fixture-session', true],
  ]) {
    const { responses, calls } = await talk([request(task)], { role: address, session, declaredTask: SECOND });
    assert.equal(responses[0].result.isError, undefined, 'task inspection stays available');
    assert.deepEqual(
      calls.joins,
      [{ home, task, address, gated: false, mayRegister, session: mayRegister ? session : null }],
      task,
    );
  }
});

test('tools/call: a foreign session mailbox is a copy with a loud heading, originals stay with the owner', async () => {
  const { responses, calls } = await talk([callTool(1, 'promptobus_mailbox')], {
    session: 'session-foreign',
  });
  const said = textOf(responses[0]);
  assert.match(said, /^FOREIGN MAILBOX: the orchestrator address of task /);
  // The stalled diagnostic is not sent to a stranger: the route in it leads
  // where the gate does not let them.
  assert.deepEqual(calls.stalls, []);
  assert.deepEqual(calls.joins, [
    { home, task: TASK, address: 'orchestrator', gated: true, mayRegister: false, session: null },
  ]);
});

// Worker mail to the orchestrator for the checks below; the id comes off the store, not the reply.
async function statusFromWorker(body) {
  await talk([callTool(1, 'promptobus_send', { to: 'orchestrator', type: 'status', body })], {
    role: 'worker:orders-api',
    session: 'bg-42',
  });
  return at(home)
    .glance(TASK, addrDir('orchestrator'))
    .find((m) => m.body === body);
}

test('tools/call: mailbox lists headers — id, size, first line — and marks them read; the body comes by id', async () => {
  const body = 'status first line\nsecond line only the body carries';
  const sent = await statusFromWorker(body);
  const { responses } = await talk([
    callTool(1, 'promptobus_mailbox'),
    callTool(2, 'promptobus_mailbox', { message: sent.id }),
    callTool(3, 'promptobus_mailbox', { message: sent.id }),
  ]);
  const headers = textOf(responses[0]);
  assert.ok(headers.includes('### status from orders-api · address worker:orders-api · '), headers);
  assert.ok(headers.includes(`message ${sent.id} · ${body.length} characters: status first line`), headers);
  assert.equal(headers.includes('second line only the body carries'), false, headers);
  assert.equal(at(home).unread(TASK, addrDir('orchestrator')), 0);
  const opened = textOf(responses[1]);
  assert.equal(responses[1].result.isError, undefined, opened);
  assert.match(opened, new RegExp(`^message ${sent.id} · PROMPTOBUS_HOME=`));
  assert.ok(opened.includes(`### status from orders-api · address worker:orders-api · ${sent.ts}\n${body}`), opened);
  assert.equal(textOf(responses[2]), opened, 'a body read marks nothing and can be asked again');
});

test('tools/call: a header cuts a long first line at a word boundary and still names the whole size', async () => {
  const body = `${'word '.repeat(40)}tail`;
  const sent = await statusFromWorker(body);
  const { responses } = await talk([callTool(1, 'promptobus_mailbox')]);
  const line =
    textOf(responses[0])
      .split('\n')
      .find((l) => l.startsWith(`message ${sent.id}`)) ?? '';
  assert.ok(line.startsWith(`message ${sent.id} · ${body.length} characters: word word`), line);
  assert.ok(line.endsWith('word…'), line);
  assert.equal(line.includes('tail'), false, line);
});

test('tools/call: a body by id of mail still unread is refused, and the refusal takes nothing', async () => {
  const sent = await statusFromWorker('not yet listed');
  const { responses } = await talk([
    callTool(1, 'promptobus_mailbox', { message: sent.id }),
    callTool(2, 'promptobus_mailbox', { message: 'no-such-id' }),
  ]);
  assert.equal(responses[0].result.isError, true);
  assert.ok(
    textOf(responses[0]).includes(`no message ${sent.id} in the read mail of orchestrator`),
    textOf(responses[0]),
  );
  assert.equal(responses[1].result.isError, true);
  assert.equal(at(home).unread(TASK, addrDir('orchestrator')), 1);
  await talk([callTool(1, 'promptobus_mailbox')]);
});

test('tools/call: claim together with message is refused by both names, and nothing is taken', async () => {
  const sent = await statusFromWorker('claim and message');
  const { responses } = await talk([callTool(1, 'promptobus_mailbox', { claim: true, message: sent.id })]);
  assert.equal(responses[0].result.isError, true);
  assert.match(textOf(responses[0]), /"claim" or "message", not both/);
  assert.equal(at(home).unread(TASK, addrDir('orchestrator')), 1);
  await talk([callTool(1, 'promptobus_mailbox')]);
});

test('tools/call: a session that only peeks gets an unread body by id as a copy, under its own heading', async () => {
  const sent = await statusFromWorker('a copy for the peeking session\nits second line');
  const noIdentity = await talk([callTool(1, 'promptobus_mailbox', { message: sent.id })], { session: null });
  const copy = textOf(noIdentity.responses[0]);
  assert.match(copy, /^this call carries no session identity/);
  assert.ok(copy.includes('its second line'), copy);
  const foreign = await talk([callTool(1, 'promptobus_mailbox', { message: sent.id })], {
    session: 'session-foreign',
  });
  const foreignCopy = textOf(foreign.responses[0]);
  assert.match(foreignCopy, /^FOREIGN MAILBOX: the orchestrator address of task /);
  assert.ok(foreignCopy.includes('its second line'), foreignCopy);
  assert.equal(at(home).unread(TASK, addrDir('orchestrator')), 1);
  await talk([callTool(1, 'promptobus_mailbox')]);
});

test('a foreign session gets no entry mark — once it becomes the owner, it enters on the same connection', async () => {
  // A claim rewrites the owner. Its contact point must replace the previous one on this connection.
  const claimHome = path.join(SB, 'claim', '.promptobus');
  createTask(claimHome, { id: TASK, title: 'a claim mid-connection', owner: OWNER });
  const heir = 'session-preemnik';
  const { calls } = await talk(
    [
      rpc(1, 'initialize', { capabilities: {} }),
      callTool(2, 'promptobus_mailbox', { claim: true }),
      callTool(3, 'promptobus_task'),
    ],
    {
      options: {
        resolveIdentity: () => ({ role: 'orchestrator', home: claimHome, declaredTask: TASK, session: heir }),
      },
    },
  );
  assert.deepEqual(calls.joins, [
    { home: claimHome, task: TASK, address: 'orchestrator', gated: true, mayRegister: false, session: null },
    { home: claimHome, task: TASK, address: 'orchestrator', gated: true, mayRegister: false, session: null },
    { home: claimHome, task: TASK, address: 'orchestrator', gated: false, mayRegister: true, session: heir },
  ]);
});

test('tools/call: task prints the participants, and the workspace lines are given by the consumer', async () => {
  const { responses, calls } = await talk([callTool(1, 'promptobus_task')]);
  const said = textOf(responses[0]);
  assert.match(said, new RegExp(`^task ${TASK} · the OrderCreated event in two services\n`));
  assert.ok(said.includes(`- orchestrator · owner ${OWNER} · unread 0`));
  assert.ok(said.includes('- worker:orders-api · repository demo_team/orders-api · unread 1'));
  assert.deepEqual(calls.decorated, ['orchestrator', 'worker:orders-api']);
});

test('promptobus_task reports the parent and children of a two-level task tree', async () => {
  const treeHome = path.join(SB, 'task-tree');
  const root = 'mcp-root-t20260926-130000';
  const child = 'mcp-child-t20260926-130001';
  createTask(treeHome, { id: root, title: 'root task', owner: OWNER });
  at(treeHome).createTask({
    id: child,
    title: 'child task',
    parent: root,
    owner: rec(ORCHESTRATOR, { owner: 'lead-session' }),
    teamlead: rec('teamlead:api', { sessionId: 'lead-session' }),
  });
  const rootReply = await talk([callTool(1, 'promptobus_task')], {
    options: { resolveIdentity: () => ({ role: ORCHESTRATOR, home: treeHome, declaredTask: root, session: OWNER }) },
  });
  const childReply = await talk([callTool(2, 'promptobus_task')], {
    options: {
      resolveIdentity: () => ({ role: ORCHESTRATOR, home: treeHome, declaredTask: child, session: 'lead-session' }),
    },
  });
  assert.match(textOf(rootReply.responses[0]), new RegExp(`parent: none\\nchildren: ${child} \\(active\\)`));
  assert.match(textOf(childReply.responses[0]), new RegExp(`parent: ${root}\\nchildren: none`));
});

test('a bad participant record is a finding in the reply, not the death of the tool', async () => {
  const spoiled = path.join(SB, 'spoiled');
  createTask(spoiled, { id: TASK, title: 'a journal with a spoiled record', owner: OWNER });
  const meta = JSON.parse(readFileSync(taskFile(spoiled, TASK), 'utf8'));
  // Keep the journal schema valid so only adapter address validation fails.
  meta.participants.push({
    id: 'worker-spoiled',
    role: 'worker',
    harness: 'claude',
    mode: 'attached',
    sessionRef: null,
    capabilities: null,
    metadata: { address: 'worker:NOT AN ADDRESS' },
  });
  writeFileSync(taskFile(spoiled, TASK), JSON.stringify(meta, null, 2) + '\n');
  const { responses } = await talk([callTool(1, 'promptobus_task')], {
    options: { resolveIdentity: () => ({ role: 'orchestrator', home: spoiled, declaredTask: TASK, session: OWNER }) },
  });
  const said = textOf(responses[0]);
  assert.ok(said.includes('- INVALID PARTICIPANT RECORD'));
  assert.ok(said.includes('- orchestrator · owner'));
});

test('malformed JSON → −32700 in the consumer text, and the connection is alive', async () => {
  const { responses } = await talk(['{ broken json', rpc(1, 'ping', {})]);
  assert.equal(responses[0].id, null);
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[0].error.message, 'not parsed as JSON');
  assert.deepEqual(responses[1].result, {});
});

test('an unknown method → −32601 in the consumer text', async () => {
  const { responses } = await talk([rpc(1, 'resources/list', {})]);
  assert.equal(responses[0].error.code, -32601);
  assert.equal(responses[0].error.message, 'method «resources/list» is not supported');
});

test('an unknown tool is isError with the consumer text, not a protocol error', async () => {
  const { responses } = await talk([callTool(1, 'nosuch')]);
  assert.equal(responses[0].error, undefined);
  assert.equal(responses[0].result.isError, true);
  assert.equal(textOf(responses[0]), 'error: unknown tool «nosuch»');
});

test('a tool refusal arrives in the consumer text, the connection is not lost', async () => {
  const { responses } = await talk([
    callTool(1, 'promptobus_send', { to: 'worker:orders-api', type: 'nope', body: 'x' }),
    rpc(2, 'ping', {}),
  ]);
  assert.equal(responses[0].result.isError, true);
  assert.match(textOf(responses[0]), /^error: type «nope» is not a v1 protocol type/);
  assert.deepEqual(responses[1].result, {});
});

test('reply order is request order, and there is nothing foreign in the stream', async () => {
  const { responses, written } = await talk([
    rpc(1, 'ping', {}),
    rpc(2, 'tools/list', {}),
    rpc(3, 'ping', {}),
    callTool(4, 'promptobus_task'),
  ]);
  assert.deepEqual(
    responses.map((r) => r.id),
    [1, 2, 3, 4],
  );
  // The channel is shared with the protocol: each write is exactly one
  // JSON-RPC line and a newline.
  assert.ok(written.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n')));
});

test('a task argument is stronger than the session declaration', async () => {
  const other = 't20260814-101010';
  createTask(home, { id: other, title: 'a second active task', owner: OWNER });
  const { responses } = await talk([callTool(1, 'promptobus_task', { task: other })]);
  assert.match(textOf(responses[0]), new RegExp(`^task ${other} · a second active task\n`));
});

// --- the first line names, it does not count ---

// Without a journal, summarizeMessages receives sender IDs directly.
const g = (type, from) => ({ type, sender: from });

test('the first line names senders and types', () => {
  assert.equal(
    summarizeMessages([g('result', 'worker:gates'), g('status', 'worker:spawn'), g('status', 'worker:spawn')]),
    'messages 3: status from worker:spawn ×2, result from worker:gates',
  );
});

test('a single message does not get a multiplier', () => {
  assert.equal(summarizeMessages([g('result', 'worker:gates')]), 'messages 1: result from worker:gates');
});

test('one address with different types is different groups', () => {
  assert.equal(
    summarizeMessages([g('status', 'worker:a'), g('result', 'worker:a')]),
    'messages 2: status from worker:a, result from worker:a',
  );
});

test('the list is capped, the rest folds into "+ N more" as a message count', () => {
  const many = [
    g('status', 'worker:a'),
    g('status', 'worker:a'),
    g('result', 'worker:b'),
    g('question', 'worker:c'),
    g('review', 'worker:d'),
    g('review', 'worker:d'),
  ];
  const line = summarizeMessages(many);
  assert.ok(line.startsWith('messages 6: '));
  assert.equal(line.split(', ').length, 3);
  assert.ok(line.endsWith('+ 1 more'));
});

test('long names are cut by the character cap, not by the group count', () => {
  const long = summarizeMessages([
    g('status', `worker:${'a'.repeat(60)}`),
    g('result', `worker:${'b'.repeat(60)}`),
    g('review', 'worker:c'),
  ]);
  assert.ok(long.endsWith('+ 2 more'));
});

test('one group is printed even when it is longer than the cap', () => {
  const huge = summarizeMessages([g('status', `worker:${'x'.repeat(200)}`), g('result', 'worker:b')]);
  assert.ok(huge.includes('x'.repeat(200)));
  assert.ok(huge.endsWith('+ 1 more'));
});

// --- readable participant name ---

const named = (name) => ({
  participants: [{ id: 'worker-gates', metadata: { address: 'worker:gates', ...(name ? { name } : {}) } }],
});

test('the participant name is taken from the journal, without the trailing (MMDD-HHMM) mark', () => {
  assert.equal(readableName(named('Worker: Lint gates (0829-1208)'), 'worker:gates'), 'Worker: Lint gates');
});

test('a mark with a slug is stripped by the same form', () => {
  assert.equal(readableName(named('Worker: Lint gates (0829-1208, gates)'), 'worker:gates'), 'Worker: Lint gates');
});

test('a parenthesis that does not look like a mark stays in the name', () => {
  assert.equal(readableName(named('Worker: Value homes (protocol)'), 'worker:gates'), 'Worker: Value homes (protocol)');
});

test('a record without a name is the address without the role prefix', () => {
  assert.equal(readableName(named(null), 'worker:gates'), 'gates');
});

test('the participant is not in the journal — the same fallback', () => {
  assert.equal(readableName({ participants: [] }, 'worker:gates'), 'gates');
  assert.equal(readableName({}, 'worker:gates'), 'gates');
  assert.equal(readableName(null, 'worker:gates'), 'gates');
});

test('reviewer and approver prefixes are stripped the same as the worker prefix', () => {
  assert.equal(readableName({ participants: [] }, 'reviewer:bus'), 'bus');
  assert.equal(readableName({ participants: [] }, 'approver:bus'), 'bus');
});

test('orchestrator is named by the word; the of-flag yields "the orchestrator"', () => {
  assert.equal(readableName(named(null), 'orchestrator'), 'orchestrator');
  assert.equal(readableName(named(null), 'orchestrator', true), 'the orchestrator');
});
