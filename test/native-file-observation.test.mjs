import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { processHasOpenFile } from '../lib/root-process.js';
import { requireProcess } from '../lib/service-state.js';

const source = readFileSync(new URL('../lib/root-process.js', import.meta.url), 'utf8');

await test('Darwin observer documents exact descriptor proof', () => {
  assert.ok(
    readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8').includes(
      '`/usr/sbin/lsof -b -p PID -FpiD`',
    ) &&
      readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8').includes(
        'failed or timed-out output\ncannot establish admission.',
      ),
    'Darwin file proof documents numeric descriptors and refusal of timed-out output',
  );
});
const observerSource = source.slice(source.indexOf('export async function processHasOpenFile')).replace('export ', '');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const observedFile = '/private/tmp/native-observation/store.db',
  observedProcess = { pid: 123, birth: 'current-birth' };
const output = 'p123\nf4\nD0x1\ni2\n';
const high = 2n ** 60n;

await test('High inode fixture distinguishes rounded values', () => {
  assert.ok(
    high !== high + 1n && Number(high) === Number(high + 1n),
    'precision fixture uses distinct exact inodes that collide as Numbers',
  );
});
for (const [name, result, expected, initialInode = 2n, finalInode = initialInode] of [
  ['exact high inode', { status: 0, error: null, stdout: output.replace('i2', `i${high}`) }, true, high],
  [
    'a different inode with the same Number',
    { status: 0, error: null, stdout: output.replace('i2', `i${high + 1n}`) },
    false,
    high,
  ],
  [
    'high-inode replacement after observation',
    { status: 0, error: null, stdout: output.replace('i2', `i${high}`) },
    false,
    high,
    high + 1n,
  ],
  ['completed observation', { status: 0, error: null, stdout: output }, true],
  ['timeout without output', { status: null, error: { code: 'ETIMEDOUT' }, stdout: '' }, false],
  ['timeout after matching output', { status: null, error: { code: 'ETIMEDOUT' }, stdout: output }, false],
  ['failed observation with matching output', { status: 1, error: null, stdout: output }, false],
  ['another process', { status: 0, error: null, stdout: output.replace('p123', 'p456') }, false],
  ['another device', { status: 0, error: null, stdout: output.replace('D0x1', 'D0x2') }, false],
  ['another inode', { status: 0, error: null, stdout: output.replace('i2', 'i3') }, false],
  [
    'device and inode from separate descriptors',
    { status: 0, error: null, stdout: 'p123\nf4\nD0x1\ni3\nf5\nD0x2\ni2\n' },
    false,
  ],
  [
    'another process after the requested process',
    { status: 0, error: null, stdout: 'p123\nf4\nD0x2\ni3\np456\nf5\nD0x1\ni2\n' },
    false,
  ],
  [
    'a mapped image without an open descriptor',
    { status: 0, error: null, stdout: output.replace('f4', 'ftxt') },
    false,
  ],
]) {
  await test(`Darwin open file proof: ${name}`, async () => {
    const calls = [],
      statOptions = [];
    const observe = await new AsyncFunction(
      'path',
      'process',
      'stat',
      'runAsync',
      'processStateAsync',
      `${observerSource}; return processHasOpenFile;`,
    )(
      path,
      { platform: 'darwin' },
      async (_file, options) => {
        statOptions.push(options);
        return { dev: 1n, ino: statOptions.length === 1 ? initialInode : finalInode };
      },
      async (command, args, options) => {
        calls.push({ command, args, options });
        return result;
      },
      async () => 'alive',
    );
    assert.ok(
      (await observe(observedProcess, observedFile)) === expected &&
        calls.length === 1 &&
        statOptions.length === 2 &&
        statOptions.every((options) => options.bigint === true) &&
        calls[0].options.timeoutMs === 2000 &&
        calls[0].command === '/usr/sbin/lsof' &&
        JSON.stringify(calls[0].args) === JSON.stringify(['-b', '-p', '123', '-FpiD']),
      JSON.stringify({ result, calls }),
    );
  });
}

if (!['darwin', 'linux'].includes(process.platform)) {
  test.skip('native database file descriptor proof: no implemented observer on this platform', () => {});
} else {
  await test('Only the current process holding the same inode proves ownership', async () => {
    const directory = makeServiceTestDirectory('pb-native-file-');
    const file = path.join(directory, 'store.db'),
      identity = requireProcess();
    writeFileSync(file, 'SQLite format 3\0', { mode: 0o600 });
    let fd;
    try {
      assert.ok(
        !(await processHasOpenFile(identity, file)),
        'a regular initialized-looking file alone is not an open native database proof',
      );
      fd = openSync(file, 'r+');
      assert.ok(await processHasOpenFile(identity, file), 'the exact live process holds the actual current file');
      if (process.platform === 'linux') {
        const stat = fsPromises.stat,
          physical = await stat(file, { bigint: true });
        for (const changed of [false, true]) {
          let targetReads = 0;
          const optionsSeen = [];
          fsPromises.stat = async (name, options) => {
            const actual = await stat(name, { bigint: true });
            optionsSeen.push(options?.bigint === true);
            let inode;
            if (name === file) inode = changed && ++targetReads > 1 ? high + 1n : high;
            else if (actual.dev === physical.dev && actual.ino === physical.ino) inode = high;
            else return options?.bigint ? actual : stat(name, options);
            return {
              ...actual,
              dev: options?.bigint ? physical.dev : Number(physical.dev),
              ino: options?.bigint ? inode : Number(inode),
            };
          };
          syncBuiltinESMExports();
          try {
            const opened = await processHasOpenFile(identity, file);
            assert.ok(
              opened === !changed && optionsSeen.length >= 2 && optionsSeen.every(Boolean),
              changed
                ? 'exact high-inode recheck refuses a replacement despite Number collision'
                : 'actual owned FD reaches detection with exact high-inode identity',
            );
          } finally {
            fsPromises.stat = stat;
            syncBuiltinESMExports();
          }
        }
      }
      assert.ok(
        !(await processHasOpenFile({ ...identity, birth: 'not-the-current-birth' }, file)),
        'a replaced process birth cannot borrow that file descriptor',
      );
      rmSync(file);
      writeFileSync(file, 'SQLite format 3\0', { mode: 0o600 });
      assert.ok(!(await processHasOpenFile(identity, file)), 'an old open inode cannot prove a replacement path');
      closeSync(fd);
      fd = undefined;
      assert.ok(!(await processHasOpenFile(identity, file)), 'a closed file cannot remain a native database proof');
      const traps = path.join(directory, 'traps'),
        marker = path.join(directory, 'forged-lsof-used');
      mkdirSync(traps);
      writeFileSync(
        path.join(traps, 'lsof'),
        '#!/bin/sh\nprintf forged >> "$PB_BAD_OBSERVER"\nprintf "p%s\\nn%s\\n" "$PB_FAKE_PID" "$PB_FAKE_FILE"\n',
        { mode: 0o700 },
      );
      const previous = {
        PATH: process.env.PATH,
        PB_BAD_OBSERVER: process.env.PB_BAD_OBSERVER,
        PB_FAKE_PID: process.env.PB_FAKE_PID,
        PB_FAKE_FILE: process.env.PB_FAKE_FILE,
      };
      try {
        Object.assign(process.env, {
          PATH: `${traps}${path.delimiter}${previous.PATH ?? ''}`,
          PB_BAD_OBSERVER: marker,
          PB_FAKE_PID: String(identity.pid),
          PB_FAKE_FILE: file,
        });
        assert.ok(
          !(await processHasOpenFile(identity, file)) && !existsSync(marker),
          'actor PATH cannot turn a closed file into an owned native FD',
        );
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
