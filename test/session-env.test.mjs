// The environment a lifted participant inherits. Run: npm test
//
// Subject: a participant must not be able to READ its parent's session — not merely have the
// mechanism decline to use it. Measured 2026-09-12 across all three drivers on a synthetic
// parent environment, which is enough because `sessionEnv` is pure and `lib/spawn.js` calls
// exactly the one on the driver object:
//
//   before PB-182   claude 8/10 parent values survived, codex 9/10, cursor 8/10, and
//                   `sessionIdentity()` returned the PARENT's id in all three.
//
// `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` are why this is not only
// wrong data: they are the pair `registerWake` writes into the contact point and the warden
// knocks with, so a participant held its orchestrator's wake credentials. Whether a knock from
// a stranger holding that token is accepted was NOT measured and is not claimed here.
//
// The ordering is a check of its own. Two drivers merged `extra` and then deleted, so a host
// naming a dropped variable would have had it silently removed; Codex deleted first and merged
// after, so the caller won. With a one-name list that was cosmetic; with this list it is not,
// and the contract is Codex's order for everyone.
//
// Written against `node:test` rather than the shared `check` helper. That is also why `home.mjs` is
// imported by hand and first, before anything that could read the real home: `check.mjs` is
// where every other file picks the diversion up.
import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const lib = (name) => import(path.join(here, '..', 'lib', name));

const { PARENT_SESSION_ENV } = await lib('session-env.js');
const { bindSessionIdentity, sessionIdentity } = await lib('store.js');
// Without this the core is UNBOUND and answers `null` for every environment, so the
// identity assertion below would hold with the drop reverted. See the positive control.
// The opencode check below rides the same purity argument; its own measurement is the live lift.
bindSessionIdentity((await lib('drivers.js')).resolveSessionIdentity);
const drivers = {
  claude: (await lib('driver-claude.js')).claudeDriver,
  codex: (await lib('driver-codex.js')).codexDriver,
  cursor: (await lib('driver-cursor.js')).cursorDriver,
  opencode: (await lib('driver-opencode.js')).opencodeDriver,
};

for (const [name, driver] of Object.entries(drivers)) {
  test(`${name}: a managed child drops every root launch key and retains the private owner bootstrap reference`, () => {
    const output = driver.sessionEnv(
      {
        PROMPTOBUS_ROOT_LAUNCH_FILE: '/private/root-launch',
        PROMPTOBUS_ROOT_PROFILE: 'parent-profile',
        PROMPTOBUS_OWNER_ENV_FILE: '/private/owner-environment',
      },
      { PROMPTOBUS_ROOT_FUTURE_KEY: 'caller-root-only' },
    );
    assert.deepEqual(
      Object.keys(output).filter((key) => key.startsWith('PROMPTOBUS_ROOT_')),
      [],
    );
    assert.equal(output.PROMPTOBUS_OWNER_ENV_FILE, '/private/owner-environment');
  });
}

const OPENCODE_PARENT = {
  PROMPTOBUS_OPENCODE_SESSION: '/parent/opencode-session.json',
  OPENCODE_SERVER_PASSWORD: 'PARENT-PASSWORD',
  OPENCODE_CONFIG: '/parent/opencode.json',
  OPENCODE_CONFIG_DIR: '/parent/.opencode',
  OPENCODE_CONFIG_CONTENT: '{"mcp":{"servers":{"parent":{}}}}',
  OPENCODE_SESSION_ID: 'PARENT-SESSION',
};

// A parent that carries every name plus one the mechanism sets itself, so a drop that takes too
// much is as visible as one that takes too little.
const PARENT = Object.fromEntries([
  ...PARENT_SESSION_ENV.map((name) => [name, `PARENT-${name}`]),
  ...Object.entries(OPENCODE_PARENT),
  ['PATH', '/usr/bin'],
  ['HOME', '/home/parent'],
  ['PROMPTOBUS_HOME', '/home/parent/.promptobus'],
]);

// A name still PRESENT counts as survived whatever its value: comparing to the parent's
// value would let a mutation that overwrites instead of deleting pass both checks here.
const survivors = (driver) => {
  const out = driver.sessionEnv(PARENT, {});
  return [...new Set([...PARENT_SESSION_ENV, ...Object.keys(OPENCODE_PARENT)])].filter((name) =>
    Object.hasOwn(out, name),
  );
};

function pinsDropAndOrder(name) {
  const driver = drivers[name];
  assert.deepEqual(survivors(driver), [], `${name}: these parent variables reached the participant`);
  assert.equal(
    sessionIdentity(driver.sessionEnv(PARENT, {})),
    null,
    `${name}: sessionIdentity() still answers from the parent's environment`,
  );
  // `extra` on top of the drop, not under it: a caller that names a dropped variable wins.
  const extra = {
    CLAUDE_CODE_SESSION_ID: 'SET-BY-THE-CALLER',
    ...Object.fromEntries(Object.keys(OPENCODE_PARENT).map((key) => [key, `CHILD-${key}`])),
  };
  assert.equal(
    driver.sessionEnv(PARENT, extra).CLAUDE_CODE_SESSION_ID,
    'SET-BY-THE-CALLER',
    `${name}: the drop list deleted a value the caller set deliberately`,
  );
  for (const key of Object.keys(OPENCODE_PARENT)) {
    assert.equal(
      driver.sessionEnv(PARENT, extra)[key],
      extra[key],
      `${name}: the drop list deleted the child's ${key}`,
    );
  }
  // What the mechanism and the shell legitimately need is untouched.
  const kept = driver.sessionEnv(PARENT, {});
  assert.equal(kept.PROMPTOBUS_HOME, PARENT.PROMPTOBUS_HOME, `${name}: PROMPTOBUS_HOME was dropped`);
  assert.equal(kept.PATH, PARENT.PATH, `${name}: PATH was dropped`);
}

test('claude: no parent identity or messaging variable reaches a lifted participant', () => {
  pinsDropAndOrder('claude');
});

test('codex: no parent identity or messaging variable reaches a lifted participant', () => {
  pinsDropAndOrder('codex');
});

test('cursor: no parent identity or messaging variable reaches a lifted participant', () => {
  pinsDropAndOrder('cursor');
});

test('opencode: no parent identity or messaging variable reaches a lifted participant', () => {
  pinsDropAndOrder('opencode');
});

test('opencode: the child launch plan keeps its own contact, password and config', () => {
  const config = '/child/opencode.json';
  const plan = drivers.opencode.prepare({
    ref: 'worker:child',
    home: '/child/home',
    task: 'child-task',
    address: 'worker:child',
    mcp: { servers: {} },
    prompt: 'work',
    mcpConfigPath: config,
    env: drivers.opencode.sessionEnv(PARENT, {}),
  });
  for (const [key, parent] of Object.entries(OPENCODE_PARENT)) {
    assert.notEqual(plan.env[key], parent, `${key} retained parent state in the launch plan`);
  }
  assert.equal(Object.hasOwn(plan.env, 'OPENCODE_SESSION_ID'), false);
  assert.equal(plan.env.OPENCODE_CONFIG, config);
  assert.equal(plan.env.OPENCODE_CONFIG_DIR, '/child/.opencode');
  assert.equal(plan.env.OPENCODE_SERVER_PASSWORD, plan.holder.password);
  assert.match(plan.holder.password, /^[A-Za-z0-9]{43}$/);
  assert.equal(plan.env.PROMPTOBUS_OPENCODE_SESSION, '/child/home/tasks/child-task/workers/child.session.json');
});

test('the isolation reference and shipped process instructions name every OpenCode parent key', () => {
  for (const file of ['docs/reference/03-cli.md', 'docs/reference/05-drivers.md', 'skills/orchestrate/SKILL.md']) {
    const text = readFileSync(path.join(here, '..', file), 'utf8');
    for (const key of Object.keys(OPENCODE_PARENT)) {
      assert.ok(text.includes(`\`${key}\``), `${file} omits ${key}`);
    }
  }
});

test('native children drop literal BB parent identity and retain connection configuration', () => {
  const parent = {
    BB_THREAD_ID: 'parent-thread',
    BB_ENVIRONMENT_ID: 'parent-env',
    BB_PROJECT_ID: 'parent-project',
    BB_THREAD_STORAGE: '/parent/thread-storage',
    BB_CLI: '/bin/bb',
    BB_SERVER_URL: 'http://localhost:1234',
    BB_HOST_DAEMON_PORT: '1235',
    BB_CUSTOM_CONFIG: 'keep',
    PATH: '/usr/bin',
    CUSTOM_CONFIG: 'keep',
  };
  for (const [name, driver] of Object.entries(drivers)) {
    const child = driver.sessionEnv(parent, {});
    for (const key of ['BB_THREAD_ID', 'BB_ENVIRONMENT_ID', 'BB_PROJECT_ID', 'BB_THREAD_STORAGE']) {
      assert.equal(Object.hasOwn(child, key), false, `${name}: ${key} inherited parent identity`);
    }
    for (const key of ['BB_CLI', 'BB_SERVER_URL', 'BB_HOST_DAEMON_PORT', 'BB_CUSTOM_CONFIG', 'PATH', 'CUSTOM_CONFIG']) {
      assert.equal(child[key], parent[key], `${name}: ${key} configuration lost`);
    }
    assert.equal(
      driver.sessionEnv(parent, { BB_THREAD_ID: 'authenticated-child' }).BB_THREAD_ID,
      'authenticated-child',
    );
  }
});

// The list is the contract, and an empty or shrunken one would make every check above pass for
// the wrong reason — the shape this run kept finding by eye.
test('the shared list still names the parent identity and messaging variables', () => {
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) {
    assert.ok(PARENT_SESSION_ENV.includes(name), `${name} left the shared list`);
  }
  assert.ok(PARENT_SESSION_ENV.length >= 12, `the shared list shrank to ${PARENT_SESSION_ENV.length}`);
  assert.ok(
    survivors(drivers.claude).length === 0 && Object.keys(PARENT).length > PARENT_SESSION_ENV.length,
    'the parent fixture must carry more than the list, or "nothing survived" proves nothing',
  );
});

// Positive control for the identity assertion above. An unbound core answers `null` for
// everything, so without this the four checks would hold with the drop lists emptied.
test('the identity reader used above can answer, so its null means the drop and not an unbound core', () => {
  assert.equal(
    sessionIdentity({ CLAUDE_CODE_SESSION_ID: 'x' }),
    'x',
    'sessionIdentity() answered null for an environment that names a session — the registry is not bound, ' +
      'and every `null` asserted in this file proves nothing',
  );
});
