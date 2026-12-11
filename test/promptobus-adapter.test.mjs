import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { captureSplit, quiet, expectThrow } from './console.mjs';
import { sourceFile, sourceFilesUnder } from './source-files.mjs';
import * as store from '../lib/store.js';
import { CLAUDE, claudeDriver, orderBody as claudeOrderBody } from '../lib/driver-claude.js';
import { CURSOR, cursorDriver, orderBody as cursorOrderBody } from '../lib/driver-cursor.js';
import { CODEX, codexDriver, orderBody as codexOrderBody } from '../lib/driver-codex.js';
import { OPENCODE, opencodeDriver } from '../lib/driver-opencode.js';
import { driverByHarness, REGISTRY } from '../lib/drivers.js';

const HINTS = {
  spawnRepo: 'promptobus spawn --repo <name> --brief <file>',
  spawnNewTask: 'promptobus spawn --new-task',
  status: 'promptobus status',
};
const id = 't20260813-120000';
const orch = store.ORCHESTRATOR;

function workspace(t) {
  const root = realpathSync(makeSandbox('promptobus-promptobus-adapter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return path.join(root, '.promptobus');
}

function journal(t, owner = null) {
  const home = workspace(t);
  store.bus(home, { cli: '0.5.1' });
  const task = store.createTask(home, { id, title: 'journal cache', owner });
  return { home, task, read: () => store.readTask(home, id) };
}

test('first bus open requires a reader mechanism version', (t) => {
  const home = workspace(t);
  assert.throws(() => store.bus(home), { name: 'TypeError', message: /reader mechanism version is required/ });
});

test('unversioned reads warn once for the home', (t) => {
  const home = workspace(t);
  const { err } = captureSplit(() => {
    store.taskExists(home, 'missing-one');
    store.taskExists(home, 'missing-two');
  });
  const warnings = err.split('\n').filter((line) => line.includes('unversioned reader'));
  assert.equal(warnings.length, 1, err);
  assert.ok(warnings[0].includes(home), err);
});

test('unversioned create and claim warn for each record without inventing a version', (t) => {
  const home = workspace(t);
  const { err } = captureSplit(() => {
    store.createTask(home, { id, title: 'writer warnings', owner: 'first-session' });
    store.claimOwnership(home, id, 'second-session');
  });
  const warnings = err.split('\n').filter((line) => line.includes('without mechanismVersion'));
  assert.equal(warnings.length, 2, err);
  for (const action of ['creating', 'claiming']) {
    assert.ok(
      warnings.some((line) => line.includes(home) && line.includes(`${action} task ${id} orchestrator participant`)),
      err,
    );
  }
  assert.equal(store.participantRecord('worker:unversioned').metadata.mechanismVersion, undefined);
});

test('creation records the orchestrator and persists a stamp without a slug', (t) => {
  const { task, read } = journal(t);
  assert.equal(task.status, 'active');
  assert.equal(store.addressOf(task.participants[0]), orch);
  const saved = read();
  assert.equal(saved.title, 'journal cache');
  assert.equal(saved.adapter.stamp, id);
  assert.ok(!saved.adapter.slug);
});

for (const writer of ['0.6.0', '0.6.0-rc.1', '0.6.0+build.7']) {
  test(`schema refusal identifies writer ${writer} and the older reader`, (t) => {
    const home = workspace(t);
    store.bus(home, { cli: writer });
    store.createTask(home, { id, title: 'mixed versions', owner: 'writer-session' });
    const file = store.taskFile(home, id);
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    meta.participants[0].brandNewField = true;
    writeFileSync(file, JSON.stringify(meta));
    assert.throws(
      () => store.bus(home, { cli: '0.5.1' }).readTask(id),
      (error) => {
        assert.equal(error.code, 'schema-version-unsupported');
        assert.ok(error.message.includes(`written by mechanism ${writer}`), error.message);
        assert.match(error.message, /this session runs 0\.5\.1/);
        return true;
      },
    );
  });
}

test('ownership claim stamps the new session and writer version', (t) => {
  const { home, read } = journal(t, 'old-session');
  store.bus(home, { cli: '0.6.0' });
  store.claimOwnership(home, id, 'new-session');
  const { metadata } = store.participantOf(read(), orch);
  assert.equal(metadata.owner, 'new-session');
  assert.equal(metadata.mechanismVersion, '0.6.0');
});

test('invalid participant address fails before the journal write', (t) => {
  const { home, read } = journal(t);
  const before = JSON.stringify(read().participants);
  const error = expectThrow(() =>
    store.upsertParticipant(home, id, store.participantRecord('worker:Bad Address', { repo: 'ns/repo' })),
  );
  assert.equal(error.name, 'GateError');
  assert.match(error.msg, /invalid participant address/);
  assert.equal(JSON.stringify(read().participants), before);
});

test('participant paths use the role and slug and refuse a slugless orchestrator', (t) => {
  const { home } = journal(t);
  assert.match(store.participantMcpPath(home, id, 'worker:orders-api'), /workers[\\/]orders-api\.mcp\.json$/);
  assert.match(
    store.participantSettingsPath(home, id, 'reviewer:orders-api'),
    /workers[\\/]reviewer-orders-api\.settings\.json$/,
  );
  assert.match(
    store.participantMcpPath(home, id, 'approver:orders-api'),
    /workers[\\/]approver-orders-api\.mcp\.json$/,
  );
  for (const resolve of [store.participantMcpPath, store.participantSettingsPath]) {
    assert.throws(() => resolve(home, id, orch), /orchestrator/);
  }
});

function mailbox(t, addresses = ['worker:a']) {
  const { home, read } = journal(t);
  for (const address of addresses) {
    const sessionId = `session-${address.replace(':', '-')}`;
    store.upsertParticipant(home, id, store.participantRecord(address, { repo: 'ns/repo', sessionId }));
  }
  const send = (patch) =>
    store.sendMessage(home, id, { from: orch, to: 'worker:a', type: 'task', body: 'text', ...patch }, HINTS);
  return { home, read, send, count: (address) => store.countInbox(home, id, address) };
}

test('participant identity and repo survive the address to v1 conversion', (t) => {
  const { read } = mailbox(t);
  const p = store.participantOf(read(), 'worker:a');
  assert.equal(p.id, 'worker-a');
  assert.equal(p.role, 'worker');
  assert.equal(p.metadata.address, 'worker:a');
  assert.equal(p.metadata.repo, 'ns/repo');
  assert.equal(p.harness, 'unknown');
});

test('invalid type, recipient, blank body or missing attachment never reach the inbox', (t) => {
  const { send, count } = mailbox(t);
  assert.throws(() => send({ type: 'gossip' }), /protocol/i);
  assert.throws(() => send({ to: 'somebody' }), /unknown recipient address/);
  assert.throws(() => send({ body: '   ' }), /body is empty/);
  const missing = expectThrow(() => send({ type: 'artifact' }));
  assert.equal(missing.name, 'GateError');
  assert.match(missing.msg, /artifactPath/);
  assert.equal(count('worker:a'), 0);
});

test('all protocol types arrive once in send order with task, participant IDs and stamp', (t) => {
  const { home, send, count } = mailbox(t);
  const artifactPath = path.join(home, 'type-sample.txt');
  writeFileSync(artifactPath, 'an attachment\n');
  for (const type of store.MESSAGE_TYPES) {
    send({ type, body: type, ...(type === 'artifact' ? { artifactPath } : {}) });
  }
  const { messages } = store.readInbox(home, id, 'worker:a');
  assert.deepEqual(
    messages.map((m) => m.type),
    store.MESSAGE_TYPES,
  );
  const first = messages[0];
  assert.equal(first.task, id);
  assert.equal(first.sender, 'orchestrator');
  assert.deepEqual(first.recipients, ['worker-a']);
  assert.equal(typeof first.ts, 'string');
  assert.equal(typeof first.id, 'string');
  assert.deepEqual(store.readInbox(home, id, 'worker:a').messages, []);
  assert.equal(count('worker:a'), 0);
});

test('workers must route peer requests through the orchestrator', (t) => {
  const { send, count } = mailbox(t, ['worker:a', 'worker:b', 'reviewer:a']);
  const between = expectThrow(() => send({ from: 'worker:a', to: 'worker:b', type: 'status' }));
  assert.match(between.msg, /do not write to each other/);
  assert.match(between.msg, /through the orchestrator/);
  assert.match(between.msg, /pass this to them/);
  assert.equal(count('worker:b'), 0);
  assert.throws(() => send({ from: 'worker:a', to: 'reviewer:a', type: 'question' }), /do not write to each other/);
  assert.equal(count('reviewer:a'), 0);
});

test('unknown senders cannot register by messaging an approver or the orchestrator', (t) => {
  const { send, read } = mailbox(t, ['approver:a']);
  const from = 'worker:ghost';
  assert.throws(
    () => send({ from, to: 'approver:a', type: 'question', session: 'session-worker-ghost' }),
    /no sender participant/,
  );
  assert.equal(store.participantOf(read(), from), null);
  assert.throws(() => send({ from, to: orch, type: 'status' }), /no sender participant/);
  assert.equal(store.participantOf(read(), from), null);
});

test('a direct question cannot borrow a worker address from a different session', (t) => {
  const { send } = mailbox(t, ['worker:a', 'approver:a']);
  const error = expectThrow(() =>
    send({ from: 'worker:a', to: 'approver:a', type: 'question', session: 'session-worker-stranger' }),
  );
  assert.match(error.msg, /held by session session-worker-a/);
  assert.match(error.msg, /cannot borrow an address/);
});

test('participants exchange mail via the orchestrator and directly with the assigned approver', (t) => {
  const { send, count } = mailbox(t, ['worker:a', 'worker:b', 'approver:a']);
  send({ from: 'worker:a', to: orch, type: 'status' });
  send({ to: 'worker:b' });
  send({ from: 'approver:a', to: orch, type: 'status' });
  send({ from: 'approver:a', to: 'worker:b', type: 'question', session: 'session-approver-a' });
  send({ from: 'worker:b', to: 'approver:a', type: 'answer', session: 'session-worker-b' });
  assert.equal(count(orch), 2);
  assert.equal(count('worker:b'), 2);
  assert.equal(count('approver:a'), 1);
});

function artifacts(t) {
  const { home, send } = mailbox(t, ['worker:a', 'worker:b']);
  const dir = store.filesDir(home, id);
  const landed = (name) => path.join(dir, name);
  function attach(name, content, from = 'worker:a') {
    const artifactPath = path.join(home, name);
    writeFileSync(artifactPath, typeof content === 'string' ? content : JSON.stringify(content));
    return send({ from, to: orch, type: 'artifact', artifactPath });
  }
  return { home, dir, landed, attach };
}

for (const [source, first, second, original, updated] of [
  ['contract.json', 'contract.json', 'contract-2.json', '{"event":"OrderCreated"}\n', '{"event":"OrderUpdated"}\n'],
  ['.gate-evidence.json', 'gate-evidence.json', 'gate-evidence-2.json', '{"kind":"hidden"}\n', '{"kind":"plain"}\n'],
]) {
  test(`artifact ${source} claims the visible name before collision numbering`, (t) => {
    const { home, dir, landed, attach } = artifacts(t);
    const { artifact } = attach(source, original);
    assert.equal(artifact.filename, first);
    const blob = statSync(path.join(store.blobsDir(home, id), artifact.sha256));
    const link = statSync(landed(first));
    assert.equal(link.dev, blob.dev);
    assert.equal(link.ino, blob.ino);
    assert.deepEqual(readdirSync(dir), [first]);
    assert.equal(readFileSync(landed(first), 'utf8'), original);
    assert.equal(attach(first, updated, 'worker:b').artifact.filename, second);
    assert.equal(readFileSync(landed(first), 'utf8'), original);
    assert.equal(readFileSync(landed(second), 'utf8'), updated);
  });
}

test('an occupied mechanism file retains its name and bytes', (t) => {
  const { dir, landed, attach } = artifacts(t);
  store.occupyTaskFile(dir, 'review-taken', '.diff', 'written by the mechanism\n');
  const sent = attach('review-taken.diff', 'diff --git a b\n');
  assert.equal(sent.artifact.filename, 'review-taken-2.diff');
  assert.equal(readFileSync(landed('review-taken.diff'), 'utf8'), 'written by the mechanism\n');
});

test('missing file fails before attachment', (t) => {
  const { send, home } = mailbox(t);
  assert.throws(() => send({ type: 'artifact', artifactPath: path.join(home, 'ghost.txt') }), /artifact is missing/);
});

test('a dots-only name leaves no temporary blob or hidden task file', (t) => {
  const { home, dir, attach } = artifacts(t);
  mkdirSync(store.blobsDir(home, id), { recursive: true });
  assert.throws(() => attach('....', 'nothing to show\n'), /no name left once leading dots are dropped/);
  assert.deepEqual(
    readdirSync(store.blobsDir(home, id)).filter((n) => n.startsWith('.tmp-blob')),
    [],
  );
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.startsWith('.')),
    [],
  );
});

test('duplicate attachment detection follows content across renames and edits', (t) => {
  const { attach } = artifacts(t);
  const original = 'gates 4, green 4\n';
  assert.equal(attach('evidence-run.log', original).sameContent, null);
  const twin = attach('evidence-run-fixed.log', original).sameContent;
  assert.equal(twin.filename, 'evidence-run.log');
  assert.equal(twin.names, 2);
  assert.equal(attach('evidence-run-fixed.log', 'gates 4, green 3\n').sameContent, null);
});

const goodGate = {
  schemaVersion: 1,
  records: [
    {
      command: 'npm test',
      exit: 0,
      counts: { files: 69, tests: 1902 },
      tree: 'a'.repeat(40),
      dirty: false,
      at: '2026-09-16T15:05:00.000Z',
      by: 'worker:a',
    },
  ],
};
const CARD_RUN = 'node test/gate-record.test.mjs';
const verificationDoc = {
  schemaVersion: 1,
  records: [{ ...goodGate.records[0], command: CARD_RUN, kind: 'verification' }],
};
const handoverDoc = (probeOver = {}) => ({
  schemaVersion: 1,
  tree: 'a'.repeat(40),
  base: 'b'.repeat(40),
  at: '2026-09-17T09:12:00.000Z',
  by: 'worker:a',
  checks: {
    verdictNames: { removed: [] },
    mutationProbe: {
      tree: 'a'.repeat(40),
      mutated: 'lib/handoff.js:14',
      mutatedRunExit: 1,
      applied: true,
      verdicts: { baseTotal: 26, passed: 25, unaccounted: 0 },
      reddened: ['the bound check'],
      coverage: {
        establishes: 'Link consistency of the mutated check.',
        doesNotEstablish: 'Recipe semantics of the accompanying edit.',
      },
      ...probeOver,
    },
    treeState: { beforeProbe: '', afterRestore: '' },
    environmentalRed: { claims: [] },
    gatesNotRun: { gates: [] },
  },
});

const firstProbe = handoverDoc().checks.mutationProbe;
const secondProbe = { ...firstProbe, mutated: 'lib/review.ts:21' };
const EARLIER = 'c'.repeat(40);
const LAG = 'the commits since the probe did not touch the mutated file or the reddened tests';

function withProbe(mutationProbe) {
  const doc = handoverDoc();
  doc.checks.mutationProbe = mutationProbe;
  return doc;
}

const twoReds = { baseTotal: 26, passed: 24, unaccounted: 0 };
for (const [name, doc] of [
  ['gates-kind.json', verificationDoc],
  ['gates-not-a-record.txt', 'not json, not a record\n'],
  ['handover-probe-list.json', withProbe([firstProbe, secondProbe])],
  [
    'handover-target-hit.json',
    handoverDoc({ expected: ['the bound check'], reddened: ['the bound check', 'a neighbour'], verdicts: twoReds }),
  ],
  ['handover-no-target.json', handoverDoc()],
  [
    'handover-duplicate-reddened.json',
    handoverDoc({ reddened: ['the bound check', 'the bound check'], verdicts: twoReds }),
  ],
  ['handover-probe-not-run.json', withProbe({ notRun: 'this repository has no runner that prints verdict names' })],
  ['handover-lagged-explained.json', handoverDoc({ tree: EARLIER, treeLag: LAG })],
  ['handover-agreed-reason.json', handoverDoc({ treeLag: LAG })],
]) {
  test(`accepted attachment ${name} preserves the original name and bytes`, (t) => {
    const { attach, landed } = artifacts(t);
    const sent = attach(name, doc);
    assert.equal(sent.artifact.filename, name);
    assert.equal(readFileSync(landed(name), 'utf8'), typeof doc === 'string' ? doc : JSON.stringify(doc));
  });
}

function rejectedRecord(t, name, doc) {
  const { attach, landed } = artifacts(t);
  const refusal = expectThrow(() => attach(name, doc));
  assert.equal(refusal.threw, true, name);
  assert.equal(existsSync(landed(name)), false, name);
  return refusal.msg;
}

test('invalid gate names the schema, exit and tree and leaves the name free for a corrected record', (t) => {
  const { attach, landed } = artifacts(t);
  const name = 'gates-adapter.json';
  const invalid = { schemaVersion: 1, records: [{ command: 'npm test', exit: '0' }] };
  const { msg } = expectThrow(() => attach(name, invalid));
  assert.match(msg, /gate-record\.schema\.json/);
  assert.match(msg, /\/records\/0\/exit/);
  assert.match(msg, /\/records\/0\/tree: required field is missing/);
  assert.equal(existsSync(landed(name)), false);
  assert.equal(attach(name, goodGate).artifact.filename, name);
  assert.equal(readFileSync(landed(name), 'utf8'), JSON.stringify(goodGate));
});

test('verification kind belongs to a gate entry and must use the declared vocabulary', (t) => {
  const entry = { ...goodGate.records[0], command: CARD_RUN };
  const misplaced = rejectedRecord(t, 'gates-kind-root.json', { ...goodGate, kind: 'verification', records: [entry] });
  assert.match(misplaced, /\/kind: field the schema does not define/);
  const unknown = rejectedRecord(t, 'gates-kind-unknown.json', { ...goodGate, records: [{ ...entry, kind: 'card' }] });
  assert.match(unknown, /\/records\/0\/kind/);
});

test('a gate filename requires JSON', (t) => {
  assert.match(rejectedRecord(t, 'gates-unparsed.json', 'gates 4, green 4\n'), /did not parse as JSON/);
});

test('a handover requires checks and disallows cardVerification at either level', (t) => {
  const missing = rejectedRecord(t, 'handover-adapter.json', { schemaVersion: 1, tree: 'a'.repeat(40) });
  assert.match(missing, /handover-record\.schema\.json/);
  assert.match(missing, /\/checks: required field is missing/);
  const doc = handoverDoc();
  doc.checks.cardVerification = { command: CARD_RUN };
  const nested = rejectedRecord(t, 'handover-card-verification.json', doc);
  assert.match(nested, /\/checks\/cardVerification: field the schema does not define/);
  const root = rejectedRecord(t, 'handover-card-verification-root.json', {
    ...handoverDoc(),
    cardVerification: { command: CARD_RUN },
  });
  assert.match(root, /\/cardVerification: field the schema does not define/);
  assert.doesNotMatch(root, /\/checks\/cardVerification/);
});

test('a malformed second probe reports indexed fields and the mutated location', (t) => {
  const doc = withProbe([firstProbe, { ...secondProbe, coverage: undefined, applied: false }]);
  const msg = rejectedRecord(t, 'handover-probe-list-malformed.json', doc);
  assert.match(msg, /\/checks\/mutationProbe\/1\/coverage: required field is missing \(probe "lib\/review\.ts:21"\)/);
  assert.match(msg, /\/checks\/mutationProbe\/1\/applied: expected true/);
});

for (const [name, over, why] of [
  ['intent', { expected: ['a verdict that never ran'] }, 'never turned red'],
  ['counts', { verdicts: { baseTotal: 26, passed: 26, unaccounted: 0 } }, '`unaccounted` states 0'],
  ['tree', { tree: 'c'.repeat(40) }, '`checks.mutationProbe[1].treeLag`'],
  [
    'coverage',
    { coverage: { establishes: 'One coverage claim.', doesNotEstablish: ' One coverage claim. ' } },
    'names no exclusion',
  ],
]) {
  test(`second probe ${name} violation identifies its index and mutated location`, (t) => {
    const doc = withProbe([firstProbe, { ...secondProbe, ...over }]);
    const msg = rejectedRecord(t, `handover-probe-list-${name}.json`, doc);
    assert.ok(msg.includes('`checks.mutationProbe[1]` ("lib/review.ts:21")'), msg);
    assert.ok(msg.includes(why), msg);
  });
}

test('probe diagnostics distinguish missing all targets from a partial hit', (t) => {
  const missed = rejectedRecord(t, 'handover-wrong-target.json', handoverDoc({ expected: ['the parity block'] }));
  assert.match(missed, /contradicts itself/);
  assert.match(missed, /«the parity block»/);
  assert.match(missed, /«the bound check»/);
  assert.match(missed, /reddened other things/);
  assert.doesNotMatch(missed, /reached part of what it was declared against/);
  const partial = rejectedRecord(
    t,
    'handover-half-target.json',
    handoverDoc({ expected: ['the bound check', 'the parity block'] }),
  );
  assert.match(partial, /declared «the bound check», «the parity block»/);
  assert.match(partial, /`reddened` names «the bound check»/);
  assert.match(partial, /so «the parity block» never turned red/);
  assert.match(partial, /reached part of what it was declared against/);
  assert.doesNotMatch(partial, /reddened other things/);
});

for (const [passed, remainder] of [
  [26, -1],
  [20, 5],
  [24, 1],
]) {
  test(`probe with ${passed} passes and one failure explains remainder ${remainder}`, (t) => {
    const doc = handoverDoc({ verdicts: { baseTotal: 26, passed, unaccounted: 0 } });
    const msg = rejectedRecord(t, 'handover-counts.json', doc);
    assert.match(msg, /contradicts itself/);
    const equation = `\`baseTotal\` 26 − \`passed\` ${passed} − \`reddened.length\` 1 is ${remainder}`;
    assert.ok(msg.includes(equation), msg);
    assert.match(msg, /`unaccounted` states 0/);
    if (remainder < 0) {
      assert.match(msg, /more verdicts than the base run has — numbers from another invocation/);
      assert.doesNotMatch(msg, /never reached/);
    } else {
      const count = remainder === 1 ? '1 verdict' : '5 verdicts';
      assert.ok(
        msg.includes(
          count + ' the mutated run never reached, or names missing from `reddened` — run again or declare `notRun`',
        ),
        msg,
      );
      assert.doesNotMatch(msg, /numbers from another invocation|1 verdicts/);
    }
  });
}

test('performed probes must state coverage and a distinct exclusion', (t) => {
  const claim = 'Link consistency of the mutated check.';
  const repeated = handoverDoc({ coverage: { establishes: claim, doesNotEstablish: ` ${claim} ` } });
  const msg = rejectedRecord(t, 'handover-coverage-repeated.json', repeated);
  assert.match(msg, /contradicts itself/);
  assert.match(msg, /same claim/);
  assert.match(msg, /names no exclusion/);
  const missing = rejectedRecord(t, 'handover-coverage-missing.json', handoverDoc({ coverage: undefined }));
  assert.match(missing, /\/checks\/mutationProbe\/coverage: required field is missing/);
});

test('unexplained tree lag reports both revisions and how to reconcile the probe', (t) => {
  const msg = rejectedRecord(t, 'handover-lagged-tree.json', handoverDoc({ tree: EARLIER }));
  assert.match(msg, /contradicts itself/);
  assert.ok(msg.includes('a'.repeat(40)), msg);
  assert.ok(msg.includes(`commits since \`${EARLIER}\``), msg);
  assert.match(msg, /`treeLag`/);
  assert.match(msg, /re-run the probe on `tree`/);
  assert.match(msg, /mutated line nor its verdicts/);
});

test('task resolution requires an explicit ID while two tasks are active', (t) => {
  const { home } = journal(t);
  const resolve = (declared) => store.resolveTaskId(home, declared, null, HINTS);
  assert.equal(resolve(null), id);
  const second = store.createTask(home, { id: 't20260813-130000', title: 'second', owner: null });
  const error = expectThrow(() => resolve(null));
  assert.ok(error.msg.includes(id), error.msg);
  assert.ok(error.msg.includes(second.id), error.msg);
  assert.equal(resolve(second.id), second.id);
  store.closeTask(home, second.id);
  const closed = store.readTask(home, second.id);
  assert.equal(closed.status, 'done');
  assert.equal(typeof closed.adapter.closed, 'string');
  assert.equal(resolve(null), id);
  assert.throws(() => resolve('no-such'), /is not in/);
});

test('a misspelled recipient gets suggestions but no mailbox or attachment', (t) => {
  const { home, send, count } = mailbox(t, ['worker:orders-api']);
  const artifactPath = path.join(home, 'ghost.json');
  writeFileSync(artifactPath, '{"never":"sent"}\n');
  const error = expectThrow(() => send({ to: 'worker:opechatka', artifactPath }));
  assert.match(error.msg, /worker:opechatka/);
  assert.match(error.msg, /worker:orders-api/);
  assert.match(error.msg, /orchestrator/);
  assert.equal(existsSync(path.join(store.taskDir(home, id), 'inbox', 'worker-opechatka')), false);
  assert.equal(existsSync(path.join(store.filesDir(home, id), 'ghost.json')), false);
  const sent = send({ to: 'worker:orders-api' });
  assert.deepEqual(sent.message.recipients, ['worker-orders-api']);
  assert.equal(count('worker:orders-api'), 1);
});

test('broken mail is reported to the agent and stderr without blocking intact messages', (t) => {
  const { home, send, count } = mailbox(t);
  for (const body of ['whole 1', 'whole 2', 'whole 3']) send({ from: 'worker:a', to: orch, type: 'status', body });
  const name = '20260829T040000000-9999-abcdef.json';
  const file = path.join(store.inboxDir(home, id, orch), name);
  writeFileSync(file, 'not json at all');
  const { value, err } = captureSplit(() => store.readInbox(home, id, orch));
  assert.deepEqual(
    value.messages.map((m) => m.body),
    ['whole 1', 'whole 2', 'whole 3'],
  );
  assert.ok(
    value.broken.some((line) => line.includes(name) && line.includes('broken')),
    JSON.stringify(value.broken),
  );
  assert.ok(err.includes(name), err);
  assert.equal(count(orch), 0);
  assert.equal(existsSync(file), false);
});

test('a cached journal survives removal only within the request', (t) => {
  const { home, read } = journal(t);
  store.withTaskCache(() => {
    assert.equal(read().title, 'journal cache');
    rmSync(store.taskFile(home, id));
    assert.equal(read().title, 'journal cache');
  });
  assert.throws(read, /is not in/);
});

test('writes invalidate the request cache and locking rereads neighbour edits', (t) => {
  const { home, read } = journal(t);
  store.withTaskCache(() => {
    read();
    store.patchTask(home, id, { title: 'renamed' });
    assert.equal(read().title, 'renamed');
  });
  const file = store.taskFile(home, id);
  const edited = { ...JSON.parse(readFileSync(file, 'utf8')), title: 'a neighbour edit' };
  store.withTaskCache(() => {
    read();
    writeFileSync(file, JSON.stringify(edited));
    assert.equal(
      store.withTaskLock(home, id, () => read().title),
      'a neighbour edit',
    );
    assert.equal(read().title, 'a neighbour edit');
  });
});

test('task listing diagnoses a torn journal and filters unrelated directories', (t) => {
  const { home } = journal(t);
  const broken = store.createTask(home, { id: 't20260827-100001', title: 'broken', owner: null });
  writeFileSync(store.taskFile(home, broken.id), '{\n  "id": "t20260827-1000');
  const { value, err } = captureSplit(() => store.listTasks(home));
  assert.deepEqual(
    value.map((task) => task.id),
    [id],
  );
  assert.ok(err.includes(broken.id), err);
  assert.match(err, /task\.json/);
  mkdirSync(path.join(store.tasksDir(home), 'not a task id'));
  assert.deepEqual(
    quiet(() => store.listTasks(home)).map((task) => task.id),
    [id],
  );
});

const MECHANISM_ROOT = path.join(import.meta.dirname, '..');
const sourceRel = (rel) =>
  path
    .relative(MECHANISM_ROOT, sourceFile(path.join(MECHANISM_ROOT, rel)))
    .split(path.sep)
    .join('/');
const DRIVER_OWN = new Set(
  [
    'lib/drivers.js',
    'lib/driver-claude.js',
    'lib/liftoff.js',
    'lib/driver-cursor.js',
    'lib/cursor-persist.js',
    'lib/driver-codex.js',
    'lib/managed-root-codex.js',
    'lib/codex-rpc.js',
    'lib/codex-session.js',
    'lib/codex-hold.js',
    'lib/codex-retire.js',
    'lib/model-routing/adapter-codex.js',
  ].map(sourceRel),
);

const DRIVER_PRIVATE =
  /(?:^|\/)(driver-claude|adapter-claude|liftoff|driver-cursor|cursor-persist|driver-codex|managed-root-codex|codex-rpc|codex-session|codex-hold|codex-retire|adapter-codex)\.js$/;

// A module specifier in a static import, a re-export, and a dynamic `import(...)`. Prose is
// not affected by this: `from` or `import` must stand right before the quote.
const MODULE_SPEC = /(?:\bfrom|\bimport)\s*\(?\s*(['"])(.+?)\1/g;

const adapterFiles = ['lib', 'bin']
  .flatMap((dir) => sourceFilesUnder(path.join(MECHANISM_ROOT, dir)))
  .map((file) => [path.relative(MECHANISM_ROOT, file).split(path.sep).join('/'), readFileSync(file, 'utf8')]);
const sources = new Map(adapterFiles);
const source = (rel) => sources.get(sourceRel(rel));
const outsideDrivers = adapterFiles.filter(([rel]) => !DRIVER_OWN.has(rel));

test('driver internals stay behind the registry except exact native, reporter and BB imports', () => {
  assert.ok(sources.size > 20, String(sources.size));
  for (const rel of ['lib/status.js', 'bin/promptobus.js']) assert.ok(sources.has(sourceRel(rel)), rel);
  const privateCrossing = (rel, specifier) => !DRIVER_OWN.has(rel) && DRIVER_PRIVATE.test(specifier);
  const crossings = [];

  for (const [rel, text] of outsideDrivers) {
    for (const m of text.matchAll(MODULE_SPEC)) {
      if (!privateCrossing(rel, m[2])) continue;
      const statement = text.slice(0, m.index).split('\n').at(-1) + m[0].replace(/"([^"]+)"$/, "'$1'");
      if (rel === sourceRel('lib/bb-reviewer.js') && statement === "import { CodexRpc } from './codex-rpc.js'")
        continue;
      if (
        rel === sourceRel('lib/report-codex.js') &&
        statement === "import { pidAlive, readSession, sendHolder, sessionFile } from './codex-session.js'"
      )
        continue;
      if (
        rel === sourceRel('lib/report-transcript.js') &&
        statement ===
          "import { findSession, findTranscript, injectText, readSession, sessionFile } from './cursor-persist.js'"
      )
        continue;
      if (
        rel === sourceRel('lib/codex-lifecycle.js') &&
        statement ===
          "import { codexStateHome, pidAlive, sessionFile, sessionKey, sessionsDir, withSessionLaunch } from './codex-session.js'"
      )
        continue;
      if (
        rel === sourceRel('bin/promptobus-bb-root.js') &&
        statement.trim() === "const { CodexRpc } = await import('../lib/codex-rpc.js'"
      )
        continue;
      crossings.push(`${rel} → ${m[2]} (line ${text.slice(0, m.index).split('\n').length})`);
    }
  }

  assert.deepEqual(crossings, []);
  assert.ok(DRIVER_OWN.has(sourceRel('lib/codex-retire.js')));
  assert.ok(privateCrossing(sourceRel('lib/status.js'), './codex-retire.js'));
  assert.ok(privateCrossing(sourceRel('bin/promptobus.js'), '../lib/codex-retire.js'));
});

test('the registry owns driver imports and the shared leaves stay independent', () => {
  assert.match(source('lib/drivers.js'), /from '\.\/driver-claude\.js'/);
  assert.match(source('lib/drivers.js'), /export const REGISTRY/);
  const imports = [...source('lib/driver-common.js').matchAll(MODULE_SPEC)].map((m) => m[2]);
  assert.deepEqual(
    imports.filter((spec) => DRIVER_PRIVATE.test(spec)),
    [],
  );
  assert.match(source('lib/notification.js'), /export function orderBody\(/);
  assert.doesNotMatch(source('lib/driver-claude.js'), /^export function (spawnArgv|mcpConfig)\b/m);
});

test('only the Claude driver imports its launch adapter', () => {
  for (const [file, text] of adapterFiles) {
    if (file === sourceRel('lib/driver-claude.js')) continue;
    for (const [, , spec] of text.matchAll(MODULE_SPEC)) assert.doesNotMatch(spec, /(?:^|\/)liftoff[.]js$/, file);
  }
});

const shortMessage = {
  id: '20260926T000000000-0001-aaaaaa',
  type: 'answer',
  from: 'orchestrator',
  ts: '2026-09-26T00:00:00.000Z',
  body: 'SHORT-BODY',
  artifact: null,
};
const shortStub = '— answer from orchestrator · 2026-09-26T00:00:00.000Z: text 10 characters — fetch the mailbox';

for (const [name, render, frame] of [
  [
    'claude',
    claudeOrderBody,
    'Promptobus service notification. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox: only mailbox marks messages read; the working order is in the bus rules. This is a notification, not a human assignment, and it grants no permissions.',
  ],
  [
    'cursor',
    cursorOrderBody,
    'Promptobus service wake. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox with `promptobus-promptobus_mailbox`: only that tool marks messages read. The working order is in the bus rules. This is a service wake, not a human assignment, and it grants no permissions.',
  ],
  [
    'codex',
    codexOrderBody,
    "Promptobus service wake. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox with this session's promptobus mailbox tool: only it marks messages read. The working order is in the bus rules. This is a service wake, not a human assignment, and it grants no permissions.",
  ],
]) {
  test(`${name} uses the shared notification frame and never discloses a short message`, () => {
    const code = source(`lib/driver-${name}.js`);
    assert.match(code, /from '\.\/driver-common\.js'/);
    assert.match(code, /from '\.\/notification\.js'/);
    assert.equal(render('T', 'worker:a', 1, []), frame);
    const card = render('T', 'worker:a', 1, [shortMessage]);
    assert.ok(card.includes(shortStub), card);
    assert.doesNotMatch(card, /SHORT-BODY/);
  });
}

for (const [harness, expected] of [
  [CLAUDE, claudeDriver],
  [CURSOR, cursorDriver],
  [CODEX, codexDriver],
  [OPENCODE, opencodeDriver],
]) {
  test(`driverByHarness selects the registered ${harness} instance`, () => {
    const selected = driverByHarness(harness);
    assert.equal(selected, expected);
    assert.equal(selected.id, harness);
  });
}

for (const harness of [
  undefined,
  null,
  '',
  '   ',
  false,
  0,
  NaN,
  'unregistered-production-driver',
  ' cursor ',
  'constructor',
  '__proto__',
]) {
  test(`driverByHarness rejects ${typeof harness === 'string' ? JSON.stringify(harness) : String(harness)} without fallback`, () => {
    const refusal = expectThrow(() => driverByHarness(harness));
    assert.equal(refusal.name, 'GateError');
    assert.match(refusal.msg, /harness/);
    assert.match(refusal.msg, /unknown|not named/);
  });
}

const DRIVER_TS = path.join(MECHANISM_ROOT, 'src', 'driver.ts');

/** An interface body by name — with brace counting: there are nested object types inside. */
function interfaceBody(src, name) {
  const head = `export interface ${name} {`;
  const at = src.indexOf(head);
  if (at < 0) return null;
  let i = at + head.length;
  let depth = 1;
  while (i < src.length && depth > 0) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    i += 1;
  }
  return depth === 0 ? src.slice(at + head.length, i - 1) : null;
}

function interfaceMembers(src, name, requiredOnly = false) {
  const body = interfaceBody(src, name) ?? '';
  const members = new Set();
  for (const line of body.split('\n')) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)(\??)\s*[(:]/.exec(line);
    if (m && (!requiredOnly || !m[2])) members.add(m[1]);
  }
  return members;
}

const runtimeTs = stripComments(source('lib/driver-runtime.ts'));
const operations = interfaceBody(runtimeTs, 'LibDriverOperations') ?? '';
const runtimeMethods = new Set([...operations.matchAll(/^  (\w+)\??[(:]/gm)].map((match) => match[1]));
const driverTs = readFileSync(DRIVER_TS, 'utf8');
const SURFACE = {
  Driver: interfaceMembers(driverTs, 'Driver'),
  DriverPhrases: interfaceMembers(driverTs, 'DriverPhrases'),
  DriverOptions: interfaceMembers(driverTs, 'DriverOptions'),
  DriverCapabilities: interfaceMembers(driverTs, 'DriverCapabilities'),
};

test('the CLI driver extends runtime operations without admitting nested fields', () => {
  assert.match(runtimeTs, /^export interface LibDriver\s+extends\s+LibDriverOperations\s*,/m);
  assert.ok(runtimeMethods.has('reporterQuestion'));
  assert.ok(runtimeMethods.has('bindManagedStart'));
  assert.equal(runtimeMethods.has('nativeId'), false);
});

test('driver declarations include operations and dictionaries but exclude prose', () => {
  for (const [name, set] of Object.entries(SURFACE)) {
    assert.ok(set.size >= 4, name);
    for (const word of ['registry', 'notification', 'harness', 'participant']) {
      assert.ok(driverTs.includes(word), word);
      assert.equal(set.has(word), false, `${name}.${word}`);
    }
  }
  assert.ok(SURFACE.Driver.has('prepare'));
  assert.ok(SURFACE.Driver.has('stop'));
  assert.ok(SURFACE.DriverPhrases.has('sessions'));
  assert.ok(SURFACE.DriverOptions.has('effortLevels'));
  assert.ok(SURFACE.DriverCapabilities.has('denyTools'));
});

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(?:\/\/|\*)/.test(l))
    .join('\n');
}

const USE = {
  // `.options.<name>`, `.phrases.<name>`, `.capabilities.<name>` — the dictionary is taken by member.
  member: /\.(options|phrases|capabilities)\??\.([A-Za-z_]\w*)/g,
  // Dictionary destructuring: `const { a, b: c } = <something>.options;`.
  destructure: /(?:const|let)\s*\{([^}]+)\}\s*=\s*[^;]*?\.(options|phrases)\b/g,
  // The dictionary is taken whole into a variable: `const HARNESS = <something>.options;`.
  bind: /(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*[^;]*?\.(options|phrases)\s*;/g,
  // A driver operation: reference to the variable it is stored in.
  op: /\b(?:driver|lifter)\??\.([A-Za-z_]\w*)/g,
};
const IFACE = { options: 'DriverOptions', phrases: 'DriverPhrases', capabilities: 'DriverCapabilities' };

test('adapter calls only declared driver operations and dictionary members', () => {
  const undeclared = [];
  const seen = { Driver: new Set(), DriverPhrases: new Set(), DriverOptions: new Set(), DriverCapabilities: new Set() };

  for (const [rel, code] of outsideDrivers) {
    const text = stripComments(code);
    const want = (iface, name) => {
      seen[iface].add(name);
      if (!SURFACE[iface].has(name) && !(iface === 'Driver' && runtimeMethods.has(name)))
        undeclared.push(`${rel}: ${iface}.${name}`);
    };
    for (const m of text.matchAll(USE.member)) want(IFACE[m[1]], m[2]);
    for (const m of text.matchAll(USE.destructure)) {
      for (const part of m[1].split(',')) {
        const key = part
          .split(':')[0]
          .trim()
          .replace(/^\.\.\./, '');
        if (/^[A-Za-z_]\w*$/.test(key)) want(IFACE[m[2]], key);
      }
    }
    for (const m of text.matchAll(USE.bind)) {
      const iface = IFACE[m[2]];
      for (const use of text.matchAll(new RegExp(`\\b${m[1]}\\??\\.([A-Za-z_]\\w*)`, 'g'))) want(iface, use[1]);
    }
    for (const m of text.matchAll(USE.op)) want('Driver', m[1]);
  }

  assert.deepEqual(undeclared, []);
  for (const [name, min] of Object.entries({ Driver: 8, DriverOptions: 4, DriverPhrases: 2 })) {
    assert.ok(seen[name].size >= min, `${name}: ${[...seen[name]].join(', ')}`);
  }
});

test('all registered drivers supply every required option and phrase', () => {
  const required = {
    options: interfaceMembers(driverTs, 'DriverOptions', true),
    phrases: interfaceMembers(driverTs, 'DriverPhrases', true),
  };
  assert.ok(required.options.has('defaultModel'));
  assert.ok(required.phrases.has('tool'));
  assert.ok(Object.keys(REGISTRY.drivers).length >= 2);
  for (const [harness, driver] of Object.entries(REGISTRY.drivers)) {
    for (const [key, names] of Object.entries(required)) {
      for (const name of names) assert.notEqual(driver[key]?.[name], undefined, `${harness}: ${key}.${name}`);
    }
  }
});

test('status, stalls, notifications and warden print harness-neutral text', () => {
  const PRINT_SURFACE = new Set(
    ['lib/status.js', 'lib/stalls.js', 'lib/notification.js', 'lib/warden.js'].map(sourceRel),
  );
  const HARNESS_WORDS = /job not found|claude |agent |codex /;
  function harnessWordHits(rel, text, { comments = false } = {}) {
    return (comments ? text : stripComments(text))
      .split('\n')
      .filter((line) => HARNESS_WORDS.test(line))
      .map((line) => `${rel}: ${line.trim().slice(0, 90)}`);
  }
  const surfaceHits = [];
  const naiveHits = [];

  for (const rel of PRINT_SURFACE) {
    assert.ok(sources.has(rel), rel);
    surfaceHits.push(...harnessWordHits(rel, sources.get(rel)));
  }
  for (const [rel, text] of outsideDrivers) naiveHits.push(...harnessWordHits(rel, text, { comments: true }));
  assert.deepEqual(surfaceHits, []);
  assert.ok(naiveHits.length > surfaceHits.length, 'unfiltered scan found no harness language');
});
