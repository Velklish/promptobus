import './home.mjs';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PARTICIPANT_MCP_POLICY_VERSION, createStandaloneHost } from '../dist/host-index.js';
import { participantMcp, writeLaunchFiles } from '../lib/spawn.js';
import { participantAudience } from '../lib/participant-context.js';
import { createOwnerEnvironment, readOwnerEnvironment } from '../lib/service-launch.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { assertMcpRoot, cursorDriver } from '../lib/driver-cursor.js';
import { codexDriver, codexHomeConfig, trustPath } from '../lib/driver-codex.js';
import { codexMcpServers } from '../lib/codex-session.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeSandbox } from './sandbox.mjs';

const root = makeSandbox('participant-mcp-policy-');
const home = path.join(root, '.promptobus');
const scope = path.join(root, 'scope');
mkdirSync(scope);
const contexts = [];
const canonical = { type: 'http', url: 'https://canonical.invalid/mcp' };
const personal = { type: 'stdio', command: 'probe-command' };
const host = {
  ...createStandaloneHost({ cwd: root }),
  participantServers: (dir, context) => {
    contexts.push([dir, context.audience]);
    return context.audience === 'worker'
      ? { servers: { canonical, personal }, external: [] }
      : { servers: { canonical }, external: [], isolateProject: true };
  },
};
const base = { address: 'reviewer:repo', taskId: 'task', home, repoDir: scope };
const env = {
  PROMPTOBUS_SERVICE_HOME: path.join(root, 'service'),
  PERSONAL_TOKEN: 'fixture-private-token',
  SHARED_TOKEN: 'fixture-shared-token',
};
const envHost = {
  ...host,
  privateEnvironmentKeys: (candidate) => new Set(Object.keys(candidate).filter((key) => key.startsWith('PERSONAL_'))),
};
test('owner snapshot filters private environment and refuses pre-policy snapshots', () => {
  const file = createOwnerEnvironment(envHost, env);
  assert.ok(!readFileSync(file, 'utf8').includes(env.PERSONAL_TOKEN));
  assert.ok(readOwnerEnvironment(envHost, file, { env }).SHARED_TOKEN === env.SHARED_TOKEN);
  const old = createOwnerEnvironment(host, env);
  assert.throws(
    () => readOwnerEnvironment(envHost, old, { env: { PROMPTOBUS_SERVICE_HOME: env.PROMPTOBUS_SERVICE_HOME } }),
    /predates the host private environment policy/,
  );
});

const scoped = participantMcp(host, base, claudeDriver).descriptor;
const worker = participantMcp(host, { ...base, address: 'worker:repo', audience: 'worker' }, claudeDriver).descriptor;
test('only worker receives personal MCP servers', () => {
  assert.equal(PARTICIPANT_MCP_POLICY_VERSION, 1);
  assert.deepEqual(contexts, [
    [scope, 'control'],
    [scope, 'worker'],
  ]);
  assert.ok(scoped.isolateProject);
  assert.ok(!scoped.servers.personal);
  assert.equal(worker.servers.personal.command, personal.command);
});

const planFor = (driver, mcp) =>
  driver.prepare({
    ref: 'scope-probe',
    address: base.address,
    role: 'reviewer',
    cwd: scope,
    root,
    mcp,
    prompt: 'probe',
    model: 'test',
    guardCommand: 'true',
    mcpConfigPath: path.join(home, 'mcp.json'),
    settingsPath: path.join(home, 'review.settings.json'),
  });

test('Claude isolates inherited MCP only for control', () => {
  const { argv } = planFor(claudeDriver, scoped);
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.ok(argv.includes('--mcp-config'));
  assert.ok(!planFor(claudeDriver, worker).argv.includes('--strict-mcp-config'));
});

const renamed = {
  ...createStandaloneHost({ cwd: root }),
  pipeline: () => [
    { name: 'builder', kind: 'edits-tree' },
    { name: 'reviewer', kind: 'reads-diff' },
    { name: 'approver', kind: 'writes-main-tree' },
  ],
};
for (const [name, candidate, editor] of [
  ['default', host, 'worker'],
  ['renamed', renamed, 'builder'],
  ['pipeline only', { pipeline: renamed.pipeline }, 'builder'],
]) {
  test(`${name} pipeline grants worker audience only to the editing step`, () => {
    assert.equal(participantAudience(candidate, editor), 'worker');
    assert.equal(participantAudience(candidate, 'reviewer'), 'control');
    assert.equal(participantAudience(candidate, 'approver'), 'control');
  });
}

test('Host reference documents the minimal audience contract', () => {
  const reference = readFileSync(new URL('../docs/reference/02-host.md', import.meta.url), 'utf8');
  assert.ok(reference.replace(/\s+/g, ' ').includes("`participantAudience` needs only the Host's `pipeline` field"));
});

test('OpenCode preserves a repeated first argument', () => {
  const plan = planFor(opencodeDriver, {
    servers: { repeated: { type: 'stdio', command: 'node', args: ['node', 'x.js'] } },
  });
  assert.deepEqual(plan.mcpConfig.mcp.servers.repeated.command, ['node', 'node', 'x.js']);
});

test('OpenCode disables project discovery but keeps explicit control MCP', () => {
  assert.partialDeepStrictEqual(planFor(opencodeDriver, scoped).env, {
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_CONFIG: path.join(home, 'mcp.json'),
  });
  assert.ok(!('OPENCODE_CONFIG_PROJECT_DISABLE' in planFor(opencodeDriver, worker).env));
});

test('Cursor checks a dedicated Git root only for control', () => {
  const cursor = planFor(cursorDriver, scoped);
  assert.equal(typeof cursor.prepareMcpRoot, 'function');
  assert.notEqual(cursor.cwd, root);
  assert.notEqual(cursor.cwd, scope);
  assert.ok(!planFor(cursorDriver, worker).prepareMcpRoot);
});

test('Cursor refuses writes under an ancestor Git root until scope has its own', () => {
  const init = (cwd) => execFileSync('git', ['init', '-q'], { cwd });
  init(root);
  const guard = () => assertMcpRoot(scope);
  assert.throws(guard, /own Git root/);
  const guarded = path.join(scope, '.cursor', 'mcp.json');
  assert.throws(() => writeLaunchFiles([{ path: guarded, text: '{}\n', secret: true }], [], guard), /own Git root/);
  assert.equal(existsSync(guarded), false);
  init(scope);
  guard();
});

test('Codex rejects colliding normalized server keys', () => {
  assert.throws(
    () => codexMcpServers({ canonical, 'host-canonical': personal }, 'host-'),
    /collide after normalization/,
  );
});

test('Codex root control marks the host workspace untrusted even when listed as trusted', () => {
  const codex = codexDriver.prepare({
    ref: 'scope-probe',
    address: 'orchestrator',
    task: 'task',
    role: 'orchestrator',
    home,
    cwd: root,
    root,
    mcp: scoped,
    prompt: 'probe',
    model: 'test',
    settingsPath: path.join(home, 'codex-settings.json'),
    env: {},
  });
  const config = codexHomeConfig({ trusted: [trustPath(root)], untrusted: [codex.untrustedMcpRoot] });
  assert.equal(codex.untrustedMcpRoot, trustPath(root));
  assert.ok(!config.includes('trust_level = "trusted"'));
  assert.ok(config.includes('trust_level = "untrusted"'));
});
