import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../dist/fs/atomic.js';
import { readTask } from '../dist/bus/store.js';

export const OBSERVATION_DIRECTORY = 'promptobus-observations';

export class UnsupportedObservation extends Error {}

type Origin = { threadId: string; storage: string; protocol: 'native'; nativeVersion: 1 | 2 };
export type ObservationEvent = { type: string; turnId?: string } & Record<string, unknown>;
type ObservationFrame = { events: ObservationEvent[]; stoppedLaunchId?: string };

export function bbObservationFields(env = process.env): { bbObservation?: Origin } {
  const threadId = env.BB_THREAD_ID;
  const storage = env.BB_THREAD_STORAGE;
  if (env.BB_NATIVE_OBSERVATION !== '1') return {};
  if (!threadId || !/^thr_[a-z0-9]+$/.test(threadId) || !storage || !path.isAbsolute(storage)) return {};
  if (path.basename(storage) !== threadId || !env.BB_PROJECT_ID || !env.BB_ENVIRONMENT_ID) return {};
  const nativeVersion = env.BB_NATIVE_OBSERVATION_VERSION === '2' ? 2 : 1;
  return { bbObservation: { threadId, storage, protocol: 'native', nativeVersion } };
}

export function openObservedSession(
  home: string | null | undefined,
  task: string | null | undefined,
  driver: 'codex' | 'opencode',
  nativeSessionId: string,
  title: string,
) {
  if (!home || !task || !nativeSessionId) return null;
  let root = readTask(home, task);
  while (root.parent) root = readTask(home, root.parent);
  const origin = root.adapter.bbObservation as Partial<Origin> | undefined;
  if (origin === undefined) return null;
  if (
    !origin?.threadId ||
    !/^thr_[a-z0-9]+$/.test(origin.threadId) ||
    typeof origin.storage !== 'string' ||
    !path.isAbsolute(origin.storage) ||
    path.basename(origin.storage) !== origin.threadId ||
    origin.protocol !== 'native' ||
    (origin.nativeVersion !== 1 && origin.nativeVersion !== 2)
  )
    throw new UnsupportedObservation(
      'Unsupported BB observation origin: expected thread storage and native version 1 or 2',
    );
  const nativeVersion = origin.nativeVersion;
  const sourceKey = createHash('sha256')
    .update(JSON.stringify([origin.threadId, driver, nativeSessionId]))
    .digest('hex');
  const rootFolder = path.join(origin.storage, OBSERVATION_DIRECTORY);
  const folder = path.join(rootFolder, sourceKey);
  const file = path.join(folder, 'source.json');
  mkdirSync(rootFolder, { recursive: true, mode: 0o700 });
  if (!lstatSync(rootFolder).isDirectory()) throw new Error('Invalid observation directory');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw new Error('Invalid observation source directory');
  const frameNames = () => readdirSync(folder).filter((name) => /^\d+\.json$/.test(name));
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    if (frameNames().length) throw new UnsupportedObservation('Missing observation header');
    writeJsonAtomic(
      file,
      { version: 1, sourceKey, nativeSessionId, driver, title: title.slice(0, 512) },
      { mode: 0o600 },
    );
  }
  function readRecord(filename: string) {
    if (!lstatSync(filename, { throwIfNoEntry: false })?.isFile())
      throw new UnsupportedObservation('Invalid observation record');
    try {
      return JSON.parse(readFileSync(filename, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw new UnsupportedObservation('Invalid observation JSON');
      throw error;
    }
  }
  const framePath = (index: number) => path.join(folder, `${index}.json`);
  const accepts = (event: ObservationEvent) => {
    if (driver === 'codex')
      return (
        event?.type === 'codex/notification' ||
        event?.type === 'codex/steer' ||
        (nativeVersion === 2 && event?.type === 'codex/turn/response')
      );
    return (
      event?.type === 'opencode/turn/started' ||
      event?.type === 'opencode/update' ||
      (event?.type === 'opencode/turn/completed' && (nativeVersion === 2 || event.idleId === undefined))
    );
  };
  const readFrame = (index: number): ObservationFrame => {
    const data = readRecord(framePath(index)) as ObservationFrame;
    if (
      !Array.isArray(data?.events) ||
      Object.keys(data).some((key) => key !== 'events' && key !== 'stoppedLaunchId') ||
      (data.stoppedLaunchId !== undefined && (typeof data.stoppedLaunchId !== 'string' || !data.stoppedLaunchId)) ||
      !data.events.every(accepts)
    )
      throw new UnsupportedObservation(`Unsupported ${driver} observation frame ${index}`);
    return data;
  };
  const directoryVersion = () => lstatSync(folder, { bigint: true }).ctimeNs;
  let checkedVersion: bigint | undefined;
  let frame = 0;
  let finalLaunch: string | undefined;
  const refresh = () => {
    const saved = readRecord(file);
    if (
      saved?.version !== 1 ||
      typeof saved.title !== 'string' ||
      !saved.title ||
      saved.title.length > 512 ||
      saved.driver !== driver ||
      saved.sourceKey !== sourceKey ||
      saved.nativeSessionId !== nativeSessionId
    )
      throw new UnsupportedObservation('Unsupported or mismatched observation header');
    const version = directoryVersion();
    if (version === checkedVersion) return;
    const names = frameNames();
    if (
      names.length < frame ||
      names.some((name) => !/^(0|[1-9]\d*)\.json$/.test(name) || Number.parseInt(name, 10) >= names.length)
    )
      throw new UnsupportedObservation('Invalid observation frame sequence');
    while (frame < names.length) {
      finalLaunch = readFrame(frame).stoppedLaunchId;
      frame++;
    }
    checkedVersion = version;
  };
  refresh();
  const append = (fileEvents: readonly ObservationEvent[], stoppedLaunchId?: string) => {
    if (!fileEvents.length && !stoppedLaunchId) return true;
    try {
      refresh();
      if (!fileEvents.every(accepts)) throw new UnsupportedObservation(`Unsupported ${driver} observation event`);
      writeJsonAtomic(framePath(frame), { events: fileEvents, stoppedLaunchId }, { mode: 0o600 });
      checkedVersion = directoryVersion();
      frame += 1;
      finalLaunch = stoppedLaunchId;
      return true;
    } catch (error) {
      if (error instanceof UnsupportedObservation) throw error;
      process.stderr.write(`Promptobus could not record the ${driver} observation: ${String(error)}\n`);
      return false;
    }
  };
  function* history(): Generator<ObservationEvent> {
    refresh();
    for (let index = 0; index < frame; index++) {
      yield* readFrame(index).events;
    }
  }
  const isFinished = (launchId: string) => {
    refresh();
    return finalLaunch === launchId;
  };
  return Object.assign(append, { file, history, isFinished, nativeVersion });
}

export function bufferObservation(append: (events: ObservationEvent[]) => boolean) {
  const pending: ObservationEvent[] = [];
  let retry: NodeJS.Timeout | undefined;
  const flush = () => {
    if (retry) clearTimeout(retry);
    retry = undefined;
    if (!pending.length || append(pending)) {
      pending.length = 0;
      return true;
    }
    retry = setTimeout(flush, 400);
    retry.unref();
    return false;
  };
  return Object.assign(
    (events: ObservationEvent[]) => {
      if (!events.length) return;
      pending.push(...events);
      if (!retry) flush();
    },
    { flush },
  );
}
