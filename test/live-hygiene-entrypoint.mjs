import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox, stubCommand } from './sandbox.mjs';
import * as cursorStub from './harness-cursor.mjs';
import * as codexStub from './harness-codex.mjs';
import { authorErrors } from './harness-shared.mjs';
import { STUB_BIN } from '../scripts/live-entry.mjs';
import { standRouting } from './live-routing.mjs';
import assert from 'node:assert/strict';

function prepareInjection() {
  const root = makeSandbox('promptobus-promptobus-live-mixed-stand-');
  const fault = path.join(root, 'inject.mjs');
  writeFileSync(
    fault,
    `
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { fixturePath, fixtureStage, fixtureRegistryChange } = process.env;
for (const name of ['readFileSync', 'readdirSync']) {
  let reads = 0;
  const read = fs[name];
  fs[name] = function(file, ...args) {
    if (file === fixturePath) {
      reads++;
      if (fixtureRegistryChange) {
        if (reads === 1) return ['keep.json', 'before.json'];
        return {
          unchanged: ['before.json', 'keep.json'],
          added: ['keep.json', 'before.json', 'after.json'],
          removed: ['keep.json'],
          replaced: ['keep.json', 'after.json'],
        }[fixtureRegistryChange];
      }
      if (reads === 2 && fixtureStage === '3') return 'model = "fixture-change"';
      if (reads === Number(fixtureStage) && fixtureStage !== '3') {
        throw Object.assign(Error('EACCES fixture ' + file), { code: 'EACCES' });
      }
    }
    return read.call(this, file, ...args);
  };
}
const fault = process.env.fixtureCleanup;
let finalPs = false;
const spawn = cp.spawnSync;
const endedPid = fault === 'ps-ended' ? spawn(process.execPath, ['-e', '']).pid : 0;
cp.spawnSync = function(file, args, ...rest) {
  if (process.env.fixtureEarlyClose && args?.[1] === 'spawn') throw Error('fixture ends the scenario before the worker is raised');
  if (file === 'ps' && args[0] === '-Ao' && args[1] === 'pid=,command=') {
    finalPs = true;
    if (fault === 'ps-unread') return { status: 2, stderr: 'fixture ps unreadable' };
    const lines = [process.pid + ' qualification'];
    if (fault === 'ps-owned') lines.push('12345 cursor-agent');
    if (fault === 'ps-detail') lines.push(process.pid + ' cursor-agent');
    if (endedPid) lines.push(endedPid + ' cursor-agent');
    return { status: 0, stdout: lines.join('\\n') };
  }
  if (endedPid && file === 'ps' && args[0] === 'eww' && args.at(-1) === String(endedPid)) {
    return { status: 1, stdout: '', stderr: '' };
  }
  if (file === 'ps' && args[0] === 'eww' && fault === 'ps-detail' && args.at(-1) === String(process.pid)) {
    return { status: 2, stderr: 'fixture details unavailable' };
  }
  if (file === 'ps' && args[0] === 'eww' && args.at(-1) === '12345') {
    const run = fs.readdirSync(process.env.TMPDIR).find(n => n.startsWith('promptobus-live-') && !n.includes('logs-'));
    return { status: 0, stdout: 'cursor-agent ' + path.join(process.env.TMPDIR, run) };
  }
  if (finalPs && args?.includes('list-sessions')) {
    if (fault === 'tmux-unread') return { status: 2, stderr: 'fixture tmux unavailable' };
    if (fault === 'tmux-owned') return { status: 0, stdout: 'fixture-pane|0|1|1234|1|fake|chat|task|address' };
  }
  const result = spawn.call(this, file, args, ...rest);
  if (process.env.fixtureWorkerReady && args?.[1] === 'spawn' && result.status === 0)
    fs.writeFileSync(process.env.fixtureWorkerReady, '');
  return result;
};
if (['stop-refused', 'registry-left'].includes(fault)) {
  const { codexDriver } = await import(${JSON.stringify(new URL('../lib/driver-codex.js', import.meta.url).href)});
  const stop = codexDriver.stop.bind(codexDriver);
  let calls = 0;
  codexDriver.stop = async (...args) => {
    if (++calls === 1) return stop(...args);
    if (fault === 'stop-refused') return { ok: false, attempted: true, stopped: false, note: 'fixture Stop refused' };
    const result = await stop(...args);
    const dir = path.join(process.env.PROMPTOBUS_CODEX_HOME, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fixture-unaccounted.json'), '{');
    return result;
  };
}
syncBuiltinESMExports();
`,
  );
  return { root, fault };
}
const send = (type, body) => ({ tool: 'promptobus_send', args: { to: 'orchestrator', type, body } });
const mailbox = { tool: 'promptobus_mailbox' };
export async function entrypoint(kind, stage, registry = false, cleanup = '', registryChange = '') {
  const run = () => observe(kind, stage, registry, cleanup, registryChange);
  if (kind === 'mixed') return run();
  return test(
    `live-${kind}: ${cleanup || (registry ? 'registry' : 'config')} ${['clean', 'baseline unavailable', 'final unavailable', 'changed'][stage]}`,
    run,
  );
}

async function observe(kind, stage, registry, cleanup, registryChange) {
  const { root, fault } = prepareInjection();
  const dir = path.join(root, `${kind}-${stage}-${registry}-${cleanup}-${registryChange}`),
    bin = path.join(dir, 'bin');
  const temp = path.join(dir, 'tmp');
  mkdirSync(temp, { recursive: true });
  const env = { ...process.env, [STUB_BIN]: bin };
  const codex = kind !== 'cursor' && (await codexStub.installHarness({ binDir: bin, env }));
  const cursor = kind !== 'codex' && (await cursorStub.installHarness({ binDir: bin, env, bundledRuntime: true }));
  // No unrelated app-server on the machine contributes to these filesystem cases.
  stubCommand(bin, 'pgrep', 'process.exitCode = 1;', { posix: 'exit 1' });
  if (kind === 'mixed' || kind === 'codex') env.fixtureWorkerReady = path.join(dir, 'worker-ready');
  if (kind === 'mixed') {
    cursorStub.planParticipant(cursor.home, 'worker:live', {
      turns: [
        { do: [{ untilFile: env.fixtureWorkerReady }, send('result', 'LIVE-MIXED-HELLO')] },
        { do: [mailbox, send('result', 'LIVE-MIXED-FIX')] },
      ],
    });
    codexStub.planParticipant(codex.home, 'reviewer:live', {
      turns: [
        { do: [mailbox, send('result', 'Checked review-live.diff')] },
        { do: [mailbox, send('result', 'Checked review-live-2.diff')] },
      ],
    });
  } else if (kind === 'codex') {
    codexStub.planParticipant(codex.home, 'worker:live', {
      turns: [{ do: [{ untilFile: env.fixtureWorkerReady }, send('status', 'LIVE-CODEX-HELLO')] }],
    });
  }
  const script = fileURLToPath(new URL(`../scripts/live-${kind}.mjs`, import.meta.url));
  const observed = registry
    ? path.join(realpathSync(registry === 'personal-codex' ? codex.stateHome : cursor.stateHome), 'sessions')
    : path.join(dir, '.codex', 'config.toml');
  // The full runs prove deletion and retention after both native stops. Faults still
  // cross the real script's finally block, with a separate verdict for the failing path.
  const earlyClose =
    kind === 'cursor' ||
    (kind === 'mixed' && (cleanup || stage === 2 || (registryChange && registryChange !== 'unchanged')));
  try {
    const child = spawn(process.execPath, [...standRouting, '--import', fault, script], {
      env: {
        ...env,
        HOME: dir,
        USERPROFILE: dir,
        TMPDIR: temp,
        fixtureCleanup: cleanup || (kind === 'mixed' && stage === 0 ? 'ps-ended' : ''),
        fixtureEarlyClose: earlyClose ? '1' : '',
        fixturePath: observed,
        fixtureStage: String(stage),
        fixtureRegistryChange: registryChange,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        out += chunk;
      });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 90000);
    const [code, signal] = await new Promise((resolve) => child.once('close', (...args) => resolve(args)));
    clearTimeout(timeout);
    const sandbox = /^▸ sandbox: (.+?) ·/m.exec(out)?.[1];
    const clean = stage === 0 && !cleanup && (!registryChange || registryChange === 'unchanged');
    const trace = kind === 'mixed' ? cursorStub.readTrace(cursor.home, 'worker:live') : [];
    const diagnostic = `live-${kind} stage=${stage} registry=${registry} ${cleanup || registryChange} code=${code} signal=${signal}\n${out.slice(-3000)}`;
    if (kind === 'mixed') assert.deepEqual(authorErrors(trace), [], diagnostic);
    if (kind === 'codex' && stage !== 1) {
      const events = codexStub.readTrace(codex.home, 'worker:live');
      const release = events.findIndex((e) => e.kind === 'release-file');
      const send = events.findIndex((e) => e.kind === 'tool' && e.tool === 'promptobus_send');
      assert.ok(
        release >= 0 && send > release && events[send].isError === false,
        `${diagnostic}\n${codexStub.diagnoseTrace(codex.home, 'worker:live')}`,
      );
    }
    assert.equal(signal, null, diagnostic);
    assert.equal(code, clean ? 0 : 1, diagnostic);
    if (stage === 1) {
      assert.ok(!sandbox && out.includes('EACCES') && out.includes(observed), diagnostic);
      return;
    }
    assert.ok(sandbox, diagnostic);
    assert.equal(existsSync(sandbox), !clean, diagnostic);
    if (earlyClose && kind === 'mixed') {
      assert.match(out, /fixture ends the scenario before the worker is raised/, diagnostic);
      assert.match(out, /✔ step 1: the task warden is up/, diagnostic);
    }
    if (cleanup) {
      const detail = {
        'stop-refused': 'fixture Stop refused',
        'registry-left': 'fixture-unaccounted.json',
        'ps-unread': 'fixture ps unreadable',
        'ps-detail': 'fixture details unavailable',
        'ps-owned': '12345 cursor-agent',
        'tmux-unread': 'fixture tmux unavailable',
        'tmux-owned': 'added: fixture-pane',
      }[cleanup];
      const owner = JSON.parse(readFileSync(path.join(sandbox, '.promptobus-run-owner.json')));
      assert.equal(owner.cleanup?.state, 'unresolved', diagnostic);
      assert.ok(detail && out.includes(detail), diagnostic);
      if (kind === 'codex') assert.match(out, /✔ no new app-server --stdio processes/, diagnostic);
      return;
    }
    if (kind === 'mixed' && registry)
      assert.ok(out.includes("✔ after the stop the run's own Codex registry was empty"), diagnostic);
    if (stage === 2) {
      assert.ok(out.includes('EACCES') && out.includes(observed), diagnostic);
      if (kind === 'mixed' && registry) {
        const name =
          registry === 'personal-codex'
            ? 'personal Codex registry names are unchanged'
            : 'no new Cursor registry entries after the loop';
        assert.ok(out.includes(`✖ ${name} — final observation unavailable for ${observed}: EACCES`), diagnostic);
      }
      if (kind === 'mixed' && !registry) assert.match(out, /✖ Codex hygiene observed after cleanup/, diagnostic);
      return;
    }
    if (registryChange) {
      const detail = {
        unchanged: '',
        added: ' — added: after.json · removed: none',
        removed: ' — added: none · removed: before.json',
        replaced: ' — added: after.json · removed: before.json',
      }[registryChange];
      const verdict = `${detail ? '✖' : '✔'} personal Codex registry names are unchanged${detail}`;
      assert.ok(out.split('\n').includes(verdict), diagnostic);
      assert.match(out, /✔ no new Cursor registry entries after the loop/, diagnostic);
      if (detail) return;
    }
    assert.ok(out.includes(`${clean ? '✔' : '✖'} personal ~/.codex/config.toml`), diagnostic);
    if (kind === 'mixed') {
      assert.ok(cursorStub.initializedAfterRelease(trace), 'Cursor must wait for spawn before opening its MCP session');
      assert.match(out, /✔ step 7: the native reviewer Stop is confirmed/, diagnostic);
      assert.match(out, /✔ step 7: done closed the task and stopped the Cursor worker/, diagnostic);
      if (clean) assert.match(out, /✔ no Cursor processes of the run/, diagnostic);
    }
  } finally {
    cursor?.restore?.();
    codex?.restore?.();
  }
}
