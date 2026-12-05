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

function intercept(t, body) {
  const script = path.join(fixture(t), 'fault.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs'; import path from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync;
    ${body}
    syncBuiltinESMExports();`,
  );
  return script;
}
test('empty uninstall resumes after its journal is durable but before pending', (t) => {
  const root = fixture(t);
  const script = intercept(
    t,
    `fs.renameSync=(a,b)=>{rename(a,b);if(path.basename(b)==='promptobus-install-owner.previous.json') process.exit(79);};`,
  );
  assert.equal(runCli(root, script, ['uninstall']).status, 79);
  assert.equal(inspect(root).snapshot.marker, null);
  const retry = runCli(root, null, ['uninstall']);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('Git install and uninstall preserve a trailing space in the root name', (t) => {
  const root = path.join(fixture(t), 'project ');
  fs.mkdirSync(root);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  fs.writeFileSync(path.join(root, 'promptobus.json'), '{}\n');
  for (const args of [['install', '--harnesses', 'claude'], ['uninstall']]) {
    const result = runCli(root, null, args);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(inspect(root).snapshot.marker, null);
});

for (const part of ['.agents', path.basename(lock)]) {
  test('standalone rechecks ' + part + ' after Git exclusion before outputs', (t) => {
    const root = fixture(t);
    assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
    const script = intercept(
      t,
      `let changed=false;const stat=fs.statSync;
      fs.renameSync=(a,b)=>{rename(a,b);if(path.basename(b)==='exclude')changed=true;};
      fs.statSync=(p,opts)=>{const s=stat(p,opts);if(changed&&opts?.bigint&&path.basename(p)===${JSON.stringify(part)})s.ino+=1n;return s;};`,
    );
    const result = runCli(root, script, ['install', '--harnesses', 'claude']);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Install directory changed/);
    assert.equal(inspect(root).snapshot.marker.state, 'pending');
    assert.deepEqual(fs.readdirSync(root).sort(), ['.agents', '.git']);
  });
}

for (const foreign of [false, true]) {
  test(
    foreign ? 'retry preserves a replaced staging file' : 'retry cleans the recorded interrupted staging file',
    (t) => {
      const root = fixture(t);
      const args = ['install', '--harnesses', 'claude'];
      const script = intercept(
        t,
        `fs.renameSync=(a,b)=>{if(path.basename(b)==='settings.json')process.exit(80);rename(a,b);};`,
      );
      assert.equal(runCli(root, script, args).status, 80);
      const dir = path.join(root, '.claude');
      const [stage] = fs.readdirSync(dir).filter((p) => p.endsWith('.tmp'));
      assert.ok(stage);
      const file = path.join(dir, stage);
      const unrelated = path.join(dir, '.promptobus-user.tmp');
      fs.writeFileSync(unrelated, 'keep');
      if (foreign) {
        fs.renameSync(file, file + '.saved');
        fs.writeFileSync(file, 'user file');
      }
      const result = runCli(root, null, args);
      assert.equal(result.status, foreign ? 1 : 0, result.stderr);
      assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
      if (foreign) {
        assert.equal(fs.readFileSync(file, 'utf8'), 'user file');
        assert.equal(inspect(root).snapshot.marker.state, 'pending');
      } else {
        assert.equal(fs.existsSync(file), false);
        assert.equal(inspect(root).snapshot.marker.state, 'active');
      }
    },
  );
}

test('partial staging write cleans its own file and leaves a retryable operation', (t) => {
  const root = fixture(t);
  const script = intercept(
    t,
    `const write=fs.writeFileSync;
    fs.writeFileSync=(f,data,...args)=>{if(typeof f==='number'){fs.writeSync(f,'partial');throw new Error('injected partial write');} return write(f,data,...args);};`,
  );
  const args = ['install', '--harnesses', 'claude'];
  const first = runCli(root, script, args);
  assert.equal(first.status, 1, first.stderr);
  assert.match(first.stderr, /injected partial write/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.claude')), []);
  assert.equal(inspect(root).snapshot.marker.state, 'pending');
  assert.equal(runCli(root, null, args).status, 0);
});

test('retry refuses an unconfirmed file created before staging identity was recorded', (t) => {
  const root = fixture(t);
  const script = intercept(
    t,
    `const open=fs.openSync;fs.openSync=(p,...args)=>{const fd=open(p,...args);if(String(p).endsWith('.tmp')&&args[0]==='wx')process.exit(81);return fd;};`,
  );
  const args = ['install', '--harnesses', 'claude'];
  assert.equal(runCli(root, script, args).status, 81);
  const dir = path.join(root, '.claude');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(dir, files[0])).size, 0);
  const retry = runCli(root, null, args);
  assert.equal(retry.status, 1, retry.stderr);
  assert.match(retry.stderr, /Staging file identity changed/);
  assert.deepEqual(fs.readdirSync(dir), files);
  assert.equal(inspect(root).snapshot.marker.state, 'pending');
});
