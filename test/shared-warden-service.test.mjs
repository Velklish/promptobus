import './home.mjs';
import { startHolder } from './warden-holder.mjs';
import { waitFor } from './harness.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, linkSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { readHealth, readWardenMark } from '../dist/sidecar.js';
import { makeSandbox, makeSockPath, listenTestSocket, writeHostConfig } from './sandbox.mjs';
import {
  bus,
  createTask,
  participantRecord,
  readInbox,
  readWake,
  readWardenExit,
  readWardenGeneration,
  sendMessage,
  upsertParticipant,
  wakeFile,
  writeJsonAtomic,
  writeWake,
  WARDEN_BEAT_SEC,
} from '../lib/store.js';
import {
  abortTaskWarden,
  bindServiceClient,
  ensureTaskWarden,
  ensureWorkspaceService,
  registerServiceClient,
  revokeServiceClient,
  stopWorkspaceService,
  workspaceServiceStatus,
} from '../lib/service-client.js';
import { processState, recordVersion, requireProcess, servicePaths } from '../lib/service-state.js';
import { ServiceWarden } from '../lib/service-warden.js';
import { REGISTRY } from '../lib/drivers.js';
import { serviceHarnessContext } from '../lib/harness-home.js';
import { participantSession } from '../lib/status.js';
import { sessionFile as codexSessionFile } from '../lib/codex-session.js';

const skip =
  !['darwin', 'linux'].includes(process.platform) &&
  'The shared service has no process-birth observer on this platform';
test('shared task demands survive owner replacement without authorizing stale generations', { skip }, async (t) => {
  const ROOT = realpathSync(makeSandbox('promptobus-shared-warden-'));
  const PRIVATE = makeServiceTestDirectory('pbsvc-');
  const PACKAGE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const ENTRY = path.join(ROOT, 'consumer.mjs'),
    FAKE = path.join(ROOT, 'claude-fixture.mjs');
  const GATE = path.join(ROOT, 'inspect-gate'),
    ENTERED = path.join(ROOT, 'inspect-entered'),
    RELEASE = path.join(ROOT, 'inspect-release');
  const LIST = path.join(ROOT, 'sessions.json');
  const VERSION = JSON.parse(readFileSync(path.join(PACKAGE, 'package.json'), 'utf8')).version;
  const TASKS = ['shared-one-t20261030-020000', 'shared-two-t20261030-020000'];
  const CONTACT = 'shared-contact-t20261030-020000';
  const EMPTY = 'shared-empty-t20261030-020000';
  const FORMATTED = path.join(ROOT, 'formatted-commands.jsonl');
  const NATURAL_GATE = path.join(ROOT, 'natural-gate'),
    NATURAL_HELD = path.join(ROOT, 'natural-held'),
    NATURAL_RELEASE = path.join(ROOT, 'natural-release');
  const PROBE_UNAVAILABLE = path.join(ROOT, 'birth-unavailable');
  const SESSION = 'owned-root-session';
  const env = {
    ...process.env,
    PROMPTOBUS_SERVICE_HOME: PRIVATE,
    PROMPTOBUS_SERVICE_IDLE_MS: '200',
    PROMPTOBUS_WARDEN: 'off',
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = (predicate, timeoutMs = 5000) => waitFor(predicate, { timeoutMs, stepMs: 5 });
  const owned = new Map(),
    sockets = [],
    endpoints = [],
    connections = new Set();
  let holder = null,
    startupCredential = null,
    freshCredential = null,
    coordinator = null,
    workerFailure = null;
  writeHostConfig(ROOT, { tools: [] });
  writeFileSync(
    FAKE,
    `#!${process.execPath}
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
if(process.argv.includes('--version')) console.log('2.1.284');
else {
  if(existsSync(${JSON.stringify(GATE)})) {
    writeFileSync(${JSON.stringify(ENTERED)},'entered');
    while(!existsSync(${JSON.stringify(RELEASE)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
  }
  console.log(readFileSync(${JSON.stringify(LIST)},'utf8'));
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    LIST,
    JSON.stringify(
      TASKS.map((_task, index) => ({
        name: `ref-${index}`,
        id: `native-${index}`,
        sessionId: `native-${index}`,
        pid: process.pid,
        state: 'idle',
      })),
    ),
  );
  writeFileSync(
    ENTRY,
    `import {isMainThread,Worker} from 'node:worker_threads';
import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
// Withhold only this owned process-observer delivery; the fixed system executable still runs.
const spawn=childProcess.spawn;
childProcess.spawn=function(command,args,...options){
  const child=spawn.call(this,command,args,...options);
  if(command==='/bin/ps' && args?.length===6 && args[0]==='-p' && /^\\d+$/.test(args[1])
    && JSON.stringify(args.slice(2))===JSON.stringify(['-o','stat=','-o','lstart='])
    && existsSync(${JSON.stringify(PROBE_UNAVAILABLE)})) {
    const emit=child.stdout.emit;
    child.stdout.emit=function(event,...values){ return event==='data' ? true : emit.call(this,event,...values); };
  }
  return child;
};
syncBuiltinESMExports();
import {createStandaloneHost} from ${JSON.stringify(pathToFileURL(path.join(PACKAGE, 'dist/host-index.js')).href)};
import {runPromptobus} from ${JSON.stringify(pathToFileURL(path.join(PACKAGE, 'lib/cli.js')).href)};
if(!isMainThread) throw new Error('consumer entry must not be replayed by the warden worker');
const emit=Worker.prototype.emit;
Worker.prototype.emit=function(event,...args){
  const message=args[0];
  if(event==='message' && message?.kind==='settled' && message.task===${JSON.stringify(EMPTY)}
    && message.result?.kind==='stopped' && message.result.reason==='no live participants remain'
    && existsSync(${JSON.stringify(NATURAL_GATE)})) {
    writeFileSync(${JSON.stringify(NATURAL_HELD)},'old loop actually settled');
    const release=setInterval(()=>{
      if(existsSync(${JSON.stringify(NATURAL_RELEASE)})) {clearInterval(release);emit.call(this,event,...args);}
    },5);
    return true;
  }
  return emit.call(this,event,...args);
};
const make=({cwd,env})=>{
  const host=createStandaloneHost({cwd,binPath:${JSON.stringify(ENTRY)},version:${JSON.stringify(VERSION)}});
  const resolve=host.resolveToolBin;
  host.resolveToolBin=tool=>tool==='claude'?{ok:true,bin:${JSON.stringify(FAKE)}}:resolve(tool);
  const command=host.busCommand, role=env.PROMPTOBUS_ROLE??'startup';
  host.busCommand=args=>{
    appendFileSync(${JSON.stringify(FORMATTED)},JSON.stringify({pid:process.pid,isMainThread,role,args})+'\\n',{mode:0o600});
    return command(args);
  };
  return host;
};
const code=await runPromptobus(process.argv.slice(2),{host:make({cwd:process.cwd(),env:process.env}),createHost:make,cwd:process.cwd(),env:process.env});
if(code) process.exitCode=code;
`,
  );
  const host = createStandaloneHost({ cwd: ROOT, binPath: ENTRY, version: VERSION });
  const resolve = host.resolveToolBin;
  host.resolveToolBin = (tool) => (tool === 'claude' ? { ok: true, bin: FAKE } : resolve(tool));
  const HOME = host.promptobusHome(),
    options = { cwd: ROOT, env },
    paths = servicePaths(host, env);
  const socketPath = makeSockPath('a2s-');
  const received = [];
  const cli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [ENTRY, ...args], {
        cwd: ROOT,
        env: { ...env, CLAUDE_CODE_SESSION_ID: SESSION },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (bytes) => {
        stdout += bytes;
      });
      child.stderr.on('data', (bytes) => {
        stderr += bytes;
      });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
  let requestId = 0;
  const rpc = async (credential, session, method, params) => {
    const response = await fetch(credential.busUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(method.startsWith('notifications/') ? {} : { id: ++requestId }),
        method,
        ...(params ? { params } : {}),
      }),
    });
    return { status: response.status, session: response.headers.get('mcp-session-id'), text: await response.text() };
  };
  const initialize = async (credential) => {
    const initialized = await rpc(credential, null, 'initialize', { protocolVersion: '2025-06-18' });
    if (initialized.status === 200) await rpc(credential, initialized.session, 'notifications/initialized');
    return initialized;
  };
  const releaseInspect = () => writeFileSync(RELEASE, 'released');
  t.after(async () => {
    releaseInspect();
    writeFileSync(NATURAL_RELEASE, 'release owned natural completion during cleanup');
    if (coordinator) await coordinator.close();
    for (const credential of [startupCredential, freshCredential]) {
      if (credential) await revokeServiceClient(host, credential.clientId, options).catch(() => {});
    }
    await holder?.close();
    for (const identity of owned.values())
      if (processState(identity) === 'alive') {
        try {
          process.kill(identity.pid, 'SIGTERM');
        } catch {}
      }
    for (const socket of connections) socket.destroy();
    await Promise.all(sockets.map((server) => new Promise((resolve) => server.close(resolve))));
    assert.ok(
      await until(() => [...owned.values()].every((identity) => processState(identity) === 'dead')),
      'owned service did not exit',
    );
    rmSync(PRIVATE, { recursive: true, force: true });
  });
  const registerRoot = (identity) =>
    registerServiceClient(
      host,
      {
        cwd: ROOT,
        env: { ...env, PROMPTOBUS_TASK: TASKS[1], PROMPTOBUS_ROLE: 'orchestrator', CLAUDE_CODE_SESSION_ID: SESSION },
        lifetime: { kind: 'process', process: identity },
      },
      options,
    );
  bus(HOME, { cli: VERSION });
  for (const [index, task] of TASKS.entries()) {
    createTask(HOME, { id: task, title: 'owned shared task', owner: SESSION });
    upsertParticipant(
      HOME,
      task,
      participantRecord('worker:fixture', {
        harness: 'claude',
        sessionRef: `ref-${index}`,
        sessionId: `native-${index}`,
      }),
    );
    const server = createServer((socket) => {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
      let text = '';
      socket.on('data', (bytes) => {
        text += bytes;
      });
      socket.on('end', () => {
        received.push({ task, text });
        socket.destroy();
      });
    });
    const endpoint = socketPath(`task-${index}`),
      listening = await listenTestSocket(server, endpoint);
    if (!listening.ok) throw new Error(listening.reason);
    sockets.push(server);
    endpoints.push(endpoint);
    writeWake(HOME, task, 'worker:fixture', {
      socket: endpoint,
      token: `token-${index}`,
      session: `native-${index}`,
    });
  }
  startupCredential = await registerServiceClient(
    host,
    { cwd: ROOT, env, lifetime: { kind: 'process', process: requireProcess() } },
    options,
  );
  let current = await workspaceServiceStatus(host, options);
  owned.set(current.process.pid, current.process);
  await wait(450);
  assert.ok(
    processState(current.process) === 'alive' && (await workspaceServiceStatus(host, options)).clients === 1,
    'a real startup client retains the owner beyond idle while ordinary CLI demands are still being prepared',
  );

  await checkPendingLaunch();
  await startAndCrash();
  await checkIndependentDelivery();
  const freshProcess = await replaceBlockedLoop();
  await checkProcessBirth(freshProcess);
  await checkContactReplacement();
  await checkNaturalCompletion();
  await checkIdleRestart();
  await checkObservationRevision();

  async function checkPendingLaunch() {
    const pendingTask = 'pending-native-t20261101-150000',
      pendingAddress = 'worker:pending',
      pendingRef = 'not-yet-launched';
    const pendingRecord = path.join(ROOT, 'pending-launch.json');
    const pendingTuple = {
      home: HOME,
      task: pendingTask,
      address: pendingAddress,
      ref: pendingRef,
      launchId: 'pending-generation-one',
    };
    createTask(HOME, { id: pendingTask, title: 'native launch has not run', owner: SESSION });
    upsertParticipant(
      HOME,
      pendingTask,
      participantRecord(pendingAddress, {
        harness: 'claude',
        sessionRef: pendingRef,
        sessionRecord: pendingRecord,
        pending: true,
      }),
    );
    writeFileSync(pendingRecord, JSON.stringify(pendingTuple), { mode: 0o600 });
    const pending = await registerServiceClient(
      host,
      {
        cwd: ROOT,
        env: { ...env, PROMPTOBUS_TASK: pendingTask, PROMPTOBUS_ROLE: pendingAddress },
        nativeBinding: { kind: 'claude', state: 'pending' },
      },
      options,
    );
    writeFileSync(GATE, 'hold the prelaunch observation of an absent session');
    await bindServiceClient(
      host,
      pending.clientId,
      { kind: 'managed', ...pendingTuple, record: pendingRecord },
      options,
    );
    const prelaunchView = await workspaceServiceStatus(host, options);
    if (prelaunchView.warden.observations > 0) {
      assert.ok(
        await until(() => existsSync(ENTERED)),
        'prelaunch observation reaches the owned absent-session barrier',
      );
      releaseInspect();
      assert.ok(
        await until(async () => (await workspaceServiceStatus(host, options)).warden.observations === 0),
        'prelaunch observation settles after its owned barrier is released',
      );
    }
    const beforeNative = await workspaceServiceStatus(host, options);
    const pendingBytes = existsSync(pending.credentialFile) ? readFileSync(pending.credentialFile) : null;
    assert.ok(
      beforeNative.clients === 2 && beforeNative.unknownManaged === 1 && pendingBytes !== null,
      `an exact pending native launch retains its credential as unknown before the session exists — ${JSON.stringify({
        clients: beforeNative.clients,
        unknownManaged: beforeNative.unknownManaged,
        credentialRetained: pendingBytes !== null,
      })}`,
    );
    releaseInspect();
    rmSync(GATE, { force: true });
    const originalSessions = readFileSync(LIST);
    writeFileSync(
      LIST,
      JSON.stringify([
        ...JSON.parse(originalSessions),
        { name: pendingRef, id: 'pending-native', sessionId: 'pending-native', pid: process.pid, state: 'idle' },
      ]),
    );
    const pendingJournal = readFileSync(path.join(HOME, 'tasks', pendingTask, 'task.json'));
    const pendingConnection = await initialize(pending);
    const pendingTool = await rpc(pending, pendingConnection.session, 'tools/call', {
      name: 'promptobus_send',
      arguments: { to: 'orchestrator', type: 'status', body: 'must remain undispatched' },
    });
    assert.ok(
      pendingConnection.status === 200 &&
        pendingTool.status === 403 &&
        /pending/.test(pendingTool.text) &&
        readFileSync(path.join(HOME, 'tasks', pendingTask, 'task.json')).equals(pendingJournal),
      `pending native discovery grants no actor tool authority or journal mutation — ${JSON.stringify({
        initializeStatus: pendingConnection.status,
        toolStatus: pendingTool.status,
        text: pendingTool.text,
      })}`,
    );
    writeFileSync(pendingRecord, JSON.stringify({ ...pendingTuple, launchId: 'replacement-generation' }));
    const replacedPending = await workspaceServiceStatus(host, options);
    assert.ok(
      replacedPending.clients === 1 && !existsSync(pending.credentialFile),
      'a replaced pending launch still retires its old credential without waiting for a native session',
    );
    if (existsSync(pending.credentialFile)) await revokeServiceClient(host, pending.clientId, options);
    writeFileSync(LIST, originalSessions);
  }
  async function startAndCrash() {
    const raised = await Promise.all(TASKS.map((task) => cli(['warden', '--task', task])));
    assert.ok(
      raised.every((result) => result.code === 0),
      `ordinary CLI warden commands demand two task loops without replaying the consumer entry on a Worker — ${raised.map((result) => result.stderr).join(' | ')}`,
    );
    assert.ok(
      await until(() => TASKS.every((task) => readWardenMark(HOME, task)?.pid === current.process.pid)),
      'two active tasks have distinct journal seats and the same physical service PID',
    );
    await revokeServiceClient(host, startupCredential.clientId, options);
    startupCredential = null;
    createTask(HOME, { id: EMPTY, title: 'natural no-work exit', owner: SESSION });
    writeFileSync(NATURAL_GATE, 'hold only this owned natural completion event');
    await ensureTaskWarden(host, HOME, EMPTY, options);
    upsertParticipant(
      HOME,
      TASKS[1],
      participantRecord('reviewer:missing', {
        harness: 'claude',
        sessionRef: 'missing-ref',
        sessionId: 'missing-native',
      }),
    );
    const sent = await Promise.all(
      TASKS.map((task) =>
        cli(['send', 'worker:fixture', '--task', task, '--type', 'task', '--body', `owned mail for ${task}`]),
      ),
    );
    assert.ok(
      sent.every((result) => result.code === 0),
      'ordinary CLI sends keep existing shared task demands working',
    );
    assert.ok(
      (await until(() => received.length === 2)) &&
        TASKS.every((task, index) =>
          received.some(
            (item) => item.task === task && item.text.includes(`"token":"token-${index}"`) && item.text.includes(task),
          ),
        ),
      'each task receives its own real wake and token',
    );
    let initialHealth;
    const durableKnocks = await until(() => {
      initialHealth = TASKS.map((task) => readHealth(HOME, task)['worker:fixture']);
      return initialHealth.every(
        (health, index) =>
          health?.knocks === 1 && typeof health.knockedAt === 'string' && health.wakeSession === `native-${index}`,
      );
    });
    assert.ok(
      durableKnocks,
      `the crash control observes both actual durable successful knocks before owner death — ${JSON.stringify({ received: received.length, initialHealth })}`,
    );
    const crashed = current,
      beforeCrash = TASKS.map((task) => readWardenGeneration(HOME, task));
    process.kill(crashed.process.pid, 'SIGKILL');
    if (!(await until(() => processState(crashed.process) === 'dead')))
      throw new Error('owned crashed service did not physically exit');
    current = await ensureWorkspaceService(host, options);
    owned.set(current.process.pid, current.process);
    assert.ok(
      current.url === crashed.url &&
        current.process.pid !== crashed.process.pid &&
        (await until(() =>
          TASKS.every(
            (task, index) =>
              readWardenMark(HOME, task)?.pid === current.process.pid &&
              readWardenGeneration(HOME, task) === beforeCrash[index] + 1,
          ),
        )),
      'owner preflight recovers both outstanding task demands at the retained endpoint after physical owner death',
    );
    await wait(450);
    assert.ok(
      processState(current.process) === 'alive' && (await workspaceServiceStatus(host, options)).clients === 0,
      'active task work alone retains the service beyond idle without any client grant',
    );
    assert.equal(
      received.length,
      2,
      `recovered task seats retain the previous successful knock instead of duplicating unread delivery — ${JSON.stringify(
        {
          received: received.map(({ task }) => task),
          initialHealth,
          recoveredHealth: TASKS.map((task) => readHealth(HOME, task)['worker:fixture']),
        },
      )}`,
    );
  }
  async function checkIndependentDelivery() {
    await abortTaskWarden(host, TASKS[0], options);
    readInbox(HOME, TASKS[1], 'worker:fixture');
    sendMessage(HOME, TASKS[1], {
      from: 'orchestrator',
      to: 'worker:fixture',
      type: 'task',
      body: 'second independent wake',
    });
    assert.ok(
      !existsSync(path.join(HOME, 'tasks', TASKS[0], 'supervisor.json')) &&
        readWardenMark(HOME, TASKS[1])?.pid === current.process.pid &&
        (await until(() => received.filter((item) => item.task === TASKS[1]).length === 2)),
      'aborting one task leaves the other seat and real delivery alive',
    );
  }
  async function replaceBlockedLoop() {
    rmSync(RELEASE, { force: true });
    rmSync(ENTERED, { force: true });
    const beforeEnsure = readWardenGeneration(HOME, TASKS[0]);
    writeFileSync(GATE, 'hold inspect');
    await ensureTaskWarden(host, HOME, TASKS[0], options);
    assert.ok(await until(() => existsSync(ENTERED)), 'the real provider inspect enters its owned blocking fixture');
    const previousGeneration = readWardenGeneration(HOME, TASKS[0]);
    holder = await startHolder();
    const freshProcess = requireProcess(holder.pid);
    let progress = null;
    const fresh = (async () => {
      freshCredential = await registerRoot(freshProcess);
      const connected = await initialize(freshCredential);
      const ping = await rpc(freshCredential, connected.session, 'ping');
      return { connected, ping, status: await workspaceServiceStatus(host, options) };
    })().then(
      (result) => {
        progress = result;
      },
      (error) => {
        progress = { error: error.message };
      },
    );
    const responsive = await until(() => progress !== null);
    assert.ok(
      responsive &&
        !progress.error &&
        progress.connected.status === 200 &&
        progress.ping.status === 200 &&
        progress.status.unknownClients === 0 &&
        !existsSync(RELEASE),
      `a fresh real root process grant initializes and performs authenticated ping while provider inspect remains blocked — ${progress?.error ?? 'root progress waited behind the provider poll'}`,
    );
    const aborted = abortTaskWarden(host, TASKS[0], options);
    assert.ok(
      await until(async () =>
        (await workspaceServiceStatus(host, options)).warden.tasks.some(
          (item) => item.task === TASKS[0] && item.state === 'stopping',
        ),
      ),
      'a pending task abort is visible before inspect has physically settled',
    );
    const reensured = await ensureTaskWarden(host, HOME, TASKS[0], options);
    assert.ok(
      reensured.state === 'stopping' && readWardenGeneration(HOME, TASKS[0]) === previousGeneration,
      'reensure while a round is pending retains its generation instead of overlapping a successor',
    );
    releaseInspect();
    await fresh;
    await aborted;
    // The provider can block before the first claim. Count both starts from the released seat.
    const expected = beforeEnsure + 2;
    const running = await until(
      async () =>
        readWardenGeneration(HOME, TASKS[0]) === expected &&
        (await workspaceServiceStatus(host, options)).warden.tasks.some(
          (item) => item.task === TASKS[0] && item.state === 'running' && item.pid === current.process.pid,
        ),
    );
    const seats = TASKS.map((task) => readWardenMark(HOME, task)?.pid);
    const after = readWardenGeneration(HOME, TASKS[0]);
    assert.ok(
      running && after === expected && seats.every((pid) => pid === current.process.pid),
      `a successor starts only after old cleanup and its same-PID seat survives — ${JSON.stringify({ beforeEnsure, previousGeneration, after, running, pid: current.process.pid, seats })}`,
    );
    return freshProcess;
  }
  async function checkProcessBirth(freshProcess) {
    const differentBirth =
      process.platform === 'darwin'
        ? freshProcess.birth.replace(
            /:(\d{2}) (\d{4})$/,
            (_match, seconds, year) => `:${String((Number(seconds) + 1) % 60).padStart(2, '0')} ${year}`,
          )
        : freshProcess.birth.replace(/:(\d+)$/, (_match, ticks) => `:${BigInt(ticks) + 1n}`);
    await assert.rejects(registerRoot({ ...freshProcess, birth: differentBirth }), /expired or replaced/);
    if (process.platform === 'darwin') {
      writeFileSync(PROBE_UNAVAILABLE, 'owned observer cannot provide birth');
      await assert.rejects(registerRoot(freshProcess), /birth identity is unavailable/);
      const denied = await initialize(freshCredential),
        retained = await workspaceServiceStatus(host, options);
      assert.ok(
        denied.status === 401 &&
          retained.clients === 1 &&
          retained.unknownClients === 1 &&
          existsSync(freshCredential.credentialFile),
        `unavailable OS birth refuses root admission and requests while retaining the existing unknown client — ${JSON.stringify(
          {
            denied,
            retained,
            credentialRetained: existsSync(freshCredential.credentialFile),
          },
        )}`,
      );
      rmSync(PROBE_UNAVAILABLE);
      assert.equal(
        (await initialize(freshCredential)).status,
        200,
        'restored OS birth proof returns the same root credential to service without identity replacement',
      );
    }
  }
  async function checkContactReplacement() {
    createTask(HOME, { id: CONTACT, title: 'late owned contact', owner: SESSION });
    const contactRecord = path.join(ROOT, 'contact-launch.json'),
      contactSession = 'owned-contact-native';
    writeFileSync(
      contactRecord,
      JSON.stringify({ home: HOME, task: CONTACT, address: 'worker:contact', launchId: 'contact-generation-one' }),
    );
    upsertParticipant(
      HOME,
      CONTACT,
      participantRecord('worker:contact', {
        harness: 'claude',
        sessionRef: 'contact-ref',
        sessionId: contactSession,
        sessionRecord: contactRecord,
      }),
    );
    writeWake(HOME, CONTACT, 'worker:contact', {
      socket: socketPath('fresh-contact'),
      token: 'owned-contact-token',
      session: contactSession,
    });
    const contactFile = wakeFile(HOME, CONTACT, 'worker:contact'),
      contactBytes = readFileSync(contactFile);
    const contact = REGISTRY.drivers.claude.registerWake;
    for (const [name, candidate] of [
      ['no socket', { CLAUDE_CODE_SESSION_ID: contactSession }],
      [
        'same socket without token',
        {
          CLAUDE_CODE_SESSION_ID: contactSession,
          CLAUDE_CODE_MESSAGING_SOCKET: readWake(HOME, CONTACT, 'worker:contact').socket,
        },
      ],
      [
        'different socket without token',
        { CLAUDE_CODE_SESSION_ID: contactSession, CLAUDE_CODE_MESSAGING_SOCKET: socketPath('incomplete-new-contact') },
      ],
    ]) {
      contact(HOME, CONTACT, 'worker:contact', candidate);
      assert.ok(
        readFileSync(contactFile).equals(contactBytes),
        `a Claude handover with ${name} preserves the known pair without copying its secret`,
      );
    }
    const foreign = contact(HOME, CONTACT, 'worker:contact', {
      CLAUDE_CODE_SESSION_ID: 'foreign-native',
      CLAUDE_CODE_MESSAGING_SOCKET: socketPath('foreign-contact'),
      CLAUDE_CODE_MESSAGING_TOKEN: 'foreign-token',
    });
    assert.ok(
      foreign === false && readFileSync(contactFile).equals(contactBytes),
      'a foreign session cannot replace or borrow the owned contact pair',
    );
    const contactCredential = await registerServiceClient(
      host,
      {
        cwd: ROOT,
        env: {
          ...env,
          PROMPTOBUS_TASK: CONTACT,
          PROMPTOBUS_ROLE: 'worker:contact',
          CLAUDE_CODE_SESSION_ID: contactSession,
          CLAUDE_CODE_MESSAGING_SOCKET: socketPath('stale-contact'),
          CLAUDE_CODE_MESSAGING_TOKEN: 'stale-token',
        },
        lifetime: {
          kind: 'managed',
          task: CONTACT,
          address: 'worker:contact',
          ref: 'contact-ref',
          record: contactRecord,
          launchId: 'contact-generation-one',
        },
      },
      options,
    );
    writeFileSync(
      contactRecord,
      JSON.stringify({ home: HOME, task: CONTACT, address: 'worker:contact', launchId: 'contact-generation-two' }),
    );
    const oldContact = await initialize(contactCredential);
    assert.ok(
      oldContact.status === 401 && readFileSync(contactFile).equals(contactBytes),
      'a replaced launch generation is denied before a stale contact pair can cross the actor boundary',
    );
    const retiredContact = await workspaceServiceStatus(host, options);
    assert.ok(
      retiredContact.clients === 1 &&
        !existsSync(contactCredential.credentialFile) &&
        (await initialize(freshCredential)).status === 200,
      `a replaced launch grant retires while the independent root client stays usable — ${JSON.stringify({
        retiredContact,
        contactRetained: existsSync(contactCredential.credentialFile),
        rootRetained: existsSync(freshCredential.credentialFile),
      })}`,
    );
  }
  async function checkNaturalCompletion() {
    assert.ok(
      await until(
        () =>
          existsSync(NATURAL_HELD) &&
          readWardenExit(HOME, EMPTY)?.reason === 'no live participants remain' &&
          readWardenMark(HOME, EMPTY) === null,
        (WARDEN_BEAT_SEC + 5) * 1000,
      ),
      'the existing heartbeat naturally ends a no-work loop before main handles its settled event',
    );
    const naturalGeneration = readWardenGeneration(HOME, EMPTY);
    upsertParticipant(
      HOME,
      EMPTY,
      participantRecord('worker:fixture', { harness: 'claude', sessionRef: 'ref-0', sessionId: 'native-0' }),
    );
    writeWake(HOME, EMPTY, 'worker:fixture', {
      socket: endpoints[0],
      token: 'natural-successor-token',
      session: 'native-0',
    });
    const naturalMessage = await cli([
      'send',
      'worker:fixture',
      '--task',
      EMPTY,
      '--type',
      'task',
      '--body',
      'new work after old natural cleanup',
    ]);
    const naturalDemands = await Promise.all([
      ensureTaskWarden(host, HOME, EMPTY, options),
      ensureTaskWarden(host, HOME, EMPTY, options),
    ]);
    assert.ok(
      naturalMessage.code === 0 &&
        naturalDemands.every((demand) => demand.state === 'running') &&
        readWardenMark(HOME, EMPTY) === null &&
        JSON.parse(readFileSync(path.join(paths.directory, 'warden-demand.json'), 'utf8')).tasks[EMPTY].required ===
          true,
      'new work and demand accepted during delayed natural completion stay durable without stealing the cleared seat',
    );
    rmSync(NATURAL_GATE);
    writeFileSync(NATURAL_RELEASE, 'main may accept old completion');
    assert.ok(
      (await until(
        () =>
          readWardenGeneration(HOME, EMPTY) > naturalGeneration &&
          readWardenMark(HOME, EMPTY)?.pid === current.process.pid &&
          received.filter((item) => item.text.includes(EMPTY)).length === 1,
      )) &&
        readWardenGeneration(HOME, EMPTY) === naturalGeneration + 1 &&
        (await workspaceServiceStatus(host, options)).warden.tasks.some(
          (item) => item.task === EMPTY && item.state === 'running',
        ),
      'natural completion starts exactly one successor for the later demand and wakes its new mail once',
    );
    assert.ok(
      await until(
        () =>
          existsSync(FORMATTED) &&
          readFileSync(FORMATTED, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .some(
              (item) =>
                item.pid === current.process.pid &&
                item.isMainThread &&
                item.role === 'startup' &&
                item.args[0] === 'review',
            ),
      ),
      'task stall formatting uses the original main-thread owner Host closure',
    );
  }
  async function checkIdleRestart() {
    await revokeServiceClient(host, freshCredential.clientId, options);
    freshCredential = null;
    await holder.close();
    holder = null;
    await Promise.all([...TASKS, EMPTY].map((task) => abortTaskWarden(host, task, options)));
    assert.ok(
      await until(() => processState(current.process) === 'dead'),
      'no clients and no task work permit physical service idle exit',
    );
    const previous = current.process;
    const restart = { ...options, env: { ...env, PROMPTOBUS_SERVICE_IDLE_MS: '60000' } };
    current = await ensureWorkspaceService(host, restart);
    owned.set(current.process.pid, current.process);
    const recovered = await workspaceServiceStatus(host, restart);
    assert.ok(
      recovered.running &&
        recovered.process.pid === current.process.pid &&
        recovered.process.birth === current.process.birth &&
        (current.process.pid !== previous.pid || current.process.birth !== previous.birth) &&
        processState(previous) === 'dead',
      `after idle exit a separate physical owner answers readiness with its own PID/birth — ${JSON.stringify({ previous, current, recovered })}`,
    );
    assert.ok(
      recovered.warden.tasks.length === 0 && recovered.clients === 0,
      'preflight does not restart completed empty task demands merely because their journals are still active',
    );
    await stopWorkspaceService(host, restart);
    assert.ok(
      [...owned.values()].every((identity) => processState(identity) === 'dead'),
      'all owned physical service generations exited',
    );
  }
  async function checkObservationRevision() {
    coordinator = new ServiceWarden(paths, host, serviceHarnessContext(host, env, REGISTRY), env, (error) => {
      workerFailure = error;
    });
    await coordinator.ready;
    rmSync(RELEASE, { force: true });
    rmSync(ENTERED, { force: true });
    coordinator.ensure(TASKS[0]);
    assert.ok(
      await until(() => existsSync(ENTERED)),
      'the isolated observation race reaches the same owned inspect barrier',
    );
    const nativeFile = codexSessionFile('stable-race-ref', {
      ...env,
      PROMPTOBUS_CODEX_HOME: host.harnessStateHome('codex'),
    });
    const nativeRecord = {
      ref: 'stable-race-ref',
      home: HOME,
      task: TASKS[1],
      address: 'worker:race',
      launchId: 'stable-race-generation',
      threadId: 'stable-race-native',
      holderPid: process.pid,
      state: 'idle',
    };
    writeJsonAtomic(nativeFile, nativeRecord, { mode: 0o600 });
    const originalInode = path.join(ROOT, 'observation-before-replacement.json');
    linkSync(nativeFile, originalInode);
    const participant = participantRecord('worker:race', {
      harness: 'codex',
      sessionRef: 'stable-race-ref',
      sessionId: 'stable-race-native',
      sessionRecord: nativeFile,
    });
    const revision = recordVersion(nativeFile),
      pendingView = coordinator.observe([participant], [revision]);
    writeJsonAtomic(nativeFile, {}, { mode: 0o600 });
    writeJsonAtomic(nativeFile, nativeRecord, { mode: 0o600 });
    assert.ok(
      readFileSync(nativeFile).equals(readFileSync(originalInode)) &&
        recordVersion(nativeFile).version !== revision.version,
      'restoring identical record bytes still changes its observation revision',
    );
    releaseInspect();
    assert.ok(
      (await pendingView) === null && workerFailure === null,
      'a snapshot queued before corrupt-and-restore stays unknown rather than publishing a stale death or identity',
    );
    const freshView = await coordinator.observe([participant], [recordVersion(nativeFile)]);
    assert.ok(
      participantSession(participant, freshView) === 'alive' &&
        JSON.parse(readFileSync(nativeFile, 'utf8')).launchId === 'stable-race-generation',
      'a fresh stable observation sees the live owned holder without creating a new launch proof',
    );
    await coordinator.abort(TASKS[0]);
    await coordinator.close();
    coordinator = null;
  }
});
