import './home.mjs';
import './routing-fixture.mjs';
import test, { describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { makeSandbox, ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
import { capture } from './console.mjs';

ownedServiceFixture();
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
const ROOT = makeSandbox('promptobus-report-');
const HOME = path.join(ROOT, '.promptobus');
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'promptobus.js');
const TASK = 'report-root-t20260927-000000';
const CHILD = 'report-child-t20260927-000000';
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      ![
        'CLAUDE_CODE_SESSION_ID',
        'CURSOR_CONVERSATION_ID',
        'CODEX_THREAD_ID',
        'PROMPTOBUS_CODEX_SESSION',
        'PROMPTOBUS_CURSOR_SESSION',
        'PROMPTOBUS_ROLE',
        'PROMPTOBUS_TASK',
      ].includes(key),
  ),
);
Object.assign(env, { PROMPTOBUS_HOME: HOME, PROMPTOBUS_WARDEN: 'off' });
writeHostConfig(ROOT, { tools: ['claude', 'cursor', 'codex'] });

const store = await import('../lib/store.js');
const { hostOf } = await import('../lib/host.js');
const { planReport, report } = await import('../lib/report.js');
const { REPORTER_DENY, REVIEWER_DENY } = await import('../lib/driver-claude.js');
const { status } = await import('../lib/status.js');
const { answerOwedSince } = await import('../lib/answers.js');
const { guardVerdict } = await import('../lib/guard.js');
const { stopManaged } = await import('../lib/done.js');
const { createRegistry } = await import('../dist/index.js');
const host = hostOf(ROOT);
store.createTask(HOME, { id: TASK, title: 'one root task', owner: 'owner-session' });
store.createTask(HOME, {
  id: CHILD,
  title: 'child task',
  owner: 'child-owner',
  parent: TASK,
  teamlead: 'teamlead:one',
});

test('report requires an active root and a compatible declared driver', async () => {
  await assert.rejects(planReport(host, { task: CHILD }), /needs a root task/);
  assert.ok(!store.participantOf(store.readTask(HOME, CHILD), 'reporter'));
  for (const [opts, reason] of [
    [{ harness: 'cursor' }, /ADR-024.*project layer|project layer.*ADR-024/],
    [{ harness: 'opencode' }, /not declared/],
    [{ model: 'opencode-go/minimax-m3' }, /constraint-mismatch/],
    [{ harness: 'claude', model: 'opencode-go/minimax-m3' }, /constraint-mismatch/],
  ])
    await assert.rejects(planReport(host, { task: TASK, ...opts }), reason, JSON.stringify(opts));
});

test('the Codex reporter reads journals in a private home without project writes or bus send', async () => {
  const { launch, prompt } = await planReport(host, { task: TASK, harness: 'codex' });
  assert.equal(launch.cwd, realpathSync(ROOT));
  assert.deepEqual(launch.files, []);
  assert.equal(launch.settings.sandbox, 'read-only');
  assert.equal(launch.trustProject, false);
  assert.ok(launch.codexHome);
  assert.ok(launch.mcpConfig.mcpServers.promptobus.disabled_tools.includes('promptobus_send'));
  assert.match(prompt, /File writes, builds and tests are forbidden/);
  assert.match(prompt, /Read journal files with read-only shell commands/);
});

test('Claude reporter hooks call the installed bus and its permissions deny every send', async () => {
  const splitRuntimeHost = Object.create(host);
  splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
  const splitRuntimePlan = await planReport(splitRuntimeHost, { task: TASK, harness: 'claude', dryRun: true });
  for (const event of ['SessionStart', 'Stop']) {
    const command = splitRuntimePlan.launch.settings.hooks[event][0].hooks[0].command;
    assert.ok(command.includes('"' + host.busArgv([])[0] + '"'), event + ' ' + command);
    assert.ok(!command.includes('/installed/layout-entry.mjs'), event + ' ' + command);
  }
  const { launch, prompt } = await planReport(host, { task: TASK, harness: 'claude' });
  const runtime = launch.mcpConfig.mcpServers.promptobus.env;
  assert.equal(runtime.PROMPTOBUS_TASK, TASK);
  assert.equal(runtime.PROMPTOBUS_ROLE, 'reporter');
  assert.deepEqual(REPORTER_DENY, [...REVIEWER_DENY, 'mcp__promptobus__promptobus_send']);
  assert.deepEqual(launch.settings.permissions.deny, REPORTER_DENY);
  for (const phrase of [
    '## Whom you may write\n\n- nobody: the bus refuses every send from your address',
    'never an accepted outcome',
    'promptobus_digest',
    'promptobus_status',
    'promptobus_ask',
    'Do not forward or filter worker status',
    'Name a task by its number and its title, never by the number alone: the title goes with the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone.',
    'A participant address and a review code never reach the person without a plain description of the work.',
  ])
    assert.ok(prompt.includes(phrase), phrase);
});

test('a routed reporter keeps an explicit model in the routing decision', async () => {
  let unratedReport = null;
  const unratedReportSaid = await capture(async () => {
    unratedReport = await planReport(host, {
      task: TASK,
      harness: 'claude',
      dryRun: true,
      prefer: 'speed',
      model: 'claude-next-9',
    });
  });
  assert.equal(unratedReport.model, 'claude-next-9');
  assert.equal(unratedReport.decision.chosen.model, unratedReport.model);
  assert.doesNotMatch(unratedReportSaid, /catalog/);
});

test('report API and CLI dry runs print the plan without writing a record or launch files', async () => {
  const planned = await planReport(host, { task: TASK, harness: 'claude', dryRun: true });
  const dry = await capture(() => report(host, { task: TASK, harness: 'claude', dryRun: true }));
  const summary = /dry-run: nothing written to disk, reporter not started/;
  assert.match(dry, summary);
  assert.ok(!store.participantOf(store.readTask(HOME, TASK), 'reporter'));
  for (const file of planned.launch.files) assert.ok(!existsSync(file.path), file.path);
  const cliDry = spawnSync(process.execPath, [BIN, 'report', '--task', TASK, '--harness', 'claude', '--dry-run'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  assert.match(cliDry.stdout, summary);
  assert.ok(!store.participantOf(store.readTask(HOME, TASK), 'reporter'));
});

describe('reporter on the root bus', () => {
  const roles = [
    ['orchestrator', 'owner-session'],
    ['worker:one', 'worker-session'],
    ['reviewer:one', 'reviewer-session'],
    ['approver:one', 'approver-session'],
    ['teamlead:one', 'teamlead-session'],
  ];
  before(() => {
    for (const [role, session] of roles.slice(1)) {
      store.upsertParticipant(
        HOME,
        TASK,
        store.participantRecord(role, {
          harness: 'claude',
          mode: 'managed',
          name: role,
          sessionRef: session,
          sessionId: session,
        }),
      );
    }
    store.upsertParticipant(
      HOME,
      TASK,
      store.participantRecord('reporter', {
        harness: 'claude',
        mode: 'managed',
        name: 'Reporter: one root task',
        sessionRef: 'reporter-session',
        sessionId: 'reporter-session',
        started: new Date().toISOString(),
      }),
    );
  });

  test('the reporter has no answer debt and appears under the root in status', async () => {
    const reporter = store.participantOf(store.readTask(HOME, TASK), 'reporter');
    assert.equal(answerOwedSince(HOME, TASK, 'reporter', reporter), null);
    assert.equal(guardVerdict(HOME, TASK, 'reporter', 'reporter-session'), null);
    const shown = await capture(() => status(host, { task: TASK, sessions: null }));
    assert.ok(shown.includes(TASK), shown);
    assert.ok(shown.indexOf(TASK) < shown.indexOf('reporter ·'), shown);
  });

  test('a pending lift with a live reporter refuses a second launch', async (t) => {
    const reporter = store.participantOf(store.readTask(HOME, TASK), 'reporter');
    t.after(() => store.upsertParticipant(HOME, TASK, reporter));
    store.upsertParticipant(HOME, TASK, {
      ...reporter,
      metadata: { ...reporter.metadata, pending: true },
    });
    await assert.rejects(
      planReport(host, {
        task: TASK,
        dryRun: true,
        sessions: {
          reporter: { state: 'alive', busy: false, stall: null, id: 'reporter-session' },
        },
      }),
      /already alive/,
    );
  });

  function call(role, session, tool, args = {}, denial) {
    const requestId = 1;
    const run = spawnSync(process.execPath, [BIN, 'mcp'], {
      cwd: ROOT,
      env: {
        ...env,
        PROMPTOBUS_ROLE: role,
        PROMPTOBUS_TASK: TASK,
        CLAUDE_CODE_SESSION_ID: session,
      },
      input:
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method: 'tools/call',
          params: { name: tool, arguments: args },
        }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: requestId + 1, method: 'ping' }) +
        '\n',
      encoding: 'utf8',
      timeout: 10_000,
    });
    const messages = (run.stdout ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const responses = messages.filter(
      (message) =>
        message?.jsonrpc === '2.0' &&
        message.id === requestId &&
        (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')),
    );
    const context = role + ' ' + tool + ' ' + run.stderr;
    assert.ifError(run.error);
    assert.equal(run.signal, null, context);
    assert.equal(run.status, 0, context);
    assert.equal(responses.length, 1, context + ' ' + run.stdout);
    const [reply] = responses;
    assert.equal(reply.error, undefined, context);
    const text = reply.result.content[0].text;
    assert.equal(reply.result.isError === true, Boolean(denial), context + ' ' + text);
    if (denial) assert.match(text, denial, context + ' ' + text);
    return text;
  }

  for (const [role, session] of roles) {
    test(role + ' cannot read or ask on behalf of the user', () => {
      for (const tool of ['promptobus_digest', 'promptobus_status', 'promptobus_ask'])
        call(role, session, tool, tool === 'promptobus_ask' ? { body: 'borrowed?' } : {}, /reporter only/);
    });
  }

  test('neither a borrowed reporter identity nor a participant at the terminal can ask as the user', () => {
    call('reporter', 'stranger-session', 'promptobus_ask', { body: 'borrowed?' }, /session|binding|holds|reporter/);
    const cliAsk = spawnSync(process.execPath, [BIN, 'ask', 'borrowed?', '--task', TASK], {
      cwd: ROOT,
      env: { ...env, PROMPTOBUS_ROLE: 'reporter', PROMPTOBUS_TASK: TASK, CLAUDE_CODE_SESSION_ID: 'reporter-session' },
      encoding: 'utf8',
    });
    assert.notEqual(cliAsk.status, 0);
    assert.match(cliAsk.stderr + cliAsk.stdout, /ask is for the person at a terminal/);
  });

  const asReporter = (tool, args, denial) => call('reporter', 'reporter-session', tool, args, denial);
  test('the bound reporter reads the root and child tasks but cannot send directly', () => {
    const digest = JSON.parse(asReporter('promptobus_digest'));
    assert.deepEqual(
      digest.tasks.map((task) => task.id),
      [TASK, CHILD],
    );
    const shown = asReporter('promptobus_status');
    assert.ok(shown.includes(TASK), shown);
    assert.match(shown, /reporter/);
    asReporter(
      'promptobus_send',
      { to: 'orchestrator', type: 'status', body: 'forbidden' },
      /reporter reads and sends nothing/,
    );
  });

  test('a reporter asks as user and reads the answer without consuming it', () => {
    const body = 'Which decision is open?';
    const sent = asReporter('promptobus_ask', { body });
    const id = sent.match(/id ([^\s]+)/)?.[1];
    assert.ok(id, sent);
    const question = store.glanceInbox(HOME, TASK, 'orchestrator').find((message) => message.id === id);
    assert.equal(question.sender, store.addrDir('user'));
    assert.equal(question.body, body);
    const read = () => asReporter('promptobus_ask', { answers: true, after: id });
    assert.ok(read().includes('no answer after ' + id + ' yet'));
    store.sendMessage(HOME, TASK, {
      from: 'orchestrator',
      to: 'user',
      type: 'answer',
      body: 'The release gate is open.',
      session: 'owner-session',
    });
    const answer = read();
    assert.match(answer, /The release gate is open/);
    assert.match(answer, /message [^\s]+/);
    assert.equal(store.countInbox(HOME, TASK, 'user'), 1);
  });

  test('done includes the reporter in the managed session walk', async () => {
    const stopped = [];
    const fake = {
      id: 'claude',
      capabilities: { spawn: true, attach: false, activation: 'push', inspect: true, stop: true },
      phrases: { sessions: 'stand registry', unreadable: 'unreadable', stop: () => 'stop' },
      inspect: (ref) => ({ state: 'alive', busy: false, stall: null, id: ref }),
      stop: (ref) => {
        stopped.push(ref);
        return { ok: true, stopped: true, note: 'closed' };
      },
    };
    await capture(() =>
      stopManaged(HOME, TASK, {
        registry: createRegistry({ drivers: { claude: fake } }),
      }),
    );
    assert.ok(stopped.includes('reporter-session'), stopped.join(', '));
  });
});

const LIFT_ROOT = makeSandbox('promptobus-report-live-');
const LIFT_HOME = path.join(LIFT_ROOT, '.promptobus');
const LIFT_TASK = 'report-lift-t20260927-000000';
const stubBin = path.join(LIFT_ROOT, 'stub-bin');
const stubState = path.join(LIFT_ROOT, 'stub-state.json');
const stubLaunches = path.join(LIFT_ROOT, 'stub-launches.log');
const stubStops = path.join(LIFT_ROOT, 'stub-stops.log');
const PAUSE_TASK = 'report-paused-t20260927-000000';
const UNKNOWN_ID_TASK = 'report-unknown-id-t20260927-000000';
const pauseStarted = path.join(LIFT_ROOT, 'pause-started');
const pauseRelease = path.join(LIFT_ROOT, 'pause-release');
writeHostConfig(LIFT_ROOT, { tools: ['claude'] });
store.createTask(LIFT_HOME, { id: LIFT_TASK, title: 'report lift', owner: 'owner-session' });
stubCommand(
  stubBin,
  'claude',
  `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const file = ${JSON.stringify(stubState)};
const launches = ${JSON.stringify(stubLaunches)};
const stops = ${JSON.stringify(stubStops)};
if (args[0] === '--version') { console.log('2.1.295'); process.exit(0); }
if (args[0] === 'stop') { appendFileSync(stops, args[1] + '\\n'); process.exit(0); }
if (args[0] === '--bg') {
  const name = args[args.indexOf('--name') + 1];
  const sessionId = args[args.indexOf('--session-id') + 1];
  if (name.includes(${JSON.stringify(PAUSE_TASK)})) {
    writeFileSync(${JSON.stringify(pauseStarted)}, 'started');
    const end = Date.now() + 15_000;
    while (!existsSync(${JSON.stringify(pauseRelease)}) && Date.now() < end) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    if (!existsSync(${JSON.stringify(pauseRelease)})) process.exit(3);
  }
  appendFileSync(launches, name + '\\n');
  writeFileSync(file, JSON.stringify({ name, sessionId }));
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: sessionId, argv: args, pid: ${process.pid} });
  console.log(name.includes(${JSON.stringify(UNKNOWN_ID_TASK)}) ? 'backgrounded' : 'backgrounded · deadbeef');
  process.exit(0);
}
if (args[0] === 'agents') {
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  console.log(JSON.stringify(state ? [{ id: 'deadbeef', sessionId: state.sessionId,
    name: state.name, state: 'working', pid: 4242 }] : []));
  process.exit(0);
}
process.exit(2);
`,
);
const oldPath = process.env.PATH;
const launchTool = { ok: true, bin: path.join(stubBin, 'claude'), version: '2.1.295' };
const launch = (task, options = {}) => report(hostOf(LIFT_ROOT), { task, tool: launchTool, ...options });
const recorded = (task) => store.participantOf(store.readTask(LIFT_HOME, task), 'reporter');
const stoppedIdsForLaunch = () => (existsSync(stubStops) ? readFileSync(stubStops, 'utf8').trim().split('\n') : []);
async function withStub(work) {
  const warden = process.env.PROMPTOBUS_WARDEN;
  process.env.PATH = `${stubBin}${path.delimiter}${oldPath}`;
  process.env.PROMPTOBUS_WARDEN = 'off';
  try {
    await capture(work);
  } finally {
    process.env.PATH = oldPath;
    if (warden === undefined) delete process.env.PROMPTOBUS_WARDEN;
    else process.env.PROMPTOBUS_WARDEN = warden;
  }
}

test('report records the session returned by the managed launcher', async () => {
  await withStub(() => launch(LIFT_TASK));
  const { metadata } = recorded(LIFT_TASK);
  assert.ok(existsSync(stubState));
  assert.equal(metadata.session, 'deadbeef');
  assert.equal(metadata.sessionId, JSON.parse(readFileSync(stubState, 'utf8')).sessionId);
});

test('two reports planned before launch reserve one reporter and refuse the stale plan', async () => {
  const RACE_TASK = 'report-race-t20260927-000000';
  store.createTask(LIFT_HOME, { id: RACE_TASK, title: 'report race', owner: 'owner-session' });
  let raceResults;
  await withStub(async () => {
    raceResults = await Promise.allSettled(
      ['bypassPermissions', 'manual'].map((permissionMode) => launch(RACE_TASK, { permissionMode })),
    );
  });
  const raceRecord = recorded(RACE_TASK);
  const raceSettings = JSON.parse(
    readFileSync(store.participantSettingsPath(LIFT_HOME, RACE_TASK, 'reporter'), 'utf8'),
  );
  const raceWinner = raceResults.findIndex((result) => result.status === 'fulfilled');
  const raceRefusal = raceResults.find((result) => result.status === 'rejected')?.reason?.message;
  const raceLaunches = readFileSync(stubLaunches, 'utf8')
    .trim()
    .split('\n')
    .filter((name) => name.includes(RACE_TASK));
  assert.equal(raceResults.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(raceResults.filter((result) => result.status === 'rejected').length, 1);
  assert.ok(
    raceRefusal === `reporter in task ${RACE_TASK} changed during launch planning; retry with the current journal` ||
      /changed while planning|already in progress/.test(raceRefusal),
    raceRefusal,
  );
  assert.equal(raceLaunches.length, 1);
  assert.notEqual(raceRecord.metadata.pending, true);
  assert.equal(raceRecord.metadata.sessionId, JSON.parse(readFileSync(stubState, 'utf8')).sessionId);
  assert.equal(raceSettings.crossSessionInbound, raceWinner === 0 ? 'accept' : undefined);
});

function pendingTask(name, launchPid) {
  const task = `report-${name}-t20260927-000000`;
  store.createTask(LIFT_HOME, { id: task, title: 'report ' + name, owner: 'owner-session' });
  const sessionRef = 'Reporter: ' + name;
  store.upsertParticipant(
    LIFT_HOME,
    task,
    store.participantRecord('reporter', {
      harness: 'claude',
      mode: 'managed',
      name: sessionRef,
      model: 'opus',
      sessionRef,
      pending: true,
      launchPid,
    }),
  );
  return task;
}

test('a pending reporter stays reserved only while its launcher is alive', async () => {
  await assert.rejects(
    planReport(hostOf(LIFT_ROOT), { task: pendingTask('pending', process.pid) }),
    /already in progress/,
  );
  const task = pendingTask('abandoned', Number.MAX_SAFE_INTEGER);
  await withStub(() => launch(task));
  const { metadata } = recorded(task);
  assert.equal(metadata.session, 'deadbeef');
  assert.notEqual(metadata.pending, true);
  assert.equal(metadata.launchPid, undefined);
});

test('a lost reservation stops only the launch id when another live reporter is listed first', async () => {
  const LOST_TASK = 'report-lost-t20260927-000000';
  const OTHER_SESSION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  store.createTask(LIFT_HOME, { id: LOST_TASK, title: 'report lost', owner: 'owner-session' });
  const stopsBeforeLost = stoppedIdsForLaunch().length;
  await assert.rejects(
    withStub(() =>
      launch(LOST_TASK, {
        awaitOptions: {
          sessions: () => {
            const current = recorded(LOST_TASK);
            store.upsertParticipant(LIFT_HOME, LOST_TASK, {
              ...current,
              metadata: {
                ...current.metadata,
                launchToken: 'other-launch',
                session: 'beefcafe',
                sessionId: OTHER_SESSION,
                pending: false,
              },
            });
            const state = JSON.parse(readFileSync(stubState, 'utf8'));
            return [
              { id: 'beefcafe', sessionId: OTHER_SESSION, name: state.name, pid: 4243 },
              { id: 'deadbeef', sessionId: state.sessionId, name: state.name, pid: 4242 },
            ];
          },
        },
      }),
    ),
    /reservation.*changed/,
  );
  const { metadata } = recorded(LOST_TASK);
  assert.equal(metadata.launchToken, 'other-launch');
  assert.equal(metadata.sessionId, OTHER_SESSION);
  assert.deepEqual(stoppedIdsForLaunch().slice(stopsBeforeLost), ['deadbeef']);
});

test('a launch without a reported id stops nothing and reports the orphan', () => {
  const stopped = stoppedIdsForLaunch();
  store.createTask(LIFT_HOME, { id: UNKNOWN_ID_TASK, title: 'report unknown id', owner: 'owner-session' });
  const unknownRun = spawnSync(process.execPath, [BIN, 'report', '--task', UNKNOWN_ID_TASK], {
    cwd: LIFT_ROOT,
    env: {
      ...env,
      PROMPTOBUS_HOME: LIFT_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${stubBin}${path.delimiter}${oldPath}`,
    },
    encoding: 'utf8',
  });
  const unknownIdError = unknownRun.stderr + unknownRun.stdout;
  assert.notEqual(unknownRun.status, 0);
  assert.match(unknownIdError, /did not name its id/);
  assert.match(unknownIdError, /orphaned/);
  assert.deepEqual(stoppedIdsForLaunch(), stopped);
});

test('a message send completes while a reporter harness launch is paused', async () => {
  store.createTask(LIFT_HOME, { id: PAUSE_TASK, title: 'report paused', owner: 'owner-session' });
  const paused = spawn(process.execPath, [BIN, 'report', '--task', PAUSE_TASK], {
    cwd: LIFT_ROOT,
    env: {
      ...env,
      PROMPTOBUS_HOME: LIFT_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PATH: `${stubBin}${path.delimiter}${oldPath}`,
    },
  });
  let pausedOutput = '';
  paused.stdout.on('data', (chunk) => {
    pausedOutput += chunk;
  });
  paused.stderr.on('data', (chunk) => {
    pausedOutput += chunk;
  });
  const pausedExit = new Promise((resolve) => {
    paused.on('exit', resolve);
  });
  for (let i = 0; i < 500 && !existsSync(pauseStarted); i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  let code;
  try {
    assert.ok(existsSync(pauseStarted), pausedOutput);
    store.sendMessage(LIFT_HOME, PAUSE_TASK, {
      from: 'orchestrator',
      to: 'reporter',
      type: 'status',
      body: 'work continues',
      session: 'owner-session',
    });
    assert.ok(!existsSync(pauseRelease));
  } finally {
    writeFileSync(pauseRelease, 'continue');
    code = await pausedExit;
  }
  assert.equal(code, 0, pausedOutput);
});

test('two reporter status calls in one MCP process refresh the harness session list', async () => {
  const STATUS_ROOT = makeSandbox('promptobus-report-status-');
  const STATUS_HOME = path.join(STATUS_ROOT, '.promptobus');
  const STATUS_TASK = 'report-status-t20260927-000000';
  const statusBin = path.join(STATUS_ROOT, 'stub-bin');
  const statusState = path.join(STATUS_ROOT, 'agents.json');
  writeHostConfig(STATUS_ROOT, { tools: ['claude'] });
  store.createTask(STATUS_HOME, { id: STATUS_TASK, title: 'report status', owner: 'owner-session' });
  store.upsertParticipant(
    STATUS_HOME,
    STATUS_TASK,
    store.participantRecord('reporter', {
      harness: 'claude',
      mode: 'managed',
      name: 'Reporter: report status',
      sessionRef: 'Reporter: report status',
      session: 'reporter-session',
      sessionId: 'reporter-session',
    }),
  );
  writeFileSync(
    statusState,
    JSON.stringify([
      {
        id: 'reporter-session',
        sessionId: 'reporter-session',
        name: 'Reporter: report status',
        status: 'idle',
        pid: 4242,
      },
    ]),
  );
  stubCommand(
    statusBin,
    'claude',
    `
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'agents') console.log(readFileSync(${JSON.stringify(statusState)}, 'utf8'));
else if (process.argv[2] === '--version') console.log('2.1.295');
else process.exit(2);
`,
  );
  const mcp = spawn(process.execPath, [BIN, 'mcp'], {
    cwd: STATUS_ROOT,
    env: {
      ...env,
      PROMPTOBUS_HOME: STATUS_HOME,
      PROMPTOBUS_WARDEN: 'off',
      PROMPTOBUS_ROLE: 'reporter',
      PROMPTOBUS_TASK: STATUS_TASK,
      CLAUDE_CODE_SESSION_ID: 'reporter-session',
      PATH: `${statusBin}${path.delimiter}${oldPath}`,
    },
  });
  const mcpExit = new Promise((resolve) => {
    mcp.on('exit', resolve);
  });
  const mcpLines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let rpcId = 0;
  const statusCall = async () => {
    const id = ++rpcId;
    mcp.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'promptobus_status', arguments: {} },
      })}\n`,
    );
    let timer;
    try {
      const reply = await Promise.race([
        mcpLines.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('MCP status reply timed out')), 10_000);
        }),
      ]);
      const message = JSON.parse(reply.value);
      assert.equal(message.id, id);
      assert.equal(message.error, undefined);
      assert.notEqual(message.result.isError, true);
      return message.result.content[0].text;
    } finally {
      clearTimeout(timer);
    }
  };
  let firstStatus;
  let secondStatus;
  try {
    firstStatus = await statusCall();
    writeFileSync(statusState, '[]');
    secondStatus = await statusCall();
  } finally {
    mcp.stdin.end();
    mcp.kill();
    await mcpExit;
  }
  const firstSessionLine = firstStatus.split('\n').find((line) => line.includes('reporter ·'));
  const secondSessionLine = secondStatus.split('\n').find((line) => line.includes('reporter ·'));
  assert.ok(firstSessionLine?.includes('session "Reporter: report status"'), firstStatus);
  assert.doesNotMatch(firstSessionLine, /is not in the list/);
  assert.ok(secondSessionLine?.includes('session "Reporter: report status" is not in the list'), secondStatus);
});
