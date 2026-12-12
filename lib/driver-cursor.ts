import { askCursorReporter } from './report-transcript.js';
import { checkPreviewGit, previewGitArgs, previewGitEnv } from '../dist/git-preview.js';
import { replaceLaunchMcpConfig } from './driver-runtime.js';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { info, warn } from './util.js';
import { run, wouldResolve } from './exec.js';
import { PROMPTOBUS_SERVER } from './contract.js';
import { selectedNativeFiles, selectedNativePrompt } from './native-participant-context.js';
import {
  foreignSession,
  participantOf,
  readTask,
  taskExists,
  upsertParticipant,
  wakeAddressOf,
  withTaskLock,
  writeJsonAtomic,
  writeDriverWake,
} from './store.js';
import {
  binInDir,
  cursorAssignment,
  CURSOR_TMUX_SERVER,
  dropSession,
  findSession,
  freshPersistCommand,
  injectText,
  liftSession,
  mcpRuntimeNeedles,
  markInjected,
  patchSession,
  persistStartedName,
  readParticipantMcp,
  readSession,
  readTmuxSessions,
  readTmuxSessionsAsync,
  searchPath,
  SESSION_ENV_VAR,
  sessionFile,
  sessionRevision,
  silentIsStall,
  stopSession,
  STOP_TIMEOUT_MS,
  TMUX_NOT_FOUND,
  tmuxBin,
  toolKidsOf,
  turnIdleMs,
  turnState,
  workspaceHash,
  worktreeTouchedMs,
  writeSession,
} from './cursor-persist.js';
import { cursorAvailability } from './model-routing/adapter-cursor.js';
import { APPROVER, GateError, liftWords, ORCHESTRATOR, registryOf, REVIEWER, WORKER } from '../dist/index.js';
import { PARENT_SESSION_ENV, WARDEN_ENV_VARS } from './session-env.js';
import { launchProvenance, provenanceLine } from './provenance.js';
import { orderBody as commonOrderBody } from './notification.js';
import {
  bindBeforeLaunch,
  readRecordAt,
  revokeFailedPointerLaunch,
  sayForeignWrite as commonSayForeignWrite,
  sessionEnvFor,
  versionLess,
  requireDriverReservation,
} from './driver-common.js';
import { judgeHookRecords, TRUST_CONFIG, trustRule } from './project-hooks.js';
import {
  processIdentity,
  processState,
  processStateAsync,
  readPrivate,
  recordOf,
  recordVersion,
  sameRecordVersion,
} from './service-state.js';

import { processExecutable, processHasOpenFile } from './root-process.js';
import type { RecordVersion } from './service-state.js';

import type {
  DriverPhrases,
  DriverDenyTool,
  HostMcpTool,
  LaunchFile,
  Notification,
  NotificationMessage,
  SessionView,
  WakeProbe,
  ActivationTarget,
  ActivateResult,
} from '../dist/index.js';
import type {
  LibDriver,
  LibLaunchPlan,
  LibPrepareContext,
  LibSpawnContext,
  LibSpawnResult,
  LibStall,
  LibMcpConfig,
  LibMcpServer,
  LibToolBin,
} from './driver-runtime.js';

type CursorSessionRecord = NonNullable<ReturnType<typeof readSession>>;
type CursorPrepareContext = LibPrepareContext;
interface UtilityResult {
  ok: boolean;
  reason?: string;
  version?: string | null;
}
type CursorLaunchPlan = LibLaunchPlan & { enforceMcpRoot?: boolean };

// Cursor harness driver: everything the mechanism knows about Cursor. The registry and the tmux
// talk sit one floor below ([cursor-persist.js](cursor-persist.js)); every number below was measured.

/** Harness name on the participant record and the key in the registry map. */
export const CURSOR = 'cursor';

/** Name of the BINARY, and NOT the harness name — [02-host.md § Tool binaries](../docs/reference/02-host.md#tool-binaries).
 * One constant, two readers, so the name a host resolves and the name the adapter probes cannot drift. */
export const CURSOR_TOOL = 'cursor-agent';

/** Project skills directory relative to project root: `.cursor/skills` —
 * [05-drivers.md § Cursor](../docs/reference/05-drivers.md#cursor-project-skills-location). */
export const CURSOR_SKILLS_REL = path.join('.cursor', 'skills');
const CURSOR_BINS = ['cursor-agent', 'agent', 'cursor'];
const SKILL_FILE = 'SKILL.md';
const TMUX_MIN_VERSION = '3.0';

function skillDirs(dir: string) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dirAbs = path.join(dir, e.name);
      return { name: e.name, dirAbs, isSkill: existsSync(path.join(dirAbs, SKILL_FILE)) };
    });
}

function cursorMcpDuplicates(canonServerNames: string[]) {
  const file = path.join(homedir(), '.cursor', 'mcp.json');
  if (!existsSync(file)) return [];
  let mine;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    mine = j?.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {};
  } catch {
    return [];
  }
  return canonServerNames.filter((n) => Object.hasOwn(mine, n)).sort();
}

export function findCursorBin({ env = process.env, home = homedir() } = {}) {
  const { dirs } = searchPath({ env, home });
  for (const bin of CURSOR_BINS) {
    for (const dir of dirs) {
      const hit = binInDir(dir.replace(/^"|"$/g, ''), bin);
      if (hit) return { path: hit };
    }
  }
  return null;
}

function cursorVersion(bin: string, env: NodeJS.ProcessEnv) {
  const result = run(bin, ['--version'], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) return null;
  const output = String(result.stdout ?? '') + String(result.stderr ?? '');
  return output.trim() || null;
}

export function normalizeTool(tool: LibToolBin, { env = process.env } = {}) {
  if (!tool?.bin || tool.ok === false) return tool;
  let bin = null;
  try {
    bin = realpathSync(tool.bin);
  } catch {
    if (!path.isAbsolute(String(tool.bin)) && !String(tool.bin).includes(path.sep)) {
      const found = findCursorBin({ env });
      try {
        bin = found?.path ? realpathSync(found.path) : null;
      } catch {
        /* unresolved */
      }
    }
  }
  if (!bin) return { ...tool, version: null };
  return { ...tool, bin, version: cursorVersion(bin, env) };
}

function resolveTmux({ env = process.env } = {}) {
  const bin = tmuxBin({ env });
  const r = bin ? run(bin, ['-V'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }) : null;
  if (!r || r.error || (r.status !== 0 && !String(r.stdout ?? r.stderr ?? '').trim())) {
    return {
      ok: false,
      reason: `tmux: ${TMUX_NOT_FOUND}. Install: brew install tmux (macOS) / your distro package (Linux).`,
    };
  }
  const raw = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  const version = /\d+(?:\.\d+)*/.exec(String(raw))?.[0] ?? null;
  if (version && versionLess(version, TMUX_MIN_VERSION)) {
    return {
      ok: false,
      reason: `tmux: found version ${version}, need ${TMUX_MIN_VERSION} or newer — a Cursor participant session lives on a tmux pane.`,
    };
  }
  return { ok: true, version };
}

// --- harness vocabulary -------------------------------------------------------------

// Effort levels. In Cursor this is NOT a flag: the level is a flat SUFFIX on the model id, so
// `--effort <level>` appends `-<level>` to `--model`, and an id already carrying one gets no flag.
export const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'extra-high', 'xhigh', 'max'];

// Permission modes. Two sources, both needed: the directory's `.cursor/cli.json` denies and the
// execution-mode flag. `--auto-review` is left out — the spike did not check what it does to denies.
export const PERMISSION_MODES = ['force', 'plan', 'ask'];
export const DEFAULT_PERMISSION_MODE = 'force';

// Default model; the home is the driver, since the name belongs to the harness entirely. Claude
// Code's `opus` is refused by this binary like any other unknown id.
export const DEFAULT_MODEL = 'composer-2.5';

// Tools taken from the reviewer, as `.cursor/cli.json` rules: Cursor denies ACTIONS by pattern.
// No third rule on purpose — an unknown key was dropped silently by older schema versions.
export const REVIEWER_DENY = ['Write(**)', 'Shell(**)'];

// The `agent` version the whole analysis was taken on. NOT a binary minimum: the number names what
// was measured, because the binary updates itself and nothing here controls that.
export const PROVEN_CURSOR_VERSION = '2026.09.02';

/** Measured `Mcp(server:tool)` builds. A classified lift refuses every other reported binary. */
export const MCP_DENY_MEASURED_VERSIONS = ['2026.11.05-86047df', '2026.11.22-e9042b2'] as const;
const MCP_DENY_PART = /^[A-Za-z0-9._-]+$/;
const MCP_DENY_TOKEN = /^Mcp\(([A-Za-z0-9._-]+):([A-Za-z0-9._-]+)\)$/;

// Ancestor variables that must not reach the participant — every harness's, not only this
// one's: a participant inherits its parent's identity and messaging otherwise.
export const SESSION_ENV_DROP = [...PARENT_SESSION_ENV.filter((n) => n !== SESSION_ENV_VAR), SESSION_ENV_VAR];

// Measured 2026-09-12 on a live background participant: `AskQuestion` is not
// skipped — the turn HELD 278.497 s, until a person pressed Escape. No upper bound was seen.
const CURSOR_PROMPT_TAIL = `

## Rules for this tool (Cursor)

- **Do not ask questions.** AskQuestion here is neither answered nor skipped: the turn HOLDS at the panel until someone presses a key, and nobody is at the panel. Measured on a live background session — the turn stood 278.497 s and moved only when a person pressed Escape; no upper bound was found. A fork you cannot continue without is promptobus-promptobus_send with type=question to the orchestrator, and only that.
- **An approval you cannot answer is refused in a person's name.** SwitchMode without a person comes back as \`Mode switch was rejected by the user. Do not attempt to switch modes again.\` — in under a second, with nobody there to have rejected it. Read it as the harness answering for an absent person, not as an instruction from one.
- **You have one turn at a time.** A message that arrives during a turn runs on the next turn, not inside the current one. So fetch the mailbox at the start of every turn and before you send a result.`;

/** Harness words for the adapter's human strings. `logs` is the only one that is not a command: the
 * transcript lives under the CHAT id, and entering the session ties the two more easily. */
export const PHRASES = {
  sessions: 'agent persist list',
  unreadable: 'tmux persist-session list is unreadable',
  enter: (id: string | null) => `agent persist attach ${id}`,
  stop: (id: string | null) => `agent persist stop ${id}`,
  logs: (id: string | null) =>
    `session tape — on its screen: agent persist attach ${id}` +
    ` (the chat transcript lives in ~/.cursor/projects/<participant-directory-slug>/agent-transcripts/)`,
  // Cursor MCP tool names are namespaced with a HYPHEN — `promptobus-promptobus_send`. Taken from a
  // live run, and the participant prompt must name them that way or it looks for a tool it lacks.
  tool: (server: string, name: string) => `${server}-${name}`,
  mcpBoundary:
    "**Classified external MCP write tools are denied as Mcp(server:tool) in this session's .cursor/cli.json. That denial was measured on cursor-agent 2026.11.05-86047df and cursor-agent 2026.11.22-e9042b2: the harness blocked the named tool before the server saw the call. Other builds, including 2026.09.26-dd393fe, are not covered, and a lift that would enable a classified host server refuses them. Every external MCP write is forbidden by this prompt as well.**",
  reviewerCommands: {
    isolation: 'File edits and command starts are disabled for you by the mechanism.',
    procedureSkip: 'a command start',
    record: 'you run nothing',
    gate: 'not run, because a reviewer runs nothing',
  },
  promptRules: CURSOR_PROMPT_TAIL,
  // The persist session name is chosen by the binary and printed only after start. `--dry-run` must
  // say so, or a person waits in its output for a name that will never be there.
  naming:
    'the persist session name is chosen by agent itself — cursor-<directory-slug>-<path-hash>-<number>-<rand6>; ' +
    'the mechanism learns it after start, together with the chat id, and prints it on lift',
  reuseMcpRefusal: 'Stop the Cursor reviewer and start a new lift before sending a diff.',
} satisfies DriverPhrases;

// --- harness-neutral context into configs and argv --------------------------------
// Argv and config assembly are halves of ONE `prepare`; the caller does not build it in pieces.

/** Per-session Cursor config directory inside the participant workspace. */
const CURSOR_DIR = '.cursor';

// A self-ignoring `.gitignore` inside `.cursor/`: it applies only in this tree and travels with the
// directory. An unanchored `.cursor/` in the clone's exclude would hide personal files anywhere.

/** The Cursor skills canon at the workspace root — the only source, not `~/.cursor`: a person's
 * personal copies are not addressed to the participant. No directory means `null`. */
export function workspaceSkillsDir(root: string | null | undefined) {
  if (!root) return null;
  const src = path.join(root, CURSOR_SKILLS_REL);
  try {
    if (statSync(src).isDirectory()) return src;
  } catch {
    // No directory, or it is not a directory — the same outcome as “there was no render”.
  }
  return null;
}

function skillsCount(dir: string) {
  return skillDirs(dir).filter((s) => s.isSkill).length;
}

export function skillsNoteOf({ src, dest, count }: { src: string | null; dest: string; count: number }) {
  if (!src) {
    return 'not attached — the workspace root has no .cursor/skills (Cursor sync render did not lay it out)';
  }
  return `${count} from ${src} → ${dest}`;
}

/** Reviewer sandbox: Cursor reads permissions, MCP and hooks from the WORKING directory, so a
 * reviewer in the clone would write three files into a foreign tree. Deterministic, not `mkdtemp`. */
export function reviewSandbox(settingsPath: unknown) {
  return `${String(settingsPath).replace(/\.settings\.json$/, '')}.cursor-sandbox`;
}

// Participant MCP config. The form matches Claude Code byte for byte; the PLACE differs — Cursor
// reads `.cursor/mcp.json` only inside a git repository, which `git init` of the sandbox supplies.
function mcpConfig({ servers }: LibPrepareContext['mcp'], ref: string | null, env = process.env): LibMcpConfig {
  const mcpServers = { ...servers } as Record<string, LibMcpServer>;
  const bus = mcpServers[PROMPTOBUS_SERVER];
  // Cursor replaces this child's environment, so the session-record pointer and
  // warden controls travel explicitly rather than relying on launch inheritance.
  const extra: NodeJS.ProcessEnv = ref ? { [SESSION_ENV_VAR]: sessionFile(ref, env) } : {};
  for (const name of WARDEN_ENV_VARS) if (process.env[name]) extra[name] = process.env[name];
  if (bus && Object.keys(extra).length) {
    mcpServers[PROMPTOBUS_SERVER] = { ...bus, env: { ...bus.env, ...extra } };
  }
  return { mcpServers };
}

// Participant permissions, written ALWAYS — Cursor searches this file up the tree, and without its
// own a participant would inherit a foreign directory's. `allow` is required by the schema.
function cliConfig(denyTools: readonly DriverDenyTool[] | null | undefined) {
  return { permissions: { allow: [], deny: [...(denyTools ?? [])] } };
}

/** The build the list below was read from: the `_E` table of the `cursor-agent` `index.js` bundle,
 * on 2026-09-17 and with no live session. Not `PROVEN_CURSOR_VERSION` — that one dates a lift. */
export const HOOK_EVENTS_SOURCE_VERSION = '2026.09.10-fd3934a';

/** The names a live spike drove; the rest of the inventory is read from the bundle and never seen
 * firing here. A subset of `KNOWN_HOOK_EVENTS`, and the suite holds it to one. */
export const PROVEN_HOOK_EVENTS = ['sessionStart', 'beforeSubmitPrompt', 'stop', 'sessionEnd', 'afterFileEdit'];

/** Known Cursor hook event names — a list, for the gate. An unknown event SILENTLY kills the whole
 * hooks file, so a misspelled one would lose the loop guard and the wake channel without a sound. */
export const KNOWN_HOOK_EVENTS = [
  'beforeShellExecution',
  'beforeMCPExecution',
  'afterShellExecution',
  'afterMCPExecution',
  'beforeReadFile',
  'afterFileEdit',
  'beforeTabFileRead',
  'afterTabFileEdit',
  'stop',
  'beforeSubmitPrompt',
  'afterAgentResponse',
  'afterAgentThought',
  'sessionStart',
  'sessionEnd',
  'preCompact',
  'subagentStart',
  'subagentStop',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'workspaceOpen',
];

/** The hook event the loop guard stands on: `stop`, not `sessionEnd`, which does not fire at all in
 * a live session. Hooks are read only from the PROJECT `.cursor/hooks.json`. */
const GUARD_HOOK_EVENT = 'stop';

// Hooks file format version — the one that stands in the live spike configs.
const HOOKS_VERSION = 1;

function hooksFile(guardCommand: string | undefined, accepted: { key: string; command: string }[] = []) {
  const hooks: Record<string, { command: string | undefined }[]> = {
    [GUARD_HOOK_EVENT]: [{ command: guardCommand }],
    sessionStart: [{ command: guardCommand }],
  };
  for (const { key, command } of accepted) (hooks[key] ??= []).push({ command });
  return { version: HOOKS_VERSION, hooks };
}

// The project's version of a tracked file, from the index: a relift reads past its own earlier write.
function trackedText(dir: string, rel: string) {
  const env = previewGitEnv();
  const shown = run('git', previewGitArgs(['-C', dir, 'show', `:./${rel.split(path.sep).join('/')}`]), {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', env ? 'pipe' : 'ignore'],
  });
  checkPreviewGit(shown.status, shown.stderr);
  return shown.status === 0 ? shown.stdout : null;
}

/** Binary argv. `persist` first and it has no flags of its own; `--workspace <cwd>` ALWAYS, since it
 * overrides cwd and the chat hash; `--approve-mcps` never — it approves every server up the tree. */
function spawnArgv({
  cwd,
  model,
  effort = null,
  permissionMode = null,
  addDirs = [],
  prompt,
}: Pick<CursorPrepareContext, 'cwd' | 'model' | 'effort' | 'permissionMode' | 'addDirs' | 'prompt'>) {
  const mode = permissionMode === 'plan' || permissionMode === 'ask' ? permissionMode : null;
  return [
    'persist',
    '--workspace',
    cwd,
    '--trust',
    // `--force` so non-denied tools do not wait for approval: nobody is there to answer a prompt.
    // It does not touch the read-only guarantee — deny is stronger.
    '--force',
    ...(mode ? ['--mode', mode] : []),
    '--model',
    effort ? `${model}-${effort}` : model,
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    prompt,
  ];
}

function roleRefusal(role: string): string | null {
  if (role !== 'teamlead' && role !== 'reporter' && role !== ORCHESTRATOR) return null;
  const reason = `A Cursor ${role} at the install root is refused: ADR-024 found that Cursor reads `;
  if (role === 'reporter') {
    return reason + 'the project layer from the selected cwd, where placing it would mutate the shared tree.';
  }
  return (
    reason +
    'its project layer from the selected cwd, where placing it would mutate the shared tree. The refusal stands until that ' +
    'project layer can be seated without writing the shared install root.'
  );
}

function requireLaunchRole(role: string) {
  const refusal = roleRefusal(role);
  if (refusal) throw new GateError(refusal);
}

/** Lift plan from harness-neutral context; writes and launches nothing. `--plugin-dir` is not in
 * argv — Cursor has its own plugin format, and the skills canon travels as `.cursor/skills` files. */
function prepare({
  mcp,
  prompt,
  model,
  effort = null,
  permissionMode = null,
  addDirs = [],
  settingsPath,
  cwd,
  guardCommand,
  projectGuardCommand = guardCommand,
  denyTools = null,
  root = null,
  skillsRoot = root,
  selectedContext = null,
  ref = null,
  role = WORKER,
  env = process.env,
  sharedCheckout = false,
}: Omit<CursorPrepareContext, 'ref'> & { ref?: string | null }): LibLaunchPlan {
  requireLaunchRole(role);
  const readOnly = role === REVIEWER || (role !== APPROVER && !!denyTools?.length);
  const isolated = readOnly;
  const configDir = isolated ? reviewSandbox(settingsPath) : cwd;
  if (mcp.isolateProject && root && path.resolve(configDir) === path.resolve(root)) {
    throw new GateError('Cursor MCP isolation requires a launch directory distinct from the host workspace');
  }
  const sessionDir = configDir;
  let cfg = mcpConfig(mcp, ref, env);
  const settings = cliConfig(denyTools);
  if (role === REVIEWER) {
    const classified = new Set(classifiedDeliveredServers(cfg.mcpServers, settings.permissions.deny));
    const mcpServers = Object.fromEntries(
      Object.entries(cfg.mcpServers).filter(([name]) => name === PROMPTOBUS_SERVER || classified.has(name)),
    );
    cfg = { ...cfg, mcpServers };
  }
  const hooksPath = path.join(configDir, CURSOR_DIR, 'hooks.json');
  const tracked = isolated ? null : trackedText(configDir, path.join(CURSOR_DIR, 'hooks.json'));
  const project: Omit<ReturnType<typeof judgeHookRecords>, 'broken'> & { broken?: string | null } =
    tracked === null
      ? { accepted: [], refused: [] }
      : judgeHookRecords(tracked, configDir, CURSOR, {
          declaration: trackedText(configDir, TRUST_CONFIG),
          guard: guardCommand,
          projectGuard: projectGuardCommand,
        });
  if (sharedCheckout && !isolated && tracked !== null && (project.refused.length || project.broken)) {
    throw new GateError(
      `${hooksPath}: tracked hooks contain untrusted records (${project.refused.join('; ')}). ` +
        `${trustRule(configDir, CURSOR)}${project.broken ? `; ${project.broken}` : ''}.`,
    );
  }
  if (project.refused.length) {
    warn(
      `${hooksPath}: records kept out of this lift's hooks file — ${project.refused.join('; ')}. ` +
        `${trustRule(configDir, CURSOR)}${project.broken ? `; ${project.broken}` : ''}.`,
    );
  }
  const hooks = hooksFile(guardCommand, project.accepted);
  const dirs = isolated ? [...new Set([cwd, ...addDirs])] : [...addDirs];
  const files: LaunchFile[] = [
    { path: path.join(configDir, CURSOR_DIR, 'mcp.json'), text: `${JSON.stringify(cfg, null, 2)}\n`, secret: true },
    {
      path: path.join(configDir, CURSOR_DIR, 'cli.json'),
      text: `${JSON.stringify(settings, null, 2)}\n`,
      secret: false,
    },
    {
      path: hooksPath,
      text: `${JSON.stringify(hooks, null, 2)}\n`,
      secret: false,
      ...(tracked === null ? {} : { tracked }),
    },
    ...(!sharedCheckout || isolated
      ? [{ path: path.join(configDir, CURSOR_DIR, '.gitignore'), text: '*\n', secret: false }]
      : []),
  ];
  const src = selectedContext ? null : workspaceSkillsDir(skillsRoot);
  const dest = path.join(configDir, CURSOR_SKILLS_REL);
  const count = src ? skillsCount(src) : 0;
  const bootstrap = selectedNativePrompt(selectedContext, prompt, `${settingsPath}-context`);
  if (src) files.push({ path: dest, copyFrom: src, text: '', secret: false });
  if (selectedContext) files.push(...selectedNativeFiles(selectedContext, dest));
  files.push(...bootstrap.files);
  return {
    prelaunchBinding: ref ? { sessionRecord: sessionFile(ref, env) } : {},
    argv: spawnArgv({
      cwd: sessionDir,
      model,
      effort,
      permissionMode,
      addDirs: [...new Set([...dirs, ...bootstrap.addDirs])],
      prompt: bootstrap.argument,
    }),
    mcpConfig: cfg,
    mcpConfigPath: path.join(configDir, CURSOR_DIR, 'mcp.json'),
    settings,
    ...(bootstrap.files.length ? { prompt } : {}),
    cwd: sessionDir,
    ...(mcp.isolateProject
      ? {
          enforceMcpRoot: true,
          prepareMcpRoot: () => {
            if (isolated) initGit(configDir);
            assertMcpRoot(configDir);
          },
        }
      : {}),
    // File order is write order. The MCP config carries substituted tokens of the
    // canonical servers and is therefore marked secret.
    files,
    skillsNote: selectedContext
      ? `${selectedContext.skills.length} selected skills → ${dest}`
      : skillsNoteOf({ src, dest, count }),
  };
}

function replaceMcpServers(plan: LibLaunchPlan, servers: Record<string, LibMcpServer>): void {
  const former = plan.mcpConfig as LibMcpConfig;
  const { reviewer_files: previousFiles, ...kept } = former.mcpServers;
  replaceLaunchMcpConfig(plan, { ...former, mcpServers: { ...kept, ...servers } });
}

const sessionEnv = sessionEnvFor(SESSION_ENV_DROP);

/** Refuse without the utility needed by a [persist session](../docs/reference/05-drivers.md#cursor-the-persist-session). */
function optionRefusal(_options: unknown, _tool: unknown, { util = resolveTmux }: { util?: () => UtilityResult } = {}) {
  const tmux = util();
  if (!tmux.ok)
    return `${tmux.reason} Without it a Cursor participant does not lift at all: the session is a tmux pane.`;
  return null;
}

/** Name of the utility lift stands on. Resolve sits next to it, in this file. */
const TMUX_UTIL = 'tmux';

// Names of delivered servers shadowed by a person's PERSONAL `~/.cursor/mcp.json`. Nothing can
// extinguish same-named entries there: project and home merge, the nearer wins, neighbours remain.
function shadowedUserServers(names: string[]) {
  return cursorMcpDuplicates(names);
}

// --- contact point and channel ------------------------------------------------------

/** Contact point of a Cursor participant: not a socket but "the session is alive and took a turn",
 * handed off by the HOOK at turn end. `socket` carries the ended-turn count, and this call owns it. */
export function registerWake(
  home: string,
  task: string,
  addr: string,
  env = process.env,
  session: string | null = null,
  origin?: 'join',
) {
  try {
    // The caller names the session: without it this is not the end of a turn. The participant bus
    // server calls the same operation at the START of a turn and has nothing to hand off.
    if (origin === 'join' || !session) return null;
    const file = String(env?.[SESSION_ENV_VAR] ?? '').trim();
    if (!file) return null;
    return withTaskLock(home, task, () => {
      // A late turn hook must not change the registry revision pinned by Stop after task closure.
      if (readTask(home, task).status !== 'active') return null;
      const record = readRecordAt<CursorSessionRecord>(file);
      if (!record?.ref) return null;
      // Address-ownership gate: the address is bound to a session, and a foreign one
      // writes nothing for it.
      const held = foreignSession(home, task, addr, session);
      if (held) {
        sayForeignWrite(home, task, addr, held, session, 'contact-point handoff');
        return false;
      }
      const turns = (Number(record.turns) || 0) + 1;
      patchSession(record.ref, { turns, last: { endedAt: new Date().toISOString(), session } }, env);
      const at = wakeAddressOf(home, task, addr);
      return writeDriverWake(home, at.task, at.address, CURSOR, env, {
        socket: `${file}#${turns}`,
        token: null,
        session,
      });
    });
  } catch {
    // The safety net must not drop a bus-tool call or the loop guard.
    return null;
  }
}

const sayForeignWrite = commonSayForeignWrite;
export { sayForeignWrite };

/** Channel smoke for `doctor`. The channel is a live persist session, handed off by the PARTICIPANT
 * session; the smoke does no real injection — that would cost a turn in somebody's chat. */
export function checkWake(env = process.env): WakeProbe {
  const file = String(env?.[SESSION_ENV_VAR] ?? '').trim();
  if (!file)
    return {
      endpoint: null,
      ok: false,
      error: `${SESSION_ENV_VAR} is empty — this session is not a Cursor participant`,
    };
  const record = readRecordAt<CursorSessionRecord>(file);
  if (!record) return { endpoint: file, ok: false, error: 'no session record at this path' };
  if (!record.sessionName)
    return { endpoint: file, ok: false, error: 'persist session is not named yet — lift is not confirmed' };
  let live;
  try {
    live = findSession(record.sessionName, { server: record.tmuxServer || CURSOR_TMUX_SERVER, env });
  } catch (e) {
    return { endpoint: file, ok: false, error: (e as Error).message };
  }
  return {
    endpoint: file,
    ok: !!live,
    error: live ? null : `persist session ${record.sessionName} is not on the tmux server`,
  };
}

// --- wake channel: the mechanism injects text into the live session, and the warden activates on a
// REWRITTEN contact point. A message arriving during a turn waits for that turn to end.

// Message frame — one for both notifications. The text rides in as a separate user message, so it
// is self-contained: it names the task, the address, and what to do.
export function orderBody(task: string, addr: string, unread: number, msgs: NotificationMessage[] = []) {
  const mailbox = PHRASES.tool(PROMPTOBUS_SERVER, 'promptobus_mailbox');
  return commonOrderBody(task, addr, unread, msgs, {
    fetchLine: `Fetch the mailbox with \`${mailbox}\`: only that tool marks messages read. `,
  });
}

export function renderNotification(n: Notification) {
  return orderBody(n.task, n.address, n.unread, n.messages ?? []);
}

/** Wake a participant by injection into its live session. Three refusals, all honest outcomes. There
 * is no "turn is running" refusal: an injection queues in the TUI, and delivery to a queue is delivery. */
export async function activate(target: ActivationTarget, notification: Notification): Promise<ActivateResult> {
  const ref = target?.ref;
  if (!ref) return { ok: false, error: 'the participant record has no session reference — nothing to wake' };
  const record = readSession(ref);
  if (!record) return { ok: false, error: 'no session record in the Cursor registry' };
  if (!record.sessionName) return { ok: false, error: 'persist session is not named yet — lift is not confirmed' };
  const server = record.tmuxServer || CURSOR_TMUX_SERVER;
  if (!findSession(record.sessionName, { server })) {
    return {
      ok: false,
      error:
        `persist session ${record.sessionName} is not on the tmux server ${server} — it was stopped from outside ` +
        'or the machine rebooted (persist state lives in /tmp). Lift the participant again',
    };
  }
  const sent = await injectText(record, renderNotification(notification));
  if (!sent.ok) return { ok: false, error: sent.error };
  // Injection mark — the window where the turn has started and the transcript is still silent
  // (`turnState`). The window closes itself on the first transcript line.
  if (!markInjected(record))
    return { ok: false, error: 'Cursor activation changed its exact native generation before activity publication' };
  return { ok: true };
}

// --- session state ------------------------------------------------------------------

/** State of one session for a snapshot. **The `stale` state appeared in Cursor**: a record with no
 * session on the server is lawful — stopped from outside, or a reboot, since state lives in `/tmp`. */
function inspect(ref: string): SessionView {
  const record = readSession(ref);
  if (!record) {
    return {
      state: 'gone',
      busy: false,
      stall: { kind: 'gone', reason: 'no session record in the Cursor registry' },
      id: null,
      note: null,
    };
  }
  const id = record.sessionName ?? null;
  const server = record.tmuxServer || CURSOR_TMUX_SERVER;
  const live = id ? findSession(id, { server }) : null;
  if (!live) {
    // Until the session appears in the tmux list it has no name, and "listed, but no process" about
    // a lifting session would be a lie. The word is its own, because the state is.
    if (!id) {
      return {
        state: 'alive',
        busy: true,
        stall: null,
        id: null,
        note: 'lifting — persist session is not named yet',
      };
    }
    return {
      state: 'stale',
      busy: false,
      stall: {
        kind: 'stale',
        reason: `persist session ${id} is not on the tmux server ${server} — it was stopped from outside or the machine rebooted`,
      },
      id,
      note: record.chatId ? `chat ${record.chatId}` : null,
    };
  }
  const turn = turnState(record);
  // The pane tree is expensive and is needed only by the silence guard: idle and a speaking turn do
  // not ask for children. `panePid` is already on `live` — a second findSession is not called.
  const kids =
    turn.busy && turn.silent
      ? toolKidsOf(live.panePid, { needles: mcpRuntimeNeedles(readParticipantMcp(record)) })
      : [];
  // The worktree is asked only where the first two signals already point at a stall: it costs two
  // git calls, and it is the signal that covers a turn editing files and spawning nothing.
  const touched = turn.busy && turn.silent && !kids.length ? worktreeTouchedMs(record) : null;
  const seen = live.attached ? `, clients in the session: ${live.attached}` : '';
  if (turn.busy) {
    const silentSec = turn.silentMs == null ? 0 : Math.round(turn.silentMs / 1000);
    const idleSec = Math.round(turnIdleMs() / 1000);
    const touchedSec = touched == null ? null : Math.round(touched / 1000);
    const working = touched != null && touched <= turnIdleMs();
    const living =
      turn.silent && kids.length
        ? `the turn has been silent for ${silentSec} s, processes are alive: ${kids.join(', ')}`
        : turn.silent && working
          ? `the turn has been silent for ${silentSec} s, and the worktree was written ${touchedSec} s ago`
          : null;
    return {
      state: 'alive',
      busy: true,
      // The verdict names every measurement and its span: an orchestrator has to tell a silent
      // transcript from a dead session, and a bare "silent past the threshold" says neither.
      stall: silentIsStall(turn, kids, touched)
        ? {
            kind: 'watchdog',
            reason:
              `measured: the turn transcript has been silent for ${silentSec} s (threshold ${idleSec} s), ` +
              'no tool processes under the pane, and ' +
              (touchedSec === null
                ? 'the worktree could not be read'
                : `nothing was written in the worktree for ${touchedSec} s`),
          }
        : null,
      id,
      note: living || `a turn is running — what arrives will run on the next turn${seen}`,
    };
  }
  if (turn.status && turn.status !== 'success') {
    return {
      state: 'alive',
      busy: false,
      stall: { kind: 'failed', reason: `the last turn ended with status ${turn.status}` },
      id,
      note: `the turn ended (${turn.status})${seen}`,
    };
  }
  if (!turn.transcript) {
    return {
      state: 'alive',
      busy: false,
      stall: { kind: 'unknown', reason: 'chat transcript is not there yet — a turn has not started' },
      id,
      note: `session is up, no turns yet${seen}`,
    };
  }
  return {
    state: 'alive',
    busy: false,
    stall: { kind: 'unknown', reason: 'the turn ended' },
    id,
    note: `the turn ended, turns in total ${record.turns ?? 0}${seen}`,
  };
}

/** What a person should do with this stall, in Cursor commands; the shared line text stays with the
 * adapter. Attach is real here, and its cost is named: tmux shrinks to the narrowest client. */
export function stallRoute(
  { kind, address, repoAbs, task: _task, reviewCommand, doneCommand }: LibStall,
  id: string | null,
) {
  const where = repoAbs ? `cd ${repoAbs} && ` : '';
  const review = reviewCommand;
  const done = doneCommand;
  const relift = () =>
    address?.startsWith(`${REVIEWER}:`)
      ? `lift the reviewer again: ${review}`
      : address?.startsWith(`${APPROVER}:`)
        ? `lift the approver again: ${review}`
        : `lift the worker again with the same spawn — it will sit in its own worktree and branch`;
  if (kind === 'gone') {
    return (
      `no session record in the registry — nobody to wake. The mechanism removed it (${done} stops ` +
      `participants of a closed task). Work is handed in — that is a normal end; if it is not — ${relift()}`
    );
  }
  if (kind === 'stale') {
    return (
      `the persist session is not on the tmux server: it was stopped from outside (agent persist stop, tmux kill-session) ` +
      `or the machine rebooted — persist state lives in /tmp and does not survive a reboot. ` +
      `Live list: ${PHRASES.sessions}. Work is not handed in — ${relift()}`
    );
  }
  if (kind === 'watchdog') {
    // The route has the stall KIND and nothing else: it names the signals and leaves the numbers to
    // the verdict beside it, which is the line that holds them.
    return (
      'none of the three liveness signals answered: the transcript is not growing, no tool process is running ' +
      'under the pane, and no write was detected in the worktree — or it could not be read. The verdict beside this ' +
      `line names each measurement and its span. The session is still alive — look in and decide: ${PHRASES.enter(id)} ` +
      '(leave the view with ctrl+b d, the turn is cut with ctrl+c). ' +
      'One cause of exactly this silence is a DIALOG HELD at the panel: AskQuestion without a person is neither ' +
      'answered nor skipped, and the turn stands until a key is pressed — measured 278.497 s, ended by Escape, no ' +
      'upper bound found. If that is what you see, press Escape and the turn resumes at once. ' +
      'A message queues and runs when the turn ENDS, so a held turn holds the message with it'
    );
  }
  if (kind === 'failed') {
    return (
      `the turn ended abnormally — look at the session tape: ${PHRASES.enter(id)}. ` +
      `A wrong model id and an expired Cursor login look the same`
    );
  }
  if (kind === 'wake-taken') {
    return (
      'the session is alive, only the channel is deaf: the contact point will return to it on its next turn end. ' +
      `Until then deliver the message yourself — ${where}${PHRASES.enter(id)}`
    );
  }
  return `the turn ended, the session is waiting for a message — the warden will wake it. Look in yourself: ${PHRASES.enter(id)}`;
}

// --- lift ---------------------------------------------------------------------------

/** Participant lift: a registry record and a live persist session. The binary arrives as a resolved
 * path; the session name is learned AFTER start, and ours is found by hash, chat id and creation time. */
async function spawn(
  plan: LibLaunchPlan,
  {
    tool,
    ref,
    role,
    cwd,
    env,
    host,
    home: runtimeHome,
    task: runtimeTask,
    address: runtimeAddress,
    launchFailNote = '',
    deadNote = '',
    persist,
    awaitOptions,
  }: LibSpawnContext,
): Promise<LibSpawnResult<Awaited<ReturnType<typeof liftSession>>>> {
  requireLaunchRole(role);
  const registry = registryOf(host);
  const who = (liftWords(registry, role) ?? liftWords(registry, WORKER))!.acc;
  const bin = tool.bin;
  const provenance = launchProvenance(host, tool);
  // The working directory is taken from the plan, not the caller's cwd: for a reviewer that is the
  // sandbox, and the same path is named in `--workspace`. The plan is what runs.
  const sessionDir = plan.cwd ?? cwd;
  const configDir = plan.configDir ?? sessionDir;
  if (configDir !== cwd) initGit(configDir);
  if ((plan as CursorLaunchPlan).enforceMcpRoot) assertMcpRoot(configDir);
  const launchId = plan.service?.launchId ?? plan.launchId ?? randomUUID();
  const pending = plan.service ? { command: 'persist', launchId, nonce: randomUUID() } : undefined;
  const locked = <T>(fn: () => T): T =>
    taskExists(runtimeHome, runtimeTask) ? withTaskLock(runtimeHome, runtimeTask, fn) : fn();
  locked(() => {
    requireDriverReservation(runtimeHome, runtimeTask, runtimeAddress, plan.driverReservation);
    writeSession(
      {
        launchId,
        nativePersistNonce: pending?.nonce,
        launcherProcess: processIdentity(process.pid),
        ref,
        cwd: sessionDir,
        bin,
        provenance: provenanceLine(provenance),
        mechanismPath: provenance.mechanismPath,
        mechanismPathIssue: provenance.mechanismPathIssue,
        mechanismVersion: provenance.hostVersion,
        packagePath: provenance.packagePath,
        packageVersion: provenance.packageVersion,
        packageIssue: provenance.packageIssue,
        hostVersion: provenance.hostVersion,
        binaryPath: provenance.binaryPath,
        binaryVersion: provenance.binaryVersion,
        role: role ?? null,
        startedAt: new Date().toISOString(),
        // Session name, chat, and pane pid are learned after start — lift confirmation
        // puts them.
        sessionName: null,
        chatId: null,
        panePid: null,
        tmuxServer: CURSOR_TMUX_SERVER,
        turns: 0,
        last: null,
        // Address, task, and bus home — for the session hook: it hands off the
        // “turn ended” fingerprint, and there is no other way to address the record.
        home: runtimeHome,
        task: runtimeTask,
        address: runtimeAddress,
        // Lift argv is laid in the record: a human sees what the session was lifted with,
        // and cleanup sees what to stop.
        argv: plan.argv,
      },
      env,
    );
  });
  const undo = bindBeforeLaunch(
    runtimeHome,
    runtimeTask,
    runtimeAddress,
    plan.prelaunchBinding,
    plan.driverReservation,
  );
  const recordFile = sessionFile(ref, env);
  plan.liveSeat?.staged(recordFile, launchId);
  const publishOwned = (patch: Partial<CursorSessionRecord>, version: RecordVersion) =>
    locked(() => {
      const current = readSession(ref, env);
      const owner = taskExists(runtimeHome, runtimeTask)
        ? participantOf(readTask(runtimeHome, runtimeTask), runtimeAddress)
        : null;
      if (
        !current ||
        current.ref !== ref ||
        current.launchId !== launchId ||
        current.home !== runtimeHome ||
        current.task !== runtimeTask ||
        current.address !== runtimeAddress ||
        current.nativePersistNonce !== pending?.nonce ||
        !sameRecordVersion(version) ||
        (owner &&
          (owner.harness !== CURSOR ||
            owner.sessionRef !== ref ||
            owner.metadata.sessionRecord !== recordFile ||
            (owner.metadata.nativeLaunchId !== undefined && owner.metadata.nativeLaunchId !== launchId)))
      ) {
        throw new GateError('Cursor native creation/publication changed its exact owner generation');
      }
      writeSession({ ...current, ...patch }, env);
    });
  let lifted: Awaited<ReturnType<typeof liftSession>> | null = null;
  let nativeBin = bin,
    nativeArgv = plan.argv,
    nativeCwd = sessionDir,
    creationIssued = false,
    admitted = !plan.service;
  let launchEnv: NodeJS.ProcessEnv = { ...sessionEnv(env), [SESSION_ENV_VAR]: recordFile };
  let nativeId: string | null = null;
  let receipt: Parameters<typeof liftSession>[0]['receipt'];
  let bootstrap: RecordVersion | undefined;
  let acceptSession: Parameters<typeof liftSession>[0]['acceptSession'];
  try {
    await plan.service?.beforeStart(sessionFile(ref, env));
    const deliveredServers = (plan.mcpConfig as { mcpServers?: object } | null)?.mcpServers;
    const deliveredDeny = (plan.settings as { permissions?: { deny?: readonly unknown[] } } | null)?.permissions?.deny;
    const classified = classifiedDeliveredServers(deliveredServers, deliveredDeny);
    if (classified.length) {
      const hostRefusal = cursorHostMcpLiftRefusal(
        { bin },
        { mcpServers: deliveredServers },
        { permissions: { deny: deliveredDeny } },
        env,
      );
      if (hostRefusal) throw new GateError(hostRefusal);
    }
    approveOwnServer(bin, configDir, env, classified);
    if (plan.service) {
      const selected = wouldResolve(bin, launchEnv, sessionDir);
      if (!selected) throw new GateError('Cursor managed launch has no selected native wrapper');
      const launcher = recordVersion(realpathSync(selected)),
        directory = path.dirname(launcher.file);
      const wrapper = readFileSync(launcher.file, 'utf8');
      if (
        !wrapper.includes('NODE_BIN="$SCRIPT_DIR/node"') ||
        !wrapper.includes('exec -a "$0" "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"')
      ) {
        throw new GateError('Cursor managed launch requires its approved bundled runtime entry');
      }
      const executable = recordVersion(realpathSync(path.join(directory, 'node'))),
        bundle = recordVersion(realpathSync(path.join(directory, 'index.js')));
      const configured = nativeConfigRoot(launchEnv);
      if (!configured || !path.isAbsolute(configured))
        throw new GateError('Cursor managed launch requires its actual absolute native configuration root');
      const nativeRoot = realpathSync(configured);
      launchEnv = { ...launchEnv, CURSOR_CONFIG_DIR: nativeRoot, CURSOR_AGENT_TMUX_SERVER_NAME: CURSOR_TMUX_SERVER };
      nativeBin = launcher.file;
      nativeCwd = realpathSync(sessionDir);
      if (plan.argv[1] !== '--workspace' || realpathSync(plan.argv[2]!) !== nativeCwd)
        throw new GateError('Cursor persist workspace differs from its owned cwd');
      const assignment = cursorAssignment(pending!.nonce);
      nativeArgv = [...plan.argv.slice(0, -1), '--', assignment.argument];
      nativeArgv[2] = nativeCwd;
      if (typeof plan.argv.at(-1) !== 'string' || !freshPersistCommand(nativeArgv, nativeCwd, pending!.nonce))
        throw new GateError('Managed Cursor requires a fresh persist command');
      const persistedCommand = {
        launcher,
        executable,
        bundle,
        cwd: nativeCwd,
        argv: nativeArgv,
        nativeEnvironment: { CURSOR_CONFIG_DIR: nativeRoot, CURSOR_AGENT_TMUX_SERVER_NAME: CURSOR_TMUX_SERVER },
      };
      const storeDirectory = path.join(nativeRoot, 'chats', createHash('md5').update(nativeCwd).digest('hex'));
      const previousChats = new Set<string>();
      try {
        for (const name of readdirSync(storeDirectory)) previousChats.add(name.toLowerCase());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const file = recordFile + '.' + pending!.nonce + '.stderr';
      const assignmentFile = path.join(nativeCwd, assignment.file);
      if (realpathSync(path.dirname(assignmentFile)) !== path.dirname(assignmentFile))
        throw new GateError('Cursor assignment requires its canonical project directory');
      writeFileSync(assignmentFile, plan.argv.at(-1)!, { flag: 'wx', mode: 0o600 });
      bootstrap = recordVersion(assignmentFile);
      const stagedVersion = recordVersion(recordFile);
      receipt = {
        file,
        fd: openSync(file, 'wx+', 0o600),
        beforeSpawn() {
          publishOwned(
            {
              argv: nativeArgv,
              nativeBootstrap: bootstrap,
              nativeCommand: persistedCommand,
              nativeCreationPending: pending,
            },
            stagedVersion,
          );
          creationIssued = true;
        },
      };
      acceptSession = async (observed) => {
        // The pending hook observation and its participant generation are read under the same task lock.
        const { version, current, owner } = locked(() => ({
          version: recordVersion(recordFile),
          current: readSession(ref, env),
          owner: taskExists(runtimeHome, runtimeTask)
            ? participantOf(readTask(runtimeHome, runtimeTask), runtimeAddress)
            : null,
        }));
        const id = observed.chatId;
        if (
          !id ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
          previousChats.has(id) ||
          !observed.panePid ||
          !current ||
          current.chatId != null ||
          !recordOf(current.nativeStartEvidence) ||
          current.nativeStartEvidence.harness !== 'cursor' ||
          current.nativeStartEvidence.nativeId !== id
        )
          return false;
        if (
          !isDeepStrictEqual(current.nativeCommand, persistedCommand) ||
          !isDeepStrictEqual(current.nativeCreationPending, pending) ||
          current.nativeCreationEvidence !== undefined
        ) {
          throw new GateError('Cursor native command or creator changed before active publication');
        }
        if (owner?.metadata.sessionId && owner.metadata.sessionId !== id)
          throw new GateError('Cursor native creation/publication changed its exact owner generation');
        const process = processIdentity(observed.panePid);
        if (
          !process ||
          !isDeepStrictEqual(current.nativeStartEvidence.process, process) ||
          (await processExecutable(process)) !== executable.file ||
          !sameRecordVersion(launcher) ||
          !sameRecordVersion(executable) ||
          !sameRecordVersion(bundle)
        )
          return false;
        const file = path.join(storeDirectory, id, 'store.db');
        try {
          let walk = nativeRoot;
          for (const part of path.relative(nativeRoot, file).split(path.sep)) {
            walk = path.join(walk, part);
            const entry = lstatSync(walk);
            if (
              entry.isSymbolicLink() ||
              (globalThis.process.getuid && entry.uid !== globalThis.process.getuid()) ||
              (entry.mode & 0o022) !== 0
            )
              return false;
          }
          const database = lstatSync(file);
          if (!database.isFile() || database.size < 16 || realpathSync(file) !== file) return false;
          const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const opened = fstatSync(fd);
            if (opened.dev !== database.dev || opened.ino !== database.ino) return false;
            const header = Buffer.alloc(16);
            if (readSync(fd, header, 0, 16, 0) !== 16 || header.toString('binary') !== 'SQLite format 3\0')
              return false;
          } finally {
            closeSync(fd);
          }
          if (!(await processHasOpenFile(process, file)) || processState(process) !== 'alive') return false;
          return locked(() => {
            const publicationVersion = recordVersion(recordFile),
              latest = readSession(ref, env);
            const latestOwner = taskExists(runtimeHome, runtimeTask)
              ? participantOf(readTask(runtimeHome, runtimeTask), runtimeAddress)
              : null;
            // A completed turn changes only these observational fields; every admission/owner field stays fenced.
            if (
              !latest ||
              !isDeepStrictEqual(
                { ...current, turns: undefined, last: undefined },
                { ...latest, turns: undefined, last: undefined },
              ) ||
              !!owner !== !!latestOwner ||
              owner?.id !== latestOwner?.id ||
              owner?.metadata.sessionId !== latestOwner?.metadata.sessionId ||
              owner?.metadata.nativeLaunchId !== latestOwner?.metadata.nativeLaunchId
            ) {
              throw new GateError('Cursor native creation/publication changed its exact owner generation');
            }
            let walk = nativeRoot;
            for (const part of path.relative(nativeRoot, file).split(path.sep)) {
              walk = path.join(walk, part);
              const entry = lstatSync(walk);
              if (
                entry.isSymbolicLink() ||
                (globalThis.process.getuid && entry.uid !== globalThis.process.getuid()) ||
                (entry.mode & 0o022) !== 0
              )
                return false;
            }
            const latestDatabase = lstatSync(file);
            if (
              !latestDatabase.isFile() ||
              latestDatabase.dev !== database.dev ||
              latestDatabase.ino !== database.ino ||
              latestDatabase.size < 16 ||
              realpathSync(file) !== file ||
              processState(process) !== 'alive' ||
              !sameRecordVersion(launcher) ||
              !sameRecordVersion(executable) ||
              !sameRecordVersion(bundle)
            )
              return false;
            const pane = findSession(observed.name, { env });
            if (
              persistStartedName(receipt!.fd) !== observed.name ||
              !pane?.managed ||
              pane.chatId !== id ||
              pane.panePid !== process.pid ||
              pane.hash !== observed.hash ||
              pane.created !== observed.created
            )
              return false;
            publishOwned(
              {
                chatId: id,
                boundAt: new Date().toISOString(),
                sessionName: pane.name,
                panePid: pane.panePid,
                workspaceHash: pane.hash,
                nativeCreationPending: undefined,
                nativeCreationEvidence: {
                  kind: 'cursor-persist',
                  launchId,
                  nonce: pending!.nonce,
                  sessionName: pane.name,
                  nativeId: id,
                  cwd: nativeCwd,
                  launcher,
                },
                nativeAdmission: { harness: 'cursor', nativeStore: file, nativeId: id, process },
                nativeAdmissionEvidence: {
                  kind: 'cursor-persist',
                  method: 'persist',
                  source: 'sessionStart',
                  nativeStore: file,
                  nativeId: id,
                  process,
                  executable,
                  launcher,
                  bundle,
                },
                nativeAdmissionUnknown: undefined,
              },
              publicationVersion,
            );
            nativeId = id;
            return true;
          });
        } catch (error) {
          if (error instanceof GateError || !sameRecordVersion(version)) throw error;
          return false;
        }
      };
    }
    plan.liveSeat?.starting();
    lifted = await liftSession({
      ref,
      bin: nativeBin,
      argv: nativeArgv,
      cwd: nativeCwd,
      env,
      // The session mark goes into the session's own environment, and AFTER the strip:
      // `SESSION_ENV_VAR` is in the drop list, so an ancestor's mark would otherwise survive it.
      launchEnv,
      task: runtimeTask,
      address: runtimeAddress,
      // The `awaitOptions` wait form is one contract — `{tries, delayMs}`: the seam comes from the
      // caller, and a second form of our own would silently ignore a foreign one.
      ...(awaitOptions ?? {}),
      acceptSession,
      receipt,
    });
    const observed = lifted.session;
    const publishNativeObservation = () => {
      const version = recordVersion(sessionFile(ref, env));
      const current = readSession(ref, env);
      if (
        current?.ref !== ref ||
        current.home !== runtimeHome ||
        current.task !== runtimeTask ||
        current.address !== runtimeAddress ||
        current.launchId !== launchId
      ) {
        throw new GateError(`Cursor launch ${ref} changed ownership before native publication`);
      }
      const publishObservation = (patch: Partial<CursorSessionRecord>) => {
        if (!sameRecordVersion(version))
          throw new GateError(`Cursor launch ${ref} record changed before native observation publication`);
        writeSession({ ...current, ...patch }, env);
      };
      if (observed) {
        if (plan.service && (!nativeId || current.chatId !== nativeId || observed.chatId !== nativeId)) {
          throw (
            lifted!.failure ??
            new GateError(`Cursor launch ${ref} did not confirm its observed chat through the owned native hook`)
          );
        }
        publishObservation({
          sessionName: observed.name,
          chatId: observed.chatId,
          panePid: observed.panePid,
          workspaceHash: observed.hash,
          launchPane: lifted!.launchPane,
          ...(!current.nativeAdmission
            ? {
                nativeAdmissionUnknown: {
                  harness: 'cursor',
                  nativeId: observed.chatId,
                  reason: 'persist observation does not establish the native account store or captured process birth',
                },
              }
            : {}),
        });
      } else publishObservation({ launchPane: lifted!.launchPane });
    };
    if (taskExists(runtimeHome, runtimeTask)) withTaskLock(runtimeHome, runtimeTask, publishNativeObservation);
    else publishNativeObservation();
    if (!lifted.ok)
      throw (
        lifted.failure ??
        new GateError(
          `${bin}: persist session did not lift (${lifted.error}) — nothing to lift ${who} with.${launchFailNote}${deadNote}`,
        )
      );
    const { name, chatId } = observed!;
    persist(name, 'alive', chatId);
    if (plan.service) {
      if (!chatId) throw new GateError('Cursor did not name the actual native chat id for its shared HTTP client');
      await plan.service.realize(chatId);
      const client = readPrivate(plan.service.credentialFile);
      admitted =
        recordOf(client) &&
        recordOf(client.nativeBinding) &&
        client.nativeBinding.kind === 'cursor' &&
        client.nativeBinding.state === 'bound' &&
        client.nativeBinding.sessionId === chatId;
      if (!admitted)
        throw new GateError(
          'Cursor owned native client is still pending; no replacement credential or spawn is permitted',
        );
    }
    return { output: `persist session ${name} · chat ${chatId}`, session: name, seen: lifted };
  } catch (error) {
    const owned = {
      sessionId: plan.service ? nativeId : (lifted?.session?.chatId ?? null),
      session: !plan.service || nativeId ? (lifted?.session?.name ?? null) : null,
    };
    return revokeFailedPointerLaunch(plan, error, owned, undo, async () => {
      if (plan.service && creationIssued && !admitted)
        throw new GateError(
          `Cursor native creation/admission is unresolved; retained primary record and owned pane: ${recordFile}`,
        );
      const participantState = () => {
        const p = taskExists(runtimeHome, runtimeTask)
          ? participantOf(readTask(runtimeHome, runtimeTask), runtimeAddress)
          : null;
        return [
          p?.harness,
          p?.sessionRef,
          p?.metadata.sessionRecord,
          p?.metadata.nativeLaunchId,
          p?.metadata.sessionId,
        ];
      };
      const { current, version, participant } = locked(() => {
        const version = recordVersion(sessionFile(ref, env)),
          current = readSession(ref, env);
        const participant = participantState();
        const retired = undo(owned, 'check');
        if (
          current?.ref !== ref ||
          current.home !== runtimeHome ||
          current.task !== runtimeTask ||
          current.address !== runtimeAddress ||
          current.launchId !== launchId ||
          !sameRecordVersion(version) ||
          (plan.service &&
            taskExists(runtimeHome, runtimeTask) &&
            (participant[0] !== CURSOR ||
              participant[1] !== ref ||
              (!retired && participant[2] !== sessionFile(ref, env))))
        )
          throw new GateError(`Cursor launch ${ref} changed ownership before cleanup`);
        return { current, version, participant };
      });
      if (lifted?.paneStarted) {
        const observed = lifted.session;
        if (!observed || !current.sessionName || !current.chatId || current.chatId !== observed.chatId) {
          throw new GateError(`Cursor launch ${ref} has no confirmed owned native identity; cleanup is unknown`);
        }
        const fresh = readTmuxSessions({ server: current.tmuxServer || CURSOR_TMUX_SERVER, env });
        if (fresh.missing) throw new GateError(fresh.missing);
        const native = fresh.sessions!.find((session) => session.name === current.sessionName);
        if (
          native &&
          (native.chatId !== current.chatId ||
            native.panePid !== current.panePid ||
            native.hash !== current.workspaceHash)
        ) {
          throw new GateError(`Cursor launch ${ref} native identity changed; no cleanup issued`);
        }
        if (native) {
          const stopped = await stopSession(current, { bin: liveBin(current.bin, { env }), env });
          if (!stopped.stopped) {
            const reason = stopped.missing ?? ('said' in stopped ? stopped.said : null) ?? 'stop refused';
            throw new GateError(`Cursor launch ${ref} did not confirm native cleanup: ${reason}`);
          }
        }
        const after = readTmuxSessions({ server: current.tmuxServer || CURSOR_TMUX_SERVER, env });
        if (after.missing || after.sessions!.some((session) => session.name === current.sessionName)) {
          throw new GateError(
            `Cursor launch ${ref} native exit is unknown: ${after.missing ?? 'session still present'}`,
          );
        }
      }
      locked(() => {
        if (!sameRecordVersion(version) || !isDeepStrictEqual(participantState(), participant)) {
          throw new GateError(`Cursor launch ${ref} changed ownership during native cleanup; replacement retained`);
        }
        undo(owned);
        dropSession(ref, env);
      });
      plan.liveSeat?.stopped();
    });
  } finally {
    if (receipt) {
      closeSync(receipt.fd);
      rmSync(receipt.file, { force: true });
    }
    if (!creationIssued && bootstrap && sameRecordVersion(bootstrap)) rmSync(bootstrap.file);
  }
}

/** Binary path as of NOW. Lift pins the version by resolving the symlink, but the binary updates
 * itself between turns and the old versioned directory vanishes, so stop resolves afresh. */
export function liveBin(recorded: string | null | undefined, { env = process.env } = {}) {
  // Search WITHOUT a version probe: `resolveToolBin` asks `--version` with a 15 s ceiling, and
  // Stopping needs the executable without repeating the launch-time telemetry probe.
  const found = findCursorBin({ env });
  if (!found?.path) return recorded;
  try {
    return realpathSync(found.path);
  } catch {
    return found.path;
  }
}

// What is said about lift after success. This is not a refuse: the participant is
// lifted, and can be found by persist-session name and by chat id.
function saidLiftoff({ output }: Pick<LibSpawnResult, 'output'>) {
  if (output) info(output);
}

// Empty git repository of the sandbox: without it `.cursor/mcp.json` is not read at all, and the
// reviewer would be left without the bus. No commits — the condition is a repository, not a history.
function initGit(dir: string) {
  if (existsSync(path.join(dir, '.git'))) return;
  run('git', ['init', '-q', dir], { encoding: 'utf8' });
}

export function assertMcpRoot(dir: string) {
  const root = run('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  if (root.status !== 0 || realpathSync(root.stdout.trim()) !== realpathSync(dir)) {
    throw new GateError('Cursor MCP isolation requires the launch directory to be its own Git root');
  }
}

// Host pairs use the measured `Mcp(server:tool)` spelling. The bus is never denied.
export function mcpDenyTools(tools: readonly HostMcpTool[]): string[] {
  const tokens: string[] = [];
  for (const entry of tools) {
    const server = entry?.server;
    const tool = entry?.tool;
    if (!server || !tool || server === PROMPTOBUS_SERVER) continue;
    if (!MCP_DENY_PART.test(server) || !MCP_DENY_PART.test(tool)) {
      throw new GateError(`Cursor cannot spell a mechanical MCP deny for "${server}" / "${tool}"`);
    }
    const token = `Mcp(${server}:${tool})`;
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

// Enable only a delivered server that a deny token names. Home MCP names are not an input.
export function classifiedDeliveredServers(
  servers: object | null | undefined,
  deny: readonly unknown[] | null | undefined,
): string[] {
  const delivered = new Set(Object.keys(servers ?? {}).filter((name) => name && name !== PROMPTOBUS_SERVER));
  const found: string[] = [];
  for (const entry of deny ?? []) {
    if (typeof entry !== 'string') continue;
    const match = MCP_DENY_TOKEN.exec(entry);
    if (!match || !delivered.has(match[1]) || found.includes(match[1])) continue;
    found.push(match[1]);
  }
  return found.sort();
}

// Same name in the delivered fragment and the home file. The project entry is not removed.
export function classifiedHomeCollisionRefusal(
  servers: object | null | undefined,
  deny: readonly unknown[] | null | undefined,
  shadowed: readonly string[],
): string | null {
  const hit = classifiedDeliveredServers(servers, deny).filter((name) => shadowed.includes(name));
  if (!hit.length) return null;
  return (
    `Cursor classified host MCP server ${hit.join(', ')} matches a home MCP server of the same name. ` +
    'The lift is not started; the project entry stays, the home file is not changed, and the server is not enabled.'
  );
}

function measuredDenyVersion(version: string | null): boolean {
  return version !== null && (MCP_DENY_MEASURED_VERSIONS as readonly string[]).includes(version);
}

function nativeConfigRoot(env: NodeJS.ProcessEnv): string | null {
  if (env.CURSOR_CONFIG_DIR) return env.CURSOR_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'cursor');
  if (env.HOME) return path.join(env.HOME, '.cursor');
  return null;
}

const NATIVE_MCP_UNREADABLE =
  'Cursor classified host MCP lift cannot read the native MCP configuration. ' +
  'The lift is not started, and that file is not changed.';

// ENOENT is an empty native set. Malformed or unreadable refuses; this read never writes the file.
function nativeMcpServerNames(env: NodeJS.ProcessEnv): { names: string[] } | { refusal: string } {
  const nativeRoot = nativeConfigRoot(env);
  if (!nativeRoot || !path.isAbsolute(nativeRoot)) {
    return {
      refusal:
        'Cursor classified host MCP lift requires an absolute native configuration root. The lift is not started.',
    };
  }
  let text: string;
  try {
    text = readFileSync(path.join(nativeRoot, 'mcp.json'), 'utf8');
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
    if (code === 'ENOENT') return { names: [] };
    return { refusal: NATIVE_MCP_UNREADABLE };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { refusal: NATIVE_MCP_UNREADABLE };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { refusal: NATIVE_MCP_UNREADABLE };
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined) return { names: [] };
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { refusal: NATIVE_MCP_UNREADABLE };
  return { names: Object.getOwnPropertyNames(servers).sort() };
}

export function cursorHostMcpLiftRefusal(
  tool: { bin?: string; version?: string | null },
  mcpConfig: unknown,
  settings: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const servers = (mcpConfig as { mcpServers?: object } | null)?.mcpServers;
  const deny = (settings as { permissions?: { deny?: readonly unknown[] } } | null)?.permissions?.deny;
  if (!classifiedDeliveredServers(servers, deny).length) return null;
  const native = nativeMcpServerNames(env);
  if ('refusal' in native) return native.refusal;
  const collision = classifiedHomeCollisionRefusal(servers, deny, native.names);
  if (collision) return collision;
  const reported =
    typeof tool?.version === 'string' && tool.version.trim()
      ? tool.version.trim()
      : tool?.bin
        ? cursorVersion(tool.bin, env)
        : null;
  if (measuredDenyVersion(reported)) return null;
  return (
    `Cursor pointwise enable of a classified host MCP server is measured only on ${CURSOR_TOOL} ${MCP_DENY_MEASURED_VERSIONS.join(' and ')}; ` +
    `this binary reported ${reported ?? 'no version'}. The lift is not started.`
  );
}

const REUSE_CHANGED =
  'Cursor reviewer reuse refuses a changed external MCP classification. ' +
  'Stop the reviewer and start a new lift before sending a diff.';
const REUSE_UNKNOWN =
  'Cursor reviewer reuse refuses an unreadable external MCP classification. ' +
  'Stop the reviewer and start a new lift before sending a diff.';

function strictMcpPairs(deny: readonly unknown[] | null | undefined): string[] | null {
  const pairs: string[] = [];
  for (const entry of deny ?? []) {
    if (typeof entry !== 'string') return null;
    if (!entry.startsWith('Mcp(')) continue;
    if (!MCP_DENY_TOKEN.test(entry)) return null;
    if (!pairs.includes(entry)) pairs.push(entry);
  }
  return pairs.sort();
}

function externalServerNames(servers: object): string[] {
  return Object.getOwnPropertyNames(servers)
    .filter((name) => name !== PROMPTOBUS_SERVER)
    .sort();
}

function readLaunchJson(file: string): { status: 'absent' } | { status: 'bad' } | { status: 'ok'; value: unknown } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
    return code === 'ENOENT' ? { status: 'absent' } : { status: 'bad' };
  }
  try {
    return { status: 'ok', value: JSON.parse(text) };
  } catch {
    return { status: 'bad' };
  }
}

// Compare the fresh enable set with the private mcp.json and cli.json already written for this reviewer.
// Absent or unreadable files are not a bus-only proof. The refusal names no file body.
export function cursorReuseClassificationRefusal(
  freshMcp: unknown,
  freshSettings: unknown,
  mcpPath: string | null | undefined,
  cliPath: string | null | undefined,
): string | null {
  const freshServers = (freshMcp as { mcpServers?: object } | null)?.mcpServers;
  const freshDeny = (freshSettings as { permissions?: { deny?: readonly unknown[] } } | null)?.permissions?.deny;
  const freshExternal = classifiedDeliveredServers(freshServers, freshDeny);
  const freshPairs = strictMcpPairs(freshDeny);
  if (!freshPairs || !mcpPath || !cliPath) return REUSE_UNKNOWN;
  const mcpFile = readLaunchJson(mcpPath);
  const cliFile = readLaunchJson(cliPath);
  if (mcpFile.status !== 'ok') return REUSE_UNKNOWN;
  if (cliFile.status !== 'ok') return REUSE_UNKNOWN;
  const mcpValue = mcpFile.value;
  const cliValue = cliFile.value;
  if (!mcpValue || typeof mcpValue !== 'object' || Array.isArray(mcpValue)) return REUSE_UNKNOWN;
  if (!cliValue || typeof cliValue !== 'object' || Array.isArray(cliValue)) return REUSE_UNKNOWN;
  const diskServers = (mcpValue as { mcpServers?: unknown }).mcpServers;
  const diskDeny = (cliValue as { permissions?: { deny?: unknown } }).permissions?.deny;
  if (!diskServers || typeof diskServers !== 'object' || Array.isArray(diskServers)) return REUSE_UNKNOWN;
  if (!Array.isArray(diskDeny)) return REUSE_UNKNOWN;
  const diskPairs = strictMcpPairs(diskDeny);
  if (!diskPairs) return REUSE_UNKNOWN;
  const sameServers = externalServerNames(diskServers).join('\0') === freshExternal.join('\0');
  const samePairs = diskPairs.join('\0') === freshPairs.join('\0');
  return sameServers && samePairs ? null : REUSE_CHANGED;
}

// Pointwise enable. Classified lifts fail closed on exit or timeout and name the server.
// A bus-only lift keeps the previous behaviour: an enable failure does not stop it.
function approveOwnServer(bin: string, dir: string, env: NodeJS.ProcessEnv, servers: readonly string[] = []) {
  const check = servers.length > 0;
  for (const name of [PROMPTOBUS_SERVER, ...servers]) {
    const result = run(bin, ['mcp', 'enable', name], { cwd: dir, env, encoding: 'utf8' });
    if (!check || (!result.error && !result.signal && result.status === 0)) continue;
    const timedOut = result.error && 'code' in result.error && result.error.code === 'ETIMEDOUT';
    const why = timedOut
      ? 'timed out'
      : result.error
        ? result.error.message
        : result.signal
          ? `signal ${result.signal}`
          : `exit ${result.status}`;
    throw new GateError(`Cursor mcp enable ${name} failed (${why}); the lift is not started.`);
  }
}

// --- stop ---------------------------------------------------------------------------

/** Stop a session. **It returns AFTER the harness no longer HAS the session.** Reap covers two kinds
 * of process: tool children of a running turn, and the `worker-server` orphan that outlives a normal end. */
async function stop(ref: string, waitOptions: Parameters<typeof stopSession>[1] = undefined) {
  const deadline = Date.now() + (waitOptions?.timeoutMs ?? STOP_TIMEOUT_MS);
  const revision = sessionRevision(ref);
  const record = readSession(ref);
  if (!record) return { ok: true, stopped: false, note: `no session «${ref}» in the Cursor registry` };
  const id = record.sessionName ?? record.chatId ?? ref;
  const changed = () => !revision || sessionRevision(ref) !== revision;
  if (changed())
    return { ok: false, stopped: false, note: `persist session ${id} registry revision changed; record retained` };
  const done = await stopSession(record, {
    bin: liveBin(record.bin, waitOptions ?? {}),
    ...(waitOptions ?? {}),
    timeoutMs: Math.max(0, deadline - Date.now()),
  });
  if (changed())
    return {
      ok: false,
      stopped: false,
      note: `persist session ${id} registry revision changed during Stop; record retained`,
    };
  if (done.missing)
    return { ok: false, stopped: false, note: `${done.missing} — persist session ${id} was not stopped` };
  const reaped = [
    done.kids.length ? `reaped tool children: ${done.kids.length}` : null,
    done.orphans.length ? `reaped orphans: ${done.orphans.length}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const tail = reaped ? `, ${reaped}` : '';
  if (Date.now() >= deadline)
    return { ok: false, stopped: false, note: `persist session ${id} final absence deadline elapsed; record retained` };
  const after = await readTmuxSessionsAsync({
    server: record.tmuxServer || CURSOR_TMUX_SERVER,
    env: waitOptions?.env,
    timeoutMs: Math.max(0, deadline - Date.now()),
    deadlineAt: deadline,
  });
  if (changed())
    return {
      ok: false,
      stopped: false,
      note: `persist session ${id} registry revision changed during Stop; record retained`,
    };
  if (Date.now() >= deadline)
    return { ok: false, stopped: false, note: `persist session ${id} final absence deadline elapsed; record retained` };
  if (after.sessions === null)
    return { ok: false, stopped: false, note: `${after.missing} — persist session ${id} Stop unconfirmed` };
  if (after.sessions.some((session) => session.name === record.sessionName)) {
    // Stop ran with nothing to confirm it. The record is not dropped: directory cleanup follows
    // this outcome, and the session must not be declared stopped.
    return {
      ok: false,
      stopped: false,
      attempted: true,
      note: `persist session ${id} did not leave the tmux server after agent persist stop${tail}`,
    };
  }
  const current = readSession(ref);
  if (
    !current ||
    current.sessionName !== record.sessionName ||
    current.chatId !== record.chatId ||
    current.panePid !== record.panePid ||
    current.workspaceHash !== record.workspaceHash ||
    current.launchId !== record.launchId
  ) {
    return {
      ok: false,
      stopped: false,
      note: `persist session ${id} registry identity changed during Stop; record retained`,
    };
  }
  dropSession(ref);
  return {
    ok: true,
    stopped: true,
    note: done.stopped
      ? `persist session ${id} stopped, record dropped${tail}`
      : `session ${id} closed — the persist session was already gone, record dropped${tail}`,
  };
}

export function cursorUnprovenHookEvents(hooks: unknown) {
  return Object.keys(hooks ?? {}).filter(
    (event) => KNOWN_HOOK_EVENTS.includes(event) && !PROVEN_HOOK_EVENTS.includes(event),
  );
}

export function assertCursorHookEvents(hooks: unknown) {
  const unknown = Object.keys(hooks ?? {}).filter((event) => !KNOWN_HOOK_EVENTS.includes(event));
  if (unknown.length) {
    throw new GateError(
      `install: unknown Cursor hook event ${unknown.map((event) => `"${event}"`).join(', ')} — known: ${KNOWN_HOOK_EVENTS.join(', ')}`,
    );
  }
}

/** Cursor driver. `attach: false` — no user attach to a foreign session; not to be confused with a
 * PERSON entering. `activation: 'push'` — text is injected into the live session, queueing if busy. */
export const cursorDriver = {
  installHooks: {
    rel: path.join(CURSOR_DIR, 'hooks.json'),
    skillsRel: CURSOR_SKILLS_REL,
    style: 'flat',
    busEvent: 'postToolUse',
    guardEvents: [GUARD_HOOK_EVENT],
    validate(hooks) {
      assertCursorHookEvents(hooks);
      return cursorUnprovenHookEvents(hooks);
    },
    wrap: (doc, hooks) => ({ ...doc, version: doc.version === undefined ? HOOKS_VERSION : doc.version, hooks }),
  },
  checkoutAssignment(checkout, files) {
    const directory = path.join(checkout, CURSOR_DIR);
    if (!files.some((file) => path.resolve(file.path).startsWith(directory + path.sep))) return null;
    return {
      path: path.join(directory, 'promptobus-assignment.md'),
      exclude: { owner: 'promptobus', key: 'pb-cursor-assignment', pattern: '/.cursor/promptobus-*.md' },
    };
  },
  reporterQuestion: askCursorReporter,
  id: CURSOR,
  capabilities: {
    spawn: true,
    attach: false,
    workerLift: true,
    reviewerLift: true,
    teamleadLift: false,
    reporterLift: false,
    approverLift: true,
    launchReservation: false,
    managedHttp: true,
    activation: 'push',
    inspect: true,
    stop: true,
    denyTools: true,
    mcpDenyTools: true,
    systemPrompt: true,
    sessionList: true,
    enter: true,
  },
  options: {
    tool: CURSOR_TOOL,
    effortLevels: EFFORT_LEVELS,
    permissionModes: PERMISSION_MODES,
    defaultPermissionMode: DEFAULT_PERMISSION_MODE,
    defaultModel: DEFAULT_MODEL,
    denyTools: REVIEWER_DENY,
    provenVersion: PROVEN_CURSOR_VERSION,
    // The channel is an injection into a live session, not a socket and not a new process: this
    // driver's `endpoint` is no socket, and a stand-in suite channel has nothing to replace.
    knockChannel: 'inject',
    identityVar: 'CURSOR_CONVERSATION_ID',
    mcpIdentity: { recordVar: SESSION_ENV_VAR, idField: 'chatId' },
    nativeBindingField: 'sessionId' as const,
    managedBindingMode: 'hook' as const,
    managedStartHook: { event: 'sessionStart', idField: 'conversation_id' },
    envDrop: SESSION_ENV_DROP,
    // Utilities without which the driver will not lift a session. The driver declares the name and
    // does the resolve and version check itself — the host knows nothing about harness utilities.
    utils: [TMUX_UTIL],
    // Cursor does not read a Claude Code skills plugin. The canon travels as `.cursor/skills` files
    // that `prepare` copies into the participant directory, not through this flag.
    skillsDir: false,
    selectedContext: true,
    approverMcpBoundary: true,
    // Everything this driver writes sits under `.cursor/`, so that is where a launch path stops
    // being the working directory. Git is asked about those files, not about the directory.
    launchDirs: [CURSOR_DIR],
  },
  phrases: PHRASES,
  // Availability of the ACCOUNT, asked before any session exists — a different question with a
  // different lifetime, so it lives in its own module. The tool name is handed to it, not repeated.
  availability: cursorAvailability(CURSOR_TOOL),
  roleRefusal,
  reviewMcpLaunchRefusal: (tool: LibToolBin, plan: LibLaunchPlan | undefined, env: NodeJS.ProcessEnv) =>
    cursorHostMcpLiftRefusal(tool, plan?.mcpConfig, plan?.settings, env),
  reviewMcpReuseRefusal: (plan: LibLaunchPlan) => {
    const cliPath = plan.files.find((file) => file.path.endsWith(`${path.sep}.cursor${path.sep}cli.json`))?.path;
    return cursorReuseClassificationRefusal(plan.mcpConfig, plan.settings, plan.mcpConfigPath, cliPath);
  },
  prepare,
  mcpDenyTools,
  replaceMcpServers,
  managedHttpServer: ({ url, tokenVariable }) => ({
    type: 'http',
    url,
    headers: { Authorization: `Bearer ${'${env:' + tokenVariable + '}'}` },
  }),
  verifyManagedNativeAdmission: async ({
    record,
    nativeId,
    nativeStore,
    process: proc,
    launchId,
    observeCurrentProcess,
  }) => {
    const evidence = record.nativeAdmissionEvidence,
      command = record.nativeCommand,
      creator = record.nativeCreationEvidence,
      start = record.nativeStartEvidence;
    const correlated =
      recordOf(command) &&
      recordOf(creator) &&
      recordOf(evidence) &&
      ((creator.kind === 'cursor-create-chat' &&
        creator.exitCode === 0 &&
        evidence.kind === creator.kind &&
        evidence.method === 'create-chat' &&
        Array.isArray(command.argv) &&
        command.argv[0] === 'persist' &&
        command.argv[1] === '--resume' &&
        command.argv[2] === nativeId) ||
        (creator.kind === 'cursor-persist' &&
          evidence.kind === creator.kind &&
          evidence.method === 'persist' &&
          creator.launchId === launchId &&
          typeof command.cwd === 'string' &&
          freshPersistCommand(command.argv, command.cwd, creator.nonce) &&
          creator.nonce === record.nativePersistNonce &&
          record.tmuxServer === CURSOR_TMUX_SERVER &&
          recordOf(command.nativeEnvironment) &&
          command.nativeEnvironment.CURSOR_AGENT_TMUX_SERVER_NAME === CURSOR_TMUX_SERVER &&
          isDeepStrictEqual(command.argv, record.argv) &&
          typeof creator.sessionName === 'string' &&
          /^cursor-[a-z0-9-]+$/.test(creator.sessionName) &&
          creator.sessionName === record.sessionName &&
          record.panePid === proc?.pid &&
          record.workspaceHash === workspaceHash(command.cwd) &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nativeId)));
    if (
      !nativeStore ||
      !proc ||
      !recordOf(command) ||
      !recordOf(command.executable) ||
      typeof command.executable.file !== 'string' ||
      typeof command.executable.version !== 'string' ||
      !recordOf(command.launcher) ||
      typeof command.launcher.file !== 'string' ||
      typeof command.launcher.version !== 'string' ||
      !recordOf(command.bundle) ||
      typeof command.bundle.file !== 'string' ||
      typeof command.bundle.version !== 'string' ||
      !sameRecordVersion(command.executable as { file: string; version: string }) ||
      !sameRecordVersion(command.launcher as { file: string; version: string }) ||
      !sameRecordVersion(command.bundle as { file: string; version: string }) ||
      !recordOf(command.nativeEnvironment) ||
      typeof command.nativeEnvironment.CURSOR_CONFIG_DIR !== 'string' ||
      !path.isAbsolute(command.nativeEnvironment.CURSOR_CONFIG_DIR) ||
      typeof command.cwd !== 'string' ||
      !path.isAbsolute(command.cwd) ||
      !correlated ||
      !recordOf(creator) ||
      creator.nativeId !== nativeId ||
      creator.cwd !== command.cwd ||
      !isDeepStrictEqual(creator.launcher, command.launcher) ||
      !recordOf(start) ||
      start.harness !== 'cursor' ||
      start.nativeId !== nativeId ||
      !isDeepStrictEqual(start.process, proc) ||
      !recordOf(evidence) ||
      evidence.source !== 'sessionStart' ||
      evidence.nativeStore !== nativeStore ||
      evidence.nativeId !== nativeId ||
      !isDeepStrictEqual(evidence.process, proc) ||
      !isDeepStrictEqual(evidence.executable, command.executable) ||
      !isDeepStrictEqual(evidence.launcher, command.launcher) ||
      !isDeepStrictEqual(evidence.bundle, command.bundle) ||
      record.nativeCreationPending !== undefined
    ) {
      throw new Error('Managed Cursor requires its actual owned creator, native hook and current runtime generation');
    }
    const expected = path.join(
      command.nativeEnvironment.CURSOR_CONFIG_DIR,
      'chats',
      createHash('md5').update(path.resolve(command.cwd)).digest('hex'),
      nativeId,
      'store.db',
    );
    if (nativeStore !== expected || realpathSync(expected) !== expected)
      throw new Error('Managed Cursor database does not match its actual native storage selection');
    let file = command.nativeEnvironment.CURSOR_CONFIG_DIR;
    for (const part of path.relative(file, expected).split(path.sep)) {
      file = path.join(file, part);
      const entry = lstatSync(file);
      if (
        entry.isSymbolicLink() ||
        (globalThis.process.getuid && entry.uid !== globalThis.process.getuid()) ||
        (entry.mode & 0o022) !== 0
      ) {
        throw new Error('Managed Cursor database path is not owned durable native state');
      }
    }
    if (!lstatSync(expected).isFile()) throw new Error('Managed Cursor database is not a regular file');
    const fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(16);
      if (readSync(fd, header, 0, 16, 0) !== 16 || header.toString('binary') !== 'SQLite format 3\0')
        throw new Error('Managed Cursor database has no initialized SQLite storage');
    } finally {
      closeSync(fd);
    }
    if (observeCurrentProcess) {
      if ((await processExecutable(proc)) !== command.executable.file) {
        throw new Error(
          'Managed Cursor native process does not currently hold its durable database [stage: process executable]',
        );
      }
      if (!(await processHasOpenFile(proc, expected))) {
        throw new Error(
          'Managed Cursor native process does not currently hold its durable database [stage: open database]',
        );
      }
    }
  },
  isFreshManagedNativeAdmission: ({ record, nativeStore, process: proc }) =>
    nativeStore !== null &&
    proc !== null &&
    recordOf(record.nativeAdmissionEvidence) &&
    ['cursor-persist', 'cursor-create-chat'].includes(String(record.nativeAdmissionEvidence.kind)),
  verifyManagedAdmissionUnderLock: async ({
    record,
    nativeId,
    nativeStore,
    process: proc,
    env,
    deadline,
    stage,
    fresh,
  }) => {
    if (stage === 'lock-acquired') {
      if (proc && nativeStore && !(await processHasOpenFile(proc, nativeStore))) {
        throw new Error('Cursor durable native file proof changed while waiting for admission');
      }
      return;
    }
    const evidence = record.nativeAdmissionEvidence;
    if (fresh && recordOf(evidence) && evidence.kind === 'cursor-persist') {
      const { sessions } = await readTmuxSessionsAsync({
        server: CURSOR_TMUX_SERVER,
        env,
        deadlineAt: deadline,
      });
      const pane = sessions?.find((row) => row.name === record.sessionName);
      if (
        !pane?.managed ||
        pane.chatId !== nativeId ||
        pane.hash !== record.workspaceHash ||
        !proc ||
        pane.panePid !== proc.pid ||
        (await processStateAsync(proc)) !== 'alive' ||
        Date.now() >= deadline
      ) {
        throw new Error('Cursor persist pane changed or could not be confirmed before service admission');
      }
    }
  },
  bindManagedStart: ({
    home,
    task,
    launchId,
    nativeId,
    idField,
    file,
    published,
    participant,
    version,
    record,
    transcript: rawTranscript,
    nativeProcessEvidence: observed,
  }) => {
    if (
      observed &&
      (observed.version.file !== file ||
        !sameRecordVersion(observed.version) ||
        !recordOf(record.nativeCommand) ||
        !isDeepStrictEqual(record.nativeCommand.executable, observed.executable) ||
        !sameRecordVersion(observed.executable) ||
        processState(observed.process) !== 'alive')
    ) {
      throw new GateError('Cursor hook physical process evidence changed its exact owned generation');
    }
    const pendingPersist =
      recordOf(record.nativeCreationPending) && record.nativeCreationPending.command === 'persist'
        ? record.nativeCreationPending
        : null;
    const createdPersist =
      recordOf(record.nativeCreationEvidence) && record.nativeCreationEvidence.kind === 'cursor-persist';
    if (record.nativePersistNonce !== undefined) {
      if (!observed) return { published: false };
      if (participant?.metadata.nativeLaunchId !== undefined && participant.metadata.nativeLaunchId !== launchId)
        throw new GateError('Cursor hook launch owner changed');
      if (!pendingPersist && !createdPersist) throw new GateError('Cursor persist has not issued its owned launch');
      const start = { kind: 'native-hook', harness: CURSOR, nativeId, process: observed.process };
      if (
        (pendingPersist &&
          (pendingPersist.launchId !== launchId ||
            pendingPersist.nonce !== record.nativePersistNonce ||
            record[idField] != null ||
            record.nativeAdmission)) ||
        (createdPersist && (record[idField] !== nativeId || !record.nativeStartEvidence)) ||
        (record.nativeStartEvidence && !isDeepStrictEqual(record.nativeStartEvidence, start))
      ) {
        throw new GateError('Cursor hook changed its pending fresh launch observation');
      }
      if (!sameRecordVersion(version)) throw new GateError('Cursor pending hook record changed before publication');
      if (!record.nativeStartEvidence)
        writeJsonAtomic(file, { ...record, nativeStartEvidence: start }, { mode: 0o600 });
      return { published: false };
    }
    if (record[idField] && record[idField] !== nativeId) {
      throw new GateError('Managed native start disagrees with the owned native identity');
    }
    let transcript: string | null = null;
    if (typeof rawTranscript === 'string' && path.isAbsolute(rawTranscript)) {
      try {
        transcript = realpathSync(rawTranscript);
      } catch {
        /* A missing transcript is not native-store proof. */
      }
    }
    if (!sameRecordVersion(version)) throw new GateError('Managed native start record changed before publication');
    const next: Record<string, unknown> = {
      ...record,
      [idField]: nativeId,
      boundAt: record.boundAt ?? new Date().toISOString(),
      nativeStartEvidence: {
        kind: 'native-hook',
        harness: CURSOR,
        nativeId,
        transcript,
        ...(observed ? { process: observed.process } : {}),
      },
      ...(!record.nativeAdmission
        ? {
            nativeAdmissionUnknown: {
              harness: CURSOR,
              nativeId,
              reason: 'actual native store and process birth require owned launch readback',
            },
          }
        : {}),
    };
    if (!isDeepStrictEqual(record, next)) writeJsonAtomic(file, next, { mode: 0o600 });
    if (published && participant!.metadata.sessionId !== nativeId) {
      upsertParticipant(home, task, { ...participant!, metadata: { ...participant!.metadata, sessionId: nativeId } });
    }
    return { published };
  },
  proveManagedHookStart: async ({
    harness,
    home,
    task,
    address,
    ref,
    record: recordPath,
    launchId,
    deferTaskBinding,
    nativeId,
    event,
    hookParent,
    processExecutable: inspectExecutable,
    recordVersion: versionOf,
    sameRecordVersion: sameVersion,
    readPrivate: readPriv,
    logWarden: logWardenLine,
    withTaskLock: underTaskLock,
    taskExists: hasTask,
    bind,
  }) => {
    let published = bind({
      harness,
      home,
      task,
      address,
      ref,
      record: recordPath,
      launchId,
      nativeId,
      transcript: event.transcript_path,
      deferTaskBinding,
    }).published;
    const snapshot = () => {
      const read = () => ({ version: versionOf(recordPath), record: readPriv(recordPath) });
      return hasTask(home, task) ? underTaskLock(home, task, read) : read();
    };
    const initial = snapshot(),
      record = initial.record;
    let version = initial.version;
    const command = recordOf(record) && recordOf(record.nativeCommand) ? record.nativeCommand : null;
    if (
      !command ||
      !recordOf(command.executable) ||
      typeof command.executable.file !== 'string' ||
      typeof command.executable.version !== 'string' ||
      !recordOf(command.launcher) ||
      typeof command.launcher.file !== 'string' ||
      typeof command.launcher.version !== 'string' ||
      !recordOf(command.bundle) ||
      typeof command.bundle.file !== 'string' ||
      typeof command.bundle.version !== 'string' ||
      !sameVersion(command.executable as { file: string; version: string }) ||
      !sameVersion(command.launcher as { file: string; version: string }) ||
      !sameVersion(command.bundle as { file: string; version: string })
    )
      throw new Error('Cursor hook has no current approved native image chain');
    let observed: Awaited<ReturnType<typeof hookParent>> = null;
    for (let attempt = 0; ; attempt++) {
      const native = await hookParent('cursor-hook');
      const image = native && (await inspectExecutable(native));
      if (!native || image !== command.executable.file || (observed && !isDeepStrictEqual(observed, native))) {
        const reason = `Cursor sessionStart native process mismatch: ${JSON.stringify({ hookParentPid: globalThis.process.ppid, native, image })}`;
        if (home && hasTask(home, task)) logWardenLine(home, task, reason);
        throw new Error(reason);
      }
      observed = native;
      try {
        if (!sameVersion(version)) throw new Error('Cursor hook record changed during process observation');
        ({ published } = bind({
          harness,
          home,
          task,
          address,
          ref,
          record: recordPath,
          launchId,
          nativeId,
          transcript: event.transcript_path,
          deferTaskBinding,
          nativeProcessEvidence: {
            version,
            process: native,
            executable: { file: command.executable.file, version: command.executable.version },
          },
        }));
        break;
      } catch (error) {
        if (attempt || sameVersion(version) || !recordOf(record) || !record.nativePersistNonce) throw error;
        const next = snapshot(),
          latest = next.record;
        version = next.version;
        if (
          !recordOf(latest) ||
          !Number.isSafeInteger(latest.turns) ||
          Number(latest.turns) <= (Number(record.turns) || 0) ||
          !recordOf(latest.last) ||
          latest.last.session !== nativeId ||
          !isDeepStrictEqual({ ...record, turns: null, last: null }, { ...latest, turns: null, last: null })
        )
          throw error;
      }
    }
    const current = readPriv(recordPath);
    const ready = recordOf(current) && recordOf(current.nativeAdmission);
    return { published, ready: Boolean(ready) };
  },
  normalizeTool,
  spawn,
  saidLiftoff,
  inspect,
  stop,
  activate,
  renderNotification,
  stallRoute,
  registerWake,
  sayForeignWrite,
  checkWake,
  sessionEnv,
  optionRefusal,
  shadowedUserServers,
} satisfies LibDriver;
