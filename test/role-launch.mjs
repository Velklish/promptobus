import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from '../dist/fs/shell.js';
import { capture } from './console.mjs';

export async function captureLaunch(launch) {
  let plan;
  const output = await capture(async () => {
    plan = await launch();
  });
  return { plan, output };
}

export function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} in ${cwd}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}

export async function withContact(session, socket, run) {
  const contact = {
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    CLAUDE_CODE_MESSAGING_TOKEN: 'pb233',
  };
  const saved = Object.keys(contact).map((key) => [key, process.env[key]]);
  Object.assign(process.env, contact);
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function assertSessionStart(settings, guard, args) {
  const groups = settings.hooks?.SessionStart;
  assert.equal(groups?.length, 1);
  assert.equal(groups[0].hooks?.length, 1);
  const [hook] = groups[0].hooks;
  assert.equal(hook.type, 'command');
  assert.equal(hook.command, `${guard} ${args.map(shellQuote).join(' ')}`);
}

export function assertRules(role, expected, plan, dry, live) {
  assert.ok(Array.isArray(plan.rules), `${role} plan: missing rules list`);
  const printed = (source, output) => {
    assert.equal(typeof output, 'string', `${role} ${source} output`);
    const lines = output.split('\n').map((line) => line.trim());
    const header = lines.indexOf(`${role} rules:`);
    assert.notEqual(header, -1, `${role} ${source}: missing rules header`);
    const rules = [];
    for (const file of lines.slice(header + 1)) {
      if (!path.isAbsolute(file)) break;
      rules.push(file);
    }
    return rules;
  };
  for (const [source, output] of [
    ['plan', null],
    ['dry-run', dry],
    ['live', live],
  ]) {
    const files = source === 'plan' ? plan.rules : printed(source, output);
    for (let i = 0; i < Math.max(expected.length, files.length); i++) {
      assert.equal(
        files[i],
        expected[i],
        `${role} ${source} rule ${i + 1}: expected ${expected[i] ?? '<end>'}, got ${files[i] ?? '<end>'}`,
      );
    }
  }
}

export async function assertRole(address, harness, { driver, address: actual }) {
  const role = address.split(':')[0];
  const { roleHarnessRefusal } = await import('../lib/drivers.js');
  assert.equal(actual, address);
  assert.equal(driver.id, harness);
  assert.equal(roleHarnessRefusal(driver, role), null);
  assert.equal(driver.capabilities.mcpDenyTools, true);
  const missing = roleHarnessRefusal({ ...driver, mcpDenyTools: undefined }, role);
  if (role === 'reviewer') assert.match(missing, /mcpDenyTools/);
  else assert.equal(missing, null);
}

const cli = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));

export function runCli(cwd, args, env) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return { status: result.status, text: result.stdout + result.stderr };
}

export function assertCliRefusal({ status, text }) {
  assert.equal(status, 1, text);
  assert.doesNotMatch(text, /\n\s+at /);
  assert.doesNotMatch(text, /^Error:/m);
}

// fail() exits. Run the actual command in a child with the fixture's PATH.
export function runRole(command, root, options, env, cwd) {
  const url = new URL(`../lib/${command}.js`, import.meta.url).href;
  const script = `const m = await import(${JSON.stringify(url)});
    await m.${command}(${JSON.stringify(root)}, ${JSON.stringify(options)});`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env, cwd });
}

export const oldClaudeTool = {
  ok: false,
  found: true,
  reason: 'Claude Code: found version 2.1.100, need 2.1.169 or newer',
};

export function assertOldClaude(role, { status, signal, stdout, stderr }) {
  assert.equal(signal, null);
  assert.equal(status, 1, `${role} status=${status} signal=${signal} stdout=${stdout} stderr=${stderr}`);
  assert.match(stderr, /2\.1\.100/);
  assert.match(stderr, /2\.1\.169/);
  assert.doesNotMatch(stdout + stderr, /unknown flag/);
}
