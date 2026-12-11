import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// CodexRpc dispatch: a server-to-client request is not a reply to a pending
// client call, even when the integer ids collide. The module's first unit
// test; the app-server stub elsewhere allocates `srv-<uuid>`, so it cannot
// reach this branch. Run: npm test
import { PassThrough } from 'node:stream';

import { CodexRpc } from '../lib/codex-rpc.js';

function streams() {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  return { incoming, outgoing, rpc: CodexRpc({ stdin: outgoing, stdout: incoming }) };
}

function feed(incoming, obj) {
  incoming.write(`${JSON.stringify(obj)}\n`);
}

function linesOf(buf) {
  return String(buf)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

await test(`server approval and pending turn/start share an integer id`, async (t) => {
  const { incoming, outgoing, rpc } = streams();
  let out = '';
  outgoing.on('data', (c) => {
    out += String(c);
  });
  const handled = [];
  rpc.onServerRequest((msg) => {
    handled.push(msg);
    return { decision: 'accept' };
  });

  const pending = rpc.request('turn/start', { threadId: 't-1' }, 2_000);
  await new Promise((r) => {
    setImmediate(r);
  });
  const sent = linesOf(out);
  const clientId = sent[0]?.id;
  await t.test('the client request went out with an integer id', () => {
    assert.equal(sent.length, 1, JSON.stringify(sent));
    assert.equal(sent[0].method, 'turn/start', JSON.stringify(sent));
    assert.ok(Number.isInteger(clientId), JSON.stringify(sent));
  });

  feed(incoming, {
    jsonrpc: '2.0',
    id: clientId,
    method: 'item/commandExecution/requestApproval',
    params: { cwd: '/tmp' },
  });
  await new Promise((r) => {
    setTimeout(r, 40);
  });

  const raced = await Promise.race([
    pending.then((msg) => ({ settled: true, msg })),
    new Promise((r) => {
      setTimeout(() => r({ settled: false }), 60);
    }),
  ]);
  const replies = linesOf(out).slice(1);
  await t.test('a colliding server request runs the handler, not the pending client promise', () => {
    const context = `handled=${handled.length} settled=${raced.settled} msg=${JSON.stringify(raced.msg ?? null)}`;
    assert.equal(handled.length, 1, context);
    assert.equal(handled[0].method, 'item/commandExecution/requestApproval', context);
    assert.equal(raced.settled, false, context);
  });
  await t.test('a reply to the approval is written while turn/start stays pending', () =>
    assert.ok(
      replies.some((m) => m.id === clientId && m.result?.decision === 'accept' && !m.method),
      JSON.stringify(replies),
    ),
  );

  feed(incoming, { jsonrpc: '2.0', id: clientId, result: { turn: { id: 'turn-ok' } } });
  await t.test('the client request later resolves to its own JSON-RPC result', async () => {
    const ans = await pending;
    assert.equal(ans.result?.turn?.id, 'turn-ok', JSON.stringify(ans));
    assert.ok(!ans.method, JSON.stringify(ans));
  });
  rpc.close();
});

await test(`close reports an incomplete JSON fragment`, async (t) => {
  const incoming = new PassThrough();
  const logs = [];
  const rpc = CodexRpc(
    { stdin: new PassThrough(), stdout: incoming },
    {
      onLog: (dir, msg) => logs.push({ dir, msg }),
    },
  );
  incoming.write('{"unfinished":');
  rpc.close();
  await t.test('an unterminated final JSON-RPC fragment is retained as a broken stream', () =>
    assert.ok(
      logs.some((e) => e.dir === 'raw' && e.msg === '{"unfinished":'),
      JSON.stringify(logs),
    ),
  );
});

await test(`unsolicited JSON-RPC result reaches the orphan log`, async (t) => {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  const logs = [];
  const rpc = CodexRpc(
    { stdin: outgoing, stdout: incoming },
    {
      onLog: (dir, msg) => {
        logs.push({ dir, msg });
      },
    },
  );
  feed(incoming, { jsonrpc: '2.0', id: 999001, result: { unexpected: true } });
  await new Promise((r) => {
    setTimeout(r, 40);
  });
  await t.test('an unmatched response is logged as orphan rather than dropped in silence', () =>
    assert.ok(
      logs.some((e) => e.dir === 'orphan' && e.msg?.id === 999001),
      JSON.stringify(logs),
    ),
  );
  rpc.close();
});
