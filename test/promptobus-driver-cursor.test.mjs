// Cursor driver — the second production bus driver (; moved to
// persist sessions in ). Run: npm test
//
// Subject — what Cursor does DIFFERENTLY from Claude Code, and is therefore not checked
// by any earlier suite file: the lift plan (its own flags, its own `.cursor/*` files, its
// own reviewer sandbox), a live persist session in a tmux pane instead of a turn
// process, transcript parse instead of a `stream-json` stream, text injection into the
// TUI input field, a watchdog on transcript silence, and the two kinds of leftover
// processes after teardown.
//
// The loop runs on the real mechanism: CLI, the `cursor` driver, the warden, the bus
// MCP server, the task store, git. Exactly two binaries are substituted — `agent` and
// `tmux` ([harness-cursor.mjs](harness-cursor.mjs)), and the substitution sits on their
// boundary: the driver remains the subject under test.
//
// **The wake loop is not in this file and lives in its own**
// ([promptobus-cursor-wake.test.mjs](promptobus-cursor-wake.test.mjs)): it measures
// wall-clock time — the warden loop, a pause inside a turn — and therefore runs in a
// serial runner group. Here everything that is judged without a clock.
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
import { check } from './check.mjs';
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

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_PATH = path.join(here, '..', 'package.json');
const PACKAGE_VERSION = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).version;
const SB = makeSandbox('promptobus-cursor-');
const {
  home: HARNESS,
  stateHome,
  restore,
} = await installHarness({ binDir: path.join(SB, 'bin'), bundledRuntime: true });

const DIAGNOSE_ADDRESS = 'worker:diagnose';
const diagnosisTrace = [
  { kind: 'up' },
  { kind: 'unknown-action', action: { tool: 'legacy_send' } },
  { kind: 'turn', no: 1 },
  { kind: 'later-red-verdict' },
];
writeFileSync(traceFile(HARNESS, DIAGNOSE_ADDRESS), diagnosisTrace.map((e) => JSON.stringify(e)).join('\n') + '\n');
const diagnosis = diagnoseTrace(HARNESS, DIAGNOSE_ADDRESS);
check(
  ': Cursor diagnosis surfaces scenario errors before the later red verdict',
  diagnosis.startsWith(`scenario errors for ${DIAGNOSE_ADDRESS} (the cause is usually here):`) &&
    diagnosis.includes('unknown-action') &&
    diagnosis.includes('later-red-verdict'),
  diagnosis,
);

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
  MCP_DENY_MEASURED_VERSION,
  MCP_DENY_MEASURED_VERSIONS,
} = cursorModule;
const {
  ADDRESS_OPT,
  dropSession,
  injectText,
  launchScript,
  TASK_OPT,
  tmuxSessions,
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
} = await import(path.join(here, '..', 'lib', 'cursor-persist.js'));
const resolvedTmux = tmuxBin({ env: process.env });
if (resolvedTmux !== path.join(SB, 'bin', 'tmux'))
  throw new Error(`Cursor fixture did not resolve its own tmux: ${resolvedTmux}`);
const { liftDriver, REGISTRY } = await import(path.join(here, '..', 'lib', 'drivers.js'));
const { liftHarness, skillsNote, writeLaunchFiles } = await import(path.join(here, '..', 'lib', 'spawn.js'));
const { approverLayer } = await import(path.join(here, '..', 'lib', 'approver.js'));
const { guardHookCommand } = await import(path.join(here, '..', 'dist', 'hooks.js'));
const { APPROVER } = await import(path.join(here, '..', 'dist', 'index.js'));
const { readPrivate, writePrivate, recordVersion, sameRecordVersion } = await import(
  path.join(here, '..', 'lib', 'service-state.js')
);

const TASK = 'cursorbus-t20260903-000000';
const WORKER = 'worker:cur';
const REVIEWER = 'reviewer:cur';
const ORCH_SESSION = `orch-cursor-${process.pid}`;

// --- registry and the --harness flag ------------------------------------------------

check(
  ': the Cursor driver sits in the registry map and is taken by name',
  liftDriver('cursor').id === 'cursor' &&
    Object.keys(REGISTRY.drivers).sort().join(',') === 'claude,codex,cursor,opencode',
  Object.keys(REGISTRY.drivers).join(','),
);

check(
  ': without a name the previous driver is taken — Claude Code argv does not move',
  liftDriver().id === 'claude' && liftDriver(null).id === 'claude' && liftDriver('').id === 'claude',
);

const approverReviewCommand = `promptobus review "/recorded/subject" --approver --task ${TASK}`;
for (const kind of ['gone', 'stale']) {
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
  check(
    `: ${kind} Cursor approver route relifts the recorded subject with --approver`,
    approverRoute.endsWith(`lift the approver again: ${approverReviewCommand}`) &&
      !approverRoute.includes('Claude Code') &&
      !approverRoute.includes('"/approver/worktree"'),
    approverRoute,
  );
}

function thrown(fn) {
  try {
    fn();
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: e.message };
  }
}

const unknown = thrown(() => liftDriver('no-such'));
check(
  ': an unknown harness is refused at the registry door, with the list of known ones',
  unknown.threw && /no-such/.test(unknown.msg) && /cursor/.test(unknown.msg),
  unknown.msg,
);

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
const pinnedCursorTool = normalizeTool(rawCursorTool, { env: process.env });
check(
  ': Cursor provenance pins a retargeted symlink and probes that exact binary',
  pinnedCursorTool?.bin === realpathSync(newCursor) &&
    pinnedCursorTool?.version === 'new-cursor-version' &&
    rawCursorTool.version === 'old-cursor-version',
  JSON.stringify({ rawCursorTool, pinnedCursorTool }),
);

// --- capabilities and vocabulary ----------------------------------------------------

check(
  ': Cursor capabilities are declared, all nine',
  ['spawn', 'attach', 'activation', 'inspect', 'stop', 'denyTools', 'systemPrompt', 'sessionList', 'enter'].every(
    (k) => cursorDriver.capabilities[k] !== undefined,
  ) && cursorDriver.capabilities.attach === false,
  JSON.stringify(cursorDriver.capabilities),
);

// Human enter on Cursor is now real: a live session accepts `agent persist attach`, and
// two clients coexist in it. Under headless this capability was not there at all.
check(
  ': human enter and the session list are declared, and the enter route is a persist command',
  cursorDriver.capabilities.enter === true &&
    cursorDriver.capabilities.sessionList === true &&
    PHRASES.enter('cursor-a-1') === 'agent persist attach cursor-a-1' &&
    PHRASES.sessions === 'agent persist list',
  `${PHRASES.enter('cursor-a-1')} · ${PHRASES.sessions}`,
);

check(
  ': Cursor activation is push, and the driver has an activate operation',
  cursorDriver.capabilities.activation === 'push' &&
    typeof cursorDriver.activate === 'function' &&
    typeof cursorDriver.renderNotification === 'function',
);

// The channel is injection into a live session, not a socket and not a new process. The
// declared sign: the suite stub channel substitutes delivery only where it really is a
// socket.
check(
  ': the driver channel is declared as injection — there is nothing to substitute in it',
  cursorDriver.options.knockChannel === 'inject',
  cursorDriver.options.knockChannel,
);

check(
  ': transcript silence by itself is not a stop — stop only if the pane has no children',
  silentIsStall({ silent: true }, [4242]) === false &&
    silentIsStall({ silent: true }, []) === true &&
    silentIsStall({ silent: false }, [1]) === false &&
    silentIsStall({ silent: false }, []) === false,
);

const wardenCmd = `node ${BUS_MCP_NEEDLE.replace(/\bmcp\b/, 'warden --task t')}`;
check(
  ': runtime is worker-server and the bus needle; MCP is from the config',
  isRuntimeCmd('node -e setTimeout(() => {}, 60_000); // worker-server') === true &&
    isRuntimeCmd(`node ${BUS_MCP_NEEDLE}`) === true &&
    isRuntimeCmd(wardenCmd) === false &&
    isRuntimeCmd('node index.js --cursor-persist-restore abc sess') === false &&
    isRuntimeCmd('foo --stdio', ['foo']) === true &&
    isRuntimeCmd('/bin/zsh -c npm test') === false &&
    isRuntimeCmd('npm test') === false &&
    isRuntimeCmd('node') === false,
);

check(
  ': a bare interpreter from mcp.json is not a needle',
  JSON.stringify(mcpRuntimeNeedles({ mcpServers: { x: { command: 'node' } } })) === JSON.stringify([]) &&
    JSON.stringify(mcpRuntimeNeedles({ mcpServers: { x: { command: 'node', args: ['foo'] } } })) ===
      JSON.stringify(['foo']),
);

{
  const warden = `node ${BUS_MCP_NEEDLE.replace(/\bmcp\b/, 'warden --task t')}`;
  const stdout = [
    '    5     1 node persist-restore',
    `   10     5 node ${BUS_MCP_NEEDLE}`,
    `   20    10 ${warden}`,
  ].join('\n');
  const kids = toolKidsOf(5, { ps: () => ({ status: 0, stdout }) });
  check(
    ': a warden under the bus process is not a tool, silence = stop',
    JSON.stringify(kids) === JSON.stringify([]) && silentIsStall({ silent: true }, kids) === true,
    JSON.stringify(kids),
  );
}

{
  const needles = mcpRuntimeNeedles({ mcpServers: { foo: { command: 'foo' } } });
  const stdout = ['   10     1 sh -c persist', '   20    10 foo --stdio', '   30    10 npm test'].join('\n');
  const onlyFoo = toolKidsOf(10, {
    ps: () => ({ status: 0, stdout: '   20    10 foo --stdio\n' }),
    needles,
  });
  const withTool = toolKidsOf(10, { ps: () => ({ status: 0, stdout }), needles });
  check(
    ': a stdio server from mcp.json is not a tool',
    JSON.stringify(needles) === JSON.stringify(['foo']) &&
      JSON.stringify(onlyFoo) === JSON.stringify([]) &&
      JSON.stringify(withTool) === JSON.stringify([30]),
    `${JSON.stringify(needles)} · ${JSON.stringify(onlyFoo)} · ${JSON.stringify(withTool)}`,
  );
}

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
  check(
    ': ps -Awwo; a command line longer than 200 characters is read whole',
    Array.isArray(seenArgs) &&
      seenArgs[0] === '-Awwo' &&
      seenArgs.includes('pid=,ppid=,command=') &&
      busLine.length > 200 &&
      longTool.length > 200 &&
      JSON.stringify(kids) === JSON.stringify([30]) &&
      silentIsStall({ silent: true }, kids) === false,
    `${JSON.stringify(seenArgs)} · ${busLine.length} · ${JSON.stringify(kids)}`,
  );
}

check(
  ': the wake text calls the mailbox by the Cursor NAME and carries the message stub',
  (() => {
    const text = cursorDriver.renderNotification({
      kind: 'unread',
      task: 'T',
      address: 'worker:a',
      unread: 2,
      messages: [{ type: 'answer', from: 'orchestrator', ts: 'now', body: 'SECRET-MESSAGE' }],
    });
    return (
      text.includes('promptobus-promptobus_mailbox') &&
      !text.includes('SECRET-MESSAGE') &&
      text.includes('— answer from orchestrator · now: text 14 characters — fetch the mailbox') &&
      text.includes('worker:a')
    );
  })(),
  cursorDriver
    .renderNotification({ kind: 'unread', task: 'T', address: 'worker:a', unread: 0, messages: [] })
    .slice(0, 90),
);

// The declared binary is `cursor-agent`, not the harness name `cursor`: the name
// travels to `host.resolveToolBin` and from there straight to `run`, so it must be
// the name of the binary that actually starts. It said `cursor` until 2026-09-05,
// and a standalone host — which hands a name back without searching — sent that
// through PATH into the operator's own `~/.local/bin/cursor` (PB-2).
check(
  ': the Cursor vocabulary is its own — binary, default model and read-only participant denies',
  cursorDriver.options.tool === 'cursor-agent' &&
    cursorDriver.options.defaultModel === 'composer-2.5' &&
    JSON.stringify(cursorDriver.options.denyTools) === JSON.stringify(['Write(**)', 'Shell(**)']) &&
    cursorDriver.options.skillsDir === false,
  JSON.stringify(cursorDriver.options),
);

// tmux is not a harness, it is a workspace utility, and the driver itself declares it:
// without it the participant session does not lift at all. Resolve and the version check
// are called by the adapter under this name.
check(
  ': the driver declares tmux as its workspace utility',
  JSON.stringify(cursorDriver.options.utils) === JSON.stringify(['tmux']),
  JSON.stringify(cursorDriver.options.utils),
);

check(
  ': Cursor bus tool names use a hyphen — and that is what the participant prompt names',
  cursorDriver.phrases.tool('promptobus', 'promptobus_send') === 'promptobus-promptobus_send',
  cursorDriver.phrases.tool('promptobus', 'promptobus_send'),
);

check(
  ': harness prompt rules forbid questions and require the mailbox on every turn',
  /Do not ask questions/.test(cursorDriver.phrases.promptRules) &&
    /mailbox at the start of every turn/.test(cursorDriver.phrases.promptRules),
  cursorDriver.phrases.promptRules.slice(0, 120),
);

for (const version of [
  '2026.08.11',
  PROVEN_CURSOR_VERSION,
  `v${PROVEN_CURSOR_VERSION}`,
  'v2026.08.11',
  'agent unknown',
  null,
]) {
  check(
    `Cursor version label ${JSON.stringify(version)} passes with a valid tmux`,
    cursorDriver.optionRefusal({}, { version }, { util: () => ({ ok: true }) }) === null,
  );
  check(
    `Cursor version label ${JSON.stringify(version)} cannot bypass missing tmux`,
    /fixture tmux missing/.test(
      cursorDriver.optionRefusal({}, { version }, { util: () => ({ ok: false, reason: 'fixture tmux missing' }) }),
    ),
  );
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
const driverSrc = readFileSync(sourceFile(path.join(here, '..', 'lib', 'driver-cursor.js')), 'utf8');
const tmuxFound = cursorDriver.optionRefusal(
  {},
  { version: PROVEN_CURSOR_VERSION },
  {
    util: () => ({ ok: true, version: '3.6' }),
  },
);
check(
  ': the Cursor driver asks tmux with -V and accepts the found version',
  /run\(bin, \['-V'\]/.test(driverSrc) && tmuxFound === null,
  `${tmuxFound} · ${/run\(bin, \['-V'\]/.test(driverSrc)}`,
);

// The second refusal of the same gate: tmux. It is asked in exactly the same place,
// before the first write to disk, otherwise lift would stall on "pty provider pane did
// not lift" already with a worktree and a branch.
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
check(
  ': tmux not found — refuse before lift, in the same words as doctor',
  /tmux/.test(String(noTmux)) && /not found in PATH/.test(String(noTmux)),
  String(noTmux),
);

// PB-85: the real tmux resolver must use the same install locations as the Cursor binary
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
check(
  'PB-85: real tmux resolver searches a known install location outside PATH',
  pb85Found === null,
  String(pb85Found),
);

// PB-93: binary names are ranked before directories, so a Cursor binary wins over a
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
const pb93Find =
  typeof cursorModule.findCursorBin === 'function'
    ? cursorModule.findCursorBin({ env: pb93Recorded.env, home: pb93Home })
    : null;
check(
  'PB-93: findCursorBin prefers cursor-agent over a bare agent',
  typeof cursorModule.findCursorBin === 'function' && pb93Find?.path === path.join(pb93BinPath, 'cursor-agent'),
  String(pb93Find),
);
check(
  'PB-239.4: findCursorBin actually read the sealed install-directory variable, and stays inside the sandbox',
  pb93Recorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS === pb93InstallDirs &&
    searchPath({
      env: {
        PATH: pb93Recorded.reads.PATH,
        PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93Recorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS,
      },
      home: pb93Home,
    }).dirs.every((dir) => dir.startsWith(SB)),
  JSON.stringify(pb93Recorded.reads),
);

// PB-93: stop resolves with the caller's environment. Put a decoy in process.env and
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
check(
  'PB-93: liveBin resolves against the caller environment',
  typeof cursorModule.liveBin === 'function' && pb93Live === realpathSync(path.join(pb93CallerPath, 'cursor-agent')),
  `${String(pb93Live)} · ${realpathSync(path.join(pb93CallerPath, 'cursor-agent'))} · ${pb93Live === realpathSync(path.join(pb93CallerPath, 'cursor-agent'))}`,
);
check(
  'PB-239.4: liveBin actually read the sealed install-directory variable, and stays inside the sandbox too',
  pb93LiveRecorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS === pb93InstallDirs &&
    searchPath({
      env: {
        PATH: pb93LiveRecorded.reads.PATH,
        PROMPTOBUS_CURSOR_INSTALL_DIRS: pb93LiveRecorded.reads.PROMPTOBUS_CURSOR_INSTALL_DIRS,
      },
      home: pb93LiveHomeSeen,
    }).dirs.every((dir) => dir.startsWith(SB)),
  JSON.stringify({ reads: pb93LiveRecorded.reads, home: pb93LiveHomeSeen }),
);

// --- lift plan ----------------------------------------------------------------------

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
check(
  ': argv lifts a persist session, not a headless turn',
  workerPlan.argv[0] === 'persist' && !workerPlan.argv.includes('-p') && !workerPlan.argv.includes('--output-format'),
  workerPlan.argv.join(' '),
);

// `--workspace` overrides cwd entirely: without it the chat store is keyed by the launch
// directory, and the participant session would ride into a foreign chat. The mechanism
// also recognises its session in the tmux list by it.
check(
  ': worker argv carries --workspace with its working directory',
  workerPlan.argv[workerPlan.argv.indexOf('--workspace') + 1] === '/tmp/wt',
  workerPlan.argv.join(' '),
);

check(
  ': argv — trust the directory and the model as named',
  workerPlan.argv.includes('--trust') &&
    workerPlan.argv.includes('--force') &&
    workerPlan.argv[workerPlan.argv.indexOf('--model') + 1] === 'cursor-grok-4.6-xhigh-fast',
  workerPlan.argv.join(' '),
);

// `--approve-mcps` approves ALL servers up the tree and writes the approval into a
// foreign project record (REPORT §4.4, §11). A gate, not a wish: the driver never gives
// it.
check(
  ': the driver gives --approve-mcps to neither the worker nor the reviewer',
  !workerPlan.argv.includes('--approve-mcps'),
  workerPlan.argv.join(' '),
);

check(
  ': the prompt is the last argument and carries the harness rules',
  workerPlan.argv[workerPlan.argv.length - 1] === 'PROMPT-TEXT',
  workerPlan.argv.slice(-2).join(' | '),
);

check(
  ': the Claude Code skills directory is not in argv — Cursor does not read it',
  !workerPlan.argv.includes('--plugin-dir'),
  workerPlan.argv.join(' '),
);

const files = Object.fromEntries(workerPlan.files.map((f) => [path.basename(f.path), f]));
check(
  ': the plan puts four .cursor/ files in the working directory — mcp, permissions, hooks and gitignore',
  workerPlan.files.every((f) => f.path.startsWith(path.join('/tmp/wt', '.cursor'))) &&
    !!files['mcp.json'] &&
    !!files['cli.json'] &&
    !!files['hooks.json'] &&
    !!files['.gitignore'] &&
    files['.gitignore'].text === '*\n' &&
    workerPlan.files.length === 4,
  workerPlan.files.map((f) => f.path).join(' · '),
);

check(
  ': without a workspace root the plan honestly says there are no skills, and does not ask for a copy',
  /no \.cursor\/skills/.test(workerPlan.skillsNote) &&
    !workerPlan.files.some((f) => f.copyFrom) &&
    /no \.cursor\/skills/.test(skillsNote({ launch: workerPlan, pluginDir: null, driver: cursorDriver })) &&
    !/does not read the Claude Code skills plugin/.test(
      skillsNote({ launch: workerPlan, pluginDir: null, driver: cursorDriver }),
    ),
  workerPlan.skillsNote,
);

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
check(
  'PB-171: the warden switch and its trace reach the Cursor MCP entry, and only when set',
  cursorWardenOn.PROMPTOBUS_WARDEN === 'off' &&
    cursorWardenOn.PROMPTOBUS_WARDEN_TRACE === CURSOR_TRACE_SENTINEL &&
    !('PROMPTOBUS_WARDEN' in cursorWardenOff) &&
    !('PROMPTOBUS_WARDEN_TRACE' in cursorWardenOff),
  JSON.stringify({ set: cursorWardenOn, unset: cursorWardenOff }),
);
check(
  'PB-206.6: the Cursor bus MCP entry carries the record pointer declared by its driver',
  cursorWardenOn[SESSION_ENV_VAR] === sessionFile(ctx.ref) &&
    cursorWardenOff[SESSION_ENV_VAR] === sessionFile(ctx.ref) &&
    cursorDriver.options.mcpIdentity?.recordVar === SESSION_ENV_VAR,
  JSON.stringify({ set: cursorWardenOn, unset: cursorWardenOff }),
);

const skillsPlan = cursorDriver.prepare({ ...ctx, root: skillsRoot, cwd: skillsWt });
check(
  ': the plan copies .cursor/skills from the root — not mcp, not agents, not rules',
  skillsPlan.files.some(
    (f) =>
      f.copyFrom === path.join(skillsRoot, '.cursor', 'skills') && f.path === path.join(skillsWt, '.cursor', 'skills'),
  ) &&
    skillsPlan.files.filter((f) => f.copyFrom).length === 1 &&
    /1 from /.test(skillsPlan.skillsNote) &&
    skillsPlan.skillsNote.includes(path.join(skillsRoot, '.cursor', 'skills')) &&
    skillsPlan.skillsNote.includes(path.join(skillsWt, '.cursor', 'skills')),
  skillsPlan.skillsNote,
);

const reviewerSkills = cursorDriver.prepare({
  ...ctx,
  role: 'reviewer',
  cwd: '/tmp/clone',
  root: skillsRoot,
  denyTools: cursorDriver.options.denyTools,
});
check(
  ': the reviewer gets the same skills copy into the sandbox',
  reviewerSkills.files.some(
    (f) =>
      f.copyFrom === path.join(skillsRoot, '.cursor', 'skills') && f.path.startsWith(reviewSandbox(ctx.settingsPath)),
  ),
  reviewerSkills.files
    .filter((f) => f.copyFrom)
    .map((f) => f.path)
    .join(' · '),
);

mkdirSync(skillsWt, { recursive: true });
spawnSync('git', ['init', '-q', skillsWt], { encoding: 'utf8' });
writeLaunchFiles(skillsPlan.files);
const copiedScript = path.join(skillsWt, '.cursor', 'skills', 'techdoc-style-ru', 'run.sh');
check(
  ': skills are copied, +x is in place, workspace mcp/agents/rules do not travel',
  existsSync(path.join(skillsWt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')) &&
    existsSync(path.join(skillsWt, '.cursor', 'skills', '_shared', 'standards.md')) &&
    (statSync(copiedScript).mode & 0o111) !== 0 &&
    !existsSync(path.join(skillsWt, '.cursor', 'agents')) &&
    !existsSync(path.join(skillsWt, '.cursor', 'rules')) &&
    !readFileSync(path.join(skillsWt, '.cursor', 'mcp.json'), 'utf8').includes('workspace-root'),
  readdirSync(path.join(skillsWt, '.cursor')).join(','),
);

check(
  ': .cursor/.gitignore self-ignores the directory — git status of this tree is clean',
  readFileSync(path.join(skillsWt, '.cursor', '.gitignore'), 'utf8') === '*\n' &&
    String(spawnSync('git', ['-C', skillsWt, 'status', '--porcelain'], { encoding: 'utf8' }).stdout ?? '').trim() ===
      '',
);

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
check(
  ': a second copy removes a leftover skill and warns about a symlink',
  !existsSync(path.join(skillsWt, '.cursor', 'skills', 'leftover')) &&
    !existsSync(path.join(skillsWt, '.cursor', 'skills', 'ghost-link')) &&
    /ghost-link/.test(copyWarns) &&
    /symbolic link/.test(copyWarns),
  copyWarns,
);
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
const commonDirRaw = String(gitAt(linkedWt, 'rev-parse', '--git-common-dir').stdout ?? '').trim();
const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.join(linkedWt, commonDirRaw);
const commonExclude = path.join(commonDir, 'info', 'exclude');
const commonText = existsSync(commonExclude) ? readFileSync(commonExclude, 'utf8') : '';
const linkedPorc = String(gitAt(linkedWt, 'status', '--porcelain', '-uall').stdout ?? '');
const clonePorc = String(gitAt(humanClone, 'status', '--porcelain', '-uall').stdout ?? '');
check(
  ': a linked worktree hides its .cursor, the clone shared exclude is clean, the human personal .cursor is visible',
  linkedAdd.status === 0 &&
    readFileSync(path.join(linkedWt, '.cursor', '.gitignore'), 'utf8') === '*\n' &&
    !commonText.split('\n').some((l) => l.trim() === '.cursor/' || l.trim() === '.cursor') &&
    !linkedPorc.split('\n').some((l) => l.includes('.cursor/')) &&
    clonePorc.includes('.cursor/human.md'),
  `${linkedAdd.status} · ${commonExclude} · ${commonText} · wt:${linkedPorc.trim()} · clone:${clonePorc.trim()}`,
);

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
check(
  'PB-161.1: lift names already-tracked .cursor files — gitignore will not protect them',
  /cli\.json/.test(trackedWarns) &&
    trackedWarns.includes(tracked) &&
    JSON.stringify(cursorDriver.options.launchDirs) === JSON.stringify(['.cursor']),
  trackedWarns,
);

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
check(
  'PB-161.1: a driver that claims no directory is asked nothing',
  unclaimedWarns === '',
  unclaimedWarns || '(silent)',
);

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
check(
  ': a tracked .cursor/hooks.json — the guard stands beside the trusted tracker records, a foreign record is kept out',
  mergedHooks.hooks.stop.map((r) => r.command).join('|') ===
    `${ctx.guardCommand}|${trackerCli} hook stop --harness cursor` &&
    mergedHooks.hooks.sessionStart.map((r) => r.command).join('|') ===
      `${ctx.guardCommand}|${trackerCli} hook session-start --harness cursor` &&
    !JSON.stringify(mergedHooks).includes('echo foreign-record') &&
    mergeWarns.includes('echo foreign-record') &&
    mergeWarns.includes('"trustedHooks.cursor.stop"'),
  `${JSON.stringify(mergedHooks)} · ${mergeWarns}`,
);
check(
  ': git status --porcelain of a worker tree with a tracked .cursor/hooks.json is empty after the lift',
  mergedPorc.status === 0 &&
    mergedPorc.stdout === '' &&
    !/the tree will be dirty/.test(mergeWarns) &&
    gitAt(hooksWt, 'show', ':.cursor/hooks.json').stdout === trackedHooks,
  `[${mergedPorc.stdout}] ${mergeWarns}`,
);
const reliftHooks = JSON.parse(
  cursorDriver.prepare({ ...ctx, cwd: hooksWt, root: null }).files.find((f) => path.basename(f.path) === 'hooks.json')
    .text,
);
check(
  ': a relift merges from the tracked bytes, not from its own earlier write — one guard',
  reliftHooks.hooks.stop.length === 2 && reliftHooks.hooks.stop[0].command === ctx.guardCommand,
  JSON.stringify(reliftHooks),
);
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
const unrelatedCommand = 'node scripts/stop-note.mjs';
const unrelatedLift = trustClone('unrelated-hooks-clone', {
  '.cursor/hooks.json': `${JSON.stringify({ version: 1, hooks: { stop: [{ command: unrelatedCommand }] } })}\n`,
  'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [unrelatedCommand] } } })}\n`,
});
check(
  ': an unrelated command the repository trusts runs beside the guard, once',
  unrelatedLift.merged.hooks.stop.map((r) => r.command).join('|') === `${ctx.guardCommand}|${unrelatedCommand}` &&
    unrelatedLift.warned === '',
  `${JSON.stringify(unrelatedLift.merged)} · ${unrelatedLift.warned}`,
);
const undeclaredLift = trustClone('undeclared-hooks-clone', {
  '.cursor/hooks.json': trackedHooks,
  'backslop.json': `${JSON.stringify({ cli: trackerCli })}\n`,
});
check(
  ': tracker records beside a tracker config naming its cli, with no trust declaration, are kept out with a warning',
  undeclaredLift.merged.hooks.stop.map((r) => r.command).join('|') === ctx.guardCommand &&
    undeclaredLift.merged.hooks.sessionStart.length === 1 &&
    undeclaredLift.merged.hooks.sessionStart[0].command === ctx.guardCommand &&
    undeclaredLift.warned.includes(`${trackerCli} hook stop --harness cursor`) &&
    undeclaredLift.warned.includes('promptobus.json'),
  `${JSON.stringify(undeclaredLift.merged)} · ${undeclaredLift.warned}`,
);
const editedTrustLift = trustClone(
  'edited-trust-clone',
  {
    '.cursor/hooks.json': trackedHooks,
    'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [] } } })}\n`,
  },
  { onDisk: { 'promptobus.json': trackerTrust } },
);
check(
  ': an uncommitted edit of promptobus.json does not trust committed records — the declaration is read from the index',
  editedTrustLift.merged.hooks.stop.map((r) => r.command).join('|') === ctx.guardCommand &&
    editedTrustLift.merged.hooks.sessionStart.length === 1 &&
    editedTrustLift.merged.hooks.sessionStart[0].command === ctx.guardCommand &&
    editedTrustLift.warned.includes(`${trackerCli} hook stop --harness cursor`),
  `${JSON.stringify(editedTrustLift.merged)} · ${editedTrustLift.warned}`,
);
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
const splitGuard = '"/usr/bin/node" "/current/entry.js" live-bus guard';
const splitGuardLift = trustClone(
  'split-guard-clone',
  {
    '.cursor/hooks.json': `${JSON.stringify({ version: 1, hooks: { stop: [{ command: installedCustomGuard }] } })}\n`,
    'promptobus.json': `${JSON.stringify({ trustedHooks: { cursor: { stop: [installedCustomGuard] } } })}\n`,
  },
  { guardCommand: splitGuard, projectGuardCommand: customGuard },
);
check(
  'distinct managed command keeps the installed custom guard out of Cursor owned hooks',
  splitGuardLift.merged.hooks.stop.map((record) => record.command).join('|') === splitGuard &&
    splitGuardLift.warned.includes(installedCustomGuard.replaceAll('"', '\\"')),
  `${JSON.stringify(splitGuardLift.merged)} · ${splitGuardLift.warned}`,
);
check(
  ": a listed guard of a host whose guard argv names no promptobus is kept out — one guard, the lift's",
  customGuardLift.merged.hooks.stop.map((r) => r.command).join('|') === customGuard &&
    customGuardLift.warned.includes(installedCustomGuard.replaceAll('"', '\\"')),
  `${JSON.stringify(customGuardLift.merged)} · ${customGuardLift.warned}`,
);
const approverHooksWt = path.join(SB, 'tracker-hooks-approver');
gitAt(hooksClone, 'worktree', 'add', '-q', '--detach', approverHooksWt);
const approverHooksPlan = cursorDriver.prepare({ ...ctx, cwd: approverHooksWt, root: null, role: APPROVER });
const approverOverTracked = thrown(() => approverLayer(approverHooksPlan, approverHooksWt));
writeFileSync(path.join(approverHooksWt, '.cursor', 'hooks.json'), '{"version":1,"hooks":{}}\n');
const approverOverEdited = thrown(() => approverLayer(approverHooksPlan, approverHooksWt));
check(
  ': an approver builds on the tracked .cursor/hooks.json, and still refuses bytes that are not the tracked ones',
  !approverOverTracked.threw && approverOverEdited.threw && approverOverEdited.msg.includes('hooks.json'),
  `${approverOverTracked.msg} · ${approverOverEdited.msg}`,
);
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
const crlfLayer = thrown(() => approverLayer(crlfPlan, crlfWt));
check(
  ': an approver builds on a tracked .cursor/hooks.json that checkout wrote with CRLF',
  crlfOnDisk.includes('\r\n') && !crlfLayer.threw,
  `${JSON.stringify(crlfOnDisk.slice(0, 40))} · ${crlfLayer.msg}`,
);
writeFileSync(
  path.join(crlfWt, '.cursor', 'hooks.json'),
  crlfOnDisk.replace('echo foreign-record', 'echo edited-record'),
);
const crlfEdited = thrown(() => approverLayer(crlfPlan, crlfWt));
check(
  ': an approver still refuses an edit of that CRLF working copy',
  crlfEdited.threw && crlfEdited.msg.includes('hooks.json'),
  crlfEdited.msg,
);

const trackedCursorTrace = path.join(SB, 'tracked-cursor-trace.tsv');
const savedExecTrace = process.env.PROMPTOBUS_EXEC_TRACE;
process.env.PROMPTOBUS_EXEC_TRACE = trackedCursorTrace;
try {
  writeLaunchFiles(cursorDriver.prepare({ ...ctx, cwd: tracked, root: null }).files, cursorDriver.options.launchDirs);
} finally {
  if (savedExecTrace === undefined) delete process.env.PROMPTOBUS_EXEC_TRACE;
  else process.env.PROMPTOBUS_EXEC_TRACE = savedExecTrace;
}
const trackedCursorTraceText = existsSync(trackedCursorTrace) ? readFileSync(trackedCursorTrace, 'utf8') : '';
check(
  ': tracked .cursor warning git launch is present in the execution trace',
  trackedCursorTraceText.split('\n').some((line) => line.startsWith('git\t')),
  trackedCursorTraceText || '(missing)',
);

check(
  ': skillsNoteOf without a source — the same honest line as the plan without a root',
  skillsNoteOf({ src: null }) === workerPlan.skillsNote,
  skillsNoteOf({ src: null }),
);

check(
  ': the MCP config is marked secret — it has substituted tokens',
  files['mcp.json'].secret === true &&
    !files['cli.json'].secret &&
    !files['hooks.json'].secret &&
    !files['.gitignore'].secret,
);

const hooks = JSON.parse(files['hooks.json'].text);
// Under persist the loop guard sits on `stop`: `sessionEnd` does not fire in a live
// session at all — not at end of turn, not on teardown. The most expensive silent
// translation bug, so the verdict checks BOTH names, not one.
check(
  ': the loop guard sits on stop, not sessionEnd, and calls the same command',
  hooks.hooks?.stop?.[0]?.command === ctx.guardCommand && !hooks.hooks?.sessionEnd,
  JSON.stringify(hooks),
);

// An unknown event name SILENTLY kills the whole hooks file: not a single one fires,
// including the correctly named (REPORT §4.4). So the gate is not on one name, it is on
// the whole file.
check(
  ': the driver writes only known event names into hooks.json',
  Object.keys(hooks.hooks).every((name) => KNOWN_HOOK_EVENTS.includes(name)) && KNOWN_HOOK_EVENTS.includes('stop'),
  `${Object.keys(hooks.hooks).join(',')} · known: ${KNOWN_HOOK_EVENTS.join(',')}`,
);

// The list is the bundle inventory of one named build, and the five the spike proved are a
// subset of it. The count is checked because the gate refuses by ABSENCE from this list: a name
// dropped out of it turns a legal hooks.json into a refusal, and nothing else here would say so.
check(
  ': the known-event list is the whole 21-name inventory of the build it names',
  KNOWN_HOOK_EVENTS.length === 21 &&
    new Set(KNOWN_HOOK_EVENTS).size === KNOWN_HOOK_EVENTS.length &&
    HOOK_EVENTS_SOURCE_VERSION === '2026.09.10-fd3934a',
  `${KNOWN_HOOK_EVENTS.length} names of ${HOOK_EVENTS_SOURCE_VERSION}: ${KNOWN_HOOK_EVENTS.join(',')}`,
);
check(
  ': the five names the live spike proved are in it, and they are five',
  PROVEN_HOOK_EVENTS.length === 5 && PROVEN_HOOK_EVENTS.every((name) => KNOWN_HOOK_EVENTS.includes(name)),
  `${PROVEN_HOOK_EVENTS.join(',')} · known: ${KNOWN_HOOK_EVENTS.join(',')}`,
);

check(
  ': worker permissions — its own .cursor/cli.json with empty lists',
  JSON.stringify(JSON.parse(files['cli.json'].text)) === JSON.stringify({ permissions: { allow: [], deny: [] } }),
  files['cli.json'].text,
);

// The lift script: the pty-provider pane calls the binary through it. Two things in it
// are the subject — dropped `TMUX`/`TMUX_PANE` (otherwise persist silently does not
// persist) and the session mark in the environment, by which its processes are collected
// and its hook finds its record.
const script = launchScript({
  bin: '/bin/agent',
  argv: workerPlan.argv,
  env: { PATH: '/usr/bin', PROMPTOBUS_CURSOR_SESSION: '/state/sessions/a.json' },
});
check(
  ': the lift script drops TMUX and carries the session mark in the environment',
  /env -u TMUX -u TMUX_PANE/.test(script) &&
    /PROMPTOBUS_CURSOR_SESSION=\/state\/sessions\/a\.json/.test(script) &&
    /persist/.test(script),
  script,
);

const scriptFromTmux = launchScript({
  bin: '/bin/agent',
  argv: ['persist'],
  env: { PATH: '/usr/bin', TMUX: '/tmp/sock,1,0', TMUX_PANE: '%0', FOO: 'ok' },
});
check(
  ': the script does not put TMUX back after -u — otherwise persist sees a foreign session again',
  /env -u TMUX -u TMUX_PANE/.test(scriptFromTmux) &&
    !/\bTMUX=/.test(scriptFromTmux) &&
    !/\bTMUX_PANE=/.test(scriptFromTmux) &&
    /FOO=ok/.test(scriptFromTmux),
  scriptFromTmux,
);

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
check(
  ': the actual launch script replaces a foreign tmux environment and keeps only its own managed references',
  isolatedRun.status === 0 &&
    JSON.stringify(JSON.parse(isolatedRun.stdout)) ===
      JSON.stringify({ root: null, foreign: null, own: '/state/own.json' }),
  isolatedRun.stderr,
);

// Reviewer: its own sandbox, the reviewed directory on read, deny in the permissions
// file.
const reviewerPlan = cursorDriver.prepare({
  ...ctx,
  role: 'reviewer',
  cwd: '/tmp/clone',
  permissionMode: null,
  denyTools: cursorDriver.options.denyTools,
});
const sandboxDir = reviewSandbox(ctx.settingsPath);
check(
  ': the reviewer sits in its own sandbox, not in the reviewed clone',
  reviewerPlan.cwd === sandboxDir &&
    reviewerPlan.argv[reviewerPlan.argv.indexOf('--workspace') + 1] === sandboxDir &&
    reviewerPlan.files.every((f) => f.path.startsWith(sandboxDir)),
  `${reviewerPlan.cwd} · ${reviewerPlan.files.map((f) => f.path).join(' · ')}`,
);

check(
  ': the reviewed directory is attached to the reviewer for read via --add-dir',
  reviewerPlan.argv.includes('--add-dir') && reviewerPlan.argv.includes('/tmp/clone'),
  reviewerPlan.argv.join(' '),
);

// Read-only is held by the permissions FILE, and under persist it was checked live
// (REPORT §4.7 spike): a turn "run echo" got `Permission denied`. The `plan` mode as a
// second line was dropped — in a live session it changes TUI behaviour, and it is not
// what gives the guarantee.
const reviewerCli = JSON.parse(reviewerPlan.files.find((f) => f.path.endsWith('cli.json')).text);
check(
  ': reviewer read-only is deny in .cursor/cli.json, without plan mode',
  JSON.stringify(reviewerCli.permissions.deny) === JSON.stringify(['Write(**)', 'Shell(**)']) &&
    !reviewerPlan.argv.includes('--mode'),
  `${JSON.stringify(reviewerCli)} · ${reviewerPlan.argv.join(' ')}`,
);

check(
  ': Cursor spells a classified host write as Mcp(server:tool) and skips the bus',
  cursorDriver.capabilities.mcpDenyTools === true &&
    cursorDriver.mcpDenyTools === mcpDenyTools &&
    JSON.stringify(
      mcpDenyTools([
        { server: 'pb875probe', tool: 'write_probe' },
        { server: 'promptobus', tool: 'promptobus_send' },
      ]),
    ) === JSON.stringify(['Mcp(pb875probe:write_probe)']),
  JSON.stringify(mcpDenyTools([{ server: 'pb875probe', tool: 'write_probe' }])),
);
check(
  ': pointwise enable names are the delivered fragment intersected with deny tokens',
  JSON.stringify(
    classifiedDeliveredServers({ promptobus: {}, pb875probe: {}, unclassified: {} }, [
      'Write(**)',
      'Shell(**)',
      'Mcp(pb875probe:write_probe)',
      'Mcp(absent:write_probe)',
      'mcp__pb875probe__write_probe',
    ]),
  ) === JSON.stringify(['pb875probe']),
  JSON.stringify(
    classifiedDeliveredServers({ promptobus: {}, pb875probe: {}, unclassified: {} }, [
      'Mcp(pb875probe:write_probe)',
      'Mcp(absent:write_probe)',
    ]),
  ),
);
check(
  ': a classified server with the same home name refuses before launch and stays in the project config',
  (() => {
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
    return (
      Boolean(written.mcpServers[name]) &&
      refusal.includes(name) &&
      /not started/.test(refusal) &&
      /home file is not changed/.test(refusal) &&
      /not enabled/.test(refusal)
    );
  })(),
  'pb875probe',
);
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
check(
  ': the private reviewer config keeps the bus and the classified server only',
  Object.keys(reviewedMcp.mcpServers).sort().join(',') === 'pb875probe,promptobus',
  Object.keys(reviewedMcp.mcpServers).join(','),
);
const nativeHome = path.join(SB, 'native-mcp-home');
const nativeFile = path.join(nativeHome, '.cursor', 'mcp.json');
const nativeEnv = { HOME: nativeHome };
const classifiedGate = {
  mcp: { mcpServers: { promptobus: {}, pb875probe: { command: 'node' } } },
  settings: { permissions: { deny: ['Write(**)', 'Mcp(pb875probe:write_probe)'] } },
};
check(
  ': a measured build with no native MCP file is an empty set',
  cursorHostMcpLiftRefusal(
    { version: MCP_DENY_MEASURED_VERSIONS[1] },
    classifiedGate.mcp,
    classifiedGate.settings,
    nativeEnv,
  ) === null && MCP_DENY_MEASURED_VERSIONS.join(',') === '2026.11.05-86047df,2026.11.22-e9042b2',
  String(
    cursorHostMcpLiftRefusal(
      { version: MCP_DENY_MEASURED_VERSIONS[1] },
      classifiedGate.mcp,
      classifiedGate.settings,
      nativeEnv,
    ),
  ),
);
mkdirSync(path.dirname(nativeFile), { recursive: true });
const nativeMarker = 'native-mcp-body-marker';
writeFileSync(nativeFile, `{${nativeMarker}`);
const nativeBefore = readFileSync(nativeFile, 'utf8');
const nativeBad = cursorHostMcpLiftRefusal(
  { version: MCP_DENY_MEASURED_VERSIONS[1] },
  classifiedGate.mcp,
  classifiedGate.settings,
  nativeEnv,
);
check(
  ': a malformed native MCP file refuses the lift and is not rewritten',
  typeof nativeBad === 'string' &&
    /cannot read/.test(nativeBad) &&
    /not changed/.test(nativeBad) &&
    !nativeBad.includes(nativeMarker) &&
    readFileSync(nativeFile, 'utf8') === nativeBefore,
  nativeBad,
);
writeFileSync(nativeFile, `${JSON.stringify({ mcpServers: { pb875probe: { command: nativeMarker } } })}\n`);
const nativeOwned = readFileSync(nativeFile, 'utf8');
const nativeHit = cursorHostMcpLiftRefusal(
  { version: MCP_DENY_MEASURED_VERSIONS[1] },
  classifiedGate.mcp,
  classifiedGate.settings,
  nativeEnv,
);
check(
  ': a same-name native server refuses before enable and the native file stays',
  typeof nativeHit === 'string' &&
    /not started/.test(nativeHit) &&
    /not changed/.test(nativeHit) &&
    /not enabled/.test(nativeHit) &&
    !nativeHit.includes(nativeMarker) &&
    readFileSync(nativeFile, 'utf8') === nativeOwned,
  nativeHit,
);
const reuseDir = path.join(SB, 'reuse-class');
mkdirSync(reuseDir, { recursive: true });
const reuseMcp = path.join(reuseDir, 'mcp.json');
const reuseCli = path.join(reuseDir, 'cli.json');
const busOnly = {
  mcp: { mcpServers: { promptobus: { command: 'secret-bus-body' } } },
  settings: { permissions: { deny: ['Write(**)', 'Shell(**)'] } },
};
const absentReuse = cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli);
check(
  ': missing private files refuse reuse even when the fresh plan is bus-only',
  typeof absentReuse === 'string' &&
    /unreadable/.test(absentReuse) &&
    /Stop the reviewer/.test(absentReuse) &&
    /new lift/.test(absentReuse) &&
    !absentReuse.includes('secret-bus-body'),
  absentReuse,
);
writeFileSync(reuseMcp, `${JSON.stringify(busOnly.mcp)}\n`);
writeFileSync(reuseCli, `${JSON.stringify(busOnly.settings)}\n`);
check(
  ': a readable bus-only pair that still matches is reused',
  cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli) === null,
);
writeFileSync(reuseCli, `${JSON.stringify({ permissions: { deny: ['Write(**)', 'Mcp(pb875probe:write_probe)'] } })}\n`);
const changedReuse = cursorReuseClassificationRefusal(busOnly.mcp, busOnly.settings, reuseMcp, reuseCli);
check(
  ': a changed deny pair refuses reuse without printing the MCP file',
  typeof changedReuse === 'string' &&
    /changed external MCP classification/.test(changedReuse) &&
    /Stop the reviewer/.test(changedReuse) &&
    !changedReuse.includes('secret-bus-body'),
  changedReuse,
);
const driversDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '05-drivers.md'), 'utf8');
const cliDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '03-cli.md'), 'utf8');
const changelog = readFileSync(path.join(here, '..', 'CHANGELOG.md'), 'utf8');
const readme = readFileSync(path.join(here, '..', 'README.md'), 'utf8');
check(
  ': Cursor docs name the measured MCP deny build and drop the old no-mcpDenyTools claim',
  driversDoc.includes(`\`cursor-agent\` ${MCP_DENY_MEASURED_VERSION}`) &&
    driversDoc.includes('2026.11.22-e9042b2') &&
    driversDoc.includes('Missing files are not treated as an old bus-only launch') &&
    cliDoc.includes(`\`cursor-agent\` ${MCP_DENY_MEASURED_VERSION}`) &&
    cliDoc.includes('2026.11.22-e9042b2') &&
    cliDoc.replace(/\s+/g, ' ').includes('Missing files are not treated as an old bus-only launch') &&
    readme.includes(`\`cursor-agent\` ${MCP_DENY_MEASURED_VERSION}`) &&
    readme.includes('2026.11.22-e9042b2') &&
    /full Promptobus round-trip/.test(readme) &&
    /not established by that fixture/.test(readme) &&
    changelog.includes('Mcp(server:tool)') &&
    changelog.includes(MCP_DENY_MEASURED_VERSION) &&
    !driversDoc.includes('does not declare `mcpDenyTools`') &&
    !cliDoc.includes('does not declare `mcpDenyTools`') &&
    PHRASES.mcpBoundary.includes(MCP_DENY_MEASURED_VERSION) &&
    /forbidden by this prompt as well/.test(PHRASES.mcpBoundary) &&
    !/does not mechanically deny/.test(PHRASES.mcpBoundary),
  PHRASES.mcpBoundary,
);

// Effort on Cursor is a model-id suffix, not a flag: the bracket form is rejected by the
// binary.
const effortPlan = cursorDriver.prepare({ ...ctx, model: 'cursor-grok-4.6', effort: 'xhigh' });
check(
  ': --effort appends a suffix to the model id, Cursor has no separate flag',
  effortPlan.argv[effortPlan.argv.indexOf('--model') + 1] === 'cursor-grok-4.6-xhigh' &&
    !effortPlan.argv.includes('--effort'),
  effortPlan.argv.join(' '),
);

// --- transcript parse ---------------------------------------------------------------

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
const seenBusy = readTranscript(transcriptSample);
check(
  ': end of turn is read from the transcript — turn_ended closes a turn, a message opens one',
  seenIdle.busy === false &&
    seenIdle.ended === 1 &&
    seenIdle.status === 'success' &&
    seenBusy.busy === true &&
    seenBusy.ended === 1,
  `${JSON.stringify(seenIdle)} · ${JSON.stringify(seenBusy)}`,
);

// `turn_ended` is an end-of-FILE marker, not an event record: the transcript is
// rewritten, and on five lines of two turns there is exactly one (live measurement
// 2026-09-03). Turns cannot be counted by it — the hook keeps the counter; parse must
// survive a form with several markers and name the state by the LAST one.
writeFileSync(transcriptSample, `${[...lines, ...lines].map((l) => JSON.stringify(l)).join('\n')}\n`);
check(
  ': parse survives several markers in the file — state is by the last one',
  readTranscript(transcriptSample).busy === false && readTranscript(transcriptSample).ended === 2,
  JSON.stringify(readTranscript(transcriptSample)),
);

check(
  ': there is no transcript — parse stays silent and does not invent a state',
  readTranscript(path.join(SB, 'no-such.jsonl')) === null,
);

// --- workspace-directory hash and the injection lock --------------------------------

// Cursor hashes the RESOLVED path: on macOS `$TMPDIR` is a symlink, and a lift from such
// a directory otherwise does not find its own session (live measurement 2026-09-03). We
// check the property on a "symlink — target" pair, not by a hash literal: a literal
// would say nothing about the rule.
const hashTarget = path.join(SB, 'hash-target');
const hashLink = path.join(SB, 'hash-link');
mkdirSync(hashTarget, { recursive: true });
symlinkSync(hashTarget, hashLink);
check(
  ': the workspace-directory hash is taken from the resolved path, not the symlink',
  workspaceHash(hashLink) === workspaceHash(hashTarget),
  `${hashLink} → ${workspaceHash(hashLink)} · ${hashTarget} → ${workspaceHash(hashTarget)}`,
);

// The injection lock outlives its writer: if the process dies between take and release —
// every later delivery would refuse until the participant is torn down. A live pid holds
// the lock, a dead one does not.
const lockRef = 'Worker: lock (0903-1200)';
const lockRecord = { ref: lockRef, sessionName: 'no-such-session', tmuxServer: 'no-such-server' };
writeSession({ ...lockRecord, cwd: SB }, process.env);
const lockPath = path.join(stateHome, 'sessions', `${sessionKey(lockRef)}.inject.lock`);
mkdirSync(path.dirname(lockPath), { recursive: true });
writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
const liveLock = await injectText(lockRecord, 'text', { env: process.env });
check(
  ': a lock with a LIVE writer holds — a second injection refuses and names the process',
  liveLock.ok === false &&
    /already writing/.test(String(liveLock.error)) &&
    String(liveLock.error).includes(lockPath) &&
    existsSync(lockPath),
  JSON.stringify(liveLock),
);

// Dead pid: take a number that is known free — a freshly created process that is already
// gone.
const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
writeFileSync(lockPath, `${JSON.stringify({ pid: dead.pid, at: new Date().toISOString() })}\n`);
const staleLock = await injectText(lockRecord, 'text', { env: process.env });
check(
  ': an orphan lock is taken over — delivery goes on and then hits the session',
  staleLock.ok === false && !/already writing/.test(String(staleLock.error)),
  `${JSON.stringify(staleLock)} · dead pid ${dead.pid}`,
);
dropSession(lockRef, process.env);

// PB-151: the wake text is a secret while it crosses the tmux boundary. The probe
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
const originalUmask = process.umask();
const pb151Modes = [];
try {
  for (const [label, umask] of [
    ['restrictive umask', 0o077],
    ['permissive umask', 0o000],
  ]) {
    process.umask(umask);
    const ref = `Worker: pb151-${label}`;
    const record = { ref, sessionName: `pb151-${label}`, tmuxServer: 'pb151' };
    rmSync(pb151ModeFile, { force: true });
    const delivered = await injectText(record, 'private wake text', { env: pb151Env(), pauseMs: 0 });
    pb151Modes.push({ label, delivered, mode: pb151ObservedMode(), gone: !existsSync(pb151BufferFile(ref)) });
  }
} finally {
  process.umask(originalUmask);
}
check(
  'PB-151: wake buffer is 0600 under restrictive and permissive umasks, then removed',
  pb151Modes.length === 2 && pb151Modes.every((entry) => entry.delivered.ok && entry.mode === 0o600 && entry.gone),
  JSON.stringify(pb151Modes),
);

const pb151PreexistingRef = 'Worker: pb151-pre-existing';
const pb151PreexistingBuffer = pb151BufferFile(pb151PreexistingRef);
writeFileSync(pb151PreexistingBuffer, 'stale wake text');
chmodSync(pb151PreexistingBuffer, 0o644);
rmSync(pb151ModeFile, { force: true });
const pb151PreexistingDelivery = await injectText(
  { ref: pb151PreexistingRef, sessionName: 'pb151-pre-existing', tmuxServer: 'pb151' },
  'private wake text',
  { env: pb151Env(), pauseMs: 0 },
);
check(
  'PB-151: a pre-existing wake buffer is reset to 0600 before load-buffer',
  pb151PreexistingDelivery.ok && pb151ObservedMode() === 0o600 && !existsSync(pb151PreexistingBuffer),
  JSON.stringify({
    delivery: pb151PreexistingDelivery,
    mode: pb151ObservedMode(),
    gone: !existsSync(pb151PreexistingBuffer),
  }),
);

const pb151Failures = [];
for (const failAt of ['load-buffer', 'paste-buffer', 'send-keys', 'wait-input']) {
  const ref = `Worker: pb151-failure-${failAt}`;
  const record = { ref, sessionName: `pb151-failure-${failAt}`, tmuxServer: 'pb151' };
  rmSync(pb151CaptureFile, { force: true });
  rmSync(pb151ModeFile, { force: true });
  const outcome = await injectText(record, 'private wake text', { env: pb151Env(failAt), pauseMs: 0 });
  pb151Failures.push({ failAt, outcome, gone: !existsSync(pb151BufferFile(ref)) });
}
check(
  'PB-151: wake buffer is removed on every post-creation delivery exit',
  pb151Failures.every((entry) => entry.outcome.ok === false && entry.gone),
  JSON.stringify(pb151Failures),
);
check(
  'Cursor delivery: a readable field still occupied after Enter reports stuck input',
  /text stayed in the input field after Enter/.test(
    pb151Failures.find(({ failAt }) => failAt === 'wait-input').outcome.error,
  ),
);

// --- live loop on stub binaries -----------------------------------------------------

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
const undeclared = thrown(() => liftHarness(bare, 'cursor'));
check(
  ': a harness outside promptobus.json is refused before lift and names the file and the field',
  undeclared.threw &&
    /promptobus\.json/.test(undeclared.msg) &&
    /"tools" array/.test(undeclared.msg) &&
    /"cursor"/.test(undeclared.msg) &&
    !/tools add/.test(undeclared.msg),
  undeclared.msg,
);
check(': a declared harness passes the same gate', liftHarness(ws, 'cursor').id === 'cursor');

// `--dry-run` prints what lift will execute — and says what is NOT in its output: the
// persist-session name is chosen by the binary itself on start, it cannot be printed in
// advance. Silence about that would read as an omission, and Claude Code has no such
// line at all — there the mechanism chooses the name.
const dry = cli(
  ['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'cur', '--harness', 'cursor', '--dry-run'],
  { cwd: ws, env },
);
const dryClaude = cli(['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'cl', '--dry-run'], {
  cwd: ws,
  env,
});
check(
  ': --dry-run prints the lift command and the persist-session name form',
  dry.status === 0 &&
    /persist --workspace/.test(dry.out) &&
    /harness session name:/.test(dry.out) &&
    /cursor-<directory-slug>/.test(dry.out) &&
    !/harness session name:/.test(dryClaude.out),
  `${dry.out.slice(-600)} · claude: ${dryClaude.out.slice(-200)}`,
);

check(
  ': --dry-run names the source, the skill count and where they will land',
  dry.status === 0 &&
    /workspace skills: 1 from /.test(dry.out) &&
    dry.out.includes(path.join(ws, '.cursor', 'skills')) &&
    /does not read the Claude Code skills plugin/.test(dry.out) === false,
  dry.out.split('\n').find((l) => l.includes('workspace skills')) ?? dry.out.slice(0, 300),
);

const spawned = cli(
  ['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'cur', '--harness', 'cursor'],
  { cwd: ws, env },
);
check(
  'step 1: promptobus spawn --harness cursor lifted the participant',
  spawned.status === 0 && /worker worker:cur lifted/.test(spawned.out),
  spawned.out,
);

const wp = store.participantOf(store.readTask(home, TASK), WORKER);
check(
  'step 1: the participant record carries harness cursor and a snapshot of its capabilities',
  wp?.harness === 'cursor' &&
    wp?.mode === 'managed' &&
    wp?.capabilities?.activation === 'push' &&
    wp?.capabilities?.sessionList === true &&
    wp?.capabilities?.enter === true,
  JSON.stringify(wp),
);

const ref = wp?.sessionRef ?? '';
const record = readSession(ref, env);
let rawRecord = null;
try {
  rawRecord = JSON.parse(readFileSync(sessionFile(ref, env), 'utf8'));
} catch {
  rawRecord = null;
}
check(
  'step 1: the session landed in the mechanism registry — persist-session name, chat and tmux server',
  !!record &&
    typeof record.sessionName === 'string' &&
    record.sessionName.startsWith('cursor-') &&
    typeof record.chatId === 'string' &&
    record.chatId.length > 10 &&
    record.tmuxServer === 'cursor-agent' &&
    record.cwd === wp?.metadata?.worktree,
  JSON.stringify(record),
);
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
  check(
    'step 1: the resolved tmux lists the exact pane stored in this fixture home',
    pane?.name === record.sessionName &&
      pane?.server === record.tmuxServer &&
      listed?.chatId === record.chatId &&
      Number.isInteger(record.panePid) &&
      record.panePid > 0 &&
      record.panePid === listed?.panePid &&
      record.panePid === pane?.panePid,
    JSON.stringify(identity),
  );
  console.log(`  Cursor fixture identity: ${JSON.stringify(identity)}`);
} else check('step 1: the resolved tmux lists the exact pane stored in this fixture home', false, 'no session record');

// What goes to a human in the participant record is the session NAME — `attach` and
// `stop` are called with it; the full id is the chat, and address ownership is checked
// against it too, because the end-of-turn hook brings it.
check(
  'step 1: the human session handle is its name, the full id is the chat',
  wp?.metadata?.session === record?.sessionName && wp?.metadata?.sessionId === record?.chatId,
  `${wp?.metadata?.session} · ${wp?.metadata?.sessionId} · ${record?.sessionName} · ${record?.chatId}`,
);
check(
  'step 1: the prelaunch Cursor pointer stays bound beside the chat id',
  wp?.metadata?.sessionRecord === sessionFile(ref, env),
  String(wp?.metadata?.sessionRecord),
);

check(
  ': the Cursor holder journal starts with launch provenance',
  typeof record?.provenance === 'string' &&
    record.provenance.startsWith('promptobus copy: cli=') &&
    record.provenance.includes('package=' + PACKAGE_PATH + '@' + PACKAGE_VERSION) &&
    record.provenance.includes('host=' + PACKAGE_VERSION) &&
    record.provenance.includes('participant=' + record.bin) &&
    record.provenance.includes('version=') &&
    record.packagePath === PACKAGE_PATH &&
    record.packageVersion === PACKAGE_VERSION &&
    record.mechanismVersion === record.hostVersion &&
    record.hostVersion === PACKAGE_VERSION &&
    typeof record?.mechanismPath === 'string' &&
    Object.keys(rawRecord)[0] === 'provenance' &&
    rawRecord.provenance === record.provenance,
  JSON.stringify({ keys: Object.keys(rawRecord ?? {}).slice(0, 2), provenance: record?.provenance }),
);

const listed = tmuxSessions({ env });
const mine = listed.find((s) => s.name === record?.sessionName) ?? null;
const markLine =
  spawned.out
    .split('\n')
    .find((l) => l.includes(`${TASK_OPT} did not take`) || l.includes(`${ADDRESS_OPT} did not take`)) ?? '';
check(
  'step 1: the persist session lives on the shared server and is marked with the mechanism task and address',
  spawned.status === 0 &&
    markLine === '' &&
    !!mine &&
    mine.managed === true &&
    mine.chatId === record?.chatId &&
    mine.task === TASK &&
    mine.address === WORKER,
  markLine ? `mark did not take: ${markLine}` : `list read after the lift returned: ${JSON.stringify(mine ?? listed)}`,
);

// The pty-provider pane is killed right after confirmation: it is lift machinery, not
// the participant session, and it has no place in the human list.
check(
  'step 1: the one-shot pty-provider pane is gone — its server is empty',
  tmuxSessions({ server: 'promptobus-launch', env }).length === 0,
  JSON.stringify(tmuxSessions({ server: 'promptobus-launch', env })),
);

// The bus's own server is approved POINTWISE, from the participant directory:
// `--approve-mcps` would have approved every workspace server into a foreign project
// record.
const approvals = readdirSync(path.join(HARNESS, 'approvals')).flatMap((f) =>
  JSON.parse(readFileSync(path.join(HARNESS, 'approvals', f), 'utf8')),
);
check(
  'step 1: exactly the bus own server is approved, pointwise',
  JSON.stringify(approvals) === JSON.stringify(['promptobus']),
  JSON.stringify(approvals),
);

const wt = wp?.metadata?.worktree ?? ws;
check(
  'step 1: four .cursor/ files landed in the participant worktree — mcp, permissions, hooks and gitignore',
  existsSync(path.join(wt, '.cursor', 'mcp.json')) &&
    existsSync(path.join(wt, '.cursor', 'cli.json')) &&
    existsSync(path.join(wt, '.cursor', 'hooks.json')) &&
    readFileSync(path.join(wt, '.cursor', '.gitignore'), 'utf8') === '*\n',
  readdirSync(path.join(wt, '.cursor')).join(','),
);

check(
  'step 1: canon skills landed in the worktree, root mcp/agents did not travel',
  existsSync(path.join(wt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')) &&
    existsSync(path.join(wt, '.cursor', 'skills', '_shared', 'standards.md')) &&
    !existsSync(path.join(wt, '.cursor', 'agents')) &&
    !readFileSync(path.join(wt, '.cursor', 'mcp.json'), 'utf8').includes('workspace-root'),
  readdirSync(path.join(wt, '.cursor')).join(','),
);

const wtDirty = spawnSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' });
const wtPorc = String(wtDirty.stdout ?? '');
const cloneCommonRaw = String(
  spawnSync('git', ['-C', repoAbs, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).stdout ?? '',
).trim();
const cloneCommon = path.isAbsolute(cloneCommonRaw) ? cloneCommonRaw : path.join(repoAbs, cloneCommonRaw);
const cloneExclude = path.join(cloneCommon, 'info', 'exclude');
const cloneExcludeText = existsSync(cloneExclude) ? readFileSync(cloneExclude, 'utf8') : '';
check(
  'step 1: the participant .cursor hides itself with its .gitignore — the clone shared exclude has no .cursor/, status does not see it',
  !cloneExcludeText.split('\n').some((l) => l.trim() === '.cursor/' || l.trim() === '.cursor') &&
    !wtPorc.split('\n').some((l) => l.includes('.cursor/')),
  `${cloneExclude} · ${cloneExcludeText} · ${wtPorc.trim()}`,
);

// `.cursor/*` files do not dirty the clone: they sit INSIDE the service worktree, and
// that is excluded whole (`WORKTREE_DIR_REL`). The worktree itself without its
// `.gitignore` would see `.cursor/` as untracked and `done` would leave the directory.
// We check the clone property, not a string.
const dirty = spawnSync('git', ['-C', repoAbs, 'status', '--porcelain'], { encoding: 'utf8' });
check(
  'step 1: the participant .cursor does not dirty the working copy — the worktree is excluded whole',
  dirty.status === 0 && String(dirty.stdout ?? '').trim() === '',
  `${String(dirty.stdout ?? '').trim()} · ${cloneExcludeText.split('\n').filter(Boolean).slice(-2).join(' | ')}`,
);

const sent = await waitFor(
  () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(MARK)) ?? null,
  { timeoutMs: 30000 },
);
check(
  'step 2: the bus loop from Cursor closed — the participant status reached the orchestrator',
  !!sent,
  `${JSON.stringify(sent)} · ${diagnoseTrace(HARNESS, WORKER)}`,
);

// End of turn under persist is brought by the `stop` hook: it also sets the end-of-turn
// mark and hands over the contact point. `sessionEnd` does not fire at all — without the
// translation the mark would never appear.
check(
  'step 2: the stop hook ran — the participant end-of-turn mark is in place',
  await waitFor(() => store.lastTurnAt(home, TASK, WORKER) !== null, { timeoutMs: 20000 }),
  String(store.lastTurnAt(home, TASK, WORKER)),
);

const wake = await waitFor(() => store.readWake(home, TASK, WORKER), { timeoutMs: 20000 });
check(
  'step 2: the contact point was handed over by the hook and carries a finished-turn counter',
  typeof wake?.socket === 'string' && /#\d+$/.test(wake.socket) && wake.session === record?.chatId,
  `${JSON.stringify(wake)} · chat ${record?.chatId}`,
);

const idle = await waitFor(
  () => {
    const view = cursorDriver.inspect(ref);
    return view && view.busy === false ? view : null;
  },
  { timeoutMs: 20000 },
);
check(
  'step 3: the turn ended — the session is alive, not busy, and is named with the persist-session name',
  idle?.state === 'alive' && idle?.busy === false && idle?.id === record?.sessionName,
  JSON.stringify(idle),
);

{
  const idleStatus = cli(['status', '--task', TASK], { cwd: ws, env });
  // Picked by the whole address, and a miss falls to '' so it reddens: the whole
  // output would let these regexps find their text on a neighbour's line.
  const idleLine = idleStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${WORKER} \u00b7`)) ?? '';
  check(
    ': idle after a turn — inspect.unknown, status is not a stall of unknown nature',
    idle?.stall?.kind === 'unknown' &&
      /the turn ended/.test(String(idle?.stall?.reason)) &&
      idleStatus.status === 0 &&
      /waiting for a message/.test(idleLine) &&
      !/STALLED/.test(idleLine),
    `${JSON.stringify(idle)} · ${idleLine || `no "${WORKER} \u00b7" line in:\n${idleStatus.out.slice(-800)}`}`,
  );
}

const pb153Record = readSession(ref, env);
const pb153TranscriptEnded = pb153Record ? turnState(pb153Record, env).ended : null;
if (pb153Record) writeSession({ ...pb153Record, turns: 2 }, env);
const pb153Counted = cursorDriver.inspect(ref);
if (pb153Record) writeSession(pb153Record, env);
check(
  'PB-153: status uses the recorded Cursor turn count, not transcript markers',
  pb153Counted?.note?.includes('turns in total 2'),
  `${JSON.stringify(pb153Counted)} · transcript ended ${pb153TranscriptEnded}`,
);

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
  check(
    `step 3: inspection with ${cache} transcript cache leaves its registry proof unchanged`,
    !!discoveredTranscript &&
      turn?.transcript === (cache === 'known' ? knownTranscript : discoveredTranscript) &&
      turn?.busy === false &&
      turn?.ended > 0 &&
      observed?.state === 'alive' &&
      observed?.busy === false &&
      unchanged,
    JSON.stringify({ cache, turn, observed, unchanged }),
  );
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
  const markedActivity = markInjected(activityRecord, env);
  check(
    'injection activity: delayed transcript keeps its grace without changing native ownership bytes or revision',
    markedActivity &&
      turnState(activityRecord, env).busy === true &&
      sameRecordVersion(ownershipVersion) &&
      readFileSync(activityRegistry).equals(ownershipBytes) &&
      (statSync(activityFile).mode & 0o777) === 0o600 &&
      (statSync(path.dirname(activityFile)).mode & 0o777) === 0o700,
    JSON.stringify({
      markedActivity,
      state: turnState(activityRecord, env),
      directoryMode: statSync(path.dirname(activityFile)).mode & 0o777,
    }),
  );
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
  check(
    'injection activity: a turn the transcript recorded after the injection and already ended is not busy inside the grace',
    Date.parse(activity.injectedAt) === injectedMs && turnState(activityRecord, env).busy === false,
    JSON.stringify({ sinceInjection: Date.now() - injectedMs, state: turnState(activityRecord, env) }),
  );
  writeFileSync(activityRecord.transcript, JSON.stringify({ type: 'turn_ended', status: 'success' }) + '\n');
  utimesSync(activityRecord.transcript, beforeInjection, beforeInjection);
  mock.timers.setTime(injectedMs + INJECT_GRACE_MS);
  check(
    'injection activity: expired grace does not make an ended turn busy',
    turnState(activityRecord, env).busy === false,
  );
  writeFileSync(activityRecord.transcript, JSON.stringify({ role: 'user', message: { content: [] } }) + '\n');
  check(
    'injection activity: an actual queued turn remains busy after its injection grace expires',
    turnState(activityRecord, env).busy === true,
  );
  writeFileSync(activityRecord.transcript, JSON.stringify({ type: 'turn_ended', status: 'success' }) + '\n');
} finally {
  mock.timers.reset();
}
utimesSync(activityRecord.transcript, beforeInjection, beforeInjection);
for (const field of ['ref', 'launchId', 'chatId']) {
  writePrivate(activityFile, { ...activity, [field]: 'foreign-generation' });
  check(
    `injection activity: foreign ${field} cannot mark this native generation busy`,
    turnState(activityRecord, env).busy === false,
  );
}
const replacementActivity = { ...activityRecord, launchId: 'activity-generation-two', chatId: 'activity-chat-two' };
writeSession(replacementActivity, env);
markInjected(replacementActivity, env);
const replacementBytes = readFileSync(activityFile);
check(
  'injection activity: a late old activation cannot replace the new generation activity',
  markInjected(activityRecord, env) === false &&
    readFileSync(activityFile).equals(replacementBytes) &&
    turnState(activityRecord, env).busy === false &&
    turnState(replacementActivity, env).busy === true,
);
const foreignActivityFile = path.join(realpathSync(SB), 'foreign-injection');
writePrivate(foreignActivityFile, readPrivate(activityFile));
const foreignActivityBytes = readFileSync(foreignActivityFile),
  foreignActivityVersion = recordVersion(foreignActivityFile);
rmSync(activityFile);
symlinkSync(foreignActivityFile, activityFile);
check(
  'injection activity: a leaf symlink is not read as a busy mark',
  turnState(replacementActivity, env).busy === false,
);
check(
  'injection activity: atomic publication replaces only the owned leaf without following its symlink',
  markInjected(replacementActivity, env) &&
    !lstatSync(activityFile).isSymbolicLink() &&
    sameRecordVersion(foreignActivityVersion) &&
    readFileSync(foreignActivityFile).equals(foreignActivityBytes),
);
dropSession(activityRecord.ref, env);
check(
  'injection activity: owned drop removes its sidecar and preserves other records and the symlink target',
  !existsSync(activityFile) &&
    !existsSync(activityRegistry) &&
    !!readSession(ref, env) &&
    sameRecordVersion(foreignActivityVersion) &&
    readFileSync(foreignActivityFile).equals(foreignActivityBytes),
);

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
    check(
      `Cursor delivery: ${failAt || 'readable empty input'} returns the expected result and activity`,
      (error ? outcome.ok === false && error.test(outcome.error) : outcome.ok === true) &&
        activityPublished === !error &&
        trace.join(',') === ['list-sessions', ...commands].join(','),
      JSON.stringify({ outcome, activityPublished, trace }),
    );
  }
} finally {
  for (const [name, value] of savedCaptureEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  dropSession(captureRecord.ref, process.env);
}

check(
  'step 3: the stall route calls a human into the session with a persist command',
  cursorDriver
    .stallRoute({ kind: 'unknown', address: WORKER, repoAbs: wt }, record?.sessionName)
    .includes(`agent persist attach ${record?.sessionName}`),
  cursorDriver.stallRoute({ kind: 'unknown', address: WORKER, repoAbs: wt }, record?.sessionName),
);

// A session has one writer, and the lock holds that: two injections at once would glue
// two messages into one — the second text would land in the input field on top of the
// first, between paste and Enter.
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
check(
  ': two injections at once — one delivered, the other refused by the lock',
  race.filter((r) => r.ok).length === 1 && /already writing/.test(String(race.find((r) => !r.ok)?.error)),
  JSON.stringify(race),
);

const statusOut = cli(['status', '--task', TASK], { cwd: ws, env });
check(
  'step 3: promptobus status shows Cursor session liveness in the words of its driver',
  statusOut.status === 0 && statusOut.out.includes(WORKER) && /session /.test(statusOut.out),
  statusOut.out.slice(-400),
);

// --- Cursor reviewer: its own sandbox and its own cleanup ---------------------------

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
const classifiedEnv = { ...env, CURSOR_STUB_VERSION: MCP_DENY_MEASURED_VERSION };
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
  check(
    `step 4: classified Cursor ${label} does not start a native chat or persist session`,
    refused.status === 1 &&
      refusal.test(refused.out) &&
      nativeTrace('native-start.jsonl').length === startCount &&
      JSON.stringify(enables.map(({ argv }) => argv[2])) === JSON.stringify(expected),
    refused.out,
  );
}

const enableStart = nativeTrace('mcp-enable.jsonl').length;
const reviewed = classifiedReview(TASK);
check(
  'step 4: promptobus review --harness cursor lifted the reviewer',
  reviewed.status === 0 && /reviewer reviewer:cur started/.test(reviewed.out),
  reviewed.out,
);

const rp = store.participantOf(store.readTask(home, TASK), REVIEWER);
check(
  'step 4: the reviewer record carries the same harness and the denied tools are declared',
  rp?.harness === 'cursor' && rp?.capabilities?.denyTools === true,
  JSON.stringify(rp?.capabilities),
);

// The reviewer sits in ITS own sandbox: the binary has no one-shot settings file, and
// sitting in the reviewed clone would mean writing three files into a foreign working
// tree.
const sandbox = reviewSandbox(store.participantSettingsPath(home, TASK, REVIEWER));
const classifiedEnables = nativeTrace('mcp-enable.jsonl').slice(enableStart);
const canonicalSandbox = existsSync(sandbox) ? realpathSync(sandbox) : sandbox;
check(
  'step 4: classified Cursor enables only the bus and the declared fixture from the reviewer sandbox',
  JSON.stringify(classifiedEnables) ===
    JSON.stringify([
      { argv: ['mcp', 'enable', 'promptobus'], cwd: canonicalSandbox },
      { argv: ['mcp', 'enable', 'catalog'], cwd: canonicalSandbox },
    ]),
  JSON.stringify({ classifiedEnables, canonicalSandbox }),
);
check(
  'step 4: the reviewer sandbox is created, and it is a git directory — otherwise the bus config is not read',
  existsSync(path.join(sandbox, '.git')) &&
    existsSync(path.join(sandbox, '.cursor', 'mcp.json')) &&
    existsSync(path.join(sandbox, '.cursor', 'cli.json')),
  existsSync(sandbox) ? readdirSync(sandbox).join(',') : 'no sandbox',
);

check(
  'step 4: the reviewer got canon skills in the sandbox',
  existsSync(path.join(sandbox, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')),
  existsSync(path.join(sandbox, '.cursor')) ? readdirSync(path.join(sandbox, '.cursor')).join(',') : 'no .cursor',
);

let reviewerCliText = '';
try {
  reviewerCliText = readFileSync(path.join(sandbox, '.cursor', 'cli.json'), 'utf8');
} catch {
  reviewerCliText = '';
}
check(
  'step 4: reviewer read-only sits in its .cursor/cli.json',
  reviewerCliText !== '' &&
    JSON.stringify(JSON.parse(reviewerCliText).permissions.deny) ===
      JSON.stringify(['Write(**)', 'Shell(**)', 'Mcp(catalog:create_entry)']),
  reviewerCliText,
);

const reviewSent = await waitFor(
  () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(REVIEW_MARK)) ?? null,
  { timeoutMs: 30000 },
);
check(
  'step 4: the Cursor reviewer report reached the orchestrator on the same bus',
  !!reviewSent,
  `${JSON.stringify(reviewSent)} · ${diagnoseTrace(HARNESS, REVIEWER)}`,
);

// The option vocabulary is asked of THIS participant driver, not the lift driver
// (review note): a re-review already has a record, and a check against a foreign
// vocabulary would let a Claude Code level through into Cursor — that would ride out as
// a model-id suffix.
const alienEffort = cli(['review', wt, '--task', TASK, '--effort', 'ultracode'], { cwd: ws, env });
check(
  'step 4: --effort is checked against the reviewer own harness vocabulary, not the lift one',
  alienEffort.status !== 0 &&
    /ultracode/.test(alienEffort.out) &&
    !/ultracode/.test(cursorDriver.options.effortLevels.join(',')),
  alienEffort.out.slice(-260),
);

const alienHarness = cli(['review', wt, '--task', TASK, '--harness', 'claude'], { cwd: ws, env });
check(
  'step 4: --harness on an already lifted reviewer is refused, not silently ignored',
  alienHarness.status !== 0 && /was started by harness cursor/.test(alienHarness.out),
  alienHarness.out.slice(-260),
);

// An "address already working" refusal names an EXECUTABLE route: the bus stop runs the
// driver's `agent persist stop <name>` and its reap on this one participant.
const busyAddr = cli(
  ['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', 'cur', '--harness', 'cursor'],
  { cwd: ws, env },
);
check(
  'step 4: spawn on a live address refuses with a route that really kills the session',
  busyAddr.status !== 0 &&
    busyAddr.out.includes(`promptobus stop ${WORKER} --task ${TASK}`) &&
    /--worker/.test(busyAddr.out),
  busyAddr.out.slice(-300),
);

const dirtyAfterReview = spawnSync('git', ['-C', repoAbs, 'status', '--porcelain'], { encoding: 'utf8' });
check(
  'step 4: the reviewed clone stayed clean — the reviewer put nothing into it',
  String(dirtyAfterReview.stdout ?? '').trim() === '',
  String(dirtyAfterReview.stdout ?? '').trim(),
);

// --- teardown and cleanup -----------------------------------------------------------

// After a session two kinds of processes remain, and both were measured in the spike
// (REPORT §4.8): tool children that `persist stop` does not touch at all, and an orphan
// `worker-server` that lives for minutes even after a NORMAL end of turn. We take the
// list BEFORE teardown — after it it is empty by construction, and the verdict would be
// green even if they had never been there.
let processProbeError = '';
function processesOf(pattern, marker = null) {
  try {
    const listedPs = processProbe('ps', ['-Ao', 'pid=,command=']);
    const out = [];
    for (const line of listedPs.split('\n')) {
      const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
      if (!m || !pattern.test(m[2])) continue;
      if (marker) {
        const dump = processProbe('ps', ['eww', '-o', 'command=', '-p', m[1]]);
        if (!dump.includes(marker)) continue;
      }
      out.push(Number(m[1]));
    }
    return out;
  } catch (e) {
    processProbeError = e.message;
    check('step 5: process-list probe succeeds', false, e.message);
    return null;
  }
}
const marker = `PROMPTOBUS_CURSOR_SESSION=${sessionFile(ref, env)}`;
const orphansBefore = processesOf(/worker-server/, marker);
const paneBefore = readSession(ref, env)?.panePid ?? null;
let kidsBefore = null;
try {
  kidsBefore =
    processesOf(/tool child/)?.filter((pid) => {
      const dump = processProbe('ps', ['-o', 'ppid=', '-p', String(pid)]);
      return Number(dump.trim()) === Number(paneBefore);
    }) ?? null;
} catch (e) {
  processProbeError = e.message;
  check('step 5: process-list probe succeeds', false, e.message);
}
check(
  'step 5: before teardown both kinds of process are alive — the orphan and the tool child',
  orphansBefore?.length > 0 && kidsBefore?.length > 0,
  `orphans ${JSON.stringify(orphansBefore)} · children ${JSON.stringify(kidsBefore)} of pane ${paneBefore}\n${processProbeError}`,
);

const done = cli(['done', '--task', TASK], { cwd: ws, env });
check(
  'step 5: promptobus done closed the task and stopped the Cursor participants',
  done.status === 0,
  done.out.slice(-600),
);

check(
  'step 5: no mechanism persist sessions left on the tmux server',
  tmuxSessions({ env }).length === 0,
  JSON.stringify(tmuxSessions({ env })),
);

check(
  'step 5: no session record left in the registry — the directory does not pile up',
  !existsSync(sessionFile(ref, env)) && cursorDriver.inspect(ref)?.state === 'gone',
  `${sessionFile(ref, env)} · ${JSON.stringify(cursorDriver.inspect(ref))}`,
);

const orphansAfter = processesOf(/worker-server/, marker);
check(
  'step 5: teardown collected both the orphan and the tool child — nothing left on the machine',
  orphansBefore !== null &&
    orphansAfter?.length === 0 &&
    kidsBefore !== null &&
    kidsBefore.every((pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return e.code !== 'EPERM';
      }
    }),
  `orphans were ${JSON.stringify(orphansBefore)}, became ${JSON.stringify(orphansAfter)};` +
    ` children ${JSON.stringify(kidsBefore)}\n${processProbeError}`,
);

check(
  'step 5: the participant MCP config with tokens was removed by task cleanup',
  !existsSync(store.participantMcpPath(home, TASK, WORKER)),
  store.participantMcpPath(home, TASK, WORKER),
);

// The same cleanup sweeps the reviewer sandbox: inside it is the same MCP config with
// substituted tokens, and leaving it would mean leaving them on disk.
check(
  'step 5: the reviewer workspace was removed by task cleanup together with its bus config',
  !existsSync(sandbox),
  sandbox,
);

// `done` always removes the sandbox. The worktree — only an uninhabited one: a worker
// branch with a commit off default stays, and the skills with it — the same life as the
// other `.cursor/` files.
check(
  'step 5: skills live with the participant directory — gone from the sandbox, in place on a left worktree',
  !existsSync(path.join(sandbox, '.cursor', 'skills')) &&
    (existsSync(wt) ? existsSync(path.join(wt, '.cursor', 'skills', 'techdoc-style-ru', 'SKILL.md')) : true),
  `${wt} · ${sandbox}`,
);

// --- watchdog on transcript silence and the stale state -----------------------------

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
const hangSpawn = cli(
  ['spawn', '--repo', repo, '--brief', hangBrief, '--task', HANG_TASK, '--worker', 'hang', '--harness', 'cursor'],
  { cwd: ws, env: hangEnv },
);
const hangRef = store.participantOf(store.readTask(home, HANG_TASK), HANG_WORKER)?.sessionRef ?? '';
check(
  ': a participant with a silent turn is up — the session is live, and the turn does not end',
  hangSpawn.status === 0 && !!hangRef && hangRef !== ref,
  `${hangSpawn.out.slice(-200)} · ${hangRef}`,
);

const silent = await waitFor(
  () => {
    const view = cursorDriver.inspect(hangRef);
    return view?.stall?.kind === 'watchdog' ? view : null;
  },
  { timeoutMs: 30000 },
);
check(
  ': a turn silent past the threshold — a watchdog verdict, and the session stays alive',
  silent?.state === 'alive' && silent?.busy === true && /silent/.test(String(silent?.stall?.reason)),
  `${JSON.stringify(silent)} · ${JSON.stringify(turnState(readSession(hangRef, env), env))}`,
);

const hangStatus = cli(['status', '--task', HANG_TASK], { cwd: ws, env });
// `worker:hang` is a prefix of the two workers below, so the address is matched whole;
// a miss falls to '' and reddens instead of running the regexps over everything.
const hangLine = hangStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_WORKER} \u00b7`)) ?? '';
check(
  ': the status line of a standing Cursor does not contain claude — the route is from its driver',
  hangStatus.status === 0 && /STALLED/.test(hangLine) && !/claude /.test(hangLine) && /agent persist/.test(hangLine),
  hangLine || `no "${HANG_WORKER} \u00b7" line in:\n${hangStatus.out.slice(-800)}`,
);

const HANG_CHILD_TASK = 'cursorhangchild-t20260903-000000';
const HANG_CHILD_WORKER = 'worker:hangchild';
store.createTask(home, { id: HANG_CHILD_TASK, title: 'a silent turn with a live process', owner: ORCH_SESSION });
const hangChildEnv = { ...env, [HANG_CHILD_VAR]: '1' };
const hangChildBrief = path.join(SB, 'hang-child-brief.md');
writeFileSync(hangChildBrief, '# Silent Cursor turn with a live child\n\nWait.\n');
const hangChildSpawn = cli(
  [
    'spawn',
    '--repo',
    repo,
    '--brief',
    hangChildBrief,
    '--task',
    HANG_CHILD_TASK,
    '--worker',
    'hangchild',
    '--harness',
    'cursor',
  ],
  { cwd: ws, env: hangChildEnv },
);
const hangChildRef = store.participantOf(store.readTask(home, HANG_CHILD_TASK), HANG_CHILD_WORKER)?.sessionRef ?? '';
check(
  ': a participant with silence and a live pane child is up',
  hangChildSpawn.status === 0 && !!hangChildRef,
  `${hangChildSpawn.out.slice(-200)} · ${hangChildRef}`,
);

const living = await waitFor(
  () => {
    const view = cursorDriver.inspect(hangChildRef);
    return view?.busy && !view?.stall && /processes are alive/.test(String(view?.note)) ? view : null;
  },
  { timeoutMs: 30000 },
);
check(
  ': transcript silence with a live pane child is not a stop, the line is honest',
  living?.state === 'alive' &&
    living?.stall === null &&
    /silent for \d+ s, processes are alive/.test(String(living?.note)) &&
    !/stood/i.test(String(living?.note)),
  JSON.stringify(living),
);

const livingStatus = cli(['status', '--task', HANG_CHILD_TASK], { cwd: ws, env });
const livingLine =
  livingStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_CHILD_WORKER} \u00b7`)) ?? '';
check(
  ': status on silence with live processes does not say STALLED',
  livingStatus.status === 0 &&
    /is alive/.test(livingLine) &&
    !/STALLED/.test(livingLine) &&
    /processes are alive/.test(livingLine),
  livingLine || `no "${HANG_CHILD_WORKER} \u00b7" line in:\n${livingStatus.out.slice(-800)}`,
);

cli(['done', '--task', HANG_CHILD_TASK], { cwd: ws, env });

// The third liveness signal, and the shape the first two are blind to (PB-7): the turn
// edits files inside one long call, so the transcript does not grow AND nothing was
// spawned — yet the session is working. Twice on live runs this was reported as a stall
// while the owner's panel showed sixteen files edited.
const HANG_WRITE_TASK = 'cursorhangwrite-t20260903-000000';
const HANG_WRITE_WORKER = 'worker:hangwrite';
store.createTask(home, { id: HANG_WRITE_TASK, title: 'a silent turn that edits files', owner: ORCH_SESSION });
const hangWriteEnv = { ...env, [HANG_WRITE_VAR]: '1' };
const hangWriteBrief = path.join(SB, 'hang-write-brief.md');
writeFileSync(hangWriteBrief, '# Silent Cursor turn that edits files\n\nEdit.\n');
const hangWriteSpawn = cli(
  [
    'spawn',
    '--repo',
    repo,
    '--brief',
    hangWriteBrief,
    '--task',
    HANG_WRITE_TASK,
    '--worker',
    'hangwrite',
    '--harness',
    'cursor',
  ],
  { cwd: ws, env: hangWriteEnv },
);
const hangWriteRef = store.participantOf(store.readTask(home, HANG_WRITE_TASK), HANG_WRITE_WORKER)?.sessionRef ?? '';
check(
  ': a participant that edits files with neither transcript growth nor a tool process is up',
  hangWriteSpawn.status === 0 && !!hangWriteRef,
  `${hangWriteSpawn.out.slice(-200)} · ${hangWriteRef}`,
);

// The wait is on the TRANSCRIPT being silent past the threshold first: without that a
// green verdict would only mean the turn had not been silent long enough yet, which is
// true of every session in its first seconds.
const working = await waitFor(
  () => {
    const seen = turnState(readSession(hangWriteRef, env), env);
    if (!seen.silent) return null;
    const view = cursorDriver.inspect(hangWriteRef);
    return view?.busy ? view : null;
  },
  { timeoutMs: 30000 },
);
check(
  ': a silent turn writing in its worktree is not a stall, and the line says how recently',
  working?.state === 'alive' &&
    working?.stall === null &&
    /silent for \d+ s, and the worktree was written \d+ s ago/.test(String(working?.note)),
  JSON.stringify(working),
);

const workingStatus = cli(['status', '--task', HANG_WRITE_TASK], { cwd: ws, env });
const workingLine =
  workingStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${HANG_WRITE_WORKER} \u00b7`)) ?? '';
check(
  ': status does not call an editing participant STALLED',
  workingStatus.status === 0 && !/STALLED/.test(workingLine) && /worktree was written/.test(workingLine),
  workingLine || `no "${HANG_WRITE_WORKER} \u00b7" line in:\n${workingStatus.out.slice(-800)}`,
);

cli(['done', '--task', HANG_WRITE_TASK], { cwd: ws, env });

// And the other end of the same criterion: a session nothing writes for still stalls,
// and the verdict names each of the three measurements with its span.
check(
  ': the stall verdict names what was measured and for how long',
  /transcript has been silent for \d+ s \(threshold \d+ s\)/.test(String(silent?.stall?.reason)) &&
    /no tool processes under the pane/.test(String(silent?.stall?.reason)) &&
    /nothing was written in the worktree for \d+ s|the worktree could not be read/.test(String(silent?.stall?.reason)),
  String(silent?.stall?.reason),
);

check(
  ': the route names the three signals without claiming a measurement it cannot see',
  (() => {
    // The route is handed the stall KIND and nothing else — not the numbers, and not whether
    // the worktree could be read at all. A reviewer's cwd is a sandbox with no commits, so
    // "could not be read" is its permanent state, and a route asserting the worktree "is not
    // being written" would be stating a measurement nobody made.
    const route = cursorDriver.stallRoute({ kind: 'watchdog', address: HANG_WORKER, repoAbs: wt }, 'x');
    return /or it could not be read/.test(route) && /no write was detected/.test(route);
  })(),
  cursorDriver.stallRoute({ kind: 'watchdog', address: HANG_WORKER, repoAbs: wt }, 'x'),
);

check(
  ': the silence really happened — the stand marked it in the participant trace',
  readTrace(HARNESS, HANG_WORKER).some((e) => e.kind === 'hang'),
  diagnoseTrace(HARNESS, HANG_WORKER),
);

// The `stale` state appeared under persist: a session can be killed from outside, and
// the `persist` state lives in `/tmp` and does not survive a reboot. Under headless it
// was not there on any outcome.
const hangRecord = readSession(hangRef, env);
if (hangRecord?.sessionName) tmux(['kill-session', '-t', hangRecord.sessionName], { env });
const gone = cursorDriver.inspect(hangRef);
check(
  ': the session is not on the tmux server, and the record is — that is stale, and the route calls the list',
  gone?.state === 'stale' &&
    gone?.stall?.kind === 'stale' &&
    /persist list/.test(cursorDriver.stallRoute({ kind: 'stale', address: HANG_WORKER }, gone.id)),
  `${JSON.stringify(gone)} · ${cursorDriver.stallRoute({ kind: 'stale', address: HANG_WORKER }, gone.id)}`,
);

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
check(
  ': there is nothing to deliver into a session killed from outside — the refusal names the reason',
  wakeStale?.ok === false && /on the tmux server/.test(String(wakeStale?.error)),
  JSON.stringify(wakeStale),
);

// --- PB-239.2: tmux off the caller's PATH -------------------------------------------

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

const offAlive = await withTmuxAt({ HOME: offHome, installs: '~/.local/bin' }, () =>
  offThrown(() => cursorDriver.inspect(offRef)),
);
check(
  'PB-239.2: tmux off PATH and in an install directory — a live persist session reads alive, not stale',
  offAlive.value?.state === 'alive' && offAlive.value?.id === 'probe-sess',
  JSON.stringify(offAlive.value ?? String(offAlive.error)),
);
check(
  ": that tmux runs with the caller's PATH unchanged — the server's environment reaches its panes",
  offCallLog().length > 0 && offCallLog().every((c) => c.PATH === offNoTmux),
  JSON.stringify(offCallLog()),
);

const {
  GateError: OffGateError,
  snapshotSessions: offSnapshot,
  liveParticipant: offLive,
} = await import(path.join(here, '..', 'dist', 'index.js'));
const offNowhere = await withTmuxAt({ HOME: offEmptyHome, installs: '' }, () => ({
  inspected: offThrown(() => cursorDriver.inspect(offRef)),
  snapshot: offSnapshot([offParticipant], REGISTRY),
}));
check(
  'PB-239.2: tmux nowhere — inspect refuses naming tmux instead of answering stale',
  offNowhere.inspected.error instanceof OffGateError &&
    /tmux could not be run/.test(offNowhere.inspected.error?.message) &&
    /probe-sess/.test(offNowhere.inspected.error?.message),
  JSON.stringify(offNowhere.inspected.value ?? String(offNowhere.inspected.error)),
);
check(
  ': the snapshot reads that participant unknown, with the reason on it — never dead',
  offLive(offParticipant, offNowhere.snapshot) === 'unknown' &&
    /tmux could not be run/.test(offNowhere.snapshot?.[OFF_WORKER]?.stall?.reason ?? ''),
  JSON.stringify(offNowhere.snapshot),
);
const offWake = offThrown(() =>
  cursorDriver.checkWake({
    ...process.env,
    PATH: offNoTmux,
    HOME: offEmptyHome,
    [OFF_SEAM]: '',
    [SESSION_ENV_VAR]: sessionFile(offRef, process.env),
  }),
);
check(
  ': the wake probe answers a WakeProbe naming tmux — it does not throw past its contract',
  offWake.error === null &&
    offWake.value?.ok === false &&
    /tmux could not be run/.test(offWake.value?.error ?? '') &&
    offWake.value?.endpoint === sessionFile(offRef, process.env),
  JSON.stringify(offWake.value ?? String(offWake.error)),
);
const offStopped = await withTmuxAt({ HOME: offEmptyHome, installs: '' }, () => cursorDriver.stop(offRef));
check(
  ': the driver stop refuses and keeps the session record — a live session is not dropped as gone',
  offStopped?.ok === false &&
    offStopped?.stopped === false &&
    /tmux could not be run/.test(offStopped?.note ?? '') &&
    existsSync(sessionFile(offRef, process.env)),
  JSON.stringify(offStopped),
);

const offEnv = { ...env, PATH: offNoTmux, HOME: offEmptyHome, [OFF_SEAM]: '' };
const offStopCli = cli(['stop', OFF_WORKER, '--task', OFF_TASK], { cwd: ws, env: offEnv });
check(
  'PB-239.2: `stop` refuses with exit 1 and names tmux, instead of "nothing to stop" with exit 0',
  offStopCli.status === 1 &&
    /could not be read — tmux could not be run/.test(offStopCli.out) &&
    !/nothing to stop/.test(offStopCli.out) &&
    existsSync(sessionFile(offRef, process.env)),
  offStopCli.out.trim(),
);
const offSweepCli = cli(['sweep', OFF_WORKER, '--task', OFF_TASK], { cwd: ws, env: offEnv });
check(
  'PB-239.2: `sweep` refuses with exit 1 and names tmux, instead of sweeping a live session as dead',
  offSweepCli.status === 1 &&
    /could not be read — tmux could not be run/.test(offSweepCli.out) &&
    /Nothing was removed/.test(offSweepCli.out),
  offSweepCli.out.trim(),
);
dropSession(offRef, process.env);

// --- PB-239.5: a tmux list-sessions failure other than no server is not an empty server ------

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
  const read = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
  check(
    `PB-239.5: a measured no-server line ("${line}") reads as an empty server`,
    Array.isArray(read.sessions) && read.sessions.length === 0 && read.missing === null,
    JSON.stringify(read),
  );
  const seenGone = await withStubTmux(() => offThrown(() => cursorDriver.inspect(nosrvRef)));
  check(
    `PB-239.5: and on "${line}" the live participant reads gone the way it does today — stale, not a refusal`,
    seenGone.error === null && seenGone.value?.state === 'stale' && seenGone.value?.id === 'nosrv-sess',
    JSON.stringify(seenGone.value ?? String(seenGone.error)),
  );
}

const OTHER_LINE = 'protocol version mismatch (client 8, server 7)';
stubListSessions(OTHER_LINE, 2);
const nosrvRead = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
check(
  "PB-239.5: an unrecognized non-zero exit refuses, naming tmux's exit code and its own line",
  nosrvRead.sessions === null && nosrvRead.missing === `tmux list-sessions exited 2: ${OTHER_LINE}`,
  JSON.stringify(nosrvRead),
);

const nosrvInspect = await withStubTmux(() => offThrown(() => cursorDriver.inspect(nosrvRef)));
check(
  ': inspect refuses naming that line instead of answering stale',
  nosrvInspect.error instanceof OffGateError &&
    nosrvInspect.error.message.includes(nosrvRead.missing) &&
    /nosrv-sess/.test(nosrvInspect.error.message),
  JSON.stringify(nosrvInspect.value ?? String(nosrvInspect.error)),
);

const nosrvSnapshot = await withStubTmux(() => offSnapshot([nosrvParticipant], REGISTRY));
check(
  ": the snapshot reads that participant unknown, with tmux's line on it — never dead",
  offLive(nosrvParticipant, nosrvSnapshot) === 'unknown' &&
    nosrvSnapshot?.[NOSRV_WORKER]?.stall?.reason?.includes(nosrvRead.missing),
  JSON.stringify(nosrvSnapshot),
);

const nosrvWake = offThrown(() =>
  cursorDriver.checkWake({
    ...process.env,
    PATH: nosrvBinDir,
    [SESSION_ENV_VAR]: sessionFile(nosrvRef, process.env),
  }),
);
check(
  ': the wake probe answers a WakeProbe naming that line — it does not throw past its contract',
  nosrvWake.error === null &&
    nosrvWake.value?.ok === false &&
    nosrvWake.value?.error?.includes(nosrvRead.missing) &&
    nosrvWake.value?.endpoint === sessionFile(nosrvRef, process.env),
  JSON.stringify(nosrvWake.value ?? String(nosrvWake.error)),
);

const nosrvStopped = await withStubTmux(() => cursorDriver.stop(nosrvRef));
check(
  ': the driver stop refuses and keeps the session record — a live session is not dropped as gone',
  nosrvStopped?.ok === false &&
    nosrvStopped?.stopped === false &&
    nosrvStopped?.note?.includes(nosrvRead.missing) &&
    existsSync(sessionFile(nosrvRef, process.env)),
  JSON.stringify(nosrvStopped),
);

const nosrvEnv = { ...env, PATH: nosrvBinDir };
const nosrvStopCli = cli(['stop', NOSRV_WORKER, '--task', NOSRV_TASK], { cwd: ws, env: nosrvEnv });
check(
  'PB-239.5: `stop` refuses with exit 1 and names tmux\'s line, instead of "nothing to stop" with exit 0',
  nosrvStopCli.status === 1 &&
    nosrvStopCli.out.includes(nosrvRead.missing) &&
    !/nothing to stop/.test(nosrvStopCli.out) &&
    existsSync(sessionFile(nosrvRef, process.env)),
  nosrvStopCli.out.trim(),
);
const nosrvSweepCli = cli(['sweep', NOSRV_WORKER, '--task', NOSRV_TASK], { cwd: ws, env: nosrvEnv });
check(
  "PB-239.5: `sweep` refuses with exit 1 and names tmux's line, instead of sweeping a live session as dead",
  nosrvSweepCli.status === 1 &&
    nosrvSweepCli.out.includes(nosrvRead.missing) &&
    /Nothing was removed/.test(nosrvSweepCli.out),
  nosrvSweepCli.out.trim(),
);

stubListSessions('', 3);
const nosrvEmptyRead = await withStubTmux(() => readTmuxSessions({ server: 'pb2395' }));
check(
  'PB-239.5: an unrecognized exit with no stderr names the exit code and a stderr fallback, not a bare colon',
  nosrvEmptyRead.sessions === null && nosrvEmptyRead.missing === 'tmux list-sessions exited 3: (no stderr)',
  JSON.stringify(nosrvEmptyRead),
);

dropSession(nosrvRef, process.env);

cli(['done', '--task', HANG_TASK], { cwd: ws, env });
restore();
