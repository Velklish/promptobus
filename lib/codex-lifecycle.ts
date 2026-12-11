import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { GateError } from './store.js';
import type { NativeRecord, NativeStopProof } from './native-lifecycle.js';
import { readStopConfirmation } from './codex-command-receipts.js';
import { codexStateHome, pidAlive, sessionFile, sessionKey, sessionsDir, withSessionLaunch } from './codex-session.js';

function hasRecord(ref: string, env = process.env) {
  try {
    lstatSync(sessionFile(ref, env));
    return true;
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException;
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function deadHolderRecord(record: NativeRecord | null | undefined) {
  return !pidAlive(record?.holderPid) && !pidAlive(record?.appPid);
}

function records() {
  const result: NativeRecord[] = [];
  let names;
  try {
    names = readdirSync(sessionsDir());
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException;
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    let record: NativeRecord;
    try {
      record = JSON.parse(readFileSync(path.join(sessionsDir(), name), 'utf8'));
    } catch {
      throw new GateError('native registry is unreadable; task close cannot prove owned work idle');
    }
    result.push(record);
  }
  return result;
}

function confirmed(proof: NativeStopProof, env: NodeJS.ProcessEnv) {
  const expected = path.join(
    codexStateHome(env),
    'receipts',
    sessionKey(proof.ref),
    sessionKey(proof.launchId) + '.jsonl',
  );
  return proof.receiptFile === expected && readStopConfirmation(expected, proof).ok && deadHolderRecord(proof);
}

export const codexLifecycle = { hasRecord, confirmed, withSessionLaunch, records, deadHolderRecord, sessionFile };
