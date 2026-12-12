import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createStandaloneHost } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { createTask, participantRecord, participantSessionPath, upsertParticipant } from '../lib/store.js';
import { recordVersion, sameRecordVersion } from '../lib/service-state.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

test(
  'managed launch resolves PATH at preparation',
  {
    skip:
      process.platform === 'win32' &&
      'This regression exercises POSIX PATH lookup; Windows resolution has its own fixtures',
  },
  async (t) => {
    const root = realpathSync(makeSandbox('pb-managed-path-')),
      bin = path.join(root, 'bin');
    const nativeStore = path.join(root, 'native-store'),
      dataHome = path.join(root, 'native-data');
    for (const directory of [bin, nativeStore, dataHome]) mkdirSync(directory);
    writeHostConfig(root, { tools: ['claude', 'opencode'] });
    const host = createStandaloneHost({ cwd: root }),
      home = host.promptobusHome(),
      task = 'path-t20261101-000000';
    createTask(home, { id: task, title: 'default Host bare executable capture' });
    for (const driver of [claudeDriver, opencodeDriver]) {
      await t.test(`${driver.id} uses only the captured executable path`, async () => {
        const name = driver.id,
          ref = `path-${name}`,
          address = `worker:${name}`,
          launchId = `${ref}-launch`,
          link = path.join(bin, name),
          image = realpathSync(process.execPath);
        symlinkSync(process.execPath, link);
        // A cwd entry is deliberately not the executable selected by the child's PATH.
        writeFileSync(path.join(root, name), '#!/bin/sh\nexit 94\n', { mode: 0o700 });
        const env = {
          ...process.env,
          PATH: bin,
          CLAUDE_CONFIG_DIR: nativeStore,
          XDG_DATA_HOME: dataHome,
          OPENCODE_DB: path.join(dataHome, 'owned.db'),
          PROMPTOBUS_OPENCODE_HOME: path.join(root, 'opencode-registry'),
        };
        const tool = host.resolveToolBin(name),
          file = participantSessionPath(home, task, address);
        if (name === 'claude') tool.version = '2.1.295';
        upsertParticipant(
          home,
          task,
          participantRecord(address, { harness: name, mode: 'managed', sessionRef: ref, sessionRecord: file }),
        );
        const original = new Error(`${name} reached its captured-image prelaunch seam`);
        let staged,
          revokes = 0,
          revoked = false,
          failure;
        const plan = {
          argv: name === 'claude' ? ['--bg', 'fixture prompt'] : ['serve', '--port', '0', '--hostname', '127.0.0.1'],
          files: [],
          cwd: root,
          env,
          prompt: 'fixture',
          holder: { password: 'fixture' },
          prelaunchBinding: { sessionRecord: file },
          service: {
            launchId,
            beforeStart: async (record) => {
              staged = JSON.parse(readFileSync(record, 'utf8'));
              throw original;
            },
            realize: async () => {
              throw new Error('prelaunch refusal must not realize');
            },
            revoke: async () => {
              if (!revoked) {
                revoked = true;
                revokes += 1;
              }
            },
          },
        };
        try {
          await driver.spawn(plan, {
            tool,
            host,
            home,
            task,
            address,
            ref,
            role: 'worker',
            cwd: root,
            env,
            persist: () => {},
          });
        } catch (error) {
          failure = error;
        }
        assert.ok(
          tool.bin === name &&
            failure === original &&
            revokes === 1 &&
            lstatSync(link).isSymbolicLink() &&
            staged?.nativeCommand.executable.file === image &&
            staged.nativeCommand.executable.file !== link &&
            staged.nativeCommand.executable.file !== path.join(root, name) &&
            staged.nativeCommand.executable.version === recordVersion(image).version &&
            sameRecordVersion(staged.nativeCommand.executable),
          `default Host bare ${name} resolves the actual child PATH before native creation` + ' — ' + failure?.stack,
        );

        const missing = { ...env, PATH: path.join(root, 'absent-path') };
        let reached = false;
        plan.env = missing;
        plan.service.beforeStart = async () => {
          reached = true;
        };
        try {
          await driver.spawn(plan, {
            tool,
            host,
            home,
            task,
            address,
            ref,
            role: 'worker',
            cwd: root,
            env: missing,
            persist: () => {},
          });
        } catch {
          /* Missing PATH must refuse before the creation seam. */
        }
        assert.ok(!reached, `missing ${name} PATH entry cannot fall back to the executable in cwd`);
      });
    }
  },
);
