import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox, stubCommand, stubOutput, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';

const SB = makeSandbox('promptobus-sweep-');
const here = path.dirname(fileURLToPath(import.meta.url));
writeHostConfig(SB);
const HOME = path.join(SB, '.promptobus');

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const bus = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
const telemetry = await import(pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')).href);
const { childOf, keptBy, keptPaths, sweep } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'sweep.js')).href
);
const { createWorktree } = await import(pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href);
const { done } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);
const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);

const HOST = hostOf(SB);
const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

const OWNER = 'sess-orchestrator';
const APPROVER = 'sess-approver';
let SESSION = OWNER;

const REPO = path.join(SB, 'repo');
mkdirSync(REPO, { recursive: true });
git(REPO, 'init', '-q', '-b', 'master');
writeFileSync(path.join(REPO, 'f'), 'base\n');
git(REPO, 'add', '.');
git(REPO, 'commit', '-qm', 'base');

const generations = new Map();
function worktreeAt(name, branch) {
  const at = path.join(REPO, '.claude', 'worktrees', name);
  const made = createWorktree(REPO, at, branch, 'master');
  if (!made.created) throw new Error(`createWorktree failed: ${made.error}`);
  generations.set(at, { branch, generation: made.generation });
  return at;
}

const ACCEPTED = worktreeAt('accepted', 'worktree-promptobus-accepted');
writeFileSync(path.join(ACCEPTED, 'accepted.txt'), 'the accepted work\n');
git(ACCEPTED, 'add', '.');
git(ACCEPTED, 'commit', '-qm', 'the accepted work');
git(REPO, 'checkout', '-q', 'master');
writeFileSync(path.join(REPO, 'accepted.txt'), 'the accepted work\n');
git(REPO, 'add', 'accepted.txt');
git(REPO, 'commit', '-qm', 'squash of the accepted work');
const acceptedGitlinks = git(REPO, 'ls-tree', '-r', 'HEAD')
  .stdout.split('\n')
  .filter((line) => line.startsWith('160000 '));

await test('Content squash fixture carries no trailer', () => {
  assert.equal(acceptedGitlinks.length, 0, acceptedGitlinks.join(' | '));
});

const SQUASHED = worktreeAt('squashed', 'worktree-promptobus-squashed');
writeFileSync(path.join(SQUASHED, 'moved.txt'), 'the line as the worker wrote it\n');
git(SQUASHED, 'add', '.');
git(SQUASHED, 'commit', '-qm', 'the line as the worker wrote it');
writeFileSync(path.join(REPO, 'moved.txt'), 'the line as the worker wrote it\n');
git(REPO, 'add', 'moved.txt');
git(REPO, 'commit', '-qm', 'squash of the moved line');
writeFileSync(path.join(REPO, 'moved.txt'), 'and then the base moved over it\n');
git(REPO, 'add', 'moved.txt');
git(REPO, 'commit', '-qm', 'the base moves over the same lines');

const OPEN = worktreeAt('open', 'worktree-promptobus-open');
writeFileSync(path.join(OPEN, 'open.txt'), 'work nobody took\n');
git(OPEN, 'add', '.');
git(OPEN, 'commit', '-qm', 'work nobody took');

const NEIGHBOUR = worktreeAt('neighbour', 'worktree-promptobus-neighbour');
writeFileSync(path.join(NEIGHBOUR, 'neighbour.txt'), 'still working\n');
git(NEIGHBOUR, 'add', '.');
git(NEIGHBOUR, 'commit', '-qm', 'still working');

const VANISHED = worktreeAt('vanished', 'worktree-promptobus-vanished');
writeFileSync(path.join(VANISHED, 'vanished.txt'), 'a tree somebody deleted by hand\n');
git(VANISHED, 'add', '.');
git(VANISHED, 'commit', '-qm', 'a tree somebody deleted by hand');
rmSync(VANISHED, { recursive: true, force: true });

const TASK = 'sweep-t20260913-120000';
const ago = (min) => new Date(Date.now() - min * 60 * 1000).toISOString();
store.withIdentityEnvironment({ CLAUDE_CODE_SESSION_ID: OWNER }, () =>
  store.createTask(HOME, { id: TASK, title: 'cleaning up one accepted piece', owner: OWNER }),
);
store.bindSessionIdentity(() => ({ id: SESSION }));

const piece = (address, worktree) => {
  const info = generations.get(worktree);
  store.upsertParticipant(
    HOME,
    TASK,
    store.participantRecord(address, {
      harness: 'claude',
      mode: 'managed',
      sessionRef: `sess-${address.split(':')[1]}`,
      // A model per address: a telemetry row carries the role and the model, not the address.
      model: `claude-opus-${address.split(':')[1]}`,
      effort: 'high',
      started: ago(120),
      repoAbs: REPO,
      worktree,
      branch: info.branch,
      worktreeGeneration: info.generation,
      routing: { strategy: 'balanced', role: 'worker', tupleId: 'claude.opus.high', windows: [] },
    }),
  );
  store.recordWorktreeGeneration(HOME, TASK, address, info.generation);
};

piece('worker:accepted', ACCEPTED);
piece('worker:squashed', SQUASHED);
piece('worker:open', OPEN);
piece('worker:neighbour', NEIGHBOUR);
piece('worker:vanished', VANISHED);
piece('worker:live', worktreeAt('live', 'worktree-promptobus-live'));
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('approver:accepted', {
    harness: 'claude',
    mode: 'managed',
    sessionRef: 'sess-approver-ref',
    sessionId: APPROVER,
  }),
);

const say = (from, to, type, body, artifactPath) =>
  store.sendMessage(HOME, TASK, {
    from,
    to,
    type,
    body,
    ...(artifactPath ? { artifactPath } : {}),
  });
say('worker:accepted', 'orchestrator', 'status', 'took the assignment');
say('worker:neighbour', 'orchestrator', 'status', 'took it too');
say('orchestrator', 'worker:accepted', 'review', 'a round of notes');
say('orchestrator', 'worker:neighbour', 'review', 'a round of notes for you too');

const drop = path.join(SB, 'drop');
mkdirSync(drop, { recursive: true });
const file = (name, body) => {
  const at = path.join(drop, name);
  writeFileSync(at, body);
  return at;
};
const SHARED = 'the very same bytes\n';
const gateRecord = (by) =>
  `${JSON.stringify({
    schemaVersion: 1,
    records: [{ command: 'npm test', exit: 0, tree: 'a'.repeat(40), dirty: false, at: '2026-09-13T12:00:00.000Z', by }],
  })}\n`;
say(
  'worker:accepted',
  'orchestrator',
  'artifact',
  'my gates',
  file('gates-accepted.json', gateRecord('worker:accepted')),
);
say('worker:accepted', 'orchestrator', 'artifact', 'only this sender', file('retired.txt', 'unshared payload\n'));
say('worker:accepted', 'orchestrator', 'artifact', 'shared', file('shared.txt', SHARED));
say(
  'worker:neighbour',
  'orchestrator',
  'artifact',
  'the neighbour’s gates',
  file('gates-neighbour.json', gateRecord('worker:neighbour')),
);
say('worker:neighbour', 'orchestrator', 'artifact', 'shared', file('shared.txt', SHARED));
say('worker:open', 'orchestrator', 'artifact', 'unclosed', file('open-patch.diff', 'diff of work nobody took\n'));
say(
  'worker:vanished',
  'orchestrator',
  'artifact',
  'vanished',
  file('vanished-patch.diff', 'diff of a tree that went\n'),
);

const workersDir = store.workersDir(HOME, TASK);
mkdirSync(workersDir, { recursive: true });
const secretsOf = (address) => {
  const mcp = store.participantMcpPath(HOME, TASK, address);
  const settings = store.participantSettingsPath(HOME, TASK, address);
  const session = store.participantSessionPath(HOME, TASK, address);
  const stand = path.join(workersDir, `${store.participantFileStem(address)}.codex-sandbox`);
  writeFileSync(mcp, '{"mcpServers":{}}\n');
  writeFileSync(settings, '{"hooks":{}}\n');
  writeFileSync(session, '{"sessionId":null}\n');
  mkdirSync(stand, { recursive: true });
  writeFileSync(path.join(stand, 'AGENTS.md'), 'stand\n');
  store.writeWake(HOME, TASK, address, { socket: `/tmp/${address}.sock`, token: 'secret' });
  return { mcp, settings, session, stand, wake: store.wakeFile(HOME, TASK, address) };
};
const acceptedSecrets = secretsOf('worker:accepted');
const neighbourSecrets = secretsOf('worker:neighbour');
const openSecrets = secretsOf('worker:open');
const vanishedSecrets = secretsOf('worker:vanished');

store.writeHealth(HOME, TASK, {
  'worker:accepted': { since: ago(100), knockedAt: ago(99), deliveredAt: ago(98) },
  'worker:neighbour': { since: ago(100), knockedAt: ago(99), deliveredAt: ago(98) },
});
store.logWarden(HOME, TASK, 'notification worker:accepted: unread 1');
store.logWarden(HOME, TASK, 'delivered worker:accepted: unread 0');
store.logWarden(HOME, TASK, 'notification worker:neighbour: unread 1');
writeFileSync(
  store.stallsFile(HOME, TASK),
  `${JSON.stringify({ 'worker:open': { reason: 'silence', at: ago(10) } })}\n`,
);
for (const address of ['worker:accepted', 'worker:neighbour']) {
  const at = telemetry.throughputSidecarFile(HOME, TASK, address);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(
    at,
    `${JSON.stringify({ outputTokens: 300, generationDurationSec: 6 })}\n` +
      `${JSON.stringify({ outputTokens: 120, generationDurationSec: 3 })}\n`,
  );
}

const live = new Set(['sess-live']);
let onInspect = null;
function fakeRegistry() {
  const swept = [];
  const driver = {
    id: 'claude',
    capabilities: {
      spawn: true,
      attach: false,
      activation: 'push',
      inspect: true,
      stop: true,
      denyTools: true,
      systemPrompt: true,
      sessionList: true,
      enter: true,
    },
    phrases: {
      sessions: 'claude agents',
      unreadable: 'unreadable',
      enter: (id) => `enter ${id}`,
      stop: (id) => `stop ${id}`,
      logs: (id) => `logs ${id}`,
    },
    // The hook fires AFTER the verdict is built: it stands for what a neighbour does
    // between this read and the next, not for what was true when the read began.
    inspect: (ref) => {
      const view = live.has(ref)
        ? { state: 'alive', busy: false, stall: null, id: ref, note: 'idle' }
        : { state: 'gone', busy: false, stall: null, id: null, note: null };
      onInspect?.(ref);
      return view;
    },
    stop: () => ({ ok: true, stopped: true, note: 'closed' }),
    sweepParticipant: (p, taskId) => {
      swept.push(`${p?.metadata?.address}@${taskId}`);
    },
  };
  return { registry: bus.createRegistry({ drivers: { claude: driver } }), swept };
}
const stand = fakeRegistry();
const run = (address) => capture(async () => sweep(HOST, { task: TASK, address }, { registry: stand.registry }));
const refuse = (address, task = TASK) =>
  expectFail(async () => sweep(HOST, { task, address }, { registry: stand.registry }));

const inodeOf = (p) => {
  const s = statSync(p);
  return `${s.dev}:${s.ino}`;
};
const artifactRecords = () =>
  readdirSync(store.artifactsDir(HOME, TASK))
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(readFileSync(path.join(store.artifactsDir(HOME, TASK), n), 'utf8')));
const blobOf = (filename) =>
  path.join(store.blobsDir(HOME, TASK), artifactRecords().find((a) => a.filename === filename).sha256);
const linksOf = (blob) =>
  readdirSync(store.filesDir(HOME, TASK))
    .map((n) => path.join(store.filesDir(HOME, TASK), n))
    .filter((at) => inodeOf(at) === inodeOf(blob));

await test('Artifact file and blob share an inode', () => {
  assert.ok(
    linksOf(blobOf('gates-accepted.json')).length === 1 &&
      path.basename(linksOf(blobOf('gates-accepted.json'))[0]) === 'gates-accepted.json',
    linksOf(blobOf('gates-accepted.json')).join(', '),
  );
});

const sharedRecords = () => artifactRecords().filter((a) => a.filename.startsWith('shared'));
const acceptedBlob = blobOf('gates-accepted.json');
const retiredBlob = blobOf('retired.txt');
const neighbourBlob = blobOf('gates-neighbour.json');
const sharedBlob = path.join(store.blobsDir(HOME, TASK), sharedRecords()[0].sha256);
const openBlob = blobOf('open-patch.diff');
const vanishedBlob = blobOf('vanished-patch.diff');

await test('Sending identical bytes retains distinct records', () => {
  assert.ok(
    sharedRecords().length === 2 && new Set(sharedRecords().map((a) => a.sha256)).size === 1,
    JSON.stringify(artifactRecords().map((a) => `${a.filename}:${a.sha256.slice(0, 8)}`)),
  );
  assert.equal(
    sharedRecords()
      .map((a) => a.filename)
      .sort()
      .join(', '),
    'shared-2.txt, shared.txt',
    sharedRecords()
      .map((a) => a.filename)
      .join(', '),
  );
});

const countLines = (at) => readFileSync(at, 'utf8').split('\n').filter(Boolean).length;
const messagesBefore = readdirSync(store.messagesDir(HOME, TASK)).length;
const wardenLinesBefore = countLines(store.wardenLogFile(HOME, TASK));
const throughputBefore = countLines(telemetry.throughputSidecarFile(HOME, TASK, 'worker:accepted'));
const neighbourInboxBefore = readdirSync(store.inboxDir(HOME, TASK, 'worker:neighbour')).length;

await test('Only a task owner or approver can sweep', async () => {
  SESSION = null;
  const noIdentity = await refuse('worker:accepted');
  assert.ok(
    noIdentity.failed && /no session identity/.test(noIdentity.out) && existsSync(ACCEPTED),
    noIdentity.out.trim(),
  );

  SESSION = 'sess-passer-by';
  const stranger = await refuse('worker:accepted');
  assert.ok(
    stranger.failed && /proven rather than assumed/.test(stranger.out) && existsSync(ACCEPTED),
    stranger.out.trim(),
  );
  assert.ok(!/task is yours/.test(noIdentity.out) && /names them/.test(noIdentity.out), noIdentity.out.trim());

  SESSION = 'sess-accepted';
  const byWorker = await refuse('worker:neighbour');
  assert.ok(byWorker.failed && existsSync(NEIGHBOUR), byWorker.out.trim());
});
SESSION = OWNER;

await test('Refuse live sessions, orchestrator and unknown address', async () => {
  const liveOut = await refuse('worker:live');
  assert.ok(
    liveOut.failed && /still alive/.test(liveOut.out) && existsSync(path.join(REPO, '.claude', 'worktrees', 'live')),
    liveOut.out.trim(),
  );
  assert.ok(/promptobus stop worker:live/.test(liveOut.out), liveOut.out.trim());

  const orchOut = await refuse('orchestrator');
  assert.ok(orchOut.failed && /done/.test(orchOut.out), orchOut.out.trim());

  const strangerAddress = await refuse('worker:nobody');
  assert.ok(strangerAddress.failed && /worker:accepted/.test(strangerAddress.out), strangerAddress.out.trim());
});

await test('Closed task cannot be swept', async () => {
  const CLOSED = 'sweep-closed-t20260913-120100';
  store.createTask(HOME, { id: CLOSED, title: 'closed task', owner: OWNER });
  store.upsertParticipant(
    HOME,
    CLOSED,
    store.participantRecord('worker:gone', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'sess-gone',
      repoAbs: REPO,
      worktree: NEIGHBOUR,
    }),
  );
  store.closeTask(HOME, CLOSED);
  const closedOut = await refuse('worker:gone', CLOSED);
  assert.ok(closedOut.failed && /is closed/.test(closedOut.out) && existsSync(NEIGHBOUR), closedOut.out.trim());
});

await test('Corrupt artifact paths fail before removal', async () => {
  const evil = path.join(store.artifactsDir(HOME, TASK), '20260913T120000000-0001-aaaaaa.json');
  writeFileSync(
    evil,
    `${JSON.stringify({
      schemaVersion: 1,
      id: '20260913T120000000-0001-aaaaaa',
      sha256: '../../../../task.json',
      filename: 'x.json',
      size: 1,
      blob: 'blobs/../../task.json',
    })}\n`,
  );
  const evilOut = await refuse('worker:accepted');
  assert.ok(
    evilOut.failed && /cannot read/.test(evilOut.out) && existsSync(ACCEPTED) && existsSync(store.taskFile(HOME, TASK)),
    evilOut.out.trim(),
  );
  assert.ok(/aaaaaa/.test(evilOut.out), evilOut.out.trim());
  rmSync(evil, { force: true });
  assert.ok(
    childOf('/a/b', '../../etc/passwd') === null &&
      childOf('/a/b', 'sub/dir') === null &&
      childOf('/a/b', '') === null &&
      childOf('/a/b', 'blob') === path.join('/a/b', 'blob'),
    `${childOf('/a/b', '../../etc/passwd')} · ${childOf('/a/b', 'blob')}`,
  );
});

await test('Revalidate relift and revival under lock', async () => {
  let inspects = 0;
  const onFirstInspect = (fn) => {
    inspects = 0;
    onInspect = () => {
      inspects += 1;
      if (inspects === 1) fn();
    };
  };

  onFirstInspect(() => {
    const meta = JSON.parse(readFileSync(store.taskFile(HOME, TASK), 'utf8'));
    const p = meta.participants.find((x) => x.metadata?.address === 'worker:accepted');
    p.sessionRef = 'sess-accepted-again';
    p.metadata.started = new Date().toISOString();
    writeFileSync(store.taskFile(HOME, TASK), `${JSON.stringify(meta, null, 2)}\n`);
  });
  const relifted = await refuse('worker:accepted');
  onInspect = null;
  assert.ok(
    relifted.failed &&
      /lifted again/.test(relifted.out) &&
      existsSync(ACCEPTED) &&
      existsSync(path.join(store.filesDir(HOME, TASK), 'gates-accepted.json')),
    relifted.out.trim(),
  );
  piece('worker:accepted', ACCEPTED);

  onFirstInspect(() => {
    live.add('sess-accepted');
  });
  const revived = await refuse('worker:accepted');
  onInspect = null;
  live.delete('sess-accepted');
  assert.ok(
    revived.failed &&
      /has a session again/.test(revived.out) &&
      existsSync(ACCEPTED) &&
      existsSync(path.join(store.filesDir(HOME, TASK), 'gates-accepted.json')),
    revived.out.trim(),
  );
});

await test('Unmerged piece loses secrets but retains work', async () => {
  assert.ok(
    [openSecrets.mcp, openSecrets.settings, openSecrets.wake, openSecrets.stand].every(existsSync),
    [openSecrets.mcp, openSecrets.settings, openSecrets.wake, openSecrets.stand]
      .filter((at) => !existsSync(at))
      .join(', '),
  );
  const openOut = await run('worker:open');
  assert.ok(existsSync(OPEN) && /left in place/.test(openOut) && /not merged/.test(openOut), openOut.trim());
  assert.equal(
    git(REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-open').status,
    0,
    'its branch stays too — git still knows it',
  );
  assert.ok(
    existsSync(openBlob) && existsSync(path.join(store.filesDir(HOME, TASK), 'open-patch.diff')),
    `${existsSync(openBlob)} · ${existsSync(path.join(store.filesDir(HOME, TASK), 'open-patch.diff'))}`,
  );
  assert.ok(
    ![openSecrets.mcp, openSecrets.settings, openSecrets.wake, openSecrets.stand].some(existsSync),
    [openSecrets.mcp, openSecrets.settings, openSecrets.wake, openSecrets.stand].filter(existsSync).join(', '),
  );
});

await test('Missing tree cannot prove integration', async () => {
  const vanishedOut = await run('worker:vanished');
  assert.ok(
    /is not on disk/.test(vanishedOut) &&
      existsSync(vanishedBlob) &&
      existsSync(path.join(store.filesDir(HOME, TASK), 'vanished-patch.diff')),
    vanishedOut.trim(),
  );
  assert.equal(
    git(REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-vanished').status,
    0,
    'its branch stays — neither measurement could run on a tree that is not there',
  );
  assert.ok(
    !existsSync(vanishedSecrets.mcp) && stand.swept.includes(`worker:vanished@${TASK}`),
    `${existsSync(vanishedSecrets.mcp)} · ${stand.swept.join(', ')}`,
  );
});

await test('Accepted squash removes only owned unshared artifacts', async () => {
  const inflight = path.join(store.filesDir(HOME, TASK), 'in-flight.json');
  linkSync(acceptedBlob, inflight);

  const out = await run('worker:accepted');
  assert.ok(!existsSync(ACCEPTED) && /merged as a squash/.test(out) && /would add nothing/.test(out), out.trim());
  assert.match(out, /are not in master/, out.trim());
  assert.notEqual(
    git(REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-accepted').status,
    0,
    'its branch is gone — a proven squash is force-deleted, ancestry cannot confirm it',
  );
  assert.ok(
    existsSync(path.join(store.filesDir(HOME, TASK), 'gates-accepted.json')) &&
      artifactRecords().some((a) => a.filename === 'gates-accepted.json') &&
      !/artifacts of /.test(out),
    readdirSync(store.filesDir(HOME, TASK)).join(', '),
  );
  assert.ok(
    existsSync(retiredBlob) &&
      existsSync(path.join(store.filesDir(HOME, TASK), 'retired.txt')) &&
      artifactRecords().some((a) => a.filename === 'retired.txt'),
    'an unreferenced blob stays through the sweep — retention is not this command',
  );
  assert.ok(existsSync(acceptedBlob) && !/the payload is still named/.test(out), out.trim());
  rmSync(inflight, { force: true });
  assert.ok(
    existsSync(sharedBlob) && sharedRecords().length === 2,
    `${existsSync(sharedBlob)} · ${sharedRecords()
      .map((a) => a.filename)
      .join(', ')}`,
  );
  assert.ok(
    existsSync(path.join(store.filesDir(HOME, TASK), 'shared.txt')) &&
      existsSync(path.join(store.filesDir(HOME, TASK), 'shared-2.txt')),
    readdirSync(store.filesDir(HOME, TASK)).join(', '),
  );
  assert.ok(
    ![acceptedSecrets.mcp, acceptedSecrets.settings, acceptedSecrets.wake, acceptedSecrets.stand].some(existsSync),
    [acceptedSecrets.mcp, acceptedSecrets.settings, acceptedSecrets.wake, acceptedSecrets.stand]
      .filter(existsSync)
      .join(', '),
  );
  assert.ok(!existsSync(acceptedSecrets.session), acceptedSecrets.session);
});

await test('Approver can sweep a patch already in a moved base', async () => {
  SESSION = APPROVER;
  const squashedOut = await run('worker:squashed');
  SESSION = OWNER;
  assert.ok(!existsSync(SQUASHED), squashedOut.trim());
  assert.match(squashedOut, /patch-id/, squashedOut.trim());
  assert.notEqual(
    git(REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-squashed').status,
    0,
    'and its branch goes with it',
  );
});

await test('Host binary identity distinguishes missing, garbled and absent sessions', async () => {
  const OFFPATH = 'sweep-offpath-t20260924-090000';
  store.createTask(HOME, { id: OFFPATH, title: 'claude outside the lifted session PATH', owner: OWNER });
  const OFF_TREE = worktreeAt('offpath', 'worktree-promptobus-offpath');
  writeFileSync(path.join(OFF_TREE, 'offpath.txt'), 'swept from a lifted session\n');
  git(OFF_TREE, 'add', '.');
  git(OFF_TREE, 'commit', '-qm', 'swept from a lifted session');
  writeFileSync(path.join(REPO, 'offpath.txt'), 'swept from a lifted session\n');
  git(REPO, 'add', 'offpath.txt');
  git(REPO, 'commit', '-qm', 'squash of the off-PATH piece');
  store.upsertParticipant(
    HOME,
    OFFPATH,
    store.participantRecord('worker:offpath', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'sess-offpath',
      started: ago(60),
      repoAbs: REPO,
      worktree: OFF_TREE,
      branch: 'worktree-promptobus-offpath',
      worktreeGeneration: generations.get(OFF_TREE).generation,
    }),
  );
  store.recordWorktreeGeneration(HOME, OFFPATH, 'worker:offpath', generations.get(OFF_TREE).generation);
  store.upsertParticipant(
    HOME,
    OFFPATH,
    store.participantRecord('worker:noref', { harness: 'claude', mode: 'managed' }),
  );

  const CLAUDE_CALLS = path.join(SB, 'claude-calls.log');
  const HIDDEN = path.join(SB, 'hidden-bin');
  stubCommand(
    HIDDEN,
    'claude',
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(CLAUDE_CALLS)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[2] === 'agents') process.stdout.write('[]');
else process.exit(2);`,
  );
  const GARBLED = path.join(SB, 'garbled-bin');
  stubOutput(GARBLED, 'claude', 'not a list');
  const NOT_FOUND = { ok: false, reason: 'claude (Claude Code): not found in PATH or in ~/.local/bin' };

  const moduleUrl = (...at) => JSON.stringify(pathToFileURL(path.join(here, '..', ...at)).href);
  function sweepWithHost(said) {
    const script = `
    const store = await import(${moduleUrl('lib', 'store.js')});
    const { createStandaloneHost } = await import(${moduleUrl('dist', 'host-index.js')});
    const { sweep } = await import(${moduleUrl('lib', 'sweep.js')});
    store.bindSessionIdentity(() => ({ id: ${JSON.stringify(OWNER)} }));
    const said = JSON.parse(process.env.STAND_TOOL_BIN);
    const base = createStandaloneHost({ cwd: ${JSON.stringify(SB)} });
    const host = said ? { ...base, resolveToolBin: () => said } : base;
    process.exitCode = await sweep(host, { task: ${JSON.stringify(OFFPATH)}, address: 'worker:offpath' });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, STAND_TOOL_BIN: JSON.stringify(said) },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  const notFound = sweepWithHost(NOT_FOUND);
  assert.ok(
    notFound.code === 1 &&
      /the harness binary was not found: claude \(Claude Code\): not found in PATH or in ~\/\.local\/bin/.test(
        notFound.out,
      ) &&
      !/session is unknown/.test(notFound.out),
    notFound.out.trim(),
  );
  assert.ok(existsSync(OFF_TREE), notFound.out.trim());

  const bare = sweepWithHost(null);
  assert.ok(
    bare.code === 1 &&
      /the harness binary was not found: looked for claude on this process's PATH/.test(bare.out) &&
      existsSync(OFF_TREE),
    bare.out.trim(),
  );

  const garbled = sweepWithHost({ ok: true, bin: path.join(GARBLED, 'claude') });
  assert.ok(
    garbled.code === 1 &&
      /its harness registry could not be read: claude agents --json is unreadable/.test(garbled.out) &&
      !/was not found/.test(garbled.out) &&
      existsSync(OFF_TREE),
    garbled.out.trim(),
  );

  const noRef = await refuse('worker:noref', OFFPATH);
  assert.ok(
    noRef.failed &&
      /its record carries no session reference/.test(noRef.out) &&
      /Repeating will not help/.test(noRef.out) &&
      !/Repeat it once/.test(noRef.out),
    noRef.out.trim(),
  );

  const lifted = sweepWithHost({ ok: true, bin: path.join(HIDDEN, 'claude') });
  assert.ok(lifted.code === 0 && !existsSync(OFF_TREE), lifted.out.trim());
  assert.ok(
    existsSync(CLAUDE_CALLS) && /^agents --json$/m.test(readFileSync(CLAUDE_CALLS, 'utf8')),
    existsSync(CLAUDE_CALLS) ? readFileSync(CLAUDE_CALLS, 'utf8') : '(no calls)',
  );
});

await test('Neighbor worktree and mailbox survive', () => {
  const after = store.readTask(HOME, TASK);
  assert.ok(
    after.status === 'active' &&
      store.addressesOf(after).includes('worker:accepted') &&
      store.addressesOf(after).includes('worker:neighbour'),
    JSON.stringify({ status: after.status, addresses: store.addressesOf(after) }),
  );
  assert.ok(
    existsSync(NEIGHBOUR) &&
      git(REPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-neighbour').status === 0 &&
      existsSync(neighbourBlob),
    `${existsSync(NEIGHBOUR)} · ${existsSync(neighbourBlob)}`,
  );
  assert.ok(
    [neighbourSecrets.mcp, neighbourSecrets.settings, neighbourSecrets.wake, neighbourSecrets.stand].every(existsSync),
    [neighbourSecrets.mcp, neighbourSecrets.settings, neighbourSecrets.wake, neighbourSecrets.stand]
      .filter((at) => !existsSync(at))
      .join(', '),
  );
  assert.equal(
    readdirSync(store.inboxDir(HOME, TASK, 'worker:neighbour')).length,
    neighbourInboxBefore,
    `${readdirSync(store.inboxDir(HOME, TASK, 'worker:neighbour')).length} of ${neighbourInboxBefore}`,
  );
});

await test('Journal and telemetry inputs survive', () => {
  assert.equal(
    readdirSync(store.messagesDir(HOME, TASK)).length,
    messagesBefore,
    `${readdirSync(store.messagesDir(HOME, TASK)).length} of ${messagesBefore}`,
  );
  assert.ok(
    [store.healthFile(HOME, TASK), store.wardenLogFile(HOME, TASK), store.stallsFile(HOME, TASK)].every(existsSync),
    [store.healthFile(HOME, TASK), store.wardenLogFile(HOME, TASK), store.stallsFile(HOME, TASK)]
      .filter((at) => !existsSync(at))
      .join(', '),
  );
  assert.equal(
    countLines(store.wardenLogFile(HOME, TASK)),
    wardenLinesBefore,
    `${countLines(store.wardenLogFile(HOME, TASK))} of ${wardenLinesBefore}`,
  );
  assert.equal(
    countLines(telemetry.throughputSidecarFile(HOME, TASK, 'worker:accepted')),
    throughputBefore,
    `${countLines(telemetry.throughputSidecarFile(HOME, TASK, 'worker:accepted'))} of ${throughputBefore}`,
  );
});

await test('Removal guard protects the keep list', () => {
  const kept = keptPaths(HOME, TASK);
  assert.ok(
    [
      store.healthFile(HOME, TASK),
      store.wardenLogFile(HOME, TASK),
      store.stallsFile(HOME, TASK),
      store.messagesDir(HOME, TASK),
      path.join(store.taskDir(HOME, TASK), 'waits'),
      path.join(store.taskDir(HOME, TASK), 'inbox'),
      path.join(store.taskDir(HOME, TASK), 'history'),
      store.taskFile(HOME, TASK),
    ].every((at) => kept.includes(at)),
    kept.join(', '),
  );
  assert.ok(
    [
      path.join(store.messagesDir(HOME, TASK), 'x.json'),
      path.join(store.taskDir(HOME, TASK), 'inbox', 'worker-neighbour', 'x.json'),
      path.join(store.taskDir(HOME, TASK), 'waits', 'worker-accepted.throughput.jsonl'),
      store.healthFile(HOME, TASK),
      store.wardenLogFile(HOME, TASK),
      store.stallsFile(HOME, TASK),
      store.taskFile(HOME, TASK),
    ].every((at) => keptBy(at, kept)),
    '',
  );
  assert.ok(
    ![
      path.join(store.blobsDir(HOME, TASK), 'deadbeef'),
      path.join(store.filesDir(HOME, TASK), 'gates-neighbour.json'),
      store.participantMcpPath(HOME, TASK, 'worker:neighbour'),
      NEIGHBOUR,
    ].some((at) => keptBy(at, kept)),
    '',
  );
});

await test('Closing after sweep records throughput, latency and counts', async () => {
  const TELEMETRY = telemetry.telemetryFileOf(HOST);
  rmSync(TELEMETRY, { force: true });
  const noSessions = () => ({});
  await capture(async () => done(SB, { task: TASK, snapshot: noSessions }));
  const rows = readFileSync(TELEMETRY, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const swept = rows.find((r) => r.model === 'claude-opus-accepted');
  assert.ok(
    rows.filter((r) => r.role === 'worker').length === 6 && rows.length === 7,
    `${rows.length}: ${rows.map((r) => r.model).join(', ')}`,
  );
  assert.ok(
    rows.some(
      (r) =>
        r.role === 'orchestrator' &&
        r.harness === 'claude' &&
        r.model === null &&
        r.tokens?.input === null &&
        r.tokens?.reason === 'session_log_unavailable',
    ),
    JSON.stringify(rows.find((r) => r.role === 'orchestrator')),
  );
  assert.ok(
    !!swept && swept.role === 'worker' && swept.tuple === 'claude.opus.high',
    JSON.stringify(swept ?? null).slice(0, 200),
  );
  assert.ok(
    Number.isFinite(swept?.throughput?.outputTokens) && swept.throughput.outputTokens === 420,
    JSON.stringify(swept?.throughput ?? null),
  );
  assert.ok(
    swept?.deliverySamples > 0 && Number.isFinite(swept.deliveryLatencySec),
    JSON.stringify({ deliverySamples: swept?.deliverySamples, deliveryLatencySec: swept?.deliveryLatencySec }),
  );
  assert.ok(
    swept?.turns > 0 || swept?.reviewRounds > 0,
    JSON.stringify({ turns: swept?.turns, reviewRounds: swept?.reviewRounds }),
  );
});

await test('Named conflict resolution retires the accepted tree and branch', async () => {
  const TREPO = path.join(SB, 'trailer-repo');
  mkdirSync(TREPO, { recursive: true });
  git(TREPO, 'init', '-q', '-b', 'master');
  writeFileSync(path.join(TREPO, 'named.txt'), 'the shared line\n');
  git(TREPO, 'add', 'named.txt');
  git(TREPO, 'commit', '-qm', 'base');
  const NAMED = path.join(TREPO, '.claude', 'worktrees', 'named');
  const namedMade = createWorktree(TREPO, NAMED, 'worktree-promptobus-named', 'master');
  if (!namedMade.created) throw new Error(`createWorktree failed: ${namedMade.error}`);
  writeFileSync(path.join(NAMED, 'named.txt'), 'the line as the worker wrote it\n');
  git(NAMED, 'add', 'named.txt');
  git(NAMED, 'commit', '-qm', 'the line as the worker wrote it');
  writeFileSync(path.join(TREPO, 'named.txt'), 'the line as the base wrote it\n');
  git(TREPO, 'add', 'named.txt');
  git(TREPO, 'commit', '-qm', 'the base writes the same line');
  const namedHead = git(NAMED, 'rev-parse', 'HEAD').stdout.trim();
  const namedMerge = git(TREPO, 'merge', '-q', '--squash', 'worktree-promptobus-named');
  writeFileSync(path.join(TREPO, 'named.txt'), 'the line as the base wrote it\nthe line as the worker wrote it\n');
  git(TREPO, 'add', 'named.txt');
  git(TREPO, 'commit', '-qm', 'PB-1: closed — the named piece', '--trailer', `Squash-of: ${namedHead}`);
  const namedAcceptance = git(TREPO, 'log', '-1', '--format=%h').stdout.trim();
  const TRAILER_TASK = 'sweep-trailer-t20260926-180000';
  store.createTask(HOME, { id: TRAILER_TASK, title: 'a squash edited at the merge', owner: OWNER });
  store.upsertParticipant(
    HOME,
    TRAILER_TASK,
    store.participantRecord('worker:named', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'sess-named',
      repoAbs: TREPO,
      worktree: NAMED,
      branch: 'worktree-promptobus-named',
      worktreeGeneration: namedMade.generation,
    }),
  );
  store.recordWorktreeGeneration(HOME, TRAILER_TASK, 'worker:named', namedMade.generation);
  assert.ok(namedMerge.status !== 0 && existsSync(NAMED), namedMerge.stderr.trim());
  const namedOut = await capture(async () =>
    sweep(HOST, { task: TRAILER_TASK, address: 'worker:named' }, { registry: stand.registry }),
  );
  assert.ok(
    !existsSync(NAMED) &&
      namedOut.includes(
        `worktree ${NAMED} removed (branch worktree-promptobus-named is merged ` +
          `as a squash — named by the acceptance commit ${namedAcceptance} (Squash-of)), branch worktree-promptobus-named deleted`,
      ),
    namedOut.trim(),
  );
  assert.notEqual(
    git(TREPO, 'rev-parse', '--verify', '--quiet', 'worktree-promptobus-named').status,
    0,
    'and its branch goes with it',
  );
});
