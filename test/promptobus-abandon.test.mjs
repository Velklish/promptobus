import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
// `promptobus abandon` retires a dead session without writing a Stop receipt.
// The caller and the participant do not have to be the same harness.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';

const SB = makeSandbox('promptobus-abandon-');
const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(SB, '.promptobus');
process.env.PROMPTOBUS_CODEX_HOME = path.join(SB, 'codex-home');
process.env.PROMPTOBUS_CURSOR_HOME = path.join(SB, 'cursor-home');
for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID']) delete process.env[name];

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { writeSession } = await import(pathToFileURL(path.join(here, '..', 'lib', 'codex-session.js')).href);
const { createWorktree } = await import(pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href);
const { abandon } = await import(pathToFileURL(path.join(here, '..', 'lib', 'abandon.js')).href);
const { done } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);
const { createStandaloneHost } = await import(pathToFileURL(path.join(here, '..', 'dist', 'host-index.js')).href);

writeHostConfig(SB);
const HOST = createStandaloneHost({ cwd: SB, commandName: 'promptobus', home: HOME });
const CURSOR_OWNER = 'cursor-owner-abandon';
const CLAUDE_OWNER = 'claude-owner-abandon';

function as(kind, id) {
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CODEX_THREAD_ID;
  delete process.env.CURSOR_CONVERSATION_ID;
  if (kind === 'cursor') process.env.CURSOR_CONVERSATION_ID = id;
  else if (kind === 'claude') process.env.CLAUDE_CODE_SESSION_ID = id;
  else process.env.CODEX_THREAD_ID = id;
}

function git(cwd, ...args) {
  return spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

function codexWorker(task, name, metadata = {}, live = false) {
  const address = 'worker:' + name,
    ref = name + '-ref',
    threadId = 'thread-' + name;
  store.upsertParticipant(
    HOME,
    task,
    store.participantRecord(address, {
      harness: 'codex',
      mode: 'managed',
      sessionRef: ref,
      sessionId: threadId,
      nativeLaunchId: 'launch-' + name,
      ...metadata,
    }),
  );
  const publish = (alive) =>
    writeSession({
      ref,
      threadId,
      holderPid: alive ? process.pid : 2147483646,
      appPid: alive ? process.pid : 2147483645,
      state: 'idle',
      home: HOME,
      task,
      address,
    });
  publish(live);
  return () => publish(true);
}

const REPO = path.join(SB, 'repo');
mkdirSync(REPO, { recursive: true });
git(REPO, 'init', '-q', '-b', 'master');
git(REPO, 'commit', '-q', '--allow-empty', '-m', 'base');
const TREE = path.join(REPO, 'wt');
const BRANCH = 'worktree-promptobus-abandon';
const { generation: WORKTREE_GEN } = createWorktree(REPO, TREE, BRANCH, null);
writeFileSync(path.join(TREE, 'note.txt'), 'only on the branch\n');
git(TREE, 'add', 'note.txt');
git(TREE, 'commit', '-qm', 'unmerged');

const DEAD = 'abandon-dead-t20261027-210000';

await test('Dead holder without receipt requires explicit abandon before done', async () => {
  as('cursor', CURSOR_OWNER);
  store.createTask(HOME, {
    id: DEAD,
    title: 'dead native holder',
    owner: CURSOR_OWNER,
    adapter: { worktreeGenerations: { 'worker:dead': WORKTREE_GEN } },
  });
  codexWorker(DEAD, 'dead', { repoAbs: REPO, worktree: TREE, worktreeGeneration: WORKTREE_GEN, branch: BRANCH });

  let refused;
  try {
    await done(HOST, { task: DEAD, 'keep-sessions': true });
  } catch (error) {
    refused = error.message;
  }
  assert.ok(
    typeof refused === 'string' &&
      refused.includes('native work is active or unresolved') &&
      refused.includes('abandon'),
    refused,
  );

  const abandoned = await capture(() => abandon(HOST, { task: DEAD }));
  const deadMeta = store.participantOf(store.readTask(HOME, DEAD), 'worker:dead').metadata;
  assert.ok(
    deadMeta.abandoned?.by === CURSOR_OWNER &&
      deadMeta.abandoned.unknown.includes('stop-receipt') &&
      !deadMeta.nativeStop,
    JSON.stringify(deadMeta.abandoned),
  );
  assert.ok(abandoned.includes('abandoned worker:dead'), abandoned.trim());
  const closed = await capture(() => done(HOST, { task: DEAD, 'keep-sessions': true }));
  assert.ok(
    store.readTask(HOME, DEAD).status === 'done' &&
      existsSync(TREE) &&
      closed.includes(`worktree ${TREE} left in place`) &&
      closed.includes('not merged'),
    closed.trim(),
  );
});

await test('Cross-harness owner can abandon once and close', async () => {
  const OTHER = 'abandon-cursor-t20261027-210001';
  as('claude', CLAUDE_OWNER);
  store.createTask(HOME, { id: OTHER, title: 'dead cursor participant', owner: CLAUDE_OWNER });
  store.upsertParticipant(
    HOME,
    OTHER,
    store.participantRecord('worker:cursor', {
      harness: 'cursor',
      mode: 'managed',
      sessionRef: 'cursor-ref',
    }),
  );
  await capture(() => abandon(HOST, { task: OTHER, address: 'worker:cursor' }));
  const cursorMeta = store.participantOf(store.readTask(HOME, OTHER), 'worker:cursor').metadata;
  assert.ok(cursorMeta.abandoned?.by === CLAUDE_OWNER && !cursorMeta.nativeStop, JSON.stringify(cursorMeta.abandoned));
  const cursorTaskFile = store.taskFile(HOME, OTHER);
  const beforeRetry = readFileSync(cursorTaskFile);
  const retry = await capture(() => abandon(HOST, { task: OTHER, address: 'worker:cursor' }));
  assert.ok(
    retry.includes('worker:cursor was already abandoned — journal untouched') &&
      readFileSync(cursorTaskFile).equals(beforeRetry),
    retry.trim(),
  );
  await capture(() => done(HOST, { task: OTHER, 'keep-sessions': true }));
  assert.equal(store.readTask(HOME, OTHER).status, 'done', 'done closes that task too');
});

await test('Live holder cannot be abandoned', async () => {
  const LIVE = 'abandon-live-t20261027-210002';
  as('cursor', CURSOR_OWNER);
  store.createTask(HOME, { id: LIVE, title: 'live holder', owner: CURSOR_OWNER });
  codexWorker(LIVE, 'live', {}, true);
  const live = await expectFail(() => abandon(HOST, { task: LIVE }));
  const liveMeta = store.participantOf(store.readTask(HOME, LIVE), 'worker:live').metadata;
  assert.ok(live.failed && live.out.includes('refused live sessions') && !liveMeta.abandoned, live.out.trim());
});

await test('Unproven Stop remains distinct from explicit abandonment', async () => {
  const STALE = 'abandon-stale-stop-t20261027-210003';
  as('cursor', CURSOR_OWNER);
  store.createTask(HOME, {
    id: STALE,
    title: 'dead holder with a receipt that does not prove Stop',
    owner: CURSOR_OWNER,
  });
  codexWorker(STALE, 'stale', { nativeStop: { task: STALE, address: 'worker:stale', ref: 'stale-ref' } });
  await capture(() => abandon(HOST, { task: STALE }));
  const staleMeta = store.participantOf(store.readTask(HOME, STALE), 'worker:stale').metadata;
  assert.ok(
    staleMeta.abandoned?.unknown?.includes('stop-receipt') && staleMeta.nativeStop?.ref === 'stale-ref',
    JSON.stringify(staleMeta.abandoned),
  );
  await capture(() => done(HOST, { task: STALE, 'keep-sessions': true }));
  assert.ok(
    store.readTask(HOME, STALE).status === 'done' &&
      store.participantOf(store.readTask(HOME, STALE), 'worker:stale').metadata.nativeStop?.ref === 'stale-ref',
    'done closes that task without replacing the old receipt',
  );
});

await test('Revival blocks closure and foreign ownership blocks abandonment', async () => {
  const REVIVED = 'abandon-revived-t20261027-210004';
  as('cursor', CURSOR_OWNER);
  store.createTask(HOME, { id: REVIVED, title: 'abandoned holder that comes back', owner: CURSOR_OWNER });
  const revive = codexWorker(REVIVED, 'revived');
  await capture(() => abandon(HOST, { task: REVIVED }));
  revive();
  let revived;
  try {
    await done(HOST, { task: REVIVED, 'keep-sessions': true });
  } catch (error) {
    revived = error.message;
  }
  assert.ok(
    store.readTask(HOME, REVIVED).status !== 'done' &&
      typeof revived === 'string' &&
      revived.includes('native work is active or unresolved'),
    revived,
  );

  as('claude', CLAUDE_OWNER);
  const foreign = await expectFail(() => abandon(HOST, { task: DEAD }));
  assert.ok(foreign.failed && foreign.out.includes('bound to session'), foreign.out.trim());
});
