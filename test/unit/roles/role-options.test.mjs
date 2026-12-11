import '../../home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeDriver } from '../../../lib/driver-claude.js';
import { withToolVersion } from '../../../lib/spawn.js';

test('Claude retains an empty legacy effortMinVersion compatibility map', () => {
  assert.deepEqual(claudeDriver.options.effortMinVersion, {});
});

for (const version of ['2.0.0', 'v2.1.100', '99.0.0', 'Claude unknown', null]) {
  test(`Claude effort ultracode is not refused by version label ${JSON.stringify(version)}`, () => {
    assert.equal(claudeDriver.optionRefusal({ effort: 'ultracode' }, { version }), null);
  });
}

test('legacy effortMinVersion entries cannot re-enable numeric admission', () => {
  const saved = claudeDriver.options.effortMinVersion;
  claudeDriver.options.effortMinVersion = { max: '9.9.9' };
  try {
    assert.equal(claudeDriver.optionRefusal({ effort: 'max' }, { version: '2.0.0' }), null);
  } finally {
    claudeDriver.options.effortMinVersion = saved;
  }
});

test('withToolVersion reads once when readsVersion is true and skips drivers without it', () => {
  let calls = 0;
  const host = {
    readToolVersion() {
      calls += 1;
      return '2.1.100 (Claude Code)';
    },
  };
  const filled = withToolVersion(claudeDriver, host, { ok: true, bin: 'claude' });
  const kept = withToolVersion(claudeDriver, host, filled);
  const quiet = withToolVersion({ options: { tool: 'cursor-agent' } }, host, { ok: true, bin: 'cursor-agent' });
  assert.equal(filled.version, '2.1.100 (Claude Code)');
  assert.equal(kept, filled);
  assert.equal(quiet.version, undefined);
  assert.equal(calls, 1);
});
