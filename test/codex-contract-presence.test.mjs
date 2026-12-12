import './home.mjs';
import assert from 'node:assert/strict';

import test from 'node:test';

import { codexValidator } from './codex-validator.mjs';
import { protocol } from './codex-protocol.mjs';
import { holderParams } from './codex-contract-witnesses.mjs';

test('Codex review contract accepts the inline witness and rejects removed detached delivery', () => {
  const ajv = codexValidator();
  const inline = holderParams.ReviewStartParams,
    detached = { ...inline, delivery: 'detached' };
  for (const [name, accepted, rejected] of [
    ['v2/ReviewStartParams.json', inline, detached],
    [
      'ClientRequest.json',
      { id: 1, method: 'review/start', params: inline },
      { id: 1, method: 'review/start', params: detached },
    ],
  ]) {
    const validate = ajv.compile(protocol.get(name));
    assert.equal(validate(accepted), true, `${name}: ${ajv.errorsText(validate.errors)}`);
    assert.equal(validate(rejected), false, `${name}: removed detached delivery was accepted`);
  }
});
