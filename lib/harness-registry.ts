import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { GateError, pidAlive } from '../dist/index.js';
import { writeJsonAtomic } from '../dist/fs/atomic.js';
import type { LibDriver } from './driver-runtime.js';
import { recordOf } from './service-state.js';
import { harnessStateHome } from './harness-home.js';
import { provenanceFromRecord, provenanceLine } from './provenance.js';

export interface HarnessSessionRecord {
  ref: string;
  provenance?: string | null;
  mechanismPath?: string | null;
  mechanismPathIssue?: string | null;
  mechanismVersion?: string | null;
  packagePath?: string | null;
  packageVersion?: string | null;
  packageIssue?: string | null;
  hostVersion?: string | null;
  binaryPath?: string | null;
  binaryVersion?: string | null;
  bin?: string | null;
  [key: string]: unknown;
}
export interface RegistryObservation<T> {
  complete: boolean;
  absent: boolean;
  records: T[];
  issues: string[];
}
interface RegistryOptions<T extends HarnessSessionRecord> {
  harness?: string;
  sidecars?: (ref: string, env: NodeJS.ProcessEnv) => string[];
  onDrop?: (record: T, env: NodeJS.ProcessEnv) => void;
}

export function sessionKey(ref: unknown) {
  const flat = String(ref ?? '');
  const head = flat
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .toLowerCase();
  const hash = createHash('sha1').update(flat).digest('hex').slice(0, 12);
  return head ? `${head}-${hash}` : hash;
}

export function createHarnessRegistry<T extends HarnessSessionRecord = HarnessSessionRecord>({
  harness,
  sidecars = () => [],
  onDrop = () => {},
}: RegistryOptions<T> = {}) {
  if (!harness) throw new TypeError('harness registry needs a harness name');

  const stateHome = (env = process.env) => harnessStateHome(harness, env);
  const sessionsDir = (env = process.env) => path.join(stateHome(env), 'sessions');
  const sessionFile = (ref: string, env = process.env) => path.join(sessionsDir(env), `${sessionKey(ref)}.json`);

  function readSession(ref: string, env = process.env): T | null {
    try {
      return JSON.parse(readFileSync(sessionFile(ref, env), 'utf8'));
    } catch (e) {
      if (e instanceof GateError) throw e;
      return null;
    }
  }

  function writeSession(record: T, env = process.env) {
    mkdirSync(sessionsDir(env), { recursive: true, mode: 0o700 });
    const { provenance, ...rest } = record;
    return writeJsonAtomic(
      sessionFile(record.ref, env),
      {
        provenance: provenance ?? provenanceLine(provenanceFromRecord(record)),
        ...rest,
      },
      { mode: 0o600 },
    );
  }

  function patchSession(ref: string, patch: Partial<T>, env = process.env) {
    const was = readSession(ref, env);
    if (!was) return null;
    return writeSession({ ...was, ...patch }, env);
  }

  function dropSession(ref: string, env = process.env) {
    const record = readSession(ref, env);
    for (const file of sidecars(ref, env)) {
      rmSync(file, { force: true });
    }
    if (record) onDrop(record, env);
    rmSync(sessionFile(ref, env), { force: true });
  }

  function scanSessions(env = process.env): RegistryObservation<T> {
    let names;
    try {
      names = readdirSync(sessionsDir(env));
    } catch (e) {
      if (e instanceof GateError) throw e;
      const absent = (e as NodeJS.ErrnoException).code === 'ENOENT';
      return {
        complete: absent,
        absent,
        records: [],
        issues: absent ? [] : [`${sessionsDir(env)}: ${(e as Error).message}`],
      };
    }
    const records: T[] = [],
      issues: string[] = [];
    for (const name of names.filter((name) => name.endsWith('.json'))) {
      const file = path.join(sessionsDir(env), name);
      try {
        const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (
          !record ||
          typeof record !== 'object' ||
          Array.isArray(record) ||
          typeof (record as T).ref !== 'string' ||
          !(record as T).ref.trim() ||
          sessionFile((record as T).ref, env) !== file
        )
          throw new Error('invalid session record or ref');
        const row = record as T;
        if (
          ['holderPid', 'appPid', 'panePid'].some(
            (key) =>
              row[key] !== undefined && row[key] !== null && (!Number.isSafeInteger(row[key]) || Number(row[key]) <= 0),
          ) ||
          ['codexHome', 'recordPath', 'threadId', 'chatId', 'sessionId', 'sessionName', 'state', 'launchId'].some(
            (key) => row[key] !== undefined && row[key] !== null && typeof row[key] !== 'string',
          )
        )
          throw new Error('invalid session observation fields');
        records.push(record as T);
      } catch (error) {
        issues.push(`${file}: ${(error as Error).message}`);
      }
    }
    return { complete: issues.length === 0, absent: false, records, issues };
  }

  function registrySessions(env = process.env): T[] {
    return scanSessions(env).records;
  }

  return {
    harness,
    stateHome,
    sessionsDir,
    sessionKey,
    sessionFile,
    readSession,
    writeSession,
    patchSession,
    dropSession,
    registrySessions,
    scanSessions,
    pidAlive,
  };
}

export function observeRegistryRef(
  driver: LibDriver,
  harness: string,
  ref: string,
  env: NodeJS.ProcessEnv,
  primary: string | null,
) {
  let nativeId: string | null = null,
    launchId: string | null = null,
    settled = false;
  const scan = createHarnessRegistry({ harness }).scanSessions(env);
  if (!scan.complete) return { state: 'unknown', nativeId };
  let record = scan.records.find((r) => r.ref === ref);
  const pointer = primary ?? (typeof record?.recordPath === 'string' ? record.recordPath : null);
  if (pointer) {
    try {
      const raw: unknown = JSON.parse(readFileSync(pointer, 'utf8'));
      if (!recordOf(raw) || raw.ref !== ref) return { state: 'unknown', nativeId };
      if (record?.launchId && record.launchId !== raw.launchId) return { state: 'unknown', nativeId };
      record = raw as typeof record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'unknown', nativeId };
    }
  }
  if (record) {
    launchId = typeof record.launchId === 'string' ? record.launchId : null;
    const ids = [record.threadId, record.chatId, record.sessionId];
    for (const witness of [record.nativeAdmission, record.nativeStartEvidence, record.nativeAdmissionEvidence]) {
      if (witness == null) continue;
      if (!recordOf(witness) || (witness.launchId != null && witness.launchId !== launchId))
        return { state: 'unknown', nativeId, launchId };
      ids.push(witness.nativeId);
    }
    const id = ids.find((value) => value != null) ?? record.sessionName;
    if ((id != null && typeof id !== 'string') || ids.some((value) => value != null && value !== id))
      return { state: 'unknown', nativeId, launchId };
    nativeId = typeof id === 'string' && id ? id : null;
    if (driver.reservationRecordState?.(record) === 'unknown') return { state: 'unknown', nativeId, launchId };
    for (const field of ['holderPid', 'appPid', 'panePid']) {
      const pid = record[field];
      if (pid !== undefined && pid !== null && (!Number.isSafeInteger(pid) || Number(pid) <= 0))
        return { state: 'unknown', nativeId, launchId };
      if (pidAlive(pid as number)) return { state: 'alive', nativeId, launchId };
    }
    if (record.nativeCreationPending) return { state: 'unknown', nativeId, launchId };
    settled =
      Number.isSafeInteger(record.holderPid) &&
      Number(record.holderPid) > 0 &&
      Number.isSafeInteger(record.appPid) &&
      Number(record.appPid) > 0;
  }

  return { state: record ? undefined : driver.reservationRecordState?.(), nativeId, launchId, settled };
}
