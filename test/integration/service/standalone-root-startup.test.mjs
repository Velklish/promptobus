import '../../home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import {
  selectedRuntime,
  root,
  nativeExecutable,
  base,
  bin,
  wrapper,
  env,
  nativeStore,
  host,
  paths,
  runtime,
  startFixture,
  busRpc,
  withStandaloneOwner,
} from '../../standalone-root-fixture.mjs';
const { approveStandaloneRootProfile } = await import(new URL('lib/standalone-root.js', selectedRuntime));
const { readStandaloneLaunch, readStandaloneProfile, standaloneProfileFile } = await import(
  new URL('lib/standalone-root-state.js', selectedRuntime)
);
const { recordNativeBinding } = await import(new URL('lib/native-admission.js', selectedRuntime));
const { acquireServiceLock, readPrivate, requireProcess, sameRecordVersion, writePrivate } = await import(
  new URL('lib/service-state.js', selectedRuntime)
);

const ownerError = await withStandaloneOwner(async (factories, children) => {
  const input = { id: 'ordinary', harness: 'claude', nativeStore, executable: nativeExecutable };
  await approveStandaloneRootProfile(host, input, env);

  // A new launch shares the store with earlier generations, even in a fresh service fixture.
  const nonce = randomUUID();
  const prior = {
    harness: input.harness,
    nativeStore,
    nativeId: randomUUID(),
    source: 'standalone',
    runtime,
    ownerKey: nonce,
    process: requireProcess(),
    nonce,
    profile: input.id,
    phase: 'bound',
  };
  const unlock = await acquireServiceLock(path.join(paths.directory, 'root-admission.lock'));
  assert.ok(unlock, 'standalone startup fixture takes the admission lock');
  try {
    await recordNativeBinding(paths, prior, { host, env });
  } finally {
    unlock();
  }

  // Six cases can spend at most half of the 240 s file watchdog waiting for setup.
  const deferredSetupMs = 20_000;
  const deferredFinishMs = 12_000;
  const missingReadyReason = 'owned pending startup did not publish its ready receipt before release';
  const deferredGuard = path.join(root, 'deferred-guard-lifetime.mjs');
  writeFileSync(
    deferredGuard,
    `import {Socket} from 'node:net';
import {writeFileSync,renameSync} from 'node:fs';
const output=process.env.PB_DEFERRED_OUTPUT, launcherPid=process.ppid;
const publish=(suffix)=>{const file=output+suffix;writeFileSync(file+'.tmp',JSON.stringify({launcherPid,guardPid:process.pid}));renameSync(file+'.tmp',file);};
const lifetime=new Socket({fd:3,readable:true,writable:false});
lifetime.once('end',()=>{publish('.guard-eof');process.exit(0);});
lifetime.unref();lifetime.resume();publish('.guard-ready');
`,
  );
  const deferredStart = async (
    mode,
    setupDeadline = performance.now() + deferredSetupMs,
    finishMs = deferredFinishMs,
  ) => {
    const deferredId = randomUUID(),
      deferredOutput = path.join(root, `deferred-start-${mode}.json`);
    const deferredTranscript = path.join(nativeStore, 'projects', `future-${mode}`, `${deferredId}.jsonl`);
    const deferredNative = `(async()=>{
const {spawn}=await import('node:child_process');
const {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,symlinkSync}=await import('node:fs');
const launchFile=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE;
const launch=JSON.parse(readFileSync(launchFile)),directory=launchFile.replace(/[^/]+$/,'');
const grant=JSON.parse(readFileSync(directory+'clients/'+launch.clientId+'.json'));
const discovery=JSON.parse(readFileSync(directory+'service.json'));
const transcript=${JSON.stringify(deferredTranscript)},nativeId=${JSON.stringify(deferredId)},output=${JSON.stringify(deferredOutput)},mode=${JSON.stringify(mode)};
const publishRaw=(destination,text)=>{const temporary=destination+'.tmp';writeFileSync(temporary,text);renameSync(temporary,destination);};
const publish=(destination,value)=>publishRaw(destination,JSON.stringify(value));
const spawnGuard=(argv,stdio)=>spawn(${JSON.stringify(process.execPath)},['--import',${JSON.stringify(deferredGuard)},...argv],
 {stdio:[...stdio,'pipe'],env:{...process.env,PB_DEFERRED_OUTPUT:output}});
if(mode==='early-close'){
 const child=spawnGuard(['-e','setTimeout(()=>{},3000)'],['ignore','ignore','ignore']);
 const deadline=Date.now()+5000;
 while(!existsSync(output+'.guard-ready')&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
 if(!existsSync(output+'.guard-ready'))throw new Error('Deferred guard stand-in did not become ready');
 publish(output+'.early',{launcherPid:process.pid,guardPid:child.pid});
 process.exit(0);
}
if(mode==='symlink'){const link=transcript.replace(/[^/]+$/,'').slice(0,-1);mkdirSync(link.replace(/[^/]+$/,''),{recursive:true});symlinkSync(${JSON.stringify(path.join(root, 'foreign-future'))},link);}
const hook=await new Promise(resolve=>{
 const child=spawnGuard([${JSON.stringify(bin)},'guard','--standalone-profile','ordinary','--service-home',process.env.PROMPTOBUS_SERVICE_HOME],['pipe','ignore','pipe']);
 let error='';child.stderr.on('data',bytes=>{error+=bytes});child.once('close',code=>resolve({code,error}));
 child.stdin.end(JSON.stringify({hook_event_name:'SessionStart',source:'startup',session_id:nativeId,transcript_path:transcript,cwd:process.cwd()}));
});
${busRpc}

const ledger=()=>JSON.parse(readFileSync(directory+'native-admission.json')).bindings;
const binding=()=>existsSync(directory+'clients/'+launch.clientId+'.json')?JSON.parse(readFileSync(directory+'clients/'+launch.clientId+'.json')).nativeBinding:null;
const result={hook,pid:process.pid,launcherPid:launch.process.pid,args:launch.nativeCommand.args,launchFile,
 absent:mode==='symlink'||(!existsSync(transcript)&&!existsSync(transcript.replace(/[^/]+$/,''))),launch:JSON.parse(readFileSync(launchFile))};
if(hook.code===0){
 const initialized=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'deferred-start',version:'1'}});
 session=initialized.session;await rpc('notifications/initialized',{},true);
 result.initialize=initialized.status;result.list=(await rpc('tools/list')).status;
 result.before=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
 result.pending=JSON.parse(readFileSync(launchFile));result.binding=binding();result.ledger=ledger().length;
 if(mode==='malformed-ready')publishRaw(output+'.ready','{');
 else if(mode==='bad-revisions')publish(output+'.ready',{...result,pending:{...result.pending,startupCandidate:{...result.pending.startupCandidate,revisions:'xx'}}});
 else publish(output+(mode==='missing-ready'?'.held':'.ready'),result);
 const deadline=Date.now()+5000;
 while(!existsSync(output+'.release')&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
 if(!existsSync(output+'.release'))throw new Error('Deferred fixture publication was not released');
 publish(output+'.released',{pid:process.pid});
 if(mode==='stalled-after-release')await new Promise(resolve=>setTimeout(resolve,3000));
 result.expiredList=(await rpc('tools/list')).status;
 result.expiredBefore=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
 mkdirSync(transcript.replace(/[^/]+$/,''),{recursive:true});writeFileSync(transcript,JSON.stringify({sessionId:nativeId})+'\\n',{mode:0o600});
 result.after=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
 result.final=JSON.parse(readFileSync(launchFile));result.finalBinding=binding();result.finalLedger=ledger();
}
publish(output,result);
})().catch(error=>{process.stderr.write(error.stack);process.exitCode=1});`;
    const deferredFactories = factories.length,
      deferredLedger = readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length;
    const deferredRun = startFixture(
      '/bin/sh',
      [wrapper, '--profile', input.id, '--service-home', base, '--', nativeExecutable],
      {},
      deferredNative,
    );
    const readyFile = deferredOutput + '.ready',
      heldFile = deferredOutput + '.held',
      releaseFile = deferredOutput + '.release';
    const readReceipt = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
    let before = null,
      held = null,
      candidate = null,
      setupFailure = null,
      launch = null,
      finishFailure = null,
      exit;
    const waitForExit = async (ms) => {
      let timer;
      try {
        return await Promise.race([
          deferredRun.closed,
          new Promise((resolve) => {
            timer = setTimeout(resolve, ms, null);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const cleanupDeferred = async () => {
      const { child } = deferredRun;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      exit ??= await waitForExit(2000);
      if (!exit) {
        finishFailure = 'owned deferred launcher did not close after cleanup';
        children.delete(child);
        child.stdin?.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
    };
    try {
      let deadline = setupDeadline;
      while (!existsSync(readyFile) && !existsSync(deferredOutput) && children.has(deferredRun.child)) {
        if (mode === 'missing-ready' && !held && (held = readReceipt(heldFile)))
          deadline = Math.min(deadline, performance.now() + 125);
        if (performance.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      try {
        before = readReceipt(readyFile);
      } catch (error) {
        setupFailure = `invalid deferred ready JSON: ${error.message}`;
      }
      const expectedRefusal = mode === 'symlink' && readReceipt(deferredOutput)?.hook.code > 0;
      if (!setupFailure && !expectedRefusal) {
        if (!existsSync(readyFile)) setupFailure = missingReadyReason;
        else {
          try {
            const pending = before?.pending;
            candidate = pending?.startupCandidate;
            const pid = deferredRun.child.pid;
            if (
              !children.has(deferredRun.child) ||
              before?.pid !== pid ||
              before.launcherPid !== pid ||
              pending?.process?.pid !== pid ||
              pending.phase !== 'pending' ||
              pending.nativeId !== null ||
              pending.profile !== input.id ||
              candidate?.sessionId !== deferredId ||
              candidate.transcript !== deferredTranscript ||
              !Number.isSafeInteger(candidate.capturedAt) ||
              !Number.isSafeInteger(pending.expiresAt) ||
              candidate.capturedAt >= pending.expiresAt ||
              !Array.isArray(candidate.revisions) ||
              candidate.revisions.length !== 2
            )
              throw new Error('pending launch identity, transcript or revision array did not match');
            const profileFile = standaloneProfileFile(paths, input.id);
            const profile = readStandaloneProfile(paths, runtime, input.id);
            if (
              !candidate.revisions.every(
                (revision, index) =>
                  revision?.file === [profileFile, profile.ownerEnvironment][index] &&
                  typeof revision.version === 'string' &&
                  sameRecordVersion(revision),
              )
            )
              throw new Error('pending launch revision entries did not match the owned files');
            const durable = readStandaloneLaunch(paths, runtime, { file: before.launchFile, nonce: pending.nonce });
            if (!isDeepStrictEqual(durable, pending)) throw new Error('ready receipt did not match the durable launch');
          } catch (error) {
            setupFailure = `invalid deferred ready receipt: ${error.message}`;
          }
        }
        if (!setupFailure)
          try {
            if (['positive', 'forged'].includes(mode)) {
              launch = readPrivate(before.launchFile);
              const expiresAt = candidate.capturedAt + (mode === 'forged' ? -1 : 1);
              writePrivate(before.launchFile, {
                ...launch,
                expiresAt,
              });
              if (readPrivate(before.launchFile).expiresAt !== expiresAt) throw new Error('expiry edit did not take');
              while (Date.now() <= candidate.capturedAt + 1) await new Promise((resolve) => setTimeout(resolve, 5));
            }
            const drifted = { 'owner-drift': candidate.revisions[1], 'profile-drift': candidate.revisions[0] }[mode];
            if (drifted) {
              writePrivate(drifted.file, readPrivate(drifted.file));
              if (sameRecordVersion(drifted)) throw new Error('revision drift did not take');
            }
            writeFileSync(releaseFile, 'publish');
          } catch (error) {
            setupFailure = `deferred startup control could not run: ${error.message}`;
          }
      }
      if (!setupFailure && existsSync(releaseFile)) {
        const deadline = performance.now() + deferredFinishMs;
        while (
          !existsSync(deferredOutput + '.released') &&
          children.has(deferredRun.child) &&
          performance.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 5));
        exit = await waitForExit(Math.min(finishMs, Math.max(0, deadline - performance.now())));
      } else if (!setupFailure) exit = await waitForExit(finishMs);
      if (!setupFailure && !exit) finishFailure = 'owned deferred launcher did not close after release';
    } finally {
      if (!exit || setupFailure) await cleanupDeferred();
      if (mode === 'forged' && launch) writePrivate(before.launchFile, launch);
    }
    const result = existsSync(deferredOutput) ? JSON.parse(readFileSync(deferredOutput)) : null;
    const released = existsSync(releaseFile),
      transcriptPublished = existsSync(deferredTranscript);
    const early = readReceipt(deferredOutput + '.early');
    const acknowledged = readReceipt(deferredOutput + '.released');
    const guardReady = readReceipt(deferredOutput + '.guard-ready');
    if (early && guardReady) {
      const deadline = performance.now() + 2000;
      while (!existsSync(deferredOutput + '.guard-eof') && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const guardEof = readReceipt(deferredOutput + '.guard-eof');
    const observation = {
      deferredId,
      deferredFactories,
      deferredLedger,
      before,
      candidate,
      exit,
      result,
      held,
      setupFailure,
      released,
      transcriptPublished,
      early,
      guardReady,
      guardEof,
      finishFailure,
      acknowledged,
    };
    const evidence = JSON.stringify(observation);
    if (setupFailure && !['missing-ready', 'malformed-ready', 'bad-revisions', 'early-close'].includes(mode))
      assert.fail(`deferred startup (${mode}): ${setupFailure} ${evidence}`);
    if (finishFailure && mode !== 'stalled-after-release')
      assert.fail(`deferred startup (${mode}): ${finishFailure} ${evidence}`);
    return { ...observation, evidence };
  };

  let invalidSetupDeadline;
  for (const [mode, reason] of [
    ['missing-ready', missingReadyReason],
    ['malformed-ready', /^invalid deferred ready JSON:/],
    ['bad-revisions', /^invalid deferred ready receipt:.*revision array/],
  ]) {
    await test(`Deferred ${mode} reaps its own launcher without release or publication`, async () => {
      const invalid = await deferredStart(mode, invalidSetupDeadline);
      if (mode === 'missing-ready') {
        assert.equal(invalid.held?.pending.startupCandidate?.sessionId, invalid.deferredId, invalid.evidence);
        assert.equal(invalid.held?.pid, invalid.exit.pid, invalid.evidence);
        assert.equal(invalid.setupFailure, reason, invalid.evidence);
      } else assert.match(invalid.setupFailure ?? '', reason, invalid.evidence);
      assert.equal(invalid.exit.signal, 'SIGKILL', invalid.evidence);
      assert.equal(invalid.result, null, invalid.evidence);
      assert.ok(!invalid.released && !invalid.transcriptPublished, invalid.evidence);
      assert.equal(factories.length, invalid.deferredFactories, invalid.evidence);
    });
    invalidSetupDeadline ??= performance.now() + deferredSetupMs;
  }

  await test(`Early launcher close reaps the original guard by EOF`, async () => {
    const earlyClose = await deferredStart('early-close', invalidSetupDeadline);
    assert.ok(
      earlyClose.exit.code === 0 &&
        earlyClose.early?.launcherPid === earlyClose.exit.pid &&
        isDeepStrictEqual(earlyClose.guardReady, earlyClose.early) &&
        earlyClose.setupFailure === missingReadyReason &&
        isDeepStrictEqual(earlyClose.guardEof, earlyClose.early) &&
        !earlyClose.released &&
        !earlyClose.transcriptPublished,
      'early deferred launcher close still stops its exact remaining owned guard' + ': ' + earlyClose.evidence,
    );
  });
  await test(`Acknowledged release still enforces the finish deadline`, async () => {
    const stalled = await deferredStart('stalled-after-release', undefined, 125);
    assert.ok(
      stalled.acknowledged?.pid === stalled.exit?.pid &&
        stalled.finishFailure === 'owned deferred launcher did not close after release' &&
        stalled.exit?.signal === 'SIGKILL' &&
        stalled.released &&
        !stalled.transcriptPublished &&
        stalled.result === null,
      'deferred launcher that stalls after acknowledging release is stopped within the fixture deadline' +
        ': ' +
        stalled.evidence,
    );
  });
  await test(`Captured Claude startup discovers until its transcript authorizes the first read`, async () => {
    const positive = await deferredStart('positive');
    assert.ok(
      positive.deferredLedger === 1 &&
        positive.before?.hook.code === 0 &&
        positive.before.absent &&
        positive.before.pid === positive.before.launcherPid &&
        positive.before.args.length === 0 &&
        positive.before.initialize === 200 &&
        positive.before.list === 200 &&
        positive.before.before.status === 403 &&
        positive.before.pending.phase === 'pending' &&
        !positive.before.pending.nativeStart &&
        positive.before.pending.nativeId === null &&
        positive.candidate?.sessionId === positive.deferredId &&
        positive.candidate.capturedAt < positive.before.launch.expiresAt &&
        positive.before.binding.state === 'pending' &&
        positive.before.ledger === positive.deferredLedger,
      'actual fresh Claude startup before transcript publication stays pending without actor or native admission' +
        ': ' +
        positive.evidence,
    );
    assert.ok(
      positive.result?.expiredList === 200 &&
        positive.result.expiredBefore.status === 403 &&
        /pending owner realization/.test(positive.result.expiredBefore.body),
      'captured startup outlives its preflight deadline only as discovery until the owned transcript exists' +
        ': ' +
        positive.evidence,
    );
    assert.ok(
      positive.exit.code === 0 &&
        positive.result?.after?.status === 200 &&
        positive.result.final.phase === 'bound' &&
        positive.result.final.nativeId === positive.deferredId &&
        positive.result.finalBinding.sessionId === positive.deferredId &&
        positive.result.final.nativeStart?.source === 'startup' &&
        positive.result.finalLedger.length === positive.deferredLedger + 1 &&
        positive.result.finalLedger.some((binding) => isDeepStrictEqual(binding, prior)) &&
        positive.result.finalLedger.some(
          (binding) => binding.nativeId === positive.deferredId && binding.nonce === positive.result.final.nonce,
        ) &&
        factories.length === positive.deferredFactories + 1,
      'first authenticated read after owned transcript publication realizes only the captured current startup' +
        ': ' +
        positive.evidence,
    );
  });
  for (const mode of ['forged', 'owner-drift', 'profile-drift']) {
    await test(`Deferred ${mode} cannot discover or realize a published transcript`, async () => {
      const { before, result, candidate, deferredId, deferredLedger, deferredFactories, evidence, exit } =
        await deferredStart(mode);
      assert.equal(exit.code, 0, evidence);
      assert.equal(before?.hook.code, 0, evidence);
      assert.deepEqual(
        [result.expiredList, result.expiredBefore.status, result.after.status],
        [401, 401, 401],
        evidence,
      );
      assert.equal(result.final.phase, 'pending');
      assert.equal(result.final.nativeId, null);
      assert.equal(result.finalLedger.length, deferredLedger);
      assert.equal(factories.length, deferredFactories);
      if (mode !== 'forged') {
        assert.equal(candidate.revisions.length, 2);
        assert.match(result.expiredBefore.body, /changed after startup capture/);
        assert.ok(!result.final.revoked);
        assert.equal(result.final.startupCandidate?.sessionId, deferredId);
      }
    });
  }

  await test(`Symlinked future transcript is revoked before waiting`, async () => {
    const symlinked = await deferredStart('symlink');
    assert.ok(
      symlinked.exit.code === 0 &&
        symlinked.result?.hook.code !== 0 &&
        !symlinked.candidate &&
        /not owned native state/.test(symlinked.result.hook.error) &&
        readPrivate(symlinked.result.launchFile).revoked === true &&
        !readPrivate(symlinked.result.launchFile).startupCandidate &&
        factories.length === symlinked.deferredFactories,
      'a symlinked future transcript component is refused at startup instead of waiting' + ': ' + symlinked.evidence,
    );
  });
});
await test('Deferred startup owner stops without service failure', () => {
  assert.ifError(ownerError);
});
