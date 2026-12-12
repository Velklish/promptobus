import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AST_GREP_INSTALL, findAstGrep, makeSandbox } from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(here, '..');

const DECL = 'module-binding';
const WRITE = 'fn-write';

const RULES = `
id: ${DECL}
language: ts
rule:
  kind: variable_declarator
  has:
    field: name
    kind: identifier
    pattern: $NAME
  not:
    inside:
      any:
        - kind: statement_block
        - kind: class_body
      stopBy: end
---
id: ${WRITE}
language: ts
rule:
  any:
    - kind: assignment_expression
      has: { field: left, kind: identifier, pattern: $NAME }
    - kind: augmented_assignment_expression
      has: { field: left, kind: identifier, pattern: $NAME }
    - kind: update_expression
      has: { field: argument, kind: identifier, pattern: $NAME }
    - kind: assignment_expression
      has:
        field: left
        any:
          - kind: member_expression
          - kind: subscript_expression
        has: { field: object, kind: identifier, pattern: $NAME }
    - kind: augmented_assignment_expression
      has:
        field: left
        any:
          - kind: member_expression
          - kind: subscript_expression
        has: { field: object, kind: identifier, pattern: $NAME }
    - kind: call_expression
      has:
        field: function
        kind: member_expression
        all:
          - has: { field: object, kind: identifier, pattern: $NAME }
          - has:
              field: property
              regex: '^(set|add|delete|clear|push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)$'
  inside:
    any:
      - kind: function_declaration
      - kind: function_expression
      - kind: generator_function_declaration
      - kind: arrow_function
      - kind: method_definition
    stopBy: end
`;

const ALLOWED = [
  [
    'src/fs/atomic.ts::atomicSeq',
    "suffix counter for the atomic write's temporary neighbor: names within the process must not collide",
  ],
  [
    'src/fs/lock.ts::heldSync',
    'locks a synchronous frame of THIS process holds: without it a nested call would sit out waitMs against itself',
  ],
  [
    'src/fs/lock.ts::heldAsync',
    'locks an asynchronous holder of THIS process has in flight: a synchronous wait on one would block the loop that releases it',
  ],
  [
    'src/fs/lock.ts::asyncQueue',
    'queue tail per lock path: an await admits a second holder of this process where a synchronous frame cannot, and it must wait',
  ],
  [
    'src/fs/lock.ts::synchronousAuthority',
    'internal authority of THIS process during one synchronous managed dispatch frame: nested calls restore the previous frame in finally; no adapter setter or authority survives an await',
  ],
  [
    'src/sidecar.ts::suspenders',
    'registry of onTaskLock wrappers: adapter caches register independently; one registrar cannot cancel another',
  ],
  ['src/bus/artifacts.ts::tmpSeq', 'v1 blob-file temporary-name counter'],
  ['src/bus/messages.ts::seq', 'v1 sender counter in the record id: string sort order equals send order'],
  [
    'src/bus/messages.ts::sentSeen',
    'incremental parse of sends: each record is read once per process lifetime, the canon is immutable',
  ],
];

function ambientState(dir) {
  assert.ok(AG, 'ast-grep required: ' + AST_GREP_INSTALL);
  const r = spawnSync(AG, ['scan', '--inline-rules', RULES, '--json=compact', 'src'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  let matches = null;
  try {
    matches = JSON.parse(r.stdout ?? '');
  } catch {
    /* did not parse — handled below */
  }
  if (!Array.isArray(matches)) {
    return {
      failed: `ast-grep did not return a parse (status ${r.status}): ${String(r.stderr ?? r.error?.message ?? '').slice(0, 300)}`,
      found: new Map(),
    };
  }
  const decls = new Map();
  const writes = new Map();
  for (const m of matches) {
    const name = m?.metaVariables?.single?.NAME?.text;
    if (!name) continue;
    const bin = m.ruleId === DECL ? decls : writes;
    const key = `${m.file.split(path.sep).join('/')}::${name}`;
    bin.set(key, [...(bin.get(key) ?? []), (m.range?.start?.line ?? 0) + 1]);
  }
  const found = new Map();
  for (const [key, at] of decls) {
    if (writes.has(key)) found.set(key, { at: at[0], writes: writes.get(key) });
  }
  return { failed: null, found };
}

const where = (found, keys) =>
  keys.map((k) => `${k} (declared at ${found.get(k)?.at}, written at ${found.get(k)?.writes.join(', ')})`).join('; ');

const AG = findAstGrep();

test('package ambient writes match the allowlist in both directions', () => {
  const { failed, found } = ambientState(PKG);
  assert.equal(failed, null);
  const allowed = new Set(ALLOWED.map(([key]) => key));
  const unlisted = [...found.keys()].filter((key) => !allowed.has(key));
  assert.deepEqual(unlisted, [], where(found, unlisted));
  assert.deepEqual(
    [...allowed].filter((key) => !found.has(key)),
    [],
  );
});

test('exported, internal and registry writes fail while the allowlisted counter is observed', () => {
  const FIX = makeSandbox('promptobus-ambient-');
  mkdirSync(path.join(FIX, 'src'), { recursive: true });
  const fixture = (name, body) => writeFileSync(path.join(FIX, 'src', name), body);

  fixture(
    'bridge-exported.ts',
    `let ambientNote: unknown = null;
export function useNote(fn: unknown): void { ambientNote = fn; }
export function note(): unknown { return ambientNote; }
`,
  );
  fixture(
    'bridge-quiet.ts',
    `let ambientHost: unknown = null;
function useHostQuietly(fn: unknown): void { ambientHost = fn; }
export function adopt(fn: unknown): void { useHostQuietly(fn); }
`,
  );
  fixture(
    'bridge-registry.ts',
    `const ambient: Record<string, unknown> = {};
export function use(name: string, fn: unknown): void { ambient[name] = fn; }
const chain: unknown[] = [];
export function prepend(fn: unknown): void { chain.unshift(fn); }
`,
  );
  fixture(
    'counter.ts',
    `let seq = 0;
export function nextId(): string { seq = (seq + 1) % 10000; return String(seq); }
`,
  );

  const fix = ambientState(FIX);
  const fixAllowed = new Set(['src/counter.ts::seq']);
  const fixUnlisted = [...fix.found.keys()].filter((key) => !fixAllowed.has(key));

  assert.equal(fix.failed, null);
  assert.ok(fix.found.has('src/counter.ts::seq'));
  assert.deepEqual(fixUnlisted.sort(), [
    'src/bridge-exported.ts::ambientNote',
    'src/bridge-quiet.ts::ambientHost',
    'src/bridge-registry.ts::ambient',
    'src/bridge-registry.ts::chain',
  ]);
});
