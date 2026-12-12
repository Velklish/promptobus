import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  observationChunkBytes,
  observationDirectory,
  type ObservationCursors,
  type SessionFeedInput,
} from '../session-feed.js';
import { readSessionFeed } from '../session-feed-host.js';
import { publishFeedEntry, registerSessionFeed } from '../session-feed-server.js';

function fixture(t: TestContext) {
  const storage = mkdtempSync(path.join(tmpdir(), 'bb-session-feed-'));
  t.after(() => rmSync(storage, { recursive: true, force: true }));
  const source = (key: string) => {
    const sourceKey = key.repeat(64);
    const folder = path.join(storage, observationDirectory, sourceKey);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, 'source.json'),
      JSON.stringify({
        version: 1,
        sourceKey,
        nativeSessionId: 'native',
        driver: 'codex',
        title: 'Codex',
      }),
    );
    return { sourceKey, folder };
  };
  const read = (positions: SessionFeedInput['positions'] = {}, parked?: string[]) =>
    readSessionFeed({ storageRootPath: storage, positions, parked });
  return { source, read };
}

const started = { type: 'turn/started', turnId: 'one' };
const ended = { type: 'turn/completed', turnId: 'one', status: 'completed' };

test('temporary journal writes and malformed sources do not prevent delivery of complete sibling frames', (t) => {
  const { read, source } = fixture(t);
  const bad = source('1');
  const good = source('2');
  writeFileSync(path.join(bad.folder, 'source.json'), '{"incomplete":');
  writeFileSync(path.join(good.folder, '.tmp-0.json-123'), '[{"type":');
  writeFileSync(path.join(good.folder, '0.json'), JSON.stringify({ events: [started] }));
  const [entry] = read();
  assert.ok(entry);
  assert.equal(entry.sourceKey, good.sourceKey);
  assert.deepEqual(entry.next, { frame: 1, offset: 0 });
  assert.deepEqual(
    entry.chunks.map((part) => JSON.parse(Buffer.from(part.data, 'base64').toString('utf8'))),
    [{ events: [started] }],
  );
  assert.deepEqual(read({ [good.sourceKey]: entry.next }), []);
});

test('a record over the host RPC limit is split across responses and reconstructed exactly', (t) => {
  const { read, source } = fixture(t);
  const { sourceKey, folder } = source('2');
  const completed = {
    type: 'codex/notification',
    method: 'item/completed',
    params: {
      turnId: 'one',
      item: { type: 'commandExecution', id: 'command', aggregatedOutput: '内容'.repeat(1_600_000) },
    },
  };
  writeFileSync(path.join(folder, '0.json'), JSON.stringify({ events: [started] }));
  writeFileSync(path.join(folder, '1.json'), JSON.stringify({ events: [completed, ended], stoppedLaunchId: 'native' }));
  const cursors: ObservationCursors = {};
  const partials = new Map();
  const events: unknown[] = [];
  const publish: Parameters<typeof publishFeedEntry>[0] = (batch) => {
    assert.equal(batch.after, events.length);
    events.push(...batch.events);
    return { threadId: 'thr_child', cursor: events.length };
  };
  let position = { frame: 0, offset: 0 };
  let replies = 0;
  while (position.frame < 2) {
    assert.ok(++replies < 30);
    const result = read({ [sourceKey]: position });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < observationChunkBytes * 2);
    const [entry] = result;
    assert.ok(entry);
    publishFeedEntry(publish, 'thr_parent', entry, cursors, partials);
    position = entry.next;
  }
  assert.ok(replies > 1);
  assert.deepEqual(events, [started, completed, ended]);
  assert.deepEqual(cursors[sourceKey], { frame: 2, count: 3 });
  assert.equal(partials.size, 0);
});

test('a legacy subscriber parks mixed frames at the first native record without skipping the frame', (t) => {
  const { read, source } = fixture(t);
  const { sourceKey, folder } = source('1');
  const sibling = source('2');
  const native = { type: 'codex/notification', method: 'turn/started', params: {} };
  writeFileSync(path.join(folder, '0.json'), JSON.stringify({ events: [started] }));
  writeFileSync(path.join(folder, '1.json'), JSON.stringify({ events: [ended, native, started] }));
  writeFileSync(path.join(sibling.folder, '0.json'), JSON.stringify({ events: [started] }));
  const cursors: ObservationCursors = {};
  const parked: string[] = [];
  const delivered: unknown[] = [];
  const publish: Parameters<typeof publishFeedEntry>[0] = ({ events }) => {
    delivered.push(...events);
    return { threadId: 'thr_child', cursor: delivered.length };
  };
  publishFeedEntry(publish, 'thr_parent', read()[0]!, cursors, new Map(), (key) => parked.push(key));
  assert.deepEqual(delivered, [started, ended]);
  assert.deepEqual(cursors[sourceKey], { frame: 1, count: 1 });
  assert.deepEqual(parked, [sourceKey]);
  assert.deepEqual(
    read({}, parked).map((entry) => entry.sourceKey),
    [sibling.sourceKey],
  );
  delivered.length = 0;
  publishFeedEntry(publish, 'thr_parent', read()[0]!, {}, new Map());
  assert.deepEqual(delivered, [started, ended, native, started]);
});

test('a v1 native subscriber forwards the native prefix and parks before v2 replies and idle IDs', (t) => {
  const { read, source } = fixture(t);
  const first = { type: 'codex/notification', method: 'turn/started', params: {} };
  const boundaries = [
    { type: 'codex/turn/response', turn: { id: 'one', status: 'inProgress' } },
    { type: 'opencode/turn/completed', turnId: 'one', status: 'completed', idleId: 'idle' },
  ];
  for (const [index, boundary] of boundaries.entries()) {
    const { sourceKey, folder } = source(String(index + 1));
    writeFileSync(path.join(folder, '0.json'), JSON.stringify({ events: [first, boundary] }));
    const parked: string[] = [];
    const delivered: unknown[] = [];
    const cursors: ObservationCursors = {};
    const entry = read().find((item) => item.sourceKey === sourceKey)!;
    publishFeedEntry(
      ({ events }) => {
        delivered.push(...events);
        return { threadId: 'thr_child', cursor: delivered.length };
      },
      'thr_parent',
      entry,
      cursors,
      new Map(),
      (key) => parked.push(key),
      1,
    );
    assert.deepEqual(delivered, [first]);
    assert.deepEqual(cursors[sourceKey], { frame: 0, count: 0 });
    assert.deepEqual(parked, [sourceKey]);
  }
});

test('a bare array cannot create or advance an observed thread', (t) => {
  const { read, source } = fixture(t);
  const { folder } = source('a');
  writeFileSync(path.join(folder, '0.json'), JSON.stringify([started]));
  const cursors = {};
  assert.throws(
    () => publishFeedEntry(() => assert.fail('unexpected publish'), 'thr_parent', read()[0]!, cursors, new Map()),
    /Unsupported observation frame/,
  );
  assert.deepEqual(cursors, {});
});

test('native feed parks eight unsupported histories and retries the next publisher', async (t) => {
  const { source, read } = fixture(t);
  const keys = Array.from('123456789', (key) => {
    const { folder, sourceKey } = source(key);
    writeFileSync(path.join(folder, '0.json'), JSON.stringify({ events: [started] }));
    if (key !== '9') writeFileSync(path.join(folder, '1.json'), JSON.stringify([ended]));
    return sourceKey;
  });
  const control = new AbortController();
  const batches: string[] = [];
  const pages: string[][] = [];
  let start!: (signal: AbortSignal) => Promise<void>;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let retry = true;
  const api = {
    events: { on() {} },
    background: {
      service(_name: string, service: { start: typeof start }) {
        start = service.start;
      },
    },
    sdk: {
      threads: {
        list: async () => [{ id: 'thr_parent', archivedAt: null }],
        storageLocation: async () => ({ hostId: 'test' }),
      },
    },
    log: { warn() {} },
    experimental_observedNativeProtocolVersion: 2,
    experimental_openObservedNativeThread:
      ({ sourceKey }: { sourceKey: string }) =>
      ({ events }: { events: unknown[] }) => {
        if (!events.length) return;
        if (sourceKey === keys[8] && retry) {
          retry = false;
          throw new Error('transient publisher failure');
        }
        batches.push(sourceKey);
        if (sourceKey === keys[8]) control.abort();
      },
  };
  registerSessionFeed(api as unknown as Parameters<typeof registerSessionFeed>[0], async (_host, input) => {
    const page = read(input.positions, input.parked);
    pages.push(page.map((entry) => entry.sourceKey));
    if (pages.length > 3) control.abort();
    setImmediate(() => {
      now += 6000;
    });
    return page;
  });
  await start(control.signal);
  assert.deepEqual(pages, [keys.slice(0, 8), keys.slice(8), keys.slice(8)]);
  assert.deepEqual(batches, keys);
});
