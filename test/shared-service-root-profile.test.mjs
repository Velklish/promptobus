import './home.mjs';
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { registerServiceClient, revokeServiceClient, serviceControl } from '../lib/service-client.js';
import {
  approveCodexRootProfile,
  authorizeCodexRootStart,
  codexRootExecPlan,
  codexRootHeaders,
} from '../lib/root-launch.js';
import { createRootAdmission } from '../lib/root-admission.js';
import { createOwnerEnvironment } from '../lib/service-launch.js';
import { actorIdentityVariables } from '../lib/drivers.js';
import { planHookInstall } from '../lib/integration.js';
import {
  acquireServiceLock,
  processStateAsync,
  requireProcess,
  readDiscovery,
  readPrivate,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

function observeStatus(t, onStatus) {
  const request = http.request;
  t.after(() => {
    http.request = request;
    syncBuiltinESMExports();
  });
  http.request = function (...args) {
    const call = request.apply(this, args),
      end = call.end;
    call.end = function (body, ...rest) {
      if (typeof body === 'string' && JSON.parse(body).operation === 'status') onStatus();
      return end.call(this, body, ...rest);
    };
    return call;
  };
  syncBuiltinESMExports();
}

function modelAppAncestry(t) {
  const spawnSync0 = childProcess.spawnSync;
  // Only the app-server ancestry query is modeled; birth and service observations stay real.
  const ancestry = new Map([
    [process.ppid, `${process.pid} /fixture/bridge /fixture/bridge\n`],
    [process.pid, `${process.ppid} /fixture/codex /fixture/codex app-server\n`],
  ]);
  childProcess.spawnSync = function (command, args, ...rest) {
    for (const [pid, stdout] of ancestry) {
      const query = ['-p', String(pid), '-o', 'ppid=', '-o', 'comm=', '-o', 'args='];
      if (command === 'ps' && JSON.stringify(args) === JSON.stringify(query)) return { status: 0, stdout, stderr: '' };
    }
    return spawnSync0.call(this, command, args, ...rest);
  };
  syncBuiltinESMExports();

  t.after(() => {
    childProcess.spawnSync = spawnSync0;
    syncBuiltinESMExports();
  });
}

function writeMeta(transcript, id, source) {
  writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id, source } }) + '\n', { mode: 0o600 });
}

async function rejectExecTranscript(t, hook, evidence, attempt) {
  const { transcript, nativeId, credential } = hook;
  const original = readFileSync(transcript);
  t.after(() => writeFileSync(transcript, original));
  const saved = evidence.map((file) => [file, readFileSync(file)]);
  writeMeta(transcript, nativeId, 'exec');
  await assert.rejects(async () => attempt(), /BB root requires a cli or vscode/);
  for (const [file, bytes] of saved)
    assert.ok(readFileSync(file).equals(bytes), `changed retained proof: ${path.basename(file)}`);
  assert.equal(readPrivate(credential.credentialFile).nativeBinding.state, 'pending');
}

async function pendingStatus(paths, { credential, nativeId }) {
  const pending = await fetch(readDiscovery(paths).url + 'mcp/bus', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${credential.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'codex-thread-id': nativeId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'promptobus_status', arguments: {} },
    }),
  });

  const body = await pending.text();
  assert.equal(pending.status, 403, `pending HTTP status: ${body.replaceAll(credential.token, '[redacted]')}`);
}

function startOwner(root, binPath, env, paths, host) {
  let failure;
  let stopped = false;
  const owner = spawn(process.execPath, [binPath, 'service', 'run'], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let ownerError = '';
  owner.stderr.on('data', (bytes) => {
    ownerError += bytes;
  });
  owner.once('error', (error) => {
    failure = error;
  });
  const running = new Promise((resolve) => owner.once('close', (code, signal) => resolve({ code, signal })));

  async function close() {
    if (!stopped && owner.exitCode === null && owner.signalCode === null) {
      if (readDiscovery(paths)?.process.pid === owner.pid)
        await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) });
      else owner.kill('SIGTERM');
    }
    await running;
    if (stopped && readDiscovery(paths)) {
      const cleanup = spawn(process.execPath, [binPath, 'service', 'stop', '--json'], {
        cwd: root,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      cleanup.stderr.on('data', (chunk) => {
        err += chunk;
      });
      const code = await new Promise((resolve) => cleanup.once('close', resolve));
      if (code !== 0) {
        throw new Error(`Owned root fixture cleanup failed (${code}): ${err}`);
      }
    }

    if (failure) throw failure;
  }
  async function ready() {
    const deadline = Date.now() + 5000;
    while (
      readDiscovery(paths)?.process.pid !== owner.pid &&
      !failure &&
      owner.exitCode === null &&
      owner.signalCode === null &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (failure) throw failure;
    const initialOwner = readDiscovery(paths);
    if (initialOwner?.process.pid !== owner.pid)
      throw new Error(`Root profile fixture service did not become ready: ${ownerError}`);

    return initialOwner;
  }
  async function stop(initialOwner) {
    await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) });
    const exited = await running;
    stopped = true;
    assert.ok(
      exited.code === 0 && exited.signal === null && (await processStateAsync(initialOwner.process)) === 'dead',
      'the initial owned service child positively exits before the cold handoff' + ' — ' + ownerError,
    );
  }
  return { owner, ready, stop, close };
}

function writeNativeProbe(native) {
  writeFileSync(
    native,
    `import{writeFileSync,readdirSync}from'node:fs';
writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,args:process.argv.slice(3),native:process.env.CLAUDE_CODE_SESSION_ID,
token:process.env.PROMPTOBUS_CLIENT_TOKEN,task:process.env.PROMPTOBUS_TASK,bb:process.env.BB_THREAD_ID,
owner:process.env.PROMPTOBUS_OWNER_ENV_FILE,plans:readdirSync(process.env.PROMPTOBUS_SERVICE_HOME,{recursive:true}).filter(name=>/exec-.*\\.sh$/.test(name))}));\n`,
  );
  assert.equal(
    spawnSync(process.execPath, ['--check', native]).status,
    0,
    'generated native handoff JavaScript syntax is valid before use',
  );
}

if (!['darwin', 'linux'].includes(process.platform)) {
  test('BB native root profile', { skip: 'This platform has no implemented process-birth observer' });
} else {
  describe('BB root profile pins approval, execution scope and physical owner', () => {
    const root = realpathSync(makeSandbox('promptobus-root-profile-'));
    const serviceHome = makeServiceTestDirectory('pb-root-profile-');
    let service, initialOwner, profile;
    after(async () => {
      await service?.close();
      rmSync(serviceHome, { recursive: true, force: true });
    });
    const home = path.join(root, '.promptobus'),
      nativeStore = path.join(root, 'native-store'),
      nativeOther = path.join(root, 'native-other');
    for (const directory of [nativeStore, nativeOther]) mkdirSync(directory, { recursive: true });
    const bb = path.join(root, 'bb');
    writeFileSync(bb, '#!/bin/sh\nexit 93\n', { mode: 0o700 });
    assert.equal(spawnSync('/bin/sh', ['-n', bb]).status, 0, 'generated BB launcher shell syntax is valid before use');
    const binPath = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const env = {
      ...process.env,
      BB_CLI: bb,
      PROMPTOBUS_HOME: home,
      PROMPTOBUS_SERVICE_HOME: serviceHome,
      PROMPTOBUS_SERVICE_IDLE_MS: '60000',
      PROMPTOBUS_WARDEN: 'off',
    };
    for (const key of Object.keys(env))
      if (/^PROMPTOBUS_(CLIENT_|OWNER_ENV_FILE$|ROLE$|TASK$|.*_SESSION$)/.test(key)) delete env[key];
    writeHostConfig(root, { tools: [] });
    const host = createStandaloneHost({ cwd: root, binPath, version }),
      paths = servicePaths(host, env);
    const wrapper = fileURLToPath(new URL('../bin/promptobus-root', import.meta.url));
    const launcher = path.join(root, 'launcher-link');
    symlinkSync(wrapper, launcher);
    const run = (args, extra = {}) => {
      const child = spawn('/bin/sh', [launcher, ...args], {
        cwd: root,
        env: { ...env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '',
        err = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.stderr.on('data', (chunk) => {
        err += chunk;
      });
      return new Promise((resolve) =>
        child.once('close', (code, signal) => resolve({ code, signal, out, err, pid: child.pid })),
      );
    };

    const input = { id: 'bb-native', nativeStore };
    const file = path.join(paths.directory, 'root-profile-bb-native.json');
    const stateFile = path.join(paths.directory, 'root-admission', 'state.json');
    const ledgerFile = path.join(paths.directory, 'native-admission.json');
    const clients = () => readdirSync(paths.clients).sort();
    const snapshots = () => readdirSync(paths.directory).filter((name) => name.startsWith('owner-environment-'));
    const approve = (subject) => approveCodexRootProfile(host, subject, env);
    const headers = () => codexRootHeaders(host, input.id, env);
    before(async () => {
      service = startOwner(root, binPath, env, paths, host);
      initialOwner = await service.ready();
    });

    describe('approval before any credential exists', () => {
      for (const [name, change] of [
        ['unsafe profile id', { id: '../escape' }],
        ['relative native store', { nativeStore: 'native-store' }],
      ]) {
        test(`reject ${name}`, async () => {
          await assert.rejects(async () => approve({ ...input, ...change }));
        });
      }
      for (const marker of [
        { PROMPTOBUS_ROLE: 'worker:foreign' },
        { PROMPTOBUS_CLAUDE_SESSION: '/owned/record' },
        { PROMPTOBUS_CLIENT_FILE: '/owned/client' },
      ]) {
        test(`actor marker ${Object.keys(marker)} cannot approve a profile`, async () => {
          await assert.rejects(async () => approveCodexRootProfile(host, input, { ...env, ...marker }));
          assert.ok(!existsSync(file), 'managed launch evidence cannot create a snapshot');
        });
      }
    });

    describe('approved profile and hook policy', () => {
      let result;
      before(async () => {
        result = await approve(input);
        profile = readPrivate(file);
      });
      test('approval pins the canonical root, runtime, native store and private owner snapshot', () => {
        const snapshot = readPrivate(profile.ownerEnvironment);
        assert.partialDeepStrictEqual(profile, {
          root: paths.root,
          home: paths.home,
          runtime: runtimeIdentity(host),
          nativeStore: realpathSync(nativeStore),
        });
        assert.ok(path.isAbsolute(profile.bb));
        for (const entry of [file, profile.ownerEnvironment]) assert.equal(statSync(entry).mode & 0o777, 0o600, entry);
        assert.equal(snapshot.root, paths.root);
        assert.equal(snapshot.home, paths.home);
      });

      test('HTTP and ordered hook configuration return references without a credential', () => {
        assert.ok(
          result.server.url === `${readDiscovery(paths).url}mcp/bus` &&
            result.server.http_headers_helper.includes('headers') &&
            result.server.http_headers_helper.includes('--profile') &&
            result.server.http_headers_helper.includes('bb-native') &&
            result.startHook.command.includes('--root-profile') &&
            result.startHook.command.includes('--service-home') &&
            result.execPlanCommand.includes('exec-plan') &&
            result.execPlanCommand.includes('--profile') &&
            readdirSync(paths.clients).length === 0 &&
            !JSON.stringify(result).includes('Bearer'),
          'returned HTTP and ordered hook configuration contain references and no credential',
        );
      });

      test('hook planning is read-only and binds both runtimes', async () => {
        const rootBeforePlanning = readdirSync(root, { recursive: true }).sort();
        const planned = planHookInstall(host, root, ['claude', 'codex'], { rootProfile: result });
        const codexHooks = JSON.parse(
          planned.writes.find((write) => write.rel === path.join('.codex', 'hooks.json')).text,
        ).hooks;
        const claudeHooks = JSON.parse(
          planned.writes.find((write) => write.rel === path.join('.claude', 'settings.json')).text,
        ).hooks;
        assert.ok(
          codexHooks.SessionStart.length === 1 &&
            codexHooks.SessionStart[0].hooks.length === 1 &&
            codexHooks.SessionStart[0].hooks[0].command === result.startHook.command &&
            !codexHooks.Stop[0].hooks[0].command.includes('--root-profile') &&
            !claudeHooks.SessionStart[0].hooks[0].command.includes('--root-profile'),
          'pure install planning uses one supplied ordered Codex start hook and keeps ordinary Stop',
        );

        assert.ok(!planned.writes.some((write) => write.rel === path.join('.codex', 'config.toml')));
        assert.deepEqual(readdirSync(root, { recursive: true }).sort(), rootBeforePlanning);

        await assert.rejects(
          async () => planHookInstall(host, root, ['claude'], { rootProfile: result }),
          'a Codex root descriptor cannot select another root harness',
        );
      });
      test('reapproval keeps the exact owner snapshot', async () => {
        const originalSnapshots = snapshots();
        await approve(input);
        assert.deepEqual(snapshots(), originalSnapshots);
        assert.equal(readPrivate(file).ownerEnvironment, profile.ownerEnvironment);
      });

      test('an approved profile cannot switch its account store', async () => {
        await assert.rejects(async () => approve({ ...input, nativeStore: nativeOther }));
      });

      test('headers require real app-server ancestry', async () => {
        await assert.rejects(async () => headers());
        assert.deepEqual(clients(), []);
      });

      test('Stop without a profile does not allocate a client', async () => {
        await authorizeCodexRootStart(host, 'absent-profile', { hook_event_name: 'Stop' }, env);
        assert.equal(
          readdirSync(paths.clients).length,
          0,
          'ordinary Stop does not open a root profile or native capability',
        );
      });

      test('inherited thread ID cannot authorize SessionStart', async () => {
        await assert.rejects(async () =>
          authorizeCodexRootStart(
            host,
            input.id,
            { hook_event_name: 'SessionStart' },
            { ...env, CODEX_THREAD_ID: 'inherited-native' },
          ),
        );
      });

      for (const change of [{ root: `${root}-foreign` }, { home: `${home}-foreign` }, { runtime: 'foreign-runtime' }]) {
        test(`headers refuse changed ${Object.keys(change)} before native ancestry lookup`, async (t) => {
          t.after(() => writePrivate(file, profile));
          writePrivate(file, { ...profile, ...change });
          await assert.rejects(async () => headers(), /not approved/);
        });
      }
      test('public-readable manifests refuse before credential allocation', async (t) => {
        t.after(() => chmodSync(file, 0o600));
        chmodSync(file, 0o644);
        await assert.rejects(async () => headers());
        assert.deepEqual(clients(), []);
      });
    });

    describe('profile authority across waits', () => {
      for (const exists of [true, false]) {
        test(`root scope drift with existing store: ${exists}`, async (t) => {
          const id = exists ? 'first-await-existing' : 'first-await-new',
            firstFile = path.join(paths.directory, `root-profile-${id}.json`);
          if (exists) await approveCodexRootProfile(host, { id, nativeStore }, env);
          const release = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
          if (!release) throw new Error('First-await fixture did not own the admission lock');

          let calls = 0,
            settled = false;
          const pending = approve({
            id,
            nativeStore,
            createRoot: async () => {
              calls++;
              return { id: 'thr_foreign_baseline' };
            },
          })
            .then(
              () => null,
              (error) => error,
            )
            .finally(() => {
              settled = true;
            });
          let locked = true;
          t.after(async () => {
            if (locked) release();
            await pending;
          });
          await new Promise((resolve) => setImmediate(resolve));
          assert.ok(!settled && calls === 0, 'profile approval actually waits on the held first admission lock');
          const replacement = {
            ...profile,
            id,
            ownerEnvironment: createOwnerEnvironment(host, { ...env, APPROVAL_FIXTURE: 'replacement' }),
          };
          writePrivate(firstFile, replacement);

          const changed = readFileSync(firstFile, 'utf8');
          const state = readFileSync(stateFile, 'utf8');
          const retained = snapshots().sort();
          release();
          locked = false;
          assert.match((await pending)?.message ?? '', /owner or approved profile changed/);
          assert.equal(calls, 0);
          assert.ok(readFileSync(firstFile, 'utf8') === changed, 'foreign owner snapshot was replaced');
          assert.ok(readFileSync(stateFile, 'utf8') === state, 'approval state was replaced');
          assert.deepEqual(snapshots().sort(), retained);
          assert.deepEqual(clients(), []);
        });
      }
      test('profile replacement across awaited status invalidates approval', async (t) => {
        const driftInput = { id: 'await-profile-drift', nativeStore };
        await approveCodexRootProfile(host, driftInput, env);
        const driftFile = path.join(paths.directory, 'root-profile-await-profile-drift.json');

        const { owner } = service;
        let calls = 0;
        const { promise: statusEntered, resolve: entered } = Promise.withResolvers();
        observeStatus(t, entered);
        assert.equal(await processStateAsync(initialOwner.process), 'alive');
        assert.ok(owner.kill('SIGSTOP'), 'could not pause owned service');
        let paused = true,
          pending;
        t.after(async () => {
          if (paused) owner.kill('SIGCONT');
          await pending;
        });
        pending = approve({
          ...driftInput,
          createRoot: async () => {
            calls++;
            return { id: 'thr_stale_approval' };
          },
        }).then(
          () => null,
          (error) => error,
        );
        let timer;
        const reached = await Promise.race([
          statusEntered.then(() => true),
          pending.then(() => false),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), 10000);
          }),
        ]);
        clearTimeout(timer);
        if (!reached) throw new Error('Profile drift fixture did not reach the controlled actual readiness await');
        writePrivate(driftFile, { ...readPrivate(driftFile), nativeStore: nativeOther });
        const changed = readFileSync(driftFile, 'utf8');
        assert.ok(owner.kill('SIGCONT'), 'could not resume owned service');
        paused = false;
        const error = await pending;
        assert.ok(
          /owner or approved profile changed/.test(error?.message ?? '') &&
            calls === 0 &&
            readFileSync(driftFile, 'utf8') === changed &&
            readdirSync(paths.clients).length === 0 &&
            !readPrivate(stateFile).profiles.find((value) => value.id === driftInput.id).creation,
          'profile drift during actual owner readiness await cannot become a new baseline for stale approval',
        );
      });
    });

    const native = path.join(root, 'native.mjs'),
      output = path.join(root, 'native-result.json');
    const command = { file: process.execPath, args: [native, output, 'literal $(touch NEVER)', ''] };

    describe('private launch plan', () => {
      before(() => writeNativeProbe(native));
      for (const marker of [{ PROMPTOBUS_ROLE: 'worker:foreign' }, { PROMPTOBUS_CLIENT_FILE: '/owned/client' }]) {
        test(`preflight refuses actor marker ${Object.keys(marker)}`, async () => {
          await assert.rejects(async () => codexRootExecPlan(host, input.id, command, { env: { ...env, ...marker } }));
        });
      }
      test('preflight refuses a missing approved profile', async () => {
        await assert.rejects(async () => codexRootExecPlan(host, 'missing', command, { env }));
      });

      test('preflight stages a private one-shot plan without a native capability', async (t) => {
        const staged = await codexRootExecPlan(host, input.id, command, { env });
        t.after(() => rmSync(staged, { force: true }));
        assert.ok(
          path.dirname(staged) === paths.directory &&
            (statSync(staged).mode & 0o777) === 0o600 &&
            readdirSync(paths.clients).length === 0,
          'root preflight stages a private plan and grants no native capability',
        );

        assert.ok(
          !readFileSync(staged, 'utf8').split('\n')[0].includes(staged) &&
            !readFileSync(staged, 'utf8').includes('/bin/rm -f --'),
          'private plan consumption does not expose its pathname in transient helper argv',
        );

        assert.equal(
          spawnSync('/bin/sh', ['-n', staged]).status,
          0,
          'generated one-shot plan shell syntax is valid before consumption',
        );
      });
    });

    describe('cold POSIX handoff', () => {
      let retainedDiscovery;
      before(async () => {
        await service.stop(initialOwner);
        retainedDiscovery = readFileSync(paths.discovery, 'utf8');
      });
      test('API dry-run stages nothing and leaves discovery untouched', async () => {
        const beforePreview = readdirSync(paths.directory, { recursive: true }).sort();
        const preview = await codexRootExecPlan(host, input.id, command, { env, dryRun: true });
        assert.ok(
          preview.preflight === 'notRun' &&
            preview.nativeAuthorization === 'notRun' &&
            readFileSync(paths.discovery, 'utf8') === retainedDiscovery &&
            JSON.stringify(beforePreview) === JSON.stringify(readdirSync(paths.directory, { recursive: true }).sort()),
          'a cold dry-run neither ensures the service nor stages an exec plan',
        );
      });

      test('launcher dry-run does not execute native code', async () => {
        const dry = await run([
          '--profile',
          input.id,
          '--service-home',
          serviceHome,
          '--dry-run',
          '--',
          command.file,
          ...command.args,
        ]);
        assert.ok(
          dry.code === 0 &&
            JSON.parse(dry.out).nativeAuthorization === 'notRun' &&
            !existsSync(output) &&
            readFileSync(paths.discovery, 'utf8') === retainedDiscovery,
          'the POSIX launcher dry-run prints only the pure plan without running native code' + ' — ' + dry.err,
        );
      });

      test('real launcher preserves PID and literal args while dropping inherited credentials', async () => {
        const executed = await run(
          ['--profile', input.id, '--service-home', serviceHome, '--', command.file, ...command.args],
          {
            CLAUDE_CODE_SESSION_ID: 'ancestor-native',
            PROMPTOBUS_CLIENT_TOKEN: 'ancestor-token',
            PROMPTOBUS_TASK: 'ancestor-task',
            BB_THREAD_ID: 'ancestor-bb',
          },
        );
        assert.ok(
          executed.code === 0 && executed.signal === null,
          'the POSIX launcher cold preflight hands off through a package-bin symlink' + ' — ' + executed.err,
        );

        const receipt = existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : {};
        assert.ok(
          receipt.pid === executed.pid &&
            JSON.stringify(receipt.args) === JSON.stringify(command.args.slice(2)) &&
            !existsSync(path.join(root, 'NEVER')),
          'native exec keeps the launcher PID and exact literal arguments without a Node proxy',
        );

        assert.ok(
          receipt.native === undefined &&
            receipt.token === undefined &&
            receipt.task === undefined &&
            receipt.bb === undefined &&
            receipt.owner === profile.ownerEnvironment &&
            receipt.plans?.length === 0,
          'exec removes inherited actor credentials and deletes its private plan before native execution',
        );

        assert.ok(
          readDiscovery(paths) && readdirSync(paths.clients).length === 0,
          'preflight starts one service without claiming a native binding from the shell PID',
        );
      });
    });

    async function retainHook(t, id, nativeId, appServer, nonce) {
      const profile = readPrivate(path.join(paths.directory, `root-profile-${id}.json`));
      const actorEnv = { ...env, PROMPTOBUS_OWNER_ENV_FILE: profile.ownerEnvironment };
      for (const name of [
        ...actorIdentityVariables(),
        'BB_THREAD_ID',
        'BB_ENVIRONMENT_ID',
        'BB_PROJECT_ID',
        'BB_THREAD_STORAGE',
      ])
        delete actorEnv[name];
      const credential = await registerServiceClient(
        host,
        {
          cwd: root,
          env: actorEnv,
          pollEnv: env,
          lifetime: { kind: 'process', process: appServer },
          nativeBinding: { kind: 'codex', state: 'pending' },
          bbRootNonce: nonce,
        },
        { env, pollEnv: env },
      );

      t.after(() => revokeServiceClient(host, credential.clientId, { env, pollEnv: env }));
      const transcript = path.join(nativeStore, `${nativeId}.jsonl`);
      writeMeta(transcript, nativeId, 'vscode');
      const file = path.join(
        paths.directory,
        `root-client-${createHash('sha256')
          .update(JSON.stringify([id, appServer]))
          .digest('hex')}.json`,
      );
      // This private fixture represents a previously verified hook; it is not native creation evidence.
      writePrivate(file, {
        schemaVersion: 1,
        profile: id,
        runtime: runtimeIdentity(host),
        appServer,
        nonce,
        clientId: credential.clientId,
        credentialFile: credential.credentialFile,
        nativeStart: { nativeThreadId: nativeId, transcript },
      });

      return { credential, nativeId, transcript, file };
    }
    for (const ordering of ['normal', 'early']) {
      test(`root launch ordering: ${ordering}`, async (t) => {
        const id = `created-${ordering}`,
          bbThreadId = `thr_created_${ordering}`,
          nativeId = randomUUID();
        const executionScope = { project: 'project-owned', environment: `environment-${ordering}` };
        const admission = createRootAdmission(host, { env }),
          appServer = requireProcess(),
          nonce = randomUUID();

        const subject = { id, nativeStore, executionScope };
        let calls = 0,
          hook;
        const defer = () => admission.deferRootCreation(id, hook.file, { nativeThreadId: nativeId, appServer, nonce });
        const binding = () => readPrivate(hook.credential.credentialFile).nativeBinding.state;
        async function createRoot(descriptor) {
          calls++;
          await t.test('concurrent approval observes pending creation outside the owner lock', async () => {
            const unlock = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
            assert.ok(unlock, 'create must run outside the owner lock');
            unlock();
            assert.equal(descriptor.profile, id);
            const duplicate = await approve({
              ...subject,
              createRoot: async () => {
                calls++;
                throw new Error('duplicate spawn');
              },
            });
            assert.equal(duplicate.creation.state, 'pending');
            assert.equal(calls, 1);
          });
          if (ordering === 'early') {
            hook = await retainHook(t, id, nativeId, appServer, nonce);
            await t.test('exec SessionMeta cannot replace the early hook proof', async (t) => {
              modelAppAncestry(t);
              await rejectExecTranscript(t, hook, [hook.file, stateFile], () =>
                authorizeCodexRootStart(
                  host,
                  id,
                  { hook_event_name: 'SessionStart', session_id: nativeId, transcript_path: hook.transcript },
                  env,
                ),
              );
            });
            assert.ok(await defer(), 'early retained hook must be deferred');
            assert.equal(binding(), 'pending');
            await t.test('pending creation cannot grant HTTP status', () => pendingStatus(paths, hook));
          }
          writeFileSync(
            bb,
            "#!/bin/sh\nprintf '%s\\n' '" +
              JSON.stringify({ root, home, complete: true, eligibility: 'eligible', bbThreadId }) +
              "'\n",
            { mode: 0o700 },
          );
          return { id: bbThreadId };
        }
        const created = await approve({ ...subject, createRoot });
        if (ordering === 'normal') {
          hook = await retainHook(t, id, nativeId, appServer, nonce);
          assert.ok(!(await defer()), 'post-bind hook must use the created BB thread');
          await t.test('callback-free approval cannot realize pending proof', async () => {
            const descriptor = await approve(subject);
            assert.equal(descriptor.creation, undefined);
            assert.equal(calls, 1);
            assert.equal(binding(), 'pending');
          });
          await t.test('retained proof refuses exec SessionMeta without replacing owner state', async (t) => {
            await rejectExecTranscript(t, hook, [stateFile, ledgerFile], () => approve({ ...subject, createRoot }));
            assert.equal(calls, 1);
          });
        }
        const recovered = await approve({ ...subject, createRoot });
        assert.equal(calls, 1);
        assert.equal(created.creation.bbThreadId, bbThreadId);
        assert.equal(recovered.creation.bbThreadId, bbThreadId);
        assert.equal(binding(), 'bound');
        assert.ok(
          readPrivate(ledgerFile).bindings.some(
            (entry) => entry.nativeId === nativeId && entry.ownerKey === bbThreadId && entry.nonce === nonce,
          ),
          'binding must retain the exact BB owner and nonce',
        );
      });
    }
    const scopedA = { project: 'project-A', environment: 'environment-A' };
    for (const initialScope of [scopedA, undefined]) {
      for (const phase of ['pending', 'bound', 'uncertain']) {
        const id = `scope-${initialScope ? 'scoped' : 'unscoped'}-${phase}`;
        test(`${id} rejects retargeting before any owner preflight`, async (t) => {
          let calls = 0;
          const started = Promise.withResolvers(),
            result = Promise.withResolvers();
          const scopedApproval = (options) => approve({ id, nativeStore, ...options });
          const first = scopedApproval({
            executionScope: initialScope,
            createRoot: async () => {
              calls++;
              started.resolve();
              if (phase === 'pending') return result.promise;
              if (phase === 'uncertain') throw new Error('scope fixture partial creation');
              return { id: `thr_${id}` };
            },
          }).catch((error) => error);

          await Promise.race([
            started.promise,
            first.then((value) => {
              if (value instanceof Error) throw value;
              assert.fail('first approval skipped creation');
            }),
          ]);
          if (phase !== 'pending') await first;
          let ownerPreflights = 0;
          observeStatus(t, () => ownerPreflights++);
          t.after(async () => {
            result.resolve({ id: `thr_${id}` });
            await first;
          });
          const mismatches = initialScope
            ? [undefined, { ...scopedA, project: 'project-B' }, { ...scopedA, environment: 'environment-B' }]
            : [scopedA];
          for (const executionScope of mismatches) {
            for (const callback of [false, true]) {
              const label = JSON.stringify({ executionScope: executionScope ?? 'omitted', callback });
              await t.test(`reject ${label}`, async () => {
                const stateBefore = readFileSync(stateFile, 'utf8'),
                  clientsBefore = clients();
                ownerPreflights = 0;
                const input = { executionScope };
                if (callback)
                  input.createRoot = async () => {
                    calls++;
                    return { id: 'thr_forbidden_retarget' };
                  };
                await assert.rejects(async () => scopedApproval(input), /execution scope/, label);
                assert.equal(ownerPreflights, 0, label);
                assert.equal(calls, 1, label);
                assert.ok(readFileSync(stateFile, 'utf8') === stateBefore, label);
                assert.deepEqual(clients(), clientsBefore, label);
              });
            }
          }
          const repeated = await scopedApproval({
            executionScope: initialScope,
            createRoot: async () => {
              calls++;
              throw new Error('duplicate scoped create');
            },
          });
          assert.equal(calls, 1);
          assert.equal(repeated.creation.state, phase);
        });
      }
    }
    test('execution scope is copied before awaits', async () => {
      const mutableScope = { ...scopedA },
        mutableInput = {
          id: 'scope-input-copy',
          nativeStore,
          executionScope: mutableScope,
          createRoot: async () => ({ id: 'thr_scope_input_copy' }),
        };
      const copied = approveCodexRootProfile(host, mutableInput, env);
      mutableScope.project = 'project-B';
      mutableScope.environment = 'environment-B';
      mutableInput.id = 'scope-input-foreign';
      const copiedResult = await copied;
      assert.ok(
        copiedResult.profile === 'scope-input-copy' &&
          JSON.stringify(
            readPrivate(stateFile).profiles.find((value) => value.id === 'scope-input-copy').creation.executionScope,
          ) === JSON.stringify(scopedA) &&
          !existsSync(path.join(paths.directory, 'root-profile-scope-input-foreign.json')),
        'input object mutation after the first await cannot retarget the copied execution scope',
      );
    });
    for (const executionScope of [
      null,
      {},
      { project: '', environment: 'environment-A' },
      { project: 'project-A', environment: ' environment-A' },
    ]) {
      test(`reject invalid scope ${JSON.stringify(executionScope)} before publication`, async () => {
        await assert.rejects(
          async () => approve({ id: 'invalid-scope', nativeStore, executionScope }),
          /exact project and environment/,
        );
        assert.ok(!existsSync(path.join(paths.directory, 'root-profile-invalid-scope.json')));
      });
    }
    test('uncertain creation is retained without automatically retrying the callback', async () => {
      let uncertainCalls = 0;
      const uncertainInput = {
        id: 'created-uncertain',
        nativeStore,
        createRoot: async () => {
          uncertainCalls += 1;
          throw new Error('partial creation unknown');
        },
      };

      await assert.rejects(async () => approve(uncertainInput), /partial creation unknown/);
      const uncertain = await approve(uncertainInput);
      assert.equal(uncertainCalls, 1);
      assert.equal(uncertain.creation.state, 'uncertain');
      assert.equal(uncertain.creation.bbThreadId, null);
    });

    for (const drift of ['profile', 'operation', 'execution-scope']) {
      test(`approval drift: ${drift}`, async () => {
        const id = `late-${drift}`;
        const changedFile = drift === 'profile' ? path.join(paths.directory, `root-profile-${id}.json`) : stateFile;
        let changedBytes;
        const createRoot = async () => {
          const current = readPrivate(changedFile);
          if (drift === 'profile') current.nativeStore = nativeOther;
          else if (drift === 'operation')
            current.profiles.find((value) => value.id === id).creation.revision = randomUUID();
          else
            current.profiles.find((value) => value.id === id).creation.executionScope = {
              ...scopedA,
              environment: 'environment-B',
            };
          writePrivate(changedFile, current);
          changedBytes = readFileSync(changedFile, 'utf8');
          return { id: `thr_late_${drift}` };
        };
        await assert.rejects(async () => approve({ id, nativeStore, executionScope: scopedA, createRoot }));
        assert.ok(readFileSync(changedFile, 'utf8') === changedBytes, 'late callback replaced newer evidence');
      });
    }
    const runStrictBbCli = (mode) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } from ${JSON.stringify(new URL('../dist/host-index.js', import.meta.url).href)};
import { runPromptobus } from ${JSON.stringify(new URL('../lib/cli.js', import.meta.url).href)};
const base = createStandaloneHost({ cwd: ${JSON.stringify(root)}, binPath: ${JSON.stringify(binPath)}, version: ${JSON.stringify(version)} });
const policyCallsFile = ${JSON.stringify(path.join(root, 'strict-bb-calls.txt'))};
const strictLaunchPolicy = ${JSON.stringify('__MODE__')} === 'bad-version' ? { version: 99 } : {
  version: STRICT_LAUNCH_POLICY_VERSION,
  resolveHarnesses: async () => { writeFileSync(policyCallsFile, '1', { flag: 'a' }); return { status: 'ready', harnesses: ['codex'], source: 'declared', sourcePath: path.join(${JSON.stringify(root)}, 'promptobus.json'), revision: 'rev-bb-strict-1' }; },
  authorizeLaunch: async () => { writeFileSync(policyCallsFile, '1', { flag: 'a' }); return { status: 'allowed' }; },
  prepareLaunch: async () => { writeFileSync(policyCallsFile, '1', { flag: 'a' }); throw new Error('prepareLaunch unused'); },
};
await runPromptobus(${JSON.stringify(['service', 'exec-plan', '--profile', input.id, '--dry-run', '--', command.file, ...command.args])}, { host: { ...base, strictLaunchPolicy }, cwd: ${JSON.stringify(root)}, env: process.env });
`.replace('"__MODE__"', JSON.stringify(mode)),
        ],
        { cwd: root, env, encoding: 'utf8' },
      );
    test('strict BB policy conflict occurs before authorization or launch planning', () => {
      const plans = () =>
        readdirSync(paths.directory)
          .filter((name) => /^exec-.*\.sh$/.test(name))
          .sort();
      const beforePlans = plans(),
        beforeClients = clients();
      const result = runStrictBbCli('strict');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /policy-conflict/);
      assert.ok(!existsSync(path.join(root, 'strict-bb-calls.txt')));
      assert.deepEqual(clients(), beforeClients);
      assert.deepEqual(plans(), beforePlans);
    });

    test('unsupported policy version refuses before opening a BB profile', () => {
      const badVersionRes = runStrictBbCli('bad-version');
      assert.ok(
        badVersionRes.status !== 0 && /Unsupported strictLaunchPolicy version/.test(badVersionRes.stderr),
        'service exec-plan refuses an unsupported strictLaunchPolicy version before opening a BB root profile' +
          ' — ' +
          badVersionRes.stderr,
      );
    });
  });
}
