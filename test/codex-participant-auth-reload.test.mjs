import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { createParticipantAuthGuard, participantAuthSnapshot } from '../lib/codex-participant-auth.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'promptobus-auth-'));
const now = Math.floor(Date.now() / 1000);
const token = (signature, exp = now + 3600) =>
  `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.${signature}`;
const auth = (signature, extra = {}) => ({
  auth_mode: 'chatgpt',
  tokens: {
    access_token: token(signature),
    refresh_token: 'owner-refresh-DO-NOT-ROTATE',
    account_id: 'same-account',
  },
  ...extra,
});
let seq = 0;
function fixture(initial = auth('initial')) {
  const dir = path.join(scratch, String(++seq));
  const ownerHome = path.join(dir, 'owner'),
    participantHome = path.join(dir, 'participant');
  mkdirSync(ownerHome, { recursive: true });
  mkdirSync(participantHome);
  const ownerFile = path.join(ownerHome, 'auth.json'),
    privateFile = path.join(participantHome, 'auth.json');
  if (initial !== null) {
    writeFileSync(ownerFile, JSON.stringify(initial));
    writeFileSync(privateFile, participantAuthSnapshot(JSON.stringify(initial), ownerHome), { mode: 0o600 });
  }
  const calls = [];
  const sync = createParticipantAuthGuard({ ownerHome, participantHome });
  const turn = async (options) => {
    await sync(options);
    calls.push('turn/start');
  };
  return {
    sync,
    calls,
    turn,
    ownerHome,
    participantHome,
    ownerFile,
    privateFile,
    setOwner: (value) => writeFileSync(ownerFile, JSON.stringify(value)),
  };
}
const refusal = async (fn) => {
  try {
    await fn();
    return '';
  } catch (error) {
    return error.message;
  }
};
const freshLift = (message) => /fresh lift/.test(message) && /owner|snapshot/.test(message);

const updated = auth('changed');
try {
  await test(`same-account sign-in invalidates only the running holder`, async (t) => {
    const f = fixture();
    await f.turn();
    await t.test('unchanged snapshot admits a model turn without account/read', () =>
      assert.equal(f.calls.join(), 'turn/start'),
    );
    f.calls.length = 0;
    const before = readFileSync(f.privateFile, 'utf8');

    f.setOwner(updated);
    const ownerBytes = readFileSync(f.ownerFile, 'utf8');
    const message = await refusal(() => f.turn());
    await t.test('same-account owner access change refuses before turn/start and requires a fresh lift', () => {
      assert.ok(freshLift(message), message);
      assert.match(String(message), /sign-in|sign in/, message);
      assert.equal(f.calls.length, 0, message);
    });
    await t.test('changed owner access leaves private snapshot and owner fixture untouched', () => {
      assert.equal(readFileSync(f.privateFile, 'utf8'), before);
      assert.equal(readFileSync(f.ownerFile, 'utf8'), ownerBytes);
    });
    await t.test('refusal exposes no owner or private token bytes', () =>
      assert.ok(
        ![updated.tokens.access_token, updated.tokens.refresh_token, auth('initial').tokens.access_token].some(
          (value) => message.includes(value),
        ),
      ),
    );
    await t.test('private copy has no refresh credential and remains mode 0600', () => {
      assert.equal(JSON.parse(before).tokens.refresh_token, '');
      assert.equal(statSync(f.privateFile).mode & 0o777, 0o600);
    });
    const repeated = await refusal(() => f.turn());
    await t.test('repeated attempts cannot revive a refused holder', () => {
      assert.ok(freshLift(repeated));
      assert.equal(f.calls.length, 0);
    });
    f.setOwner(auth('initial'));
    await t.test('restoring the old owner snapshot cannot revive a refused holder', async () => {
      assert.ok(freshLift(await refusal(() => f.turn())));
      assert.equal(f.calls.length, 0);
    });
  });

  await test('owner refresh-token-only rotation does not change the access snapshot', async () => {
    const refreshed = fixture();
    const initial = auth('initial');
    refreshed.setOwner({ ...initial, tokens: { ...initial.tokens, refresh_token: 'rotated-owner-only' } });
    await refreshed.turn();
    assert.deepEqual(refreshed.calls, ['turn/start']);
  });

  for (const replaceOwner of [true, false]) {
    const files = replaceOwner ? 'both snapshots' : 'only the private snapshot';
    await test(`rewriting ${files} cannot replace the original holder access`, async () => {
      const current = fixture();
      if (replaceOwner) current.setOwner(updated);
      writeFileSync(current.privateFile, participantAuthSnapshot(JSON.stringify(updated), current.ownerHome));
      assert.ok(freshLift(await refusal(() => current.turn())));
      assert.equal(current.calls.length, 0);
    });
  }

  await test(`access changes during the active turn`, async (t) => {
    const active = fixture();
    await active.turn({ busy: true });
    await t.test('active steering with unchanged credentials stays available', () =>
      assert.equal(active.calls.join(), 'turn/start'),
    );
    active.calls.length = 0;
    const activeBefore = readFileSync(active.privateFile, 'utf8');
    active.setOwner(updated);
    await t.test('active turn refuses changed credentials before writing or reloading them', async () => {
      assert.match(String(await refusal(() => active.turn({ busy: true }))), /active turn/);
      assert.equal(readFileSync(active.privateFile, 'utf8'), activeBefore);
      assert.equal(active.calls.length, 0);
    });
    await t.test('ending the active turn does not revive a changed owner snapshot', async () => {
      assert.ok(freshLift(await refusal(() => active.turn())));
      assert.equal(active.calls.length, 0);
    });
  });

  for (const [name, replacement] of [
    ['another ChatGPT account', { ...updated, tokens: { ...updated.tokens, account_id: 'other-account' } }],
    ['unknown ChatGPT account', { ...updated, tokens: { ...updated.tokens, account_id: undefined } }],
    ['another auth mode', { auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-api' }],
  ]) {
    await test(`${name} refuses before replacing credentials or calling account/read`, async () => {
      const identity = fixture();
      const original = readFileSync(identity.privateFile, 'utf8');
      identity.setOwner(replacement);
      const reason = await refusal(() => identity.turn());
      assert.match(String(reason), /identity/);
      assert.ok(freshLift(reason));
      assert.equal(identity.calls.length, 0);
      assert.equal(readFileSync(identity.privateFile, 'utf8'), original);
    });
  }

  for (const [label, exp] of [
    ['expired', now - 10],
    ['near-expiry', now + 300],
    ['unknown-expiry', undefined],
  ]) {
    await test(`${label} owner access refuses without writing or performing owner refresh`, async () => {
      const expiry = fixture();
      const untouched = readFileSync(expiry.privateFile, 'utf8');
      expiry.setOwner({
        ...updated,
        tokens: {
          ...updated.tokens,
          access_token: exp === undefined ? 'malformed-fixture-token' : token('changed', exp),
        },
      });
      const reason = await refusal(() => expiry.turn());
      assert.match(String(reason), /expires|expiry/);
      assert.ok(freshLift(reason));
      assert.equal(expiry.calls.length, 0);
      assert.equal(readFileSync(expiry.privateFile, 'utf8'), untouched);
    });
  }
  await test(`owner auth disappears and returns`, async (t) => {
    const missing = fixture();
    rmSync(missing.ownerFile);
    await t.test('missing owner auth refuses stale private credentials', async () => {
      const missingMessage = await refusal(() => missing.turn());
      assert.match(String(missingMessage), /missing/);
      assert.ok(freshLift(missingMessage));
      assert.equal(missing.calls.length, 0);
    });
    missing.setOwner(auth('initial'));
    await t.test('restoring missing owner auth still requires a fresh lift', async () => {
      assert.ok(freshLift(await refusal(() => missing.turn())));
      assert.equal(missing.calls.length, 0);
    });
  });
  await test(`private auth disappears`, async (t) => {
    const missingPrivate = fixture();
    rmSync(missingPrivate.privateFile);
    await t.test('missing private auth cannot be recreated inside a running holder', async () => {
      assert.ok(freshLift(await refusal(() => missingPrivate.turn())));
      assert.equal(missingPrivate.calls.length, 0);
    });
  });
  await test(`API-key rotation`, async (t) => {
    const api = fixture({ auth_mode: 'apikey', OPENAI_API_KEY: 'old-fixture-key' });
    await api.turn();
    await t.test('unchanged API-key snapshot admits a turn without JWT expiry rules', () =>
      assert.equal(api.calls.join(), 'turn/start'),
    );
    api.calls.length = 0;
    api.setOwner({ auth_mode: 'apikey', OPENAI_API_KEY: 'new-fixture-key' });
    await t.test('API-key changes also require a fresh lift without changing the private file', async () => {
      assert.ok(freshLift(await refusal(() => api.turn())));
      assert.equal(api.calls.length, 0);
      assert.equal(JSON.parse(readFileSync(api.privateFile)).OPENAI_API_KEY, 'old-fixture-key');
    });
  });
  await test(`owner file appears after environment-based launch`, async (t) => {
    const absent = fixture(null);
    await absent.turn();
    await t.test('without auth files an environment API-key participant needs no snapshot reload', () =>
      assert.equal(absent.calls.join(), 'turn/start'),
    );
    absent.calls.length = 0;
    absent.setOwner(auth('initial'));
    await t.test('auth appearing after holder creation requires a fresh lift', async () => {
      assert.ok(freshLift(await refusal(() => absent.turn())));
      assert.equal(absent.calls.length, 0);
    });
  });
  await test(`malformed owner file`, async (t) => {
    const malformed = fixture();
    writeFileSync(malformed.ownerFile, 'broken-json-secret-fixture');
    await t.test('malformed owner auth refuses without exposing file contents', async () => {
      const malformedMessage = await refusal(() => malformed.turn());
      assert.match(String(malformedMessage), /valid auth JSON/);
      assert.ok(freshLift(malformedMessage));
      assert.ok(!malformedMessage.includes('secret-fixture'));
      assert.equal(malformed.calls.length, 0);
    });
  });
  await test('current authentication documentation requires a fresh lift after changed owner access', () => {
    assert.ok(
      readFileSync('README.md', 'utf8').includes('the holder refuses changed owner access and requires a fresh lift'),
    );
    assert.ok(
      readFileSync('docs/reference/03-cli.md', 'utf8').includes(
        'Long-lived holders refuse changed owner access before the next model input',
      ),
    );
    assert.ok(
      readFileSync('docs/reference/05-drivers.md', 'utf8').includes(
        'A changed owner sign-in/access snapshot requires a fresh lift before another model turn.',
      ),
    );
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
