import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox } from './sandbox.mjs';
import * as store from '../lib/store.js';
import {
  PERMISSION_POLL_MS,
  coveredExternalDirectory,
  declaredRoots,
  opencodeDriver,
  pendingPermissionNote,
  prepare,
  remainingPermissionAsks,
  resourceInRoots,
  viewOf,
} from '../lib/driver-opencode.js';
import {
  HOLDER_HTTP_TIMEOUT_MS,
  HOLDER_REQUEST_SOURCE,
  holderRequestSync,
  parsePermissionList,
  reapHolder,
} from '../lib/opencode-session.js';
import { processIdentity, processState } from '../lib/service-state.js';
import { WARDEN_BEAT_SEC } from '../dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SB = makeSandbox('promptobus-driver-opencode-');
const home = path.join(SB, 'bus');
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'registry');
const task = 'permission-t20261028-060000';
store.createTask(home, { id: task, title: 'permission fixture' });
const outside = path.join(SB, 'outside');
const sibling = path.resolve(SB, '..', 'opencode-permission-sibling');

await test('declared roots are the absolute session directory and addDirs', () =>
  assert.equal(
    declaredRoots(SB, [outside, 'relative', outside]).join('|'),
    `${path.resolve(SB)}|${path.resolve(outside)}`,
    declaredRoots(SB, [outside, 'relative']).join('|'),
  ));

await test('a filesystem root covers no other directory', () => {
  const context = declaredRoots('/', ['/']).join('|');
  assert.equal(resourceInRoots('/etc/*', ['/']), false, context);
  assert.equal(declaredRoots('/', ['/']).length, 0, context);
  assert.equal(declaredRoots(SB, ['/']).join('|'), path.resolve(SB), context);
});

await test('a directory pattern is inside its root and a neighbouring prefix is not', () => {
  assert.equal(resourceInRoots(`${SB}/*`, [SB]), true, 'root match');
  assert.equal(resourceInRoots(`${path.join(SB, 'nested')}/**`, [SB]), true, 'root match');
  assert.equal(resourceInRoots(`${SB}-extra/*`, [SB]), false, 'root match');
  assert.equal(resourceInRoots('*', [SB]), false, 'root match');
  assert.equal(resourceInRoots(`${path.dirname(SB)}/*`, [SB]), false, 'root match');
});

await test('an external_directory resource inside a declared root is covered', () => {
  assert.equal(
    coveredExternalDirectory({ action: 'external_directory', resource: `${outside}/*` }, [SB, outside]),
    true,
    'coverage',
  );
  assert.equal(
    coveredExternalDirectory(
      {
        action: 'external_directory',
        resource: `${outside}/*`,
        resources: [`${sibling}/*`],
      },
      [outside],
    ),
    false,
    'coverage',
  );
  assert.equal(coveredExternalDirectory({ action: 'bash', resource: `${outside}/*` }, [outside]), false, 'coverage');
  assert.equal(coveredExternalDirectory({ action: 'external_directory' }, [outside]), false, 'coverage');
});

const busy = [{ id: 'ses_x', time: {} }];
const ask = { id: 'per_outside', action: 'external_directory', resource: `${outside}/*` };
const pending = viewOf({ sessionId: 'ses_x' }, busy, [ask]);
await test('a pending ask is not reported as a running turn', () => {
  assert.equal(pending.busy, true, pending.note);
  assert.equal(pending.stall, null, pending.note);
  assert.ok(pending.note.startsWith('permission ask pending:'), pending.note);
  assert.ok(pending.note.includes('external_directory'), pending.note);
  assert.ok(pending.note.includes(`${outside}/*`), pending.note);
  assert.notEqual(pending.note, 'turn running', pending.note);
});
await test('a busy session with no ask is still a running turn', () => {
  assert.equal(viewOf({ sessionId: 'ses_x' }, busy).note, 'turn running', 'model call');
  assert.equal(viewOf({ sessionId: 'ses_x' }, busy, []).note, 'turn running', 'model call');
  assert.equal(viewOf({ sessionId: 'ses_x' }, [{ id: 'ses_x', time: { idle: 1 } }]).note, 'idle', 'model call');
});
await test('an unreadable permission list is not a running turn', () =>
  assert.equal(
    viewOf({ sessionId: 'ses_x' }, busy, null).note,
    'permission list unreadable',
    viewOf({ sessionId: 'ses_x' }, busy, null).note,
  ));
await test('a message list is not a permission list', () => {
  assert.equal(parsePermissionList([{ type: 'idle', outcome: 'succeeded' }]), null, 'parse');
  assert.equal(parsePermissionList({ data: [] })?.length, 0, 'parse');
  assert.ok(pendingPermissionNote([ask]).includes('external_directory'), 'parse');
});

await test('the OpenCode reference names the permission poll and drops the unanswered stall', () => {
  const drivers = readFileSync(path.join(ROOT, 'docs', 'reference', '05-drivers.md'), 'utf8');
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const changelog = readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.ok(drivers.includes(`for ${PERMISSION_POLL_MS / 1000} seconds`), 'docs');
  assert.ok(drivers.includes('permission ask pending'), 'docs');
  assert.ok(drivers.includes('promptobus-opencode-permission.test.mjs'), 'docs');
  assert.ok(drivers.includes('filesystem root'), 'docs');
  assert.ok(drivers.includes(`WARDEN_BEAT_SEC`), 'docs');
  assert.ok(drivers.includes(`${WARDEN_BEAT_SEC} seconds`), 'docs');
  assert.ok(!drivers.includes('once a second'), 'docs');
  assert.ok(!drivers.includes('with nobody to answer it'), 'docs');
  assert.ok(readme.includes('permission ask pending'), 'docs');
  assert.ok(readme.includes('filesystem root'), 'docs');
  assert.ok(changelog.includes('permission ask pending'), 'docs');
  assert.ok(changelog.includes('filesystem root'), 'docs');
});

for (const [name, cwd, roots, denyTools] of [
  ['session and additional roots', SB, [SB, outside]],
  ['filesystem root excluded', '/', [outside]],
  ['directory grants alongside a tool denial', SB, [SB, outside], ['edit']],
]) {
  await test('OpenCode external_directory: ' + name, () => {
    const plan = prepare({
      ref: cwd === '/' ? 'worker:disk' : 'worker:roots',
      mcp: { servers: {} },
      prompt: 'work',
      model: null,
      permissionMode: 'auto',
      mcpConfigPath: path.join(SB, cwd === '/' ? 'disk.json' : 'opencode.json'),
      env: {},
      cwd,
      addDirs: [outside],
      ...(denyTools ? { denyTools } : {}),
    });
    const { permission } = JSON.parse(plan.files[0].text);
    assert.deepEqual(
      plan.roots,
      roots.map((root) => path.resolve(root)),
    );
    for (const root of roots) {
      for (const glob of ['/*', '/**']) {
        const key = path.resolve(root) + glob;
        assert.equal(permission.external_directory[key], 'allow', key);
      }
    }
    assert.equal(permission.external_directory['/*'], undefined);
    assert.equal(permission.external_directory['/**'], undefined);
    if (denyTools) assert.equal(permission.edit, 'deny');
  });
}

const originalFetch = globalThis.fetch;
function recordedSession(address) {
  try {
    return (
      JSON.parse(readFileSync(store.participantSessionPath(home, task, `worker:${address}`), 'utf8')).sessionId ?? null
    );
  } catch {
    return null;
  }
}

async function lift(address, { asks, roots, pollMs = 0, delayed = false, cwd = SB, sticky = false }) {
  const ref = `${task}:worker:${address}`;
  let reads = 0;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const route = `${options.method} ${new URL(url).pathname}`;
    calls.push({ route, body: options.body ? JSON.parse(options.body) : null });
    if (route === 'POST /api/session') {
      return new Response(JSON.stringify({ data: { id: 'fixture-session' } }), { status: 200 });
    }
    if (route.endsWith('/prompt')) return new Response(JSON.stringify({ data: {} }), { status: 200 });
    if (route.endsWith('/reply')) return new Response(null, { status: 204 });
    if (route.endsWith('/permission')) {
      reads += 1;
      const listed = delayed && reads < 3 ? [] : asks;
      if (!sticky && calls.some((call) => call.route.endsWith('/reply'))) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: listed }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };
  let result;
  let error;
  try {
    result = await opencodeDriver.spawn(
      {
        argv: ['-e', 'console.log("server listening on http://127.0.0.1:12345"); setInterval(() => {}, 1000);'],
        cwd,
        env: { PATH: process.env.PATH },
        roots,
        prompt: 'read the outside file',
        holder: { password: 'fixture' },
        permissionPollMs: pollMs,
      },
      { tool: { bin: 'node' }, home, task, address: `worker:${address}`, ref },
    );
  } catch (caught) {
    error = caught;
  }
  if (result) {
    const file = store.participantSessionPath(home, task, `worker:${address}`);
    const { holderPid, holderProcess } = JSON.parse(readFileSync(file, 'utf8'));
    try {
      assert.equal(holderProcess.pid, holderPid);
      assert.equal(processState(holderProcess), 'alive');
      assert.equal((await opencodeDriver.stop(ref)).stopped, true);
      assert.equal(processState(holderProcess), 'dead');
      assert.equal(recordedSession(address), null);
    } finally {
      if (processState(holderProcess) === 'alive') await reapHolder(holderPid);
    }
  }
  return { result, error, calls };
}

function hideBirthUntilExit(child, identity) {
  const birth = identity.birth;
  child.once('exit', () => {
    identity.birth = birth;
  });
  identity.birth = '';
  assert.equal(processState(identity), 'unknown');
}

for (const confirm of [true, false]) {
  const outcome = confirm ? 'waits for exit' : 'refuses escalation';
  await test(`reapHolder ${outcome} when identity becomes unreadable after SIGTERM`, async (t) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await exited;
    });
    const identity = processIdentity(child.pid);
    assert.equal(processState(identity), 'alive');
    let actions = 0;
    const cleanup = reapHolder(child.pid, {
      identity,
      graceMs: confirm ? 1200 : 200,
      stepMs: 50,
      perform(action) {
        actions++;
        action();
        if (confirm) hideBirthUntilExit(child, identity);
        else identity.birth = '';
      },
    });
    if (confirm) {
      await cleanup;
      assert.equal(actions, 1);
      assert.equal(processState(identity), 'dead');
    } else await assert.rejects(cleanup, /process identity is unreadable; no SIGKILL issued/);
    assert.deepEqual(await exited, [null, 'SIGTERM']);
  });
}

await test('reapHolder escalates only for the same live holder after it ignores SIGTERM', async (t) => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    process.on('SIGTERM', () => process.send('ignored'));
    process.send('ready');
    setTimeout(() => process.exit(1), 10000);
  `,
    ],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exited;
  });
  const messages = [];
  child.on('message', (message) => messages.push(message));
  await once(child, 'message', { signal: AbortSignal.timeout(5000) });
  const identity = processIdentity(child.pid);
  assert.equal(processState(identity), 'alive');
  await assert.rejects(reapHolder(child.pid, { identity: null }), /no owned process birth identity/);
  assert.equal(processState(identity), 'alive');
  let attempts = 0;
  await assert.rejects(
    reapHolder(child.pid, {
      identity,
      graceMs: 200,
      stepMs: 50,
      perform(action) {
        if (++attempts === 2) throw new Error('holder ownership changed');
        action();
      },
    }),
    /holder ownership changed/,
  );
  assert.equal(processState(identity), 'alive');
  if (messages.length === 1) await once(child, 'message', { signal: AbortSignal.timeout(5000) });
  let signals = 0;
  await reapHolder(child.pid, {
    identity,
    graceMs: 1200,
    stepMs: 600,
    perform(action) {
      action();
      if (++signals === 2) hideBirthUntilExit(child, identity);
    },
  });
  assert.equal(signals, 2);
  assert.deepEqual(messages, ['ready', 'ignored', 'ignored']);
  assert.equal(processState(identity), 'dead');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
});

try {
  await test('a declared-root external_directory ask is replied once and the lift succeeds', async () => {
    const granted = await lift('granted', { asks: [ask], roots: [SB, outside] });
    const reply = granted.calls.find((call) => call.route.endsWith('/reply'));
    const context = JSON.stringify({ error: granted.error?.message, reply, session: granted.result?.session });
    assert.equal(granted.result?.session, 'fixture-session', context);
    assert.ok(!granted.error, context);
    assert.equal(reply?.body?.decision, 'once', context);
    assert.equal(granted.calls.filter((call) => call.route.endsWith('/reply')).length, 1, context);
  });

  for (const [name, address, id, resource, cwd] of [
    ['an ask outside the declared roots fails the lift by name', 'refused', 'per_no', `${sibling}/*`, SB],
    ['a lift whose only root is the filesystem root does not reply', 'disk', 'per_disk', '/etc/*', '/'],
  ]) {
    await test(name, async () => {
      const { result, error, calls } = await lift(address, {
        asks: [{ id, action: 'external_directory', resource }],
        roots: [cwd],
        cwd,
      });
      assert.ok(!result, JSON.stringify(result?.session));
      assert.match(error?.message ?? '', /permission ask pending: external_directory/);
      assert.ok(error.message.includes(resource), error.message);
      assert.equal(recordedSession(address), null);
      assert.deepEqual(
        calls.filter((call) => call.route.endsWith('/reply')),
        [],
      );
    });
  }

  await test('the permission poll sees an ask that is absent from the first reads', async () => {
    const late = await lift('late', {
      asks: [{ id: 'per_late', action: 'bash', resource: `${sibling}/*` }],
      roots: [SB],
      pollMs: 400,
      delayed: true,
    });
    const context = late.error?.message ?? 'no error';
    assert.ok(!late.result, context);
    assert.match(late.error?.message ?? '', /permission ask pending: bash/, context);
    assert.ok(
      late.calls.filter((call) => call.route.endsWith('/permission') && !call.route.endsWith('/reply')).length >= 3,
      context,
    );
  });

  await test('an ask still listed after the reply fails the lift', async () => {
    const stuck = await lift('stuck', {
      asks: [{ id: 'per_stuck', action: 'external_directory', resource: `${outside}/*` }],
      roots: [SB, outside],
      sticky: true,
    });
    const context = JSON.stringify({ error: stuck.error?.message, session: recordedSession('stuck') });
    assert.ok(!stuck.result, context);
    assert.equal(recordedSession('stuck'), null, context);
    assert.match(stuck.error?.message ?? '', /permission ask pending: external_directory/, context);
    assert.equal(
      stuck.calls.filter((call) => call.route.endsWith('/reply') && call.body?.decision === 'once').length,
      1,
      context,
    );
  });
} finally {
  globalThis.fetch = originalFetch;
}

const listed = [ask];
await test('inspect replies once for a declared-root ask and drops it from the pending list', () => {
  const seen = [];
  const runFn = (_cmd, _args, options) => {
    const input = JSON.parse(options.input);
    seen.push(`${input.method} ${input.path}`);
    if (input.method === 'POST') {
      listed.length = 0;
      return { status: 0, stdout: JSON.stringify({ status: 204, text: '' }) };
    }
    return { status: 0, stdout: JSON.stringify({ status: 200, text: JSON.stringify({ data: [...listed] }) }) };
  };
  const left = remainingPermissionAsks(
    {
      url: 'http://127.0.0.1:9',
      password: 'secret',
      sessionId: 'ses_x',
      cwd: SB,
      roots: [SB, outside],
    },
    runFn,
  );
  const context = JSON.stringify({ left, seen });
  assert.ok(Array.isArray(left), context);
  assert.equal(left.length, 0, context);
  assert.equal(seen.filter((call) => call.startsWith('POST ')).length, 1, context);
  assert.ok(
    seen.some((call) => call.includes('/permission/per_outside/reply')),
    context,
  );
});

await test('the synchronous permission fetch aborts on the async holder budget', () => {
  assert.equal(HOLDER_HTTP_TIMEOUT_MS, 10_000, 'abort');
  assert.ok(HOLDER_REQUEST_SOURCE.includes('signal: ctrl.signal'), 'abort');
  assert.ok(HOLDER_REQUEST_SOURCE.includes(`setTimeout(() => ctrl.abort(), ${HOLDER_HTTP_TIMEOUT_MS})`), 'abort');
});

await test('the synchronous permission read parses the holder list', async (t) => {
  const server = spawn(
    process.execPath,
    [
      '-e',
      [
        'const http = require("node:http");',
        'const server = http.createServer((req, res) => {',
        '  res.writeHead(200, { "Content-Type": "application/json" });',
        '  res.end(JSON.stringify({ data: [{ id: "per_outside", action: "external_directory", resource: "/x/*" }] }));',
        '});',
        'server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)));',
      ].join(''),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => server.kill('SIGKILL'));
  const port = await new Promise((resolve, reject) => {
    const chunks = [];
    server.stdout.on('data', (chunk) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      if (/^\d+$/.test(text)) resolve(text);
    });
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`permission stub exited ${code}`)));
  });

  const synced = holderRequestSync(`http://127.0.0.1:${port}`, 'secret', 'GET', '/api/session/ses_x/permission');
  const context = JSON.stringify(synced);
  assert.equal(synced?.status, 200, context);
  assert.equal(synced.data?.data?.[0]?.id, 'per_outside', context);
});
