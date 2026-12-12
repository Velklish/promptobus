import './home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { hostOf } from '../lib/host.js';
import { routeLift } from '../lib/models.js';
import { emptyHistory, feedback, history } from '../lib/model-routing/history.js';
import { telemetryRecords, recordParticipants } from '../lib/model-routing/telemetry.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const sandbox = makeSandbox('promptobus-routing-steps-');
const now = Date.now();
const timestamp = new Date(now).toISOString();
const securityLift = (host) =>
  routeLift(host, {
    role: 'security',
    model: 'opus',
    refresh: true,
    allowPayg: true,
    adapterFor: () => ({
      probe: () => ({
        state: 'available',
        message: 'fixture',
        reason: null,
        source: 'probe',
        checkedAt: timestamp,
        models: [{ model: 'opus' }],
      }),
    }),
  });
test('declared steps inherit role constraints and add their own', async () => {
  for (const scope of ['security', 'reviewer']) {
    const host = workspace();
    const { path: file } = host.routingPaths().overlays.at(-1);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, deny: { byRole: { [scope]: { models: ['opus'] } } } }));
    await assert.rejects(securityLift(host), /policy workspace/);
  }
});
let workspaces = 0;
function workspace(floor) {
  const dir = path.join(sandbox, `floor-${floor ?? 'kind'}-${(workspaces += 1)}`);
  writeHostConfig(dir, {
    tools: ['claude'],
    pipeline: {
      owner: { name: 'worker', kind: 'edits-tree' },
      gates: [{ name: 'security', kind: 'reads-diff' }],
    },
  });
  return hostOf(dir);
}

function securityTask(lift, key, id) {
  return {
    id,
    participants: [
      {
        id: 'security-' + key,
        role: 'security',
        harness: 'claude',
        mode: 'managed',
        sessionRef: 'session-' + key,
        capabilities: null,
        metadata: { address: 'security:' + key, model: lift.model, started: timestamp, routing: lift.metadata },
      },
    ],
  };
}

test('telemetry keeps the routed role after the step declaration changes kind', async () => {
  const oldHost = workspace(7);
  const lift = await securityLift(oldHost);
  const meta = securityTask(lift, 'change', 'security-role-change-t20260926-180000');
  writeHostConfig(oldHost.workspaceRoot(), {
    tools: ['claude'],
    pipeline: {
      owner: { name: 'worker', kind: 'edits-tree' },
      gates: [{ name: 'security', kind: 'writes-main-tree' }],
    },
  });
  const changedHost = hostOf(oldHost.workspaceRoot());
  assert.equal(changedHost.pipeline()[1].kind, 'writes-main-tree');
  const rows = telemetryRecords(changedHost, sandbox, meta, { at: now + 1000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, 'security');
  assert.equal(rows[0].role, 'reviewer');
});

test('telemetry counts an unrouted declared participant as a concurrent neighbour', () => {
  const host = workspace(7);
  const earlier = new Date(now - 1000).toISOString();
  const meta = {
    id: 'security-concurrent-t20260926-180000',
    participants: [
      {
        id: 'security-earlier',
        role: 'security',
        harness: 'claude',
        mode: 'managed',
        sessionRef: 'session-earlier',
        capabilities: null,
        metadata: { address: 'security:earlier', model: 'deep', started: earlier },
      },
      {
        id: 'security-later',
        role: 'security',
        harness: 'claude',
        mode: 'managed',
        sessionRef: 'session-later',
        capabilities: null,
        metadata: {
          address: 'security:later',
          model: 'deep',
          started: timestamp,
          routing: { step: 'security', role: 'reviewer', prefer: 'economy' },
        },
      },
    ],
  };
  const rows = telemetryRecords(host, sandbox, meta, { at: now + 1000 });
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.spawnedAt === earlier).role, 'reviewer');
  assert.equal(rows.find((row) => row.spawnedAt === timestamp).concurrentParticipants, 1);
});

for (const role of ['worker', 'teamlead', 'reporter', 'orchestrator'])
  test('native ' + role + ' outcomes reach only that step through telemetry', async () => {
    const host = workspace();
    const data = emptyHistory();
    const model = 'claude-opus-5-5';
    for (let n = 0; n < 3; n++) {
      const meta = securityTask(
        {
          model,
          metadata: {
            step: role,
            role: ['teamlead', 'orchestrator'].includes(role) ? 'worker' : role === 'reporter' ? 'reviewer' : role,
          },
        },
        String(n),
        role + '-t20260926-18000' + n,
      );
      const p = meta.participants[0];
      p.role = role;
      p.metadata.address = role + ':a';
      const rows = telemetryRecords(host, sandbox, meta, { at: now + 1000 });
      assert.equal(rows.length, 1);
      recordParticipants(host, meta, rows, now + 1000, data);
      feedback(data, { attempt: Object.keys(data.attempts).at(-1), work: 'w' + n, revision: 'r', outcome: 'first' });
    }
    const state = path.join(host.workspaceRoot(), 'state');
    host.routingPaths = () => ({ overlays: [], cacheFile: path.join(state, 'cache.json') });
    history(host, now + 1000, true, (d) => Object.assign(d, data));
    const opts = {
      role,
      now: now + 1000,
      allowPayg: true,
      refresh: true,
      adapterFor: () => ({
        probe: () => ({
          state: 'available',
          reason: null,
          source: 'probe',
          checkedAt: timestamp,
          message: 'fixture',
          models: [{ model }, { model: 'other', isDefault: true }],
        }),
      }),
    };
    assert.equal((await routeLift(host, opts)).model, model);
    assert.equal((await routeLift(host, { ...opts, role: role === 'worker' ? 'reviewer' : 'worker' })).model, 'other');
  });
