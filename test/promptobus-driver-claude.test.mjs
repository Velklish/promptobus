import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDriver } from './driver-contract.mjs';

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSandbox, resetCliCaches, stubCommand, stubOutput } from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = makeSandbox('promptobus-driver-claude-');
const HOME = path.join(SB, '.promptobus');

const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { claudeDriver, PERMISSION_MODES, PROMPT_BYPASS_MODES, bypassesPrompts, stallRoute, sessionStall } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href
);
const { stallStands } = await import(pathToFileURL(path.join(here, '..', 'lib', 'status.js')).href);
await test('claude resolves its own registration and recorded identity', () => assertDriver('claude', claudeDriver));
const planFor = (permissionMode) =>
  claudeDriver.prepare({
    ref: 'a2a-probe-t20260911-000000-api',
    mcp: { servers: {} },
    prompt: 'work',
    model: 'opus',
    permissionMode,
    mcpConfigPath: path.join(SB, 'mcp.json'),
    settingsPath: path.join(SB, 'settings.json'),
    guardCommand: 'promptobus guard',
  });

await test('Claude receives its recorded UUID before the prompt in the launch argv', () => {
  const preboundPlan = planFor(null);
  const sessionFlag = preboundPlan.argv.indexOf('--session-id');
  const context = JSON.stringify(preboundPlan.argv);
  assert.ok(sessionFlag >= 0, context);
  assert.match(
    preboundPlan.prelaunchBinding?.sessionId ?? '',
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    context,
  );
  assert.equal(preboundPlan.argv[sessionFlag + 1], preboundPlan.prelaunchBinding.sessionId, context);
  assert.equal(preboundPlan.argv.at(-1), 'work', context);
});

const settingsOf = (mode) => planFor(mode).settings;

await test('the measured list of prompt-bypassing modes is a subset of the modes the flag takes', () => {
  const context = PROMPT_BYPASS_MODES.join(', ');
  assert.ok(PROMPT_BYPASS_MODES.length > 0, context);
  assert.ok(
    PROMPT_BYPASS_MODES.every((m) => PERMISSION_MODES.includes(m)),
    context,
  );
});

await test('bypassPermissions is the one mode measured to hold an unattested peer message', () => {
  const context = PROMPT_BYPASS_MODES.join(', ');
  assert.equal(bypassesPrompts('bypassPermissions'), true, context);
  assert.equal(PROMPT_BYPASS_MODES.length, 1, context);
});

await test('dontAsk is not one of them, however its name reads — it took the postcard in the live probe', () =>
  assert.equal(bypassesPrompts('dontAsk'), false));

await test('a participant lifted with bypassPermissions carries the key the harness dialog names', () =>
  assert.equal(
    settingsOf('bypassPermissions').crossSessionInbound,
    'accept',
    JSON.stringify(settingsOf('bypassPermissions')),
  ));

// Every other mode is left alone: the dialog is a real review step there, and a
// person is in reach to answer it. Opening every session to unattested peers
// would be a change no measurement asked for.
for (const mode of PERMISSION_MODES.filter((m) => !bypassesPrompts(m))) {
  await test(`${mode} leaves the key out — its sessions take the postcard without one`, () =>
    assert.equal(settingsOf(mode).crossSessionInbound, undefined, JSON.stringify(settingsOf(mode))));
}
await test('a lift with no mode at all is the harness default and carries no key either', () => {
  const context = JSON.stringify(settingsOf(null));
  assert.equal(settingsOf(null).crossSessionInbound, undefined, context);
  assert.equal(settingsOf(undefined).crossSessionInbound, undefined, context);
});

// The plan is what `--dry-run` prints and what the lift executes, so the key has
// to be in the FILE, not only in the object beside it.
const written = planFor('bypassPermissions').files.find((f) => f.path === path.join(SB, 'settings.json'));
await test('the key is in the file the lift writes, not only in the plan object', () =>
  assert.equal(JSON.parse(written.text).crossSessionInbound, 'accept', written.text));
await test('and the rest of the file is untouched by it', () => {
  assert.equal(JSON.parse(written.text).enableAllProjectMcpServers, true, written.text);
  assert.equal(JSON.parse(written.text).disableRemoteControl, true, written.text);
  assert.equal(JSON.parse(written.text).viewMode, 'focus', written.text);
  assert.ok(Array.isArray(JSON.parse(written.text).hooks?.Stop), written.text);
});

// Measured 2026-09-24 on claude 2.1.280: without the key a lifted session's Write in the
// clone root is refused; with it in this file the Write lands (05-drivers, the approver's guard).
const roleFile = (role) =>
  claudeDriver
    .prepare({
      ref: 'a2a-probe-t20260911-000000-api',
      role,
      mcp: { servers: {} },
      prompt: 'work',
      model: 'opus',
      permissionMode: 'auto',
      mcpConfigPath: path.join(SB, 'mcp.json'),
      settingsPath: path.join(SB, 'settings.json'),
      guardCommand: 'promptobus guard',
    })
    .files.find((f) => f.path === path.join(SB, 'settings.json'));

for (const role of ['worker', 'reviewer', 'approver', null]) {
  await test(`a ${role ?? 'role-less'} lift keeps the guard — its file names no worktree key`, () =>
    assert.equal(JSON.parse(roleFile(role).text).worktree, undefined, roleFile(role).text));
}

for (const role of ['worker', 'reviewer', 'approver']) {
  const article = role === 'approver' ? 'an' : 'a';
  await test(`${article} ${role} lift carries disableRemoteControl: true`, () =>
    assert.equal(JSON.parse(roleFile(role).text).disableRemoteControl, true, roleFile(role).text));
}

// The driver still classifies the dialog as `permission`: it sees one field, and
// the harness puts both dialogs behind it. What changed is the predicate above it.
await test('the driver reads the record it was given — a dialog is a permission stall', () =>
  assert.equal(
    sessionStall({ status: 'waiting', state: 'done', waitingFor: 'permission prompt' }, null).kind,
    'permission',
  ));

const TASK = 'held-t20260911-000000';
store.createTask(HOME, { id: TASK, title: 'a held postcard is not a permission prompt' });
const NAME = `a2a-${TASK}-api`;
store.upsertParticipant(HOME, TASK, store.participantRecord('worker:api', { harness: 'claude', name: NAME }));
// The predicate reads the participant RECORD — `address` lives in its metadata,
// as it does in the task journal the report is built from.
const P = store.participantRecord('worker:api', { harness: 'claude', name: NAME });
const DIALOG = { kind: 'permission', reason: 'permission prompt' };

const at = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const activatedAt = at(-60000);

await test('no end-of-turn mark at all — the stall stays a stall, the first prompt of a run is not silenced', () =>
  assert.equal(stallStands(HOME, TASK, P, DIALOG), true));

// The participant was knocked at, carried on with the turn it was in, ENDED that
// turn and reported. Both marks are newer than the activation, so the dialog
// standing on its record did not stop it: that is the held postcard, and nobody
// is called to it.
store.writeHealth(HOME, TASK, { 'worker:api': { knockedAt: activatedAt } });
store.markTurn(HOME, TASK, 'worker:api', at(-30000));
const said = store.sendMessage(HOME, TASK, {
  from: 'worker:api',
  to: 'orchestrator',
  type: 'status',
  body: 'carried on with the turn',
});
await test('a participant that ended its turn AND reported after the knock held a message, it is not at a prompt', () =>
  assert.equal(stallStands(HOME, TASK, P, DIALOG), false, JSON.stringify(said.message.ts)));

// Neither mark lifts the stall on its own, and this is the half the stub harness
// plays: a turn that ended AFTER the activation with nothing sent since is still
// reported. The knock is placed past the one message this participant ever sent,
// and the turn end past the knock — so only the sent-message half of the
// conjunction can hold the stall here, and a predicate that dropped it would go
// red on this line.
const knockPast = Date.parse(said.message.ts) + 1000;
store.writeHealth(HOME, TASK, { 'worker:api': { knockedAt: new Date(knockPast).toISOString() } });
store.markTurn(HOME, TASK, 'worker:api', new Date(knockPast + 1000).toISOString());
await test('a turn that ended after the knock but said nothing since is a prompt, and it is reported', () =>
  assert.equal(stallStands(HOME, TASK, P, DIALOG), true));

// The other half: it spoke, but the turn never reached its end — which is what a
// prompt hit mid-turn looks like.
store.writeHealth(HOME, TASK, { 'worker:api': { knockedAt: activatedAt } });
store.markTurn(HOME, TASK, 'worker:api', new Date(Date.parse(activatedAt) - 1000).toISOString());
await test('a dialog inside a turn that never ended is a real prompt, and it is reported', () =>
  assert.equal(stallStands(HOME, TASK, P, DIALOG), true));

// The end of the same fact: a participant that had already yielded its turn before
// the knock never wakes from a held postcard at all. Its turn mark is OLDER than
// the activation, so the stall stands — deaf is not the same as working, and a
// person has something to do there.
store.markTurn(HOME, TASK, 'worker:api', at(-20000));
store.writeHealth(HOME, TASK, { 'worker:api': { knockedAt: at(-5000) } });
await test('a participant that ended its turn before the knock is still reported — it is deaf, not working', () =>
  assert.equal(stallStands(HOME, TASK, P, DIALOG), true));

// The gate is the `permission` branch only. A limit is cleared by time, not by a
// turn or a message, and it is reported on marks that would lift a dialog.
store.markTurn(HOME, TASK, 'worker:api', at(-1000));
store.writeHealth(HOME, TASK, { 'worker:api': { knockedAt: activatedAt } });
await test('a limit is still reported however the marks fall — time lifts it, not a turn', () =>
  assert.equal(stallStands(HOME, TASK, P, { kind: 'limit', reason: 'session limit' }), true));
await test('and on those same marks the dialog is not', () => assert.equal(stallStands(HOME, TASK, P, DIALOG), false));

const route = stallRoute({ kind: 'permission' }, 'abc123', 'Worker: X');
await test('the permission route still names the session route for a prompt of its own work', () => {
  assert.match(String(route), /claude attach abc123/, route);
  assert.match(String(route), /claude stop abc123/, route);
});
await test('and it names the other dialog behind the same field, with the key that ends it', () => {
  assert.match(String(route), /held message from another session/i, route);
  assert.match(String(route), /crossSessionInbound/, route);
  assert.match(String(route), /bypassPermissions/, route);
});
// the same field is also set where nothing is standing, and the route said a
// person was needed anyway. It must name the third reading and claim none of them.
await test('and the third reading — a refusal that has already returned, where nobody is wanted', () => {
  assert.match(String(route), /refusal that has already returned/i, route);
  assert.match(String(route), /nothing is standing/i, route);
  assert.match(String(route), /permission rule decided outside it/i, route);
});
await test('and it no longer asserts that only a person can answer', () =>
  assert.doesNotMatch(String(route), /only a person/i, route));

await test('an approver without a session is returned to the review --approver lift, never worker spawn', () => {
  const approverRoute = stallRoute({ kind: 'gone', address: 'approver:api' }, null, null);
  assert.match(String(approverRoute), /lift the approver again/, approverRoute);
  assert.doesNotMatch(String(approverRoute), /lift the worker/, approverRoute);
});

// The operations are called directly; `sweep` and `stop` read the same answers through the snapshot.
const { bindHarnessBins } = await import(pathToFileURL(path.join(here, '..', 'lib', 'harness-home.js')).href);

const ref = 'sess-offpath';
function bindBinary(result) {
  bindHarnessBins(null);
  bindHarnessBins({ resolveToolBin: () => result });
  resetCliCaches();
}
function listingBinary() {
  const dir = path.join(SB, 'listing-bin');
  stubCommand(
    dir,
    'claude',
    "process.stdout.write(JSON.stringify([{ name: 'sess-offpath', id: 'off-1', pid: 4242, status: 'idle' }]));",
  );
  return path.join(dir, 'claude');
}

await test('missing Claude binary refuses inspect and stop with the host reason', async (t) => {
  bindBinary({ ok: false, reason: 'claude: not found in PATH or in ~/.local/bin' });
  await t.test('inspect preserves the lookup error', () => {
    assert.throws(() => claudeDriver.inspect(ref), {
      constructor: store.GateError,
      message: /the harness binary was not found: claude: not found in PATH or in ~\/\.local\/bin/,
    });
  });
  const result = await claudeDriver.stop(ref);
  assert.equal(result.ok, false);
  assert.equal(result.stopped, false);
  assert.match(result.note, /the harness binary was not found/);
});

await test('an unreadable Claude registry leaves state unknown and refuses stop', async () => {
  const dir = path.join(SB, 'garbled-bin');
  stubOutput(dir, 'claude', 'not a list');
  bindBinary({ ok: true, bin: path.join(dir, 'claude') });
  assert.equal(claudeDriver.inspect(ref), null);
  const result = await claudeDriver.stop(ref);
  assert.equal(result.ok, false);
  assert.equal(result.stopped, false);
  assert.match(result.note, /claude agents --json is unreadable/);
});

await test('inspect can still read a binary below the launch version floor', () => {
  bindBinary({ ok: false, bin: listingBinary(), reason: 'claude 2.1.100 is below the floor' });
  assert.equal(claudeDriver.inspect(ref)?.state, 'alive');
});

await test('the first host bound wins even if a later host refuses the binary', () => {
  bindBinary({ ok: true, bin: listingBinary() });
  bindHarnessBins({ resolveToolBin: () => ({ ok: false, reason: 'a second host, bound later' }) });
  resetCliCaches();
  assert.equal(claudeDriver.inspect(ref)?.state, 'alive');
});

await test('stop identifies a non-executable binary by path and error code', async () => {
  const bin = path.join(SB, 'locked-bin', 'claude');
  mkdirSync(path.dirname(bin), { recursive: true });
  writeFileSync(bin, '#!/bin/sh\n', { mode: 0o644 });
  bindBinary({ ok: true, bin });
  const result = await claudeDriver.stop(ref);
  assert.equal(result.ok, false);
  assert.match(result.note, /the harness binary does not start: .*locked-bin\/claude \(EACCES\)/);
});
bindHarnessBins(null);
