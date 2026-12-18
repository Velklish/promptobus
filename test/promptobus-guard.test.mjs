import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { captureSplit } from './console.mjs';
import {
  createClaudeTask,
  claudeParticipant,
  listenTestSocket,
  makeSandbox,
  makeSockPath,
  stubOutput,
  writeHostConfig,
} from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'promptobus.js');
const TASK = 'guard-t20260829-120000';
const SESSION = 'sess-guard-1111';

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const guardModule = await import(pathToFileURL(path.join(here, '..', 'lib', 'guard.js')).href);
const {
  guardVerdict,
  guardMarkFile,
  GUARD_MARK,
  GUARD_BLOCK_LIMIT,
  successorLine,
  successorHint,
  readEvent,
  probeContactPoint,
  declaredParticipant,
} = guardModule;
const { readThroughputSidecar, throughputSidecarFile } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')).href
);
const { GUARD_HOOK_EVENT, GUARD_START_EVENT, guardHookSettings } = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'hooks.js')).href
);
const { createStandaloneHost } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);
const { runPromptobus } = await import(pathToFileURL(path.join(here, '..', 'lib', 'cli.js')).href);
const { status, WARDEN_MARK } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
const { UNANSWERED_MARK } = await import(pathToFileURL(path.join(here, '..', 'lib', 'answers.js')).href);
const WORKER_NAME = `a2a-${TASK}-api`;
const sockPath = makeSockPath('ags-');
const ORCH_SOCK = sockPath('orch');
const orchLive = createServer((c) => {
  c.end();
});
const orchListening = await listenTestSocket(orchLive, ORCH_SOCK);

const socketSkip = orchListening.ok ? false : orchListening.reason;
test.after(() => {
  if (orchListening.ok) orchLive.close();
});
const SUCC = 'succ-t20260904-010000';
const OLD_ORCH = 'sess-old-orch-aaaa';
const HEIR = 'sess-heir-bbbb';
const WORKER_SID = 'sess-worker-succ-cccc';
const heirSaid = (run) => {
  try {
    return JSON.parse(run.stdout);
  } catch {
    return null;
  }
};

function mailbox() {
  const SB = makeSandbox('promptobus-promptobus-guard-');
  const ROOT = realpathSync(SB);
  const HOME = path.join(ROOT, '.promptobus');
  writeHostConfig(ROOT);
  createClaudeTask(HOME, { id: TASK, title: 'loop guard', owner: SESSION });
  store.upsertParticipant(HOME, TASK, claudeParticipant('worker:api', { name: WORKER_NAME }));

  const send = (type, body) => store.sendMessage(HOME, TASK, { from: 'worker:api', to: 'orchestrator', type, body });

  const LIVE = [{ id: 'liv001', name: WORKER_NAME, state: 'busy', pid: process.pid }];
  const STUB = path.join(ROOT, 'bin');
  stubOutput(STUB, 'claude', JSON.stringify(LIVE));

  const base = {
    ...process.env,
    PATH: STUB + path.delimiter + process.env.PATH,
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: TASK,
    PROMPTOBUS_ROLE: 'orchestrator',
  };
  delete base.CLAUDE_CODE_SESSION_ID;
  const run = (env, input, cwd = SB) =>
    spawnSync(process.execPath, [BIN, 'guard'], { cwd, input, env, encoding: 'utf8' });
  const cli = (env = {}, input) => run({ ...base, CLAUDE_CODE_SESSION_ID: SESSION, ...env }, input);

  const MARK_FILE = guardMarkFile(HOME, TASK, 'orchestrator');

  const stopEvent = (session = SESSION) =>
    JSON.stringify({
      session_id: session,
      transcript_path: path.join(ROOT, 'transcript.jsonl'),
      cwd: SB,
      hook_event_name: 'Stop',
      stop_hook_active: false,
    });

  function asHook(input, env = {}) {
    const clean = { ...base, ...env };
    delete clean.CLAUDE_CODE_SESSION_ID;
    return run(clean, input);
  }
  function asHeir(session, { cwd = SB, role = '', task = '', event = 'Stop' } = {}) {
    const vars = { ...base, PROMPTOBUS_TASK: task, PROMPTOBUS_ROLE: role };
    const env = Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== ''));
    return run(env, JSON.stringify({ session_id: session, cwd, hook_event_name: event }), cwd);
  }

  const quietHost = createStandaloneHost({ cwd: SB, binPath: BIN });
  return { SB, ROOT, HOME, send, STUB, cli, MARK_FILE, stopEvent, asHook, asHeir, quietHost };
}

for (const [input, limit] of [
  [null, 1500],
  [{ session_id: 'sess-complete-2222', cwd: process.cwd() }, 1800],
]) {
  test(
    input ? 'readEvent consumes a complete object before EOF' : 'readEvent bounds a stream that never ends',
    async () => {
      const stream = new Readable({ read() {} });
      if (input) stream.push(JSON.stringify(input));
      let timer;
      try {
        const result = await Promise.race([
          readEvent(stream),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), limit);
          }),
        ]);
        assert.deepEqual(result, input ?? {});
      } finally {
        clearTimeout(timer);
        stream.destroy();
      }
    },
  );
}

test('mailbox verdict counts unread messages and clears after draining', () => {
  const { HOME, send } = mailbox();
  assert.equal(guardVerdict(HOME, TASK, 'orchestrator'), null);

  send('status', 'taking it on');
  send('result', 'done');
  const unread = guardVerdict(HOME, TASK, 'orchestrator');
  assert.equal(unread?.key, 'mailbox:2');
  assert.match(unread.reason, /mailbox has 2/);
  assert.match(unread.reason, /fetch them with the promptobus_mailbox tool/);
  store.readInbox(HOME, TASK, 'orchestrator');
  assert.equal(guardVerdict(HOME, TASK, 'orchestrator'), null);
});

test('a live warden cannot suppress unread mail', { skip: socketSkip }, () => {
  const { HOME, send } = mailbox();
  send('status', 'taking it on');
  send('result', 'done');
  store.claimWarden(HOME, TASK, { cli: 'probe' });
  store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  assert.equal(guardVerdict(HOME, TASK, 'orchestrator')?.key, 'mailbox:2');
  store.clearWarden(HOME, TASK);
});

test('guard selects the declared home and rejects an unsupported journal schema', async () => {
  const { ROOT } = mailbox();
  const MIXED_ROOT = path.join(ROOT, 'mixed-reader-host');
  const MIXED_HOME = path.join(ROOT, 'mixed-reader-declared-home');
  const MIXED_TASK = 'guard-mixed-t20260909-170100';
  writeHostConfig(MIXED_ROOT);
  const mixedSetup = captureSplit(() => {
    createClaudeTask(MIXED_HOME, { id: MIXED_TASK, title: 'newer guard writer', owner: SESSION });
    return store.taskFile(MIXED_HOME, MIXED_TASK);
  });
  const mixedFile = mixedSetup.value;
  const mixedMeta = JSON.parse(readFileSync(mixedFile, 'utf8'));
  mixedMeta.participants[0].metadata.mechanismVersion = '0.6.0';
  mixedMeta.participants[0].brandNewField = true;
  writeFileSync(mixedFile, JSON.stringify(mixedMeta, null, 2) + '\n');
  const mixedHost = createStandaloneHost({ cwd: MIXED_ROOT, binPath: BIN, version: '0.5.0' });
  await runPromptobus(['guard'], {
    host: mixedHost,
    cwd: MIXED_ROOT,
    env: {
      ...process.env,
      PROMPTOBUS_HOME: MIXED_HOME,
      PROMPTOBUS_TASK: MIXED_TASK,
      PROMPTOBUS_ROLE: 'orchestrator',
      CLAUDE_CODE_SESSION_ID: SESSION,
    },
    input: Readable.from([
      JSON.stringify({
        session_id: SESSION,
        cwd: MIXED_ROOT,
        hook_event_name: 'Stop',
        stop_hook_active: false,
      }),
    ]),
  });
  let mixedDiagnosis = null;
  try {
    store.bus(MIXED_HOME).readTask(MIXED_TASK);
  } catch (e) {
    mixedDiagnosis = e;
  }
  assert.notEqual(mixedHost.promptobusHome(), MIXED_HOME);
  assert.equal(mixedDiagnosis?.code, 'schema-version-unsupported');
  assert.ok(mixedDiagnosis.message.includes('written by mechanism 0.6.0'));
  assert.ok(
    mixedDiagnosis.message.includes(`this session runs ${mixedHost.version}`),
    `${mixedDiagnosis?.code ?? mixedDiagnosis?.constructor?.name} · ${mixedDiagnosis?.message}`,
  );
});

test('CLI returns two turns per mailbox state and resets on change or drain', () => {
  const { HOME, send, cli, MARK_FILE } = mailbox();
  const clean = cli();
  assert.partialDeepStrictEqual(clean, { status: 0, stdout: '', stderr: '' });
  assert.ok(!existsSync(MARK_FILE));

  send('question', 'which event contract?');
  const blocked = cli();
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.equal(blocked.stdout, '');
  assert.ok(blocked.stderr.startsWith(`${GUARD_MARK}: `));
  assert.match(blocked.stderr, /mailbox has 1/);
  assert.ok(!/\u001b\[/.test(blocked.stderr));
  assert.ok(!/[✖⚠✔]/.test(blocked.stderr), JSON.stringify(blocked.stderr));
  assert.ok(blocked.stderr.includes(`PROMPTOBUS_HOME=${HOME}`));
  assert.ok(blocked.stderr.includes(`task=${TASK}`));
  assert.ok(blocked.stderr.includes('address=orchestrator'), blocked.stderr);
  assert.equal(store.countInbox(HOME, TASK, 'orchestrator'), 1);

  assert.equal(GUARD_BLOCK_LIMIT, 2);
  const again = cli();
  assert.equal(again.status, 2, again.stderr);
  const third = cli();
  const thirdSaid = heirSaid(third);
  assert.equal(third.status, 0, third.stderr);
  assert.match(thirdSaid?.systemMessage ?? '', /lets the turn through/);
  assert.match(thirdSaid?.systemMessage ?? '', /returned 2/);
  assert.equal(third.stderr, '');
  const fourth = cli();
  assert.equal(fourth.status, 0, fourth.stderr);

  send('status', 'and this arrived while the model was working');
  const changed = cli();
  assert.equal(changed.status, 2, changed.stderr);
  assert.match(changed.stderr, /mailbox has 2/);

  const turnWas = store.markTurn(HOME, TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');
  store.readInbox(HOME, TASK, 'orchestrator');
  const cleared = cli();
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(cleared.stderr, '');
  assert.ok(!existsSync(MARK_FILE), `status=${cleared.status} ${cleared.stderr}`);
  assert.ok(
    store.lastTurnAt(HOME, TASK, 'orchestrator') > Date.parse(turnWas),
    `${store.lastTurnAt(HOME, TASK, 'orchestrator')} vs ${Date.parse(turnWas)}`,
  );
  send('status', 'after a clean pass');
  assert.equal(cli().status, 2);
  store.readInbox(HOME, TASK, 'orchestrator');
  cli();
});

test('Stop saves the owner transcript and session together', () => {
  const { ROOT, HOME, stopEvent, asHook } = mailbox();
  asHook(stopEvent());
  const seenTranscript = store.readTranscript(HOME, TASK, 'orchestrator');
  assert.equal(seenTranscript?.path, path.join(ROOT, 'transcript.jsonl'));
  assert.equal(seenTranscript?.session, SESSION);
});

test('Stop without identity cannot consume the owner turn or replace the contact', () => {
  const { ROOT, HOME, stopEvent, asHook } = mailbox();
  const NOID_STOP_TASK = 'noid-stop-t20260926-040000';
  const NOID_STOP_SOCK = path.join(ROOT, 'noid-stop.sock');
  createClaudeTask(HOME, { id: NOID_STOP_TASK, title: 'no identity on Stop', owner: 'sess-noid-owner-1' });
  store.upsertParticipant(HOME, NOID_STOP_TASK, claudeParticipant('worker:api', { name: 'w-noid-stop' }));
  store.sendMessage(HOME, NOID_STOP_TASK, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'unread' });
  store.writeWake(HOME, NOID_STOP_TASK, 'orchestrator', {
    socket: NOID_STOP_SOCK,
    token: 't',
    session: 'sess-noid-owner-1',
  });
  const noidStopTurnWas = store.markTurn(HOME, NOID_STOP_TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');
  const noidStopEnv = {
    PROMPTOBUS_TASK: NOID_STOP_TASK,
    CLAUDE_CODE_MESSAGING_SOCKET: path.join(ROOT, 'noid-thief.sock'),
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
  };
  const noidStop = asHook(stopEvent(null), noidStopEnv);
  assert.partialDeepStrictEqual(noidStop, { status: 0, stdout: '', stderr: '' });
  assert.equal(store.readWake(HOME, NOID_STOP_TASK, 'orchestrator')?.socket, NOID_STOP_SOCK);
  assert.equal(store.readTranscript(HOME, NOID_STOP_TASK, 'orchestrator'), null);
  store.readInbox(HOME, NOID_STOP_TASK, 'orchestrator');
  const noidStopClean = asHook(stopEvent(null), noidStopEnv);
  assert.partialDeepStrictEqual(noidStopClean, { status: 0, stdout: '', stderr: '' });
  assert.equal(
    store.lastTurnAt(HOME, NOID_STOP_TASK, 'orchestrator'),
    Date.parse(noidStopTurnWas),
    `status=${noidStopClean.status} mark ${store.lastTurnAt(HOME, NOID_STOP_TASK, 'orchestrator')} vs ${Date.parse(noidStopTurnWas)}`,
  );
  store.closeTask(HOME, NOID_STOP_TASK);
});

test('SessionStart records the owner transcript without blocking and refuses strangers', () => {
  const { SB, ROOT, HOME, send, MARK_FILE, asHook } = mailbox();
  send('status', 'before the session started');

  const start = (session_id, file) =>
    asHook(
      JSON.stringify({ session_id, transcript_path: path.join(ROOT, file), cwd: SB, hook_event_name: 'SessionStart' }),
    );
  const result = start(SESSION, 'session-start.jsonl');
  assert.partialDeepStrictEqual(result, { status: 0, stdout: '', stderr: '' });
  const owner = store.readTranscript(HOME, TASK, 'orchestrator');
  assert.equal(owner?.path, path.join(ROOT, 'session-start.jsonl'));
  assert.equal(owner?.session, SESSION);
  assert.ok(!existsSync(MARK_FILE));
  store.readInbox(HOME, TASK, 'orchestrator');
  for (const [session, file] of [
    ['sess-not-the-owner-7777', 'foreign-start.jsonl'],
    [null, 'noid-start.jsonl'],
  ]) {
    const attempt = start(session, file);
    assert.equal(attempt.status, 0, attempt.stderr);
    assert.equal(attempt.stderr, '');
    if (session === null) assert.equal(attempt.stdout, '');
    assert.deepEqual(store.readTranscript(HOME, TASK, 'orchestrator'), owner, file);
  }
});

test('a blocked transcript slot cannot redirect the successor hint', () => {
  const { SB, ROOT, HOME, asHook } = mailbox();
  const slotTask = 'guard-slot-t20260926-010000';
  const hintTask = 'guard-hint-t20260926-010001';
  const slotSession = 'sess-slot-ownerless-1';
  createClaudeTask(HOME, { id: slotTask, title: 'transcript slot' });
  createClaudeTask(HOME, { id: hintTask, title: 'a hint to the successor', owner: 'sess-hint-owner-dead' });
  store.upsertParticipant(HOME, hintTask, claudeParticipant('worker:api'));
  store.sendMessage(HOME, hintTask, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'for the hint' });
  store.writeWake(HOME, hintTask, 'orchestrator', {
    socket: path.join(ROOT, 'slot-dead.sock'),
    token: 't',
    session: 'sess-hint-owner-dead',
  });
  const slotFile = path.join(
    store.taskDir(HOME, slotTask),
    'waits',
    `${store.addrDir('orchestrator')}.transcript.json`,
  );
  mkdirSync(path.dirname(slotFile), { recursive: true });
  mkdirSync(slotFile);
  const slotStart = asHook(
    JSON.stringify({
      session_id: slotSession,
      transcript_path: path.join(ROOT, 'slot-refused.jsonl'),
      cwd: SB,
      hook_event_name: 'SessionStart',
    }),
    { PROMPTOBUS_TASK: slotTask },
  );
  assert.equal(slotStart.status, 0, slotStart.stderr);
  assert.equal(slotStart.stderr, '');
  assert.ok(
    slotStart.stdout.includes(hintTask),
    `status=${slotStart.status} out=${JSON.stringify(slotStart.stdout)} err=${JSON.stringify(slotStart.stderr)}`,
  );
  store.closeTask(HOME, slotTask);
  store.closeTask(HOME, hintTask);
});

test('a failed transcript write still hands over the socket and marks turn end', () => {
  const { ROOT, HOME, stopEvent, asHook } = mailbox();
  store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  const transcriptSlot = path.join(
    store.taskDir(HOME, TASK),
    'waits',
    `${store.addrDir('orchestrator')}.transcript.json`,
  );
  rmSync(transcriptSlot, { force: true });
  mkdirSync(transcriptSlot, { recursive: true });
  const refusedTurnWas = store.markTurn(HOME, TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');

  const refusedSocket = path.join(ROOT, 'refused-transcript.sock');
  const refused = asHook(stopEvent(), {
    CLAUDE_CODE_MESSAGING_SOCKET: refusedSocket,
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
  });
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(store.readWake(HOME, TASK, 'orchestrator')?.socket, refusedSocket);
  assert.ok(store.lastTurnAt(HOME, TASK, 'orchestrator') > Date.parse(refusedTurnWas));
  rmSync(transcriptSlot, { recursive: true, force: true });
});

test('unbound CLI at the root advises but never blocks', { skip: socketSkip }, () => {
  const { HOME, send, cli } = mailbox();
  store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  send('result', 'waiting for the owner');
  const unbound = cli({ PROMPTOBUS_TASK: '', CLAUDE_CODE_SESSION_ID: 'sess-postoronnyaya-9999' });
  const unboundText = heirSaid(unbound)?.systemMessage ?? '';
  assert.equal(unbound.status, 0, unbound.stderr);
  assert.equal(unbound.stderr, '');
  assert.ok(!unbound.stderr.includes(GUARD_MARK));
  assert.ok(unboundText.includes(WARDEN_MARK));
  assert.ok(
    unboundText.includes(TASK),
    `status=${unbound.status} out=${JSON.stringify(unbound.stdout)} err=${JSON.stringify(unbound.stderr)}`,
  );
});

test('disk binding identifies the owner while a foreign session passes silently', () => {
  const { HOME, send, cli } = mailbox();
  send('result', 'waiting for the owner');
  store.bindSession(HOME, TASK, SESSION);
  const bound = cli({ PROMPTOBUS_TASK: '' });
  assert.equal(bound.status, 2, bound.stderr);
  assert.ok(bound.stderr.includes(`task=${TASK}`), bound.stderr);

  const foreign = cli({ CLAUDE_CODE_SESSION_ID: 'sess-chuzhaya-3333' });
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.equal(foreign.stderr, '');
});

test('worker arguments override foreign identity and roleless hooks cannot consume worker mail', () => {
  const { SB, ROOT, HOME, send, STUB, stopEvent } = mailbox();
  const WORKER_SESSION = 'sess-worker-2222';
  const ALIEN_ENV = {
    PROMPTOBUS_ROLE: 'worker:sosed',
    PROMPTOBUS_TASK: 'chuzhaya-t20260101-000000',
    PROMPTOBUS_HOME: path.join(ROOT, 'chuzhoy-dom'),
  };
  const asWorker = (role = 'worker:api', { args = true } = {}) =>
    spawnSync(
      process.execPath,
      [BIN, 'promptobus', 'guard', ...(args && role ? ['--role', role, '--task', TASK, '--home', HOME] : [])],
      {
        cwd: SB,
        input: stopEvent(WORKER_SESSION),
        env: Object.fromEntries(
          Object.entries({
            ...process.env,
            PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
            ...(args ? ALIEN_ENV : { PROMPTOBUS_HOME: HOME, PROMPTOBUS_TASK: TASK, PROMPTOBUS_ROLE: role }),
          }).filter(([k, v]) => k !== 'CLAUDE_CODE_SESSION_ID' && v !== ''),
        ),
        encoding: 'utf8',
      },
    );
  store.sendMessage(HOME, TASK, { from: 'orchestrator', to: 'worker:api', type: 'review', body: 'close the note' });
  const workerBlocked = asWorker();

  assert.ok(!workerBlocked.stderr.includes('worker:sosed'), workerBlocked.stderr);
  assert.equal(workerBlocked.status, 2, workerBlocked.stderr);
  assert.match(workerBlocked.stderr, /mailbox has 1/);
  assert.ok(workerBlocked.stderr.includes('address=worker:api'), workerBlocked.stderr);
  assert.equal(store.boundTaskId(HOME, WORKER_SESSION), null);
  const workerTurnWas = store.markTurn(HOME, TASK, 'worker:api', '2020-01-01T00:00:00.000Z');
  store.readInbox(HOME, TASK, 'worker:api');
  send('status', 'closed the note');
  const workerClean = asWorker();
  assert.equal(workerClean.status, 0, workerClean.stderr);
  assert.equal(workerClean.stderr, '');
  assert.ok(
    store.lastTurnAt(HOME, TASK, 'worker:api') > Date.parse(workerTurnWas),
    `status=${workerClean.status} ${workerClean.stderr}` +
      ` · ${store.lastTurnAt(HOME, TASK, 'worker:api')} vs ${Date.parse(workerTurnWas)}`,
  );
  store.sendMessage(HOME, TASK, { from: 'orchestrator', to: 'worker:api', type: 'review', body: 'second note' });
  const byEnv = asWorker('worker:api', { args: false });
  assert.equal(byEnv.status, 2, byEnv.stderr);
  assert.ok(byEnv.stderr.includes('address=worker:api'), byEnv.stderr);
  const roleless = asWorker('', { args: false });
  assert.equal(roleless.status, 0, roleless.stderr);
  assert.equal(roleless.stderr, '');
  assert.equal(
    store.countInbox(HOME, TASK, 'worker:api'),
    1,
    `status=${roleless.status} ${roleless.stderr} · unread for worker:api ${store.countInbox(HOME, TASK, 'worker:api')}`,
  );
  store.readInbox(HOME, TASK, 'worker:api');
});

test('unanswered reviews survive reading, status and turn boundaries until a reply', async () => {
  const { HOME, quietHost } = mailbox();
  const OWING = 'dolg-t20260912-190000';
  createClaudeTask(HOME, { id: OWING, title: 'an answer debt', owner: SESSION });
  store.upsertParticipant(
    HOME,
    OWING,
    claudeParticipant('worker:mute', {
      name: `a2a-${OWING}-mute`,
      started: '2026-09-12T19:00:00.000Z',
    }),
  );
  const mute = guardVerdict(HOME, OWING, 'worker:mute');
  assert.equal(mute?.key, 'unanswered:2026-09-12T19:00:00.000Z');
  assert.match(mute.reason, /nothing has gone out on the bus/);
  store.sendMessage(HOME, OWING, { from: 'worker:mute', to: 'orchestrator', type: 'status', body: 'took it' });
  assert.equal(guardVerdict(HOME, OWING, 'worker:mute'), null);
  store.sendMessage(HOME, OWING, {
    from: 'orchestrator',
    to: 'worker:mute',
    type: 'status',
    body: 'for your information',
  });
  store.readInbox(HOME, OWING, 'worker:mute');
  assert.equal(guardVerdict(HOME, OWING, 'worker:mute'), null);
  store.sendMessage(HOME, OWING, { from: 'orchestrator', to: 'worker:mute', type: 'question', body: 'and like this?' });
  const asked = store.readInbox(HOME, OWING, 'worker:mute');
  const askedAt = asked.messages[asked.messages.length - 1].ts;
  assert.equal(guardVerdict(HOME, OWING, 'worker:mute')?.key, `unanswered:${askedAt}`);
  store.sendMessage(HOME, OWING, {
    from: 'orchestrator',
    to: 'worker:mute',
    type: 'status',
    body: 'and more for your information',
  });
  store.readInbox(HOME, OWING, 'worker:mute');
  assert.equal(guardVerdict(HOME, OWING, 'worker:mute')?.key, `unanswered:${askedAt}`);
  store.upsertParticipant(HOME, OWING, claudeParticipant('worker:other', { name: `a2a-${OWING}-other` }));
  store.sendMessage(HOME, OWING, { from: 'worker:other', to: 'orchestrator', type: 'result', body: 'result' });
  store.readInbox(HOME, OWING, 'orchestrator');
  assert.equal(guardVerdict(HOME, OWING, 'orchestrator'), null);
  const muteLine = (out) => out.split('\n').find((l) => l.includes('worker:mute')) ?? '';
  const beforeTurn = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
  assert.ok(!beforeTurn.out.includes(UNANSWERED_MARK), beforeTurn.out);
  store.markTurn(HOME, OWING, 'worker:mute');
  const afterTurn = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
  assert.ok(afterTurn.out.includes(`${UNANSWERED_MARK} since ${askedAt}`));
  assert.ok(!afterTurn.out.includes(`SILENT since ${askedAt}`), afterTurn.out);
  assert.ok(!/the session is alive/.test(muteLine(afterTurn.out)));
  assert.ok(!/respawn/.test(muteLine(afterTurn.out)));
  assert.ok(muteLine(afterTurn.out).includes(`session state "a2a-${OWING}-mute" is unknown`), muteLine(afterTurn.out));
  store.sendMessage(HOME, OWING, { from: 'orchestrator', to: 'worker:mute', type: 'question', body: 'new, unread' });
  const withUnread = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
  assert.ok(muteLine(withUnread.out).includes('unread 1'));
  assert.ok(!muteLine(withUnread.out).includes(UNANSWERED_MARK), muteLine(withUnread.out));
  const againRead = store.readInbox(HOME, OWING, 'worker:mute');
  const againAt = againRead.messages[againRead.messages.length - 1].ts;
  store.markTurn(HOME, OWING, 'worker:mute');
  const drained = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
  assert.ok(muteLine(drained.out).includes(`${UNANSWERED_MARK} since ${againAt}`), muteLine(drained.out));
});

test('a short session ID admits only its full owner and logs a foreign refusal', () => {
  const { SB, ROOT, HOME, STUB } = mailbox();
  const OWN_SHORT = 'e8c5be23';
  const OWN_FULL = 'e8c5be23-dfef-4d20-bd96-e2a40a366b97';
  const ALIEN_SESSION = '7f3a01bc-2210-4f61-9a0e-1c4d5e6f7a8b';
  const CHUZHOY = 'chuzhoy-t20260903-020000';
  createClaudeTask(HOME, { id: CHUZHOY, title: 'an address held by another session', owner: SESSION });
  store.upsertParticipant(HOME, CHUZHOY, claudeParticipant('worker:api', { name: 'w-ch', session: OWN_SHORT }));
  store.writeWake(HOME, CHUZHOY, 'worker:api', {
    socket: path.join(ROOT, 'svoy.sock'),
    token: 't',
    session: OWN_FULL,
  });
  store.markTurn(HOME, CHUZHOY, 'worker:api', '2020-01-01T00:00:00.000Z');
  store.sendMessage(HOME, CHUZHOY, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'piece' });
  const guardSession = (session_id) =>
    spawnSync(
      process.execPath,
      [BIN, 'promptobus', 'guard', '--role', 'worker:api', '--task', CHUZHOY, '--home', HOME],
      {
        cwd: SB,
        input: JSON.stringify({ session_id, cwd: SB, hook_event_name: 'Stop' }),
        env: { ...process.env, PATH: `${STUB}${path.delimiter}${process.env.PATH}` },
        encoding: 'utf8',
      },
    );
  const alienGuard = guardSession(ALIEN_SESSION);
  assert.equal(alienGuard.status, 0, alienGuard.stderr);
  assert.equal(alienGuard.stderr, '');
  assert.equal(store.readWake(HOME, CHUZHOY, 'worker:api')?.socket, path.join(ROOT, 'svoy.sock'));
  assert.equal(
    store.lastTurnAt(HOME, CHUZHOY, 'worker:api'),
    Date.parse('2020-01-01T00:00:00.000Z'),
    `status=${alienGuard.status} ${alienGuard.stderr}` + ` · mark ${store.lastTurnAt(HOME, CHUZHOY, 'worker:api')}`,
  );
  assert.ok(
    store
      .tailWardenLog(HOME, CHUZHOY, 10)
      .some((l) => l.includes('turn-end mark for address worker:api is refused') && l.includes(ALIEN_SESSION)),
    store.tailWardenLog(HOME, CHUZHOY, 5).join('\n') || '(log empty)',
  );
  const ownGuard = guardSession(OWN_FULL);
  assert.equal(ownGuard.status, 2, ownGuard.stderr);
  assert.match(ownGuard.stderr, /mailbox has 1/);
});

test('hook wake record takes the full session from stdin', () => {
  const { SB, ROOT, HOME, STUB } = mailbox();
  const OWN_FULL = 'e8c5be23-dfef-4d20-bd96-e2a40a366b97';
  const SDACHA = 'sdacha-t20260903-030000';
  const SDACHA_SOCK = path.join(ROOT, 'sdacha.sock');
  createClaudeTask(HOME, { id: SDACHA, title: 'a contact point from the hook', owner: SESSION });
  store.upsertParticipant(HOME, SDACHA, claudeParticipant('worker:api', { name: 'w-sd' }));
  const handedOver = spawnSync(
    process.execPath,
    [BIN, 'promptobus', 'guard', '--role', 'worker:api', '--task', SDACHA, '--home', HOME],
    {
      cwd: SB,
      input: JSON.stringify({ session_id: OWN_FULL, cwd: SB, hook_event_name: 'Stop' }),
      env: Object.fromEntries(
        Object.entries({
          ...process.env,
          PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
          CLAUDE_CODE_MESSAGING_SOCKET: SDACHA_SOCK,
          CLAUDE_CODE_MESSAGING_TOKEN: 'sd',
        }).filter(([k]) => k !== 'CLAUDE_CODE_SESSION_ID'),
      ),
      encoding: 'utf8',
    },
  );
  assert.equal(handedOver.status, 0, handedOver.stderr);
  assert.equal(store.readWake(HOME, SDACHA, 'worker:api')?.session, OWN_FULL);
  assert.equal(store.readWake(HOME, SDACHA, 'worker:api')?.socket, SDACHA_SOCK);
});

test('fresh tasks count from zero and closed tasks pass through', () => {
  const { HOME, cli } = mailbox();
  const FRESH = 'guard-fresh-t20260829-130000';
  createClaudeTask(HOME, { id: FRESH, title: 'the counter starts from nothing', owner: SESSION });
  store.upsertParticipant(HOME, FRESH, claudeParticipant('worker:api', { name: WORKER_NAME }));
  store.sendMessage(HOME, FRESH, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'result' });
  const fresh = cli({ PROMPTOBUS_TASK: FRESH });
  assert.equal(fresh.status, 2, fresh.stderr);
  assert.match(fresh.stderr, /mailbox has 1/);
  assert.ok(existsSync(guardMarkFile(HOME, FRESH, 'orchestrator')), `status=${fresh.status} ${fresh.stderr}`);

  store.closeTask(HOME, FRESH);
  const closed = cli({ PROMPTOBUS_TASK: FRESH });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.stderr, '');
});

test('outside the workspace guard exits silently', () => {
  const {} = mailbox();
  const NOWHERE = makeSandbox('promptobus-promptobus-guard-nowhere-');
  const homeless = spawnSync(process.execPath, [BIN, 'guard'], {
    cwd: NOWHERE,
    env: Object.fromEntries(
      Object.entries({ ...process.env, CLAUDE_CODE_SESSION_ID: SESSION }).filter(
        ([k]) =>
          !['PROMPTOBUS_HOME', 'PROMPTOBUS_TASK', 'PROMPTOBUS_ROLE', ['A', 'TI_AGENTS_ROOT'].join('')].includes(k),
      ),
    ),
    encoding: 'utf8',
  });
  assert.partialDeepStrictEqual(homeless, { status: 0, stdout: '', stderr: '' });
});

test('guard settings resolve installed and Windows commands with separate event keys', () => {
  const { SB, ROOT } = mailbox();
  const PACK_BIN = path.join(here, '..', 'bin', 'promptobus.js');
  const layoutHost = createStandaloneHost({ cwd: ROOT, binPath: PACK_BIN });
  const guardRoot = path.join(SB, 'guard-root');
  writeHostConfig(guardRoot);
  const plantedBin = path.join(guardRoot, 'node_modules', 'promptobus', 'bin', 'promptobus.js');
  mkdirSync(path.dirname(plantedBin), { recursive: true });
  writeFileSync(plantedBin, '// stub entry\n');
  const plantedHost = createStandaloneHost({ cwd: guardRoot, binPath: plantedBin });
  assert.ok(
    guardHookSettings(plantedHost)[GUARD_HOOK_EVENT][0].hooks[0].command.includes(`"${plantedBin}"`),
    guardHookSettings(plantedHost)[GUARD_HOOK_EVENT][0].hooks[0].command,
  );

  const section = guardHookSettings(layoutHost);
  const group = section[GUARD_HOOK_EVENT][0];
  assert.equal(Object.keys(section).length, 2);
  assert.equal(section[GUARD_HOOK_EVENT].length, 1);
  assert.equal(section[GUARD_START_EVENT].length, 1);
  assert.equal(group.matcher, undefined);
  assert.equal(group.hooks.length, 1);
  assert.equal(section[GUARD_START_EVENT][0].hooks[0].command, group.hooks[0].command);
  assert.equal(group.hooks[0].type, 'command');
  assert.equal(group.hooks[0].command, `"${process.execPath}" "${PACK_BIN}" promptobus guard`, group.hooks[0].command);

  const winIdentity = {
    address: 'worker:space value',
    taskId: 'task space',
    home: 'C:\\Users\\A\\promptobus home',
  };
  const winCommand = guardHookSettings(layoutHost, winIdentity, 'win32')[GUARD_HOOK_EVENT][0].hooks[0].command;
  assert.equal(
    winCommand,
    `"${process.execPath}" "${PACK_BIN}" promptobus guard --role "worker:space value" --task "task space" --home "C:\\Users\\A\\promptobus home"`,
  );

  assert.equal(typeof group.hooks[0].command, 'string');
  assert.ok(group.hooks[0].command.includes('guard'), group.hooks[0].command);
});

test('Stop uses session_id, appends private throughput and tolerates malformed manual input', () => {
  const { HOME, send, cli, stopEvent, asHook } = mailbox();
  store.bindSession(HOME, TASK, SESSION);
  send('question', 'a live hook run');
  const hookRun = asHook(stopEvent());
  assert.equal(hookRun.status, 2, hookRun.stderr);
  assert.ok(hookRun.stderr.includes(GUARD_MARK));
  assert.equal(
    hookRun.stdout,
    '',
    `status=${hookRun.status} out=${JSON.stringify(hookRun.stdout)} err=${hookRun.stderr}`,
  );

  assert.ok(hookRun.stderr.includes(`task=${TASK}`), hookRun.stderr);
  const throughputHook = asHook(
    JSON.stringify({
      ...JSON.parse(stopEvent()),
      generation_id: 'sess-guard-1111',
      loop_count: 0,
      output_tokens: 184,
    }),
    { PROMPTOBUS_ROLE: 'worker:api' },
  );
  const workerAfterHook = store.participantOf(store.readTask(HOME, TASK), 'worker:api');
  const throughputFile = throughputSidecarFile(HOME, TASK, 'worker:api');
  const throughput = readThroughputSidecar(HOME, TASK, 'worker:api');
  assert.equal(throughputHook.status, 0, throughputHook.stderr);
  assert.equal(throughput?.outputTokens, 184);
  assert.equal(throughput?.generationDurationSec, null);
  assert.equal(throughput?.tokensPerSecond, null);
  assert.equal(workerAfterHook?.metadata?.throughput, undefined);
  assert.equal(
    statSync(throughputFile).mode & 0o777,
    0o600,
    `status=${throughputHook.status} sidecar=${JSON.stringify(throughput)} metadata=${JSON.stringify(workerAfterHook?.metadata?.throughput)}`,
  );
  const boundByEvent = asHook(stopEvent(), { PROMPTOBUS_TASK: '' });
  assert.equal(boundByEvent.status, 2, boundByEvent.stderr);
  assert.ok(boundByEvent.stderr.includes(`task=${TASK}`), boundByEvent.stderr);

  send('status', 'second — the state has changed');
  const noPayload = cli({}, 'not json at all');
  assert.equal(noPayload.status, 2, noPayload.stderr);
  assert.ok(noPayload.stderr.includes(GUARD_MARK), noPayload.stderr);
  store.readInbox(HOME, TASK, 'orchestrator');
});

test('foreign Stop cannot reuse the owner binding', { skip: socketSkip }, () => {
  const { HOME, send, stopEvent, asHook } = mailbox();
  store.bindSession(HOME, TASK, SESSION);
  store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  send('result', 'waiting for the owner');
  const wrongSession = asHook(stopEvent('sess-postoronnyaya-9999'), { PROMPTOBUS_TASK: '' });
  const wrongText = heirSaid(wrongSession)?.systemMessage ?? '';
  assert.equal(wrongSession.status, 0, wrongSession.stderr);
  assert.equal(wrongSession.stderr, '');
  assert.ok(wrongText.includes(WARDEN_MARK));
  assert.ok(wrongText.includes(TASK), `status=${wrongSession.status} out=${JSON.stringify(wrongSession.stdout)}`);
});

test('guard counters use separate Windows-safe names under waits', () => {
  const { HOME, MARK_FILE } = mailbox();
  assert.equal(path.dirname(MARK_FILE), path.join(store.taskDir(HOME, TASK), 'waits'));
  const workerMark = guardMarkFile(HOME, TASK, 'worker:api');
  assert.equal(path.basename(MARK_FILE), 'orchestrator.guard.json');
  assert.equal(
    path.basename(workerMark),
    'worker-api.guard.json',
    `${path.basename(MARK_FILE)} · ${path.basename(workerMark)}`,
  );
});

test('guard leaves adjacent journal layouts untouched', () => {
  const { ROOT, STUB } = mailbox();
  const MIG_ROOT = path.join(ROOT, 'ne-dvigay');
  writeHostConfig(MIG_ROOT);
  const MIG_LEFTOVER = path.join(MIG_ROOT, 'unrelated', 'mail');
  const MIG_TASK = 'guard-migr-t20260902-100000';
  mkdirSync(path.join(MIG_LEFTOVER, 'tasks'), { recursive: true });
  writeFileSync(path.join(MIG_LEFTOVER, 'tasks', 'untouched.json'), 'unrelated bytes');
  const beforeGuard = readdirSync(path.join(MIG_LEFTOVER, 'tasks')).sort();

  const migRun = spawnSync(process.execPath, [BIN, 'guard'], {
    cwd: MIG_ROOT,
    env: {
      ...process.env,
      PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
      PROMPTOBUS_HOME: path.join(MIG_ROOT, '.promptobus'),
      PROMPTOBUS_TASK: MIG_TASK,
      PROMPTOBUS_ROLE: 'orchestrator',
      CLAUDE_CODE_SESSION_ID: SESSION,
    },
    input: JSON.stringify({ session_id: SESSION, cwd: MIG_ROOT }),
    encoding: 'utf8',
  });

  assert.ok(existsSync(MIG_LEFTOVER));
  assert.equal(
    readdirSync(path.join(MIG_LEFTOVER, 'tasks')).sort().join(','),
    beforeGuard.join(','),
    `legacy ${existsSync(MIG_LEFTOVER) ? 'kept' : 'gone'} · guard ${migRun.status} ${migRun.stderr}`,
  );
  assert.equal(migRun.status, 0, migRun.stderr);
  assert.ok(
    !migRun.stderr.includes(GUARD_MARK),
    `code ${migRun.status} · out «${migRun.stdout.trim()}» · err «${migRun.stderr.trim()}»`,
  );
});

test('explicit home wins over an unrelated adjacent directory', () => {
  const { ROOT, STUB } = mailbox();
  const BOTH_ROOT = path.join(ROOT, 'oba-kornya');
  writeHostConfig(BOTH_ROOT);
  const BOTH_HOME = path.join(BOTH_ROOT, '.promptobus');
  const BOTH_TASK = 'guard-oba-t20260902-101000';
  createClaudeTask(BOTH_HOME, { id: BOTH_TASK, title: 'both roots at once', owner: SESSION });
  store.upsertParticipant(BOTH_HOME, BOTH_TASK, claudeParticipant('worker:api', { name: WORKER_NAME }));
  store.sendMessage(BOTH_HOME, BOTH_TASK, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'unread mail in the new root',
  });
  mkdirSync(path.join(BOTH_ROOT, 'unrelated', 'mail', 'tasks'), { recursive: true });

  const bothRun = spawnSync(process.execPath, [BIN, 'guard'], {
    cwd: BOTH_ROOT,
    env: {
      ...process.env,
      PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
      PROMPTOBUS_HOME: BOTH_HOME,
      PROMPTOBUS_TASK: BOTH_TASK,
      PROMPTOBUS_ROLE: 'orchestrator',
      CLAUDE_CODE_SESSION_ID: SESSION,
    },
    input: JSON.stringify({ session_id: SESSION, cwd: BOTH_ROOT }),
    encoding: 'utf8',
  });

  assert.equal(bothRun.status, 2, bothRun.stderr);
  assert.match(bothRun.stderr, /mailbox has 1/);
  assert.equal(
    store.countInbox(BOTH_HOME, BOTH_TASK, 'orchestrator'),
    1,
    `code ${bothRun.status} · out «${bothRun.stdout.trim()}» · err «${bothRun.stderr.trim()}»` +
      ` · unread ${store.countInbox(BOTH_HOME, BOTH_TASK, 'orchestrator')}`,
  );
  assert.ok(existsSync(path.join(BOTH_ROOT, 'unrelated', 'mail')));
  assert.ok(existsSync(BOTH_HOME));
});

test('successor probes only suitable contacts and leaves ownership for manual recovery', async () => {
  const { ROOT, quietHost } = mailbox();
  const CONTACT_ROOT = path.join(ROOT, 'contact-root');
  mkdirSync(CONTACT_ROOT);
  const CONTACT_HOME = path.join(CONTACT_ROOT, '.promptobus');
  const CONTACT_TASK = 'contact-t20261006-100000';
  const PREVIOUS_OWNER = 'fixture-previous-owner';
  const CURRENT_OWNER = 'fixture-current-owner';
  const UNRELATED_SESSION = 'fixture-unrelated-chat';
  createClaudeTask(CONTACT_HOME, { id: CONTACT_TASK, title: 'changed owner contact', owner: PREVIOUS_OWNER });
  store.upsertParticipant(CONTACT_HOME, CONTACT_TASK, claudeParticipant('worker:fixture', { name: 'fixture-worker' }));
  store.claimOwnership(CONTACT_HOME, CONTACT_TASK, CURRENT_OWNER);
  store.sendMessage(CONTACT_HOME, CONTACT_TASK, {
    from: 'worker:fixture',
    to: 'orchestrator',
    type: 'result',
    body: 'unread fixture result',
  });
  const currentContact = path.join(CONTACT_ROOT, 'current.sock');
  writeFileSync(currentContact, 'fixture live contact');
  store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', {
    socket: currentContact,
    session: CURRENT_OWNER,
    token: 't',
  });
  let contactProbes = [];
  const stoppedContactProbe = async (socket) => {
    contactProbes.push(socket);
    return { dead: true, error: 'ECONNREFUSED' };
  };
  const contactStart = { hook_event_name: 'SessionStart' };
  const contactHint = (id = UNRELATED_SESSION, probe = stoppedContactProbe, host) =>
    successorHint({ home: CONTACT_HOME }, CONTACT_ROOT, id, contactStart, probe, host);
  const currentLiveHint = await contactHint();
  assert.equal(currentLiveHint, null);
  assert.equal(contactProbes.length, 0, JSON.stringify({ currentLiveHint, contactProbes }));
  const previousContact = path.join(CONTACT_ROOT, 'previous.sock');
  writeFileSync(previousContact, 'fixture stopped contact');
  for (const [name, socket, session] of [
    ['missing previous contact', path.join(CONTACT_ROOT, 'missing.sock'), PREVIOUS_OWNER],
    ['existing previous contact', previousContact, PREVIOUS_OWNER],
    ['previous contact with turn suffix', `${previousContact}#turn`, PREVIOUS_OWNER],
    ['owner prefix is not an exact stamp', previousContact, CURRENT_OWNER.slice(0, 8)],
  ]) {
    store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', { socket, session, token: 't' });
    contactProbes = [];
    const hint = await contactHint(UNRELATED_SESSION, stoppedContactProbe, quietHost);
    assert.equal(hint, null, name);
    assert.equal(contactProbes.length, 0, JSON.stringify({ hint, contactProbes }));
  }
  store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', {
    socket: path.join(CONTACT_ROOT, 'missing-current.sock'),
    session: CURRENT_OWNER,
    token: 't',
  });
  const unavailableHint = await contactHint();
  const unavailableText = unavailableHint?.payload?.hookSpecificOutput?.additionalContext ?? '';
  assert.equal(unavailableHint?.code, 0);
  assert.ok(unavailableText.includes('contact appears unavailable'));
  assert.ok(unavailableText.includes('explicit user direction'));
  assert.ok(!/claim\s*:\s*true|take the mailbox|is dead since/.test(unavailableText));
  store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', { socket: previousContact, token: 't' });
  contactProbes = [];
  const legacyDeadHint = await contactHint('fixture-legacy-dead');
  assert.ok(legacyDeadHint?.payload?.systemMessage.includes('explicit user direction'));
  assert.equal(contactProbes.length, 1, JSON.stringify({ legacyDeadHint, contactProbes }));
  let legacyLiveProbes = 0;
  const legacyLiveHint = await contactHint('fixture-legacy-live', async () => {
    legacyLiveProbes++;
    return { dead: false, error: null };
  });
  assert.equal(legacyLiveHint, null);
  assert.equal(legacyLiveProbes, 1, JSON.stringify({ legacyLiveHint, legacyLiveProbes }));
  assert.equal(store.taskOwner(CONTACT_HOME, CONTACT_TASK), CURRENT_OWNER);
  assert.equal(
    store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator'),
    1,
    `${store.taskOwner(CONTACT_HOME, CONTACT_TASK)} · ${store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator')}`,
  );
  const formerOwner = store.claimOwnership(CONTACT_HOME, CONTACT_TASK, 'fixture-authorized-recovery');
  assert.equal(formerOwner, CURRENT_OWNER);
  assert.equal(store.taskOwner(CONTACT_HOME, CONTACT_TASK), 'fixture-authorized-recovery');
  assert.equal(store.boundTaskId(CONTACT_HOME, 'fixture-authorized-recovery'), CONTACT_TASK);
  assert.equal(
    store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator'),
    1,
    JSON.stringify({ formerOwner, owner: store.taskOwner(CONTACT_HOME, CONTACT_TASK) }),
  );
});

test('Stop names a warden exit once and distinguishes a live replacement', async (t) => {
  const { ROOT, HOME, stopEvent, asHook } = mailbox();
  const EXIT_TASK = 'guard-exit-t20260913';
  createClaudeTask(HOME, { id: EXIT_TASK, title: 'an exit mark', owner: SESSION });
  store.upsertParticipant(HOME, EXIT_TASK, claudeParticipant('worker:api', { name: 'w-exit' }));
  store.writeWardenExit(HOME, EXIT_TASK, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-13T01:05:21.473Z',
  });
  const exitRun = asHook(stopEvent(), { PROMPTOBUS_TASK: EXIT_TASK });
  const exitText = heirSaid(exitRun)?.systemMessage ?? '';
  assert.equal(exitRun.status, 0, exitRun.stderr);
  assert.ok(exitText.includes(WARDEN_MARK));
  assert.match(exitText, /promptobus warden/, exitText || JSON.stringify(exitRun));
  assert.equal(store.readWardenExit(HOME, EXIT_TASK), null);
  const { bindSharedWarden, ensureWarden } = await import(
    pathToFileURL(path.join(here, '..', 'lib', 'warden.js')).href
  );
  const releaseWardenBinding = bindSharedWarden(() => {});
  t.after(releaseWardenBinding);
  const ERASE_TASK = 'guard-erase-exit-t20260913';
  createClaudeTask(HOME, { id: ERASE_TASK, title: 'autostart does not erase the mark', owner: SESSION });
  store.writeWardenExit(HOME, ERASE_TASK, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-13T01:05:21.473Z',
  });
  ensureWarden(HOME, ERASE_TASK, { env: {}, host: createStandaloneHost(ROOT) });
  assert.notEqual(store.readWardenExit(HOME, ERASE_TASK), null);
  store.clearWarden(HOME, ERASE_TASK);
  const REPL_TASK = 'guard-repl-warden-t20260913';
  createClaudeTask(HOME, { id: REPL_TASK, title: 'a successor does not hide the mark', owner: SESSION });
  store.writeWardenExit(HOME, REPL_TASK, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-13T01:05:21.475Z',
  });
  ensureWarden(HOME, REPL_TASK, { env: {}, host: createStandaloneHost(ROOT) });

  releaseWardenBinding();
  store.claimWarden(HOME, REPL_TASK, { cli: 'successor' });
  const replRun = asHook(stopEvent(), { PROMPTOBUS_TASK: REPL_TASK });
  const replText = heirSaid(replRun)?.systemMessage ?? '';
  assert.equal(replRun.status, 0, replRun.stderr);
  assert.ok(replText.includes('sat out the overall ceiling 6 h'));
  assert.ok(replText.includes('successor is watching'));
  assert.ok(!replText.includes(WARDEN_MARK));
  assert.ok(!/promptobus warden/.test(replText), replText || JSON.stringify(replRun));
  store.clearWarden(HOME, REPL_TASK);
  store.claimWarden(HOME, EXIT_TASK, { cli: 'probe' });
  const liveRun = asHook(stopEvent(), { PROMPTOBUS_TASK: EXIT_TASK });
  assert.partialDeepStrictEqual(liveRun, { status: 0, stdout: '', stderr: '' });
  store.clearWarden(HOME, EXIT_TASK);
});

test('missing exit note warns on death and stays silent while the warden lives', () => {
  const { HOME, stopEvent, asHook } = mailbox();
  const LOOP_NOEXIT = 'guard-loop-noexit-t20260913';
  waitingTask(HOME, LOOP_NOEXIT, SESSION);
  const loopNoExitRun = asHook(stopEvent(), { PROMPTOBUS_TASK: LOOP_NOEXIT });
  assert.equal(loopNoExitRun.status, 2, loopNoExitRun.stderr);
  assert.match(loopNoExitRun.stderr, /without leaving a note/);
  assert.match(loopNoExitRun.stderr, /promptobus warden/);
  store.claimWarden(HOME, LOOP_NOEXIT, { cli: 'probe' });
  const loopNoExitLive = asHook(stopEvent(), { PROMPTOBUS_TASK: LOOP_NOEXIT });
  assert.equal(loopNoExitLive.status, 2, loopNoExitLive.stderr);
  assert.ok(
    !/without leaving a note/.test(loopNoExitLive.stderr),
    loopNoExitLive.stderr || JSON.stringify(loopNoExitLive),
  );
  store.clearWarden(HOME, LOOP_NOEXIT);
  store.readInbox(HOME, LOOP_NOEXIT, 'orchestrator');
});

for (const reset of ['live warden', 'drained inbox']) {
  test('repeated death after ' + reset + ' warns the owner again', () => {
    const { HOME, stopEvent, asHook } = mailbox();
    const task = reset === 'live warden' ? 'guard-loop-relive-t20260913' : 'guard-loop-drain-t20260913';
    waitingTask(HOME, task, SESSION);
    const stop = () => asHook(stopEvent(), { PROMPTOBUS_TASK: task });
    const first = stop();
    assert.equal(first.status, 2, first.stderr);
    assert.match(first.stderr, /without leaving a note/);
    if (reset === 'live warden') {
      store.claimWarden(HOME, task, { cli: 'relive' });
      store.clearWarden(HOME, task);
    } else {
      store.readInbox(HOME, task, 'orchestrator');
      assert.partialDeepStrictEqual(stop(), { status: 0, stdout: '', stderr: '' });
      store.sendMessage(HOME, task, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'more' });
    }
    const again = stop();
    assert.equal(again.status, 2, again.stderr);
    assert.match(again.stderr, /without leaving a note/);
  });
}

test('a live owner needs no probe and a stranger gets no advice', async () => {
  const { SB, HOME, asHeir } = mailbox();
  const LOOP_DRAIN = 'guard-loop-drain-t20260913';
  waitingTask(HOME, LOOP_DRAIN, SESSION);
  let probeCalls = 0;
  const countingProbe = async (socket) => {
    probeCalls += 1;
    return probeContactPoint(socket);
  };
  await successorHint({ home: HOME }, SB, HEIR, undefined, countingProbe);
  assert.equal(probeCalls, 0);

  const liveOwner = asHeir(HEIR);
  assert.partialDeepStrictEqual(liveOwner, { status: 0, stdout: '', stderr: '' });
});
const LIVE_ORCH = 'sess-live-orch-dddd';

for (const [task, suffix, session, at] of [
  ['wdn-dead-t20260913', '', LIVE_ORCH, '473'],
  ['wdn-turn-t20260913', '#42', LIVE_ORCH, '474'],
  ['wdn-turn-nosid-t20260913', '#7', undefined, '476'],
  ['wdn-noexit-t20260913', '', LIVE_ORCH, null],
]) {
  test('successor advice for live socket ' + task, { skip: socketSkip }, () => {
    const { HOME, asHeir } = mailbox();
    waitingTask(HOME, task, LIVE_ORCH);
    if (at)
      store.writeWardenExit(HOME, task, {
        reason: 'sat out the overall ceiling 6 h',
        at: '2026-09-13T01:05:21.' + at + 'Z',
      });
    store.writeWake(HOME, task, 'orchestrator', {
      socket: ORCH_SOCK + suffix,
      token: 't',
      ...(session ? { session } : {}),
    });
    const run = asHeir(HEIR);
    assert.equal(run.status, 0, run.stderr);
    const text = heirSaid(run)?.systemMessage ?? '';
    assert.ok(text.includes(task), text);
    if (at) assert.ok(text.includes(WARDEN_MARK), text);
    if (!suffix) assert.match(text, at ? /promptobus warden/ : /without leaving a note/);
  });
}

function waitingTask(home, id, owner) {
  createClaudeTask(home, { id, title: 'waiting for a response', owner });
  store.upsertParticipant(home, id, claudeParticipant('worker:api', { name: 'w-' + id }));
  store.sendMessage(home, id, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
}
for (const reset of ['live warden', 'drained inbox']) {
  test('successor advice repeats after ' + reset, { skip: socketSkip }, () => {
    const { HOME, asHeir } = mailbox();
    const task = reset === 'live warden' ? 'wdn-relive-t20260913' : 'wdn-drain-t20260913';
    waitingTask(HOME, task, LIVE_ORCH);
    store.writeWake(HOME, task, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });
    function advice() {
      const result = asHeir(HEIR);
      assert.equal(result.status, 0, result.stderr);
      return heirSaid(result)?.systemMessage ?? '';
    }
    const first = advice();
    assert.ok(first.includes(task), first);
    assert.match(first, /without leaving a note/);
    if (reset === 'live warden') {
      store.claimWarden(HOME, task, { cli: 'relive' });
      store.clearWarden(HOME, task);
    } else {
      store.readInbox(HOME, task, 'orchestrator');
      assert.doesNotMatch(advice(), /without leaving a note/);
      store.sendMessage(HOME, task, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'more' });
    }
    const again = advice();
    assert.ok(again.includes(task), again);
    assert.match(again, /without leaving a note/);
  });
}

test('a stranger gets advice while only the owner gets the turn back', { skip: socketSkip }, () => {
  const { HOME, stopEvent, asHook, asHeir } = mailbox();
  const WDN_BOUND = 'wdn-boundary-t20260914';
  waitingTask(HOME, WDN_BOUND, LIVE_ORCH);
  store.writeWardenExit(HOME, WDN_BOUND, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-14T01:05:21.473Z',
  });
  store.writeWake(HOME, WDN_BOUND, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });

  const liveWardenQuiet = (() => {
    store.claimWarden(HOME, WDN_BOUND, { cli: 'boundary' });
    const run = asHeir('sess-stranger-live-224');
    store.clearWarden(HOME, WDN_BOUND);
    return run;
  })();
  assert.equal(liveWardenQuiet.status, 0, liveWardenQuiet.stderr);
  assert.ok(
    !(heirSaid(liveWardenQuiet)?.systemMessage ?? '').includes(WDN_BOUND),
    heirSaid(liveWardenQuiet)?.systemMessage ?? JSON.stringify(liveWardenQuiet),
  );

  const stranger = asHeir('sess-stranger-224');
  const strangerText = heirSaid(stranger)?.systemMessage ?? '';
  assert.equal(stranger.status, 0, stranger.stderr);
  assert.ok(strangerText.includes(WDN_BOUND));
  assert.ok(strangerText.includes(WARDEN_MARK));
  assert.match(strangerText, /promptobus warden/, strangerText || JSON.stringify(stranger));
  assert.equal(stranger.status, 0, stranger.stderr);
  assert.equal(stranger.stderr, '');

  const ownerTurn = asHook(stopEvent(LIVE_ORCH), {
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: WDN_BOUND,
    PROMPTOBUS_ROLE: 'orchestrator',
  });
  assert.equal(ownerTurn.status, 2, ownerTurn.stderr);
  assert.ok(ownerTurn.stderr.includes(GUARD_MARK));
  assert.ok(ownerTurn.stderr.includes(WARDEN_MARK));
  assert.match(ownerTurn.stderr, /promptobus warden/);
});

test('SessionStart never spends a bound guard turn', () => {
  const { HOME, asHeir } = mailbox();
  const START_SID = 'sess-bound-start-dddd';
  const START_TASK = 'start-t20260904-030000';
  createClaudeTask(HOME, { id: START_TASK, title: 'SessionStart does not guard', owner: START_SID });
  store.upsertParticipant(HOME, START_TASK, claudeParticipant('worker:api', { name: 'w-start' }));
  store.sendMessage(HOME, START_TASK, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'unread mail at start',
  });
  store.bindIfOwner(HOME, START_TASK, START_SID);
  const startBound = asHeir(START_SID, { event: 'SessionStart', role: 'orchestrator', task: START_TASK });
  const startBoundMark = guardMarkFile(HOME, START_TASK, 'orchestrator');
  assert.equal(startBound.status, 0, startBound.stderr);
  assert.ok(!startBound.stderr.includes(GUARD_MARK));
  assert.ok(
    !existsSync(startBoundMark),
    `status=${startBound.status} err=${JSON.stringify(startBound.stderr)} mark=${existsSync(startBoundMark)}`,
  );
});

test('dead owner advice respects role, root and session without reading or claiming mail', async () => {
  const { SB, ROOT, HOME, asHeir, quietHost } = mailbox();
  if (orchListening.ok)
    store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  createClaudeTask(HOME, { id: SUCC, title: 'a successor after an id change', owner: OLD_ORCH });
  store.upsertParticipant(
    HOME,
    SUCC,
    claudeParticipant('worker:api', {
      name: 'w-succ',
      session: WORKER_SID,
    }),
  );
  store.writeWake(HOME, SUCC, 'orchestrator', {
    socket: path.join(ROOT, 'dead-orch.sock'),
    token: 't',
    session: OLD_ORCH,
  });
  store.writeHealth(HOME, SUCC, {
    orchestrator: { channel: 'self-wake', knockError: 'ENOENT', triedAt: '2026-09-03T20:31:43.000Z' },
  });
  store.sendMessage(HOME, SUCC, {
    from: 'worker:api',
    to: 'orchestrator',
    type: 'result',
    body: 'a result for the successor',
  });

  const emptyDead = 'empty-t20260904-040000';
  createClaudeTask(HOME, { id: emptyDead, title: 'dead with no unread mail', owner: OLD_ORCH });
  store.writeWake(HOME, emptyDead, 'orchestrator', {
    socket: path.join(ROOT, 'empty-dead.sock'),
    token: 't',
    session: OLD_ORCH,
  });

  const deadHint = asHeir(HEIR);
  const deadText = heirSaid(deadHint)?.systemMessage ?? '';
  assert.equal(deadHint.status, 0, deadHint.stderr);
  assert.equal(deadHint.stderr, '');
  assert.ok(deadText.includes(SUCC));
  assert.ok(deadText.includes('a successor after an id change'));
  assert.ok(deadText.includes(OLD_ORCH));
  assert.ok(deadText.includes('2026-09-03T20:31:43.000Z'));
  assert.match(deadText, /unread 1/);
  assert.ok(deadText.includes('explicit user direction'));
  assert.ok(!/claim\s*:\s*true|take the mailbox|is dead since/.test(deadText));
  assert.ok(
    !deadText.includes(emptyDead),
    `status=${deadHint.status} out=${JSON.stringify(deadHint.stdout)} err=${JSON.stringify(deadHint.stderr)}`,
  );
  assert.equal(deadHint.status, 0, deadHint.stderr);
  assert.ok(!deadHint.stderr.includes(GUARD_MARK), deadHint.stderr);

  const HEIR2 = 'sess-heir-eeee';
  const otherHeir = asHeir(HEIR2);
  const otherText = heirSaid(otherHeir)?.systemMessage ?? '';
  assert.equal(otherHeir.status, 0, otherHeir.stderr);
  assert.ok(otherText.includes(SUCC));
  assert.ok(otherText.includes('explicit user direction'));
  assert.ok(!otherText.includes('claim: true'), `status=${otherHeir.status} out=${JSON.stringify(otherHeir.stdout)}`);

  const deadHintAgain = asHeir(HEIR);
  assert.partialDeepStrictEqual(deadHintAgain, { status: 0, stdout: '', stderr: '' });

  const workerHint = asHeir(WORKER_SID, { role: 'worker:api', task: SUCC });
  assert.partialDeepStrictEqual(workerHint, { status: 0, stdout: '', stderr: '' });

  store.sendMessage(HOME, SUCC, { from: 'worker:api', to: 'orchestrator', type: 'status', body: 'one more' });
  const startHint = asHeir(HEIR, { event: 'SessionStart' });
  const startOut = heirSaid(startHint);
  const startText = startOut?.hookSpecificOutput?.additionalContext ?? startOut?.systemMessage ?? '';
  assert.equal(startHint.status, 0, startHint.stderr);
  assert.ok(startText.includes(SUCC));
  assert.ok(startText.includes('explicit user direction'));
  assert.ok(!startText.includes('claim: true'));
  assert.equal(
    startOut?.hookSpecificOutput?.hookEventName,
    'SessionStart',
    `status=${startHint.status} out=${JSON.stringify(startHint.stdout)}`,
  );

  const elsewhere = path.join(ROOT, 'not-root');
  mkdirSync(elsewhere, { recursive: true });
  const otherCwd = asHeir(HEIR, { cwd: elsewhere });
  assert.partialDeepStrictEqual(otherCwd, { status: 0, stdout: '', stderr: '' });

  const verdictLine = successorLine(
    { id: SUCC, title: 'a successor after an id change' },
    OLD_ORCH,
    '2026-09-03T20:31:43.000Z',
    2,
  );
  assert.ok(verdictLine.includes(SUCC));
  assert.ok(verdictLine.includes(OLD_ORCH));
  assert.ok(verdictLine.includes('explicit user direction'));
  assert.ok(verdictLine.includes('contact appears unavailable'));
  assert.ok(!verdictLine.includes('claim: true'), verdictLine);
  const direct = await successorHint({ home: HOME }, SB, 'sess-direct-ffff');
  const directText = direct?.payload?.systemMessage ?? '';
  assert.equal(typeof directText, 'string');
  assert.ok(directText.includes(SUCC));
  assert.ok(!directText.includes(TASK), directText || JSON.stringify(direct));

  for (const role of ['worker:a', 'reviewer:a', 'approver:a']) assert.ok(declaredParticipant({ role }), role);
  for (const role of ['orchestrator', 'somebody:a', 'approver']) assert.ok(!declaredParticipant({ role }), role);
  assert.ok(!declaredParticipant({}));
  const identity = store.resolveIdentity({ PROMPTOBUS_HOME: HOME, PROMPTOBUS_ROLE: 'approver:zzz' }, SB, {
    move: false,
    host: quietHost,
  });
  assert.ok(declaredParticipant(identity));
  assert.equal(await successorHint(identity, SB, 'sess-approver-hhhh'), null);

  const asStranger = await successorHint({ home: HOME, role: 'somebody:zzz' }, SB, 'sess-direct-gggg');
  assert.ok((asStranger?.payload?.systemMessage ?? '').includes(SUCC));
  assert.equal(store.countInbox(HOME, SUCC, 'orchestrator'), 2);
  assert.equal(
    store.taskOwner(HOME, SUCC),
    OLD_ORCH,
    `${store.countInbox(HOME, SUCC, 'orchestrator')} · ${store.taskOwner(HOME, SUCC)}`,
  );
});

test('a session bound to another task protects lifted mail, user debt and both contact points', async () => {
  const { ROOT, HOME, stopEvent, asHook, quietHost } = mailbox();
  const LIFT_A = 'guard-lift-a-t20260917-100000';
  const LIFT_B = 'guard-lift-b-t20260917-100100';
  const LIFT_SID = 'sess-pb233-lift';
  createClaudeTask(HOME, { id: LIFT_A, title: 'linked task A', owner: LIFT_SID });
  createClaudeTask(HOME, { id: LIFT_B, title: 'lifted task B', owner: LIFT_SID });
  store.upsertParticipant(HOME, LIFT_B, claudeParticipant('reviewer:api', { name: 'r-lift-b' }));
  store.sendMessage(HOME, LIFT_B, { from: 'reviewer:api', to: 'orchestrator', type: 'result', body: 'review result' });
  assert.equal(store.readWake(HOME, LIFT_B, 'orchestrator'), null);
  assert.equal(store.countInbox(HOME, LIFT_A, 'orchestrator'), 0);
  const liftedVerdict = guardVerdict(HOME, LIFT_A, 'orchestrator', LIFT_SID);
  assert.equal(liftedVerdict?.key, `lifted:${LIFT_B}:1`);
  assert.ok(liftedVerdict.reason.includes(LIFT_B));
  assert.ok(liftedVerdict.reason.includes('lifted task B'));
  assert.equal(guardVerdict(HOME, LIFT_A, 'orchestrator', 'sess-postoronnyaya-9999'), null);
  const stopLift = () => asHook(stopEvent(LIFT_SID), { PROMPTOBUS_TASK: LIFT_A });
  const liftedRun = stopLift();
  assert.equal(liftedRun.status, 2, liftedRun.stderr);
  assert.ok(liftedRun.stderr.includes(LIFT_B));
  assert.match(liftedRun.stderr, /another task you are the orchestrator of/);
  store.readInbox(HOME, LIFT_B, 'orchestrator');
  const liftedQuiet = stopLift();
  assert.partialDeepStrictEqual(liftedQuiet, { status: 0, stdout: '', stderr: '' });
  store.upsertParticipant(HOME, LIFT_B, store.participantRecord('user'));
  store.sendMessage(HOME, LIFT_B, {
    from: 'user',
    to: 'orchestrator',
    type: 'question',
    body: 'Can you answer this?',
    session: null,
  });
  const liftedUserUnread = stopLift();
  assert.equal(liftedUserUnread.status, 2, liftedUserUnread.stderr);
  assert.ok(liftedUserUnread.stderr.includes(LIFT_B));
  assert.ok(liftedUserUnread.stderr.includes("the person's question"), liftedUserUnread.stderr);
  store.readInbox(HOME, LIFT_B, 'orchestrator');
  store.sendMessage(HOME, LIFT_B, {
    from: 'orchestrator',
    to: 'user',
    type: 'status',
    body: 'Still working',
    session: LIFT_SID,
  });
  const liftedUserStatus = await captureSplit(() => status(quietHost, { task: LIFT_B, sessions: null }));
  const liftedUserDebt = guardVerdict(HOME, LIFT_A, 'orchestrator', LIFT_SID);
  const liftedUserHeld = stopLift();
  assert.ok(liftedUserStatus.out.includes(UNANSWERED_MARK));
  assert.ok(liftedUserDebt?.key.includes(LIFT_B));
  assert.ok(liftedUserDebt?.reason.includes('answer to user'));
  assert.ok(liftedUserDebt?.reason.includes(LIFT_B));
  assert.equal(liftedUserHeld.status, 2, liftedUserHeld.stderr);
  assert.ok(
    liftedUserHeld.stderr.includes(LIFT_B),
    `${liftedUserStatus.out}\n${JSON.stringify(liftedUserDebt)}\n${liftedUserHeld.stderr}`,
  );
  store.sendMessage(HOME, LIFT_B, {
    from: 'orchestrator',
    to: 'user',
    type: 'answer',
    body: 'Yes.',
    session: LIFT_SID,
  });
  const liftedUserEven = stopLift();
  assert.equal(guardVerdict(HOME, LIFT_A, 'orchestrator', LIFT_SID), null);
  assert.equal(liftedUserEven.status, 0, liftedUserEven.stderr || JSON.stringify(liftedUserEven));

  for (const socket of ['pb233-lift-1.sock', 'pb233-lift-2.sock']) {
    const expected = path.join(ROOT, socket);
    const result = asHook(stopEvent(LIFT_SID), {
      PROMPTOBUS_TASK: LIFT_A,
      CLAUDE_CODE_MESSAGING_SOCKET: expected,
      CLAUDE_CODE_MESSAGING_TOKEN: 'lift',
    });
    assert.equal(result.status, 0, result.stderr);
    for (const task of [LIFT_A, LIFT_B]) {
      const contact = store.readWake(HOME, task, 'orchestrator');
      assert.equal(contact?.socket, expected, task);
      assert.equal(contact?.session, LIFT_SID, task);
    }
  }
});
