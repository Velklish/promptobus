import assert from 'node:assert/strict';
import './home.mjs';
import { test } from 'node:test';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { buildWorkspace } from './scenario.mjs';
import { quiet } from './console.mjs';
import { ownedServiceFixture, stubCommand } from './sandbox.mjs';
import { TMUX_VERSION } from './harness-cursor.mjs';
import { hostOf } from '../lib/host.js';
import { REGISTRY } from '../lib/drivers.js';
import { spawn, spawnTeamlead } from '../lib/spawn.js';
import { createHarnessRegistry } from '../lib/harness-registry.js';
import { approverLift, planApprover } from '../lib/approver.js';
import { planReview, review } from '../lib/review.js';
import { models, routeLift } from '../lib/models.js';
import { bindBeforeLaunch } from '../lib/driver-common.js';
import { stop } from '../lib/stop.js';
import { liveReservations, occupiedSeats, reservationFile } from '../lib/live-reservation.js';
import * as store from '../lib/store.js';

ownedServiceFixture();
const root = fs.mkdtempSync(path.join(tmpdir(), 'promptobus-routing-live-cap-entrypoints-'));
const { ws, repoAbs } = buildWorkspace(root, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
fs.appendFileSync(path.join(repoAbs, 'AGENTS.md'), '\nSynthetic tracked review subject.\n');
for (const args of [
  ['add', 'AGENTS.md'],
  [
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@example.invalid',
    'commit',
    '-qm',
    'synthetic review subject',
  ],
]) {
  const result = spawnSync('git', ['-C', repoAbs, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`synthetic git ${args[0]} failed: ${result.stderr}`);
}
const host = hostOf(ws),
  home = host.promptobusHome();
const brief = path.join(root, 'brief.md');
fs.writeFileSync(brief, '# Synthetic launch boundary\n');
process.env.CLAUDE_CODE_SESSION_ID = 'synthetic-owner';
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
const syntheticTools = path.join(homedir(), '.local', 'bin');
stubCommand(
  syntheticTools,
  'tmux',
  `if (process.argv[2] !== '-V') process.exit(1); console.log(${JSON.stringify(TMUX_VERSION)});`,
);
let serial = 0;
try {
  for (const harness of ['claude', 'cursor', 'codex', 'opencode']) {
    const driver = REGISTRY.drivers[harness],
      original = driver.spawn;
    const version = harness === 'claude' ? '2.1.300' : harness === 'cursor' ? '2026.09.02' : '1.0.0';
    stubCommand(
      syntheticTools,
      harness,
      `if (process.argv[2] !== '--version') process.exit(1); console.log(${JSON.stringify(version)});`,
    );
    const tool = { ok: true, bin: path.join(syntheticTools, harness), version };
    let calls = 0;
    driver.spawn = async () => {
      calls++;
      throw new Error('synthetic native boundary was crossed');
    };
    try {
      const overlay = path.join(root, 'overlay.json');
      fs.writeFileSync(overlay, JSON.stringify({ schemaVersion: 2, caps: { liveParticipants: { [harness]: 0 } } }));
      host.routingPaths = () => ({
        overlays: [{ id: 'owned', path: overlay, writable: true }],
        cacheFile: path.join(root, 'cache.json'),
      });
      for (const role of ['worker', 'reviewer', ...(harness === 'cursor' ? [] : ['teamlead'])]) {
        const task = `boundary-t20261110-${String(++serial).padStart(6, '0')}`;
        store.createTask(home, { id: task, title: 'Synthetic boundary', owner: 'synthetic-owner' });
        const options = {
          task,
          harness,
          tool,
          ...(role === 'worker'
            ? { brief, worker: `${role}-${serial}`, repo: repoAbs, title: 'Synthetic work' }
            : role === 'reviewer'
              ? { target: repoAbs, title: 'Synthetic work' }
              : { brief, slug: `${role}-${serial}` }),
        };
        const lift = () =>
          role === 'worker'
            ? spawn(host, options)
            : role === 'reviewer'
              ? review(host, options)
              : spawnTeamlead(host, options);
        if (role === 'reviewer')
          await test(`${harness} reviewer subject contains the committed fixture diff`, () =>
            assert.ok(!!planReview(host, options).diff.trim()));
        await test(`${harness} ${role} actual entrypoint refuses cap zero before its driver`, async () => {
          await assert.rejects(
            quiet(async () => lift()),
            (error) => {
              assert.ok(error.message.includes(`caps.liveParticipants.${harness}=0`), error.message);
              assert.ok(error.message.includes(overlay), error.message);
              return true;
            },
          );
          assert.equal(calls, 0);
        });
      }
      await test(`${harness} models and worker reviewer dry runs create no reservation`, async () => {
        const task = `preview-t20261110-${String(++serial).padStart(6, '0')}`;
        store.createTask(home, { id: task, title: 'Synthetic preview', owner: 'synthetic-owner' });
        await assert.rejects(
          quiet(() => spawn(host, { task, harness, brief, repo: repoAbs, worker: 'preview', dryRun: true })),
          /caps.liveParticipants/,
        );
        await assert.rejects(
          quiet(() => review(host, { task, harness, target: repoAbs, title: 'Synthetic preview', dryRun: true })),
          /caps.liveParticipants/,
        );
        await quiet(() => models(host, { prefer: 'speed', noProbe: true, output: { write: () => {} } }));

        assert.ok(!fs.existsSync(reservationFile(home, task)));
        assert.equal(calls, 0);
      });

      const cap = { codex: 6, cursor: 8, opencode: 1 }[harness];
      const model = { codex: 'gpt-5.4', cursor: 'auto', opencode: 'opencode-go/minimax-m3' }[harness];
      const policy = {
        schemaVersion: 2,
        account: { [harness]: { covered: [model] } },
        caps: { liveParticipants: { [harness]: cap } },
      };
      const gateTask = (role, prior = 'claude') => {
        const task = 'admission-t20261110-' + String(++serial).padStart(6, '0');
        store.createTask(home, { id: task, title: 'Synthetic admission', owner: 'synthetic-owner' });
        if (role !== 'reviewer') completeReview(task, repoAbs, prior);
        return task;
      };
      const completeReview = (task, repoAbs, prior = 'claude') => {
        const repo = path.basename(repoAbs);
        for (const participant of ['worker', 'reviewer']) {
          const address = participant + ':' + repo;
          const started = new Date().toISOString();
          store.bus(home, { cli: '0.39.0' }).assignParticipant(
            task,
            store.participantRecord(address, {
              harness: prior,
              repo,
              repoAbs,
              started,
              ...(participant === 'worker' ? { worktree: repoAbs } : { reviewAssignedAt: started }),
            }),
          );
          store.sendMessage(home, task, {
            from: address,
            to: store.ORCHESTRATOR,
            type: 'result',
            body: 'synthetic done',
          });
        }
      };
      const registry = createHarnessRegistry({ harness });
      const seedSeats = (task, n) => {
        const refs = Array.from({ length: n }, (_, i) => task + '-seed-' + i);
        for (const [i, ref] of refs.entries()) {
          store.upsertParticipant(
            home,
            task,
            store.participantRecord('worker:seed' + i, {
              harness,
              mode: 'managed',
              sessionRef: ref,
              sessionId: ref,
            }),
          );
          registry.writeSession({ ref, sessionId: ref, holderPid: process.pid, state: 'alive' }, process.env);
        }
        return refs;
      };
      const adapterFor = () => ({
        probe: () => ({
          state: 'available',
          reason: null,
          source: 'probe',
          checkedAt: new Date().toISOString(),
          message: 'fixture',
          models: [{ model }],
          ...(harness === 'cursor' ? { autoPoolModels: ['auto'] } : {}),
        }),
      });
      if (cap)
        await test(harness + ' approver entrypoint refuses a full covered account before spawning', async () => {
          fs.writeFileSync(overlay, JSON.stringify(policy));
          const task = gateTask();
          seedSeats(task, cap);
          const options = { task, harness, tool, target: repoAbs, brief, model, adapterFor, refresh: true };
          await assert.rejects(
            quiet(() => approverLift(host, options)),
            (error) => {
              assert.ok(
                error.message.includes('caps.liveParticipants.' + harness + '=' + cap + ' in ' + overlay),
                error.message,
              );
              return true;
            },
          );
          assert.equal(calls, 0);
          assert.equal(fs.existsSync(reservationFile(home, task)), false);
        });

      if (harness === 'codex') {
        await test('approver reservations avoid a stored reference even without a matching name', () => {
          const task = gateTask();
          const preview = () => planApprover(host, { task, target: repoAbs, harness, model });
          const base = preview().name;
          store.upsertParticipant(home, task, store.participantRecord('worker:primary', { harness, sessionRef: base }));
          const qualified = preview().name;
          assert.notEqual(qualified, base);
          store.upsertParticipant(
            home,
            task,
            store.participantRecord('worker:secondary', { harness, name: qualified, sessionRef: 'different' }),
          );
          assert.ok(![base, qualified].includes(preview().name));
        });
        await test('approver reservations refuse ambiguous legacy reuse without changing either binding', async () => {
          const task = gateTask();
          const ref = 'legacy-session';
          store.upsertParticipant(
            home,
            task,
            store.participantRecord('worker:legacy', { harness, sessionRef: ref, sessionId: 'legacy' }),
          );
          store.upsertParticipant(
            home,
            task,
            store.participantRecord('approver:orders-api', {
              harness,
              repoAbs,
              sessionRef: ref,
              name: ref,
              pending: true,
              model,
            }),
          );
          registry.writeSession({ ref, sessionId: 'legacy', holderPid: process.pid, state: 'alive' });
          const before = store.readTask(home, task).participants;
          await assert.rejects(
            quiet(() => approverLift(host, { task, harness, model, tool, target: repoAbs, adapterFor })),
            /ambiguous session reference/,
          );
          assert.deepEqual(store.readTask(home, task).participants, before);
          assert.equal(registry.readSession(ref).sessionId, 'legacy');
          assert.equal(calls, 0);
        });
      }
      if (cap)
        for (const free of [1, 2]) {
          await test(`${harness} concurrent approvers keep distinct session references (free seats: ${free})`, async (t) => {
            const limit = Math.max(cap, free);
            const caps = { [harness]: limit };
            fs.writeFileSync(overlay, JSON.stringify({ ...policy, caps: { liveParticipants: caps } }));
            const task = gateTask();
            const targets = [repoAbs];
            for (const repo of free === 1 && cap > 1
              ? ['billing-' + serial, 'search-' + serial]
              : ['billing-' + serial]) {
              const target = buildWorkspace(root, { repo }).repoAbs;
              completeReview(task, target);
              targets.push(target);
            }
            const seeds = seedSeats(task, limit - free);
            const count = () => occupiedSeats(host, task, 'worker:probe', caps).length;
            const rows = () => store.readTask(home, task).participants.filter((p) => p.role === 'approver');
            const start = (target) =>
              approverLift(host, { task, harness, tool, target, brief, model, adapterFor, refresh: true });
            const barrier = Promise.withResolvers();
            const timeout = setTimeout(() => barrier.reject(new Error('approvers never overlapped')), 15000);
            t.after(() => clearTimeout(timeout));
            const spawned = [];
            t.mock.method(driver, 'saidLiftoff', () => {});
            t.mock.method(driver, 'spawn', async (plan, info) => {
              if (plan.service) t.after(() => plan.service.revoke());
              const { ref, address } = info;
              spawned.push(ref);
              if (spawned.length === 2) barrier.resolve();
              await barrier.promise;
              if (harness === 'opencode') {
                assert.equal(plan.holder.title, ref);
                plan.sessionRecord = store.participantSessionPath(home, task, address);
              } else assert.equal(plan.sessionRecord ?? plan.prelaunchBinding.sessionRecord, registry.sessionFile(ref));
              if (plan.driverReservation)
                bindBeforeLaunch(
                  home,
                  task,
                  address,
                  plan.prelaunchBinding ?? { sessionRecord: plan.sessionRecord },
                  plan.driverReservation,
                );
              plan.liveSeat.starting();
              const sessionId = task + '-' + address;
              const row = store.participantOf(store.readTask(home, task), address);
              assert.equal(row.sessionRef, ref);
              assert.equal(row.metadata.name, ref);
              const entry = {
                ref,
                sessionId,
                holderPid: process.pid,
                state: 'alive',
                launchId: row.metadata.nativeLaunchId,
              };
              if (harness === 'opencode') {
                entry.recordPath = plan.sessionRecord;
                fs.writeFileSync(entry.recordPath, JSON.stringify(entry));
              }
              registry.writeSession(entry);
              info.persist(sessionId, 'alive', sessionId);
              assert.equal(liveReservations(home, task).find((s) => s.address === address).phase, 'registered');
              return { session: sessionId, output: '', seen: true };
            });
            const results = await quiet(() =>
              Promise.allSettled(
                targets.slice(0, 2).map((target) =>
                  start(target).catch((e) => {
                    barrier.resolve();
                    throw e;
                  }),
                ),
              ),
            );
            const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
            assert.equal(errors.length, 2 - free, JSON.stringify(errors));
            if (free === 1)
              assert.ok(
                errors[0].includes('caps.liveParticipants.' + harness + '=' + limit + ' in ' + overlay),
                errors[0],
              );
            assert.equal(spawned.length, free);
            assert.deepEqual(liveReservations(home, task), []);
            assert.equal(count(), limit, 'each published session occupies exactly one seat');
            assert.equal(rows().length, 2);
            assert.equal(new Set(rows().map((p) => p.sessionRef)).size, 2);
            for (const p of rows()) {
              assert.equal(p.sessionRef, p.metadata.name);
              if (p.metadata.pending) assert.equal(registry.readSession(p.sessionRef), null);
              else assert.equal(registry.readSession(p.sessionRef).sessionId, p.metadata.sessionId);
            }
            if (free === 1 && seeds.length) {
              registry.dropSession(seeds[0]);
              assert.equal(count(), limit - 1);
              await quiet(() => start(targets[2]));
              assert.equal(count(), limit);
              assert.equal(spawned.length, 2);
              const pending = rows().find((p) => p.metadata.pending);
              registry.dropSession(seeds[1]);
              const retry = await quiet(() => start(pending.metadata.repoAbs));
              assert.equal(retry.name, pending.sessionRef);
              assert.equal(spawned.at(-1), pending.sessionRef);
              assert.equal(count(), limit);
              assert.deepEqual(liveReservations(home, task), []);
            }
            if (free === 2) {
              t.mock.method(driver, driver.stopBound ? 'stopBound' : 'stop', (ref) => {
                const { recordPath } = registry.readSession(ref);
                if (recordPath) fs.unlinkSync(recordPath);
                registry.dropSession(ref);
                return { ok: true, attempted: true, stopped: true };
              });
              const again = await quiet(() => start(targets[0]));
              assert.equal(again.reuse, true);
              assert.equal(again.name, store.participantOf(store.readTask(home, task), again.address).sessionRef);
              assert.equal(spawned.length, 2);
              for (const [i, p] of rows().entries()) {
                assert.equal(registry.readSession(p.sessionRef).sessionId, p.metadata.sessionId);
                await quiet(() => stop(host, { task, address: store.addressOf(p) }));
                assert.equal(registry.readSession(p.sessionRef), null);
                assert.equal(count(), limit - i - 1);
              }
            }
          });
        }
      if (harness === 'codex')
        await test('dry-run with a Claude cap never asks the session list', async () => {
          const task = gateTask('reviewer');
          fs.writeFileSync(overlay, JSON.stringify({ ...policy, caps: { liveParticipants: { claude: 2 } } }));
          store.upsertParticipant(
            home,
            task,
            store.participantRecord('worker:occupied', { harness: 'claude', mode: 'managed', sessionRef: 'busy' }),
          );
          const actors = REGISTRY.drivers.claude;
          const old = actors.inspect;
          let observed = 0;
          actors.inspect = () => {
            observed++;
            return { state: 'alive' };
          };
          try {
            const adapterFor = () => ({
              probe: () => ({
                state: 'available',
                reason: null,
                source: 'probe',
                checkedAt: new Date().toISOString(),
                message: 'fixture',
                models: [{ model }],
              }),
            });
            const options = { harness, model, role: 'reviewer', adapterFor };
            await routeLift(host, { ...options, refresh: true });
            const pick = await routeLift(host, { ...options, dryRun: true, taskMeta: store.readTask(home, task) });
            assert.equal(pick.harness, harness);
            assert.equal(observed, 0);
          } finally {
            actors.inspect = old;
          }
        });
      if (harness === 'codex')
        for (const gate of ['reviewer', 'approver'])
          await test(gate + ' refuses reuse that turns into a new launch while planning', async () => {
            fs.writeFileSync(overlay, JSON.stringify(policy));
            const task = gateTask();
            const address = gate + ':orders-api';
            store.upsertParticipant(
              home,
              task,
              store.participantRecord(address, {
                harness,
                mode: 'managed',
                sessionRef: 'current',
                sessionId: 'session',
                repo: 'orders-api',
                repoAbs,
                reviewSubject: repoAbs,
                model,
              }),
            );
            const old = driver.inspect;
            let observations = 0;
            driver.inspect = () => ({ state: ++observations === 1 ? 'alive' : 'dead', id: 'session' });
            try {
              const run = gate === 'reviewer' ? review : approverLift;
              await assert.rejects(
                quiet(() => run(host, { task, harness, tool, target: repoAbs })),
                /Session changed during launch planning/,
              );
              assert.ok(observations >= 2);
              assert.equal(calls, 0);
            } finally {
              driver.inspect = old;
            }
          });

      if (harness === 'codex')
        for (const gate of ['reviewer', 'approver'])
          for (const strict of [false, true])
            await test(gate + ' refuses a different tuple after capacity changes, strict=' + strict, async () => {
              const task = gateTask(gate, 'opencode');
              const preferred = 'claude-opus-5-5';
              fs.writeFileSync(
                overlay,
                JSON.stringify({
                  schemaVersion: 2,
                  account: { claude: { covered: [preferred] }, codex: { covered: [model] } },
                  caps: { liveParticipants: { claude: 2 } },
                }),
              );
              store.upsertParticipant(
                home,
                task,
                store.participantRecord('worker:occupied', {
                  harness: 'claude',
                  mode: 'managed',
                  sessionRef: 'busy',
                  sessionId: 'busy',
                }),
              );
              const actors = REGISTRY.drivers.claude;
              const old = actors.inspect;
              let observed = 0,
                authorized = false;
              actors.inspect = () => ({ state: ++observed === 1 ? 'alive' : 'gone', id: 'busy' });
              const tools = ['codex', 'claude'];
              const gateHost = Object.create(host, { declaredTools: { value: () => tools } });
              if (strict)
                gateHost.strictLaunchPolicy = {
                  version: 1,
                  resolveHarnesses: async () => ({
                    status: 'ready',
                    harnesses: tools,
                    source: 'declared',
                    sourcePath: overlay,
                    revision: 'a',
                  }),
                  authorizeLaunch: async ({ target }) => {
                    assert.equal(target.harness, 'codex');
                    authorized = true;
                    return { status: 'allowed' };
                  },
                };
              const adapterFor = (h) => ({
                probe: () => ({
                  state: 'available',
                  reason: null,
                  source: 'probe',
                  checkedAt: new Date().toISOString(),
                  message: 'fixture',
                  models: [h === 'codex' ? { model, isDefault: true } : { model: preferred }],
                }),
              });
              try {
                await models(gateHost, {
                  subcommand: 'initial',
                  harness: 'claude',
                  model: preferred,
                  role: gate,
                  refresh: true,
                  adapterFor,
                  output: { write: () => {} },
                });
                const run = gate === 'reviewer' ? review : approverLift;
                await assert.rejects(
                  quiet(() => run(gateHost, { task, tool, target: repoAbs, adapterFor, refresh: true })),
                  /Model selection changed during launch planning/,
                );
                assert.equal(authorized, strict);
                assert.ok(observed >= 2);
                assert.equal(calls, 0);
              } finally {
                actors.inspect = old;
              }
            });
    } finally {
      driver.spawn = original;
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
