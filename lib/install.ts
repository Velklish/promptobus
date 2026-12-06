// What the installer knows and never writes.
// [guides/install.md#what-the-installer-knows-and-never-writes](../docs/guides/install.md#what-the-installer-knows-and-never-writes)

import {
  accessSync,
  lstatSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import {
  writeInstallFile,
  clearInstallStage,
  type InstallStaging,
  type Evidence,
  standaloneOperation,
  retryEvidence,
  physicalFile,
  installEvidence,
  verifyInstallEvidence,
} from './install-files.js';
import {
  OWNER_MARKER,
  OWNER_LOCK,
  OWNER_PREVIOUS,
  inspectStandaloneRoot,
  runInstallTransaction,
} from './install-ownership.js';
import { inspectGitExclude, applyGitExclude } from './git-exclude.js';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { info, ok, warn } from './util.js';
import { hostOf } from './host.js';
import { GateError } from './store.js';
import { resolveCommand } from './exec.js';
import { HOST_CONFIG } from '../dist/host-index.js';
import { findHostRoot } from '../dist/standalone.js';
import { BUS_HOOK_EVENT, GUARD_HOOK_EVENT, GUARD_START_EVENT, guardHookCommand } from '../dist/hooks.js';
import { CLAUDE_SKILLS_REL, CURSOR_SKILLS_REL, CODEX_SKILLS_REL } from './drivers.js';

import type { PromptobusHost } from '../dist/index.js';
import type { CodexRootProfileDescriptor } from './root-launch.js';
import type { StandaloneRootProfileDescriptor } from './standalone-root.js';

export type InstallHarness = 'claude' | 'cursor' | 'codex';
export interface InstallTarget {
  readonly hooksRel: string;
  readonly skillsRel: string;
}
export interface PackageSkillFile {
  rel: string;
  abs: string;
  buffer: Uint8Array;
  text: string;
}
export interface PackageSkill {
  name: string;
  files: PackageSkillFile[];
}
export type InstallPlanHost = Pick<PromptobusHost, 'nodePath' | 'guardArgv' | 'busHookRel' | 'installManifestRel'>;
export interface InstallWrite {
  rel: string;
  abs: string;
  text: string | null;
  buffer?: Uint8Array | null;
  remove?: true;
}
interface PlannedWrite extends InstallWrite {
  foreign?: boolean;
}
export interface InstallPlan {
  writes: InstallWrite[];
  owned: Record<InstallHarness, string[]>;
  ownedSkills: Record<InstallHarness, string[]>;
  unproven: string[];
}
export interface InstallPlanOptions {
  rootProfile?: CodexRootProfileDescriptor | StandaloneRootProfileDescriptor;
}
export type HookIntentPlanOptions = InstallPlanOptions & { profileOwnerRoot?: string };
export type HookIntent = Readonly<
  { command: string } & (
    | {
        target: 'claude' | 'codex';
        event: 'Stop';
        owner: 'guard:Stop:0';
        matcher?: string;
        timeout?: number;
      }
    | {
        target: 'claude' | 'codex';
        event: 'SessionStart';
        owner: 'guard:SessionStart:0';
        matcher?: string;
        timeout?: number;
      }
    | { target: 'cursor'; event: 'stop'; owner: 'guard:stop:0' }
  )
>;
interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  harnesses?: unknown;
  check?: boolean;
  dryRun?: boolean;
  skillsDir?: string;
}
type HookStyle = 'nested' | 'flat';
type HookEvents = Record<string, unknown[]>;
interface HookContext {
  style: HookStyle;
  prevIds: Set<string>;
  oursIds?: Set<string>;
  busEvent: string;
  guardEvents: string[];
  guardCommand: string;
  nodePath: string;
  runnerRoot: string;
  runnerRel: string;
  label: string;
  standalone?: boolean;
  retry?: boolean;
}
interface HookSpec {
  rel: string;
  skillsRel: string;
  style: HookStyle;
  busEvent: string;
  guardEvents: string[];
  wrap: (doc: Record<string, unknown>, hooks: HookEvents) => Record<string, unknown>;
}

export const INSTALL_HARNESSES: InstallHarness[] = ['claude', 'cursor', 'codex'];
export const HOME_HOOK_DIRS = ['.claude', '.cursor', '.codex'];
export const HARNESSES_FIELD = 'harnesses';
export const MANIFEST_KIND = 'promptobus-hooks';
export const SKILL_OWNERSHIP_MARKER: string = '<!-- promptobus:owned -->';
const GITIGNORE_BUFFER = Buffer.from('*\n');

// The same names as driver-cursor `KNOWN_HOOK_EVENTS`, held equal by the suite rather than
// imported: an unknown name in `.cursor/hooks.json` silently disables every hook in the file.
export const CURSOR_HOOK_EVENTS = [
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

// The five names a live spike drove, and the build the list above was read from — the same values
// as driver-cursor `PROVEN_HOOK_EVENTS` and `HOOK_EVENTS_SOURCE_VERSION`, held equal by the suite.
export const CURSOR_PROVEN_HOOK_EVENTS = ['sessionStart', 'beforeSubmitPrompt', 'stop', 'sessionEnd', 'afterFileEdit'];
export const CURSOR_HOOK_EVENTS_SOURCE_VERSION = '2026.09.10-fd3934a';

const TRUST_NOTE = 'Review: Codex requires /hooks; project hooks also depend on workspace trust.';
// `harnesses` records where hooks went; `tools` is the spawn allow-list and install never
// writes it. Said here because the next command otherwise refuses ([guides/install.md#2-workspace-file](../docs/guides/install.md#2-workspace-file)).
const declareNote = (missing: readonly string[]) =>
  `Spawn allow-list: "tools" in ${HOST_CONFIG} does not list ${missing.join(', ')}, and install does not write it` +
  ` — "harnesses" only records where hooks went. spawn and review refuse an undeclared harness;` +
  ` add ${missing.map((name) => `"${name}"`).join(', ')} to the "tools" array by hand.`;
const CURSOR_NOTE =
  'Cursor: the stop guard only, with no SessionStart. Bus text reaches a Cursor participant by driver injection.';

// Names the gate lets through on the inventory of ONE build, with no spike behind them.
export function cursorUnprovenHookEvents(hooks: unknown) {
  return Object.keys(hooks ?? {}).filter(
    (event) => CURSOR_HOOK_EVENTS.includes(event) && !CURSOR_PROVEN_HOOK_EVENTS.includes(event),
  );
}

// A warning and never a refusal: the name is legal on the build the inventory was read from, and
// refusing it would refuse a hooks file that works today.
const unprovenNote = (names: readonly string[]) =>
  `Cursor: ${names.map((event) => `"${event}"`).join(', ')} in .cursor/hooks.json — known from the` +
  ` ${CURSOR_HOOK_EVENTS_SOURCE_VERSION} bundle inventory and never seen firing here. The gate reads that one` +
  ' build: on a build that does not know the name, every hook in the file is disabled in silence.';

export function assertCursorHookEvents(hooks: unknown) {
  const unknown = Object.keys(hooks ?? {}).filter((event) => !CURSOR_HOOK_EVENTS.includes(event));
  if (unknown.length) {
    throw new GateError(
      `install: unknown Cursor hook event ${unknown.map((event) => `"${event}"`).join(', ')} — known: ${CURSOR_HOOK_EVENTS.join(', ')}`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function jsonText(doc: unknown) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function platformOf() {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function under(abs: string, root: string) {
  const resolved = path.resolve(abs);
  const base = path.resolve(root);
  return resolved === base || resolved.startsWith(base + path.sep);
}

export function homeHookRoots(env = process.env) {
  const homes = new Set([env?.HOME, env?.USERPROFILE, os.homedir()].filter(Boolean) as string[]);
  const roots = [];
  for (const home of homes) {
    for (const name of HOME_HOOK_DIRS) roots.push(path.resolve(home, name));
  }
  return roots;
}

export function parseHarnessList(raw: unknown) {
  if (raw === undefined || raw === null || raw === '') {
    throw new GateError('install: --harnesses is empty');
  }
  const parts = (Array.isArray(raw) ? (raw as unknown[]) : String(raw).split(','))
    .map((part) => String(part).trim())
    .filter(Boolean);
  if (!parts.length) throw new GateError('install: --harnesses is empty');
  const unknown = [...new Set(parts)].filter((name) => !(INSTALL_HARNESSES as readonly string[]).includes(name));
  if (unknown.length) {
    throw new GateError(
      `install: unknown harness ${unknown.map((name) => `"${name}"`).join(', ')} — known: ${INSTALL_HARNESSES.join(', ')}`,
    );
  }
  return INSTALL_HARNESSES.filter((name) => parts.includes(name));
}

function gitCheckout(start: string): string | null {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) {
      const env = { ...process.env };
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
      const git = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        env,
        encoding: 'utf8',
        timeout: 15000,
      });
      if (git.status !== 0 || realpathSync(git.stdout.replace(/\r?\n$/, '')) !== realpathSync(dir))
        throw new GateError('Cannot confirm Git checkout ' + dir);
      return realpathSync(dir);
    }
    if (path.dirname(dir) === dir) return null;
  }
}
export function resolveProjectRoot(host: Pick<PromptobusHost, 'workspaceRoot'>, cwd?: string) {
  const start = realpathSync(cwd ?? host.workspaceRoot());
  return findHostRoot(start) ?? gitCheckout(start) ?? realpathSync(host.workspaceRoot());
}

function readJsonObject(
  abs: string,
  label: string,
): { missing: boolean; doc: Record<string, unknown>; text: string | null } {
  if (!existsSync(abs)) return { missing: true, doc: {}, text: null };
  let raw;
  try {
    raw = readFileSync(abs, 'utf8');
  } catch (e) {
    throw new GateError(`install: cannot read ${label}: ${(e as Error).message}`);
  }
  if (!String(raw).trim()) return { missing: false, doc: {}, text: raw };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GateError(`install: ${label} is not valid JSON — fix it and retry`);
  }
  if (!isPlainObject(parsed)) {
    throw new GateError(`install: ${label} must be a JSON object — fix it and retry`);
  }
  return { missing: false, doc: parsed, text: raw };
}

function hookHostOf(host: InstallPlanHost, root: string) {
  return {
    commandName: (host as Partial<Pick<PromptobusHost, 'commandName'>>).commandName,
    syncHint: () => (host as Partial<Pick<PromptobusHost, 'syncHint'>>).syncHint!(),
    nodePath: () => host.nodePath(),
    guardArgv: (args: string[]) => host.guardArgv(args),
    workspaceRoot: () => root,
    busHookRel: () => host.busHookRel(), // the path an old feed hook is recognised by
  };
}

function groupCommand(raw: unknown, style: HookStyle) {
  const group = raw as { command?: unknown; hooks?: { command?: unknown }[] } | null;
  if (style === 'flat') return typeof group?.command === 'string' ? group.command : '';
  return typeof group?.hooks?.[0]?.command === 'string' ? group.hooks[0].command : '';
}

function hookGroupId(event: string, raw: unknown, style: HookStyle) {
  const group = raw as { matcher?: unknown } | null;
  const matcher = typeof group?.matcher === 'string' ? group.matcher : '';
  return matcher ? `${event}:${matcher}` : `${event}::${groupCommand(group, style)}`;
}

function ownedIds(events: HookEvents, style: HookStyle) {
  const ids = [];
  for (const [event, groups] of Object.entries(events)) {
    for (const group of groups) ids.push(hookGroupId(event, group, style));
  }
  return ids;
}

// Only commands rendered by guardHookCommand are recognised; hand-edited
// settings are not a supported input.
const GUARD_VALUE = String.raw`"(?:[^"]|"")*"|'(?:[^']|'\\'')*'|[^\s"']+`;
const GUARD_SIGNATURE = new RegExp(
  String.raw`^"[^"-][^"]*" "[^"-][^"]*"(?: [^\s"'-][^\s"']*)* guard(?: --role (?:${GUARD_VALUE}) --task (?:${GUARD_VALUE}) --home (?:${GUARD_VALUE}))?$`,
);

function isGuardCommand(command: unknown) {
  return GUARD_SIGNATURE.test(String(command));
}

function legacyExecutable(command: string) {
  const resolved = resolveCommand(command);
  if (!resolved) return null;
  const candidates = path.isAbsolute(resolved)
    ? [resolved]
    : resolved === path.basename(resolved)
      ? String(process.env.PATH ?? '')
          .split(path.delimiter)
          .filter(Boolean)
          .map((dir) => path.join(dir, resolved))
      : [];
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      const entry = statSync(file);
      if (entry.isFile()) return entry;
    } catch {
      /* An unresolved executable supplies no ownership evidence. */
    }
  }
  return null;
}

function isLegacyFeedback(group: unknown, ctx: HookContext) {
  if (ctx.style === 'nested') {
    if (
      !isPlainObject(group) ||
      !Array.isArray(group.hooks) ||
      group.hooks.length !== 1 ||
      !isPlainObject(group.hooks[0]) ||
      group.hooks[0].type !== 'command'
    )
      return false;
  }
  const match = /^"([^"]+)" "([^"]+)"$/.exec(groupCommand(group, ctx.style));
  if (!match || !path.isAbsolute(match[2]) || !match[2].endsWith(path.sep + ctx.runnerRel)) return false;
  const executable = legacyExecutable(match[1]),
    node = legacyExecutable(ctx.nodePath);
  if (!executable || !node || executable.dev !== node.dev || executable.ino !== node.ino) return false;
  const root = match[2].slice(0, -ctx.runnerRel.length);
  try {
    return realpathSync(root) === realpathSync(ctx.runnerRoot);
  } catch {
    return false;
  }
}

function isOwnedGroup(event: string, group: unknown, ctx: HookContext & { oursIds: Set<string> }) {
  const id = hookGroupId(event, group, ctx.style);
  if (ctx.standalone && ctx.guardEvents.includes(event)) {
    const command = groupCommand(group, ctx.style);
    if (
      ctx.style === 'nested' &&
      isPlainObject(group) &&
      Array.isArray(group.hooks) &&
      group.hooks.slice(1).some((h) => isPlainObject(h) && isGuardCommand(h.command))
    )
      throw new GateError('Unconfirmed guard ownership in ' + ctx.label);
    if (ctx.prevIds.has(id) || command === ctx.guardCommand || isGuardCommand(command)) {
      const rendered = ctx.style === 'flat' ? { command } : nestedGroup(command);
      if (
        !(ctx.prevIds.has(id) || (ctx.retry && command === ctx.guardCommand)) ||
        !isGuardCommand(command) ||
        !isDeepStrictEqual(group, rendered)
      )
        throw new GateError('Unconfirmed guard ownership in ' + ctx.label);
      return true;
    }
    return false;
  }
  if (!ctx.standalone && (ctx.prevIds.has(id) || ctx.oursIds.has(id))) return true;
  const cmd = groupCommand(group, ctx.style);
  if (!cmd) return false;
  // Resolve only the trusted root alias; the legacy runner's owned suffix stays exact.
  if (event === ctx.busEvent) return isLegacyFeedback(group, ctx);
  if (ctx.guardEvents.includes(event)) {
    return cmd === ctx.guardCommand || isGuardCommand(cmd);
  }
  return false;
}

function mergeHookEvents(existingHooks: unknown, ourEvents: HookEvents, ctx: HookContext) {
  if (existingHooks != null && !isPlainObject(existingHooks)) {
    throw new GateError(`install: ${ctx.label} hooks value is not an object — fix it and retry`);
  }
  const oursIds = new Set<string>();
  for (const [event, groups] of Object.entries(ourEvents)) {
    for (const group of groups) oursIds.add(hookGroupId(event, group, ctx.style));
  }
  const rest: HookEvents = {};
  let removed = false;
  for (const [event, groups] of Object.entries(existingHooks ?? {})) {
    if (!Array.isArray(groups)) {
      throw new GateError(`install: ${ctx.label} hooks.${event} is not an array — fix it and retry`);
    }
    const left = groups.filter((group) => !isOwnedGroup(event, group, { ...ctx, oursIds }));
    if (left.length !== groups.length) removed = true;
    if (left.length) rest[event] = left;
  }
  for (const [event, groups] of Object.entries(ourEvents)) {
    rest[event] = [...(rest[event] ?? []), ...groups];
  }
  return { hooks: rest, removed };
}

function nestedGroup(command: string, matcher?: string) {
  const hooks = [{ type: 'command', command }];
  return matcher ? { matcher, hooks } : { hooks };
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_SKILLS_DIR = path.join(PACKAGE_ROOT, 'skills');

export function packageSkills(skillsDir = PACKAGE_SKILLS_DIR) {
  if (!existsSync(skillsDir)) {
    throw new GateError('install: package skills directory is missing');
  }
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (e) {
    throw new GateError(`install: cannot read package skills directory: ${(e as Error).message}`);
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new GateError(`install: package skills contains symlink at ${entry.name}`);
    }
  }
  const skillDirs = entries.filter((e) => e.isDirectory());
  if (!skillDirs.length) {
    throw new GateError('install: package skills directory has no skills');
  }
  const skills: PackageSkill[] = [];
  for (const entry of skillDirs) {
    const skillName = entry.name;
    const skillBase = path.join(skillsDir, skillName);
    const files: PackageSkillFile[] = [];
    const walk = (dir: string, rel = ''): void => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const itemRel = rel ? path.join(rel, item.name) : item.name;
        const itemAbs = path.join(dir, item.name);
        if (item.isSymbolicLink()) {
          throw new GateError(`install: package skills contains symlink at ${itemRel || item.name}`);
        }
        if (item.isDirectory()) {
          walk(itemAbs, itemRel);
        } else if (item.isFile()) {
          const buffer = readFileSync(itemAbs);
          const text = buffer.toString('utf8');
          files.push({ rel: itemRel, abs: itemAbs, buffer, text });
        }
      }
    };
    walk(skillBase);
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    skills.push({ name: skillName, files });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

const SPECS: Record<InstallHarness, HookSpec> = {
  claude: {
    rel: path.join('.claude', 'settings.json'),
    skillsRel: CLAUDE_SKILLS_REL,
    style: 'nested',
    busEvent: BUS_HOOK_EVENT,
    guardEvents: [GUARD_HOOK_EVENT, GUARD_START_EVENT],
    wrap(doc, hooks) {
      const next: Record<string, unknown> = { ...doc };
      if (Object.keys(hooks).length) next.hooks = hooks;
      else delete next.hooks;
      return next;
    },
  },
  cursor: {
    rel: path.join('.cursor', 'hooks.json'),
    skillsRel: CURSOR_SKILLS_REL,
    style: 'flat',
    // busEvent is only for stripping a leftover bus group from an older install.
    // Owned Cursor writes are `stop` alone, and were while the feed hook was written too.
    busEvent: 'postToolUse',
    guardEvents: ['stop'],
    wrap(doc, hooks) {
      const next: Record<string, unknown> = { ...doc };
      if (next.version === undefined) next.version = 1;
      next.hooks = hooks;
      return next;
    },
  },
  codex: {
    rel: path.join('.codex', 'hooks.json'),
    skillsRel: CODEX_SKILLS_REL,
    style: 'nested',
    busEvent: BUS_HOOK_EVENT,
    guardEvents: [GUARD_HOOK_EVENT, GUARD_START_EVENT],
    wrap(doc, hooks) {
      const next: Record<string, unknown> = { ...doc };
      next.hooks = hooks;
      return next;
    },
  },
};

// Where each harness's hook file and package skills land, relative to the project root.
export const INSTALL_TARGETS = Object.freeze(
  Object.fromEntries(
    INSTALL_HARNESSES.map((name) => [
      name,
      Object.freeze({ hooksRel: SPECS[name].rel, skillsRel: SPECS[name].skillsRel }),
    ]),
  ),
) as Readonly<Record<InstallHarness, InstallTarget>>;

// Read, never written here: the two keys stay two, and writing a hook file must not imply
// permission to spawn.
function declaredTools(doc: Record<string, unknown> | null | undefined) {
  return Array.isArray(doc?.tools) ? doc.tools.map(String) : [];
}

function savedHarnesses(doc: Record<string, unknown> | null | undefined) {
  if (!doc || !Object.hasOwn(doc, HARNESSES_FIELD)) return null;
  if (!Array.isArray(doc[HARNESSES_FIELD])) {
    throw new GateError(`install: ${HOST_CONFIG} ${HARNESSES_FIELD} must be an array`);
  }
  if (!doc[HARNESSES_FIELD].length) return [];
  return parseHarnessList(doc[HARNESSES_FIELD]);
}

function readOwned(root: string, host: Pick<PromptobusHost, 'installManifestRel'>) {
  const rel = host.installManifestRel();
  const abs = path.join(root, rel);
  const got = readJsonObject(abs, rel);
  const raw = isPlainObject(got.doc.owned) ? got.doc.owned : {};
  const owned = {} as Record<InstallHarness, string[]>;
  for (const name of INSTALL_HARNESSES) {
    owned[name] = Array.isArray(raw[name]) ? raw[name].map(String) : [];
  }
  const rawSkills = isPlainObject(got.doc.ownedSkills) ? got.doc.ownedSkills : {};
  const ownedSkills = {} as Record<InstallHarness, string[]>;
  for (const name of INSTALL_HARNESSES) {
    ownedSkills[name] = Array.isArray(rawSkills[name]) ? rawSkills[name].map(String) : [];
  }
  return { abs, rel, doc: got.doc, missing: got.missing, owned, ownedSkills };
}

function pruneEmptyDirs(dir: string, stopDir: string) {
  let current = path.resolve(dir);
  const stop = path.resolve(stopDir);
  while (current && current !== stop && current.startsWith(stop + path.sep)) {
    if (!existsSync(current)) {
      current = path.dirname(current);
      continue;
    }
    try {
      const entries = readdirSync(current);
      if (entries.length === 0) {
        rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function assertNotHomeWrites(writes: readonly PlannedWrite[], env: NodeJS.ProcessEnv) {
  const banned = homeHookRoots(env);
  for (const write of writes) {
    for (const root of banned) {
      if (under(write.abs, root)) {
        throw new GateError(`install: refuses to write user-level hooks (${write.rel})`);
      }
    }
  }
}

function pendingWrites(writes: readonly PlannedWrite[]) {
  return writes.filter((write) => {
    if (write.remove) return existsSync(write.abs);
    if (!existsSync(write.abs)) return true;
    if (write.foreign) return true;
    if (write.buffer) {
      try {
        const current = readFileSync(write.abs);
        return !current.equals(write.buffer);
      } catch {
        return true;
      }
    }
    const current = readFileSync(write.abs, 'utf8');
    return current !== write.text;
  });
}

function isSkillFileOwned(abs: string, rel: string, prevOwnedSet: Set<string>) {
  if (prevOwnedSet.has(rel)) return true;
  if (!existsSync(abs)) return true;
  if (path.basename(abs) === '.gitignore') {
    try {
      const content = readFileSync(abs, 'utf8');
      if (content.trim() === '*') return true;
    } catch {
      return false;
    }
  }
  try {
    const content = readFileSync(abs, 'utf8');
    if (content.includes(SKILL_OWNERSHIP_MARKER)) return true;
  } catch {
    return false;
  }
  return false;
}

const PROFILE_GATE = 'Root hook planning requires the supplied approved profile and its selected native harness';
const SCOPE_GATE = 'Root hook planning requires the approved profile scope';

function profileHarnessOf(rootProfile: NonNullable<InstallPlanOptions['rootProfile']>): InstallHarness {
  return 'harness' in rootProfile ? rootProfile.harness : 'codex';
}

function insideDirectory(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function canonicalDirectory(file: string) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new GateError(SCOPE_GATE);
  let entry;
  try {
    entry = statSync(file);
  } catch {
    throw new GateError(SCOPE_GATE);
  }
  if (!entry.isDirectory()) throw new GateError(SCOPE_GATE);
  let canonical;
  try {
    canonical = realpathSync(file);
  } catch {
    throw new GateError(SCOPE_GATE);
  }
  return { canonical, dev: entry.dev, ino: entry.ino };
}

function sameDirectory(
  left: { canonical: string; dev: number; ino: number },
  right: { canonical: string; dev: number; ino: number },
) {
  return left.canonical === right.canonical && left.dev === right.dev && left.ino === right.ino;
}

function assertCompatibleProfile(
  wanted: readonly InstallHarness[],
  rootProfile: NonNullable<InstallPlanOptions['rootProfile']>,
) {
  const rootHarness = profileHarnessOf(rootProfile);
  if (
    !wanted.includes(rootHarness) ||
    (rootHarness !== 'claude' && rootHarness !== 'codex') ||
    !rootProfile.profile ||
    rootProfile.startHook?.type !== 'command' ||
    !rootProfile.startHook.command.trim()
  ) {
    throw new GateError(PROFILE_GATE);
  }
  return rootHarness;
}

function hookIntents(
  host: InstallPlanHost,
  root: string,
  wanted: readonly InstallHarness[],
  rootProfile: InstallPlanOptions['rootProfile'],
): HookIntent[] {
  const guardCmd = guardHookCommand(hookHostOf(host, root), null, platformOf());
  const profileTarget = rootProfile ? profileHarnessOf(rootProfile) : null;
  const startCommand = rootProfile?.startHook.type === 'command' ? rootProfile.startHook.command : '';
  const intents: HookIntent[] = [];
  for (const name of INSTALL_HARNESSES) {
    if (!wanted.includes(name)) continue;
    if (name === 'cursor') {
      intents.push({ target: 'cursor', event: 'stop', owner: 'guard:stop:0', command: guardCmd });
      continue;
    }
    intents.push({ target: name, event: GUARD_HOOK_EVENT, owner: 'guard:Stop:0', command: guardCmd });
    intents.push({
      target: name,
      event: GUARD_START_EVENT,
      owner: 'guard:SessionStart:0',
      command: name === profileTarget && startCommand ? startCommand : guardCmd,
    });
  }
  return intents;
}

function eventsFromIntents(intents: readonly HookIntent[], style: HookStyle): HookEvents {
  const events: HookEvents = {};
  for (const intent of intents) {
    const group = style === 'flat' ? { command: intent.command } : nestedGroup(intent.command);
    events[intent.event] = [...(events[intent.event] ?? []), group];
  }
  return events;
}

export function planHookIntents(
  host: InstallPlanHost,
  root: string,
  harnesses: readonly InstallHarness[],
  { rootProfile, profileOwnerRoot }: HookIntentPlanOptions = {},
): readonly HookIntent[] {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new GateError('Root hook planning requires an absolute layout root');
  }
  if (rootProfile) {
    assertCompatibleProfile(harnesses, rootProfile);
    const owner = canonicalDirectory(profileOwnerRoot ?? root);
    const profileRoot = canonicalDirectory(rootProfile.root);
    const layout = canonicalDirectory(root);
    if (!sameDirectory(owner, profileRoot) || !insideDirectory(owner.canonical, layout.canonical)) {
      throw new GateError(SCOPE_GATE);
    }
  }
  return hookIntents(host, root, harnesses, rootProfile);
}

export function planHookInstall(
  host: InstallPlanHost,
  root: string,
  wanted: readonly InstallHarness[],
  {
    check = false,
    dryRun = false,
    skillsDir = PACKAGE_SKILLS_DIR,
    rootProfile,
    standalone = false,
    preview = false,
    adopting = false,
    retry = false,
  }: {
    preview?: boolean;
    standalone?: boolean;
    adopting?: boolean;
    retry?: boolean;
    check?: boolean;
    dryRun?: boolean;
    skillsDir?: string;
  } & InstallPlanOptions = {},
) {
  const rootHarness = rootProfile ? profileHarnessOf(rootProfile) : 'codex';
  if (
    rootProfile &&
    (!wanted.includes(rootHarness) ||
      !rootProfile.profile ||
      rootProfile.startHook.type !== 'command' ||
      !rootProfile.startHook.command.trim())
  ) {
    throw new GateError(PROFILE_GATE);
  }
  const intents = hookIntents(host, root, wanted, rootProfile);
  const unproven: string[] = [];
  const hookHost = hookHostOf(host, root);
  const platform = platformOf();
  const runnerRel = host.busHookRel();
  const runnerAbs = path.join(root, runnerRel);
  const guardCmd = guardHookCommand(hookHost, null, platform);
  if (standalone) {
    for (const rel of [runnerRel, host.installManifestRel(), ...INSTALL_HARNESSES.map((n) => SPECS[n].rel)])
      physicalFile(root, rel);
  }
  const prev = readOwned(root, host);
  if (
    standalone &&
    !prev.missing &&
    (prev.doc.kind !== MANIFEST_KIND ||
      prev.doc.version !== 1 ||
      !isPlainObject(prev.doc.owned) ||
      !isPlainObject(prev.doc.ownedSkills) ||
      !Array.isArray(prev.doc.harnesses))
  )
    throw new GateError('Unconfirmed install manifest');
  if (standalone && !prev.missing) {
    const recorded = savedHarnesses(prev.doc);
    if (
      !recorded ||
      (adopting &&
        !isDeepStrictEqual(
          recorded,
          savedHarnesses(readJsonObject(path.join(root, HOST_CONFIG), HOST_CONFIG).doc) ?? [],
        ))
    )
      throw new GateError('Install manifest disagrees with ' + HOST_CONFIG);
    for (const field of ['owned', 'ownedSkills']) {
      const records = prev.doc[field] as Record<string, unknown>;
      for (const name of INSTALL_HARNESSES) {
        const ids = records[name];
        if (
          !Array.isArray(ids) ||
          !ids.every((id) => typeof id === 'string') ||
          new Set(ids).size !== ids.length ||
          (!recorded.includes(name) && ids.length)
        )
          throw new GateError('Invalid install manifest ' + field);
      }
    }
  }
  const writes: PlannedWrite[] = [];
  const owned = {} as Record<InstallHarness, string[]>;
  const ownedSkills = {} as Record<InstallHarness, string[]>;
  const pSkills = wanted.length ? packageSkills(skillsDir) : [];

  let confirmedRunner = false;
  if (existsSync(runnerAbs)) writes.push({ rel: runnerRel, abs: runnerAbs, text: null, remove: true });

  for (const name of INSTALL_HARNESSES) {
    const spec = SPECS[name];
    const selected = wanted.includes(name);
    const prevIds = new Set(prev.owned[name] ?? []);
    const fileAbs = path.join(root, spec.rel);
    const existing = readJsonObject(fileAbs, spec.rel);
    if (!selected && existing.missing && !prevIds.size) {
      owned[name] = [];
    } else {
      const ourEvents = selected
        ? eventsFromIntents(
            intents.filter((intent) => intent.target === name),
            spec.style,
          )
        : {};
      const ctx: HookContext = {
        style: spec.style,
        prevIds,
        busEvent: spec.busEvent,
        guardEvents: spec.guardEvents,
        guardCommand: guardCmd,
        nodePath: host.nodePath(),
        runnerRoot: root,
        runnerRel,
        label: spec.rel,
        standalone: standalone && !preview,
        retry,
      };
      const merged = mergeHookEvents(existing.doc.hooks, ourEvents, ctx);
      const oldBus = isPlainObject(existing.doc.hooks) ? existing.doc.hooks[spec.busEvent] : null;
      if (Array.isArray(oldBus) && oldBus.some((group) => isLegacyFeedback(group, ctx))) confirmedRunner = true;
      const { hooks } = merged;
      if (name === 'cursor') {
        assertCursorHookEvents(hooks);
        unproven.push(...cursorUnprovenHookEvents(hooks));
      }
      owned[name] = selected ? ownedIds(ourEvents, spec.style) : [];
      if (selected || merged.removed) {
        writes.push({ rel: spec.rel, abs: fileAbs, text: jsonText(spec.wrap(existing.doc, hooks)) });
      }
    }

    if (standalone) {
      if (prevIds.size) {
        const ids = Object.entries((existing.doc.hooks ?? {}) as HookEvents).flatMap(([event, groups]) =>
          groups.map((g) => hookGroupId(event, g, spec.style)),
        );
        if (
          [...prevIds].some((id) => {
            const count = ids.filter((found) => found === id).length;
            return count > 1 || (adopting && count === 0);
          })
        )
          throw new GateError('Install manifest disagrees with ' + spec.rel);
      }
      if (!selected) {
        const skillDir = path.join(root, spec.skillsRel);
        const entry = lstatSync(skillDir, { throwIfNoEntry: false });
        if (entry) {
          if (!entry.isDirectory() || realpathSync(skillDir) !== skillDir)
            throw new GateError('Expected a physical skills directory at ' + spec.skillsRel);
          for (const d of readdirSync(skillDir, { withFileTypes: true })) {
            if (!d.isDirectory()) continue;
            const rel = path.join(spec.skillsRel, d.name, 'SKILL.md');
            if (
              physicalFile(root, rel) &&
              !prev.ownedSkills[name].includes(rel) &&
              readFileSync(path.join(root, rel), 'utf8').includes(SKILL_OWNERSHIP_MARKER)
            )
              throw new GateError('Unconfirmed installed skill ' + rel);
          }
        }
      }
      for (const rel of prev.ownedSkills[name]) {
        if (!rel.startsWith(spec.skillsRel + path.sep) || !rel.slice(spec.skillsRel.length + 1).includes(path.sep))
          throw new GateError('Invalid owned skill path ' + rel);
        const entry = physicalFile(root, rel);
        if (
          (adopting && !entry) ||
          (entry &&
            !isSkillFileOwned(path.join(root, rel), rel, new Set()) &&
            !(
              prev.doc.skillHashes &&
              isPlainObject(prev.doc.skillHashes) &&
              prev.doc.skillHashes[rel] ===
                createHash('sha256')
                  .update(readFileSync(path.join(root, rel)))
                  .digest('hex')
            ))
        )
          throw new GateError('Install manifest disagrees with ' + rel);
      }
    }
    const currentOwnedSkills: string[] = [];
    if (selected) {
      const prevSkillsSet = new Set(prev.ownedSkills[name] ?? []);
      for (const skill of pSkills) {
        for (const file of skill.files) {
          const rel = path.join(spec.skillsRel, skill.name, file.rel);
          const abs = path.join(root, rel);
          if (standalone) physicalFile(root, rel);
          const foreign = existsSync(abs) && !isSkillFileOwned(abs, rel, prevSkillsSet);
          if (foreign && !check && !dryRun) {
            throw new GateError(
              `install: ${rel} already exists and is not owned by promptobus — remove or rename it and retry`,
            );
          }
          writes.push({ rel, abs, buffer: file.buffer, text: file.text, foreign });
          currentOwnedSkills.push(rel);
        }
        const giRel = path.join(spec.skillsRel, skill.name, '.gitignore');
        const giAbs = path.join(root, giRel);
        if (standalone) physicalFile(root, giRel);
        const foreignGi =
          existsSync(giAbs) &&
          (!isSkillFileOwned(giAbs, giRel, prevSkillsSet) ||
            (standalone &&
              !prevSkillsSet.has(giRel) &&
              !physicalFile(root, path.join(spec.skillsRel, skill.name, 'SKILL.md'))));
        if (foreignGi && !check && !dryRun) {
          throw new GateError(
            `install: ${giRel} already exists and is not owned by promptobus — remove or rename it and retry`,
          );
        }
        writes.push({ rel: giRel, abs: giAbs, buffer: GITIGNORE_BUFFER, text: '*\n', foreign: foreignGi });
        currentOwnedSkills.push(giRel);
      }
    }
    currentOwnedSkills.sort();
    ownedSkills[name] = currentOwnedSkills;

    const prevSkills = new Set(prev.ownedSkills[name] ?? []);
    for (const rel of prevSkills) {
      if (!currentOwnedSkills.includes(rel)) {
        const abs = path.join(root, rel);
        writes.push({ rel, abs, text: null, buffer: null, remove: true });
      }
    }
  }

  if (standalone && !preview && existsSync(runnerAbs) && !confirmedRunner && !retry)
    throw new GateError('Unconfirmed legacy runner ' + runnerRel);
  return { writes, owned, ownedSkills, prev, hookHost, runnerAbs, runnerRel, unproven };
}

function configWrite(root: string, doc: Record<string, unknown>, wanted: readonly InstallHarness[]) {
  const next: Record<string, unknown> = { ...doc };
  if (wanted.length) next[HARNESSES_FIELD] = wanted;
  else delete next[HARNESSES_FIELD];
  return {
    rel: HOST_CONFIG,
    abs: path.join(root, HOST_CONFIG),
    text: jsonText(next),
  };
}

function manifestWrite(
  root: string,
  host: InstallPlanHost,
  prev: ReturnType<typeof readOwned>,
  wanted: readonly InstallHarness[],
  owned: InstallPlan['owned'],
  ownedSkills: InstallPlan['ownedSkills'],
  skills: readonly PlannedWrite[],
) {
  const next = {
    ...prev.doc,
    version: 1,
    kind: MANIFEST_KIND,
    [HARNESSES_FIELD]: wanted,
    owned,
    ownedSkills,
    skillHashes: Object.fromEntries(
      skills.filter((w) => w.buffer).map((w) => [w.rel, createHash('sha256').update(w.buffer!).digest('hex')]),
    ),
  };
  return {
    rel: host.installManifestRel(),
    abs: path.join(root, host.installManifestRel()),
    text: jsonText(next),
  };
}

function driftOf(
  pending: readonly PlannedWrite[],
  wanted: readonly InstallHarness[],
  saved: readonly InstallHarness[] | null,
) {
  const drifts = [];
  const savedList = saved ?? [];
  if (savedList.join(',') !== wanted.join(',')) drifts.push(`${HOST_CONFIG} ${HARNESSES_FIELD}`);
  for (const write of pending) {
    if (write.rel === HOST_CONFIG) {
      if (!drifts.includes(HOST_CONFIG) && !drifts.includes(`${HOST_CONFIG} ${HARNESSES_FIELD}`)) {
        drifts.push(HOST_CONFIG);
      }
    } else if (write.foreign) {
      drifts.push(`${write.rel} — not owned by promptobus`);
    } else {
      drifts.push(write.rel);
    }
  }
  return [...new Set(drifts)];
}

function resolveWanted(_host: PromptobusHost, opts: InstallOptions, cfg: ReturnType<typeof readJsonObject>) {
  if (opts.harnesses !== undefined) return parseHarnessList(opts.harnesses);
  return savedHarnesses(cfg.doc);
}

function standalonePlan(
  host: PromptobusHost,
  root: string,
  opts: InstallOptions,
  uninstalling: boolean,
  adopting: boolean,
  retry: boolean,
) {
  physicalFile(root, HOST_CONFIG);
  const cfg = readJsonObject(path.join(root, HOST_CONFIG), HOST_CONFIG);
  const { check = false, dryRun = false, skillsDir } = opts;
  const saved = savedHarnesses(cfg.doc) ?? [];
  const remove = uninstalling && opts.harnesses !== undefined ? parseHarnessList(opts.harnesses) : saved;
  const requested = uninstalling ? saved.filter((n) => !remove.includes(n)) : resolveWanted(host, opts, cfg);
  if (requested === null && !check && !dryRun)
    throw new GateError('install: --harnesses is required on the first install (no saved list in ' + HOST_CONFIG + ')');
  const selected = requested ?? [];
  const plan = planHookInstall(host, root, selected, {
    check,
    dryRun,
    skillsDir,
    standalone: true,
    preview: check,
    adopting: adopting && !check,
    retry,
  });

  if (uninstalling && !retry && !plan.prev.missing && !isDeepStrictEqual(saved, savedHarnesses(plan.prev.doc)))
    throw new GateError('Install manifest disagrees with ' + HOST_CONFIG);
  const cfgWrite = configWrite(root, cfg.doc, selected);
  const manWrite = manifestWrite(root, host, plan.prev, selected, plan.owned, plan.ownedSkills, plan.writes);
  const diskWrites: PlannedWrite[] = [...plan.writes, cfgWrite, manWrite];
  assertNotHomeWrites(diskWrites, opts.env ?? process.env);
  // The manifest joins the same content delta: this catches an absent or field-changed
  // manifest, not foreign keys inside an existing one, which manifestWrite spreads from prev.doc.
  const pending = pendingWrites(diskWrites);

  const inputs = [...INSTALL_HARNESSES.map((n) => SPECS[n].rel), plan.runnerRel];
  const evidence = installEvidence(root, diskWrites, inputs);
  return { cfg, selected, pending, unproven: plan.unproven, evidence, requested };
}
function preview(plan: ReturnType<typeof standalonePlan>, check: boolean) {
  const { cfg, selected, pending } = plan;
  if (plan.unproven.length) warn(unprovenNote(plan.unproven));
  if (plan.requested === null) {
    if (check) {
      warn('drift: hooks are not installed');
      return 1;
    }
    info('dry-run: nothing to install (no --harnesses, no saved list)');
    return 0;
  }
  if (check) {
    const saved = savedHarnesses(cfg.doc);
    const drifts = driftOf(pending, selected, saved);
    if (drifts.length) {
      for (const rel of drifts) warn(`drift: ${rel}`);
      return 1;
    }
    ok('configured');
    return 0;
  }

  for (const write of pending) {
    if (write.remove) info(`dry-run: would remove ${write.rel}`);
    else if (write.foreign) info(`dry-run: would refuse ${write.rel} — not owned by promptobus`);
    else info(`dry-run: would write ${write.rel}`);
  }
  ok('dry-run: nothing written');
  return 0;
}
function applyPlan(root: string, plan: ReturnType<typeof standalonePlan>, staging: InstallStaging, proof: Evidence[]) {
  if (plan.unproven.length) warn(unprovenNote(plan.unproven));
  for (const write of [...plan.pending].sort((a, b) => Number(!!b.remove) - Number(!!a.remove))) {
    const evidence = proof.find((e) => e.rel === write.rel);
    if (!evidence) throw new Error('Unconfirmed output: ' + write.rel);
    writeInstallFile(root, write, staging, evidence);
    if (write.remove) pruneEmptyDirs(path.dirname(write.abs), root);
  }
}
function reportInstall(plan: ReturnType<typeof standalonePlan>, uninstalling: boolean) {
  const { cfg, selected } = plan;
  if (uninstalling) ok(selected.length ? `uninstalled; remaining ${selected.join(', ')}` : 'uninstalled');
  else {
    ok('configured');
    if (selected.includes('codex') || selected.includes('claude')) info(TRUST_NOTE);
    if (selected.includes('cursor')) info(CURSOR_NOTE);
    const undeclared = selected.filter((name) => !declaredTools(cfg.doc).includes(name));
    if (undeclared.length) info(declareNote(undeclared));
  }
}

async function runStandalone(rootOrHost: unknown, opts: InstallOptions, uninstalling: boolean) {
  if (uninstalling && opts.check) throw new GateError('uninstall: --check is not supported');
  const host = hostOf(rootOrHost);
  const located = resolveProjectRoot(host, opts.cwd);
  const inspection = inspectStandaloneRoot(located);
  if (inspection.status === 'refused') throw new GateError(inspection.code + ': ' + inspection.reason);
  const { root, marker } = inspection.snapshot;
  if (marker && (marker.state === 'handoff' || marker.owner !== 'standalone'))
    throw new GateError(marker.state === 'active' ? 'owner-conflict' : 'operation-conflict');
  if (marker?.state === 'active' && uninstalling && !physicalFile(root, host.installManifestRel()))
    throw new GateError('Unconfirmed guard ownership and installed skill set: missing install manifest');
  const planning = () => standalonePlan(host, root, opts, uninstalling, !marker, marker?.state === 'pending');
  const intent = JSON.stringify([
    uninstalling ? 'uninstall' : 'install',
    opts.harnesses === undefined ? null : parseHarnessList(opts.harnesses),
  ]);
  const recovering = marker?.state === 'pending';
  const retry = recovering ? retryEvidence(marker.operationId, intent, []) : null;
  let initial = recovering ? null : planning();
  const isEmpty = (plan: ReturnType<typeof planning>) =>
    uninstalling &&
    !plan.selected.length &&
    !savedHarnesses(plan.cfg.doc)?.length &&
    !physicalFile(root, host.installManifestRel()) &&
    plan.pending.every((w) => w.rel === HOST_CONFIG || w.rel === host.installManifestRel());
  const noop = retry ? retry.noop === true : !marker && isEmpty(initial!);
  const proof = retry?.evidence ?? initial!.evidence;
  const operationId = recovering ? marker.operationId : standaloneOperation(intent, proof, noop);
  function confirmRetry(plan: ReturnType<typeof planning>) {
    if (!recovering) return;
    retryEvidence(operationId, intent, plan.evidence);
    verifyInstallEvidence(root, proof, 'retry');
    if (noop && !isEmpty(plan)) throw new GateError('Empty uninstall plan changed');
    if (retry?.noop === undefined && isEmpty(plan))
      throw new GateError('Previous uninstall did not record whether the plan was empty');
  }
  if (opts.dryRun || opts.check) {
    const plan = initial ?? planning();
    confirmRetry(plan);
    return preview(plan, !!opts.check);
  }
  const result = await runInstallTransaction<number>(
    { root: located, owner: 'standalone', operationId, mode: recovering ? 'recover' : 'write' },
    async (snapshot) => {
      try {
        if (!isDeepStrictEqual(snapshot, inspection.snapshot))
          throw new Error('Install ownership changed during planning');
        const plan = planning();
        confirmRetry(plan);
        initial ??= plan;
        const phase = recovering ? 'retry' : 'before';
        verifyInstallEvidence(root, proof, phase);
        if (!isDeepStrictEqual(plan.evidence, initial.evidence)) throw new Error('Install plan changed');
        const checkout = gitCheckout(root);
        const rules = [OWNER_MARKER, OWNER_LOCK, OWNER_PREVIOUS].map((rel) => {
          const target = path
            .relative(checkout ?? root, path.join(root, rel))
            .split(path.sep)
            .join('/');
          const pattern = '/' + target.replace(/[\\*?\[\]]/g, '\\$&');
          return {
            owner: 'promptobus' as const,
            key: 'install-' + createHash('sha256').update(target).digest('hex'),
            pattern,
          };
        });
        const excluded = checkout ? await inspectGitExclude(checkout, rules) : null;
        if (excluded?.status === 'refused') throw new Error(excluded.reason);
        const empty = uninstalling && !plan.selected.length;
        verifyInstallEvidence(root, proof, phase);
        return {
          status: 'prepared',
          apply: async (held) => {
            if (noop) return { status: 'committed', value: 0, releaseOwnership: true };
            held.check();
            clearInstallStage(root, held, proof);
            if (excluded && checkout) {
              const applied = await applyGitExclude(
                checkout,
                excluded.rules.map(({ rule, before }) => ({ rule, expected: before, action: 'ensure' })),
              );
              if (applied.status === 'refused') throw new Error(applied.reason);
            }
            held.check();
            verifyInstallEvidence(root, proof, phase);
            const current = inspectStandaloneRoot(located);
            if (
              current.status === 'refused' ||
              current.snapshot.marker?.state !== 'pending' ||
              current.snapshot.marker.owner !== 'standalone' ||
              current.snapshot.marker.operationId !== operationId ||
              !isDeepStrictEqual(current.snapshot.rootIdentity, snapshot.rootIdentity)
            )
              throw new Error('Cannot confirm pending install root');
            applyPlan(root, plan, held, proof);
            verifyInstallEvidence(root, proof, 'after');
            return { status: 'committed', value: 0, ...(empty ? { releaseOwnership: true as const } : {}) };
          },
        };
      } catch (error) {
        return { status: 'refused', reason: (error as Error).message };
      }
    },
    {
      value: 0,
      matchesCommitted: (id) => {
        try {
          const receipt = retryEvidence(id, intent, proof);
          verifyInstallEvidence(root, receipt.evidence, 'after');
          return true;
        } catch {
          return false;
        }
      },
      recoverStage: (held) => {
        verifyInstallEvidence(
          root,
          proof.filter((e) => e.rel !== held.stage()?.target),
          'retry',
        );
        clearInstallStage(root, held, proof);
      },
    },
  );
  if (result.status !== 'committed')
    throw new GateError((result.status === 'refused' ? result.code : result.status) + ': ' + result.reason);
  if (initial) reportInstall(initial, uninstalling);
  else ok('previous install operation confirmed');
  return result.value;
}
export function install(rootOrHost: unknown, opts: InstallOptions = {}) {
  return runStandalone(rootOrHost, opts, false);
}
export function uninstall(rootOrHost: unknown, opts: InstallOptions = {}) {
  return runStandalone(rootOrHost, opts, true);
}
