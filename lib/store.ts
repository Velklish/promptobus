import { persistWake } from '../dist/sidecar.js';
import { previewTaskFacts } from '../dist/v1/engine.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CHECKPOINT_MARK, CHECKPOINT_NAME, prepareCheckpoint, readReviewerCheckpoints } from './reviewer-checkpoint.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { artifactClaimsInResult, recordRefusal } from './handoff.js';
import { warn } from './util.js';
import { bbObservationFields } from './observed-session.js';
import {
  addrDir,
  addressOf,
  bindingNames,
  brokenNote,
  claimRoute,
  dropBinding,
  FOREIGN_MARK,
  FOREIGN_ROUTE,
  MAILBOX_COPY,
  boundSessionOf,
  foreignSessionOf,
  foreignTaskLine,
  GateError,
  holdsSession,
  isAddress,
  MECHANISM_VERSION_FIELD,
  MESSAGE_TYPES,
  newTaskIdentity,
  onTaskLock,
  openEngine,
  ORCHESTRATOR,
  ownerOf,
  participantFileStem,
  PromptobusError,
  listArtifacts,
  readBinding,
  requireTaskId,
  roleOf,
  ROOT_DIR,
  sessionFile,
  sessionIdOf,
  sessionOf,
  slugify,
  stampOfId,
  TASK_TITLE_SEP,
  tasksDir,
  validate,
  withTaskLock as lockTask,
  withTaskLockAsync as lockTaskAsync,
  workersDir,
  writeBinding,
  writeWake,
  readWake,
  wakeFile,
  addressList,
  admitsAddress,
  APPROVER,
  EDITS_TREE,
  READS_DIFF,
  registryOf,
  roleEntry,
  SHIPPED_REGISTRY,
  WRITES_MAIN_TREE,
  unboundContact,
} from '../dist/index.js';
import { writeJsonAtomic } from '../dist/fs/atomic.js';
import { requireSynchronousAuthority } from '../dist/fs/lock.js';
import { artifactsDir, blobsDir, brokenArtifactsDir, filesDir, messagesDir } from '../dist/v1/layout.js';
import { RECORD_ID_RE } from '../dist/v1/model.js';
import { writeTask } from '../dist/v1/store.js';

import type {
  ArtifactV1,
  BrokenNote,
  CapabilitiesSnapshot,
  Engine,
  HistoryQuery,
  Mailbox,
  MessageV1,
  OutgoingMessage,
  Ownership,
  ParticipantV1,
  PromptobusHost,
  RecoverResult,
  RoleRegistry,
  SenderCaller,
  SentMessage,
  TaskV1,
} from '../dist/index.js';

interface IdentityScope {
  home: string;
  task: string | null;
  address: string | null;
}
interface IdentityAnswer {
  harness?: string | null;
  id: string | null;
  reason: string;
  why: string | null;
  candidates: unknown[];
}
type IdentityReader = (env: NodeJS.ProcessEnv, scope: IdentityScope | null) => IdentityAnswer | null;
type AdapterRoutingDecision =
  | { allow: true; deny?: never; reason?: never }
  | { deny: true; reason: string; allow?: never };
type ContactTask = Pick<TaskV1, 'id' | 'participants'> & Partial<Pick<TaskV1, 'parent' | 'adapter'>>;
type BindingCheck = (home: string, task: ContactTask, participant: ParticipantV1) => boolean;
type MessageHeader = Omit<MessageV1, 'body' | 'protocolVersion'> & { firstLine?: string };
interface HeaderOptions {
  statusLine?: boolean;
}
interface MessageRead {
  file: string;
  type: string;
  purpose: string | null;
}
interface ContactRoute {
  address: string | null;
  task: string;
  types: readonly string[];
}
interface TaskHints {
  spawnRepo: string;
  spawnNewTask: string;
}
interface SendHints {
  status: string;
  registry?: RoleRegistry;
}
interface CreateTaskInput {
  id?: string;
  title?: string;
  adapter?: Record<string, unknown>;
  owner?: string | null;
  parent?: string;
  teamlead?: string;
}
interface RetitleOptions {
  title?: string | null;
  fromLines?: boolean;
  explicit?: boolean;
  restamp?: boolean;
  session?: string | null;
}
interface DeclaredIdentity {
  role?: unknown;
  home?: unknown;
  task?: unknown;
}

// Keep these adapter-local path helpers for lib/ callers without widening the package entry.
export { artifactsDir, blobsDir, brokenArtifactsDir, filesDir, messagesDir };

// Adapter of the bus over Promptobus. The core — tasks, participants,
// mailboxes, artifacts, recoverable fan-out, history, task-directory files and the MCP factory
// — lives in the package TypeScript core and knows nothing about the workspace.
//
// What remains here is what the core must not know: finding the workspace root, the store
// path inside it, session identity, human diagnostics, routing policy
// and the mechanism address grammar.
//
// **There is no compatibility layer any more.** The package has one surface — v1 — and
// bus consumers call it with v1 models: `TaskV1` (title, status, participants, `adapter`
// with mechanism fields), `ParticipantV1` (id, role, harness, mode, session reference,
// capabilities and mechanism `metadata`), `MessageV1` (sender and recipients — participant
// ids). This module makes no promise that "names and signatures stay the same": it is the
// mechanism door, not a second layer over the core. Helpers that v1 does not and cannot
// give — address to participant record, the foreign-mailbox gate vocabulary, the task title
// from tracks, "session → task" bindings — live here explicitly and without compatibility
// promises.
//
// **Import is by path to `dist`, not by package name.** From a checkout the command works
// only after a build — `npm run build`. A tarball user is unaffected: `dist`
// ships in the package.
//
// Every other bus module still imports `./store.js`: the boundary sits here,
// and they have no reason to know about `dist`.
export {
  // addresses and grammar
  ORCHESTRATOR,
  isAddress,
  addrDir,
  roleOf,
  addressOf,
  workerAddress,
  reviewerAddress,
  approverAddress,
  participantFileStem,
  SLUG_MAX,
  slugify,
  newTaskIdentity,
  stampOfId,
  TASK_TITLE_SEP,
  // foreign-mailbox gate vocabulary
  GateError,
  FOREIGN_MARK,
  FOREIGN_ROUTE,
  MAILBOX_CLAIMED_MARK,
  foreignTaskLine,
  claimRoute,
  brokenNote,
  // session identity on the participant record and its check
  sessionOf,
  sessionIdOf,
  sameSession,
  foreignSessionOf,
  holdsSession,
  startedOf,
  // message types, protocol v1 refusal codes, and the open fan-out lease
  MESSAGE_TYPES,
  ERROR_CODES,
  PromptobusError,
  // task-directory paths and files the store does not hold
  taskDir,
  tasksDir,
  workersDir,
  sessionsDir,
  sessionFile,
  wakeFile,
  healthFile,
  stallsFile,
  wardenLogFile,
  wardenMarkFile,
  // liveness and the warden
  pidAlive,
  WARDEN_BEAT_SEC,
  liveWarden,
  claimWarden,
  beatWarden,
  clearWarden,
  readWake,
  writeWake,
  readHealth,
  writeHealth,
  logWarden,
  tailWardenLog,
  readWardenExit,
  readWardenGeneration,
  writeWardenExit,
  clearWardenExit,
  // end-of-turn marks and the session transcript the guard saw
  lastTurnAt,
  markTurn,
  markTranscript,
  readTranscript,
  // busy journal-lock refusal
} from '../dist/index.js';

// Root of the bus store inside the workspace. This is `.promptobus`: mail,
// participants and artifacts live in protocol v1.
// The `PROMPTOBUS_HOME` environment variable takes its name from here.
export const PROMPTOBUS_REL = ROOT_DIR;

// Earlier v1 writers stamped this value on sessionless root routes. It cannot identify a driver.
export const LEGACY_ROOT_ROUTE_MARKER = 'claude';

export function promptobusHome(root: string, host: PromptobusHost | null | undefined) {
  if (host == null) throw new Error('promptobusHome: host is required');
  return path.join(root, PROMPTOBUS_REL);
}

// Who this session is — the drivers' answer, injected rather than imported: the core
// cannot reach them, and 02-host.md § Session identity carries the measurement that says so.
let readIdentity: IdentityReader | null = null;
let saidUnbound = false;
const identityEnvironments = new AsyncLocalStorage<NodeJS.ProcessEnv>();
const identityEnvironment = () => identityEnvironments.getStore() ?? process.env;

export function withIdentityEnvironment<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  return identityEnvironments.run(env, fn);
}

export function bindSessionIdentity(fn: IdentityReader | null) {
  readIdentity = typeof fn === 'function' ? fn : null;
}

/**
 * `null` is an answer here, never a silence. Unbound, the core says so once instead of
 * falling back to one harness's variable — the fallback IS the defect (ADR-019).
 */
function currentIdentity(env = identityEnvironment(), scope: IdentityScope | null = null) {
  if (!readIdentity) {
    if (!saidUnbound) {
      saidUnbound = true;
      warn(
        'session identity: no driver registry is bound to this process, so no harness can name itself — ' +
          'task ownership stays unestablished for this call',
      );
    }
    return null;
  }
  const answer = readIdentity(env, scope);
  // Only the CONTESTED null is worth a person's attention. An environment that names no
  // harness is a legal state — a plain shell, a stand — and its reason stays on the
  // resolver's `why` for a caller that shows it.
  if (contestedIdentity(answer)) warnOnce(`session identity: ${answer.why}`);
  return answer;
}

export function sessionIdentity(env = identityEnvironment(), scope: IdentityScope | null = null) {
  return currentIdentity(env, scope)?.id ?? null;
}

// Too much rather than too little. Named by the resolver's own state, not counted here:
// counting was what read two variables as none.
export function contestedIdentity(
  answer: IdentityAnswer | null | undefined,
): answer is IdentityAnswer & { reason: 'contested' | 'contested-records' } {
  return answer?.reason === 'contested' || answer?.reason === 'contested-records';
}

/**
 * The resolver's whole answer, for a caller whose refusal must SAY why there is no identity.
 * `sessionIdentity` drops everything but the id, and "none" and "contested" then look alike.
 */
export function sessionIdentityReport(env = identityEnvironment(), scope: IdentityScope | null = null) {
  const answer = readIdentity ? readIdentity(env, scope) : null;
  return answer ?? { id: null, reason: 'none', why: 'no driver registry is bound to this process', candidates: [] };
}

export function writeDriverWake(
  home: string,
  task: string,
  address: string,
  harness: string,
  env: NodeJS.ProcessEnv,
  point: Parameters<typeof persistWake>[3],
) {
  if (address !== ORCHESTRATOR) return writeWake(home, task, address, point);
  const owner = participantOf(readTask(home, task), address);
  if (!owner || owner.harness !== 'unknown' || !ownerOf(owner)) return writeWake(home, task, address, point);
  return withTaskLock(home, task, () => {
    const meta = readTask(home, task);
    const current = participantOf(meta, address);
    if (
      meta.status !== 'active' ||
      !current ||
      !unboundContact(current) ||
      !point.session ||
      ownerOf(current) !== point.session
    )
      return false;
    const identity = sessionIdentityReport(env);
    if (identity.reason !== 'resolved' || identity.id !== point.session || identity.harness !== harness) return false;
    return persistWake(home, task, address, point, harness);
  });
}

const saidWhy = new Set<string>();

function warnOnce(text: string) {
  if (saidWhy.has(text)) return;
  saidWhy.add(text);
  warn(text);
}

// --- engine v1 -------------------------------------------------------------------

// The consumer supplies the route rule; core reads roles from participant records.
const GOVERNANCE = Object.freeze(
  Object.fromEntries(
    SHIPPED_REGISTRY.entries.filter((entry) => entry.layer === 'governance').map((entry) => [entry.name, entry.name]),
  ),
);
const SIBLING_TYPES = Object.freeze(['question', 'answer', 'status', 'artifact']);

function rootTeamlead(
  home: string,
  task: ContactTask,
  participant: ParticipantV1,
): participant is ParticipantV1 & { metadata: { childTask: string } } {
  if (task.parent !== undefined || participant.role !== GOVERNANCE.teamlead) return false;
  const childId = participant.metadata?.childTask;
  if (typeof childId !== 'string') return false;
  try {
    const child = readTask(home, childId);
    const bound = sessionIdOf(participant);
    const owner = ownerOf(participantOf(child, ORCHESTRATOR));
    return child.parent === task.id && !!bound && !!owner && bound === owner;
  } catch {
    return false;
  }
}

/** The participant mailbox of an address: its primary address and the slots read as one; `alias` when
 * the address is an address alias (ADR-028). */
export function mailboxOf(home: string, id: string, addr: string): Mailbox {
  const self = { task: id, address: addr };
  try {
    const meta = readTask(home, id);
    const record = participantOf(meta, addr);
    if (record?.role === GOVERNANCE.teamlead && rootTeamlead(home, meta, record)) {
      const primary = { task: record.metadata.childTask, address: ORCHESTRATOR };
      return { primary, slots: [primary, self], alias: true };
    }
    if (addr === ORCHESTRATOR && meta.parent !== undefined) {
      const root = readTask(home, meta.parent);
      const lead = (root.participants ?? []).find(
        (p) => p.role === GOVERNANCE.teamlead && p.metadata?.childTask === id,
      );
      if (lead && rootTeamlead(home, root!, lead)) {
        return { primary: self, slots: [self, { task: root.id, address: addressOf(lead)! }], alias: false };
      }
    }
  } catch {
    // A journal that does not read leaves the address its own slot.
  }
  return { primary: self, slots: [self], alias: false };
}

/** The child's record that stands for its root orchestrator, or `null`. */
export function rootRecordOf(child: TaskV1 | null | undefined) {
  return (child?.participants ?? []).find((p) => p.role === GOVERNANCE.root) ?? null;
}

/** The child's address for its root: its record's, else `root:<root slug>`, never a bare `root` —
 * 04-protocol § Addresses gives the reason. */
export function rootAddressOf(root: TaskV1, child: TaskV1 | null = null) {
  const held = addressOf(rootRecordOf(child));
  if (held) return held;
  const named = `${GOVERNANCE.root}:${root.adapter?.slug}`;
  return typeof root.adapter?.slug === 'string' && isAddress(named) ? named : `${GOVERNANCE.root}:${slugify(root.id)}`;
}

/** The address of the child's `root:<slug>` record, written by the teamlead lift when it is missing. */
export function ensureRootRecord(home: string, childId: string) {
  const child = readTask(home, childId);
  const held = rootRecordOf(child);
  if (held) return addressOf(held);
  const root = readTask(home, child.parent!);
  const address = rootAddressOf(root);
  const version = writerVersion(home, `adding ${address} to child task ${childId}`);
  upsertParticipant(
    home,
    childId,
    participantRecord(address, {
      rootTask: root.id,
      ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
    }),
  );
  return address;
}

function linkedPeer(home: string, task: ContactTask, peer: ParticipantV1) {
  const otherId = peer.metadata?.peerTask;
  if (task.parent !== undefined || peer.role !== GOVERNANCE.peer || typeof otherId !== 'string') return false;
  try {
    const other = readTask(home, otherId);
    const mine = ownerOf(participantOf(task, ORCHESTRATOR));
    const theirs = ownerOf(participantOf(other, ORCHESTRATOR));
    const back = participantOf(other, `${GOVERNANCE.peer}:${task.adapter!.slug}`);
    return (
      other.parent === undefined &&
      other.id !== task.id &&
      typeof task.adapter!.slug === 'string' &&
      typeof other.adapter.slug === 'string' &&
      addressOf(peer) === `${GOVERNANCE.peer}:${other.adapter.slug}` &&
      back?.metadata?.peerTask === task.id &&
      mine &&
      theirs &&
      sessionIdOf(peer) === theirs &&
      sessionIdOf(back) === mine
    );
  } catch {
    return false;
  }
}

function routingPolicy(
  home: string,
  sender: ParticipantV1,
  recipient: ParticipantV1,
  task: ContactTask,
  type: string,
  registry?: RoleRegistry,
  bound: BindingCheck = rootTeamlead,
): AdapterRoutingDecision {
  const vertical = `route through the root orchestrator of task ${task.parent ?? task.id}`;
  if (sender.role === GOVERNANCE.reporter) {
    return { deny: true, reason: `the reporter reads and sends nothing — ${vertical}` };
  }
  if (sender.role === GOVERNANCE.user || recipient.role === GOVERNANCE.user) {
    if (sender.role === GOVERNANCE.user && recipient.role === ORCHESTRATOR && type === 'question') {
      return { allow: true };
    }
    if (sender.role === ORCHESTRATOR && recipient.role === GOVERNANCE.user && (type === 'answer' || type === 'status'))
      return { allow: true };
    return { deny: true, reason: `user asks the orchestrator by question and receives answer or status — ${vertical}` };
  }
  if (sender.role === GOVERNANCE.peer || recipient.role === GOVERNANCE.peer) {
    const peer = sender.role === GOVERNANCE.peer ? sender : recipient;
    if (
      (sender.role === ORCHESTRATOR || recipient.role === ORCHESTRATOR) &&
      SIBLING_TYPES.includes(type) &&
      linkedPeer(home, task, peer)
    )
      return { allow: true };
    return {
      deny: true,
      reason: `peers exchange only question, answer, status or artifact after a reciprocal link — ${vertical}`,
    };
  }
  if (sender.role === GOVERNANCE.teamlead && recipient.role === GOVERNANCE.teamlead) {
    if (
      sender.id !== recipient.id &&
      SIBLING_TYPES.includes(type) &&
      bound(home, task, sender) &&
      bound(home, task, recipient)
    )
      return { allow: true };
    return { deny: true, reason: `${type} between teamleads needs sibling bindings and ${vertical}` };
  }
  if (sender.role === GOVERNANCE.root || recipient.role === GOVERNANCE.root) {
    const other = sender.role === GOVERNANCE.root ? recipient : sender;
    if (other.role === ORCHESTRATOR && task.parent !== undefined) return { allow: true };
    return {
      deny: true,
      reason:
        `${addressOf(sender.role === GOVERNANCE.root ? sender : recipient)} stands for ` +
        `the root orchestrator and talks only to this child task's orchestrator — ${vertical}`,
    };
  }
  if (sender.role === ORCHESTRATOR || recipient.role === ORCHESTRATOR) return { allow: true };
  if (acceptanceRoute(sender, recipient, registry!)) return { allow: true };
  return {
    deny: true,
    reason:
      `${sender.role}s and ${recipient.role}s do not write to each other — ` +
      `context and artifacts go through the orchestrator: pass this to them, they will forward it; ${vertical}`,
  };
}

// Engine on a home and reader version: the first access restores unfinished fan-outs of
// every task and reports the result, and there is no need to do that on every store call.
// Each process entry point selects the version for the home it resolves; adapter helpers use
// that selection. A direct low-level helper call has the core's honest `null` reader until
// an entry point selects one and warns once instead of silently losing mixed-version
// diagnosis; that engine is a different cache entry. Tests may open the same home as two
// releases, so a reader never inherits the diagnosis vocabulary of the writer that ran
// before it.
const engines = new Map<string, Map<string | null, Engine>>();
const selectedVersions = new Map<string, string>();
const warnedUnversionedReaders = new Set<string>();
const routeRegistries = new Map<string, RoleRegistry>();

const planningStores = new AsyncLocalStorage<{ home: string; version: string; engine?: Engine }>();

export function withPlanningStore<T>(host: Pick<PromptobusHost, 'promptobusHome' | 'version'>, work: () => T): T {
  const home = canonicalPath(host.promptobusHome());
  const scope = planningStore(home);
  return scope?.version === host.version ? work() : planningStores.run({ home, version: host.version }, work);
}

function planningStore(home: string) {
  const scope = planningStores.getStore();
  return scope && (home === scope.home || canonicalPath(home) === scope.home) ? scope : undefined;
}

function openStore(home: string, version: string | null) {
  return openEngine({
    home,
    policy: (sender, recipient, task, type) =>
      routingPolicy(home, sender, recipient, task, type, routeRegistries.get(home) ?? SHIPPED_REGISTRY),
    cli: version,
    recover: false,
  });
}

function engine(home: string, version: string | null = selectedVersions.get(home) ?? null): Engine {
  const scope = planningStore(home);
  if (scope) return (scope.engine ??= openStore(scope.home, scope.version));
  if (version === null && !warnedUnversionedReaders.has(home)) {
    warnedUnversionedReaders.add(home);
    warn(`bus: unversioned reader opened ${home} — mixed-version diagnosis may be incomplete`);
  }
  const byVersion = engines.get(home);
  const hit = byVersion?.get(version);
  if (hit) return hit;
  const opened = openStore(home, version);
  reportRecovery(opened.recover());
  if (byVersion) byVersion.set(version, opened);
  else engines.set(home, new Map([[version, opened]]));
  return opened;
}

function writerVersion(home: string, record: string) {
  const version = selectedVersions.get(home) ?? null;
  if (!version) {
    warn(`bus: ${record} in ${home} without mechanismVersion — no writer version was selected`);
  }
  return version;
}

function reportRecovery(result: RecoverResult) {
  // Recovery activation events stay with the warden: it wakes from unread refs.
  for (const link of result.links) {
    warn(
      `bus recovery: task ${link.child} parent link to ${link.parent} completed ` +
        `(child created: ${link.childCreated}, teamlead registered: ${link.teamleadRegistered})`,
    );
  }
  for (const failure of result.linkFailures) {
    warn(`bus recovery: task ${failure.child} parent link to ${failure.parent} remains unfinished: ${failure.note}`);
  }
  for (const repair of result.repairs) {
    warn(
      `bus recovery: task ${repair.task}, message ${repair.message} fan-out completed ` +
        `(new recipients: ${repair.recipients.join(', ') || 'none'})`,
    );
  }
  for (const broken of result.broken) {
    const place = broken.attic ? `set aside at ${broken.attic}` : 'left in place';
    warn(`bus recovery: record ${broken.name} ${place} (${broken.code}): ${broken.note}`);
  }
  for (const failure of result.failed) {
    if (failure.code === 'intent-lost') {
      warn(
        `bus recovery: task ${failure.task}, message ${failure.message} is lost and will not be retried ` +
          `(${failure.code}): ${failure.note}`,
      );
      continue;
    }
    warn(
      `bus recovery: task ${failure.task}, message ${failure.message} remains unfinished ` +
        `(${failure.code}): ${failure.note}`,
    );
  }
}

/**
 * v1 engine of this home — the only mechanism door into the store. The store directory is
 * given in full: the mechanism receives it from an environment variable, and `.promptobus`
 * may be missing from the end entirely.
 */
export function bus(home: string, { cli }: { cli?: string } = {}) {
  if (planningStore(home)) return engine(home);
  const version = cli === undefined ? selectedVersions.get(home) : cli;
  if (typeof version !== 'string' || !version.trim()) {
    throw new TypeError(`bus: reader mechanism version is required on the first open of ${home}`);
  }
  // The mechanism version is named at open — CLI dispatch and the independently resolved
  // warden, guard, and MCP homes go through this door, so they read a mixed-version store
  // the same way.
  const opened = engine(home, version);
  selectedVersions.set(home, version);
  return opened;
}

/**
 * A v1 refusal — to a human. Codes `task-not-found`, `task-broken`, `lock-busy` and the
 * rest are addressed to whoever typed the command, so they leave as a `GateError`: a bare
 * `Error` is printed with a stack by the CLI top-level catch, and a legal refusal reads as
 * a break in the mechanism itself. The caller may also branch on the code — `ERROR_CODES`
 * are exported from here too.
 */
function gate<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof PromptobusError) throw new GateError(e.message);
    throw e;
  }
}

// --- participants: address ↔ v1 record ------------------------------------------------

/**
 * v1 participant record from an address and mechanism fields.
 *
 * Own v1 fields are `id`, `role`, `harness`, `mode`, `sessionRef`, `capabilities`; everything
 * else the mechanism writes about the participant (track title, repository, session name,
 * start time, dismissed-from-watch mark) rides in `metadata` in full, and the address lives
 * there too: it is how the participant is named to a human, and how health, contact points
 * and stop marks are keyed.
 */
export function participantRecord(
  address: string,
  fields: Record<string, unknown> = {},
  registry: RoleRegistry = SHIPPED_REGISTRY,
): ParticipantV1 {
  if (!admitsAddress(registry, address)) {
    throw new GateError(`invalid participant address "${address}" — ` + `expected ${addressList(registry)}`);
  }
  const declared = typeof fields.harness === 'string' ? fields.harness.trim() : '';
  const ref =
    typeof fields.sessionRef === 'string' && fields.sessionRef
      ? fields.sessionRef
      : typeof fields.name === 'string' && fields.name
        ? fields.name
        : null;
  const raw = typeof fields.mode === 'string' ? fields.mode.trim() : '';
  return {
    id: addrDir(address),
    role: roleOf(address),
    harness: declared || 'unknown',
    // Mode is required by the schema. Same rule as `modeOf` on the driver contract: spawn
    // started the session for the participant, so `managed`; no session — `attached`, as
    // for the owner.
    mode: raw === 'managed' || raw === 'attached' ? raw : ref ? 'managed' : 'attached',
    sessionRef: ref,
    capabilities: capsOf(fields.capabilities ?? null),
    // A caller with store context adds the mechanism version that wrote the record. It is
    // the evidence of a mixed-version store: a reader from a former release trips over fields
    // it does not know, and without the version it answers "journal is not to schema" instead
    // of "start a new session". A context-free record has no synthetic writer version.
    metadata: { ...fields, address },
  };
}

// A capabilities snapshot is stored only whole: half a snapshot means nothing, and the
// schema would reject such a record anyway.
function capsOf(value: unknown): CapabilitiesSnapshot | null {
  return validate('participant', {
    id: 'x',
    role: 'x',
    harness: 'x',
    mode: 'attached',
    sessionRef: null,
    capabilities: value,
    metadata: {},
  }).ok
    ? (value as CapabilitiesSnapshot)
    : null;
}

// Participant files in `workers/` — by address: lift writes them, and `promptobus done`
// sweep cleans them. Name joining lives in the package (`participantFileStem`), the
// directory lives in the sidecar; here there are only the two doors the mechanism calls
// them through.
export function participantMcpPath(home: string, taskId: string, address: string) {
  return path.join(workersDir(home, taskId), `${participantFileStem(address)}.mcp.json`);
}

export function participantSettingsPath(home: string, taskId: string, address: string) {
  return path.join(workersDir(home, taskId), `${participantFileStem(address)}.settings.json`);
}

// The Claude Code session record the lift points the bus entry at: 02-host § Session identity.
export function participantSessionPath(home: string, taskId: string, address: string) {
  return path.join(workersDir(home, taskId), `${participantFileStem(address)}.session.json`);
}

// A contact point naming another session than the one being bound is a dead session's: a relift
// drops it. A binding that names no session (a pointer-bound harness) drops nothing.
export function dropStaleWake(home: string, taskId: string, address: string, session: string | null) {
  if (!session) return false;
  const wake = readWake(home, taskId, address);
  if (!wake || wake.session === session) return false;
  rmSync(wakeFile(home, taskId, address), { force: true });
  return true;
}

/**
 * Participant DIRECTORIES in `workers/` — those the driver created next to the files.
 * The driver chooses the directory name, so the mechanism recognises them by the shared
 * address stem, not by name: the Cursor and Codex drivers each seat a reviewer in one of
 * these, Claude Code has none at all. What is inside differs by driver — a Cursor
 * reviewer's holds its project configs, including an MCP config with tokens substituted
 * in, while a Codex reviewer's holds a copy of the workspace skills canon and nothing
 * secret — so the same `promptobus done` sweep that cleans mcp-configs removes them
 * whole, without asking a driver what it put there.
 */
export function participantDirs(home: string, taskId: string, address: string) {
  const dir = workersDir(home, taskId);
  const stem = `${participantFileStem(address)}.`;
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(stem))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

/** Participant of the task by address; `null` — no such record in the journal. */
export function participantOf<T extends { metadata?: Record<string, unknown> | null }>(
  meta: { participants?: readonly T[] } | null | undefined,
  address: unknown,
) {
  return (meta?.participants ?? []).find((p) => addressOf(p) === address) ?? null;
}

/** Addresses of the task participants, in record order. Invalid records are skipped. */
export function addressesOf(meta: TaskV1 | null | undefined) {
  return (meta?.participants ?? []).map((p) => addressOf(p)).filter(Boolean);
}

// --- task journal ---------------------------------------------------------------

export function taskExists(home: string, id: unknown) {
  return typeof id === 'string' && engine(home).taskExists(id);
}

export function taskFile(home: string, id: string) {
  return engine(home).taskFile(requireTaskId(id));
}

export function inboxDir(home: string, id: string, addr: string) {
  return engine(home).inboxPath(requireTaskId(id), addrDir(addr));
}

/** What this address has read: in v1 the directory is called `history/` — fan-out
 * recovery uses the filename in it to tell delivered from missing. */
export function historyDir(home: string, id: string, addr: string) {
  return engine(home).historyPath(requireTaskId(id), addrDir(addr));
}

/** Where unreadable mail from this address mailbox is set aside. */
export function brokenDir(home: string, id: string, addr: string) {
  return engine(home).brokenPath(requireTaskId(id), addrDir(addr));
}

// Journal cache for one request: a single bus-tool call reads the journal four to six
// times from places that do not know about each other. It lives exactly as long as the
// wrapped synchronous stretch: outside it a neighbour edits the journal legally. A journal
// write and the task lock clear it. Reader invariant: do not mutate a `readTask` result
// that came from the cache.
let taskCache: Map<string, TaskV1> | null = null;
let taskCacheSuspensions = 0;

export function withTaskCache<T>(fn: () => T): T {
  const outer = taskCache;
  taskCache = outer ?? new Map();
  try {
    return fn();
  } finally {
    taskCache = outer;
  }
}

// The cache is dropped for the duration of the lock: under it the journal changes both
// by this write and by a foreign write the lock waited for. The lock itself lives in the
// package and knows nothing about caches.
onTaskLock(<T>(fn: () => T): T => {
  const outer = taskCache;
  taskCacheSuspensions += 1;
  const restore = () => {
    taskCacheSuspensions -= 1;
    outer?.clear();
    taskCache?.clear();
  };
  let result: T;
  try {
    requireSynchronousAuthority();
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
});

export function readTask(home: string, id: string): TaskV1 {
  const key = `${home}\u0000${requireTaskId(id)}`;
  const cache = taskCacheSuspensions || planningStore(home) ? null : taskCache;
  const hit = cache?.get(key);
  if (hit) return hit;
  const meta = gate(() => engine(home).readTask(id));
  cache?.set(key, meta);
  return meta;
}

/** Read-modify-write of the journal under the task lock, with session identity for diagnosis. */
export function withTaskLock<T>(home: string, id: string, fn: () => T, opts: Parameters<typeof lockTask>[3] = {}): T {
  return lockTask(home, id, fn, { session: sessionIdentity(), ...opts });
}

/** Asynchronous journal work with the same session diagnosis and cache suspension. */
export function withTaskLockAsync<T>(
  home: string,
  id: string,
  fn: () => Promise<T>,
  opts: Parameters<typeof lockTaskAsync>[3] = {},
): Promise<T> {
  return lockTaskAsync(home, id, fn, { session: sessionIdentity(), ...opts });
}

/** Patch the journal: title and mechanism fields in `adapter`. `adapter` fields are merged. */
export function patchTask(home: string, id: string, patch: Parameters<Engine['patchTask']>[1]) {
  const meta = gate(() => engine(home).patchTask(id, patch));
  taskCache?.clear();
  return meta;
}

/**
 * Create a task IN JOURNAL FORM: `{ id, title, adapter }` — the same form `readTask`
 * returns. One form on purpose: the command plan carries the journal it will write, and
 * reads it by the same fields the next command will read — slug, stamp and the explicit-
 * title mark live in `adapter`; the own fields of the task there are title and status.
 *
 * The mailbox-owner session is not a task field: it rides in the `orchestrator` participant
 * record `metadata`, and is written only when the environment supplied identity.
 */
export function createTask(
  home: string,
  {
    id = newTaskIdentity().id,
    title,
    adapter: fields = {},
    owner: suppliedOwner,
    parent,
    teamlead,
  }: CreateTaskInput = {},
): TaskV1 {
  requireTaskId(id);
  if (parent !== undefined) requireTaskId(parent);
  if (taskExists(home, id)) throw new Error(`task ${id} already exists`);
  const identity = currentIdentity();
  const owner = suppliedOwner === undefined ? identity?.id : suppliedOwner;
  const harness = owner && owner === identity?.id && identity.reason === 'resolved' ? identity.harness : undefined;
  const version = writerVersion(home, `creating task ${id} orchestrator participant`);
  // The stamp is always written: without it `readableTail` falls back to the full id — a
  // human reads `(t20260827-175756)` instead of `(0827-1757)`.
  const taskStamp = fields.stamp ?? stampOfId(id);
  const adapter = {
    ...fields,
    ...(parent === undefined ? bbObservationFields() : {}),
    ...(taskStamp ? { stamp: taskStamp } : {}),
  };
  const leadAddress = parent === undefined ? null : (teamlead ?? `teamlead:${slugify(fields.slug ?? id)}`);
  if (parent !== undefined && (!owner || !leadAddress?.startsWith('teamlead:') || !isAddress(leadAddress))) {
    throw new GateError(`child task ${id} needs a session owner and a teamlead:<slug> address in parent ${parent}`);
  }
  let meta;
  try {
    // Create is first-wins — the `wx` flag inside v1: between the check and the write a
    // second first spawn of the same run can slip in, and the late one would silently
    // overwrite the participants of the one that got there first via `rename`.
    //
    // The task owner is the `orchestrator` participant. The session that owns that mailbox
    // sits in the `owner` field of `metadata`: that is ownership of the address, not of the
    // task. Write it only when the environment supplied identity — otherwise the owner
    // mechanism is off.
    meta = engine(home).createTask({
      id,
      title: title ?? id,
      owner: participantRecord(ORCHESTRATOR, {
        harness,
        ...(owner ? { owner } : {}),
        ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
      }),
      adapter,
      ...(parent === undefined
        ? {}
        : {
            parent,
            teamlead: participantRecord(leadAddress!, {
              harness,
              sessionId: owner,
              ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
            }),
          }),
    });
  } catch (e) {
    if (e instanceof PromptobusError && e.code === 'task-exists') throw new Error(`task ${id} already exists`);
    if (e instanceof PromptobusError) throw new GateError(e.message);
    throw e;
  }
  // Owner mailbox and task-files directories — the way the former store created them: an
  // empty mailbox and an empty files folder are visible to a human right after `spawn`.
  mkdirSync(inboxDir(home, id, ORCHESTRATOR), { recursive: true });
  mkdirSync(filesDir(home, id), { recursive: true });
  return meta;
}

// Listing survives both a stray directory and a broken journal: one damaged task would
// otherwise kill every bus command — `listTasks` feeds `resolveTaskId`.
export function listTasks(home: string) {
  const { tasks, broken } = engine(home).listTasks();
  // The text is assembled here, not received as a ready-made string: id and reason arrive
  // as a pair, and a human also needs the file path — that is what they fix from.
  for (const { id, note } of broken) {
    warn(`task ${id} skipped: ${taskFile(home, id)} is unreadable (${note})`);
  }
  return [...tasks].sort((a, b) => String(a.created).localeCompare(String(b.created)));
}

export function activeTasks(home: string) {
  return listTasks(home).filter((t) => t.status === 'active');
}

export function closeTask(home: string, id: string) {
  const meta = gate(() => engine(home).closeTask(id, { adapter: { closed: new Date().toISOString() } }));
  taskCache?.clear();
  return meta;
}

// The active task of the process. Three sources, strongest first: an explicit declaration
// (tool argument, `--task`, `PROMPTOBUS_TASK`), the session binding, and the "only active
// one" fallback — a spare path for those who have no identity; its gates watch it.
//
// All three refusals are addressed to a human — a typo in the id, an empty journal, several
// active tasks at once — so they are thrown as a `GateError`: a bare `Error` is printed
// with a stack by the CLI top-level catch, and a legal refusal reads as a break in the
// mechanism itself.
export function resolveTaskId(
  home: string,
  declared: string | null | undefined,
  session = sessionIdentity(),
  hints: TaskHints,
) {
  const { spawnRepo, spawnNewTask } = hints;
  if (declared) {
    if (!taskExists(home, declared)) throw new GateError(`task ${declared} is not in ${tasksDir(home)}`);
    return declared;
  }
  const bound = boundTaskId(home, session);
  if (bound) return bound;
  const active = activeTasks(home);
  if (active.length === 1) return active[0].id;
  if (active.length === 0) {
    throw new GateError(
      `no active task: ${tasksDir(home)} is empty or every task is closed. ` +
        `A task is created when the first worker is spawned: ${spawnRepo}`,
    );
  }
  throw new GateError(
    `several active tasks (${active.map((t) => t.id).join(', ')}), ` +
      `and this session has no binding${session ? '' : ' — the environment did not supply its identity'} — ` +
      'name the one you want (PROMPTOBUS_TASK for the session, --task for the command). ' +
      'The task is yours and the session is new — claim the mailbox: mailbox {claim: true, task: <id>}, ' +
      `then it will resolve on its own. Need a new run — start it with ${spawnNewTask}.`,
  );
}

// The mailbox that was read from and written to is named in every bus reply: home,
// task, address. The task is also named by title: a foreign task is given away by the
// subject, not by the id. The same line names the drift "session bound to A, journal
// says B" — that is legal.
export function identityLabel(home: string, task: string, addr: string, session: string | null = null) {
  const { title } = readTask(home, task);
  const named = title && title !== task ? `${task} "${title}"` : task;
  const bound = session ? boundTaskId(home, session) : null;
  const drift = bound && bound !== task ? ` · session binding ${session}: task ${bound}` : '';
  return `PROMPTOBUS_HOME=${home} · task=${named} · address=${addr}${drift}`;
}

// --- participants ---------------------------------------------------------------------

/**
 * Put the participant in full, replacing the former record. Lift writes a NEW record — a
 * new session, a new capabilities snapshot — and takes with it everything that belonged
 * to the former one, including the dismissed-from-watch mark.
 */
export function upsertParticipant(home: string, id: string, participant: ParticipantV1) {
  const meta = gate(() => engine(home).putParticipant(id, participant));
  taskCache?.clear();
  return meta;
}

export function recordWorktreeGeneration(home: string, id: string, address: string, generation: string) {
  return withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    const prev = meta.adapter?.worktreeGenerations;
    const generations =
      prev && typeof prev === 'object' && !Array.isArray(prev) ? (prev as Record<string, unknown>) : {};
    return patchTask(home, id, { adapter: { worktreeGenerations: { ...generations, [address]: generation } } });
  });
}

export function changePeerLink(
  home: string,
  aId: string,
  bId: string,
  {
    session,
    unlink = false,
    write = writeTask,
  }: { session?: string | null; unlink?: boolean; write?: typeof writeTask } = {},
) {
  requireTaskId(aId);
  requireTaskId(bId);
  if (aId === bId) throw new GateError(`task ${aId} cannot link to itself`);
  const requireOwner = (metas: TaskV1[]) => {
    if (metas.some((meta) => ownership(home, meta.id, ORCHESTRATOR, session!).allowed)) return;
    const meta = metas[0];
    const own = ownership(home, meta.id, ORCHESTRATOR, session!);
    throw new GateError(
      `${unprovenOwnerLine(home, meta, own)} — link and unlink require the owner of one named task. ` +
        ownerRoute(home, meta, own, `the ${unlink ? 'unlink' : 'link'} command`),
    );
  };
  const aExists = unlink && taskExists(home, aId);
  const bExists = unlink && taskExists(home, bId);
  if (aExists !== bExists) {
    const survivingId = aExists ? aId : bId;
    const missingId = survivingId === aId ? bId : aId;
    return withTaskLock(home, survivingId, () => {
      if (taskExists(home, missingId)) throw new GateError(`task ${missingId} reappeared; retry unlink`);
      const survivor = readTask(home, survivingId);
      if (survivor.parent !== undefined)
        throw new GateError(`task ${survivor.id} is a child; only root tasks can be peers`);
      requireOwner([survivor]);
      const matches = survivor.participants.filter(
        (p) => p.role === GOVERNANCE.peer && p.metadata?.peerTask === missingId,
      );
      if (matches.length !== 1) {
        throw new GateError(`task ${survivingId} has no unique peer record for missing task ${missingId}`);
      }
      const address = addressOf(matches[0]);
      const back = `${GOVERNANCE.peer}:${survivor.adapter?.slug}`;
      if (!address?.startsWith(`${GOVERNANCE.peer}:`) || !isAddress(back)) {
        throw new GateError(`task ${survivingId} has an invalid peer record for missing task ${missingId}`);
      }
      const meta = { ...survivor, participants: survivor.participants.filter((p) => p !== matches[0]) };
      const verdict = validate('task', meta);
      if (!verdict.ok) throw new GateError(`task ${survivor.id} peer record is invalid: ${verdict.at} ${verdict.note}`);
      gate(() => write(home, meta, () => new Date()));
      taskCache?.clear();
      return survivingId === aId ? { a: address, b: back } : { a: back, b: address };
    });
  }
  const [first, second] = [aId, bId].sort();
  return withTaskLock(home, first, () =>
    withTaskLock(home, second, () => {
      const a = readTask(home, aId);
      const b = readTask(home, bId);
      for (const meta of [a, b]) {
        if (meta.parent !== undefined) throw new GateError(`task ${meta.id} is a child; only root tasks can be peers`);
        if (!unlink && meta.status !== 'active')
          throw new GateError(`task ${meta.id} is ${meta.status}; only active roots can link`);
      }
      requireOwner([a, b]);
      const pair = [
        [a, b],
        [b, a],
      ].map(([source, other]) => {
        const slug = other.adapter?.slug;
        if (typeof slug !== 'string' || !isAddress(`peer:${slug}`)) {
          throw new GateError(`task ${other.id} has no valid peer slug; its adapter.slug must form peer:<slug>`);
        }
        const address = `peer:${slug}`;
        const was = participantOf(source, address);
        if (was && (was.role !== GOVERNANCE.peer || was.metadata?.peerTask !== other.id)) {
          throw new GateError(`task ${source.id} already has ${address} for another participant or task`);
        }
        const owner = ownerOf(participantOf(other, ORCHESTRATOR));
        if (!unlink && !owner) throw new GateError(`task ${other.id} has no recorded owner session to bind ${address}`);
        return { source, other, address, was, owner };
      });
      const version = unlink ? null : writerVersion(home, `linking peer tasks ${aId} and ${bId}`);
      const next = pair.map(({ source, other, address, owner }) => {
        const participants = source.participants.filter((p) => addressOf(p) !== address);
        if (!unlink)
          participants.push(
            participantRecord(address, {
              peerTask: other.id,
              sessionId: owner,
              ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
            }),
          );
        const meta = { ...source, participants };
        const verdict = validate('task', meta);
        if (!verdict.ok) throw new GateError(`task ${source.id} peer record is invalid: ${verdict.at} ${verdict.note}`);
        return meta;
      });
      for (const meta of next) gate(() => write(home, meta, () => new Date()));
      taskCache?.clear();
      return { a: pair[0].address, b: pair[1].address };
    }),
  );
}

// Dismiss a participant from watch: the orchestrator closed the session, and the warden
// has nowhere to learn that — without the mark it would report GONE about a closed one.
// The mark lives on the participant record in the journal: if a process held it, its death
// would bring the reports back. Returns `{ found, was }`: "no such participant" and "the
// mark was already there" are two different answers.
function setDismissed(home: string, id: string, address: string, at: string | null) {
  return withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    const p = participantOf(meta, address);
    if (!p) return { found: false, was: null };
    const was = p.metadata.dismissed ?? null;
    // The state is already what they asked for — leave the journal alone: a repeat
    // dismiss does not rewrite the dismiss time, and a return to watch does not write the
    // journal for someone who was not dismissed — the most common case on a re-review, and
    // it would cost a task lock.
    if (Boolean(was) === Boolean(at)) return { found: true, was };
    // Return is DELETION of the field, not `null` in it: every journal reader would have
    // to tell `dismissed: null` from a dismiss, and the field is checked for truthiness.
    const { dismissed, ...rest } = p.metadata;
    gate(() =>
      engine(home).patchParticipant(id, p.id, {
        metadata: at ? { ...rest, dismissed: at } : rest,
      }),
    );
    taskCache?.clear();
    return { found: true, was };
  });
}

export function dismissParticipant(home: string, id: string, address: string, at = new Date().toISOString()) {
  return setDismissed(home, id, address, at);
}

// Return to watch — where the participant is given new work. A fresh lift clears the
// mark itself (the record is written in full); a re-review of a live session uses this
// call.
export function watchParticipant(home: string, id: string, address: string) {
  return setDismissed(home, id, address, null);
}

/**
 * Record on the reviewer which snapshot it is holding: the moment the diff file was
 * written, the worktree HEAD it was taken from, and whether its tracked tree was clean
 * with the paths that differed when it was not. Together they answer how far behind
 * the file is and whether its contents matched HEAD for `promptobus status` and
 * `promptobus_task`, without opening the file and without asking the reviewer.
 *
 * A patch and not `upsertParticipant`, because it is called where the record must NOT be
 * replaced: a re-review only sends a message to a live session, and putting the record
 * in full there would take the session id and the capabilities snapshot with it. A fresh
 * lift writes the same fields itself, in the record it lays.
 *
 * `head` is absent on a repository with no commits; then the former one is REMOVED
 * rather than kept — a stale sha beside a fresh time reads as a snapshot from a commit
 * this diff was never taken from. The path list is always replaced too: otherwise a
 * clean re-review would keep reporting the prior dirty paths.
 */
export function stampSnapshot(
  home: string,
  id: string,
  address: string,
  {
    at,
    head = null,
    base = null,
    diffSha256 = null,
    diffPath = null,
    clean,
    modifiedTracked,
  }: {
    at: string;
    head?: string | null;
    base?: string | null;
    diffSha256?: string | null;
    diffPath?: string | null;
    clean: boolean;
    modifiedTracked: string[];
  },
) {
  return withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    const p = participantOf(meta, address);
    if (!p) return { found: false };
    const { diffHead, diffClean, diffModifiedTracked, ...rest } = p.metadata;
    gate(() =>
      engine(home).patchParticipant(id, p.id, {
        metadata: {
          ...rest,
          diffAt: at,
          diffBase: base,
          diffSha256,
          diffPath,
          ...(head ? { diffHead: head } : {}),
          diffClean: clean,
          diffModifiedTracked: modifiedTracked,
        },
      }),
    );
    taskCache?.clear();
    return { found: true };
  });
}

/** Causal reviewer-assignment watermark — set from the sent task message; null clears until send. */
export function stampReviewAssignment(
  home: string,
  id: string,
  address: string,
  afterId: string | null,
  at: string | null = null,
) {
  return stampAssignment(home, id, address, afterId, at);
}

function stampAssignment(home: string, id: string, address: string, afterId: string | null, at?: string | null) {
  return withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    const p = participantOf(meta, address);
    if (!p) return { found: false };
    if (afterId !== null && p.metadata.assignmentAfterId !== afterId) return { found: true };
    gate(() =>
      engine(home).patchParticipant(id, p.id, {
        metadata: {
          ...p.metadata,
          assignmentAfterId: afterId ?? null,
          ...(afterId === null && p.metadata.diffSha256 ? { diffSha256: null } : {}),
          ...(at === undefined ? {} : { reviewAssignedAt: at }),
        },
      }),
    );
    taskCache?.clear();
    return { found: true };
  });
}

// Task title from the titles of its tracks: otherwise a run of three tracks would read as
// the work of one. Computed from the WHOLE journal and called AFTER the participant is
// written — two spawns from one pre-image would give "A · B" and "A · C", and the winner
// would lose the foreign track. An empty list is not a reason to rename: a former-CLI
// task has no `title` field.
export function titleFromLines(
  meta: { participants?: readonly { metadata: Record<string, unknown> }[] } | null | undefined,
  registry: RoleRegistry = SHIPPED_REGISTRY,
) {
  const owner = registry.entries.find(
    (entry) => entry.kind === EDITS_TREE && (!registry.activeSteps || registry.activeSteps.includes(entry.name)),
  );
  const lines = [
    ...new Set(
      (meta?.participants ?? [])
        .filter((p) => String(addressOf(p) ?? '').startsWith(`${owner?.name}:`) && p.metadata?.title)
        .map((p) => p.metadata.title),
    ),
  ];
  return lines.length ? lines.join(TASK_TITLE_SEP) : null;
}

// The task title is written after the fact: grafting a new track appends to it, and
// `--task-title` pins it for good (`titleExplicit`). There is one door — restamping:
// `restamp` sets the plan on double explicitness (`--task-title` plus an explicit
// `--task`), and the right is checked here with the same `ownership` as the rest of the
// bus — under the lock, not in the plan: the mailbox may have changed owner after the
// plan was built.
export function retitleTask(
  home: string,
  id: string,
  { title = null, fromLines = false, explicit = false, restamp = false, session = null }: RetitleOptions = {},
  registry: RoleRegistry = SHIPPED_REGISTRY,
) {
  return withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    if (meta.adapter.titleExplicit && !(restamp && !ownership(home, id, ORCHESTRATOR, session).gated)) return null;
    // `fromLines` is computed HERE and only here: the `--dry-run` prediction lives in a
    // separate intent field (`preview`) that this function does not read.
    const next = fromLines ? titleFromLines(meta, registry) : title;
    if (!next || next === meta.title) {
      // The mark is set even when the title is already that: otherwise a title a human
      // named explicitly would stay unprotected from the next graft.
      if (explicit) patchTask(home, id, { adapter: { titleExplicit: true } });
      return null;
    }
    patchTask(home, id, { title: next, ...(explicit ? { adapter: { titleExplicit: true } } : {}) });
    return next;
  });
}

// --- mailbox ownership and claim --------------------------------------------------

// Owner of the `orchestrator` address — the session that created the task: `promptobus spawn`
// and `promptobus review` are launched by Bash from it and inherit its identity.
export function taskOwner(home: string, id: string) {
  return ownerOf(participantOf(readTask(home, id), ORCHESTRATOR));
}

/**
 * Two answers about the `orchestrator` mailbox, and they are not each other's negation:
 * `allowed` is the right, `gated` the narrower "proved foreign" — 03-cli § The owner gate.
 */
export function ownership(home: string, id: string, addr: string, session: string | null): Ownership {
  // Not the address this gate judges. No right is proven here, so none is granted.
  if (addr !== ORCHESTRATOR) return { gated: false, allowed: false, right: 'other-address', owner: null, session };
  const owner = taskOwner(home, id);
  if (!session) return { gated: false, allowed: false, right: 'no-identity', owner, session };
  // A task whose owner was never recorded belongs to nobody, and the exception is named:
  // a session that names itself may act on it, because no one can prove more than that.
  if (!owner) return { gated: false, allowed: true, right: 'ownerless', owner, session };
  const mine = owner === session;
  return { gated: !mine, allowed: mine, right: mine ? 'owner' : 'foreign', owner, session };
}

// Active tasks whose `orchestrator` mailbox this session PROVABLY owns. One binding stays,
// so a task lifted from a bound session is visible only through this walk — 03-cli § Guard and warden.
export function orchestratedTasks(home: string, session = sessionIdentity()) {
  if (!session) return [];
  return activeTasks(home).filter((meta) => ownership(home, meta.id, ORCHESTRATOR, session).right === 'owner');
}

// Why this call names no session. The mailbox tool prints the same sentence the refusal
// does — 03-cli § The owner gate — so the two cannot grow a second wording.
function identitySaid(home: string, meta: TaskV1, own: Ownership) {
  if (own.right !== 'no-identity') return null;
  return sessionIdentityReport(identityEnvironment(), { home, task: meta.id, address: ORCHESTRATOR });
}

// An answer this gate never gave carries `owner: null` because nobody looked, so nothing
// true is printable from it — 03-cli § The owner gate.
function requireOwnerGateAnswer(own: Ownership) {
  if (own.right !== 'other-address') return;
  throw new Error(
    'unprovenOwnerLine and ownerRoute serve the owner gate only: `ownership` was asked about an ' +
      'address other than `orchestrator`, and its `owner` is null because the gate never looked it up',
  );
}

/**
 * Head of a refusal from the owner gate: what the call could NOT prove, by `right`
 * — 03-cli § The owner gate.
 */
export function unprovenOwnerLine(home: string, meta: TaskV1, own: Ownership) {
  requireOwnerGateAnswer(own);
  if (own.right === 'foreign') return foreignTaskLine(meta, own);
  const whose = own.owner ? `is bound to session ${own.owner}` : 'records no mailbox owner';
  const said = identitySaid(home, meta, own);
  if (contestedIdentity(said)) {
    return `task ${meta.id} («${meta.title}») ${whose}, and this call cannot name its own session — ${said.why}`;
  }
  return (
    `task ${meta.id} («${meta.title}») ${whose}` +
    ', and this call carries no session identity — the right here is proven, never assumed'
  );
}

/**
 * Where to go after that refusal, and every branch must be walkable by whoever gets it
 * — 03-cli § The owner gate.
 */
export function ownerRoute(home: string, meta: TaskV1, own: Ownership, repeat: string) {
  requireOwnerGateAnswer(own);
  if (own.right === 'foreign') return claimRoute(repeat);
  const said = identitySaid(home, meta, own);
  if (contestedIdentity(said)) {
    return (
      `Clear the environment down to one identity variable and repeat ${repeat}: ` +
      'the extra one is what to remove, and there is nothing missing here to add.'
    );
  }
  if (!own.owner) {
    return (
      `Run ${repeat} from any session that names itself: this task records no owner, and naming ` +
      'yourself is the whole of what can be proven about it.'
    );
  }
  return (
    `Run ${repeat} from the session that owns the task: a harness names its session itself, ` +
    'and a shell that names none proves nothing about whose run this is.'
  );
}

/** The owner-gate line, the shared copy sentence, and `ownerRoute`. `null` for every
 * other `right`: those words belong to the refusal, and a second wording would drift. */
export function noIdentityMailboxLine(home: string, id: string, own: Ownership | null | undefined) {
  if (own?.right !== 'no-identity') return null;
  const meta = readTask(home, id);
  return `${unprovenOwnerLine(home, meta, own)}\n${MAILBOX_COPY}\n${ownerRoute(home, meta, own, 'the promptobus_mailbox tool')}`;
}

/** An approver of THIS task holding the calling session, proven by the participant record's own
 * session — the one home of the proof `sweep`, `dismiss` and `stop` share. */
export function approverHere(meta: TaskV1 | null | undefined, session: string | null) {
  if (!session) return null;
  // Keyed on the shipped step names, not on step kinds: 04-protocol § The role registry.
  return (
    (meta?.participants ?? []).find(
      (p) => p.role === APPROVER && (sessionIdOf(p) ?? sessionOf(p)) && !foreignSessionOf(p, session),
    ) ?? null
  );
}

/** Why the approver route did not open either, said only where an approver record exists: a
 * record with no session of its own, or a session that is not the one recorded. */
export function unprovenApproverLine(meta: TaskV1 | null | undefined, session: string | null) {
  // Keyed on the shipped step names, not on step kinds: 04-protocol § The role registry.
  const approvers = (meta?.participants ?? []).filter((p) => p.role === APPROVER);
  if (!session || !approvers.length || approverHere(meta, session)) return null;
  // Per RECORD, not per task: one sentence about "the approvers" of a mixed set tells a
  // session-less record somebody else's id, and agrees with neither half of it.
  const said = approvers.map((p) => {
    const held = sessionIdOf(p) ?? sessionOf(p);
    return `${addressOf(p) ?? p.id} ${held ? `is on record under ${held}` : 'carries no session of its own'}`;
  });
  return (
    `The approver route is not this call either — this call is ${session}: ${said.join('; ')}. ` +
    'An approver is proven by the session on its own record.'
  );
}

/**
 * Whether these are the same `orchestrator` mailbox owner id. Both sides are full
 * (`CLAUDE_CODE_SESSION_ID`): `registerWake` and the `owner` field store the same thing.
 * A `sameSession` prefix here is fail-open — a short id would match a foreign full one
 * that shares the first eight hex digits, and would mute the successor hint and the
 * status line.
 */
export function sameOwnerSession(a: unknown, b: unknown) {
  const x = typeof a === 'string' ? a.trim() : '';
  const y = typeof b === 'string' ? b.trim() : '';
  return Boolean(x && y && x === y);
}

/**
 * Is a FOREIGN session writing for this participant address? Returns the journal session
 * the address is bound to, or `null` — it is this session writing, or there is nothing
 * to check against.
 *
 * The gate is needed because a harness background session is given an environment that is
 * not the one it was started with: measurement 2026-09-03 on `claude` 2.1.251 — the
 * `PROMPTOBUS_*` triple reaches the session from the process that started the daemon, that
 * is from the FIRST spawn of the run. This task took the hook identity into the arguments
 * of its command, and the gate remains a second line: it holds both what is called by
 * hand and a participant started by a former release.
 *
 * The check rule itself lives in the core (`foreignSessionOf`), one home for every gate
 * door. What remains here is what the core must not know: reading the workspace journal,
 * and that ownership of the `orchestrator` address is not the concern of this gate — that
 * has its own (`ownership` above); no driver started that session.
 */
export function foreignSession(home: string, id: string, addr: string, session: string | null) {
  if (!session || addr === ORCHESTRATOR) return null;
  try {
    return foreignSessionOf(participantOf(readTask(home, id), addr), session);
  } catch {
    // No journal, or it is unreadable — the gate has nothing to judge by, and silence is
    // more honest than a refusal.
    return null;
  }
}

/** The address a caller sends as in task `id`: the record this session PROVABLY holds; a declared
 * role picks among held records anywhere and binds only on its declared task — 04-protocol § Addresses. */
export function senderFor(
  home: string,
  id: string,
  { session = null, why = null, hint = null, declaredTask = null }: Partial<SenderCaller> = {},
) {
  const meta = readTask(home, id);
  if (!session) {
    throw new GateError(
      `this process cannot name its own session${why ? ` — ${why}` : ''}, so no address ` +
        `it claims in task ${id} can be checked, and none is given to it`,
    );
  }
  const held = (meta.participants ?? [])
    .filter((p) => holdsSession(p, session))
    .map(addressOf)
    .filter((address): address is string => Boolean(address));
  if (hint && held.includes(hint)) return hint;
  const said = hint && (!declaredTask || declaredTask === id) ? hint : null;
  if (!said && held.length === 1) return held[0];
  if (!said && held.length > 1) {
    throw new GateError(
      `session ${session} holds ${held.join(' and ')} in task ${id} — ` +
        'name the one it sends as with PROMPTOBUS_ROLE',
    );
  }
  throw new GateError(unheldLine(meta, said ?? hint, Boolean(said), session, held));
}

// Why no address was proven: by the declared one when it names a record here, else by the owner.
function unheldLine(meta: TaskV1, named: string | null, inScope: boolean, session: string, held: readonly string[]) {
  const holds = held.length ? `; this session holds ${held.join(', ')} there` : '';
  const p = named && named !== ORCHESTRATOR ? participantOf(meta, named) : null;
  const bound = boundSessionOf(p);
  if (inScope && named !== ORCHESTRATOR && !p) {
    return (
      `PROMPTOBUS_ROLE names «${named}», which is not a participant of task ${meta.id} — ` +
      `a declared role is a hint checked against the task, and this one matches no record${holds}`
    );
  }
  if (inScope && p && !bound) {
    return (
      `«${named}» of task ${meta.id} carries no session binding — its record is legal to read and illegal to ` +
      'send as. A lift still in progress binds it on return: send again after the next turn; a lift that has ' +
      `returned without binding it must be repeated${holds}`
    );
  }
  if (bound) {
    return (
      `PROMPTOBUS_ROLE names «${named}», but that record of task ${meta.id} is held by session ${bound}, ` +
      `and this one is ${session}${holds} — writing as it would borrow that address`
    );
  }
  const owner = ownerOf(participantOf(meta, ORCHESTRATOR));
  const said = inScope ? named : null;
  if (!owner) {
    return (
      `task ${meta.id} records no owner, so nothing can prove this process is its ${ORCHESTRATOR}` +
      `${said ? '' : `, and no participant of it is bound to session ${session}`}: a task records its owner ` +
      'when a session that names itself opens it, and a task with no owner has no claim route'
    );
  }
  const head = said
    ? `task ${meta.id} belongs to session ${owner}, and this one is ${session}${holds}`
    : `no participant of task ${meta.id} is bound to session ${session}, and the task belongs to session ${owner}`;
  return `${head} — writing as ${ORCHESTRATOR} would borrow that address`;
}

/** Where a contact point handed over at an address is written: the primary address's own point. */
export function wakeAddressOf(home: string, id: string, addr: string) {
  const box = mailboxOf(home, id, addr);
  return box.alias ? box.primary : { task: id, address: addr };
}

function slotView(home: string, id: string, addr: string) {
  const box = mailboxOf(home, id, addr);
  return {
    alias: box.alias,
    slots: box.slots.map((slot) => ({ task: slot.task, participant: addrDir(slot.address) })),
  };
}

/** The warden's view of each record of task `id`: the slots its mailbox reads, and whether it is an
 * alias. Built once per call, every journal parsed once; a record added since is viewed on demand. */
export function participantSlots(home: string, id: string) {
  const views = new Map<string | null, ReturnType<typeof slotView>>();
  try {
    withTaskCache(() => {
      for (const p of readTask(home, id).participants ?? []) views.set(addressOf(p), slotView(home, id, addressOf(p)!));
    });
  } catch {
    /* A journal that does not read is the round's own stop, named there. */
  }
  return (p: ParticipantV1) => views.get(addressOf(p)) ?? slotView(home, id, addressOf(p)!);
}

/** The address a mailbox call reads in task `id`: the record this session provably holds there, the
 * declared role when it holds that one too or none at all — ADR-028 § The journal, the mailbox reads. */
export function mailboxAddress(home: string, id: string, role: string, session: string | null) {
  if (!session) return role;
  try {
    const held = (readTask(home, id).participants ?? []).filter((p) => holdsSession(p, session)).map(addressOf);
    return held.length === 1 && held[0] !== role ? held[0] : role;
  } catch {
    return role;
  }
}

// The participant a recipient address reaches: two routes to one participant share this key.
function reachedBy(home: string, meta: Pick<TaskV1, 'id'>, p: ParticipantV1) {
  const stands =
    p.role === GOVERNANCE.root ? p.metadata?.rootTask : p.role === GOVERNANCE.peer ? p.metadata?.peerTask : null;
  if (typeof stands === 'string') return `${stands}/${ORCHESTRATOR}`;
  const { primary } = mailboxOf(home, meta.id, addressOf(p)!);
  return `${primary.task}/${primary.address}`;
}

/** Whom a participant may write: per participant reached, its addresses with the types the routing
 * policy allows and their tasks. `seats` state a lift's tasks and records before they are written. */
export function contactsOf(
  home: string,
  id: string,
  addr: string,
  {
    registry = SHIPPED_REGISTRY,
    seats = null,
  }: { registry?: RoleRegistry; seats?: { meta: ContactTask; sender: ParticipantV1 | null }[] | null } = {},
) {
  const held =
    seats ??
    mailboxOf(home, id, addr).slots.map((slot) => {
      const meta = readTask(home, slot.task);
      return { meta, sender: participantOf(meta, slot.address) };
    });
  const reached = new Map<string, ContactRoute[]>();
  for (const { meta, sender } of held) {
    if (!sender) continue;
    const bound = seats
      ? (h: string, task: ContactTask, p: ParticipantV1) => p === sender || rootTeamlead(h, task, p)
      : rootTeamlead;
    for (const recipient of meta.participants ?? []) {
      if (recipient.id === sender.id) continue;
      const types = MESSAGE_TYPES.filter(
        (type) => routingPolicy(home, sender, recipient, meta, type, registry, bound).allow,
      );
      if (!types.length) continue;
      const key = reachedBy(home, meta, recipient);
      reached.set(key, [...(reached.get(key) ?? []), { address: addressOf(recipient), task: meta.id, types }]);
    }
  }
  return [...reached.values()];
}

/** One contact as `<address> (<types>) in task <id>`, its routes joined by "or". */
export function contactText(routes: readonly ContactRoute[]) {
  return routes
    .map(({ address, task, types }) => {
      const named = types.length === MESSAGE_TYPES.length ? 'all seven types' : types.join(', ');
      return `${address} (${named}) in task ${task}`;
    })
    .join(' or ');
}

/** Whom the address may write, on one line, or `null` when it is no participant of the task. */
export function contactsLine(home: string, id: string, addr: string, registry: RoleRegistry = SHIPPED_REGISTRY) {
  if (!participantOf(readTask(home, id), addr)) return null;
  return contactsOf(home, id, addr, { registry }).map(contactText).join('; ') || 'nobody';
}

// What a refused send adds: where the sender's message may go instead.
function contactsTail(home: string, id: string, from: string, registry?: RoleRegistry) {
  const line = contactsLine(home, id, from, registry);
  return line ? ` · you may write: ${line}` : '';
}

// Claim of the mailbox by a successor session. Returns the former owner: there is one
// `owner` field and no history. A claim is also a rebind: the owner also declares their
// current task.
export function claimOwnership(home: string, id: string, owner: string) {
  const previous = withTaskLock(home, id, () => {
    const meta = readTask(home, id);
    const p = participantOf(meta, ORCHESTRATOR);
    const was = ownerOf(p);
    const version = writerVersion(home, `claiming task ${id} orchestrator participant`);
    const claimed = { owner, ...(meta.parent && was !== owner ? { healthGeneration: randomUUID() } : {}) };
    if (p) {
      gate(() =>
        engine(home).patchParticipant(id, p.id, {
          metadata: {
            ...p.metadata,
            ...claimed,
            ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
          },
        }),
      );
    } else {
      gate(() =>
        engine(home).putParticipant(
          id,
          participantRecord(ORCHESTRATOR, {
            ...claimed,
            ...(version ? { [MECHANISM_VERSION_FIELD]: version } : {}),
          }),
        ),
      );
    }
    taskCache?.clear();
    return was;
  });
  bindSession(home, id, owner);
  return previous;
}

// --- "session → task" bindings ----------------------------------------------------

// Only an ACTIVE task is bound: `liveBinding` will never return a closed one. Claiming the
// mailbox of a closed task is still legal — nobody forbade reading its mail.
export function bindSession(home: string, id: string, session = sessionIdentity()) {
  const file = sessionFile(home, session);
  if (!file || !taskExists(home, id) || readTask(home, id).status !== 'active') return null;
  const address = addressIn(home, id, session);
  return writeBinding(home, {
    session: session!,
    task: id,
    since: new Date().toISOString(),
    ...(address ? { address, role: roleOf(address) } : {}),
  });
}

// Address this session is listed under. Today it is written only for the task owner —
// a participant gets identity through the env of their mcp-config, not through the
// binding. The field is optional: when a source appears, the binding will carry it
// without a second migration.
function addressIn(home: string, id: string, session: string | null) {
  try {
    return taskOwner(home, id) === session ? ORCHESTRATOR : null;
  } catch {
    return null;
  }
}

// Binding of this session, or `null`. Read by LIVENESS, not by file presence: a session
// that kept working after `promptobus done` must fall back to the spare path again. The
// mark and the journal share one `try`: a truncated journal would have crashed
// `resolveTaskId`.
export function liveBinding(home: string, session = sessionIdentity()) {
  try {
    const mark = readBinding(home, session);
    if (!taskExists(home, mark?.task)) return null;
    return readTask(home, mark!.task).status === 'active' ? mark : null;
  } catch {
    return null;
  }
}

export function boundTaskId(home: string, session = sessionIdentity()) {
  return liveBinding(home, session)?.task ?? null;
}

// Bind the session to the task it owns. Spawn and review call this, not `bindSession`:
// a session that entered a foreign run with an explicit `--task` would send argument-less
// calls into the foreign journal.
export function bindIfOwner(home: string, id: string, session = sessionIdentity()) {
  if (!session || taskOwner(home, id) !== session) return null;
  return bindSession(home, id, session);
}

// Sweep of bindings that have lost liveness: the mechanism does not need it, the
// directory does.
export function sweepBindings(home: string) {
  let dropped = 0;
  for (const session of bindingNames(home)) {
    if (liveBinding(home, session)) continue;
    dropBinding(home, session);
    dropped += 1;
  }
  return dropped;
}

// --- messages ---------------------------------------------------------------------

/** The name a sent file lands under, at number `n`; leading dots are dropped.
 * [reference/04-protocol.md#artifacts](../docs/reference/04-protocol.md#artifacts) */
export function landedName(source: string, n = 1) {
  const bare = path.basename(source).replace(/^\.+/, '');
  if (!bare) {
    throw new GateError(
      `artifact «${path.basename(source)}» has no name left once leading dots are dropped, ` +
        'and a name made of dots alone cannot land visibly. Send it under a name that starts with a character',
    );
  }
  const ext = path.extname(bare);
  return numberedName(path.basename(bare, ext), ext, n);
}

/**
 * Artifact name in the task files folder. The link itself occupies it: `linkBlob` refuses
 * on a taken name instead of a silent overwrite — the same atomicity the former store
 * held with `COPYFILE_EXCL`. A link, not a copy: content lives in the blob and is
 * deduplicated.
 */
function placeFile(home: string, id: string, source: string, sha256: string) {
  const dir = filesDir(home, id);
  for (let i = 1; ; i += 1) {
    const name = landedName(source, i);
    if (engine(home).linkBlob(id, sha256, path.join(dir, name))) return name;
  }
}

/**
 * The numbering of the task files folder — one home for it. The first file of a stem
 * carries no number, every next one takes the following: `review-store.diff`,
 * `review-store-2.diff`. Both kinds of file live by it — an artifact that arrived
 * through the bus (`placeFile`) and one the mechanism put there itself
 * (`occupyTaskFile`), and both the write and the PREDICTION of a name are spelled here.
 */
export function numberedName(stem: string, ext: string, n: number) {
  return n > 1 ? `${stem}-${n}${ext}` : `${stem}${ext}`;
}

let messageReadHook: ((read: MessageRead) => void) | null = null;
let bodyReadPurpose: string | null = null;

export function withMessageReadHook<T>(hook: ((read: MessageRead) => void) | null, work: () => T): T {
  const previous = messageReadHook;
  messageReadHook = hook;
  try {
    return work();
  } finally {
    messageReadHook = previous;
  }
}

function readCanonical(file: string) {
  const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
  // Persistence projection only: the engine writes MessageV1; this legacy reader does not validate it.
  return observeCanonical(record as MessageV1, file);
}

function observeCanonical(record: MessageV1, file: string) {
  if (!messageReadHook) return record;
  const hook = messageReadHook;
  return new Proxy(record, {
    get(target, property, receiver) {
      if (property === 'body') hook({ file, type: target.type, purpose: bodyReadPurpose });
      return Reflect.get(target, property, receiver);
    },
  });
}

function messageBody(record: MessageV1, purpose: string) {
  const previous = bodyReadPurpose;
  bodyReadPurpose = purpose;
  try {
    return record.body;
  } finally {
    bodyReadPurpose = previous;
  }
}

function firstStatusLine(record: MessageV1) {
  const body = String(messageBody(record, 'firstLine') ?? '');
  let start = 0;
  for (;;) {
    const end = body.indexOf('\n', start);
    const line = body.slice(start, end < 0 ? undefined : end).trim();
    if (line || end < 0) return line;
    start = end + 1;
  }
}

function messageHeader(record: MessageV1, { statusLine = false }: HeaderOptions = {}) {
  const head: MessageHeader = {
    id: record.id,
    task: record.task,
    ts: record.ts,
    type: record.type,
    sender: record.sender,
    ...(record.originTask ? { originTask: record.originTask } : {}),
    recipients: record.recipients,
    ...(record.artifact ? { artifact: record.artifact } : {}),
  };
  if (statusLine && record.type === 'status') head.firstLine = firstStatusLine(record);
  return head;
}

function taskMessages(home: string, id: string) {
  const dir = messagesDir(home, id);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push(readCanonical(path.join(dir, name)));
    } catch {
      continue;
    }
  }
  return out;
}

export function taskMessageHeaders(home: string, id: string, options: HeaderOptions = {}) {
  return taskMessages(home, id).map((record) => messageHeader(record, options));
}

function taskFacts(home: string, id: string) {
  const planning = planningStore(home);
  return gate(() => (planning ? previewTaskFacts(planning.home, id, planning.version) : engine(home).facts(id)));
}

export function strictTaskFacts(home: string, id: string, options: HeaderOptions = {}) {
  const facts = taskFacts(home, id);
  return {
    task: facts.task,
    messages: facts.messages.map((record) =>
      messageHeader(observeCanonical(record, path.join(messagesDir(home, id), `${record.id}.json`)), options),
    ),
  };
}

export { currentResult } from '../dist/index.js';

export function historyHeaders(home: string, id: string, addr: string) {
  const dir = historyDir(home, id, addr);
  if (!existsSync(dir)) return [];
  const headers = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      headers.push(messageHeader(readCanonical(path.join(dir, name))));
    } catch {
      /* unreadable ref */
    }
  }
  return headers.sort(bySendOrder);
}

export function journalMessageBody(home: string, id: string, messageId: string, purpose: string) {
  if (!RECORD_ID_RE.test(messageId)) throw new GateError(`invalid message id ${messageId}`);
  const record = readCanonical(path.join(messagesDir(home, id), `${messageId}.json`));
  if (record.type === 'status') throw new GateError('the full body of a status is not a digest field');
  return messageBody(record, purpose);
}

// Send order by the same comparison the core sorts records with: `localeCompare` depends on the
// locale, and a message id is machine-made.
function bySendOrder(a: Pick<MessageV1, 'id'>, b: Pick<MessageV1, 'id'>) {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
}

/** Files one address attached to the task, in send order, and the records that could not be read.
 * [reference/04-protocol.md#artifacts](../docs/reference/04-protocol.md#artifacts) */
export function attachmentsOf(home: string, id: string, participantId: string) {
  const { artifacts, broken } = listArtifacts(home, id);
  const named = new Map<string | undefined, string>(artifacts.map((a) => [a.id, a.filename]));
  // The live note reaches the FIRST reader only: `readArtifact` moves a corrupt record into
  // `broken/artifacts` before it throws, and from the second read the attic is the only witness.
  const noted = new Map<string | undefined, string>(
    broken.map((n) => [
      String(n)
        .split(':')[0]
        .replace(/\.json$/, ''),
      String(n),
    ]),
  );
  const attic = brokenArtifactsDir(home, id);
  const mine = taskMessages(home, id)
    .filter((m) => m?.type === 'artifact' && m.sender === participantId)
    .sort(bySendOrder);
  // The id comes from the journal, read as raw JSON, and it is about to become a PATH: the
  // grammar is checked for the reason `safeRecord` names — `..` in it would leave the task.
  const atticFile = (artifact: unknown) =>
    RECORD_ID_RE.test(String(artifact)) ? path.join(attic, `${artifact}.json`) : null;
  // Counted from the journal, and scoped to this sender by it: another address's unreadable
  // record is not a gap in THIS list, and a gap with no record anywhere is a swept piece.
  const gapNote = (m: MessageV1) => {
    const live = noted.get(m.artifact);
    if (live) return live;
    const aside = atticFile(m.artifact);
    return aside && existsSync(aside) ? `${m.artifact}.json: set aside in ${attic}` : null;
  };
  return {
    files: mine.filter((m) => named.has(m.artifact)).map((m) => ({ filename: named.get(m.artifact), at: m.ts })),
    broken: mine
      .filter((m) => !named.has(m.artifact))
      .map(gapNote)
      .filter(Boolean),
  };
}

function outboundMessages(home: string, id: string, senderId: string, sinceMs = 0) {
  return taskMessageHeaders(home, id).filter((msg) => {
    if (msg?.sender !== senderId) return false;
    const at = Date.parse(msg.ts);
    if (sinceMs && Number.isFinite(at) && at <= sinceMs) return false;
    return true;
  });
}

function validateResultHandoff(home: string, id: string, from: string, body: string) {
  const artifacts = engine(home).listArtifacts(id).artifacts;
  const byName = new Map(artifacts.map((a) => [a.filename, a]));
  const claims = artifactClaimsInResult(
    body,
    artifacts.map((a) => a.filename),
  );
  if (!claims.length) return null;
  const senderId = addrDir(from);
  const allMessages = taskMessages(home, id);
  const ownMessages = allMessages.filter((msg) => msg?.sender === senderId);
  let linkId = null;
  for (const filename of claims) {
    const meta = byName.get(filename)!;
    if (!allMessages.some((m) => m?.type === 'artifact' && m.artifact === meta.id)) {
      throw new GateError(`result claims artifact «${filename}» with no artifact message from any sender`);
    }
    if (!linkId) {
      const ownArtMsg = ownMessages.find((m) => m.type === 'artifact' && m.artifact === meta.id);
      if (ownArtMsg) linkId = meta.id;
    }
  }
  return linkId;
}

export { outboundMessages };

/**
 * A file the MECHANISM writes into the task files folder: the `review` diff and the
 * `spawn` brief. The name is occupied by the write itself — between a check for a free
 * name and the write a second command with the same stem would slip in, and an already
 * placed file must not be overwritten: the reviewer may still be reading the previous
 * diff, and the previous brief is the history of assignments of that address. The `wx`
 * flag refuses on an existing file — a signal to take the next number. Returns the path
 * that LANDED on disk.
 */
export function occupyTaskFile(dir: string, stem: string, ext: string, content: string | Buffer) {
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n += 1) {
    const at = path.join(dir, numberedName(stem, ext, n));
    try {
      writeFileSync(at, content, { flag: 'wx' });
      return at;
    } catch (caught) {
      const e = caught as NodeJS.ErrnoException;
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

function acceptanceRoute(sender: ParticipantV1, recipient: ParticipantV1, registry: RoleRegistry) {
  const names =
    registry.activeSteps ?? registry.entries.filter((entry) => entry.layer === 'step').map((entry) => entry.name);
  const owner = names.find((name) => roleEntry(registry, name)?.kind === EDITS_TREE);
  const writer = names.find((name) => roleEntry(registry, name)?.kind === WRITES_MAIN_TREE);
  return (
    !!owner &&
    !!writer &&
    ((sender.role === owner && recipient.role === writer) || (sender.role === writer && recipient.role === owner))
  );
}

function directParticipantRoute(sender: ParticipantV1, recipient: ParticipantV1, registry: RoleRegistry) {
  return (
    acceptanceRoute(sender, recipient, registry) ||
    (sender.role === GOVERNANCE.teamlead && recipient.role === GOVERNANCE.teamlead) ||
    (sender.role === GOVERNANCE.peer && recipient.role === ORCHESTRATOR)
  );
}

function requireDirectSender(home: string, meta: TaskV1, sender: ParticipantV1, session: string | null) {
  const address = addressOf(sender);
  if (!session) {
    // Two variables are not zero variables: the repair is to remove the extra one, and a
    // refusal that asks for a missing one sends the reader looking the wrong way.
    const said = sessionIdentityReport(identityEnvironment(), { home, task: meta.id, address });
    if (contestedIdentity(said)) {
      throw new GateError(
        `task ${meta.id} direct participant traffic cannot prove participant "${address}": ` + `${said.why}`,
      );
    }
    throw new GateError(
      `task ${meta.id} direct participant traffic cannot prove participant "${address}": ` +
        'the calling harness supplied no session identity',
    );
  }
  const holder = boundSessionOf(sender);
  if (!holder) {
    throw new GateError(
      `task ${meta.id} direct participant traffic cannot prove participant "${address}": ` +
        'its task record has no session',
    );
  }
  if (!holdsSession(sender, session)) {
    throw new GateError(
      `task ${meta.id} participant "${address}" is held by session ${holder}, and this one is ${session} — ` +
        'direct participant traffic cannot borrow an address',
    );
  }
}

/**
 * Send a message. Sender and recipient are ADDRESSES: that is how bus tools and a human
 * talk, and the participant id stays inside the store. Returns the v1 outcome: the canon
 * and the artifact metadata, if there was one.
 */
export function sendMessage(
  home: string,
  id: string,
  { from, to, type, body, artifactPath, artifact, session = null }: OutgoingMessage,
  hints: SendHints,
): SentMessage {
  if (!isAddress(from)) throw new Error(`unknown sender address "${from}"`);
  if (!isAddress(to))
    throw new Error(`unknown recipient address "${to}" — ${addressList(hints?.registry ?? SHIPPED_REGISTRY)}`);
  if (!MESSAGE_TYPES.includes(type)) {
    throw new Error(`type "${type}" is not from protocol v1: ${MESSAGE_TYPES.join(', ')}`);
  }
  if (typeof body !== 'string' || !body.trim()) throw new Error('body is empty — a message with no text is not sent');
  const routeRegistry = hints?.registry ?? SHIPPED_REGISTRY;
  if (artifact !== undefined)
    return withTaskLock(home, id, () => {
      const meta = readTask(home, id),
        sender = participantOf(meta, from);
      if (
        meta.status !== 'active' ||
        meta.adapter.bb ||
        !sender ||
        roleEntry(routeRegistry, sender.role)?.kind !== READS_DIFF
      )
        throw new GateError('reviewer checkpoint: active native reviewer required');
      if (artifactPath !== undefined || type !== 'artifact' || to !== ORCHESTRATOR)
        throw new GateError('reviewer checkpoint: inline artifact to orchestrator required');
      const envelope = prepareCheckpoint(id, sender, session, artifact);
      const refs = readReviewerCheckpoints(engine(home), id, sender).map(({ report: _report, ...ref }) => ref);
      routeRegistries.set(home, routeRegistry);
      const sent = gate(() =>
        engine(home).sendSync(id, {
          from: sender.id,
          to: [addrDir(to)],
          type,
          body: CHECKPOINT_MARK + body,
          artifact: {
            content: Buffer.from(JSON.stringify(envelope)),
            filename: CHECKPOINT_NAME,
            name: (sha) => placeFile(home, id, CHECKPOINT_NAME, sha),
          },
        }),
      );
      const { id: artifactId, filename, sha256, size } = sent.artifact!;
      const ref = {
        messageId: sent.message.id,
        artifactId,
        filename,
        sha256,
        size,
        session,
        subject: envelope.subject,
      };
      gate(() =>
        engine(home).patchParticipant(id, sender.id, {
          metadata: { ...sender.metadata, findingCheckpoints: [...refs, ref] },
        }),
      );
      taskCache?.clear();
      return { message: sent.message, artifact: sent.artifact, checkpoint: true };
    });
  // A GateError, not a bare one: it is addressed to the caller, and both callers are — the
  // `promptobus_send` tool and the `send` command (03-cli.md § Send).
  if (type === 'artifact' && !artifactPath) {
    throw new GateError(
      'type "artifact" with no artifactPath — an artifact message always carries a file. ' +
        'Name the file in artifactPath, or send the text under another type',
    );
  }
  // The addressee must be listed as a task participant: a typo in the slug would pass
  // the grammar, and send would return success. There is no legal send to an unregistered
  // address — spawn writes the participant BEFORE start. The refusal words are our own:
  // v1 uses a participant id in them, and humans and the mechanism speak in addresses.
  const meta = readTask(home, id);
  const known = addressesOf(meta);
  if (!known.includes(to)) {
    throw new Error(
      `task ${id} has no participant "${to}" — nobody can fetch the message, ` +
        `and a mailbox opened for them will be seen by neither ${hints.status} nor task. Task participants: ${known.join(', ')}` +
        contactsTail(home, id, from, hints?.registry),
    );
  }
  const recipient = participantOf(meta, to)!;
  const sender = participantOf(meta, from);
  // Only a registered address sends: the doors resolve it from a record the session holds,
  // and a task names its participants by lift, never by a first message.
  if (!sender) {
    throw new GateError(
      `task ${id} has no sender participant "${from}" — a message is sent only from an ` +
        'address registered in this task',
    );
  }
  if (from === ORCHESTRATOR && recipient.role === GOVERNANCE.peer) {
    const decision = routingPolicy(home, sender, recipient, meta, type);
    if (decision.deny) throw new GateError(decision.reason + contactsTail(home, id, from, hints?.registry));
    if (!session || !holdsSession(sender, session)) {
      throw new GateError(`task ${id} peer send needs its recorded orchestrator owner session`);
    }
    const remoteTask = recipient.metadata.peerTask as string;
    const remoteFrom = `peer:${meta.adapter.slug}`;
    const sent = sendMessage(
      home,
      remoteTask,
      {
        from: remoteFrom,
        to: ORCHESTRATOR,
        type,
        body,
        artifactPath,
        session,
      },
      hints,
    );
    return { ...sent, deliveredTask: remoteTask, deliveredFrom: remoteFrom };
  }
  if (from === ORCHESTRATOR && recipient.role === GOVERNANCE.root) {
    const root = meta.parent === undefined ? null : readTask(home, meta.parent);
    const lead = (root?.participants ?? []).find((p) => p.role === GOVERNANCE.teamlead && p.metadata?.childTask === id);
    if (!lead || !rootTeamlead(home, root!, lead)) {
      throw new GateError(
        `task ${meta.parent ?? id} holds no teamlead bound to this session's child task ${id}, ` +
          `and a send to ${to} lands in the root only as that teamlead — spawn --teamlead from the root rebinds the pair`,
      );
    }
    const sent = sendMessage(
      home,
      root!.id,
      {
        from: addressOf(lead)!,
        to: ORCHESTRATOR,
        type,
        body,
        artifactPath,
        session,
      },
      hints,
    );
    return { ...sent, deliveredTask: root!.id, deliveredFrom: addressOf(lead)! };
  }
  const linkArtifact = type === 'result' ? validateResultHandoff(home, id, from, body) : null;
  if (artifactPath && roleEntry(routeRegistry, sender.role)?.kind === READS_DIFF)
    throw new GateError('reviewer checkpoint: reviewers cannot attach filesystem paths');
  if (directParticipantRoute(sender, recipient, routeRegistry)) {
    requireDirectSender(home, meta, sender, session);
  }
  // Both artifact refusals stand BEFORE the blob is written: neither a name that cannot
  // land visibly nor a rejected record may leave payload in the task.
  if (artifactPath) {
    const refusal = recordRefusal(landedName(artifactPath), artifactPath, hints?.registry ?? SHIPPED_REGISTRY);
    if (refusal) {
      throw new GateError(
        `task ${id}: ${refusal}. Fix the record and send it again — a document ` +
          'this door refuses is read as evidence until someone reads it by hand',
      );
    }
  }
  routeRegistries.set(home, routeRegistry);
  if ((type === 'task' || type === 'review') && roleEntry(routeRegistry, recipient.role)?.layer === 'step') {
    const decision = routingPolicy(home, sender, recipient, meta, type, routeRegistry);
    if (decision.deny) throw new GateError(decision.reason + contactsTail(home, id, from, routeRegistry));
    stampAssignment(home, id, to, null);
  }
  const sent = gate(() => {
    try {
      return engine(home).sendSync(id, {
        from: addrDir(from),
        to: [addrDir(to)],
        type,
        body,
        ...(sender.role === GOVERNANCE.peer ? { originTask: sender.metadata.peerTask as string } : {}),
        ...(sender.role === GOVERNANCE.root ? { originTask: meta.parent } : {}),
        ...(artifactPath
          ? { artifact: { path: artifactPath, name: (sha) => placeFile(home, id, artifactPath, sha) } }
          : {}),
        ...(linkArtifact ? { linkArtifact } : {}),
      });
    } catch (caught) {
      const e = caught as NodeJS.ErrnoException;
      if (e?.code === 'policy-denied') throw new GateError(e.message + contactsTail(home, id, from, routeRegistry));
      throw e;
    }
  });
  taskCache?.clear();
  const knocker = mailboxOf(home, id, to).primary.task;
  return {
    message: sent.message,
    artifact: sent.artifact,
    sameContent: sameContentAs(home, id, sent.artifact),
    ...(knocker !== id ? { mailboxTask: knocker } : {}),
  };
}

export function retainedReviewerCheckpoints(home: string, id: string, participant: ParticipantV1) {
  const read = () => {
    const planning = planningStore(home);
    const facts = planning ? taskFacts(home, id) : undefined;
    const current = participantOf(facts?.task ?? readTask(home, id), addressOf(participant));
    if (!current || !isDeepStrictEqual(current, participant))
      throw new GateError('reviewer checkpoint: participant changed during recovery');
    return readReviewerCheckpoints(engine(home), id, current, facts);
  };
  return planningStore(home) ? read() : withTaskLock(home, id, read);
}

/** The file that already holds these bytes and how many names the payload has, or `null`.
 * [reference/04-protocol.md#artifacts](../docs/reference/04-protocol.md#artifacts) */
function sameContentAs(home: string, id: string, artifact: ArtifactV1 | null) {
  if (!artifact) return null;
  const twins = engine(home)
    .listArtifacts(id)
    .artifacts.filter((a) => a.sha256 === artifact.sha256 && a.id !== artifact.id);
  if (!twins.length) return null;
  let names = 0;
  try {
    names = statSync(path.join(blobsDir(home, id), artifact.sha256)).nlink - 1;
  } catch {
    // No link count to report: the name of the twin is the fact, the count is the extra.
  }
  return { filename: twins[0].filename, names };
}

// Every slot of the participant mailbox, oldest first across them. A slot other than the address's
// own that does not read is named and retried by the next read; the address's own refuses as before.
function readSlots(home: string, id: string, addr: string, op: 'read' | 'peek') {
  const messages = [];
  const broken = [];
  for (const slot of mailboxOf(home, id, addr).slots) {
    const own = slot.task === id && slot.address === addr;
    try {
      const got = gate(() => engine(home)[op](slot.task, addrDir(slot.address)));
      messages.push(...got.messages);
      broken.push(...brokenLines(got.broken));
    } catch (caught) {
      const e = caught as Error;
      if (own) throw e;
      const said = `MAILBOX SLOT ${slot.address} of task ${slot.task} did not read, the next read retries it: ${e.message}`;
      warn(said);
      broken.push(said);
    }
  }
  return { messages: messages.sort(bySendOrder), broken };
}

/** Fetch incoming mail: what was read moves to history, in the slot it was read from. */
export function readInbox(home: string, id: string, addr: string) {
  return readSlots(home, id, addr, 'read');
}

/** Read without fetching: needed by a foreign session — `mailbox` gives them a copy. */
export function peekInbox(home: string, id: string, addr: string) {
  return readSlots(home, id, addr, 'peek');
}

/**
 * Glance into the mailbox without touching anything in it — needed by the warden.
 * Difference from `peekInbox`: that one sets unreadable mail aside in `broken/` and names
 * it out loud, while warden diagnostics go to `stdio: 'ignore'` — set-aside mail would
 * vanish without a word to anyone.
 */
export function glanceInbox(home: string, id: string, addr: string) {
  try {
    return engine(home).glance(id, addrDir(addr));
  } catch {
    return [];
  }
}

// Broken-mail report — two channels: diagnostics to a human, a list to the agent (on the
// MCP path stderr is read by the harness, not the session, and without the list the
// message would vanish silently). The words are the same as the former store knew them:
// tool replies and the suite quote them.
//
// The string is assembled FROM FIELDS, not sliced by regex from a ready-made one: reason
// and place arrive from v1 separately, and a join would force parsing it back — the two
// report channels would drift on the first wording change.
function brokenLines(notes: BrokenNote[]) {
  return notes.map(({ name, note, attic, failure }) => {
    const where = failure
      ? ` and not set aside (${failure}) — skipped`
      : attic
        ? ` — set aside in ${attic}, mailbox continues`
        : ' — left in place';
    const said = `BROKEN MESSAGE ${name}: ${note}${where}`;
    warn(said);
    return said;
  });
}

export function countInbox(home: string, id: string, addr: string) {
  return engine(home).unread(id, addrDir(addr));
}

/** Unread of the whole participant mailbox the address belongs to. */
export function countMailbox(home: string, id: string, addr: string) {
  return mailboxOf(home, id, addr).slots.reduce((n, slot) => n + countInbox(home, slot.task, slot.address), 0);
}

// When the address last SENT on the bus; `null` — has not sent anything yet.
export function lastSentAt(home: string, id: string, addr: string) {
  const sender = addrDir(addr);
  let last: number | null = null;
  for (const message of taskMessageHeaders(home, id)) {
    if (message.sender !== sender) continue;
    const at = Date.parse(message.ts);
    if (Number.isFinite(at) && (last === null || at > last)) last = at;
  }
  return last;
}

// Accumulated unread mail does not speak for itself: notification is best-effort, if it
// did not arrive the message sits there while the session thinks nobody wrote. The
// counter rides as a tail on replies where the session does not fetch the mailbox
// (`send`, `task`, `promptobus review` output); zero is not named. To a foreign mailbox
// the line says something else: the originals will not be given to them.
export function unreadNote(home: string, id: string, addr: string, session: string | null = null) {
  const n = countMailbox(home, id, addr);
  if (!n) return null;
  const own = ownership(home, id, addr, session);
  if (own.right === 'no-identity') {
    const meta = readTask(home, id);
    return (
      `unread ${n} at the orchestrator: ${unprovenOwnerLine(home, meta, own)}. ` +
      'promptobus_mailbox from this call hands a copy; the originals stay in the mailbox. ' +
      `${ownerRoute(home, meta, own, 'the promptobus_mailbox tool')}`
    );
  }
  if (!own.gated) return `your mailbox: unread ${n} — fetch it with the promptobus_mailbox tool`;
  return (
    `${FOREIGN_MARK}: unread ${n} at the orchestrator of this task, but the mailbox is bound to session ` +
    `${own.owner}, this one is ${own.session}. ${FOREIGN_ROUTE}`
  );
}

/**
 * Task history: a page of entries from old to new, last 50 by default.
 *
 * The unit is an ENTRY, not a message: one message sitting with two participants gives
 * two entries. There is no unread here at all — it lives in the mailbox, and reading
 * history does not touch it.
 */
export function history(home: string, query: HistoryQuery = {}) {
  return gate(() => engine(home).history(query));
}

// The mechanism names an artifact in a message by FILE NAME — tool replies, the warden
// notification and the `promptobus history` journal print it, and a human finds the file
// in the task folder by it. In v1 the message carries the metadata-record id, so the name
// is read from that. Messages without an artifact are not worth a metadata read at all.
export function nameOfArtifact(home: string, task: string, id: string) {
  try {
    return engine(home).readArtifact(task, id).filename;
  } catch {
    return undefined;
  }
}

// --- MCP-layer service ---------------------------------------------------------------

// Catalogue of operations the bus tools use. The adapter assembles it, not the package:
// half the catalogue rests on session identity — mailbox ownership, binding, resolve of
// the active task, and the reply header
// ([mcp/service.ts](../src/mcp/service.ts)).
export const busService = {
  artifactsDir: filesDir,
  artifactName: nameOfArtifact,
  bindSession,
  brokenNote,
  claimOwnership,
  countInbox,
  contactsLine,
  countMailbox,
  identityLabel,
  mailboxAddress,
  mailboxOf,
  noIdentityMailboxLine,
  ownership,
  peekInbox,
  readInbox,
  readTask,
  listTasks,
  resolveTaskId,
  send: sendMessage,
  senderFor,
  unreadNote,
  withTaskCache,
};

// Atomic JSON writes stay available to lib/ callers without widening the package entry.
export { writeJsonAtomic };

// --- process identity ---------------------------------------------------

// Who this process is on the bus. Worker and reviewer get identity through the env of
// their mcp-config; the orchestrator canonical server gets PROMPTOBUS_HOME at sync.
// Finding home from cwd is the fallback for a manual start and an old config. The path is
// brought to physical form even when the last directory does not exist yet: on Darwin
// /var and /private/var lead to the same place, and without a shared canonicalisation the
// command and the MCP server would print different identities.
// This identity fallback deliberately differs from codex-session.js's containmentPath:
// it uses existsSync and returns abs when resolution fails, while that approval helper
// follows links with lstat/readlink and returns null so an unresolved target is denied.
export function canonicalPath(value: string) {
  const abs = path.resolve(value);
  let existing = abs;
  const tail = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return abs;
    tail.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(realpathSync(existing), ...tail);
  } catch {
    return abs;
  }
}

export function sameStoreHome(left: unknown, right: unknown) {
  return (
    typeof left === 'string' &&
    path.isAbsolute(left) &&
    typeof right === 'string' &&
    path.isAbsolute(right) &&
    canonicalPath(left) === canonicalPath(right)
  );
}

// Hook-declared identity outranks the inherited environment.
// Task bindings are resolved per call; this result holds only home, role and session.
export function resolveIdentity(
  env = identityEnvironment(),
  cwd = process.cwd(),
  { declared: said = null, host }: { declared?: DeclaredIdentity | null; host?: PromptobusHost } = {},
) {
  if (host == null) {
    throw new Error('resolveIdentity: host is required');
  }
  const of = (name: string, key: keyof DeclaredIdentity) =>
    typeof said?.[key] === 'string' && said[key].trim() ? said[key].trim() : env[name]?.trim() || '';
  const hint = of('PROMPTOBUS_ROLE', 'role') || null;
  const role = hint || ORCHESTRATOR;
  const registry = registryOf(host);
  if (!admitsAddress(registry, role))
    throw new GateError(`PROMPTOBUS_ROLE="${role}" — expected ${addressList(registry)}`);
  const declared = of('PROMPTOBUS_HOME', 'home');
  let home;
  if (declared) {
    home = declared;
  } else {
    const root = host.findRoot(cwd);
    if (!root) {
      throw new GateError(
        'workspace root not found and PROMPTOBUS_HOME is not set — ' +
          'there is nothing to attach the Promptobus bus to',
      );
    }
    home = promptobusHome(root, host);
  }
  const canonicalHome = canonicalPath(home);
  const declaredTask = of('PROMPTOBUS_TASK', 'task') || null;
  const scope = { home: canonicalHome, task: declaredTask, address: role };
  const session = sessionIdentity(env, scope);
  return {
    role,
    // `role` is the mailbox this process reads; the sender is resolved per task from the
    // record, and `hint` is the declared role that record must agree with.
    hint,
    home: canonicalHome,
    declaredTask,
    session,
    why: session ? null : identityWhy(sessionIdentityReport(env, scope)),
  };
}

// Two claimants are not zero: a contested answer names both, and only an absent one says none.
function identityWhy(said: IdentityAnswer) {
  return contestedIdentity(said) ? said.why : `the calling harness supplied no session identity: ${said.why}`;
}
