import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
// Codex holder spawn failures: a missing binary must fail the record with
// ENOENT instead of an unhandled 'error' event and a ready-budget timeout.
// A child that dies under a write must not take the holder down with an
// uncaught pipe error. Run: npm test
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scheduled, observe, receipt } from './fixture-order.mjs';
import {
  dropSession,
  holderLogFile,
  pidAlive,
  readSession,
  sessionFile,
  startHolder,
  waitReady,
  writeSession,
} from '../lib/codex-session.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOLD_JS = path.join(here, '..', 'lib', 'codex-hold.js');
const PACKAGE_PATH = path.join(here, '..', 'package.json');
const PACKAGE_VERSION = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).version;
const READY_MS = 4_000;
const HOME = mkdtempSync(path.join(os.tmpdir(), 'promptobus-codex-'));
process.on('exit', () => {
  try {
    rmSync(HOME, { recursive: true, force: true });
  } catch {
    /* gone */
  }
});
const env = {
  ...process.env,
  PROMPTOBUS_CODEX_HOME: HOME,
  PROMPTOBUS_CODEX_READY_MS: String(READY_MS),
  PROMPTOBUS_CODEX_LIMIT_MS: '50',
  PROMPTOBUS_HOST_NAME: '',
  PROMPTOBUS_HOST_VERSION: '',
};

function recordOf(ref, bin) {
  return {
    ref,
    launchId: 'launch-' + ref,
    cwd: HOME,
    bin,
    mechanismPath: '/stand/promptobus.js',
    mechanismVersion: '0.0.0',
    packagePath: PACKAGE_PATH,
    packageVersion: PACKAGE_VERSION,
    hostVersion: null,
    binaryVersion: 'codex-cli 0.146.0',
    role: 'worker',
    startedAt: new Date().toISOString(),
    threadId: null,
    holderPid: null,
    appPid: null,
    rpcSocket: null,
    state: 'starting',
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    model: null,
    effort: null,
    addDirs: [],
    mcpServers: {},
    prompt: 'hold',
  };
}

function runHold(file) {
  return spawn(process.execPath, [HOLD_JS, file, JSON.parse(readFileSync(file, 'utf8')).launchId], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

await test('a holder refuses a session without launch identity before touching the record', () => {
  const ref = 'no-launch';
  const record = recordOf(ref, '/nonexistent/codex-binary');
  delete record.launchId;
  writeSession(record, env);
  const file = sessionFile(ref, env);
  const before = readFileSync(file);
  assert.throws(() => startHolder(ref, '', env), /requires a launch identity/);
  assert.throws(() => startHolder(ref, 'expected', env), /launch identity changed/);
  assert.deepEqual(readFileSync(file), before);
  dropSession(ref, env);
});

for (const state of ['binding', 'alive']) {
  await test('Codex readiness rejects a replacement at ' + state, async () => {
    const ref = 'changed-' + state;
    const record = { ...recordOf(ref, 'unused'), holderPid: process.pid, state, threadId: 'thread-B', launchId: 'B' };
    writeSession(record, env);
    const before = readFileSync(sessionFile(ref, env));
    const result = await waitReady(ref, env, 4000, state, 'A');
    assert.equal(result.ok, false);
    assert.match(result.error, /launch identity changed/);
    assert.deepEqual(readFileSync(sessionFile(ref, env)), before);
    assert.equal((await waitReady(ref, env, 4000, state, 'B')).ok, true);
    dropSession(ref, env);
  });
}

await test('the child refuses a replacement between spawn and holder startup', () => {
  const ref = 'swapped-launch';
  writeSession(recordOf(ref, '/nonexistent/codex-binary'), env);
  const file = sessionFile(ref, env);
  const before = readFileSync(file);
  const held = spawnSync(process.execPath, [HOLD_JS, file, 'different-launch'], { env, encoding: 'utf8' });
  assert.equal(held.status, 3, held.stderr);
  assert.match(held.stderr, /launch ownership changed/);
  assert.deepEqual(readFileSync(file), before);
  dropSession(ref, env);
});

await test(`missing executable fails before ready timeout`, async (t) => {
  const ref = 'missing-bin';
  writeSession(recordOf(ref, '/nonexistent/codex-binary'), env);
  const t0 = Date.now();
  const child = runHold(sessionFile(ref, env));
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  await t.test('a missing app-server binary fails the record with the spawn error, not the ready timeout', async () => {
    const lifted = await waitReady(ref, env, 4_000);
    const took = Date.now() - t0;
    const rec = readSession(ref, env);
    const context = `took ${took} ms · ready budget ${READY_MS} ms · ${JSON.stringify({ lifted, rec })}`;
    assert.equal(lifted.ok, false, context);
    assert.equal(rec?.state, 'failed', context);
    assert.match(String(lifted.error ?? rec?.error ?? ''), /did not start|ENOENT/i, context);
    assert.doesNotMatch(String(lifted.error ?? ''), /did not confirm lift/i, context);
    assert.ok(took < READY_MS, context);
  });
  await t.test('the missing-binary holder does not die on an unhandled spawn error', () =>
    assert.doesNotMatch(String(stderr), /Unhandled ['"]error['"] event/i, stderr.slice(0, 400)),
  );
  await new Promise((r) => {
    child.once('exit', r);
    setTimeout(r, 500);
  });
  dropSession(ref, env);
});

await test(`restarted holder replaces its journal`, async (t) => {
  const ref = 'holder-restart-provenance';
  const bin = '/nonexistent/restarted-codex-binary';
  writeSession(recordOf(ref, bin), env);
  const logFile = holderLogFile(ref, env);
  writeFileSync(logFile, 'old holder provenance OLD-RESTART\nstale event\n');
  const child = runHold(sessionFile(ref, env));
  await t.test('a replacement holder truncates the old journal before writing provenance', async () => {
    const lifted = await waitReady(ref, env, 4_000);
    const log = readFileSync(logFile, 'utf8');
    const firstLine = log.split('\n')[0];
    const context = firstLine + ' · ' + log.slice(0, 300);
    assert.equal(lifted.ok, false, context);
    assert.ok(firstLine.includes('participant=' + bin + ' version=codex-cli 0.146.0'), context);
    assert.ok(!log.includes('OLD-RESTART'), context);
  });
  await new Promise((r) => {
    child.once('exit', r);
    setTimeout(r, 500);
  });
  dropSession(ref, env);
});

await test(`EPIPE after initialize preserves notification and process evidence`, async (t) => {
  // Handshake-ordered EPIPE. Node will not close fd 0, so a Node stub that
  // destroy()s stdin still accepts the next write. A /bin/sh stub closes the
  // pipe with `exec 0<&-`, replies to the first client request (initialize,
  // id 1 in a fresh holder) only after that close, and stays alive. The
  // holder's next RPC write (thread/start) is then EPIPE.
  const dying = path.join(HOME, 'closed-stdio.sh');
  const initCapture = path.join(HOME, 'closed-stdio-initialize.json');
  const release = path.join(HOME, 'release-notification');
  const producer = path.join(HOME, 'producer-ack');
  const splitNotices = scheduled('late-notice') || scheduled('missing-notice');
  writeFileSync(
    dying,
    [
      '#!/bin/sh',
      'IFS= read -r line',
      `printf '%s\\n' "$line" > "${initCapture}"`,
      'exec 0<&-',
      'printf \'{"jsonrpc":"2.0","id":1,"result":{}}\\n\'',
      'printf \'{"jsonrpc":"2.0","method":"account/rateLimits/updated","params":{"primary":{"usedPercent":0}}}\\n\'',
      ...(splitNotices ? [`while [ ! -f "${release}" ]; do sleep 0.02; done`] : []),
      ...(scheduled('missing-notice') ? [`echo withheld > "${producer}"`, 'exec /bin/sleep 3600'] : []),
      'printf \'{"jsonrpc":"2.0","method":"item/completed","params":{"item":{"type":"mcpToolCall","server":"acme_tools_promptobus","tool":"promptobus_send","status":"failed","error":{"message":"stub: tool not found"}}}}\\n\'',
      ...(splitNotices ? [`test "$?" = 0 && echo emitted > "${producer}"`] : []),
      'exec /bin/sleep 3600',
      '',
    ].join('\n'),
  );
  chmodSync(dying, 0o755);
  const ref = 'dead-pipes';
  writeSession(recordOf(ref, dying), env);
  const child = runHold(sessionFile(ref, env));
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const finished = new Promise((resolve) => {
    child.once('exit', (code, sig) => resolve({ code, sig }));
  });
  const logFile = holderLogFile(ref, env);
  let log = '';
  try {
    const initialized = await new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        let log = '';
        try {
          log = readFileSync(logFile, 'utf8');
        } catch {
          /* not yet */
        }
        if (/initialize ok/.test(log) || /Unhandled ['"]error['"] event/i.test(stderr)) {
          resolve(true);
          return;
        }
        if (Date.now() - t0 > 4_000) {
          resolve(false);
          return;
        }
        setTimeout(tick, 20);
      };
      tick();
    });
    // initialize ok means stdin is already closed; the next write is thread/start.
    if (splitNotices)
      await new Promise((r) => {
        setTimeout(r, 250);
      });
    const outcome = await Promise.race([
      finished,
      new Promise((r) => {
        setTimeout(() => r({ code: 'running', sig: null }), 200);
      }),
    ]);
    try {
      log = readFileSync(logFile, 'utf8');
    } catch {
      /* none */
    }
    if (splitNotices) {
      receipt('original log snapshot', { log, outcome });
      await t.test('only the first notification is visible at the original snapshot', () => {
        assert.match(String(log), /debug event account\/rateLimits\/updated payload=/, log);
        assert.doesNotMatch(String(log), /event item\/completed mcp/, log);
      });
      const live = pidAlive(child.pid) && child.exitCode === null && child.signalCode === null;
      if (!live) throw new Error(`holder exited before notification handoff: ${JSON.stringify(outcome)}`);
      writeFileSync(release, 'release');
      await t.test('live holder at producer acknowledgment', async () => {
        const expected = scheduled('missing-notice') ? 'withheld' : 'emitted';
        const ack = await observe(
          'producer handoff',
          () => {
            try {
              return readFileSync(producer, 'utf8').trim();
            } catch {
              return false;
            }
          },
          2000,
        );
        const context = JSON.stringify({ ack, expected });
        assert.equal(ack, expected, context);
        assert.ok(pidAlive(child.pid), context);
      });
    }
    let latest = log;
    const rateNotice = /debug event account\/rateLimits\/updated payload=\{"primary":\{"usedPercent":0\}\}/;
    const toolNotice = /event item\/completed mcp acme_tools_promptobus\/promptobus_send failed .*stub: tool not found/;
    const logged = await observe(
      'both holder notifications',
      () => {
        try {
          latest = readFileSync(logFile, 'utf8');
        } catch {
          return false;
        }
        return rateNotice.test(latest) && toolNotice.test(latest);
      },
      4000,
    );
    await t.test('both specific notifications reached the log within the watchdog', () => assert.ok(!!logged, latest));
    log = latest;
    await t.test('holder journal starts with the lift provenance', () => {
      const firstLine = log.split('\n')[0];
      assert.ok(
        firstLine.includes(
          'promptobus copy: cli=/stand/promptobus.js package=' +
            PACKAGE_PATH +
            '@' +
            PACKAGE_VERSION +
            ' host=unknown' +
            ' participant=' +
            dying +
            ' version=codex-cli 0.146.0',
        ),
        firstLine,
      );
    });
    let initRequest = null;
    try {
      initRequest = JSON.parse(readFileSync(initCapture, 'utf8'));
    } catch {
      /* none */
    }
    await t.test('holder initialize carries the package version', () => {
      const context = JSON.stringify({ initRequest, packageVersion: PACKAGE_VERSION });
      assert.equal(initRequest?.method, 'initialize', context);
      assert.equal(initRequest.params?.clientInfo?.version, PACKAGE_VERSION, context);
    });
    // a failed MCP call is named in the holder log with server, tool, status and
    // the reason — before this line the log said only `event item/completed`, and a bus
    // call dying in 0 ms looked exactly like a dead server.
    await t.test('a rate-limit notification is logged with its complete params', () =>
      assert.ok(rateNotice.test(log), `log=${log.slice(0, 600)}`),
    );
    await t.test('a failed MCP call reaches the holder log with server, tool, status and reason', () =>
      assert.ok(toolNotice.test(log), `log=${log.slice(0, 600)}`),
    );
    await t.test('the stub answered initialize only after closing stdin', () => {
      const context = `log=${log.slice(0, 400)} stderr=${stderr.slice(0, 200)}`;
      assert.ok(initialized, context);
      assert.match(String(log), /initialize ok/, context);
    });
    await t.test('a write into a dead app-server stdin does not raise an unhandled pipe error', () => {
      const context = `outcome=${JSON.stringify(outcome)} stderr=${stderr.slice(0, 400)} log=${log.slice(0, 300)}`;
      assert.doesNotMatch(String(stderr), /Unhandled ['"]error['"] event/i, context);
      assert.ok(outcome.code === 'running' || outcome.code === 1 || outcome.code === 0, context);
    });
  } finally {
    const rec = readSession(ref, env);
    const appPid = rec?.appPid ?? Number((log.match(/app-server pid (\d+)/) ?? [])[1]);
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    if (Number.isFinite(appPid) && appPid > 0) {
      try {
        process.kill(appPid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    await t.test('notification fixture holder and producer exited', async () => {
      assert.ok(Number.isInteger(appPid));
      assert.ok(
        !!(await observe(
          'owned notification PIDs exited',
          () => !pidAlive(child.pid) && !pidAlive(appPid) && { holderPid: child.pid, appPid },
          3000,
        )),
      );
    });
    dropSession(ref, env);
  }
});

await test(`startHolder reports a failed executable`, async (t) => {
  const ref = 'missing-via-startHolder';
  writeSession(recordOf(ref, '/nonexistent/codex-binary'), env);
  const t0 = Date.now();
  startHolder(ref, 'launch-' + ref, env);
  await t.test(
    'startHolder surfaces the spawn failure through waitReady instead of sitting out the budget',
    async () => {
      const lifted = await waitReady(ref, env, 4_000);
      const took = Date.now() - t0;
      const context = `took ${took} ms · ready budget ${READY_MS} ms · ${JSON.stringify(lifted)}`;
      assert.equal(lifted.ok, false, context);
      assert.match(String(lifted.error ?? ''), /did not start|ENOENT/i, context);
      assert.ok(took < READY_MS, context);
    },
  );
  dropSession(ref, env);
});
