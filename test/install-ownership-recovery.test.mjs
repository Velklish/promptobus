import './home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectInstallRootOwnership as inspect, withInstallRootOwnership as transact } from 'promptobus/integration';

const integration = import.meta.resolve('promptobus/integration');
const cli = fileURLToPath(new URL('../bin/promptobus.js', integration));
const marker = '.agents/promptobus-install-owner.json';
const lock = '.agents/promptobus-install-owner.lock';
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'install-recovery-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const req = (root, mode = 'write') => ({
  root,
  mode,
  owner: 'standalone',
  operationId: 'transfer',
  ...(mode === 'handoff' ? { to: 'workspace' } : {}),
});
const commit = () => ({ status: 'prepared', apply: () => ({ status: 'committed', value: 'verified' }) });
function interruptHandoff(root, workspaceSigns) {
  const code = `import fs from 'node:fs'; import {withInstallRootOwnership as run} from ${JSON.stringify(integration)};
    await run(JSON.parse(process.argv[1]),()=>({status:'prepared',apply:()=>{
      if(process.argv[2]==='yes') fs.writeFileSync('.agents/installed.json','{}');
      process.exit(76);
    }}));`;
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', code, JSON.stringify(req(root, 'handoff')), workspaceSigns ? 'yes' : 'no'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(child.status, 76, child.stderr);
}
test('original standalone recovers handoff after workspace signs appear', async (t) => {
  const root = fixture(t);
  await transact(req(root), commit);
  interruptHandoff(root, true);
  assert.equal(inspect(root).snapshot.marker.state, 'handoff');
  for (const wrong of [
    { ...req(root, 'recover'), operationId: 'another' },
    { ...req(root, 'recover'), owner: 'workspace' },
  ]) {
    assert.equal((await transact(wrong, commit)).code, 'operation-conflict');
  }
  assert.equal((await transact(req(root), commit)).status, 'refused');
  const recovered = await transact(req(root, 'recover'), commit);
  assert.equal(recovered.status, 'committed', JSON.stringify(recovered));
  assert.equal(inspect(root).snapshot.marker.owner, 'workspace');
});
test('restarted rollback restores original bytes and mode of the active marker', async (t) => {
  const root = fixture(t);
  await transact(req(root), commit);
  const file = path.join(root, marker);
  const original = Buffer.from(' ' + JSON.stringify(inspect(root).snapshot.marker) + ' \n');
  fs.writeFileSync(file, original);
  fs.chmodSync(file, 0o640);
  interruptHandoff(root, false);
  fs.chmodSync(file, 0o600);
  const rolled = await transact(req(root, 'recover'), () => ({
    status: 'prepared',
    apply: () => ({ status: 'rolled-back', restore: 'active', reason: 'layout restored' }),
  }));
  assert.equal(rolled.status, 'rolled-back');
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});
test('lock acquisition addresses the verified physical parent on its first mkdir', async (t) => {
  const root = fixture(t);
  const parent = path.join(root, '.agents');
  fs.mkdirSync(parent);
  const identity = fs.statSync(parent, { bigint: true });
  const mkdir = t.mock.method(fs, 'mkdirSync', fs.mkdirSync);
  syncBuiltinESMExports();
  try {
    assert.equal((await transact(req(root), commit)).status, 'committed');
    const first = mkdir.mock.calls.map((c) => c.arguments[0]).find((f) => path.basename(f) === path.basename(lock));
    assert.ok(first);
    const bound = path.dirname(first);
    assert.notEqual(bound, parent, 'lock creation must address a pinned directory');
    if (process.platform === 'darwin') assert.equal(bound, `/.vol/${identity.dev}/${identity.ino}`);
    else assert.match(bound, /^\/proc\/self\/fd\/\d+$/);
  } finally {
    mkdir.mock.restore();
    syncBuiltinESMExports();
  }
});
test('a lock cleanup failure preserves the committed outcome and marker', async (t) => {
  const root = fixture(t);
  const remove = fs.rmSync;
  const fault = t.mock.method(fs, 'rmSync', (file, opts) => {
    if (path.basename(file) === path.basename(lock)) throw new Error('injected lock cleanup error');
    return remove(file, opts);
  });
  syncBuiltinESMExports();
  try {
    const result = await transact(req(root), commit);
    assert.deepEqual(inspect(root).snapshot.marker.state, 'active');
    assert.deepEqual(result, { status: 'committed', value: 'verified' });
    assert.ok(fs.existsSync(path.join(root, lock)));
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});
function runCli(root, preload, args) {
  return spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}
test('standalone stages a native file in its own destination directory', (t) => {
  const root = fixture(t),
    home = fixture(t);
  const preload = path.join(home, 'device.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';import path from 'node:path';import {syncBuiltinESMExports} from 'node:module';
    const rename=fs.renameSync;
    fs.renameSync=(a,b)=>{
      if(b.endsWith(path.join('.claude','settings.json'))&&path.dirname(a)!==path.dirname(b)) throw Object.assign(new Error('cross-device rename'),{code:'EXDEV'});
      return rename(a,b);
    };syncBuiltinESMExports();`,
  );
  const result = runCli(root, preload, ['install', '--harnesses', 'claude']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(root, '.claude/settings.json')));
  assert.equal(inspect(root).snapshot.marker.state, 'active');
});
test('a pending empty uninstall recovers to the original empty directory', (t) => {
  const root = fixture(t),
    home = fixture(t);
  const preload = path.join(home, 'interrupted.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';import path from 'node:path';import {syncBuiltinESMExports} from 'node:module';
    const rename=fs.renameSync;
    fs.renameSync=(a,b)=>{rename(a,b);if(path.basename(b)==='promptobus-install-owner.json'&&JSON.parse(fs.readFileSync(b)).state==='pending') process.exit(78);};
    syncBuiltinESMExports();`,
  );
  assert.equal(runCli(root, preload, ['uninstall']).status, 78);
  assert.equal(inspect(root).snapshot.marker.state, 'pending');
  const result = runCli(root, null, ['uninstall']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('unavailable physical directory addressing refuses before creating metadata', async (t) => {
  const root = fixture(t);
  const stat = fs.statSync;
  const fault = t.mock.method(fs, 'statSync', (file, opts) => {
    if (String(file).startsWith('/.vol/') || String(file).startsWith('/proc/self/fd/'))
      throw new Error('fixture has no directory anchor');
    return stat(file, opts);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(inspect(root).status, 'inspected');
    assert.equal((await transact(req(root), commit)).code, 'unsafe-root');
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a changed parent identity after queueing refuses before the first lock write', async (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, '.agents'));
  let changed = false;
  const stat = fs.statSync,
    mkdir = fs.mkdirSync;
  const metadata = t.mock.method(fs, 'statSync', (file, opts) => {
    const entry = stat(file, opts);
    if (changed && opts?.bigint && path.basename(file) === '.agents') entry.ino += 1n;
    return entry;
  });
  const calls = t.mock.method(fs, 'mkdirSync', mkdir);
  syncBuiltinESMExports();
  try {
    const result = transact(req(root), commit);
    changed = true;
    assert.equal((await result).code, 'unsafe-root');
    assert.equal(calls.mock.calls.filter((c) => path.basename(c.arguments[0]) === path.basename(lock)).length, 0);
    assert.deepEqual(fs.readdirSync(path.join(root, '.agents')), []);
  } finally {
    metadata.mock.restore();
    calls.mock.restore();
    syncBuiltinESMExports();
  }
});
