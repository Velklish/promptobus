import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { makeSandbox, snapshotOfList, writeHostConfig } from './sandbox.mjs';
import { capture, captureSplit } from './console.mjs';

const SB = makeSandbox('promptobus-promptobus-done-');
const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(SB, '.promptobus');

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { stopManaged } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);
const { createWorktree } = await import(pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href);
const bus = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);

process.env.CLAUDE_CODE_SESSION_ID = 'sess-done-stand';

const LIVE = ['sess-worker', 'sess-reviewer', 'sess-attached'];

//: it shows that the driver assembled the line, not cleanup itself.
function fakeRegistry(reply = () => ({ ok: true, stopped: true, note: 'closed' }), sessions = 'claude agents') {
  const calls = [];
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
      sessions,
      unreadable: 'the registry could not be parsed',
      enter: (id) => `enter ${id}`,
      stop: (id) => `stop ${id}`,
      logs: (id) => `logs ${id}`,
    },
    inspect: (ref) =>
      LIVE.includes(ref)
        ? { state: 'alive', busy: false, stall: null, id: ref, note: 'idle' }
        : { state: 'gone', busy: false, stall: null, id: null, note: null },
    stop: (ref) => {
      calls.push(ref);
      return reply(ref);
    },
  };
  return { registry: bus.createRegistry({ drivers: { claude: driver } }), calls };
}

const TASK = 'done-t20260901-230000';
store.createTask(HOME, { id: TASK, title: 'cleanup stops the sessions', owner: null });
store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api', { harness: 'claude', name: 'sess-worker' }));
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('reviewer:api', { harness: 'claude', mode: 'managed', sessionRef: 'sess-reviewer' }),
);
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('worker:svoy', { harness: 'claude', mode: 'attached', sessionRef: 'sess-attached' }),
);

await test('Stop targets live managed participants only', async () => {
  const { registry, calls } = fakeRegistry();
  const out = await capture(async () => stopManaged(HOME, TASK, { registry }));

  assert.deepEqual(calls.sort(), ['sess-reviewer', 'sess-worker']);
  assert.match(out, /worker:api/);
  assert.match(out, /reviewer:api/);
});

for (const [route, note] of [
  [undefined, 'claude stop w1 exited with code 1'],
  ["stand-in harness's registry", 'stand-in stop refused'],
]) {
  await test(`Continue after refusal and show ${route ?? 'claude agents'}`, async () => {
    const { registry, calls } = fakeRegistry(
      (ref) =>
        ref === 'sess-worker' ? { ok: false, stopped: false, note } : { ok: true, stopped: true, note: 'closed' },
      route,
    );
    const out = await capture(() => stopManaged(HOME, TASK, { registry }));
    assert.deepEqual(calls.sort(), ['sess-reviewer', 'sess-worker']);
    assert.match(out, /could not close/);
    assert.equal(out.includes('claude agents'), !route, out);
    if (route) assert.ok(out.includes(route), out);
  });
}

await test('Unconfirmed Stop is counted separately and preserves worktrees', async () => {
  const unsure = fakeRegistry(() => ({
    ok: true,
    stopped: false,
    attempted: true,
    note: 'the stand-in stop did not confirm that the record disappeared',
  }));
  const unsureOut = await capture(async () => stopManaged(HOME, TASK, { registry: unsure.registry }));
  assert.ok(
    /stop of the session of participant worker:api was not confirmed/.test(unsureOut) &&
      !/no need to stop/.test(unsureOut),
    unsureOut.trim(),
  );
  assert.match(unsureOut, /worktree will stay in place/, unsureOut.trim());
  const unsureCount = await stopManaged(HOME, TASK, {
    registry: fakeRegistry(() => ({
      ok: true,
      stopped: false,
      attempted: true,
      note: 'the stand-in stop did not confirm that the record disappeared',
    })).registry,
  });
  assert.ok(
    unsureCount.unconfirmed === 2 && unsureCount.stopped === 0 && unsureCount.idle === 0 && unsureCount.failed === 0,
    JSON.stringify(unsureCount),
  );
});

await test('Dead session never reaches Stop', async () => {
  const DEAD = 'done-dead-t20260901-230100';
  store.createTask(HOME, { id: DEAD, title: 'dead sessions', owner: null });
  store.upsertParticipant(
    HOME,
    DEAD,
    store.participantRecord('worker:mertvyy', { harness: 'claude', mode: 'managed', sessionRef: 'sess-net-takoy' }),
  );
  const dead = fakeRegistry();
  const deadOut = await capture(async () => stopManaged(HOME, DEAD, { registry: dead.registry }));
  assert.ok(dead.calls.length === 0 && !/closed/.test(deadOut), `${dead.calls.join(', ')} · ${deadOut.trim()}`);
});

await test('Attached sessions refuse explicit Stop', async () => {
  const refusal = await (async () => {
    try {
      await bus.stopParticipant(
        { address: 'worker:svoy', harness: 'claude', mode: 'attached', sessionRef: 'sess-attached' },
        fakeRegistry().registry,
      );
      return '';
    } catch (e) {
      return e.message;
    }
  })();
  assert.ok(/mode «attached»/.test(refusal) && /did not launch/.test(refusal), refusal);
});

await test('Walk tolerates bad records and missing tasks', async () => {
  const BAD = 'done-bad-t20260901-230200';
  store.createTask(HOME, { id: BAD, title: 'an invalid record', owner: null });
  const badMeta = store.readTask(HOME, BAD);
  badMeta.participants.push({
    id: 'worker-plohoy',
    role: 'worker',
    harness: 'claude',
    mode: 'attached',
    sessionRef: null,
    capabilities: null,
    metadata: { address: 'worker:Bad Address', name: 'sess-worker' },
  });
  writeFileSync(store.taskFile(HOME, BAD), JSON.stringify(badMeta, null, 2) + '\n');
  store.upsertParticipant(
    HOME,
    BAD,
    store.participantRecord('worker:posle', { harness: 'claude', mode: 'managed', sessionRef: 'sess-reviewer' }),
  );
  const bad = fakeRegistry();
  await capture(async () => stopManaged(HOME, BAD, { registry: bad.registry }));
  assert.ok(bad.calls.includes('sess-reviewer'), bad.calls.join(', '));

  assert.deepEqual(
    await stopManaged(HOME, 'net-takoy-zadachi', { registry: fakeRegistry().registry }),
    { stopped: 0, idle: 0, failed: 0, unconfirmed: 0 },
    'there is no task — the walk stays silent instead of crashing',
  );
});

await test('Already gone counts separately from stopped', async () => {
  const idle = fakeRegistry(() => ({ ok: true, stopped: false, note: 'session «sess-worker» is not in the list' }));
  const idleOut = await capture(async () => stopManaged(HOME, TASK, { registry: idle.registry }));
  assert.ok(
    /no need to stop/.test(idleOut) && !/session of participant worker:api closed/.test(idleOut),
    idleOut.trim(),
  );
  let counted;
  await capture(async () => {
    counted = await stopManaged(HOME, TASK, { registry: idle.registry });
  });
  assert.deepEqual(counted, { stopped: 0, idle: 2, failed: 0, unconfirmed: 0 }, JSON.stringify(counted));
});

await test('Report addresses before dispatch', async () => {
  const ahead = fakeRegistry();
  const aheadOut = await capture(async () => stopManaged(HOME, TASK, { registry: ahead.registry }));
  assert.ok(
    /stopping participant sessions \(2\)/.test(aheadOut) &&
      aheadOut.indexOf('stopping participant sessions') < aheadOut.indexOf('closed'),
    aheadOut.trim(),
  );
});

await test('Invalid modes cannot acquire managed authority', async () => {
  const STRANGE = 'done-strange-t20260901-230300';
  store.createTask(HOME, { id: STRANGE, title: 'an unfamiliar mode', owner: null });
  const junkMode = (mode) => {
    try {
      store.upsertParticipant(HOME, STRANGE, {
        ...store.participantRecord('worker:musor', { harness: 'claude', sessionRef: 'sess-reviewer' }),
        mode,
      });
      return '';
    } catch (e) {
      return e.message;
    }
  };
  assert.ok(
    /expected managed or attached/.test(junkMode('Attached')) &&
      /expected managed or attached/.test(junkMode('something else')),
    `${junkMode('Attached')} · ${junkMode('something else')}`,
  );
  store.upsertParticipant(
    HOME,
    STRANGE,
    store.participantRecord('worker:opechatka', { harness: 'claude', mode: 'attached', sessionRef: 'sess-worker' }),
  );
  const strange = fakeRegistry();
  await capture(async () => stopManaged(HOME, STRANGE, { registry: strange.registry }));
  assert.equal(strange.calls.length, 0, strange.calls.join(', '));
  const strangeRefusal = await (async () => {
    try {
      await bus.stopParticipant(
        { address: 'worker:musor', harness: 'claude', mode: 'something else', sessionRef: 'sess-reviewer' },
        fakeRegistry().registry,
      );
      return '';
    } catch (e) {
      return e.message;
    }
  })();
  assert.ok(
    /«something else»/.test(strangeRefusal) && /the contract does not know this mode/.test(strangeRefusal),
    strangeRefusal,
  );
});

const { done } = await import(pathToFileURL(path.join(here, '..', 'lib', 'done.js')).href);
writeFileSync(path.join(SB, 'AGENTS.md'), 'sandbox\n');
writeHostConfig(SB);
const KEEP = 'done-keep-t20260901-230400';
store.createTask(HOME, { id: KEEP, title: 'the stop switch', owner: null });
const noSessions = () => ({});

await test('Keep sessions bypasses automatic Stop', async () => {
  const keptOut = await capture(async () => done(SB, { task: KEEP, 'keep-sessions': true, snapshot: noSessions }));
  assert.match(keptOut, /--keep-sessions: participant sessions left alive/, keptOut.trim());
  assert.ok(!/stopping participant sessions/.test(keptOut), keptOut.trim());
});

const { PRUNE_DEFAULT_DAYS, sweepJournals } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'prune.js')).href
);
const SWEEP = path.join(SB, 'sweep-ws');
const sweepHome = path.join(SWEEP, '.promptobus');
mkdirSync(sweepHome, { recursive: true });
writeFileSync(path.join(SWEEP, 'AGENTS.md'), 'sandbox\n');
writeHostConfig(SWEEP);
const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const closedAgo = (home, id, title, ago) => {
  store.createTask(home, { id, title, owner: null });
  store.closeTask(home, id);
  store.patchTask(home, id, { adapter: { closed: daysAgo(ago) } });
  return id;
};

await test('Journal retention runs after worktree cleanup and protects young and occupied tasks', async () => {
  const SWEEP_OLD = closedAgo(
    sweepHome,
    'sweep-staraya-t20260801-010000',
    'a run closed long ago',
    PRUNE_DEFAULT_DAYS + 1,
  );
  const SWEEP_YOUNG = closedAgo(sweepHome, 'sweep-svezhaya-t20260901-020000', 'yesterday’s run', 1);
  const SWEEP_HELD = closedAgo(
    sweepHome,
    'sweep-zanyataya-t20260801-030000',
    'a run with a kept directory',
    PRUNE_DEFAULT_DAYS + 1,
  );
  const heldTree = path.join(SB, 'sweep-repo', '.claude', 'worktrees', 'promptobus-ostavshiysya');
  mkdirSync(heldTree, { recursive: true });
  store.upsertParticipant(
    sweepHome,
    SWEEP_HELD,
    store.participantRecord('worker:ostavshiysya', {
      harness: 'claude',
      repoAbs: path.join(SB, 'sweep-repo'),
      worktree: heldTree,
    }),
  );
  const SWEEP_ACTIVE = 'sweep-zhivaya-t20260902-040000';
  store.createTask(sweepHome, { id: SWEEP_ACTIVE, title: 'a live run', owner: null });
  const SWEEP_NOW = 'sweep-seychas-t20260902-050000';
  store.createTask(sweepHome, { id: SWEEP_NOW, title: 'closing now', owner: null });

  const swept = await capture(async () => done(SWEEP, { task: SWEEP_NOW, snapshot: noSessions }));
  assert.ok(
    !existsSync(store.taskDir(sweepHome, SWEEP_OLD)) &&
      swept.includes(SWEEP_OLD) &&
      /journals removed: tasks 1/.test(swept),
    swept.trim(),
  );
  assert.ok(
    [SWEEP_YOUNG, SWEEP_HELD, SWEEP_ACTIVE].every((id) => existsSync(store.taskDir(sweepHome, id))),
    [SWEEP_YOUNG, SWEEP_HELD, SWEEP_ACTIVE].filter((id) => !existsSync(store.taskDir(sweepHome, id))).join(' · '),
  );
  assert.ok(existsSync(store.taskDir(sweepHome, SWEEP_NOW)) && !new RegExp(`${SWEEP_NOW} "`).test(swept), swept.trim());
  assert.ok(
    swept.includes('left in place') && swept.indexOf('left in place') < swept.indexOf('journals removed'),
    swept.trim(),
  );
  assert.match(
    swept,
    /participant session is unknown — its record carries no session reference, so there is no session to ask about/,
    swept.trim(),
  );
});

await test('Partial deletion reports only successful removals', () => {
  const PARTIAL_HOME = path.join(SB, 'partial-prune', '.promptobus');
  mkdirSync(PARTIAL_HOME, { recursive: true });
  const PARTIAL_GONE = closedAgo(PARTIAL_HOME, 'prune-gone-t20260909-180500', 'removable journal', 2);
  const PARTIAL_LEFT = closedAgo(PARTIAL_HOME, 'prune-left-t20260909-180501', 'refused journal', 2);
  const partial = captureSplit(() =>
    sweepJournals(PARTIAL_HOME, 0, {
      remove: (dir, options) => {
        if (dir === store.taskDir(PARTIAL_HOME, PARTIAL_LEFT)) throw new Error('stand-in deletion refusal');
        rmSync(dir, options);
      },
    }),
  );
  assert.ok(
    partial.value.count === 1 &&
      partial.value.failed === 1 &&
      !existsSync(store.taskDir(PARTIAL_HOME, PARTIAL_GONE)) &&
      existsSync(store.taskDir(PARTIAL_HOME, PARTIAL_LEFT)),
    JSON.stringify(partial.value),
  );
  assert.ok(
    partial.err.includes(`task ${PARTIAL_LEFT} not removed: stand-in deletion refusal`) &&
      /journals removed: tasks 1/.test(partial.out) &&
      !/journals not removed/.test(partial.err),
    `${partial.out.trim()} · ${partial.err.trim()}`,
  );
});

await test('All refusals name the retained journals', () => {
  const ALL_FAILED_HOME = path.join(SB, 'all-failed-prune', '.promptobus');
  mkdirSync(ALL_FAILED_HOME, { recursive: true });
  const ALL_FAILED = [
    closedAgo(ALL_FAILED_HOME, 'prune-left-t20260909-180502', 'first refused journal', 2),
    closedAgo(ALL_FAILED_HOME, 'prune-left-t20260909-180503', 'second refused journal', 2),
  ];
  const allFailed = captureSplit(() =>
    sweepJournals(ALL_FAILED_HOME, 0, {
      remove: () => {
        throw new Error('stand-in deletion refusal');
      },
    }),
  );
  assert.ok(
    allFailed.value.count === 0 &&
      allFailed.value.failed === 2 &&
      allFailed.value.gone === 0 &&
      ALL_FAILED.every((id) => existsSync(store.taskDir(ALL_FAILED_HOME, id))),
    JSON.stringify(allFailed.value),
  );
  assert.ok(
    /journals not removed: none of 2 tasks came off \(refusals 2\)/.test(allFailed.err) &&
      ALL_FAILED.every((id) => allFailed.err.includes(`task ${id} not removed: stand-in deletion refusal`)) &&
      !/journals removed:/.test(allFailed.out),
    `${allFailed.out.trim()} · ${allFailed.err.trim()}`,
  );
});

await test('Empty cleanup is quiet', async () => {
  const QUIET = path.join(SB, 'quiet-ws');
  mkdirSync(path.join(QUIET, '.promptobus'), { recursive: true });
  writeFileSync(path.join(QUIET, 'AGENTS.md'), 'sandbox\n');
  writeHostConfig(QUIET);
  const QUIET_TASK = 'quiet-t20260902-060000';
  store.createTask(path.join(QUIET, '.promptobus'), { id: QUIET_TASK, title: 'nothing to clean up', owner: null });
  const quietOut = await capture(async () => done(QUIET, { task: QUIET_TASK, snapshot: noSessions }));
  assert.ok(!/journals removed|nothing to remove/.test(quietOut) && /closed/.test(quietOut), quietOut.trim());
});

await test('Broken journal is warned about once', async () => {
  const LISTONCE = path.join(SB, 'listtasks-once-ws');
  const listOnceHome = path.join(LISTONCE, '.promptobus');
  mkdirSync(listOnceHome, { recursive: true });
  writeFileSync(path.join(LISTONCE, 'AGENTS.md'), 'sandbox\n');
  writeHostConfig(LISTONCE);
  const LO_DONE_A = closedAgo(listOnceHome, 'listonce-a-t20260910-010000', 'closed A', 1);
  const LO_DONE_B = closedAgo(listOnceHome, 'listonce-b-t20260910-020000', 'closed B', 1);
  const LO_BROKEN = 'listonce-broken-t20260910-030000';
  store.createTask(listOnceHome, { id: LO_BROKEN, title: 'a broken journal', owner: null });
  writeFileSync(store.taskFile(listOnceHome, LO_BROKEN), '{an unreadable journal');
  const LO_NOW = 'listonce-seychas-t20260910-040000';
  store.createTask(listOnceHome, { id: LO_NOW, title: 'closing now', owner: null });
  const listOnceOut = await capture(async () => done(LISTONCE, { task: LO_NOW, snapshot: noSessions }));
  const brokenMatches = listOnceOut.match(new RegExp(`task ${LO_BROKEN} skipped:.*is unreadable`, 'g')) ?? [];
  assert.equal(brokenMatches.length, 1, `${brokenMatches.length} occurrences: ${listOnceOut.trim()}`);
  assert.ok(
    [LO_DONE_A, LO_DONE_B].every((id) => existsSync(store.taskDir(listOnceHome, id))),
    listOnceOut.trim(),
  );
});

await test('Remove all reviewer settings and session files after death', async () => {
  const SECRETS = path.join(SB, 'secrets-ws');
  const secretsHome = path.join(SECRETS, '.promptobus');
  mkdirSync(secretsHome, { recursive: true });
  writeFileSync(path.join(SECRETS, 'AGENTS.md'), 'sandbox\n');
  writeHostConfig(SECRETS);
  const SECRETS_TASK = 'secrets-t20260913-070000';
  store.createTask(secretsHome, { id: SECRETS_TASK, title: 'participant files leave with the task', owner: null });
  store.upsertParticipant(
    secretsHome,
    SECRETS_TASK,
    store.participantRecord('reviewer:api', {
      harness: 'claude',
      mode: 'managed',
      sessionRef: 'sess-no-such',
    }),
  );
  mkdirSync(store.workersDir(secretsHome, SECRETS_TASK), { recursive: true });
  const secretFiles = {
    mcp: store.participantMcpPath(secretsHome, SECRETS_TASK, 'reviewer:api'),
    settings: store.participantSettingsPath(secretsHome, SECRETS_TASK, 'reviewer:api'),
    wake: store.wakeFile(secretsHome, SECRETS_TASK, 'reviewer:api'),
  };
  writeFileSync(secretFiles.mcp, '{"mcpServers":{}}\n');
  writeFileSync(secretFiles.settings, '{"hooks":{}}\n');
  store.writeWake(secretsHome, SECRETS_TASK, 'reviewer:api', { socket: '/tmp/reviewer-api.sock', token: 'secret' });
  const secretSession = store.participantSessionPath(secretsHome, SECRETS_TASK, 'reviewer:api');
  writeFileSync(secretSession, '{"sessionId":null}\n');
  assert.ok(
    Object.values(secretFiles).every(existsSync),
    Object.entries(secretFiles)
      .filter(([, at]) => !existsSync(at))
      .map(([k]) => k)
      .join(', '),
  );
  const deadSessions = (participants) => snapshotOfList(participants, []);
  await capture(async () => done(SECRETS, { task: SECRETS_TASK, snapshot: deadSessions }));
  assert.ok(
    !Object.values(secretFiles).some(existsSync),
    Object.entries(secretFiles)
      .filter(([, at]) => existsSync(at))
      .map(([k]) => k)
      .join(', '),
  );
  assert.ok(!existsSync(secretSession), secretSession);
});

await test('Child task closure preserves the parent and blocks premature root closure', async () => {
  const TREE = path.join(SB, 'tree-ws');
  const treeHome = path.join(TREE, '.promptobus');
  mkdirSync(treeHome, { recursive: true });
  writeFileSync(path.join(TREE, 'AGENTS.md'), 'sandbox\n');
  writeHostConfig(TREE);
  const rootTask = 'tree-root-t20260926-120000';
  const childTask = 'tree-child-t20260926-120001';
  store.createTask(treeHome, { id: rootTask, title: 'root task', owner: 'sess-done-stand' });
  store.createTask(treeHome, {
    id: childTask,
    title: 'child task',
    parent: rootTask,
    teamlead: 'teamlead:api',
    owner: 'sess-teamlead',
  });
  const parentLead = store.participantOf(store.readTask(treeHome, rootTask), 'teamlead:api');
  const childOwner = store.participantOf(store.readTask(treeHome, childTask), 'orchestrator');
  assert.ok(
    parentLead?.metadata.sessionId === 'sess-teamlead' &&
      bus.holdsSession(parentLead, 'sess-teamlead') &&
      bus.holdsSession(childOwner, 'sess-teamlead') &&
      !bus.holdsSession(parentLead, 'sess-foreign') &&
      !bus.holdsSession(childOwner, 'sess-foreign'),
    JSON.stringify({ parentLead, childOwner }),
  );
  assert.ok(
    store.senderFor(treeHome, rootTask, {
      session: 'sess-teamlead',
      hint: 'teamlead:api',
      declaredTask: rootTask,
    }) === 'teamlead:api' &&
      store.senderFor(treeHome, childTask, {
        session: 'sess-teamlead',
        hint: 'orchestrator',
        declaredTask: childTask,
      }) === 'orchestrator',
    'sender resolution lets one session speak under its address in each task',
  );
  const { status } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
  const treeStatus = await capture(() => status(TREE, { task: rootTask, sessions: {} }));
  assert.ok(treeStatus.includes(rootTask), treeStatus);
  assert.ok(
    treeStatus.indexOf(rootTask) < treeStatus.indexOf(`  ${childTask}`) &&
      /\n      orchestrator · owner sess-teamlead/.test(treeStatus),
    treeStatus,
  );
  const cli = path.join(here, '..', 'bin', 'promptobus.js');
  const refusedRoot = spawnSync(process.execPath, [cli, 'done', '--task', rootTask], {
    cwd: TREE,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sess-done-stand' },
  });
  assert.ok(
    refusedRoot.status !== 0 &&
      `${refusedRoot.stdout}${refusedRoot.stderr}`.includes(childTask) &&
      store.readTask(treeHome, rootTask).status === 'active',
    `${refusedRoot.status}: ${refusedRoot.stdout}${refusedRoot.stderr}`,
  );
  bus.openEngine({ home: treeHome, policy: () => ({ allow: true }) }).sendSync(rootTask, {
    from: bus.addrDir('teamlead:api'),
    to: [bus.addrDir('orchestrator')],
    type: 'result',
    body: 'child finished',
  });
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-teamlead';
  const routeAddress = store.ensureRootRecord(treeHome, childTask);
  const route = store.participantOf(store.readTask(treeHome, childTask), routeAddress);
  store.upsertParticipant(treeHome, childTask, { ...route, harness: 'claude' });
  const before = store.readTask(treeHome, childTask);
  await assert.rejects(
    capture(() => done(TREE, { task: childTask, 'keep-sessions': true, snapshot: noSessions })),
    /native work is active or unresolved/,
  );
  assert.deepEqual(store.readTask(treeHome, childTask), before);
  store.upsertParticipant(treeHome, childTask, route);
  await capture(async () => done(TREE, { task: childTask, 'keep-sessions': true, snapshot: noSessions }));
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-done-stand';
  assert.ok(
    store.readTask(treeHome, rootTask).status === 'active' &&
      store.participantOf(store.readTask(treeHome, rootTask), 'teamlead:api')?.metadata.childTask === childTask &&
      store.peekInbox(treeHome, rootTask, 'orchestrator').messages.some((m) => m.body === 'child finished'),
    JSON.stringify(store.readTask(treeHome, rootTask)),
  );
  const closedChildStatus = await capture(() => status(TREE, { task: rootTask, sessions: {} }));
  assert.ok(closedChildStatus.includes(`  ${childTask} · child task · done`), closedChildStatus);
  await capture(async () => done(TREE, { task: rootTask, 'keep-sessions': true, snapshot: noSessions }));
  assert.equal(store.readTask(treeHome, rootTask).status, 'done', JSON.stringify(store.readTask(treeHome, rootTask)));
  const malformedHome = path.join(SB, 'malformed-link-init', '.promptobus');
  const malformedRoot = 'malformed-root-t20260926-120002';
  bus.openEngine({ home: malformedHome, policy: () => ({ allow: true }), recover: false }).createTask({
    id: malformedRoot,
    title: 'root beside malformed link',
    owner: store.participantRecord('orchestrator', { owner: 'sess-done-stand' }),
  });
  const malformedLinks = path.join(malformedHome, 'tasks', malformedRoot, 'links');
  mkdirSync(malformedLinks, { recursive: true });
  writeFileSync(path.join(malformedLinks, 'null-child.json'), 'null\n');
  assert.equal(
    store.readTask(malformedHome, malformedRoot).id,
    malformedRoot,
    'a malformed child-link intent does not disable adapter startup',
  );
});

await test('Only a named edited squash authorizes worktree removal', async () => {
  const TRAILER = path.join(SB, 'trailer-ws');
  const trailerHome = path.join(TRAILER, '.promptobus');
  mkdirSync(trailerHome, { recursive: true });
  writeFileSync(path.join(TRAILER, 'AGENTS.md'), 'sandbox\n');
  writeHostConfig(TRAILER);
  const TREPO = path.join(TRAILER, 'repo');
  mkdirSync(TREPO, { recursive: true });
  const git = (cwd, ...args) =>
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  git(TREPO, 'init', '-q', '-b', 'master');
  git(TREPO, 'commit', '-q', '--allow-empty', '-m', 'base');
  function editedSquash(name, named) {
    const file = `${name}.txt`;
    writeFileSync(path.join(TREPO, file), 'shared line\n');
    git(TREPO, 'add', file);
    git(TREPO, 'commit', '-qm', `base ${name}`);
    const tree = path.join(TREPO, '.claude', 'worktrees', name);
    const branch = `worktree-promptobus-${name}`;
    const made = createWorktree(TREPO, tree, branch, 'master');
    if (!made.created) throw new Error(`createWorktree failed: ${made.error}`);
    writeFileSync(path.join(tree, file), 'branch line\n');
    git(tree, 'add', file);
    git(tree, 'commit', '-qm', 'branch work');
    writeFileSync(path.join(TREPO, file), 'base line\n');
    git(TREPO, 'add', file);
    git(TREPO, 'commit', '-qm', 'the base changes the same line');
    const head = git(tree, 'rev-parse', 'HEAD').stdout.trim();
    const merged = git(TREPO, 'merge', '-q', '--squash', branch);
    writeFileSync(path.join(TREPO, file), 'base line\nbranch line\n');
    git(TREPO, 'add', file);
    git(TREPO, 'commit', '-qm', `PB-1: closed — ${name}`, ...(named ? ['--trailer', `Squash-of: ${head}`] : []));
    return {
      tree,
      branch,
      generation: made.generation,
      conflicted: merged.status !== 0,
      acceptance: git(TREPO, 'log', '-1', '--format=%h').stdout.trim(),
    };
  }
  const NAMED = editedSquash('named', true);
  const UNNAMED = editedSquash('unnamed', false);
  const TRAILER_TASK = 'trailer-t20260926-180000';
  store.createTask(trailerHome, { id: TRAILER_TASK, title: 'a squash edited at the merge', owner: null });
  for (const [address, piece] of [
    ['worker:named', NAMED],
    ['worker:unnamed', UNNAMED],
  ]) {
    store.upsertParticipant(
      trailerHome,
      TRAILER_TASK,
      store.participantRecord(address, {
        harness: 'claude',
        mode: 'managed',
        sessionRef: `sess-${address.split(':')[1]}`,
        repoAbs: TREPO,
        worktree: piece.tree,
        branch: piece.branch,
        worktreeGeneration: piece.generation,
      }),
    );
    store.recordWorktreeGeneration(trailerHome, TRAILER_TASK, address, piece.generation);
  }
  assert.ok(
    NAMED.conflicted && UNNAMED.conflicted && existsSync(NAMED.tree) && existsSync(UNNAMED.tree),
    JSON.stringify({ named: NAMED.conflicted, unnamed: UNNAMED.conflicted }),
  );
  const trailerOut = await capture(async () =>
    done(TRAILER, {
      task: TRAILER_TASK,
      snapshot: (participants) => snapshotOfList(participants, []),
    }),
  );
  assert.ok(
    !existsSync(NAMED.tree) &&
      git(TREPO, 'rev-parse', '--verify', '--quiet', NAMED.branch).status !== 0 &&
      trailerOut.includes(
        `worktree ${NAMED.tree} removed (branch ${NAMED.branch} is merged as a squash — ` +
          `named by the acceptance commit ${NAMED.acceptance} (Squash-of)), branch ${NAMED.branch} deleted`,
      ),
    trailerOut.trim(),
  );
  assert.ok(
    existsSync(UNNAMED.tree) &&
      git(TREPO, 'rev-parse', '--verify', '--quiet', UNNAMED.branch).status === 0 &&
      trailerOut.includes(
        `worktree ${UNNAMED.tree} left in place: branch ${UNNAMED.branch} is not merged: ` +
          '1 commit(s) are not in master, and neither the merge nor the patch-id comparison with master could ' +
          'confirm the work was taken — take them (merge/MR) or delete yourself',
      ),
    trailerOut.trim(),
  );
});
