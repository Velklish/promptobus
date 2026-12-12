import './home.mjs';
import './routing-fixture.mjs';
// Out-of-root and in-root repository paths on the standalone host.
// An outside clone shares the in-root clone's basename, so a resolver that
// keeps only that name would lift the inside repository.
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const SB = realpathSync(makeSandbox('promptobus-repo-path-'));
const WS = path.join(SB, 'ws');
const INSIDE = path.join(WS, 'orders-api');
const OUTSIDE = path.join(SB, 'orders-api');
const BRIEF = path.join(SB, 'brief.md');

writeHostConfig(WS, { tools: ['claude'] });
writeFileSync(BRIEF, '# Resolve the named clone\n\nEdit the named repository.\n');

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};

function cloneAt(dir) {
  mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
  g(dir, 'add', '.');
  g(dir, 'commit', '-m', 'init', '-q');
}

cloneAt(INSIDE);
cloneAt(OUTSIDE);

const { hostOf } = await import('../lib/host.js');
const { planSpawn } = await import('../lib/spawn.js');
const { planReview } = await import('../lib/review.js');
const host = hostOf(WS);
const root = realpathSync(host.workspaceRoot());
const insideAbs = realpathSync(INSIDE);
const outsideAbs = realpathSync(OUTSIDE);

const VIA = path.join(SB, 'via-link');
symlinkSync(WS, VIA, process.platform === 'win32' ? 'junction' : 'dir');
const DOT = path.join(WS, '..orders-api');
cloneAt(DOT);
const spawn = (cwd, repo) => planSpawn(cwd, { repo, brief: BRIEF, title: 'spawn', harness: 'claude' });
const review = (cwd, target) => planReview(cwd, { target, title: 'review', harness: 'claude' });

test('same basename outside workspace cannot redirect spawn or review', async () => {
  const outside = (e) => {
    assert.ok(e.message.includes(outsideAbs), e.message);
    assert.doesNotMatch(e.message, /not cloned/);
    return true;
  };
  await assert.rejects(spawn(WS, outsideAbs), (e) => outside(e) && e.message.includes(root));
  assert.throws(
    () => review(WS, outsideAbs),
    (e) => outside(e) && /outside the workspace/.test(e.message),
  );
});

for (const [kind, repo] of [
  ['name', 'orders-api'],
  ['absolute path', insideAbs],
]) {
  test(`Claude spawn resolves the clone by ${kind} on disk`, async () => {
    assert.partialDeepStrictEqual(await spawn(WS, repo), {
      nsPath: 'orders-api',
      repoAbs: insideAbs,
      via: 'path on disk',
    });
  });
}

test('review names the in-root clone', () => {
  assert.partialDeepStrictEqual(review(WS, insideAbs), { nsPath: 'orders-api', repoDir: insideAbs });
});

test('spawn canonicalizes a link outside the workspace before checking containment', async () => {
  const spelled = path.join(VIA, 'orders-api');
  const rel = path.relative(root, spelled);
  assert.notEqual(spelled, insideAbs);
  assert.ok(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel), rel);
  const plan = await spawn(WS, spelled);
  assert.equal(plan.nsPath, 'orders-api');
  assert.equal(realpathSync(plan.repoAbs), insideAbs);
});

test('two leading dots in a clone name do not traverse a parent', async () => {
  assert.equal(path.relative(root, DOT), '..orders-api');
  const plan = await spawn(WS, DOT);
  assert.equal(plan.nsPath, '..orders-api');
  assert.equal(realpathSync(plan.repoAbs), realpathSync(DOT));
  assert.partialDeepStrictEqual(review(WS, DOT), { nsPath: '..orders-api', repoDir: realpathSync(DOT) });
});

test('linked installation resolves the canonical clone for lookup and spawn', async () => {
  const linked = hostOf(VIA);
  assert.notEqual(path.resolve(VIA), root);
  assert.equal(linked.workspaceRoot(), root);
  assert.partialDeepStrictEqual(linked.cloneOf(insideAbs), { abs: insideAbs, nsPath: 'orders-api' });
  assert.partialDeepStrictEqual(await spawn(VIA, 'orders-api'), { repoAbs: insideAbs, nsPath: 'orders-api' });
});

test('linked installation distinguishes main from a worker worktree', () => {
  const main = review(VIA, INSIDE);
  assert.equal(main.repoDir, insideAbs);
  assert.doesNotMatch(String(main.baseLine), /merge-base/);
  for (const warning of main.warnings ?? []) assert.doesNotMatch(warning, /HEAD of this branch matches/);
  const wt = path.join(INSIDE, 'worker-tree');
  g(INSIDE, 'worktree', 'add', '-b', 'worker', wt);
  const worker = review(VIA, wt);
  assert.equal(worker.repoDir, realpathSync(wt));
  assert.notEqual(worker.repoDir, insideAbs);
  assert.match(String(worker.baseLine), /merge-base/);
});
