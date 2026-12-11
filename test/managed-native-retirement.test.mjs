import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { persistReviewerSession } from '../lib/native-lifecycle.js';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createStandaloneHost } from '../dist/host-index.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import {
  readSession as readCursor,
  readTmuxSessions,
  sessionFile as cursorFile,
  dropSession as dropCursor,
} from '../lib/cursor-persist.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import { reapHolder } from '../lib/opencode-session.js';
import { serviceControl } from '../lib/service-client.js';
import {
  processState,
  readDiscovery,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
} from '../lib/service-state.js';
import {
  createOwnerEnvironment,
  finalizeManagedServiceLaunch,
  revokeFailedManagedLaunch,
} from '../lib/service-launch.js';
import {
  createTask,
  participantOf,
  participantRecord,
  participantSessionPath,
  readTask,
  retainedReviewerCheckpoints,
  senderFor,
  sendMessage,
  stampSnapshot,
  upsertParticipant,
  withTaskLock,
  writeJsonAtomic,
} from '../lib/store.js';
import { installHarness, planParticipant } from './harness-cursor.mjs';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const reviewersOnly = process.argv.includes('--reviewer-failures-only');
const root = realpathSync(makeSandbox('pb-native-retirement-'));
writeHostConfig(root, { tools: ['cursor', 'opencode'] });
const host = createStandaloneHost({ cwd: root }),
  home = host.promptobusHome(),
  task = 'retirement-t20261101-000001';
createTask(home, { id: task, title: 'Owned native retirement races' });
const priorOpenCode = process.env.PROMPTOBUS_OPENCODE_HOME;
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(root, 'opencode-registry');
const serviceHome = makeServiceTestDirectory('pb-retirement-');
const serviceEnv = {
  ...process.env,
  PROMPTOBUS_HOME: home,
  PROMPTOBUS_SERVICE_HOME: serviceHome,
  PROMPTOBUS_WARDEN: 'off',
  PROMPTOBUS_SERVICE_IDLE_MS: '60000',
};
for (const key of Object.keys(serviceEnv))
  if (/^PROMPTOBUS_(CLIENT_|ROOT_|OWNER_ENV_FILE$|ROLE$|TASK$|.*_SESSION$)/.test(key)) delete serviceEnv[key];
const serviceBin = path.resolve(import.meta.dirname, '../bin/promptobus.js');
const version = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')).version;
const serviceHost = createStandaloneHost({ cwd: root, binPath: serviceBin, version });
const paths = servicePaths(serviceHost, serviceEnv),
  launches = [],
  promptFailures = new Map();
async function stopRetirementService({ timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(serviceHost) });
    } catch (error) {
      if (
        !/^Shared service still has live clients or active work \[clients: 0, activeWork: true, pendingObservations: [1-9][0-9]*, requests: 1\]$/.test(
          error?.message ?? '',
        )
      )
        throw error;
      if (Date.now() >= deadline)
        throw new Error('Owned retirement observations did not settle before shutdown', { cause: error });
      const status = await serviceControl(paths, { operation: 'status' });
      if (status.clients || status.warden.tasks.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
function startService(env, preloads = []) {
  const child = cp.spawn(process.execPath, [...preloads, serviceBin, 'service', 'run'], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (bytes) => {
    stderr += bytes;
  });
  const service = {
    owner: child,
    running: new Promise((resolve) => child.once('close', resolve)),
    async ready() {
      const deadline = Date.now() + 5000;
      while (!readDiscovery(paths) && !service.error && child.exitCode === null && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      if (service.error) throw service.error;
      assert.equal(readDiscovery(paths)?.process.pid, child.pid, stderr);
      return createOwnerEnvironment(serviceHost, env);
    },
  };
  child.once('error', (error) => {
    service.error = error;
  });
  return service;
}
let service = startService(serviceEnv);
let { owner, running } = service;
let ownerEnvironment;
const registry = createHarnessRegistry({ harness: 'opencode' });
const body = `const{writeFileSync}=require('node:fs');writeFileSync(process.env.OPENCODE_DB,'SQLite format 3\\0',{mode:0o600});
console.log('server listening on http://127.0.0.1:32124');setInterval(()=>{},1000);`;
writeFileSync(path.join(root, 'serve'), body);
const spawn = cp.spawn,
  fetch = globalThis.fetch,
  kill = process.kill,
  children = [],
  onExit = new Map();
let apiSequence = 0,
  deleted = [],
  successorSignals = [],
  protectedProcess = null;
let mcpState = 'connected',
  promptsSent = 0;
const stat0 = fs.statSync,
  atRetirement = new Map();
fs.statSync = (file, ...args) => {
  const pending = atRetirement.get(file);
  if (pending && processState(pending.process) === 'dead') {
    atRetirement.delete(file);
    pending.publish();
  }
  return stat0(file, ...args);
};
cp.spawn = (...args) => {
  const child = spawn(...args);
  let ownedNode = false;
  try {
    ownedNode = typeof args[0] === 'string' && realpathSync(args[0]) === realpathSync(process.execPath);
  } catch {
    ownedNode = false;
  }
  if (ownedNode && args[1]?.[0] === 'serve' && args[2]?.cwd === root) {
    children.push(child);
    child.once('spawn', () => {
      child.ownedIdentity = requireProcess(child.pid);
    });
    child.once('exit', () => onExit.get(child.pid)?.());
  }
  return child;
};
syncBuiltinESMExports();
process.kill = (pid, signal) => {
  if (protectedProcess && Math.abs(pid) === protectedProcess.pid && signal !== 0) successorSignals.push(signal);
  return kill(pid, signal);
};
globalThis.fetch = async (url, options) => {
  const route = new URL(url).pathname;
  if (options.method === 'POST' && route === '/api/session')
    return new Response(JSON.stringify({ data: { id: `owned-api-${++apiSequence}` } }), { status: 200 });
  if (route === '/api/mcp')
    return new Response(JSON.stringify({ data: [{ name: 'promptobus', status: { status: mcpState } }] }), {
      status: 200,
    });
  const prompt = route.match(/^\/api\/session\/([^/]+)\/prompt$/);
  if (options.method === 'POST' && prompt) promptsSent += 1;
  if (options.method === 'POST' && prompt && promptFailures.has(prompt[1])) await promptFailures.get(prompt[1])();
  if (options.method === 'DELETE') deleted.push(route);
  return new Response(JSON.stringify([]), { status: 200 });
};

function injectReviewFailure(plan, address, file, fault) {
  if (!fault) return null;
  sendMessage(home, task, { from: 'orchestrator', to: address, type: 'task', body: 'Inspect this snapshot' });
  const snapshot = { head: '1'.repeat(40), base: '2'.repeat(40), diffSha256: '3'.repeat(64) };
  stampSnapshot(home, task, address, { ...snapshot, at: new Date().toISOString(), clean: true, modifiedTracked: [] });
  const reserved = participantOf(readTask(home, task), address);
  const report = 'Complete finding committed before admission acknowledgement.\n';
  let published, checkpoint, recordBytes, successor;
  let markedStopped = false;
  plan.liveSeat = {
    staged() {},
    starting() {},
    stopped() {
      markedStopped = true;
    },
  };
  const pendingFile = path.join(root, `${reserved.sessionRef}.pending.json`);
  writeJsonAtomic(pendingFile, { nativeBinding: { state: 'pending' } }, { mode: 0o600 });
  plan.service = {
    ...plan.service,
    credentialFile: pendingFile,
    realize: async (id) => {
      assert.equal(published.full, id, 'driver must have returned from persist');
      assert.equal(senderFor(home, task, { session: id }), address);
      checkpoint = sendMessage(home, task, {
        from: address,
        to: 'orchestrator',
        session: id,
        type: 'artifact',
        body: 'Finding',
        artifact: { content: report, subject: { ...snapshot, assignmentAfterId: reserved.metadata.assignmentAfterId } },
      });
      recordBytes = readFileSync(file);
      if (fault === 'reassigned') {
        sendMessage(home, task, { from: 'orchestrator', to: address, type: 'task', body: 'Next assignment' });
        successor = participantOf(readTask(home, task), address);
      }
      if (fault !== 'ack') throw new Error('fixture: realization failed after persist');
    },
  };
  return {
    persist(name, state, full) {
      persistReviewerSession(home, task, reserved, name, state === 'dead', full);
      published = { name, full };
    },
    verify(error) {
      assert.ok(error instanceof AggregateError, error?.stack);
      assert.match(error.errors[0].message, fault === 'ack' ? /pending/ : /realization failed after persist/);
      assert.match(
        error.errors[1].message,
        successor ? /changed before binding rollback/ : /native creation\/admission is unresolved/,
      );
      assert.deepEqual(readFileSync(file), recordBytes, 'unknown native state must remain available');
      assert.equal(markedStopped, false, 'journal revocation is not native Stop');
      const current = participantOf(readTask(home, task), address);
      if (successor) {
        assert.deepEqual(current, successor);
        assert.equal(senderFor(home, task, { session: published.full }), address);
      } else {
        for (const session of [published.full, published.name, file])
          assert.throws(() => senderFor(home, task, { session }));
        assert.throws(() => persistReviewerSession(home, task, reserved, published.name, false, published.full));
      }
      assert.deepEqual(
        retainedReviewerCheckpoints(home, task, current).map((r) => [r.messageId, r.report]),
        [[checkpoint.message.id, report]],
      );
    },
  };
}

let sealedVersionTrace = false;
async function openCode(ref, fail = null, beforeAdmission = false, fault = null) {
  const role = fault ? 'reviewer' : 'worker',
    address = `${role}:${ref}`,
    launchId = `${ref}-launch`,
    file = participantSessionPath(home, task, address);
  upsertParticipant(
    home,
    task,
    participantRecord(address, {
      harness: 'opencode',
      mode: 'managed',
      sessionRef: ref,
      ...(fault ? { reviewLaunchId: launchId } : {}),
    }),
  );
  let revocation,
    revokes = 0;
  const plan = {
    launchId,
    argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
    files: [],
    cwd: root,
    env: { ...serviceEnv, XDG_DATA_HOME: root, OPENCODE_DB: path.join(root, `${ref}.db`) },
    prompt: 'fixture',
    mcpConfig: { mcp: {} },
    holder: { password: 'fixture' },
    permissionPollMs: 0,
  };
  await finalizeManagedServiceLaunch(serviceHost, {
    launch: plan,
    driver: opencodeDriver,
    home,
    task,
    address,
    ref,
    cwd: root,
    env: { ...serviceEnv, PROMPTOBUS_OWNER_ENV_FILE: ownerEnvironment },
    commonEnv: serviceEnv,
  });
  launches.push(plan.service);
  plan.service.mcpReady = () => true;
  const { realize, revoke } = plan.service;
  plan.service.realize = async (id) => {
    if (beforeAdmission) return fail(JSON.parse(readFileSync(file, 'utf8')));
    await realize(id);
    const grant = readPrivate(plan.service.credentialFile);
    if (
      grant?.nativeBinding?.state !== 'bound' ||
      grant.nativeBinding.kind !== 'opencode' ||
      grant.nativeBinding.sessionId !== id
    ) {
      throw new Error('Owned retirement fixture did not realize its exact native grant');
    }
    if (fail) promptFailures.set(id, () => fail(JSON.parse(readFileSync(file, 'utf8'))));
  };
  plan.service.revoke = () =>
    (revocation ??= (async () => {
      revokes += 1;
      await revoke();
    })());
  const injected = injectReviewFailure(plan, address, file, fault);
  let error;
  const checkTrace = !sealedVersionTrace;
  const hadSeal = Boolean(process.env.PROMPTOBUS_TEST_PATH_SEAL);
  const hadTrace = Boolean(process.env.PROMPTOBUS_EXEC_TRACE);
  const prevTrace = process.env.PROMPTOBUS_EXEC_TRACE;
  let localSeal, localTrace;
  let spawnEnv = serviceEnv;
  if (checkTrace && !hadTrace) {
    localTrace = path.join(root, 'local-exec-trace.log');
    process.env.PROMPTOBUS_EXEC_TRACE = localTrace;
    if (!hadSeal) {
      localSeal = path.join(root, 'local-seal');
      mkdirSync(localSeal, { recursive: true });
      symlinkSync(process.execPath, path.join(localSeal, 'node'));
      spawnEnv = { ...serviceEnv, PATH: `${localSeal}${path.delimiter}${serviceEnv.PATH ?? ''}` };
    }
  }
  try {
    await opencodeDriver.spawn(plan, {
      tool: { bin: 'node' },
      host: serviceHost,
      home,
      task,
      address,
      ref,
      role,
      cwd: root,
      env: spawnEnv,
      persist:
        injected?.persist ??
        ((_id, _state, full) => {
          const p = participantOf(readTask(home, task), address);
          upsertParticipant(home, task, { ...p, metadata: { ...p.metadata, sessionRecord: file, sessionId: full } });
        }),
    });
  } catch (caught) {
    error = caught;
  } finally {
    if (checkTrace && !hadTrace) {
      if (prevTrace === undefined) delete process.env.PROMPTOBUS_EXEC_TRACE;
      else process.env.PROMPTOBUS_EXEC_TRACE = prevTrace;
    }
  }
  if (checkTrace) {
    sealedVersionTrace = true;
    const seal = process.env.PROMPTOBUS_TEST_PATH_SEAL ?? localSeal;
    const traceFile = hadTrace ? prevTrace : localTrace;
    const launchNode = seal ? path.join(realpathSync(seal), 'node') : '';
    const trace = traceFile && existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '';
    const image = launchNode && existsSync(launchNode) ? realpathSync(launchNode) : '';
    assert.ok(
      Boolean(seal) &&
        lstatSync(launchNode).isSymbolicLink() &&
        image === realpathSync(process.execPath) &&
        launchNode !== image &&
        trace.split('\n').includes(`${launchNode}\t${launchNode}`),
      JSON.stringify({ seal, launchNode, image, traceFile, hit: trace.includes(launchNode) }),
    );
  }
  return {
    ref,
    address,
    file,
    plan,
    error,
    injected,
    get revokes() {
      return revokes;
    },
    record: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null,
  };
}

async function otherOpenCodeCases(t) {
  await t.test('MCP refusal revokes before prompting', async () => {
    mcpState = 'failed';
    const promptsBefore = promptsSent;
    try {
      const refused = await openCode('opencode-managed-mcp-refused');
      assert.ok(
        /managed MCP promptobus did not connect/.test(refused.error?.message) &&
          promptsSent === promptsBefore &&
          refused.revokes === 1 &&
          !existsSync(refused.plan.service.credentialFile),
        'managed MCP refusal prevents the first prompt and revokes the launch grant',
      );
    } finally {
      mcpState = 'connected';
    }
  });
  await t.test('Pre-admission failure retains the native holder and credentials', async () => {
    const unknownError = new Error('owned OpenCode realization refused before admission');
    let unknownRecord, unknownBytes, unknownRegistry, unknownParticipant;
    deleted = [];
    successorSignals = [];
    const unknown = await openCode(
      'opencode-before-admission',
      async (record) => {
        unknownRecord = record;
        protectedProcess = record.holderProcess;
        unknownBytes = readFileSync(participantSessionPath(home, task, record.address), 'utf8');
        unknownRegistry = readFileSync(registry.sessionFile(record.ref), 'utf8');
        unknownParticipant = JSON.stringify(participantOf(readTask(home, task), record.address));
        throw unknownError;
      },
      true,
    );
    let callerError;
    try {
      await revokeFailedManagedLaunch(unknown.plan, unknown.error);
    } catch (error) {
      callerError = error;
    }
    assert.ok(
      unknown.error instanceof AggregateError &&
        unknown.error.errors[0] === unknownError &&
        unknown.error.cause === unknownError &&
        /native creation\/admission is unresolved/.test(unknown.error.errors[1]?.message) &&
        callerError === unknown.error &&
        unknown.revokes === 1 &&
        readFileSync(unknown.file, 'utf8') === unknownBytes &&
        readFileSync(registry.sessionFile(unknown.ref), 'utf8') === unknownRegistry &&
        JSON.stringify(participantOf(readTask(home, task), unknown.address)) === unknownParticipant &&
        processState(unknownRecord.holderProcess) === 'alive' &&
        deleted.length === 0 &&
        successorSignals.length === 0,
      String(
        unknown.error?.stack ??
          'OpenCode pre-admission realization failure retains exact owned native state without API cleanup or holder signals',
      ),
    );
    protectedProcess = null;
  });
  for (const operation of ['startup', 'stop', 'sweep'])
    for (const replacement of [false, true]) {
      await t.test(`${operation} with ${replacement ? 'successor' : 'unchanged owner'}`, async () => {
        const name = `opencode-${operation}-${replacement ? 'replacement' : 'control'}`,
          original = new Error(`${name} first prompt refused after native admission`);
        const successor = replacement ? await openCode(`${name}-successor`) : null;
        if (successor?.error) throw successor.error;
        let snapshot, oldRecord;
        const arm = (record) => {
          oldRecord = record;
          if (!replacement) return;
          protectedProcess = successor.record.holderProcess;
          successorSignals = [];
          let published = false;
          const publish = () => {
            if (published) return;
            published = true;
            const next = {
              ...successor.record,
              ref: record.ref,
              home,
              task,
              address: record.address,
              launchId: `${name}-replacement-generation`,
              log: record.log,
            };
            withTaskLock(home, task, () => {
              writeJsonAtomic(participantSessionPath(home, task, record.address), next, { mode: 0o600 });
              registry.writeSession({
                ref: record.ref,
                recordPath: participantSessionPath(home, task, record.address),
                sessionId: next.sessionId,
                launchId: next.launchId,
                home,
                task,
                address: record.address,
              });
              upsertParticipant(
                home,
                task,
                participantRecord(record.address, {
                  harness: 'opencode',
                  mode: 'managed',
                  sessionRef: record.ref,
                  sessionId: next.sessionId,
                  sessionRecord: participantSessionPath(home, task, record.address),
                  replacementMarker: name,
                }),
              );
              snapshot = {
                record: readFileSync(participantSessionPath(home, task, record.address), 'utf8'),
                registry: readFileSync(registry.sessionFile(record.ref), 'utf8'),
                participant: JSON.stringify(participantOf(readTask(home, task), record.address)),
              };
            });
          };
          onExit.set(record.holderPid, publish);
          atRetirement.set(participantSessionPath(home, task, record.address), {
            process: record.holderProcess,
            publish,
          });
        };
        let current, failure, result, selected;
        deleted = [];
        if (operation === 'startup') {
          current = await openCode(name, async (record) => {
            arm(record);
            throw original;
          });
          failure = current.error;
        } else {
          current = await openCode(name);
          if (current.error) throw current.error;
          arm(current.record);
          selected = participantOf(readTask(home, task), current.address);
          try {
            result =
              operation === 'stop'
                ? await opencodeDriver.stop(name)
                : await opencodeDriver.sweepParticipant(selected, task);
          } catch (error) {
            failure = error;
          }
        }
        const operationDeletes = [...deleted];
        if (replacement) {
          assert.ok(
            !!snapshot &&
              existsSync(current.file) &&
              existsSync(registry.sessionFile(name)) &&
              readFileSync(current.file, 'utf8') === snapshot.record &&
              readFileSync(registry.sessionFile(name), 'utf8') === snapshot.registry &&
              JSON.stringify(participantOf(readTask(home, task), current.address)) === snapshot.participant &&
              processState(oldRecord.holderProcess) === 'dead' &&
              processState(successor.record.holderProcess) === 'alive' &&
              successorSignals.length === 0 &&
              !!failure,
            String(
              failure?.stack ??
                `${name}: actual old holder exit publishes the replacement before retirement, which retains exact primary/registry/pointer bytes`,
            ),
          );
          if (operation === 'startup') {
            let callerError;
            try {
              await revokeFailedManagedLaunch(current.plan, failure);
            } catch (error) {
              callerError = error;
            }
            assert.ok(
              failure instanceof AggregateError &&
                failure.errors[0] === original &&
                failure.cause === original &&
                /changed ownership during native cleanup/.test(failure.errors[1]?.message) &&
                callerError === failure &&
                current.revokes === 1,
              String(
                failure?.stack ??
                  `${name}: caller preserves the native failure plus replacement-retirement refusal without another cleanup`,
              ),
            );
          }
          if (selected) {
            const beforeDeletes = deleted.length;
            let stale;
            try {
              await opencodeDriver.sweepParticipant(selected, task);
            } catch (error) {
              stale = error;
            }
            assert.ok(
              /changed its selected native identity/.test(stale?.message ?? '') &&
                deleted.length === beforeDeletes &&
                processState(successor.record.holderProcess) === 'alive' &&
                existsSync(current.file) &&
                readFileSync(current.file, 'utf8') === snapshot.record,
              `${name}: a stale selected participant cannot sweep the current replacement before snapshot capture`,
            );
          }
          protectedProcess = null;
          const stopped = await opencodeDriver.stop(successor.ref);
          assert.ok(
            stopped.ok && stopped.stopped,
            `${name}: fixture separately cleans its actual successor through its original owned seat`,
          );
          registry.dropSession(name);
          rmSync(current.file, { force: true });
          rmSync(`${current.file}.holder.log`, { force: true });
        } else {
          assert.ok(
            !existsSync(current.file) &&
              !existsSync(registry.sessionFile(name)) &&
              processState(oldRecord.holderProcess) === 'dead' &&
              (operation === 'startup'
                ? failure === original && current.revokes === 1
                : operation === 'stop'
                  ? result?.ok && result.stopped
                  : result?.swept === 1),
            String(
              failure?.stack ??
                `${name}: confirmed native cleanup retires unchanged owned records instead of refusing every cleanup`,
            ),
          );
        }
        assert.ok(
          operation === 'startup'
            ? !operationDeletes.length
            : operationDeletes.length === 1 && operationDeletes[0] === `/api/session/${oldRecord.sessionId}`,
          JSON.stringify(operationDeletes),
        );
        onExit.delete(oldRecord.holderPid);
        atRetirement.delete(current.file);
      });
    }
  await t.test('Empty retirement rechecks the owner under lock', async () => {
    const successor = await openCode('empty-stop-successor');
    if (successor.error) throw successor.error;
    const ref = 'empty-stop-old-entry',
      missing = path.join(root, 'old-missing-record.json');
    registry.writeSession({
      ref,
      home,
      task,
      address: 'worker:empty-old',
      recordPath: missing,
      sessionId: 'old-known-api-id',
    });
    const stat = fs.statSync;
    let published = false,
      expected,
      failure;
    fs.statSync = (file, ...args) => {
      if (!published && file === registry.sessionFile(ref)) {
        published = true;
        registry.writeSession({ ...registry.readSession(successor.ref), ref });
        expected = readFileSync(registry.sessionFile(ref), 'utf8');
      }
      return stat(file, ...args);
    };
    syncBuiltinESMExports();
    const beforeDeletes = deleted.length;
    try {
      await opencodeDriver.stop(ref);
    } catch (error) {
      failure = error;
    } finally {
      fs.statSync = stat;
      syncBuiltinESMExports();
    }
    assert.ok(
      published &&
        /changed before empty retirement/.test(failure?.message ?? '') &&
        existsSync(registry.sessionFile(ref)) &&
        readFileSync(registry.sessionFile(ref), 'utf8') === expected &&
        deleted.length === beforeDeletes &&
        processState(successor.record.holderProcess) === 'alive',
      String(
        failure?.stack ??
          'OpenCode empty-record Stop cannot drop an actual successor entry published between its initial read and lock snapshot',
      ),
    );
    registry.dropSession(ref);
    const stopped = await opencodeDriver.stop(successor.ref);
    assert.ok(
      stopped.ok && stopped.stopped,
      'empty-record replacement fixture separately cleans its original actual owned successor',
    );
  });
}

try {
  ownerEnvironment = await service.ready();
  for (const fault of ['realize', 'ack', 'reassigned']) {
    await test(`OpenCode retains reviewer holder after ${fault}`, async () => {
      const failed = await openCode(`oc-review-${fault}`, null, false, fault);
      failed.injected.verify(failed.error);
      assert.ok(
        failed.revokes === 1 && processState(failed.record.holderProcess) === 'alive',
        `OpenCode reviewer ${fault}: catch retains live holder independently of sender authority`,
      );
      if (fault === 'realize') {
        const driver = JSON.stringify(new URL('../lib/driver-opencode.js', import.meta.url).href);
        const stop = cp.spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
        import { opencodeDriver } from ${driver};
        globalThis.fetch = async () => new Response(null, { status: 204 });
        process.exitCode = (await opencodeDriver.stop(process.argv[1])).stopped ? 0 : 1;
      `,
            failed.ref,
          ],
          { cwd: root, encoding: 'utf8', timeout: 15_000 },
        );
        assert.ok(
          stop.status === 0 && !existsSync(failed.file) && !existsSync(`${failed.file}.mcp-binding-released`),
          stop.stderr,
        );
      } else await opencodeDriver.stop(failed.ref);
    });
  }
  if (!reviewersOnly) await test('OpenCode retirement validates ownership through replacement', otherOpenCodeCases);
} finally {
  cp.spawn = spawn;
  globalThis.fetch = fetch;
  process.kill = kill;
  fs.statSync = stat0;
  atRetirement.clear();
  syncBuiltinESMExports();
  for (const child of children)
    if (child.ownedIdentity && processState(child.ownedIdentity) === 'alive')
      await reapHolder(child.pid, { identity: child.ownedIdentity });
  for (const launch of launches) if (existsSync(launch.credentialFile)) await launch.revoke();
  if (owner.exitCode === null && owner.signalCode === null) {
    if (!service.error && readDiscovery(paths)?.process.pid === owner.pid) await stopRetirementService();
    else owner.kill('SIGTERM');
  }
  await running;
  rmSync(serviceHome, { recursive: true, force: true });
  if (priorOpenCode === undefined) delete process.env.PROMPTOBUS_OPENCODE_HOME;
  else process.env.PROMPTOBUS_OPENCODE_HOME = priorOpenCode;
}
if (service.error) throw service.error;

const bin = path.join(root, 'bin'),
  harness = await installHarness({ binDir: bin });
const hook = path.join(root, 'native-start.mjs'),
  fault = path.join(root, 'cursor-retirement-packet.json');
const tornBarrier = path.join(root, 'cursor-torn-barrier.json');
const priorConfig = process.env.CURSOR_CONFIG_DIR;
process.env.CURSOR_CONFIG_DIR = path.join(root, 'cursor-native');
mkdirSync(process.env.CURSOR_CONFIG_DIR, { mode: 0o700 });
symlinkSync(realpathSync(process.execPath), path.join(bin, 'node'));
writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
writeFileSync(
  path.join(bin, 'cursor-agent'),
  '#!/bin/bash\nSCRIPT_DIR="${0%/*}"\nNODE_BIN="$SCRIPT_DIR/node"\nexec -a "$0" "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n',
  { mode: 0o755 },
);
writeFileSync(
  hook,
  `import {readFileSync,realpathSync} from 'node:fs';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
import {bindManagedNativeStart} from ${JSON.stringify(path.join(import.meta.dirname, '../lib/drivers.js'))};
import{recordVersion}from${JSON.stringify(path.join(import.meta.dirname, '../lib/service-state.js'))};
import{observeRootProcess,processExecutable,processParent,isSupportedPosixShell}from${JSON.stringify(path.join(import.meta.dirname, '../lib/root-process.js'))};
const event=JSON.parse(readFileSync(0,'utf8'));
if(event.hook_event_name==='sessionStart'){const file=process.env.PROMPTOBUS_CURSOR_SESSION,record=JSON.parse(readFileSync(file,'utf8'));
const version=recordVersion(file),executable=record.nativeCommand.executable;let native=await observeRootProcess(process.ppid);
if(native&&await isSupportedPosixShell(native)){const parent=await processParent(native.pid);native=parent?await observeRootProcess(parent):null;}
if(!native||await processExecutable(native)!==executable.file)throw new Error('Owned Cursor hook has no matching native runtime');
const barrier=fs.existsSync(${JSON.stringify(tornBarrier)})?JSON.parse(readFileSync(${JSON.stringify(tornBarrier)},'utf8')):null;
if(barrier?.record===file){const rename=fs.renameSync;fs.renameSync=function(from,to,...rest){
const result=rename.call(this,from,to,...rest);
if(to===barrier.record&&!fs.existsSync(barrier.entered)){fs.writeFileSync(barrier.entered,'pending hook observation held under the task lock');
const edge=Date.now()+15000;while(!fs.existsSync(barrier.release)&&Date.now()<edge)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
return result;};syncBuiltinESMExports();}
bindManagedNativeStart({harness:'cursor',home:record.home,task:record.task,address:record.address,ref:record.ref,
record:file,launchId:record.launchId,nativeId:event.conversation_id,transcript:event.transcript_path,nativeProcessEvidence:{version,process:native,executable}});
if(barrier?.record===file)fs.writeFileSync(barrier.finished,'pending hook observation published');}
`,
);
writeFileSync(
  path.join(bin, 'index.js'),
  `import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {agentMain} from ${JSON.stringify(path.join(import.meta.dirname, 'harness-cursor.mjs'))};
import {writeSession} from ${JSON.stringify(path.join(import.meta.dirname, '../lib/cursor-persist.js'))};
import {withTaskLock,upsertParticipant,participantRecord,participantOf,readTask} from ${JSON.stringify(path.join(import.meta.dirname, '../lib/store.js'))};
const argv=process.argv.slice(2);
await agentMain(argv, { ...process.env, PROMPTOBUS_E2E_CURSOR_BUNDLED: ${JSON.stringify(harness.home)} });
if(argv[0]==='persist'&&argv[1]==='stop'&&existsSync(${JSON.stringify(fault)})){
const p=JSON.parse(readFileSync(${JSON.stringify(fault)},'utf8'));
if(argv[2]===p.oldName){withTaskLock(p.home,p.task,()=>{
writeSession(p.record);upsertParticipant(p.home,p.task,participantRecord(p.address,p.metadata));
writeFileSync(p.snapshot,JSON.stringify({record:readFileSync(p.file,'utf8'),participant:JSON.stringify(participantOf(readTask(p.home,p.task),p.address))}));});}}
`,
);

const cursorServiceEnv = {
  ...serviceEnv,
  ...process.env,
  PROMPTOBUS_HOME: home,
  PROMPTOBUS_SERVICE_HOME: serviceHome,
  PROMPTOBUS_WARDEN: 'off',
};
const drain = Object.fromEntries(
  ['hold', 'entered', 'release', 'releaseOnRefusal', 'trace'].map((name) => [
    name,
    path.join(root, `retirement-drain.${name}`),
  ]),
);
const drainLoader = path.join(root, 'retirement-drain.mjs');
writeFileSync(
  drainLoader,
  `import {Worker,isMainThread} from 'node:worker_threads';import {Server} from 'node:http';
import {existsSync,writeFileSync,appendFileSync} from 'node:fs';
if(isMainThread){const files=${JSON.stringify(drain)},emitWorker=Worker.prototype.emit,emitServer=Server.prototype.emit;
const trace=value=>appendFileSync(files.trace,JSON.stringify({at:Date.now(),pid:process.pid,...value})+'\\n');let held=false;
trace({kind:'service-start',argv:[process.execPath,...process.execArgv,...process.argv.slice(1)],cwd:process.cwd(),env:process.env});
Worker.prototype.emit=function(event,...args){
if(event==='message'&&args[0]?.kind==='observed'&&existsSync(files.hold)&&!held){held=true;
writeFileSync(files.entered,'owned observation held');trace({kind:'observation-held',id:args[0].id});
const timer=setInterval(()=>{if(!existsSync(files.release))return;clearInterval(timer);trace({kind:'observation-released',id:args[0].id});emitWorker.call(this,event,...args);},5);return true;}
return emitWorker.call(this,event,...args);};
Server.prototype.emit=function(event,...args){if(event==='request'){const[request,response]=args;let body='',operation;
request.on('data',bytes=>{body+=bytes;});request.once('end',()=>{try{operation=JSON.parse(body).operation;}catch{}});
response.once('finish',()=>{if(operation==='stop'){trace({kind:'stop-response',status:response.statusCode});
if(response.statusCode===409&&existsSync(files.releaseOnRefusal))writeFileSync(files.release,'released by actual refused stop');}});}
return emitServer.call(this,event,...args);};}
`,
);
service = startService(cursorServiceEnv, ['--import', drainLoader]);
({ owner, running } = service);
async function tornCursor(ref, replace) {
  const files = Object.fromEntries(
    ['entered', 'release', 'finished'].map((name) => [name, path.join(root, `${ref}.${name}`)]),
  );
  const taskJson = path.join(home, 'tasks', task, 'task.json'),
    taskLock = path.join(home, 'tasks', task, '.lock');
  writeFileSync(tornBarrier, JSON.stringify({ record: cursorFile(ref), taskJson, ...files }));
  const stages = [],
    read = fs.readFileSync,
    mkdir = fs.mkdirSync;
  let snapshotAfterPublication = false,
    replaced = null,
    replacing = false;
  fs.readFileSync = function (file, ...rest) {
    const value = read.call(this, file, ...rest);
    if (file === taskJson && existsSync(files.entered) && !existsSync(files.release)) {
      stages.push('unlocked snapshot read');
      writeFileSync(files.release, 'released by an unlocked snapshot');
    } else if (file === taskJson && existsSync(files.release)) snapshotAfterPublication = true;
    return value;
  };
  fs.mkdirSync = function (file, ...rest) {
    if (file !== taskLock || replacing) return mkdir.call(this, file, ...rest);
    if (replace && !replaced && snapshotAfterPublication) {
      replacing = true;
      try {
        const current = participantOf(readTask(home, task), `worker:${ref}`);
        replaced = {
          original: current,
          replacement: { ...current, metadata: { ...current.metadata, nativeLaunchId: `${ref}-replacement` } },
        };
        upsertParticipant(home, task, replaced.replacement);
      } finally {
        replacing = false;
      }
    }
    try {
      return mkdir.call(this, file, ...rest);
    } catch (error) {
      if (error?.code === 'EEXIST' && existsSync(files.entered) && !existsSync(files.release)) {
        stages.push('contended task lock');
        writeFileSync(files.release, 'released by the contended task lock');
      }
      throw error;
    }
  };
  syncBuiltinESMExports();
  try {
    const result = await cursor(ref);
    return { ...result, stages, replaced, entered: existsSync(files.entered), finished: existsSync(files.finished) };
  } finally {
    fs.readFileSync = read;
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
    rmSync(tornBarrier, { force: true });
  }
}
async function cursor(ref, fail = null, fault = null) {
  const role = fault ? 'reviewer' : 'worker',
    address = `${role}:${ref}`,
    file = cursorFile(ref),
    launchId = `${ref}-launch`;
  upsertParticipant(
    home,
    task,
    participantRecord(address, {
      harness: 'cursor',
      mode: 'managed',
      sessionRef: ref,
      ...(fault ? { reviewLaunchId: launchId } : {}),
    }),
  );
  planParticipant(harness.home, address, { turns: [{ hang: true }] });
  const plan = cursorDriver.prepare({
    ref,
    role,
    settingsPath: path.join(root, `${ref}.settings.json`),
    model: cursorDriver.options.defaultModel,
    root,
    cwd: root,
    home,
    task,
    address,
    prompt: 'fixture',
    env: process.env,
    skillsRoot: null,
    mcp: { servers: {}, home, task, address },
    guardCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`,
  });
  plan.launchId = launchId;
  await finalizeManagedServiceLaunch(serviceHost, {
    launch: plan,
    driver: cursorDriver,
    home,
    task,
    address,
    ref,
    cwd: root,
    env: { ...cursorServiceEnv, PROMPTOBUS_OWNER_ENV_FILE: ownerEnvironment },
    commonEnv: cursorServiceEnv,
  });
  launches.push(plan.service);
  const { realize, revoke } = plan.service;
  let revocation,
    revokes = 0,
    native,
    bytesAtRealize;
  plan.service.realize = async (id) => {
    await realize(id);
    const client = readPrivate(plan.service.credentialFile);
    if (
      client?.nativeBinding?.state !== 'bound' ||
      client.nativeBinding.kind !== 'cursor' ||
      client.nativeBinding.sessionId !== id
    ) {
      throw new Error('Owned Cursor fixture did not realize its exact native grant');
    }
    native = readCursor(ref);
    bytesAtRealize = readFileSync(file, 'utf8');
    if (fail) await fail(native);
  };
  plan.service.revoke = () =>
    (revocation ??= (async () => {
      revokes += 1;
      await revoke();
    })());
  for (const file of plan.files) {
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.text);
  }
  const injected = injectReviewFailure(plan, address, file, fault);
  let error;
  try {
    await cursorDriver.spawn(plan, {
      tool: { bin: path.join(bin, 'cursor-agent') },
      host: serviceHost,
      home,
      task,
      address,
      ref,
      role,
      cwd: root,
      env: injected ? plan.env : process.env,
      persist:
        injected?.persist ??
        ((_name, _state, full) => {
          const p = participantOf(readTask(home, task), address);
          upsertParticipant(home, task, { ...p, metadata: { ...p.metadata, sessionRecord: file, sessionId: full } });
        }),
    });
  } catch (caught) {
    error = caught;
  }
  return {
    ref,
    address,
    file,
    plan,
    error,
    injected,
    native,
    bytesAtRealize,
    get revokes() {
      return revokes;
    },
  };
}
async function otherCursorCases(t) {
  await t.test('Lost realization response retains native state', async () => {
    const original = new Error('Cursor realize response failed after its owner commit');
    const unknown = await cursor('cursor-uncertain-realize', async () => {
      throw original;
    });
    let callerError;
    try {
      await revokeFailedManagedLaunch(unknown.plan, unknown.error);
    } catch (error) {
      callerError = error;
    }
    assert.ok(
      unknown.error instanceof AggregateError &&
        unknown.error.errors[0] === original &&
        unknown.error.cause === original &&
        /native creation\/admission is unresolved/.test(unknown.error.errors[1]?.message) &&
        callerError === unknown.error &&
        unknown.revokes === 1 &&
        readFileSync(unknown.file, 'utf8') === unknown.bytesAtRealize &&
        readTmuxSessions().sessions.some((session) => session.name === unknown.native.sessionName),
      String(
        unknown.error?.stack ??
          'Cursor realize-response failure retains exact native state and never treats the committed callback as confirmed admission',
      ),
    );
    const unknownStopped = await cursorDriver.stop(unknown.ref);
    assert.ok(unknownStopped.ok && unknownStopped.stopped, unknownStopped.note);
  });
  await t.test('Contended publication waits for the task lock', async () => {
    const torn = await tornCursor('cursor-torn-snapshot', false);
    const tornParticipant = participantOf(readTask(home, task), torn.address),
      tornRecord = readCursor(torn.ref);
    assert.ok(
      !torn.error &&
        torn.entered &&
        torn.finished &&
        JSON.stringify(torn.stages) === '["contended task lock"]' &&
        tornParticipant?.metadata.sessionId === tornRecord?.chatId &&
        !!tornRecord?.nativeAdmission,
      JSON.stringify({
        stages: torn.stages,
        entered: torn.entered,
        finished: torn.finished,
        error: torn.error?.message,
      }),
    );
    const tornStopped = await cursorDriver.stop(torn.ref);
    assert.ok(tornStopped.ok && tornStopped.stopped, tornStopped.note);
  });
  await t.test('Contended publication rejects successor ownership', async () => {
    const replacedTorn = await tornCursor('cursor-torn-replaced', true);
    assert.ok(
      !!replacedTorn.replaced &&
        /changed its exact owner generation/.test(replacedTorn.error?.message ?? '') &&
        !readCursor(replacedTorn.ref)?.nativeAdmission &&
        participantOf(readTask(home, task), replacedTorn.address)?.metadata.nativeLaunchId ===
          `${replacedTorn.ref}-replacement`,
      JSON.stringify({
        stages: replacedTorn.stages,
        replaced: !!replacedTorn.replaced,
        error: replacedTorn.error?.message,
      }),
    );
    if (replacedTorn.replaced) upsertParticipant(home, task, replacedTorn.replaced.original);
    const replacedStopped = await cursorDriver.stop(replacedTorn.ref);
    assert.ok(!replacedStopped.ok && !readCursor(replacedTorn.ref).sessionName, replacedStopped.note);
    const start = readCursor(replacedTorn.ref).nativeStartEvidence;
    const created = readTmuxSessions().sessions.find(
      (s) => s.chatId === start.nativeId && s.panePid === start.process.pid,
    );
    assert.ok(created && processState(start.process) === 'alive');
    const cleanup = cp.spawnSync(path.join(bin, 'cursor-agent'), ['persist', 'stop', created.name]);
    assert.ok(
      cleanup.status === 0 && !readTmuxSessions().sessions.some((s) => s.name === created.name),
      'the isolated harness stops the session recorded by its own creator',
    );
  });
  for (const replacement of [false, true]) {
    await t.test(`Cursor Stop with ${replacement ? 'successor' : 'unchanged owner'}`, async () => {
      const ref = `cursor-${replacement ? 'replacement' : 'control'}`;
      const successor = replacement ? await cursor(`${ref}-successor`) : null;
      if (successor?.error) throw successor.error;
      const current = await cursor(ref);
      if (current.error) throw current.error;
      const snapshotFile = path.join(root, `${ref}.snapshot.json`);
      if (replacement)
        writeFileSync(
          fault,
          JSON.stringify({
            oldName: current.native.sessionName,
            home,
            task,
            address: current.address,
            file: cursorFile(ref),
            snapshot: snapshotFile,
            record: {
              ...successor.native,
              ref,
              home,
              task,
              address: current.address,
              launchId: `${ref}-replacement-generation`,
            },
            metadata: {
              harness: 'cursor',
              mode: 'managed',
              sessionRef: ref,
              sessionId: successor.native.chatId,
              sessionRecord: cursorFile(ref),
              replacementMarker: ref,
            },
          }),
        );
      const stopped = await cursorDriver.stop(ref);
      if (replacement) {
        const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
        assert.ok(
          !stopped.ok &&
            !stopped.stopped &&
            /registry revision changed during Stop/.test(stopped.note) &&
            readFileSync(current.file, 'utf8') === snapshot.record &&
            JSON.stringify(participantOf(readTask(home, task), current.address)) === snapshot.participant &&
            !readTmuxSessions().sessions.some((session) => session.name === current.native.sessionName) &&
            readTmuxSessions().sessions.some((session) => session.name === successor.native.sessionName),
          stopped.note,
        );
        rmSync(fault, { force: true });
        writeFileSync(drain.hold, 'hold the next actual observation before fixture shutdown');
        const deadline = Date.now() + 5000;
        let pendingStatus;
        while (!existsSync(drain.entered) && Date.now() < deadline) {
          pendingStatus = await serviceControl(paths, { operation: 'status' });
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        pendingStatus = await serviceControl(paths, { operation: 'status' });
        assert.ok(existsSync(drain.entered) && pendingStatus.warden.observations === 1, JSON.stringify(pendingStatus));
        let liveRefusal;
        try {
          await stopRetirementService({ timeoutMs: 100 });
        } catch (error) {
          liveRefusal = error;
        }
        assert.ok(
          /^Shared service still has live clients or active work \[clients: [1-9][0-9]*,/.test(
            liveRefusal?.message ?? '',
          ),
          String(liveRefusal?.stack ?? 'retirement fixture keeps live-client shutdown rejection intact'),
        );
        const successorStopped = await cursorDriver.stop(successor.ref);
        assert.ok(successorStopped.ok && successorStopped.stopped, successorStopped.note);
        dropCursor(ref);
      } else
        assert.ok(
          stopped.ok &&
            stopped.stopped &&
            !existsSync(current.file) &&
            !readTmuxSessions().sessions.some((session) => session.name === current.native.sessionName),
          stopped.note,
        );
    });
  }
}

try {
  ownerEnvironment = await service.ready();
  for (const fault of ['realize', 'ack', 'reassigned']) {
    await test(`Cursor retains reviewer pane after ${fault}`, async () => {
      const failed = await cursor(`cursor-review-${fault}`, null, fault);
      try {
        failed.injected.verify(failed.error);
        assert.ok(
          failed.revokes === 1 &&
            readTmuxSessions().sessions.some((session) => session.name === readCursor(failed.ref).sessionName),
          `Cursor reviewer ${fault}: catch retains live pane independently of sender authority`,
        );
      } finally {
        await cursorDriver.stop(failed.ref);
      }
    });
  }
  if (!reviewersOnly) await test('Cursor retirement refuses torn and replaced records', otherCursorCases);
} finally {
  rmSync(fault, { force: true });
  for (const launch of launches) if (existsSync(launch.credentialFile)) await launch.revoke();
  if (owner.exitCode === null && owner.signalCode === null) {
    if (reviewersOnly && !service.error && readDiscovery(paths)?.process.pid === owner.pid)
      await stopRetirementService();
    else if (!service.error && readDiscovery(paths)?.process.pid === owner.pid) {
      await test('Owned observations must drain before service exit', async () => {
        try {
          const began = Date.now();
          let undrained;
          try {
            await stopRetirementService({ timeoutMs: 100 });
          } catch (error) {
            undrained = error;
          }
          assert.ok(
            /Owned retirement observations did not settle/.test(undrained?.message ?? '') &&
              Date.now() - began >= 100 &&
              undrained?.cause?.message.includes('pendingObservations: 1') &&
              (await serviceControl(paths, { operation: 'status' })).warden.observations === 1,
            String(
              undrained?.stack ??
                'retirement fixture preserves a bounded refusal while its owned observation never drains',
            ),
          );
          writeFileSync(drain.releaseOnRefusal, 'release only after the next actual refused Stop');
          await stopRetirementService();
        } catch (error) {
          writeFileSync(drain.release, 'owned failure cleanup');
          owner.kill('SIGTERM');
          throw error;
        }
      });
    } else owner.kill('SIGTERM');
  }
  await running;
  try {
    await test('retirement fixture confirms terminal service exit after releasing its owned observation', () => {
      const terminal = {
        at: Date.now(),
        pid: owner.pid,
        code: owner.exitCode,
        signal: owner.signalCode,
        runtime: runtimeIdentity(serviceHost),
      };
      assert.ifError(service.error);
      assert.ok(terminal.code !== null || terminal.signal !== null, JSON.stringify(terminal));
      console.log('  retirement-drain-terminal: ' + JSON.stringify(terminal));
    });
    if (!reviewersOnly && existsSync(drain.trace))
      console.log('  retirement-drain-evidence: ' + readFileSync(drain.trace, 'utf8').trim().split('\n').join(' | '));
  } finally {
    try {
      rmSync(serviceHome, { recursive: true, force: true });
    } finally {
      harness.restore();
      if (priorConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
      else process.env.CURSOR_CONFIG_DIR = priorConfig;
    }
  }
}
