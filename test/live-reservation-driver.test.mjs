import './home.mjs';
import test, { before, afterEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRegistry } from '../dist/driver.js';
import { lockDir } from '../dist/bus/layout.js';
import { createStandaloneHost } from '../dist/host-index.js';
import * as store from '../lib/store.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import { REGISTRY } from '../lib/drivers.js';
import { sessionKey } from '../lib/codex-session.js';
import {
  liveReservations,
  reservationFile,
  reserveLiveSeat,
  observeLiveRef,
  recoverLiveSeat,
} from '../lib/live-reservation.js';

const driver = REGISTRY.drivers.codex,
  registry = createHarnessRegistry({ harness: 'codex' });
let deadOwner;
before(() => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {processIdentity} from ${JSON.stringify(new URL('../lib/service-state.js', import.meta.url).href)}; console.log(JSON.stringify(processIdentity(process.pid)))`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  deadOwner = JSON.parse(child.stdout);
  assert.ok(deadOwner?.birth, 'launcher process birth must be observed before exit');
});
afterEach(() => {
  REGISTRY.drivers.codex = driver;
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'promptobus-driver-reservation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = createStandaloneHost({ cwd: dir }),
    home = host.promptobusHome(),
    task = 'synthetic-t20261110-000000';
  store.createTask(home, { id: task, title: 'Synthetic driver reservation', owner: 'synthetic-owner' });
  const env = { PROMPTOBUS_CODEX_HOME: path.join(dir, 'codex') };
  const request = {
    ref: 'worker-first',
    registryHome: env.PROMPTOBUS_CODEX_HOME,
    home,
    task,
    address: 'worker:first',
    launchId: 'synthetic-launch',
    owner: deadOwner,
  };
  reserveLiveSeat(host, home, task, request.address, 'codex', request.ref, env, null, { launchId: request.launchId });
  store.writeJsonAtomic(
    reservationFile(home, task),
    liveReservations(home, task).map((s) => ({ ...s, owner: deadOwner })),
  );
  const record = {
    ref: request.ref,
    home,
    task,
    address: request.address,
    launchId: request.launchId,
    launcherPid: deadOwner.pid,
    launcherProcess: deadOwner,
    threadId: null,
    holderPid: null,
    appPid: null,
    state: 'starting',
  };
  registry.writeSession(record, env);
  const file = registry.sessionFile(request.ref, env);
  return { host, home, task, env, request, record, file };
}
const recover = (f) => recoverLiveSeat(f.host, f.home, f.task, f.request.address, f.env);
const seats = (f) => liveReservations(f.home, f.task);
const bytes = (f) => fs.readFileSync(f.file, 'utf8');
const throws = () => {
  throw Error('synthetic hook failed');
};
test('reservation hooks remain optional in the public TypeScript contract', () => {
  const typed = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
      '--ignoreConfig',
      '--noEmit',
      '--skipLibCheck',
      '--module',
      'nodenext',
      '--target',
      'es2023',
      '--types',
      'node',
      '--strict',
      fileURLToPath(new URL('./fixtures/live-reservation-driver.ts', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(typed.status, 0, typed.stdout + typed.stderr);
});
const legacyDriver = () => ({
  id: 'codex',
  capabilities: { inspect: true, stop: true },
  inspect: () => ({ state: 'unknown' }),
  stop: assert.fail,
});
test('legacy inspection retains incomplete proof and releases an exact unstarted launch', async (t) => {
  const legacy = legacyDriver();
  assert.equal(createRegistry({ drivers: { codex: legacy } }).drivers.codex, legacy);
  REGISTRY.drivers.codex = legacy;
  const old = fixture(t);
  assert.equal(observeLiveRef('codex', old.request.ref, old.env).state, 'unknown');
  const oldBefore = bytes(old);
  registry.writeSession({ ...old.record, launcherProcess: null }, old.env);
  await assert.rejects(recover(old), /unstarted reservation proof/);
  assert.ok(fs.existsSync(old.file));
  assert.equal(seats(old).length, 1);
  fs.writeFileSync(old.file, oldBefore);
  legacy.inspect = () => ({ state: 'gone' });
  assert.equal(await recover(old), true);
  assert.equal(fs.existsSync(old.file), false);
  assert.deepEqual(seats(old), []);
});
test('ownership handoff under the retirement lock preserves the record and reservation', async (t) => {
  REGISTRY.drivers.codex = legacyDriver();
  const handoff = fixture(t);
  const beforeHandoff = fs.readFileSync(handoff.file, 'utf8');
  const seatBeforeHandoff = liveReservations(handoff.home, handoff.task);
  const verifyOwner = () => {
    if (!store.ownership(handoff.home, handoff.task, 'orchestrator', 'synthetic-owner').allowed)
      throw new store.GateError('fixture authority changed at unstarted retirement');
  };
  const mkdir = fs.mkdirSync;
  let handedOver = false;
  try {
    fs.mkdirSync = (file, ...args) => {
      if (
        !handedOver &&
        file === lockDir(handoff.home, handoff.task) &&
        new Error().stack.includes('retireUnstartedRecord')
      ) {
        handedOver = true;
        store.claimOwnership(handoff.home, handoff.task, 'synthetic-successor');
      }
      return mkdir(file, ...args);
    };
    syncBuiltinESMExports();
    await assert.rejects(
      recoverLiveSeat(
        handoff.host,
        handoff.home,
        handoff.task,
        handoff.request.address,
        handoff.env,
        () => {
          verifyOwner();
          return null;
        },
        verifyOwner,
      ),
      /authority changed/,
    );
  } finally {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
  }
  assert.ok(handedOver, 'fixture must hand off before deletion');
  assert.equal(bytes(handoff), beforeHandoff);
  assert.deepEqual(seats(handoff), seatBeforeHandoff);
});

for (const [label, hook] of [
  ['unknown', () => 'unknown'],
  ['exception', throws],
  ['invalid state', () => 'gone'],
  ['non-callable', false],
])
  test(`uncertain observation prevents admission: ${label}`, (t) => {
    const f = fixture(t);
    REGISTRY.drivers.codex = { ...driver, reservationState: hook };
    assert.equal(observeLiveRef('codex', f.request.ref, f.env).state, 'unknown', String(hook));
    assert.throws(
      () => reserveLiveSeat(f.host, f.home, f.task, f.request.address, 'codex', f.request.ref, f.env),
      /active or unresolved/,
    );
  });
for (const [label, hook] of [
  ['refused', () => false],
  ['exception', throws],
  ['string result', () => 'true'],
  ['non-callable', false],
])
  test(`retirement without a positive result preserves the slot and skips Stop: ${label}`, async (t) => {
    const f = fixture(t);
    let calls = 0;
    const stop = () => {
      calls++;
    };
    REGISTRY.drivers.codex = { ...driver, retireUnstarted: hook, stop, stopBound: stop };
    const before = bytes(f);
    await assert.rejects(recover(f), /unstarted reservation proof/);
    assert.equal(bytes(f), before, String(hook));
    assert.equal(seats(f).length, 1);
    assert.equal(calls, 0);
  });
const failures = {
  before: 'replacement before Stop',
  during: 'replacement during Stop',
  unknown: 'unknown state',
  deferred: 'deferred Stop',
  conflict: 'conflicting native IDs',
};
for (const phase of ['launching', 'registered']) {
  for (const [change, reason] of Object.entries(failures)) {
    test(`${phase} retains reservation on ${reason}`, async (t) => {
      const f = fixture(t);
      const seat = { ...seats(f)[0], phase };
      store.writeJsonAtomic(reservationFile(f.home, f.task), [seat]);
      const replace = () => registry.writeSession({ ...f.record, launchId: 'replacement' }, f.env);
      if (change === 'before') replace();
      if (change === 'conflict')
        registry.writeSession({ ...f.record, threadId: 'one', nativeAdmission: { nativeId: 'other' } }, f.env);
      let calls = 0;
      REGISTRY.drivers.codex = {
        ...driver,
        reservationState: () => (change === 'unknown' ? 'unknown' : calls ? 'dead' : 'alive'),
        stopBound: () => {
          calls++;
          if (change === 'during') replace();
          return { ok: true, stopped: change !== 'deferred', deferred: change === 'deferred' };
        },
      };
      await assert.rejects(recover(f), /generation changed|live or unknown|Stop unconfirmed/);
      assert.equal(calls, Number(change === 'during' || change === 'deferred'), phase + change);
      assert.deepEqual(seats(f), [seat]);
      assert.ok(fs.existsSync(f.file));
    });
  }
}
for (const [label, patch] of [
  ['home', { home: path.join(tmpdir(), 'other') }],
  ['task', { task: 'foreign-task' }],
  ['address', { address: 'worker:other' }],
  ['ref', { ref: 'other' }],
  ['generation', { launchId: 'replacement' }],
  ['birth', { owner: { ...deadOwner, birth: 'unknown-birth' } }],
  ['live owner', { owner: { pid: process.pid, birth: deadOwner.birth } }],
])
  test(`rejects a retirement request with mismatched ${label}`, (t) => {
    const f = fixture(t),
      before = fs.readFileSync(f.file, 'utf8');
    assert.equal(driver.retireUnstarted({ ...f.request, ...patch }), false, label);
    assert.equal(bytes(f), before, label);
    assert.equal(seats(f).length, 1, label);
  });
for (const [label, patch] of [
  ['native id', { threadId: 'native' }],
  ['holder pid', { holderPid: process.pid }],
  ['native creation', { nativeCreationPending: { endpoint: 'synthetic' } }],
  ['missing birth', { launcherProcess: null }],
])
  test(`retains a started or unproved record with ${label}`, (t) => {
    const f = fixture(t);
    registry.writeSession({ ...f.record, ...patch }, f.env);
    const before = fs.readFileSync(f.file, 'utf8');
    assert.equal(driver.retireUnstarted(f.request), false, label);
    assert.equal(bytes(f), before, label);
  });
for (const [label, content] of [
  ['malformed', '{'],
  ['live', JSON.stringify({ pid: process.pid })],
  ['unknown pid', JSON.stringify({ pid: 'unknown' })],
])
  test(`retains the record on a holder lock that is ${label}`, (t) => {
    const f = fixture(t),
      lock = path.join(registry.sessionsDir(f.env), sessionKey(f.request.ref) + '.lock');
    fs.writeFileSync(lock, content);
    assert.equal(driver.retireUnstarted(f.request), false, label);
    assert.ok(fs.existsSync(f.file), label);
  });
test('retirement rechecks the record version before deletion', (t) => {
  const changed = fixture(t),
    read = fs.readFileSync;
  let reads = 0;
  try {
    fs.readFileSync = (file, ...args) => {
      if (String(file) === changed.file && ++reads === 2)
        fs.writeFileSync(file, JSON.stringify({ ...changed.record, launchId: 'replacement' }));
      return read(file, ...args);
    };
    syncBuiltinESMExports();
    assert.equal(driver.retireUnstarted(changed.request), false);
    assert.equal(JSON.parse(bytes(changed)).launchId, 'replacement');
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
});
test('EPERM keeps a possibly live holder and its capacity', (t) => {
  const denied = fixture(t),
    kill = process.kill;
  registry.writeSession({ ...denied.record, holderPid: 2147483646 }, denied.env);
  try {
    process.kill = (pid, signal) => {
      if (pid === 2147483646 && signal === 0) throw Object.assign(new Error('synthetic EPERM'), { code: 'EPERM' });
      return kill(pid, signal);
    };
    assert.equal(driver.reservationState(denied.request), 'alive', 'EPERM retains capacity');
    assert.equal(driver.retireUnstarted(denied.request), false);
  } finally {
    process.kill = kill;
  }
});
test('exact unstarted ownership allows retirement', (t) => {
  const positive = fixture(t);
  assert.equal(driver.retireUnstarted(positive.request), true);
  assert.equal(fs.existsSync(positive.file), false);
});
