import './home.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOwnedServiceSweepStand } from './owned-service-sweep-stand.mjs';
import {
  LIVE_SERVICE_PREFIXES,
  SERVICE_FIXTURE_OWNER,
  makeServiceTestDirectory,
  needsServiceCleanup,
  testSocketParent,
} from './service-test-directory.mjs';
import { listenTestSocket, makeSandbox, writeHostConfig } from './sandbox.mjs';
import { sweepTestSandboxes, sweepTestServiceHomes, sweepTestSockets } from './tmpdir-sweep.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { stopWorkspaceService } from '../lib/service-client.js';
import { processIdentity, processState, servicePaths } from '../lib/service-state.js';
import { RUN_OWNER_FILE, runOwnerIsDead } from '../scripts/canary-runs.mjs';

const source = (name) => pathToFileURL(path.resolve(name)).href;

const unix = { skip: !['darwin', 'linux'].includes(process.platform) && 'requires darwin or linux' };

function stand(t) {
  const root = makeOwnedServiceSweepStand();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('only an empty service fixture can omit the cleanup helper', () => {
  const base = makeSandbox('promptobus-shared-service-cleanup-');
  assert.equal(needsServiceCleanup(base), false);
  writeFileSync(path.join(base, SERVICE_FIXTURE_OWNER), '{}');
  assert.equal(needsServiceCleanup(base), false);
  const directory = path.join(base, 'a'.repeat(64));
  assert.equal(needsServiceCleanup(directory), true, 'an unavailable directory needs the helper diagnostic');
  mkdirSync(directory);
  assert.equal(needsServiceCleanup(base), true, 'even an incomplete service publication needs inspection');
  writeFileSync(path.join(directory, 'service.json'), '{}');
  assert.equal(needsServiceCleanup(base), true);
});

test('the service sweep stand belongs to its fixture process under the harness temporary root', (t) => {
  const socketRoot = stand(t);
  const owner = JSON.parse(readFileSync(path.join(socketRoot, RUN_OWNER_FILE), 'utf8'));

  assert.equal(path.dirname(socketRoot), realpathSync(os.tmpdir()));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.path, socketRoot);
});

test('owned service fixture selects PROMPTOBUS_TEST_SOCKET_PARENT or its controlled fallback', (t) => {
  const socketRoot = stand(t);
  const previousSocketParent = process.env.PROMPTOBUS_TEST_SOCKET_PARENT;

  t.after(() => {
    if (previousSocketParent === undefined) delete process.env.PROMPTOBUS_TEST_SOCKET_PARENT;
    else process.env.PROMPTOBUS_TEST_SOCKET_PARENT = previousSocketParent;
  });
  const fallback = path.join(socketRoot, 'f');
  mkdirSync(fallback, { mode: 0o700 });
  process.env.PROMPTOBUS_TEST_SOCKET_PARENT = socketRoot;
  const dir = makeServiceTestDirectory('pb-owned-service-', '', { fallback });
  const shortPath = path.join(socketRoot, 'pb-owned-service-XXXXXX', '0'.repeat(24) + '.sock');
  const expected = process.platform === 'win32' || Buffer.byteLength(shortPath) <= 100 ? socketRoot : fallback;

  assert.equal(path.dirname(dir), expected);
});

function age(dir) {
  const time = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(dir, time, time);
}
function marker(dir) {
  return JSON.parse(readFileSync(path.join(dir, SERVICE_FIXTURE_OWNER), 'utf8'));
}
function writePrivate(file, value) {
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
function writeMarker(dir, owner) {
  writePrivate(path.join(dir, SERVICE_FIXTURE_OWNER), owner);
}
function withFs(name, replacement, action) {
  const original = fs[name];
  fs[name] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  try {
    return action();
  } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
}
function departedHomes(roots, fallback) {
  const allocate = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { makeServiceTestDirectory } from ${JSON.stringify(source('test/service-test-directory.mjs'))};
      const [fallback, ...roots] = process.argv.slice(1);
      const allocate = temporary => makeServiceTestDirectory('pbsvc-', 'nested', { temporary, fallback });
      console.log(JSON.stringify(roots.map(allocate)));
    `,
      fallback,
      ...roots,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (allocate.status !== 0) throw new Error(`Could not allocate service homes: ${allocate.stderr || allocate.error}`);
  return JSON.parse(allocate.stdout);
}
function departedStage(temporary, fallback) {
  const allocate = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      import { makeServiceTestDirectory } from ${JSON.stringify(source('test/service-test-directory.mjs'))};
      const [temporary, fallback] = process.argv.slice(1);
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (dir, ...args) => {
        if (/^pbsvc-[A-Za-z0-9]{6}$/.test(path.basename(dir))) {
          fs.writeSync(1, path.join(path.dirname(dir), '.' + path.basename(dir)) + '\\n');
          process.exit(0);
        }
        return mkdir(dir, ...args);
      };
      syncBuiltinESMExports();
      makeServiceTestDirectory('pbsvc-', 'nested', { temporary, fallback });
      process.exitCode = 2;
    `,
      temporary,
      fallback,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (allocate.status !== 0)
    throw new Error(
      `Could not stop before publishing service fixture: ${allocate.stderr || allocate.error || allocate.status}`,
    );
  return { path: allocate.stdout.trim(), pid: allocate.pid };
}
async function startStandActor(temporary, standActors) {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { makeOwnedServiceSweepStand } from ${JSON.stringify(source('test/owned-service-sweep-stand.mjs'))};
      process.send(makeOwnedServiceSweepStand());
      process.on('disconnect', () => process.exit(0));
      setInterval(() => {}, 1000);
    `,
    ],
    { env: { ...process.env, TMPDIR: temporary }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const closed = once(child, 'close');
  standActors.push({ child, closed });
  const [directory] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
    closed.then(([code, signal]) => {
      throw new Error(`Stand actor exited before ownership: ${code ?? signal}`);
    }),
  ]);
  const identity = processIdentity(child.pid);
  const owner = JSON.parse(readFileSync(path.join(directory, RUN_OWNER_FILE), 'utf8'));
  if (!identity || path.dirname(directory) !== temporary || owner.path !== directory || owner.pid !== child.pid) {
    throw new Error('Stand actor did not claim its own disposable root');
  }
  return { child, closed, directory, identity };
}

test('a published name collision preserves the previous fixture and discards the unused stage', unix, (t) => {
  const collisionRoot = path.join(stand(t), 'collision');
  mkdirSync(collisionRoot, { mode: 0o700 });
  const occupied = path.join(collisionRoot, 'pbsvc-BUSY01');
  const occupiedPayload = path.join(occupied, 'payload');
  mkdirSync(occupied, { mode: 0o700 });
  writeFileSync(occupiedPayload, 'previous fixture');

  let injected = false;
  const collisionHome = withFs(
    'mkdtempSync',
    (allocate, prefix, ...args) => {
      if (injected || prefix !== path.join(collisionRoot, '.pbsvc-')) return allocate(prefix, ...args);
      injected = true;
      const staged = path.join(collisionRoot, '.pbsvc-BUSY01');
      mkdirSync(staged, { mode: 0o700 });
      return staged;
    },
    () => makeServiceTestDirectory('pbsvc-', '', { temporary: collisionRoot, fallback: collisionRoot }),
  );

  assert.ok(injected);
  assert.equal(path.dirname(collisionHome), collisionRoot);
  assert.notEqual(collisionHome, occupied);
  assert.equal(readFileSync(occupiedPayload, 'utf8'), 'previous fixture');
  assert.equal(marker(collisionHome).phase, 'published');
  assert.deepEqual(readdirSync(collisionRoot).sort(), ['pbsvc-BUSY01', path.basename(collisionHome)].sort());
});

function serviceRecords(root) {
  const home = path.join(root, '.promptobus');
  const host = createStandaloneHost({ cwd: root, home });
  function serviceFixture(dir) {
    const base = path.join(dir, 'nested');
    const paths = servicePaths(host, { PROMPTOBUS_SERVICE_HOME: base });
    mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    return paths;
  }
  function publish(dir, process) {
    const paths = serviceFixture(dir);
    writePrivate(paths.discovery, {
      schemaVersion: 1,
      root: paths.root,
      home: paths.home,
      runtime: 'fixture',
      version: 'fixture',
      url: 'http://127.0.0.1:12345/',
      process,
    });
    return paths;
  }

  return { serviceFixture, publish };
}

function populatePublished(short, long, fallback) {
  const homes = departedHomes([short, ...Array(14).fill(long)], fallback);
  const [
    late,
    fallbackDead,
    nestedListener,
    foreign,
    wrongInode,
    liveService,
    unknownService,
    pendingStartup,
    liveLock,
    fresh,
    admission,
    nativeLaunch,
    client,
    preLock,
    unknownRecord,
  ] = homes;
  writeMarker(foreign, marker(fallbackDead));
  writeMarker(wrongInode, { ...marker(fallbackDead), directory: wrongInode });
  const { serviceFixture, publish } = serviceRecords(short);
  const id = '00660066-0066-0066-0066-006600660066';
  const deadPaths = publish(fallbackDead, marker(fallbackDead).process);
  writePrivate(deadPaths.owner, { token: '1'.repeat(64) });
  for (const dir of [deadPaths.clients, deadPaths.sessions, deadPaths.requests, deadPaths.lock])
    mkdirSync(dir, { mode: 0o700 });
  writePrivate(path.join(deadPaths.lock, 'owner.json'), { ...marker(fallbackDead).process, nonce: id });
  publish(liveService, processIdentity(process.pid));
  publish(unknownService, { pid: process.pid, birth: 'unobservable' });
  const lockedPaths = publish(liveLock, marker(liveLock).process);
  mkdirSync(lockedPaths.lock, { mode: 0o700 });
  writePrivate(path.join(lockedPaths.lock, 'owner.json'), { ...processIdentity(process.pid), nonce: id });
  const admissionPaths = publish(admission, marker(admission).process);
  const admissionLock = path.join(admissionPaths.directory, 'root-admission.lock');
  mkdirSync(admissionLock, { mode: 0o700 });
  writePrivate(path.join(admissionLock, 'owner.json'), { ...processIdentity(process.pid), nonce: id });
  const launchPaths = publish(nativeLaunch, marker(nativeLaunch).process);
  writePrivate(path.join(launchPaths.directory, `standalone-launch-${id}.json`), {
    schemaVersion: 1,
    profile: 'fixture',
    nonce: id,
    phase: 'bound',
    root: launchPaths.root,
    home: launchPaths.home,
    cwd: launchPaths.root,
    runtime: 'fixture',
    process: processIdentity(process.pid),
    expiresAt: Date.now() + 60_000,
    clientId: null,
    nativeId: 'fixture-native',
    revoked: false,
    plan: null,
    resumeNativeId: null,
  });
  const clientPaths = publish(client, marker(client).process);
  mkdirSync(clientPaths.clients, { mode: 0o700 });
  writePrivate(path.join(clientPaths.clients, `${id}.json`), {
    schemaVersion: 1,
    id,
    token: '0'.repeat(64),
    runtime: 'fixture',
    cwd: clientPaths.root,
    env: {},
    files: null,
    lifetime: { kind: 'process', process: processIdentity(process.pid) },
  });
  const incomplete = serviceFixture(preLock);
  for (const dir of [incomplete.clients, incomplete.sessions, incomplete.requests]) mkdirSync(dir, { mode: 0o700 });
  const unknownPaths = publish(unknownRecord, marker(unknownRecord).process);
  writeFileSync(path.join(unknownPaths.directory, 'future-owner.json'), '{}', { mode: 0o600 });
  const pendingPaths = publish(pendingStartup, marker(pendingStartup).process);
  writeFileSync(path.join(pendingPaths.directory, 'startup-error.log'), '', { mode: 0o600 });
  const afterDiscovery = new Date(Date.now() + 1_000);
  utimesSync(path.join(pendingPaths.directory, 'startup-error.log'), afterDiscovery, afterDiscovery);

  return { homes, late, nestedListener, fresh, admission, nativeLaunch, client, preLock, unknownRecord, publish };
}

test('only abandoned staging directories are eligible for service sweep', unix, async (t) => {
  const short = makeOwnedServiceSweepStand();
  const fallback = path.join(short, 'f');
  const long = path.join(short, 'x'.repeat(100));
  const listener = createServer((socket) => socket.destroy());
  try {
    mkdirSync(fallback, { mode: 0o700 });
    mkdirSync(long, { mode: 0o700 });
    const shortStage = departedStage(short, short),
      fallbackStage = departedStage(long, fallback);
    const { path: unknownStage } = departedStage(short, fallback);
    const { path: liveStage } = departedStage(short, fallback);
    const { path: busyStage } = departedStage(short, fallback);
    writeMarker(unknownStage, { ...marker(unknownStage), process: { pid: process.pid, birth: 'unobservable' } });
    writeMarker(liveStage, { ...marker(liveStage), process: processIdentity(process.pid) });
    mkdirSync(path.join(busyStage, 'unexpected'));
    const { homes, late, nestedListener, fresh, admission, nativeLaunch, client, preLock, unknownRecord, publish } =
      populatePublished(short, long, fallback);
    const allocate = () => makeServiceTestDirectory('pbsvc-', '', { temporary: short, fallback });
    const live = allocate();
    const unknown = allocate();
    const unmarked = mkdtempSync(path.join(short, 'pbsvc-'));
    const publicDir = allocate();
    const liveScripts = LIVE_SERVICE_PREFIXES.map((prefix) =>
      makeServiceTestDirectory(prefix, 'service', { temporary: short, fallback }),
    );
    const linked = path.join(short, 'pbsvc-LINKED');
    symlinkSync(late, linked, 'dir');
    chmodSync(publicDir, 0o755);
    writeMarker(unknown, { ...marker(unknown), process: { pid: process.pid, birth: 'unobservable' } });

    const socket = path.join(nestedListener, 'nested', 'control.sock');
    mkdirSync(path.dirname(socket));
    const listening =
      Buffer.byteLength(socket) <= 100
        ? await listenTestSocket(listener, socket)
        : { ok: false, reason: 'owned temporary path exceeds the Unix socket budget' };
    const preserved = [
      ...homes.filter((dir) => dir !== fresh),
      live,
      unknown,
      unmarked,
      publicDir,
      unknownStage,
      liveStage,
      busyStage,
    ];
    const dirs = [...preserved, ...liveScripts, shortStage.path, fallbackStage.path];
    dirs.forEach(age);

    await t.test('interrupted service fixture allocation uses both controlled roots', () => {
      assert.equal(path.dirname(shortStage.path), short);
      assert.equal(path.dirname(fallbackStage.path), fallback);
      assert.equal(testSocketParent('pbsvc-', 'nested/control.sock', long, fallback), fallback);
    });
    await t.test('both allocators exited before publication with verifiable process birth identities', () => {
      for (const stage of [shortStage, fallbackStage]) {
        const identity = marker(stage.path).process;
        assert.equal(identity?.pid, stage.pid);
        assert.equal(processState(identity), 'dead');
        assert.ok(!existsSync(path.join(path.dirname(stage.path), path.basename(stage.path).slice(1))));
      }
    });
    await t.test('generic sweeps leave every aged service home, including an eligible one', () => {
      for (const parent of [short, fallback]) {
        assert.deepEqual(sweepTestSandboxes(parent), []);
        assert.deepEqual(sweepTestSockets(parent), []);
      }
      for (const dir of dirs) assert.ok(existsSync(dir), dir);
    });
    const held = [],
      refused = [];
    let latePaths,
      admissionStarted = false;
    const publishedMoves = [];
    const sweepWithLateAdmission = () =>
      withFs(
        'lstatSync',
        (stat, file, ...args) => {
          const before = stat(file, ...args);
          if (file === late && !admissionStarted) {
            admissionStarted = true;
            latePaths = publish(late, processIdentity(process.pid));
            writePrivate(latePaths.owner, { token: '2'.repeat(64) });
          }
          return before;
        },
        () => [short, fallback].flatMap((parent) => sweepTestServiceHomes(parent, { held, refused })),
      );
    const swept = withFs(
      'renameSync',
      (rename, from, to) => {
        if (dirs.includes(from) && !path.basename(from).startsWith('.')) publishedMoves.push(from);
        return rename(from, to);
      },
      sweepWithLateAdmission,
    );

    await t.test('verified-dead unpublished allocations are swept from both roots, not published homes', () => {
      assert.deepEqual(
        swept,
        [shortStage.path, fallbackStage.path].map((dir) => path.basename(dir)),
      );
      assert.ok(!existsSync(shortStage.path));
      assert.ok(!existsSync(fallbackStage.path));
    });
    await t.test(
      'published homes and live, unknown or nonempty staging directories stay at their original paths',
      () => {
        assert.deepEqual(held.toSorted(), preserved.map((dir) => path.basename(dir)).sort());
        assert.deepEqual(refused, []);
        for (const dir of preserved) assert.ok(existsSync(dir), dir);
      },
    );
    await t.test('a late admission during sweep keeps the original discovery and owner credential paths', () => {
      assert.deepEqual(publishedMoves, []);
      assert.ok(latePaths);
      assert.ok(existsSync(latePaths.discovery));
      assert.ok(existsSync(latePaths.owner));
      assert.ok(held.includes(path.basename(late)));
    });
    for (const [name, dir] of [
      ['live root-admission lock', admission],
      ['standalone launch of a live native process', nativeLaunch],
      ['client grant of a live native process', client],
      ['nested pre-lock startup with clients/sessions/requests only', preLock],
      ['unrecognized owner record', unknownRecord],
    ]) {
      await t.test(`an aged service home with ${name} is retained at its original path`, () => {
        assert.ok(existsSync(dir), dir);
        assert.ok(held.includes(path.basename(dir)), dir);
      });
    }
    await t.test(
      'the guarded sweep does not remove symlinks or handle separately owned live-script directories',
      () => {
        assert.ok(lstatSync(linked).isSymbolicLink());
        for (const dir of liveScripts) {
          assert.ok(existsSync(dir), dir);
          assert.equal(existsSync(path.join(dir, SERVICE_FIXTURE_OWNER)), false, dir);
        }
      },
    );
    await t.test('the guarded sweep does not touch a fresh service fixture with a dead creator', () => {
      assert.ok(existsSync(fresh));
      assert.ok(!held.includes(path.basename(fresh)));
    });
    await t.test(
      'a live nested listener is still reachable by its original path after sweep',
      { skip: listening.ok ? false : listening.reason },
      async () => {
        const connected = await new Promise((resolve) => {
          const peer = createConnection(socket);
          peer.once('connect', () => {
            peer.destroy();
            resolve(true);
          });
          peer.once('error', () => resolve(false));
        });

        assert.ok(connected);
      },
    );
    if (listener.listening) await new Promise((resolve) => listener.close(resolve));
    await t.test('closing the listener does not make the published home eligible for sweep', () => {
      assert.ok(!sweepTestServiceHomes(fallback).includes(path.basename(nestedListener)));
      assert.ok(existsSync(nestedListener));
    });
  } finally {
    if (listener.listening) await new Promise((resolve) => listener.close(resolve));
    rmSync(short, { recursive: true, force: true });
  }
});

test('a refused root read reports its path and EACCES, not an empty success', unix, (t) => {
  const deniedRoot = path.join(stand(t), 'denied');
  mkdirSync(deniedRoot, { mode: 0o700 });
  const readRefusals = [];
  const deniedSweep = withFs(
    'readdirSync',
    (original, dir, ...args) => {
      if (dir === deniedRoot) throw Object.assign(new Error('fixture denied root read'), { code: 'EACCES' });
      return original(dir, ...args);
    },
    () => sweepTestServiceHomes(deniedRoot, { refused: readRefusals }),
  );

  assert.deepEqual(deniedSweep, []);
  assert.deepEqual(readRefusals, [`${deniedRoot}: EACCES`]);
});

test('service sweep rechecks identity and staged contents after isolating each path', unix, async (t) => {
  const races = path.join(stand(t), 'races');
  mkdirSync(races, { mode: 0o700 });
  const [replaced, changed, next] = Array.from({ length: 3 }, () => departedStage(races, races).path);
  for (const dir of [replaced, changed, next]) age(dir);
  const prior = path.join(races, 'prior'),
    isolated = new Map(),
    raceHeld = [];
  const sweptRaces = withFs(
    'renameSync',
    (rename, from, to) => {
      if (from === replaced) {
        rename(from, prior);
        mkdirSync(from, { mode: 0o700 });
        writeFileSync(path.join(from, 'data'), 'replacement');
      }
      if (from === changed) writeFileSync(path.join(from, 'after-first-check'), 'new write');
      const result = rename(from, to);
      if ([replaced, changed, next].includes(from)) {
        isolated.set(from, to);
        mkdirSync(from, { mode: 0o700 });
        writeFileSync(path.join(from, 'data'), 'new path');
      }
      return result;
    },
    () => sweepTestServiceHomes(races, { held: raceHeld }),
  );
  const hasData = (dir, name, expected) =>
    !!dir && existsSync(path.join(dir, name)) && readFileSync(path.join(dir, name), 'utf8') === expected;

  await t.test('a replaced pathname keeps both generations and never overwrites the reoccupied path', () => {
    assert.ok(existsSync(path.join(prior, SERVICE_FIXTURE_OWNER)));
    assert.ok(hasData(isolated.get(replaced), 'data', 'replacement'));
    assert.ok(hasData(replaced, 'data', 'new path'));
    assert.ok(raceHeld.some((item) => item.includes(isolated.get(replaced))));
  });
  await t.test('an unexpected staging write after the first inspection keeps the data and reports its path', () => {
    assert.ok(hasData(isolated.get(changed), 'after-first-check', 'new write'));
    assert.ok(hasData(changed, 'data', 'new path'));
    assert.ok(existsSync(path.join(isolated.get(changed), SERVICE_FIXTURE_OWNER)));
    assert.ok(raceHeld.some((item) => item.includes(isolated.get(changed))));
  });
  await t.test('a quiet fixture is removed only under its isolated name, not its newly reoccupied path', () => {
    assert.deepEqual(sweptRaces, [path.basename(next)]);
    assert.ok(isolated.has(next));
    assert.ok(!existsSync(isolated.get(next)));
    assert.ok(hasData(next, 'data', 'new path'));
  });
});

function runSweep(short, runnerRoots) {
  const preload = path.join(short, 'runner-preload.mjs'),
    trace = path.join(short, 'runner-roots.jsonl');
  writeFileSync(
    preload,
    `
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const roots = ${JSON.stringify(runnerRoots)}, trace = ${JSON.stringify(trace)};
      const { realpathSync, readdirSync } = fs;
      const shared = realpathSync('/tmp');
      fs.realpathSync = Object.assign((file, ...args) => realpathSync(file === '/tmp' ? roots[1] : file, ...args), realpathSync);
      fs.readdirSync = (dir, ...args) => {
        if (dir === shared || dir === '/tmp') {
          fs.appendFileSync(trace, JSON.stringify({ blocked: dir }) + '\\n');
          throw new Error('Shared temporary root must not be scanned');
        }
        if (roots.includes(dir)) fs.appendFileSync(trace, JSON.stringify({ visited: dir }) + '\\n');
        return readdirSync(dir, ...args);
      };
      for (const name of ['rmSync', 'rmdirSync', 'unlinkSync']) {
        const remove = fs[name];
        fs[name] = (file, ...args) => {
          if (!roots.some(root => path.resolve(file).startsWith(root + path.sep))) {
            fs.appendFileSync(trace, JSON.stringify({ blocked: file }) + '\\n');
            throw new Error('Runner must not remove paths outside its private roots');
          }
          return remove(file, ...args);
        };
      }
      syncBuiltinESMExports();
    `,
  );
  const runnerEnv = {
    ...process.env,
    TMPDIR: runnerRoots[0],
    PROMPTOBUS_TEST_LEDGER: path.join(short, 'runner-ledger.jsonl'),
  };
  delete runnerEnv.NODE_OPTIONS;
  const runArgs = ['--import', preload, path.resolve('test/run.mjs'), '--files', 'kernel-read-shapes.test.mjs'];
  const runner = spawnSync(process.execPath, runArgs, { env: runnerEnv, encoding: 'utf8', timeout: 20_000 });
  const visits = existsSync(trace) ? readFileSync(trace, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
  const visited = [...new Set(visits.flatMap((item) => (item.visited ? [item.visited] : [])))].sort();
  const blocked = visits.flatMap((item) => (item.blocked ? [item.blocked] : []));

  return { runner, visited, blocked, runArgs };
}

test('runner separates fixture cleanup from live neighbours and shared directories', unix, async (t) => {
  const short = makeOwnedServiceSweepStand();
  const standActors = [];
  try {
    const runnerRoots = ['r1', 'r2'].map((name) => path.join(short, name));
    runnerRoots.forEach((dir) => mkdirSync(dir, { mode: 0o700 }));
    const dead = runnerRoots.map((temporary) => departedStage(temporary, temporary).path);
    const running = runnerRoots.map((temporary) =>
      makeServiceTestDirectory('pbsvc-', '', { temporary, fallback: temporary }),
    );
    const previousHomes = runnerRoots.map((temporary) => departedHomes([temporary], temporary)[0]);
    const foreignHomes = runnerRoots.map((temporary, index) => {
      const dir = mkdtempSync(path.join(temporary, 'pbsvc-'));
      writeMarker(dir, marker(previousHomes[index]));
      return dir;
    });
    [...dead, ...running, ...previousHomes, ...foreignHomes].forEach(age);

    await t.test('both legacy service allocators are dead but did not record a containment boundary', () => {
      for (const dir of previousHomes) {
        assert.equal(processState(marker(dir).process), 'dead');
        assert.equal(marker(dir).phase, 'published');
      }
    });
    const abrupt = await startStandActor(runnerRoots[0], standActors);
    const neighbour = await startStandActor(runnerRoots[0], standActors);
    for (const actor of [abrupt, neighbour]) {
      writeFileSync(path.join(actor.directory, 'payload'), 'owned test stand');
      age(actor.directory);
    }
    if (!abrupt.child.kill('SIGKILL')) throw new Error('Could not kill the owned stand actor');
    const [abruptCode, abruptSignal] = await abrupt.closed;
    const abruptDead = processState(abrupt.identity) === 'dead' && runOwnerIsDead(abrupt.directory);
    if (!abruptDead || abruptSignal !== 'SIGKILL') throw new Error('Stand actor terminal exit was not proved');

    const { runner, visited, blocked, runArgs } = runSweep(short, runnerRoots);
    const removed = dead.filter((dir) => !existsSync(dir));
    const heldByRunner = running.filter(existsSync);
    console.log(
      'isolated runner service sweep:',
      JSON.stringify({
        exe: process.execPath,
        args: runArgs,
        tmpdir: runnerRoots[0],
        exit: runner.status,
        visited,
        blocked,
        removed,
        held: heldByRunner,
        summary: runner.stdout
          ?.split('\n')
          .filter((line) => line.includes('service fixture') || line.includes('test files passed')),
      }),
    );

    await t.test(
      'the actual runner sweeps dead and keeps live fixtures in both controlled roots without scanning the shared root',
      () => {
        assert.equal(runner.status, 0, runner.error?.message || runner.stderr);
        assert.match(runner.stdout, /1\/1 test files passed/);
        assert.deepEqual(removed, dead);
        assert.deepEqual(heldByRunner, running);
        assert.deepEqual(blocked, []);
        assert.deepEqual(visited, runnerRoots);
      },
    );
    const publishedLine =
      runner.stdout?.split('\n').find((line) => line.includes('preserved published homes without containment proof')) ??
      '';

    await t.test(
      'the ordinary runner reports and retains live, legacy and foreign published homes in both roots',
      () => {
        for (const dir of [...running, ...previousHomes, ...foreignHomes]) {
          assert.ok(existsSync(dir), dir);
          assert.ok(publishedLine.includes(path.basename(dir)), publishedLine);
        }
      },
    );
    const liveNeighbour =
      processState(neighbour.identity) === 'alive' && existsSync(path.join(neighbour.directory, 'payload'));
    const abruptRemoved = !existsSync(abrupt.directory);
    console.log(
      'owned stand recovery:',
      JSON.stringify({
        abrupt: abrupt.directory,
        code: abruptCode,
        signal: abruptSignal,
        confirmedDead: abruptDead,
        removed: abruptRemoved,
        neighbour: neighbour.directory,
        liveNeighbour,
        runnerExit: runner.status,
      }),
    );

    await t.test('the next runner removes only the owned stand after SIGKILL and preserves the live neighbour', () => {
      assert.equal(abruptCode, null);
      assert.equal(abruptSignal, 'SIGKILL');
      assert.ok(abruptDead);
      assert.ok(abruptRemoved);
      assert.ok(liveNeighbour);
      assert.equal(runner.status, 0);
    });
  } finally {
    for (const { child } of standActors)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(standActors.map(({ closed }) => closed));
    rmSync(short, { recursive: true, force: true });
  }
});

test('a directly executed suite owns its diverted home and service', async (t) => {
  const root = makeSandbox('promptobus-shared-service-cleanup-');
  const home = path.join(root, '.promptobus');
  const receiptFile = path.join(root, 'receipt.json');
  const childFile = path.join(root, 'direct-cleanup.mjs');
  writeHostConfig(root, { tools: [] });
  writeFileSync(
    childFile,
    `
import { writeFileSync } from 'node:fs';
await import(${JSON.stringify(source('test/home.mjs'))});
const { ownedServiceFixture } = await import(${JSON.stringify(source('test/sandbox.mjs'))});
 const { startOwnedFixtureService } = await import(${JSON.stringify(source('test/owned-service-start.mjs'))});
 const { directory, discovery } = await startOwnedFixtureService(${JSON.stringify(root)}, ${JSON.stringify(home)}, ownedServiceFixture);
 writeFileSync(${JSON.stringify(receiptFile)}, JSON.stringify({
   directory, process: discovery.process,
  divertedHome: process.env.HOME, seal: process.env.PROMPTOBUS_TEST_PATH_SEAL
}), { mode: 0o600 });
`,
    { mode: 0o600 },
  );

  let receipt;
  try {
    const child = spawnSync(process.execPath, [childFile], {
      env: { ...process.env, HOME: os.userInfo().homedir },
      encoding: 'utf8',
      timeout: 30000,
    });
    if (existsSync(receiptFile)) receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));

    await t.test('a direct suite file starts an owned service under its diverted home', () => {
      assert.ok(receipt, child.stderr || child.error?.message);
      assert.notEqual(receipt.divertedHome, os.userInfo().homedir);
      assert.ok(receipt.seal.startsWith(receipt.divertedHome + path.sep));
    });
    await t.test('owned service teardown finishes before direct-file home and PATH removal', () => {
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
    });
    await t.test('direct-file exit removes its diverted home and sealed PATH', () => {
      assert.ok(!existsSync(receipt.divertedHome));
      assert.ok(!existsSync(receipt.seal));
    });
    await t.test('direct-file exit confirms its owned service process has exited', () => {
      assert.equal(processState(receipt.process), 'dead');
    });
    await t.test('successful owned service teardown removes its private service directory', () => {
      assert.ok(!existsSync(receipt.directory));
    });
  } finally {
    if (receipt && processState(receipt.process) !== 'dead') {
      const host = createStandaloneHost({ cwd: root, home });
      await stopWorkspaceService(host, { env: { ...process.env, PROMPTOBUS_SERVICE_HOME: receipt.directory } });
    }
    if (receipt) rmSync(receipt.directory, { recursive: true, force: true });
  }
});
