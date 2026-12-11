import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { GateError } from '../dist/index.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { makeSandbox } from './sandbox.mjs';

for (const role of ['teamlead', 'reporter', 'orchestrator']) {
  const refused = (error) => error instanceof GateError && new RegExp(`Cursor ${role}.*ADR-024`).test(error.message);
  const input = { model: 'grok-4.7-medium', prompt: 'probe', mcp: { servers: {} } };
  test(`Cursor prepare refuses ${role} before choosing a shared directory or reviewer sandbox`, () => {
    const root = makeSandbox('promptobus-test-cursor-root-');
    const denyTools = role === 'reporter' ? ['Write(**)', 'Shell(**)'] : [];
    assert.throws(() => cursorDriver.prepare({ ...input, role, root, cwd: root, denyTools }), refused);
  });

  test(`Cursor spawn refuses a worker plan reused for ${role} before tool lookup`, async () => {
    const cwd = makeSandbox('promptobus-test-cursor-worker-');
    const plan = cursorDriver.prepare({ ...input, role: 'worker', cwd });
    assert.equal(plan.cwd, cwd);
    await assert.rejects(cursorDriver.spawn(plan, { role, cwd }), refused);
  });
}
