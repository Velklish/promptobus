import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HARNESS_IDENTITY_VARS } from './hygiene.mjs';
import { identityCandidates, resolveSessionIdentity, REGISTRY } from '../lib/drivers.js';
import { bindSessionIdentity, sessionIdentity } from '../lib/store.js';
import { boundSessionOf, holdsSession } from '../dist/protocol.js';

const VARS = Object.fromEntries(Object.entries(REGISTRY.drivers).map(([h, d]) => [h, d.options.identityVar]));
const MCP_RECORDS = Object.fromEntries(Object.entries(REGISTRY.drivers).map(([h, d]) => [h, d.options.mcpIdentity]));

await test('Exact prelaunch pointer survives native identity publication', () => {
  const pointer = '/state/sessions/worker.json';
  const participant = { metadata: { address: 'worker:one', sessionRecord: pointer } };
  assert.ok(
    boundSessionOf(participant) === pointer &&
      holdsSession(participant, pointer) &&
      !holdsSession(participant, pointer.slice(0, -1)) &&
      !holdsSession(participant, `${pointer}.copy`),
    JSON.stringify(participant),
  );
  const lifted = { metadata: { ...participant.metadata, sessionId: 'thread-one' } };
  assert.ok(
    holdsSession(lifted, pointer) &&
      holdsSession(lifted, 'thread-one') &&
      !holdsSession(lifted, '/state/sessions/other.json'),
    JSON.stringify(lifted),
  );
});

await test('Each driver declares its identity contract', () => {
  assert.ok(
    Object.values(VARS).every((v) => typeof v === 'string' || v === null) && Object.keys(VARS).length === 4,
    JSON.stringify(VARS),
  );
});

await test('MCP record variables bind distinct native ID fields', () => {
  assert.ok(
    MCP_RECORDS.claude === null &&
      MCP_RECORDS.codex?.recordVar === 'PROMPTOBUS_CODEX_SESSION' &&
      MCP_RECORDS.codex?.idField === 'threadId' &&
      MCP_RECORDS.cursor?.recordVar === 'PROMPTOBUS_CURSOR_SESSION' &&
      MCP_RECORDS.cursor?.idField === 'chatId' &&
      MCP_RECORDS.opencode?.recordVar === 'PROMPTOBUS_OPENCODE_SESSION' &&
      MCP_RECORDS.opencode?.idField === 'sessionId' &&
      new Set(
        Object.values(MCP_RECORDS)
          .filter(Boolean)
          .map((proof) => proof.recordVar),
      ).size === 3,
    JSON.stringify(MCP_RECORDS),
  );
});

await test('Hygiene includes driver and host variables once', () => {
  const driverVars = Object.values(VARS).filter(Boolean);
  const additional = HARNESS_IDENTITY_VARS.filter((name) => !driverVars.includes(name));
  assert.ok(
    driverVars.every((name) => HARNESS_IDENTITY_VARS.includes(name)) &&
      new Set(HARNESS_IDENTITY_VARS).size === HARNESS_IDENTITY_VARS.length &&
      additional.length === 1 &&
      additional[0] === 'CLAUDE_CODE_HOST_SESSION_ID',
    JSON.stringify({ driverVars, hygiene: HARNESS_IDENTITY_VARS, additional }),
  );
});

await test('Driver identity variables are disjoint', () => {
  // Measured: cursor-agent 2026.09.10 sets CURSOR_CONVERSATION_ID for its shell tool;
  // codex-cli 0.146.0 carries CODEX_THREAD_ID. Claude's is the one the store always read.
  const distinct = new Set(Object.values(VARS).filter(Boolean));
  assert.equal(distinct.size, Object.values(VARS).filter(Boolean).length, JSON.stringify([...distinct]));
});

for (const [harness, variable] of Object.entries(VARS)) {
  if (!variable) continue;

  await test(`Resolve ${harness} from ${variable}`, () => {
    const a = resolveSessionIdentity({ [variable]: '  sid-1  ' });
    assert.ok(a.id === 'sid-1' && a.harness === harness && a.why === null, JSON.stringify(a));
  });
}

await test('Missing identity explains how to recover', () => {
  // The negative control. Without it the case above passes on a reader that ignores the
  // environment and returns the first driver's answer whatever is set.
  const a = resolveSessionIdentity({});
  assert.ok(a.id === null && typeof a.why === 'string' && a.why.includes(VARS.claude), JSON.stringify(a));
});

await test('Ambiguous identity requires removing the extra variable', () => {
  // PB-218: nothing and too much are opposite troubles, and the resolver must not answer
  // both with one null. The state is a NAME on the answer — prose alone left the reader of
  // a refusal hunting for a variable that was there twice over.
  const none = resolveSessionIdentity({});
  const two = resolveSessionIdentity({ [VARS.claude]: 'parent', [VARS.codex]: 'mine' });
  const one = resolveSessionIdentity({ [VARS.claude]: 'alone' });
  assert.ok(
    none.reason === 'none' && two.reason === 'contested',
    JSON.stringify({ none: none.reason, two: two.reason }),
  );
  assert.ok(one.reason === 'resolved' && one.id === 'alone' && one.why === null, JSON.stringify(one));
  assert.ok(
    two.why.includes(VARS.claude) &&
      two.why.includes(VARS.codex) &&
      /removing it answers/.test(two.why) &&
      !/missing.*variable to add|add the missing/.test(two.why),
    two.why,
  );
  assert.ok(!/removing it answers/.test(none.why), none.why);
});

await test('Refuse leaked cross-harness identity and name both claimants', () => {
  // The shape a live Codex participant actually has: its own CODEX_THREAD_ID plus the
  // orchestrator's CLAUDE_CODE_SESSION_ID, leaked because SESSION_ENV_DROP drops only
  // CODEX_HOME (measured 2026-09-12; the leak itself is PB-182). The old reader returned
  // the PARENT's id here — a wrong answer, not a missing one.
  const env = { CODEX_THREAD_ID: 'mine', CLAUDE_CODE_SESSION_ID: 'my-parent' };
  const a = resolveSessionIdentity(env);
  assert.ok(a.id === null && a.candidates.length === 2, JSON.stringify(a));
  assert.ok(
    a.why.includes('codex') &&
      a.why.includes('claude') &&
      a.why.includes('CODEX_THREAD_ID') &&
      a.why.includes('CLAUDE_CODE_SESSION_ID'),
    a.why,
  );
});

await test('Whitespace does not claim a session', () => {
  // An empty string is not an identity: a variable exported with no value is the shape a
  // harness leaves behind when it starts a child without a session.
  const a = resolveSessionIdentity({ [VARS.claude]: '   ' });
  assert.ok(a.id === null && a.candidates.length === 0, JSON.stringify(a));
});

await test('Candidates retain their source variable', () => {
  const list = identityCandidates({ [VARS.cursor]: 'c1' });
  assert.ok(
    list.length === 1 && list[0].variable === VARS.cursor && list[0].harness === 'cursor',
    JSON.stringify(list),
  );
});

await test('Core consults only the bound identity resolver', () => {
  const env = { [VARS.claude]: 'sid-unbound' };
  bindSessionIdentity(null);
  assert.equal(sessionIdentity(env), null, JSON.stringify(sessionIdentity(env)));
  bindSessionIdentity(resolveSessionIdentity);
  assert.equal(sessionIdentity(env), 'sid-unbound', JSON.stringify(sessionIdentity(env)));
  assert.equal(
    sessionIdentity({ [VARS.codex]: 'mine', [VARS.claude]: 'my-parent' }),
    null,
    JSON.stringify(sessionIdentity({ [VARS.codex]: 'mine', [VARS.claude]: 'my-parent' })),
  );
});
