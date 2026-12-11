import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onAbort, exitCodeOf } from '../scripts/live-abort.mjs';
import { readFileSync } from 'node:fs';

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
function fixture(cleanup, waitMs = 100) {
  const handlers = new Map(),
    exits = [],
    diagnostics = [];
  onAbort(cleanup, {
    on: (sig, fn) => handlers.set(sig, fn),
    exit: (code) => exits.push(code),
    say: (line) => diagnostics.push(line),
    waitMs,
  });
  let escaped = null;
  try {
    handlers.get('SIGTERM')();
  } catch (error) {
    escaped = error.message;
  }
  handlers.get('SIGINT')();
  return { exits, diagnostics, escaped };
}

function throwing(kind, value) {
  const fail = () => {
    throw value;
  };
  if (kind === 'cleanup') return fail;
  if (kind === 'getter')
    return () => ({
      get then() {
        return fail();
      },
    });
  return () => ({ then: fail });
}

for (const kind of ['cleanup', 'getter', 'invocation']) {
  const fault = new Error(`then ${kind} fault`);
  for (const value of [null, 0, false, undefined, '', ...(kind === 'cleanup' ? [] : [fault])]) {
    const name =
      value === fault
        ? `thenable: a throwing ${kind} is diagnosed once and keeps the first signal code`
        : `thenable: falsy ${String(value) || 'empty string'} thrown by ${kind} is diagnosed once with the first signal code`;
    test(name, async () => {
      const run = fixture(throwing(kind, value));
      await settle();
      assert.equal(run.escaped, null);
      assert.deepEqual(run.exits, [exitCodeOf('SIGTERM')]);
      assert.equal(run.diagnostics.length, 1);
      if (value === fault) assert.ok(run.diagnostics[0].includes(fault.message), run.diagnostics[0]);
      else assert.equal(run.diagnostics[0], `✖ cleanup after SIGTERM broke off: ${value}\n`);
    });
  }
}

test('thenable: resolving to a pending promise holds the exit until the adopted promise ends', async (t) => {
  const pending = Promise.withResolvers();
  const run = fixture(() => ({
    then(resolve, reject) {
      resolve(pending.promise);
      reject(new Error('late rejection'));
    },
  }));
  await settle();
  assert.deepEqual(run.exits, []);
  assert.deepEqual(run.diagnostics, []);
  pending.resolve();
  await t.test(
    'thenable: adopted completion exits once with the original signal despite a second settlement',
    async () => {
      await settle();
      assert.deepEqual(run.exits, [exitCodeOf('SIGTERM')]);
      assert.deepEqual(run.diagnostics, []);
    },
  );
});

test('thenable: timeout and late settlement keep one exit and the original signal code', async () => {
  let release;
  const run = fixture(
    () => ({
      then(resolve) {
        release = resolve;
      },
    }),
    20,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await settle();
  assert.deepEqual(run.exits, [exitCodeOf('SIGTERM')]);
  assert.equal(run.diagnostics.length, 1);
  assert.match(run.diagnostics[0], /did not end in 20 ms/);
});

test('thenable docs: the guide states adoption, fault handling and the first signal code', () =>
  assert.ok(
    readFileSync(new URL('../docs/guides/contributing.md', import.meta.url), 'utf8').includes(
      'A throwing `then` getter or invocation is diagnosed, and a timeout or repeated settlement preserves the first signal code and one exit.',
    ),
  ));
