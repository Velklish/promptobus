import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { standaloneResumeId } from '../lib/standalone-root.js';

const id = 'c7f03247-bf56-4fb2-a8f3-020b3be77cde';
for (const [driver, args, expected] of [
  ['codex', ['resume', id], id],
  ['codex', ['--no-daemon', 'resume', id], id],
  ['codex', ['exec', 'resume', id], id],
  ['claude', ['--resume', id], id],
  ['claude', ['-r', id], id],
  ['codex', ['resume'], null],
  ['codex', ['resume', '--last'], null],
  ['codex', ['resume', 'friendly-name'], null],
  ['codex', ['exec', 'resume', '--last'], null],
  ['codex', ['--', 'resume', id], null],
  ['claude', ['--continue'], null],
  ['claude', ['--resume'], null],
  ['claude', ['--', '--resume', id], null],
  ['claude', ['--append-system-prompt', '--resume', id], null],
  ['claude', ['--resume', id, '--fork-session'], null],
  ['claude', ['--model', 'sonnet', '--resume', id], null],
]) {
  test(`${driver} ${args.join(' ')} ${expected ? 'selects the exact ID' : 'cannot authorize reassignment'}`, () => {
    assert.equal(standaloneResumeId(driver, args), expected);
  });
}
