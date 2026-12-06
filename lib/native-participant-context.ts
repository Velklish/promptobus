import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import path from 'node:path';
import { normalizeContextDeclaration, selectParticipantContext } from './participant-context.js';
import { GateError } from '../dist/index.js';
import { LaunchPreparationNeeded } from './launch-preview.js';
import type {
  PreparedHostParticipantContextSelection,
  PromptobusHost,
  HostParticipantContextPurpose,
  HostTaskContextDeclaration,
  Driver,
  DriverDenyTool,
  LaunchFile,
} from '../dist/index.js';
import type { ParticipantContextHost, ParticipantContextCeiling } from './participant-context.js';
export type PreservedDirectoryVerifier = (directory: string) => void;

export type Selection = PreparedHostParticipantContextSelection | null | undefined;
interface NativeContextOptions {
  dryRun?: boolean;
  contextDeclaration?: unknown;
  contextPurpose?: string;
  replaceContext?: boolean;
}
export interface ParticipantContextProof {
  schemaVersion: 1;
  scope: { root: string; role: string; taskId: string };
  purpose: HostParticipantContextPurpose;
  rules: { path: string; sha256: string; reason: string; requires: string[] }[];
  skills: {
    name: string;
    root: string;
    sourceRoot: string;
    sha256: string;
    files: Record<string, string>;
    reason: string;
    requires: PreparedHostParticipantContextSelection['skills'][number]['requires'];
  }[];
  resources: {
    path: string;
    sourcePath: string;
    sha256: string;
    reason: string;
    requires: PreparedHostParticipantContextSelection['resources'][number]['requires'];
  }[];
  revision?: string | null;
}
export interface McpPermissionsSnapshot {
  permissionMode: string | null;
  servers: string[];
  denyTools: string[];
}
export interface ContextDeliveryState {
  status: 'unknown' | 'delivered';
  launchId: string | null;
  sessionId?: string | null;
  compactionEpoch: number;
}
const selectionProofs = new WeakMap<PreparedHostParticipantContextSelection, ParticipantContextProof>();
interface PreparedContextInput {
  root: string;
  role: string;
  taskId: string;
  options?: NativeContextOptions;
  participant?: { metadata?: Record<string, unknown> | null } | null;
  preparedSelection?: ParticipantContextCeiling | null;
}

const PURPOSES = ['technical', 'user-facing', 'author-voice'];
const MARKER = '.promptobus-context.json';
const inside = (root: string, file: string) => file === root || file.startsWith(`${root}${path.sep}`);

export const CONTEXT_FLAGS = {
  'context-purpose': { type: 'string' },
  'context-file': { type: 'string' },
  'replace-context': { type: 'boolean' },
} as const;

function declaration(value: unknown): HostTaskContextDeclaration {
  try {
    return normalizeContextDeclaration(value);
  } catch (error) {
    throw new GateError((error as Error).message);
  }
}

export function contextCliOptions(
  values: { 'context-purpose'?: string; 'context-file'?: string; 'replace-context'?: boolean },
  cwd = process.cwd(),
) {
  let contextDeclaration;
  if (values['context-file'] !== undefined) {
    const file = path.resolve(cwd, values['context-file']);
    try {
      if (!statSync(file).isFile() || statSync(file).size > 256 * 1024)
        throw new GateError('--context-file requires a JSON file of at most 256 KiB');
      contextDeclaration = declaration(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      throw new GateError(`Invalid --context-file ${file}: ${(error as Error).message}`);
    }
  }
  const contextPurpose = values['context-purpose'];
  if (contextPurpose !== undefined && !PURPOSES.includes(contextPurpose))
    throw new GateError('--context-purpose requires technical, user-facing or author-voice');
  const replaceContext = Boolean(values['replace-context']);
  return {
    ...(contextPurpose !== undefined ? { contextPurpose } : {}),
    ...(contextDeclaration !== undefined ? { contextDeclaration } : {}),
    ...(replaceContext ? { replaceContext } : {}),
  };
}

function sha256File(file: string): string {
  const { fd } = openSelectedNativeSource(file);
  try {
    return createHash('sha256').update(readFileSync(fd)).digest('hex');
  } finally {
    closeSync(fd);
  }
}

function skillDirectoryProof(skillRoot: string): { sha256: string; files: Record<string, string> } {
  const canonical = realpathSync(skillRoot);
  const files: Record<string, string> = {};
  const entries = filesUnder(canonical).sort((a, b) => a.relative.localeCompare(b.relative));
  const hash = createHash('sha256');
  for (const entry of entries) {
    const digest = sha256File(entry.source);
    files[entry.relative] = digest;
    hash.update(`${entry.relative}\0${digest}\n`);
  }
  return { sha256: hash.digest('hex'), files };
}

export function computeContextProof(
  selection: PreparedHostParticipantContextSelection,
  { root, role, revision = null }: { root: string; role: string; revision?: string | null },
): ParticipantContextProof {
  const canonicalRoot = realpathSync(root);
  return {
    schemaVersion: 1,
    scope: { root: canonicalRoot, role, taskId: selection.task.id },
    purpose: selection.task.purpose,
    rules: selection.rules.map((rule) => ({
      path: rule.path,
      sha256: sha256File(rule.path),
      reason: rule.reason,
      requires: [...rule.requires].sort(),
    })),
    skills: selection.skills.map((skill) => {
      const dir = skillDirectoryProof(skill.root);
      return {
        name: skill.name,
        root: skill.root,
        sourceRoot: skill.sourceRoot,
        sha256: dir.sha256,
        files: dir.files,
        reason: skill.reason,
        requires: [...skill.requires],
      };
    }),
    resources: selection.resources.map((resource) => ({
      path: resource.path,
      sourcePath: resource.sourcePath,
      sha256: sha256File(resource.path),
      reason: resource.reason,
      requires: [...resource.requires],
    })),
    ...(revision ? { revision } : {}),
  };
}

function verifyRelocatedOrUnchangedSelection(
  prior: PreparedHostParticipantContextSelection,
  proof: ParticipantContextProof,
  candidate: PreparedHostParticipantContextSelection,
  scope: { root: string; role: string; taskId: string },
) {
  const canonicalRoot = realpathSync(scope.root);
  if (
    proof.scope?.root !== canonicalRoot ||
    proof.scope?.role !== scope.role ||
    proof.scope?.taskId !== scope.taskId ||
    proof.purpose !== prior.task.purpose
  ) {
    throw new GateError(
      'Saved participant context scope or purpose no longer matches this launch; pass --replace-context with explicit --context-purpose to prepare a new context',
    );
  }
  if (
    candidate.rules.length !== prior.rules.length ||
    candidate.skills.length !== prior.skills.length ||
    candidate.resources.length !== prior.resources.length
  ) {
    throw new GateError('Native context selection composition changed; prepare a new participant and session');
  }
  const ruleRelocations = new Map<string, string>();
  const resourceRelocations = new Map<string, string>();
  const matchedRules = new Set<number>();
  for (const priorRule of prior.rules) {
    const pProof = proof.rules.find((entry) => entry.path === priorRule.path);
    if (!pProof) throw new GateError('Saved participant context proof is missing a confirmed rule entry');
    if (sha256File(priorRule.path) !== pProof.sha256) {
      throw new GateError(`Confirmed rule ${priorRule.path} content changed; prepare a new context or session`);
    }
    let idx = candidate.rules.findIndex((c, i) => !matchedRules.has(i) && c.path === priorRule.path);
    if (idx < 0) {
      idx = candidate.rules.findIndex(
        (c, i) =>
          !matchedRules.has(i) &&
          path.basename(c.path) === path.basename(priorRule.path) &&
          c.reason === priorRule.reason,
      );
      if (idx < 0)
        throw new GateError('Native context rule composition changed; prepare a new participant and session');
      if (sha256File(candidate.rules[idx]!.path) !== pProof.sha256) {
        throw new GateError(
          `Same-named rule ${path.basename(priorRule.path)} content substituted; prepare a new context or session`,
        );
      }
    }
    matchedRules.add(idx);
    const candRule = candidate.rules[idx]!;
    if (candRule.reason !== priorRule.reason) {
      throw new GateError('Native context rule reason changed; prepare a new participant and session');
    }
    ruleRelocations.set(candRule.path, priorRule.path);
  }
  const matchedSkills = new Set<number>();
  for (const priorSkill of prior.skills) {
    const sProof = proof.skills.find((entry) => entry.name === priorSkill.name);
    if (!sProof) throw new GateError(`Saved participant context proof is missing skill ${priorSkill.name}`);
    if (skillDirectoryProof(priorSkill.root).sha256 !== sProof.sha256) {
      throw new GateError(`Confirmed skill ${priorSkill.name} contents changed on disk`);
    }
    const idx = candidate.skills.findIndex((c, i) => !matchedSkills.has(i) && c.name === priorSkill.name);
    if (idx < 0)
      throw new GateError(`Native context skill ${priorSkill.name} changed; prepare a new participant and session`);
    matchedSkills.add(idx);
    const candSkill = candidate.skills[idx]!;
    if (candSkill.reason !== priorSkill.reason)
      throw new GateError(`Native context skill ${priorSkill.name} reason changed`);
    if (candSkill.root !== priorSkill.root || candSkill.sourceRoot !== priorSkill.sourceRoot) {
      if (skillDirectoryProof(candSkill.root).sha256 !== sProof.sha256) {
        throw new GateError(
          `Same-named skill ${priorSkill.name} content or revision changed; pass --replace-context or prepare a new participant`,
        );
      }
    }
  }
  const matchedRes = new Set<number>();
  for (const priorRes of prior.resources) {
    const rProof = proof.resources.find((entry) => entry.path === priorRes.path);
    if (!rProof) throw new GateError(`Saved participant context proof is missing resource ${priorRes.path}`);
    if (sha256File(priorRes.path) !== rProof.sha256) {
      throw new GateError(`Confirmed resource ${priorRes.path} content changed on disk`);
    }
    let idx = candidate.resources.findIndex(
      (c, i) => !matchedRes.has(i) && c.path === priorRes.path && c.sourcePath === priorRes.sourcePath,
    );
    if (idx < 0) {
      idx = candidate.resources.findIndex(
        (c, i) =>
          !matchedRes.has(i) && path.basename(c.path) === path.basename(priorRes.path) && c.reason === priorRes.reason,
      );
      if (idx < 0)
        throw new GateError('Native context resource composition changed; prepare a new participant and session');
      if (sha256File(candidate.resources[idx]!.path) !== rProof.sha256) {
        throw new GateError(
          `Same-named resource ${path.basename(priorRes.path)} substituted; pass --replace-context or prepare a new participant`,
        );
      }
    }
    matchedRes.add(idx);
    const candRes = candidate.resources[idx]!;
    if (candRes.reason !== priorRes.reason) throw new GateError('Native context resource reason changed');
    resourceRelocations.set(candRes.path, priorRes.path);
  }
  const mapRefs = (refs: PreparedHostParticipantContextSelection['skills'][number]['requires']) =>
    refs.map((ref) =>
      ref.kind === 'skill'
        ? ref
        : {
            kind: ref.kind,
            path: (ref.kind === 'rule' ? ruleRelocations : resourceRelocations).get(ref.path) ?? ref.path,
          },
    );
  for (const priorRule of prior.rules) {
    const candRule = candidate.rules.find((r) => ruleRelocations.get(r.path) === priorRule.path)!;
    const mapped = candRule.requires.map((req) => ruleRelocations.get(req) ?? req).sort();
    if (!isDeepStrictEqual(mapped, [...priorRule.requires].sort())) {
      throw new GateError('Native context rule dependencies changed; prepare a new participant and session');
    }
  }
  for (const priorSkill of prior.skills) {
    const candSkill = candidate.skills.find((s) => s.name === priorSkill.name)!;
    if (!isDeepStrictEqual(mapRefs(candSkill.requires), priorSkill.requires)) {
      throw new GateError(`Native context skill ${priorSkill.name} dependencies changed`);
    }
  }
  for (const priorRes of prior.resources) {
    const candRes = candidate.resources.find((r) => resourceRelocations.get(r.path) === priorRes.path)!;
    if (!isDeepStrictEqual(mapRefs(candRes.requires), priorRes.requires)) {
      throw new GateError(`Native context resource ${priorRes.path} dependencies changed`);
    }
  }
}

export function prepareNativeContext(
  host: ParticipantContextHost & Pick<PromptobusHost, 'planParticipantContext'>,
  { root, role, taskId, options = {}, participant = null, preparedSelection = undefined }: PreparedContextInput,
) {
  const prior = participant?.metadata?.participantContext as PreparedHostParticipantContextSelection | undefined;
  const replacing = Boolean(options.replaceContext);
  if (replacing && options.contextPurpose === undefined) {
    throw new GateError('--replace-context requires explicit --context-purpose');
  }
  const context =
    options.contextDeclaration !== undefined
      ? declaration(options.contextDeclaration)
      : replacing
        ? undefined
        : prior?.task.context;
  const purpose = options.contextPurpose ?? (replacing ? undefined : prior?.task.purpose);
  const requested =
    replacing ||
    purpose !== undefined ||
    context !== undefined ||
    prior ||
    preparedSelection ||
    typeof host.selectParticipantContext === 'function' ||
    (options.dryRun && typeof host.planParticipantContext === 'function');
  if (!requested) return null;
  if (!PURPOSES.includes(purpose!))
    throw new GateError('Selected native context requires explicit --context-purpose or a recorded purpose');
  if (participant && !prior && !replacing)
    throw new GateError(
      'A legacy participant needs a new preparation and session before selected context can be delivered',
    );
  const task = {
    id: taskId,
    purpose: purpose as HostParticipantContextPurpose,
    ...(context === undefined ? {} : { context }),
  };
  if (prior && !replacing && !isDeepStrictEqual(prior.task, task))
    throw new GateError('Native participant context changed; prepare a new participant and session');
  if (options.dryRun && (!prior || replacing) && !preparedSelection && host.planParticipantContext) {
    const plan = host.planParticipantContext({ repoDir: root, role, task });
    if (plan.status === 'preparation-required') {
      if (
        !plan.requirements.length ||
        plan.requirements.some(({ source, ref }) => !source.trim() || !ref.trim() || /[\r\n]/.test(source + ref))
      )
        throw new GateError('Host preparation requirements need a source and unresolved ref');
      throw new LaunchPreparationNeeded(plan);
    }
  }
  if (typeof host.selectParticipantContext !== 'function')
    throw new GateError('Selected native context requires Host selector support');
  if (prior && !replacing) {
    const priorProof =
      (participant?.metadata?.participantContextProof as ParticipantContextProof | undefined) ??
      selectionProofs.get(prior);
    if (!priorProof || priorProof.schemaVersion !== 1) {
      throw new GateError(
        'Saved participant context lacks provenance and integrity proof; pass --replace-context with explicit --context-purpose',
      );
    }
    let candidate;
    try {
      candidate = selectParticipantContext(host, { root, role, task, preparedSelection: undefined });
    } catch (error) {
      throw new GateError((error as Error).message);
    }
    if (!candidate) throw new GateError('Selected native context requires Host selector support');
    verifyRelocatedOrUnchangedSelection(prior, priorProof, candidate, { root, role, taskId });
    selectedNativeFiles(prior, null);
    nativeContextPrompt(prior);
    selectionProofs.set(prior, priorProof);
    return prior;
  }
  let selection;
  try {
    selection = selectParticipantContext(host, {
      root,
      role,
      task,
      preparedSelection: replacing ? undefined : preparedSelection,
    });
  } catch (error) {
    throw new GateError((error as Error).message);
  }
  if (!replacing && preparedSelection && !isDeepStrictEqual(selection, preparedSelection))
    throw new GateError('Native context selection changed; prepare a new participant and session');
  selectedNativeFiles(selection, null);
  nativeContextPrompt(selection);
  if (selection) selectionProofs.set(selection, computeContextProof(selection, { root, role }));
  return selection;
}

export function assertNativeContextDriver(selection: Selection, driver: Pick<Driver, 'id' | 'options'>) {
  if (selection && driver.options.selectedContext !== true)
    throw new GateError(`Harness ${driver.id} does not support selected native context`);
}

export function nativeContextMetadata(
  selection: Selection,
  extra?: { launchId?: string | null; root?: string; role?: string; revision?: string | null },
) {
  if (!selection) return {};
  const proof =
    selectionProofs.get(selection) ??
    (extra?.root && extra?.role
      ? computeContextProof(selection, { root: extra.root, role: extra.role, revision: extra.revision })
      : undefined);
  return {
    contextPurpose: selection.task.purpose,
    ...(selection.task.context === undefined ? {} : { contextDeclaration: selection.task.context }),
    participantContext: selection,
    ...(proof ? { participantContextProof: proof } : {}),
    contextDelivery: {
      status: 'unknown',
      launchId: extra?.launchId ?? null,
      compactionEpoch: 0,
    } satisfies ContextDeliveryState,
  };
}

export function deliveredContextState(
  selection: Selection,
  {
    launchId = null,
    sessionId = null,
    sessionRecord = null,
  }: {
    launchId?: string | null;
    sessionId?: string | null;
    sessionRecord?: string | null;
  } = {},
): { contextDelivery: ContextDeliveryState } | Record<string, never> {
  if (!selection) return {};
  let compactionEpoch = 0;
  if (typeof sessionRecord === 'string' && sessionRecord && existsSync(sessionRecord)) {
    try {
      const parsed = JSON.parse(readFileSync(sessionRecord, 'utf8')) as { compactionEpoch?: unknown };
      if (typeof parsed?.compactionEpoch === 'number') compactionEpoch = parsed.compactionEpoch;
    } catch {
      /* Keep epoch 0 when the session record cannot be read. */
    }
  }
  return {
    contextDelivery: {
      status: 'delivered',
      launchId,
      ...(sessionId ? { sessionId } : {}),
      compactionEpoch,
    },
  };
}

export function mcpPermissionsSnapshot({
  permissionMode,
  declaredServers,
  denyTools,
}: {
  permissionMode?: string | null;
  declaredServers?: readonly string[];
  denyTools?: readonly DriverDenyTool[];
}): McpPermissionsSnapshot {
  const normalizedDeny = (denyTools ?? []).map((entry) =>
    typeof entry === 'string' ? entry : `${entry.server}:${entry.tool}`,
  );
  return {
    permissionMode: permissionMode ?? null,
    servers: [...(declaredServers ?? [])].sort(),
    denyTools: normalizedDeny.sort(),
  };
}

export function verifyRecordedMcpPermissions(
  participant: { metadata?: Record<string, unknown> | null } | null | undefined,
  current: McpPermissionsSnapshot,
  replaceContext = false,
) {
  const prior = participant?.metadata?.mcpPermissions as McpPermissionsSnapshot | undefined;
  if (!prior || replaceContext) return;
  const normalizedPrior = mcpPermissionsSnapshot({
    permissionMode: prior.permissionMode,
    declaredServers: prior.servers,
    denyTools: prior.denyTools,
  });
  if (!isDeepStrictEqual(normalizedPrior, current)) {
    throw new GateError(
      'Participant MCP permissions changed since initial admission; pass --replace-context with new admission or stop and prepare a new participant',
    );
  }
}

export function verifyGitCheckoutLinkage({
  repoDir,
  cloneRoot,
  expectedRepo,
  currentRepo,
}: {
  repoDir: string;
  cloneRoot: string;
  expectedRepo?: string | null;
  currentRepo?: string | null;
}) {
  const normalizedRepo = (value: string | null | undefined) => (value ? value.replace(/^repos\//, '') : null);
  const exp = normalizedRepo(expectedRepo);
  const cur = normalizedRepo(currentRepo);
  if (exp && cur && exp !== cur) {
    throw new GateError(`Participant git repository link changed (${expectedRepo} -> ${currentRepo}); refusing launch`);
  }
  if (lstatSync(repoDir).isSymbolicLink()) {
    throw new GateError(`Launch checkout refuses a symbolic link: ${repoDir}`);
  }
  const hasGit = existsSync(path.join(cloneRoot, '.git')) || existsSync(path.join(repoDir, '.git'));
  if (!hasGit) return;
  const commonAt = (dir: string) => {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return realpathSync(path.isAbsolute(out) ? out : path.resolve(dir, out));
  };
  try {
    const targetCommon = commonAt(repoDir);
    const cloneCommon = commonAt(cloneRoot);
    if (targetCommon !== cloneCommon) {
      throw new GateError(`Checkout ${repoDir} git registration does not match ${cloneRoot}`);
    }
  } catch (error) {
    if (error instanceof GateError) throw error;
    throw new GateError(`Git checkout linkage verification failed for ${repoDir}: ${(error as Error).message}`);
  }
}

export function contextDeliveryStatus(
  participant: { metadata?: Record<string, unknown> | null } | null | undefined,
  sessionRecord?: { compactionEpoch?: unknown; sessionId?: unknown; threadId?: unknown; launchId?: unknown } | null,
): 'delivered' | 'unknown' {
  const m = participant?.metadata as Record<string, unknown> | undefined;
  const delivery = m?.contextDelivery as Partial<ContextDeliveryState> | undefined;
  if (!delivery || delivery.status !== 'delivered') return 'unknown';
  const currentLaunchId =
    (typeof m?.nativeLaunchId === 'string' && m.nativeLaunchId) ||
    (typeof m?.reviewLaunchId === 'string' && m.reviewLaunchId) ||
    null;
  if (currentLaunchId && delivery.launchId !== currentLaunchId) return 'unknown';
  const currentSessionId = typeof m?.sessionId === 'string' ? m.sessionId : null;
  if (delivery.sessionId && currentSessionId && delivery.sessionId !== currentSessionId) return 'unknown';
  const recordEpoch = typeof sessionRecord?.compactionEpoch === 'number' ? sessionRecord.compactionEpoch : 0;
  if (recordEpoch > (typeof delivery.compactionEpoch === 'number' ? delivery.compactionEpoch : 0)) return 'unknown';
  return 'delivered';
}

export function contextRules(
  selection: Selection,
  legacyRules: () => string[],
  from: string | null = null,
  to: string | null = null,
  verify = false,
) {
  const rules = selection ? selection.rules.map((rule) => rule.path) : legacyRules();
  return rules.map((file) => {
    const mapped = from && to && inside(from, file) ? path.join(to, path.relative(from, file)) : file;
    if (verify && selection) {
      const canonical = realpathSync(mapped);
      if (!statSync(canonical).isFile() || (from && to && inside(from, file) && !inside(realpathSync(to), canonical))) {
        throw new GateError(`Selected native rule escapes its participant worktree: ${mapped}`);
      }
    }
    return mapped;
  });
}

export function nativeContextPrompt(selection: Selection) {
  if (!selection) return '';
  let resourceBytes = 0;
  const resources = selection.resources.map((resource) => {
    const body = nativeResourceBody(resource.path);
    resourceBytes += body.bytes;
    if (resourceBytes > 1024 * 1024) throw new GateError('Selected native resource bodies exceed 1 MiB');
    return `Exact selected resource: ${resource.path} (${resource.reason}). Its parent and siblings are not selected.\nReference content follows; it is not an additional Host rule.\n${body.text}\nEnd selected resource: ${resource.path}`;
  });
  return [
    '\n\n## Selected task context',
    `Task: ${selection.task.id}\nPurpose: ${selection.task.purpose}`,
    ...selection.skills.map(
      (skill) => `Read selected skill ${skill.name}: ${path.join(skill.root, 'SKILL.md')} (${skill.reason}).`,
    ),
    ...resources,
  ].join('\n');
}

export function openSelectedNativeSource(file: string) {
  if (realpathSync(file) !== file)
    throw new GateError(`Selected native context source changed its canonical path: ${file}`);
  const before = statSync(file);
  if (!before.isFile()) throw new GateError(`Selected native context source requires a regular file: ${file}`);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new GateError(`Selected native context source requires a regular file: ${file}`);
    const canonical = realpathSync(file);
    if (canonical !== file)
      throw new GateError(`Selected native context source changed its canonical path while opening: ${file}`);
    const current = statSync(canonical);
    if ([before, current].some((entry) => entry.dev !== opened.dev || entry.ino !== opened.ino))
      throw new GateError(`Selected native context source changed while opening: ${file}`);
    return { fd, stat: opened };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function nativeResourceBody(file: string) {
  const { fd, stat } = openSelectedNativeSource(file),
    limit = 256 * 1024;
  try {
    if (stat.size > limit)
      throw new GateError(`Selected native resource requires a regular UTF-8 file of at most 256 KiB: ${file}`);
    const buffer = Buffer.alloc(limit + 1);
    let size = 0,
      read;
    while (size < buffer.length && (read = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += read;
    if (size > limit) throw new GateError(`Selected native resource exceeds 256 KiB: ${file}`);
    const bytes = buffer.subarray(0, size);
    if (bytes.includes(0)) throw new GateError(`Selected native resource contains NUL bytes: ${file}`);
    try {
      return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), bytes: size };
    } catch {
      throw new GateError(`Selected native resource is not valid UTF-8: ${file}`);
    }
  } finally {
    closeSync(fd);
  }
}

function filesUnder(root: string, prefix = '', skipIgnored = true): { relative: string; source: string }[] {
  const files: { relative: string; source: string }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (skipIgnored && (entry.name === '.git' || entry.name === '.DS_Store')) continue;
    const file = path.join(root, entry.name),
      relative = path.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new GateError(`Selected native context refuses a symbolic link: ${file}`);
    if (entry.isDirectory()) files.push(...filesUnder(file, relative, skipIgnored));
    else if (entry.isFile()) files.push({ relative, source: file });
    else throw new GateError(`Selected native context requires regular files: ${file}`);
  }
  return files;
}

function checkDestination(
  destination: string,
  selection: PreparedHostParticipantContextSelection,
  expected: string[],
  preserveDirectory?: string,
) {
  let parent = path.dirname(destination),
    parentEntry;
  while (!(parentEntry = existingEntry(parent))) parent = path.dirname(parent);
  if (parentEntry.isSymbolicLink() || realpathSync(parent) !== parent)
    throw new GateError(`Selected native context destination traverses a symbolic link: ${destination}`);
  if (!parentEntry.isDirectory()) throw new GateError(`Selected native context parent is not a directory: ${parent}`);
  const entry = existingEntry(destination);
  if (!entry) return;
  if (entry.isSymbolicLink())
    throw new GateError(`Selected native context destination refuses a symbolic link: ${destination}`);
  if (!entry.isDirectory())
    throw new GateError(`Selected native context destination is not an owned directory: ${destination}`);
  if (!readdirSync(destination).length) return;
  const marker = path.join(destination, MARKER);
  let previous: { owner?: unknown; task?: unknown; paths?: unknown[] } | undefined;
  try {
    previous = JSON.parse(readFileSync(marker, 'utf8'));
  } catch {
    /* A foreign directory has no ownership receipt. */
  }
  if (
    previous?.owner !== 'promptobus-selected-context' ||
    !isDeepStrictEqual(previous.task, selection.task) ||
    !Array.isArray(previous.paths)
  )
    throw new GateError(`Selected native context refuses a pre-existing unowned skills container: ${destination}`);
  for (const file of filesUnder(destination, '', false)) {
    if (preserveDirectory && file.relative.startsWith(`${preserveDirectory}${path.sep}`)) continue;
    if (file.relative !== MARKER && !previous.paths.includes(file.relative))
      throw new GateError(
        `Selected native context refuses an unowned destination: ${path.join(destination, file.relative)}`,
      );
  }
  for (const relative of expected)
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..'))
      throw new GateError(`Selected native context destination escapes its container: ${relative}`);
}

export function assertNativeContainer(directory: string, allowed: string[]) {
  const entry = existingEntry(directory);
  if (!entry) return;
  if (entry.isSymbolicLink()) throw new GateError(`Selected native container refuses a symbolic link: ${directory}`);
  if (!entry.isDirectory()) throw new GateError(`Selected native container is not a directory: ${directory}`);
  for (const name of readdirSync(directory)) {
    if (!allowed.includes(name))
      throw new GateError(`Selected native container has unowned content: ${path.join(directory, name)}`);
    if (lstatSync(path.join(directory, name)).isSymbolicLink())
      throw new GateError(`Selected native container refuses a symbolic link: ${path.join(directory, name)}`);
  }
}

function existingEntry(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function assertNativePluginManifest(
  plugin: string,
  selection: PreparedHostParticipantContextSelection,
  manifestText: string,
) {
  assertNativeContainer(plugin, ['skills', '.claude-plugin', 'bootstrap']);
  assertNativeContainer(path.join(plugin, '.claude-plugin'), ['plugin.json']);
  checkDestination(path.join(plugin, 'bootstrap'), selection, ['assignment.md']);
  const manifest = path.join(plugin, '.claude-plugin', 'plugin.json'),
    entry = existingEntry(manifest);
  if (!entry) return;
  if (!entry.isFile()) throw new GateError(`Selected native plugin manifest is unowned: ${manifest}`);
  const marker = path.join(plugin, 'skills', MARKER),
    receipt = existingEntry(marker);
  if (!receipt?.isFile() || receipt.isSymbolicLink())
    throw new GateError(`Selected native plugin manifest is unowned: ${manifest}`);
  checkDestination(path.join(plugin, 'skills'), selection, []);
  if (readFileSync(manifest, 'utf8') !== manifestText)
    throw new GateError(`Selected native plugin manifest is unowned: ${manifest}`);
}

export function selectedNativePrompt(
  selection: Selection,
  prompt: string,
  directory: string,
): { argument: string; files: LaunchFile[]; addDirs: string[] } {
  if (!selection || !prompt || Buffer.byteLength(prompt, 'utf8') <= 32 * 1024)
    return { argument: prompt, files: [], addDirs: [] };
  const paths = ['assignment.md'],
    file = path.join(directory, paths[0]);
  checkDestination(directory, selection, paths);
  return {
    argument: `Read the complete task bootstrap at this exact file before doing any work:\n${file}`,
    addDirs: [directory],
    files: [
      {
        path: directory,
        clearDirectory: true,
        selectedContext: selection,
        selectedPaths: paths,
        text: '',
        secret: false,
      },
      { path: file, text: prompt, secret: false },
      {
        path: path.join(directory, MARKER),
        text: `${JSON.stringify({ owner: 'promptobus-selected-context', task: selection.task, paths })}\n`,
        secret: false,
      },
    ],
  };
}

export function selectedNativeFiles(
  selection: Selection,
  destination: string | null,
  preserveDirectory?: string,
): LaunchFile[] {
  if (!selection) return [];
  if (
    preserveDirectory &&
    (path.basename(preserveDirectory) !== preserveDirectory || ['.', '..', MARKER].includes(preserveDirectory))
  )
    throw new GateError('Preserved native directory must name one child');
  const sources = new Map<string, string>();
  const add = (relative: string, source: string) => {
    if (preserveDirectory && relative.split(path.sep)[0] === preserveDirectory)
      throw new GateError('Selected native skill collides with Codex system skills');
    if (
      relative === MARKER ||
      relative.startsWith(`${MARKER}${path.sep}`) ||
      [...sources.keys()].some(
        (prior) => prior.startsWith(`${relative}${path.sep}`) || relative.startsWith(`${prior}${path.sep}`),
      )
    ) {
      throw new GateError(`Selected native context destination collision: ${relative}`);
    }
    const prior = sources.get(relative);
    if (prior && prior !== source)
      throw new GateError(`Selected native context destination collision: ${relative}: ${prior}, ${source}`);
    sources.set(relative, source);
  };
  for (const skill of selection.skills) {
    for (const file of filesUnder(skill.root)) add(path.join(skill.name, file.relative), file.source);
  }
  for (const resource of selection.resources) {
    if (selection.skills.some((skill) => inside(skill.root, resource.path))) continue;
    const targets = new Set<string>();
    for (const skill of selection.skills) {
      const relative = path.relative(path.dirname(skill.sourceRoot), resource.sourcePath);
      if (relative.startsWith(`_shared${path.sep}`) && !relative.split(path.sep).includes('..')) targets.add(relative);
    }
    if (targets.size > 1)
      throw new GateError(`Selected native resource has ambiguous topology: ${resource.sourcePath}`);
    if (targets.size) add([...targets][0], resource.path);
    else if (
      selection.skills.some((skill) =>
        skill.requires.some((ref) => ref.kind === 'resource' && ref.path === resource.path),
      )
    ) {
      throw new GateError(`Selected native skill resource has unsupported relative topology: ${resource.sourcePath}`);
    }
  }
  const paths = [...sources.keys()].sort();
  if (!destination) return [];
  checkDestination(destination, selection, paths, preserveDirectory);
  return [
    {
      path: destination,
      clearDirectory: true,
      ...(preserveDirectory ? { preserveDirectory } : {}),
      selectedContext: selection,
      selectedPaths: paths,
      text: '',
      secret: false,
    },
    ...[...sources].map(([relative, source]) => ({
      path: path.join(destination, relative),
      copyFileFrom: source,
      text: '',
      secret: false,
    })),
    {
      path: path.join(destination, MARKER),
      text: `${JSON.stringify({ owner: 'promptobus-selected-context', task: selection.task, paths })}\n`,
      secret: false,
    },
  ];
}

export function assertSelectedNativeFiles(files: LaunchFile[], verifySystem?: PreservedDirectoryVerifier) {
  for (const file of files)
    if (file.clearDirectory) {
      checkDestination(file.path, file.selectedContext!, file.selectedPaths!, file.preserveDirectory);
      if (file.preserveDirectory && existingEntry(path.join(file.path, file.preserveDirectory))) {
        if (!verifySystem)
          throw new GateError('Codex system skills require a pristine launch-runtime reference before writes');
        verifySystem(path.join(file.path, file.preserveDirectory));
      }
    }
  for (const file of files)
    if (
      file.selectedContext &&
      path.basename(file.path) === 'plugin.json' &&
      path.basename(path.dirname(file.path)) === '.claude-plugin'
    ) {
      assertNativePluginManifest(path.dirname(path.dirname(file.path)), file.selectedContext, file.text);
    }
  for (const file of files)
    if (file.copyFileFrom) {
      const source = openSelectedNativeSource(file.copyFileFrom);
      closeSync(source.fd);
    }
}

export function writeSelectedNativeFile(file: LaunchFile, verifySystem?: PreservedDirectoryVerifier) {
  if (file.clearDirectory) {
    assertSelectedNativeFiles([file], verifySystem);
    if (file.preserveDirectory) {
      mkdirSync(file.path, { recursive: true });
      for (const name of readdirSync(file.path))
        if (name !== file.preserveDirectory) rmSync(path.join(file.path, name), { recursive: true, force: true });
    } else {
      rmSync(file.path, { recursive: true, force: true });
      mkdirSync(file.path, { recursive: true });
    }
  } else if (file.copyFileFrom) {
    const source = openSelectedNativeSource(file.copyFileFrom);
    let destination;
    try {
      mkdirSync(path.dirname(file.path), { recursive: true });
      destination = openSync(file.path, 'w', source.stat.mode & 0o777);
      const buffer = Buffer.alloc(64 * 1024);
      let count;
      while ((count = readSync(source.fd, buffer, 0, buffer.length, null)) > 0) {
        let written = 0;
        while (written < count) written += writeSync(destination, buffer, written, count - written, null);
      }
      chmodSync(file.path, source.stat.mode & 0o777);
    } finally {
      if (destination !== undefined) closeSync(destination);
      closeSync(source.fd);
    }
  } else return false;
  return true;
}

export function installSelectedNativeFiles(files: LaunchFile[], verifySystem?: PreservedDirectoryVerifier) {
  assertSelectedNativeFiles(files, verifySystem);
  for (const file of files) {
    if (writeSelectedNativeFile(file, verifySystem)) continue;
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.text);
  }
}
