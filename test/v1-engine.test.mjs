// Engine protocol v1: the task and participants, fan-out with recovery, mailbox
// and history, content-addressed artifacts, isolation of the damaged.
//
// There is no CLI, no workspace, no harness here at all — and that is the
// subject of the check on a par with the rest: core must work without them.
// Everything the engine knows about the outside world arrives as two open
// arguments — the root and the routing policy.
// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ERROR_CODES,
  inspectStoreMigrationState,
  MECHANISM_VERSION_FIELD,
  MESSAGE_TYPES,
  MESSAGE_TYPES_V1,
  openEngine,
  PromptobusError,
  validate,
} from '../dist/index.js';
// The only deep import in the suite, and it is needed by exactly one check
// below: `commitIntent` accepts a ready record, that is it lets the id be
// named in advance, while through `openEngine` the engine assembles it
// itself with a random tail. The package does not export this module —
// it has three entry points, and the check does not extend them.
import { commitIntent } from '../dist/v1/messages.js';
import { writeTask } from '../dist/v1/store.js';

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-v1-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const CAPS = { spawn: true, attach: true, activation: 'push', inspect: true, stop: true };

// The role is declared as a FIELD, not derived from the id: `w-api` is a
// worker here only because that is what the record says. That is what v1
// separates compared to the `worker:<slug>` address.
const person = (id, role, extra = {}) => ({
  id,
  role,
  harness: 'fake',
  mode: 'managed',
  sessionRef: `sess-${id}`,
  capabilities: CAPS,
  metadata: {},
  ...extra,
});

// Stand-in policy: the sample "worker → worker is forbidden" policy lives at
// the adapter; here it stands as a specimen — core does not know its own roles.
const noWorkerToWorker = (sender, recipient) =>
  sender.role === 'worker' && recipient.role === 'worker'
    ? { deny: true, reason: 'workers must not write to each other' }
    : { allow: true };

const allowAll = () => ({ allow: true });

// Unclosed fan-outs of the task. Intent records are counted, not the
// directory contents: next to each sits the owner lease `<id>.owner`.
const openIntents = (dir) => readdirSync(dir).filter((n) => n.endsWith('.json'));

let sandboxes = 0;
function sandbox() {
  sandboxes += 1;
  const root = path.join(SB, `root-${sandboxes}`);
  mkdirSync(root, { recursive: true });
  return root;
}

// The clock steps one second per call: message ids sort by send order, and
// run stamps do not depend on how fast the machine is.
function clock(from = '2026-09-02T10:00:00.000Z') {
  let ms = Date.parse(from);
  return () => {
    ms += 1000;
    return new Date(ms);
  };
}

/** A task with an owner and two workers. The owner is a participant too, with a harness and a mode. */
function taskWith(engine, id = 'demo-t20260902-100000') {
  engine.createTask({ id, title: 'demo', owner: person('owner', 'orchestrator', { mode: 'attached' }) });
  engine.addParticipant(id, person('w-api', 'worker'));
  engine.addParticipant(id, person('w-docs', 'worker'));
  return id;
}

function open(root, options = {}) {
  return openEngine({ root, policy: allowAll, now: clock(), ...options });
}

// An engine refusal: the code, not a parse of the text. Human text is the
// adapter's business, and checking it here would pin the suite to something
// that is not in the contract.
function refusal(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

test('a consumer can import the public SendSyncInput type from promptobus', () => {
  const dir = path.join(SB, 'send-sync-input-consumer');
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  symlinkSync(ROOT, path.join(dir, 'node_modules', 'promptobus'), 'dir');
  writeFileSync(
    path.join(dir, 'consumer.mts'),
    [
      "import type { SendSyncInput } from 'promptobus';",
      'const input: SendSyncInput = {',
      "  from: 'owner',",
      "  to: ['worker:api'],",
      "  type: 'task',",
      "  body: 'compile the public contract',",
      '};',
      'void input;',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(dir, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        files: ['consumer.mts'],
      },
      null,
      2,
    )}\n`,
  );

  const compiled = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--project', path.join(dir, 'tsconfig.json')],
    { encoding: 'utf8' },
  );
  assert.equal(compiled.status, 0, `consumer compile failed:\n${compiled.stdout}${compiled.stderr}`);
});

async function refusalAsync(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return null;
}

// ── Opening the engine ───────────────────────────────────────────────────────────────────

test('a routing policy is required at open, not at the first send', () => {
  const e = refusal(() => openEngine({ root: sandbox() }));
  assert.ok(e instanceof PromptobusError);
  assert.equal(e.code, 'policy-required');
  // A refusal before the first send is the whole point: an engine whose rule
  // appears later lets everything through until then.
  assert.equal(refusal(() => openEngine({ root: sandbox(), policy: 'no' })).code, 'policy-required');
});

test('the store sits in <root>/.promptobus, and the package does not search for the root', () => {
  const root = sandbox();
  assert.equal(open(root).home, path.join(root, '.promptobus'));
});

// ── The task and participants ────────────────────────────────────────────────────────────────

test('the task owner is a participant too: harness, mode, sessionRef, and capabilities', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const meta = engine.readTask(id);
  const owner = meta.participants.find((p) => p.id === meta.owner);
  assert.equal(meta.owner, 'owner');
  assert.equal(owner.harness, 'fake');
  assert.equal(owner.mode, 'attached');
  assert.equal(owner.sessionRef, 'sess-owner');
  assert.deepEqual(owner.capabilities, CAPS);
});

test('a participant without a harness is not created: v1 has no fallback at all', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const { harness, ...noHarness } = person('w-null', 'worker');
  const e = refusal(() => engine.addParticipant(id, noHarness));
  assert.equal(e.code, 'schema-invalid');
  assert.deepEqual(
    engine.readTask(id).participants.map((p) => p.id),
    ['owner', 'w-api', 'w-docs'],
  );
});

test('updating a participant is a field patch, not a whole-record replace', async (t) => {
  // The legacy `upsertParticipant` invariant ("the second call must put the
  // same record back") is not repeated in v1: there, a caller appending one
  // field silently lost the fields of the first call.
  const engine = open(sandbox());
  const id = taskWith(engine);
  engine.patchParticipant(id, 'w-api', { metadata: { repo: 'ns/repo' } });
  engine.patchParticipant(id, 'w-api', { sessionRef: 'sess-restarted' });
  const p = engine.readTask(id).participants.find((x) => x.id === 'w-api');
  await t.test('patch: the field of the first call survived the second', () => {
    assert.deepEqual(p.metadata, { repo: 'ns/repo' });
    assert.equal(p.sessionRef, 'sess-restarted');
    assert.equal(p.harness, 'fake');
  });
  await t.test('patch: a schema-breaking one refuses BEFORE the journal write', () => {
    const before = readFileSync(path.join(engine.home, 'tasks', id, 'task.json'), 'utf8');
    assert.equal(refusal(() => engine.patchParticipant(id, 'w-api', { mode: 'detached' })).code, 'schema-invalid');
    assert.equal(readFileSync(path.join(engine.home, 'tasks', id, 'task.json'), 'utf8'), before);
  });
});

test('the owner changes only by an explicit claim and returns the previous one', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  assert.equal(engine.claimOwner(id, 'w-api'), 'owner');
  assert.equal(engine.readTask(id).owner, 'w-api');
  // A claim on a participant who is not in the task is a refusal, not a
  // quiet change of owner.
  assert.equal(refusal(() => engine.claimOwner(id, 'w-none')).code, 'participant-not-found');
});

test('exactly one creates a task with the same id', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const e = refusal(() => engine.createTask({ id, title: 'second', owner: person('owner', 'orchestrator') }));
  assert.equal(e.code, 'task-exists');
  assert.equal(engine.readTask(id).title, 'demo');
});

test('a child has one root, one teamlead session, and blocks closing the root while active', () => {
  const engine = open(sandbox());
  const root = 'tree-root-t20260926-100000';
  const child = 'tree-child-t20260926-100001';
  engine.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  const owner = person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } });
  const teamlead = person('teamlead-api', 'teamlead', { metadata: { sessionId: 'lead-session' } });
  const created = engine.createTask({ id: child, title: 'child', parent: root, owner, teamlead });
  assert.equal(created.parent, root);
  assert.equal(engine.readTask(root).participants.find((p) => p.id === teamlead.id)?.metadata.childTask, child);
  assert.equal(
    engine.readTask(root).participants.find((p) => p.id === teamlead.id)?.metadata.sessionId,
    'lead-session',
  );
  assert.equal(engine.readTask(child).participants[0].metadata.owner, 'lead-session');
  assert.equal(refusal(() => engine.closeTask(root)).code, 'task-active');
  assert.match(refusal(() => engine.closeTask(root)).message, new RegExp(child));
  assert.equal(
    refusal(() =>
      engine.createTask({
        id: 'third-level',
        title: 'third',
        parent: child,
        owner,
        teamlead: person('teamlead-next', 'teamlead', { metadata: { sessionId: 'lead-session' } }),
      }),
    ).code,
    'schema-invalid',
  );
  assert.equal(
    refusal(() =>
      engine.createTask({
        id: 'wrong-session',
        title: 'wrong',
        parent: root,
        owner,
        teamlead: person('teamlead-wrong', 'teamlead', {
          metadata: { owner: 'lead-session', sessionId: 'another-session' },
        }),
      }),
    ).code,
    'schema-invalid',
  );
  assert.equal(validate('task', { ...created, parent: child }).ok, false);
  engine.closeTask(child);
  assert.equal(engine.readTask(root).participants.find((p) => p.id === teamlead.id)?.metadata.childTask, child);
  assert.equal(engine.closeTask(root).status, 'done');
});

test('recovery names and completes a child link interrupted between journal writes', () => {
  const rootDir = sandbox();
  const seed = open(rootDir, { recover: false });
  const root = 'link-root-t20260926-110000';
  const child = 'link-child-t20260926-110001';
  seed.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  const interrupted = open(rootDir, {
    recover: false,
    faults: (step) => {
      if (step === 'task-link') throw new Error('injected crash between journals');
    },
  });
  assert.throws(
    () =>
      interrupted.createTask({
        id: child,
        title: 'child',
        parent: root,
        owner: person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } }),
        teamlead: person('teamlead-link', 'teamlead', { metadata: { sessionId: 'lead-session' } }),
      }),
    /injected crash/,
  );
  assert.equal(seed.readTask(child).parent, root);
  assert.equal(seed.readTask(root).participants.length, 1);
  const healed = open(rootDir, { recover: false });
  const report = healed.recover();
  assert.deepEqual(report.links, [{ parent: root, child, childCreated: false, teamleadRegistered: true }]);
  assert.deepEqual(report.linkFailures, []);
  assert.equal(healed.readTask(root).participants[1].metadata.childTask, child);
  assert.deepEqual(healed.recover().links, []);
});

test('recovery publishes a complete child journal after interruption before first publication', () => {
  const rootDir = sandbox();
  const seed = open(rootDir, { recover: false });
  const root = 'publish-root-t20260926-110000';
  const child = 'publish-child-t20260926-110001';
  seed.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  const interrupted = open(rootDir, {
    recover: false,
    faults: (step) => {
      if (step === 'task-link-publish') throw new Error('interrupted before child publish');
    },
  });
  assert.throws(
    () =>
      interrupted.createTask({
        id: child,
        title: 'child',
        parent: root,
        owner: person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } }),
        teamlead: person('teamlead-publish', 'teamlead', { metadata: { sessionId: 'lead-session' } }),
      }),
    /interrupted before child publish/,
  );
  assert.equal(existsSync(seed.taskFile(child)), false);
  const report = seed.recover();
  assert.deepEqual(report.links, [{ parent: root, child, childCreated: true, teamleadRegistered: true }]);
  assert.equal(seed.readTask(child).parent, root);
});

test('an unfinished child link reserves its teamlead address until recovery', () => {
  const rootDir = sandbox();
  const engine = open(rootDir, { recover: false });
  const root = 'reserve-root-t20260926-110000';
  const first = 'reserve-first-t20260926-110001';
  const second = 'reserve-second-t20260926-110002';
  engine.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  const owner = person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } });
  const teamlead = person('teamlead-reserve', 'teamlead', { metadata: { sessionId: 'lead-session' } });
  const interrupted = open(rootDir, {
    recover: false,
    faults: (step) => {
      if (step === 'task-link') throw new Error('interrupted link');
    },
  });
  assert.throws(
    () => interrupted.createTask({ id: first, title: 'first', parent: root, owner, teamlead }),
    /interrupted link/,
  );
  const denied = refusal(() => engine.createTask({ id: second, title: 'second', parent: root, owner, teamlead }));
  assert.equal(denied.code, 'task-active');
  assert.match(denied.message, new RegExp(first));
  assert.deepEqual(engine.recover().links, [
    {
      parent: root,
      child: first,
      childCreated: false,
      teamleadRegistered: true,
    },
  ]);
  assert.equal(
    refusal(() => engine.createTask({ id: second, title: 'second', parent: root, owner, teamlead })).code,
    'participant-exists',
  );
});

test('a malformed child-link envelope is isolated while a healthy link recovers', () => {
  const rootDir = sandbox();
  const engine = open(rootDir, { recover: false });
  const root = 'broken-link-root-t20260926-110000';
  const child = 'z-healthy-link-t20260926-110001';
  engine.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  const interrupted = open(rootDir, {
    recover: false,
    faults: (step) => {
      if (step === 'task-link') throw new Error('interrupted link');
    },
  });
  assert.throws(
    () =>
      interrupted.createTask({
        id: child,
        title: 'child',
        parent: root,
        owner: person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } }),
        teamlead: person('teamlead-healthy', 'teamlead', { metadata: { sessionId: 'lead-session' } }),
      }),
    /interrupted link/,
  );
  writeFileSync(path.join(engine.home, 'tasks', root, 'links', 'a-null.json'), 'null\n');
  const report = engine.recover();
  assert.deepEqual(
    report.linkFailures.map((entry) => entry.child),
    ['a-null'],
  );
  assert.match(report.linkFailures[0].note, /not an object/);
  assert.deepEqual(
    report.links.map((entry) => entry.child),
    [child],
  );
  assert.equal(engine.readTask(child).parent, root);
  assert.equal(engine.readTask(root).participants.length, 2);
});

test('a root with children cannot gain a parent after creation', () => {
  const engine = open(sandbox(), { recover: false });
  const root = 'immutable-root-t20260926-110000';
  engine.createTask({ id: root, title: 'root', owner: person('owner', 'orchestrator') });
  engine.createTask({
    id: 'immutable-child-t20260926-110001',
    title: 'child',
    parent: root,
    owner: person('owner', 'orchestrator', { metadata: { owner: 'lead-session' } }),
    teamlead: person('teamlead-immutable', 'teamlead', { metadata: { sessionId: 'lead-session' } }),
  });
  const stored = engine.readTask(root);
  const proposed = { ...stored, parent: 'another-root', participants: [stored.participants[0]] };
  assert.equal(refusal(() => writeTask(engine.home, proposed, () => new Date())).code, 'schema-invalid');
  assert.equal(engine.readTask(root).parent, undefined);
  assert.equal(engine.readTask(root).participants.length, 2);
});

// ── Fan-out prevalidation ─────────────────────────────────────────────────────────────

test('the public message-type list cannot be extended into either v1 validator', async (t) => {
  const injected = 'injected';
  const engine = open(sandbox());
  const id = taskWith(engine);
  let mutation = null;
  try {
    MESSAGE_TYPES.push(injected);
  } catch (e) {
    mutation = e;
  }

  const verdict = validate('message', {
    protocolVersion: 1,
    id: '20260902T100001000-0001-abcdef',
    task: id,
    sender: 'owner',
    recipients: ['w-api'],
    type: injected,
    body: 'foreign type',
    ts: '2026-09-02T10:00:01.000Z',
  });
  const sendError = await refusalAsync(() =>
    engine.send(id, {
      from: 'owner',
      to: ['w-api'],
      type: injected,
      body: 'foreign type',
    }),
  );
  if (MESSAGE_TYPES.at(-1) === injected) MESSAGE_TYPES.pop();

  await t.test('the public aliases are one frozen object and push throws', () => {
    assert.equal(MESSAGE_TYPES, MESSAGE_TYPES_V1);
    assert.equal(Object.isFrozen(MESSAGE_TYPES), true, 'MESSAGE_TYPES is mutable at runtime');
    assert.ok(mutation instanceof TypeError, 'MESSAGE_TYPES.push did not throw TypeError');
  });
  await t.test('the record validator still rejects the injected type', () => {
    assert.equal(verdict.ok, false, 'the injected type reached the record validator');
    assert.equal(verdict.at, 'type');
  });
  await t.test('the engine validator still rejects the injected type before a write', () => {
    assert.ok(sendError instanceof PromptobusError, 'the engine accepted the injected type');
    assert.equal(sendError.code, 'message-type-unknown');
    assert.equal(engine.unread(id, 'w-api'), 0);
  });
});

test('prevalidation: an empty list, duplicates, an unknown addressee, and a foreign type', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const cases = [
    ['recipients-empty', { from: 'owner', to: [], type: 'task', body: 'a' }],
    ['recipients-duplicate', { from: 'owner', to: ['w-api', 'w-api'], type: 'task', body: 'a' }],
    ['participant-not-found', { from: 'owner', to: ['w-none'], type: 'task', body: 'a' }],
    ['participant-not-found', { from: 'w-none', to: ['w-api'], type: 'task', body: 'a' }],
    ['message-type-unknown', { from: 'owner', to: ['w-api'], type: 'notify', body: 'a' }],
    ['schema-invalid', { from: 'owner', to: ['w-api'], type: 'task', body: '' }],
    ['schema-invalid', { from: 'owner', to: ['w-api'], type: 'artifact', body: 'record attached' }],
  ];
  for (const [code, input] of cases) {
    await t.test(`prevalidation: ${code} on ${JSON.stringify(input.to)} ${input.type}`, async () => {
      const e = await refusalAsync(() => engine.send(id, input));
      assert.equal(e.code, code);
    });
  }
  await t.test('prevalidation: not one refusal touched the store', () => {
    assert.equal(engine.unread(id, 'w-api'), 0);
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'messages')));
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'intents')));
  });
});

// The invariant is held at the WRITE and nowhere else. Held in `validate` it would be
// retroactive: `readRecord` isolates a schema-invalid record into `broken/inbox`, so journals
// already holding this shape would stop delivering it.
test('type=artifact carries a file at the write, and a record already written without one still reads', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);

  await t.test('sendSync refuses type=artifact with no file, and the refusal names the field', () => {
    const e = refusal(() =>
      engine.sendSync(id, { from: 'owner', to: ['w-api'], type: 'artifact', body: 'record attached' }),
    );
    assert.ok(e instanceof PromptobusError, String(e));
    assert.equal(e.code, 'schema-invalid');
    assert.match(e.message, /artifact/);
  });

  await t.test('the refusal touched nothing — no message, no intent, no unread', () => {
    assert.equal(engine.unread(id, 'w-api'), 0);
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'messages')));
  });

  // `linkArtifact` satisfies the invariant without a second blob: `finish` writes it into the
  // record's `artifact` field, so the message names a file that is already in the task.
  await t.test('linkArtifact is the other way to carry one, and the record gets its id', () => {
    const src = path.join(SB, 'linked-record.json');
    writeFileSync(src, '{"schemaVersion":1}\n');
    const first = engine.sendSync(id, {
      from: 'owner',
      to: ['w-api'],
      type: 'artifact',
      body: 'record',
      artifact: { path: src },
    });
    assert.ok(first.artifact?.id, 'the attachment did not land');
    const second = engine.sendSync(id, {
      from: 'owner',
      to: ['w-docs'],
      type: 'artifact',
      body: 'the same record, without a second blob',
      linkArtifact: first.artifact.id,
    });
    assert.equal(second.message.type, 'artifact');
    assert.equal(second.message.artifact, first.artifact.id);
    assert.equal(second.artifact, null, 'linking must not stash a second blob');
    assert.equal(engine.listArtifacts(id).artifacts.length, 1, 'a second artifact record was written');
    assert.equal(engine.read(id, 'w-docs').messages[0].artifact, first.artifact.id);
    engine.read(id, 'w-api');
  });

  // The id is CHECKED, not trusted: one of the right shape naming nothing would write exactly
  // the message this task exists against — a record claiming an attachment it does not carry.
  await t.test('a linkArtifact id that names nothing in this task is refused, and the refusal names it', () => {
    const ghost = '20260902T101112345-0009-ffffff';
    const before = engine.listArtifacts(id).artifacts.length;
    const e = refusal(() =>
      engine.sendSync(id, {
        from: 'owner',
        to: ['w-api'],
        type: 'artifact',
        body: 'a link into the void',
        linkArtifact: ghost,
      }),
    );
    assert.ok(e instanceof PromptobusError, String(e));
    assert.equal(e.code, 'artifact-not-found');
    assert.match(e.message, new RegExp(ghost));
    assert.equal(engine.unread(id, 'w-api'), 0, 'the refusal delivered a message');
    assert.equal(engine.listArtifacts(id).artifacts.length, before);
  });

  // Presence is asked without READING: `readArtifact` sets a corrupt record aside, and
  // prevalidation must leave the task exactly as it found it.
  await t.test('a link to a record that is on disk but corrupt is not set aside by prevalidation', () => {
    const metas = engine.listArtifacts(id).artifacts;
    const victim = metas[metas.length - 1].id;
    const file = path.join(engine.home, 'tasks', id, 'artifacts', `${victim}.json`);
    const attic = path.join(engine.home, 'tasks', id, 'broken', 'artifacts');
    writeFileSync(file, '{"schemaVersion": 1, "id": "cut off');

    engine.sendSync(id, {
      from: 'owner',
      to: ['w-api'],
      type: 'artifact',
      body: 'a link to a broken record',
      linkArtifact: victim,
    });
    assert.ok(existsSync(file), 'prevalidation moved the record out of the task');
    assert.ok(!existsSync(attic), 'prevalidation created the broken/artifacts attic');

    // The classification is the READER's, and it is the read that sets the record aside.
    const e = refusal(() => engine.readArtifact(id, victim));
    assert.ok(e instanceof PromptobusError, String(e));
    assert.equal(e.code, 'schema-invalid');
    assert.ok(!existsSync(file) && existsSync(attic), 'the reader did not set the corrupt record aside');
    engine.read(id, 'w-api');
  });

  // A record of the shape a previous release wrote, put into the store directly — that is
  // what sits in live journals, and no send can produce it any more.
  const sent = engine.sendSync(id, { from: 'owner', to: ['w-api'], type: 'status', body: 'will become an artifact' });
  const box = engine.inboxPath(id, 'w-api');
  const ref = path.join(box, `${sent.message.id}.json`);
  const canon = path.join(engine.home, 'tasks', id, 'messages', `${sent.message.id}.json`);
  const asWritten = { ...JSON.parse(readFileSync(canon, 'utf8')), type: 'artifact' };
  rmSync(ref, { force: true });
  rmSync(canon, { force: true });
  writeFileSync(canon, `${JSON.stringify(asWritten)}\n`);
  linkSync(canon, ref);

  await t.test('peek reads the old shape as written and does not set it aside', () => {
    const { messages, broken } = engine.peek(id, 'w-api');
    assert.equal(broken.length, 0, broken.map((b) => `${b.name} ${b.code}`).join(' | '));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'artifact');
    assert.equal(Object.hasOwn(messages[0], 'artifact'), false);
    assert.ok(
      !existsSync(path.join(engine.home, 'tasks', id, 'broken', 'inbox', 'w-api')),
      'the record was isolated into broken/inbox',
    );
  });

  await t.test('read delivers it too — the mailbox is not stopped by a record of the old shape', () => {
    const { messages, broken } = engine.read(id, 'w-api');
    assert.equal(broken.length, 0, broken.map((b) => `${b.name} ${b.code}`).join(' | '));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].body, 'will become an artifact');
  });
});

test('validated inbox inspection retains damaged refs and reports read refusals on every retry', () => {
  let refuse = false;
  const engine = openEngine({
    root: sandbox(),
    policy: allowAll,
    faults: (step, info) => {
      if (refuse && step === 'inbox-read' && info.mode === 'inspect')
        throw Object.assign(new Error('Injected read refusal'), { code: 'EACCES' });
    },
  });
  const id = taskWith(engine);
  const sent = engine.sendSync(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'Actual assignment' });
  const ref = path.join(engine.inboxPath(id, 'w-api'), sent.message.id + '.json');
  assert.deepEqual(engine.inspectInbox(id, 'w-api').messages, [sent.message]);
  for (const content of ['{', JSON.stringify({ type: 'task' })]) {
    writeFileSync(ref, content);
    for (let attempt = 0; attempt < 2; attempt++) {
      const report = engine.inspectInbox(id, 'w-api');
      assert.equal(report.messages.length, 0);
      assert.equal(report.broken[0].code, 'schema-invalid');
      assert.equal(report.broken[0].attic, null);
      assert.equal(existsSync(ref), true);
    }
  }
  writeFileSync(ref, JSON.stringify(sent.message));
  refuse = true;
  assert.equal(engine.inspectInbox(id, 'w-api').broken[0].code, 'EACCES');
  refuse = false;
  assert.deepEqual(engine.inspectInbox(id, 'w-api').messages, [sent.message]);
  const box = engine.inboxPath(id, 'w-api');
  renameSync(box, box + '.saved');
  writeFileSync(box, 'not a directory');
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => engine.inspectInbox(id, 'w-api'), /ENOTDIR/);
  rmSync(box);
  renameSync(box + '.saved', box);
  assert.deepEqual(engine.read(id, 'w-api').messages, [sent.message]);
});

test('strict history refuses inaccessible directory roots and participant boxes', () => {
  for (const participant of [null, 'w-api']) {
    const engine = openEngine({ root: sandbox(), policy: allowAll });
    const id = taskWith(engine);
    engine.sendSync(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'Read assignment' });
    engine.read(id, 'w-api');
    assert.equal(engine.history({ task: id, all: true, strict: true }).entries.length, 1);
    const box = participant ? engine.historyPath(id, participant) : path.dirname(engine.historyPath(id, 'w-api'));
    renameSync(box, box + '.saved');
    writeFileSync(box, 'not a directory');
    for (let attempt = 0; attempt < 2; attempt++)
      assert.throws(() => engine.history({ task: id, all: true, strict: true }), /ENOTDIR/);
    assert.deepEqual(engine.history({ task: id, participant: 'w-api', all: true }).entries, []);
  }
});

test('a closed task is not written to, and reading it is lawful', async () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'before closing' });
  engine.closeTask(id);
  assert.equal(
    (await refusalAsync(() => engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'after' }))).code,
    'task-closed',
  );
  assert.equal(engine.read(id, 'w-api').messages.length, 1);
});

// ── Routing policy ────────────────────────────────────────────────────────────────────

test('both send paths pass the message type to the policy before writing', async () => {
  const seen = [];
  const engine = open(sandbox(), {
    policy: (sender, recipient, task, type) => {
      seen.push([sender.id, recipient.id, task.id, type]);
      return type === 'task' ? { deny: true, reason: 'task uses the vertical route' } : { allow: true };
    },
  });
  const id = taskWith(engine);
  assert.equal(
    (
      await engine.send(id, {
        from: 'w-api',
        to: ['w-docs'],
        type: 'question',
        body: 'small question',
      })
    ).message.type,
    'question',
  );
  assert.equal(
    refusal(() =>
      engine.sendSync(id, {
        from: 'w-api',
        to: ['w-docs'],
        type: 'task',
        body: 'an assignment',
      }),
    ).code,
    'policy-denied',
  );
  assert.deepEqual(seen, [
    ['w-api', 'w-docs', id, 'question'],
    ['w-api', 'w-docs', id, 'task'],
  ]);
  assert.equal(engine.unread(id, 'w-docs'), 1);
});

test('a routing denial fires BEFORE artifacts and messages', async (t) => {
  const root = sandbox();
  const engine = openEngine({ root, policy: noWorkerToWorker, now: clock() });
  const id = taskWith(engine);
  const file = path.join(SB, 'denial.patch');
  writeFileSync(file, 'a diff that must not arrive\n');
  const e = await refusalAsync(() =>
    engine.send(id, {
      from: 'w-api',
      to: ['w-docs'],
      type: 'artifact',
      body: 'diff',
      artifact: { path: file },
    }),
  );
  await t.test('routing denial: the code and the policy reason', () => {
    assert.equal(e.code, 'policy-denied');
    assert.equal(e.context.sender, 'w-api');
    assert.equal(e.context.recipient, 'w-docs');
    assert.match(e.context.reason, /worker/);
  });
  await t.test('routing denial: no blob appeared in the task', () => {
    // The "policy → blob" order is the subject: an artifact put before the
    // check would stay in the task forever — blobs leave only with `prune`.
    assert.equal(engine.orphanBlobs(id).length, 0);
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'blobs')));
  });
  await t.test('routing denial: neither a message nor an intent', () => {
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'messages')));
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'intents')));
    assert.equal(engine.unread(id, 'w-docs'), 0);
  });
  await t.test('routing denial: the allowed direction goes through', async () => {
    const sent = await engine.send(id, { from: 'w-api', to: ['owner'], type: 'result', body: 'done' });
    assert.equal(sent.message.sender, 'w-api');
    assert.equal(engine.unread(id, 'owner'), 1);
  });
});

test('a policy that returned not a decision is read as a refusal', async () => {
  const engine = openEngine({ root: sandbox(), policy: () => undefined, now: clock() });
  const id = taskWith(engine);
  const e = await refusalAsync(() => engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'a' }));
  assert.equal(e.code, 'policy-denied');
  assert.equal(engine.unread(id, 'w-api'), 0);
});

// ── Fan-out: delivery and events ───────────────────────────────────────────────────────

test('fan-out: one canonical message and a link for each recipient', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const { message, events } = await engine.send(id, {
    from: 'owner',
    to: ['w-api', 'w-docs'],
    type: 'task',
    body: 'do it',
  });
  const taskRoot = path.join(engine.home, 'tasks', id);
  await t.test('fan-out: the canon is one', () => {
    assert.deepEqual(readdirSync(path.join(taskRoot, 'messages')), [`${message.id}.json`]);
  });
  await t.test('fan-out: the intent is taken down after the links of all', () => {
    assert.deepEqual(readdirSync(path.join(taskRoot, 'intents')), []);
  });
  await t.test('fan-out: a link at each recipient, nothing at the sender', () => {
    assert.equal(engine.unread(id, 'w-api'), 1);
    assert.equal(engine.unread(id, 'w-docs'), 1);
    assert.equal(engine.unread(id, 'owner'), 0);
  });
  await t.test('fan-out: the links and the canon are one inode', () => {
    // Canon immutability is declared by the contract, and the inode is
    // shared: the contents are not copied, and a "link" here is a hard
    // link, not a record next to it.
    const ino = statSync(path.join(taskRoot, 'messages', `${message.id}.json`)).ino;
    for (const who of ['w-api', 'w-docs']) {
      assert.equal(statSync(path.join(taskRoot, 'inbox', who, `${message.id}.json`)).ino, ino);
    }
  });
  await t.test('fan-out: "whom to wake" events per recipient, with a ref and an excerpt', () => {
    // The form is the one `activate(target, notification)` of a driver will
    // take: `ref` goes into target, the rest — into notification.
    assert.deepEqual(
      events.map((e) => e.address),
      ['w-api', 'w-docs'],
    );
    assert.deepEqual(
      events.map((e) => e.ref),
      ['sess-w-api', 'sess-w-docs'],
    );
    for (const e of events) {
      assert.equal(e.kind, 'unread');
      assert.equal(e.task, id);
      assert.equal(e.unread, 1);
      assert.deepEqual(e.messages, [
        {
          id: message.id,
          type: 'task',
          from: 'owner',
          ts: message.ts,
          body: 'do it',
          artifact: null,
        },
      ]);
    }
  });
});

test('an activation refusal of one recipient does not touch the fan-out and does not block the others', async () => {
  // Activation is the supervisor's and the driver's business: the engine
  // returns the "whom to wake" list. What is checked here is the event
  // contract — that a refusal of one does not roll back delivery and does
  // not take the others with it.
  const engine = open(sandbox());
  const id = taskWith(engine);
  const { events } = await engine.send(id, { from: 'owner', to: ['w-api', 'w-docs'], type: 'task', body: 'to both' });
  const woken = [];
  for (const e of events) {
    try {
      if (e.address === 'w-api') throw new Error('socket did not accept the notification');
      woken.push(e.address);
    } catch {
      // Exactly what the supervisor does: a refusal is an outcome, not an
      // exception outward.
    }
  }
  assert.deepEqual(woken, ['w-docs']);
  assert.equal(engine.unread(id, 'w-api'), 1, 'an activation refusal did not roll back delivery');
  assert.equal(engine.read(id, 'w-api').messages.length, 1);
});

// ── A crash at each fan-out point ──────────────────────────────────────────────────────

// A crash is pictured as a throw from the seam: a real process death mid-step
// is not reproduced by the suite, and the state on disk stays the same. That
// this is not an artifact of a throw in one process is checked by
// [v1-races.test.mjs](v1-races.test.mjs) — there the process really dies
// mid-fan-out.
function crashAt(root, step, { at = 0 } = {}) {
  let seen = 0;
  return openEngine({
    root,
    policy: allowAll,
    now: clock(),
    recover: false,
    faults: (which) => {
      if (which !== step) return;
      seen += 1;
      if (seen > at) throw new Error(`crash at step ${step}`);
    },
  });
}

const STEPS = ['validate', 'blob', 'artifact', 'intent', 'canonical', 'ref', 'close'];

test('a crash at each fan-out point and idempotent recovery', async (t) => {
  for (const step of STEPS) {
    await t.test(`crash at step ${step}: recovery takes delivery to the end`, async () => {
      const root = sandbox();
      const source = path.join(SB, `crash-${step}.patch`);
      writeFileSync(source, `contents for ${step}\n`);
      const broken = crashAt(root, step, { at: 0 });
      const id = taskWith(broken);
      const e = await refusalAsync(() =>
        broken.send(id, {
          from: 'owner',
          to: ['w-api', 'w-docs'],
          type: 'artifact',
          body: 'diff',
          artifact: { path: source },
        }),
      );
      assert.match(e.message, new RegExp(`crash at step ${step}`));

      // Opening the engine recovers the fan-out itself — this is the first
      // of two recovery routes (the second is a `recover()` call by the
      // warden round).
      const healed = openEngine({ root, policy: allowAll, now: clock() });
      const committed = ['intent', 'canonical', 'ref', 'close'].includes(step);
      if (committed) {
        assert.equal(healed.unread(id, 'w-api'), 1, `${step}: w-api`);
        assert.equal(healed.unread(id, 'w-docs'), 1, `${step}: w-docs`);
        assert.deepEqual(
          readdirSync(path.join(healed.home, 'tasks', id, 'intents')),
          [],
          `${step}: the intent stayed unclosed`,
        );
      } else {
        // Before the commit point the message does not exist at all: the
        // send did not return, and the sender does not know about it.
        assert.equal(healed.unread(id, 'w-api'), 0, `${step}: w-api`);
        assert.equal(healed.unread(id, 'w-docs'), 0, `${step}: w-docs`);
      }

      // A second pass does nothing: recovery is idempotent by construction
      // — both the canon and each link are put by `link`, and `EEXIST`
      // means "already there".
      const again = healed.recover(id);
      assert.deepEqual(again.repairs, [], `${step}: a second recovery fixed something`);
      assert.deepEqual(again.events, [], `${step}: a second recovery wakes someone`);
      assert.equal(healed.unread(id, 'w-api'), committed ? 1 : 0, `${step}: a second pass changed the mailbox`);
    });
  }
});

test('a crash after the first link: the second is appended, the first is not duplicated', async () => {
  const root = sandbox();
  // A crash AFTER the first link: `w-api` has it, `w-docs` does not yet.
  const broken = crashAt(root, 'ref', { at: 0 });
  const id = taskWith(broken);
  await refusalAsync(() => broken.send(id, { from: 'owner', to: ['w-api', 'w-docs'], type: 'task', body: 'to both' }));
  assert.equal(broken.unread(id, 'w-api'), 1);
  assert.equal(broken.unread(id, 'w-docs'), 0);

  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  const { repairs, events } = healed.recover(id);
  assert.equal(repairs.length, 1);
  assert.deepEqual(repairs[0].recipients, ['w-docs'], 'only the missing link is appended');
  assert.deepEqual(
    events.map((e) => e.address),
    ['w-docs'],
    'only the one who was appended to is woken',
  );
  assert.equal(healed.unread(id, 'w-api'), 1, 'the first link was not doubled');
  assert.equal(healed.unread(id, 'w-docs'), 1);
});

test('a crash after a read: recovery does not return what was already read', async (t) => {
  const root = sandbox();
  // A crash after the link to the ONLY recipient: everyone has a link, and
  // the intent was not taken down yet — exactly the state in which recovery
  // could deliver a second time.
  const broken = crashAt(root, 'ref', { at: 0 });
  const id = taskWith(broken);
  await refusalAsync(() => broken.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'once' }));
  assert.equal(openIntents(path.join(broken.home, 'tasks', id, 'intents')).length, 1, 'the intent is open');

  // The recipient takes the message BEFORE recovery: the link leaves inbox
  // for history.
  const taken = broken.read(id, 'w-api');
  assert.deepEqual(
    taken.messages.map((m) => m.body),
    ['once'],
  );

  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  const { repairs, events } = healed.recover(id);
  await t.test('recovery checked history, not only inbox', () => {
    assert.deepEqual(repairs[0].recipients, [], 'the link was appended again');
    assert.deepEqual(events, [], 'woke the one who had already read');
    assert.equal(healed.unread(id, 'w-api'), 0);
  });
  await t.test('a second read is empty — the message was not delivered twice', () => {
    assert.deepEqual(healed.read(id, 'w-api').messages, []);
  });
});

// ── Lease of an unclosed fan-out ─────────────────────────────────────────────

/**
 * An unclosed intent on disk: the send is thrown from the seam right after
 * the commit point. What remains are the intent and the owner record with
 * the pid of THIS process — exactly what a real sender who died at that
 * moment would have left.
 */
async function inFlight(root, body = 'in flight') {
  const broken = crashAt(root, 'intent');
  const id = taskWith(broken);
  await refusalAsync(() => broken.send(id, { from: 'owner', to: ['w-api'], type: 'task', body }));
  const dir = path.join(broken.home, 'tasks', id, 'intents');
  const [name] = readdirSync(dir).filter((n) => n.endsWith('.json'));
  return { id, dir, intent: path.join(dir, name), owner: path.join(dir, `${name.slice(0, -'.json'.length)}.owner`) };
}

function leaveIntent(engine, task, id, body) {
  const ts = '2026-09-02T10:10:00.000Z';
  const committed = commitIntent(
    engine.home,
    task,
    {
      protocolVersion: 1,
      id,
      task,
      sender: 'owner',
      recipients: ['w-api'],
      type: 'status',
      body,
      ts,
    },
    new Date(ts),
  );
  return { id: committed.id, file: path.join(engine.home, 'tasks', task, 'intents', `${committed.id}.json`) };
}

const lease = (file, pid, host = os.hostname()) => writeFileSync(file, `${JSON.stringify({ pid, host })}\n`);

// Age the intent past the threshold. An hour is well above any threshold, so
// the check does not depend on the number itself — it is about the "age
// decides" branch, not about the size of `INTENT_STALE_MS`.
const backdate = (file) => {
  const long = new Date(Date.now() - 3600_000);
  utimesSync(file, long, long);
};

// A foreign LIVE pid: a real process. Our own will not do at all — recovery
// reads our pid on the intent as "a previous process with the same number"
// and picks it up.
const liveStranger = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });

// A foreign DEAD pid: the number of a process that has just exited. A
// number at random will not do — it may turn out to be live, and the check
// would silently check the wrong thing.
async function deadStranger() {
  const ch = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((r) => ch.on('exit', r));
  return ch.pid;
}

test('lease: recovery does not touch the intent of a live owner', async (t) => {
  // A home with several writing processes is normal, and the engine opens
  // lazily, and open runs recovery. Without a lease a latecomer would pick
  // up a neighbour's live fan-out: materialise the canon and take the
  // intent down while the owner stood on the path to `link`.
  const root = sandbox();
  const { id, intent } = await inFlight(root);
  const stranger = liveStranger();
  // Killed in `after`, not on the last line: a red assert throws past it,
  // and a live child holds the parent event loop — the suite would hang a
  // minute after the fall.
  t.after(() => stranger.kill());
  lease(path.join(path.dirname(intent), `${path.basename(intent, '.json')}.owner`), stranger.pid);
  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  const { repairs, events } = healed.recover(id);
  await t.test('a live intent was not picked up and not taken down', () => {
    assert.deepEqual(repairs, [], 'recovery stepped into a foreign in-flight fan-out');
    assert.deepEqual(events, []);
    assert.ok(existsSync(intent), 'the intent was taken down from under a live owner');
    assert.equal(healed.unread(id, 'w-api'), 0, 'the link was appended past the owner');
  });
});

test('lease: recovery picks up the intent of a dead owner', async () => {
  const root = sandbox();
  const { id, intent, owner } = await inFlight(root, 'to finish');
  lease(owner, await deadStranger());
  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  const { repairs } = healed.recover(id);
  assert.deepEqual(
    repairs.map((r) => r.recipients),
    [['w-api']],
  );
  assert.equal(healed.unread(id, 'w-api'), 1);
  assert.ok(!existsSync(intent), 'the intent stayed unclosed');
  assert.ok(!existsSync(owner), 'the owner record survived the fan-out close');
});

test('lease: an intent without an owner record waits for the threshold, and past it is picked up', async (t) => {
  const root = sandbox();
  const { id, intent, owner } = await inFlight(root);
  // This is what an intent written by a version that did not know the lease
  // looks like: there is nothing to ask the owner liveness of, and age
  // alone decides.
  rmSync(owner);
  await t.test('younger than the threshold — not touched', () => {
    const young = openEngine({ root, policy: allowAll, now: clock(), recover: false });
    assert.deepEqual(young.recover(id).repairs, []);
    assert.ok(existsSync(intent));
  });
  await t.test('older than the threshold — picked up', () => {
    backdate(intent);
    const stale = openEngine({ root, policy: allowAll, now: clock(), recover: false });
    assert.equal(stale.recover(id).repairs.length, 1);
    assert.equal(stale.unread(id, 'w-api'), 1);
  });
});

test('lease: an owner record from a foreign machine — wait for the threshold, liveness is not asked', async () => {
  const root = sandbox();
  const { id, intent, owner } = await inFlight(root);
  // The pid is OURS: on our machine it would mean "pick it up", and a check
  // that does not look at host would not notice that at all.
  lease(owner, process.pid, `${os.hostname()}-drugaya`);
  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  assert.deepEqual(healed.recover(id).repairs, []);
  assert.ok(existsSync(intent));
});

test('lease: past the threshold even the intent of a live owner is picked up', async (t) => {
  // Age is the upper bound of the lease: a pid reused by the OS under a
  // foreign live process would otherwise lock the intent forever. It also
  // leaves reachable the race that `materialize` tolerates — without it
  // that tolerance would be dead code.
  const root = sandbox();
  const { id, intent, owner } = await inFlight(root);
  const stranger = liveStranger();
  t.after(() => stranger.kill());
  lease(owner, stranger.pid);
  backdate(intent);
  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  assert.equal(healed.recover(id).repairs.length, 1);
  assert.equal(healed.unread(id, 'w-api'), 1);
});

test('lease: an intent abandoned by this same process is picked up', async (t) => {
  // The life of an intent inside a process is ONE synchronous block:
  // `commitIntent` and `completeFanout` are synchronous whole, and all send
  // awaits sit before the commit point. So our pid on the intent means "a
  // previous process with the same number", not "it is being written right
  // now". The whole crash suite above rests on that invariant — it throws
  // the send from the seam and recovers in THE SAME process; an await
  // between creating the intent and taking it down would redden both them
  // and this check.
  const root = sandbox();
  const { id, intent, owner } = await inFlight(root, 'its own');
  await t.test('our pid is written as the owner', () => {
    assert.deepEqual(JSON.parse(readFileSync(owner, 'utf8')), { pid: process.pid, host: os.hostname() });
  });
  await t.test('recovery by the same process takes delivery to the end', () => {
    const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
    assert.equal(healed.recover(id).repairs.length, 1);
    assert.equal(healed.unread(id, 'w-api'), 1);
    assert.ok(!existsSync(intent));
  });
});

test('lease: a fresh intent does not inherit an orphaned owner record', async () => {
  // An orphan lease at the reserved name must be overwritten by the new intent.
  const root = sandbox();
  const engine = open(root);
  const id = taskWith(engine);
  const dir = path.join(engine.home, 'tasks', id, 'intents');
  mkdirSync(dir, { recursive: true });
  const record = {
    protocolVersion: 1,
    id: '20260902T100700000-0021-abcdef',
    task: id,
    sender: 'owner',
    recipients: ['w-api'],
    type: 'task',
    body: 'fresh',
    ts: '2026-09-02T10:07:00.000Z',
  };
  const dead = await deadStranger();
  let orphan;
  commitIntent(engine.home, id, record, new Date(record.ts), (step, info) => {
    if (step !== 'order-reserved') return;
    orphan = path.join(dir, `${info.message}.owner`);
    lease(orphan, dead, `${os.hostname()}-drugaya`);
  });
  assert.deepEqual(JSON.parse(readFileSync(orphan, 'utf8')), { pid: process.pid, host: os.hostname() });
});

test('lease: an orphaned owner record is removed silently', async () => {
  // This is what the directory looks like after former-version code: it
  // takes the intent down and does not know about the lease.
  const root = sandbox();
  const engine = open(root);
  const id = taskWith(engine);
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'a closed fan-out' });
  const orphan = path.join(engine.home, 'tasks', id, 'intents', '20260902T100500000-0009-abcdef.owner');
  mkdirSync(path.dirname(orphan), { recursive: true });
  lease(orphan, process.pid);
  assert.deepEqual(engine.recover(id).repairs, []);
  assert.ok(!existsSync(orphan), 'the orphaned owner record stayed as junk');
});

test('a neighbour took the intent between the check and the link — the send does not refuse', async (t) => {
  // The race whole, in one process and deterministically: the seam hits
  // exactly the window — the commit point is passed, `completeFanout` has
  // not started yet — and the neighbour is played by our own recovery,
  // which our pid on the intent lets pick it up. It materialises the canon
  // and takes the intent down, and the owner arrives at `link` on a vanished
  // source.
  const root = sandbox();
  let stolen = false;
  let id = null;
  const engine = openEngine({
    root,
    policy: allowAll,
    now: clock(),
    recover: false,
    faults: (step) => {
      if (step !== 'intent' || stolen) return;
      stolen = true;
      engine.recover(id);
    },
  });
  id = taskWith(engine);
  const sent = await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'once' });
  await t.test('the send returned success, not a refusal on what was already delivered', () => {
    assert.ok(stolen, 'the race was not reproduced — there was no neighbour');
    assert.equal(sent.message.body, 'once');
  });
  await t.test('delivered exactly once', () => {
    assert.equal(engine.unread(id, 'w-api'), 1);
    assert.deepEqual(
      engine.read(id, 'w-api').messages.map((m) => m.id),
      [sent.message.id],
    );
  });
  await t.test('the intent and the owner record are taken down', () => {
    assert.deepEqual(readdirSync(path.join(engine.home, 'tasks', id, 'intents')), []);
  });
});

test('the intent is gone and there is no canon — the refusal stays a refusal', async () => {
  // The second outcome of the same window: neither an intent nor a canon —
  // this is not "materialised by another", it is a real loss, and it must
  // not be tolerated.
  const root = sandbox();
  let taken = false;
  const engine = openEngine({
    root,
    policy: allowAll,
    now: clock(),
    recover: false,
    faults: (step, info) => {
      if (step !== 'intent' || taken) return;
      taken = true;
      rmSync(path.join(root, '.promptobus', 'tasks', info.task, 'intents', `${info.message}.json`));
    },
  });
  const id = taskWith(engine);
  const e = await refusalAsync(() => engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'loss' }));
  assert.ok(e instanceof PromptobusError, String(e));
  assert.equal(e.code, 'link-refused');
  assert.equal(e.context.errno, 'ENOENT');
  assert.equal(engine.unread(id, 'w-api'), 0);
});

test('a torn intent is isolated, and the task keeps working', async () => {
  const root = sandbox();
  const engine = open(root);
  const id = taskWith(engine);
  const { message } = await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'whole' });
  // A crash inside the commit point is the only form of intent spoilage:
  // `wx` creates the file atomically, and the contents are written after.
  const torn = path.join(engine.home, 'tasks', id, 'intents', '20260902T100500000-0009-abcdef.json');
  mkdirSync(path.dirname(torn), { recursive: true });
  writeFileSync(torn, '{"protocolVersion":1,"id":"2026');
  // It is isolated only when the owner is recognised as abandoned: for a
  // live neighbour half a record is lawful in exactly the same way — the
  // file is created, the contents are still being written. There is no
  // owner record on this half, so age makes it abandoned.
  backdate(torn);
  const healed = openEngine({ root, policy: allowAll, now: clock() });
  assert.equal(healed.recover(id).broken.length, 0, 'isolation happened at open, not later');
  assert.ok(existsSync(path.join(healed.home, 'tasks', id, 'broken', 'messages', path.basename(torn))));
  assert.ok(!existsSync(torn));
  assert.deepEqual(
    healed.read(id, 'w-api').messages.map((m) => m.id),
    [message.id],
  );
});

test('a torn intent of a live neighbour stays in place until the owner is abandoned', () => {
  // Half a record is a lawful state of a live neighbour: `wx` created the
  // file atomically, the contents are written after, and its half is
  // visible. The lease gate sits BEFORE the record parse for that reason;
  // move it under the parse — a fresh half would leave for `broken`, and
  // the owner would arrive at `link` on a vanished source. The neighbouring
  // check above about the same only catches an AGED record, and both gate
  // positions give the same green on it.
  const root = sandbox();
  const engine = open(root);
  const id = taskWith(engine);
  const torn = path.join(engine.home, 'tasks', id, 'intents', '20260902T100600000-0011-abcdef.json');
  mkdirSync(path.dirname(torn), { recursive: true });
  writeFileSync(torn, '{"protocolVersion":1,"id":"2026');
  const healed = openEngine({ root, policy: allowAll, now: clock(), recover: false });
  assert.deepEqual(healed.recover(id).broken, [], 'half a record of a live neighbour was declared spoilage');
  assert.ok(existsSync(torn), 'half a record of a live neighbour was taken into broken');
  assert.ok(
    !existsSync(path.join(healed.home, 'tasks', id, 'broken', 'messages')),
    'the isolation directory was created on a clean slate',
  );
});

test('an unreadable intent stays in place and completes on a later recovery pass', async () => {
  const root = sandbox();
  const { id, intent } = await inFlight(root, 'deliver after retry');
  let refuseRead = true;
  const healed = openEngine({
    root,
    policy: allowAll,
    now: clock(),
    recover: false,
    faults: (step, info) => {
      if (step !== 'intent-read' || info.name !== path.basename(intent) || !refuseRead) return;
      throw Object.assign(new Error('EACCES: injected intent read refusal'), { code: 'EACCES' });
    },
  });

  const first = healed.recover(id);
  assert.deepEqual(first.repairs, [], 'the unreadable intent was reported as repaired');
  assert.equal(first.broken.length, 1, 'the filesystem refusal was not reported');
  assert.equal(first.broken[0].code, 'EACCES');
  assert.equal(first.broken[0].attic, null, 'the unreadable intent was treated as corruption');
  assert.ok(existsSync(intent), 'the unreadable intent was taken away instead of left for retry');
  assert.ok(
    !existsSync(path.join(healed.home, 'tasks', id, 'broken', 'messages')),
    'a transient read refusal created the corruption directory',
  );

  refuseRead = false;
  assert.equal(healed.recover(id).repairs.length, 1);
  assert.equal(healed.unread(id, 'w-api'), 1, 'the preserved intent did not complete fan-out');
  assert.ok(!existsSync(intent), 'the intent stayed open after the read became available');
});

test('one unreadable intent does not stop recovery of another intent or task', () => {
  const root = sandbox();
  const seed = open(root, { recover: false });
  const firstTask = taskWith(seed, 'alpha-t20260902-100000');
  const secondTask = taskWith(seed, 'beta-t20260902-100000');
  const unreadable = leaveIntent(seed, firstTask, '20260902T101000000-0001-aaaaaa', 'retry later');
  const sameTask = leaveIntent(seed, firstTask, '20260902T101100000-0002-bbbbbb', 'same task');
  const nextTask = leaveIntent(seed, secondTask, '20260902T101200000-0003-cccccc', 'next task');
  const healed = open(root, {
    recover: false,
    faults: (step, info) => {
      if (step !== 'intent-read' || info.name !== path.basename(unreadable.file)) return;
      throw Object.assign(new Error('EACCES: injected intent read refusal'), { code: 'EACCES' });
    },
  });

  const result = healed.recover();
  assert.deepEqual(
    result.broken.map(({ name, code, attic }) => ({ name, code, attic })),
    [
      {
        name: path.basename(unreadable.file),
        code: 'EACCES',
        attic: null,
      },
    ],
  );
  assert.deepEqual(
    result.repairs.map((r) => [r.task, r.message]),
    [
      [firstTask, sameTask.id],
      [secondTask, nextTask.id],
    ],
    'recovery stopped after the unreadable intent',
  );
  assert.ok(existsSync(unreadable.file), 'the unreadable intent did not stay for retry');
  assert.ok(!existsSync(sameTask.file), 'the next intent of the same task stayed open');
  assert.ok(!existsSync(nextTask.file), 'the intent of the next task stayed open');
  assert.equal(healed.unread(firstTask, 'w-api'), 1);
  assert.equal(healed.unread(secondTask, 'w-api'), 1);
});

test('open-time recovery returns when one intent is unreadable and recovers another task', () => {
  const root = sandbox();
  const seed = open(root, { recover: false });
  const firstTask = taskWith(seed, 'open-alpha-t20260902-100000');
  const secondTask = taskWith(seed, 'open-beta-t20260902-100000');
  const unreadable = leaveIntent(seed, firstTask, '20260902T101300000-0004-dddddd', 'retry on reopen');
  leaveIntent(seed, secondTask, '20260902T101400000-0005-eeeeee', 'recover at open');

  const healed = open(root, {
    faults: (step, info) => {
      if (step !== 'intent-read' || info.name !== path.basename(unreadable.file)) return;
      throw Object.assign(new Error('EACCES: injected intent read refusal'), { code: 'EACCES' });
    },
  });

  assert.ok(existsSync(unreadable.file), 'open-time recovery took the unreadable intent away');
  assert.equal(healed.unread(firstTask, 'w-api'), 0);
  assert.equal(healed.unread(secondTask, 'w-api'), 1, 'open-time recovery stopped before the next task');
});

test('a recipient-directory mkdir refusal is classified and leaves the intent', async (t) => {
  const cases = [
    ['EROFS', 'dir-blocked', 'delivered once the volume is writable again', 'aaaaa1'],
    ['ENOSPC', 'dir-blocked', 'delivered once the volume has space', 'aaaaa2'],
    ['EEXIST', 'dir-occupied', 'remove or move that file', 'aaaaa3'],
    ['ENOTDIR', 'dir-occupied', 'remove or move that file', 'aaaaa4'],
    ['ENOENT', 'dir-occupied', 'remove or move it', 'aaaaa5'],
    ['ELOOP', 'dir-occupied', 'remove or move it', 'aaaaa6'],
  ];
  for (const [errno, code, action, tail] of cases) {
    await t.test(`mkdir ${errno} is ${code} and the intent stays`, () => {
      const root = sandbox();
      const seed = open(root, { recover: false });
      const id = taskWith(seed, `mkdir-${errno.toLowerCase()}-t20260925-160000`);
      const stuck = leaveIntent(seed, id, `20260902T120000000-0001-${tail}`, `mkdir ${errno}`);
      const inbox = path.join(seed.home, 'tasks', id, 'inbox', 'w-api');
      const healed = open(root, {
        recover: false,
        faults: (step, info) => {
          if (step !== 'mkdir' || info.target !== inbox) return;
          throw Object.assign(new Error(`${errno}: injected mkdir refusal`), { code: errno });
        },
      });
      const report = healed.recover(id);
      assert.equal(report.repairs.length, 0, `${errno}: the refused fan-out was reported repaired`);
      assert.equal(report.failed.length, 1, `${errno}: the refusal escaped or was dropped`);
      assert.equal(report.failed[0].code, code);
      assert.match(
        report.failed[0].note,
        new RegExp(`${errno}[\\s\\S]*${action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      );
      assert.ok(report.failed[0].note.includes(inbox), report.failed[0].note);
      assert.match(report.failed[0].note, /do not resend/);
      if (code === 'dir-blocked') {
        assert.doesNotMatch(report.failed[0].note, /retry when/);
        assert.doesNotMatch(report.failed[0].note, /path is clear/);
      }
      assert.ok(existsSync(stuck.file), `${errno}: the intent was dropped`);
      assert.ok(ERROR_CODES.includes(code), code);
      const clear = open(root, { recover: false });
      const delivered = clear.recover(id);
      assert.equal(delivered.repairs.length, 1, `${errno}: clearing the fault did not deliver`);
      assert.equal(delivered.failed.length, 0, `${errno}: the cleared path was still a refusal`);
      assert.ok(!existsSync(stuck.file), `${errno}: the intent stayed after the cause was gone`);
      assert.equal(clear.unread(id, 'w-api'), 1, `${errno}: the recipient did not receive the message`);
    });
  }

  await t.test('mkdir ELOOP on the canonical directory is dir-occupied and the intent stays', () => {
    const root = sandbox();
    const seed = open(root, { recover: false });
    const id = taskWith(seed, 'mkdir-canon-eloop-t20260925-160000');
    const stuck = leaveIntent(seed, id, '20260902T120000000-0001-aaaaa7', 'mkdir canonical ELOOP');
    const messages = path.join(seed.home, 'tasks', id, 'messages');
    const healed = open(root, {
      recover: false,
      faults: (step, info) => {
        if (step !== 'mkdir' || info.target !== messages) return;
        throw Object.assign(new Error('ELOOP: injected mkdir refusal'), { code: 'ELOOP' });
      },
    });
    const report = healed.recover(id);
    assert.equal(report.repairs.length, 0, 'the refused fan-out was reported repaired');
    assert.equal(report.failed.length, 1, 'the canonical ELOOP escaped or was dropped');
    assert.equal(report.failed[0].code, 'dir-occupied');
    assert.match(report.failed[0].note, /ELOOP[\s\S]*do not resend/);
    assert.ok(report.failed[0].note.includes(messages), report.failed[0].note);
    assert.ok(existsSync(stuck.file), 'the intent was dropped');
    const clear = open(root, { recover: false });
    const delivered = clear.recover(id);
    assert.equal(delivered.repairs.length, 1, 'clearing the fault did not deliver');
    assert.equal(delivered.failed.length, 0, 'the cleared path was still a refusal');
    assert.ok(!existsSync(stuck.file), 'the intent stayed after the cause was gone');
    assert.equal(clear.unread(id, 'w-api'), 1, 'the recipient did not receive the message');
  });

  await t.test('mkdir ENOENT on the canonical directory is dir-occupied and the intent stays', () => {
    const root = sandbox();
    const seed = open(root, { recover: false });
    const id = taskWith(seed, 'mkdir-canon-enoent-t20260925-160000');
    const stuck = leaveIntent(seed, id, '20260902T120000000-0001-aaaaa8', 'mkdir canonical ENOENT');
    const messages = path.join(seed.home, 'tasks', id, 'messages');
    const healed = open(root, {
      recover: false,
      faults: (step, info) => {
        if (step !== 'mkdir' || info.target !== messages) return;
        throw Object.assign(new Error('ENOENT: injected mkdir refusal'), { code: 'ENOENT' });
      },
    });
    const report = healed.recover(id);
    assert.equal(report.repairs.length, 0, 'the refused fan-out was reported repaired');
    assert.equal(report.failed.length, 1, 'the canonical ENOENT escaped or was dropped');
    assert.equal(report.failed[0].code, 'dir-occupied');
    assert.notEqual(report.failed[0].code, 'intent-lost');
    assert.match(report.failed[0].note, /ENOENT[\s\S]*do not resend/);
    assert.doesNotMatch(report.failed[0].note, /intent is gone/);
    assert.ok(report.failed[0].note.includes(messages), report.failed[0].note);
    assert.ok(existsSync(stuck.file), 'the intent was dropped');
    const clear = open(root, { recover: false });
    const delivered = clear.recover(id);
    assert.equal(delivered.repairs.length, 1, 'clearing the fault did not deliver');
    assert.equal(delivered.failed.length, 0, 'the cleared path was still a refusal');
    assert.ok(!existsSync(stuck.file), 'the intent stayed after the cause was gone');
    assert.equal(clear.unread(id, 'w-api'), 1, 'the recipient did not receive the message');
  });

  await t.test('a send surfaces dir-occupied with the errno and the path', async () => {
    const root = sandbox();
    const inboxOf = (home, id) => path.join(home, 'tasks', id, 'inbox', 'w-api');
    let id = null;
    const engine = open(root, {
      recover: false,
      faults: (step, info) => {
        if (step !== 'mkdir' || !id || info.target !== inboxOf(engine.home, id)) return;
        throw Object.assign(new Error('EEXIST: injected mkdir refusal'), { code: 'EEXIST' });
      },
    });
    id = taskWith(engine, 'mkdir-send-t20260925-160000');
    const refused = await refusalAsync(() =>
      engine.send(id, {
        from: 'owner',
        to: ['w-api'],
        type: 'task',
        body: 'mkdir refused',
      }),
    );
    assert.ok(refused instanceof PromptobusError, String(refused));
    assert.equal(refused.code, 'dir-occupied');
    assert.equal(refused.context.errno, 'EEXIST');
    assert.equal(refused.context.target, inboxOf(engine.home, id));
    assert.match(refused.message, /committed/);
    assert.match(refused.message, /do not resend/);
    assert.equal(openIntents(path.join(engine.home, 'tasks', id, 'intents')).length, 1);
  });

  await t.test('one directory refusal does not stop a neighbouring intent', () => {
    const root = sandbox();
    const seed = open(root, { recover: false });
    const blocked = taskWith(seed, 'mkdir-block-t20260925-160000');
    const next = taskWith(seed, 'mkdir-next-t20260925-160000');
    const stuck = leaveIntent(seed, blocked, '20260902T120100000-0002-aaaaaa', 'blocked');
    const other = leaveIntent(seed, next, '20260902T120200000-0003-bbbbbb', 'neighbour');
    const inbox = path.join(seed.home, 'tasks', blocked, 'inbox', 'w-api');
    const healed = open(root, {
      recover: false,
      faults: (step, info) => {
        if (step !== 'mkdir' || info.target !== inbox) return;
        throw Object.assign(new Error('EROFS: injected mkdir refusal'), { code: 'EROFS' });
      },
    });
    const report = healed.recover();
    assert.deepEqual(
      report.failed.map((f) => f.code),
      ['dir-blocked'],
    );
    assert.deepEqual(
      report.repairs.map((r) => r.message),
      [other.id],
    );
    assert.ok(existsSync(stuck.file), 'the blocked intent was dropped');
    assert.ok(!existsSync(other.file), 'the neighbour stayed open');
  });

  await t.test('a mkdir hook throw without an errno still escapes', () => {
    const root = sandbox();
    const seed = open(root, { recover: false });
    const id = taskWith(seed, 'mkdir-programmer-t20260925-160000');
    leaveIntent(seed, id, '20260902T120300000-0004-cccccc', 'programmer');
    const programmer = new Error('programmer failure at mkdir');
    const healed = open(root, {
      recover: false,
      faults: (step) => {
        if (step === 'mkdir') throw programmer;
      },
    });
    assert.throws(
      () => healed.recover(id),
      (e) => e === programmer,
    );
  });
});

// ── Mailbox and history ─────────────────────────────────────────────────────────────────

test('a read moves the link to history and does not return what was already read', async () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'one' });
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'status', body: 'two' });
  assert.deepEqual(
    engine.read(id, 'w-api').messages.map((m) => m.body),
    ['one', 'two'],
  );
  assert.deepEqual(engine.read(id, 'w-api').messages, []);
  assert.equal(engine.unread(id, 'w-api'), 0);
  assert.equal(readdirSync(path.join(engine.home, 'tasks', id, 'history', 'w-api')).length, 2);
});

test('a link in inbox and a record in history read the same contents', async () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const { message } = await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'the same' });
  const root = path.join(engine.home, 'tasks', id);
  const inInbox = readFileSync(path.join(root, 'inbox', 'w-api', `${message.id}.json`), 'utf8');
  engine.read(id, 'w-api');
  const inHistory = readFileSync(path.join(root, 'history', 'w-api', `${message.id}.json`), 'utf8');
  const canonical = readFileSync(path.join(root, 'messages', `${message.id}.json`), 'utf8');
  assert.equal(inInbox, canonical);
  assert.equal(inHistory, canonical);
});

test('a transient inbox read refusal loses none of a three-message walk', async () => {
  const root = sandbox();
  let refusedName = null;
  let refuseRead = true;
  const engine = open(root, {
    faults: (step, info) => {
      if (step !== 'inbox-read' || info.name !== refusedName || !refuseRead) return;
      throw Object.assign(new Error('EACCES: injected inbox read refusal'), { code: 'EACCES' });
    },
  });
  const id = taskWith(engine);
  for (const body of ['one', 'two', 'three']) {
    await engine.send(id, { from: 'owner', to: ['w-api'], type: 'status', body });
  }
  const box = path.join(engine.home, 'tasks', id, 'inbox', 'w-api');
  refusedName = readdirSync(box).sort()[1];

  const first = engine.read(id, 'w-api');
  assert.deepEqual(
    first.messages.map((m) => m.body),
    ['one', 'three'],
    'messages already moved to history were not returned from the partial walk',
  );
  assert.equal(first.broken.length, 1, 'the transient refusal was not reported');
  assert.equal(first.broken[0].code, 'EACCES');
  assert.equal(first.broken[0].attic, null, 'the unreadable ref was treated as corruption');
  assert.ok(
    !existsSync(path.join(engine.home, 'tasks', id, 'broken', 'inbox', 'w-api')),
    'a transient read refusal created the corruption directory',
  );

  refuseRead = false;
  const second = engine.read(id, 'w-api');
  assert.deepEqual(
    second.messages.map((m) => m.body),
    ['two'],
  );
  assert.equal(engine.unread(id, 'w-api'), 0);
});

test('a transient history rename refusal loses none of a three-message walk', async () => {
  const root = sandbox();
  let refusedName = null;
  let refuseRename = true;
  const engine = open(root, {
    faults: (step, info) => {
      if (step !== 'history-ref' || info.name !== refusedName || !refuseRename) return;
      throw Object.assign(new Error('EACCES: injected history rename refusal'), { code: 'EACCES' });
    },
  });
  const id = taskWith(engine);
  for (const body of ['one', 'two', 'three']) {
    await engine.send(id, { from: 'owner', to: ['w-api'], type: 'status', body });
  }
  const box = path.join(engine.home, 'tasks', id, 'inbox', 'w-api');
  refusedName = readdirSync(box).sort()[1];

  const first = engine.read(id, 'w-api');
  assert.deepEqual(
    first.messages.map((m) => m.body),
    ['one', 'three'],
    'messages already moved to history were not returned from the partial walk',
  );
  assert.equal(first.broken.length, 1, 'the transient refusal was not reported');
  assert.equal(first.broken[0].code, 'EACCES');
  assert.equal(first.broken[0].attic, null, 'the unmovable ref was treated as corruption');

  refuseRename = false;
  const second = engine.read(id, 'w-api');
  assert.deepEqual(
    second.messages.map((m) => m.body),
    ['two'],
  );
  assert.equal(engine.unread(id, 'w-api'), 0);
});

test('a broken message in the mailbox leaves for broken, and the rest arrive', async () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'whole' });
  const box = path.join(engine.home, 'tasks', id, 'inbox', 'w-api');
  writeFileSync(path.join(box, '20260902T100900000-0009-ffffff.json'), '{broken');
  const { messages, broken } = engine.read(id, 'w-api');
  assert.deepEqual(
    messages.map((m) => m.body),
    ['whole'],
  );
  assert.equal(broken.length, 1);
  assert.equal(broken[0].code, 'schema-invalid');
  assert.ok(
    existsSync(path.join(engine.home, 'tasks', id, 'broken', 'inbox', 'w-api', '20260902T100900000-0009-ffffff.json')),
  );
});

test('a malformed record has the same note in read, peek and history', () => {
  const engine = open(sandbox());
  const id = taskWith(engine, 'broken-note-t20260902-110000');
  const name = '20260902T100900000-0009-ffffff.json';
  const malformed = '{}';
  const taskRoot = path.join(engine.home, 'tasks', id);
  const readBox = path.join(taskRoot, 'inbox', 'w-api');
  const peekBox = path.join(taskRoot, 'inbox', 'w-docs');
  const historyBox = path.join(taskRoot, 'history', 'w-docs');
  for (const box of [readBox, peekBox, historyBox]) mkdirSync(box, { recursive: true });
  writeFileSync(path.join(readBox, name), malformed);
  writeFileSync(path.join(peekBox, name), malformed);
  writeFileSync(path.join(historyBox, name), malformed);

  const readBroken = engine.read(id, 'w-api').broken;
  const peekBroken = engine.peek(id, 'w-docs').broken;
  const historyBroken = engine.history({ task: id, participant: 'w-docs', all: true }).broken;

  assert.equal(readBroken.length, 1);
  assert.equal(peekBroken.length, 1);
  assert.equal(historyBroken.length, 1);
  assert.equal(readBroken[0].note, peekBroken[0].note);
  assert.equal(peekBroken[0].note, historyBroken[0].note);
  assert.match(readBroken[0].note, /^does not match the schema: /);
});

test('a message of a newer version is not isolated, it is named by its own code', async () => {
  // Spoilage and "nothing to read with" are different outcomes: a record
  // from the future is fixed by updating the mechanism, not by isolation,
  // and taking it into broken would mean losing it.
  const engine = open(sandbox());
  const id = taskWith(engine);
  await engine.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'whole' });
  const box = path.join(engine.home, 'tasks', id, 'inbox', 'w-api');
  const name = '20260902T101000000-0009-eeeeee.json';
  writeFileSync(
    path.join(box, name),
    JSON.stringify({
      protocolVersion: 2,
      id: name.slice(0, -5),
      task: id,
      sender: 'owner',
      recipients: ['w-api'],
      type: 'task',
      body: 'from the future',
      ts: '2026-09-02T10:10:00.000Z',
    }),
  );
  const { messages, broken } = engine.read(id, 'w-api');
  assert.deepEqual(
    messages.map((m) => m.body),
    ['whole'],
  );
  assert.equal(broken[0].code, 'schema-version-unsupported');
  assert.ok(existsSync(path.join(box, name)), 'the record from the future stayed in place');
});

test('history: page by page, oldest to newest, last 50 by default', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  for (let i = 0; i < 60; i += 1) {
    await engine.send(id, { from: 'owner', to: ['w-api'], type: 'status', body: `m${String(i).padStart(2, '0')}` });
  }
  engine.read(id, 'w-api');
  const page = engine.history({ task: id, participant: 'w-api' });
  await t.test('history: 50 last by default, oldest to newest', () => {
    assert.equal(page.entries.length, 50);
    assert.equal(page.entries[0].message.body, 'm10');
    assert.equal(page.entries.at(-1).message.body, 'm59');
  });
  await t.test('history: the cursor gives the older page, without repeats on the boundary', () => {
    const older = engine.history({ task: id, participant: 'w-api', before: page.cursor, limit: 50 });
    assert.equal(older.entries.length, 10);
    assert.equal(older.entries[0].message.body, 'm00');
    assert.equal(older.entries.at(-1).message.body, 'm09');
    assert.equal(older.cursor, null, 'no older pages left');
    const seen = new Set([...page.entries, ...older.entries].map((e) => e.message.id));
    assert.equal(seen.size, 60);
  });
  await t.test('history: all lifts the limit entirely', () => {
    assert.equal(engine.history({ task: id, participant: 'w-api', all: true }).entries.length, 60);
  });
  await t.test('history: unread is not in it', async () => {
    await engine.send(id, { from: 'owner', to: ['w-api'], type: 'status', body: 'unread' });
    const all = engine.history({ task: id, participant: 'w-api', all: true });
    assert.equal(all.entries.length, 60);
    assert.equal(engine.unread(id, 'w-api'), 1);
  });
});

test('history: a page boundary does not cut a group of records of one message', async (t) => {
  // One message to two recipients is TWO history records, and the limit
  // counts records, not messages. A cursor by message id cut the next page
  // by a whole group: records of the same message left of the cut did not
  // land in any page at all.
  const engine = open(sandbox());
  const id = taskWith(engine);
  for (let i = 0; i < 3; i += 1) {
    await engine.send(id, { from: 'owner', to: ['w-api', 'w-docs'], type: 'status', body: `m${i}` });
  }
  for (const who of ['w-api', 'w-docs']) engine.read(id, who);
  const whole = engine.history({ task: id, all: true });
  const page = engine.history({ task: id, limit: 3 });
  const older = engine.history({ task: id, limit: 3, before: page.cursor });
  const seen = (p) => p.entries.map((e) => `${e.message.id} ${e.participant}`);
  await t.test('group boundary: the pages give exactly 3 and 3 records', () => {
    assert.equal(whole.entries.length, 6);
    assert.equal(page.entries.length, 3);
    assert.equal(older.entries.length, 3);
  });
  await t.test('group boundary: two pages cover the history whole and without repeats', () => {
    const both = [...seen(older), ...seen(page)];
    assert.equal(new Set(both).size, 6, `lost or doubled: ${both.join(' | ')}`);
    assert.deepEqual(both, seen(whole));
  });
  await t.test('group boundary: no older pages left', () => {
    assert.equal(older.cursor, null);
  });
});

test('history without a participant collects everyone, without a task — all tasks', async () => {
  const engine = open(sandbox());
  const first = taskWith(engine, 'one-t20260902-100000');
  const second = taskWith(engine, 'two-t20260902-100001');
  await engine.send(first, { from: 'owner', to: ['w-api', 'w-docs'], type: 'task', body: 'to the first' });
  await engine.send(second, { from: 'owner', to: ['w-api'], type: 'task', body: 'to the second' });
  for (const [task, who] of [
    [first, 'w-api'],
    [first, 'w-docs'],
    [second, 'w-api'],
  ])
    engine.read(task, who);
  // One message sitting with two is two history records: the addressees
  // are different.
  assert.equal(engine.history({ task: first, all: true }).entries.length, 2);
  assert.equal(engine.history({ all: true }).entries.length, 3);
  assert.deepEqual(
    engine.history({ participant: 'w-docs', all: true }).entries.map((e) => e.message.body),
    ['to the first'],
  );
});

// ── Artifacts ─────────────────────────────────────────────────────────────────────────

test('artifact: streaming SHA-256, deduplication, and different names on one digest', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  // english-authoring: input — multibyte contents make the size in bytes differ from the length in characters
  const contents = 'одно и то же содержимое\n';
  // english-authoring: end
  const file = path.join(SB, 'artifact-a.patch');
  writeFileSync(file, contents);
  const copy = path.join(SB, 'artifact-b.patch');
  writeFileSync(copy, contents);

  const first = await engine.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'one',
    artifact: { path: file },
  });
  const second = await engine.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'two',
    artifact: { path: copy },
  });

  await t.test('artifact: two names, two metadata records, one blob', () => {
    assert.equal(first.artifact.sha256, second.artifact.sha256);
    assert.notEqual(first.artifact.id, second.artifact.id);
    assert.deepEqual([first.artifact.filename, second.artifact.filename], ['artifact-a.patch', 'artifact-b.patch']);
    assert.deepEqual(readdirSync(path.join(engine.home, 'tasks', id, 'blobs')), [first.artifact.sha256]);
    assert.equal(engine.listArtifacts(id).artifacts.length, 2);
  });
  await t.test('artifact: the message carries the metadata id, the contents are read by it', () => {
    assert.equal(first.message.artifact, first.artifact.id);
    assert.equal(engine.readArtifactContent(id, first.artifact.id).toString(), contents);
  });
  await t.test('artifact: the size is written from what was read, not from what was declared', () => {
    assert.equal(first.artifact.size, Buffer.byteLength(contents));
  });
});

test('an artifact from a stream: the digest is counted on the write pass', async () => {
  // The stream is read exactly once — it has no second read at all. A
  // non-streaming digest ("read the file and count") does not close this
  // case in any way.
  const engine = open(sandbox());
  const id = taskWith(engine);
  // english-authoring: input — multibyte chunks make the size in bytes differ from the length in characters
  const body = 'кусок один|кусок два|кусок три';
  // english-authoring: end
  const sent = await engine.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'from a stream',
    artifact: { stream: Readable.from(body.split('|')), filename: 'stream.txt' },
  });
  assert.equal(sent.artifact.size, Buffer.byteLength(body.replaceAll('|', '')));
  assert.equal(engine.readArtifactContent(id, sent.artifact.id).toString(), body.replaceAll('|', ''));
});

test('a bad artifact name refuses BEFORE the blob', async (t) => {
  // A name caught by the schema only after the blob write would leave
  // contents in the task without metadata — an orphan blob on a clean
  // slate, living until `prune` itself (review remark).
  const engine = open(sandbox());
  const id = taskWith(engine);
  const cases = [
    ['empty name on a stream', { stream: Readable.from(['data']), filename: '' }],
    ['a path separator in the name', { stream: Readable.from(['data']), filename: 'sub/x.txt' }],
    ['a directory name', { stream: Readable.from(['data']), filename: '..' }],
  ];
  for (const [what, artifact] of cases) {
    await t.test(`artifact name: ${what} — code artifact-source`, async () => {
      const e = await refusalAsync(() =>
        engine.send(id, {
          from: 'owner',
          to: ['w-api'],
          type: 'artifact',
          body: 'diff',
          artifact,
        }),
      );
      assert.equal(e.code, 'artifact-source');
    });
  }
  await t.test('artifact name: not one blob appeared in the task', () => {
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id, 'blobs')));
    assert.equal(engine.orphanBlobs(id).length, 0);
  });
});

test('artifact: a digest mismatch on read is a typed refusal', async (t) => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const file = path.join(SB, 'integrity.patch');
  writeFileSync(file, 'original contents\n');
  const sent = await engine.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'diff',
    artifact: { path: file },
  });
  const blob = path.join(engine.home, 'tasks', id, 'blobs', sent.artifact.sha256);
  await t.test('artifact: before spoilage it is read whole', () => {
    assert.equal(engine.readArtifactContent(id, sent.artifact.id).toString(), 'original contents\n');
  });
  await t.test('artifact: substituted contents are not given out silently', () => {
    rmSync(blob);
    writeFileSync(blob, 'substituted contents\n');
    const e = refusal(() => engine.readArtifactContent(id, sent.artifact.id));
    assert.equal(e.code, 'artifact-integrity');
    assert.equal(e.context.declared, sent.artifact.sha256);
    assert.notEqual(e.context.actual, sent.artifact.sha256);
  });
  await t.test('artifact: a vanished blob is its own code, not integrity', () => {
    rmSync(blob);
    assert.equal(refusal(() => engine.readArtifactContent(id, sent.artifact.id)).code, 'artifact-not-found');
  });
});

test('artifact: unparseable metadata is schema-invalid, not absent', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const corrupt = '20260902T101000000-0008-bbbbbb';
  const missing = '20260902T101000000-0009-cccccc';
  const artifacts = path.join(engine.home, 'tasks', id, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(path.join(artifacts, `${corrupt}.json`), '{not json');

  const corruptError = refusal(() => engine.readArtifact(id, corrupt));
  const missingError = refusal(() => engine.readArtifact(id, missing));
  assert.deepEqual(
    { corrupt: corruptError.code, missing: missingError.code },
    { corrupt: 'schema-invalid', missing: 'artifact-not-found' },
  );
  assert.ok(!existsSync(path.join(artifacts, `${corrupt}.json`)));
  assert.ok(existsSync(path.join(engine.home, 'tasks', id, 'broken', 'artifacts', `${corrupt}.json`)));
});

test('artifact metadata and blob reads classify non-ENOENT refusals as artifact-broken', async () => {
  const root = sandbox();
  const seed = open(root, { recover: false });
  const id = taskWith(seed, 'unreadable-artifact-t20260902-100013');
  const source = path.join(SB, 'unreadable-artifact.patch');
  writeFileSync(source, 'artifact metadata read refusal\n');
  const sent = await seed.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'artifact',
    artifact: { path: source },
  });
  const metadata = path.join(seed.home, 'tasks', id, 'artifacts', `${sent.artifact.id}.json`);
  const blob = path.join(seed.home, 'tasks', id, 'blobs', sent.artifact.sha256);
  let target = metadata;
  let errno = 'EACCES';
  const engine = open(root, {
    recover: false,
    faults: (step, info) => {
      if (step !== 'artifact-read' || info.task !== id || info.artifact !== sent.artifact.id || info.file !== target)
        return;
      throw Object.assign(new Error(`${errno}: injected artifact read refusal`), { code: errno });
    },
  });

  assert.ok(existsSync(metadata), 'the refused artifact metadata was not present on disk');
  const refused = refusal(() => engine.readArtifact(id, sent.artifact.id));
  assert.equal(refused?.code, 'artifact-broken');
  assert.equal(refused?.context.errno, 'EACCES');

  errno = 'ENOENT';
  const missing = refusal(() => engine.readArtifact(id, sent.artifact.id));
  assert.equal(missing?.code, 'artifact-not-found');
  assert.equal(missing?.context.errno, 'ENOENT');

  target = blob;
  errno = 'EACCES';
  assert.ok(existsSync(blob), 'the refused blob was not present on disk');
  const blobRefused = refusal(() => engine.readArtifactContent(id, sent.artifact.id));
  assert.equal(blobRefused?.code, 'artifact-broken');
  assert.equal(blobRefused?.context.errno, 'EACCES');

  errno = 'ENOENT';
  const blobMissing = refusal(() => engine.readArtifactContent(id, sent.artifact.id));
  assert.equal(blobMissing?.code, 'artifact-not-found');
  assert.equal(blobMissing?.context.errno, 'ENOENT');
});

test('artifact: broken metadata is isolated, the other task records are read', async () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const file = path.join(SB, 'meta.patch');
  writeFileSync(file, 'diff\n');
  const sent = await engine.send(id, {
    from: 'owner',
    to: ['w-api'],
    type: 'artifact',
    body: 'diff',
    artifact: { path: file },
  });
  const dir = path.join(engine.home, 'tasks', id, 'artifacts');
  writeFileSync(path.join(dir, '20260902T101100000-0009-cccccc.json'), '{broken');
  const listed = engine.listArtifacts(id);
  assert.deepEqual(
    listed.artifacts.map((a) => a.id),
    [sent.artifact.id],
  );
  assert.equal(listed.broken.length, 1);
  assert.ok(
    existsSync(path.join(engine.home, 'tasks', id, 'broken', 'artifacts', '20260902T101100000-0009-cccccc.json')),
  );
});

test('an orphan blob sits until prune, and prune takes the task whole', async (t) => {
  const root = sandbox();
  const file = path.join(SB, 'orphan.patch');
  writeFileSync(file, 'contents without a name\n');
  // A crash between the blob and the metadata leaves the contents without
  // a single reference to them.
  const broken = crashAt(root, 'blob', { at: 0 });
  const id = taskWith(broken);
  await refusalAsync(() =>
    broken.send(id, {
      from: 'owner',
      to: ['w-api'],
      type: 'artifact',
      body: 'diff',
      artifact: { path: file },
    }),
  );
  const engine = openEngine({ root, policy: allowAll, now: clock() });
  await t.test('orphan blob: the contents sit, there is no metadata on them', () => {
    assert.equal(engine.orphanBlobs(id).length, 1);
    assert.deepEqual(engine.listArtifacts(id).artifacts, []);
  });
  await t.test('orphan blob: recovery does not touch it', () => {
    engine.recover(id);
    assert.equal(engine.orphanBlobs(id).length, 1);
  });
  await t.test('prune of an active task refuses', () => {
    assert.equal(refusal(() => engine.prune(id)).code, 'task-active');
    assert.ok(existsSync(path.join(engine.home, 'tasks', id)));
  });
  await t.test('prune of a closed one takes both the blobs and the correspondence', () => {
    engine.closeTask(id);
    const pruned = engine.prune(id);
    assert.equal(pruned.blobs, 1);
    assert.ok(pruned.bytes > 0);
    assert.ok(!existsSync(path.join(engine.home, 'tasks', id)));
  });
});

// ── Isolation of a damaged task ──────────────────────────────────────────────────────

test('a damaged task blocks only itself', async (t) => {
  const engine = open(sandbox());
  const healthy = taskWith(engine, 'zhivaya-t20260902-100000');
  const sick = taskWith(engine, 'bitaya-t20260902-100001');
  await engine.send(healthy, { from: 'owner', to: ['w-api'], type: 'task', body: 'working' });
  writeFileSync(path.join(engine.home, 'tasks', sick, 'task.json'), '{a truncated journal');

  await t.test('the listing returns the healthy and names the spoiled', () => {
    const listed = engine.listTasks();
    assert.deepEqual(
      listed.tasks.map((t2) => t2.id),
      [healthy],
    );
    assert.equal(listed.broken.length, 1);
    // A spoiled task is named as a PAIR, not as a ready string: id and
    // reason arrive separately, because the text for a person is assembled
    // by the adapter — it still needs the file path.
    assert.equal(listed.broken[0].id, sick);
    assert.match(listed.broken[0].note, /did not parse/);
  });
  await t.test('reading the spoiled one refuses with its own code', () => {
    assert.equal(refusal(() => engine.readTask(sick)).code, 'task-broken');
  });
  await t.test('the healthy task keeps working', () => {
    assert.deepEqual(
      engine.read(healthy, 'w-api').messages.map((m) => m.body),
      ['working'],
    );
  });
  await t.test('recovery across all tasks does not stumble on the spoiled one', () => {
    assert.deepEqual(engine.recover().repairs, []);
  });
});

test('history and recovery cover readable tasks while listing names a broken journal', async () => {
  const root = sandbox();
  const seed = open(root, { recover: false });
  const readable = taskWith(seed, 'readable-t20260910-100000');
  const broken = taskWith(seed, 'broken-t20260910-100001');
  await seed.send(readable, { from: 'owner', to: ['w-api'], type: 'task', body: 'history' });
  await seed.send(broken, { from: 'owner', to: ['w-api'], type: 'task', body: 'discarded' });
  seed.read(readable, 'w-api');
  seed.read(broken, 'w-api');

  // Leave a recoverable intent under the readable task, then spoil the other
  // task's journal. The two records model one task that can be served and one
  // that the list walk must report without opening.
  const interrupted = crashAt(root, 'intent');
  await refusalAsync(() =>
    interrupted.send(readable, {
      from: 'owner',
      to: ['w-api'],
      type: 'status',
      body: 'recover',
    }),
  );
  const interruptedBroken = crashAt(root, 'intent');
  await refusalAsync(() =>
    interruptedBroken.send(broken, {
      from: 'owner',
      to: ['w-api'],
      type: 'status',
      body: 'discarded recovery',
    }),
  );
  writeFileSync(path.join(seed.home, 'tasks', broken, 'task.json'), '{unreadable journal');

  const engine = open(root, { recover: false });
  const listed = engine.listTasks();
  const history = engine.history({ all: true });
  const recovered = engine.recover();

  assert.deepEqual(
    listed.tasks.map((task) => task.id),
    [readable],
  );
  assert.deepEqual(
    listed.broken.map(({ id, code }) => ({ id, code })),
    [{ id: broken, code: 'task-broken' }],
  );
  assert.deepEqual(
    history.entries.map((entry) => entry.task),
    [readable],
  );
  assert.deepEqual(
    history.entries.map((entry) => entry.message.body),
    ['history'],
  );
  assert.deepEqual(history.broken, []);
  assert.deepEqual(
    recovered.repairs.map(({ task }) => task),
    [readable],
  );
  assert.deepEqual(recovered.broken, []);
  assert.deepEqual(recovered.failed, []);
});

// ── a mix of mechanism versions ────────────────────────────────────────────────────
//
// After `sync` a live session keeps working with the bus MCP server raised
// at its start from the PREVIOUS release, and a worker of the new release
// puts in the journal a record with a capabilities snapshot the former
// validator does not know. This does not weaken the schema: an unfamiliar
// field is still a refusal. What differs is the TEXT and the code — "start
// a new session" instead of "the journal does not match the schema", because
// it is cured by a new session, not by fixing the journal.
//
// The reader version is named by whoever opens the engine, and in this file
// the suite plays that part: the package has no module-level piggy bank —
// a foreign value arrives as an argument, like home and policy.

// A capabilities snapshot with a field the reader does not know: that is
// what a newer-mechanism record looks like — it has more fields of its own,
// and their names are unknown to the reader by construction.
const AHEAD_CAPS = { ...CAPS, resume: true };

// The journal is assembled each time from the ORIGINAL snapshot, not from
// what sits on disk after a neighbouring check: metadata fields merge, and
// the version of the previous edition would reach the "there is no version
// in the record" check.
const pristine = new Map();

// Addresses of the fixture participants: a refusal names the address to a
// person, not the mailbox-directory id.
const ADDRESS = { owner: 'orchestrator', 'w-api': 'worker:api', 'w-docs': 'worker:docs' };

/**
 * A journal where the participant record `on` was made by mechanism version
 * `version`, and its capabilities snapshot is `caps`. `marked` also marks
 * someone else with a version, without touching their snapshot: that is
 * what the journal looks like after `sync` — the new CLI rewrites the
 * owner too.
 */
function journalFrom(engine, id, { version, caps = AHEAD_CAPS, patch = {}, on = 'w-api', marked = {} }) {
  const file = path.join(engine.home, 'tasks', id, 'task.json');
  if (!pristine.has(file)) pristine.set(file, readFileSync(file, 'utf8'));
  const meta = JSON.parse(pristine.get(file));
  const versions = { ...marked, ...(version === null ? {} : { [on]: version }) };
  const participants = meta.participants.map((p) => ({
    ...p,
    ...(p.id === on ? { capabilities: caps } : {}),
    metadata: {
      ...p.metadata,
      address: ADDRESS[p.id] ?? p.id,
      ...(versions[p.id] ? { [MECHANISM_VERSION_FIELD]: versions[p.id] } : {}),
    },
  }));
  writeFileSync(file, JSON.stringify({ ...meta, participants, ...patch }, null, 2));
  return file;
}

test('bulk task listing preserves newer-version and damaged journal codes', () => {
  const engine = open(sandbox(), { cli: '0.63.0' });
  const ahead = taskWith(engine, 'ahead-t20260902-100010');
  const damaged = taskWith(engine, 'damaged-t20260902-100011');
  journalFrom(engine, ahead, { version: '0.64.0' });
  writeFileSync(path.join(engine.home, 'tasks', damaged, 'task.json'), '{truncated journal');

  const listed = engine.listTasks();
  assert.deepEqual(
    listed.broken.map(({ id, code }) => ({ id, code })),
    [
      { id: ahead, code: 'schema-version-unsupported' },
      { id: damaged, code: 'task-broken' },
    ],
  );
});

test('bulk task listing classifies a non-ENOENT journal read refusal as task-broken', () => {
  const root = sandbox();
  const seed = open(root, { recover: false });
  const id = taskWith(seed, 'unreadable-t20260902-100012');
  const journal = path.join(seed.home, 'tasks', id, 'task.json');
  let errno = 'EACCES';
  const engine = open(root, {
    recover: false,
    faults: (step, info) => {
      if (step !== 'task-read' || info.task !== id) return;
      throw Object.assign(new Error(`${errno}: injected task journal read refusal`), { code: errno });
    },
  });

  assert.ok(existsSync(journal), 'the refused journal was not present on disk');
  const listed = engine.listTasks();
  assert.deepEqual(
    listed.broken.map(({ id: task, code }) => ({ task, code })),
    [{ task: id, code: 'task-broken' }],
  );
  assert.match(listed.broken[0].note, /EACCES/);
  const refused = refusal(() => engine.readTask(id));
  assert.equal(refused.code, 'task-broken');
  assert.equal(refused.context.errno, 'EACCES');

  errno = 'ENOENT';
  const vanished = refusal(() => engine.readTask(id));
  assert.equal(vanished.code, 'task-not-found');
  assert.equal(vanished.context.errno, 'ENOENT');
});

test('a record of a mechanism newer than the reader — the refusal calls for a new session, not to fix the journal', async (t) => {
  const engine = open(sandbox(), { cli: '0.63.0' });
  const id = taskWith(engine);

  await t.test('extra fields plus a newer version — its own code and honest text', () => {
    journalFrom(engine, id, { version: '0.64.0' });
    const e = refusal(() => engine.readTask(id));
    assert.equal(e.code, 'schema-version-unsupported');
    // The text names BOTH versions, the participant, and the cure: without
    // the cure a person fixes a journal that is whole.
    assert.match(e.message, /participant worker:api was written by mechanism 0\.64\.0/);
    assert.match(e.message, /this session runs 0\.63\.0/);
    assert.match(e.message, /start a new session/);
    assert.match(e.message, /the bus MCP server starts from the installed release/);
    assert.equal(e.context.participant, 'worker:api');
  });

  await t.test('the same extra fields without a version on the record — the former refusal in the former text', () => {
    journalFrom(engine, id, { version: null });
    const e = refusal(() => engine.readTask(id));
    assert.equal(e.code, 'task-broken');
    assert.match(e.message, /does not match the schema/);
    assert.ok(!/start a new session/.test(e.message), e.message);
  });

  // The second move of the mutation probe: a naive edition "version ≠ mine
  // — a mix of versions" must redden both checks below, because both name
  // a version different from the reader only the other way, or not
  // different at all.
  await t.test('a version on the record OLDER than the reader — the former refusal, not a mix of versions', () => {
    journalFrom(engine, id, { version: '0.62.0' });
    const e = refusal(() => engine.readTask(id));
    assert.equal(e.code, 'task-broken');
    assert.ok(!/start a new session/.test(e.message), e.message);
  });

  await t.test('a version on the record EQUAL to the reader version — the former refusal', () => {
    journalFrom(engine, id, { version: '0.63.0' });
    assert.equal(refusal(() => engine.readTask(id)).code, 'task-broken');
  });

  // The first move of the probe on the "there are extra fields" condition:
  // the journal is newer, but the breakage is not in them — that is
  // spoilage, and it is cured by isolating the task, not by a new session.
  await t.test('a newer version, and the breakage is not in the extra fields — the former task-broken', () => {
    journalFrom(engine, id, { version: '0.64.0', caps: CAPS, patch: { title: '' } });
    const e = refusal(() => engine.readTask(id));
    assert.equal(e.code, 'task-broken');
    assert.match(e.message, /does not match the schema/);
    assert.ok(!/start a new session/.test(e.message), e.message);
  });

  // The named participant is the one whose record the validator stumbled
  // on, not the first one with a marker: `sync` rewrites the owner too,
  // and they are first in the journal.
  await t.test(
    'the participant named is the one whose record the validator stumbled on, not the first with a marker',
    () => {
      journalFrom(engine, id, { version: '0.64.0', on: 'w-docs', marked: { owner: '0.64.0' } });
      const e = refusal(() => engine.readTask(id));
      assert.equal(e.code, 'schema-version-unsupported');
      assert.equal(e.context.participant, 'worker:docs');
      assert.match(e.message, /participant worker:docs/);
    },
  );

  // A placement guard of the check: it lives INSIDE the invalid-verdict
  // branch, and a valid journal has no right to stumble on the version
  // by itself.
  await t.test('a newer version, no extra fields — the journal is read as usual', () => {
    journalFrom(engine, id, { version: '0.64.0', caps: CAPS });
    assert.equal(engine.readTask(id).id, id);
  });
});

test('the reader version is not named at open — the former path whole', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  journalFrom(engine, id, { version: '99.0.0' });
  assert.equal(refusal(() => engine.readTask(id)).code, 'task-broken');
});

test('a journal of a newer version is not declared spoiled', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const file = path.join(engine.home, 'tasks', id, 'task.json');
  const meta = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...meta, schemaVersion: 2 }, null, 2));
  assert.equal(refusal(() => engine.readTask(id)).code, 'schema-version-unsupported');
});

// The journal arrives in place through `rename`, like a message: a hard
// link on the former file holds the former contents. Written over itself
// (`writeFileSync`) it would change by the link too — and between truncate
// and write a parallel reader sees an empty file and answers "the journal
// does not read" about a live task. The subject is the engine `writeTask`,
// and the mutation probe on it is substituting `writeJsonAtomic` with
// `writeFileSync` in `v1/store.ts`.
test('the journal is not written over itself — the new file stands through rename', () => {
  const engine = open(sandbox());
  const id = taskWith(engine);
  const file = path.join(engine.home, 'tasks', id, 'task.json');
  const held = path.join(engine.home, 'held-journal.json');
  linkSync(file, held);
  engine.patchTask(id, { title: 'renamed' });
  assert.equal(JSON.parse(readFileSync(held, 'utf8')).title, 'demo', 'the former link saw the new record');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).title, 'renamed');
});

function treeSnapshot(dir) {
  if (!existsSync(dir)) return [];
  const walk = (current) =>
    readdirSync(current)
      .sort()
      .flatMap((name) => {
        const entryPath = path.join(current, name);
        const rel = path.relative(dir, entryPath);
        const stat = lstatSync(entryPath);
        if (stat.isSymbolicLink()) return [[rel, `symlink:${readlinkSync(entryPath)}`]];
        if (stat.isDirectory()) return [[rel, 'dir'], ...walk(entryPath)];
        return [[rel, createHash('sha256').update(readFileSync(entryPath)).digest('hex')]];
      });
  return walk(dir);
}

test('inspectStoreMigrationState and openEngine share one read-only marker contract', async (t) => {
  await t.test('ordinary, empty, non-existent and completed-migration homes return ok without creating files', () => {
    const root = sandbox();
    const missingHome = path.join(root, '.promptobus');
    const beforeMissing = treeSnapshot(root);
    assert.deepEqual(inspectStoreMigrationState(missingHome), { status: 'ok', home: path.resolve(missingHome) });
    assert.deepEqual(treeSnapshot(root), beforeMissing);
    assert.equal(existsSync(missingHome), false);

    const populatedRoot = sandbox();
    const populatedHome = path.join(populatedRoot, '.promptobus');
    mkdirSync(path.join(populatedHome, 'migration-broken', 'old'), { recursive: true });
    writeFileSync(path.join(populatedHome, 'migrated.json'), '{"from":"historical"}\n');
    writeFileSync(path.join(populatedHome, 'migration-broken', 'old', 'sentinel'), 'keep\n');
    const beforePopulated = treeSnapshot(populatedRoot);
    for (const spelling of [populatedHome, `${populatedHome}/`, `${populatedHome}/.`]) {
      assert.deepEqual(inspectStoreMigrationState(spelling), { status: 'ok', home: path.resolve(populatedHome) });
    }
    assert.deepEqual(treeSnapshot(populatedRoot), beforePopulated);
    assert.doesNotThrow(() => openEngine({ home: populatedHome, policy: allowAll, recover: false }));
    assert.deepEqual(treeSnapshot(populatedRoot), beforePopulated);

    const fileHome = path.join(sandbox(), '.promptobus');
    writeFileSync(fileHome, 'plain-file\n');
    assert.deepEqual(inspectStoreMigrationState(fileHome), { status: 'ok', home: path.resolve(fileHome) });
  });

  await t.test(
    'refuses .promptobus.migrating, .promptobus.migrating.lock, and migrating.json identically to openEngine',
    () => {
      const cases = [
        {
          label: 'sibling .promptobus.migrating directory',
          setup: (root) => {
            const marker = path.join(root, '.promptobus.migrating');
            mkdirSync(marker, { recursive: true });
            writeFileSync(path.join(marker, 'sentinel'), 'preserve\n');
            return { home: path.join(root, '.promptobus'), marker, reason: 'migrating-dir' };
          },
        },
        {
          label: 'sibling .promptobus.migrating.lock file',
          setup: (root) => {
            const marker = path.join(root, '.promptobus.migrating.lock');
            writeFileSync(marker, 'lock\n');
            return { home: path.join(root, '.promptobus'), marker, reason: 'migrating-lock' };
          },
        },
        {
          label: 'migrating.json inside store home',
          setup: (root) => {
            const home = path.join(root, '.promptobus');
            const marker = path.join(home, 'migrating.json');
            mkdirSync(home, { recursive: true });
            writeFileSync(marker, '{unfinished');
            return { home, marker, reason: 'migrating-marker' };
          },
        },
        {
          label: 'reserved missing .promptobus.migrating home',
          setup: (root) => {
            const home = path.join(root, '.promptobus.migrating');
            return { home, marker: home, reason: 'migrating-dir' };
          },
        },
        {
          label: 'reserved missing .promptobus.migrating.lock home',
          setup: (root) => {
            const home = path.join(root, '.promptobus.migrating.lock');
            return { home, marker: home, reason: 'migrating-lock' };
          },
        },
        {
          label: 'dangling symlink named .promptobus.migrating',
          setup: (root) => {
            const marker = path.join(root, '.promptobus.migrating');
            symlinkSync(path.join(root, 'does-not-exist'), marker);
            return { home: path.join(root, '.promptobus'), marker, reason: 'migrating-dir' };
          },
        },
        {
          label: 'dangling symlink named migrating.json',
          setup: (root) => {
            const home = path.join(root, 'custom');
            const marker = path.join(home, 'migrating.json');
            mkdirSync(home, { recursive: true });
            symlinkSync(path.join(root, 'does-not-exist'), marker);
            return { home, marker, reason: 'migrating-marker' };
          },
        },
      ];

      for (const item of cases) {
        const root = sandbox();
        const { home, marker, reason } = item.setup(root);
        const before = treeSnapshot(root);
        let faultCalls = 0;
        const state = inspectStoreMigrationState(home);
        assert.deepEqual(
          state,
          {
            status: 'unfinished-migration',
            home: path.resolve(home),
            marker: path.resolve(marker),
            reason,
          },
          item.label,
        );
        const err = refusal(() =>
          openEngine({
            home,
            policy: allowAll,
            faults: () => {
              faultCalls += 1;
            },
          }),
        );
        assert.equal(err.code, 'schema-invalid', item.label);
        assert.equal(err.context.file, state.marker, item.label);
        assert.equal(faultCalls, 0, `${item.label}: openEngine must refuse before recovery`);
        assert.deepEqual(treeSnapshot(root), before, `${item.label}: directory contents and hashes must not change`);
      }
    },
  );

  await t.test('resolves symlink aliases and symlinked parents without mutating either side', () => {
    for (const [name, reason] of [
      ['.promptobus.migrating', 'migrating-dir'],
      ['.promptobus.migrating.lock', 'migrating-lock'],
    ]) {
      const root = sandbox();
      const target = sandbox();
      const pending = path.join(target, name);
      mkdirSync(pending, { recursive: true });
      const alias = path.join(root, 'explicit-mail');
      symlinkSync(pending, alias, 'junction');
      const beforeRoot = treeSnapshot(root);
      const beforeTarget = treeSnapshot(target);

      const state = inspectStoreMigrationState(alias);
      assert.equal(state.status, 'unfinished-migration');
      assert.equal(state.home, path.resolve(alias));
      assert.equal(state.reason, reason);
      assert.equal(path.basename(state.marker), name);
      const err = refusal(() => openEngine({ home: alias, policy: allowAll }));
      assert.equal(err.code, 'schema-invalid');
      assert.equal(err.context.file, state.marker);
      assert.deepEqual(treeSnapshot(root), beforeRoot);
      assert.deepEqual(treeSnapshot(target), beforeTarget);
    }

    const root = sandbox();
    const target = sandbox();
    const canonicalHome = path.join(target, '.promptobus');
    mkdirSync(canonicalHome, { recursive: true });
    const siblingLock = path.join(target, '.promptobus.migrating.lock');
    writeFileSync(siblingLock, 'lock\n');
    const alias = path.join(root, 'current-alias');
    symlinkSync(canonicalHome, alias, 'junction');
    const beforeTarget = treeSnapshot(target);
    const state = inspectStoreMigrationState(alias);
    assert.equal(state.status, 'unfinished-migration');
    assert.equal(state.reason, 'migrating-lock');
    assert.equal(path.basename(state.marker), '.promptobus.migrating.lock');
    const err = refusal(() => openEngine({ home: alias, policy: allowAll }));
    assert.equal(err.code, 'schema-invalid');
    assert.equal(err.context.file, state.marker);
    assert.deepEqual(treeSnapshot(target), beforeTarget);

    const parentAliasRoot = sandbox();
    const parentTarget = sandbox();
    mkdirSync(path.join(parentTarget, '.promptobus.migrating'), { recursive: true });
    const parentAlias = path.join(parentAliasRoot, 'ws-alias');
    symlinkSync(parentTarget, parentAlias, 'junction');
    const missingUnderAlias = path.join(parentAlias, '.promptobus');
    const beforeParentTarget = treeSnapshot(parentTarget);
    const parentState = inspectStoreMigrationState(missingUnderAlias);
    assert.equal(parentState.status, 'unfinished-migration');
    assert.equal(parentState.reason, 'migrating-dir');
    assert.equal(
      refusal(() => openEngine({ home: missingUnderAlias, policy: allowAll })).context.file,
      parentState.marker,
    );
    assert.deepEqual(treeSnapshot(parentTarget), beforeParentTarget);
    assert.equal(existsSync(path.join(parentTarget, '.promptobus')), false);
  });

  await t.test('aborts before recovery when a pending intent exists beside migrating.json', async () => {
    const root = sandbox();
    const broken = crashAt(root, 'intent');
    const id = taskWith(broken, 'pending-t20260912-100000');
    await refusalAsync(() => broken.send(id, { from: 'owner', to: ['w-api'], type: 'task', body: 'unrecovered' }));
    const home = path.join(root, '.promptobus');
    const intentsDir = path.join(home, 'tasks', id, 'intents');
    assert.equal(openIntents(intentsDir).length, 1);

    const marker = path.join(home, 'migrating.json');
    writeFileSync(marker, '{unfinished');
    const before = treeSnapshot(root);
    let faultCalls = 0;

    assert.deepEqual(inspectStoreMigrationState(home), {
      status: 'unfinished-migration',
      home: path.resolve(home),
      marker: path.resolve(marker),
      reason: 'migrating-marker',
    });
    const err = refusal(() =>
      openEngine({
        home,
        policy: allowAll,
        recover: true,
        faults: () => {
          faultCalls += 1;
        },
      }),
    );
    assert.equal(err.code, 'schema-invalid');
    assert.equal(err.context.file, path.resolve(marker));
    assert.equal(faultCalls, 0);
    assert.equal(openIntents(intentsDir).length, 1);
    assert.deepEqual(treeSnapshot(root), before);
  });

  await t.test('handles relative paths and dangling symlink homes without throwing', () => {
    const root = sandbox();
    const home = path.join(root, '.promptobus');
    const relHome = path.relative(process.cwd(), home);
    assert.deepEqual(inspectStoreMigrationState(relHome), { status: 'ok', home: path.resolve(home) });

    const sibling = path.join(root, '.promptobus.migrating.lock');
    writeFileSync(sibling, 'lock\n');
    assert.deepEqual(inspectStoreMigrationState(relHome), {
      status: 'unfinished-migration',
      home: path.resolve(home),
      marker: path.resolve(sibling),
      reason: 'migrating-lock',
    });

    const danglingRoot = sandbox();
    const danglingAlias = path.join(danglingRoot, 'dangling-home');
    symlinkSync(path.join(danglingRoot, 'missing-target'), danglingAlias);
    assert.deepEqual(inspectStoreMigrationState(danglingAlias), {
      status: 'ok',
      home: path.resolve(danglingAlias),
    });

    const danglingReserved = path.join(danglingRoot, '.promptobus.migrating');
    symlinkSync(path.join(danglingRoot, 'missing-target'), danglingReserved);
    assert.deepEqual(inspectStoreMigrationState(danglingReserved), {
      status: 'unfinished-migration',
      home: path.resolve(danglingReserved),
      marker: path.resolve(danglingReserved),
      reason: 'migrating-dir',
    });
  });
});
