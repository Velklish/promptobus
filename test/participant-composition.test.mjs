import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeSandbox } from './sandbox.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import {
  participantMcp,
  participantPluginDir,
  participantSkillsRoot,
  participantSettingsSource,
} from '../lib/spawn.js';
import { hostDenyClassification } from '../lib/review.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { codexDriver } from '../lib/driver-codex.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { createBbHostIntegration } from '../lib/bb-host.js';

const root = makeSandbox('promptobus-host-composition-');
const projects = ['a', 'b'].map((name) => path.join(root, name));
const visits = [...projects, projects[0]];
for (const project of projects) {
  for (const tool of ['claude', 'cursor', 'codex', 'opencode']) {
    const skill = path.join(project, `.${tool}`, 'skills', 'selected');
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      path.join(skill, 'SKILL.md'),
      `---\nname: selected\ndescription: Selected content\n---\n${project}\n`,
    );
  }
  const manifest = path.join(project, 'plugin', '.claude-plugin');
  mkdirSync(manifest, { recursive: true });
  writeFileSync(path.join(manifest, 'plugin.json'), '{"name":"workspace"}\n');
  writeFileSync(
    path.join(project, '.claude', 'settings.json'),
    JSON.stringify({
      skillOverrides: { [path.basename(project)]: 'off' },
      hooks: {},
      permissions: { allow: ['Bash'] },
      disableRemoteControl: false,
    }),
  );
}
const standalone = createStandaloneHost({ cwd: root });
const host = {
  ...standalone,
  participantLayoutRoot: (project) => project,
  pluginDir: (project) => path.join(project, 'plugin'),
  pluginManifestRel: () => 'plugin/.claude-plugin/plugin.json',
  participantServers: (project) => ({ servers: { selected: { command: 'node', args: [project] } }, external: [] }),
  participantDenyTools: (_role, project) => ({
    tools: [{ server: 'selected', tool: path.basename(project) }],
    complete: true,
  }),
};

function claudeSettings(host, project, selectedContext) {
  return claudeDriver.prepare({
    settingsSource: participantSettingsSource(host, project),
    selectedContext,
    settingsPath: path.join(realpathSync(root), 'session', 'settings.json'),
    mcpConfigPath: path.join(root, 'session', 'mcp.json'),
    mcp: { servers: {} },
    prompt: 'Read selected content',
    guardCommand: 'owned guard',
    model: claudeDriver.options.defaultModel,
  }).settings;
}

test('project selection remains independent across A, B, A', () => {
  for (const project of visits) {
    assert.equal(participantSkillsRoot(host, project), project);
    assert.equal(participantPluginDir(host, project), path.join(project, 'plugin'));
    const settings = claudeSettings(host, project);
    assert.deepEqual(settings.skillOverrides, { [path.basename(project)]: 'off' });
    assert.equal(settings.hooks.SessionStart[0].hooks[0].command, 'owned guard');
    assert.equal(settings.permissions, undefined);
    assert.equal(settings.disableRemoteControl, true);
    const mcp = participantMcp(
      host,
      { address: 'worker:x', taskId: 'task', home: root, repoDir: project },
      { shadowedUserServers: () => [] },
    );
    assert.deepEqual(mcp.descriptor.servers.selected.args, [project]);
    const deny = hostDenyClassification(host, { hostDenyRole: 'reviewer' }, ['selected'], project);
    assert.equal(deny.tools[0].tool, path.basename(project));
  }
});

test('explicit context keeps workspace overrides out of Claude settings', () => {
  const selected = { task: { id: 'selection' }, skills: [], resources: [] };
  assert.equal(claudeSettings(host, projects[0], selected).skillOverrides, undefined);
});

test('legacy hosts keep workspace selection and explicit null disables layout', () => {
  assert.equal(participantSkillsRoot(standalone, projects[0]), realpathSync(root));
  const disabled = { ...standalone, participantLayoutRoot: () => null };
  assert.equal(participantSkillsRoot(disabled, projects[0]), null);
  assert.equal(claudeSettings(disabled, projects[0]).skillOverrides, undefined);
  const pluginOnly = { ...host, participantLayoutRoot: () => null, workspaceRoot: () => projects[0] };
  assert.equal(participantPluginDir(pluginOnly, projects[0]), path.join(projects[0], 'plugin'));
  assert.equal(participantPluginDir({ ...pluginOnly, pluginDir: () => null }, projects[0]), null);
});

for (const driver of [cursorDriver, codexDriver, opencodeDriver]) {
  test(`${driver.id} reads skills from the selected project while retaining the bus root`, () => {
    const project = projects[1];
    const ctx = {
      root,
      skillsRoot: project,
      cwd: projects[0],
      ref: root,
      role: 'worker',
      task: 'composition-t20261015-100000',
      address: 'worker:x',
      home: path.join(root, '.promptobus'),
      settingsPath: path.join(root, `${driver.id}-settings.json`),
      mcpConfigPath: path.join(root, `${driver.id}-mcp.json`),
      guardCommand: 'node guard.js',
      prompt: 'Read selected content',
      model: driver.options.defaultModel,
      mcp: { address: 'worker:x', task: 'composition-t20261015-100000', home: root, servers: {} },
    };
    const plan = driver.prepare(ctx);
    const copies = (plan) =>
      plan.files.map((file) => file.copyFrom).filter((src) => src?.endsWith(`${path.sep}skills`));
    assert.deepEqual(copies(plan), [path.join(project, `.${driver.id}`, 'skills')]);
    assert.deepEqual(copies(driver.prepare({ ...ctx, skillsRoot: null })), []);
  });
}

test('BB participants select project skills, servers and write classification together', async () => {
  const integration = createBbHostIntegration({
    resolveHost: () => ({
      ...host,
      collectRules: () => [],
      resolveRepoModule: () => null,
      skillsDir: (project) => path.join(project, '.claude', 'skills'),
    }),
    listTools: async ({ configuration }) => [{ name: path.basename(configuration.args[0]), access: 'write' }],
    invokeTool: async () => ({}),
  });
  for (const project of visits) {
    const context = await integration.collect({ root: project, role: 'reviewer' });
    assert.ok(context.skills[0].text.includes(project));
    assert.deepEqual(context.tools, []);
  }
  const shared = path.join(projects[0], '.claude/skills/_shared');
  mkdirSync(shared);
  writeFileSync(path.join(shared, 'standards.md'), 'shared standards');
  const context = await integration.collect({ root: projects[0], role: 'reviewer' });
  assert.equal(context.skills.length, 1);
  const resource = await integration.read({
    root: projects[0],
    role: 'reviewer',
    path: path.join(shared, 'standards.md'),
  });
  assert.ok(JSON.stringify(resource).includes('shared standards'));
});

test('OpenCode preview reports its permission map without consulting Claude settings', async () => {
  const { buildWorkspace, cli } = await import('./scenario.mjs');
  const { ws, repo } = buildWorkspace(root, { tools: ['opencode', 'claude'] });
  const brief = path.join(ws, 'brief.md');
  writeFileSync(brief, 'Check skills');
  mkdirSync(path.join(ws, '.claude'));
  writeFileSync(path.join(ws, '.claude', 'settings.json'), '{');
  const preview = (harness) =>
    cli(['spawn', '--repo', repo, '--brief', brief, '--harness', harness, '--new-task', '--dry-run'], {
      cwd: ws,
      env: { ...process.env, PROMPTOBUS_HOME: path.join(ws, '.promptobus'), PROMPTOBUS_WARDEN: 'off' },
    });
  const claude = preview('claude');
  assert.equal(claude.status, 0, claude.out);
  assert.match(claude.out, /workspace settings could not be parsed/);
  const open = preview('opencode');
  assert.equal(open.status, 0, open.out);
  assert.match(open.out, /opencode config: .*no loop-guard hook: scope is prompt rules plus the permission map/);
  assert.doesNotMatch(open.out, /participant settings:|loop guard:/);
  assert.doesNotMatch(
    open.out
      .split('\n')
      .filter((line) => line.includes('settings.json'))
      .join('\n'),
    /workspace settings could not be parsed/,
  );
  assert.doesNotMatch(open.out, /separate Claude Code session|Claude Code skills plugin/);
});
