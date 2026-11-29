import assert from 'node:assert/strict';
import { mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { workspaceServiceStatus } from '../lib/service-client.js';
import { processIdentity, servicePaths } from '../lib/service-state.js';
import { startOwnedFixtureService } from './owned-service-start.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';

const [scope, temporary, fallback, namespace] = process.argv.slice(2);
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const acknowledge = async (word) => assert.equal((await input.next()).value, word);
const send = (phase, value) => console.log(JSON.stringify({ phase, ...value }));

assert.equal(process.platform, 'linux');
assert.equal(process.ppid, 1);
assert.notEqual(process.getuid(), 0);
assert.equal(readlinkSync('/proc/self/ns/pid'), namespace);
assert.match(scope, /^\/pb-contained-[a-zA-Z0-9-]+\/r-[a-z0-9_]+\/m$/);
assert.ok([path.join(scope, 's'), path.join(scope, 'l'.repeat(110))].includes(temporary));
assert.equal(fallback, path.join(scope, 'f'));
await acknowledge('allocate');

const cwd = process.cwd();
const home = path.join(cwd, '.promptobus');
mkdirSync(process.env.HOME, { mode: 0o700 });
writeFileSync(path.join(cwd, 'promptobus.json'), '{"tools":[]}\n', { flag: 'wx', mode: 0o600 });
const { directory, host, discovery } = await startOwnedFixtureService(cwd, home, async () => {
  const directory = makeServiceTestDirectory('pb-owned-service-', '', { temporary, fallback });
  send('allocated', { directory, launcher: processIdentity(process.pid) });
  await acknowledge('start');
  return { directory };
});
const env = { ...process.env, PROMPTOBUS_SERVICE_HOME: directory };
const status = await workspaceServiceStatus(host, { env });
assert.equal(status.running, true);
assert.deepEqual(status.process, discovery.process);
assert.equal(status.clients, 0);
assert.equal(status.sessions, 0);
send('ready', { discovery, status, control: servicePaths(host, env).controlSocket });
await acknowledge('never');
