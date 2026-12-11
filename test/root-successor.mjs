import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { busConnection } from '../lib/server.js';
import { planLead } from '../lib/lead.js';
import { done } from '../lib/done.js';
import { stop } from '../lib/stop.js';
import {
  changePeerLink,
  createTask,
  participantOf,
  readTask,
  taskOwner,
  upsertParticipant,
  withIdentityEnvironment,
} from '../lib/store.js';
import { quiet, expectFail } from './console.mjs';

const address = 'orchestrator';

export async function rejectChangedRoot(host, task, reason) {
  const home = host.promptobusHome();
  const original = participantOf(readTask(home, task), address);
  const owner = 'changed-owner';
  upsertParticipant(home, task, { ...original, metadata: { ...original.metadata, owner } });
  try {
    await assert.rejects(planLead(host, { task, resume: true }), /no matching active managed root owner/);
    await assert.rejects(
      withIdentityEnvironment({ CODEX_THREAD_ID: owner }, () => quiet(() => stop(host, { task, address }))),
      reason,
    );
    assert.equal(participantOf(readTask(home, task), address).metadata.nativeStop, undefined);
  } finally {
    upsertParticipant(home, task, original);
  }
}

export async function closeAsRootSuccessor(host, task) {
  const home = host.promptobusHome();
  const owner = () => participantOf(readTask(home, task), address);
  const { sessionId, nativeStop: receipt } = owner().metadata;
  const saved = readFileSync(receipt.receiptFile);
  const peer = 'successor-t20261001-000002';
  const successor = 'successor-session';
  const env = {
    PROMPTOBUS_HOME: home,
    PROMPTOBUS_TASK: peer,
    PROMPTOBUS_ROLE: address,
    CODEX_THREAD_ID: successor,
    PROMPTOBUS_WARDEN: 'off',
  };
  createTask(home, { id: peer, title: 'successor', owner: successor, adapter: { slug: 'successor' } });
  changePeerLink(home, task, peer, { session: successor });
  const denied = await withIdentityEnvironment(env, () => expectFail(() => done(host, { task })));
  assert(denied.failed);
  assert.match(denied.out, /run is finished by its owner/);
  const claim = (id) => {
    const connection = busConnection(host, { ...env, CODEX_THREAD_ID: id }, host.workspaceRoot());
    return connection.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'promptobus_mailbox', arguments: { task, claim: true } },
    }).result.content[0].text;
  };
  assert.match(claim(successor.toUpperCase()), /claim is for the orchestrator address/);
  assert.equal(taskOwner(home, task), sessionId);
  assert.match(claim(successor), /MAILBOX CLAIMED/);
  assert.equal(taskOwner(home, task), successor);
  assert.equal(owner().metadata.sessionId, sessionId);
  assert.deepEqual(owner().metadata.nativeStop, receipt);
  await assert.rejects(planLead(host, { task, resume: true }), /no matching active managed root owner/);
  const finish = () => withIdentityEnvironment(env, () => quiet(() => done(host, { task })));
  rmSync(receipt.receiptFile);
  await assert.rejects(finish(), /unresolved/);
  writeFileSync(receipt.receiptFile, saved, { mode: 0o600 });
  await finish();
}
