import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  copyNodeExecutable,
  makeSandbox,
  makeSockDir,
  stubCommand,
  withStubPath,
  writeHostConfig,
} from './sandbox.mjs';

test('Claude admission fences prompts, tools and cleanup by native generation', async (t) => {
  const runtimeDirectory = process.argv[2];
  const runtime = runtimeDirectory
    ? pathToFileURL(`${path.resolve(runtimeDirectory)}/`)
    : new URL('../', import.meta.url);
  const { createStandaloneHost } = await import(new URL('dist/host-index.js', runtime));
  const { guardHookCommand, managedGuardHookCommand, guardHookSettings } = await import(
    new URL('dist/hooks.js', runtime)
  );
  const { shellQuote } = await import(new URL('dist/fs/shell.js', runtime));
  const { claudeDriver, readClaudeStartupSession } = await import(new URL('lib/driver-claude.js', runtime));
  const { createOwnerEnvironment, finalizeManagedServiceLaunch } = await import(
    new URL('lib/service-launch.js', runtime)
  );
  const { runWorkspaceService } = await import(new URL('lib/service.js', runtime));
  const { serviceControl } = await import(new URL('lib/service-client.js', runtime));
  const { readDiscovery, readPrivate, recordVersion, runtimeIdentity, servicePaths } = await import(
    new URL('lib/service-state.js', runtime)
  );
  const { bus, createTask, lastTurnAt, participantRecord, readWake, upsertParticipant, writeJsonAtomic } = await import(
    new URL('lib/store.js', runtime)
  );

  // Actual owned Node parent, CLI hook and service; effect markers stand for model/tool work.
  const root = realpathSync(makeSandbox('promptobus-admission-claude-'));
  const nativeExecutable = path.join(root, 'owned-native-node'),
    parentScript = path.join(root, 'native-parent.mjs');
  copyNodeExecutable(nativeExecutable);
  writeFileSync(
    parentScript,
    `import{spawn}from'node:child_process';
const active=new Set();
process.on('message',input=>{
  const hook=input.command?spawn(input.command,{cwd:input.cwd,env:input.env,shell:true,stdio:['pipe','pipe','pipe']})
    :spawn(input.nodePath,input.argv,{cwd:input.cwd,env:input.env,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';hook.stdout.on('data',b=>{stdout+=b});hook.stderr.on('data',b=>{stderr+=b});
  const closed=new Promise(resolve=>hook.once('close',code=>{active.delete(entry);process.send({id:input.id,code,stdout,stderr});resolve()}));
  const entry={hook,closed};active.add(entry);hook.stdin.end(JSON.stringify(input.event));
});
process.once('SIGTERM',async()=>{for(const entry of active)entry.hook.kill('SIGTERM');await Promise.all([...active].map(entry=>entry.closed));process.exit(0)});
process.send({ready:true});
`,
  );
  const serviceHome = path.join(makeSockDir('a2h-').dir, 'service'),
    nativeStore = path.join(root, 'native');
  const bin = path.join(root, 'bin'),
    home = path.join(root, '.promptobus');
  const defaultRegistry = path.join(root, 'sessions.json'),
    ownedRegistry = path.join(nativeStore, 'sessions.json');
  mkdirSync(nativeStore);
  mkdirSync(bin);
  stubCommand(
    bin,
    'claude',
    `import{readFileSync}from'node:fs';if(process.argv[2]==='agents')console.log(readFileSync(${JSON.stringify(defaultRegistry)},'utf8'));else process.exitCode=1;`,
  );
  writeFileSync(path.join(root, 'sessions.json'), '[]');
  const restorePath = withStubPath(bin);
  writeHostConfig(root, { tools: ['claude'] });
  const binPath = fileURLToPath(new URL('bin/promptobus.js', runtime));
  const version = JSON.parse(readFileSync(new URL('package.json', runtime))).version;
  const env = {
    ...process.env,
    PROMPTOBUS_HOME: home,
    PROMPTOBUS_SERVICE_HOME: serviceHome,
    CLAUDE_CONFIG_DIR: nativeStore,
    PROMPTOBUS_WARDEN: 'off',
  };
  for (const key of Object.keys(env))
    if (/^PROMPTOBUS_(CLIENT_|OWNER_ENV_FILE$|ROLE$|TASK$|.*_SESSION$)/.test(key)) delete env[key];
  const host = createStandaloneHost({ cwd: root, binPath, version }),
    paths = servicePaths(host, env);
  const layoutEntry = path.join(root, 'installed-layout.mjs');
  writeFileSync(
    layoutEntry,
    `import {runPromptobus} from ${JSON.stringify(new URL('lib/cli.js', runtime).href)};
import {createStandaloneHost} from ${JSON.stringify(new URL('dist/host-index.js', runtime).href)};
const host=createStandaloneHost({cwd:process.cwd(),binPath:${JSON.stringify(layoutEntry)},version:${JSON.stringify(version)}});
process.exitCode=await runPromptobus(process.argv.slice(2),{host,input:process.stdin,output:process.stdout,env:process.env});\n`,
  );
  host.guardArgv = (args) => [layoutEntry, ...args];
  const launches = [],
    children = [],
    sessions = [],
    nativeParents = [];
  let serviceError;
  const running = runWorkspaceService({
    host,
    env,
    createHost: (context) => createStandaloneHost({ cwd: context.cwd, binPath, version }),
  }).catch((error) => {
    serviceError = error;
  });
  const phase = async (fixture, event, configured = false, input = null) => {
    const command = configured ? fixture.plan.settings.hooks[event.hook_event_name]?.[0]?.hooks?.[0]?.command : null;
    if (configured && !command) return { code: 0, stdout: '', stderr: '', missing: true };
    const argv = [
      binPath,
      'guard',
      '--home',
      home,
      '--task',
      fixture.task,
      '--role',
      fixture.address,
      '--client-file',
      fixture.service.credentialFile,
      '--service-home',
      serviceHome,
    ];
    if (fixture.nativeParent) {
      const parent = fixture.nativeParent.child,
        id = randomUUID();
      return new Promise((resolve, reject) => {
        const receive = (value) => {
          if (value.id !== id) return;
          parent.off('message', receive);
          parent.off('close', gone);
          resolve(value);
        };
        const gone = (code) => {
          parent.off('message', receive);
          reject(new Error(`Owned native parent exited ${code} before hook result`));
        };
        parent.on('message', receive);
        parent.once('close', gone);
        parent.send({ id, argv, command, event, cwd: root, env: fixture.env, nodePath: process.execPath });
      });
    }
    const child = configured
      ? spawn(command, { shell: true, cwd: root, env: fixture.env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(process.execPath, argv, { cwd: root, env: fixture.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (bytes) => {
      stdout += bytes;
    });
    child.stderr.on('data', (bytes) => {
      stderr += bytes;
    });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
    children.push({ child, closed });
    const raw = input?.raw ?? JSON.stringify(event);
    if (input?.keepOpen) child.stdin.write(raw);
    else child.stdin.end(raw);
    return closed;
  };
  const blocked = (result) => {
    try {
      return JSON.parse(result.stdout).continue === false;
    } catch {
      return result.code === 2;
    }
  };
  const connect = async (fixture) => {
    const credential = readPrivate(fixture.service.credentialFile),
      url = fixture.plan.mcpConfig.mcpServers.promptobus.url;
    const headers = {
      authorization: `Bearer ${credential.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialized = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'owned-no-model', version: '1' },
        },
      }),
    });
    const body = await initialized.text();
    if (initialized.status !== 200) throw new Error(`Owned MCP initialize HTTP ${initialized.status}: ${body}`);
    const ready = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': initialized.headers.get('mcp-session-id') },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    await ready.text();
    if (ready.status !== 202) throw new Error(`Owned MCP initialized HTTP ${ready.status}`);
  };
  const fresh = async (name, ownedNative = false) => {
    const task = `${name}-t20261109-000001`,
      address = 'worker:admission',
      ref = name,
      nativeId = randomUUID();
    let nativeParent;
    if (ownedNative) {
      const child = spawn(nativeExecutable, [parentScript], {
        cwd: root,
        env,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      let stderr = '';
      child.stderr.on('data', (bytes) => {
        stderr += bytes;
      });
      const closed = new Promise((resolve) => child.once('close', resolve));
      nativeParent = { child, closed };
      nativeParents.push(nativeParent);
      await new Promise((resolve, reject) => {
        child.once('message', (value) =>
          value.ready ? resolve() : reject(new Error('Owned native parent did not become ready')),
        );
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`Owned native parent exited ${code}: ${stderr}`)));
      });
    }
    createTask(home, { id: task, title: 'Owned Claude admission fixture' });
    const plan = claudeDriver.prepare({
      ref,
      sessionId: nativeId,
      role: 'worker',
      model: 'fixture',
      prompt: 'fixture',
      cwd: root,
      mcp: { home, task, address, servers: { promptobus: { command: 'unused' } } },
      mcpConfigPath: path.join(root, `${name}.mcp.json`),
      settingsPath: path.join(root, `${name}.settings.json`),
      guardCommand: managedGuardHookCommand(host, { home, taskId: task, address }),
    });
    const finalized = await finalizeManagedServiceLaunch(host, {
      launch: plan,
      driver: claudeDriver,
      home,
      task,
      address,
      ref,
      cwd: root,
      env: { ...env, PROMPTOBUS_OWNER_ENV_FILE: createOwnerEnvironment(host, env) },
      commonEnv: env,
    });
    launches.push(finalized.service);
    const record = plan.prelaunchBinding.sessionRecord;
    mkdirSync(path.dirname(record), { recursive: true });
    writeJsonAtomic(
      record,
      {
        home,
        task,
        address,
        ref,
        launchId: finalized.service.launchId,
        sessionId: null,
        nativeCommand: {
          executable: recordVersion(ownedNative ? nativeExecutable : realpathSync(process.execPath)),
          nativeStore,
          argv: ['--bg', 'fixture'],
        },
      },
      { mode: 0o600 },
    );
    upsertParticipant(
      home,
      task,
      participantRecord(address, { harness: 'claude', mode: 'managed', sessionRef: ref, sessionRecord: record }),
    );
    sessions.push({
      name: ref,
      sessionId: nativeId,
      id: nativeId.slice(0, 8),
      pid: nativeParent?.child.pid ?? process.pid,
      status: 'idle',
    });
    writeFileSync(path.join(root, 'sessions.json'), JSON.stringify(sessions));
    await finalized.service.beforeStart(record);
    const transcript = path.join(nativeStore, `${nativeId}.jsonl`);
    return {
      plan,
      service: finalized.service,
      env: finalized.env,
      record,
      transcript,
      task,
      address,
      nativeId,
      nativeParent,
      event: {
        hook_event_name: 'SessionStart',
        source: 'startup',
        session_id: nativeId,
        cwd: root,
        transcript_path: transcript,
      },
    };
  };
  try {
    const edge = Date.now() + 5000;
    while (!readDiscovery(paths) && !serviceError && Date.now() < edge)
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (serviceError) throw serviceError;
    if (!readDiscovery(paths)) throw new Error('Owned admission fixture service did not start');
    bus(home, { cli: version });
    const immediate = await fresh('immediate');
    const immediatePrompt = {
      hook_event_name: 'UserPromptSubmit',
      session_id: immediate.nativeId,
      cwd: root,
      transcript_path: immediate.transcript,
    };
    const originalSpawnSync = cp.spawnSync;
    await t.test('SessionStart and MCP readiness must precede prompts and tools', async () => {
      writeFileSync(immediate.transcript, '{}\n', { mode: 0o600 });
      const started = await phase(immediate, immediate.event, true);
      assert.ok(
        started.code === 0 && readPrivate(immediate.service.credentialFile).nativeBinding.state === 'bound',
        'actual fresh SessionStart producer admits its exact owned native parent and store',
      );

      const setupFailed = await phase(immediate, immediatePrompt, true);
      const setupEffect = path.join(root, 'failed-mcp-model-write');
      if (!blocked(setupFailed)) writeFileSync(setupEffect, 'model work would start');
      assert.ok(
        blocked(setupFailed) && !existsSync(setupEffect),
        'admitted startup with failed MCP setup blocks before model writes',
      );

      await connect(immediate);
      const readyPrompt = await phase(immediate, immediatePrompt, true);
      assert.ok(
        readyPrompt.code === 0 && !blocked(readyPrompt),
        'native startup and initialized owned MCP connection allow the first prompt',
      );

      assert.ok(
        guardHookSettings(host).Stop[0].hooks[0].command.includes(layoutEntry),
        'persisted hook settings still use the installed layout entry',
      );

      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop']) {
        const command = immediate.plan.settings.hooks[event][0].hooks[0].command;
        assert.ok(
          command.includes(`"${binPath}"`) && !command.includes(layoutEntry),
          `owned managed ${event} uses the current bus entry instead of the installed layout` + ' — ' + command,
        );
      }
      const matchingTool = await phase(immediate, { ...immediatePrompt, hook_event_name: 'PreToolUse' }, true);
      assert.ok(
        matchingTool.code === 0 && !blocked(matchingTool),
        'configured current runtime accepts the matching credential for tool admission',
      );

      const matchingStop = await phase(immediate, { ...immediatePrompt, hook_event_name: 'Stop' }, true);
      assert.ok(
        matchingStop.code === 0 && !blocked(matchingStop),
        'configured current runtime executes Stop with its matching managed credential',
      );

      const foreignRuntime = await phase(
        {
          ...immediate,
          plan: {
            settings: {
              hooks: {
                UserPromptSubmit: [
                  {
                    hooks: [
                      {
                        command:
                          guardHookCommand(host, { home, taskId: immediate.task, address: immediate.address }) +
                          ' ' +
                          ['--client-file', immediate.service.credentialFile, '--service-home', serviceHome]
                            .map(shellQuote)
                            .join(' '),
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        immediatePrompt,
        true,
      );
      assert.ok(
        blocked(foreignRuntime) &&
          /Managed client has no native launch binding/.test(foreignRuntime.stderr + foreignRuntime.stdout),
        'installed foreign runtime still rejects the current managed credential',
      );

      const rejectInvalidInputs = async (hook) => {
        const event = { ...immediatePrompt, hook_event_name: hook };
        for (const [name, input] of [
          ['empty input', { raw: '' }],
          ['malformed JSON', { raw: '{' }],
          ['array input', { raw: '[]' }],
          ['null input', { raw: 'null' }],
          ['missing phase', { raw: '{}' }],
          ['unknown phase', { raw: JSON.stringify({ ...event, hook_event_name: 'Unknown' }) }],
          ['non-string phase', { raw: JSON.stringify({ ...event, hook_event_name: [hook] }) }],
          ['incomplete stdin timeout', { raw: '{"hook_event_name":', keepOpen: true }],
          ['complete JSON without stdin completion', { raw: JSON.stringify(event), keepOpen: true }],
        ]) {
          const beforeTurn = lastTurnAt(home, immediate.task, immediate.address);
          const result = await phase(immediate, event, true, input);
          const effect = path.join(root, `${hook}-${name.replaceAll(' ', '-')}-effect`);
          if (!blocked(result)) writeFileSync(effect, 'model/tool work would start');
          assert.ok(
            blocked(result) &&
              !existsSync(effect) &&
              lastTurnAt(home, immediate.task, immediate.address) === beforeTurn,
            `${hook} rejects ${name} before model or tool effects`,
          );
        }
      };
      // Each hook has its own stdin. Drain both before starting another admission case.
      const checks = await Promise.allSettled(['UserPromptSubmit', 'PreToolUse'].map(rejectInvalidInputs));
      for (const check of checks) if (check.status === 'rejected') throw check.reason;
    });

    const missing = await fresh('missing-start');
    const prompt = {
      hook_event_name: 'UserPromptSubmit',
      session_id: missing.nativeId,
      cwd: root,
      transcript_path: missing.transcript,
    };
    await t.test('missing start blocks model effects', async () => {
      const foreignCredential = await phase(
        {
          ...immediate,
          plan: {
            settings: {
              hooks: {
                UserPromptSubmit: [
                  {
                    hooks: [
                      {
                        command: immediate.plan.settings.hooks.UserPromptSubmit[0].hooks[0].command.replace(
                          immediate.service.credentialFile,
                          missing.service.credentialFile,
                        ),
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        immediatePrompt,
        true,
      );
      assert.ok(blocked(foreignCredential), 'configured current runtime refuses another managed task credential');

      const unstarted = await phase(missing, prompt, true);
      const modelEffect = path.join(root, 'unadmitted-model-write');
      if (!blocked(unstarted)) writeFileSync(modelEffect, 'model work would start');
      assert.ok(
        blocked(unstarted) && !existsSync(modelEffect),
        'configured first prompt blocks model writes without verified SessionStart admission',
      );
    });

    await t.test('delayed transcript defers wake until admitted', async () => {
      const delayed = await fresh('delayed-transcript');
      delayed.env = {
        ...delayed.env,
        CLAUDE_CODE_MESSAGING_SOCKET: path.join(root, 'delayed-native.sock'),
        CLAUDE_CODE_MESSAGING_TOKEN: 'owned-delayed-contact',
      };
      const early = await phase(delayed, delayed.event);
      const wakeBeforePrompt = readWake(home, delayed.task, delayed.address),
        delayedTurn = lastTurnAt(home, delayed.task, delayed.address);
      const candidateRecord = readPrivate(delayed.record);
      for (const [name, patch] of [
        ['changed launch generation', { launchId: randomUUID() }],
        ['foreign native store', { nativeStore: root }],
        ['replaced process birth', { process: { pid: process.pid, birth: 'foreign-process-birth' } }],
        [
          'changed executable revision',
          { executable: { file: realpathSync(process.execPath), version: 'foreign-revision' } },
        ],
      ]) {
        writeJsonAtomic(
          delayed.record,
          { ...candidateRecord, nativeStartupCandidate: { ...candidateRecord.nativeStartupCandidate, ...patch } },
          { mode: 0o600 },
        );
        const denied = await phase(
          delayed,
          { ...prompt, session_id: delayed.nativeId, transcript_path: delayed.transcript },
          true,
        );
        assert.ok(
          blocked(denied) && readPrivate(delayed.service.credentialFile).nativeBinding.state === 'pending',
          `deferred startup refuses ${name} before first native admission`,
        );
      }
      writeJsonAtomic(delayed.record, candidateRecord, { mode: 0o600 });
      writeFileSync(delayed.transcript, '{}\n', { mode: 0o600 });
      await connect(delayed);
      const late = await phase(
        delayed,
        { ...prompt, session_id: delayed.nativeId, transcript_path: delayed.transcript },
        true,
      );
      assert.ok(
        early.code === 0 &&
          late.code === 0 &&
          !blocked(late) &&
          readPrivate(delayed.service.credentialFile).nativeBinding.state === 'bound',
        'startup before transcript creation completes the same verified producer at the first prompt',
      );

      const deferredWake = readWake(home, delayed.task, delayed.address);
      assert.ok(
        !wakeBeforePrompt &&
          deferredWake?.session === delayed.nativeId &&
          deferredWake.socket === delayed.env.CLAUDE_CODE_MESSAGING_SOCKET &&
          deferredWake.token === delayed.env.CLAUDE_CODE_MESSAGING_TOKEN &&
          lastTurnAt(home, delayed.task, delayed.address) === delayedTurn,
        'deferred admission hands off its exact native wake contact before the first prompt completes',
      );
    });

    await t.test('unknown resume and foreign tools cannot proceed', async () => {
      const resume = await fresh('unknown-resume');
      writeFileSync(resume.transcript, '{}\n', { mode: 0o600 });
      const resumed = await phase(resume, { ...resume.event, source: 'resume' });
      const resumedPrompt = await phase(
        resume,
        { ...prompt, session_id: resume.nativeId, transcript_path: resume.transcript },
        true,
      );
      assert.ok(
        blocked(resumedPrompt) && readPrivate(resume.service.credentialFile).nativeBinding.state === 'pending',
        'unknown resume cannot become fresh admission or reach model work' + JSON.stringify({ resumed, resumedPrompt }),
      );

      const foreign = await phase(
        immediate,
        { ...prompt, hook_event_name: 'PreToolUse', session_id: randomUUID(), transcript_path: immediate.transcript },
        true,
      );
      const toolEffect = path.join(root, 'foreign-tool-write');
      if (!blocked(foreign)) writeFileSync(toolEffect, 'tool work would start');
      assert.ok(
        blocked(foreign) && !existsSync(toolEffect),
        'configured tool barrier refuses a foreign session before tool writes',
      );
    });

    await t.test('late producer cannot race native publication', async () => {
      const lateProducer = await fresh('late-producer', true);
      writeFileSync(lateProducer.transcript, '{}\n', { mode: 0o600 });

      let produced,
        producerRun,
        launched,
        launchError,
        premature = false;
      const realize = lateProducer.service.realize.bind(lateProducer.service);
      lateProducer.service.realize = async (id) => {
        if (!readPrivate(lateProducer.record).nativeAdmissionEvidence) premature = true;
        return realize(id);
      };
      cp.spawnSync = function (file, argv, ...rest) {
        if (file === nativeExecutable && argv[0] === '--bg') {
          producerRun = new Promise((resolve) => setTimeout(resolve, 100)).then(async () => {
            produced = await phase(lateProducer, lateProducer.event);
          });
          return {
            status: 0,
            stdout: `backgrounded · ${lateProducer.nativeId.slice(0, 8)} · late-producer`,
            stderr: '',
          };
        }
        return originalSpawnSync.call(this, file, argv, ...rest);
      };
      syncBuiltinESMExports();
      try {
        launched = await claudeDriver.spawn(lateProducer.plan, {
          tool: { bin: nativeExecutable, version: '2.1.295' },
          host,
          home,
          task: lateProducer.task,
          address: lateProducer.address,
          ref: 'late-producer',
          role: 'worker',
          cwd: root,
          env: lateProducer.env,
          persist() {},
          awaitOptions: { sessions: () => sessions, tries: 1 },
        });
      } catch (error) {
        launchError = error;
      } finally {
        cp.spawnSync = originalSpawnSync;
        syncBuiltinESMExports();
        await producerRun;
      }
      assert.ok(
        Boolean(launched) &&
          !launchError &&
          !premature &&
          produced?.code === 0 &&
          readPrivate(lateProducer.service.credentialFile)?.nativeBinding.state === 'bound',
        'launcher waits for the actual delayed startup producer before first realization',
      );

      assert.ok(
        ['UserPromptSubmit', 'PreToolUse'].every(
          (event) => immediate.plan.settings.hooks[event]?.[0]?.hooks?.[0]?.onFailure === 'block',
        ),
        'owned prompt and tool barriers fail closed if their command cannot run',
      );
    });

    for (const outcome of [
      'gone',
      'empty-default',
      'still-listed',
      'unreadable',
      'unavailable-source',
      'bad-initial-envelope',
      'bad-final-envelope',
      'renamed-before',
      'replaced',
      'store-replaced-before-stop',
      'store-replaced-during-stop',
      'store-replaced-during-confirmation',
    ]) {
      await t.test(`native parent cleanup: ${outcome}`, async () => {
        const replace = outcome === 'replaced',
          ref = `failed-${outcome}`;
        const failed = await fresh(ref, true),
          other = randomUUID();
        let seatStopped = false;
        failed.plan.liveSeat = {
          stopped() {
            seatStopped = true;
          },
          starting() {},
        };
        writeFileSync(failed.transcript, '{}\n', { mode: 0o600 });
        const stops = [],
          registryCalls = [],
          error = new Error('fixture first realization refused');
        const target = sessions.find((row) => row.sessionId === failed.nativeId);
        Object.assign(target, { cwd: root, state: 'working' });
        writeFileSync(defaultRegistry, JSON.stringify(sessions));
        writeFileSync(ownedRegistry, JSON.stringify(sessions));
        const retiredStore = path.join(root, `${ref}-retired-store`);
        const originalStore = statSync(nativeStore, { bigint: true });
        const replaceStore = () => {
          renameSync(nativeStore, retiredStore);
          mkdirSync(nativeStore);
          writeFileSync(ownedRegistry, '[]');
        };
        let startup,
          startupRegistry,
          failure,
          diverged = false;
        failed.service.realize = async () => {
          const { nativeCommand } = readPrivate(failed.record);
          startupRegistry = readClaudeStartupSession(
            { executable: nativeCommand.executable.file, nativeStore: nativeCommand.nativeStore },
            failed.nativeId,
            ref,
            root,
          );
          diverged = true;
          if (outcome === 'renamed-before')
            sessions.find((row) => row.sessionId === failed.nativeId).name = 'foreign-name';
          const namesake = { name: ref, sessionId: other, id: other.slice(0, 8), status: 'idle', pid: process.pid };
          sessions.unshift(namesake);
          writeFileSync(defaultRegistry, JSON.stringify(outcome === 'empty-default' ? [] : [namesake]));
          writeFileSync(
            ownedRegistry,
            outcome === 'bad-initial-envelope' ? '{"unexpected":true}' : JSON.stringify({ agents: sessions }),
          );
          if (replace)
            writeJsonAtomic(
              failed.record,
              { ...readPrivate(failed.record), launchId: 'replacement-launch' },
              { mode: 0o600 },
            );
          if (outcome === 'store-replaced-before-stop') replaceStore();
          throw error;
        };
        cp.spawnSync = function (file, argv, ...rest) {
          if (file === nativeExecutable && argv[0] === '--bg') {
            startup = phase(failed, failed.event);
            return { status: 0, stdout: `backgrounded · ${failed.nativeId.slice(0, 8)} · ${ref}`, stderr: '' };
          }
          if (
            diverged &&
            ['agents', 'stop'].includes(argv[0]) &&
            [nativeExecutable, path.join(bin, 'claude'), 'claude'].includes(file)
          )
            registryCalls.push({ file, op: argv[0], store: rest[0]?.env?.CLAUDE_CONFIG_DIR });
          const ownedSource = file === nativeExecutable && rest[0]?.env?.CLAUDE_CONFIG_DIR === nativeStore;
          if (ownedSource && argv[0] === 'agents') {
            if (diverged && outcome === 'unavailable-source') return { status: 1, stdout: '', stderr: 'unavailable' };
            if (stops.length && outcome === 'store-replaced-during-confirmation' && !existsSync(retiredStore))
              replaceStore();
            return { status: 0, stdout: readFileSync(ownedRegistry, 'utf8'), stderr: '' };
          }
          if (ownedSource && argv[0] === 'stop') {
            stops.push(argv[1]);
            if (outcome.startsWith('store-replaced-')) {
              if (outcome === 'store-replaced-during-stop') replaceStore();
              return { status: 0, stdout: 'fixture stop acknowledged without removing original session', stderr: '' };
            }
            if (argv[1] === failed.nativeId) failed.nativeParent.child.kill('SIGTERM');
            const index = sessions.findIndex((value) => value.sessionId === argv[1]);
            if (index >= 0 && outcome !== 'still-listed') sessions.splice(index, 1);
            if (outcome === 'still-listed') sessions[index].name = 'renamed-native-session';
            const response =
              outcome === 'unreadable'
                ? '{'
                : outcome === 'bad-final-envelope'
                  ? '{"agents":null}'
                  : JSON.stringify({ sessions });
            writeFileSync(ownedRegistry, response);
            return { status: 0, stdout: 'owned fixture stop acknowledged', stderr: '' };
          }
          return originalSpawnSync.call(this, file, argv, ...rest);
        };
        syncBuiltinESMExports();
        try {
          await claudeDriver.spawn(failed.plan, {
            tool: { bin: nativeExecutable, version: '2.1.295' },
            host,
            home,
            task: failed.task,
            address: failed.address,
            ref,
            role: 'worker',
            cwd: root,
            env: failed.env,
            persist() {},
            awaitOptions: { tries: 1 },
            requireLaunchMatch: true,
            requireFullSession: true,
          });
        } catch (caught) {
          failure = caught;
        } finally {
          cp.spawnSync = originalSpawnSync;
          syncBuiltinESMExports();
          await startup;
        }
        let stoppedParent = false;
        if (!replace && !outcome.startsWith('store-replaced-') && stops.length === 1) {
          let timer;
          stoppedParent = await Promise.race([
            failed.nativeParent.closed.then(() => true),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(false), 5000);
            }),
          ]);
          clearTimeout(timer);
        }
        const detail = JSON.stringify({
          error: failure?.stack,
          startup,
          startupRegistry,
          stops,
          registryCalls,
          seatStopped,
        });
        assert.ok(
          startupRegistry?.sessionId === failed.nativeId &&
            registryCalls.every(({ file, store }) => file === nativeExecutable && store === nativeStore),
          `startup sees the exact launch ID and rollback never queries the divergent default registry (${outcome})` +
            ' — ' +
            detail,
        );

        if (outcome.startsWith('store-replaced-')) {
          const current = statSync(nativeStore, { bigint: true });
          const before = outcome === 'store-replaced-before-stop';
          const { agents: retainedAgents } = JSON.parse(readFileSync(path.join(retiredStore, 'sessions.json'), 'utf8'));
          assert.ok(
            realpathSync(nativeStore) === nativeStore &&
              current.ino !== originalStore.ino &&
              JSON.parse(readFileSync(ownedRegistry, 'utf8')).length === 0 &&
              retainedAgents.some((row) => row.sessionId === failed.nativeId) &&
              JSON.stringify(stops) === JSON.stringify(before ? [] : [failed.nativeId]) &&
              failure instanceof AggregateError &&
              (before ? /no readable native registry/ : /could not confirm its owned session stopped/).test(
                failure.message,
              ) &&
              readPrivate(failed.record).sessionId === failed.nativeId &&
              !seatStopped,
            `rollback refuses a different directory at the same native store path (${outcome})` + ' — ' + detail,
          );

          renameSync(nativeStore, `${retiredStore}-replacement`);
          renameSync(retiredStore, nativeStore);
        } else if (replace || outcome === 'renamed-before') {
          assert.ok(
            failure instanceof AggregateError &&
              /changed ownership/.test(failure.message) &&
              stops.length === 0 &&
              !seatStopped,
            `failed admission preserves changed ownership and reports unresolved cleanup (${outcome})` + ' — ' + detail,
          );
        } else if (['bad-initial-envelope', 'unavailable-source'].includes(outcome)) {
          assert.ok(
            failure instanceof AggregateError &&
              /no readable native registry/.test(failure.message) &&
              !stops.length &&
              !seatStopped,
            `malformed or unavailable launch registry reports unresolved cleanup without issuing Stop (${outcome})` +
              ' — ' +
              detail,
          );
        } else {
          const targetStopped = stoppedParent && stops.length === 1 && stops[0] === failed.nativeId;
          assert.ok(
            targetStopped &&
              sessions.some((row) => row.sessionId === other) &&
              !existsSync(failed.service.credentialFile),
            `failed admission targets its own session despite the namesake (${outcome})` + ' — ' + detail,
          );

          assert.ok(
            ['gone', 'empty-default'].includes(outcome)
              ? failure === error && seatStopped
              : failure instanceof AggregateError &&
                  /could not confirm its owned session stopped/.test(failure.message) &&
                  !seatStopped,
            `rollback confirms the seat only on observed disappearance of the target (${outcome})` + ' — ' + detail,
          );
        }
      });
    }
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(children.map((value) => value.closed));
    for (const { child } of nativeParents)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(nativeParents.map((value) => value.closed));
    for (const launch of launches) if (existsSync(launch.credentialFile)) await launch.revoke();
    if (!serviceError && readDiscovery(paths)) {
      const deadline = Date.now() + 5000;
      let status = await serviceControl(paths, { operation: 'status', runtime: runtimeIdentity(host) });
      while (status.warden.observations > 0) {
        if (Date.now() >= deadline) {
          // oxlint-disable-next-line no-unsafe-finally -- Refuse to stop the service while owned observations are in flight.
          throw new Error('Owned admission observations did not drain');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        status = await serviceControl(paths, { operation: 'status', runtime: runtimeIdentity(host) });
      }
      await serviceControl(paths, { operation: 'stop', runtime: runtimeIdentity(host) });
    }
    await running;
    restorePath();
  }
  if (serviceError) throw serviceError;
});
