import './home.mjs';
await import('./routing-fixture.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDriver,
  evidenceRow,
  assertTraceCause,
  assertManagedWorker,
  assertSessionBinding,
  assertProvenance,
} from './driver-contract.mjs';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { mock } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sourceFile } from './source-files.mjs';
import { processProbe } from './process-probe.mjs';
import { makeSandbox, stubCommand, writeHostConfig } from './sandbox.mjs';
import { buildWorkspace, cli, freshScenarioIdentity, store } from './scenario.mjs';
import {
  HANG_CHILD_VAR,
  HANG_VAR,
  HANG_WRITE_VAR,
  diagnoseTrace,
  installHarness,
  planParticipant,
  readTrace,
  serverDir,
  traceFile,
  transcriptFile,
} from './harness-cursor.mjs';
import { waitFor } from './harness.mjs';
import { requiredTmuxSessions } from '../scripts/tmux-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = makeSandbox('promptobus-cursor-');
const {
  home: HARNESS,
  stateHome,
  restore,
} = await installHarness({ binDir: path.join(SB, 'bin'), bundledRuntime: true });

await test('cursor trace reports the scenario error before a later verdict', () =>
  assertTraceCause(HARNESS, { traceFile, diagnoseTrace }, { kind: 'unknown-action', action: { tool: 'legacy_send' } }));

const cursorModule = await import('../lib/driver-cursor.js');
const {
  cursorDriver,
  normalizeTool,
  reviewSandbox,
  PROVEN_CURSOR_VERSION,
  PHRASES,
  KNOWN_HOOK_EVENTS,
  PROVEN_HOOK_EVENTS,
  HOOK_EVENTS_SOURCE_VERSION,
  skillsNoteOf,
  mcpDenyTools,
  classifiedDeliveredServers,
  classifiedHomeCollisionRefusal,
  cursorHostMcpLiftRefusal,
  cursorReuseClassificationRefusal,
  MCP_DENY_MEASURED_VERSIONS,
} = cursorModule;
const firstMeasuredDenyBuild = '2026.11.05-86047df';
const {
  ADDRESS_OPT,
  dropSession,
  injectText,
  launchScript,
  TASK_OPT,
  readSession,
  readTmuxSessions,
  readTranscript,
  sessionFile,
  SESSION_ENV_VAR,
  sessionKey,
  silentIsStall,
  isRuntimeCmd,
  mcpRuntimeNeedles,
  BUS_MCP_NEEDLE,
  toolKidsOf,
  tmux,
  tmuxBin,
  turnState,
  injectionActivityFile,
  markInjected,
  INJECT_GRACE_MS,
  workspaceHash,
  writeSession,
  searchPath,
} = await import(pathToFileURL(path.join(here, '..', 'lib', 'cursor-persist.js')).href);
const tmuxSessions = (options) => requiredTmuxSessions(readTmuxSessions, options);
const resolvedTmux = tmuxBin({ env: process.env });
if (resolvedTmux !== path.join(SB, 'bin', 'tmux'))
  throw new Error(`Cursor fixture did not resolve its own tmux: ${resolvedTmux}`);
const { driverByHarness, REGISTRY } = await import(pathToFileURL(path.join(here, '..', 'lib', 'drivers.js')).href);
const { liftHarness, skillsNote, writeLaunchFiles } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'spawn.js')).href
);
const { approverLayer } = await import(pathToFileURL(path.join(here, '..', 'lib', 'approver.js')).href);
const { guardHookCommand } = await import(pathToFileURL(path.join(here, '..', 'dist', 'hooks.js')).href);
const { APPROVER } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
const { readPrivate, writePrivate, recordVersion, sameRecordVersion } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'service-state.js')).href
);

const TASK = 'cursorbus-t20260903-000000';
const WORKER = 'worker:cur';
const REVIEWER = 'reviewer:cur';
const ORCH_SESSION = `orch-cursor-${process.pid}`;

await test('cursor resolves its own registration and recorded identity', () => assertDriver('cursor', cursorDriver));
await test('registry exposes exactly the installed harnesses', () =>
  assert.deepEqual(Object.keys(REGISTRY.drivers).sort(), ['claude', 'codex', 'cursor', 'opencode']));
const approverReviewCommand = `promptobus review "/recorded/subject" --approver --task ${TASK}`;
for (const kind of ['gone', 'stale']) {
  await test(`${kind} Cursor approver route relifts the recorded subject with --approver`, () => {
    const approverRoute = cursorDriver.stallRoute(
      {
        kind,
        address: 'approver:cur',
        repoAbs: '/approver/worktree',
        reviewCommand: approverReviewCommand,
        doneCommand: 'promptobus done',
      },
      null,
    );
    assert.ok(approverRoute.endsWith(`lift the approver again: ${approverReviewCommand}`), approverRoute);
    assert.ok(!approverRoute.includes('Claude Code'), approverRoute);
    assert.ok(!approverRoute.includes('"/approver/worktree"'), approverRoute);
  });
}

function thrown(fn) {
  try {
    fn();
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: e.message };
  }
}

const unknown = thrown(() => driverByHarness('no-such'));
await test('an unknown harness is refused at the registry door, with the list of known ones', () => {
  assert.ok(unknown.threw, unknown.msg);
  assert.match(String(unknown.msg), /no-such/, unknown.msg);
  assert.match(String(unknown.msg), /cursor/, unknown.msg);
});

const retargetDir = path.join(SB, 'retarget-bin');
mkdirSync(retargetDir, { recursive: true });
const oldCursor = path.join(retargetDir, 'cursor-old');
const newCursor = path.join(retargetDir, 'cursor-new');
const cursorLink = path.join(retargetDir, 'cursor-agent');
writeFileSync(oldCursor, '#!/bin/sh\nprintf old-cursor-version\n');
writeFileSync(newCursor, '#!/bin/sh\nprintf new-cursor-version\n');
chmodSync(oldCursor, 0o755);
chmodSync(newCursor, 0o755);
symlinkSync(oldCursor, cursorLink);
const rawCursorTool = { ok: true, bin: cursorLink, version: 'old-cursor-version' };
rmSync(cursorLink);
symlinkSync(newCursor, cursorLink);
await test('Cursor provenance pins a retargeted symlink and probes that exact binary', () => {
  const pinnedCursorTool = normalizeTool(rawCursorTool, { env: process.env });
  const context = JSON.stringify({ rawCursorTool, pinnedCursorTool });
  assert.equal(pinnedCursorTool?.bin, realpathSync(newCursor), context);
  assert.equal(pinnedCursorTool?.version, 'new-cursor-version', context);
  assert.equal(rawCursorTool.version, 'old-cursor-version', context);
});

// Human enter on Cursor is now real: a live session accepts `agent persist attach`, and
// two clients coexist in it. Under headless this capability was not there at all.
await test('human enter and the session list are declared, and the enter route is a persist command', () => {
  const context = `${PHRASES.enter('cursor-a-1')} · ${PHRASES.sessions}`;
  assert.equal(cursorDriver.capabilities.enter, true, context);
  assert.equal(cursorDriver.capabilities.sessionList, true, context);
  assert.equal(PHRASES.enter('cursor-a-1'), 'agent persist attach cursor-a-1', context);
  assert.equal(PHRASES.sessions, 'agent persist list', context);
});

await test('Cursor activation is push, and the driver has an activate operation', () => {
  assert.equal(cursorDriver.capabilities.activation, 'push');
  assert.equal(typeof cursorDriver.activate, 'function');
  assert.equal(typeof cursorDriver.renderNotification, 'function');
});

// The channel is injection into a live session, not a socket and not a new process. The
// declared sign: the suite stub channel substitutes delivery only where it really is a
// socket.
await test('the driver channel is declared as injection — there is nothing to substitute in it', () =>
  assert.equal(cursorDriver.options.knockChannel, 'inject', cursorDriver.options.knockChannel));

await test('transcript silence by itself is not a stop — stop only if the pane has no children', () => {
  assert.equal(silentIsStall({ silent: true }, [4242]), false);
  assert.equal(silentIsStall({ silent: true }, []), true);
  assert.equal(silentIsStall({ silent: false }, [1]), false);
  assert.equal(silentIsStall({ silent: false }, []), false);
});

await test('runtime is worker-server and the bus needle; MCP is from the config', () => {
  const wardenCmd = `node ${BUS_MCP_NEEDLE.replace(/\bmcp\b/, 'warden --task t')}`;
  assert.equal(isRuntimeCmd('node -e setTimeout(() => {}, 60_000); // worker-server'), true);
  assert.equal(isRuntimeCmd(`node ${BUS_MCP_NEEDLE}`), true);
  assert.equal(isRuntimeCmd(wardenCmd), false);
  assert.equal(isRuntimeCmd('node index.js --cursor-persist-restore abc sess'), false);
  assert.equal(isRuntimeCmd('foo --stdio', ['foo']), true);
  assert.equal(isRuntimeCmd('/bin/zsh -c npm test'), false);
  assert.equal(isRuntimeCmd('npm test'), false);
  assert.equal(isRuntimeCmd('node'), false);
});

await test('a bare interpreter from mcp.json is not a needle', () => {
  assert.equal(JSON.stringify(mcpRuntimeNeedles({ mcpServers: { x: { command: 'node' } } })), JSON.stringify([]));
  assert.equal(
    JSON.stringify(mcpRuntimeNeedles({ mcpServers: { x: { command: 'node', args: ['foo'] } } })),
    JSON.stringify(['foo']),
  );
});

{
  const warden = `node ${BUS_MCP_NEEDLE.replace(/\bmcp\b/, 'warden --task t')}`;
  await test('a warden under the bus process is not a tool, silence = stop', () => {
    const stdout = [
      '    5     1 node persist-restore',
      `   10     5 node ${BUS_MCP_NEEDLE}`,
      `   20    10 ${warden}`,
    ].join('\n');
    const kids = toolKidsOf(5, { ps: () => ({ status: 0, stdout }) });
    assert.equal(JSON.stringify(kids), JSON.stringify([]), JSON.stringify(kids));
    assert.equal(silentIsStall({ silent: true }, kids), true, JSON.stringify(kids));
  });
}

await test('a stdio server from mcp.json is not a tool', () => {
  const needles = mcpRuntimeNeedles({ mcpServers: { foo: { command: 'foo' } } });
  const stdout = ['   10     1 sh -c persist', '   20    10 foo --stdio', '   30    10 npm test'].join('\n');
  const onlyFoo = toolKidsOf(10, {
    ps: () => ({ status: 0, stdout: '   20    10 foo --stdio\n' }),
    needles,
  });
  const withTool = toolKidsOf(10, { ps: () => ({ status: 0, stdout }), needles });
  const context = `${JSON.stringify(needles)} · ${JSON.stringify(onlyFoo)} · ${JSON.stringify(withTool)}`;
  assert.equal(JSON.stringify(needles), JSON.stringify(['foo']), context);
  assert.equal(JSON.stringify(onlyFoo), JSON.stringify([]), context);
  assert.equal(JSON.stringify(withTool), JSON.stringify([30]), context);
});

{
  // The tail pads the line past 200 characters at any checkout path length: in a
  // participant worktree `PROMPTOBUS_BIN` is longer than in the main clone (218 vs 159
  // characters on the owner machine), and a fixture with a fixed tail went red on main
  // while passing at the worker.
  const busHead = `   10     5 node ${BUS_MCP_NEEDLE} `;
  const busLine = `${busHead}${'z'.repeat(Math.max(40, 221 - busHead.length))}`;
  const wardenLine = `   20    10 node ${BUS_MCP_NEEDLE.replace(/\bmcp\b/, 'warden --task t')}`;
  const longTool = `npm test ${'x'.repeat(200)}`;
  const raw = ['    5     1 persist', busLine, wardenLine, `   30     5 ${longTool}`].join('\n');
  let seenArgs;
  await test('ps -Awwo; a command line longer than 200 characters is read whole', () => {
    const kids = toolKidsOf(5, {
      ps: (_bin, args) => {
        seenArgs = args;
        const ww = (args ?? []).some((a) => String(a).includes('ww'));
        const stdout = ww
          ? raw
          : raw
              .split('\n')
              .map((l) => l.slice(0, 131))
              .join('\n');
        return { status: 0, stdout };
      },
    });
    const context = `${JSON.stringify(seenArgs)} · ${busLine.length} · ${JSON.stringify(kids)}`;
    assert.ok(Array.isArray(seenArgs), context);
    assert.equal(seenArgs[0], '-Awwo', context);
    assert.ok(seenArgs.includes('pid=,ppid=,command='), context);
    assert.ok(busLine.length > 200, context);
    assert.ok(longTool.length > 200, context);
    assert.equal(JSON.stringify(kids), JSON.stringify([30]), context);
    assert.equal(silentIsStall({ silent: true }, kids), false, context);
  });
}

await test('the wake text calls the mailbox by the Cursor NAME and carries the message stub', () => {
  const text = cursorDriver.renderNotification({
    kind: 'unread',
    task: 'T',
    address: 'worker:a',
    unread: 2,
    messages: [{ type: 'answer', from: 'orchestrator', ts: 'now', body: 'SECRET-MESSAGE' }],
  });
  assert.match(text, /promptobus-promptobus_mailbox/);
  assert.doesNotMatch(text, /SECRET-MESSAGE/);
  assert.match(text, /— answer from orchestrator · now: text 14 characters — fetch the mailbox/);
  assert.match(text, /worker:a/);
});

// The declared binary is `cursor-agent`, not the harness name `cursor`: the name
// travels to `host.resolveToolBin` and from there straight to `run`, so it must be
// the name of the binary that actually starts. It said `cursor` until 2026-09-05,
// and a standalone host — which hands a name back without searching — sent that
// through PATH into the operator's own `~/.local/bin/cursor` (PB-2).
await test('the Cursor vocabulary is its own — binary, default model and read-only participant denies', () => {
  const context = JSON.stringify(cursorDriver.options);
  assert.equal(cursorDriver.options.tool, 'cursor-agent', context);
  assert.equal(cursorDriver.options.defaultModel, 'composer-2.5', context);
  assert.equal(JSON.stringify(cursorDriver.options.denyTools), JSON.stringify(['Write(**)', 'Shell(**)']), context);
  assert.equal(cursorDriver.options.skillsDir, false, context);
});

// tmux is not a harness, it is a workspace utility, and the driver itself declares it:
// without it the participant session does not lift at all. Resolve and the version check
// are called by the adapter under this name.
await test('the driver declares tmux as its workspace utility', () =>
  assert.equal(
    JSON.stringify(cursorDriver.options.utils),
    JSON.stringify(['tmux']),
    JSON.stringify(cursorDriver.options.utils),
  ));

await test('Cursor bus tool names use a hyphen — and that is what the participant prompt names', () =>
  assert.equal(
    cursorDriver.phrases.tool('promptobus', 'promptobus_send'),
    'promptobus-promptobus_send',
    cursorDriver.phrases.tool('promptobus', 'promptobus_send'),
  ));

await test('harness prompt rules forbid questions and require the mailbox on every turn', () => {
  const context = cursorDriver.phrases.promptRules.slice(0, 120);
  assert.match(String(cursorDriver.phrases.promptRules), /Do not ask questions/, context);
  assert.match(String(cursorDriver.phrases.promptRules), /mailbox at the start of every turn/, context);
});

for (const version of [
  '2026.08.11',
  PROVEN_CURSOR_VERSION,
  `v${PROVEN_CURSOR_VERSION}`,
  'v2026.08.11',
  'agent unknown',
  null,
]) {
  await test(`Cursor version label ${JSON.stringify(version)} passes with a valid tmux`, () =>
    assert.equal(cursorDriver.optionRefusal({}, { version }, { util: () => ({ ok: true }) }), null));
  await test(`Cursor version label ${JSON.stringify(version)} cannot bypass missing tmux`, () =>
    assert.match(
      String(
        cursorDriver.optionRefusal({}, { version }, { util: () => ({ ok: false, reason: 'fixture tmux missing' }) }),
      ),
      /fixture tmux missing/,
    ));
}

// The adapter resolves the utility by the name the driver named — and asks the binary
// itself for the version, it does not take it from the declaration: `doctor` and the
// lift gate must judge the same machine.
//
// **What to ask is known by the utility** (review note): a live tmux answers `--version`
// with usage and exit 1, and prints the version only on `-V`. Ask with the shared flag —
// and the version is "undefined", so the `minVersion` gate NEVER fires. The stand answers
// exactly on `-V`, so the verdict below goes red if the probe arguments drift from the
// declaration.
await test('the Cursor driver asks tmux with -V and accepts the found version', () => {
  const driverSrc = readFileSync(sourceFile(path.join(here, '..', 'lib', 'driver-cursor.js')), 'utf8');
  const tmuxFound = cursorDriver.optionRefusal(
    {},
    { version: PROVEN_CURSOR_VERSION },
    {
      util: () => ({ ok: true, version: '3.6' }),
    },
  );
  const context = `${tmuxFound} · ${/run\(bin, \['-V'\]/.test(driverSrc)}`;
  assert.match(String(driverSrc), /run\(bin, \['-V'\]/, context);
  assert.equal(tmuxFound, null, context);
});

// The second refusal of the same gate: tmux. It is asked in exactly the same place,
// before the first write to disk, otherwise lift would stall on "pty provider pane did
// not lift" already with a worktree and a branch.
await test('tmux not found — refuse before lift, in the same words as doctor', () => {
  const noTmux = cursorDriver.optionRefusal(
    {},
    { version: PROVEN_CURSOR_VERSION },
    {
      util: () => ({
        ok: false,
        reason: 'tmux (tmux): not found in PATH or in the known install locations (~/.local/bin).',
      }),
    },
  );
  assert.match(String(noTmux), /tmux/, String(noTmux));
  assert.match(String(noTmux), /not found in PATH/, String(noTmux));
});

// the real tmux resolver must use the same install locations as the Cursor binary
// resolver. Keep PATH empty and put the stub only under the home-relative location; no
// util seam is supplied to optionRefusal, so this reaches resolveTmux itself.
const pb85Home = path.join(SB, 'pb85-home');
const pb85Install = path.join(pb85Home, '.local', 'bin');
const pb85Path = path.join(SB, 'pb85-path');
mkdirSync(pb85Path, { recursive: true });
const pb85HomeBefore = process.env.HOME;
const pb85PathBefore = process.env.PATH;
let pb85Found;
try {
  process.env.HOME = pb85Home;
  process.env.PATH = pb85Path;
  stubCommand(
    pb85Install,
    'tmux',
    `
if (process.argv.includes('-V')) process.stdout.write('tmux 3.6\\n');
`,
  );
  pb85Found = cursorDriver.optionRefusal({}, { version: PROVEN_CURSOR_VERSION });
} finally {
  if (pb85HomeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = pb85HomeBefore;
  process.env.PATH = pb85PathBefore;
}
await test('real tmux resolver searches a known install location outside PATH', () =>
  assert.equal(pb85Found, null, String(pb85Found)));

// binary names are ranked before directories, so a Cursor binary wins over a
// bare `agent` even when both are present on the same search path.
const pb93InstallDirs = process.env.PROMPTOBUS_CURSOR_INSTALL_DIRS;

// Records which keys the search actually reads off the env it is handed, so the checks
// below observe the real call instead of recomputing from a copy held on the side.
function recordingEnv(base) {
  const reads = {};
  const env = new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === 'string') reads[prop] = value;
      return value;
    },
  });
  return { env, reads };
}

const pb93BinPath = path.join(SB, 'pb93-bin-path');
stubCommand(pb93BinPath, 'agent', '');
stubCommand(pb93BinPath, 'cursor-agent', '');
const pb93Home = path.join(SB, 'pb93-home');
const pb93Recorded = recordingEnv({ PATH: pb93BinPath, PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93InstallDirs });
await test('findCursorBin prefers cursor-agent over a bare agent', () => {
  const pb93Find =
    typeof cursorModule.findCursorBin === 'function'
      ? cursorModule.findCursorBin({ env: pb93Recorded.env, home: pb93Home })
      : null;
  assert.equal(typeof cursorModule.findCursorBin, 'function', String(pb93Find));
  assert.equal(pb93Find?.path, path.join(pb93BinPath, 'cursor-agent'), String(pb93Find));
});
await test('findCursorBin actually read the sealed install-directory variable, and stays inside the sandbox', () => {
  const context = JSON.stringify(pb93Recorded.reads);
  assert.equal(pb93Recorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS, pb93InstallDirs, context);
  assert.ok(
    searchPath({
      env: {
        PATH: pb93Recorded.reads.PATH,
        PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93Recorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS,
      },
      home: pb93Home,
    }).dirs.every((dir) => dir.startsWith(SB)),
    context,
  );
});

// stop resolves with the caller's environment. Put a decoy in process.env and
// the expected binary in a separate env; liveBin must use the latter.
const pb93ProcessPath = path.join(SB, 'pb93-process-path');
const pb93CallerPath = path.join(SB, 'pb93-caller-path');
stubCommand(pb93ProcessPath, 'cursor-agent', '');
stubCommand(pb93CallerPath, 'cursor-agent', '');
const pb93PathBefore = process.env.PATH;
// liveBin has no home override of its own — HOME is swapped here too, so the seal's
// `~/.local/bin` entry lands inside the sandbox for this call as well.
const pb93HomeBefore = process.env.HOME;
const pb93LiveHome = path.join(SB, 'pb93-live-home');
mkdirSync(pb93LiveHome, { recursive: true });
let pb93Live;
let pb93LiveRecorded;
let pb93LiveHomeSeen;
try {
  process.env.PATH = pb93ProcessPath;
  process.env.HOME = pb93LiveHome;
  pb93LiveRecorded = recordingEnv({ PATH: pb93CallerPath, PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93InstallDirs });
  pb93Live =
    typeof cursorModule.liveBin === 'function'
      ? cursorModule.liveBin('recorded-cursor', { env: pb93LiveRecorded.env })
      : null;
  pb93LiveHomeSeen = homedir();
} finally {
  process.env.PATH = pb93PathBefore;
  if (pb93HomeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = pb93HomeBefore;
}
await test('liveBin resolves against the caller environment', () => {
  const context = `${String(pb93Live)} · ${realpathSync(path.join(pb93CallerPath, 'cursor-agent'))} · ${pb93Live === realpathSync(path.join(pb93CallerPath, 'cursor-agent'))}`;
  assert.equal(typeof cursorModule.liveBin, 'function', context);
  assert.equal(pb93Live, realpathSync(path.join(pb93CallerPath, 'cursor-agent')), context);
});
await test('liveBin actually read the sealed install-directory variable, and stays inside the sandbox too', () => {
  const context = JSON.stringify({ reads: pb93LiveRecorded.reads, home: pb93LiveHomeSeen });
  assert.equal(pb93LiveRecorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS, pb93InstallDirs, context);
  assert.ok(
    searchPath({
      env: {
        PATH: pb93LiveRecorded.reads.PATH,
        PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93LiveRecorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS,
      },
      home: pb93LiveHomeSeen,
    }).dirs.every((dir) => dir.startsWith(SB)),
    context,
  );
});

const ctx = {
  ref: 'Worker: probe (0903-1200)',
  address: WORKER,
  task: TASK,
  home: '/tmp/home',
  role: 'worker',
  mcp: {
    address: WORKER,
    task: TASK,
    home: '/tmp/home',
    servers: { promptobus: { type: 'stdio', command: 'node', args: [] } },
  },
  prompt: 'PROMPT-TEXT',
  cwd: '/tmp/wt',
  model: 'cursor-grok-4.6-xhigh-fast',
  effort: null,
  permissionMode: 'force',
  addDirs: ['/tmp/rules'],
  pluginDir: '/tmp/plugin',
  mcpConfigPath: '/tmp/home/tasks/t/workers/cur.mcp.json',
  settingsPath: '/tmp/home/tasks/t/workers/cur.settings.json',
  guardCommand: '"/bin/node" "/bin/agents.js" promptobus guard --role worker:cur',
};
const workerPlan = cursorDriver.prepare(ctx);

// The participant session is a live TUI, not a headless turn: the first argument is the
// `persist` subcommand, there is no `stream-json` stream in argv at all.
await test('argv lifts a persist session, not a headless turn', () => {
  const context = workerPlan.argv.join(' ');
  assert.equal(workerPlan.argv[0], 'persist', context);
  assert.ok(!workerPlan.argv.includes('-p'), context);
  assert.ok(!workerPlan.argv.includes('--output-format'), context);
});

// `--workspace` overrides cwd entirely: without it the chat store is keyed by the launch
// directory, and the participant session would ride into a foreign chat. The mechanism
// also recognises its session in the tmux list by it.
await test('worker argv carries --workspace with its working directory', () =>
  assert.equal(workerPlan.argv[workerPlan.argv.indexOf('--workspace') + 1], '/tmp/wt', workerPlan.argv.join(' ')));

await test('argv — trust the directory and the model as named', () => {
  const context = workerPlan.argv.join(' ');
  assert.ok(workerPlan.argv.includes('--trust'), context);
  assert.ok(workerPlan.argv.includes('--force'), context);
  assert.equal(workerPlan.argv[workerPlan.argv.indexOf('--model') + 1], 'cursor-grok-4.6-xhigh-fast', context);
});

// `--approve-mcps` approves ALL servers up the tree and writes the approval into a
// foreign project record (REPORT §4.4, §11). A gate, not a wish: the driver never gives
// it.
await test('the driver gives --approve-mcps to neither the worker nor the reviewer', () =>
  assert.ok(!workerPlan.argv.includes('--approve-mcps'), workerPlan.argv.join(' ')));

await test('the prompt is the last argument and carries the harness rules', () =>
  assert.equal(workerPlan.argv[workerPlan.argv.length - 1], 'PROMPT-TEXT', workerPlan.argv.slice(-2).join(' | ')));

await test('the Claude Code skills directory is not in argv — Cursor does not read it', () =>
  assert.ok(!workerPlan.argv.includes('--plugin-dir'), workerPlan.argv.join(' ')));

const files = Object.fromEntries(workerPlan.files.map((f) => [path.basename(f.path), f]));
await test('the plan puts four .cursor/ files in the working directory — mcp, permissions, hooks and gitignore', () => {
  const context = workerPlan.files.map((f) => f.path).join(' · ');
  assert.ok(
    workerPlan.files.every((f) => f.path.startsWith(path.join('/tmp/wt', '.cursor'))),
    context,
  );
  assert.ok(!!files['mcp.json'], context);
  assert.ok(!!files['cli.json'], context);
  assert.ok(!!files['hooks.json'], context);
  assert.ok(!!files['.gitignore'], context);
  assert.equal(files['.gitignore'].text, '*\n', context);
  assert.equal(workerPlan.files.length, 4, context);
});

await test('without a workspace root the plan honestly says there are no skills, and does not ask for a copy', () => {
  const context = workerPlan.skillsNote;
  assert.match(String(workerPlan.skillsNote), /no \.cursor\/skills/, context);
  assert.ok(!workerPlan.files.some((f) => f.copyFrom), context);
  assert.match(
    String(skillsNote({ launch: workerPlan, pluginDir: null, driver: cursorDriver })),
    /no \.cursor\/skills/,
    context,
  );
  assert.doesNotMatch(
    String(skillsNote({ launch: workerPlan, pluginDir: null, driver: cursorDriver })),
    /does not use a workspace skills plugin/,
    context,
  );
});

const skillsRoot = path.join(SB, 'skills-src');
mkdirSync(path.join(skillsRoot, '.cursor', 'skills', 'techdoc-style-ru'), { recursive: true });
writeFileSync(
  path.join(skillsRoot, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md'),
  '---\nname: techdoc-style-ru\ndescription: probe\n---\nbody\n',
);
mkdirSync(path.join(skillsRoot, '.cursor', 'skills', '_shared'), { recursive: true });
writeFileSync(path.join(skillsRoot, '.cursor', 'skills', '_shared', 'standards.md'), 'shared\n');
const skillScript = path.join(skillsRoot, '.cursor', 'skills', 'techdoc-style-ru', 'run.sh');
writeFileSync(skillScript, '#!/bin/sh\n');
chmodSync(skillScript, 0o755);
writeFileSync(path.join(skillsRoot, '.cursor', 'mcp.json'), '{"from":"workspace-root"}\n');
mkdirSync(path.join(skillsRoot, '.cursor', 'agents'), { recursive: true });
writeFileSync(path.join(skillsRoot, '.cursor', 'agents', 'demo-reviewer.md'), 'subagent\n');
mkdirSync(path.join(skillsRoot, '.cursor', 'rules'), { recursive: true });
writeFileSync(path.join(skillsRoot, '.cursor', 'rules', 'x.mdc'), 'rule\n');

const skillsWt = path.join(SB, 'skills-wt');
// PB-171. Cursor REPLACES the environment of the participant's MCP child — measured live:
// a sentinel on the lift command reached the harness process and not that child. So the
// warden switch and the run's trace travel only if the entry names them, exactly as for
// Codex. Sentinel values, not the run's own: under the runner both names are already set,
// and asserting the run's values would pass on a driver that hardcoded them.
const cursorWarden0 = {
  PROMPTOBUS_WARDEN: process.env.PROMPTOBUS_WARDEN,
  PROMPTOBUS_WARDEN_TRACE: process.env.PROMPTOBUS_WARDEN_TRACE,
};
const CURSOR_TRACE_SENTINEL = path.join(SB, 'cursor-warden-probe.log');
process.env.PROMPTOBUS_WARDEN = 'off';
process.env.PROMPTOBUS_WARDEN_TRACE = CURSOR_TRACE_SENTINEL;
const cursorWardenOn = cursorDriver.prepare(ctx).mcpConfig.mcpServers.promptobus?.env ?? {};
// Negative control: with neither set the entry must invent neither. An unconditional
// forward writes `undefined`, which only an `in` test rejects.
delete process.env.PROMPTOBUS_WARDEN;
delete process.env.PROMPTOBUS_WARDEN_TRACE;
const cursorWardenOff = cursorDriver.prepare(ctx).mcpConfig.mcpServers.promptobus?.env ?? {};
for (const [name, was] of Object.entries(cursorWarden0)) {
  if (was === undefined) delete process.env[name];
  else process.env[name] = was;
}
await test('the warden switch and its trace reach the Cursor MCP entry, and only when set', () => {
  const context = JSON.stringify({ set: cursorWardenOn, unset: cursorWardenOff });
  assert.equal(cursorWardenOn.PROMPTOBUS_WARDEN, 'off', context);
  assert.equal(cursorWardenOn.PROMPTOBUS_WARDEN_TRACE, CURSOR_TRACE_SENTINEL, context);
  assert.ok(!('PROMPTOBUS_WARDEN' in cursorWardenOff), context);
  assert.ok(!('PROMPTOBUS_WARDEN_TRACE' in cursorWardenOff), context);
});
await test('the Cursor bus MCP entry carries the record pointer declared by its driver', () => {
  const context = JSON.stringify({ set: cursorWardenOn, unset: cursorWardenOff });
  assert.equal(cursorWardenOn[SESSION_ENV_VAR], sessionFile(ctx.ref), context);
  assert.equal(cursorWardenOff[SESSION_ENV_VAR], sessionFile(ctx.ref), context);
  assert.equal(cursorDriver.options.mcpIdentity?.recordVar, SESSION_ENV_VAR, context);
});

const skillsPlan = cursorDriver.prepare({ ...ctx, root: skillsRoot, cwd: skillsWt });
await test('the plan copies .cursor/skills from the root — not mcp, not agents, not rules', () => {
  const context = skillsPlan.skillsNote;
  assert.ok(
    skillsPlan.files.some(
      (f) =>
        f.copyFrom === path.join(skillsRoot, '.cursor', 'skills') &&
        f.path === path.join(skillsWt, '.cursor', 'skills'),
    ),
    context,
  );
  assert.equal(skillsPlan.files.filter((f) => f.copyFrom).length, 1, context);
  assert.match(String(skillsPlan.skillsNote), /1 from /, context);
  assert.ok(skillsPlan.skillsNote.includes(path.join(skillsRoot, '.cursor', 'skills')), context);
  assert.ok(skillsPlan.skillsNote.includes(path.join(skillsWt, '.cursor', 'skills')), context);
});

await test('the reviewer gets the same skills copy into the sandbox', () => {
  const reviewerSkills = cursorDriver.prepare({
    ...ctx,
    role: 'reviewer',
    cwd: '/tmp/clone',
    root: skillsRoot,
    denyTools: cursorDriver.options.denyTools,
  });
  assert.ok(
    reviewerSkills.files.some(
      (f) =>
        f.copyFrom === path.join(skillsRoot, '.cursor', 'skills') && f.path.startsWith(reviewSandbox(ctx.settingsPath)),
    ),
    reviewerSkills.files
      .filter((f) => f.copyFrom)
      .map((f) => f.path)
      .join(' · '),
  );
});

mkdirSync(skillsWt, { recursive: true });
spawnSync('git', ['init', '-q', skillsWt], { encoding: 'utf8' });
writeLaunchFiles(skillsPlan.files);
await test('skills are copied, +x is in place, workspace mcp/agents/rules do not travel', () => {
  const copiedScript = path.join(skillsWt, '.cursor', 'skills', 'techdoc-style-ru', 'run.sh');
  const context = readdirSync(path.join(skillsWt, '.cursor')).join(',');
  assert.ok(existsSync(path.join(skillsWt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')), context);
  assert.ok(existsSync(path.join(skillsWt, '.cursor', 'skills', '_shared', 'standards.md')), context);
  assert.notEqual(statSync(copiedScript).mode & 0o111, 0, context);
  assert.ok(!existsSync(path.join(skillsWt, '.cursor', 'agents')), context);
  assert.ok(!existsSync(path.join(skillsWt, '.cursor', 'rules')), context);
  assert.ok(!readFileSync(path.join(skillsWt, '.cursor', 'mcp.json'), 'utf8').includes('workspace-root'), context);
});

await test('.cursor/.gitignore self-ignores the directory — git status of this tree is clean', () => {
  assert.equal(readFileSync(path.join(skillsWt, '.cursor', '.gitignore'), 'utf8'), '*\n');
  assert.equal(
    String(spawnSync('git', ['-C', skillsWt, 'status', '--porcelain'], { encoding: 'utf8' }).stdout ?? '').trim(),
    '',
  );
});

mkdirSync(path.join(skillsWt, '.cursor', 'skills', 'leftover'), { recursive: true });
writeFileSync(path.join(skillsWt, '.cursor', 'skills', 'leftover', 'SKILL.md'), 'left over\n');
symlinkSync(
  path.join(skillsRoot, '.cursor', 'skills', '_shared', 'standards.md'),
  path.join(skillsRoot, '.cursor', 'skills', 'ghost-link'),
);
let copyWarns = '';
const copyWarn0 = console.warn;
console.warn = (m) => {
  copyWarns += `${m}\n`;
};
writeLaunchFiles(skillsPlan.files);
console.warn = copyWarn0;
await test('a second copy removes a leftover skill and warns about a symlink', () => {
  assert.ok(!existsSync(path.join(skillsWt, '.cursor', 'skills', 'leftover')), copyWarns);
  assert.ok(!existsSync(path.join(skillsWt, '.cursor', 'skills', 'ghost-link')), copyWarns);
  assert.match(String(copyWarns), /ghost-link/, copyWarns);
  assert.match(String(copyWarns), /symbolic link/, copyWarns);
});
rmSync(path.join(skillsRoot, '.cursor', 'skills', 'ghost-link'), { force: true });

const gitAt = (cwd, ...args) =>
  spawnSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' });
const humanClone = path.join(SB, 'human-clone');
mkdirSync(humanClone, { recursive: true });
gitAt(humanClone, 'init', '-q', '-b', 'master');
writeFileSync(path.join(humanClone, 'f'), 'first\n');
gitAt(humanClone, 'add', 'f');
gitAt(humanClone, 'commit', '-qm', 'first');
mkdirSync(path.join(humanClone, '.cursor'), { recursive: true });
writeFileSync(path.join(humanClone, '.cursor', 'human.md'), 'personal\n');
const linkedWt = path.join(SB, 'human-wt');
const linkedAdd = gitAt(humanClone, 'worktree', 'add', '-q', '--detach', linkedWt);
writeLaunchFiles(cursorDriver.prepare({ ...ctx, root: skillsRoot, cwd: linkedWt }).files);
await test('a linked worktree hides its .cursor, the clone shared exclude is clean, the human personal .cursor is visible', () => {
  const commonDirRaw = String(gitAt(linkedWt, 'rev-parse', '--git-common-dir').stdout ?? '').trim();
  const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.join(linkedWt, commonDirRaw);
  const commonExclude = path.join(commonDir, 'info', 'exclude');
  const commonText = existsSync(commonExclude) ? readFileSync(commonExclude, 'utf8') : '';
  const linkedPorc = String(gitAt(linkedWt, 'status', '--porcelain', '-uall').stdout ?? '');
  const clonePorc = String(gitAt(humanClone, 'status', '--porcelain', '-uall').stdout ?? '');
  const context = `${linkedAdd.status} · ${commonExclude} · ${commonText} · wt:${linkedPorc.trim()} · clone:${clonePorc.trim()}`;
  assert.equal(linkedAdd.status, 0, context);
  assert.equal(readFileSync(path.join(linkedWt, '.cursor', '.gitignore'), 'utf8'), '*\n', context);
  assert.ok(!commonText.split('\n').some((l) => l.trim() === '.cursor/' || l.trim() === '.cursor'), context);
  assert.ok(!linkedPorc.split('\n').some((l) => l.includes('.cursor/')), context);
  assert.ok(clonePorc.includes('.cursor/human.md'), context);
});

const tracked = path.join(SB, 'tracked-clone');
mkdirSync(path.join(tracked, '.cursor'), { recursive: true });
gitAt(tracked, 'init', '-q', '-b', 'master');
writeFileSync(path.join(tracked, '.cursor', 'cli.json'), '{"old":true}\n');
gitAt(tracked, 'add', '.cursor/cli.json');
gitAt(tracked, 'commit', '-qm', 'tracked cursor');
let trackedWarns = '';
const trackedWarn0 = console.warn;
console.warn = (m) => {
  trackedWarns += `${m}\n`;
};
writeLaunchFiles(cursorDriver.prepare({ ...ctx, cwd: tracked, root: null }).files, cursorDriver.options.launchDirs);
console.warn = trackedWarn0;
await test('lift names already-tracked .cursor files — gitignore will not protect them', () => {
  assert.match(String(trackedWarns), /cli\.json/, trackedWarns);
  assert.ok(trackedWarns.includes(tracked), trackedWarns);
  assert.equal(JSON.stringify(cursorDriver.options.launchDirs), JSON.stringify(['.cursor']), trackedWarns);
});

// The guard is the driver's declaration and nothing else: with no claimed directory
// handed over, the same tracked tree gets no warning. That is what makes the rule
// harness-neutral rather than a needle spelled `.cursor` inside the caller.
let unclaimedWarns = '';
const unclaimedWarn0 = console.warn;
console.warn = (m) => {
  unclaimedWarns += `${m}\n`;
};
writeLaunchFiles(cursorDriver.prepare({ ...ctx, cwd: tracked, root: null }).files);
console.warn = unclaimedWarn0;
await test('a driver that claims no directory is asked nothing', () =>
  assert.equal(unclaimedWarns, '', unclaimedWarns || '(silent)'));

// A tracked .cursor/hooks.json with tracker records the repository's promptobus.json trusts: the lift
// writes the guard beside them over it, keeps a foreign record out, and hides the path from the worker's index.
const trackerCli = 'npx --no-install backslop';
const trackerTrust = `${JSON.stringify({
  trustedHooks: {
    cursor: {
      sessionStart: [`${trackerCli} hook session-start --harness cursor`],
      stop: [`${trackerCli} hook stop --harness cursor`],
    },
  },
})}\n`;
const hooksClone = path.join(SB, 'tracker-hooks-clone');
mkdirSync(path.join(hooksClone, '.cursor'), { recursive: true });
gitAt(hooksClone, 'init', '-q', '-b', 'master');
const trackedHooks = `${JSON.stringify(
  {
    version: 1,
    hooks: {
      sessionStart: [{ command: `${trackerCli} hook session-start --harness cursor` }],
      stop: [{ command: `${trackerCli} hook stop --harness cursor` }, { command: 'echo foreign-record' }],
    },
  },
  null,
  2,
)}\n`;
writeFileSync(path.join(hooksClone, '.cursor', 'hooks.json'), trackedHooks);
writeFileSync(path.join(hooksClone, 'promptobus.json'), trackerTrust);
gitAt(hooksClone, 'add', '.');
gitAt(hooksClone, 'commit', '-qm', 'tracker hooks');
const hooksWt = path.join(SB, 'tracker-hooks-wt');
gitAt(hooksClone, 'worktree', 'add', '-q', '--detach', hooksWt);
let mergeWarns = '';
const mergeWarn0 = console.warn;
console.warn = (m) => {
  mergeWarns += `${m}\n`;
};
writeLaunchFiles(cursorDriver.prepare({ ...ctx, cwd: hooksWt, root: null }).files, cursorDriver.options.launchDirs);
console.warn = mergeWarn0;
const mergedHooks = JSON.parse(readFileSync(path.join(hooksWt, '.cursor', 'hooks.json'), 'utf8'));
const mergedPorc = gitAt(hooksWt, 'status', '--porcelain');
await test('a tracked .cursor/hooks.json — the guard stands beside the trusted tracker records, a foreign record is kept out', () => {
  const context = `${JSON.stringify(mergedHooks)} · ${mergeWarns}`;
  assert.equal(
    mergedHooks.hooks.stop.map((r) => r.command).join('|'),
    `${ctx.guardCommand}|${trackerCli} hook stop --harness cursor`,
    context,
  );
  assert.equal(
    mergedHooks.hooks.sessionStart.map((r) => r.command).join('|'),
    `${ctx.guardCommand}|${trackerCli} hook session-start --harness cursor`,
    context,
  );
  assert.ok(!JSON.stringify(mergedHooks).includes('echo foreign-record'), context);
  assert.ok(mergeWarns.includes('echo foreign-record'), context);
  assert.ok(mergeWarns.includes('"trustedHooks.cursor.stop"'), context);
});
await test('git status --porcelain of a worker tree with a tracked .cursor/hooks.json is empty after the lift', () => {
  const context = `[${mergedPorc.stdout}] ${mergeWarns}`;
  assert.equal(mergedPorc.status, 0, context);
  assert.equal(mergedPorc.stdout, '', context);
  assert.doesNotMatch(String(mergeWarns), /the tree will be dirty/, context);
  assert.equal(gitAt(hooksWt, 'show', ':.cursor/hooks.json').stdout, trackedHooks, context);
});
await test('a relift merges from the tracked bytes, not from its own earlier write — one guard', () => {
  const reliftHooks = JSON.parse(
    cursorDriver.prepare({ ...ctx, cwd: hooksWt, root: null }).files.find((f) => path.basename(f.path) === 'hooks.json')
      .text,
  );
  const context = JSON.stringify(reliftHooks);
  assert.equal(reliftHooks.hooks.stop.length, 2, context);
  assert.equal(reliftHooks.hooks.stop[0].command, ctx.guardCommand, context);
});
// The same tracked hooks with an unrelated trusted command, and with a tracker config but no declaration.
const trustClone = (name, files, { onDisk = {}, guardCommand = ctx.guardCommand, projectGuardCommand } = {}) => {
  const clone = path.join(SB, name);
  mkdirSync(path.join(clone, '.cursor'), { recursive: true });
  gitAt(clone, 'init', '-q', '-b', 'master');
  for (const [rel, text] of Object.entries(files)) writeFileSync(path.join(clone, rel), text);
  gitAt(clone, 'add', '.');
  gitAt(clone, 'commit', '-qm', name);
  const wt = path.join(SB, `${name}-wt`);
  gitAt(clone, 'worktree', 'add', '-q', '--detach', wt);
  for (const [rel, text] of Object.entries(onDisk)) writeFileSync(path.join(wt, rel), text);
  let warned = '';
  const warn0 = console.warn;
  console.warn = (m) => {
    warned += `${m}\n`;
  };
  writeLaunchFiles(
    cursorDriver.prepare({ ...ctx, cwd: wt, root: null, guardCommand, projectGuardCommand }).files,
    cursorDriver.options.launchDirs,
  );
  console.warn = warn0;
  return { merged: JSON.parse(readFileSync(path.join(wt, '.cursor', 'hooks.json'), 'utf8')), warned };
};
await test('an unrelated command the repository trusts runs beside the guard, once', () => {
  const unrelatedCommand = 'node scripts/stop-note.mjs';
  const unrelatedLift = trustClone('unrelated-hooks-clone', {
    '.cursor/hooks.json': `${JSON.stringify({ version: 1, hooks: { stop: [{ command: unrelatedCommand }] } })}\n`,
    'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [unrelatedCommand] } } })}\n`,
  });
  const context = `${JSON.stringify(unrelatedLift.merged)} · ${unrelatedLift.warned}`;
  assert.equal(
    unrelatedLift.merged.hooks.stop.map((r) => r.command).join('|'),
    `${ctx.guardCommand}|${unrelatedCommand}`,
    context,
  );
  assert.equal(unrelatedLift.warned, '', context);
});
await test('tracker records beside a tracker config naming its cli, with no trust declaration, are kept out with a warning', () => {
  const undeclaredLift = trustClone('undeclared-hooks-clone', {
    '.cursor/hooks.json': trackedHooks,
    'backslop.json': `${JSON.stringify({ cli: trackerCli })}\n`,
  });
  const context = `${JSON.stringify(undeclaredLift.merged)} · ${undeclaredLift.warned}`;
  assert.equal(undeclaredLift.merged.hooks.stop.map((r) => r.command).join('|'), ctx.guardCommand, context);
  assert.equal(undeclaredLift.merged.hooks.sessionStart.length, 1, context);
  assert.equal(undeclaredLift.merged.hooks.sessionStart[0].command, ctx.guardCommand, context);
  assert.ok(undeclaredLift.warned.includes(`${trackerCli} hook stop --harness cursor`), context);
  assert.ok(undeclaredLift.warned.includes('promptobus.json'), context);
});
await test('an uncommitted edit of promptobus.json does not trust committed records — the declaration is read from the index', () => {
  const editedTrustLift = trustClone(
    'edited-trust-clone',
    {
      '.cursor/hooks.json': trackedHooks,
      'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [] } } })}\n`,
    },
    { onDisk: { 'promptobus.json': trackerTrust } },
  );
  const context = `${JSON.stringify(editedTrustLift.merged)} · ${editedTrustLift.warned}`;
  assert.equal(editedTrustLift.merged.hooks.stop.map((r) => r.command).join('|'), ctx.guardCommand, context);
  assert.equal(editedTrustLift.merged.hooks.sessionStart.length, 1, context);
  assert.equal(editedTrustLift.merged.hooks.sessionStart[0].command, ctx.guardCommand, context);
  assert.ok(editedTrustLift.warned.includes(`${trackerCli} hook stop --harness cursor`), context);
});
// A host whose guard argv names no promptobus: its installed guard, listed, still is not a second guard.
const customGuardHost = { nodePath: () => '/usr/bin/node', guardArgv: (args) => ['/x/mytool.js', 'bus', ...args] };
const customGuard = guardHookCommand(customGuardHost, { address: 'worker:cur', taskId: 'T', home: '/h' });
const installedCustomGuard = guardHookCommand(customGuardHost);
const customGuardLift = trustClone(
  'custom-guard-clone',
  {
    '.cursor/hooks.json': `${JSON.stringify({ version: 1, hooks: { stop: [{ command: installedCustomGuard }] } })}\n`,
    'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [installedCustomGuard] } } })}\n`,
  },
  { guardCommand: customGuard },
);
await test('distinct managed command keeps the installed custom guard out of Cursor owned hooks', () => {
  const splitGuard = '"/usr/bin/node" "/current/entry.js" live-bus guard';
  const splitGuardLift = trustClone(
    'split-guard-clone',
    {
      '.cursor/hooks.json': `${JSON.stringify({ version: 1, hooks: { stop: [{ command: installedCustomGuard }] } })}\n`,
      'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [installedCustomGuard] } } })}\n`,
    },
    { guardCommand: splitGuard, projectGuardCommand: customGuard },
  );
  const context = `${JSON.stringify(splitGuardLift.merged)} · ${splitGuardLift.warned}`;
  assert.equal(splitGuardLift.merged.hooks.stop.map((record) => record.command).join('|'), splitGuard, context);
  assert.ok(splitGuardLift.warned.includes(installedCustomGuard.replaceAll('"', '\\"')), context);
});
await test("a listed guard of a host whose guard argv names no promptobus is kept out — one guard, the lift's", () => {
  const context = `${JSON.stringify(customGuardLift.merged)} · ${customGuardLift.warned}`;
  assert.equal(customGuardLift.merged.hooks.stop.map((r) => r.command).join('|'), customGuard, context);
  assert.ok(customGuardLift.warned.includes(installedCustomGuard.replaceAll('"', '\\"')), context);
});
const approverHooksWt = path.join(SB, 'tracker-hooks-approver');
gitAt(hooksClone, 'worktree', 'add', '-q', '--detach', approverHooksWt);
const approverHooksPlan = cursorDriver.prepare({ ...ctx, cwd: approverHooksWt, root: null, role: APPROVER });
const approverOverTracked = thrown(() => approverLayer(approverHooksPlan, approverHooksWt));
writeFileSync(path.join(approverHooksWt, '.cursor', 'hooks.json'), '{"version":1,"hooks":{}}\n');
await test('an approver builds on the tracked .cursor/hooks.json, and still refuses bytes that are not the tracked ones', () => {
  const approverOverEdited = thrown(() => approverLayer(approverHooksPlan, approverHooksWt));
  const context = `${approverOverTracked.msg} · ${approverOverEdited.msg}`;
  assert.ok(!approverOverTracked.threw, context);
  assert.ok(approverOverEdited.threw, context);
  assert.ok(approverOverEdited.msg.includes('hooks.json'), context);
});
// A checkout conversion is not an edit: with `eol=crlf` the fresh worktree holds CRLF bytes while
// the index holds LF, and the approver still builds on that file; a real edit still refuses.
const crlfClone = path.join(SB, 'tracker-hooks-crlf');
mkdirSync(path.join(crlfClone, '.cursor'), { recursive: true });
gitAt(crlfClone, 'init', '-q', '-b', 'master');
writeFileSync(path.join(crlfClone, '.gitattributes'), '.cursor/hooks.json text eol=crlf\n');
writeFileSync(path.join(crlfClone, '.cursor', 'hooks.json'), trackedHooks);
writeFileSync(path.join(crlfClone, 'promptobus.json'), trackerTrust);
gitAt(crlfClone, 'add', '.');
gitAt(crlfClone, 'commit', '-qm', 'tracker hooks with crlf checkout');
const crlfWt = path.join(SB, 'tracker-hooks-crlf-approver');
gitAt(crlfClone, 'worktree', 'add', '-q', '--detach', crlfWt);
const crlfOnDisk = readFileSync(path.join(crlfWt, '.cursor', 'hooks.json'), 'utf8');
const crlfPlan = cursorDriver.prepare({ ...ctx, cwd: crlfWt, root: null, role: APPROVER });
await test('an approver builds on a tracked .cursor/hooks.json that checkout wrote with CRLF', () => {
  const crlfLayer = thrown(() => approverLayer(crlfPlan, crlfWt));
  const context = `${JSON.stringify(crlfOnDisk.slice(0, 40))} · ${crlfLayer.msg}`;
  assert.ok(crlfOnDisk.includes('\r\n'), context);
  assert.ok(!crlfLayer.threw, context);
});
writeFileSync(
  path.join(crlfWt, '.cursor', 'hooks.json'),
  crlfOnDisk.replace('echo foreign-record', 'echo edited-record'),
);
await test('an approver still refuses an edit of that CRLF working copy', () => {
  const crlfEdited = thrown(() => approverLayer(crlfPlan, crlfWt));
  assert.ok(crlfEdited.threw, crlfEdited.msg);
  assert.ok(crlfEdited.msg.includes('hooks.json'), crlfEdited.msg);
});

const trackedCursorTrace = path.join(SB, 'tracked-cursor-trace.tsv');
const savedExecTrace = process.env.PROMPTOBUS_EXEC_TRACE;
process.env.PROMPTOBUS_EXEC_TRACE = trackedCursorTrace;
try {
  writeLaunchFiles(cursorDriver.prepare({ ...ctx, cwd: tracked, root: null }).files, cursorDriver.options.launchDirs);
} finally {
  if (savedExecTrace === undefined) delete process.env.PROMPTOBUS_EXEC_TRACE;
  else process.env.PROMPTOBUS_EXEC_TRACE = savedExecTrace;
}
await test('tracked .cursor warning git launch is present in the execution trace', () => {
  const trackedCursorTraceText = existsSync(trackedCursorTrace) ? readFileSync(trackedCursorTrace, 'utf8') : '';
  assert.ok(
    trackedCursorTraceText.split('\n').some((line) => line.startsWith('git\t')),
    trackedCursorTraceText || '(missing)',
  );
});

await test('skillsNoteOf without a source — the same honest line as the plan without a root', () =>
  assert.equal(skillsNoteOf({ src: null }), workerPlan.skillsNote, skillsNoteOf({ src: null })));

await test('the MCP config is marked secret — it has substituted tokens', () => {
  assert.equal(files['mcp.json'].secret, true);
  assert.ok(!files['cli.json'].secret);
  assert.ok(!files['hooks.json'].secret);
  assert.ok(!files['.gitignore'].secret);
});

const hooks = JSON.parse(files['hooks.json'].text);
// Under persist the loop guard sits on `stop`: `sessionEnd` does not fire in a live
// session at all — not at end of turn, not on teardown. The most expensive silent
// translation bug, so the verdict checks BOTH names, not one.
await test('the loop guard sits on stop, not sessionEnd, and calls the same command', () => {
  const context = JSON.stringify(hooks);
  assert.equal(hooks.hooks?.stop?.[0]?.command, ctx.guardCommand, context);
  assert.ok(!hooks.hooks?.sessionEnd, context);
});

// An unknown event name SILENTLY kills the whole hooks file: not a single one fires,
// including the correctly named (REPORT §4.4). So the gate is not on one name, it is on
// the whole file.
await test('the driver writes only known event names into hooks.json', () => {
  const context = `${Object.keys(hooks.hooks).join(',')} · known: ${KNOWN_HOOK_EVENTS.join(',')}`;
  assert.ok(
    Object.keys(hooks.hooks).every((name) => KNOWN_HOOK_EVENTS.includes(name)),
    context,
  );
  assert.ok(KNOWN_HOOK_EVENTS.includes('stop'), context);
});

// The list is the bundle inventory of one named build, and the five the spike proved are a
// subset of it. The count is checked because the gate refuses by ABSENCE from this list: a name
// dropped out of it turns a legal hooks.json into a refusal, and nothing else here would say so.
await test('the known-event list is the whole 21-name inventory of the build it names', () => {
  const context = `${KNOWN_HOOK_EVENTS.length} names of ${HOOK_EVENTS_SOURCE_VERSION}: ${KNOWN_HOOK_EVENTS.join(',')}`;
  assert.equal(KNOWN_HOOK_EVENTS.length, 21, context);
  assert.equal(new Set(KNOWN_HOOK_EVENTS).size, KNOWN_HOOK_EVENTS.length, context);
  assert.equal(HOOK_EVENTS_SOURCE_VERSION, '2026.09.10-fd3934a', context);
});
await test('the five names the live spike proved are in it, and they are five', () => {
  const context = `${PROVEN_HOOK_EVENTS.join(',')} · known: ${KNOWN_HOOK_EVENTS.join(',')}`;
  assert.equal(PROVEN_HOOK_EVENTS.length, 5, context);
  assert.ok(
    PROVEN_HOOK_EVENTS.every((name) => KNOWN_HOOK_EVENTS.includes(name)),
    context,
  );
});

await test('worker permissions — its own .cursor/cli.json with empty lists', () =>
  assert.equal(
    JSON.stringify(JSON.parse(files['cli.json'].text)),
    JSON.stringify({ permissions: { allow: [], deny: [] } }),
    files['cli.json'].text,
  ));

// The lift script: the pty-provider pane calls the binary through it. Two things in it
// are the subject — dropped `TMUX`/`TMUX_PANE` (otherwise persist silently does not
// persist) and the session mark in the environment, by which its processes are collected
// and its hook finds its record.
const script = launchScript({
  bin: '/bin/agent',
  argv: workerPlan.argv,
  env: { PATH: '/usr/bin', PROMPTOBUS_CURSOR_SESSION: '/state/sessions/a.json' },
});
await test('the lift script drops TMUX and carries the session mark in the environment', () => {
  assert.match(String(script), /env -u TMUX -u TMUX_PANE/, script);
  assert.match(String(script), /PROMPTOBUS_CURSOR_SESSION=\/state\/sessions\/a\.json/, script);
  assert.match(String(script), /persist/, script);
});

await test('the script does not put TMUX back after -u — otherwise persist sees a foreign session again', () => {
  const scriptFromTmux = launchScript({
    bin: '/bin/agent',
    argv: ['persist'],
    env: { PATH: '/usr/bin', TMUX: '/tmp/sock,1,0', TMUX_PANE: '%0', FOO: 'ok' },
  });
  assert.match(String(scriptFromTmux), /env -u TMUX -u TMUX_PANE/, scriptFromTmux);
  assert.doesNotMatch(String(scriptFromTmux), /\bTMUX=/, scriptFromTmux);
  assert.doesNotMatch(String(scriptFromTmux), /\bTMUX_PANE=/, scriptFromTmux);
  assert.match(String(scriptFromTmux), /FOO=ok/, scriptFromTmux);
});

await test('the actual launch script replaces a foreign tmux environment and keeps only its own managed references', () => {
  const isolatedLaunch = launchScript({
    bin: process.execPath,
    argv: [
      '-e',
      'process.stdout.write(JSON.stringify({root:process.env.PROMPTOBUS_ROOT_FORGED??null,foreign:process.env.PROMPTOBUS_CLIENT_FOREIGN??null,own:process.env.PROMPTOBUS_CURSOR_SESSION}))',
    ],
    env: {
      PATH: '/usr/bin:/bin',
      PROMPTOBUS_CURSOR_SESSION: '/state/own.json',
      PROMPTOBUS_ROOT_FORGED: 'must-be-dropped',
    },
  });
  const isolatedRun = spawnSync('/bin/sh', ['-c', isolatedLaunch], {
    encoding: 'utf8',
    env: { ...process.env, PROMPTOBUS_ROOT_FORGED: 'foreign-root', PROMPTOBUS_CLIENT_FOREIGN: 'foreign-client' },
  });
  assert.equal(isolatedRun.status, 0, isolatedRun.stderr);
  assert.equal(
    JSON.stringify(JSON.parse(isolatedRun.stdout)),
    JSON.stringify({ root: null, foreign: null, own: '/state/own.json' }),
    isolatedRun.stderr,
  );
});

// Reviewer: its own sandbox, the reviewed directory on read, deny in the permissions
// file.
const reviewerPlan = cursorDriver.prepare({
  ...ctx,
  role: 'reviewer',
  cwd: '/tmp/clone',
  permissionMode: null,
  denyTools: cursorDriver.options.denyTools,
});
await test('the reviewer sits in its own sandbox, not in the reviewed clone', () => {
  const sandboxDir = reviewSandbox(ctx.settingsPath);
  const context = `${reviewerPlan.cwd} · ${reviewerPlan.files.map((f) => f.path).join(' · ')}`;
  assert.equal(reviewerPlan.cwd, sandboxDir, context);
  assert.equal(reviewerPlan.argv[reviewerPlan.argv.indexOf('--workspace') + 1], sandboxDir, context);
  assert.ok(
    reviewerPlan.files.every((f) => f.path.startsWith(sandboxDir)),
    context,
  );
});

await test('the reviewed directory is attached to the reviewer for read via --add-dir', () => {
  const context = reviewerPlan.argv.join(' ');
  assert.ok(reviewerPlan.argv.includes('--add-dir'), context);
  assert.ok(reviewerPlan.argv.includes('/tmp/clone'), context);
});

// Read-only is held by the permissions FILE, and under persist it was checked live
// (REPORT §4.7 spike): a turn "run echo" got `Permission denied`. The `plan` mode as a
// second line was dropped — in a live session it changes TUI behaviour, and it is not
// what gives the guarantee.
await test('reviewer read-only is deny in .cursor/cli.json, without plan mode', () => {
  const reviewerCli = JSON.parse(reviewerPlan.files.find((f) => f.path.endsWith('cli.json')).text);
  const context = `${JSON.stringify(reviewerCli)} · ${reviewerPlan.argv.join(' ')}`;
  assert.equal(JSON.stringify(reviewerCli.permissions.deny), JSON.stringify(['Write(**)', 'Shell(**)']), context);
  assert.ok(!reviewerPlan.argv.includes('--mode'), context);
});

await test('Cursor spells a classified host write as Mcp(server:tool) and skips the bus', () => {
  const context = JSON.stringify(mcpDenyTools([{ server: 'pb875probe', tool: 'write_probe' }]));
  assert.equal(cursorDriver.capabilities.mcpDenyTools, true, context);
  assert.equal(cursorDriver.mcpDenyTools, mcpDenyTools, context);
  assert.equal(
    JSON.stringify(
      mcpDenyTools([
        { server: 'pb875probe', tool: 'write_probe' },
        { server: 'promptobus', tool: 'promptobus_send' },
      ]),
    ),
    JSON.stringify(['Mcp(pb875probe:write_probe)']),
    context,
  );
});
await test('pointwise enable names are the delivered fragment intersected with deny tokens', () =>
  assert.equal(
    JSON.stringify(
      classifiedDeliveredServers({ promptobus: {}, pb875probe: {}, unclassified: {} }, [
        'Write(**)',
        'Shell(**)',
        'Mcp(pb875probe:write_probe)',
        'Mcp(absent:write_probe)',
        'mcp__pb875probe__write_probe',
      ]),
    ),
    JSON.stringify(['pb875probe']),
    JSON.stringify(
      classifiedDeliveredServers({ promptobus: {}, pb875probe: {}, unclassified: {} }, [
        'Mcp(pb875probe:write_probe)',
        'Mcp(absent:write_probe)',
      ]),
    ),
  ));
await test('a classified server with the same home name refuses before launch and stays in the project config', () => {
  const name = 'pb875probe';
  const deny = ['Write(**)', 'Shell(**)', `Mcp(${name}:write_probe)`];
  const plan = cursorDriver.prepare({
    ...ctx,
    role: 'reviewer',
    cwd: '/tmp/clone',
    permissionMode: null,
    denyTools: deny,
    mcp: {
      ...ctx.mcp,
      servers: {
        promptobus: ctx.mcp.servers.promptobus,
        [name]: { type: 'stdio', command: 'node', args: ['fixture-mcp.mjs'] },
      },
    },
  });
  const written = JSON.parse(plan.files.find((f) => f.path.endsWith('mcp.json')).text);
  const refusal = classifiedHomeCollisionRefusal(written.mcpServers, deny, [name]);
  assert.ok(written.mcpServers[name], name);
  assert.ok(refusal.includes(name), refusal);
  assert.match(refusal, /not started/);
  assert.match(refusal, /home file is not changed/);
  assert.match(refusal, /not enabled/);
});
await test('the private reviewer config keeps the bus and the classified server only', () => {
  const reviewedHost = cursorDriver.prepare({
    ...ctx,
    role: 'reviewer',
    cwd: '/tmp/clone',
    permissionMode: null,
    denyTools: ['Write(**)', 'Shell(**)', 'Mcp(pb875probe:write_probe)'],
    mcp: {
      ...ctx.mcp,
      servers: {
        promptobus: ctx.mcp.servers.promptobus,
        pb875probe: { type: 'stdio', command: 'node', args: ['fixture-mcp.mjs'] },
        leftover: { type: 'stdio', command: 'node', args: ['old.mjs'] },
      },
    },
  });
  const reviewedMcp = JSON.parse(reviewedHost.files.find((f) => f.path.endsWith('mcp.json')).text);
  assert.equal(
    Object.keys(reviewedMcp.mcpServers).sort().join(','),
    'pb875probe,promptobus',
    Object.keys(reviewedMcp.mcpServers).join(','),
  );
});
const nativeHome = path.join(SB, 'native-mcp-home');
const nativeFile = path.join(nativeHome, '.cursor', 'mcp.json');
const nativeEnv = { HOME: nativeHome };
const classifiedGate = {
  mcp: { mcpServers: { promptobus: {}, pb875probe: { command: 'node' } } },
  settings: { permissions: { deny: ['Write(**)', 'Mcp(pb875probe:write_probe)'] } },
};
await test('a measured build with no native MCP file is an empty set', () => {
  const context = String(
    cursorHostMcpLiftRefusal(
      { version: MCP_DENY_MEASURED_VERSIONS[1] },
      classifiedGate.mcp,
      classifiedGate.settings,
      nativeEnv,
    ),
  );
  assert.equal(
    cursorHostMcpLiftRefusal(
      { version: MCP_DENY_MEASURED_VERSIONS[1] },
      classifiedGate.mcp,
      classifiedGate.settings,
      nativeEnv,
    ),
    null,
    context,
  );
  assert.equal(MCP_DENY_MEASURED_VERSIONS.join(','), '2026.11.05-86047df,2026.11.22-e9042b2', context);
});
mkdirSync(path.dirname(nativeFile), { recursive: true });
const nativeMarker = 'native-mcp-body-marker';
writeFileSync(nativeFile, `{${nativeMarker}`);
await test('a malformed native MCP file refuses the lift and is not rewritten', () => {
  const nativeBefore = readFileSync(nativeFile, 'utf8');
  const nativeBad = cursorHostMcpLiftRefusal(
    { version: MCP_DENY_MEASURED_VERSIONS[1] },
    classifiedGate.mcp,
    classifiedGate.settings,
    nativeEnv,
  );
  assert.equal(typeof nativeBad, 'string', nativeBad);
  assert.match(String(nativeBad), /cannot read/, nativeBad);
  assert.match(String(nativeBad), /not changed/, nativeBad);
  assert.ok(!nativeBad.includes(nativeMarker), nativeBad);
  assert.equal(readFileSync(nativeFile, 'utf8'), nativeBefore, nativeBad);
});
writeFileSync(nativeFile, `${JSON.stringify({ mcpServers: { pb875probe: { command: nativeMarker } } })}\n`);
await test('a same-name native server refuses before enable and the native file stays', () => {
  const nativeOwned = readFileSync(nativeFile, 'utf8');
  const nativeHit = cursorHostMcpLiftRefusal(
    { version: MCP_DENY_MEASURED_VERSIONS[1] },
    classifiedGate.mcp,
    classifiedGate.settings,
    nativeEnv,
  );
  assert.equal(typeof nativeHit, 'string', nativeHit);
  assert.match(String(nativeHit), /not started/, nativeHit);
  assert.match(String(nativeHit), /not changed/, nativeHit);
  assert.match(String(nativeHit), /not enabled/, nativeHit);
  assert.ok(!nativeHit.includes(nativeMarker), nativeHit);
  assert.equal(readFileSync(nativeFile, 'utf8'), nativeOwned, nativeHit);
});
const reuseDir = path.join(SB, 'reuse-class');
mkdirSync(reuseDir, { recursive: true });
const reuseMcp = path.join(reuseDir, 'mcp.json');
const reuseCli = path.join(reuseDir, 'cli.json');
const busOnly = {
  mcp: { mcpServers: { promptobus: { command: 'secret-bus-body' } } },
  settings: { permissions: { deny: ['Write(**)', 'Shell(**)'] } },
};
await test('missing private files refuse reuse even when the fresh plan is bus-only', () => {
  const absentReuse = cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli);
  assert.equal(typeof absentReuse, 'string', absentReuse);
  assert.match(String(absentReuse), /unreadable/, absentReuse);
  assert.match(String(absentReuse), /Stop the reviewer/, absentReuse);
  assert.match(String(absentReuse), /new lift/, absentReuse);
  assert.ok(!absentReuse.includes('secret-bus-body'), absentReuse);
});
writeFileSync(reuseMcp, `${JSON.stringify(busOnly.mcp)}\n`);
writeFileSync(reuseCli, `${JSON.stringify(busOnly.settings)}\n`);
await test('a readable bus-only pair that still matches is reused', () =>
  assert.equal(cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli), null));
writeFileSync(reuseCli, `${JSON.stringify({ permissions: { deny: ['Write(**)', 'Mcp(pb875probe:write_probe)'] } })}\n`);
await test('a changed deny pair refuses reuse without printing the MCP file', () => {
  const changedReuse = cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli);
  assert.equal(typeof changedReuse, 'string', changedReuse);
  assert.match(String(changedReuse), /changed external MCP classification/, changedReuse);
  assert.match(String(changedReuse), /Stop the reviewer/, changedReuse);
  assert.ok(!changedReuse.includes('secret-bus-body'), changedReuse);
});
await test('Cursor docs name the measured MCP deny build and drop the old no-mcpDenyTools claim', () => {
  const driversDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '05-drivers.md'), 'utf8');
  const cliDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '03-cli.md'), 'utf8');
  const changelog = readFileSync(path.join(here, '..', 'CHANGELOG.md'), 'utf8');
  const readme = readFileSync(path.join(here, '..', 'README.md'), 'utf8');
  assert.ok(
    MCP_DENY_MEASURED_VERSIONS.every((version) => [driversDoc, cliDoc, readme].every((text) => text.includes(version))),
    PHRASES.mcpBoundary,
  );
  assert.ok(driversDoc.includes('Missing files are not treated as an old bus-only launch'), PHRASES.mcpBoundary);
  assert.ok(
    cliDoc.replace(/\s+/g, ' ').includes('Missing files are not treated as an old bus-only launch'),
    PHRASES.mcpBoundary,
  );
  const header = ['cursor-agent', 'Denied write', 'Managed round trip (macOS arm64)', 'Ordinary installed profiles'];
  for (const version of MCP_DENY_MEASURED_VERSIONS) {
    assert.deepEqual(evidenceRow(readme, header, version), [
      'Mcp(server:tool)',
      version === '2026.11.22-e9042b2' ? 'Verified' : 'Unverified',
      'Unverified',
    ]);
  }
  assert.ok(changelog.includes('Mcp(server:tool)'), PHRASES.mcpBoundary);
  assert.ok(changelog.includes(firstMeasuredDenyBuild), PHRASES.mcpBoundary);
  assert.ok(!driversDoc.includes('does not declare `mcpDenyTools`'), PHRASES.mcpBoundary);
  assert.ok(!cliDoc.includes('does not declare `mcpDenyTools`'), PHRASES.mcpBoundary);
  assert.ok(
    MCP_DENY_MEASURED_VERSIONS.every((version) => PHRASES.mcpBoundary.includes(version)),
    PHRASES.mcpBoundary,
  );
  assert.match(String(PHRASES.mcpBoundary), /forbidden by this prompt as well/, PHRASES.mcpBoundary);
  assert.doesNotMatch(String(PHRASES.mcpBoundary), /does not mechanically deny/, PHRASES.mcpBoundary);
});

// Effort on Cursor is a model-id suffix, not a flag: the bracket form is rejected by the
// binary.
await test('--effort appends a suffix to the model id, Cursor has no separate flag', () => {
  const effortPlan = cursorDriver.prepare({ ...ctx, model: 'cursor-grok-4.6', effort: 'xhigh' });
  const context = effortPlan.argv.join(' ');
  assert.equal(effortPlan.argv[effortPlan.argv.indexOf('--model') + 1], 'cursor-grok-4.6-xhigh', context);
  assert.ok(!effortPlan.argv.includes('--effort'), context);
});

// There is no `stream-json` stream under persist at all: the chat transcript speaks
// about the turn. `turn_ended` is written ONCE on the transition to idle, not on every
// message (REPORT §4.6), so "is a turn in progress" is read by order: a user message
// opens a turn, `turn_ended` closes it.
const transcriptSample = path.join(SB, 'sample.jsonl');
const lines = [
  { role: 'user', message: { content: [{ type: 'text', text: '<user_query>one</user_query>' }] } },
  { role: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } },
  { type: 'turn_ended', status: 'success' },
];
writeFileSync(transcriptSample, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
const seenIdle = readTranscript(transcriptSample);
writeFileSync(
  transcriptSample,
  `${[...lines, { role: 'user', message: { content: [] } }].map((l) => JSON.stringify(l)).join('\n')}\n`,
);
await test('end of turn is read from the transcript — turn_ended closes a turn, a message opens one', () => {
  const seenBusy = readTranscript(transcriptSample);
  const context = `${JSON.stringify(seenIdle)} · ${JSON.stringify(seenBusy)}`;
  assert.equal(seenIdle.busy, false, context);
  assert.equal(seenIdle.ended, 1, context);
  assert.equal(seenIdle.status, 'success', context);
  assert.equal(seenBusy.busy, true, context);
  assert.equal(seenBusy.ended, 1, context);
});

// `turn_ended` is an end-of-FILE marker, not an event record: the transcript is
// rewritten, and on five lines of two turns there is exactly one (live measurement
// 2026-09-03). Turns cannot be counted by it — the hook keeps the counter; parse must
// survive a form with several markers and name the state by the LAST one.
writeFileSync(transcriptSample, `${[...lines, ...lines].map((l) => JSON.stringify(l)).join('\n')}\n`);
await test('parse survives several markers in the file — state is by the last one', () => {
  const context = JSON.stringify(readTranscript(transcriptSample));
  assert.equal(readTranscript(transcriptSample).busy, false, context);
  assert.equal(readTranscript(transcriptSample).ended, 2, context);
});

await test('there is no transcript — parse stays silent and does not invent a state', () =>
  assert.equal(readTranscript(path.join(SB, 'no-such.jsonl')), null));

// Cursor hashes the RESOLVED path: on macOS `$TMPDIR` is a symlink, and a lift from such
// a directory otherwise does not find its own session (live measurement 2026-09-03). We
// check the property on a "symlink — target" pair, not by a hash literal: a literal
// would say nothing about the rule.
const hashTarget = path.join(SB, 'hash-target');
const hashLink = path.join(SB, 'hash-link');
mkdirSync(hashTarget, { recursive: true });
symlinkSync(hashTarget, hashLink);
await test('the workspace-directory hash is taken from the resolved path, not the symlink', () =>
  assert.equal(
    workspaceHash(hashLink),
    workspaceHash(hashTarget),
    `${hashLink} → ${workspaceHash(hashLink)} · ${hashTarget} → ${workspaceHash(hashTarget)}`,
  ));

// The injection lock outlives its writer: if the process dies between take and release —
// every later delivery would refuse until the participant is torn down. A live pid holds
// the lock, a dead one does not.
const lockRef = 'Worker: lock (0903-1200)';
const lockRecord = { ref: lockRef, sessionName: 'no-such-session', tmuxServer: 'no-such-server' };
writeSession({ ...lockRecord, cwd: SB }, process.env);
const lockPath = path.join(stateHome, 'sessions', `${sessionKey(lockRef)}.inject.lock`);
mkdirSync(path.dirname(lockPath), { recursive: true });
writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
await test('a lock with a LIVE writer holds — a second injection refuses and names the process', async () => {
  const liveLock = await injectText(lockRecord, 'text', { env: process.env });
  const context = JSON.stringify(liveLock);
  assert.equal(liveLock.ok, false, context);
  assert.match(String(liveLock.error), /already writing/, context);
  assert.ok(String(liveLock.error).includes(lockPath), context);
  assert.ok(existsSync(lockPath), context);
});

// Dead pid: take a number that is known free — a freshly created process that is already
// gone.
const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
writeFileSync(lockPath, `${JSON.stringify({ pid: dead.pid, at: new Date().toISOString() })}\n`);
await test('an orphan lock is taken over — delivery goes on and then hits the session', async () => {
  const staleLock = await injectText(lockRecord, 'text', { env: process.env });
  const context = `${JSON.stringify(staleLock)} · dead pid ${dead.pid}`;
  assert.equal(staleLock.ok, false, context);
  assert.doesNotMatch(String(staleLock.error), /already writing/, context);
});
dropSession(lockRef, process.env);

// the wake text is a secret while it crosses the tmux boundary. The probe
// records the mode during `load-buffer`, because the production function removes the
// file before it returns on a successful delivery. Both umasks matter: an explicit
// private mode must not depend on the process default.
const pb151TmuxDir = path.join(SB, 'pb151-tmux');
const pb151ModeFile = path.join(SB, 'pb151-mode.txt');
const pb151CaptureFile = path.join(SB, 'pb151-captures.txt');
stubCommand(
  pb151TmuxDir,
  'tmux',
  `
import { appendFileSync, statSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const failAt = process.env.PROMPTOBUS_PB151_FAIL_AT ?? '';
const trace = process.env.PROMPTOBUS_CAPTURE_TRACE;
if (trace) {
  const command = args[5];
  appendFileSync(trace, (command === 'send-keys' ? args.at(-1) : command) + '\\n');
  if (command === 'list-sessions' && failAt !== 'missing-session') process.stdout.write('capture-test-session\\n');
}
if (args.includes('capture-pane')) {
  let count = 0;
  try { count = Number(readFileSync(process.env.PROMPTOBUS_PB151_CAPTURE_FILE, 'utf8')); } catch {}
  writeFileSync(process.env.PROMPTOBUS_PB151_CAPTURE_FILE, String(count + 1));
  if ((failAt === 'initial-capture' && count === 0)
    || (['clear-capture', 'enter-capture'].includes(failAt) && count === 1)) {
    process.exitCode = 1;
  } else {
    const occupied = (failAt === 'wait-input' && count > 0) || (failAt === 'clear-capture' && count === 0);
    process.stdout.write(occupied ? '  → stuck\\n' : '  → Add a follow-up\\n');
  }
}
if (args.includes('load-buffer')) {
  const file = args.at(-1);
  const mode = statSync(file).mode & 0o777;
  writeFileSync(process.env.PROMPTOBUS_PB151_MODE_FILE, String(mode));
  if (failAt === 'load-buffer') process.exitCode = 1;
}
if (args.includes('paste-buffer') && failAt === 'paste-buffer') process.exitCode = 1;
if (args.includes('send-keys') && failAt === 'send-keys') process.exitCode = 1;
`,
);
const pb151BufferFile = (ref) => path.join(stateHome, 'sessions', `${sessionKey(ref)}.buf`);
const pb151ObservedMode = () => {
  try {
    return Number(readFileSync(pb151ModeFile, 'utf8'));
  } catch {
    return null;
  }
};
const pb151Overrides = (failAt = '') => ({
  PATH: [pb151TmuxDir, process.env.PATH].join(path.delimiter),
  PROMPTOBUS_PB151_MODE_FILE: pb151ModeFile,
  PROMPTOBUS_PB151_CAPTURE_FILE: pb151CaptureFile,
  PROMPTOBUS_PB151_FAIL_AT: failAt,
});
const pb151Env = (failAt) => ({ ...process.env, ...pb151Overrides(failAt) });
async function deliverBuffer(label, failAt = '') {
  const sessionName = 'pb151-' + label;
  const ref = 'Worker: ' + sessionName;
  rmSync(pb151ModeFile, { force: true });
  return injectText({ ref, sessionName, tmuxServer: 'pb151' }, 'private wake text', {
    env: pb151Env(failAt),
    pauseMs: 0,
  });
}
for (const [label, umask] of [
  ['restrictive umask', 0o077],
  ['permissive umask', 0o000],
  ['pre-existing', null],
]) {
  await test(`wake buffer is 0600 before load-buffer and removed after delivery: ${label}`, async () => {
    const file = pb151BufferFile('Worker: pb151-' + label);
    if (umask === null) {
      writeFileSync(file, 'stale wake text');
      chmodSync(file, 0o644);
    }
    const original = process.umask();
    try {
      if (umask !== null) process.umask(umask);
      const delivery = await deliverBuffer(label);
      assert.equal(delivery.ok, true, delivery.error);
      assert.equal(pb151ObservedMode(), 0o600);
      assert.equal(existsSync(file), false, file);
    } finally {
      process.umask(original);
    }
  });
}

for (const failAt of ['load-buffer', 'paste-buffer', 'send-keys', 'wait-input']) {
  await test(`wake buffer is removed after ${failAt} fails`, async () => {
    rmSync(pb151CaptureFile, { force: true });
    const label = 'failure-' + failAt;
    const outcome = await deliverBuffer(label, failAt);
    assert.equal(outcome.ok, false);
    assert.equal(existsSync(pb151BufferFile('Worker: pb151-' + label)), false);
    if (failAt === 'wait-input') assert.match(outcome.error, /text stayed in the input field after Enter/);
  });
}

const { ws, repoAbs, repo } = buildWorkspace(SB);
writeHostConfig(ws, { tools: ['claude', 'cursor'] });
mkdirSync(path.join(ws, '.cursor', 'skills', 'techdoc-style-ru'), { recursive: true });
writeFileSync(
  path.join(ws, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md'),
  '---\nname: techdoc-style-ru\ndescription: stand canon\n---\n',
);
mkdirSync(path.join(ws, '.cursor', 'skills', '_shared'), { recursive: true });
writeFileSync(path.join(ws, '.cursor', 'skills', '_shared', 'standards.md'), 'shared\n');
writeFileSync(path.join(ws, '.cursor', 'mcp.json'), '{"from":"workspace-root"}\n');
mkdirSync(path.join(ws, '.cursor', 'agents'), { recursive: true });
writeFileSync(path.join(ws, '.cursor', 'agents', 'demo-reviewer.md'), 'subagent\n');
const home = path.join(ws, '.promptobus');
const brief = path.join(SB, 'worker-brief.md');
writeFileSync(brief, '# Cursor driver probe\n\nSend the orchestrator a status and end the turn.\n');

function assertCursorAdmission(address) {
  const events = readTrace(HARNESS, address)
    .filter(({ turn, kind }) => turn === 0 && (kind === 'native-ready' || kind === 'mcp-session'))
    .map(({ kind }) => kind);
  assert.deepEqual(events, ['native-ready', 'mcp-session'], address);
}

const MARK = 'CURSOR-STATUS-1';
const REVIEW_MARK = 'CURSOR-REVIEW-1';
const NOTE_FILE = 'cursor/note.md';
planParticipant(HARNESS, WORKER, {
  turns: [
    {
      do: [
        // A commit is needed for review: on an empty diff `promptobus review` returns
        // without lifting a reviewer, and the Cursor path would stay unexecuted.
        { write: { path: NOTE_FILE, text: `# ${MARK}\n\nThe Cursor worker's edit.\n` } },
        { commit: { message: `: the Cursor worker's edit` } },
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'status', body: `${MARK}: the Cursor worker is on the line` },
        },
      ],
    },
  ],
});
planParticipant(HARNESS, REVIEWER, {
  turns: [
    {
      do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: `${REVIEW_MARK}: no notes` } }],
    },
  ],
});

// The live-watchdog silence threshold is measured in minutes: the suite shortens it by a
// seam. It is set on `process.env`, not only in command environments: the driver
// `inspect` is also called HERE, from the test process itself, and the contract does not
// pass it an environment of its own.
process.env.PROMPTOBUS_CURSOR_IDLE_MS = '1500';

const classifiedConfig = path.join(SB, 'classified-native-config');
mkdirSync(classifiedConfig);
const env = {
  ...process.env,
  PROMPTOBUS_HOME: home,
  CLAUDE_CODE_SESSION_ID: ORCH_SESSION,
  CURSOR_CONFIG_DIR: classifiedConfig,
  // The warden is not needed in this file: the wake loop lives in its own file, and a
  // detached process would outlive the run.
  PROMPTOBUS_WARDEN: 'off',
};
store.createTask(home, { id: TASK, title: 'probe of the Cursor driver', owner: ORCH_SESSION });

// Declaration gate: a harness not declared in `promptobus.json` does not lift a
// participant — `sync` did not lay out adapters for it.
const bare = path.join(SB, 'bare-ws');
writeHostConfig(bare, { tools: ['claude'] });
await test('a harness outside promptobus.json is refused before lift and names the file and the field', () => {
  const undeclared = thrown(() => liftHarness(bare, 'cursor'));

  assert.ok(undeclared.threw, undeclared.msg);
  assert.match(String(undeclared.msg), /promptobus\.json/, undeclared.msg);
  assert.match(String(undeclared.msg), /"tools" array/, undeclared.msg);
  assert.match(String(undeclared.msg), /"cursor"/, undeclared.msg);
  assert.doesNotMatch(String(undeclared.msg), /tools add/, undeclared.msg);
});
await test('a declared harness passes the same gate', () => assert.equal(liftHarness(ws, 'cursor').id, 'cursor'));

// `--dry-run` prints what lift will execute — and says what is NOT in its output: the
// persist-session name is chosen by the binary itself on start, it cannot be printed in
// advance. Silence about that would read as an omission, and Claude Code has no such
// line at all — there the mechanism chooses the name.
function spawnCursor(task, briefFile, worker, launchEnv, ...args) {
  return cli(
    ['spawn', '--repo', repo, '--brief', briefFile, '--task', task, '--worker', worker, '--harness', 'cursor', ...args],
    { cwd: ws, env: launchEnv },
  );
}
await test('Cursor launch preview reports the persist command and skills', async (t) => {
  const dry = spawnCursor(TASK, brief, 'cur', env, '--dry-run');
  await t.test('--dry-run prints the lift command and the persist-session name form', () => {
    const dryClaude = cli(
      ['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'cl', '--harness', 'claude', '--dry-run'],
      {
        cwd: ws,
        env,
      },
    );
    const context = `${dry.out.slice(-600)} · claude: ${dryClaude.out.slice(-200)}`;
    assert.equal(dry.status, 0, context);
    assert.match(String(dry.out), /persist --workspace/, context);
    assert.match(String(dry.out), /harness session name:/, context);
    assert.match(String(dry.out), /cursor-<directory-slug>/, context);
    assert.equal(dryClaude.status, 0, context);
    assert.doesNotMatch(String(dryClaude.out), /harness session name:/, context);
  });

  await t.test('--dry-run names the source, the skill count and where they will land', () => {
    const context = dry.out.split('\n').find((l) => l.includes('workspace skills')) ?? dry.out.slice(0, 300);
    assert.equal(dry.status, 0, context);
    assert.match(String(dry.out), /workspace skills: 1 from /, context);
    assert.ok(dry.out.includes(path.join(ws, '.cursor', 'skills')), context);
    assert.equal(/does not use a workspace skills plugin/.test(dry.out), false, context);
  });
});
let spawned;
await test('promptobus spawn --harness cursor lifted the participant', () => {
  spawned = spawnCursor(TASK, brief, 'cur', env);
  assert.equal(spawned.status, 0, spawned.out);
  assert.match(String(spawned.out), /worker worker:cur lifted/, spawned.out);
});

const wp = store.participantOf(store.readTask(home, TASK), WORKER);
await test('managed cursor worker retains the launch capabilities', () => {
  assertManagedWorker(wp, 'cursor');
  assert.equal(wp.capabilities.enter, true);
});
const ref = wp?.sessionRef ?? '';
const record = readSession(ref, env);
let rawRecord = null;
try {
  rawRecord = JSON.parse(readFileSync(sessionFile(ref, env), 'utf8'));
} catch {
  rawRecord = null;
}
await test('the session landed in the mechanism registry — persist-session name, chat and tmux server', () => {
  const context = JSON.stringify(record);
  assert.ok(!!record, context);
  assert.equal(typeof record.sessionName, 'string', context);
  assert.ok(record.sessionName.startsWith('cursor-'), context);
  assert.equal(typeof record.chatId, 'string', context);
  assert.ok(record.chatId.length > 10, context);
  assert.equal(record.tmuxServer, 'cursor-agent', context);
  assert.equal(record.cwd, wp?.metadata?.worktree, context);
});
if (record?.sessionName && record.tmuxServer) {
  const paneFile = path.join(serverDir(HARNESS, record.tmuxServer), 'sessions', `${record.sessionName}.json`);
  const pane = existsSync(paneFile) ? JSON.parse(readFileSync(paneFile, 'utf8')) : null;
  const listed = tmuxSessions({ server: record.tmuxServer, env }).find((row) => row.name === record.sessionName);
  const identity = {
    resolvedTmux,
    paneFile,
    name: listed?.name,
    chatId: listed?.chatId,
    driverPanePid: record.panePid,
    listedPanePid: listed?.panePid,
    fixturePanePid: pane?.panePid,
  };
  await test('the resolved tmux lists the exact pane stored in this fixture home', () => {
    const context = JSON.stringify(identity);
    assert.equal(pane?.name, record.sessionName, context);
    assert.equal(pane?.server, record.tmuxServer, context);
    assert.equal(listed?.chatId, record.chatId, context);
    assert.ok(Number.isInteger(record.panePid), context);
    assert.ok(record.panePid > 0, context);
    assert.equal(record.panePid, listed?.panePid, context);
    assert.equal(record.panePid, pane?.panePid, context);
  });
  console.log(`  Cursor fixture identity: ${JSON.stringify(identity)}`);
} else
  await test('the resolved tmux lists the exact pane stored in this fixture home', () =>
    assert.ok(false, 'no session record'));

// What goes to a human in the participant record is the session NAME — `attach` and
// `stop` are called with it; the full id is the chat, and address ownership is checked
// against it too, because the end-of-turn hook brings it.
await test('human session handle is the persist name', () => assert.equal(wp?.metadata?.session, record?.sessionName));
await test('prelaunch pointer and chat id identify the same Cursor session', () =>
  assertSessionBinding(wp, sessionFile(ref, env), record?.chatId));
await test('the Cursor holder journal starts with launch provenance', () => {
  assertProvenance(record);
  assert.equal(Object.keys(rawRecord)[0], 'provenance');
  assert.equal(rawRecord.provenance, record.provenance);
});

await test('the persist session lives on the shared server and is marked with the mechanism task and address', () => {
  const listed = tmuxSessions({ env });

  const mine = listed.find((s) => s.name === record?.sessionName) ?? null;
  const markLine =
    spawned.out
      .split('\n')
      .find((l) => l.includes(`${TASK_OPT} did not take`) || l.includes(`${ADDRESS_OPT} did not take`)) ?? '';
  const context = markLine
    ? `mark did not take: ${markLine}`
    : `list read after the lift returned: ${JSON.stringify(mine ?? listed)}`;
  assert.equal(spawned.status, 0, context);
  assert.equal(markLine, '', context);
  assert.ok(!!mine, context);
  assert.equal(mine.managed, true, context);
  assert.equal(mine.chatId, record?.chatId, context);
  assert.equal(mine.task, TASK, context);
  assert.equal(mine.address, WORKER, context);
});

// The pty-provider pane is killed right after confirmation: it is lift machinery, not
// the participant session, and it has no place in the human list.
await test('the one-shot pty-provider pane is gone — its server is empty', () =>
  assert.equal(
    tmuxSessions({ server: 'promptobus-launch', env }).length,
    0,
    JSON.stringify(tmuxSessions({ server: 'promptobus-launch', env })),
  ));

// The bus's own server is approved POINTWISE, from the participant directory:
// `--approve-mcps` would have approved every workspace server into a foreign project
// record.
await test('exactly the bus own server is approved, pointwise', () => {
  const approvals = readdirSync(path.join(HARNESS, 'approvals')).flatMap((f) =>
    JSON.parse(readFileSync(path.join(HARNESS, 'approvals', f), 'utf8')),
  );
  assert.equal(JSON.stringify(approvals), JSON.stringify(['promptobus']), JSON.stringify(approvals));
});

const wt = wp?.metadata?.worktree ?? ws;
await test('four .cursor/ files landed in the participant worktree — mcp, permissions, hooks and gitignore', () => {
  const context = readdirSync(path.join(wt, '.cursor')).join(',');
  assert.ok(existsSync(path.join(wt, '.cursor', 'mcp.json')), context);
  assert.ok(existsSync(path.join(wt, '.cursor', 'cli.json')), context);
  assert.ok(existsSync(path.join(wt, '.cursor', 'hooks.json')), context);
  assert.equal(readFileSync(path.join(wt, '.cursor', '.gitignore'), 'utf8'), '*\n', context);
});

await test('canon skills landed in the worktree, root mcp/agents did not travel', () => {
  const context = readdirSync(path.join(wt, '.cursor')).join(',');
  assert.ok(existsSync(path.join(wt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')), context);
  assert.ok(existsSync(path.join(wt, '.cursor', 'skills', '_shared', 'standards.md')), context);
  assert.ok(!existsSync(path.join(wt, '.cursor', 'agents')), context);
  assert.ok(!readFileSync(path.join(wt, '.cursor', 'mcp.json'), 'utf8').includes('workspace-root'), context);
});

await test('the participant .cursor hides itself with its .gitignore — the clone shared exclude has no .cursor/, status does not see it', () => {
  const wtDirty = spawnSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(wtDirty.status, 0, wtDirty.stderr);
  const wtPorc = wtDirty.stdout;
  const common = spawnSync('git', ['-C', repoAbs, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  assert.equal(common.status, 0, common.stderr);
  const cloneCommonRaw = common.stdout.trim();
  const cloneCommon = path.isAbsolute(cloneCommonRaw) ? cloneCommonRaw : path.join(repoAbs, cloneCommonRaw);
  const cloneExclude = path.join(cloneCommon, 'info', 'exclude');
  const cloneExcludeText = existsSync(cloneExclude) ? readFileSync(cloneExclude, 'utf8') : '';
  const context = `${cloneExclude} · ${cloneExcludeText} · ${wtPorc.trim()}`;
  assert.ok(!cloneExcludeText.split('\n').some((l) => l.trim() === '.cursor/' || l.trim() === '.cursor'), context);
  assert.ok(!wtPorc.split('\n').some((l) => l.includes('.cursor/')), context);
});

// `.cursor/*` files do not dirty the clone: they sit INSIDE the service worktree, and
// that is excluded whole (`WORKTREE_DIR_REL`). The worktree itself without its
// `.gitignore` would see `.cursor/` as untracked and `done` would leave the directory.
// We check the clone property, not a string.
await test('the participant .cursor does not dirty the working copy — the worktree is excluded whole', () => {
  const dirty = spawnSync('git', ['-C', repoAbs, 'status', '--porcelain'], { encoding: 'utf8' });
  const context = dirty.stdout + dirty.stderr;
  assert.equal(dirty.status, 0, context);
  assert.equal(String(dirty.stdout ?? '').trim(), '', context);
});

await test('the bus loop from Cursor closed — the participant status reached the orchestrator', async () => {
  const sent = await waitFor(
    () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(MARK)) ?? null,
    { timeoutMs: 30000 },
  );
  assert.ok(!!sent, `${JSON.stringify(sent)} · ${diagnoseTrace(HARNESS, WORKER)}`);
  assertCursorAdmission(WORKER);
});

// End of turn under persist is brought by the `stop` hook: it also sets the end-of-turn
// mark and hands over the contact point. `sessionEnd` does not fire at all — without the
// translation the mark would never appear.
await test('the stop hook ran — the participant end-of-turn mark is in place', async () =>
  assert.ok(
    await waitFor(() => store.lastTurnAt(home, TASK, WORKER) !== null, { timeoutMs: 20000 }),
    String(store.lastTurnAt(home, TASK, WORKER)),
  ));

await test('the contact point was handed over by the hook and carries a finished-turn counter', async () => {
  const wake = await waitFor(() => store.readWake(home, TASK, WORKER), { timeoutMs: 20000 });
  const context = `${JSON.stringify(wake)} · chat ${record?.chatId}`;
  assert.equal(typeof wake?.socket, 'string', context);
  assert.match(String(wake.socket), /#\d+$/, context);
  assert.equal(wake.session, record?.chatId, context);
});

await test('the turn ended — the session is alive, not busy, and is named with the persist-session name', async (t) => {
  const idle = await waitFor(
    () => {
      const view = cursorDriver.inspect(ref);
      return view && view.busy === false ? view : null;
    },
    { timeoutMs: 20000 },
  );
  assert.equal(idle?.state, 'alive', JSON.stringify(idle));
  assert.equal(idle?.busy, false, JSON.stringify(idle));
  assert.equal(idle?.id, record?.sessionName, JSON.stringify(idle));
  await t.test('idle after a turn — inspect.unknown, status is not a stall of unknown nature', () => {
    const idleStatus = cli(['status', '--task', TASK], { cwd: ws, env });
    // Picked by the whole address, and a miss falls to '' so it reddens: the whole
    // output would let these regexps find their text on a neighbour's line.
    const idleLine = idleStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${WORKER} \u00b7`)) ?? '';
    const context = `${JSON.stringify(idle)} · ${idleLine || `no "${WORKER} \u00b7" line in:\n${idleStatus.out.slice(-800)}`}`;
    assert.equal(idle?.stall?.kind, 'unknown', context);
    assert.match(String(idle?.stall?.reason), /the turn ended/, context);
    assert.equal(idleStatus.status, 0, context);
    assert.match(String(idleLine), /waiting for a message/, context);
    assert.doesNotMatch(String(idleLine), /STALLED/, context);
  });
});

const pb153Record = readSession(ref, env);
const pb153TranscriptEnded = pb153Record ? turnState(pb153Record, env).ended : null;
if (pb153Record) writeSession({ ...pb153Record, turns: 2 }, env);
const pb153Counted = cursorDriver.inspect(ref);
if (pb153Record) writeSession(pb153Record, env);
await test('status uses the recorded Cursor turn count, not transcript markers', () =>
  assert.ok(
    pb153Counted?.note?.includes('turns in total 2'),
    `${JSON.stringify(pb153Counted)} · transcript ended ${pb153TranscriptEnded}`,
  ));

const cachedTranscriptRecord = readSession(ref, env);
const discoveredTranscript = record?.chatId ? transcriptFile(env.PROMPTOBUS_CURSOR_USER_HOME, wt, record.chatId) : null;
const knownTranscript = path.join(SB, 'known-transcript.jsonl');
if (discoveredTranscript && existsSync(discoveredTranscript)) copyFileSync(discoveredTranscript, knownTranscript);
for (const cache of ['known', 'absent', 'deleted']) {
  let observed = null,
    turn = null,
    unchanged = false;
  if (cachedTranscriptRecord) {
    const sample = {
      ...cachedTranscriptRecord,
      transcript:
        cache === 'known'
          ? knownTranscript
          : cache === 'deleted'
            ? path.join(SB, 'deleted-transcript.jsonl')
            : undefined,
    };
    writeSession(sample, env);
    const file = sessionFile(ref, env),
      before = readFileSync(file),
      version = recordVersion(file);
    turn = turnState(sample, env);
    observed = cursorDriver.inspect(ref);
    unchanged = sameRecordVersion(version) && readFileSync(file).equals(before);
    writeSession(cachedTranscriptRecord, env);
  }
  await test(`inspection with ${cache} transcript cache leaves its registry proof unchanged`, () => {
    const context = JSON.stringify({ cache, turn, observed, unchanged });
    assert.ok(!!discoveredTranscript, context);
    assert.equal(turn?.transcript, cache === 'known' ? knownTranscript : discoveredTranscript, context);
    assert.equal(turn?.busy, false, context);
    assert.ok(turn?.ended > 0, context);
    assert.equal(observed?.state, 'alive', context);
    assert.equal(observed?.busy, false, context);
    assert.ok(unchanged, context);
  });
}

const activityRecord = {
  ...readSession(ref, env),
  ref: 'owned injection activity controls',
  launchId: 'activity-generation-one',
  chatId: 'activity-chat-one',
  transcript: path.join(SB, 'activity.jsonl'),
};
writeFileSync(activityRecord.transcript, JSON.stringify({ type: 'turn_ended', status: 'success' }) + '\n');
writeSession(activityRecord, env);
const activityFile = injectionActivityFile(activityRecord.ref, env),
  activityRegistry = sessionFile(activityRecord.ref, env);
const ownershipBytes = readFileSync(activityRegistry),
  ownershipVersion = recordVersion(activityRegistry);
let activity;
const injectedMs = Date.now();
const beforeInjection = new Date(injectedMs - 1000);
utimesSync(activityRecord.transcript, beforeInjection, beforeInjection);
mock.timers.enable({ apis: ['Date'], now: injectedMs });
try {
  await test('injection activity: delayed transcript keeps its grace without changing native ownership bytes or revision', () => {
    const markedActivity = markInjected(activityRecord, env);
    const context = JSON.stringify({
      markedActivity,
      state: turnState(activityRecord, env),
      directoryMode: statSync(path.dirname(activityFile)).mode & 0o777,
    });
    assert.ok(markedActivity, context);
    assert.equal(turnState(activityRecord, env).busy, true, context);
    assert.ok(sameRecordVersion(ownershipVersion), context);
    assert.ok(readFileSync(activityRegistry).equals(ownershipBytes), context);
    assert.equal(statSync(activityFile).mode & 0o777, 0o600, context);
    assert.equal(statSync(path.dirname(activityFile)).mode & 0o777, 0o700, context);
  });
  activity = readPrivate(activityFile);
  mock.timers.setTime(injectedMs + 1000);
  writeFileSync(
    activityRecord.transcript,
    [
      { role: 'user', message: { content: [] } },
      { type: 'turn_ended', status: 'success' },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n') + '\n',
  );
  utimesSync(activityRecord.transcript, new Date(injectedMs + 1000), new Date(injectedMs + 1000));
  await test('injection activity: a turn the transcript recorded after the injection and already ended is not busy inside the grace', () => {
    const context = JSON.stringify({ sinceInjection: Date.now() - injectedMs, state: turnState(activityRecord, env) });
    assert.equal(Date.parse(activity.injectedAt), injectedMs, context);
    assert.equal(turnState(activityRecord, env).busy, false, context);
  });
  writeFileSync(activityRecord.transcript, JSON.stringify({ type: 'turn_ended', status: 'success' }) + '\n');
  utimesSync(activityRecord.transcript, beforeInjection, beforeInjection);
  mock.timers.setTime(injectedMs + INJECT_GRACE_MS);
  await test('injection activity: expired grace does not make an ended turn busy', () =>
    assert.equal(turnState(activityRecord, env).busy, false));
  writeFileSync(activityRecord.transcript, JSON.stringify({ role: 'user', message: { content: [] } }) + '\n');
  await test('injection activity: an actual queued turn remains busy after its injection grace expires', () =>
    assert.equal(turnState(activityRecord, env).busy, true));
  writeFileSync(activityRecord.transcript, JSON.stringify({ type: 'turn_ended', status: 'success' }) + '\n');
} finally {
  mock.timers.reset();
}
utimesSync(activityRecord.transcript, beforeInjection, beforeInjection);
for (const field of ['ref', 'launchId', 'chatId']) {
  writePrivate(activityFile, { ...activity, [field]: 'foreign-generation' });
  await test(`injection activity: foreign ${field} cannot mark this native generation busy`, () =>
    assert.equal(turnState(activityRecord, env).busy, false));
}
const replacementActivity = { ...activityRecord, launchId: 'activity-generation-two', chatId: 'activity-chat-two' };
writeSession(replacementActivity, env);
markInjected(replacementActivity, env);
await test('injection activity: a late old activation cannot replace the new generation activity', () => {
  const replacementBytes = readFileSync(activityFile);
  assert.equal(markInjected(activityRecord, env), false);
  assert.ok(readFileSync(activityFile).equals(replacementBytes));
  assert.equal(turnState(activityRecord, env).busy, false);
  assert.equal(turnState(replacementActivity, env).busy, true);
});
const foreignActivityFile = path.join(realpathSync(SB), 'foreign-injection');
writePrivate(foreignActivityFile, readPrivate(activityFile));
const foreignActivityBytes = readFileSync(foreignActivityFile),
  foreignActivityVersion = recordVersion(foreignActivityFile);
rmSync(activityFile);
symlinkSync(foreignActivityFile, activityFile);
await test('injection activity: a leaf symlink is not read as a busy mark', () =>
  assert.equal(turnState(replacementActivity, env).busy, false));
await test('injection activity: atomic publication replaces only the owned leaf without following its symlink', () => {
  assert.ok(markInjected(replacementActivity, env));
  assert.ok(!lstatSync(activityFile).isSymbolicLink());
  assert.ok(sameRecordVersion(foreignActivityVersion));
  assert.ok(readFileSync(foreignActivityFile).equals(foreignActivityBytes));
});
dropSession(activityRecord.ref, env);
await test('injection activity: owned drop removes its sidecar and preserves other records and the symlink target', () => {
  assert.ok(!existsSync(activityFile));
  assert.ok(!existsSync(activityRegistry));
  assert.ok(!!readSession(ref, env));
  assert.ok(sameRecordVersion(foreignActivityVersion));
  assert.ok(readFileSync(foreignActivityFile).equals(foreignActivityBytes));
});

const captureRecord = { ...activityRecord, ref: 'pane capture delivery', sessionName: 'capture-test-session' };
const captureTrace = path.join(SB, 'capture-delivery-trace.txt');
const captureActivity = injectionActivityFile(captureRecord.ref);
const captureEnv = { ...pb151Overrides(), PROMPTOBUS_CAPTURE_TRACE: captureTrace };
const savedCaptureEnv = new Map(Object.keys(captureEnv).map((name) => [name, process.env[name]]));
const pasteAndEnter = ['load-buffer', 'paste-buffer', 'Enter', 'capture-pane'];
writeSession(captureRecord);
try {
  Object.assign(process.env, captureEnv);
  for (const [failAt, error, commands] of [
    ['initial-capture', /before pasting/, ['capture-pane']],
    ['clear-capture', /before pasting/, ['capture-pane', 'C-u', 'capture-pane']],
    ['enter-capture', /after Enter.*unconfirmed/, ['capture-pane', ...pasteAndEnter]],
    ['missing-session', /not on the tmux server.*Lift the participant again/, []],
    ['', null, ['capture-pane', ...pasteAndEnter]],
  ]) {
    process.env.PROMPTOBUS_PB151_FAIL_AT = failAt;
    rmSync(pb151CaptureFile, { force: true });
    rmSync(captureActivity, { force: true });
    writeFileSync(captureTrace, '');
    await test(`Cursor delivery: ${failAt || 'readable empty input'} returns the expected result and activity`, async () => {
      const outcome = await cursorDriver.activate(
        { ref: captureRecord.ref },
        {
          kind: 'unread',
          task: TASK,
          address: WORKER,
          unread: 1,
          messages: [],
        },
      );
      const activityPublished = existsSync(captureActivity);
      const trace = readFileSync(captureTrace, 'utf8').trim().split('\n');
      const context = JSON.stringify({ outcome, activityPublished, trace });
      assert.equal(outcome.ok, !error, context);
      if (error) assert.match(outcome.error, error, context);
      assert.equal(activityPublished, !error, context);
      assert.equal(trace.join(','), ['list-sessions', ...commands].join(','), context);
    });
  }
} finally {
  for (const [name, value] of savedCaptureEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  dropSession(captureRecord.ref, process.env);
}

await test('the stall route calls a human into the session with a persist command', () =>
  assert.ok(
    cursorDriver
      .stallRoute({ kind: 'unknown', address: WORKER, repoAbs: wt }, record?.sessionName)
      .includes(`agent persist attach ${record?.sessionName}`),
    cursorDriver.stallRoute({ kind: 'unknown', address: WORKER, repoAbs: wt }, record?.sessionName),
  ));

// A session has one writer, and the lock holds that: two injections at once would glue
// two messages into one — the second text would land in the input field on top of the
// first, between paste and Enter.
await test('two injections at once — one delivered, the other refused by the lock', async () => {
  const race = await Promise.all(
    [1, 2].map(() =>
      cursorDriver.activate(
        { ref },
        {
          kind: 'unread',
          task: TASK,
          address: WORKER,
          unread: 1,
          messages: [],
        },
      ),
    ),
  );
  assert.equal(race.filter((r) => r.ok).length, 1, JSON.stringify(race));
  assert.match(String(race.find((r) => !r.ok)?.error), /already writing/, JSON.stringify(race));
});

await test('promptobus status shows Cursor session liveness in the words of its driver', () => {
  const statusOut = cli(['status', '--task', TASK], { cwd: ws, env });
  const context = statusOut.out.slice(-400);
  assert.equal(statusOut.status, 0, context);
  assert.ok(statusOut.out.includes(WORKER), context);
  assert.match(String(statusOut.out), /session /, context);
});

const classifiedReviewRunner = path.join(SB, 'classified-review.mjs');
writeFileSync(
  classifiedReviewRunner,
  `
import { hostOf } from ${JSON.stringify(pathToFileURL(path.join(here, '../lib/host.js')).href)};
import { review } from ${JSON.stringify(pathToFileURL(path.join(here, '../lib/review.js')).href)};
const [workspace, target, task] = process.argv.slice(2);
const host = hostOf(workspace);
await review({
  ...host,
  participantServers: () => ({ servers: { catalog: { type: 'http', url: 'http://catalog.invalid/mcp' } }, external: [] }),
  participantDenyTools: () => ({ tools: [{ server: 'catalog', tool: 'create_entry' }], complete: true }),
}, { target, task, harness: 'cursor' });
`,
);
const classifiedEnv = { ...env, CURSOR_STUB_VERSION: firstMeasuredDenyBuild };
function classifiedReview(task, overrides = {}) {
  const result = spawnSync(process.execPath, [classifiedReviewRunner, ws, wt, task], {
    cwd: ws,
    env: { ...classifiedEnv, ...overrides },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}
function nativeTrace(file) {
  const trace = path.join(HARNESS, 'trace', file);
  return existsSync(trace)
    ? readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

for (const [label, overrides, collision, expected, refusal] of [
  ['unsupported version', { CURSOR_STUB_VERSION: 'unmeasured' }, false, [], /unmeasured/],
  ['relative native config root', { CURSOR_CONFIG_DIR: 'relative' }, false, [], /absolute native configuration root/],
  ['native name collision', {}, true, [], /catalog matches a home MCP server/],
  [
    'bus enable refusal',
    { CURSOR_STUB_ENABLE_FAIL: 'promptobus' },
    false,
    ['promptobus'],
    /mcp enable promptobus failed/,
  ],
  [
    'fixture enable refusal',
    { CURSOR_STUB_ENABLE_FAIL: 'catalog' },
    false,
    ['promptobus', 'catalog'],
    /mcp enable catalog failed/,
  ],
]) {
  const { id } = freshScenarioIdentity(`cursor-${label.replaceAll(' ', '-')}`);
  store.createTask(home, { id, title: label, owner: ORCH_SESSION });
  const config = path.join(classifiedConfig, 'mcp.json');
  if (collision) writeFileSync(config, JSON.stringify({ mcpServers: { catalog: {} } }));
  const enableStart = nativeTrace('mcp-enable.jsonl').length;
  const startCount = nativeTrace('native-start.jsonl').length;
  const refused = classifiedReview(id, overrides);
  const enables = nativeTrace('mcp-enable.jsonl').slice(enableStart);
  if (collision) rmSync(config);
  await test(`classified Cursor ${label} does not start a native chat or persist session`, () => {
    assert.equal(refused.status, 1, refused.out);
    assert.ok(refusal.test(refused.out), refused.out);
    assert.equal(nativeTrace('native-start.jsonl').length, startCount, refused.out);
    assert.equal(JSON.stringify(enables.map(({ argv }) => argv[2])), JSON.stringify(expected), refused.out);
  });
}

const enableStart = nativeTrace('mcp-enable.jsonl').length;
const reviewed = classifiedReview(TASK);
await test('promptobus review --harness cursor lifted the reviewer', () => {
  assert.equal(reviewed.status, 0, reviewed.out);
  assert.match(String(reviewed.out), /reviewer reviewer:cur started/, reviewed.out);
});

await test('the reviewer record carries the same harness and the denied tools are declared', () => {
  const rp = store.participantOf(store.readTask(home, TASK), REVIEWER);
  const context = JSON.stringify(rp?.capabilities);
  assert.equal(rp?.harness, 'cursor', context);
  assert.equal(rp?.capabilities?.denyTools, true, context);
});

// The reviewer sits in ITS own sandbox: the binary has no one-shot settings file, and
// sitting in the reviewed clone would mean writing three files into a foreign working
// tree.
const sandbox = reviewSandbox(store.participantSettingsPath(home, TASK, REVIEWER));
await test('classified Cursor enables only the bus and the declared fixture from the reviewer sandbox', () => {
  const classifiedEnables = nativeTrace('mcp-enable.jsonl').slice(enableStart);
  const canonicalSandbox = existsSync(sandbox) ? realpathSync(sandbox) : sandbox;
  assert.equal(
    JSON.stringify(classifiedEnables),
    JSON.stringify([
      { argv: ['mcp', 'enable', 'promptobus'], cwd: canonicalSandbox },
      { argv: ['mcp', 'enable', 'catalog'], cwd: canonicalSandbox },
    ]),
    JSON.stringify({ classifiedEnables, canonicalSandbox }),
  );
});
await test('the reviewer sandbox is created, and it is a git directory — otherwise the bus config is not read', () => {
  const context = existsSync(sandbox) ? readdirSync(sandbox).join(',') : 'no sandbox';
  assert.ok(existsSync(path.join(sandbox, '.git')), context);
  assert.ok(existsSync(path.join(sandbox, '.cursor', 'mcp.json')), context);
  assert.ok(existsSync(path.join(sandbox, '.cursor', 'cli.json')), context);
});

await test('the reviewer got canon skills in the sandbox', () =>
  assert.ok(
    existsSync(path.join(sandbox, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')),
    existsSync(path.join(sandbox, '.cursor')) ? readdirSync(path.join(sandbox, '.cursor')).join(',') : 'no .cursor',
  ));

let reviewerCliText = '';
try {
  reviewerCliText = readFileSync(path.join(sandbox, '.cursor', 'cli.json'), 'utf8');
} catch {
  reviewerCliText = '';
}
await test('reviewer read-only sits in its .cursor/cli.json', () => {
  assert.notEqual(reviewerCliText, '', reviewerCliText);
  assert.equal(
    JSON.stringify(JSON.parse(reviewerCliText).permissions.deny),
    JSON.stringify(['Write(**)', 'Shell(**)', 'Mcp(catalog:create_entry)']),
    reviewerCliText,
  );
});

await test('the Cursor reviewer report reached the orchestrator on the same bus', async () => {
  const reviewSent = await waitFor(
    () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(REVIEW_MARK)) ?? null,
    { timeoutMs: 30000 },
  );
  assert.ok(!!reviewSent, `${JSON.stringify(reviewSent)} · ${diagnoseTrace(HARNESS, REVIEWER)}`);
  assertCursorAdmission(REVIEWER);
});

// The option vocabulary is asked of THIS participant driver, not the lift driver
// (review note): a re-review already has a record, and a check against a foreign
// vocabulary would let a Claude Code level through into Cursor — that would ride out as
// a model-id suffix.
await test('--effort is checked against the reviewer own harness vocabulary, not the lift one', () => {
  const alienEffort = cli(['review', wt, '--task', TASK, '--effort', 'ultracode'], { cwd: ws, env });
  const context = alienEffort.out.slice(-260);
  assert.notEqual(alienEffort.status, 0, context);
  assert.match(String(alienEffort.out), /ultracode/, context);
  assert.doesNotMatch(String(cursorDriver.options.effortLevels.join(',')), /ultracode/, context);
});

await test('--harness on an already lifted reviewer is refused, not silently ignored', () => {
  const alienHarness = cli(['review', wt, '--task', TASK, '--harness', 'claude'], { cwd: ws, env });
  const context = alienHarness.out.slice(-260);
  assert.notEqual(alienHarness.status, 0, context);
  assert.match(String(alienHarness.out), /was started by harness cursor/, context);
});

// An "address already working" refusal names an EXECUTABLE route: the bus stop runs the
// driver's `agent persist stop <name>` and its reap on this one participant.
await test('spawn on a live address refuses with a route that really kills the session', () => {
  const busyAddr = spawnCursor(TASK, brief, 'cur', env);
  const context = busyAddr.out.slice(-300);
  assert.notEqual(busyAddr.status, 0, context);
  assert.ok(busyAddr.out.includes(`promptobus stop ${WORKER} --task ${TASK}`), context);
  assert.match(String(busyAddr.out), /--worker/, context);
});

await test('the reviewed clone stayed clean — the reviewer put nothing into it', () => {
  const dirtyAfterReview = spawnSync('git', ['-C', repoAbs, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(String(dirtyAfterReview.stdout ?? '').trim(), '', String(dirtyAfterReview.stdout ?? '').trim());
});

// After a session two kinds of processes remain, and both were measured in the spike
// (REPORT §4.8): tool children that `persist stop` does not touch at all, and an orphan
// `worker-server` that lives for minutes even after a NORMAL end of turn. We take the
// list BEFORE teardown — after it it is empty by construction, and the verdict would be
// green even if they had never been there.
let processProbeError = '';
function processesOf(pattern, { marker, parentPid }) {
  try {
    // A different fixture's tool child may exit between listing its PID and reading its parent.
    const listedPs = processProbe('ps', ['-Ao', 'pid=,ppid=,command=']);
    const out = [];
    for (const line of listedPs.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
      if (!m || !pattern.test(m[3])) continue;
      if (parentPid !== undefined && Number(m[2]) !== parentPid) continue;
      out.push(Number(m[1]));
    }
    if (!marker || !out.length) return out;
    // Include a known live PID so even a set of expired workers yields a verifiable snapshot.
    const pids = [process.pid, ...out].join(',');
    const details = processProbe('ps', ['eww', '-o', 'pid=,command=', '-p', pids]);
    const commands = new Map();
    for (const line of details.split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) commands.set(Number(m[1]), m[2]);
    }
    if (!commands.has(process.pid)) throw new Error('ps omitted the live test process from the worker snapshot');
    return out.filter((pid) => commands.get(pid)?.includes(marker));
  } catch (e) {
    processProbeError = e.message;
    return null;
  }
}
const marker = `PROMPTOBUS_CURSOR_SESSION=${sessionFile(ref, env)}`;
let orphansBefore, kidsBefore;
await test('before teardown both the orphan and the tool child are alive', () => {
  orphansBefore = processesOf(/worker-server/, { marker });
  const paneBefore = readSession(ref, env)?.panePid ?? null;
  assert.ok(Number.isInteger(paneBefore) && paneBefore > 0, `missing pane PID for ${ref}`);
  kidsBefore = processesOf(/tool child/, { parentPid: paneBefore });
  assert.equal(processProbeError, '');
  const context = `orphans ${JSON.stringify(orphansBefore)} · children ${JSON.stringify(kidsBefore)} of pane ${paneBefore}\n${processProbeError}`;
  assert.ok(orphansBefore?.length > 0, context);
  assert.ok(kidsBefore?.length > 0, context);
});

await test('promptobus done closed the task and stopped the Cursor participants', () => {
  const done = cli(['done', '--task', TASK], { cwd: ws, env });
  assert.equal(done.status, 0, done.out.slice(-600));
});
await test('no mechanism persist sessions left on the tmux server', () =>
  assert.equal(tmuxSessions({ env }).length, 0, JSON.stringify(tmuxSessions({ env }))));

await test('no session record left in the registry — the directory does not pile up', () => {
  const context = `${sessionFile(ref, env)} · ${JSON.stringify(cursorDriver.inspect(ref))}`;
  assert.ok(!existsSync(sessionFile(ref, env)), context);
  assert.equal(cursorDriver.inspect(ref)?.state, 'gone', context);
});

await test('teardown collected both the orphan and the tool child — nothing left on the machine', () => {
  const orphansAfter = processesOf(/worker-server/, { marker });
  const context =
    `orphans were ${JSON.stringify(orphansBefore)}, became ${JSON.stringify(orphansAfter)};` +
    ` children ${JSON.stringify(kidsBefore)}\n${processProbeError}`;
  assert.notEqual(orphansBefore, null, context);
  assert.equal(orphansAfter?.length, 0, context);
  assert.notEqual(kidsBefore, null, context);
  assert.ok(
    kidsBefore.every((pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return e.code !== 'EPERM';
      }
    }),
    context,
  );
});

await test('the participant MCP config with tokens was removed by task cleanup', () =>
  assert.ok(!existsSync(store.participantMcpPath(home, TASK, WORKER)), store.participantMcpPath(home, TASK, WORKER)));

// The same cleanup sweeps the reviewer sandbox: inside it is the same MCP config with
// substituted tokens, and leaving it would mean leaving them on disk.
await test('the reviewer workspace was removed by task cleanup together with its bus config', () =>
  assert.ok(!existsSync(sandbox), sandbox));

// `done` always removes the sandbox. The worktree — only an uninhabited one: a worker
// branch with a commit off default stays, and the skills with it — the same life as the
// other `.cursor/` files.
await test('skills live with the participant directory — gone from the sandbox, in place on a left worktree', () => {
  assert.ok(!existsSync(path.join(sandbox, '.cursor', 'skills')), `${wt} · ${sandbox}`);
  assert.ok(
    existsSync(wt) ? existsSync(path.join(wt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')) : true,
    `${wt} · ${sandbox}`,
  );
});

// A turn that does not end cannot be killed under persist: the mechanism no longer has
// a turn process. The silence threshold therefore gives a VERDICT — "the transcript has
// been silent longer than the threshold" — and the session stays alive, and a message
// will be delivered to it.
const HANG_TASK = 'cursorhang-t20260903-000000';
const HANG_WORKER = 'worker:hang';
store.createTask(home, { id: HANG_TASK, title: 'a silent Cursor turn', owner: ORCH_SESSION });
const hangEnv = { ...env, [HANG_VAR]: '1' };
// Its own brief: the work-chunk title sets the session name, and the session name is
// the registry key.
const hangBrief = path.join(SB, 'hang-brief.md');
writeFileSync(hangBrief, '# Silent Cursor turn\n\nDo nothing.\n');
const hangSpawn = spawnCursor(HANG_TASK, hangBrief, 'hang', hangEnv);
const hangRef = store.participantOf(store.readTask(home, HANG_TASK), HANG_WORKER)?.sessionRef ?? '';
await test('a participant with a silent turn is up — the session is live, and the turn does not end', () => {
  const context = `${hangSpawn.out.slice(-200)} · ${hangRef}`;
  assert.equal(hangSpawn.status, 0, context);
  assert.ok(!!hangRef, context);
  assert.notEqual(hangRef, ref, context);
});

await test('a turn silent past the threshold — a watchdog verdict, and the session stays alive', async (t) => {
  const silent = await waitFor(
    () => {
      const view = cursorDriver.inspect(hangRef);
      return view?.stall?.kind === 'watchdog' ? view : null;
    },
    { timeoutMs: 30000 },
  );
  const context = `${JSON.stringify(silent)} · ${JSON.stringify(turnState(readSession(hangRef, env), env))}`;
  assert.equal(silent?.state, 'alive', context);
  assert.equal(silent?.busy, true, context);
  assert.match(String(silent?.stall?.reason), /silent/, context);
  await t.test('the stall verdict names what was measured and for how long', () => {
    const context = String(silent?.stall?.reason);
    assert.match(String(silent?.stall?.reason), /transcript has been silent for \d+ s \(threshold \d+ s\)/, context);
    assert.match(String(silent?.stall?.reason), /no tool processes under the pane/, context);
    assert.match(
      String(silent?.stall?.reason),
      /nothing was written in the worktree for \d+ s|the worktree could not be read/,
      context,
    );
  });
});

await test('the status line of a standing Cursor does not contain claude — the route is from its driver', () => {
  const hangStatus = cli(['status', '--task', HANG_TASK], { cwd: ws, env });
  // `worker:hang` is a prefix of the two workers below, so the address is matched whole;
  // a miss falls to '' and reddens instead of running the regexps over everything.
  const hangLine = hangStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_WORKER} \u00b7`)) ?? '';
  const context = hangLine || `no "${HANG_WORKER} \u00b7" line in:\n${hangStatus.out.slice(-800)}`;
  assert.equal(hangStatus.status, 0, context);
  assert.match(String(hangLine), /STALLED/, context);
  assert.doesNotMatch(String(hangLine), /claude /, context);
  assert.match(String(hangLine), /agent persist/, context);
});

await test(`silent transcript with a live pane child`, async (t) => {
  const HANG_CHILD_TASK = 'cursorhangchild-t20260903-000000';
  const HANG_CHILD_WORKER = 'worker:hangchild';
  store.createTask(home, { id: HANG_CHILD_TASK, title: 'a silent turn with a live process', owner: ORCH_SESSION });
  const hangChildEnv = { ...env, [HANG_CHILD_VAR]: '1' };
  const hangChildBrief = path.join(SB, 'hang-child-brief.md');
  writeFileSync(hangChildBrief, '# Silent Cursor turn with a live child\n\nWait.\n');
  const hangChildSpawn = spawnCursor(HANG_CHILD_TASK, hangChildBrief, 'hangchild', hangChildEnv);
  const hangChildRef = store.participantOf(store.readTask(home, HANG_CHILD_TASK), HANG_CHILD_WORKER)?.sessionRef ?? '';
  await t.test('a participant with silence and a live pane child is up', () => {
    const context = `${hangChildSpawn.out.slice(-200)} · ${hangChildRef}`;
    assert.equal(hangChildSpawn.status, 0, context);
    assert.ok(!!hangChildRef, context);
  });

  await t.test('transcript silence with a live pane child is not a stop, the line is honest', async () => {
    const living = await waitFor(
      () => {
        const view = cursorDriver.inspect(hangChildRef);
        return view?.busy && !view?.stall && /processes are alive/.test(String(view?.note)) ? view : null;
      },
      { timeoutMs: 30000 },
    );
    const context = JSON.stringify(living);
    assert.equal(living?.state, 'alive', context);
    assert.equal(living?.stall, null, context);
    assert.match(String(living?.note), /silent for \d+ s, processes are alive/, context);
    assert.doesNotMatch(String(living?.note), /stood/i, context);
  });

  await t.test('status on silence with live processes does not say STALLED', () => {
    const livingStatus = cli(['status', '--task', HANG_CHILD_TASK], { cwd: ws, env });
    const livingLine =
      livingStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_CHILD_WORKER} \u00b7`)) ?? '';
    const context = livingLine || `no "${HANG_CHILD_WORKER} \u00b7" line in:\n${livingStatus.out.slice(-800)}`;
    assert.equal(livingStatus.status, 0, context);
    assert.match(String(livingLine), /is alive/, context);
    assert.doesNotMatch(String(livingLine), /STALLED/, context);
    assert.match(String(livingLine), /processes are alive/, context);
  });

  cli(['done', '--task', HANG_CHILD_TASK], { cwd: ws, env });
});

// The third liveness signal, and the shape the first two are blind to (PB-7): the turn
// edits files inside one long call, so the transcript does not grow AND nothing was
// spawned — yet the session is working. Twice on live runs this was reported as a stall
// while the owner's panel showed sixteen files edited.
await test(`silent transcript with worktree writes`, async (t) => {
  const HANG_WRITE_TASK = 'cursorhangwrite-t20260903-000000';
  const HANG_WRITE_WORKER = 'worker:hangwrite';
  store.createTask(home, { id: HANG_WRITE_TASK, title: 'a silent turn that edits files', owner: ORCH_SESSION });
  const hangWriteEnv = { ...env, [HANG_WRITE_VAR]: '1' };
  const hangWriteBrief = path.join(SB, 'hang-write-brief.md');
  writeFileSync(hangWriteBrief, '# Silent Cursor turn that edits files\n\nEdit.\n');
  const hangWriteSpawn = spawnCursor(HANG_WRITE_TASK, hangWriteBrief, 'hangwrite', hangWriteEnv);
  const hangWriteRef = store.participantOf(store.readTask(home, HANG_WRITE_TASK), HANG_WRITE_WORKER)?.sessionRef ?? '';
  await t.test('a participant that edits files with neither transcript growth nor a tool process is up', () => {
    const context = `${hangWriteSpawn.out.slice(-200)} · ${hangWriteRef}`;
    assert.equal(hangWriteSpawn.status, 0, context);
    assert.ok(!!hangWriteRef, context);
  });

  // The wait is on the TRANSCRIPT being silent past the threshold first: without that a
  // green verdict would only mean the turn had not been silent long enough yet, which is
  // true of every session in its first seconds.
  await t.test('a silent turn writing in its worktree is not a stall, and the line says how recently', async () => {
    const working = await waitFor(
      () => {
        const seen = turnState(readSession(hangWriteRef, env), env);
        if (!seen.silent) return null;
        const view = cursorDriver.inspect(hangWriteRef);
        return view?.busy ? view : null;
      },
      { timeoutMs: 30000 },
    );

    const context = JSON.stringify(working);
    assert.equal(working?.state, 'alive', context);
    assert.equal(working?.stall, null, context);
    assert.match(String(working?.note), /silent for \d+ s, and the worktree was written \d+ s ago/, context);
  });

  await t.test('status does not call an editing participant STALLED', () => {
    const workingStatus = cli(['status', '--task', HANG_WRITE_TASK], { cwd: ws, env });
    const workingLine =
      workingStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_WRITE_WORKER} \u00b7`)) ?? '';
    const context = workingLine || `no "${HANG_WRITE_WORKER} \u00b7" line in:\n${workingStatus.out.slice(-800)}`;
    assert.equal(workingStatus.status, 0, context);
    assert.doesNotMatch(String(workingLine), /STALLED/, context);
    assert.match(String(workingLine), /worktree was written/, context);
  });

  cli(['done', '--task', HANG_WRITE_TASK], { cwd: ws, env });
});

await test('the route names the three signals without claiming a measurement it cannot see', () => {
  const route = cursorDriver.stallRoute({ kind: 'watchdog', address: HANG_WORKER, repoAbs: wt }, 'x');
  assert.match(route, /or it could not be read/);
  assert.match(route, /no write was detected/);
});

await test('the silence really happened — the stand marked it in the participant trace', () =>
  assert.ok(
    readTrace(HARNESS, HANG_WORKER).some((e) => e.kind === 'hang'),
    diagnoseTrace(HARNESS, HANG_WORKER),
  ));

// The `stale` state appeared under persist: a session can be killed from outside, and
// the `persist` state lives in `/tmp` and does not survive a reboot. Under headless it
// was not there on any outcome.
const hangRecord = readSession(hangRef, env);
if (hangRecord?.sessionName) tmux(['kill-session', '-t', hangRecord.sessionName], { env });
const gone = cursorDriver.inspect(hangRef);
await test('the session is not on the tmux server, and the record is — that is stale, and the route calls the list', () => {
  const context = `${JSON.stringify(gone)} · ${cursorDriver.stallRoute({ kind: 'stale', address: HANG_WORKER }, gone.id)}`;
  assert.equal(gone?.state, 'stale', context);
  assert.equal(gone?.stall?.kind, 'stale', context);
  assert.match(
    String(cursorDriver.stallRoute({ kind: 'stale', address: HANG_WORKER }, gone.id)),
    /persist list/,
    context,
  );
});

await test('there is nothing to deliver into a session killed from outside — the refusal names the reason', async () => {
  const wakeStale = await cursorDriver.activate(
    { ref: hangRef },
    {
      kind: 'unread',
      task: HANG_TASK,
      address: HANG_WORKER,
      unread: 1,
      messages: [],
    },
  );
  const context = JSON.stringify(wakeStale);
  assert.equal(wakeStale?.ok, false, context);
  assert.match(String(wakeStale?.error), /on the tmux server/, context);
});

// A live persist session read through a tmux only an install directory holds, then through a
// tmux nobody holds. The second is an unread state: stale would let `stop` and `sweep` treat it dead.
const OFF_TASK = 'cursoroffpath-t20260924-090000';
const OFF_WORKER = 'worker:offpath';
const offRef = 'Worker: tmux off PATH (0924-0900)';
const offHome = path.join(SB, 'pb2392-home');
const offNoTmux = path.join(SB, 'pb2392-no-tmux');
const offEmptyHome = path.join(SB, 'pb2392-empty-home');
const offCalls = path.join(SB, 'pb2392-tmux-calls.log');
mkdirSync(offNoTmux, { recursive: true });
mkdirSync(offEmptyHome, { recursive: true });
stubCommand(
  path.join(offHome, '.local', 'bin'),
  'tmux',
  `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(offCalls)}, JSON.stringify({ args, PATH: process.env.PATH ?? null }) + '\\n');
if (args.includes('list-sessions')) process.stdout.write('probe-sess|0|${Math.floor(Date.now() / 1000)}|${process.pid}|1|h|chat-offpath||\\n');
else process.exitCode = 1;
`,
);
store.createTask(home, { id: OFF_TASK, title: 'tmux outside the caller PATH', owner: ORCH_SESSION });
const offParticipant = store.participantRecord(OFF_WORKER, { harness: 'cursor', mode: 'managed', sessionRef: offRef });
store.upsertParticipant(home, OFF_TASK, offParticipant);
writeSession(
  { ref: offRef, sessionName: 'probe-sess', chatId: 'chat-offpath', tmuxServer: 'pb2392', cwd: SB, turns: 0 },
  process.env,
);
const offCallLog = () =>
  existsSync(offCalls)
    ? readFileSync(offCalls, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const OFF_SEAM = 'PROMPTOBUS_CURSOR_INSTALL_DIRS';
async function withTmuxAt({ HOME, installs }, fn) {
  const was = { PATH: process.env.PATH, HOME: process.env.HOME, [OFF_SEAM]: process.env[OFF_SEAM] };
  process.env.PATH = offNoTmux;
  process.env.HOME = HOME;
  process.env[OFF_SEAM] = installs;
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
const offThrown = (fn) => {
  try {
    return { value: fn(), error: null };
  } catch (e) {
    return { value: null, error: e };
  }
};

await test('tmux off PATH and in an install directory — a live persist session reads alive, not stale', async () => {
  const offAlive = await withTmuxAt({ HOME: offHome, installs: '~/.local/bin' }, () =>
    offThrown(() => cursorDriver.inspect(offRef)),
  );
  const context = JSON.stringify(offAlive.value ?? String(offAlive.error));
  assert.equal(offAlive.value?.state, 'alive', context);
  assert.equal(offAlive.value?.id, 'probe-sess', context);
});
await test("that tmux runs with the caller's PATH unchanged — the server's environment reaches its panes", () => {
  const context = JSON.stringify(offCallLog());
  assert.ok(offCallLog().length > 0, context);
  assert.ok(
    offCallLog().every((c) => c.PATH === offNoTmux),
    context,
  );
});

const {
  GateError: OffGateError,
  snapshotSessions: offSnapshot,
  liveParticipant: offLive,
} = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
const offNowhere = await withTmuxAt({ HOME: offEmptyHome, installs: '' }, () => ({
  inspected: offThrown(() => cursorDriver.inspect(offRef)),
  snapshot: offSnapshot([offParticipant], REGISTRY),
}));
await test('tmux nowhere — inspect refuses naming tmux instead of answering stale', () => {
  const context = JSON.stringify(offNowhere.inspected.value ?? String(offNowhere.inspected.error));
  assert.ok(offNowhere.inspected.error instanceof OffGateError, context);
  assert.match(String(offNowhere.inspected.error?.message), /tmux could not be run/, context);
  assert.match(String(offNowhere.inspected.error?.message), /probe-sess/, context);
});
await test('the snapshot reads that participant unknown, with the reason on it — never dead', () => {
  const context = JSON.stringify(offNowhere.snapshot);
  assert.equal(offLive(offParticipant, offNowhere.snapshot), 'unknown', context);
  assert.match(offNowhere.snapshot?.[OFF_WORKER]?.stall?.reason ?? '', /tmux could not be run/, context);
});
await test('the wake probe answers a WakeProbe naming tmux — it does not throw past its contract', () => {
  const offWake = offThrown(() =>
    cursorDriver.checkWake({
      ...process.env,
      PATH: offNoTmux,
      HOME: offEmptyHome,
      [OFF_SEAM]: '',
      [SESSION_ENV_VAR]: sessionFile(offRef, process.env),
    }),
  );
  const context = JSON.stringify(offWake.value ?? String(offWake.error));
  assert.equal(offWake.error, null, context);
  assert.equal(offWake.value?.ok, false, context);
  assert.match(offWake.value?.error ?? '', /tmux could not be run/, context);
  assert.equal(offWake.value?.endpoint, sessionFile(offRef, process.env), context);
});
await test('the driver stop refuses and keeps the session record — a live session is not dropped as gone', async () => {
  const offStopped = await withTmuxAt({ HOME: offEmptyHome, installs: '' }, () => cursorDriver.stop(offRef));
  const context = JSON.stringify(offStopped);
  assert.equal(offStopped?.ok, false, context);
  assert.equal(offStopped?.stopped, false, context);
  assert.match(offStopped?.note ?? '', /tmux could not be run/, context);
  assert.ok(existsSync(sessionFile(offRef, process.env)), context);
});

const offEnv = { ...env, PATH: offNoTmux, HOME: offEmptyHome, [OFF_SEAM]: '' };
await test('`stop` refuses with exit 1 and names tmux, instead of "nothing to stop" with exit 0', () => {
  const offStopCli = cli(['stop', OFF_WORKER, '--task', OFF_TASK], { cwd: ws, env: offEnv });
  const context = offStopCli.out.trim();
  assert.equal(offStopCli.status, 1, context);
  assert.match(String(offStopCli.out), /could not be read — tmux could not be run/, context);
  assert.doesNotMatch(String(offStopCli.out), /nothing to stop/, context);
  assert.ok(existsSync(sessionFile(offRef, process.env)), context);
});
await test('`sweep` refuses with exit 1 and names tmux, instead of sweeping a live session as dead', () => {
  const offSweepCli = cli(['sweep', OFF_WORKER, '--task', OFF_TASK], { cwd: ws, env: offEnv });
  const context = offSweepCli.out.trim();
  assert.equal(offSweepCli.status, 1, context);
  assert.match(String(offSweepCli.out), /could not be read — tmux could not be run/, context);
  assert.match(String(offSweepCli.out), /Nothing was removed/, context);
});
dropSession(offRef, process.env);

// A live persist session read through a tmux that answers list-sessions with a non-zero exit.
// The two measured no-server lines still read as an empty server (today's behaviour); any other
// line refuses instead, naming tmux's own words and exit code, through the same readers PB-239.2 used.
const NOSRV_TASK = 'cursornosrv-t20260926-000000';
const NOSRV_WORKER = 'worker:nosrv';
const nosrvRef = 'Worker: tmux list-sessions other failure (0926-0000)';
const nosrvBinDir = path.join(SB, 'pb2395-tmux-bin');
function stubListSessions(stderrLine, status = 1) {
  stubCommand(
    nosrvBinDir,
    'tmux',
    `
if (process.argv.slice(2).includes('list-sessions')) {
  process.stderr.write(${JSON.stringify(`${stderrLine}\n`)});
  process.exitCode = ${status};
} else {
  process.exitCode = 1;
}
`,
  );
}
async function withStubTmux(fn) {
  const was = process.env.PATH;
  process.env.PATH = nosrvBinDir;
  try {
    return await fn();
  } finally {
    process.env.PATH = was;
  }
}
store.createTask(home, { id: NOSRV_TASK, title: 'tmux list-sessions with another refusal', owner: ORCH_SESSION });
const nosrvParticipant = store.participantRecord(NOSRV_WORKER, {
  harness: 'cursor',
  mode: 'managed',
  sessionRef: nosrvRef,
});
store.upsertParticipant(home, NOSRV_TASK, nosrvParticipant);
writeSession(
  { ref: nosrvRef, sessionName: 'nosrv-sess', chatId: 'chat-nosrv', tmuxServer: 'pb2395', cwd: SB, turns: 0 },
  process.env,
);

for (const line of [
  'error connecting to /tmp/tmux-501/pb2395 (No such file or directory)',
  'no server running on /tmp/tmux-501/pb2395',
]) {
  stubListSessions(line);
  await test(`a measured no-server line ("${line}") reads as an empty server`, async () => {
    const read = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
    assert.ok(Array.isArray(read.sessions), JSON.stringify(read));
    assert.equal(read.sessions.length, 0, JSON.stringify(read));
    assert.equal(read.missing, null, JSON.stringify(read));
  });
  await test(`and on "${line}" the live participant reads gone the way it does today — stale, not a refusal`, async () => {
    const seenGone = await withStubTmux(() => offThrown(() => cursorDriver.inspect(nosrvRef)));
    const context = JSON.stringify(seenGone.value ?? String(seenGone.error));
    assert.equal(seenGone.error, null, context);
    assert.equal(seenGone.value?.state, 'stale', context);
    assert.equal(seenGone.value?.id, 'nosrv-sess', context);
  });
}

const OTHER_LINE = 'protocol version mismatch (client 8, server 7)';
stubListSessions(OTHER_LINE, 2);
const nosrvRead = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
await test("an unrecognized non-zero exit refuses, naming tmux's exit code and its own line", () => {
  const context = JSON.stringify(nosrvRead);
  assert.equal(nosrvRead.sessions, null, context);
  assert.equal(nosrvRead.missing, `tmux list-sessions exited 2: ${OTHER_LINE}`, context);
});

await test('inspect refuses naming that line instead of answering stale', async () => {
  const nosrvInspect = await withStubTmux(() => offThrown(() => cursorDriver.inspect(nosrvRef)));
  const context = JSON.stringify(nosrvInspect.value ?? String(nosrvInspect.error));
  assert.ok(nosrvInspect.error instanceof OffGateError, context);
  assert.ok(nosrvInspect.error.message.includes(nosrvRead.missing), context);
  assert.match(String(nosrvInspect.error.message), /nosrv-sess/, context);
});

await test("the snapshot reads that participant unknown, with tmux's line on it — never dead", async () => {
  const nosrvSnapshot = await withStubTmux(() => offSnapshot([nosrvParticipant], REGISTRY));
  const context = JSON.stringify(nosrvSnapshot);
  assert.equal(offLive(nosrvParticipant, nosrvSnapshot), 'unknown', context);
  assert.ok(nosrvSnapshot?.[NOSRV_WORKER]?.stall?.reason?.includes(nosrvRead.missing), context);
});

await test('the wake probe answers a WakeProbe naming that line — it does not throw past its contract', () => {
  const nosrvWake = offThrown(() =>
    cursorDriver.checkWake({
      ...process.env,
      PATH: nosrvBinDir,
      [SESSION_ENV_VAR]: sessionFile(nosrvRef, process.env),
    }),
  );
  const context = JSON.stringify(nosrvWake.value ?? String(nosrvWake.error));
  assert.equal(nosrvWake.error, null, context);
  assert.equal(nosrvWake.value?.ok, false, context);
  assert.ok(nosrvWake.value?.error?.includes(nosrvRead.missing), context);
  assert.equal(nosrvWake.value?.endpoint, sessionFile(nosrvRef, process.env), context);
});

await test('the driver stop refuses and keeps the session record — a live session is not dropped as gone', async () => {
  const nosrvStopped = await withStubTmux(() => cursorDriver.stop(nosrvRef));
  const context = JSON.stringify(nosrvStopped);
  assert.equal(nosrvStopped?.ok, false, context);
  assert.equal(nosrvStopped?.stopped, false, context);
  assert.ok(nosrvStopped?.note?.includes(nosrvRead.missing), context);
  assert.ok(existsSync(sessionFile(nosrvRef, process.env)), context);
});

const nosrvEnv = { ...env, PATH: nosrvBinDir };
await test('`stop` refuses with exit 1 and names tmux\'s line, instead of "nothing to stop" with exit 0', () => {
  const nosrvStopCli = cli(['stop', NOSRV_WORKER, '--task', NOSRV_TASK], { cwd: ws, env: nosrvEnv });
  const context = nosrvStopCli.out.trim();
  assert.equal(nosrvStopCli.status, 1, context);
  assert.ok(nosrvStopCli.out.includes(nosrvRead.missing), context);
  assert.doesNotMatch(String(nosrvStopCli.out), /nothing to stop/, context);
  assert.ok(existsSync(sessionFile(nosrvRef, process.env)), context);
});
await test("`sweep` refuses with exit 1 and names tmux's line, instead of sweeping a live session as dead", () => {
  const nosrvSweepCli = cli(['sweep', NOSRV_WORKER, '--task', NOSRV_TASK], { cwd: ws, env: nosrvEnv });
  const context = nosrvSweepCli.out.trim();
  assert.equal(nosrvSweepCli.status, 1, context);
  assert.ok(nosrvSweepCli.out.includes(nosrvRead.missing), context);
  assert.match(String(nosrvSweepCli.out), /Nothing was removed/, context);
});

stubListSessions('', 3);
await test('an unrecognized exit with no stderr names the exit code and a stderr fallback, not a bare colon', async () => {
  const nosrvEmptyRead = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
  const context = JSON.stringify(nosrvEmptyRead);
  assert.equal(nosrvEmptyRead.sessions, null, context);
  assert.equal(nosrvEmptyRead.missing, 'tmux list-sessions exited 3: (no stderr)', context);
});

dropSession(nosrvRef, process.env);

cli(['done', '--task', HANG_TASK], { cwd: ws, env });
restore();
