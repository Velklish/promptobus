import assert from 'node:assert/strict';

export const compact = (text) => text.replace(/\s+/g, ' ').trim();

export function table(text, ...headers) {
  const cells = (line) => line.trim().split('|').slice(1, -1).map(compact);
  const blocks = text.split(/\n\s*\n/).filter((block) => cells(block.split('\n')[0])[0] === headers[0]);
  assert.equal(blocks.length, 1, headers[0]);
  const [head, separator, ...rows] = blocks[0].trim().split('\n').map(cells);
  assert.deepEqual(head, headers);
  assert.equal(separator.length, headers.length);
  assert.ok(separator.every((cell) => /^:?-+:?$/.test(cell)));
  const result = new Map();
  const keys = new Set();
  for (const [key, ...values] of rows) {
    assert.equal(values.length, headers.length - 1, key);
    assert.ok(key && !keys.has(key.toLowerCase()), 'empty or duplicate key: ' + key);
    keys.add(key.toLowerCase());
    result.set(key, values.length === 1 ? values[0] : values);
  }
  return result;
}
