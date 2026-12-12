import './routing-fixture.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hostOf } from '../lib/host.js';
import { bus, participantOf } from '../lib/store.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { holderAsk } from '../lib/codex-session.js';
import { installHarness } from './harness-codex.mjs';
import { writeHostConfig } from './sandbox.mjs';

export async function holderFixture(root, refreshToken) {
  writeHostConfig(root, { tools: ['codex'] });
  writeFileSync(path.join(root, 'AGENTS.md'), 'Read task metadata.\n');
  const harness = await installHarness({ binDir: path.join(root, 'bin') });
  const ownerHome = path.join(root, 'durable-owner');
  mkdirSync(ownerHome);
  function auth(label) {
    const payload = JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, label });
    return JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        access_token: `e30.${Buffer.from(payload).toString('base64url')}.fixture`,
        id_token: 'fixture',
        account_id: 'fixture-account',
        refresh_token: refreshToken,
      },
    });
  }
  const initialAuth = auth('initial');
  writeFileSync(path.join(ownerHome, 'auth.json'), initialAuth);
  const env = { ...process.env, PROMPTOBUS_CODEX_OWNER_HOME: ownerHome, PROMPTOBUS_WARDEN: 'off' };
  function lead(...args) {
    const result = spawnSync(process.execPath, [path.resolve('bin/promptobus.js'), 'lead', ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 45000,
    });
    assert.equal(result.status, 0, `${result.error ?? ''} ${result.stdout} ${result.stderr}`);
  }
  function start(task, brief) {
    lead('--brief', brief, '--task', task, '--permission-mode', 'full-access');
    const host = hostOf(root);
    const record = bus(host.promptobusHome(), { cli: host.version }).readTask(task);
    const owner = participantOf(record, 'orchestrator');
    assert.ok(owner?.sessionRef, 'missing orchestrator session');
    return owner.sessionRef;
  }
  return { harness, ownerHome, auth, initialAuth, env, start, lead };
}

export function continueThread(ref, threadId, env) {
  return holderAsk(
    ref,
    'rpc',
    {
      method: 'turn/start',
      params: { threadId, input: [{ type: 'text', text: 'Continue in the same thread.' }] },
    },
    env,
  );
}
