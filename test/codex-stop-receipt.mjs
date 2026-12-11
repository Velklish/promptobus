import path from 'node:path';
import { commandReceipts } from '../lib/codex-command-receipts.js';
import { codexStateHome, sessionKey } from '../lib/codex-session.js';

export function writeStopReceipt(record, env) {
  const file = path.join(
    codexStateHome(env),
    'receipts',
    sessionKey(record.ref),
    sessionKey(record.launchId) + '.jsonl',
  );
  const ledger = commandReceipts(file, { format: 1, ...record });
  const deadlineAt = Date.now() + 5000;
  const appClose = { code: 0, signal: null };
  ledger.append('stop/requested', { threadId: record.threadId, deadlineAt });
  ledger.append('app-server/close', appClose);
  ledger.append('stop/confirmed', {
    ...record,
    commands: [],
    appClose,
    deadlineAt,
    originalToolReceipt: 'not synthesized',
  });
  return file;
}
