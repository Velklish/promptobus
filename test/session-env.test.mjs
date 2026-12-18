import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const lib = (name) => import(pathToFileURL(path.join(here, '..', 'lib', name)).href);

const { PARENT_SESSION_ENV } = await lib('session-env.js');
const { bindSessionIdentity, sessionIdentity } = await lib('store.js');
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

const PARENT = Object.fromEntries([
  ...PARENT_SESSION_ENV.map((name) => [name, `PARENT-${name}`]),
  ...Object.entries(OPENCODE_PARENT),
  ['PATH', '/usr/bin'],
  ['HOME', '/home/parent'],
  ['PROMPTOBUS_HOME', '/home/parent/.promptobus'],
]);

for (const [name, driver] of Object.entries(drivers)) {
  test(name + ': no parent identity or messaging variable reaches a lifted participant', () => {
    const child = driver.sessionEnv(PARENT, {});
    const forbidden = new Set([...PARENT_SESSION_ENV, ...Object.keys(OPENCODE_PARENT)]);
    assert.deepEqual(
      [...forbidden].filter((key) => Object.hasOwn(child, key)),
      [],
    );
    assert.equal(sessionIdentity(child), null);
    assert.equal(child.PROMPTOBUS_HOME, PARENT.PROMPTOBUS_HOME);
    assert.equal(child.PATH, PARENT.PATH);
    const extra = {
      CLAUDE_CODE_SESSION_ID: 'SET-BY-THE-CALLER',
      ...Object.fromEntries(Object.keys(OPENCODE_PARENT).map((key) => [key, 'CHILD-' + key])),
    };
    const overridden = driver.sessionEnv(PARENT, extra);
    for (const [key, value] of Object.entries(extra)) assert.equal(overridden[key], value, key);
  });
}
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
    const isolation = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes('`PROMPTOBUS_OPENCODE_SESSION`'));
    assert.ok(isolation, `${file} omits PROMPTOBUS_OPENCODE_SESSION`);
    for (const key of Object.keys(OPENCODE_PARENT)) {
      assert.ok(isolation.includes(`\`${key}\``), `${file} omits ${key} from the parent filter`);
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

test('the shared list still names the parent identity and messaging variables', () => {
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) {
    assert.ok(PARENT_SESSION_ENV.includes(name), `${name} left the shared list`);
  }
  assert.ok(PARENT_SESSION_ENV.length >= 12, `the shared list shrank to ${PARENT_SESSION_ENV.length}`);
  assert.ok(
    Object.keys(PARENT).length > PARENT_SESSION_ENV.length,
    'the parent fixture must carry more than the list, or "nothing survived" proves nothing',
  );
});

test('the identity reader used above can answer, so its null means the drop and not an unbound core', () => {
  assert.equal(
    sessionIdentity({ CLAUDE_CODE_SESSION_ID: 'x' }),
    'x',
    'sessionIdentity() answered null for an environment that names a session — the registry is not bound, ' +
      'and every `null` asserted in this file proves nothing',
  );
});
