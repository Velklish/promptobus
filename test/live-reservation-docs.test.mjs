import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

for (const [file, clauses] of Object.entries({
  'docs/reference/03-cli.md': [
    '### Live-cap admission',
    'launcher PID and process birth',
    'Unknown process identity or incomplete',
    'promptobus stop ADDRESS --task TASK',
    '`models` and `--dry-run` reserve no seat',
  ],
  'docs/reference/05-drivers.md': [
    'without a valid absolute participant home preserves every home',
    'Existing drivers can omit both',
    'owner: { pid, birth }',
    'Caller metadata alone is insufficient',
    'invalid result or `false` retains the record and seat',
  ],
  'README.md': ['including teamleads before child linking'],
  'docs/guides/model-routing.md': ['reserves a seat under the task lock for every new assignment'],
})) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  for (const clause of clauses) test(`${file} documents ${clause}`, () => assert.ok(source.includes(clause)));
}
