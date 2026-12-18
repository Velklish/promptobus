import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, cpSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { applyHygiene } from './hygiene.mjs';
import { buildWorkspace } from './scenario.mjs';
import { makeSandbox } from './sandbox.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { readDiscovery, readPrivate, writePrivate, servicePaths } from '../lib/service-state.js';
import {
  bus,
  participantRecord,
  participantOf,
  readTask,
  retitleTask,
  taskFile,
  peekInbox,
  sendMessage,
  withTaskLock,
} from '../lib/store.js';
import { retainNativeStop } from '../lib/native-lifecycle.js';
import { pilot } from './fixtures/pilot-driver.mjs';
const { rpc, finish } = pilot;

const task = 'pilot-t20261211-000001';
const actor = 'worker:pilot';

function install(root, options) {
  const pkg = path.join(root, 'package');
  const native = path.join(pkg, 'test', 'fixtures');
  mkdirSync(native, { recursive: true, mode: 0o700 });
  for (const name of ['package.json', 'bin', 'dist', 'lib', 'skills', 'schemas', 'git-preview']) {
    cpSync(path.join(import.meta.dirname, '..', name), path.join(pkg, name), {
      recursive: true,
      dereference: true,
      filter: (f) => !f.endsWith('.ts'),
    });
  }
  cpSync(path.join(import.meta.dirname, 'fixtures/pilot-driver.mjs'), path.join(native, 'pilot-driver.mjs'));
  const file = path.join(pkg, 'lib/drivers.js');
  const original = readFileSync(file, 'utf8');
  const marker = 'export const REGISTRY = createRegistry({\n    drivers: {';
  assert.equal(original.split(marker).length, 2);
  writeFileSync(
    file,
    original.replace(
      marker,
      `import {pilot} from '../test/fixtures/pilot-driver.mjs';
${marker}
        ...pilot.drivers(${JSON.stringify(options)}),`,
    ),
  );
  const bin = path.join(pkg, 'bin/promptobus.js');
  return { bin, native, version: JSON.parse(readFileSync(path.join(pkg, 'package.json'))).version };
}

function stand(t, options) {
  const root = realpathSync(makeSandbox('promptobus-harness-pilot-'));
  let cleanup, serviceHome;
  t.after(async () => {
    try {
      await cleanup?.();
    } finally {
      try {
        if (serviceHome) rmSync(serviceHome, { recursive: true, force: true });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const { ws, repo } = buildWorkspace(root, { tools: options.ids });
  const { bin, native, version } = install(root, options);
  const host = createStandaloneHost({
    cwd: ws,
    binPath: bin,
    version,
  });
  const home = host.promptobusHome();
  serviceHome = makeServiceTestDirectory('pb-owned-service-');
  const env = {
    [options.id + '_SESSION_ID']: 'pilot-owner',
    ...applyHygiene({ ...process.env }, { home: root }),
    PROMPTOBUS_SERVICE_HOME: serviceHome,
  };
  const state = path.join(root, '.promptobus', 'model-routing');
  mkdirSync(state, { recursive: true });
  const checkedAt = new Date().toISOString();
  const harnesses = Object.fromEntries(
    options.ids.map((id) => [
      id,
      {
        state: 'available',
        checkedAt,
        source: 'probe',
        message: 'fixture',
        reason: null,
        resetAt: null,
        models: [{ model: 'pilot', isDefault: true }],
      },
    ]),
  );
  writeFileSync(path.join(state, 'cache.json'), JSON.stringify({ schemaVersion: 2, takenAt: checkedAt, harnesses }));
  writeFileSync(
    path.join(root, '.promptobus', 'model-routing.json'),
    JSON.stringify({ schemaVersion: 2, payg: { allow: true } }),
  );
  const paths = servicePaths(host, env);
  const file = path.join(native, 'trace');
  const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []);
  const trace = () => lines().map((line) => JSON.parse(line));
  cleanup = async () => {
    const owners = new Map(),
      errors = [];
    function collect(read) {
      try {
        const owner = read();
        if (owner) owners.set(owner.pid + ':' + owner.birth, owner);
      } catch (error) {
        errors.push(error);
      }
    }
    collect(() => readDiscovery(paths)?.process);
    for (const line of lines()) collect(() => JSON.parse(line).owner);
    const outcomes = await Promise.allSettled([...owners.values()].map(finish));
    for (const outcome of outcomes) if (outcome.status === 'rejected') errors.push(outcome.reason);
    if (errors.length) throw new AggregateError(errors, 'pilot cleanup failed');
  };
  bus(home, { cli: host.version }).createTask({
    id: task,
    title: 'original pilot task',
    owner: participantRecord('orchestrator', { owner: 'pilot-owner' }),
  });
  const brief = path.join(ws, 'brief.md');
  const args = ['spawn', '--repo', repo, '--brief', brief, '--task', task, '--harness', options.id];
  writeFileSync(brief, 'Pilot worker\n');
  const cli = (args, reason) => {
    const run = spawnSync(process.execPath, [bin, ...args], { env, cwd: ws, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, reason ? 1 : 0, [run.signal, run.error?.message, run.stdout, run.stderr].join('\n'));
    if (reason) assert.match(run.stderr + run.stdout, reason);
    return run;
  };
  return {
    cli,
    trace,
    home,
    paths,
    native,
    host,
    env,
    repo,
    brief,
    spawn: (reason, worker = 'pilot') => cli([...args, '--worker', worker], reason),
  };
}

function participant(s, address = actor) {
  return participantOf(readTask(s.home, task), address);
}
function bindingOf(s, address) {
  return s.trace().findLast((x) => x.event === 'bound' && x.address === address);
}

function checkPending(binding) {
  assert.equal(binding.init, 200);
  assert.equal(binding.pending, 403);
  assert.match(binding.pendingError, /pending owner realization/);
}

function connection(s, address = actor) {
  const binding = bindingOf(s, address);
  checkPending(binding);
  const grant = readPrivate(binding.credential);
  assert.equal(grant.nativeBinding.kind, binding.id);
  assert.equal(grant.nativeBinding.state, 'bound');
  assert.equal(grant.nativeBinding.sessionId, binding.sessionId);
  assert.equal(grant.lifetime.task, task);
  assert.equal(grant.lifetime.address, address);
  return { ...binding, token: grant.token };
}
const call = (client, name = 'promptobus_task', args = {}, sessionId = client.sessionId) =>
  rpc(client, 'tools/call', { name, arguments: args, _meta: { sessionId } }, client.session);
function content(response) {
  assert.equal(response.status, 200, response.text);
  const answer = JSON.parse(response.text);
  assert.equal(answer.jsonrpc, '2.0');
  assert.equal(answer.id, response.id);
  assert.equal(answer.error, undefined);
  assert.ok(!answer.result.isError, answer.result.content[0].text);
  return answer.result.content[0].text;
}

function checkTask(response, title) {
  const text = content(response);
  assert.equal(text.split('\n')[0], 'task ' + task + ' · ' + title);
  assert.match(text, /^- worker:pilot /m);
  return text;
}

const first = 'pilotone';
const second = 'pilottwo';
const skip =
  !['darwin', 'linux'].includes(process.platform) && 'This platform has no implemented process-birth observer';
for (const options of [
  { id: first, ids: [first], reserve: true },
  { id: first, ids: [first], reserve: false },
  { id: second, ids: [second], reserve: true },
  { id: second, ids: [second], reserve: false },
  { id: second, ids: [first, second], reserve: true },
  { id: second, ids: [second, first], reserve: true },
]) {
  const { ids, id, reserve } = options;
  test(
    `worker ${id} (registry ${ids}, reserve=${reserve}): reads its own task across restart and delivers a message${reserve && ids.length === 1 ? ', rejects late Stop' : ''}`,
    { skip },
    async (t) => {
      const s = stand(t, options);
      const run = s.spawn();
      const owner = readDiscovery(s.paths);
      assert.notEqual(owner.process.pid, run.pid);
      assert.deepEqual(s.trace().find((x) => x.pid === run.pid && x.event === 'registry').ids, ids);
      assert.deepEqual(s.trace().find((x) => x.pid === owner.process.pid && x.service).ids, ids);
      const client = connection(s);
      assert.equal(client.id, id);
      assert.equal(client.sessionId, participant(s).metadata.sessionId);
      assert.equal(participant(s).harness, id);
      assert.deepEqual(
        s
          .trace()
          .filter((x) => x.event === 'layer')
          .map(({ lift, paths }) => ({ lift, paths })),
        [
          { lift: false, paths: [id + '.ini'] },
          { lift: true, paths: [id + '.ini'] },
        ],
      );
      assert.equal(!!participant(s).metadata.nativeLaunchId, reserve);
      assert.ok(client.launchId);
      assert.equal(participant(s).metadata[reserve ? 'nativeLaunchId' : 'driverLaunchId'], client.launchId);
      checkTask(await call(client), 'Pilot worker');
      s.cli(['service', 'stop'], /still has live clients/);
      await finish(owner.process);
      retitleTask(s.home, task, { title: 'updated pilot', restamp: true, session: 'pilot-owner' });
      s.cli(['service', 'ensure']);
      const replacement = readDiscovery(s.paths);
      assert.notEqual(owner.process.pid, replacement.process.pid);
      assert.deepEqual(s.trace().find((x) => x.pid === replacement.process.pid && x.service).ids, ids);
      checkTask(await call(client), 'updated pilot');
      assert.deepEqual(
        s
          .trace()
          .filter((x) => x.event === 'call')
          .map((x) => [x.pid, x.id, x.nativeId]),
        [owner, replacement].map((x) => [x.process.pid, id, client.sessionId]),
      );
      const msg = { to: 'orchestrator', type: 'status', body: 'worker report' };
      const refused = await call(client, 'promptobus_send', msg, 'not-the-worker');
      assert.equal(refused.status, 403);
      assert.match(refused.text, /Pilot session mismatch/);
      assert.equal(peekInbox(s.home, task, 'orchestrator').messages.length, 0);
      content(await call(client, 'promptobus_send', msg));
      const received = peekInbox(s.home, task, 'orchestrator').messages;
      assert.equal(received.length, 1);
      assert.equal(received[0].sender, 'worker-pilot');
      assert.equal(received[0].body, msg.body);
      if (reserve && ids.length === 1) await checkLateStop(s);
    },
  );
}

test(
  ': disabling managedHttp on a registered driver refuses spawn and registration with 0 writes and 0 spawns',
  { skip },
  async (t) => {
    const s = stand(t, { ids: [first], id: first, reserve: false, managedHttp: false });
    const { host, env, repo, brief } = s;
    // The runtime identity includes package paths. Both callers must use the service's own copy.
    const entry = pathToFileURL(host.binPath());
    const { spawn } = await import(new URL('../lib/spawn.js', entry));
    const { registerServiceClient } = await import(new URL('../lib/service-client.js', entry));
    const { bus: serviceBus } = await import(new URL('../lib/store.js', entry));
    const { REGISTRY } = await import(new URL('../lib/drivers.js', entry));
    const { harnessHomeVar } = await import(new URL('../lib/harness-home.js', entry));
    serviceBus(s.home, { cli: host.version });
    for (const id of Object.keys(REGISTRY.drivers)) env[harnessHomeVar(id)] = path.join(env.HOME, 'state', id);
    s.cli(['service', 'ensure']);
    const journal = taskFile(s.home, task);
    const before = readFileSync(journal, 'utf8');
    assert.deepEqual(readdirSync(s.paths.clients), []);
    function unchanged() {
      assert.equal(readFileSync(journal, 'utf8'), before);
      assert.deepEqual(readdirSync(s.paths.clients), []);
      assert.deepEqual(
        s.trace().filter((e) => e.event === 'prepare' || e.event === 'spawn'),
        [],
      );
    }
    const refused = new RegExp('harness "' + first + '" .*does not declare managedHttp');
    const tool = { ok: true, bin: process.execPath, version: '1.0.0' };
    await assert.rejects(spawn(host, { repo, brief, task, harness: first, tool }), refused);
    unchanged();
    const client = {
      cwd: host.workspaceRoot(),
      env: { ...env, PROMPTOBUS_TASK: task, PROMPTOBUS_ROLE: 'orchestrator' },
      nativeBinding: { kind: first, state: 'pending' },
    };
    await assert.rejects(registerServiceClient(host, client, { env, pollEnv: env }), refused);
    unchanged();
  },
);

test('worker: two active bindings on one driver keep separate identities', { skip }, async (t) => {
  const s = stand(t, { ids: [first], id: first, reserve: false });
  s.spawn();
  await t.test(': fake driver managed HTTP tools/call returns 403 before native binding realization', () => {
    checkPending(bindingOf(s, actor));
  });
  let primary;
  await t.test(': fake driver managed launch binds its native identity through driver admission contract', () => {
    primary = connection(s);
    assert.equal(primary.id, first);
    assert.equal(primary.sessionId, participant(s).metadata.sessionId);
  });
  if (!primary) return;
  async function reject(client, impostor) {
    const reply = await call(client, 'promptobus_task', {}, impostor);
    assert.equal(reply.status, 403);
    assert.match(reply.text, /Pilot session mismatch/);
  }
  await t.test(
    ': bound fake driver allows matching native identity and rejects spoofed identity with 403',
    async () => {
      checkTask(await call(primary), 'Pilot worker');
      await reject(primary, 'spoofed-native-id');
    },
  );
  await t.test(
    ': second fake binding rejects first binding identity (403) and succeeds with its own identity (200)',
    async () => {
      s.spawn(null, 'sibling');
      const sibling = connection(s, 'worker:sibling');
      assert.equal(sibling.id, primary.id);
      assert.equal(sibling.sessionId, participant(s, 'worker:sibling').metadata.sessionId);
      assert.notEqual(sibling.launchId, primary.launchId);
      assert.equal(sibling.launchId, participant(s, 'worker:sibling').metadata.driverLaunchId);
      assert.notEqual(sibling.sessionId, primary.sessionId);
      assert.notEqual(sibling.session, primary.session);
      assert.notEqual(sibling.credential, primary.credential);
      await reject(sibling, primary.sessionId);
      await reject(primary, sibling.sessionId);
      const secondRead = checkTask(await call(sibling), 'Pilot worker');
      assert.match(secondRead, /^- worker:sibling /m);
      checkTask(await call(primary), 'Pilot worker');
    },
  );
});

test('worker: missing registration in the service refuses a pending grant before spawn', { skip }, async (t) => {
  const s = stand(t, { ids: [first], id: first, reserve: true, omit: true });
  s.spawn(/Invalid native binding/);
  const owner = readDiscovery(s.paths);
  assert.ok(s.trace().some((e) => e.pid === owner.process.pid && e.service && !e.ids.length));
  assert.deepEqual(
    s.trace().filter((e) => ['spawn', 'call'].includes(e.event)),
    [],
  );
  assert.deepEqual(readdirSync(s.paths.clients), []);
  assert.ok(participant(s).metadata.nativeLaunchId);
  assert.equal(participant(s).metadata.nativeUnlaunched, participant(s).metadata.nativeLaunchId);
});

test(
  'reviewer: refuses missing restrictions before granting access and permits only reading the worker file',
  { skip },
  async (t) => {
    const s = stand(t, { ids: [first], id: first, reserve: true });
    s.spawn();
    const worker = participant(s);
    const file = path.join(worker.metadata.worktree, 'AGENTS.md');
    writeFileSync(file, 'Review this change\n');
    const review = ['review', worker.metadata.worktree, '--task', task, '--harness', first];
    sendMessage(s.home, task, {
      from: 'orchestrator',
      to: actor,
      type: 'status',
      body: 'worker only',
      session: 'pilot-owner',
    });
    const before = peekInbox(s.home, task, actor);
    assert.equal(before.messages[0].body, 'worker only');
    const clients = readdirSync(s.paths.clients);
    const toggle = path.join(s.native, 'missing');
    for (const [capability, reason] of [
      ['denyTools', /cannot strip session tools/],
      ['mcpDenyTools', /cannot mechanically deny MCP writes/],
      ['method', /cannot mechanically deny MCP writes/],
    ]) {
      writePrivate(toggle, capability);
      s.cli(review, reason);
      assert.deepEqual(readdirSync(s.paths.clients), clients, capability);
      assert.equal(s.trace().filter((x) => x.event === 'spawn').length, 1, capability);
      assert.deepEqual(peekInbox(s.home, task, actor), before);
      assert.deepEqual(participant(s), worker);
    }
    rmSync(toggle);
    s.cli(review);
    const reviewer = s.trace().find((x) => x.event === 'spawn' && x.address.startsWith('reviewer:'));
    assert.ok(reviewer.denyTools.includes('Write'));
    const client = connection(s, reviewer.address);
    assert.match(content(await call(client)), /task pilot-t/);
    const files = { ...client, url: client.files };
    const init = await rpc(files, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'pilot', version: '1' },
    });
    files.session = init.session;
    await rpc(files, 'notifications/initialized', {}, files.session, null);
    assert.match(content(await call(files, 'read_file', { path: file })), /Review this change/);
    const write = await call(files, 'write_file', { path: file, content: 'forbidden' });
    assert.equal(write.status, 200);
    const result = JSON.parse(write.text).result;
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'Unknown read-only tool: write_file');
    assert.equal(readFileSync(file, 'utf8'), 'Review this change\n');
    const reviewerInbox = peekInbox(s.home, task, reviewer.address);
    const ownerInbox = peekInbox(s.home, task, 'orchestrator').messages;
    content(await call(connection(s), 'promptobus_send', { to: 'orchestrator', type: 'status', body: 'for owner' }));
    assert.deepEqual(peekInbox(s.home, task, actor), before);
    assert.deepEqual(peekInbox(s.home, task, reviewer.address), reviewerInbox);
    const delivered = peekInbox(s.home, task, 'orchestrator').messages;
    assert.deepEqual(delivered.slice(0, -1), ownerInbox);
    assert.equal(delivered.length, ownerInbox.length + 1);
    assert.equal(delivered.at(-1).sender, 'worker-pilot');
    assert.equal(delivered.at(-1).body, 'for owner');
    assert.equal(participant(s).metadata.sessionId, worker.metadata.sessionId);
  },
);

async function checkLateStop(s) {
  const old = connection(s);
  const previous = participant(s);
  const stop = ['stop', actor, '--task', task];
  s.cli(stop, /not confirmed/);
  s.spawn(/active or unresolved|alive/);
  assert.deepEqual(participant(s), previous);
  assert.equal(s.trace().filter((x) => x.event === 'spawn').length, 1);
  writeFileSync(path.join(s.native, 'confirm'), 'yes');
  s.cli(stop);
  const receipt = participant(s).metadata.nativeStop.receiptFile;
  const proof = readPrivate(receipt);
  s.spawn();
  const next = connection(s);
  const current = participant(s);
  assert.notEqual(current.metadata.nativeLaunchId, previous.metadata.nativeLaunchId);
  assert.notEqual(next.sessionId, old.sessionId);
  const retained = readPrivate(current.metadata.sessionRecord);
  assert.equal(retained.ref, current.sessionRef);
  assert.equal(current.metadata.sessionId, next.sessionId);
  for (const stale of [proof, { ...retained, threadId: next.sessionId, launchId: proof.launchId }]) {
    assert.throws(
      () => withTaskLock(s.home, task, () => retainNativeStop(stale, receipt)),
      /native work is active or unresolved/,
    );
    assert.deepEqual(participant(s), current);
  }
  assert.equal((await call(old)).status, 401);
  checkTask(await call(next), 'updated pilot');
}

for (const [activation, wake, error] of [
  ['pull', 'refuse', null],
  ['pull', 'throw', /^error: Pilot wake failed$/],
  ['push', null, /registerWake/],
]) {
  test(`worker: ${activation} with ${wake ?? 'absent'} registerWake preserves join semantics`, { skip }, async (t) => {
    const s = stand(t, { ids: [first], id: first, reserve: true, activation, wake });
    const cli = s.spawn();
    const client = connection(s);
    const service = readDiscovery(s.paths).process;
    const wakes = () => s.trace().filter((x) => x.event === 'wake');
    const expected = wake
      ? [
          {
            pid: cli.pid,
            event: 'wake',
            id: client.id,
            address: 'orchestrator',
            session: 'pilot-owner',
            phase: 'spawn',
          },
        ]
      : [];
    assert.deepEqual(wakes(), expected);
    for (let i = 0; i < 2; i++) {
      const response = await call(client);
      if (error) {
        assert.equal(response.status, 200);
        const result = JSON.parse(response.text).result;
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, error);
      } else assert.match(content(response), /task pilot-t/);
      if (wake)
        expected.push({
          pid: service.pid,
          event: 'wake',
          id: client.id,
          address: actor,
          session: client.sessionId,
          phase: 'join',
        });
      assert.deepEqual(wakes(), expected, `after tools/call ${i + 1}`);
    }
  });
}
