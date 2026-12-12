import './home.mjs';
import { realpathSync, rmSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { ensureWorkspaceService, stopWorkspaceService, workspaceServiceStatus } from '../lib/service-client.js';
import { runtimeIdentity, sameProcess } from '../lib/service-state.js';

test(
  'default Host starts and reuses a single physical owner with the installed runtime',
  {
    skip:
      !['darwin', 'linux'].includes(process.platform) &&
      'Process birth observation is not implemented on this platform',
  },
  async (t) => {
    const root = realpathSync(makeSandbox('promptobus-default-owner-'));
    const privateHome = makeServiceTestDirectory('pb-default-');
    writeHostConfig(root, { tools: [] });
    const host = createStandaloneHost({ cwd: root });
    const options = { env: { ...process.env, PROMPTOBUS_SERVICE_HOME: privateHome, PROMPTOBUS_WARDEN: 'off' } };
    let discovery;
    t.after(() => rmSync(privateHome, { recursive: true, force: true }));
    try {
      discovery = await ensureWorkspaceService(host, options);
      const status = await workspaceServiceStatus(host, options);
      assert.ok(status.running);
      assert.equal(status.runtime, runtimeIdentity(host));
      assert.equal(status.process.pid, discovery.process.pid);
      assert.deepEqual((await ensureWorkspaceService(host, options)).process, discovery.process);
    } finally {
      await stopWorkspaceService(host, options);
      if (discovery) assert.equal(sameProcess(discovery.process), false, 'physical exit before fixture cleanup');
      else await t.test('physical exit', { skip: 'No owner reached startup readiness' }, () => {});
    }
  },
);
