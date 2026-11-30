// Regression test for the bus's loop guard, `promptobus promptobus guard`, and its Stop hook
// (phase 1). Run: npm test
//
// Subject — a turn that ended with an unread mailbox: knocking on a session that is already
// ending its turn is too late, and every other bus safeguard lives in tool RESPONSES — a turn
// that ends with a report to the human without a single bus call invokes none of them.
//
// One branch only: the task has a single wake mechanism, and that is the warden. The guard has
// nothing to watch over besides an unread mailbox.
//
// What's checked is what the harness will see: the return code (2 — the turn is returned, 0 —
// it isn't), the reason in stderr, and silence on a clean pass. Plus loop protection: the same
// state is returned no more than twice in a row.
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
import { fileURLToPath } from 'node:url';
import { check, skip } from './check.mjs';
import { captureSplit } from './console.mjs';
import { listenTestSocket, makeSandbox, makeSockPath, stubCommand, writeHostConfig } from './sandbox.mjs';

const SB = makeSandbox('promptobus-promptobus-guard-');
const ROOT = realpathSync(SB);
const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'promptobus.js');
const HOME = path.join(ROOT, '.promptobus');
const TASK = 'guard-t20260829-120000';
const SESSION = 'sess-guard-1111';

const store = await import(path.join(here, '..', 'lib', 'store.js'));
const guardModule = await import(path.join(here, '..', 'lib', 'guard.js'));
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
  path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')
);
const { GUARD_HOOK_EVENT, GUARD_START_EVENT, guardHookSettings } = await import(
  path.join(here, '..', 'dist', 'hooks.js')
);
const { createStandaloneHost } = await import(path.join(here, '..', 'lib', 'host.js'));
const { runPromptobus } = await import(path.join(here, '..', 'lib', 'cli.js'));
const { status, WARDEN_MARK } = await import(path.join(here, '..', 'lib', 'status.js'));
const { UNANSWERED_MARK } = await import(path.join(here, '..', 'lib', 'answers.js'));
writeHostConfig(ROOT);

const hangingStdin = new Readable({ read() {} });
let readTimer;
const event = await Promise.race([
  readEvent(hangingStdin),
  new Promise((resolve) => {
    readTimer = setTimeout(() => resolve(null), 1500);
  }),
]);
clearTimeout(readTimer);
hangingStdin.destroy();
check(
  'readEvent returns an empty payload when stdin never ends',
  event && typeof event === 'object' && Object.keys(event).length === 0,
  JSON.stringify(event),
);

const completeStdin = new Readable({ read() {} });
completeStdin.push(JSON.stringify({ session_id: 'sess-complete-2222', cwd: ROOT }));
let completeTimer;
const complete = await Promise.race([
  readEvent(completeStdin),
  new Promise((resolve) => {
    completeTimer = setTimeout(() => resolve(null), 1800);
  }),
]);
clearTimeout(completeTimer);
completeStdin.destroy();
check(
  'readEvent keeps a complete payload when stdin never ends',
  complete?.session_id === 'sess-complete-2222' && complete?.cwd === ROOT,
  JSON.stringify(complete),
);

store.createTask(HOME, { id: TASK, title: 'loop guard', owner: SESSION });
const WORKER_NAME = `a2a-${TASK}-api`;
store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api', { name: WORKER_NAME }));

const send = (type, body) => store.sendMessage(HOME, TASK, { from: 'worker:api', to: 'orchestrator', type, body });

// The session list is stubbed: a participant's liveness is the answer from the external
// `claude agents --json`, and the checks must not depend on what the real claude on the
// machine running the suite answers.
const LIVE = [{ id: 'liv001', name: WORKER_NAME, state: 'busy', pid: process.pid }];
const STUB = path.join(ROOT, 'bin');
stubCommand(STUB, 'claude', `process.stdout.write(${JSON.stringify(JSON.stringify(LIVE))});`);

// --- guard verdict --------------------------------------------------------------

check(
  'clean state: mailbox empty — no verdict',
  guardVerdict(HOME, TASK, 'orchestrator') === null,
  JSON.stringify(guardVerdict(HOME, TASK, 'orchestrator')),
);

send('status', 'taking it on');
send('result', 'done');
const unread = guardVerdict(HOME, TASK, 'orchestrator');
check(
  `unread in the mailbox: the verdict names the count and the route via inbox`,
  unread?.key === 'mailbox:2' &&
    /mailbox has 2/.test(unread.reason) &&
    /fetch them with the promptobus_mailbox tool/.test(unread.reason),
  JSON.stringify(unread),
);

// : a live warden does not silence this branch. It wakes whoever is being written to — but
// here the turn is ended by the addressee itself, without having read the mailbox: knocking on
// a session that is already ending its turn is too late. This branch would sit under the
// warden's gate if it were about notification; it's about something else.
store.claimWarden(HOME, TASK, { cli: 'probe' });
// The canonical short temp root avoids sun_path; a sandbox refusal is a named skip below.
const sockPath = makeSockPath('ags-');
const ORCH_SOCK = sockPath('orch');
const orchLive = createServer((c) => {
  c.end();
});
const orchListening = await listenTestSocket(orchLive, ORCH_SOCK);
if (!orchListening.ok) {
  skip(': a live warden does not cancel unread mail — local Unix socket unavailable', orchListening.reason);
} else {
  store.writeWake(HOME, TASK, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: SESSION });
  check(
    ': a live warden does not cancel unread mail — the turn is still returned',
    guardVerdict(HOME, TASK, 'orchestrator')?.key === 'mailbox:2',
    JSON.stringify(guardVerdict(HOME, TASK, 'orchestrator')),
  );
}
store.clearWarden(HOME, TASK);

store.readInbox(HOME, TASK, 'orchestrator');
check(
  ': mailbox drained — no verdict',
  guardVerdict(HOME, TASK, 'orchestrator') === null,
  JSON.stringify(guardVerdict(HOME, TASK, 'orchestrator')),
);

// --- CLI process: return code and the reason in stderr -------------------------

// Identity comes from the environment — the same way `resolveIdentity` gets it. `PROMPTOBUS_TASK`
// stands in here for the on-disk binding: for the orchestrator's session, spawn writes it to
// disk, while it's more convenient for the suite to declare the task via the variable.
const cli = (env = {}) =>
  spawnSync(process.execPath, [BIN, 'guard'], {
    cwd: SB,
    env: {
      ...process.env,
      PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
      PROMPTOBUS_HOME: HOME,
      PROMPTOBUS_TASK: TASK,
      PROMPTOBUS_ROLE: 'orchestrator',
      CLAUDE_CODE_SESSION_ID: SESSION,
      ...env,
    },
    encoding: 'utf8',
  });

const MARK_FILE = guardMarkFile(HOME, TASK, 'orchestrator');

// This is how the harness calls the guard: the `Stop` event payload on stdin. The
// `CLAUDE_CODE_SESSION_ID` environment variable is NOT present here — nothing guarantees it to
// the hook process, and the whole point of reading the payload is for identity to come from it.
const stopEvent = (session = SESSION) =>
  JSON.stringify({
    session_id: session,
    transcript_path: path.join(ROOT, 'transcript.jsonl'),
    cwd: SB,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  });
const asHook = (input, env = {}) => {
  const clean = { ...process.env, ...env };
  delete clean.CLAUDE_CODE_SESSION_ID;
  return spawnSync(process.execPath, [BIN, 'guard'], {
    cwd: SB,
    input,
    env: {
      ...clean,
      PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
      PROMPTOBUS_HOME: env.PROMPTOBUS_HOME ?? HOME,
      PROMPTOBUS_TASK: Object.hasOwn(env, 'PROMPTOBUS_TASK') ? env.PROMPTOBUS_TASK : TASK,
      PROMPTOBUS_ROLE: env.PROMPTOBUS_ROLE ?? 'orchestrator',
    },
    encoding: 'utf8',
  });
};

// The hook's declared home may differ from the host's workspace home: participant configs
// set PROMPTOBUS_HOME explicitly. The CLI dispatch must not prime the unrelated host home and
// leave this reader unversioned. Run in-process so the selected reader can be inspected after
// guard deliberately swallows the broken-journal refusal to keep the Stop hook alive.
const MIXED_ROOT = path.join(ROOT, 'mixed-reader-host');
const MIXED_HOME = path.join(ROOT, 'mixed-reader-declared-home');
const MIXED_TASK = 'guard-mixed-t20260909-170100';
writeHostConfig(MIXED_ROOT);
const mixedSetup = captureSplit(() => {
  store.createTask(MIXED_HOME, { id: MIXED_TASK, title: 'newer guard writer', owner: SESSION });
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
check(
  'mixed-version guard: the declared home uses the host reader version',
  mixedHost.promptobusHome() !== MIXED_HOME &&
    mixedDiagnosis?.code === 'schema-version-unsupported' &&
    mixedDiagnosis.message.includes('written by mechanism 0.6.0') &&
    mixedDiagnosis.message.includes(`this session runs ${mixedHost.version}`),
  `${mixedDiagnosis?.code ?? mixedDiagnosis?.constructor?.name} · ${mixedDiagnosis?.message}`,
);

const clean = cli();
check(
  'CLI: clean — code 0 and NOT A SINGLE line of output',
  clean.status === 0 && clean.stdout === '' && clean.stderr === '',
  `status=${clean.status} out=${JSON.stringify(clean.stdout)} err=${JSON.stringify(clean.stderr)}`,
);
check('CLI: a clean pass leaves no counter behind', !existsSync(MARK_FILE));

send('question', 'which event contract?');
const blocked = cli();
check(
  'CLI: unread mail returns the turn with code 2, the reason — in stderr',
  blocked.status === 2 &&
    blocked.stdout === '' &&
    blocked.stderr.startsWith(`${GUARD_MARK}: `) &&
    /mailbox has 1/.test(blocked.stderr),
  `status=${blocked.status} ${blocked.stderr}`,
);
// The reason travels to the model verbatim (the harness splices stderr into its own
// blockingError), and an icon with color there would be noise in the middle of the sentence.
check(
  'CLI: the reason has no icon and no ANSI — a model reads it, not a terminal',
  !/\u001b\[/.test(blocked.stderr) && !/[✖⚠✔]/.test(blocked.stderr),
  JSON.stringify(blocked.stderr),
);
check(
  `CLI: the reason names the task and the address — it shows which mailbox is meant`,
  blocked.stderr.includes(`PROMPTOBUS_HOME=${HOME}`) &&
    blocked.stderr.includes(`task=${TASK}`) &&
    blocked.stderr.includes('address=orchestrator'),
  blocked.stderr,
);
check(
  `CLI: the message in the mailbox is untouched — the guard is not a reader`,
  store.countInbox(HOME, TASK, 'orchestrator') === 1,
);

// --- loop protection -------------------------------------------------------------
//
// A hook that returns the turn forever hangs the session solid. A cap of its own is needed,
// even though Claude Code has one too (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP ?? 8): eight returns
// is eight model turns on the same thing, and the harness lifts them with a warning that
// doesn't say what to do.
const again = cli();
check(
  `protection: a second turn on the same state still gets the turn returned (cap ${GUARD_BLOCK_LIMIT})`,
  again.status === 2,
  `status=${again.status} ${again.stderr}`,
);
const third = cli();
// The pass-through channel is `{"systemMessage": …}` on stdout, not stderr: at code 0 the
// harness never surfaces stderr, and nobody would read a warning that the safeguard lifted.
const thirdSaid = (() => {
  try {
    return JSON.parse(third.stdout);
  } catch {
    return null;
  }
})();
check(
  'protection: a third turn on the same state is let through — code 0 and a line to the feed instead of a return',
  third.status === 0 &&
    /lets the turn through/.test(thirdSaid?.systemMessage ?? '') &&
    /returned 2/.test(thirdSaid?.systemMessage ?? ''),
  `status=${third.status} out=${JSON.stringify(third.stdout)} err=${JSON.stringify(third.stderr)}`,
);
check(
  'protection: the pass-through writes nothing to stderr — at code 0 nobody reads it',
  third.stderr === '',
  JSON.stringify(third.stderr),
);
const fourth = cli();
check(
  'protection: it keeps letting through — the counter does not reset on its own',
  fourth.status === 0,
  `status=${fourth.status} ${fourth.stderr}`,
);

// A new message is a DIFFERENT state: the counter counts consecutive identical ones, and one
// that arrived while the model was working must return the turn again.
send('status', 'and this arrived while the model was working');
const changed = cli();
check(
  'protection: a new message changes the state — the turn is returned again',
  changed.status === 2 && /mailbox has 2/.test(changed.stderr),
  `status=${changed.status} ${changed.stderr}`,
);

// The turn-end mark is pushed into the past BEFORE the clean pass: above, the pass that
// exhausted the return cap already set it, and the check below would be green because of
// that — that is, it would pass under any implementation of a clean pass.
const turnWas = store.markTurn(HOME, TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');
store.readInbox(HOME, TASK, 'orchestrator');
const cleared = cli();
check(
  'protection: a clean pass resets the counter and removes the file',
  cleared.status === 0 && cleared.stderr === '' && !existsSync(MARK_FILE),
  `status=${cleared.status} ${cleared.stderr}`,
);
// : review note — the orchestrator has no bg session, and the warden learns whether it
// "handed off the turn" only from here. The return counter doesn't work for this — a clean
// pass WIPES it (the line above) — so the turn-end mark is its own and survives the counter
// reset.
check(
  ': a clean pass sets the turn-end mark — the warden judges busy-ness by it',
  store.lastTurnAt(HOME, TASK, 'orchestrator') > Date.parse(turnWas),
  `${store.lastTurnAt(HOME, TASK, 'orchestrator')} vs ${Date.parse(turnWas)}`,
);
// The warden reads an open question to the user from this transcript, so the Stop payload's path
// is kept for the address together with the session it belongs to.
asHook(stopEvent());
const seenTranscript = store.readTranscript(HOME, TASK, 'orchestrator');
check(
  ": the Stop payload's transcript_path is recorded for the address, with its session",
  seenTranscript?.path === path.join(ROOT, 'transcript.jsonl') && seenTranscript?.session === SESSION,
  JSON.stringify(seenTranscript),
);

// --- a session with no identity is not the orchestrator's owner either -----------
//
// Same rule as join(): a call with no session identity proves nothing either way
// on the `orchestrator` address, so it takes the no-identity/foreign route, not the owner's.
const NOID_STOP_TASK = 'noid-stop-t20260926-040000';
const NOID_STOP_SOCK = path.join(ROOT, 'noid-stop.sock');
store.createTask(HOME, { id: NOID_STOP_TASK, title: 'no identity on Stop', owner: 'sess-noid-owner-1' });
store.upsertParticipant(HOME, NOID_STOP_TASK, store.participantRecord('worker:api', { name: 'w-noid-stop' }));
store.sendMessage(HOME, NOID_STOP_TASK, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'unread' });
store.writeWake(HOME, NOID_STOP_TASK, 'orchestrator', {
  socket: NOID_STOP_SOCK,
  token: 't',
  session: 'sess-noid-owner-1',
});
const noidStopTurnWas = store.markTurn(HOME, NOID_STOP_TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');
// A real socket in the environment: without one, registerWake's own writeWake refuses on
// `!socket` regardless of the gate, and the contact-point half of the check proves nothing.
const noidStopEnv = {
  PROMPTOBUS_TASK: NOID_STOP_TASK,
  CLAUDE_CODE_MESSAGING_SOCKET: path.join(ROOT, 'noid-thief.sock'),
  CLAUDE_CODE_MESSAGING_TOKEN: 't',
};
const noidStop = asHook(stopEvent(null), noidStopEnv);
check(
  ': a Stop hook with no session identity on the orchestrator address does not return the turn — a silent pass, like a proved-foreign session',
  noidStop.status === 0 && noidStop.stdout === '' && noidStop.stderr === '',
  `status=${noidStop.status} out=${JSON.stringify(noidStop.stdout)} err=${JSON.stringify(noidStop.stderr)}`,
);
check(
  ': …and does not register the contact point',
  store.readWake(HOME, NOID_STOP_TASK, 'orchestrator')?.socket === NOID_STOP_SOCK,
  JSON.stringify(store.readWake(HOME, NOID_STOP_TASK, 'orchestrator')),
);
check(
  ': …and does not mark the transcript',
  store.readTranscript(HOME, NOID_STOP_TASK, 'orchestrator') === null,
  JSON.stringify(store.readTranscript(HOME, NOID_STOP_TASK, 'orchestrator')),
);
// The mailbox is unread above, so even a bypassed gate would return the turn before ever
// reaching markTurn — draining it first is what lets a clean pass reach that call at all.
store.readInbox(HOME, NOID_STOP_TASK, 'orchestrator');
const noidStopClean = asHook(stopEvent(null), noidStopEnv);
check(
  ': …and a drained mailbox does not move the turn-end mark either',
  noidStopClean.status === 0 &&
    noidStopClean.stdout === '' &&
    noidStopClean.stderr === '' &&
    store.lastTurnAt(HOME, NOID_STOP_TASK, 'orchestrator') === Date.parse(noidStopTurnWas),
  `status=${noidStopClean.status} mark ${store.lastTurnAt(HOME, NOID_STOP_TASK, 'orchestrator')} vs ${Date.parse(noidStopTurnWas)}`,
);
store.closeTask(HOME, NOID_STOP_TASK);

send('status', 'before the session started');
const startPath = path.join(ROOT, 'session-start.jsonl');
const sessionStart = asHook(
  JSON.stringify({
    session_id: SESSION,
    transcript_path: startPath,
    cwd: SB,
    hook_event_name: 'SessionStart',
  }),
);
const fromStart = store.readTranscript(HOME, TASK, 'orchestrator');
check(
  ': a SessionStart payload records transcript_path for the address, and does not return the turn',
  sessionStart.status === 0 &&
    sessionStart.stdout === '' &&
    sessionStart.stderr === '' &&
    fromStart?.path === startPath &&
    fromStart?.session === SESSION &&
    !existsSync(MARK_FILE),
  `status=${sessionStart.status} out=${JSON.stringify(sessionStart.stdout)} err=${JSON.stringify(sessionStart.stderr)} ${JSON.stringify(fromStart)}`,
);
store.readInbox(HOME, TASK, 'orchestrator');
const ownerTranscript = store.readTranscript(HOME, TASK, 'orchestrator');
const foreignStart = asHook(
  JSON.stringify({
    session_id: 'sess-not-the-owner-7777',
    transcript_path: path.join(ROOT, 'foreign-start.jsonl'),
    cwd: SB,
    hook_event_name: 'SessionStart',
  }),
);
const stillOwner = store.readTranscript(HOME, TASK, 'orchestrator');
check(
  ': a SessionStart from a non-owner session leaves the owner transcript record unchanged',
  foreignStart.status === 0 &&
    foreignStart.stderr === '' &&
    stillOwner?.path === ownerTranscript?.path &&
    stillOwner?.session === ownerTranscript?.session &&
    stillOwner?.at === ownerTranscript?.at,
  `status=${foreignStart.status} err=${JSON.stringify(foreignStart.stderr)} ${JSON.stringify(stillOwner)}`,
);

// the SessionStart transcript mark reads the same gate the Stop path does (`own.right`,
// not `gated` alone) — a no-identity session leaves the owner's transcript record untouched too.
const noidStart = asHook(
  JSON.stringify({
    session_id: null,
    transcript_path: path.join(ROOT, 'noid-start.jsonl'),
    cwd: SB,
    hook_event_name: 'SessionStart',
  }),
);
const stillOwnerAfterNoid = store.readTranscript(HOME, TASK, 'orchestrator');
check(
  ': a SessionStart with no session identity leaves the owner transcript record unchanged and does not return the turn',
  noidStart.status === 0 &&
    noidStart.stdout === '' &&
    noidStart.stderr === '' &&
    stillOwnerAfterNoid?.path === ownerTranscript?.path &&
    stillOwnerAfterNoid?.session === ownerTranscript?.session &&
    stillOwnerAfterNoid?.at === ownerTranscript?.at,
  `status=${noidStart.status} out=${JSON.stringify(noidStart.stdout)} err=${JSON.stringify(noidStart.stderr)} ${JSON.stringify(stillOwnerAfterNoid)}`,
);

const slotTask = 'guard-slot-t20260926-010000';
const hintTask = 'guard-hint-t20260926-010001';
const slotSession = 'sess-slot-ownerless-1';
store.createTask(HOME, { id: slotTask, title: 'transcript slot' });
store.createTask(HOME, { id: hintTask, title: 'a hint to the successor', owner: 'sess-hint-owner-dead' });
store.upsertParticipant(HOME, hintTask, store.participantRecord('worker:api'));
store.sendMessage(HOME, hintTask, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'for the hint' });
store.writeWake(HOME, hintTask, 'orchestrator', {
  socket: path.join(ROOT, 'slot-dead.sock'),
  token: 't',
  session: 'sess-hint-owner-dead',
});
const slotFile = path.join(store.taskDir(HOME, slotTask), 'waits', `${store.addrDir('orchestrator')}.transcript.json`);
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
check(
  ': a SessionStart with a refused transcript slot stays status 0 with empty stderr and still returns the successor hint',
  slotStart.status === 0 && slotStart.stderr === '' && slotStart.stdout.includes(hintTask),
  `status=${slotStart.status} out=${JSON.stringify(slotStart.stdout)} err=${JSON.stringify(slotStart.stderr)}`,
);
store.closeTask(HOME, slotTask);
store.closeTask(HOME, hintTask);
// A refused transcript write is additive evidence lost, not a lost turn end: the wake and the mark still land.
const transcriptSlot = path.join(
  store.taskDir(HOME, TASK),
  'waits',
  `${store.addrDir('orchestrator')}.transcript.json`,
);
rmSync(transcriptSlot, { force: true });
mkdirSync(transcriptSlot, { recursive: true });
const refusedTurnWas = store.markTurn(HOME, TASK, 'orchestrator', '2020-01-01T00:00:00.000Z');
const wakeSlot = store.wakeFile(HOME, TASK, 'orchestrator');
const wakeWas = existsSync(wakeSlot) ? readFileSync(wakeSlot, 'utf8') : null;
const refusedSocket = path.join(ROOT, 'refused-transcript.sock');
const refused = asHook(stopEvent(), { CLAUDE_CODE_MESSAGING_SOCKET: refusedSocket, CLAUDE_CODE_MESSAGING_TOKEN: 't' });
check(
  ': a refused transcript write still hands over the contact point and lays the turn-end mark',
  refused.status === 0 &&
    store.readWake(HOME, TASK, 'orchestrator')?.socket === refusedSocket &&
    store.lastTurnAt(HOME, TASK, 'orchestrator') > Date.parse(refusedTurnWas),
  `status=${refused.status} ${refused.stderr} wake=${JSON.stringify(store.readWake(HOME, TASK, 'orchestrator'))}`,
);
rmSync(transcriptSlot, { recursive: true, force: true });
if (wakeWas === null) rmSync(wakeSlot, { force: true });
else writeFileSync(wakeSlot, wakeWas);
send('status', 'after a clean pass');
check('protection: after a reset the turn is returned again with a full count', cli().status === 2);
store.readInbox(HOME, TASK, 'orchestrator');
cli();

// --- unbound session -------------------------------------------------------------
//
// The hook sits on EVERY session in the workspace. The guard deliberately has no "single
// active session" resolver: otherwise an unrelated session would get its turn returned for
// someone else's run — a human is editing their own code, and the turn gets returned to them
// because of an unread mailbox belonging to someone else's orchestrator.
send('result', 'waiting for the owner');
if (orchListening.ok) {
  const unbound = cli({ PROMPTOBUS_TASK: '', CLAUDE_CODE_SESSION_ID: 'sess-postoronnyaya-9999' });
  const unboundText = (() => {
    try {
      return JSON.parse(unbound.stdout).systemMessage;
    } catch {
      return '';
    }
  })();
  check(
    `unbound session: no turn return — only an advisory dead-warden hint at the root`,
    unbound.status === 0 &&
      unbound.stderr === '' &&
      !unbound.stderr.includes(GUARD_MARK) &&
      unboundText.includes(WARDEN_MARK) &&
      unboundText.includes(TASK),
    `status=${unbound.status} out=${JSON.stringify(unbound.stdout)} err=${JSON.stringify(unbound.stderr)}`,
  );
} else {
  skip('unbound session: dead-warden root hint — local Unix socket unavailable', orchListening.reason);
}

// The on-disk binding works on a par with the declared variable: spawn writes it for the
// owner session, and without it the guard would never fire for a live orchestrator at all.
store.bindSession(HOME, TASK, SESSION);
const bound = cli({ PROMPTOBUS_TASK: '' });
check(
  'on-disk binding: the task resolves without PROMPTOBUS_TASK, the turn is returned',
  bound.status === 2 && bound.stderr.includes(`task=${TASK}`),
  `status=${bound.status} ${bound.stderr}`,
);

// The mailbox belongs to someone else — nothing to guard: the originals will go to the owner,
// and "fetch the mailbox" here would be a lie.
const foreign = cli({ CLAUDE_CODE_SESSION_ID: 'sess-chuzhaya-3333' });
check(
  "someone else's mailbox: the guard stays silent — nothing to fetch from it",
  foreign.status === 0 && foreign.stderr === '',
  `status=${foreign.status} ${foreign.stderr}`,
);

// --- participant: the guard is shared, not orchestrator-only --------
//
// A participant's identity arrives at the hook as ARGUMENTS of its command: the launcher
// writes them into the participant's settings file. Before  the participant guard didn't work
// at all — `PROMPTOBUS_ROLE` resolved to `orchestrator`, no binding was found by the
// participant's session, and `decide` returned `null`;  put the triple into the session's
// environment, and  took it from there: a background session's environment comes from the
// daemon and carries the identity of SOMEONE ELSE'S spawn.
//
// In the launcher's own environment the triple is, at that point, SOMEONE ELSE'S — that's how
// a real background session actually lives. What's checked is exactly that the arguments
// override it.
//
// This session deliberately has no on-disk binding: it isn't written for a participant either,
// and all identity here must come from the arguments — otherwise the check would be about the
// orchestrator.
const WORKER_SESSION = 'sess-worker-2222';
const ALIEN_ENV = {
  PROMPTOBUS_ROLE: 'worker:sosed',
  PROMPTOBUS_TASK: 'chuzhaya-t20260101-000000',
  PROMPTOBUS_HOME: path.join(ROOT, 'chuzhoy-dom'),
};
// Its own launcher, not `asHook`: that one writes `PROMPTOBUS_ROLE: 'orchestrator'` last and
// would overwrite the participant's role. Everything else is the same — the event payload on
// stdin and no `CLAUDE_CODE_SESSION_ID` in the environment.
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
          // The session's environment belongs to someone else, from the daemon: exactly why identity moved into the arguments.
          ...(args ? ALIEN_ENV : { PROMPTOBUS_HOME: HOME, PROMPTOBUS_TASK: TASK, PROMPTOBUS_ROLE: role }),
        }).filter(([k, v]) => k !== 'CLAUDE_CODE_SESSION_ID' && v !== ''),
      ),
      encoding: 'utf8',
    },
  );
store.sendMessage(HOME, TASK, { from: 'orchestrator', to: 'worker:api', type: 'review', body: 'close the note' });
const workerBlocked = asWorker();
check(
  ": the command's arguments beat the foreign triple in the environment — the guard took the address from them",
  workerBlocked.stderr.includes('address=worker:api') && !workerBlocked.stderr.includes('worker:sosed'),
  `status=${workerBlocked.status} ${workerBlocked.stderr}`,
);
check(
  ': the guard returns the turn to a participant with an unread mailbox — with code 2, same as the orchestrator',
  workerBlocked.status === 2 &&
    /mailbox has 1/.test(workerBlocked.stderr) &&
    workerBlocked.stderr.includes('address=worker:api'),
  `status=${workerBlocked.status} ${workerBlocked.stderr}`,
);
check(
  ': the participant session has no on-disk binding — identity came from the environment',
  store.boundTaskId(HOME, WORKER_SESSION) === null,
  String(store.boundTaskId(HOME, WORKER_SESSION)),
);
// The turn-end mark is pushed into the past BEFORE the clean pass: a returned turn doesn't set
// it either, but the return cap below would, and the verdict would be green because of it.
const workerTurnWas = store.markTurn(HOME, TASK, 'worker:api', '2020-01-01T00:00:00.000Z');
store.readInbox(HOME, TASK, 'worker:api');
// Reading the notes is not answering them: until the participant sends, it owes that `review`
// and its pass is not clean. The orchestrator's own mailbox is left as the checks below find it.
send('status', 'closed the note');
const workerClean = asWorker();
check(
  ": a participant's clean pass sets the turn-end mark — previously only the orchestrator got it",
  workerClean.status === 0 &&
    workerClean.stderr === '' &&
    store.lastTurnAt(HOME, TASK, 'worker:api') > Date.parse(workerTurnWas),
  `status=${workerClean.status} ${workerClean.stderr}` +
    ` · ${store.lastTurnAt(HOME, TASK, 'worker:api')} vs ${Date.parse(workerTurnWas)}`,
);
// --- a turn that ends with nothing sent --------------------------------------------
//
// The mirror of the branch above: that guard watches mail not READ, this one an answer not SENT.
// Both directions go on ONE participant — a gate that also fires on one which spoke proves nothing.
const OWING = 'dolg-t20260912-190000';
store.createTask(HOME, { id: OWING, title: 'an answer debt', owner: SESSION });
store.upsertParticipant(
  HOME,
  OWING,
  store.participantRecord('worker:mute', {
    name: `a2a-${OWING}-mute`,
    started: '2026-09-12T19:00:00.000Z',
  }),
);
// Direction one: the assignment came as the opening prompt, so there is no inbound message to
// anchor "since" on. The spawn is the anchor.
const mute = guardVerdict(HOME, OWING, 'worker:mute');
check(
  'PB-203: spawned and never spoke — the turn is held, and the key names the debt, not the mailbox',
  mute?.key === 'unanswered:2026-09-12T19:00:00.000Z' && /nothing has gone out on the bus/.test(mute.reason),
  JSON.stringify(mute),
);
// Direction two: the same participant, same turn, one message sent. Nothing else changed.
store.sendMessage(HOME, OWING, { from: 'worker:mute', to: 'orchestrator', type: 'status', body: 'took it' });
check(
  'PB-203: it spoke in this turn — the gate lets it through untouched',
  guardVerdict(HOME, OWING, 'worker:mute') === null,
  JSON.stringify(guardVerdict(HOME, OWING, 'worker:mute')),
);
// A type that asks for an answer starts the debt again; one that does not, does not. That is
// the same table the protocol reference publishes, read by one door.
store.sendMessage(HOME, OWING, {
  from: 'orchestrator',
  to: 'worker:mute',
  type: 'status',
  body: 'for your information',
});
store.readInbox(HOME, OWING, 'worker:mute');
check(
  'PB-207: a read status owes nothing — the turn is not held for it',
  guardVerdict(HOME, OWING, 'worker:mute') === null,
  JSON.stringify(guardVerdict(HOME, OWING, 'worker:mute')),
);
store.sendMessage(HOME, OWING, { from: 'orchestrator', to: 'worker:mute', type: 'question', body: 'and like this?' });
const asked = store.readInbox(HOME, OWING, 'worker:mute');
const askedAt = asked.messages[asked.messages.length - 1].ts;
check(
  'PB-207: a read question does owe — the turn is held until the answer goes out',
  guardVerdict(HOME, OWING, 'worker:mute')?.key === `unanswered:${askedAt}`,
  JSON.stringify(guardVerdict(HOME, OWING, 'worker:mute')),
);
// An ordinary message read after the question is not an answer to it. The debt is found by
// walking history BACK to the newest type that asks for one, not by looking at one record.
store.sendMessage(HOME, OWING, {
  from: 'orchestrator',
  to: 'worker:mute',
  type: 'status',
  body: 'and more for your information',
});
store.readInbox(HOME, OWING, 'worker:mute');
check(
  'debt: a status read after the question does not repay it — the walk back keeps the debt',
  guardVerdict(HOME, OWING, 'worker:mute')?.key === `unanswered:${askedAt}`,
  JSON.stringify(guardVerdict(HOME, OWING, 'worker:mute')),
);
// The orchestrator is outside the table by decision: it may read a status and answer nothing.
// The edge that leaves is named in 03-cli § Guard and warden.
store.upsertParticipant(HOME, OWING, store.participantRecord('worker:other', { name: `a2a-${OWING}-other` }));
store.sendMessage(HOME, OWING, { from: 'worker:other', to: 'orchestrator', type: 'result', body: 'result' });
store.readInbox(HOME, OWING, 'orchestrator');
check(
  'PB-207: the orchestrator owes nothing by this table — it read a result and its turn ends clean',
  guardVerdict(HOME, OWING, 'orchestrator') === null,
  JSON.stringify(guardVerdict(HOME, OWING, 'orchestrator')),
);
// `status` prints the state with its own word, and only once a turn has actually ENDED: with no
// mark this is a reply still being composed, or a death mid-turn.
const quietHost = createStandaloneHost({ cwd: SB, binPath: BIN });
// One participant's line out of the print: the states below are per address, and a word
// found anywhere in the output would be read off some other participant's line.
const muteLine = (out) => out.split('\n').find((l) => l.includes('worker:mute')) ?? '';
const beforeTurn = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
check(
  'PB-203: no end-of-turn mark — status does not call it UNANSWERED yet',
  !beforeTurn.out.includes(UNANSWERED_MARK),
  beforeTurn.out,
);
store.markTurn(HOME, OWING, 'worker:mute');
const afterTurn = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
check(
  'PB-203: the turn ended owing an answer — status names UNANSWERED, distinct from SILENT',
  afterTurn.out.includes(`${UNANSWERED_MARK} since ${askedAt}`) && !afterTurn.out.includes(`SILENT since ${askedAt}`),
  afterTurn.out,
);
// The line states the debt and nothing about the session: the snapshot was not parsed here,
// and the session part of the same line is the one that says so.
check(
  'UNANSWERED claims no liveness — beside it the session part carries the unknown',
  !/the session is alive/.test(muteLine(afterTurn.out)) &&
    !/respawn/.test(muteLine(afterTurn.out)) &&
    muteLine(afterTurn.out).includes(`session state "a2a-${OWING}-mute" is unknown`),
  muteLine(afterTurn.out),
);
// Mail that arrived after the debt began: the mailbox is the first repair, and the two
// states must not print on one line. The gate is the count status already took.
store.sendMessage(HOME, OWING, { from: 'orchestrator', to: 'worker:mute', type: 'question', body: 'new, unread' });
const withUnread = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
check(
  'unread mail outranks the debt — the line prints the count and not UNANSWERED',
  muteLine(withUnread.out).includes('unread 1') && !muteLine(withUnread.out).includes(UNANSWERED_MARK),
  muteLine(withUnread.out),
);
// The gate is a gate and not a removal: drained mailbox, and the state is printed again —
// now since the newer question, which is the debt that stands.
const againRead = store.readInbox(HOME, OWING, 'worker:mute');
const againAt = againRead.messages[againRead.messages.length - 1].ts;
store.markTurn(HOME, OWING, 'worker:mute');
const drained = await captureSplit(() => status(quietHost, { task: OWING, sessions: null }));
check(
  'the mailbox drained — UNANSWERED returns, now since the newer question',
  muteLine(drained.out).includes(`${UNANSWERED_MARK} since ${againAt}`),
  muteLine(drained.out),
);

// The environment remains a FALLBACK path and hasn't stopped working: that's how the guard is
// called by hand, and that's also how the workspace hook lives, which has no arguments at
// all. Take this away too — and the role resolves to `orchestrator`, i.e. exactly the state
// the mechanism lived in before .
store.sendMessage(HOME, TASK, { from: 'orchestrator', to: 'worker:api', type: 'review', body: 'second note' });
const byEnv = asWorker('worker:api', { args: false });
check(
  ': without arguments identity is taken from the environment — the fallback path for a manual run',
  byEnv.status === 2 && byEnv.stderr.includes('address=worker:api'),
  `status=${byEnv.status} ${byEnv.stderr}`,
);
const roleless = asWorker('', { args: false });
check(
  ": without a role in the environment the participant session resolves back to the orchestrator and its turn isn't held",
  roleless.status === 0 && roleless.stderr === '' && store.countInbox(HOME, TASK, 'worker:api') === 1,
  `status=${roleless.status} ${roleless.stderr} · unread for worker:api ${store.countInbox(HOME, TASK, 'worker:api')}`,
);
store.readInbox(HOME, TASK, 'worker:api');

// ---  for an address claimed by another session, the guard writes nothing ----
//
// The second line of defense after the arguments. It covers what the arguments don't: a
// manual run with a foreign triple in the environment, and a participant raised by a previous
// release — there identity still comes from the daemon's environment. Writing a foreign
// contact point here would mean redirecting the addressee's notifications into one's own
// session, and the turn-end mark would lie about someone else's turn.
// The log's short id vs. the writer's full uuid — two spellings of one session (measured
// 2026-09-03 on `claude` 2.1.251: `id: "e8c5be23"` while `sessionId: "e8c5be23-dfef-…"`).
const OWN_SHORT = 'e8c5be23';
const OWN_FULL = 'e8c5be23-dfef-4d20-bd96-e2a40a366b97';
const ALIEN_SESSION = '7f3a01bc-2210-4f61-9a0e-1c4d5e6f7a8b';
const CHUZHOY = 'chuzhoy-t20260903-020000';
store.createTask(HOME, { id: CHUZHOY, title: 'an address held by another session', owner: SESSION });
store.upsertParticipant(HOME, CHUZHOY, store.participantRecord('worker:api', { name: 'w-ch', session: OWN_SHORT }));
store.writeWake(HOME, CHUZHOY, 'worker:api', {
  socket: path.join(ROOT, 'svoy.sock'),
  token: 't',
  session: OWN_FULL,
});
store.markTurn(HOME, CHUZHOY, 'worker:api', '2020-01-01T00:00:00.000Z');
store.sendMessage(HOME, CHUZHOY, { from: 'orchestrator', to: 'worker:api', type: 'task', body: 'piece' });
const alienGuard = spawnSync(
  process.execPath,
  [BIN, 'promptobus', 'guard', '--role', 'worker:api', '--task', CHUZHOY, '--home', HOME],
  {
    cwd: SB,
    input: JSON.stringify({ session_id: ALIEN_SESSION, cwd: SB, hook_event_name: 'Stop' }),
    env: { ...process.env, PATH: `${STUB}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  },
);
check(
  ': a foreign session writes neither the contact point nor the turn-end mark for this address',
  alienGuard.status === 0 &&
    alienGuard.stderr === '' &&
    store.readWake(HOME, CHUZHOY, 'worker:api')?.socket === path.join(ROOT, 'svoy.sock') &&
    store.lastTurnAt(HOME, CHUZHOY, 'worker:api') === Date.parse('2020-01-01T00:00:00.000Z'),
  `status=${alienGuard.status} ${alienGuard.stderr}` +
    ` · ${JSON.stringify(store.readWake(HOME, CHUZHOY, 'worker:api'))}` +
    ` · mark ${store.lastTurnAt(HOME, CHUZHOY, 'worker:api')}`,
);
// The refusal must be visible from THIS door too: the guard's gate sits before `registerWake`,
// and if it stayed silent here, the most common route into trouble — a foreign Stop hook —
// would pass indistinguishably from a clean pass (second review round).
check(
  ": the guard logged its refusal in the warden's log",
  store
    .tailWardenLog(HOME, CHUZHOY, 10)
    .some((l) => l.includes('turn-end mark for address worker:api is refused') && l.includes(ALIEN_SESSION)),
  store.tailWardenLog(HOME, CHUZHOY, 5).join('\n') || '(log empty)',
);
// The owner's session writes both records with the same call: the gate tells a stranger from
// the owner apart, it doesn't forbid writing altogether. The log's short id vs. the full
// uuid — a prefix comparison.
const ownGuard = spawnSync(
  process.execPath,
  [BIN, 'promptobus', 'guard', '--role', 'worker:api', '--task', CHUZHOY, '--home', HOME],
  {
    cwd: SB,
    input: JSON.stringify({ session_id: OWN_FULL, cwd: SB, hook_event_name: 'Stop' }),
    env: { ...process.env, PATH: `${STUB}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  },
);
check(
  ": the owner's own session returns the turn with the same call — the gate tells a stranger apart, it doesn't lock the address",
  ownGuard.status === 2 && /mailbox has 1/.test(ownGuard.stderr),
  `status=${ownGuard.status} ${ownGuard.stderr}`,
);

// --- , review note: the session's contact point comes from the event PAYLOAD ------
//
// `CLAUDE_CODE_SESSION_ID` is not promised to the hook process by anything ([15]),
// and the guard resolves its own session from the payload's `session_id`. Read `registerWake`
// as a single environment — on a machine without the variable, the record would land WITHOUT
// the `session` field, meaning every turn end would wipe the owner's stamp, and the second
// line of defense would stop distinguishing at all. The environment here is therefore without
// it, exactly like the real hook.
const SDACHA = 'sdacha-t20260903-030000';
const SDACHA_SOCK = path.join(ROOT, 'sdacha.sock');
store.createTask(HOME, { id: SDACHA, title: 'a contact point from the hook', owner: SESSION });
store.upsertParticipant(HOME, SDACHA, store.participantRecord('worker:api', { name: 'w-sd' }));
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
check(
  ': the contact point is handed over with the session id from the event payload, not from the environment',
  handedOver.status === 0 &&
    store.readWake(HOME, SDACHA, 'worker:api')?.session === OWN_FULL &&
    store.readWake(HOME, SDACHA, 'worker:api')?.socket === SDACHA_SOCK,
  `status=${handedOver.status} ${handedOver.stderr} · ${JSON.stringify(store.readWake(HOME, SDACHA, 'worker:api'))}`,
);

// The task has no `waits/` directory at all — the guard's counter must spin itself up rather
// than choke on the missing directory: a silent write failure would zero out the whole
// safeguard.
const FRESH = 'guard-fresh-t20260829-130000';
store.createTask(HOME, { id: FRESH, title: 'the counter starts from nothing', owner: SESSION });
store.upsertParticipant(HOME, FRESH, store.participantRecord('worker:api', { name: WORKER_NAME }));
store.sendMessage(HOME, FRESH, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'result' });
const fresh = cli({ PROMPTOBUS_TASK: FRESH });
check(
  "waits/ doesn't exist yet: the turn is returned on unread mail, the counter spins itself up",
  fresh.status === 2 && /mailbox has 1/.test(fresh.stderr) && existsSync(guardMarkFile(HOME, FRESH, 'orchestrator')),
  `status=${fresh.status} ${fresh.stderr}`,
);

// A closed task isn't guarded: there's nothing left to send there. The binding doesn't
// survive `promptobus done`, but a declared PROMPTOBUS_TASK outlives the closing.
store.closeTask(HOME, FRESH);
const closed = cli({ PROMPTOBUS_TASK: FRESH });
check(
  `closed task: the guard stays silent even though the mailbox has unread mail`,
  closed.status === 0 && closed.stderr === '',
  `status=${closed.status} ${closed.stderr}`,
);

// There's no workspace and PROMPTOBUS_HOME isn't set — the guard stays silent instead of
// crashing: it sits on every turn end, and running from an unrelated directory is no reason
// to get in the session's way.
const NOWHERE = makeSandbox('promptobus-promptobus-guard-nowhere-');
const homeless = spawnSync(process.execPath, [BIN, 'guard'], {
  cwd: NOWHERE,
  env: Object.fromEntries(
    Object.entries({ ...process.env, CLAUDE_CODE_SESSION_ID: SESSION }).filter(
      ([k]) => !['PROMPTOBUS_HOME', 'PROMPTOBUS_TASK', 'PROMPTOBUS_ROLE', ['A', 'TI_AGENTS_ROOT'].join('')].includes(k),
    ),
  ),
  encoding: 'utf8',
});
check(
  'outside the workspace: stays silent and exits zero instead of crashing',
  homeless.status === 0 && homeless.stdout === '' && homeless.stderr === '',
  `status=${homeless.status} out=${JSON.stringify(homeless.stdout)} err=${JSON.stringify(homeless.stderr)}`,
);

// --- layout section and a live hook run -----------------------------------------

// : the hook command lives on disk longer than the process that wrote it, so the binary
// inside it is the workspace's own. There's no package in the fixture, and the path stays
// its own; what's checked here is only that root reaches layoutAgentsBin instead of being
// ignored.
const PACK_BIN = path.join(here, '..', 'bin', 'promptobus.js');
const layoutHost = createStandaloneHost({ cwd: ROOT, binPath: PACK_BIN });
const guardRoot = path.join(SB, 'guard-root');
writeHostConfig(guardRoot);
const plantedBin = path.join(guardRoot, 'node_modules', 'promptobus', 'bin', 'promptobus.js');
mkdirSync(path.dirname(plantedBin), { recursive: true });
writeFileSync(plantedBin, '// stub entry\n');
const plantedHost = createStandaloneHost({ cwd: guardRoot, binPath: plantedBin });
check(
  ": the guard's command calls the CLI the host named, not the running process",
  guardHookSettings(plantedHost)[GUARD_HOOK_EVENT][0].hooks[0].command.includes(`"${plantedBin}"`),
  guardHookSettings(plantedHost)[GUARD_HOOK_EVENT][0].hooks[0].command,
);

const section = guardHookSettings(layoutHost);
const group = section[GUARD_HOOK_EVENT][0];
check(
  'section: Stop and SessionStart at the root, one group per event with no matcher',
  Object.keys(section).length === 2 &&
    section[GUARD_HOOK_EVENT].length === 1 &&
    section[GUARD_START_EVENT].length === 1 &&
    group.matcher === undefined &&
    group.hooks.length === 1,
  JSON.stringify(section),
);
check(
  'section: SessionStart calls the same command as Stop',
  section[GUARD_START_EVENT][0].hooks[0].command === group.hooks[0].command,
  section[GUARD_START_EVENT][0].hooks[0].command,
);
check(
  'section: the command calls an absolute node, an absolute binary, and the guard subcommand',
  group.hooks[0].type === 'command' &&
    group.hooks[0].command === `"${process.execPath}" "${PACK_BIN}" promptobus guard`,
  group.hooks[0].command,
);

const winIdentity = {
  address: 'worker:space value',
  taskId: 'task space',
  home: 'C:\\Users\\A\\promptobus home',
};
const winCommand = guardHookSettings(layoutHost, winIdentity, 'win32')[GUARD_HOOK_EVENT][0].hooks[0].command;
check(
  'section: win32 quotes guard identity values but leaves command words and flags bare',
  winCommand ===
    `"${process.execPath}" "${PACK_BIN}" promptobus guard --role "worker:space value" --task "task space" --home "C:\\Users\\A\\promptobus home"`,
  winCommand,
);

// A live run of the assembly: exactly the command layout puts into settings.json is run with
// the `Stop` event payload on stdin — that's how Claude Code calls it. We check what the
// harness will see: code 2 and the reason in stderr. Measured on binary 2.1.251: code 2 gives
// a `blockingError` with the stderr text, any other non-zero code is just a warning that
// doesn't return the turn.
send('question', 'a live hook run');
const hookRun = asHook(stopEvent());
check(
  'live run: the Stop event on stdin — code 2 and the reason in stderr',
  hookRun.status === 2 && hookRun.stderr.includes(GUARD_MARK) && hookRun.stdout === '',
  `status=${hookRun.status} out=${JSON.stringify(hookRun.stdout)} err=${hookRun.stderr}`,
);

// Identity came FROM THE PAYLOAD: the environment variable is absent from this run entirely.
// The  measurement about `CLAUDE_CODE_SESSION_ID` was taken on the MCP server's child
// process, and nothing promises that variable to the hook process — were it missing, the
// guard would silently fail to work on every turn, indistinguishable from a clean pass.
check(
  'identity: session_id is taken from the payload, not from the environment',
  hookRun.stderr.includes(`task=${TASK}`),
  hookRun.stderr,
);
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
check(
  'throughput: a hook observation is appended beside the guard mark without journal mutation',
  throughputHook.status === 0 &&
    throughput?.outputTokens === 184 &&
    throughput?.generationDurationSec === null &&
    throughput?.tokensPerSecond === null &&
    workerAfterHook?.metadata?.throughput === undefined &&
    (statSync(throughputFile).mode & 0o777) === 0o600,
  `status=${throughputHook.status} sidecar=${JSON.stringify(throughput)} metadata=${JSON.stringify(workerAfterHook?.metadata?.throughput)}`,
);
if (orchListening.ok) {
  const wrongSession = asHook(stopEvent('sess-postoronnyaya-9999'), { PROMPTOBUS_TASK: '' });
  const wrongText = (() => {
    try {
      return JSON.parse(wrongSession.stdout).systemMessage;
    } catch {
      return '';
    }
  })();
  check(
    'identity: a foreign session_id finds no binding — no turn return, only the root dead-warden hint',
    wrongSession.status === 0 &&
      wrongSession.stderr === '' &&
      wrongText.includes(WARDEN_MARK) &&
      wrongText.includes(TASK),
    `status=${wrongSession.status} out=${JSON.stringify(wrongSession.stdout)}`,
  );
}
// The on-disk binding for SESSION already exists (above) — and by it the task resolves
// without PROMPTOBUS_TASK.
const boundByEvent = asHook(stopEvent(), { PROMPTOBUS_TASK: '' });
check(
  'identity: the on-disk binding is found by the session_id from the payload',
  boundByEvent.status === 2 && boundByEvent.stderr.includes(`task=${TASK}`),
  `status=${boundByEvent.status} ${boundByEvent.stderr}`,
);

// There's no payload, or it doesn't parse — the fallback path through the environment. This
// is how a human calls the guard by hand, and there's no reason to refuse them just because
// stdin is empty. The second message here isn't for show: two returns on this state have
// already happened, and without a state change a third would be a legitimate pass-through —
// the check would be silent about the wrong thing.
send('status', 'second — the state has changed');
const noPayload = spawnSync(process.execPath, [BIN, 'guard'], {
  cwd: SB,
  input: 'not json at all',
  env: {
    ...process.env,
    PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: TASK,
    PROMPTOBUS_ROLE: 'orchestrator',
    CLAUDE_CODE_SESSION_ID: SESSION,
  },
  encoding: 'utf8',
});
check(
  "fallback path: the payload didn't parse — identity is taken from the environment",
  noPayload.status === 2 && noPayload.stderr.includes(GUARD_MARK),
  `status=${noPayload.status} ${noPayload.stderr}`,
);
store.readInbox(HOME, TASK, 'orchestrator');

// Dest has no plugin settings merge. Standalone host does not plant Stop groups into
// a consumer's ~/.claude/settings.json — that is the host adapter's job.
check(
  'standalone: the guard section is self-contained — the hook command is in place',
  typeof group.hooks[0].command === 'string' && group.hooks[0].command.includes('guard'),
  group.hooks[0].command,
);

// The counter lives inside the task's own directory, not one of its own: cleaning up the task
// sweeps it away along with the rest of its state.
check(
  "the counter lives in the task's waits/ directory",
  path.dirname(MARK_FILE) === path.join(store.taskDir(HOME, TASK), 'waits'),
  `${MARK_FILE} · ${store.taskDir(HOME, TASK)}`,
);
// The name is the address plus a suffix, and a colon in a filename gives way to a hyphen
// (Windows). Two addresses of the same task therefore have different counters: a shared one
// would be reset by someone else's turn.
const workerMark = guardMarkFile(HOME, TASK, 'worker:api');
check(
  'the counter is named by address: colon gives way to hyphen, suffix .guard.json',
  path.basename(MARK_FILE) === 'orchestrator.guard.json' && path.basename(workerMark) === 'worker-api.guard.json',
  `${path.basename(MARK_FILE)} · ${path.basename(workerMark)}`,
);

// An unrelated adjacent directory never becomes the current mailbox.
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

check(
  ': an unrelated adjacent directory is untouched',
  existsSync(MIG_LEFTOVER) && readdirSync(path.join(MIG_LEFTOVER, 'tasks')).sort().join(',') === beforeGuard.join(','),
  `legacy ${existsSync(MIG_LEFTOVER) ? 'kept' : 'gone'} · guard ${migRun.status} ${migRun.stderr}`,
);
check(
  ': guard does not treat an unrelated directory as the live mailbox',
  migRun.status === 0 && !migRun.stderr.includes(GUARD_MARK),
  `code ${migRun.status} · out «${migRun.stdout.trim()}» · err «${migRun.stderr.trim()}»`,
);

// Unread in the live .promptobus still returns the turn even if a leftover catalog sits nearby.
const BOTH_ROOT = path.join(ROOT, 'oba-kornya');
writeHostConfig(BOTH_ROOT);
const BOTH_HOME = path.join(BOTH_ROOT, '.promptobus');
const BOTH_TASK = 'guard-oba-t20260902-101000';
store.createTask(BOTH_HOME, { id: BOTH_TASK, title: 'both roots at once', owner: SESSION });
store.upsertParticipant(BOTH_HOME, BOTH_TASK, store.participantRecord('worker:api', { name: WORKER_NAME }));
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

check(
  ': leftover catalog does not skip the live mailbox — unread still returns the turn',
  bothRun.status === 2 &&
    /mailbox has 1/.test(bothRun.stderr) &&
    store.countInbox(BOTH_HOME, BOTH_TASK, 'orchestrator') === 1,
  `code ${bothRun.status} · out «${bothRun.stdout.trim()}» · err «${bothRun.stderr.trim()}»` +
    ` · unread ${store.countInbox(BOTH_HOME, BOTH_TASK, 'orchestrator')}`,
);
check(
  ': leftover catalog and live store both stay on disk',
  existsSync(path.join(BOTH_ROOT, 'unrelated', 'mail')) && existsSync(BOTH_HOME),
);

// A retained wake from a previous owner proves nothing about the current owner.
const CONTACT_ROOT = path.join(ROOT, 'contact-root');
mkdirSync(CONTACT_ROOT);
const CONTACT_HOME = path.join(CONTACT_ROOT, '.promptobus');
const CONTACT_TASK = 'contact-t20261006-100000';
const PREVIOUS_OWNER = 'fixture-previous-owner';
const CURRENT_OWNER = 'fixture-current-owner';
const UNRELATED_SESSION = 'fixture-unrelated-chat';
store.createTask(CONTACT_HOME, { id: CONTACT_TASK, title: 'changed owner contact', owner: PREVIOUS_OWNER });
store.upsertParticipant(
  CONTACT_HOME,
  CONTACT_TASK,
  store.participantRecord('worker:fixture', { name: 'fixture-worker' }),
);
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
const currentLiveHint = await successorHint(
  { home: CONTACT_HOME },
  CONTACT_ROOT,
  UNRELATED_SESSION,
  contactStart,
  stoppedContactProbe,
);
check(
  'successor: changed current owner with a matching live contact stays silent without probing',
  currentLiveHint === null && contactProbes.length === 0,
  JSON.stringify({ currentLiveHint, contactProbes }),
);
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
  const hint = await successorHint(
    { home: CONTACT_HOME },
    CONTACT_ROOT,
    UNRELATED_SESSION,
    contactStart,
    stoppedContactProbe,
    quietHost,
  );
  check(
    `successor: stale owner stamp — ${name} neither hints nor probes`,
    hint === null && contactProbes.length === 0,
    JSON.stringify({ hint, contactProbes }),
  );
}
store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', {
  socket: path.join(CONTACT_ROOT, 'missing-current.sock'),
  session: CURRENT_OWNER,
  token: 't',
});
const unavailableHint = await successorHint(
  { home: CONTACT_HOME },
  CONTACT_ROOT,
  UNRELATED_SESSION,
  contactStart,
  stoppedContactProbe,
);
const unavailableText = unavailableHint?.payload?.hookSpecificOutput?.additionalContext ?? '';
check(
  'successor: an unrelated SessionStart needs explicit user direction for unavailable current contact',
  unavailableHint?.code === 0 &&
    unavailableText.includes('contact appears unavailable') &&
    unavailableText.includes('explicit user direction') &&
    !/claim\s*:\s*true|take the mailbox|is dead since/.test(unavailableText),
  JSON.stringify(unavailableHint),
);
store.writeWake(CONTACT_HOME, CONTACT_TASK, 'orchestrator', { socket: previousContact, token: 't' });
contactProbes = [];
const legacyDeadHint = await successorHint(
  { home: CONTACT_HOME },
  CONTACT_ROOT,
  'fixture-legacy-dead',
  contactStart,
  stoppedContactProbe,
);
check(
  'successor: an unstamped legacy contact still probes and reports an unavailable endpoint',
  legacyDeadHint?.payload?.systemMessage.includes('explicit user direction') && contactProbes.length === 1,
  JSON.stringify({ legacyDeadHint, contactProbes }),
);
let legacyLiveProbes = 0;
const legacyLiveHint = await successorHint(
  { home: CONTACT_HOME },
  CONTACT_ROOT,
  'fixture-legacy-live',
  contactStart,
  async () => {
    legacyLiveProbes += 1;
    return { dead: false, error: null };
  },
);
check(
  'successor: an unstamped legacy live contact still probes and stays silent',
  legacyLiveHint === null && legacyLiveProbes === 1,
  JSON.stringify({ legacyLiveHint, legacyLiveProbes }),
);
check(
  'successor: stale and unavailable contact hints preserve the current owner and unread mail',
  store.taskOwner(CONTACT_HOME, CONTACT_TASK) === CURRENT_OWNER &&
    store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator') === 1,
  `${store.taskOwner(CONTACT_HOME, CONTACT_TASK)} · ${store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator')}`,
);
const formerOwner = store.claimOwnership(CONTACT_HOME, CONTACT_TASK, 'fixture-authorized-recovery');
check(
  'successor: explicit manual recovery still claims and binds an isolated fixture mailbox',
  formerOwner === CURRENT_OWNER &&
    store.taskOwner(CONTACT_HOME, CONTACT_TASK) === 'fixture-authorized-recovery' &&
    store.boundTaskId(CONTACT_HOME, 'fixture-authorized-recovery') === CONTACT_TASK &&
    store.countInbox(CONTACT_HOME, CONTACT_TASK, 'orchestrator') === 1,
  JSON.stringify({ formerOwner, owner: store.taskOwner(CONTACT_HOME, CONTACT_TASK) }),
);

// --- orchestrator successor: a root detector, not an auto-claim --------------------
const SUCC = 'succ-t20260904-010000';
const OLD_ORCH = 'sess-old-orch-aaaa';
const HEIR = 'sess-heir-bbbb';
const WORKER_SID = 'sess-worker-succ-cccc';
const asHeir = (session, { cwd = SB, role = '', task = '', event = 'Stop' } = {}) =>
  spawnSync(process.execPath, [BIN, 'guard'], {
    cwd,
    input: JSON.stringify({ session_id: session, cwd, hook_event_name: event }),
    env: Object.fromEntries(
      Object.entries({
        ...process.env,
        PATH: `${STUB}${path.delimiter}${process.env.PATH}`,
        PROMPTOBUS_HOME: HOME,
        PROMPTOBUS_TASK: task,
        PROMPTOBUS_ROLE: role,
      }).filter(([k, v]) => k !== 'CLAUDE_CODE_SESSION_ID' && v !== ''),
    ),
    encoding: 'utf8',
  });
const heirSaid = (run) => {
  try {
    return JSON.parse(run.stdout);
  } catch {
    return null;
  }
};

const EXIT_TASK = 'guard-exit-t20260913';
store.createTask(HOME, { id: EXIT_TASK, title: 'an exit mark', owner: SESSION });
store.upsertParticipant(HOME, EXIT_TASK, store.participantRecord('worker:api', { name: 'w-exit' }));
store.writeWardenExit(HOME, EXIT_TASK, {
  reason: 'sat out the overall ceiling 6 h',
  at: '2026-09-13T01:05:21.473Z',
});
const exitRun = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: EXIT_TASK,
  PROMPTOBUS_ROLE: 'orchestrator',
});
const exitText = heirSaid(exitRun)?.systemMessage ?? '';
check(
  'loop guard: a dead warden is named on the turn end with the raise route',
  exitRun.status === 0 && exitText.includes(WARDEN_MARK) && /promptobus warden/.test(exitText),
  exitText || JSON.stringify(exitRun),
);
check(
  'loop guard: orchestrator Stop clears the exit mark after naming it',
  store.readWardenExit(HOME, EXIT_TASK) === null,
);
const { ensureWarden } = await import(path.join(here, '..', 'lib', 'warden.js'));
const ERASE_TASK = 'guard-erase-exit-t20260913';
store.createTask(HOME, { id: ERASE_TASK, title: 'autostart does not erase the mark', owner: SESSION });
store.writeWardenExit(HOME, ERASE_TASK, {
  reason: 'sat out the overall ceiling 6 h',
  at: '2026-09-13T01:05:21.473Z',
});
ensureWarden(HOME, ERASE_TASK, { env: {}, launch: () => 4242, host: createStandaloneHost(ROOT) });
check(
  'ensureWarden before orchestrator Stop does not erase the exit mark',
  store.readWardenExit(HOME, ERASE_TASK) !== null,
);
store.clearWarden(HOME, ERASE_TASK);
const REPL_TASK = 'guard-repl-warden-t20260913';
store.createTask(HOME, { id: REPL_TASK, title: 'a successor does not hide the mark', owner: SESSION });
store.writeWardenExit(HOME, REPL_TASK, {
  reason: 'sat out the overall ceiling 6 h',
  at: '2026-09-13T01:05:21.475Z',
});
ensureWarden(HOME, REPL_TASK, { env: {}, launch: () => 4242, host: createStandaloneHost(ROOT) });
store.claimWarden(HOME, REPL_TASK, { cli: 'successor' });
const replRun = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: REPL_TASK,
  PROMPTOBUS_ROLE: 'orchestrator',
});
const replText = heirSaid(replRun)?.systemMessage ?? '';
check(
  'loop guard: a prior departure with a live successor names the gap, not a raise route',
  replRun.status === 0 &&
    replText.includes('sat out the overall ceiling 6 h') &&
    replText.includes('successor is watching') &&
    !replText.includes(WARDEN_MARK) &&
    !/promptobus warden/.test(replText),
  replText || JSON.stringify(replRun),
);
store.clearWarden(HOME, REPL_TASK);
store.claimWarden(HOME, EXIT_TASK, { cli: 'probe' });
const liveRun = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: EXIT_TASK,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: a live warden leaves the exit notice silent',
  liveRun.status === 0 && liveRun.stdout === '' && liveRun.stderr === '',
  `status=${liveRun.status} out=${JSON.stringify(liveRun.stdout)} err=${JSON.stringify(liveRun.stderr)}`,
);
store.clearWarden(HOME, EXIT_TASK);

const LOOP_NOEXIT = 'guard-loop-noexit-t20260913';
store.createTask(HOME, { id: LOOP_NOEXIT, title: 'loop without an exit mark', owner: SESSION });
store.upsertParticipant(HOME, LOOP_NOEXIT, store.participantRecord('worker:api', { name: 'w-loop-noexit' }));
store.sendMessage(HOME, LOOP_NOEXIT, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
const loopNoExitRun = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_NOEXIT,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: dead warden without an exit note names the raise route on Stop',
  loopNoExitRun.status === 2 &&
    /without leaving a note/.test(loopNoExitRun.stderr) &&
    /promptobus warden/.test(loopNoExitRun.stderr),
  loopNoExitRun.stderr || JSON.stringify(loopNoExitRun),
);
store.claimWarden(HOME, LOOP_NOEXIT, { cli: 'probe' });
const loopNoExitLive = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_NOEXIT,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: a live warden stays silent about a missing exit note',
  loopNoExitLive.status === 2 && !/without leaving a note/.test(loopNoExitLive.stderr),
  loopNoExitLive.stderr || JSON.stringify(loopNoExitLive),
);
store.clearWarden(HOME, LOOP_NOEXIT);
// Drained on the way out: the guard watches every task this session owns, so a mailbox left full
// here would return the turn of the blocks below and say nothing about their subject.
store.readInbox(HOME, LOOP_NOEXIT, 'orchestrator');

const LOOP_RELIVE = 'guard-loop-relive-t20260913';
store.createTask(HOME, { id: LOOP_RELIVE, title: 'a repeat without a mark after a live warden', owner: SESSION });
store.upsertParticipant(HOME, LOOP_RELIVE, store.participantRecord('worker:api', { name: 'w-loop-relive' }));
store.sendMessage(HOME, LOOP_RELIVE, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
const loopRelive1 = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_RELIVE,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: first dead warden without exit note warns',
  loopRelive1.status === 2 && /without leaving a note/.test(loopRelive1.stderr),
  loopRelive1.stderr || JSON.stringify(loopRelive1),
);
store.claimWarden(HOME, LOOP_RELIVE, { cli: 'relive' });
store.clearWarden(HOME, LOOP_RELIVE);
const loopRelive2 = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_RELIVE,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: second death with same unread warns again after live warden',
  loopRelive2.status === 2 && /without leaving a note/.test(loopRelive2.stderr),
  loopRelive2.stderr || JSON.stringify(loopRelive2),
);
store.readInbox(HOME, LOOP_RELIVE, 'orchestrator');

const LOOP_DRAIN = 'guard-loop-drain-t20260913';
store.createTask(HOME, { id: LOOP_DRAIN, title: 'a repeat without a mark after a drained mailbox', owner: SESSION });
store.upsertParticipant(HOME, LOOP_DRAIN, store.participantRecord('worker:api', { name: 'w-loop-drain' }));
store.sendMessage(HOME, LOOP_DRAIN, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
const loopDrain1 = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_DRAIN,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: dead warden without exit note warns before drain',
  loopDrain1.status === 2 && /without leaving a note/.test(loopDrain1.stderr),
  loopDrain1.stderr || JSON.stringify(loopDrain1),
);
store.readInbox(HOME, LOOP_DRAIN, 'orchestrator');
const loopDrainQuiet = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_DRAIN,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: drained inbox clears the no-exit mark',
  loopDrainQuiet.status === 0 && loopDrainQuiet.stdout === '' && loopDrainQuiet.stderr === '',
  `status=${loopDrainQuiet.status} out=${JSON.stringify(loopDrainQuiet.stdout)} err=${JSON.stringify(loopDrainQuiet.stderr)}`,
);
store.sendMessage(HOME, LOOP_DRAIN, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'more' });
const loopDrain2 = asHook(stopEvent(SESSION), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LOOP_DRAIN,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'loop guard: second death with same unread warns again after drain',
  loopDrain2.status === 2 && /without leaving a note/.test(loopDrain2.stderr),
  loopDrain2.stderr || JSON.stringify(loopDrain2),
);

let probeCalls = 0;
const countingProbe = async (socket) => {
  probeCalls += 1;
  return probeContactPoint(socket);
};
await successorHint({ home: HOME }, SB, HEIR, undefined, countingProbe);
check('successor: live owner — probe is not called', probeCalls === 0, String(probeCalls));

const liveOwner = asHeir(HEIR);
check(
  'successor: owner is alive — the guard stays silent for a foreign session at the root',
  liveOwner.status === 0 && liveOwner.stdout === '' && liveOwner.stderr === '',
  `status=${liveOwner.status} out=${JSON.stringify(liveOwner.stdout)} err=${JSON.stringify(liveOwner.stderr)}`,
);

const WDN_DEAD = 'wdn-dead-t20260913';
const LIVE_ORCH = 'sess-live-orch-dddd';
store.createTask(HOME, { id: WDN_DEAD, title: 'a live owner, a dead warden', owner: LIVE_ORCH });
store.upsertParticipant(HOME, WDN_DEAD, store.participantRecord('worker:api', { name: 'w-dead' }));
store.sendMessage(HOME, WDN_DEAD, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
store.writeWardenExit(HOME, WDN_DEAD, {
  reason: 'sat out the overall ceiling 6 h',
  at: '2026-09-13T01:05:21.473Z',
});
if (orchListening.ok) {
  store.writeWake(HOME, WDN_DEAD, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });
  const wdnHint = asHeir(HEIR);
  const wdnText = heirSaid(wdnHint)?.systemMessage ?? '';
  check(
    'successor: live owner and dead warden with unread — the guard names the raise route',
    wdnHint.status === 0 &&
      wdnText.includes(WDN_DEAD) &&
      wdnText.includes(WARDEN_MARK) &&
      /promptobus warden/.test(wdnText),
    wdnText || JSON.stringify(wdnHint),
  );

  const WDN_TURN = 'wdn-turn-t20260913';
  store.createTask(HOME, { id: WDN_TURN, title: 'a socket with #turn', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_TURN, store.participantRecord('worker:api', { name: 'w-turn' }));
  store.sendMessage(HOME, WDN_TURN, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
  store.writeWardenExit(HOME, WDN_TURN, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-13T01:05:21.474Z',
  });
  store.writeWake(HOME, WDN_TURN, 'orchestrator', {
    socket: `${ORCH_SOCK}#42`,
    token: 't',
    session: LIVE_ORCH,
  });
  const turnHint = asHeir(HEIR);
  const turnText = heirSaid(turnHint)?.systemMessage ?? '';
  check(
    'successor: #<turn> on the wake socket does not hide a live owner',
    turnHint.status === 0 && turnText.includes(WDN_TURN) && turnText.includes(WARDEN_MARK),
    turnText || JSON.stringify(turnHint),
  );

  const WDN_TURN_NOSID = 'wdn-turn-nosid-t20260913';
  store.createTask(HOME, { id: WDN_TURN_NOSID, title: 'a #turn socket without session', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_TURN_NOSID, store.participantRecord('worker:api', { name: 'w-turn-ns' }));
  store.sendMessage(HOME, WDN_TURN_NOSID, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
  store.writeWardenExit(HOME, WDN_TURN_NOSID, {
    reason: 'sat out the overall ceiling 6 h',
    at: '2026-09-13T01:05:21.476Z',
  });
  store.writeWake(HOME, WDN_TURN_NOSID, 'orchestrator', { socket: `${ORCH_SOCK}#7`, token: 't' });
  const turnNsHint = asHeir(HEIR);
  const turnNsText = heirSaid(turnNsHint)?.systemMessage ?? '';
  check(
    'successor: #<turn> without a trusted session stamp still finds a live owner',
    turnNsHint.status === 0 && turnNsText.includes(WDN_TURN_NOSID) && turnNsText.includes(WARDEN_MARK),
    turnNsText || JSON.stringify(turnNsHint),
  );

  const WDN_NOEXIT = 'wdn-noexit-t20260913';
  store.createTask(HOME, { id: WDN_NOEXIT, title: 'no exit mark', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_NOEXIT, store.participantRecord('worker:api', { name: 'w-noexit' }));
  store.sendMessage(HOME, WDN_NOEXIT, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
  store.writeWake(HOME, WDN_NOEXIT, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });
  const noExitHint = asHeir(HEIR);
  const noExitText = heirSaid(noExitHint)?.systemMessage ?? '';
  check(
    'successor: dead warden without an exit note still names the raise route',
    noExitHint.status === 0 && noExitText.includes(WDN_NOEXIT) && /without leaving a note/.test(noExitText),
    noExitText || JSON.stringify(noExitHint),
  );

  const WDN_RELIVE = 'wdn-relive-t20260913';
  store.createTask(HOME, { id: WDN_RELIVE, title: 'a repeat without a mark after a live warden', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_RELIVE, store.participantRecord('worker:api', { name: 'w-relive' }));
  store.sendMessage(HOME, WDN_RELIVE, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
  store.writeWake(HOME, WDN_RELIVE, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });
  const wdnRelive1 = asHeir(HEIR);
  const wdnRelive1Text = heirSaid(wdnRelive1)?.systemMessage ?? '';
  check(
    'successor: first dead warden without exit note warns',
    wdnRelive1.status === 0 && wdnRelive1Text.includes(WDN_RELIVE) && /without leaving a note/.test(wdnRelive1Text),
    wdnRelive1Text || JSON.stringify(wdnRelive1),
  );
  store.claimWarden(HOME, WDN_RELIVE, { cli: 'relive' });
  store.clearWarden(HOME, WDN_RELIVE);
  const wdnRelive2 = asHeir(HEIR);
  const wdnRelive2Text = heirSaid(wdnRelive2)?.systemMessage ?? '';
  check(
    'successor: second death with same unread warns again after live warden',
    wdnRelive2.status === 0 && wdnRelive2Text.includes(WDN_RELIVE) && /without leaving a note/.test(wdnRelive2Text),
    wdnRelive2Text || JSON.stringify(wdnRelive2),
  );

  const WDN_DRAIN = 'wdn-drain-t20260913';
  store.createTask(HOME, { id: WDN_DRAIN, title: 'a repeat without a mark after a drained mailbox', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_DRAIN, store.participantRecord('worker:api', { name: 'w-drain' }));
  store.sendMessage(HOME, WDN_DRAIN, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
  store.writeWake(HOME, WDN_DRAIN, 'orchestrator', { socket: ORCH_SOCK, token: 't', session: LIVE_ORCH });
  const wdnDrain1 = asHeir(HEIR);
  const wdnDrain1Text = heirSaid(wdnDrain1)?.systemMessage ?? '';
  check(
    'successor: dead warden without exit note warns before drain',
    wdnDrain1.status === 0 && wdnDrain1Text.includes(WDN_DRAIN) && /without leaving a note/.test(wdnDrain1Text),
    wdnDrain1Text || JSON.stringify(wdnDrain1),
  );
  store.readInbox(HOME, WDN_DRAIN, 'orchestrator');
  const wdnDrainQuiet = asHeir(HEIR);
  const wdnDrainQuietText = heirSaid(wdnDrainQuiet)?.systemMessage ?? '';
  check(
    'successor: drained inbox clears the no-exit mark',
    wdnDrainQuiet.status === 0 && !/without leaving a note/.test(wdnDrainQuietText),
    wdnDrainQuietText || JSON.stringify(wdnDrainQuiet),
  );
  store.sendMessage(HOME, WDN_DRAIN, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'more' });
  const wdnDrain2 = asHeir(HEIR);
  const wdnDrain2Text = heirSaid(wdnDrain2)?.systemMessage ?? '';
  check(
    'successor: second death with same unread warns again after drain',
    wdnDrain2.status === 0 && wdnDrain2Text.includes(WDN_DRAIN) && /without leaving a note/.test(wdnDrain2Text),
    wdnDrain2Text || JSON.stringify(wdnDrain2),
  );

  // The boundary the dead-warden advice rests on: everyone in the root gets the
  // ADVICE, only the owner gets the TURN BACK ([01-overview](../docs/reference/01-overview.md) § Warden).
  const WDN_BOUND = 'wdn-boundary-t20260914';
  store.createTask(HOME, { id: WDN_BOUND, title: 'the line between advice and returning the turn', owner: LIVE_ORCH });
  store.upsertParticipant(HOME, WDN_BOUND, store.participantRecord('worker:api', { name: 'w-bound' }));
  store.sendMessage(HOME, WDN_BOUND, { from: 'worker:api', to: 'orchestrator', type: 'result', body: 'waiting' });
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
  check(
    'warden boundary: a live warden is silence for a stranger too — the advice is about an empty seat',
    liveWardenQuiet.status === 0 && !(heirSaid(liveWardenQuiet)?.systemMessage ?? '').includes(WDN_BOUND),
    heirSaid(liveWardenQuiet)?.systemMessage ?? JSON.stringify(liveWardenQuiet),
  );

  const stranger = asHeir('sess-stranger-224');
  const strangerText = heirSaid(stranger)?.systemMessage ?? '';
  check(
    'warden boundary: a session that owns nothing on this task gets the advice',
    stranger.status === 0 &&
      strangerText.includes(WDN_BOUND) &&
      strangerText.includes(WARDEN_MARK) &&
      /promptobus warden/.test(strangerText),
    strangerText || JSON.stringify(stranger),
  );
  check(
    'warden boundary: and it does NOT get the turn back — that half stays with the owner',
    stranger.status === 0 && stranger.stderr === '',
    `status=${stranger.status} err=${JSON.stringify(stranger.stderr)}`,
  );

  const ownerTurn = asHook(stopEvent(LIVE_ORCH), {
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: WDN_BOUND,
    PROMPTOBUS_ROLE: 'orchestrator',
  });
  check(
    'warden boundary: the owner gets both halves — the advice and the turn back',
    ownerTurn.status === 2 &&
      ownerTurn.stderr.includes(GUARD_MARK) &&
      ownerTurn.stderr.includes(WARDEN_MARK) &&
      /promptobus warden/.test(ownerTurn.stderr),
    `status=${ownerTurn.status} err=${JSON.stringify(ownerTurn.stderr)}`,
  );
}

const START_SID = 'sess-bound-start-dddd';
const START_TASK = 'start-t20260904-030000';
store.createTask(HOME, { id: START_TASK, title: 'SessionStart does not guard', owner: START_SID });
store.upsertParticipant(HOME, START_TASK, store.participantRecord('worker:api', { name: 'w-start' }));
store.sendMessage(HOME, START_TASK, {
  from: 'worker:api',
  to: 'orchestrator',
  type: 'result',
  body: 'unread mail at start',
});
store.bindIfOwner(HOME, START_TASK, START_SID);
const startBound = asHeir(START_SID, { event: 'SessionStart', role: 'orchestrator', task: START_TASK });
const startBoundMark = guardMarkFile(HOME, START_TASK, 'orchestrator');
check(
  'successor: SessionStart for a session with a live binding does not return the turn',
  startBound.status === 0 && !startBound.stderr.includes(GUARD_MARK) && !existsSync(startBoundMark),
  `status=${startBound.status} err=${JSON.stringify(startBound.stderr)} mark=${existsSync(startBoundMark)}`,
);

store.createTask(HOME, { id: SUCC, title: 'a successor after an id change', owner: OLD_ORCH });
store.upsertParticipant(
  HOME,
  SUCC,
  store.participantRecord('worker:api', {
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
store.createTask(HOME, { id: emptyDead, title: 'dead with no unread mail', owner: OLD_ORCH });
store.writeWake(HOME, emptyDead, 'orchestrator', {
  socket: path.join(ROOT, 'empty-dead.sock'),
  token: 't',
  session: OLD_ORCH,
});

const deadHint = asHeir(HEIR);
const deadText = heirSaid(deadHint)?.systemMessage ?? '';
check(
  "successor: owner's socket is ENOENT — the guard prints the task id and the explicit user direction requirement",
  deadHint.status === 0 &&
    deadHint.stderr === '' &&
    deadText.includes(SUCC) &&
    deadText.includes('a successor after an id change') &&
    deadText.includes(OLD_ORCH) &&
    deadText.includes('2026-09-03T20:31:43.000Z') &&
    /unread 1/.test(deadText) &&
    deadText.includes('explicit user direction') &&
    !/claim\s*:\s*true|take the mailbox|is dead since/.test(deadText) &&
    !deadText.includes(emptyDead),
  `status=${deadHint.status} out=${JSON.stringify(deadHint.stdout)} err=${JSON.stringify(deadHint.stderr)}`,
);
check(
  'successor: the turn is not returned — a foreign session at the root is not obligated to be the successor',
  deadHint.status === 0 && !deadHint.stderr.includes(GUARD_MARK),
  `status=${deadHint.status} ${deadHint.stderr}`,
);

const HEIR2 = 'sess-heir-eeee';
const otherHeir = asHeir(HEIR2);
const otherText = heirSaid(otherHeir)?.systemMessage ?? '';
check(
  'successor: a second session at the root on the same state also gets the hint',
  otherHeir.status === 0 &&
    otherText.includes(SUCC) &&
    otherText.includes('explicit user direction') &&
    !otherText.includes('claim: true'),
  `status=${otherHeir.status} out=${JSON.stringify(otherHeir.stdout)}`,
);

const deadHintAgain = asHeir(HEIR);
check(
  'successor: a second turn end on the same state stays silent',
  deadHintAgain.status === 0 && deadHintAgain.stdout === '' && deadHintAgain.stderr === '',
  `status=${deadHintAgain.status} out=${JSON.stringify(deadHintAgain.stdout)}`,
);

const workerHint = asHeir(WORKER_SID, { role: 'worker:api', task: SUCC });
check(
  'successor: a participant session — the guard stays silent even with a dead orchestrator',
  workerHint.status === 0 && workerHint.stdout === '' && workerHint.stderr === '',
  `status=${workerHint.status} out=${JSON.stringify(workerHint.stdout)} err=${JSON.stringify(workerHint.stderr)}`,
);

store.sendMessage(HOME, SUCC, { from: 'worker:api', to: 'orchestrator', type: 'status', body: 'one more' });
const startHint = asHeir(HEIR, { event: 'SessionStart' });
const startOut = heirSaid(startHint);
const startText = startOut?.hookSpecificOutput?.additionalContext ?? startOut?.systemMessage ?? '';
check(
  'successor: SessionStart at the root carries the same text in additionalContext',
  startHint.status === 0 &&
    startText.includes(SUCC) &&
    startText.includes('explicit user direction') &&
    !startText.includes('claim: true') &&
    startOut?.hookSpecificOutput?.hookEventName === 'SessionStart',
  `status=${startHint.status} out=${JSON.stringify(startHint.stdout)}`,
);

const elsewhere = path.join(ROOT, 'not-root');
mkdirSync(elsewhere, { recursive: true });
const otherCwd = asHeir(HEIR, { cwd: elsewhere });
check(
  'successor: cwd is not the workspace root — stays silent',
  otherCwd.status === 0 && otherCwd.stdout === '' && otherCwd.stderr === '',
  `status=${otherCwd.status} out=${JSON.stringify(otherCwd.stdout)}`,
);

const verdictLine = successorLine(
  { id: SUCC, title: 'a successor after an id change' },
  OLD_ORCH,
  '2026-09-03T20:31:43.000Z',
  2,
);
check(
  'successor: successorLine names the task, the owner, the time, and the explicit user direction requirement',
  verdictLine.includes(SUCC) &&
    verdictLine.includes(OLD_ORCH) &&
    verdictLine.includes('explicit user direction') &&
    verdictLine.includes('contact appears unavailable') &&
    !verdictLine.includes('claim: true'),
  verdictLine,
);
const direct = await successorHint({ home: HOME }, SB, 'sess-direct-ffff');
const directText = direct?.payload?.systemMessage ?? '';
check(
  "successor: successorHint sees SUCC's dead socket and stays silent about the live TASK",
  typeof directText === 'string' && directText.includes(SUCC) && !directText.includes(TASK),
  directText || JSON.stringify(direct),
);
// A role missing from the list is mistaken for a stranger in the root and offered a mailbox
// that is not its own. What the predicate answers, at the predicate:
check(
  'roles: every participant prefix is recognised, and a word that is not one is not',
  declaredParticipant({ role: 'worker:a' }) &&
    declaredParticipant({ role: 'reviewer:a' }) &&
    declaredParticipant({ role: 'approver:a' }) &&
    !declaredParticipant({ role: 'orchestrator' }) &&
    !declaredParticipant({ role: 'somebody:a' }) &&
    !declaredParticipant({ role: 'approver' }) &&
    !declaredParticipant({}),
  [
    ['worker:a', 'reviewer:a', 'approver:a', 'orchestrator', 'somebody:a', 'approver']
      .map((role) => `${role}=${declaredParticipant({ role })}`)
      .join(' · '),
  ],
);
// And the same fact at the door a session actually meets: `resolveIdentity` parses the role
// before the prefix list is reached, and its grammar has no fourth role yet.
let approverIdentity = null;
let approverRefused = '';
try {
  approverIdentity = store.resolveIdentity({ PROMPTOBUS_HOME: HOME, PROMPTOBUS_ROLE: 'approver:zzz' }, SB, {
    move: false,
    host: quietHost,
  });
} catch (e) {
  approverRefused = e.message;
}
// The session id is unused by any earlier check: a hint is remembered per session, and a
// spent id would come back null on staleness rather than on the role.
const approverOnBus =
  approverIdentity !== null &&
  declaredParticipant(approverIdentity) &&
  (await successorHint(approverIdentity, SB, 'sess-approver-hhhh')) === null;
check(
  'roles: the approver address at the production door — refused by the grammar today, a participant once it lands',
  approverRefused
    ? approverRefused.includes('approver:zzz') && approverRefused.includes('expected orchestrator')
    : approverOnBus,
  approverRefused || JSON.stringify(approverIdentity),
);
const asStranger = await successorHint({ home: HOME, role: 'somebody:zzz' }, SB, 'sess-direct-gggg');
check(
  'roles: a session whose role is no participant prefix still gets the successor hint',
  (asStranger?.payload?.systemMessage ?? '').includes(SUCC),
  JSON.stringify(asStranger),
);
check(
  'successor: the mailbox after a hint is untouched — the guard is not a reader and not a claim',
  store.countInbox(HOME, SUCC, 'orchestrator') === 2 && store.taskOwner(HOME, SUCC) === OLD_ORCH,
  `${store.countInbox(HOME, SUCC, 'orchestrator')} · ${store.taskOwner(HOME, SUCC)}`,
);
// PB-233: a session bound to task A lifted task B and is its orchestrator there too. One binding
// stays, so B is watched by nothing — and with the knock channel gone the guard is the only
// channel left. The knock channel IS gone here: no contact point is handed over in this suite.
const LIFT_A = 'guard-lift-a-t20260917-100000';
const LIFT_B = 'guard-lift-b-t20260917-100100';
const LIFT_SID = 'sess-pb233-lift';
store.createTask(HOME, { id: LIFT_A, title: 'linked task A', owner: LIFT_SID });
store.createTask(HOME, { id: LIFT_B, title: 'lifted task B', owner: LIFT_SID });
store.upsertParticipant(HOME, LIFT_B, store.participantRecord('reviewer:api', { name: 'r-lift-b' }));
store.sendMessage(HOME, LIFT_B, { from: 'reviewer:api', to: 'orchestrator', type: 'result', body: 'review result' });
check(
  'PB-233: the lifted task really has no contact point — the knock channel is off for it',
  store.readWake(HOME, LIFT_B, 'orchestrator') === null && store.countInbox(HOME, LIFT_A, 'orchestrator') === 0,
  JSON.stringify(store.readWake(HOME, LIFT_B, 'orchestrator')),
);
const liftedVerdict = guardVerdict(HOME, LIFT_A, 'orchestrator', LIFT_SID);
check(
  'PB-233: the verdict of the BOUND task names the lifted one, its title and its count',
  liftedVerdict?.key === `lifted:${LIFT_B}:1` &&
    liftedVerdict.reason.includes(LIFT_B) &&
    liftedVerdict.reason.includes('lifted task B'),
  JSON.stringify(liftedVerdict),
);
check(
  'PB-233: a session that owns neither is not held for them',
  guardVerdict(HOME, LIFT_A, 'orchestrator', 'sess-postoronnyaya-9999') === null,
  JSON.stringify(guardVerdict(HOME, LIFT_A, 'orchestrator', 'sess-postoronnyaya-9999')),
);
const liftedRun = asHook(stopEvent(LIFT_SID), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LIFT_A,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'PB-233: unread in the lifted task returns the turn of the session bound to another one',
  liftedRun.status === 2 &&
    liftedRun.stderr.includes(LIFT_B) &&
    /another task you are the orchestrator of/.test(liftedRun.stderr),
  liftedRun.stderr || JSON.stringify(liftedRun),
);
store.readInbox(HOME, LIFT_B, 'orchestrator');
const liftedQuiet = asHook(stopEvent(LIFT_SID), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LIFT_A,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'PB-233: with the lifted mailbox drained the turn goes through — the hold was for it alone',
  liftedQuiet.status === 0 && liftedQuiet.stdout === '' && liftedQuiet.stderr === '',
  `status=${liftedQuiet.status} out=${JSON.stringify(liftedQuiet.stdout)} err=${JSON.stringify(liftedQuiet.stderr)}`,
);
store.upsertParticipant(HOME, LIFT_B, store.participantRecord('user'));
store.sendMessage(HOME, LIFT_B, {
  from: 'user',
  to: 'orchestrator',
  type: 'question',
  body: 'Can you answer this?',
  session: null,
});
const liftedUserUnread = asHook(stopEvent(LIFT_SID), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LIFT_A,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'a user question in another owned task holds the bound turn while unread',
  liftedUserUnread.status === 2 &&
    liftedUserUnread.stderr.includes(LIFT_B) &&
    liftedUserUnread.stderr.includes("the person's question"),
  liftedUserUnread.stderr || JSON.stringify(liftedUserUnread),
);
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
const liftedUserHeld = asHook(stopEvent(LIFT_SID), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LIFT_A,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'reading and status leave the other task user debt on the bound turn',
  liftedUserStatus.out.includes(UNANSWERED_MARK) &&
    liftedUserDebt?.key.includes(LIFT_B) &&
    liftedUserDebt?.reason.includes('answer to user') &&
    liftedUserDebt?.reason.includes(LIFT_B) &&
    liftedUserHeld.status === 2 &&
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
const liftedUserEven = asHook(stopEvent(LIFT_SID), {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: LIFT_A,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  'an answer in the other task releases the bound orchestrator turn',
  guardVerdict(HOME, LIFT_A, 'orchestrator', LIFT_SID) === null && liftedUserEven.status === 0,
  liftedUserEven.stderr || JSON.stringify(liftedUserEven),
);

// PB-233: the GUARD door of handOverContactPoints — the one that keeps the socket fresh across a
// session restart. Only a run carrying the messaging variables reaches it: the suite drops them.
const LIFT_SOCK_1 = path.join(ROOT, 'pb233-lift-1.sock');
const LIFT_SOCK_2 = path.join(ROOT, 'pb233-lift-2.sock');
const liftHook = (socket) =>
  asHook(stopEvent(LIFT_SID), {
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: LIFT_A,
    PROMPTOBUS_ROLE: 'orchestrator',
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    CLAUDE_CODE_MESSAGING_TOKEN: 'lift',
  });
const liftFirst = liftHook(LIFT_SOCK_1);
check(
  'PB-233: a turn end hands the contact point to the lifted task, not only to the bound one',
  liftFirst.status === 0 &&
    store.readWake(HOME, LIFT_B, 'orchestrator')?.socket === LIFT_SOCK_1 &&
    store.readWake(HOME, LIFT_B, 'orchestrator')?.session === LIFT_SID &&
    store.readWake(HOME, LIFT_A, 'orchestrator')?.socket === LIFT_SOCK_1,
  `status=${liftFirst.status} ${liftFirst.stderr} · ${JSON.stringify(store.readWake(HOME, LIFT_B, 'orchestrator'))}`,
);
const liftAgain = liftHook(LIFT_SOCK_2);
check(
  'PB-233: a session back on a NEW socket replaces the stale one in the lifted task too',
  liftAgain.status === 0 &&
    store.readWake(HOME, LIFT_B, 'orchestrator')?.socket === LIFT_SOCK_2 &&
    store.readWake(HOME, LIFT_A, 'orchestrator')?.socket === LIFT_SOCK_2,
  `status=${liftAgain.status} ${liftAgain.stderr} · ${JSON.stringify(store.readWake(HOME, LIFT_B, 'orchestrator'))}`,
);

if (orchListening.ok) orchLive.close();
