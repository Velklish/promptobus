import './home.mjs';
import { test } from 'node:test';
import { entrypoint } from './live-hygiene-entrypoint.mjs';

for (const [name, registry] of [
  ['Cursor', true],
  ['personal Codex', 'personal-codex'],
]) {
  test(`mixed: unreadable ${name} baseline refuses launch`, () => entrypoint('mixed', 1, registry));
  test(`mixed: unreadable ${name} final listing retains the sandbox`, () => entrypoint('mixed', 2, registry));
}

test('mixed: clean config, reordered registry and exited process allow deletion after both stops', () =>
  entrypoint('mixed', 0, 'personal-codex', '', 'unchanged'));
for (const change of ['added', 'removed', 'replaced'])
  test(`mixed: personal Codex names ${change} retain the sandbox`, () =>
    entrypoint('mixed', 0, 'personal-codex', '', change));
