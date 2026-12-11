import './home.mjs';
import assert from 'node:assert/strict';
import test, { after, beforeEach, describe } from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { REGISTRY } from '../lib/drivers.js';
import {
  assertNativeBinding,
  recordNativeBinding,
  requireManagedNativeBinding,
  reserveManagedNativeIdentity,
} from '../lib/native-admission.js';
import { createTask, participantRecord, upsertParticipant } from '../lib/store.js';
import {
  acquireServiceLock,
  prepareServicePaths,
  privateDirectory,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-native-admission-'));
const base = makeServiceTestDirectory('pb-admission-');
const binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
writeHostConfig(root, { tools: [] });
const host = createStandaloneHost({ cwd: root, binPath, version });
const env = { ...process.env, PROMPTOBUS_SERVICE_HOME: base },
  paths = servicePaths(host, env),
  context = { host, env };
prepareServicePaths(paths);
const ledger = path.join(paths.directory, 'native-admission.json');
const freshLedgerFixture = () => {
  rmSync(ledger, { force: true });
  rmSync(path.join(paths.directory, 'native-admission.initialized.json'), { force: true });
};
const binding = {
  harness: 'claude',
  nativeStore: root,
  nativeId: 'actual-native-one',
  source: 'standalone',
  runtime: runtimeIdentity(host),
  ownerKey: randomUUID(),
  process: requireProcess(),
  nonce: randomUUID(),
  profile: 'ordinary',
  phase: 'bound',
};

const transaction = async (action) => {
  const release = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
  if (!release) throw new Error('Fixture native owner lock is occupied');
  try {
    return await action();
  } finally {
    release();
  }
};
describe('Native admission ledger', () => {
  beforeEach(freshLedgerFixture);
  after(() => rmSync(base, { recursive: true, force: true }));
  test(`Retired launch preserves the exact ledger owner across malformed profiles, sources and competitors`, async () => {
    await transaction(async () => {
      await recordNativeBinding(paths, binding, context);
      await recordNativeBinding(paths, structuredClone(binding), context);
    });
    assert.equal(readPrivate(ledger).bindings.length, 1);
    const retainedLedger = readPrivate(ledger),
      sourceFile = path.join(paths.directory, `standalone-launch-${binding.nonce}.json`);
    const profileFile = path.join(paths.directory, 'root-profile-ordinary.json');
    const profile = {
      mode: 'standalone',
      root: paths.root,
      home: paths.home,
      harness: binding.harness,
      nativeStore: root,
    };
    writePrivate(sourceFile, {
      ...binding,
      root: paths.root,
      home: paths.home,
      nativeId: binding.nativeId,
      resumeNativeId: null,
    });
    for (const harness of [['claude'], { value: 'claude' }, null]) {
      writePrivate(profileFile, { ...profile, harness });
      const bytes = readFileSync(profileFile, 'utf8');
      await assert.rejects(() => assertNativeBinding(paths, binding, context));
      assert.equal(readFileSync(profileFile, 'utf8'), bytes, JSON.stringify(harness));
    }
    writePrivate(profileFile, profile);
    rmSync(sourceFile);
    const competitor = { ...binding, ownerKey: randomUUID(), nonce: randomUUID() };
    for (const field of ['harness', 'source'])
      for (const value of [[binding[field]], { value: binding[field] }, null]) {
        writePrivate(ledger, { ...retainedLedger, bindings: [{ ...binding, [field]: value }] });
        const bytes = readFileSync(ledger, 'utf8');
        await assert.rejects(transaction(() => recordNativeBinding(paths, competitor, context)));
        assert.equal(readFileSync(ledger, 'utf8'), bytes, field);
      }
    writePrivate(ledger, retainedLedger);
    rmSync(profileFile);
    for (const source of ['bb', 'managed']) {
      await assert.rejects(
        () =>
          assertNativeBinding(paths, { ...binding, source, ownerKey: 'other-generation', nonce: 'different' }, context),
        undefined,
        source,
      );
    }
  });
  test(`Only the original managed publisher can refine unknown provenance`, async () => {
    const unknown = {
      ...binding,
      source: 'managed',
      nativeStore: null,
      process: null,
      ownerKey: 'owned-launch',
      nonce: 'owned-launch',
      profile: undefined,
      phase: undefined,
    };
    await transaction(() => recordNativeBinding(paths, unknown, context));
    await assert.rejects(() => assertNativeBinding(paths, binding, context));
    await assertNativeBinding(paths, { ...binding, nativeId: 'unrelated-native' }, context);

    await transaction(() =>
      recordNativeBinding(paths, { ...unknown, nativeStore: root, process: binding.process }, context),
    );
    assert.equal(readPrivate(ledger).bindings[0].nativeStore, root);
    await assert.rejects(() =>
      assertNativeBinding(
        paths,
        { ...unknown, ownerKey: 'foreign-launch', nativeStore: root, process: binding.process },
        context,
      ),
    );
  });
  test(`BB ownership and corrupt registries both block standalone reuse`, async () => {
    await transaction(() => recordNativeBinding(paths, { ...binding, source: 'bb', ownerKey: 'thr_exact' }, context));
    await assert.rejects(() => assertNativeBinding(paths, binding, context));

    writePrivate(ledger, { schemaVersion: 2, root: paths.root, home: paths.home, bindings: 'corrupt' });
    await assert.rejects(() => assertNativeBinding(paths, binding, context));
  });
  test(`Legacy sessions exclude matching identities before the first ledger write`, async () => {
    const registry = path.join(base, 'legacy-harness');
    privateDirectory(registry);
    privateDirectory(path.join(registry, 'sessions'));
    const previous = host.harnessStateHome;
    host.harnessStateHome = () => registry;
    writePrivate(path.join(registry, 'sessions', 'legacy.json'), {
      home: paths.home,
      sessionId: binding.nativeId,
      launchId: 'legacy-launch',
    });
    try {
      await assert.rejects(() => assertNativeBinding(paths, binding, context));
      await assertNativeBinding(paths, { ...binding, nativeId: 'unrelated-native' }, context);
    } finally {
      host.harnessStateHome = previous;
    }
  });

  // Registered fake driver admission through contract without closed-list harness IDs.
  test(`Registered driver verifies freshness, field and participant generation under lock before publication`, async () => {
    const fakeTask = 'fake-admit-t20261105-000001';
    const fakeAddress = 'worker:fake-admit';
    const fakeRef = 'Fake Admit';
    const fakeNativeId = 'fake-native-admit-1';
    const fakeLaunchId = randomUUID();
    const fakeRecord = path.join(paths.directory, 'fake-admit-record.json');
    const fakeStore = path.join(base, 'fake-native-store');
    privateDirectory(fakeStore);
    const proc = requireProcess();
    let verifyCalls = 0;
    let freshCalls = 0;
    const fakeDriver = {
      ...claudeDriver,
      id: 'fake-admit',
      capabilities: { ...claudeDriver.capabilities, managedHttp: true },
      options: {
        ...claudeDriver.options,
        mcpIdentity: { recordVar: 'PROMPTOBUS_FAKE_ADMIT_SESSION', idField: 'sessionId' },
        nativeBindingField: 'sessionId',
      },
      replaceMcpServers: () => {},
      verifyManagedNativeAdmission: ({ record, nativeId, nativeStore, process: observedProc }) => {
        verifyCalls += 1;
        if (
          record.nativeAdmissionEvidence?.kind !== 'fake-admit-api' ||
          nativeId !== fakeNativeId ||
          nativeStore !== fakeStore ||
          JSON.stringify(observedProc) !== JSON.stringify(proc)
        ) {
          throw new Error('Fake admission verifier rejected unproved record');
        }
      },
      isFreshManagedNativeAdmission: ({ record, nativeStore, process: observedProc }) => {
        freshCalls += 1;
        return nativeStore !== null && observedProc !== null && record.nativeAdmissionEvidence?.method === 'create';
      },
    };
    REGISTRY.drivers['fake-admit'] = fakeDriver;
    try {
      createTask(paths.home, { id: fakeTask, title: 'fake admission' });
      const owner = participantRecord(fakeAddress, {
        harness: 'fake-admit',
        mode: 'managed',
        sessionRef: fakeRef,
        sessionId: fakeNativeId,
        sessionRecord: fakeRecord,
      });
      upsertParticipant(paths.home, fakeTask, owner);
      const fakeGrant = {
        runtime: runtimeIdentity(host),
        lifetime: {
          kind: 'managed',
          task: fakeTask,
          address: fakeAddress,
          ref: fakeRef,
          launchId: fakeLaunchId,
          record: fakeRecord,
        },
        nativeBinding: { kind: 'fake-admit', state: 'pending' },
      };
      const publication = {
        home: paths.home,
        task: fakeTask,
        address: fakeAddress,
        ref: fakeRef,
        launchId: fakeLaunchId,
        sessionId: fakeNativeId,
        nativeAdmission: { harness: 'fake-admit', nativeStore: fakeStore, nativeId: fakeNativeId, process: proc },
        nativeAdmissionEvidence: { kind: 'fake-admit-api', method: 'create' },
      };
      const reserve = () => reserveManagedNativeIdentity(paths, fakeGrant, fakeNativeId, context);
      writePrivate(fakeRecord, {
        ...publication,
        nativeAdmissionEvidence: { kind: 'fake-admit-api', method: 'resume' },
      });
      await assert.rejects(reserve);
      assert.deepEqual([verifyCalls, freshCalls], [1, 1]);
      assert.equal(readPrivate(ledger), null);
      writePrivate(fakeRecord, { ...publication, sessionId: undefined, threadId: fakeNativeId });
      await assert.rejects(reserve, /exact current owned launch record/);
      assert.equal(verifyCalls, 1);
      assert.equal(readPrivate(ledger), null);

      writePrivate(fakeRecord, publication);
      const stages = [];
      fakeDriver.verifyManagedAdmissionUnderLock = ({ stage }) => {
        stages.push(stage);
        if (stage === 'post-assert')
          upsertParticipant(paths.home, fakeTask, {
            ...owner,
            metadata: { ...owner.metadata, nativeLaunchId: 'other-generation' },
          });
      };
      await assert.rejects(reserve, /participant changed/);
      assert.deepEqual(stages, ['lock-acquired', 'post-assert']);
      assert.equal(readPrivate(ledger), null);

      delete fakeDriver.verifyManagedAdmissionUnderLock;
      upsertParticipant(paths.home, fakeTask, owner);
      await reserve();
      const savedBindings = readPrivate(ledger)?.bindings ?? [];
      assert.ok(
        savedBindings.length === 1 &&
          savedBindings[0].harness === 'fake-admit' &&
          savedBindings[0].nativeId === fakeNativeId &&
          savedBindings[0].nativeStore === fakeStore,
        'fake driver admits fresh managed native identity into ledger via contract',
      );
      const beforeRead = verifyCalls;
      await requireManagedNativeBinding(
        paths,
        { ...fakeGrant, nativeBinding: { kind: 'fake-admit', state: 'bound', sessionId: fakeNativeId } },
        context,
      );
      assert.ok(verifyCalls > beforeRead, 'requireManagedNativeBinding re-verifies bound fake driver through contract');
      fakeDriver.capabilities.managedHttp = false;
      await assert.rejects(reserve);
      assert.deepEqual(readPrivate(ledger).bindings, savedBindings);
    } finally {
      delete REGISTRY.drivers['fake-admit'];
    }
  });
});
