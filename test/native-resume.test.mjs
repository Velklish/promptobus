import './home.mjs';
import './routing-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { randomUUID } from 'node:crypto';
import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } from '../dist/host-index.js';
import { codexDriver } from '../lib/driver-codex.js';
import { sessionFile } from '../lib/codex-session.js';
import {
  contextDeliveryStatus,
  nativeContextMetadata,
  prepareNativeContext,
} from '../lib/native-participant-context.js';
import { lead } from '../lib/lead.js';
import { participantRecord, readTask, createTask, sendMessage, upsertParticipant } from '../lib/store.js';
import { recordVersion } from '../lib/service-state.js';
import {
  recordNativeBinding,
  requireCurrentNativeBinding,
  reserveExplicitStandaloneResume,
} from '../lib/native-admission.js';
import { createRootAdmission } from '../lib/root-admission.js';
import { observeRootProcess } from '../lib/root-process.js';
import {
  acquireServiceLock,
  prepareServicePaths,
  privateDirectory,
  processIdentity,
  processStateAsync,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { stopWorkspaceService } from '../lib/service-client.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-native-resume-'));
const base = makeServiceTestDirectory('pb-resume-');
writeHostConfig(root, { tools: [] });
const binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const host = createStandaloneHost({ cwd: root, binPath, version }),
  env = { ...process.env, PROMPTOBUS_SERVICE_HOME: base };
const paths = servicePaths(host, env),
  runtime = runtimeIdentity(host),
  context = { host, env };
prepareServicePaths(paths);
await createRootAdmission(host, { env }).approveProfile({ id: 'fixture-registry-initialization', nativeStore: root });
writePrivate(path.join(paths.directory, 'root-profile-ordinary.json'), {
  mode: 'standalone',
  root: paths.root,
  home: paths.home,
  harness: 'claude',
  nativeStore: root,
});

await test('Resume serializes ownership and requires positive death', async (t) => {
  const child = childProcess.spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const originalSpawn = childProcess.spawn,
    originalRead = fsPromises.readFile;
  const originalKill = process.kill;
  const priorBirth = (birth) => {
    if (birth.startsWith('v2:linux:'))
      return birth.replace(/:(\d+)$/, (_, ticks) => `:${BigInt(ticks) > 0n ? BigInt(ticks) - 1n : 1n}`);
    const date = new Date(`${birth.slice('v2:darwin:utc-c:'.length)} GMT`);
    date.setUTCSeconds(date.getUTCSeconds() - 1);
    const [weekday, , month, year, time] = date.toUTCString().split(' ');
    return `v2:darwin:utc-c:${weekday.slice(0, -1)} ${month} ${date.getUTCDate()} ${time} ${year}`;
  };
  try {
    await new Promise((resolve) => child.once('message', resolve));
    const processIdentity = await observeRootProcess(child.pid);
    if (!processIdentity) throw new Error('Owned resume fixture child has no observable process identity');
    const old = {
      harness: 'claude',
      nativeStore: root,
      nativeId: randomUUID(),
      source: 'standalone',
      runtime,
      ownerKey: randomUUID(),
      process: processIdentity,
      nonce: randomUUID(),
      profile: 'ordinary',
      phase: 'bound',
    };
    old.ownerKey = old.nonce;
    const clients = new Map();
    const stage = (binding) => {
      const clientId = clients.get(binding.nonce) ?? randomUUID();
      clients.set(binding.nonce, clientId);
      const file = path.join(paths.directory, `standalone-launch-${binding.nonce}.json`);
      writePrivate(file, {
        schemaVersion: 1,
        profile: binding.profile,
        root: paths.root,
        home: paths.home,
        runtime,
        process: binding.process,
        cwd: root,
        nonce: binding.nonce,
        expiresAt: Date.now() + 120000,
        clientId,
        nativeId: binding.phase === 'bound' ? binding.nativeId : null,
        phase: binding.phase,
        revoked: false,
        plan: null,
        resumeNativeId: binding.nativeId,
      });
      return file;
    };
    const oldFile = stage(old);
    writePrivate(path.join(paths.clients, `${clients.get(old.nonce)}.json`), {
      id: clients.get(old.nonce),
      runtime,
      rootLaunch: { file: oldFile, nonce: old.nonce },
    });
    let release = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
    if (!release) throw new Error('Owned resume fixture lock is occupied');
    await recordNativeBinding(paths, old, context);
    release();
    const candidate = {
      ...old,
      ownerKey: randomUUID(),
      process: requireProcess(),
      nonce: randomUUID(),
      phase: 'pending',
    };
    candidate.ownerKey = candidate.nonce;
    stage(candidate);
    const attempt = async (binding) => {
      try {
        return { value: await reserveExplicitStandaloneResume(paths, binding, context) };
      } catch (error) {
        return { error: error.message };
      }
    };
    const beforeUnknown = readFileSync(path.join(paths.directory, 'native-admission.json'), 'utf8');
    assert.ok(
      /known current-version/.test((await attempt({ ...candidate, nativeId: randomUUID() })).error ?? '') &&
        readFileSync(path.join(paths.directory, 'native-admission.json'), 'utf8') === beforeUnknown,
      'an explicit resume selector cannot adopt an unknown native ID into the new ledger',
    );
    assert.ok(
      /positive death/.test((await attempt(candidate)).error ?? ''),
      'resume refuses a known live old native process',
    );
    writePrivate(oldFile, { ...readPrivate(oldFile), revoked: true, expiresAt: 0 });
    assert.ok(
      /positive death/.test((await attempt(candidate)).error ?? ''),
      'revoke and deadline expiry do not authorize takeover while the old process lives',
    );
    async function withoutBirth(pid, binding) {
      childProcess.spawn = function (file, args, ...rest) {
        if (
          file === '/bin/ps' &&
          JSON.stringify(args) === JSON.stringify(['-p', String(pid), '-o', 'stat=', '-o', 'lstart='])
        )
          return originalSpawn.call(this, '/usr/bin/false', [], ...rest);
        return originalSpawn.call(this, file, args, ...rest);
      };
      fsPromises.readFile = async function (file, ...rest) {
        if (file === `/proc/${pid}/stat`)
          throw Object.assign(new Error('Unavailable owned process observation'), { code: 'EACCES' });
        return originalRead.call(this, file, ...rest);
      };
      syncBuiltinESMExports();
      try {
        return await attempt(binding);
      } finally {
        childProcess.spawn = originalSpawn;
        fsPromises.readFile = originalRead;
        syncBuiltinESMExports();
      }
    }
    assert.match((await withoutBirth(child.pid, candidate)).error ?? '', /positive death/);
    child.kill('SIGTERM');
    await closed;
    const receipts = path.join(paths.requests, `root-${old.nonce}`, randomUUID());
    privateDirectory(receipts);
    const receipt = path.join(receipts, `${'a'.repeat(64)}.json`);
    writePrivate(receipt, { digest: 'owned-fixture', state: 'started', readOnly: false });
    assert.ok(
      /uncertain/.test((await attempt(candidate)).error ?? ''),
      'explicit native resume cannot reset an unknown earlier mutation through a new process',
    );
    for (const state of [['started'], ['completed'], { value: 'started' }, null]) {
      await t.test(`Refuse malformed state ${JSON.stringify(state)}`, async () => {
        writePrivate(receipt, { digest: 'owned-fixture', state, readOnly: false });
        const bytes = readFileSync(receipt, 'utf8');
        assert.ok(
          /uncertain/.test((await attempt(candidate)).error ?? '') &&
            readPrivate(path.join(paths.directory, 'native-admission.json')).bindings[0].nonce === old.nonce &&
            readFileSync(receipt, 'utf8') === bytes,
          'nonprimitive mutation receipt state cannot release the old generation to a successor',
        );
      });
    }
    writePrivate(receipt, {
      digest: 'owned-fixture',
      state: 'completed',
      readOnly: false,
      response: { ownedFixture: true },
    });
    const conflict = { ...candidate, nonce: randomUUID(), ownerKey: randomUUID(), phase: 'bound' };
    conflict.ownerKey = conflict.nonce;
    const conflictFile = stage(conflict);
    assert.ok(
      /another live/.test((await attempt(candidate)).error ?? ''),
      'a second observed live native generation without a ledger reservation is not ignored',
    );
    rmSync(conflictFile);
    const other = { ...candidate, ownerKey: randomUUID(), nonce: randomUUID() };
    other.ownerKey = other.nonce;
    stage(other);
    const attempts = await Promise.all([attempt(candidate), attempt(other)]);
    assert.ok(
      attempts.filter((result) => result.value).length === 1 && attempts.filter((result) => result.error).length === 1,
      'one owner-locked resume transition wins after observed old process death',
    );
    const next = readPrivate(path.join(paths.directory, 'native-admission.json')).bindings[0];
    assert.ok(
      next.phase === 'pending' &&
        next.previousNonce === old.nonce &&
        next.nonce !== old.nonce &&
        next.nativeId === old.nativeId,
      'the new pending generation durably retains its prior nonce and cannot authorize tools as bound',
    );
    const winner = next.nonce === candidate.nonce ? candidate : other;
    assert.ok(
      Boolean((await attempt(winner)).error),
      'replaying consumed preflight generation cannot create another transition',
    );
    assert.ok(
      Boolean((await attempt({ ...winner, profile: 'foreign' })).error),
      'changing profile cannot borrow the prior identity',
    );
    const occupant = requireProcess(),
      signals = [];
    process.kill = function (pid, signal) {
      if (pid === occupant.pid) {
        signals.push(signal);
        if (signal !== 0) throw new Error('The replacement occupant must never be signalled');
      }
      return originalKill.call(this, pid, signal);
    };
    for (const phase of ['bound', 'pending'])
      for (const proof of ['alive', 'unknown', 'incomparable', 'ended']) {
        await t.test(`${phase} generation with ${proof} proof`, async () => {
          const nonce = randomUUID(),
            previous = {
              ...old,
              nativeId: randomUUID(),
              ownerKey: nonce,
              nonce,
              phase,
              process: {
                pid: occupant.pid,
                birth:
                  proof === 'alive'
                    ? occupant.birth
                    : proof === 'incomparable'
                      ? 'legacy incomparable context'
                      : priorBirth(occupant.birth),
              },
            };
          stage(previous);
          release = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
          if (!release) throw new Error('Owned lifetime fixture lock unavailable');
          try {
            await recordNativeBinding(paths, previous, context);
          } finally {
            release();
          }
          const nextNonce = randomUUID(),
            successor = { ...previous, ownerKey: nextNonce, nonce: nextNonce, phase: 'pending', process: occupant };
          stage(successor);
          signals.length = 0;
          const result = proof === 'unknown' ? await withoutBirth(occupant.pid, successor) : await attempt(successor);
          if (proof === 'ended') assert.ok(!result.error, result.error);
          else assert.match(result.error ?? '', /positive death/);
          if (proof === 'ended') {
            let oldRefused = false;
            try {
              requireCurrentNativeBinding(paths, previous);
            } catch {
              oldRefused = true;
            }
            assert.ok(
              oldRefused &&
                (await processStateAsync(occupant)) === 'alive' &&
                signals.length === 0 &&
                readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.some(
                  (value) => value.nonce === successor.nonce && value.phase === 'pending',
                ),
              `${phase} successor keeps tools pending and excludes delayed old binding without touching reused occupant`,
            );
          }
        });
      }
  } finally {
    process.kill = originalKill;
    childProcess.spawn = originalSpawn;
    fsPromises.readFile = originalRead;
    syncBuiltinESMExports();
    child.kill('SIGTERM');
    await closed;
    rmSync(base, { recursive: true, force: true });
  }
});

{
  await test('Service verifies two-phase same-thread resume and resets delivery', async (t) => {
    const ws = realpathSync(makeSandbox('promptobus-native-resume-'));
    const resumeSvc = makeServiceTestDirectory('pb-resume-');
    const origCodexStateHome = process.env.PROMPTOBUS_CODEX_HOME;
    const origServiceHome = process.env.PROMPTOBUS_SERVICE_HOME;
    process.env.PROMPTOBUS_SERVICE_HOME = resumeSvc;
    let strictHostForStop = null;
    try {
      const resumeHome = path.join(ws, '.promptobus');
      const codexStateHome = path.join(ws, 'codex-state');
      const codexSessionsDir = path.join(codexStateHome, 'sessions');
      mkdirSync(codexSessionsDir, { recursive: true, mode: 0o700 });
      chmodSync(codexStateHome, 0o700);
      chmodSync(codexSessionsDir, 0o700);
      process.env.PROMPTOBUS_CODEX_HOME = codexStateHome;
      const spawnDeadIdentity = async () => {
        const p = childProcess.spawn(process.execPath, ['-e', 'process.send("ok");setInterval(()=>{},1000)'], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        await new Promise((r) => p.once('message', r));
        const id = processIdentity(p.pid);
        p.kill('SIGKILL');
        await new Promise((r) => p.once('close', r));
        return id;
      };
      const deadHolder = await spawnDeadIdentity();
      const deadApp = await spawnDeadIdentity();
      const ruleFile = path.join(ws, 'AGENTS.md');
      writeFileSync(ruleFile, 'Resume workspace rules.\n');
      const brief = path.join(ws, 'brief.md');
      writeFileSync(brief, 'Resume same thread test.\n');
      const resumeTask = 'lead-resume-t20261206-000001';
      const sessionRef = 'Lead: same-thread (000001)';
      const threadId = '01e20000000000000000000001';
      const sessRecord = sessionFile(sessionRef, codexDriver.sessionEnv(process.env));
      const codexHomeDir = path.join(ws, 'codex-home');
      mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
      chmodSync(codexHomeDir, 0o700);
      const nativeStore = realpathSync(codexHomeDir);
      const resumeRecordData = {
        harness: 'codex',
        ref: sessionRef,
        home: resumeHome,
        cwd: ws,
        task: resumeTask,
        address: 'orchestrator',
        threadId,
        launchId: 'launch-gen-1',
        codexHome: nativeStore,
        nativeAdmissionSchema: 1,
        holderPid: deadHolder.pid,
        holderProcess: deadHolder,
        appPid: deadApp.pid,
        appProcess: deadApp,
        nativeAdmission: { harness: 'codex', nativeStore, nativeId: threadId, process: deadApp },
        nativeAdmissionEvidence: {
          kind: 'codex-thread-api',
          method: 'thread/start',
          nativeStore,
          nativeId: threadId,
          process: deadApp,
        },
        prompt: 'Initial',
        initialPrompt: 'Initial',
        compactionEpoch: 0,
      };
      writeJsonAtomicSafe(sessRecord, resumeRecordData);
      chmodSync(sessRecord, 0o600);
      const hostBase = createStandaloneHost({ cwd: ws, binPath, version });
      let enabledHarnesses = [];
      let finalDecision = { status: 'allowed' };
      const authCalls = [];
      const strictHost = Object.assign(Object.create(hostBase), {
        extraEnv: () => ({ PROMPTOBUS_SERVICE_HOME: resumeSvc, PROMPTOBUS_CODEX_HOME: codexStateHome }),
        selectParticipantContext: () => ({
          rules: [{ path: ruleFile, reason: 'Workspace rule' }],
          skills: [],
          resources: [],
        }),
        strictLaunchPolicy: {
          version: STRICT_LAUNCH_POLICY_VERSION,
          resolveHarnesses: async () => ({
            status: 'ready',
            harnesses: enabledHarnesses,
            source: 'declared',
            sourcePath: path.join(ws, 'promptobus.json'),
            revision: 'rev-resume-1',
          }),
          authorizeLaunch: async (input) => {
            authCalls.push(input);
            if (input.phase === 'final') return finalDecision;
            return { status: 'allowed' };
          },
          prepareLaunch: async ({ attempt }) => ({
            status: 'prepared',
            checkout: ws,
            attemptId: attempt.attemptId,
            selectionRevision: attempt.selectionRevision,
            contextRevision: 'ctx-1',
            receiptId: 'rcpt-1',
            managedPaths: [],
          }),
        },
      });
      strictHostForStop = strictHost;
      const ctx = prepareNativeContext(strictHost, {
        root: ws,
        role: 'orchestrator',
        taskId: resumeTask,
        options: { contextPurpose: 'technical' },
      });
      const initialOwner = participantRecord('orchestrator', {
        ...nativeContextMetadata(ctx, { launchId: 'launch-gen-1', root: ws, role: 'orchestrator' }),
        contextDelivery: { status: 'delivered', launchId: 'launch-gen-1', sessionId: threadId, compactionEpoch: 0 },
        harness: 'codex',
        mode: 'managed',
        name: sessionRef,
        owner: threadId,
        sessionId: threadId,
        session: threadId,
        sessionRef,
        sessionRecord: sessRecord,
        nativeLaunchId: 'launch-gen-1',
        model: codexDriver.options.defaultModel,
      });
      createTask(resumeHome, { id: resumeTask, title: 'Same thread resume' });
      upsertParticipant(resumeHome, resumeTask, initialOwner);
      sendMessage(resumeHome, resumeTask, {
        from: 'orchestrator',
        to: 'orchestrator',
        type: 'status',
        body: 'history item',
      });

      const origResumeState = codexDriver.resumeState;
      const origSpawn = codexDriver.spawn;
      let spawnCount = 0;
      codexDriver.resumeState = () => ({
        ...resumeRecordData,
        file: sessRecord,
        sandbox: 'danger-full-access',
        previousLaunchId: 'launch-gen-1',
        version: recordVersion(sessRecord),
        env: {},
      });
      codexDriver.spawn = async () => {
        spawnCount += 1;
        return { output: '', session: threadId, sessionId: threadId, seen: true };
      };
      try {
        const resume = () =>
          lead(strictHost, {
            task: resumeTask,
            resume: true,
            brief,
            contextPurpose: 'technical',
            tool: { ok: true, bin: process.execPath, version: '0.114.0' },
          });
        const owner = () => readTask(resumeHome, resumeTask).participants[0];
        await t.test('A disabled harness cannot resume the recorded owner', async () => {
          await assert.rejects(resume, { message: /harness-disabled/ });
          assert.equal(spawnCount, 0);
          assert.equal(owner().metadata.nativeLaunchId, 'launch-gen-1');
        });
        await t.test('Only the uncompacted launch retains delivery', () => {
          assert.equal(
            contextDeliveryStatus(owner(), { compactionEpoch: 0 }),
            'delivered',
            'contextDeliveryStatus returns delivered on matching launchId and uncompacted epoch',
          );
          assert.equal(
            contextDeliveryStatus(owner(), { compactionEpoch: 1 }),
            'unknown',
            'contextDeliveryStatus resets to unknown across compaction',
          );
          assert.equal(
            contextDeliveryStatus({
              ...initialOwner,
              metadata: { ...initialOwner.metadata, nativeLaunchId: 'launch-gen-2' },
            }),
            'unknown',
            'contextDeliveryStatus resets to unknown on new runtime launch generation',
          );
        });
        await t.test('Final refusal after preflight leaves the owner intact', async () => {
          authCalls.length = 0;
          enabledHarnesses = ['codex'];
          finalDecision = { status: 'refused', code: 'policy-conflict', detail: 'phase2 deny' };
          await assert.rejects(resume, { message: /phase2 deny/ });
          assert.equal(spawnCount, 0);
          assert.ok(authCalls.some((c) => c.phase === 'preflight' && c.target.mode === 'resume'));
          assert.ok(authCalls.some((c) => c.phase === 'final'));
          assert.equal(owner().metadata.nativeLaunchId, 'launch-gen-1');
        });
      } finally {
        codexDriver.resumeState = origResumeState;
        codexDriver.spawn = origSpawn;
        rmSync(sessRecord, { force: true });
      }
    } finally {
      try {
        if (strictHostForStop) await stopWorkspaceService(strictHostForStop);
      } finally {
        if (origServiceHome === undefined) delete process.env.PROMPTOBUS_SERVICE_HOME;
        else process.env.PROMPTOBUS_SERVICE_HOME = origServiceHome;
        if (origCodexStateHome === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
        else process.env.PROMPTOBUS_CODEX_HOME = origCodexStateHome;
      }
      rmSync(resumeSvc, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
}

function writeJsonAtomicSafe(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
