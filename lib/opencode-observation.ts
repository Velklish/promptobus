import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withDirLockAsync } from '../dist/fs/lock.js';
import {
  HOLDER_HTTP_TIMEOUT_MS,
  interruptSession,
  pidAlive,
  readMessages,
  readShellOutput,
  readShellProgress,
} from './opencode-session.js';
import type { HolderActionFence } from './opencode-session.js';
import { openObservedSession, type ObservationEvent, type ObservationProtocol } from './observed-session.js';

type NativeRow = {
  id: string;
  type: string;
  text?: string;
  outcome?: string;
  error?: { message?: string };
  time?: { completed?: number };
  content?: Part[];
};
type Part = { type: string; id?: string; text?: string; name?: string; state?: ToolState };
type ToolState = {
  status?: string;
  input?: unknown;
  metadata?: Record<string, unknown>;
  content?: { type: string; text?: string }[];
  error?: unknown;
};

function toolInput(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // The pending input can be a partial JSON string.
    }
    return { input: value };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return value == null ? undefined : { input: value };
}
type Source = {
  home?: string | null;
  task?: string | null;
  sessionId?: string | null;
  url?: string | null;
  password?: string | null;
  launchId?: string | null;
  holderPid?: number | null;
  cwd?: string;
};

type ShellSample = { id: string; cursor: number; output: string };

const sampleIntervalMs = 400;

const observationLock = (file: string, operation: () => Promise<void>, waitMs: number) =>
  withDirLockAsync(`${file}.writer`, operation, {
    waitMs,
    onBusy: () => new Error('The OpenCode observation writer is busy. Retry Stop.'),
    onMissing: () => new Error('The OpenCode observation journal is unavailable. Retry Stop.'),
  });

type PartProgress = { text: string; status?: string; legacyText?: boolean };

export function openCodeObservation(
  history: Iterable<ObservationEvent> = [],
  cwd?: string,
  protocol: ObservationProtocol = 'native',
  nativeVersion: 1 | 2 = 2,
) {
  let turnId: string | undefined;
  let activeProtocol = protocol;
  let completed = new Set<string>();
  let seenIdle = new Set<string>();
  let items = new Map<string, PartProgress>();
  for (const record of history) {
    if (typeof record.turnId !== 'string') continue;
    if (record.type === 'opencode/turn/started' || record.type === 'turn/started') {
      turnId = record.turnId;
      activeProtocol = record.type === 'turn/started' ? 'legacy' : 'native';
    }
    if (record.type === 'opencode/turn/completed' || record.type === 'turn/completed') {
      completed.add(record.turnId);
      if (typeof record.idleId === 'string') seenIdle.add(record.idleId);
      if (turnId === record.turnId) {
        turnId = undefined;
        items.clear();
      }
    }
    if (turnId !== record.turnId) continue;
    if (record.type === 'opencode/update' && typeof record.partId === 'string') {
      const update = record.update as {
        content?: { text?: string };
        rawOutput?: { stdout?: string } | string;
        status?: string;
      };
      const previous = items.get(record.partId)?.text ?? '';
      items.set(record.partId, {
        text:
          update.status === undefined
            ? previous + (update.content?.text ?? '')
            : typeof update.rawOutput === 'object'
              ? (update.rawOutput.stdout ?? '')
              : '',
        status: update.status,
      });
    } else if (record.type === 'item/started' || record.type === 'item/completed') {
      const item = record.item as { id?: string; type?: string; text?: string; aggregatedOutput?: string };
      if (item?.id && item.type !== 'userMessage') {
        items.set(item.id, {
          text: item.text ?? item.aggregatedOutput ?? '',
          legacyText: item.type === 'agentMessage',
          status: record.type === 'item/completed' ? 'completed' : 'pending',
        });
      }
    } else if (
      (record.type === 'item/agentMessage/delta' || record.type === 'item/commandExecution/outputDelta') &&
      typeof record.itemId === 'string' &&
      typeof record.delta === 'string'
    ) {
      items.set(record.itemId, {
        ...items.get(record.itemId),
        text: (record.reset ? '' : (items.get(record.itemId)?.text ?? '')) + record.delta,
      });
    }
  }
  return (
    value: unknown,
    closing = false,
    append?: (events: ObservationEvent[]) => boolean,
    shells?: Map<string, ShellSample>,
  ) => {
    const rows = Array.isArray(value) ? value : (value as { data?: unknown } | null)?.data;
    if (!Array.isArray(rows)) return [];
    let active = turnId;
    let format = activeProtocol;
    let inObservedTurn = true;
    const nextCompleted = new Set(completed);
    const nextSeenIdle = new Set(seenIdle);
    const nextItems = new Map(items);
    const events: ObservationEvent[] = [];
    const finish = (status: string, idle?: NativeRow) => {
      if (!active) return;
      const error = idle?.error?.message;
      if (idle) nextSeenIdle.add(idle.id);
      if (format === 'legacy') {
        for (const [id, item] of nextItems) {
          if (item.legacyText && item.status !== 'completed') {
            events.push({
              type: 'item/completed',
              turnId: active,
              item: { type: 'agentMessage', id, text: item.text },
            });
          }
        }
        events.push({
          type: 'turn/completed',
          turnId: active,
          status,
          ...(error ? { error: { message: error } } : {}),
          ...(idle ? { idleId: idle.id } : {}),
        });
      } else {
        events.push({
          type: 'opencode/turn/completed',
          turnId: active,
          status,
          ...(error ? { error } : {}),
          ...(idle && nativeVersion === 2 ? { idleId: idle.id } : {}),
        });
      }
      nextCompleted.add(active);
      nextItems.clear();
      active = undefined;
    };
    // A window can overlap the end of an older turn whose user row is off-page.
    const activeUser = active ? rows.findIndex((row) => row?.type === 'user' && row.id === active) : -1;
    const observedRows = activeUser < 0 ? rows : rows.slice(0, activeUser + 1);
    for (const row of [...observedRows].reverse() as NativeRow[]) {
      if (!row || typeof row.id !== 'string') continue;
      if (row.type === 'user') {
        inObservedTurn = !nextCompleted.has(row.id);
        if (!inObservedTurn || active === row.id) continue;
        finish('interrupted');
        active = row.id;
        format = protocol;
        if (format === 'legacy') {
          events.push(
            { type: 'turn/started', turnId: active },
            {
              type: 'item/completed',
              turnId: active,
              item: { type: 'userMessage', id: row.id, content: [{ type: 'text', text: row.text ?? '' }] },
            },
          );
        } else {
          events.push({
            type: 'opencode/turn/started',
            turnId: active,
            assignment: row.text ?? '',
            ...(cwd ? { cwd } : {}),
          });
        }
      }
      if (!active || !inObservedTurn) continue;
      if (row.type === 'idle') {
        if (!nextSeenIdle.has(row.id)) {
          finish(row.outcome === 'failed' || row.outcome === 'interrupted' ? row.outcome : 'completed', row);
        }
        continue;
      }
      if (row.type !== 'assistant' || !Array.isArray(row.content)) continue;
      for (const [ordinal, part] of row.content.entries()) {
        const partId = `${row.id}:${part.id ?? ordinal}`;
        const previous = nextItems.get(partId);
        if (format === 'legacy' && part.type === 'text') {
          if (previous?.status === 'completed') continue;
          const text = part.text ?? '';
          const complete = row.time?.completed !== undefined;
          const prefix = previous?.text ?? '';
          if (complete) {
            events.push({ type: 'item/completed', turnId: active, item: { type: 'agentMessage', id: partId, text } });
          } else {
            if (!previous) {
              events.push({
                type: 'item/started',
                turnId: active,
                item: { type: 'agentMessage', id: partId, text: '' },
              });
            }
            if (text !== prefix && text.startsWith(prefix)) {
              events.push({
                type: 'item/agentMessage/delta',
                turnId: active,
                itemId: partId,
                delta: text.slice(prefix.length),
              });
            }
          }
          nextItems.set(partId, { text, legacyText: true, status: complete ? 'completed' : 'pending' });
          continue;
        }
        if (part.type === 'text' || part.type === 'reasoning') {
          if (format === 'legacy') continue;
          const text = part.text ?? '';
          const prefix = previous?.text ?? '';
          if (text === prefix || !text.startsWith(prefix)) continue;
          events.push({
            type: 'opencode/update',
            turnId: active,
            partId,
            update: {
              sessionUpdate: part.type === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk',
              content: { type: 'text', text: text.slice(prefix.length) },
            },
          });
          nextItems.set(partId, { text });
          continue;
        }
        if (part.type !== 'tool' || previous?.status === 'completed' || previous?.status === 'failed') continue;
        const state = part.state;
        const done = state?.status === 'completed' || state?.status === 'error';
        const rawInput = toolInput(state?.input);
        const shell = part.name === 'shell' || part.name === 'bash';
        const command = shell && typeof rawInput?.command === 'string' ? rawInput.command : undefined;
        if (shell && !command && !done) continue;
        const output = state?.metadata?.output ?? shells?.get(partId)?.output;
        const text = typeof output === 'string' ? output : '';
        const exit = state?.metadata?.exit;
        const status = done
          ? state?.status === 'error' || (typeof exit === 'number' && exit !== 0)
            ? 'failed'
            : 'completed'
          : state?.status === 'running'
            ? 'in_progress'
            : 'pending';
        if (format === 'legacy') {
          const content = state?.content;
          const result = done
            ? content
                ?.filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('\n')
            : undefined;
          if (!previous || done) {
            events.push({
              type: done ? 'item/completed' : 'item/started',
              turnId: active,
              item: command
                ? {
                    type: 'commandExecution',
                    id: partId,
                    command,
                    cwd: String(rawInput?.workdir ?? ''),
                    approvalStatus: null,
                    status: done ? status : 'pending',
                    ...(done
                      ? { aggregatedOutput: result || text, ...(typeof exit === 'number' ? { exitCode: exit } : {}) }
                      : {}),
                  }
                : {
                    type: 'toolCall',
                    id: partId,
                    tool: part.name ?? 'OpenCode tool',
                    status: done ? status : 'pending',
                    arguments: rawInput,
                    ...(done
                      ? { result: content, ...(state?.error ? { error: JSON.stringify(state.error) } : {}) }
                      : {}),
                  },
            });
          }
          const prefix = previous?.text ?? '';
          if (!done && command && text !== prefix) {
            const reset = !text.startsWith(prefix);
            events.push({
              type: 'item/commandExecution/outputDelta',
              turnId: active,
              itemId: partId,
              delta: reset ? text : text.slice(prefix.length),
              ...(reset ? { reset: true } : {}),
            });
          }
          nextItems.set(partId, { text, status });
          continue;
        }
        if (previous?.status === status && previous.text === text) continue;
        const tool = {
          toolCallId: partId,
          name: part.name ?? 'OpenCode tool',
          title: command ?? part.name ?? 'OpenCode tool',
          ...(command ? { kind: 'execute' } : {}),
          ...(rawInput === undefined ? {} : { rawInput }),
        };
        if (!previous && !done) {
          events.push({
            type: 'opencode/update',
            turnId: active,
            partId,
            update: { ...tool, sessionUpdate: 'tool_call', status },
          });
        }
        if (previous || done || text) {
          const content = state?.content;
          const plainText =
            done &&
            !shell &&
            state?.error === undefined &&
            content?.length &&
            content.every((part) => part.type === 'text');
          events.push({
            type: 'opencode/update',
            turnId: active,
            partId,
            update: {
              ...tool,
              sessionUpdate: previous || !done ? 'tool_call_update' : 'tool_call',
              status,
              ...(content
                ? {
                    content: content.map((part) => ({ type: 'content', content: part })),
                  }
                : {}),
              rawOutput: plainText
                ? content.map((part) => part.text ?? '').join('\n')
                : {
                    ...(shell ? { stdout: text, ...(typeof exit === 'number' ? { exitCode: exit } : {}) } : {}),
                    ...(done && content ? { content } : {}),
                    ...(done && state?.error !== undefined ? { error: state.error } : {}),
                  },
            },
          });
        }
        nextItems.set(partId, { text, status });
      }
    }
    if (closing) finish('interrupted');
    if (append && !append(events)) return null;
    turnId = active;
    activeProtocol = format;
    completed = nextCompleted;
    seenIdle = nextSeenIdle;
    items = nextItems;
    return events;
  };
}

export async function readOpenCodeObservationHistory(
  read: (cursor?: string) => Promise<{ status: number; data: unknown }>,
  anchor: string | undefined,
) {
  const rows: NativeRow[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const response = await read(cursor);
    const body = response.data as { data?: NativeRow[]; cursor?: { next?: string } } | null;
    const page = Array.isArray(response.data) ? response.data : body?.data;
    if (response.status !== 200 || !Array.isArray(page)) return null;
    rows.push(...page);
    const next = body?.cursor?.next;
    if (!next || page.some((row) => row.id === anchor)) return rows;
    if (seen.has(next)) return null;
    seen.add(next);
    cursor = next;
  } while (cursor);
  return rows;
}

async function watchShellProgress(
  url: string,
  password: string,
  sessionId: string,
  signal: AbortSignal,
  shells: Map<string, ShellSample>,
) {
  while (!signal.aborted) {
    try {
      const response = await readShellProgress(url, password, signal);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`OpenCode event stream returned HTTP ${response.status}`);
      }
      const decoded = response.body.pipeThrough(new TextDecoderStream());
      let pending = '';
      for await (const chunk of decoded) {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const event = JSON.parse(line.slice(5));
          const data = event.data;
          if (
            event.type !== 'session.tool.progress' ||
            data?.sessionID !== sessionId ||
            typeof data.assistantMessageID !== 'string' ||
            typeof data.id !== 'string' ||
            typeof data.metadata?.shellID !== 'string'
          )
            continue;
          const item = `${data.assistantMessageID}:${data.id}`;
          if (!shells.has(item)) shells.set(item, { id: data.metadata.shellID, cursor: 0, output: '' });
        }
      }
    } catch {
      // Reconnect while the holder is still owned by this observation.
    }
    await sleep(sampleIntervalMs, undefined, { signal }).catch(() => undefined);
  }
}

export function startOpenCodeObservation(file: string, source: Source) {
  if (!source.sessionId || !source.launchId || !source.holderPid) return;
  try {
    if (!openObservedSession(source.home, source.task, 'opencode', source.sessionId, `OpenCode · ${source.sessionId}`))
      return;
  } catch (error) {
    process.stderr.write(`Promptobus will retry opening the OpenCode observation: ${String(error)}\n`);
  }
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), file, source.launchId, String(source.holderPid)],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  child.on('error', (error) =>
    process.stderr.write(`Promptobus could not start OpenCode observation: ${error.message}\n`),
  );
  child.unref();
}

export async function finishOpenCodeObservation(source: Source, perform: HolderActionFence = (action) => action()) {
  if (
    !source.sessionId ||
    !source.launchId ||
    !source.url ||
    !source.password ||
    !source.holderPid ||
    !pidAlive(source.holderPid)
  )
    return;
  const observed = openObservedSession(
    source.home,
    source.task,
    'opencode',
    source.sessionId,
    `OpenCode · ${source.sessionId}`,
  );
  if (!observed) return;
  const { home, task, sessionId, launchId, url, password } = source;
  if (observed.isFinished(launchId)) return;
  await observationLock(
    observed.file,
    async () => {
      if (observed.isFinished(launchId)) return;
      const interrupted = await perform(() => interruptSession(url, password, sessionId));
      if (interrupted.status !== 200)
        throw new Error(`OpenCode interrupt returned HTTP ${interrupted.status}. The native session was retained.`);
      const journal = openObservedSession(home, task, 'opencode', sessionId, `OpenCode · ${sessionId}`);
      if (!journal || journal.file !== observed.file)
        throw new Error('The final OpenCode observation journal changed.');
      const project = openCodeObservation(journal.history(), source.cwd, journal.protocol, journal.nativeVersion);
      const deadline = Date.now() + 2 * (HOLDER_HTTP_TIMEOUT_MS + sampleIntervalMs);
      do {
        const rows = await readOpenCodeObservationHistory(
          (cursor) => readMessages(url, password, sessionId, 100, undefined, cursor),
          undefined,
        );
        if (rows && (!rows.length || rows[0]?.type === 'idle')) {
          if (project(rows, true, (events) => journal(events, launchId))) return;
        }
        await sleep(sampleIntervalMs);
      } while (Date.now() < deadline);
      throw new Error('Final OpenCode observation is pending. The native session was retained. Retry Stop.');
    },
    2 * HOLDER_HTTP_TIMEOUT_MS,
  );
}

async function capture(file: string, launchId: string, holderPid: number) {
  let project: ReturnType<typeof openCodeObservation> | undefined;
  const stop = new AbortController();
  const shells = new Map<string, ShellSample>();
  let anchor: string | undefined;
  let progress: Promise<void> | undefined;
  let observed: ReturnType<typeof openObservedSession> | undefined;
  try {
    while (pidAlive(holderPid)) {
      let source: Source;
      try {
        source = JSON.parse(readFileSync(file, 'utf8')) as Source;
      } catch {
        await sleep(sampleIntervalMs);
        continue;
      }
      if (source.launchId !== launchId || !source.sessionId || !source.url || !source.password) return;
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(source.url)) return;
      if (source.holderPid) {
        try {
          process.kill(source.holderPid, 0);
        } catch {
          return;
        }
      }
      try {
        const { url, password, sessionId } = source;
        observed ??= openObservedSession(source.home, source.task, 'opencode', sessionId, `OpenCode · ${sessionId}`);
        if (!observed || observed.isFinished(launchId)) return;
        const journal = observed;
        progress ??= watchShellProgress(url, password, sessionId, stop.signal, shells);
        const rows = await readOpenCodeObservationHistory(
          (cursor) => readMessages(url, password, sessionId, 100, undefined, cursor),
          anchor,
        );
        if (rows) {
          const running = new Set(
            rows.flatMap((row) =>
              (Array.isArray(row.content) ? row.content : [])
                .filter((part) => part.state?.status === 'running')
                .map((part) => `${row.id}:${part.id}`),
            ),
          );
          await Promise.all(
            [...shells].map(async ([item, shell]) => {
              if (!running.has(item)) return;
              try {
                const result = await readShellOutput(url, password, shell.id, shell.cursor);
                const data = (result.data as { data?: { output?: string; cursor?: number } } | null)?.data;
                if (result.status === 200 && typeof data?.output === 'string' && typeof data.cursor === 'number') {
                  shell.output += data.output;
                  shell.cursor = data.cursor;
                }
              } catch {
                // The final tool result is still read from the message history.
              }
            }),
          );
          await observationLock(
            journal.file,
            async () => {
              if (journal.isFinished(launchId)) return;
              project ??= openCodeObservation(journal.history(), source.cwd, journal.protocol, journal.nativeVersion);
              const events = project(rows, false, journal, shells);
              if (events) {
                anchor = rows[0]?.id ?? anchor;
                for (const event of events) {
                  const status = (event.update as { status?: string } | undefined)?.status;
                  if (typeof event.partId === 'string' && (status === 'completed' || status === 'failed'))
                    shells.delete(event.partId);
                }
              }
            },
            0,
          );
        }
      } catch {
        /* The same holder may be temporarily unavailable. */
      }
      await sleep(sampleIntervalMs);
    }
  } finally {
    stop.abort();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [, , file, launchId, pid] = process.argv;
  if (file && launchId && Number(pid) > 0) void capture(file, launchId, Number(pid));
}
