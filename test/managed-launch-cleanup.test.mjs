import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { codexDriver, participantCodexHome } from '../lib/driver-codex.js';
import { lockFile as cursorLockFile, sessionFile as cursorFile } from '../lib/cursor-persist.js';
import {
  holderAsk,
  pidAlive,
  readSession,
  reapHolder,
  sessionFile as codexFile,
  STOP_TIMEOUT_MS,
  writeSession,
} from '../lib/codex-session.js';
import { lead } from '../lib/lead.js';
import { launchDirectManagedDriver, LiveAdmissionError, reservedSpawn } from '../lib/live-reservation.js';
import { report } from '../lib/report.js';
import {
  finalizeManagedServiceLaunch,
  registerManagedServiceLaunch,
  revokeFailedManagedLaunch,
} from '../lib/service-launch.js';
import { authorizeStrictPreflight, prepareStrictLaunch } from '../lib/strict-launch.js';
import {
  prepareServicePaths,
  processStateAsync,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { createTask, participantOf, participantRecord, readTask, upsertParticipant } from '../lib/store.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import { installHarness } from './harness-codex.mjs';
import { makeSandbox, makeSockDir, stubCommand, writeHostConfig } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-launch-cleanup-'));
const home = path.join(root, '.promptobus'),
  task = 'cleanup-t20261101-120000';
writeHostConfig(root, { tools: ['cursor', 'codex'] });
const host = createStandaloneHost({ cwd: root });
createTask(home, { id: task, title: 'managed launch cleanup' });
const bin = path.join(root, 'bin');
const env = { ...process.env, PROMPTOBUS_CURSOR_HOME: path.join(root, 'cursor') };
const harness = await installHarness({ binDir: bin, env });
env.PATH = process.env.PATH;
const owner = path.join(root, 'auth-owner');
mkdirSync(owner);
env.PROMPTOBUS_CODEX_OWNER_HOME = owner;
stubCommand(bin, 'tmux', 'console.error("fixture pty provider refused"); process.exit(23);');

async function failedLaunch(driver, stage) {
  const address = `worker:${driver.id}-${stage}`,
    ref = `failed-${driver.id}-${stage}`,
    launchId = `launch-${driver.id}-${stage}`;
  upsertParticipant(
    home,
    task,
    participantRecord(address, {
      harness: driver.id,
      sessionRef: ref,
      ...(driver.id === 'codex' ? { nativeLaunchId: launchId } : {}),
    }),
  );
  const record = driver.id === 'cursor' ? cursorFile(ref, env) : codexFile(ref, env);
  const codexHome = driver.id === 'codex' ? participantCodexHome({ task, address }, env) : null;
  writeFileSync(
    path.join(owner, 'auth.json'),
    stage === 'auth' ? '{"auth_mode":"chatgpt","tokens":{}}' : '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture"}',
  );
  if (stage === 'files') writeFileSync(path.join(root, 'blocked-native-files'), 'fixture');
  const original = new Error(`${stage} native launch refused`),
    revokeError = new Error('fixture revocation refused');
  let revokes = 0,
    driverError,
    callerError;
  const plan = {
    argv: [],
    cwd: root,
    prompt: 'fixture',
    settings: {},
    mcpConfig: { mcpServers: {} },
    codexHome,
    trustProject: false,
    prelaunchBinding: { sessionRecord: record },
    ...(stage === 'files'
      ? { privateHomeFiles: [{ path: path.join(root, 'blocked-native-files', 'native'), text: 'fixture' }] }
      : {}),
    service: {
      launchId,
      clientId: 'fixture-client',
      credentialFile: '/owned/fixture-client',
      beforeStart: async () => {
        if (stage === 'cleanup') mkdirSync(cursorLockFile(ref, env));
        if (stage === 'before-start') throw original;
      },
      realize: async () => {
        if (stage === 'bind') throw original;
      },
      revoke: async () => {
        revokes += 1;
        if (stage !== 'cleanup') throw revokeError;
      },
    },
  };
  const previousExit = process.exit;
  process.exit = (code) => {
    throw new Error(`fixture intercepted EXIT:${code}`);
  };
  try {
    try {
      await driver.spawn(plan, {
        tool: {
          bin:
            stage === 'ready'
              ? path.join(root, 'missing-codex')
              : path.join(bin, driver.id === 'cursor' ? 'cursor-unused' : 'codex'),
        },
        host,
        home,
        task,
        address,
        ref,
        role: 'worker',
        cwd: root,
        env,
        persist: () => {},
        awaitOptions: { tries: 1, delayMs: 0 },
      });
    } catch (error) {
      driverError = error;
    }
    try {
      await revokeFailedManagedLaunch(plan, driverError);
    } catch (error) {
      callerError = error;
    }
    assert.ok(existsSync(record) && (!codexHome || existsSync(codexHome)), record);
    assert.ok(
      driverError instanceof AggregateError &&
        callerError === driverError &&
        (stage === 'cleanup'
          ? driverError.errors[1] instanceof Error && driverError.errors[1].message.includes(cursorLockFile(ref, env))
          : driverError.errors[1] === revokeError) &&
        driverError.errors[0] !== revokeError &&
        driverError.cause === driverError.errors[0] &&
        driverError.message.includes(record) &&
        (stage === 'cleanup' || driverError.message.includes(revokeError.message)) &&
        driverError.message.includes('state is unknown') &&
        revokes === 1 &&
        (!['before-start', 'bind'].includes(stage) || driverError.errors[0] === original),
      JSON.stringify({ message: callerError?.message, revokes }),
    );
  } finally {
    process.exit = previousExit;
    const held = driver.id === 'codex' ? readSession(ref, env) : null;
    let cleanupFailure;
    if (held?.holderPid) {
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      /* oxlint-disable no-unsafe-finally -- The inner catch records cleanup failures for the fixture verdict. */
      try {
        if (held.holderProcess?.pid !== held.holderPid) throw new Error('Fixture holder lifetime is unknown');
        let settled = false;
        while (Date.now() < deadline) {
          const current = readSession(ref, env);
          if (
            current?.launchId !== held.launchId ||
            current.holderPid !== held.holderPid ||
            current.holderProcess?.birth !== held.holderProcess.birth
          )
            throw new Error('Fixture holder generation changed during cleanup');
          if ((await processStateAsync(held.holderProcess)) === 'dead') {
            settled = true;
            break;
          }
          if (current.rpcSocket) {
            let ready = false;
            try {
              await holderAsk(ref, 'status', {}, env, Math.max(1, Math.min(200, deadline - Date.now())));
              ready = true;
            } catch {
              /* A published socket may not yet be listening. */
            }
            if (ready) {
              await reapHolder(ref, env, Math.max(1, deadline - Date.now()));
              settled = true;
              break;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!settled || Date.now() >= deadline)
          throw new Error('Fixture holder neither exited nor published a ready RPC within cleanup allowance');
        const final = readSession(ref, env);
        if (
          final?.launchId !== held.launchId ||
          final.holderPid !== held.holderPid ||
          final.holderProcess?.birth !== held.holderProcess.birth
        )
          throw new Error('Fixture holder generation changed before removal');
        if ((await processStateAsync(held.holderProcess)) !== 'dead')
          throw new Error('Fixture holder exit is unconfirmed');
        if (
          final.appProcess
            ? final.appProcess.pid !== final.appPid || (await processStateAsync(final.appProcess)) !== 'dead'
            : pidAlive(final.appPid)
        ) {
          throw new Error('Fixture app-server exit is unconfirmed');
        }
      } catch (error) {
        cleanupFailure = error;
      }
      /* oxlint-enable no-unsafe-finally */
      assert.ok(
        !cleanupFailure,
        String(
          cleanupFailure?.stack ??
            `codex ${stage} cleanup confirms the owned holder exit before removing retained resources`,
        ),
      );
    }
    if (!cleanupFailure) {
      rmSync(record, { force: true });
      if (stage === 'cleanup') rmSync(cursorLockFile(ref, env), { recursive: true, force: true });
      if (codexHome) rmSync(codexHome, { recursive: true, force: true });
    }
  }
}

try {
  for (const [driver, stages] of [
    [cursorDriver, ['pty', 'cleanup']],
    [codexDriver, ['auth', 'files', 'before-start', 'bind', 'ready']],
  ])
    for (const stage of stages) await test(`${driver.id} rollback after ${stage}`, () => failedLaunch(driver, stage));
} finally {
  harness.restore();
}

await test('Failed registry cleanup retains only the primary record', () => {
  const onDropError = new Error('fixture participant-home cleanup refused');
  const sidecar = path.join(root, 'removed-sidecar');
  writeFileSync(sidecar, 'fixture');
  const registryEnv = { PROMPTOBUS_CURSOR_HOME: path.join(root, 'failed-registry-drop') };
  const registry = createHarnessRegistry({
    harness: 'cursor',
    sidecars: () => [sidecar],
    onDrop: () => {
      throw onDropError;
    },
  });
  registry.writeSession(
    { ref: 'failed-drop', sessionId: 'actual-owned-id', codexHome: '/retained/home-reference' },
    registryEnv,
  );
  let onDropFailure;
  try {
    registry.dropSession('failed-drop', registryEnv);
  } catch (error) {
    onDropFailure = error;
  }
  assert.ok(
    onDropFailure === onDropError &&
      registry.readSession('failed-drop', registryEnv)?.sessionId === 'actual-owned-id' &&
      registry.readSession('failed-drop', registryEnv)?.codexHome === '/retained/home-reference',
    'registry onDrop failure retains primary record and exact native/home references',
  );
  assert.ok(!existsSync(sidecar), 'retained primary record does not imply already removed sidecars are preserved');
});

const privateHome = realpathSync(makeSockDir('pb-rollback-').dir);
const serviceEnv = { ...process.env, PROMPTOBUS_HOME: home, PROMPTOBUS_SERVICE_HOME: privateHome };
for (const key of [
  'PROMPTOBUS_ROLE',
  'PROMPTOBUS_TASK',
  'PROMPTOBUS_OWNER_ENV_FILE',
  'PROMPTOBUS_CLAUDE_SESSION',
  'PROMPTOBUS_CURSOR_SESSION',
  'PROMPTOBUS_CODEX_SESSION',
  'PROMPTOBUS_OPENCODE_SESSION',
])
  delete serviceEnv[key];
const paths = servicePaths(host, serviceEnv),
  runtime = runtimeIdentity(host);
prepareServicePaths(paths);
const discovery = {
  schemaVersion: 1,
  root: paths.root,
  home: paths.home,
  runtime,
  version: host.version,
  url: 'http://127.0.0.1:32123/',
  process: requireProcess(),
};
writePrivate(paths.discovery, discovery);
writePrivate(paths.owner, { token: 'a'.repeat(64) });
let mode, registers, clients, revocations, actorEnvironments;
function resetRegistrations() {
  registers = 0;
  clients = [];
  revocations = [];
  actorEnvironments = [];
}
const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const input = JSON.parse(body);
  const answer = (status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  if (input.operation === 'status')
    return answer(200, {
      ...discovery,
      clients: clients.length,
      reservations: clients.length,
      unknownClients: 0,
      unknownManaged: 0,
      sessions: 0,
      warden: { tasks: [], observations: 0 },
    });
  if (input.operation === 'register') {
    actorEnvironments.push(input.client.env);
    registers += 1;
    if (mode === 'register' && registers === 3) return answer(503, { error: 'fixture third registration refused' });
    const clientId = `${String(registers).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const credentialFile = path.join(paths.clients, `${clientId}.json`);
    const credential = {
      clientId,
      credentialFile,
      token: 'SECRET-FIXTURE-TOKEN',
      busUrl: `${discovery.url}mcp/client/${clientId}`,
      filesUrl: null,
    };
    writePrivate(credentialFile, credential);
    clients.push(credential);
    return answer(200, credential);
  }
  if (input.operation === 'revoke') {
    revocations.push(input.clientId);
    if (mode !== 'clean' && clients.slice(0, 2).some((client) => client.clientId === input.clientId))
      return answer(503, { error: `fixture revoke refused ${input.clientId}` });
    rmSync(clients.find((client) => client.clientId === input.clientId).credentialFile, { force: true });
    return answer(200, {});
  }
  answer(400, { error: 'unexpected fixture operation' });
});
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.controlSocket, resolve);
  });
  for (mode of ['register', 'config', 'revoke']) {
    await test(`Revoke only the owned credentials after ${mode} fails`, async () => {
      resetRegistrations();
      const configError = new Error('fixture config replacement refused'),
        nativeError = new Error('fixture native launch refused');
      const launch = {
        argv: [],
        files: [],
        env: { PROMPTOBUS_ROOT_LAUNCH_FILE: '/private/root-launch' },
        serviceScopes: ['alias-one', 'alias-two'].map((server) => ({
          server,
          task,
          address: 'orchestrator',
          record: path.join(root, `${server}.json`),
        })),
      };
      let failure,
        callerFailure,
        afterRevokeCalls = 0;
      try {
        await finalizeManagedServiceLaunch(host, {
          launch,
          driver: {
            ...claudeDriver,
            replaceMcpServers() {
              if (mode === 'config') throw configError;
            },
          },
          home,
          task,
          address: 'worker:rollback',
          ref: 'rollback',
          cwd: root,
          env: { ...serviceEnv, PROMPTOBUS_ROOT_FUTURE_KEY: 'root-only' },
          commonEnv: serviceEnv,
        });
        if (mode === 'revoke') await revokeFailedManagedLaunch(launch, nativeError);
      } catch (error) {
        failure = error;
      }
      try {
        await revokeFailedManagedLaunch(launch, failure, () => {
          afterRevokeCalls += 1;
        });
      } catch (error) {
        callerFailure = error;
      }
      const firstMessage =
        mode === 'register'
          ? 'fixture third registration refused'
          : mode === 'config'
            ? configError.message
            : nativeError.message;
      assert.ok(
        failure instanceof AggregateError &&
          failure.errors[0].message === firstMessage &&
          failure.cause === failure.errors[0] &&
          failure.errors.length === 3 &&
          (mode !== 'config' || failure.errors[0] === configError) &&
          failure.message.includes(firstMessage) &&
          clients
            .slice(0, 2)
            .every(
              (client) =>
                failure.message.includes(client.clientId) &&
                failure.message.includes(client.credentialFile) &&
                existsSync(client.credentialFile),
            ) &&
          !failure.message.includes('SECRET-FIXTURE-TOKEN'),
        failure?.message,
      );
      assert.ok(
        callerFailure === failure && afterRevokeCalls === 0 && revocations.length === clients.length,
        JSON.stringify({ afterRevokeCalls, attempts: revocations }),
      );
      assert.ok(
        revocations.length === clients.length &&
          clients.every((client) => revocations.filter((id) => id === client.clientId).length === 1) &&
          clients.slice(2).every((client) => !existsSync(client.credentialFile)),
        JSON.stringify(revocations),
      );
      assert.ok(
        actorEnvironments.length === registers &&
          actorEnvironments.every((env) => !Object.keys(env).some((key) => key.startsWith('PROMPTOBUS_ROOT_'))),
        `${mode} registers each managed actor without root launch environment keys`,
      );
      if (mode === 'revoke') {
        assert.ok(
          !!launch.env.PROMPTOBUS_OWNER_ENV_FILE &&
            !Object.keys(launch.env).some((key) => key.startsWith('PROMPTOBUS_ROOT_')),
          'the finalized child retains only its private owner bootstrap reference',
        );
        try {
          await launch.service.revoke();
        } catch {
          /* the first unknown outcome remains the result */
        }
        assert.equal(
          revocations.length,
          clients.length,
          'service revoke does not repeat an operation with an unknown outcome',
        );
      }
    });
  }

  await test('Public rollback preserves prior history and separates later retries', async (t) => {
    const publicHarness = await installHarness({ binDir: bin });
    const savedServiceHome = process.env.PROMPTOBUS_SERVICE_HOME,
      savedOwner = process.env.PROMPTOBUS_CODEX_OWNER_HOME;
    process.env.PROMPTOBUS_SERVICE_HOME = privateHome;
    process.env.PROMPTOBUS_CODEX_OWNER_HOME = owner;
    const replace = codexDriver.replaceMcpServers;
    const publicTask = 'rollback-resume-t20261101-000001',
      publicRef = 'rollback-public-root',
      nativeId = 'retained-root-fixture-id';
    const [oldHolder, oldApp] = await Promise.all(
      [0, 1].map(async () => {
        const child = spawn(
          process.execPath,
          ['-e', 'process.send("ready");process.once("message",()=>process.exit(0));'],
          { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
        );
        await new Promise((resolve) => child.once('message', resolve));
        const identity = requireProcess(child.pid),
          closed = new Promise((resolve) => child.once('close', resolve));
        child.send('exit');
        await closed;
        return identity;
      }),
    );
    const oldHome = participantCodexHome({ task: publicTask, address: 'orchestrator' });
    mkdirSync(oldHome, { recursive: true });
    // Private known current-version state reaches finalization rollback, not native genesis.
    const oldRecord = {
      ref: publicRef,
      launchId: 'retained-public-generation',
      home,
      task: publicTask,
      address: 'orchestrator',
      cwd: root,
      codexHome: oldHome,
      threadId: nativeId,
      holderPid: oldHolder.pid,
      appPid: oldApp.pid,
      nativeAdmissionSchema: 1,
      holderProcess: oldHolder,
      appProcess: oldApp,
      nativeAdmission: { harness: 'codex', nativeStore: realpathSync(oldHome), nativeId, process: oldApp },
      nativeAdmissionEvidence: {
        kind: 'codex-thread-api',
        method: 'thread/start',
        nativeStore: realpathSync(oldHome),
        nativeId,
        process: oldApp,
      },
      role: 'orchestrator',
      state: 'dead',
      sandbox: 'danger-full-access',
    };
    writeSession(oldRecord);
    createTask(home, { id: publicTask, title: 'Retained public resume', owner: nativeId });
    upsertParticipant(
      home,
      publicTask,
      participantRecord('orchestrator', {
        harness: 'codex',
        mode: 'managed',
        model: codexDriver.options.defaultModel,
        sessionRef: publicRef,
        sessionId: nativeId,
        owner: nativeId,
        nativeLaunchId: oldRecord.launchId,
        sessionRecord: codexFile(publicRef),
      }),
    );
    async function failConfiguration(operation, run) {
      mode = 'config';
      resetRegistrations();
      const cause = new Error(`public ${operation} final config refused`);
      let prepared;
      codexDriver.replaceMcpServers = (launch) => {
        prepared = launch;
        throw cause;
      };
      try {
        await run();
      } catch (failure) {
        return { cause, prepared, failure };
      } finally {
        codexDriver.replaceMcpServers = replace;
      }
      assert.fail(`${operation} succeeded despite config refusal`);
    }
    try {
      await t.test('Resume retains the previous launch after revoke fails', async () => {
        const before = readFileSync(codexFile(publicRef), 'utf8');
        const {
          cause: configError,
          prepared: preparedLaunch,
          failure: publicFailure,
        } = await failConfiguration('resume', () => lead(host, { task: publicTask, resume: true }));
        const owner = participantOf(readTask(home, publicTask), 'orchestrator');
        assert.ok(
          publicFailure instanceof AggregateError &&
            publicFailure.errors[0] === configError &&
            publicFailure.cause === configError &&
            owner.metadata.launcherPid === process.pid &&
            owner.metadata.nativeLaunchId === oldRecord.launchId &&
            owner.metadata.sessionRecord === codexFile(publicRef) &&
            preparedLaunch.service?.clientId === clients[0].clientId &&
            preparedLaunch.service.credentialFile === clients[0].credentialFile &&
            preparedLaunch.launchId === undefined &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
              preparedLaunch.service.launchId,
            ) &&
            preparedLaunch.service.launchId !== oldRecord.launchId &&
            readFileSync(codexFile(publicRef), 'utf8') === before &&
            revocations.length === 1 &&
            existsSync(clients[0].credentialFile),
          publicFailure?.stack,
        );
      });
      await t.test('Reporter keeps the reservation pending after revoke fails', async () => {
        const reporterTask = 'rollback-reporter-t20261101-000001';
        createTask(home, {
          id: reporterTask,
          title: 'Retained public reporter reservation',
          owner: 'fixture-root-owner',
        });
        const {
          cause: reporterConfigError,
          prepared: reporterLaunch,
          failure: reporterFailure,
        } = await failConfiguration('reporter', () => report(host, { task: reporterTask, harness: 'codex' }));
        const reporter = participantOf(readTask(home, reporterTask), 'reporter');
        assert.ok(
          reporterFailure instanceof AggregateError &&
            reporterFailure.errors[0] === reporterConfigError &&
            reporter.metadata.nativeLaunchId === reporterLaunch.launchId &&
            reporter.metadata.nativeUnlaunched === undefined &&
            reporter.metadata.pending === true &&
            reporter.metadata.launchPid === process.pid &&
            !!reporter.metadata.launchToken &&
            reporterLaunch.service?.clientId === clients[0].clientId &&
            reporterLaunch.service.credentialFile === clients[0].credentialFile &&
            reporterLaunch.service.launchId === reporterLaunch.launchId &&
            revocations.length === 1 &&
            existsSync(clients[0].credentialFile),
          reporterFailure?.stack,
        );
      });

      let finalPhaseMode = 'refuse';
      const strictCleanupHost = Object.create(host);
      strictCleanupHost.strictLaunchPolicy = {
        version: STRICT_LAUNCH_POLICY_VERSION,
        resolveHarnesses: async () => ({
          status: 'ready',
          harnesses: ['codex'],
          source: 'declared',
          sourcePath: path.join(root, 'promptobus.json'),
          revision: 'cleanup-rev-1',
        }),
        authorizeLaunch: async (input) => {
          if (input.phase === 'final' && finalPhaseMode === 'refuse') {
            return { status: 'refused', code: 'harness-disabled', detail: 'codex disabled before grant completion' };
          }
          return { status: 'allowed' };
        },
        prepareLaunch: async ({ target, attempt }) => ({
          status: 'prepared',
          checkout: target.cwd,
          attemptId: attempt.attemptId,
          selectionRevision: attempt.selectionRevision,
          contextRevision: 'cleanup-ctx-1',
          receiptId: 'cleanup-rcpt-1',
          managedPaths: [],
        }),
      };

      const makeStrictAdmission = async (taskId) => {
        const resolved = {
          policy: strictCleanupHost.strictLaunchPolicy,
          selection: await strictCleanupHost.strictLaunchPolicy.resolveHarnesses({ kind: 'participant', cwd: root }),
          harnesses: ['codex'],
          eligible: ['codex'],
        };
        const admission = await authorizeStrictPreflight(resolved, {
          cwd: root,
          driver: codexDriver,
          role: 'worker',
          catalogRole: 'worker',
          task: { id: taskId, purpose: 'technical' },
          mode: 'new',
        });
        await prepareStrictLaunch(admission, root);
        return admission;
      };

      await t.test('A partial revoke keeps failed grants and never retries a revoke', async () => {
        mode = 'revoke';
        finalPhaseMode = 'refuse';
        resetRegistrations();
        const multiAdmission = await makeStrictAdmission(task);
        const multiLaunch = {
          argv: [],
          files: [],
          mcpConfig: { mcpServers: {} },
          serviceScopes: ['alias-one', 'alias-two'].map((serverName) => ({
            server: serverName,
            task,
            address: 'orchestrator',
            record: path.join(root, `${serverName}.json`),
          })),
        };
        let finalRevokeFailure,
          finalCallerFailure,
          afterFinalRevoke = 0;
        try {
          await finalizeManagedServiceLaunch(strictCleanupHost, {
            launch: multiLaunch,
            driver: codexDriver,
            home,
            task,
            address: 'worker:final-revoke',
            ref: 'final-revoke',
            cwd: root,
            env: serviceEnv,
            commonEnv: serviceEnv,
            strictLaunch: multiAdmission,
          });
        } catch (error) {
          finalRevokeFailure = error;
        }
        try {
          await revokeFailedManagedLaunch(multiLaunch, finalRevokeFailure, () => {
            afterFinalRevoke += 1;
          });
        } catch (error) {
          finalCallerFailure = error;
        }
        assert.ok(
          finalRevokeFailure instanceof AggregateError &&
            finalCallerFailure === finalRevokeFailure &&
            /harness-disabled.*codex disabled before grant completion/.test(
              finalRevokeFailure.errors[0]?.message ?? '',
            ) &&
            finalRevokeFailure.errors.length === 3 &&
            clients
              .slice(0, 2)
              .every(
                (client) =>
                  finalRevokeFailure.message.includes(client.clientId) &&
                  finalRevokeFailure.message.includes(client.credentialFile) &&
                  existsSync(client.credentialFile),
              ) &&
            !existsSync(clients[2].credentialFile) &&
            afterFinalRevoke === 0 &&
            revocations.length === 3,
          finalRevokeFailure?.message,
        );
        try {
          await multiLaunch.service.revoke();
        } catch {
          /* unknown cleanup outcome stays memoized */
        }
        assert.equal(
          revocations.length,
          3,
          'retrying service revoke after partial final-refusal cleanup does not repeat failed revocations',
        );
        for (const client of clients.slice(0, 2)) rmSync(client.credentialFile, { force: true });
      });

      await t.test('Final refusal keeps the reporter pending when revoke fails', async () => {
        const strictReportTask = 'rollback-strict-reporter-t20261101-000001';
        createTask(home, {
          id: strictReportTask,
          title: 'Strict reporter final refusal cleanup',
          owner: 'fixture-root-owner',
        });
        mode = 'revoke';
        finalPhaseMode = 'refuse';
        resetRegistrations();
        const origCodexSpawn = codexDriver.spawn;
        let strictReportSpawns = 0;
        codexDriver.spawn = async (...args) => {
          strictReportSpawns += 1;
          return origCodexSpawn(...args);
        };
        let strictReportErr;
        try {
          await report(strictCleanupHost, { task: strictReportTask, harness: 'codex' });
        } catch (error) {
          strictReportErr = error;
        } finally {
          codexDriver.spawn = origCodexSpawn;
        }
        const strictReporter = participantOf(readTask(home, strictReportTask), 'reporter');
        assert.ok(
          strictReportSpawns === 0 &&
            strictReportErr instanceof AggregateError &&
            /harness-disabled/.test(strictReportErr.errors[0]?.message ?? '') &&
            strictReportErr.message.includes(clients[0].clientId) &&
            strictReportErr.message.includes(clients[0].credentialFile) &&
            existsSync(clients[0].credentialFile) &&
            strictReporter?.metadata.pending === true &&
            strictReporter.metadata.nativeUnlaunched === undefined &&
            revocations.length === 1,
          strictReportErr?.message,
        );
        rmSync(clients[0].credentialFile, { force: true });
      });

      mode = 'clean';

      const deferredTask = 'deferred-strict-t20261101-000001';
      createTask(home, { id: deferredTask, title: 'Deferred strict final check', owner: 'fixture-root-owner' });
      for (const entryKind of ['reservedSpawn', 'direct']) {
        await t.test(`Reject stale cleanup through ${entryKind}`, async () => {
          resetRegistrations();
          finalPhaseMode = 'allow';
          const deferredAdmission = await makeStrictAdmission(deferredTask);
          const deferredLaunch = { argv: [], files: [], mcpConfig: { mcpServers: {} } };
          await registerManagedServiceLaunch(strictCleanupHost, {
            launch: deferredLaunch,
            driver: codexDriver,
            home,
            task: deferredTask,
            address: `worker:deferred-${entryKind}`,
            ref: `deferred-${entryKind}`,
            cwd: root,
            env: serviceEnv,
            commonEnv: serviceEnv,
            strictLaunch: deferredAdmission,
          });
          assert.ok(
            clients.length === 1 && existsSync(clients[0].credentialFile) && !deferredAdmission.finalAdmitted,
            `${entryKind} preliminary registration leaves finalAdmitted unset until final check`,
          );
          finalPhaseMode = 'refuse';
          let spawnInvoked = 0;
          const stubDriver = {
            ...codexDriver,
            spawn: async () => {
              spawnInvoked += 1;
              return { output: 'unexpected', session: null, seen: {} };
            },
          };
          let deferredErr;
          try {
            if (entryKind === 'reservedSpawn') {
              await reservedSpawn(stubDriver, deferredLaunch, {
                tool: { bin: process.execPath },
                host: strictCleanupHost,
                home,
                task: deferredTask,
                address: `worker:deferred-${entryKind}`,
                cwd: root,
                env: deferredLaunch.env,
                ref: `deferred-${entryKind}`,
                role: 'worker',
                persist: () => {},
              }).catch((error) => revokeFailedManagedLaunch(deferredLaunch, error));
            } else {
              await launchDirectManagedDriver(stubDriver, deferredLaunch, {
                tool: { bin: process.execPath },
                host: strictCleanupHost,
                home,
                task: deferredTask,
                address: `worker:deferred-${entryKind}`,
                cwd: root,
                env: deferredLaunch.env,
                ref: `deferred-${entryKind}`,
                role: 'approver',
                persist: () => {},
              }).catch((error) => revokeFailedManagedLaunch(deferredLaunch, error));
            }
          } catch (error) {
            deferredErr = error;
          }
          assert.ok(
            deferredErr instanceof LiveAdmissionError &&
              /harness-disabled/.test(deferredErr.message) &&
              spawnInvoked === 0 &&
              revocations.length === 1 &&
              !existsSync(clients[0].credentialFile),
            String(
              deferredErr?.stack ??
                `deferred ${entryKind} refuses disabled harness before spawn and revokes preliminary grant`,
            ),
          );
        });
      }

      await t.test('A clean retry issues and revokes exactly one grant', async () => {
        finalPhaseMode = 'allow';
        resetRegistrations();
        const retryAdmission = await makeStrictAdmission(deferredTask);
        const retryLaunch = { argv: [], files: [], mcpConfig: { mcpServers: {} } };
        await finalizeManagedServiceLaunch(strictCleanupHost, {
          launch: retryLaunch,
          driver: codexDriver,
          home,
          task: deferredTask,
          address: 'worker:retry-ok',
          ref: 'retry-ok',
          cwd: root,
          env: serviceEnv,
          commonEnv: serviceEnv,
          strictLaunch: retryAdmission,
        });
        assert.ok(
          retryAdmission.finalAdmitted === true &&
            clients.length === 1 &&
            existsSync(clients[0].credentialFile) &&
            revocations.length === 0,
          'clean retry after final refusal issues one grant and marks finalAdmitted',
        );
        await retryLaunch.service.revoke();
        assert.ok(!existsSync(clients[0].credentialFile), 'cleanup after clean retry leaves zero credential files');
      });
    } finally {
      codexDriver.replaceMcpServers = replace;
      if (savedServiceHome === undefined) delete process.env.PROMPTOBUS_SERVICE_HOME;
      else process.env.PROMPTOBUS_SERVICE_HOME = savedServiceHome;
      if (savedOwner === undefined) delete process.env.PROMPTOBUS_CODEX_OWNER_HOME;
      else process.env.PROMPTOBUS_CODEX_OWNER_HOME = savedOwner;
      publicHarness.restore();
    }
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(privateHome, { recursive: true, force: true });
}
