import './home.mjs';
import { seedDriver } from './routing-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
import { hostOf } from '../lib/host.js';
import { bus, participantRecord, taskExists, upsertParticipant } from '../lib/store.js';
import { REGISTRY } from '../lib/drivers.js';
import { supportsManagedRoot } from '../lib/managed-root.js';
import { rootFile, databaseIdentity, confirmRootSession, rootServerEmpty } from '../lib/managed-root-opencode.js';
import { recordVersion, requireProcess, writePrivate } from '../lib/service-state.js';
import { lead, planLead } from '../lib/lead.js';

const root = realpathSync(makeSandbox('promptobus-test-lead-contract-'));
writeHostConfig(root, { tools: ['opencode', 'codex'] });
const host = hostOf(root),
  home = host.promptobusHome(),
  brief = path.join(root, 'brief.md');
const task = 'owner-t20261001-000001',
  address = 'orchestrator';
writeFileSync(brief, '# Root contract');
const { opencode } = REGISTRY.drivers;

test('root operations are independent of participant flags and resume', () => {
  for (const key of ['spawn', 'stop', 'inspect', 'activation'])
    assert.equal(
      supportsManagedRoot({ ...opencode, capabilities: { ...opencode.capabilities, [key]: false } }),
      false,
      key,
    );
  for (const key of ['spawn', 'stop', 'inspect', 'activate', 'prepareRootLaunch'])
    assert.equal(supportsManagedRoot({ ...opencode, [key]: undefined }), false, key);
  for (const key of ['permission', 'prepare', 'verifyPublication'])
    assert.equal(
      supportsManagedRoot({ ...opencode, managedRoot: { ...opencode.managedRoot, [key]: undefined } }),
      false,
      key,
    );
  assert.equal(
    supportsManagedRoot({ ...opencode, managedRoot: { ...opencode.managedRoot, resumeState: undefined } }),
    true,
  );
});

test('Claude plans a managed root in auto mode while Cursor cannot own one', async () => {
  const scoped = Object.create(host);
  scoped.declaredTools = () => ['cursor', 'claude'];
  const plan = await planLead(scoped, { brief, task, permissionMode: 'auto' });
  assert.equal(plan.driver.id, 'claude');
  assert.equal(plan.launch.claudeRoot.permissionMode, 'auto');
  assert.equal(existsSync(home), false);
});

test('OpenCode preview isolates the root database and refuses implicit selection and permission escalation', async () => {
  await assert.rejects(planLead(host, { brief, task }), /Multiple harnesses/);
  const cursor = Object.create(host);
  cursor.declaredTools = () => ['cursor'];
  await assert.rejects(planLead(cursor, { brief, task, harness: 'cursor' }), /managed root|not supported/);
  const options = { brief, task, harness: 'opencode', model: 'fixture/one' };
  await assert.rejects(planLead(host, { ...options, permissionMode: 'full-access' }), /auto/);
  const plan = await planLead(host, { ...options, model: 'fixture/one' });
  assert.deepEqual(plan.launch.modelSelection, { providerID: 'fixture', id: 'one', variant: 'default' });
  assert.equal(plan.launch.env.OPENCODE_DB, path.join(home, 'opencode-roots', task, 'history.db'));
  assert.equal(plan.launch.env.PROMPTOBUS_OPENCODE_SESSION, rootFile(home, task));
  assert.equal(plan.launch.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(existsSync(home), false);
});

test('a registered test driver uses its own native history and cannot change generation during admission', async (t) => {
  const id = 'pilot-root',
    nativeId = 'native-1',
    launchId = 'launch-1',
    file = path.join(root, 'history');
  const scope = Object.create(host);
  scope.declaredTools = () => [id];
  const ops = {
    ...opencode.managedRoot,
    permission: () => 'auto',
    prepare: ({ ref }, prior) => ({ files: [], settings: {}, argv: [ref, prior?.nativeId] }),
    resumeState: () => ({
      version: recordVersion(file),
      nativeId,
      launchId,
      nativeStore: root,
      reserve() {
        assert.fail('stale owner was reserved');
      },
    }),
  };
  REGISTRY.drivers[id] = { ...opencode, id, managedRoot: ops };
  t.after(() => delete REGISTRY.drivers[id]);
  seedDriver(id, 'fixture/one');
  const plan = await planLead(scope, { brief, task, harness: id, allowPayg: true });
  assert.equal(plan.driver.id, id);
  assert.equal(taskExists(home, task), false);
  writeFileSync(file, 'the retained history');
  const owner = participantRecord(address, {
    harness: id,
    mode: 'managed',
    model: plan.model,
    owner: nativeId,
    sessionId: nativeId,
    sessionRef: plan.name,
    sessionRecord: file,
    nativeLaunchId: launchId,
  });
  bus(home, { cli: host.version }).createTask({ id: task, title: 'retained', owner });
  const options = { task, resume: true, allowPayg: true };
  await assert.rejects(planLead(scope, { ...options, strategy: 'old' }), /Remove strategy/);
  assert.deepEqual((await planLead(scope, options)).launch.argv, [plan.name, nativeId]);
  const disabled = Object.create(scope);
  disabled.declaredTools = () => ['codex'];
  await assert.rejects(planLead(disabled, options), /--harness pilot-root: tool is not declared/);
  const calls = [];
  disabled.declaredTools = () => assert.fail('strict resume read the ordinary declaration');
  disabled.strictLaunchPolicy = {
    version: STRICT_LAUNCH_POLICY_VERSION,
    resolveHarnesses: () => ({ status: 'ready', harnesses: ['codex'], sourcePath: root, revision: 'r1' }),
    authorizeLaunch: ({ phase, target }) => {
      calls.push([phase, target.mode, target.harness]);
      return { status: 'allowed' };
    },
    prepareLaunch: () => assert.fail('disabled resume reached preparation'),
  };
  await assert.rejects(planLead(disabled, options), /harness-disabled.*recorded harness "pilot-root"/);
  assert.deepEqual(calls, [['preflight', 'resume', id]]);
  await assert.rejects(planLead(disabled, { ...options, harness: id }), /--harness pilot-root: harness is not enabled/);
  assert.equal(calls.length, 1);
  const resume = ops.resumeState;
  delete ops.resumeState;
  await assert.rejects(planLead(scope, options), /cannot resume/);
  ops.resumeState = resume;
  scope.resolveToolBin = () => {
    upsertParticipant(home, task, { ...owner, metadata: { ...owner.metadata, nativeLaunchId: 'replacement' } });
    return { ok: true, bin: process.execPath, version: '1' };
  };
  await assert.rejects(lead(scope, options), /current owner pointer/);
  assert.equal(bus(home, { cli: host.version }).readTask(task).participants[0].metadata.nativeLaunchId, 'replacement');
});

test('OpenCode binds the session, process birth, record generation and database inode', () => {
  const file = rootFile(home, task),
    nativeStore = path.join(path.dirname(file), 'history.db');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(nativeStore, 'private history', { mode: 0o600 });
  const nativeId = 'ses_123',
    launchId = 'launch-2',
    holder = requireProcess();
  const tuple = { harness: 'opencode', nativeId, nativeStore, process: holder };
  const url = 'http://127.0.0.1:12345';
  const scope = { home, task, address, ref: 'owner', cwd: root, env: {}, nativeId, launchId };
  const executable = recordVersion(process.execPath);
  const record = {
    ...scope,
    url,
    sessionId: nativeId,
    holderPid: holder.pid,
    holderProcess: holder,
    rootCreated: 42,
    rootPrompt: 'assignment',
    nativeCommand: { executable, nativeEnvironment: { OPENCODE_DB: nativeStore } },
    rootDatabase: databaseIdentity(nativeStore),
    nativeAdmission: tuple,
    nativeAdmissionEvidence: {
      ...tuple,
      executable,
      endpoint: url,
      kind: 'opencode-session-api',
      method: 'session/create',
    },
  };
  writePrivate(file, record);
  const verify = (overrides) =>
    opencode.managedRoot.verifyPublication({ ...scope, version: recordVersion(file), ...overrides });
  verify();
  assert.throws(() => verify({ launchId: 'late' }), /changed before publication/);
  assert.throws(() => verify({ nativeId: 'ses_other' }), /does not match/);
  assert.throws(() => opencode.managedRoot.resumeState(scope), /not confirmed dead/);
  renameSync(nativeStore, nativeStore + '.old');
  writeFileSync(nativeStore, 'private history', { mode: 0o600 });
  assert.throws(() => verify(), /does not match/);
});

test('OpenCode requires the original creation and distinguishes a missing first turn from a retained turn', async (t) => {
  const url = 'http://127.0.0.1:12345',
    id = 'ses_test';
  const session = { id, location: { directory: root }, time: { created: 17 } };
  const page = { data: [], cursor: { next: null, previous: null } };
  t.mock.method(globalThis, 'fetch', async (path) => Response.json(path.endsWith('/' + id) ? { data: session } : page));
  const read = (rootDelivery = 'unsubmitted') =>
    confirmRootSession(url, 'fixture', id, root, { rootCreated: 17, rootDelivery });
  for (const delivery of ['sending', 'accepted', null]) await assert.rejects(read(delivery), /cannot prove/);
  assert.equal((await read()).empty, true);
  assert.equal(await rootServerEmpty(url, 'fixture'), true);
  page.cursor.next = 'more';
  assert.equal(await rootServerEmpty(url, 'fixture'), false);
  await assert.rejects(read(), /ambiguous/);
  page.cursor.next = null;
  page.data.push({ type: 'model-switched' });
  assert.equal((await read()).empty, true);
  page.data.push({ type: 'assistant' });
  await assert.rejects(read('accepted'), /ambiguous/);
  page.data.push({ type: 'user' });
  await assert.rejects(confirmRootSession(url, 'fixture', id, root), /nonempty/);
  assert.equal((await read('sending')).empty, false);
  assert.equal(await rootServerEmpty(url, 'fixture'), false);
  session.time.created++;
  await assert.rejects(read(), /same native session/);
});
