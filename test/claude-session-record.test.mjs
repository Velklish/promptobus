import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// The Claude Code session record a lift bound before launch: the pointer its bus entry carries,
// the handshake that binds the session's own id once, and the persist that checks it. Run: npm test

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { captureSplit, expectFail } from './console.mjs';
import { makeSandbox, stubCommand, writeHostConfig } from './sandbox.mjs';
import * as store from '../lib/store.js';
import { hostOf } from '../lib/host.js';
import { status } from '../lib/status.js';
import { writeLaunchFiles } from '../lib/spawn.js';
import { serve } from '../lib/server.js';
import { bindBeforeLaunch } from '../lib/driver-common.js';
import { liftoffParticipant } from '../lib/liftoff.js';
import { bindHandshake, claudeDriver, registerWake, SESSION_RECORD_VAR } from '../lib/driver-claude.js';

const SB = makeSandbox('promptobus-test-session-record-');
const WS = path.join(SB, 'ws');
writeHostConfig(WS);
writeFileSync(path.join(WS, 'AGENTS.md'), 'sandbox\n');
const host = hostOf(WS);
const HOME = host.promptobusHome();
const TASK = 'record-t20261004-130000';
const OTHER = 'other-t20261004-130001';
const ADDR = 'worker:api';
store.createTask(HOME, { id: TASK, title: 'session record', owner: 'orch-session' });
store.createTask(HOME, { id: OTHER, title: 'another task', owner: 'orch-session' });

const bus = {
  type: 'stdio',
  command: 'node',
  args: ['promptobus', 'mcp'],
  env: { PROMPTOBUS_ROLE: ADDR, PROMPTOBUS_TASK: TASK, PROMPTOBUS_HOME: HOME },
};
const planFor = (role, mcp) =>
  claudeDriver.prepare({
    ref: 'Worker: api',
    role,
    mcp,
    prompt: 'work',
    model: 'opus',
    mcpConfigPath: store.participantMcpPath(HOME, TASK, ADDR),
    settingsPath: store.participantSettingsPath(HOME, TASK, ADDR),
    guardCommand: 'promptobus guard',
  });
const POINTER = store.participantSessionPath(HOME, TASK, ADDR);
const worker = planFor('worker', { home: HOME, task: TASK, address: ADDR, servers: { promptobus: bus } });
await test('a lift that binds before launch writes a session record beside its mcp-config, bound to nobody', () => {
  const recordFile = worker.files.find((f) => f.path === POINTER);
  const context = JSON.stringify(worker.files.map((f) => f.path));
  assert.equal(path.dirname(POINTER), path.dirname(store.participantMcpPath(HOME, TASK, ADDR)), context);
  assert.equal(recordFile?.secret, true, context);
  assert.equal(
    JSON.stringify(JSON.parse(recordFile.text)),
    JSON.stringify({ home: HOME, task: TASK, address: ADDR, sessionId: null }),
    context,
  );
});
await test('its bus entry and its prelaunch binding both name that record', () => {
  const context = JSON.stringify({ env: worker.mcpConfig.mcpServers.promptobus.env, binding: worker.prelaunchBinding });
  assert.equal(worker.mcpConfig.mcpServers.promptobus.env[SESSION_RECORD_VAR], POINTER, context);
  assert.equal(worker.prelaunchBinding.sessionRecord, POINTER, context);
  assert.ok(!!worker.prelaunchBinding.sessionId, context);
});
const teamlead = planFor('teamlead', { home: HOME, task: TASK, address: 'orchestrator', servers: { promptobus: bus } });
await test('a teamlead lift gets no pointer: its ownership moves with the rebind after launch', () => {
  const context = JSON.stringify(teamlead.prelaunchBinding);
  assert.ok(!teamlead.files.some((f) => f.path.endsWith('.session.json')), context);
  assert.equal(teamlead.mcpConfig.mcpServers.promptobus.env[SESSION_RECORD_VAR], undefined, context);
  assert.equal(teamlead.prelaunchBinding.sessionRecord, undefined, context);
});
writeLaunchFiles(worker.files);
await test('the session record is written with mode 0600, as the mcp-config is', () =>
  assert.equal(statSync(POINTER).mode & 0o777, 0o600, (statSync(POINTER).mode & 0o777).toString(8)));

const CHOSEN = worker.prelaunchBinding.sessionId;
const OWN = 'a1b2c3d4-0000-4000-8000-000000000001';
const LATER = 'a1b2c3d4-0000-4000-8000-000000000002';
const SOCK = path.join(SB, 'own.sock');
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(ADDR, {
    harness: 'claude',
    name: 'Worker: api',
    sessionRef: 'Worker: api',
    ...worker.prelaunchBinding,
  }),
);
const recordNow = () => JSON.parse(readFileSync(POINTER, 'utf8'));
const boundId = () => store.participantOf(store.readTask(HOME, TASK), ADDR)?.metadata?.sessionId;
const envOf = (session, pointer = POINTER) => ({
  CLAUDE_CODE_SESSION_ID: session,
  CLAUDE_CODE_MESSAGING_SOCKET: SOCK,
  [SESSION_RECORD_VAR]: pointer,
});

const strayTask = path.join(SB, 'stray-task.session.json');
writeFileSync(strayTask, JSON.stringify({ home: HOME, task: OTHER, address: ADDR, sessionId: null }));
const strayAddr = path.join(SB, 'stray-addr.session.json');
writeFileSync(strayAddr, JSON.stringify({ home: HOME, task: TASK, address: 'worker:web', sessionId: null }));
const unnamed = path.join(SB, 'unnamed.session.json');
writeFileSync(unnamed, JSON.stringify({ home: HOME, task: TASK, address: ADDR, sessionId: null }));
await test('a pointer naming another task binds nothing, and the gate still refuses the handover', () => {
  const context = JSON.stringify({ bound: boundId() });
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(OWN, strayTask)), null, context);
  assert.equal(boundId(), CHOSEN, context);
  assert.equal(registerWake(HOME, TASK, ADDR, envOf(OWN, strayTask)), false, context);
  assert.equal(store.readWake(HOME, TASK, ADDR), null, context);
});
await test('a pointer naming another address binds nothing', () => {
  const context = JSON.stringify({ bound: boundId() });
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(OWN, strayAddr)), null, context);
  assert.equal(boundId(), CHOSEN, context);
});
await test('a pointer the participant record does not name binds nothing', () => {
  const context = JSON.stringify({ bound: boundId() });
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(OWN, unnamed)), null, context);
  assert.equal(boundId(), CHOSEN, context);
  assert.equal(JSON.parse(readFileSync(unnamed, 'utf8')).sessionId, null, context);
});
await test("the proven pointer binds the session's own id into the session record and the participant record", () => {
  const context = JSON.stringify({ record: recordNow(), bound: boundId() });
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(OWN)), 'bound', context);
  assert.equal(recordNow().sessionId, OWN, context);
  assert.equal(boundId(), OWN, context);
});
await test('and the unchanged gate then hands the contact point over at that same handshake', () => {
  const handed = registerWake(HOME, TASK, ADDR, envOf(OWN));
  const context = JSON.stringify(handed);
  assert.equal(handed?.session, OWN, context);
  assert.equal(store.readWake(HOME, TASK, ADDR)?.socket, SOCK, context);
});
await test('the same session handshaking again stays bound and is not refused', () => {
  const context = JSON.stringify(recordNow());
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(OWN)), 'bound', context);
  assert.equal(recordNow().refused, undefined, context);
});
await test('a later handshake with another id is refused, kept in the session record, and binds nothing', () => {
  const context = JSON.stringify(recordNow());
  assert.equal(bindHandshake(HOME, TASK, ADDR, envOf(LATER)), 'refused', context);
  assert.equal(boundId(), OWN, context);
  assert.equal(recordNow().refused?.length, 1, context);
  assert.equal(recordNow().refused[0].session, LATER, context);
  assert.equal(registerWake(HOME, TASK, ADDR, envOf(LATER)), false, context);
  assert.equal(store.readWake(HOME, TASK, ADDR)?.session, OWN, context);
});
await test("status prints the refused handshake on the participant's line", () => {
  const printed = captureSplit(() => status(host, { task: TASK, sessions: [] }));
  assert.ok(printed.out.includes(`HANDSHAKE REFUSED: session ${LATER}`), printed.out);
  assert.ok(printed.out.includes(`bound to ${OWN}`), printed.out);
});
await test('registerWake keeps null for nothing to hand over, apart from a refusal', () =>
  assert.equal(registerWake(HOME, TASK, ADDR, { CLAUDE_CODE_SESSION_ID: OWN }), null));

function openMailbox(task, address, sessionId) {
  const name = 'Worker: ' + address.split(':')[1];
  store.upsertParticipant(
    HOME,
    task,
    store.participantRecord(address, { harness: 'claude', name, sessionRef: name, sessionId }),
  );
  const input = new PassThrough();
  const replies = [];
  const served = serve({
    host,
    cwd: WS,
    input,
    output: {
      write: (line) => {
        replies.push(JSON.parse(line));
      },
    },
    env: { ...process.env, PROMPTOBUS_ROLE: address, PROMPTOBUS_TASK: task, PROMPTOBUS_HOME: HOME },
  });
  async function ask(id, method, params) {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (let i = 0; i < 200 && !replies.some((r) => r.id === id); i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      replies.some((r) => r.id === id),
      method + ' did not reply',
    );
  }
  return {
    initialize: () => ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
    readTask: () => ask(2, 'tools/call', { name: 'promptobus_task', arguments: {} }),
    close: () => {
      input.end();
      return served;
    },
  };
}

const LATE = 'a1b2c3d4-0000-4000-8000-000000000003';
Object.assign(process.env, { CLAUDE_CODE_SESSION_ID: LATE, CLAUDE_CODE_MESSAGING_SOCKET: SOCK });
await test('a refused handshake hands over only after the record names the session', async (t) => {
  const address = 'worker:retry';
  const client = openMailbox(TASK, address, CHOSEN);
  t.after(client.close);
  await client.initialize();
  assert.equal(store.readWake(HOME, TASK, address), null);
  const record = store.participantOf(store.readTask(HOME, TASK), address);
  store.upsertParticipant(HOME, TASK, { ...record, metadata: { ...record.metadata, sessionId: LATE } });
  await client.readTask();
  assert.equal(store.readWake(HOME, TASK, address)?.session, LATE);
});
await test('a failed contact-point write is retried on the next tool call', async (t) => {
  const task = 'flaky-t20261004-130002',
    address = 'worker:flaky';
  store.createTask(HOME, { id: task, title: 'a handover that throws once', owner: 'orch-session' });
  const wakeDir = path.dirname(store.wakeFile(HOME, task, address));
  const client = openMailbox(task, address, LATE);
  t.after(client.close);
  writeFileSync(wakeDir, 'not a directory\n');
  await client.initialize();
  rmSync(wakeDir, { force: true });
  await client.readTask();
  assert.equal(store.readWake(HOME, task, address)?.session, LATE);
});
delete process.env.CLAUDE_CODE_SESSION_ID;
delete process.env.CLAUDE_CODE_MESSAGING_SOCKET;

const FRESH = 'worker:fresh';
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(FRESH, {
    harness: 'claude',
    name: 'Worker: fresh',
    sessionRef: 'Worker: fresh',
    sessionId: CHOSEN,
    started: new Date().toISOString(),
  }),
);
const lineOf = (addr) =>
  captureSplit(() => status(host, { task: TASK, sessions: [] }))
    .out.split('\n')
    .find((l) => l.includes(addr)) ?? '';
store.writeHealth(HOME, TASK, { ...store.readHealth(HOME, TASK), [FRESH]: { channel: 'socket', knocks: 4 } });
await test('status calls a fresh lift with no contact point and no recorded refusal awaiting its handover', () => {
  const freshLine = lineOf(FRESH);
  assert.ok(freshLine.includes('alarm: awaiting the handover of the session lifted'), freshLine);
  assert.ok(!freshLine.includes('self-wake'), freshLine);
});
store.writeHealth(HOME, TASK, {
  ...store.readHealth(HOME, TASK),
  [FRESH]: { channel: 'self-wake', selfWake: 'taken', knockError: `contact point is held by session ${LATER}` },
});
await test('inside the spawn grace a recorded self-wake refusal still prints its reason', () => {
  const refusedLine = lineOf(FRESH);
  assert.ok(refusedLine.includes(`alarm: self-wake (reason: contact point is held by session ${LATER})`), refusedLine);
  assert.ok(!refusedLine.includes('awaiting the handover'), refusedLine);
});

const OLD = 'worker:old';
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord(OLD, { harness: 'cursor', name: 'Worker: old', sessionRef: 'Worker: old' }),
);
store.writeWake(HOME, TASK, OLD, { socket: path.join(SB, 'old.sock'), session: LATER });
const undoPointer = bindBeforeLaunch(HOME, TASK, OLD, { sessionRecord: path.join(SB, 'cursor-old.json') });
undoPointer();
await test('a lift bound by a session-record pointer alone (Codex, Cursor) keeps the old point, also when it fails', () =>
  assert.equal(store.readWake(HOME, TASK, OLD)?.session, LATER, JSON.stringify(store.readWake(HOME, TASK, OLD))));
const undoChosen = bindBeforeLaunch(HOME, TASK, OLD, { sessionId: CHOSEN });
await test('a lift bound to a chosen session id drops the point another session holds', () =>
  assert.equal(store.readWake(HOME, TASK, OLD), null, JSON.stringify(store.readWake(HOME, TASK, OLD))));
undoChosen();

const BIN = path.join(SB, 'bin');
const DRIVER = fileURLToPath(new URL('../lib/driver-claude.js', import.meta.url));
const lift = async ({ named, handshake, replacement, pointerChange }) => {
  const addr = `worker:p${Math.random().toString(16).slice(2, 8)}`;
  const pointer = store.participantSessionPath(HOME, TASK, addr);
  mkdirSync(path.dirname(pointer), { recursive: true });
  writeFileSync(pointer, JSON.stringify({ home: HOME, task: TASK, address: addr, sessionId: null }));
  const reserved = store.participantRecord(addr, {
    harness: 'claude',
    name: addr,
    sessionRef: addr,
    ...(replacement ? { driverLaunchId: 'A' } : {}),
  });
  store.upsertParticipant(HOME, TASK, reserved);
  let replaced;
  const launch =
    replacement || pointerChange
      ? {
          driverReservation: reserved,
          service: {
            revoke() {
              if (pointerChange) {
                const record = JSON.parse(readFileSync(pointer, 'utf8'));
                writeFileSync(pointer, JSON.stringify({ ...record, ...pointerChange }));
              }
              const current = store.participantOf(store.readTask(HOME, TASK), addr);
              store.upsertParticipant(HOME, TASK, { ...current, metadata: { ...current.metadata, ...replacement } });
              replaced = readFileSync(store.taskFile(HOME, TASK));
            },
          },
        }
      : undefined;
  // The stub's session shakes hands through the real door before the persist reads the record.
  stubCommand(
    BIN,
    'claude',
    `import { bindHandshake } from ${JSON.stringify(DRIVER)};
bindHandshake(${JSON.stringify(HOME)}, ${JSON.stringify(TASK)}, ${JSON.stringify(addr)}, { ${SESSION_RECORD_VAR}: ${JSON.stringify(pointer)}, CLAUDE_CODE_SESSION_ID: ${JSON.stringify(handshake)} });
process.stdout.write('backgrounded · ${(named ?? handshake).slice(0, 8)} · ${addr}\\n');`,
  );
  const persisted = [];
  let error;
  const ran = await expectFail(async () => {
    try {
      return await liftoffParticipant({
        tool: { bin: path.join(BIN, 'claude') },
        argv: ['--bg'],
        cwd: SB,
        env: process.env,
        name: addr,
        role: 'worker',
        home: HOME,
        task: TASK,
        address: addr,
        preboundSessionId: CHOSEN,
        preboundSessionRecord: pointer,
        launch,
        persist: (id, state, full) => persisted.push({ id, state, full }),
        awaitOptions: {
          tries: 1,
          delayMs: 0,
          sessions: () => [
            {
              name: addr,
              id: (named ?? handshake).slice(0, 8),
              pid: process.pid,
              ...(named ? { sessionId: named } : {}),
            },
          ],
        },
      });
    } catch (caught) {
      error = caught;
      throw caught;
    }
  });
  if (replacement || pointerChange) {
    assert.ok(replaced);
    assert.deepEqual(readFileSync(store.taskFile(HOME, TASK)), replaced);
  }
  return { ...ran, error, persisted, record: store.participantOf(store.readTask(HOME, TASK), addr)?.metadata };
};
for (const [label, named] of [
  ['agrees with the handshake', OWN],
  ['names no id', null],
]) {
  await test(`persist keeps the handshake id when the harness ${label}`, async () => {
    const result = await lift({ named, handshake: OWN });
    assert.ok(!result.failed, JSON.stringify(result));
    assert.equal(result.persisted.length, 1);
    assert.equal(result.persisted[0].full, OWN);
  });
}
await test('a contradicting harness id fails lift without publishing or erasing the handshake identity', async () => {
  const clash = await lift({ named: LATER, handshake: OWN });
  assert.ok(clash.failed, JSON.stringify(clash));
  assert.equal(clash.persisted.length, 0);
  assert.match(clash.error?.message, new RegExp(LATER));
  assert.match(clash.error.message, new RegExp(OWN));
  assert.equal(clash.record?.sessionId, OWN);
  assert.equal(clash.record?.sessionRecord, undefined);
});
await test('a contradictory id leaves the handshake intact even when it confirmed the prebound id', async () => {
  const clash = await lift({ named: LATER, handshake: CHOSEN });
  assert.match(clash.error.message, new RegExp(CHOSEN));
  assert.equal(clash.persisted.length, 0);
  assert.equal(clash.record.sessionId, CHOSEN);
  assert.equal(clash.record.sessionRecord, undefined);
});
for (const replacement of [{ driverLaunchId: 'B' }, { sessionId: LATER }, { session: 'other' }]) {
  await test(`handshake rollback preserves a replacement ${Object.keys(replacement)[0]} at the same pointer`, async () => {
    const clash = await lift({ named: LATER, handshake: OWN, replacement });
    assert.match(clash.error.message, new RegExp(LATER));
    assert.match(clash.error.message, new RegExp(OWN));
    assert.equal(clash.persisted.length, 0);
    assert.ok(clash.record.sessionRecord);
  });
}
for (const pointerChange of [{ task: OTHER }, { sessionId: LATER }]) {
  await test(`handshake rollback rechecks the record's ${Object.keys(pointerChange)[0]} after revocation`, async () => {
    const clash = await lift({ named: LATER, handshake: OWN, pointerChange });
    assert.match(clash.error.message, new RegExp(LATER));
    assert.match(clash.error.message, new RegExp(OWN));
    assert.equal(clash.persisted.length, 0);
    assert.ok(clash.record.sessionRecord);
  });
}
