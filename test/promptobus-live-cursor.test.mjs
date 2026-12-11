import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// refuseImportedEntry rejects imports of the live entry point before any session starts.
// Exercise the review matcher and run the production verdict blocks with fixture dependencies.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox } from './sandbox.mjs';
import { REVIEWER, sentBy, store, WORKER } from './scenario.mjs';
import { tmuxAbsenceVerdict } from '../scripts/tmux-check.mjs';

const SB = makeSandbox('promptobus-promptobus-live-cursor-');
const home = path.join(SB, 'matcher', '.promptobus');
const task = 'livecursormatcher-t20260909-000000';
store.createTask(home, { id: task, title: 'live Cursor review matcher' });
store.upsertParticipant(home, task, store.participantRecord(WORKER, { dismissed: new Date().toISOString() }));
for (const [type, body] of [
  ['status', 'LIVE-CURSOR-HELLO: worker started'],
  ['result', 'LIVE-CURSOR-WOKE: worker wake result'],
  ['result', 'LIVE-CURSOR-PAIR-A: worker pair result'],
  ['result', 'LIVE-CURSOR-PAIR-B: worker pair result'],
]) {
  store.sendMessage(home, task, { from: WORKER, to: 'orchestrator', type, body });
}

const messages = store.glanceInbox(home, task, 'orchestrator');
const here = path.dirname(fileURLToPath(import.meta.url));
const liveCursor = readFileSync(path.join(here, '..', 'scripts', 'live-cursor.mjs'), 'utf8');
await test('live-cursor step 5 matcher requires the reviewer sender', () => {
  const step5 = liveCursor.slice(
    liveCursor.indexOf('const reviewSaid'),
    liveCursor.indexOf("check('step 5: the Cursor reviewer report"),
  );
  assert.ok(/sentBy\(m, REVIEWER\)\s*&&\s*m\.type === 'result'/.test(step5), step5);
});

const reviewSaid = messages.filter((m) => sentBy(m, REVIEWER) && m.type === 'result').pop() ?? null;
await test('live-cursor review matcher ignores four earlier worker messages', () =>
  assert.ok(reviewSaid === null && messages.every((m) => !sentBy(m, REVIEWER)), JSON.stringify(messages)));

function sourceBetween(start, end) {
  const first = liveCursor.indexOf(start);
  const last = liveCursor.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw new Error(`Missing live Cursor fixture boundary: ${start} → ${end}`);
  return liveCursor.slice(first, last);
}

const ownedName = 'owned-session';
const success = { status: 0, stdout: '', stderr: '', signal: null };
const startupSuccess = { ...success, stdout: ownedName };
const startupName =
  'step 2: the mechanism session is visible to a human agent persist list — it is on the shared server';
const registryName = 'step 6: no session records left in the mechanism registry';
const tmuxName = 'step 6: no persist sessions of the run left on the tmux server, foreign ones untouched';
const finalName = 'step 6: agent persist list does not show the run — the list is clean for the person';
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const scenario = new AsyncFunction(
  'fixture',
  `
  const { process, spawnSync, tool, TASK, record, cursorDriver, readTmuxSessions, tmuxAbsenceVerdict } = fixture;
  const ref = 'fixture-ref', sandboxDir = '/participant', SB = '/stand', KEPT_LOGS = '/logs';
  const ws = '/workspace', env = {}, MODEL = 'fixture-model', t0 = Date.now();
  const aborted = false, newChats = null, newProjects = null, LOGS_PREFIX = 'fixture';
  const sessionsBefore = new Set(['foreign']);
  const assertRunning = () => {}, cli = () => ({ status: 0, out: '' }), existsSync = () => false;
  const cleanupRun = async () => ({}), checkMachineCleanup = () => true, rmSync = () => {};
  const sweepPreviousRuns = () => [], tmpdir = () => '/tmp', sweptLine = () => '';
  let runFailed, runFailure;
  ${sourceBetween('const verdicts = [];', '// Compare directory composition')}
  try {
  ${sourceBetween('  const listOut = spawnSync(', '  const launchList =')}
  ${liveCursor.slice(liveCursor.indexOf('  // --- step 6: stop and cleanup'))}
  return { verdicts, runFailed, runFailure };`,
);

for (const { label, startup = startupSuccess, final = success, rejected, diagnostic = [] } of [
  { label: 'successful empty list' },
  { label: 'successful list contains the owned name', final: { ...success, stdout: ownedName }, rejected: finalName },
  { label: 'successful list contains the task ID', final: { ...success, stdout: task }, rejected: finalName },
  {
    label: 'nonzero exit',
    final: { ...success, status: 1, stderr: 'fixture list refused' },
    rejected: finalName,
    diagnostic: ['observation unavailable', 'status=1', 'stderr=fixture list refused'],
  },
  {
    label: 'spawn error',
    final: { status: null, signal: null, error: new Error('spawn fixture-agent ENOENT') },
    rejected: finalName,
    diagnostic: ['observation unavailable', 'status=null', 'ENOENT'],
  },
  {
    label: 'spawn error despite exit zero',
    final: { ...success, error: new Error('spawn fixture-agent ENOBUFS') },
    rejected: finalName,
    diagnostic: ['observation unavailable', 'status=0', 'signal=(none)', 'ENOBUFS'],
  },
  {
    label: 'signal termination',
    final: { ...success, status: null, signal: 'SIGTERM' },
    rejected: finalName,
    diagnostic: ['observation unavailable', 'status=null', 'signal=SIGTERM'],
  },
  { label: 'startup list misses the owned name', startup: success, rejected: startupName },
  {
    label: 'startup list exits nonzero despite showing the owned name',
    startup: { ...startupSuccess, status: 1 },
    rejected: startupName,
  },
  { label: 'tmux still lists the owned name', rejected: tmuxName },
  { label: 'registry retains the owned record', rejected: registryName },
]) {
  const calls = [];
  let output = '';
  const process = { stdout: { write: (line) => (output += line) } };
  const tool = { path: '/fixture/agent' };
  const { verdicts, runFailed, runFailure } = await scenario({
    process,
    spawnSync: (...args) => {
      calls.push(args);
      return calls.length === 1 ? startup : final;
    },
    tool,
    TASK: task,
    record: { sessionName: ownedName },
    cursorDriver: { inspect: () => ({ state: rejected === registryName ? 'live' : 'gone' }) },
    tmuxAbsenceVerdict,
    readTmuxSessions: () => ({
      missing: null,
      sessions: [{ name: 'foreign' }, ...(rejected === tmuxName ? [{ name: ownedName }] : [])],
    }),
  });
  await test(`live-cursor scenario: ${label} ${rejected ? 'fails the scenario' : 'passes'}`, () => {
    const expected = [tool.path, ['persist', 'list'], { encoding: 'utf8' }];
    const names = [
      startupName,
      'step 6: promptobus done closed the task and stopped the Cursor participants',
      registryName,
      tmuxName,
      finalName,
    ];
    assert.ok(
      !runFailed &&
        JSON.stringify(calls) === JSON.stringify([expected, expected]) &&
        JSON.stringify(verdicts.map(({ name, ok }) => [name, ok])) ===
          JSON.stringify(names.map((name) => [name, name !== rejected])) &&
        process.exitCode === (rejected ? 1 : 0) &&
        output.includes(`\n${rejected ? 4 : 5}/5 verdicts passed\n`) &&
        diagnostic.every((text) => verdicts.at(-1)?.detail.includes(text)),
      output + (runFailure?.stack ?? ''),
    );
  });
}
