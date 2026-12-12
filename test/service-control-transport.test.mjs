import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setImmediate as immediate } from 'node:timers/promises';
import { makeSandbox, makeSockDir } from './sandbox.mjs';
import { serviceControl } from '../lib/service-client.js';

test('private control reconnects after idle close without retrying an uncertain mutation', async () => {
  const root = makeSandbox('promptobus-shared-service-control-');
  const { sock } = makeSockDir('a2h-');
  const paths = { owner: path.join(root, 'owner.json'), controlSocket: sock('control') };
  writeFileSync(paths.owner, JSON.stringify({ token: randomBytes(32).toString('hex') }), { mode: 0o600 });
  const sockets = new Set();
  const operations = [];
  let firstSocket,
    connections = 0,
    mutations = 0;
  const previousKeepAlive = http.globalAgent.keepAlive;
  http.globalAgent.keepAlive = true;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const { operation } = JSON.parse(body);
      operations.push(operation);
      if (operation === 'register') {
        ++mutations;
        request.socket.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ok: true }));
    });
  });
  server.on('connection', (socket) => {
    ++connections;
    firstSocket ??= socket;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  try {
    await new Promise((resolve) => server.listen(paths.controlSocket, resolve));
    const first = await serviceControl(paths, { operation: 'status' });
    assert.equal(first.ok, true, 'private control succeeds before its owner closes an idle connection');
    await immediate();
    firstSocket.destroy();
    assert.equal((await serviceControl(paths, { operation: 'revoke' })).ok, true);
    assert.equal(connections, 2, 'revoke uses a fresh connection');
    assert.deepEqual(operations, ['status', 'revoke']);
    await assert.rejects(serviceControl(paths, { operation: 'register' }), (error) => Boolean(error.code));
    assert.equal(mutations, 1, 'never retry a mutation after loss of response');
    assert.deepEqual(operations, ['status', 'revoke', 'register']);
  } finally {
    http.globalAgent.keepAlive = previousKeepAlive;
    http.globalAgent.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
