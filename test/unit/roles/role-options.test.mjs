import '../../home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DRIVER_DECLARATIONS } from 'promptobus/integration';
import { claudeDriver } from '../../../lib/driver-claude.js';
import { optionRefusal, resolveEffort, withToolVersion } from '../../../lib/spawn.js';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

test('Claude publishes all requested efforts without a minimum version map', () => {
  for (const options of [claudeDriver.options, DRIVER_DECLARATIONS.drivers.claude.options]) {
    assert.equal(Object.hasOwn(options, 'effortMinVersion'), false);
    assert.deepEqual(options.effortLevels, efforts);
  }
});

for (const version of ['2.0.0', 'v2.1.100', '99.0.0', 'Claude unknown', null]) {
  test(`Claude effort admission ignores version label ${JSON.stringify(version)}`, () => {
    for (const effort of efforts) assert.equal(optionRefusal(claudeDriver, effort, { version }), null, effort);
  });
}

test('an injected effortMinVersion cannot enable numeric admission', () => {
  const effortMinVersion = { max: '9.9.9', unknown: '1.0.0' };
  const tool = { version: '2.0.0' };
  assert.equal(claudeDriver.optionRefusal({ effort: 'max', effortMinVersion }, tool), null);
  claudeDriver.options.effortMinVersion = effortMinVersion;
  try {
    assert.equal(optionRefusal(claudeDriver, 'max', tool), null);
    assert.throws(() => resolveEffort('unknown', claudeDriver), /--effort: unknown value/);
  } finally {
    delete claudeDriver.options.effortMinVersion;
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
