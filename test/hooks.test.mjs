import './home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import path from 'node:path';
import test from 'node:test';
import { hostOf, envOf, listRel, homeHits, readJson, sandbox, doInstall } from './install-fixture.mjs';
import { BUS_HOOK_EVENT } from '../dist/hooks.js';
import { capture } from './console.mjs';
import { GUARD_BLOCK_LIMIT } from '../lib/guard.js';
import { CURSOR_HOOK_EVENTS } from '../lib/install.js';
import { liftHarness } from '../lib/spawn.js';

function runCommand(command, { cwd, home, input }) {
  return spawnSync(command, {
    shell: true,
    cwd,
    env: envOf(home),
    input,
    encoding: 'utf8',
  });
}

test('install writes no feed hook for any harness, and no runner script', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor,codex' }), 0);

  assert.deepEqual(readJson(dir, 'promptobus.json').harnesses, ['claude', 'cursor', 'codex']);
  assert.equal(existsSync(path.join(dir, '.promptobus', 'hooks', 'bus.mjs')), false);
  const claude = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  const cursor = JSON.parse(readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8'));
  for (const [label, doc] of [
    ['claude', claude],
    ['codex', codex],
  ]) {
    assert.equal(Object.hasOwn(doc.hooks, BUS_HOOK_EVENT), false, label);
  }
  assert.equal(Object.hasOwn(cursor.hooks, 'postToolUse'), false);
  for (const event of Object.keys(cursor.hooks)) {
    assert.ok(CURSOR_HOOK_EVENTS.includes(event), event);
  }
  assert.ok(cursor.hooks.stop[0].command.includes('promptobus guard'));
  assert.ok(claude.hooks.Stop[0].hooks[0].command.includes('promptobus guard'));
  assert.ok(codex.hooks.Stop[0].hooks[0].command.includes('promptobus guard'));
  assert.equal(existsSync(path.join(dir, hostOf(dir).busHookRel())), false);
  assert.deepEqual(listRel(home), []);
  assert.deepEqual(homeHits(home), []);
});
test('a feed hook an older install wrote is taken out, and a foreign hook beside it is not', async () => {
  const { dir, home } = sandbox();
  const runner = path.join(dir, hostOf(dir).busHookRel());
  mkdirSync(path.dirname(runner), { recursive: true });
  writeFileSync(runner, 'process.exit(0);\n');
  const foreign = { type: 'command', command: 'echo someone-elses-hook' };
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(
    path.join(dir, '.claude', 'settings.json'),
    `${JSON.stringify(
      {
        hooks: {
          [BUS_HOOK_EVENT]: [
            {
              matcher: 'mcp__promptobus__(promptobus_send|promptobus_mailbox)',
              hooks: [{ type: 'command', command: `"${process.execPath}" "${runner}"` }],
            },
            { matcher: 'Write', hooks: [foreign] },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);

  const claude = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  const left = claude.hooks[BUS_HOOK_EVENT] ?? [];
  assert.equal(
    left.some((g) => g.hooks?.[0]?.command?.includes(runner)),
    false,
    JSON.stringify(left),
  );
  assert.deepEqual(left, [{ matcher: 'Write', hooks: [foreign] }]);
  assert.equal(existsSync(runner), false);
});

test('a successful install says that tools is still undeclared, and the refusal says why', async () => {
  const { dir, home } = sandbox();
  writeFileSync(path.join(dir, 'promptobus.json'), `${JSON.stringify({ commandName: 'promptobus' })}\n`);
  const said = await capture(async () => {
    assert.equal(await doInstall(dir, home, { harnesses: 'codex' }), 0);
  });
  const cfg = JSON.parse(readFileSync(path.join(dir, 'promptobus.json'), 'utf8'));
  assert.deepEqual(cfg.harnesses, ['codex']);
  assert.equal(Object.hasOwn(cfg, 'tools'), false);
  assert.match(said, /"tools"/);
  assert.match(said, /codex/);
  assert.match(said, /install does not write it/);

  let refusal = '';
  try {
    liftHarness(hostOf(dir), 'codex');
  } catch (e) {
    refusal = e.message;
  }
  assert.match(refusal, /declared: none/);
  assert.match(refusal, /"harnesses"/);
  assert.match(refusal, /never "tools"/);
});

test('with tools declared, install is silent about it and the harness lifts', async () => {
  const { dir, home } = sandbox();
  writeFileSync(path.join(dir, 'promptobus.json'), `${JSON.stringify({ tools: ['codex'] })}\n`);
  const said = await capture(async () => {
    assert.equal(await doInstall(dir, home, { harnesses: 'codex' }), 0);
  });
  assert.doesNotMatch(said, /install does not write it/);
  assert.equal(liftHarness(hostOf(dir), 'codex').id, 'codex');
});

test('Stop guard command is promptobus guard and a clean mailbox does not loop', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  const claude = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  const stopCmd = claude.hooks.Stop[0].hooks[0].command;
  assert.match(stopCmd, /promptobus guard/);
  assert.doesNotMatch(stopCmd, /promptobus install/);
  assert.ok(Number.isFinite(GUARD_BLOCK_LIMIT) && GUARD_BLOCK_LIMIT >= 1);
  const event = `${JSON.stringify({ hook_event_name: 'Stop', cwd: dir })}\n`;
  const first = runCommand(stopCmd, { cwd: dir, home, input: event });
  const second = runCommand(stopCmd, { cwd: dir, home, input: event });
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.equal(first.stdout.trim(), '');
  assert.equal(second.stdout.trim(), '');
  assert.deepEqual(listRel(home), []);
});
