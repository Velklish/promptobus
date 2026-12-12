import './home.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { REGISTRY } from '../lib/drivers.js';
import { serviceHarnessContext } from '../lib/harness-home.js';
import { requireManagedNativeBinding } from '../lib/native-admission.js';
import { createMcpRequests } from '../lib/service-mcp-request.js';
import { prepareServicePaths, runtimeIdentity, servicePaths, writePrivate } from '../lib/service-state.js';
import { createTask, participantRecord, upsertParticipant } from '../lib/store.js';

export function requestWorkspace() {
  const root = realpathSync(makeSandbox('promptobus-test-service-mcp-request-'));
  writeHostConfig(root, { tools: [] });
  const host = createStandaloneHost({ cwd: root }),
    runtime = runtimeIdentity(host);
  const env = { PROMPTOBUS_SERVICE_HOME: path.join(root, 'private') };
  const paths = servicePaths(host, env),
    expectedHarness = serviceHarnessContext(host, {}, REGISTRY);
  prepareServicePaths(paths);
  const files = path.join(root, 'files'),
    sample = path.join(files, 'sample');
  mkdirSync(files);
  const tool = { id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: sample } } };
  const fixture = (options = {}, connectBus) => {
    const hooks = {},
      grant = {
        schemaVersion: 1,
        id: randomUUID(),
        token: randomUUID(),
        runtime,
        cwd: root,
        env: {},
        pollEnv: {},
        lifetime: { kind: 'reservation', expiresAt: Date.now() + 60000 },
        files: { roots: [files], canonicalFiles: [] },
        ...options,
      };
    const file = path.join(paths.clients, `${grant.id}.json`);
    writePrivate(file, grant);
    const mcp = createMcpRequests(
      {
        host,
        runtime,
        paths,
        env,
        expectedHarness,
        createHost: async () => (await hooks.host?.()) ?? host,
        requireProcessLifetime: async () => {},
        proveNativeBinding: (current) =>
          hooks.native
            ? hooks.native(current)
            : requireManagedNativeBinding(paths, current, { host, env: current.pollEnv }),
        warden: { observe: async () => hooks.observe?.() ?? { reporter: { state: 'alive' } } },
        isClosing: () => {
          hooks.final?.();
          return false;
        },
        finalizeStandaloneStartup: () => assert.fail('unexpected startup'),
      },
      connectBus,
    );
    const request = (endpoint, message, session, { method = 'POST', headers, readBody } = {}) =>
      mcp.handle({
        endpoint,
        method,
        headers: {
          authorization: `Bearer ${grant.token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(session ? { 'mcp-session-id': session } : {}),
          ...headers,
        },
        readBody: readBody ?? (() => ({ jsonrpc: '2.0', ...message })),
      });
    return { hooks, grant, file, request };
  };

  return { root, paths, runtime, fixture, sample, tool };
}
export function managedWorkspace() {
  const workspace = requestWorkspace();
  const { root, paths } = workspace;
  const task = 'managed-request-t20261101-000000',
    record = path.join(root, 'launch.json');
  const lifetime = { kind: 'managed', task, address: 'reporter', launchId: 'owned-launch', record, ref: 'owned' };
  const publish = (extra) => writePrivate(record, { home: paths.home, ...lifetime, ...extra });
  const identity = (sessionId) =>
    upsertParticipant(
      paths.home,
      task,
      participantRecord('reporter', { harness: 'codex', sessionRef: 'owned', sessionRecord: record, sessionId }),
    );
  createTask(paths.home, { id: task, title: 'request admission fixture', owner: 'owner' });
  identity('original');
  publish({});
  return { ...workspace, task, lifetime, publish, identity };
}

// An early refusal also settles the race, so a broken checkpoint cannot leave the test waiting for entry.
export async function during(start, change) {
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  const result = start(async () => {
    entered.resolve();
    await released.promise;
  });
  let timer;
  try {
    await Promise.race([
      entered.promise,
      result.then((reply) => assert.fail(`did not enter wait: ${JSON.stringify(reply)}`)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('request barrier timed out')), 5000);
      }),
    ]);
    change();
  } finally {
    clearTimeout(timer);
    released.resolve();
  }
  return result;
}
