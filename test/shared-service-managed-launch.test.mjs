import './home.mjs';
import { stopTestService } from './stop-test-service.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { managedRpc } from './fixtures/managed-rpc.mjs';
import { Readable } from 'node:stream';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { runWorkspaceService } from '../lib/service.js';
import { registerServiceClient, revokeServiceClient, serviceControl } from '../lib/service-client.js';
import {
  createOwnerEnvironment,
  finalizeManagedServiceLaunch,
  managedServiceServers,
  managedServiceHeaders,
  readManagedServiceHookContext,
  readOwnerEnvironment,
} from '../lib/service-launch.js';
import {
  readDiscovery,
  readPrivate,
  recordVersion,
  sameRecordVersion,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import {
  bus,
  createTask,
  participantRecord,
  participantOf,
  readTask,
  readWake,
  upsertParticipant,
} from '../lib/store.js';
import { bindManagedNativeStart, resolveSessionIdentity } from '../lib/drivers.js';
import { ownsClaudeLaunch } from '../lib/liftoff.js';
import { guard } from '../lib/guard.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

if (!['darwin', 'linux'].includes(process.platform)) {
  test('managed shared HTTP launch', { skip: 'This platform has no implemented process-birth observer' });
} else {
  const root = realpathSync(makeSandbox('promptobus-shared-service-managed-'));
  const privateHome = makeServiceTestDirectory('pbsvc-');
  const home = path.join(root, '.promptobus'),
    binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const nativeStore = path.join(root, 'native-account');
  mkdirSync(nativeStore, { mode: 0o700 });
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: nativeStore,
    PROMPTOBUS_HOME: home,
    PROMPTOBUS_SERVICE_HOME: privateHome,
    PROMPTOBUS_SERVICE_IDLE_MS: '60000',
    PROMPTOBUS_WARDEN: 'off',
    ROOT_ACCOUNT_SETTING: 'root-account',
  };
  for (const name of [
    'PROMPTOBUS_ROLE',
    'PROMPTOBUS_TASK',
    'PROMPTOBUS_CLAUDE_SESSION',
    'PROMPTOBUS_CURSOR_SESSION',
    'PROMPTOBUS_CODEX_SESSION',
    'PROMPTOBUS_OPENCODE_SESSION',
    'PROMPTOBUS_OWNER_ENV_FILE',
  ])
    delete env[name];
  writeHostConfig(root, { tools: [] });
  const host = createStandaloneHost({ cwd: root, binPath, version });
  const paths = servicePaths(host, env),
    runtime = runtimeIdentity(host),
    options = { env, cwd: root },
    clients = [],
    launches = [],
    factories = [];
  const owner = (input) => serviceControl(paths, { runtime, ...input });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Fixture readiness timed out');
      await wait(10);
    }
  };
  const hookOutput = new AsyncLocalStorage();
  const managedHook = async (args, hookEnv, event) => {
    const stdout = process.stdout.write,
      stderr = process.stderr.write;
    let output = '',
      error = '';
    process.stdout.write = (chunk, ...args) => {
      if (!hookOutput.getStore()) return stdout.call(process.stdout, chunk, ...args);
      output += chunk;
      return true;
    };
    process.stderr.write = (chunk, ...args) => {
      if (!hookOutput.getStore()) return stderr.call(process.stderr, chunk, ...args);
      error += chunk;
      return true;
    };
    try {
      await hookOutput.run(true, () => guard(args, hookEnv, root, Readable.from([JSON.stringify(event)])));
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
    return { output, error };
  };
  const publishUnitNative = (file, nativeId) => {
    const current = readPrivate(file),
      executable = recordVersion(realpathSync(process.execPath));
    const transcript = path.join(nativeStore, `${nativeId}.jsonl`),
      nativeProcess = requireProcess();
    writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + '\n', { mode: 0o600 });
    writePrivate(file, { ...current, nativeCommand: { executable, nativeStore, argv: ['--bg', 'fixture prompt'] } });
    const binding = { harness: 'claude', nativeStore, nativeId, process: nativeProcess };
    // This private owner unit packet tests service realization, not actual native creation.
    bindManagedNativeStart({
      harness: 'claude',
      home,
      task: current.task,
      address: current.address,
      ref: current.ref,
      record: file,
      launchId: current.launchId,
      nativeId,
      transcript,
      nativeProof: {
        version: recordVersion(file),
        binding,
        evidence: { kind: 'native-session-start', source: 'startup', ...binding, transcript, executable },
      },
    });
  };
  let serviceError;
  const service = runWorkspaceService({
    host,
    env,
    createHost: (context) => {
      factories.push(context);
      return createStandaloneHost({ cwd: context.cwd, binPath, version });
    },
  }).catch((error) => {
    serviceError = error;
  });
  try {
    await until(() => readDiscovery(paths) || serviceError);
    if (serviceError) throw serviceError;
    bus(home, { cli: version });
    const snapshotFile = createOwnerEnvironment(host, {
      ...env,
      PROMPTOBUS_ROOT_LAUNCH_FILE: '/private/root-launch-only',
      PROMPTOBUS_ROOT_FUTURE_REFERENCE: '/private/root-future-only',
      PROMPTOBUS_CLIENT_TOKEN: 'fixture-parent-client-token',
    });
    await test(`Owner snapshot strips inherited authority and refuses altered account or mode`, async () => {
      const snapshot = readOwnerEnvironment(host, snapshotFile, options);
      const bytes = readFileSync(snapshotFile, 'utf8');
      const { env: serialized } = JSON.parse(bytes);
      assert.ok(!Object.keys(serialized).some((key) => /^PROMPTOBUS_(ROOT|CLIENT)_/.test(key)));
      assert.ok(!bytes.includes('/private/root-launch-only') && !bytes.includes('/private/root-future-only'));
      assert.equal(serialized.ROOT_ACCOUNT_SETTING, 'root-account');
      assert.equal(snapshot.ROOT_ACCOUNT_SETTING, env.ROOT_ACCOUNT_SETTING);
      assert.equal(snapshot.ROOT_ACCOUNT_SETTING, 'root-account');
      assert.equal(statSync(snapshotFile).mode & 0o777, 0o600);
      assert.ok(Object.isFrozen(snapshot));
      const saved = readPrivate(snapshotFile);
      for (const changed of [
        { home: `${home}-foreign` },
        { root: `${root}-foreign` },
        { runtime: 'foreign-runtime' },
        { env: { BAD: 1 } },
      ]) {
        writePrivate(snapshotFile, { ...saved, ...changed });
        assert.throws(
          () => readOwnerEnvironment(host, snapshotFile, options),
          changed.env ? /string values/ : /identity does not match/,
        );
      }
      writePrivate(snapshotFile, saved);
      chmodSync(snapshotFile, 0o644);
      assert.throws(() => readOwnerEnvironment(host, snapshotFile, options), /owned private regular file/);
      chmodSync(snapshotFile, 0o600);
    });
    const identities = {
      claude: 'CLAUDE_CODE_SESSION_ID',
      cursor: 'CURSOR_CONVERSATION_ID',
      codex: 'CODEX_THREAD_ID',
      opencode: null,
    };
    for (const [harness, expectedVariable] of Object.entries(identities)) {
      await test(`${harness} transitions from discovery only to one native actor on the same connection`, async () => {
        const nativeId = `native-${harness}`,
          task = `launch-${harness}-t20261030-000000`;
        createTask(home, { id: task, title: 'managed native fixture', owner: nativeId });
        upsertParticipant(home, task, participantRecord('user'));
        const credential = await registerServiceClient(
          host,
          {
            cwd: root,
            env: {
              ...env,
              PROMPTOBUS_TASK: task,
              PROMPTOBUS_ROLE: 'orchestrator',
              CODEX_THREAD_ID: 'ancestor-codex',
              CLAUDE_CODE_SESSION_ID: 'ancestor-claude',
              CURSOR_CONVERSATION_ID: 'ancestor-cursor',
              OPENCODE_SESSION_ID: 'ancestor-opencode',
            },
            nativeBinding: { kind: harness, state: 'pending' },
            lifetime: { kind: 'process', process: requireProcess() },
          },
          options,
        );
        clients.push(credential);
        const before = factories.length;
        const connection = { url: credential.busUrl, protocol: '2025-06-18' };
        const rpc = (method, params, id) => managedRpc(credential, connection, method, params, id);
        const initialized = await rpc(
          'initialize',
          {
            protocolVersion: connection.protocol,
            capabilities: {},
            clientInfo: { name: 'managed-launch-fixture', version: '1' },
          },
          1,
        );
        connection.session = initialized.headers['mcp-session-id'];
        await rpc('notifications/initialized', {}, null);
        const discovered = await rpc('tools/list', {}, 2);
        const taskCall = { name: 'promptobus_task', arguments: {} };
        const denied = await rpc('tools/call', taskCall, 3);
        assert.deepEqual([initialized.status, discovered.status, denied.status], [200, 200, 403]);
        assert.equal(factories.length, before, 'pending discovery and denied calls cannot create actors');
        await owner({ operation: 'realize', clientId: credential.clientId, threadId: nativeId });
        if (harness === 'codex') taskCall._meta = { threadId: nativeId };
        const called = await rpc('tools/call', taskCall, 4);
        const actor = factories.at(-1);
        assert.equal(called.status, 200, called.text);
        assert.ok(!called.json.result?.isError && called.text.includes(task), called.text);
        assert.equal(factories.length, before + 1);
        assert.ok(Object.isFrozen(actor.env));
        if (expectedVariable) assert.equal(resolveSessionIdentity(actor.env).id, nativeId);
        for (const key of [...Object.values(identities).filter(Boolean), 'OPENCODE_SESSION_ID']) {
          if (key !== expectedVariable) assert.equal(actor.env[key], undefined, key);
        }
        const servers = managedServiceServers(harness, credential);
        assert.ok(
          !JSON.stringify(servers).includes(credential.token) &&
            !JSON.stringify(servers).includes('stdio') &&
            (harness === 'codex'
              ? servers.promptobus.bearer_token_env_var === 'PROMPTOBUS_CLIENT_TOKEN'
              : servers.promptobus.headers.Authorization.includes(
                  harness === 'cursor' ? '${env:' : harness === 'opencode' ? '{env:' : '${',
                )),
          `${harness} HTTP descriptors contain references instead of bearer bytes`,
        );
      });
    }
    const task = 'managed-record-t20261030-000000',
      address = 'worker:managed',
      ref = 'owned-managed-ref',
      nativeId = 'actual-managed-claude';
    createTask(home, { id: task, title: 'record fixture', owner: 'fixture-owner' });
    const plan = {
      argv: ['--session-id', nativeId],
      settings: {},
      mcpConfig: { mcpServers: { external: { url: 'http://external.invalid/mcp' } } },
      files: [],
    };
    const driver = {
      ...claudeDriver,
      replaceMcpServers(launch, servers) {
        Object.assign(launch.mcpConfig.mcpServers, servers);
      },
    };
    const base = {
      launch: plan,
      driver,
      home,
      task,
      address,
      ref,
      cwd: root,
      env: { ...env, PROMPTOBUS_ROLE: address },
      commonEnv: env,
    };
    await test(`Managed callers cannot manufacture root authority from child or common environment`, async () => {
      for (const [label, overrides] of [
        ['a managed caller cannot rename its captured environment as a root snapshot', {}],
        [
          'stripped child env cannot hide managed markers in the raw common snapshot',
          {
            env: { ...env, PROMPTOBUS_ROLE: 'orchestrator' },
            commonEnv: {
              ...env,
              PROMPTOBUS_ROLE: 'orchestrator',
              PROMPTOBUS_CODEX_SESSION: '/owned/managed-session',
              CODEX_HOME: '/private/managed-account',
            },
          },
        ],
      ]) {
        const before = readdirSync(paths.directory);
        await assert.rejects(
          async () => {
            const unexpected = await finalizeManagedServiceLaunch(host, {
              ...base,
              ...overrides,
              launch: { ...plan, mcpConfig: { mcpServers: {} }, files: [] },
            });
            launches.push(unexpected.service);
          },
          /private root owner environment/,
          label,
        );
        assert.deepEqual(readdirSync(paths.directory), before, label);
      }
    });
    const finalized = await finalizeManagedServiceLaunch(host, {
      ...base,
      env: {
        ...base.env,
        PROMPTOBUS_OWNER_ENV_FILE: snapshotFile,
        PROMPTOBUS_CLIENT_TOKEN: 'ancestor-token',
        CODEX_THREAD_ID: 'ancestor-codex',
      },
    });
    launches.push(finalized.service);
    const clientFile = finalized.service.credentialFile;
    const credential = readPrivate(clientFile);
    await test('Finalization preserves argv and external servers while replacing credential ownership', () => {
      assert.equal(plan.service, finalized.service);
      assert.equal(plan.argv[1], nativeId);
      assert.equal(plan.mcpConfig.mcpServers.external.url, 'http://external.invalid/mcp');
      assert.equal(finalized.env.CODEX_THREAD_ID, undefined);
      assert.ok(finalized.env.PROMPTOBUS_CLIENT_TOKEN !== 'ancestor-token');
      assert.equal(credential.nativeBinding.state, 'pending');
    });
    const record = path.join(paths.directory, 'owned-claude.json');
    const generation = { ref, home, task, address, launchId: finalized.service.launchId };
    writePrivate(record, { ...generation, sessionId: null });
    upsertParticipant(
      home,
      task,
      participantRecord(address, { harness: 'claude', sessionRef: ref, sessionRecord: record }),
    );
    await finalized.service.beforeStart(record);
    await test(`Deferred publication waits for the captured participant to hand over`, async () => {
      const previousParticipant = participantOf(readTask(home, task), address);
      const deferred = {
        ref,
        record,
        launchId: finalized.service.launchId,
        deferTaskBinding: true,
        previousParticipant,
      };
      assert.ok(
        ownsClaudeLaunch(home, task, address, deferred),
        'deferred existing task retains authority only while its captured participant is unchanged',
      );
      assert.equal(
        ownsClaudeLaunch(home, task, address, { ...deferred, launchId: 'stale-generation' }),
        false,
        'the same participant and record cannot authorize a different Claude launch',
      );
      upsertParticipant(home, task, {
        ...previousParticipant,
        metadata: { ...previousParticipant.metadata, changedGeneration: true },
      });
      assert.ok(
        !ownsClaudeLaunch(home, task, address, deferred),
        'deferred launch refuses a changed prior participant even when its old ref still matches',
      );
      upsertParticipant(home, task, previousParticipant);
      const beforeDeferredStart = readPrivate(record);
      const priorNative = {
        ...previousParticipant,
        metadata: { ...previousParticipant.metadata, sessionId: 'old-same-ref-native' },
      };
      upsertParticipant(home, task, priorNative);
      const deferredStart = {
        harness: 'claude',
        home,
        task,
        address,
        ref,
        record,
        launchId: finalized.service.launchId,
        nativeId,
        deferTaskBinding: true,
      };
      const pendingStart = bindManagedNativeStart(deferredStart);
      assert.ok(
        !pendingStart.published &&
          JSON.stringify(participantOf(readTask(home, task), address)) === JSON.stringify(priorNative),
        'same-ref deferred start does not publish through the previous native participant',
      );
      upsertParticipant(home, task, { ...priorNative, metadata: { ...priorNative.metadata, sessionId: nativeId } });
      assert.ok(
        bindManagedNativeStart(deferredStart).published,
        'the exact handed-over native participant can publish its deferred start',
      );
      upsertParticipant(home, task, previousParticipant);
      writePrivate(record, beforeDeferredStart);
    });

    const context = readManagedServiceHookContext(host, clientFile, options);
    await test(`Staged Claude credentials yield read-only headers only for the current launch`, async () => {
      assert.ok(
        context.record === record &&
          context.ref === ref &&
          readPrivate(clientFile).lifetime.kind === 'managed' &&
          readPrivate(clientFile).nativeBinding.state === 'pending',
        'owned launch binding precedes the native ID and remains pending',
      );
      const privateState = () =>
        JSON.stringify(
          [paths.directory, paths.clients].map((directory) =>
            readdirSync(directory)
              .sort()
              .map((name) => {
                const file = path.join(directory, name),
                  stat = statSync(file);
                return [name, stat.mtimeMs, stat.isFile() ? readFileSync(file, 'utf8') : null];
              }),
          ),
        );
      const priorHeadersState = privateState();
      const headers = managedServiceHeaders(host, clientFile, options);
      assert.ok(
        headers.Authorization === `Bearer ${credential.token}` && privateState() === priorHeadersState,
        'managed Claude headers read the exact staged credential without writes or service startup',
      );
      assert.ok(
        plan.mcpConfig.mcpServers.promptobus.headersHelper.includes(clientFile) &&
          plan.mcpConfig.mcpServers.promptobus.headers === undefined &&
          !JSON.stringify(plan.mcpConfig).includes(credential.token),
        'managed Claude config carries the private reference but no bearer bytes',
      );
      for (const file of [path.join(paths.clients, 'invalid.json'), path.join(root, path.basename(clientFile))]) {
        assert.throws(() => managedServiceHeaders(host, file, options), /another service/);
      }

      const staged = readPrivate(clientFile);
      for (const [change, reason] of [
        [{ runtime: 'foreign-runtime' }, /no native launch binding/],
        [{ env: { ...credential.env, PROMPTOBUS_TASK: 'another-task' } }, /task and address/],
      ]) {
        writePrivate(clientFile, { ...staged, ...change });
        assert.throws(() => managedServiceHeaders(host, clientFile, options), reason);
        writePrivate(clientFile, staged);
      }
    });
    await test(`Claude hook validates scope, preserves richer evidence and rejects replacement`, async () => {
      for (const changed of [
        { task: 'another-task' },
        { role: 'worker:foreign' },
        { home: root },
        { rootProfile: 'conflicting-root' },
      ]) {
        const before = readFileSync(clientFile, 'utf8');
        const refused = await managedHook(
          {
            host,
            home,
            task,
            role: address,
            clientFile,
            serviceHome: paths.base,
            ...changed,
          },
          env,
          { hook_event_name: 'SessionStart', session_id: nativeId },
        );
        const expected = changed.rootProfile
          ? 'Managed hook requires one owned client reference'
          : 'Managed hook scope does not match its client';
        assert.ok(
          JSON.parse(refused.output).continue === false &&
            refused.error.trim() === expected &&
            readFileSync(clientFile, 'utf8') === before,
          'managed SessionStart refuses a mismatched explicit hook scope or root profile' + ': ' + refused.error,
        );
      }
      await assert.rejects(finalized.service.realize('unproven-native'), /owned launch record/);
      assert.equal(readPrivate(clientFile).nativeBinding.state, 'pending');
      writePrivate(record, { ...readPrivate(record), sessionId: nativeId });
      await assert.rejects(finalized.service.realize(nativeId), /verified fresh creation/);
      assert.equal(readPrivate(clientFile).nativeBinding.state, 'pending');
      publishUnitNative(record, nativeId);
      const publishedVersion = recordVersion(record),
        publishedEvidence = readPrivate(record).nativeStartEvidence;
      const repeated = { ...generation, harness: 'claude', record, nativeId };
      bindManagedNativeStart(repeated);
      assert.ok(
        sameRecordVersion(publishedVersion) &&
          JSON.stringify(readPrivate(record).nativeStartEvidence) === JSON.stringify(publishedEvidence),
        'an identical Claude hook preserves the exact record version and richer same-ID evidence',
      );
      assert.throws(() => bindManagedNativeStart({ ...repeated, nativeId: 'foreign-native-id' }), /disagrees/);
      assert.ok(sameRecordVersion(publishedVersion), 'foreign hook must preserve the published record');
      await finalized.service.realize(nativeId);
      assert.equal(readPrivate(clientFile).nativeBinding.sessionId, nativeId);
      const verified = readPrivate(record);
      writePrivate(record, { ...verified, launchId: 'replacement-launch' });
      assert.throws(() => readManagedServiceHookContext(host, clientFile, options), /record identity changed/);
      writePrivate(record, verified);
    });
    await test(`Future owner publishes distinct native records and grants for both scopes`, async () => {
      const lateTask = 'late-owner-t20261030-000000',
        lateRef = 'late-owner-ref',
        aliasTask = 'alias-owner-t20261030-000000';
      const aliasRecord = path.join(paths.directory, 'alias-owner.json');
      const latePlan = {
        argv: [],
        settings: {},
        mcpConfig: { mcpServers: { parent_bus: { command: 'old-stdio' } } },
        files: [],
        serviceScopes: [{ server: 'parent_bus', task: aliasTask, address: 'orchestrator', record: aliasRecord }],
      };
      const late = await finalizeManagedServiceLaunch(host, {
        launch: latePlan,
        driver,
        home,
        task: lateTask,
        address: 'orchestrator',
        ref: lateRef,
        cwd: root,
        env: { ...env, PROMPTOBUS_OWNER_ENV_FILE: snapshotFile },
        commonEnv: env,
        deferTaskBinding: true,
      });
      launches.push(late.service);
      const lateRecord = path.join(paths.directory, 'late-owner.json');
      writePrivate(lateRecord, {
        ref: lateRef,
        home,
        task: lateTask,
        address: 'orchestrator',
        launchId: late.service.launchId,
        sessionId: 'late-native',
      });
      writePrivate(aliasRecord, {
        ref: lateRef,
        home,
        task: aliasTask,
        address: 'orchestrator',
        launchId: late.service.launchId,
        sessionId: 'late-native',
      });
      await late.service.beforeStart(lateRecord);
      const aliasVariable = Object.keys(late.env).find((name) => name.startsWith('PROMPTOBUS_CLIENT_TOKEN_'));
      assert.ok(
        aliasVariable &&
          late.env[aliasVariable] !== late.env.PROMPTOBUS_CLIENT_TOKEN &&
          latePlan.mcpConfig.mcpServers.parent_bus.headersHelper !==
            latePlan.mcpConfig.mcpServers.promptobus.headersHelper &&
          !JSON.stringify(latePlan.mcpConfig).includes(late.env[aliasVariable]) &&
          latePlan.mcpConfig.mcpServers.parent_bus.command === undefined,
        'an additional task connection receives its own reference and credential',
      );
      assert.ok(
        !existsSync(path.join(home, 'tasks', lateTask)) &&
          readPrivate(late.service.credentialFile).lifetime.kind === 'reservation',
        'a future owner stages its record without creating a fake task or actor Host',
      );
      await managedHook(
        {
          host,
          home,
          task: lateTask,
          role: 'orchestrator',
          clientFile: late.service.credentialFile,
          serviceHome: paths.base,
        },
        {
          ...env,
          CLAUDE_CODE_MESSAGING_SOCKET: '/unpublished-contact.sock',
          CLAUDE_CODE_MESSAGING_TOKEN: 'unpublished-contact-token',
        },
        { hook_event_name: 'SessionStart', session_id: 'late-native' },
      );
      assert.ok(
        readWake(home, lateTask, 'orchestrator') === null && !existsSync(path.join(home, 'tasks', lateTask)),
        'an unpublished deferred SessionStart cannot publish a native contact point',
      );
      for (const [id, sessionRecord] of [
        [lateTask, lateRecord],
        [aliasTask, aliasRecord],
      ]) {
        createTask(home, { id, title: 'published owner', owner: 'late-native' });
        upsertParticipant(
          home,
          id,
          participantRecord('orchestrator', {
            harness: 'claude',
            sessionRef: lateRef,
            sessionId: 'late-native',
            sessionRecord,
          }),
        );
      }
      for (const file of [lateRecord, aliasRecord]) publishUnitNative(file, 'late-native');
      await late.service.realize('late-native');
      assert.ok(
        readPrivate(late.service.credentialFile).lifetime.kind === 'managed' &&
          readPrivate(late.service.credentialFile).nativeBinding.sessionId === 'late-native',
        'actual owner publication upgrades the staged reservation before realization',
      );
    });
  } finally {
    for (const launch of launches) if (existsSync(launch.credentialFile)) await launch.revoke();
    for (const credential of clients)
      if (existsSync(credential.credentialFile)) await revokeServiceClient(host, credential.clientId, options);
    if (!serviceError) await stopTestService(paths, runtime);
    await service;
    rmSync(privateHome, { recursive: true, force: true });
  }
  if (serviceError) throw serviceError;
}
