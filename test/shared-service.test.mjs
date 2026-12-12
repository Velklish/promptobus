import './home.mjs';
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import {
  bindServiceClient,
  ensureWorkspaceService,
  registerServiceClient,
  revokeServiceClient,
  serviceControl,
  stopWorkspaceService,
  workspaceServiceStatus,
} from '../lib/service-client.js';
import {
  processIdentity,
  processState,
  readDiscovery,
  requireProcess,
  runtimeIdentity,
  servicePaths,
} from '../lib/service-state.js';
import {
  bindSessionIdentity,
  bus,
  createTask,
  GateError,
  participantRecord,
  strictTaskFacts,
  upsertParticipant,
  withIdentityEnvironment,
  sessionIdentity,
} from '../lib/store.js';
import { lockHolder } from '../dist/fs/lock.js';
import { pidAlive } from '../dist/fs/proc.js';
import { run } from '../lib/exec.js';
import { REGISTRY, resolveSessionIdentity } from '../lib/drivers.js';
import {
  bindServiceHarnessContext,
  pollEnvironmentOf,
  requireServiceHarnessContext,
  serviceHarnessContext,
} from '../lib/harness-home.js';
import { sessionFile as codexSessionFile } from '../lib/codex-session.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= end) return false;
    await wait(25);
  }
  return true;
}
const http = (url, token, body, extra = {}, method = 'POST') =>
  new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const target = new URL(url);
    const call = request(
      target,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          ...(text === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
          ...extra,
        },
      },
      (response) => {
        let output = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          output += chunk;
        });
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text: output,
            json: output ? JSON.parse(output) : null,
          }),
        );
      },
    );
    call.setTimeout(10000, () => call.destroy(new Error('Fixture HTTP request timed out')));
    call.on('error', reject);
    call.end(text);
  });
let sequence = 0;
const initialize = async (credential, files = false, complete = true) => {
  const result = await http(files ? credential.filesUrl : credential.busUrl, credential.token, {
    jsonrpc: '2.0',
    id: ++sequence,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
  });
  const connection = {
    ...result,
    session: result.headers['mcp-session-id'],
    url: files ? credential.filesUrl : credential.busUrl,
  };
  if (complete && result.status === 200) {
    const initialized = await http(
      connection.url,
      credential.token,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { 'mcp-session-id': connection.session, 'mcp-protocol-version': '2025-06-18' },
    );
    assert.ok(
      initialized.status === 202 && initialized.text === '',
      'the client completes MCP initialization without a response body',
    );
  }
  return connection;
};
const tool = (credential, connection, name, args = {}, id = ++sequence, headers = {}) =>
  http(
    connection.url,
    credential.token,
    { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    { 'mcp-session-id': connection.session, 'mcp-protocol-version': '2025-06-18', ...headers },
  );

async function holdProcess() {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  async function release() {
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
  }
  try {
    await once(child, 'spawn');
    return { identity: requireProcess(child.pid), release };
  } catch (error) {
    await release();
    throw error;
  }
}

function trackOwners(ROOT, PRIVATE, ENTRY) {
  const owned = new Map(),
    ownedChildren = new Map();
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (
      command === process.execPath &&
      JSON.stringify(args) === JSON.stringify([ENTRY, 'service', 'run']) &&
      options?.cwd === ROOT &&
      options.env?.PROMPTOBUS_SERVICE_HOME === PRIVATE
    ) {
      const entry = { child, identity: null, reaped: false };
      child.once('close', () => {
        entry.reaped = true;
      });
      ownedChildren.set(child.pid, entry);
    }
    return child;
  };
  syncBuiltinESMExports();
  const remember = (discovery) => {
    owned.set(discovery.process.pid, discovery.process);
    const child = ownedChildren.get(discovery.process.pid);
    if (child) child.identity = discovery.process;
    return discovery;
  };
  const allExited = () => [...owned.values()].every((identity) => processState(identity) === 'dead');
  function terminateOwners() {
    for (const identity of owned.values()) {
      if (processState(identity) !== 'alive') continue;
      try {
        process.kill(identity.pid, 'SIGTERM');
      } catch {}
    }
  }
  function onExit() {
    terminateOwners();
    if (allExited()) rmSync(PRIVATE, { recursive: true, force: true });
  }
  process.once('exit', onExit);
  function crash(identity) {
    assert.deepEqual(owned.get(identity.pid), identity);
    assert.equal(processState(identity), 'alive', 'crash requires the exact live service generation');
    process.kill(identity.pid, 'SIGKILL');
  }

  after(async () => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    terminateOwners();
    assert.ok(await until(allExited), 'owned service cleanup could not confirm exit');
    process.off('exit', onExit);
    rmSync(PRIVATE, { recursive: true, force: true });
  });
  return { remember, crash, ownedChildren, allExited };
}

function writeConsumer(ROOT, PRIVATE, ENTRY, VERSION, PACKAGE) {
  writeHostConfig(ROOT, { tools: [] });
  writeFileSync(
    ENTRY,
    `import fs,{existsSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {createStandaloneHost} from ${JSON.stringify(pathToFileURL(path.join(PACKAGE, 'dist', 'host-index.js')).href)};
import {runPromptobus} from ${JSON.stringify(pathToFileURL(path.join(PACKAGE, 'lib', 'cli.js')).href)};
// Hold deferred shutdown work to expose admission between its acknowledgement and execution.
const immediate=globalThis.setImmediate;
globalThis.setImmediate=(callback,...args)=>immediate(()=>{
  if(process.env.SHARED_TEST_STOP_GATE && existsSync(process.env.SHARED_TEST_STOP_GATE)) setTimeout(callback,250,...args);
  else callback(...args);
});
const rename=fs.renameSync;
fs.renameSync=(from,to)=>{
  for(const gate of ${JSON.stringify([path.join(ROOT, 'pause-gate'), path.join(ROOT, 'managed-pause-gate')])}) {
    if(!existsSync(gate)) continue;
    const target=JSON.parse(fs.readFileSync(gate,'utf8'));
    if(String(to)!==target.receiptFile || !target.receiptFile.startsWith(${JSON.stringify(PRIVATE + path.sep)})
      || !target.receiptFile.endsWith('/requests/'+target.session+'/'+target.key+'.json')) continue;
    const completed=JSON.parse(fs.readFileSync(from,'utf8'));
    if(completed.state!=='completed') continue;
    const started=JSON.parse(fs.readFileSync(to,'utf8'));
    if(completed.readOnly!==false || completed.digest!==target.digest
      || completed.response?.id!==target.id || started.state!=='started' || started.digest!==target.digest
      || !Array.isArray(completed.response?.result?.content) || completed.response?.result?.isError===true || completed.response?.error) throw new Error('fixture receipt completion did not match its successful owned request');
    writeFileSync(target.marker,'entered');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
  }
  return rename(from,to);
};
syncBuiltinESMExports();
const make=({cwd,env})=>{
  const host=createStandaloneHost({cwd,binPath:${JSON.stringify(ENTRY)},version:${JSON.stringify(VERSION)}});
  if(env.SHARED_TEST_BIN) host.resolveToolBin=()=>({ok:true,bin:env.SHARED_TEST_BIN});
  return host;
};
const factory=async context=>{
  const {env}=context;
  if(env.SHARED_TEST_FACTORY_GATE) {
    writeFileSync(env.SHARED_TEST_FACTORY_MARKER,'entered');
    while(existsSync(env.SHARED_TEST_FACTORY_GATE)) await new Promise(resolve=>setTimeout(resolve,10));
  }
  return make(context);
};
const host=make({cwd:process.cwd(),env:process.env});
const code=await runPromptobus(process.argv.slice(2),{host,createHost:factory,env:process.env,cwd:process.cwd()});
if(code) process.exitCode=code;
`,
  );
}

function readAfterCrash(HOME, TASK, crashOwner, child) {
  try {
    return strictTaskFacts(HOME, TASK);
  } catch (error) {
    const stat = run('/bin/ps', ['-p', String(crashOwner.pid), '-o', 'stat=', '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 2000,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    });
    const parent = run('/bin/ps', ['-p', String(crashOwner.pid), '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    writeSync(
      1,
      `  · managed-journal-lock: ${JSON.stringify({
        lock: lockHolder(path.join(HOME, 'tasks', TASK, '.lock')),
        crashOwner,
        currentIdentity: processIdentity(crashOwner.pid),
        oldLifetime: processState(crashOwner),
        pidPresent: pidAlive(crashOwner.pid),
        fixturePid: process.pid,
        child: child
          ? {
              identity: child.identity,
              reaped: child.reaped,
              exitCode: child.child.exitCode,
              signalCode: child.child.signalCode,
            }
          : null,
        stat: { status: stat.status, stdout: stat.stdout, stderr: stat.stderr },
        parent: { status: parent.status, stdout: parent.stdout, stderr: parent.stderr },
      })}\n`,
    );
    if (
      error instanceof GateError &&
      new RegExp(`^task ${TASK} journal is busy: waited [0-9]+ ms$`).test(error.message)
    ) {
      writeSync(
        1,
        '  · later recovery assertions notRun after the named strict-journal refusal; existing owned cleanup follows\n',
      );
      assert.fail('the managed request reaches its real post-journal callback with its holder alive — ' + error.stack);
    }
    throw error;
  }
}

async function reapCrashedOwner(child, beforeCrash, pending) {
  const crashOwner = beforeCrash.owner;
  await pending;
  const deathDeadline = Date.now() + 5000;
  const observedOwnerDead = await until(
    () => processState(crashOwner) === 'dead',
    Math.max(0, deathDeadline - Date.now()),
  );
  writeSync(1, `  · managed-crash-proof: ${JSON.stringify({ ...beforeCrash, observedOwnerDead })}\n`);
  assert.ok(
    observedOwnerDead,
    'the exact owned managed service lifetime is observed dead before any journal read or successor',
  );

  // The same lifetime can already be a zombie; yield for this exact child's close before a synchronous lock read.
  const ownerReaped = await until(() => child.reaped, Math.max(0, deathDeadline - Date.now()));
  assert.ok(
    ownerReaped && child.reaped,
    'the exact owned managed child close is acknowledged within the existing death allowance before journal recovery',
  );
}

if (!['darwin', 'linux'].includes(process.platform)) {
  test('shared service process lifetime and private control socket', {
    skip: 'This platform has no implemented process-birth observer',
  });
} else {
  describe('shared service keeps client authority across restart, expiry and shutdown', () => {
    const ROOT = realpathSync(makeSandbox('promptobus-shared-service-'));
    const PRIVATE = makeServiceTestDirectory('pbsvc-');
    const HOME = path.join(ROOT, '.promptobus');
    const HERE = path.dirname(fileURLToPath(import.meta.url));
    const PACKAGE = path.join(HERE, '..');
    const ENTRY = path.join(ROOT, 'consumer.mjs');
    const VERSION = JSON.parse(readFileSync(path.join(PACKAGE, 'package.json'), 'utf8')).version;
    const TASK = 'shared-root-t20261030-000000';
    const env = {
      ...process.env,
      PROMPTOBUS_SERVICE_HOME: PRIVATE,
      PROMPTOBUS_SERVICE_IDLE_MS: '1000',
      PROMPTOBUS_SERVICE_RESERVATION_MS: '2500',
      PROMPTOBUS_HOME: HOME,
      PROMPTOBUS_WARDEN: 'off',
    };

    const { remember, crash, ownedChildren, allExited } = trackOwners(ROOT, PRIVATE, ENTRY);
    writeConsumer(ROOT, PRIVATE, ENTRY, VERSION, PACKAGE);
    const host = createStandaloneHost({ cwd: ROOT, binPath: ENTRY, version: VERSION });
    const options = { cwd: ROOT, env };
    const paths = servicePaths(host, env);
    const cli = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [ENTRY, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '',
          stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', (error) => resolve({ code: null, stdout, stderr: error.message }));
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });
    function interruptQuestion(client, connection, gate, marker, body) {
      const id = ++sequence;
      const name = 'promptobus_ask';
      const args = { body };
      const key = createHash('sha256').update(JSON.stringify(id)).digest('hex');
      const digest = createHash('sha256')
        .update(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }))
        .digest('hex');
      const receiptFile = path.join(paths.requests, connection.session, `${key}.json`);
      writeFileSync(gate, JSON.stringify({ marker, receiptFile, session: connection.session, key, digest, id }));
      const pending = tool(client, connection, name, args, id).catch((error) => ({ error: error.message }));
      const replay = () => tool(client, connection, name, args, id);
      return { receiptFile, pending, replay };
    }
    const clientEnv = (role, session) => ({
      ...env,
      PROMPTOBUS_ROLE: role,
      PROMPTOBUS_TASK: TASK,
      CLAUDE_CODE_SESSION_ID: session,
    });
    let current = null;

    const register = (overrides = {}) =>
      registerServiceClient(host, { cwd: ROOT, env: clientEnv('worker:one', 'worker-one'), ...overrides }, options);
    const liveClient = (overrides = {}) =>
      register({ lifetime: { kind: 'process', process: requireProcess() }, ...overrides });
    const revoke = (client) => revokeServiceClient(host, client.clientId, options);
    async function ensure(config = options) {
      current = remember(await ensureWorkspaceService(host, config));
    }
    const questions = () =>
      strictTaskFacts(HOME, TASK).messages.filter((message) => message.type === 'question').length;

    let worker, connection, discovered;
    before(async () => {
      bus(HOME, { cli: VERSION });
      createTask(HOME, { id: TASK, title: 'shared fixture', owner: 'root-session' });
      upsertParticipant(
        HOME,
        TASK,
        participantRecord('worker:one', { harness: 'claude', session: 'worker-ref', sessionId: 'worker-one' }),
      );
      upsertParticipant(
        HOME,
        TASK,
        participantRecord('reporter', { harness: 'claude', session: 'reporter-ref', sessionId: 'reporter-one' }),
      );
      const cold = await Promise.all(Array.from({ length: 5 }, () => cli(['service', 'ensure', '--json'])));
      discovered = cold.filter((result) => result.code === 0).map((result) => remember(JSON.parse(result.stdout)));
      assert.equal(
        discovered.length,
        5,
        'concurrent public ensure commands succeed — ' + cold.map((result) => result.stderr).join(' | '),
      );
      current = discovered[0];
    });

    test('five concurrent CLI callers discover exactly one private owner', async () => {
      assert.ok(
        new Set(discovered.map((item) => item.process.pid)).size === 1 &&
          new Set(discovered.map((item) => item.url)).size === 1,
        'concurrent cold starts publish exactly one process and endpoint',
      );

      const listing = await new Promise((resolve) => {
        const child = spawn('ps', ['-axo', 'pid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
        let text = '';
        child.stdout.on('data', (chunk) => {
          text += chunk;
        });
        child.on('close', () =>
          resolve(
            text
              .split('\n')
              .filter((line) => line.includes(`${ENTRY} service run`))
              .map((line) => Number(line.trim().split(/\s/)[0])),
          ),
        );
      });
      assert.ok(
        listing.length === 1 && listing[0] === current.process.pid,
        'only one owned physical service remains after the contenders exit',
      );

      assert.ok(
        !/token|credential|authorization/i.test(JSON.stringify(readDiscovery(paths))),
        'discovery contains no bearer or client credential',
      );
    });

    describe('HTTP admission', () => {
      before(async () => {
        worker = await liveClient();
        connection = await initialize(worker);
      });
      test('initialize negotiates a session and tools use its task and address', async () => {
        assert.ok(
          connection.status === 200 &&
            typeof connection.session === 'string' &&
            connection.json.result.protocolVersion === '2025-06-18',
          'a real HTTP client initializes the bus',
        );
        const page = await tool(worker, connection, 'promptobus_task');
        assert.ok(
          page.status === 200 && !page.json.result.isError && page.json.result.content[0].text.includes(TASK),
          'the HTTP bus uses the client task and address',
        );
      });

      test('tools require the initialized notification', async (t) => {
        const incomplete = await initialize(worker, false, false);
        t.after(() =>
          http(incomplete.url, worker.token, undefined, { 'mcp-session-id': incomplete.session }, 'DELETE'),
        );
        const early = await tool(worker, incomplete, 'promptobus_task');
        assert.ok(
          early.status === 400 && /completed initialization/.test(early.text),
          'tools refuse before the initialized notification',
        );
      });

      test('forged headers cannot promote the worker to reporter', async () => {
        const forged = await tool(worker, connection, 'promptobus_digest', {}, undefined, {
          'x-promptobus-role': 'reporter',
          'x-promptobus-task': 'other-task',
        });
        assert.ok(
          forged.status === 200 &&
            forged.json.result.isError &&
            /reporter only.*worker:one/.test(forged.json.result.content[0].text),
          'caller headers cannot promote a worker to reporter',
        );
      });

      for (const [reason, headers, status] of [
        ['foreign bearer', {}, 401],
        ['foreign Origin', { origin: 'https://foreign.example' }, 403],
        ['foreign authority', { host: 'foreign.example' }, 403],
        ['unsupported version', { 'mcp-protocol-version': '1900-01-01' }, 400],
      ]) {
        test(`ping rejects ${reason}`, async () => {
          const token = reason === 'foreign bearer' ? 'wrong-token' : worker.token;
          const reply = await http(
            connection.url,
            token,
            { jsonrpc: '2.0', id: ++sequence, method: 'ping' },
            { 'mcp-session-id': connection.session, ...headers },
          );
          assert.equal(reply.status, status);
        });
      }
      test('a client bearer cannot stop the owner over its private socket', async () => {
        const ownerDenied = await new Promise((resolve, reject) => {
          const call = request(
            {
              socketPath: paths.controlSocket,
              path: '/control',
              method: 'POST',
              headers: { host: 'promptobus.local', authorization: `Bearer ${worker.token}` },
            },
            (response) => {
              response.resume();
              response.on('end', () => resolve(response.statusCode));
            },
          );
          call.on('error', reject);
          call.end(JSON.stringify({ operation: 'stop' }));
        });
        assert.equal(ownerDenied, 401, 'a client bearer cannot use owner control');
      });

      test('initialize rejects unsupported protocol headers', async () => {
        const badInitialProtocol = await http(
          connection.url,
          worker.token,
          { jsonrpc: '2.0', id: ++sequence, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
          { 'mcp-protocol-version': '1900-01-01' },
        );
        assert.equal(badInitialProtocol.status, 400, 'an unsupported protocol header also refuses initialization');
      });

      test('GET does not open an SSE stream', async () => {
        const sse = await http(
          connection.url,
          worker.token,
          undefined,
          { 'mcp-session-id': connection.session },
          'GET',
        );
        assert.equal(sse.status, 405, 'the JSON transport explicitly declines SSE');
      });

      test('a live idle client prevents both public and automatic shutdown', async () => {
        const refusedStop = await cli(['service', 'stop', '--json']);
        assert.ok(
          refusedStop.code === 1 && /live clients/.test(refusedStop.stderr),
          'public stop refuses a live client',
        );
        await wait(1500);
        assert.notEqual(
          processState(current.process),
          'dead',
          'a live idle client retains the service without HTTP requests or SSE',
        );
      });
    });

    describe('reviewer sessions and replay across service restarts', () => {
      const readA = path.join(ROOT, 'read-a'),
        readB = path.join(ROOT, 'read-b');

      let first, second, firstFiles, secondFiles;
      before(async () => {
        mkdirSync(readA);
        mkdirSync(readB);
        writeFileSync(path.join(readA, 'a.txt'), 'alpha');
        writeFileSync(path.join(readB, 'b.txt'), 'beta');

        first = await liveClient({ files: { roots: [readA] } });
        second = await liveClient({ files: { roots: [readB] } });
        firstFiles = await initialize(first, true);
        secondFiles = await initialize(second, true);
      });
      test('reviewer reads stay scoped and a repeated read returns the current bytes', async () => {
        const readId = ++sequence;
        const own = await tool(first, firstFiles, 'read_file', { path: path.join(readA, 'a.txt') }, readId);
        const crossed = await tool(first, firstFiles, 'read_file', { path: path.join(readB, 'b.txt') });
        const ownB = await tool(second, secondFiles, 'read_file', { path: path.join(readB, 'b.txt') });
        assert.ok(
          own.status === 200 && !own.json.result.isError && crossed.json.result.isError && !ownB.json.result.isError,
          'simultaneous reviewer file clients retain separate roots',
        );

        writeFileSync(path.join(readA, 'a.txt'), 'updated alpha');
        const refreshed = await tool(first, firstFiles, 'read_file', { path: path.join(readA, 'a.txt') }, readId);
        assert.ok(
          refreshed.status === 200 && /updated alpha/.test(refreshed.text),
          'repeating an approved read does not retain an obsolete file body',
        );
      });

      test('a foreign bearer cannot borrow the first reviewer session', async () => {
        const foreignSession = await http(
          first.filesUrl,
          second.token,
          { jsonrpc: '2.0', id: ++sequence, method: 'tools/list' },
          { 'mcp-session-id': firstFiles.session },
        );
        assert.equal(foreignSession.status, 404, 'a client cannot borrow another client MCP session');
      });

      for (const [name, args] of [
        ['read_file', () => ({ path: paths.owner })],
        ['read_files', () => ({ files: [{ path: second.credentialFile }] })],
        ['list_files', () => ({ path: PRIVATE })],
        ['search_text', () => ({ path: PRIVATE, query: 'token' })],
      ]) {
        test(`${name} refuses private service state`, async () => {
          const denied = await tool(first, firstFiles, name, args());
          assert.ok(
            denied.status === 200 && denied.json.result.isError,
            `${name} cannot expose owner or foreign client credentials`,
          );
        });
      }
      test('a symlink cannot expose a private credential', async () => {
        symlinkSync(paths.owner, path.join(readA, 'linked-secret'));
        const linked = await tool(first, firstFiles, 'read_file', { path: path.join(readA, 'linked-secret') });
        assert.ok(linked.json.result.isError, 'a symlink cannot expose a private service credential');
      });

      for (const [scope, files] of [
        ['root', { roots: ['/'] }],
        ['owner file', { roots: [paths.owner], canonicalFiles: [paths.owner] }],
      ]) {
        test(`grant overlapping the private ${scope} is denied`, async () => {
          await assert.rejects(register({ files }), /overlap private/);
        });
      }
      test('a client cannot switch the global harness binding', async () => {
        await assert.rejects(
          register({ env: { ...clientEnv('worker:one', 'worker-one'), SHARED_TEST_BIN: '/different/bin' } }),
          /different harness/,
        );
      });

      for (const key of [
        'HOME',
        'CLAUDE_CONFIG_DIR',
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_USE_BEDROCK',
        'HTTPS_PROXY',
        'http_proxy',
        'NODE_EXTRA_CA_CERTS',
      ]) {
        test(`poll environment rejects a client override of ${key}`, async () => {
          await assert.rejects(
            register({ env: { ...clientEnv('worker:one', 'worker-one'), [key]: 'different-owned-fixture-value' } }),
            /common poll environment/,
          );
        });
      }
      test('an explicit common poll snapshot permits a private config', async (t) => {
        const privateConfig = await register({
          env: {
            ...clientEnv('worker:one', 'worker-one'),
            CLAUDE_CONFIG_DIR: path.join(ROOT, 'private-claude-config'),
          },
          pollEnv: env,
        });
        t.after(() => revoke(privateConfig));
        const privateConnection = await initialize(privateConfig);
        assert.ok(
          privateConnection.status === 200 &&
            !(await tool(privateConfig, privateConnection, 'promptobus_task')).json.result.isError,
          'an explicit common poll snapshot permits a client private config without changing its authority',
        );
      });

      test('the original connection remains usable after poll conflicts and private revocation', async () => {
        const unchanged = await http(
          connection.url,
          worker.token,
          { jsonrpc: '2.0', id: ++sequence, method: 'ping' },
          { 'mcp-session-id': connection.session, 'mcp-protocol-version': '2025-06-18' },
        );
        assert.equal(
          unchanged.status,
          200,
          'rejected poll contexts and a private client leave the original client usable',
        );
      });

      test('identical requests replay while altered bodies are rejected', async () => {
        const id = ++sequence,
          args = { to: 'orchestrator', type: 'status', body: 'one commit' };
        const sent = await tool(worker, connection, 'promptobus_send', args, id);
        const repeated = await tool(worker, connection, 'promptobus_send', args, id);
        const altered = await tool(worker, connection, 'promptobus_send', { ...args, body: 'different' }, id);
        assert.ok(
          sent.status === 200 && !sent.json.result.isError && repeated.text === sent.text && altered.status === 409,
          'the same RPC returns its saved response while changed arguments refuse',
        );

        assert.equal(
          strictTaskFacts(HOME, TASK).messages.filter((message) => message.type === 'status').length,
          1,
          'repeated and altered RPCs did not duplicate the message commit',
        );

        crash(current.process);
        assert.ok(await until(() => processState(current.process) === 'dead'), 'owner exit before replay');
        await ensure();
        assert.equal(
          current.url,
          connection.url.replace(/mcp\/bus$/, ''),
          'owner preflight restarts the crashed service at the retained endpoint',
        );

        const recovered = await tool(worker, connection, 'promptobus_send', args, id);
        assert.ok(
          recovered.status === 200 &&
            recovered.text === sent.text &&
            strictTaskFacts(HOME, TASK).messages.filter((message) => message.type === 'status').length === 1,
          'a completed RPC and native client binding survive crash plus owner preflight',
        );
      });
      test('an interrupted reporter question stays uncertain and commits exactly once', async (t) => {
        const gate = path.join(ROOT, 'pause-gate'),
          marker = path.join(ROOT, 'pause-marker');

        const reporter = await liveClient({
          env: { ...clientEnv('reporter', 'reporter-one'), SHARED_TEST_GATE: gate, SHARED_TEST_MARKER: marker },
        });
        t.after(() => revoke(reporter));
        const reporterConnection = await initialize(reporter);
        const { receiptFile, pending, replay } = interruptQuestion(
          reporter,
          reporterConnection,
          gate,
          marker,
          'one uncertain question',
        );
        assert.ok(
          (await until(() => existsSync(marker))) &&
            questions() === 1 &&
            JSON.parse(readFileSync(receiptFile, 'utf8')).state === 'started',
          'the real reporter request committed its question and retains a started receipt before completion',
        );

        crash(current.process);
        await pending;
        assert.ok(await until(() => processState(current.process) === 'dead'), 'owner exit after interrupted request');
        rmSync(gate);
        await ensure();
        const uncertain = await replay();
        assert.ok(
          uncertain.status === 409 && /uncertain/.test(uncertain.text),
          'an interrupted RPC is reported uncertain rather than blindly rerun',
        );

        assert.equal(questions(), 1, 'the interrupted reporter send was committed exactly once');
      });

      test('revocation removes persisted resources and invalidates the cached connection', async () => {
        await revoke(first);
        await revoke(second);
        const revoked = await tool(first, firstFiles, 'read_file', { path: path.join(readA, 'a.txt') });
        assert.equal(revoked.status, 401, 'revoked credentials cannot reuse a cached connection');
        assert.ok(
          !existsSync(path.join(paths.sessions, `${firstFiles.session}.json`)) &&
            !existsSync(path.join(paths.requests, firstFiles.session)) &&
            !existsSync(first.credentialFile),
          'revocation releases protocol and request resources',
        );
      });
    });
    test('a native child exit removes credential, session and receipts before reinitialization', async (t) => {
      const holder = await holdProcess();
      t.after(holder.release);
      const processLifetime = { kind: 'process', process: holder.identity };
      const processClient = await register({ lifetime: processLifetime });
      const processConnection = await initialize(processClient);
      await tool(processClient, processConnection, 'promptobus_task');
      await holder.release();
      const processCleanupStarted = Date.now();
      const resources = () => ({
        credential: existsSync(processClient.credentialFile),
        session: existsSync(path.join(paths.sessions, `${processConnection.session}.json`)),
        requests: existsSync(path.join(paths.requests, processConnection.session)),
      });
      const processResourcesReleased = await until(() => !Object.values(resources()).some(Boolean));
      assert.ok(
        processResourcesReleased,
        'native process exit releases the client and its persisted protocol resources' +
          (processResourcesReleased
            ? ''
            : JSON.stringify({
                elapsedMs: Date.now() - processCleanupStarted,
                exists: resources(),
                owner: current.process,
                child: processLifetime.process,
                childCloseObserved: true,
                ownerState: 'notObserved',
                childState: 'notObserved',
              })),
      );

      const absent = await initialize(processClient);
      assert.equal(absent.status, 401, 'an exited native process cannot reinitialize with its former bearer');
    });

    let recoveryBlocked = false;
    describe('managed launch generation', () => {
      let holder, managedHolder, launchRecord, managed, managedConnection, managedRead, managedReadId;
      const managedRecord = codexSessionFile('managed-ref', {
        ...env,
        PROMPTOBUS_CODEX_HOME: host.harnessStateHome('codex'),
      });
      const managedProof = {
        kind: 'managed',
        task: TASK,
        address: 'reporter',
        ref: 'managed-ref',
        record: managedRecord,
        launchId: 'launch-generation-one',
      };
      const managedGate = path.join(ROOT, 'managed-pause-gate'),
        managedMarker = path.join(ROOT, 'managed-pause-marker');

      let managedEnv;
      before(async () => {
        holder = await holdProcess();
        managedHolder = holder.identity;
        launchRecord = {
          ref: managedProof.ref,
          home: HOME,
          task: TASK,
          address: managedProof.address,
          threadId: 'managed-one',
          launchId: managedProof.launchId,
          holderPid: managedHolder.pid,
          state: 'idle',
        };
        mkdirSync(path.dirname(managedRecord), { recursive: true });
        writeFileSync(managedRecord, JSON.stringify(launchRecord));
        upsertParticipant(
          HOME,
          TASK,
          participantRecord(managedProof.address, {
            harness: 'codex',
            sessionRef: managedProof.ref,
            sessionId: launchRecord.threadId,
            sessionRecord: managedRecord,
            nativeLaunchId: managedProof.launchId,
          }),
        );
        managedEnv = {
          ...clientEnv(managedProof.address, 'managed-one'),
          CLAUDE_CODE_SESSION_ID: undefined,
          CODEX_THREAD_ID: launchRecord.threadId,
          PROMPTOBUS_CODEX_SESSION: managedRecord,
          SHARED_TEST_GATE: managedGate,
          SHARED_TEST_MARKER: managedMarker,
        };
      });
      after(async () => {
        try {
          if (recoveryBlocked) return;
          if (managed && existsSync(managed.credentialFile)) await revoke(managed);
          if (worker && existsSync(worker.credentialFile)) await revoke(worker);
        } finally {
          await holder?.release();
        }
      });
      test('bind rejects a replaced provider reference', async (t) => {
        const binding = await register();
        t.after(() => revoke(binding));
        await assert.rejects(
          bindServiceClient(
            host,
            binding.clientId,
            { ...managedProof, address: 'worker:one', ref: 'replaced-ref' },
            options,
          ),
          /no matching task, participant/,
        );
      });

      for (const proof of [
        { kind: 'managed', task: TASK, address: managedProof.address, ref: managedProof.ref },
        { kind: 'managed', task: TASK, address: managedProof.address, ref: managedProof.ref, record: managedRecord },
      ]) {
        test(`registration rejects proof without ${proof.record ? 'launch ID' : 'record and launch ID'}`, async (t) => {
          await assert.rejects(async () => {
            const unexpected = await register({ env: managedEnv, lifetime: proof });
            t.after(async () => {
              await revoke(unexpected);
              assert.ok(!existsSync(unexpected.credentialFile), 'unexpected grant survived revocation');
            });
          }, /Invalid client lifetime/);
        });
      }
      test('exact launch evidence initializes the managed reporter and authorizes a live read', async () => {
        managed = await register({ env: managedEnv, lifetime: managedProof });
        managedConnection = await initialize(managed);
        assert.equal(managedConnection.status, 200, 'an owned complete launch-generation proof can initialize');
        managedReadId = ++sequence;
        managedRead = await tool(managed, managedConnection, 'promptobus_task', {}, managedReadId);
        assert.ok(
          managedRead.status === 200 &&
            !managedRead.json.result.isError &&
            (await until(async () => (await workspaceServiceStatus(host, options)).unknownManaged === 0)),
          'the live owned managed holder serves an ordinary bus read',
        );
      });

      let replayQuestion;
      test('the owner crashes only after the managed commit and exits before journal recovery', async (t) => {
        if (!managedRead) return t.skip('notRun: missing initial managed read');
        const questionsBeforeManaged = questions();
        recoveryBlocked = true;
        const { receiptFile, pending, replay } = interruptQuestion(
          managed,
          managedConnection,
          managedGate,
          managedMarker,
          'one uncertain managed question',
        );
        const reached = await until(() => existsSync(managedMarker)),
          crashOwner = current.process;
        assert.ok(reached, 'managed question did not reach the receipt barrier');
        const expectedReceipt = JSON.parse(readFileSync(managedGate, 'utf8'));
        const startedReceipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
        const beforeCrash = {
          reached,
          owner: crashOwner,
          ownerState: processState(crashOwner),
          holder: managedHolder,
          holderState: processState(managedHolder),
          receipt: {
            state: startedReceipt.state,
            digest: startedReceipt.digest,
            key: path.basename(receiptFile, '.json'),
            expectedDigest: expectedReceipt.digest,
            expectedKey: expectedReceipt.key,
          },
        };
        assert.equal(beforeCrash.ownerState, 'alive');
        assert.equal(beforeCrash.holderState, 'alive');
        assert.equal(startedReceipt.state, 'started');
        assert.equal(startedReceipt.digest, expectedReceipt.digest);
        assert.equal(beforeCrash.receipt.key, expectedReceipt.key);

        const crashChild = ownedChildren.get(crashOwner.pid);
        if (
          !crashChild ||
          crashChild.identity?.pid !== crashOwner.pid ||
          crashChild.identity.birth !== crashOwner.birth
        ) {
          throw new Error('Managed fixture has no exact owned child close acknowledgement');
        }

        crash(crashOwner);
        await reapCrashedOwner(crashChild, beforeCrash, pending);
        const afterManagedCrash = readAfterCrash(HOME, TASK, crashOwner, crashChild);
        assert.ok(
          afterManagedCrash.messages.filter((message) => message.type === 'question').length ===
            questionsBeforeManaged + 1,
          'the managed request reaches its real post-journal callback with its holder alive',
        );

        rmSync(managedGate);

        await ensure();
        replayQuestion = replay;
        recoveryBlocked = false;
      });

      test('restart preserves the uncertain request receipt', async (t) => {
        if (!replayQuestion) return t.skip('notRun: managed crash recovery did not complete');
        const managedUncertain = await replayQuestion();
        assert.ok(
          managedUncertain.status === 409 && /uncertain/.test(managedUncertain.text),
          'the managed crash leaves a real uncertain request receipt',
        );
      });

      test('unknown evidence retains the original generation without authorizing effects', async (t) => {
        if (!replayQuestion) return t.skip('notRun: managed crash recovery did not complete');
        await revoke(worker);
        const managedRequestDir = path.join(paths.requests, managedConnection.session);
        const savedResources = [
          managed.credentialFile,
          path.join(paths.sessions, `${managedConnection.session}.json`),
          ...readdirSync(managedRequestDir).map((file) => path.join(managedRequestDir, file)),
        ].map((file) => [file, readFileSync(file)]);
        const resourcesUnchanged = () =>
          savedResources.every(([file, bytes]) => existsSync(file) && readFileSync(file).equals(bytes));
        const messageIds = () => JSON.stringify(strictTaskFacts(HOME, TASK).messages.map((message) => message.id));
        const savedMessages = messageIds();
        const invalidRecords = [
          ['missing', undefined],
          ['malformed syntax', '{'],
          ['empty object', '{}'],
          ['null', 'null'],
          ['array', '[]'],
          ...['launchId', 'home', 'task', 'address'].map((field) => {
            const incomplete = { ...launchRecord };
            delete incomplete[field];
            return [`missing ${field}`, JSON.stringify(incomplete)];
          }),
        ];
        for (const [unavailable, content] of invalidRecords) {
          await t.test(`unavailable native record: ${unavailable}`, async (t) => {
            t.after(() => writeFileSync(managedRecord, JSON.stringify(launchRecord)));
            if (content === undefined) rmSync(managedRecord);
            else writeFileSync(managedRecord, content);
            const unprovenStatus = await workspaceServiceStatus(host, options);
            const unproven = await tool(managed, managedConnection, 'promptobus_ask', {
              body: `unproven ${unavailable} launch must not commit`,
            }).catch((error) => ({ status: 0, error: error.message }));
            assert.equal(unproven.status, 401, unproven.error);
            assert.equal(unprovenStatus.unknownManaged, 1);
            assert.equal(unprovenStatus.clients, 1);
            assert.ok(resourcesUnchanged(), 'unproven launch changed protocol receipts');
            assert.equal(processState(managedHolder), 'alive');
            assert.equal(processState(current.process), 'alive');
            assert.equal(messageIds(), savedMessages, 'unproven launch changed journal');

            if (unavailable === 'empty object') {
              await wait(Number(env.PROMPTOBUS_SERVICE_IDLE_MS) + 250);
              assert.ok(
                processState(current.process) === 'alive' &&
                  processState(managedHolder) === 'alive' &&
                  resourcesUnchanged(),
                'an unknown managed proof alone retains the service beyond its configured idle interval',
              );
            }
          });
        }
        await t.test('restored evidence recovers reads and leaves the interrupted request uncertain', async () => {
          const restoredRead = await tool(managed, managedConnection, 'promptobus_task', {}, managedReadId);
          const restoredFreshRead = await tool(managed, managedConnection, 'promptobus_task');
          const restoredUncertain = await replayQuestion();
          assert.ok(
            restoredRead.status === 200 &&
              restoredRead.text === managedRead.text &&
              restoredUncertain.status === 409 &&
              /uncertain/.test(restoredUncertain.text) &&
              restoredFreshRead.status === 200 &&
              !restoredFreshRead.json.result.isError &&
              resourcesUnchanged() &&
              messageIds() === savedMessages,
            'restoring the owned launch proof restores cached and fresh access and retains request uncertainty without duplicating its commit',
          );
        });
        await t.test('a new generation invalidates the old bearer even with the same native identity', async () => {
          writeFileSync(managedRecord, JSON.stringify({ ...launchRecord, launchId: 'launch-generation-two' }));
          const oldGeneration = await tool(managed, managedConnection, 'promptobus_ask', {
            body: 'stale launch must not commit',
          }).catch((error) => ({ status: 0, error: error.message }));
          assert.ok(
            oldGeneration.status === 401 && messageIds() === savedMessages,
            'same ref, pointer and native identity with a new launch generation rejects the old bearer before side effects',
          );
        });
      });
    });
    test('public and private status expose counts only after client cleanup', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      if (processState(current.process) === 'dead') await ensure();
      const status = await workspaceServiceStatus(host, options);
      const controlStatus = await serviceControl(paths, { operation: 'status' });
      assert.ok(
        status.running &&
          status.clients === 0 &&
          controlStatus.clients === 0 &&
          !/token|credential|authorization/i.test(JSON.stringify(status)),
        'private and public diagnostics expose counts rather than credentials',
      );
    });

    test('an idle reservation retains the service until expiry and then refuses initialization', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      const reservation = await register();
      await wait(1500);
      assert.notEqual(
        processState(current.process),
        'dead',
        'the readiness-to-initialize reservation retains an idle service',
      );

      const expiryHolder = await liveClient();
      try {
        await wait(1100);
        const expired = await initialize(reservation);
        assert.equal(expired.status, 401, 'an expired startup reservation is refused');
      } finally {
        await revoke(expiryHolder);
      }
      assert.ok(
        await until(() => processState(current.process) === 'dead'),
        'a service exits after reservations expire and no client remains',
      );
    });

    test('the retained endpoint cannot move while its port belongs to another listener', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      assert.equal(processState(current.process), 'dead', 'reservation owner must exit before binding its port');
      const retained = current.url;
      const fakePort = createServer((_request, response) => response.end('foreign'));
      const close = () => new Promise((resolve) => fakePort.close(resolve));
      t.after(() => (fakePort.listening ? close() : undefined));
      fakePort.listen(Number(new URL(retained).port), '127.0.0.1');
      await once(fakePort, 'listening');
      await assert.rejects(ensureWorkspaceService(host, options), /EADDRINUSE|address already in use/);
      await close();
      await ensure();
      assert.equal(current.url, retained, 'the same endpoint is reused after the foreign listener leaves');
    });

    test('a pending registration prevents shutdown', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      const factoryGate = path.join(ROOT, 'factory-gate'),
        factoryMarker = path.join(ROOT, 'factory-marker');
      writeFileSync(factoryGate, 'hold client Host factory');
      const pendingRegister = serviceControl(paths, {
        operation: 'register',
        runtime: runtimeIdentity(host),
        client: {
          cwd: ROOT,
          env: {
            ...clientEnv('worker:one', 'worker-one'),
            SHARED_TEST_FACTORY_GATE: factoryGate,
            SHARED_TEST_FACTORY_MARKER: factoryMarker,
          },
          lifetime: { kind: 'process', process: requireProcess() },
        },
      });
      t.after(async () => {
        rmSync(factoryGate, { force: true });
        await revoke(await pendingRegister);
      });
      assert.ok(
        await until(() => existsSync(factoryMarker)),
        'a concurrent registration reaches the pending async Host factory',
      );

      const pendingStop = await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) }).then(
        (result) => ({ result }),
        (error) => ({ error: error.message }),
      );
      rmSync(factoryGate);
      const registered = await pendingRegister;
      assert.ok(
        /live clients or active work/.test(pendingStop.error ?? '') &&
          processState(current.process) !== 'dead' &&
          (await initialize(registered)).status === 200,
        'stop refuses an admitted asynchronous registration and keeps its accepted grant alive',
      );
    });
    test('an accepted stop closes admission before the next registration', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      const stopGate = path.join(ROOT, 'stop-gate');
      // The daemon inherits this path on its next preflight; the scheduler hook only widens an existing race window.
      await stopWorkspaceService(host, options);
      const stopOptions = { ...options, env: { ...env, SHARED_TEST_STOP_GATE: stopGate } };
      await ensure(stopOptions);
      writeFileSync(stopGate, 'hold deferred closing');
      t.after(() => rmSync(stopGate, { force: true }));
      const acceptedStop = await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) });
      const afterStop = await serviceControl(paths, {
        operation: 'register',
        runtime: runtimeIdentity(host),
        client: { cwd: ROOT, env: clientEnv('worker:one', 'worker-one') },
      }).then(
        (credential) => ({ credential }),
        (error) => ({ error: error.message }),
      );
      if (afterStop.credential) t.after(() => revoke(afterStop.credential));
      assert.ok(
        acceptedStop.stopped === true && !afterStop.credential,
        'accepted stop closes registration admission before a new owner request can receive a credential',
      );

      rmSync(stopGate);
      assert.ok(
        await until(() => processState(current.process) === 'dead'),
        'the accepted concurrent stop physically exits',
      );
    });

    test('public stop confirms the physical exit of all owners', async (t) => {
      if (recoveryBlocked) return t.skip('notRun: managed recovery did not confirm exit, journal and restart');
      await ensure();
      const final = await cli(['service', 'stop', '--json']);
      assert.ok(
        final.code === 0 && JSON.parse(final.stdout).stopped === true,
        'public stop succeeds with no clients' + ' — ' + final.stderr,
      );

      assert.equal(processState(current.process), 'dead', 'public stop returns only after the owned process exits');
      assert.ok(await until(allExited), 'all owned service generations have exited');
    });

    test('async clients observe their own session identity without changing the environment', async () => {
      bindSessionIdentity(resolveSessionIdentity);
      const outer = process.env.CLAUDE_CODE_SESSION_ID;
      const scoped = await Promise.all(
        ['first', 'second'].map((id, index) =>
          withIdentityEnvironment({ CLAUDE_CODE_SESSION_ID: id }, async () => {
            await wait(index ? 5 : 15);
            return sessionIdentity();
          }),
        ),
      );
      assert.ok(
        scoped.join(',') === 'first,second' && process.env.CLAUDE_CODE_SESSION_ID === outer,
        'implicit identity reads stay lexical across concurrent async clients',
      );
    });

    test('the bound harness readers and Cursor binary must match the service context', () => {
      bindServiceHarnessContext(host, env, REGISTRY);
      assert.throws(
        () => bindServiceHarnessContext({ ...host, harnessStateHome: () => '/foreign/harness/home' }, env, REGISTRY),
        /different harness/,
      );
      const expectedHarness = serviceHarnessContext(host, env, REGISTRY),
        resolveBin = host.resolveToolBin;
      assert.throws(
        () =>
          requireServiceHarnessContext(
            expectedHarness,
            {
              ...host,
              resolveToolBin: (tool) =>
                tool === 'cursor-agent' ? { ok: true, bin: '/different/cursor-agent' } : resolveBin(tool),
            },
            env,
            REGISTRY,
          ),
        /different harness/,
      );
    });

    test('poll projection omits native session, contact and private config without mutating input', () => {
      const expectedHarness = serviceHarnessContext(host, env, REGISTRY);
      const native = {
        CLAUDE_CODE_SESSION_ID: 'foreign-native',
        CLAUDE_CODE_HOST_SESSION_ID: 'foreign-host',
        CLAUDE_CODE_MESSAGING_SOCKET: '/foreign/socket',
        CLAUDE_CODE_MESSAGING_TOKEN: 'foreign-token',
        CODEX_THREAD_ID: 'foreign-codex',
        CODEX_HOME: '/foreign/private-codex',
        OPENCODE_CONFIG: '/foreign/private-opencode',
      };
      const nativeOnly = { ...env, ...native };
      requireServiceHarnessContext(expectedHarness, host, nativeOnly, REGISTRY);
      const projected = pollEnvironmentOf(nativeOnly);
      for (const key of Object.keys(native)) {
        assert.ok(!(key in projected), `poll leaked ${key}`);
        assert.ok(nativeOnly[key] === native[key], `poll mutated ${key}`);
      }
    });
  });
}
