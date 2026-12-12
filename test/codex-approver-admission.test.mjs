import './home.mjs';
await import('./routing-fixture.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { buildWorkspace, cli, store } from './scenario.mjs';
import { installHarness, planParticipant } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { readSession, sessionFile, writeSession } from '../lib/codex-session.js';
import { planApprover } from '../lib/approver.js';

const root = realpathSync(makeSandbox('promptobus-approver-'));
const { home: stand, stateHome, restore } = await installHarness({ binDir: path.join(root, 'bin') });
const { ws, repoAbs } = buildWorkspace(root, { tools: ['claude', 'codex'] });
const ownerHome = path.join(root, 'owner');
mkdirSync(ownerHome);
writeFileSync(path.join(ownerHome, 'auth.json'), '{"stub":true}\n');
const env = {
  ...process.env,
  PROMPTOBUS_HOME: path.join(ws, '.promptobus'),
  CLAUDE_CODE_SESSION_ID: 'approver-fixture-owner',
  CODEX_HOME: ownerHome,
  PROMPTOBUS_CODEX_HOME: stateHome,
  PROMPTOBUS_WARDEN: 'off',
};
const task = 'approver-native-t20261026-000000';
const address = 'approver:orders-api';
const worktree = path.join(repoAbs, '.claude', 'worktrees', 'worker-fixture');
const home = env.PROMPTOBUS_HOME;
const bus = store.bus(home, { cli: '0.29.0' });
function seed(id) {
  store.createTask(home, { id, title: 'Owned native approver ' + id, owner: env.CLAUDE_CODE_SESSION_ID });
  for (const role of ['worker', 'reviewer']) {
    const from = `${role}:orders-api`;
    bus.assignParticipant(
      id,
      store.participantRecord(from, {
        harness: 'claude',
        repoAbs: role === 'reviewer' ? worktree : repoAbs,
        worktree,
        branch: 'worker-fixture',
      }),
    );
    store.sendMessage(home, id, { from, to: store.ORCHESTRATOR, type: 'result', body: 'Owned fixture result.' });
  }
}
const lift = (id = task) =>
  cli(['review', worktree, '--task', id, '--approver', '--harness', 'codex'], { cwd: ws, env });
const participant = () => store.participantOf(store.readTask(home, task), address);
function launchApprover() {
  const result = lift();
  assert.equal(result.status, 0, result.out);
  const current = participant();
  const native = readSession(current.sessionRef, env);
  assert.ok(current.metadata.nativeLaunchId);
  assert.equal(native?.launchId, current.metadata.nativeLaunchId);
  return { current, native };
}
async function stopApprover(current) {
  await waitFor(() => readSession(current.sessionRef, env)?.busy === false, { timeoutMs: 3000 });
  const result = cli(['stop', address, '--task', task], { cwd: ws, env });
  assert.equal(result.status, 0, result.out);
  assert.equal(participant()?.metadata.nativeStop?.launchId, current.metadata.nativeLaunchId);
}
await test('native approver reuses an active reservation and rotates identity only after confirmed Stop', async (t) => {
  const git = spawnSync('git', ['worktree', 'add', '-b', 'worker-fixture', worktree], {
    cwd: repoAbs,
    encoding: 'utf8',
  });
  assert.equal(git.status, 0, git.stderr);
  seed(task);
  planParticipant(stand, address, { turns: [{ do: [] }] });
  const { current, native } = launchApprover();
  await t.test('reservation records actual thread, record and worktree base', () => {
    assert.ok(native.threadId);
    assert.equal(current.metadata.sessionId, native.threadId);
    assert.equal(current.metadata.sessionRecord, sessionFile(current.sessionRef, env));
    assert.ok(!current.metadata.pending);
    const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoAbs, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
    assert.equal(current.metadata.baseSha, git.stdout.trim());
  });
  await t.test('active reuse preserves task bytes', () => {
    const before = readFileSync(store.taskFile(home, task));
    const again = lift();
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /already on the bus/);
    assert.deepEqual(readFileSync(store.taskFile(home, task)), before);
  });
  await stopApprover(current);
  const { current: next } = launchApprover();
  await t.test('replacement has no stale proof', () => {
    assert.notEqual(next.metadata.nativeLaunchId, current.metadata.nativeLaunchId);
    assert.ok(!next.metadata.nativeStop);
    assert.ok(!next.metadata.nativeUnlaunched);
  });
  await stopApprover(next);
});
function pending(id, plan, metadata) {
  store.upsertParticipant(
    home,
    id,
    store.participantRecord(address, {
      harness: 'codex',
      model: plan.model,
      effort: plan.effort,
      repoAbs,
      reviewSubject: worktree,
      worktree: plan.worktreePath,
      worktreeName: plan.wtName,
      branch: plan.branch,
      sessionRef: plan.name,
      session: null,
      pending: true,
      ...metadata,
    }),
  );
}
function assertRefused(id, reason = /native work is active or unresolved/) {
  const file = store.taskFile(home, id);
  const before = readFileSync(file);
  const refused = lift(id);
  assert.notEqual(refused.status, 0, refused.out);
  assert.match(refused.out, reason);
  assert.deepEqual(readFileSync(file), before);
}
let guardNumber = 0;
for (const [name, metadata, registry] of [
  ['legacy-unknown', {}],
  ['unresolved-reservation', { nativeLaunchId: 'unresolved' }],
  ['orphan-registry', { nativeLaunchId: 'orphan', nativeUnlaunched: 'orphan' }, true],
  ['invalid-proof', { nativeLaunchId: 'invalid', nativeStop: { launchId: 'invalid' } }],
]) {
  await test(`native approver CLI: ${name} refuses before worktree or canonical mutation`, () => {
    const id = `approver-${name}-t20261026-${String(++guardNumber).padStart(6, '0')}`;
    seed(id);
    const plan = planApprover(ws, { target: worktree, task: id, harness: 'codex' });
    const worktreeGeneration = 'confirmed-for-' + name;
    pending(id, plan, { ...metadata, worktreeGeneration });
    store.recordWorktreeGeneration(home, id, address, worktreeGeneration);
    if (registry)
      writeSession(
        {
          ref: plan.name,
          launchId: metadata.nativeLaunchId,
          home,
          task: id,
          address,
          state: 'failed',
          error: 'owned fixture with no holder',
        },
        env,
      );
    const file = sessionFile(plan.name, env);
    const readRecord = () => (existsSync(file) ? readFileSync(file) : null);
    const before = readRecord();
    assertRefused(id);
    assert.equal(existsSync(plan.worktreePath), false);
    assert.deepEqual(readRecord(), before);
  });
}
await test('native approver CLI: old pending record at E3 stays fail closed in its existing worktree', () => {
  const id = 'approver-old-pending-t20261026-000005';
  seed(id);
  const plan = planApprover(ws, { target: worktree, task: id, harness: 'codex' });
  const made = spawnSync('git', ['worktree', 'add', '-b', plan.branch, plan.worktreePath, 'main'], {
    cwd: repoAbs,
    encoding: 'utf8',
  });
  assert.equal(made.status, 0, made.stderr);
  pending(id, plan, { name: plan.name, baseSha: 'e3e5b5e6fd3cefbeef07f0e9d4085e4e03604e7e' });
  const rules = path.join(plan.worktreePath, 'AGENTS.md');
  const before = readFileSync(rules);
  assertRefused(id, /generation marker/);
  assert.deepEqual(readFileSync(rules), before);
  assert.equal(existsSync(sessionFile(plan.name, env)), false);
});
await test('an unlaunched approver without a generation cannot adopt a surviving branch', () => {
  const id = 'approver-survivor-t20261026-000006';
  seed(id);
  const plan = planApprover(ws, { target: worktree, task: id, harness: 'codex' });

  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repoAbs, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git('branch', plan.branch, 'main');
  const before = git('show-ref', '--heads');
  const trees = git('worktree', 'list', '--porcelain');
  assertRefused(id, /cannot confirm a new branch/);
  const released = { nativeLaunchId: 'released', nativeUnlaunched: 'released' };
  pending(id, plan, { ...released, worktree: undefined, worktreeName: undefined });
  assertRefused(id, /incomplete worktree record/);
  pending(id, plan, released);
  assertRefused(id, /missing worktree generation/);
  assert.equal(git('show-ref', '--heads'), before);
  assert.equal(git('worktree', 'list', '--porcelain'), trees);
  assert.equal(existsSync(plan.worktreePath), false);
  assert.equal(existsSync(sessionFile(plan.name, env)), false);
});
restore();
