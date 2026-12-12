import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  withDirLock,
  withDirLockAsync,
  withSynchronousAuthority,
  requireSynchronousAuthority,
} from '../dist/fs/lock.js';
import { makeSandbox } from './sandbox.mjs';

function fixture() {
  const root = makeSandbox('promptobus-service-operation-locks-');
  const occupied = path.join(root, 'occupied');
  const own = path.join(root, 'own');
  mkdirSync(occupied);
  writeFileSync(path.join(occupied, 'owner'), JSON.stringify({ pid: process.pid, nonce: 'foreign-live' }));
  const options = {
    waitMs: 8,
    retryMs: 1,
    onMissing: () => new Error('fixture missing'),
    onBusy: (_owner, waited) => Object.assign(new Error('fixture busy'), { waited }),
  };
  function contend(immediate) {
    assert.throws(
      () => withDirLock(occupied, () => assert.fail('entered occupied lock'), options),
      (error) => {
        assert.equal(error.message, 'fixture busy');
        assert.ok(
          immediate ? error.waited < options.waitMs : error.waited >= options.waitMs,
          `waited ${error.waited}ms, expected ${immediate ? 'less than' : 'at least'} ${options.waitMs}ms`,
        );
        return true;
      },
    );
  }
  return { contend, lock: (fn) => withDirLock(own, fn, options), hold: (fn) => withDirLockAsync(own, fn, options) };
}

test('managed contention refuses immediately before and after a nested effect', () => {
  const { contend, lock } = fixture();
  let effects = 0,
    fences = 0;
  const authorize = () => {
    fences++;
  };
  withSynchronousAuthority(authorize, () => contend(true));
  assert.equal(effects, 0);
  withSynchronousAuthority(authorize, () =>
    lock(() =>
      lock(() => {
        effects++;
        contend(true);
      }),
    ),
  );
  assert.equal(effects, 1);
  assert.ok(fences >= 4);
  contend(false);
});

test('each nested acquisition checks the record revision before the next effect', () => {
  const { lock } = fixture();
  let generation = 1;
  function authorize() {
    if (generation !== 1) throw new Error('record revision drift');
  }
  assert.throws(
    () =>
      withSynchronousAuthority(authorize, () =>
        lock(() => {
          generation++;
          lock(() => assert.fail('entered after revision drift'));
        }),
      ),
    /record revision drift/,
  );
});

test('a nested throw restores the previous authority only until synchronous return', async () => {
  const { contend } = fixture();
  const calls = [];
  const delayed = withSynchronousAuthority(
    () => calls.push('outer'),
    () => {
      assert.throws(
        () =>
          withSynchronousAuthority(
            () => calls.push('inner'),
            () => {
              throw new Error('owned synchronous throw');
            },
          ),
        /owned synchronous throw/,
      );
      requireSynchronousAuthority();
      return Promise.resolve().then(() => contend(false));
    },
  );
  requireSynchronousAuthority();
  assert.deepEqual(calls, ['outer', 'inner', 'outer']);
  await delayed;
  assert.deepEqual(calls, ['outer', 'inner', 'outer']);
});

test('an asynchronous holder cannot borrow synchronous reentrancy', async () => {
  const { lock, hold } = fixture();
  await hold(async () =>
    withSynchronousAuthority(
      () => {},
      () => {
        assert.throws(() => lock(() => {}), /asynchronous holder/);
      },
    ),
  );
});

test('a refused fence restores the ordinary lock wait without entering the operation', () => {
  const { contend } = fixture();
  assert.throws(
    () =>
      withSynchronousAuthority(
        () => {
          throw new Error('revision drift');
        },
        () => assert.fail('entered after refused fence'),
      ),
    /revision drift/,
  );
  contend(false);
});
