import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox, snapshotOfList, stubOutput, writeHostConfig } from './sandbox.mjs';
import { capture, captureSplit, expectFail } from './console.mjs';

const SB = makeSandbox('promptobus-promptobus-dismiss-');
const ROOT = realpathSync(SB);
const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(ROOT, '.promptobus');
const TASK = 'dismiss-t20260830-140000';
const OWNER = 'sess-hozyain-0830';

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { blockedParticipants, pendingStalls, stallLine, status, SPAWN_GRACE_SEC } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href
);
const { dismiss } = await import(pathToFileURL(path.join(here, '..', 'lib', 'dismiss.js')).href);

const withSession = async (id, fn) => {
  const was = process.env.CLAUDE_CODE_SESSION_ID;
  if (id === null) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    return await fn();
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = was;
  }
};

store.createTask(HOME, { id: TASK, title: 'accepting a piece and dismissing a participant', owner: OWNER });

const WORKER = 'worker:api';
const REVIEWER = 'reviewer:api';
const WORKER_NAME = `a2a-${TASK}-api`;
const REVIEWER_NAME = `Review: acceptance (0830-1400)`;
const started = new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString();
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(WORKER, { harness: 'claude', name: WORKER_NAME, repoAbs: path.join(ROOT, 'klon'), started }),
);
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(REVIEWER, {
    harness: 'claude',
    name: REVIEWER_NAME,
    repoAbs: path.join(ROOT, 'klon'),
    started,
  }),
);

const HARNESS_LIST = [{ id: 'liv001', name: 'Worker: neighbour', state: 'working', pid: process.pid }];
const snapOf = snapshotOfList;
const OTHERS = () => snapOf(participants(), HARNESS_LIST);
const participants = () => store.readTask(HOME, TASK).participants;
const seen = () => blockedParticipants(HOME, TASK, participants(), OTHERS());

await test('Dismiss suppresses gone and stalled reports only for the selected participant', async () => {
  const before = seen();
  assert.ok(before.length === 2 && before.every((s) => s.kind === 'gone'), JSON.stringify(before));

  const out = await withSession(OWNER, () => capture(() => dismiss(ROOT, { task: TASK, address: REVIEWER })));
  assert.ok(
    new RegExp(`${REVIEWER} dismissed from watch`).test(out) && /reports about their session/.test(out),
    out.trim(),
  );
  assert.match(out, /reports already sent/, out.trim());
  assert.match(out, /writing to a dismissed address is legal/, out.trim());

  const mark = participants().find((p) => store.addressOf(p) === REVIEWER)?.metadata?.dismissed;
  assert.ok(typeof mark === 'string' && Number.isFinite(Date.parse(mark)), String(mark));

  const after = seen();
  assert.ok(
    after.every((s) => s.address !== REVIEWER),
    JSON.stringify(after),
  );
  assert.ok(
    after.length === 1 &&
      after[0].address === WORKER &&
      after[0].kind === 'gone' &&
      after[0].reason === 'no session record in claude agents',
    JSON.stringify(after),
  );
  const workerLine = stallLine(after[0], TASK);
  assert.ok(
    /GONE: no session record in claude agents/.test(workerLine) &&
      /lift the worker again with the same spawn/.test(workerLine),
    workerLine,
  );

  const { fresh } = pendingStalls(HOME, TASK, (ps) => blockedParticipants(HOME, TASK, ps, snapOf(ps, HARNESS_LIST)));
  assert.ok(fresh.length === 1 && fresh[0].address === WORKER, JSON.stringify(fresh.map((s) => s.address)));

  //
  const BLOCKED = snapOf(participants(), [
    ...HARNESS_LIST,
    { id: 'p111', name: REVIEWER_NAME, state: 'blocked', waitingFor: 'permission prompt', pid: 4242 },
    { id: 'p222', name: WORKER_NAME, state: 'blocked', waitingFor: 'permission prompt', pid: 4243 },
  ]);
  const stalls = blockedParticipants(HOME, TASK, participants(), BLOCKED);
  assert.ok(
    stalls.length === 1 && stalls[0].address === WORKER && stalls[0].kind === 'permission',
    JSON.stringify(stalls),
  );

  const again = await withSession(OWNER, () => capture(() => dismiss(ROOT, { task: TASK, address: REVIEWER })));
  assert.ok(
    /already dismissed/.test(again) &&
      participants().find((p) => store.addressOf(p) === REVIEWER)?.metadata?.dismissed === mark,
    `${again.trim()} · ${participants().find((p) => store.addressOf(p) === REVIEWER)?.metadata?.dismissed}`,
  );
});

await test('Writing preserves dismissal until a new lift', () => {
  store.sendMessage(HOME, TASK, {
    from: 'orchestrator',
    to: REVIEWER,
    type: 'review',
    body: 'one more round on the same diff',
  });
  assert.equal(store.countInbox(HOME, TASK, REVIEWER), 1, String(store.countInbox(HOME, TASK, REVIEWER)));

  //
  store.upsertParticipant(
    HOME,
    TASK,
    store.participantRecord(REVIEWER, {
      harness: 'claude',
      name: REVIEWER_NAME,
      repoAbs: path.join(ROOT, 'klon'),
      started,
    }),
  );
  const relifted = seen();
  assert.ok(relifted.length === 2 && relifted.some((s) => s.address === REVIEWER), JSON.stringify(relifted));
});

await test('Reject foreign owner, absent address and orchestrator', async () => {
  const foreign = await withSession('sess-gost', () =>
    expectFail(() => dismiss(ROOT, { task: TASK, address: WORKER })),
  );
  assert.ok(
    foreign.failed &&
      /mailbox owner/.test(foreign.out) &&
      foreign.out.includes(OWNER) &&
      foreign.out.includes('sess-gost') &&
      /mailbox \{claim: true\}/.test(foreign.out),
    foreign.out,
  );
  assert.equal(
    participants().find((p) => store.addressOf(p) === WORKER)?.metadata?.dismissed,
    undefined,
    JSON.stringify(participants().find((p) => store.addressOf(p) === WORKER)),
  );

  const noAddr = await withSession(OWNER, () => expectFail(() => dismiss(ROOT, { task: TASK })));
  assert.ok(
    noAddr.failed && /name the participant address/.test(noAddr.out) && noAddr.out.includes(WORKER),
    noAddr.out,
  );

  const stranger = await withSession(OWNER, () =>
    expectFail(() => dismiss(ROOT, { task: TASK, address: 'worker:net-takogo' })),
  );
  assert.ok(
    stranger.failed && /has no participant/.test(stranger.out) && stranger.out.includes(REVIEWER),
    stranger.out,
  );

  const self = await withSession(OWNER, () => expectFail(() => dismiss(ROOT, { task: TASK, address: 'orchestrator' })));
  assert.ok(self.failed && /there are no reports about them/.test(self.out), self.out);
});

await test('Status distinguishes a dismissed reviewer from an active worker', async () => {
  await withSession(OWNER, () => capture(() => dismiss(ROOT, { task: TASK, address: REVIEWER })));
  const printed = await withSession(OWNER, () => captureSplit(() => status(ROOT, { task: TASK, sessions: OTHERS() })));
  const reviewerLine = printed.out.split('\n').find((l) => l.includes(REVIEWER)) ?? '';
  const workerStatusLine = printed.out.split('\n').find((l) => l.includes(WORKER)) ?? '';
  assert.match(reviewerLine, /DISMISSED FROM WATCH/, reviewerLine || printed.out.trim());
  assert.ok(!/DISMISSED FROM WATCH/.test(workerStatusLine), workerStatusLine || printed.out.trim());

  assert.equal(store.readTask(HOME, TASK).status, 'active', store.readTask(HOME, TASK).status);
});

await test('Reusing a live reviewer returns it to warden observation', async () => {
  const g = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };

  writeFileSync(path.join(ROOT, 'AGENTS.md'), 'workspace\n');
  writeHostConfig(ROOT);
  g(ROOT, 'init', '-b', 'main');
  const REPO = path.join(ROOT, 'repos', 'demo_team', 'orders-api');
  mkdirSync(REPO, { recursive: true });
  g(REPO, 'init', '-b', 'main');
  writeFileSync(path.join(REPO, 'a.txt'), 'v1\n');
  g(REPO, 'add', '.');
  g(REPO, 'commit', '-m', 'init', '-q');
  writeFileSync(path.join(REPO, 'a.txt'), 'v2\n');

  const REUSE_TASK = 'reuse-t20260830-160000';
  const REUSE_ADDR = 'reviewer:orders-api';
  const REUSE_SESSION = 'Review: re-review of the dismissed (0830-1600)';
  store.createTask(HOME, { id: REUSE_TASK, title: 're-review of the dismissed', owner: OWNER });
  store.upsertParticipant(
    HOME,
    REUSE_TASK,
    store.participantRecord(REUSE_ADDR, {
      harness: 'claude',
      repo: 'demo_team/orders-api',
      repoAbs: REPO,
      name: REUSE_SESSION,
      session: 'cafe12',
      started,
    }),
  );
  const LIVE = [{ id: 'cafe12', name: REUSE_SESSION, state: 'working', pid: process.pid }];
  const BIN = path.join(ROOT, 'bin');
  mkdirSync(BIN, { recursive: true });
  stubOutput(BIN, 'claude', JSON.stringify(LIVE));
  const PATH_WAS = process.env.PATH;
  process.env.PATH = `${BIN}${path.delimiter}${PATH_WAS}`;

  await withSession(OWNER, () => capture(() => dismiss(ROOT, { task: REUSE_TASK, address: REUSE_ADDR })));
  const dismissedBefore = () =>
    store.readTask(HOME, REUSE_TASK).participants.find((p) => store.addressOf(p) === REUSE_ADDR)?.metadata?.dismissed;
  assert.ok(
    typeof dismissedBefore() === 'string' &&
      blockedParticipants(
        HOME,
        REUSE_TASK,
        store.readTask(HOME, REUSE_TASK).participants,
        snapOf(store.readTask(HOME, REUSE_TASK).participants, []),
      ).length === 0,
    String(dismissedBefore()),
  );

  const { review } = await import(pathToFileURL(path.join(here, '..', 'lib', 'review.js')).href);
  const reviewOut = await withSession(OWNER, () => capture(() => review(ROOT, { target: REPO, task: REUSE_TASK })));
  process.env.PATH = PATH_WAS;
  assert.match(reviewOut, /already on the bus/, reviewOut.trim().split('\n').slice(-4).join(' | '));
  assert.equal(dismissedBefore(), undefined, JSON.stringify(store.readTask(HOME, REUSE_TASK).participants));
  assert.match(
    reviewOut,
    /was dismissed from watch — the new assignment put them back/,
    reviewOut.trim().split('\n').slice(-4).join(' | '),
  );
  const backUnderWatch = blockedParticipants(
    HOME,
    REUSE_TASK,
    store.readTask(HOME, REUSE_TASK).participants,
    snapOf(store.readTask(HOME, REUSE_TASK).participants, [
      { id: 'cafe12', name: REUSE_SESSION, state: 'blocked', waitingFor: 'permission prompt', pid: process.pid },
    ]),
  );
  assert.ok(
    backUnderWatch.length === 1 && backUnderWatch[0].address === REUSE_ADDR && backUnderWatch[0].kind === 'permission',
    JSON.stringify(backUnderWatch),
  );
});

await test('Only the task approver can dismiss on behalf of the owner', async () => {
  const ACCEPTED = 'dismiss-t20260917-100600';
  const APPROVER_SESSION = 'sess-priyomshchik-0917';
  store.createTask(HOME, {
    id: ACCEPTED,
    title: 'the approver dismisses a participant of an accepted piece',
    owner: OWNER,
  });
  store.upsertParticipant(
    HOME,
    ACCEPTED,
    store.participantRecord(WORKER, { harness: 'claude', name: `a2a-${ACCEPTED}-api`, started }),
  );
  store.upsertParticipant(
    HOME,
    ACCEPTED,
    store.participantRecord('approver:api', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'sess-approver-ref',
      sessionId: APPROVER_SESSION,
    }),
  );

  const byApprover = await withSession(APPROVER_SESSION, () =>
    capture(() => dismiss(ROOT, { task: ACCEPTED, address: WORKER })),
  );
  assert.match(byApprover, /dismissed from watch/, byApprover);
  assert.notEqual(
    store.participantOf(store.readTask(HOME, ACCEPTED), WORKER)?.metadata?.dismissed,
    undefined,
    JSON.stringify(store.participantOf(store.readTask(HOME, ACCEPTED), WORKER)),
  );

  const notApprover = await withSession('sess-gost-0917', () =>
    expectFail(() => dismiss(ROOT, { task: ACCEPTED, address: 'approver:api' })),
  );
  assert.ok(
    notApprover.failed && /is on record under/.test(notApprover.out) && notApprover.out.includes(APPROVER_SESSION),
    notApprover.out,
  );
});
