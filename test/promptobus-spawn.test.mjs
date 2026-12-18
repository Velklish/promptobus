import {
  chmodSync,
  cpSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import './home.mjs';
import './routing-fixture.mjs';
import {
  captureLaunch,
  assertOldClaude,
  assertRole,
  oldClaudeTool,
  assertRules,
  assertSessionStart,
  runRole,
  runCli,
  assertCliRefusal,
  git,
  withContact,
} from './role-launch.mjs';
import { ownedServiceFixture, resetCliCaches, stubCommand, writeHostConfig } from './sandbox.mjs';
import { capture, expectFail, quiet } from './console.mjs';
import { scriptedHttpHelperBinary } from './participant-http.mjs';
import {
  ATTACHMENT_CONTRACT,
  GATE_LINE_COUNTS,
  GATE_LINE_VERIFICATION,
  GATE_RECORD_SCHEMA,
  GATE_RECORD_STEM,
  HANDOVER_RECORD_SCHEMA,
  HANDOVER_RECORD_STEM,
  RESULT_BODY_MAX,
} from '../lib/handoff.js';
import { provenanceFromRecord, provenanceLine } from '../lib/provenance.js';
const SB = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-promptobus spawn-')));
const nativeStore = path.join(SB, 'native-account');
mkdirSync(nativeStore, { mode: 0o700 });
process.env.CLAUDE_CONFIG_DIR = nativeStore;
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_PATH = path.join(here, '..', 'package.json');
const PACKAGE_VERSION = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).version;
const spawnUrl = pathToFileURL(path.join(here, '..', 'lib', 'spawn.js')).href;
const {
  liftHarness,
  participantPluginDir,
  planSpawn,
  skillsNote,
  spawn: spawnRaw,
  repoSkillsLine,
  runRepoGenerator,
  sayRepoSkills,
  sayWorktreeDeps,
  writeSecret,
} = await import(spawnUrl);
const serviceFixture = ownedServiceFixture();
const NATIVE_SESSIONS = path.join(SB, 'native-sessions.json');
const listedSessions = (sessions, nativeMap, pid) =>
  sessions.map((entry) => {
    const own = nativeMap[entry.name];
    return own && [own.alias, own.id].includes(entry.id) ? { ...entry, id: own.id, sessionId: own.id, pid } : entry;
  });
const nativeSessionFixture = (sessions, bgStatus = 0, listing = null) => `
import * as nativeFs from 'node:fs';
const nativeArgs = process.argv.slice(2);
const nativeFile = ${JSON.stringify(NATIVE_SESSIONS)};
let nativeMap = {};
try { nativeMap = JSON.parse(nativeFs.readFileSync(nativeFile, 'utf8')); } catch {}
const nativeList = ${JSON.stringify(sessions)};
const listed = () => JSON.stringify((${listedSessions})(nativeList, nativeMap, ${process.pid}));
const listing = ${JSON.stringify(listing)};
const nativeName = nativeArgs[nativeArgs.indexOf('--name') + 1];
const nativeId = nativeArgs[nativeArgs.indexOf('--session-id') + 1];
if (nativeArgs[0] === '--bg' && nativeList.some(entry => entry.name === nativeName)) {
  if (!nativeArgs.includes('--session-id') || !/^[0-9a-f-]{36}$/.test(nativeId)) throw new Error('Fixture launch has no authoritative UUID');
  nativeMap[nativeName] = {id:nativeId,alias:nativeList.find(entry=>entry.name===nativeName).id}; nativeFs.writeFileSync(nativeFile, JSON.stringify(nativeMap));
  if (listing) {
    nativeFs.writeFileSync(listing+'.tmp', listed()+'\\n');
    nativeFs.renameSync(listing+'.tmp',listing);
  }
  if (${bgStatus === 0} && process.env.PROMPTOBUS_CLIENT_FILE) {
    const [{bindManagedNativeStart},{observeRootProcess,processExecutable},{readPrivate,recordVersion,sameRecordVersion},{taskExists,withTaskLock,writeJsonAtomic},nativePath] = await Promise.all([
      import(${JSON.stringify(pathToFileURL(path.join(here, '..', 'lib/drivers.js')).href)}),
      import(${JSON.stringify(pathToFileURL(path.join(here, '..', 'lib/root-process.js')).href)}),
      import(${JSON.stringify(pathToFileURL(path.join(here, '..', 'lib/service-state.js')).href)}),
      import(${JSON.stringify(pathToFileURL(path.join(here, '..', 'lib/store.js')).href)}),
      import('node:path'),
    ]);
    const client = readPrivate(process.env.PROMPTOBUS_CLIENT_FILE);
    const context = readPrivate(nativePath.join(nativePath.dirname(nativePath.dirname(process.env.PROMPTOBUS_CLIENT_FILE)), 'launch-' + client.id + '.json'));
    if (context.runtime !== client.runtime || context.harness !== 'claude' || context.home !== client.env.PROMPTOBUS_HOME
      || context.task !== client.env.PROMPTOBUS_TASK || context.address !== client.env.PROMPTOBUS_ROLE
      || context.ref !== nativeName || !['managed','reservation'].includes(client.lifetime.kind)
      || (client.lifetime.kind === 'reservation' && context.deferTaskBinding !== true) || (client.lifetime.kind === 'managed' && (client.lifetime.record !== context.record
        || client.lifetime.ref !== context.ref || client.lifetime.launchId !== context.launchId))) throw new Error('Owned unit producer has no exact staged client context');
    const file = context.record, before = recordVersion(file);
    const record = JSON.parse(nativeFs.readFileSync(file,'utf8'));
    const store = nativeFs.realpathSync(process.env.CLAUDE_CONFIG_DIR);
    const processIdentity = await observeRootProcess(${process.pid});
    const image = processIdentity && await processExecutable(processIdentity);
    if (!image || record.ref !== nativeName || record.home !== context.home || record.task !== context.task
      || record.address !== context.address || record.launchId !== context.launchId || record.nativeCommand?.nativeStore !== store
      || record.nativeLaunchProvenance?.state !== 'candidate' || record.nativeLaunchProvenance.nativeStore !== store
      || record.nativeCommand.argv[0] !== '--bg' || JSON.stringify(record.nativeCommand.argv) !== JSON.stringify(nativeArgs)) throw new Error('Owned unit producer lacks its exact staged launch tuple');
    const executable = recordVersion(image), transcript = store + '/' + nativeId + '.jsonl';
    nativeFs.writeFileSync(transcript,JSON.stringify({sessionId:nativeId})+'\\n',{mode:0o600});
    const publish = () => {
      if (!sameRecordVersion(before) || !sameRecordVersion(executable)) throw new Error('Owned unit producer generation changed');
      writeJsonAtomic(file,{...record,nativeCommand:{...record.nativeCommand,executable}},{mode:0o600});
      const binding = {harness:'claude',nativeStore:store,nativeId,process:processIdentity};
      // This verified unit producer models spawn wiring, not a native CLI creation or a dead test process.
      bindManagedNativeStart({harness:'claude',home:record.home,task:record.task,address:record.address,ref:record.ref,record:file,
        launchId:record.launchId,nativeId,transcript,deferTaskBinding:!taskExists(record.home,record.task),
        nativeProof:{version:recordVersion(file),binding,evidence:{kind:'native-session-start',source:'startup',...binding,transcript,executable}}});
    };
    if (taskExists(record.home,record.task)) withTaskLock(record.home,record.task,publish); else publish();
  }
}
if (nativeArgs[0] === 'agents') {
  process.stdout.write(listed());
  process.exit(0);
}
`;
const actualNativeId = (name) => JSON.parse(readFileSync(NATIVE_SESSIONS, 'utf8'))[name]?.id;
const stubClaude = () => path.join(BIN, process.platform === 'win32' ? 'claude.cmd' : 'claude');
const spawnWorker = (root, opts = {}) =>
  spawnRaw(root, {
    tool: { ok: true, bin: stubClaude() },
    ...opts,
  });
const { installWorktreeDeps, npmCiCommand } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href
);
const { IDENTITY_VARS } = await import(pathToFileURL(path.join(here, 'hygiene.mjs')).href);
const { claudeDriver } = await import(pathToFileURL(path.join(here, '..', 'lib', 'driver-claude.js')).href);
const store = await import(pathToFileURL(path.join(here, '..', 'lib', 'store.js')).href);
const { hostOf } = await import(pathToFileURL(path.join(here, '..', 'lib', 'host.js')).href);
const { planApprover } = await import(pathToFileURL(path.join(here, '..', 'lib', 'approver.js')).href);
const throughput = await import(pathToFileURL(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js')).href);
const { GUARD_HOOK_EVENT, managedGuardHookCommand, guardHookSettings } = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'hooks.js')).href
);
const { shellQuote } = await import(pathToFileURL(path.join(here, '..', 'dist', 'fs', 'shell.js')).href);
const WS = path.join(SB, 'ws');
mkdirSync(WS, { recursive: true });
writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');
writeHostConfig(WS, { tools: ['claude'] });
mkdirSync(path.join(WS, '.claude'), { recursive: true });
writeFileSync(
  path.join(WS, '.claude', 'settings.json'),
  JSON.stringify({
    skillOverrides: { 'unneeded-skill': 'off' },
  }),
);

await test('Standalone plugin warnings follow the declared manifest', () => {
  const standaloneHost = hostOf(WS);
  let standalonePluginDir;
  const standalonePluginOutput = capture(() => {
    standalonePluginDir = participantPluginDir(standaloneHost);
  });
  const standaloneSkills = skillsNote({
    pluginDir: standalonePluginDir,
    driver: liftHarness(standaloneHost),
  });
  assert.equal(standalonePluginDir, null);
  assert.equal(standalonePluginOutput, '');
  assert.match(standaloneSkills, /ships no workspace-skills plugin/);
  assert.doesNotMatch(standaloneSkills, /plugin directory is missing/);

  const checkedManifest = path.join(WS, '.workspace-plugin', 'manifest.json');
  const declaredPluginHost = {
    ...standaloneHost,
    pluginDir: () => path.dirname(checkedManifest),
    pluginManifestRel: () => path.relative(WS, checkedManifest),
  };
  const declaredPluginOutput = capture(() => participantPluginDir(declaredPluginHost));
  assert.equal(declaredPluginOutput.includes(checkedManifest), true);
  assert.equal(declaredPluginOutput.includes('.claude-plugin/plugin.json'), false);
});

const ORIGIN = path.join(SB, 'origin', 'orders-api.git');
const SEED = path.join(SB, 'seed');
mkdirSync(ORIGIN, { recursive: true });
mkdirSync(SEED, { recursive: true });
git(ORIGIN, 'init', '--bare', '-b', 'main');
git(SEED, 'init', '-b', 'main');
writeFileSync(path.join(SEED, 'AGENTS.md'), 'Rules of repository orders-api.\n');
writeFileSync(path.join(SEED, 'a.txt'), 'v1\n');
git(SEED, 'add', '.');
git(SEED, 'commit', '-m', 'init', '-q');
git(SEED, 'remote', 'add', 'origin', ORIGIN);
git(SEED, 'push', '-q', 'origin', 'main');
const REPO = path.join(WS, 'orders-api');
const worktreesWithStamp = (stamp) => {
  const dir = path.join(REPO, '.promptobus-worktrees');
  return (existsSync(dir) ? readdirSync(dir) : []).filter((n) => n.includes(stamp));
};
const cloneTemplate = path.join(SB, 'clone-template');
git(SB, 'clone', '--no-hardlinks', '-q', ORIGIN, cloneTemplate);
function copyClone(repo) {
  cpSync(cloneTemplate, repo, { recursive: true, errorOnExist: true, force: false });
}
copyClone(REPO);
const BRIEF = path.join(SB, 'brief.md');
writeFileSync(BRIEF, '# Add a source field to the OrderCreated event\n\nEdits to the contract and the publishing.\n');
const BIN = path.join(SB, 'bin');
mkdirSync(BIN, { recursive: true });
const PATH0 = process.env.PATH;
const claudeSays = (sessions, bgStatus = 0, version = '2.1.295 (Claude Code)', warning = '') => {
  const listing = path.join(BIN, 'agents.json');
  const nativeMap = existsSync(NATIVE_SESSIONS) ? JSON.parse(readFileSync(NATIVE_SESSIONS, 'utf8')) : {};
  writeFileSync(listing + '.tmp', JSON.stringify(listedSessions(sessions, nativeMap, process.pid)) + '\n');
  renameSync(listing + '.tmp', listing);
  stubCommand(
    BIN,
    'claude',
    `${nativeSessionFixture(sessions, bgStatus, listing)}
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(JSON.stringify(sessions))}); process.exit(0); }
process.stderr.write(${JSON.stringify(warning)});
process.stdout.write('backgrounded · sess-0001\\n');
process.exit(${bgStatus});`,
    {
      posix: `if [ "$1" = --version ]; then printf '%s\\n' ${shellQuote(version)}; exit; fi
if [ "$1" = agents ] && IFS= read -r reply < ${shellQuote(listing)}; then printf '%s' "$reply"; exit; fi`,
    },
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
};
const briefName = (stamp) => `Worker: Add a source field to the OrderCreated event (${stamp})`;
function briefSession(id, pid, stamp) {
  const name = briefName(stamp);
  claudeSays([{ id, name, state: 'working', pid }]);
  return () => {
    const actual = JSON.parse(readFileSync(NATIVE_SESSIONS, 'utf8'))[name]?.alias;
    assert.equal(actual, id, `worker ${id}: --bg receives --name ${name}`);
  };
}
const HOME = store.promptobusHome(WS, hostOf(WS));
function createTask(slug, stamp, title) {
  const id = `${slug}-${stamp}`;
  store.createTask(HOME, { id, title, slug, stamp });
  return id;
}
const TASK = 'sobytie-t20260827-120000';

await test('Interrupted journals stay unchanged during planning and cache-only refresh', async () => {
  const { planningJournal, planningTreeHash } = await import('./planning-journal.mjs');
  const coldHost = Object.create(hostOf(WS));
  const coldHome = path.join(SB, 'cold-spawn-journal');
  coldHost.promptobusHome = () => coldHome;
  const coldTask = 'cold-spawn-t20261001-000001';
  const coldEngine = planningJournal(coldHome, coldTask);
  const pendingContext = {
    status: 'preparation-required',
    requirements: [{ source: 'project checkout declaration', ref: 'example-module#stable' }],
  };
  coldHost.planParticipantContext = () => pendingContext;
  coldHost.selectParticipantContext = () => {
    throw new Error('an unresolved preview must not select files in the missing snapshot');
  };
  const coldHash = planningTreeHash(coldHome);

  const coldPlan = await planSpawn(coldHost, {
    repo: 'orders-api',
    brief: BRIEF,
    task: coldTask,
    contextPurpose: 'technical',
  });
  assert.deepEqual(coldPlan, pendingContext);
  assert.equal(coldEngine.readTask(coldTask).participants.length, 1);
  assert.equal(planningTreeHash(coldHome), coldHash);

  const cacheOnlyHost = Object.create(hostOf(WS));
  cacheOnlyHost.promptobusHome = () => coldHome;
  const cacheFile = path.join(SB, 'empty-planner-cache.json');
  cacheOnlyHost.routingPaths = () => ({ cacheFile, overlays: [] });
  let previewsWithProbes = 0;

  await assert.rejects(
    planSpawn(cacheOnlyHost, {
      repo: 'orders-api',
      brief: BRIEF,
      task: coldTask,
      prefer: 'speed',
      refresh: true,
      adapterFor: () => {
        previewsWithProbes++;
        return null;
      },
    }),
    /inventory unavailable/,
  );
  assert.equal(existsSync(cacheFile), false);
  assert.equal(previewsWithProbes, 0);
  assert.equal(planningTreeHash(coldHome), coldHash);
});

store.createTask(HOME, {
  id: TASK,
  title: 'the OrderCreated event in two services',
  slug: 'sobytie',
  stamp: 't20260827-120000',
});
const opts = { repo: 'orders-api', brief: BRIEF, task: TASK, effort: 'high' };
let plan;

await test('Worker prompt scopes paths, routing, lease and host hooks', async () => {
  plan = await planSpawn(WS, { ...opts, harness: 'claude' });
  assert.equal(plan.settings.skillOverrides?.['unneeded-skill'], 'off');

  const splitRuntimeHost = hostOf(WS);
  splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];

  const splitRuntimePlan = await planSpawn(splitRuntimeHost, { ...opts, worker: 'current-runtime' });
  assert.equal(
    splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`),
    true,
  );
  assert.equal(
    splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
    false,
  );
  assert.ok(path.isAbsolute(plan.worktreePath));
  assert.equal(plan.prompt.includes(`Your working directory is ${plan.worktreePath},`), true);
  assert.equal(
    plan.prompt.includes(
      `Allowed roots (session cwd and addDirs): ${[plan.worktreePath, ...plan.ruleDirs].join(', ')}`,
    ),
    true,
  );
  assert.equal(plan.prompt.includes(`branch ${plan.branch}`), true);
  assert.equal(
    plan.prompt.includes(
      `## Whom you may write\n\n- orchestrator (all seven types) in task ${TASK}\n\nThe bus refuses a send to any other address.`,
    ),
    true,
  );
  assert.match(plan.prompt, /prints the current list on its `you may write:` line/);
});

await test('The worker preamble receives the actual checkout and an opt-in lease', async () => {
  const preambleHost = hostOf(WS);
  const originalPreamble = preambleHost.workerPreamble;
  let preambleCtx;
  preambleHost.workerPreamble = (ctx) => {
    preambleCtx = ctx;
    return originalPreamble(ctx);
  };

  const preamblePlan = await planSpawn(preambleHost, { ...opts, worker: 'preamble-context' });
  assert.equal(preambleCtx?.worktreePath, preamblePlan.worktreePath);
  assert.equal(preamblePlan.prompt.includes(preamblePlan.worktreePath), true);
  assert.equal(plan.prompt.includes(`promptobus lease --as worker:orders-api --task ${TASK} -- <command…>`), true);
  assert.match(plan.prompt, /generic machine lease remains opt-in/);
  assert.match(plan.prompt, /not required for ordinary full suites or gates/);
  assert.equal(readFileSync(BRIEF, 'utf8').includes('lease'), false);
});

let SESSION_ID;
await test('Worker launch in the planned Git worktree', async (t) => {
  claudeSays([{ id: 'sess-0001', name: plan.name, state: 'working', pid: 4242 }]);
  const { plan: actualLift, output: lifted } = await captureLaunch(() => spawnWorker(WS, opts));
  SESSION_ID = actualNativeId(plan.name);
  const written = store.participantOf(store.readTask(HOME, TASK), 'worker:orders-api')?.metadata;

  await t.test('Worker launch records the binary, package and host versions', () => {
    assert.ok(written);

    const STUB_VERSION = '2.1.295 (Claude Code)';
    const liftProvenance =
      'promptobus copy: cli=' +
      plan.host.binPath() +
      ' package=' +
      PACKAGE_PATH +
      '@' +
      PACKAGE_VERSION +
      ' host=' +
      plan.host.version +
      ' participant=' +
      stubClaude() +
      ' version=' +
      STUB_VERSION;
    assert.equal(lifted.includes(liftProvenance), true);
    assert.equal(written?.mechanismPath, plan.host.binPath());
    assert.equal(written?.mechanismVersion, plan.host.version);
    assert.equal(written?.packagePath, PACKAGE_PATH);
    assert.equal(written?.packageVersion, PACKAGE_VERSION);
    assert.equal(written?.hostVersion, plan.host.version);
    assert.equal(written?.binaryVersion, STUB_VERSION);
  });

  await t.test('Participant metadata reconstructs the original launch and Git branch', () => {
    const reconstructed = provenanceLine(provenanceFromRecord({ ref: 'a record from another copy' }));
    assert.equal(reconstructed.includes('package=unresolved (the record does not name the copy that wrote it)'), true);
    assert.equal(reconstructed.includes(PACKAGE_PATH), false);
    assert.equal(written?.name, plan.name);
    assert.equal(plan.argv[plan.argv.indexOf('--name') + 1], plan.name);
    assert.equal(written?.worktreeName, plan.wtName);
    assert.ok(plan.branch.endsWith(plan.wtName));
    assert.match(String(written?.baseSha ?? ''), /^[0-9a-f]{40}$/);
    assert.equal(written.baseSha, git(REPO, 'rev-parse', plan.branch));
    assert.equal(written?.title, plan.workTitle);
    assert.equal(plan.name.includes(written.title), true);
    assert.equal(written?.session, SESSION_ID);
    assert.equal(written?.branch, plan.branch);
    assert.ok(plan.branch.startsWith('worktree-'));
    assert.equal(written?.worktree, plan.worktreePath);
    assert.ok(path.isAbsolute(written.worktree));
    assert.equal(existsSync(written.worktree), true);
    assert.equal(written?.repoAbs, REPO);
    assert.equal(written?.repo, 'orders-api');
    assert.equal(written?.model, 'opus');
    assert.equal(written?.effort, 'high');
    assert.equal(plan.argv.includes('--effort'), true);
    assert.equal(plan.argv[plan.argv.indexOf('--effort') + 1], 'high');
    assert.equal(typeof written?.started, 'string');
    assert.ok(!Number.isNaN(Date.parse(written.started)));
    assert.equal(git(written.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), written.branch);
    assert.equal(plan.permissionMode, 'auto');
    assert.equal(plan.argv[plan.argv.indexOf('--permission-mode') + 1], 'auto');
  });

  await t.test('The journal retains the assigned brief', () => {
    const briefKept = path.join(store.filesDir(HOME, TASK), 'brief-orders-api.md');
    assert.equal(existsSync(briefKept), true);
    assert.equal(readFileSync(briefKept, 'utf8').trim(), readFileSync(BRIEF, 'utf8').trim());
    assert.equal(lifted.includes(briefKept), true);
  });

  const workerServiceArgs = [
    '--client-file',
    actualLift.env.PROMPTOBUS_CLIENT_FILE,
    '--service-home',
    actualLift.env.PROMPTOBUS_SERVICE_HOME,
  ];
  await t.test('Secrets stay private on creation and rewrite', () => {
    const modeOf = (f) => statSync(f).mode & 0o777;
    assert.equal(modeOf(plan.mcpConfigPath), 0o600);

    const workerHttp = JSON.parse(readFileSync(plan.mcpConfigPath, 'utf8')).mcpServers.promptobus;
    assert.equal(workerHttp.headers, undefined);
    assert.equal(scriptedHttpHelperBinary(workerHttp), plan.host.binPath());
    assert.equal(
      workerHttp.headersHelper,
      [plan.host.nodePath(), ...plan.host.busArgv(['service', 'headers', ...workerServiceArgs])]
        .map(shellQuote)
        .join(' '),
    );
    assert.equal(readFileSync(plan.mcpConfigPath, 'utf8').includes(actualLift.env.PROMPTOBUS_CLIENT_TOKEN), false);
    const actualCredential = JSON.parse(readFileSync(actualLift.env.PROMPTOBUS_CLIENT_FILE, 'utf8'));
    assert.equal(actualCredential.env.PROMPTOBUS_TASK, TASK);
    chmodSync(plan.mcpConfigPath, 0o644);
    writeSecret(plan.mcpConfigPath, readFileSync(plan.mcpConfigPath, 'utf8'));
    assert.equal(modeOf(plan.mcpConfigPath), 0o600);

    const CONTROL = path.join(path.dirname(plan.settingsPath), 'control.json');
    writeFileSync(CONTROL, '{}\n');
    assert.equal(modeOf(plan.settingsPath), modeOf(CONTROL));
  });

  await t.test('The worker guard and SessionStart receive a quoted identity and scoped service arguments', () => {
    const settings = JSON.parse(readFileSync(plan.settingsPath, 'utf8'));
    const guardGroup = settings.hooks?.[GUARD_HOOK_EVENT]?.[0]?.hooks?.[0];
    const guardIdentity = { address: plan.address, taskId: plan.taskId, home: plan.home };
    const wsHost = hostOf(WS);
    assert.equal(guardGroup?.type, 'command');
    assert.equal(guardGroup?.command, managedGuardHookCommand(wsHost, guardIdentity));
    assertSessionStart(settings, guardGroup.command, workerServiceArgs);
    assert.ok(
      guardGroup?.command?.includes(
        ` --role ${shellQuote(plan.address)} --task ${shellQuote(plan.taskId)}` + ` --home ${shellQuote(plan.home)}`,
      ),
      'the participant hook command carries their identity as arguments, the layout hook does not',
    );
    assert.equal(guardHookSettings(wsHost)[GUARD_HOOK_EVENT][0].hooks[0].command.includes('--role'), false);
    assert.match(String(guardGroup?.command ?? ''), / --home '[^']*promptobus-promptobus spawn[^']*'/);
  });
});

await test('Provenance identifies the writing copy across installations', async () => {
  const otherCopy = path.join(SB, 'other-copy');
  mkdirSync(path.join(otherCopy, 'lib'), { recursive: true });
  writeFileSync(
    path.join(otherCopy, 'package.json'),
    JSON.stringify({ name: 'promptobus', version: '0.0.0-other', type: 'module' }),
  );
  writeFileSync(
    path.join(otherCopy, 'lib', 'provenance.js'),
    readFileSync(path.join(here, '..', 'lib', 'provenance.js')),
  );

  const copied = await import(pathToFileURL(path.join(otherCopy, 'lib', 'provenance.js')).href);
  const copiedLine = copied.provenanceLine(
    copied.launchProvenance(
      { version: '0.0.0-other', binPath: () => '/stand/promptobus.js' },
      { bin: '/stand/claude', version: null },
    ),
  );
  assert.equal(copiedLine.includes(' package=' + path.join(otherCopy, 'package.json') + '@0.0.0-other'), true);
  assert.equal(copiedLine.includes(PACKAGE_PATH), false);
});

await test('An explicit permission mode overrides auto for one worker', async () => {
  const bypass = await planSpawn(WS, { ...opts, worker: 'bypass', permissionMode: 'bypassPermissions' });
  assert.equal(bypass.permissionMode, 'bypassPermissions');
  assert.equal(bypass.argv[bypass.argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
});

await test(
  'An unwritable journal costs the brief but leaves the worker running',
  { skip: process.platform === 'win32' && 'Windows directory permissions cannot model a denied write with chmod' },
  async (t) => {
    const RO_TASK = createTask('readonly', 't20260902-110000', 'a files folder that cannot be written');
    const roOpts = { repo: 'orders-api', brief: BRIEF, task: RO_TASK, worker: 'kept' };
    const checkReadonlyName = briefSession('sess-ro', 4711, '0902-1100');
    resetCliCaches();
    const roFiles = store.filesDir(HOME, RO_TASK);
    chmodSync(roFiles, 0o500);
    t.after(() => {
      chmodSync(roFiles, 0o700);
      resetCliCaches();
      claudeSays([{ id: SESSION_ID, name: plan.name, state: 'working', pid: 4242 }]);
    });
    const roText = await capture(() => spawnWorker(WS, roOpts));
    checkReadonlyName();

    assert.match(roText, /the brief was not kept: /);
    assert.match(roText, /the participant is up, spawn is not rolled back for this/);

    assert.match(roText, /backgrounded/);
    assert.equal(existsSync(path.join(roFiles, 'brief-kept.md')), false);
  },
);

const CLI = path.join(here, '..', 'bin', 'promptobus.js');
const cliRun = (args, env = {}) =>
  runCli(WS, args, { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}`, ...env });
const spawnArgs = ['spawn', '--repo', 'orders-api', '--brief', BRIEF, '--task', TASK];
const setStatus = (id, status) => {
  const file = store.taskFile(HOME, id);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status }, null, 2) + '\n');
};
const spawnRun = (options, env = { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` }) =>
  runRole('spawn', WS, options, env);

await test('CLI help distinguishes worker and teamlead permission modes', () => {
  const launchHelp = cliRun(['--help']);
  const workerHelp = launchHelp.text.split('spawn --repo')[1]?.split('spawn --teamlead')[0] ?? '';
  assert.equal(launchHelp.status, 0, launchHelp.text);
  assert.equal(workerHelp.includes('Codex worker permission modes: read-only, workspace-write;'), true);
  assert.equal(workerHelp.includes('full-access'), false);
  assert.match(launchHelp.text, /A Codex teamlead also takes --permission-mode full-access/);
});
const emptyBrief = path.join(SB, 'empty-brief.md');
writeFileSync(emptyBrief, '');
for (const [condition, args, reason] of [
  ['missing', [], /needed --brief/],
  ['nonexistent', ['--brief', path.join(SB, 'net-briefa.md')], /no assignment file/],
  ['empty', ['--brief', emptyBrief], /assignment file is empty/],
]) {
  await test(`CLI refuses a ${condition} brief before launch`, () => {
    const result = cliRun(['spawn', '--repo', 'orders-api', ...args, '--dry-run']);
    assertCliRefusal(result);
    assert.match(result.text, reason);
  });
}
await test('CLI refuses the removed wait command without suggesting it again', () => {
  const goneSub = cliRun(['wait', '--timeout', '10m'], {
    PROMPTOBUS_HOME: HOME,
    PROMPTOBUS_TASK: TASK,
    PROMPTOBUS_ROLE: 'orchestrator',
  });
  assertCliRefusal(goneSub);
  assert.match(goneSub.text, /unknown command "wait"/);
  assert.doesNotMatch(goneSub.text, /promptobus wait/);
});

await test('CLI refuses a zero-day cleanup window', () => {
  const badOlderThan = cliRun(['done', '--older-than', '0d']);
  assertCliRefusal(badOlderThan);
  assert.match(badOlderThan.text, /--older-than <days>/);
});

await test('CLI reports unsupported worker effort', () => {
  const badEffort = cliRun(['promptobus', ...spawnArgs, '--worker', 'bad-effort', '--effort', 'turbo', '--dry-run']);
  assertCliRefusal(badEffort);
  assert.match(badEffort.text, /--effort: unknown value "turbo"/);
});

await test('CLI reports the allowed permission modes', () => {
  const badMode = cliRun([
    'promptobus',
    ...spawnArgs,
    '--worker',
    'bad-mode',
    '--permission-mode',
    'svoy',
    '--dry-run',
  ]);
  assertCliRefusal(badMode);
  assert.match(badMode.text, /--permission-mode: unknown value "svoy"/);
  assert.match(badMode.text, /bypassPermissions/);
});

await test('CLI rejects permission modes unavailable to Codex', (t) => {
  writeHostConfig(WS, { tools: ['claude', 'codex'] });
  t.after(() => writeHostConfig(WS, { tools: ['claude'] }));

  const codexWorkerMode = cliRun([
    ...spawnArgs,
    '--harness',
    'codex',
    '--worker',
    'bad-codex-mode',
    '--permission-mode',
    'full-access',
    '--dry-run',
  ]);
  assertCliRefusal(codexWorkerMode);
  assert.equal(
    codexWorkerMode.text.includes(
      '--permission-mode: unknown value "full-access" — allowed: read-only, workspace-write',
    ),
    true,
  );
  assert.ok(!store.participantOf(store.readTask(HOME, TASK), 'worker:bad-codex-mode'));
});

await test('CLI refuses invalid worker names and foreign roles', () => {
  const badWorker = cliRun(['promptobus', ...spawnArgs, '--worker', '!!!', '--dry-run']);
  assertCliRefusal(badWorker);
  assert.match(badWorker.text, /--worker "!!!" does not yield a worker name/);
  for (const role of ['reviewer', 'approver']) {
    const reservedWorker = cliRun(['promptobus', ...spawnArgs, '--worker', `${role}-orders-api`, '--dry-run']);
    assertCliRefusal(reservedWorker);
    assert.notEqual(reservedWorker.status, 0);
    assert.equal(reservedWorker.text.includes(`prefix is taken by the ${role}`), true);
  }
});

await test('CLI refuses a missing task journal', () => {
  const missingSpawnTask = cliRun([
    'promptobus',
    'spawn',
    '--repo',
    'orders-api',
    '--brief',
    BRIEF,
    '--task',
    'net-takoy-bl394',
    '--dry-run',
  ]);
  assertCliRefusal(missingSpawnTask);
  assert.match(missingSpawnTask.text, /task net-takoy-bl394 does not exist/);
});

await test('CLI refuses a closed task journal', () => {
  const DONE_TASK = createTask('bl-394-zakryta', 't20260831-120000', 'closed task ');
  store.closeTask(HOME, DONE_TASK);

  const closedSpawnTask = cliRun([
    'promptobus',
    'spawn',
    '--repo',
    'orders-api',
    '--brief',
    BRIEF,
    '--task',
    DONE_TASK,
    '--dry-run',
  ]);
  assertCliRefusal(closedSpawnTask);
  assert.match(closedSpawnTask.text, /task bl-394-zakryta-t20260831-120000 is closed/);
});

await test('Task title reaches a new task while the slice keeps its own name', (t) => {
  const activeNow = store.activeTasks(HOME).map((t) => t.id);
  for (const id of activeNow) setStatus(id, 'done');
  t.after(() => {
    for (const id of activeNow) setStatus(id, 'active');
  });
  const cliDry = spawnSync(
    process.execPath,
    [
      CLI,
      'promptobus',
      'spawn',
      '--repo',
      'orders-api',
      '--brief',
      BRIEF,
      '--task-title',
      'Backlog run: spawn, wait, resolve',
      '--dry-run',
    ],
    { encoding: 'utf8', cwd: WS, env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
  );

  const cliText = `${cliDry.stdout}${cliDry.stderr}`;
  assert.equal(cliDry.status, 0);
  assert.match(cliText, /will be created: Backlog run: spawn, wait, resolve/);
  assert.match(cliText, /Worker: Add a source field to the OrderCreated event/);
});

await test('Task selection and title changes respect ownership', async (t) => {
  const GUARD_TASK = 'bl-232-chuzhaya-t20260828-123535';
  const GUARD_TITLE = 'Run 0828c: reference, loop liveness, rules';
  store.createTask(HOME, {
    id: GUARD_TASK,
    title: GUARD_TITLE,
    adapter: { slug: 'bl-232-chuzhaya', stamp: 't20260828-123535', titleExplicit: true },
    owner: 'sess-hozyain',
  });
  const guardOthers = store
    .activeTasks(HOME)
    .map((t) => t.id)
    .filter((id) => id !== GUARD_TASK);
  for (const id of guardOthers) setStatus(id, 'done');
  t.after(() => {
    for (const id of guardOthers) setStatus(id, 'active');
  });
  const guardRun = (session, ...args) =>
    cliRun(['spawn', '--repo', 'orders-api', '--brief', BRIEF, ...args], { CLAUDE_CODE_SESSION_ID: session });
  await t.test('Dry-run accepts a null address without rewriting the task', () => {
    const unaddressedFile = store.taskFile(HOME, GUARD_TASK);
    const unaddressedTask = JSON.parse(readFileSync(unaddressedFile, 'utf8'));
    const unaddressedRecord = store.participantRecord('worker:unaddressed', { repo: 'other/repo' });
    unaddressedRecord.metadata.address = null;
    unaddressedTask.participants.push(unaddressedRecord);
    writeFileSync(unaddressedFile, JSON.stringify(unaddressedTask, null, 2) + '\n');
    for (const workerArgs of [[], ['--worker', 'named']]) {
      const unaddressedRun = guardRun('sess-hozyain', ...workerArgs, '--dry-run');
      assert.equal(
        unaddressedRun.status,
        0,
        `spawn: the sole active task tolerates a null participant address (${workerArgs.length ? 'explicit' : 'automatic'} worker)`,
      );
      assert.equal(unaddressedRun.text.includes(GUARD_TASK), true);
      assert.doesNotMatch(unaddressedRun.text, /TypeError|\n\s+at /);
    }
    assert.equal(readFileSync(unaddressedFile, 'utf8'), JSON.stringify(unaddressedTask, null, 2) + '\n');
  });
  await t.test('A foreign session receives the ownership refusal and recovery commands', () => {
    const foreignRun = guardRun('sess-gost', '--dry-run');
    assertCliRefusal(foreignRun);
    assert.match(foreignRun.text, /sess-hozyain/);
    assert.match(foreignRun.text, /sess-gost/);
    assert.equal(foreignRun.text.includes(GUARD_TITLE), true);
    assert.equal(foreignRun.text.includes(`--task ${GUARD_TASK}`), true);
    assert.match(foreignRun.text, /mailbox \{claim: true\}/);
    assert.match(foreignRun.text, /spawn with --new-task/);
    assert.equal(foreignRun.text.includes(`that track's messages`), true);
    assert.match(foreignRun.text, /finished by its owner/);
  });
  await t.test('An explicit fork requires a new task without --task', () => {
    const forkRun = guardRun('sess-gost', '--new-task', '--worker', 'fork', '--dry-run');
    assert.equal(forkRun.status, 0, forkRun.text);
    assert.match(forkRun.text, /will be created:/);
    assert.equal(forkRun.text.includes(`task: ${GUARD_TASK}`), false);

    const incompatibleNewTask = guardRun('sess-gost', '--new-task', '--task', GUARD_TASK, '--dry-run');
    assertCliRefusal(incompatibleNewTask);
    assert.match(incompatibleNewTask.text, /--new-task is incompatible with --task/);
  });
  store.bindSession(HOME, GUARD_TASK, 'sess-hozyain');
  await t.test('A bound owner must finish its task before opening another', () => {
    const boundNewTask = guardRun('sess-hozyain', '--new-task', '--dry-run');
    assertCliRefusal(boundNewTask);
    assert.equal(boundNewTask.text.includes(GUARD_TASK), true);
    assert.match(boundNewTask.text, /promptobus done/);
    assert.match(boundNewTask.text, /another session/);
  });
  const SECOND_ACTIVE = 'bl-389-vtoraya-t20260831-120000';
  store.createTask(HOME, {
    id: SECOND_ACTIVE,
    title: 'a second active task',
    slug: 'bl-389-vtoraya',
    stamp: 't20260831-120000',
    owner: 'sess-drugaya',
  });
  await t.test('Only spawn creates a new task automatically with multiple candidates', () => {
    const automaticNewTask = guardRun('sess-bez-privyazki', '--worker', 'avto', '--dry-run');
    assert.equal(automaticNewTask.status, 0, automaticNewTask.text);
    assert.match(automaticNewTask.text, /will be created:/);
    assert.equal(automaticNewTask.text.includes(`task: ${GUARD_TASK}`), false);
    assert.equal(automaticNewTask.text.includes(`task: ${SECOND_ACTIVE}`), false);

    const manyForOtherCommands = cliRun(['done'], { CLAUDE_CODE_SESSION_ID: 'sess-bez-privyazki' });
    assertCliRefusal(manyForOtherCommands);
    assert.equal(manyForOtherCommands.text.includes(GUARD_TASK), true);
    assert.equal(manyForOtherCommands.text.includes(SECOND_ACTIVE), true);
    assert.match(manyForOtherCommands.text, /promptobus spawn --new-task/);
  });
  await t.test('A guest cannot rename the pinned task', () => {
    const keptRun = guardRun(
      'sess-gost',
      '--task',
      GUARD_TASK,
      '--worker',
      'yavno',
      '--task-title',
      'TASK-1024: refresh flags in orders-api',
      '--dry-run',
    );
    assert.equal(keptRun.status, 0, keptRun.text);
    assert.match(keptRun.text, /--task-title ignored/);
    assert.equal(keptRun.text.includes(GUARD_TITLE), true);
    assert.doesNotMatch(keptRun.text, /will be renamed/);
    assert.equal(store.readTask(HOME, GUARD_TASK).title, GUARD_TITLE);
  });
  await t.test('The owner can preview a title change without writing it', () => {
    const RESTAMP_TITLE = 'Run 0828c: reference and loop liveness';

    const stampRun = guardRun(
      'sess-hozyain',
      '--task',
      GUARD_TASK,
      '--worker',
      'peresh',
      '--task-title',
      RESTAMP_TITLE,
      '--dry-run',
    );
    assert.equal(stampRun.status, 0, stampRun.text);
    assert.equal(stampRun.text.includes(`will be renamed: ${RESTAMP_TITLE}`), true);
    assert.doesNotMatch(stampRun.text, /--task-title ignored/);
    assert.equal(store.readTask(HOME, GUARD_TASK).title, GUARD_TITLE);
  });
  store.closeTask(HOME, GUARD_TASK);
  store.closeTask(HOME, SECOND_ACTIVE);

  const afterClosedBinding = guardRun('sess-hozyain', '--dry-run');
  assert.equal(afterClosedBinding.status, 0, afterClosedBinding.text);
  assert.match(afterClosedBinding.text, /will be created:/);
});

await test('A missing repository refusal names the requested repository', async () => {
  const missingRepo = await planSpawn(WS, { repo: 'no-such-repo', brief: BRIEF }).then(
    () => '',
    (e) => e.message,
  );
  assert.match(missingRepo, /was not found on disk/);
  assert.equal(missingRepo.includes('no-such-repo'), true);
  assert.equal(missingRepo.includes('[object Object]'), false);
});

await test('Concurrent track additions survive the participant write', async () => {
  const BRIEF2 = path.join(SB, 'brief2.md');
  writeFileSync(BRIEF2, '# Repo name resolution\n\nThe second line of the same run.\n');
  const opts2 = { repo: 'orders-api', brief: BRIEF2, task: TASK, worker: 'resolve' };
  const plan2 = await planSpawn(WS, opts2);
  claudeSays([
    { id: SESSION_ID, name: plan.name, state: 'working', pid: 4242 },
    { id: 'sess-0002', name: plan2.name, state: 'working', pid: 4243 },
  ]);
  store.upsertParticipant(
    HOME,
    TASK,
    store.participantRecord('worker:sosed', {
      harness: 'claude',
      repo: 'orders-api',
      title: 'Neighbour line',
      name: 'Worker: Neighbour line (0827-1200)',
    }),
  );
  await quiet(() => spawnWorker(WS, opts2));
  assert.equal(
    store.readTask(HOME, TASK).title,
    'Add a source field to the OrderCreated event · Neighbour line · Repo name resolution',
  );
  assert.equal(store.readTask(HOME, TASK).title.includes('Neighbour line'), true);
  assert.equal(plan2.retitle.preview.includes('Neighbour line'), false);
  assert.equal(store.readTask(HOME, TASK).adapter.titleExplicit, undefined);
  assert.equal(store.participantOf(store.readTask(HOME, TASK), 'worker:orders-api').metadata.name, plan.name);
  assert.equal(store.participantOf(store.readTask(HOME, TASK), 'worker:resolve').metadata.name, plan2.name);
});

await test('Old Claude versions fail before a journal or worktree write', () => {
  const OLD_TASK = createTask('staryy', 't20260827-140000', 'spawn on an old binary');
  claudeSays([], 0, '2.1.100 (Claude Code)');

  const oldRun = spawnRun({
    repo: 'orders-api',
    brief: BRIEF,
    task: OLD_TASK,
    worker: 'staryy',
    tool: { ...oldClaudeTool, version: '2.1.100' },
  });
  assertOldClaude('worker', oldRun);
  const oldText = `${oldRun.stdout}${oldRun.stderr}`;
  assert.equal((oldText.match(/found version 2\.1\.100/g) ?? []).length, 1);
  assert.ok(
    !store.readTask(HOME, OLD_TASK).participants.some((p) => store.addressOf(p) === 'worker:staryy'),
    'nothing is opened on disk — neither a participant nor a worktree',
  );
  assert.equal(worktreesWithStamp('t20260827-140000').length, 0);
});

await test('Requested effort survives unsupported and ignored effort diagnostics', async (t) => {
  const ULTRA_TASK = createTask('ultracode', 't20260828-170000', 'requested effort reporting');
  const ignoreEffortWarning =
    "Warning: Unknown --effort value 'ultracode' — ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.";
  for (const [worker, status, output] of [
    ['ultra-warning', 0, ignoreEffortWarning],
    ['ultra-reject', 2, 'error: unsupported --effort ultracode'],
    ['ultra-ack', 0, 'effort acknowledged: ultracode'],
  ]) {
    await t.test(worker, async () => {
      claudeSays([], 0, '2.1.295 (Claude Code)');
      const request = { repo: 'orders-api', brief: BRIEF, task: ULTRA_TASK, worker, effort: 'ultracode' };
      const planned = await planSpawn(WS, request);
      claudeSays(
        [{ id: `sess-${worker}`, name: planned.name, state: 'working', pid: 4246 }],
        status,
        '2.1.295 (Claude Code)',
        output,
      );
      const actual = spawnRun(request);
      const text = `${actual.stdout}${actual.stderr}`;
      assert.ok(
        status === 0 ? actual.status === 0 : actual.status !== 0,
        `Claude actual ${worker} output and exit remain visible`,
      );
      assert.equal(text.includes(output), true);
      assert.doesNotMatch(
        text,
        /effective(?: effort)?[:= ]+ultracode/i,
        `Claude ${worker} never reports requested ultracode as effective`,
      );
      if (status === 0) {
        const participant = store.participantOf(store.readTask(HOME, ULTRA_TASK), `worker:${worker}`);
        assert.equal(
          participant?.metadata?.effort,
          'ultracode',
          `Claude ${worker} metadata retains the requested effort and argv`,
        );
        assert.equal(planned.argv[planned.argv.indexOf('--effort') + 1], 'ultracode');
      }
    });
  }

  const requestedDryRun = spawnRun({
    repo: 'orders-api',
    brief: BRIEF,
    task: ULTRA_TASK,
    worker: 'ultra-dry',
    effort: 'ultracode',
    dryRun: true,
  });
  assert.equal(requestedDryRun.status, 0);
  assert.match(String(`${requestedDryRun.stdout}${requestedDryRun.stderr}`), /requested effort: ultracode/);
});

await test('Only the binary chosen by the host may launch', () => {
  const GITONLY = path.join(SB, 'gitonly');
  mkdirSync(GITONLY, { recursive: true });
  symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), path.join(GITONLY, 'git'));
  const FOUND_TASK = createTask('naydennyy', 't20260827-150000', 'spawn with a binary outside PATH');

  const assertFound = briefSession('sess-0003', 4244, '0827-1500');
  const offPathBin = path.join(SB, 'off-path');
  const sessions = [{ id: 'sess-0003', name: briefName('0827-1500'), state: 'working', pid: 4244 }];
  stubCommand(
    offPathBin,
    'claude',
    `${nativeSessionFixture(sessions)}
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(JSON.stringify(sessions))}); process.exit(0); }
process.stdout.write('backgrounded · ' + nativeId + '\\n');`,
  );
  const foundBin = path.join(offPathBin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  const foundNote = `claude not found in PATH — taken from ${offPathBin}`;
  const foundEnv = { ...process.env, PATH: GITONLY };
  ownedServiceFixture(foundEnv);

  const foundRun = spawnRun(
    {
      repo: 'orders-api',
      brief: BRIEF,
      task: FOUND_TASK,
      worker: 'naydennyy',
      tool: { ok: true, bin: foundBin, note: foundNote },
    },
    foundEnv,
  );
  const foundText = `${foundRun.stdout}${foundRun.stderr}`;
  assert.equal(foundRun.status, 0, foundText);
  assertFound();
  assert.ok(
    store.readTask(HOME, FOUND_TASK).participants.some((p) => store.addressOf(p) === 'worker:naydennyy'),
    `the binary is not on PATH — spawn lifts the worker with the absolute bin from HostToolBin`,
  );
  assert.equal(foundText.includes(offPathBin), true);
  assert.match(foundText, /not found in PATH/);

  const NONE_TASK = createTask('nekem', 't20260827-160000', 'spawn without a binary');
  const noneReason = 'claude: not found in PATH. Install: npm install -g @anthropic-ai/claude-code';

  const noneRun = spawnRun(
    {
      repo: 'orders-api',
      brief: BRIEF,
      task: NONE_TASK,
      worker: 'nekem',
      tool: { ok: false, reason: noneReason },
    },
    { ...process.env, PATH: GITONLY },
  );
  const noneText = `${noneRun.stdout}${noneRun.stderr}`;
  assert.equal(noneRun.status, 1);
  assert.equal(noneText.includes(noneReason), true);
  assert.ok(
    !store.readTask(HOME, NONE_TASK).participants.some((p) => store.addressOf(p) === 'worker:nekem'),
    'a no-binary refusal leaves nothing on disk',
  );
  claudeSays([], 0);
});

await test('Failed launch leaves a retryable record and worktree without a saved brief', async () => {
  const FAIL_TASK = createTask('sboy', 't20260827-130000', 'a spawn that did not come up');
  claudeSays([], 3);

  const failed = spawnRun({ repo: 'orders-api', brief: BRIEF, task: FAIL_TASK, worker: 'sboy' });
  const failText = `${failed.stdout}${failed.stderr}`;
  assert.equal(failed.status, 1, failText);
  assert.match(failText, /claude --bg exited with code 3/);

  const afterFail = store.participantOf(store.readTask(HOME, FAIL_TASK), 'worker:sboy')?.metadata;
  assert.ok(afterFail);
  assert.ok(afterFail.worktreeName);
  assert.ok(afterFail.branch);
  assert.ok(Object.hasOwn(afterFail, 'session'));
  assert.equal(afterFail.session, null);
  assert.ok(!Object.hasOwn(afterFail, 'sessionId'));
  assert.match(failText, /repeat spawn with the same command/);

  const failedWt = afterFail?.worktree;
  assert.ok(failedWt);
  assert.equal(existsSync(failedWt), true);

  const failedFiles = readdirSync(store.filesDir(HOME, FAIL_TASK)).filter((n) => n.startsWith('brief-'));
  assert.equal(failedFiles.length, 0);

  const retry = await planSpawn(WS, {
    repo: 'orders-api',
    brief: BRIEF,
    task: FAIL_TASK,
    worker: 'sboy',
    sessions: [],
  });
  assert.ok(retry);
  assert.equal(retry.worktreePath, failedWt);
  assert.equal(retry.branch, afterFail.branch);
});

await test('Preview quotes paths without probing versions and launch probes once', async () => {
  const PROBE_MARK = path.join(SB, 'probe-calls.log');
  const DRY_TASK = createTask('suhoy', 't20260828-160000', 'a dry spawn');

  const dryPlan = await planSpawn(WS, { repo: 'orders-api', brief: BRIEF, task: DRY_TASK, worker: 'suhoy' });
  const drySessions = JSON.stringify([{ id: 'sess-dry', name: dryPlan.name, state: 'working', pid: 4245 }]);
  stubCommand(
    BIN,
    'claude',
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(PROBE_MARK)}, args.join(' ') + '\\n');
${nativeSessionFixture(JSON.parse(drySessions))}
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(drySessions)}); process.exit(0); }
process.stdout.write('backgrounded · sess-dry\\n');`,
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;

  const dryOut = await capture(() =>
    spawnWorker(WS, {
      repo: 'orders-api',
      brief: BRIEF,
      task: DRY_TASK,
      worker: 'suhoy',
      dryRun: true,
    }),
  );
  assert.equal(existsSync(PROBE_MARK), false);
  assert.match(dryOut, /version was not checked: dry-run/);

  const dryCmd = dryOut.split('\n').find((l) => l.includes('&& claude ')) ?? '';
  assert.equal(dryCmd.includes(`'${dryPlan.name}'`), true);
  assert.equal(dryPlan.cwd.includes(' '), true);
  assert.equal(dryCmd.includes(`cd '${dryPlan.cwd}' && claude `), true);
  await quiet(() => spawnWorker(WS, { repo: 'orders-api', brief: BRIEF, task: DRY_TASK, worker: 'suhoy' }));
  const probeLog = existsSync(PROBE_MARK) ? readFileSync(PROBE_MARK, 'utf8') : '';
  assert.equal((probeLog.match(/^--version$/gm) ?? []).length, 1);
  assert.match(probeLog, /agents/);
});

await test('A silent launch cannot claim a confirmed session', () => {
  const SILENT_TASK = createTask('tihiy', 't20260829-110000', 'spawn with a silent daemon failure');
  claudeSays([], 0);

  const silent = spawnRun({
    repo: 'orders-api',
    brief: BRIEF,
    task: SILENT_TASK,
    worker: 'tihiy',
    awaitOptions: { tries: 2, delayMs: 1 },
  });
  const silentText = `${silent.stdout}${silent.stderr}`;
  assert.equal(silent.status, 1);
  assert.match(silentText, /claude --bg reported success, but there is no live session .* — worker was NOT started/);
  assert.doesNotMatch(silentText, /worker worker:tihiy lifted/);
  assert.match(silentText, /repeat spawn with the same command/);
  assert.match(silentText, /There will be no messages from this address/);

  const silentWorker = store.participantOf(store.readTask(HOME, SILENT_TASK), 'worker:tihiy')?.metadata;
  assert.ok(silentWorker);
  assert.ok(Object.hasOwn(silentWorker, 'session'));
  assert.equal(silentWorker.session, null);
  assert.ok(!Object.hasOwn(silentWorker, 'sessionId'));
});

await test('Replacing a dismissed worker uses the new brief and the same ordered rules in preview and launch', async (t) => {
  const TASK453 = 'povtor-t20260902-100000';
  const TITLE_OLD = ' Moving store into a package';
  const TITLE_NEW = '   Recover and the race stand';
  const TITLE_NEW_STORED = 'Recover and the race stand';
  store.createTask(HOME, { id: TASK453, title: TITLE_OLD, slug: 'povtor', stamp: 't20260902-100000' });
  const BRIEF_OLD = path.join(SB, 'brief-406.md');
  writeFileSync(BRIEF_OLD, `# ${TITLE_OLD}\n\nMoving the bus into a nested package.\n`);
  const BRIEF_NEW = path.join(SB, 'brief-447.md');
  writeFileSync(BRIEF_NEW, `# ${TITLE_NEW}\n\nJournal recover and the race stand.\n`);
  const optsOld453 = { repo: 'orders-api', brief: BRIEF_OLD, task: TASK453, worker: 'store' };
  const oldName = 'Worker: Moving store into a package (0902-1000)';
  claudeSays([{ id: 'sess-0406', name: oldName, state: 'working', pid: 4406 }]);
  resetCliCaches();
  const oldLaunch = await quiet(() => spawnWorker(WS, optsOld453));
  assert.equal(oldLaunch.name, oldName);
  assert.ok(actualNativeId(oldName));

  const staleSidecar453 = throughput.throughputSidecarFile(HOME, TASK453, 'worker:store');
  throughput.appendThroughputObservation(HOME, TASK453, 'worker:store', { output_tokens: 17 });
  store.dismissParticipant(HOME, TASK453, 'worker:store');
  claudeSays([]);
  resetCliCaches();
  const optsNew453 = { repo: 'orders-api', brief: BRIEF_NEW, task: TASK453, worker: 'store', sessions: {} };
  const rulesHost = hostOf(WS, { config: { rules: ['AGENTS.md'] } });
  const rulesOptions = { ...optsNew453, harness: 'claude' };
  const dry453 = await capture(() => spawnWorker(rulesHost, { ...rulesOptions, dryRun: true }));
  resetCliCaches();
  const planNew453 = await planSpawn(rulesHost, rulesOptions);
  await assertRole('worker:store', rulesOptions.harness, planNew453);
  claudeSays([{ id: 'sess-0447', name: planNew453.name, state: 'working', pid: 4447 }]);
  resetCliCaches();
  const live453 = await capture(() => spawnWorker(rulesHost, rulesOptions));
  const backRec = store.participantOf(store.readTask(HOME, TASK453), 'worker:store');
  const back = backRec?.metadata;
  const reusedSidecar = throughput.throughputSidecarFile(HOME, TASK453, 'worker:store');
  assert.equal(existsSync(reusedSidecar), true);
  assert.equal(throughput.readThroughputSidecar(HOME, TASK453, 'worker:store'), null);
  await t.test('Worker rules agree across plan, preview and launch', () => {
    const workerRule = path.join(back.worktree, 'AGENTS.md');
    const expectedWorkerRules = [workerRule, path.join(WS, 'AGENTS.md')];
    assertRules('worker', expectedWorkerRules, planNew453, dry453, live453);
    assert.ok(existsSync(workerRule));
  });
  await t.test('An unwritable telemetry sidecar warns without rolling back launch', async (t) => {
    store.dismissParticipant(HOME, TASK453, 'worker:store');
    throughput.appendThroughputObservation(HOME, TASK453, 'worker:store', { output_tokens: 19 });
    chmodSync(staleSidecar453, 0o400);
    claudeSays([{ id: 'sess-0447b', name: planNew453.name, state: 'working', pid: 4448 }]);
    resetCliCaches();
    t.after(() => chmodSync(staleSidecar453, 0o600));
    const unwritableLiftOut = await capture(() => spawnWorker(WS, optsNew453));
    assert.equal(unwritableLiftOut.includes(`${staleSidecar453}: could not clear throughput sidecar`), true);
    assert.equal(
      store.participantOf(store.readTask(HOME, TASK453), 'worker:store')?.sessionRef,
      store.participantOf(store.readTask(HOME, TASK453), 'worker:store')?.metadata?.name,
    );
  });
  assert.equal(back?.title, TITLE_NEW_STORED);
  assert.ok(back?.name?.includes(TITLE_NEW_STORED));
  assert.ok(!back?.name?.includes('Moving store'));
  assert.equal(backRec?.sessionRef, back?.name);
  assert.equal(back?.name, planNew453.name);
  assert.equal(store.readTask(HOME, TASK453).title, TITLE_NEW_STORED);

  const briefFirst = path.join(store.filesDir(HOME, TASK453), 'brief-store.md');
  const briefSecond = path.join(store.filesDir(HOME, TASK453), 'brief-store-2.md');
  assert.equal(existsSync(briefFirst), true);
  assert.equal(existsSync(briefSecond), true);
  assert.equal(readFileSync(briefFirst, 'utf8').trim(), readFileSync(BRIEF_OLD, 'utf8').trim());
  assert.equal(readFileSync(briefSecond, 'utf8').trim(), readFileSync(BRIEF_NEW, 'utf8').trim());
  assert.equal(dry453.includes(`session: "${back?.name}"`), true);
  assert.equal(dry453.includes(`will be renamed: ${TITLE_NEW_STORED}`), true);
});

await test('The launched worker receives its own scoped HTTP identity', async () => {
  const TASK426 = 'storozh-t20260902-140000';
  store.createTask(HOME, { id: TASK426, title: 'participant guard', slug: 'storozh', stamp: 't20260902-140000' });
  const ENV_MARK = path.join(SB, 'seen-env.json');
  const opts426 = { repo: 'orders-api', brief: BRIEF, task: TASK426, worker: 'storozh' };
  const plan426 = await planSpawn(WS, opts426);
  const sessions426 = JSON.stringify([{ id: 'sess-0426', name: plan426.name, state: 'working', pid: 4426 }]);
  stubCommand(
    BIN,
    'claude',
    `${nativeSessionFixture(JSON.parse(sessions426))}
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(sessions426)}); process.exit(0); }
writeFileSync(${JSON.stringify(ENV_MARK)}, JSON.stringify({
  role: process.env.PROMPTOBUS_ROLE ?? null,
  task: process.env.PROMPTOBUS_TASK ?? null,
  home: process.env.PROMPTOBUS_HOME ?? null,
}));
process.stdout.write('backgrounded · sess-0426\\n');`,
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
  resetCliCaches();
  await quiet(() => spawnWorker(WS, opts426));
  const seenEnv = existsSync(ENV_MARK) ? JSON.parse(readFileSync(ENV_MARK, 'utf8')) : null;
  assert.notEqual(seenEnv, null);
  assert.equal(seenEnv.role, plan426.address);
  assert.equal(seenEnv.task, TASK426);
  assert.equal(seenEnv.home, HOME);
  assert.ok(
    IDENTITY_VARS.every((name) => !(name in plan426.env)),
    'the pure preview plan carries no actual HTTP launch identity',
  );
  assert.equal(
    JSON.parse(readFileSync(plan426.settingsPath, 'utf8')).hooks?.[
      GUARD_HOOK_EVENT
    ]?.[0]?.hooks?.[0]?.command?.includes(
      ` --role ${shellQuote(plan426.address)} --task ${shellQuote(TASK426)}` + ` --home ${shellQuote(HOME)}`,
    ),
    true,
  );
});

const NPM_MARK = path.join(SB, 'npm-calls.log');
const npmSays = (status = 0, { stdout = '', stderr = '' } = {}) => {
  stubCommand(
    BIN,
    'npm',
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(NPM_MARK)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
${stdout ? `process.stdout.write(${JSON.stringify(stdout)});` : ''}
${stderr ? `process.stderr.write(${JSON.stringify(stderr)});` : ''}
process.exit(${status});`,
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
};
const npmCalls = () =>
  (existsSync(NPM_MARK) ? readFileSync(NPM_MARK, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const clearNpm = () => {
  if (existsSync(NPM_MARK)) rmSync(NPM_MARK);
};
function writeLockedPackage(repo, name) {
  const lock = { name, lockfileVersion: 3, requires: true, packages: {} };
  writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({ name, private: true })}\n`);
  writeFileSync(path.join(repo, 'package-lock.json'), `${JSON.stringify(lock)}\n`);
}
const NODE_REPO = path.join(WS, 'node-svc');
copyClone(NODE_REPO);
writeLockedPackage(NODE_REPO, 'node-svc');
writeFileSync(path.join(NODE_REPO, '.gitignore'), 'node_modules\n');
git(NODE_REPO, 'add', '.');
git(NODE_REPO, 'commit', '-m', 'lock', '-q');
const BARE_REPO = path.join(WS, 'node-bare');
copyClone(BARE_REPO);
writeLockedPackage(BARE_REPO, 'node-bare');
git(BARE_REPO, 'add', '.');
git(BARE_REPO, 'commit', '-m', 'lock without ignore', '-q');
const DEPS_TASK = createTask('deps', 't20260903-180000', 'worktree dependencies');
const optsLock = { repo: 'node-svc', brief: BRIEF, task: DEPS_TASK, worker: 'withlock' };

await test('A locked checkout installs once and survives reuse', async () => {
  clearNpm();
  npmSays(0, { stdout: 'added 1 package in 12ms\n' });

  const planLock = await planSpawn(WS, optsLock);
  assert.equal(
    planLock.prompt.includes(
      `Worktree dependencies: package-lock.json is present; a fresh spawn will run ${npmCiCommand()} before writing launch files.`,
    ),
    true,
  );
  claudeSays([{ id: 'sess-lock', name: planLock.name, state: 'working', pid: 4501 }]);
  resetCliCaches();
  const { plan: lockRun, output: lockOut } = await captureLaunch(() => spawnWorker(WS, optsLock));
  assert.doesNotMatch(lockOut, /git does not ignore node_modules in the worktree/);

  const lockCalls = npmCalls();
  const lockLog = `${planLock.worktreePath}.npm-ci.log`;
  const ciArgs = npmCiCommand().split(' ').slice(1).join(' ');
  assert.equal(lockCalls.length, 1);
  assert.equal(lockCalls[0].cwd, planLock.worktreePath);
  assert.equal(lockCalls[0].args.join(' '), ciArgs);
  assert.match(lockOut, /worktree dependencies installed \(npm ci, \d+\.\d+ s\)/);
  assert.equal(lockOut.includes(`installing dependencies from package-lock.json (${npmCiCommand()})`), true);
  assert.equal(existsSync(lockLog), true);
  assert.equal(readFileSync(lockLog, 'utf8').includes('added 1 package'), true);
  assert.ok(
    String(lockRun?.prompt).includes(
      `Worktree dependencies were installed in this worktree: ${npmCiCommand()} already ran; ` +
        'you do not need to run it again at the root before you work.',
    ),
    'a successful install is named in the worker preamble and need not be repeated',
  );
  store.dismissParticipant(HOME, DEPS_TASK, 'worker:withlock');
  claudeSays([]);
  resetCliCaches();
  const repeatOpts = { ...optsLock, sessions: {} };

  await assert.rejects(spawnRaw(WS, { ...repeatOpts, sessions: null }), /session liveness is unknown/);
  const repeatPlan = await planSpawn(WS, repeatOpts);
  assert.equal(repeatPlan.model, planLock.model);
  assert.equal(repeatPlan.effort, planLock.effort);
  const localPolicy = path.join(SB, 'repeat-policy.json');
  writeFileSync(
    localPolicy,
    JSON.stringify({ schemaVersion: 2, account: { claude: { covered: true } }, deny: { models: [planLock.model] } }),
  );
  const restricted = hostOf(WS);
  const paths = restricted.routingPaths();
  restricted.routingPaths = () => ({ ...paths, overlays: [{ id: 'workspace', path: localPolicy }] });
  await assert.rejects(spawnRaw(restricted, repeatOpts), /policy/);
  await assert.rejects(spawnRaw(restricted, { ...repeatOpts, model: 'other' }), /cannot change/);
  assert.equal(npmCalls().length, 1);
  assert.match(
    repeatPlan.prompt,
    /Worktree dependencies were not re-run or checked: this is a repeat spawn into an existing worktree\./,
  );
  claudeSays([{ id: 'sess-lock-repeat', name: repeatPlan.name, state: 'working', pid: 4506 }]);
  resetCliCaches();

  const repeatRun = await quiet(() => spawnWorker(WS, repeatOpts));
  assert.equal(npmCalls().length, 1);
  assert.ok(
    String(repeatRun?.prompt).includes(
      'Worktree dependencies were not re-run or checked: this is a repeat spawn into an existing worktree.',
    ),
    'a repeat spawn keeps the dependency warning and does not call npm again',
  );
  assert.equal(lockRun?.repoSkills?.kind, 'none');
  assert.match(String(lockRun?.prompt), /declares no generator/);
  assert.match(String(lockRun?.prompt), /Worktree dependencies were installed in this worktree/);
});

await test('Preview of a locked checkout never installs', async () => {
  clearNpm();
  npmSays(0);

  const dryLock = await capture(() => spawnWorker(WS, { ...optsLock, worker: 'drylock', dryRun: true }));
  assert.equal(dryLock.includes(`worktree dependencies: ${npmCiCommand()}`), true);
  assert.equal(
    dryLock.includes(
      `Worktree dependencies: package-lock.json is present; a fresh spawn will run ${npmCiCommand()} before writing launch files.`,
    ),
    true,
  );
  assert.equal(npmCalls().length, 0);
});

await test('A checkout without a lock skips npm', async () => {
  clearNpm();
  npmSays(0);
  const optsNoLock = { repo: 'orders-api', brief: BRIEF, task: DEPS_TASK, worker: 'nolock' };
  const checkNoLockName = briefSession('sess-nolock', 4502, '0903-1800, nolock');
  resetCliCaches();

  const noLockRun = await quiet(() => spawnWorker(WS, optsNoLock));
  checkNoLockName();
  assert.equal(npmCalls().length, 0);
  assert.ok(
    String(noLockRun?.prompt).includes(
      'Worktree dependencies: no package-lock.json was found, so there is nothing to install.',
    ),
    'without package-lock.json npm is not called and the preamble says there is nothing to install',
  );
});

await test('Failed installation reaches the worker preamble', async () => {
  clearNpm();
  npmSays(7, { stderr: 'ERESOLVE unable to resolve dependency tree\n' });
  const optsFail = { repo: 'node-svc', brief: BRIEF, task: DEPS_TASK, worker: 'faillock' };

  const planFail = await planSpawn(WS, optsFail);
  claudeSays([{ id: 'sess-fail', name: planFail.name, state: 'working', pid: 4503 }]);
  resetCliCaches();
  const { plan: failRun, output: failDepsOut } = await captureLaunch(() => spawnWorker(WS, optsFail));
  const failLog = `${planFail.worktreePath}.npm-ci.log`;
  assert.match(failDepsOut, /worktree dependencies not installed/);
  assert.match(failDepsOut, /exited with code 7/);
  assert.match(failDepsOut, /ERESOLVE unable to resolve/);
  assert.equal(failDepsOut.includes(`the worker will do it: ${npmCiCommand()}`), true);
  assert.equal(failDepsOut.includes(`log ${failLog}`), true);
  assert.equal(failDepsOut.includes(`installing dependencies from package-lock.json (${npmCiCommand()})`), true);
  assert.match(failDepsOut, /worker worker:faillock lifted/);
  assert.ok(store.participantOf(store.readTask(HOME, DEPS_TASK), 'worker:faillock'));
  assert.equal(existsSync(failLog), true);
  assert.equal(readFileSync(failLog, 'utf8').includes('ERESOLVE'), true);
  assert.ok(
    String(failRun?.prompt).includes(
      `Worktree dependencies were NOT installed: exited with code 7: ERESOLVE unable to resolve dependency tree; run ${npmCiCommand()} by hand before you work, and say so in your first status.`,
    ),
    'a refused install names its reason, hand command, and first-status instruction in the preamble',
  );
});

await test('An absent npm produces an actionable warning', async () => {
  clearNpm();
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
  const emptyPath = path.join(SB, 'empty-path');
  mkdirSync(emptyPath, { recursive: true });
  const installed = store.participantOf(store.readTask(HOME, DEPS_TASK), 'worker:withlock');
  const miss = installWorktreeDeps(installed.metadata.worktree, { env: { ...process.env, PATH: emptyPath } });
  assert.equal(miss.ran, true);
  assert.equal(miss.ok, false);
  assert.equal(miss.why, 'was not found in PATH (npm)');

  const missSay = await capture(() => sayWorktreeDeps(miss));
  assert.equal(missSay.includes('was not found in PATH (npm)'), true);
  assert.equal(missSay.includes(`the worker will do it: ${npmCiCommand()}`), true);
});

await test('A bare package still installs locked dependencies', async () => {
  clearNpm();
  npmSays(0);
  const optsBare = { repo: 'node-bare', brief: BRIEF, task: DEPS_TASK, worker: 'barelock' };
  const checkBareName = briefSession('sess-bare', 4505, '0903-1800, barelock');
  resetCliCaches();

  const bareOut = await capture(() => spawnWorker(WS, optsBare));
  checkBareName();
  assert.match(bareOut, /git does not ignore node_modules in the worktree/);
  assert.match(bareOut, /worker worker:barelock lifted/);
});

await test('Launch uses the host binary contract', async () => {
  const CONTRACT_TASK = createTask('bin-only', 't20260904-000000', 'host tool bin contract');
  const contractHost = hostOf(WS);
  const resolveContractTool = contractHost.resolveToolBin;
  contractHost.resolveToolBin = (name) => {
    const tool = resolveContractTool(name);
    return tool.ok ? { ok: true, bin: tool.bin } : tool;
  };
  const contractOpts = { repo: 'orders-api', brief: BRIEF, task: CONTRACT_TASK, worker: 'binonly' };

  const assertBin = briefSession('sess-bin', 4600, '0904-0000');
  resetCliCaches();
  await quiet(() => spawnRaw(contractHost, contractOpts));
  const contractRec = store.participantOf(store.readTask(HOME, CONTRACT_TASK), 'worker:binonly');
  assertBin();
  assert.equal(contractRec.metadata.session, actualNativeId(briefName('0904-0000')));
});

const GENERATED = 'generated-skill.md';
const GEN_TASK = createTask('generator', 't20260905-000000', 'a repository with its own generator');
const ORDER_MARK = path.join(SB, 'generator-saw-journal.json');
const GEN_SCRIPT = [
  "const fs = require('node:fs');",
  `fs.writeFileSync(${JSON.stringify(GENERATED)}, 'repository process skills');`,
  `fs.copyFileSync(${JSON.stringify(store.taskFile(HOME, GEN_TASK))}, ${JSON.stringify(ORDER_MARK)});`,
].join('');
function writeGenerator(repo, generate) {
  writeFileSync(path.join(repo, 'promptobus.json'), `${JSON.stringify({ generate }, null, 2)}\n`);
}
const BAD_REPO = path.join(WS, 'gen-bad');
const ADAPTER = 'generated-adapter.md';
const GEN_TOOL = path.join('node_modules', 'gen-tool', 'gen.js');
const GEN_TOOL_CODE = `require('node:fs').writeFileSync(${JSON.stringify(ADAPTER)}, 'adapter');`;

const GEN_REPO = path.join(WS, 'gen-svc');
await test('Generation sees the journal and worktree and never repeats on reuse', async () => {
  copyClone(GEN_REPO);
  writeGenerator(GEN_REPO, ['node', '-e', GEN_SCRIPT]);
  writeFileSync(path.join(GEN_REPO, '.gitignore'), `${GENERATED}\n`);
  git(GEN_REPO, 'add', '.');
  git(GEN_REPO, 'commit', '-m', 'declare a process-skill generator', '-q');
  const genOpts = { repo: 'gen-svc', brief: BRIEF, task: GEN_TASK, worker: 'gen' };

  const genPlan = await planSpawn(WS, genOpts);
  assert.equal(genPlan.repoSkills?.kind, 'planned');
  assert.equal(genPlan.repoSkills.argv?.[0], 'node');
  assert.match(genPlan.prompt, /declares a generator/);
  assert.equal(existsSync(path.join(genPlan.worktreePath, GENERATED)), false);
  claudeSays([{ id: 'sess-gen', name: genPlan.name, state: 'working', pid: 4700 }]);
  resetCliCaches();
  const { plan: genRun, output: genOut } = await captureLaunch(() => spawnWorker(WS, genOpts));
  assert.equal(existsSync(path.join(genPlan.worktreePath, GENERATED)), true);
  assert.match(genOut, /repository skills generated in the worktree/);

  const genStatus = git(genPlan.worktreePath, 'status', '--porcelain');
  assert.equal(genStatus, '');
  assert.match(String(genRun?.prompt), /Repository process skills were laid out in this worktree/);
  assert.equal(genRun?.repoSkills?.kind, 'ok');
  assert.equal(String(genRun?.argv?.[genRun.argv.length - 1]), genRun?.prompt);

  const sawJournal = existsSync(ORDER_MARK) ? JSON.parse(readFileSync(ORDER_MARK, 'utf8')) : null;
  const sawGen = sawJournal?.participants?.find((x) => x.id === 'worker-gen');
  assert.ok(Array.isArray(sawJournal?.participants));
  assert.ok(sawGen);
  assert.equal(sawGen?.metadata?.worktree, genPlan.worktreePath);
  rmSync(path.join(genPlan.worktreePath, GENERATED), { force: true });
  const keptGen = runRepoGenerator({ worktreePath: genPlan.worktreePath }, { fresh: false });
  assert.equal(keptGen.kind, 'kept');
  assert.equal(keptGen.argv?.[0], 'node');
  assert.equal(existsSync(path.join(genPlan.worktreePath, GENERATED)), false);
  assert.match(String(repoSkillsLine(keptGen)), /were not regenerated on this lift/);
  assert.match(String(repoSkillsLine(keptGen)), /was not checked/);
});

await test('Generation reads the worktree declaration despite uncommitted changes in the clone', async () => {
  const CLONE_ONLY = 'from-the-clone.md';
  writeGenerator(GEN_REPO, ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(CLONE_ONLY)}, 'x')`]);
  const GEN2_TASK = createTask('generator-two', 't20260905-000000', 'the clone and the working tree diverged');
  const gen2Opts = { repo: 'gen-svc', brief: BRIEF, task: GEN2_TASK, worker: 'gentwo' };
  const gen2Plan = await planSpawn(WS, gen2Opts);
  claudeSays([{ id: 'sess-gen2', name: gen2Plan.name, state: 'working', pid: 4704 }]);
  resetCliCaches();
  await quiet(() => spawnWorker(WS, gen2Opts));
  assert.equal(existsSync(path.join(gen2Plan.worktreePath, GENERATED)), true);
  assert.equal(existsSync(path.join(gen2Plan.worktreePath, CLONE_ONLY)), false);
});

await test('Generator refusal still launches with a diagnostic', async () => {
  copyClone(BAD_REPO);
  writeGenerator(BAD_REPO, ['node', '-e', 'process.stderr.write("no network"); process.exit(3)']);
  git(BAD_REPO, 'add', '.');
  git(BAD_REPO, 'commit', '-m', 'declare a generator that refuses', '-q');
  const BAD_TASK = createTask('generator-bad', 't20260905-000000', 'a generator that refused');
  const badOpts = { repo: 'gen-bad', brief: BRIEF, task: BAD_TASK, worker: 'genbad' };
  const checkBadName = briefSession('sess-genbad', 4701, '0905-0000');
  resetCliCaches();
  const { plan: badRun, output: badOut } = await captureLaunch(() => spawnWorker(WS, badOpts));
  checkBadName();
  const badRecord = store.participantOf(store.readTask(HOME, BAD_TASK), 'worker:genbad');
  assert.match(badOut, /repository skills NOT generated/);
  assert.match(badOut, /exited with code 3/);
  assert.ok(badRecord?.metadata?.session);
  assert.equal(badRun?.repoSkills?.kind, 'failed');
  assert.equal(badRun?.repoSkills?.code, 3);
  assert.match(String(badRun?.prompt), /Repository process skills were NOT laid out/);
  assert.match(String(badRun?.prompt), /exited with code 3/);
});

await test('Generator diagnostics distinguish crashes, coded exceptions and ordinary output', async () => {
  writeFileSync(
    path.join(BAD_REPO, 'crash-fixture.cjs'),
    [
      'console.log("generator stdout");',
      'try { throw new Error("optional input unavailable"); } catch (error) { console.error(error.stack); }',
      'require("./missing-generator-fixture.cjs");',
    ].join('\n'),
  );
  writeFileSync(path.join(BAD_REPO, 'promptobus.json'), JSON.stringify({ generate: ['node', 'crash-fixture.cjs'] }));
  const crash = runRepoGenerator({ worktreePath: BAD_REPO });

  const crashOut = await capture(() => sayRepoSkills(crash));
  const crashLog = readFileSync(crash.logPath, 'utf8');
  assert.equal(crash.kind, 'failed');
  assert.equal(crash.code, 1);
  assert.match(crash.why, /exited with code 1: Error: Cannot find module '.\/missing-generator-fixture\.cjs'/);
  assert.equal(crashOut.includes(crash.why), true);
  assert.doesNotMatch(crashOut, /Node\.js v/);
  assert.equal(repoSkillsLine(crash).includes(crash.why), true);
  assert.equal(repoSkillsLine(crash).includes('optional input unavailable'), false);
  assert.match(crashLog, /generator stdout/);
  assert.match(crashLog, /Error: optional input unavailable/);
  assert.match(crashLog, /Require stack:/);
  assert.match(crashLog, /^\s+at\s+/m);
  assert.match(crashLog, /Node\.js v/);
  writeFileSync(path.join(BAD_REPO, 'promptobus.json'), JSON.stringify({ generate: ['fixture-generator'] }));
  const coded = runRepoGenerator(
    { worktreePath: BAD_REPO },
    {
      exec: () => ({
        status: 1,
        stderr: [
          'Error [ERR_MODULE_NOT_FOUND]: Cannot find package fixture',
          '    at Object.getPackageJSONURL (node:internal/modules/package_json_reader:1:1) {',
          "  code: 'ERR_MODULE_NOT_FOUND'",
          '}',
          '',
          'Node.js v26.0.0',
          '',
        ].join('\r\n'),
      }),
    },
  );
  assert.equal(coded.why, 'exited with code 1: Error [ERR_MODULE_NOT_FOUND]: Cannot find package fixture');

  const ordinaryOutput =
    'Error: optional input unavailable\n    at readInput (fixture:1:1)\nwrite failed\ncheck destination permissions\n';
  const ordinary = runRepoGenerator(
    { worktreePath: BAD_REPO },
    {
      exec: () => ({ status: 4, stdout: 'setup started\n', stderr: ordinaryOutput }),
    },
  );
  assert.equal(ordinary.kind, 'failed');
  assert.equal(ordinary.code, 4);
  assert.equal(ordinary.why, 'exited with code 4: write failed check destination permissions');
  assert.equal(readFileSync(ordinary.logPath, 'utf8'), `setup started\n${ordinaryOutput}`);
});

await test('Malformed generator declarations agree in preview and launch', async () => {
  const ILL_REPO = path.join(WS, 'gen-ill');
  copyClone(ILL_REPO);
  writeGenerator(ILL_REPO, 'npx --yes some-tool init');
  git(ILL_REPO, 'add', '.');
  git(ILL_REPO, 'commit', '-m', 'declare a generator as a shell line', '-q');
  const ILL_TASK = createTask('generator-ill', 't20260905-000000', 'a generator as a string, not argv');
  const illOpts = { repo: 'gen-ill', brief: BRIEF, task: ILL_TASK, worker: 'genill' };

  const illPlan = await planSpawn(WS, illOpts);

  const illDry = await capture(() => spawnWorker(WS, { ...illOpts, dryRun: true }));
  assert.equal(illPlan.repoSkills?.kind, 'invalid');
  assert.match(String(illPlan.repoSkills?.why), /must be a non-empty array of strings/);
  assert.match(illDry, /repository skills: .*must be a non-empty array of strings/);
  assert.doesNotMatch(illDry, /no generator declared/);
  claudeSays([{ id: 'sess-genill', name: illPlan.name, state: 'working', pid: 4702 }]);
  resetCliCaches();

  const illRun = await quiet(() => spawnWorker(WS, illOpts));
  assert.equal(illRun?.repoSkills?.kind, 'failed');
  assert.match(String(illRun?.prompt), /Repository process skills were NOT laid out/);
  assert.match(String(illRun?.prompt), /must be a non-empty array of strings/);
  assert.ok(store.participantOf(store.readTask(HOME, ILL_TASK), 'worker:genill')?.metadata?.session);
});

await test('Untracked generator output is reported as dirty', async () => {
  const DIRT_REPO = path.join(WS, 'gen-dirt');
  copyClone(DIRT_REPO);
  writeGenerator(DIRT_REPO, ['node', '-e', "require('node:fs').writeFileSync('not-ignored.md', 'skills')"]);
  git(DIRT_REPO, 'add', '.');
  git(DIRT_REPO, 'commit', '-m', 'declare a generator whose output is not ignored', '-q');
  const DIRT_TASK = createTask('generator-dirt', 't20260905-000000', 'a generator leaves dirt');
  const dirtOpts = { repo: 'gen-dirt', brief: BRIEF, task: DIRT_TASK, worker: 'gendirt' };
  const checkDirtName = briefSession('sess-gendirt', 4703, '0905-0000');
  resetCliCaches();

  const dirtOut = await capture(() => spawnWorker(WS, dirtOpts));
  checkDirtName();
  assert.match(dirtOut, /repository skills generated in the worktree/);
  assert.match(dirtOut, /the generator left 1 change\(s\) git can see in the worktree/);
  assert.match(dirtOut, /not-ignored\.md/);
  assert.match(dirtOut, /done will never sweep the directory/);
});

await test('Generation runs after installation and detects nested packages', async () => {
  stubCommand(
    BIN,
    'npm',
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(NPM_MARK)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
mkdirSync(${JSON.stringify(path.dirname(GEN_TOOL))}, { recursive: true });
writeFileSync(${JSON.stringify(GEN_TOOL)}, ${JSON.stringify(GEN_TOOL_CODE)});`,
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
  const DEPS_GEN_REPO = path.join(WS, 'gen-deps');
  copyClone(DEPS_GEN_REPO);
  writeLockedPackage(DEPS_GEN_REPO, 'gen-deps');
  const nestedPackage = path.join('integrations', 'bb');
  mkdirSync(path.join(DEPS_GEN_REPO, nestedPackage), { recursive: true });
  writeFileSync(path.join(DEPS_GEN_REPO, nestedPackage, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(path.join(DEPS_GEN_REPO, '.gitignore'), `node_modules\n${ADAPTER}\n`);
  writeGenerator(DEPS_GEN_REPO, ['node', GEN_TOOL]);
  git(DEPS_GEN_REPO, 'add', '.');
  git(DEPS_GEN_REPO, 'commit', '-m', 'declare a generator that runs an installed tool', '-q');
  const DEPS_GEN_TASK = createTask('generator-deps', 't20261004-000000', 'generator after the dependency install');
  clearNpm();
  const depsGenOpts = { repo: 'gen-deps', brief: BRIEF, task: DEPS_GEN_TASK, worker: 'gendeps' };

  const depsGenPlan = await planSpawn(WS, depsGenOpts);
  claudeSays([{ id: 'sess-gendeps', name: depsGenPlan.name, state: 'working', pid: 4705 }]);
  resetCliCaches();
  const { plan: depsGenRun, output: depsGenOut } = await captureLaunch(() => spawnWorker(WS, depsGenOpts));
  const depsGenStatus = git(depsGenPlan.worktreePath, 'status', '--porcelain');
  assert.equal(depsGenRun?.repoSkills?.kind, 'ok');
  assert.equal(npmCalls().length, 1);
  assert.equal(npmCalls()[0].cwd, depsGenPlan.worktreePath);
  assert.equal(existsSync(path.join(depsGenPlan.worktreePath, ADAPTER)), true);
  assert.equal(depsGenStatus, '');
  assert.ok(depsGenOut.indexOf('worktree dependencies installed') >= 0);
  assert.ok(
    depsGenOut.indexOf('worktree dependencies installed') <
      depsGenOut.indexOf('repository skills generated in the worktree'),
    'a generator that runs an installed tool lays out its ignored files after npm ci, and tracked files stay clean',
  );
  assert.match(String(depsGenRun?.prompt), /Repository process skills were laid out in this worktree/);
  assert.match(String(depsGenRun?.prompt), /Worktree dependencies were installed in this worktree/);
  assert.match(depsGenPlan.prompt, /after the checkout and any dependency install/);
  assert.equal(existsSync(path.join(depsGenPlan.worktreePath, nestedPackage, 'package-lock.json')), true);
  assert.equal(existsSync(path.join(depsGenPlan.worktreePath, nestedPackage, 'node_modules')), false);
  assert.ok(
    String(depsGenRun?.prompt).includes(
      'Separately locked packages may need their own setup; follow the repository instructions.',
    ),
    'a clean lift does not claim to have set up separately locked packages',
  );
});

await test('Installation leftovers are distinguished from generator output', () => {
  const ATTR_REPO = path.join(SB, 'gen-attribution');
  copyClone(ATTR_REPO);
  writeFileSync(path.join(ATTR_REPO, '.gitignore'), `${ADAPTER}\n`);
  writeGenerator(ATTR_REPO, ['node', '-e', GEN_TOOL_CODE]);
  git(ATTR_REPO, 'add', '.');
  git(ATTR_REPO, 'commit', '-m', 'declare a generator', '-q');
  mkdirSync(path.join(ATTR_REPO, 'node_modules'), { recursive: true });
  writeFileSync(path.join(ATTR_REPO, 'node_modules', 'installed.js'), '');
  const attributed = runRepoGenerator({ worktreePath: ATTR_REPO }, { fresh: true });
  assert.equal(attributed.kind, 'ok');
  assert.ok(Array.isArray(attributed.dirt));
  assert.equal(attributed.dirt.length, 0);
  assert.equal(existsSync(path.join(ATTR_REPO, ADAPTER)), true);
});

const ENCL_TASK = createTask('generator-enclosing', 't20261004-000000', 'generator after a refused install');
function upwardGenerator(repo, locked) {
  const dir = path.join(WS, repo);
  copyClone(dir);
  if (locked) writeLockedPackage(dir, repo);
  writeFileSync(path.join(dir, '.gitignore'), `node_modules\n${ADAPTER}\n`);
  writeGenerator(dir, ['node', '-e', "require('gen-tool/gen.js')"]);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'declare a generator that resolves its tool upward', '-q');
  mkdirSync(path.join(dir, path.dirname(GEN_TOOL)), { recursive: true });
  writeFileSync(path.join(dir, GEN_TOOL), GEN_TOOL_CODE);
}
await test('Generation can recover after a refused installation', async () => {
  upwardGenerator('gen-enclosing', true);
  npmSays(7, { stderr: 'ERESOLVE unable to resolve dependency tree\n' });
  const enclOpts = { repo: 'gen-enclosing', brief: BRIEF, task: ENCL_TASK, worker: 'genencl' };

  const enclPlan = await planSpawn(WS, enclOpts);
  claudeSays([{ id: 'sess-genencl', name: enclPlan.name, state: 'working', pid: 4706 }]);
  resetCliCaches();
  const { plan: enclRun, output: enclOut } = await captureLaunch(() => spawnWorker(WS, enclOpts));
  assert.equal(enclRun?.repoSkills?.kind, 'ok');
  assert.equal(enclRun.repoSkills.missingDeps, 'refused');
  assert.equal(existsSync(path.join(enclPlan.worktreePath, ADAPTER)), true);
  assert.equal(existsSync(path.join(enclPlan.worktreePath, 'node_modules')), false);
  assert.match(
    enclOut,
    /repository skills generated in the worktree \(.*\), but the dependency install refused before it/,
  );
  assert.match(String(enclRun?.prompt), /Worktree dependencies were NOT installed/);
  assert.match(
    String(enclRun?.prompt),
    /But the dependency install refused before it, so this worktree has no complete node_modules: a tool it resolves/,
  );
});

await test('Lockless generation reports the missing install separately', async () => {
  upwardGenerator('gen-upward-nolock', false);
  clearNpm();
  const nolockOpts = { repo: 'gen-upward-nolock', brief: BRIEF, task: ENCL_TASK, worker: 'gennolock' };

  const nolockPlan = await planSpawn(WS, nolockOpts);
  claudeSays([{ id: 'sess-gennolock', name: nolockPlan.name, state: 'working', pid: 4707 }]);
  resetCliCaches();

  const nolockRun = await quiet(() => spawnWorker(WS, nolockOpts));
  assert.equal(nolockRun?.repoSkills?.kind, 'ok');
  assert.equal(nolockRun.repoSkills.missingDeps, 'absent');
  assert.equal(npmCalls().length, 0);
  assert.equal(existsSync(path.join(nolockPlan.worktreePath, ADAPTER)), true);
  assert.match(
    String(nolockRun?.prompt),
    /But this worktree had no node_modules when it started: a tool it resolves through node_modules/,
  );
  assert.match(String(nolockRun?.prompt), /Worktree dependencies: no package-lock\.json was found/);
});

await test('Failed dependencies and failed generation retain both diagnostics', async () => {
  const FAILDEPS_REPO = path.join(SB, 'gen-fail-after-refusal');
  copyClone(FAILDEPS_REPO);
  writeGenerator(FAILDEPS_REPO, ['node', '-e', 'process.exit(3)']);
  git(FAILDEPS_REPO, 'add', '.');
  git(FAILDEPS_REPO, 'commit', '-m', 'declare a generator that needs dependencies', '-q');
  const failDepsState = runRepoGenerator({ worktreePath: FAILDEPS_REPO }, { fresh: true, depsRefused: true });

  const failDepsSay = await capture(() => sayRepoSkills(failDepsState));
  assert.equal(failDepsState.kind, 'failed');
  assert.equal(failDepsState.missingDeps, 'refused');
  assert.match(
    String(repoSkillsLine(failDepsState)),
    /The dependency install refused before it: get npm ci working first, then run the command yourself/,
  );
  assert.doesNotMatch(String(repoSkillsLine(failDepsState)), /Run it yourself before you work/);
  assert.match(
    failDepsSay,
    /repository skills NOT generated: .*exited with code 3 — the dependency install refused before it/,
  );
});

await test('Git inspection failures do not imply a clean generator', async () => {
  const NOGIT_DIR = path.join(SB, 'gen-not-a-repository');
  mkdirSync(NOGIT_DIR, { recursive: true });
  writeGenerator(NOGIT_DIR, ['node', '-e', GEN_TOOL_CODE]);
  const nogitState = runRepoGenerator({ worktreePath: NOGIT_DIR }, { fresh: true });

  const nogitSay = await capture(() => sayRepoSkills(nogitState));
  assert.equal(nogitState.kind, 'ok');
  assert.equal(nogitState.dirt, null);
  assert.match(nogitSay, /what the generator left was not checked: git did not answer in the worktree/);
  assert.match(String(repoSkillsLine(nogitState)), /What it left was not checked: git did not answer in this worktree/);
});

await test('Tracked generator edits are distinguished from loose output', async () => {
  const TRACKED_REPO = path.join(SB, 'gen-tracked');
  copyClone(TRACKED_REPO);
  writeGenerator(TRACKED_REPO, [
    'node',
    '-e',
    "const fs = require('node:fs'); fs.appendFileSync('a.txt', 'generated\\n'); " +
      "fs.mkdirSync('loose', { recursive: true }); fs.writeFileSync('loose/skill.md', 'x');",
  ]);
  git(TRACKED_REPO, 'add', '.');
  git(TRACKED_REPO, 'commit', '-m', 'declare a generator that edits a tracked file', '-q');
  const trackedState = runRepoGenerator({ worktreePath: TRACKED_REPO }, { fresh: true });
  const trackedSay = (await capture(() => sayRepoSkills(trackedState))).split('\n');
  const trackedWarn = trackedSay.find((l) => /tracked file/.test(l)) ?? '';
  const looseWarn = trackedSay.find((l) => /git can see/.test(l)) ?? '';
  assert.equal(trackedState.kind, 'ok');
  assert.match(
    trackedWarn,
    /the generator changed 1 tracked file\(s\) in the worktree \(a\.txt\) — do not commit them/,
  );
  assert.doesNotMatch(trackedWarn, /gitignore/);
  assert.match(looseWarn, /the generator left 1 change\(s\) git can see in the worktree \(loose\/skill\.md\)/);
  assert.match(looseWarn, /\.gitignore/);
  assert.doesNotMatch(looseWarn, /a\.txt/);
  assert.match(String(repoSkillsLine(trackedState)), /changed tracked files \(a\.txt\) — do not commit those changes/);
  assert.equal(plan.repoSkills?.kind, 'none');
  assert.match(plan.prompt, /declares no generator/);
});

await test('Worker handoff describes artifact, gate and probe evidence', () => {
  const handoff = plan.prompt.slice(plan.prompt.indexOf('## Hand-off form'));
  assert.match(plan.prompt, /## Hand-off form/);
  assert.ok(
    ['Done', 'Gate', 'Open', 'Decide'].every(
      (word, i, all) => handoff.indexOf(`**${word}**`) > (i ? handoff.indexOf(`**${all[i - 1]}**`) : -1),
    ),
    'the worker preamble carries the four header lines in order',
  );
  assert.equal(handoff.includes(`at most ${RESULT_BODY_MAX} characters`), true);
  assert.match(handoff, /not run, because/);
  assert.match(handoff, /an omitted line reads as a green one/);
  assert.equal(handoff.includes(GATE_RECORD_SCHEMA), true);
  assert.equal(existsSync(path.join(here, '..', GATE_RECORD_SCHEMA)), true);
  assert.match(handoff, /type=artifact/);
  assert.match(handoff, /git rev-parse HEAD/);
  assert.match(handoff, /card's own verification run is an entry of this same record/);
  assert.equal(handoff.includes(GATE_LINE_COUNTS), true);
  assert.equal(handoff.includes(GATE_LINE_VERIFICATION), true);
  assert.match(handoff, /handover record does not gain a check for it/);
  assert.equal(handoff.includes(`\`${GATE_RECORD_STEM}-<your worker slug>.json\``), true);
  assert.match(handoff, /immediate bus reply to your own/);
  assert.match(handoff, /without ending the turn/);
  assert.match(handoff, /the bus may append a number/);
  assert.doesNotMatch(handoff, /a file named anything else is never found/);
  assert.equal(handoff.includes(HANDOVER_RECORD_SCHEMA), true);
  assert.equal(existsSync(path.join(here, '..', HANDOVER_RECORD_SCHEMA)), true);
  assert.equal(handoff.includes(`\`${HANDOVER_RECORD_STEM}-<your worker slug>.json\``), true);
  assert.match(handoff, /before the result/);
  assert.match(handoff, /`git rev-parse HEAD` prints, at full length/);
  assert.match(handoff, /the base sha you compared against, read the same way/);
  assert.match(handoff, /with the mutation in place\*\* — not of the probe tool around it/);
  assert.match(handoff, /difference of verdict NAMES between the base commit and your branch/);
  assert.match(handoff, /mutation probe/i);
  assert.match(handoff, /`file:line`/);
  assert.match(handoff, /git status --porcelain` at both ends/);
  assert.match(handoff, /call environmental, flaky or pre-existing/);
  assert.match(handoff, /gate command you did NOT run/);
  assert.match(handoff, /`expected`/);
  assert.match(handoff, /written down before the run/);
  assert.match(handoff, /refuses the record when `reddened` does not carry that name/);
  assert.match(handoff, /If its sha differs from the handover's `tree`, supply `checks\.mutationProbe\.treeLag`/);
  assert.match(handoff, /Matching revisions need no `treeLag`/);
  assert.match(
    handoff,
    /A performed probe requires `checks\.mutationProbe\.coverage\.establishes` and `checks\.mutationProbe\.coverage\.doesNotEstablish`/,
  );
  assert.match(handoff, /A `notRun` probe carries only its reason/);
  assert.match(handoff, /A check you leave out is not a check you passed/);
  assert.match(handoff, /`notRun`/);
  assert.match(handoff, /honestly declared impossible passes/);
  assert.match(handoff, /does not run these checks for you/);
  assert.equal(handoff.includes(ATTACHMENT_CONTRACT), true);
  assert.match(handoff, /evidence you attached is evidence it has/);
  assert.match(handoff, /a probe you only retell is not on record/);
  assert.match(handoff, /checks the record against that schema when you send it/);
  assert.match(handoff, /checked against its schema at send too/);
  assert.match(handoff, /checks the SHAPE of what you send against the schema and refuses/);
  assert.doesNotMatch(handoff, /does not validate what you send/);
});

await test('MCP send returns the landed attachment names in order', async () => {
  const { Readable } = await import('node:stream');
  const { createMcpServer } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
  const MCP_ARTIFACT_TASK = 'mcp-artifact-t20260913-120000';
  const MCP_ARTIFACT_ADDRESS = 'worker:mcp-artifact';
  const MCP_ARTIFACT_SESSION = 'mcp-artifact-session';
  const mcpArtifactPath = path.join(SB, 'handoff-gate.patch');
  writeFileSync(mcpArtifactPath, 'gate record\n');
  store.createTask(HOME, { id: MCP_ARTIFACT_TASK, title: 'MCP artifact hand-off' });
  store.upsertParticipant(
    HOME,
    MCP_ARTIFACT_TASK,
    store.participantRecord(MCP_ARTIFACT_ADDRESS, { harness: 'claude', session: MCP_ARTIFACT_SESSION }),
  );
  const mcpServer = createMcpServer({
    service: {
      ...store.busService,
      resolveTaskId: (home, task, session) =>
        store.resolveTaskId(home, task, session, {
          spawnRepo: 'promptobus spawn',
          spawnNewTask: 'promptobus spawn --new-task',
        }),
    },
    protocolVersions: ['2025-06-18'],
    resolveIdentity: () => ({
      home: HOME,
      role: MCP_ARTIFACT_ADDRESS,
      declaredTask: MCP_ARTIFACT_TASK,
      session: MCP_ARTIFACT_SESSION,
    }),
    serverInfo: () => ({ name: 'promptobus', version: PACKAGE_VERSION }),
    onJoin: () => {},
    decorateParticipant: () => [],
    stalls: () => null,
    errorText: (event) => 'error: ' + event.kind,
  });
  const mcpCall = async (id, args) => {
    const output = [];
    await mcpServer.serve({
      input: Readable.from([
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'promptobus_send', arguments: args },
        }) + '\n',
      ]),
      output: { write: (chunk) => output.push(chunk) },
    });
    return JSON.parse(output.join(''));
  };
  const mcpText = (answer) => answer.result?.content?.map((c) => c.text).join('\n') ?? '';

  const mcpFirst = await mcpCall(1, {
    to: 'orchestrator',
    type: 'artifact',
    body: 'first artifact',
    artifactPath: mcpArtifactPath,
  });

  const mcpSecond = await mcpCall(2, {
    to: 'orchestrator',
    type: 'artifact',
    body: 'second artifact',
    artifactPath: mcpArtifactPath,
  });
  const mcpFirstName = mcpText(mcpFirst).match(/· artifact ([^ ·\n]+)/)?.[1] ?? '';
  const mcpSecondName = mcpText(mcpSecond).match(/· artifact ([^ ·\n]+)/)?.[1] ?? '';
  assert.match(String(mcpText(mcpSecond)), / · the same content as handoff-gate\.patch \(2 names\)/);
  assert.doesNotMatch(String(mcpText(mcpFirst)), /the same content as/);

  const mcpHeader = 'Gate: ' + mcpSecondName;
  await mcpCall(3, { to: 'orchestrator', type: 'result', body: mcpHeader });
  const mcpMessages = store.readInbox(HOME, MCP_ARTIFACT_TASK, 'orchestrator').messages;
  const mcpResult = mcpMessages.find((message) => message.type === 'result');
  assert.equal(mcpFirstName, path.basename(mcpArtifactPath));
  assert.equal(mcpSecondName, 'handoff-gate-2.patch');
  assert.equal(mcpResult?.body, mcpHeader);
});

const { guardVerdict } = await import(pathToFileURL(path.join(here, '..', 'lib', 'guard.js')).href);
const ORDER_TASK = 'handoff-order-t20260913-163533';
const ORDER_ADDR = 'worker:handoff-order';
store.createTask(HOME, { id: ORDER_TASK, title: 'artifact hand-off order' });
store.upsertParticipant(
  HOME,
  ORDER_TASK,
  store.participantRecord(ORDER_ADDR, { harness: 'claude', session: 'handoff-order-session' }),
);
const gateRecordText = (command) =>
  JSON.stringify({
    schemaVersion: 1,
    records: [
      {
        command,
        exit: 0,
        tree: 'a'.repeat(40),
        dirty: false,
        at: '2026-09-13T16:35:33.000Z',
        by: ORDER_ADDR,
      },
    ],
  });
const handoverRecordText = JSON.stringify({
  schemaVersion: 1,
  tree: 'a'.repeat(40),
  base: 'b'.repeat(40),
  at: '2026-09-16T15:05:00.000Z',
  by: 'worker:guard',
  checks: {
    verdictNames: { removed: [] },
    mutationProbe: {
      tree: 'a'.repeat(40),
      mutated: 'lib/handoff.js:14',
      mutatedRunExit: 1,
      applied: true,
      verdicts: { baseTotal: 26, passed: 25, unaccounted: 0 },
      reddened: ['one verdict'],
      coverage: {
        establishes: 'Link consistency of the mutated check.',
        doesNotEstablish: 'Recipe semantics of the accompanying edit.',
      },
    },
    treeState: { beforeProbe: '', afterRestore: '' },
    environmentalRed: { claims: [] },
    gatesNotRun: { gates: [] },
  },
});
const gateRecordPath = path.join(SB, 'gates-handoff-order.json');
writeFileSync(gateRecordPath, gateRecordText('npm test'));
const orderSend = (type, body, artifactPath = null) =>
  store.sendMessage(HOME, ORDER_TASK, {
    from: ORDER_ADDR,
    to: 'orchestrator',
    type,
    body,
    ...(artifactPath ? { artifactPath } : {}),
  });

await test('Missing, foreign and orphaned attachments cannot prove a result', () => {
  const unlandedName = orderSend('result', 'Gate: gates-not-landed-yet.json');
  assert.equal(unlandedName?.message?.type, 'result');
  assert.ok(!unlandedName?.message?.artifact);

  const victimPath = path.join(SB, 'gates-victim.json');
  writeFileSync(victimPath, gateRecordText('npm run audit'));
  store.upsertParticipant(
    HOME,
    ORDER_TASK,
    store.participantRecord('worker:source', { harness: 'claude', session: 'source-session' }),
  );
  store.sendMessage(HOME, ORDER_TASK, {
    from: 'worker:source',
    to: 'orchestrator',
    type: 'artifact',
    body: 'gate',
    artifactPath: victimPath,
  });
  const citeVictim = orderSend('result', 'Gate: gates-victim.json');
  assert.equal(citeVictim?.message?.type, 'result');
  assert.ok(!citeVictim?.message?.artifact);

  const orphanPath = path.join(SB, 'gates-orphan.json');
  writeFileSync(orphanPath, gateRecordText('npm run pins'));
  const orphanArt = store.sendMessage(HOME, ORDER_TASK, {
    from: 'worker:source',
    to: 'orchestrator',
    type: 'artifact',
    body: 'orphan',
    artifactPath: orphanPath,
  });
  rmSync(path.join(store.messagesDir(HOME, ORDER_TASK), `${orphanArt.message.id}.json`));
  assert.throws(() => orderSend('result', 'Gate: gates-orphan.json'), /no artifact message from any sender/);
});

const landedGate = orderSend('artifact', 'gate record', gateRecordPath).message.artifact;
const notesPath = path.join(SB, 'notes.md');
writeFileSync(notesPath, '# notes\n');
orderSend('artifact', 'notes', notesPath);

function resultHeader(gate, decision, done = 'x') {
  return [`- **Done** — ${done}`, `- **Gate** — ${gate}`, '- **Open** — nothing', `- **Decide** — ${decision}`].join(
    '\n',
  );
}
const noGates = 'not run, because a reviewer runs nothing';
for (const [kind, body] of [
  ['plain prose', 'work complete, no artifact named in the header'],
  ['dotted prose', resultHeader(noGates, 'accept the lib/store.js edit and close PB-204.2', 'closed')],
  ['a missing filename', resultHeader('gates-never-sent.json', 'nothing')],
  ['a substring of a longer filename', resultHeader(noGates, 'see release-notes.md for context')],
]) {
  await test(`Results do not attach evidence for ${kind}`, () => {
    const { message } = orderSend('result', body);
    assert.equal(message.type, 'result');
    assert.ok(!message.artifact);
  });
}
for (const [kind, body] of [
  ['plain Gate', 'Gate: gates-handoff-order.json'],
  ['bold Decide', resultHeader(noGates, 'gates-handoff-order.json')],
  ['a relative path', resultHeader(noGates, 'files/gates-handoff-order.json')],
  ['a terminal period', resultHeader('gates 4, green 4; record gates-handoff-order.json.', 'nothing')],
  ['bold Gate', resultHeader('gates-handoff-order.json', 'nothing')],
]) {
  await test(`Results cite the landed gate by ${kind}`, () => {
    const { message } = orderSend('result', body);
    assert.ok(message.artifact?.length > 0);
    assert.equal(message.artifact, landedGate);
  });
}

await test('Header order determines the first cited artifact', () => {
  const secondPath = path.join(SB, 'gates-second.json');
  writeFileSync(secondPath, gateRecordText('npm run build'));
  const secondArt = orderSend('artifact', 'second gate', secondPath);
  const thirdPath = path.join(SB, 'gates-third.json');
  writeFileSync(thirdPath, gateRecordText('npm run probe'));
  orderSend('artifact', 'third gate', thirdPath);
  const headerOrder = orderSend(
    'result',
    [
      '- **Done** — x',
      '- **Gate** — gates-second.json, gates-handoff-order.json',
      '- **Open** — nothing',
      '- **Decide** — gates-third.json',
    ].join('\n'),
  );
  assert.equal(headerOrder?.message?.artifact, secondArt?.message?.artifact);
});

await test('Earlier assignments cannot lend evidence to the next participant', () => {
  const BEFORE_TASK = 'handoff-before-t20260913-163533';
  store.createTask(HOME, { id: BEFORE_TASK, title: 'result before artifact' });
  store.upsertParticipant(
    HOME,
    BEFORE_TASK,
    store.participantRecord('worker:before', { harness: 'claude', session: 'before-session' }),
  );
  store.upsertParticipant(
    HOME,
    BEFORE_TASK,
    store.participantRecord('worker:other', { harness: 'claude', session: 'other-session' }),
  );
  const beforePath = path.join(SB, 'gates-before.json');
  writeFileSync(beforePath, gateRecordText('npm run lint'));
  store.sendMessage(HOME, BEFORE_TASK, {
    from: 'worker:before',
    to: 'orchestrator',
    type: 'artifact',
    body: 'gate',
    artifactPath: beforePath,
  });
  const citeBefore = store.sendMessage(HOME, BEFORE_TASK, {
    from: 'worker:other',
    to: 'orchestrator',
    type: 'result',
    body: 'Gate: gates-before.json',
  });
  assert.equal(citeBefore?.message?.type, 'result');
  assert.ok(!citeBefore?.message?.artifact);
});

await test('Gate evidence holds the turn until a result arrives', () => {
  const HANDOFF_GUARD_TASK = 'handoff-guard-t20260913-163533';
  store.createTask(HOME, { id: HANDOFF_GUARD_TASK, title: 'artifact without result' });
  store.upsertParticipant(
    HOME,
    HANDOFF_GUARD_TASK,
    store.participantRecord('worker:guard', { harness: 'claude', session: 'guard-session' }),
  );
  const guardPath = path.join(SB, 'gates-guard.json');
  writeFileSync(guardPath, gateRecordText('npm run gates'));
  store.sendMessage(HOME, HANDOFF_GUARD_TASK, {
    from: 'worker:guard',
    to: 'orchestrator',
    type: 'artifact',
    body: 'gate',
    artifactPath: guardPath,
  });
  const guardPending = guardVerdict(HOME, HANDOFF_GUARD_TASK, 'worker:guard');
  assert.equal(guardPending?.key?.startsWith('handoff:'), true);
  assert.match(guardPending.reason, /record artifact was sent/);
});

await test('A result releases the handover evidence guard', () => {
  const HANDOVER_GUARD_TASK = 'handover-guard-t20260916-150500';
  store.createTask(HOME, { id: HANDOVER_GUARD_TASK, title: 'handover record without result' });
  store.upsertParticipant(
    HOME,
    HANDOVER_GUARD_TASK,
    store.participantRecord('worker:guard', { harness: 'claude', session: 'guard-session' }),
  );
  const handoverGuardPath = path.join(SB, 'handover-guard.json');
  writeFileSync(handoverGuardPath, handoverRecordText);
  store.sendMessage(HOME, HANDOVER_GUARD_TASK, {
    from: 'worker:guard',
    to: 'orchestrator',
    type: 'artifact',
    body: 'handover',
    artifactPath: handoverGuardPath,
  });
  assert.equal(guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard')?.key?.startsWith('handoff:'), true);
  store.sendMessage(HOME, HANDOVER_GUARD_TASK, {
    from: 'worker:guard',
    to: 'orchestrator',
    type: 'result',
    body: 'Gate — handover-guard.json',
  });
  assert.equal(guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard'), null);
});

await test('A session pays its own handoff debt before servicing lifted tasks', () => {
  const LIFT_ORDER_SID = 'sess-pb233-order';
  const LIFT_ORDER_DEBT = 'pb233-handoff-t20260917-110000';
  const LIFT_ORDER_OTHER = 'pb233-lifted-t20260917-110100';
  store.createTask(HOME, { id: LIFT_ORDER_DEBT, title: 'a handover debt', owner: LIFT_ORDER_SID });
  store.upsertParticipant(
    HOME,
    LIFT_ORDER_DEBT,
    store.participantRecord('worker:guard', { harness: 'claude', session: 'guard-session' }),
  );
  store.createTask(HOME, { id: LIFT_ORDER_OTHER, title: 'lifted with mail', owner: LIFT_ORDER_SID });
  store.upsertParticipant(
    HOME,
    LIFT_ORDER_OTHER,
    store.participantRecord('reviewer:api', { harness: 'claude', session: 'rev-session' }),
  );
  store.sendMessage(HOME, LIFT_ORDER_OTHER, {
    from: 'reviewer:api',
    to: 'orchestrator',
    type: 'result',
    body: 'review result',
  });
  const liftOrderPath = path.join(SB, 'gates-lifted-order.json');
  writeFileSync(liftOrderPath, gateRecordText('npm test'));
  store.sendMessage(HOME, LIFT_ORDER_DEBT, {
    from: 'worker:guard',
    to: 'orchestrator',
    type: 'artifact',
    body: 'gate',
    artifactPath: liftOrderPath,
  });
  assert.equal(guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)?.key?.startsWith('handoff:'), true);
  assert.equal(store.countInbox(HOME, LIFT_ORDER_OTHER, 'orchestrator'), 1);
  store.sendMessage(HOME, LIFT_ORDER_DEBT, {
    from: 'worker:guard',
    to: 'orchestrator',
    type: 'result',
    body: 'Gate — gates-lifted-order.json',
  });
  assert.equal(
    guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)?.key,
    `lifted:${LIFT_ORDER_OTHER}:1`,
  );
});

await test('Spawn resolves both attached owners and leaves a foreign socket untouched', async () => {
  const SPAWN_LIFT_SID = 'sess-pb233-spawn';
  const SPAWN_LIFT_HERE = 'pb233-spawn-here-t20260917-120000';
  const SPAWN_LIFT_OTHER = 'pb233-spawn-other-t20260917-120100';
  const SPAWN_LIFT_SOCK = path.join(SB, 'pb233-spawn.sock');
  store.createTask(HOME, { id: SPAWN_LIFT_HERE, title: 'the spawn task', owner: SPAWN_LIFT_SID });
  store.createTask(HOME, { id: SPAWN_LIFT_OTHER, title: 'a second task of the same session', owner: SPAWN_LIFT_SID });
  const foreign = 'foreign-t20260917-120200';
  store.createTask(HOME, { id: foreign, title: 'a different session', owner: 'foreign-owner' });
  const untouched = store.readTask(HOME, foreign);
  for (const id of [SPAWN_LIFT_HERE, SPAWN_LIFT_OTHER, foreign]) {
    const owner = store.participantOf(store.readTask(HOME, id), 'orchestrator');
    assert.equal(owner.harness, 'unknown', id);
    assert.equal(owner.mode, 'attached', id);
    assert.equal(store.readWake(HOME, id, 'orchestrator'), null, id);
  }
  const spawnLiftOpts = { repo: 'orders-api', brief: BRIEF, task: SPAWN_LIFT_HERE, worker: 'pb233' };
  await withContact(SPAWN_LIFT_SID, SPAWN_LIFT_SOCK, async () => {
    const checkLiftName = briefSession('sess-pb233-w', 4242, '0917-1200');
    await quiet(() => spawnWorker(WS, spawnLiftOpts));
    checkLiftName();
  });
  for (const id of [SPAWN_LIFT_HERE, SPAWN_LIFT_OTHER]) {
    const wake = store.readWake(HOME, id, 'orchestrator');
    assert.equal(wake?.socket, SPAWN_LIFT_SOCK, id);
    assert.equal(wake.session, SPAWN_LIFT_SID, id);
  }
  assert.equal(store.readWake(HOME, foreign, 'orchestrator'), null);
  assert.deepEqual(store.readTask(HOME, foreign), untouched);
});

await test('Live participant refusals name the harness-specific restart route', async () => {
  const RESTART_TASK = createTask('pb252', 't20260924-120000', 'restart route');
  const restartRefusals = {};
  for (const harness of ['codex', 'claude', 'cursor']) {
    const address = `worker:pb252-${harness}`;
    store.upsertParticipant(
      HOME,
      RESTART_TASK,
      store.participantRecord(address, {
        harness,
        mode: 'managed',
        sessionRef: `ref-pb252-${harness}`,
        name: `Worker: pb252 ${harness}`,
      }),
    );
    try {
      await planSpawn(WS, {
        repo: 'orders-api',
        brief: BRIEF,
        task: RESTART_TASK,
        worker: `pb252-${harness}`,
        sessions: { [address]: { state: 'alive', busy: false, stall: null, id: `id-pb252-${harness}` } },
      });
      restartRefusals[harness] = 'no refusal';
    } catch (e) {
      restartRefusals[harness] = e.message;
    }
  }
  assert.equal(
    restartRefusals.codex.includes(
      `restart — close the session first: promptobus stop worker:pb252-codex --task ${RESTART_TASK}.`,
    ),
    true,
  );
  assert.doesNotMatch(restartRefusals.codex, /\bdone\b/);
  assert.ok(
    ['claude', 'cursor'].every((h) =>
      restartRefusals[h].includes(
        `restart — close the session first: promptobus stop worker:pb252-${h} --task ${RESTART_TASK}.`,
      ),
    ),
    'Claude and Cursor print the same one-participant stop, with the address and task filled in',
  );
});

await test('A named owner can submit a result for the declared checkout', async () => {
  const OWNER_TASK = 'owner-step-t20260927-120000';
  const ownerHost = {
    ...hostOf(WS),
    pipeline: () => [
      { name: 'builder', kind: 'edits-tree' },
      { name: 'approver', kind: 'writes-main-tree' },
    ],
  };
  store.createTask(HOME, { id: OWNER_TASK, title: 'declared owner', status: 'active', participants: [] });
  const ownerOpts = { repo: 'orders-api', brief: BRIEF, task: OWNER_TASK, worker: 'named-owner' };

  const ownerPlan = await planSpawn(ownerHost, ownerOpts);
  claudeSays([{ id: 'sess-named-owner', name: ownerPlan.name, state: 'working', pid: 4242 }]);
  await quiet(() => spawnWorker(ownerHost, ownerOpts));
  const ownerRecord = store.participantOf(store.readTask(HOME, OWNER_TASK), 'builder:named-owner');
  assert.equal(ownerPlan.address, 'builder:named-owner');
  assert.equal(ownerPlan.prompt.includes(`promptobus lease --as builder:named-owner --task ${OWNER_TASK}`), true);
  assert.equal(ownerRecord?.role, 'builder');
  assert.equal(typeof ownerRecord?.metadata.assignmentAfterId, 'string');
  assert.equal(ownerRecord?.metadata.worktree, ownerPlan.worktreePath);
  assert.ok(!store.participantOf(store.readTask(HOME, OWNER_TASK), 'worker:named-owner'));
  assert.equal(ownerPlan.retitle?.preview, ownerPlan.workTitle);
  assert.equal(store.readTask(HOME, OWNER_TASK).title, ownerPlan.workTitle);
  store.sendMessage(HOME, OWNER_TASK, {
    from: 'builder:named-owner',
    to: store.ORCHESTRATOR,
    type: 'result',
    body: 'owner result',
  });
  const ownerAcceptance = planApprover(ownerHost, {
    target: ownerPlan.worktreePath,
    task: OWNER_TASK,
    stepName: 'approver',
    dryRun: true,
  });
  assert.equal(ownerAcceptance?.address, 'approver:named-owner');
  assert.equal(ownerAcceptance?.workerAddress, 'builder:named-owner');
  assert.ok(!store.participantOf(store.readTask(HOME, OWNER_TASK), 'worker:named-owner'));
});

const { STRICT_LAUNCH_POLICY_VERSION } = await import('../dist/host-index.js');
const { runPromptobus } = await import('../lib/cli.js');
const strictHome = path.join(SB, 'strict-spawn-home');
const strictSkill = path.join(SB, 'strict-spawn-skill');
mkdirSync(strictSkill, { recursive: true });
writeFileSync(path.join(strictSkill, 'SKILL.md'), '# STRICT_SPAWN_SKILL\n');
const request = { repo: 'orders-api', brief: BRIEF, contextPurpose: 'technical' };
const strictArgs = ['spawn', '--repo', request.repo, '--brief', BRIEF, '--context-purpose', request.contextPurpose];

await test('Standalone dry-run requires an explicit choice between Claude and Codex', (t) => {
  assert.equal(STRICT_LAUNCH_POLICY_VERSION, 1);
  t.after(() => writeHostConfig(WS, { tools: ['claude'] }));
  writeHostConfig(WS, { tools: ['claude', 'codex'] });
  const result = spawnSync(process.execPath, [CLI, 'spawn', '--repo', request.repo, '--brief', BRIEF, '--dry-run'], {
    cwd: WS,
    encoding: 'utf8',
    env: { ...process.env, PROMPTOBUS_HOME: strictHome },
  });

  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /Multiple harnesses.*--harness/);
  assert.match(result.stderr, /\bclaude\b/);
  assert.match(result.stderr, /\bcodex\b/);
  assert.equal(existsSync(strictHome), false);
});

function declaredSelection(harnesses, revision) {
  return { status: 'ready', harnesses, source: 'declared', sourcePath: path.join(WS, 'promptobus.json'), revision };
}

function policyFixture(selection, { live = false, decision = { status: 'allowed' }, preparation } = {}) {
  const calls = [];
  const host = {
    ...hostOf(WS),
    planParticipantContext(req) {
      calls.push({ op: 'planParticipantContext', req });
      return { status: 'ready' };
    },
    selectParticipantContext(req) {
      calls.push({ op: 'selectParticipantContext', req });
      return {
        rules: [],
        skills: [{ name: 'strict-spawn-skill', root: strictSkill, reason: 'Worker skill' }],
        resources: [],
      };
    },
    strictLaunchPolicy: {
      version: STRICT_LAUNCH_POLICY_VERSION,
      async resolveHarnesses(input) {
        calls.push({ op: 'resolveHarnesses', input });
        return selection;
      },
      async authorizeLaunch(input) {
        calls.push({ op: 'authorizeLaunch', input });
        return decision;
      },
      async prepareLaunch(input) {
        calls.push({ op: 'prepareLaunch', input });
        return (
          preparation ?? {
            status: 'prepared',
            checkout: input.target.cwd,
            attemptId: input.attempt.attemptId,
            selectionRevision: input.attempt.selectionRevision,
            contextRevision: 'ctx-1',
            receiptId: 'rcpt-1',
            managedPaths: [],
          }
        );
      },
    },
  };
  if (!live) {
    host.promptobusHome = () => strictHome;
    host.declaredTools = () => {
      calls.push({ op: 'declaredTools' });
      return ['claude'];
    };
    host.resolveToolBin = (name) => {
      calls.push({ op: 'resolveToolBin', name });
      return { ok: true, bin: name === 'claude' ? stubClaude() : name, version: '2.1.295 (Claude Code)' };
    };
  }
  return { host, calls };
}

for (const [label, selection, reason] of [
  ['empty tools', declaredSelection([], 'r0'), /tools: \[\]/],
  ['unknown ID in a ready selection', declaredSelection(['bogus'], 'r1'), /unknown-harness/],
  ...[
    ['unknown-harness', 'bad tool id'],
    ['invalid-declaration', 'malformed manifest'],
    ['selection-required', 'no proven choice'],
    ['missing-tools', 'tools key missing'],
    ['scope-conflict', 'workspace scope conflict'],
  ].map(([code, detail]) => [code, { status: 'refused', code, detail }, new RegExp(`${code}.*${detail}`)]),
]) {
  await test(`Strict selection stops before authorization and writes nothing for ${label}`, async () => {
    const { host, calls } = policyFixture(selection);
    await assert.rejects(spawnRaw(host, request), reason);
    assert.deepEqual(
      calls.map((c) => c.op),
      ['resolveHarnesses'],
    );
    assert.equal(existsSync(strictHome), false);
  });
}

const legacyCodex = { ...declaredSelection(['codex'], 'rev-legacy-1'), source: 'verified-legacy' };
await test('Strict authorization refusal precedes context selection and driver resolution', async () => {
  const { host, calls } = policyFixture(legacyCodex, {
    decision: { status: 'refused', code: 'policy-conflict', detail: 'blocked by host policy' },
  });
  await assert.rejects(spawnRaw(host, request), /policy-conflict.*blocked by host policy/);
  assert.deepEqual(
    calls.map((c) => c.op),
    ['resolveHarnesses', 'authorizeLaunch'],
  );
  assert.equal(existsSync(strictHome), false);
});

await test('A Codex-only preview never prepares a checkout or consults Claude', async () => {
  const { host, calls } = policyFixture(legacyCodex);

  const preview = await quiet(() => planSpawn(host, request));
  const ops = calls.map((c) => c.op);

  assert.equal(preview.driver.id, 'codex');
  assert.equal(ops.includes('declaredTools'), false);
  assert.equal(ops.includes('prepareLaunch'), false);
  assert.equal(
    calls.some((c) => c.op === 'resolveToolBin' && c.name === 'claude'),
    false,
  );
  const stages = ['resolveHarnesses', 'authorizeLaunch', 'planParticipantContext', 'selectParticipantContext'];
  assert.deepEqual(
    ops.filter((op) => stages.includes(op)),
    [...stages, 'selectParticipantContext'],
  );
  const context = { repoDir: REPO, role: 'worker', task: { id: preview.taskId, purpose: 'technical' } };
  for (const { op, req } of calls) {
    if (op === 'planParticipantContext' || op === 'selectParticipantContext') assert.deepEqual(req, context, op);
  }
});

await test('Building the preview refuses a skill dropped after context selection', async () => {
  const { host, calls } = policyFixture(legacyCodex);
  const select = host.selectParticipantContext;
  let previous;
  host.selectParticipantContext = (req) => {
    if (previous) return { ...previous, skills: [] };
    previous = select(req);
    return previous;
  };

  await assert.rejects(planSpawn(host, request), /Native context selection changed/);
  assert.equal(
    calls.some(({ op }) => op === 'prepareLaunch'),
    false,
  );
  assert.equal(existsSync(strictHome), false);
});

const multiple = declaredSelection(['claude', 'codex'], 'rev-multi-1');
await test('The library rejects ambiguity before selecting participant context', async () => {
  const { host, calls } = policyFixture(multiple);
  await assert.rejects(planSpawn(host, request), /Multiple harnesses are eligible/);
  assert.equal(
    calls.some((c) => c.op === 'selectParticipantContext'),
    false,
  );
});

for (const [mode, flags, io] of [
  ['dry-run', ['--dry-run'], { chooseHarness: async () => assert.fail('dry-run CLI must never prompt') }],
  ['non-TTY', [], { input: { isTTY: false, setEncoding() {}, async *[Symbol.asyncIterator]() {} } }],
]) {
  await test(`The ${mode} CLI refuses multiple harnesses`, async () => {
    const { host } = policyFixture(multiple);
    let output = '';
    const result = await expectFail(() =>
      runPromptobus([...strictArgs, ...flags], { host, cwd: WS, output: { write: (s) => (output += s) }, ...io }),
    );
    assert.ok(result.failed);
    assert.match(output + result.out, /Multiple harnesses/);
  });
}

await test('Interactive selection binds the attempt to the worker before resume', async (t) => {
  const task = 'strict-live-t20261206-000001';
  const launch = { ...request, task, worker: 'strict-interactive' };
  store.createTask(HOME, { id: task, title: 'Strict Launch Live Test', status: 'active', participants: [] });
  const { host, calls } = policyFixture(multiple, { live: true });

  const preview = await quiet(() => planSpawn(host, { ...launch, harness: 'claude' }));
  claudeSays([{ id: 'sess-strict-1', name: preview.name, state: 'working', pid: process.pid }]);
  calls.length = 0;
  let promptChoices;
  const driver = t.mock.method(claudeDriver, 'spawn');
  await quiet(() =>
    runPromptobus([...strictArgs, '--task', task, '--worker', launch.worker], {
      host,
      cwd: WS,
      output: { write() {} },
      chooseHarness: async (choices) => {
        promptChoices = choices;
        return 'claude';
      },
    }),
  );

  await t.test('Authorization and preparation name the same attempt and different checkouts', () => {
    const auth = calls.find((c) => c.op === 'authorizeLaunch').input;
    const prep = calls.find((c) => c.op === 'prepareLaunch').input;
    assert.deepEqual(promptChoices, ['claude', 'codex']);
    assert.equal(auth.phase, 'preflight');
    assert.equal(auth.target.harness, 'claude');
    assert.equal(auth.attempt.requestedCwd, realpathSync(REPO));
    assert.equal(prep.attempt.attemptId, auth.attempt.attemptId);
    assert.equal(prep.attempt.selectionRevision, auth.attempt.selectionRevision);
    assert.equal(prep.attempt.requestedCwd, auth.attempt.requestedCwd);
    assert.notEqual(prep.target.cwd, auth.attempt.requestedCwd);
    assert.equal(driver.mock.callCount(), 1);
  });

  claudeSays([]);
  await t.test('A disabled recorded driver cannot resume or select context', async () => {
    const { host, calls } = policyFixture(declaredSelection([], 'rev-disabled-1'), {
      live: true,
      decision: { status: 'refused', code: 'harness-disabled', detail: 'claude disabled' },
    });
    await assert.rejects(spawnRaw(host, launch), /harness-disabled.*claude disabled/);
    const { target } = calls.find((c) => c.op === 'authorizeLaunch').input;
    assert.equal(target.mode, 'resume');
    assert.equal(target.participant, 'worker:strict-interactive');
    assert.equal(target.harness, 'claude');
    assert.equal(
      calls.some((c) => c.op === 'selectParticipantContext'),
      false,
    );
    assert.equal(driver.mock.callCount(), 1);
  });

  await t.test('A mismatched checkout stops before driver spawn', async () => {
    const { host } = policyFixture(declaredSelection(['claude'], 'rev-prep-refuse'), {
      live: true,
      preparation: { status: 'refused', code: 'checkout-mismatch', detail: 'worktree mismatch' },
    });
    driver.mock.resetCalls();
    await assert.rejects(spawnRaw(host, launch), /checkout-mismatch.*worktree mismatch/);
    assert.equal(driver.mock.callCount(), 0);
  });
});

await test('Claude agents publishes the launched UUID and preserves foreign entries', () => {
  const name = 'listing probe';
  const id = '11111111-2222-4333-8444-555555555555';
  const foreign = { name: 'another session', id: 'foreign' };
  const entry = { name, id: 'alias' };
  claudeSays([entry, foreign]);
  const invoke = (...args) => {
    const result = spawnSync(path.join(BIN, 'claude'), args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.deepEqual(JSON.parse(invoke('agents', '--json')), [entry, foreign]);
  invoke('--bg', '--name', name, '--session-id', id);
  assert.deepEqual(JSON.parse(invoke('agents', '--json')), [{ name, id, sessionId: id, pid: process.pid }, foreign]);
});

process.env.PATH = PATH0;
after(() => {
  const serviceCleanup = spawnSync(
    process.execPath,
    [path.join(here, 'owned-service-cleanup.mjs'), serviceFixture.directory],
    { encoding: 'utf8', timeout: 15000 },
  );
  if (serviceCleanup.status !== 0) {
    if (serviceCleanup.stderr) process.stderr.write(serviceCleanup.stderr);
    throw (
      serviceCleanup.error ??
      new Error(`owned shared-service cleanup exited ${serviceCleanup.status} (${serviceCleanup.signal})`)
    );
  }
});
after(() => rmSync(SB, { recursive: true, force: true }));
