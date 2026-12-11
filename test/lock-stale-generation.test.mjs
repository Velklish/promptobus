import './home.mjs';
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSandbox } from './sandbox.mjs';
import { dropDeadLock, withDirLock, withDirLockAsync } from '../dist/fs/lock.js';

const root = makeSandbox('promptobus-lock-');
const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
const words = {
  waitMs: 0,
  onMissing: () => new Error('missing lock parent'),
  onBusy: (held) => new Error(`busy ${held?.pid ?? 'unknown'}`),
};
const owner = (lock, pid, nonce) => {
  mkdirSync(lock);
  writeFileSync(
    path.join(lock, 'owner'),
    JSON.stringify({ pid, nonce, session: null, since: new Date().toISOString() }),
  );
};
test('reclaim and release a dead owner', () => {
  const ordinary = path.join(root, 'ordinary');
  owner(ordinary, deadPid, 'dead-original');
  let entered = false;
  withDirLock(
    ordinary,
    () => {
      entered = true;
    },
    words,
  );
  assert.ok(entered && !existsSync(ordinary), 'an ordinary dead owner is reclaimed and the acquired lock is released');
});

test('delayed stale rename preserves the replacement', () => {
  const raced = path.join(root, 'raced');
  owner(raced, deadPid, 'dead-original');
  const rename = fs.renameSync;
  let armed = true;
  let movedLiveGeneration = false;
  fs.renameSync = (from, to) => {
    if (!armed || from !== raced) return rename(from, to);
    armed = false;
    // Both readers saw the dead generation. The competing reaper completes first,
    // and the next legitimate holder enters before the delayed rename resumes.
    if (dropDeadLock(raced)) {
      return withDirLock(
        raced,
        () => {
          const live = JSON.parse(readFileSync(path.join(raced, 'owner'), 'utf8'));
          rename(from, to);
          movedLiveGeneration = live.pid === process.pid && !existsSync(raced);
        },
        words,
      );
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    dropDeadLock(raced);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.ok(!movedLiveGeneration, 'a delayed stale reaper cannot move the replacement holder live generation');
});

test('holder release during claim creation retries', () => {
  const released = path.join(root, 'released-during-claim');
  owner(released, deadPid, 'dead-original');
  const mkdir = fs.mkdirSync;
  let claimArmed = true;
  fs.mkdirSync = (dir, options) => {
    if (!claimArmed || dir !== path.join(released, '.reclaim')) return mkdir(dir, options);
    claimArmed = false;
    dropDeadLock(released);
    return withDirLock(
      released,
      () => {
        mkdir(dir, options);
      },
      words,
    );
  };
  syncBuiltinESMExports();
  let releaseRaceError = '';
  try {
    dropDeadLock(released);
  } catch (error) {
    releaseRaceError = error.message;
  } finally {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
  }
  assert.ok(
    !releaseRaceError,
    'a replacement holder release during claim creation is retried without a filesystem error' +
      ' — ' +
      releaseRaceError,
  );
});

for (const asynchronous of [false, true]) {
  test(`an old ${asynchronous ? 'asynchronous' : 'synchronous'} finalizer preserves a replacement generation`, async () => {
    const lock = path.join(root, asynchronous ? 'async-release' : 'sync-release');
    const replace = () => {
      fs.renameSync(lock, `${lock}.old`);
      owner(lock, process.pid, 'replacement-generation');
    };
    if (asynchronous)
      await withDirLockAsync(
        lock,
        async () => {
          replace();
        },
        words,
      );
    else withDirLock(lock, replace, words);
    assert.ok(
      existsSync(lock) && JSON.parse(readFileSync(path.join(lock, 'owner'), 'utf8')).nonce === 'replacement-generation',
    );
  });
}

for (const live of [false, true]) {
  test(`${live ? 'a live' : 'a crashed'} reclaimer prevents automatic deletion of its claimed generation`, () => {
    const lock = path.join(root, live ? 'live-reclaimer' : 'crashed-reclaimer');
    owner(lock, deadPid, 'dead-original');
    const claim = path.join(lock, '.reclaim');
    owner(claim, live ? process.pid : deadPid, 'reclaimer-generation');
    const original = readFileSync(path.join(lock, 'owner'), 'utf8');
    const originalClaim = readFileSync(path.join(claim, 'owner'), 'utf8');
    let refusal = '';
    try {
      withDirLock(lock, () => {}, words);
    } catch (error) {
      refusal = error.message;
    }
    assert.ok(
      refusal &&
        existsSync(lock) &&
        existsSync(claim) &&
        readFileSync(path.join(lock, 'owner'), 'utf8') === original &&
        readFileSync(path.join(claim, 'owner'), 'utf8') === originalClaim,
      `${live ? 'a live' : 'a crashed'} reclaimer prevents automatic deletion of its claimed generation` +
        ' — ' +
        refusal,
    );
    if (!live)
      assert.ok(
        /reclamation/.test(refusal) && refusal.includes(claim) && refusal.includes('rm -r --'),
        'interrupted reclamation explains the addressed manual recovery' + ' — ' + refusal,
      );
    else
      assert.ok(
        refusal.includes(`live reclamation holder pid ${process.pid}`) && !refusal.includes('rm -r --'),
        'a live reclaimer refusal identifies its live pid and offers no removal command' + ' — ' + refusal,
      );
  });
}

test('partial reclamation needs manual recovery', () => {
  const missingOwner = path.join(root, 'claim-before-owner');
  owner(missingOwner, deadPid, 'dead-original');
  mkdirSync(path.join(missingOwner, '.reclaim'));
  let partialRefusal = '';
  try {
    withDirLock(missingOwner, () => {}, words);
  } catch (error) {
    partialRefusal = error.message;
  }
  assert.ok(
    /reclamation/.test(partialRefusal) && existsSync(path.join(missingOwner, '.reclaim')),
    'a crash before the claim owner write also refuses without deleting the generation' + ' — ' + partialRefusal,
  );

  // A claim made in a replacement LIVE parent cannot protect that parent's
  // lifetime: its ordinary holder may release while a delayed cleanup is pending.
});

test('cleanup preserves a competing live claim and its parent', async () => {
  const control = path.join(root, 'cleanup-control');
  mkdirSync(control);
  const lock = path.join(control, 'lock'),
    claim = path.join(lock, '.reclaim');
  owner(lock, deadPid, 'old-dead');
  const moduleUrl = pathToFileURL(path.resolve('dist/fs/lock.js')).href;
  const wait = (condition) => {
    const deadline = Date.now() + 10000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('cleanup fixture control timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  };
  const childBase = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
import {withDirLock,dropDeadLock} from ${JSON.stringify(moduleUrl)};
const lock=${JSON.stringify(lock)};
const wait=condition=>{const end=Date.now()+10000;while(!condition()){if(Date.now()>end)throw Error('child timeout');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}};
const words={waitMs:0,onMissing:()=>Error('missing'),onBusy:()=>Error('busy')};`;
  const liveReady = path.join(control, 'live-ready'),
    liveRelease = path.join(control, 'live-release');
  const reaperReady = path.join(control, 'reaper-ready'),
    reaperRelease = path.join(control, 'reaper-release');
  const mkdir = fs.mkdirSync,
    stat = fs.statSync;
  const actors = [];
  let armed = true,
    claimStats = 0,
    otherClaimPid = null;
  fs.mkdirSync = (dir, options) => {
    if (armed && dir === claim) {
      armed = false;
      dropDeadLock(lock);
      claimStats = 0;
      actors.push(
        spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            childBase +
              `withDirLock(lock,()=>{fs.writeFileSync(${JSON.stringify(liveReady)},'ready');wait(()=>fs.existsSync(${JSON.stringify(liveRelease)}))},words);`,
          ],
          { stdio: 'ignore' },
        ),
      );
      wait(() => existsSync(liveReady));
    }
    return mkdir(dir, options);
  };
  fs.statSync = (file, options) => {
    const result = stat(file, options);
    if (file === claim && ++claimStats === 2) {
      writeFileSync(liveRelease, 'release');
      wait(() => !existsSync(lock));
      const acquired = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        childBase + 'withDirLock(lock,()=>process.exit(0),words);',
      ]);
      if (acquired.status !== 0) throw new Error('new dead holder did not acquire');
      const reaper = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          childBase +
            `const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(from===lock){fs.writeFileSync(${JSON.stringify(reaperReady)},'ready');wait(()=>fs.existsSync(${JSON.stringify(reaperRelease)}))}return rename(from,to)};syncBuiltinESMExports();dropDeadLock(lock);`,
        ],
        { stdio: 'ignore' },
      );
      actors.push(reaper);
      wait(() => existsSync(reaperReady));
      otherClaimPid = JSON.parse(readFileSync(path.join(claim, 'owner'), 'utf8')).pid;
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    dropDeadLock(lock);
    assert.ok(
      otherClaimPid === null || existsSync(claim),
      'cleanup never removes a newer generation live reclaimer claim' +
        ' — ' +
        JSON.stringify({ otherClaimPid, claimStats }),
    );
    assert.ok(
      otherClaimPid === null && existsSync(claim),
      'a misplaced claim remains with its live parent until that holder releases' +
        ' — ' +
        JSON.stringify({ otherClaimPid, claimStats }),
    );
  } finally {
    fs.mkdirSync = mkdir;
    fs.statSync = stat;
    syncBuiltinESMExports();
    writeFileSync(liveRelease, 'release');
    writeFileSync(reaperRelease, 'release');
    for (const actor of actors)
      await new Promise((resolve) => {
        if (actor.exitCode !== null || actor.signalCode !== null) return resolve();
        const timer = setTimeout(() => actor.kill('SIGKILL'), 1000);
        actor.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
  }
  assert.ok(!existsSync(lock) && !existsSync(claim), 'ordinary live parent release removes its misplaced claim too');
});
