import './home.mjs';
import { rejectChangedRoot, closeAsRootSuccessor } from './root-successor.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { hostOf } from '../lib/host.js';
import { REGISTRY } from '../lib/drivers.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import { processState, recordVersion, requireProcess, writePrivate } from '../lib/service-state.js';
import { rootFile, databaseIdentity } from '../lib/managed-root-opencode.js';
import {
  bus,
  withIdentityEnvironment,
  createTask,
  participantOf,
  participantRecord,
  readTask,
  upsertParticipant,
} from '../lib/store.js';
import { stop } from '../lib/stop.js';
import { abandon } from '../lib/abandon.js';
import { done } from '../lib/done.js';
import { requireNativeIdle } from '../lib/native-lifecycle.js';
import { quiet, expectFail } from './console.mjs';

const task = 'owner-t20261001-000001';
const address = 'orchestrator',
  ref = 'owner',
  sessionId = 'ses_root',
  launchId = 'launch-1';
const harness = 'opencode';
const supported = ['darwin', 'linux'].includes(process.platform);
const options = { skip: supported ? false : 'The holder database observer requires Darwin or Linux' };

async function fixture(t, { mockInspect = true } = {}) {
  const cwd = realpathSync(makeSandbox('promptobus-test-opencode-stop-'));
  writeHostConfig(cwd, { tools: [harness] });
  process.env.PROMPTOBUS_OPENCODE_HOME = path.join(cwd, 'registry');
  process.env.PROMPTOBUS_CODEX_HOME = path.join(cwd, 'codex');
  process.env.CLAUDE_CODE_SESSION_ID = sessionId;
  const host = hostOf(cwd),
    home = host.promptobusHome();
  const registry = createHarnessRegistry({ harness });
  const file = rootFile(home, task),
    nativeStore = path.join(path.dirname(file), 'history.db');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(nativeStore, 'local history', { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [
      '-e',
      "require('node:fs').openSync(process.argv[1],'r');process.send('ready');process.stdin.resume()",
      nativeStore,
    ],
    { detached: true, stdio: ['pipe', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
  });
  await once(child, 'message');
  const holder = requireProcess(child.pid);
  const url = 'http://127.0.0.1:12345';
  const tuple = { harness, nativeId: sessionId, nativeStore, process: holder };
  const executable = recordVersion(process.execPath);
  const entry = { home, task, address, ref, launchId, sessionId };
  const record = {
    ...entry,
    cwd,
    harness,
    url,
    password: 'local',
    holderPid: holder.pid,
    holderProcess: holder,
    rootDatabase: databaseIdentity(nativeStore),
    rootPrompt: 'assignment',
    rootCreated: 17,
    nativeCommand: { executable, nativeEnvironment: { OPENCODE_DB: nativeStore } },
    nativeAdmission: tuple,
    nativeAdmissionEvidence: {
      ...tuple,
      endpoint: url,
      kind: 'opencode-session-api',
      method: 'session/create',
      executable,
    },
  };
  bus(home, { cli: host.version });
  createTask(home, { id: task, title: 'root', owner: sessionId, adapter: { slug: 'owner' } });
  const p = participantRecord(address, {
    harness,
    mode: 'managed',
    owner: sessionId,
    session: sessionId,
    sessionId,
    sessionRef: ref,
    sessionRecord: file,
    nativeLaunchId: launchId,
  });
  upsertParticipant(home, task, p);
  writePrivate(file, record);
  registry.writeSession({ ...entry, recordPath: file });
  const api = { created: 17, deleteStatus: 204, deletes: 0, neighbour: false, deleted: false };
  t.mock.method(globalThis, 'fetch', async (request, { method }) => {
    if (request === url + '/api/session')
      return Response.json({
        data: api.neighbour ? [{ id: 'ses_other' }] : [],
        cursor: { next: null, previous: null },
      });
    assert.equal(request, url + '/api/session/' + sessionId);
    if (method === 'DELETE') {
      api.deletes++;
      api.deleted = api.deleteStatus === 204;
      return new Response(null, { status: api.deleteStatus });
    }
    assert.equal(method, 'GET');
    api.onRead?.();
    return api.deleted
      ? new Response(null, { status: 404 })
      : Response.json({ data: { id: sessionId, location: { directory: cwd }, time: { created: api.created } } });
  });
  const owner = () => participantOf(readTask(home, task), address);
  const close = () => quiet(() => done(host, { task }));
  const stopOwner = () => quiet(() => stop(host, { task, address }));
  if (mockInspect) {
    t.mock.method(REGISTRY.drivers.opencode, 'inspect', () => ({
      state: processState(holder) === 'alive' ? 'alive' : 'gone',
      id: sessionId,
    }));
  }
  return { owner, home, host, holder, child, exited, api, file, stopOwner, close };
}

test(
  'OpenCode root Stop keeps a neighbour and confirms only an exact prior deletion before done',
  options,
  async (t) => {
    const { owner, home, holder, api, file, stopOwner, close } = await fixture(t);
    api.created++;
    await assert.rejects(stopOwner(), /same native session/);
    assert.equal(api.deletes, 0);
    api.created--;
    const original = owner();
    api.onRead = () =>
      upsertParticipant(home, task, { ...original, metadata: { ...original.metadata, nativeLaunchId: 'replacement' } });
    await assert.rejects(stopOwner(), /changed|replacement/);
    assert.equal(api.deletes, 0);
    assert.equal(owner().metadata.nativeLaunchId, 'replacement');
    api.onRead = undefined;
    upsertParticipant(home, task, original);
    api.deleteStatus = 404;
    await assert.rejects(stopOwner(), /not confirmed/);
    assert.equal(owner().metadata.nativeStop, undefined);
    assert.equal(owner().metadata.openCodeRootDeletion, undefined);
    api.deleteStatus = 204;
    api.neighbour = true;
    await assert.rejects(stopOwner(), /neighbouring sessions/);
    assert.equal(owner().metadata.nativeStop, undefined);
    assert.equal(owner().metadata.openCodeRootDeletion.status, 204);
    assert.equal(processState(holder), 'alive');
    await assert.rejects(close(), /unresolved/);
    api.neighbour = false;
    api.deleted = false;
    await assert.rejects(stopOwner(), /does not match the retained generation/);
    assert.equal(api.deletes, 2);
    api.deleted = true;
    assert.equal(await stopOwner(), 0);
    assert.equal(api.deletes, 2);
    assert.equal(processState(holder), 'dead');
    assert(!existsSync(file));
    await close();
    assert.equal(readTask(home, task).status, 'done');
  },
);

test('OpenCode root done requires a bound Stop receipt and caller identity', options, async (t) => {
  const { owner, home, host, api, file, stopOwner, close } = await fixture(t);
  const driver = REGISTRY.drivers.opencode;
  await rejectChangedRoot(host, task, /changed during Stop/);
  assert.equal(api.deletes, 0);
  assert.equal(await stopOwner(), 0);
  assert.equal(api.deletes, 1);
  const receipt = owner().metadata.nativeStop;
  assert(receipt, 'expected a native Stop receipt after DELETE 204');
  assert.equal(receipt.threadId, sessionId);
  assert.equal(receipt.launchId, launchId);
  const meta = readTask(home, task);
  const broken = { ...driver, managedRoot: { ...driver.managedRoot, confirmStop: undefined } };
  assert.throws(
    () =>
      requireNativeIdle(home, meta, null, {
        registry: { ...REGISTRY, drivers: { ...REGISTRY.drivers, opencode: broken } },
      }),
    /unresolved/,
  );
  const saved = readFileSync(receipt.receiptFile);
  renameSync(receipt.receiptFile, receipt.receiptFile + '.saved');
  await assert.rejects(close(), /unresolved/);
  writePrivate(receipt.receiptFile, { stopped: true });
  await assert.rejects(close(), /unresolved/);
  const body = JSON.parse(saved);
  for (const change of [{ launchId: 'replacement' }, { threadId: 'ses_other' }]) {
    const deletion = { ...body.deletion, ...change };
    writePrivate(receipt.receiptFile, { ...body, deletion });
    const sha256 = createHash('sha256').update(readFileSync(receipt.receiptFile)).digest('hex');
    const current = owner();
    const changed = {
      ...current,
      metadata: { ...current.metadata, nativeStop: { ...receipt, sha256 }, openCodeRootDeletion: deletion },
    };
    assert.throws(() => requireNativeIdle(home, { ...meta, participants: [changed] }), /unresolved/);
  }
  writeFileSync(receipt.receiptFile, saved);
  writePrivate(file, { launchId: 'replacement' });
  await assert.rejects(close(), /participant orchestrator: managed session origin is unproved — task stays open/);
  assert.equal(readTask(home, task).status, 'active');
  assert.deepEqual(owner().metadata.nativeStop, receipt);
  rmSync(file);
  for (const env of [{}, { CLAUDE_CODE_SESSION_ID: 'foreign' }]) {
    const denied = await withIdentityEnvironment(env, () => expectFail(() => done(host, { task })));
    assert(denied.failed);
    assert.match(denied.out, /run is finished by its owner/);
  }
  assert.equal(readTask(home, task).status, 'active');
  await closeAsRootSuccessor(host, task);
  assert.equal(readTask(home, task).status, 'done');
});

test('OpenCode dead root needs abandon and does not gain a Stop receipt', options, async (t) => {
  const { owner, home, host, child, exited, file, stopOwner, close } = await fixture(t, { mockInspect: false });
  child.kill();
  await exited;
  await assert.rejects(stopOwner(), /already dead/);
  assert(existsSync(file));
  await assert.rejects(close(), /unresolved/);
  await quiet(() => abandon(host, { task, address }));
  assert(owner().metadata.abandoned.unknown.includes('stop-receipt'));
  assert.equal(owner().metadata.nativeStop, undefined);
  await close();
  assert.equal(readTask(home, task).status, 'done');
});
