import './home.mjs';
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import { makeSandbox, stubCommand, writeHostConfig } from './sandbox.mjs';
import { createTask, participantRecord, upsertParticipant, readTask, participantOf } from '../lib/store.js';
import { bounded } from './fixture-order.mjs';
import { waitFor } from './harness.mjs';
import {
  dropSession,
  holderAsk,
  holderLogFile,
  pidAlive,
  readSession,
  sessionFile,
  waitReady,
  writeSession,
} from '../lib/codex-session.js';
import { protocol } from './codex-protocol.mjs';
import { codexDriver } from '../lib/driver-codex.js';
import { readStopConfirmation } from '../lib/codex-command-receipts.js';
import { openObservedSession } from '../lib/observed-session.js';
import { requireNativeTerminal } from '../lib/native-lifecycle.js';
import { taskServiceFixture } from './task-service-fixture.mjs';
import { makeSockDir } from './sandbox.mjs';

const root = makeSandbox('promptobus-codex-');
const binDir = path.join(root, 'bin');
mkdirSync(binDir);
const fsyncRefusal = path.join(root, 'fsync-refusal.mjs');
writeFileSync(
  fsyncRefusal,
  `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const fsync = fs.fsyncSync;
fs.fsyncSync = fd => {
  const record = JSON.parse(fs.readFileSync(process.env.FIXTURE_SESSION_FILE, 'utf8'));
  if (fs.existsSync(process.env.FIXTURE_FSYNC_SWITCH)
    && fs.fstatSync(fd).ino === fs.statSync(process.env.FIXTURE_SESSION_FILE).ino
    && record.failedStopCleanup?.appClosed === (process.env.FIXTURE_FSYNC_REFUSAL === 'closed'))
    throw Object.assign(new Error('fixture record fsync refused'), { code: 'EIO' });
  return fsync(fd);
};
syncBuiltinESMExports();
`,
);
const validInterrupt = new Ajv().compile(protocol.get('v2/TurnInterruptParams.json'));
stubCommand(
  binDir,
  'codex',
  `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const emit = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...msg})+'\\n');
const reply = (id,result) => emit({id,result});
const batch = msgs => process.stdout.write(msgs.map(msg=>JSON.stringify({jsonrpc:'2.0',...msg})+'\\n').join(''));
const pending = new Map();
let first = true;
let interrupt = 'ok';
const thread = {id:'thread',sessionId:'thread',cliVersion:'0.160.0',createdAt:0,updatedAt:0,
  cwd:process.cwd(),ephemeral:false,modelProvider:'openai',preview:'',projectId:null,source:'appServer',status:{type:'idle'},turns:[]};
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line); const {id,method,params={}}=msg;
  appendFileSync(process.env.FIXTURE_TRACE,JSON.stringify({...msg, receivedAt:Date.now()})+'\\n');
  if(method==='initialize') { reply(id,{userAgent:'fixture',codexHome:process.cwd(),platformOs:'macos',platformFamily:'unix'});
    emit({method:'account/rateLimits/updated',params:{primary:{usedPercent:0}}}); }
  else if(method==='thread/start') batch([
    {id,result:{thread,cwd:process.cwd(),model:'gpt-6-astra',modelProvider:'openai',approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'readOnly'}}},
    {method:'hook/started',params:{threadId:'thread',run:{eventName:'sessionStart',status:'running',sourcePath:'/hooks.json'}}},
    {method:'hook/completed',params:{threadId:'thread',run:{eventName:'sessionStart',status:'completed',sourcePath:'/hooks.json'}}}
  ]);
  else if(method==='thread/name/set') reply(id,{});
  else if(method==='thread/inject_items') reply(id,{});
  else if(method==='turn/steer') reply(id,{turnId:params.expectedTurnId});
  else if(method==='turn/start') {
    if(first) { first=false; reply(id,{turn:{id:'A',status:'inProgress',items:[]}}); emit({method:'turn/started',params:{id:'A'}}); }
    else if(params.input[0].text==='error') emit({id,error:{code:-32000,message:'fixture request rejected'}});
    else if(params.input[0].text==='no-id') reply(id,{});
    else pending.set(params.input[0].text,id);
  }
  else if(method==='fixture/control') {
    interrupt=params.interrupt ?? interrupt;
    for(const event of params.events??[]) emit({method:event.method,params:event.params??{id:event.id,status:event.status??'completed'}});
    for(const request of params.requests??[]) emit(request);
    for(const turn of params.release??[]) { reply(pending.get(turn),{turn:{id:params.acceptAs?.[turn]??turn,status:'inProgress',items:[]}}); pending.delete(turn); }
    reply(id,{});
    if(params.endOutput) setTimeout(()=>process.stdout.end(params.partial??''),10);
  }
  else if(method==='fixture/hang') {}
  else if(method==='thread/backgroundTerminals/terminate') reply(id,{terminated:true});
  else if(method==='thread/backgroundTerminals/list') reply(id,{terminals:[]});
  else if(method==='turn/interrupt') {
    if(interrupt==='error') emit({id,error:{code:-32000,message:'fixture interrupt rejected'}});
    else if(interrupt!=='hang') { reply(id,{}); if(interrupt!=='ack') emit({method:'turn/completed',params:{id:params.turnId,status:'interrupted'}}); }
  }
}
`,
);

async function waitForInput(messages, text, timeoutMs = 3000) {
  assert.ok(
    await waitFor(() => messages().some((m) => m.method === 'turn/start' && m.params?.input?.[0]?.text === text), {
      timeoutMs,
      stepMs: 10,
    }),
    'No native input for ' + text,
  );
}
async function waitForStop(status) {
  assert.ok(
    await waitFor(async () => (await status()).stopping === true, { timeoutMs: 3000, stepMs: 10 }),
    'holder entered Stop',
  );
}
const selfOnly = process.argv.includes('--self-only');
async function launchHolder(
  t,
  {
    expected,
    hanging = false,
    unresolved = false,
    failedCleanup = false,
    failRecordFsync = null,
    budget = 5000,
    driver = false,
    receiptBlocked = false,
    rawTools = false,
    rawResume = false,
    selfStop = false,
    observe = false,
    observationVersion = 2,
    observedOriginalAssignment = false,
  } = {},
) {
  const name = t.name;
  const dir = path.join(root, name);
  mkdirSync(dir);
  if (receiptBlocked) writeFileSync(path.join(dir, 'receipts'), 'not a directory');
  const trace = path.join(dir, 'requests.jsonl');
  const env = { ...process.env, PROMPTOBUS_CODEX_HOME: dir, PROMPTOBUS_CODEX_LIMIT_MS: '20', FIXTURE_TRACE: trace };
  const codexHome = path.join(dir, 'private-home');
  if (rawTools) {
    mkdirSync(codexHome);
    env.CODEX_HOME = codexHome;
    env.PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS = '1';
    for (const key of [
      'CODEX_EXEC_SERVER_URL',
      'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL',
      'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID',
      'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
      'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID',
    ])
      delete env[key];
  }
  const ref = name,
    task = 'self-stop-t20261110-000000',
    home = path.join(dir, '.promptobus');
  if (observe) {
    const storage = path.join(dir, 'thr_observation');
    mkdirSync(storage);
    createTask(home, {
      id: task,
      title: 'Observation fixture',
      owner: 'thread',
      adapter: {
        bbObservation: { threadId: 'thr_observation', storage, protocol: 'native', nativeVersion: observationVersion },
      },
    });
  }
  if (selfStop) {
    writeHostConfig(dir, { tools: ['codex'] });
    env.PROMPTOBUS_HOME = home;
    createTask(home, { id: task, title: 'self Stop', owner: 'thread' });
  }
  if (failRecordFsync) {
    Object.assign(env, {
      NODE_OPTIONS: `--import=${pathToFileURL(fsyncRefusal).href}`,
      FIXTURE_SESSION_FILE: sessionFile(ref, env),
      FIXTURE_FSYNC_REFUSAL: failRecordFsync,
      FIXTURE_FSYNC_SWITCH: path.join(dir, 'fsync-blocked'),
    });
    writeFileSync(env.FIXTURE_FSYNC_SWITCH, 'fixture refusal');
  }
  writeSession(
    {
      ref,
      launchId: 'launch-' + name,
      ...(selfStop
        ? { home, task, address: 'orchestrator' }
        : observe
          ? {
              home,
              task,
              initialAssignmentInjected: !observedOriginalAssignment,
              initialPrompt: observedOriginalAssignment ? 'Original assignment' : 'First',
            }
          : {}),
      bin: path.join(binDir, 'codex'),
      cwd: dir,
      role: observedOriginalAssignment ? 'orchestrator' : 'worker',
      state: 'starting',
      ...(rawTools ? { codexHome } : {}),
      ...(rawResume ? { resumeThreadId: 'existing-thread' } : {}),
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      prompt: 'First',
      addDirs: [],
      model: null,
    },
    env,
  );
  const holder = spawn(process.execPath, [path.resolve('lib/codex-hold.js'), sessionFile(ref, env), 'launch-' + name], {
    env,
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  const messages = () =>
    existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const rpc = (method, params, timeoutMs = 3000) =>
    holderAsk(ref, 'rpc', { method, params, timeoutMs }, env, timeoutMs + 1000);
  const control = (params) => rpc('fixture/control', params);
  const start = (id, timeoutMs = 3000) =>
    rpc('turn/start', { threadId: 'thread', input: [{ type: 'text', text: id }] }, timeoutMs);
  const accepted = async (id) => {
    const answer = start(id);
    await waitForInput(messages, id);
    await control({ release: [id] });
    return answer;
  };
  let ack;
  let duration, sharedDeadline;
  let held;
  const shutdown = async () => {
    const before = Date.now();
    if (driver) {
      const previous = process.env.PROMPTOBUS_CODEX_HOME;
      process.env.PROMPTOBUS_CODEX_HOME = dir;
      try {
        ack = await codexDriver.stop(ref, { timeoutMs: budget });
      } finally {
        if (previous === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
        else process.env.PROMPTOBUS_CODEX_HOME = previous;
      }
    } else
      ack = await holderAsk(
        ref,
        'shutdown',
        { launchId: 'launch-' + name, deadlineAt: sharedDeadline ?? before + budget },
        env,
        budget + 1500,
      );
    duration = Date.now() - before;
    return ack;
  };
  t.after(async () => {
    if (pidAlive(holder.pid)) holder.kill('SIGKILL');
    const appPid = readSession(ref, env)?.appPid ?? held?.appPid;
    if (pidAlive(appPid)) {
      try {
        process.kill(appPid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    await bounded('holder teardown', exited, 5000);
    dropSession(ref, env);
    if ((selfStop || ack?.ok) && held?.commandReceiptFile)
      assert.ok(existsSync(held.commandReceiptFile), `shutdown ${name}: lifecycle evidence outlives the record`);
  });
  const ready = await waitReady(ref, env, 5000);
  if (rawResume) {
    assert.ok(
      !ready.ok &&
        /fresh native thread/.test(ready.error) &&
        !messages().some((m) => ['thread/resume', 'turn/start'].includes(m.method)),
      JSON.stringify(ready),
    );
    return;
  }
  if (receiptBlocked) {
    assert.ok(
      !ready.ok && /receipt creation failed/.test(ready.error) && !messages().some((m) => m.method === 'turn/start'),
      JSON.stringify(ready),
    );
    return;
  }
  assert.ok(ready.ok, JSON.stringify(ready));

  held = readSession(ref, env);
  if (selfStop)
    upsertParticipant(
      home,
      task,
      participantRecord('orchestrator', {
        harness: 'codex',
        mode: 'managed',
        sessionRef: ref,
        sessionId: 'thread',
        owner: 'thread',
        sessionRecord: sessionFile(ref, env),
        nativeLaunchId: 'launch-' + name,
      }),
    );
  if (rawTools)
    assert.equal(
      messages().find((m) => m.method === 'thread/start')?.params.experimentalRawEvents,
      true,
      `shutdown ${name}: fresh thread opts into experimental raw events`,
    );
  if (name === 'completed-A-reserved-B') {
    const log = readFileSync(holderLogFile(ref, env), 'utf8');
    assert.ok(
      log.includes('event hook/started sessionStart running /hooks.json') &&
        log.includes('event hook/completed sessionStart completed /hooks.json'),
      log,
    );
  }
  const status = () => holderAsk(ref, 'status', {}, env);
  if (hanging) sharedDeadline = Date.now() + budget;
  return {
    finish,
    start,
    accepted,
    control,
    rpc,
    messages,
    shutdown,
    status,
    ref,
    env,
    holder,
    task,
    home,
    dir,
    exited,
  };
  async function finish({ receiptWriteFailed = false } = {}) {
    const originalFailedReceipt = failedCleanup ? readFileSync(readSession(ref, env).commandReceiptFile, 'utf8') : null;
    if (!selfStop || ack) {
      if (!ack) await shutdown();
      assert.equal(ack.ok, !unresolved, JSON.stringify(ack));
    }
    const interrupts = messages().filter((m) => m.method === 'turn/interrupt');
    assert.deepEqual(interrupts.map((m) => m.params.turnId).sort(), [...expected].sort(), JSON.stringify(interrupts));
    assert.ok(
      interrupts.every((m) => validInterrupt(m.params)),
      JSON.stringify(interrupts),
    );
    const record = readSession(ref, env) ?? held;
    const receiptFile = record.commandReceiptFile;
    const receipts = receiptWriteFailed ? null : readFileSync(receiptFile, 'utf8').trim().split('\n').map(JSON.parse);
    const outcome = { ack, record, receipts, receiptFile, messages, ref, env };
    if (failedCleanup) {
      const closed = await waitFor(() => !pidAlive(holder.pid) && !pidAlive(record.appPid), {
        timeoutMs: 1500,
        stepMs: 20,
      });
      const retained = readSession(ref, env);
      assert.ok(closed && holder.exitCode === 1 && holder.signalCode === null, JSON.stringify(ack));
      assert.ok(
        !!retained && existsSync(codexHome) && !existsSync(held.rpcSocket),
        `shutdown ${name}: failed cleanup retains record and private home`,
      );
      assert.equal(
        readFileSync(receiptFile, 'utf8'),
        originalFailedReceipt,
        `shutdown ${name}: original failed ledger is byte-for-byte unchanged`,
      );
      return { ...outcome, record: retained };
    }

    if (hanging) {
      const requested = receipts.find((r) => r.kind === 'stop/requested');
      const refusal = receipts.find((r) => r.kind === 'stop/unresolved');
      const expired = receipts.filter((r) => r.kind === 'stop/interrupt');
      assert.ok(
        requested?.deadlineAt === sharedDeadline &&
          expired.length === expected.length &&
          expected.every((turnId) => {
            const sent = interrupts.find((m) => m.params.turnId === turnId);
            const outcome = expired.find((r) => r.turnId === turnId);
            const allowance = Number(/^no reply to turn\/interrupt in (\d+) ms$/.exec(outcome?.error)?.[1]);
            return (
              sent &&
              requested.sequence < outcome?.sequence &&
              outcome.sequence < refusal?.sequence &&
              allowance > 0 &&
              allowance < budget &&
              allowance <= sharedDeadline - Date.parse(requested.at) &&
              allowance >= sharedDeadline - sent.receivedAt &&
              // The holder records both the deadline and timeout receipt to millisecond precision.
              Date.parse(outcome.at) >= sharedDeadline - 1
            );
          }),
        JSON.stringify({ requested, expired, refusal, interrupts }),
      );
    }
    if (unresolved) {
      assert.ok(
        pidAlive(holder.pid) && existsSync(sessionFile(ref, env)) && existsSync(readSession(ref, env)?.rpcSocket),
        JSON.stringify(readSession(ref, env)),
      );
      return outcome;
    }
    await bounded('confirmed Stop holder exit', exited, 6200);
    assert.ok(!pidAlive(held.appPid) && !existsSync(held.rpcSocket), JSON.stringify(held));
    if (driver)
      assert.ok(!readSession(ref, env) && ack.stopped, `shutdown ${name}: driver retires only the confirmed session`);
    if (!selfStop || ack) assert.ok(duration < 6200, `${duration}ms`);
    return outcome;
  }
}

const command = (method, exitCode = null) => ({
  method,
  params: {
    threadId: 'thread',
    turnId: 'A',
    item: {
      type: 'commandExecution',
      id: 'cmd-1',
      command: 'fixture-command',
      cwd: root,
      processId: 'process-1',
      status: method === 'item/started' ? 'inProgress' : exitCode === 0 ? 'completed' : 'failed',
      exitCode,
      aggregatedOutput: method === 'item/completed' ? 'first\nlast\n' : null,
    },
  },
});
const output = (delta) => ({
  method: 'item/commandExecution/outputDelta',
  params: { threadId: 'thread', turnId: 'A', itemId: 'cmd-1', delta },
});

if (!selfOnly) {
  test('completed-A-reserved-B', async (t) => {
    const { finish, accepted, control, status } = await launchHolder(t, { expected: ['B'] });
    await accepted('B');
    await control({
      events: [{ method: 'turn/completed', params: { threadId: 'foreign', id: 'A', status: 'completed' } }],
    });
    assert.ok(
      (await status()).activeTurns.includes('A'),
      'holder thread binding: another thread cannot complete an owned active turn',
    );
    await control({ events: [{ method: 'turn/completed', id: 'A' }] });

    await finish();
  });
  for (const [name, completed, expected] of [
    ['notification-before-response', [], ['A', 'B']],
    ['completed-before-response', ['B', 'A'], []],
  ]) {
    test(name, async (t) => {
      const { start, messages, control, finish } = await launchHolder(t, { expected });
      const answer = start('B');
      await waitForInput(messages, 'B');
      await control({
        events: [{ method: 'turn/started', id: 'B' }, ...completed.map((id) => ({ method: 'turn/completed', id }))],
        release: ['B'],
      });
      await answer;
      await finish();
    });
  }
  // Each request uses its own holder, app-server and home. Driver Stop changes process.env and stays outside.
  describe('in-flight requests and interrupts', { concurrency: 2 }, () => {
    test('no-known-ID-in-flight', async (t) => {
      const { finish, start, control, messages } = await launchHolder(t, { expected: [], unresolved: true });
      await control({ events: [{ method: 'turn/completed', id: 'A' }] });
      const answer = start('B').catch((error) => error.message);
      await waitForInput(messages, 'B');
      void answer;

      await finish();
    });
    for (const [name, args, reason, options] of [
      ['request-error', ['error'], /fixture request rejected/, { expected: ['A'] }],
      ['request-timeout', ['B', 30], /timeout|timed out|no reply/, { expected: [], unresolved: true }],
    ]) {
      test(name, async (t) => {
        const { start, finish } = await launchHolder(t, options);
        await assert.rejects(start(...args), reason);
        await finish();
      });
    }
    test('missing-response-ID', async (t) => {
      const { finish, start, control } = await launchHolder(t, { expected: [], unresolved: true });
      await control({ events: [{ method: 'turn/completed', id: 'A' }] });
      await start('no-id');

      await finish();
    });
    test('multiple-active-IDs', async (t) => {
      const { finish, accepted } = await launchHolder(t, { expected: ['A', 'B', 'C'] });
      await accepted('B');
      await accepted('C');

      await finish();
    });
    test('interrupt-errors', async (t) => {
      const { finish, accepted, control } = await launchHolder(t, { expected: ['A', 'B'], unresolved: true });
      await accepted('B');
      await control({ interrupt: 'error' });

      await finish();
    });
    test('interrupts-never-reply', async (t) => {
      const { finish, accepted, control } = await launchHolder(t, {
        expected: ['A', 'B', 'C'],
        hanging: true,
        unresolved: true,
      });
      await accepted('B');
      await accepted('C');
      await control({ interrupt: 'hang' });

      await finish();
    });
    test('late-response-after-stopping', async (t) => {
      const { finish, start, control, messages, shutdown, status } = await launchHolder(t, {
        expected: ['A', 'B'],
        hanging: true,
        unresolved: true,
      });
      const b = start('B');
      await waitForInput(messages, 'B');
      const c = start('C').catch((error) => error.message);
      await control({ interrupt: 'hang' });
      const stopped = shutdown();
      await waitForStop(status);
      await control({ release: ['B'] });
      await b;
      const refusal = await c;
      assert.ok(/stopping/.test(refusal) && !messages().some((m) => m.params?.input?.[0]?.text === 'C'), refusal);
      assert.ok(
        await waitFor(() => messages().filter((m) => m.method === 'turn/interrupt').length === 2, {
          timeoutMs: 3000,
          stepMs: 10,
        }),
        'two interrupts dispatched',
      );
      await control({ events: [{ method: 'turn/completed', id: 'A' }] });
      const holderStatus = await status();
      assert.ok(holderStatus.busy === true && holderStatus.activeTurns.includes('B'), JSON.stringify(holderStatus));
      await stopped;

      await finish();
    });
  });

  test('ack-before-terminal-and-trailing-output', async (t) => {
    const { finish, control, shutdown, messages } = await launchHolder(t, { expected: ['A'] });
    await control({ interrupt: 'ack' });
    let returned = false;
    const stopped = shutdown().then((result) => {
      returned = true;
      return result;
    });
    assert.ok(
      await waitFor(() => messages().some((m) => m.method === 'turn/interrupt'), { timeoutMs: 3000, stepMs: 10 }),
      'interrupt dispatched',
    );
    assert.ok(!returned, 'shutdown command: interrupt ACK is not terminal proof');
    await control({ events: [command('item/started'), output('first\n'), { method: 'turn/completed', id: 'A' }] });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(!returned, 'shutdown command: terminal turn alone does not drain background work');
    await control({ events: [output('last\n'), command('item/completed', 7)] });
    await stopped;

    const { receipts, receiptFile } = await finish();
    const confirmed = receipts.find((r) => r.kind === 'stop/confirmed');
    const completedAt = receipts.findIndex((r) => r.kind === 'item/completed');
    assert.equal(confirmed?.commands[0]?.exitCode, 7, JSON.stringify(confirmed));
    assert.ok(
      receipts
        .filter((r) => r.kind === 'item/commandExecution/outputDelta')
        .map((r) => r.delta)
        .join('') === 'first\nlast\n' &&
        completedAt >= 0 &&
        completedAt < receipts.indexOf(confirmed),
      JSON.stringify(receipts),
    );
    assert.ok(
      existsSync(receiptFile) && confirmed?.originalToolReceipt === 'not synthesized',
      'shutdown command: selected lifecycle evidence is separate from the upstream tool receipt',
    );
  });

  test('finite-active-command-natural-completion', async (t) => {
    const { finish, control, shutdown, messages, status } = await launchHolder(t, { expected: ['A'] });
    await control({ events: [command('item/started'), output('first\n')] });
    let returned = false;
    const stopped = shutdown().then((result) => {
      returned = true;
      return result;
    });
    await waitForStop(status);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(
      !returned && !messages().some((m) => m.method === 'turn/interrupt'),
      'shutdown finite command: natural-completion wait preserves readers before interrupt',
    );
    await control({ events: [output('last\n'), command('item/completed', 0)] });
    await stopped;

    const { receipts } = await finish();
    const completedAt = receipts.findIndex((r) => r.kind === 'item/completed');
    assert.ok(
      completedAt >= 0 &&
        completedAt < receipts.findIndex((r) => r.kind === 'stop/interrupt') &&
        receipts.at(-1).kind === 'stop/confirmed' &&
        receipts.at(-1).commands[0].exitCode === 0,
      JSON.stringify(receipts),
    );
  });

  test('observed-command-timeout-and-retry', async (t) => {
    const { finish, control, shutdown, messages, ref, env, holder, home, task } = await launchHolder(t, {
      expected: ['A'],
      budget: 1200,
      driver: true,
      observe: true,
    });
    await control({ events: [command('item/started'), output('first\n')] });
    const first = await shutdown();
    const record = readSession(ref, env);
    const journal = openObservedSession(home, task, 'codex', 'thread', 'Fixture');
    assert.ok(
      !first.ok &&
        first.note.includes(
          'active command outcomes were not confirmed before the Stop deadline; no interrupt issued',
        ) &&
        pidAlive(holder.pid) &&
        pidAlive(record.appPid) &&
        existsSync(record.rpcSocket) &&
        [...journal.history()].some((event) => event.params?.delta === 'first\n') &&
        !messages().some((event) => event.method === 'turn/interrupt'),
      JSON.stringify(first),
    );
    await control({ events: [output('last\n'), command('item/completed', 0)] });
    const retry = await shutdown();
    assert.ok(
      retry.ok &&
        retry.stopped &&
        [...journal.history()].some((event) => event.method === 'turn/completed' && event.params.id === 'A') &&
        readStopConfirmation(record.commandReceiptFile, record).ok,
      JSON.stringify(retry),
    );

    await finish();
  });

  test('observed-v1-claim-before-child', async (t) => {
    const { finish, control, start, messages, home, task } = await launchHolder(t, {
      expected: ['A', 'B'],
      observe: true,
      observationVersion: 1,
    });
    const turn = (method, id, threadId, status) => ({ method, params: { threadId, turn: { id, status } } });
    const wake = start('B');
    await waitForInput(messages, 'B');
    const wire = [
      turn('turn/started', 'B', 'thread', 'inProgress'),
      {
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: 'B',
          item: {
            type: 'subAgentActivity',
            id: 'claim',
            kind: 'started',
            agentThreadId: 'child',
            agentPath: '/root/child',
          },
        },
      },
      turn('turn/started', 'C', 'child', 'inProgress'),
      {
        method: 'item/completed',
        params: {
          threadId: 'child',
          turnId: 'C',
          item: { type: 'agentMessage', id: 'answer', text: 'child answer' },
        },
      },
      turn('turn/completed', 'C', 'child', 'completed'),
    ];
    await control({ events: wire, release: ['B'] });
    await wake;
    const records = [...openObservedSession(home, task, 'codex', 'thread', 'Fixture').history()].slice(1);
    assert.deepEqual(
      records.map(({ method, params }) => [method, params]),
      wire.map(({ method, params }) => [method, params]),
      JSON.stringify(records),
    );

    await finish();
  });

  test('observed-v1-accepted-steer', async (t) => {
    const { finish, control, start, messages, home, task } = await launchHolder(t, {
      expected: ['A'],
      observe: true,
      observationVersion: 1,
    });
    const wake = start('Follow-up accepted into A');
    await waitForInput(messages, 'Follow-up accepted into A');
    await control({ release: ['Follow-up accepted into A'], acceptAs: { 'Follow-up accepted into A': 'A' } });
    await wake;
    const records = [...openObservedSession(home, task, 'codex', 'thread', 'Fixture').history()];
    assert.equal(
      records.filter(
        (event) => event.type === 'codex/steer' && event.turnId === 'A' && event.text === 'Follow-up accepted into A',
      ).length,
      1,
      JSON.stringify(records),
    );

    await finish();
  });

  test('observed-v1-steer-before-native-start', async (t) => {
    const { finish, control, start, rpc, messages, home, task } = await launchHolder(t, {
      expected: ['A', 'B'],
      observe: true,
      observationVersion: 1,
    });
    const wake = start('open B');
    await waitForInput(messages, 'open B');
    await control({ release: ['open B'], acceptAs: { 'open B': 'B' } });
    await wake;
    const journal = openObservedSession(home, task, 'codex', 'thread', 'Fixture');
    await rpc('turn/steer', {
      threadId: 'thread',
      expectedTurnId: 'B',
      input: [{ type: 'text', text: 'Steer after acceptance' }],
    });
    assert.ok(
      ![...journal.history()].some((event) => event.type === 'codex/steer' && event.turnId === 'B'),
      'v1 leaves a steer unpublished until the accepted turn starts',
    );
    await control({
      events: [
        {
          method: 'turn/started',
          params: { threadId: 'thread', turn: { id: 'B', status: 'inProgress' } },
        },
      ],
    });
    const tail = [...journal.history()].slice(-2);
    assert.ok(
      tail[0]?.method === 'turn/started' &&
        tail[0].params.turn.id === 'B' &&
        tail[0].assignment === 'open B' &&
        tail[1]?.type === 'codex/steer' &&
        tail[1].turnId === 'B' &&
        tail[1].text === 'Steer after acceptance',
      JSON.stringify(tail),
    );

    await finish();
  });

  test('observed-injected-opening', async (t) => {
    const { finish, control, messages, home, task } = await launchHolder(t, {
      expected: ['A'],
      observe: true,
      observedOriginalAssignment: true,
    });
    await control({});
    const injected = messages().find((event) => event.method === 'thread/inject_items')?.params.items[0].content[0]
      .text;
    const records = [...openObservedSession(home, task, 'codex', 'thread', 'Fixture').history()];
    const opened = records.find((event) => event.type === 'codex/turn/response' && event.turn?.id === 'A');
    assert.ok(injected === 'Original assignment' && opened?.assignment === injected, JSON.stringify(opened));

    await finish();
  });

  for (const [nestedThreadId, observationVersion] of [
    ['thread', 1],
    ['thread', 2],
    ['descendant', 2],
  ]) {
    test(`observed-nested-v${observationVersion}-${nestedThreadId}`, async (t) => {
      const { finish, start, control, messages, home, task } = await launchHolder(t, {
        expected: ['A', 'B'],
        observe: true,
        observationVersion,
      });
      const turn = (method, id, threadId, status) => ({ method, params: { threadId, turn: { id, status } } });
      const accepted = start('B');
      await waitForInput(messages, 'B');
      const journal = openObservedSession(home, task, 'codex', 'thread', 'Fixture');
      await control({
        events: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread',
              turnId: 'A',
              item: { type: 'agentMessage', id: 'ongoing', text: 'still working' },
            },
          },
        ],
      });
      assert.ok(
        [...journal.history()].some((event) => event.params?.item?.id === 'ongoing'),
        'holder saves an ongoing turn notification before a pending wake replies',
      );
      await control({
        events: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread',
              turnId: 'A',
              item: {
                type: 'subAgentActivity',
                id: 'spawn',
                kind: 'started',
                agentThreadId: 'descendant',
                agentPath: '/root/demo',
              },
            },
          },
          turn('turn/started', 'foreign', 'unrelated', 'inProgress'),
          turn('turn/started', 'child-turn', nestedThreadId, 'inProgress'),
          turn('turn/completed', 'child-turn', nestedThreadId, 'completed'),
          turn('turn/started', 'B', 'thread', 'inProgress'),
        ],
        release: ['B'],
      });
      await accepted;
      const records = [...journal.history()];
      const relevant = records.filter((event) =>
        ['spawn', 'child-turn', 'B', 'foreign'].includes(
          event.params?.item?.id ?? event.params?.turn?.id ?? event.turn?.id,
        ),
      );
      assert.deepEqual(
        relevant.map((event) => [event.method ?? event.type, event.params?.threadId ?? null, event.assignment ?? null]),
        [
          ['item/completed', 'thread', null],
          ['turn/started', nestedThreadId, null],
          ['turn/completed', nestedThreadId, null],
          ['turn/started', 'thread', observationVersion === 1 ? 'B' : null],
          ...(observationVersion === 2 ? [['codex/turn/response', null, 'B']] : []),
        ],
        JSON.stringify(relevant),
      );
      if (observationVersion === 2) {
        const reply = relevant.at(-1);
        assert.ok(reply?.threadId === 'thread' && reply?.requestId?.startsWith('launch-'), JSON.stringify(reply));
      }

      await finish();
    });
  }
}
test('self-stop-e2e', async (t) => {
  const { finish, control, messages, ref, env, task, home, dir, holder, exited, shutdown } = await launchHolder(t, {
    expected: ['A'],
    selfStop: true,
  });
  for (const requesterThreadId of process.argv.includes('--baseline') ? [] : [undefined, 'foreign-thread']) {
    const refused = await holderAsk(
      ref,
      'shutdown',
      { launchId: 'launch-self-stop-e2e', deferSelf: true, requesterThreadId },
      env,
    );
    assert.ok(
      !refused.ok && !refused.stopped && !(await holderAsk(ref, 'status', {}, env)).stopping,
      JSON.stringify(refused),
    );
  }
  const service = await taskServiceFixture({
    workspace: dir,
    home,
    task,
    socketDirectory: makeSockDir('a2s-').dir,
    env: { ...env, PROMPTOBUS_SERVICE_IDLE_MS: '60000' },
  });
  t.after(() => service.close());
  Object.assign(env, service.env);
  const run = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve('bin/promptobus.js'), ...args], {
        cwd: dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (data) => {
        out += data;
      });
      child.stderr.on('data', (data) => {
        out += data;
      });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, out }));
    });
  const demand = await run(['warden', '--task', task]);
  const watching = await waitFor(
    async () => (await service.status()).warden?.tasks.some((row) => row.task === task && row.state === 'running'),
    { timeoutMs: 5000 },
  );
  assert.ok(demand.code === 0 && watching, JSON.stringify(demand));
  const gate = path.join(dir, 'start-stop');
  const cli = spawn(
    '/bin/sh',
    [
      '-c',
      'while [ ! -f "$1" ]; do sleep 0.01; done; shift; exec "$@"',
      'self-stop-fixture',
      gate,
      process.execPath,
      path.resolve('bin/promptobus.js'),
      'stop',
      'orchestrator',
      '--task',
      task,
    ],
    { cwd: dir, env: { ...env, CODEX_THREAD_ID: 'thread' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const other = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const otherClosed = new Promise((resolve) => other.once('close', (code, signal) => resolve({ code, signal })));
  let stdout = '',
    stderr = '';
  cli.stdout.on('data', (data) => {
    stdout += data;
  });
  cli.stderr.on('data', (data) => {
    stderr += data;
  });
  const closed = new Promise((resolve) => cli.once('close', (code, signal) => resolve({ code, signal })));
  const event = (id, method, exitCode = null) => ({
    method,
    params: {
      threadId: 'thread',
      turnId: 'A',
      item: {
        type: 'commandExecution',
        id,
        command: id === 'self' ? 'promptobus stop orchestrator' : 'independent command',
        cwd: dir,
        processId: String(id === 'self' ? cli.pid : other.pid),
        status: method === 'item/started' ? 'inProgress' : 'completed',
        exitCode,
      },
    },
  });
  try {
    await control({ events: [event('self', 'item/started'), event('other', 'item/started')] });
    writeFileSync(gate, 'go');
    const outcome = await bounded('self-Stop CLI reply', closed, 6200);
    if (outcome.code !== 0 && process.argv.includes('--baseline')) await shutdown();
    assert.ok(
      outcome.code === 0 &&
        outcome.signal === null &&
        /completion is pending/.test(stdout) &&
        !/session of participant orchestrator closed/.test(stdout),
      JSON.stringify({ outcome, stdout, stderr }),
    );
    await control({ events: [event('self', 'item/completed', outcome.code)] });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(
      !messages().some((m) => m.method === 'turn/interrupt'),
      'self-Stop leaves independent command blocking interruption',
    );
    other.stdin.end();
    const otherOutcome = await bounded('independent command exit', otherClosed, 5000);
    assert.ok(otherOutcome.code === 0 && otherOutcome.signal === null, JSON.stringify(otherOutcome));
    await control({ events: [event('other', 'item/completed', otherOutcome.code)] });
    await bounded('self-Stop holder exit', exited, 12000);
    const gone = await waitFor(() => !existsSync(sessionFile(ref, env)), { timeoutMs: 3000 });
    const participant = participantOf(readTask(home, task), 'orchestrator');
    assert.ok(
      gone && !!participant.metadata.nativeStop,
      'self-Stop finalizer retains proof and removes the exact record after holder exit',
    );
    const rows = readFileSync(participant.metadata.nativeStop.receiptFile, 'utf8').trim().split('\n').map(JSON.parse);
    const confirmed = rows.find((row) => row.kind === 'stop/confirmed');
    const completedAt = rows.findIndex((row) => row.kind === 'item/completed' && row.itemId === 'other');
    assert.ok(
      confirmed?.appClose?.code === 0 &&
        confirmed.commands.find((item) => item.itemId === 'self')?.exitCode === outcome.code &&
        confirmed.commands.find((item) => item.itemId === 'other')?.exitCode === otherOutcome.code &&
        completedAt >= 0 &&
        completedAt < rows.indexOf(confirmed),
      JSON.stringify(confirmed),
    );
    const beforeClose = await service.status();
    const refused = await run(['service', 'stop', '--json']);
    assert.ok(
      beforeClose.clients === 0 &&
        beforeClose.warden.tasks.some((row) => row.task === task) &&
        readTask(home, task).status === 'active' &&
        refused.code === 1 &&
        /clients: 0, activeWork: true/.test(refused.out),
      JSON.stringify({ beforeClose, refused }),
    );
    const closedTask = await run(['service', 'close-task', '--task', task, '--json']);
    assert.ok(
      closedTask.code === 0 &&
        readTask(home, task).status === 'done' &&
        !!participantOf(readTask(home, task), 'orchestrator').metadata.nativeStop,
      JSON.stringify(closedTask),
    );
    const stopped = await run(['service', 'stop', '--json']);
    const final = await service.status();
    assert.ok(stopped.code === 0 && final.running === false, JSON.stringify({ stopped, final }));
    console.log(
      '  · self-Stop lifetime proof:',
      JSON.stringify({
        sha256: participant.metadata.nativeStop?.sha256,
        terminalCommands: confirmed?.commands.length,
        appClose: confirmed?.appClose,
        holderAbsent: !pidAlive(holder.pid),
        appAbsent: !pidAlive(participant.metadata.nativeStop?.appPid),
        closeTask: closedTask,
        serviceStop: stopped,
      }),
    );
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
    if (other.exitCode === null && other.signalCode === null) other.kill('SIGKILL');
    await bounded('self-Stop child teardown', Promise.all([closed, otherClosed]), 5000);
  }

  await finish();
});

if (!selfOnly) {
  const rawTool = (item) => ({
    method: 'rawResponseItem/completed',
    params: { threadId: 'thread', turnId: 'A', item },
  });
  test('raw-resume-refused', async (t) => {
    await launchHolder(t, { rawTools: true, rawResume: true });
  });
  const rawCall = {
    type: 'function_call',
    call_id: 'cmd-1',
    name: 'exec_command',
    arguments: JSON.stringify({ cmd: 'fixture-command', workdir: root }),
  };
  const rawResult = {
    type: 'function_call_output',
    call_id: 'cmd-1',
    output: 'Chunk ID: fixture\nWall time: 1 seconds\nProcess exited with code 0\nOutput:\nACTUAL-SELECTED-TOOL-OUTPUT',
  };
  const unsupportedEnvelope = rawTool({
    type: 'custom_tool_call',
    name: 'functions.exec',
    call_id: 'unsupported-code',
    input: 'await Promise.all([tools.exec_command({cmd:"fixture-command"})]);',
  });
  const completedIdle = [
    { method: 'turn/completed', id: 'A' },
    { method: 'thread/status/changed', params: { threadId: 'thread', type: 'idle' } },
  ];
  for (const driver of [false, true])
    test(`failed-envelope-idle-${driver ? 'driver' : 'holder'}`, async (t) => {
      const { finish, control, status } = await launchHolder(t, {
        expected: [],
        rawTools: true,
        unresolved: true,
        failedCleanup: true,
        driver,
      });
      await control({
        events: [
          rawTool(rawCall),
          command('item/completed', 0),
          rawTool(rawResult),
          unsupportedEnvelope,
          ...completedIdle,
        ],
      });
      const observed = await status();
      assert.ok(
        observed.busy === false &&
          observed.activeTurns.length === 0 &&
          /outside the supported single literal call shape/.test(observed.commandReceiptError),
        JSON.stringify(observed),
      );

      const { ack, record, receipts, receiptFile, ref, env } = await finish();
      const cleanup = record?.failedStopCleanup;
      assert.ok(
        !ack.ok &&
          !ack.stopped &&
          !record?.stopConfirmed &&
          cleanup?.ref === ref &&
          cleanup?.launchId === record?.launchId &&
          cleanup?.threadId === record?.threadId &&
          cleanup?.holderPid === record?.holderPid &&
          cleanup?.appPid === record?.appPid &&
          cleanup?.receiptFile === receiptFile &&
          cleanup?.appClosed === true &&
          cleanup?.holderExitRequested === true &&
          cleanup?.appClose?.code === 0 &&
          cleanup?.appClose?.signal === null &&
          cleanup?.auditError === record?.stopError &&
          /outside the supported single literal call shape/.test(cleanup?.auditError) &&
          cleanup?.terminal?.lastTurn?.id === 'A' &&
          cleanup?.terminal?.lastTurn?.status === 'completed' &&
          cleanup?.terminal?.activeTurns?.length === 0 &&
          cleanup?.terminal?.commands?.[0]?.exitCode === 0 &&
          cleanup?.terminal?.rawTools?.pending?.length === 0 &&
          JSON.stringify(cleanup?.terminal?.rawTools?.refusedEnvelopes) ===
            JSON.stringify([{ threadId: 'thread', turnId: 'A', callId: 'unsupported-code' }]),
        JSON.stringify(record),
      );
      assert.ok(
        receipts.at(-1)?.kind === 'rawResponseItem/completed' &&
          !readStopConfirmation(receiptFile, record).ok &&
          !receipts.some((row) => row.kind === 'stop/confirmed'),
        JSON.stringify(receipts),
      );
      let refused = false;
      try {
        requireNativeTerminal(
          'fixture-home',
          { id: 'fixture-task' },
          {
            id: 'fixture-worker',
            sessionRef: ref,
            metadata: { nativeLaunchId: record?.launchId, sessionId: record?.threadId },
          },
          env,
        );
      } catch (error) {
        refused = /native work is active or unresolved/.test(error.message);
      }
      assert.ok(
        refused,
        'shutdown failed envelope: physical resource closure does not authorize native terminal acceptance',
      );
    });
  for (const identity of [
    'missing-call',
    'blank-call',
    'unknown-turn',
    'missing-turn',
    'unknown-turn-missing-call',
    'duplicate-call',
    'existing-call',
  ]) {
    test(`failed-envelope-identity-${identity}`, async (t) => {
      const { finish, control, status } = await launchHolder(t, {
        expected: [],
        rawTools: true,
        unresolved: true,
        budget: 250,
      });
      const envelope = structuredClone(unsupportedEnvelope);
      if (identity.includes('missing-call')) delete envelope.params.item.call_id;
      if (identity === 'blank-call') envelope.params.item.call_id = ' ';
      if (identity.includes('unknown-turn')) envelope.params.turnId = 'unknown-B';
      if (identity === 'missing-turn') delete envelope.params.turnId;
      if (identity === 'existing-call') envelope.params.item.call_id = rawCall.call_id;
      const prior =
        identity === 'existing-call' ? [rawTool(rawCall), command('item/completed', 0), rawTool(rawResult)] : [];
      await control({
        events: [...prior, ...completedIdle, envelope, ...(identity === 'duplicate-call' ? [envelope] : [])],
      });
      const observed = await status();
      assert.ok(
        observed.busy === false &&
          observed.activeTurns.length === 0 &&
          observed.commandReceiptError ===
            'original code-mode envelope is outside the supported single literal call shape',
        JSON.stringify(observed),
      );

      const { ack, record, receipts } = await finish();
      assert.ok(
        !ack.ok &&
          !ack.stopped &&
          !ack.appClosed &&
          !record.failedStopCleanup &&
          !receipts.some((row) => row.kind === 'stop/confirmed'),
        JSON.stringify(record),
      );
    });
  }
  for (const mode of [
    'active',
    'pending-command',
    'pending-raw',
    'unknown-exit',
    'unknown-turn',
    'missing-idle',
    'pending-request',
    'inflight-rpc',
    'inflight-turn',
    'later-malformed-command',
    'later-malformed-turn',
    'later-output',
    'later-broken-stream',
  ]) {
    test(`failed-envelope-${mode}`, async (t) => {
      const { finish, control, rpc, start, messages } = await launchHolder(t, {
        expected: [],
        rawTools: true,
        unresolved: true,
        budget: 250,
      });
      if (mode === 'inflight-turn') {
        void start('B', 500).catch(() => {});
        await waitForInput(messages, 'B', 1000);
      }
      if (mode === 'inflight-rpc') {
        void rpc('fixture/hang', {}, 500).catch(() => {});
        assert.ok(
          await waitFor(() => messages().some((m) => m.method === 'fixture/hang'), { timeoutMs: 1000, stepMs: 10 }),
        );
      }
      const events =
        mode === 'pending-command'
          ? [command('item/started')]
          : mode === 'unknown-exit'
            ? [command('item/completed', null)]
            : mode === 'pending-raw'
              ? [rawTool(rawCall)]
              : mode === 'later-output'
                ? [rawTool(rawCall), command('item/completed', 0), rawTool(rawResult)]
                : [];
      events.push(unsupportedEnvelope);
      if (mode === 'later-malformed-command') {
        const malformed = command('item/started');
        malformed.params.item.id = null;
        events.push(malformed);
      }
      if (mode === 'later-malformed-turn') events.push({ method: 'turn/completed', status: 'inProgress', id: 'A' });
      if (mode === 'later-output') events.push(output('unexpected trailing output'));
      if (mode !== 'active') events.push(...(mode === 'missing-idle' ? completedIdle.slice(0, 1) : completedIdle));
      if (mode === 'unknown-turn') events.push({ method: 'turn/completed', id: 'A', status: 'inProgress' });
      await control({
        events,
        ...(mode === 'later-broken-stream' ? { endOutput: true, partial: '{"unfinished":' } : {}),
        ...(mode === 'pending-request'
          ? {
              requests: [
                {
                  id: 'approval-1',
                  method: 'item/commandExecution/requestApproval',
                  params: { threadId: 'thread', turnId: 'A' },
                },
              ],
            }
          : {}),
      });
      if (mode === 'later-broken-stream') await assert.rejects(rpc('fixture/hang', {}), /stream is closed/);

      const { ack, record, receipts } = await finish();
      assert.ok(
        !ack.ok &&
          !ack.stopped &&
          !record.failedStopCleanup?.appClosed &&
          !receipts.some((row) => row.kind === 'stop/confirmed'),
        `shutdown failed envelope ${mode}: unsafe lifecycle cannot release resources or synthesize Stop`,
      );
    });
  }
  for (const phase of ['requested', 'closed'])
    test(`failed-envelope-fsync-${phase}`, async (t) => {
      const { finish, control, shutdown, env } = await launchHolder(t, {
        expected: [],
        rawTools: true,
        unresolved: true,
        budget: 500,
        failRecordFsync: phase,
      });
      await control({ events: [unsupportedEnvelope, ...completedIdle] });
      await shutdown();
      rmSync(env.FIXTURE_FSYNC_SWITCH);
      const repeated = await shutdown();
      assert.ok(
        !repeated.ok && !repeated.stopped && !repeated.holderExitRequested,
        `shutdown failed envelope ${phase}: observed persistence failure permanently disables cleanup`,
      );

      const { ack, record } = await finish();
      assert.ok(
        !ack.ok &&
          !ack.stopped &&
          record.stopConfirmed === false &&
          record.failedStopCleanup?.appClosed === (phase === 'closed'),
        JSON.stringify(record),
      );
    });
  test('failed-stream-idle', async (t) => {
    const { finish, control, status } = await launchHolder(t, {
      expected: [],
      rawTools: true,
      unresolved: true,
      budget: 250,
    });
    await control({ events: completedIdle, endOutput: true, partial: '{"unfinished":' });
    assert.ok(await waitFor(async () => (await status()).commandReceiptError, { timeoutMs: 1000, stepMs: 10 }));

    const { record } = await finish();
    assert.ok(
      !record.failedStopCleanup,
      'shutdown failed stream: idle state cannot widen the envelope-only cleanup exception',
    );
  });
  test('raw-output-before-interrupt', async (t) => {
    const { finish, control, shutdown, messages, status } = await launchHolder(t, { expected: ['A'], rawTools: true });
    await control({ events: [rawTool(rawCall), command('item/started')] });
    let returned = false;
    const stopped = shutdown().then((value) => {
      returned = true;
      return value;
    });
    await control({ events: [command('item/completed', 0)] });
    await waitForStop(status);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(
      !returned && !messages().some((m) => m.method === 'turn/interrupt'),
      'shutdown original tool: command terminal alone cannot interrupt before original output',
    );
    await control({
      events: [
        rawTool({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'UNRETAINED-REASONING' }] }),
        rawTool(rawResult),
      ],
    });
    await stopped;

    const { receipts, receiptFile } = await finish();
    const selected = receipts.filter((r) => r.kind === 'rawResponseItem/completed');
    assert.ok(
      selected.length === 2 &&
        selected[1].notification.params.item.output === rawResult.output &&
        selected[1].sequence < receipts.find((r) => r.kind === 'stop/interrupt')?.sequence,
      JSON.stringify(selected),
    );
    assert.ok(
      !readFileSync(receiptFile, 'utf8').includes('UNRETAINED-REASONING'),
      'shutdown original tool: reasoning is filtered before durable payload storage',
    );
  });
  test('raw-output-missing', async (t) => {
    const { finish, control } = await launchHolder(t, { expected: [], rawTools: true, budget: 250, unresolved: true });
    await control({ events: [command('item/started'), command('item/completed', 0)] });

    const { ack, receipts } = await finish();
    assert.ok(
      !ack.stopped && /original|tool receipt/.test(ack.note) && !receipts.some((r) => r.kind === 'stop/confirmed'),
      JSON.stringify(ack),
    );
  });
  test('raw-missing-second-invocation', async (t) => {
    const { finish, control } = await launchHolder(t, { expected: [], rawTools: true, budget: 250, unresolved: true });
    const second = command('item/completed', 0);
    second.params.item = { ...second.params.item, id: 'cmd-2', command: 'missing-fixture' };
    await control({
      events: [rawTool(rawCall), rawTool(rawResult), command('item/started'), command('item/completed', 0), second],
    });

    const { ack, receipts } = await finish();
    assert.ok(
      !ack.stopped && /original/.test(ack.note) && !receipts.some((r) => r.kind === 'stop/confirmed'),
      JSON.stringify(ack),
    );
  });

  test('active-command-timeout', async (t) => {
    const { finish, control } = await launchHolder(t, { expected: [], budget: 250, unresolved: true });
    await control({ events: [command('item/started')] });

    const { ack, receipts } = await finish();
    assert.ok(
      /active command outcomes/.test(ack.note) && !receipts.some((r) => r.kind === 'stop/confirmed'),
      'shutdown command timeout: retained command is not killed to fabricate success',
    );
  });

  for (const exit of [null, -1])
    test(`unknown-command-exit-${exit}`, async (t) => {
      const { finish, control, rpc } = await launchHolder(t, { expected: [], budget: 250, unresolved: true });
      await control({
        events: [command('item/started'), command('item/completed', exit), { method: 'turn/completed', id: 'A' }],
      });
      await rpc('thread/backgroundTerminals/terminate', { threadId: 'thread', processId: 'process-1' });
      await rpc('thread/backgroundTerminals/list', { threadId: 'thread' });

      const { ack, receipts } = await finish();
      assert.ok(
        !ack.stopped && !receipts.some((r) => r.kind === 'stop/confirmed'),
        `shutdown unknown ${exit}: terminal API ACK and empty list do not supply an exit`,
      );
    });

  test('receipt-write-error', async (t) => {
    const { finish, status, control } = await launchHolder(t, { expected: [], budget: 250, unresolved: true });
    const file = (await status()).commandReceiptFile;
    rmSync(file);
    mkdirSync(file);
    await control({ events: [command('item/started')] });

    const { ack, record } = await finish({ receiptWriteFailed: true });
    assert.ok(/receipt.*failed/.test(ack.note) && !!record.stopError, JSON.stringify(ack));
  });

  test('broken-output-stream', async (t) => {
    const { finish, control, status } = await launchHolder(t, { expected: [], budget: 250, unresolved: true });
    await control({ endOutput: true, partial: '{"unfinished":' });
    assert.ok(await waitFor(async () => (await status()).commandReceiptError, { timeoutMs: 3000, stepMs: 10 }));

    await finish();
  });

  test('repeated-unresolved-stop', async (t) => {
    const { finish, control, shutdown, messages, start } = await launchHolder(t, {
      expected: ['A'],
      budget: 250,
      unresolved: true,
    });
    await control({ interrupt: 'error' });
    const first = await shutdown();
    const second = await shutdown();
    const refusal = await start('after-stop').catch((error) => error.message);
    assert.ok(
      !first.ok && !second.ok && messages().filter((m) => m.method === 'turn/interrupt').length === 1,
      'shutdown repeat: unresolved Stop retains failure without resending consumed interrupt',
    );
    assert.ok(
      /stopping/.test(refusal) && !messages().some((m) => m.params?.input?.[0]?.text === 'after-stop'),
      refusal,
    );

    await finish();
  });

  test('stale-launch-no-shutdown', async (t) => {
    const { finish, ref, env, holder, control } = await launchHolder(t, { expected: [] });
    const answer = await holderAsk(ref, 'shutdown', { launchId: 'foreign-launch' }, env);
    assert.ok(!answer.ok && pidAlive(holder.pid) && !answer.attempted, JSON.stringify(answer));
    await control({ events: [{ method: 'turn/completed', id: 'A' }] });

    await finish();
  });

  test('driver-idle-terminal-retirement', async (t) => {
    const { finish, control } = await launchHolder(t, { expected: [], driver: true });
    await control({ events: [{ method: 'turn/completed', id: 'A' }] });

    await finish();
  });

  test('concurrent-stop', async (t) => {
    const { finish, control, shutdown, messages } = await launchHolder(t, { expected: ['A'] });
    await control({ interrupt: 'ack' });
    const first = shutdown();
    const second = shutdown();
    assert.ok(
      await waitFor(() => messages().some((m) => m.method === 'turn/interrupt'), { timeoutMs: 3000, stepMs: 10 }),
      'interrupt dispatched',
    );
    await control({ events: [{ method: 'turn/completed', id: 'A' }] });
    const replies = await Promise.all([first, second]);
    assert.ok(
      replies.every((r) => r.ok && r.stopped),
      'shutdown concurrent: both callers share the same successful finalization',
    );

    const { receipts } = await finish();
    assert.ok(
      receipts.filter((r) => r.kind === 'stop/requested').length === 1 &&
        receipts.filter((r) => r.kind === 'stop/confirmed').length === 1,
      'shutdown concurrent: one interrupt and one durable confirmation',
    );
  });

  test('receipt-refusal-before-first-turn', async (t) => {
    await launchHolder(t, { receiptBlocked: true });
  });
}
