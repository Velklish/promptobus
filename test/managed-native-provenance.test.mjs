import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { priorBirth, observeLifetime, spawnWaitingChild } from './service-evidence.mjs';
import {
  managedCodexResumeDeath,
  publishCodexNativeAdmission,
  readSession,
  retireCodexResumeHolderLock,
  sessionFile,
  withSessionLaunch,
  writeSession,
} from '../lib/codex-session.js';
import { codexDriver, participantCodexHome } from '../lib/driver-codex.js';
import { recordVersion, requireProcess } from '../lib/service-state.js';
import { makeSandbox } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-native-provenance-'));
const env = { ...process.env, PROMPTOBUS_CODEX_HOME: path.join(root, 'package-registry') };
const ref = 'owned-native-api',
  nativeId = 'actual-native-thread';
const nativeStore = path.join(root, 'actual-private-codex-home'),
  authOwnerHome = path.join(root, 'account-credentials');
mkdirSync(nativeStore);
mkdirSync(authOwnerHome);
const file = sessionFile(ref, env),
  processIdentity = requireProcess();
const record = {
  ref,
  home: path.join(root, '.promptobus'),
  task: 'native-proof-t20261101-000000',
  address: 'worker:own',
  launchId: 'owned-api-generation',
  threadId: nativeId,
  appPid: process.pid,
  codexHome: nativeStore,
  authOwnerHome,
  rolloutPath: null,
};
const input = () => ({
  version: recordVersion(file),
  launchId: record.launchId,
  home: record.home,
  task: record.task,
  address: record.address,
  nativeStore,
  nativeId,
  process: processIdentity,
  method: 'thread/start',
});
function rejectPublication(evidence, pattern = /exact record/) {
  const before = readFileSync(file, 'utf8');
  assert.throws(() => publishCodexNativeAdmission(ref, evidence, env), pattern);
  assert.ok(readFileSync(file, 'utf8') === before, 'refused publication changed retained bytes');
}

test('Codex admits the exact thread/start result', () => {
  writeSession(record, env);
  publishCodexNativeAdmission(ref, input(), env);
  const { nativeAdmission, nativeAdmissionEvidence, rolloutPath } = readSession(ref, env);
  assert.notEqual(nativeStore, authOwnerHome);
  assert.partialDeepStrictEqual(nativeAdmission, {
    harness: 'codex',
    nativeStore,
    nativeId,
    process: { pid: process.pid, birth: processIdentity.birth },
  });
  assert.partialDeepStrictEqual(nativeAdmissionEvidence, {
    kind: 'codex-thread-api',
    method: 'thread/start',
    nativeStore,
  });
  assert.equal(rolloutPath, null);
});

for (const [field, value] of [
  ['launchId', 'replacement-generation'],
  ['ref', 'replacement-ref'],
  ['home', `${record.home}-foreign`],
  ['task', 'foreign-t20261101-000000'],
  ['address', 'worker:foreign'],
]) {
  test(`late replacement of ${field} preserves record bytes`, () => {
    writeSession(record, env);
    const captured = input();
    writeFileSync(file, `${JSON.stringify({ ...record, [field]: value })}\n`, { mode: 0o600 });
    rejectPublication(captured);
  });
}

test('record revision must be current', () => {
  writeSession(record, env);
  const stale = input();
  writeSession({ ...record, lastEvent: 'legitimate-state-update' }, env);
  rejectPublication(stale);
});

for (const [name, patch] of [
  ['owner auth store', { nativeStore: authOwnerHome }],
  ['reused PID', { process: { ...processIdentity, birth: 'foreign-process-birth' } }],
]) {
  test(`${name} cannot replace Codex provenance`, () => {
    writeSession(record, env);
    rejectPublication({ ...input(), ...patch });
  });
}

test('published native generation is immutable', () => {
  writeSession(
    {
      ...record,
      nativeAdmission: { harness: 'codex', nativeStore: authOwnerHome, nativeId, process: processIdentity },
    },
    env,
  );
  rejectPublication(input(), /immutable native generation/);
});

test('Codex resume distinguishes native lifetimes', async (t) => {
  const nativePids = [],
    nativeProcesses = [];
  for (let index = 0; index < 2; index += 1) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(child, 'spawn');
    nativePids.push(child.pid);
    nativeProcesses.push(requireProcess(child.pid));
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  const legacy = { ...record, holderPid: nativePids[0], appPid: nativePids[1] };
  const death = (evidence) => managedCodexResumeDeath(ref, evidence, env);
  for (const [name, patch] of [
    ['absent PIDs', {}],
    ['missing holder', { holderPid: null }],
    ['missing app', { appPid: undefined }],
    ['live PID', { holderPid: process.pid }],
    ['incomplete schema', { nativeAdmissionSchema: 1 }],
    ['damaged process', { appProcess: null }],
    ['unknown evidence', { nativeAdmissionUnknown: { nativeId } }],
  ]) {
    await t.test(`legacy record refuses resume: ${name}`, () => {
      assert.throws(
        () => death({ ...legacy, ...patch }),
        /current-version native binding|incomplete or live native process proof/,
      );
    });
  }
  const admission = { harness: 'codex', nativeStore, nativeId, process: nativeProcesses[1] };
  const currentSchema = {
    ...legacy,
    nativeAdmissionSchema: 1,
    holderProcess: nativeProcesses[0],
    appProcess: nativeProcesses[1],
    nativeAdmission: admission,
    nativeAdmissionEvidence: {
      kind: 'codex-thread-api',
      method: 'thread/start',
      nativeStore,
      nativeId,
      process: admission.process,
    },
  };
  const confirmedDeath = death(currentSchema);
  assert.equal(confirmedDeath.kind, 'process-birth');
  assert.equal(confirmedDeath.holder.birth, nativeProcesses[0].birth);
  assert.equal(confirmedDeath.process.birth, nativeProcesses[1].birth);
  assert.ok(!Object.hasOwn(confirmedDeath, 'stopConfirmed'), 'death does not manufacture a Stop receipt');
  const lock = path.join(path.dirname(file), path.basename(file, '.json') + '.lock');
  const currentHolder = { ...currentSchema, holderPid: process.pid, holderProcess: processIdentity };
  for (const [name, patch] of [
    ['missing birth', { appProcess: null }],
    ['foreign identity', { nativeAdmission: { ...admission, nativeId: 'foreign-native' } }],
    ['owner store', { nativeAdmission: { ...admission, nativeStore: authOwnerHome } }],
    ['live holder', currentHolder],
    [
      'incomparable birth',
      { holderPid: process.pid, holderProcess: { pid: process.pid, birth: 'incomparable-birth' } },
    ],
  ]) {
    await t.test(`current record refuses resume: ${name}`, () => {
      assert.throws(() => death({ ...currentSchema, ...patch }));
    });
  }
  await t.test('a reused holder PID cannot license a signal', () => {
    const earlierBirth = priorBirth(processIdentity.birth);
    const reusedHolder = { ...currentHolder, holderProcess: { pid: process.pid, birth: earlierBirth } };
    const kill0 = process.kill;
    let occupantSignals = 0;
    try {
      process.kill = (pid, signal) => {
        if (Math.abs(pid) === process.pid) {
          occupantSignals += 1;
          throw new Error('reused occupant must not be signalled, even for PID absence');
        }
        return kill0(pid, signal);
      };
      writeFileSync(lock, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
      assert.ok(
        managedCodexResumeDeath(ref, reusedHolder, env).holder.birth === earlierBirth && occupantSignals === 0,
        'comparable different birth proves the old holder dead without requiring raw PID absence',
      );

      writeSession(reusedHolder, env);
      const retained = readFileSync(file, 'utf8');
      withSessionLaunch(ref, env, () => retireCodexResumeHolderLock(ref, readSession(ref, env), env));
      assert.ok(
        !existsSync(lock) && readFileSync(file, 'utf8') === retained && occupantSignals === 0,
        'approved successor retires only the matched dead holder lock without touching the reused occupant or native record',
      );

      writeFileSync(lock, JSON.stringify({ pid: nativePids[1] }), { mode: 0o600 });
      assert.throws(
        () => death(reusedHolder),
        'a foreign pid-only holder lock cannot borrow the captured old holder lifetime',
      );
      rmSync(lock);
      const driverRef = 'current-resume-driver',
        driverAddress = 'orchestrator';
      const driverStore = participantCodexHome({ task: record.task, address: driverAddress }, env);
      mkdirSync(driverStore, { recursive: true });
      mkdirSync(record.home, { recursive: true });
      const driverRecord = {
        ...reusedHolder,
        ref: driverRef,
        address: driverAddress,
        role: 'orchestrator',
        cwd: root,
        codexHome: driverStore,
        nativeAdmission: { ...admission, nativeStore: realpathSync(driverStore) },
        nativeAdmissionEvidence: { ...currentSchema.nativeAdmissionEvidence, nativeStore: realpathSync(driverStore) },
      };
      writeSession(driverRecord, env);
      assert.ok(
        codexDriver.resumeState(driverRef, {
          home: record.home,
          cwd: root,
          task: record.task,
          address: driverAddress,
          threadId: nativeId,
          env,
        }).ref === driverRef && occupantSignals === 0,
        'actual current-version driver resume does not preempt captured lifetime death with raw holder/app PID liveness',
      );
    } finally {
      process.kill = kill0;
      rmSync(lock, { force: true });
    }
  });

  for (const code of ['EPERM', 'EIO']) {
    await t.test(`probe error ${code} leaves death unknown`, () => {
      const kill0 = process.kill;
      try {
        process.kill = (pid, signal) => {
          if (pid === nativePids[0] && signal === 0) throw Object.assign(new Error(`fixture ${code}`), { code });
          return kill0(pid, signal);
        };
        assert.throws(() => death(currentSchema));
      } finally {
        process.kill = kill0;
      }
    });
  }
  writeFileSync(lock, '{broken-holder-lock', { mode: 0o600 });
  assert.throws(() => death(currentSchema), 'corrupt holder lock');
  rmSync(lock);

  await t.test('unreaped holder death requires a comparable birth', async () => {
    // Reuse the existing observer child so the parent can stay blocked while its own child is Z.
    const release = path.join(root, 'release-zombie');
    const zombie = spawnWaitingChild(release);
    const exited = once(zombie, 'exit');
    try {
      const holder = requireProcess(zombie.pid);
      writeSession({ ...currentSchema, holderPid: holder.pid, holderProcess: holder }, env);
      writeFileSync(lock, JSON.stringify({ pid: holder.pid }), { mode: 0o600 });
      writeFileSync(release, 'exit');
      const value = observeLifetime(holder, ['', ref], env);
      assert.match(value.stat, /^Z/);
      assert.equal(value.synchronous, 'dead');
      assert.equal(value.resume?.kind, 'process-birth');
      assert.equal(value.resume.holder.birth, holder.birth);
    } finally {
      writeFileSync(release, 'exit');
      await exited;
      rmSync(lock, { force: true });
    }
  });
});
