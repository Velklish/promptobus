import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { planReview } from '../lib/review.js';
import { createStandaloneHost } from '../lib/host.js';

test('without a recorded base or origin, review uses local master ahead of main and excludes pre-fork work', () => {
  const SB = realpathSync(makeSandbox('promptobus-promptobus-ladder-'));
  const g = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };

  const WS = path.join(SB, 'ws');
  mkdirSync(WS, { recursive: true });
  writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');
  writeHostConfig(WS, { tools: ['claude'] });

  const REPO = path.join(WS, 'repos', 'demo_team', 'ladder-api');
  mkdirSync(REPO, { recursive: true });
  g(REPO, 'init', '-b', 'master');
  writeFileSync(path.join(REPO, 'AGENTS.md'), 'Repository rules.\n');
  g(REPO, 'add', '.');
  g(REPO, 'commit', '-m', 'init', '-q');
  const OLD = g(REPO, 'rev-parse', 'HEAD');
  g(REPO, 'branch', 'main', OLD);
  writeFileSync(path.join(REPO, 'orkestrator.txt'), 'unpushed orchestrator work\n');
  g(REPO, 'add', '.');
  g(REPO, 'commit', '-m', 'orchestrator work', '-q');
  const FORK = g(REPO, 'rev-parse', 'HEAD');
  const WT = path.join(REPO, '.claude', 'worktrees', 'a2a-ladder');
  g(REPO, 'worktree', 'add', '-q', '-b', 'worktree-a2a-ladder', WT, 'master');
  writeFileSync(path.join(WT, 'rabota.txt'), `worker's work\n`);
  g(WT, 'add', '.');
  g(WT, 'commit', '-m', 'work', '-q');

  const heads = g(REPO, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n');
  const remotes = g(REPO, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/');
  assert.ok(heads.includes('master') && heads.includes('main'), heads.join(', '));
  assert.equal(remotes, '');
  assert.notEqual(FORK, OLD);
  assert.equal(g(WT, 'merge-base', 'master', 'HEAD'), FORK);
  assert.equal(g(WT, 'merge-base', 'main', 'HEAD'), OLD);

  // The standalone host would otherwise name HEAD and bypass the local ladder.
  const host = createStandaloneHost({ cwd: WS });
  host.defaultBranch = () => null;
  const plan = planReview(host, { target: WT, title: 'ladder' });
  assert.equal(plan.baseRef, FORK, plan.baseLine);
  assert.match(plan.diff, /rabota\.txt/);
  assert.doesNotMatch(plan.diff, /orkestrator\.txt/);
  assert.match(plan.baseLine, /merge-base with master /);
});
