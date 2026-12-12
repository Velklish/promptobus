// Only the test parent passes this preload. The script owns a fresh workspace and
// routing cache, so seeding the parent HOME would miss the cache and cross runs.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { STUB_BIN } from '../scripts/live-entry.mjs';

export const standRouting = ['--import', import.meta.url];

function seed(sandbox, kind) {
  const account = {};
  const harnesses = {};
  const checkedAt = new Date().toISOString();
  function inventory(id, model) {
    account[id] = { covered: [model] };
    harnesses[id] = {
      state: 'available',
      checkedAt,
      source: 'probe',
      message: 'isolated stand',
      reason: null,
      resetAt: null,
      models: [{ model, isDefault: true }],
    };
  }
  if (kind === 'cursor' || kind === 'mixed') inventory('cursor', 'cursor-grok-4.6-xhigh-fast');
  if (kind === 'e2e') inventory('claude', 'sonnet');
  // The stub app-server implements model/list. Keep the actual Codex preflight.
  if (kind === 'codex' || kind === 'mixed') account.codex = { covered: ['gpt-6-astra', 'gpt-5.4-mini'] };
  const workspace = path.join(sandbox, 'ws', '.promptobus');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'model-routing.json'), JSON.stringify({ schemaVersion: 2, account }), {
    flag: 'wx',
  });
  if (Object.keys(harnesses).length) {
    const state = path.join(sandbox, 'model-routing');
    fs.mkdirSync(state);
    fs.writeFileSync(
      path.join(state, 'cache.json'),
      JSON.stringify({ schemaVersion: 2, takenAt: checkedAt, harnesses }),
      {
        flag: 'wx',
      },
    );
  }
}

if (process.execArgv.includes(import.meta.url)) {
  const bin = process.env[STUB_BIN];
  if (!bin || !path.isAbsolute(bin)) throw Error('Live routing fixture requires a stand bin');
  // Require the guard to clear the inherited search path in this process.
  if (process.env.PROMPTOBUS_CURSOR_INSTALL_DIRS === '') throw Error('Live routing fixture needs a fresh guard');
  const create = fs.mkdtempSync;
  fs.mkdtempSync = function (prefix, ...args) {
    const kind = /^promptobus-live-(cursor-run|mixed-run|codex|e2e)-$/.exec(path.basename(prefix))?.[1];
    if (!kind || path.dirname(prefix) !== tmpdir()) return create(prefix, ...args);
    if (process.env.PATH.split(path.delimiter)[0] !== bin || process.env.PROMPTOBUS_CURSOR_INSTALL_DIRS !== '')
      throw Error('Live routing fixture requires the sealed stand path');
    fs.mkdtempSync = create;
    syncBuiltinESMExports();
    const sandbox = create(prefix, ...args);
    seed(sandbox, kind.split('-')[0]);
    return sandbox;
  };
  syncBuiltinESMExports();
}
