import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { cli, leadFixture } from './lead-cli.mjs';
import { planParticipant } from './harness-codex.mjs';
import { waitFor } from './harness.mjs';
import { bus, participantOf } from '../lib/store.js';
import { readPrivate, servicePaths } from '../lib/service-state.js';
import { pidAlive, readSession } from '../lib/codex-session.js';

for (const admitted of [false, true]) {
  test(
    admitted
      ? 'bound and admitted root resumes once without taking the old listener'
      : 'bound root without admission cannot adopt native history',
    async (t) => {
      const task = admitted ? 'lead-empty-admitted-t20261001-000001' : 'lead-empty-pending-t20261001-000001';
      const { root, host, env, harness, run, start, resume } = await leadFixture(
        t,
        task,
        '# Persist this original scope\nEMPTY-SCOPE-FIXTURE-9516\n',
      );
      planParticipant(harness.home, 'orchestrator', { turns: [{ do: [{ tool: 'promptobus_task', args: { task } }] }] });
      const bindingChild = path.join(root, 'binding-child.mjs');
      writeFileSync(
        bindingChild,
        `
import { REGISTRY } from ${JSON.stringify(new URL('../lib/drivers.js', import.meta.url).href)};
const codexDriver = REGISTRY.drivers.codex;
const spawn = codexDriver.spawn;
codexDriver.spawn = (plan, context) => {
  const persist = context.persist, realize = plan.service.realize;
  if (${admitted}) {
    plan.service.realize = async id => { await realize(id); process.exit(0); };
  } else {
    context.persist = (...args) => { persist(...args); process.exit(0); };
  }
  return spawn(plan, context);
};
await import(${JSON.stringify(pathToFileURL(cli).href)});
throw new Error('launcher missed the binding barrier');
`,
      );
      const bound = run([bindingChild, ...start, '--model', 'gpt-6-astra'], 30000);
      assert.equal(bound.status, 0, bound.output);
      const core = bus(host.promptobusHome(), { cli: host.version });
      const before = core.readTask(task);
      const owner = participantOf(before, 'orchestrator');
      const initial = readSession(owner.sessionRef, env);
      const nativePath = path.join(harness.home, 'threads', initial.threadId + '.json');
      const nativeBefore = JSON.parse(readFileSync(nativePath, 'utf8'));

      assert.equal(owner.metadata.nativeLaunchId, initial.launchId);
      assert.equal(owner.metadata.owner, initial.threadId);
      assert.equal(initial.state, 'binding');
      assert.equal(initial.turns, 0);
      assert.equal(initial.initialAssignmentInjected, true);
      assert.equal(nativeBefore.injectedItems[0].content[0].text, initial.initialPrompt);
      assert.ok(!nativeBefore.firstRpc);
      process.kill(initial.appPid, 'SIGKILL');
      process.kill(initial.holderPid, 'SIGKILL');
      assert.ok(await waitFor(() => !pidAlive(initial.appPid) && !pidAlive(initial.holderPid), { timeoutMs: 10000 }));
      const ledger = readPrivate(path.join(servicePaths(host, env).directory, 'native-admission.json'));
      const admission = ledger?.bindings.find((row) => row.harness === 'codex' && row.nativeId === initial.threadId);
      if (!admitted) {
        t.after(() => rmSync(initial.rpcSocket, { force: true }));
        assert.equal(admission, undefined);
        const refused = run([cli, ...resume], 30000);
        assert.equal(refused.status, 1, refused.output);
        assert.match(refused.stderr, /First native admission requires verified fresh creation/);
        const retained = readSession(owner.sessionRef, env);
        assert.equal(retained.threadId, initial.threadId);
        assert.equal(retained.initialPrompt, initial.initialPrompt);
        const taskAfter = core.readTask(task);
        assert.equal(taskAfter.created, before.created);
        assert.equal(taskAfter.status, before.status);
        const current = participantOf(taskAfter, 'orchestrator');
        assert.equal(current.metadata.owner, owner.metadata.owner);
        assert.equal(current.metadata.sessionId, initial.threadId);
        assert.equal(current.sessionRef, owner.sessionRef);
        assert.equal(current.metadata.sessionRecord, owner.metadata.sessionRecord);
        assert.equal(current.metadata.nativeLaunchId, initial.launchId);
        assert.ok(!current.metadata.launcherPid);
        const after = JSON.parse(readFileSync(nativePath, 'utf8'));
        assert.ok(!after.firstRpc);
        assert.equal(after.injectedItems.length, 1);
        return;
      }
      assert.equal(admission.ownerKey, initial.launchId);
      assert.equal(admission.nativeStore, initial.codexHome);
      assert.equal(admission.process.pid, initial.appProcess.pid);
      assert.equal(admission.process.birth, initial.appProcess.birth);
      rmSync(initial.rpcSocket);
      const oldListener = net.createServer((c) => c.on('data', (data) => c.write(data)));
      await new Promise((resolve, reject) => oldListener.once('error', reject).listen(initial.rpcSocket, resolve));
      t.after(() => new Promise((resolve) => oldListener.close(resolve)));
      const oldEntry = lstatSync(initial.rpcSocket);
      const resumed = run([cli, ...resume], 30000);
      assert.equal(resumed.status, 0, resumed.output);
      const completed = await waitFor(
        () => {
          const record = readSession(owner.sessionRef, env);
          return record?.turns >= 1 && !record.busy ? record : null;
        },
        { timeoutMs: 10000 },
      );
      const oldReply = await new Promise((resolve, reject) => {
        const client = net.connect(initial.rpcSocket, () => client.write('old-launch'));
        client.once('error', reject);
        client.once('data', (data) => {
          client.end();
          resolve(data.toString());
        });
      });

      assert.ok(completed, 'expected a completed first turn');
      assert.notEqual(completed.launchId, initial.launchId);
      assert.notEqual(completed.rpcSocket, initial.rpcSocket);
      const retainedEntry = lstatSync(initial.rpcSocket);
      assert.equal(retainedEntry.dev, oldEntry.dev);
      assert.equal(retainedEntry.ino, oldEntry.ino);
      assert.equal(oldReply, 'old-launch');
      assert.equal(completed.threadId, initial.threadId);
      assert.equal(completed.initialPrompt, initial.initialPrompt);
      assert.equal(completed.initialAssignmentInjected, true);
      assert.equal(core.readTask(task).created, before.created);
      const nativeAfter = JSON.parse(readFileSync(nativePath, 'utf8'));
      assert.equal(nativeAfter.injectedItems.length, 1);
      assert.doesNotMatch(nativeAfter.firstRpc.params.input[0].text, /EMPTY-SCOPE-FIXTURE-9516/);
    },
  );
}
