import './home.mjs';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail } from './console.mjs';

const SB = makeSandbox('promptobus-owner-gate-');
const ROOT = realpathSync(SB);
const HOME = path.join(ROOT, '.promptobus');

const store = await import('../lib/store.js');
const { dismiss } = await import('../lib/dismiss.js');
const { stop } = await import('../lib/stop.js');
const { done } = await import('../lib/done.js');
// Imported here and not later: `lib/drivers.js` binds the real resolver at import, and it
// would take the seam below with it.
const { resolveSessionIdentity } = await import('../lib/drivers.js');

writeFileSync(path.join(ROOT, 'AGENTS.md'), '# stand\n');
writeHostConfig(ROOT);

const OWNER = 'sess-hozyain';
const FOREIGN = 'sess-sosed';
const WORKER = 'worker:api';

const APPROVER = 'sess-approver';
const REVIEWER = 'reviewer:api';
let serial = 0;

function task(owner = OWNER, approvers = {}) {
  const id = `gate-${++serial}-t20260913-100000`;
  store.createTask(HOME, { id, title: 'gate', owner });
  const add = (address, fields) => store.upsertParticipant(HOME, id, store.participantRecord(address, fields));
  add(WORKER, { mode: 'attached', name: `sess-${id}` });
  for (const [slug, sessionId] of Object.entries(approvers)) {
    add(
      `approver:${slug}`,
      sessionId ? { harness: 'claude', mode: 'managed', sessionRef: `ref-${slug}`, sessionId } : { mode: 'attached' },
    );
  }
  return id;
}

function treeOf(id) {
  const dir = path.join(HOME, 'tasks', id);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return path.relative(dir, file) + ':' + createHash('sha256').update(readFileSync(file)).digest('hex');
    })
    .sort();
}

const as = (id) => store.bindSessionIdentity(() => ({ id }));
const ownership = (id) => store.ownership(HOME, id, store.ORCHESTRATOR, store.sessionIdentity());

for (const [owner, caller, right, allowed] of [
  [OWNER, null, 'no-identity', false],
  [OWNER, FOREIGN, 'foreign', false],
  [OWNER, OWNER, 'owner', true],
  [null, OWNER, 'ownerless', true],
  [null, null, 'no-identity', false],
]) {
  test(`owner ${owner}, caller ${caller}: ${right}`, () => {
    as(caller);
    const id = task(owner);
    const decision = ownership(id);
    assert.partialDeepStrictEqual(decision, { right, allowed, owner, gated: right === 'foreign' });
    if (caller) return;
    const line = store.noIdentityMailboxLine(HOME, id, decision);
    assert.ok(line.includes('A copy is below; the originals stayed in the mailbox.'), line);
    assert.doesNotMatch(line, /owner's mailbox|FOREIGN MAILBOX/);
    if (!owner) return assert.match(line, /records no mailbox owner/);
    const meta = store.readTask(HOME, id);
    assert.ok(line.startsWith(store.unprovenOwnerLine(HOME, meta, decision)), line);
    assert.match(line, /carries no session identity/);
    assert.ok(line.includes(store.ownerRoute(HOME, meta, decision, 'the promptobus_mailbox tool')), line);
  });
}

test('worker address grants no rights and cannot produce an owner refusal', () => {
  const id = task();
  const other = store.ownership(HOME, id, WORKER, OWNER);
  assert.partialDeepStrictEqual(other, { allowed: false, right: 'other-address', gated: false });
  const meta = store.readTask(HOME, id);
  for (const render of [store.unprovenOwnerLine, store.ownerRoute]) {
    assert.throws(
      () => render(HOME, meta, other, 'promptobus done'),
      (e) => {
        assert.match(e.message, /owner gate only/);
        assert.doesNotMatch(e.message, /records no mailbox owner/);
        return true;
      },
    );
  }
  assert.equal(store.noIdentityMailboxLine(HOME, id, other), null);
});

async function refusal(id, call) {
  const before = treeOf(id);
  const { failed, out } = await expectFail(call);
  assert.equal(failed, true, out);
  assert.deepEqual(treeOf(id), before);
  return out;
}

const close = (task) => done(ROOT, { task, snapshot: () => ({}) });
for (const [name, run] of Object.entries({
  done: close,
  stop: (task) => stop(ROOT, { task }),
  dismiss: (task) => dismiss(ROOT, { task }),
})) {
  for (const caller of [null, FOREIGN]) {
    test(`${name} refuses ${caller ?? 'anonymous'} without writes`, async () => {
      const id = task();
      as(caller);
      const out = await refusal(id, () => run(id));
      assert.ok(out.includes(OWNER), out);
      if (caller) {
        assert.match(out, /is bound to session/);
        assert.ok(out.includes(FOREIGN), out);
      } else {
        assert.match(out, /carries no session identity/);
        assert.doesNotMatch(out, /mailbox \{claim: true\}/);
      }
    });
  }
  if (name !== 'done')
    test(`${name} admits owner to address validation`, async () => {
      as(OWNER);
      const id = task();
      assert.match(await refusal(id, () => run(id)), /name the participant address/);
    });
}

test('recorded approver can dismiss worker and reviewer and pass stop, but cannot close', async () => {
  const id = task(OWNER, { api: APPROVER });
  store.upsertParticipant(
    HOME,
    id,
    store.participantRecord(REVIEWER, { harness: 'claude', mode: 'attached', name: `rev-${id}` }),
  );
  as(APPROVER);
  for (const address of [WORKER, REVIEWER]) {
    assert.match(await capture(() => dismiss(ROOT, { task: id, address })), /dismissed from watch/);
  }
  assert.match(await refusal(id, () => stop(ROOT, { task: id })), /name the participant address/);
  assert.match(await refusal(id, () => close(id)), /is bound to session/);
  assert.equal(store.readTask(HOME, id).status, 'active');
});

test('anonymous stop does not disclose the approver session', async () => {
  const id = task(OWNER, { api: APPROVER });
  as(null);
  const out = await refusal(id, () => stop(ROOT, { task: id, address: WORKER }));
  assert.match(out, /carries no session identity/);
  assert.doesNotMatch(out, /is on record under/);
});

for (const records of [{ api: APPROVER }, { api: null }, { api: APPROVER, net: null }]) {
  test(`foreign dismiss explains each approver proof: ${JSON.stringify(records)}`, async () => {
    const id = task(OWNER, records);
    as(FOREIGN);
    const out = await refusal(id, () => dismiss(ROOT, { task: id, address: WORKER }));
    assert.match(out, /is bound to session/);
    assert.match(out, /mailbox \{claim: true\}/);
    for (const session of [OWNER, FOREIGN]) assert.ok(out.includes(session), out);
    if (!records.api) assert.doesNotMatch(out, /is on record under/);
    for (const [slug, session] of Object.entries(records)) {
      const reason = session ? `is on record under ${session}` : 'carries no session of its own';
      assert.ok(out.includes(`approver:${slug} ${reason}`), out);
      if (!session) assert.ok(!out.includes(`approver:${slug} is on record under`), out);
    }
  });
}

test('ownerless dismiss requires any named session', async () => {
  const id = task(null);
  const call = () => dismiss(ROOT, { task: id, address: WORKER });
  as(null);
  const out = await refusal(id, call);
  assert.match(out, /records no mailbox owner/);
  assert.match(out, /carries no session identity/);
  assert.match(out, /from any session that names itself/);
  assert.doesNotMatch(out, /from the session that owns the task/);
  as(OWNER);
  assert.match(capture(call), /dismissed from watch/);
});

test('done and mailbox distinguish competing identities from missing identity', async (t) => {
  const id = task();
  const env = process.env;
  t.after(() => {
    process.env = env;
    as(OWNER);
  });
  process.env = { ...env, CLAUDE_CODE_SESSION_ID: 'parent-session', CODEX_THREAD_ID: 'own-thread' };
  store.bindSessionIdentity(resolveSessionIdentity);
  const out = await refusal(id, () => close(id));
  assert.match(out, /removing it answers/);
  assert.doesNotMatch(out, /from the session that owns the task/);
  const decision = ownership(id);
  assert.equal(decision.right, 'no-identity');
  const mailbox = store.noIdentityMailboxLine(HOME, id, decision);
  assert.match(mailbox, /A copy is below; the originals stayed/);
  for (const line of [out, mailbox]) {
    assert.match(line, /CLAUDE_CODE_SESSION_ID/);
    assert.match(line, /CODEX_THREAD_ID/);
    assert.match(line, /Clear the environment down to one identity variable/);
    assert.doesNotMatch(line, /carries no session identity/);
  }
});

test('owner closes the task after the gate admits the session', async () => {
  as(OWNER);
  const id = task();
  const out = await capture(() => done(ROOT, { task: id, snapshot: () => ({}), 'keep-sessions': true }));
  assert.match(out, /closed/);
  assert.equal(store.readTask(HOME, id).status, 'done');
});
