import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { managedRpc } from './fixtures/managed-rpc.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { request } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { registryOf } from '../dist/index.js';
import { mcpTools } from '../dist/mcp/tools.js';
import { runWorkspaceService } from '../lib/service.js';
import { registerServiceClient, revokeServiceClient, serviceControl } from '../lib/service-client.js';
import {
  readDiscovery,
  readPrivate,
  recordVersion,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import {
  bus,
  createTask,
  participantOf,
  participantRecord,
  readTask,
  readWake,
  strictTaskFacts,
  upsertParticipant,
} from '../lib/store.js';
import { resolveSessionIdentity } from '../lib/drivers.js';
import {
  publishCodexNativeAdmission,
  readSession,
  sessionFile as codexSessionFile,
  writeSession,
} from '../lib/codex-session.js';
import { REVIEW_FILE_TOOLS } from '../lib/reviewer-files.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

if (!['darwin', 'linux'].includes(process.platform)) {
  test('Codex HTTP native binding', { skip: 'This platform has no implemented process-birth observer' });
} else {
  const root = realpathSync(makeSandbox('promptobus-shared-service-native-'));
  const privateHome = makeServiceTestDirectory('pbsvc-');
  const home = path.join(root, '.promptobus'),
    readRoot = path.join(root, 'review');
  const task = 'native-binding-t20261030-000000',
    nativeId = 'native-thread-one';
  const binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const env = {
    ...process.env,
    PROMPTOBUS_SERVICE_HOME: privateHome,
    PROMPTOBUS_HOME: home,
    PROMPTOBUS_SERVICE_IDLE_MS: '60000',
    PROMPTOBUS_WARDEN: 'off',
  };
  const options = { cwd: root, env },
    clients = [],
    factories = [],
    validations = [],
    gates = new Map(),
    nativeApps = [];
  const originalSpawn = childProcess.spawn,
    originalReadFile = fsPromises.readFile,
    originalInterval = globalThis.setInterval;
  let birthGate = null,
    housekeeping,
    holdHousekeeping = false,
    pendingHousekeeping = false;
  globalThis.setInterval = (callback, ...args) => {
    if (String(callback).includes('idleSince') && String(callback).includes('activeWork')) {
      housekeeping = () => {
        if (holdHousekeeping) pendingHousekeeping = true;
        else callback();
      };
      return originalInterval(housekeeping, ...args);
    }
    return originalInterval(callback, ...args);
  };
  childProcess.spawn = function (command, args, ...rest) {
    const child = originalSpawn.call(this, command, args, ...rest);
    const held = birthGate;
    if (
      held &&
      command === '/bin/ps' &&
      JSON.stringify(args) === JSON.stringify(['-p', String(held.pid ?? process.pid), '-o', 'stat=', '-o', 'lstart='])
    ) {
      const emit = child.emit;
      child.emit = function (event, ...values) {
        if (event === 'close' && !held.entered) {
          held.entered = true;
          held.promise.then(() => emit.call(this, event, ...values));
          return true;
        }
        return emit.call(this, event, ...values);
      };
    }
    return child;
  };
  fsPromises.readFile = async function (file, ...args) {
    const value = await originalReadFile.call(this, file, ...args),
      held = birthGate;
    if (held && file === `/proc/${held.pid ?? process.pid}/stat` && !held.entered) {
      held.entered = true;
      await held.promise;
    }
    return value;
  };
  syncBuiltinESMExports();
  writeHostConfig(root, { tools: [] });
  mkdirSync(readRoot);
  writeFileSync(path.join(readRoot, 'proof.txt'), 'owned reviewer text');
  const host = createStandaloneHost({ cwd: root, binPath, version });
  const paths = servicePaths(host, env),
    runtime = runtimeIdentity(host);
  let movedActor = false;
  const makeHost = async (context) => {
    factories.push({ ...context, frozen: Object.isFrozen(context.env) });
    if (context.env.FACTORY_GATE && context.env.CODEX_THREAD_ID !== 'ancestor-codex')
      await gates.get(context.env.FACTORY_GATE).promise;
    const actor = createStandaloneHost({ cwd: context.cwd, binPath, version }),
      resolve = actor.resolveToolBin;
    actor.resolveToolBin = (tool) => {
      validations.push(context.env.FACTORY_GATE);
      if (movedActor) return { ok: true, bin: path.join(root, 'moved-tool') };
      return resolve(tool);
    };
    return actor;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Fixture readiness timed out');
      await wait(10);
    }
  };
  const gate = (name) => {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    const value = { promise, release };
    gates.set(name, value);
    return value;
  };
  async function duringProof(held, request, change) {
    const settled = Promise.allSettled([request]);
    try {
      await until(() => held.entered);
      await change();
    } finally {
      held.release();
      birthGate = null;
      await settled;
    }
    return request;
  }
  const snapshot = (directory) => {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory()
          ? snapshot(file).map(([name, hash]) => [path.join(entry.name, name), hash])
          : [[entry.name, createHash('sha256').update(readFileSync(file)).digest('hex')]];
      });
  };
  const state = () => JSON.stringify([snapshot(home), snapshot(paths.requests)]);
  const owner = (input) => serviceControl(paths, { runtime, ...input });
  const realize = (credential, threadId) =>
    owner({ operation: 'realize', clientId: credential.clientId, threadId }).then(
      (value) => ({ value }),
      (error) => ({ error: error.message }),
    );
  const register = async (
    extra = {},
    filesRoot = readRoot,
    lifetime = { kind: 'process', process: requireProcess() },
    launchHost = host,
  ) => {
    const credential = await registerServiceClient(
      launchHost,
      {
        cwd: root,
        env: {
          ...env,
          PROMPTOBUS_TASK: task,
          PROMPTOBUS_ROLE: 'orchestrator',
          CODEX_THREAD_ID: 'ancestor-codex',
          CLAUDE_CODE_SESSION_ID: 'ancestor-claude',
          CURSOR_CONVERSATION_ID: 'ancestor-cursor',
          PROMPTOBUS_CLAUDE_SESSION: '/ancestor/claude',
          PROMPTOBUS_CURSOR_SESSION: '/ancestor/cursor',
          PROMPTOBUS_CODEX_SESSION: '/ancestor/codex',
          PROMPTOBUS_OPENCODE_SESSION: '/ancestor/opencode',
          ...extra,
        },
        nativeBinding: { kind: 'codex', state: 'pending' },
        lifetime,
        files: { roots: [filesRoot] },
      },
      options,
    );
    clients.push(credential);
    return credential;
  };
  let sequence = 0;
  const rpc = (credential, connection, method, params = {}, id = ++sequence, headers) =>
    managedRpc(credential, connection, method, params, id, headers);
  const initialize = async (credential, endpoint = 'bus', asked = '2025-06-18') => {
    const url = endpoint === 'bus' ? credential.busUrl : credential.filesUrl;
    const initialized = await rpc(credential, { url }, 'initialize', {
      protocolVersion: asked,
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    });
    const connection = {
      url,
      session: initialized.headers['mcp-session-id'],
      protocol: initialized.json?.result?.protocolVersion,
    };
    assert.ok(
      initialized.status === 200 &&
        typeof connection.session === 'string' &&
        connection.protocol === (asked === 'unsupported' ? '2025-06-18' : asked),
      `pending ${endpoint} initialize negotiates a protocol` + ': ' + initialized.text,
    );
    if (connection.session) {
      const completed = await rpc(credential, connection, 'notifications/initialized', {}, null);
      assert.ok(
        completed.status === 202 && completed.text === '',
        `pending ${endpoint} completes protocol initialization` + ': ' + completed.text,
      );
    }
    return connection;
  };
  const tool = (credential, connection, name, args = {}, meta = { threadId: nativeId }, id = ++sequence, headers) =>
    rpc(
      credential,
      connection,
      'tools/call',
      { name, arguments: args, ...(meta === false ? {} : { _meta: meta }) },
      id,
      headers,
    );
  let serviceError;
  const service = runWorkspaceService({ host, createHost: makeHost, env }).catch((error) => {
    serviceError = error;
  });
  try {
    await until(() => readDiscovery(paths) !== null || serviceError);
    if (serviceError) throw serviceError;
    globalThis.setInterval = originalInterval;
    if (!housekeeping) throw new Error('Owned service housekeeping callback was not captured');
    bus(home, { cli: version });
    createTask(home, { id: task, title: 'native binding fixture', owner: nativeId });
    upsertParticipant(home, task, participantRecord('user'));
    await test(`Pending registration validates launcher identity before writing credentials`, async () => {
      const clientsBefore = snapshot(paths.clients);
      const otherLauncher = {
        ...host,
        resolveToolBin: (tool) =>
          tool === 'codex' ? { ok: true, bin: path.join(root, 'other-codex') } : host.resolveToolBin(tool),
      };
      for (const [label, attempt] of [
        ['poll environment', () => register({ LANG: `${env.LANG ?? ''}-incompatible` })],
        ['launcher binary', () => register({}, undefined, undefined, otherLauncher)],
      ]) {
        const error = await attempt().then(
          () => null,
          (reason) => reason.message,
        );
        assert.ok(
          /different harness state homes, binaries or common poll environment/.test(error) &&
            JSON.stringify(snapshot(paths.clients)) === JSON.stringify(clientsBefore),
          `pending native registration refuses a different ${label} before writing a grant` + ': ' + error,
        );
      }
    });
    const pending = await register();
    const before = state();
    await test(`A bearer credential cannot perform owner realization`, async () => {
      assert.equal(
        factories.length,
        0,
        'pending registration creates no actor Host' + ': ' + JSON.stringify(factories),
      );
      const clientControl = await new Promise((resolve, reject) => {
        const call = request(
          {
            socketPath: paths.controlSocket,
            path: '/control',
            method: 'POST',
            headers: { host: 'promptobus.local', authorization: `Bearer ${pending.token}` },
          },
          (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
          },
        );
        call.on('error', reject);
        call.end(JSON.stringify({ runtime, operation: 'realize', clientId: pending.clientId, threadId: nativeId }));
      });
      assert.ok(
        clientControl === 401 && readPrivate(pending.credentialFile).nativeBinding?.state === 'pending',
        'a client bearer cannot realize native identity through owner control',
      );
    });
    const connection = await initialize(pending),
      files = await initialize(pending, 'reviewer_files', '2025-03-26');
    await test(`Pending bus and file catalogs remain pure with unavailable review roots`, async () => {
      rmSync(readRoot, { recursive: true });
      for (const [route, expected] of [
        [connection, mcpTools(registryOf(host))],
        [files, REVIEW_FILE_TOOLS],
      ]) {
        const ping = await rpc(pending, route, 'ping');
        const list = await rpc(pending, route, 'tools/list');
        assert.ok(
          ping.status === 200 &&
            list.status === 200 &&
            JSON.stringify(list.json.result.tools) === JSON.stringify(expected),
          'pending ping and tools/list use pure existing declarations even when file roots are unavailable' +
            ': ' +
            list.text,
        );
        const denied = await tool(
          pending,
          route,
          route === files ? 'read_file' : 'promptobus_send',
          route === files
            ? { path: path.join(readRoot, 'proof.txt') }
            : { to: 'user', type: 'status', body: 'pending must not commit' },
        );
        assert.ok(
          denied.status === 403 && /pending/.test(denied.text),
          'pending native tools/call refuses before actor creation or dispatch' + ': ' + denied.text,
        );
      }
      assert.ok(
        state() === before && factories.length === 0,
        'pending initialization and discovery leave journal, receipts, wake and actor factory untouched',
      );
    });

    mkdirSync(readRoot);
    writeFileSync(path.join(readRoot, 'proof.txt'), 'owned reviewer text');
    for (const scenario of ['tools/list', 'changed scope', 'tools/call']) {
      await test(`Pending ${scenario} rechecks scope across asynchronous process proof`, async () => {
        const credential = await register();
        const route = await initialize(credential);
        const held = (birthGate = { ...gate(`discovery-${scenario}`), pid: process.pid });
        const inFlight =
          scenario === 'tools/call' ? tool(credential, route, 'promptobus_task') : rpc(credential, route, 'tools/list');
        const response = await duringProof(held, inFlight, () => {
          const grant = readPrivate(credential.credentialFile);
          writePrivate(credential.credentialFile, {
            ...grant,
            nativeBinding: { kind: 'codex', state: 'bound', threadId: nativeId },
            ...(scenario === 'changed scope' ? { env: { ...grant.env, PROMPTOBUS_TASK: 'other-task' } } : {}),
          });
        });
        assert.ok(
          scenario === 'tools/list'
            ? response.status === 200 && response.json.result?.tools.length === mcpTools(registryOf(host)).length
            : response.status === 401,
          `pending native ${scenario} racing owner realization preserves the expected HTTP authority` +
            ': ' +
            response.text,
        );
        assert.equal(factories.length, 0, `pending native ${scenario} racing owner realization creates no actor`);
      });
    }
    await test(`Only an exact thread can realize the pending grant idempotently`, async () => {
      const badRealizations = [];
      for (const threadId of [null, '', ' ', 1, {}, ' native-thread-one', 'native-thread-one\n'])
        badRealizations.push(await realize(pending, threadId));
      assert.ok(
        badRealizations.every((result) => /native thread id/.test(result.error ?? '')) &&
          readPrivate(pending.credentialFile).nativeBinding?.state === 'pending',
        'owner realization refuses malformed native identities without realizing a grant' +
          ': ' +
          JSON.stringify(badRealizations),
      );
      const realized = await realize(pending, nativeId),
        repeated = await realize(pending, nativeId),
        foreign = await realize(pending, 'foreign-native');
      assert.ok(
        !realized.error &&
          !repeated.error &&
          /already bound/.test(foreign.error ?? '') &&
          readPrivate(pending.credentialFile).nativeBinding?.threadId === nativeId,
        'owner realization binds one exact native thread, repeats idempotently and refuses another' +
          ': ' +
          JSON.stringify({ realized, repeated, foreign }),
      );
      assert.equal(factories.length, 0, 'owner realization alone does not construct an actor Host');
    });
    await test(`Realization preserves discovery but rejects forged native metadata without dispatch`, async () => {
      const beforeDenied = state();
      const beforeDeniedFactories = factories.length;
      for (const [label, meta] of [
        ['missing', false],
        ['null', null],
        ['array', []],
        ['no thread', {}],
        ['number', { threadId: 1 }],
        ['empty', { threadId: '' }],
        ['foreign', { threadId: 'foreign-native', sessionId: nativeId }],
        ['shared root only', { sessionId: nativeId }],
      ]) {
        for (const route of [connection, files]) {
          const denied = await tool(
            pending,
            route,
            route === files ? 'read_file' : 'promptobus_send',
            route === files
              ? { path: path.join(readRoot, 'proof.txt') }
              : { to: 'user', type: 'status', body: 'wrong metadata must not commit' },
            meta,
          );
          assert.equal(
            denied.status,
            403,
            `${label} actual native metadata refuses on ${route === files ? 'reviewer_files' : 'bus'}` +
              ': ' +
              denied.text,
          );
        }
      }
      const nested = await tool(
        pending,
        connection,
        'promptobus_task',
        { _meta: { threadId: nativeId } },
        { threadId: 'foreign-native' },
        undefined,
        { 'x-promptobus-thread-id': nativeId, 'x-promptobus-role': 'orchestrator' },
      );
      assert.equal(
        nested.status,
        403,
        'arguments, role headers and caller thread headers cannot replace actual native metadata' + ': ' + nested.text,
      );
      assert.ok(
        state() === beforeDenied && factories.length === beforeDeniedFactories,
        'metadata refusals create no Host, request receipt or journal/wake changes',
      );
      const listed = await rpc(pending, connection, 'tools/list');
      assert.ok(
        listed.status === 200 && factories.length === beforeDeniedFactories,
        'realization preserves the initialized session and pure catalog',
      );
    });
    await test(`Initialized bus and files sessions share the exact frozen native identity`, async () => {
      const page = await tool(pending, connection, 'promptobus_task');
      assert.ok(
        page.status === 200 && !page.json.result?.isError && page.text.includes(task),
        'the same initialized MCP session serves an authorized bus tool after realization' + ': ' + page.text,
      );
      const actor = factories.at(-1);
      assert.ok(
        actor?.frozen === true &&
          actor.cwd === root &&
          resolveSessionIdentity(actor.env).id === nativeId &&
          actor.env.CODEX_THREAD_ID === nativeId &&
          [
            'CLAUDE_CODE_SESSION_ID',
            'CURSOR_CONVERSATION_ID',
            'PROMPTOBUS_CODEX_SESSION',
            'PROMPTOBUS_CLAUDE_SESSION',
            'PROMPTOBUS_CURSOR_SESSION',
            'PROMPTOBUS_OPENCODE_SESSION',
          ].every((name) => actor.env[name] === undefined),
        'the ordinary actor Host receives frozen lexical env containing only the owner-bound native identity' +
          ': ' +
          JSON.stringify(actor),
      );
      const read = await tool(pending, files, 'read_file', { path: path.join(readRoot, 'proof.txt') });
      assert.ok(
        read.status === 200 && !read.json.result?.isError && read.text.includes('owned reviewer text'),
        'the same reviewer session serves a matching native read' + ': ' + read.text,
      );
    });
    await test(`Replay authenticates before returning an existing mutation receipt`, async () => {
      const sendId = ++sequence,
        sendArgs = { to: 'user', type: 'status', body: 'one native mutation' };
      const send = (meta) => tool(pending, connection, 'promptobus_send', sendArgs, meta, sendId);
      const identity = { threadId: nativeId, sessionId: 'shared-root' };
      const sent = await send(identity);
      const replay = await send(identity);

      assert.ok(
        sent.status === 200 &&
          !sent.json.result?.isError &&
          replay.text === sent.text &&
          strictTaskFacts(home, task).messages.filter((message) => message.type === 'status').length === 1,
        'an authorized native mutation retains its durable RPC response' + ': ' + sent.text,
      );
      const receiptSnapshot = state();
      for (const meta of [{ threadId: 'foreign-native', sessionId: 'shared-root' }, false, { sessionId: nativeId }]) {
        const refused = await send(meta);
        assert.equal(
          refused.status,
          403,
          'native proof is checked before replaying a saved successful mutation receipt' + ': ' + refused.text,
        );
      }
      assert.ok(
        state() === receiptSnapshot &&
          strictTaskFacts(home, task).messages.filter((message) => message.type === 'status').length === 1,
        'refused cached mutations preserve saved receipts and the single journal commit',
      );
    });
    const otherRoot = path.join(root, 'review-other');
    mkdirSync(otherRoot);
    writeFileSync(path.join(otherRoot, 'other.txt'), 'other reviewer text');
    await test(`Concurrent realization selects one thread and keeps reviewer roots disjoint`, async () => {
      const other = await register({}, otherRoot);
      const racing = await Promise.all([realize(other, 'racing-one'), realize(other, 'racing-two')]);
      const winner = readPrivate(other.credentialFile).nativeBinding?.threadId;
      assert.ok(
        racing.filter((result) => !result.error).length === 1 &&
          racing.filter((result) => /already bound/.test(result.error ?? '')).length === 1 &&
          ['racing-one', 'racing-two'].includes(winner),
        'concurrent owner realizations cannot bind two native threads' + ': ' + JSON.stringify(racing),
      );
      const identical = await register();
      const identicalResults = await Promise.all([realize(identical, nativeId), realize(identical, nativeId)]);
      assert.ok(
        identicalResults.every((result) => !result.error) &&
          readPrivate(identical.credentialFile).nativeBinding?.threadId === nativeId,
        'concurrent owner realizations of the same native thread remain idempotent' +
          ': ' +
          JSON.stringify(identicalResults),
      );
      const otherFiles = await initialize(other, 'reviewer_files');
      const crossed = await tool(other, otherFiles, 'read_file', { path: path.join(readRoot, 'proof.txt') });
      assert.equal(
        crossed.status,
        403,
        'a second reviewer grant cannot dispatch with the first native identity' + ': ' + crossed.text,
      );
      const ownRead = await tool(
        other,
        otherFiles,
        'read_file',
        { path: path.join(otherRoot, 'other.txt') },
        { threadId: winner },
      );
      const foreignRead = await tool(
        other,
        otherFiles,
        'read_file',
        { path: path.join(readRoot, 'proof.txt') },
        { threadId: winner },
      );
      assert.ok(
        ownRead.status === 200 &&
          !ownRead.json.result?.isError &&
          ownRead.text.includes('other reviewer text') &&
          foreignRead.status === 200 &&
          foreignRead.json.result?.isError &&
          /outside the declared review roots/.test(foreignRead.text),
        'matching native identity preserves each reviewer grant file ceiling' + ': ' + foreignRead.text,
      );
    });
    const managedAddress = 'worker:owned-native',
      managedRef = 'owned-native-launch';
    const managedRecord = codexSessionFile(managedRef, {
      ...env,
      PROMPTOBUS_CODEX_HOME: host.harnessStateHome('codex'),
    });
    const managedProof = {
      kind: 'managed',
      task,
      address: managedAddress,
      ref: managedRef,
      record: managedRecord,
      launchId: 'owned-launch-one',
    };
    const nativeStore = path.join(root, 'owned-native-store');
    mkdirSync(nativeStore);
    // This owned child models only the correlated thread/start API edge, not native CLI creation.
    const app = childProcess.spawn(
      process.execPath,
      [
        '-e',
        "const {createInterface}=require('node:readline');\ncreateInterface({input:process.stdin}).once('line',line=>{\n  const request=JSON.parse(line);\n  if(request.id!==1||request.method!=='thread/start') throw new Error('Unexpected owned unit API request');\n  process.stdout.write(JSON.stringify({id:request.id,result:{thread:{id:process.argv[1]}}})+'\\n');\n});",
        nativeId,
      ],
      {
        env: { ...process.env, CODEX_HOME: nativeStore },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    nativeApps.push(app);
    const reply = new Promise((resolve, reject) => {
      app.once('error', reject);
      app.stdout.once('data', (bytes) => resolve(JSON.parse(String(bytes))));
    });
    app.stdin.write(`${JSON.stringify({ id: 1, method: 'thread/start', params: {} })}\n`);
    const nativeStarted = await reply;
    if (nativeStarted.id !== 1 || nativeStarted.result?.thread?.id !== nativeId)
      throw new Error('Owned unit thread/start response did not correlate');
    const appProcess = requireProcess(app.pid);
    const launch = {
      ref: managedRef,
      home,
      task,
      address: managedAddress,
      threadId: nativeId,
      launchId: managedProof.launchId,
      holderPid: process.pid,
      holderProcess: requireProcess(),
      appPid: app.pid,
      appProcess,
      nativeAdmissionSchema: 1,
      codexHome: nativeStore,
      state: 'idle',
      rpcSocket: path.join(root, 'owned-native.sock'),
      turns: 3,
    };
    const codexEnv = { ...env, PROMPTOBUS_CODEX_HOME: host.harnessStateHome('codex') };
    writeSession(launch, codexEnv);
    publishCodexNativeAdmission(
      managedRef,
      {
        version: recordVersion(managedRecord),
        launchId: managedProof.launchId,
        home,
        task,
        address: managedAddress,
        nativeStore,
        nativeId,
        process: appProcess,
        method: 'thread/start',
      },
      codexEnv,
    );
    upsertParticipant(
      home,
      task,
      participantRecord(managedAddress, {
        harness: 'codex',
        sessionRef: managedRef,
        sessionId: nativeId,
        sessionRecord: managedRecord,
        nativeLaunchId: managedProof.launchId,
      }),
    );
    const managed = await register({ PROMPTOBUS_ROLE: managedAddress }, readRoot, managedProof);
    const managedFactories = factories.length,
      managedBefore = state();
    const managedRoute = await initialize(managed);
    await test(`Managed contact handover requires stable owner and launch proof`, async () => {
      assert.ok(
        factories.length === managedFactories &&
          state() === managedBefore &&
          readWake(home, task, managedAddress) === null,
        'pending managed discovery does not join or hand over a contact point',
      );
      const originalBin = host.resolveToolBin;
      host.resolveToolBin = () => ({ ok: true, bin: path.join(root, 'moved-tool') });
      const moved = await realize(managed, nativeId);
      host.resolveToolBin = originalBin;
      assert.ok(
        /different harness state homes/.test(moved.error ?? '') &&
          readPrivate(managed.credentialFile).nativeBinding.state === 'pending',
        'changed owner Host refuses activation and keeps the grant pending' + ': ' + moved.error,
      );
      const managedRealized = await realize(managed, nativeId);
      if (managedRealized.error) throw new Error(`Owned managed realization refused: ${managedRealized.error}`);
      const managedPage = await tool(managed, managedRoute, 'promptobus_task');
      const managedActor = factories.at(-1),
        wake = readWake(home, task, managedAddress);
      assert.ok(
        managedActor?.env.CODEX_THREAD_ID === nativeId &&
          managedActor.env.PROMPTOBUS_CODEX_SESSION === managedRecord &&
          resolveSessionIdentity(managedActor.env).id === nativeId,
        'managed native context derives its owned launch record from lifetime proof and keeps the exact bound thread' +
          ': ' +
          JSON.stringify(managedActor),
      );
      assert.ok(
        managedPage.status === 200 &&
          !managedPage.json.result?.isError &&
          wake?.session === nativeId &&
          wake.socket === `${launch.rpcSocket}#3`,
        'ordinary owned Codex bus join hands over the matching managed launch contact point' +
          ': ' +
          JSON.stringify(wake),
      );
    });
    const ownerAtCall = participantOf(readTask(home, task), managedAddress);
    await test(`Cached actor rechecks driver, participant and Host before dispatch`, async () => {
      for (const [label, change] of [
        ['driver', { harness: 'cursor' }],
        ['native identity', { metadata: { ...ownerAtCall.metadata, sessionId: 'other' } }],
      ]) {
        upsertParticipant(home, task, { ...ownerAtCall, ...change });
        const before = state();
        const refused = await tool(managed, managedRoute, 'promptobus_send', {
          to: 'orchestrator',
          type: 'status',
          body: 'stale binding must not dispatch',
        });
        assert.ok(
          refused.status === 401 && state() === before,
          `cached connection refuses a changed ${label} before dispatch` + ': ' + refused.text,
        );
        upsertParticipant(home, task, ownerAtCall);
      }
      const beforeMove = state();
      movedActor = true;
      const rejected = await tool(managed, managedRoute, 'promptobus_send', {
        to: 'orchestrator',
        type: 'status',
        body: 'changed Host must not dispatch',
      });
      movedActor = false;
      assert.ok(
        rejected.status !== 200 && /different harness state homes/.test(rejected.text) && state() === beforeMove,
        'cached actor Host drift refuses dispatch without writing to the task' + ': ' + rejected.text,
      );
    });
    const publishedLaunch = readSession(managedRef, codexEnv);
    for (const name of ['promptobus_task', 'promptobus_send']) {
      await test(`${name} tolerates a benign revision without duplicate effects`, async () => {
        const held = (birthGate = { ...gate(`managed-native-${name}`), pid: app.pid });
        const body = `one ${name} after native proof revision`;
        const inFlight = tool(
          managed,
          managedRoute,
          name,
          name === 'promptobus_send' ? { to: 'orchestrator', type: 'status', body } : {},
        );
        const refreshed = await duringProof(held, inFlight, () => {
          writeSession({ ...publishedLaunch, lastEvent: 'account/rateLimits/updated' }, codexEnv);
        });
        const committed = strictTaskFacts(home, task, { statusLine: true }).messages.filter(
          (message) => message.firstLine === body,
        ).length;
        assert.ok(
          refreshed.status === 200 &&
            !refreshed.json.result?.isError &&
            committed === (name === 'promptobus_send' ? 1 : 0),
          `${name} refreshes a benign revision during actual native process proof without repeating effects` +
            ': ' +
            refreshed.text,
        );
      });
    }
    await test(`Replacement during native proof fences the in-flight mutation`, async () => {
      const heldNative = (birthGate = { ...gate('managed-native-replaced'), pid: app.pid });
      const replacedBody = 'replaced identity during native proof must not commit';
      const nativeRequest = tool(managed, managedRoute, 'promptobus_send', {
        to: 'orchestrator',
        type: 'status',
        body: replacedBody,
      });
      const nativeReplaced = await duringProof(heldNative, nativeRequest, () => {
        writeSession({ ...publishedLaunch, launchId: 'replaced-native-proof-launch' }, codexEnv);
      });
      assert.ok(
        nativeReplaced.status === 401 &&
          !strictTaskFacts(home, task, { statusLine: true }).messages.some(
            (message) => message.firstLine === replacedBody,
          ),
        'a changed launch during actual native proof refuses without dispatching the tool' + ': ' + nativeReplaced.text,
      );
      writeSession(publishedLaunch, codexEnv);
    });
    await test(`Cached context refuses a replaced launch before housekeeping resumes`, async () => {
      holdHousekeeping = true;
      const afterNativeProof = state();
      writeFileSync(managedRecord, JSON.stringify({ ...publishedLaunch, launchId: 'replaced-launch' }));
      housekeeping();
      let managedReplaced;
      try {
        managedReplaced = await tool(managed, managedRoute, 'promptobus_send', {
          to: 'orchestrator',
          type: 'status',
          body: 'replaced managed launch must not commit',
        });
      } finally {
        writeFileSync(managedRecord, JSON.stringify(publishedLaunch));
      }
      assert.ok(
        managedReplaced.status === 401 && state() === afterNativeProof,
        'replaced managed lifetime proof refuses even with matching native metadata and cached context' +
          ': ' +
          managedReplaced.text,
      );
      assert.ok(pendingHousekeeping, 'owned housekeeping callback is held until managed metadata is restored');
      holdHousekeeping = false;
      if (pendingHousekeeping) {
        pendingHousekeeping = false;
        housekeeping();
      }
    });
    for (const name of ['revoked', 'replaced', 'environment', 'poll environment', 'review files', 'lifetime']) {
      await test(`Deferred Host cannot commit a mutation after grant change: ${name}`, async () => {
        const held = gate(name),
          credential = await register({ FACTORY_GATE: name });
        const route = await initialize(credential);
        await realize(credential, nativeId);
        const started = factories.length,
          priorState = state();
        const inFlight = tool(credential, route, 'promptobus_send', {
          to: 'user',
          type: 'status',
          body: `${name} factory must not commit`,
        });
        const settled = Promise.allSettled([inFlight]);
        try {
          await until(() => factories.length > started);
          const saved = readPrivate(credential.credentialFile);
          const changes = {
            replaced: { nativeBinding: { kind: 'codex', state: 'bound', threadId: 'replacement-native' } },
            environment: { env: { ...saved.env, ROOT_CONSUMER_SETTING: 'replacement' } },
            'poll environment': { pollEnv: { ...saved.pollEnv, ROOT_CONSUMER_SETTING: 'replacement' } },
            'review files': { files: { roots: [otherRoot], canonicalFiles: [] } },
            lifetime: { lifetime: { kind: 'reservation', expiresAt: Date.now() + 60000 } },
          };
          if (name === 'revoked') await revokeServiceClient(host, credential.clientId, options);
          else writePrivate(credential.credentialFile, { ...saved, ...changes[name] });
        } finally {
          held.release();
          await settled;
        }
        const refused = await inFlight;
        assert.equal(refused.status, 401, refused.text);
        assert.ok(state() === priorState, 'journal, wake or request changed');
        if (name === 'replaced') {
          const count = factories.length;
          const restored = await tool(credential, route, 'promptobus_task', {}, { threadId: 'replacement-native' });
          assert.ok(
            restored.status === 200 &&
              factories.length === count + 1 &&
              factories.at(-1).env.CODEX_THREAD_ID === 'replacement-native',
            'a replacement grant constructs a fresh Host with the replacement identity' + ': ' + restored.text,
          );
        } else if (name === 'revoked') {
          assert.ok(
            !existsSync(credential.credentialFile) &&
              !existsSync(path.join(paths.sessions, `${route.session}.json`)) &&
              !existsSync(path.join(paths.requests, route.session)),
            'a revoked deferred factory leaves no saved grant, session or request resources',
          );
        }
      });
    }

    await test(`A pending replacement during process proof requires fresh realization`, async () => {
      const birthFactory = gate('birth-pending'),
        birthCredential = await register({ FACTORY_GATE: 'birth-pending' });
      const birthRoute = await initialize(birthCredential);
      await realize(birthCredential, nativeId);
      const started = factories.length,
        validationCount = validations.length,
        beforeBirth = state();
      const validating = tool(birthCredential, birthRoute, 'promptobus_send', {
        to: 'user',
        type: 'status',
        body: 'pending during birth must not commit',
      });
      const settled = Promise.allSettled([validating]);
      let pendingDuringBirth;
      holdHousekeeping = true;
      try {
        await until(() => factories.length > started);
        birthGate = gate('async-birth');
        birthFactory.release();
        pendingDuringBirth = await duringProof(birthGate, validating, () => {
          assert.equal(validations.length, validationCount, 'Host compatibility ran before process proof');
          assert.equal(state(), beforeBirth, 'journal, wake or request changed before process proof');
          const bound = readPrivate(birthCredential.credentialFile);
          writePrivate(birthCredential.credentialFile, {
            ...bound,
            nativeBinding: { kind: 'codex', state: 'pending' },
          });
        });
      } finally {
        birthFactory.release();
        await settled;
        holdHousekeeping = false;
        if (pendingHousekeeping) {
          pendingHousekeeping = false;
          housekeeping();
        }
      }
      assert.ok(
        pendingDuringBirth.status === 401 && state() === beforeBirth && validations.length === validationCount,
        'a grant returned to pending during asynchronous birth cannot install context or commit' +
          ': ' +
          pendingDuringBirth.text,
      );
      const afterPending = factories.length;
      const stillPending = await tool(birthCredential, birthRoute, 'promptobus_task');
      assert.ok(
        stillPending.status === 403 && factories.length === afterPending,
        'the pending replacement still discovers without recovering cached actor authority' + ': ' + stillPending.text,
      );
      await realize(birthCredential, nativeId);
      const restoredBirth = await tool(birthCredential, birthRoute, 'promptobus_task');
      assert.ok(
        restoredBirth.status === 200 && factories.length === afterPending + 1 && !restoredBirth.json.result?.isError,
        'a newly realized grant after the birth race constructs a fresh actor context' + ': ' + restoredBirth.text,
      );
    });
    await test(`Revoke wins over simultaneous realization and session reuse`, async () => {
      const race = await register();
      const controls = await Promise.all([realize(race, nativeId), revokeServiceClient(host, race.clientId, options)]);
      assert.ok(
        controls.length === 2 && !existsSync(race.credentialFile),
        'realize racing with revoke cannot recreate a removed grant',
      );
      const removed = await tool(race, connection, 'promptobus_task');
      assert.equal(
        removed.status,
        401,
        'a revoked native credential cannot borrow an existing session' + ': ' + removed.text,
      );
    });
    await test(`Owner status retires invalid authority without recording an outcome`, async () => {
      const cleanupClient = await register({ PROMPTOBUS_ROLE: managedAddress }, readRoot, managedProof);
      const cleanupRoute = await initialize(cleanupClient);
      const cleanupRealized = await realize(cleanupClient, nativeId);
      if (cleanupRealized.error) throw new Error(`Cleanup fixture realization refused: ${cleanupRealized.error}`);
      const cleanupWarm = await tool(cleanupClient, cleanupRoute, 'promptobus_task');
      if (cleanupWarm.status !== 200 || cleanupWarm.json.result?.isError)
        throw new Error('Cleanup fixture failed to warm its context');
      const sessionFile = path.join(paths.sessions, `${cleanupRoute.session}.json`),
        replayDir = path.join(paths.requests, cleanupRoute.session);
      const cleanupId = ++sequence,
        outcome = path.join(replayDir, `${createHash('sha256').update(JSON.stringify(cleanupId)).digest('hex')}.json`);
      const busBeforeCleanup = JSON.stringify(snapshot(home)),
        receiptsBeforeCleanup = snapshot(replayDir);
      const cleanupBefore = {
        grant: existsSync(cleanupClient.credentialFile),
        session: existsSync(sessionFile),
        replay: existsSync(replayDir),
        receipts: receiptsBeforeCleanup,
        outcome: existsSync(outcome),
      };
      writeFileSync(managedRecord, JSON.stringify({ ...publishedLaunch, launchId: 'replaced-cleanup-launch' }));
      try {
        const refused = await tool(
          cleanupClient,
          cleanupRoute,
          'promptobus_send',
          { to: 'orchestrator', type: 'status', body: 'cleanup must not publish' },
          { threadId: nativeId },
          cleanupId,
        );
        await owner({ operation: 'status' });
        const cleanupAfter = {
          grant: existsSync(cleanupClient.credentialFile),
          session: existsSync(sessionFile),
          replay: existsSync(replayDir),
          outcome: existsSync(outcome),
          busUnchanged: JSON.stringify(snapshot(home)) === busBeforeCleanup,
        };
        assert.ok(
          cleanupBefore.grant &&
            cleanupBefore.session &&
            cleanupBefore.replay &&
            cleanupBefore.receipts.length > 0 &&
            !cleanupBefore.outcome &&
            refused.status === 401 &&
            cleanupAfter.busUnchanged &&
            !cleanupAfter.grant &&
            !cleanupAfter.session &&
            !cleanupAfter.replay &&
            !cleanupAfter.outcome,
          'owner status retires invalid managed authority without a bus effect or new outcome' +
            ': ' +
            JSON.stringify({
              status: refused.status,
              before: cleanupBefore,
              after: cleanupAfter,
              response: refused.text,
            }),
        );
      } finally {
        writeFileSync(managedRecord, JSON.stringify(publishedLaunch));
      }
    });
  } finally {
    globalThis.setInterval = originalInterval;
    holdHousekeeping = false;
    for (const held of gates.values()) held.release();
    childProcess.spawn = originalSpawn;
    fsPromises.readFile = originalReadFile;
    syncBuiltinESMExports();
    for (const credential of clients) {
      if (existsSync(credential.credentialFile)) await revokeServiceClient(host, credential.clientId, options);
    }
    if (!serviceError) await owner({ operation: 'stop' });
    await service;
    for (const app of nativeApps) {
      if (app.exitCode !== null) continue;
      const closed = new Promise((resolve) => app.once('close', resolve));
      app.stdin.end();
      await closed;
    }
    rmSync(privateHome, { recursive: true, force: true });
  }
  if (serviceError) throw serviceError;
}
