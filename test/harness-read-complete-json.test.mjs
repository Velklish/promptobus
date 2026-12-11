import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testFiles } from './discovery.mjs';
import { makeSandbox } from './sandbox.mjs';
import { readCompleteJson, waitFor } from './harness.mjs';

function marker(t) {
  const root = makeSandbox('promptobus-test-read-complete-json-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'raised.json');
}
const complete = { ref: 'worker', pane: { pid: 7 } };
const torn = JSON.stringify(complete).slice(0, 12);

test('missing and unfinished markers read as null until a complete value is available', (t) => {
  const file = marker(t);
  assert.equal(readCompleteJson(file), null);
  writeFileSync(file, torn);
  assert.throws(() => JSON.parse(readFileSync(file, 'utf8')), SyntaxError);
  assert.equal(readCompleteJson(file), null);
  writeFileSync(file, JSON.stringify(complete));
  assert.deepEqual(readCompleteJson(file), complete);
});

test('waitFor retries after observing torn JSON and returns the completed marker', async (t) => {
  const file = marker(t);
  writeFileSync(file, torn);
  const reads = [];
  const result = await waitFor(
    () => {
      const value = readCompleteJson(file);
      reads.push(value);
      if (reads.length === 1) writeFileSync(file, JSON.stringify(complete));
      return value;
    },
    { timeoutMs: 5000, stepMs: 20 },
  );
  assert.deepEqual(reads, [null, complete]);
  assert.deepEqual(result, complete);
});

test('no waitFor probe parses a marker bare after an existence check', () => {
  const here = import.meta.dirname;
  const bare = [];
  for (const name of testFiles(here)) {
    readFileSync(path.join(here, name), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (/waitFor\(.*existsSync\(.*JSON\.parse\(readFileSync/.test(line)) bare.push(`${name}:${index + 1}`);
      });
  }

  assert.deepEqual(bare, []);
});
