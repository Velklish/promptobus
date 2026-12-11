import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { commandReceipts, readStopConfirmation } from '../lib/codex-command-receipts.js';
import { makeSandbox } from './sandbox.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = makeSandbox('promptobus-codex-');
const record = { ref: 'deadline', launchId: 'launch', threadId: 'thread', holderPid: 123, appPid: 124 };
const file = path.join(root, 'selected.jsonl');
const deadlineAt = Date.now();
const ledger = commandReceipts(file, { format: 1, ...record });
ledger.append('stop/requested', { threadId: 'thread', deadlineAt });
ledger.append('app-server/close', { code: 0, signal: null });
ledger.append('stop/confirmed', {
  ...record,
  deadlineAt,
  commands: [],
  appClose: { code: 0, signal: null },
  originalToolReceipt: 'not synthesized',
});
const original = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
original.forEach((row, i) => {
  row.at = new Date(deadlineAt - 10 + i).toISOString();
});
const proof = (rows) => {
  writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  return readStopConfirmation(file, record);
};
test('Same-launch confirmation within its allowance authorizes retirement', () => {
  assert.equal(proof(original).ok, true);
});
const late = new Date(deadlineAt + 1).toISOString();
for (const [name, index, patch] of [
  ['late appClose', 2, { at: late }],
  ['late confirmation', 3, { at: late }],
  ['missing request', 1, { kind: 'unrelated' }],
  ['changed deadline', 3, { deadlineAt: deadlineAt + 1 }],
  ['foreign requested thread', 1, { threadId: 'foreign' }],
  ['non-finite deadline', 1, { deadlineAt: null }],
  ['invalid request timestamp', 1, { at: 'invalid' }],
]) {
  test(`Stop rejects ${name}`, () => {
    const rows = structuredClone(original);
    Object.assign(rows[index], patch);
    const result = proof(rows);
    assert.equal(result.ok, false, JSON.stringify(result));
  });
}
test('A later request cannot reuse an earlier appClose', () => {
  const [header, request, close, confirmation] = original;
  const result = proof([header, { ...close, sequence: 2 }, { ...request, sequence: 3 }, confirmation]);
  assert.equal(result.ok, false, JSON.stringify(result));
});
