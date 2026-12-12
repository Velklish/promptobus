import { setTimeout as sleep } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import {
  observationEvents,
  type ObservationCursors,
  type ObservationPublisher,
  type SessionFeed,
  type SessionFeedInput,
} from './session-feed.js';

type Parent = { id: string; readOnly?: boolean; archivedAt: number | null };
type Publisher = NonNullable<ObservationPublisher['experimental_publishObservedThread']>;
type NativePublisher = ReturnType<NonNullable<ObservationPublisher['experimental_openObservedNativeThread']>>;
type PartialFrame = { position: SessionFeed[number]['next']; parts: Buffer[] };

class UnsupportedFrame extends Error {
  constructor() {
    super('Unsupported observation frame');
  }
}

function decodeFrame(bytes: Buffer) {
  let frame;
  try {
    frame = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new UnsupportedFrame();
    throw error;
  }
  const events = observationEvents.safeParse(frame?.events);
  if (
    !events.success ||
    Object.keys(frame).some((key) => key !== 'events' && key !== 'stoppedLaunchId') ||
    (frame.stoppedLaunchId !== undefined && (typeof frame.stoppedLaunchId !== 'string' || !frame.stoppedLaunchId))
  )
    throw new UnsupportedFrame();
  return events.data;
}

export function publishFeedEntry(
  publish: Publisher,
  parentThreadId: string,
  entry: SessionFeed[number],
  cursors: ObservationCursors,
  partials: Map<string, PartialFrame>,
  parkAtNativeBoundary?: (sourceKey: string) => void,
  maxNativeVersion: 0 | 1 = 0,
) {
  const { sourceKey, nativeSessionId, title, driver } = entry;
  const source = {
    parentThreadId,
    sourceKey,
    nativeSessionId,
    title,
    providerId: driver === 'opencode' ? 'acp-opencode' : 'codex',
  };
  const previous = cursors[sourceKey];
  let cursor = previous ?? { frame: 0, count: 0 };
  if (!previous && !entry.chunks.length) {
    publish({ ...source, after: 0, events: [] });
    cursors[sourceKey] = cursor;
  }
  let parts = partials.get(sourceKey)?.parts ?? [];
  partials.delete(sourceKey);
  for (const chunk of entry.chunks) {
    parts.push(Buffer.from(chunk.data, 'base64'));
    if (!chunk.complete) {
      partials.set(sourceKey, { position: entry.next, parts });
      break;
    }
    const events = decodeFrame(Buffer.concat(parts));
    if (!cursors[sourceKey]) {
      publish({ ...source, after: 0, events: [] });
      cursors[sourceKey] = cursor;
    }
    const boundary = parkAtNativeBoundary
      ? events.findIndex((event) =>
          maxNativeVersion === 0
            ? /^(codex|opencode)\//.test(event.type)
            : event.type === 'codex/turn/response' ||
              (event.type === 'opencode/turn/completed' && typeof event.idleId === 'string'),
        )
      : -1;
    const end = boundary === -1 ? events.length : boundary;
    for (let i = 0; i < end; i += 128) {
      publish({ ...source, after: cursor.count + i, events: events.slice(i, Math.min(end, i + 128)) });
    }
    if (boundary !== -1) {
      // The durable feed cursor still points to this frame. A native subscriber
      // can replay it in full, including a prefix previously accepted by BB.
      parkAtNativeBoundary?.(sourceKey);
      break;
    }
    cursor = cursors[sourceKey] = { frame: cursor.frame + 1, count: cursor.count + events.length };
    parts = [];
  }
  return cursors[sourceKey] !== previous;
}

export function registerSessionFeed(
  bb: BbPluginApi,
  read: (hostId: string, input: SessionFeedInput) => Promise<SessionFeed>,
) {
  const api = bb as BbPluginApi & ObservationPublisher;
  const publishLegacy = api.experimental_publishObservedThread?.bind(api);
  const openNative = api.experimental_openObservedNativeThread?.bind(api);
  if (!publishLegacy && !openNative) return;
  const maxNativeVersion = !openNative ? 0 : api.experimental_observedNativeProtocolVersion === 2 ? 2 : 1;
  const pending = new Map<string, number>();
  const watched = new Map<
    string,
    {
      before: number;
      hostId: string;
      storageRootPath: string;
      cursors: ObservationCursors;
      partials: Map<string, PartialFrame>;
      publishers: Map<string, NativePublisher>;
      parked: Set<string>;
    }
  >();
  const enqueue = ({ id, readOnly, archivedAt }: Parent) => {
    if (!readOnly && archivedAt === null && !watched.has(id)) pending.set(id, 0);
  };
  bb.events.on('thread.created', ({ thread }) => enqueue(thread));
  bb.events.on('thread.active', ({ thread }) => enqueue(thread));
  bb.events.on('thread.idle', ({ thread }) => enqueue(thread));
  bb.events.on('thread.unarchived', ({ thread }) => enqueue(thread));
  const forget = ({ thread }: { thread: Parent }) => {
    pending.delete(thread.id);
    watched.delete(thread.id);
  };
  bb.events.on('thread.archived', forget);
  bb.events.on('thread.deleted', forget);
  bb.background.service('native-session-threads', {
    async start(signal) {
      let offset = 0;
      let discover = true;
      while (!signal.aborted) {
        if (discover) {
          try {
            const page = await bb.sdk.threads.list({ offset, limit: 25, includeHidden: true, signal });
            page.forEach(enqueue);
            offset += page.length;
            discover = page.length === 25;
          } catch (error) {
            if (!signal.aborted) bb.log.warn(`Could not discover native observation parents: ${String(error)}`);
          }
        }
        const due = [...pending].filter(([, retryAt]) => retryAt <= Date.now()).slice(0, 8);
        for (const [id] of due) {
          try {
            const location = await bb.sdk.threads.storageLocation({ threadId: id, signal });
            const cursors = openNative
              ? {}
              : ((await bb.storage.kv.get<ObservationCursors>(`observation-frames:${id}`)) ?? {});
            if (!pending.delete(id)) continue;
            watched.set(id, {
              ...location,
              cursors,
              partials: new Map(),
              publishers: new Map(),
              parked: new Set(),
              before: Date.now() - 15000,
            });
          } catch {
            if (pending.has(id)) pending.set(id, Date.now() + 15000);
          }
        }
        for (const [parentThreadId, state] of watched) {
          if (signal.aborted || state.before > Date.now()) continue;
          try {
            const positions = Object.fromEntries([
              ...Object.entries(state.cursors).map(
                ([source, cursor]) => [source, { frame: cursor.frame, offset: 0 }] as const,
              ),
              ...Array.from(state.partials, ([source, partial]) => [source, partial.position] as const),
            ]);
            const feed = await read(state.hostId, {
              storageRootPath: state.storageRootPath,
              positions,
              ...(state.parked.size ? { parked: [...state.parked] } : {}),
            });
            let failed = false;
            for (const entry of feed) {
              if (signal.aborted || !watched.has(parentThreadId)) break;
              try {
                const publish: Publisher = openNative
                  ? ({ after, events, ...source }) => {
                      let publisher = state.publishers.get(source.sourceKey);
                      if (!publisher) {
                        publisher = openNative(source);
                        state.publishers.set(source.sourceKey, publisher);
                      }
                      return publisher({ after, events });
                    }
                  : publishLegacy!;
                const published =
                  maxNativeVersion === 2
                    ? publishFeedEntry(publish, parentThreadId, entry, state.cursors, state.partials)
                    : publishFeedEntry(
                        publish,
                        parentThreadId,
                        entry,
                        state.cursors,
                        state.partials,
                        (sourceKey) => {
                          state.parked.add(sourceKey);
                          bb.log.warn(`Native session ${sourceKey} is paused at a record format this BB cannot read.`);
                        },
                        maxNativeVersion,
                      );
                if (published && !openNative)
                  await bb.storage.kv.set(`observation-frames:${parentThreadId}`, state.cursors);
              } catch (error) {
                if (error instanceof UnsupportedFrame) {
                  state.parked.add(entry.sourceKey);
                  bb.log.warn(`Native session ${entry.sourceKey} is paused at an unsupported observation frame.`);
                  continue;
                }
                failed = true;
                if (openNative) {
                  delete state.cursors[entry.sourceKey];
                  state.partials.delete(entry.sourceKey);
                  state.publishers.delete(entry.sourceKey);
                }
                if (!signal.aborted)
                  bb.log.warn(`Could not publish native session ${entry.sourceKey}: ${String(error)}`);
              }
            }
            state.before =
              Date.now() + (failed ? 5000 : feed.length ? 0 : Object.keys(state.cursors).length ? 750 : 15000);
          } catch (error) {
            state.before = Date.now() + 5000;
            if (!signal.aborted)
              bb.log.warn(`Could not publish native session history for ${parentThreadId}: ${String(error)}`);
          }
        }
        await sleep(500, undefined, { signal }).catch(() => undefined);
      }
    },
  });
}
