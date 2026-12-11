import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Execute the production cleanup boundary with held participant outcomes, without native binaries.
import { existsSync, readFileSync } from 'node:fs';
import { transcriptFixture } from './live-transcript.mjs';
const source = readFileSync(new URL('../scripts/live-cursor.mjs', import.meta.url), 'utf8');
const begin = source.indexOf('const PARTICIPANT_STOP_MS =');
const end = source.indexOf('const t0 = Date.now();', begin);
if (begin < 0 || end <= begin) throw new Error('Cursor cleanup boundary is missing');
const block = source.slice(begin, end);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const transcriptStart = source.indexOf('function rememberTranscript(addr) {');
const transcriptEnd = source.indexOf('\n}', transcriptStart) + 2;
const callsStart = source.indexOf('  const toolCalls = () => {');
const callsEnd = source.indexOf('  const calledBus =', callsStart);
if (transcriptStart < 0 || transcriptEnd <= transcriptStart || callsStart < 0 || callsEnd <= callsStart) {
  throw new Error('Cursor transcript read boundaries are missing');
}
const toolUse = (name) => ({ message: { content: [{ type: 'tool_use', name }] } });
for (const cache of ['known', 'absent', 'deleted']) {
  for (const [name, body] of [
    ['logs', source.slice(transcriptStart, transcriptEnd) + '; return rememberTranscript("worker:live");'],
    ['tool evidence', source.slice(callsStart, callsEnd) + '; return toolCalls();'],
  ]) {
    test(`live Cursor ${name}: ${cache} cache reads the actual transcript without changing registry bytes or revision`, async () => {
      const fixture = transcriptFixture(
        'promptobus-promptobus-live-cursor-cleanup-',
        cache,
        toolUse('promptobus_send'),
        toolUse('promptobus_mailbox'),
      );
      const { ref, home } = fixture;
      const context = {
        ref,
        home,
        TASK: 'fixture',
        transcripts: new Map(),
        existsSync,
        readFileSync,
        store: { readTask: () => ({}), participantOf: () => ({ sessionRef: ref }) },
        ...fixture.reader,
      };
      const read = new AsyncFunction(...Object.keys(context), body);
      const result = await read(...Object.values(context));
      if (name === 'logs') assert.equal(result, fixture.expected);
      else {
        assert.equal(result.length, 1, JSON.stringify(result));
        assert.ok(
          result[0].includes(cache === 'known' ? 'promptobus_mailbox' : 'promptobus_send'),
          JSON.stringify(result),
        );
      }
      fixture.assertUnchanged();
    });
  }
}
for (const unknown of [false, true]) {
  let release,
    abort,
    finished = false;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const actions = [],
    budgets = [],
    lines = [];
  const context = {
    onAbort: (callback) => {
      abort = callback;
    },
    writeSync: (_fd, line) => lines.push(line),
    checkMachineCleanup: () => true,
    keepTranscripts: () => {},
    rememberProbeMarks: () => {},
    cursorDriver: {
      stop: async (ref, options) => {
        actions.push(`Stop ${ref}`);
        budgets.push(options.timeoutMs);
        await held;
        return {
          ok: !unknown,
          stopped: !unknown,
          note: unknown ? 'identity observation unavailable' : 'owned pane stopped',
        };
      },
    },
    store: {
      readTask: () => ({}),
      participantOf: (_task, address) => ({ sessionRef: `${address}-owned` }),
      liveWarden: () => null,
    },
    readSession: () => ({ panePid: 43 }),
    pidAlive: () => false,
    taskService: {
      close: async () => {
        actions.push('service close');
        return { stopped: true, process: { pid: 42, birth: 'owned' } };
      },
    },
    processState: () => 'dead',
    existsSync: () => true,
    retainSandbox: () => actions.push('retain sandbox'),
    rmSync: () => actions.push('remove sandbox'),
    process: { kill: () => actions.push('legacy CLI group kill') },
  };
  const prelude = `const WORKER='worker:live', REVIEWER='reviewer:live', TASK='fixture', home='/home', SB='/sandbox', KEPT_LOGS='/logs';
    const warden={pid:42}; let ref='worker:live-owned', reviewerRef='reviewer:live-owned', taskCreated=true, serviceClosed=false;
    const serviceDirectory='/service';`;
  const exposed = await new AsyncFunction(
    ...Object.keys(context),
    prelude + block + `return { cleanup: typeof cleanupRun === 'function' ? cleanupRun : null };`,
  )(...Object.values(context));
  const normal = !unknown ? exposed.cleanup?.() : null;
  const result = abort('SIGTERM');
  const awaited = !!result && typeof result.then === 'function';
  const done = Promise.resolve(result).then(() => {
    finished = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  await test(`live Cursor cleanup: ${unknown ? 'unknown' : 'positive'} starts both native Stops with one positive allowance and waits before service close`, () =>
    assert.ok(
      awaited &&
        !finished &&
        budgets.length === 2 &&
        budgets.every((ms) => ms > 4000 && ms <= 5000) &&
        !actions.includes('service close') &&
        !actions.includes('legacy CLI group kill'),
      JSON.stringify({ awaited, finished, budgets, actions }),
    ));
  release();
  await done;
  if (normal) await normal;
  await test(`live Cursor cleanup: ${unknown ? 'unknown' : 'positive'} closes only its owned service and retains uncertainty`, () =>
    assert.ok(
      actions.filter((action) => action === 'service close').length === 1 &&
        actions.filter((action) => action.startsWith('Stop ')).length === 2 &&
        actions.includes('retain sandbox') &&
        actions.includes('remove sandbox') === !unknown &&
        !actions.includes('legacy CLI group kill'),
      JSON.stringify({ actions, lines }),
    ));
}
