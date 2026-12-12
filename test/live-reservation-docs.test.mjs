import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

for (const [file, clauses] of Object.entries({
  'docs/reference/03-cli.md': [
    '### Live-cap admission',
    /launcher PID (?:and|with) (?:process )?birth/i,
    /unknown process identity or incomplete registry data (?:retains|keeps) (?:the )?reservation/i,
    'promptobus stop ADDRESS --task TASK',
    /`models` (?:and|or) `--dry-run` (?:reserve no|do not (?:reserve|take) a) seat/i,
  ],
  'docs/reference/05-drivers.md': [
    /(?:without|missing) (?:a )?valid absolute participant home (?:preserves|keeps) (?:every|all) homes?/i,
    /reservation methods are optional[.] .{0,16}drivers (?:can|may) omit both/i,
    'owner: { pid, birth }',
    /caller metadata alone (?:is insufficient|does not suffice).{0,10}current record must (?:still )?match/i,
    /invalid result or `false` (?:keeps|retains) (?:the )?record and seat/i,
  ],
  'README.md': [/occupy seats,? (?:including|even) teamleads before child linking/i],
  'docs/guides/model-routing.md': [
    /(?:reserves|holds) a seat (?:under|with) the task lock for (?:every|each) new assignment/i,
  ],
})) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
  for (const clause of clauses)
    test(`${file} documents ${clause}`, () =>
      assert.ok(typeof clause === 'string' ? source.includes(clause) : clause.test(source)));
}

test('Approver launch admission documents both reservation fields and the ambiguity diagnostic', () => {
  const guide = readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8');
  const admission = guide.split(/^## /m).find((section) => /^Approver launch admission\r?\n/.test(section));
  assert.ok(admission);
  for (const term of ['`metadata.name`', '`sessionRef`', '`ambiguous session reference`'])
    assert.ok(admission.includes(term), term);
});
