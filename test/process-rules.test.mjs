import './home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { anchorsOf, linksOf } from '../scripts/docs-links.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES = readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
const END = '<!-- backslop:end -->';

test('the repository-local mutation rule names npm run probe outside the generated block', () => {
  const end = RULES.indexOf(END);
  assert.notEqual(end, -1, 'the generated backslop block has no end marker');
  const local = RULES.slice(end + END.length);
  const heading = local.indexOf('## Mutation probes');
  assert.notEqual(heading, -1, 'the repository-local mutation section is missing');
  const next = local.indexOf('\n## ', heading + 1);
  const sectionEnd = next === -1 ? local.length : next;
  const section = local.slice(heading, sectionEnd);
  assert.match(section, /\bnpm run probe\b/, 'the local mutation section must name npm run probe');
});

test('both roles have a direct path from the short agent guide', () => {
  const links = linksOf(RULES).map(({ dest }) => dest);
  for (const role of ['worker', 'approver']) {
    assert.ok(links.includes(`docs/guides/contributing.md#${role}-path`), `missing direct ${role} link`);
  }
  for (const link of links) {
    if (/^https?:/.test(link)) continue;
    const [file, anchor] = link.split('#');
    const target = readFileSync(path.join(ROOT, file || 'AGENTS.md'), 'utf8');
    if (anchor) assert.ok(anchorsOf(target).has(anchor), `missing target: ${link}`);
  }
});

test('pinned init restores ignored adapters twice without changing tracked inputs', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'promptobus-test-init-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const inputs = [
    'AGENTS.md',
    'CLAUDE.md',
    '.gitignore',
    'backslop.json',
    'promptobus.json',
    'package.json',
    'package-lock.json',
  ];
  const files = execFileSync('git', ['ls-files', '-z', '--', ...inputs, 'docs'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const file of inputs) assert.ok(files.includes(file), `untracked ${file}`);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    copyFileSync(path.join(ROOT, file), path.join(cwd, file));
  }
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
  const outputs = [
    ['.', 'agents/skills/backslop-task/SKILL.md'].join(''),
    '.claude/skills/backslop-task/SKILL.md',
    '.cursor/rules/backslop-task.mdc',
    '.claude/settings.json',
  ];
  const ignored = execFileSync('git', ['check-ignore', ...outputs], { cwd: ROOT, encoding: 'utf8' });
  assert.deepEqual(ignored.trim().split('\n'), outputs);
  for (const pass of [1, 2]) {
    execFileSync(process.execPath, [path.join(cwd, 'node_modules/backslop/bin/backslop.js'), 'init'], { cwd });
    for (const file of files) {
      assert.ok(
        readFileSync(path.join(ROOT, file)).equals(readFileSync(path.join(cwd, file))),
        `init ${pass} changed ${file}`,
      );
    }
    for (const file of outputs) assert.ok(readFileSync(path.join(cwd, file)).length, `init ${pass}: empty ${file}`);
  }
});

test('the approver verifies the complete fold message and exactly one reviewed worker SHA', () => {
  const guide = readFileSync(path.join(ROOT, 'docs/guides/contributing.md'), 'utf8');
  const approver = guide.split('## Approver path\n')[1].split('\n## ')[0];
  const commands = [...approver.matchAll(/```bash\n([\s\S]*?)\n```/g)].flatMap((match) => match[1].split(/(?: &&)?\n/));
  for (const command of [
    'message=$draft',
    'reviewed=$(git --no-replace-objects rev-parse --verify "${worker}^{commit}")',
    'test "$worker" = "$reviewed"',
    'tail -n +2 "$draft" > "$draft.body"',
    'tail -n +2 "$message" > "$draft.input-body"',
    'cmp "$draft.body" "$draft.input-body"',
    'git commit --cleanup=verbatim -F "$message" --trailer "Squash-of: $worker"',
    'final=$(git rev-parse HEAD)',
    'git --no-replace-objects show -s --no-notes --no-show-signature --encoding=none --format=format:%B "$final" > "$draft.committed"',
    'git interpret-trailers --no-divider --trailer "Squash-of: $worker" "$message" > "$draft.expected"',
    'diff -u "$draft.expected" "$draft.committed"',
    `git --no-replace-objects show -s --no-notes --no-show-signature --format='format:%(trailers:key=Squash-of,valueonly)' "$final" > "$draft.trailers"`,
    `printf '%s\\n' "$worker" > "$draft.sha"`,
    'cmp "$draft.sha" "$draft.trailers"',
  ])
    assert.ok(commands.includes(command), `missing acceptance command: ${command}`);
});
