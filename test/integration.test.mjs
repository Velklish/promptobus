// Branches of the host integration entry point that no shipped driver reaches; the installed
// tarball's operations are exercised in promptobus-package.test.mjs.
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { REGISTRY } from '../lib/drivers.js';
import { driverFor } from '../dist/driver.js';
import { checkWake, DRIVER_DECLARATIONS_V2 } from '../lib/integration.js';

test('checkWake answers without a channel when a driver declares no wake smoke', async () => {
  const shipped = REGISTRY.drivers.claude;
  REGISTRY.drivers.claude = { ...shipped, checkWake: undefined };
  try {
    assert.deepEqual(await checkWake(null, {}), {
      harness: 'claude',
      endpoint: null,
      ok: false,
      error: 'no wake channel declared',
    });
  } finally {
    REGISTRY.drivers.claude = shipped;
  }
});

test('explicit declarations refuse missing, unknown and inherited names', () => {
  assert.equal('fallback' in DRIVER_DECLARATIONS_V2, false);
  assert.equal(driverFor(DRIVER_DECLARATIONS_V2, 'cursor').id, 'cursor');
  for (const id of [null, undefined, '', 'missing', 'constructor', '__proto__']) {
    assert.throws(() => driverFor(DRIVER_DECLARATIONS_V2, id), /not named|unknown/, String(id));
  }
});
