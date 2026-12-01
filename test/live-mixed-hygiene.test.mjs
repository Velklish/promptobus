import './home.mjs';
import { entrypoint } from './live-hygiene-entrypoint.mjs';

for (const stage of [0, 1, 2, 3]) await entrypoint('mixed', stage);
for (const fault of ['ps-unread', 'ps-owned', 'tmux-owned']) await entrypoint('mixed', 0, false, fault);
