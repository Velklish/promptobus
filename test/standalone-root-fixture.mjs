import './home.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
export const selectedRuntime = process.argv[2]
  ? pathToFileURL(path.resolve(process.argv[2]) + '/')
  : new URL('../', import.meta.url);
const { createStandaloneHost } = await import(new URL('dist/host-index.js', selectedRuntime));
const { runWorkspaceService } = await import(new URL('lib/service.js', selectedRuntime));
const { serviceControl } = await import(new URL('lib/service-client.js', selectedRuntime));
const { readDiscovery, runtimeIdentity, servicePaths } = await import(new URL('lib/service-state.js', selectedRuntime));
const { copyNodeExecutable, makeSandbox, writeHostConfig } = await import(new URL('test/sandbox.mjs', selectedRuntime));

export const root = realpathSync(makeSandbox('promptobus-standalone-root-'));
const runnerExecutable = statSync(process.execPath);
process.stdout.write(
  `  · fixture runner executable: ${JSON.stringify({ isFile: runnerExecutable.isFile(), mode: (runnerExecutable.mode & 0o777).toString(8) })}\n`,
);
export const nativeExecutable = path.join(root, 'native-node');
copyNodeExecutable(nativeExecutable);
export const base = makeServiceTestDirectory('pb-root-');
export const bin = fileURLToPath(new URL('bin/promptobus.js', selectedRuntime));
export const wrapper = fileURLToPath(new URL('bin/promptobus-root', selectedRuntime));
export const version = JSON.parse(readFileSync(new URL('package.json', selectedRuntime))).version;
export const env = {
  ...process.env,
  PROMPTOBUS_HOME: path.join(root, '.promptobus'),
  PROMPTOBUS_SERVICE_HOME: base,
  PROMPTOBUS_WARDEN: 'off',
  PROMPTOBUS_SERVICE_IDLE_MS: '60000',
};
for (const key of Object.keys(env))
  if (/^(BB_|PROMPTOBUS_(CLIENT_|ROOT_|OWNER_ENV_FILE$|ROLE$|TASK$|.*_SESSION$))/.test(key)) delete env[key];
writeHostConfig(root, { tools: [] });
export const nativeStore = path.join(root, 'native');
mkdirSync(nativeStore);
export const host = createStandaloneHost({ cwd: root, binPath: bin, version });
export const paths = servicePaths(host, env);
export const runtime = runtimeIdentity(host);
const children = new Set();
export const startFixture = (file, args, extra = {}, input, cwd = root) => {
  const child = spawn(file, args, {
    cwd,
    env: { ...env, ...extra },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (input !== undefined) child.stdin.end(input);
  children.add(child);
  let out = '',
    err = '';
  child.stdout.on('data', (bytes) => {
    out += bytes;
  });
  child.stderr.on('data', (bytes) => {
    err += bytes;
  });
  const closed = new Promise((resolve) =>
    child.once('close', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, pid: child.pid, out, err });
    }),
  );
  return { child, closed };
};
export const run = (...args) => startFixture(...args).closed;
export const parseFixture = (file, shell = false) => {
  const result = spawnSync(shell ? '/bin/sh' : process.execPath, [shell ? '-n' : '--check', file], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${path.basename(file)}: ${result.stderr}`);
};

export const busRpc = `let session,sequence=0;
async function rpc(method,params={},notification=false){
 const response=await fetch(discovery.url+'mcp/bus',{method:'POST',headers:{authorization:'Bearer '+grant.token,
 accept:'application/json, text/event-stream','content-type':'application/json',...(session?{'mcp-session-id':session,'mcp-protocol-version':'2025-06-18'}:{})},
 body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id:++sequence}),method,params})});
 return {status:response.status,session:response.headers.get('mcp-session-id'),body:await response.text()};
}`;

export async function withStandaloneOwner(exercise) {
  let ownerError;
  const factories = [];
  const running = runWorkspaceService({
    host,
    env,
    createHost: async (context) => {
      factories.push(context);
      if (existsSync(path.join(root, 'hold-factory'))) {
        writeFileSync(path.join(root, 'factory-entered'), 'entered');
        while (!existsSync(path.join(root, 'release-factory'))) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return createStandaloneHost({ cwd: context.cwd, binPath: bin, version });
    },
  }).catch((error) => {
    ownerError = error;
  });
  try {
    const deadline = Date.now() + 5000;
    while (!readDiscovery(paths) && !ownerError && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (ownerError) throw ownerError;
    if (!readDiscovery(paths)) throw new Error('Owned standalone fixture service did not start');
    await exercise(factories, children, () => ownerError);
  } finally {
    await Promise.all(
      [...children].map(
        (child) =>
          new Promise((resolve) => {
            child.once('close', resolve);
            child.kill('SIGTERM');
          }),
      ),
    );
    if (!ownerError) {
      for (const name of existsSync(paths.clients) ? readdirSync(paths.clients) : []) {
        if (/^[a-f0-9-]{36}\.json$/.test(name))
          await serviceControl(paths, { operation: 'revoke', clientId: name.slice(0, -5), runtime });
      }
      if (readDiscovery(paths)) await serviceControl(paths, { operation: 'stop', runtime });
    }
    await running;
    rmSync(base, { recursive: true, force: true });
  }
  return ownerError;
}
