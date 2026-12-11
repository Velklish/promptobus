import './home.mjs';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  CODEX_TEAMLEAD_ROOT_SERVER,
  codexDriver,
  codexHomeConfig,
  installPrivateHomeLayer,
  makeParticipantHome,
} from '../lib/driver-codex.js';
import { threadStartConfig } from '../lib/codex-session.js';
import { resolveSessionIdentity } from '../lib/drivers.js';
import * as store from '../lib/store.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-teamlead-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const root = path.join(scratch, 'install');
const workerCwd = path.join(scratch, 'worker');
const home = path.join(scratch, 'bus');
const ownerHome = path.join(scratch, 'owner-codex');
mkdirSync(path.join(root, '.codex', 'skills', 'root-proof'), { recursive: true });
mkdirSync(workerCwd, { recursive: true });
mkdirSync(ownerHome, { recursive: true });
writeFileSync(path.join(ownerHome, 'auth.json'), '{"test":true}\n');
writeFileSync(path.join(root, '.codex', 'skills', 'root-proof', 'SKILL.md'), '# Root proof\n');
writeFileSync(path.join(root, '.codex', 'hooks.json'), '{"hooks":{"Stop":[]}}\n');
writeFileSync(path.join(root, 'AGENTS.md'), '# Root rules\n');
const projectSnapshot = () =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return path.relative(root, file) + ':' + createHash('sha256').update(readFileSync(file)).digest('hex');
    })
    .sort();
const before = projectSnapshot();
const task = 'root-t20260927-010000';
const childTask = 'child-t20260927-010001';
const rootAddress = 'teamlead:codex-proof';
const mcp = {
  servers: {
    promptobus: {
      command: 'node',
      args: ['mcp'],
      env: { PROMPTOBUS_TASK: childTask, PROMPTOBUS_ROOT_TASK: task, PROMPTOBUS_ROLE: 'orchestrator' },
    },
  },
};
const ctx = {
  mcp,
  prompt: 'Proof',
  model: 'gpt-5.6-sol',
  effort: 'medium',
  root,
  task: childTask,
  guardCommand: 'guard',
  env: { ...process.env, PROMPTOBUS_CODEX_HOME: path.join(scratch, 'state') },
};
const lead = (options = {}) =>
  codexDriver.prepare({
    ...ctx,
    ref: 'teamlead-proof',
    role: 'teamlead',
    cwd: root,
    address: 'orchestrator',
    rootTask: task,
    rootAddress,
    ...options,
  });

test('teamlead alias preserves its literal leaf even when it points to owner auth', (t) => {
  const planned = lead();
  mkdirSync(planned.codexHome, { recursive: true, mode: 0o700 });
  const sidecar = path.join(realpathSync(planned.codexHome), 'teamlead-root-session.json');
  const auth = path.join(ownerHome, 'auth.json'),
    authBytes = readFileSync(auth, 'utf8');
  symlinkSync(auth, sidecar);

  t.after(() => unlinkSync(sidecar));
  const linked = lead();
  assert.equal(linked.rootSessionRecord, sidecar);
  assert.ok(linked.serviceScopes.length > 0);
  for (const scope of linked.serviceScopes) assert.equal(scope.record, sidecar);
  assert.ok(readFileSync(auth, 'utf8') === authBytes);
});

test('only teamlead disables project hooks in the Codex thread', () => {
  assert.partialDeepStrictEqual(threadStartConfig({ role: 'teamlead', effort: 'medium' }), {
    'features.hooks': false,
    model_reasoning_effort: 'medium',
  });
  for (const options of [{ role: 'worker', effort: 'medium' }, { role: 'reviewer' }]) {
    assert.equal(Object.hasOwn(threadStartConfig(options), 'features.hooks'), false, options.role);
  }
});

test('worker keeps hooks and prelaunch binding without root mailbox access', () => {
  const worker = codexDriver.prepare({
    ...ctx,
    ref: 'worker-proof',
    role: 'worker',
    cwd: workerCwd,
    address: 'worker:proof',
  });

  assert.equal(worker.trustProject, true);
  assert.ok(worker.files.some((file) => file.path.endsWith('.codex/hooks.json')));
  assert.ok(worker.prelaunchBinding.sessionRecord);
  assert.ok(!worker.mcpConfig.mcpServers[CODEX_TEAMLEAD_ROOT_SERVER]);
  assert.equal(worker.rootSessionRecord, null);
  assert.ok(!codexHomeConfig().includes('hooks = false'));
});

test('teamlead sandbox requires explicit full access', () => {
  assert.equal(lead().settings.sandbox, 'workspace-write');
  assert.equal(lead({ ref: 'teamlead-full', permissionMode: 'full-access' }).settings.sandbox, 'danger-full-access');
});

test('teamlead receives private skills without changing installation files', () => {
  const planned = lead();
  assert.equal(planned.cwd, root);
  assert.equal(planned.files.length, 0);
  assert.equal(planned.trustProject, false);
  assert.equal(planned.privateHomeSkills, path.join(root, '.codex', 'skills'));
  assert.ok(!planned.prelaunchBinding.sessionRecord);
  assert.ok(planned.sessionRecord);
  assert.ok(planned.rootSessionRecord);
  const codexHome = planned.codexHome;
  makeParticipantHome({
    env: ctx.env,
    dir: codexHome,
    ownerHome,
    config: codexHomeConfig({ trusted: [], hooksEnabled: false }),
  });
  installPrivateHomeLayer(planned, codexHome);
  const privateConfig = readFileSync(path.join(codexHome, 'config.toml'), 'utf8');

  assert.equal(existsSync(path.join(codexHome, 'hooks.json')), false);
  assert.ok(existsSync(path.join(codexHome, 'skills', 'root-proof', 'SKILL.md')));
  assert.ok(privateConfig.includes('hooks = false'));
  assert.ok(!privateConfig.includes('[projects.'));
  assert.deepEqual(projectSnapshot(), before);
});

test('child and root mailbox use distinct scopes and resolve the recorded teamlead thread', () => {
  const planned = lead();
  const servers = planned.mcpConfig.mcpServers;
  assert.partialDeepStrictEqual(servers.promptobus.env, { PROMPTOBUS_TASK: childTask, PROMPTOBUS_ROOT_TASK: task });
  const rootBus = servers[CODEX_TEAMLEAD_ROOT_SERVER];
  assert.partialDeepStrictEqual(rootBus.env, {
    PROMPTOBUS_TASK: task,
    PROMPTOBUS_ROLE: rootAddress,
    PROMPTOBUS_CODEX_SESSION: planned.rootSessionRecord,
  });
  mkdirSync(planned.codexHome, { recursive: true, mode: 0o700 });
  store.bus(home, { cli: 'test' });
  store.createTask(home, { id: task, title: 'Root', owner: 'root-session' });
  store.upsertParticipant(
    home,
    task,
    store.participantRecord(rootAddress, {
      childTask,
      harness: 'codex',
      sessionId: 'thread-proof',
    }),
  );
  writeFileSync(
    planned.rootSessionRecord,
    JSON.stringify({
      home,
      task,
      address: rootAddress,
      threadId: 'thread-proof',
    }),
  );

  assert.equal(resolveSessionIdentity(rootBus.env, { home, task, address: rootAddress }).id, 'thread-proof');
  assert.deepEqual(projectSnapshot(), before);
});
