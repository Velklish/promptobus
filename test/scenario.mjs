// Shared assertions run as named subtests on stubs and feed the live canary's verdict collector.
import assert from 'node:assert/strict';
import { scriptedHttpHelperBinary } from './participant-http.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitFor } from './harness.mjs';
import { taskServiceFixture } from './task-service-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export const MECHANISM_ROOT = process.env.PROMPTOBUS_E2E_ROOT ?? path.join(here, '..');
export const PROMPTOBUS_BIN = path.join(MECHANISM_ROOT, 'bin', 'promptobus.js');

export const store = await import(path.join(MECHANISM_ROOT, 'lib', 'store.js'));
const { readStalls } = await import(path.join(MECHANISM_ROOT, 'dist', 'index.js'));
// Stall parse and the reason from `state.json` come from the mechanism, not from our
// own file read: the report must be checked with the same thing the warden uses.
const { lastActivation, stallStands } = await import(path.join(MECHANISM_ROOT, 'lib', 'status.js'));
const { claudeDriver, sessionDetail } = await import(path.join(MECHANISM_ROOT, 'lib', 'driver-claude.js'));

export const MARK = {
  status: 'E2E-STATUS-1',
  answer: 'E2E-ANSWER-1',
  result1: 'E2E-RESULT-1',
  review: 'E2E-REVIEW-1',
  review2: 'E2E-REVIEW-2',
  order: 'E2E-ORDER-1',
  result2: 'E2E-RESULT-2',
  quiet: 'E2E-QUIET-1',
  perm: 'E2E-PERM-1',
  limit: 'E2E-LIMIT-1',
  fan: 'E2E-FAN-1',
};

const NOTE_FILE = 'e2e/note.md';

export const WORKER = 'worker:e2e';
export const REVIEWER = 'reviewer:e2e';

// Protocol v1 records carry the sender participant id, normalized for its mailbox
// directory, rather than the bus address used by the caller.
export const sentBy = (m, addr) => m?.sender === store.addrDir(addr);

// Timeout for the delivery mark on a fetch-then-send pause, not a hold.
// `{ wait }` stays a sleep. See contributing § Suite isolation.
const TURN_PAUSE_MS = 10_000;

export const WORKER_SCRIPT = {
  turns: [
    {
      say: `On the first turn send the orchestrator a status message whose body starts with the line «${MARK.status}», then a question «Which line should I write to the scenario note?». End the turn.`,
      detail: 'status sent; awaiting next cycle',
      do: [
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'status', body: `${MARK.status}: took the assignment, starting` },
        },
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'question', body: 'Which line should I write to the scenario note?' },
        },
      ],
    },
    {
      say: `After a notification, fetch the mailbox, create ${NOTE_FILE} in your worktree with the line «${MARK.result1}», commit it, and send the orchestrator a result whose body starts with «${MARK.result1}». End the turn.`,
      detail: 'result sent; awaiting next cycle',
      do: [
        { tool: 'promptobus_mailbox' },
        { untilDelivered: TURN_PAUSE_MS },
        { write: { path: NOTE_FILE, text: `# ${MARK.result1}\n\nThe E2E scenario worker's edit.\n` } },
        { commit: { message: `: the E2E scenario worker's edit` } },
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'result', body: `${MARK.result1}: the edit is in and committed` },
        },
      ],
    },
    {
      say: `After a notification with review notes, fetch the mailbox and send the orchestrator a result whose body starts with «${MARK.result2}». End the turn.`,
      detail: 'second result sent; awaiting next cycle',
      do: [
        { tool: 'promptobus_mailbox' },
        { untilDelivered: TURN_PAUSE_MS },
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'result', body: `${MARK.result2}: the review note is closed` },
        },
      ],
    },
    {
      say: 'After the next notification, fetch the mailbox and do NOT send anything on the bus — just end the turn.',
      detail: 'nothing to report; awaiting next cycle',
      do: [{ tool: 'promptobus_mailbox' }],
    },
  ],
};

const BLOCK_TURNS = [
  {
    detail: 'waiting for permission',
    block: { waitingFor: 'permission prompt' },
    do: [{ tool: 'promptobus_mailbox' }],
  },
  {
    block: { limit: "You've hit your usage limit — limit resets at 21:00" },
    do: [{ tool: 'promptobus_mailbox' }],
  },
];

export const REVIEWER_SCRIPT = {
  turns: [
    {
      say: `On the first turn send the orchestrator a result whose body starts with the line «${MARK.review}». Do nothing else and end the turn.`,
      detail: 'review sent; awaiting next cycle',
      // Started at launch, not by a knock: no delivery mark follows the fetch, as on the worker's first turn.
      do: [
        { tool: 'promptobus_mailbox' },
        {
          tool: 'promptobus_send',
          args: {
            to: 'orchestrator',
            type: 'result',
            body: `${MARK.review}: note — the edit's heading carries no task number`,
          },
        },
      ],
    },
  ],
};

export const REVIEW_ROUND_TURN = {
  say: `After a notification with a new diff, fetch the mailbox and send the orchestrator a result whose body starts with «${MARK.review2}». End the turn.`,
  detail: 'second review sent; awaiting next cycle',
  do: [
    { tool: 'promptobus_mailbox' },
    { untilDelivered: TURN_PAUSE_MS },
    {
      tool: 'promptobus_send',
      args: {
        to: 'orchestrator',
        type: 'result',
        body: `${MARK.review2}: the new diff is checked, the previous note is closed`,
      },
    },
  ],
};

/** Role brief: a title and the turns in prose. The stub harness ignores it, the live one lives by it. */
function briefText(title, script) {
  return (
    `# ${title}\n\n` +
    'You are a Promptobus bus participant in an E2E scenario. Do exactly what is said below, and nothing more.\n\n' +
    script.turns.map((t, i) => `${i + 1}. ${t.say}`).join('\n') +
    '\n'
  );
}

// --- small helpers ---------------------------------------------------------------

function git(cwd, ...args) {
  return spawnSync('git', ['-C', cwd, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', ...args], {
    encoding: 'utf8',
  });
}

/** One CLI command of the mechanism UNDER TEST — the binary `MECHANISM_ROOT` named. */
export function cli(args, { cwd, env }) {
  const r = spawnSync(process.execPath, [PROMPTOBUS_BIN, ...args], { cwd, env, encoding: 'utf8' });
  return {
    status: r.status,
    out: `${r.stdout ?? ''}${r.stderr ?? ''}`,
  };
}

// --- orchestrator MCP client -------------------------------------------------------

// The same transport Claude Code uses to talk to the bus server: line-delimited
// JSON-RPC over stdio, one long-lived process per session.
function startMcp(env, cwd, onChild = null) {
  const child = spawn(process.execPath, [PROMPTOBUS_BIN, 'mcp'], {
    cwd,
    env,
    detached: !!onChild,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  onChild?.(child, { detached: true });
  const pending = new Map();
  const strays = [];
  let seq = 0;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        strays.push(line);
        continue;
      }
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr.resume();
  const call = (method, params) => {
    const id = (seq += 1);
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 30000);
      pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return answer;
  };
  const tool = async (name, args = {}) => {
    const res = await call('tools/call', { name, arguments: args });
    return {
      text: res?.result?.content?.map((c) => c.text).join('\n') ?? '',
      isError: res?.result?.isError === true,
    };
  };
  return {
    call,
    tool,
    strays,
    stop: () => {
      child.stdin.end();
      child.kill();
    },
  };
}

// --- orchestrator socket -----------------------------------------------------------

// A real listener on a real socket: warden postcards arrive here on the same wire they
// arrive on in a live session — an auth line and then the injection JSON.
function startInbox(socketPath, token, listenSocket = null) {
  const seen = [];
  const server = createServer((conn) => {
    let data = '';
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    conn.on('data', (c) => {
      data += c;
    });
    conn.on('end', () => {
      const parsed = data
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        });
      seen.push({
        auth: parsed[0]?.type === 'auth',
        tokenOk: parsed[0]?.token === token,
        from: parsed[1]?.from ?? null,
        msgV: parsed[1]?.msgV ?? null,
        body: parsed[1]?.message?.content ?? null,
      });
      conn.destroy();
    });
  });
  return {
    seen,
    listen: () =>
      listenSocket ? listenSocket(server, socketPath) : new Promise((res) => server.listen(socketPath, res)),
    close: () => new Promise((res) => server.close(res)),
  };
}

// --- stand -------------------------------------------------------------------------

export function buildWorkspace(
  sandbox,
  { ns = 'demo_team', repo = 'orders-api', root = null, tools = ['claude', 'cursor', 'codex'] } = {},
) {
  // Standalone host: promptobus.json at the workspace root, clone on disk under that root.
  // Origin is a local bare repo so freshenRepo can fetch without the network.
  const ws = root ?? path.join(sandbox, 'ws');
  mkdirSync(ws, { recursive: true });
  if (!existsSync(path.join(ws, 'promptobus.json'))) {
    writeFileSync(
      path.join(ws, 'promptobus.json'),
      `${JSON.stringify({
        commandName: 'promptobus',
        tools,
      })}\n`,
    );
  }
  if (!existsSync(path.join(ws, 'AGENTS.md'))) writeFileSync(path.join(ws, 'AGENTS.md'), 'workspace\n');

  const origin = path.join(sandbox, 'origin', `${repo}.git`);
  // The clone still fetches a real local bare origin. No seed remote or initial push.
  const seed = path.join(sandbox, 'seed', repo);
  const repoAbs = path.join(ws, repo);
  mkdirSync(seed, { recursive: true });
  mkdirSync(path.dirname(origin), { recursive: true });
  mkdirSync(path.dirname(repoAbs), { recursive: true });
  writeFileSync(path.join(seed, 'AGENTS.md'), `Rules of repository ${repo}.\n`);
  for (const args of [
    ['init', '-b', 'main'],
    ['add', 'AGENTS.md'],
    ['commit', '-m', 'init', '-q'],
    ['clone', '-q', '--bare', seed, origin],
    ['clone', '-q', origin, repoAbs],
  ]) {
    const result = git(seed, ...args);
    if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.error ?? result.stderr}`);
  }
  return { ws, repoAbs, repo, ns };
}

// --- the scenario itself -----------------------------------------------------------

/** Step names — the live-run report prints the same ones. */
export const STEPS = [
  'stand and warden',
  'spawn the worker',
  'first status, question and postcard to the orchestrator',
  'orchestrator answer',
  'warden knock and first result',
  'review and notes',
  'notes to the worker and second result',
  'report of a silent end of turn',
  'participant stall: permission (stub harness)',
  'participant stall: limit (stub harness)',
  'fan-out to two participants and artifact deduplication',
  'history, status and mailbox claim',
  'promptobus done: session teardown and cleanup',
  'done --older-than and warden exit',
];

const REVIEW_ROUND_STEP = 'second diff to the same reviewer';

function participantHarness(harness, address, flags) {
  const own = (typeof harness.at === 'function' ? harness.at(address) : null) ?? {};
  const pick = (name, fallback) => {
    if (own[name] !== undefined) return own[name];
    if (harness[name] !== undefined) return harness[name];
    return fallback;
  };
  const scripted = pick('scripted', false);
  const sessions = pick('sessions', () => []);
  return {
    id: pick('id', 'claude'),
    scripted,
    guard: pick('guard', scripted),
    blocks: pick('blocks', scripted),
    stalls: pick('stalls', true),
    files: pick('files', true),
    flags: pick(flags, []),
    plan: (script) => pick('plan', () => {})(address, script),
    liveSessions: (refs) => pick('liveSessions', () => [])(refs),
    pidsOf: (refs) => pick('pidsOf', () => [])(refs),
    pidAlive: pick('pidAlive', () => false),
    diagnose: () => pick('diagnose', () => '')(address),
    idle: (ref) => (own.idle ? own.idle(ref) : sessions().find((x) => x.name === ref)?.status === 'idle'),
    inspect: (ref) => (own.inspect ? own.inspect(ref) : claudeDriver.inspect(ref, sessions())),
  };
}

export const E2E_TASK_SLUG = 'e2ebus';
const LOOP_TITLE = 'E2E orchestration loop';

/** The loop's task id, its own on every run: a fixed one gave every run the same session names,
 *  and a stale session of a cut-off run in the machine-wide registry was found in the new one's place. */
export function e2eTaskId(now = new Date()) {
  return store.newTaskIdentity(E2E_TASK_SLUG, now).id;
}

/** The worker's slice title carries the id's seconds: the readable stamp in a session name stops at minutes. */
export function loopTitle(taskId) {
  if (/^e2ebus-[a-f0-9]{8}-t\d{8}-\d{6}$/.test(String(taskId ?? ''))) return `Live ${taskId}`;
  const m = /t\d{8}-(\d{2})(\d{2})(\d{2})$/.exec(String(taskId ?? ''));
  return m ? `${LOOP_TITLE} ·${m[1]}:${m[2]}:${m[3]}` : LOOP_TITLE;
}
export function freshScenarioIdentity(slug = 'e2ebus', now = new Date()) {
  const identity = store.newTaskIdentity(`${slug}-${randomUUID().slice(0, 8)}`, now);
  return {
    ...identity,
    title: `Live ${identity.id}`,
    adapter: { slug: identity.slug, stamp: identity.stamp, titleExplicit: true },
  };
}

function notificationCount(home, task, addr) {
  return store
    .tailWardenLog(home, task, Number.MAX_SAFE_INTEGER)
    .filter((line) => line.includes(` notification ${addr}:`)).length;
}

export function notificationMark(home, task, addr) {
  const participant = store.participantOf(store.readTask(home, task), addr);
  return {
    count: notificationCount(home, task, addr),
    session: store.sessionIdOf(participant) ?? store.readWake(home, task, addr)?.session ?? null,
  };
}

export async function runStubScenario(t, options) {
  const report = await runScenario({ ...options, test: t.test.bind(t) });
  if (report.skipped) {
    // The current file runner counts explicit socket skips separately from node:test.
    const name = options.harness.label === 'mixed' ? 'the mixed-harness' : 'the full E2E';
    console.log(`↷ SKIP ${name} orchestration loop requires a local Unix socket — ${report.skipped}`);
    if (options.harness.label !== 'mixed') console.log('0/1 passed, 1 skipped');
    t.skip(report.skipped);
  } else {
    const steps = report.timings.map(({ name, ms }) => `${name} ${(ms / 1000).toFixed(1)} s`);
    console.log(`  ⏱ ${steps.join(' · ')} · total ${(report.totalMs / 1000).toFixed(1)} s`);
  }
  return report;
}

// The paid canary supplies a synchronous collector and continues after assertion failures.
function liveVerdicts(check) {
  return (name, verify) => {
    try {
      verify();
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      return check(name, false, error.message);
    }
    check(name, true);
  };
}

export async function runScenario({
  check,
  test = liveVerdicts(check),
  harness,
  sandbox,
  workspace = null,
  timeouts = {},
  trace = () => {},
  reviewRounds = 1,
  listenSocket = null,
  env = process.env,
}) {
  harness.assertRunning?.();
  const step = timeouts.step ?? 30000;
  const stall = timeouts.stall ?? 75000;
  const waitStep = (probe) => waitFor(probe, { timeoutMs: step });
  const ORCH_SESSION = `orch-${process.pid}`;
  const identity = freshScenarioIdentity();
  const TASK = identity.id;
  const runCli = (args) => {
    harness.assertRunning?.();
    harness.captureSessions?.();
    return cli(args, { cwd: ws, env: orchEnv });
  };
  const wh = participantHarness(harness, WORKER, 'spawnFlags');
  const rh = participantHarness(harness, REVIEWER, 'reviewFlags');

  const { ws, repoAbs, repo } = buildWorkspace(sandbox, { root: workspace });
  const home = path.join(ws, '.promptobus');
  const workerBrief = path.join(sandbox, 'worker-brief.md');
  const reviewerBrief = path.join(sandbox, 'reviewer-brief.md');
  const reviewerScript =
    reviewRounds >= 2 ? { ...REVIEWER_SCRIPT, turns: [...REVIEWER_SCRIPT.turns, REVIEW_ROUND_TURN] } : REVIEWER_SCRIPT;
  writeFileSync(workerBrief, briefText(loopTitle(TASK), WORKER_SCRIPT));
  writeFileSync(reviewerBrief, briefText('E2E loop review', reviewerScript));
  wh.plan(wh.blocks ? { ...WORKER_SCRIPT, turns: [...WORKER_SCRIPT.turns, ...BLOCK_TURNS] } : WORKER_SCRIPT);
  rh.plan(reviewerScript);

  const orchSock = harness.sock('orchestrator');
  const orchToken = 'e2e-orchestrator-token';
  const inbox = startInbox(orchSock, orchToken, listenSocket);
  harness.resource?.(() => inbox.close());
  const listening = await inbox.listen();
  harness.assertRunning?.();
  if (listening?.ok === false) {
    return {
      timings: [],
      totalMs: 0,
      postcards: [],
      mechanism: { declared: PROMPTOBUS_BIN, reported: null },
      skipped: listening.reason,
    };
  }

  const service = await taskServiceFixture({
    workspace: ws,
    home,
    task: TASK,
    socketDirectory: path.dirname(orchSock),
    mechanismRoot: MECHANISM_ROOT,
    env,
  });
  harness.resource?.(() => service.close());
  const orchEnv = {
    ...service.env,
    CLAUDE_CODE_SESSION_ID: ORCH_SESSION,
    CLAUDE_CODE_MESSAGING_SOCKET: orchSock,
    CLAUDE_CODE_MESSAGING_TOKEN: orchToken,
    PROMPTOBUS_HOME: home,
  };
  // The warden does not need the orchestrator identity and it is harmful: its own
  // launcher strips the parent's contact point for the same reason.
  const wardenEnv = { ...service.env };
  delete wardenEnv.CLAUDE_CODE_MESSAGING_SOCKET;
  delete wardenEnv.CLAUDE_CODE_MESSAGING_TOKEN;

  store.createTask(home, { ...identity, owner: ORCH_SESSION });
  harness.start?.({
    home,
    task: TASK,
    workspace: ws,
    participants: () => {
      const meta = store.readTask(home, TASK);
      if (!meta && store.taskExists(home, TASK)) throw new Error('task journal unreadable');
      return (meta?.participants ?? []).filter((p) => [WORKER, REVIEWER].includes(store.addressOf(p)));
    },
  });
  trace(`loop task ${TASK}, slice "${loopTitle(TASK)}"`);

  const wardenLog = path.join(sandbox, 'warden.out');
  const warden = spawn(process.execPath, [PROMPTOBUS_BIN, 'warden', '--task', TASK], {
    cwd: ws,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: wardenEnv,
  });
  const keep = (c) => {
    try {
      appendFileSync(wardenLog, c);
    } catch {
      /* the sandbox is already gone */
    }
  };
  harness.child?.(warden, { detached: true });
  warden.stdout.on('data', keep);
  warden.stderr.on('data', keep);

  const mcp = startMcp(orchEnv, ws, harness.child);
  const mailbox = (args) => {
    harness.assertRunning?.();
    return mcp.tool('promptobus_mailbox', args);
  };
  const send = (args) => {
    harness.assertRunning?.();
    return mcp.tool('promptobus_send', args);
  };
  harness.resource?.(() => mcp.stop());
  const initialize = (client, role) =>
    client.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'promptobus-e2e-' + role, version: '1' },
    });

  // End of the orchestrator turn — the same guard the harness marks it with.
  const orchGuard = () => {
    harness.assertRunning?.();
    return spawnSync(process.execPath, [PROMPTOBUS_BIN, 'guard'], {
      cwd: ws,
      env: orchEnv,
      input: JSON.stringify({ session_id: ORCH_SESSION, cwd: ws }),
      encoding: 'utf8',
    });
  };

  const inboxOf = (addr) => store.glanceInbox(home, TASK, addr);
  const msgOf = (addr, mark) => inboxOf(addr).find((m) => String(m.body ?? '').includes(mark)) ?? null;
  const participantOf = (addr) => store.participantOf(store.readTask(home, TASK), addr);
  const fieldsOf = (addr) => participantOf(addr)?.metadata ?? {};
  const healthOf = (addr) => (store.readHealth(home, TASK) ?? {})[addr] ?? {};
  const notified = (addr, id, before) => {
    // Coverage is pruned on take. Only exact history plus a new knock on the same binding can replace it.
    if (!id || !before.session) return false;
    const h = healthOf(addr);
    const endpoint = store.readWake(home, TASK, addr);
    if (
      h.knockError ||
      !endpoint?.socket ||
      (h.wakeSession ?? null) !== before.session ||
      (endpoint.session ?? null) !== before.session
    )
      return false;
    const covered = h.coveredUnread?.some((key) => key[0] === TASK && key[1] === store.addrDir(addr) && key[2] === id);
    const taken = existsSync(path.join(store.historyDir(home, TASK, addr), `${id}.json`));
    return covered || (taken && notificationCount(home, TASK, addr) > before.count);
  };
  const postcard = (line) => inbox.seen.find((p) => String(p.body ?? '').includes(line)) ?? null;
  const timings = [];
  let sessionNames;
  let step7;
  let started;
  const at = (name) => {
    const ms = Date.now() - started;
    started += ms;
    timings.push({ name, ms });
    trace(`${name}: ${(ms / 1000).toFixed(1)} s`);
  };
  let selfBin = null;

  let t0;
  try {
    await initialize(mcp, 'orchestrator');
    t0 = Date.now();
    started = t0;
    const { wp, wf } = await launchWorker();
    const status = await firstStatus();
    const answer = await sendAnswer(status);
    await firstResult(wf, answer);
    const rp = await launchReviewer(wf);
    await answerReview(wp);
    if (reviewRounds >= 2) await reviewAgain(wf, rp);
    if (wh.stalls) await observeSilence();
    if (wh.blocks) await observeBlocks();
    await deliverArtifacts();
    await transferMailbox();
    await finishTask(wp, wf, rp);
    await pruneJournal();
  } finally {
    if (!harness.child) {
      mcp.stop();
      await inbox.close();
      await service.close();
    }
    await harness.cleanup();
  }
  return {
    task: TASK,
    sessionNames,
    timings,
    totalMs: Date.now() - t0,
    postcards: inbox.seen,
    step7,
    mechanism: { declared: PROMPTOBUS_BIN, reported: selfBin },
  };
  async function launchWorker() {
    const live = await waitStep(() => store.liveWarden(home, TASK));
    await test('step 1: the task warden is up as a real process', () => {
      assert.ok(!!live?.pid, `${JSON.stringify(live)} · ${readSafe(wardenLog)}`);
    });
    at(STEPS[0]);

    const spawned = runCli([
      'spawn',
      '--repo',
      repo,
      '--brief',
      workerBrief,
      '--task',
      TASK,
      '--title',
      identity.title,
      '--worker',
      'e2e',
      ...wh.flags,
    ]);
    await test('step 2: promptobus spawn started the worker and said so', () => {
      assert.ok(spawned.status === 0 && /worker worker:e2e lifted/.test(spawned.out), tail(spawned.out));
    });
    const wp = participantOf(WORKER);
    const wf = fieldsOf(WORKER);
    await test('step 2: the participant record carries harness, mode, a session reference and a capabilities snapshot', () => {
      assert.ok(
        wp?.harness === wh.id &&
          wp?.mode === 'managed' &&
          typeof wp?.sessionRef === 'string' &&
          wp?.capabilities?.stop === true &&
          wp?.capabilities?.activation === 'push',
        JSON.stringify(wp),
      );
    });
    await test('step 2: the harness started a live worker session, not a record of one', () => {
      if (wh.liveSessions([wp?.sessionRef]).length !== 1) assert.fail(wh.diagnose());
    });
    await test('step 2: the worker worktree is created on its own branch', () => {
      assert.ok(wf.worktree && existsSync(wf.worktree), String(wf.worktree));
      const branch = git(wf.worktree, 'rev-parse', '--abbrev-ref', 'HEAD');
      assert.equal(branch.status, 0, branch.stderr);
      assert.equal(out(branch), wf.branch);
    });
    if (wh.files) {
      selfBin = readSelfBin(store.participantMcpPath(home, TASK, WORKER));
      await test('step 2: the participant mcp-config was written by the binary of the tree under test — the process itself named the path', () => {
        assert.ok(
          !!selfBin && realpathSync(selfBin) === realpathSync(PROMPTOBUS_BIN),
          `${selfBin} · expected ${PROMPTOBUS_BIN}`,
        );
      });
    }
    at(STEPS[1]);

    return { wp, wf };
  }
  async function firstStatus() {
    const status = await waitStep(() => msgOf(store.ORCHESTRATOR, MARK.status));
    await test('step 3: the first worker status landed in the orchestrator mailbox', () => {
      assert.ok(sentBy(status, WORKER) && status?.type === 'status', JSON.stringify(status));
    });
    const question = await waitStep(() =>
      inboxOf(store.ORCHESTRATOR).find((m) => sentBy(m, WORKER) && m.type === 'question'),
    );
    const stub = `— status from ${WORKER} · ${status?.ts}: text ${status?.body.length} characters — fetch the mailbox`;
    const card = await waitStep(() => postcard(stub));
    await test('step 3: the warden woke the orchestrator with a postcard naming sender, type and size — the stub, not the text', () => {
      assert.ok(
        card?.auth === true &&
          card?.tokenOk === true &&
          card?.msgV === 1 &&
          card?.from === 'promptobus-warden' &&
          !!question &&
          String(card?.body).includes(`— question from ${WORKER}`) &&
          !String(card?.body).includes(MARK.status),
        `${stub} · ${JSON.stringify(inbox.seen)}`,
      );
    });
    const notifiedHealth = await waitFor(
      () => {
        const health = healthOf(store.ORCHESTRATOR);
        return health.channel === 'socket' && (health.knocks ?? 0) >= 1 ? health : null;
      },
      { timeoutMs: Math.max(0, step - (Date.now() - started)) },
    );
    await test('step 3: orchestrator health names the channel as a socket and counts knocks', () => {
      assert.ok(notifiedHealth !== null, JSON.stringify(healthOf(store.ORCHESTRATOR)));
    });
    at(STEPS[2]);
    return status;
  }
  async function sendAnswer(status) {
    const box = await mailbox();
    await test('step 4: the orchestrator mailbox via a real tool listed the worker message by its header', () => {
      assert.ok(
        box.isError === false &&
          box.text.includes(`message ${status?.id} · ${status?.body.length} characters`) &&
          store.countInbox(home, TASK, store.ORCHESTRATOR) === 0,
        tail(box.text),
      );
    });
    const opened = await mailbox({ message: status?.id });
    await test('step 4: after the header read the body came by its id', () => {
      assert.ok(opened.isError === false && opened.text.includes(status?.body), tail(opened.text));
    });
    harness.assertRunning?.();
    if (wh.guard) {
      const workerTurn = await waitStep(() => store.lastTurnAt(home, TASK, WORKER));
      await test('step 4: the loop guard marked the end of the turn on the worker too — bus identity is enough for it', () => {
        if (workerTurn === null) assert.fail(`${workerTurn} · ${wh.diagnose()}`);
      });
    }
    const answerBefore = notificationMark(home, TASK, WORKER);
    const sent = await send({
      to: WORKER,
      type: 'answer',
      body: `${MARK.answer}: edit only ${NOTE_FILE}`,
    });
    const answerName = linkedNames(home, TASK, WORKER).find((name) =>
      messageBody(home, TASK, WORKER, name).includes(MARK.answer),
    );
    await test('step 4: the orchestrator answer went to the worker', () => {
      assert.ok(sent.isError === false && !!answerName, `${tail(sent.text)} · ${JSON.stringify(inboxOf(WORKER))}`);
    });
    const guarded = orchGuard();
    await test('step 4: the loop guard released the orchestrator turn and marked its end', () => {
      assert.ok(
        guarded.status === 0 && !!store.lastTurnAt(home, TASK, store.ORCHESTRATOR),
        `exit ${guarded.status}: ${tail(`${guarded.stdout}${guarded.stderr}`)}`,
      );
    });
    at(STEPS[3]);
    return { answerBefore, answerName };
  }
  async function firstResult(wf, { answerBefore, answerName }) {
    const knocked = await waitStep(() => notified(WORKER, answerName?.slice(0, -5), answerBefore));
    await test('step 5: the warden reached the worker for the exact answer', () => {
      assert.ok(knocked === true, JSON.stringify(healthOf(WORKER)));
    });
    if (harness.consumeFirstResult) {
      const queued = await waitStep(() => msgOf(store.ORCHESTRATOR, MARK.result1));
      const consumed = await mailbox();
      await test('step 5: a mailbox read moves the first worker result into durable history before observation', () => {
        assert.ok(
          !!queued &&
            !consumed.isError &&
            consumed.text.includes(`message ${queued.id}`) &&
            existsSync(path.join(store.historyDir(home, TASK, store.ORCHESTRATOR), `${queued.id}.json`)) &&
            !existsSync(path.join(store.inboxDir(home, TASK, store.ORCHESTRATOR), `${queued.id}.json`)),
          tail(consumed.text),
        );
      });
    }
    const result1 = await waitStep(() => {
      const result = store
        .taskMessageHeaders(home, TASK)
        .find(
          (message) =>
            sentBy(message, WORKER) &&
            message.type === 'result' &&
            message.recipients.includes(store.addrDir(store.ORCHESTRATOR)) &&
            String(store.journalMessageBody(home, TASK, message.id, 'scenario result')).includes(MARK.result1),
        );
      return result && linkedNames(home, TASK, store.ORCHESTRATOR).includes(`${result.id}.json`) ? result : null;
    });
    await test('step 5: the worker fetched the mailbox on the knock and sent the first result', () => {
      if (!(sentBy(result1, WORKER) && result1?.type === 'result' && inboxOf(WORKER).length === 0))
        assert.fail(`${JSON.stringify(result1)} · ${wh.diagnose()}`);
    });
    await test('step 5: the worker edit is committed on its branch — cleanup will have something to check', () => {
      const status = git(wf.worktree, 'status', '--porcelain');
      assert.equal(status.status, 0, status.stderr);
      assert.equal(out(status), '');
      assert.ok(existsSync(path.join(wf.worktree, NOTE_FILE)), wf.worktree);
    });
    at(STEPS[4]);
  }
  async function launchReviewer(wf) {
    await mailbox();
    orchGuard();
    const reviewed = runCli(['review', wf.worktree, '--task', TASK, ...rh.flags]);
    await test('step 6: promptobus review started the reviewer from the worker worktree', () => {
      assert.ok(reviewed.status === 0 && /reviewer reviewer:e2e started/.test(reviewed.out), tail(reviewed.out));
    });
    const rp = participantOf(REVIEWER);
    await test('step 6: the reviewer record landed in the same registry — harness, mode and a live session', () => {
      if (!(rp?.harness === rh.id && rp?.mode === 'managed' && rh.liveSessions([rp?.sessionRef]).length === 1))
        assert.fail(`${JSON.stringify(rp)} · ${rh.diagnose()}`);
    });
    const review = await waitStep(
      () => inboxOf(store.ORCHESTRATOR).find((m) => sentBy(m, REVIEWER) && m.type === 'result') ?? null,
    );
    await test('step 6: the reviewer sent notes to the orchestrator', () => {
      if (!(sentBy(review, REVIEWER) && review?.type === 'result'))
        assert.fail(`${JSON.stringify(review)} · ${rh.diagnose()}`);
    });
    at(STEPS[5]);

    return rp;
  }
  async function answerReview(wp) {
    await mailbox();
    const order = await send({
      to: WORKER,
      type: 'review',
      body: `${MARK.order}: a reviewer's note — close it`,
    });
    const reviewNote = msgOf(WORKER, MARK.order);
    await test('step 7: the notes went to the worker as a review message', () => {
      assert.ok(
        order.isError === false && reviewNote?.type === 'review' && sentBy(reviewNote, store.ORCHESTRATOR),
        tail(order.text),
      );
    });
    orchGuard();
    const result2 = await waitStep(() => msgOf(store.ORCHESTRATOR, MARK.result2));
    await test('step 7: the worker closed the note and sent a second result', () => {
      if (!(sentBy(result2, WORKER) && result2?.type === 'result'))
        assert.fail(`${JSON.stringify(result2)} · ${wh.diagnose()}`);
    });
    step7 = { reviewId: reviewNote?.id, resultId: result2?.id };
    await verifyIdle(wp?.sessionRef);
    await verifyContacts();
    at(STEPS[6]);
  }
  async function verifyIdle(ref) {
    // Capture turn state and the actual predicate before any diagnostic tmux probe.
    const idleAfterSend = await waitStep(() => wh.idle(ref) || null);
    const stampsOf = () => ({
      sent: store.lastSentAt(home, TASK, WORKER),
      since: lastActivation(home, TASK, participantOf(WORKER)),
    });
    const replied = ({ sent, since }) => since !== null && sent !== null && sent >= since;
    const stamps = await waitStep(() => replied(stampsOf()));
    const viewAfterSend = wh.inspect(ref);
    const stands = stallStands(home, TASK, participantOf(WORKER), viewAfterSend?.stall);
    const atVerdict = stampsOf();
    const { knockedAt, deliveredAt } = healthOf(WORKER);
    const evidence = JSON.stringify({
      ...atVerdict,
      knockedAt,
      deliveredAt,
      yielded: idleAfterSend,
      snapshot: viewAfterSend,
      predicate: stands,
    });
    trace(`step 7 evidence: ${evidence}`);
    // Recheck after the predicate: a later knock can invalidate an earlier observation.
    await test("step 7: the worker's last send is not older than its last activation — the predicate's precondition", () => {
      if (!stamps || !replied(atVerdict)) assert.fail(`${evidence} · activation after reply · ${wh.diagnose()}`);
    });
    await test('step 7: the worker turn yielded — the session handed the turn back before the snapshot', () => {
      if (idleAfterSend !== true) assert.fail(`TIMED-OUT CLASS: turn did not yield · ${evidence} · ${wh.diagnose()}`);
    });
    await test('step 7: the worker session is alive and its turn ended silently — the snapshot the predicate is asked about', () => {
      if (viewAfterSend?.stall?.kind !== 'unknown') assert.fail(`LOST-SESSION CLASS: ${evidence} · ${wh.diagnose()}`);
    });
    await test('step 7: a participant that finished a turn AFTER a send is not counted as stalled', () => {
      assert.equal(stands, false, evidence);
    });
  }
  async function verifyContacts() {
    const contacts = () =>
      [WORKER, REVIEWER].map((addr) => {
        const session = store.readWake(home, TASK, addr)?.session;
        const participant = participantOf(addr);
        return {
          addr,
          session,
          expected: store.sessionIdOf(participant),
          matches: !!session && store.foreignSessionOf(participant, session) === null,
        };
      });
    const own = await waitStep(() => contacts().every((row) => row.matches));
    await test('step 7: the worker and reviewer contact points are each held by their own session', () => {
      assert.equal(own, true, JSON.stringify(contacts()));
    });
    if (wh.guard && rh.guard) {
      const turns = () => [WORKER, REVIEWER].map((addr) => store.lastTurnAt(home, TASK, addr));
      const marked = await waitStep(() => turns().every((time) => time !== null));
      await test('step 7: each participant guard marked the end of the turn on ITS OWN address', () => {
        if (!marked) assert.fail(`worker/reviewer ${JSON.stringify(turns())} · ${rh.diagnose()}`);
      });
    }
  }
  async function reviewAgain(wf, rp) {
    await mailbox();
    orchGuard();
    const again = runCli(['review', wf.worktree, '--task', TASK, ...rh.flags]);
    const same = participantOf(REVIEWER);
    await test('second round: the diff went to THE SAME reviewer — no second session appeared', () => {
      assert.ok(
        again.status === 0 &&
          /already on the bus/.test(again.out) &&
          !!same?.sessionRef &&
          same.sessionRef === rp?.sessionRef,
        `exit ${again.status} · session was ${rp?.sessionRef}, became ${same?.sessionRef} · ${tail(again.out)}`,
      );
    });
    const review2 = await waitStep(() => msgOf(store.ORCHESTRATOR, MARK.review2));
    await test('second round: the reviewer parsed the new diff and sent a result', () => {
      if (!(sentBy(review2, REVIEWER) && review2?.type === 'result'))
        assert.fail(`${JSON.stringify(review2)} · ${rh.diagnose()}`);
    });
    at(REVIEW_ROUND_STEP);
  }

  async function observeSilence() {
    await mailbox();
    // A fast take can precede the guard returning. Require a delivery newer than this send.
    const quietAt = Date.now();
    await send({
      to: WORKER,
      type: 'answer',
      body: `${MARK.quiet}: send nothing, just end the turn`,
    });
    orchGuard();
    const quiet = await waitStep(() => {
      const h = healthOf(WORKER);
      return h.unread === 0 && Date.parse(h.deliveredAt ?? '') > quietAt ? h : null;
    });
    const lastSent = store.lastSentAt(home, TASK, WORKER);
    const spoke = lastSent !== null && lastSent > Date.parse(quiet?.deliveredAt ?? '');
    await test('step 8: the worker fetched the mailbox and ended the turn without sending anything', () => {
      if (!(!!quiet?.deliveredAt && !spoke))
        assert.fail(
          `${JSON.stringify(quiet)} · last send ${lastSent ? new Date(lastSent).toISOString() : 'none'}` +
            ` · ${wh.diagnose()}`,
        );
    });
    // Second stall-parse channel — the orchestrator `mailbox` reply: it is scored in
    // place, not on a heartbeat, and so is checked before the report.
    const seenByMailbox = await waitFor(
      async () => {
        const answer = await mailbox();
        return answer.text.includes(WORKER) && /stalled:|LISTED|GONE/.test(answer.text) ? answer.text : null;
      },
      { timeoutMs: step, stepMs: 500 },
    );
    await test('step 8: the orchestrator mailbox reply names the stalled worker by the same parse', () => {
      if (typeof seenByMailbox !== 'string') assert.fail(`${tail(String(seenByMailbox))} · ${wh.diagnose()}`);
    });
    const reported = await waitFor(
      () => {
        const line = store
          .tailWardenLog(home, TASK, 40)
          .find((l) => l.includes(WORKER) && /stalled:|GONE:|LISTED|DEAF/.test(l));
        return line ?? null;
      },
      { timeoutMs: stall, stepMs: 500 },
    );
    const stallPostcard = inbox.seen.find((p) =>
      /\b(?:stalled|GONE|DEAF):|LISTED, but no process/.test(String(p.body ?? '')),
    );
    await test('step 8: the warden wrote the stall into the log — it does not send a stall postcard', () => {
      if (!(typeof reported === 'string' && reported.includes(WORKER) && !stallPostcard))
        assert.fail(
          `${reported} · ${JSON.stringify(inbox.seen.map((p) => String(p.body).slice(0, 60)))} · ${wh.diagnose()}`,
        );
    });
    const marks = readStalls(home, TASK) ?? {};
    const said = sessionDetail(fieldsOf(WORKER).session);
    await test('step 8: the registration window did not mute the report — the participant had already been on the bus', () => {
      assert.ok(
        store.lastSentAt(home, TASK, WORKER) !== null && !!reported,
        `last send ${new Date(store.lastSentAt(home, TASK, WORKER) ?? 0).toISOString()}` +
          ` · report ${reported ? 'present' : 'absent'}`,
      );
    });
    await test('step 8: the report is marked in stalls.json with the silent-turn reason — it will not go a second time', () => {
      assert.ok(
        Object.keys(marks).join(',') === WORKER && !!said && String(marks[WORKER]?.reason ?? '').endsWith(`|${said}`),
        `${JSON.stringify(marks)} · session detail: ${said}`,
      );
    });
    at(STEPS[7]);
  }

  async function observeBlocks() {
    const stallStep = async (mark, order, want) => {
      await mailbox();
      await send({ to: WORKER, type: 'answer', body: `${mark}: ${order}` });
      orchGuard();
      const view = await waitStep(() => {
        const v = wh.inspect(participantOf(WORKER)?.sessionRef);
        return v?.stall?.kind === want.kind ? v : null;
      });
      const said = await waitFor(
        async () => {
          const answer = await mailbox();
          return want.route.test(answer.text) ? answer.text : null;
        },
        { timeoutMs: step, stepMs: 500 },
      );
      return { view, said };
    };

    const perm = await stallStep(MARK.perm, 'stop on the permission dialog', {
      kind: 'permission',
      route: /claude attach/,
    });
    await test('step 9: a participant stall on the permission dialog is parsed as permission — the dialog label is the reason', () => {
      if (!(perm.view?.stall?.kind === 'permission' && perm.view.stall.reason === 'permission prompt'))
        assert.fail(`${JSON.stringify(perm.view)} · ${wh.diagnose()}`);
    });
    await test('step 9: the report route names claude attach and claims none of the three readings', () => {
      assert.ok(perm.said?.includes(WORKER), tail(perm.said));
      assert.match(perm.said, /claude attach/);
      assert.match(perm.said, /refusal that has already returned/i);
      assert.doesNotMatch(perm.said, /only a person can answer/i);
    });
    at(STEPS[8]);

    const limit = await stallStep(MARK.limit, 'hit the limit', {
      kind: 'limit',
      route: /the limit resets on its own/,
    });
    await test('step 10: a participant stall on an exhausted limit is parsed as limit — the reason is from state.json', () => {
      assert.ok(
        limit.view?.stall?.kind === 'limit' && /hit your usage limit/.test(limit.view.stall.reason ?? ''),
        `${JSON.stringify(limit.view)} · session detail: ${sessionDetail(fieldsOf(WORKER).session)}`,
      );
    });
    await test('step 10: the limit route does not call a person — the limit will reset itself, wake with a message', () => {
      assert.ok(limit.said?.includes(WORKER), tail(limit.said));
      assert.match(limit.said, /the limit resets on its own/);
      assert.doesNotMatch(limit.said, /claude attach/);
    });
    at(STEPS[9]);
  }

  async function deliverArtifacts() {
    await mailbox();
    const artifact = path.join(sandbox, 'artifact.md');
    harness.assertRunning?.();
    writeFileSync(artifact, `# ${MARK.fan}\n\nOne and the same file goes out twice.\n`);
    // Snapshot each recipient before sending: stale health or a successful activation
    // of only one participant cannot prove both new notifications.
    const knockedWas = Object.fromEntries([WORKER, REVIEWER].map((a) => [a, notificationMark(home, TASK, a)]));
    const fanned = [];
    for (const addr of [WORKER, REVIEWER]) {
      const r = await send({
        to: addr,
        type: 'artifact',
        body: `${MARK.fan}: the same file to both`,
        artifactPath: artifact,
      });
      fanned.push({ addr, ok: r.isError === false, text: r.text });
    }
    await test('step 11: both messages left from one orchestrator turn', () => {
      assert.ok(
        fanned.every((f) => f.ok),
        JSON.stringify(fanned.map((f) => [f.addr, tail(f.text, 120)])),
      );
    });
    const landedFan = (addr) =>
      linkedNames(home, TASK, addr).filter((n) => messageBody(home, TASK, addr, n).includes(MARK.fan));
    const delivered = await waitStep(() => {
      const links = [WORKER, REVIEWER].map(landedFan);
      return links.every((names) => names.length === 1) ? links.flat() : null;
    });
    await test('step 11: the link landed for both recipients and did not land for the sender', () => {
      assert.ok(delivered, JSON.stringify([WORKER, REVIEWER].map(landedFan)));
      assert.deepEqual(landedFan(store.ORCHESTRATOR), []);
    });
    await test('step 11: the message canon and the recipient link are one inode', () => {
      for (const [i, addr] of [WORKER, REVIEWER].entries()) {
        const name = delivered?.[i];
        assert.ok(name, addr);
        const link = linkPath(home, TASK, addr, name);
        assert.ok(link, addr);
        assert.equal(statSync(link).ino, statSync(path.join(store.taskDir(home, TASK), 'messages', name)).ino, addr);
      }
    });
    const blobs = listDir(path.join(store.taskDir(home, TASK), 'blobs'));
    const metas = listDir(path.join(store.taskDir(home, TASK), 'artifacts'));
    const named = listDir(store.filesDir(home, TASK)).filter((n) => /^artifact(-\d+)?\.md$/.test(n));
    const blobOfOurs = path.join(store.taskDir(home, TASK), 'blobs', blobs[0] ?? 'none');
    await test('step 11: the same artifact twice — one blob, two metadata records, two names', () => {
      assert.ok(
        blobs.length === 1 && metas.length === 2 && named.length === 2,
        `blobs ${blobs.length} · artifacts ${metas.length} · names ${JSON.stringify(named)}`,
      );
    });
    await test('step 11: both artifact names are links to the same blob, not copies', () => {
      assert.ok(
        blobs.length === 1 &&
          named.length === 2 &&
          named.every((n) => statSync(path.join(store.filesDir(home, TASK), n)).ino === statSync(blobOfOurs).ino),
        `${JSON.stringify(named)} · blob ${blobs[0] ?? 'none'}`,
      );
    });
    const knockedBoth = await waitStep(() =>
      [WORKER, REVIEWER].every((addr, i) => notified(addr, delivered?.[i]?.slice(0, -5), knockedWas[addr])),
    );
    await test('step 11: the warden knocked both recipients about the new message', () => {
      if (!knockedBoth)
        assert.fail(
          JSON.stringify({
            knockedWas,
            delivered,
            now: [WORKER, REVIEWER].map((addr) => ({
              addr,
              health: healthOf(addr),
              notifications: notificationCount(home, TASK, addr),
            })),
          }),
        );
    });
    at(STEPS[10]);
  }
  async function transferMailbox() {
    const boxBefore = listDir(store.inboxDir(home, TASK, store.ORCHESTRATOR));
    const hist = runCli(['history', '--task', TASK, '--all']);
    const boxAfter = listDir(store.inboxDir(home, TASK, store.ORCHESTRATOR));
    const lost = boxBefore.filter((n) => !boxAfter.includes(n));
    await test('step 12: history showed the read correspondence of the task and marked nothing as read', () => {
      assert.ok(
        hist.status === 0 && hist.out.includes(MARK.status) && hist.out.includes(MARK.result1) && lost.length === 0,
        `exit ${hist.status} · taken from the orchestrator mailbox ${JSON.stringify(lost)}` +
          ` · was ${boxBefore.length}, became ${boxAfter.length} · ${tail(hist.out)}`,
      );
    });
    const stat = runCli(['status', '--task', TASK]);
    await test('step 12: status named the task, the live warden and both participants', () => {
      assert.equal(stat.status, 0, tail(stat.out));
      for (const text of [TASK, WORKER, REVIEWER, 'warden: alive']) assert.ok(stat.out.includes(text), tail(stat.out));
    });
    const heirSession = `${ORCH_SESSION}-heir`;
    const heir = startMcp({ ...orchEnv, CLAUDE_CODE_SESSION_ID: heirSession }, ws);

    try {
      harness.assertRunning?.();
      await initialize(heir, 'heir');
      harness.assertRunning?.();
      const peek = await heir.tool('promptobus_mailbox', { task: TASK });
      await test('step 12: a foreign session is given the orchestrator mailbox with a header, and the owner did not change', () => {
        assert.ok(
          peek.text.includes(store.FOREIGN_MARK) && store.taskOwner(home, TASK) === ORCH_SESSION,
          `${tail(peek.text, 200)} · owner ${store.taskOwner(home, TASK)}`,
        );
      });
      harness.assertRunning?.();
      const takeover = await heir.tool('promptobus_mailbox', { task: TASK, claim: true });
      await test('step 12: the claim named the previous owner and rewrote the task owner', () => {
        assert.ok(
          takeover.text.includes(store.MAILBOX_CLAIMED_MARK) &&
            takeover.text.includes(ORCH_SESSION) &&
            store.taskOwner(home, TASK) === heirSession,
          `${tail(takeover.text, 200)} · owner ${store.taskOwner(home, TASK)}`,
        );
      });
    } finally {
      heir.stop();
    }
    const back = await mailbox({ claim: true });
    await test('step 12: the owner took the mailbox back — the claim is reversible', () => {
      assert.ok(
        back.isError === false && store.taskOwner(home, TASK) === ORCH_SESSION,
        `${tail(back.text, 200)} · owner ${store.taskOwner(home, TASK)}`,
      );
    });
    at(STEPS[11]);
  }
  async function finishTask(wp, wf, rp) {
    harness.assertRunning?.();
    git(repoAbs, 'merge', '--no-ff', '-q', '-m', ": the worker's work is accepted", wf.branch);
    const refs = [wp?.sessionRef, rp?.sessionRef].filter(Boolean);
    // Both registries can be empty after Stop even if a process survived. Capture PIDs first.
    const procs = [
      [wh, wp?.sessionRef],
      [rh, rp?.sessionRef],
    ]
      .filter(([, ref]) => !!ref)
      .flatMap(([h, ref]) => h.pidsOf([ref]).map((pid) => ({ h, pid })));
    const pids = procs.map((p) => p.pid);
    const aliveNow = () => procs.filter(({ h, pid }) => h.pidAlive(pid)).map((p) => p.pid);
    const liveBefore = aliveNow();
    const secrets = [
      [WORKER, wh],
      [REVIEWER, rh],
    ].flatMap(([a, h]) => [
      store.wakeFile(home, TASK, a),
      ...(h.files ? [store.participantMcpPath(home, TASK, a)] : []),
    ]);
    const secretsBefore = secrets.filter((f) => existsSync(f));
    const native = store.readTask(home, TASK).participants.filter((p) => p.harness === 'codex' && p.mode === 'managed');
    const nativeStops = native.map((p) => runCli(['stop', store.addressOf(p), '--task', TASK]));
    sessionNames = [WORKER, REVIEWER].map((addr) => participantOf(addr)?.metadata?.name ?? null);
    const done = runCli(['done', '--task', TASK]);
    const remaining = refs.length - native.length;
    await test('step 13: confirmed native Stop precedes done, which names the remaining sessions it tears down', () => {
      assert.ok(
        nativeStops.every((r) => r.status === 0 && /thread .* stopped/.test(r.out)) &&
          done.status === 0 &&
          (remaining
            ? done.out.includes(`stopping participant sessions (${remaining})`)
            : /nothing to stop:/.test(done.out)) &&
          /worker:e2e/.test(nativeStops.map((r) => r.out).join('\n') + done.out),
        nativeStops.map((r) => tail(r.out)).join('\n') + '\n' + tail(done.out),
      );
    });
    const dead = await waitStep(() => aliveNow().length === 0 || null);
    await test('step 13: no participant processes are left — not one', () => {
      assert.ok(
        refs.length === 2 && pids.length === 2 && new Set(liveBefore).size === 2 && dead === true,
        `pids before teardown ${JSON.stringify(pids)} · alive before ${JSON.stringify(liveBefore)} · still alive ${JSON.stringify(aliveNow())}`,
      );
    });
    await test('step 13: the merged worktree is removed together with its branch', () => {
      assert.equal(existsSync(wf.worktree), false, wf.worktree);
      const branches = git(repoAbs, 'branch', '--list', wf.branch);
      assert.equal(branches.status, 0, branches.stderr);
      assert.equal(out(branches), '');
    });
    await test('step 13: task secrets are removed — neither contact points nor mcp-configs', () => {
      assert.ok(
        secretsBefore.length === secrets.length &&
          !secretsBefore.some((f) => existsSync(f)) &&
          !existsSync(store.wakeFile(home, TASK, store.ORCHESTRATOR)),
        `had ${JSON.stringify(secretsBefore)} · left ${JSON.stringify(secretsBefore.filter((f) => existsSync(f)))}`,
      );
    });
    at(STEPS[12]);
  }
  async function pruneJournal() {
    const gone = await waitStep(() => (store.liveWarden(home, TASK) ? null : true));
    await test('step 14: the warden exited on its own — the task is closed, there is nothing to watch', () => {
      assert.ok(
        gone === true && /warden exited/.test(store.tailWardenLog(home, TASK, 200).join('\n')),
        store.tailWardenLog(home, TASK, 20).join('\n'),
      );
    });
    const probe = runCli(['done', '--task', TASK, '--older-than', '0']);
    await test('step 14: done --older-than names the closed task and deletes nothing', () => {
      assert.ok(
        probe.status === 0 &&
          probe.out.includes(TASK) &&
          /Nothing deleted/.test(probe.out) &&
          existsSync(store.taskDir(home, TASK)),
        tail(probe.out),
      );
    });
    const pruned = runCli(['done', '--task', TASK, '--older-than', '0', '--yes']);
    await test('step 14: done --older-than --yes removed the journal of the closed task', () => {
      assert.ok(pruned.status === 0 && !existsSync(store.taskDir(home, TASK)), tail(pruned.out));
    });
    await test('step 14: the bus server wrote nothing stray onto the protocol channel', () => {
      assert.ok(mcp.strays.length === 0, JSON.stringify(mcp.strays.slice(0, 3)));
    });
    at(STEPS[13]);
  }
}

function out(r) {
  return String(r?.stdout ?? '').trim();
}

/** Contents of a directory that may not exist at all: task directories are created lazily. */
function listDir(dir) {
  try {
    return readdirSync(dir).filter((n) => !n.startsWith('.'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function linkedNames(home, task, addr) {
  return [...listDir(store.inboxDir(home, task, addr)), ...listDir(store.historyDir(home, task, addr))];
}

/** Link path by name — from the directory where it currently sits. */
function linkPath(home, task, addr, name) {
  for (const dir of [store.inboxDir(home, task, addr), store.historyDir(home, task, addr)]) {
    const file = path.join(dir, name);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Message body by link name. Unreadable — an empty string: this file has nothing to judge it by. */
function messageBody(home, task, addr, name) {
  const file = linkPath(home, task, addr, name);
  if (!file) return '';
  try {
    return String(JSON.parse(readFileSync(file, 'utf8')).body ?? '');
  } catch {
    return '';
  }
}

function readSelfBin(file) {
  try {
    const config = JSON.parse(readFileSync(file, 'utf8')).mcpServers?.promptobus;
    return config?.args?.[0] ?? scriptedHttpHelperBinary(config);
  } catch {
    return null;
  }
}

function tail(text, n = 700) {
  const s = String(text ?? '').trim();
  return s.length > n ? `…${s.slice(-n)}` : s;
}

function readSafe(file) {
  try {
    return tail(readFileSync(file, 'utf8'));
  } catch {
    return '(no warden log)';
  }
}
