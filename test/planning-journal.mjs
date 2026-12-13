import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { openEngine } from '../dist/index.js';
import { participantRecord } from '../lib/store.js';

// A detached maintenance job can remove objects/maintenance.lock during the full checkout hash.
export const PREVIEW_COMMIT = [
  '-c',
  'maintenance.auto=false',
  '-c',
  'user.name=Fixture',
  '-c',
  'user.email=fixture@example.test',
  'commit',
  '-m',
];

export function planningJournal(home, root, { pending = true, owner = participantRecord('orchestrator') } = {}) {
  const options = { home, policy: () => ({ allow: true }), recover: false };
  const engine = openEngine(options);
  engine.createTask({ id: root, title: 'Planning fixture', owner });
  if (pending) interruptPlanningLink(home, root);
  return engine;
}

export function interruptPlanningLink(home, root) {
  const interrupted = openEngine({
    home,
    policy: () => ({ allow: true }),
    recover: false,
    faults(step) {
      if (step === 'task-link') throw new Error('injected task-link interruption');
    },
  });
  assert.throws(
    () =>
      interrupted.createTask({
        id: 'planning-child-t20261001-000003',
        title: 'Interrupted child',
        parent: root,
        owner: participantRecord('orchestrator', { owner: 'child-owner' }),
        teamlead: participantRecord('teamlead:child', { sessionId: 'child-owner' }),
      }),
    /injected task-link interruption/,
  );
}

export function planningTreeHash(root) {
  const hash = createHash('sha256');
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { recursive: true }).sort()) {
      const file = path.join(root, entry);
      const stat = lstatSync(file);
      hash.update(JSON.stringify([entry, stat.mode])).update('\0');
      if (stat.isFile()) hash.update(readFileSync(file)).update('\0');
    }
  }
  return hash.digest('hex');
}
