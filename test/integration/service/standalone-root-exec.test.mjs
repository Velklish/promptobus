import '../../home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { makeServiceTestDirectory } from '../../service-test-directory.mjs';
import {
  selectedRuntime,
  root,
  nativeExecutable,
  base,
  bin,
  wrapper,
  version,
  env,
  nativeStore,
  host,
  paths,
  run,
  parseFixture,
  busRpc,
  withStandaloneOwner,
} from '../../standalone-root-fixture.mjs';
const { createStandaloneHost } = await import(new URL('dist/host-index.js', selectedRuntime));
const { approveStandaloneRootProfile, standaloneRootExecPlan } = await import(
  new URL('lib/standalone-root.js', selectedRuntime)
);
const { stopWorkspaceService, serviceControl } = await import(new URL('lib/service-client.js', selectedRuntime));
const { processState, readDiscovery, readPrivate, runtimeIdentity, servicePaths, writePrivate } = await import(
  new URL('lib/service-state.js', selectedRuntime)
);
const { makeSandbox, writeHostConfig } = await import(new URL('test/sandbox.mjs', selectedRuntime));

const ownerError = await withStandaloneOwner(async (factories) => {
  await approveStandaloneRootProfile(
    host,
    { id: 'codex-exec', harness: 'codex', nativeStore, executable: nativeExecutable },
    env,
  );
  const execEntry = path.join(root, 'exec'),
    execOutput = path.join(root, 'codex-exec-result.json');
  writeFileSync(
    execEntry,
    `(async()=>{
const {spawn}=await import('node:child_process');
const {existsSync,readFileSync,writeFileSync,mkdirSync}=await import('node:fs');
const launchFile=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE,launch=JSON.parse(readFileSync(launchFile));
const directory=launchFile.replace(/[^/]+$/,''),nativeId=process.env.PB_EXEC_NATIVE_ID;
const transcript=${JSON.stringify(nativeStore)}+'/sessions/'+nativeId+'.jsonl';
mkdirSync(${JSON.stringify(nativeStore)}+'/sessions',{recursive:true});
if(!existsSync(transcript))writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:nativeId,source:process.env.PB_EXEC_SOURCE}})+'\\n',{mode:0o600});
const hook=await new Promise(resolve=>{
 const child=spawn(${JSON.stringify(process.execPath)},[${JSON.stringify(bin)},'guard','--standalone-profile','codex-exec','--service-home',process.env.PROMPTOBUS_SERVICE_HOME],{stdio:['pipe','ignore','pipe']});
 let error='';child.stderr.on('data',bytes=>{error+=bytes});child.once('close',code=>resolve({code,error}));
 child.stdin.end(JSON.stringify({hook_event_name:'SessionStart',session_id:nativeId,transcript_path:transcript,cwd:process.cwd()}));
});
const result={hook,pid:process.pid,launcherPid:launch.process.pid,args:launch.nativeCommand.args,
 launch:JSON.parse(readFileSync(launchFile)),ledger:JSON.parse(readFileSync(directory+'native-admission.json')).bindings};
if(hook.code===0){
 const grant=JSON.parse(readFileSync(directory+'clients/'+launch.clientId+'.json')),discovery=JSON.parse(readFileSync(directory+'service.json'));
${busRpc}

 const initialized=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'codex-exec-fixture',version:'1'}});
 session=initialized.session;await rpc('notifications/initialized',{},true);
 result.tool=await rpc('tools/call',{name:'promptobus_status',arguments:{},_meta:{threadId:nativeId}});
 result.binding=grant.nativeBinding;
}
writeFileSync(${JSON.stringify(execOutput)},JSON.stringify(result));
})().catch(error=>{process.stderr.write(error.stack);process.exitCode=1});`,
  );
  const execRoot = async (source, nativeId = randomUUID(), resume = false, controls = null) => {
    if (existsSync(execOutput)) unlinkSync(execOutput);
    const count = readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length,
      actorCount = factories.length;
    const args = controls ?? (resume ? ['exec', 'resume', nativeId] : ['exec', '--', 'owned frozen fixture read']);
    const exit = await run(
      '/bin/sh',
      [wrapper, '--profile', 'codex-exec', '--service-home', base, '--', nativeExecutable, ...args],
      { PB_EXEC_SOURCE: source, PB_EXEC_NATIVE_ID: nativeId },
    );
    const result = existsSync(execOutput) ? JSON.parse(readFileSync(execOutput)) : null;
    return { nativeId, count, actorCount, exit, result, evidence: JSON.stringify({ result, error: exit.err }) };
  };
  function assertFreshExec({ exit, result, nativeId, count, actorCount, evidence }, args) {
    assert.equal(exit.code, 0, evidence);
    assert.equal(result?.hook.code, 0, evidence);
    assert.equal(result.pid, exit.pid);
    assert.equal(result.launcherPid, exit.pid);
    assert.deepEqual(result.args, args);
    assert.equal(result.launch.phase, 'bound');
    assert.equal(result.launch.nativeStart.source, 'exec');
    assert.equal(result.binding.threadId, nativeId);
    assert.equal(result.tool.status, 200);
    assert.equal(result.ledger.length, count + 1);
    assert.equal(factories.length, actorCount + 1);
  }
  let freshExec;
  await test('Codex exec admits fresh SessionMeta without seeding', async () => {
    freshExec = await execRoot('exec');
    assertFreshExec(freshExec, ['exec', '--', 'owned frozen fixture read']);
  });

  for (const source of ['cli', 'vscode', 'unknown']) {
    await test(`Exec source ${source} cannot create an actor or a binding`, async () => {
      const denied = await execRoot(source);
      assert.ok(
        denied.exit.code === 0 &&
          denied.result?.hook.code !== 0 &&
          denied.result.launch.phase === 'pending' &&
          denied.result.launch.revoked &&
          denied.result.ledger.length === denied.count &&
          factories.length === denied.actorCount,
        `new exec argv refuses mismatched native source ${source} without creating an actor or binding` +
          ': ' +
          denied.evidence,
      );
    });
  }
  await test(`Explicit resume consumes the exact predecessor nonce`, async () => {
    const knownExec = await execRoot('exec', freshExec.nativeId, true);
    assert.ok(
      knownExec.exit.code === 0 &&
        knownExec.result?.hook.code === 0 &&
        knownExec.result.launch.resumeNativeId === freshExec.nativeId &&
        knownExec.result.launch.nativeStart.source === 'exec' &&
        knownExec.result.tool.status === 200 &&
        knownExec.result.ledger.length === knownExec.count &&
        knownExec.result.ledger.some(
          (binding) =>
            binding.nativeId === freshExec.nativeId &&
            binding.previousNonce === freshExec.result.launch.nonce &&
            binding.nonce === knownExec.result.launch.nonce,
        ),
      'known current-version exec-origin identity resumes through its explicit owned reservation' +
        ': ' +
        knownExec.evidence,
    );
  });
  await test(`An unknown exec identity is rejected before child startup`, async () => {
    const unknownExec = await execRoot('exec', randomUUID(), true);
    assert.ok(
      unknownExec.exit.code !== 0 &&
        unknownExec.result === null &&
        /known current-version native binding/.test(unknownExec.exit.err) &&
        readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === unknownExec.count &&
        factories.length === unknownExec.actorCount,
      'an unknown exec-origin native ID refuses explicit resume before the native child starts' +
        ': ' +
        unknownExec.evidence,
    );
  });
  await test(`Approved exec controls retain argv and authorize the exposed tool`, async () => {
    const controls = [
      'exec',
      '--strict-config',
      '--ignore-user-config',
      '--dangerously-bypass-hook-trust',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--json',
      '--model',
      'fixture-model',
      '-c',
      'model_reasoning_effort="xhigh"',
      '-c',
      `projects={${JSON.stringify(realpathSync(root))}={trust_level="trusted"}}`,
      '-c',
      `hooks.state={${JSON.stringify(`${nativeStore}/hooks.json:stop:0:0`)}={enabled=false}}`,
      '-c',
      'mcp_servers.promptobus.tools={promptobus_status={approval_mode="approve"}}',
      '-c',
      'mcp_servers.promptobus.enabled_tools=["promptobus_status"]',
      'owned frozen fixture read',
    ];
    assertFreshExec(await execRoot('exec', randomUUID(), false, controls), controls);
  });
  await test(`Unsupported exec argv fails before both dry run and live launch`, async () => {
    const unsupported = await execRoot('exec', randomUUID(), false, [
      'exec',
      '--ephemeral',
      'owned frozen fixture read',
    ]);
    assert.ok(
      unsupported.exit.code !== 0 &&
        unsupported.result === null &&
        /not a supported NEW form or resume selection/.test(unsupported.exit.err) &&
        readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === unsupported.count &&
        factories.length === unsupported.actorCount,
      'an unsupported NEW exec argv refuses in preflight before the native child starts or a grant appears' +
        ': ' +
        unsupported.evidence,
    );
    await assert.rejects(
      () =>
        standaloneRootExecPlan(
          host,
          'codex-exec',
          { file: nativeExecutable, args: ['exec', '--ephemeral', 'owned frozen fixture read'] },
          { env, dryRun: true, cwd: root },
        ),
      /not a supported NEW form or resume selection/,
    );
  });
});

await test('Codex exec owner stops without service failure', () => {
  assert.ifError(ownerError);
});

strictOwner: {
  const strictWs = realpathSync(makeSandbox('promptobus-standalone-root-'));
  const strictProject = path.join(strictWs, 'repos', 'group', 'app');
  const strictOutside = realpathSync(makeSandbox('promptobus-standalone-root-'));
  const strictStore = path.join(strictWs, 'native');
  const strictBase = makeServiceTestDirectory('pb-root-');
  mkdirSync(strictProject, { recursive: true });
  mkdirSync(strictStore, { recursive: true });
  writeHostConfig(strictWs, { tools: [] });
  const strictLink = path.join(strictWs, 'escaping-link');
  symlinkSync(strictOutside, strictLink);
  const policyStateFile = path.join(strictWs, 'strict-policy.json');
  const traceFile = path.join(strictWs, 'strict-trace.jsonl');
  const strictRunCountFile = path.join(strictWs, 'strict-run-count.txt');
  const strictNativeOut = path.join(strictWs, 'strict-exec-result.json');
  const strictCliFile = path.join(strictWs, 'strict-cli.mjs');
  const strictWrapper = path.join(strictWs, 'strict-wrapper.sh');
  const strictEnv = {
    ...env,
    PROMPTOBUS_HOME: path.join(strictWs, '.promptobus'),
    PROMPTOBUS_SERVICE_HOME: strictBase,
  };
  const writePolicyState = (state) => writeFileSync(policyStateFile, JSON.stringify(state));
  writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });

  const readTrace = () =>
    existsSync(traceFile)
      ? readFileSync(traceFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];

  writeFileSync(
    strictCliFile,
    `import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } = await import(${JSON.stringify(new URL('dist/host-index.js', selectedRuntime).href)});
const { runPromptobus } = await import(${JSON.stringify(new URL('lib/cli.js', selectedRuntime).href)});
const strictWs = ${JSON.stringify(strictWs)};
const policyStateFile = ${JSON.stringify(policyStateFile)};
const traceFile = ${JSON.stringify(traceFile)};
const strictCliFile = ${JSON.stringify(strictCliFile)};
const version = ${JSON.stringify(version)};
export const makeHost = (mode = 'normal') => {
  const baseHost = createStandaloneHost({ cwd: strictWs, binPath: strictCliFile, version });
  const strictLaunchPolicy =
    mode === 'bad-v2'
      ? { version: 2 }
      : mode === 'bad-empty'
        ? {}
        : mode === 'bad-null'
          ? null
          : {
              version: STRICT_LAUNCH_POLICY_VERSION,
              resolveHarnesses: async (req) => {
                writeFileSync(traceFile, JSON.stringify({ op: 'resolveHarnesses', ...req }) + '\\n', { flag: 'a' });
                const state = JSON.parse(readFileSync(policyStateFile, 'utf8'));
                if (state.selectionRefused) return state.selectionRefused;
                return { status: 'ready', harnesses: state.harnesses, source: 'declared', sourcePath: path.join(strictWs, 'modules.lock'), revision: 'rev-strict-owner-1' };
              },
              authorizeLaunch: async (req) => {
                writeFileSync(traceFile, JSON.stringify({ op: 'authorizeLaunch', ...req }) + '\\n', { flag: 'a' });
                return JSON.parse(readFileSync(policyStateFile, 'utf8')).decision;
              },
              prepareLaunch: async () => { throw new Error('prepareLaunch must not run for owner exec-plan'); },
            };
  return {
    ...baseHost,
    findRoot: (candidate) => {
      if (mode === 'null-root') return null;
      const resolved = realpathSync(candidate);
      const rel = path.relative(strictWs, resolved);
      return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)) ? strictWs : null;
    },
    strictLaunchPolicy,
  };
};
if(process.argv[1]===strictCliFile){
const host = makeHost();
const code = await runPromptobus(process.argv.slice(2), { host, cwd: process.cwd(), env: process.env, createHost: () => makeHost() });
if (typeof code === 'number' && code !== 0) process.exitCode = code;
}
`,
  );
  writeFileSync(
    strictWrapper,
    `#!/bin/sh
profile=$1
shift
plan=$(exec "$PB_NODE" "$PB_CLI" service exec-plan --launcher-pid "$$" --profile "$profile" --service-home "$PB_BASE" -- "$@") || exit $?
case $plan in /*) ;; *) printf '%s\\n' 'Strict owner preflight did not return an absolute exec plan' >&2; exit 1 ;; esac
. "$plan"
`,
    { mode: 0o700 },
  );
  const strictExecEntry = path.join(strictWs, 'exec');
  const strictNativeId = randomUUID();
  writeFileSync(
    strictExecEntry,
    `(async()=>{
const { spawn } = await import('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
const countFile = ${JSON.stringify(strictRunCountFile)};
const count = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
writeFileSync(countFile, String(count + 1));
const launchFile = process.env.PROMPTOBUS_ROOT_LAUNCH_FILE;
const launch = JSON.parse(readFileSync(launchFile, 'utf8'));
const directory = launchFile.replace(/[^/]+$/, '');
const runCli = (args, stdin) => new Promise((resolve) => {
  const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(strictCliFile)}, ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (bytes) => { out += bytes; });
  child.stderr.on('data', (bytes) => { err += bytes; });
  child.once('close', (code) => resolve({ code, out, err }));
  if (stdin !== undefined) child.stdin.end(stdin);
});
const pendingHeaders = await runCli(['service', 'headers', '--standalone', '--profile', 'strict-codex', '--service-home', process.env.PROMPTOBUS_SERVICE_HOME]);
writeFileSync(${JSON.stringify(policyStateFile)}, JSON.stringify({ harnesses: [], decision: { status: 'allowed' }, selectionRefused: null }));
const traceBeforeCallbacks = existsSync(${JSON.stringify(traceFile)}) ? readFileSync(${JSON.stringify(traceFile)}, 'utf8') : '';
const headersWhileDisabled = await runCli(['service', 'headers', '--standalone', '--profile', 'strict-codex', '--service-home', process.env.PROMPTOBUS_SERVICE_HOME]);
const transcript = ${JSON.stringify(strictStore)} + '/sessions/' + ${JSON.stringify(strictNativeId)} + '.jsonl';
mkdirSync(${JSON.stringify(strictStore)} + '/sessions', { recursive: true });
writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: ${JSON.stringify(strictNativeId)}, source: 'exec' } }) + '\\n', { mode: 0o600 });
const startHook = await runCli(
  ['guard', '--standalone-profile', 'strict-codex', '--service-home', process.env.PROMPTOBUS_SERVICE_HOME],
  JSON.stringify({ hook_event_name: 'SessionStart', session_id: ${JSON.stringify(strictNativeId)}, transcript_path: transcript, cwd: process.cwd() }),
);
const headersAfterBind = await runCli(['service', 'headers', '--standalone', '--profile', 'strict-codex', '--service-home', process.env.PROMPTOBUS_SERVICE_HOME]);
const traceAfterCallbacks = existsSync(${JSON.stringify(traceFile)}) ? readFileSync(${JSON.stringify(traceFile)}, 'utf8') : '';
const dryWhileDisabled = await runCli(['service', 'exec-plan', '--profile', 'strict-codex', '--service-home', process.env.PROMPTOBUS_SERVICE_HOME, '--dry-run', '--', ${JSON.stringify(nativeExecutable)}, 'exec', '--', 'blocked while disabled']);
const grant = JSON.parse(readFileSync(directory + 'clients/' + launch.clientId + '.json', 'utf8'));
const discovery = JSON.parse(readFileSync(directory + 'service.json', 'utf8'));
${busRpc}

const initialized = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'strict-owner', version: '1' } });
session = initialized.session;
await rpc('notifications/initialized', {}, true);
const tool = await rpc('tools/call', { name: 'promptobus_status', arguments: {}, _meta: { threadId: ${JSON.stringify(strictNativeId)} } });
writeFileSync(${JSON.stringify(strictNativeOut)}, JSON.stringify({
  pid: process.pid,
  launcherPid: launch.process.pid,
  argv: launch.nativeCommand.args,
  promptArg: process.argv.slice(2),
  home: process.env.PROMPTOBUS_HOME,
  pendingHeaders: pendingHeaders.code,
  headersWhileDisabled: headersWhileDisabled.code,
  startHook: startHook.code,
  headersAfterBind: headersAfterBind.code,
  callbacksUsedStrictPolicy: traceBeforeCallbacks !== traceAfterCallbacks,
  dryWhileDisabledCode: dryWhileDisabled.code,
  dryWhileDisabledErr: dryWhileDisabled.err,
  toolStatus: tool.status,
  finalLaunch: JSON.parse(readFileSync(launchFile, 'utf8')),
}));
})().catch((error) => { process.stderr.write(error.stack); process.exitCode = 1; });
`,
  );
  await test('Strict launcher and native entry parse before use', () => {
    parseFixture(strictCliFile);
    parseFixture(strictExecEntry);
    parseFixture(strictWrapper, true);
  });
  const { makeHost } = await import(pathToFileURL(strictCliFile));
  const strictHost = makeHost();
  const strictPaths = servicePaths(strictHost, strictEnv);
  const strictRuntime = runtimeIdentity(strictHost);
  const strictCommand = { file: nativeExecutable, args: ['exec', '--', 'owned strict exec'] };
  const dryPlan = (prompt, { cwd = strictWs, env = strictEnv } = {}) =>
    run(
      process.execPath,
      [
        strictCliFile,
        'service',
        'exec-plan',
        '--profile',
        'strict-codex',
        '--dry-run',
        '--',
        nativeExecutable,
        'exec',
        '--',
        prompt,
      ],
      env,
      undefined,
      cwd,
    );
  const launchStrict = (prompt) =>
    run(
      '/bin/sh',
      [strictWrapper, 'strict-codex', nativeExecutable, 'exec', '--', prompt],
      { ...strictEnv, PB_NODE: process.execPath, PB_CLI: strictCliFile, PB_BASE: strictBase },
      undefined,
      strictWs,
    );

  try {
    await approveStandaloneRootProfile(
      strictHost,
      { id: 'strict-codex', harness: 'codex', nativeStore: strictStore, executable: nativeExecutable },
      strictEnv,
    );
    let retainedStrictDiscovery;
    await test('Strict owner stops the initial service before cold refusal checks', async () => {
      const initial = await stopWorkspaceService(strictHost, { env: strictEnv });
      assert.equal(initial.stopped, true);
      retainedStrictDiscovery = readFileSync(strictPaths.discovery, 'utf8');
    });
    if (retainedStrictDiscovery === undefined) break strictOwner;
    const strictStopped = () => readFileSync(strictPaths.discovery, 'utf8') === retainedStrictDiscovery;

    // Seed a dead launch record so refusals prove cleanup/revocation do not run before admission.
    const deadNonce = randomUUID();
    const deadLaunchFile = path.join(strictPaths.directory, `standalone-launch-${deadNonce}.json`);
    writePrivate(deadLaunchFile, {
      schemaVersion: 1,
      profile: 'strict-codex',
      root: strictPaths.root,
      home: strictPaths.home,
      runtime: strictRuntime,
      process: { pid: 999999, birth: 'v2:darwin:utc-c:Sun Jan 1 00:00:00 2020' },
      cwd: strictWs,
      nonce: deadNonce,
      expiresAt: Date.now() + 60_000,
      clientId: null,
      nativeId: null,
      phase: 'pending',
      revoked: false,
      plan: null,
      resumeNativeId: null,
    });
    const deadLaunchBytes = readFileSync(deadLaunchFile, 'utf8');

    function assertCold() {
      assert.ok(strictStopped(), 'service discovery changed');
      assert.deepEqual(readdirSync(strictPaths.clients), []);
      assert.ok(readFileSync(deadLaunchFile, 'utf8') === deadLaunchBytes, 'dead launch was rewritten');
      assert.ok(!existsSync(strictRunCountFile), 'unexpected native execution');
      assert.deepEqual(
        readdirSync(strictPaths.directory).filter((name) => /^exec-.*\.sh$/.test(name)),
        [],
      );
    }
    for (const hostMode of ['bad-v2', 'bad-empty', 'bad-null']) {
      await test(`Invalid strict policy ${hostMode} refuses before writes`, async () => {
        await assert.rejects(
          standaloneRootExecPlan(makeHost(hostMode), 'strict-codex', strictCommand, {
            env: strictEnv,
            dryRun: true,
            cwd: strictWs,
          }),
          /Unsupported strictLaunchPolicy version/,
        );
        assertCold();
      });
    }
    for (const [label, options] of [
      ['outside', { cwd: strictOutside }],
      ['escaping symlink', { cwd: strictLink }],
      ['no root', { hostMode: 'null-root' }],
    ]) {
      await test(`Strict owner rejects ${label} before policy lookup`, async () => {
        writeFileSync(traceFile, '');
        if (options.cwd === strictLink) {
          const result = await dryPlan(label, options);
          assert.notEqual(result.code, 0);
          assert.match(result.err, /checkout-mismatch/);
        } else
          await assert.rejects(
            standaloneRootExecPlan(makeHost(options.hostMode), 'strict-codex', strictCommand, {
              env: strictEnv,
              dryRun: true,
              cwd: options.cwd ?? strictWs,
            }),
            /checkout-mismatch/,
          );
        assert.deepEqual(readTrace(), []);
        assertCold();
      });
    }
    await test('PROMPTOBUS_HOME cannot switch strict owner policy off', async () => {
      writePolicyState({ harnesses: [], decision: { status: 'allowed' }, selectionRefused: null });
      const res = await dryPlan('bypass', {
        env: { ...strictEnv, PROMPTOBUS_HOME: path.join(strictOutside, '.promptobus') },
      });
      assert.notEqual(res.code, 0);
      assert.match(res.err, /harness-disabled/);
      assertCold();
    });

    // Control: standalone host without strictLaunchPolicy still runs even with workspace tools: [].
    await test(`Plain standalone dry run ignores workspace tool selection`, async () => {
      const plainHost = createStandaloneHost({ cwd: strictWs, binPath: strictCliFile, version });
      const plainPreview = await standaloneRootExecPlan(plainHost, 'strict-codex', strictCommand, {
        env: strictEnv,
        dryRun: true,
        cwd: strictWs,
      });
      assert.ok(
        plainPreview.mode === 'standalone' && plainPreview.nativeAuthorization === 'notRun',
        'standalone host without strictLaunchPolicy preserves existing dry-run behavior',
      );
    });

    // Nested project inside workspace passes strict owner dry-run with physical project cwd.
    await test(`Nested dry run passes physical project cwd to strict owner authorization`, async () => {
      writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
      writeFileSync(traceFile, '');
      const nestedDry = await dryPlan('nested', { cwd: strictProject });

      const nestedTrace = readTrace();
      assert.ok(
        nestedDry.code === 0 &&
          JSON.parse(nestedDry.out).nativeAuthorization === 'notRun' &&
          nestedTrace.length === 2 &&
          nestedTrace[0].op === 'resolveHarnesses' &&
          nestedTrace[0].kind === 'owner' &&
          nestedTrace[0].cwd === strictProject &&
          nestedTrace[1].op === 'authorizeLaunch' &&
          nestedTrace[1].phase === 'final' &&
          nestedTrace[1].target.kind === 'owner' &&
          nestedTrace[1].target.cwd === strictProject &&
          nestedTrace[1].target.harness === 'codex' &&
          nestedTrace[1].target.profileId === 'strict-codex' &&
          strictStopped() &&
          readdirSync(strictPaths.clients).length === 0,
        'strict owner dry-run inside workspace project passes physical cwd without starting service' +
          ': ' +
          JSON.stringify({ nestedDry, nestedTrace }),
      );
    });

    // Refusals after profile approval (disabled harness, switched harness, selection-refused, authorizeLaunch refused) block before service, cleanup, grants, and exec.
    const refusalCases = [
      {
        label: 'disabled codex (tools: [])',
        state: { harnesses: [], decision: { status: 'allowed' }, selectionRefused: null },
        pattern: /harness-disabled/,
      },
      {
        label: 'only claude enabled',
        state: { harnesses: ['claude'], decision: { status: 'allowed' }, selectionRefused: null },
        pattern: /harness-disabled/,
      },
      {
        label: 'resolveHarnesses refused',
        state: {
          harnesses: ['codex'],
          decision: { status: 'allowed' },
          selectionRefused: { status: 'refused', code: 'selection-required', detail: 'choose harness' },
        },
        pattern: /selection-required/,
      },
      {
        label: 'authorizeLaunch final refused',
        state: {
          harnesses: ['codex'],
          decision: { status: 'refused', code: 'context-mismatch', detail: 'owner receipt changed' },
          selectionRefused: null,
        },
        pattern: /context-mismatch/,
      },
    ];
    for (const c of refusalCases) {
      await test(`Strict owner denies ${c.label} on preview and exec before side effects`, async () => {
        writePolicyState(c.state);
        writeFileSync(traceFile, '');
        for (const dryRun of [true, false]) {
          if (c.state.harnesses.length === 0) {
            const result = await (dryRun ? dryPlan : launchStrict)('denied');
            assert.notEqual(result.code, 0);
            assert.match(result.err, c.pattern);
          } else {
            await assert.rejects(
              standaloneRootExecPlan(strictHost, 'strict-codex', strictCommand, {
                env: strictEnv,
                dryRun,
                cwd: strictWs,
              }),
              c.pattern,
              `${c.label}, dryRun=${dryRun}`,
            );
          }
          assertCold();
        }
      });
    }

    // Allowed strict owner launch executes exact command once, keeps headers/SessionStart working after harness is disabled mid-session.
    await test(`Strict owner executes once with launcher PID and keeps the bound grant after policy change`, async () => {
      writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
      writeFileSync(traceFile, '');
      const strictLive = await launchStrict('owned strict exec');

      const liveReceipt = existsSync(strictNativeOut) ? JSON.parse(readFileSync(strictNativeOut, 'utf8')) : null;
      const liveTrace = readTrace();
      assert.ok(
        strictLive.code === 0 &&
          liveReceipt?.pid === strictLive.pid &&
          liveReceipt?.launcherPid === strictLive.pid &&
          Number(readFileSync(strictRunCountFile, 'utf8')) === 1 &&
          JSON.stringify(liveReceipt?.argv) === JSON.stringify(['exec', '--', 'owned strict exec']) &&
          JSON.stringify(liveReceipt?.promptArg) === JSON.stringify(['--', 'owned strict exec']) &&
          liveTrace[0]?.op === 'resolveHarnesses' &&
          liveTrace[0]?.cwd === strictWs &&
          liveTrace[1]?.op === 'authorizeLaunch' &&
          liveTrace[1]?.phase === 'final' &&
          liveTrace[1]?.target?.profileId === 'strict-codex',
        'strict owner launch executes exact approved command once and retains launcher PID' +
          ': ' +
          JSON.stringify({ strictLive, liveReceipt, liveTrace }),
      );
      assert.ok(
        liveReceipt?.pendingHeaders === 0 &&
          liveReceipt?.headersWhileDisabled === 0 &&
          liveReceipt?.startHook === 0 &&
          liveReceipt?.headersAfterBind === 0 &&
          liveReceipt?.callbacksUsedStrictPolicy === false &&
          liveReceipt?.toolStatus === 200 &&
          liveReceipt?.finalLaunch?.phase === 'bound' &&
          liveReceipt?.finalLaunch?.nativeId === strictNativeId &&
          liveReceipt?.dryWhileDisabledCode !== 0 &&
          /harness-disabled/.test(liveReceipt?.dryWhileDisabledErr ?? ''),
        'already-launched strict owner keeps headers, SessionStart, and bound MCP tools even after harness is disabled' +
          ': ' +
          JSON.stringify(liveReceipt),
      );
    });

    // Tampered executable refuses before service or exec even with policy allowed.
    await test(`An allowed policy cannot authorize a changed executable`, async () => {
      writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
      chmodSync(nativeExecutable, 0o755);
      const tamperedExec = await dryPlan('tampered');

      chmodSync(nativeExecutable, 0o700);
      assert.ok(
        tamperedExec.code !== 0 && /executable changed/.test(tamperedExec.err),
        'strict owner refuses changed native executable before service or exec' + ': ' + tamperedExec.err,
      );
    });
  } finally {
    chmodSync(nativeExecutable, 0o700);
    for (const name of existsSync(strictPaths.clients) ? readdirSync(strictPaths.clients) : []) {
      if (/^[a-f0-9-]{36}\.json$/.test(name)) {
        await serviceControl(strictPaths, {
          operation: 'revoke',
          clientId: name.slice(0, -5),
          runtime: strictRuntime,
        }).catch(() => {});
      }
    }
    try {
      await test('Strict owner shutdown confirms the original service process exited', async () => {
        const owner = readDiscovery(strictPaths)?.process;
        await stopWorkspaceService(strictHost, { env: strictEnv });
        const state = owner ? processState(owner) : 'missing discovery';
        assert.equal(state, 'dead', JSON.stringify({ owner, state }));
      });
    } finally {
      rmSync(strictBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      rmSync(strictWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      rmSync(strictOutside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}
