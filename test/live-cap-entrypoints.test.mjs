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
import { approverLift } from '../lib/approver.js';
import { planReview, review } from '../lib/review.js';
import { models, routeLift } from '../lib/models.js';
import { reservationFile } from '../lib/live-reservation.js';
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
        for (const participant of role === 'reviewer' ? [] : ['worker', 'reviewer']) {
          const address = participant + ':orders-api';
          const started = new Date().toISOString();
          store.bus(home, { cli: '0.39.0' }).assignParticipant(
            task,
            store.participantRecord(address, {
              harness: prior,
              repo: 'orders-api',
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
        return task;
      };
      if (cap)
        await test(harness + ' approver entrypoint refuses a full covered account before spawning', async () => {
          fs.writeFileSync(overlay, JSON.stringify(policy));
          const task = gateTask();
          for (let i = 0; i < cap; i++)
            store.upsertParticipant(
              home,
              task,
              store.participantRecord('worker:seed' + i, {
                harness,
                mode: 'managed',
                sessionRef: 'ref' + i,
                sessionId: 'ref' + i,
              }),
            );
          const registry = createHarnessRegistry({ harness });
          for (let i = 0; i < cap; i++)
            registry.writeSession(
              { ref: 'ref' + i, sessionId: 'ref' + i, holderPid: process.pid, state: 'alive' },
              process.env,
            );
          {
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
          }
        });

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
