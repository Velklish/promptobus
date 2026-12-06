// Regression on the participant record that spawn itself writes. Run: npm test
//
// The plan-only checks elsewhere in this file take the spawn PLAN under test and never
// reach `spawnSync`: the coverage boundary there runs along the binary. Because of that the
// nine fields `upsertParticipant` puts into the task journal were checked by no test —
// the plan was checked, the plan write was not, and a drift between them would have
// been silent. A live case already passed nearby twice: one added `baseSha`, one —
// `title`, and both fields are covered only from the read side (`planReview` takes them
// from a planted journal).
//
// So here spawn is executed whole, and the boundary moves to two seams:
//
// - **git is real.** A clone with a local bare origin instead of the network:
//   `freshenRepo` does the same `fetch origin`, only over a path on disk, and
//   `createWorktree` opens a real branch and returns the real branch-point sha. There
//   is no git mock at all — what it actually does is checked.
// - **`claude` is stubbed on PATH.** The same trick and the same helper (`stubCommand`
//   from sandbox.mjs) as in promptobus-review.test.mjs: the script answers
//   `claude agents --json` with a given session list and `claude --bg` with a given
//   exit code. A live session is not started. The same way `npm` is stubbed in
//   worktree dependency-install checks: the real `npm` is never called.
import {
  chmodSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { check } from './check.mjs';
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

// realpath: the planner canonicalizes the root (macOS: /var → /private/var), and the
// test expectations must be compared to canonical paths.
// A space in the sandbox name is not decoration: the command `--dry-run` prints goes
// to a person in the terminal, and checking its quoting on a path without spaces
// means not checking it at all (review note). The whole spawn is also run on a path
// with a space.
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
  SKILL_KEYS,
  skillSettings,
  withToolVersion,
} = await import(spawnUrl);
const serviceFixture = ownedServiceFixture();
const NATIVE_SESSIONS = path.join(SB, 'native-sessions.json');
const nativeSessionFixture = (sessions, bgStatus = 0) => `
import * as nativeFs from 'node:fs';
const nativeArgs = process.argv.slice(2);
const nativeFile = ${JSON.stringify(NATIVE_SESSIONS)};
let nativeMap = {};
try { nativeMap = JSON.parse(nativeFs.readFileSync(nativeFile, 'utf8')); } catch {}
const nativeList = ${JSON.stringify(sessions)};
const nativeName = nativeArgs[nativeArgs.indexOf('--name') + 1];
const nativeId = nativeArgs[nativeArgs.indexOf('--session-id') + 1];
if (nativeArgs[0] === '--bg' && nativeList.some(entry => entry.name === nativeName)) {
  if (!nativeArgs.includes('--session-id') || !/^[0-9a-f-]{36}$/.test(nativeId)) throw new Error('Fixture launch has no authoritative UUID');
  nativeMap[nativeName] = {id:nativeId,alias:nativeList.find(entry=>entry.name===nativeName).id}; nativeFs.writeFileSync(nativeFile, JSON.stringify(nativeMap));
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
  process.stdout.write(JSON.stringify(nativeList.map(entry => { const own = nativeMap[entry.name]; return own && [own.alias,own.id].includes(entry.id) ? {...entry,id:own.id,sessionId:own.id,pid:${process.pid}} : entry; })));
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
const { installWorktreeDeps, npmCiCommand } = await import(path.join(here, '..', 'lib', 'worktree.js'));
const { IDENTITY_VARS } = await import(path.join(here, 'hygiene.mjs'));
const { claudeDriver } = await import(path.join(here, '..', 'lib', 'driver-claude.js'));
const store = await import(path.join(here, '..', 'lib', 'store.js'));
const { hostOf } = await import(path.join(here, '..', 'lib', 'host.js'));
const { planApprover } = await import(path.join(here, '..', 'lib', 'approver.js'));
const throughput = await import(path.join(here, '..', 'lib', 'model-routing', 'telemetry.js'));
const { GUARD_HOOK_EVENT, managedGuardHookCommand, guardHookSettings } = await import(
  path.join(here, '..', 'dist', 'hooks.js')
);
const { shellQuote } = await import(path.join(here, '..', 'lib', 'util.js'));

function rulesBlock(text, role, expectedFiles) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((line) => line.trim() === `${role} rules:`);
  if (start < 0 || expectedFiles.length === 0) return null;
  const printed = lines.slice(start + 1, start + 1 + expectedFiles.length).map((line) => line.trim());
  if (printed.length !== expectedFiles.length || printed.some((line, index) => line !== expectedFiles[index]))
    return null;
  return [`${role} rules:`, ...printed].join('\n');
}

check(
  `: participant keys — skillOverrides, and spawn reads them from workspace settings`,
  SKILL_KEYS.length > 0 && SKILL_KEYS.includes('skillOverrides'),
  SKILL_KEYS.join(', '),
);

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};

// --- workspace with a real clone ----------------------------------------

const WS = path.join(SB, 'ws');
mkdirSync(WS, { recursive: true });
writeFileSync(path.join(WS, 'AGENTS.md'), 'workspace\n');
writeHostConfig(WS, { tools: ['claude', 'cursor', 'codex'] });
mkdirSync(path.join(WS, '.claude'), { recursive: true });
writeFileSync(
  path.join(WS, '.claude', 'settings.json'),
  JSON.stringify({
    skillOverrides: { 'unneeded-skill': 'off' },
  }),
);
const settingsSample = skillSettings(WS);
check(
  ': spawn reads skillOverrides from workspace settings',
  settingsSample.skillOverrides?.['unneeded-skill'] === 'off',
  JSON.stringify(settingsSample),
);

const standaloneHost = hostOf(WS);
let standalonePluginDir;
const standalonePluginOutput = capture(() => {
  standalonePluginDir = participantPluginDir(standaloneHost);
});
const standaloneSkills = skillsNote({
  pluginDir: standalonePluginDir,
  driver: liftHarness(standaloneHost),
});
check(
  'PB-51: a standalone plugin-less host has no plugin warning and an honest skills note',
  standalonePluginDir === null &&
    standalonePluginOutput === '' &&
    /ships no workspace-skills plugin/.test(standaloneSkills) &&
    !/plugin directory is missing/.test(standaloneSkills),
  `${standalonePluginOutput} · ${standaloneSkills}`,
);

const checkedManifest = path.join(WS, '.workspace-plugin', 'manifest.json');
const declaredPluginHost = {
  ...standaloneHost,
  pluginDir: () => path.dirname(checkedManifest),
  pluginManifestRel: () => path.relative(WS, checkedManifest),
};
const declaredPluginOutput = capture(() => participantPluginDir(declaredPluginHost));
check(
  'PB-51: a declared plugin host warning names the manifest it checks',
  declaredPluginOutput.includes(checkedManifest) && !declaredPluginOutput.includes('.claude-plugin/plugin.json'),
  declaredPluginOutput,
);

// Origin is a bare repository on disk: `freshenRepo` talks to it with a real fetch,
// but never touches the network. With no origin at all the default branch would not
// be resolved, and the worktree would branch from HEAD — that is, a road life does
// not take would be checked.
const ORIGIN = path.join(SB, 'origin', 'orders-api.git');
const SEED = path.join(SB, 'seed');
mkdirSync(ORIGIN, { recursive: true });
mkdirSync(SEED, { recursive: true });
spawnSync('git', ['init', '--bare', '-b', 'main', ORIGIN], { encoding: 'utf8' });
g(SEED, 'init', '-b', 'main');
writeFileSync(path.join(SEED, 'AGENTS.md'), 'Rules of repository orders-api.\n');
writeFileSync(path.join(SEED, 'a.txt'), 'v1\n');
g(SEED, 'add', '.');
g(SEED, 'commit', '-m', 'init', '-q');
g(SEED, 'remote', 'add', 'origin', ORIGIN);
g(SEED, 'push', '-q', 'origin', 'main');

const REPO = path.join(WS, 'orders-api');

// Clone worktree directories are named by the task stamp, not by an assembled name.
// A name literal in a negative check idles in silence: half of such a pair ("worktree
// was not created") was already idle — the literal `a2a-ultra-ultracode-…` listed
// slugs in reverse order against the template `<task slug>-<worker slug>`, and a
// path that never exists the check honestly did not find. The task stamp always
// stands in the name and does not depend on the prefix.
const worktreesWithStamp = (stamp) => {
  const dir = path.join(REPO, '.promptobus-worktrees');
  return (existsSync(dir) ? readdirSync(dir) : []).filter((n) => n.includes(stamp));
};
spawnSync('git', ['clone', '-q', ORIGIN, REPO], { encoding: 'utf8' });

const BRIEF = path.join(SB, 'brief.md');
writeFileSync(BRIEF, '# Add a source field to the OrderCreated event\n\nEdits to the contract and the publishing.\n');

// --- stubbed claude --------------------------------------------------------

const BIN = path.join(SB, 'bin');
mkdirSync(BIN, { recursive: true });
const PATH0 = process.env.PATH;
// One script for both calls: `claude agents --json` is asked by awaitSession,
// `claude --bg …` starts the session. We tell them apart by the first argument —
// the same way the binary itself does. `bgStatus` sets the launch outcome: 0 —
// it came up, otherwise the refusal branch. `--version` is asked by binary
// resolve: spawn no longer launches the first `claude` it finds, it checks its
// version against the declared minimum.
//
// The scenario is JS through the shared sandbox helper (sandbox.mjs), not a raw
// `#!/bin/sh`: a file with no extension is not found on Windows at all
// (`resolveCommand` walks PATH × PATHEXT), and the test would go red there on
// working code.
const claudeSays = (sessions, bgStatus = 0, version = '2.1.295 (Claude Code)', warning = '') => {
  stubCommand(
    BIN,
    'claude',
    `${nativeSessionFixture(sessions, bgStatus)}
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(JSON.stringify(sessions))}); process.exit(0); }
process.stderr.write(${JSON.stringify(warning)});
process.stdout.write('backgrounded · sess-0001\\n');
process.exit(${bgStatus});`,
  );
  process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
};

// --- participant record on a successful spawn ------------------------------------

const HOME = store.promptobusHome(WS, hostOf(WS));
const TASK = 'sobytie-t20260827-120000';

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
check(
  'library spawn returns typed preparation from a fresh interrupted journal without healing it',
  JSON.stringify(coldPlan) === JSON.stringify(pendingContext) &&
    coldEngine.readTask(coldTask).participants.length === 1 &&
    planningTreeHash(coldHome) === coldHash,
);
// We create the task ourselves: a new one's id is assembled from the current
// second, and the session name computed before spawn for the stubbed `claude`
// would diverge from the one computed inside.
store.createTask(HOME, {
  id: TASK,
  title: 'the OrderCreated event in two services',
  slug: 'sobytie',
  stamp: 't20260827-120000',
});

const cacheOnlyHost = Object.create(hostOf(WS));
cacheOnlyHost.promptobusHome = () => coldHome;
const cacheFile = path.join(SB, 'empty-planner-cache.json');
cacheOnlyHost.routingPaths = () => ({ cacheFile, overlays: [] });
let previewsWithProbes = 0;
const cacheOnlyPlan = await planSpawn(cacheOnlyHost, {
  repo: 'orders-api',
  brief: BRIEF,
  task: coldTask,
  strategy: 'balanced',
  refresh: true,
  adapterFor: () => {
    previewsWithProbes++;
    return null;
  },
});
check(
  'library routing reads the cache without probing even when refresh is requested',
  cacheOnlyPlan.routing?.strategy === 'balanced' &&
    !existsSync(cacheFile) &&
    previewsWithProbes === 0 &&
    planningTreeHash(coldHome) === coldHash,
);

const opts = { repo: 'orders-api', brief: BRIEF, task: TASK, effort: 'high' };
const plan = await planSpawn(WS, opts);
const splitRuntimeHost = hostOf(WS);
splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
const splitRuntimePlan = await planSpawn(splitRuntimeHost, { ...opts, worker: 'current-runtime' });
check(
  'worker owned hooks use busArgv when the project guard has a distinct installed entry',
  splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${splitRuntimeHost.busArgv([])[0]}"`) &&
    !splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
  JSON.stringify(splitRuntimePlan.launch.settings.hooks),
);
check(
  'prompt: worker sees its absolute worktree and the session roots',
  path.isAbsolute(plan.worktreePath) &&
    plan.prompt.includes(`Your working directory is ${plan.worktreePath},`) &&
    plan.prompt.includes(
      `Allowed roots (session cwd and addDirs): ${[plan.worktreePath, ...plan.ruleDirs].join(', ')}`,
    ) &&
    plan.prompt.includes(`branch ${plan.branch}`),
  plan.prompt.slice(0, 500),
);
check(
  'prompt: the worker is told whom it may write, from the routing policy at lift',
  plan.prompt.includes(
    `## Whom you may write\n\n- orchestrator (all seven types) in task ${TASK}\n\nThe bus refuses a send to any other address.`,
  ) && plan.prompt.includes('prints the current list on its `you may write:` line'),
  plan.prompt.slice(plan.prompt.indexOf('## Whom you may write'), plan.prompt.indexOf('## Communication protocol')),
);
const preambleHost = hostOf(WS);
const originalPreamble = preambleHost.workerPreamble;
let preambleCtx;
preambleHost.workerPreamble = (ctx) => {
  preambleCtx = ctx;
  return originalPreamble(ctx);
};
const preamblePlan = await planSpawn(preambleHost, { ...opts, worker: 'preamble-context' });
check(
  'host API: workerPreamble receives the actual worktree path',
  preambleCtx?.worktreePath === preamblePlan.worktreePath && preamblePlan.prompt.includes(preamblePlan.worktreePath),
  JSON.stringify(preambleCtx),
);
// The lease reaches the worker by the preamble, addressed to it: no brief carries it.
check(
  'prompt: the worker receives an opt-in machine lease with its own address and task',
  plan.prompt.includes(`promptobus lease --as worker:orders-api --task ${TASK} -- <command…>`) &&
    plan.prompt.includes('generic machine lease remains opt-in') &&
    plan.prompt.includes('not required for ordinary full suites or gates') &&
    !readFileSync(BRIEF, 'utf8').includes('lease'),
  plan.prompt.slice(plan.prompt.indexOf('## Machine lease'), plan.prompt.indexOf('## Machine lease') + 400),
);
let SESSION_ID = 'sess-0001';
claudeSays([{ id: SESSION_ID, name: plan.name, state: 'working', pid: 4242 }]);

let actualLift;
const lifted = await capture(async () => {
  actualLift = await spawnWorker(WS, opts);
});
const actualCredential = JSON.parse(readFileSync(actualLift.env.PROMPTOBUS_CLIENT_FILE, 'utf8'));
SESSION_ID = actualNativeId(plan.name);

// Mechanism fields live in the v1 record `metadata`: the adapter writes them and
// reads them.
const record = store.participantOf(store.readTask(HOME, TASK), 'worker:orders-api');
const written = record?.metadata;
check(': spawn wrote the participant into the task journal', !!written, JSON.stringify(written));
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
check(
  ': launch provenance is recorded without changing the host writer version',
  lifted.includes(liftProvenance) &&
    written?.mechanismPath === plan.host.binPath() &&
    written?.mechanismVersion === plan.host.version &&
    written?.packagePath === PACKAGE_PATH &&
    written?.packageVersion === PACKAGE_VERSION &&
    written?.hostVersion === plan.host.version &&
    written?.binaryVersion === STUB_VERSION,
  liftProvenance +
    ' :: ' +
    JSON.stringify({
      mechanismPath: written?.mechanismPath,
      mechanismVersion: written?.mechanismVersion,
      packagePath: written?.packagePath,
      packageVersion: written?.packageVersion,
      hostVersion: written?.hostVersion,
      binaryVersion: written?.binaryVersion,
    }),
);
// Path is the only discriminator between a tree copy and an installed one at the same version,
// and a verdict run FROM the tree cannot show that the field follows the executing copy.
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
// ONE file is copied, so the copy loads only while `lib/provenance.js` imports nothing local.
// A local import added there breaks that, and the refusal is this verdict rather than the file.
let copiedLine;
try {
  const copied = await import(pathToFileURL(path.join(otherCopy, 'lib', 'provenance.js')).href);
  copiedLine = copied.provenanceLine(
    copied.launchProvenance(
      { version: '0.0.0-other', binPath: () => '/stand/promptobus.js' },
      { bin: '/stand/claude', version: null },
    ),
  );
} catch (e) {
  copiedLine =
    `the copy did not load: ${e.message} — lib/provenance.js now imports something local,` +
    ' and one copied file is no longer a copy of it. Copy what it imports, or move the check to a' +
    ' copied directory';
}
check(
  ': provenance names the copy that executes, not the tree that copy was taken from',
  copiedLine.includes(' package=' + path.join(otherCopy, 'package.json') + '@0.0.0-other') &&
    !copiedLine.includes(PACKAGE_PATH),
  copiedLine,
);
// Reconstruction from a record must not claim the READER's copy: a holder journal header
// would then name a copy that did not raise the session.
const reconstructed = provenanceLine(provenanceFromRecord({ ref: 'a record from another copy' }));
check(
  ': a record that does not name its copy is reported unresolved, not as the reader',
  reconstructed.includes('package=unresolved (the record does not name the copy that wrote it)') &&
    !reconstructed.includes(PACKAGE_PATH),
  reconstructed,
);
// Mechanism fields are checked by name. Checking them as one string is not allowed: a drift on one
// field must name itself, not hide behind a shared "objects are not equal".
check(
  ': name — what went into --name, participants are looked up by it in claude agents',
  written?.name === plan.name && plan.argv[plan.argv.indexOf('--name') + 1] === plan.name,
  written?.name,
);
check(
  ': worktreeName — the machine string the directory and branch are made from',
  written?.worktreeName === plan.wtName && plan.branch.endsWith(plan.wtName),
  written?.worktreeName,
);
check(
  ': baseSha — the real branch sha, not the base name',
  /^[0-9a-f]{40}$/.test(written?.baseSha ?? '') &&
    written.baseSha === spawnSync('git', ['-C', REPO, 'rev-parse', plan.branch], { encoding: 'utf8' }).stdout.trim(),
  written?.baseSha,
);
check(
  ': title — the work-slice title, the session name is assembled from it',
  written?.title === plan.workTitle && plan.name.includes(written.title),
  written?.title,
);
check(
  ': session — the identifier from claude agents, not from parsing output',
  written?.session === SESSION_ID,
  written?.session,
);
check(
  `: branch — the branch spawn opened`,
  written?.branch === plan.branch && plan.branch.startsWith('worktree-'),
  written?.branch,
);
check(
  ': worktree — the absolute directory path, and the directory exists',
  written?.worktree === plan.worktreePath && path.isAbsolute(written.worktree) && existsSync(written.worktree),
  written?.worktree,
);
check(
  ': repoAbs — the absolute clone path, the repository is named by the short name too',
  written?.repoAbs === REPO && written?.repo === 'orders-api',
  `${written?.repoAbs} · ${written?.repo}`,
);
check(
  ': model and effort — the ones that went into the command',
  written?.model === 'opus' &&
    written?.effort === 'high' &&
    plan.argv.includes('--effort') &&
    plan.argv[plan.argv.indexOf('--effort') + 1] === 'high',
  `${written?.model} · ${written?.effort}`,
);
// Permission mode: without the flag the worker goes to `auto`, the flag overrides
// for one spawn, an unknown value refuses before lift (the no-stack check is below,
// together with --effort).
check(
  ': without --permission-mode the worker is lifted in auto — the mode stands in argv explicitly',
  plan.permissionMode === 'auto' && plan.argv[plan.argv.indexOf('--permission-mode') + 1] === 'auto',
  `${plan.permissionMode} · ${plan.argv.join(' ')}`,
);
const bypass = await planSpawn(WS, { ...opts, worker: 'bypass', permissionMode: 'bypassPermissions' });
check(
  ': --permission-mode overrides the mode for one spawn and goes into argv',
  bypass.permissionMode === 'bypassPermissions' &&
    bypass.argv[bypass.argv.indexOf('--permission-mode') + 1] === 'bypassPermissions',
  bypass.argv.join(' '),
);
// Fields the plan does not invent: without --effort there is none at all, not an
// empty string.
check(
  ': started — lift time in ISO',
  typeof written?.started === 'string' && !Number.isNaN(Date.parse(written.started)),
  written?.started,
);
// Journal and git must say the same: the branch from the record is checked out in
// its own directory.
check(
  ': the record agrees with git — the worktree directory is on the recorded branch',
  spawnSync('git', ['-C', written.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  }).stdout.trim() === written.branch,
);

// --- : the brief stays with the task ------------------------------------------------
//
// The file `--brief` names belongs to the orchestrator and is temporary; the assignment
// itself is the one document that explains a branch months later. After the lift the bus
// holds its own copy in the task files folder, next to the review diffs, and the lift
// output names the path — otherwise a person reading the journal has the diff and not
// what it was made by.
const briefKept = path.join(store.filesDir(HOME, TASK), 'brief-orders-api.md');
check(
  ': the brief is kept in the task files, and the text is the one that was passed',
  existsSync(briefKept) && readFileSync(briefKept, 'utf8').trim() === readFileSync(BRIEF, 'utf8').trim(),
  existsSync(briefKept) ? readFileSync(briefKept, 'utf8') : `${briefKept} does not exist`,
);
check(
  ': the lift output names the path the brief landed at',
  lifted.includes(briefKept),
  lifted
    .split('\n')
    .filter((l) => /brief/.test(l))
    .join(' | '),
);

// The copy is made when the worker is ALREADY up, and it is the last thing spawn does:
// after the warden. A write refusal there must not end the command with a running
// session, no report and no route back — what is lost is a copy, the orchestrator still
// holds the file it passed. `chmod` is the only way to refuse the write, and on Windows
// a read-only directory does not stop one — there the case is unreachable, not skipped
// silently.
if (process.platform !== 'win32') {
  const RO_TASK = 'readonly-t20260902-110000';
  store.createTask(HOME, {
    id: RO_TASK,
    title: 'a files folder that cannot be written',
    slug: 'readonly',
    stamp: 't20260902-110000',
  });
  const roOpts = { repo: 'orders-api', brief: BRIEF, task: RO_TASK, worker: 'kept' };
  const roPlan = await planSpawn(WS, roOpts);
  claudeSays([{ id: 'sess-ro', name: roPlan.name, state: 'working', pid: 4711 }]);
  resetCliCaches();
  const roFiles = store.filesDir(HOME, RO_TASK);
  chmodSync(roFiles, 0o500);
  let roText = '';
  let roThrew = '';
  try {
    roText = await capture(() => spawnWorker(WS, roOpts));
  } catch (e) {
    roThrew = e.message;
  } finally {
    chmodSync(roFiles, 0o700);
  }
  check(
    ': a files folder that cannot be written costs the brief, not the lift',
    !roThrew &&
      /the brief was not kept: /.test(roText) &&
      /the participant is up, spawn is not rolled back for this/.test(roText),
    roThrew ||
      roText
        .split('\n')
        .filter((l) => /brief/.test(l))
        .join(' | ') ||
      roText,
  );
  // The warden stands BEFORE the copy, and the driver's liftoff line AFTER it: the line
  // being printed is the proof the tail of the command ran past the failed write, rather
  // than the process leaving through the throw.
  check(
    ': after the failed copy the command runs to the end — the warden and the liftoff line are past it',
    roText.includes('backgrounded') && !existsSync(path.join(roFiles, 'brief-kept.md')),
    roText.split('\n').slice(-4).join(' | '),
  );
  resetCliCaches();
  claudeSays([{ id: SESSION_ID, name: plan.name, state: 'working', pid: 4242 }]);
}

// --- : participant mcp-config permissions --------------------------------------
//
// The config holds substituted tokens — that is why spawn output does not print
// them — and the file used to land as `-rw-r--r--` and was readable by any user
// on the machine. Both steps of the fix are checked: the mode on create and
// `chmod` on rewrite. The second is needed on its own — `mode` on `writeFileSync`
// only works on CREATE, and a repeat spawn (the normal restart of a dead worker)
// would otherwise leave the former 0644 forever.
const modeOf = (f) => statSync(f).mode & 0o777;
check(
  `: the worker's mcp-config is created with 0600 permissions`,
  modeOf(plan.mcpConfigPath) === 0o600,
  modeOf(plan.mcpConfigPath).toString(8),
);
const workerHttp = JSON.parse(readFileSync(plan.mcpConfigPath, 'utf8')).mcpServers.promptobus;
const workerServiceArgs = [
  '--client-file',
  actualLift.env.PROMPTOBUS_CLIENT_FILE,
  '--service-home',
  actualLift.env.PROMPTOBUS_SERVICE_HOME,
];
check(
  ': the config carries an HTTP credential reference without bearer bytes',
  workerHttp.headers === undefined &&
    scriptedHttpHelperBinary(workerHttp) === plan.host.binPath() &&
    workerHttp.headersHelper ===
      [plan.host.nodePath(), ...plan.host.busArgv(['service', 'headers', ...workerServiceArgs])]
        .map(shellQuote)
        .join(' ') &&
    !readFileSync(plan.mcpConfigPath, 'utf8').includes(actualLift.env.PROMPTOBUS_CLIENT_TOKEN) &&
    actualCredential.env.PROMPTOBUS_TASK === TASK,
);
// Rewrite is checked by the write itself, not by a second spawn: a repeat spawn
// of a live worker is a refusal, and it never reaches the config write.
chmodSync(plan.mcpConfigPath, 0o644);
writeSecret(plan.mcpConfigPath, readFileSync(plan.mcpConfigPath, 'utf8'));
check(
  ': a rewrite repairs permissions of an already-lying config, rather than leaving 0644',
  modeOf(plan.mcpConfigPath) === 0o600,
  modeOf(plan.mcpConfigPath).toString(8),
);
// The settings file carries no secrets, and the fix does not touch its permissions —
// otherwise the check above would pass on "closed everything in a row". We compare
// to a CONTROL file written next to it with ordinary `writeFileSync`, not to a
// constant (review note): under `umask 077` an ordinary write yields exactly 0600,
// and a check against a number would go red for no reason. The reverse ("the config
// differs from the control") is not asserted here for the same reason: under
// `umask 077` it does not differ, and closedness of the config is held by the
// check above — 0600 stands there as an explicit `chmod` and does not depend on
// umask at all.
const CONTROL = path.join(path.dirname(plan.settingsPath), 'control.json');
writeFileSync(CONTROL, '{}\n');
check(
  ': the participant settings file did not change permissions — it matches an ordinary write next to it',
  modeOf(plan.settingsPath) === modeOf(CONTROL),
  `settings ${modeOf(plan.settingsPath).toString(8)} · control ${modeOf(CONTROL).toString(8)}`,
);

// /: the participant settings file carries the loop-guard Stop hook. The hook
// from the workspace `.claude/settings.json` does not reach the participant
// session — its cwd is in the clone worktree. The FILE is checked, not the plan:
// `--settings` is read by the harness from disk, and if they drifted nobody would
// notice. The command is checked against the same function that puts the hook on
// the orchestrator: a second copy is not opened here — a drift of the two
// commands is exactly what is caught.
//
// : the participant command carries their IDENTITY — address, task, and home.
// That is its only path to the hook: a background session gets its environment
// from the daemon, and putting it there would mean handing a foreign address to
// neighbors.
const written426 = JSON.parse(readFileSync(plan.settingsPath, 'utf8'));
const guardGroup = written426.hooks?.[GUARD_HOOK_EVENT]?.[0]?.hooks?.[0];
const guardIdentity = { address: plan.address, taskId: plan.taskId, home: plan.home };
const wsHost = hostOf(WS);
check(
  ': the participant settings file carries the loop-guard Stop hook — the current runtime command',
  guardGroup?.type === 'command' && guardGroup?.command === managedGuardHookCommand(wsHost, guardIdentity),
  JSON.stringify(written426.hooks ?? null),
);
check(
  'SessionStart uses one ordered handler for native binding and the ordinary guard',
  written426.hooks?.SessionStart?.length === 1 &&
    written426.hooks.SessionStart[0].hooks?.length === 1 &&
    written426.hooks.SessionStart[0].hooks[0].type === 'command' &&
    written426.hooks.SessionStart[0].hooks[0].command ===
      `${managedGuardHookCommand(wsHost, guardIdentity)} ${workerServiceArgs.map(shellQuote).join(' ')}`,
  JSON.stringify(written426.hooks ?? null),
);
check(
  ': the participant hook command carries their identity as arguments, the layout hook does not',
  guardGroup?.command?.includes(
    ` --role ${shellQuote(plan.address)} --task ${shellQuote(plan.taskId)}` + ` --home ${shellQuote(plan.home)}`,
  ) && !guardHookSettings(wsHost)[GUARD_HOOK_EVENT][0].hooks[0].command.includes('--role'),
  `${guardGroup?.command} · layout: ${guardHookSettings(wsHost)[GUARD_HOOK_EVENT][0].hooks[0].command}`,
);
// Review note: values are quoted, not wrapped in double quotes — inside those the
// shell expands `$`. This file's sandbox already has a space in the name (see the
// header), and `--home` in the command must arrive in single quotes, not split
// across arguments.
check(
  ': a value with a space went into the hook command quoted, not as two arguments',
  / --home '[^']*promptobus-promptobus spawn[^']*'/.test(guardGroup?.command ?? ''),
  String(guardGroup?.command),
);

// --- : --task-title travels from the command line to the journal --------------
//
// The flag's own parse is not the subject here — that it reaches the work
// is. Between those two points it has two traps, both
// silent: the `...values` spread puts the kebab key past the library options, and
// `planSpawn` reads `opts.taskTitle`. A run of the real command, not a library
// call.
const CLI = path.join(here, '..', 'bin', 'promptobus.js');

// --- : flag-parse refusals — by the real command, no stack -------------
//
// The top-level catch lives only in a separate CLI process: a direct function
// call can check the throw class, but not the form a person sees. One run per
// reachable parse entry; for --brief both file branches are checked extra.
const cliRun = (args, env = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}`, ...env },
  });
  return { status: r.status, text: `${r.stdout}${r.stderr}` };
};
const noStack = (run) => run.status === 1 && !/\n\s+at /.test(run.text) && !/^Error:/m.test(run.text);
const launchHelp = cliRun(['--help']);
const workerHelp = launchHelp.text.split('spawn --repo')[1]?.split('spawn --teamlead')[0] ?? '';
check(
  ': CLI help separates Codex worker permission modes from the managed lead profiles',
  launchHelp.status === 0 &&
    workerHelp.includes('Codex worker permission modes: read-only, workspace-write;') &&
    !workerHelp.includes('full-access') &&
    launchHelp.text.includes('A Codex teamlead also takes --permission-mode full-access'),
  launchHelp.text,
);
const EMPTY_BRIEF = path.join(SB, 'empty-brief.md');
writeFileSync(EMPTY_BRIEF, '');
const briefRefusals = [
  cliRun(['spawn', '--repo', 'orders-api', '--dry-run']),
  cliRun(['spawn', '--repo', 'orders-api', '--brief', path.join(SB, 'net-briefa.md'), '--dry-run']),
  cliRun(['spawn', '--repo', 'orders-api', '--brief', EMPTY_BRIEF, '--dry-run']),
];
check(
  ': --brief — missing, nonexistent, and empty file are printed without a stack',
  briefRefusals.every(noStack) &&
    /needed --brief/.test(briefRefusals[0].text) &&
    /no assignment file/.test(briefRefusals[1].text) &&
    /assignment file is empty/.test(briefRefusals[2].text),
  briefRefusals.map((r) => `status=${r.status} ${r.text}`).join(' | '),
);

const goneSub = cliRun(['wait', '--timeout', '10m'], {
  PROMPTOBUS_HOME: HOME,
  PROMPTOBUS_TASK: TASK,
  PROMPTOBUS_ROLE: 'orchestrator',
});
check(
  ': the removed wait subcommand — unknown-command refusal, no stack and no help about it',
  noStack(goneSub) && /unknown command "wait"/.test(goneSub.text) && !/promptobus wait/.test(goneSub.text),
  `status=${goneSub.status} ${goneSub.text}`,
);

const badOlderThan = cliRun(['done', '--older-than', '0d']);
check(
  ': done --older-than with an invalid age is printed without a stack',
  noStack(badOlderThan) && /--older-than <days>/.test(badOlderThan.text),
  `status=${badOlderThan.status} ${badOlderThan.text}`,
);

const badEffort = cliRun([
  'promptobus',
  'spawn',
  '--repo',
  'orders-api',
  '--brief',
  BRIEF,
  '--task',
  TASK,
  '--worker',
  'bad-effort',
  '--effort',
  'turbo',
  '--dry-run',
]);
check(
  ': spawn --effort with an unknown value is printed without a stack',
  noStack(badEffort) && /--effort: unknown value "turbo"/.test(badEffort.text),
  `status=${badEffort.status} ${badEffort.text}`,
);
const badMode = cliRun([
  'promptobus',
  'spawn',
  '--repo',
  'orders-api',
  '--brief',
  BRIEF,
  '--task',
  TASK,
  '--worker',
  'bad-mode',
  '--permission-mode',
  'svoy',
  '--dry-run',
]);
check(
  ': spawn --permission-mode with an unknown value refuses without a stack and names the list',
  noStack(badMode) &&
    /--permission-mode: unknown value "svoy"/.test(badMode.text) &&
    /bypassPermissions/.test(badMode.text),
  `status=${badMode.status} ${badMode.text}`,
);

const codexWorkerMode = cliRun([
  'spawn',
  '--repo',
  'orders-api',
  '--brief',
  BRIEF,
  '--task',
  TASK,
  '--harness',
  'codex',
  '--worker',
  'bad-codex-mode',
  '--permission-mode',
  'full-access',
  '--dry-run',
]);
check(
  ': Codex worker preflight rejects full-access without recording a participant',
  noStack(codexWorkerMode) &&
    codexWorkerMode.text.includes(
      '--permission-mode: unknown value "full-access" — allowed: read-only, workspace-write',
    ) &&
    !store.participantOf(store.readTask(HOME, TASK), 'worker:bad-codex-mode'),
  codexWorkerMode.text,
);

const badWorker = cliRun([
  'promptobus',
  'spawn',
  '--repo',
  'orders-api',
  '--brief',
  BRIEF,
  '--task',
  TASK,
  '--worker',
  '!!!',
  '--dry-run',
]);
check(
  ': spawn --worker with an invalid name is printed without a stack',
  noStack(badWorker) && /--worker "!!!" does not yield a worker name/.test(badWorker.text),
  `status=${badWorker.status} ${badWorker.text}`,
);

for (const role of ['reviewer', 'approver']) {
  const reservedWorker = cliRun([
    'promptobus',
    'spawn',
    '--repo',
    'orders-api',
    '--brief',
    BRIEF,
    '--task',
    TASK,
    '--worker',
    `${role}-orders-api`,
    '--dry-run',
  ]);
  check(
    `: spawn reserves the ${role}- sidecar prefix from worker names`,
    noStack(reservedWorker) &&
      reservedWorker.status !== 0 &&
      reservedWorker.text.includes(`prefix is taken by the ${role}`),
    `status=${reservedWorker.status} ${reservedWorker.text}`,
  );
}

// --- : explicit --task with no journal — by the real command, no stack ----------
//
// The planner checks `taskExists` itself and used to throw a bare `Error`: a typo
// in the id arrived with a stack, even though `resolveTaskId` / `promptobus status`
// on the same text already use `GateError`. The top-level catch is only in a
// separate CLI process, as above.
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
check(
  ': spawn --task of a nonexistent task is printed without a stack',
  noStack(missingSpawnTask) && /task net-takoy-bl394 does not exist/.test(missingSpawnTask.text),
  `status=${missingSpawnTask.status} ${missingSpawnTask.text}`,
);

const DONE_TASK = 'bl-394-zakryta-t20260831-120000';
store.createTask(HOME, {
  id: DONE_TASK,
  title: 'closed task ',
  slug: 'bl-394-zakryta',
  stamp: 't20260831-120000',
});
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
check(
  ': spawn --task of a closed task is printed without a stack',
  noStack(closedSpawnTask) && /task bl-394-zakryta-t20260831-120000 is closed/.test(closedSpawnTask.text),
  `status=${closedSpawnTask.status} ${closedSpawnTask.text}`,
);

// Only spawn without `--task` opens a new task, and by this point in the file
// active tasks already exist — the command would sit in one of them and never
// reach the new-task title. So for the run they are closed and put back as they
// were. The edit goes past the door: `closeTask` is irreversible, and the
// mechanism has no command that returns a task to active.
const setStatus = (id, status) => {
  const file = store.taskFile(HOME, id);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status }, null, 2) + '\n');
};
const activeNow = store.activeTasks(HOME).map((t) => t.id);
for (const id of activeNow) setStatus(id, 'done');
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
for (const id of activeNow) setStatus(id, 'active');
const cliText = `${cliDry.stdout}${cliDry.stderr}`;
check(
  ': --task-title travels from the command line to the task title',
  cliDry.status === 0 && cliText.includes('will be created: Backlog run: spawn, wait, resolve'),
  `status=${cliDry.status} ${cliText}`,
);
// The SLICE title stays the slice title — the session name is assembled from it.
check(
  ': --task-title does not replace the work-slice title in the session name',
  cliText.includes('Worker: Add a source field to the OrderCreated event'),
  cliText
    .split('\n')
    .filter((l) => /session/.test(l))
    .join(' | '),
);

// --- : a foreign task and a pinned title — by the real command --------
//
// The subject is the same as the plan-only checks elsewhere in this file, but OUTPUT is
// checked. The refusal and the warning are printed by `spawn`, not the plan:
// leave them as plan fields — and both silences the task was opened for return
// exactly where a person reads them.
const GUARD_TASK = 'bl-232-chuzhaya-t20260828-123535';
const GUARD_TITLE = 'Run 0828c: reference, loop liveness, rules';
store.createTask(HOME, {
  id: GUARD_TASK,
  title: GUARD_TITLE,
  adapter: { slug: 'bl-232-chuzhaya', stamp: 't20260828-123535', titleExplicit: true },
  owner: 'sess-hozyain',
});
// There must be one active task: spawn without `--task` sits in the only one, and
// with several it would refuse with a list — that is, not the refusal we check.
const guardOthers = store
  .activeTasks(HOME)
  .map((t) => t.id)
  .filter((id) => id !== GUARD_TASK);
for (const id of guardOthers) setStatus(id, 'done');
// Session identity is put into the child-process environment: `sessionIdentity`
// reads `CLAUDE_CODE_SESSION_ID`, and without the substitution the check would
// depend on who started the run.
const guardRun = (session, ...args) => {
  const r = spawnSync(process.execPath, [CLI, 'spawn', '--repo', 'orders-api', '--brief', BRIEF, ...args], {
    encoding: 'utf8',
    cwd: WS,
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: session, PATH: `${BIN}${path.delimiter}${PATH0}` },
  });
  return { status: r.status, text: `${r.stdout}${r.stderr}` };
};
const unaddressedFile = store.taskFile(HOME, GUARD_TASK);
const unaddressedTask = JSON.parse(readFileSync(unaddressedFile, 'utf8'));
const unaddressedRecord = store.participantRecord('worker:unaddressed', { repo: 'other/repo' });
unaddressedRecord.metadata.address = null;
unaddressedTask.participants.push(unaddressedRecord);
writeFileSync(unaddressedFile, JSON.stringify(unaddressedTask, null, 2) + '\n');
for (const workerArgs of [[], ['--worker', 'named']]) {
  const unaddressedRun = guardRun('sess-hozyain', ...workerArgs, '--dry-run');
  check(
    `spawn: the sole active task tolerates a null participant address (${workerArgs.length ? 'explicit' : 'automatic'} worker)`,
    unaddressedRun.status === 0 &&
      unaddressedRun.text.includes(GUARD_TASK) &&
      !/TypeError|\n\s+at /.test(unaddressedRun.text),
    `status=${unaddressedRun.status} ${unaddressedRun.text}`,
  );
}
check(
  'spawn: planning leaves the unaddressed participant unchanged',
  readFileSync(unaddressedFile, 'utf8') === JSON.stringify(unaddressedTask, null, 2) + '\n',
);
const foreignRun = guardRun('sess-gost', '--dry-run');
check(
  `: the command refuses a foreign spawn without --task — owner, title, and route in the text`,
  foreignRun.status === 1 &&
    foreignRun.text.includes('sess-hozyain') &&
    foreignRun.text.includes('sess-gost') &&
    foreignRun.text.includes(GUARD_TITLE) &&
    foreignRun.text.includes(`--task ${GUARD_TASK}`) &&
    foreignRun.text.includes('mailbox {claim: true}') &&
    foreignRun.text.includes('spawn with --new-task') &&
    foreignRun.text.includes(`that track's messages`) &&
    /finished by its owner/.test(foreignRun.text),
  `status=${foreignRun.status} ${foreignRun.text}`,
);
// : the same refusal, but its FORM is checked. It lives in `planSpawn`, which is
// also called as a pure function — `fail()` is not available there, and the
// expected-outcome mark is the `GateError` class; the top-level catch of
// `agents.js` recognizes it by name and does not print the stack. Without the
// mark the most common legal bus outcome arrived at the orchestrator as
// `Error: task…` with four stack lines, i.e. looked like an internal CLI break.
check(
  ': the owner-gate refusal is printed without a stack — a legal outcome, not a break',
  foreignRun.status === 1 && !/\n\s+at /.test(foreignRun.text) && !/^Error:/m.test(foreignRun.text),
  `status=${foreignRun.status} ${foreignRun.text}`,
);

// --- : explicit and automatic new run --------------------------------
//
// One foreign active stays a gate without the flag. `--new-task` is an explicit
// fork, and with two actives and no bind there is still no choice to sit in, so
// a new task becomes the automatic outcome.
const forkRun = guardRun('sess-gost', '--new-task', '--worker', 'fork', '--dry-run');
check(
  ': --new-task opens a separate task next to one foreign one',
  forkRun.status === 0 && /will be created:/.test(forkRun.text) && !forkRun.text.includes(`task: ${GUARD_TASK}`),
  `status=${forkRun.status} ${forkRun.text}`,
);

const incompatibleNewTask = guardRun('sess-gost', '--new-task', '--task', GUARD_TASK, '--dry-run');
check(
  ': --new-task is incompatible with --task and refuses without a stack',
  noStack(incompatibleNewTask) && /--new-task is incompatible with --task/.test(incompatibleNewTask.text),
  `status=${incompatibleNewTask.status} ${incompatibleNewTask.text}`,
);

store.bindSession(HOME, GUARD_TASK, 'sess-hozyain');
const boundNewTask = guardRun('sess-hozyain', '--new-task', '--dry-run');
check(
  ': a live binding does not jump into a new run',
  noStack(boundNewTask) &&
    boundNewTask.text.includes(GUARD_TASK) &&
    /promptobus done/.test(boundNewTask.text) &&
    /another session/.test(boundNewTask.text),
  `status=${boundNewTask.status} ${boundNewTask.text}`,
);

const SECOND_ACTIVE = 'bl-389-vtoraya-t20260831-120000';
store.createTask(HOME, {
  id: SECOND_ACTIVE,
  title: 'a second active task',
  slug: 'bl-389-vtoraya',
  stamp: 't20260831-120000',
  owner: 'sess-drugaya',
});
const automaticNewTask = guardRun('sess-bez-privyazki', '--worker', 'avto', '--dry-run');
check(
  ': two actives with no binding automatically open a new task',
  automaticNewTask.status === 0 &&
    /will be created:/.test(automaticNewTask.text) &&
    !automaticNewTask.text.includes(`task: ${GUARD_TASK}`) &&
    !automaticNewTask.text.includes(`task: ${SECOND_ACTIVE}`),
  `status=${automaticNewTask.status} ${automaticNewTask.text}`,
);

const manyForOtherCommands = cliRun(['done'], { CLAUDE_CODE_SESSION_ID: 'sess-bez-privyazki' });
check(
  ': a refusal of other commands with several actives names the --new-task entry',
  noStack(manyForOtherCommands) &&
    manyForOtherCommands.text.includes(GUARD_TASK) &&
    manyForOtherCommands.text.includes(SECOND_ACTIVE) &&
    manyForOtherCommands.text.includes('promptobus spawn --new-task'),
  `status=${manyForOtherCommands.status} ${manyForOtherCommands.text}`,
);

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
check(
  ': an explicit --task passes, and --task-title prints a warning and does not touch the title',
  keptRun.status === 0 &&
    keptRun.text.includes('--task-title ignored') &&
    keptRun.text.includes(GUARD_TITLE) &&
    !keptRun.text.includes('will be renamed') &&
    store.readTask(HOME, GUARD_TASK).title === GUARD_TITLE,
  `status=${keptRun.status} ${keptRun.text}`,
);
// : the same command from the mailbox OWNER restamps the title — double
// explicitness, `--task` plus `--task-title`. The subject is the same as the
// refusal above — print; under `--dry-run` the journal is not touched at all, and
// the title on disk must stay as it was.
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
check(
  ': the owner with an explicit --task sees the rename, not a warning',
  stampRun.status === 0 &&
    stampRun.text.includes(`will be renamed: ${RESTAMP_TITLE}`) &&
    !stampRun.text.includes('--task-title ignored') &&
    store.readTask(HOME, GUARD_TASK).title === GUARD_TITLE,
  `status=${stampRun.status} ${stampRun.text}`,
);
store.closeTask(HOME, GUARD_TASK);
store.closeTask(HOME, SECOND_ACTIVE);
const afterClosedBinding = guardRun('sess-hozyain', '--dry-run');
check(
  ': a closed binding is not counted as live and does not block the next task',
  afterClosedBinding.status === 0 && /will be created:/.test(afterClosedBinding.text),
  `status=${afterClosedBinding.status} ${afterClosedBinding.text}`,
);
for (const id of guardOthers) setStatus(id, 'active');

// --- : an ambiguous name prints candidates, not [object Object] ------
//
// Candidates in `ResolveError` are DATA `{ nsPath, kind, personal }`, not ready
// strings: `formatCandidate` prints them (`resolve.js`). Spawn
// printed them by template substitution, i.e. would have given `[object Object]` —
// the orchestrator would have nothing to pick. The check looks at the candidate
// STRING, not at the fact of refusal: the fact of refusal is the same on a broken
// variant too.
const missingRepo = await planSpawn(WS, { repo: 'no-such-repo', brief: BRIEF }).then(
  () => '',
  (e) => e.message,
);
check(
  ': an unknown repository name names the path, not [object Object]',
  /was not found on disk/.test(missingRepo) &&
    missingRepo.includes('no-such-repo') &&
    !missingRepo.includes('[object Object]'),
  missingRepo,
);

// --- : grafting a track appends the task title -----------------------
//
// The plan is checked by the plan-only checks elsewhere in this file; here the
// subject is the journal: the task title must travel to disk, otherwise a run of three
// tracks would stay the work of one.
const BRIEF2 = path.join(SB, 'brief2.md');
writeFileSync(BRIEF2, '# Repo name resolution\n\nThe second line of the same run.\n');
const opts2 = { repo: 'orders-api', brief: BRIEF2, task: TASK, worker: 'resolve' };
const plan2 = await planSpawn(WS, opts2);
claudeSays([
  { id: SESSION_ID, name: plan.name, state: 'working', pid: 4242 },
  { id: 'sess-0002', name: plan2.name, state: 'working', pid: 4243 },
]);
// Between the CALLER's plan and the write a third track is grafted — that is how
// a neighboring spawn of the same run looks when it got ahead. What is checked
// here should be named exactly: `spawn()` recomputes the plan inside itself, so
// this is not a race reproduction, it is a through-path check — that the journal
// gets the assembly from the journal and the grafted track does not vanish from
// it. The fork "passed string versus recalc under the lock" is closed by the
// direct `retitleTask` check elsewhere in this suite, and the form of the intent
// — a check there too: one side was not enough, the second round fell on it.
store.upsertParticipant(
  HOME,
  TASK,
  store.participantRecord('worker:sosed', {
    repo: 'orders-api',
    title: 'Neighbour line',
    name: 'Worker: Neighbour line (0827-1200)',
  }),
);
await quiet(() => spawnWorker(WS, opts2));
check(
  ': the journal got the assembly from the journal, not the prediction from the caller plan',
  store.readTask(HOME, TASK).title ===
    'Add a source field to the OrderCreated event · Neighbour line · Repo name resolution',
  `${store.readTask(HOME, TASK).title} · prediction was "${plan2.retitle?.preview}"`,
);
check(
  ': a track grafted after the plan was not lost from the title',
  store.readTask(HOME, TASK).title.includes('Neighbour line') && !plan2.retitle.preview.includes('Neighbour line'),
  `${store.readTask(HOME, TASK).title} · ${plan2.retitle?.preview}`,
);
check(
  ': the title is assembled, not set by a person — there is no explicit mark',
  store.readTask(HOME, TASK).adapter.titleExplicit === undefined,
  String(store.readTask(HOME, TASK).adapter.titleExplicit),
);
// Session names stay SLICE titles: renaming the task does not touch them — they
// are already in the journal.
check(
  `: track session names were not rewritten by the task title`,
  store.participantOf(store.readTask(HOME, TASK), 'worker:orders-api').metadata.name === plan.name &&
    store.participantOf(store.readTask(HOME, TASK), 'worker:resolve').metadata.name === plan2.name,
);

// --- : old binary — version refusal, before a write to disk ----------------
//
// The refusal takes the process through fail(), so spawn is executed in a
// separate process. We look at two things at once: what was said and what stayed
// on disk after that.
const OLD_TASK = 'staryy-t20260827-140000';
store.createTask(HOME, {
  id: OLD_TASK,
  title: 'spawn on an old binary',
  slug: 'staryy',
  stamp: 't20260827-140000',
});
claudeSays([], 0, '2.1.100 (Claude Code)');
// Standalone resolveToolBin does not probe --version. The version gate is the
// tool object spawn already accepts: pass the declared HostToolBin refusal.
const oldTool = {
  ok: false,
  found: true,
  version: '2.1.100',
  reason: 'Claude Code: found version 2.1.100, need 2.1.169 or newer',
};
const oldRun = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(spawnUrl)});\n` +
      `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify({ repo: 'orders-api', brief: BRIEF, task: OLD_TASK, worker: 'staryy', tool: oldTool })});`,
  ],
  { encoding: 'utf8', env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const oldText = `${oldRun.stdout}${oldRun.stderr}`;
check(
  ': the refusal names the version, not an unknown flag',
  oldRun.status === 1 && /2\.1\.100/.test(oldText) && /2\.1\.169/.test(oldText) && !/unknown flag/.test(oldText),
  `status=${oldRun.status} ${oldText}`,
);
// The same text must not arrive twice in a row, ⚠ and ✖: for `note` `sayTool`
// moved in front of the refusal, but the reason is printed by `fail`, not by it.
check(
  ': the refusal reason is printed once, not as a warning and a refusal in a row',
  (oldText.match(/found version 2\.1\.100/g) ?? []).length === 1,
  oldText
    .split('\n')
    .filter((l) => /2\.1\.100/.test(l))
    .join(' | '),
);
check(
  ': nothing is opened on disk — neither a participant nor a worktree',
  !store.readTask(HOME, OLD_TASK).participants.some((p) => store.addressOf(p) === 'worker:staryy') &&
    worktreesWithStamp('t20260827-140000').length === 0,
  `${JSON.stringify(store.readTask(HOME, OLD_TASK).participants)} · ${worktreesWithStamp('t20260827-140000')}`,
);

// Effort remains requested configuration; labels cannot establish its effective value.
const ULTRA_TASK = 'ultracode-t20260828-170000';
store.createTask(HOME, {
  id: ULTRA_TASK,
  title: 'requested effort reporting',
  slug: 'ultracode',
  stamp: 't20260828-170000',
});
const spawnRun = (opts) =>
  spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(spawnUrl)});\n` +
        `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify(opts)});`,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
  );
check(
  'Claude retains an empty legacy effortMinVersion compatibility map',
  JSON.stringify(claudeDriver.options.effortMinVersion) === '{}',
);
for (const version of ['2.0.0', 'v2.1.100', '99.0.0', 'Claude unknown', null]) {
  check(
    `Claude effort ultracode is not refused by version label ${JSON.stringify(version)}`,
    claudeDriver.optionRefusal({ effort: 'ultracode' }, { version }) === null,
  );
}
const savedEffortMinVersion = claudeDriver.options.effortMinVersion;
claudeDriver.options.effortMinVersion = { max: '9.9.9' };
try {
  check(
    'legacy effortMinVersion entries cannot re-enable numeric admission',
    claudeDriver.optionRefusal({ effort: 'max' }, { version: '2.0.0' }) === null,
  );
} finally {
  claudeDriver.options.effortMinVersion = savedEffortMinVersion;
}
{
  let calls = 0;
  const host = {
    readToolVersion() {
      calls += 1;
      return '2.1.100 (Claude Code)';
    },
  };
  const filled = withToolVersion(claudeDriver, host, { ok: true, bin: 'claude' });
  const kept = withToolVersion(claudeDriver, host, filled);
  const quiet = withToolVersion({ options: { tool: 'cursor-agent' } }, host, { ok: true, bin: 'cursor-agent' });
  check(
    ': a declared driver is read once, and a driver that does not declare it is not',
    filled.version === '2.1.100 (Claude Code)' &&
      calls === 1 &&
      kept === filled &&
      quiet.version === undefined &&
      calls === 1,
    `calls=${calls} filled=${filled.version} quiet=${quiet.version}`,
  );
}
const ignoreEffortWarning =
  "Warning: Unknown --effort value 'ultracode' — ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.";
for (const [worker, status, output] of [
  ['ultra-warning', 0, ignoreEffortWarning],
  ['ultra-reject', 2, 'error: unsupported --effort ultracode'],
  ['ultra-ack', 0, 'effort acknowledged: ultracode'],
]) {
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
  check(
    `Claude actual ${worker} output and exit remain visible`,
    (status === 0 ? actual.status === 0 : actual.status !== 0) && text.includes(output),
    text,
  );
  check(
    `Claude ${worker} never reports requested ultracode as effective`,
    !/effective(?: effort)?[:= ]+ultracode/i.test(text),
    text,
  );
  if (status === 0) {
    const participant = store.participantOf(store.readTask(HOME, ULTRA_TASK), `worker:${worker}`);
    check(
      `Claude ${worker} metadata retains the requested effort and argv`,
      participant?.metadata?.effort === 'ultracode' &&
        planned.argv[planned.argv.indexOf('--effort') + 1] === 'ultracode',
    );
  }
}
const requestedDryRun = spawnRun({
  repo: 'orders-api',
  brief: BRIEF,
  task: ULTRA_TASK,
  worker: 'ultra-dry',
  effort: 'ultracode',
  dryRun: true,
});
check(
  'worker dry-run explicitly reports requested effort',
  requestedDryRun.status === 0 &&
    /requested effort: ultracode/.test(`${requestedDryRun.stdout}${requestedDryRun.stderr}`),
);

// --- : standalone host does not search install dirs ----------------------
//
// The origin consumer host walked ~/.local/bin. Dest resolveToolBin returns { ok, bin: name }
// and does not look at HOME. A missing name is an explicit HostToolBin refusal
// (the seam spawn already has); liftoff then never runs.
const GITONLY = path.join(SB, 'gitonly');
mkdirSync(GITONLY, { recursive: true });
symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), path.join(GITONLY, 'git'));
const FOUND_TASK = 'naydennyy-t20260827-150000';
store.createTask(HOME, {
  id: FOUND_TASK,
  title: 'spawn with a binary outside PATH',
  slug: 'naydennyy',
  stamp: 't20260827-150000',
});
const foundPlan = await planSpawn(WS, { repo: 'orders-api', brief: BRIEF, task: FOUND_TASK, worker: 'naydennyy' });
const offPathBin = path.join(SB, 'off-path');
claudeSays([{ id: 'sess-0003', name: foundPlan.name, state: 'working', pid: 4244 }]);
stubCommand(
  offPathBin,
  'claude',
  `${nativeSessionFixture([{ id: 'sess-0003', name: foundPlan.name, state: 'working', pid: 4244 }])}
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295 (Claude Code)\\n'); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(JSON.stringify([{ id: 'sess-0003', name: foundPlan.name, state: 'working', pid: 4244 }]))}); process.exit(0); }
process.stdout.write('backgrounded · ' + nativeId + '\\n');`,
);
const foundBin = path.join(offPathBin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
const foundNote = `claude not found in PATH — taken from ${offPathBin}`;
const foundEnv = { ...process.env, PATH: GITONLY };
ownedServiceFixture(foundEnv);
const foundRun = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(spawnUrl)});\n` +
      `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify({
        repo: 'orders-api',
        brief: BRIEF,
        task: FOUND_TASK,
        worker: 'naydennyy',
        tool: { ok: true, bin: foundBin, note: foundNote },
      })});`,
  ],
  { encoding: 'utf8', env: foundEnv },
);
const foundText = `${foundRun.stdout}${foundRun.stderr}`;
check(
  `: the binary is not on PATH — spawn lifts the worker with the absolute bin from HostToolBin`,
  foundRun.status === 0 &&
    store.readTask(HOME, FOUND_TASK).participants.some((p) => store.addressOf(p) === 'worker:naydennyy'),
  `status=${foundRun.status} ${foundText}`,
);
check(
  ': the found binary is named in the output together with the directory',
  foundText.includes(offPathBin) && /not found in PATH/.test(foundText),
  foundText,
);

const NONE_TASK = 'nekem-t20260827-160000';
store.createTask(HOME, {
  id: NONE_TASK,
  title: 'spawn without a binary',
  slug: 'nekem',
  stamp: 't20260827-160000',
});
const noneReason = 'claude: not found in PATH. Install: npm install -g @anthropic-ai/claude-code';
const noneRun = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(spawnUrl)});\n` +
      `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify({
        repo: 'orders-api',
        brief: BRIEF,
        task: NONE_TASK,
        worker: 'nekem',
        tool: { ok: false, reason: noneReason },
      })});`,
  ],
  { encoding: 'utf8', env: { ...process.env, PATH: GITONLY } },
);
const noneText = `${noneRun.stdout}${noneRun.stderr}`;
check(
  ': there is no binary — the refusal goes by HostToolBin.reason before a write to disk',
  noneRun.status === 1 && noneText.includes(noneReason),
  `status=${noneRun.status} ${noneText}`,
);
check(
  ': a no-binary refusal leaves nothing on disk',
  !store.readTask(HOME, NONE_TASK).participants.some((p) => store.addressOf(p) === 'worker:nekem'),
  JSON.stringify(store.readTask(HOME, NONE_TASK).participants),
);
claudeSays([], 0);

// --- : the participant is written BEFORE claude is launched ------------------------------
//
// The launch-refusal branch takes the process through fail() → process.exit(1),
// so spawn is executed in a separate process: otherwise it would take the test
// with it. We then look at the journal — the participant must be in place, even
// though the session did not come up.
const FAIL_TASK = 'sboy-t20260827-130000';
store.createTask(HOME, {
  id: FAIL_TASK,
  title: 'a spawn that did not come up',
  slug: 'sboy',
  stamp: 't20260827-130000',
});
claudeSays([], 3);
const failed = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(spawnUrl)});\n` +
      `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify({ repo: 'orders-api', brief: BRIEF, task: FAIL_TASK, worker: 'sboy' })});`,
  ],
  { encoding: 'utf8', env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const failText = `${failed.stdout}${failed.stderr}`;
check(
  ': spawn with a claude that did not come up refuses, rather than staying silent',
  failed.status === 1 && /claude --bg exited with code 3/.test(failText),
  `status=${failed.status} ${failText}`,
);
const afterFail = store.participantOf(store.readTask(HOME, FAIL_TASK), 'worker:sboy')?.metadata;
check(
  ': the participant is recorded, even though the claude launch failed',
  !!afterFail && !!afterFail.worktreeName && !!afterFail.branch,
  JSON.stringify(afterFail),
);
check(
  ': a failed lift records that its session reference was not recorded at write time',
  !!afterFail &&
    Object.hasOwn(afterFail, 'session') &&
    afterFail.session === null &&
    !Object.hasOwn(afterFail, 'sessionId'),
  JSON.stringify(afterFail),
);
check(
  ': the refusal names the route — repeat the same command',
  /repeat spawn with the same command/.test(failText),
  failText,
);
// What it is all for: a repeat of the same command no longer hits "the name
// collided with a foreign one". The worktree directory stayed on disk, and
// without a journal record planSpawn would refuse.
const failedWt = afterFail?.worktree;
check(
  `: the worktree directory of the failed spawn stayed on disk`,
  !!failedWt && existsSync(failedWt),
  String(failedWt),
);
// The brief is the mirror image of the record: the participant is written BEFORE the
// launch so a repeat sits in its own directory, and the brief is kept AFTER it — an
// assignment of a worker that never came up explains nothing and would be read as one
// somebody is working by.
const failedFiles = readdirSync(store.filesDir(HOME, FAIL_TASK)).filter((n) => n.startsWith('brief-'));
check(
  ': a refused spawn keeps no brief — the copy is made after the lift, not before it',
  failedFiles.length === 0,
  failedFiles.join(', '),
);
// A refusal here is not a test crash, it is a found trouble: without a journal
// record planSpawn throws "the name collided with a foreign one", and the check
// must name that, not take the process away.
let retry = null;
let retryErr = '';
try {
  retry = await planSpawn(WS, { repo: 'orders-api', brief: BRIEF, task: FAIL_TASK, worker: 'sboy', sessions: [] });
} catch (e) {
  retryErr = e.message;
}
check(
  ': a repeat recognizes its own directory, rather than taking it for a foreign one',
  !!retry && !!failedWt && retry.worktreePath === failedWt && retry.branch === afterFail.branch,
  retryErr || String(retry?.worktreePath),
);

// --- : in `--dry-run` the version is not asked ------------------------------
//
// Binary resolve launches `<bin> --version` — a process of about two hundred
// milliseconds — and `--dry-run` lifts nothing: a run of four tracks paid that
// probe four times for an answer that affects nothing. We check not by output
// but by a trail: the stubbed `claude` writes a mark on every launch of its own,
// and after a dry-run spawn there must be no mark at all. A check by one output
// line would also pass on a launched probe — the subject here is the process
// launch itself.
const PROBE_MARK = path.join(SB, 'probe-calls.log');
const DRY_TASK = 'suhoy-t20260828-160000';
store.createTask(HOME, {
  id: DRY_TASK,
  title: 'a dry spawn',
  slug: 'suhoy',
  stamp: 't20260828-160000',
});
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
check(
  ': --dry-run does not launch the binary at all — not a single version probe',
  !existsSync(PROBE_MARK),
  existsSync(PROBE_MARK) ? readFileSync(PROBE_MARK, 'utf8') : '',
);
check(
  ': silence about the version is named out loud, not left as a guess',
  dryOut.includes('version was not checked: dry-run'),
  dryOut.split('\n').slice(-6).join(' | '),
);
// A person copies the `--dry-run` command into the terminal. argv holds a
// session name with spaces and `·`, and joining through a space gave a string
// that fell apart into a dozen arguments: copied, it did not run at all. It is
// printed exactly for copying.
const dryCmd = dryOut.split('\n').find((l) => l.includes('&& claude ')) ?? '';
check(': the session name in the --dry-run command is quoted whole', dryCmd.includes(`'${dryPlan.name}'`), dryCmd);
// The check is exact, not "this way or that": the sandbox path has a space, so
// quoting must work, and an unquoted path does not pass it.
check(
  ': the directory in `cd` is quoted — the sandbox path has a space',
  dryPlan.cwd.includes(' ') && dryCmd.includes(`cd '${dryPlan.cwd}' && claude `),
  dryCmd,
);

// A real lift of a driver that declares readsVersion asks once. Dry-run already
// returned with the mark absent; this call is what writes it.
await quiet(() => spawnWorker(WS, { repo: 'orders-api', brief: BRIEF, task: DRY_TASK, worker: 'suhoy' }));
const probeLog = existsSync(PROBE_MARK) ? readFileSync(PROBE_MARK, 'utf8') : '';
check(
  ': a real spawn reads --version once and still launches the bin',
  (probeLog.match(/^--version$/gm) ?? []).length === 1 && /agents/.test(probeLog),
  probeLog || 'no mark',
);

// --- : lift of a worker and a reviewer goes through one helper ---------------------
//
// The "session appeared in claude agents" check now lives in
// `promptobus/liftoff.js` and both participants got it. Before it was only on
// the worker, and the reviewer block was a line-by-line copy without it. Here
// the worker half is checked: `claude --bg` reports success ("backgrounded",
// code 0), and there is no session in the list — that silent daemon failure the
// check was opened for. In a separate process: the refusal goes through fail()
// → process.exit(1).
const SILENT_TASK = 'tihiy-t20260829-110000';
store.createTask(HOME, {
  id: SILENT_TASK,
  title: 'spawn with a silent daemon failure',
  slug: 'tihiy',
  stamp: 't20260829-110000',
});
claudeSays([], 0);
const silent = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(spawnUrl)});\n` +
      `await m.spawn(${JSON.stringify(WS)}, ${JSON.stringify({
        repo: 'orders-api',
        brief: BRIEF,
        task: SILENT_TASK,
        worker: 'tihiy',
        awaitOptions: { tries: 2, delayMs: 1 },
      })});`,
  ],
  { encoding: 'utf8', env: { ...process.env, PATH: `${BIN}${path.delimiter}${PATH0}` } },
);
const silentText = `${silent.stdout}${silent.stderr}`;
check(
  `: there is no worker session in claude agents — a refusal, not a success report`,
  silent.status === 1 &&
    /claude --bg reported success, but there is no live session .* — worker was NOT started/.test(silentText) &&
    !/worker worker:tihiy lifted/.test(silentText),
  `status=${silent.status} ${silentText}`,
);
check(
  `: a refusal on a session that did not come up names the route — repeat spawn`,
  /repeat spawn with the same command/.test(silentText) &&
    /There will be no messages from this address/.test(silentText),
  silentText,
);
const silentWorker = store.participantOf(store.readTask(HOME, SILENT_TASK), 'worker:tihiy')?.metadata;
check(
  `: the silent worker record writes an explicit missing session reference`,
  !!silentWorker &&
    Object.hasOwn(silentWorker, 'session') &&
    silentWorker.session === null &&
    !Object.hasOwn(silentWorker, 'sessionId'),
  JSON.stringify(silentWorker),
);

// --- : a repeat spawn at a dismissed address calls the slice by the NEW brief ----------
//
// A live orchestrator case: `spawn --worker store` in a task where the address
// already worked as a former track and was dismissed from watch on acceptance
// lifted a session "Worker: Moving store into a package" under a brief about /448/449.
// Mechanically the worker worked by the new brief — only the name lied, and by
// the name a person in `claude agents` and the orchestrator find the work slice.
// The whole triple of record fields, the task title, and that `--dry-run`
// promises the same name that the live run will get are checked.
const TASK453 = 'povtor-t20260902-100000';
const TITLE_OLD = ' Moving store into a package';
const TITLE_NEW = '   Recover and the race stand';
// Dest `shortTitle` / brief heading trim collapse runs of space. Fixture bodies
// stay as transferred; checks compare the stored dest form.
const TITLE_NEW_STORED = 'Recover and the race stand';
store.createTask(HOME, { id: TASK453, title: TITLE_OLD, slug: 'povtor', stamp: 't20260902-100000' });
const BRIEF_OLD = path.join(SB, 'brief-406.md');
writeFileSync(BRIEF_OLD, `# ${TITLE_OLD}\n\nMoving the bus into a nested package.\n`);
const BRIEF_NEW = path.join(SB, 'brief-447.md');
writeFileSync(BRIEF_NEW, `# ${TITLE_NEW}\n\nJournal recover and the race stand.\n`);

const optsOld453 = { repo: 'orders-api', brief: BRIEF_OLD, task: TASK453, worker: 'store' };
const planOld453 = await planSpawn(WS, optsOld453);
claudeSays([{ id: 'sess-0406', name: planOld453.name, state: 'working', pid: 4406 }]);
resetCliCaches();
await quiet(() => spawnWorker(WS, optsOld453));
// Slice acceptance: the session was closed, the address dismissed from watch.
// The session list is empty — the former track's session is dead, and a repeat
// spawn at this address is legal.
const staleSidecar453 = throughput.throughputSidecarFile(HOME, TASK453, 'worker:store');
throughput.appendThroughputObservation(HOME, TASK453, 'worker:store', { output_tokens: 17 });
store.dismissParticipant(HOME, TASK453, 'worker:store');
claudeSays([]);
resetCliCaches();

// `sessions: {}` is the same seam the plan-only checks elsewhere in this file live on: the
// former track's session is closed, and the "this address is already running"
// gate must not see it. Without the seam the check would depend on HOW MUCH the
// names differ: return the title from the old record, and the name would match
// the stubbed session name — spawn would refuse "the participant is alive", the
// file would break on a refusal instead of a red check, and a mutation probe
// would name nothing.
const optsNew453 = { repo: 'orders-api', brief: BRIEF_NEW, task: TASK453, worker: 'store', sessions: {} };
const dry453 = await capture(() => spawnWorker(WS, { ...optsNew453, dryRun: true }));
resetCliCaches();
const planNew453 = await planSpawn(WS, optsNew453);
claudeSays([{ id: 'sess-0447', name: planNew453.name, state: 'working', pid: 4447 }]);
resetCliCaches();
const live453 = await capture(() => spawnWorker(WS, optsNew453));
const backRec = store.participantOf(store.readTask(HOME, TASK453), 'worker:store');
const back = backRec?.metadata;
const reusedSidecar = throughput.throughputSidecarFile(HOME, TASK453, 'worker:store');
check(
  ': a new lift clears the prior address sidecar before replacing its record',
  existsSync(reusedSidecar) && throughput.readThroughputSidecar(HOME, TASK453, 'worker:store') === null,
  JSON.stringify(throughput.readThroughputSidecar(HOME, TASK453, 'worker:store')),
);
const dryWorkerRules = rulesBlock(dry453, 'worker', planNew453.rules);
const liveWorkerRules = rulesBlock(live453, 'worker', planNew453.rules);
check(
  ': dry-run and real spawn print the same worker rules block',
  planNew453.rules.length > 0 &&
    dryWorkerRules !== null &&
    liveWorkerRules !== null &&
    dryWorkerRules === liveWorkerRules,
  `dry-run=${dryWorkerRules} · real=${liveWorkerRules}`,
);

// A failed telemetry cleanup must not turn a new assignment into a failed lift.
// The sidecar is restored after the probe so the remainder of the fixture can
// continue to exercise the ordinary task paths.
store.dismissParticipant(HOME, TASK453, 'worker:store');
throughput.appendThroughputObservation(HOME, TASK453, 'worker:store', { output_tokens: 19 });
chmodSync(staleSidecar453, 0o400);
claudeSays([{ id: 'sess-0447b', name: planNew453.name, state: 'working', pid: 4448 }]);
resetCliCaches();
let unwritableLiftError = null;
let unwritableLiftOut = '';
try {
  unwritableLiftOut = await capture(() => spawnWorker(WS, optsNew453));
} catch (e) {
  unwritableLiftError = e;
}
if (unwritableLiftError) {
  chmodSync(staleSidecar453, 0o600);
  await quiet(() => spawnWorker(WS, optsNew453));
} else {
  chmodSync(staleSidecar453, 0o600);
}
const unwritableDetail = unwritableLiftError
  ? `initial error: ${unwritableLiftError.message}; retry completed`
  : unwritableLiftOut;
check(
  ': an unwritable sidecar does not block a lift and names the telemetry loss',
  unwritableLiftError === null &&
    unwritableLiftOut.includes(`${staleSidecar453}: could not clear throughput sidecar`) &&
    store.participantOf(store.readTask(HOME, TASK453), 'worker:store')?.sessionRef ===
      store.participantOf(store.readTask(HOME, TASK453), 'worker:store')?.metadata?.name,
  unwritableDetail,
);

check(
  ': the slice title of one lifted again is from the new brief, not from the old record',
  back?.title === TITLE_NEW_STORED,
  `${back?.title} (in the brief "${TITLE_NEW}")`,
);
check(
  ': the session name is assembled from the new title, the old one is not in it',
  back?.name?.includes(TITLE_NEW_STORED) && !back?.name?.includes('Moving store'),
  back?.name,
);
check(
  ': sessionRef is rewritten together with the name — participants are looked up by it in claude agents',
  backRec?.sessionRef === back?.name && back?.name === planNew453.name,
  `${backRec?.sessionRef} · the plan promised "${planNew453.name}"`,
);
check(
  `: the task title is recalculated from participant lines on a repeat spawn too`,
  store.readTask(HOME, TASK453).title === TITLE_NEW_STORED,
  store.readTask(HOME, TASK453).title,
);
// A repeat lift at the same address is a NEW assignment, and the previous one is the
// only record of what the previous session worked by: the copy takes the next number
// instead of overwriting. Both files are read, not just counted — an overwrite would
// leave one file of the right name with the wrong text.
const briefFirst = path.join(store.filesDir(HOME, TASK453), 'brief-store.md');
const briefSecond = path.join(store.filesDir(HOME, TASK453), 'brief-store-2.md');
check(
  ': a repeat spawn with another brief keeps both — the previous one is not overwritten',
  existsSync(briefFirst) &&
    existsSync(briefSecond) &&
    readFileSync(briefFirst, 'utf8').trim() === readFileSync(BRIEF_OLD, 'utf8').trim() &&
    readFileSync(briefSecond, 'utf8').trim() === readFileSync(BRIEF_NEW, 'utf8').trim(),
  readdirSync(store.filesDir(HOME, TASK453)).join(', '),
);
// The `--dry-run` promise and the live run must match: the plan is printed to a
// person before lift, and if they drifted a dry run would check not what will
// be lifted.
check(
  ': --dry-run prints the same session name and the same future task title',
  dry453.includes(`session: "${back?.name}"`) && dry453.includes(`will be renamed: ${TITLE_NEW_STORED}`),
  dry453
    .split('\n')
    .filter((l) => /session|renamed/.test(l))
    .join(' | '),
);

// --- : bus identity in the environment of the participant session ITSELF ----------------------
//
// Actual HTTP launches receive their own scoped identity and credential references.
// The pure preview does not reserve that environment; hooks retain exact scope arguments.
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
check(
  ': the actual participant session receives its own scoped HTTP launch identity',
  seenEnv !== null && seenEnv.role === plan426.address && seenEnv.task === TASK426 && seenEnv.home === HOME,
  JSON.stringify(seenEnv),
);
check(
  ': the pure preview plan carries no actual HTTP launch identity',
  IDENTITY_VARS.every((name) => !(name in plan426.env)),
  JSON.stringify(Object.fromEntries(IDENTITY_VARS.map((n) => [n, plan426.env[n] ?? null]))),
);
check(
  ': the ordered participant hook command carries the same scoped identity',
  JSON.parse(readFileSync(plan426.settingsPath, 'utf8')).hooks?.[GUARD_HOOK_EVENT]?.[0]?.hooks?.[0]?.command?.includes(
    ` --role ${shellQuote(plan426.address)} --task ${shellQuote(TASK426)}` + ` --home ${shellQuote(HOME)}`,
  ) === true,
  readFileSync(plan426.settingsPath, 'utf8'),
);

// --- : spawn installs dependencies from package-lock.json --------------------
//
// Three outcomes on a stubbed `npm` on PATH — the real binary is never called.
// The lock is in a separate clone: orders-api has none, and earlier spawns in
// this file did not touch the step.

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

const NODE_REPO = path.join(WS, 'node-svc');
spawnSync('git', ['clone', '-q', ORIGIN, NODE_REPO], { encoding: 'utf8' });
writeFileSync(path.join(NODE_REPO, 'package.json'), `${JSON.stringify({ name: 'node-svc', private: true })}\n`);
writeFileSync(
  path.join(NODE_REPO, 'package-lock.json'),
  `${JSON.stringify({
    name: 'node-svc',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  })}\n`,
);
writeFileSync(path.join(NODE_REPO, '.gitignore'), 'node_modules\n');
g(NODE_REPO, 'add', '.');
g(NODE_REPO, 'commit', '-m', 'lock', '-q');

const BARE_REPO = path.join(WS, 'node-bare');
spawnSync('git', ['clone', '-q', ORIGIN, BARE_REPO], { encoding: 'utf8' });
writeFileSync(path.join(BARE_REPO, 'package.json'), `${JSON.stringify({ name: 'node-bare', private: true })}\n`);
writeFileSync(
  path.join(BARE_REPO, 'package-lock.json'),
  `${JSON.stringify({
    name: 'node-bare',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  })}\n`,
);
g(BARE_REPO, 'add', '.');
g(BARE_REPO, 'commit', '-m', 'lock without ignore', '-q');

const DEPS_TASK = 'deps-t20260903-180000';
store.createTask(HOME, {
  id: DEPS_TASK,
  title: 'worktree dependencies',
  slug: 'deps',
  stamp: 't20260903-180000',
});

clearNpm();
npmSays(0, { stdout: 'added 1 package in 12ms\n' });
const optsLock = { repo: 'node-svc', brief: BRIEF, task: DEPS_TASK, worker: 'withlock' };
const planLock = await planSpawn(WS, optsLock);
check(
  ': the plan preamble names the dependency install that a fresh spawn will run',
  planLock.prompt.includes(
    `Worktree dependencies: package-lock.json is present; a fresh spawn will run ${npmCiCommand()} before writing launch files.`,
  ),
  planLock.prompt.split('\n').find((l) => /Worktree dependencies/.test(l)) ?? planLock.prompt,
);
claudeSays([{ id: 'sess-lock', name: planLock.name, state: 'working', pid: 4501 }]);
resetCliCaches();
let lockRun = null;
const lockOut = await capture(() =>
  spawnWorker(WS, optsLock).then((r) => {
    lockRun = r;
  }),
);
const lockCalls = npmCalls();
const lockLog = `${planLock.worktreePath}.npm-ci.log`;
const ciArgs = npmCiCommand().split(' ').slice(1).join(' ');
check(
  ': in a worktree with package-lock.json spawn calls the install command',
  lockCalls.length === 1 && lockCalls[0].cwd === planLock.worktreePath && lockCalls[0].args.join(' ') === ciArgs,
  JSON.stringify(lockCalls),
);
check(
  ': a successful install is named in the output together with the duration',
  /worktree dependencies installed \(npm ci, \d+\.\d+ s\)/.test(lockOut) &&
    lockOut.includes(`installing dependencies from package-lock.json (${npmCiCommand()})`),
  lockOut,
);
check(
  ': the install log sits next to the directory and carries npm output',
  existsSync(lockLog) && readFileSync(lockLog, 'utf8').includes('added 1 package'),
  existsSync(lockLog) ? readFileSync(lockLog, 'utf8') : `no ${lockLog}`,
);
check(
  ': a successful install is named in the worker preamble and need not be repeated',
  String(lockRun?.prompt).includes(
    `Worktree dependencies were installed in this worktree: ${npmCiCommand()} already ran; ` +
      'you do not need to run it again at the root before you work.',
  ),
  String(lockRun?.prompt)
    .split('\n')
    .find((l) => /Worktree dependencies/.test(l)) ?? String(lockRun?.prompt),
);

// A repeat spawn keeps the surviving worktree and does not rerun or check its dependencies.
store.dismissParticipant(HOME, DEPS_TASK, 'worker:withlock');
claudeSays([]);
resetCliCaches();
const repeatOpts = { ...optsLock, sessions: {} };
const repeatPlan = await planSpawn(WS, repeatOpts);
check(
  ': a repeat plan warns that surviving worktree dependencies were not checked',
  /Worktree dependencies were not re-run or checked: this is a repeat spawn into an existing worktree\./.test(
    repeatPlan.prompt,
  ),
  repeatPlan.prompt.split('\n').find((l) => /Worktree dependencies/.test(l)) ?? repeatPlan.prompt,
);
claudeSays([{ id: 'sess-lock-repeat', name: repeatPlan.name, state: 'working', pid: 4506 }]);
resetCliCaches();
let repeatRun = null;
await capture(() =>
  spawnWorker(WS, repeatOpts).then((r) => {
    repeatRun = r;
  }),
);
check(
  ': a repeat spawn keeps the dependency warning and does not call npm again',
  npmCalls().length === 1 &&
    String(repeatRun?.prompt).includes(
      'Worktree dependencies were not re-run or checked: this is a repeat spawn into an existing worktree.',
    ),
  `${JSON.stringify(npmCalls())} · ${
    String(repeatRun?.prompt)
      .split('\n')
      .find((l) => /Worktree dependencies/.test(l)) ?? repeatRun?.prompt
  }`,
);

clearNpm();
npmSays(0);
const dryLock = await capture(() => spawnWorker(WS, { ...optsLock, worker: 'drylock', dryRun: true }));
check(
  ': --dry-run prints the install intent and does not call npm itself',
  dryLock.includes(`worktree dependencies: ${npmCiCommand()}`) &&
    dryLock.includes(
      `Worktree dependencies: package-lock.json is present; a fresh spawn will run ${npmCiCommand()} before writing launch files.`,
    ) &&
    npmCalls().length === 0,
  dryLock,
);

clearNpm();
npmSays(0);
const optsNoLock = { repo: 'orders-api', brief: BRIEF, task: DEPS_TASK, worker: 'nolock' };
const planNoLock = await planSpawn(WS, optsNoLock);
claudeSays([{ id: 'sess-nolock', name: planNoLock.name, state: 'working', pid: 4502 }]);
resetCliCaches();
let noLockRun = null;
const noLockOut = await capture(() =>
  spawnWorker(WS, optsNoLock).then((r) => {
    noLockRun = r;
  }),
);
check(
  ': without package-lock.json npm is not called and the preamble says there is nothing to install',
  npmCalls().length === 0 &&
    String(noLockRun?.prompt).includes(
      'Worktree dependencies: no package-lock.json was found, so there is nothing to install.',
    ),
  `${JSON.stringify(npmCalls())} · ${
    String(noLockRun?.prompt)
      .split('\n')
      .find((l) => /Worktree dependencies/.test(l)) ?? noLockOut
  }`,
);

clearNpm();
npmSays(7, { stderr: 'ERESOLVE unable to resolve dependency tree\n' });
const optsFail = { repo: 'node-svc', brief: BRIEF, task: DEPS_TASK, worker: 'faillock' };
const planFail = await planSpawn(WS, optsFail);
claudeSays([{ id: 'sess-fail', name: planFail.name, state: 'working', pid: 4503 }]);
resetCliCaches();
let failRun = null;
const failDepsOut = await capture(() =>
  spawnWorker(WS, optsFail).then((r) => {
    failRun = r;
  }),
);
const failLog = `${planFail.worktreePath}.npm-ci.log`;
check(
  ': an npm ci refusal does not break spawn — the worker is lifted, there is a warning with the code and the command',
  failDepsOut.includes('worktree dependencies not installed') &&
    failDepsOut.includes('exited with code 7') &&
    failDepsOut.includes('ERESOLVE unable to resolve') &&
    failDepsOut.includes(`the worker will do it: ${npmCiCommand()}`) &&
    failDepsOut.includes(`log ${failLog}`) &&
    failDepsOut.includes(`installing dependencies from package-lock.json (${npmCiCommand()})`) &&
    /worker worker:faillock lifted/.test(failDepsOut) &&
    !!store.participantOf(store.readTask(HOME, DEPS_TASK), 'worker:faillock'),
  failDepsOut,
);
check(
  ': the refusal log is written and named in the warning',
  existsSync(failLog) && readFileSync(failLog, 'utf8').includes('ERESOLVE'),
  existsSync(failLog) ? readFileSync(failLog, 'utf8') : `no ${failLog}`,
);
check(
  ': a refused install names its reason, hand command, and first-status instruction in the preamble',
  String(failRun?.prompt).includes(
    `Worktree dependencies were NOT installed: exited with code 7: ERESOLVE unable to resolve dependency tree; run ${npmCiCommand()} by hand before you work, and say so in your first status.`,
  ),
  String(failRun?.prompt)
    .split('\n')
    .find((l) => /Worktree dependencies/.test(l)) ?? String(failRun?.prompt),
);

clearNpm();
process.env.PATH = `${BIN}${path.delimiter}${PATH0}`;
const emptyPath = path.join(SB, 'empty-path');
mkdirSync(emptyPath, { recursive: true });
const miss = installWorktreeDeps(planLock.worktreePath, { env: { ...process.env, PATH: emptyPath } });
check(
  ': no npm on PATH — why names PATH, not the ENOENT code',
  miss.ran === true && miss.ok === false && miss.why === 'was not found in PATH (npm)',
  JSON.stringify(miss),
);
const missSay = await capture(() => sayWorktreeDeps(miss));
check(
  ': the warning names the unified ENOENT reason and the command',
  missSay.includes('was not found in PATH (npm)') && missSay.includes(`the worker will do it: ${npmCiCommand()}`),
  missSay,
);

clearNpm();
npmSays(0);
const optsBare = { repo: 'node-bare', brief: BRIEF, task: DEPS_TASK, worker: 'barelock' };
const planBare = await planSpawn(WS, optsBare);
claudeSays([{ id: 'sess-bare', name: planBare.name, state: 'working', pid: 4505 }]);
resetCliCaches();
const bareOut = await capture(() => spawnWorker(WS, optsBare));
check(
  ': node_modules is outside ignore — a warning, spawn passed',
  bareOut.includes('git does not ignore node_modules in the worktree') &&
    /worker worker:barelock lifted/.test(bareOut) &&
    !lockOut.includes('git does not ignore node_modules in the worktree'),
  bareOut,
);

// HostToolBin: consumers read `bin`. A host that returns only the declared
// fields must still launch. A consumer that reads `path` again throws
// "file must be of type string" here — that is the mutation probe target.
const CONTRACT_TASK = 'bin-only-t20260904-000000';
store.createTask(HOME, {
  id: CONTRACT_TASK,
  title: 'host tool bin contract',
  slug: 'bin-only',
  stamp: 't20260904-000000',
});
const contractHost = hostOf(WS);
const resolveContractTool = contractHost.resolveToolBin;
contractHost.resolveToolBin = (name) => {
  const tool = resolveContractTool(name);
  return tool.ok ? { ok: true, bin: tool.bin } : tool;
};
const contractOpts = { repo: 'orders-api', brief: BRIEF, task: CONTRACT_TASK, worker: 'binonly' };
const contractPlan = await planSpawn(contractHost, contractOpts);
claudeSays([{ id: 'sess-bin', name: contractPlan.name, state: 'working', pid: 4600 }]);
resetCliCaches();
await quiet(() => spawnRaw(contractHost, contractOpts));
const contractRec = store.participantOf(store.readTask(HOME, CONTRACT_TASK), 'worker:binonly');
check(
  'HostToolBin: resolveToolBin returning only `bin` launches the worker',
  contractRec?.metadata?.session === actualNativeId(contractPlan.name),
  JSON.stringify(contractRec?.metadata),
);

// --- PB-8: the repository declares how to restore its generated process skills ------
//
// A repository that GENERATES its process skills — this one does: `backslop init` writes
// them and `.gitignore` keeps them out of git — handed a participant a worktree without
// them. Three workers came up that way; one noticed and two did not. The repository now
// declares the command in its own `promptobus.json`, spawn runs it in the fresh worktree,
// and the preamble says what happened either way.
//
// Every generator here is `node`, which is on the suite's reachable-binary list: a fixture
// reaching for anything else would not resolve under the sealed PATH at all.
const GENERATED = 'generated-skill.md';
const GEN_TASK = 'generator-t20260905-000000';
store.createTask(HOME, {
  id: GEN_TASK,
  title: 'a repository with its own generator',
  slug: 'generator',
  stamp: 't20260905-000000',
});
// The generator copies the task journal as it sees it. That is the ORDER under test: the
// participant record must already be in the journal when a long generator starts, or a
// Ctrl+C inside one leaves a directory the next spawn refuses to reuse.
const ORDER_MARK = path.join(SB, 'generator-saw-journal.json');
const GEN_SCRIPT = [
  "const fs = require('node:fs');",
  `fs.writeFileSync(${JSON.stringify(GENERATED)}, 'repository process skills');`,
  `fs.copyFileSync(${JSON.stringify(store.taskFile(HOME, GEN_TASK))}, ${JSON.stringify(ORDER_MARK)});`,
].join('');

const GEN_REPO = path.join(WS, 'gen-svc');
spawnSync('git', ['clone', '-q', ORIGIN, GEN_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(GEN_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', GEN_SCRIPT],
    },
    null,
    2,
  )}\n`,
);
// The generated file is ignored, which is the whole point of the field: a repository that
// kept its skills in git would need no generator.
writeFileSync(path.join(GEN_REPO, '.gitignore'), `${GENERATED}\n`);
g(GEN_REPO, 'add', '.');
g(GEN_REPO, 'commit', '-m', 'declare a process-skill generator', '-q');

const genOpts = { repo: 'gen-svc', brief: BRIEF, task: GEN_TASK, worker: 'gen' };
const genPlan = await planSpawn(WS, genOpts);
check(
  ': the plan names the declared generator and does not run it',
  genPlan.repoSkills?.kind === 'planned' &&
    genPlan.repoSkills.argv?.[0] === 'node' &&
    /declares a generator/.test(genPlan.prompt) &&
    !existsSync(path.join(genPlan.worktreePath, GENERATED)),
  JSON.stringify(genPlan.repoSkills?.kind),
);

claudeSays([{ id: 'sess-gen', name: genPlan.name, state: 'working', pid: 4700 }]);
resetCliCaches();
let genRun = null;
const genOut = await capture(() =>
  spawnWorker(WS, genOpts).then((r) => {
    genRun = r;
  }),
);
check(
  ': the generator ran in the fresh worktree and its files are there',
  existsSync(path.join(genPlan.worktreePath, GENERATED)) && /repository skills generated in the worktree/.test(genOut),
  genOut.slice(-400),
);
const genStatus = spawnSync('git', ['-C', genPlan.worktreePath, 'status', '--porcelain'], { encoding: 'utf8' });
check(
  ': git status in the worktree is clean — what the generator wrote is ignored',
  genStatus.status === 0 && genStatus.stdout.trim() === '',
  `${genStatus.stdout}${genStatus.stderr}`,
);
check(
  ': the preamble the participant was lifted with says the skills were laid out',
  /Repository process skills were laid out in this worktree/.test(String(genRun?.prompt)) &&
    genRun?.repoSkills?.kind === 'ok' &&
    String(genRun?.argv?.[genRun.argv.length - 1]) === genRun?.prompt,
  String(genRun?.prompt ?? '')
    .split('\n')
    .slice(0, 6)
    .join(' / '),
);

// The ordering, read from the journal the generator itself saw. A generator may block for
// minutes (`npx` over the network), and a Ctrl+C inside one used to leave a worktree
// directory with no record in the journal — after which a repeat spawn refuses with "the
// directory is taken, and the journal has no such worker" (review, major).
const sawJournal = existsSync(ORDER_MARK) ? JSON.parse(readFileSync(ORDER_MARK, 'utf8')) : null;
// The id in the v1 journal is the address with its separator flattened for the file
// system (`worker:gen` → `worker-gen`); the address itself is what the bus talks in.
const sawGen = sawJournal?.participants?.find((x) => x.id === 'worker-gen');
check(
  ': the participant was already in the journal when the generator started',
  Array.isArray(sawJournal?.participants) && !!sawGen,
  JSON.stringify(sawJournal?.participants?.map((x) => x.id)),
);
// And the worktree it saw was already made — the pair is what makes the window empty.
check(
  ': the journal the generator saw already carried the worktree of that participant',
  sawGen?.metadata?.worktree === genPlan.worktreePath,
  `${JSON.stringify(sawGen?.metadata?.worktree)} · ${genPlan.worktreePath}`,
);

// A repeat lift into a SURVIVING worktree does not run the generator again: it would be a
// write into a working tree nobody asked for. The branch is checked against the real
// directory rather than through a second lift — the seam is the `fresh` flag, and a lift
// is not what decides it.
rmSync(path.join(genPlan.worktreePath, GENERATED), { force: true });
const keptGen = runRepoGenerator({ worktreePath: genPlan.worktreePath }, { fresh: false });
check(
  ': a repeat lift into a surviving worktree does not re-run the generator',
  keptGen.kind === 'kept' && keptGen.argv?.[0] === 'node' && !existsSync(path.join(genPlan.worktreePath, GENERATED)),
  JSON.stringify(keptGen.kind),
);
check(
  ': and the preamble for that lift claims nothing about what is still there',
  /were not regenerated on this lift/.test(repoSkillsLine(keptGen)) && /was not checked/.test(repoSkillsLine(keptGen)),
  repoSkillsLine(keptGen),
);

// The declaration is read from the WORKTREE, not from the clone. The worktree is checked
// out from the base BRANCH, so an uncommitted edit in the clone — an orchestrator working
// in it while a worker is lifted — is not what the participant will see. The fixture makes
// the two disagree on purpose: the clone's working file declares a different generator,
// and the branch still declares the first one.
const CLONE_ONLY = 'from-the-clone.md';
writeFileSync(
  path.join(GEN_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(CLONE_ONLY)}, 'x')`],
    },
    null,
    2,
  )}\n`,
);
const GEN2_TASK = 'generator-two-t20260905-000000';
store.createTask(HOME, {
  id: GEN2_TASK,
  title: 'the clone and the working tree diverged',
  slug: 'generator-two',
  stamp: 't20260905-000000',
});
const gen2Opts = { repo: 'gen-svc', brief: BRIEF, task: GEN2_TASK, worker: 'gentwo' };
const gen2Plan = await planSpawn(WS, gen2Opts);
claudeSays([{ id: 'sess-gen2', name: gen2Plan.name, state: 'working', pid: 4704 }]);
resetCliCaches();
await quiet(() => spawnWorker(WS, gen2Opts));
check(
  ': the generator comes from the worktree, not from an uncommitted edit in the clone',
  existsSync(path.join(gen2Plan.worktreePath, GENERATED)) && !existsSync(path.join(gen2Plan.worktreePath, CLONE_ONLY)),
  `${GENERATED}=${existsSync(path.join(gen2Plan.worktreePath, GENERATED))} · ` +
    `${CLONE_ONLY}=${existsSync(path.join(gen2Plan.worktreePath, CLONE_ONLY))}`,
);

// A generator that refuses does NOT refuse the lift: the participant comes up and is told
// the exit code, and decides. Killing a lift over missing skills costs more than the skills.
const BAD_REPO = path.join(WS, 'gen-bad');
spawnSync('git', ['clone', '-q', ORIGIN, BAD_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(BAD_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', 'process.stderr.write("no network"); process.exit(3)'],
    },
    null,
    2,
  )}\n`,
);
g(BAD_REPO, 'add', '.');
g(BAD_REPO, 'commit', '-m', 'declare a generator that refuses', '-q');

const BAD_TASK = 'generator-bad-t20260905-000000';
store.createTask(HOME, {
  id: BAD_TASK,
  title: 'a generator that refused',
  slug: 'generator-bad',
  stamp: 't20260905-000000',
});
const badOpts = { repo: 'gen-bad', brief: BRIEF, task: BAD_TASK, worker: 'genbad' };
const badPlan = await planSpawn(WS, badOpts);
claudeSays([{ id: 'sess-genbad', name: badPlan.name, state: 'working', pid: 4701 }]);
resetCliCaches();
let badRun = null;
const badOut = await capture(() =>
  spawnWorker(WS, badOpts).then((r) => {
    badRun = r;
  }),
);
const badRecord = store.participantOf(store.readTask(HOME, BAD_TASK), 'worker:genbad');
check(
  ': a refusing generator does not refuse the lift, and the operator is warned',
  /repository skills NOT generated/.test(badOut) && /exited with code 3/.test(badOut) && !!badRecord?.metadata?.session,
  `${badOut.slice(-400)} · ${JSON.stringify(badRecord?.metadata?.session)}`,
);
check(
  ': the preamble names the failure and the exit code',
  badRun?.repoSkills?.kind === 'failed' &&
    badRun?.repoSkills?.code === 3 &&
    /Repository process skills were NOT laid out/.test(String(badRun?.prompt)) &&
    /exited with code 3/.test(String(badRun?.prompt)),
  String(badRun?.prompt ?? '')
    .split('\n')
    .slice(0, 6)
    .join(' / '),
);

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
check(
  ': a crashing Node generator names the terminal exception, not the recovered one, and keeps the full log',
  crash.kind === 'failed' &&
    crash.code === 1 &&
    /exited with code 1: Error: Cannot find module '.\/missing-generator-fixture\.cjs'/.test(crash.why) &&
    crashOut.includes(crash.why) &&
    !crashOut.includes('Node.js v') &&
    repoSkillsLine(crash).includes(crash.why) &&
    !repoSkillsLine(crash).includes('optional input unavailable') &&
    crashLog.includes('generator stdout') &&
    crashLog.includes('Error: optional input unavailable') &&
    crashLog.includes('Require stack:') &&
    /^\s+at\s+/m.test(crashLog) &&
    crashLog.includes('Node.js v'),
  `${crashOut}\n${crashLog}`,
);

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
check(
  ': a Node stack with a coded exception retains the exception header',
  coded.why === 'exited with code 1: Error [ERR_MODULE_NOT_FOUND]: Cannot find package fixture',
  coded.why,
);

const ordinaryOutput =
  'Error: optional input unavailable\n    at readInput (fixture:1:1)\nwrite failed\ncheck destination permissions\n';
const ordinary = runRepoGenerator(
  { worktreePath: BAD_REPO },
  {
    exec: () => ({ status: 4, stdout: 'setup started\n', stderr: ordinaryOutput }),
  },
);
check(
  ': a generator without a terminal Node exception keeps its useful tail and unmodified log',
  ordinary.kind === 'failed' &&
    ordinary.code === 4 &&
    ordinary.why === 'exited with code 4: write failed check destination permissions' &&
    readFileSync(ordinary.logPath, 'utf8') === `setup started\n${ordinaryOutput}`,
  ordinary.why,
);

// A declaration that is there but unusable is its own state, in the plan and in the
// preamble alike. Reading it as "no generator" would print the opposite of what the
// participant is told, and hide the reason a repository's skills went missing (review).
const ILL_REPO = path.join(WS, 'gen-ill');
spawnSync('git', ['clone', '-q', ORIGIN, ILL_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(ILL_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: 'npx --yes some-tool init',
    },
    null,
    2,
  )}\n`,
);
g(ILL_REPO, 'add', '.');
g(ILL_REPO, 'commit', '-m', 'declare a generator as a shell line', '-q');

const ILL_TASK = 'generator-ill-t20260905-000000';
store.createTask(HOME, {
  id: ILL_TASK,
  title: 'a generator as a string, not argv',
  slug: 'generator-ill',
  stamp: 't20260905-000000',
});
const illOpts = { repo: 'gen-ill', brief: BRIEF, task: ILL_TASK, worker: 'genill' };
const illPlan = await planSpawn(WS, illOpts);
const illDry = await capture(() => spawnWorker(WS, { ...illOpts, dryRun: true }));
check(
  ': a shell line where argv is required is its own state, and dry-run names the reason',
  illPlan.repoSkills?.kind === 'invalid' &&
    /must be a non-empty array of strings/.test(String(illPlan.repoSkills?.why)) &&
    /repository skills: .*must be a non-empty array of strings/.test(illDry) &&
    !/no generator declared/.test(illDry),
  illDry.split('\n').find((l) => l.includes('repository skills')) ?? illDry.slice(-300),
);
claudeSays([{ id: 'sess-genill', name: illPlan.name, state: 'working', pid: 4702 }]);
resetCliCaches();
let illRun = null;
await capture(() =>
  spawnWorker(WS, illOpts).then((r) => {
    illRun = r;
  }),
);
check(
  ': the lift happens anyway and the preamble names the broken declaration',
  illRun?.repoSkills?.kind === 'failed' &&
    /Repository process skills were NOT laid out/.test(String(illRun?.prompt)) &&
    /must be a non-empty array of strings/.test(String(illRun?.prompt)) &&
    !!store.participantOf(store.readTask(HOME, ILL_TASK), 'worker:genill')?.metadata?.session,
  String(illRun?.repoSkills?.why),
);

// A generator whose output the repository does NOT ignore hands the worker a branch dirty
// from its first second, and `done` never sweeps a dirty directory. It is not a refusal —
// the files are there and useful — but it must be said out loud (review).
const DIRT_REPO = path.join(WS, 'gen-dirt');
spawnSync('git', ['clone', '-q', ORIGIN, DIRT_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(DIRT_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', "require('node:fs').writeFileSync('not-ignored.md', 'skills')"],
    },
    null,
    2,
  )}\n`,
);
g(DIRT_REPO, 'add', '.');
g(DIRT_REPO, 'commit', '-m', 'declare a generator whose output is not ignored', '-q');

const DIRT_TASK = 'generator-dirt-t20260905-000000';
store.createTask(HOME, {
  id: DIRT_TASK,
  title: 'a generator leaves dirt',
  slug: 'generator-dirt',
  stamp: 't20260905-000000',
});
const dirtOpts = { repo: 'gen-dirt', brief: BRIEF, task: DIRT_TASK, worker: 'gendirt' };
const dirtPlan = await planSpawn(WS, dirtOpts);
claudeSays([{ id: 'sess-gendirt', name: dirtPlan.name, state: 'working', pid: 4703 }]);
resetCliCaches();
const dirtOut = await capture(() => spawnWorker(WS, dirtOpts));
check(
  ': a generator that leaves untracked files is reported, and the lift still passes',
  /repository skills generated in the worktree/.test(dirtOut) &&
    /the generator left 1 change\(s\) git can see in the worktree/.test(dirtOut) &&
    /not-ignored\.md/.test(dirtOut) &&
    /done will never sweep the directory/.test(dirtOut),
  dirtOut.slice(-500),
);

// The generator runs AFTER the dependency install, because it may run a tool the repository
// pins in its own lock. Before `npm ci` that tool is absent, or it is a copy an enclosing
// directory installed. The npm stub installs the very script the generator names, so the
// earlier order fails here with "Cannot find module" although the declaration is right.
const ADAPTER = 'generated-adapter.md';
const GEN_TOOL = path.join('node_modules', 'gen-tool', 'gen.js');
const GEN_TOOL_CODE = `require('node:fs').writeFileSync(${JSON.stringify(ADAPTER)}, 'adapter');`;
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
spawnSync('git', ['clone', '-q', ORIGIN, DEPS_GEN_REPO], { encoding: 'utf8' });
writeFileSync(path.join(DEPS_GEN_REPO, 'package.json'), `${JSON.stringify({ name: 'gen-deps', private: true })}\n`);
writeFileSync(
  path.join(DEPS_GEN_REPO, 'package-lock.json'),
  `${JSON.stringify({
    name: 'gen-deps',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  })}\n`,
);
const nestedPackage = path.join('integrations', 'bb');
mkdirSync(path.join(DEPS_GEN_REPO, nestedPackage), { recursive: true });
writeFileSync(path.join(DEPS_GEN_REPO, nestedPackage, 'package-lock.json'), '{"lockfileVersion":3}\n');
writeFileSync(path.join(DEPS_GEN_REPO, '.gitignore'), `node_modules\n${ADAPTER}\n`);
writeFileSync(
  path.join(DEPS_GEN_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', GEN_TOOL],
    },
    null,
    2,
  )}\n`,
);
g(DEPS_GEN_REPO, 'add', '.');
g(DEPS_GEN_REPO, 'commit', '-m', 'declare a generator that runs an installed tool', '-q');

const DEPS_GEN_TASK = 'generator-deps-t20261004-000000';
store.createTask(HOME, {
  id: DEPS_GEN_TASK,
  title: 'generator after the dependency install',
  slug: 'generator-deps',
  stamp: 't20261004-000000',
});
clearNpm();
const depsGenOpts = { repo: 'gen-deps', brief: BRIEF, task: DEPS_GEN_TASK, worker: 'gendeps' };
const depsGenPlan = await planSpawn(WS, depsGenOpts);
claudeSays([{ id: 'sess-gendeps', name: depsGenPlan.name, state: 'working', pid: 4705 }]);
resetCliCaches();
let depsGenRun = null;
const depsGenOut = await capture(() =>
  spawnWorker(WS, depsGenOpts).then((r) => {
    depsGenRun = r;
  }),
);
const depsGenStatus = spawnSync('git', ['-C', depsGenPlan.worktreePath, 'status', '--porcelain'], { encoding: 'utf8' });
check(
  ': a generator that runs an installed tool lays out its ignored files after npm ci, and tracked files stay clean',
  depsGenRun?.repoSkills?.kind === 'ok' &&
    npmCalls().length === 1 &&
    npmCalls()[0].cwd === depsGenPlan.worktreePath &&
    existsSync(path.join(depsGenPlan.worktreePath, ADAPTER)) &&
    depsGenStatus.status === 0 &&
    depsGenStatus.stdout.trim() === '' &&
    depsGenOut.indexOf('worktree dependencies installed') >= 0 &&
    depsGenOut.indexOf('worktree dependencies installed') <
      depsGenOut.indexOf('repository skills generated in the worktree'),
  `${JSON.stringify(depsGenRun?.repoSkills)} · ${depsGenStatus.stdout} · ${depsGenOut.slice(-600)}`,
);
check(
  ': the preamble names both outcomes, and the plan says the generator follows the install',
  /Repository process skills were laid out in this worktree/.test(String(depsGenRun?.prompt)) &&
    /Worktree dependencies were installed in this worktree/.test(String(depsGenRun?.prompt)) &&
    /after the checkout and any dependency install/.test(depsGenPlan.prompt),
  String(depsGenRun?.prompt ?? '')
    .split('\n')
    .filter((l) => /Repository process skills|Worktree dependencies/.test(l))
    .join(' / '),
);
check(
  ': a clean lift does not claim to have set up separately locked packages',
  existsSync(path.join(depsGenPlan.worktreePath, nestedPackage, 'package-lock.json')) &&
    !existsSync(path.join(depsGenPlan.worktreePath, nestedPackage, 'node_modules')) &&
    String(depsGenRun?.prompt).includes(
      'Separately locked packages may need their own setup; follow the repository instructions.',
    ),
  String(depsGenRun?.prompt ?? ''),
);
// Missing configuration is a different verdict from a gap: a locked repository that declares
// nothing gets its install and no generator, and is told there was none.
check(
  ': a repository with a lock and no declaration installs dependencies and runs no generator',
  lockRun?.repoSkills?.kind === 'none' &&
    /declares no generator/.test(String(lockRun?.prompt)) &&
    /Worktree dependencies were installed in this worktree/.test(String(lockRun?.prompt)),
  JSON.stringify(lockRun?.repoSkills),
);

// What git already saw before the generator started — an unignored `node_modules` the install
// left — is not the generator's: only paths new since it started are reported as its own.
const ATTR_REPO = path.join(SB, 'gen-attribution');
spawnSync('git', ['clone', '-q', ORIGIN, ATTR_REPO], { encoding: 'utf8' });
writeFileSync(path.join(ATTR_REPO, '.gitignore'), `${ADAPTER}\n`);
writeFileSync(
  path.join(ATTR_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', GEN_TOOL_CODE],
    },
    null,
    2,
  )}\n`,
);
g(ATTR_REPO, 'add', '.');
g(ATTR_REPO, 'commit', '-m', 'declare a generator', '-q');
mkdirSync(path.join(ATTR_REPO, 'node_modules'), { recursive: true });
writeFileSync(path.join(ATTR_REPO, 'node_modules', 'installed.js'), '');
const attributed = runRepoGenerator({ worktreePath: ATTR_REPO }, { fresh: true });
check(
  ": install leftovers git can see are not reported as the generator's",
  attributed.kind === 'ok' &&
    Array.isArray(attributed.dirt) &&
    attributed.dirt.length === 0 &&
    existsSync(path.join(ATTR_REPO, ADAPTER)),
  JSON.stringify(attributed),
);

// A refused install leaves the worktree without `node_modules`, and a generator that resolves its
// tool upward — `npx --no-install` does, and so does `require` — reaches the clone root's copy and
// succeeds. Its report must say the install refused, or that copy reads as the locked one.
const ENCL_REPO = path.join(WS, 'gen-enclosing');
spawnSync('git', ['clone', '-q', ORIGIN, ENCL_REPO], { encoding: 'utf8' });
writeFileSync(path.join(ENCL_REPO, 'package.json'), `${JSON.stringify({ name: 'gen-enclosing', private: true })}\n`);
writeFileSync(
  path.join(ENCL_REPO, 'package-lock.json'),
  `${JSON.stringify({
    name: 'gen-enclosing',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  })}\n`,
);
writeFileSync(path.join(ENCL_REPO, '.gitignore'), `node_modules\n${ADAPTER}\n`);
writeFileSync(
  path.join(ENCL_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', "require('gen-tool/gen.js')"],
    },
    null,
    2,
  )}\n`,
);
g(ENCL_REPO, 'add', '.');
g(ENCL_REPO, 'commit', '-m', 'declare a generator that resolves its tool upward', '-q');
mkdirSync(path.join(ENCL_REPO, path.dirname(GEN_TOOL)), { recursive: true });
writeFileSync(path.join(ENCL_REPO, GEN_TOOL), GEN_TOOL_CODE);
npmSays(7, { stderr: 'ERESOLVE unable to resolve dependency tree\n' });
const ENCL_TASK = 'generator-enclosing-t20261004-000000';
store.createTask(HOME, {
  id: ENCL_TASK,
  title: 'generator after a refused install',
  slug: 'generator-enclosing',
  stamp: 't20261004-000000',
});
const enclOpts = { repo: 'gen-enclosing', brief: BRIEF, task: ENCL_TASK, worker: 'genencl' };
const enclPlan = await planSpawn(WS, enclOpts);
claudeSays([{ id: 'sess-genencl', name: enclPlan.name, state: 'working', pid: 4706 }]);
resetCliCaches();
let enclRun = null;
const enclOut = await capture(() =>
  spawnWorker(WS, enclOpts).then((r) => {
    enclRun = r;
  }),
);
check(
  ': a generator that succeeds after a refused install carries the refusal to the operator and the preamble',
  enclRun?.repoSkills?.kind === 'ok' &&
    enclRun.repoSkills.missingDeps === 'refused' &&
    existsSync(path.join(enclPlan.worktreePath, ADAPTER)) &&
    !existsSync(path.join(enclPlan.worktreePath, 'node_modules')) &&
    /repository skills generated in the worktree \(.*\), but the dependency install refused before it/.test(enclOut) &&
    /Worktree dependencies were NOT installed/.test(String(enclRun?.prompt)) &&
    /But the dependency install refused before it, so this worktree has no complete node_modules: a tool it resolves/.test(
      String(enclRun?.prompt),
    ),
  `${JSON.stringify(enclRun?.repoSkills)} · ${enclOut.slice(-700)}`,
);

// A lock-less repository installs nothing, so its worktree has no `node_modules` either: the same
// upward resolution reaches the clone root's copy, and the preamble says why that can happen.
const NOLOCK_REPO = path.join(WS, 'gen-upward-nolock');
spawnSync('git', ['clone', '-q', ORIGIN, NOLOCK_REPO], { encoding: 'utf8' });
writeFileSync(path.join(NOLOCK_REPO, '.gitignore'), `node_modules\n${ADAPTER}\n`);
writeFileSync(
  path.join(NOLOCK_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', "require('gen-tool/gen.js')"],
    },
    null,
    2,
  )}\n`,
);
g(NOLOCK_REPO, 'add', '.');
g(NOLOCK_REPO, 'commit', '-m', 'declare an upward-resolving generator without a lock', '-q');
mkdirSync(path.join(NOLOCK_REPO, path.dirname(GEN_TOOL)), { recursive: true });
writeFileSync(path.join(NOLOCK_REPO, GEN_TOOL), GEN_TOOL_CODE);
clearNpm();
const nolockOpts = { repo: 'gen-upward-nolock', brief: BRIEF, task: ENCL_TASK, worker: 'gennolock' };
const nolockPlan = await planSpawn(WS, nolockOpts);
claudeSays([{ id: 'sess-gennolock', name: nolockPlan.name, state: 'working', pid: 4707 }]);
resetCliCaches();
let nolockRun = null;
await capture(() =>
  spawnWorker(WS, nolockOpts).then((r) => {
    nolockRun = r;
  }),
);
check(
  ': a lock-less repository whose generator resolves upward is told it ran without node_modules',
  nolockRun?.repoSkills?.kind === 'ok' &&
    nolockRun.repoSkills.missingDeps === 'absent' &&
    npmCalls().length === 0 &&
    existsSync(path.join(nolockPlan.worktreePath, ADAPTER)) &&
    /But this worktree had no node_modules when it started: a tool it resolves through node_modules/.test(
      String(nolockRun?.prompt),
    ) &&
    /Worktree dependencies: no package-lock\.json was found/.test(String(nolockRun?.prompt)),
  `${JSON.stringify(nolockRun?.repoSkills)} · ${String(nolockRun?.prompt ?? '')
    .split('\n')
    .filter((l) => /Repository process skills/.test(l))
    .join(' / ')}`,
);

// A generator that fails after a refused install is not sent to run itself again as if nothing
// else were wrong: the first step is to get the install working.
const FAILDEPS_REPO = path.join(SB, 'gen-fail-after-refusal');
spawnSync('git', ['clone', '-q', ORIGIN, FAILDEPS_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(FAILDEPS_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', 'process.exit(3)'],
    },
    null,
    2,
  )}\n`,
);
g(FAILDEPS_REPO, 'add', '.');
g(FAILDEPS_REPO, 'commit', '-m', 'declare a generator that needs dependencies', '-q');
const failDepsState = runRepoGenerator({ worktreePath: FAILDEPS_REPO }, { fresh: true, depsRefused: true });
const failDepsSay = await capture(() => sayRepoSkills(failDepsState));
check(
  ': a generator that fails after a refused install tells the worker to get the install working first',
  failDepsState.kind === 'failed' &&
    failDepsState.missingDeps === 'refused' &&
    /The dependency install refused before it: get npm ci working first, then run the command yourself/.test(
      repoSkillsLine(failDepsState),
    ) &&
    !/Run it yourself before you work/.test(repoSkillsLine(failDepsState)) &&
    /repository skills NOT generated: .*exited with code 3 — the dependency install refused before it/.test(
      failDepsSay,
    ),
  `${repoSkillsLine(failDepsState)} · ${failDepsSay}`,
);

// "git did not answer" is not "clean": what the generator left is then reported as unchecked.
const NOGIT_DIR = path.join(SB, 'gen-not-a-repository');
mkdirSync(NOGIT_DIR, { recursive: true });
writeFileSync(
  path.join(NOGIT_DIR, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: ['node', '-e', GEN_TOOL_CODE],
    },
    null,
    2,
  )}\n`,
);
const nogitState = runRepoGenerator({ worktreePath: NOGIT_DIR }, { fresh: true });
const nogitSay = await capture(() => sayRepoSkills(nogitState));
check(
  ': a generator whose leftovers git could not report says they were not checked',
  nogitState.kind === 'ok' &&
    nogitState.dirt === null &&
    /what the generator left was not checked: git did not answer in the worktree/.test(nogitSay) &&
    /What it left was not checked: git did not answer in this worktree/.test(repoSkillsLine(nogitState)),
  `${JSON.stringify(nogitState)} · ${nogitSay}`,
);

// A generator that edits a tracked file is a different fault from one that leaves untracked
// output: a `.gitignore` entry cures only the second, and the first must not be committed.
const TRACKED_REPO = path.join(SB, 'gen-tracked');
spawnSync('git', ['clone', '-q', ORIGIN, TRACKED_REPO], { encoding: 'utf8' });
writeFileSync(
  path.join(TRACKED_REPO, 'promptobus.json'),
  `${JSON.stringify(
    {
      generate: [
        'node',
        '-e',
        "const fs = require('node:fs'); fs.appendFileSync('a.txt', 'generated\\n'); " +
          "fs.mkdirSync('loose', { recursive: true }); fs.writeFileSync('loose/skill.md', 'x');",
      ],
    },
    null,
    2,
  )}\n`,
);
g(TRACKED_REPO, 'add', '.');
g(TRACKED_REPO, 'commit', '-m', 'declare a generator that edits a tracked file', '-q');
const trackedState = runRepoGenerator({ worktreePath: TRACKED_REPO }, { fresh: true });
const trackedSay = (await capture(() => sayRepoSkills(trackedState))).split('\n');
const trackedWarn = trackedSay.find((l) => /tracked file/.test(l)) ?? '';
const looseWarn = trackedSay.find((l) => /git can see/.test(l)) ?? '';
check(
  ': a generator that changes a tracked file is told apart from its untracked leftovers',
  trackedState.kind === 'ok' &&
    /the generator changed 1 tracked file\(s\) in the worktree \(a\.txt\) — do not commit them/.test(trackedWarn) &&
    !/gitignore/.test(trackedWarn) &&
    /the generator left 1 change\(s\) git can see in the worktree \(loose\/skill\.md\)/.test(looseWarn) &&
    /\.gitignore/.test(looseWarn) &&
    !/a\.txt/.test(looseWarn) &&
    /changed tracked files \(a\.txt\) — do not commit those changes/.test(repoSkillsLine(trackedState)),
  `${JSON.stringify(trackedState.dirt)} · ${trackedSay.join(' / ')} · ${repoSkillsLine(trackedState)}`,
);

// And the default: a repository that declares nothing says so, so a participant that
// SHOULD have had a generator can see there was none.
check(
  ': a repository with no declaration says so in the preamble, and nothing is run',
  plan.repoSkills?.kind === 'none' && /declares no generator/.test(plan.prompt),
  JSON.stringify(plan.repoSkills),
);

// PB-201: the worker is told where the record's shape is published, and the path is
// checked against the file rather than against another copy of the string.
const handoff = plan.prompt.slice(plan.prompt.indexOf('## Hand-off form'));
check(
  'PB-204: the worker preamble carries the four header lines in order',
  plan.prompt.includes('## Hand-off form') &&
    ['Done', 'Gate', 'Open', 'Decide'].every(
      (word, i, all) => handoff.indexOf(`**${word}**`) > (i ? handoff.indexOf(`**${all[i - 1]}**`) : -1),
    ),
  handoff.slice(0, 400),
);
check(
  'PB-204: the body bound is the shared constant, and an unrun gate still gets its line',
  handoff.includes(`at most ${RESULT_BODY_MAX} characters`) &&
    /not run, because/.test(handoff) &&
    /an omitted line reads as a green one/.test(handoff),
  handoff.slice(0, 800),
);
check(
  'PB-201: the worker preamble names the gate record and the schema that exists',
  handoff.includes(GATE_RECORD_SCHEMA) &&
    existsSync(path.join(here, '..', GATE_RECORD_SCHEMA)) &&
    /type=artifact/.test(handoff) &&
    /git rev-parse HEAD/.test(handoff),
  handoff.slice(-900),
);
check(
  'PB-232: the worker preamble counts gates by command, and names each verification run after the aggregate',
  /card's own verification run is an entry of this same record/.test(handoff) &&
    handoff.includes(GATE_LINE_COUNTS) &&
    handoff.includes(GATE_LINE_VERIFICATION) &&
    /handover record does not gain a check for it/.test(handoff),
  handoff.slice(-1800),
);
// The reviewer resolves the record by stem, while the bus reply supplies the landed name.
check(
  'PB-204: the worker quotes its own send reply, including a numbered collision',
  handoff.includes(`\`${GATE_RECORD_STEM}-<your worker slug>.json\``) &&
    /immediate bus reply to your own/.test(handoff) &&
    /without ending the turn/.test(handoff) &&
    /the bus may append a number/.test(handoff) &&
    !/a file named anything else is never found/.test(handoff),
  handoff.slice(-700),
);
// PB-213: the gate record says what ran; this one says why the run means anything. The
// check is presence and shape — five named checks and no silent way past one — not length.
check(
  'PB-213: the worker preamble names the handover record and the schema that exists',
  handoff.includes(HANDOVER_RECORD_SCHEMA) &&
    existsSync(path.join(here, '..', HANDOVER_RECORD_SCHEMA)) &&
    handoff.includes(`\`${HANDOVER_RECORD_STEM}-<your worker slug>.json\``) &&
    /before the result/.test(handoff),
  handoff.slice(-1200),
);
// A shape the schema states in hex is asked for by the command that prints it: "the branch
// sha" alone is what an author answers with an abbreviation the comparison can never match.
check(
  'PB-213: the preamble names the command the shas come from, and whose exit code the probe records',
  /`git rev-parse HEAD` prints, at full length/.test(handoff) &&
    /the base sha you compared against, read the same way/.test(handoff) &&
    /with the mutation in place\*\* — not of the probe tool around it/.test(handoff),
  handoff.slice(-1800),
);
check(
  'PB-213: the preamble names all five checks and the refusal marker of each',
  /difference of verdict NAMES between the base commit and your branch/.test(handoff) &&
    /mutation probe/i.test(handoff) &&
    /`file:line`/.test(handoff) &&
    /git status --porcelain` at both ends/.test(handoff) &&
    /call environmental, flaky or pre-existing/.test(handoff) &&
    /gate command you did NOT run/.test(handoff),
  handoff.slice(-1800),
);
// PB-234: the field is optional in the schema, so nothing but this preamble makes a worker
// write it. A silent field is a field no record carries.
check(
  'PB-234: the preamble asks the probe to name its target, and says the bus refuses a miss',
  /`expected`/.test(handoff) &&
    /written down before the run/.test(handoff) &&
    /refuses the record when `reddened` does not carry that name/.test(handoff),
  handoff.slice(-1800),
);
check(
  'an earlier probe revision needs treeLag and matching revisions can omit it',
  /If its sha differs from the handover's `tree`, supply `checks\.mutationProbe\.treeLag`/.test(handoff) &&
    /Matching revisions need no `treeLag`/.test(handoff),
  handoff.slice(-2200),
);
check(
  'performed probes require coverage and notRun records carry only their reason',
  /A performed probe requires `checks\.mutationProbe\.coverage\.establishes` and `checks\.mutationProbe\.coverage\.doesNotEstablish`/.test(
    handoff,
  ) && /A `notRun` probe carries only its reason/.test(handoff),
  handoff.slice(-2200),
);
check(
  'PB-213: a check left out is not a check passed, and an impossible one is declared',
  /A check you leave out is not a check you passed/.test(handoff) &&
    /`notRun`/.test(handoff) &&
    /honestly declared impossible passes/.test(handoff) &&
    /does not run these checks for you/.test(handoff),
  handoff.slice(-900),
);

// PB-225 contract 1: the worker is told the same thing the reviewer's subject is built on,
// in the same words — one constant, so the two sides cannot drift. Without it a worker that
// attached a probe transcript has no reason to expect the reviewer to have been shown it.
check(
  'PB-225: the worker preamble quotes the attachment contract word for word',
  handoff.includes(ATTACHMENT_CONTRACT) &&
    /evidence you attached is evidence it has/.test(handoff) &&
    /a probe you only retell is not on record/.test(handoff),
  handoff.slice(-2600),
);

// The preamble says both halves of what the bus does with a record and must not contradict
// itself: it checks the SHAPE and refuses, it does not run or grade the checks themselves.
check(
  "PB-217: the preamble says the bus checks a record's shape, and says it once",
  /checks the record against that schema when you send it/.test(handoff) &&
    /checked against its schema at send too/.test(handoff) &&
    /checks the SHAPE of what you send against the schema and refuses/.test(handoff) &&
    !/does not validate what you send/.test(handoff),
  handoff.slice(-1200),
);

const { Readable } = await import('node:stream');
const { createMcpServer } = await import(path.join(here, '..', 'dist', 'index.js'));
const MCP_ARTIFACT_TASK = 'mcp-artifact-t20260913-120000';
const MCP_ARTIFACT_ADDRESS = 'worker:mcp-artifact';
const MCP_ARTIFACT_SESSION = 'mcp-artifact-session';
const mcpArtifactPath = path.join(SB, 'handoff-gate.patch');
writeFileSync(mcpArtifactPath, 'gate record\n');
store.createTask(HOME, { id: MCP_ARTIFACT_TASK, title: 'MCP artifact hand-off' });
store.upsertParticipant(
  HOME,
  MCP_ARTIFACT_TASK,
  store.participantRecord(MCP_ARTIFACT_ADDRESS, { session: MCP_ARTIFACT_SESSION }),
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
// The second send carried the same bytes: content addressing makes that lawful and free,
// and the reply is what tells the sender apart from the reply to a corrected file.
check(
  'PB-217: the MCP send reply names the file these bytes already landed under',
  / · the same content as handoff-gate\.patch \(2 names\)/.test(mcpText(mcpSecond)),
  mcpText(mcpSecond),
);
check(
  'PB-217: the first send of these bytes says nothing about a repeat',
  !/the same content as/.test(mcpText(mcpFirst)),
  mcpText(mcpFirst),
);
const mcpHeader = 'Gate: ' + mcpSecondName;
await mcpCall(3, { to: 'orchestrator', type: 'result', body: mcpHeader });
const mcpMessages = store.readInbox(HOME, MCP_ARTIFACT_TASK, 'orchestrator').messages;
const mcpResult = mcpMessages.find((message) => message.type === 'result');
check(
  'PB-204: MCP send returns the landed collision name and the header uses it',
  mcpFirstName === path.basename(mcpArtifactPath) &&
    mcpSecondName === 'handoff-gate-2.patch' &&
    mcpResult?.body === mcpHeader,
  mcpFirstName + ' / ' + mcpSecondName + ' / ' + mcpResult?.body,
);

const { guardVerdict } = await import(path.join(here, '..', 'lib', 'guard.js'));
const ORDER_TASK = 'handoff-order-t20260913-163533';
const ORDER_ADDR = 'worker:handoff-order';
store.createTask(HOME, { id: ORDER_TASK, title: 'artifact hand-off order' });
store.upsertParticipant(HOME, ORDER_TASK, store.participantRecord(ORDER_ADDR, { session: 'handoff-order-session' }));
// A record its published schema accepts: the hand-off ORDER is the subject here, and
// `send` refuses a document named as a record that its own schema rejects.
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
const unlandedName = orderSend('result', 'Gate: gates-not-landed-yet.json');
check(
  'PB-204.2: a dotted token that matches no landed artifact is not a claim',
  unlandedName?.message?.type === 'result' && !unlandedName?.message?.artifact,
  JSON.stringify(unlandedName?.message),
);
const victimPath = path.join(SB, 'gates-victim.json');
writeFileSync(victimPath, gateRecordText('npm run audit'));
store.upsertParticipant(HOME, ORDER_TASK, store.participantRecord('worker:source', { session: 'source-session' }));
store.sendMessage(HOME, ORDER_TASK, {
  from: 'worker:source',
  to: 'orchestrator',
  type: 'artifact',
  body: 'gate',
  artifactPath: victimPath,
});
const citeVictim = orderSend('result', 'Gate: gates-victim.json');
check(
  "PB-204.2: a result may cite another sender's landed artifact without linking it",
  citeVictim?.message?.type === 'result' && !citeVictim?.message?.artifact,
  JSON.stringify(citeVictim?.message),
);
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
let orphanErr = null;
try {
  orderSend('result', 'Gate: gates-orphan.json');
} catch (e) {
  orphanErr = e;
}
check(
  'PB-204.2: a landed name with no artifact message from any sender is refused',
  orphanErr?.message?.includes('no artifact message from any sender') === true,
  orphanErr?.message ?? 'no error',
);
orderSend('artifact', 'gate record', gateRecordPath);
const plain = orderSend('result', 'work complete, no artifact named in the header');
check(
  'PB-204.2: an artifactless result stays lawful',
  plain?.message?.type === 'result' && !plain?.message?.artifact,
  JSON.stringify(plain?.message),
);
const linked = orderSend('result', 'Gate: gates-handoff-order.json');
check(
  'PB-204.2: a result that claims a landed artifact links to its metadata id',
  linked?.message?.artifact && linked.message.artifact.length > 0,
  JSON.stringify(linked?.message),
);
const boldProse = orderSend(
  'result',
  [
    '- **Done** — closed',
    '- **Gate** — not run, because a reviewer runs nothing',
    '- **Open** — nothing',
    '- **Decide** — accept the lib/store.js edit and close PB-204.2',
  ].join('\n'),
);
check(
  'PB-204.2: bold-header prose with dotted words stays lawful when no artifact landed',
  boldProse?.message?.type === 'result' && !boldProse?.message?.artifact,
  JSON.stringify(boldProse?.message),
);
const boldUnlanded = orderSend(
  'result',
  ['- **Done** — x', '- **Gate** — gates-never-sent.json', '- **Open** — nothing', '- **Decide** — nothing'].join('\n'),
);
check(
  'PB-204.2: bold-header Gate naming an unlanded file is not a claim',
  boldUnlanded?.message?.type === 'result' && !boldUnlanded?.message?.artifact,
  JSON.stringify(boldUnlanded?.message),
);
const notesPath = path.join(SB, 'notes.md');
writeFileSync(notesPath, '# notes\n');
orderSend('artifact', 'notes', notesPath);
const substringProse = orderSend(
  'result',
  [
    '- **Done** — x',
    '- **Gate** — not run, because a reviewer runs nothing',
    '- **Open** — nothing',
    '- **Decide** — see release-notes.md for context',
  ].join('\n'),
);
check(
  'PB-204.2: a landed filename nested inside a longer word is not a claim',
  substringProse?.message?.type === 'result' && !substringProse?.message?.artifact,
  JSON.stringify(substringProse?.message),
);
const boldDecide = orderSend(
  'result',
  [
    '- **Done** — x',
    '- **Gate** — not run, because a reviewer runs nothing',
    '- **Open** — nothing',
    '- **Decide** — gates-handoff-order.json',
  ].join('\n'),
);
check(
  'PB-204.2: bold-header Decide naming a landed artifact links to its metadata id',
  boldDecide?.message?.artifact && boldDecide.message.artifact.length > 0,
  JSON.stringify(boldDecide?.message),
);
const pathDecide = orderSend(
  'result',
  [
    '- **Done** — x',
    '- **Gate** — not run, because a reviewer runs nothing',
    '- **Open** — nothing',
    '- **Decide** — files/gates-handoff-order.json',
  ].join('\n'),
);
check(
  'PB-204.2: a path-shaped Decide line still claims the landed basename',
  pathDecide?.message?.artifact && pathDecide.message.artifact.length > 0,
  JSON.stringify(pathDecide?.message),
);
const boldGatePeriod = orderSend(
  'result',
  [
    '- **Done** — x',
    '- **Gate** — gates 4, green 4; record gates-handoff-order.json.',
    '- **Open** — nothing',
    '- **Decide** — nothing',
  ].join('\n'),
);
check(
  'PB-204.2: bold-header Gate with trailing period still claims the landed name',
  boldGatePeriod?.message?.artifact && boldGatePeriod.message.artifact.length > 0,
  JSON.stringify(boldGatePeriod?.message),
);
const boldGateLinked = orderSend(
  'result',
  ['- **Done** — x', '- **Gate** — gates-handoff-order.json', '- **Open** — nothing', '- **Decide** — nothing'].join(
    '\n',
  ),
);
check(
  'PB-204.2: bold-header Gate naming a landed artifact links to its metadata id',
  boldGateLinked?.message?.artifact && boldGateLinked.message.artifact.length > 0,
  JSON.stringify(boldGateLinked?.message),
);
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
check(
  'PB-204.2: the first landed name in the Gate line wins across Gate and Decide',
  headerOrder?.message?.artifact === secondArt?.message?.artifact,
  JSON.stringify(headerOrder?.message),
);
const BEFORE_TASK = 'handoff-before-t20260913-163533';
store.createTask(HOME, { id: BEFORE_TASK, title: 'result before artifact' });
store.upsertParticipant(HOME, BEFORE_TASK, store.participantRecord('worker:before', { session: 'before-session' }));
store.upsertParticipant(HOME, BEFORE_TASK, store.participantRecord('worker:other', { session: 'other-session' }));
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
check(
  "PB-204.2: a result may cite another participant's gate record without linking it",
  citeBefore?.message?.type === 'result' && !citeBefore?.message?.artifact,
  JSON.stringify(citeBefore?.message),
);
const HANDOFF_GUARD_TASK = 'handoff-guard-t20260913-163533';
store.createTask(HOME, { id: HANDOFF_GUARD_TASK, title: 'artifact without result' });
store.upsertParticipant(
  HOME,
  HANDOFF_GUARD_TASK,
  store.participantRecord('worker:guard', { session: 'guard-session' }),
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
check(
  'PB-204.2: a gate-record artifact without a result blocks the turn',
  guardPending?.key?.startsWith('handoff:') === true && /record artifact was sent/.test(guardPending.reason),
  JSON.stringify(guardPending),
);
// PB-213: the second record is the same state — an artifact sent, the result still owed —
// and a verdict that knew only the gate record let this half of the hand-off end the turn.
const HANDOVER_GUARD_TASK = 'handover-guard-t20260916-150500';
store.createTask(HOME, { id: HANDOVER_GUARD_TASK, title: 'handover record without result' });
store.upsertParticipant(
  HOME,
  HANDOVER_GUARD_TASK,
  store.participantRecord('worker:guard', { session: 'guard-session' }),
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
check(
  'PB-213: a handover-record artifact without a result blocks the turn too',
  guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard')?.key?.startsWith('handoff:') === true,
  JSON.stringify(guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard')),
);
store.sendMessage(HOME, HANDOVER_GUARD_TASK, {
  from: 'worker:guard',
  to: 'orchestrator',
  type: 'result',
  body: 'Gate — handover-guard.json',
});
check(
  "PB-213: and the result releases it, the same way the gate record's does",
  guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard') === null,
  JSON.stringify(guardVerdict(HOME, HANDOVER_GUARD_TASK, 'worker:guard')),
);

// PB-233: a task this session lifted is repaired AFTER every debt of its own — the principle
// 03-cli § Guard and warden states, pinned where the two states coexist.
const LIFT_ORDER_SID = 'sess-pb233-order';
const LIFT_ORDER_DEBT = 'pb233-handoff-t20260917-110000';
const LIFT_ORDER_OTHER = 'pb233-lifted-t20260917-110100';
store.createTask(HOME, { id: LIFT_ORDER_DEBT, title: 'a handover debt', owner: LIFT_ORDER_SID });
store.upsertParticipant(HOME, LIFT_ORDER_DEBT, store.participantRecord('worker:guard', { session: 'guard-session' }));
store.createTask(HOME, { id: LIFT_ORDER_OTHER, title: 'lifted with mail', owner: LIFT_ORDER_SID });
store.upsertParticipant(HOME, LIFT_ORDER_OTHER, store.participantRecord('reviewer:api', { session: 'rev-session' }));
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
check(
  'PB-233: a handoff debt of this session outranks unread in a task it lifted',
  guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)?.key?.startsWith('handoff:') === true &&
    store.countInbox(HOME, LIFT_ORDER_OTHER, 'orchestrator') === 1,
  JSON.stringify(guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)),
);
store.sendMessage(HOME, LIFT_ORDER_DEBT, {
  from: 'worker:guard',
  to: 'orchestrator',
  type: 'result',
  body: 'Gate — gates-lifted-order.json',
});
check(
  'PB-233: with its own debt paid, the lifted task is what holds the turn',
  guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)?.key === `lifted:${LIFT_ORDER_OTHER}:1`,
  JSON.stringify(guardVerdict(HOME, LIFT_ORDER_DEBT, 'worker:guard', LIFT_ORDER_SID)),
);

// PB-233: the SPAWN door of handOverContactPoints. `spawn` hands this session's socket to every
// task it orchestrates, not only the one it is spawning into — the point follows the session.
const SPAWN_LIFT_SID = 'sess-pb233-spawn';
const SPAWN_LIFT_HERE = 'pb233-spawn-here-t20260917-120000';
const SPAWN_LIFT_OTHER = 'pb233-spawn-other-t20260917-120100';
const SPAWN_LIFT_SOCK = path.join(SB, 'pb233-spawn.sock');
store.createTask(HOME, { id: SPAWN_LIFT_HERE, title: 'the spawn task', owner: SPAWN_LIFT_SID });
store.createTask(HOME, { id: SPAWN_LIFT_OTHER, title: 'a second task of the same session', owner: SPAWN_LIFT_SID });
// The suite drops the messaging variables from its own environment (hygiene.mjs), so the socket
// under test is this fixture's and never a live person's.
const asSpawnSession = async (fn) => {
  const was = {
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    CLAUDE_CODE_MESSAGING_SOCKET: process.env.CLAUDE_CODE_MESSAGING_SOCKET,
    CLAUDE_CODE_MESSAGING_TOKEN: process.env.CLAUDE_CODE_MESSAGING_TOKEN,
  };
  process.env.CLAUDE_CODE_SESSION_ID = SPAWN_LIFT_SID;
  process.env.CLAUDE_CODE_MESSAGING_SOCKET = SPAWN_LIFT_SOCK;
  process.env.CLAUDE_CODE_MESSAGING_TOKEN = 'pb233';
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};
const spawnLiftOpts = { repo: 'orders-api', brief: BRIEF, task: SPAWN_LIFT_HERE, worker: 'pb233' };
await asSpawnSession(async () => {
  const spawnLiftPlan = await planSpawn(WS, spawnLiftOpts);
  claudeSays([{ id: 'sess-pb233-w', name: spawnLiftPlan.name, state: 'working', pid: 4242 }]);
  await quiet(() => spawnWorker(WS, spawnLiftOpts));
});
check(
  'PB-233: spawn hands the contact point to the task it spawns into AND to the other task this session orchestrates',
  store.readWake(HOME, SPAWN_LIFT_HERE, 'orchestrator')?.socket === SPAWN_LIFT_SOCK &&
    store.readWake(HOME, SPAWN_LIFT_OTHER, 'orchestrator')?.socket === SPAWN_LIFT_SOCK &&
    store.readWake(HOME, SPAWN_LIFT_OTHER, 'orchestrator')?.session === SPAWN_LIFT_SID,
  JSON.stringify({
    here: store.readWake(HOME, SPAWN_LIFT_HERE, 'orchestrator'),
    other: store.readWake(HOME, SPAWN_LIFT_OTHER, 'orchestrator'),
  }),
);

// PB-252: the refusal at a live address names the route to restart THAT participant. For Codex
// it used to be `done`, which closes the whole task and every session in it.
const RESTART_TASK = 'pb252-t20260924-120000';
store.createTask(HOME, {
  id: RESTART_TASK,
  title: 'restart route',
  slug: 'pb252',
  stamp: 't20260924-120000',
});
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
check(
  'PB-252: the restart route for a live Codex participant stops that one participant, not the task',
  restartRefusals.codex.includes(
    `restart — close the session first: promptobus stop worker:pb252-codex --task ${RESTART_TASK}.`,
  ) && !/\bdone\b/.test(restartRefusals.codex),
  restartRefusals.codex,
);
check(
  'PB-252: Claude and Cursor print the same one-participant stop, with the address and task filled in',
  ['claude', 'cursor'].every((h) =>
    restartRefusals[h].includes(
      `restart — close the session first: promptobus stop worker:pb252-${h} --task ${RESTART_TASK}.`,
    ),
  ),
  JSON.stringify(restartRefusals),
);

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
check(
  'spawn lifts the declared edits-tree owner under its name and keeps the worktree rights',
  ownerPlan.address === 'builder:named-owner' &&
    ownerPlan.prompt.includes(`promptobus lease --as builder:named-owner --task ${OWNER_TASK}`) &&
    ownerRecord?.role === 'builder' &&
    typeof ownerRecord?.metadata.assignmentAfterId === 'string' &&
    ownerRecord?.metadata.worktree === ownerPlan.worktreePath &&
    !store.participantOf(store.readTask(HOME, OWNER_TASK), 'worker:named-owner'),
  JSON.stringify({ plan: ownerPlan.address, record: ownerRecord }),
);
check(
  'a declared owner track title reaches the task title',
  ownerPlan.retitle?.preview === ownerPlan.workTitle && store.readTask(HOME, OWNER_TASK).title === ownerPlan.workTitle,
  JSON.stringify({ preview: ownerPlan.retitle?.preview, title: store.readTask(HOME, OWNER_TASK).title }),
);
store.sendMessage(HOME, OWNER_TASK, {
  from: 'builder:named-owner',
  to: store.ORCHESTRATOR,
  type: 'result',
  body: 'owner result',
});
let ownerAcceptance;
let ownerAcceptanceError;
try {
  ownerAcceptance = planApprover(ownerHost, {
    target: ownerPlan.worktreePath,
    task: OWNER_TASK,
    stepName: 'approver',
    dryRun: true,
  });
} catch (error) {
  ownerAcceptanceError = error.message;
}
check(
  'the spawned named owner result opens its main-tree gate without a worker alias',
  ownerAcceptance?.address === 'approver:named-owner' &&
    ownerAcceptance?.workerAddress === 'builder:named-owner' &&
    !store.participantOf(store.readTask(HOME, OWNER_TASK), 'worker:named-owner'),
  JSON.stringify({
    address: ownerAcceptance?.address,
    owner: ownerAcceptance?.workerAddress,
    error: ownerAcceptanceError,
  }),
);

// --- strict launch policy preflight & admission ordering ---------------------
{
  const { STRICT_LAUNCH_POLICY_VERSION } = await import(path.join(here, '..', 'dist', 'host-index.js'));
  const { runPromptobus } = await import(path.join(here, '..', 'lib', 'cli.js'));
  check('promptobus/host exports STRICT_LAUNCH_POLICY_VERSION = 1', STRICT_LAUNCH_POLICY_VERSION === 1);

  const strictHome = path.join(SB, 'strict-spawn-home');
  const strictRepo = 'orders-api';
  const strictRepoAbs = realpathSync(REPO);
  const strictSkill = path.join(SB, 'strict-spawn-skill');
  mkdirSync(strictSkill, { recursive: true });
  writeFileSync(path.join(strictSkill, 'SKILL.md'), '# STRICT_SPAWN_SKILL\n');
  const strictCli = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
  const cliSub = spawnSync(
    process.execPath,
    [strictCli, 'spawn', '--repo', strictRepo, '--brief', BRIEF, '--dry-run'],
    { cwd: WS, encoding: 'utf8', env: { ...process.env, PROMPTOBUS_HOME: strictHome } },
  );
  check(
    './bin/promptobus.js preserves standalone host fallback without strictLaunchPolicy',
    cliSub.status === 0 && cliSub.stdout.includes('dry-run: nothing written to disk'),
    cliSub.stderr,
  );

  const calls = [];
  let currentSelection = {
    status: 'ready',
    harnesses: [],
    source: 'declared',
    sourcePath: path.join(WS, 'promptobus.json'),
    revision: 'rev-strict-0',
  };
  let currentDecision = { status: 'allowed' };
  let currentPrep = { status: 'prepared' };
  const makeStrictHost = (useIsolatedHome = true) => {
    const base = hostOf(WS);
    return {
      ...base,
      ...(useIsolatedHome
        ? {
            promptobusHome: () => strictHome,
            declaredTools: () => {
              calls.push({ op: 'declaredTools' });
              return ['claude'];
            },
            resolveToolBin: (name) => {
              calls.push({ op: 'resolveToolBin', name });
              return { ok: true, bin: name === 'claude' ? stubClaude() : name, version: '2.1.295 (Claude Code)' };
            },
          }
        : {}),
      planParticipantContext: (req) => {
        calls.push({ op: 'planParticipantContext', req });
        return { status: 'ready' };
      },
      selectParticipantContext: (req) => {
        calls.push({ op: 'selectParticipantContext', req });
        return {
          rules: [],
          skills: [{ name: 'strict-spawn-skill', root: strictSkill, reason: 'Worker skill' }],
          resources: [],
        };
      },
      strictLaunchPolicy: {
        version: STRICT_LAUNCH_POLICY_VERSION,
        resolveHarnesses: async (input) => {
          calls.push({ op: 'resolveHarnesses', input });
          return currentSelection;
        },
        authorizeLaunch: async (input) => {
          calls.push({ op: 'authorizeLaunch', input });
          return currentDecision;
        },
        prepareLaunch: async (input) => {
          calls.push({ op: 'prepareLaunch', input });
          if (currentPrep.status !== 'prepared') return currentPrep;
          return {
            status: 'prepared',
            checkout: input.target.cwd,
            attemptId: input.attempt.attemptId,
            selectionRevision: input.attempt.selectionRevision,
            contextRevision: 'ctx-1',
            receiptId: 'rcpt-1',
            managedPaths: [],
          };
        },
      },
    };
  };

  const strictHost = makeStrictHost();
  for (const [label, sel, expectedRe] of [
    [
      'tools: []',
      {
        status: 'ready',
        harnesses: [],
        source: 'declared',
        sourcePath: path.join(WS, 'promptobus.json'),
        revision: 'r0',
      },
      /tools: \[\]/,
    ],
    [
      'unknown-harness refusal',
      { status: 'refused', code: 'unknown-harness', detail: 'bad tool id' },
      /unknown-harness.*bad tool id/,
    ],
    [
      'unknown harness id inside ready list',
      {
        status: 'ready',
        harnesses: ['bogus'],
        source: 'declared',
        sourcePath: path.join(WS, 'promptobus.json'),
        revision: 'r1',
      },
      /unknown-harness/,
    ],
    [
      'invalid-declaration refusal',
      { status: 'refused', code: 'invalid-declaration', detail: 'malformed manifest' },
      /invalid-declaration.*malformed manifest/,
    ],
    [
      'selection-required refusal',
      { status: 'refused', code: 'selection-required', detail: 'no proven choice' },
      /selection-required.*no proven choice/,
    ],
    [
      'missing-tools refusal',
      { status: 'refused', code: 'missing-tools', detail: 'tools key missing' },
      /missing-tools.*tools key missing/,
    ],
    [
      'scope-conflict refusal',
      { status: 'refused', code: 'scope-conflict', detail: 'workspace scope conflict' },
      /scope-conflict.*workspace scope conflict/,
    ],
  ]) {
    calls.length = 0;
    currentSelection = sel;
    let err = null;
    try {
      await spawnRaw(strictHost, { repo: strictRepo, brief: BRIEF, contextPurpose: 'technical' });
    } catch (error) {
      err = error;
    }
    check(
      `strict spawn early refusal (${label}) stops before selector, writer and driver`,
      !!err &&
        expectedRe.test(err.message) &&
        !existsSync(strictHome) &&
        calls.every((c) => c.op === 'resolveHarnesses'),
      JSON.stringify({ msg: err?.message, calls }),
    );
  }

  // Explicit authorizeLaunch refusal stops before selector, writer and driver.
  calls.length = 0;
  currentSelection = {
    status: 'ready',
    harnesses: ['codex'],
    source: 'verified-legacy',
    sourcePath: path.join(WS, 'promptobus.json'),
    revision: 'rev-legacy-1',
  };
  currentDecision = { status: 'refused', code: 'policy-conflict', detail: 'blocked by host policy' };
  let authErr = null;
  try {
    await spawnRaw(strictHost, { repo: strictRepo, brief: BRIEF, contextPurpose: 'technical' });
  } catch (error) {
    authErr = error;
  }
  check(
    'strict spawn preflight authorizeLaunch refusal stops before selector and driver',
    !!authErr &&
      /policy-conflict.*blocked by host policy/.test(authErr.message) &&
      !existsSync(strictHome) &&
      calls.map((c) => c.op).join(',') === 'resolveHarnesses,authorizeLaunch',
    JSON.stringify({ msg: authErr?.message, calls }),
  );

  // Single codex with empty --harness auto-selects codex and never touches claude.
  calls.length = 0;
  currentDecision = { status: 'allowed' };
  const dryCodex = await quiet(() =>
    planSpawn(strictHost, { repo: strictRepo, brief: BRIEF, contextPurpose: 'technical' }),
  );
  const dryOps = calls.map((c) => c.op);
  check(
    'strict planSpawn with sole codex and empty --harness picks codex without claude or prepareLaunch',
    dryCodex.driver.id === 'codex' &&
      !dryOps.includes('declaredTools') &&
      !dryOps.includes('prepareLaunch') &&
      !calls.some((c) => c.op === 'resolveToolBin' && c.name === 'claude') &&
      dryOps.indexOf('resolveHarnesses') < dryOps.indexOf('authorizeLaunch') &&
      dryOps.indexOf('authorizeLaunch') < dryOps.indexOf('selectParticipantContext'),
    JSON.stringify(dryOps),
  );

  // Multiple eligible harnesses refuse in library and non-TTY/dry-run CLI, and prompt in interactive CLI.
  currentSelection = {
    status: 'ready',
    harnesses: ['claude', 'codex'],
    source: 'declared',
    sourcePath: path.join(WS, 'promptobus.json'),
    revision: 'rev-multi-1',
  };
  calls.length = 0;
  let multiLibErr = null;
  try {
    await planSpawn(strictHost, { repo: strictRepo, brief: BRIEF, contextPurpose: 'technical' });
  } catch (error) {
    multiLibErr = error;
  }
  check(
    'multiple eligible harnesses without --harness or strategy refuse in library calls',
    !!multiLibErr &&
      /Multiple harnesses are eligible/.test(multiLibErr.message) &&
      !calls.some((c) => c.op === 'selectParticipantContext'),
    multiLibErr?.message,
  );

  const runCliRefusal = async (argv, extra = {}) => {
    let out = '';
    const res = await expectFail(() =>
      runPromptobus(argv, {
        host: strictHost,
        cwd: WS,
        output: { write: (s) => (out += s) },
        ...extra,
      }),
    );
    return { out: `${out}${res.out}`, failed: res.failed };
  };

  const dryCli = await runCliRefusal(
    ['spawn', '--repo', strictRepo, '--brief', BRIEF, '--context-purpose', 'technical', '--dry-run'],
    {
      chooseHarness: async () => {
        throw new Error('dry-run CLI must never prompt');
      },
    },
  );
  check(
    'dry-run CLI refuses multiple harnesses without prompting',
    dryCli.failed && /Multiple harnesses/.test(dryCli.out),
  );

  const nonTtyCli = await runCliRefusal(
    ['spawn', '--repo', strictRepo, '--brief', BRIEF, '--context-purpose', 'technical'],
    { input: { isTTY: false, setEncoding() {}, async *[Symbol.asyncIterator]() {} } },
  );
  check(
    'non-TTY CLI refuses multiple harnesses without prompting',
    nonTtyCli.failed && /Multiple harnesses/.test(nonTtyCli.out),
  );

  // Interactive CLI chooser picks claude and completes real spawn calling prepareLaunch with same HostLaunchAttempt.
  const strictLiveHost = makeStrictHost(false);
  const strictLiveTask = 'strict-live-t20261206-000001';
  store.createTask(HOME, { id: strictLiveTask, title: 'Strict Launch Live Test', status: 'active', participants: [] });
  currentSelection = {
    status: 'ready',
    harnesses: ['claude', 'codex'],
    source: 'declared',
    sourcePath: path.join(WS, 'promptobus.json'),
    revision: 'rev-multi-1',
  };
  const strictLivePlan = await quiet(() =>
    planSpawn(strictLiveHost, {
      repo: strictRepo,
      brief: BRIEF,
      task: strictLiveTask,
      worker: 'strict-interactive',
      harness: 'claude',
      contextPurpose: 'technical',
    }),
  );
  claudeSays([{ id: 'sess-strict-1', name: strictLivePlan.name, state: 'working', pid: process.pid }]);
  calls.length = 0;
  let promptChoices = null;
  const originalClaudeSpawn = claudeDriver.spawn;
  let claudeSpawnCount = 0;
  claudeDriver.spawn = async (launch, runtime) => {
    claudeSpawnCount++;
    return originalClaudeSpawn(launch, runtime);
  };
  try {
    await quiet(() =>
      runPromptobus(
        [
          'spawn',
          '--repo',
          strictRepo,
          '--brief',
          BRIEF,
          '--task',
          strictLiveTask,
          '--worker',
          'strict-interactive',
          '--context-purpose',
          'technical',
        ],
        {
          host: strictLiveHost,
          cwd: WS,
          output: { write: () => {} },
          chooseHarness: async (choices) => {
            promptChoices = choices;
            return 'claude';
          },
        },
      ),
    );
    const authCall = calls.find((c) => c.op === 'authorizeLaunch');
    const prepCall = calls.find((c) => c.op === 'prepareLaunch');
    check(
      'interactive CLI prompts on multiple harnesses and passes same HostLaunchAttempt to prepareLaunch',
      Array.isArray(promptChoices) &&
        promptChoices.join(',') === 'claude,codex' &&
        !!authCall &&
        !!prepCall &&
        authCall.input.phase === 'preflight' &&
        authCall.input.target.harness === 'claude' &&
        authCall.input.attempt.requestedCwd === strictRepoAbs &&
        prepCall.input.attempt.attemptId === authCall.input.attempt.attemptId &&
        prepCall.input.attempt.selectionRevision === authCall.input.attempt.selectionRevision &&
        prepCall.input.attempt.requestedCwd === authCall.input.attempt.requestedCwd &&
        prepCall.input.target.cwd !== strictRepoAbs &&
        claudeSpawnCount === 1,
      JSON.stringify({ promptChoices, auth: authCall?.input, prep: prepCall?.input, claudeSpawnCount }),
    );

    // Existing participant resume uses recorded driver and refuses if disabled in selection/authorizeLaunch.
    claudeSays([]);
    calls.length = 0;
    currentSelection = {
      status: 'ready',
      harnesses: [],
      source: 'declared',
      sourcePath: path.join(WS, 'promptobus.json'),
      revision: 'rev-disabled-1',
    };
    currentDecision = { status: 'refused', code: 'harness-disabled', detail: 'claude disabled' };
    let resumeErr = null;
    try {
      await spawnRaw(strictLiveHost, {
        repo: strictRepo,
        brief: BRIEF,
        task: strictLiveTask,
        worker: 'strict-interactive',
        contextPurpose: 'technical',
      });
    } catch (error) {
      resumeErr = error;
    }
    const resumeAuth = calls.find((c) => c.op === 'authorizeLaunch');
    check(
      'existing participant resume sends recorded driver with mode=resume and refuses before selector when disabled',
      !!resumeErr &&
        /harness-disabled.*claude disabled/.test(resumeErr.message) &&
        resumeAuth?.input.target.mode === 'resume' &&
        resumeAuth?.input.target.participant === 'worker:strict-interactive' &&
        resumeAuth?.input.target.harness === 'claude' &&
        !calls.some((c) => c.op === 'selectParticipantContext'),
      JSON.stringify({ msg: resumeErr?.message, resumeAuth }),
    );

    // prepareLaunch refusal stops before driver spawn.
    currentSelection = {
      status: 'ready',
      harnesses: ['claude'],
      source: 'declared',
      sourcePath: path.join(WS, 'promptobus.json'),
      revision: 'rev-prep-refuse',
    };
    currentDecision = { status: 'allowed' };
    currentPrep = { status: 'refused', code: 'checkout-mismatch', detail: 'worktree mismatch' };
    calls.length = 0;
    claudeSpawnCount = 0;
    let prepErr = null;
    try {
      await spawnRaw(strictLiveHost, {
        repo: strictRepo,
        brief: BRIEF,
        task: strictLiveTask,
        worker: 'strict-interactive',
        contextPurpose: 'technical',
      });
    } catch (error) {
      prepErr = error;
    }
    check(
      'prepareLaunch refusal stops before driver spawn',
      !!prepErr && /checkout-mismatch.*worktree mismatch/.test(prepErr.message) && claudeSpawnCount === 0,
      JSON.stringify({ msg: prepErr?.message, claudeSpawnCount }),
    );
  } finally {
    claudeDriver.spawn = originalClaudeSpawn;
  }
}

process.env.PATH = PATH0;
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
rmSync(SB, { recursive: true, force: true });
