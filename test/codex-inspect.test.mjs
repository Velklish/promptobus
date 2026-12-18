import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
// Codex inspect: a nameless starting record with a dead holder is rising only
// inside the ready budget and never when the record already carries an error.
// Run: npm test
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dropSession, oldestPending, outstandingAfterResolved, readyMs, writeSession } from '../lib/codex-session.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = mkdtempSync(path.join(os.tmpdir(), 'promptobus-codex-'));
process.on('exit', () => {
  try {
    rmSync(HOME, { recursive: true, force: true });
  } catch {
    /* gone */
  }
});
process.env.PROMPTOBUS_CODEX_HOME = HOME;
const { codexDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-codex.js')).href);

const DEAD = 999_999_999;

function starting(ref, extra) {
  writeSession(
    {
      ref,
      state: 'starting',
      threadId: null,
      holderPid: DEAD,
      appPid: null,
      startedAt: new Date().toISOString(),
      sandbox: 'read-only',
      ...extra,
    },
    process.env,
  );
}

await test('Starting error exposes stale holder and recovery route', () => {
  starting('rising-error', { error: 'thread is already held by process 4242' });
  const view = codexDriver.inspect('rising-error');
  assert.ok(
    view.state === 'stale' &&
      view.stall?.kind === 'stale' &&
      view.stall.reason === 'thread is already held by process 4242' &&
      view.busy === false,
    JSON.stringify(view),
  );
  const route = view.stall
    ? codexDriver.stallRoute({ kind: view.stall.kind, address: 'worker:x', reason: view.stall.reason }, null)
    : '';
  assert.match(route, /lift the worker again/, route || JSON.stringify(view));
  dropSession('rising-error', process.env);
});

await test('Stale start exceeds the ready budget', () => {
  const budget = readyMs(process.env);
  starting('rising-old', { startedAt: new Date(Date.now() - budget - 5_000).toISOString() });
  const view = codexDriver.inspect('rising-old');
  assert.ok(
    view.state === 'stale' &&
      view.stall?.kind === 'stale' &&
      /did not name a thread within/.test(String(view.stall.reason)) &&
      String(view.stall.reason).includes(String(budget)),
    JSON.stringify(view),
  );
  dropSession('rising-old', process.env);
});

await test('Fresh start remains eligible', () => {
  starting('rising-fresh');
  const view = codexDriver.inspect('rising-fresh');
  assert.ok(
    view.state === 'alive' && view.busy === true && view.stall === null && /rising/.test(String(view.note)),
    JSON.stringify(view),
  );
  dropSession('rising-fresh', process.env);
});

await test('Missing holder is not a live start', () => {
  starting('rising-null-holder', { holderPid: null });
  const view = codexDriver.inspect('rising-null-holder');
  assert.ok(view.state === 'alive' && /rising/.test(String(view.note)) && view.stall === null, JSON.stringify(view));
  dropSession('rising-null-holder', process.env);
});

function live(ref, extra) {
  writeSession(
    {
      ref,
      state: 'alive',
      threadId: 't-live',
      holderPid: process.pid,
      busy: true,
      lastEvent: 'turn/started',
      lastEventAt: new Date().toISOString(),
      ...extra,
    },
    process.env,
  );
}

await test('Recent turn stays live', () => {
  live('watch-fresh');
  const view = codexDriver.inspect('watch-fresh');
  assert.ok(
    view.state === 'alive' &&
      view.busy === true &&
      view.stall === null &&
      /the turn is running/.test(String(view.note)) &&
      /last event turn\/started/.test(String(view.note)),
    JSON.stringify(view),
  );
  dropSession('watch-fresh', process.env);
});

await test('Idle timeout exposes a watchdog route', () => {
  const was = process.env.PROMPTOBUS_CODEX_IDLE_MS;
  process.env.PROMPTOBUS_CODEX_IDLE_MS = '80';
  live('watch-silent', { lastEventAt: new Date(Date.now() - 5_000).toISOString() });
  const view = codexDriver.inspect('watch-silent');
  assert.ok(
    view.stall?.kind === 'watchdog' &&
      /silent/.test(String(view.stall.reason)) &&
      /last event turn\/started/.test(String(view.stall.reason)) &&
      !/the turn is running/.test(String(view.note)),
    JSON.stringify(view),
  );
  const route = codexDriver.stallRoute({ kind: 'watchdog', address: 'worker:x' }, 't-live');
  assert.ok(/activity budget/.test(route) && /queues/.test(route), route);
  if (was === undefined) delete process.env.PROMPTOBUS_CODEX_IDLE_MS;
  else process.env.PROMPTOBUS_CODEX_IDLE_MS = was;
  dropSession('watch-silent', process.env);
});

await test('Old pending request takes precedence over silence', () => {
  const was = process.env.PROMPTOBUS_CODEX_IDLE_MS;
  process.env.PROMPTOBUS_CODEX_IDLE_MS = '80';
  live('watch-pending', {
    lastEvent: 'holder-reply:mcpServer/elicitation/request',
    lastEventAt: new Date(Date.now() - 5_000).toISOString(),
    pendingRequest: {
      method: 'mcpServer/elicitation/request',
      server: 'probe-mcp',
      mode: 'form',
      id: 'srv-1',
      at: '2026-09-08T12:00:00.000Z',
    },
  });
  const view = codexDriver.inspect('watch-pending');
  assert.ok(
    view.stall?.kind === 'pending-request' &&
      /waiting on mcpServer\/elicitation\/request/.test(String(view.stall.reason)) &&
      /from probe-mcp/.test(String(view.stall.reason)) &&
      /2026-09-08T12:00:00/.test(String(view.stall.reason)) &&
      view.stall.kind !== 'watchdog' &&
      !/the turn is running/.test(String(view.note)),
    JSON.stringify(view),
  );
  const route = codexDriver.stallRoute(
    {
      kind: 'pending-request',
      address: 'worker:x',
      statusCommand: 'promptobus status',
    },
    't-live',
  );
  assert.match(route, /JSON-RPC reply is not serverRequest\/resolved/, route);
  if (was === undefined) delete process.env.PROMPTOBUS_CODEX_IDLE_MS;
  else process.env.PROMPTOBUS_CODEX_IDLE_MS = was;
  dropSession('watch-pending', process.env);
});

await test('Fresh pending request reports waiting', () => {
  live('watch-pending-fresh', {
    lastEvent: 'holder-reply:mcpServer/elicitation/request',
    lastEventAt: new Date().toISOString(),
    pendingRequest: {
      method: 'mcpServer/elicitation/request',
      server: 'probe-mcp',
      mode: 'form',
      id: 'srv-1',
      at: new Date().toISOString(),
    },
  });
  const view = codexDriver.inspect('watch-pending-fresh');
  assert.ok(
    view.stall === null &&
      /waiting on mcpServer\/elicitation\/request/.test(String(view.note)) &&
      /from probe-mcp/.test(String(view.note)) &&
      !/the turn is running/.test(String(view.note)),
    JSON.stringify(view),
  );
  dropSession('watch-pending-fresh', process.env);
});

await test('Resolved request returns to running', () => {
  live('watch-resolved', {
    lastEvent: 'serverRequest/resolved',
    lastEventAt: new Date().toISOString(),
    pendingRequest: null,
  });
  const view = codexDriver.inspect('watch-resolved');
  assert.ok(
    view.stall === null &&
      /the turn is running/.test(String(view.note)) &&
      /last event serverRequest\/resolved/.test(String(view.note)),
    JSON.stringify(view),
  );
  dropSession('watch-resolved', process.env);
});

await test('Resolve by exact outstanding request ID', () => {
  const a = {
    id: 1,
    method: 'mcpServer/elicitation/request',
    server: 'probe-a',
    at: '2026-09-08T12:00:00.000Z',
  };
  const b = {
    id: '1',
    method: 'execCommandApproval',
    server: 'probe-b',
    at: '2026-09-08T12:00:01.000Z',
  };
  const afterA = outstandingAfterResolved([a, b], 1);
  assert.ok(
    afterA.length === 1 && afterA[0].id === '1' && oldestPending(afterA).server === 'probe-b',
    JSON.stringify(afterA),
  );
  const afterOther = outstandingAfterResolved([a, b], 'other');
  assert.ok(afterOther.length === 2 && oldestPending([a, b]).id === 1, JSON.stringify(afterOther));
});

await test('Failed turn exposes the stall route', () => {
  live('watch-failed', {
    busy: false,
    lastTurn: { id: 'turn-1', status: 'failed', at: new Date().toISOString(), error: 'invalid_request_error: probe' },
  });
  const view = codexDriver.inspect('watch-failed');
  assert.ok(
    view.busy === false &&
      view.stall?.kind === 'failed' &&
      /invalid_request_error: probe/.test(String(view.stall.reason)) &&
      view.stall.kind !== 'unknown',
    JSON.stringify(view),
  );
  const route = codexDriver.stallRoute({ kind: 'failed', address: 'worker:x' }, 't-live');
  assert.match(route, /later turn may succeed/, route);
  dropSession('watch-failed', process.env);
});

await test('Successful turn clears the stall', () => {
  live('watch-recovered', {
    busy: false,
    lastTurn: { id: 'turn-2', status: 'completed', at: new Date().toISOString() },
  });
  const view = codexDriver.inspect('watch-recovered');
  assert.ok(view.stall?.kind === 'unknown' && /the turn ended/.test(String(view.stall.reason)), JSON.stringify(view));
  dropSession('watch-recovered', process.env);
});

// A quota refusal naming a reset is a state: the view says unreachable until that time, even while
// a turn a knock just started is running. The text is the one measured on 2026-09-17, time moved ahead.

await test('Only a future named reset holds the session', async () => {
  const { namedReset } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
  const year = new Date().getFullYear() + 1;
  const QUOTA = `You've hit your usage limit. Upgrade to Pro or try again at Sep 19th, ${year} 12:15 PM.`;
  const failed = (error) => ({ id: 'turn-q', status: 'failed', at: new Date().toISOString(), error });
  const at = new Date(`Sep 19, ${year} 12:15 PM`).toISOString();

  assert.deepEqual(namedReset(QUOTA), { said: `Sep 19th, ${year} 12:15 PM`, at }, JSON.stringify(namedReset(QUOTA)));
  assert.deepEqual(
    namedReset("You've hit your session limit · resets 6:20am (Europe/Moscow)"),
    { said: '6:20am (Europe/Moscow)', at: null },
    'namedReset: a time with no year is still a named reset, with no instant invented',
  );
  assert.ok(
    namedReset("You've hit your usage limit. Try again later.") === null &&
      namedReset('stream disconnected; try again at the next turn') === null &&
      namedReset(null) === null,
    'namedReset: a refusal naming no time, or no limit, is not a named reset',
  );

  live('quota-idle', { busy: false, lastTurn: failed(QUOTA) });
  const idle = codexDriver.inspect('quota-idle');
  assert.ok(
    idle.stall?.kind === 'limit' &&
      idle.stall.reset?.at === at &&
      idle.busy === false &&
      idle.stall.reason.includes(QUOTA),
    JSON.stringify(idle),
  );
  const route = codexDriver.stallRoute(
    { ...idle.stall, address: 'reviewer:x', reviewCommand: 'promptobus review "/r"' },
    't-live',
  );
  assert.ok(
    /holds its knocks until the time named here/.test(route) &&
      /lift the reviewer again/.test(route) &&
      !/a later turn may succeed/.test(route),
    route,
  );

  live('quota-busy', { lastTurn: failed(QUOTA) });
  const busy = codexDriver.inspect('quota-busy');
  assert.ok(
    busy.busy === true &&
      busy.stall?.kind === 'limit' &&
      busy.stall.reset?.at === at &&
      !/the turn is running/.test(String(busy.note)),
    JSON.stringify(busy),
  );

  live('quota-past', { busy: false, lastTurn: failed(QUOTA.replace(String(year), '2020')) });
  const past = codexDriver.inspect('quota-past');
  assert.ok(past.stall?.kind === 'failed' && past.stall.reset === undefined, JSON.stringify(past));

  live('plain-fail', { busy: false, lastTurn: failed('invalid_request_error: probe') });
  const plain = codexDriver.inspect('plain-fail');
  assert.ok(
    plain.stall?.kind === 'failed' &&
      plain.stall.reset === undefined &&
      /a later turn may succeed/.test(codexDriver.stallRoute({ ...plain.stall, address: 'worker:x' }, 't-live')),
    JSON.stringify(plain),
  );
  for (const ref of ['quota-idle', 'quota-busy', 'quota-past', 'plain-fail']) dropSession(ref, process.env);
});
