import '../../home.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EXCLUDED_DIRS = new Set(['node_modules', path.join('test', 'fixtures', 'import-scan')]);
const RAW_IMPORT = /\bimport\s*\(\s*path\.(?:join|resolve)\s*\(/g;

function collectMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const rel = path.relative(ROOT, full);
      if (entry.name === 'node_modules' || EXCLUDED_DIRS.has(rel)) continue;
      collectMjs(full, out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('dynamic ESM imports in test/ and scripts/ use file URLs instead of raw path.join/path.resolve', () => {
  const files = [...collectMjs(path.join(ROOT, 'test')), ...collectMjs(path.join(ROOT, 'scripts'))];
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    RAW_IMPORT.lastIndex = 0;
    let match;
    while ((match = RAW_IMPORT.exec(source)) !== null) {
      const line = source.slice(0, match.index).split('\n').length;
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      offenders.push(`${rel}:${line}: ${match[0].replace(/\s+/g, ' ')}`);
    }
  }
  assert.deepEqual(offenders, [], `Raw filesystem path passed to import():\n${offenders.join('\n')}`);
});
