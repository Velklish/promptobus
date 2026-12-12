import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox } from './sandbox.mjs';
import { installHarness, serverDir } from './harness-cursor.mjs';
import { LIST_FORMAT, dropSess, writeSess } from './harness-cursor-tmux.mjs';
import { waitFor } from './harness.mjs';

await test('Cursor readers see only committed sessions across a paused set-option', async (t) => {
  const SB = makeSandbox('promptobus-cursor-session-atomic-');
  const home = path.join(SB, 'home');
  const server = 'cursor-agent';
  const name = 'atomic-session';
  const file = path.join(serverDir(home, server), 'sessions', `${name}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  const session = { name, server, panePid: process.pid, options: {}, busy: false };
  writeFileSync(file, JSON.stringify(session));
  const entered = path.join(SB, 'entered');
  const release = path.join(SB, 'release');
  const script = path.join(SB, 'writer.mjs');
  const harness = fileURLToPath(new URL('./harness-cursor.mjs', import.meta.url));
  writeFileSync(
    script,
    `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.writeFileSync;
fs.writeFileSync = (target, ...args) => {
  if (String(target).startsWith(${JSON.stringify(file)})) {
    fs.closeSync(fs.openSync(target, 'w'));
    original(${JSON.stringify(entered)}, 'entered');
    const until = Date.now() + 10000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < until) Atomics.wait(pause, 0, 0, 5);
  }
  return original(target, ...args);
};
syncBuiltinESMExports();
const { tmuxMain } = await import(${JSON.stringify(harness)});
await tmuxMain(['-L', ${JSON.stringify(server)}, 'set-option', '-t', ${JSON.stringify(name)}, '@probe', 'committed']);
`,
  );
  const env = { ...process.env, PROMPTOBUS_E2E_CURSOR: home };
  const child = spawn(process.execPath, [script], { env, stdio: 'pipe' });
  let error = '';
  child.stderr.on('data', (chunk) => {
    error += chunk;
  });
  try {
    await t.test('Cursor stand exposes a deterministic pending session-write window', async () => {
      const paused = await waitFor(() => existsSync(entered), { timeoutMs: 10000 });
      assert.equal(paused, true, error);
    });
    await t.test('Cursor queue reader retains the complete session while an update is pending', () => {
      const visible = JSON.parse(readFileSync(file, 'utf8'));
      const context = JSON.stringify(visible);
      assert.equal(visible?.name, name, context);
      assert.equal(visible?.panePid, process.pid, context);
    });
    writeFileSync(`${file}.unpublished`, JSON.stringify(session));
    await t.test('Cursor tmux listing sees exactly one published session during a pending write', async () => {
      const listed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { tmuxMain } from ${JSON.stringify(harness)}; await tmuxMain(['-L', '${server}', 'list-sessions', '-F', '#{session_name}']);`,
        ],
        { env, encoding: 'utf8' },
      );
      const context = `${listed.status} · ${listed.stdout}${listed.stderr}`;
      assert.equal(listed.status, 0, context);
      assert.equal(listed.stdout.trim(), name, context);
    });
  } finally {
    writeFileSync(release, 'release');
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, { timeoutMs: 10000 });
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await t.test('Cursor session update is published after the write completes', () => {
    const context = `${child.exitCode} · ${error}`;
    assert.equal(child.exitCode, 0, context);
    const published = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(published.options?.['@probe'], 'committed', context);
  });
});

await test('tmux listing requires the published session bytes and a live pane on every call', async (t) => {
  const binDir = path.join(makeSandbox('promptobus-cursor-session-atomic-'), 'bin');
  const { home, restore } = await installHarness({ binDir });
  t.after(restore);
  const server = 'cursor-agent';
  const file = path.join(serverDir(home, server), 'sessions', 'one.json');
  const pane = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = new Promise((resolve) => pane.once('close', resolve));
  const session = { name: 'one', panePid: pane.pid, options: { '@cursor_chat_id': 'first' } };
  const list = () => {
    const result = spawnSync(
      path.join(binDir, 'tmux'),
      ['-u', '-L', server, '-f', '/dev/null', 'list-sessions', '-F', LIST_FORMAT],
      { encoding: 'utf8' },
    );
    assert.ifError(result.error);
    return result;
  };
  try {
    writeSess(home, server, session);
    assert.equal(list().stdout, `one|0|0|${pane.pid}|||first||\n`);
    writeFileSync(file, JSON.stringify({ ...session, options: { '@cursor_chat_id': 'second' } }) + '\n');
    assert.equal(list().stdout, `one|0|0|${pane.pid}|||second||\n`);
  } finally {
    dropSess(home, server, session.name);
    pane.stdin.end();
    await closed;
  }
  assert.equal(pane.exitCode, 0);
  try {
    writeSess(home, server, session);
    const gone = list();
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /no server running/);
    assert.equal(gone.stdout, '');
  } finally {
    dropSess(home, server, session.name);
  }
});
