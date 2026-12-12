import './home.mjs';
// The cached status observations still use their generated-source fixture.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ManagedNativeRevisionDrift } from '../lib/native-admission.js';
import { readPrivate, writePrivate } from '../lib/service-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestWorkspace, managedWorkspace, during } from './service-mcp-request-fixture.mjs';

const source = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8');
const cacheStart = source.indexOf('    const cachedObservation =');
const cache = source.slice(cacheStart, source.indexOf('    const requireProcessLifetime =', cacheStart));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const observeLifetimes = (verdict, overrides = {}) => {
  let clock = 0,
    loads = 0;
  const observed = new Map(),
    dependencies = {
      observed,
      TICK_MS: 1000,
      pendingObservations: new Set(),
      Date: { now: () => clock },
      processStateAsync: async () => {
        loads += 1;
        return verdict();
      },
      recordVersion: (file) => ({ file, version: 1 }),
      sameRecordVersion: () => true,
      managedParticipant: () => ({}),
      paths: { home: '/owned' },
      participantSession: (_participant, snapshot) => snapshot,
      warden: {
        observe: async () => {
          loads += 1;
          return verdict();
        },
      },
      ...overrides,
    };
  const managedState = new Function(...Object.keys(dependencies), `${cache}; return managedState;`)(
    ...Object.values(dependencies),
  );
  const tick = async (observe, grant) => {
    const state = observe(grant);
    clock += 1;
    await flush();
    return state;
  };
  return {
    managedState,
    observed,
    tick,
    loads: () => loads,
    advance: (ms) => {
      clock += ms;
    },
  };
};
const processGrant = (pid, birth) => ({ id: 'owned-process', lifetime: { kind: 'process', process: { pid, birth } } });
const aliasedTicks = async (verdict, grants, observe = 'process') => {
  const fixture = observeLifetimes(verdict),
    states = [];
  for (const grant of grants) {
    const run = (target) =>
      observe === 'process' ? fixture.managedState.process(target) : fixture.managedState.managed(target, {});
    states.push(await fixture.tick(run, grant));
    fixture.advance(1001);
  }
  return { states, loads: fixture.loads() };
};
const dead = processGrant(4242, 'v2:linux:boot:ns:100');
const managed = { id: 'owned-managed', lifetime: { kind: 'managed', record: '/owned/launch' } };
for (const [kind, verdict, states, loads] of [
  ['process', 'dead', ['unknown', 'dead', 'dead', 'dead', 'dead'], 1],
  ['process', 'alive', ['unknown', 'unknown', 'unknown'], 3],
  ['process', 'unknown', ['unknown', 'unknown', 'unknown'], 3],
  ['managed', 'dead', ['unknown', 'unknown', 'unknown'], 3],
]) {
  test(`${kind} status after cache expiry: ${verdict}`, async () => {
    const grants = states.map(() => (kind === 'managed' ? managed : dead));
    assert.deepEqual(await aliasedTicks(() => verdict, grants, kind), { states, loads });
  });
}
for (const [field, replacement] of [
  ['PID', processGrant(4243, 'v2:linux:boot:ns:100')],
  ['birth', processGrant(4242, 'v2:linux:boot:ns:200')],
  ['PID and birth', processGrant(4243, 'v2:linux:boot:ns:200')],
]) {
  test(`a changed ${field} under the same client ID cannot inherit a dead observation`, async () => {
    let identity = 0;
    const observed = await aliasedTicks(() => (identity++ === 0 ? 'dead' : 'alive'), [dead, dead, replacement]);
    assert.deepEqual(observed, { states: ['unknown', 'dead', 'unknown'], loads: 2 });
  });
}
test('CLI reference distinguishes status from authority and warns about partial effects', () => {
  const cli = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
  assert.ok(cli.includes('Status observations do not authorize operations.'));
  assert.ok(cli.includes('A later refusal may follow a partial effect:'));
});

const version = '2025-06-18';
const init = { id: 1, method: 'initialize', params: { protocolVersion: version } };
const initialized = { method: 'notifications/initialized' };
const expired = { status: 401, body: { error: 'Client binding is absent or expired' } };
const missing = { status: 404, body: { error: 'MCP session not found' } };
for (const endpoint of ['bus', 'reviewer_files']) {
  test(`${endpoint} session admission, replay and revocation`, async () => {
    const { fixture, paths, sample, tool } = requestWorkspace();
    const { grant, file, request } = fixture();
    let reads = 0;
    const unread = {
      readBody: () => {
        reads++;
        return init;
      },
    };
    assert.deepEqual(
      await request(endpoint, init, null, { ...unread, headers: { authorization: 'Bearer unknown' } }),
      expired,
    );
    writePrivate(file, { ...grant, lifetime: { kind: 'reservation', expiresAt: 1 } });
    const denied = await request(endpoint, init, null, unread);
    assert.ok(
      reads === 0 &&
        isDeepStrictEqual(denied, { status: 401, body: { error: 'Client lifetime is already expired or replaced' } }),
      `${endpoint}: invalid bearer and expired lifetime refuse before body`,
    );

    writePrivate(file, {
      ...grant,
      nativeBinding: { kind: 'codex', state: 'pending' },
      lifetime: { kind: 'reservation', expiresAt: 1 },
    });
    const pending = await request(endpoint, init, null, unread);
    const malformed = await request(endpoint, init, null, {
      ...unread,
      headers: { 'mcp-protocol-version': 'invalid' },
    });
    assert.ok(
      reads === 0 &&
        [pending, malformed].every((reply) =>
          isDeepStrictEqual(reply, { status: 401, body: { error: 'Client lifetime is already expired or replaced' } }),
        ),
      `${endpoint}: expired pending reservation precedes headers and lazy reader`,
    );

    writePrivate(file, grant);
    const opened = await request(endpoint, init),
      session = opened.headers?.['mcp-session-id'];
    assert.equal(opened.status, 200, JSON.stringify(opened));
    assert.ok(session);
    assert.equal(opened.body.result.protocolVersion, version);
    assert.equal(opened.body.result.serverInfo.name, endpoint === 'bus' ? 'promptobus' : 'promptobus-reviewer-files');
    assert.deepEqual(
      await request(endpoint, null, randomUUID(), {
        ...unread,
        method: 'PUT',
        headers: { 'mcp-protocol-version': 'invalid' },
      }),
      { status: 400, body: { error: 'Unsupported MCP protocol version' } },
    );
    assert.deepEqual(await request(endpoint, null, session, { ...unread, method: 'PUT' }), {
      status: 405,
      body: { error: 'MCP requires POST' },
    });
    assert.deepEqual(
      await request(endpoint, null, session, { ...unread, headers: { accept: '', 'content-type': 'text/plain' } }),
      { status: 415, body: { error: 'MCP requires application/json' } },
    );
    assert.deepEqual(await request(endpoint, null, session, { ...unread, headers: { accept: 'application/json' } }), {
      status: 406,
      body: { error: 'MCP client must accept JSON and event streams' },
    });
    assert.deepEqual(await request(endpoint, { method: 'tools/list', id: 3 }, session), {
      status: 400,
      body: { error: 'MCP session has not completed initialization' },
    });
    assert.deepEqual(await request(endpoint, { method: 'ping', id: 3 }, session), {
      status: 200,
      headers: {},
      body: { jsonrpc: '2.0', id: 3, result: {} },
    });
    assert.deepEqual(await request(endpoint, initialized, session), { status: 202 });
    const listed = await request(endpoint, { method: 'tools/list', id: 4 }, session);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.result.tools.length);
    assert.deepEqual(await request(endpoint, null, session, { ...unread, method: 'GET' }), {
      status: 405,
      headers: { allow: 'POST, DELETE' },
      body: { error: 'SSE is not offered' },
    });
    assert.deepEqual(
      await request(endpoint === 'bus' ? 'reviewer_files' : 'bus', null, session, { ...unread, method: 'DELETE' }),
      missing,
    );
    assert.deepEqual(
      await request(endpoint, null, session, {
        ...unread,
        method: 'DELETE',
        headers: { 'mcp-protocol-version': '2025-03-26' },
      }),
      { status: 400, body: { error: 'Unsupported or mismatched MCP protocol version' } },
    );
    writeFileSync(sample, 'original content');
    const first = await request(endpoint, tool, session),
      directory = path.join(paths.requests, session);
    assert.equal(first.status, 200);
    const [name] = readdirSync(directory),
      receipt = path.join(directory, name),
      completed = readPrivate(receipt);
    assert.equal(completed.state, 'completed');
    if (endpoint === 'reviewer_files') {
      writeFileSync(sample, 'updated content');
      assert.match(JSON.stringify((await request(endpoint, tool, session)).body.result), /updated content/);
    } else {
      const saved = {
        ...completed.response,
        result: { isError: true, content: [{ type: 'text', text: 'saved outcome' }] },
      };
      writePrivate(receipt, { ...completed, response: saved });
      assert.ok(
        isDeepStrictEqual((await request(endpoint, tool, session)).body, saved),
        'bus replay selects the synthetic completed receipt body',
      );

      writePrivate(receipt, { digest: completed.digest, state: 'started', readOnly: false });
      assert.deepEqual(await request(endpoint, tool, session), {
        status: 409,
        body: { error: 'The earlier request outcome is uncertain; inspect the journal instead of repeating it' },
      });
    }
    assert.deepEqual(await request(endpoint, { ...tool, params: { name: 'other' } }, session), {
      status: 409,
      body: { error: 'This request id was already used for different arguments' },
    });
    assert.deepEqual(await request(endpoint, null, session, { ...unread, method: 'DELETE' }), { status: 204 });
    assert.deepEqual(await request(endpoint, null, session, unread), missing);
    assert.ok(reads === 0 && !existsSync(directory), `${endpoint}: session flow, replay and ordinary receipt cleanup`);
  });
}

for (const [endpoint, expectedTool, foreignTool] of [
  ['bus', 'promptobus_send', 'read_file'],
  ['reviewer_files', 'read_file', 'promptobus_send'],
]) {
  test(`${endpoint} keeps its tool set during a client rewrite`, async () => {
    const { fixture, tool } = requestWorkspace();
    const { request, grant, file } = fixture({ nativeBinding: { kind: 'codex', state: 'pending' } });
    const opened = await request(endpoint, init),
      session = opened.headers['mcp-session-id'];
    assert.deepEqual(await request(endpoint, initialized, session), { status: 202 });
    assert.equal((await request(endpoint, tool, session)).status, 403);
    const result = await during(
      (wait) =>
        request(endpoint, null, session, {
          readBody: async () => {
            await wait();
            return { jsonrpc: '2.0', method: 'tools/list', id: 3 };
          },
        }),
      () => writePrivate(file, { ...grant, nativeBinding: { kind: 'codex', state: 'bound', threadId: 'realized' } }),
    );
    const names = result.body?.result?.tools?.map((entry) => entry.name) ?? [];
    assert.ok(
      result.status === 200 && result.body.id === 3 && names.includes(expectedTool) && !names.includes(foreignTool),
      `${endpoint}: realization during body read returns its own catalog`,
    );
  });
}

for (const kind of ['standalone', 'BB']) {
  test(`${kind} receipt survives session deletion`, async () => {
    const { fixture, paths, root, runtime, tool } = requestWorkspace();
    const nonce = randomUUID(),
      launch = path.join(paths.directory, `standalone-launch-${nonce}.json`);
    const { grant, request } = fixture({
      ...(kind === 'BB' ? { bbRootNonce: nonce } : { rootLaunch: { file: launch, nonce } }),
      lifetime: { kind: 'process', process: { pid: process.pid, birth: 'fixture' } },
      nativeBinding: { kind: 'codex', state: 'bound', threadId: 'owned' },
    });
    if (kind === 'standalone')
      writePrivate(launch, {
        schemaVersion: 1,
        root,
        home: paths.home,
        runtime,
        nonce,
        cwd: root,
        profile: 'fixture',
        process: grant.lifetime.process,
        expiresAt: Date.now() + 60000,
        clientId: grant.id,
        nativeId: 'owned',
        resumeNativeId: null,
        phase: 'bound',
        revoked: false,
        plan: null,
      });
    const opened = await request('bus', init),
      session = opened.headers?.['mcp-session-id'];
    assert.ok(session, JSON.stringify(opened));
    await request('bus', initialized, session);
    assert.equal((await request('bus', tool, session)).status, 403);
    const result = await request('bus', { ...tool, params: { ...tool.params, _meta: { threadId: 'owned' } } }, session);
    const directory = path.join(paths.requests, `root-${nonce}`, session);
    assert.equal(result.status, 200, JSON.stringify(result));
    const [name] = readdirSync(directory);
    assert.deepEqual(await request('bus', null, session, { method: 'DELETE' }), { status: 204 });
    assert.equal(
      readPrivate(path.join(directory, name)).state,
      'completed',
      `${kind} nonce-keyed receipt survives session deletion`,
    );
  });
}

test('revocation during initialization prevents publication', async () => {
  const { fixture, paths } = requestWorkspace();
  const { grant, file, request } = fixture();
  const opened = await request('bus', init),
    session = opened.headers['mcp-session-id'];
  const result = await during(
    (wait) =>
      request('bus', initialized, session, {
        readBody: async () => {
          await wait();
          return { jsonrpc: '2.0', ...initialized };
        },
      }),
    () => writePrivate(file, { ...grant, token: randomUUID() }),
  );
  assert.ok(
    result.status === 401 && !readPrivate(path.join(paths.sessions, `${session}.json`)).initialized,
    'replacement during body read cannot initialize session',
  );
});

test('refused initialization leaves session storage unchanged', async () => {
  const { fixture, paths } = requestWorkspace();
  const { hooks, file, request } = fixture(),
    before = readdirSync(paths.sessions);
  const result = await during(
    (wait) => {
      hooks.host = async () => {
        await wait();
        return {};
      };
      return request('bus', init);
    },
    () => rmSync(file),
  );
  assert.ok(
    result.status === 401 && result.body.error === expired.body.error,
    'revocation during Host creation precedes Host inspection and rolls back provisional session',
  );

  assert.deepEqual(readdirSync(paths.sessions), before);
});

for (const change of ['revocation', 'launch replacement']) {
  test(`before dispatch: ${change}`, async () => {
    const { fixture, lifetime, publish, paths } = managedWorkspace();
    let calls = 0;
    const { grant, file, request } = fixture({ lifetime }, () => ({
      handle(message) {
        if (message.method === 'tools/call') calls++;
        return { jsonrpc: '2.0', id: message.id, result: {} };
      },
    }));
    const opened = await request('bus', init),
      session = opened.headers?.['mcp-session-id'];
    assert.ok(session, JSON.stringify(opened));
    assert.deepEqual(await request('bus', initialized, session), { status: 202 });
    const message = { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'fixture_count' } };
    const reply = await during(
      (wait) =>
        request('bus', null, session, {
          readBody: async () => {
            await wait();
            return message;
          },
        }),
      () => (change === 'revocation' ? rmSync(file) : publish({ launchId: 'other-launch' })),
    );
    const expected =
      change === 'revocation'
        ? expired
        : { status: 401, body: { error: 'Managed lifetime has no matching task, participant and launch record' } };
    assert.ok(
      isDeepStrictEqual(reply, expected) && calls === 0 && !existsSync(path.join(paths.requests, session)),
      `managed tool body: ${change} refuses before invocation or started receipt`,
    );

    writePrivate(file, grant);
    publish({});
    assert.equal((await request('bus', message, session)).status, 200);
    assert.equal(calls, 1);
  });
}
for (const [scenario, ...expected] of [
  ['first drift', 400, 2, 1],
  ['persistent drift', 409, 3, 0],
  ['identity between attempts', 409, 1, 0],
  ['unavailable', 500, 1, 0],
]) {
  test(`managed proof: ${scenario}`, async () => {
    const { fixture, lifetime, identity } = managedWorkspace();
    const { request, hooks } = fixture({ lifetime });
    let proofs = 0,
      observations = 0;
    const response = await during(
      (wait) => {
        hooks.native = async () => {
          proofs++;
          if (proofs === 1) await wait();
          if (scenario === 'unavailable') throw new Error('native proof unavailable');
          if (proofs === 1 || scenario === 'persistent drift') throw new ManagedNativeRevisionDrift();
        };
        hooks.observe = () => {
          observations++;
          return { reporter: { state: 'alive' } };
        };
        return request('bus', null, null, { method: 'GET' });
      },
      () => {
        if (scenario === 'identity between attempts') identity('replacement');
      },
    );
    assert.deepEqual([response.status, proofs, observations], expected);
  });
}
for (const [scenario, ...expected] of [
  ['revoked', 401, 1, 0],
  ['identity', 409, 1, 0],
  ['dead', 401, 1, 0],
  ['unknown', 503, 1, 0],
  ['one revision', 400, 2, 0],
  ['sustained revision', 409, 3, 0],
]) {
  test(`managed observation: ${scenario}`, async () => {
    const { fixture, lifetime, identity, publish } = managedWorkspace();
    const { request, file, hooks } = fixture({ lifetime });
    let observations = 0,
      reads = 0;
    const response = await during(
      (wait) => {
        hooks.observe = async () => {
          observations++;
          if (observations === 1) await wait();
          if (scenario === 'sustained revision') publish({ observations });
          return { reporter: { state: scenario === 'dead' ? 'gone' : scenario === 'unknown' ? 'unknown' : 'alive' } };
        };
        return request('bus', null, null, {
          method: 'GET',
          readBody: () => {
            reads++;
          },
        });
      },
      () => {
        if (scenario === 'revoked') rmSync(file);
        if (scenario === 'identity') identity('replacement');
        if (scenario === 'one revision') publish({ revision: 2 });
      },
    );
    assert.deepEqual([response.status, observations, reads], expected);

    if (scenario === 'sustained revision') assert.match(response.body.error, /exhausted 3/);
  });
}
test('reviewer retries require current operation authority', async () => {
  const { fixture, lifetime, identity, publish, paths, task, tool } = managedWorkspace();
  const { request, hooks, file } = fixture({ lifetime });
  const opened = await request('reviewer_files', init),
    session = opened.headers?.['mcp-session-id'];
  assert.ok(session, JSON.stringify(opened));
  await request('reviewer_files', initialized, session);
  const lock = path.join(paths.home, 'tasks', task, '.lock'),
    receipts = path.join(paths.requests, session);
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid: process.pid, nonce: 'held' }));
  try {
    const busy = await request('reviewer_files', tool, session);
    assert.ok(
      busy.status === 503 && /did not enter its journal/.test(busy.body.error) && !existsSync(receipts),
      'occupied task lock refuses before creating a receipt',
    );
  } finally {
    rmSync(lock, { recursive: true });
  }
  hooks.final = () => publish({ lastEvent: 'changed without a bound Codex client' });
  const drifted = await request('reviewer_files', tool, session);
  assert.ok(
    drifted.status === 409 && /returned fence: dispatch/.test(drifted.body.error) && !existsSync(receipts),
    'returned fence rejects record drift without Codex telemetry authority',
  );

  hooks.final = () => identity('replacement');
  const swapped = await request('reviewer_files', tool, session);
  assert.ok(
    swapped.status === 409 && /dispatch: participant identity/.test(swapped.body.error) && !existsSync(receipts),
    'returned fence rejects a replaced participant without retry',
  );

  identity('original');
  hooks.final = () => rmSync(file, { force: true });
  const denied = await request('reviewer_files', tool, session);
  assert.ok(
    denied.status === 401 && !existsSync(receipts),
    'synchronous journal authority rechecks grant before invoking tool',
  );
});
