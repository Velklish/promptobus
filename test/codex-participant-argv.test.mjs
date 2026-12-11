import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// the participant argv, and the ORDER in it — 03-cli § The Codex holder.
// `includes(flag)` is green on the broken form, so every assertion is about position.

import { PARTICIPANT_ARGV } from '../lib/codex-session.js';

await test('participant argv places the trust flag before app-server', () =>
  assert.deepEqual(PARTICIPANT_ARGV, ['--dangerously-bypass-hook-trust', 'app-server', '--stdio']));
