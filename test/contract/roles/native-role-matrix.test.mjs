import '../../home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { managedHttpRefusal } from '../../../dist/index.js';
import { REGISTRY } from '../../../lib/drivers.js';
import { supportsManagedRoot } from '../../../lib/managed-root.js';
import { resolveLaunchHarnesses, validateLaunchHarness } from '../../../lib/strict-launch.js';

const all = ['claude', 'codex', 'cursor', 'opencode'];
const withoutCursor = ['claude', 'codex', 'opencode'];

for (const [role, expected] of Object.entries({
  worker: all,
  reviewer: all,
  approver: all,
  teamlead: withoutCursor,
  reporter: withoutCursor,
})) {
  test(`declared drivers eligible for ${role}`, async () => {
    const input = { role, catalogRole: role, cwd: process.cwd() };
    for (const ids of [all, [...all].reverse()]) {
      const host = { declaredTools: () => [...ids], toolsManifestRel: () => 'promptobus.json' };
      const selection = await resolveLaunchHarnesses(host, input);
      assert.deepEqual([...selection.eligible].sort(), expected);
      if (!expected.includes('cursor'))
        assert.throws(() => validateLaunchHarness(selection, 'cursor', input), /ADR-024/);
    }
  });
}

test('managed lead requires root operations and managed HTTP', () => {
  const roots = all.filter((id) => supportsManagedRoot(REGISTRY.drivers[id]));
  assert.deepEqual(roots, withoutCursor);
  for (const id of roots) assert.equal(managedHttpRefusal(REGISTRY.drivers[id]), null, id);
});

test('managed lead resume requires native history for each supported driver', () => {
  for (const id of withoutCursor) assert.equal(typeof REGISTRY.drivers[id].managedRoot?.resumeState, 'function', id);
});
