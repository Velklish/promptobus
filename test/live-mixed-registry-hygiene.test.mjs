import './home.mjs';
import { entrypoint } from './live-hygiene-entrypoint.mjs';

await entrypoint('mixed', 1, true);
await entrypoint('mixed', 2, true);
await entrypoint('mixed', 1, 'personal-codex');
await entrypoint('mixed', 2, 'personal-codex');
for (const change of ['unchanged', 'added', 'removed', 'replaced'])
  await entrypoint('mixed', 0, 'personal-codex', '', change);
