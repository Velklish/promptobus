import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import { claudeDriver as driver } from '../lib/driver-claude.js';
import { supportsManagedRoot } from '../lib/managed-root.js';
import { bindManagedNativeStart, REGISTRY } from '../lib/drivers.js';
import { readPrivate, recordVersion, sameRecordVersion, requireProcess } from '../lib/service-state.js';
import {
  bus,
  participantRecord,
  workersDir,
  taskExists,
  upsertParticipant,
  withTaskLock,
  writeJsonAtomic,
} from '../lib/store.js';
import { writeLaunchFiles } from '../lib/spawn.js';

const cwd = realpathSync(makeSandbox('claude-root-'));
const home = path.join(cwd, 'bus'),
  store = path.join(cwd, 'account');
mkdirSync(store);
const env = { ...process.env, CLAUDE_CONFIG_DIR: store };
const task = 'claude-t20261101-000001',
  address = 'orchestrator',
  ref = 'Root lead';
const nativeId = '12345678-1234-4123-8123-123456789012';
const transcript = path.join(store, nativeId + '.jsonl');
const file = path.join(workersDir(home, task), 'orchestrator.session.json');
const scope = { home, task, address, ref, env, cwd, nativeId };
const context = {
  ...scope,
  role: address,
  guardCommand: 'guard',
  model: 'opus',
  prompt: 'Read mail',
  permissionMode: 'auto',
  mcp: { home, task, address, servers: { promptobus: {} } },
};
const root = driver.managedRoot;
const journal = bus(home, { cli: '1.0.0' });
test('Claude root requires owned guard settings and a supported permission mode', () => {
  assert.ok(supportsManagedRoot(driver));
  assert.throws(
    () => root.prepare({ ...context, settingsSource: { root: cwd, syncHint: () => 'sync' } }),
    /owned guard/,
  );
  assert.throws(() => root.permission('full-access'), /permission/);
});
const foreign = path.join(cwd, '.claude', 'settings.json');
mkdirSync(path.dirname(foreign));
writeFileSync(foreign, 'untouched');

async function attempt(launchId, previous) {
  const extraSettings = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'foreign' }] }] } };
  const plan = root.prepare({ ...context, extraSettings }, previous);
  assert.ok(plan.argv.includes('--strict-mcp-config'));
  assert.ok(plan.files.every((entry) => entry.path.startsWith(home + path.sep) && entry.path !== file));
  if (previous) {
    assert.deepEqual(plan.argv.slice(-3), ['--resume', nativeId, context.prompt]);
    assert.ok(!plan.argv.includes('--session-id'));
    previous.reserve(plan);
    assert.ok(sameRecordVersion(previous.version));
  } else {
    driver.prepareRootLaunch(scope);
    assert.ok(!existsSync(file));
  }
  writeLaunchFiles(plan.files, [], plan.prepareMcpRoot);
  const settings = JSON.parse(readFileSync(plan.argv[plan.argv.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(settings.hooks.SessionStart, [{ hooks: [{ type: 'command', command: context.guardCommand }] }]);
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    const proc = requireProcess(child.pid);
    const row = { id: 'aabbccdd', name: ref, sessionId: nativeId, state: 'working', cwd, pid: child.pid };
    const tool = { bin: path.join(cwd, 'claude'), version: '2.1.295' };
    const source = previous ? 'resume' : 'startup';
    const event = { hook_event_name: 'SessionStart', source, session_id: nativeId, transcript_path: transcript };
    const hook = {
      ...scope,
      harness: driver.id,
      launchId,
      record: file,
      deferTaskBinding: true,
      event,
      hookParent: async () => proc,
      processExecutable: async () => tool.bin,
      recordVersion,
      sameRecordVersion,
      readPrivate,
      taskExists,
      withTaskLock,
      writeJsonAtomic,
      bind: bindManagedNativeStart,
    };
    stubCommand(
      cwd,
      'claude',
      `
      import assert from 'node:assert/strict';
      const args = process.argv.slice(2);
      if (args[0] === 'agents') console.log(JSON.stringify([${JSON.stringify(row)}]));
      else {
        assert.deepEqual(args, ${JSON.stringify(plan.argv)});
        console.log('backgrounded · aabbccdd');
      }`,
    );
    const calls = [];
    plan.service = {
      launchId,
      async beforeStart() {
        const record = readPrivate(file);
        writeJsonAtomic(
          file,
          { ...record, nativeLaunchProvenance: { state: 'candidate', nativeStore: store } },
          { mode: 0o600 },
        );
      },
      async realize(id) {
        assert.equal(id, nativeId);
        const record = readPrivate(file);
        await driver.verifyManagedNativeAdmission({
          record,
          nativeId,
          nativeStore: store,
          process: proc,
          observeCurrentProcess: false,
        });
        assert.equal(driver.isFreshManagedNativeAdmission({ record, nativeStore: store, process: proc }), !previous);
        calls.push('admit');
      },
      async revoke() {},
    };
    const owner = participantRecord(address, {
      mode: 'managed',
      harness: 'claude',
      owner: nativeId,
      sessionId: nativeId,
      sessionRef: ref,
      sessionRecord: file,
      nativeLaunchId: launchId,
      launcherPid: process.pid,
    });
    const running = driver.spawn(plan, {
      ...context,
      tool,
      host: {},
      persist(session, state, full) {
        assert.equal(session, 'aabbccdd');
        assert.equal(full, nativeId);
        assert.equal(state, 'alive');
        const proof = { ...scope, launchId, version: recordVersion(file), history: previous };
        assert.throws(() => root.verifyPublication({ ...proof, launchId: 'stale' }), /generation/);
        root.verifyPublication(proof);
        if (previous) upsertParticipant(home, task, owner);
        else journal.createTask({ id: task, title: ref, owner });
        calls.push('publish');
      },
    });
    try {
      const before = recordVersion(file);
      await assert.rejects(driver.proveManagedHookStart({ ...hook, launchId: 'old' }), /changed/);
      await assert.rejects(
        driver.proveManagedHookStart({ ...hook, processExecutable: async () => '/foreign' }),
        /process/,
      );
      if (previous) {
        const current = REGISTRY.drivers.claude;
        try {
          REGISTRY.drivers.claude = { ...current, confirmsManagedResume: undefined };
          await assert.rejects(driver.proveManagedHookStart(hook), /different participant generation/);
          assert.equal(readPrivate(file).sessionId, null);
        } finally {
          REGISTRY.drivers.claude = current;
        }
        const original = readPrivate(file);
        for (const change of [{ launcherReservation: { current: child.pid } }, { previousLaunchId: 'unrelated' }]) {
          const transition = { ...original.nativeAdmissionTransition, ...change };
          writeJsonAtomic(file, { ...original, nativeAdmissionTransition: transition }, { mode: 0o600 });
          await assert.rejects(driver.proveManagedHookStart(hook), /claim|different participant generation/);
          assert.equal(readPrivate(file).sessionId, null);
        }
        writeJsonAtomic(file, original, { mode: 0o600 });
        await assert.rejects(
          driver.proveManagedHookStart({ ...hook, event: { ...event, source: 'startup' } }),
          /changed/,
        );
        const bytes = readFileSync(transcript);
        writeFileSync(transcript, bytes.toString().replace('secret', 'forged'));
        await assert.rejects(driver.proveManagedHookStart(hook), /same-ID native transcript/);
        writeFileSync(transcript, bytes);
      }
      if (!previous) assert.ok(sameRecordVersion(before));
      assert.equal((await driver.proveManagedHookStart(hook)).published, false);
    } finally {
      await running;
    }
    assert.deepEqual(calls, ['publish', 'admit']);
    assert.equal((await driver.proveManagedHookStart({ ...hook, verifyClaudeRegistry: true })).published, true);
    assert.throws(() => root.resumeState(scope), /positive death/);
    assert.throws(() => driver.prepareRootLaunch(scope), /retains/);
    assert.equal(readFileSync(foreign, 'utf8'), 'untouched');
  } finally {
    child.kill();
    await once(child, 'exit');
  }
}

test('Claude root binds startup and resume to the same owner and preserves history on refusal', async () => {
  writeFileSync(
    transcript,
    JSON.stringify({ type: 'user', sessionId: nativeId, message: { content: 'secret' } }) + '\n',
    { mode: 0o600 },
  );
  await attempt('first');
  const previous = root.resumeState(scope);
  assert.throws(() => root.resumeState({ ...scope, launcherPid: process.pid }), /positive death/);
  assert.throws(() => root.resumeState({ ...scope, env: { CLAUDE_CONFIG_DIR: cwd } }), /retained/);
  await attempt('second', previous);
  assert.equal(root.resumeState(scope).launchId, 'second');
  assert.match(readFileSync(transcript, 'utf8'), /secret/);

  const retained = root.resumeState(scope);
  const refused = root.prepare(context, retained);
  retained.reserve(refused);
  const snapshot = readPrivate(file);
  refused.service = {
    launchId: 'refused',
    async beforeStart() {
      throw new Error('injected staging refusal');
    },
    async revoke() {},
  };
  await assert.rejects(
    driver.spawn(refused, { ...context, tool: { bin: path.join(cwd, 'claude'), version: '2.1.295' } }),
    /injected staging refusal/,
  );
  assert.deepEqual(readPrivate(file), snapshot);
  const { nativeAdmissionEvidence, ...legacy } = snapshot;
  assert.equal(nativeAdmissionEvidence.source, 'resume');
  writeJsonAtomic(file, legacy, { mode: 0o600 });
  assert.throws(() => root.resumeState(scope), /verified SessionStart/);
});
