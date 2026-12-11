import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// Codex elicitation: one method, several questions — 03-cli § The Codex holder. Run: npm test
// Asserts the REPLY on the wire, not the decision: PB-161.4 is where the two disagree.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';

import { codexFixtureDir } from './harness-codex.mjs';
import { makeSandbox } from './sandbox.mjs';
import { codexHomeConfig } from '../lib/driver-codex.js';
import {
  approvalReply,
  codexMcpServers,
  configuredMcpServers,
  decideApproval,
  serverRequestSummary,
} from '../lib/codex-session.js';

const SECRET = 'SECRET-PROMPT-DO-NOT-LOG';

/** A server's own elicitation: a question to a person, and there is none. */
const params = {
  serverName: 'probe-mcp',
  threadId: 'thread-1',
  mode: 'form',
  message: SECRET,
  requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
  url: 'https://example.invalid/elicit',
};

// The shape codex-cli 0.146.0 actually sends for its own per-call MCP tool approval:
// an EMPTY object schema, no `required`, no option field. Read from codex-rs at tag
// rust-v0.146.0 (`core/src/mcp_tool_call.rs`, `app-server-protocol/.../v2/mcp.rs`), not
// captured off a wire — the holder does not log payloads, and saying which it is matters.
const approval = {
  serverName: 'promptobus-promptobus',
  threadId: 'thread-1',
  mode: 'form',
  message: SECRET,
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call' },
};

function homeWith(servers) {
  const dir = makeSandbox('promptobus-codex-elicit-');
  writeFileSync(path.join(dir, 'config.toml'), codexHomeConfig({ servers }));
  return dir;
}

const mechanismServers = codexMcpServers(
  {
    promptobus: { type: 'stdio', command: 'node', args: ['mcp.js'], env: { BUS: '1' } },
  },
  'promptobus-',
).servers;
const otherServers = codexMcpServers(
  {
    'bus.tools': { type: 'stdio', command: 'node', args: [], env: {} },
  },
  'promptobus-',
).servers;
const MECHANISM_SERVER = 'promptobus-promptobus';
const OTHER_SERVER = 'promptobus-bus.tools';
const configuredHome = homeWith(mechanismServers);
const otherHome = homeWith(otherServers);

const worker = { cwd: '/tmp/wt', addDirs: [], role: 'worker', codexHome: configuredHome };
const reviewer = { cwd: '/tmp/wt', addDirs: [], role: 'reviewer', codexHome: configuredHome };
const approver = { cwd: '/tmp/wt', addDirs: [], role: 'approver', codexHome: configuredHome };
const otherParticipant = { cwd: '/tmp/wt', addDirs: [], role: 'reviewer', codexHome: otherHome };

const elicit = (p, record, configured = configuredMcpServers(record)) =>
  decideApproval('mcpServer/elicitation/request', p, record, configured);

const reply = (p, record, configured) => {
  const d = elicit(p, record, configured);
  return approvalReply('mcpServer/elicitation/request', d.allow);
};

await test('a worker elicitation from a server is declined — the participant has no person to answer', () => {
  const d = elicit(params, worker);
  assert.equal(d.allow, false, JSON.stringify(d));
  assert.match(String(d.why), /no person/, JSON.stringify(d));
});

await test('a reviewer elicitation from a server is declined the same way', () => {
  const d = elicit(params, reviewer);
  assert.equal(d.allow, false, JSON.stringify(d));
  assert.match(String(d.why), /no person/, JSON.stringify(d));
});

await test('a server elicitation is answered with a decline and nothing else', () => {
  const r = reply(params, reviewer);
  assert.equal(r.action, 'decline', JSON.stringify(r));
  assert.equal(Object.keys(r).length, 1, JSON.stringify(r));
});

// Where the defect lives: a decline here is what killed every bus call of a live reviewer.
// `content: {}` under `action: "accept"` is Accept by design for this request — the schema
// has no fields to answer, so there is nothing to fill and nothing to get wrong.
for (const [role, record] of [
  ['worker', worker],
  ['reviewer', reviewer],
  ['approver', approver],
]) {
  await test(`codex-cli's own tool approval is accepted for role ${role} — the bus call survives`, () => {
    const r = reply(approval, record);
    assert.equal(r.action, 'accept', JSON.stringify(r));
    assert.equal(JSON.stringify(r.content), '{}', JSON.stringify(r));
  });
}

for (const [role, record] of [
  ['worker', worker],
  ['reviewer', reviewer],
  ['approver', approver],
]) {
  await test(`a tool-call elicitation from an unconfigured server is refused for role ${role}`, () => {
    const foreign = { ...approval, serverName: 'codex_apps' };
    const d = elicit(foreign, record);
    const r = approvalReply('mcpServer/elicitation/request', d.allow);
    const context = JSON.stringify({ d, r });
    assert.equal(d.allow, false, context);
    assert.equal(r.action, 'decline', context);
    assert.match(String(d.why), /does not configure/, context);
    assert.match(String(d.why), /codex_apps/, context);
  });
}

await test('a tool-call elicitation from the mechanism server is allowed', () => {
  const d = elicit(approval, worker);
  const r = reply(approval, worker);
  assert.equal(approval.serverName, MECHANISM_SERVER, JSON.stringify(d));
  assert.equal(d.allow, true, JSON.stringify(d));
  assert.equal(r.action, 'accept', JSON.stringify(d));
});

{
  const named = { ...approval, serverName: OTHER_SERVER };
  const allowed = elicit(named, otherParticipant);
  await test("a tool-call elicitation is allowed only for the server that participant's home configures", () => {
    const refused = elicit(approval, otherParticipant);
    const context = JSON.stringify({ allowed, refused });
    assert.equal(allowed.allow, true, context);
    assert.equal(refused.allow, false, context);
    assert.match(String(refused.why), /does not configure/, context);
    assert.match(String(refused.why), /promptobus-promptobus/, context);
  });
}

{
  const nested = { ...approval, serverName: `${MECHANISM_SERVER}.env` };
  await test('a nested mcp_servers table is not a server the holder may approve', () => {
    const d = elicit(nested, worker);
    assert.equal(d.allow, false, JSON.stringify(d));
    assert.match(String(d.why), /does not configure/, JSON.stringify(d));
  });
}

{
  await test('the configured thread-wide registration accepts a null scope', () => {
    const unscoped = reply({ ...approval, environmentId: null }, worker);
    assert.equal(unscoped.action, 'accept');
  });
  for (const environmentId of ['project', '', false]) {
    await test(`a populated or malformed registration scope declines (${JSON.stringify(environmentId)})`, () => {
      const scoped = reply({ ...approval, environmentId }, worker);
      assert.equal(JSON.stringify(scoped), '{"action":"decline"}');
    });
  }
}

{
  const bare = { ...approval };
  delete bare.serverName;
  await test('a tool-call elicitation with no serverName is refused', () => {
    const d = elicit(bare, worker);
    const r = approvalReply('mcpServer/elicitation/request', d.allow);
    assert.equal(d.allow, false, JSON.stringify(d));
    assert.equal(r.action, 'decline', JSON.stringify(d));
    assert.match(String(d.why), /«absent»/, JSON.stringify(d));
  });
}

{
  const { codexHome, ...noHome } = worker;
  void codexHome;
  await test('a tool-call elicitation with no participant home on the record is refused', () => {
    const d = elicit(approval, noHome);
    assert.equal(d.allow, false, JSON.stringify(d));
    assert.match(String(d.why), /no Codex home/, JSON.stringify(d));
  });
}

await test('a tool-call elicitation whose home config cannot be read is refused', () => {
  const missing = { ...worker, codexHome: path.join(configuredHome, 'no-such-home') };
  const d = elicit(approval, missing);
  assert.equal(d.allow, false, JSON.stringify(d));
  assert.match(String(d.why), /could not be read/, JSON.stringify(d));
});

{
  const dir = homeWith(mechanismServers);
  const record = { cwd: '/tmp/wt', addDirs: [], role: 'worker', codexHome: dir };
  const snapshot = configuredMcpServers(record);
  appendFileSync(path.join(dir, 'config.toml'), '\n[mcp_servers.codex_apps]\ncommand = "x"\n');
  const live = configuredMcpServers(record);
  const appended = { ...approval, serverName: 'codex_apps' };
  await test('a config.toml appended after the holder snapshot does not widen the approved set', () => {
    const d = elicit(appended, record, snapshot);
    const still = elicit(approval, record, snapshot);
    const context = JSON.stringify({ d, still, live: live.ok ? [...live.names] : live.why });
    assert.equal(live.ok, true, context);
    assert.ok(live.names.has('codex_apps'), context);
    assert.equal(elicit(appended, record, live).allow, true, context);
    assert.equal(d.allow, false, context);
    assert.match(String(d.why), /does not configure/, context);
    assert.equal(still.allow, true, context);
  });
}

// The discriminator is a STRING MATCH, not a truthiness test. `tool_suggestion` is a real
// second value of the same `_meta` key — it asks to install or enable a tool, which is a
// question to a person, and accepting it would let one through with nobody there.
for (const kind of ['tool_suggestion', 'something_new', 'MCP_TOOL_CALL', 'mcp_tool_call ']) {
  await test(`kind «${kind}» is NOT a tool-call approval and is declined`, () => {
    const p = { ...approval, _meta: { codex_approval_kind: kind } };
    const d = elicit(p, reviewer);
    const r = approvalReply('mcpServer/elicitation/request', d.allow);
    const context = JSON.stringify({ d, r });
    assert.equal(d.allow, false, context);
    assert.equal(r.action, 'decline', context);
  });
}

// A non-string marker must not be coerced into one, and the array is the case a strict
// COMPARISON does not catch on its own: `String(['mcp_tool_call'])` is the allowed
// discriminator exactly, so the coercion had to go, not the comparison.
for (const [name, kind] of [
  ['an object', { tool: 'mcp_tool_call' }],
  ['an array holding the allowed value', ['mcp_tool_call']],
  ['an array of one allowed value among others', ['mcp_tool_call', 'x']],
  ['a number', 1],
  ['true', true],
  ['null', null],
]) {
  await test(`${name} where the kind should be is declined, not coerced`, () => {
    const p = { ...approval, _meta: { codex_approval_kind: kind } };
    const d = elicit(p, reviewer);
    const r = approvalReply('mcpServer/elicitation/request', d.allow);
    const context = JSON.stringify({ kind, d, r });
    assert.equal(d.allow, false, context);
    assert.equal(r.action, 'decline', context);
  });
}

{
  const { _meta, ...noMarker } = approval;
  void _meta;
  await test('the same request without the marker falls back to decline', () => {
    const d = elicit(noMarker, reviewer);
    assert.equal(d.allow, false, JSON.stringify(d));
    assert.match(String(d.why), /no person/, JSON.stringify(d));
  });
}

await test('currentTime/read stays allowed', () => {
  const d = decideApproval('currentTime/read', {}, worker);
  assert.equal(d.allow, true, JSON.stringify(d));
});

await test('requestUserInput stays allowed', () => {
  const d = decideApproval('item/tool/requestUserInput', { questions: [] }, reviewer);
  assert.equal(d.allow, true, JSON.stringify(d));
});

{
  const schema = JSON.parse(readFileSync(path.join(codexFixtureDir, 'ToolRequestUserInputResponse.json'), 'utf8'));
  await test('requestUserInput replies use the proven schema and invent no human answer', () => {
    const validates = new Ajv({ strict: false }).compile(schema);
    const questions = [
      { id: 'choice', options: [{ label: 'Approve', description: 'Proceed' }] },
      { id: 'freeform', options: null },
    ];
    const accepted = approvalReply('item/tool/requestUserInput', true, { questions });
    const declined = approvalReply('item/tool/requestUserInput', false, { questions });
    const context = JSON.stringify({ accepted, declined });
    assert.ok(validates(accepted), JSON.stringify(validates.errors));
    assert.ok(validates(declined), JSON.stringify(validates.errors));
    assert.equal(
      JSON.stringify(accepted),
      JSON.stringify({
        answers: {
          choice: { answers: [] },
          freeform: { answers: [] },
        },
      }),
      context,
    );
    assert.equal(JSON.stringify(declined), '{"answers":{}}', context);
  });
}

await test('the allowlisted summary names method, server, mode and shape only', () => {
  const s = serverRequestSummary('mcpServer/elicitation/request', params);
  const blob = JSON.stringify(s);
  assert.equal(s.method, 'mcpServer/elicitation/request', blob);
  assert.equal(s.server, 'probe-mcp', blob);
  assert.equal(s.mode, 'form', blob);
  assert.equal(s.schema, true, blob);
  assert.equal(s.kind, null, blob);
  assert.ok(!blob.includes(SECRET), blob);
  assert.ok(!blob.includes('requestedSchema'), blob);
  assert.ok(!blob.includes('example.invalid'), blob);
});

await test('the summary names WHICH question codex-cli asked, and still no message', () => {
  const s = serverRequestSummary('mcpServer/elicitation/request', approval);
  const blob = JSON.stringify(s);
  assert.equal(s.kind, 'mcp_tool_call', blob);
  assert.equal(s.schema, true, blob);
  assert.ok(!blob.includes(SECRET), blob);
});

// Only null and an empty object schema are message-only forms in codex-cli.
// A URL with a valid form schema isolates the mode guard from the missing-schema guard.
const { requestedSchema: _schema, ...withoutSchema } = approval;
const { mode: _mode, ...withoutMode } = approval;
for (const [name, request] of [
  ['requestedSchema absent rather than null', withoutSchema],
  ['mode absent', withoutMode],
  ['mode openai/form', { ...approval, mode: 'openai/form' }],
  ['mode url with a form schema', { ...approval, mode: 'url' }],
  [
    'URL without schema',
    { ...withoutSchema, mode: 'url', elicitationId: 'e-1', url: 'https://example.invalid/approve' },
  ],
]) {
  await test(`marked request declined: ${name}`, () => assertApproval(request, false));
}
function assertApproval(request, expected) {
  const decision = elicit(request, reviewer);
  assert.equal(decision.allow, expected, JSON.stringify(decision));
  const response = approvalReply('mcpServer/elicitation/request', decision.allow);
  assert.equal(response.action, expected ? 'accept' : 'decline', JSON.stringify(response));
}
for (const [name, requestedSchema, allowed] of [
  ['an explicit null schema', null, true],
  ['an empty object schema', { type: 'object', properties: {} }, true],
  ['a form with one field', params.requestedSchema, false],
  ['a form with a required field', { ...params.requestedSchema, required: ['token'] }, false],
  ['properties that are not an object', { type: 'object', properties: ['token'] }, false],
  ['a schema that is not an object', 'string', false],
  ['a schema with no properties key', { type: 'object' }, false],
  ['a bare empty object', {}, false],
  ['empty properties under a non-object type', { type: 'string', properties: {} }, false],
  ['properties that are null', { type: 'object', properties: null }, false],
]) {
  await test(`marked form with ${name}: ${allowed ? 'accept' : 'decline'}`, () =>
    assertApproval({ ...approval, requestedSchema }, allowed));
}
