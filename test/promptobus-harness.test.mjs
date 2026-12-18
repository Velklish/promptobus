import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// Unit on the stub harness itself. Run: npm test
//
// Subject — the stand, not the mechanism: until it is proven that the stub `claude`
// prints its registry in the real form, lifts a live participant process and stops it,
// E2E verdicts mean nothing — a red there would be indistinguishable from a crooked
// stand. So the checks here follow exactly the three harness promises from the brief:
// `agents --json` prints the lifted one, the participant accepts a knock and replies,
// `stop` kills it.
//
// The mechanism is still real here: the registry is read by `findSession` /
// `sessionLiveness` from [liftoff.js](../lib/liftoff.js), state is the `inspect`
// operation of the [claude](../lib/driver-claude.js) driver, the knock is its
// `knockSocket`, the contact point arrives in the store through `onJoin` of a live
// MCP server. Only the binary is substituted.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { listenTestSocket, makeSandbox, makeSockPath, writeHostConfig } from './sandbox.mjs';
import {
  authorErrors,
  claudeConfigDir,
  diagnoseTrace,
  installHarness,
  harnessSessions,
  pidAlive,
  planParticipant,
  readLog,
  readTrace,
  sessionByName,
  stopAll,
  traceFile,
  waitFor,
} from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'promptobus.js');
const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { claudeDriver, knockSocket } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href
);
const { bgSessions, findSession, resetBgSessionsCache, sessionLiveness } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'liftoff.js')).href
);

const SB = makeSandbox('promptobus-harness-');
const HOME = path.join(SB, 'promptobus');
const TASK = 'harness-t20260901-000000';
const ADDR = 'worker:probe';
const NAME = 'Worker: harness probe';
const ORCH_SESSION = 'orch-session-harness';

store.createTask(HOME, { id: TASK, title: 'probe of a stand-in harness', owner: ORCH_SESSION });
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(ADDR, {
    name: NAME,
    sessionRef: NAME,
    harness: 'claude',
    mode: 'managed',
    started: new Date().toISOString(),
  }),
);

// The participant config is assembled in the same form spawn writes: a `promptobus`
// entry with its own `env` is the only place the participant learns the address, the
// task and the bus home (spawn.js).
const CFG = path.join(SB, 'mcp.json');
writeFileSync(
  CFG,
  JSON.stringify(
    {
      mcpServers: {
        promptobus: {
          type: 'stdio',
          command: process.execPath,
          args: [BIN, 'mcp'],
          env: { PROMPTOBUS_ROLE: ADDR, PROMPTOBUS_TASK: TASK, PROMPTOBUS_HOME: HOME },
        },
      },
    },
    null,
    2,
  ),
);

const sock = makeSockPath('a2h-');
const socketProbe = net.createServer();
const socketProbePath = sock('sandbox-bind-probe');
const socketPermission = await listenTestSocket(socketProbe, socketProbePath);
if (socketPermission.ok) {
  await new Promise((resolve) => socketProbe.close(resolve));
}
// The harness home is created by the stand itself and outside the sandbox: otherwise
// cleanup on exit is a no-op — the sandbox hook removes the directory before the stand
// has time to kill its processes.
const explicitServiceHome = path.join(SB, 'explicit-service');
const explicitEnv = { ...process.env, PROMPTOBUS_SERVICE_HOME: explicitServiceHome };
const explicitHarness = await installHarness({ binDir: path.join(SB, 'explicit-bin'), sock, env: explicitEnv });
await test('the harness preserves an explicitly owned child service override', () =>
  assert.equal(explicitEnv.PROMPTOBUS_SERVICE_HOME, explicitServiceHome));
explicitHarness.restore();
await test('restoring the harness keeps the explicit service override', () =>
  assert.equal(explicitEnv.PROMPTOBUS_SERVICE_HOME, explicitServiceHome));
const { home: HARNESS, restore } = await installHarness({ binDir: path.join(SB, 'bin'), sock });
const { createStandaloneHost } = await import('../dist/host-index.js');
const { ensureWorkspaceService, stopWorkspaceService, workspaceServiceStatus } =
  await import('../lib/service-client.js');
const { sameProcess } = await import('../lib/service-state.js');
writeHostConfig(SB, { tools: [] });
const serviceHost = createStandaloneHost({ cwd: SB });
let service, serviceError;
try {
  service = await ensureWorkspaceService(serviceHost);
} catch (error) {
  serviceError = error;
}
await test('the harness-owned service cold-starts under the suite HOME', async () => {
  const context = serviceError?.message;
  assert.ok(!!service, context);
  assert.ok((await workspaceServiceStatus(serviceHost)).running, context);
});
if (service) {
  await stopWorkspaceService(serviceHost);
  await test('the harness-owned service physically exits before fixture removal', () =>
    assert.ok(!sameProcess(service.process)));
}
const { run } = await import(pathToFileURL(path.join(here, '..', 'lib', 'exec.js')).href);
const claude = (...args) => run('claude', args, { cwd: SB, encoding: 'utf8' });

planParticipant(HARNESS, ADDR, {
  turns: [
    {
      do: [
        { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'the participant’s first turn' } },
      ],
      detail: 'status sent; awaiting next cycle',
    },
    {
      do: [
        { tool: 'promptobus_mailbox' },
        { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: 'an answer after the knock' } },
      ],
      detail: 'result sent; awaiting next cycle',
    },
  ],
});

// The fixture declares managed hook support without changing the historically proven native version.
const version = claude('--version');
await test('the stub claude declares the managed hook capability version', () =>
  assert.ok(version.stdout.trim().startsWith('2.1.295'), version.stdout));
await test('an empty registry prints as an empty array, not a refusal', () => {
  const emptyList = claude('agents', '--json');
  assert.equal(emptyList.stdout.trim(), '[]', emptyList.stdout);
});

liveHarness: {
  if (!socketPermission.ok) {
    await test('live harness socket integration', { skip: socketPermission.reason }, () => {});
    break liveHarness;
  }
  const preboundSessionId = randomUUID();
  const prebound = store.participantOf(store.readTask(HOME, TASK), ADDR);
  store.upsertParticipant(HOME, TASK, {
    ...prebound,
    metadata: { ...prebound.metadata, sessionId: preboundSessionId },
  });
  const bg = claude(
    '--bg',
    '--name',
    NAME,
    '--mcp-config',
    CFG,
    '--model',
    'opus',
    '--session-id',
    preboundSessionId,
    'participant prompt',
  );
  await test('claude --bg reported in the form the mechanism parses the session id from', () => {
    const context = `${bg.status}: ${bg.stdout}${bg.stderr}`;
    assert.equal(bg.status, 0, context);
    assert.match(String(bg.stdout), /backgrounded · [0-9a-f]{6,} · /, context);
  });

  resetBgSessionsCache();
  const listed = bgSessions();
  const record = sessionByName(HARNESS, NAME);
  await test('agents --json prints the lifted one — a bare array and the 2.1.280 form fields', () => {
    const REQUIRED = ['pid', 'cwd', 'kind', 'startedAt', 'sessionId', 'name', 'id', 'status', 'state'];
    const context = JSON.stringify(listed);
    assert.ok(Array.isArray(listed), context);
    assert.equal(listed.length, 1, context);
    assert.ok(
      REQUIRED.every((f) => listed[0][f] !== undefined),
      context,
    );
  });
  await test('the stub writes startedAt as epoch milliseconds', () => {
    const context = JSON.stringify(record?.startedAt);
    assert.equal(typeof record?.startedAt, 'number', context);
    assert.ok(Number.isFinite(record.startedAt), context);
  });
  await test('the record is found by the same findSession the mechanism uses, and is judged alive', () => {
    const context = JSON.stringify(record);
    assert.equal(findSession(listed, NAME)?.id, record?.id, context);
    assert.equal(sessionLiveness(findSession(listed, NAME), listed), 'alive', context);
  });
  await test('the stub honors the session id chosen before launch', () =>
    assert.equal(record?.sessionId, preboundSessionId, JSON.stringify(record?.sessionId)));

  const wake = await waitFor(
    () => {
      const w = store.readWake(HOME, TASK, ADDR);
      return w?.socket ? w : null;
    },
    { timeoutMs: 20000 },
  );
  await test('the participant handed over a contact point through onJoin of a live MCP server, not by hand into the store', () => {
    const context = `${JSON.stringify(wake)} · log: ${readLog(HARNESS, record?.id)}`;
    assert.ok(!!wake?.socket, context);
    assert.ok(!!wake?.token, context);
    assert.equal(wake.session, record?.sessionId, context);
  });

  const first = await waitFor(
    () => {
      const msgs = store.glanceInbox(HOME, TASK, store.ORCHESTRATOR);
      return msgs.length ? msgs : null;
    },
    { timeoutMs: 20000 },
  );
  await test('the first participant turn reached the orchestrator by a real send', () => {
    const context = `${JSON.stringify(first)} · trace: ${JSON.stringify(readTrace(HARNESS, ADDR))} · log: ${readLog(HARNESS, record?.id)}`;
    assert.equal(first?.[0]?.sender, store.addrDir(ADDR), context);
    assert.equal(first?.[0]?.body, 'the participant’s first turn', context);
  });
  const lifted = store.participantOf(store.readTask(HOME, TASK), ADDR);
  store.upsertParticipant(HOME, TASK, {
    ...lifted,
    metadata: { ...lifted.metadata, session: record?.id ?? null, sessionId: record?.sessionId ?? null },
  });

  const idle = await waitFor(
    () => {
      const s = sessionByName(HARNESS, NAME);
      return s?.status === 'idle' ? s : null;
    },
    { timeoutMs: 20000 },
  );
  await test('end of turn is marked in the registry the way the harness marks it: idle + done', () => {
    assert.equal(idle?.status, 'idle', JSON.stringify(idle));
    assert.equal(idle?.state, 'done', JSON.stringify(idle));
  });
  await test('the stall reason sits in jobs/<id>/state.json — where the driver reads it', () => {
    const stateFile = path.join(claudeConfigDir(HARNESS), 'jobs', String(record?.id), 'state.json');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).detail, 'status sent; awaiting next cycle', stateFile);
  });

  resetBgSessionsCache();
  await test('the driver sees the participant alive, free, and with its own stall reason', () => {
    const view = claudeDriver.inspect(NAME);
    assert.equal(view?.state, 'alive', JSON.stringify(view));
    assert.equal(view.busy, false, JSON.stringify(view));
    assert.equal(view.stall?.kind, 'unknown', JSON.stringify(view));
    assert.equal(view.stall?.reason, 'status sent; awaiting next cycle', JSON.stringify(view));
  });

  store.sendMessage(HOME, TASK, {
    from: store.ORCHESTRATOR,
    to: ADDR,
    type: 'answer',
    body: 'the orchestrator’s answer to the participant\nsecond line of the answer',
  });
  await test('a knock by the real driver knockSocket was accepted by the participant', async () => {
    const knocked = await knockSocket({ socket: wake.socket, token: wake.token }, 'the probe’s service knock');
    assert.equal(knocked.ok, true, JSON.stringify(knocked));
  });

  await test('on the knock the participant played the next turn and replied', async () => {
    const answered = await waitFor(
      () => {
        const hit = store.glanceInbox(HOME, TASK, store.ORCHESTRATOR).find((m) => m.type === 'result');
        return hit ?? null;
      },
      { timeoutMs: 20000 },
    );
    assert.equal(
      answered?.body,
      'an answer after the knock',
      `${JSON.stringify(answered)} · log: ${readLog(HARNESS, record?.id)}`,
    );
  });

  const trace = readTrace(HARNESS, ADDR);
  await test('the wire reached the participant whole: auth on the first line, the token matches, the body is from the warden', () => {
    const knock = trace.find((e) => e.kind === 'knock');

    const context = JSON.stringify(knock);
    assert.equal(knock?.lines, 2, context);
    assert.equal(knock.auth, true, context);
    assert.equal(knock.tokenOk, true, context);
    assert.equal(knock.msgV, 1, context);
    assert.equal(knock.from, 'promptobus-warden', context);
    assert.equal(knock.body, 'the probe’s service knock', context);
  });
  await test('the participant fetched the headers with the real tool, then the orchestrator reply by its id', () => {
    const box = trace.find((e) => e.kind === 'mailbox');
    assert.equal(typeof box?.text, 'string', JSON.stringify(box));
    assert.ok(box.text.includes('answer from the orchestrator'), JSON.stringify(box));
    assert.ok(!box.text.includes('second line of the answer'), JSON.stringify(box));
    assert.ok(Array.isArray(box.bodies), JSON.stringify(box));
    assert.ok(
      box.bodies.some((b) => b.includes('second line of the answer')),
      JSON.stringify(box),
    );
  });
  await test('the protocol channel wrote no unreadable lines', () =>
    assert.ok(!trace.some((e) => e.kind === 'stray'), JSON.stringify(trace.filter((e) => e.kind === 'stray'))));

  const stopped = await claudeDriver.stop(NAME);
  await test('the driver stopped the session through claude stop and said so', () => {
    const context = JSON.stringify(stopped);
    assert.equal(stopped.ok, true, context);
    assert.equal(stopped.stopped, true, context);
  });
  // Judge by the pid taken BEFORE stop: the stub `claude stop` drops the record, and a
  // verdict from registry lines would be green by construction — a broken teardown would
  // stay invisible (review note). A short wait is needed: `stop` itself waits for the
  // process to die, but the system does not free it in the same millisecond.
  await test('after stop the participant process is gone, and the record left the registry', async () => {
    const dead = await waitFor(() => !pidAlive(record.pid), { timeoutMs: 5000 });
    const context = `pid ${record?.pid} alive: ${pidAlive(record?.pid)} · ${JSON.stringify(harnessSessions(HARNESS))}`;
    assert.equal(dead, true, context);
    assert.equal(harnessSessions(HARNESS).length, 0, context);
  });
  await test('a second stop is an outcome with its own words, not a refusal', async () => {
    const idempotent = await claudeDriver.stop(NAME);
    const context = JSON.stringify(idempotent);
    assert.equal(idempotent.ok, true, context);
    assert.equal(idempotent.stopped, false, context);
  });
}

// Scenario errors do not stop the participant, and E2E goes red on later steps: the
// diagnosis must name them first, not leave them at the start of a tail-trimmed trace.
const PROBE = 'worker:probe';
const probeTrace = [
  { kind: 'up' },
  { kind: 'turn', no: 0 },
  { kind: 'unknown-action', action: { tool: 'send' } },
  { kind: 'mailbox' },
  { kind: 'turn', no: 1 },
  { kind: 'action-failed', action: { tool: 'promptobus_send' }, error: 'boom' },
  { kind: 'send' },
  { kind: 'turn', no: 2 },
  { kind: 'mailbox' },
  { kind: 'stopped', code: 0 },
];
mkdirSync(path.dirname(traceFile(HARNESS, PROBE)), { recursive: true });
writeFileSync(traceFile(HARNESS, PROBE), probeTrace.map((e) => JSON.stringify(e)).join('\n') + '\n');
await test('scenario errors are taken from the whole trace and in order', () => {
  const errs = authorErrors(readTrace(HARNESS, PROBE));
  assert.equal(errs.length, 2, JSON.stringify(errs));
  assert.equal(errs[0].kind, 'unknown-action', JSON.stringify(errs));
  assert.equal(errs[1].kind, 'action-failed', JSON.stringify(errs));
});
const diag = diagnoseTrace(HARNESS, PROBE);
await test('the diagnosis names scenario errors first, before the trace tail', () => {
  assert.ok(diag.startsWith(`scenario errors for ${PROBE}`), diag.slice(0, 160));
  assert.ok(diag.indexOf('unknown-action') < diag.indexOf('trace for '), diag.slice(0, 160));
});
await test('the trace tail stayed in the diagnosis — the last six records', () =>
  assert.ok(diag.endsWith(JSON.stringify(probeTrace.slice(-6))), diag.slice(-120)));
writeFileSync(
  traceFile(HARNESS, PROBE),
  probeTrace
    .filter((e) => !['unknown-action', 'action-failed'].includes(e.kind))
    .map((e) => JSON.stringify(e))
    .join('\n') + '\n',
);
await test('without scenario errors the diagnosis starts with the trace — no prefix', () =>
  assert.ok(
    diagnoseTrace(HARNESS, PROBE).startsWith(`trace for ${PROBE}`),
    diagnoseTrace(HARNESS, PROBE).slice(0, 80),
  ));

await stopAll(HARNESS);
restore();
