import './home.mjs';
import './routing-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { codexLeadFixture } from './lead-fixture.mjs';
import { hostOf } from '../lib/host.js';
import { planLead } from '../lib/lead.js';
import { codexDriver } from '../lib/driver-codex.js';
import { pidAlive, readSession, reapHolder, writeSession } from '../lib/codex-session.js';

test('a failed Codex binding rolls back only its own launch', async (t) => {
  const { root, ownerHome, harness, env } = await codexLeadFixture();
  const tempKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempKey];
  t.after(() => {
    if (previous === undefined) delete process.env[tempKey];
    else process.env[tempKey] = previous;
    harness.restore();
  });
  // An unbound launch may retain its private participant home after the holder exits.
  env[tempKey] = root;
  process.env[tempKey] = root;
  const credentials = readFileSync(path.join(ownerHome, 'auth.json'));
  const host = hostOf(root);
  const brief = path.join(root, 'brief.md');
  writeFileSync(brief, '# Protected launch\nPreserve another launch on rollback.\n');
  const plan = await planLead(host, { brief, task: 'lead-rollback-t20261001-000001', permissionMode: 'full-access' });
  let original, replacement;
  try {
    await assert.rejects(
      codexDriver.spawn(plan.launch, {
        tool: { ok: true, bin: 'codex', version: '0.159.2' },
        host,
        home: host.promptobusHome(),
        task: plan.task,
        address: 'orchestrator',
        cwd: root,
        env,
        ref: plan.name,
        role: 'orchestrator',
        persist: () => {
          original = readSession(plan.name, env);
          replacement = { ...original, launchId: 'replacement-launch', prompt: 'Different authorized assignment' };
          writeSession(replacement, env);
          throw new Error('controlled binding failure');
        },
      }),
      { message: 'controlled binding failure' },
    );
    await t.test('failed original binding cannot remove or restore a replacement launch record', () => {
      const retained = readSession(plan.name, env);
      assert.equal(retained?.launchId, replacement.launchId);
      assert.equal(retained.prompt, replacement.prompt);
      assert.ok(existsSync(replacement.codexHome));
      assert.ok(pidAlive(replacement.holderPid), 'replacement holder');
      assert.ok(pidAlive(replacement.appPid), 'replacement app-server');
    });
    await t.test('replacement launch credentials remain intact after another launch rollback', () => {
      assert.deepEqual(readFileSync(path.join(replacement.codexHome, 'auth.json')), credentials);
    });
  } finally {
    if (replacement) {
      // Only our synthetic replacement can be reconciled with the live holder's original launch.
      assert.ok(
        JSON.stringify(readSession(plan.name, env)) === JSON.stringify(replacement),
        'Owned rollback fixture changed before teardown',
      );
      writeSession(original, env);
      await reapHolder(plan.name, env);
      await codexDriver.stop(plan.name);
    }
  }
});
