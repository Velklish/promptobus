import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createStandaloneHost } from '../dist/host-index.js';
import { runWorkspaceService } from '../lib/service.js';
import {
  ensureTaskWarden,
  abortTaskWarden,
  registerServiceClient,
  revokeServiceClient,
  stopWorkspaceService,
  workspaceServiceStatus,
} from '../lib/service-client.js';
import { processState, readDiscovery, recordVersion, requireProcess, servicePaths } from '../lib/service-state.js';
import {
  bus,
  createTask,
  participantOf,
  participantRecord,
  readTask,
  strictTaskFacts,
  upsertParticipant,
} from '../lib/store.js';
import { publishCodexNativeAdmission, readSession, sessionFile, writeSession } from '../lib/codex-session.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

test(
  'HTTP operations revalidate managed lifetimes at dispatch',
  { skip: !['darwin', 'linux'].includes(process.platform) && 'This platform has no process-birth observer' },
  async (t) => {
    const root = realpathSync(makeSandbox('promptobus-service-operation-'));
    const privateHome = makeServiceTestDirectory('pbsvc-');
    const home = path.join(root, '.promptobus'),
      binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const fake = path.join(root, 'claude.mjs'),
      entered = path.join(root, 'inspect-entered'),
      release = path.join(root, 'inspect-release');
    const env = {
      ...process.env,
      PROMPTOBUS_SERVICE_HOME: privateHome,
      PROMPTOBUS_HOME: home,
      PROMPTOBUS_SERVICE_IDLE_MS: '60000',
      PROMPTOBUS_WARDEN: 'off',
    };
    const options = { cwd: root, env },
      clients = [],
      holders = [],
      holderIdentities = [];
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const until = async (predicate) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        if (Date.now() >= deadline) throw new Error('Owned operation fixture barrier timed out');
        await wait(5);
      }
    };
    writeHostConfig(root, { tools: [] });
    writeFileSync(
      fake,
      `#!${process.execPath}
import {existsSync,writeFileSync} from 'node:fs';
if(process.argv.includes('--version')) console.log('2.1.284');
else {writeFileSync(${JSON.stringify(entered)},'actual Worker provider inspect');
while(!existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
console.log('[]');}
`,
      { mode: 0o755 },
    );
    let beforeBusVersion = null;
    const make = ({ cwd }) => {
      const host = createStandaloneHost({ cwd, binPath, version }),
        resolve = host.resolveToolBin;
      host.resolveToolBin = (tool) => (tool === 'claude' ? { ok: true, bin: fake } : resolve(tool));
      const hostVersion = host.version;
      Object.defineProperty(host, 'version', {
        get() {
          const publish = beforeBusVersion;
          beforeBusVersion = null;
          publish?.();
          return hostVersion;
        },
      });
      return host;
    };
    const host = make({ cwd: root }),
      paths = servicePaths(host, env);
    const codexEnv = { ...env, PROMPTOBUS_CODEX_HOME: host.harnessStateHome('codex') };
    let sequence = 0,
      replyGate = null,
      serviceError;
    const emit = Worker.prototype.emit,
      postMessage = Worker.prototype.postMessage,
      observing = new Map();
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.kind === 'observe') observing.set(message.id, JSON.stringify(message.participants));
      return postMessage.call(this, message, ...args);
    };
    // The service tick observes managed grants too, so a gate holds every reply until its request settles.
    Worker.prototype.emit = function (event, ...args) {
      const gate = replyGate;
      if (gate && event === 'message' && args[0]?.kind === 'observed') {
        const participants = observing.get(args[0].id) ?? '';
        gate.held.push(participants);
        gate.promise.then(() => {
          if (gate.drift && participants.includes(JSON.stringify(gate.drift.ref)))
            writeFileSync(gate.drift.record, readFileSync(gate.drift.record));
          emit.call(
            this,
            event,
            gate.fail ? { ...args[0], snapshot: null, error: 'owned observation delivery refused' } : args[0],
          );
        });
        return true;
      }
      return emit.call(this, event, ...args);
    };
    const holdReply = (fail, drift = null) => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      return (replyGate = { promise, release, fail, drift, held: [] });
    };
    const rpc = async (actor, method, params = {}, id = ++sequence) => {
      const response = await fetch(actor.credential.busUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${actor.credential.token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(actor.session ? { 'mcp-session-id': actor.session, 'mcp-protocol-version': '2025-06-18' } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
      });
      return { status: response.status, session: response.headers.get('mcp-session-id'), text: await response.text() };
    };
    const question = (actor, body, id) =>
      rpc(actor, 'tools/call', { name: 'promptobus_ask', arguments: { body }, _meta: { threadId: actor.thread } }, id);
    const gatedRequest = async (actor, fail, send, sustained = false) => {
      const gate = holdReply(fail, sustained ? actor : null);
      const own = () => gate.held.filter((participants) => participants.includes(JSON.stringify(actor.ref))).length;
      writeFileSync(actor.record, readFileSync(actor.record));
      await workspaceServiceStatus(host, options);
      await until(() => own() > 0);
      let settled = false;
      const request = send();
      request.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await until(() => own() > 1 || settled);
      return { gate, request };
    };
    const gatedQuestion = (actor, fail, body, id, sustained = false) =>
      gatedRequest(actor, fail, () => question(actor, body, id), sustained);
    const publishedOnce = async (gated) => {
      writeFileSync(gated.actor.record, readFileSync(gated.actor.record));
      gated.gate.release();
      const settled = await gated.request;
      replyGate = null;
      return settled;
    };
    const questions = (actor) =>
      strictTaskFacts(home, actor.task).messages.filter((message) => message.type === 'question').length;
    const receipt = (actor, id) =>
      path.join(paths.requests, actor.session, `${createHash('sha256').update(JSON.stringify(id)).digest('hex')}.json`);
    const journal = (directory) =>
      readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.name !== '.lock')
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) =>
          entry.isDirectory()
            ? journal(path.join(directory, entry.name)).map(([file, hash]) => [path.join(entry.name, file), hash])
            : [
                [
                  entry.name,
                  createHash('sha256')
                    .update(readFileSync(path.join(directory, entry.name)))
                    .digest('hex'),
                ],
              ],
        );
    const actor = async (label, address = 'reporter') => {
      const task = `authority-${label}-t20261101-000000`,
        ref = `owned-${label}`,
        thread = `native-${label}`;
      const child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stdin.resume()"], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      holders.push(child);
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', resolve);
      });
      const identity = requireProcess(child.pid);
      holderIdentities.push(identity);
      const record = sessionFile(ref, codexEnv);
      const nativeStore = path.join(root, `native-store-${label}`);
      mkdirSync(nativeStore);
      // The live owned app models a correlated API publication; the separately owned holder is retired below.
      const app = spawn(
        process.execPath,
        [
          '-e',
          "const {createInterface}=require('node:readline');\ncreateInterface({input:process.stdin}).once('line',line=>{\n  const request=JSON.parse(line);\n  if(request.id!==1||request.method!=='thread/start') throw new Error('Unexpected owned unit API request');\n  process.stdout.write(JSON.stringify({id:request.id,result:{thread:{id:process.argv[1]}}})+'\\n');\n});",
          thread,
        ],
        {
          env: { ...process.env, CODEX_HOME: nativeStore },
          stdio: ['pipe', 'pipe', 'inherit'],
        },
      );
      holders.push(app);
      const reply = new Promise((resolve, reject) => {
        app.once('error', reject);
        app.stdout.once('data', (bytes) => resolve(JSON.parse(String(bytes))));
      });
      app.stdin.write(`${JSON.stringify({ id: 1, method: 'thread/start', params: {} })}\n`);
      const started = await reply;
      if (started.id !== 1 || started.result?.thread?.id !== thread)
        throw new Error('Owned unit thread/start response did not correlate');
      const appProcess = requireProcess(app.pid);
      holderIdentities.push(appProcess);
      writeSession(
        {
          ref,
          home,
          task,
          address,
          role: address,
          launchId: `launch-${label}`,
          threadId: thread,
          holderPid: child.pid,
          holderProcess: identity,
          appPid: app.pid,
          appProcess,
          nativeAdmissionSchema: 1,
          codexHome: nativeStore,
          state: 'idle',
        },
        codexEnv,
      );
      publishCodexNativeAdmission(
        ref,
        {
          version: recordVersion(record),
          launchId: `launch-${label}`,
          home,
          task,
          address,
          nativeStore,
          nativeId: thread,
          process: appProcess,
          method: 'thread/start',
        },
        codexEnv,
      );
      const value = readSession(ref, codexEnv);
      const owner = address === 'orchestrator' ? 'previous-owned-session' : thread;
      createTask(home, { id: task, title: 'owned operation admission', owner });
      upsertParticipant(
        home,
        task,
        participantRecord(address, {
          harness: 'codex',
          sessionRef: ref,
          sessionId: thread,
          sessionRecord: record,
          nativeLaunchId: value.launchId,
          ...(address === 'orchestrator' ? { owner } : {}),
        }),
      );
      const credential = await registerServiceClient(
        host,
        {
          cwd: root,
          env: { ...codexEnv, PROMPTOBUS_TASK: task, PROMPTOBUS_ROLE: address },
          nativeBinding: { kind: 'codex', state: 'bound', threadId: thread },
          lifetime: { kind: 'managed', task, address, ref, record, launchId: value.launchId },
        },
        options,
      );
      clients.push(credential);
      const result = { task, ref, record, value, child, identity, credential, thread, session: null };
      const initialized = await rpc(result, 'initialize', { protocolVersion: '2025-06-18' });
      result.session = initialized.session;
      if (initialized.status !== 200 || !result.session)
        throw new Error(`Owned actor initialization refused: ${initialized.text}`);
      const completed = await rpc(result, 'notifications/initialized', {}, null);
      if (completed.status !== 202) throw new Error(`Owned actor initialization incomplete: ${completed.text}`);
      return result;
    };
    const retire = async (actor) => {
      const closed = new Promise((resolve) => actor.child.once('close', resolve));
      actor.child.stdin.end();
      await closed;
      if (processState(actor.identity) !== 'dead') throw new Error('Owned holder exit was not observed');
    };
    const service = runWorkspaceService({ host, createHost: make, env }).catch((error) => {
      serviceError = error;
    });
    const busyTask = 'authority-busy-t20261101-000000';
    try {
      await until(() => readDiscovery(paths) !== null || serviceError);
      if (serviceError) throw serviceError;
      bus(home, { cli: version });
      await t.test('retained observations cannot authorize an in-flight mutation', async () => {
        const unchanged = await actor('unchanged'),
          deadRecord = await actor('record-dead');
        for (const current of [unchanged, deadRecord]) {
          const positiveId = ++sequence,
            positive = await question(current, 'owned positive before holder death', positiveId);
          current.savedReceipt = {
            file: receipt(current, positiveId),
            bytes: readFileSync(receipt(current, positiveId)),
          };
          assert.ok(
            positive.status === 200 && !JSON.parse(positive.text).result?.isError && questions(current) === 1,
            'a fresh alive managed holder can publish a real question' + ' — ' + positive.text,
          );
        }
        await until(async () => (await workspaceServiceStatus(host, options)).unknownManaged === 0);
        createTask(home, { id: busyTask, title: 'actual occupied Worker', owner: 'fixture-owner' });
        upsertParticipant(
          home,
          busyTask,
          participantRecord('worker:busy', { harness: 'claude', sessionRef: 'busy-ref', sessionId: 'busy-native' }),
        );
        await ensureTaskWarden(host, home, busyTask, options);
        await until(() => existsSync(entered));
        const stableRevision = recordVersion(unchanged.record);
        await retire(unchanged);
        await retire(deadRecord);
        writeFileSync(deadRecord.record, JSON.stringify({ ...deadRecord.value, state: 'dead' }));
        const journals = [unchanged, deadRecord].map((current) =>
          JSON.stringify(journal(path.join(home, 'tasks', current.task))),
        );
        let results = null;
        const ids = [++sequence, ++sequence];
        const pending = Promise.all([
          question(unchanged, 'must not publish after unchanged-record death', ids[0]),
          question(deadRecord, 'must not publish after recorded death', ids[1]),
        ]).then((value) => {
          results = value;
        });
        await wait(100);
        const retained = await workspaceServiceStatus(host, options);
        assert.ok(
          results === null &&
            questions(unchanged) === 1 &&
            questions(deadRecord) === 1 &&
            !existsSync(receipt(unchanged, ids[0])) &&
            !existsSync(receipt(deadRecord, ids[1])) &&
            [unchanged, deadRecord].every(
              (current, index) => JSON.stringify(journal(path.join(home, 'tasks', current.task))) === journals[index],
            ) &&
            recordVersion(unchanged.record).version === stableRevision.version,
          'busy actual Worker plus dead holders withholds both mutations before native observation',
        );

        assert.ok(
          retained.clients >= 2 &&
            [unchanged, deadRecord].every(
              (current) =>
                existsSync(current.credential.credentialFile) &&
                readFileSync(current.savedReceipt.file).equals(current.savedReceipt.bytes),
            ),
          'pending unknown retains both credentials and their previous committed request receipts',
        );

        writeFileSync(release, 'release actual provider');
        await pending;
        assert.ok(
          results.every((result) => result.status === 401) &&
            questions(unchanged) === 1 &&
            questions(deadRecord) === 1 &&
            !existsSync(receipt(unchanged, ids[0])) &&
            !existsSync(receipt(deadRecord, ids[1])),
          'fresh dead native observations refuse both requests without writing their request receipts',
        );

        await abortTaskWarden(host, busyTask, options);
      });

      await t.test('revision drift, unavailable observations and lock failure fence effects', async () => {
        const current = await actor('revision');
        const driftId = ++sequence,
          drift = await gatedQuestion(current, false, 'must not cross record revision', driftId, true);
        drift.gate.release();
        const drifted = await drift.request;
        replyGate = null;
        assert.ok(
          drifted.status === 409 &&
            /Managed lifetime changed after observation/.test(drifted.text) &&
            questions(current) === 0 &&
            !existsSync(receipt(current, driftId)),
          'sustained record drift across every fresh managed proof cannot create a receipt or journal question' +
            ' — ' +
            drifted.text,
        );

        const unknownId = ++sequence,
          unknown = await gatedQuestion(current, true, 'must not cross unknown observation', unknownId);
        unknown.gate.release();
        const refused = await unknown.request;
        replyGate = null;
        assert.ok(
          refused.status === 503 &&
            questions(current) === 0 &&
            !existsSync(receipt(current, unknownId)) &&
            existsSync(current.credential.credentialFile) &&
            existsSync(path.join(paths.sessions, `${current.session}.json`)),
          'controlled observation delivery failure refuses mutation and retains recovery credential/session' +
            ' — ' +
            refused.text,
        );

        const ownLock = path.join(home, 'tasks', current.task, '.lock');
        mkdirSync(ownLock);
        writeFileSync(path.join(ownLock, 'owner'), JSON.stringify({ pid: process.pid, nonce: 'fixture-contention' }));
        const busyId = ++sequence,
          contended = await question(current, 'no effects before own task lock', busyId);
        rmSync(ownLock, { recursive: true });
        assert.ok(
          contended.status === 503 &&
            !existsSync(receipt(current, busyId)) &&
            !participantOf(readTask(home, current.task), 'user') &&
            questions(current) === 0,
          'contention before dispatch leaves no started receipt and no reporter side effect' + ' — ' + contended.text,
        );

        const orderLock = path.join(home, '.message-order-lock');
        mkdirSync(orderLock);
        writeFileSync(
          path.join(orderLock, 'owner'),
          JSON.stringify({ pid: process.pid, nonce: 'fixture-late-contention' }),
        );
        const partialId = ++sequence,
          partial = await question(current, 'late contention after user registration', partialId);
        const saved = existsSync(receipt(current, partialId))
          ? JSON.parse(readFileSync(receipt(current, partialId), 'utf8'))
          : null;
        rmSync(orderLock, { recursive: true });
        assert.ok(
          partial.status === 200 &&
            JSON.parse(partial.text).result?.isError === true &&
            saved?.state === 'completed' &&
            participantOf(readTask(home, current.task), 'user') &&
            questions(current) === 0,
          'later target contention preserves the possible-effect receipt and the already registered user',
        );

        const replay = await question(current, 'late contention after user registration', partialId);
        assert.ok(
          replay.text === partial.text && questions(current) === 0,
          'retrying a saved partial outcome does not silently replay the tool after contention ends' +
            ' — ' +
            replay.text,
        );

        const recovered = await question(current, 'explicit new request after owner inspection');
        assert.ok(
          recovered.status === 200 && !JSON.parse(recovered.text).result?.isError && questions(current) === 1,
          'fresh proof permits an explicit new request after contention resolution' + ' — ' + recovered.text,
        );
      });

      await t.test('session churn requires fresh dispatch authority', async () => {
        const churn = await actor('churn'),
          reopened = { ...churn, session: null };
        const opened = await rpc(reopened, 'initialize', { protocolVersion: '2025-06-18' });
        reopened.session = opened.session;
        const initialized = await publishedOnce({
          actor: churn,
          ...(await gatedRequest(churn, false, () => rpc(reopened, 'notifications/initialized', {}, null))),
        });
        assert.ok(
          opened.status === 200 && initialized.status === 202,
          'one owner record publication during notifications/initialized gets a fresh full proof instead of a 409',
        );

        const churnId = ++sequence;
        const published = await publishedOnce({
          actor: churn,
          ...(await gatedQuestion(churn, false, 'one mutation after a stable fresh proof', churnId)),
        });
        assert.ok(
          published.status === 200 &&
            !JSON.parse(published.text).result?.isError &&
            questions(churn) === 1 &&
            existsSync(receipt(churn, churnId)),
          'a benign record publication before dispatch commits exactly one tool mutation after its fresh proof' +
            ' — ' +
            published.text,
        );

        const changedId = ++sequence,
          changed = await gatedQuestion(churn, false, 'must not adopt a changed participant generation', changedId);
        upsertParticipant(
          home,
          churn.task,
          participantRecord('reporter', {
            harness: 'codex',
            sessionRef: churn.ref,
            sessionId: churn.thread,
            sessionRecord: churn.record,
            nativeLaunchId: 'launch-churn-replaced',
          }),
        );
        const replaced = await publishedOnce({ actor: churn, ...changed });
        assert.ok(
          replaced.status === 409 && questions(churn) === 1 && !existsSync(receipt(churn, changedId)),
          'a changed participant generation during the proof is refused without a fresh retry or effect' +
            ' — ' +
            replaced.text,
        );
      });

      await t.test('telemetry and record updates cannot replace admission evidence', async () => {
        const telemetry = await actor('telemetry');
        const warm = await question(telemetry, 'warm cached context before telemetry');
        if (warm.status !== 200 || JSON.parse(warm.text).result?.isError)
          throw new Error('Owned telemetry fixture failed to warm its context');
        for (const patch of [
          { lastEvent: 'item/started' },
          { lastEventAt: '2026-11-10T00:00:00.000Z' },
          { rateLimits: { primary: { usedPercent: 51 } } },
        ]) {
          const id = ++sequence,
            before = questions(telemetry);
          let published = false;
          beforeBusVersion = () => {
            writeFileSync(
              telemetry.record,
              JSON.stringify({ ...JSON.parse(readFileSync(telemetry.record, 'utf8')), ...patch }),
            );
            published = true;
          };
          const sent = await question(telemetry, 'one mutation after telemetry publication', id);
          assert.ok(
            published &&
              sent.status === 200 &&
              !JSON.parse(sent.text).result?.isError &&
              questions(telemetry) === before + 1 &&
              existsSync(receipt(telemetry, id)),
            `Codex ${Object.keys(patch)[0]} publication during dispatch retains unchanged authority`,
          );

          const replay = await question(telemetry, 'one mutation after telemetry publication', id);
          assert.ok(
            replay.text === sent.text && questions(telemetry) === before + 1,
            'a telemetry-tolerant dispatch still commits and replays exactly one outcome' + ' — ' + replay.text,
          );
        }
        for (const patch of [
          {},
          { stopping: true },
          { threadId: 'another-owned-thread' },
          { launchId: 'another-owned-launch' },
          { appPid: 1 },
          { sandbox: 'full-access' },
          { unrecognizedAuthority: true },
        ]) {
          const negative = await actor(`negative-${Object.keys(patch)[0] ?? 'identical'}`);
          const warmed = await question(negative, 'warm cached context before negative publication');
          if (warmed.status !== 200 || JSON.parse(warmed.text).result?.isError)
            throw new Error('Owned negative fixture failed to warm its context');
          const id = ++sequence,
            before = questions(negative),
            original = readFileSync(negative.record);
          let published = false;
          beforeBusVersion = () => {
            writeFileSync(
              negative.record,
              JSON.stringify({
                ...JSON.parse(original),
                ...patch,
                ...(Object.keys(patch).length ? { lastEvent: `changed-${id}` } : {}),
              }),
            );
            published = true;
          };
          const refused = await question(negative, 'must not accept other record publications', id);
          await workspaceServiceStatus(host, options);
          writeFileSync(negative.record, original);
          assert.ok(
            published &&
              (refused.status !== 200 || JSON.parse(refused.text).result?.isError === true) &&
              questions(negative) === before,
            `returned dispatch fence refuses ${Object.keys(patch)[0] ?? 'byte-identical rewrite'} despite telemetry` +
              ' — ' +
              refused.text,
          );
        }
      });

      await t.test('owner claim is authorized against the current identity', async () => {
        const owner = await actor('claim', 'orchestrator');
        const claim = await rpc(owner, 'tools/call', {
          name: 'promptobus_mailbox',
          arguments: { claim: true },
          _meta: { threadId: owner.thread },
        });
        const next = await rpc(owner, 'tools/call', {
          name: 'promptobus_task',
          arguments: {},
          _meta: { threadId: owner.thread },
        });
        assert.ok(
          claim.status === 200 &&
            !JSON.parse(claim.text).result?.isError &&
            next.status === 200 &&
            !JSON.parse(next.text).result?.isError,
          'an admitted own-mailbox claim and its subsequent request retain ordinary binding behavior',
        );
      });
    } finally {
      replyGate?.release();
      replyGate = null;
      Worker.prototype.emit = emit;
      Worker.prototype.postMessage = postMessage;
      writeFileSync(release, 'fixture cleanup release');
      await abortTaskWarden(host, busyTask, options).catch(() => {});
      for (const credential of clients) await revokeServiceClient(host, credential.clientId, options).catch(() => {});
      await stopWorkspaceService(host, options).catch(() => {});
      await service;
      for (const child of holders) if (child.exitCode === null) child.stdin.end();
      await until(() => holderIdentities.every((identity) => processState(identity) === 'dead'));
      assert.ok(
        holderIdentities.every((identity) => processState(identity) === 'dead') &&
          !existsSync(paths.lock) &&
          !serviceError,
        'all fixture native holders exit and the owner lock is released' + ' — ' + serviceError?.message,
      );

      rmSync(privateHome, { recursive: true, force: true });
    }
  },
);
