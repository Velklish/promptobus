// The stdio server: transport rules.
// [reference/01-overview.md#the-stdio-server-transport-rules](../../docs/reference/01-overview.md#the-stdio-server-transport-rules)
import { addressOf, GateError, holdsSession, MAILBOX_CLAIMED_MARK, ORCHESTRATOR, sessionIdOf } from '../protocol.js';
import type { Ownership } from '../protocol.js';
import { mcpTools } from './tools.js';
import { pipelineOf } from '../pipeline.js';
import { SHIPPED_REGISTRY } from '../registry.js';
import type { DeclaredStep, RoleRegistry } from '../registry.js';
import type { Mailbox, PromptobusService } from './service.js';
import {
  ADDR_MARK,
  SENT_PREFIX,
  foreignNote,
  readableName,
  renderMessage,
  renderMessages,
  renderTask,
} from './render.js';
import type { DecorateParticipant } from './render.js';

/** Who this process is on the bus. The adapter computes it: environment and workspace root are its. */
export interface McpIdentity {
  /** The mailbox this process reads: the declared role, `orchestrator` when none is declared. */
  role: string;
  /** The declared role alone, `null` when none: a hint about `declaredTask` the sender record must agree with. */
  hint?: string | null;
  home: string;
  declaredTask: string | null;
  session: string | null;
  /** Why `session` is `null`, in the resolver's words. */
  why?: string | null;
}

/** Server name and version in the `initialize` reply. Both are consumer facts. */
export interface McpServerInfo {
  name: string;
  version: string;
}

/** A participant entered a task: handing over the contact point and lifting a listener is the adapter's job. */
export interface McpJoin {
  home: string;
  task: string;
  address: string;
  gated: boolean;
  /** Whether the declared address is listed and this session may hand over its contact point. */
  mayRegister: boolean;
  /** Session proven for handoff; null on refusal. */
  session: string | null;
}

/** Who stall diagnosis is asked about. */
export interface McpStalls {
  home: string;
  task: string;
  address: string;
}

/** Event the consumer gives text for. The JSON-RPC code stays with the package. */
export type McpEvent =
  | { kind: 'parse' }
  | { kind: 'unknown-method'; method: string }
  | { kind: 'unknown-tool'; tool: string }
  | { kind: 'tool-failed'; cause: Error };

/** Line stream the server reads requests from. */
export interface McpInput {
  setEncoding(encoding: string): unknown;
  [Symbol.asyncIterator](): AsyncIterator<string>;
}

/** Stream the server writes replies to. */
export interface McpOutput {
  write(chunk: string): unknown;
}

export interface McpOptions {
  /** Store operations. Passed explicitly — the factory does not supply a default of its own. */
  service: PromptobusService;
  /** The host's registry value for the addresses this server advertises. */
  registry?: RoleRegistry;
  /** Protocol versions the server serves. The first is its latest. */
  protocolVersions: string[];
  /** Process identity. A callback, not a value: only the adapter reads the environment. */
  resolveIdentity: () => McpIdentity;
  /** Server name and version. */
  serverInfo: () => McpServerInfo;
  /** A participant entered a task — before any tool work. `false` says the gate refused the handover. */
  onJoin: (join: McpJoin) => unknown;
  /** Participant lines the store does not know: repository, worktree, background session. */
  decorateParticipant: DecorateParticipant;
  /** The host's pipeline steps in order, for the `task` reply; absent — the default pipeline. */
  pipeline?: () => readonly DeclaredStep[];
  /** Stall routes in the `mailbox` reply; `null` — nothing to say. */
  stalls: (ctx: McpStalls) => string | null;
  /** Human text of the event. */
  errorText: (event: McpEvent) => string;
}

export interface JsonRpcMessage {
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

// Protocol-version agreement: echoing any client version would claim support
// for one the server does not have. Named — if it is in the served list,
// otherwise the server's latest.
export function negotiateProtocol(versions: string[], asked: unknown): string {
  return versions.includes(asked as string) ? (asked as string) : versions[0]!;
}

// No tool of that name. A separate class, not a ready string: error text is
// the consumer's business, and the package names only the event.
class UnknownToolError extends Error {
  readonly tool: string;

  constructor(tool: string) {
    super(tool);
    this.tool = tool;
  }
}

export function createMcpServer(options: McpOptions): {
  serve: (streams: { input: McpInput; output: McpOutput }) => Promise<void>;
  connect: () => { handle: (message: JsonRpcMessage) => object | null };
} {
  const {
    service,
    registry = SHIPPED_REGISTRY,
    protocolVersions,
    resolveIdentity,
    serverInfo,
    onJoin,
    decorateParticipant,
    pipeline,
    stalls,
    errorText,
  } = options;
  const tools = mcpTools(registry);
  // An empty version list is a refusal here, at create, not `undefined` in the
  // reply to the first `initialize`: `negotiateProtocol` takes `versions[0]`
  // as its latest, and a server with no version at all would tell the client
  // protocol `undefined` — agreement on nothing. Today the list is a consumer
  // contract literal; only a hand edit makes it empty; the gate stands where
  // the error is visible before the first connection.
  if (!Array.isArray(protocolVersions) || protocolVersions.length === 0) {
    throw new TypeError(
      'protocolVersions is empty: the server has nothing to agree a protocol version on — the served-versions list must be non-empty',
    );
  }

  // Successor claiming the mailbox. Refusals are loud: a silent refusal would read as success.
  function claim(identity: McpIdentity, task: string, addr: string, own: Ownership, box: Mailbox | undefined): string {
    const { home, session, declaredTask } = identity;
    if (box?.alias) {
      return (
        `${addr} in task ${task} is an address alias of orchestrator of task ${box.primary.task}: claim that mailbox ` +
        `by naming task ${box.primary.task} · ${service.identityLabel(home, task, addr, session)}`
      );
    }
    if (addr !== ORCHESTRATOR) {
      return (
        `claim is for the orchestrator address: this call reads ${addr} in task ${task}, a mailbox that has no ` +
        `owner and needs no claim. Read with an ordinary call, without claim · ${service.identityLabel(home, task, addr, session)}`
      );
    }
    if (!session) {
      return (
        'nothing to claim the mailbox with: the harness gave no session identity — ' +
        'the address owner is not even checked, read with an ordinary call ' +
        `· ${service.identityLabel(home, task, addr)}`
      );
    }
    // A task with no owner has no gate — and a claim would turn it on after
    // the fact for every other session, including the live orchestrator:
    // after that it would see only copies.
    if (!own.owner) {
      return (
        `task ${task} has no owner — there is no gate, and nothing to claim: it was created ` +
        `by the former CLI. Read with an ordinary call, without claim · ${service.identityLabel(home, task, addr, session)}`
      );
    }
    // A claim updates the session binding, not the adapter's declaration.
    const mine = own.owner === session;
    if (mine) service.bindSession(home, task, session);
    const previous = mine ? null : service.claimOwnership(home, task, session);
    const bound = service.readTask(home, task).status === 'active';
    const tail = !bound
      ? ''
      : declaredTask && declaredTask !== task
        ? ` — without a task argument the declared task ${declaredTask} still takes precedence; name ${task} explicitly`
        : ' — from now on the task resolves without an argument';
    const head = mine
      ? `mailbox is already bound to this session ${session}${bound ? ', binding updated' : ''}${tail}`
      : `${MAILBOX_CLAIMED_MARK}: the orchestrator address of task ${task} is bound to this session ${session}, ` +
        `previous owner — ${previous ?? 'nobody'}${tail}`;
    const { messages, broken } = service.readInbox(home, task, addr);
    const alarm = service.brokenNote(broken);
    return (alarm ? `${alarm}\n\n` : '') + `${head}\n\n${renderMessages(service, home, task, addr, messages, session)}`;
  }

  // A body by id comes from the mail this address has read; a session that only peeks also gets an
  // unread one, as a copy under the same heading its header read carries.
  function messageById(
    home: string,
    task: string,
    addr: string,
    session: string | null,
    own: Ownership,
    gateTask: string,
    asked: unknown,
  ): string {
    const id = typeof asked === 'string' ? asked.trim() : '';
    if (!id)
      throw new GateError('promptobus_mailbox: "message" is the message id a header line names — a non-empty string');
    const peek = own.gated || own.right === 'no-identity';
    let found = service.historyMessage(home, task, addr, id);
    let alarm: string | null = null;
    if (!found && peek) {
      const { messages, broken } = service.peekInbox(home, task, addr);
      alarm = service.brokenNote(broken);
      found = messages.find((m) => m.id === id) ?? null;
    }
    if (!found) {
      throw new GateError(
        `no message ${id} in the ${peek ? '' : 'read '}mail of ${addr} — a body is returned once ` +
          'a mailbox read has listed its header; promptobus_mailbox without message lists unread mail and marks it read',
      );
    }
    const copy = own.gated
      ? foreignNote(gateTask, own)
      : peek
        ? service.noIdentityMailboxLine(home, gateTask, own)
        : null;
    return [alarm, copy, renderMessage(service, home, task, addr, found, session)].filter(Boolean).join('\n\n');
  }

  function syncTool(identity: McpIdentity, name: string, args: Record<string, unknown>, task: string): string {
    const { home, role, session } = identity;
    if (name === 'promptobus_digest' || name === 'promptobus_status' || name === 'promptobus_ask') {
      if (role !== 'reporter') throw new GateError(`${name} is for the reporter only; this session declares ${role}`);
      const held = service.senderFor(home, task, identity);
      if (held !== 'reporter') throw new GateError(`${name} needs a session bound to reporter in task ${task}`);
      const meta = service.readTask(home, task);
      if (meta.parent) throw new GateError(`${name} needs a root task; ${task} is a child of ${meta.parent}`);
      if (name === 'promptobus_digest') return service.reporterDigest(home, task);
      if (name === 'promptobus_status') return service.reporterStatus(home, task);
      if (args?.answers === true) {
        if (args?.body !== undefined) throw new GateError('promptobus_ask takes body or answers: true, not both');
        const after = typeof args?.after === 'string' ? args.after.trim() : '';
        if (!after) throw new GateError('promptobus_ask with answers: true needs after: <question message id>');
        return service.reporterAnswers(home, task, after);
      }
      if (args?.after !== undefined) throw new GateError('promptobus_ask after is only for answers: true');
      const body = typeof args?.body === 'string' ? args.body.trim() : '';
      if (!body) throw new GateError('promptobus_ask needs non-empty body or answers: true');
      if (meta.status !== 'active') throw new GateError(`promptobus_ask: task ${task} is closed`);
      return service.reporterAsk(home, task, body);
    }
    switch (name) {
      case 'promptobus_mailbox': {
        // The record this session holds in the named task picks the mailbox (ADR-028).
        let addr = service.mailboxAddress?.(home, task, role, session) ?? role;
        if (
          args?.claim === true &&
          typeof args.task === 'string' &&
          args.task.trim() === task &&
          session &&
          role === ORCHESTRATOR &&
          identity.hint === ORCHESTRATOR &&
          addr.startsWith('peer:')
        ) {
          const meta = service.readTask(home, task);
          const peer = meta.participants.find((p) => addressOf(p) === addr);
          if (
            meta.parent === undefined &&
            peer?.role === 'peer' &&
            typeof peer.metadata?.peerTask === 'string' &&
            peer.metadata.peerTask &&
            sessionIdOf(peer) === session
          )
            addr = ORCHESTRATOR;
        }
        // An address alias reads its primary's slot too, so the owner gate judges the primary.
        const box = service.mailboxOf?.(home, task, addr);
        const gate = box?.alias ? box.primary : { task, address: addr };
        const own = service.ownership(home, gate.task, gate.address, session);
        if (args?.claim === true) {
          if (args?.message !== undefined) {
            throw new GateError(
              'promptobus_mailbox takes "claim" or "message", not both — claim the mailbox first, ' +
                'then ask the body by its id',
            );
          }
          return claim(identity, task, addr, own, box);
        }
        // No session is not proved foreign, and this fetch still must not take the mail.
        const peek = own.gated || own.right === 'no-identity';
        if (args?.message !== undefined) return messageById(home, task, addr, session, own, gate.task, args.message);
        const { messages, broken } = peek ? service.peekInbox(home, task, addr) : service.readInbox(home, task, addr);
        const alarm = service.brokenNote(broken);
        const head = alarm ? `${alarm}\n\n` : '';
        const body = renderMessages(service, home, task, addr, messages, session);
        // A foreign mailbox gets the heading even on an empty reply: without
        // it the session would read emptiness as "no messages". `mailbox` is
        // called once per turn, not in a poll loop.
        if (own.gated) return `${head}${foreignNote(gate.task, own)}${messages.length ? `\n\n${body}` : ''}`;
        if (own.right === 'no-identity') {
          const why = service.noIdentityMailboxLine(home, gate.task, own);
          return `${head}${why ?? ''}${messages.length ? `\n\n${body}` : ''}`;
        }
        // Stall routes are asked exactly on wake: `mailbox` is called first
        // thing, and it has no other place where the report would arrive in time.
        const stalled = stalls({ home, task, address: addr });
        return `${head}${body}${stalled ? `\n\n${stalled}` : ''}`;
      }
      case 'promptobus_send': {
        const to = args?.to as string;
        const from = service.senderFor(home, task, identity);
        const { message, artifact, sameContent, deliveredTask, deliveredFrom, checkpoint } = service.send(home, task, {
          from,
          to,
          type: args?.type as string,
          body: args?.body as string,
          artifactPath: args?.artifactPath as string,
          ...(Object.hasOwn(args, 'artifact') ? { artifact: args.artifact } : {}),
          session,
        });
        // The sender may also have attached to a foreign task. Send is a turn
        // people make without having taken their own mail: the last place
        // where what has piled up can still be named.
        const unread = from === role ? service.unreadNote(home, task, role, session) : null; // mailbox reads `role`
        const landedTask = deliveredTask ?? task;
        const landedTo = deliveredTask ? ORCHESTRATOR : to;
        const landedFrom = deliveredFrom ?? from;
        return (
          `${SENT_PREFIX}${message.type} → ${readableName(service.readTask(home, landedTask), landedTo)}` +
          `${ADDR_MARK}${landedTo}` +
          ` · id ${message.id}${artifact ? ` · artifact ${artifact.filename}` : ''}` +
          (checkpoint && artifact
            ? ` · artifact id ${artifact.id} · sha256 ${artifact.sha256} · bytes ${artifact.size}`
            : '') +
          // Said plainly, not as a warning: a repeat send is lawful, and the sender is the
          // one who cannot otherwise tell this reply from the reply to a new version.
          (sameContent
            ? ` · the same content as ${sameContent.filename}` +
              `${sameContent.names > 1 ? ` (${sameContent.names} names)` : ''}`
            : '') +
          ` · ${service.identityLabel(home, landedTask, landedFrom, session)}` +
          (deliveredTask ? ` · via ${to} of task ${task}` : '') +
          (unread ? `\n${unread}` : '')
        );
      }
      case 'promptobus_task':
        return renderTask(
          service,
          home,
          task,
          role,
          identity,
          decorateParticipant,
          pipeline?.() ?? pipelineOf(null),
          args.checkpointDiff,
        );
      default:
        throw new UnknownToolError(name);
    }
  }

  // Entering a task: hand over the contact point and lift a listener.
  // [reference/01-overview.md#join--entering-a-task-hand-over-the-contact-point-and-lift-a-listener](../../docs/reference/01-overview.md#join--entering-a-task-hand-over-the-contact-point-and-lift-a-listener)
  function join(identity: McpIdentity, task: string, joined: Set<string>): void {
    if (joined.has(task)) return;
    const { home, role, session } = identity;
    const participant = service.readTask(home, task).participants.find((p) => addressOf(p) === role);
    const box = service.mailboxOf?.(home, task, role);
    // An address alias hands over its primary's point, so the owner gate judges the primary.
    const gate = box?.alias ? box.primary : { task, address: role };
    const own = service.ownership(home, gate.task, gate.address, session);
    const mayRegister =
      !!participant &&
      !!session &&
      (role === ORCHESTRATOR || holdsSession(participant, session)) &&
      (role === ORCHESTRATOR || box?.alias ? own.allowed : own.right === 'other-address');
    const handed = onJoin({
      home,
      task,
      address: role,
      gated: own.gated,
      mayRegister,
      session: mayRegister ? session : null,
    });
    // A refused handover is not an entry: the next tool call tries again.
    if (mayRegister && handed !== false) joined.add(task);
  }

  // Enter by the DECLARED task — that is how enter happens on handshake, where
  // there is no `task` argument yet. The task is resolved the same way as for
  // a tool (declaration → session binding → the only active one).
  //
  // Only a lawful refusal (`GateError`) is caught: there is no task in the
  // home yet, several are active, the named one does not exist, the journal
  // does not read. The orchestrator server is lifted with its session when
  // there is no task, and `initialize` must not be dropped by such a refusal
  // — the session would be left with no bus at all. Everything else goes out:
  // an unexpected error is a crash, and hiding it here would mean fixing it
  // blind. Enter leaves no mark on a refusal, so the next `tools/call` tries again.
  function joinDeclared(identity: McpIdentity, joined: Set<string>): void {
    service.withTaskCache(() => {
      try {
        join(identity, service.resolveTaskId(identity.home, identity.declaredTask, identity.session), joined);
      } catch (e) {
        if (!(e instanceof GateError)) throw e;
      }
    });
  }

  // The allowed keys come from the DECLARATION, not a second list: a handler list would
  // drift from the schema, and the drift is invisible until a key is dropped in silence.
  function requireDeclaredArgs(name: string, args: Record<string, unknown>): void {
    const schema = tools.find((t) => t.name === name)?.inputSchema;
    if (schema?.additionalProperties !== false) return;
    const known = Object.keys(schema.properties ?? {});
    const extra = Object.keys(args).filter((key) => !known.includes(key));
    if (!extra.length) return;
    throw new GateError(
      `${name} has no parameter ${extra.map((k) => `"${k}"`).join(', ')} — ` +
        `it takes ${known.join(', ')}. A key the tool does not know is refused, not dropped: ` +
        'a misspelt one carries its value nowhere and the call reads as accepted',
    );
  }

  function callTool(identity: McpIdentity, name: string, args: Record<string, unknown>, joined: Set<string>): string {
    const { home, declaredTask, session } = identity;
    requireDeclaredArgs(name, args);
    // An explicit task argument outranks the session's declared one — the same way `--task` outranks `PROMPTOBUS_TASK`.
    const asked = typeof args?.task === 'string' ? args.task.trim() : '';
    return service.withTaskCache(() => {
      const task = service.resolveTaskId(home, asked || declaredTask, session);
      join(identity, task, joined);
      const text = syncTool(identity, name, args, task);
      // `claim` changes ownership AFTER the first enter: on it join still saw
      // a foreign mailbox and did not hand over a socket. The second enter is
      // already the owner's, and the contact point is rewritten by the same
      // call, without waiting for the next tool.
      if (name === 'promptobus_mailbox' && args?.claim === true) join(identity, task, joined);
      return text;
    });
  }

  function handle(msg: JsonRpcMessage, identity: McpIdentity, joined: Set<string>): object | null {
    const { id, method, params } = msg;
    // A notification (no id) must not get a reply.
    if (id === undefined || id === null) return null;
    switch (method) {
      case 'initialize': {
        // The contact point is handed over on HANDSHAKE: identity is already
        // resolved by then, and there is no need to wait for the first tool —
        // a session that did the handshake and called nothing otherwise stays
        // deaf to the warden, and the warden lawfully falls back to
        // `self-wake`. Enter on `tools/call` still stays: a tool is also
        // called without a handshake, and with another task as an argument.
        joinDeclared(identity, joined);
        const info = serverInfo();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiateProtocol(protocolVersions, params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: info.name, version: info.version },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools } };
      case 'tools/call': {
        const name = params?.name as string;
        try {
          const text = callTool(identity, name, (params?.arguments as Record<string, unknown>) ?? {}, joined);
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
        } catch (e) {
          // A tool error is not a protocol error: the connection must not be lost.
          const event: McpEvent =
            e instanceof UnknownToolError
              ? { kind: 'unknown-tool', tool: e.tool }
              : { kind: 'tool-failed', cause: e as Error };
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: errorText(event) }], isError: true } };
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: errorText({ kind: 'unknown-method', method: method as string }) },
        };
    }
  }

  // Tools are synchronous, so requests go strictly one at a time, in arrival
  // order. Start an async one — it will freeze the whole channel for its
  // duration: `ping` and neighbouring calls of the same session will wait for
  // it to finish. Detach that kind from this queue.
  function connect() {
    const initialIdentity = resolveIdentity();
    // Tasks this CONNECTION has already entered. The mark lives on the
    // connection, not on the factory: the server is lifted by the session
    // process, and enter is a property of the conversation, not of the module.
    const joined = new Set<string>();
    return {
      handle: (message: JsonRpcMessage) =>
        handle(message, message.method === 'tools/call' ? resolveIdentity() : initialIdentity, joined),
    };
  }

  async function serve({ input, output }: { input: McpInput; output: McpOutput }): Promise<void> {
    const connection = connect();
    const write = (obj: object): unknown => output.write(JSON.stringify(obj) + '\n');
    input.setEncoding('utf8');
    let buf = '';
    for await (const chunk of input) {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: JsonRpcMessage;
        try {
          msg = JSON.parse(line) as JsonRpcMessage;
        } catch {
          write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: errorText({ kind: 'parse' }) } });
          continue;
        }
        const answer = connection.handle(msg);
        if (answer) write(answer);
      }
    }
  }

  return { serve, connect };
}
