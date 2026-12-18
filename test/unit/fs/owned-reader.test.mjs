import '../../home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownedReader } from '../../../dist/fs/owned-reader.js';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
const nativeRealpath = process.platform === 'win32' ? realpathSync.native : realpathSync;

function makeTemp(t, prefix = 'promptobus-test-owned-reader-long-name-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function shortPathOf(dir) {
  if (process.platform !== 'win32') return dir;
  return execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${dir}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  }).trim();
}

test('ownedReader reads regular files, lists entries, and normalizes Windows 8.3 short paths', (t) => {
  const base = makeTemp(t);
  const store = path.join(base, 'store');
  const sub = path.join(store, 'nested');
  mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(sub, 'b.txt'), 'beta');
  writeFileSync(path.join(sub, 'a.txt'), 'alpha');

  const short = shortPathOf(store);
  const reader = ownedReader(short);
  const expectedRoot = nativeRealpath(store);
  assert.equal(reader.root, expectedRoot);
  if (process.platform === 'win32' && short !== expectedRoot) {
    assert.notEqual(reader.root, short);
  }

  assert.equal(reader.hasDirectory(path.join(reader.root, 'nested')), true);
  assert.equal(reader.hasDirectory(path.join(reader.root, 'missing')), false);
  assert.deepEqual(reader.names(path.join(reader.root, 'nested')), ['a.txt', 'b.txt']);
  assert.deepEqual(reader.names(path.join(reader.root, 'missing')), []);
  assert.equal(reader.text(path.join(reader.root, 'nested', 'a.txt')), 'alpha');
  assert.equal(reader.text(path.join(reader.root, 'nested', 'missing.txt')), null);
});

test('ownedReader refuses directory junctions or symlinks at root and inside subdirectories', (t) => {
  const base = makeTemp(t);
  const outside = path.join(base, 'outside');
  const store = path.join(base, 'store');
  const rootLink = path.join(base, 'root-link');
  const subLink = path.join(store, 'sub-link');

  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'secret.txt'), 'outside-data');
  mkdirSync(store, { recursive: true });

  symlinkSync(outside, rootLink, dirLinkType);
  t.after(() => {
    try {
      unlinkSync(rootLink);
    } catch {
      // already removed
    }
  });
  assert.throws(() => ownedReader(rootLink), /store root is not an owned directory/);

  const reader = ownedReader(store);
  symlinkSync(outside, subLink, dirLinkType);
  t.after(() => {
    try {
      unlinkSync(subLink);
    } catch {
      // already removed
    }
  });
  assert.throws(() => reader.hasDirectory(path.join(reader.root, 'sub-link')), /owned regular-file boundary/);
  assert.throws(() => reader.names(path.join(reader.root, 'sub-link')), /owned regular-file boundary/);
  assert.throws(() => reader.text(path.join(reader.root, 'sub-link', 'secret.txt')), /owned regular-file boundary/);
});

test('ownedReader refuses path traversal and enforces per-file max and 32 MiB read budget', (t) => {
  const base = makeTemp(t);
  const store = path.join(base, 'store');
  const outsideFile = path.join(base, 'outside.txt');
  const smallFile = path.join(store, 'small.txt');
  const largeFile = path.join(store, 'large.bin');

  mkdirSync(store, { recursive: true });
  writeFileSync(outsideFile, 'outside');
  writeFileSync(smallFile, '0123456789');
  writeFileSync(largeFile, Buffer.alloc(17 * 1024 * 1024, 0x61));

  const reader = ownedReader(store);
  const root = reader.root;

  assert.throws(() => reader.text(path.join(root, '..', 'outside.txt')), /owned regular-file boundary/);
  assert.throws(() => reader.text(`${root}${path.sep}..${path.sep}outside.txt`), /owned regular-file boundary/);
  assert.throws(() => reader.text(outsideFile), /owned regular-file boundary/);
  assert.throws(() => reader.names(path.join(root, '..')), /owned regular-file boundary/);
  assert.throws(() => reader.hasDirectory(base), /owned regular-file boundary/);

  assert.throws(() => reader.text(path.join(root, 'small.txt'), 9), /owned regular-file boundary/);
  assert.equal(reader.text(path.join(root, 'small.txt'), 10), '0123456789');

  const max = 18 * 1024 * 1024;
  assert.equal(reader.text(path.join(root, 'large.bin'), max)?.length, 17 * 1024 * 1024);
  assert.throws(() => reader.text(path.join(root, 'large.bin'), max), /32 MiB read budget/);
  reader.resetBudget();
  assert.equal(reader.text(path.join(root, 'large.bin'), max)?.length, 17 * 1024 * 1024);
});
