import './home.mjs';
import test from 'node:test';
import { assertDriver, evidenceRow } from './driver-contract.mjs';

import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listenTestSocket, makeSandbox, stubCommand } from './sandbox.mjs';
import { participantRecord } from '../lib/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = makeSandbox('promptobus-driver-opencode-');

const {
  OPENCODE,
  opencodeDriver,
  prepare,
  permissionDeny,
  PERMISSION_MODES,
  apiArgv,
  parseSessionList,
  viewOf,
  REVIEWER_DENY,
  listSessionsSync,
  SESSION_RECORD_VAR,
  OPENCODE_PROVEN_VERSION,
  opencodeMcpCompatibility,
  diagnoseSelectedOpenCode,
  openCodeLaunchExecutable,
  openCodeVersionLabel,
  mcpDenyTools,
  activate,
  checkWake,
  registerWake,
  renderNotification,
  holderRecord,
  waitManagedMcp,
} = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-opencode.js')).href);
const { sessionKey } = await import('../lib/harness-registry.js');
const {
  holderPassword,
  holderUrl,
  portOfLog,
  idleOutcome,
  createSession,
  sendPrompt,
  readMessages,
  deleteSession,
  waitReady,
} = await import(pathToFileURL(path.join(here, '..', 'lib', 'opencode-session.js')).href);

const { launchHarnesses } = await import(pathToFileURL(path.join(here, '..', 'lib', 'strict-launch.js')).href);
const { planRun } = await import(pathToFileURL(path.join(here, '..', 'lib', 'exec.js')).href);

await test('opencode is admitted to teamlead lifts', () =>
  assert.ok(launchHarnesses('teamlead').includes('opencode'), launchHarnesses('teamlead').join(',')));
const { opencodeAvailability } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'adapter-opencode.js')).href
);

await test('opencode resolves its own registration and recorded identity', () =>
  assertDriver('opencode', opencodeDriver));
await test('OpenCode protocol uses the registered identifier', () => assert.equal(OPENCODE, 'opencode'));

// Fail a broken bind before invoking unrelated probe binaries.
const WAKE_TASK = 't-wake-1';
const seen = [];
const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    seen.push(`${req.method} ${req.url}`);
    const auth = req.headers.authorization ?? '';
    if (auth !== `Basic ${Buffer.from('opencode:secret').toString('base64')}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/api/session') return void res.end('[]');
    if (req.method === 'POST' && req.url === '/api/session') {
      return void res.end(JSON.stringify({ data: { id: 'ses_stub' } }));
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_stub/prompt') {
      const parsed = JSON.parse(body);
      if (parsed.text !== 'work') return void res.writeHead(400).end();
      return void res.end(JSON.stringify({ data: { id: 'msg_1' } }));
    }
    if (req.method === 'GET' && req.url === '/api/session/ses_stub/message?limit=5') {
      return void res.end(JSON.stringify({ data: [{ type: 'idle', outcome: 'succeeded' }] }));
    }
    if (req.method === 'DELETE' && req.url === '/api/session/ses_stub') {
      return void res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });
});
const stubListening = await listenTestSocket(stub, { port: 0, host: '127.0.0.1' });
const stubUrl = holderUrl(stubListening.ok ? stub.address().port : 1);

if (stubListening.ok) {
  await test('readiness is an answered session list', async () => {
    assert.equal(await waitReady(stubUrl, 'secret', { timeoutMs: 2000, stepMs: 50 }), true, 'stub readiness');
    assert.equal(await waitReady(holderUrl(1), 'secret', { timeoutMs: 300, stepMs: 50 }), false, 'stub readiness');
  });

  await test('session create returns the server id', async () => {
    const created = await createSession(stubUrl, 'secret', 'worker:x');
    const context = JSON.stringify(created.data);
    assert.equal(created.status, 200, context);
    assert.equal(created.data?.data?.id, 'ses_stub', context);
  });

  await test('the first turn posts the prompt text', async () => {
    const sent = await sendPrompt(stubUrl, 'secret', 'ses_stub', 'work');
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
  });

  await test('the message tail carries the idle outcome', async () => {
    const messages = await readMessages(stubUrl, 'secret', 'ses_stub');
    assert.equal(idleOutcome(messages?.data), 'succeeded', JSON.stringify(messages?.data));
  });

  await test('session delete answers 204', async () => {
    const deleted = await deleteSession(stubUrl, 'secret', 'ses_stub');
    assert.equal(deleted.status, 204, String(deleted.status));
  });

  await test('every holder call went to the measured paths with basic auth', () =>
    assert.ok(
      [
        'GET /api/session',
        'POST /api/session',
        'POST /api/session/ses_stub/prompt',
        'GET /api/session/ses_stub/message?limit=5',
        'DELETE /api/session/ses_stub',
      ].every((line) => seen.includes(line)),
      seen.join(' · '),
    ));
  stub.close();
} else {
  for (const name of [
    'readiness is an answered session list',
    'session create returns the server id',
    'the first turn posts the prompt text',
    'the message tail carries the idle outcome',
    'session delete answers 204',
    'every holder call went to the measured paths with basic auth',
  ])
    await test(name, { skip: stubListening.reason }, () => {});
}

const idleRecord = path.join(SB, 'idle-session.json');
const idleStub = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/api/session/ses_idle/message?limit=3') {
      return void res.end(JSON.stringify({ data: idleMessages }));
    }
    if (req.method === 'GET' && req.url === '/api/session/ses_idle') {
      return void res.end(JSON.stringify({ data: { id: 'ses_idle', model: selectedModel } }));
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_idle/prompt') {
      idlePrompts.push(body);
      return void res.end(JSON.stringify({ data: { id: 'msg_2' } }));
    }
    res.writeHead(404).end();
  });
});
let idleMessages = [{ type: 'idle', outcome: 'succeeded' }];
const expectedModel = { providerID: 'fixture-provider', id: 'review-model', variant: 'xhigh' };
let selectedModel = expectedModel;
const idlePrompts = [];
const idleListening = await listenTestSocket(idleStub, { port: 0, host: '127.0.0.1' });
if (idleListening.ok) {
  const requestWake = (endpoint = { socket: idleRecord }) =>
    activate({ ref: 'worker:wake', endpoint }, { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] });
  const idleUrl = holderUrl(idleStub.address().port);
  writeFileSync(
    idleRecord,
    JSON.stringify({
      url: idleUrl,
      password: 'secret',
      sessionId: 'ses_idle',
      holderPid: process.pid,
    }),
  );

  await test('an idle session takes the follow-up turn', async () => {
    const wokenIdle = await requestWake();
    const context = `${JSON.stringify(wokenIdle)} · prompts ${idlePrompts.length}`;
    assert.equal(wokenIdle.ok, true, context);
    assert.equal(idlePrompts.length, 1, context);
    assert.ok(idlePrompts[0].includes(WAKE_TASK), context);
  });

  await test('the warden-shaped target wakes through its socket', async () => {
    const bare = await requestWake(idleRecord);
    assert.equal(bare.ok, false);
    assert.match(bare.error, /no contact point/);
    assert.equal(idlePrompts.length, 1);
    const wokenShape = await requestWake({ socket: idleRecord, token: null });
    const context = `${JSON.stringify(wokenShape)} · prompts ${idlePrompts.length}`;
    assert.equal(wokenShape.ok, true, context);
    assert.equal(idlePrompts.length, 2, context);
  });

  idleMessages = [{ type: 'assistant' }];
  await test('a running turn refuses honestly instead of queueing blind', async () => {
    const wokenBusy = await requestWake();
    const context = JSON.stringify(wokenBusy);
    assert.equal(wokenBusy.ok, false, context);
    assert.match(wokenBusy.error ?? '', /running/, context);
  });

  idleMessages = [{ type: 'idle', outcome: 'succeeded' }];
  writeFileSync(
    idleRecord,
    JSON.stringify({
      url: idleUrl,
      password: 'secret',
      sessionId: 'ses_idle',
      holderPid: process.pid,
      modelSelection: expectedModel,
    }),
  );
  await test('a wake with the bound variant sends the follow-up', async () => {
    const selectedWake = await requestWake();
    const context = JSON.stringify(selectedWake);
    assert.ok(selectedWake.ok, context);
    assert.equal(idlePrompts.length, 3, context);
  });
  selectedModel = { ...expectedModel, variant: 'high' };
  await test('a wake refuses variant drift without sending a follow-up', async () => {
    const changedWake = await requestWake();
    const context = JSON.stringify(changedWake);
    assert.ok(!changedWake.ok, context);
    assert.equal(idlePrompts.length, 3, context);
  });

  idleStub.close();
} else {
  for (const name of [
    'an idle session takes the follow-up turn',
    'the warden-shaped target wakes through its socket',
    'a running turn refuses honestly instead of queueing blind',
    'a wake with the bound variant sends the follow-up',
    'a wake refuses variant drift without sending a follow-up',
  ])
    await test(name, { skip: idleListening.reason }, () => {});
}

await test('the default model names the owner-ordered provider and model', () =>
  assert.equal(
    opencodeDriver.options.defaultModel,
    'opencode-go/muse-spark-1.3-contributor',
    opencodeDriver.options.defaultModel,
  ));

await test('the contract dictionary is complete — deny list, http channel, null identity', () => {
  const context = JSON.stringify({
    deny: opencodeDriver.options.denyTools,
    knock: opencodeDriver.options.knockChannel,
    identity: opencodeDriver.options.identityVar,
  });
  assert.ok(Array.isArray(opencodeDriver.options.denyTools), context);
  assert.ok(opencodeDriver.options.denyTools.length > 0, context);
  assert.equal(opencodeDriver.options.knockChannel, 'http', context);
  assert.equal(opencodeDriver.options.identityVar, null, context);
  assert.equal(opencodeDriver.options.mcpIdentity?.recordVar, 'PROMPTOBUS_OPENCODE_SESSION', context);
});

await test('holder passwords have the binary shape', () => {
  const context = 'password shape or collision';
  assert.match(String(holderPassword()), /^[A-Za-z0-9]{43}$/, context);
  assert.notEqual(holderPassword(), holderPassword(), context);
});

await test('the listening port is read off the holder log line', () => {
  assert.equal(portOfLog('server listening on http://127.0.0.1:57936\n'), 57936, 'log port parse');
  assert.equal(portOfLog('Server Listening on http://127.0.0.1:57936\n'), 57936, 'log port parse');
  assert.equal(portOfLog('starting up\n'), null, 'log port parse');
});

await test('holder url is loopback with the port', () =>
  assert.equal(holderUrl(57936), 'http://127.0.0.1:57936', holderUrl(57936)));

await test('a trailing idle outcome ends the wait, anything else does not', () => {
  assert.equal(idleOutcome({ data: [{ type: 'idle', outcome: 'succeeded' }] }), 'succeeded', 'idle outcome parse');
  assert.equal(
    idleOutcome({ data: [{ type: 'idle', outcome: 'succeeded' }, { type: 'assistant' }] }),
    'succeeded',
    'idle outcome parse',
  );
  assert.equal(
    idleOutcome({ data: [{ type: 'assistant' }, { type: 'idle', outcome: 'succeeded' }] }),
    null,
    'idle outcome parse',
  );
  assert.equal(idleOutcome({ data: [{ type: 'assistant' }] }), null, 'idle outcome parse');
  assert.equal(idleOutcome({ data: [] }), null, 'idle outcome parse');
});

const SERVERS = {
  promptobus: {
    type: 'stdio',
    command: 'node',
    args: ['bus.mjs'],
    env: { PROMPTOBUS_ROLE: 'worker:x' },
  },
  bus: { type: 'stdio', command: '/bin/node', args: ['/bin/node', 'mcp'] },
  docs: { url: 'https://docs.example/mcp', headers: { api_key: 'k' } },
  skip: 'not-an-entry',
};
const planFor = (extra = {}) =>
  prepare({
    ref: 'worker:x',
    mcp: { servers: SERVERS },
    prompt: 'work',
    model: null,
    permissionMode: 'auto',
    mcpConfigPath: path.join(SB, 'opencode.json'),
    env: {},
    ...extra,
  });

const plan = planFor();
await test('argv lifts a holder on a chosen-at-start port, prompt beside it, not inside it', () => {
  const context = JSON.stringify({ argv: plan.argv, holder: { ...plan.holder, password: '<redacted>' } });
  assert.equal(plan.argv.join(' '), 'serve --port 0 --hostname 127.0.0.1', context);
  assert.equal(plan.prompt, 'work', context);
  assert.equal(plan.holder?.title, 'worker:x', context);
  assert.match(plan.holder?.password ?? '', /^[A-Za-z0-9]{43}$/, context);
});

await test('the lift learns config, skills and password through env, and the worktree stays clean', () => {
  const context = JSON.stringify({ config: plan.env.OPENCODE_CONFIG, dir: plan.env.OPENCODE_CONFIG_DIR });
  assert.equal(plan.env.OPENCODE_CONFIG, path.join(SB, 'opencode.json'), context);
  assert.equal(typeof plan.env.OPENCODE_CONFIG_DIR, 'string', context);
  assert.equal(plan.env.OPENCODE_SERVER_PASSWORD, plan.holder.password, context);
  assert.equal(opencodeDriver.options.launchDirs.length, 0, context);
});

const written = JSON.parse(plan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
await test('the config names the lift model default', () =>
  assert.equal(written.model, 'opencode-go/muse-spark-1.3-contributor', written.model));

await test('stdio servers become local entries, url entries remote ones, junk is dropped', () => {
  const context = JSON.stringify(written.mcp);
  assert.equal(written.mcp.servers?.promptobus?.type, 'local', context);
  assert.equal(written.mcp.servers?.promptobus?.command.join(' '), 'node bus.mjs', context);
  assert.equal(written.mcp.servers?.promptobus?.environment?.PROMPTOBUS_ROLE, 'worker:x', context);
  assert.equal(written.mcp.servers?.docs?.type, 'remote', context);
  assert.equal(written.mcp.servers?.docs?.url, 'https://docs.example/mcp', context);
  assert.equal(written.mcp.servers?.bus?.command.join(' '), '/bin/node /bin/node mcp', context);
  assert.ok(!('skip' in written.mcp.servers), context);
  assert.ok(!('promptobus' in written.mcp), context);
});

await test('no permission section without denied tools', () =>
  assert.equal(written.permission, undefined, JSON.stringify(written)));

const denied = JSON.parse(
  planFor({ denyTools: ['Edit', 'Bash'] }).files.find((f) => f.path === path.join(SB, 'opencode.json')).text,
);
await test('denied tools land in the permission map in opencode spelling', () => {
  const context = JSON.stringify(denied.permission);
  assert.equal(denied.permission?.edit, 'deny', context);
  assert.equal(denied.permission?.bash, 'deny', context);
});
await test('the deny map helper lowercases unknown names instead of dropping them', () =>
  assert.equal(permissionDeny(['CustomTool']).customtool, 'deny', JSON.stringify(permissionDeny(['CustomTool']))));

await test('only auto is a mode — anything else refuses in the engine', () =>
  assert.equal(PERMISSION_MODES.join(','), 'auto', PERMISSION_MODES.join(',')));

let effortRefused = null;
try {
  planFor({ effort: 'high' });
} catch (error) {
  effortRefused = error;
}
await test('an unsupported effort refuses — no variant mapping is guessed', () => {
  const context = effortRefused?.message ?? 'no refusal';
  assert.notEqual(effortRefused, null, context);
  assert.match(effortRefused.message ?? '', /effort/i, context);
});

await test('xhigh preserves provider and model id for session selection without putting a variant in the default', () => {
  const variantPlan = planFor({ model: 'fixture-provider/review/model', effort: 'xhigh' });
  const context = JSON.stringify(variantPlan.modelSelection);
  assert.equal(
    JSON.stringify(variantPlan.modelSelection),
    JSON.stringify({ providerID: 'fixture-provider', id: 'review/model', variant: 'xhigh' }),
    context,
  );
  assert.equal(variantPlan.mcpConfig.model, 'fixture-provider/review/model', context);
});

for (const role of ['reviewer', 'approver']) {
  await test(`a ${role} lift carries the deny map instead of refusing`, () => {
    const rolePlan = planFor({ role, denyTools: ['edit', 'bash'] });
    const roleCfg = JSON.parse(rolePlan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
    const context = JSON.stringify(roleCfg.permission);
    assert.equal(roleCfg.permission?.edit, 'deny', context);
    assert.equal(roleCfg.permission?.bash, 'deny', context);
  });
}

const managedPlan = planFor();
const launchServer = (suffix = '') => ({
  url: 'http://127.0.0.1:1234/mcp/bus',
  oauth: false,
  headers: { Authorization: `Bearer {env:PROMPTOBUS_CLIENT_TOKEN${suffix}}` },
});
opencodeDriver.replaceMcpServers(managedPlan, { promptobus: launchServer(), root_promptobus: launchServer('_ABC') });
const overlay = JSON.parse(managedPlan.env.OPENCODE_CONFIG_CONTENT);
await test('managed launch gives only its named connections the late config layer', () => {
  assert.equal(Object.keys(overlay.mcp.servers).join(','), 'promptobus,root_promptobus');
  assert.equal(overlay.mcp.servers.promptobus.headers.Authorization, 'Bearer {env:PROMPTOBUS_CLIENT_TOKEN}');
  assert.equal(overlay.mcp.servers.root_promptobus.headers.Authorization, 'Bearer {env:PROMPTOBUS_CLIENT_TOKEN_ABC}');
  assert.equal(managedPlan.mcpConfig.mcp.servers.docs.type, 'remote');
  assert.ok(!('docs' in overlay.mcp.servers));
  assert.ok(!('OPENCODE_CONFIG_PROJECT_DISABLE' in managedPlan.env));
});

const schemaBytes = readFileSync(path.join(here, 'fixtures', 'opencode-config.schema.json'));
const schemaHash = createHash('sha256').update(schemaBytes).digest('hex');
const schemaDocument = JSON.parse(schemaBytes.toString('utf8'));
const mcpSchema = { $id: schemaDocument.$id, $defs: schemaDocument.$defs, ...schemaDocument.properties.mcp };
const validateMcp = new Ajv2020({ strict: false, allErrors: true }).compile(mcpSchema);
const mcpErrors = (value) => (validateMcp(value) ? '' : validateMcp.errors.map((error) => error.message).join('; '));
const timedPlan = planFor({
  mcp: {
    servers: {
      local_probe: { type: 'stdio', command: 'node', args: ['probe.mjs'], tool_timeout_sec: 1.5 },
      remote_probe: {
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer {env:TOKEN}' },
        oauth: false,
        tool_timeout_sec: 2,
      },
    },
  },
});
opencodeDriver.replaceMcpServers(timedPlan, {
  remote_probe: {
    url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer {env:TOKEN}' },
    oauth: false,
    tool_timeout_sec: 2,
  },
});
const timedFile = timedPlan.files.find((file) => file.path === timedPlan.mcpConfigPath);
const timedWritten = JSON.parse(timedFile.text);
const timedOverlay = JSON.parse(timedPlan.env.OPENCODE_CONFIG_CONTENT);
const rebound = planFor({ home: 'h', task: 't', address: 'worker:bind' });
const reboundPointer = rebound.env[SESSION_RECORD_VAR];
opencodeDriver.replaceMcpServers(rebound, { promptobus: { type: 'stdio', command: 'node', args: ['bus.mjs'] } });
const reboundOverlay = JSON.parse(rebound.env.OPENCODE_CONFIG_CONTENT);
let zeroTimeout = null;
try {
  planFor({ mcp: { servers: { slow: { url: 'https://example.invalid/mcp', tool_timeout_sec: 0 } } } });
} catch (error) {
  zeroTimeout = error;
}
await test('both OpenCode inputs match proven 2.0.20 mcp.servers, including timeout, oauth and headers', () => {
  const nestedRemote = {
    type: 'remote',
    url: 'https://docs.example/mcp',
    oauth: false,
    headers: { api_key: 'k' },
    timeout: { execution: 1500 },
  };
  const formats = {
    v2: opencodeMcpCompatibility({ mcp: { servers: { docs: nestedRemote } } }),
    v1: opencodeMcpCompatibility({ mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: false } } }),
    flatNested: opencodeMcpCompatibility({ mcp: { docs: nestedRemote } }),
    zero: opencodeMcpCompatibility({ mcp: { servers: { docs: { ...nestedRemote, timeout: { execution: 0 } } } } }),
    mixed: opencodeMcpCompatibility({
      mcp: { servers: { docs: nestedRemote }, docs: { type: 'remote', url: 'https://docs.example/mcp' } },
    }),
    otherVersion: opencodeMcpCompatibility({ mcp: { servers: { docs: nestedRemote } } }, '1.2.3'),
  };
  const context = JSON.stringify({
    schemaHash,
    file: mcpErrors(timedWritten.mcp),
    overlay: mcpErrors(timedOverlay.mcp),
    zero: zeroTimeout?.message,
    formats,
  });
  assert.equal(schemaHash, 'e0e44be6daf94879e0ba25691dbe3581f3516dbf98912b9b7088587307fbbd84', context);
  assert.equal(opencodeDriver.options.provenVersion, OPENCODE_PROVEN_VERSION, context);
  assert.equal(timedFile.secret, true, context);
  assert.equal(timedFile.path, timedPlan.env.OPENCODE_CONFIG, context);
  assert.equal(reboundOverlay.mcp.servers.promptobus.environment[SESSION_RECORD_VAR], reboundPointer, context);
  assert.equal(mcpErrors(timedWritten.mcp), '', context);
  assert.equal(mcpErrors(timedOverlay.mcp), '', context);
  assert.equal(timedWritten.mcp.servers.local_probe.timeout?.execution, 1500, context);
  assert.equal(timedWritten.mcp.servers.local_probe.command.join(' '), 'node probe.mjs', context);
  assert.equal(timedOverlay.mcp.servers.remote_probe.timeout?.execution, 2000, context);
  assert.equal(timedOverlay.mcp.servers.remote_probe.oauth, false, context);
  assert.equal(timedOverlay.mcp.servers.remote_probe.headers.Authorization, 'Bearer {env:TOKEN}', context);
  assert.ok(!('local_probe' in timedOverlay.mcp.servers), context);
  assert.equal(timedWritten.mcp.servers.local_probe.type, 'local', context);
  assert.ok(zeroTimeout instanceof Error, context);
  assert.match(String(zeroTimeout.message), /tool_timeout_sec/, context);
  assert.notEqual(mcpErrors({ servers: { docs: { ...nestedRemote, timeout: { execution: 0 } } } }), '', context);
  assert.notEqual(mcpErrors({ docs: nestedRemote }), '', context);
  assert.equal(formats.v2.kind, 'v2', context);
  assert.equal(formats.v1.kind, 'v1', context);
  assert.equal(formats.flatNested.kind, 'unsupported', context);
  assert.equal(formats.zero.kind, 'unsupported', context);
  assert.equal(formats.mixed.kind, 'undefined', context);
  assert.equal(formats.otherVersion.kind, 'undefined', context);
});

let fractionalMs = null;
let fractionalError = null;
try {
  const fractional = planFor({
    mcp: { servers: { remote_probe: { url: 'https://example.invalid/mcp', tool_timeout_sec: 1.001 } } },
  });
  const fractionalWritten = JSON.parse(fractional.files.find((file) => file.path === fractional.mcpConfigPath).text);
  fractionalMs = fractionalWritten.mcp.servers.remote_probe.timeout?.execution ?? null;
} catch (error) {
  fractionalError = error;
}
await test('1.001 seconds round-trip to 1001 milliseconds', () => {
  const context = fractionalError instanceof Error ? fractionalError.message : String(fractionalMs);
  assert.equal(fractionalError, null, context);
  assert.equal(fractionalMs, 1001, context);
  assert.equal(fractionalMs / 1000, 1.001, context);
});
let drifted = null;
try {
  planFor({ mcp: { servers: { slow: { url: 'https://example.invalid/mcp', tool_timeout_sec: 1.0004 } } } });
} catch (error) {
  drifted = error;
}
await test('a fractional timeout that does not round-trip is refused', () => {
  const context = drifted?.message ?? 'no refusal';
  assert.ok(drifted instanceof Error, context);
  assert.match(String(drifted.message), /tool_timeout_sec/, context);
});
const negativeTimeout = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', timeout: -1 } },
});
const negativePort = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: -1 } } },
});
await test('a negative flat V1 timeout is diagnosed', () => {
  const context = JSON.stringify(negativeTimeout);
  assert.equal(negativeTimeout.kind, 'unsupported', context);
  assert.ok(negativeTimeout.diagnosis.includes('flat V1 timeout is negative'), context);
});
await test('a negative flat V1 oauth.callbackPort is diagnosed', () => {
  const context = JSON.stringify(negativePort);
  assert.equal(negativePort.kind, 'unsupported', context);
  assert.ok(negativePort.diagnosis.includes('flat V1 oauth.callbackPort is negative'), context);
});
await test('V2 oauth.callbackPort is not the proven callback_port field', () => {
  const camelOauth = {
    type: 'remote',
    url: 'https://docs.example/mcp',
    oauth: { callbackPort: 19876 },
  };
  const camel = opencodeMcpCompatibility({ mcp: { servers: { docs: camelOauth } } });
  const encodedOauth = opencodeMcpCompatibility({
    mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callback_port: 19876 } } } },
  });
  const context = JSON.stringify({ camel, encodedOauth, schema: mcpErrors({ servers: { docs: camelOauth } }) });
  assert.equal(camel.kind, 'unsupported', context);
  assert.ok(camel.diagnosis.includes('oauth.callbackPort is not in the proven'), context);
  assert.equal(encodedOauth.kind, 'v2', context);
  assert.notEqual(mcpErrors({ servers: { docs: camelOauth } }), '', context);
  assert.equal(
    mcpErrors({
      servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callback_port: 19876 } } },
    }),
    '',
    context,
  );
});
const v2Doc = { mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: false } } } };
function versionBinary(dir, name, line, platform = process.platform) {
  if (platform === 'win32') {
    stubCommand(
      dir,
      name,
      `if (process.argv[2] === '--version') console.log(${JSON.stringify(line)}); else process.exitCode = 1;`,
      { platform },
    );
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name), `#!/bin/sh\n[ "$1" = --version ] || exit 1\nprintf '%s\\n' '${line}'\n`, {
      mode: 0o755,
      flag: 'wx',
    });
  }
  return path.join(dir, name);
}
const versionDir = path.join(SB, 'version-bins');
await test('the selected binary version is diagnosed before launch', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    for (const [name, line, kind, diagnosis] of [
      ['version-opencode', 'opencode v2.3.2', 'undefined', '2.3.2'],
      ['proven-opencode', 'opencode v2.0.20', 'v2', null],
      ['unread-opencode', 'opencode build', 'undefined', 'unknown'],
    ]) {
      const bin = versionBinary(versionDir, name, line);
      const launch = diagnoseSelectedOpenCode(bin, v2Doc, process.env);
      assert.equal(launch.kind, kind, line);
      if (diagnosis) assert.ok(launch.diagnosis.includes(diagnosis), launch.diagnosis);
    }
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 2, JSON.stringify(warnings));
  assert.ok(
    warnings.some((line) => line.includes('2.3.2')),
    JSON.stringify(warnings),
  );
  assert.ok(!warnings.some((line) => line.includes('undefined for 2.0.20')), JSON.stringify(warnings));
});
await test('a prerelease token is not the proven OpenCode release', () => {
  const bin = versionBinary(versionDir, 'prerelease-opencode', 'opencode v2.0.20-rc.1');
  const launch = diagnoseSelectedOpenCode(bin, v2Doc, process.env);
  assert.equal(openCodeVersionLabel('opencode v2.0.20-rc.1\n'), '2.0.20-rc.1');
  assert.equal(openCodeVersionLabel('opencode v2.0.20\n'), '2.0.20');
  assert.equal(launch.kind, 'undefined');
  assert.ok(launch.diagnosis.includes('2.0.20-rc.1'), launch.diagnosis);
});

function resolveHolder(prefix, platform, check) {
  const launchDir = path.join(SB, prefix + 'launch-cwd');
  const decoyDir = path.join(SB, prefix + 'decoy-cwd');
  function executable(dir, line) {
    const base = versionBinary(path.join(dir, 'bin'), 'opencode', line, platform);
    const file = platform === 'win32' ? base + '.cmd' : base;
    return existsSync(file) ? realpathSync(file) : file;
  }
  const launchFile = executable(launchDir, 'opencode v2.0.20');
  const decoyFile = executable(decoyDir, 'opencode v9.9.9');
  const previousCwd = process.cwd();
  try {
    process.chdir(decoyDir);
    const relativePath = { ...process.env, PATH: 'bin', Path: 'bin' };
    const holder = openCodeLaunchExecutable('opencode', relativePath, launchDir, platform);
    assert.equal(holder, launchFile);
    assert.notEqual(holder, decoyFile);
    check(holder, launchDir);
  } finally {
    process.chdir(previousCwd);
  }
}
await test('version is read from the resolved binary in the launch directory', () => {
  resolveHolder('', process.platform, (holder, launchDir) => {
    const diagnosis = diagnoseSelectedOpenCode(holder, v2Doc, process.env, launchDir);
    assert.equal(diagnosis.kind, 'v2', JSON.stringify(diagnosis));
  });
});
await test('the Windows holder path is the launch directory executable', () => {
  resolveHolder('win-', 'win32', (file) => {
    const plan = planRun(file, ['--version'], { platform: 'win32' });
    assert.equal(plan.ok, true);
    assert.equal(plan.verbatim, true);
    assert.match(plan.file, /(^|[\\/])cmd\.exe$/i);
    assert.ok(plan.args.join(' ').includes(path.basename(file)), JSON.stringify(plan));
  });
});
const stringDisabled = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: 'false' } } },
});
const zeroPort = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: 0 } } },
});
const protocolList = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', protocol: ['auto'] } } },
});
const oauthTrue = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } },
});
const encodedOauthTrue = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } } },
});
const flatCommand = opencodeMcpCompatibility({ mcp: { docs: { type: 'local', command: [42] } } });
const flatCwd = opencodeMcpCompatibility({ mcp: { docs: { type: 'local', command: ['node'], cwd: 1 } } });
await test('a string disabled value is not the proven boolean', () => {
  const context = JSON.stringify(stringDisabled);
  assert.equal(stringDisabled.kind, 'unsupported', context);
  assert.ok(stringDisabled.diagnosis.includes('disabled must be a boolean'), context);
  assert.notEqual(
    mcpErrors({ servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: 'false' } } }),
    '',
    context,
  );
});
await test('a flat V1 oauth.callbackPort of 0 is not a port', () => {
  const context = JSON.stringify(zeroPort);
  assert.equal(zeroPort.kind, 'unsupported', context);
  assert.ok(zeroPort.diagnosis.includes('oauth.callbackPort is not an integer port from 1 to 65535'), context);
  assert.notEqual(
    mcpErrors({ docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: 0 } } }),
    '',
    context,
  );
});
await test('a protocol array is not the proven protocol string', () => {
  const context = JSON.stringify(protocolList);
  assert.equal(protocolList.kind, 'unsupported', context);
  assert.ok(protocolList.diagnosis.includes('protocol is not a proven'), context);
  assert.notEqual(
    mcpErrors({ servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', protocol: ['auto'] } } }),
    '',
    context,
  );
});
await test('oauth true is neither false nor an oauth object', () => {
  const context = JSON.stringify({ oauthTrue, encodedOauthTrue });
  assert.equal(oauthTrue.kind, 'unsupported', context);
  assert.ok(oauthTrue.diagnosis.includes('oauth is neither false nor an oauth object'), context);
  assert.equal(encodedOauthTrue.kind, 'unsupported', context);
  assert.ok(encodedOauthTrue.diagnosis.includes('oauth is neither false nor an oauth object'), context);
  assert.notEqual(mcpErrors({ docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } }), '', context);
});
await test('a flat V1 local command of non-strings is not a string array', () => {
  const context = JSON.stringify({ flatCommand, flatCwd });
  assert.equal(flatCommand.kind, 'unsupported', context);
  assert.ok(flatCommand.diagnosis.includes('flat V1 local command is not a string array'), context);
  assert.equal(flatCwd.kind, 'unsupported', context);
  assert.ok(flatCwd.diagnosis.includes('cwd must be a string'), context);
  assert.notEqual(mcpErrors({ docs: { type: 'local', command: [42] } }), '', context);
});

const mcpNames = ['promptobus', 'root_promptobus'];
const mcpState = (bus, root) => ({
  status: 200,
  data: { data: [bus, root].map((status, i) => ({ name: mcpNames[i], status: { status } })) },
});
await test('managed holder waits for all names in one snapshot and the exact grant connections', async () => {
  const mcpCalls = [];
  let grantChecks = 0;
  await waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => ++grantChecks > 1, {
    fetchFn: async (_url, _password, method, route) => {
      mcpCalls.push([method, route]);
      return mcpCalls.length === 1 ? mcpState('connected', 'pending') : mcpState('connected', 'connected');
    },
    sleepFn: async () => {},
  });
  assert.deepEqual(mcpCalls, Array(3).fill(['GET', '/api/mcp']));
  assert.equal(grantChecks, 2);
});

await test('MCP connections must coexist in one snapshot', async () => {
  let snapshots = 0;
  await assert.rejects(
    waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => true, {
      fetchFn: async () => (++snapshots === 1 ? mcpState('connected', 'pending') : mcpState('failed', 'connected')),
      sleepFn: async () => {},
    }),
    /promptobus did not connect/,
  );
});
await test('connected MCP without launch-owned grants fails', async () => {
  await assert.rejects(
    waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => false, {
      timeoutMs: 0,
      fetchFn: async () => mcpState('connected', 'connected'),
    }),
    /did not initialize its launch-owned connections/,
  );
});

const RECORD = { url: 'http://127.0.0.1:9', password: 'secret', sessionId: 'ses_x', cwd: SB };
await test('the list call names the holder server and the list operation', () =>
  assert.equal(apiArgv(RECORD).join(' '), 'api --server http://127.0.0.1:9 session.list', apiArgv(RECORD).join(' ')));

await test('the list envelope parses, garbage does not', () => {
  assert.equal(parseSessionList(JSON.stringify({ data: [{ id: 'ses_x' }] }))?.[0]?.id, 'ses_x', 'envelope parse');
  assert.equal(parseSessionList('nope'), null, 'envelope parse');
  assert.equal(parseSessionList(JSON.stringify({ data: {} })), null, 'envelope parse');
});

await test('the view is alive-busy without idle time, alive-idle with it, gone off-list', () => {
  assert.equal(viewOf(RECORD, [{ id: 'ses_x', time: {} }]).busy, true, 'snapshot view');
  assert.equal(viewOf(RECORD, [{ id: 'ses_x', time: { idle: 1 } }]).busy, false, 'snapshot view');
  assert.equal(viewOf(RECORD, [{ id: 'ses_x', time: { idle: 1 } }]).state, 'alive', 'snapshot view');
  assert.equal(viewOf(RECORD, [{ id: 'ses_other' }]).state, 'gone', 'snapshot view');
});

await test('an unreadable list is unknown, not death', () => {
  assert.equal(
    listSessionsSync(RECORD, () => ({ error: new Error('nope'), status: 1 })),
    null,
    'unreadable list',
  );
  assert.equal(
    listSessionsSync(RECORD, () => ({ status: 0, stdout: 'garbage' })),
    null,
    'unreadable list',
  );
});

await test('a bound lift points its bus entry and env at the session record', () => {
  const boundPlan = planFor({ home: 'h', task: 't', address: 'worker:x' });
  const boundCfg = JSON.parse(boundPlan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
  const context = JSON.stringify(boundCfg.mcp.servers?.promptobus?.environment);
  assert.notEqual(boundCfg.mcp.servers?.promptobus?.environment?.[SESSION_RECORD_VAR], undefined, context);
  assert.equal(
    boundPlan.env[SESSION_RECORD_VAR],
    boundCfg.mcp.servers.promptobus.environment[SESSION_RECORD_VAR],
    context,
  );
});

await test('an address without a file stem falls back to the lift ref, same file every relift', () => {
  const slotPlan = planFor({ home: 'h', task: 't', address: 'orchestrator' });
  const context = slotPlan.env[SESSION_RECORD_VAR];
  assert.notEqual(slotPlan.env[SESSION_RECORD_VAR], undefined, context);
  assert.ok(slotPlan.env[SESSION_RECORD_VAR].endsWith('.session.json'), context);
  assert.equal(
    slotPlan.env[SESSION_RECORD_VAR],
    planFor({ home: 'h', task: 't', address: 'orchestrator' }).env[SESSION_RECORD_VAR],
    context,
  );
});

await test('the wake operations ride the driver map, not beside it', () => {
  assert.equal(typeof opencodeDriver.mcpDenyTools, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.activate, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.registerWake, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.checkWake, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.sayForeignWrite, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.sweepParticipant, 'function', 'wake map');
  assert.equal(typeof opencodeDriver.renderNotification, 'function', 'wake map');
});

await test('the reviewer deny list is non-empty opencode permission keys', () => {
  const context = REVIEWER_DENY.join(',');
  assert.ok(REVIEWER_DENY.length > 0, context);
  assert.ok(
    REVIEWER_DENY.every((k) => k === k.toLowerCase()),
    context,
  );
});

process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'state');

await test('inspect with no entry is unknown, not death', () =>
  assert.equal(opencodeDriver.inspect('worker:x'), null, 'non-null without an entry'));

await test('stop with no entry is idempotent', async () => {
  const stopped = await opencodeDriver.stop('worker:x');
  const context = JSON.stringify(stopped);
  assert.equal(stopped.ok, true, context);
  assert.equal(stopped.stopped, false, context);
});

await test('sweep reaps the dead registry entries of the closed task and nothing else', async () => {
  const sweepState = path.join(SB, 'state', 'sessions');
  mkdirSync(sweepState, { recursive: true });
  const sweepRecord = path.join(SB, 'sweep-session.json');
  const sweepRef = 'worker:gone',
    sweepLaunch = 'owned-empty-sweep-generation';
  writeFileSync(
    sweepRecord,
    JSON.stringify({
      ref: sweepRef,
      launchId: sweepLaunch,
      home: 'h',
      task: 't-sweep',
      address: sweepRef,
      holderPid: 4194304,
      url: null,
      sessionId: null,
      log: `${sweepRecord}.holder.log`,
    }),
  );
  writeFileSync(`${sweepRecord}.holder.log`, 'stale log\n');
  writeFileSync(
    path.join(sweepState, `${sessionKey('worker:gone')}.json`),
    JSON.stringify({
      ref: sweepRef,
      launchId: sweepLaunch,
      recordPath: sweepRecord,
      sessionId: null,
      home: 'h',
      task: 't-sweep',
      address: sweepRef,
    }),
  );
  const selected = participantRecord(sweepRef, {
    harness: 'opencode',
    sessionRef: sweepRef,
    sessionId: null,
    nativeLaunchId: sweepLaunch,
    sessionRecord: sweepRecord,
  });
  let unrelatedRefusal;
  try {
    await opencodeDriver.sweepParticipant(selected, 't-other');
  } catch (error) {
    unrelatedRefusal = error;
  }
  const swept = await opencodeDriver.sweepParticipant(selected, 't-sweep');
  const context = JSON.stringify(swept);
  assert.equal(swept.swept, 1, context);
  assert.equal(readdirSync(sweepState).length, 0, context);
  assert.ok(!readdirSync(SB).includes('sweep-session.json'), context);
  assert.ok(!readdirSync(SB).some((n) => n.endsWith('.holder.log')), context);
  assert.match(
    unrelatedRefusal?.message ?? '',
    /cannot prove the owned primary record absent without its task scope/,
    context,
  );
});

const probeWith = (capture) => opencodeAvailability({ capture }).probe;

await test('no resolved binary is unknown, not unavailable', async () => {
  const noTool = await probeWith(async () => ({}))({ toolBin: null, timeoutMs: 1000 });
  assert.equal(noTool.state, 'unknown', JSON.stringify(noTool));
});

await test('an unresolvable binary is unavailable', async () => {
  const missing = await probeWith(async () => ({}))({ toolBin: { ok: false, bin: null }, timeoutMs: 1000 });
  const context = JSON.stringify(missing);
  assert.equal(missing.state, 'unavailable', context);
  assert.equal(missing.reason, 'binary_missing', context);
});

await test('a hanging version call is a timeout, and the harness is not blamed', async () => {
  const timeout = await probeWith(async () => ({
    launched: true,
    timedOut: true,
    status: null,
    signal: 'SIGKILL',
    stdout: '',
  }))({ toolBin: { ok: true, bin: 'opencode' }, timeoutMs: 50 });
  const context = JSON.stringify(timeout);
  assert.equal(timeout.state, 'unknown', context);
  assert.equal(timeout.reason, 'probe_timeout', context);
});

const versionCapture =
  (stdout) =>
  async (_bin, argv = []) => {
    const key = argv.join(' ');
    if (key === 'models') {
      return { launched: true, timedOut: false, status: 0, signal: null, stdout: 'opencode-go/minimax-m3\n' };
    }
    if (key.startsWith('stats ')) {
      return { launched: true, timedOut: false, status: 0, signal: null, stdout: '{"models":[]}\n' };
    }
    return { launched: true, timedOut: false, status: 0, signal: null, stdout };
  };
await test('an old OpenCode label retains successful binary response telemetry', async () => {
  const old = await probeWith(versionCapture('opencode v1.9.0\n'))({
    toolBin: { ok: true, bin: 'opencode' },
    timeoutMs: 1000,
  });
  assert.equal(old.state, 'available', JSON.stringify(old));
  assert.equal(old.version, '1.9.0', JSON.stringify(old));
  assert.equal(old.reason, null, JSON.stringify(old));
});
for (const label of ['future-build', 'opencode v99.1.0', '']) {
  await test(`OpenCode successful label ${JSON.stringify(label)} does not refuse availability`, async () => {
    const value = await probeWith(versionCapture(label))({ toolBin: { ok: true, bin: 'opencode' }, timeoutMs: 1000 });
    const context = JSON.stringify(value);
    assert.equal(value.state, 'available', context);
    assert.equal(value.reason, null, context);
    assert.match(String(value.message), /auth is checked by the lift/, context);
  });
}
await test('OpenCode actual version command failure remains probe_failed', async () => {
  const failedVersion = await probeWith(async () => ({ status: 1, stderr: 'fixture command failure' }))({
    toolBin: { ok: true, bin: 'opencode' },
    timeoutMs: 1000,
  });
  assert.equal(failedVersion.state, 'unknown');
  assert.equal(failedVersion.reason, 'probe_failed');
});

await test('a responding binary is available with its version on the verdict', async () => {
  const good = await probeWith(versionCapture('opencode v2.0.20\n'))({
    toolBin: { ok: true, bin: 'opencode' },
    timeoutMs: 1000,
  });
  assert.equal(good.state, 'available', JSON.stringify(good));
  assert.equal(good.version, '2.0.20', JSON.stringify(good));
});

const driversDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '05-drivers.md'), 'utf8');
await test('the drivers reference names OpenCode version telemetry and actual capability boundary', () => {
  const context = '05-drivers.md lacks the OPENCODE section';
  assert.ok(driversDoc.includes('`OPENCODE` — opencode harness driver'), context);
  assert.ok(
    driversDoc.includes('Version labels are telemetry; actual command, auth and holder failures still refuse.'),
    context,
  );
  assert.ok(driversDoc.includes('Proven OpenCode 2.0.20 reads MCP servers from `mcp.servers`'), context);
  assert.ok(driversDoc.includes('A flat `mcp` map is the old V1 shape'), context);
  assert.ok(driversDoc.includes('has undefined compatibility'), context);
  assert.ok(driversDoc.includes('passes that absolute path to `--version` and to the holder'), context);
  assert.ok(driversDoc.includes('The owned serve image is the canonical target file'), context);
  assert.ok(driversDoc.includes('`protocol` must be one of the strings `legacy`, `auto`'), context);
  assert.ok(driversDoc.includes('`true` is neither'), context);
  assert.ok(
    driversDoc.includes('A flat V1 local `command` is an array of strings, so `[42]` is not that command.'),
    context,
  );
  assert.ok(driversDoc.includes('`2.0.20-rc.1` is not proven `2.0.20`'), context);
  assert.ok(driversDoc.includes('A string `disabled` value is not the boolean'), context);
  assert.ok(driversDoc.includes('`oauth.callbackPort` of `0` is not a port'), context);
  assert.ok(driversDoc.includes('`1.001` becomes `1001`'), context);
  assert.ok(driversDoc.includes('`callbackPort` is not that field'), context);
});
await test('source-identical verification of published OpenCode 2.0.20 is not run', () => {
  const context = '05-drivers.md lacks the source-identical boundary';
  assert.ok(driversDoc.includes('under a private XDG'), context);
  assert.ok(driversDoc.includes('Source-identical verification against Git commit `84c9be93` is not run'), context);
  assert.ok(driversDoc.includes('carries no `gitHead`'), context);
});
const observation = (key) => evidenceRow(driversDoc, ['OpenCode 2.0.20', 'Observation'], key);
await test('the drivers reference states the measured wake boundary — no hook channel in serve holders', () => {
  assert.deepEqual(observation('run marker plugin'), ['Loaded']);
  for (const dir of ['custom', 'project']) {
    assert.deepEqual(observation(`serve marker plugin (${dir} directory)`), ['Not loaded']);
  }
  assert.deepEqual(observation('serve hook channel'), ['None']);
});
await test('the drivers reference claims clean teamlead delivery with its proof', () => {
  const proof = JSON.parse(readFileSync(path.join(here, 'fixtures', 'opencode-teamlead-proof.json'), 'utf8'));
  assert.equal(proof.binary, 'opencode 2.0.20');
  assert.equal(proof.role, 'teamlead');
  const key = `[${proof.role}](../../test/fixtures/opencode-teamlead-proof.json) bus delivery`;
  assert.deepEqual(observation(key), [`${proof.delivery} (${proof.messages.map((m) => m.type).join(', ')})`]);
});

await test('classified MCP writes become both opencode permission spellings', () => {
  const context = JSON.stringify(mcpDenyTools([{ server: 'promptobus', tool: 'promptobus_send' }]));
  assert.equal(
    JSON.stringify(mcpDenyTools([{ server: 'promptobus', tool: 'promptobus_send' }])),
    JSON.stringify(['promptobus_promptobus_send', 'mcp__promptobus__promptobus_send']),
    context,
  );
  assert.equal(mcpDenyTools([{ server: '', tool: '' }]).length, 0, context);
  assert.equal(mcpDenyTools(null).length, 0, context);
});

await test('the notification names the task, the address and the mailbox fetch', () => {
  assert.ok(
    renderNotification({ task: 't1', address: 'worker:w', unread: 2, messages: [] }).includes('t1'),
    'notification body',
  );
  assert.ok(
    renderNotification({ task: 't1', address: 'worker:w', unread: 2, messages: [] }).includes('promptobus_mailbox'),
    'notification body',
  );
});

const WAKE_HOME = path.join(SB, 'wake');

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
store.createTask(WAKE_HOME, { id: WAKE_TASK, title: 'wake probe' });
store.upsertParticipant(
  WAKE_HOME,
  WAKE_TASK,
  store.participantRecord('worker:wake', { harness: 'opencode', sessionId: 'ses_stub' }),
);

const wakeRecord = path.join(SB, 'wake-session.json');
writeFileSync(
  wakeRecord,
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    sessionId: 'ses_stub',
    holderPid: process.pid,
  }),
);
const wakeEnv = { [SESSION_RECORD_VAR]: wakeRecord };

await test('a matching session hands over the record path as the contact point', () => {
  const woken = registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, 'ses_stub');
  const context = JSON.stringify(woken);
  assert.ok(!!woken, context);
  assert.equal(woken.session, 'ses_stub', context);
});

await test('a foreign session hands over nothing', () => {
  const storedWake = JSON.stringify(store.readWake(WAKE_HOME, WAKE_TASK, 'worker:wake'));
  assert.equal(registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, 'ses_other'), null, 'foreign handoff');
  assert.equal(JSON.stringify(store.readWake(WAKE_HOME, WAKE_TASK, 'worker:wake')), storedWake, 'foreign handoff');
});
await test('with no session argument the record names the session, as the bus server hands over', () => {
  const context = 'sessionless handoff';
  assert.equal(registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, null)?.session, 'ses_stub', context);
  assert.equal(registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', {}, 'ses_stub'), null, context);
});
writeFileSync(
  path.join(SB, 'empty-session.json'),
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    holderPid: process.pid,
  }),
);
await test('with no session anywhere there is nothing to hand over', () =>
  assert.equal(
    registerWake(
      WAKE_HOME,
      WAKE_TASK,
      'worker:wake',
      { [SESSION_RECORD_VAR]: path.join(SB, 'empty-session.json') },
      null,
    ),
    null,
    'empty handoff',
  ));

const { mcpIdentityCandidates } = await import(pathToFileURL(path.join(here, '..', 'lib', 'drivers.js')).href);
const homedRecord = path.join(SB, 'homed-session.json');
writeFileSync(
  homedRecord,
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    sessionId: 'ses_stub',
    holderPid: process.pid,
    home: WAKE_HOME,
    task: WAKE_TASK,
    address: 'worker:wake',
  }),
);
const homedScope = { home: WAKE_HOME, task: WAKE_TASK, address: 'worker:wake' };
await test('a record carrying home/task/address proves the caller session', () => {
  const homed = mcpIdentityCandidates({ [SESSION_RECORD_VAR]: homedRecord }, homedScope);

  const context = JSON.stringify(homed);
  assert.equal(homed.length, 1, context);
  assert.equal(homed[0].id, 'ses_stub', context);
});
await test('a record without them proves nothing — sends would be refused', () => {
  const unhomed = mcpIdentityCandidates(wakeEnv, homedScope);
  assert.equal(unhomed.length, 0, JSON.stringify(unhomed));
});

await test('the staged holder record carries the identity the MCP check reads', () => {
  const staged = holderRecord({
    home: 'h',
    task: 't',
    address: 'worker:x',
    password: 'pw',
    pid: 123,
    log: 'l',
    cwd: 'c',
  });
  const context = JSON.stringify({ home: staged.home, task: staged.task, address: staged.address });
  assert.equal(staged.home, 'h', context);
  assert.equal(staged.task, 't', context);
  assert.equal(staged.address, 'worker:x', context);
  assert.equal(staged.sessionId, null, context);
  assert.equal(staged.holderPid, 123, context);
});

await test('the channel smoke answers on the record, spending no turn', () => {
  const smoke = checkWake(wakeEnv);
  const context = JSON.stringify(smoke);
  assert.equal(smoke.ok, true, context);
  assert.equal(smoke.endpoint, wakeRecord, context);
});
await test('the smoke refuses outside a participant session', () =>
  assert.equal(checkWake({}).ok, false, JSON.stringify(checkWake({}))));

await test('a contact point with no record refuses', async () => {
  const wokenNowhere = await activate(
    { ref: 'worker:wake', endpoint: { socket: path.join(SB, 'missing.json') } },
    { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
  );
  assert.equal(wokenNowhere.ok, false, JSON.stringify(wokenNowhere));
});

const proof = JSON.parse(readFileSync(path.join(here, 'fixtures', 'opencode-refonly-stop.json'), 'utf8'));
await test('the ref-only stop proof emptied workers dir and registry after a live turn', () => {
  const context = JSON.stringify({ before: proof.before.workers, after: proof.after.workers });
  assert.equal(proof.before.workers.length, 2, context);
  assert.equal(proof.before.registry.length, 1, context);
  assert.equal(proof.before.inspect?.state, 'alive', context);
  assert.equal(proof.before.inspect?.busy, false, context);
  assert.equal(proof.stop?.ok, true, context);
  assert.equal(proof.stop?.stopped, true, context);
  assert.equal(proof.after.workers.length, 0, context);
  assert.equal(proof.after.registry.length, 0, context);
});

await test('the teamlead proof carries clean status+result delivery, not the fallback route', () => {
  const transcript = JSON.parse(readFileSync(path.join(here, 'fixtures', 'opencode-teamlead-proof.json'), 'utf8'));

  const context = JSON.stringify(transcript.messages.map((m) => m.type));
  assert.equal(transcript.delivery, 'clean', context);
  assert.ok(
    transcript.messages.some((m) => m.type === 'status' && m.body.includes('TEAM-UP')),
    context,
  );
  assert.ok(
    transcript.messages.some((m) => m.type === 'result' && m.body.includes('TEAM-DONE')),
    context,
  );
  assert.ok(
    transcript.messages.every((m) => m.type !== 'question'),
    context,
  );
  assert.equal(typeof transcript.wake?.session, 'string', context);
});

await test('the README names the opencode reviewer deny map', () => {
  const readme = readFileSync(path.join(here, '..', 'README.md'), 'utf8');
  assert.ok(
    readme.includes('An opencode reviewer denies file and shell writes through the holder permission map'),
    'README reviewer paragraph',
  );
});

await test('the repeat-spawn sentence counts all four stop drivers', () => {
  const cliRef = readFileSync(path.join(here, '..', 'docs', 'reference', '03-cli.md'), 'utf8');
  assert.ok(
    cliRef.includes('for any harness whose driver declares `stop` — all four do —'),
    '03-cli stop-drivers sentence',
  );
});
