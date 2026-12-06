import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { inspectInstallation } from '../.test-build/installation.js';
import plugin from '../.test-build/server.js';

const SDK = '0.6.157';

function fixture(sdk = SDK) {
  const plugins = ['promptobus', 'promptobus-native-panel'].map((id) => ({
    id,
    status: 'running',
    version: '0.2.2',
    rootDir: `/owned/cache/${id}`,
    app: {
      hasApp: id === 'promptobus-native-panel',
      bundle: id === 'promptobus' ? null : { sdkVersion: '0.6.216', compatible: true },
    },
  }));
  const sources = Object.fromEntries(
    plugins.map((plugin) => [
      plugin.id,
      {
        requested: 'git:https://github.com/Velklish/promptobus.git@^0.2.0',
        resolved: 'git:https://github.com/Velklish/promptobus.git@abc',
        range: '^0.2.0',
        resolvedTag: 'bb/v0.2.2',
        engines: { bb: '>=0.50.1', bbPluginSdk: `>=${SDK}` },
      },
    ]),
  );
  const identity = {
    buildId: 'fixture',
    pluginVersion: '0.2.2',
    inputs: {
      dependencies: [
        { name: 'promptobus', version: '0.32.3' },
        { name: '@get-bb/plugin-sdk', version: sdk },
      ],
    },
  };
  return { plugins, sources, identity };
}

test('real SDK engine range admits its exact pin and a newer compatible build SDK for both components', () => {
  for (const sdk of [SDK, '0.6.200']) {
    const f = fixture(sdk);
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert.equal(report.sdkVersion, sdk);
    assert.equal(report.components[1].bundleSdkVersion, '0.6.216');
    assert.deepEqual(
      report.components.map(({ issues }) => issues),
      [[], []],
    );
    assert.equal(report.status, 'complete');
  }
});

test('missing, malformed and incompatible SDK ranges fail closed for both components', () => {
  const f = fixture();
  for (const bbPluginSdk of [undefined, '', 'not semver', '0.6.156', '>=0.6.200']) {
    for (const source of Object.values(f.sources)) source.engines.bbPluginSdk = bbPluginSdk;
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert(report.components.every(({ issues }) => issues.includes('sdk-version-mismatch')));
    assert.equal(report.status, 'incomplete');
  }
});

test('a panel app bundle must satisfy the source SDK range and be compatible according to BB', () => {
  for (const delta of [{ sdkVersion: '0.6.156' }, { compatible: false }]) {
    const f = fixture();
    Object.assign(f.plugins[1].app.bundle, delta);
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert.deepEqual(report.components[1].issues, ['sdk-bundle-incompatible']);
    assert.equal(report.status, 'incomplete');
  }
});

test('doctor requires the running panel app bundle but not an adapter app bundle', () => {
  const f = fixture();
  assert.equal(inspectInstallation(f.plugins, f.sources, f.identity).status, 'complete');
  f.plugins[1].app.bundle = null;
  const report = inspectInstallation(f.plugins, f.sources, f.identity);
  assert.equal(report.status, 'incomplete');
  assert.deepEqual(
    report.components.map(({ issues }) => issues),
    [[], ['app-bundle-missing']],
  );
});

test('installation diagnostics require matching running releases and a tracking Git tag', () => {
  const f = fixture();
  assert.equal(inspectInstallation(f.plugins, f.sources, f.identity).status, 'complete');
  for (const delta of [{ status: 'incompatible' }, { version: '0.1.0' }]) {
    assert.equal(
      inspectInstallation([{ ...f.plugins[0], ...delta }, f.plugins[1]], f.sources, f.identity).status,
      'incomplete',
    );
  }
  assert.equal(inspectInstallation(f.plugins.slice(1), f.sources, f.identity).status, 'incomplete');
  assert.equal(inspectInstallation(f.plugins, f.sources, null).status, 'incomplete');
});

test('installation diagnostics reject disposable sources, pinned tags and a different release tag', () => {
  for (const requested of [
    'path:/owned/.claude/worktrees/participant/plugin',
    'path:/owned/sandbox/plugin',
    'path:/private/tmp/plugin',
  ]) {
    const f = fixture();
    f.sources.promptobus.requested = requested;
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert(report.components[0].issues.includes('disposable-install-source'));
    assert(report.components[0].issues.includes('release-tracking-source-required'));
  }
  for (const delta of [{ range: undefined }, { resolvedTag: 'bb/v0.1.0' }, { engines: { bbPluginSdk: '0.6.79' } }]) {
    const f = fixture();
    Object.assign(f.sources.promptobus, delta);
    assert.equal(inspectInstallation(f.plugins, f.sources, f.identity).status, 'incomplete');
  }
});

test('a valid tracking tag for an older component still refuses a mixed release', () => {
  const f = fixture();
  f.plugins[1].version = '0.1.0';
  f.sources['promptobus-native-panel'].resolvedTag = 'bb/v0.1.0';
  const report = inspectInstallation(f.plugins, f.sources, f.identity);
  assert.equal(report.status, 'incomplete');
  assert.deepEqual(report.components[1].issues, ['release-version-mismatch']);
});

const worktreeSources = [
  ['.claude/worktrees/task/plugin', true],
  ['.promptobus-worktrees/task/plugin', true],
  ['.claude/worktrees', true],
  ['.promptobus-worktrees', true],
  ['.claude/worktrees-backup/task/plugin', false],
  ['other.claude/worktrees/task/plugin', false],
  ['.promptobus-worktrees-backup/task/plugin', false],
  ['other.promptobus-worktrees/task/plugin', false],
  ['worktrees/task/plugin', false],
];

for (const [platform, root] of [
  ['POSIX', '/projects/example/'],
  ['Windows', 'C:\\projects\\example\\'],
]) {
  for (const [relative, expected] of worktreeSources) {
    const checkout = root + (platform === 'Windows' ? relative.replaceAll('/', '\\') : relative);
    test(`${platform} doctor classifies ${relative} by exact path segments`, () => {
      const f = fixture();
      f.sources.promptobus.requested = `path:${checkout}`;
      const requested = inspectInstallation(f.plugins, f.sources, f.identity).components[0];
      assert.equal(requested.issues.includes('disposable-install-source'), expected, 'source.requested');

      f.plugins[0].rootDir = checkout;
      f.sources.promptobus.requested = 'path:/projects/example/plugin';
      const preferred = inspectInstallation(f.plugins, f.sources, f.identity).components[0];
      assert.equal(preferred.issues.includes('disposable-install-source'), false, 'source.requested takes precedence');

      delete f.sources.promptobus;
      const fallback = inspectInstallation(f.plugins, f.sources, f.identity).components[0];
      assert.equal(fallback.issues.includes('disposable-install-source'), expected, 'plugin.rootDir');
    });
  }
}

test('doctor admits tracked remote Git sources with either worktree name in the URL', () => {
  const f = fixture();
  for (const worktree of ['.claude/worktrees', '.promptobus-worktrees']) {
    f.sources.promptobus.requested = `git:https://example.org/repos/${worktree}/collection.git@^0.2.0`;
    f.plugins[0].rootDir = `/projects/example/${worktree}/cache/plugin`;
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert.deepEqual(report.components[0].issues, []);
    assert.equal(report.status, 'complete');
  }
});

test('doctor classifies the repository path of a local tracked Git source', () => {
  const f = fixture();
  for (const requested of [
    'git:/projects/example/.promptobus-worktrees/local.git@^0.2.0',
    'git:C:\\projects\\example\\.claude\\worktrees\\local.git@^0.2.0',
  ]) {
    f.sources.promptobus.requested = requested;
    const report = inspectInstallation(f.plugins, f.sources, f.identity);
    assert.deepEqual(report.components[0].issues, ['disposable-install-source']);
  }
});

test('doctor recognizes both worktree roots in local Git file URLs', () => {
  const f = fixture();
  for (const requested of [
    'git:file:///projects/example/.claude/worktrees/task/collection.git@^0.2.0',
    'git:file://localhost/projects/example/.promptobus-worktrees/task/collection.git@^0.2.0',
    'git:file:///C:/Projects/.claude/worktrees/task/collection.git@^0.2.0',
    'git:file:///C:/Projects/%2Epromptobus-worktrees/task%40next/collection.git@^0.2.0',
    'git:file://fileserver/share/.promptobus-worktrees/task/collection.git@^0.2.0',
  ]) {
    f.sources.promptobus.requested = requested;
    assert.deepEqual(
      inspectInstallation(f.plugins, f.sources, f.identity).components[0].issues,
      ['disposable-install-source'],
      requested,
    );
  }
});

test('doctor matches file URL path segments after decoding the path', () => {
  const f = fixture();
  for (const requested of [
    'git:file:///projects/example/.promptobus-worktrees-backup/task/collection.git@^0.2.0',
    'git:file:///projects/example/bucket%5C.promptobus-worktrees/task/collection.git@^0.2.0',
    'git:file:///projects/example/%2F.promptobus-worktrees/task/collection.git@^0.2.0',
  ]) {
    f.sources.promptobus.requested = requested;
    assert.deepEqual(inspectInstallation(f.plugins, f.sources, f.identity).components[0].issues, [], requested);
  }
});

function doctorWithSourceError(t, checkout, error) {
  const f = fixture();
  f.plugins[0].rootDir = checkout;
  const host = createFakePluginHost({
    pluginId: 'promptobus',
    sdk: {
      plugins: {
        list: async () => ({ plugins: f.plugins }),
        getSource: async ({ pluginId }) => {
          if (pluginId === 'promptobus') throw error;
          return f.sources[pluginId];
        },
      },
    },
  });
  t.after(() => host.harness.lifecycle.dispose());
  plugin(host.bb);
  return host.harness.behavior.runCli(['doctor']);
}

test('doctor falls back to rootDir when BB reports an unknown source registration', async (t) => {
  const missing = Object.assign(new Error('HTTP 404: unknown plugin'), {
    name: 'BbHttpError',
    status: 404,
    code: null,
    body: { error: 'unknown plugin' },
  });
  for (const root of [
    '/projects/example/.claude/worktrees/task/plugin',
    '/projects/example/.promptobus-worktrees/task/plugin',
  ]) {
    const result = await doctorWithSourceError(t, root, missing);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, '');
    const component = JSON.parse(result.stdout).components[0];
    assert.equal(component.source, null);
    assert(component.issues.includes('disposable-install-source'));
  }
});

test('doctor surfaces other source lookup failures without falling back', async (t) => {
  for (const [status, message] of [
    [404, 'Not Found'],
    [503, 'unknown plugin'],
  ]) {
    const error = Object.assign(new Error(`HTTP ${status}: ${message}`), {
      name: 'BbHttpError',
      status,
      body: { error: message },
    });
    const result = await doctorWithSourceError(t, '/projects/example/.promptobus-worktrees/task/plugin', error);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `bb promptobus failed: HTTP ${status}: ${message}`);
  }
});
