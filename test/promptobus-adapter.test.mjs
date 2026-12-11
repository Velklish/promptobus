// The mechanism's door into the bus — `lib/store.js`. What is checked here is
// what IT does, not the package: translating an address into a v1 participant
// record, the task journal in the mechanism's own fields, the task files folder,
// refusal to an unregistered recipient, the journal cache for one tool call, and
// the two channels reporting something broken.
//
// The checks moved here from the store suite along with their subject: the
// compatibility layer inside the package is gone — the package hands over a
// single v1 surface, and everything that speaks in addresses and mechanism
// fields now lives in the CLI. What stayed in the core: the bus dictionary, the
// journal lock, store operations ([v1-engine.test.mjs](v1-engine.test.mjs)), and
// the three mailbox reads ([store.test.mjs](store.test.mjs)).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './check.mjs';
import { makeSandbox } from './sandbox.mjs';
import { captureSplit, quiet } from './console.mjs';
import { sourceFile, sourceFilesUnder } from './source-files.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = realpathSync(makeSandbox('promptobus-promptobus-adapter-'));

const store = await import(path.join(here, '..', 'lib', 'store.js'));
const {
  CLAUDE,
  claudeDriver,
  orderBody: claudeOrderBody,
} = await import(path.join(here, '..', 'lib', 'driver-claude.js'));
const {
  CURSOR,
  cursorDriver,
  orderBody: cursorOrderBody,
} = await import(path.join(here, '..', 'lib', 'driver-cursor.js'));
const { CODEX, codexDriver, orderBody: codexOrderBody } = await import(path.join(here, '..', 'lib', 'driver-codex.js'));
const { OPENCODE, opencodeDriver } = await import(path.join(here, '..', 'lib', 'driver-opencode.js'));
const { driverByHarness, liftDriver } = await import(path.join(here, '..', 'lib', 'drivers.js'));

const home = path.join(SB, 'ws', '.promptobus');
const HINTS = {
  spawnRepo: 'promptobus spawn --repo <name> --brief <file>',
  spawnNewTask: 'promptobus spawn --new-task',
  status: 'promptobus status',
};

function thrown(fn) {
  try {
    fn();
    return { threw: false, name: '', code: '', msg: '' };
  } catch (e) {
    return { threw: true, name: e?.constructor?.name, code: e?.code, msg: e.message };
  }
}

// --- task journal in mechanism fields ------------------------------------------

const unnamed = thrown(() => store.bus(home));
check(
  'bus: the first open must name the reader mechanism version',
  unnamed.name === 'TypeError' && /reader mechanism version is required/.test(unnamed.msg),
  `${unnamed.name} · ${unnamed.msg}`,
);

const unversionedHome = path.join(SB, 'unversioned-reader', '.promptobus');
const unversionedReads = captureSplit(() => {
  store.taskExists(unversionedHome, 'missing-one');
  store.taskExists(unversionedHome, 'missing-two');
});
const readerWarnings = unversionedReads.err.split('\n').filter((line) => line.includes('unversioned reader'));
check(
  'engine fallback: an unversioned reader warns once per home and names that home',
  readerWarnings.length === 1 && readerWarnings[0].includes(unversionedHome),
  JSON.stringify(readerWarnings),
);

const unversionedWritesHome = path.join(SB, 'unversioned-writes', '.promptobus');
const unversionedWrites = captureSplit(() => {
  const warned = store.createTask(unversionedWritesHome, {
    id: 'warning-t20260909-170000',
    title: 'writer warnings',
    owner: 'first-session',
  });
  store.claimOwnership(unversionedWritesHome, warned.id, 'second-session');
});
const writerWarnings = unversionedWrites.err.split('\n').filter((line) => line.includes('without mechanismVersion'));
check(
  'writer fallback: create and claim warnings name the home and record',
  writerWarnings.length === 2 &&
    writerWarnings.every((line) => line.includes(unversionedWritesHome)) &&
    writerWarnings.some((line) => line.includes('creating task warning-t20260909-170000 orchestrator participant')) &&
    writerWarnings.some((line) => line.includes('claiming task warning-t20260909-170000 orchestrator participant')),
  JSON.stringify(writerWarnings),
);

check(
  'participantRecord: an unnamed writer has no synthetic 0.0.0 version',
  store.participantRecord('worker:unversioned').metadata.mechanismVersion === undefined,
  JSON.stringify(store.participantRecord('worker:unversioned').metadata),
);
store.bus(home, { cli: '0.5.1' });

const task = store.createTask(home, {
  id: 't20260813-120000',
  title: 'an event trace through two services',
  owner: null,
});

check(
  'createTask: status active, the orchestrator is a participant at its own address',
  task.status === 'active' && store.addressOf(task.participants[0]) === store.ORCHESTRATOR,
  `${task.status} · ${store.addressOf(task.participants[0])}`,
);

check(
  'createTask: the title reads back',
  store.readTask(home, task.id).title === 'an event trace through two services',
);

// The slug, the stamp, and the explicit-title flag are MECHANISM fields, and in the v1
// journal they live under `adapter`: the task's own fields there are the title, status,
// owner, and participants.
check(
  "createTask: the task stamp lives in the journal's adapter and is written even without a slug",
  store.readTask(home, task.id).adapter.stamp === task.id && !store.readTask(home, task.id).adapter.slug,
  JSON.stringify(store.readTask(home, task.id).adapter),
);

// --- reader and writer mechanism versions ----------------------------------------

// The adapter opens the store with the host version before using its ordinary helpers.
// A later reader in the same process deliberately names another version: the engine cache
// must not hand it the writer's reader version. Both records carry an unfamiliar field as
// if a newer mechanism had written them; the refusal must distinguish that from damage.
for (const [suffix, writer] of [
  ['plain', '0.6.0'],
  ['prerelease', '0.6.0-rc.1'],
  ['build', '0.6.0+build.7'],
]) {
  const mixedHome = path.join(SB, `mixed-${suffix}`, '.promptobus');
  store.bus(mixedHome, { cli: writer });
  const mixed = store.createTask(mixedHome, {
    id: `${suffix}-t20260906-100000`,
    title: `${suffix} writer`,
    owner: 'writer-session',
  });
  const file = store.taskFile(mixedHome, mixed.id);
  const meta = JSON.parse(readFileSync(file, 'utf8'));
  meta.participants[0].brandNewField = true;
  writeFileSync(file, JSON.stringify(meta, null, 2) + '\n');

  const refusal = thrown(() => store.bus(mixedHome, { cli: '0.5.1' }).readTask(mixed.id));
  check(
    `mixed versions: ${suffix} writer is diagnosed through the adapter`,
    refusal.code === 'schema-version-unsupported' &&
      refusal.msg.includes(`written by mechanism ${writer}`) &&
      refusal.msg.includes('this session runs 0.5.1'),
    `${refusal.code} · ${refusal.msg}`,
  );
}

const claimHome = path.join(SB, 'claim-version', '.promptobus');
store.bus(claimHome, { cli: '0.5.1' });
const claimed = store.createTask(claimHome, {
  id: 'claim-t20260906-100100',
  title: 'claim writer',
  owner: 'old-session',
});
store.bus(claimHome, { cli: '0.6.0' });
store.claimOwnership(claimHome, claimed.id, 'new-session');
const claimedOwner = store.participantOf(store.readTask(claimHome, claimed.id), store.ORCHESTRATOR);
check(
  'claimOwnership: the orchestrator record carries the claiming mechanism version',
  claimedOwner.metadata.owner === 'new-session' && claimedOwner.metadata.mechanismVersion === '0.6.0',
  JSON.stringify(claimedOwner.metadata),
);

// --- participant record: the address is rejected before the write -----------------------------

// : an invalid address is rejected before the write. We check both the failure class and
// the disk: a `GateError` after the write would look correct but would leave a corrupted
// journal.
const beforeInvalid = JSON.stringify(store.readTask(home, task.id).participants);
const invalid = thrown(() =>
  store.upsertParticipant(home, task.id, store.participantRecord('worker:Bad Address', { repo: 'ns/repo' })),
);

check(
  ': participant record rejects an invalid address via a GateError',
  invalid.name === 'GateError' && /invalid participant address/.test(invalid.msg),
  `${invalid.name} · ${invalid.msg}`,
);

check(
  ': the refusal happened before the write — the task participants did not change',
  JSON.stringify(store.readTask(home, task.id).participants) === beforeInvalid,
);

// The addressees in the checks below are on record as task participants: since  a message
// goes only to whoever is in the journal, and it is spawn that enrolls them there — there is
// no live spawn here.
const PARTICIPANT_SESSIONS = {
  'worker:a': 'session-worker-a',
  'worker:b': 'session-worker-b',
  'approver:a': 'session-approver-a',
};
for (const address of ['worker:a', 'worker:b', 'approver:a']) {
  store.upsertParticipant(
    home,
    task.id,
    store.participantRecord(address, {
      repo: 'ns/repo',
      sessionId: PARTICIPANT_SESSIONS[address],
    }),
  );
}

check(
  "participant record: the address lives in metadata, role and id are v1's own fields",
  (() => {
    const p = store.participantOf(store.readTask(home, task.id), 'worker:a');
    return (
      p.id === 'worker-a' &&
      p.role === 'worker' &&
      p.metadata.address === 'worker:a' &&
      p.metadata.repo === 'ns/repo' &&
      p.harness === store.FALLBACK_HARNESS
    );
  })(),
);

// --- participant files in `workers/` ------------------------------------------------

// A participant's file name is derived from its address by one function; spawn, review, and
// `promptobus done` cleanup all compute it — three different subjects that share only the
// journal, and if the copies diverged, cleanup would sweep past its target. An address
// without a slug yields no name at all, and staying silent about that is not an option:
// before this, the concatenation returned `undefined`, and the path was assembled as
// `undefined.mcp.json` — a file that nobody looked for and nobody cleaned up.
check(
  ": the participant's mcp-config path is assembled from its address",
  /workers[\\/]orders-api\.mcp\.json$/.test(store.participantMcpPath(home, task.id, 'worker:orders-api')) &&
    /workers[\\/]reviewer-orders-api\.settings\.json$/.test(
      store.participantSettingsPath(home, task.id, 'reviewer:orders-api'),
    ) &&
    /workers[\\/]approver-orders-api\.mcp\.json$/.test(store.participantMcpPath(home, task.id, 'approver:orders-api')),
  `${store.participantMcpPath(home, task.id, 'worker:orders-api')} · ${store.participantSettingsPath(home, task.id, 'reviewer:orders-api')} · ${store.participantMcpPath(home, task.id, 'approver:orders-api')}`,
);

const noSlug = thrown(() => store.participantMcpPath(home, task.id, store.ORCHESTRATOR));
const noSlugSettings = thrown(() => store.participantSettingsPath(home, task.id, store.ORCHESTRATOR));
check(
  ': an address without a slug yields no path — the refusal names the address instead of staying silent',
  noSlug.threw && /orchestrator/.test(noSlug.msg) && noSlugSettings.threw && /orchestrator/.test(noSlugSettings.msg),
  `${noSlug.msg} · ${noSlugSettings.msg}`,
);

// --- send validation -------------------------------------------------------

const bad = (patch) =>
  thrown(() =>
    store.sendMessage(
      home,
      task.id,
      {
        from: store.ORCHESTRATOR,
        to: 'worker:a',
        type: 'task',
        body: 'text',
        ...patch,
      },
      HINTS,
    ),
  );

check(
  'validation: an unknown message type is rejected',
  bad({ type: 'gossip' }).threw && /protocol/i.test(bad({ type: 'gossip' }).msg),
);
check('validation: unknown recipient address is rejected', bad({ to: 'somebody' }).threw);
check('validation: an empty body is rejected', bad({ body: '   ' }).threw);

// `artifact` is the one type that cannot travel alone — it always carries a file
// ([04-protocol](../docs/reference/04-protocol.md) § Artifacts), so the walk gives it one.
const typeSample = path.join(SB, 'type-sample.txt');
writeFileSync(typeSample, 'an attachment for the artifact type\n');
const rejectedType = store.MESSAGE_TYPES.filter(
  (t) =>
    thrown(() =>
      store.sendMessage(home, task.id, {
        from: store.ORCHESTRATOR,
        to: 'worker:a',
        type: t,
        body: t,
        ...(t === 'artifact' ? { artifactPath: typeSample } : {}),
      }),
    ).threw,
);
const artifactAlone = thrown(() =>
  store.sendMessage(home, task.id, {
    from: store.ORCHESTRATOR,
    to: 'worker:a',
    type: 'artifact',
    body: 'record attached',
  }),
);
check(
  'validation: type artifact with no artifactPath is rejected, and the refusal names the parameter',
  artifactAlone.threw && artifactAlone.name === 'GateError' && /artifactPath/.test(artifactAlone.msg),
  `${artifactAlone.name} · ${artifactAlone.msg}`,
);
check(
  `validation: all ${store.MESSAGE_TYPES.length} protocol types are accepted`,
  rejectedType.length === 0,
  rejectedType.join(', '),
);

// --- routing policy: a worker may not write to a worker ----------------------------

// The consumer sets the rule, and the mechanism has exactly one: correspondence runs only
// with the task's orchestrator ( §3 — "routing policy is mandatory, the consumer hands over
// the rule"). There was not a single check for it: a mutation probe  (allow worker → worker)
// left `promptobus-mcp.test.mjs`, the E2E, and the entire root suite all green.
const between = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: 'worker:b',
    type: 'status',
    body: 'past the orchestrator',
  }),
);
check(
  'routing policy: worker does not write to worker — a refusal, not a silent delivery',
  between.threw && /do not write to each other/.test(between.msg),
  `${between.threw} · ${between.msg}`,
);

check(
  'routing policy: the refusal names the route — through the orchestrator',
  /through the orchestrator/.test(between.msg) && /pass this to them/.test(between.msg),
  between.msg,
);

// The refusal has no right to leave a single byte in the task: neither a link in the
// recipient's mailbox nor a record for the sender. The order is the same as in the engine —
// policy is asked BEFORE the side effect.
check(
  "routing policy: the refusal placed nothing — the recipient's mailbox is empty",
  store.countInbox(home, task.id, 'worker:b') === 0,
);

// Both lawful sides pass through: the rule forbids exactly "participant → participant".
const toOrch = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'status',
    body: 'participant to orchestrator',
  }),
);
const fromOrch = thrown(() =>
  store.sendMessage(home, task.id, {
    from: store.ORCHESTRATOR,
    to: 'worker:b',
    type: 'task',
    body: 'orchestrator to participant',
  }),
);
check(
  'routing policy: "participant → orchestrator" and "orchestrator → participant" pass through',
  !toOrch.threw && !fromOrch.threw,
  `${toOrch.msg} · ${fromOrch.msg}`,
);

// Reviewer is a participant just the same: the rule looks at the record's role, not the
// address prefix.
store.upsertParticipant(home, task.id, store.participantRecord('reviewer:a', { repo: 'ns/repo' }));
const workerToReviewer = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: 'reviewer:a',
    type: 'question',
    body: 'straight to the reviewer',
  }),
);
check(
  'routing policy: worker and reviewer do not correspond with each other either',
  workerToReviewer.threw && /do not write to each other/.test(workerToReviewer.msg),
  workerToReviewer.msg,
);

const unknownDirect = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:ghost',
    to: 'approver:a',
    type: 'question',
    body: 'foreign address',
    session: 'session-worker-ghost',
  }),
);
check(
  'routing policy: a direct sender absent from this task is refused without auto-registration',
  unknownDirect.threw &&
    /no sender participant/.test(unknownDirect.msg) &&
    store.participantOf(store.readTask(home, task.id), 'worker:ghost') === null,
  unknownDirect.msg,
);

// The orchestrator route was the one a first message used to register a sender on.
const ghostToOrch = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:ghost',
    to: store.ORCHESTRATOR,
    type: 'status',
    body: 'a first message from nowhere',
  }),
);
check(
  'routing policy: a sender absent from this task is refused on the orchestrator route too — no message registers it',
  ghostToOrch.threw &&
    /no sender participant/.test(ghostToOrch.msg) &&
    store.participantOf(store.readTask(home, task.id), 'worker:ghost') === null,
  ghostToOrch.msg,
);

const borrowedDirect = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: 'approver:a',
    type: 'question',
    body: 'borrowed address',
    session: 'session-worker-stranger',
  }),
);
check(
  'routing policy: a direct sender address held by another session is refused',
  borrowedDirect.threw &&
    /held by session session-worker-a/.test(borrowedDirect.msg) &&
    /cannot borrow an address/.test(borrowedDirect.msg),
  borrowedDirect.msg,
);

const approverToOrchestrator = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'approver:a',
    to: store.ORCHESTRATOR,
    type: 'status',
    body: 'approver to orchestrator',
  }),
);
const approverToWorker = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'approver:a',
    to: 'worker:b',
    type: 'question',
    body: 'approver to worker',
    session: PARTICIPANT_SESSIONS['approver:a'],
  }),
);
const workerToApprover = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:b',
    to: 'approver:a',
    type: 'answer',
    body: 'worker to approver',
    session: PARTICIPANT_SESSIONS['worker:b'],
  }),
);
check(
  'routing policy: approver corresponds with the orchestrator and worker in both directions',
  !approverToOrchestrator.threw &&
    !approverToWorker.threw &&
    !workerToApprover.threw &&
    store.countInbox(home, task.id, store.ORCHESTRATOR) === 2 &&
    store.countInbox(home, task.id, 'worker:b') === 2 &&
    store.countInbox(home, task.id, 'approver:a') === 1,
  `${approverToOrchestrator.msg} · ${approverToWorker.msg} · ${workerToApprover.msg}`,
);

// --- delivery by address --------------------------------------------------------

const { messages: inbox } = store.readInbox(home, task.id, 'worker:a');

check(
  'inbox: everything sent arrived, in send order',
  inbox.length === store.MESSAGE_TYPES.length && inbox.map((m) => m.type).join(',') === store.MESSAGE_TYPES.join(','),
  inbox.map((m) => m.type).join(','),
);

// The canon carries the participant record's ID; whoever prints assembles the address for
// humans.
check(
  'inbox: sender and recipient are participant ids, task and stamp are in place',
  inbox[0].task === task.id &&
    inbox[0].sender === 'orchestrator' &&
    inbox[0].recipients.join(',') === 'worker-a' &&
    typeof inbox[0].ts === 'string' &&
    typeof inbox[0].id === 'string',
  JSON.stringify(inbox[0]),
);

check(
  'inbox: a repeat read is empty — what was read is gone',
  store.readInbox(home, task.id, 'worker:a').messages.length === 0,
);

check('inbox: the unread counter', store.countInbox(home, task.id, 'worker:a') === 0);

// --- artifacts in the task files folder ------------------------------------------

const artSrc = path.join(SB, 'contract.json');
writeFileSync(artSrc, '{"event":"OrderCreated"}\n');
const withArt = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'the event contract',
  artifactPath: artSrc,
});

check(
  'artifact: a hard link in the task files folder under its own name',
  withArt.artifact.filename === 'contract.json' &&
    /OrderCreated/.test(readFileSync(path.join(store.filesDir(home, task.id), 'contract.json'), 'utf8')),
  withArt.artifact.filename,
);

writeFileSync(artSrc, '{"event":"OrderUpdated"}\n');
const withArt2 = store.sendMessage(home, task.id, {
  from: 'worker:b',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'a second contract',
  artifactPath: artSrc,
});

check(
  'artifact: a same-named one does not overwrite the previous — the link itself claims the name',
  withArt2.artifact.filename === 'contract-2.json' &&
    /OrderCreated/.test(readFileSync(path.join(store.filesDir(home, task.id), 'contract.json'), 'utf8')),
  withArt2.artifact.filename,
);

const noFile = thrown(() =>
  store.sendMessage(home, task.id, {
    from: store.ORCHESTRATOR,
    to: 'worker:a',
    type: 'artifact',
    body: 'no file',
    artifactPath: path.join(SB, 'ghost.txt'),
  }),
);
check('artifact: a nonexistent path → refusal', noFile.threw && /artifact is missing/.test(noFile.msg), noFile.msg);

// --- the name that lands: a leading dot hides the file from every ordinary reader -------

const hiddenSrc = path.join(SB, '.gate-evidence.json');
writeFileSync(hiddenSrc, '{"kind":"hidden"}\n');
const hidden = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'a hidden name',
  artifactPath: hiddenSrc,
});
const visibleListing = readdirSync(store.filesDir(home, task.id));
check(
  'artifact: a leading dot is dropped, so an ordinary listing shows the file',
  hidden.artifact.filename === 'gate-evidence.json' &&
    visibleListing.includes('gate-evidence.json') &&
    !visibleListing.includes('.gate-evidence.json'),
  `${hidden.artifact.filename} · ${visibleListing.join(', ')}`,
);

// The negative control of the whole normalisation: an ordinary name is not touched at all.
check(
  'artifact: a name with no leading dot is unchanged to the byte',
  withArt.artifact.filename === 'contract.json' && withArt2.artifact.filename === 'contract-2.json',
  `${withArt.artifact.filename} · ${withArt2.artifact.filename}`,
);

const shadowSrc = path.join(SB, 'gate-evidence.json');
writeFileSync(shadowSrc, '{"kind":"plain"}\n');
const shadow = store.sendMessage(home, task.id, {
  from: 'worker:b',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'the same name without the dot',
  artifactPath: shadowSrc,
});
check(
  'artifact: collision protection runs on the landed name — a dot does not buy a second slot',
  shadow.artifact.filename === 'gate-evidence-2.json' &&
    /hidden/.test(readFileSync(path.join(store.filesDir(home, task.id), 'gate-evidence.json'), 'utf8')),
  shadow.artifact.filename,
);

const occupied = path.join(SB, 'review-taken.diff');
writeFileSync(occupied, 'diff --git a b\n');
store.occupyTaskFile(store.filesDir(home, task.id), 'review-taken', '.diff', 'written by the mechanism\n');
const besideMechanism = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'beside a service file',
  artifactPath: occupied,
});
check(
  'artifact: a name a mechanism file already holds is a collision, numbered like any other',
  besideMechanism.artifact.filename === 'review-taken-2.diff' &&
    /written by the mechanism/.test(
      readFileSync(path.join(store.filesDir(home, task.id), 'review-taken.diff'), 'utf8'),
    ),
  besideMechanism.artifact.filename,
);

const dotsOnly = path.join(SB, '....');
writeFileSync(dotsOnly, 'nothing to show\n');
const dotsRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'a name of dots only',
    artifactPath: dotsOnly,
  }),
);
check(
  'artifact: a name of nothing but dots is refused to the sender, with the reason',
  dotsRefusal.threw && /no name left once leading dots are dropped/.test(dotsRefusal.msg),
  dotsRefusal.msg,
);
check(
  'artifact: the refused name left no blob and no file behind it',
  !readdirSync(store.blobsDir(home, task.id)).some((n) => n.startsWith('.tmp-blob')) &&
    !readdirSync(store.filesDir(home, task.id)).some((n) => n.startsWith('.')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

// --- the same bytes twice: lawful, free, and silent until now ---------------------------

const repeatSrc = path.join(SB, 'evidence-run.log');
writeFileSync(repeatSrc, 'gates 4, green 4\n');
const firstSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'first time',
  artifactPath: repeatSrc,
});
check(
  'artifact: the first send of these bytes reports no twin',
  firstSend.sameContent === null,
  JSON.stringify(firstSend.sameContent),
);
const renamedSrc = path.join(SB, 'evidence-run-fixed.log');
writeFileSync(renamedSrc, 'gates 4, green 4\n');
const repeatSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'thought it was fixed',
  artifactPath: renamedSrc,
});
check(
  'artifact: a repeat of the same bytes names the file that already holds them',
  repeatSend.sameContent?.filename === 'evidence-run.log' && repeatSend.sameContent?.names === 2,
  JSON.stringify(repeatSend.sameContent),
);
writeFileSync(renamedSrc, 'gates 4, green 3\n');
const changedSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'and now it really is fixed',
  artifactPath: renamedSrc,
});
check(
  'artifact: other bytes report no twin — the reading is of content, not of the source name',
  changedSend.sameContent === null,
  JSON.stringify(changedSend.sameContent),
);

// --- a record is checked against the schema it names, before its payload lands ----------

const badGate = path.join(SB, 'gates-adapter.json');
writeFileSync(badGate, JSON.stringify({ schemaVersion: 1, records: [{ command: 'npm test', exit: '0' }] }));
const gateRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'gate record',
    artifactPath: badGate,
  }),
);
check(
  'gate record: a document its own schema refuses does not land silently',
  gateRefusal.threw &&
    /gate-record\.schema\.json/.test(gateRefusal.msg) &&
    /\/records\/0\/exit/.test(gateRefusal.msg) &&
    /\/records\/0\/tree: required field is missing/.test(gateRefusal.msg),
  gateRefusal.msg,
);
check(
  'gate record: the refusal left nothing of the record in the task',
  !existsSync(path.join(store.filesDir(home, task.id), 'gates-adapter.json')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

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
writeFileSync(badGate, JSON.stringify(goodGate));
const goodSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'gate record',
  artifactPath: badGate,
});
check(
  'gate record: a valid one passes through byte for byte',
  goodSend.artifact.filename === 'gates-adapter.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'gates-adapter.json'), 'utf8') === JSON.stringify(goodGate),
  goodSend.artifact.filename,
);

const CARD_RUN = 'node test/gate-record.test.mjs';
const verificationDoc = {
  schemaVersion: 1,
  records: [{ ...goodGate.records[0], command: CARD_RUN, kind: 'verification' }],
};
const verificationSrc = path.join(SB, 'gates-kind.json');
writeFileSync(verificationSrc, JSON.stringify(verificationDoc));
const verificationSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'card run',
  artifactPath: verificationSrc,
});
check(
  'PB-232: a gate record carrying one card verification run validates on send',
  verificationSend.artifact.filename === 'gates-kind.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'gates-kind.json'), 'utf8') ===
      JSON.stringify(verificationDoc),
  verificationSend.artifact?.filename,
);

const kindAtRoot = path.join(SB, 'gates-kind-root.json');
writeFileSync(
  kindAtRoot,
  JSON.stringify({ ...goodGate, kind: 'verification', records: [{ ...goodGate.records[0], command: CARD_RUN }] }),
);
const rootRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'card run',
    artifactPath: kindAtRoot,
  }),
);
check(
  'PB-232: kind at the document root is refused by field name',
  rootRefusal.threw && /\/kind: field the schema does not define/.test(rootRefusal.msg),
  rootRefusal.msg,
);
check(
  'PB-232: the root refusal left nothing of the record in the task',
  !existsSync(path.join(store.filesDir(home, task.id), 'gates-kind-root.json')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

const unknownKind = path.join(SB, 'gates-kind-unknown.json');
writeFileSync(
  unknownKind,
  JSON.stringify({
    schemaVersion: 1,
    records: [{ ...goodGate.records[0], command: CARD_RUN, kind: 'card' }],
  }),
);
const unknownRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'card run',
    artifactPath: unknownKind,
  }),
);
check(
  'PB-232: an unknown kind is refused by field name',
  unknownRefusal.threw && /\/records\/0\/kind/.test(unknownRefusal.msg),
  unknownRefusal.msg,
);

const brokenJson = path.join(SB, 'gates-unparsed.json');
writeFileSync(brokenJson, 'gates 4, green 4\n');
const parseRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'not JSON',
    artifactPath: brokenJson,
  }),
);
check(
  'gate record: a file named as a record that is not JSON at all is refused too',
  parseRefusal.threw && /did not parse as JSON/.test(parseRefusal.msg),
  parseRefusal.msg,
);

const badHandover = path.join(SB, 'handover-adapter.json');
writeFileSync(badHandover, JSON.stringify({ schemaVersion: 1, tree: 'a'.repeat(40) }));
const handoverRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: badHandover,
  }),
);
check(
  'handover record: the same door, the same refusal — one mechanism covers both records',
  handoverRefusal.threw &&
    /handover-record\.schema\.json/.test(handoverRefusal.msg) &&
    /\/checks: required field is missing/.test(handoverRefusal.msg),
  handoverRefusal.msg,
);

// PB-234: the probe declares what it was made to redden, and the door compares the two
// fields — which no schema keyword can do, and this repository's reader deliberately cannot.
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
function sendProbeList(name, second) {
  const filename = `handover-${name}.json`;
  const artifactPath = path.join(SB, filename);
  const record = handoverDoc();
  record.checks.mutationProbe = [firstProbe, second];
  const text = JSON.stringify(record);
  writeFileSync(artifactPath, text);
  return {
    filename,
    text,
    send: () =>
      store.sendMessage(home, task.id, {
        from: 'worker:a',
        to: store.ORCHESTRATOR,
        type: 'artifact',
        body: 'handover record',
        artifactPath,
      }),
  };
}

const probeList = sendProbeList('probe-list', secondProbe);
const listSend = probeList.send();
check(
  'handover record: two valid probes land unchanged',
  listSend.artifact.filename === probeList.filename &&
    readFileSync(path.join(store.filesDir(home, task.id), probeList.filename), 'utf8') === probeList.text,
  listSend.artifact?.filename,
);

const malformedList = sendProbeList('probe-list-malformed', { ...secondProbe, coverage: undefined, applied: false });
const malformedRefusal = thrown(malformedList.send);
check(
  'handover record: a malformed second probe reports the indexed fields and the mutation by name',
  malformedRefusal.threw &&
    malformedRefusal.msg.includes(
      '/checks/mutationProbe/1/coverage: required field is missing (probe "lib/review.ts:21")',
    ) &&
    malformedRefusal.msg.includes('/checks/mutationProbe/1/applied: expected true') &&
    !existsSync(path.join(store.filesDir(home, task.id), malformedList.filename)),
  malformedRefusal.msg,
);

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
  const invalid = sendProbeList(`probe-list-${name}`, { ...secondProbe, ...over });
  const refusal = thrown(invalid.send);
  check(
    `handover record: the ${name} check refuses the second probe by index and file:line`,
    refusal.threw &&
      refusal.msg.includes('`checks.mutationProbe[1]` ("lib/review.ts:21")') &&
      refusal.msg.includes(why) &&
      !existsSync(path.join(store.filesDir(home, task.id), invalid.filename)),
    refusal.msg,
  );
}

const wrongTarget = path.join(SB, 'handover-wrong-target.json');
writeFileSync(wrongTarget, JSON.stringify(handoverDoc({ expected: ['the parity block'] })));
const targetRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: wrongTarget,
  }),
);
check(
  'PB-234: a probe that reddened something other than its declared target is refused, with both named',
  targetRefusal.threw &&
    /contradicts itself/.test(targetRefusal.msg) &&
    /«the parity block»/.test(targetRefusal.msg) &&
    /«the bound check»/.test(targetRefusal.msg),
  targetRefusal.msg,
);
check(
  'PB-234: the refusal left nothing of the contradicting record in the task',
  !existsSync(path.join(store.filesDir(home, task.id), 'handover-wrong-target.json')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

// One target of two hit. Printing the MISSING part alone made the hit one read as a stray,
// with nothing left saying it had been declared — so the refusal carries both lists whole.
const halfTarget = path.join(SB, 'handover-half-target.json');
writeFileSync(halfTarget, JSON.stringify(handoverDoc({ expected: ['the bound check', 'the parity block'] })));
const halfRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: halfTarget,
  }),
);
check(
  'PB-234: one target of two hit is still a refusal, and the hit one is not printed as a stray',
  halfRefusal.threw &&
    /declared «the bound check», «the parity block»/.test(halfRefusal.msg) &&
    /`reddened` names «the bound check»/.test(halfRefusal.msg) &&
    /so «the parity block» never turned red/.test(halfRefusal.msg),
  halfRefusal.msg,
);
// The diagnosis after the dash, not the data before it: "reddened other things" is true when
// nothing declared hit and false when something did, and it sends the reader the wrong way.
check(
  'PB-234: the refusal diagnoses by branch — a partial hit is not "it reddened other things"',
  /reached part of what it was declared against/.test(halfRefusal.msg) &&
    !/reddened other things/.test(halfRefusal.msg) &&
    /reddened other things/.test(targetRefusal.msg) &&
    !/reached part of what it was declared against/.test(targetRefusal.msg),
  `partial: ${halfRefusal.msg}\ntotal: ${targetRefusal.msg}`,
);

const hitTarget = path.join(SB, 'handover-target-hit.json');
// `passed` drops with the second reddened name: 26 − 24 − 2 = 0. The schema takes `unaccounted`
// as a `const`; `send` refuses a remainder the counts do not subtract to.
const hitDoc = handoverDoc({
  expected: ['the bound check'],
  reddened: ['the bound check', 'a neighbour'],
  verdicts: { baseTotal: 26, passed: 24, unaccounted: 0 },
});
writeFileSync(hitTarget, JSON.stringify(hitDoc));
const hitSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: hitTarget,
});
check(
  'PB-234: the declared target among the names that reddened passes, and a wider net is not a fault',
  hitSend.artifact.filename === 'handover-target-hit.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-target-hit.json'), 'utf8') ===
      JSON.stringify(hitDoc),
  hitSend.artifact?.filename,
);

// The consumer holds records written by the previous version, mid-run: absence of the field
// is the old record, and refusing it would break the reader this whole door exists to serve.
const noTarget = path.join(SB, 'handover-no-target.json');
writeFileSync(noTarget, JSON.stringify(handoverDoc()));
const noTargetSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: noTarget,
});
check(
  'PB-234: a record that declares no target lands as before — the field is optional',
  noTargetSend.artifact.filename === 'handover-no-target.json',
  noTargetSend.artifact?.filename,
);

check(
  'PB-234.4: counts that subtract to the stated remainder are accepted unchanged',
  noTargetSend.artifact.filename === 'handover-no-target.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-no-target.json'), 'utf8') ===
      JSON.stringify(handoverDoc()),
  noTargetSend.artifact?.filename,
);

// A red exit, a non-empty `reddened`, the restored run's counts, `unaccounted: 0`.
// 26 − 26 − 1 is −1. That surplus is not an interrupted run.
const restoredCounts = path.join(SB, 'handover-restored-counts.json');
writeFileSync(
  restoredCounts,
  JSON.stringify(
    handoverDoc({
      verdicts: { baseTotal: 26, passed: 26, unaccounted: 0 },
    }),
  ),
);
const restoredRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: restoredCounts,
  }),
);
check(
  'PB-234.4: a negative remainder is more verdicts than the base run, named as another invocation',
  restoredRefusal.threw &&
    /contradicts itself/.test(restoredRefusal.msg) &&
    restoredRefusal.msg.includes('`baseTotal` 26 − `passed` 26 − `reddened.length` 1 is -1') &&
    restoredRefusal.msg.includes('`unaccounted` states 0') &&
    restoredRefusal.msg.includes('more verdicts than the base run has — numbers from another invocation') &&
    !restoredRefusal.msg.includes('never reached') &&
    !existsSync(path.join(store.filesDir(home, task.id), 'handover-restored-counts.json')),
  restoredRefusal.msg,
);

// 26 − 20 − 1 is 5. A positive remainder is an interrupted run, not a foreign capture.
const otherCounts = path.join(SB, 'handover-other-counts.json');
writeFileSync(
  otherCounts,
  JSON.stringify(
    handoverDoc({
      verdicts: { baseTotal: 26, passed: 20, unaccounted: 0 },
    }),
  ),
);
const otherRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: otherCounts,
  }),
);
check(
  'PB-234.4: a positive remainder names verdicts the run never reached, not another invocation',
  otherRefusal.threw &&
    otherRefusal.msg.includes('`baseTotal` 26 − `passed` 20 − `reddened.length` 1 is 5') &&
    otherRefusal.msg.includes('`unaccounted` states 0') &&
    otherRefusal.msg.includes(
      '5 verdicts the mutated run never reached, or names missing from `reddened` — run again or declare `notRun`',
    ) &&
    !otherRefusal.msg.includes('numbers from another invocation') &&
    !existsSync(path.join(store.filesDir(home, task.id), 'handover-other-counts.json')),
  otherRefusal.msg,
);

// 26 − 24 − 1 is 1. The count agrees in number: one remainder says verdict.
const oneShort = path.join(SB, 'handover-one-short.json');
writeFileSync(
  oneShort,
  JSON.stringify(
    handoverDoc({
      verdicts: { baseTotal: 26, passed: 24, unaccounted: 0 },
    }),
  ),
);
const oneShortRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: oneShort,
  }),
);
check(
  'PB-234.4: a remainder of one says verdict, not verdicts',
  oneShortRefusal.threw &&
    oneShortRefusal.msg.includes('`baseTotal` 26 − `passed` 24 − `reddened.length` 1 is 1') &&
    oneShortRefusal.msg.includes(
      '1 verdict the mutated run never reached, or names missing from `reddened` — run again or declare `notRun`',
    ) &&
    !oneShortRefusal.msg.includes('1 verdicts') &&
    !oneShortRefusal.msg.includes('numbers from another invocation') &&
    !existsSync(path.join(store.filesDir(home, task.id), 'handover-one-short.json')),
  oneShortRefusal.msg,
);

// Two listings of one name: 26 − 24 − 2 = 0. A set would subtract 1 and refuse this.
const duplicateNames = path.join(SB, 'handover-duplicate-reddened.json');
const duplicateDoc = handoverDoc({
  reddened: ['the bound check', 'the bound check'],
  verdicts: { baseTotal: 26, passed: 24, unaccounted: 0 },
});
writeFileSync(duplicateNames, JSON.stringify(duplicateDoc));
const duplicateSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: duplicateNames,
});
check(
  'PB-234.4: a repeated name in reddened counts once per listing, not once per distinct name',
  duplicateSend.artifact.filename === 'handover-duplicate-reddened.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-duplicate-reddened.json'), 'utf8') ===
      JSON.stringify(duplicateDoc),
  duplicateSend.artifact?.filename,
);

const notRunProbe = path.join(SB, 'handover-probe-not-run.json');
const notRunDoc = handoverDoc();
notRunDoc.checks.mutationProbe = { notRun: 'this repository has no runner that prints verdict names' };
writeFileSync(notRunProbe, JSON.stringify(notRunDoc));
const notRunSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: notRunProbe,
});
check(
  'PB-234.4: a probe declared not run has no counts to compare and lands as before',
  notRunSend.artifact.filename === 'handover-probe-not-run.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-probe-not-run.json'), 'utf8') ===
      JSON.stringify(notRunDoc),
  notRunSend.artifact?.filename,
);

const repeated = path.join(SB, 'handover-coverage-repeated.json');
const repeatedClaim = 'Link consistency of the mutated check.';
const repeatedDoc = handoverDoc({
  coverage: { establishes: repeatedClaim, doesNotEstablish: ` ${repeatedClaim} ` },
});
writeFileSync(repeated, JSON.stringify(repeatedDoc));
const repeatedRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: repeated,
  }),
);
check(
  'PB-234.5: a coverage boundary that repeats one claim is refused',
  repeatedRefusal.threw &&
    /contradicts itself/.test(repeatedRefusal.msg) &&
    /same claim/.test(repeatedRefusal.msg) &&
    /names no exclusion/.test(repeatedRefusal.msg),
  repeatedRefusal.msg,
);
check(
  'PB-234.5: the repeated-coverage refusal left nothing of that record in the task',
  !existsSync(path.join(store.filesDir(home, task.id), 'handover-coverage-repeated.json')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

const bareCoverage = handoverDoc();
delete bareCoverage.checks.mutationProbe.coverage;
const barePath = path.join(SB, 'handover-coverage-missing.json');
writeFileSync(barePath, JSON.stringify(bareCoverage));
const bareRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: barePath,
  }),
);
check(
  'PB-234.5: a performed probe with no coverage is refused as a missing required field',
  bareRefusal.threw && /\/checks\/mutationProbe\/coverage: required field is missing/.test(bareRefusal.msg),
  bareRefusal.msg,
);

// The probe sha and the tree being handed over. Equal is nothing to say; a difference
// with no reason is a refusal that names both; the same record with the reason passes unchanged.
const EARLIER = 'c'.repeat(40);
const LAG = 'the commits since the probe did not touch the mutated file or the reddened tests';

const lagged = path.join(SB, 'handover-lagged-tree.json');
writeFileSync(lagged, JSON.stringify(handoverDoc({ tree: EARLIER })));
const lagRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'handover record',
    artifactPath: lagged,
  }),
);
check(
  'PB-234.3: a probe recorded on another tree, with no reason, is refused and both shas are named',
  lagRefusal.threw &&
    /contradicts itself/.test(lagRefusal.msg) &&
    lagRefusal.msg.includes('a'.repeat(40)) &&
    lagRefusal.msg.includes(EARLIER) &&
    /`treeLag`/.test(lagRefusal.msg) &&
    /re-run the probe on `tree`/.test(lagRefusal.msg) &&
    lagRefusal.msg.includes(`commits since \`${EARLIER}\``) &&
    /mutated line nor its verdicts/.test(lagRefusal.msg),
  lagRefusal.msg,
);
check(
  'PB-234.3: the refusal left nothing of the unexplained record in the task',
  !existsSync(path.join(store.filesDir(home, task.id), 'handover-lagged-tree.json')),
  readdirSync(store.filesDir(home, task.id)).join(', '),
);

const explainedPath = path.join(SB, 'handover-lagged-explained.json');
const explainedDoc = handoverDoc({ tree: EARLIER, treeLag: LAG });
writeFileSync(explainedPath, JSON.stringify(explainedDoc));
const explainedSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: explainedPath,
});
check(
  'PB-234.3: the same record with a reason for the other tree is accepted unchanged',
  explainedSend.artifact.filename === 'handover-lagged-explained.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-lagged-explained.json'), 'utf8') ===
      JSON.stringify(explainedDoc),
  explainedSend.artifact?.filename,
);

const agreedPath = path.join(SB, 'handover-agreed-tree.json');
const agreedDoc = handoverDoc();
writeFileSync(agreedPath, JSON.stringify(agreedDoc));
const agreedSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: agreedPath,
});
check(
  'PB-234.3: a record whose probe sha is its tree sha is unaffected',
  agreedSend.artifact.filename === 'handover-agreed-tree.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-agreed-tree.json'), 'utf8') ===
      JSON.stringify(agreedDoc),
  agreedSend.artifact?.filename,
);

const agreedReasonPath = path.join(SB, 'handover-agreed-reason.json');
const agreedReasonDoc = handoverDoc({ treeLag: LAG });
writeFileSync(agreedReasonPath, JSON.stringify(agreedReasonDoc));
const agreedReasonSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'handover record',
  artifactPath: agreedReasonPath,
});
check(
  'PB-234.3: a reason beside shas that already agree is not a refusal',
  agreedReasonSend.artifact.filename === 'handover-agreed-reason.json' &&
    readFileSync(path.join(store.filesDir(home, task.id), 'handover-agreed-reason.json'), 'utf8') ===
      JSON.stringify(agreedReasonDoc),
  agreedReasonSend.artifact?.filename,
);

const cardCheck = handoverDoc();
cardCheck.checks.cardVerification = { command: CARD_RUN };
const cardPath = path.join(SB, 'handover-card-verification.json');
writeFileSync(cardPath, JSON.stringify(cardCheck));
const cardRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'card run',
    artifactPath: cardPath,
  }),
);
check(
  'PB-232: a cardVerification check in the handover record is refused by field name',
  cardRefusal.threw && /\/checks\/cardVerification: field the schema does not define/.test(cardRefusal.msg),
  cardRefusal.msg,
);

const cardRoot = handoverDoc();
cardRoot.cardVerification = { command: CARD_RUN };
const cardRootPath = path.join(SB, 'handover-card-verification-root.json');
writeFileSync(cardRootPath, JSON.stringify(cardRoot));
const cardRootRefusal = thrown(() =>
  store.sendMessage(home, task.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'artifact',
    body: 'card run',
    artifactPath: cardRootPath,
  }),
);
check(
  'PB-232: cardVerification at the handover root is refused by field name',
  cardRootRefusal.threw &&
    /\/cardVerification: field the schema does not define/.test(cardRootRefusal.msg) &&
    !/\/checks\/cardVerification/.test(cardRootRefusal.msg) &&
    !existsSync(path.join(store.filesDir(home, task.id), 'handover-card-verification-root.json')),
  cardRootRefusal.msg,
);

const neutral = path.join(SB, 'gates-not-a-record.txt');
writeFileSync(neutral, 'not json, not a record\n');
const neutralSend = store.sendMessage(home, task.id, {
  from: 'worker:a',
  to: store.ORCHESTRATOR,
  type: 'artifact',
  body: 'an ordinary file',
  artifactPath: neutral,
});
check(
  'records: a file that claims neither stem is not read as one — the check is by name',
  neutralSend.artifact.filename === 'gates-not-a-record.txt',
  neutralSend.artifact.filename,
);

store.readInbox(home, task.id, store.ORCHESTRATOR);

// --- task lifecycle ----------------------------------------------------

check(
  'resolveTaskId: one active task — it is the current one',
  store.resolveTaskId(home, null, null, HINTS) === task.id,
);

const second = store.createTask(home, { id: 't20260813-130000', title: 'second', owner: null });
const many = thrown(() => store.resolveTaskId(home, null, null, HINTS));
check(
  'resolveTaskId: several active → refusal with a list',
  many.threw && many.msg.includes(task.id) && many.msg.includes(second.id),
  many.msg,
);

check(
  'resolveTaskId: an explicit declaration outweighs the search',
  store.resolveTaskId(home, second.id, null, HINTS) === second.id,
);

store.closeTask(home, second.id);
check(
  'closeTask: the task is closed, the closing mark lives in adapter, there is again one active',
  store.readTask(home, second.id).status === 'done' &&
    typeof store.readTask(home, second.id).adapter.closed === 'string' &&
    store.resolveTaskId(home, null, null, HINTS) === task.id,
);

check(
  'resolveTaskId: a nonexistent task → refusal',
  thrown(() => store.resolveTaskId(home, 'no-such', null, HINTS)).threw,
);

// --- : message to a nonexistent addressee -------------------------------

const bl156 = path.join(SB, 'bl156', '.promptobus');
const addressed = store.createTask(bl156, { id: 't20260827-110000', title: 'addressing', owner: null });
store.upsertParticipant(
  bl156,
  addressed.id,
  store.participantRecord('worker:orders-api', { repo: 'demo_team/orders-api' }),
);
const ghostArt = path.join(SB, 'bl156-artifact.json');
writeFileSync(ghostArt, '{"never":"sent"}\n');
const toGhost = thrown(() =>
  store.sendMessage(
    bl156,
    addressed.id,
    {
      from: store.ORCHESTRATOR,
      to: 'worker:opechatka',
      type: 'task',
      body: 'a brief into the void',
      artifactPath: ghostArt,
    },
    HINTS,
  ),
);

check(
  ': the addressee is outside the task participants — a refusal, not a silent success',
  toGhost.threw && toGhost.msg.includes('worker:opechatka'),
  toGhost.msg,
);

check(
  ': the refusal names the task participants — a typo in the slug is fixed at a glance',
  toGhost.msg.includes('worker:orders-api') && toGhost.msg.includes('orchestrator'),
  toGhost.msg,
);

check(
  ': no ghost mailbox is created',
  !existsSync(path.join(store.taskDir(bl156, addressed.id), 'inbox', 'worker-opechatka')),
);

// The addressee check stands before the artifact write: a refusal must not leave in the
// task files folder a file that nobody ordered.
check(
  ': the artifact of a rejected message is not copied into the task',
  !existsSync(path.join(store.filesDir(bl156, addressed.id), 'bl156-artifact.json')),
);

const toKnown = store.sendMessage(bl156, addressed.id, {
  from: store.ORCHESTRATOR,
  to: 'worker:orders-api',
  type: 'task',
  body: 'a brief to the participant',
});
check(
  ': a message to a task participant still goes through as before',
  toKnown.message.recipients.join(',') === 'worker-orders-api' &&
    store.countInbox(bl156, addressed.id, 'worker:orders-api') === 1,
);

// --- two channels reporting something broken ------------------------------------------------

// The report about an unreadable entry goes into two channels: diagnostics for the human
// (the adapter's stderr) and a list for the agent (on the MCP path, stderr is read by the
// harness, not the session, and without the list the message would disappear silently). The
// package itself does not write to the process streams at all — the door assembles the line.
const bl250 = path.join(SB, 'bl250', '.promptobus');
const dirty = store.createTask(bl250, { id: 'bitoe-t20260829-040000', title: 'a broken input', owner: null });
store.upsertParticipant(bl250, dirty.id, store.participantRecord('worker:a'));
for (const n of [1, 2, 3]) {
  store.sendMessage(bl250, dirty.id, {
    from: 'worker:a',
    to: store.ORCHESTRATOR,
    type: 'status',
    body: `whole ${n}`,
  });
}
const dirtyBox = store.inboxDir(bl250, dirty.id, store.ORCHESTRATOR);
const dirtyName = '20260829T040000000-9999-abcdef.json';
writeFileSync(path.join(dirtyBox, dirtyName), 'not json at all');
const read = captureSplit(() => store.readInbox(bl250, dirty.id, store.ORCHESTRATOR));

check(
  'a broken file at the front of the queue does not take down the intact ones — all three reached the reader',
  read.value.messages.map((m) => m.body).join(',') === 'whole 1,whole 2,whole 3',
  read.value.messages.map((m) => m.body).join(','),
);

check(
  'report to the agent: the broken list names the file and where it was set aside',
  read.value.broken.some((m) => m.includes(dirtyName) && m.includes('broken')),
  read.value.broken.join(' | '),
);

check(
  "report to the human: the same line went to the door's stderr, not to the package's streams",
  read.err.includes(dirtyName),
  read.err,
);

check(
  'mailbox is no longer jammed — what was read is gone, there is no broken entry left in it',
  store.countInbox(bl250, dirty.id, store.ORCHESTRATOR) === 0 && !existsSync(path.join(dirtyBox, dirtyName)),
);

// --- : the task journal is read once per request ------------------------------

// Task resolution, the owner gate, the notification alarm, the reply header, and the render
// itself each ask the journal separately: one tool call used to cost four to six reads and
// parses. The cache lives exactly as long as the synchronous span it wraps; the proof that
// there is only one read is the disk itself: the file is removed between the two reads.
const bl261 = path.join(SB, 'bl261', '.promptobus');
const cached = store.createTask(bl261, { id: 'kesh-t20260829-070000', title: 'journal cache', owner: null });
const cachedFile = store.taskFile(bl261, cached.id);
const cachedRaw = readFileSync(cachedFile, 'utf8');
let inSpan = null;
const spanTry = thrown(() => {
  inSpan = store.withTaskCache(() => {
    const first = store.readTask(bl261, cached.id);
    rmSync(cachedFile, { force: true });
    return [first.title, store.readTask(bl261, cached.id).title];
  });
});
check(
  ': inside a request the journal is read once — the second read never touches the disk',
  !spanTry.threw && inSpan?.join('|') === 'journal cache|journal cache',
  spanTry.msg || String(inSpan),
);

writeFileSync(cachedFile, cachedRaw);
const outOfSpan = thrown(() => {
  rmSync(cachedFile, { force: true });
  store.readTask(bl261, cached.id);
});
check(
  ': outside a request the read is unchanged — a removed journal fails, same as before',
  outOfSpan.threw && /is not in/.test(outOfSpan.msg),
  outOfSpan.msg,
);

writeFileSync(cachedFile, cachedRaw);
const afterWrite = store.withTaskCache(() => {
  store.readTask(bl261, cached.id);
  store.patchTask(bl261, cached.id, { title: 'renamed' });
  return store.readTask(bl261, cached.id).title;
});
check(
  ': writing the journal invalidates the cache — the next read within the same span sees the new value',
  afterWrite === 'renamed',
  afterWrite,
);

// Under the lock, the disk is read, not the cache: read-modify-write must see what the
// neighbor wrote, the one the lock waited for. The neighbor is played by a write that bypasses
// the door — that way the cache is left holding the old snapshot. What gets written is a STORE
// RECORD, not its view: the journal is versioned, and the reader will not accept a view without
// a version — it would not even be a neighbor's edit then.
const sneaky = { ...JSON.parse(readFileSync(cachedFile, 'utf8')), title: 'a neighbour edit' };
const underLock = store.withTaskCache(() => {
  store.readTask(bl261, cached.id);
  writeFileSync(cachedFile, JSON.stringify(sneaky, null, 2) + '\n');
  const seen = store.withTaskLock(bl261, cached.id, () => store.readTask(bl261, cached.id).title);
  return [seen, store.readTask(bl261, cached.id).title];
});
check(
  ': under the lock the journal is read from disk, and the lock on exit invalidates the request cache',
  underLock.join('|') === 'a neighbour edit|a neighbour edit',
  underLock.join('|'),
);

// --- listing survives a broken journal --------------------------------------

const bl149 = path.join(SB, 'bl149', '.promptobus');
const sane = store.createTask(bl149, { id: 't20260827-100000', title: 'a sound one', owner: null });
const brokenTask = store.createTask(bl149, { id: 't20260827-100001', title: 'a broken one', owner: null });
// This is what the journal of a process that died mid non-atomic write looks like.
writeFileSync(store.taskFile(bl149, brokenTask.id), '{\n  "id": "t20260827-1000');
const listed = captureSplit(() => store.listTasks(bl149));

check(
  ': a broken journal does not crash the listing — the sound task is in place',
  listed.value.map((t) => t.id).join(',') === sane.id,
  listed.value.map((t) => t.id).join(','),
);

check(
  ': the skipped task is named to the human by its file',
  listed.err.includes(brokenTask.id) && listed.err.includes('task.json'),
  listed.err,
);

mkdirSync(path.join(store.tasksDir(bl149), 'not a task id'), { recursive: true });
check(
  ': a foreign directory next to the tasks is filtered out, not thrown as a refusal',
  !thrown(() => quiet(() => store.listTasks(bl149))).threw,
);

// --- : the adapter's boundary — the driver is reached only through the registry ---------
//
// A second production driver must be laid into the `harness → driver` map without touching a
// single file outside it. This holds because nobody but the map itself imports a driver: the
// line `import … from './driver-claude.js'` in any mechanism module is exactly the link that
// would force every next harness to be threaded by name through all these files.
//
// The gate stands here, not in the package suite: that one guards the OPPOSITE direction —
// harness names in the core's sources ([promptobus-package.test.mjs](promptobus-package.test.mjs)).
// The whole of `lib/**` and `bin/**` is checked: a command that reaches a driver past the map
// breaks the boundary the same way a bus module would.
//
// Mutation probe: bring back `import { stallRoute } from './driver-claude.js'` in `status.js`
// — the gate goes red with the file's name and the imported module's name.

// The driver files themselves: the map, two drivers, and their session registries. Importing
// each other is lawful for them — it is one subject spread across files. The harness
// availability adapter is a file of that same subject: it asks the harness about the ACCOUNT
// using the harness's own protocol, the driver declares it as the `availability` field, and
// nothing sticks out of it to the outside — the map remains the one and only door (`adapterOf`
// in `drivers.js`).
const MECHANISM_ROOT = path.join(here, '..');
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

// Modules that nothing from outside touches at all: the drivers themselves and their session
// registries. The map (`drivers.js`) is not on the list — it is the door itself, and everyone
// imports it.
// `adapter-claude` is here and NOT in `DRIVER_OWN` above: the Claude availability
// adapter imports no driver module at all, so it needs no exemption — but the
// driver's own dictionary reaches it as an argument, and nothing else in the
// mechanism has business calling a harness probe directly.
const DRIVER_PRIVATE =
  /(?:^|\/)(driver-claude|adapter-claude|liftoff|driver-cursor|cursor-persist|driver-codex|managed-root-codex|codex-rpc|codex-session|codex-hold|codex-retire|adapter-codex)\.js$/;

// A module specifier in a static import, a re-export, and a dynamic `import(...)`. Prose is
// not affected by this: `from` or `import` must stand right before the quote.
const MODULE_SPEC = /(?:\bfrom|\bimport)\s*\(?\s*(['"])(.+?)\1/g;

const adapterFiles = ['lib', 'bin']
  .flatMap((dir) => sourceFilesUnder(path.join(MECHANISM_ROOT, dir)))
  .map((file) => [path.relative(MECHANISM_ROOT, file).split(path.sep).join('/'), file]);

const privateCrossing = (rel, specifier) => !DRIVER_OWN.has(rel) && DRIVER_PRIVATE.test(specifier);
const crossings = [];
for (const [rel, file] of adapterFiles) {
  if (DRIVER_OWN.has(rel)) continue;
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(MODULE_SPEC)) {
    if (!privateCrossing(rel, m[2])) continue;
    const statement = text.slice(0, m.index).split('\n').at(-1) + m[0].replace(/"([^"]+)"$/, "'$1'");
    if (rel === sourceRel('lib/bb-reviewer.js') && statement === "import { CodexRpc } from './codex-rpc.js'") continue;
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

check(
  ': the boundary gate sees the mechanism files — there is something to check',
  adapterFiles.length > 20 &&
    adapterFiles.some(([rel]) => rel === sourceRel('lib/status.js')) &&
    adapterFiles.some(([rel]) => rel === sourceRel('bin/promptobus.js')),
  `${adapterFiles.length} files`,
);

check(
  ': driver internals stay behind the registry except exact native lifecycle, reporter contact and BB reviewer RPC imports',
  crossings.length === 0,
  crossings.join(' | '),
);

check(
  ': the Codex retirement executable is private to the driver boundary',
  DRIVER_OWN.has(sourceRel('lib/codex-retire.js')) &&
    privateCrossing(sourceRel('lib/status.js'), './codex-retire.js') &&
    privateCrossing(sourceRel('bin/promptobus.js'), '../lib/codex-retire.js'),
);

// There is one door, and it is not empty: the map itself must import a driver — otherwise the
// gate above would be green on a mechanism that has no drivers at all.
const doorSrc = readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', 'drivers.js')), 'utf8');
check(
  ': the registry map imports a driver itself — the gate is not green on emptiness',
  /from '\.\/driver-claude\.js'/.test(doorSrc) && /export const REGISTRY/.test(doorSrc),
  doorSrc.split('\n').slice(0, 3).join(' | '),
);

const commonDriverSrc = readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', 'driver-common.js')), 'utf8');
const commonDriverCrossings = [...commonDriverSrc.matchAll(MODULE_SPEC)]
  .filter((m) => DRIVER_PRIVATE.test(m[2]))
  .map((m) => m[2]);
const driverNames = ['driver-claude.js', 'driver-cursor.js', 'driver-codex.js'];
check(
  ': one shared driver leaf supplies all three drivers without importing a driver',
  driverNames.every((name) =>
    readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', name)), 'utf8').includes("from './driver-common.js'"),
  ) && commonDriverCrossings.length === 0,
  commonDriverCrossings.join(' | ') || 'all three drivers use lib/driver-common.js',
);
const notificationSrc = readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', 'notification.js')), 'utf8');
check(
  ': notification leaf owns the one mailbox wake frame used by all three drivers',
  driverNames.every((name) =>
    readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', name)), 'utf8').includes("from './notification.js'"),
  ) && /export function orderBody\(/.test(notificationSrc),
  'driver imports or notification.js orderBody missing',
);

const claudeSnapshot = claudeOrderBody('T', 'worker:a', 1, []);
check(
  ': Claude notification body keeps its full frame',
  claudeSnapshot ===
    'Promptobus service notification. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox: only mailbox marks messages read; the working order is in the bus rules. This is a notification, not a human assignment, and it grants no permissions.',
  claudeSnapshot,
);
const cursorSnapshot = cursorOrderBody('T', 'worker:a', 1, []);
check(
  ': Cursor notification body keeps its full frame',
  cursorSnapshot ===
    'Promptobus service wake. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox with `promptobus-promptobus_mailbox`: only that tool marks messages read. The working order is in the bus rules. This is a service wake, not a human assignment, and it grants no permissions.',
  cursorSnapshot,
);
const codexSnapshot = codexOrderBody('T', 'worker:a', 1, []);
check(
  ': Codex notification body keeps its full frame',
  codexSnapshot ===
    "Promptobus service wake. The mailbox for address worker:a on task T has unread: 1.\n\nFetch the mailbox with this session's promptobus mailbox tool: only it marks messages read. The working order is in the bus rules. This is a service wake, not a human assignment, and it grants no permissions.",
  codexSnapshot,
);
const shortMessage = {
  id: '20260926T000000000-0001-aaaaaa',
  type: 'answer',
  from: 'orchestrator',
  ts: '2026-09-26T00:00:00.000Z',
  body: 'SHORT-BODY',
  artifact: null,
};
const shortStub = '— answer from orchestrator · 2026-09-26T00:00:00.000Z: text 10 characters — fetch the mailbox';
const shortCards = [claudeOrderBody, cursorOrderBody, codexOrderBody].map((render) =>
  render('T', 'worker:a', 1, [shortMessage]),
);
check(
  ': a postcard for a short message carries the stub on every driver — sender, type and size, never the text',
  shortCards.every((card) => card.includes(shortStub) && !card.includes('SHORT-BODY')),
  shortCards.join('\n---\n'),
);

for (const [harness, expected] of [
  [CLAUDE, claudeDriver],
  [CURSOR, cursorDriver],
  [CODEX, codexDriver],
  [OPENCODE, opencodeDriver],
]) {
  for (const [name, lookup] of [
    ['driverByHarness', driverByHarness],
    ['liftDriver', liftDriver],
  ]) {
    const selected = lookup(harness);
    check(
      `: ${name} selects the production ${harness} driver by identity and id`,
      selected === expected && selected.id === harness,
      selected.id,
    );
  }
}

check(
  ': driverByHarness defaults every falsy harness to Claude',
  [undefined, null, '', false, 0, NaN].every((harness) => driverByHarness(harness) === claudeDriver),
);
check(
  ': liftDriver defaults an absent or blank harness to Claude',
  [undefined, null, '', '   '].every((harness) => liftDriver(harness) === claudeDriver),
);
check(
  ': liftDriver trims a named harness before selecting its production driver',
  liftDriver(' cursor ') === cursorDriver,
);
for (const [name, lookup, values] of [
  ['driverByHarness', driverByHarness, ['unregistered-production-driver', ' cursor ']],
  ['liftDriver', liftDriver, ['unregistered-production-driver', false, 0]],
]) {
  for (const harness of values) {
    const refusal = thrown(() => lookup(harness));
    check(
      `: ${name} refuses unknown harness ${JSON.stringify(harness)} through a GateError`,
      refusal.name === 'GateError' && /\bharness\b/.test(refusal.msg) && /\bunknown\b/.test(refusal.msg),
      `${refusal.name} · ${refusal.msg}`,
    );
  }
}

// Halves of the liftoff no longer stick out of the driver: `spawn.js` and `review.js` used to
// assemble argv and the config themselves, calling `driver.spawnArgv` and `driver.mcpConfig`.
// Now it is one operation, `prepare`, and bringing back the halves would mean bringing the
// command assembly back outside the driver.
const driverSrc = readFileSync(sourceFile(path.join(MECHANISM_ROOT, 'lib', 'driver-claude.js')), 'utf8');
check(
  ': the argv and config assembly is not exported outward — it is half of `prepare`',
  !/^export function (spawnArgv|mcpConfig)\b/m.test(driverSrc),
  (driverSrc.match(/^export function \w+/gm) ?? []).join(', '),
);

// --- : the driver's surface — only what the contract declares ---------------
//
// The boundary gate above holds the IMPORT: a driver is taken through the door, not directly.
// It does not hold the second half — that what is called on the object taken is exactly what
// the contract declared. Review found four such mismatches at once: `probeWake` in the
// declaration against `checkWake` in the implementation and at the call site, `sessionEnv`
// with one parameter in the declaration against two at the call, an undeclared
// `shadowedUserServers`, and optional `options`/`phrases` that the adapter dereferences
// without a check. None of these is caught by the import: the driver WAS taken correctly.
//
// The parsing goes by the DECLARATIONS in `driver.ts`, not by substring: a name encountered in
// its prose is not a declaration, and a gate that reads the whole file would go green on a
// comment.
//
// The convention this gate holds by doing so: a driver is put into a variable named `driver`
// or `lifter` (or the plan's `.driver` field), and the dictionaries are taken by member —
// `.options.<name>`, `.phrases.<name>`, `.capabilities.<name>`. A helper that hands over the
// whole dictionary would hide the name from the parsing, and the surface would stop being
// checked again.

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

/** Names of interface members: a field or method at the start of a line, `readonly` and `?` are optional. */
function interfaceMembers(src, name) {
  const body = interfaceBody(src, name);
  if (body === null) return null;
  const out = new Set();
  for (const line of body.split('\n')) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)\??\s*[(:]/.exec(line);
    // Comment lines are cut off by a marker, not a match: `* `foo`: something` in JSDoc would
    // otherwise be read as a declaration.
    if (m && !/^\s*(?:\/\/|\/?\*)/.test(line)) out.add(m[1]);
  }
  return out;
}

const runtimeTs = stripComments(readFileSync(path.join(MECHANISM_ROOT, 'lib', 'driver-runtime.ts'), 'utf8'));
const operations = interfaceBody(runtimeTs, 'LibDriverOperations') ?? '';
const runtimeMethods = new Set([...operations.matchAll(/^  (\w+)\??[(:]/gm)].map((match) => match[1]));
check(
  'the CLI driver extends the runtime operations contract without exposing nested fields as operations',
  /^export interface LibDriver\s+extends\s+LibDriverOperations\s*,/m.test(runtimeTs) &&
    runtimeMethods.has('reporterQuestion') &&
    runtimeMethods.has('bindManagedStart') &&
    !runtimeMethods.has('nativeId'),
  [...runtimeMethods].join(', '),
);

const driverTs = readFileSync(DRIVER_TS, 'utf8');
const SURFACE = {
  Driver: interfaceMembers(driverTs, 'Driver'),
  DriverPhrases: interfaceMembers(driverTs, 'DriverPhrases'),
  DriverOptions: interfaceMembers(driverTs, 'DriverOptions'),
  DriverCapabilities: interfaceMembers(driverTs, 'DriverCapabilities'),
};

check(
  ": the contract's declarations are parsed — there is something to check against",
  Object.entries(SURFACE).every(([, set]) => set && set.size >= 4) &&
    SURFACE.Driver.has('prepare') &&
    SURFACE.Driver.has('stop') &&
    SURFACE.DriverPhrases.has('sessions') &&
    SURFACE.DriverOptions.has('effortLevels') &&
    SURFACE.DriverCapabilities.has('denyTools'),
  Object.entries(SURFACE)
    .map(([k, v]) => `${k}: ${v ? [...v].join(',') : 'not parsed'}`)
    .join(' | '),
);

// Prose does not count as a declaration — that is exactly what distinguishes parsing from a
// grep. The words below are present in `driver.ts` (in comments and in neighboring types), but
// are not members of the four interfaces: a naive edit reading "the name occurs in the file"
// would turn this check red.
const PROSE_ONLY = ['registry', 'notification', 'harness', 'participant'];
check(
  ': a name from driver.ts prose does not count as declared — parsing goes by declarations, not by substring',
  PROSE_ONLY.every((word) => driverTs.includes(word) && !Object.values(SURFACE).some((set) => set.has(word))),
  PROSE_ONLY.filter((w) => Object.values(SURFACE).some((set) => set.has(w))).join(', ') || 'none',
);

// Comments are stripped before parsing — the same trick as at the package boundary: prose
// legitimately names the driver's operations, and a gate reading it on par with code would go
// red on the retelling. A line comment is taken only from the start of a line: `//` also turns
// up inside URLs.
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

const undeclared = [];
const seen = { Driver: new Set(), DriverPhrases: new Set(), DriverOptions: new Set(), DriverCapabilities: new Set() };
for (const [rel, file] of adapterFiles) {
  if (DRIVER_OWN.has(rel)) continue;
  const text = stripComments(readFileSync(file, 'utf8'));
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

check(
  ': the adapter calls on the driver only what the contract declared',
  undeclared.length === 0,
  undeclared.join(' | '),
);

// A gate that found no references is green on emptiness — and that is exactly how it would
// look if the variable-naming convention drifted apart from the code.
check(
  ": the gate sees the driver's surface — operations, the options dictionary, and words",
  seen.Driver.size >= 8 && seen.DriverOptions.size >= 4 && seen.DriverPhrases.size >= 2,
  `Driver: ${[...seen.Driver].sort().join(',')} · options: ${[...seen.DriverOptions].sort().join(',')}` +
    ` · phrases: ${[...seen.DriverPhrases].sort().join(',')}`,
);

// --- : the required dictionary is declared by EVERY production driver -----------
//
// The surface gate above holds one side — that the adapter calls only what is declared. The
// other side is a mirror image: that every driver in the map declared everything the contract
// named required. Neither one catches the other. The price of non-compliance is known by name:
// without `defaultModel` a participant is spun up with a model its binary does not have, and
// without `promptRules` its prompt silently loses the harness's rules.
//
// Being required is read from `driver.ts` itself: a member marked `?` is optional, and
// requiring it anyway would mean inventing a contract on its behalf.
function requiredMembers(src, name) {
  const body = interfaceBody(src, name);
  const out = new Set();
  for (const line of (body ?? '').split('\n')) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)(\??)\s*[(:]/.exec(line);
    if (m && !/^\s*(?:\/\/|\/?\*)/.test(line) && !m[2]) out.add(m[1]);
  }
  return out;
}

const REQUIRED = {
  options: requiredMembers(driverTs, 'DriverOptions'),
  phrases: requiredMembers(driverTs, 'DriverPhrases'),
};
const { REGISTRY } = await import(path.join(MECHANISM_ROOT, 'lib', 'drivers.js'));
const missingSurface = [];
for (const [harness, driver] of Object.entries(REGISTRY.drivers)) {
  for (const key of ['options', 'phrases']) {
    for (const name of REQUIRED[key]) {
      if (driver[key]?.[name] === undefined) missingSurface.push(`${harness}: ${key}.${name}`);
    }
  }
}
check(
  ": the contract's required dictionary is declared by every driver in the map",
  missingSurface.length === 0 &&
    REQUIRED.options.has('defaultModel') &&
    REQUIRED.phrases.has('tool') &&
    Object.keys(REGISTRY.drivers).length >= 2,
  `${missingSurface.join(' | ') || 'all declared'} · drivers ${Object.keys(REGISTRY.drivers).length}`,
);

// Harness words in the adapter are lawful only at the driver. The status/stalls/notification/
// warden printing is harness-neutral: the route and the confirmation ("job not found") arrive
// via phrases or stallRoute. The cutoff is the list of printing files: without it the grep goes
// red on spawn/review, where `claude --bg` is the subject of a liftoff, not status printing.
const PRINT_SURFACE = new Set(
  ['lib/status.js', 'lib/stalls.js', 'lib/notification.js', 'lib/warden.js'].map(sourceRel),
);
check(
  ': the print surface is found in adapterFiles — the gate is not green on a rename',
  [...PRINT_SURFACE].every((rel) => adapterFiles.some(([r]) => r === rel)),
  [...PRINT_SURFACE].filter((rel) => !adapterFiles.some(([r]) => r === rel)).join(', ') || 'all in place',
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
for (const [rel, file] of adapterFiles) {
  if (DRIVER_OWN.has(rel)) continue;
  const text = readFileSync(file, 'utf8');
  // Print surface is judged on code: comments may name a harness as the subject of
  // a lift (`claude --bg` in spawn.js). Naive grep keeps comments so the cutoff
  // is proven non-empty — dest adapter code outside drivers is already clean.
  naiveHits.push(...harnessWordHits(rel, text, { comments: true }));
  if (PRINT_SURFACE.has(rel)) surfaceHits.push(...harnessWordHits(rel, text));
}
check(': harness-neutral printing does not contain harness words', surfaceHits.length === 0, surfaceHits.join(' | '));
check(
  ": the gate's cutoff is not empty — a naive grep without it falsely triggers",
  naiveHits.length > surfaceHits.length,
  naiveHits.slice(0, 4).join(' | '),
);
