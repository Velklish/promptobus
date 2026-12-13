import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const runtime = process.argv[2] ? pathToFileURL(`${path.resolve(process.argv[2])}/`) : new URL('../', import.meta.url);
const { makeSandbox, loadScale, stubCommand, withStubPath } = await import(new URL('test/sandbox.mjs', runtime));
const { waitFor } = await import(new URL('test/harness.mjs', runtime));
const { cursorDriver } = await import(new URL('lib/driver-cursor.js', runtime));
const { dropSession, readSession, readTmuxSessionsAsync, sessionFile, writeSession } = await import(
  new URL('lib/cursor-persist.js', runtime)
);
const { processState, requireProcess } = await import(new URL('lib/service-state.js', runtime));
const { shellQuote } = await import(new URL('dist/fs/shell.js', runtime));
const lateFallbackStart = process.argv.includes('--late-fallback-start');

const skip = !['darwin', 'linux'].includes(process.platform) && 'This platform has no process-birth observer';
for (const expired of [true, false]) {
  const name = expired
    ? 'Expired Stop commands leave owned panes untouched after both mutation windows'
    : 'Confirmed Stop retires only its own pane while a replaced observation stays unknown';
  test(name, { skip }, async (t) => {
    const root = makeSandbox('promptobus-cursor-stop-bounded-'),
      bins = path.join(root, 'bin');
    const ledger = path.join(root, 'native.commands.jsonl'),
      actors = [],
      identities = [],
      children = [];
    const previousHome = process.env.PROMPTOBUS_CURSOR_HOME;
    process.env.PROMPTOBUS_CURSOR_HOME = path.join(root, 'registry');
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Keep the original load-scaled budgets; static fallback observations are ready before Stop.
    // The existing launcher publishes its PID before exec preserves that process through Node startup.
    const stretch = (ms, scale) => Math.round(ms * scale);
    const rows = () =>
      existsSync(ledger)
        ? readFileSync(ledger, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    const note = (kind, detail) => appendFileSync(ledger, `${JSON.stringify({ kind, at: Date.now(), ...detail })}\n`);
    const actor = async (name, mode, extra = {}) => {
      const child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stdin.resume()"], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      children.push(child);
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', resolve);
      });
      const identity = requireProcess(child.pid),
        native = path.join(root, `${name}.json`);
      identities.push(identity);
      const record = {
        ref: name,
        sessionName: name,
        tmuxServer: name,
        chatId: `chat-${name}`,
        panePid: child.pid,
        workspaceHash: `hash-${name}`,
        launchId: `launch-${name}`,
        cwd: root,
        bin: path.join(bins, 'agent'),
      };
      writeFileSync(native, JSON.stringify({ ...record, mode, ...extra }));
      writeSession(record);
      writeFileSync(
        path.join(root, `${name}.session`),
        [name, 0, 1, child.pid, 1, record.workspaceHash, record.chatId, '', ''].join('|') + '\n',
      );
      if (mode === 'fallback-positive') writeFileSync(path.join(root, `${name}.pane-pid`), `${identity.pid}\n`);
      const current = { name, mode, child, identity, native, record, release: path.join(root, `${name}.release`) };
      actors.push(current);
      note('fixture/owned-pane', { name, identity, mode });
      return current;
    };
    stubCommand(
      bins,
      'agent',
      `
import {appendFileSync,existsSync,readFileSync,rmSync} from 'node:fs';
const name=process.argv.at(-1),file=${JSON.stringify(root)}+'/'+name+'.json';
const record=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
const log=kind=>appendFileSync(${JSON.stringify(ledger)},JSON.stringify({kind,name,pid:process.pid,at:Date.now()})+'\\n');
log('native/requested');
if(record?.mode==='native-positive') {process.kill(record.panePid,'SIGTERM');rmSync(file);log('native/confirmed');}
else {log('native/refused');process.exitCode=1;}
`,
      {
        // The fixed refusal must leave the Stop budget for observing the real fallback process.
        posix: `case "$*" in
  "persist stop fallback-delayed"|"persist stop fallback-positive")
    for event in requested refused; do
      printf '{"kind":"native/%s","name":"%s","pid":%s}\\n' "$event" "$3" "$$"
    done >> ${shellQuote(ledger)}
    exit 1 ;;
esac`,
      },
    );
    stubCommand(
      bins,
      'tmux',
      `
import {appendFileSync,existsSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
const server=process.argv[process.argv.indexOf('-L')+1],file=${JSON.stringify(root)}+'/'+server+'.json';
const log=kind=>appendFileSync(${JSON.stringify(ledger)},JSON.stringify({kind,name:server,pid:process.pid,at:Date.now()})+'\\n');
if(process.argv.includes('kill-session')) {
  const record=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
  if(record?.bodyAt) await new Promise(resolve=>setTimeout(resolve,Math.max(0,record.bodyAt-Date.now())));
  log('fallback/requested');
  if(record?.mode==='fallback-delayed') await new Promise(resolve=>setTimeout(resolve,record.delayMs));
  if(record) {process.kill(record.panePid,'SIGTERM');rmSync(file);log('fallback/mutated');}
} else if(process.argv.includes('list-sessions')) {
  const counter=file+'.reads',count=existsSync(counter)?Number(readFileSync(counter,'utf8'))+1:1;writeFileSync(counter,String(count));
  const record=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
  if(record?.mode.startsWith('observation-') && count===3) {
    log('observation/held');const edge=Date.now()+record.holdMs;
    while(!existsSync(${JSON.stringify(root)}+'/'+server+'.release') && Date.now()<edge) await new Promise(resolve=>setTimeout(resolve,5));
    log(existsSync(${JSON.stringify(root)}+'/'+server+'.release')?'observation/released':'observation/expired');
  }
  if(record) process.stdout.write([server,0,1,record.panePid,1,record.workspaceHash,record.chatId,'',''].join('|')+'\\n');
}
`,
    );
    writeFileSync(
      path.join(bins, 'ps'),
      `#!/bin/sh
if [ "$1" = "-p" ]; then exec /bin/ps "$@"; fi
`,
      { mode: 0o755 },
    );
    const tmuxLauncher = path.join(bins, 'tmux');
    const readiness = `server=
previous=
for argument do
  if [ "$previous" = "-L" ]; then server="$argument"; fi
  previous="$argument"
done
case "$*" in
  *kill-session*)
    printf '%s\\n' "$$" > ${shellQuote(root)}/"$server.command-pid"
    if [ "$server" = "fallback-positive" ]; then
      IFS= read -r pane_pid < ${shellQuote(root)}/"$server.pane-pid" || exit 1
      case "$pane_pid" in ''|*[!0-9]*) exit 1 ;; esac
      kill -TERM "$pane_pid" && /bin/rm ${shellQuote(root)}/"$server.json" || exit 1
      printf '{"kind":"fallback/mutated","name":"%s","pid":%s}\\n' "$server" "$$" >> ${shellQuote(ledger)}
      exit 0
    fi ;;
  *list-sessions*)
    case "$server" in
      fallback-*)
        if [ -f ${shellQuote(root)}/"$server.json" ]; then
          IFS= read -r session < ${shellQuote(root)}/"$server.session"
          printf '%s\\n' "$session"
        fi
        exit 0 ;;
    esac ;;
esac
`;
    writeFileSync(
      tmuxLauncher,
      readFileSync(tmuxLauncher, 'utf8').replace('#!/bin/sh\n', () => `#!/bin/sh\n${readiness}`),
    );
    const restore = withStubPath(bins);
    t.after(async () => {
      note('fixture/insurance-after-verdict', { identities });
      writeSync(1, `  · bounded-stop-command-ledger: ${JSON.stringify(rows())}\n`);
      for (const current of actors) {
        const running = current.child.exitCode === null && current.child.signalCode === null;
        const done = running ? new Promise((resolve) => current.child.once('close', resolve)) : Promise.resolve();
        if (processState(current.identity) === 'alive') process.kill(current.identity.pid, 'SIGKILL');
        if (running) current.child.stdin.end();
        await done;
        dropSession(current.name);
      }
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) {
          const done = new Promise((resolve) => child.once('close', resolve));
          child.stdin.end();
          await done;
        }
      restore();
      if (previousHome === undefined) delete process.env.PROMPTOBUS_CURSOR_HOME;
      else process.env.PROMPTOBUS_CURSOR_HOME = previousHome;
      assert.ok(
        identities.every((identity) => processState(identity) === 'dead'),
        'verified-owned fixture disposal ends every remaining pane after the Stop verdicts',
      );
    });
    // Start the next Stop only after the previous one settles. The late-mutation windows can overlap.
    const verifyFallback = await stopWithFallback(expired ? 'fallback-delayed' : 'fallback-positive');
    await stopWhileObserving(expired ? 'observation-exhausted' : 'observation-replaced');
    await verifyFallback();
    async function stopWithFallback(mode) {
      const scale = lateFallbackStart ? 1 : await loadScale(),
        current = await actor(mode, mode, { delayMs: stretch(3500, scale) });
      // Confirm the stub can list this exact pane. Stop takes its own fresh snapshots on the original budget.
      const ready = await readTmuxSessionsAsync({ server: current.record.tmuxServer, timeoutMs: stretch(5000, scale) });
      const pane = ready.sessions?.find((session) => session.name === current.name);
      assert.ok(
        pane &&
          pane.panePid === current.identity.pid &&
          pane.chatId === current.record.chatId &&
          pane.hash === current.record.workspaceHash,
        `fallback fixture did not list its owned pane before Stop — ${JSON.stringify(ready)}`,
      );
      const began = Date.now(),
        edge = began + stretch(1500, scale);
      if (lateFallbackStart && mode === 'fallback-delayed')
        writeFileSync(
          current.native,
          JSON.stringify({ ...JSON.parse(readFileSync(current.native, 'utf8')), bodyAt: edge + 50 }),
        );
      let settled = false,
        settledAt = null;
      const pending = cursorDriver.stop(current.name, { timeoutMs: Math.max(0, edge - Date.now()) }).then((value) => {
        settled = true;
        settledAt = Date.now();
        return value;
      });
      const commandFile = path.join(root, `${current.name}.command-pid`);
      const commandPid = () => (existsSync(commandFile) ? Number(readFileSync(commandFile, 'utf8').trim()) : null);
      await waitFor(() => settled || commandPid() > 0, { timeoutMs: stretch(5000, scale) });
      const launchedPid = commandPid(),
        launchObservedAt = Date.now();
      let fallbackIdentity = null;
      try {
        if (launchedPid) fallbackIdentity = requireProcess(launchedPid);
      } catch {}
      if (mode === 'fallback-delayed')
        assert.ok(
          !settled && !!fallbackIdentity && processState(fallbackIdentity) === 'alive' && Date.now() < edge,
          `a delayed native fallback yields while its exact child is still alive — ${JSON.stringify({ settled, settledAt, fallbackIdentity, launchedPid, launchObservedAt, began, edge, result: settled ? await pending : undefined })}`,
        );
      const result = await pending,
        returned = Date.now();
      const windowEnd = returned + stretch(3700, scale);
      return async () => {
        if (mode === 'fallback-delayed') await wait(Math.max(0, windowEnd - Date.now()));
        const trace = {
          mode,
          scale,
          began,
          edge,
          settledAt,
          returned,
          result,
          pane: current.identity,
          paneState: processState(current.identity),
          launchedPid,
          launchObservedAt,
          fallbackIdentity,
          fallbackState: fallbackIdentity ? processState(fallbackIdentity) : 'not observed alive',
          recordPresent: !!readSession(current.name),
          homePresent: existsSync(path.dirname(sessionFile(current.name))),
          nativePresent: existsSync(current.native),
          rows: rows().filter((row) => row.name === current.name),
        };
        writeSync(1, `  · bounded-fallback-receipt: ${JSON.stringify(trace)}\n`);
        if (mode === 'fallback-delayed')
          assert.ok(
            result.ok === false &&
              result.stopped === false &&
              trace.fallbackState === 'dead' &&
              trace.paneState === 'alive' &&
              trace.recordPresent &&
              trace.homePresent &&
              trace.nativePresent &&
              trace.rows.some((row) => row.kind === 'native/refused') &&
              !trace.rows.some((row) => row.kind === 'fallback/mutated'),
            `expired fallback is terminated with no later native mutation and UNKNOWN retains its pane/record/home — ${JSON.stringify(trace)}`,
          );
        else
          assert.ok(
            result.ok === true &&
              result.stopped === true &&
              trace.paneState === 'dead' &&
              !trace.recordPresent &&
              trace.rows.some((row) => row.kind === 'native/refused') &&
              trace.rows.some((row) => row.kind === 'fallback/mutated'),
            `ordinary positive owned fallback still confirms actual pane death and retires the exact record — ${JSON.stringify(trace)}`,
          );
      };
    }
    async function stopWhileObserving(mode) {
      const scale = await loadScale(),
        first = await actor(mode, mode, { holdMs: stretch(3500, scale) });
      const second = mode === 'observation-replaced' ? await actor(`${mode}-second`, 'native-positive') : null;
      const edge = Date.now() + stretch(mode === 'observation-exhausted' ? 1800 : 5000, scale);
      let firstSettled = false,
        firstSettledAt = null;
      const pending = cursorDriver.stop(first.name, { timeoutMs: Math.max(0, edge - Date.now()) }).then((value) => {
        firstSettled = true;
        firstSettledAt = Date.now();
        return value;
      });
      await waitFor(() => rows().some((row) => row.name === first.name && row.kind === 'observation/held'), {
        timeoutMs: stretch(5000, scale),
      });
      const held = rows().find((row) => row.name === first.name && row.kind === 'observation/held');
      let observerIdentity = null;
      try {
        if (held) observerIdentity = requireProcess(held.pid);
      } catch {}
      let concurrent = null;
      if (second) {
        const otherBegan = Date.now(),
          otherTimeoutMs = Math.max(0, edge - otherBegan);
        const otherResult = await cursorDriver.stop(second.name, { timeoutMs: otherTimeoutMs });
        const otherSettledAt = Date.now(),
          otherPaneState = processState(second.identity);
        const confirmedBeforeRelease =
          !existsSync(first.release) &&
          !firstSettled &&
          otherResult.ok === true &&
          otherResult.stopped === true &&
          otherPaneState === 'dead' &&
          rows().some((row) => row.name === second.name && row.kind === 'native/confirmed') &&
          !rows().some((row) => row.name === first.name && row.kind === 'observation/expired');
        concurrent = {
          otherBegan,
          otherTimeoutMs,
          otherSettledAt,
          otherResult,
          otherPaneState,
          confirmedBeforeRelease,
        };
        assert.ok(
          confirmedBeforeRelease,
          `another owned participant initiates and confirms native Stop while post-native observation remains held — ${JSON.stringify({ mode, ...concurrent, firstSettled, firstSettledAt, observerIdentity, held, edge })}`,
        );
        const file = sessionFile(first.name);
        if (existsSync(file)) writeFileSync(file, readFileSync(file));
        else note('fixture/registry-already-retired', { name: first.name });
        writeFileSync(first.release, 'release after actual other Stop and exact record revision change');
      }
      const result = await pending;
      if (mode === 'observation-exhausted' && held)
        await wait(Math.max(0, held.at + stretch(3700, scale) - Date.now()));
      const trace = {
        mode,
        scale,
        edge,
        firstSettledAt,
        concurrent,
        result,
        firstPane: first.identity,
        firstPaneState: processState(first.identity),
        observerIdentity,
        observerState: observerIdentity ? processState(observerIdentity) : 'not observed alive',
        recordPresent: !!readSession(first.name),
        nativePresent: existsSync(first.native),
        rows: rows().filter((row) => row.name === first.name),
      };
      writeSync(1, `  · bounded-observation-receipt: ${JSON.stringify(trace)}\n`);
      assert.ok(
        result.ok === false &&
          result.stopped === false &&
          trace.firstPaneState === 'alive' &&
          trace.recordPresent &&
          trace.nativePresent &&
          trace.observerState === 'dead' &&
          !trace.rows.some((row) => row.kind === 'fallback/requested') &&
          (mode === 'observation-exhausted'
            ? /deadline/i.test(result.note) && !trace.rows.some((row) => row.kind === 'observation/expired')
            : /registry revision changed/i.test(result.note)),
        `expired or replaced post-native observation grants no fallback authority and retains UNKNOWN — ${JSON.stringify(trace)}`,
      );
    }
  });
}
