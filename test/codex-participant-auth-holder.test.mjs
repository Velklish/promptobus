import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { holderFixture, continueThread } from './codex-holder-fixture.mjs';
import { makeSandbox } from './sandbox.mjs';
import { planParticipant, readTrace } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { holderAlive, holderAsk, pidAlive, readSession } from '../lib/codex-session.js';

const root = makeSandbox('promptobus-auth-holder-');
const { harness, ownerHome, auth, env, initialAuth, start, lead } = await holderFixture(root, 'owner-refresh-retained');
env.CODEX_HOME = '/missing-ephemeral-home';
const task = 'auth-holder-t20261001-000001';
let ref, first;
await test('holder starts with a durable owner source despite a missing scoped home', async (t) => {
  const brief = path.join(root, 'brief.md');
  writeFileSync(brief, '# Auth lifecycle\nRead task metadata.\n');
  planParticipant(harness.home, 'orchestrator', {
    turns: [{ do: [] }, { do: [{ wait: 800 }] }, { do: [] }, { do: [{ wait: 800 }] }, { do: [] }],
  });
  ref = start(task, brief);
  first = await waitFor(
    () => {
      const record = readSession(ref, env);
      return record?.turns >= 1 && record.busy === false ? record : null;
    },
    { timeoutMs: 15000 },
  );
  assert.ok(first, 'holder did not finish its first turn');
  await t.test('registry records the original owner home without storing auth secrets', () => {
    assert.equal(first.authOwnerHome, ownerHome);
    assert.ok(!JSON.stringify(first).includes('owner-refresh-retained'));
  });
});
const turn = () => continueThread(ref, first.threadId, env);
const fresh = auth('fresh');
await test(`busy, idle and overlapping retries retain one immutable snapshot`, async (t) => {
  await turn();
  const privateAuth = path.join(first.codexHome, 'auth.json');
  const before = readFileSync(privateAuth, 'utf8');

  writeFileSync(path.join(ownerHome, 'auth.json'), fresh);
  let busyRefusal = '';
  try {
    await turn();
  } catch (error) {
    busyRefusal = error.message;
  }
  await t.test('changed owner auth after native turn acceptance refuses before private credentials change', () => {
    assert.match(String(busyRefusal), /active turn/, busyRefusal);
    assert.equal(readFileSync(privateAuth, 'utf8'), before, busyRefusal);
  });
  await waitFor(() => readSession(ref, env)?.turns >= 2 && readSession(ref, env)?.busy === false, { timeoutMs: 10000 });
  const attempts = await Promise.all(
    [turn(), turn(), turn()].map((p) =>
      p.then(
        () => '',
        (error) => error.message,
      ),
    ),
  );
  const after = readSession(ref, env);
  await t.test('idle and overlapping retries refuse changed owner access before another turn/start', () => {
    assert.ok(attempts.every((reason) => /fresh lift/.test(reason)));
    assert.equal(after.turns, 2);
    assert.equal(after.threadId, first.threadId);
    assert.equal(after.appPid, first.appPid);
    assert.equal(readTrace(harness.home, 'orchestrator').filter((event) => event.kind === 'turn-start').length, 2);
  });
  const snapshot = JSON.parse(readFileSync(privateAuth, 'utf8'));
  await t.test('holder refusal keeps the owner fixture and access-only private snapshot unchanged', () => {
    assert.equal(readFileSync(path.join(ownerHome, 'auth.json'), 'utf8'), fresh);
    assert.equal(readFileSync(privateAuth, 'utf8'), before);
    assert.equal(snapshot.tokens.refresh_token, '');
  });
  await t.test('holder does not call account/read to claim a cached credential reload', () =>
    assert.ok(!after.methodsCalled.includes('account/read')),
  );
  await t.test('holder refusal does not expose synthetic access or refresh bytes', () =>
    assert.ok(
      ![busyRefusal, ...attempts].some((reason) =>
        [JSON.parse(fresh).tokens.access_token, 'owner-refresh-retained'].some((secret) => reason.includes(secret)),
      ),
    ),
  );
  writeFileSync(path.join(ownerHome, 'auth.json'), initialAuth);
  let restoredRefusal = '';
  try {
    await turn();
  } catch (error) {
    restoredRefusal = error.message;
  }
  await t.test('restoring old owner bytes does not revive the running holder', () => {
    assert.equal(readFileSync(path.join(ownerHome, 'auth.json'), 'utf8'), initialAuth);
    assert.match(String(restoredRefusal), /fresh lift/);
    assert.equal(readSession(ref, env).turns, 2);
  });
});
await test(`a fresh lift resumes the thread with new access`, async (t) => {
  writeFileSync(path.join(ownerHome, 'auth.json'), fresh);
  await holderAsk(ref, 'shutdown', {}, env);
  await waitFor(() => !holderAlive(ref, env) && !pidAlive(readSession(ref, env)?.appPid), { timeoutMs: 10000 });
  await t.test('supported resume lifts a fresh app-server after confirmed Stop', () => {
    lead('--resume', '--task', task);
  });
  await t.test(
    'fresh lift preserves managed thread identity and loads fresh access without owner refresh',
    async () => {
      const final = await waitFor(
        () => {
          const record = readSession(ref, env);
          return record?.turns >= 3 && record.busy === false ? record : null;
        },
        { timeoutMs: 15000 },
      );
      assert.ok(final, 'resumed holder did not finish the third turn');
      assert.equal(final.threadId, first.threadId);
      const privateAuth = path.join(first.codexHome, 'auth.json');
      assert.notEqual(final.appPid, first.appPid);
      assert.notEqual(final.launchId, first.launchId);
      assert.equal(
        JSON.parse(readFileSync(privateAuth, 'utf8')).tokens.access_token,
        JSON.parse(fresh).tokens.access_token,
      );
      assert.equal(JSON.parse(readFileSync(privateAuth, 'utf8')).tokens.refresh_token, '');
      assert.equal(readFileSync(path.join(ownerHome, 'auth.json'), 'utf8'), fresh);
    },
  );
  await holderAsk(ref, 'shutdown', {}, env);
  await waitFor(() => !holderAlive(ref, env) && !pidAlive(readSession(ref, env)?.appPid), { timeoutMs: 10000 });
});
