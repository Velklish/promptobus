import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEngine, newTaskIdentity } from '../dist/index.js';

export function fixture(t, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pb-message-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let at = new Date('2026-10-20T12:00:00.000Z');
  const engine = openEngine({ root, policy: () => ({ allow: true }), recover: false, now: () => at, ...options });
  const task = newTaskIdentity('order').id;
  const participant = (id) => ({
    id,
    role: id === 'orchestrator' ? 'orchestrator' : 'worker',
    harness: 'fixture',
    mode: 'managed',
    sessionRef: id,
    capabilities: null,
    metadata: {},
  });
  engine.createTask({ id: task, title: 'Ordering fixture', owner: participant('orchestrator') });
  engine.addParticipant(task, participant('worker'));
  const send = (body) => engine.sendSync(task, { from: 'worker', to: ['orchestrator'], type: 'result', body });
  return {
    root,
    engine,
    task,
    participant,
    send,
    set at(value) {
      at = new Date(value);
    },
  };
}
