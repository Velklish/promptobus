import './home.mjs';
import { after } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync } from 'node:fs';
import { makeSandbox } from './sandbox.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { proveStandIsolation, STUB_BIN } from '../scripts/live-entry.mjs';
import { standRouting } from './live-routing.mjs';
import * as cursorStub from './harness-cursor.mjs';
import * as codexStub from './harness-codex.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'scripts', 'live-mixed.mjs');
const WORKER = 'worker:live';
const REVIEWER = 'reviewer:live';
const SB = makeSandbox('promptobus-promptobus-live-mixed-stand-');
const binDir = path.join(SB, 'bin');
const temp = path.join(SB, 'tmp');
mkdirSync(temp);
// The stand homes stay OUTSIDE the file sandbox: its exit hook removes the directory before
// the stands have killed their panes and holders (the mixed suite file does the same).
const cursorHarness = await cursorStub.installHarness({ binDir, bundledRuntime: true });
const codexHarness = await codexStub.installHarness({ binDir, scopePgrep: true });

after(() => {
  codexHarness.restore();
  cursorHarness.restore();
});

// Each child also runs guardStubLaunch. Reprove the parent's layout on fixture changes.
function proveLayout() {
  const proved = proveStandIsolation({
    binDir,
    names: ['agent', 'cursor', 'cursor-agent', { name: 'tmux', probe: ['-V'] }, 'codex'],
    homes: {
      [cursorStub.CURSOR_HOME_VAR]: cursorHarness.home,
      PROMPTOBUS_CURSOR_HOME: cursorHarness.stateHome,
      PROMPTOBUS_CURSOR_USER_HOME: cursorHarness.userHome,
      [codexStub.CODEX_HOME_VAR]: codexHarness.home,
      PROMPTOBUS_CODEX_HOME: codexHarness.stateHome,
    },
    env: process.env,
  });
  if (!proved.ok) throw new Error(`stub isolation refused: ${proved.reason}`);
  return { ...process.env, TMPDIR: temp, [STUB_BIN]: binDir };
}

const hello = {
  tool: 'promptobus_send',
  args: { to: 'orchestrator', type: 'result', body: 'LIVE-MIXED-HELLO\nstand worker first turn' },
};
let starts = 0;
let layout;
function start(args = [], env = {}) {
  layout ??= proveLayout();
  const workerReady = path.join(SB, `worker-ready-${starts++}`);
  const turn = { do: [{ untilFile: workerReady }, hello] };
  // A refused launch consumes no turn. Every possible next turn must wait for this run.
  cursorStub.planParticipant(cursorHarness.home, WORKER, { turns: Array(starts).fill(turn) });
  const child = spawn(process.execPath, [...standRouting, SCRIPT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...layout, ...env },
  });
  const run = { child, out: '', exit: null, workerReady };
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      run.out += chunk;
    });
  run.done = once(child, 'close').then(([code, signal]) => {
    run.exit = { code, signal };
    return run.exit;
  });
  return run;
}

const line = (out, re) => re.exec(out)?.[1] ?? null;
const expiry = (ms) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });
const externalMechanism = path.join(SB, 'mechanism');
mkdirSync(externalMechanism);
for (const name of ['bin', 'dist', 'lib', 'schemas', 'skills', 'package.json']) {
  cpSync(path.join(here, '..', name), path.join(externalMechanism, name), { recursive: true });
}
codexStub.planParticipant(codexHarness.home, REVIEWER, {
  turns: [{ do: [{ tool: 'promptobus_mailbox' }] }],
});

export { here, WORKER, REVIEWER, SB, binDir, cursorHarness, codexHarness, externalMechanism, start, line, expiry };
