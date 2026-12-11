import { readdirSync } from 'node:fs';

export const CAPS = { spawn: true, attach: true, activation: 'push', inspect: true, stop: true };

// The role is declared as a FIELD, not derived from the id: `w-api` is a
// worker here only because that is what the record says. That is what v1
// separates compared to the `worker:<slug>` address.
export const person = (id, role, extra = {}) => ({
  id,
  role,
  harness: 'fake',
  mode: 'managed',
  sessionRef: `sess-${id}`,
  capabilities: CAPS,
  metadata: {},
  ...extra,
});

export const allowAll = () => ({ allow: true });

// Unclosed fan-outs of the task. Intent records are counted, not the
// directory contents: next to each sits the owner lease `<id>.owner`.
export const openIntents = (dir) => readdirSync(dir).filter((n) => n.endsWith('.json'));
