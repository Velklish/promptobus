import './home.mjs';
import { test } from 'node:test';
import { entrypoint } from './live-hygiene-entrypoint.mjs';

test('mixed: unreadable personal config refuses launch', () => entrypoint('mixed', 1));
test('mixed: unreadable final config retains the sandbox', () => entrypoint('mixed', 2));
test('mixed: a changed personal config retains the sandbox after both stops', () => entrypoint('mixed', 3));
for (const fault of ['ps-unread', 'ps-owned', 'tmux-owned'])
  test(`mixed: ${fault} leaves cleanup unresolved`, () => entrypoint('mixed', 0, false, fault));
