import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../dist/fs/atomic.js';
import { readTask } from '../dist/v1/store.js';

export const OBSERVATION_DIRECTORY = 'promptobus-observations';

export type ObservationProtocol = 'legacy' | 'native';
type Origin = { threadId: string; storage: string; protocol?: ObservationProtocol; nativeVersion?: 1 | 2 };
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
  if (
    !origin?.threadId ||
    !/^thr_[a-z0-9]+$/.test(origin.threadId) ||
    typeof origin.storage !== 'string' ||
    !path.isAbsolute(origin.storage) ||
    path.basename(origin.storage) !== origin.threadId
  )
    return null;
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
  const header = lstatSync(file, { throwIfNoEntry: false });
  if (!header) {
    writeJsonAtomic(
      file,
      { version: 1, sourceKey, nativeSessionId, driver, title: title.slice(0, 512) },
      { mode: 0o600 },
    );
  } else if (!header?.isFile()) {
    throw new Error('Invalid observation header');
  }
  let frame = 0;
  for (const name of readdirSync(folder)) {
    if (/^\d+\.json$/.test(name)) frame = Math.max(frame, Number.parseInt(name, 10) + 1);
  }
  const framePath = (index: number) => path.join(folder, `${index}.json`);
  const refresh = () => {
    while (lstatSync(framePath(frame), { throwIfNoEntry: false })) frame += 1;
  };
  const readFrame = (index: number): ObservationFrame => {
    const data = JSON.parse(readFileSync(framePath(index), 'utf8')) as ObservationFrame | ObservationEvent[];
    return Array.isArray(data) ? { events: data } : data;
  };
  const currentOrigin = bbObservationFields().bbObservation;
  const usesCurrentOrigin = currentOrigin?.threadId === origin.threadId && currentOrigin.storage === origin.storage;
  const native = origin.protocol === 'native' || usesCurrentOrigin;
  const nativeVersion: 1 | 2 =
    origin.nativeVersion === 2 || (usesCurrentOrigin && currentOrigin.nativeVersion === 2) ? 2 : 1;
  // Early native builds did not store their negotiated protocol in the task.
  let protocol: ObservationProtocol = native ? 'native' : 'legacy';
  if (!native) {
    for (let index = frame - 1; index >= 0; index--) {
      if (readFrame(index).events.some((event) => /^(codex|opencode)\//.test(event.type))) {
        protocol = 'native';
        break;
      }
    }
  }
  let checkedFrame = 0;
  let finalLaunch: string | undefined;
  const append = (fileEvents: readonly ObservationEvent[], stoppedLaunchId?: string) => {
    if (!fileEvents.length && !stoppedLaunchId) return true;
    try {
      refresh();
      writeJsonAtomic(framePath(frame), { events: fileEvents, stoppedLaunchId }, { mode: 0o600 });
      frame += 1;
      checkedFrame = frame;
      finalLaunch = stoppedLaunchId;
      return true;
    } catch (error) {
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
    if (frame !== checkedFrame) {
      finalLaunch = readFrame(frame - 1).stoppedLaunchId;
      checkedFrame = frame;
    }
    return finalLaunch === launchId;
  };
  return Object.assign(append, { file, history, isFinished, protocol, nativeVersion });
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
