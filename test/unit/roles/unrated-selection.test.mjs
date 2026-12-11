import '../../home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync, realpathSync } from 'node:fs';
import { makeSandbox, writeHostConfig } from '../../sandbox.mjs';
import { hostOf } from '../../../lib/host.js';
import { REGISTRY } from '../../../lib/drivers.js';
import { bus, createTask } from '../../../lib/store.js';
import { lead } from '../../../lib/lead.js';
import { spawnTeamlead } from '../../../lib/spawn.js';
import { report } from '../../../lib/report.js';

for (const [role, launch] of [
  ['orchestrator', lead],
  ['teamlead', spawnTeamlead],
  ['reporter', report],
]) {
  test(`an unrated model asks once for ${role} and never on dry-run`, async (t) => {
    const root = realpathSync(makeSandbox('promptobus-test-unrated-selection-'));
    writeHostConfig(root, { tools: ['codex', 'opencode'] });
    const host = hostOf(root);
    const task = 'owner-t20261001-000001';
    const brief = path.join(root, 'brief.md');
    writeFileSync(brief, '# Single question');
    if (role !== 'orchestrator') {
      const home = host.promptobusHome();
      bus(home, { cli: host.version });
      createTask(home, { id: task, owner: 'pilot-owner' });
    }
    if (role === 'teamlead') {
      process.env.CLAUDE_CODE_SESSION_ID = 'pilot-owner';
      t.after(() => delete process.env.CLAUDE_CODE_SESSION_ID);
    }
    const choices = [];
    const options = {
      brief,
      task,
      strategy: 'balanced',
      model: 'fixture/unrated',
      chooseHarness: async (ids, context) => {
        choices.push({ ids, role: context.role });
        return 'opencode';
      },
    };
    const driver = REGISTRY.drivers.opencode;
    t.mock.method(role === 'orchestrator' ? driver.managedRoot : driver, 'prepare', () => {
      throw new Error('selected OpenCode');
    });
    await assert.rejects(launch(host, { ...options, dryRun: true }), /multiple harnesses are eligible/i);
    assert.deepEqual(choices, []);
    await assert.rejects(launch(host, options), /selected OpenCode/);
    assert.deepEqual(choices, [{ ids: ['codex', 'opencode'], role }]);
  });
}
