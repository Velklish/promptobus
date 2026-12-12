import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { observeLifetime, spawnWaitingChild } from './service-evidence.mjs';
import { tmpdir } from 'node:os';
import { requireProcess } from '../lib/service-state.js';

test(
  'an exited child is dead before its parent reaps it',
  {
    skip: !['linux', 'darwin'].includes(process.platform) && 'This platform has no implemented process-birth observer',
  },
  async (t) => {
    const directory = mkdtempSync(path.join(realpathSync(tmpdir()), 'pb-exited-lifetime-'));
    const release = path.join(directory, 'release');
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const child = spawnWaitingChild(release);
    const exited = once(child, 'exit');
    try {
      const identity = requireProcess(child.pid);
      writeFileSync(release, 'exit');
      const value = observeLifetime(identity);
      assert.match(value.stat, /^Z/);
      assert.equal(value.synchronous, 'dead');
      assert.equal(value.asynchronous, 'dead');
      if (process.platform === 'darwin') {
        await t.test('Darwin uses protected tools and reports denied observation as unknown', () => {
          const bin = path.join(directory, 'bin');
          mkdirSync(bin);
          const marker = path.join(directory, 'actor-ps-used');
          writeFileSync(
            path.join(bin, 'ps'),
            '#!/bin/sh\nprintf forged > "$PB_ACTOR_PS_MARKER"\nprintf "ps: Operation not permitted\\n" >&2\nexit 1\n',
            { mode: 0o700 },
          );
          const parent = requireProcess();
          const alive = observeLifetime(parent, ['unavailable'], {
            ...process.env,
            PATH: bin,
            PB_ACTOR_PS_MARKER: marker,
          });
          assert.ok(!existsSync(marker), 'actor ps must not run');
          assert.equal(alive.synchronous, 'alive');
          assert.equal(alive.asynchronous, 'alive');
          const denied = observeLifetime(parent, ['denied']);
          assert.equal(denied.synchronous, 'unknown');
          assert.equal(denied.asynchronous, 'unknown');
        });
      }
    } finally {
      writeFileSync(release, 'exit');
      await exited;
      const reaped = spawnSync('ps', ['-p', String(child.pid), '-o', 'stat='], { encoding: 'utf8', timeout: 1000 });
      assert.ok(
        reaped.status === 1 && reaped.stdout.trim() === '',
        'the owned exited zombie is separately reaped before fixture teardown',
      );
    }
  },
);
