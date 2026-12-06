import { check } from './check.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const selectedRuntime = process.argv[2]
  ? pathToFileURL(path.resolve(process.argv[2]) + '/')
  : new URL('../', import.meta.url);
const { createStandaloneHost, STRICT_LAUNCH_POLICY_VERSION } = await import(
  new URL('dist/host-index.js', selectedRuntime)
);
const { approveStandaloneRootProfile, authorizeStandaloneRootStart, standaloneRootExecPlan } = await import(
  new URL('lib/standalone-root.js', selectedRuntime)
);
const { planHookInstall } = await import(new URL('lib/integration.js', selectedRuntime));
const { runWorkspaceService, stopWorkspaceService } = {
  runWorkspaceService: (await import(new URL('lib/service.js', selectedRuntime))).runWorkspaceService,
  stopWorkspaceService: (await import(new URL('lib/service-client.js', selectedRuntime))).stopWorkspaceService,
};
const { serviceControl } = await import(new URL('lib/service-client.js', selectedRuntime));
const { readStandaloneLaunch, readStandaloneProfile, standaloneProfileFile } = await import(
  new URL('lib/standalone-root-state.js', selectedRuntime)
);
const { processState, readDiscovery, readPrivate, runtimeIdentity, sameRecordVersion, servicePaths, writePrivate } =
  await import(new URL('lib/service-state.js', selectedRuntime));
const { copyNodeExecutable, makeSandbox, writeHostConfig } = await import(new URL('test/sandbox.mjs', selectedRuntime));

const root = realpathSync(makeSandbox('promptobus-standalone-root-'));
const runnerExecutable = statSync(process.execPath);
process.stdout.write(
  `  · fixture runner executable: ${JSON.stringify({ isFile: runnerExecutable.isFile(), mode: (runnerExecutable.mode & 0o777).toString(8) })}\n`,
);
const nativeExecutable = path.join(root, 'native-node');
copyNodeExecutable(nativeExecutable);
const base = makeServiceTestDirectory('pb-root-');
const bin = fileURLToPath(new URL('bin/promptobus.js', selectedRuntime));
const wrapper = fileURLToPath(new URL('bin/promptobus-root', selectedRuntime));
const version = JSON.parse(readFileSync(new URL('package.json', selectedRuntime))).version;
const env = {
  ...process.env,
  PROMPTOBUS_HOME: path.join(root, '.promptobus'),
  PROMPTOBUS_SERVICE_HOME: base,
  PROMPTOBUS_WARDEN: 'off',
  PROMPTOBUS_SERVICE_IDLE_MS: '60000',
};
for (const key of Object.keys(env))
  if (/^(BB_|PROMPTOBUS_(CLIENT_|ROOT_|OWNER_ENV_FILE$|ROLE$|TASK$|.*_SESSION$))/.test(key)) delete env[key];
writeHostConfig(root, { tools: [] });
const nativeStore = path.join(root, 'native');
mkdirSync(nativeStore);
const host = createStandaloneHost({ cwd: root, binPath: bin, version }),
  paths = servicePaths(host, env),
  runtime = runtimeIdentity(host);
const native = path.join(root, 'synthetic-native.mjs'),
  output = path.join(root, 'result.json'),
  headerProbe = path.join(root, 'headers-state-probe.mjs');
const hookProbe = path.join(root, 'hook-observation-probe.mjs');
const headerSecurityProbe = path.join(root, 'headers-security-probe.mjs');
const actualId = randomUUID(),
  unknownId = randomUUID(),
  unknownNative = path.join(root, 'unknown-native.mjs');
const children = new Set();
const startFixture = (file, args, extra = {}, input) => {
  const child = spawn(file, args, {
    cwd: root,
    env: { ...env, ...extra },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (input !== undefined) child.stdin.end(input);
  children.add(child);
  let out = '',
    err = '';
  child.stdout.on('data', (bytes) => {
    out += bytes;
  });
  child.stderr.on('data', (bytes) => {
    err += bytes;
  });
  const closed = new Promise((resolve) =>
    child.once('close', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, pid: child.pid, out, err });
    }),
  );
  return { child, closed };
};
const run = (...args) => startFixture(...args).closed;
const refused = async (action) => {
  try {
    await action();
    return false;
  } catch {
    return true;
  }
};
let ownerError;
const factories = [];
const running = runWorkspaceService({
  host,
  env,
  createHost: async (context) => {
    factories.push(context);
    if (existsSync(path.join(root, 'hold-factory'))) {
      writeFileSync(path.join(root, 'factory-entered'), 'entered');
      while (!existsSync(path.join(root, 'release-factory'))) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return createStandaloneHost({ cwd: context.cwd, binPath: bin, version });
  },
}).catch((error) => {
  ownerError = error;
});
try {
  const deadline = Date.now() + 5000;
  while (!readDiscovery(paths) && !ownerError && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  if (ownerError) throw ownerError;
  if (!readDiscovery(paths)) throw new Error('Owned standalone fixture service did not start');
  const input = { id: 'ordinary', harness: 'claude', nativeStore, executable: nativeExecutable };
  for (const mode of [0o720, 0o702]) {
    chmodSync(nativeExecutable, mode);
    check(
      `standalone approval refuses an owned executable with mode ${mode.toString(8)}`,
      await refused(() => approveStandaloneRootProfile(host, { ...input, id: 'writable-' + mode.toString(8) }, env)),
    );
  }
  chmodSync(nativeExecutable, 0o700);
  const descriptor = await approveStandaloneRootProfile(host, input, env);
  const ownerHome = path.join(root, 'claude-owner-home'),
    actorHome = path.join(root, 'claude-actor-home');
  const defaultStore = path.join(ownerHome, '.claude'),
    customStore = path.join(root, 'claude-custom-store');
  const actorStore = path.join(actorHome, 'foreign-config');
  for (const directory of [defaultStore, customStore, actorStore]) mkdirSync(directory, { recursive: true });
  const ownerDefault = { ...env, HOME: ownerHome };
  delete ownerDefault.CLAUDE_CONFIG_DIR;
  const selectorNative = path.join(root, 'selector-native.mjs');
  writeFileSync(
    selectorNative,
    `import {readFileSync} from 'node:fs';
const launch=JSON.parse(readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE,'utf8'));
process.stdout.write(JSON.stringify({home:process.env.HOME,selector:process.env.CLAUDE_CONFIG_DIR??null,
 selectorPresent:Object.hasOwn(process.env,'CLAUDE_CONFIG_DIR'),pid:process.pid,launcherPid:launch.process.pid,
 profile:launch.profile,nativeId:launch.nativeId,phase:launch.phase}));
`,
  );
  for (const account of [
    { id: 'claude-default', nativeStore: defaultStore, owner: ownerDefault, defaultRoute: true },
    {
      id: 'claude-explicit-default',
      nativeStore: defaultStore,
      owner: { ...ownerDefault, CLAUDE_CONFIG_DIR: defaultStore },
      defaultRoute: false,
    },
    { id: 'claude-custom', nativeStore: customStore, owner: ownerDefault, defaultRoute: false },
  ]) {
    await approveStandaloneRootProfile(
      host,
      { ...input, id: account.id, nativeStore: account.nativeStore },
      account.owner,
    );
    const profileFile = path.join(paths.directory, 'root-profile-' + account.id + '.json');
    const profileBytes = readFileSync(profileFile),
      profile = JSON.parse(profileBytes);
    const snapshotBytes = readFileSync(profile.ownerEnvironment);
    const executed = await run(
      '/bin/sh',
      [wrapper, '--profile', account.id, '--service-home', base, '--', nativeExecutable, selectorNative],
      { HOME: actorHome, CLAUDE_CONFIG_DIR: actorStore },
    );
    let selected = null;
    try {
      selected = JSON.parse(executed.out);
    } catch {}
    check(
      `Claude ${account.id} exec plan preserves the approved owner account selector against actor overrides`,
      executed.code === 0 &&
        selected?.pid === executed.pid &&
        selected.launcherPid === executed.pid &&
        selected.profile === account.id &&
        selected.nativeId === null &&
        selected.phase === 'pending' &&
        (account.defaultRoute
          ? selected.home === ownerHome && !selected.selectorPresent && selected.selector === null
          : selected.home === actorHome &&
            selected.selectorPresent &&
            selected.selector === realpathSync(account.nativeStore)) &&
        readFileSync(profileFile).equals(profileBytes) &&
        readFileSync(profile.ownerEnvironment).equals(snapshotBytes) &&
        readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === 0 &&
        factories.length === 0,
      JSON.stringify({ selected, error: executed.err }),
    );
  }

  const outsideLaunch = path.join(root, 'outside-launch.json');
  writeFileSync(outsideLaunch, 'owned fixture target', { mode: 0o600 });
  const outsideBytes = readFileSync(outsideLaunch);
  check(
    'standalone hook refuses an out-of-scope reference before creating a lock',
    (await refused(() =>
      authorizeStandaloneRootStart(
        host,
        input.id,
        { hook_event_name: 'SessionStart', session_id: actualId },
        { ...env, PROMPTOBUS_ROOT_LAUNCH_FILE: outsideLaunch },
      ),
    )) &&
      !existsSync(outsideLaunch + '.lock') &&
      readFileSync(outsideLaunch).equals(outsideBytes),
  );
  const linkedLaunch = path.join(paths.directory, 'standalone-launch-' + randomUUID() + '.json');
  symlinkSync(outsideLaunch, linkedLaunch);
  check(
    'standalone hook refuses a launch leaf symlink before creating a lock',
    (await refused(() =>
      authorizeStandaloneRootStart(
        host,
        input.id,
        { hook_event_name: 'SessionStart', session_id: actualId },
        { ...env, PROMPTOBUS_ROOT_LAUNCH_FILE: linkedLaunch },
      ),
    )) &&
      !existsSync(linkedLaunch + '.lock') &&
      readFileSync(outsideLaunch).equals(outsideBytes),
  );
  rmSync(linkedLaunch);
  check(
    'standalone approval returns the harness native helper and ordered hook without credentials',
    descriptor.mode === 'standalone' &&
      descriptor.server.type === 'http' &&
      descriptor.server.headersHelper.includes('--standalone') &&
      descriptor.startHook.command.includes('--standalone-profile') &&
      !JSON.stringify(descriptor).includes('Bearer'),
  );
  const plan = planHookInstall(host, root, ['claude'], { rootProfile: descriptor });
  const hooks = JSON.parse(plan.writes.find((write) => write.rel === path.join('.claude', 'settings.json')).text).hooks;
  check(
    'standalone Claude uses exactly one ordered admission/start guard and keeps ordinary Stop',
    hooks.SessionStart.length === 1 &&
      hooks.SessionStart[0].hooks[0].command === descriptor.startHook.command &&
      !hooks.Stop[0].hooks[0].command.includes('--standalone-profile'),
  );
  check(
    'unsupported script chains refuse approval without an inferred native profile',
    await refused(() => approveStandaloneRootProfile(host, { ...input, id: 'cursor', harness: 'cursor' }, env)),
  );
  check(
    'a profile cannot switch its approved native store',
    await refused(() => approveStandaloneRootProfile(host, { ...input, nativeStore: root }, env)),
  );
  const before = readdirSync(paths.directory, { recursive: true }).sort();
  const preview = await standaloneRootExecPlan(
    host,
    input.id,
    { file: nativeExecutable, args: [native] },
    { env, dryRun: true },
  );
  check(
    'standalone dry-run does not reserve a generation or write an exec plan',
    preview.nativeAuthorization === 'notRun' &&
      JSON.stringify(before) === JSON.stringify(readdirSync(paths.directory, { recursive: true }).sort()),
  );
  check(
    'a non-parent shell cannot register another process as its launcher',
    await refused(() =>
      standaloneRootExecPlan(
        host,
        input.id,
        { file: nativeExecutable, args: [native] },
        { env, launcherPid: process.pid },
      ),
    ),
  );
  // Inject only the helper's parsed input; a malformed live grant file would also exercise the owner's independent sweep.
  writeFileSync(
    headerProbe,
    `const parse=JSON.parse,state=parse(process.env.PB_HEADER_STATE),client=process.env.PB_HEADER_CLIENT;
JSON.parse=function(source,...args){const value=parse(source,...args);return value?.schemaVersion===1&&value.id===client&&typeof value.token==='string'&&value.nativeBinding?
{...value,nativeBinding:{...value.nativeBinding,state}}:value;};\n`,
  );
  writeFileSync(
    headerSecurityProbe,
    `import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const probe=process.env.PB_HEADER_CASE,parse=JSON.parse;
JSON.parse=function(source,...args){const value=parse(source,...args);
 if(value?.schemaVersion===1&&value.nonce===process.env.PB_HEADER_NONCE){
  if(probe==='revoked')return {...value,revoked:true};
  if(probe==='expired')return {...value,expiresAt:0};
  if(probe==='foreign-runtime')return {...value,runtime:value.runtime+'-foreign'};
  if(probe==='foreign-profile')return {...value,profile:'foreign'};
  if(probe==='foreign-cwd')return {...value,cwd:'/'};
 }
 if(probe==='unknown-birth'&&value?.id===process.env.PB_HEADER_CLIENT&&value.lifetime?.process)
  return {...value,lifetime:{...value.lifetime,process:{...value.lifetime.process,birth:'unknown-fixture-birth'}}};
 return value;};
const readdir=fs.readdirSync;
if(probe==='missing')fs.readdirSync=function(file,...args){const names=readdir.call(this,file,...args);
 return file===process.env.PB_HEADER_CLIENTS?names.filter(name=>name!==process.env.PB_HEADER_CLIENT+'.json'):names;};
if(probe==='unknown-process'){
 const readFile=fs.promises.readFile;
 fs.promises.readFile=async function(file,...args){
  if(file==='/proc/'+process.ppid+'/stat')throw Object.assign(new Error('Owned native stat observation unavailable'),{code:'EACCES'});
  return readFile.call(this,file,...args);
 };
}
const spawn=cp.spawn;let changed=false;
cp.spawn=function(file,args,...rest){
 if(probe==='unknown-process'&&file==='/bin/ps')return spawn.call(this,'/usr/bin/false',[],...rest);
 const child=spawn.call(this,file,args,...rest);
 if(probe==='changed-credential'&&file==='/usr/bin/osascript'&&args.at(-1)===String(process.ppid)){
  const emit=child.emit;child.emit=function(event,...values){
   if(event==='close'&&values[0]===0&&!changed){changed=true;fs.appendFileSync(process.env.PB_HEADER_CREDENTIAL,'\\n');}
   return emit.call(this,event,...values);};
 }
 return child;};
if(probe==='changed-credential'&&process.platform==='linux'){
 const readlink=fs.promises.readlink;fs.promises.readlink=async function(file,...args){const value=await readlink.call(this,file,...args);
  if(file==='/proc/'+process.ppid+'/exe'&&!changed){changed=true;fs.appendFileSync(process.env.PB_HEADER_CREDENTIAL,'\\n');}return value;};
}
syncBuiltinESMExports();
`,
  );
  writeFileSync(
    hookProbe,
    `import fs from 'node:fs';
import cp from 'node:child_process';
import {registerHooks,syncBuiltinESMExports} from 'node:module';
const role=process.env.PB_HOOK_ROLE,launch=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE;
const observed=launch+'.observed',released=launch+'.released';
const publish=(file,value)=>{const temporary=file+'.'+process.pid;fs.writeFileSync(temporary,JSON.stringify(value));fs.renameSync(temporary,file);};
if(role==='fast'){
 const lstat=fs.lstatSync,rename=fs.renameSync;
 fs.lstatSync=function(file,...args){const entry=lstat.call(this,file,...args);
  if(file===launch+'.lock'&&entry?.isDirectory()&&fs.existsSync(observed)&&!fs.existsSync(released)){
   const owner=JSON.parse(fs.readFileSync(file+'/owner.json','utf8'));
   if(owner.pid===JSON.parse(fs.readFileSync(observed)).hookPid)publish(released,{kind:'lock-contention',ownerPid:owner.pid});
  }return entry;};
 fs.renameSync=function(from,to,...args){const value=rename.call(this,from,to,...args);
  if(to===launch){const current=JSON.parse(fs.readFileSync(launch));
   if(current.revoked&&current.identityInvalid&&!fs.existsSync(launch+'.sweep')){
    const status=cp.spawnSync(process.execPath,[process.argv[1],'service','status','--json'],{env:process.env,encoding:'utf8'});
    const directory=launch.replace(/[^/]+$/,'');
    fs.writeFileSync(launch+'.sweep',JSON.stringify({statusExit:status.status,credentialAbsent:!fs.existsSync(directory+'clients/'+current.clientId+'.json'),
     revocationMarker:fs.existsSync(directory+'standalone-revoked-'+current.clientId+'.json')}));
   }}return value;};
}
if(role==='slow'){
 globalThis.pauseOwnedHookObservation=async(identity,observe)=>{
  const image=await observe(identity);
  if(image&&identity.pid===process.ppid&&!fs.existsSync(observed)){
   const owner=JSON.parse(fs.readFileSync(launch+'.lock/owner.json','utf8'));
   if(owner.pid!==process.pid)throw new Error('First hook does not hold the generation lock');
   publish(observed,{nativePid:identity.pid,hookPid:process.pid,image});
   while(!fs.existsSync(released))await new Promise(resolve=>setTimeout(resolve,5));
  }
  return image;
 };
 registerHooks({load(url,context,nextLoad){
  const loaded=nextLoad(url,context);
  if(url!==${JSON.stringify(new URL('lib/standalone-root-state.js', selectedRuntime).href)})return loaded;
  const source=typeof loaded.source==='string'?loaded.source:Buffer.from(loaded.source).toString('utf8');
  const call='await processExecutable(launch.process)';
  if(source.split(call).length!==2)throw new Error('Standalone hook observation seam changed');
  return {...loaded,source:source.replace(call,'await globalThis.pauseOwnedHookObservation(launch.process, processExecutable)')};
 }});
}
syncBuiltinESMExports();
`,
  );
  writeFileSync(
    native,
    `import {existsSync,readFileSync,writeFileSync,readdirSync,mkdirSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {shellQuote} from ${JSON.stringify(fileURLToPath(new URL('dist/fs/shell.js', selectedRuntime)))};
import {spawn} from 'node:child_process';
import {serviceControl} from ${JSON.stringify(fileURLToPath(new URL('lib/service-client.js', selectedRuntime)))};
import {readPrivate,writePrivate} from ${JSON.stringify(fileURLToPath(new URL('lib/service-state.js', selectedRuntime)))};
const [output,bin,profile,actualId,...literal]=process.argv.slice(2);
const missingContention=literal[0]==='--missing-contention';
const launch=JSON.parse(readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE));
const directory=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE.replace(/[^/]+$/,'');
const headerEnv=Object.fromEntries(['HOME','LOGNAME','PATH','SHELL','USER','__CF_USER_TEXT_ENCODING','LANG','LC_ALL','TERM','TMPDIR','TZ']
 .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
const preHeaderLaunch=readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE,'utf8');
const preHeaderCredential=readFileSync(directory+'clients/'+launch.clientId+'.json','utf8');
const preHeaderLedger=readFileSync(directory+'native-admission.json','utf8');
const headerCommand=${JSON.stringify(descriptor.server.headersHelper)};
const cleanHeaders=(extra={},route='default')=>new Promise(resolve=>{
 const helperArgs=[bin,'service','headers','--standalone','--profile',profile,'--service-home',process.env.PROMPTOBUS_SERVICE_HOME];
 const retainedShell=headerCommand+'; header_status=$?; exit "$header_status"';
 const nested='/bin/sh -c '+shellQuote(retainedShell)+'; header_status=$?; exit "$header_status"';
 const foreignCode='import {spawn} from "node:child_process";const p=spawn("/bin/sh",["-c",'+JSON.stringify(headerCommand)+'],{stdio:"inherit"});p.once("close",code=>{process.exitCode=code??1});';
 const file=route==='direct'?${JSON.stringify(process.execPath)}:route==='foreign-parent'?process.execPath:'/bin/sh';
 const args=route==='direct'?helperArgs:route==='foreign-parent'?['--input-type=module','-e',foreignCode]:['-c',route==='shell'?retainedShell:route==='nested-shell'?nested:headerCommand];
 const child=spawn(file,args,{env:{...headerEnv,...extra},stdio:['ignore','pipe','pipe']});
 let out='',error='';child.stdout.on('data',bytes=>{out+=bytes});child.stderr.on('data',bytes=>{error+=bytes});
 child.once('close',code=>{let matches=false;try{matches=JSON.parse(out).Authorization==='Bearer '+JSON.parse(preHeaderCredential).token;}catch{}
 resolve({code,error:error.split('\\n')[0],matches,referenceAbsent:!Object.hasOwn(headerEnv,'PROMPTOBUS_ROOT_LAUNCH_FILE'),codexHomeAbsent:!Object.hasOwn(headerEnv,'CODEX_HOME'),
 retained:readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE,'utf8')===preHeaderLaunch&&readFileSync(directory+'clients/'+launch.clientId+'.json','utf8')===preHeaderCredential
 &&readFileSync(directory+'native-admission.json','utf8')===preHeaderLedger});});
});
const sanitizedHeaders=await cleanHeaders();
const headerControls=[];
if(literal.length&&!missingContention){
 for(const route of ['direct','shell','nested-shell','foreign-parent'])headerControls.push({name:route,...await cleanHeaders({},route)});
 for(const [name,reference] of [['explicit-empty',''],['explicit-missing',directory+'standalone-launch-'+randomUUID()+'.json'],['explicit-foreign','/outside/standalone-launch-'+randomUUID()+'.json']])
  headerControls.push({name,...await cleanHeaders({PROMPTOBUS_ROOT_LAUNCH_FILE:reference})});
 for(const probe of ['missing','revoked','expired','foreign-runtime','foreign-profile','foreign-cwd','unknown-birth','unknown-process','changed-credential']){
  const extra={NODE_OPTIONS:'--import '+${JSON.stringify(headerSecurityProbe)},PB_HEADER_CASE:probe,PB_HEADER_NONCE:launch.nonce,
   PB_HEADER_CLIENT:launch.clientId,PB_HEADER_CLIENTS:directory+'clients',PB_HEADER_CREDENTIAL:directory+'clients/'+launch.clientId+'.json',
   ...(probe==='changed-credential'?{PROMPTOBUS_ROOT_LAUNCH_FILE:process.env.PROMPTOBUS_ROOT_LAUNCH_FILE}:{})};
  const result=await cleanHeaders(extra,'direct');
  if(probe==='changed-credential'){
   result.actualRevisionChanged=readFileSync(extra.PB_HEADER_CREDENTIAL,'utf8')!==preHeaderCredential;
   writeFileSync(extra.PB_HEADER_CREDENTIAL,preHeaderCredential,{mode:0o600});
   result.restored=readFileSync(extra.PB_HEADER_CREDENTIAL,'utf8')===preHeaderCredential;
  }
  headerControls.push({name:probe,...result});
 }
 const nonce=randomUUID(),clientId=randomUUID(),file=directory+'standalone-launch-'+nonce+'.json',credential=directory+'clients/'+clientId+'.json';
 try{
  writePrivate(file,{...launch,nonce,clientId,plan:null});
  writePrivate(credential,{...JSON.parse(preHeaderCredential),id:clientId,rootLaunch:{file,nonce}});
  headerControls.push({name:'multiple-current',...await cleanHeaders()});
 }finally{unlinkSync(credential);unlinkSync(file);}
}
const ledgerFile=directory+'native-admission.json',ledger=readPrivate(ledgerFile);
if(!missingContention)writePrivate(ledgerFile,{...ledger,bindings:[...ledger.bindings,{harness:'claude',nativeStore:${JSON.stringify(nativeStore)},nativeId:actualId,
 source:'standalone',runtime:launch.runtime,ownerKey:launch.nonce,process:launch.process,nonce:launch.nonce,profile,phase:'pending'}]});
let grant=JSON.parse(readFileSync(directory+'clients/'+launch.clientId+'.json'));
const oldGrant=grant;
const discovery=JSON.parse(readFileSync(directory+'service.json'));
const paths=${JSON.stringify(paths)};
let sequence=0,session;
async function rpc(method,params={},notification=false){
 const response=await fetch(discovery.url+'mcp/bus',{method:'POST',headers:{authorization:'Bearer '+grant.token,
 accept:'application/json, text/event-stream','content-type':'application/json',...(session?{'mcp-session-id':session,'mcp-protocol-version':'2025-06-18'}:{})},
 body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id:++sequence}),method,params})});
 const body=await response.text();return {status:response.status,session:response.headers.get('mcp-session-id'),body};
}
const initialized=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'owned-synthetic',version:'1'}});
session=initialized.session;
await rpc('notifications/initialized',{},true);
const before=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
const headers=(state)=>new Promise(resolve=>{
 const child=spawn(${JSON.stringify(process.execPath)},[...(state===undefined?[]:['--import',${JSON.stringify(headerProbe)}]),bin,'service','headers','--standalone','--profile',profile,'--service-home',process.env.PROMPTOBUS_SERVICE_HOME],
 {env:{...process.env,...(state===undefined?{}:{PB_HEADER_STATE:JSON.stringify(state),PB_HEADER_CLIENT:grant.id})},stdio:['ignore','ignore','pipe']});
 let error='';child.stderr.on('data',bytes=>{error+=bytes});child.once('close',code=>resolve({code,error}));
});
const pendingHeaders=await headers(),credential=directory+'clients/'+grant.id+'.json',originalCredential=readFileSync(credential,'utf8');
const corruptHeaders=[];
for(const state of [['pending'],['bound'],{value:'pending'},null]){
 corruptHeaders.push({...await headers(state),retained:readFileSync(credential,'utf8')===originalCredential});
}
const hook=(role)=>{
 const child=spawn(${JSON.stringify(process.execPath)},['--import',${JSON.stringify(hookProbe)},bin,'guard','--standalone-profile',profile,'--service-home',process.env.PROMPTOBUS_SERVICE_HOME],{env:{...process.env,PB_HOOK_ROLE:role},stdio:['pipe','ignore','pipe']});
 let error='';child.stderr.on('data',bytes=>{error+=bytes});
 child.once('error',cause=>{error+=cause.message;});child.stdin.once('error',cause=>{error+=cause.message;});
 const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error})));
 child.stdin.end(JSON.stringify({hook_event_name:'SessionStart',session_id:actualId,cwd:process.cwd()}));
 return {child,closed};
};
const deadline=performance.now()+15000;
const observedFile=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE+'.observed',releasedFile=process.env.PROMPTOBUS_ROOT_LAUNCH_FILE+'.released';
const delay=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
const exited=({child})=>child.exitCode!==null||child.signalCode!==null;
const waitForFile=async(file,...participants)=>{
 while(!existsSync(file)&&performance.now()<deadline&&!participants.some(exited))await delay(5);
 return existsSync(file)?JSON.parse(readFileSync(file)):null;
};
const slowHook=hook('slow'),race={observed:null,released:null,failure:null,secondDelayMs:null};
let fastHook;
race.observed=await waitForFile(observedFile,slowHook);
if(!race.observed)race.failure='first hook did not report native observation';
else{
 const observedAt=performance.now();
 await delay(1250);
 race.secondDelayMs=performance.now()-observedAt;
 fastHook=hook(missingContention?'unobserved':'fast');
 race.released=await waitForFile(releasedFile,fastHook,slowHook);
 if(race.released?.kind!=='lock-contention'||race.released.ownerPid!==race.observed.hookPid)
  race.failure='second hook did not report contention with the original holder';
}
const hookChildren=[slowHook,...(fastHook?[fastHook]:[])];
if(race.failure){
 for(const entry of hookChildren)if(!exited(entry))entry.child.kill('SIGKILL');
}
const hooks=await Promise.all(hookChildren.map(entry=>entry.closed));
if(race.failure){
 writeFileSync(output,JSON.stringify({hooks,race,clientId:launch.clientId}));
 process.exit(1);
}
const cliPreflight=()=>new Promise(resolve=>{
 const child=spawn(${JSON.stringify(process.execPath)},[bin,'service','preflight','--standalone','--profile',profile,'--native-id',actualId,'--service-home',process.env.PROMPTOBUS_SERVICE_HOME],{stdio:['ignore','pipe','pipe']});
 let out='',error='';child.stdout.on('data',bytes=>{out+=bytes});child.stderr.on('data',bytes=>{error+=bytes});
 child.once('close',code=>resolve({code,out,error}));
});
writeFileSync('hold-factory','hold');
const pending=rpc('tools/call',{name:'promptobus_status',arguments:{}});
while(!existsSync('factory-entered'))await new Promise(resolve=>setTimeout(resolve,10));
const inFlight=await cliPreflight();
writeFileSync('release-factory','release');
const after=await pending;
await serviceControl(paths,{operation:'revoke',runtime:launch.runtime,clientId:oldGrant.id});
const oldDenied=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
const recovery=await Promise.all([cliPreflight(),cliPreflight()]);
const current=JSON.parse(readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE));
grant=JSON.parse(readFileSync(directory+'clients/'+current.clientId+'.json'));
const newId=grant.id;session=undefined;
const reconnect=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'recovered',version:'1'}});session=reconnect.session;
await rpc('notifications/initialized',{},true);
const recoveredTool=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
const receiptDir=directory+'requests/root-'+launch.nonce+'/'+session;mkdirSync(receiptDir,{recursive:true});
writeFileSync(receiptDir+'/'+'a'.repeat(64)+'.json',JSON.stringify({digest:'uncertain-owned-test',state:'started',readOnly:false}),{mode:0o600});
await serviceControl(paths,{operation:'revoke',runtime:launch.runtime,clientId:newId});
const uncertain=await cliPreflight();
const result={pid:process.pid,cwd:process.cwd(),literal,before:before.status,after:after.status,hooks,race,sanitizedHeaders,headerControls,pendingHeaders,corruptHeaders,
 inFlight,oldDenied:oldDenied.status,recovery,newIdChanged:newId!==oldGrant.id,recoveredTool:recoveredTool.status,uncertain,
 receiptRetained:existsSync(receiptDir+'/'+'a'.repeat(64)+'.json'),
 inherited:process.env.CLAUDE_CODE_SESSION_ID??null,clientToken:process.env.PROMPTOBUS_CLIENT_TOKEN??null,
 plans:readdirSync(directory).filter(name=>/^exec-.*\\.sh$/.test(name)).length};
writeFileSync(output,JSON.stringify(result));
`,
  );
  writeFileSync(
    unknownNative,
    `import{spawn}from'node:child_process';
const child=spawn(${JSON.stringify(process.execPath)},[${JSON.stringify(bin)},'guard','--standalone-profile','ordinary','--service-home',process.env.PROMPTOBUS_SERVICE_HOME],{stdio:['pipe','ignore','pipe']});
child.stderr.pipe(process.stderr);
child.stdin.end(JSON.stringify({hook_event_name:'SessionStart',session_id:${JSON.stringify(unknownId)},cwd:process.cwd()}));
process.exitCode=await new Promise(resolve=>child.once('close',code=>resolve(code??1)));
`,
  );
  const lookup = path.join(root, 'pending-reference.mjs');
  writeFileSync(
    lookup,
    `import{readdirSync,readFileSync}from'node:fs';import path from'node:path';
for(const name of readdirSync(process.argv[2])){if(!/^standalone-launch-.*\\.json$/.test(name))continue;
const file=path.join(process.argv[2],name),value=JSON.parse(readFileSync(file));
if(value.process.pid===Number(process.argv[3]))process.stdout.write(file);}\n`,
  );
  const premature = path.join(root, 'before-exec.sh');
  writeFileSync(
    premature,
    `#!/bin/sh
plan=$(exec "$PB_NODE" "$PB_BIN" service exec-plan --launcher-pid "$$" --profile ordinary --service-home "$PB_BASE" -- "$PB_NATIVE_NODE" "$PB_NATIVE") || exit $?
reference=$("$PB_NODE" "$PB_LOOKUP" "$PB_DIRECTORY" "$$") || exit $?
PROMPTOBUS_ROOT_LAUNCH_FILE="$reference" "$PB_NODE" "$PB_BIN" guard --standalone-profile ordinary --service-home "$PB_BASE" <<'EVENT'
{"hook_event_name":"SessionStart","session_id":"premature-before-exec"}
EVENT
result=$?
/bin/rm -f -- "$plan"
exit "$result"
`,
  );
  for (const file of [headerProbe, headerSecurityProbe, hookProbe, native, unknownNative, lookup]) {
    check(
      'every generated native/helper JavaScript variant parses before use',
      spawnSync(process.execPath, ['--check', file]).status === 0,
      file,
    );
  }
  check(
    'generated premature-hook shell variant parses before use',
    spawnSync('/bin/sh', ['-n', premature]).status === 0,
  );
  const observerInput = spawnSync(
    process.execPath,
    [
      '--import',
      headerSecurityProbe,
      '--input-type=module',
      '-e',
      `
import {readFile} from 'node:fs/promises';
let exact=false,neighbor=false;
try{await readFile('/proc/'+process.ppid+'/stat');}catch(error){exact=error.code==='EACCES';}
try{await readFile('/proc/'+process.ppid+'/stat-not-target');}catch(error){neighbor=error.code==='ENOENT';}
const owned=await readFile(${JSON.stringify(outsideLaunch)},'utf8')==='owned fixture target';
process.stdout.write(JSON.stringify({exact,neighbor,owned}));
`,
    ],
    { env: { ...env, PB_HEADER_CASE: 'unknown-process' }, encoding: 'utf8' },
  );
  check(
    'unknown-process fixture faults only the exact parent proc stat through the real async read binding',
    observerInput.status === 0 && observerInput.stdout === JSON.stringify({ exact: true, neighbor: true, owned: true }),
    observerInput.stderr || observerInput.stdout,
  );

  const beforeExec = await run('/bin/sh', [premature], {
    PB_NODE: process.execPath,
    PB_NATIVE_NODE: nativeExecutable,
    PB_BIN: bin,
    PB_BASE: base,
    PB_NATIVE: native,
    PB_LOOKUP: lookup,
    PB_DIRECTORY: paths.directory,
  });
  check(
    'a hook from the registered shell before native exec cannot realize or create an actor',
    beforeExec.code !== 0 &&
      factories.length === 0 &&
      readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === 0 &&
      readdirSync(paths.directory)
        .filter((name) => /^standalone-launch-.*\.json$/.test(name))
        .every((name) => readPrivate(path.join(paths.directory, name)).nativeId === null),
    beforeExec.err,
  );
  const unknownNativeResult = await run('/bin/sh', [
    wrapper,
    '--profile',
    input.id,
    '--service-home',
    base,
    '--',
    nativeExecutable,
    unknownNative,
  ]);
  check(
    'an actual new-process hook identity alone cannot create the first native binding',
    unknownNativeResult.code !== 0 &&
      /creation proof is unavailable/.test(unknownNativeResult.err) &&
      factories.length === 0 &&
      readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === 0,
    unknownNativeResult.err,
  );
  // The remaining HTTP/recovery cases seed a known binding, not a fresh-native proof.
  const executed = await run(
    '/bin/sh',
    [
      wrapper,
      '--profile',
      input.id,
      '--service-home',
      base,
      '--',
      nativeExecutable,
      native,
      output,
      bin,
      input.id,
      actualId,
      'literal $(touch NEVER)',
      '',
    ],
    {
      CLAUDE_CODE_SESSION_ID: 'inherited-hint',
      PROMPTOBUS_CLIENT_TOKEN: 'inherited-token',
    },
  );
  check(
    'fixture-seeded known native handoff exits through the launcher',
    executed.code === 0 && existsSync(output),
    executed.err,
  );
  const result = existsSync(output) ? JSON.parse(readFileSync(output)) : {};
  check(
    'actual exec retains PID cwd literal argv and removes private plan before native code',
    result.pid === executed.pid &&
      result.cwd === root &&
      JSON.stringify(result.literal) === JSON.stringify(['literal $(touch NEVER)', '']) &&
      result.plans === 0 &&
      !existsSync(path.join(root, 'NEVER')),
  );
  check(
    'inherited native hints and client bearer are stripped from the new native process',
    result.inherited === null && result.clientToken === null,
  );
  check(
    'sanitized MCP headers resolve only the already owned pending native launch without creating identity',
    result.sanitizedHeaders?.code === 0 &&
      result.sanitizedHeaders.matches &&
      result.sanitizedHeaders.referenceAbsent &&
      result.sanitizedHeaders.codexHomeAbsent &&
      result.sanitizedHeaders.retained,
    JSON.stringify(result.sanitizedHeaders),
  );
  const headerRefusals = {
    'nested-shell': /native command ancestry changed/,
    'foreign-parent': /exactly one current owned native launch/,
    'explicit-empty': /requires its owned launcher reference/,
    'explicit-missing': /ENOENT: no such file or directory, stat .*standalone-launch-/,
    'explicit-foreign': /launch reference escaped its owner scope/,
    missing: /exactly one current owned native launch/,
    revoked: /admission expired or was revoked/,
    expired: /admission expired or was revoked/,
    'foreign-runtime': /launch generation is missing or changed/,
    'foreign-profile': /exactly one current owned native launch/,
    'foreign-cwd': /credential does not match its owned native generation/,
    'unknown-birth': /exactly one current owned native launch/,
    'unknown-process': /native parent identity is unavailable/,
    'changed-credential': /owned generation changed during observation/,
    'multiple-current': /exactly one current owned native launch/,
  };
  for (const control of result.headerControls ?? []) {
    const positive = ['direct', 'shell'].includes(control.name),
      changed = control.name === 'changed-credential';
    check(
      `sanitized headers ${control.name}: exact native ancestry and generation remain required`,
      (positive
        ? control.code === 0 && control.matches
        : control.code !== 0 && !control.matches && headerRefusals[control.name]?.test(control.error)) &&
        (changed ? control.actualRevisionChanged && control.restored : control.retained),
      JSON.stringify(control),
    );
  }
  check(
    'native headers accept primitive pending state but refuse nonprimitive credential states without rewriting them',
    result.pendingHeaders?.code === 0 &&
      result.corruptHeaders?.length === 4 &&
      result.corruptHeaders.every(
        (receipt) => receipt.code !== 0 && receipt.retained && /absent or revoked/.test(receipt.error),
      ),
    JSON.stringify(result.corruptHeaders),
  );
  check(
    'concurrent hooks cross an actual native-image observation before starting the delayed contender',
    result.race?.observed?.nativePid === result.pid &&
      result.race.observed.image === realpathSync(nativeExecutable) &&
      result.race.failure === null &&
      result.race.secondDelayMs > 1000,
    JSON.stringify(result.race),
  );
  check(
    'same-generation native observation starts only after its existing hook lock is held',
    result.race?.released?.kind === 'lock-contention' &&
      result.race.released.ownerPid === result.race.observed?.hookPid,
    JSON.stringify(result.race),
  );
  check(
    'known binding stays pending before its hook and exact concurrent hooks bind idempotently',
    result.before === 403 &&
      result.hooks?.length === 2 &&
      result.hooks.every((hook) => hook.code === 0) &&
      result.after === 200,
    JSON.stringify({ hooks: result.hooks, race: result.race }),
  );
  check(
    'capability recovery refuses while an old-token mutation is in flight',
    result.inFlight?.code !== 0 && /in flight/.test(result.inFlight?.error ?? ''),
    result.inFlight?.error,
  );
  check(
    'explicit concurrent owner preflight restores one capability on the same native process',
    result.oldDenied === 401 &&
      result.recovery?.every((receipt) => receipt.code === 0) &&
      result.newIdChanged &&
      result.recoveredTool === 200,
    JSON.stringify(result.recovery),
  );
  check(
    'an unknown mutation survives session removal and blocks new capability recovery',
    result.uncertain?.code !== 0 && /uncertain/.test(result.uncertain?.error ?? '') && result.receiptRetained,
    result.uncertain?.error,
  );
  check(
    'actor factories receive only the actual hook ID after realization and recovery',
    factories.length === 2 && factories.every((context) => context.env.CLAUDE_CODE_SESSION_ID === actualId),
  );
  const conflictingNative = path.join(root, 'conflicting-native.mjs'),
    conflictOutput = path.join(root, 'conflict.json'),
    conflictId = randomUUID();
  let conflictScript = readFileSync(native, 'utf8').split('const cliPreflight=')[0];
  conflictScript = conflictScript.replace(
    'session_id:actualId',
    "session_id:role==='fast'?'different-'+actualId:actualId",
  );
  writeFileSync(
    conflictingNative,
    conflictScript +
      `const retained=readPrivate(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE);
const denied=await rpc('tools/call',{name:'promptobus_status',arguments:{}});
writeFileSync(output,JSON.stringify({hooks,race,clientId:retained.clientId,oldTokenStatus:denied.status,nativeId:retained.nativeId,revoked:retained.revoked,identityInvalid:retained.identityInvalid,sweep:existsSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE+'.sweep')?JSON.parse(readFileSync(process.env.PROMPTOBUS_ROOT_LAUNCH_FILE+'.sweep')):null}));
`,
  );
  const conflictRun = await run('/bin/sh', [
    wrapper,
    '--profile',
    input.id,
    '--service-home',
    base,
    '--',
    nativeExecutable,
    conflictingNative,
    conflictOutput,
    bin,
    input.id,
    conflictId,
  ]);
  const conflict = existsSync(conflictOutput) ? JSON.parse(readFileSync(conflictOutput)) : null;
  check(
    'a concurrent different native hook identity refuses and revokes without replacing the first binding',
    conflictRun.code === 0 &&
      conflict?.hooks[0].code === 0 &&
      conflict.hooks[1].code !== 0 &&
      /cannot change its bound/.test(conflict.hooks[1].error) &&
      conflict.nativeId === conflictId &&
      conflict.revoked === true &&
      conflict.identityInvalid === true &&
      factories.length === 2 &&
      conflict.sweep?.statusExit === 0 &&
      conflict.sweep.credentialAbsent &&
      conflict.sweep.revocationMarker &&
      conflict.oldTokenStatus === 401,
    JSON.stringify({ conflict, error: conflictRun.err }),
  );
  const repeatedRevoke = await serviceControl(paths, {
    operation: 'revoke',
    runtime,
    clientId: conflict.clientId,
  }).catch((error) => ({ error: error.message }));
  check(
    'an owner revoke of the exact already removed client returns the usual acknowledgement',
    repeatedRevoke.clientId === conflict.clientId && repeatedRevoke.operation === 'revoke',
  );
  const missingOutput = path.join(root, 'missing-contention.json');
  const missingRun = await run('/bin/sh', [
    wrapper,
    '--profile',
    input.id,
    '--service-home',
    base,
    '--',
    nativeExecutable,
    native,
    missingOutput,
    bin,
    input.id,
    randomUUID(),
    '--missing-contention',
  ]);
  const missing = existsSync(missingOutput) ? JSON.parse(readFileSync(missingOutput)) : null;
  check(
    'missing contention fails within the fixture deadline and both hook children exit',
    missingRun.code === 1 &&
      missing?.race.observed?.nativePid === missingRun.pid &&
      missing.race.released === null &&
      missing.race.failure === 'second hook did not report contention with the original holder' &&
      missing.hooks.length === 2 &&
      missing.hooks[0].signal === 'SIGKILL' &&
      missing.hooks[1].code !== 0,
    JSON.stringify({ missing, error: missingRun.err }),
  );
  const deniedControl = async (input) => {
    try {
      await serviceControl(paths, input);
      return null;
    } catch (error) {
      return error.message;
    }
  };
  check(
    'missing clients still refuse bind and realize instead of creating authority',
    (
      await Promise.all(
        ['bind', 'realize'].map((operation) => deniedControl({ operation, runtime, clientId: conflict.clientId })),
      )
    ).every((message) => message === 'Client binding not found'),
  );
  check(
    'idempotent missing-client revoke still requires current runtime and exact client ID',
    (await deniedControl({ operation: 'revoke', runtime: runtime + '-foreign', clientId: conflict.clientId })) ===
      'Owner request belongs to a different shared service runtime' &&
      (await deniedControl({ operation: 'revoke', runtime, clientId: '../foreign' })) === 'Invalid client id',
  );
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
let session,sequence=0;
async function rpc(method,params={},notification=false){
 const response=await fetch(discovery.url+'mcp/bus',{method:'POST',headers:{authorization:'Bearer '+grant.token,
 accept:'application/json, text/event-stream','content-type':'application/json',...(session?{'mcp-session-id':session,'mcp-protocol-version':'2025-06-18'}:{})},
 body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id:++sequence}),method,params})});
 return {status:response.status,session:response.headers.get('mcp-session-id'),body:await response.text()};
}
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
    const evidence = JSON.stringify({
      before,
      held,
      setupFailure,
      released,
      transcriptPublished,
      result,
      exit,
      early,
      guardReady,
      guardEof,
      finishFailure,
      acknowledged,
    });
    if (setupFailure && !['missing-ready', 'malformed-ready', 'bad-revisions', 'early-close'].includes(mode))
      check(`deferred startup (${mode}): ${setupFailure}`, false, evidence);
    if (finishFailure && mode !== 'stalled-after-release')
      check(`deferred startup (${mode}): ${finishFailure}`, false, evidence);
    return {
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
      evidence,
    };
  };
  const missingReady = await deferredStart('missing-ready');
  check(
    'missing deferred ready refuses release and reaps the owned launcher without publishing',
    missingReady.held?.pending.startupCandidate?.sessionId === missingReady.deferredId &&
      missingReady.held?.pid === missingReady.exit.pid &&
      missingReady.setupFailure === 'owned pending startup did not publish its ready receipt before release' &&
      missingReady.exit.signal === 'SIGKILL' &&
      missingReady.result === null &&
      !missingReady.released &&
      !missingReady.transcriptPublished &&
      factories.length === missingReady.deferredFactories,
    missingReady.evidence,
  );
  const invalidSetupDeadline = performance.now() + deferredSetupMs;
  for (const [mode, reason] of [
    ['malformed-ready', /^invalid deferred ready JSON:/],
    ['bad-revisions', /^invalid deferred ready receipt:.*revision array/],
  ]) {
    const invalid = await deferredStart(mode, invalidSetupDeadline);
    check(
      `${mode}: invalid deferred ready refuses release and does not publish`,
      reason.test(invalid.setupFailure ?? '') &&
        invalid.exit.signal === 'SIGKILL' &&
        invalid.result === null &&
        !invalid.released &&
        !invalid.transcriptPublished &&
        factories.length === invalid.deferredFactories,
      invalid.evidence,
    );
  }
  const earlyClose = await deferredStart('early-close', invalidSetupDeadline);
  check(
    'early deferred launcher close still stops its exact remaining owned guard',
    earlyClose.exit.code === 0 &&
      earlyClose.early?.launcherPid === earlyClose.exit.pid &&
      isDeepStrictEqual(earlyClose.guardReady, earlyClose.early) &&
      earlyClose.setupFailure === missingReadyReason &&
      isDeepStrictEqual(earlyClose.guardEof, earlyClose.early) &&
      !earlyClose.released &&
      !earlyClose.transcriptPublished,
    earlyClose.evidence,
  );
  const stalled = await deferredStart('stalled-after-release', undefined, 125);
  check(
    'deferred launcher that stalls after acknowledging release is stopped within the fixture deadline',
    stalled.acknowledged?.pid === stalled.exit?.pid &&
      stalled.finishFailure === 'owned deferred launcher did not close after release' &&
      stalled.exit?.signal === 'SIGKILL' &&
      stalled.released &&
      !stalled.transcriptPublished &&
      stalled.result === null,
    stalled.evidence,
  );
  const positive = await deferredStart('positive');
  check(
    'actual fresh Claude startup before transcript publication stays pending without actor or native admission',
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
    positive.evidence,
  );
  check(
    'captured startup outlives its preflight deadline only as discovery until the owned transcript exists',
    positive.result?.expiredList === 200 &&
      positive.result.expiredBefore.status === 403 &&
      /pending owner realization/.test(positive.result.expiredBefore.body),
    positive.evidence,
  );
  check(
    'first authenticated read after owned transcript publication realizes only the captured current startup',
    positive.exit.code === 0 &&
      positive.result?.after?.status === 200 &&
      positive.result.final.phase === 'bound' &&
      positive.result.final.nativeId === positive.deferredId &&
      positive.result.finalBinding.sessionId === positive.deferredId &&
      positive.result.final.nativeStart?.source === 'startup' &&
      positive.result.finalLedger.length === positive.deferredLedger + 1 &&
      positive.result.finalLedger.some(
        (binding) => binding.nativeId === positive.deferredId && binding.nonce === positive.result.final.nonce,
      ) &&
      factories.length === positive.deferredFactories + 1,
    positive.evidence,
  );
  const forged = await deferredStart('forged');
  check(
    'a candidate not captured inside its preflight deadline neither keeps discovery nor realizes a published transcript',
    forged.before?.hook.code === 0 &&
      forged.result?.expiredList === 401 &&
      forged.result.expiredBefore.status === 401 &&
      forged.result.after.status === 401 &&
      forged.result.final.phase === 'pending' &&
      forged.result.final.nativeId === null &&
      forged.result.finalLedger.length === forged.deferredLedger &&
      factories.length === forged.deferredFactories,
    forged.evidence,
  );
  for (const mode of ['owner-drift', 'profile-drift']) {
    const drift = await deferredStart(mode);
    check(
      `${mode}: a captured startup refuses discovery and realization after its fenced owner revision changes`,
      drift.before?.hook.code === 0 &&
        drift.candidate?.revisions.length === 2 &&
        drift.result?.expiredList === 401 &&
        drift.result.expiredBefore.status === 401 &&
        /changed after startup capture/.test(drift.result.expiredBefore.body) &&
        drift.result.after.status === 401 &&
        drift.result.final.phase === 'pending' &&
        drift.result.final.nativeId === null &&
        !drift.result.final.revoked &&
        drift.result.final.startupCandidate?.sessionId === drift.deferredId &&
        drift.result.finalLedger.length === drift.deferredLedger &&
        factories.length === drift.deferredFactories,
      drift.evidence,
    );
  }
  const symlinked = await deferredStart('symlink');
  check(
    'a symlinked future transcript component is refused at startup instead of waiting',
    symlinked.exit.code === 0 &&
      symlinked.result?.hook.code !== 0 &&
      !symlinked.candidate &&
      /not owned native state/.test(symlinked.result.hook.error) &&
      readPrivate(symlinked.result.launchFile).revoked === true &&
      !readPrivate(symlinked.result.launchFile).startupCandidate &&
      factories.length === symlinked.deferredFactories,
    symlinked.evidence,
  );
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
 let session,sequence=0;
 const rpc=async(method,params={},notification=false)=>{
 const response=await fetch(discovery.url+'mcp/bus',{method:'POST',headers:{authorization:'Bearer '+grant.token,
 accept:'application/json, text/event-stream','content-type':'application/json',...(session?{'mcp-session-id':session,'mcp-protocol-version':'2025-06-18'}:{})},
 body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id:++sequence}),method,params})});
 return {status:response.status,session:response.headers.get('mcp-session-id'),body:await response.text()};};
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
  const freshExec = await execRoot('exec');
  check(
    'actual standalone Codex exec argv admits its first exec SessionMeta without a seeded binding',
    freshExec.exit.code === 0 &&
      freshExec.result?.hook.code === 0 &&
      freshExec.result.pid === freshExec.result.launcherPid &&
      JSON.stringify(freshExec.result.args) === JSON.stringify(['exec', '--', 'owned frozen fixture read']) &&
      freshExec.result.launch.phase === 'bound' &&
      freshExec.result.launch.nativeStart.source === 'exec' &&
      freshExec.result.binding.threadId === freshExec.nativeId &&
      freshExec.result.tool.status === 200 &&
      freshExec.result.ledger.length === freshExec.count + 1 &&
      factories.length === freshExec.actorCount + 1,
    freshExec.evidence,
  );
  for (const source of ['cli', 'vscode', 'unknown']) {
    const denied = await execRoot(source);
    check(
      `new exec argv refuses mismatched native source ${source} without creating an actor or binding`,
      denied.exit.code === 0 &&
        denied.result?.hook.code !== 0 &&
        denied.result.launch.phase === 'pending' &&
        denied.result.launch.revoked &&
        denied.result.ledger.length === denied.count &&
        factories.length === denied.actorCount,
      denied.evidence,
    );
  }
  const knownExec = await execRoot('exec', freshExec.nativeId, true);
  check(
    'known current-version exec-origin identity resumes through its explicit owned reservation',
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
    knownExec.evidence,
  );
  const unknownExec = await execRoot('exec', randomUUID(), true);
  check(
    'an unknown exec-origin native ID refuses explicit resume before the native child starts',
    unknownExec.exit.code !== 0 &&
      unknownExec.result === null &&
      /known current-version native binding/.test(unknownExec.exit.err) &&
      readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === unknownExec.count &&
      factories.length === unknownExec.actorCount,
    unknownExec.evidence,
  );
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
  const controlled = await execRoot('exec', randomUUID(), false, controls);
  check(
    'approved exec controls admit their first exec SessionMeta as NEW and the exposed tool call succeeds',
    controlled.exit.code === 0 &&
      controlled.result?.hook.code === 0 &&
      JSON.stringify(controlled.result.args) === JSON.stringify(controls) &&
      controlled.result.launch.phase === 'bound' &&
      controlled.result.launch.nativeStart.source === 'exec' &&
      controlled.result.binding.threadId === controlled.nativeId &&
      controlled.result.tool.status === 200 &&
      controlled.result.ledger.length === controlled.count + 1 &&
      factories.length === controlled.actorCount + 1,
    controlled.evidence,
  );
  const unsupported = await execRoot('exec', randomUUID(), false, ['exec', '--ephemeral', 'owned frozen fixture read']);
  check(
    'an unsupported NEW exec argv refuses in preflight before the native child starts or a grant appears',
    unsupported.exit.code !== 0 &&
      unsupported.result === null &&
      /not a supported NEW form or resume selection/.test(unsupported.exit.err) &&
      readPrivate(path.join(paths.directory, 'native-admission.json')).bindings.length === unsupported.count &&
      factories.length === unsupported.actorCount,
    unsupported.evidence,
  );
  const unsupportedPreview = await standaloneRootExecPlan(
    host,
    'codex-exec',
    { file: nativeExecutable, args: ['exec', '--ephemeral', 'owned frozen fixture read'] },
    { env, dryRun: true, cwd: root },
  ).then(
    () => null,
    (error) => error,
  );
  check(
    'the same unsupported exec argv also refuses in a dry run',
    /not a supported NEW form or resume selection/.test(String(unsupportedPreview?.message)),
    String(unsupportedPreview?.message),
  );

  const malformedRoot = path.join(root, 'malformed-owner');
  mkdirSync(malformedRoot);
  writeHostConfig(malformedRoot, { tools: [] });
  const malformedBase = makeServiceTestDirectory('pb-root-');
  const malformedEnv = {
    ...env,
    HOME: malformedRoot,
    USERPROFILE: malformedRoot,
    PROMPTOBUS_HOME: path.join(malformedRoot, '.promptobus'),
    PROMPTOBUS_SERVICE_HOME: malformedBase,
  };
  const malformedHost = createStandaloneHost({ cwd: malformedRoot, binPath: bin, version });
  const malformedPaths = servicePaths(malformedHost, malformedEnv),
    malformedRuntime = runtimeIdentity(malformedHost);
  let malformedSpawnError,
    malformedExit,
    malformedTerminal = false,
    malformedError = '';
  const malformedProcess = spawn(process.execPath, [bin, 'service', 'run'], {
    cwd: malformedRoot,
    env: malformedEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.add(malformedProcess);
  malformedProcess.stderr.on('data', (bytes) => {
    malformedError += bytes;
  });
  malformedProcess.once('error', (error) => {
    malformedSpawnError = error;
  });
  const malformedRunning = new Promise((resolve) =>
    malformedProcess.once('close', (code, signal) => {
      malformedTerminal = true;
      malformedExit = { code, signal };
      children.delete(malformedProcess);
      resolve(malformedExit);
    }),
  );
  const healthyOwner = { paths, runtime },
    malformedOwner = { paths: malformedPaths, runtime: malformedRuntime };
  const corruptOwner = malformedOwner;
  const corruptId = randomUUID(),
    corruptFile = path.join(corruptOwner.paths.clients, corruptId + '.json');
  try {
    const readyEdge = Date.now() + 5000;
    while (
      readDiscovery(malformedPaths)?.process.pid !== malformedProcess.pid &&
      !malformedTerminal &&
      !malformedSpawnError &&
      Date.now() < readyEdge
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (malformedSpawnError) throw malformedSpawnError;
    const malformedIdentity = readDiscovery(malformedPaths)?.process;
    if (malformedIdentity?.pid !== malformedProcess.pid)
      throw new Error(`Owned malformed fixture service did not start: ${malformedError}`);
    const healthyBefore = await serviceControl(healthyOwner.paths, {
      operation: 'status',
      runtime: healthyOwner.runtime,
    });
    const malformedDenial = async () => {
      try {
        await serviceControl(corruptOwner.paths, {
          operation: 'revoke',
          runtime: corruptOwner.runtime,
          clientId: corruptId,
        });
        return null;
      } catch (error) {
        return error.message;
      }
    };
    const missingTarget = path.join(malformedRoot, 'absent-credential-target.json');
    try {
      symlinkSync(missingTarget, corruptFile);
      const denial = await malformedDenial();
      check(
        'owner revoke refuses a dangling credential symlink without following or removing it',
        typeof denial === 'string' &&
          lstatSync(corruptFile).isSymbolicLink() &&
          readlinkSync(corruptFile) === missingTarget &&
          !existsSync(missingTarget),
        denial,
      );
    } finally {
      unlinkSync(corruptFile);
    }
    try {
      writeFileSync(corruptFile, 'null', { mode: 0o600 });
      const denial = await malformedDenial();
      check(
        'owner revoke refuses and retains an existing private JSON null credential',
        denial === 'Client binding not found' &&
          readFileSync(corruptFile, 'utf8') === 'null' &&
          (lstatSync(corruptFile).mode & 0o777) === 0o600,
        denial,
      );
      const terminalEdge = Date.now() + 1500;
      while (!malformedTerminal && Date.now() < terminalEdge) await new Promise((resolve) => setTimeout(resolve, 5));
      const healthyAfter = await serviceControl(healthyOwner.paths, {
        operation: 'status',
        runtime: healthyOwner.runtime,
      }).catch((error) => ({ error: error.message }));
      const healthyAlive =
        !ownerError &&
        healthyAfter.url === healthyBefore.url &&
        healthyAfter.process?.pid === healthyBefore.process.pid &&
        healthyAfter.process?.birth === healthyBefore.process.birth;
      const receipt = {
        isolatedHomes: malformedPaths.home !== paths.home,
        isolatedServices: malformedPaths.directory !== paths.directory,
        malformedTerminal,
        malformedExit,
        malformedFailClosed: malformedError.includes('Invalid shared service client grant'),
        malformedProcessDead: processState(malformedIdentity) === 'dead',
        malformedSocketAbsent: !existsSync(malformedPaths.controlSocket),
        healthyAlive,
        healthyError: ownerError?.message ?? null,
      };
      writeSync(1, '  · malformed-owner-receipt: ' + JSON.stringify(receipt) + '\n');
      check(
        'malformed owner fails closed while the separate healthy admission owner survives the same stimulus',
        receipt.isolatedHomes &&
          receipt.isolatedServices &&
          receipt.malformedTerminal &&
          receipt.malformedExit?.code === 1 &&
          receipt.malformedExit.signal === null &&
          receipt.malformedFailClosed &&
          receipt.malformedProcessDead &&
          receipt.malformedSocketAbsent &&
          receipt.healthyAlive,
        JSON.stringify(receipt),
      );
    } finally {
      unlinkSync(corruptFile);
    }
  } finally {
    if (!malformedTerminal) {
      if (readDiscovery(malformedPaths)?.process.pid === malformedProcess.pid)
        await serviceControl(malformedPaths, { operation: 'stop', runtime: malformedRuntime });
      else malformedProcess.kill('SIGTERM');
    }
    await malformedRunning;
    rmSync(malformedBase, { recursive: true, force: true });
  }
} finally {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise((resolve) => {
          child.once('close', resolve);
          child.kill('SIGTERM');
        }),
    ),
  );
  if (!ownerError) {
    for (const name of existsSync(paths.clients) ? readdirSync(paths.clients) : []) {
      if (/^[a-f0-9-]{36}\.json$/.test(name))
        await serviceControl(paths, { operation: 'revoke', clientId: name.slice(0, -5), runtime });
    }
    if (readDiscovery(paths)) await serviceControl(paths, { operation: 'stop', runtime });
  }
  await running;
  rmSync(base, { recursive: true, force: true });
}
check('healthy admission owner completes without a service failure', !ownerError, ownerError?.message);

{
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
  const appendTrace = (entry) => writeFileSync(traceFile, JSON.stringify(entry) + '\n', { flag: 'a' });
  const readTrace = () =>
    existsSync(traceFile)
      ? readFileSync(traceFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const createStrictHost = (hostBin = strictCliFile, hostHome) => {
    const baseHost = createStandaloneHost({
      cwd: strictWs,
      ...(hostHome ? { home: hostHome } : {}),
      binPath: hostBin,
      version,
    });
    return {
      ...baseHost,
      findRoot: (candidate) => {
        const resolved = realpathSync(candidate);
        const rel = path.relative(strictWs, resolved);
        return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
          ? strictWs
          : null;
      },
      strictLaunchPolicy: {
        version: STRICT_LAUNCH_POLICY_VERSION,
        resolveHarnesses: async (req) => {
          appendTrace({ op: 'resolveHarnesses', ...req });
          const state = JSON.parse(readFileSync(policyStateFile, 'utf8'));
          if (state.selectionRefused) return state.selectionRefused;
          return {
            status: 'ready',
            harnesses: state.harnesses,
            source: 'declared',
            sourcePath: path.join(strictWs, 'modules.lock'),
            revision: 'rev-strict-owner-1',
          };
        },
        authorizeLaunch: async (req) => {
          appendTrace({ op: 'authorizeLaunch', ...req });
          const state = JSON.parse(readFileSync(policyStateFile, 'utf8'));
          return state.decision;
        },
        prepareLaunch: async () => {
          throw new Error('prepareLaunch must not run for owner exec-plan');
        },
      },
    };
  };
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
const makeHost = () => {
  const baseHost = createStandaloneHost({ cwd: strictWs, binPath: strictCliFile, version });
  const mode = process.env.PB_STRICT_HOST_MODE || 'normal';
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
const host = makeHost();
const code = await runPromptobus(process.argv.slice(2), { host, cwd: process.cwd(), env: process.env, createHost: () => makeHost() });
if (typeof code === 'number' && code !== 0) process.exitCode = code;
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
let session, seq = 0;
const rpc = async (method, params = {}, notification = false) => {
  const response = await fetch(discovery.url + 'mcp/bus', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + grant.token,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: ++seq }), method, params }),
  });
  return { status: response.status, session: response.headers.get('mcp-session-id'), body: await response.text() };
};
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
  for (const file of [strictCliFile, strictExecEntry]) {
    check(
      'strict owner fixture script parses before use',
      spawnSync(process.execPath, ['--check', file]).status === 0,
      file,
    );
  }
  check(
    'strict owner wrapper shell syntax parses before use',
    spawnSync('/bin/sh', ['-n', strictWrapper]).status === 0,
  );

  const strictHost = createStrictHost();
  const strictPaths = servicePaths(strictHost, strictEnv);
  const strictRuntime = runtimeIdentity(strictHost);
  const strictCommand = { file: nativeExecutable, args: ['exec', '--', 'owned strict exec'] };
  const runStrictCli = (args, { hostMode = 'normal', cwdDir = strictWs, envObj = strictEnv } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [strictCliFile, ...args], {
        cwd: cwdDir,
        env: { ...envObj, PB_STRICT_HOST_MODE: hostMode },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (bytes) => {
        stdout += bytes;
      });
      child.stderr.on('data', (bytes) => {
        stderr += bytes;
      });
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });

  try {
    await approveStandaloneRootProfile(
      strictHost,
      { id: 'strict-codex', harness: 'codex', nativeStore: strictStore, executable: nativeExecutable },
      strictEnv,
    );
    const stoppedInitial = await stopWorkspaceService(strictHost, { env: strictEnv });
    const retainedStrictDiscovery = readFileSync(strictPaths.discovery, 'utf8');
    const strictStopped = () => readFileSync(strictPaths.discovery, 'utf8') === retainedStrictDiscovery;
    check('strict owner fixture stops initial service before cold refusal checks', stoppedInitial.stopped === true);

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

    // Invalid strictLaunchPolicy version refuses before service, cleanup, or writes.
    for (const hostMode of ['bad-v2', 'bad-empty', 'bad-null']) {
      const res = await runStrictCli(
        ['service', 'exec-plan', '--profile', 'strict-codex', '--dry-run', '--', nativeExecutable, 'exec', '--', 'bad'],
        { hostMode },
      );
      check(
        `strict exec-plan refuses unsupported strictLaunchPolicy (${hostMode}) before service or writes`,
        res.code !== 0 &&
          /Unsupported strictLaunchPolicy version/.test(res.stderr) &&
          strictStopped() &&
          readdirSync(strictPaths.clients).length === 0 &&
          readFileSync(deadLaunchFile, 'utf8') === deadLaunchBytes,
        res.stderr,
      );
    }

    // Mismatched cwd (outside workspace, escaping symlink, nested/foreign root) refuses before policy calls or service.
    for (const badCwd of [strictOutside, strictLink]) {
      writeFileSync(traceFile, '');
      const res = await runStrictCli(
        [
          'service',
          'exec-plan',
          '--profile',
          'strict-codex',
          '--dry-run',
          '--',
          nativeExecutable,
          'exec',
          '--',
          'outside',
        ],
        { cwdDir: badCwd },
      );
      check(
        `strict exec-plan refuses cwd outside workspace (${path.basename(badCwd)}) before policy or service`,
        res.code !== 0 &&
          /checkout-mismatch/.test(res.stderr) &&
          readTrace().length === 0 &&
          strictStopped() &&
          readdirSync(strictPaths.clients).length === 0,
        res.stderr,
      );
    }
    {
      writeFileSync(traceFile, '');
      const res = await runStrictCli(
        [
          'service',
          'exec-plan',
          '--profile',
          'strict-codex',
          '--dry-run',
          '--',
          nativeExecutable,
          'exec',
          '--',
          'no-root',
        ],
        { hostMode: 'null-root' },
      );
      check(
        'strict exec-plan refuses when findRoot does not match owner root',
        res.code !== 0 && /checkout-mismatch/.test(res.stderr) && readTrace().length === 0 && strictStopped(),
        res.stderr,
      );
    }

    // PROMPTOBUS_HOME does not disable strict policy or switch standalone route.
    writePolicyState({ harnesses: [], decision: { status: 'allowed' }, selectionRefused: null });
    const envHomeOverride = { ...strictEnv, PROMPTOBUS_HOME: path.join(strictOutside, '.promptobus') };
    const homeBypassAttempt = await runStrictCli(
      [
        'service',
        'exec-plan',
        '--profile',
        'strict-codex',
        '--dry-run',
        '--',
        nativeExecutable,
        'exec',
        '--',
        'bypass',
      ],
      { envObj: envHomeOverride },
    );
    check(
      'PROMPTOBUS_HOME override does not bypass strict owner launch admission',
      homeBypassAttempt.code !== 0 && /harness-disabled/.test(homeBypassAttempt.stderr) && strictStopped(),
      homeBypassAttempt.stderr,
    );

    // Control: standalone host without strictLaunchPolicy still runs even with workspace tools: [].
    const plainHost = createStandaloneHost({ cwd: strictWs, binPath: strictCliFile, version });
    const plainPreview = await standaloneRootExecPlan(plainHost, 'strict-codex', strictCommand, {
      env: strictEnv,
      dryRun: true,
      cwd: strictWs,
    });
    check(
      'standalone host without strictLaunchPolicy preserves existing dry-run behavior',
      plainPreview.mode === 'standalone' && plainPreview.nativeAuthorization === 'notRun',
    );

    // Nested project inside workspace passes strict owner dry-run with physical project cwd.
    writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
    writeFileSync(traceFile, '');
    const nestedDry = await runStrictCli(
      [
        'service',
        'exec-plan',
        '--profile',
        'strict-codex',
        '--dry-run',
        '--',
        nativeExecutable,
        'exec',
        '--',
        'nested',
      ],
      { cwdDir: strictProject },
    );
    const nestedTrace = readTrace();
    check(
      'strict owner dry-run inside workspace project passes physical cwd without starting service',
      nestedDry.code === 0 &&
        JSON.parse(nestedDry.stdout).nativeAuthorization === 'notRun' &&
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
      JSON.stringify({ nestedDry, nestedTrace }),
    );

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
      writePolicyState(c.state);
      writeFileSync(traceFile, '');
      const dry = await runStrictCli([
        'service',
        'exec-plan',
        '--profile',
        'strict-codex',
        '--dry-run',
        '--',
        nativeExecutable,
        'exec',
        '--',
        'denied',
      ]);
      const spawned = await new Promise((resolve) => {
        const child = spawn('/bin/sh', [strictWrapper, 'strict-codex', nativeExecutable, 'exec', '--', 'denied'], {
          cwd: strictWs,
          env: { ...strictEnv, PB_NODE: process.execPath, PB_CLI: strictCliFile, PB_BASE: strictBase },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let err = '';
        child.stderr.on('data', (bytes) => {
          err += bytes;
        });
        child.once('close', (code) => resolve({ code, err }));
      });
      check(
        `strict owner ${c.label}: refuses before service start, dead-launch cleanup, grant, and exec`,
        dry.code !== 0 &&
          c.pattern.test(dry.stderr) &&
          spawned.code !== 0 &&
          c.pattern.test(spawned.err) &&
          strictStopped() &&
          readdirSync(strictPaths.clients).length === 0 &&
          readFileSync(deadLaunchFile, 'utf8') === deadLaunchBytes &&
          !existsSync(strictRunCountFile) &&
          readdirSync(strictPaths.directory).filter((name) => /^exec-.*\.sh$/.test(name)).length === 0,
        JSON.stringify({ label: c.label, dry: dry.stderr, spawned }),
      );
    }

    // Allowed strict owner launch executes exact command once, keeps headers/SessionStart working after harness is disabled mid-session.
    writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
    writeFileSync(traceFile, '');
    const strictLive = await new Promise((resolve) => {
      const child = spawn(
        '/bin/sh',
        [strictWrapper, 'strict-codex', nativeExecutable, 'exec', '--', 'owned strict exec'],
        {
          cwd: strictWs,
          env: { ...strictEnv, PB_NODE: process.execPath, PB_CLI: strictCliFile, PB_BASE: strictBase },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let out = '',
        err = '';
      child.stdout.on('data', (bytes) => {
        out += bytes;
      });
      child.stderr.on('data', (bytes) => {
        err += bytes;
      });
      child.once('close', (code) => resolve({ code, out, err, pid: child.pid }));
    });
    const liveReceipt = existsSync(strictNativeOut) ? JSON.parse(readFileSync(strictNativeOut, 'utf8')) : null;
    const liveTrace = readTrace();
    check(
      'strict owner launch executes exact approved command once and retains launcher PID',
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
      JSON.stringify({ strictLive, liveReceipt, liveTrace }),
    );
    check(
      'already-launched strict owner keeps headers, SessionStart, and bound MCP tools even after harness is disabled',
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
      JSON.stringify(liveReceipt),
    );

    // Tampered executable refuses before service or exec even with policy allowed.
    writePolicyState({ harnesses: ['codex'], decision: { status: 'allowed' }, selectionRefused: null });
    chmodSync(nativeExecutable, 0o755);
    const tamperedExec = await runStrictCli([
      'service',
      'exec-plan',
      '--profile',
      'strict-codex',
      '--dry-run',
      '--',
      nativeExecutable,
      'exec',
      '--',
      'tampered',
    ]);
    chmodSync(nativeExecutable, 0o700);
    check(
      'strict owner refuses changed native executable before service or exec',
      tamperedExec.code !== 0 && /executable changed/.test(tamperedExec.stderr),
      tamperedExec.stderr,
    );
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
    const stoppedDiscovery = readDiscovery(strictPaths);
    if (stoppedDiscovery) {
      await serviceControl(strictPaths, { operation: 'stop', runtime: strictRuntime }).catch(() => {});
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        let alive = false;
        try {
          process.kill(stoppedDiscovery.process.pid, 0);
          alive = true;
        } catch {}
        if (!alive && !readDiscovery(strictPaths)) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    rmSync(strictBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(strictWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(strictOutside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
