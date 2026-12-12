import './home.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture } from './console.mjs';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

const ROOT = makeSandbox('promptobus-digest-');
writeHostConfig(ROOT);
const store = await import('../lib/store.js');
const { hostOf } = await import('../lib/host.js');
const { status } = await import('../lib/status.js');
const { buildDigest, digest } = await import('../lib/digest.js');
const { runPromptobus } = await import('../lib/cli.js');
const { writeStalls } = await import('../dist/index.js');
const { reserveMessageId } = await import('../dist/bus/message-order.js');
const host = hostOf(ROOT);
const HOME = store.promptobusHome(ROOT, host);
const ROOT_TASK = 'digest-root-t20260926-120000';
const CHILD_A = 'digest-child-a-t20260926-120000';
const CHILD_B = 'digest-child-b-t20260926-120000';
const SENT_AT = '2026-09-26T12:00:00.000Z';
const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const sequence = new Map();

function put(task, from, to, type, body, ts = SENT_AT) {
  const next = (sequence.get(task) ?? 0) + 1;
  sequence.set(task, next);
  return store.withTaskLock(HOME, task, () => {
    const id = reserveMessageId(HOME, new Date(ts));
    const record = {
      protocolVersion: 1,
      id,
      task,
      sender: store.addrDir(from),
      recipients: [store.addrDir(to)],
      type,
      body,
      ts,
    };
    const dir = store.messagesDir(HOME, task);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  });
}

store.createTask(HOME, { id: ROOT_TASK, title: 'Root', owner: 'root-session', adapter: { slug: 'root' } });
store.upsertParticipant(HOME, ROOT_TASK, store.participantRecord('user'));
for (const [id, slug, title] of [
  [CHILD_A, 'child-a', 'Child A'],
  [CHILD_B, 'child-b', 'Child B'],
]) {
  store.createTask(HOME, {
    id,
    title,
    owner: `${slug}-session`,
    parent: ROOT_TASK,
    adapter: { slug },
    teamlead: `teamlead:${slug}`,
  });
  store.upsertParticipant(HOME, id, store.participantRecord('user'));
}

const pieces = Array.from({ length: 33 }, (_, i) => `p${String(i).padStart(2, '0')}`);
for (let i = 0; i < pieces.length; i += 1) {
  const slug = pieces[i];
  store.bus(HOME, { cli: host.version }).assignParticipant(ROOT_TASK, store.participantRecord(`worker:${slug}`));
  if (i >= 11) store.bus(HOME).assignParticipant(ROOT_TASK, store.participantRecord(`reviewer:${slug}`));
  if (i >= 22) store.bus(HOME).assignParticipant(ROOT_TASK, store.participantRecord(`approver:${slug}`));
}

for (let i = 0; i < 86; i += 1) {
  const from = i < 9 ? 'user' : `worker:${pieces[i % pieces.length]}`;
  put(ROOT_TASK, from, 'orchestrator', 'question', `question ${i}`);
}
for (let i = 0; i < 329; i += 1) {
  put(
    ROOT_TASK,
    `worker:${pieces[i % pieces.length]}`,
    'orchestrator',
    'status',
    `${i === 328 ? '\n\n' : ''}status ${i}\nPRIVATE STATUS BODY ${i}`,
  );
}
for (let i = 11; i < pieces.length; i += 1) {
  put(ROOT_TASK, `worker:${pieces[i]}`, 'orchestrator', 'result', `worker result ${i}`);
  if (i >= 22) put(ROOT_TASK, `reviewer:${pieces[i]}`, 'orchestrator', 'result', `reviewer result ${i}`);
}
put(CHILD_A, 'user', 'orchestrator', 'question', 'answered child question');
put(CHILD_A, 'orchestrator', 'user', 'answer', 'child answer');
put(CHILD_B, 'user', 'orchestrator', 'question', 'open child question');
const actionableAt = '2026-09-26T12:16:01.000Z';
const progressAt = '2026-09-26T12:30:00.000Z';
store.writeHealth(HOME, ROOT_TASK, {
  orchestrator: { since: SENT_AT, actionableSince: actionableAt, escalatedAt: '2026-09-26T12:32:01.000Z' },
  'worker:p02': { since: progressAt },
  'worker:p00': { since: SENT_AT, escalatedAt: SENT_AT },
});
writeStalls(HOME, ROOT_TASK, { 'worker:p01': { reason: 'waiting for the holder', at: SENT_AT } });

test('headers project without body reads', () => {
  const headerReads = [];
  const headers = store.withMessageReadHook(
    (read) => headerReads.push(read),
    () => store.taskMessageHeaders(HOME, ROOT_TASK),
  );
  assert.ok(
    headers.length === sequence.get(ROOT_TASK) &&
      headerReads.length === 0 &&
      headers.every((header) => header.task === ROOT_TASK && !Object.hasOwn(header, 'body')),
    'header projection does not open any body' +
      ' — ' +
      `${headers.length} headers, ${headerReads.length} body accesses`,
  );
});

const reads = [];
const page = store.withMessageReadHook(
  (read) => reads.push(read),
  () => buildDigest(host, { task: ROOT_TASK, now: NOW }),
);
const statusReads = reads.filter((read) => read.type === 'status');
test('digest groups open questions, current assignments and participant health', () => {
  assert.ok(
    statusReads.length === 329 && statusReads.every((read) => read.purpose === 'firstLine'),
    'digest reads each status only through the first-line accessor' +
      ' — ' +
      `${statusReads.length} status body accesses; ${statusReads.filter((read) => read.purpose !== 'firstLine').length} beyond first line`,
  );
  assert.ok(
    page.tasks[0].pieces.length === 33 &&
      page.tasks[0].pieces.filter((piece) => piece.step === 'worker').length === 11 &&
      page.tasks[0].pieces.filter((piece) => piece.step === 'reviewer').length === 11 &&
      page.tasks[0].pieces.filter((piece) => piece.step === 'approver').length === 11,
    'generated journal exposes all 33 pieces at their current pipeline steps',
  );
  assert.ok(
    page.tasks[0].questions.length === 86 &&
      page.tasks[0].questions.slice(0, 9).every((question) => question.from === 'user') &&
      page.tasks[0].questions.every((question) => question.to === 'orchestrator' && question.ageSeconds === 86400),
    'all 86 open questions have an addressee and age, with user questions first',
  );
  assert.ok(
    page.tasks[0].participants
      .filter((participant) => participant.address.startsWith('worker:'))
      .every(
        (participant) =>
          participant.lastStatus?.firstLine.startsWith('status ') && participant.lastStatus.ageSeconds === 86400,
      ) &&
      page.tasks[0].participants.find((participant) => participant.address === 'worker:p31')?.lastStatus.firstLine ===
        'status 328',
    'all 329 status messages yield one latest first line per sending participant',
  );
  assert.ok(!JSON.stringify(page).includes('PRIVATE STATUS BODY'), 'status first lines exclude every later body line');
  assert.ok(
    page.tasks.map((task) => task.id).join(',') === [ROOT_TASK, CHILD_A, CHILD_B].join(',') &&
      page.tasks[1].questions.length === 0 &&
      page.tasks[2].questions.length === 1,
    'root and two children appear in tree order; answered child question is closed',
  );
  assert.equal(
    buildDigest(host, { task: CHILD_A, now: NOW })
      .tasks.map((task) => task.id)
      .join(','),
    [ROOT_TASK, CHILD_A, CHILD_B].join(','),
    '--task on a child selects its whole root tree',
  );
  assert.ok(
    page.tasks[0].participants.find((p) => p.address === 'worker:p01')?.stall?.reason === 'waiting for the holder' &&
      page.tasks[0].participants.find((p) => p.address === 'worker:p00')?.silent?.since === SENT_AT &&
      page.tasks[0].participants.find((p) => p.address === 'orchestrator')?.unanswered?.since === SENT_AT,
    'digest reuses persisted stall, SILENT and user UNANSWERED states',
  );
});

test('text and status agree on escalations and hide private lines', () => {
  const printed = capture(() => digest(host, { task: ROOT_TASK, now: NOW }));
  const statusText = capture(() => status(host, { task: ROOT_TASK, sessions: {} }));
  const silentStart = (address) => page.tasks[0].participants.find((p) => p.address === address)?.silent;
  assert.ok(
    silentStart('orchestrator')?.since === actionableAt &&
      silentStart('worker:p00')?.since === SENT_AT &&
      [printed, statusText].every((report) =>
        [actionableAt, SENT_AT].every((at) => report.includes(`SILENT since ${at}`)),
      ),
    'both reports start escalated silence at actionable mail, including the legacy fallback',
  );
  assert.ok(
    silentStart('worker:p02') === null &&
      [printed, statusText].every((report) => !report.includes(`SILENT since ${progressAt}`)),
    'progress without escalation contributes no SILENT indication',
  );
  const lines = printed.split('\n');
  const groups = new Map(
    ['worker', 'reviewer', 'approver'].map((step) => [
      step,
      lines.find((line) => line.trimStart().startsWith(`${step}: `)) ?? '',
    ]),
  );
  assert.ok(
    page.tasks[0].pieces.every((piece) => groups.get(piece.step)?.includes(piece.slug)) &&
      Array.from({ length: 86 }, (_, i) => `question ${i}`).every((question) => printed.includes(question)) &&
      printed.indexOf(ROOT_TASK) < printed.indexOf(CHILD_A) &&
      printed.indexOf(CHILD_A) < printed.indexOf(CHILD_B) &&
      printed.includes('question user → orchestrator · 1d ago: question 0') &&
      printed.includes('status 1d ago: status 328') &&
      /STALLED/.test(printed) &&
      /SILENT/.test(printed) &&
      /UNANSWERED/.test(printed) &&
      !printed.includes('PRIVATE STATUS BODY'),
    'text prints every piece and question, all three blocks and the state words' + ' — ' + printed.slice(0, 300),
  );
});

const schema = JSON.parse(readFileSync(new URL('../schemas/bus/digest.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ strict: false }).compile(schema);

test('JSON and CLI match the digest schema', async () => {
  const json = JSON.parse(capture(() => digest(host, { task: ROOT_TASK, now: NOW, json: true })));
  assert.ok(
    validate(json) && JSON.stringify(json) === JSON.stringify(page),
    '--json validates against the digest schema and matches the text page' +
      ' — ' +
      JSON.stringify(validate.errors ?? []),
  );
  let cliExit;
  const cliJson = JSON.parse(
    await capture(async () => {
      cliExit = await runPromptobus(['digest', '--task', ROOT_TASK, '--json'], {
        host,
        cwd: ROOT,
        env: { ...process.env, PROMPTOBUS_WARDEN: 'off' },
      });
    }),
  );
  assert.ok(
    cliExit === 0 && validate(cliJson) && cliJson.tasks.length === 3 && cliJson.tasks[0].pieces.length === 33,
    'the CLI dispatches digest --json to the same schema-valid page' + ' — ' + JSON.stringify(validate.errors ?? []),
  );
});

test('new assignments invalidate earlier reviews', () => {
  const assignment = '2026-09-26T12:00:01.000Z';
  const formerStep = buildDigest(host, { task: ROOT_TASK, now: NOW }).tasks[0].pieces.find(
    (piece) => piece.slug === 'p22',
  )?.step;
  store.bus(HOME).assignParticipant(
    ROOT_TASK,
    store.participantRecord('reviewer:p22', {
      started: assignment,
      reviewAssignedAt: assignment,
    }),
  );
  store.bus(HOME).assignParticipant(
    ROOT_TASK,
    store.participantRecord('reviewer:p23', {
      started: assignment,
    }),
  );
  const relaunched = buildDigest(host, { task: ROOT_TASK, now: NOW }).tasks[0].pieces;
  put(ROOT_TASK, 'reviewer:p22', 'orchestrator', 'result', 'new review result', '2026-09-26T12:00:02.000Z');
  const afterResult = buildDigest(host, { task: ROOT_TASK, now: NOW }).tasks[0].pieces;
  assert.ok(
    formerStep === 'approver' &&
      relaunched.find((piece) => piece.slug === 'p22')?.step === 'reviewer' &&
      relaunched.find((piece) => piece.slug === 'p23')?.step === 'reviewer' &&
      afterResult.find((piece) => piece.slug === 'p22')?.step === 'approver',
    'a relaunched reviewer holds its piece until a result after its assignment' +
      ' — ' +
      JSON.stringify({
        formerStep,
        held22: relaunched.find((piece) => piece.slug === 'p22')?.step,
        held23: relaunched.find((piece) => piece.slug === 'p23')?.step,
        after: afterResult.find((piece) => piece.slug === 'p22')?.step,
      }),
  );
});

test('standalone review starts without a worker', () => {
  const SOLO = 'digest-solo-t20260926-120000';
  store.createTask(HOME, { id: SOLO, title: 'Standalone review', owner: 'solo-owner', adapter: { slug: 'solo' } });
  store.bus(HOME).assignParticipant(
    SOLO,
    store.participantRecord('reviewer:solo', {
      started: SENT_AT,
      reviewAssignedAt: SENT_AT,
    }),
  );
  const standalone = buildDigest(host, { task: SOLO, now: NOW }).tasks[0];
  assert.ok(
    !standalone.participants.some((participant) => participant.address.startsWith('worker:')) &&
      standalone.pieces.length === 1 &&
      standalone.pieces[0].slug === 'solo' &&
      standalone.pieces[0].step === 'reviewer',
    'a standalone review starts at its recorded reviewer step',
  );
});

test('peer answers follow task identities across relinks and legacy records', () => {
  const ALPHA = 'digest-peer-alpha-t20260926-120000';
  const ALPHA_2 = 'digest-peer-alpha-2-t20260926-120000';
  const BETA = 'digest-peer-beta-t20260926-120000';
  const BETA_2 = 'digest-peer-beta-2-t20260926-120000';
  store.createTask(HOME, { id: ALPHA, title: 'Alpha', owner: 'owner-a', adapter: { slug: 'alpha' } });
  store.createTask(HOME, { id: BETA, title: 'Beta', owner: 'owner-b', adapter: { slug: 'beta' } });
  store.bus(HOME, { cli: host.version });
  store.changePeerLink(HOME, ALPHA, BETA, { session: 'owner-a' });
  const firstQuestion = store.sendMessage(HOME, ALPHA, {
    from: 'orchestrator',
    to: 'peer:beta',
    type: 'question',
    body: 'old peer question',
    session: 'owner-a',
  });
  const questions = () => buildDigest(host, { task: BETA, now: NOW }).tasks[0].questions;
  const peerOpen = questions();
  store.changePeerLink(HOME, ALPHA, BETA, { session: 'owner-a', unlink: true });
  store.createTask(HOME, { id: ALPHA_2, title: 'Another alpha', owner: 'owner-a-2', adapter: { slug: 'alpha' } });
  store.changePeerLink(HOME, ALPHA_2, BETA, { session: 'owner-b' });
  const secondQuestion = store.sendMessage(HOME, ALPHA_2, {
    from: 'orchestrator',
    to: 'peer:beta',
    type: 'question',
    body: 'new peer question',
    session: 'owner-a-2',
  });
  const secondAnswer = store.sendMessage(HOME, BETA, {
    from: 'orchestrator',
    to: 'peer:alpha',
    type: 'answer',
    body: 'new peer answer',
    session: 'owner-b',
  });
  const peerRelinked = questions();
  store.changePeerLink(HOME, ALPHA_2, BETA, { session: 'owner-b', unlink: true });
  const peerUnlinked = questions();
  assert.ok(
    firstQuestion.message.task === BETA &&
      firstQuestion.message.originTask === ALPHA &&
      secondQuestion.message.task === BETA &&
      secondQuestion.message.originTask === ALPHA_2 &&
      secondAnswer.message.task === ALPHA_2 &&
      secondAnswer.message.originTask === BETA &&
      store
        .taskMessageHeaders(HOME, BETA)
        .some((message) => message.id === firstQuestion.message.id && message.originTask === ALPHA) &&
      store
        .taskMessageHeaders(HOME, ALPHA_2)
        .some((message) => message.id === secondAnswer.message.id && message.originTask === BETA),
    'peer messages record their origin root task id',
  );
  assert.ok(
    peerOpen.length === 1 &&
      peerOpen[0].id === firstQuestion.message.id &&
      peerOpen[0].state === 'open' &&
      peerOpen[0].originTask === ALPHA &&
      peerRelinked.length === 1 &&
      peerRelinked[0].id === firstQuestion.message.id &&
      peerRelinked[0].state === 'open' &&
      peerRelinked[0].originTask === ALPHA &&
      peerUnlinked.length === 1 &&
      peerUnlinked[0].id === firstQuestion.message.id &&
      peerUnlinked[0].state === 'open' &&
      peerUnlinked[0].originTask === ALPHA,
    'a routed peer answer in the other root closes its question' +
      ' — ' +
      JSON.stringify({ open: peerOpen, relinked: peerRelinked, unlinked: peerUnlinked }),
  );
  store.createTask(HOME, { id: BETA_2, title: 'Another beta', owner: 'owner-b-2', adapter: { slug: 'beta' } });
  store.changePeerLink(HOME, ALPHA, BETA_2, { session: 'owner-a' });
  const otherBetaAnswer = store.sendMessage(HOME, BETA_2, {
    from: 'orchestrator',
    to: 'peer:alpha',
    type: 'answer',
    body: 'another beta answer',
    session: 'owner-b-2',
  });
  const peerAfterOtherBeta = questions();
  store.changePeerLink(HOME, ALPHA, BETA_2, { session: 'owner-a', unlink: true });
  assert.ok(
    otherBetaAnswer.message.task === ALPHA &&
      otherBetaAnswer.message.originTask === BETA_2 &&
      peerAfterOtherBeta.length === 1 &&
      peerAfterOtherBeta[0].id === firstQuestion.message.id &&
      peerAfterOtherBeta[0].state === 'open',
    'an answer from another same-slug root does not close the old question' +
      ' — ' +
      JSON.stringify(peerAfterOtherBeta),
  );
  const legacyQuestion = put(BETA, 'peer:alpha', 'orchestrator', 'question', 'legacy peer question');
  const peerWithLegacy = questions();
  const peerPrinted = capture(() => digest(host, { task: BETA, now: NOW }));
  assert.ok(
    peerWithLegacy.length === 2 &&
      peerWithLegacy.find((question) => question.id === firstQuestion.message.id)?.state === 'open' &&
      peerWithLegacy.find((question) => question.id === legacyQuestion.id)?.state === 'unresolved-provenance' &&
      !Object.hasOwn(
        peerWithLegacy.find((question) => question.id === legacyQuestion.id),
        'originTask',
      ) &&
      validate(buildDigest(host, { task: BETA, now: NOW })) &&
      peerPrinted.includes('question [UNRESOLVED PROVENANCE] peer:alpha → orchestrator'),
    'a legacy peer question without origin remains unresolved' +
      ' — ' +
      JSON.stringify({ questions: peerWithLegacy, schema: validate.errors }),
  );
  put(
    ALPHA,
    'peer:beta',
    'orchestrator',
    'answer',
    'legacy peer answer',
    new Date(Date.parse(firstQuestion.message.ts) + 1000).toISOString(),
  );
  const peerWithLegacyAnswer = questions();
  assert.ok(
    peerWithLegacyAnswer.find((question) => question.id === firstQuestion.message.id)?.state ===
      'unresolved-provenance' &&
      peerWithLegacyAnswer.find((question) => question.id === legacyQuestion.id)?.state === 'unresolved-provenance',
    'an answer without origin cannot close a recorded peer question' + ' — ' + JSON.stringify(peerWithLegacyAnswer),
  );
});
