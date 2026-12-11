import type { ParticipantV1, PromptobusHost } from '../dist/index.js';
import type { McpEvent, McpInput, McpJoin, McpOutput } from '../dist/mcp/server.js';
import type { PromptobusService } from '../dist/mcp/service.js';
import type { GuardInput } from './guard.js';
import {
  addrDir,
  bus,
  busService,
  contactsLine,
  journalMessageBody,
  ORCHESTRATOR,
  participantOf,
  participantRecord,
  readTask,
  resolveIdentity,
  sendMessage,
  strictTaskFacts,
  upsertParticipant,
  withIdentityEnvironment,
} from './store.js';
import { addressList, admitsAddress, createMcpServer, registryOf } from '../dist/index.js';
import { buildDigest } from './digest.js';
import { pipelineOf } from '../dist/pipeline.js';
import { blockedParticipants, stallLine, stallTail, status } from './status.js';
import { driverOrLift, forgetSessions } from './drivers.js';
import { ensureWarden } from './warden.js';
import { branchLine, worktreeBranch } from './worktree.js';
import { PROMPTOBUS_SERVER, PROTOCOL_VERSIONS } from './contract.js';
import { historyMessage } from './history.js';

// Adapter of the bus MCP server over Promptobus; the protocol itself is in
// [mcp/server.ts](../src/mcp/server.ts) — [01-overview.md § The stdio server](../docs/reference/01-overview.md#the-stdio-server-transport-rules).

// Participant lines the store does not know: repository, worktree with its branch, and the
// harness background session. The `task` reply has no such hook — it is all store.
function decorateParticipant(p: ParticipantV1) {
  // Repository, worktree, branch and bg-session are mechanism fields kept in the v1
  // record `metadata`; the record's own fields know nothing about a workspace.
  const m = p.metadata ?? {};
  const parts = [];
  if (m.repo) parts.push(`repository ${m.repo}`);
  if (m.childTask) parts.push(`child task ${m.childTask}`);
  if (m.rootTask) parts.push(`stands for the orchestrator of root task ${m.rootTask}`);
  // Git names the branch, not the journal: a worker may have moved to their own on a
  // brief request.
  if (m.worktree) {
    // branchLine is silent (null) when there is no branch anywhere: the template would
    // otherwise print the string "null".
    const line = branchLine(m.branch as string | null | undefined, worktreeBranch(m.worktree as string));
    parts.push(`worktree ${m.worktree}${line ? ` (${line})` : ''}`);
  }
  if (m.session) parts.push(`bg-session ${m.session}`);
  // Which snapshot the reviewer is holding: the diff file is written once, and its age
  // and tracked-tree state are the reviewer's blind spots — the orchestrator reads them here.
  if (m.diffAt) {
    const modified = Array.isArray(m.diffModifiedTracked) ? m.diffModifiedTracked : [];
    const tree =
      m.diffClean === true
        ? ', tracked tree clean'
        : m.diffClean === false
          ? `, tracked tree dirty${modified.length ? ` (modified tracked paths: ${modified.join(', ')})` : ''}`
          : '';
    parts.push(`diff snapshot ${m.diffAt}${m.diffHead ? ` at ${m.diffHead}` : ''}${tree}`);
  }
  return parts;
}

// Here because `mailbox` is called exactly on wake, and only the orchestrator looks. ALL
// stalls are taken (a shared mark mutes a channel); the session list is re-queried per call.
export function stallNote(home: string, task: string, addr: string, host: PromptobusHost | null = null) {
  if (addr !== ORCHESTRATOR) return null;
  forgetSessions();
  const stalled = blockedParticipants(home, task, readTask(home, task).participants);
  if (!stalled?.length) return null;
  return [...stalled.map((s) => stallLine(s, task, host)), stallTail(stalled)].join('\n');
}

// A participant hands over their contact point and starts a listener if there is none.
// Only a proven right may: a foreign or no-identity socket would land in another run's wake file.
function joinBus({
  home,
  task,
  address,
  mayRegister,
  session,
  host,
  env,
}: McpJoin & { host: PromptobusHost; env: NodeJS.ProcessEnv }) {
  if (host == null) throw new Error('joinBus: host is required');
  if (!mayRegister || !session) return false;
  const participant = participantOf(readTask(home, task), address);
  if (!participant) return false;
  const driver = driverOrLift(participant);
  const identityVar = driver.options.identityVar;
  if (
    identityVar &&
    env[identityVar]?.trim() === session &&
    driver.bindHandshake?.(home, task, address, env, session, 'join') === 'refused'
  )
    return false;
  const handed =
    driver.capabilities.activation === 'pull' && driver.registerWake === undefined
      ? null
      : driver.registerWake!(home, task, address, env, session, 'join');
  if (handed !== false) void ensureWarden(home, task, { host, env });
  return handed;
}

// Human text of a protocol event; the package names the event and sets the JSON-RPC code.
// `default` reads no event fields — `errorText` is also called outside a catch.
function errorText(event: McpEvent) {
  switch (event.kind) {
    case 'parse':
      return 'not parsed as JSON';
    case 'unknown-method':
      return `method "${event.method}" is not supported`;
    case 'unknown-tool':
      return `error: unknown tool "${event.tool}"`;
    case 'tool-failed':
      return `error: ${event.cause.message}`;
    default:
      return 'error: protocol event not recognized';
  }
}

export function serviceFor(host: PromptobusHost, env: NodeJS.ProcessEnv = process.env): PromptobusService {
  const registry = registryOf(host);
  const scopedHost = (home: string): PromptobusHost =>
    Object.assign(Object.create(host), { promptobusHome: () => home });
  const hints = {
    status: host.busCommand(['status']),
    spawnRepo: host.busCommand(['spawn', '--repo', '<name>', '--brief', '<file>']),
    spawnNewTask: host.busCommand(['spawn', '--new-task']),
    registry,
  };
  const reporterStatus = (home: string, task: string) => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    try {
      forgetSessions();
      console.log = (line) => {
        lines.push(String(line));
      };
      console.warn = (line) => {
        lines.push(String(line));
      };
      console.error = (line) => {
        lines.push(String(line));
      };
      status(scopedHost(home), { task });
    } finally {
      Object.assign(console, original);
    }
    return lines.join('\n');
  };
  return {
    ...busService,
    historyMessage,
    reporterDigest: (home, task) => JSON.stringify(buildDigest(scopedHost(home), { task }), null, 2),
    reporterStatus,
    reporterAsk: (home, task, body) => {
      if (!participantOf(readTask(home, task), 'user')) {
        upsertParticipant(home, task, participantRecord('user', {}, registry));
      }
      const sent = sendMessage(
        home,
        task,
        {
          from: 'user',
          to: ORCHESTRATOR,
          type: 'question',
          body,
          session: null,
        },
        hints,
      );
      void ensureWarden(home, task, { host, env });
      return `asked orchestrator · from user · task ${task} · id ${sent.message.id}`;
    },
    reporterAnswers: (home, task, after) => {
      const messages = strictTaskFacts(home, task).messages;
      const question = messages.find(
        (message) =>
          message.id === after &&
          message.type === 'question' &&
          message.sender === addrDir('user') &&
          message.recipients.includes(addrDir(ORCHESTRATOR)),
      );
      if (!question) throw new Error(`promptobus_ask: ${after} is not a user question in task ${task}`);
      const answers = messages.filter(
        (message) =>
          message.id > after &&
          message.type === 'answer' &&
          message.sender === addrDir(ORCHESTRATOR) &&
          message.recipients.includes(addrDir('user')),
      );
      if (!answers.length) return `no answer after ${after} yet · task ${task}`;
      return answers
        .map(
          (message) =>
            `answer from orchestrator · message ${message.id} · task ${task}\n` +
            journalMessageBody(home, task, message.id, 'answer'),
        )
        .join('\n\n');
    },
    contactsLine: (home, task, addr) => contactsLine(home, task, addr, registry),
    resolveTaskId: (home, declared, session) => busService.resolveTaskId(home, declared, session, hints),
    send: (home, task, outgoing) => {
      if (!admitsAddress(registry, outgoing.to)) {
        throw new Error(`unknown recipient address "${outgoing.to}" — ${addressList(registry)}`);
      }
      const sent = busService.send(home, task, outgoing, hints);
      void ensureWarden(home, sent.deliveredTask ?? task, { host, env });
      if (sent.mailboxTask) void ensureWarden(home, sent.mailboxTask, { host, env });
      return sent;
    },
  };
}

function busServer(host: PromptobusHost, env: NodeJS.ProcessEnv, cwd: string) {
  if (host == null) throw new Error('serve: host is required');
  return createMcpServer({
    service: serviceFor(host, env),
    registry: registryOf(host),
    // The list's home is `contract.js` — `lint` checks the reference citation against it,
    // and the value has no second home.
    protocolVersions: PROTOCOL_VERSIONS,
    // Stable bus coordinates are read at start; a tool call refreshes session proof because
    // its record may gain the harness id after the MCP child has already connected.
    resolveIdentity: () => {
      const identity = resolveIdentity(env, cwd, { host });
      bus(identity.home, { cli: host.version });
      return identity;
    },
    // The name comes from its home (`contract.js`): the same name is used for the server
    // entry in configs.
    serverInfo: () => ({ name: PROMPTOBUS_SERVER, version: host.version }),
    onJoin: (ctx) => joinBus({ ...ctx, host, env }),
    decorateParticipant,
    pipeline: () => pipelineOf(host),
    stalls: ({ home, task, address }) => stallNote(home, task, address, host),
    errorText,
  });
}

export function busConnection(host: PromptobusHost, env: NodeJS.ProcessEnv, cwd: string) {
  const connection = withIdentityEnvironment(env, () => busServer(host, env, cwd).connect());
  return {
    handle: (message: Parameters<typeof connection.handle>[0]) =>
      withIdentityEnvironment(env, () => connection.handle(message)),
  };
}

export async function serve({
  host,
  env = process.env,
  cwd = process.cwd(),
  input = process.stdin,
  output = process.stdout,
}: {
  host?: PromptobusHost | null;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  input?: GuardInput;
  output?: McpOutput;
} = {}) {
  if (host == null) throw new Error('serve: host is required');
  await withIdentityEnvironment(env, () => busServer(host, env, cwd).serve({ input: input as McpInput, output }));
}
