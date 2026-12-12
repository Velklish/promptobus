import './home.mjs';
import { stopTestService } from './stop-test-service.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { makeSandbox, makeSockDir, stubCommand, writeHostConfig } from './sandbox.mjs';
import { bindHandshake, claudeDriver, SESSION_RECORD_VAR } from '../lib/driver-claude.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { codexDriver } from '../lib/driver-codex.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { sessionKey } from '../lib/harness-registry.js';
import {
  createTask,
  canonicalPath,
  participantOf,
  participantSessionPath,
  participantRecord,
  readTask,
  taskExists,
  taskFile,
  upsertParticipant,
} from '../lib/store.js';
import {
  createOwnerEnvironment,
  finalizeManagedServiceLaunch,
  revokeFailedManagedLaunch,
} from '../lib/service-launch.js';
import { reapHolder } from '../lib/opencode-session.js';
import { sessionFile as cursorSessionFile } from '../lib/cursor-persist.js';
import { createStandaloneHost } from '../dist/host-index.js';
import { runWorkspaceService } from '../lib/service.js';
import { revokeServiceClient } from '../lib/service-client.js';
import { processIdentity, processState, readDiscovery, runtimeIdentity, servicePaths } from '../lib/service-state.js';
import { bindBeforeLaunch, requireDriverReservation } from '../lib/driver-common.js';
import { persistDriverParticipant, restoreReplacedParticipant } from '../lib/native-lifecycle.js';
import { planReview, review } from '../lib/review.js';
import { liveReservations, reservationFile, reservedSpawn } from '../lib/live-reservation.js';
import { lockDir } from '../dist/bus/layout.js';
import { waitFor } from './harness.mjs';

const scratch = makeSandbox('promptobus-harness-');
writeHostConfig(scratch, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
const git = spawnSync('git', ['-C', scratch, 'init', '-q'], { encoding: 'utf8' });
if (git.status !== 0) throw new Error(git.stderr);
const home = path.join(scratch, '.promptobus');
process.env.CLAUDE_CONFIG_DIR = path.join(scratch, 'claude-native');
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { mode: 0o700 });
for (const harness of ['CURSOR', 'CODEX', 'OPENCODE'])
  process.env[`PROMPTOBUS_${harness}_HOME`] = path.join(scratch, `${harness.toLowerCase()}-registry`);
const task = 'http-owned-t20261030-090000';
const address = 'worker:http';
const ref = 'HTTP worker';
const external = { command: 'external-fixture', args: ['read'], env: { OWNER: 'external' } };
const servers = {
  promptobus: {
    type: 'stdio',
    command: 'old-bus-fixture',
    disabled_tools: ['promptobus_send'],
    http_headers_helper: 'fixture-root-profile-helper',
    env: { PROMPTOBUS_ROOT_LAUNCH_FILE: '/private/root-launch' },
  },
  reviewer_files: { command: 'old-files-fixture' },
  external,
};
for (const driver of [claudeDriver, cursorDriver, codexDriver, opencodeDriver]) {
  await test(`${driver.id} replaces stale MCP endpoints in place without changing native argv or permissions`, async () => {
    const before = readdirSync(scratch).sort().join(',');
    const launch = driver.prepare({
      ref,
      role: 'worker',
      model: driver.options.defaultModel,
      mcp: { servers, home, task, address },
      prompt: 'fixture',
      cwd: scratch,
      root: scratch,
      skillsRoot: null,
      home,
      task,
      address,
      mcpConfigPath: path.join(scratch, `${driver.id}.mcp.json`),
      settingsPath: path.join(scratch, `${driver.id}.settings.json`),
      guardCommand: 'fixture-guard',
      env: process.env,
    });
    const argv = [...launch.argv];
    const prebound = launch.prelaunchBinding?.sessionId;
    const permissions = JSON.stringify(launch.settings?.permission ?? launch.settings?.permissions);
    const endpoint = (name) => ({
      type: 'http',
      url: `http://127.0.0.1:32123/mcp/client/${name}`,
      headers: { Authorization: 'Bearer ${PROMPTOBUS_CLIENT_TOKEN}' },
      bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
      oauth: false,
    });
    const owned = { promptobus: endpoint('bus'), reviewer_files: endpoint('reviewer_files') };
    driver.replaceMcpServers(launch, owned);
    const config = launch.mcpConfig;
    const entries = config.mcpServers ?? config.mcp?.servers ?? config.mcp;
    assert.equal(entries.promptobus.url, owned.promptobus.url);
    assert.equal(entries.reviewer_files.url, owned.reviewer_files.url);
    if (driver.id === 'codex') assert.equal(entries.promptobus.disabled_tools?.join(','), 'promptobus_send');
    assert.equal(driver.id === 'opencode' ? entries.external.command[0] : entries.external.command, external.command);
    if (launch.mcpConfigPath) {
      const written = launch.files.find((file) => file.path === launch.mcpConfigPath);
      assert.equal(JSON.stringify(JSON.parse(written.text)), JSON.stringify(config));
    }
    assert.deepEqual(launch.argv, argv);
    assert.equal(launch.prelaunchBinding?.sessionId, prebound);
    assert.equal(JSON.stringify(launch.settings?.permission ?? launch.settings?.permissions), permissions);
    assert.ok(
      readdirSync(scratch).sort().join(',') === before &&
        JSON.stringify(config).includes('PROMPTOBUS_CLIENT_TOKEN') &&
        !JSON.stringify(config).includes('old-bus-fixture') &&
        !JSON.stringify(config).includes('old-files-fixture'),
      `${driver.id} plan refresh remains pure and emits credential references`,
    );
    assert.ok(
      !JSON.stringify(config).includes('fixture-root-profile-helper') &&
        !JSON.stringify(config).includes('/private/root-launch'),
      `${driver.id} replaces the root profile helper and launch reference with its own managed descriptor`,
    );
    driver.replaceMcpServers(launch, { promptobus: owned.promptobus });
    assert.ok(
      !(launch.mcpConfig.mcpServers ?? launch.mcpConfig.mcp?.servers ?? launch.mcpConfig.mcp).reviewer_files,
      `${driver.id} removes an obsolete reviewer files grant`,
    );
  });
}

for (const driver of [claudeDriver, cursorDriver, opencodeDriver]) {
  test(`${driver.id} fences prebind, publication and rollback on a shared pointer`, () => {
    const id = `rollback-${driver.id}-t20261030-090000`;
    createTask(home, { id, title: 'driver rollback', owner: 'fixture-owner' });
    const prior = participantRecord(address, { harness: driver.id, sessionRef: ref, sessionId: 'prior' });
    const reserved = participantRecord(address, { harness: driver.id, sessionRef: ref, driverLaunchId: 'A' });
    const binding = { sessionRecord: 'same' };
    const bound = { ...reserved, metadata: { ...reserved.metadata, ...binding } };
    const bind = () => bindBeforeLaunch(home, id, address, binding, reserved);
    for (const patch of [{ driverLaunchId: 'B' }, { sessionId: 'B' }, { session: 'B' }, { sessionRecord: 'other' }]) {
      upsertParticipant(home, id, reserved);
      const undo = bind();
      upsertParticipant(home, id, { ...bound, metadata: { ...bound.metadata, ...patch } });
      const bytes = readFileSync(taskFile(home, id));
      assert.throws(() => requireDriverReservation(home, id, address, bound), /changed before registry publication/);
      assert.throws(() => bindBeforeLaunch(home, id, address, binding, bound), /changed before launch binding/);
      assert.throws(() => persistDriverParticipant(home, id, bound, bound), /native work is active or unresolved/);
      restoreReplacedParticipant(home, id, bound, prior);
      assert.deepEqual(readFileSync(taskFile(home, id)), bytes);
      undo();
      assert.throws(() => undo({ sessionId: 'A', session: 'A' }, 'check'), /changed before binding rollback/);
      assert.deepEqual(readFileSync(taskFile(home, id)), bytes);
    }
    upsertParticipant(home, id, reserved);
    const undo = bind();
    assert.deepEqual(participantOf(readTask(home, id), address), bound);
    undo();
    assert.deepEqual(participantOf(readTask(home, id), address), reserved);
    restoreReplacedParticipant(home, id, reserved, prior);
    assert.deepEqual(participantOf(readTask(home, id), address), prior);
  });
  test(`${driver.id} registers the selected session and refuses a replaced reservation`, () => {
    const id = `register-${driver.id}-t20261030-090000`;
    createTask(home, { id, title: 'driver registration', owner: 'fixture-owner' });
    const reserved = participantRecord(address, { harness: driver.id, sessionRef: ref });
    upsertParticipant(home, id, reserved);
    const bound = { ...reserved, metadata: { ...reserved.metadata, sessionId: 'registered' } };
    persistDriverParticipant(home, id, reserved, bound);
    assert.deepEqual(participantOf(readTask(home, id), address), bound);
    for (const metadata of [
      { sessionId: 'different' },
      { driverLaunchId: 'different' },
      { sessionRecord: 'different' },
    ]) {
      const newer = { ...reserved, metadata: { ...reserved.metadata, ...metadata } };
      upsertParticipant(home, id, newer);
      const before = readTask(home, id);
      assert.throws(() => persistDriverParticipant(home, id, reserved, bound), /native work is active or unresolved/);
      assert.deepEqual(readTask(home, id), before);
    }
    const replacement = { ...reserved, sessionRef: 'replacement' };
    upsertParticipant(home, id, replacement);
    assert.throws(() => persistDriverParticipant(home, id, reserved, bound), /native work is active or unresolved/);
    assert.deepEqual(participantOf(readTask(home, id), address), replacement);
  });
}

createTask(home, { id: task, title: 'owned native ordering' });
upsertParticipant(
  home,
  task,
  participantRecord(address, { name: ref, sessionRef: ref, harness: 'opencode', mode: 'managed' }),
);
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(scratch, 'registry');
const file = participantSessionPath(home, task, address);
const serviceHome = makeSockDir('pb-http-order-').dir,
  serviceEnv = { ...process.env, PROMPTOBUS_SERVICE_HOME: serviceHome, PROMPTOBUS_WARDEN: 'off' };
const binPath = path.resolve(import.meta.dirname, '../bin/promptobus.js'),
  version = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')).version;
const localTools = path.join(scratch, 'tools');
stubCommand(
  localTools,
  'opencode',
  `const args=process.argv.slice(2);
if(args[0]==='--version')console.log('2.0.20');
else if(args[0]==='models')console.log('fixture-provider/corrected');
else if(args[0]==='stats')console.log(JSON.stringify({models:[]}));
else process.exit(1);`,
);
serviceEnv.PATH = process.env.PATH = localTools + path.delimiter + process.env.PATH;
writeFileSync(
  path.join(home, 'model-routing.json'),
  JSON.stringify({ schemaVersion: 2, account: { opencode: { covered: ['fixture-provider/corrected'] } } }),
);
const host = createStandaloneHost({ cwd: scratch, binPath, version }),
  paths = servicePaths(host, serviceEnv),
  services = [];
let serviceError;
const serviceRun = runWorkspaceService({ host, env: serviceEnv }).catch((error) => {
  serviceError = error;
});
const edge = Date.now() + 5000;
while (!readDiscovery(paths) && !serviceError && Date.now() < edge)
  await new Promise((resolve) => setTimeout(resolve, 10));
if (serviceError) throw serviceError;
if (!readDiscovery(paths)) throw new Error('Owned handover service did not become ready');
const ownerEnvironment = createOwnerEnvironment(host, serviceEnv);
writeFileSync(
  path.join(scratch, 'serve'),
  `const{writeFileSync}=require('node:fs');writeFileSync(process.env.OPENCODE_DB,'SQLite format 3\\0',{mode:0o600});console.log('server listening on http://127.0.0.1:12345');setInterval(()=>{},1000);`,
);
async function managedOpenCode(plan, task, address, ref) {
  const callbacks = plan.service;
  delete plan.service;
  plan.launchId = callbacks.launchId;
  plan.mcpConfig = { mcp: {} };
  await finalizeManagedServiceLaunch(host, {
    launch: plan,
    driver: opencodeDriver,
    home,
    task,
    address,
    ref,
    cwd: scratch,
    env: { ...serviceEnv, PROMPTOBUS_OWNER_ENV_FILE: ownerEnvironment },
    commonEnv: serviceEnv,
    deferTaskBinding: !taskExists(home, task),
  });
  services.push(plan.service);
  const { beforeStart, realize } = plan.service;
  plan.service.beforeStart = async (file) => {
    await beforeStart(file);
    await callbacks.beforeStart(file);
  };
  plan.service.realize = async (id) => {
    await realize(id);
    await callbacks.realize(id);
  };
  return plan;
}
const originalFetch = globalThis.fetch;
function recordMcpSession(client, endpoint, overrides = {}) {
  const id = randomUUID();
  writeFileSync(
    path.join(paths.sessions, `${id}.json`),
    JSON.stringify({ id, client, endpoint, protocol: '2025-06-18', initialized: true, ...overrides }),
    { mode: 0o600 },
  );
}
function readyOpenCodeMcp(nativeId) {
  const service = services.at(-1);
  recordMcpSession(randomUUID(), 'bus');
  recordMcpSession(service.clientId, 'reviewer_files');
  recordMcpSession(service.clientId, 'bus', { protocol: undefined });
  recordMcpSession(service.clientId, 'bus', { id: randomUUID() });
  assert.ok(
    !service.mcpReady(nativeId),
    'OpenCode grant proof rejects unrelated clients, endpoints and malformed connection records',
  );
  recordMcpSession(service.clientId, 'bus');
  assert.ok(
    service.mcpReady(nativeId) && !service.mcpReady(`${nativeId}-other`),
    'OpenCode grant proof requires the exact native session as well as the bus connection',
  );
  return new Response(JSON.stringify({ data: [{ name: 'promptobus', status: { status: 'connected' } }] }), {
    status: 200,
  });
}
const events = [];
const modelSelection = { providerID: 'fixture-provider', id: 'fixture-model', variant: 'xhigh' };
let pid = null;
let realized = false;
let concurrentStop;
try {
  await test(`OpenCode publishes identity before the first prompt and fences Stop until MCP is ready`, async () => {
    globalThis.fetch = async (url, options) => {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      pid = record.holderPid;
      const route = `${options.method} ${new URL(url).pathname}`;
      if (route === 'GET /api/mcp') return readyOpenCodeMcp(record.sessionId);
      if (route === 'GET /api/model')
        return Response.json({ data: [{ ...modelSelection, variants: [{ id: 'xhigh' }] }] });
      if (route === 'POST /api/session/owned-native-session/model') {
        events.push('select-model');
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(
          !events.includes('persist') &&
            !events.includes('realize') &&
            !events.includes('prompt') &&
            JSON.stringify(JSON.parse(options.body).model) === JSON.stringify(modelSelection),
          'managed OpenCode does not publish a reusable session while variant selection is in flight' +
            ': ' +
            JSON.stringify(events),
        );
        return new Response(null, { status: 204 });
      }
      if (route === 'GET /api/session/owned-native-session') {
        events.push('confirm-model');
        return Response.json({ data: { id: 'owned-native-session', model: modelSelection } });
      }
      if (route.endsWith('/prompt')) {
        events.push('prompt');
        assert.ok(
          realized &&
            record.sessionId === 'owned-native-session' &&
            !record.nativeMcpPending &&
            events.indexOf('persist') < events.indexOf('realize') &&
            events.indexOf('realize') < events.indexOf('prompt'),
          'OpenCode first prompt follows actual native publication and realization' + ': ' + JSON.stringify(events),
        );
      }
      return new Response(JSON.stringify({ data: { id: 'owned-native-session' } }), { status: 200 });
    };
    try {
      const launched = await opencodeDriver.spawn(
        await managedOpenCode(
          {
            argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
            cwd: scratch,
            env: { ...process.env, XDG_DATA_HOME: scratch, OPENCODE_DB: path.join(scratch, 'owned.db') },
            prompt: 'fixture',
            holder: { password: 'fixture' },
            permissionPollMs: 0,
            modelSelection,
            service: {
              launchId: 'owned-launch',
              clientId: 'fixture-client',
              credentialFile: '/private/fixture-client',
              beforeStart: async (recordPath) => {
                events.push('before-start');
                const record = JSON.parse(readFileSync(recordPath, 'utf8'));
                assert.ok(
                  recordPath === file &&
                    record.ref === ref &&
                    record.launchId === 'owned-launch' &&
                    record.home === home &&
                    record.task === task &&
                    record.address === address &&
                    record.sessionId === null &&
                    !record.holderPid &&
                    readTask(home, task).participants.some((p) => p.metadata.sessionRecord === file),
                  'OpenCode publishes its owned launch before starting the native holder' +
                    ': ' +
                    JSON.stringify(record),
                );
              },
              realize: async (nativeId) => {
                events.push('realize');
                const refusal = await concurrentStop;
                assert.ok(
                  /retry retirement after launch completes/.test(refusal?.message) && existsSync(file),
                  'Stop cannot start native retirement while the holder is binding its MCP connections',
                );
                await new Promise((resolve) => setImmediate(resolve));
                realized = nativeId === 'owned-native-session';
              },
              revoke: async () => {
                events.push('revoke');
              },
            },
          },
          task,
          address,
          ref,
        ),
        {
          tool: { bin: 'node' },
          host,
          home,
          task,
          address,
          ref,
          persist: () => {
            const view = opencodeDriver.inspect(ref);
            assert.ok(
              view?.state === 'alive' && view.busy && view.note === 'holder up, lift in progress',
              'inspection while native realization is still pending does not open the holder location' +
                ': ' +
                JSON.stringify(view),
            );
            concurrentStop = opencodeDriver.stop(ref).then(
              () => null,
              (error) => error,
            );
            events.push('persist');
          },
        },
      );
      assert.ok(
        launched.session === 'owned-native-session' &&
          events.join(',') === 'before-start,select-model,confirm-model,persist,realize,prompt',
        'OpenCode service handover uses the actual createSession id once' + ': ' + JSON.stringify(events),
      );
      const stopped = await opencodeDriver.stop(ref);
      assert.ok(
        stopped.stopped && !existsSync(file),
        'the same holder can be stopped and retired after its MCP binding is ready',
      );
      if (stopped.stopped) pid = null;
    } finally {
      globalThis.fetch = originalFetch;
      if (pid) await reapHolder(pid);
      if (existsSync(file)) await opencodeDriver.stop(ref);
    }
  });

  for (const failReceipt of [false, true]) {
    const slug = failReceipt ? 'variant-recovery' : 'variant-refused';
    await test(`OpenCode ${slug} retires only the refused generation and permits a corrected review`, async (t) => {
      const { id: task } = createTask(home, { id: slug, title: 'OpenCode variant refusal', owner: 'fixture-owner' });
      const variantAddress = `reviewer:${slug}`,
        variantRef = `Refused OpenCode ${slug}`;
      const variantFile = participantSessionPath(home, task, variantAddress);
      upsertParticipant(
        home,
        task,
        participantRecord(variantAddress, {
          name: variantRef,
          sessionRef: variantRef,
          harness: 'opencode',
          mode: 'managed',
          pending: true,
          reviewLaunchId: 'variant-review-launch',
        }),
      );
      let faultCount = 0,
        exitAtFault,
        reservationsAtFault,
        variantPersisted = false,
        variantRealized = false,
        variantPrompted = false,
        retiredBeforeUnlink = false,
        variantError,
        refusedHolder,
        refusalCheckpoint;
      const rename = fs.renameSync;
      const remove = fs.rmSync;
      const journal = taskFile(home, task);
      if (failReceipt) {
        fs.renameSync = (from, to) => {
          if (
            to === journal &&
            faultCount === 0 &&
            JSON.parse(readFileSync(from, 'utf8')).participants.some(
              (p) => p.metadata.openCodeReviewStop?.refusedBeforeAdmission === true,
            )
          ) {
            faultCount += 1;
            exitAtFault = processState(refusedHolder);
            reservationsAtFault = liveReservations(home, task);
            throw Object.assign(new Error('fixture Stop receipt write failure'), { code: 'EIO' });
          }
          return rename(from, to);
        };
        syncBuiltinESMExports();
      } else {
        fs.rmSync = (file, ...args) => {
          if (file === variantFile) {
            retiredBeforeUnlink =
              liveReservations(home, task).length === 0 &&
              participantOf(readTask(home, task), variantAddress).metadata.openCodeReviewStop
                ?.refusedBeforeAdmission === true;
          }
          return remove(file, ...args);
        };
        syncBuiltinESMExports();
      }
      globalThis.fetch = async (url, options) => {
        const route = `${options.method} ${new URL(url).pathname}`;
        if (route === 'GET /api/model')
          return Response.json({ data: [{ ...modelSelection, variants: [{ id: 'xhigh' }] }] });
        if (route === 'POST /api/session/refused-native-session/model') {
          await new Promise((resolve) => setImmediate(resolve));
          const reviewer = participantOf(readTask(home, task), variantAddress);
          const record = JSON.parse(readFileSync(variantFile, 'utf8'));
          refusedHolder = record.holderProcess;
          const grantFile = services.at(-1).credentialFile;
          const stageFile = path.join(paths.directory, `launch-${services.at(-1).clientId}.json`);
          refusalCheckpoint = {
            record,
            journal: readFileSync(journal, 'utf8'),
            files: [grantFile, stageFile].map((file) => [file, readFileSync(file, 'utf8')]),
          };
          assert.ok(
            reviewer?.metadata.pending === true && !reviewer.metadata.sessionId && !variantPersisted,
            'a pending OpenCode reviewer exposes no reusable identity while the variant request is outstanding' +
              ': ' +
              JSON.stringify(reviewer?.metadata),
          );
          return new Response(null, { status: 400 });
        }
        if (route.endsWith('/prompt')) variantPrompted = true;
        return Response.json({ data: { id: 'refused-native-session' } });
      };
      try {
        await reservedSpawn(
          opencodeDriver,
          await managedOpenCode(
            {
              argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
              cwd: scratch,
              env: { ...process.env, XDG_DATA_HOME: scratch, OPENCODE_DB: path.join(scratch, 'refused-variant.db') },
              prompt: 'fixture',
              holder: { password: 'fixture' },
              modelSelection,
              permissionPollMs: 0,
              service: {
                launchId: 'refused-variant-launch',
                beforeStart: async () => {},
                realize: async () => {
                  variantRealized = true;
                },
              },
            },
            task,
            variantAddress,
            variantRef,
          ),
          {
            tool: { bin: 'node' },
            host,
            home,
            task,
            env: process.env,
            address: variantAddress,
            ref: variantRef,
            role: 'reviewer',
            persist: () => {
              variantPersisted = true;
            },
          },
        );
      } catch (error) {
        variantError = error;
      } finally {
        globalThis.fetch = originalFetch;
        fs.renameSync = rename;
        fs.rmSync = remove;
        syncBuiltinESMExports();
        if (refusedHolder && processState(refusedHolder) === 'alive') {
          await reapHolder(refusedHolder.pid, { identity: refusedHolder });
        }
      }
      assert.ok(
        /selection answered 400/.test(variantError?.message ?? '') &&
          !variantPersisted &&
          !variantRealized &&
          !variantPrompted,
        `${slug} sends no prompt and publishes no reusable binding` + ': ' + variantError?.message,
      );
      assert.ok(
        refusalCheckpoint?.record.refusedReviewLaunchId === 'variant-review-launch' &&
          refusalCheckpoint.record.refusedReviewGrant?.file === refusalCheckpoint.files[0][0] &&
          participantOf(JSON.parse(refusalCheckpoint.journal), variantAddress).metadata.sessionRecord === variantFile,
        `${slug} persists exact refusal intent before selection, grant revocation or reap` +
          ': ' +
          JSON.stringify(refusalCheckpoint?.record.refusedReviewLaunchId),
      );
      if (!failReceipt)
        assert.ok(
          retiredBeforeUnlink,
          'refusal records Stop and retires the reservation before unlinking the launch' + ': ' + variantError?.message,
        );
      const retryRepo = path.join(scratch, slug);
      mkdirSync(retryRepo);
      for (const args of [
        ['init', '-q', '-b', 'main'],
        ['commit', '--allow-empty', '-qm', 'seed'],
      ]) {
        const git = spawnSync('git', [
          '-C',
          retryRepo,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ]);
        if (git.status !== 0) throw new Error(String(git.stderr));
      }
      writeFileSync(path.join(retryRepo, 'review.txt'), 'fixture diff\n');
      const retryOptions = {
        target: retryRepo,
        base: 'HEAD',
        task,
        harness: 'opencode',
        model: 'fixture-provider/corrected',
        effort: 'xhigh',
      };
      const reviewAgain = () => planReview(host, { ...retryOptions, dryRun: true });
      const reviewer = () => participantOf(readTask(home, task), variantAddress);
      if (failReceipt) {
        const retained = existsSync(variantFile) ? readFileSync(variantFile, 'utf8') : null;
        const before = readFileSync(journal, 'utf8');
        const unchanged = (record = retained) =>
          existsSync(variantFile) &&
          readFileSync(variantFile, 'utf8') === record &&
          readFileSync(journal, 'utf8') === before;
        assert.equal(faultCount, 1);
        assert.equal(exitAtFault, 'dead');
        assert.match(variantError.message, /fixture Stop receipt write failure/);
        assert.ok(retained, 'retained native record missing');
        assert.equal(liveReservations(home, task).length, 0);
        assert.ok(!reviewer().metadata.openCodeReviewStop);
        assert.throws(reviewAgain, /no active sender binding/);
        const stopReview = (owner = 'fixture-owner', preload = []) =>
          spawnSync(process.execPath, [...preload, binPath, 'stop', variantAddress, '--task', task], {
            cwd: scratch,
            env: { ...process.env, CLAUDE_CODE_SESSION_ID: owner },
            encoding: 'utf8',
            timeout: 5000,
          });
        const swapAtStopLock = (swap) => {
          const source = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
          const make = fs.mkdirSync; let changed = false;
          fs.mkdirSync = (file, ...args) => {
            if (!changed && file === ${JSON.stringify(lockDir(host.promptobusHome(), task))}) {
              changed = true;
              for (const [file, text] of ${JSON.stringify(swap)}) {
                fs.writeFileSync(file + '.swap', text, {mode: 0o600}); fs.renameSync(file + '.swap', file);
              }
            }
            return make(file, ...args);
          }; syncBuiltinESMExports();`;
          return ['--import', `data:text/javascript,${encodeURIComponent(source)}`];
        };
        await t.test('Only the mailbox owner can recover a refused review', () => {
          const wrongOwner = stopReview('fixture-stranger');
          assert.ok(
            wrongOwner.status === 1 && /task mailbox owner/.test(wrongOwner.stderr) && unchanged(),
            'a different task owner cannot recover the refused OpenCode review' + ': ' + wrongOwner.stderr,
          );
        });
        for (const [change, reason] of [
          [
            { holderProcess: { ...JSON.parse(retained).holderProcess, birth: 'unknown' } },
            /holder exit is unconfirmed/,
          ],
          [{ refusedReviewLaunchId: 'other-review-launch' }, /ownership changed/],
        ]) {
          await t.test(`Stop rejects changed ${Object.keys(change)[0]} and preserves evidence`, () => {
            const altered = JSON.stringify({ ...JSON.parse(retained), ...change });
            writeFileSync(variantFile, altered);
            try {
              const stopped = stopReview();
              assert.equal(stopped.status, 1, stopped.stderr);
              assert.match(stopped.stderr, reason);
              assert.ok(unchanged(altered), 'Stop changed a refused record or its journal');
            } finally {
              writeFileSync(variantFile, retained);
            }
          });
        }
        for (const change of ['authority', 'generation', 'unmarked generation']) {
          await t.test(`Stop revalidates ${change} under the lock`, () => {
            let raced, preserved;
            if (retained) {
              const next = JSON.parse(before);
              const record = JSON.parse(retained);
              if (change === 'authority')
                next.participants.find((p) => p.id === 'orchestrator').metadata.owner = 'successor';
              else {
                const { metadata } = participantOf(next, variantAddress);
                metadata.reviewLaunchId =
                  metadata.revokedReviewLaunchId =
                  record.refusedReviewLaunchId =
                    'replacement-review';
                record.launchId = 'replacement-native-launch';
              }
              const swap = [
                [journal, JSON.stringify(next)],
                [variantFile, JSON.stringify(record)],
              ];
              let replacementRegistry;
              if (change === 'unmarked generation') {
                const { metadata } = participantOf(next, variantAddress);
                delete metadata.revokedReviewLaunchId;
                delete record.refusedReviewLaunchId;
                delete record.refusedReviewGrant;
                metadata.sessionId = metadata.session = record.sessionId = 'unmarked-replacement-session';
                metadata.sessionRecord = variantFile;
                replacementRegistry = path.join(
                  process.env.PROMPTOBUS_OPENCODE_HOME,
                  'sessions',
                  `${sessionKey(variantRef)}.json`,
                );
                swap[0][1] = JSON.stringify(next);
                swap[1][1] = JSON.stringify(record);
                swap.push([
                  replacementRegistry,
                  JSON.stringify({
                    ref: variantRef,
                    recordPath: variantFile,
                    home,
                    task,
                    address: variantAddress,
                    launchId: record.launchId,
                    sessionId: record.sessionId,
                  }),
                ]);
              }
              try {
                raced = stopReview('fixture-owner', swapAtStopLock(swap));
                preserved = swap.every(([file, text]) => existsSync(file) && readFileSync(file, 'utf8') === text);
              } finally {
                writeFileSync(journal, before);
                writeFileSync(variantFile, retained, { mode: 0o600 });
                if (replacementRegistry) rmSync(replacementRegistry, { force: true });
              }
            }
            assert.equal(raced?.status, 1, raced?.stderr ?? 'no retained launch to test');
            assert.match(raced.stderr, change === 'authority' ? /authority changed/ : /generation changed/);
            assert.ok(preserved, 'Stop overwrote the replacement');
          });
        }
        const reservationPath = reservationFile(home, task);
        const seat = reservationsAtFault?.[0];
        let neighboringSeat, crashedLaunch, crashedSeats;
        if (retained && seat) {
          writeFileSync(reservationPath, JSON.stringify([seat]));
          const stillLaunching = stopReview();
          assert.ok(
            stillLaunching.status === 1 &&
              /launcher exit is unconfirmed/.test(stillLaunching.stderr) &&
              unchanged() &&
              liveReservations(home, task)[0]?.token === seat.token,
            'refused review Stop does not retire a reservation owned by a live launcher' + ': ' + stillLaunching.stderr,
          );
          const observer = new URL('../lib/service-state.js', import.meta.url).href;
          const launcher = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `import {processIdentity} from ${JSON.stringify(observer)}; console.log(JSON.stringify(processIdentity(process.pid)));`,
            ],
            { encoding: 'utf8', timeout: 5000 },
          );
          if (launcher.status !== 0) throw new Error(`Could not measure fixture launcher: ${launcher.stderr}`);
          const exitedLauncher = JSON.parse(launcher.stdout);
          if (!exitedLauncher || processState(exitedLauncher) !== 'dead')
            throw new Error('Fixture launcher exit is unconfirmed');
          const crashed = { ...JSON.parse(retained), launcherProcess: exitedLauncher };
          const crashRecord = JSON.stringify(crashed);
          writeFileSync(variantFile, crashRecord);
          const deadLauncherSeat = { ...seat, owner: exitedLauncher };
          const foreignSeat = { ...deadLauncherSeat, launchId: 'foreign-launch' };
          writeFileSync(reservationPath, JSON.stringify([foreignSeat]));
          const foreign = stopReview();
          assert.ok(
            foreign.status === 1 &&
              /reservation changed/.test(foreign.stderr) &&
              unchanged(crashRecord) &&
              liveReservations(home, task)[0]?.launchId === foreignSeat.launchId,
            'refused review Stop does not retire a foreign reservation at the same address' + ': ' + foreign.stderr,
          );
          neighboringSeat = { ...deadLauncherSeat, token: randomUUID(), address: 'reviewer:neighbor' };
          crashedLaunch = { ...refusalCheckpoint.record, launcherProcess: exitedLauncher };
          crashedSeats = JSON.stringify([deadLauncherSeat, neighboringSeat]);
          writeFileSync(reservationPath, crashedSeats);
        }
        if (crashedLaunch) writeFileSync(journal, refusalCheckpoint.journal);
        const recovered = crashedLaunch
          ? stopReview('fixture-owner', swapAtStopLock([[journal, before]]))
          : stopReview();
        assert.ok(
          recovered.status === 0 &&
            /recovered after confirmed holder exit/.test(recovered.stdout) &&
            reviewer().metadata.openCodeReviewStop?.launchId === 'variant-review-launch' &&
            reviewer().metadata.openCodeReviewStop?.sessionId === 'refused-native-session' &&
            !existsSync(variantFile) &&
            neighboringSeat &&
            JSON.stringify(liveReservations(home, task)) === JSON.stringify([neighboringSeat]),
          'Stop reclassifies a newly revoked review under the claim lock and retires only its exact reservation' +
            ': ' +
            `${recovered.stdout}${recovered.stderr}`,
        );
        let preRevokeStop, preRevokeError, stoppedHandoffHolder;
        const partialRegistry = path.join(
          process.env.PROMPTOBUS_OPENCODE_HOME,
          'sessions',
          `${sessionKey(variantRef)}.json`,
        );
        if (crashedLaunch) {
          const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            detached: true,
            stdio: 'ignore',
          });
          await once(holder, 'spawn');
          const identity = processIdentity(holder.pid);
          if (!identity) {
            holder.kill();
            throw new Error('Could not measure the owned handoff holder');
          }
          try {
            crashedLaunch.holderPid = identity.pid;
            crashedLaunch.holderProcess = identity;
            crashedLaunch.nativeAdmission.process = identity;
            crashedLaunch.nativeAdmissionEvidence.process = identity;
            writeFileSync(journal, refusalCheckpoint.journal);
            writeFileSync(variantFile, JSON.stringify(crashedLaunch), { mode: 0o600 });
            const [launching, neighbor] = JSON.parse(crashedSeats);
            writeFileSync(
              reservationPath,
              JSON.stringify([{ ...launching, phase: 'registered', nativeId: crashedLaunch.sessionId }, neighbor]),
            );
            writeFileSync(
              partialRegistry,
              JSON.stringify({
                ref: variantRef,
                recordPath: variantFile,
                home,
                task,
                address: variantAddress,
                launchId: crashedLaunch.launchId,
                sessionId: crashedLaunch.sessionId,
              }),
              { mode: 0o600 },
            );
            for (const [file, bytes] of refusalCheckpoint.files) writeFileSync(file, bytes, { mode: 0o600 });
            preRevokeStop = await promisify(execFile)(
              process.execPath,
              [binPath, 'stop', variantAddress, '--task', task],
              {
                cwd: scratch,
                env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'fixture-owner' },
                encoding: 'utf8',
                timeout: 15_000,
              },
            );
          } catch (error) {
            preRevokeError = error;
          } finally {
            stoppedHandoffHolder = processState(identity) === 'dead';
            if (!stoppedHandoffHolder) await reapHolder(holder.pid, { identity });
          }
        }
        assert.ok(
          /recovered after confirmed holder exit/.test(preRevokeStop?.stdout) &&
            stoppedHandoffHolder &&
            !existsSync(partialRegistry) &&
            !existsSync(variantFile) &&
            refusalCheckpoint.files.every(([file]) => !existsSync(file)) &&
            reviewer().metadata.revokedReviewLaunchId === 'variant-review-launch' &&
            !reviewer().metadata.sessionRecord &&
            reviewer().metadata.openCodeReviewStop?.sessionId === 'refused-native-session' &&
            JSON.stringify(liveReservations(home, task)) === JSON.stringify([neighboringSeat]),
          'Stop recovers a registry-only handoff, reaps its owned holder and retires its exact grant' +
            ': ' +
            JSON.stringify({
              stdout: preRevokeStop?.stdout ?? preRevokeError?.stdout,
              stderr: preRevokeError?.stderr,
              message: preRevokeError?.message,
            }),
        );
        if (preRevokeError) await revokeServiceClient(host, services.at(-1).clientId, { env: serviceEnv });
      }
      const retiredVariant = reviewer();
      let retry, retryError;
      try {
        retry = reviewAgain();
      } catch (error) {
        retryError = error;
      }
      assert.ok(
        !existsSync(variantFile) &&
          retiredVariant?.metadata.openCodeReviewStop?.refusedBeforeAdmission === true &&
          retry?.address === variantAddress &&
          retry.sessionState === 'dead' &&
          !retry.reuse &&
          retry.model === 'fixture-provider/corrected' &&
          retry.effort === 'xhigh' &&
          retry.launch.modelSelection?.providerID === 'fixture-provider' &&
          retry.launch.modelSelection?.id === 'corrected' &&
          retry.launch.modelSelection?.variant === 'xhigh',
        `${slug} can review again at the same address with the requested model and effort` +
          ': ' +
          JSON.stringify({
            receipt: retiredVariant?.metadata.openCodeReviewStop,
            state: retry?.sessionState,
            error: retryError?.message,
          }),
      );
      if (failReceipt) {
        const savedEnv = process.env;
        process.env = {
          ...serviceEnv,
          CLAUDE_CODE_SESSION_ID: 'fixture-owner',
          PROMPTOBUS_OWNER_ENV_FILE: ownerEnvironment,
          XDG_DATA_HOME: scratch,
          OPENCODE_DB: path.join(scratch, 'replacement-variant.db'),
        };
        let nativeId = 'replacement-review-session';
        const requestedModel = { ...modelSelection, id: 'corrected' };
        let appliedModel,
          confirmed = false,
          promptedAfterConfirmation = false,
          prompted = 0,
          replacement,
          attemptedHolder;
        const replacementRegistry = path.join(
          process.env.PROMPTOBUS_OPENCODE_HOME,
          'sessions',
          `${sessionKey(variantRef)}.json`,
        );
        const replacementClients = new Set();
        writeFileSync(path.join(retryRepo, 'serve'), readFileSync(path.join(scratch, 'serve')));
        globalThis.fetch = async (url, options) => {
          const route = `${options.method} ${new URL(url).pathname}`;
          if (route === 'GET /api/model')
            return Response.json({ data: [{ ...requestedModel, variants: [{ id: 'xhigh' }] }] });
          if (route === `POST /api/session/${nativeId}/model`) {
            const current = JSON.parse(readFileSync(variantFile, 'utf8'));
            attemptedHolder = current.holderProcess;
            const grantFile = current.refusedReviewGrant?.file;
            if (grantFile && path.dirname(grantFile) === paths.clients)
              replacementClients.add(path.basename(grantFile, '.json'));
            appliedModel = JSON.parse(options.body).model;
            return new Response(null, { status: 204 });
          }
          if (route === `GET /api/session/${nativeId}`) confirmed = true;
          if (route === 'GET /api/mcp') {
            const names = ['promptobus', 'reviewer_files'];
            for (const name of readdirSync(paths.clients)) {
              const client = JSON.parse(readFileSync(path.join(paths.clients, name), 'utf8'));
              if (client.nativeBinding?.sessionId !== nativeId) continue;
              replacementClients.add(client.id);
              for (const endpoint of ['bus', 'reviewer_files']) recordMcpSession(client.id, endpoint);
            }
            return Response.json({ data: names.map((name) => ({ name, status: { status: 'connected' } })) });
          }
          if (route === `POST /api/session/${nativeId}/prompt`) {
            prompted += 1;
            promptedAfterConfirmation = confirmed;
          }
          if (route.endsWith('/permission')) return Response.json({ data: [] });
          return Response.json({ data: { id: nativeId, model: requestedModel } });
        };
        const replacementOptions = {
          ...retryOptions,
          refresh: true,
          tool: { ok: true, bin: 'node', version: '2.0.20' },
        };
        const startReplacement = () => review(host, replacementOptions);
        try {
          for (const phase of ['registry publication', 'participant binding', 'intent clearance']) {
            if (!retiredVariant?.metadata.openCodeReviewStop) break;
            nativeId = `replacement-${phase.replaceAll(' ', '-')}`;
            let hit = false,
              overlap = false,
              handoffError;
            const promptCount = prompted;
            fs.renameSync = (from, to) => {
              if (
                !hit &&
                [replacementRegistry, variantFile, journal].some((file) => canonicalPath(to) === canonicalPath(file))
              ) {
                const next = JSON.parse(readFileSync(from, 'utf8'));
                const prior = existsSync(variantFile) ? JSON.parse(readFileSync(variantFile, 'utf8')) : null;
                const target = canonicalPath(to);
                const registry = existsSync(replacementRegistry)
                  ? JSON.parse(readFileSync(replacementRegistry, 'utf8'))
                  : null;
                const newBinding =
                  target === canonicalPath(journal) &&
                  participantOf(next, variantAddress)?.metadata.sessionId === nativeId;
                const clearing =
                  target === canonicalPath(variantFile) && prior?.refusedReviewLaunchId && !next.refusedReviewLaunchId;
                if (
                  (phase === 'registry publication' && target === canonicalPath(replacementRegistry)) ||
                  (phase === 'participant binding' && newBinding) ||
                  (phase === 'intent clearance' && clearing)
                ) {
                  hit = true;
                  overlap = Boolean(
                    prior?.refusedReviewLaunchId &&
                    (phase === 'registry publication' || registry?.launchId === prior.launchId) &&
                    (phase !== 'intent clearance' || reviewer()?.metadata.sessionId === nativeId),
                  );
                  throw Object.assign(new Error(`fixture ${phase} failure`), { code: 'EIO' });
                }
              }
              return rename(from, to);
            };
            syncBuiltinESMExports();
            try {
              await startReplacement();
            } catch (error) {
              handoffError = error;
            } finally {
              fs.renameSync = rename;
              syncBuiltinESMExports();
            }
            const recoveredHandoff =
              !existsSync(variantFile) &&
              !existsSync(replacementRegistry) &&
              reviewer()?.metadata.openCodeReviewStop?.sessionId === nativeId &&
              prompted === promptCount;
            assert.ok(
              hit && overlap && recoveredHandoff && handoffError?.message.includes(`fixture ${phase} failure`),
              `OpenCode ${phase} failure retains proof through Stop without a prompt` +
                ': ' +
                JSON.stringify({ hit, overlap, recoveredHandoff, error: handoffError?.message }),
            );
            if (!recoveredHandoff) break;
          }
          if (reviewer()?.metadata.openCodeReviewStop) {
            const checkpoint = path.join(scratch, 'pending-grant-checkpoint');
            const crashPrompt = path.join(scratch, 'pending-grant-prompt');
            const crashNativeId = 'both-published-grant-pending';
            const childSource = `
            import fs from 'node:fs'; import path from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
            import {review} from ${JSON.stringify(new URL('../lib/review.js', import.meta.url).href)};
            import {createStandaloneHost} from ${JSON.stringify(new URL('../dist/host-index.js', import.meta.url).href)};
            const open = fs.openSync;
            fs.openSync = (file, ...args) => {
              if (typeof file === 'string' && path.dirname(file) === ${JSON.stringify(paths.clients)} &&
                  new Error().stack.includes('realizeManagedServiceClient')) {
                fs.writeFileSync(${JSON.stringify(checkpoint)}, file);
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
                throw new Error('Pending grant fixture was not stopped at its checkpoint');
              }
              return open(file, ...args);
            }; syncBuiltinESMExports();
            globalThis.fetch = async (url, opts) => {
              const route = new URL(url).pathname;
              if (route.endsWith('/prompt')) fs.writeFileSync(${JSON.stringify(crashPrompt)}, 'prompt');
              if (route === '/api/model') return Response.json({data: [{...${JSON.stringify(requestedModel)}, variants:[{id:'xhigh'}]}]});
              if (route.endsWith('/model')) return new Response(null, {status:204});
              return Response.json({data: {id:${JSON.stringify(crashNativeId)}, model:${JSON.stringify(requestedModel)}}});
            };
            await review(createStandaloneHost(${JSON.stringify({ cwd: scratch, binPath, version })}), ${JSON.stringify(replacementOptions)});`;
            const launcher = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
              env: process.env,
              cwd: scratch,
              stdio: ['ignore', 'ignore', 'pipe'],
            });
            let launcherError = '';
            launcher.stderr.on('data', (text) => {
              launcherError += text;
            });
            const exited = once(launcher, 'exit');
            let crashRecord, grantFile, pendingCheckpoint, launcherExit, recovered, recoveryError;
            try {
              if (
                (await waitFor(() => existsSync(checkpoint) || launcher.exitCode != null, { timeoutMs: 15_000 })) &&
                existsSync(checkpoint)
              ) {
                grantFile = readFileSync(checkpoint, 'utf8');
                replacementClients.add(path.basename(grantFile, '.json'));
                crashRecord = JSON.parse(readFileSync(variantFile, 'utf8'));
                const entry = JSON.parse(readFileSync(replacementRegistry, 'utf8'));
                pendingCheckpoint =
                  reviewer()?.metadata.sessionId === crashNativeId &&
                  canonicalPath(reviewer().metadata.sessionRecord) === canonicalPath(variantFile) &&
                  entry.sessionId === crashNativeId &&
                  entry.launchId === crashRecord.launchId &&
                  crashRecord.launcherProcess.pid === launcher.pid &&
                  JSON.parse(readFileSync(grantFile, 'utf8')).nativeBinding.state === 'pending';
              }
            } finally {
              if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
              launcherExit = await exited;
            }
            if (!crashRecord && existsSync(variantFile)) {
              const retained = JSON.parse(readFileSync(variantFile, 'utf8'));
              if (retained.launcherProcess?.pid === launcher.pid) {
                crashRecord = retained;
                grantFile = retained.refusedReviewGrant?.file;
                if (grantFile && path.dirname(grantFile) === paths.clients)
                  replacementClients.add(path.basename(grantFile, '.json'));
              }
            }
            let recoveredHolder;
            try {
              if (
                pendingCheckpoint &&
                launcherExit[1] === 'SIGKILL' &&
                processState(crashRecord.launcherProcess) === 'dead'
              ) {
                recovered = await promisify(execFile)(
                  process.execPath,
                  [binPath, 'stop', variantAddress, '--task', task],
                  { cwd: scratch, env: process.env, encoding: 'utf8', timeout: 15_000 },
                );
              }
            } catch (error) {
              recoveryError = error;
            } finally {
              if (crashRecord?.holderProcess) {
                const state = processState(crashRecord.holderProcess);
                recoveredHolder = state === 'dead';
                if (state === 'alive')
                  await reapHolder(crashRecord.holderProcess.pid, { identity: crashRecord.holderProcess });
              }
            }
            assert.ok(
              pendingCheckpoint &&
                launcherExit[1] === 'SIGKILL' &&
                /recovered after confirmed holder exit/.test(recovered?.stdout) &&
                recoveredHolder &&
                !existsSync(grantFile) &&
                !existsSync(path.join(paths.directory, `launch-${path.basename(grantFile, '.json')}.json`)) &&
                !existsSync(variantFile) &&
                !existsSync(replacementRegistry) &&
                !existsSync(crashPrompt) &&
                reviewer()?.metadata.openCodeReviewStop?.sessionId === crashNativeId &&
                !reviewer().metadata.sessionRecord &&
                !reviewer().metadata.sessionId &&
                !reviewer().metadata.session,
              'dead launcher after both publications retires only its pending grant and exact journal binding' +
                ': ' +
                JSON.stringify({
                  pendingCheckpoint,
                  launcherExit,
                  launcherError,
                  recovered: recovered?.stdout,
                  error: recoveryError?.stderr ?? recoveryError?.message,
                }),
            );
          }
          nativeId = 'replacement-review-session';
          replacement = await startReplacement();
        } finally {
          try {
            if (readTask(home, task).participants.some((p) => p.metadata.sessionId === nativeId))
              await opencodeDriver.stop(variantRef);
            if (attemptedHolder && processState(attemptedHolder) === 'alive')
              await reapHolder(attemptedHolder.pid, { identity: attemptedHolder });
            for (const id of replacementClients) await revokeServiceClient(host, id, { env: serviceEnv });
          } finally {
            globalThis.fetch = originalFetch;
            process.env = savedEnv;
          }
        }
        assert.equal(replacement.address, variantAddress);
        assert.equal(prompted, 1);
        assert.ok(promptedAfterConfirmation, 'first prompt preceded model confirmation');
        assert.deepEqual(appliedModel, requestedModel);
      }
    });
  }

  await test(`OpenCode starts the first teamlead without manufacturing its child task`, async () => {
    const futureTask = 'future-owner-t20261101-000001',
      futureRef = 'Future OpenCode owner';
    let futureFile = null;
    const futureEvents = [];
    let futurePid = null,
      futureLaunch,
      futureError;
    globalThis.fetch = async (url, _options) => {
      const record = JSON.parse(readFileSync(futureFile, 'utf8'));
      futurePid = record.holderPid;
      if (new URL(url).pathname === '/api/mcp') return readyOpenCodeMcp(record.sessionId);
      if (new URL(url).pathname.endsWith('/prompt')) {
        futureEvents.push('prompt');
        assert.ok(
          taskExists(home, futureTask) &&
            record.sessionId === 'future-native-id' &&
            futureEvents.indexOf('persist') < futureEvents.indexOf('realize') &&
            futureEvents.indexOf('realize') < futureEvents.indexOf('prompt'),
          'OpenCode first owner receives its first prompt after actual publication and realization' +
            ': ' +
            JSON.stringify(futureEvents),
        );
      }
      return new Response(JSON.stringify({ data: { id: 'future-native-id' } }), { status: 200 });
    };
    try {
      try {
        futureLaunch = await opencodeDriver.spawn(
          await managedOpenCode(
            {
              argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
              cwd: scratch,
              env: { ...process.env, XDG_DATA_HOME: scratch, OPENCODE_DB: path.join(scratch, 'future.db') },
              prompt: 'fixture',
              holder: { password: 'fixture' },
              permissionPollMs: 0,
              service: {
                launchId: 'future-launch',
                clientId: 'future-client',
                credentialFile: '/private/future-client',
                beforeStart: async (file) => {
                  futureFile = file;
                  futureEvents.push('before-start');
                  assert.ok(
                    path.isAbsolute(file) &&
                      !taskExists(home, futureTask) &&
                      JSON.parse(readFileSync(file, 'utf8')).sessionId === null,
                    'OpenCode first owner stages a record without fabricating a task or actor',
                  );
                },
                realize: async (id) => {
                  futureEvents.push('realize');
                  assert.ok(
                    id === 'future-native-id' &&
                      taskExists(home, futureTask) &&
                      readTask(home, futureTask).participants.some(
                        (p) => p.metadata.sessionId === id && p.metadata.sessionRecord === futureFile,
                      ),
                    'OpenCode first owner realizes only the actual published native API identity',
                  );
                },
                revoke: async () => {
                  futureEvents.push('revoke');
                },
              },
            },
            futureTask,
            'orchestrator',
            futureRef,
          ),
          {
            tool: { bin: 'node' },
            host,
            home,
            task: futureTask,
            address: 'orchestrator',
            ref: futureRef,
            role: 'teamlead',
            persist: (id, _state, full) => {
              futureEvents.push('persist');
              createTask(home, { id: futureTask, title: 'actual native owner', owner: id });
              upsertParticipant(
                home,
                futureTask,
                participantRecord('orchestrator', {
                  harness: 'opencode',
                  mode: 'attached',
                  sessionRef: futureRef,
                  sessionId: full,
                  sessionRecord: futureFile,
                  owner: id,
                }),
              );
            },
          },
        );
      } catch (error) {
        futureError = error;
      }
      assert.ok(
        futureLaunch?.session === 'future-native-id' &&
          futureEvents.join(',') === 'before-start,persist,realize,prompt',
        'OpenCode first teamlead can launch before its child task exists' +
          ': ' +
          (futureError?.message ?? JSON.stringify(futureEvents)),
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (futurePid) await reapHolder(futurePid);
      if (futureFile && existsSync(futureFile)) await opencodeDriver.stop(futureRef);
    }
  });
} finally {
  globalThis.fetch = originalFetch;
  for (const service of services) await service.revoke();
  await stopTestService(paths, runtimeIdentity(host));
  await serviceRun;
  rmSync(serviceHome, { recursive: true, force: true });
  if (serviceError) {
    // oxlint-disable-next-line no-unsafe-finally -- Report the owned service failure even if the fixture body also failed.
    throw serviceError;
  }
}

const originalFailure = new Error('native API launch failed after confirmation');
const revokeFailure = new Error('private owner control is unavailable');
const retainedRecord = '/owned/fixture/native-session.json';
function assertLaunchFailure(error, launch, cleanup, record) {
  assert.ok(error instanceof AggregateError);
  assert.equal(error.errors[0], launch);
  assert.equal(error.errors[1], cleanup);
  for (const detail of [launch.message, cleanup.message, record, 'state is unknown'])
    assert.ok(error.message.includes(detail), error.message);
}
await test('Revocation failure preserves both causes and the exact uncertain record', async () => {
  const plan = {
    argv: [],
    files: [],
    sessionRecord: retainedRecord,
    service: {
      revoke: async () => {
        throw revokeFailure;
      },
    },
  };
  await assert.rejects(revokeFailedManagedLaunch(plan, originalFailure), (error) => {
    assertLaunchFailure(error, originalFailure, revokeFailure, retainedRecord);
    return true;
  });
});

for (const driver of [claudeDriver, cursorDriver, opencodeDriver]) {
  await test(`${driver.id} caller keeps the original launch failure and revokes exactly once`, async () => {
    const failedAddress = `worker:failed-${driver.id}`,
      failedRef = `Failed ${driver.id} launch`;
    upsertParticipant(
      home,
      task,
      participantRecord(failedAddress, { name: failedRef, sessionRef: failedRef, harness: driver.id, mode: 'managed' }),
    );
    const failedRecord =
      driver.id === 'cursor'
        ? cursorSessionFile(failedRef, process.env)
        : participantSessionPath(home, task, failedAddress);
    const nativeFailure = new Error(`${driver.id} native launch transport failed`, {
      cause: new Error('fixture connection reset'),
    });
    const cleanupFailure = new Error(`${driver.id} credential revocation is unavailable`);
    let revokeCalls = 0,
      stagedRecord,
      holderPid,
      driverFailure,
      callerFailure,
      nativeApiAttempted = false;
    const failedPlan = {
      argv: driver.id === 'opencode' ? ['serve', '--port', '0', '--hostname', '127.0.0.1'] : [],
      cwd: scratch,
      env: { ...process.env, XDG_DATA_HOME: scratch, OPENCODE_DB: path.join(scratch, 'failed.db') },
      prelaunchBinding: { sessionRecord: failedRecord },
      prompt: 'fixture',
      holder: { password: 'fixture' },
      permissionPollMs: 0,
      service: {
        launchId: `failed-${driver.id}-launch`,
        clientId: 'failed-client',
        credentialFile: '/private/failed-client',
        beforeStart: async (file) => {
          stagedRecord = file;
          if (driver.id !== 'opencode') throw nativeFailure;
        },
        realize: async () => {},
        revoke: async () => {
          revokeCalls += 1;
          throw cleanupFailure;
        },
      },
    };
    globalThis.fetch = async (url, options) => {
      holderPid = JSON.parse(readFileSync(stagedRecord, 'utf8')).holderPid;
      if (options.method === 'POST' && new URL(url).pathname === '/api/session') {
        nativeApiAttempted = true;
        throw nativeFailure;
      }
      return new Response('[]', { status: 200 });
    };
    try {
      try {
        await driver.spawn(failedPlan, {
          tool: {
            bin: driver.id === 'opencode' ? 'node' : process.execPath,
            version: driver.id === 'claude' ? '2.1.295' : undefined,
          },
          home,
          task,
          address: failedAddress,
          ref: failedRef,
          role: 'worker',
          cwd: scratch,
          env: process.env,
          persist: () => {},
        });
      } catch (error) {
        driverFailure = error;
      }
      try {
        await revokeFailedManagedLaunch(failedPlan, driverFailure);
      } catch (error) {
        callerFailure = error;
      }
      assertLaunchFailure(driverFailure, nativeFailure, cleanupFailure, failedRecord);
      assert.equal(driverFailure.cause, nativeFailure);
      assert.equal(driverFailure.errors[0].cause.message, 'fixture connection reset');

      assert.ok(
        callerFailure === driverFailure && revokeCalls === 1,
        `${driver.id} driver and caller revoke the failed managed launch exactly once` +
          ': ' +
          JSON.stringify({ revokeCalls, message: callerFailure?.message }),
      );
      assert.ok(
        stagedRecord === failedRecord &&
          existsSync(failedRecord) &&
          JSON.parse(readFileSync(failedRecord, 'utf8')).launchId === failedPlan.service.launchId,
        `${driver.id} failed revocation retains its exact owned native record` + ': ' + failedRecord,
      );
      if (driver.id === 'opencode')
        assert.ok(nativeApiAttempted, 'OpenCode failure regression reaches the actual native createSession adapter');
    } finally {
      globalThis.fetch = originalFetch;
      if (holderPid) await reapHolder(holderPid);
    }
  });
}

for (const mode of ['success', 'throw', 'reject']) {
  await test(`Native cleanup after revocation: ${mode}`, async () => {
    const events = [];
    const record = mode === 'reject' ? path.join(scratch, 'async-failed-cleanup.json') : retainedRecord;
    if (mode === 'reject')
      writeFileSync(record, JSON.stringify({ ref: 'owned-async-failure', sessionId: 'actual-native-id' }));
    const plan = {
      argv: [],
      files: [],
      sessionRecord: record,
      service: {
        revoke: async () => {
          events.push('revoke');
        },
      },
    };
    const deferred = Promise.withResolvers();
    const attempt = revokeFailedManagedLaunch(plan, originalFailure, () => {
      events.push('cleanup');
      if (mode === 'throw') throw revokeFailure;
      if (mode === 'reject') return deferred.promise;
    });
    if (mode === 'reject') {
      deferred.promise.catch(() => {});
      deferred.reject(revokeFailure);
    }
    const failure = await attempt.catch((error) => error);
    if (mode === 'success') assert.equal(failure, originalFailure);
    else {
      assertLaunchFailure(failure, originalFailure, revokeFailure, record);
      assert.equal(failure.cause, originalFailure);
      assert.match(failure.message, /native launch cleanup failed/);
      if (mode === 'reject') assert.ok(existsSync(record));
      await assert.rejects(revokeFailedManagedLaunch(plan, failure), (error) => error === failure);
    }
    assert.deepEqual(events, ['revoke', 'cleanup']);
  });
}

const actualClaudeId = '11111111-1111-4111-8111-111111111111';
const nativeFixtures = path.join(scratch, 'native-fixtures');
function claudeLaunch(name, address, ref) {
  upsertParticipant(
    home,
    task,
    participantRecord(address, { harness: 'claude', sessionRef: ref, driverLaunchId: name }),
  );
  const reserved = readTask(home, task).participants.find((p) => p.metadata.address === address);
  const plan = claudeDriver.prepare({
    ref,
    role: 'worker',
    model: 'opus',
    prompt: 'fixture',
    cwd: scratch,
    root: scratch,
    home,
    task,
    address,
    env: process.env,
    mcp: { servers: { promptobus: { command: 'fixture-bus' } }, home, task, address },
    mcpConfigPath: path.join(scratch, `${name}.mcp.json`),
    settingsPath: path.join(scratch, `${name}.settings.json`),
    guardCommand: 'fixture-guard',
  });
  stubCommand(
    nativeFixtures,
    'claude-' + name,
    `console.log('backgrounded · ${actualClaudeId.slice(0, 8)} · ${ref}');`,
  );
  plan.driverReservation = reserved;
  return { plan, reserved: { ...reserved, metadata: { ...reserved.metadata, ...plan.prelaunchBinding } } };
}
await test('Claude realizes only the published UUID even when the requested hint differs', async () => {
  const hintedAddress = 'worker:actual-claude',
    hintedRef = 'Actual Claude native identity';
  const { plan: hintedPlan, reserved: hintedReserved } = claudeLaunch('hinted', hintedAddress, hintedRef);
  const hintEvents = [];

  hintedPlan.service = {
    launchId: 'hinted-claude-launch',
    clientId: 'hinted-client',
    credentialFile: '/private/hinted-client',
    beforeStart: async (file) => {
      hintEvents.push('before-start');
      const record = JSON.parse(readFileSync(file, 'utf8'));
      // This service unit supplies the producer precondition; the physical producer has its own fixture.
      writeFileSync(
        file,
        JSON.stringify({
          ...record,
          nativeAdmission: { nativeId: actualClaudeId },
          nativeAdmissionEvidence: { source: 'startup' },
        }),
      );
    },
    realize: async (id) => {
      hintEvents.push('realize');
      assert.ok(
        id === actualClaudeId &&
          JSON.parse(readFileSync(hintedPlan.sessionRecord, 'utf8')).sessionId === actualClaudeId &&
          readTask(home, task).participants.some(
            (p) => p.metadata.address === hintedAddress && p.metadata.sessionId === actualClaudeId,
          ),
        'Claude realizes only its actual confirmed native id after publishing the owned record',
      );
    },
    revoke: async () => {
      hintEvents.push('revoke');
    },
  };
  let hintedResult, hintedFailure;
  try {
    hintedResult = await claudeDriver.spawn(hintedPlan, {
      tool: { bin: path.join(nativeFixtures, 'claude-hinted'), version: '2.1.295' },
      home,
      task,
      address: hintedAddress,
      ref: hintedRef,
      role: 'worker',
      cwd: scratch,
      env: process.env,
      persist: (id, state, full) => {
        hintEvents.push('persist');
        persistDriverParticipant(home, task, hintedReserved, {
          ...hintedReserved,
          metadata: {
            ...hintedReserved.metadata,
            sessionRecord: hintedPlan.sessionRecord,
            session: id,
            sessionId: full,
            pending: state === 'dead',
          },
        });
      },
      awaitOptions: {
        tries: 1,
        delayMs: 0,
        sessions: () => [
          { name: hintedRef, id: actualClaudeId.slice(0, 8), sessionId: actualClaudeId, pid: process.pid },
        ],
      },
    });
  } catch (error) {
    hintedFailure = error;
  }
  assert.ok(
    hintedPlan.prelaunchBinding.sessionId !== actualClaudeId &&
      hintedResult?.session === actualClaudeId.slice(0, 8) &&
      hintEvents.join(',') === 'before-start,persist,realize',
    'Claude accepts an actual native UUID that differs from its requested launch hint' +
      ': ' +
      JSON.stringify({
        error: hintedFailure?.message,
        hintedResult,
        hintEvents,
        record: JSON.parse(readFileSync(hintedPlan.sessionRecord, 'utf8')),
        participant: readTask(home, task).participants.find((p) => p.metadata.address === hintedAddress),
      }),
  );
});

await test(`Claude refuses a replaced generation before publishing the old identity`, async () => {
  const swappedAddress = 'worker:swapped-claude',
    swappedRef = 'Swapped Claude native generation';
  const { plan: swappedPlan, reserved: swappedReserved } = claudeLaunch('swapped', swappedAddress, swappedRef);

  let swappedRealizations = 0,
    swappedPersistCalls = 0,
    swappedFailure,
    replacementBytes,
    replacementParticipant;
  swappedPlan.service = {
    launchId: 'original-claude-generation',
    clientId: 'swapped-client',
    credentialFile: '/private/swapped-client',
    beforeStart: async () => {},
    realize: async () => {
      swappedRealizations += 1;
    },
    revoke: async () => {},
  };
  try {
    await claudeDriver.spawn(swappedPlan, {
      tool: { bin: path.join(nativeFixtures, 'claude-swapped'), version: '2.1.295' },
      home,
      task,
      address: swappedAddress,
      ref: swappedRef,
      role: 'worker',
      cwd: scratch,
      env: process.env,
      persist: (id, state, full) => {
        swappedPersistCalls += 1;
        persistDriverParticipant(home, task, swappedReserved, {
          ...swappedReserved,
          metadata: {
            ...swappedReserved.metadata,
            sessionRecord: swappedPlan.sessionRecord,
            session: id,
            sessionId: full,
            pending: state === 'dead',
          },
        });
      },
      awaitOptions: {
        tries: 1,
        delayMs: 0,
        sessions: () => {
          const file = swappedPlan.sessionRecord,
            record = JSON.parse(readFileSync(file, 'utf8'));
          writeFileSync(
            file,
            JSON.stringify({
              ...record,
              launchId: 'replacement-claude-generation',
              sessionId: null,
              expectedSessionId: actualClaudeId,
            }),
          );
          upsertParticipant(
            home,
            task,
            participantRecord(swappedAddress, {
              harness: 'claude',
              sessionRef: swappedRef,
              sessionRecord: file,
              pending: true,
              replacementOwner: 'must-stay-byte-stable',
            }),
          );
          replacementBytes = readFileSync(file, 'utf8');
          replacementParticipant = JSON.stringify(
            readTask(home, task).participants.find((p) => p.metadata.address === swappedAddress),
          );
          const beforeParticipant = JSON.stringify(readTask(home, task).participants);
          const bound = bindHandshake(home, task, swappedAddress, { [SESSION_RECORD_VAR]: file }, actualClaudeId, {
            ref: swappedRef,
            launchId: 'original-claude-generation',
          });
          assert.ok(
            bound === 'refused' &&
              readFileSync(file, 'utf8') === replacementBytes &&
              JSON.stringify(readTask(home, task).participants) === beforeParticipant,
            'managed Claude handshake rejects a replaced generation before any record or participant write',
          );
          return [{ name: swappedRef, id: actualClaudeId.slice(0, 8), sessionId: actualClaudeId, pid: process.pid }];
        },
      },
    });
  } catch (error) {
    swappedFailure = error;
  }
  const swappedRecord = JSON.parse(readFileSync(swappedPlan.sessionRecord, 'utf8'));
  assert.ok(
    swappedFailure?.message.includes('changed its owned generation') &&
      swappedRealizations === 0 &&
      swappedPersistCalls === 0 &&
      swappedRecord.launchId === 'replacement-claude-generation' &&
      swappedRecord.sessionId === null &&
      readFileSync(swappedPlan.sessionRecord, 'utf8') === replacementBytes &&
      JSON.stringify(readTask(home, task).participants.find((p) => p.metadata.address === swappedAddress)) ===
        replacementParticipant,
    'Claude driver refuses generation replacement before realizing an old native launch' +
      ': ' +
      JSON.stringify({ message: swappedFailure?.message, swappedPersistCalls, swappedRealizations }),
  );
});
