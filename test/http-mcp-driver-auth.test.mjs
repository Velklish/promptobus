import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { codexMcpName, codexMcpServers } from '../lib/codex-session.js';
import { codexDriver, codexHomeConfig } from '../lib/driver-codex.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { prepare as prepareOpenCode } from '../lib/driver-opencode.js';
import { readPrivate, writePrivate } from '../lib/service-state.js';
import { bindManagedNativeStart, REGISTRY } from '../lib/drivers.js';
import { managedServiceServers, registerManagedServiceLaunch } from '../lib/service-launch.js';
import { nativeBindingField, nativeBindingId, nativeBindingOf } from '../lib/service-grant.js';
import { parseHomeToml } from './harness-codex.mjs';

const root = makeSandbox('promptobus-driver-http-auth-');
const prefix = 'consumer-';
const auth = Object.freeze({
  type: 'http',
  url: 'http://127.0.0.1:12345/mcp/bus',
  headers: Object.freeze({ 'X-Static': 'literal-header' }),
  bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
  env_http_headers: Object.freeze({ 'X-Client': 'PROMPTOBUS_CLIENT_ID' }),
  disabled_tools: Object.freeze(['write_entry']),
});
const stdio = Object.freeze({
  command: 'node',
  args: Object.freeze(['bus.mjs']),
  env: Object.freeze({ MODE: 'fixture' }),
});
const servers = Object.freeze({ catalog: auth, promptobus: stdio });
const context = {
  ref: 'worker:auth',
  role: 'worker',
  prompt: 'inspect',
  cwd: root,
  model: 'fixture-model',
  mcp: { servers },
  addDirs: [],
  permissionMode: null,
  mcpConfigPath: path.join(root, 'mcp.json'),
  settingsPath: path.join(root, 'settings.json'),
  env: {
    PROMPTOBUS_CODEX_HOME: path.join(root, 'codex-state'),
    PROMPTOBUS_CURSOR_HOME: path.join(root, 'cursor-state'),
  },
};

test('Codex preserves literal HTTP auth references, headers, namespaces and denied tools', () => {
  const before = JSON.stringify(servers);
  const converted = codexMcpServers(servers, prefix);
  const entry = converted.servers[codexMcpName('catalog', prefix)];
  assert.deepEqual(entry, {
    url: auth.url,
    http_headers: auth.headers,
    bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
    env_http_headers: { 'X-Client': 'PROMPTOBUS_CLIENT_ID' },
    disabled_tools: ['write_entry'],
  });
  assert.notStrictEqual(converted.servers, servers);
  assert.notStrictEqual(entry.http_headers, auth.headers);
  assert.notStrictEqual(entry.env_http_headers, auth.env_http_headers);
  assert.deepEqual(converted.servers[codexMcpName('promptobus', prefix)], stdio);
  assert.deepEqual(converted.skipped, []);
  assert.equal(JSON.stringify(servers), before);
  entry.env_http_headers['X-Client'] = 'OTHER_ENV_NAME';
  assert.equal(auth.env_http_headers['X-Client'], 'PROMPTOBUS_CLIENT_ID');
});

test('Codex native streamable_http descriptors retain native header maps', () => {
  const headers = Object.freeze({ Authorization: 'Bearer literal' });
  const entry = codexMcpServers(
    { native: { ...auth, type: 'streamable_http', headers: undefined, http_headers: headers } },
    prefix,
  ).servers[codexMcpName('native', prefix)];
  assert.deepEqual(entry.http_headers, headers);
  assert.notStrictEqual(entry.http_headers, headers);
  assert.equal(entry.bearer_token_env_var, auth.bearer_token_env_var);
  assert.deepEqual(entry.env_http_headers, auth.env_http_headers);
});

test('Codex prepare feeds authenticated HTTP entries into private-home TOML', () => {
  const before = JSON.stringify(servers);
  const plan = codexDriver.prepare(context);
  const converted = codexMcpServers(plan.mcpConfig.mcpServers, prefix);
  const text = codexHomeConfig({ servers: converted.servers });
  const tables = parseHomeToml(text).mcp_servers;
  assert.deepEqual(tables[codexMcpName('catalog', prefix)], {
    url: auth.url,
    http_headers: auth.headers,
    bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
    env_http_headers: { 'X-Client': 'PROMPTOBUS_CLIENT_ID' },
    disabled_tools: ['write_entry'],
  });
  assert.deepEqual(tables[codexMcpName('promptobus', prefix)], plan.mcpConfig.mcpServers.promptobus);
  assert.equal(JSON.stringify(servers), before);
});

test('OpenCode prepare writes oauth:false and literal HTTP headers without changing stdio', () => {
  const remote = Object.freeze({
    url: auth.url,
    oauth: false,
    headers: Object.freeze({ Authorization: 'Bearer {env:PROMPTOBUS_CLIENT_TOKEN}' }),
  });
  const input = Object.freeze({
    catalog: remote,
    promptobus: stdio,
    automatic: Object.freeze({ url: 'https://example.invalid/mcp' }),
  });
  const before = JSON.stringify(input);
  const plan = prepareOpenCode({ ...context, permissionMode: 'auto', mcp: { servers: input } });
  const written = JSON.parse(plan.files.find((file) => file.path === context.mcpConfigPath).text);
  assert.deepEqual(written.mcp.servers.catalog, { type: 'remote', ...remote });
  assert.deepEqual(written.mcp.servers.promptobus, {
    type: 'local',
    command: ['node', 'bus.mjs'],
    environment: stdio.env,
  });
  assert.deepEqual(written.mcp.servers.automatic, { type: 'remote', url: 'https://example.invalid/mcp' });
  assert.notStrictEqual(plan.mcpConfig.mcp.servers, input);
  assert.equal(JSON.stringify(input), before);
});

test('Claude prepare retains HTTP headersHelper and headers in its written config', () => {
  const remote = Object.freeze({
    type: 'http',
    url: auth.url,
    headersHelper: '/owned/get-headers',
    headers: Object.freeze({ 'X-Client': '${PROMPTOBUS_CLIENT_ID}' }),
  });
  const input = Object.freeze({ promptobus: remote });
  const plan = claudeDriver.prepare({ ...context, model: 'opus', permissionMode: 'auto', mcp: { servers: input } });
  const written = JSON.parse(plan.files.find((file) => file.path === context.mcpConfigPath).text);
  assert.equal(written.mcpServers.promptobus.headersHelper, remote.headersHelper);
  assert.deepEqual(written.mcpServers.promptobus.headers, remote.headers);
  assert.notStrictEqual(plan.mcpConfig.mcpServers, input);
  assert.equal(input.promptobus, remote);
});

test('managedServiceServers and nativeBinding contract support registered drivers with threadId or sessionId', () => {
  const credential = {
    busUrl: 'http://127.0.0.1:45678/mcp/bus',
    filesUrl: 'http://127.0.0.1:45678/mcp/reviewer_files',
  };
  const customDriver = {
    ...cursorDriver,
    id: 'fake-auth',
    capabilities: { ...cursorDriver.capabilities, managedHttp: true },
    options: { ...cursorDriver.options, nativeBindingField: 'threadId' },
    managedHttpServer: ({ url, tokenVariable }) => ({
      type: 'http',
      url,
      headers: { 'X-Custom-Auth': `Bearer ${'${' + tokenVariable + '}'}` },
    }),
    verifyManagedToolCall: (nativeId, params) =>
      params?._meta?.threadId === nativeId ? null : 'Fake auth requires params._meta.threadId',
  };
  REGISTRY.drivers['fake-auth'] = customDriver;
  try {
    const customServers = managedServiceServers('fake-auth', credential, 'CUSTOM_TOKEN');
    assert.deepEqual(customServers.promptobus, {
      type: 'http',
      url: credential.busUrl,
      headers: { 'X-Custom-Auth': 'Bearer ${CUSTOM_TOKEN}' },
    });
    assert.deepEqual(customServers.reviewer_files, {
      type: 'http',
      url: credential.filesUrl,
      headers: { 'X-Custom-Auth': 'Bearer ${CUSTOM_TOKEN}' },
    });
    assert.equal(nativeBindingField(customDriver), 'threadId');
    const bound = nativeBindingOf({ kind: 'fake-auth', state: 'bound', threadId: 'fake-thr-1' });
    assert.equal(nativeBindingId(bound), 'fake-thr-1');
    assert.equal(customDriver.verifyManagedToolCall('fake-thr-1', { _meta: { threadId: 'fake-thr-1' } }), null);
    assert.match(
      customDriver.verifyManagedToolCall('fake-thr-1', { _meta: { threadId: 'wrong-thr' } }) ?? '',
      /threadId/,
    );
    const defaultDriver = {
      ...cursorDriver,
      id: 'fake-default-http',
      capabilities: { ...cursorDriver.capabilities, managedHttp: true },
      options: { ...cursorDriver.options, nativeBindingField: undefined },
      managedHttpServer: undefined,
    };
    REGISTRY.drivers['fake-default-http'] = defaultDriver;
    const defaultServers = managedServiceServers(defaultDriver, credential);
    assert.deepEqual(defaultServers.promptobus, {
      type: 'http',
      url: credential.busUrl,
      headers: { Authorization: 'Bearer ${PROMPTOBUS_CLIENT_TOKEN}' },
    });
    const sessionBound = nativeBindingOf({ kind: 'fake-default-http', state: 'bound', sessionId: 'fake-ses-1' });
    assert.equal(nativeBindingId(sessionBound), 'fake-ses-1');
  } finally {
    delete REGISTRY.drivers['fake-auth'];
    delete REGISTRY.drivers['fake-default-http'];
  }
});

test('Cursor prepare retains HTTP Authorization references in its written config', () => {
  const remote = Object.freeze({
    url: auth.url,
    headers: Object.freeze({ Authorization: 'Bearer ${env:PROMPTOBUS_CLIENT_TOKEN}' }),
  });
  const input = Object.freeze({ promptobus: remote });
  const plan = cursorDriver.prepare({ ...context, permissionMode: 'force', mcp: { servers: input } });
  const written = JSON.parse(plan.files.find((file) => file.path === path.join(root, '.cursor', 'mcp.json')).text);
  assert.deepEqual(written.mcpServers.promptobus.headers, remote.headers);
  assert.equal(written.mcpServers.promptobus.url, remote.url);
  assert.notStrictEqual(plan.mcpConfig.mcpServers, input);
  assert.equal(input.promptobus, remote);
});

for (const [kind, field, recordField] of [
  ['claude', 'sessionId', 'sessionId'],
  ['cursor', 'sessionId', 'chatId'],
  ['codex', 'threadId', 'threadId'],
  ['opencode', 'sessionId', 'sessionId'],
]) {
  test(`${kind} binds ${recordField} only through grant.${field}`, () => {
    const driver = REGISTRY.drivers[kind];
    assert.equal(driver.options.mcpIdentity?.idField ?? 'sessionId', recordField);
    const wrong = field === 'threadId' ? 'sessionId' : 'threadId';
    const bound = { kind, state: 'bound', [field]: 'owned' };
    assert.equal(nativeBindingId(nativeBindingOf(bound)), 'owned');
    const mismatched = { kind, state: 'bound', [wrong]: 'other' };
    assert.throws(() => nativeBindingOf(mismatched), /Invalid native binding/);
    assert.equal(nativeBindingId(mismatched), null);
    assert.equal(nativeBindingId({ ...bound, [wrong]: 'other' }), null);
    assert.equal(nativeBindingId({ ...bound, kind: 'missing' }), null);
  });
}

test('external hook driver without bindManagedStart cannot upgrade a legacy transcript into a binding', async (t) => {
  const harness = 'external-hook';
  REGISTRY.drivers[harness] = { ...claudeDriver, id: harness, bindManagedStart: undefined };
  t.after(() => delete REGISTRY.drivers[harness]);
  await assert.rejects(
    registerManagedServiceLaunch({}, { driver: REGISTRY.drivers[harness], launch: {} }),
    /requires bindManagedStart/,
  );
  const record = path.join(realpathSync(root), 'legacy.json');
  const owned = {
    home: root,
    task: 'legacy-t20261101-000000',
    address: 'worker:legacy',
    ref: 'legacy',
    launchId: 'old',
  };
  const legacy = { ...owned, sessionId: 'owned', nativeStartEvidence: { transcript: record } };
  writePrivate(record, legacy);
  assert.throws(
    () =>
      bindManagedNativeStart({
        ...owned,
        record,
        harness,
        nativeId: 'owned',
        deferTaskBinding: true,
        transcript: record,
      }),
    /requires bindManagedStart/,
  );
  assert.deepEqual(readPrivate(record), legacy);
});
