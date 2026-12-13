import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createStandaloneHost } from '../dist/host-index.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { codexDriver, participantCodexHome } from '../lib/driver-codex.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import {
  readSession as readCodex,
  reapHolder as reapCodex,
  sessionFile as codexFile,
  writeSession as writeCodex,
} from '../lib/codex-session.js';
import { readSession as readCursor, readTmuxSessions, sessionFile as cursorFile } from '../lib/cursor-persist.js';
import { reapHolder as reapOpenCode } from '../lib/opencode-session.js';
import { processState, requireProcess } from '../lib/service-state.js';
import { revokeFailedManagedLaunch } from '../lib/service-launch.js';
import {
  createTask,
  participantOf,
  participantRecord,
  participantSessionPath,
  readTask,
  senderFor,
  taskFile,
  upsertParticipant,
} from '../lib/store.js';
import { installHarness as installCodex } from './harness-codex.mjs';
import { installHarness as installCursor, planParticipant } from './harness-cursor.mjs';
import { makeSandbox, makeSockDir, stubCommand, writeHostConfig } from './sandbox.mjs';

const root = realpathSync(makeSandbox('promptobus-managed-native-cleanup-'));
writeHostConfig(root, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
const host = createStandaloneHost({ cwd: root }),
  home = host.promptobusHome();
const task = 'native-cleanup-t20261101-120000',
  bin = path.join(root, 'bin');
createTask(home, { id: task, title: 'actual managed native failure cleanup' });
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(root, 'opencode-registry');
const reserve = (driver, ref, launchId) => {
  const address = `worker:${ref}`;
  upsertParticipant(
    home,
    task,
    participantRecord(address, {
      harness: driver.id,
      mode: 'managed',
      sessionRef: ref,
      ...(driver.id === 'codex' ? { nativeLaunchId: launchId } : {}),
    }),
  );
  return {
    tool: {
      bin: driver.id === 'opencode' ? 'node' : process.execPath,
      version: driver.id === 'claude' ? '2.1.295' : undefined,
    },
    host,
    home,
    task,
    address,
    ref,
    role: 'worker',
    cwd: root,
    env: process.env,
    persist: () => {},
  };
};
async function driverAndCaller(driver, plan, runtime) {
  let driverError, callerError;
  try {
    await driver.spawn(plan, runtime);
  } catch (error) {
    driverError = error;
  }
  try {
    await revokeFailedManagedLaunch(plan, driverError);
  } catch (error) {
    callerError = error;
  }
  return { driverError, callerError };
}

// Real shared liftoff undo reads the journal; a broken journal must not replace beforeStart's error.

await test('Claude undo preserves the original beforeStart failure', async () => {
  const ref = 'claude-undo',
    launchId = 'claude-undo-launch',
    runtime = reserve(claudeDriver, ref, launchId);
  const nativeStore = path.join(root, 'claude-native');
  mkdirSync(nativeStore);
  runtime.env = { ...process.env, CLAUDE_CONFIG_DIR: nativeStore };
  const record = participantSessionPath(home, task, runtime.address),
    journal = taskFile(home, task);
  const before = readFileSync(journal),
    original = new Error('Claude native registration refused before start');
  let revokes = 0;
  const plan = {
    argv: [],
    files: [],
    prelaunchBinding: { sessionId: '12345678-1234-4123-8123-123456789abc', sessionRecord: record },
    service: {
      launchId,
      beforeStart: async () => {
        writeFileSync(journal, '{broken-task');
        throw original;
      },
      realize: async () => {},
      revoke: async () => {
        revokes += 1;
      },
    },
  };
  try {
    const { driverError, callerError } = await driverAndCaller(claudeDriver, plan, runtime);
    assert.ok(
      driverError instanceof AggregateError &&
        driverError.errors[0] === original &&
        driverError.cause === original &&
        driverError.errors[1] instanceof Error &&
        callerError === driverError &&
        revokes === 1 &&
        driverError.message.includes(original.message) &&
        driverError.message.includes(record),
      String(
        driverError?.stack ??
          'actual Claude liftoff preserves beforeStart and real journal undo failures through its caller',
      ),
    );
    const retained = JSON.parse(readFileSync(record, 'utf8'));
    assert.ok(
      retained.ref === ref &&
        retained.launchId === launchId &&
        retained.home === home &&
        retained.task === task &&
        retained.address === runtime.address &&
        retained.nativeCommand.nativeStore === nativeStore &&
        driverError.message.includes('state is unknown'),
      'failed shared Claude undo retains the exact native record and launch references',
    );
  } finally {
    writeFileSync(journal, before);
  }
});

// The real Codex driver reaches bind/realize, then a shutdown reply without holder exit is insufficient.

await test('Codex keeps the home until shutdown and holder exit agree', async () => {
  const harness = await installCodex({ binDir: bin });
  const owner = path.join(root, 'auth-owner');
  mkdirSync(owner);
  writeFileSync(path.join(owner, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture"}');
  const ref = 'codex-unconfirmed-exit',
    launchId = 'codex-unconfirmed-launch',
    runtime = reserve(codexDriver, ref, launchId);
  runtime.env = { ...process.env, PROMPTOBUS_CODEX_OWNER_HOME: owner };
  runtime.tool.bin = path.join(bin, 'codex');
  const file = codexFile(ref, runtime.env),
    codexHome = participantCodexHome({ task, address: runtime.address }, runtime.env);
  const socketHome = makeSockDir('pb-native-cleanup-').dir;
  const socket = path.join(socketHome, 'shutdown.sock'),
    original = new Error('actual Codex realization refused');
  let nativeRecord,
    revokes = 0,
    shutdownRequest,
    acceptShutdown = true;
  const server = createServer((client) =>
    client.once('data', (data) => {
      shutdownRequest = JSON.parse(String(data));
      client.end(
        `${JSON.stringify({ ok: acceptShutdown, stopped: acceptShutdown, note: 'fixture native shutdown declined' })}\n`,
      );
    }),
  );
  await new Promise((resolve) => server.listen(socket, resolve));
  const plan = {
    argv: [],
    files: [],
    cwd: root,
    prompt: 'fixture',
    settings: {},
    trustProject: false,
    codexHome,
    mcpConfig: { mcpServers: {} },
    prelaunchBinding: { sessionRecord: file },
    service: {
      launchId,
      beforeStart: async () => {},
      realize: async () => {
        nativeRecord = readCodex(ref, runtime.env);
        writeCodex({ ...nativeRecord, holderPid: process.pid, rpcSocket: socket }, runtime.env);
        throw original;
      },
      revoke: async () => {
        revokes += 1;
      },
    },
  };
  try {
    const { driverError, callerError } = await driverAndCaller(codexDriver, plan, runtime);
    assert.ok(
      driverError instanceof AggregateError &&
        driverError.errors[0] === original &&
        driverError.cause === original &&
        driverError.errors[1].message.includes('did not confirm exit') &&
        callerError === driverError &&
        revokes === 1 &&
        existsSync(file) &&
        existsSync(codexHome) &&
        readCodex(ref, runtime.env).threadId === nativeRecord.threadId,
      String(
        driverError?.stack ??
          'actual Codex driver retains record and home when shutdown answered but waitStopped returned false',
      ),
    );
    assert.ok(
      shutdownRequest?.launchId === launchId && !readCodex(ref, runtime.env).stopConfirmed,
      'Codex cleanup asks the captured launch generation without inventing native Stop evidence',
    );
    acceptShutdown = false;
    let declined;
    try {
      await reapCodex(ref, runtime.env);
    } catch (error) {
      declined = error;
    }
    assert.ok(declined?.message.includes('fixture native shutdown declined') && existsSync(file), declined?.message);
  } finally {
    if (nativeRecord) {
      writeCodex(nativeRecord, runtime.env);
      await reapCodex(ref, runtime.env);
    }
    await new Promise((resolve) => server.close(resolve));
    rmSync(socketHome, { recursive: true, force: true });
    harness.restore();
  }
});

// Unknown native creation retains its owned process and records without native cleanup.

await test('OpenCode keeps unknown creation recoverable', async () => {
  const ref = 'opencode-unconfirmed-exit',
    launchId = 'opencode-unconfirmed-launch',
    runtime = reserve(opencodeDriver, ref, launchId);
  const file = participantSessionPath(home, task, runtime.address),
    original = new Error('actual OpenCode session create refused');
  const fetch0 = globalThis.fetch,
    kill0 = process.kill;
  let owned,
    revokes = 0,
    signals = [],
    deletes = 0;
  writeFileSync(
    path.join(root, 'serve'),
    `const{writeFileSync}=require('node:fs');
writeFileSync(process.env.OPENCODE_DB,'SQLite format 3\\0',{mode:0o600});
console.log('server listening on http://127.0.0.1:32124');setInterval(()=>{},1000);`,
  );
  globalThis.fetch = async (_url, options) => {
    owned = JSON.parse(readFileSync(file, 'utf8'));
    if (options.method === 'POST') throw original;
    if (options.method === 'DELETE') deletes += 1;
    return new Response('[]', { status: 200 });
  };
  process.kill = (pid, signal) => {
    if (owned && Math.abs(pid) === owned.holderPid && signal !== 0) {
      signals.push(signal);
      return true;
    }
    return kill0(pid, signal);
  };
  const plan = {
    argv: ['serve', '--port', '0', '--hostname', '127.0.0.1'],
    files: [],
    cwd: root,
    env: { ...process.env, XDG_DATA_HOME: root, OPENCODE_DB: path.join(root, `${ref}.db`) },
    prompt: 'fixture',
    holder: { password: 'fixture' },
    permissionPollMs: 0,
    service: {
      launchId,
      beforeStart: async () => {},
      realize: async () => {},
      revoke: async () => {
        revokes += 1;
      },
    },
  };
  try {
    const { driverError, callerError } = await driverAndCaller(opencodeDriver, plan, runtime);
    assert.ok(
      driverError instanceof AggregateError &&
        driverError.errors[0] === original &&
        driverError.cause === original &&
        driverError.errors[1].message.includes('native creation/admission is unresolved') &&
        callerError === driverError &&
        revokes === 1 &&
        existsSync(file) &&
        processState(owned.holderProcess) === 'alive' &&
        JSON.parse(readFileSync(file, 'utf8')).holderPid === owned.holderPid,
      String(
        driverError?.stack ??
          'actual OpenCode driver preserves primary error and exact refs when native creation is unresolved',
      ),
    );
    assert.ok(
      !!owned.nativeCreationPending?.endpoint &&
        !owned.sessionId &&
        !!owned.holderProcess?.birth &&
        deletes === 0 &&
        signals.length === 0,
      'OpenCode unknown create retains its pending endpoint without API deletion or either owned signal stage',
    );
  } finally {
    process.kill = kill0;
    globalThis.fetch = fetch0;
    if (owned) await reapOpenCode(owned.holderPid, { identity: owned.holderProcess });
  }
});

await test('OpenCode cannot reap a malformed identity', async () => {
  const kill0 = process.kill;
  let signals = 0;
  process.kill = (pid, signal) => {
    if (Math.abs(pid) === process.pid && signal !== 0) {
      signals += 1;
      return true;
    }
    return kill0(pid, signal);
  };
  try {
    let malformed;
    try {
      await reapOpenCode(process.pid, {
        identity: { pid: process.pid, birth: 'different-owned-process-generation' },
        graceMs: 1,
        stepMs: 1,
      });
    } catch (error) {
      malformed = error;
    }
    assert.ok(
      malformed instanceof Error && signals === 0,
      'OpenCode cleanup refuses incomparable birth without signaling its live occupant',
    );
    const occupant = requireProcess();
    let priorBirth;
    if (occupant.birth.startsWith('v2:linux:'))
      priorBirth = occupant.birth.replace(/:(\d+)$/, (_, ticks) => `:${BigInt(ticks) > 0n ? BigInt(ticks) - 1n : 1n}`);
    else if (occupant.birth.startsWith('v2:darwin:utc-c:')) {
      const date = new Date(`${occupant.birth.slice('v2:darwin:utc-c:'.length)} GMT`);
      date.setUTCSeconds(date.getUTCSeconds() - 1);
      const [weekday, , month, year, time] = date.toUTCString().split(' ');
      priorBirth = `v2:darwin:utc-c:${weekday.slice(0, -1)} ${month} ${date.getUTCDate()} ${time} ${year}`;
    } else throw new Error('Owned cleanup fixture requires a comparable captured process birth');
    await reapOpenCode(process.pid, { identity: { ...occupant, birth: priorBirth }, graceMs: 1, stepMs: 1 });
    assert.ok(
      signals === 0 && processState(occupant) === 'alive',
      'OpenCode cleanup never signals a live PID reused by a different process generation',
    );
  } finally {
    process.kill = kill0;
  }
});

// A real Cursor fixture creates the native session; failed marks and revoke retain its actual identity.

await test('Cursor preserves actual native identity after failed publication', async (t) => {
  const harness = await installCursor({ binDir: bin });
  const ref = 'cursor-mark-error',
    launchId = 'cursor-mark-launch',
    runtime = reserve(cursorDriver, ref, launchId);
  runtime.tool.bin = path.join(bin, 'cursor-agent');
  const file = cursorFile(ref, process.env),
    cleanup = new Error('Cursor owned credential revoke refused');
  const hook = path.join(root, 'native-hook.mjs');
  const priorConfig = process.env.CURSOR_CONFIG_DIR;
  process.env.CURSOR_CONFIG_DIR = path.join(root, 'cursor-native');
  mkdirSync(process.env.CURSOR_CONFIG_DIR, { mode: 0o700 });
  symlinkSync(realpathSync(process.execPath), path.join(bin, 'node'));
  writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
  writeFileSync(
    path.join(bin, 'cursor-agent'),
    '#!/bin/bash\nSCRIPT_DIR="${0%/*}"\nNODE_BIN="$SCRIPT_DIR/node"\nexec -a "$0" "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n',
    { mode: 0o755 },
  );
  const existingId = randomUUID(),
    priorServer = process.env.CURSOR_AGENT_TMUX_SERVER_NAME;
  process.env.CURSOR_AGENT_TMUX_SERVER_NAME = 'foreign-fixture-server';
  writeFileSync(
    path.join(bin, 'index.js'),
    `import {agentMain} from ${JSON.stringify(path.join(import.meta.dirname, 'harness-cursor.mjs'))};
import {readFileSync} from 'node:fs';
const argv = process.argv.slice(2), assignment = argv.at(-1)?.match(/^Read the complete task instructions in (\\.cursor\\/promptobus-[a-f0-9-]+\\.md) before doing any work\\.$/);
const control = assignment ? readFileSync(assignment[1], 'utf8') : null;
if (assignment) process.stderr.write('fixture diagnostic before native receipt\\n');
if ((assignment || argv[1] === 'stop') && process.env.CURSOR_AGENT_TMUX_SERVER_NAME !== 'cursor-agent') throw new Error('Unexpected native tmux server');
if (control === 'foreign start receipt') {
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (line, ...rest) => write(line.replace(/^Started persistent session cursor-[a-z0-9-]+/, 'Started persistent session cursor-foreign'), ...rest);
}
if (argv[0] === 'persist' && control === 'existing chat ID') argv.splice(1, 0, '--resume', ${JSON.stringify(existingId)});
await agentMain(argv, { ...process.env, PROMPTOBUS_E2E_CURSOR_BUNDLED: ${JSON.stringify(harness.home)} });`,
  );
  writeFileSync(
    hook,
    `import {readFileSync,realpathSync} from 'node:fs';
import{bindManagedNativeStart}from${JSON.stringify(path.join(import.meta.dirname, '../lib/drivers.js'))};
import{recordVersion}from${JSON.stringify(path.join(import.meta.dirname, '../lib/service-state.js'))};
import{observeRootProcess,processExecutable,processParent,isSupportedPosixShell}from${JSON.stringify(path.join(import.meta.dirname, '../lib/root-process.js'))};
const event=JSON.parse(readFileSync(0,'utf8'));
if(event.hook_event_name==='sessionStart'){
 const file=process.env.PROMPTOBUS_CURSOR_SESSION,record=JSON.parse(readFileSync(file,'utf8'));
 const version=recordVersion(file),executable=record.nativeCommand.executable;
 let native=await observeRootProcess(process.ppid);
 if(native&&await isSupportedPosixShell(native)){const parent=await processParent(native.pid);native=parent?await observeRootProcess(parent):null;}
 if(!native||await processExecutable(native)!==executable.file)throw new Error('Owned Cursor hook has no matching native runtime');
 bindManagedNativeStart({harness:'cursor',home:record.home,task:record.task,address:record.address,ref:record.ref,
 record:file,launchId:record.launchId,nativeId:event.conversation_id,transcript:event.transcript_path,nativeProcessEvidence:{version,process:native,executable}});
}`,
  );
  const baselineSpawns = path.join(root, 'baseline-new-sessions');
  stubCommand(
    bin,
    'tmux',
    `import {tmuxMain} from ${JSON.stringify(path.join(import.meta.dirname, 'harness-cursor-tmux.mjs'))};
import {appendFileSync,closeSync,openSync,readFileSync} from 'node:fs';
const args=process.argv.slice(2),file=process.env.PB_FIXTURE_CURSOR_START;
if(file && args.includes('list-sessions') && args.includes('cursor-agent')){
  const read=()=>JSON.parse(readFileSync(file,'utf8')), pending=read().nativeCreationPending;
  if(pending){
    const {persistStartedName}=await import(${JSON.stringify(path.join(import.meta.dirname, '../lib/cursor-persist.js'))});
    const edge=Date.now()+7000;
    const fd=openSync(file+'.'+pending.nonce+'.stderr','r');
    let start,name;
    try {
      while(!(start=read().nativeStartEvidence) || !(name=persistStartedName(fd))){
        if(Date.now()>=edge) throw new Error('Missing native start or persist receipt before the negative control');
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    } finally {closeSync(fd);}
    const write=process.stdout.write.bind(process.stdout);
    process.stdout.write=(text,...rest)=>{
      const row=text.split('\\n').find(line=>line.split('|').includes(start.nativeId));
      appendFileSync(file+'.observations',JSON.stringify({name,id:start.nativeId,row})+'\\n');
      return write(text,...rest);
    };
  }
}
if(args.includes('new-session') && process.env.PB_FIXTURE_BASELINE_REFUSAL) appendFileSync(${JSON.stringify(baselineSpawns)},'new-session\\n');
if(args.includes('list-sessions')&&process.env.PB_FIXTURE_BASELINE_REFUSAL){console.error('fixture baseline refused');process.exitCode=1;}
else if(args.includes('set-option')&&args.includes('@promptobus_task')){console.error('fixture task mark refused');process.exitCode=1;}
else await tmuxMain(args,{...process.env,PROMPTOBUS_E2E_CURSOR:${JSON.stringify(harness.home)}});`,
  );
  planParticipant(harness.home, runtime.address, { turns: [{ hang: true }] });
  function prepare({ ref, role, address }, prompt, settings = {}) {
    return cursorDriver.prepare({
      ref,
      role,
      address,
      prompt,
      ...settings,
      model: cursorDriver.options.defaultModel,
      root,
      cwd: root,
      home,
      task,
      env: process.env,
      skillsRoot: null,
      mcp: { servers: {}, home, task, address },
      guardCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`,
    });
  }
  const plan = prepare({ ref, role: 'worker', address: runtime.address }, 'fixture');
  let revokes = 0,
    liveAtRevoke = false;
  plan.service = {
    launchId,
    beforeStart: async () => {},
    realize: async () => {},
    revoke: async () => {
      revokes += 1;
      const saved = readCursor(ref),
        observed = readTmuxSessions().sessions?.find((session) => session.chatId === saved.chatId);
      liveAtRevoke = !!observed;
      throw cleanup;
    },
  };
  for (const entry of plan.files) {
    mkdirSync(path.dirname(entry.path), { recursive: true });
    writeFileSync(entry.path, entry.text);
  }
  try {
    const { driverError, callerError } = await driverAndCaller(cursorDriver, plan, runtime),
      saved = readCursor(ref);
    const actual = readTmuxSessions().sessions?.find((session) => session.name === saved?.sessionName);
    assert.ok(
      liveAtRevoke &&
        !!actual &&
        saved.chatId === actual.chatId &&
        saved.panePid === actual.panePid &&
        saved.workspaceHash === actual.hash &&
        !!actual.hash &&
        saved.launchId === launchId &&
        revokes === 1 &&
        driverError instanceof AggregateError &&
        driverError.errors[1] === cleanup &&
        callerError === driverError &&
        driverError.errors[0].message.includes('fixture task mark refused') &&
        driverError.message.includes(file),
      String(
        driverError?.stack ??
          'actual Cursor mark refusal revokes before any native stop and retains discovered native references on revoke failure',
      ),
    );
    for (const [index, control] of ['foreign start receipt', 'existing chat ID', 'baseline refusal'].entries()) {
      await t.test(`Cursor rejects ${control}`, async () => {
        const other = `cursor-admission-control-${index}`,
          generation = `${other}-launch`;
        const context = { ...runtime, ref: other, role: 'reviewer', address: `reviewer:${other}` };
        upsertParticipant(
          home,
          task,
          participantRecord(context.address, {
            harness: 'cursor',
            mode: 'managed',
            sessionRef: other,
            reviewLaunchId: generation,
          }),
        );
        if (control === 'baseline refusal') context.env = { ...context.env, PB_FIXTURE_BASELINE_REFUSAL: '1' };
        else {
          // Wait for both real receipts before the first post-launch list. Repeat that observation once.
          context.env = { ...context.env, PB_FIXTURE_CURSOR_START: cursorFile(other) };
          context.awaitOptions = { tries: 2, delayMs: 200 };
        }
        const probe = prepare(context, control, { settingsPath: path.join(root, other + '.settings.json') });
        probe.service = {
          launchId: generation,
          beforeStart: async () => {},
          realize: async () => {
            throw new Error('unexpected admission');
          },
          revoke: async () => {},
        };
        for (const entry of probe.files) {
          mkdirSync(path.dirname(entry.path), { recursive: true });
          writeFileSync(entry.path, entry.text);
        }
        if (control === 'existing chat ID')
          mkdirSync(
            path.join(
              process.env.CURSOR_CONFIG_DIR,
              'chats',
              createHash('md5').update(realpathSync(probe.cwd)).digest('hex'),
              existingId,
            ),
            { recursive: true },
          );
        const fixturePane = () => {
          const start = readCursor(other)?.nativeStartEvidence;
          return start?.process && processState(start.process) === 'alive'
            ? readTmuxSessions().sessions?.find((s) => s.chatId === start.nativeId && s.panePid === start.process.pid)
            : null;
        };
        try {
          const { driverError: error } = await driverAndCaller(cursorDriver, probe, context);
          const retained = readCursor(other),
            created = fixturePane();
          if (control === 'baseline refusal') {
            assert.ok(
              /fixture baseline refused/.test(error?.message ?? '') &&
                !existsSync(baselineSpawns) &&
                !retained &&
                !created &&
                !existsSync(cursorFile(other).replace(/\.json$/, '.launch.sh')) &&
                !readdirSync(path.join(probe.cwd, '.cursor')).some((name) => /^promptobus-.*\.md$/.test(name)),
              String(
                error?.stack ??
                  'baseline refusal clears the primary record, bootstrap and launcher before any native start',
              ),
            );
            return;
          }
          assert.ok(created?.chatId, error?.stack);
          const observations = readFileSync(cursorFile(other) + '.observations', 'utf8')
            .trim()
            .split('\n')
            .map(JSON.parse);
          const observed = {
            name: control === 'foreign start receipt' ? 'cursor-foreign' : created.name,
            id: created.chatId,
          };
          assert.equal(observations.length, 2, error?.stack);
          for (const { row, ...start } of observations) {
            assert.deepEqual(start, observed, error?.stack);
            assert.equal(row?.split('|')[0], created.name, error?.stack);
            assert.ok(row.split('|').includes(String(created.panePid)), row);
          }
          if (control === 'existing chat ID') assert.equal(created.chatId, existingId);
          for (const session of [created.chatId, cursorFile(other)])
            assert.throws(
              () => senderFor(home, task, { session, hint: context.address, declaredTask: task }),
              /no session binding/,
            );
          assert.equal(participantOf(readTask(home, task), context.address)?.metadata.sessionRecord, undefined);
          assert.ok(
            /native launch state is unknown|conflicting start receipts/.test(error?.message ?? '') &&
              created?.chatId &&
              retained?.nativeStartEvidence?.nativeId === created.chatId &&
              !retained.chatId &&
              !participantOf(readTask(home, task), context.address)?.metadata.sessionId &&
              retained.nativeStartEvidence?.process?.pid > 0 &&
              retained.nativeCreationPending?.command === 'persist' &&
              !retained.nativeAdmission &&
              !retained.sessionName,
            String(error?.stack ?? `${control} cannot admit or target a pane for Stop despite a matching native hook`),
          );
        } finally {
          const created = fixturePane();
          if (
            created &&
            readTmuxSessions().sessions?.some((s) => s.name === created.name && s.chatId === created.chatId)
          ) {
            const stop = spawnSync(runtime.tool.bin, ['persist', 'stop', created.name], {
              env: { ...process.env, CURSOR_AGENT_TMUX_SERVER_NAME: 'cursor-agent' },
            });
            assert.ok(
              stop.status === 0 && !readTmuxSessions().sessions.some((s) => s.name === created.name),
              `fixture confirms its own pane is absent after ${control}`,
            );
          }
        }
      });
    }
  } finally {
    const stopped = await cursorDriver.stop(ref);
    assert.ok(stopped.ok && stopped.stopped, stopped.note);
    harness.restore();
    if (priorServer === undefined) delete process.env.CURSOR_AGENT_TMUX_SERVER_NAME;
    else process.env.CURSOR_AGENT_TMUX_SERVER_NAME = priorServer;
    if (priorConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
    else process.env.CURSOR_CONFIG_DIR = priorConfig;
  }
});
