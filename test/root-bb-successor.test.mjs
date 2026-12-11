import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { spawn } from 'node:child_process';
import childProcess from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { createRootAdmission } from '../lib/root-admission.js';
import { observeRootProcess } from '../lib/root-process.js';
import { requireCurrentNativeBinding } from '../lib/native-admission.js';
import {
  privateDirectory,
  processStateAsync,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-bb-successor-'));
const base = makeServiceTestDirectory('pb-bb-next-');
writeHostConfig(root, { tools: [] });
const binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const host = createStandaloneHost({ cwd: root, binPath, version }),
  env = { ...process.env, PROMPTOBUS_SERVICE_HOME: base };
const paths = servicePaths(host, env),
  admission = createRootAdmission(host, { env });
const child = spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)'], {
  stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
});
const closed = new Promise((resolve) => child.once('close', resolve));
let occupantChild = null,
  occupantClosed = null;
const originalSpawn = childProcess.spawn,
  originalRead = fsPromises.readFile,
  originalKill = process.kill;
const priorBirth = (birth) => {
  if (birth.startsWith('v2:linux:'))
    return birth.replace(/:(\d+)$/, (_, ticks) => `:${BigInt(ticks) > 0n ? BigInt(ticks) - 1n : 1n}`);
  const date = new Date(`${birth.slice('v2:darwin:utc-c:'.length)} GMT`);
  date.setUTCSeconds(date.getUTCSeconds() - 1);
  const [weekday, , month, year, time] = date.toUTCString().split(' ');
  return `v2:darwin:utc-c:${weekday.slice(0, -1)} ${month} ${date.getUTCDate()} ${time} ${year}`;
};
const noCreation = /First BB binding requires its approved ordinary creation/;
const priorLifetime = /BB successor requires positive exit of the exact prior native process lifetime/;
const staleProcess = /Root app-server process identity is unavailable or no longer current/;
try {
  await new Promise((resolve) => child.once('message', resolve));
  const oldProcess = await observeRootProcess(child.pid);
  if (!oldProcess) throw new Error('Owned BB predecessor fixture has no captured birth');
  await admission.approveProfile({ id: 'bb-native', nativeStore: root });
  const generation = { nativeThreadId: randomUUID(), appServer: oldProcess, nonce: randomUUID() };
  const lookup = async () => ({ complete: true, eligibility: 'eligible', bbThreadId: 'thr_owner' });
  let callbacks = 0;
  const realize = (generation) =>
    admission.realizeRoot({ profileId: 'bb-native', nativeStore: root, generation }, lookup, async () => {
      callbacks += 1;
    });
  await test('a complete BB correspondence alone cannot prove fresh native creation', async () => {
    await assert.rejects(realize(generation), noCreation);
    assert.equal(callbacks, 0);
  });
  // Seed a known new-version binding to exercise successor policy, not native genesis.
  writePrivate(path.join(paths.directory, 'native-admission.json'), {
    schemaVersion: 2,
    root: paths.root,
    home: paths.home,
    bindings: [
      {
        harness: 'codex',
        nativeStore: root,
        nativeId: generation.nativeThreadId,
        source: 'bb',
        runtime: runtimeIdentity(host),
        ownerKey: 'thr_owner',
        process: generation.appServer,
        nonce: generation.nonce,
        profile: 'bb-native',
      },
    ],
  });
  await realize(generation);
  const successor = { ...generation, appServer: requireProcess(), nonce: randomUUID() };
  await test('a fresh complete BB lookup cannot replace a still-live prior app-server', async () => {
    await assert.rejects(realize(successor), priorLifetime);
    assert.equal(callbacks, 1);
  });
  child.kill('SIGTERM');
  await closed;
  const receiptDirectory = path.join(paths.requests, `root-${generation.nonce}`, randomUUID());
  privateDirectory(receiptDirectory);
  const receiptFile = path.join(receiptDirectory, `${'a'.repeat(64)}.json`);
  writePrivate(receiptFile, { digest: 'owned-fixture', state: 'started', readOnly: false });
  await test('unknown predecessor mutation blocks BB generation succession after physical exit', async () =>
    await assert.rejects(realize(successor), /Native mutation outcome is uncertain/));
  writePrivate(receiptFile, {
    digest: 'owned-fixture',
    state: 'completed',
    readOnly: false,
    response: { ownedFixture: true },
  });
  const contenders = [successor, { ...successor, nonce: randomUUID() }];
  const outcomes = await Promise.allSettled(contenders.map(realize));
  await test('only one exact BB successor wins the existing owner transaction', () => {
    assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    assert.match(outcomes.find((result) => result.status === 'rejected').reason.message, priorLifetime);
    assert.equal(callbacks, 2);
  });
  const winner = contenders[outcomes.findIndex((result) => result.status === 'fulfilled')];
  await test('the exact new BB generation repeats without creating another successor', async () => {
    await realize(winner);
    const { bindings } = readPrivate(path.join(paths.directory, 'native-admission.json'));
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].nonce, winner.nonce);
    assert.deepEqual(bindings[0].process, winner.appServer);
    assert.equal(callbacks, 3);
  });
  await test('a delayed predecessor callback cannot become live after succession', async () => {
    await assert.rejects(realize(generation), staleProcess);
    assert.equal(callbacks, 3);
  });
  const otherOwner = async () => ({ complete: true, eligibility: 'eligible', bbThreadId: 'thr_foreign' });
  await test('a successor cannot change the canonical BB owner', async () =>
    assert.rejects(
      admission.realizeRoot(
        { profileId: 'bb-native', nativeStore: root, generation: { ...winner, nonce: randomUUID() } },
        otherOwner,
        async () => {},
      ),
      /BB successor cannot replace another origin, owner/,
    ));
  occupantChild = spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const ready = new Promise((resolve) => occupantChild.once('message', resolve));
  occupantClosed = new Promise((resolve) => occupantChild.once('close', resolve));
  await ready;
  const occupant = await observeRootProcess(occupantChild.pid);
  if (!occupant) throw new Error('Owned BB replacement occupant has no observable birth');
  const stateFile = path.join(paths.directory, 'root-admission', 'state.json'),
    ledgerFile = path.join(paths.directory, 'native-admission.json');
  const signals = [];
  process.kill = function (pid, signal) {
    if (pid === occupant.pid) {
      signals.push(signal);
      if (signal !== 0) throw new Error('BB admission must not signal the replacement occupant');
    }
    return originalKill.call(this, pid, signal);
  };
  for (const historyOnly of [false, true])
    for (const proof of ['alive', 'unknown', 'incomparable', 'ended']) {
      const previous = {
        nativeThreadId: randomUUID(),
        nonce: randomUUID(),
        appServer: {
          pid: occupant.pid,
          birth:
            proof === 'alive'
              ? occupant.birth
              : proof === 'incomparable'
                ? 'unscoped legacy birth'
                : priorBirth(occupant.birth),
        },
      };
      const stored = readPrivate(stateFile);
      stored.roots.push({ profileId: 'bb-native', bbThreadId: 'thr_owner', generation: previous });
      writePrivate(stateFile, stored);
      const oldBinding = {
        harness: 'codex',
        nativeStore: root,
        nativeId: previous.nativeThreadId,
        source: 'bb',
        runtime: runtimeIdentity(host),
        ownerKey: 'thr_owner',
        nonce: previous.nonce,
        process: previous.appServer,
        profile: 'bb-native',
      };
      if (!historyOnly) {
        const ledger = readPrivate(ledgerFile);
        ledger.bindings.push(oldBinding);
        writePrivate(ledgerFile, ledger);
      }
      if (proof === 'unknown') {
        childProcess.spawn = function (file, args, ...rest) {
          if (
            file === '/bin/ps' &&
            JSON.stringify(args) === JSON.stringify(['-p', String(occupant.pid), '-o', 'stat=', '-o', 'lstart='])
          )
            return originalSpawn.call(this, '/usr/bin/false', [], ...rest);
          return originalSpawn.call(this, file, args, ...rest);
        };
        fsPromises.readFile = async function (file, ...rest) {
          if (file === `/proc/${occupant.pid}/stat`)
            throw Object.assign(new Error('Owned observation unavailable'), { code: 'EACCES' });
          return originalRead.call(this, file, ...rest);
        };
        syncBuiltinESMExports();
      }
      const successor = { ...previous, appServer: requireProcess(), nonce: randomUUID() };
      signals.length = 0;
      const beforeCallbacks = callbacks,
        beforeLedger = readFileSync(ledgerFile, 'utf8');
      await test(`BB ${historyOnly ? 'unknown-history refusal' : 'ledger-successor'} guard follows ${proof} lifetime proof`, async () => {
        if (proof === 'ended' && !historyOnly) {
          await realize(successor);
          assert.equal(callbacks, beforeCallbacks + 1);
          const current = readPrivate(ledgerFile).bindings.find((entry) => entry.nativeId === previous.nativeThreadId);
          assert.equal(current.nonce, successor.nonce);
          assert.equal(current.previousNonce, previous.nonce);
          return;
        }
        await assert.rejects(realize(successor), historyOnly ? noCreation : priorLifetime);
        assert.equal(callbacks, beforeCallbacks);
        assert.equal(readFileSync(ledgerFile, 'utf8'), beforeLedger);
      });
      childProcess.spawn = originalSpawn;
      fsPromises.readFile = originalRead;
      syncBuiltinESMExports();
      if (proof === 'ended') {
        const title = historyOnly
          ? 'BB history without a binding leaves a reused occupant alive and untouched'
          : 'BB delayed old generation stays excluded while reused occupant remains alive and untouched';
        await test(title, async () => {
          assert.throws(() => requireCurrentNativeBinding(paths, oldBinding), /Native admission reservation is absent/);
          assert.equal(await processStateAsync(occupant), 'alive');
          assert.equal(signals.length, 0);
        });
        await test(
          historyOnly
            ? 'BB unknown historical ID cannot acquire first binding after a proved old lifetime ends'
            : 'BB old callback cannot revive the former lifetime after the successor',
          async () => assert.rejects(realize(previous), staleProcess),
        );
      }
    }
} finally {
  childProcess.spawn = originalSpawn;
  fsPromises.readFile = originalRead;
  process.kill = originalKill;
  syncBuiltinESMExports();
  if (occupantChild) {
    occupantChild.kill('SIGTERM');
    await occupantClosed;
  }
  child.kill('SIGTERM');
  await closed;
  rmSync(base, { recursive: true, force: true });
}
