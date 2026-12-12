import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSandbox } from './sandbox.mjs';
import { capture } from './console.mjs';
import { REGISTRY, stallRouteOf } from '../lib/drivers.js';
import { viewOf } from '../lib/driver-opencode.js';
import { hostOf } from '../lib/host.js';
import { blockedParticipants, stallLine, status } from '../lib/status.js';
import { reportStalls } from '../lib/warden.js';
import * as store from '../lib/store.js';

const root = makeSandbox('promptobus-driver-opencode-');
const host = hostOf(root);
const home = host.promptobusHome();
const task = 'stall-t20261013-100000';
const address = 'worker:audit';
const id = 'ses_audit';
store.createTask(home, { id: task, title: 'OpenCode stall recovery', owner: 'owner-stall' });
store.upsertParticipant(
  home,
  task,
  store.participantRecord(address, {
    harness: 'opencode',
    name: 'opencode-audit',
    session: id,
    sessionId: id,
  }),
);
const participants = store.readTask(home, task).participants;
const stalled = { harness: 'opencode', kind: 'unknown', address, id, reason: 'the turn ended' };

test('OpenCode dispatcher returns holder inspection instructions for an unknown stall', () => {
  const route = stallRouteOf(stalled, task);
  assert.match(route, /session record/);
  assert.match(route, /holder log/);
  assert.match(route, /idle/);
  assert.doesNotMatch(route, /undefined|tmux|app-server|opencode --session/);
});

function assertGoneRoute(line) {
  assert.match(line, /worker:audit GONE/);
  assert.match(line, /--harness opencode/);
}
function goneSessions() {
  return { [address]: viewOf({ sessionId: id }, []) };
}

test('OpenCode gone inspector view reaches the status stall line with relift instructions', () => {
  const sessions = goneSessions();
  const blocked = blockedParticipants(home, task, participants, sessions);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].kind, 'gone');
  const line = stallLine(blocked[0], task, host);
  assertGoneRoute(line);
  assert.match(line, /Work delivered/);
});

test('OpenCode stale dispatcher instructs a relift rather than waking a dead holder', () => {
  const route = stallRouteOf({ ...stalled, kind: 'stale' }, task);
  assert.match(route, /nobody to wake/);
  assert.match(route, /--harness opencode/);
});

test('OpenCode status renders a stalled session and its recovery instructions', () => {
  const sessions = {
    [address]: { state: 'alive', busy: false, id, stall: { kind: 'unknown', reason: 'the turn ended' } },
  };
  const output = capture(() => status(host, { task, sessions }));
  assert.match(output, /worker:audit/);
  assert.match(output, /STALLED: the turn ended/);
  assert.match(output, /holder log/);
});

test('OpenCode warden reports a gone session once and completes the next reporting round', async () => {
  const sessions = goneSessions();
  const first = await reportStalls(home, task, { sessions, host });
  assert.equal(first.length, 1);
  assertGoneRoute(first[0]);
  assert.deepEqual(await reportStalls(home, task, { sessions, host }), []);
});

test('OpenCode contact point taken by another session is reported through status and warden', async () => {
  store.writeWake(home, task, address, { socket: 'foreign-record', token: null, session: 'ses_foreign' });
  const sessions = { [address]: { state: 'alive', busy: false, id, stall: null } };
  const blocked = blockedParticipants(home, task, participants, sessions);
  assert.equal(blocked[0].kind, 'wake-taken');
  const line = stallLine(blocked[0], task, host);
  assert.match(line, /DEAF/);
  assert.match(line, /contact point/);
  const lines = await reportStalls(home, task, { sessions, host });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /DEAF/);
  assert.match(lines[0], /next bus call/);
});

test('relift commands stay with the recorded driver for each role', (t) => {
  const name = 'quartz';
  REGISTRY.drivers[name] = { id: name, stallRoute: ({ reviewCommand }) => reviewCommand };
  t.after(() => delete REGISTRY.drivers[name]);
  for (const harness of [name, 'claude', 'codex', 'opencode', 'cursor']) {
    const relift = (address) => stallLine({ ...stalled, harness, kind: 'gone', address, repoAbs: '/repo' }, task, host);
    for (const [address, args] of [
      ['reviewer:orders', ['review', '"/repo"']],
      ['approver:orders', ['review', '"/repo"', '--approver']],
      ...(harness === 'cursor' ? [] : [['reporter', ['report']]]),
    ]) {
      const expected = host.busCommand([...args, '--task', task, '--harness', harness]);
      const line = relift(address);
      assert.ok(line.includes(expected), `${address} expected ${expected}, received ${line}`);
    }
  }
});

test('unknown driver names cannot produce a relift command', () => {
  const calls = [];
  const observer = {
    busCommand: (args) => {
      calls.push(args);
      return args.join(' ');
    },
  };
  for (const harness of ['unknown', 'unregistered', 'constructor', 'claude && echo injected']) {
    const line = stallLine({ ...stalled, kind: 'gone', harness, address: 'reviewer:orders' }, task, observer);
    assert.match(line, /participant harness is unknown/);
  }
  assert.ok(
    calls.every(([command]) => command !== 'review'),
    JSON.stringify(calls),
  );
});

test('review and approval retry commands preserve shell metacharacters in one argument', () => {
  const repoAbs = '/repo with "quotes" and $HOME/`pwd`/it\'s\\here';
  const quoted = "'/repo with \"quotes\" and $HOME/`pwd`/it'\\''s\\here'";
  for (const address of ['reviewer:orders', 'approver:orders']) {
    const line = stallLine({ ...stalled, harness: 'claude', kind: 'gone', address, repoAbs }, task, host);
    assert.ok(line.includes(`review ${quoted} `), line);
  }
});
