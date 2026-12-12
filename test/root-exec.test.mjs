import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { writeRootExecPlan } from '../lib/launch-exec.js';

test(
  'root exec preserves PID and literal arguments while consuming its private plan',
  { skip: process.platform === 'win32' && 'The implementation requires a POSIX shell' },
  async (t) => {
    const base = realpathSync(makeSandbox('promptobus-test-root-exec-'));
    const directory = path.join(base, 'private');
    const output = path.join(base, 'result.json');
    const native = path.join(base, 'native.mjs');
    const secret = "value with 'quotes', $(touch NEVER), `literal`, $HOME\nand a second line";
    const args = ['a b', "single'quote", '$(touch NEVER)', 'a\nb', ''];
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
      native,
      `import{writeFileSync,existsSync}from'node:fs';
writeFileSync(process.env.RESULT,JSON.stringify({pid:process.pid,args:process.argv.slice(2),secret:process.env.ROOT_SECRET,
removed:process.env.ROOT_ANCESTOR,planExists:existsSync(process.env.PLAN)}));\n`,
    );
    try {
      const file = writeRootExecPlan(directory, {
        file: process.execPath,
        args: [native, ...args],
        env: { RESULT: output, ROOT_SECRET: secret, ROOT_ANCESTOR: null },
      });
      assert.ok(
        statSync(file).isFile() && (statSync(file).mode & 0o777) === 0o600,
        'the root exec plan is an owner-only regular file',
      );

      const child = spawn('/bin/sh', ['-c', '. "$1"', 'promptobus-launch', file], {
        cwd: base,
        env: { ...process.env, ROOT_ANCESTOR: 'foreign', PLAN: file },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const result = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
      assert.ok(
        result.code === 0 && result.signal === null,
        'the shell replaces itself with the selected native command' + ' — ' + stderr,
      );

      const receipt = JSON.parse(readFileSync(output, 'utf8'));
      assert.equal(receipt.pid, child.pid, 'the launched native process keeps the launcher PID without a Node proxy');
      assert.deepEqual(receipt.args, args, 'exec preserves every argument including empty strings and newlines');

      assert.ok(
        receipt.secret === secret && !receipt.args.includes(secret),
        'a private environment value reaches the process without becoming an argument',
      );

      assert.equal(receipt.removed, undefined, 'an inherited actor value is removed before exec');
      assert.ok(
        receipt.planExists === false && !existsSync(file),
        'the private plan is deleted before native execution',
      );
      assert.ok(!existsSync(path.join(base, 'NEVER')), 'shell syntax in arguments and private values stays literal');
      for (const [label, command] of [
        ['invalid environment name', { file: process.execPath, args: [], env: { 'BAD;touch NEVER': 'x' } }],
        ['NUL in an argument', { file: process.execPath, args: ['bad\0arg'], env: {} }],
        ['NUL in an environment value', { file: process.execPath, args: [], env: { BAD: 'bad\0value' } }],
      ]) {
        await t.test(`reject ${label} before writing a plan`, () => {
          assert.throws(() => writeRootExecPlan(directory, command));
        });
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);
