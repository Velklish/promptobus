import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox } from './sandbox.mjs';

let copy;
await test('OpenCode path fixture physically contains spaces and Unicode', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  copy = realpathSync(makeSandbox('promptobus-driver-opencode path café '));
  for (const entry of ['lib', 'dist', 'package.json', 'README.md', 'docs/reference', 'scripts/canary-runs.mjs']) {
    mkdirSync(path.dirname(path.join(copy, entry)), { recursive: true });
    cpSync(path.join(root, entry), path.join(copy, entry), { recursive: true });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
  mkdirSync(path.join(copy, 'test', 'fixtures'), { recursive: true });
  for (const entry of [
    'driver-contract.mjs',
    'home.mjs',
    'hygiene.mjs',
    'sandbox.mjs',
    'service-test-directory.mjs',
    'test-socket-parent.mjs',
    'promptobus-driver-opencode.test.mjs',
    'promptobus-driver-opencode-listen.test.mjs',
    'fixtures/opencode-config.schema.json',
    'fixtures/opencode-listen-error.mjs',
    'fixtures/opencode-refonly-stop.json',
    'fixtures/opencode-teamlead-proof.json',
  ]) {
    cpSync(path.join(root, 'test', entry), path.join(copy, 'test', entry));
  }

  const subject = path.join(copy, 'test', 'promptobus-driver-opencode.test.mjs');
  assert.equal(realpathSync(subject), subject);
  const url = pathToFileURL(subject).href;
  assert.match(url, /%20/);
  assert.match(url, /%C3%A9/);
});
test('encoded-path listener regression completes the listener matrix', () => {
  const regression = spawnSync(
    process.execPath,
    ['--test-reporter=tap', path.join(copy, 'test', 'promptobus-driver-opencode-listen.test.mjs')],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(regression.status, 0, `${regression.stdout}${regression.stderr}`);
  const tap = regression.stdout;
  assert.match(tap, /^ok 1 - OpenCode reaches both listeners, MCP refusals and the final driver check$/m);
  assert.match(tap, /^ok \d+ - EPERM at both listeners names only the dependent socket checks as skipped$/m);
  const last = /^ok (\d+) - ERR_SOCKET_BAD_PORT from listen at listener 2 remains a real failure$/m.exec(tap);
  assert.ok(last, tap);
  assert.ok(tap.split('\n').includes(`1..${last[1]}`), tap);
  assert.match(tap, /^# skipped 0$/m);
  assert.match(tap, /^# duration_ms /m);
});
