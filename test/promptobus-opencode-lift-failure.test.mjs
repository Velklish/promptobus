import { check } from './check.mjs';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import * as store from '../lib/store.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { sessionKey } from '../lib/harness-registry.js';
import { pidAlive, reapHolder } from '../lib/opencode-session.js';
import { processState } from '../lib/service-state.js';
import { waitFor } from './harness.mjs';

const SB = makeSandbox('promptobus-driver-opencode-');
const home = path.join(SB, 'bus');
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'registry');
const task = 'lift-failure-t20261013-140000';
store.createTask(home, { id: task, title: 'holder failure fixture' });
const originalFetch = globalThis.fetch;
const originalKill = process.kill;
try {
  for (const mode of [
    'create-reject',
    'prompt-reject',
    'create-500',
    'prompt-500',
    'persist-reject',
    'success',
    'variant-unavailable',
    'variant-refused',
    'variant-not-retained',
    'variant-success',
  ]) {
    const address = `${mode === 'variant-success' ? 'reviewer' : 'worker'}:${mode}`;
    const ref = `${task}:${address}`;
    const file = store.participantSessionPath(home, task, address);
    const log = `${file}.holder.log`;
    const entry = path.join(process.env.PROMPTOBUS_OPENCODE_HOME, 'sessions', `${sessionKey(ref)}.json`);
    const failure = new Error(`connection rejected at ${mode}`);
    let pid = null;
    let holderProcess;
    let terminations = 0;
    const calls = [];
    const selection = { providerID: 'fixture-provider', id: 'review-model', variant: 'xhigh' };
    let selected;
    const reviewLaunchId = 'fixture-review-generation';
    if (mode === 'variant-success')
      store.upsertParticipant(
        home,
        task,
        store.participantRecord(address, {
          harness: 'opencode',
          sessionRef: ref,
          reviewLaunchId,
        }),
      );
    process.kill = (target, signal) => {
      if (signal === 'SIGTERM' && target === -pid) terminations += 1;
      return originalKill(target, signal);
    };
    globalThis.fetch = async (url, options) => {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      pid = record.holderPid;
      holderProcess = record.holderProcess;
      const route = `${options.method} ${new URL(url).pathname}`;
      calls.push(route);
      if (route === 'GET /api/model') {
        return Response.json({
          data: [{ ...selection, variants: [{ id: mode === 'variant-unavailable' ? 'high' : 'xhigh' }] }],
        });
      }
      if (route === 'POST /api/session/fixture-session/model') {
        selected = JSON.parse(options.body).model;
        return new Response(null, { status: mode === 'variant-refused' ? 400 : 204 });
      }
      if (route === 'GET /api/session/fixture-session') {
        return Response.json({
          data: {
            id: 'fixture-session',
            model: mode === 'variant-not-retained' ? { ...selected, variant: 'high' } : selected,
          },
        });
      }
      if (route === 'POST /api/session' && mode === 'create-reject') throw failure;
      if (route.endsWith('/prompt') && mode === 'prompt-reject') throw failure;
      const status =
        (route === 'POST /api/session' && mode === 'create-500') || (route.endsWith('/prompt') && mode === 'prompt-500')
          ? 500
          : 200;
      return new Response(JSON.stringify({ data: { id: 'fixture-session' } }), { status });
    };
    let result;
    let error;
    try {
      result = await opencodeDriver.spawn(
        {
          argv: ['-e', 'console.log("server listening on http://127.0.0.1:12345"); setInterval(() => {}, 1000);'],
          cwd: SB,
          env: { PATH: process.env.PATH },
          prompt: 'fixture',
          holder: { password: 'fixture' },
          permissionPollMs: 0,
          ...(mode.startsWith('variant-') ? { modelSelection: selection } : {}),
        },
        {
          tool: { bin: process.execPath },
          home,
          task,
          address,
          ref,
          persist: (sessionId) => {
            if (mode === 'persist-reject') throw failure;
            if (mode === 'variant-success')
              store.upsertParticipant(
                home,
                task,
                store.participantRecord(address, {
                  harness: 'opencode',
                  sessionRef: ref,
                  sessionId,
                  reviewLaunchId,
                }),
              );
          },
        },
      );
    } catch (caught) {
      error = caught;
    }
    const beforePhysicalReap = holderProcess
      ? { identity: holderProcess, state: processState(holderProcess), alive: pidAlive(pid) }
      : null;
    if (beforePhysicalReap?.state === 'dead') await waitFor(() => !pidAlive(pid), { timeoutMs: 5000 });
    if (mode === 'success' || mode === 'variant-success') {
      check(
        ': successful OpenCode lift registers the holder and sends one first prompt',
        result?.session === 'fixture-session' &&
          pidAlive(pid) &&
          existsSync(entry) &&
          calls.filter((call) => call.endsWith('/prompt')).length === 1 &&
          terminations === 0,
        JSON.stringify({ result, calls, terminations }),
      );
      if (mode === 'variant-success') {
        check(
          ': explicitly selected model and xhigh are confirmed on the same native session before its first prompt',
          JSON.stringify(selected) === JSON.stringify(selection) &&
            calls.slice(2, 6).join(',') ===
              'GET /api/model,POST /api/session/fixture-session/model,GET /api/session/fixture-session,POST /api/session/fixture-session/prompt',
          JSON.stringify({ selected, calls }),
        );
      }
      await opencodeDriver.stop(ref);
      if (mode === 'variant-success') {
        await waitFor(() => !pidAlive(pid), { timeoutMs: 5000 });
        const stopped = store.participantOf(store.readTask(home, task), address).metadata.openCodeReviewStop;
        check(
          ': actual OpenCode Stop retains the exact reviewer generation and stopped session',
          !pidAlive(pid) &&
            !existsSync(entry) &&
            stopped?.launchId === reviewLaunchId &&
            stopped?.sessionId === result.session,
          JSON.stringify({ stopped, alive: pidAlive(pid), registryPresent: existsSync(entry) }),
        );
      }
    } else {
      check(
        `: OpenCode ${mode} preserves the original lift failure`,
        mode.endsWith('reject')
          ? error === failure
          : mode === 'variant-unavailable'
            ? /does not offer the requested model\/variant/.test(error?.message ?? '')
            : mode === 'variant-refused'
              ? /selection answered 400/.test(error?.message ?? '')
              : mode === 'variant-not-retained'
                ? /did not confirm the selected model\/variant/.test(error?.message ?? '')
                : /answered 500/.test(error?.message ?? ''),
        JSON.stringify({ error: error?.message, expected: failure.message }),
      );
      if (mode.startsWith('variant-')) {
        check(
          `: OpenCode ${mode} does not send a fallback prompt`,
          !calls.some((call) => call.endsWith('/prompt')),
          JSON.stringify(calls),
        );
      }
      if (mode === 'variant-unavailable')
        check(': an unsupported variant is refused before selection', !selected, JSON.stringify(calls));
      check(
        `: OpenCode ${mode} reaps once and removes holder record log and registry`,
        !pidAlive(pid) && terminations === 1 && [file, log, entry].every((at) => !existsSync(at)),
        JSON.stringify({
          pid,
          beforePhysicalReap,
          alive: pidAlive(pid),
          terminations,
          files: [file, log, entry].map(existsSync),
        }),
      );
    }
    await reapHolder(pid, { identity: holderProcess });
    for (const at of [file, log, entry]) {
      if (existsSync(at)) rmSync(at, { force: true });
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  process.kill = originalKill;
}
