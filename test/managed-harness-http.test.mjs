import { check } from './check.mjs';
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
import { REGISTRY } from '../lib/drivers.js';
import { bindServiceHarnessContext } from '../lib/harness-home.js';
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
  writeJsonAtomic,
} from '../lib/store.js';
import { spawn as spawnParticipant } from '../lib/spawn.js';
import {
  createOwnerEnvironment,
  finalizeManagedServiceLaunch,
  revokeFailedManagedLaunch,
} from '../lib/service-launch.js';
import { reapHolder } from '../lib/opencode-session.js';
import { sessionFile as cursorSessionFile } from '../lib/cursor-persist.js';
import { createStandaloneHost } from '../dist/host-index.js';
import { runWorkspaceService } from '../lib/service.js';
import { createMcpRequests } from '../lib/service-mcp-request.js';
import { registerServiceClient, revokeServiceClient, serviceControl } from '../lib/service-client.js';
import { requireManagedNativeBinding } from '../lib/native-admission.js';
import {
  processIdentity,
  processState,
  readDiscovery,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
} from '../lib/service-state.js';
import { persistLegacyParticipant } from '../lib/native-lifecycle.js';
import { planReview, review } from '../lib/review.js';
import { liveReservations, reservationFile, reservedSpawn } from '../lib/live-reservation.js';
import { lockDir } from '../dist/v1/layout.js';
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
  const owned = {
    promptobus: {
      type: 'http',
      url: 'http://127.0.0.1:32123/mcp/client/bus',
      headers: { Authorization: 'Bearer ${PROMPTOBUS_CLIENT_TOKEN}' },
      bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
      oauth: false,
    },
    reviewer_files: {
      type: 'http',
      url: 'http://127.0.0.1:32123/mcp/client/reviewer_files',
      headers: { Authorization: 'Bearer ${PROMPTOBUS_CLIENT_TOKEN}' },
      bearer_token_env_var: 'PROMPTOBUS_CLIENT_TOKEN',
      oauth: false,
    },
  };
  driver.replaceMcpServers(launch, owned);
  const config = launch.mcpConfig;
  const entries = config.mcpServers ?? config.mcp?.servers ?? config.mcp;
  check(
    `: ${driver.id} refreshes its existing launch with HTTP bus and files while preserving external servers`,
    entries.promptobus.url === owned.promptobus.url &&
      entries.reviewer_files.url === owned.reviewer_files.url &&
      (driver.id !== 'codex' || entries.promptobus.disabled_tools?.join(',') === 'promptobus_send') &&
      (driver.id === 'opencode'
        ? entries.external.command[0] === external.command
        : entries.external.command === external.command),
    JSON.stringify(config),
  );
  check(
    `: ${driver.id} config serialization and same native launch agree`,
    (!launch.mcpConfigPath ||
      JSON.stringify(JSON.parse(launch.files.find((file) => file.path === launch.mcpConfigPath).text)) ===
        JSON.stringify(config)) &&
      JSON.stringify(launch.argv) === JSON.stringify(argv) &&
      launch.prelaunchBinding?.sessionId === prebound &&
      JSON.stringify(launch.settings?.permission ?? launch.settings?.permissions) === permissions,
    JSON.stringify({ argv: launch.argv, prebound, config }),
  );
  check(
    `: ${driver.id} plan refresh remains pure and emits credential references`,
    readdirSync(scratch).sort().join(',') === before &&
      JSON.stringify(config).includes('PROMPTOBUS_CLIENT_TOKEN') &&
      !JSON.stringify(config).includes('old-bus-fixture') &&
      !JSON.stringify(config).includes('old-files-fixture'),
  );
  check(
    `: ${driver.id} replaces the root profile helper and launch reference with its own managed descriptor`,
    !JSON.stringify(config).includes('fixture-root-profile-helper') &&
      !JSON.stringify(config).includes('/private/root-launch'),
  );
  driver.replaceMcpServers(launch, { promptobus: owned.promptobus });
  check(
    `: ${driver.id} removes an obsolete reviewer files grant`,
    !(launch.mcpConfig.mcpServers ?? launch.mcpConfig.mcp?.servers ?? launch.mcpConfig.mcp).reviewer_files,
  );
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
function readyOpenCodeMcp(nativeId) {
  const service = services.at(-1);
  const record = (client, endpoint, overrides = {}) => {
    const id = randomUUID();
    writeFileSync(
      path.join(paths.sessions, `${id}.json`),
      JSON.stringify({ id, client, endpoint, protocol: '2025-06-18', initialized: true, ...overrides }),
      { mode: 0o600 },
    );
  };
  record(randomUUID(), 'bus');
  record(service.clientId, 'reviewer_files');
  record(service.clientId, 'bus', { protocol: undefined });
  record(service.clientId, 'bus', { id: randomUUID() });
  check(
    ': OpenCode grant proof rejects unrelated clients, endpoints and malformed connection records',
    !service.mcpReady(nativeId),
  );
  record(service.clientId, 'bus');
  check(
    ': OpenCode grant proof requires the exact native session as well as the bus connection',
    service.mcpReady(nativeId) && !service.mcpReady(`${nativeId}-other`),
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
      check(
        ': managed OpenCode does not publish a reusable session while variant selection is in flight',
        !events.includes('persist') &&
          !events.includes('realize') &&
          !events.includes('prompt') &&
          JSON.stringify(JSON.parse(options.body).model) === JSON.stringify(modelSelection),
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
      check(
        ': OpenCode first prompt follows actual native publication and realization',
        realized &&
          record.sessionId === 'owned-native-session' &&
          !record.nativeMcpPending &&
          events.indexOf('persist') < events.indexOf('realize') &&
          events.indexOf('realize') < events.indexOf('prompt'),
        JSON.stringify(events),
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
              check(
                ': OpenCode publishes its owned launch before starting the native holder',
                recordPath === file &&
                  record.ref === ref &&
                  record.launchId === 'owned-launch' &&
                  record.home === home &&
                  record.task === task &&
                  record.address === address &&
                  record.sessionId === null &&
                  !record.holderPid &&
                  readTask(home, task).participants.some((p) => p.metadata.sessionRecord === file),
                JSON.stringify(record),
              );
            },
            realize: async (nativeId) => {
              events.push('realize');
              const refusal = await concurrentStop;
              check(
                ': Stop cannot start native retirement while the holder is binding its MCP connections',
                /retry retirement after launch completes/.test(refusal?.message) && existsSync(file),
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
          check(
            ': inspection while native realization is still pending does not open the holder location',
            view?.state === 'alive' && view.busy && view.note === 'holder up, lift in progress',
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
    check(
      ': OpenCode service handover uses the actual createSession id once',
      launched.session === 'owned-native-session' &&
        events.join(',') === 'before-start,select-model,confirm-model,persist,realize,prompt',
      JSON.stringify(events),
    );
    const stopped = await opencodeDriver.stop(ref);
    check(
      ': the same holder can be stopped and retired after its MCP binding is ready',
      stopped.stopped && !existsSync(file),
    );
    if (stopped.stopped) pid = null;
  } finally {
    globalThis.fetch = originalFetch;
    if (pid) await reapHolder(pid);
    if (existsSync(file)) await opencodeDriver.stop(ref);
  }

  for (const failReceipt of [false, true]) {
    const slug = failReceipt ? 'variant-recovery' : 'variant-refused';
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
            participantOf(readTask(home, task), variantAddress).metadata.openCodeReviewStop?.refusedBeforeAdmission ===
              true;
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
        check(
          ': a pending OpenCode reviewer exposes no reusable identity while the variant request is outstanding',
          reviewer?.metadata.pending === true && !reviewer.metadata.sessionId && !variantPersisted,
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
    check(
      `: ${slug} sends no prompt and publishes no reusable binding`,
      /selection answered 400/.test(variantError?.message ?? '') &&
        !variantPersisted &&
        !variantRealized &&
        !variantPrompted,
      variantError?.message,
    );
    check(
      `: ${slug} persists exact refusal intent before selection, grant revocation or reap`,
      refusalCheckpoint?.record.refusedReviewLaunchId === 'variant-review-launch' &&
        refusalCheckpoint.record.refusedReviewGrant?.file === refusalCheckpoint.files[0][0] &&
        participantOf(JSON.parse(refusalCheckpoint.journal), variantAddress).metadata.sessionRecord === variantFile,
      JSON.stringify(refusalCheckpoint?.record.refusedReviewLaunchId),
    );
    if (!failReceipt)
      check(
        ': refusal records Stop and retires the reservation before unlinking the launch',
        retiredBeforeUnlink,
        variantError?.message,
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
    const reviewAgain = () =>
      planReview(host, {
        target: retryRepo,
        base: 'HEAD',
        task,
        dryRun: true,
        harness: 'opencode',
        model: 'fixture-provider/corrected',
        effort: 'xhigh',
      });
    const reviewer = () => participantOf(readTask(home, task), variantAddress);
    if (failReceipt) {
      const retained = existsSync(variantFile) ? readFileSync(variantFile, 'utf8') : null;
      const before = readFileSync(journal, 'utf8');
      const unchanged = (record = retained) =>
        existsSync(variantFile) &&
        readFileSync(variantFile, 'utf8') === record &&
        readFileSync(journal, 'utf8') === before;
      let blocked;
      try {
        reviewAgain();
      } catch (error) {
        blocked = error.message;
      }
      check(
        ': receipt write failure after confirmed reap retains recovery evidence and blocks review',
        faultCount === 1 &&
          exitAtFault === 'dead' &&
          /fixture Stop receipt write failure/.test(variantError?.message) &&
          retained !== null &&
          liveReservations(home, task).length === 0 &&
          !reviewer().metadata.openCodeReviewStop &&
          /no active sender binding/.test(blocked),
        JSON.stringify({ faultCount, exitAtFault, retained: retained !== null, blocked, error: variantError?.message }),
      );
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
      const wrongOwner = stopReview('fixture-stranger');
      check(
        ': a different task owner cannot recover the refused OpenCode review',
        wrongOwner.status === 1 && /task mailbox owner/.test(wrongOwner.stderr) && unchanged(),
        wrongOwner.stderr,
      );
      let unconfirmed, unconfirmedRetained;
      if (retained) {
        const altered = JSON.parse(retained);
        altered.holderProcess.birth = 'unknown';
        const unknown = JSON.stringify(altered);
        writeFileSync(variantFile, unknown);
        try {
          unconfirmed = stopReview();
          unconfirmedRetained = unchanged(unknown);
        } finally {
          writeFileSync(variantFile, retained);
        }
      }
      check(
        ': Stop keeps the refused review blocked when holder exit cannot be confirmed',
        unconfirmed?.status === 1 && /holder exit is unconfirmed/.test(unconfirmed.stderr) && unconfirmedRetained,
        unconfirmed?.stderr ?? 'no retained record to test',
      );
      let changedGeneration, changedRetained;
      if (retained) {
        const foreign = JSON.stringify({ ...JSON.parse(retained), refusedReviewLaunchId: 'other-review-launch' });
        writeFileSync(variantFile, foreign);
        try {
          changedGeneration = stopReview();
          changedRetained = unchanged(foreign);
        } finally {
          writeFileSync(variantFile, retained);
        }
      }
      check(
        ': Stop cannot publish a refused review receipt for another review generation',
        changedGeneration?.status === 1 && /ownership changed/.test(changedGeneration.stderr) && changedRetained,
        changedGeneration?.stderr ?? 'no retained record to test',
      );
      for (const change of ['authority', 'generation', 'unmarked generation']) {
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
        check(
          `: refused review recovery revalidates ${change} under the Stop lock`,
          raced?.status === 1 &&
            raced.stderr.includes(`${change === 'authority' ? 'authority' : 'generation'} changed`) &&
            preserved,
          raced?.stderr ?? 'no retained launch to test',
        );
      }
      const reservationPath = reservationFile(home, task);
      const seat = reservationsAtFault?.[0];
      let neighboringSeat, crashedLaunch, crashedSeats;
      if (retained && seat) {
        writeFileSync(reservationPath, JSON.stringify([seat]));
        const stillLaunching = stopReview();
        check(
          ': refused review Stop does not retire a reservation owned by a live launcher',
          stillLaunching.status === 1 &&
            /launcher exit is unconfirmed/.test(stillLaunching.stderr) &&
            unchanged() &&
            liveReservations(home, task)[0]?.token === seat.token,
          stillLaunching.stderr,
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
        check(
          ': refused review Stop does not retire a foreign reservation at the same address',
          foreign.status === 1 &&
            /reservation changed/.test(foreign.stderr) &&
            unchanged(crashRecord) &&
            liveReservations(home, task)[0]?.launchId === foreignSeat.launchId,
          foreign.stderr,
        );
        neighboringSeat = { ...deadLauncherSeat, token: randomUUID(), address: 'reviewer:neighbor' };
        crashedLaunch = { ...refusalCheckpoint.record, launcherProcess: exitedLauncher };
        crashedSeats = JSON.stringify([deadLauncherSeat, neighboringSeat]);
        writeFileSync(reservationPath, crashedSeats);
      }
      if (crashedLaunch) writeFileSync(journal, refusalCheckpoint.journal);
      const recovered = crashedLaunch ? stopReview('fixture-owner', swapAtStopLock([[journal, before]])) : stopReview();
      check(
        ': Stop reclassifies a newly revoked review under the claim lock and retires only its exact reservation',
        recovered.status === 0 &&
          /recovered after confirmed holder exit/.test(recovered.stdout) &&
          reviewer().metadata.openCodeReviewStop?.launchId === 'variant-review-launch' &&
          reviewer().metadata.openCodeReviewStop?.sessionId === 'refused-native-session' &&
          !existsSync(variantFile) &&
          neighboringSeat &&
          JSON.stringify(liveReservations(home, task)) === JSON.stringify([neighboringSeat]),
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
      check(
        ': Stop recovers a registry-only handoff, reaps its owned holder and retires its exact grant',
        /recovered after confirmed holder exit/.test(preRevokeStop?.stdout) &&
          stoppedHandoffHolder &&
          !existsSync(partialRegistry) &&
          !existsSync(variantFile) &&
          refusalCheckpoint.files.every(([file]) => !existsSync(file)) &&
          reviewer().metadata.revokedReviewLaunchId === 'variant-review-launch' &&
          !reviewer().metadata.sessionRecord &&
          reviewer().metadata.openCodeReviewStop?.sessionId === 'refused-native-session' &&
          JSON.stringify(liveReservations(home, task)) === JSON.stringify([neighboringSeat]),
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
    check(
      `: ${slug} can review again at the same address with the requested model and effort`,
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
        replacementError,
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
            for (const endpoint of ['bus', 'reviewer_files']) {
              const id = randomUUID();
              writeFileSync(
                path.join(paths.sessions, `${id}.json`),
                JSON.stringify({
                  id,
                  client: client.id,
                  endpoint,
                  protocol: '2025-06-18',
                  initialized: true,
                }),
                { mode: 0o600 },
              );
            }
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
      const startReplacement = () =>
        review(host, {
          target: retryRepo,
          base: 'HEAD',
          task,
          harness: 'opencode',
          model: 'fixture-provider/corrected',
          effort: 'xhigh',
          tool: { ok: true, bin: 'node', version: '2.0.20' },
        });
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
          check(
            `: OpenCode ${phase} failure retains proof through Stop without a prompt`,
            hit && overlap && recoveredHandoff && handoffError?.message.includes(`fixture ${phase} failure`),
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
            await review(createStandaloneHost(${JSON.stringify({ cwd: scratch, binPath, version })}), ${JSON.stringify({
              target: retryRepo,
              base: 'HEAD',
              task,
              harness: 'opencode',
              model: 'fixture-provider/corrected',
              effort: 'xhigh',
              tool: { ok: true, bin: 'node', version: '2.0.20' },
            })});`;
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
          check(
            ': dead launcher after both publications retires only its pending grant and exact journal binding',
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
      } catch (error) {
        replacementError = error;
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
      check(
        ': replacement review at the recovered address applies the requested model before its first prompt',
        replacement?.address === variantAddress &&
          prompted === 1 &&
          promptedAfterConfirmation &&
          JSON.stringify(appliedModel) === JSON.stringify(requestedModel),
        JSON.stringify({ appliedModel, prompted, error: replacementError?.message }),
      );
    }
  }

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
      check(
        ': OpenCode first owner receives its first prompt after actual publication and realization',
        taskExists(home, futureTask) &&
          record.sessionId === 'future-native-id' &&
          futureEvents.indexOf('persist') < futureEvents.indexOf('realize') &&
          futureEvents.indexOf('realize') < futureEvents.indexOf('prompt'),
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
                check(
                  ': OpenCode first owner stages a record without fabricating a task or actor',
                  path.isAbsolute(file) &&
                    !taskExists(home, futureTask) &&
                    JSON.parse(readFileSync(file, 'utf8')).sessionId === null,
                );
              },
              realize: async (id) => {
                futureEvents.push('realize');
                check(
                  ': OpenCode first owner realizes only the actual published native API identity',
                  id === 'future-native-id' &&
                    taskExists(home, futureTask) &&
                    readTask(home, futureTask).participants.some(
                      (p) => p.metadata.sessionId === id && p.metadata.sessionRecord === futureFile,
                    ),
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
    check(
      ': OpenCode first teamlead can launch before its child task exists',
      futureLaunch?.session === 'future-native-id' && futureEvents.join(',') === 'before-start,persist,realize,prompt',
      futureError?.message ?? JSON.stringify(futureEvents),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (futurePid) await reapHolder(futurePid);
    if (futureFile && existsSync(futureFile)) await opencodeDriver.stop(futureRef);
  }
} finally {
  globalThis.fetch = originalFetch;
  for (const service of services) await service.revoke();
  await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) });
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
let failure;
try {
  await revokeFailedManagedLaunch(
    {
      argv: [],
      files: [],
      sessionRecord: retainedRecord,
      service: {
        revoke: async () => {
          throw revokeFailure;
        },
      },
    },
    originalFailure,
  );
} catch (error) {
  failure = error;
}
check(
  ': failed native launch reports both causal messages and its exact record while cleanup stays unknown',
  failure instanceof AggregateError &&
    failure.errors[0] === originalFailure &&
    failure.errors[1] === revokeFailure &&
    failure.message.includes(originalFailure.message) &&
    failure.message.includes(revokeFailure.message) &&
    failure.message.includes(retainedRecord) &&
    failure.message.includes('state is unknown'),
  failure?.message,
);

for (const driver of [claudeDriver, cursorDriver, opencodeDriver]) {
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
    check(
      `: ${driver.id} driver preserves launch and revocation failures through its caller`,
      driverFailure instanceof AggregateError &&
        driverFailure.errors[0] === nativeFailure &&
        driverFailure.errors[1] === cleanupFailure &&
        driverFailure.cause === nativeFailure &&
        driverFailure.errors[0].cause.message === 'fixture connection reset' &&
        driverFailure.message.includes(nativeFailure.message) &&
        driverFailure.message.includes(cleanupFailure.message) &&
        driverFailure.message.includes(failedRecord) &&
        driverFailure.message.includes('state is unknown'),
      driverFailure?.message,
    );
    check(
      `: ${driver.id} driver and caller revoke the failed managed launch exactly once`,
      callerFailure === driverFailure && revokeCalls === 1,
      JSON.stringify({ revokeCalls, message: callerFailure?.message }),
    );
    check(
      `: ${driver.id} failed revocation retains its exact owned native record`,
      stagedRecord === failedRecord &&
        existsSync(failedRecord) &&
        JSON.parse(readFileSync(failedRecord, 'utf8')).launchId === failedPlan.service.launchId,
      failedRecord,
    );
    if (driver.id === 'opencode')
      check(': OpenCode failure regression reaches the actual native createSession adapter', nativeApiAttempted);
  } finally {
    globalThis.fetch = originalFetch;
    if (holderPid) await reapHolder(holderPid);
  }
}

let callbackCalls = 0,
  callbackRevokes = 0,
  callbackFailure,
  repeatedCallbackFailure;
const callbackPlan = {
  argv: [],
  files: [],
  sessionRecord: retainedRecord,
  service: {
    revoke: async () => {
      callbackRevokes += 1;
    },
  },
};
try {
  await revokeFailedManagedLaunch(callbackPlan, originalFailure, () => {
    callbackCalls += 1;
    throw revokeFailure;
  });
} catch (error) {
  callbackFailure = error;
}
try {
  await revokeFailedManagedLaunch(callbackPlan, callbackFailure);
} catch (error) {
  repeatedCallbackFailure = error;
}
check(
  ': post-revocation cleanup failure preserves both causes and its native uncertainty',
  callbackFailure instanceof AggregateError &&
    callbackFailure.cause === originalFailure &&
    callbackFailure.errors[0] === originalFailure &&
    callbackFailure.errors[1] === revokeFailure &&
    callbackFailure.message.includes('native launch cleanup failed') &&
    callbackFailure.message.includes(originalFailure.message) &&
    callbackFailure.message.includes(revokeFailure.message) &&
    callbackFailure.message.includes(retainedRecord) &&
    callbackFailure.message.includes('state is unknown'),
  callbackFailure?.message,
);
check(
  ': a caller does not repeat a failed post-revocation cleanup or credential operation',
  callbackFailure === repeatedCallbackFailure && callbackCalls === 1 && callbackRevokes === 1,
);
const successEvents = [];
let successfulCleanupFailure;
try {
  await revokeFailedManagedLaunch(
    {
      argv: [],
      files: [],
      service: {
        revoke: async () => {
          successEvents.push('revoke');
        },
      },
    },
    originalFailure,
    () => {
      successEvents.push('cleanup');
    },
  );
} catch (error) {
  successfulCleanupFailure = error;
}
check(
  ': successful revocation precedes native record cleanup and preserves the original launch error',
  successfulCleanupFailure === originalFailure && successEvents.join(',') === 'revoke,cleanup',
);

const asyncRecord = path.join(scratch, 'async-failed-cleanup.json');
writeFileSync(asyncRecord, JSON.stringify({ ref: 'owned-async-failure', sessionId: 'actual-native-id' }));
let rejectCleanup;
const asynchronousCleanup = new Promise((_resolve, reject) => {
  rejectCleanup = reject;
});
asynchronousCleanup.catch(() => {});
let asyncFailure,
  asyncRevokes = 0;
const asyncPlan = {
  argv: [],
  files: [],
  sessionRecord: asyncRecord,
  service: {
    revoke: async () => {
      asyncRevokes += 1;
    },
  },
};
const failedCleanup = revokeFailedManagedLaunch(asyncPlan, originalFailure, () => asynchronousCleanup);
rejectCleanup(revokeFailure);
try {
  await failedCleanup;
} catch (error) {
  asyncFailure = error;
}
check(
  ': awaited native cleanup rejection preserves the launch cause and retained record',
  asyncFailure instanceof AggregateError &&
    asyncFailure.errors[0] === originalFailure &&
    asyncFailure.errors[1] === revokeFailure &&
    asyncFailure.cause === originalFailure &&
    asyncFailure.message.includes(asyncRecord) &&
    existsSync(asyncRecord),
  asyncFailure?.message,
);
try {
  await revokeFailedManagedLaunch(asyncPlan, asyncFailure);
} catch {
  /* same retained failure */
}
check(': caller does not repeat revoke after an asynchronous cleanup failure', asyncRevokes === 1);

const hintedAddress = 'worker:actual-claude',
  hintedRef = 'Actual Claude native identity';
upsertParticipant(home, task, participantRecord(hintedAddress, { harness: 'claude', sessionRef: hintedRef }));
const hintedReserved = readTask(home, task).participants.find((p) => p.metadata.address === hintedAddress);
const hintedPlan = claudeDriver.prepare({
  ref: hintedRef,
  role: 'worker',
  model: 'opus',
  prompt: 'fixture',
  cwd: scratch,
  root: scratch,
  home,
  task,
  address: hintedAddress,
  env: process.env,
  mcp: { servers: { promptobus: { command: 'fixture-bus' } }, home, task, address: hintedAddress },
  mcpConfigPath: path.join(scratch, 'hinted.mcp.json'),
  settingsPath: path.join(scratch, 'hinted.settings.json'),
  guardCommand: 'fixture-guard',
});
const actualClaudeId = '11111111-1111-4111-8111-111111111111',
  hintEvents = [];
const nativeFixtures = path.join(scratch, 'native-fixtures');
stubCommand(
  nativeFixtures,
  'claude-hinted',
  `console.log('backgrounded · ${actualClaudeId.slice(0, 8)} · ${hintedRef}');`,
);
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
    check(
      ': Claude realizes only its actual confirmed native id after publishing the owned record',
      id === actualClaudeId &&
        JSON.parse(readFileSync(hintedPlan.sessionRecord, 'utf8')).sessionId === actualClaudeId &&
        readTask(home, task).participants.some(
          (p) => p.metadata.address === hintedAddress && p.metadata.sessionId === actualClaudeId,
        ),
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
      persistLegacyParticipant(home, task, {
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
check(
  ': Claude accepts an actual native UUID that differs from its requested launch hint',
  hintedPlan.prelaunchBinding.sessionId !== actualClaudeId &&
    hintedResult?.session === actualClaudeId.slice(0, 8) &&
    hintEvents.join(',') === 'before-start,persist,realize',
  JSON.stringify({
    error: hintedFailure?.message,
    hintedResult,
    hintEvents,
    record: JSON.parse(readFileSync(hintedPlan.sessionRecord, 'utf8')),
    participant: readTask(home, task).participants.find((p) => p.metadata.address === hintedAddress),
  }),
);

const swappedAddress = 'worker:swapped-claude',
  swappedRef = 'Swapped Claude native generation';
upsertParticipant(home, task, participantRecord(swappedAddress, { harness: 'claude', sessionRef: swappedRef }));
const swappedReserved = readTask(home, task).participants.find((p) => p.metadata.address === swappedAddress);
const swappedPlan = claudeDriver.prepare({
  ref: swappedRef,
  role: 'worker',
  model: 'opus',
  prompt: 'fixture',
  cwd: scratch,
  root: scratch,
  home,
  task,
  address: swappedAddress,
  env: process.env,
  mcp: { servers: { promptobus: { command: 'fixture-bus' } }, home, task, address: swappedAddress },
  mcpConfigPath: path.join(scratch, 'swapped.mcp.json'),
  settingsPath: path.join(scratch, 'swapped.settings.json'),
  guardCommand: 'fixture-guard',
});
stubCommand(
  nativeFixtures,
  'claude-swapped',
  `console.log('backgrounded · ${actualClaudeId.slice(0, 8)} · ${swappedRef}');`,
);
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
      persistLegacyParticipant(home, task, {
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
        check(
          ': managed Claude handshake rejects a replaced generation before any record or participant write',
          bound === 'refused' &&
            readFileSync(file, 'utf8') === replacementBytes &&
            JSON.stringify(readTask(home, task).participants) === beforeParticipant,
        );
        return [{ name: swappedRef, id: actualClaudeId.slice(0, 8), sessionId: actualClaudeId, pid: process.pid }];
      },
    },
  });
} catch (error) {
  swappedFailure = error;
}
const swappedRecord = JSON.parse(readFileSync(swappedPlan.sessionRecord, 'utf8'));
check(
  ': Claude driver refuses generation replacement before realizing an old native launch',
  swappedFailure?.message.includes('changed its owned generation') &&
    swappedRealizations === 0 &&
    swappedPersistCalls === 0 &&
    swappedRecord.launchId === 'replacement-claude-generation' &&
    swappedRecord.sessionId === null &&
    readFileSync(swappedPlan.sessionRecord, 'utf8') === replacementBytes &&
    JSON.stringify(readTask(home, task).participants.find((p) => p.metadata.address === swappedAddress)) ===
      replacementParticipant,
  JSON.stringify({ message: swappedFailure?.message, swappedPersistCalls, swappedRealizations }),
);

// Registered fake driver managed HTTP admission and MCP call verification without closed-list IDs.
{
  const fakeBox = fs.realpathSync(makeSandbox('promptobus-harness-'));
  const fakeRepo = path.join(fakeBox, 'demo', 'app');
  mkdirSync(fakeRepo, { recursive: true });
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['commit', '--allow-empty', '-qm', 'seed'],
  ]) {
    const res = spawnSync('git', ['-C', fakeRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
    });
    if (res.status !== 0) throw new Error(res.stderr);
  }
  writeHostConfig(fakeBox, {
    tools: ['fake-http'],
    pipeline: { owner: { name: 'worker', kind: 'edits-tree' }, gates: [] },
  });
  const fakeHome = path.join(fakeBox, '.promptobus');
  const fakeServiceHome = makeSockDir('pb-http-order-').dir;
  const fakeEnv = {
    ...process.env,
    PROMPTOBUS_HOME: fakeHome,
    PROMPTOBUS_SERVICE_HOME: fakeServiceHome,
    PROMPTOBUS_WARDEN: 'off',
  };
  const fakeHost = createStandaloneHost({ cwd: fakeBox, binPath, version });
  const fakePaths = servicePaths(fakeHost, fakeEnv);
  const fakeStore = path.join(fakeBox, 'fake-native-store');
  mkdirSync(fakeStore, { mode: 0o700 });
  const fakeCounts = { prepare: 0, spawn: 0 };
  const fakeLive = new Set();
  const fakeDriver = {
    ...claudeDriver,
    id: 'fake-http',
    capabilities: { ...claudeDriver.capabilities, managedHttp: true, launchReservation: false },
    options: {
      ...claudeDriver.options,
      tool: 'node',
      readsVersion: false,
      identityVar: 'FAKE_HTTP_SESSION_ID',
      mcpIdentity: { recordVar: 'PROMPTOBUS_FAKE_HTTP_SESSION', idField: 'sessionId' },
      nativeBindingField: 'sessionId',
      managedSessionRecordVar: null,
      managedHeadersHelper: false,
      standaloneRoot: false,
      managedBindingMode: 'api',
    },
    managedHttpServer: ({ url, tokenVariable }) => ({
      type: 'http',
      url,
      headers: { Authorization: `Bearer ${'${' + tokenVariable + '}'}` },
    }),
    verifyManagedToolCall: (nativeId, params) => {
      const meta = params?._meta;
      if (!meta || typeof meta !== 'object' || meta.sessionId !== nativeId) {
        return 'Fake driver tool call requires the bound native sessionId in params._meta.sessionId';
      }
      return null;
    },
    verifyManagedNativeAdmission: ({ record, nativeId, nativeStore, process: proc }) => {
      const evidence = record.nativeAdmissionEvidence;
      if (
        !nativeStore ||
        !proc ||
        !evidence ||
        typeof evidence !== 'object' ||
        evidence.kind !== 'fake-http-api' ||
        evidence.nativeStore !== nativeStore ||
        evidence.nativeId !== nativeId ||
        JSON.stringify(evidence.process) !== JSON.stringify(proc)
      ) {
        throw new Error('Fake driver requires owned nativeAdmissionEvidence');
      }
    },
    isFreshManagedNativeAdmission: ({ record, nativeStore, process: proc }) =>
      nativeStore !== null &&
      proc !== null &&
      record.nativeAdmissionEvidence?.kind === 'fake-http-api' &&
      record.nativeAdmissionEvidence?.method === 'session/create',
    inspect: (refName) => ({
      state: fakeLive.has(refName) ? 'alive' : 'gone',
      busy: false,
      stall: null,
      id: refName,
    }),
    prepare: (ctx) => {
      fakeCounts.prepare += 1;
      const mcpConfig = { mcpServers: { ...ctx.mcp.servers } };
      return {
        argv: ['--fake-http'],
        mcpConfig,
        settings: {},
        mcpConfigPath: ctx.mcpConfigPath,
        files: [{ path: ctx.mcpConfigPath, text: JSON.stringify(mcpConfig, null, 2), secret: false }],
      };
    },
    replaceMcpServers: (launch, servers) => {
      const next = { ...launch.mcpConfig, mcpServers: { ...launch.mcpConfig.mcpServers, ...servers } };
      launch.mcpConfig = next;
      const entry = launch.files.find((f) => f.path === launch.mcpConfigPath);
      if (entry) entry.text = JSON.stringify(next, null, 2);
    },
    spawn: async (launch, runtime) => {
      fakeCounts.spawn += 1;
      const recordPath = participantSessionPath(runtime.home, runtime.task, runtime.address);
      const nativeId = `fake-native-${randomUUID().slice(0, 8)}`;
      const proc = requireProcess();
      mkdirSync(path.dirname(recordPath), { recursive: true });
      writeJsonAtomic(
        recordPath,
        {
          home: runtime.home,
          task: runtime.task,
          address: runtime.address,
          ref: runtime.ref,
          launchId: launch.service.launchId,
          sessionId: null,
        },
        { mode: 0o600 },
      );
      await launch.service.beforeStart(recordPath);
      const admission = { harness: 'fake-http', nativeStore: fakeStore, nativeId, process: proc };
      writeJsonAtomic(
        recordPath,
        {
          home: runtime.home,
          task: runtime.task,
          address: runtime.address,
          ref: runtime.ref,
          launchId: launch.service.launchId,
          sessionId: nativeId,
          nativeAdmission: admission,
          nativeAdmissionEvidence: {
            kind: 'fake-http-api',
            method: 'session/create',
            nativeStore: fakeStore,
            nativeId,
            process: proc,
          },
        },
        { mode: 0o600 },
      );
      fakeLive.add(runtime.ref);
      runtime.persist(runtime.ref, 'alive', nativeId);
      await launch.service.realize(nativeId);
      return { output: 'fake-http ok', session: runtime.ref, seen: { nativeId, recordPath } };
    },
  };
  REGISTRY.drivers['fake-http'] = fakeDriver;
  let fakeServiceError = null;
  let fakeServiceRun = null;
  const fakeLaunches = [];
  try {
    const createFakeHost = ({ cwd }) => createStandaloneHost({ cwd, binPath, version });
    fakeServiceRun = runWorkspaceService({ host: fakeHost, createHost: createFakeHost, env: fakeEnv }).catch((err) => {
      fakeServiceError = err;
    });
    const fakeEdge = Date.now() + 5000;
    while (!readDiscovery(fakePaths) && !fakeServiceError && Date.now() < fakeEdge) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (fakeServiceError) throw fakeServiceError;
    if (!readDiscovery(fakePaths)) throw new Error('Fake HTTP test service did not become ready');

    const fakeBrief = path.join(fakeBox, 'fake-brief.md');
    writeFileSync(fakeBrief, '# Fake HTTP brief\n');
    const refusedTask = 'fake-disabled-t20261105-000001';
    createTask(fakeHome, { id: refusedTask, title: 'disabled managedHttp', owner: 'fixture-owner' });
    const beforeTaskJson = readFileSync(taskFile(fakeHome, refusedTask), 'utf8');
    const beforeClients = existsSync(fakePaths.clients) ? readdirSync(fakePaths.clients).sort() : [];

    fakeDriver.capabilities.managedHttp = false;
    let disabledSpawnErr = null;
    try {
      await spawnParticipant(fakeHost, {
        repo: 'demo/app',
        brief: fakeBrief,
        task: refusedTask,
        harness: 'fake-http',
        tool: { ok: true, bin: process.execPath, version: '1.0.0' },
      });
    } catch (err) {
      disabledSpawnErr = err;
    }
    let disabledRegisterErr = null;
    try {
      await registerServiceClient(
        fakeHost,
        {
          cwd: fakeBox,
          env: { ...fakeEnv, PROMPTOBUS_TASK: refusedTask, PROMPTOBUS_ROLE: 'orchestrator' },
          nativeBinding: { kind: 'fake-http', state: 'pending' },
        },
        { cwd: fakeBox, env: fakeEnv, pollEnv: fakeEnv },
      );
    } catch (err) {
      disabledRegisterErr = err;
    }
    const afterClients = existsSync(fakePaths.clients) ? readdirSync(fakePaths.clients).sort() : [];
    check(
      ': disabling managedHttp on a registered driver refuses spawn and registration with 0 writes and 0 spawns',
      disabledSpawnErr !== null &&
        /managedHttp/.test(disabledSpawnErr.message) &&
        disabledRegisterErr !== null &&
        /managedHttp/.test(disabledRegisterErr.message) &&
        fakeCounts.prepare === 0 &&
        fakeCounts.spawn === 0 &&
        readFileSync(taskFile(fakeHome, refusedTask), 'utf8') === beforeTaskJson &&
        JSON.stringify(afterClients) === JSON.stringify(beforeClients),
      JSON.stringify({
        disabledSpawnErr: disabledSpawnErr?.message,
        disabledRegisterErr: disabledRegisterErr?.message,
        fakeCounts,
      }),
    );
    fakeDriver.capabilities.managedHttp = true;

    const fakeTask = 'fake-http-t20261105-000002';
    createTask(fakeHome, { id: fakeTask, title: 'fake managed HTTP', owner: 'fixture-owner' });
    const fakeOwnerEnvFile = createOwnerEnvironment(fakeHost, fakeEnv);
    const fakeAddress = 'worker:fake-http-piece';
    const fakeRef = 'Fake HTTP Worker';
    upsertParticipant(
      fakeHome,
      fakeTask,
      participantRecord(fakeAddress, {
        harness: 'fake-http',
        mode: 'managed',
        sessionRef: fakeRef,
        sessionRecord: participantSessionPath(fakeHome, fakeTask, fakeAddress),
      }),
    );
    const fakeLaunch = fakeDriver.prepare({
      ref: fakeRef,
      role: 'worker',
      model: fakeDriver.options.defaultModel,
      mcp: {
        servers: { promptobus: { command: 'stdio-placeholder' } },
        home: fakeHome,
        task: fakeTask,
        address: fakeAddress,
      },
      prompt: 'fake prompt',
      cwd: fakeBox,
      home: fakeHome,
      task: fakeTask,
      address: fakeAddress,
      mcpConfigPath: path.join(fakeBox, 'fake-mcp.json'),
      settingsPath: path.join(fakeBox, 'fake-settings.json'),
      env: fakeEnv,
    });
    const finalizedFake = await finalizeManagedServiceLaunch(fakeHost, {
      launch: fakeLaunch,
      driver: fakeDriver,
      home: fakeHome,
      task: fakeTask,
      address: fakeAddress,
      ref: fakeRef,
      cwd: fakeBox,
      env: { ...fakeEnv, PROMPTOBUS_OWNER_ENV_FILE: fakeOwnerEnvFile },
      commonEnv: fakeEnv,
    });
    fakeLaunches.push(finalizedFake);
    const fakeServerUrl = fakeLaunch.mcpConfig.mcpServers.promptobus.url;
    const fakeAuth = `Bearer ${finalizedFake.env.PROMPTOBUS_CLIENT_TOKEN}`;
    const postFakeHttp = async (method, params, sessionHeader = null, id = 1) => {
      const headers = {
        authorization: fakeAuth,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionHeader ? { 'mcp-session-id': sessionHeader } : {}),
      };
      const res = await fetch(fakeServerUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
      });
      return {
        status: res.status,
        session: res.headers.get('mcp-session-id'),
        text: await res.text(),
      };
    };
    const fakeInit = await postFakeHttp('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fake-http-client', version: '1' },
    });
    await postFakeHttp('notifications/initialized', {}, fakeInit.session, null);
    const pendingCall = await postFakeHttp(
      'tools/call',
      { name: 'promptobus_task', arguments: {} },
      fakeInit.session,
      2,
    );
    check(
      ': fake driver managed HTTP tools/call returns 403 before native binding realization',
      fakeInit.status === 200 && pendingCall.status === 403,
      JSON.stringify({ fakeInit, pendingCall }),
    );

    const fakeSpawned = await fakeDriver.spawn(fakeLaunch, {
      tool: { bin: process.execPath },
      host: fakeHost,
      home: fakeHome,
      task: fakeTask,
      address: fakeAddress,
      cwd: fakeBox,
      env: finalizedFake.env,
      ref: fakeRef,
      role: 'worker',
      persist: (sessRef, _state, nativeId) => {
        upsertParticipant(
          fakeHome,
          fakeTask,
          participantRecord(fakeAddress, {
            harness: 'fake-http',
            mode: 'managed',
            sessionRef: sessRef,
            sessionId: nativeId,
            sessionRecord: participantSessionPath(fakeHome, fakeTask, fakeAddress),
          }),
        );
      },
    });
    const boundGrant = readPrivate(finalizedFake.service.credentialFile);
    const boundId = fakeSpawned.seen.nativeId;
    check(
      ': fake driver managed launch binds its native identity through driver admission contract',
      boundGrant.nativeBinding?.kind === 'fake-http' &&
        boundGrant.nativeBinding?.state === 'bound' &&
        boundGrant.nativeBinding?.sessionId === boundId,
      JSON.stringify(boundGrant.nativeBinding),
    );

    const fakeMcp = createMcpRequests({
      paths: fakePaths,
      host: fakeHost,
      runtime: runtimeIdentity(fakeHost),
      env: fakeEnv,
      createHost: createFakeHost,
      expectedHarness: bindServiceHarnessContext(fakeHost, fakeEnv, REGISTRY),
      warden: {
        observe: async (participants) =>
          Object.fromEntries(participants.map((p) => [p.metadata.address, fakeDriver.inspect(p.sessionRef)])),
      },
      requireProcessLifetime: async () => {},
      proveNativeBinding: (grant) =>
        requireManagedNativeBinding(fakePaths, grant, { host: fakeHost, env: grant.pollEnv }),
      finalizeStandaloneStartup: async () => {},
      isClosing: () => false,
    });
    const callFakeMcp = (method, params, session = null, id = 1) =>
      fakeMcp.handle({
        endpoint: 'bus',
        method: 'POST',
        headers: {
          authorization: fakeAuth,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        readBody: async () => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
      });

    const allowedCall = await callFakeMcp(
      'tools/call',
      { name: 'promptobus_task', arguments: {}, _meta: { sessionId: boundId } },
      fakeInit.session,
      3,
    );
    const spoofedCall = await callFakeMcp(
      'tools/call',
      { name: 'promptobus_task', arguments: {}, _meta: { sessionId: 'spoofed-native-id' } },
      fakeInit.session,
      4,
    );
    check(
      ': bound fake driver allows matching native identity and rejects spoofed identity with 403',
      allowedCall.status === 200 && !allowedCall.body?.result?.isError && spoofedCall.status === 403,
      JSON.stringify({ allowedCall, spoofedCall }),
    );

    // Second independent native binding on the same fake driver.
    const secondAddr = 'worker:fake-http-second';
    const secondRef = 'Fake HTTP Second';
    upsertParticipant(
      fakeHome,
      fakeTask,
      participantRecord(secondAddr, {
        harness: 'fake-http',
        mode: 'managed',
        sessionRef: secondRef,
        sessionRecord: participantSessionPath(fakeHome, fakeTask, secondAddr),
      }),
    );
    const secondLaunch = fakeDriver.prepare({
      ref: secondRef,
      role: 'worker',
      model: fakeDriver.options.defaultModel,
      mcp: {
        servers: { promptobus: { command: 'stdio-placeholder' } },
        home: fakeHome,
        task: fakeTask,
        address: secondAddr,
      },
      prompt: 'second prompt',
      cwd: fakeBox,
      home: fakeHome,
      task: fakeTask,
      address: secondAddr,
      mcpConfigPath: path.join(fakeBox, 'fake-mcp-2.json'),
      settingsPath: path.join(fakeBox, 'fake-settings-2.json'),
      env: fakeEnv,
    });
    const finalizedSecond = await finalizeManagedServiceLaunch(fakeHost, {
      launch: secondLaunch,
      driver: fakeDriver,
      home: fakeHome,
      task: fakeTask,
      address: secondAddr,
      ref: secondRef,
      cwd: fakeBox,
      env: { ...fakeEnv, PROMPTOBUS_OWNER_ENV_FILE: fakeOwnerEnvFile },
      commonEnv: fakeEnv,
    });
    fakeLaunches.push(finalizedSecond);
    const secondSpawned = await fakeDriver.spawn(secondLaunch, {
      tool: { bin: process.execPath },
      host: fakeHost,
      home: fakeHome,
      task: fakeTask,
      address: secondAddr,
      cwd: fakeBox,
      env: finalizedSecond.env,
      ref: secondRef,
      role: 'worker',
      persist: (sessRef, _state, nativeId) => {
        upsertParticipant(
          fakeHome,
          fakeTask,
          participantRecord(secondAddr, {
            harness: 'fake-http',
            mode: 'managed',
            sessionRef: sessRef,
            sessionId: nativeId,
            sessionRecord: participantSessionPath(fakeHome, fakeTask, secondAddr),
          }),
        );
      },
    });
    const secondId = secondSpawned.seen.nativeId;
    const secondAuth = `Bearer ${finalizedSecond.env.PROMPTOBUS_CLIENT_TOKEN}`;
    const callSecondMcp = (method, params, session = null, id = 1) =>
      fakeMcp.handle({
        endpoint: 'bus',
        method: 'POST',
        headers: {
          authorization: secondAuth,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        readBody: async () => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
      });
    const secondInit = await callSecondMcp('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fake-http-second', version: '1' },
    });
    await callSecondMcp('notifications/initialized', {}, secondInit.headers['mcp-session-id'], null);
    const crossBoundRefused = await callSecondMcp(
      'tools/call',
      { name: 'promptobus_task', arguments: {}, _meta: { sessionId: boundId } },
      secondInit.headers['mcp-session-id'],
      2,
    );
    const secondAllowed = await callSecondMcp(
      'tools/call',
      { name: 'promptobus_task', arguments: {}, _meta: { sessionId: secondId } },
      secondInit.headers['mcp-session-id'],
      3,
    );
    check(
      ': second fake binding rejects first binding identity (403) and succeeds with its own identity (200)',
      boundId !== secondId &&
        crossBoundRefused.status === 403 &&
        secondAllowed.status === 200 &&
        !secondAllowed.body?.result?.isError,
      JSON.stringify({ boundId, secondId, crossBoundRefused, secondAllowed }),
    );
  } finally {
    for (const launch of fakeLaunches) {
      try {
        await launch.service.revoke();
      } catch {
        /* ignore if already revoked */
      }
    }
    if (fakeServiceRun) {
      try {
        await serviceControl(fakePaths, { operation: 'stop', runtime: runtimeIdentity(fakeHost) });
      } catch {
        /* ignore if already stopped */
      }
      await fakeServiceRun;
    }
    delete REGISTRY.drivers['fake-http'];
    rmSync(fakeServiceHome, { recursive: true, force: true });
  }
}
