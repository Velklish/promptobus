import './home.mjs';
import { bounded } from './fixture-order.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { createStandaloneHost } from '../dist/host-index.js';
import * as store from '../lib/store.js';
import { REGISTRY } from '../lib/drivers.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import {
  liveReservations,
  launchDirectManagedDriver,
  occupiedSeats,
  reservationFile,
  reserveLiveSeat,
  reservedSpawn,
  recoverLiveSeat,
} from '../lib/live-reservation.js';

const root = fs.mkdtempSync(path.join(tmpdir(), 'promptobus-routing-live-reservation-'));
const childFile = fileURLToPath(new URL('./fixtures/live-reservation-child.mjs', import.meta.url));
let serial = 0;
function fixture(harness = 'codex', cap = 1) {
  const dir = path.join(root, String(++serial));
  fs.mkdirSync(dir);
  const host = createStandaloneHost({ cwd: dir });
  const home = host.promptobusHome(),
    task = 'synthetic-t20261110-000000';
  store.createTask(home, { id: task, title: 'Synthetic reservation', owner: 'synthetic-owner' });
  const owner = store.participantOf(store.readTask(home, task), 'orchestrator');
  store.upsertParticipant(home, task, { ...owner, sessionRef: 'synthetic-owner' });
  const overlay = path.join(dir, 'overlay.json');
  fs.writeFileSync(overlay, JSON.stringify({ schemaVersion: 2, caps: { liveParticipants: { [harness]: cap } } }));
  host.routingPaths = () => ({ overlays: [{ id: 'test', path: overlay, writable: true }] });
  const env = { ...process.env, [`PROMPTOBUS_${harness.toUpperCase()}_HOME`]: path.join(dir, harness) };
  Object.assign(process.env, { [`PROMPTOBUS_${harness.toUpperCase()}_HOME`]: path.join(dir, harness) });
  return { dir, host, home, task, env, harness, overlay };
}
const reserve = (f, address = 'worker:first') =>
  reserveLiveSeat(f.host, f.home, f.task, address, f.harness, address.replace(':', '-'), f.env);
function caught(fn) {
  try {
    fn();
    return '';
  } catch (e) {
    return e.message;
  }
}
function editSeat(f, patch) {
  const seats = liveReservations(f.home, f.task);
  store.writeJsonAtomic(
    reservationFile(f.home, f.task),
    seats.map((s) => ({ ...s, ...patch })),
  );
}
async function waitFor(fn) {
  const until = Date.now() + 15000;
  while (!fn()) {
    if (Date.now() > until) throw new Error('synthetic fixture did not reach its checkpoint');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const deadIdentity = JSON.parse(
  spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {processIdentity} from ${JSON.stringify(new URL('../lib/service-state.js', import.meta.url).href)}; console.log(JSON.stringify(processIdentity(process.pid)))`,
    ],
    { encoding: 'utf8' },
  ).stdout,
);
const originalInspect = Object.fromEntries(Object.entries(REGISTRY.drivers).map(([h, d]) => [h, d.inspect]));
try {
  for (const harness of ['claude', 'cursor', 'codex', 'opencode']) {
    for (const cap of [1, 2]) {
      await test(`${harness} cap ${cap} admits exactly one concurrent launch`, async () => {
        const f = fixture(harness, cap);
        if (cap === 2) {
          const reg = createHarnessRegistry({ harness });
          reg.writeSession({ ref: 'attached', holderPid: process.pid, threadId: 'attached', state: 'alive' }, f.env);
          fs.writeFileSync(path.join(f.dir, 'attached.live'), 'synthetic');
          store.upsertParticipant(
            f.home,
            f.task,
            store.participantRecord('reporter', {
              harness,
              mode: 'attached',
              sessionRef: 'attached',
            }),
          );
        }
        const children = ['worker:first', 'reviewer:second', 'teamlead:third'].map((address) => {
          const child = spawn(
            process.execPath,
            [childFile, f.dir, f.home, f.task, harness, address, address.split(':')[0]],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let output = '';
          child.stdout.on('data', (c) => {
            output += c;
          });
          child.stderr.on('data', (c) => {
            output += c;
          });
          return {
            child,
            address,
            done: new Promise((resolve) => child.once('close', (code) => resolve({ code, output }))),
          };
        });
        try {
          await waitFor(() =>
            children.every((c) => fs.existsSync(path.join(f.dir, `${c.address.replace(':', '-')}.ready`))),
          );
          fs.writeFileSync(path.join(f.dir, 'go'), 'go');
          await waitFor(() =>
            children.every((c) => fs.existsSync(path.join(f.dir, `${c.address.replace(':', '-')}.result`))),
          );
          const results = children.map((c) =>
            JSON.parse(fs.readFileSync(path.join(f.dir, `${c.address.replace(':', '-')}.result`))),
          );
          assert.ok(
            results.filter((r) => r.launched).length === 1 &&
              results
                .filter((r) => !r.launched)
                .every(
                  (r) => r.error.includes(`caps.liveParticipants.${harness}=${cap}`) && r.error.includes(f.overlay),
                ),
            JSON.stringify(results),
          );
        } finally {
          fs.writeFileSync(path.join(f.dir, 'release'), 'release');
        }
        const outcomes = await Promise.all(children.map((c) => c.done));
        assert.ok(
          outcomes.every((r) => r.code === 0),
          JSON.stringify(outcomes),
        );
      });
    }
  }

  await test('Reclaim only after positive launcher death', () => {
    const f = fixture();
    reserve(f);
    assert.ok(
      caught(() => reserve(f, 'reviewer:next')),
      'live launcher retains a provisional seat even when its session is absent',
    );
    editSeat(f, { owner: { pid: 2147483646, birth: 'unknown-process-format' } });
    assert.ok(
      /Stop the launcher.*stop worker:first/s.test(caught(() => reserve(f))),
      'unknown launcher identity retains the seat and names owner recovery',
    );
    editSeat(f, { owner: deadIdentity });
    assert.ok(reserve(f).token, 'dead launcher before native start is recoverable without a child-link intent');
  });

  await test('Competing launchers cannot duplicate an address', async () => {
    const sameAddress = fixture('claude');
    const attempts = ['one', 'two'].map((attempt) => {
      const child = spawn(
        process.execPath,
        [
          childFile,
          sameAddress.dir,
          sameAddress.home,
          sameAddress.task,
          'claude',
          'worker:same',
          'worker',
          'same-assignment',
          attempt,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child.stdout.resume();
      child.stderr.resume();
      return { attempt, done: new Promise((resolve) => child.once('close', (code) => resolve(code))) };
    });
    try {
      await waitFor(() =>
        attempts.every((a) => fs.existsSync(path.join(sameAddress.dir, `worker-same-${a.attempt}.ready`))),
      );
      fs.writeFileSync(path.join(sameAddress.dir, 'go'), 'go');
      await waitFor(() =>
        attempts.every((a) => fs.existsSync(path.join(sameAddress.dir, `worker-same-${a.attempt}.result`))),
      );
      const results = attempts.map((a) =>
        JSON.parse(fs.readFileSync(path.join(sameAddress.dir, `worker-same-${a.attempt}.result`))),
      );
      assert.ok(
        results.filter((r) => r.launched).length === 1 &&
          results.some(
            (r) => !r.launched && /changed while its lift was planned|unresolved launch reservation/.test(r.error),
          ),
        JSON.stringify(results),
      );
    } finally {
      fs.writeFileSync(path.join(sameAddress.dir, 'release'), 'release');
    }
    assert.ok(
      (await Promise.all(attempts.map((a) => a.done))).every((code) => code === 0),
      'same-address synthetic launchers exit normally',
    );
  });
  let crashedPid;

  await test('Hard kill before linking retains recoverable intent', async () => {
    const crash = fixture();
    const killed = spawn(
      process.execPath,
      [childFile, crash.dir, crash.home, crash.task, 'codex', 'teamlead:crash', 'teamlead', 'kill-before-link'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let crashOutput = '';
    killed.stdout.on('data', (c) => {
      crashOutput += c;
    });
    killed.stderr.on('data', (c) => {
      crashOutput += c;
    });
    const killedOutcome = new Promise((resolve) => killed.once('close', (code, signal) => resolve({ code, signal })));
    await waitFor(() => fs.existsSync(path.join(crash.dir, 'teamlead-crash.ready')));
    fs.writeFileSync(path.join(crash.dir, 'go'), 'go');
    crashedPid = killed.pid;
    const ended = await killedOutcome;
    const interrupted = liveReservations(crash.home, crash.task)[0];
    assert.ok(
      ended.signal === 'SIGKILL' &&
        ended.code === null &&
        interrupted.owner.pid === killed.pid &&
        interrupted.phase === 'registered' &&
        interrupted.nativeId === 'teamlead-crash' &&
        !store.participantOf(store.readTask(crash.home, crash.task), 'teamlead:crash'),
      crashOutput,
    );
    assert.ok(
      reserve(crash, 'teamlead:crash').token,
      'retry after hard kill reclaims only the verified dead launcher and dead native fixture',
    );
  });

  for (const harness of ['codex', 'cursor', 'opencode']) {
    await test(`${harness} recovers only proven unstarted launches`, async () => {
      const unstarted = fixture(harness);
      const beforeStart = spawn(
        process.execPath,
        [
          childFile,
          unstarted.dir,
          unstarted.home,
          unstarted.task,
          harness,
          'worker:crash',
          'worker',
          'kill-before-start',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      beforeStart.stdout.resume();
      beforeStart.stderr.resume();
      const beforeStartOutcome = new Promise((resolve) =>
        beforeStart.once('close', (code, signal) => resolve({ code, signal })),
      );
      await waitFor(() => fs.existsSync(path.join(unstarted.dir, 'worker-crash.ready')));
      fs.writeFileSync(path.join(unstarted.dir, 'go'), 'go');
      const unstartedEnd = await beforeStartOutcome;
      assert.ok(
        unstartedEnd.signal === 'SIGKILL' && liveReservations(unstarted.home, unstarted.task)[0].phase === 'reserved',
        `${harness} hard kill before native creation leaves a reserved seat and owned startup record`,
      );
      assert.ok(
        (await recoverLiveSeat(unstarted.host, unstarted.home, unstarted.task, 'worker:crash', unstarted.env)) &&
          !!reserve(unstarted, 'worker:crash').token,
        `${harness} owner recovery retires a proven unstarted record and permits safe retry`,
      );
    });
  }
  for (const patch of [
    { launchId: 'replacement' },
    { holderPid: process.pid },
    { nativeCreationPending: { endpoint: 'synthetic' } },
  ]) {
    await test(`Keep seat for ${Object.keys(patch)[0]}`, async (t) => {
      const f = fixture();
      reserve(f);
      editSeat(f, { owner: deadIdentity, launchId: 'synthetic-launch' });
      const registry = createHarnessRegistry({ harness: 'codex' });
      const record = {
        ref: 'worker-first',
        launchId: 'synthetic-launch',
        launcherPid: deadIdentity.pid,
        launcherProcess: deadIdentity,
        home: f.home,
        task: f.task,
        address: 'worker:first',
        threadId: null,
        holderPid: null,
        appPid: null,
        state: 'starting',
        ...patch,
      };
      registry.writeSession(record, f.env);
      const file = registry.sessionFile(record.ref, f.env),
        before = fs.readFileSync(file, 'utf8');
      const refuse = () => ({ ok: false, stopped: false });
      const stop = t.mock.method(REGISTRY.drivers.codex, 'stop', refuse);
      const bound = t.mock.method(REGISTRY.drivers.codex, 'stopBound', refuse);
      await assert.rejects(
        recoverLiveSeat(f.host, f.home, f.task, 'worker:first', f.env),
        /unstarted reservation proof/,
      );
      assert.equal(stop.mock.callCount(), 0);
      assert.equal(bound.mock.callCount(), 0);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(liveReservations(f.home, f.task).length, 1);
    });
  }

  for (const data of ['{', '{}']) {
    await test(`Malformed registry ${data} retains the seat`, () => {
      const f = fixture();
      reserve(f);
      editSeat(f, { owner: deadIdentity });
      const registry = createHarnessRegistry({ harness: 'codex' });
      registry.writeSession({ ref: 'worker-first' }, f.env);
      fs.writeFileSync(registry.sessionFile('worker-first', f.env), data);
      assert.ok(
        caught(() => reserve(f)),
        `incomplete Codex registry ${data} retains a dead-launcher reservation`,
      );
    });
  }
  for (const scope of ['directory', 'record']) {
    await test(`Unreadable ${scope} keeps the reservation`, () => {
      const f = fixture();
      reserve(f);
      editSeat(f, { owner: deadIdentity });
      const registry = createHarnessRegistry({ harness: 'codex' });
      registry.writeSession({ ref: 'worker-first', state: 'dead', threadId: 'synthetic-thread' }, f.env);
      const target = scope === 'directory' ? registry.sessionsDir(f.env) : registry.sessionFile('worker-first', f.env);
      const key = scope === 'directory' ? 'readdirSync' : 'readFileSync',
        original = fs[key];
      try {
        fs[key] = (file, ...args) => {
          if (String(file) === target)
            throw Object.assign(new Error('synthetic unreadable observation'), { code: 'EACCES' });
          return original(file, ...args);
        };
        syncBuiltinESMExports();
        assert.ok(
          caught(() => reserve(f)),
          `unreadable Codex ${scope} cannot reclaim a dead-launcher reservation`,
        );
      } finally {
        fs[key] = original;
        syncBuiltinESMExports();
      }
    });
  }

  await test('Malformed neighboring liveness preserves homes', () => {
    const malformedOther = fixture();
    reserve(malformedOther);
    editSeat(malformedOther, { owner: deadIdentity });
    createHarnessRegistry({ harness: 'codex' }).writeSession(
      { ref: 'unrelated', holderPid: 'malformed' },
      malformedOther.env,
    );
    assert.ok(
      caught(() => reserve(malformedOther)),
      'malformed liveness in another Codex record makes the reservation observation incomplete',
    );
  });

  await test('Positive native death releases the seat', () => {
    const linked = fixture();
    reserve(linked);
    editSeat(linked, { owner: deadIdentity, phase: 'registered', nativeId: 'synthetic-thread' });
    assert.ok(
      reserve(linked).token,
      'verified native death after registration reclaims a seat before child-link intent',
    );
  });
  for (const complete of [true, false]) {
    await test(`Codex home sweep with complete registry = ${complete}`, () => {
      const f = fixture();
      reserve(f);
      editSeat(f, { owner: deadIdentity, phase: 'launching', launchId: 'owned-launch' });
      createHarnessRegistry({ harness: 'codex' }).writeSession(
        {
          ref: 'worker-first',
          launchId: 'owned-launch',
          state: 'starting',
          threadId: null,
          holderPid: deadIdentity.pid,
          appPid: complete ? crashedPid : null,
        },
        f.env,
      );
      const result = caught(() => reserve(f));
      assert.ok(
        complete ? result === '' : result !== '',
        complete
          ? 'known dead holder and app process recover an interrupted unbound Codex launch'
          : 'unknown app process retains an interrupted unbound Codex launch',
      );
    });
  }

  await test('Late registration retains admission through concurrent Stop', async (t) => {
    const delayed = fixture('claude');
    let view = { state: 'gone', id: null };
    const driver = REGISTRY.drivers.claude;
    t.mock.method(driver, 'inspect', () => view);
    reserve(delayed);
    editSeat(delayed, { owner: deadIdentity, phase: 'launching' });
    assert.ok(
      caught(() => reserve(delayed, 'reviewer:next')),
      'dead Claude launcher with registration still absent cannot release its seat',
    );
    view = { state: 'alive', id: 'late-session' };
    assert.ok(
      caught(() => reserve(delayed, 'teamlead:next')),
      'delayed Claude registration after launcher death cannot admit an extra lift',
    );
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const fallback = t.mock.method(driver, 'stop', () => assert.fail('Unexpected unbound Claude Stop'));
    const bound = t.mock.method(driver, 'stopBound', async (ref, selection) => {
      const { verify, ...binding } = selection;
      verify();
      entered.resolve({ ref, ...binding });
      await release.promise;
      view = { state: 'gone', id: null };
      return { ok: true, stopped: true };
    });
    let recovered;
    const recovering = recoverLiveSeat(delayed.host, delayed.home, delayed.task, 'worker:first', delayed.env);
    try {
      const call = await bounded('Claude stopBound entry', Promise.race([entered.promise, recovering]), 5000);
      assert.deepEqual(call, {
        ref: 'worker-first',
        home: delayed.home,
        task: delayed.task,
        address: 'worker:first',
        launchId: null,
        sessionId: null,
      });
      assert.match(
        caught(() => reserve(delayed, 'reviewer:during-stop')),
        /caps.liveParticipants.claude=1/,
      );
    } finally {
      release.resolve();
      recovered = await recovering;
    }
    assert.equal(recovered, true);
    assert.equal(bound.mock.callCount(), 1);
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(liveReservations(delayed.home, delayed.task).length, 0);
  });

  await test('direct reporters and approvers share the locked cap with teamleads, including unconfirmed and released seats', async () => {
    const f = fixture('codex');
    const registry = createHarnessRegistry({ harness: 'codex' });
    const ref = 'attached-teamlead';
    registry.writeSession({ ref, holderPid: process.pid, threadId: 'lead', state: 'alive' }, f.env);
    store.upsertParticipant(
      f.home,
      f.task,
      store.participantRecord('teamlead:alpha', { harness: 'codex', sessionRef: ref, mode: 'managed' }),
    );
    const seats = () => occupiedSeats(f.host, f.task, 'reporter', { codex: 1, cursor: 1 });
    assert.deepEqual(seats(), [{ harness: 'codex' }]);
    const launch = async (address, spawn) =>
      launchDirectManagedDriver(
        { id: 'codex', spawn },
        { argv: [], files: [] },
        {
          host: f.host,
          home: f.home,
          task: f.task,
          address,
          ref: address,
          env: f.env,
          role: address.split(':')[0],
          persist: () => {},
        },
      );
    for (const address of ['reporter', 'approver:main'])
      await assert.rejects(
        launch(address, () => assert.fail('launch exceeded cap')),
        /caps.liveParticipants.codex=1/,
      );
    registry.writeSession({ ref, holderPid: Number.MAX_SAFE_INTEGER, threadId: 'lead', state: 'dead' }, f.env);
    assert.deepEqual(seats(), []);
    await assert.rejects(
      launch('reporter', async (plan) => {
        assert.equal(liveReservations(f.home, f.task).length, 1);
        await assert.rejects(
          launch('approver:main', () => assert.fail('overlap')),
          /caps.liveParticipants.codex=1/,
        );
        plan.liveSeat.stopped();
        throw new Error('test release');
      }),
      /test release/,
    );
    assert.equal(liveReservations(f.home, f.task).length, 0);
  });
  for (const stopped of [false, true]) {
    await test(`Failed lift releases only with stop proof = ${stopped}`, async () => {
      const f = fixture('opencode');
      const plan = { argv: [], files: [], mcpConfig: null, settings: null };
      const driver = {
        id: 'opencode',
        spawn: async (plan) => {
          plan.liveSeat.starting();
          if (stopped) plan.liveSeat.stopped();
          throw new Error('synthetic failed lift');
        },
      };
      try {
        await reservedSpawn(driver, plan, {
          host: f.host,
          home: f.home,
          task: f.task,
          address: 'worker:first',
          ref: 'worker-first',
          role: 'worker',
          env: f.env,
          cwd: f.dir,
          tool: { ok: true, bin: 'synthetic' },
          persist: () => {},
        });
      } catch {}
      assert.equal(
        liveReservations(f.home, f.task).length,
        stopped ? 0 : 1,
        stopped
          ? 'confirmed failed OpenCode cleanup frees the seat for safe retry'
          : 'live but unbound launch failure retains its seat',
      );
      if (!stopped)
        assert.ok(
          caught(() => reserve(f, 'reviewer:next')).includes('caps.liveParticipants.opencode=1'),
          'unbound native failure prevents another launch at the cap',
        );
    });
  }
} finally {
  for (const [h, inspect] of Object.entries(originalInspect)) REGISTRY.drivers[h].inspect = inspect;
  fs.rmSync(root, { recursive: true, force: true });
}
