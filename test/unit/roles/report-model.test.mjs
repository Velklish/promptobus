import '../../home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { makeSandbox, writeHostConfig } from '../../sandbox.mjs';
import { STRICT_LAUNCH_POLICY_VERSION } from '../../../dist/host-index.js';
import { hostOf } from '../../../lib/host.js';
import { CATALOG_FILE } from '../../../lib/model-routing/catalog.js';
import { bus, createTask, participantRecord, upsertParticipant } from '../../../lib/store.js';
import { planReport } from '../../../lib/report.js';

for (const strict of [false, true]) {
  test(`report intersects a shared model with ${strict ? 'strict' : 'declared'} harnesses`, async (t) => {
    const root = fs.realpathSync(makeSandbox('promptobus-test-report-model-'));
    const task = 'model-t20261102-000001';
    const model = 'fixture/shared';
    const owners = ['codex', 'claude'];
    const read = fs.readFileSync;
    const catalog = JSON.parse(read(CATALOG_FILE, 'utf8'));
    for (const harness of owners) {
      const row = catalog.tuples.find((tuple) => tuple.harness === harness);
      catalog.tuples.push({ ...row, id: 'shared-' + harness, model, roles: ['worker'] });
    }
    const mock = t.mock.method(fs, 'readFileSync', (file, ...args) =>
      file === CATALOG_FILE ? JSON.stringify(catalog) : read(file, ...args),
    );
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    writeHostConfig(root, { tools: [] });
    let tools = [];
    const host = hostOf(root);
    host.declaredTools = () => (strict ? assert.fail('strict selection read declaredTools') : tools);
    if (strict) {
      host.strictLaunchPolicy = {
        version: STRICT_LAUNCH_POLICY_VERSION,
        resolveHarnesses: () => ({ status: 'ready', harnesses: tools, sourcePath: root, revision: 'v1' }),
        authorizeLaunch: () => ({ status: 'allowed' }),
        prepareLaunch: () => assert.fail('prepared during preview'),
      };
    }
    const home = host.promptobusHome();
    bus(home, { cli: host.version });
    createTask(home, { id: task, owner: 'owner' });
    const plan = (opts) => planReport(host, { task, model, ...opts });
    for (const pair of [owners, [...owners].reverse()]) {
      tools = [...pair, 'opencode'];
      await assert.rejects(plan(), /Multiple harnesses are eligible for reporter/);
      assert.equal((await plan({ harness: pair[1] })).driver.id, pair[1]);
      tools = ['opencode', pair[0]];
      assert.equal((await plan()).driver.id, pair[0]);
    }
    await assert.rejects(plan({ model: 'fixture/unknown' }), /Multiple harnesses/);
    await assert.rejects(plan({ strategy: 'balanced' }), /shared-claude .*role-not-allowed: rated for worker only/);
    const overlay = host.routingPaths().overlays.find((layer) => layer.writable);
    fs.writeFileSync(overlay.path, JSON.stringify({ schemaVersion: 2, defaults: { strategy: 'balanced' } }));
    await assert.rejects(plan(), /shared-claude .*role-not-allowed: rated for worker only/);
    tools = owners;
    upsertParticipant(home, task, participantRecord('reporter', { harness: 'codex', sessionId: 'old' }));
    await assert.rejects(plan({ harness: 'claude' }), /a relift cannot change its harness/);
  });
}
