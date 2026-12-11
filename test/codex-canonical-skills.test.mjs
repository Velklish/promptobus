import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { canonicalSkillOverrides } from '../lib/codex-session.js';

const root = '/fixture/private-home/skills';

const personal = { name: 'same', path: '/fixture/personal/alias/SKILL.md', scope: 'user' };
const overrides = (dir, ...skills) => canonicalSkillOverrides({ data: [{ skills }] }, dir);
const disabled = [{ path: personal.path, enabled: false }];

test('a physical canonical skill wins through a directory alias', () => {
  const box = realpathSync(makeSandbox('promptobus-test-codex-canonical-skills-'));
  const physical = path.join(box, 'physical'),
    alias = path.join(box, 'alias');
  mkdirSync(physical);
  symlinkSync(physical, alias, 'junction');
  assert.deepEqual(
    overrides(alias, personal, { ...personal, path: path.join(physical, 'same', 'SKILL.md') }),
    disabled,
  );
});
test('only the colliding user skill is suppressed by its exact listed path', () => {
  assert.deepEqual(
    overrides(
      root,
      { ...personal, path: root + '/same/SKILL.md' },
      personal,
      { name: 'unrelated', path: '/fixture/personal/unrelated/SKILL.md', scope: 'user' },
      { name: 'same', path: '/fixture/system/same/SKILL.md', scope: 'system' },
    ),
    disabled,
  );
});
test('a repository copy also wins over a personal skill', () => {
  const dir = '/fixture/worktree/.codex/skills';
  const user = { ...personal, path: '/fixture/personal/same/SKILL.md' };
  assert.deepEqual(overrides(dir, { name: 'same', path: dir + '/same/SKILL.md', scope: 'repo' }, user), [
    { path: user.path, enabled: false },
  ]);
});
test('a sibling or missing canonical copy cannot suppress a user skill', () => {
  const sibling = { ...personal, path: root + '-personal/same/SKILL.md' };
  assert.deepEqual(overrides(root, sibling), []);
  assert.deepEqual(overrides(root, sibling, personal), []);
  assert.deepEqual(overrides(root, personal), []);
});
