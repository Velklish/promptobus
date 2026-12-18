import '../../home.mjs';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { privateDirectory, readPrivate, writePrivate } from '../../../lib/service-state.js';

function makeTemp(t) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'promptobus-test-service-state-platform-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test(
  'win32 refuses privateDirectory, readPrivate, and writePrivate fail-closed without filesystem writes',
  { skip: process.platform !== 'win32' && 'win32-only fail-closed check' },
  (t) => {
    const root = makeTemp(t);
    const missingDir = path.join(root, 'nested', 'private');
    assert.throws(
      () => privateDirectory(missingDir),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          `Shared service requires an owned private directory without symbolic links: ${missingDir}`,
        );
        return true;
      },
    );
    assert.equal(existsSync(missingDir), false);
    assert.equal(existsSync(path.dirname(missingDir)), false);

    const missingFile = path.join(root, 'missing.json');
    assert.equal(readPrivate(missingFile), null);

    const existingFile = path.join(root, 'existing.json');
    writeFileSync(existingFile, JSON.stringify({ ok: true }));
    assert.throws(
      () => readPrivate(existingFile),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, `Shared service requires an owned private regular file: ${existingFile}`);
        return true;
      },
    );

    const targetFile = path.join(root, 'write.json');
    assert.throws(
      () => writePrivate(targetFile, { ok: true }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'Shared service private directory changed');
        return true;
      },
    );
    assert.equal(existsSync(targetFile), false);
  },
);

test(
  'POSIX privateDirectory refuses non-0700 directory and symlink',
  { skip: process.platform === 'win32' && 'POSIX mode and symlink check' },
  (t) => {
    const root = makeTemp(t);
    const wideDir = path.join(root, 'wide');
    mkdirSync(wideDir, { mode: 0o755 });
    chmodSync(wideDir, 0o755);
    assert.throws(
      () => privateDirectory(wideDir),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          `Shared service requires an owned private directory without symbolic links: ${wideDir}`,
        );
        return true;
      },
    );

    const ownedDir = path.join(root, 'owned');
    mkdirSync(ownedDir, { mode: 0o700 });
    chmodSync(ownedDir, 0o700);
    const linkDir = path.join(root, 'link');
    symlinkSync(ownedDir, linkDir);
    assert.throws(
      () => privateDirectory(linkDir),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          `Shared service requires an owned private directory without symbolic links: ${linkDir}`,
        );
        return true;
      },
    );
  },
);
