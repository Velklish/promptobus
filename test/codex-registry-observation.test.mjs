import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { participantCodexHome, sweepParticipantHomes } from '../lib/driver-codex.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';

const root = fs.mkdtempSync(path.join(tmpdir(), 'promptobus-codex-registry-observation-'));
const registry = createHarnessRegistry({ harness: 'codex' });
let serial = 0;
function fixture() {
  const env = { PROMPTOBUS_CODEX_HOME: path.join(root, String(++serial)) };
  const live = participantCodexHome({ task: 'synthetic', address: 'worker:live' }, env);
  const orphan = participantCodexHome({ task: 'synthetic', address: 'worker:orphan' }, env);
  for (const dir of [live, orphan]) fs.mkdirSync(dir, { recursive: true });
  registry.writeSession({ ref: 'synthetic-live', codexHome: live }, env);
  return { env, live, orphan };
}
function assertRetained(f) {
  const warnings = [],
    warn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const swept = sweepParticipantHomes(f.env);
    assert.ok(fs.existsSync(f.live), f.live);
    assert.ok(fs.existsSync(f.orphan), f.orphan);
    assert.deepEqual(swept, []);
    assert.match(warnings.join('\n'), /incomplete/);
  } finally {
    console.warn = warn;
  }
}
try {
  await test('complete Codex registry preserves live homes and removes synthetic orphans', () => {
    const complete = fixture();
    const swept = sweepParticipantHomes(complete.env);
    assert.ok(fs.existsSync(complete.live));
    assert.ok(!fs.existsSync(complete.orphan));
    assert.ok(swept.includes(complete.orphan));
  });
  for (const [label, content] of [
    ['corrupt JSON', '{'],
    ['malformed record', '{}'],
    ['missing home', '{"ref":"synthetic-live"}'],
  ]) {
    await test(`${label} Codex registry retains every participant home`, () => {
      const f = fixture();
      fs.writeFileSync(registry.sessionFile('synthetic-live', f.env), content);
      assertRetained(f);
    });
  }
  for (const scope of ['directory', 'record']) {
    await test(`unreadable Codex registry ${scope} retains every participant home`, () => {
      const f = fixture();
      const target =
        scope === 'directory' ? registry.sessionsDir(f.env) : registry.sessionFile('synthetic-live', f.env);
      const key = scope === 'directory' ? 'readdirSync' : 'readFileSync';
      const original = fs[key];
      fs[key] = (file, ...args) => {
        if (String(file) === target) throw Object.assign(new Error('synthetic access denied'), { code: 'EACCES' });
        return original(file, ...args);
      };
      syncBuiltinESMExports();
      try {
        assertRetained(f);
      } finally {
        fs[key] = original;
        syncBuiltinESMExports();
      }
    });
  }
  await test('absent Codex registry keeps the established empty-state orphan sweep', () => {
    const absent = fixture();
    fs.rmSync(registry.sessionsDir(absent.env), { recursive: true });
    const absentSweep = sweepParticipantHomes(absent.env);
    assert.equal(absentSweep.length, 2);
    assert.ok(!fs.existsSync(absent.live));
    assert.ok(!fs.existsSync(absent.orphan));
  });
} finally {
  for (let n = 1; n <= serial; n++) {
    const env = { PROMPTOBUS_CODEX_HOME: path.join(root, String(n)) };
    for (const address of ['worker:live', 'worker:orphan'])
      fs.rmSync(participantCodexHome({ task: 'synthetic', address }, env), { recursive: true, force: true });
  }
  fs.rmSync(root, { recursive: true, force: true });
}
