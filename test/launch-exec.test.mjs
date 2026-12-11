import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeRootExecPlan } from '../lib/launch-exec.js';

for (const failure of [false, true]) {
  test(
    failure
      ? 'private unlink failure refuses exec and redacts the plan'
      : 'one-shot exec preserves PID, cwd, arguments and stdin without exposing the plan',
    async (t) => {
      const root = makeServiceTestDirectory('pb-exec-');
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const directory = path.join(root, "plans with ' spaces");
      mkdirSync(directory, { mode: 0o700 });
      const native = path.join(root, 'native.mjs'),
        preload = path.join(root, 'unlink.cjs'),
        result = path.join(root, 'native.json');
      const consumed = path.join(root, 'consumed.json'),
        launcher = path.join(root, 'launcher.sh');
      const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        preload,
        `const fs=require('node:fs'),path=require('node:path');const unlink=fs.unlinkSync;
fs.unlinkSync=function(file){if(path.dirname(file)===${JSON.stringify(directory)}){
fs.writeFileSync(${JSON.stringify(consumed)},JSON.stringify({argvHasPath:[...process.argv,...process.execArgv].some(value=>value.includes(file))}),{mode:0o600});
if(process.env.PB_TEST_UNLINK_FAIL==='1')throw new Error('Private reference '+file);}
return unlink.call(fs,file);};
`,
      );
      writeFileSync(
        native,
        `import{readFileSync,writeFileSync}from'node:fs';
writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,cwd:process.cwd(),args:process.argv.slice(3),stdin:readFileSync(0,'utf8')}),{mode:0o600});
`,
      );
      const args = ['literal $(touch NEVER)', ''];
      const stdin = 'stdin $ literal\nline two\n';
      const plan = writeRootExecPlan(directory, { file: process.execPath, args: [native, result, ...args], env: {} });
      writeFileSync(launcher, `#!/bin/sh\n. ${quote(plan)}\n`, { mode: 0o700 });
      const { error, stdout, stderr, pid } = await new Promise((resolve) => {
        const child = execFile(
          '/bin/sh',
          [launcher],
          {
            cwd: root,
            env: { ...process.env, NODE_OPTIONS: `--require ${preload}`, PB_TEST_UNLINK_FAIL: failure ? '1' : '0' },
          },
          (error, stdout, stderr) => resolve({ error, stdout, stderr, pid: child.pid }),
        );
        child.stdin.end(stdin);
      });
      assert.equal(stdout, '');
      assert.equal(JSON.parse(readFileSync(consumed)).argvHasPath, false);
      assert.equal(existsSync(plan), failure);
      assert.equal(existsSync(path.join(root, 'NEVER')), false);
      if (failure) {
        assert.equal(error?.code, 1);
        assert.equal(stderr, 'Private root exec plan could not be consumed\n');
        assert.equal(existsSync(result), false);
      } else {
        assert.ifError(error);
        assert.deepEqual(JSON.parse(readFileSync(result)), { pid, cwd: root, args, stdin });
      }
    },
  );
}
