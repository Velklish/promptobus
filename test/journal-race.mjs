import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const READY = '__ready__';

export function child(code, { ready = null } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: [ready ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let pending = ready;
    const arrive = (stdin) => {
      if (!pending) return;
      const hook = pending;
      pending = null;
      hook(stdin);
    };
    ch.stdout.on('data', (d) => {
      out += d;
      if (out.startsWith(`${READY}\n`)) arrive(ch.stdin);
    });
    ch.stderr.on('data', (d) => {
      err += d;
    });
    // Release the barrier on early death. Wait for close to retain the stderr tail.
    ch.on('close', (c) => {
      arrive(null);
      resolve({ code: c, out: (ready ? out.slice(out.indexOf('\n') + 1) : out).trim(), err: err.trim() });
    });
  });
}

export function exitedZero(kids, who = (i) => `#${i}`) {
  const dead = kids.map((k, i) => ({ ...k, who: who(i) })).filter((k) => k.code !== 0);
  assert.equal(
    dead.length,
    0,
    dead.map((k) => `child ${k.who} exited with code ${k.code}: ${k.err || 'stderr empty'}`).join('\n'),
  );
}

export function racers(n, prelude, body) {
  const doors = [];
  let seen = 0;
  let gathered = null;
  const all = new Promise((r) => {
    gathered = r;
  });
  const arrive = (stdin) => {
    if (stdin) {
      // A child can die between readiness and release (EPIPE).
      stdin.on('error', () => {});
      doors.push(stdin);
    }
    seen += 1;
    if (seen === n) gathered();
  };
  const kids = Array.from({ length: n }, (_, i) =>
    child(
      prelude +
        `const i = ${i};\nconsole.log(${JSON.stringify(READY)});\n` +
        "await new Promise((r) => process.stdin.once('data', r));\nprocess.stdin.pause();\n" +
        body,
      { ready: arrive },
    ),
  );
  return all.then(() => {
    for (const door of doors) door.end('go\n');
    return Promise.all(kids);
  });
}
