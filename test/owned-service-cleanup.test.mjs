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
import { check, skip } from './check.mjs';
import { makeOwnedServiceSweepStand } from './owned-service-sweep-stand.mjs';
import { SERVICE_FIXTURE_OWNER, makeServiceTestDirectory, testSocketParent } from './service-test-directory.mjs';
import { listenTestSocket, makeSandbox, writeHostConfig } from './sandbox.mjs';
import { sweepTestSandboxes, sweepTestServiceHomes, sweepTestSockets } from './tmpdir-sweep.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { stopWorkspaceService } from '../lib/service-client.js';
import { processIdentity, processState, servicePaths } from '../lib/service-state.js';
import { RUN_OWNER_FILE, runOwnerIsDead } from '../scripts/canary-runs.mjs';

const socketRoot = makeOwnedServiceSweepStand();
const previousSocketParent = process.env.PROMPTOBUS_TEST_SOCKET_PARENT;
try {
  const ownerFile = path.join(socketRoot, RUN_OWNER_FILE);
  const owner = existsSync(ownerFile) ? JSON.parse(readFileSync(ownerFile, 'utf8')) : null;
  check(
    'the service sweep stand belongs to its fixture process under the harness temporary root',
    path.dirname(socketRoot) === realpathSync(os.tmpdir()) && owner?.pid === process.pid && owner.path === socketRoot,
  );
  const fallback = path.join(socketRoot, 'f');
  mkdirSync(fallback, { mode: 0o700 });
  process.env.PROMPTOBUS_TEST_SOCKET_PARENT = socketRoot;
  const dir = makeServiceTestDirectory('pb-owned-service-', '', { fallback });
  try {
    const shortPath = path.join(socketRoot, 'pb-owned-service-XXXXXX', '0'.repeat(24) + '.sock');
    const expected = process.platform === 'win32' || Buffer.byteLength(shortPath) <= 100 ? socketRoot : fallback;
    check(
      'owned service fixture selects PROMPTOBUS_TEST_SOCKET_PARENT or its controlled fallback',
      path.dirname(dir) === expected,
      dir,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  if (previousSocketParent === undefined) delete process.env.PROMPTOBUS_TEST_SOCKET_PARENT;
  else process.env.PROMPTOBUS_TEST_SOCKET_PARENT = previousSocketParent;
  rmSync(socketRoot, { recursive: true, force: true });
}

const root = makeSandbox('promptobus-shared-service-cleanup-');
const home = path.join(root, '.promptobus');
const receiptFile = path.join(root, 'receipt.json');
const childFile = path.join(root, 'direct-cleanup.mjs');
const source = (name) => pathToFileURL(path.resolve(name)).href;

if (!['darwin', 'linux'].includes(process.platform)) {
  skip('service fixture sweep verifies process birth and Unix sockets', 'requires darwin or linux');
} else {
  const short = makeOwnedServiceSweepStand();
  const fallback = path.join(short, 'f');
  const long = path.join(short, 'x'.repeat(100));
  const listener = createServer((socket) => socket.destroy());
  const standActors = [];
  function age(dir) {
    const time = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(dir, time, time);
  }
  function marker(dir) {
    return JSON.parse(readFileSync(path.join(dir, SERVICE_FIXTURE_OWNER), 'utf8'));
  }
  function writeMarker(dir, owner) {
    writeFileSync(path.join(dir, SERVICE_FIXTURE_OWNER), JSON.stringify(owner), { mode: 0o600 });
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
    if (allocate.status !== 0)
      throw new Error(`Could not allocate service homes: ${allocate.stderr || allocate.error}`);
    return { allocate, homes: JSON.parse(allocate.stdout) };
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
  async function startStandActor(temporary) {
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
  try {
    mkdirSync(fallback, { mode: 0o700 });
    mkdirSync(long, { mode: 0o700 });
    const collisionRoot = path.join(short, 'collision');
    mkdirSync(collisionRoot, { mode: 0o700 });
    const occupied = path.join(collisionRoot, 'pbsvc-BUSY01');
    const occupiedPayload = path.join(occupied, 'payload');
    mkdirSync(occupied, { mode: 0o700 });
    writeFileSync(occupiedPayload, 'previous fixture');
    let injected = false,
      collisionHome,
      collisionError;
    try {
      collisionHome = withFs(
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
    } catch (error) {
      collisionError = error;
    }
    check(
      'a published name collision preserves the previous fixture and discards the unused stage',
      injected &&
        collisionHome &&
        path.dirname(collisionHome) === collisionRoot &&
        collisionHome !== occupied &&
        readFileSync(occupiedPayload, 'utf8') === 'previous fixture' &&
        marker(collisionHome).phase === 'published' &&
        readdirSync(collisionRoot).sort().join() === ['pbsvc-BUSY01', path.basename(collisionHome)].sort().join(),
      collisionError?.message,
    );

    const shortStage = departedStage(short, short),
      fallbackStage = departedStage(long, fallback);
    const { path: unknownStage } = departedStage(short, fallback);
    const { path: liveStage } = departedStage(short, fallback);
    const { path: busyStage } = departedStage(short, fallback);
    writeMarker(unknownStage, { ...marker(unknownStage), process: { pid: process.pid, birth: 'unobservable' } });
    writeMarker(liveStage, { ...marker(liveStage), process: processIdentity(process.pid) });
    mkdirSync(path.join(busyStage, 'unexpected'));
    const { homes } = departedHomes([short, ...Array(14).fill(long)], fallback);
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
    const live = makeServiceTestDirectory('pbsvc-', '', { temporary: short, fallback });
    const unknown = makeServiceTestDirectory('pbsvc-', '', { temporary: short, fallback });
    const unmarked = mkdtempSync(path.join(short, 'pbsvc-'));
    const publicDir = makeServiceTestDirectory('pbsvc-', '', { temporary: short, fallback });
    const liveScriptPrefix = 'pbcur-';
    const liveScript = makeServiceTestDirectory(liveScriptPrefix, 'service', { temporary: short, fallback });
    const linked = path.join(short, 'pbsvc-LINKED');
    symlinkSync(late, linked, 'dir');
    chmodSync(publicDir, 0o755);
    writeMarker(unknown, { ...marker(unknown), process: { pid: process.pid, birth: 'unobservable' } });
    writeMarker(foreign, marker(fallbackDead));
    writeMarker(wrongInode, { ...marker(fallbackDead), directory: wrongInode });
    const host = createStandaloneHost({ cwd: root, home });
    function serviceFixture(dir) {
      const base = path.join(dir, 'nested');
      const paths = servicePaths(host, { PROMPTOBUS_SERVICE_HOME: base });
      mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
      return paths;
    }
    function publish(dir, process) {
      const paths = serviceFixture(dir);
      writeFileSync(
        paths.discovery,
        JSON.stringify({
          schemaVersion: 1,
          root: paths.root,
          home: paths.home,
          runtime: 'fixture',
          version: 'fixture',
          url: 'http://127.0.0.1:12345/',
          process,
        }),
        { mode: 0o600 },
      );
      return paths;
    }
    const id = '00660066-0066-0066-0066-006600660066';
    const deadPaths = publish(fallbackDead, marker(fallbackDead).process);
    writeFileSync(deadPaths.owner, JSON.stringify({ token: '1'.repeat(64) }), { mode: 0o600 });
    for (const dir of [deadPaths.clients, deadPaths.sessions, deadPaths.requests, deadPaths.lock])
      mkdirSync(dir, { mode: 0o700 });
    writeFileSync(
      path.join(deadPaths.lock, 'owner.json'),
      JSON.stringify({ ...marker(fallbackDead).process, nonce: id }),
      { mode: 0o600 },
    );
    publish(liveService, processIdentity(process.pid));
    publish(unknownService, { pid: process.pid, birth: 'unobservable' });
    const lockedPaths = publish(liveLock, marker(liveLock).process);
    mkdirSync(lockedPaths.lock, { mode: 0o700 });
    writeFileSync(
      path.join(lockedPaths.lock, 'owner.json'),
      JSON.stringify({ ...processIdentity(process.pid), nonce: id }),
      { mode: 0o600 },
    );
    const admissionPaths = publish(admission, marker(admission).process);
    const admissionLock = path.join(admissionPaths.directory, 'root-admission.lock');
    mkdirSync(admissionLock, { mode: 0o700 });
    writeFileSync(
      path.join(admissionLock, 'owner.json'),
      JSON.stringify({ ...processIdentity(process.pid), nonce: id }),
      { mode: 0o600 },
    );
    const launchPaths = publish(nativeLaunch, marker(nativeLaunch).process);
    writeFileSync(
      path.join(launchPaths.directory, `standalone-launch-${id}.json`),
      JSON.stringify({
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
      }),
      { mode: 0o600 },
    );
    const clientPaths = publish(client, marker(client).process);
    mkdirSync(clientPaths.clients, { mode: 0o700 });
    writeFileSync(
      path.join(clientPaths.clients, `${id}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id,
        token: '0'.repeat(64),
        runtime: 'fixture',
        cwd: clientPaths.root,
        env: {},
        files: null,
        lifetime: { kind: 'process', process: processIdentity(process.pid) },
      }),
      { mode: 0o600 },
    );
    const incomplete = serviceFixture(preLock);
    for (const dir of [incomplete.clients, incomplete.sessions, incomplete.requests]) mkdirSync(dir, { mode: 0o700 });
    const unknownPaths = publish(unknownRecord, marker(unknownRecord).process);
    writeFileSync(path.join(unknownPaths.directory, 'future-owner.json'), '{}', { mode: 0o600 });
    const pendingPaths = publish(pendingStartup, marker(pendingStartup).process);
    writeFileSync(path.join(pendingPaths.directory, 'startup-error.log'), '', { mode: 0o600 });
    const afterDiscovery = new Date(Date.now() + 1_000);
    utimesSync(path.join(pendingPaths.directory, 'startup-error.log'), afterDiscovery, afterDiscovery);
    const socket = path.join(nestedListener, 'nested', 'control.sock');
    mkdirSync(path.dirname(socket));
    const listening =
      Buffer.byteLength(socket) <= 100
        ? await listenTestSocket(listener, socket)
        : { ok: false, reason: 'owned temporary path exceeds the Unix socket budget' };
    const dirs = [
      late,
      fallbackDead,
      nestedListener,
      foreign,
      wrongInode,
      liveService,
      unknownService,
      pendingStartup,
      liveLock,
      live,
      unknown,
      unmarked,
      publicDir,
      liveScript,
      admission,
      nativeLaunch,
      client,
      preLock,
      unknownRecord,
      shortStage.path,
      fallbackStage.path,
      unknownStage,
      liveStage,
      busyStage,
    ];
    dirs.forEach(age);
    check(
      'interrupted service fixture allocation uses both controlled roots',
      path.dirname(shortStage.path) === short &&
        path.dirname(fallbackStage.path) === fallback &&
        testSocketParent('pbsvc-', 'nested/control.sock', long, fallback) === fallback,
    );
    check(
      'both allocators exited before publication with verifiable process birth identities',
      [shortStage, fallbackStage].every(
        (stage) =>
          marker(stage.path).process?.pid === stage.pid &&
          processState(marker(stage.path).process) === 'dead' &&
          !existsSync(path.join(path.dirname(stage.path), path.basename(stage.path).slice(1))),
      ),
    );
    check(
      'generic sweeps leave every aged service home, including an eligible one',
      [short, fallback].every(
        (parent) => sweepTestSandboxes(parent).length === 0 && sweepTestSockets(parent).length === 0,
      ) && dirs.every(existsSync),
    );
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
            writeFileSync(latePaths.owner, JSON.stringify({ token: '2'.repeat(64) }), { mode: 0o600 });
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
    const preserved = [
      live,
      unknown,
      unmarked,
      publicDir,
      nestedListener,
      foreign,
      wrongInode,
      liveService,
      unknownService,
      pendingStartup,
      liveLock,
      admission,
      nativeLaunch,
      client,
      preLock,
      unknownRecord,
      fallbackDead,
      late,
      unknownStage,
      liveStage,
      busyStage,
    ];
    check(
      'verified-dead unpublished allocations are swept from both roots, not published homes',
      JSON.stringify(swept) ===
        JSON.stringify([shortStage.path, fallbackStage.path].map((dir) => path.basename(dir))) &&
        !existsSync(shortStage.path) &&
        !existsSync(fallbackStage.path),
      `swept: ${JSON.stringify(swept)}`,
    );
    check(
      'published homes and live, unknown or nonempty staging directories stay at their original paths',
      preserved.every((dir) => existsSync(dir) && held.includes(path.basename(dir))) &&
        held.length === preserved.length &&
        refused.length === 0,
      `held: ${JSON.stringify(held)} · refused: ${JSON.stringify(refused)}`,
    );
    check(
      'a late admission during sweep keeps the original discovery and owner credential paths',
      Boolean(
        latePaths &&
        existsSync(latePaths.discovery) &&
        existsSync(latePaths.owner) &&
        held.includes(path.basename(late)),
      ) && publishedMoves.length === 0,
      `attempted published moves: ${JSON.stringify(publishedMoves)}`,
    );
    for (const [name, dir] of [
      ['live root-admission lock', admission],
      ['standalone launch of a live native process', nativeLaunch],
      ['client grant of a live native process', client],
      ['nested pre-lock startup with clients/sessions/requests only', preLock],
      ['unrecognized owner record', unknownRecord],
    ]) {
      check(
        `an aged service home with ${name} is retained at its original path`,
        existsSync(dir) && held.includes(path.basename(dir)),
      );
    }
    check(
      'the guarded sweep does not remove symlinks or handle separately owned live-script directories',
      lstatSync(linked, { throwIfNoEntry: false })?.isSymbolicLink() &&
        existsSync(liveScript) &&
        !existsSync(path.join(liveScript, SERVICE_FIXTURE_OWNER)),
    );
    check(
      'the guarded sweep does not touch a fresh service fixture with a dead creator',
      existsSync(fresh) && !held.includes(path.basename(fresh)),
    );
    if (listening.ok) {
      const connected = await new Promise((resolve) => {
        const peer = createConnection(socket);
        peer.once('connect', () => {
          peer.destroy();
          resolve(true);
        });
        peer.once('error', () => resolve(false));
      });
      check('a live nested listener is still reachable by its original path after sweep', connected);
      await new Promise((resolve) => listener.close(resolve));
    } else skip('a live nested listener is still reachable by its original path after sweep', listening.reason);
    check(
      'closing the listener does not make the published home eligible for sweep',
      !sweepTestServiceHomes(fallback).includes(path.basename(nestedListener)) && existsSync(nestedListener),
    );

    const deniedRoot = path.join(short, 'denied');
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
    check(
      'a refused root read reports its path and EACCES, not an empty success',
      !deniedSweep.length && readRefusals.join() === `${deniedRoot}: EACCES`,
      readRefusals.join(),
    );

    const races = path.join(short, 'races');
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
    check(
      'a replaced pathname keeps both generations and never overwrites the reoccupied path',
      existsSync(path.join(prior, SERVICE_FIXTURE_OWNER)) &&
        hasData(isolated.get(replaced), 'data', 'replacement') &&
        hasData(replaced, 'data', 'new path') &&
        raceHeld.some((item) => item.includes(isolated.get(replaced))),
    );
    check(
      'an unexpected staging write after the first inspection keeps the data and reports its path',
      hasData(isolated.get(changed), 'after-first-check', 'new write') &&
        hasData(changed, 'data', 'new path') &&
        existsSync(path.join(isolated.get(changed) ?? races, SERVICE_FIXTURE_OWNER)) &&
        raceHeld.some((item) => item.includes(isolated.get(changed))),
    );
    check(
      'a quiet fixture is removed only under its isolated name, not its newly reoccupied path',
      sweptRaces.join() === path.basename(next) &&
        isolated.has(next) &&
        !existsSync(isolated.get(next)) &&
        hasData(next, 'data', 'new path'),
    );

    const runnerRoots = ['r1', 'r2'].map((name) => path.join(short, name));
    runnerRoots.forEach((dir) => mkdirSync(dir, { mode: 0o700 }));
    const dead = runnerRoots.map((temporary) => departedStage(temporary, temporary).path);
    const running = runnerRoots.map((temporary) =>
      makeServiceTestDirectory('pbsvc-', '', { temporary, fallback: temporary }),
    );
    const previousHomes = runnerRoots.map((temporary) => departedHomes([temporary], temporary).homes[0]);
    const foreignHomes = runnerRoots.map((temporary, index) => {
      const dir = mkdtempSync(path.join(temporary, 'pbsvc-'));
      writeMarker(dir, marker(previousHomes[index]));
      return dir;
    });
    [...dead, ...running, ...previousHomes, ...foreignHomes].forEach(age);
    check(
      'both legacy service allocators are dead but did not record a containment boundary',
      previousHomes.every((dir) => processState(marker(dir).process) === 'dead' && marker(dir).phase === 'published'),
    );
    const abrupt = await startStandActor(runnerRoots[0]);
    const neighbour = await startStandActor(runnerRoots[0]);
    for (const actor of [abrupt, neighbour]) {
      writeFileSync(path.join(actor.directory, 'payload'), 'owned test stand');
      age(actor.directory);
    }
    if (!abrupt.child.kill('SIGKILL')) throw new Error('Could not kill the owned stand actor');
    const [abruptCode, abruptSignal] = await abrupt.closed;
    const abruptDead = processState(abrupt.identity) === 'dead' && runOwnerIsDead(abrupt.directory);
    if (!abruptDead || abruptSignal !== 'SIGKILL') throw new Error('Stand actor terminal exit was not proved');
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
    const removed = dead.filter((dir) => !existsSync(dir));
    const heldByRunner = running.filter(existsSync);
    console.log(
      'isolated runner service sweep:',
      JSON.stringify({
        exe: process.execPath,
        args: runArgs,
        tmpdir: runnerEnv.TMPDIR,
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
    check(
      'the actual runner sweeps dead and keeps live fixtures in both controlled roots without scanning the shared root',
      runner.status === 0 &&
        /1\/1 test files passed/.test(runner.stdout) &&
        removed.length === 2 &&
        heldByRunner.length === 2 &&
        blocked.length === 0 &&
        JSON.stringify(visited) === JSON.stringify(runnerRoots),
      runner.stderr || runner.stdout,
    );
    const publishedLine =
      runner.stdout?.split('\n').find((line) => line.includes('preserved published homes without containment proof')) ??
      '';
    check(
      'the ordinary runner reports and retains live, legacy and foreign published homes in both roots',
      [...running, ...previousHomes, ...foreignHomes].every(
        (dir) => existsSync(dir) && publishedLine.includes(path.basename(dir)),
      ),
      publishedLine,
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
    check(
      'the next runner removes only the owned stand after SIGKILL and preserves the live neighbour',
      abruptCode === null &&
        abruptSignal === 'SIGKILL' &&
        abruptDead &&
        abruptRemoved &&
        liveNeighbour &&
        runner.status === 0,
    );
  } finally {
    for (const { child } of standActors)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(standActors.map(({ closed }) => closed));
    if (listener.listening) await new Promise((resolve) => listener.close(resolve));
    rmSync(short, { recursive: true, force: true });
  }
}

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
  check(
    'a direct suite file starts an owned service under its diverted home',
    !!receipt &&
      receipt.divertedHome !== os.userInfo().homedir &&
      receipt.seal.startsWith(receipt.divertedHome + path.sep),
    child.stderr || child.error?.message,
  );
  check(
    'owned service teardown finishes before direct-file home and PATH removal',
    child.status === 0 && !child.error,
    child.stderr || child.error?.message,
  );
  check(
    'direct-file exit removes its diverted home and sealed PATH',
    !!receipt && !existsSync(receipt.divertedHome) && !existsSync(receipt.seal),
  );
  check(
    'direct-file exit confirms its owned service process has exited',
    !!receipt && processState(receipt.process) === 'dead',
  );
  check(
    'successful owned service teardown removes its private service directory',
    !!receipt && !existsSync(receipt.directory),
  );
} finally {
  if (receipt && processState(receipt.process) !== 'dead') {
    const host = createStandaloneHost({ cwd: root, home });
    await stopWorkspaceService(host, { env: { ...process.env, PROMPTOBUS_SERVICE_HOME: receipt.directory } });
  }
  if (receipt) rmSync(receipt.directory, { recursive: true, force: true });
}
