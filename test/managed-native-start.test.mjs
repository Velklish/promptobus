import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeSandbox, stubCommand } from './sandbox.mjs';
const runtime = process.argv[2] ? pathToFileURL(`${path.resolve(process.argv[2])}/`) : new URL('../', import.meta.url);
const { bindManagedNativeStart, REGISTRY } = await import(new URL('lib/drivers.js', runtime));
import {
  closeTask,
  createTask,
  participantOf,
  participantRecord,
  readTask,
  taskExists,
  taskFile,
  upsertParticipant,
  readWake,
} from '../lib/store.js';
import { readPrivate, recordVersion, writePrivate } from '../lib/service-state.js';

const scratch = realpathSync(makeSandbox('promptobus-managed-native-'));
const home = path.join(scratch, '.promptobus');

const { cursorAssignment, freshPersistCommand, persistStartedName } = await import(
  new URL('lib/cursor-persist.js', runtime)
);
const nonce = '11111111-1111-4111-8111-111111111111';
await test(`Cursor persist accepts only its generation-specific instruction`, async () => {
  const options = ['persist', '--workspace', scratch, '--trust', '--force', '--model', 'fixture'];
  const fixed = `Read the complete task instructions in .cursor/promptobus-${nonce}.md before doing any work.`;
  assert.equal(cursorAssignment(nonce).argument, fixed);
  assert.ok(freshPersistCommand([...options, '--', fixed], scratch, nonce));
  for (const text of ['resume', '--continue', '--approve-mcps', fixed + ' --resume'])
    assert.ok(!freshPersistCommand([...options, '--', text], scratch, nonce), text);
});
await test(`Cursor requires a complete unambiguous primary start receipt`, async () => {
  const receipt = path.join(scratch, 'primary.stderr'),
    fd = openSync(receipt, 'wx+');
  const started = (name) =>
    `Started persistent session ${name}. Use /detach to leave it running; reconnect with agent persist list.\n`;
  try {
    writeFileSync(receipt, 'diagnostic\n' + started('cursor-owned').trimEnd());
    assert.equal(persistStartedName(fd), null);
    writeFileSync(receipt, 'diagnostic\n' + started('cursor-owned'));
    assert.equal(persistStartedName(fd), 'cursor-owned');
    writeFileSync(receipt, started('cursor-owned') + started('cursor-other'));
    assert.throws(() => persistStartedName(fd), /conflicting start receipts/);
  } finally {
    closeSync(fd);
  }
});

for (const harness of ['claude', 'cursor', 'codex', 'opencode']) {
  await test(`${harness} binds only a current open participant and retains evidence after refusal`, async () => {
    const task = `${harness}-t20261101-000001`,
      address = 'worker:own',
      ref = `own-${harness}`;
    const file = path.join(scratch, `${harness}.json`),
      idField = harness === 'cursor' ? 'chatId' : harness === 'codex' ? 'threadId' : 'sessionId';
    const nativeId = `actual-${harness}`;
    const record = {
      ref,
      home,
      task,
      address,
      launchId: 'owned-generation',
      turns: 7,
      [idField]: ['codex', 'opencode'].includes(harness) ? nativeId : null,
      ...(harness === 'claude' ? { expectedSessionId: nativeId } : {}),
    };
    writePrivate(file, record);
    createTask(home, { id: task, title: 'owned native start' });
    upsertParticipant(home, task, participantRecord(address, { harness, sessionRef: ref, sessionRecord: file }));
    const input = { harness, home, task, address, ref, record: file, launchId: record.launchId, nativeId };
    const before = readFileSync(file, 'utf8');
    const owner = participantOf(readTask(home, task), address);
    for (const [label, change, reason] of [
      ['generation', { launchId: 'foreign-generation' }, /owned launch record/],
      ['launch ref', { ref: `${ref}-foreign` }, /owned launch record/],
      ['participant generation', {}, /participant generation/],
    ]) {
      if (label === 'participant generation')
        upsertParticipant(home, task, { ...owner, metadata: { ...owner.metadata, nativeLaunchId: 'newer' } });
      assert.throws(() => bindManagedNativeStart({ ...input, ...change }), reason, label);
      assert.equal(readFileSync(file, 'utf8'), before, label);
      assert.ok(!participantOf(readTask(home, task), address).metadata.sessionId, label);
    }
    upsertParticipant(home, task, owner);
    if (harness === 'cursor') {
      const pending = {
        ...record,
        nativePersistNonce: ref,
        nativeCreationPending: { command: 'persist', launchId: record.launchId, nonce: ref },
      };
      writePrivate(file, pending);
      const staged = readFileSync(file, 'utf8');
      const early = bindManagedNativeStart(input);
      assert.ok(
        !early.published &&
          readFileSync(file, 'utf8') === staged &&
          !participantOf(readTask(home, task), address).metadata.sessionId,
        'fresh Cursor hook alone cannot publish the sender or change the pending primary record',
      );
      writePrivate(file, record);
    }
    const transcript = path.join(scratch, `${nativeId}.jsonl`);
    writeFileSync(transcript, `${JSON.stringify({ sessionId: nativeId })}\n`);
    const started = bindManagedNativeStart({ ...input, transcript }),
      own = readPrivate(file);
    assert.ok(
      started.published &&
        own[idField] === nativeId &&
        own.turns === 7 &&
        !readWake(home, task, address) &&
        (['codex', 'opencode'].includes(harness) ||
          participantOf(readTask(home, task), address).metadata.sessionId === nativeId),
      `${harness} binds only the owned native id without a turn-end wake`,
    );
    if (['claude', 'cursor'].includes(harness))
      assert.ok(
        own.nativeStartEvidence.nativeId === nativeId &&
          own.nativeStartEvidence.transcript === realpathSync(transcript) &&
          own.nativeAdmission === undefined &&
          own.nativeAdmissionUnknown.nativeId === nativeId,
        `${harness} records actual hook transcript evidence without inventing native store or process birth`,
      );
    const bound = readFileSync(file, 'utf8');
    const refuseBound = (change, reason) => {
      assert.throws(() => bindManagedNativeStart({ ...input, ...change }), reason);
      assert.equal(readFileSync(file, 'utf8'), bound);
    };
    refuseBound({ nativeId: 'replacement-id' }, /disagrees/);

    const participant = participantOf(readTask(home, task), address);
    upsertParticipant(home, task, {
      ...participant,
      metadata: { ...participant.metadata, sessionRecord: `${file}-foreign` },
    });
    refuseBound({}, /published participant/);

    upsertParticipant(home, task, participant);
    closeTask(home, task);
    const done = readFileSync(taskFile(home, task), 'utf8');
    refuseBound({}, /not active/);
    refuseBound({ deferTaskBinding: true }, /not active/);
    assert.equal(readFileSync(taskFile(home, task), 'utf8'), done);
  });
}

const hintedTask = 'hinted-claude-t20261101-000001',
  hintedAddress = 'worker:hinted',
  hintedRef = 'hinted-claude';
await test(`Claude publishes actual identity over a requested hint`, async () => {
  const hintedFile = path.join(scratch, 'hinted-claude.json');
  createTask(home, { id: hintedTask, title: 'actual native identity exceeds argv hint' });
  upsertParticipant(
    home,
    hintedTask,
    participantRecord(hintedAddress, { harness: 'claude', sessionRef: hintedRef, sessionRecord: hintedFile }),
  );
  const hint = { home, task: hintedTask, address: hintedAddress, ref: hintedRef, launchId: 'hinted-launch' };
  writePrivate(hintedFile, { ...hint, sessionId: null, expectedSessionId: 'requested-uuid-hint' });
  bindManagedNativeStart({ ...hint, harness: 'claude', record: hintedFile, nativeId: 'actual-owned-native' });
  assert.ok(
    readPrivate(hintedFile).sessionId === 'actual-owned-native' &&
      participantOf(readTask(home, hintedTask), hintedAddress).metadata.sessionId === 'actual-owned-native',
    'Claude binds the actual owned hook identity when the requested UUID hint differs',
  );
});
await test(`Deferred native publication never fabricates a task`, async () => {
  const future = 'future-t20261101-000001',
    file = path.join(scratch, 'future.json');
  const scope = { home, task: future, address: 'orchestrator', ref: 'future-owner', launchId: 'future-generation' };
  writePrivate(file, { ...scope, sessionId: null, expectedSessionId: 'future-native' });
  const deferred = { ...scope, harness: 'claude', record: file, nativeId: 'future-native' };
  assert.throws(() => bindManagedNativeStart(deferred), /published participant/);
  const bound = bindManagedNativeStart({ ...deferred, deferTaskBinding: true });
  assert.ok(
    !bound.published && !taskExists(home, future) && readPrivate(file).sessionId === 'future-native',
    'deferred native publication creates no fabricated owner or task',
  );
});

// Simulated process observations exercise both native-start callers; no native process is launched.
const observations = path.join(scratch, 'native-start-observations.mjs');
writeFileSync(
  observations,
  `export const fixture = {};
export const CLIENT_FILE = 'PROMPTOBUS_CLIENT_FILE';
export const readManagedServiceHookContext = () => fixture.context;
export const bindManagedNativeStart = input => { fixture.bindings.push(input); return { published: false }; };
export const realizeManagedServiceClient = async () => { throw new Error('Unpublished fixture must not realize a client'); };
export { REGISTRY, driverByHarness, readClaudeStartupSession } from ${JSON.stringify(new URL('lib/drivers.js', runtime).href)};
export const observeRootProcess = async pid => pid === process.ppid ? fixture.shell : pid === fixture.native.pid ? fixture.native : null;
export const isSupportedPosixShell = async (identity, purpose) => identity === fixture.shell && (fixture.shellAllowed || (fixture.cursorZsh && purpose === 'cursor-hook'));
export const processParent = async pid => pid === fixture.shell.pid ? fixture.parent : null;
export const processExecutable = async identity => { fixture.onExecutable?.(identity); return identity === fixture.shell ? '/bin/bash' : fixture.nativeImage; };
`,
);
const observationUrl = pathToFileURL(observations).href;
const state = path.join(scratch, 'observed-state.mjs');
const actualState = new URL('lib/service-state.js', runtime).href;
writeFileSync(
  state,
  `export * from ${JSON.stringify(actualState)};
import {recordVersion as stat} from ${JSON.stringify(actualState)};
import {fixture} from ${JSON.stringify(observationUrl)};
export function recordVersion(file){ const value=stat(file); fixture.afterVersion?.(file); return value; }`,
);
let source = readFileSync(new URL('lib/native-start.js', runtime), 'utf8');
for (const module of ['root-process', 'drivers', 'service-launch', 'service-state', 'store']) {
  const original = `from './${module}.js'`,
    replacement =
      module === 'service-state'
        ? pathToFileURL(state).href
        : module === 'store'
          ? new URL(`lib/${module}.js`, runtime).href
          : observationUrl;
  if (!source.includes(original)) throw new Error(`Native start fixture could not replace ${module} boundary`);
  source = source.replaceAll(original, `from ${JSON.stringify(replacement)}`);
}
const authorization = path.join(scratch, 'native-start-authorization.mjs');
writeFileSync(authorization, source);
const { fixture } = await import(observationUrl);
const { authorizeManagedNativeStart } = await import(pathToFileURL(authorization).href);
for (const harness of ['codex', 'opencode']) {
  await test(`${harness} API identity ignores hook input`, async () => {
    fixture.context = { harness };
    fixture.bindings = [];
    const result = await authorizeManagedNativeStart(
      {},
      { hook_event_name: 'SessionStart', session_id: 'invented' },
      { PROMPTOBUS_CLIENT_FILE: 'fixture' },
      scratch,
    );
    assert.ok(!result && !fixture.bindings.length, `${harness} API driver ignores hook identity`);
  });
}
const registryFile = path.join(scratch, 'registry.json');
const otherStore = path.join(scratch, 'other-store');
mkdirSync(otherStore, { mode: 0o700 });
stubCommand(
  scratch,
  'registry-claude',
  `import { readFileSync } from 'node:fs';
if (process.argv.slice(2).join(' ') !== 'agents --json') process.exit(64);
const file = process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(otherStore)}
  ? ${JSON.stringify(path.join(otherStore, 'registry.json'))} : ${JSON.stringify(registryFile)};
process.stdout.write(readFileSync(file));`,
);
const registryExecutable = path.join(scratch, process.platform === 'win32' ? 'registry-claude.cmd' : 'registry-claude');
const transcript = path.join(scratch, 'observed-native.jsonl');
writeFileSync(transcript, '{}\n');
for (const harness of ['claude', 'cursor']) {
  const executable = recordVersion(realpathSync(harness === 'claude' ? registryExecutable : process.execPath));
  const record = path.join(scratch, `${harness}-observed.json`);
  const nativeCommand = {
    executable,
    launcher: executable,
    bundle: executable,
    argv: ['--bg', 'fixture'],
    nativeStore: scratch,
    cwd: scratch,
  };
  const reset = () => {
    writePrivate(record, { nativeCommand, nativeLaunchProvenance: { state: 'candidate', nativeStore: scratch } });
    Object.assign(fixture, {
      context: { harness, record, home, task: hintedTask },
      bindings: [],
      shell: { pid: process.ppid, birth: 'simulated-shell-birth' },
      native: { pid: process.ppid + 1, birth: 'simulated-native-birth' },
      parent: process.ppid + 1,
      shellAllowed: true,
      cursorZsh: false,
      nativeImage: executable.file,
      onExecutable: null,
      afterVersion: null,
    });
  };
  const event = {
    hook_event_name: harness === 'cursor' ? 'sessionStart' : 'SessionStart',
    source: 'startup',
    session_id: 'observed-native',
    conversation_id: 'observed-native',
    transcript_path: transcript,
  };
  const authorize = () => authorizeManagedNativeStart({}, event, { PROMPTOBUS_CLIENT_FILE: record }, scratch);
  const proof = () => fixture.bindings.find((input) => input.nativeProof || input.nativeProcessEvidence);
  reset();
  await test(`${harness} requires both driver operations, protected ancestry and an unchanged image and generation`, async () => {
    const driver = REGISTRY.drivers[harness];
    for (const missing of ['bindManagedStart', 'proveManagedHookStart']) {
      REGISTRY.drivers[harness] = { ...driver, [missing]: undefined };
      try {
        await assert.rejects(authorize, /requires native evidence and binding operations/, missing);
        assert.equal(fixture.bindings.length, 0);
      } finally {
        REGISTRY.drivers[harness] = driver;
      }
    }
    await authorize();
    assert.equal(
      harness === 'claude' ? proof()?.nativeProof.binding.process : proof()?.nativeProcessEvidence.process,
      fixture.native,
    );

    for (const [name, patch] of [
      ['unapproved or unknown shell', { shellAllowed: false }],
      ['different direct parent', { parent: fixture.parent + 1 }],
      ['different native image', { nativeImage: '/actor/native' }],
      ['changed record generation', { onExecutable: () => writePrivate(record, { replaced: true }) }],
    ]) {
      reset();
      Object.assign(fixture, patch);
      await assert.rejects(authorize, undefined, name);
      assert.ok(!proof(), name);
    }
    reset();
    Object.assign(fixture, { shellAllowed: false, cursorZsh: true });
    if (harness === 'cursor') {
      await authorize();
      assert.ok(proof());
    } else {
      await assert.rejects(authorize);
      assert.ok(!proof());
    }
  });
  if (harness === 'cursor') {
    await test(`Cursor retries only a single matching wake under lock`, async () => {
      reset();
      writePrivate(record, { nativeCommand, nativePersistNonce: nonce, turns: 0 });
      const lockedReads = [],
        wake = () =>
          writePrivate(record, { ...readPrivate(record), turns: 1, last: { session: event.conversation_id } });
      fixture.afterVersion = (file) => {
        if (file !== record) return;
        const locked = existsSync(path.join(home, 'tasks', hintedTask, '.lock'));
        lockedReads.push(locked);
        if (lockedReads.length === 1) {
          if (locked)
            fixture.onExecutable = () => {
              fixture.onExecutable = null;
              wake();
            };
          else wake();
        }
      };
      await authorize();
      assert.ok(proof());
      assert.deepEqual(lockedReads, [true, true], 'Initial and retry snapshots must both hold the wake lock');
      for (const change of ['wake', 'foreign wake', 'generation', 'same bytes', 'second wake']) {
        reset();
        writePrivate(record, { nativeCommand, nativePersistNonce: nonce, turns: 0 });
        let observations = 0;
        fixture.onExecutable = () => {
          observations += 1;
          if (observations > 1 && change !== 'second wake') return;
          const before = readPrivate(record);
          writePrivate(
            record,
            change === 'same bytes'
              ? before
              : {
                  ...before,
                  turns: observations,
                  last: { session: change === 'foreign wake' ? 'another-native' : event.conversation_id },
                  ...(change === 'generation' ? { nativePersistNonce: 'replacement' } : {}),
                },
          );
        };
        if (change === 'wake') {
          await authorize();
          assert.equal(observations, 2);
          assert.equal(proof()?.nativeProcessEvidence.version.version, recordVersion(record).version);
        } else {
          await assert.rejects(authorize, undefined, change);
          assert.ok(!proof(), change);
        }
      }
    });
  }
  if (harness === 'claude') {
    const missingTranscript = path.join(scratch, 'delayed', `${event.session_id}.jsonl`);
    const staged = {
      home: scratch,
      task: 'future-native-t20261117-000000',
      ref: 'owned-launch',
      launchId: 'same-launch',
    };
    const checkStartup = (verifyClaudeRegistry) =>
      authorizeManagedNativeStart(
        {},
        { ...event, transcript_path: missingTranscript },
        { PROMPTOBUS_CLIENT_FILE: record },
        scratch,
        { verifyClaudeRegistry },
      );
    const prepareStartup = () => {
      reset();
      Object.assign(fixture.context, staged);
    };
    await test('Claude defers a concurrent startup for the same staged candidate', async () => {
      prepareStartup();
      const current = readPrivate(record);
      const candidate = {
        kind: 'native-session-start',
        source: 'startup',
        nativeStore: scratch,
        nativeId: event.session_id,
        process: fixture.native,
        transcript: missingTranscript,
        executable,
        ref: 'owned-launch',
        launchId: 'same-launch',
      };
      fixture.onExecutable = () => writePrivate(record, { ...current, nativeStartupCandidate: candidate });
      assert.equal(await checkStartup(false), false);
      assert.ok(!proof());
      assert.equal(readPrivate(record).nativeStartupCandidate.launchId, candidate.launchId);
    });
    const row = { sessionId: event.session_id, name: staged.ref, cwd: scratch, state: 'working' };
    for (const [name, sessions, accepted] of [
      ['exact owned session', [row], true],
      ['wrong name', [{ ...row, name: 'another launch' }], false],
      ['wrong full ID', [{ ...row, sessionId: 'another-session' }], false],
      ['wrong working directory', [{ ...row, cwd: path.dirname(scratch) }], false],
      ['duplicate rows', [row, row], false],
      ['matching row in another store', [], false],
    ]) {
      await test(`Claude pre-transcript registry: ${name}`, async (t) => {
        prepareStartup();
        writeFileSync(registryFile, JSON.stringify(sessions));
        if (!sessions.length) {
          writeFileSync(path.join(otherStore, 'registry.json'), JSON.stringify([row]));
          const previous = process.env.CLAUDE_CONFIG_DIR;
          t.after(() => {
            if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
            else process.env.CLAUDE_CONFIG_DIR = previous;
          });
          process.env.CLAUDE_CONFIG_DIR = otherStore;
        }
        if (accepted) {
          await checkStartup(true);
          assert.equal(proof()?.nativeProof.evidence.registry?.sessionId, event.session_id);
        } else {
          await assert.rejects(() => checkStartup(true), /native registry/);
          assert.ok(!proof());
        }
      });
    }
  }
}
