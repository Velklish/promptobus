import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './order-fixture.mjs';

test('committed result order survives wall-clock rollback while original timestamps remain unchanged', (t) => {
  const f = fixture(t),
    first = f.send('first result');
  f.at = '2026-10-20T11:59:59.000Z';
  const second = f.send('second result');
  assert.ok(
    second.message.id > first.message.id,
    `Later committed result must have a greater canonical ID; first=${first.message.id}, second=${second.message.id}`,
  );
  assert.equal(second.message.ts, '2026-10-20T11:59:59.000Z');
  assert.deepEqual(
    f.engine.peek(f.task, 'orchestrator').messages.map((message) => message.body),
    ['first result', 'second result'],
  );
});
