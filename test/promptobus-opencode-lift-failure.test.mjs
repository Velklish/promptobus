import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { messageOrderFile } from '../dist/bus/message-order.js';
import { fixture } from './order-fixture.mjs';
import { makeSandbox } from './sandbox.mjs';
import * as store from '../lib/store.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import { sessionKey } from '../lib/harness-registry.js';
import { pidAlive, reapHolder } from '../lib/opencode-session.js';
import { processState } from '../lib/service-state.js';
import { waitFor } from './harness.mjs';

const SB = makeSandbox('promptobus-driver-opencode-');
const busHome = path.join(SB, 'bus');
process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'registry');
const task = 'lift-failure-t20261013-140000';
store.createTask(busHome, { id: task, title: 'holder failure fixture' });
const originalFetch = globalThis.fetch;
const originalKill = process.kill;
try {
  for (const scenario of [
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
    'teamlead-refused',
    'teamlead-existing',
    'teamlead-retained',
    'teamlead-replaced',
    'teamlead-replaced-child',
  ]) {
    await test(`OpenCode launch lifecycle: ${scenario}`, async (t) => {
      const parent = scenario.startsWith('teamlead-') ? fixture(t) : null;
      const mode = parent ? 'variant-unavailable' : scenario;
      const home = parent?.engine.home ?? busHome;
      const child = 'unpublished-t20261013-140001';
      const address = parent ? 'orchestrator' : `${mode === 'variant-success' ? 'reviewer' : 'worker'}:${mode}`;
      const ref = parent ? scenario : `${task}:${address}`;
      const workers = store.workersDir(home, child);
      const file = parent
        ? path.join(workers, `${ref}.session.json`)
        : store.participantSessionPath(home, task, address);
      if (scenario === 'teamlead-existing') mkdirSync(workers, { recursive: true });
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
          if (scenario === 'teamlead-replaced') {
            const moved = path.join(parent.root, 'original');
            renameSync(workers, moved);
            mkdirSync(workers);
            for (const name of readdirSync(moved)) renameSync(path.join(moved, name), path.join(workers, name));
          }
          if (scenario === 'teamlead-replaced-child') {
            const moved = path.join(parent.root, 'original');
            renameSync(path.dirname(workers), moved);
            mkdirSync(path.dirname(workers));
            renameSync(path.join(moved, 'workers'), workers);
          }
          if (scenario === 'teamlead-retained') writeFileSync(path.join(workers, '.other'), 'foreign');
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
          (route === 'POST /api/session' && mode === 'create-500') ||
          (route.endsWith('/prompt') && mode === 'prompt-500')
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
            tool: { bin: 'node' },
            home,
            task: parent ? child : task,
            ...(parent ? { role: 'teamlead' } : {}),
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
        await t.test('successful OpenCode lift registers the holder and sends one first prompt', () => {
          const context = JSON.stringify({ result, calls, terminations });
          assert.equal(result?.session, 'fixture-session', context);
          assert.ok(pidAlive(pid), context);
          assert.ok(existsSync(entry), context);
          assert.equal(calls.filter((call) => call.endsWith('/prompt')).length, 1, context);
          assert.equal(terminations, 0, context);
        });
        if (mode === 'variant-success') {
          await t.test(
            'explicitly selected model and xhigh are confirmed on the same native session before its first prompt',
            () => {
              const context = JSON.stringify({ selected, calls });
              assert.equal(JSON.stringify(selected), JSON.stringify(selection), context);
              assert.equal(
                calls.slice(2, 6).join(','),
                'GET /api/model,POST /api/session/fixture-session/model,GET /api/session/fixture-session,POST /api/session/fixture-session/prompt',
                context,
              );
            },
          );
        }
        await opencodeDriver.stop(ref);
        if (mode === 'variant-success') {
          await waitFor(() => !pidAlive(pid), { timeoutMs: 5000 });
          const stopped = store.participantOf(store.readTask(home, task), address).metadata.openCodeReviewStop;
          await t.test('actual OpenCode Stop retains the exact reviewer generation and stopped session', () => {
            const context = JSON.stringify({ stopped, alive: pidAlive(pid), registryPresent: existsSync(entry) });
            assert.ok(!pidAlive(pid), context);
            assert.ok(!existsSync(entry), context);
            assert.equal(stopped?.launchId, reviewLaunchId, context);
            assert.equal(stopped?.sessionId, result.session, context);
          });
        }
      } else {
        await t.test(`OpenCode ${mode} preserves the original lift failure`, () =>
          assert.ok(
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
          ),
        );
        if (mode.startsWith('variant-')) {
          await t.test(`OpenCode ${mode} does not send a fallback prompt`, () =>
            assert.ok(!calls.some((call) => call.endsWith('/prompt')), JSON.stringify(calls)),
          );
        }
        if (mode === 'variant-unavailable')
          await t.test('an unsupported variant is refused before selection', () =>
            assert.ok(!selected, JSON.stringify(calls)),
          );
        await t.test(`OpenCode ${mode} reaps once and removes holder record log and registry`, () => {
          const context = JSON.stringify({
            pid,
            beforePhysicalReap,
            alive: pidAlive(pid),
            terminations,
            files: [file, log, entry].map(existsSync),
          });
          assert.ok(!pidAlive(pid), context);
          assert.equal(terminations, 1, context);
          assert.ok(
            [file, log, entry].every((at) => !existsSync(at)),
            context,
          );
        });
      }
      if (parent) {
        const head = messageOrderFile(home);
        assert.equal(existsSync(head), false);
        const dir = path.dirname(workers);
        if (scenario === 'teamlead-refused') {
          const sent = parent.send('first parent mail');
          assert.ok(sent.message.id);
          assert.equal(JSON.parse(readFileSync(head, 'utf8')).head, sent.message.id);
          assert.equal(existsSync(dir), false);
        } else {
          assert.throws(() => parent.send('must refuse'), { code: 'ENOENT', path: path.join(dir, 'task.json') });
          assert.equal(existsSync(head), false);
          assert.deepEqual(readdirSync(workers), scenario === 'teamlead-retained' ? ['.other'] : []);
        }
      }
      await reapHolder(pid, { identity: holderProcess });
      for (const at of [file, log, entry]) {
        if (existsSync(at)) rmSync(at, { force: true });
      }
    });
  }
} finally {
  globalThis.fetch = originalFetch;
  process.kill = originalKill;
}
