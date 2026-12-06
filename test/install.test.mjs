// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  readlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { inspectInstallRootOwnership, withInstallRootOwnership } from 'promptobus/integration';
import { runPromptobus } from '../lib/cli.js';
import {
  CURSOR_HOOK_EVENTS,
  CURSOR_HOOK_EVENTS_SOURCE_VERSION,
  CURSOR_PROVEN_HOOK_EVENTS,
  HOME_HOOK_DIRS,
  INSTALL_TARGETS,
  assertCursorHookEvents,
  cursorUnprovenHookEvents,
  install,
  packageSkills,
  parseHarnessList,
  uninstall,
} from '../lib/install.js';
import { CLAUDE_SKILLS_REL } from '../lib/driver-claude.js';
import { CURSOR_SKILLS_REL } from '../lib/driver-cursor.js';
import { CODEX_SKILLS_REL } from '../lib/driver-codex.js';
import { planHookInstall, planHookIntents } from '../lib/integration.js';
import { GateError } from '../lib/store.js';
import { prune } from '../lib/prune.js';
import { capture } from './console.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const BIN = path.join(ROOT, 'bin', 'promptobus.js');
const FIX = path.join(here, 'fixtures', 'install');
const temps = [];
process.on('exit', () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'pb-install-'));
  const home = mkdtempSync(path.join(tmpdir(), 'pb-home-'));
  temps.push(dir, home);
  return { dir, home };
}

function hostOf(dir, commandName = 'promptobus') {
  return createStandaloneHost({
    cwd: dir,
    commandName,
    version: '0.1.0',
    binPath: BIN,
    nodePath: process.execPath,
  });
}

function envOf(home) {
  return { ...process.env, HOME: home, USERPROFILE: home };
}

test('package CLI refuses unsupported Node before install writes and installs on the supported runtime', () => {
  const { dir, home } = sandbox();
  const preload = mkdtempSync(path.join(tmpdir(), 'promptobus-test-node-preflight-'));
  temps.push(preload);
  writeFileSync(path.join(dir, 'promptobus.json'), '{"tools":["claude"]}\n');
  mkdirSync(path.join(dir, '.claude'));
  writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"env":{"FIXTURE":"retained"}}\n');
  writeFileSync(path.join(home, 'retained.txt'), 'owned home sentinel\n');
  const state = () =>
    [dir, home].map((root) =>
      readdirSync(root, { recursive: true })
        .sort()
        .map((rel) => {
          const file = path.join(root, rel);
          return [rel, statSync(file).isDirectory() ? 'directory' : readFileSync(file).toString('hex')];
        }),
    );
  const before = state();
  for (const version of ['20.20.2', '22.23.4', '25.8.0']) {
    const file = path.join(preload, `${version}.mjs`);
    writeFileSync(file, `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });\n`);
    const result = spawnSync(process.execPath, ['--import', file, BIN, 'install', '--harnesses', 'claude'], {
      cwd: dir,
      env: envOf(home),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(result.status, 1, `Node ${version} must refuse before install: ${result.stderr}`);
    assert.match(result.stderr, /Promptobus requires Node\.js >=26/);
    assert.ok(result.stderr.includes(version));
    assert.deepEqual(state(), before, `Node ${version} refusal must preserve all fixture files and directories`);
  }
  assert.ok(
    Number(process.versions.node.split('.')[0]) >= 26,
    'positive install requires the actual supported runtime',
  );
  const result = spawnSync(process.execPath, [BIN, 'install', '--harnesses', 'claude'], {
    cwd: dir,
    env: envOf(home),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(existsSync(path.join(dir, '.promptobus', 'manifest.json')));
  const settings = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  assert.ok(settings.hooks.Stop[0].hooks[0].command.includes('promptobus guard'));
  assert.equal(settings.env.FIXTURE, 'retained');
  assert.equal(readFileSync(path.join(home, 'retained.txt'), 'utf8'), 'owned home sentinel\n');
});

function listRel(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (base, rel = '') => {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(base, entry.name), next);
      else out.push(next);
    }
  };
  walk(dir);
  return out.sort();
}

function homeHits(home) {
  return HOME_HOOK_DIRS.filter((name) => existsSync(path.join(home, name)));
}

function readJson(dir, rel) {
  return JSON.parse(readFileSync(path.join(dir, rel), 'utf8'));
}

function fileText(dir, rel) {
  return readFileSync(path.join(dir, rel), 'utf8');
}

function snapshot(dir) {
  const rels = [
    'promptobus.json',
    path.join('.promptobus', 'hooks', 'bus.mjs'),
    path.join('.promptobus', 'manifest.json'),
    path.join('.claude', 'settings.json'),
    path.join('.claude', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.claude', 'skills', 'solo-review', 'SKILL.md'),
    path.join('.cursor', 'hooks.json'),
    path.join('.cursor', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.cursor', 'skills', 'solo-review', 'SKILL.md'),
    path.join('.codex', 'hooks.json'),
    path.join('.codex', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.codex', 'skills', 'solo-review', 'SKILL.md'),
  ];
  const out = {};
  for (const rel of rels) {
    const abs = path.join(dir, rel);
    out[rel] = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  }
  return out;
}

function putFixture(dir, rel, name) {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, readFileSync(path.join(FIX, name)));
}

function doInstall(dir, home, opts) {
  return install(hostOf(dir), { cwd: dir, env: envOf(home), ...opts });
}

function doUninstall(dir, home, opts = {}) {
  return uninstall(hostOf(dir), { cwd: dir, env: envOf(home), ...opts });
}

test('parseHarnessList keeps canonical order and rejects unknown names', () => {
  assert.deepEqual(parseHarnessList('codex,claude,cursor,claude'), ['claude', 'cursor', 'codex']);
  assert.throws(
    () => parseHarnessList('claude,nope'),
    (e) => e instanceof GateError && /unknown harness/.test(e.message),
  );
  assert.throws(
    () => parseHarnessList(''),
    (e) => e instanceof GateError,
  );
});

test('install each harness alone and all three together; HOME stays empty', async () => {
  for (const name of ['claude', 'cursor', 'codex']) {
    const { dir, home } = sandbox();
    assert.equal(await doInstall(dir, home, { harnesses: name }), 0);
    assert.deepEqual(homeHits(home), []);
    assert.deepEqual(listRel(home), []);
    assert.deepEqual(readJson(dir, 'promptobus.json').harnesses, [name]);
    if (name === 'claude') {
      const hooks = readJson(dir, path.join('.claude', 'settings.json')).hooks;
      assert.equal(Object.hasOwn(hooks, 'PostToolUse'), false);
      assert.ok(hooks.Stop[0].hooks[0].command.includes('promptobus guard'));
    }
    if (name === 'cursor') {
      const hooks = readJson(dir, path.join('.cursor', 'hooks.json')).hooks;
      assert.equal(Object.hasOwn(hooks, 'postToolUse'), false);
      assert.ok(hooks.stop[0].command.includes('promptobus guard'));
      for (const event of Object.keys(hooks)) {
        assert.ok(CURSOR_HOOK_EVENTS.includes(event), event);
      }
    }
    if (name === 'codex') {
      const hooks = readJson(dir, path.join('.codex', 'hooks.json')).hooks;
      assert.equal(Object.hasOwn(hooks, 'PostToolUse'), false);
      assert.ok(hooks.Stop);
    }
  }
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor,codex' }), 0);
  assert.deepEqual(readJson(dir, 'promptobus.json').harnesses, ['claude', 'cursor', 'codex']);
  assert.ok(existsSync(path.join(dir, '.claude', 'settings.json')));
  assert.ok(existsSync(path.join(dir, '.cursor', 'hooks.json')));
  assert.ok(existsSync(path.join(dir, '.codex', 'hooks.json')));
  // Nothing generates a runner script any more; the feed hook it ran is gone.
  assert.equal(existsSync(path.join(dir, '.promptobus', 'hooks', 'bus.mjs')), false);
  assert.deepEqual(homeHits(home), []);
});

test('repeat install is byte-identical; later call without --harnesses uses the saved list', async () => {
  const { dir, home } = sandbox();
  await doInstall(dir, home, { harnesses: 'claude,cursor' });
  const first = snapshot(dir);
  await doInstall(dir, home, { harnesses: 'claude,cursor' });
  assert.deepEqual(snapshot(dir), first);
  await doInstall(dir, home, {});
  assert.deepEqual(snapshot(dir), first);
  assert.deepEqual(homeHits(home), []);
});

test('install leaves hand-formatted unselected harness files byte-identical and check clean', async () => {
  const { dir, home } = sandbox();
  const cursorRel = path.join('.cursor', 'hooks.json');
  const codexRel = path.join('.codex', 'hooks.json');
  const cursorBefore =
    '{\n    "version": 1,\n    "extra": "keep-me",\n    "hooks": {\n        "stop": [{ "command": "echo foreign-cursor" }]\n    }\n}\n';
  const codexBefore = '{\n  "notification": [{\n    "command": "echo foreign-codex"\n  }],\n  "keep": true\n}\n';
  mkdirSync(path.dirname(path.join(dir, cursorRel)), { recursive: true });
  mkdirSync(path.dirname(path.join(dir, codexRel)), { recursive: true });
  writeFileSync(path.join(dir, cursorRel), cursorBefore);
  writeFileSync(path.join(dir, codexRel), codexBefore);

  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  assert.equal(fileText(dir, cursorRel), cursorBefore);
  assert.equal(fileText(dir, codexRel), codexBefore);
  assert.equal(await doInstall(dir, home, { check: true }), 0);
  assert.equal(fileText(dir, cursorRel), cursorBefore);
  assert.equal(fileText(dir, codexRel), codexBefore);
  assert.deepEqual(homeHits(home), []);
});

test('merge keeps foreign settings, hook groups and unknown fields', async () => {
  const { dir, home } = sandbox();
  putFixture(dir, path.join('.claude', 'settings.json'), 'foreign-claude.json');
  putFixture(dir, path.join('.cursor', 'hooks.json'), 'foreign-cursor.json');
  putFixture(dir, path.join('.codex', 'hooks.json'), 'foreign-codex.json');
  await doInstall(dir, home, { harnesses: 'claude,cursor,codex' });
  const claude = readJson(dir, path.join('.claude', 'settings.json'));
  assert.equal(claude.customField, true);
  assert.deepEqual(claude.permissions, { allow: ['Bash'] });
  assert.equal(
    claude.hooks.PostToolUse.some((g) => g.matcher === 'Bash'),
    true,
  );
  assert.equal(claude.hooks.Notification[0].hooks[0].command, 'echo foreign-note');
  // Nothing of ours joins PostToolUse any more, and the stranger's group is untouched:
  // the event is now theirs alone rather than shared.
  assert.deepEqual(
    claude.hooks.PostToolUse.map((g) => g.matcher),
    ['Bash'],
  );
  assert.ok(claude.hooks.Stop[0].hooks[0].command.includes('promptobus guard'));
  const cursor = readJson(dir, path.join('.cursor', 'hooks.json'));
  assert.equal(cursor.extra, 'keep-me');
  assert.equal(cursor.hooks.sessionStart[0].command, 'echo foreign-start');
  assert.equal(
    cursor.hooks.stop.some((g) => g.command === 'echo foreign-cursor-stop'),
    true,
  );
  assert.equal(
    cursor.hooks.stop.some((g) => String(g.command).includes('promptobus guard')),
    true,
  );
  const codex = readJson(dir, path.join('.codex', 'hooks.json'));
  assert.equal(codex.keep, 1);
  assert.equal(
    codex.hooks.PostToolUse.some((g) => g.matcher === 'ApplyPatch'),
    true,
  );
  assert.deepEqual(homeHits(home), []);
});

test('a new harness list replaces the previous one and removes only owned records', async () => {
  const { dir, home } = sandbox();
  putFixture(dir, path.join('.cursor', 'hooks.json'), 'foreign-cursor.json');
  putFixture(dir, path.join('.codex', 'hooks.json'), 'foreign-codex.json');
  await doInstall(dir, home, { harnesses: 'claude,cursor,codex' });
  await doInstall(dir, home, { harnesses: 'claude' });
  assert.deepEqual(readJson(dir, 'promptobus.json').harnesses, ['claude']);
  assert.ok(readJson(dir, path.join('.claude', 'settings.json')).hooks.Stop);
  const cursor = readJson(dir, path.join('.cursor', 'hooks.json'));
  assert.equal(cursor.extra, 'keep-me');
  assert.equal(cursor.hooks.sessionStart[0].command, 'echo foreign-start');
  assert.equal(
    (cursor.hooks.stop || []).some((g) => String(g.command).includes('promptobus guard')),
    false,
  );
  assert.equal(
    (cursor.hooks.stop || []).some((g) => g.command === 'echo foreign-cursor-stop'),
    true,
  );
  assert.equal((cursor.hooks.postToolUse || []).length, 0);
  const codex = readJson(dir, path.join('.codex', 'hooks.json'));
  assert.equal(codex.keep, 1);
  assert.equal(
    codex.hooks.PostToolUse.every((g) => g.matcher === 'ApplyPatch'),
    true,
  );
  assert.deepEqual(homeHits(home), []);
});

test('uninstall removes only owned records and leaves foreign settings', async () => {
  const { dir, home } = sandbox();
  putFixture(dir, path.join('.claude', 'settings.json'), 'foreign-claude.json');
  await doInstall(dir, home, { harnesses: 'claude' });
  assert.equal(await doUninstall(dir, home), 0);
  const claude = readJson(dir, path.join('.claude', 'settings.json'));
  assert.equal(claude.customField, true);
  assert.deepEqual(claude.permissions, { allow: ['Bash'] });
  assert.equal(claude.hooks.PostToolUse.length, 1);
  assert.equal(claude.hooks.PostToolUse[0].matcher, 'Bash');
  assert.equal(Object.hasOwn(claude.hooks, 'Stop'), false);
  assert.equal(claude.hooks.Notification[0].hooks[0].command, 'echo foreign-note');
  assert.equal(Object.hasOwn(readJson(dir, 'promptobus.json'), 'harnesses'), false);
  assert.deepEqual(homeHits(home), []);
});

test('malformed or non-object hooks config fails with no partial write', async () => {
  const { dir, home } = sandbox();
  putFixture(dir, path.join('.cursor', 'hooks.json'), 'foreign-cursor.json');
  const cursorBefore = fileText(dir, path.join('.cursor', 'hooks.json'));
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, '.claude', 'settings.json'), '{not-json');
  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'claude,cursor' }),
    (e) => e instanceof GateError && /not valid JSON/.test(e.message),
  );
  assert.equal(existsSync(path.join(dir, '.promptobus', 'hooks', 'bus.mjs')), false);
  assert.equal(existsSync(path.join(dir, 'promptobus.json')), false);
  assert.equal(fileText(dir, path.join('.cursor', 'hooks.json')), cursorBefore);
  writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify({ hooks: [] }, null, 2)}\n`);
  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'claude,cursor' }),
    (e) => e instanceof GateError && /not an object/.test(e.message),
  );
  assert.equal(existsSync(path.join(dir, '.promptobus', 'hooks', 'bus.mjs')), false);
  assert.equal(fileText(dir, path.join('.cursor', 'hooks.json')), cursorBefore);
  assert.deepEqual(homeHits(home), []);
});

test('--dry-run writes nothing; --check reports drift and returns non-zero', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude', dryRun: true }), 0);
  assert.equal(existsSync(path.join(dir, '.claude', 'settings.json')), false);
  assert.equal(existsSync(path.join(dir, 'promptobus.json')), false);
  assert.equal(await doInstall(dir, home, { check: true }), 1);
  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  assert.equal(await doInstall(dir, home, { check: true }), 0);
  let dryRunCode;
  const cleanDryRun = await capture(async () => {
    dryRunCode = await doInstall(dir, home, { dryRun: true });
  });
  assert.equal(dryRunCode, 0);
  assert.equal(cleanDryRun, '✔ dry-run: nothing written\n');
  let cleanCheckCode;
  const cleanCheck = await capture(async () => {
    cleanCheckCode = await doInstall(dir, home, { check: true });
  });
  assert.equal(cleanCheckCode, 0);
  assert.equal(cleanCheck, '✔ configured\n');

  rmSync(path.join(dir, '.promptobus', 'manifest.json'));
  let manifestCheckCode;
  const manifestCheck = await capture(async () => {
    manifestCheckCode = await doInstall(dir, home, { check: true });
  });
  assert.equal(manifestCheckCode, 1);
  assert.match(manifestCheck, /drift: \.promptobus[\\/]manifest\.json/);
  await assert.rejects(() => doInstall(dir, home, { dryRun: true }), /Unconfirmed guard ownership/);
  assert.equal(existsSync(path.join(dir, '.promptobus', 'manifest.json')), false);
  await assert.rejects(() => doInstall(dir, home, { harnesses: 'claude' }), /Unconfirmed guard ownership/);

  const settings = path.join(dir, '.claude', 'settings.json');
  // Rename an owned event so the file no longer matches the plan. `Stop`, not
  // `PostToolUse`: nothing of ours is written under that event any more, so renaming it
  // would be a no-op and `--check` would report no drift while claiming to.
  writeFileSync(settings, fileText(dir, path.join('.claude', 'settings.json')).replace('"Stop"', '"XStop"'));
  assert.equal(await doInstall(dir, home, { check: true }), 1);
  const h = hostOf(dir);
  const code = await runPromptobus(['install', '--check'], {
    host: h,
    cwd: dir,
    env: envOf(home),
  });
  assert.equal(code, 1);
  assert.deepEqual(homeHits(home), []);
});

test('guard hook argv follows a non-default host command name', async () => {
  const { dir, home } = sandbox();
  const host = hostOf(dir, 'bus');
  assert.equal(await install(host, { cwd: dir, env: envOf(home), harnesses: 'claude' }), 0);
  const command = readJson(dir, path.join('.claude', 'settings.json')).hooks.Stop[0].hooks[0].command;
  const prefix = `"${process.execPath}" "${BIN}" `;
  assert.ok(command.startsWith(prefix), command);
  const guardArgv = command.slice(prefix.length).trim().split(/\s+/);
  assert.deepEqual(guardArgv, ['guard']);
  assert.equal(
    await runPromptobus(guardArgv, {
      host,
      cwd: dir,
      env: envOf(home),
      input: Readable.from([]),
      output: { write() {} },
    }),
    0,
  );
  assert.deepEqual(homeHits(home), []);
});

test('standalone refuses a guard without its receipt and preserves both callbacks', async () => {
  const { dir, home } = sandbox();
  await doInstall(dir, home, { harnesses: 'claude' });
  const settingsRel = path.join('.claude', 'settings.json');
  const doc = readJson(dir, settingsRel);
  doc.hooks.Stop[0].hooks[0].command =
    '"C:\\foreign\\node.exe" "C:\\foreign\\promptobus.js" promptobus guard --role "worker:api" --task "guard-t20260829-120000" --home "C:\\p"';
  doc.hooks.SessionStart[0].hooks[0].command = '"/foreign/node" "/foreign/promptobus.js" promptobus guard';
  writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify(doc, null, 2)}\n`);
  rmSync(path.join(dir, '.promptobus'), { recursive: true, force: true });

  const before = fileText(dir, settingsRel);
  await assert.rejects(() => doInstall(dir, home, { harnesses: 'claude' }), /Unconfirmed guard ownership/);
  await assert.rejects(() => doUninstall(dir, home), /Unconfirmed guard ownership/);
  assert.equal(fileText(dir, settingsRel), before);
  assert.deepEqual(homeHits(home), []);
});

test('guard ownership leaves guard-like foreign commands untouched', async () => {
  const { dir, home } = sandbox();
  const commands = [
    'echo guard',
    '"/foreign/node" "/foreign/promptobus.js" promptobus guard --unknown value',
    '"/foreign/node" "/foreign/promptobus.js" promptobus install',
    '"/foreign/node" "/foreign/promptobus.js" "guard"',
    '"/foreign/node" "/foreign/promptobus.js" --flag guard',
    '"/foreign/node" "/foreign/promptobus.js" guard --role r --task t --home',
    '"/foreign/node" "/foreign/promptobus.js" guard "--role" r --task t --home h',
    '"/foreign/node" "/foreign/promptobus.js" guard --role "unterminated',
    '"/bin/sh" "-c" node hook.js guard',
  ];
  const hooks = {
    Stop: commands.map((command) => ({ hooks: [{ type: 'command', command }] })),
    SessionStart: commands.map((command) => ({ hooks: [{ type: 'command', command }] })),
  };
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify({ hooks }, null, 2)}\n`);

  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  const installed = readJson(dir, path.join('.claude', 'settings.json'));
  for (const event of ['Stop', 'SessionStart']) {
    assert.equal(installed.hooks[event].length, commands.length + 1);
    for (const command of commands) {
      assert.equal(
        installed.hooks[event].some((group) => group.hooks[0].command === command),
        true,
      );
    }
  }

  assert.equal(await doUninstall(dir, home), 0);
  const uninstalled = readJson(dir, path.join('.claude', 'settings.json'));
  for (const event of ['Stop', 'SessionStart']) {
    assert.deepEqual(
      uninstalled.hooks[event].map((group) => group.hooks[0].command),
      commands,
    );
  }
  assert.deepEqual(homeHits(home), []);
});

test('install from a subdirectory writes the project root; prune keeps what install left there', async () => {
  const { dir, home } = sandbox();
  const sub = path.join(dir, 'nested', 'deeper');
  mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(dir, 'promptobus.json'), `${JSON.stringify({ tools: ['alpha'] }, null, 2)}\n`);
  assert.equal(await install(hostOf(dir), { harnesses: 'claude', cwd: sub, env: envOf(home) }), 0);
  assert.ok(existsSync(path.join(dir, '.claude', 'settings.json')));
  assert.equal(existsSync(path.join(sub, '.claude')), false);
  assert.deepEqual(readJson(dir, 'promptobus.json').tools, ['alpha']);
  // `prune` removes task journals and nothing else. The runner script used to be what
  // stood in `.promptobus/` for this to be measured against; the install manifest does
  // now, and a prune that walked the store wholesale would take it.
  const manifest = path.join(dir, '.promptobus', 'manifest.json');
  assert.equal(statSync(manifest).isFile(), true);
  prune(hostOf(dir), { yes: true });
  assert.equal(statSync(manifest).isFile(), true);
  assert.equal(statSync(path.join(dir, '.promptobus')).isDirectory(), true);
  assert.deepEqual(homeHits(home), []);
});

test('cursor event-name gate matches the driver list and rejects any other name', async () => {
  const { KNOWN_HOOK_EVENTS, PROVEN_HOOK_EVENTS, HOOK_EVENTS_SOURCE_VERSION } = await import('../lib/driver-cursor.js');
  assert.deepEqual(CURSOR_HOOK_EVENTS, KNOWN_HOOK_EVENTS);
  // All three copies, not the list alone: the installer warns off the other two, and a drift
  // there would warn about the wrong names or name the wrong build.
  assert.deepEqual(CURSOR_PROVEN_HOOK_EVENTS, PROVEN_HOOK_EVENTS);
  assert.equal(CURSOR_HOOK_EVENTS_SOURCE_VERSION, HOOK_EVENTS_SOURCE_VERSION);
  assert.equal(CURSOR_HOOK_EVENTS.length, 21);
  // A misspelling of a real inventory name is the case the gate exists for: `postToolUse` is
  // Cursor's own and passes, and one letter more disables every hook in the file in silence.
  assert.throws(
    () => assertCursorHookEvents({ postToolUseFailed: [{}] }),
    (e) => e instanceof GateError && /unknown Cursor hook event "postToolUseFailed"/.test(e.message),
  );
  assert.throws(
    () => assertCursorHookEvents({ invented: [{}] }),
    (e) => e instanceof GateError,
  );
  assert.doesNotThrow(() => assertCursorHookEvents({ stop: [{}] }));
  for (const event of [...PROVEN_HOOK_EVENTS, 'postToolUse', 'afterMCPExecution']) {
    assert.doesNotThrow(() => assertCursorHookEvents({ [event]: [{}] }), event);
  }
});

test('cursor install rejects unknown event names already present in hooks.json', async () => {
  const { dir, home } = sandbox();
  const rel = path.join('.cursor', 'hooks.json');
  const before = {
    version: 1,
    hooks: { postToolUseFailed: [{ command: 'echo foreign-cursor-event' }] },
  };
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), `${JSON.stringify(before, null, 2)}\n`);

  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'cursor' }),
    (e) => e instanceof GateError && /unknown Cursor hook event "postToolUseFailed"/.test(e.message),
  );
  assert.equal(fileText(dir, rel), `${JSON.stringify(before, null, 2)}\n`);
  assert.equal(existsSync(path.join(dir, 'promptobus.json')), false);
  assert.equal(existsSync(path.join(dir, '.promptobus', 'manifest.json')), false);
  assert.deepEqual(homeHits(home), []);
});

test('cursor install warns about a name known only from the bundle inventory, and does not refuse it', async () => {
  const { dir, home } = sandbox();
  const rel = path.join('.cursor', 'hooks.json');
  const before = {
    version: 1,
    hooks: { afterMCPExecution: [{ command: 'echo consumer-tracker' }] },
  };
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), `${JSON.stringify(before, null, 2)}\n`);

  let code = null;
  const said = await capture(async () => {
    code = await doInstall(dir, home, { harnesses: 'cursor' });
  });
  // Not a refusal: the name is legal on the build the inventory was read from, and the group
  // stays in the file — what the line buys is that a silent kill on another build is not silent here.
  assert.equal(code, 0);
  assert.equal(readJson(dir, rel).hooks.afterMCPExecution[0].command, 'echo consumer-tracker');
  assert.match(said, /afterMCPExecution/);
  assert.match(said, new RegExp(CURSOR_HOOK_EVENTS_SOURCE_VERSION));
  assert.deepEqual(cursorUnprovenHookEvents(readJson(dir, rel).hooks), ['afterMCPExecution']);
  assert.deepEqual(homeHits(home), []);
});

test('a cursor install of only proven names says nothing about the inventory', async () => {
  const { dir, home } = sandbox();
  let code = null;
  const said = await capture(async () => {
    code = await doInstall(dir, home, { harnesses: 'cursor' });
  });
  assert.equal(code, 0);
  assert.deepEqual(cursorUnprovenHookEvents(readJson(dir, path.join('.cursor', 'hooks.json')).hooks), []);
  assert.doesNotMatch(said, new RegExp(CURSOR_HOOK_EVENTS_SOURCE_VERSION));
  assert.doesNotMatch(said, /bundle inventory/);
});

test('uninstall warns about the same inventory-only group, which it does not touch either', async () => {
  const { dir, home } = sandbox();
  const rel = path.join('.cursor', 'hooks.json');
  const before = {
    version: 1,
    hooks: { afterMCPExecution: [{ command: 'echo consumer-tracker' }] },
  };
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), `${JSON.stringify(before, null, 2)}\n`);
  await capture(async () => doInstall(dir, home, { harnesses: 'cursor' }));

  let code = null;
  const said = await capture(async () => {
    code = await doUninstall(dir, home);
  });
  // `uninstall` shares runPlan with install, so the line is said on the fourth path as well.
  // It is about the FILE and not about what the command wrote: the group is foreign, it stays
  // in the file after the guard is taken out, and a silent kill on another build stays possible.
  assert.equal(code, 0);
  assert.equal(readJson(dir, rel).hooks.afterMCPExecution[0].command, 'echo consumer-tracker');
  assert.equal(Object.hasOwn(readJson(dir, rel).hooks, 'stop'), false);
  assert.match(said, /afterMCPExecution/);
  assert.match(said, new RegExp(CURSOR_HOOK_EVENTS_SOURCE_VERSION));
  assert.deepEqual(homeHits(home), []);
});

test('cursor install writes only known hook event names and does not write a bus-feedback group', async () => {
  const { dir, home } = sandbox();
  await doInstall(dir, home, { harnesses: 'cursor' });
  const hooks = readJson(dir, path.join('.cursor', 'hooks.json')).hooks;
  assert.deepEqual(Object.keys(hooks), ['stop']);
  assert.equal(Object.hasOwn(hooks, 'postToolUse'), false);
  for (const event of Object.keys(hooks)) {
    assert.ok(CURSOR_HOOK_EVENTS.includes(event), event);
  }
  const text = fileText(dir, path.join('.cursor', 'hooks.json'));
  assert.doesNotMatch(text, /additional_context/);
  assert.doesNotMatch(text, /postToolUse/);
  assert.deepEqual(homeHits(home), []);
});

test('reinstall strips a leftover Cursor bus-feedback group and keeps foreign stop', async () => {
  const { dir, home } = sandbox();
  const runner = path.join(dir, '.promptobus', 'hooks', 'bus.mjs');
  mkdirSync(path.dirname(runner), { recursive: true });
  writeFileSync(runner, 'export {}\n');
  mkdirSync(path.join(dir, '.cursor'), { recursive: true });
  writeFileSync(
    path.join(dir, '.cursor', 'hooks.json'),
    `${JSON.stringify(
      {
        version: 1,
        hooks: {
          postToolUse: [
            {
              command: `"${process.execPath}" "${runner}"`,
              matcher: 'mcp__promptobus__(promptobus_send|promptobus_mailbox)',
            },
          ],
          stop: [{ command: 'echo foreign-cursor-stop' }],
        },
      },
      null,
      2,
    )}\n`,
  );
  await doInstall(dir, home, { harnesses: 'cursor' });
  const hooks = readJson(dir, path.join('.cursor', 'hooks.json')).hooks;
  assert.equal(Object.hasOwn(hooks, 'postToolUse'), false);
  assert.equal(
    hooks.stop.some((g) => g.command === 'echo foreign-cursor-stop'),
    true,
  );
  assert.equal(
    hooks.stop.some((g) => String(g.command).includes('promptobus guard')),
    true,
  );
  assert.deepEqual(homeHits(home), []);
});

test('first install without --harnesses fails; unknown harness does not write', async () => {
  const { dir, home } = sandbox();
  await assert.rejects(
    () => doInstall(dir, home, {}),
    (e) => e instanceof GateError && /first install/.test(e.message),
  );
  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'nope' }),
    (e) => e instanceof GateError,
  );
  assert.equal(existsSync(path.join(dir, '.claude')), false);
  assert.deepEqual(homeHits(home), []);
});

test('no install path writes into the HOME sandbox or the real user hook dirs', async () => {
  const { dir, home } = sandbox();
  await doInstall(dir, home, { harnesses: 'claude,cursor,codex' });
  await doInstall(dir, home, { harnesses: 'cursor' });
  await doUninstall(dir, home, { harnesses: 'cursor' });
  assert.deepEqual(listRel(home), []);
  for (const name of HOME_HOOK_DIRS) {
    assert.equal(existsSync(path.join(home, name)), false);
  }
  const realHome = process.env.HOME;
  if (realHome && realHome !== home) {
    for (const name of HOME_HOOK_DIRS) {
      const marker = path.join(realHome, name, '.promptobus-install-test');
      assert.equal(existsSync(marker), false);
    }
  }
});

test('driver skill constants match expected project relative paths', () => {
  assert.equal(CLAUDE_SKILLS_REL, path.join('.claude', 'skills'));
  assert.equal(CURSOR_SKILLS_REL, path.join('.cursor', 'skills'));
  assert.equal(CODEX_SKILLS_REL, path.join('.codex', 'skills'));
});

test('packageSkills discovers all packaged skills and their files', () => {
  const skills = packageSkills();
  const names = skills.map((s) => s.name);
  assert.ok(names.includes('orchestrate'));
  assert.ok(names.includes('solo-review'));
  for (const skill of skills) {
    assert.ok(skill.files.length > 0);
    const main = skill.files.find((f) => f.rel === 'SKILL.md');
    assert.ok(main && main.text.length > 0);
  }
});

test('install lays out byte-identical process skills, self-ignoring .gitignore, and tracks them in manifest', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor,codex' }), 0);

  const expectedSkills = packageSkills();
  const harnesses = [
    { name: 'claude', base: path.join(dir, CLAUDE_SKILLS_REL) },
    { name: 'cursor', base: path.join(dir, CURSOR_SKILLS_REL) },
    { name: 'codex', base: path.join(dir, CODEX_SKILLS_REL) },
  ];

  for (const h of harnesses) {
    for (const skill of expectedSkills) {
      for (const file of skill.files) {
        const filePath = path.join(h.base, skill.name, file.rel);
        assert.ok(existsSync(filePath), `missing ${filePath}`);
        const content = readFileSync(filePath, 'utf8');
        assert.equal(content, file.text, `mismatch in ${filePath}`);
      }
      const giPath = path.join(h.base, skill.name, '.gitignore');
      assert.ok(existsSync(giPath), `missing ${giPath}`);
      assert.equal(readFileSync(giPath, 'utf8'), '*\n');
    }
  }

  const manifest = readJson(dir, path.join('.promptobus', 'manifest.json'));
  assert.deepEqual(manifest.harnesses, ['claude', 'cursor', 'codex']);
  assert.ok(manifest.ownedSkills);
  assert.deepEqual(manifest.ownedSkills.claude, [
    path.join('.claude', 'skills', 'orchestrate', '.gitignore'),
    path.join('.claude', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.claude', 'skills', 'solo-review', '.gitignore'),
    path.join('.claude', 'skills', 'solo-review', 'SKILL.md'),
  ]);
  assert.deepEqual(manifest.ownedSkills.cursor, [
    path.join('.cursor', 'skills', 'orchestrate', '.gitignore'),
    path.join('.cursor', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.cursor', 'skills', 'solo-review', '.gitignore'),
    path.join('.cursor', 'skills', 'solo-review', 'SKILL.md'),
  ]);
  assert.deepEqual(manifest.ownedSkills.codex, [
    path.join('.codex', 'skills', 'orchestrate', '.gitignore'),
    path.join('.codex', 'skills', 'orchestrate', 'SKILL.md'),
    path.join('.codex', 'skills', 'solo-review', '.gitignore'),
    path.join('.codex', 'skills', 'solo-review', 'SKILL.md'),
  ]);
  assert.deepEqual(homeHits(home), []);
});

test('--check and --dry-run detect modified or missing owned skill files', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor' }), 0);
  assert.equal(await doInstall(dir, home, { check: true }), 0);

  const claudeSkill = path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md');
  writeFileSync(claudeSkill, '# Hand modified skill content\n<!-- promptobus:owned -->\n');

  let checkCode;
  const checkOutput = await capture(async () => {
    checkCode = await doInstall(dir, home, { check: true });
  });
  assert.equal(checkCode, 1);
  assert.match(checkOutput, /drift: \.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md/);

  let dryRunCode;
  const dryRunOutput = await capture(async () => {
    dryRunCode = await doInstall(dir, home, { dryRun: true });
  });
  assert.equal(dryRunCode, 0);
  assert.match(dryRunOutput, /dry-run: would write \.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md/);

  // Reinstall fixes the drifted skill file
  assert.equal(await doInstall(dir, home, {}), 0);
  assert.equal(await doInstall(dir, home, { check: true }), 0);

  // Deleting an owned skill file is also detected as drift
  rmSync(claudeSkill);
  let deleteCheckCode;
  const deleteCheckOutput = await capture(async () => {
    deleteCheckCode = await doInstall(dir, home, { check: true });
  });
  assert.equal(deleteCheckCode, 1);
  assert.match(deleteCheckOutput, /drift: \.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md/);

  assert.deepEqual(homeHits(home), []);
});

test('uninstall removes owned skills, prunes empty skill dirs, and preserves foreign skills', async () => {
  const { dir, home } = sandbox();
  // Place foreign skills in claude and cursor skill locations
  const foreignClaude = path.join(dir, '.claude', 'skills', 'my-team-skill', 'SKILL.md');
  const foreignCursor = path.join(dir, '.cursor', 'skills', 'extra-skill', 'guide.md');
  mkdirSync(path.dirname(foreignClaude), { recursive: true });
  mkdirSync(path.dirname(foreignCursor), { recursive: true });
  writeFileSync(foreignClaude, '# Team skill\n');
  writeFileSync(foreignCursor, '# Extra guide\n');

  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor' }), 0);
  assert.ok(existsSync(foreignClaude));
  assert.ok(existsSync(foreignCursor));
  assert.ok(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md')));
  assert.ok(existsSync(path.join(dir, '.cursor', 'skills', 'orchestrate', 'SKILL.md')));

  // Uninstall cursor only
  assert.equal(await doUninstall(dir, home, { harnesses: 'cursor' }), 0);
  assert.equal(existsSync(path.join(dir, '.cursor', 'skills', 'orchestrate')), false);
  assert.equal(existsSync(path.join(dir, '.cursor', 'skills', 'solo-review')), false);
  assert.ok(existsSync(foreignCursor));
  assert.ok(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md')));

  // Uninstall remaining claude
  assert.equal(await doUninstall(dir, home), 0);
  assert.equal(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate')), false);
  assert.equal(existsSync(path.join(dir, '.claude', 'skills', 'solo-review')), false);
  assert.ok(existsSync(foreignClaude));
  assert.ok(existsSync(foreignCursor));

  const manifest = readJson(dir, path.join('.promptobus', 'manifest.json'));
  assert.deepEqual(manifest.harnesses, []);
  assert.deepEqual(manifest.ownedSkills, { claude: [], cursor: [], codex: [] });
  assert.deepEqual(homeHits(home), []);
});

test('install refuses to silently overwrite foreign skill file at package skill path', async () => {
  const { dir, home } = sandbox();
  const foreignSkill = path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md');
  mkdirSync(path.dirname(foreignSkill), { recursive: true });
  writeFileSync(foreignSkill, '# My custom unowned orchestrate skill\n');

  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'claude' }),
    (err) =>
      err instanceof GateError &&
      /\.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md already exists and is not owned/.test(err.message),
  );

  // --check with a foreign file names the path and foreign refusal, exits 1 and does not throw (N3, N8)
  let checkCode;
  const checkOutput = await capture(async () => {
    checkCode = await doInstall(dir, home, { harnesses: 'claude', check: true });
  });
  assert.equal(checkCode, 1);
  assert.match(checkOutput, /drift: \.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md — not owned by promptobus/);

  // --dry-run reports refusal of foreign file and exits 0 (N3, N8)
  let dryRunCode;
  const dryRunOutput = await capture(async () => {
    dryRunCode = await doInstall(dir, home, { harnesses: 'claude', dryRun: true });
  });
  assert.equal(dryRunCode, 0);
  assert.match(
    dryRunOutput,
    /dry-run: would refuse \.claude[\\/]skills[\\/]orchestrate[\\/]SKILL\.md — not owned by promptobus/,
  );
});

test('install recognizes ownership from in-file marker when manifest is absent', async () => {
  const { dir, home } = sandbox();
  const skillDir = path.join(dir, '.claude', 'skills', 'orchestrate');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, '.gitignore'), '*\n');
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: orchestrate\n---\n\n<!-- promptobus:owned -->\n\n# Old orchestrate\n',
  );

  // Manifest does not exist (fresh clone)
  assert.equal(existsSync(path.join(dir, '.promptobus', 'manifest.json')), false);

  // Install recognises in-file marker and succeeds
  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);

  const manifest = readJson(dir, path.join('.promptobus', 'manifest.json'));
  assert.deepEqual(manifest.harnesses, ['claude']);
  assert.ok(manifest.ownedSkills.claude.includes(path.join('.claude', 'skills', 'orchestrate', 'SKILL.md')));
});

test('uninstall succeeds when package skills directory is absent', async () => {
  const { dir, home } = sandbox();
  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor' }), 0);
  assert.ok(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md')));

  const missingSkills = path.join(dir, 'absent-skills');
  await assert.rejects(
    () => doInstall(dir, home, { harnesses: 'claude', skillsDir: missingSkills }),
    (err) => err instanceof GateError && err.message.includes('package skills directory is missing'),
  );

  // Uninstall succeeds even when package skills directory is absent (wanted is empty)
  assert.equal(await doUninstall(dir, home, { skillsDir: missingSkills }), 0);
  assert.equal(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate')), false);
});

test('packageSkills rejects missing directory, empty directory, and symlinks', () => {
  const { dir } = sandbox();
  assert.throws(
    () => packageSkills(path.join(dir, 'nonexistent')),
    (err) => err instanceof GateError && err.message.includes('package skills directory is missing'),
  );

  const emptyDir = path.join(dir, 'empty');
  mkdirSync(emptyDir);
  assert.throws(
    () => packageSkills(emptyDir),
    (err) => err instanceof GateError && err.message.includes('package skills directory has no skills'),
  );

  // Symlink to a directory at top level of skills/
  const topSymlinkDir = path.join(dir, 'top-symlink');
  const topTarget = path.join(dir, 'top-target');
  mkdirSync(topSymlinkDir, { recursive: true });
  mkdirSync(topTarget, { recursive: true });
  symlinkSync(topTarget, path.join(topSymlinkDir, 'linked-skill'));
  assert.throws(
    () => packageSkills(topSymlinkDir),
    (err) => err instanceof GateError && err.message.includes('package skills contains symlink'),
  );

  // Symlink to a file inside a skill
  const symlinkDir = path.join(dir, 'with-symlink');
  const dummyTarget = path.join(dir, 'target');
  mkdirSync(path.join(symlinkDir, 'skill-a'), { recursive: true });
  writeFileSync(dummyTarget, 'dummy');
  symlinkSync(dummyTarget, path.join(symlinkDir, 'skill-a', 'link'));
  assert.throws(
    () => packageSkills(symlinkDir),
    (err) => err instanceof GateError && err.message.includes('package skills contains symlink'),
  );
});

test('installed skills with self-ignoring .gitignore remain untracked in git', async () => {
  const { dir, home } = sandbox();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  // Add a .gitignore to ignore machine-local .promptobus/ and promptobus.json
  writeFileSync(path.join(dir, '.gitignore'), '.promptobus/\npromptobus.json\n');
  spawnSync('git', ['add', '.gitignore'], { cwd: dir });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  assert.equal(await doInstall(dir, home, { harnesses: 'claude,cursor,codex' }), 0);

  // Skill files exist on disk
  assert.ok(existsSync(path.join(dir, '.claude', 'skills', 'orchestrate', 'SKILL.md')));
  assert.ok(existsSync(path.join(dir, '.cursor', 'skills', 'orchestrate', 'SKILL.md')));
  assert.ok(existsSync(path.join(dir, '.codex', 'skills', 'orchestrate', 'SKILL.md')));

  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' });
  assert.equal(status.status, 0);
  assert.ok(!status.stdout.includes('.agents/'));
  const ignored = spawnSync('git', ['check-ignore', '--', ownerFile, ownerLock], { cwd: dir, encoding: 'utf8' });
  assert.equal(ignored.status, 0);
  assert.deepEqual(ignored.stdout.trim().split('\n'), [ownerFile, ownerLock]);
  const lines = status.stdout.split('\n').filter(Boolean);
  // Control: .claude/settings.json is seen as an untracked file
  assert.ok(
    lines.some((l) => l.includes('.claude/settings.json') || l.includes('.claude\\settings.json')),
    'untracked control files must be listed',
  );
  // Assertion: no line in untracked files list contains skills
  assert.ok(
    lines.every((l) => !l.includes('skills')),
    'laid-out skills must not appear in untracked files',
  );
});

test('standalone install and uninstall refuse a legacy workspace before writing', () => {
  const { dir, home } = sandbox();
  mkdirSync(path.join(dir, '.agents'));
  writeFileSync(path.join(dir, '.agents/installed.json'), '{}\n');
  writeFileSync(path.join(dir, 'promptobus.json'), '{"tools":["codex"]}\n');
  const before = readdirSync(dir, { recursive: true }).sort();
  for (const args of [['install', '--harnesses', 'codex'], ['uninstall']]) {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: envOf(home), encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /legacy-workspace-root/);
    assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
    assert.equal(fileText(dir, 'promptobus.json'), '{"tools":["codex"]}\n');
    assert.equal(fileText(dir, '.agents/installed.json'), '{}\n');
  }
});

const ownerFile = '.agents/promptobus-install-owner.json';
const ownerLock = '.agents/promptobus-install-owner.lock';
const committed = () => ({ status: 'prepared', apply: () => ({ status: 'committed', value: 'done' }) });
function treeState(root) {
  const paths = readdirSync(root, { recursive: true }).sort();
  return paths.map((rel) => {
    const f = path.join(root, rel),
      s = lstatSync(f);
    return [rel, s.mode, s.isFile() ? readFileSync(f).toString('base64') : s.isSymbolicLink() ? readlinkSync(f) : null];
  });
}
function request(root, owner, mode = 'write', operationId = 'setup') {
  return { root, owner, mode, operationId };
}
test('legacy workspace signs use the selected root, without following a final link', async () => {
  for (const sign of ['base', 'tools.json', 'manifest.json', 'installed.json']) {
    const { dir, home } = sandbox();
    mkdirSync(path.join(dir, '.agents'));
    mkdirSync(path.join(dir, 'sub'));
    if (sign !== 'installed.json') {
      writeFileSync(path.join(dir, 'modules.lock'), '{}');
      writeFileSync(path.join(dir, 'AGENTS.md'), 'shared');
    }
    writeFileSync(path.join(dir, 'promptobus.json'), '{"tools":["opencode"]}');
    if (sign === 'base') symlinkSync(path.join(dir, 'missing'), path.join(dir, '.agents/base'), 'dir');
    else writeFileSync(path.join(dir, '.agents', sign), 'antigravity');
    const before = treeState(dir);
    const metadata = path.join(dir, '.agents');
    utimesSync(metadata, 1234567890, 1234567890);
    const untouched = lstatSync(metadata, { bigint: true }).mtimeNs;
    const got = inspectInstallRootOwnership(dir);
    assert.equal(got.status, 'inspected');
    assert.equal(got.snapshot.marker, null);
    assert.equal((await withInstallRootOwnership(request(dir, 'standalone'), committed)).code, 'legacy-workspace-root');
    await assert.rejects(
      () => doInstall(dir, home, { cwd: path.join(dir, 'sub'), harnesses: 'cursor' }),
      /legacy-workspace-root/,
    );
    await assert.rejects(() => doUninstall(dir, home), /legacy-workspace-root/);
    assert.equal(
      lstatSync(metadata, { bigint: true }).mtimeNs,
      untouched,
      'legacy refusal must precede even a transient lock',
    );
    assert.deepEqual(treeState(dir), before);
    const inner = path.join(dir, 'sub');
    writeFileSync(path.join(inner, 'promptobus.json'), '{}');
    assert.equal(await doInstall(inner, home, { harnesses: 'cursor' }), 0);
    assert.equal(await doUninstall(inner, home), 0);
    assert.equal(inspectInstallRootOwnership(dir).snapshot.marker, null);
  }
  const { dir, home } = sandbox();
  writeFileSync(path.join(dir, 'modules.lock'), '{}');
  writeFileSync(path.join(dir, 'AGENTS.md'), 'keep');
  const before = treeState(dir);
  await doInstall(dir, home, { dryRun: true, harnesses: 'codex' });
  await doInstall(dir, home, { check: true, harnesses: 'codex' });
  assert.deepEqual(treeState(dir), before);
  await doInstall(dir, home, { harnesses: 'codex' });
  assert.equal(inspectInstallRootOwnership(dir).snapshot.marker.owner, 'standalone');
});

test('install root identity binds aliases and rejects copied, linked or malformed markers', async () => {
  const { dir, home: other } = sandbox();
  const link = path.join(other, 'alias');
  symlinkSync(dir, link, 'junction');
  const a = inspectInstallRootOwnership(dir).snapshot;
  assert.deepEqual(inspectInstallRootOwnership(link).snapshot, a);
  assert.notDeepEqual(inspectInstallRootOwnership(other).snapshot.rootIdentity, a.rootIdentity);
  const known = statSync(dir, { bigint: true });
  assert.deepEqual(a.rootIdentity, { dev: String(known.dev), ino: String(known.ino) });
  await withInstallRootOwnership(request(link, 'workspace'), committed);
  mkdirSync(path.join(other, '.agents'));
  const dest = path.join(other, ownerFile);
  copyFileSync(path.join(dir, ownerFile), dest);
  for (const variant of ['copied', 'hardlink', 'link', 'unknown']) {
    if (variant !== 'copied') rmSync(dest);
    if (variant === 'hardlink') linkSync(path.join(dir, ownerFile), dest);
    if (variant === 'link') symlinkSync(path.join(dir, ownerFile), dest, 'file');
    if (variant === 'unknown')
      writeFileSync(dest, JSON.stringify({ ...a, version: 2, state: 'active', owner: 'workspace' }));
    assert.equal(inspectInstallRootOwnership(other).code, 'unsafe-root', variant);
    assert.equal((await withInstallRootOwnership(request(other, 'standalone'), committed)).code, 'unsafe-root');
  }
  assert.equal(inspectInstallRootOwnership(path.join(other, 'absent')).code, 'unsafe-root');
});

test('standalone and workspace serialize both installation orders across an alias', async () => {
  const { dir, home } = sandbox();
  const alias = path.join(home, 'alias');
  symlinkSync(dir, alias, 'junction');
  await doInstall(dir, home, { harnesses: 'claude' });
  const before = treeState(dir);
  assert.equal((await withInstallRootOwnership(request(alias, 'workspace'), committed)).code, 'owner-conflict');
  assert.deepEqual(treeState(dir), before);
  await doUninstall(alias, home);
  assert.equal(inspectInstallRootOwnership(dir).snapshot.marker, null);
  const entered = Promise.withResolvers(),
    proceed = Promise.withResolvers();
  const claimed = withInstallRootOwnership(request(alias, 'workspace'), async () => {
    entered.resolve();
    await proceed.promise;
    return {
      status: 'prepared',
      apply: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(existsSync(path.join(dir, ownerLock)));
        assert.equal(inspectInstallRootOwnership(dir).snapshot.marker.state, 'pending');
        return { status: 'committed', value: true };
      },
    };
  });
  await entered.promise;
  const queued = doInstall(dir, home, { harnesses: 'cursor' });
  proceed.resolve();
  assert.equal((await claimed).status, 'committed');
  await assert.rejects(queued, /owner-conflict/);
  writeFileSync(path.join(dir, '.agents/installed.json'), '{}');
  assert.equal((await withInstallRootOwnership(request(alias, 'standalone'), committed)).code, 'owner-conflict');
  const owned = treeState(dir);
  await assert.rejects(() => doUninstall(alias, home), /owner-conflict/);
  assert.deepEqual(treeState(dir), owned);
});

test('recovery after process exit keeps pending and handoff bound to the originating owner and operation', async () => {
  for (const phase of ['pending', 'handoff']) {
    const { dir } = sandbox();
    const req = request(dir, 'workspace', phase === 'handoff' ? 'handoff' : 'write', 'interrupted');
    if (phase === 'handoff') {
      await withInstallRootOwnership(request(dir, 'workspace'), committed);
      req.to = 'standalone';
    }
    const script =
      "import {withInstallRootOwnership} from 'promptobus/integration'; await withInstallRootOwnership(JSON.parse(process.argv[1]),()=>({status:'prepared',apply:()=>process.exit(73)}));";
    const exited = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(req)], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(exited.status, 73, exited.stderr);
    const bytes = readFileSync(path.join(dir, ownerFile));
    assert.equal(JSON.parse(bytes).state, phase);
    for (const [owner, id] of [
      ['standalone', 'interrupted'],
      ['workspace', 'different'],
    ]) {
      const res = await withInstallRootOwnership(request(dir, owner, 'recover', id), committed);
      assert.equal(res.code, 'operation-conflict');
      assert.deepEqual(readFileSync(path.join(dir, ownerFile)), bytes);
    }
    const retry = request(dir, 'workspace', 'recover', 'interrupted');
    assert.equal(
      (
        await withInstallRootOwnership(retry, () => ({
          status: 'prepared',
          apply: () => {
            throw new Error('incomplete');
          },
        }))
      ).status,
      'unresolved',
    );
    assert.deepEqual(readFileSync(path.join(dir, ownerFile)), bytes);
    assert.equal((await withInstallRootOwnership(retry, committed)).status, 'committed');
    assert.equal(
      inspectInstallRootOwnership(dir).snapshot.marker.owner,
      phase === 'handoff' ? 'standalone' : 'workspace',
    );
    assert.ok(!existsSync(path.join(dir, ownerLock)));
  }
});
test('refused preparation, confirmed rollback and workspace evidence arriving under lock preserve prior ownership', async () => {
  const { dir } = sandbox();
  const req = request(dir, 'standalone');
  assert.equal(
    (await withInstallRootOwnership(req, () => ({ status: 'refused', reason: 'foreign hook' }))).code,
    'operation-conflict',
  );
  assert.deepEqual(treeState(dir), []);
  const rollback = (restore) => () => ({
    status: 'prepared',
    apply: () => ({ status: 'rolled-back', restore, reason: 'confirmed' }),
  });
  assert.equal((await withInstallRootOwnership(req, rollback('absent'))).status, 'rolled-back');
  assert.deepEqual(treeState(dir), []);
  const late = await withInstallRootOwnership(req, () => {
    writeFileSync(path.join(dir, '.agents/installed.json'), 'concurrent');
    return committed();
  });
  assert.equal(late.code, 'legacy-workspace-root');
  assert.deepEqual(readdirSync(path.join(dir, '.agents')), ['installed.json']);
  rmSync(path.join(dir, '.agents/installed.json'));
  await withInstallRootOwnership(req, committed);
  const file = path.join(dir, ownerFile);
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file))));
  chmodSync(file, 0o640);
  const before = treeState(dir);
  const handoff = { ...req, mode: 'handoff', to: 'workspace' };
  assert.equal((await withInstallRootOwnership(handoff, rollback('active'))).status, 'rolled-back');
  assert.deepEqual(treeState(dir), before);
});

test('sealed skill layout, inaccessible metadata and foreign callback preserve all files and modes', async () => {
  const { dir, home } = sandbox();
  mkdirSync(path.join(dir, '.claude'));
  const store = path.join(home, 'bundle');
  mkdirSync(store);
  writeFileSync(path.join(store, 'sentinel'), 'sealed', { mode: 0o444 });
  symlinkSync(store, path.join(dir, '.claude/skills'), 'junction');
  const sealed = treeState(store),
    before = treeState(dir);
  await assert.rejects(() => doInstall(dir, home, { harnesses: 'claude' }), /physical directory/);
  assert.deepEqual(treeState(dir), before);
  assert.deepEqual(treeState(store), sealed);
  mkdirSync(path.join(dir, '.agents'));
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(path.join(dir, '.agents'), 0);
    try {
      await assert.rejects(() => doUninstall(dir, home), /EACCES/);
      assert.equal(lstatSync(path.join(dir, '.agents')).mode & 0o777, 0);
    } finally {
      chmodSync(path.join(dir, '.agents'), 0o700);
    }
  }
  rmSync(path.join(dir, '.claude/skills'));
  await doInstall(dir, home, { harnesses: 'claude' });
  const file = path.join(dir, '.claude/settings.json');
  const data = JSON.parse(readFileSync(file));
  data.hooks.Stop.push({ hooks: [{ type: 'command', command: '"/another/node" "/another/bin" guard' }] });
  writeFileSync(file, JSON.stringify(data));
  chmodSync(file, 0o640);
  const foreign = treeState(dir);
  for (const f of [() => doInstall(dir, home, { harnesses: 'cursor' }), () => doUninstall(dir, home)]) {
    await assert.rejects(f, /Unconfirmed guard ownership/);
    assert.deepEqual(treeState(dir), foreign);
  }
});

test('standalone retries its interrupted CLI plan only while the recorded file evidence matches', async () => {
  const { dir, home } = sandbox();
  const preload = path.join(home, 'interrupt.mjs');
  writeFileSync(path.join(dir, 'promptobus.json'), '{"tools":["claude"]}\n');
  writeFileSync(
    preload,
    `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; import path from 'node:path';
    const link=fs.linkSync;
    fs.linkSync=(a,b)=>{link(a,b); if(b===path.join(process.cwd(),'.claude','settings.json')) process.exit(74);};
    syncBuiltinESMExports();`,
  );
  const cli = (args) => spawnSync(process.execPath, args, { cwd: dir, env: envOf(home), encoding: 'utf8' });
  const args = [BIN, 'install', '--harnesses', 'claude'];
  assert.equal(cli(['--import', preload, ...args]).status, 74);
  const bytes = readFileSync(path.join(dir, ownerFile));
  assert.equal(JSON.parse(bytes).state, 'pending');
  assert.equal(cli([BIN, 'uninstall']).status, 1);
  const native = path.join(dir, '.claude/settings.json');
  const original = readFileSync(native);
  writeFileSync(native, '{"user":"changed"}');
  const refused = cli(args);
  assert.equal(refused.status, 1);
  assert.deepEqual(readFileSync(path.join(dir, ownerFile)), bytes);
  assert.equal(readFileSync(native, 'utf8'), '{"user":"changed"}');
  writeFileSync(native, original);
  const retried = cli(args);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(inspectInstallRootOwnership(dir).snapshot.marker.state, 'active');
  assert.equal(cli([BIN, 'uninstall']).status, 0);
  assert.equal(inspectInstallRootOwnership(dir).snapshot.marker, null);
});

test('unprovable physical identity refuses inspection and both CLI writers without a new directory', () => {
  const { dir, home } = sandbox();
  const preload = path.join(home, 'identity.mjs');
  writeFileSync(
    preload,
    `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const stat=fs.statSync;
    fs.statSync=(p,options)=>{const entry=stat(p,options); if(options?.bigint && p===fs.realpathSync(process.cwd())) entry.ino=0n; return entry;};
    syncBuiltinESMExports();`,
  );
  for (const args of [['install', '--harnesses', 'codex'], ['uninstall']]) {
    const result = spawnSync(process.execPath, ['--import', preload, BIN, ...args], {
      cwd: dir,
      env: envOf(home),
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /unsafe-root/);
    assert.deepEqual(treeState(dir), []);
  }
});

test('bad control paths and an inconsistent legacy manifest cannot acquire the root', async () => {
  const { dir, home } = sandbox();
  symlinkSync(home, path.join(dir, '.agents'), 'junction');
  const before = treeState(home);
  assert.equal(inspectInstallRootOwnership(dir).code, 'unsafe-root');
  await assert.rejects(() => doInstall(dir, home, { harnesses: 'cursor' }), /unsafe-root/);
  assert.deepEqual(treeState(home), before);
  rmSync(path.join(dir, '.agents'));
  mkdirSync(path.join(dir, '.agents'));
  symlinkSync(home, path.join(dir, ownerLock), 'junction');
  assert.equal((await withInstallRootOwnership(request(dir, 'workspace'), committed)).code, 'unsafe-root');
  assert.deepEqual(treeState(home), before);
  rmSync(path.join(dir, ownerLock));
  await doInstall(dir, home, { harnesses: 'claude' });
  rmSync(path.join(dir, ownerFile));
  const file = path.join(dir, '.claude/settings.json');
  writeFileSync(file, '{"hooks":{}}');
  const unconfirmed = treeState(dir);
  await assert.rejects(() => doUninstall(dir, home), /Install manifest disagrees/);
  assert.deepEqual(treeState(dir), unconfirmed);
});

function listing(dir) {
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : null;
}

function codexProfile(root, command = 'profile-session-start') {
  return {
    profile: 'workspace-owner',
    busUrl: 'http://127.0.0.1:9/mcp/bus',
    root,
    home: path.join(root, '.promptobus'),
    server: { url: 'http://127.0.0.1:9/mcp/bus', http_headers_helper: 'helper', required: true },
    startHook: { type: 'command', command },
    execPlanCommand: 'exec-plan',
  };
}

function claudeProfile(root, command = 'claude-profile-session-start') {
  return {
    mode: 'standalone',
    harness: 'claude',
    profile: 'workspace-claude',
    busUrl: 'http://127.0.0.1:9/mcp/bus',
    root,
    home: path.join(root, '.promptobus'),
    server: { type: 'http', url: 'http://127.0.0.1:9/mcp/bus', headersHelper: 'helper' },
    startHook: { type: 'command', command },
    execPlanCommand: 'exec-plan',
  };
}

function plannedCallbacks(plan, harness) {
  const rel = INSTALL_TARGETS[harness].hooksRel;
  const write = plan.writes.find((item) => item.rel === rel);
  assert.equal(typeof write?.text, 'string');
  const hooks = JSON.parse(write.text).hooks;
  if (harness === 'cursor') {
    return (hooks.stop ?? []).map((group) => ({
      event: 'stop',
      command: group.command,
      type: group.type,
      matcher: group.matcher,
      timeout: group.timeout,
    }));
  }
  const callbacks = [];
  for (const event of ['Stop', 'SessionStart']) {
    for (const group of hooks[event] ?? []) {
      for (const hook of group.hooks ?? []) {
        callbacks.push({
          event,
          command: hook.command,
          type: hook.type,
          matcher: group.matcher,
          timeout: hook.timeout,
        });
      }
    }
  }
  return callbacks;
}

function assertIntentsMatchPlan(intents, plan, harnesses) {
  for (const harness of harnesses) {
    const mine = intents.filter((intent) => intent.target === harness);
    const callbacks = plannedCallbacks(plan, harness);
    assert.equal(callbacks.length, mine.length);
    mine.forEach((intent, index) => {
      const callback = callbacks[index];
      assert.deepEqual(Object.keys(intent).sort(), ['command', 'event', 'owner', 'target']);
      assert.equal(intent.owner, `guard:${intent.event}:0`);
      assert.equal(callback.event, intent.event);
      assert.equal(callback.command, intent.command);
      assert.equal(callback.matcher, undefined);
      assert.equal(callback.timeout, undefined);
      assert.equal(callback.type, harness === 'cursor' ? undefined : 'command');
    });
  }
}

test('planHookIntents matches planHookInstall callbacks without reading or writing hook files', () => {
  const { dir } = sandbox();
  const host = hostOf(dir);
  const harnesses = ['claude', 'cursor', 'codex'];
  const before = listing(dir);
  const intents = planHookIntents(host, dir, harnesses);
  const plan = planHookInstall(host, dir, harnesses);
  assert.deepEqual(listing(dir), before);
  assert.deepEqual(
    intents.map((intent) => intent.event),
    ['Stop', 'SessionStart', 'stop', 'Stop', 'SessionStart'],
  );
  assertIntentsMatchPlan(intents, plan, harnesses);
  const broken = path.join(dir, '.claude', 'settings.json');
  mkdirSync(path.dirname(broken), { recursive: true });
  writeFileSync(broken, '{ not json');
  const unread = planHookIntents(host, dir, ['claude']);
  assert.equal(readFileSync(broken, 'utf8'), '{ not json');
  assert.deepEqual(
    unread.map((intent) => intent.event),
    ['Stop', 'SessionStart'],
  );
  assert.equal(
    unread.some((intent) => intent.command.includes('not json')),
    false,
  );
  assert.throws(
    () => planHookInstall(host, dir, ['claude']),
    (error) => error instanceof GateError,
  );
});

test('planHookIntents keeps an approved profile on its checkout and refuses a foreign root', () => {
  const { dir } = sandbox();
  const workspace = realpathSync(dir);
  const nested = path.join(workspace, 'nested-checkout');
  mkdirSync(nested);
  const alias = path.join(workspace, 'owner-alias');
  symlinkSync(workspace, alias);
  const host = hostOf(workspace);
  const codex = codexProfile(workspace);
  const claude = claudeProfile(workspace);
  const codexHarnesses = ['claude', 'codex'];
  const before = listing(workspace);
  const codexIntents = planHookIntents(host, workspace, codexHarnesses, { rootProfile: codex });
  const codexPlan = planHookInstall(host, workspace, codexHarnesses, { rootProfile: codex });
  assert.deepEqual(listing(workspace), before);
  assertIntentsMatchPlan(codexIntents, codexPlan, codexHarnesses);
  assert.equal(
    codexIntents.find((intent) => intent.target === 'codex' && intent.event === 'SessionStart').command,
    codex.startHook.command,
  );
  assert.equal(
    codexIntents
      .find((intent) => intent.target === 'codex' && intent.event === 'Stop')
      .command.includes(codex.startHook.command),
    false,
  );
  assert.equal(
    codexIntents
      .find((intent) => intent.target === 'claude' && intent.event === 'SessionStart')
      .command.includes(codex.startHook.command),
    false,
  );
  const nestedIntents = planHookIntents(host, nested, ['codex'], {
    rootProfile: codex,
    profileOwnerRoot: alias,
  });
  assert.equal(nestedIntents.find((intent) => intent.event === 'SessionStart').command, codex.startHook.command);
  const claudeIntents = planHookIntents(host, nested, ['claude'], {
    rootProfile: claude,
    profileOwnerRoot: workspace,
  });
  assert.equal(claudeIntents.find((intent) => intent.event === 'SessionStart').command, claude.startHook.command);
  assert.equal(
    claudeIntents.find((intent) => intent.event === 'Stop').command.includes(claude.startHook.command),
    false,
  );
  const { dir: foreignDir } = sandbox();
  const foreign = realpathSync(foreignDir);
  const foreignHost = hostOf(foreign);
  assert.throws(
    () => planHookIntents(foreignHost, foreign, ['codex'], { rootProfile: codex }),
    (error) => error instanceof GateError && error.message.includes('approved profile scope'),
  );
  assert.throws(
    () => planHookIntents(host, foreign, ['codex'], { rootProfile: codex, profileOwnerRoot: workspace }),
    (error) => error instanceof GateError && error.message.includes('approved profile scope'),
  );
  assert.deepEqual(listing(foreign), []);
  const preserved = planHookInstall(foreignHost, foreign, ['codex'], { rootProfile: codex });
  assert.equal(
    plannedCallbacks(preserved, 'codex').find((callback) => callback.event === 'SessionStart').command,
    codex.startHook.command,
  );
});

test('planHookIntents refuses an empty command, a wrong harness, and a relative root before planning', () => {
  const { dir } = sandbox();
  const root = realpathSync(dir);
  const host = hostOf(root);
  const profile = codexProfile(root);
  const missing = path.join(root, 'not-created');
  const before = listing(root);
  assert.throws(
    () =>
      planHookIntents(host, root, ['codex'], {
        rootProfile: { ...profile, startHook: { type: 'command', command: '   ' } },
      }),
    (error) => error instanceof GateError && error.message.includes('selected native harness'),
  );
  assert.throws(
    () => planHookIntents(host, root, ['claude'], { rootProfile: profile }),
    (error) => error instanceof GateError && error.message.includes('selected native harness'),
  );
  assert.throws(
    () =>
      planHookIntents(host, root, ['cursor'], {
        rootProfile: { ...claudeProfile(root), harness: 'cursor' },
      }),
    (error) => error instanceof GateError && error.message.includes('selected native harness'),
  );
  assert.throws(
    () => planHookIntents(host, 'relative/root', ['codex']),
    (error) => error instanceof GateError && error.message.includes('absolute layout root'),
  );
  assert.throws(
    () => planHookIntents(host, missing, ['codex'], { rootProfile: profile, profileOwnerRoot: root }),
    (error) => error instanceof GateError && error.message.includes('approved profile scope'),
  );
  assert.equal(existsSync(missing), false);
  assert.deepEqual(listing(root), before);
});

test('a user callback in the same hook group survives repeat install and uninstall', async () => {
  const { dir, home } = sandbox();
  const rel = path.join('.claude', 'settings.json');
  const user = {
    hooks: {
      Stop: [
        {
          hooks: [
            { type: 'command', command: 'echo user-stays' },
            { type: 'command', command: 'echo user-same-group' },
          ],
        },
      ],
    },
  };
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, rel), `${JSON.stringify(user, null, 2)}\n`);
  const host = hostOf(dir);
  const before = readFileSync(path.join(dir, rel), 'utf8');
  const intents = planHookIntents(host, dir, ['claude']);
  assert.equal(readFileSync(path.join(dir, rel), 'utf8'), before);
  assert.equal(
    intents.some((intent) => intent.command.includes('echo user-')),
    false,
  );
  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  const installed = readJson(dir, rel);
  assert.deepEqual(
    installed.hooks.Stop[0].hooks.map((hook) => hook.command),
    ['echo user-stays', 'echo user-same-group'],
  );
  assert.equal(installed.hooks.Stop[1].hooks[0].command, intents.find((intent) => intent.event === 'Stop').command);
  assert.equal(
    installed.hooks.SessionStart[0].hooks[0].command,
    intents.find((intent) => intent.event === 'SessionStart').command,
  );
  const first = fileText(dir, rel);
  assert.equal(await doInstall(dir, home, { harnesses: 'claude' }), 0);
  assert.equal(fileText(dir, rel), first);
  assert.equal(await doUninstall(dir, home), 0);
  const left = readJson(dir, rel);
  assert.deepEqual(
    left.hooks.Stop[0].hooks.map((hook) => hook.command),
    ['echo user-stays', 'echo user-same-group'],
  );
  assert.equal(Object.hasOwn(left.hooks, 'SessionStart'), false);
  assert.equal(
    left.hooks.Stop.some((group) => String(group.hooks?.[0]?.command).includes('promptobus guard')),
    false,
  );
});
