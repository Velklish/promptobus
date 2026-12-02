import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import {
  observationChunkBytes,
  observationDirectory,
  observationHeader,
  type SessionFeed,
  type SessionFeedInput,
} from './session-feed.js';

function readPart(file: string, offset: number, limit: number) {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || offset >= info.size) return null;
    const bytes = Buffer.allocUnsafe(Math.min(info.size - offset, limit));
    const length = readSync(fd, bytes, 0, bytes.length, offset);
    return { bytes: bytes.subarray(0, length), complete: offset + length === info.size };
  } finally {
    closeSync(fd);
  }
}

export function readSessionFeed({ storageRootPath, positions, parked = [] }: SessionFeedInput): SessionFeed {
  const root = path.join(storageRootPath, observationDirectory);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const entries: SessionFeed = [];
  const excluded = new Set(parked);
  for (const sourceKey of readdirSync(root).sort()) {
    if (entries.length >= 8) break;
    if (excluded.has(sourceKey) || !/^[a-f0-9]{64}$/.test(sourceKey)) continue;
    const folder = path.join(root, sourceKey);
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
    const headerPart = readPart(path.join(folder, 'source.json'), 0, 4096);
    if (!headerPart?.complete) continue;
    let header;
    try {
      header = observationHeader.safeParse(JSON.parse(headerPart.bytes.toString('utf8')));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!header.success || header.data.sourceKey !== sourceKey) continue;
    const next = { ...(positions[sourceKey] ?? { frame: 0, offset: 0 }) };
    const chunks: SessionFeed[number]['chunks'] = [];
    let remaining = observationChunkBytes;
    while (remaining > 0 && chunks.length < 128) {
      const part = readPart(path.join(folder, `${next.frame}.json`), next.offset, remaining);
      if (!part?.bytes.length) break;
      chunks.push({ data: part.bytes.toString('base64'), complete: part.complete });
      remaining -= part.bytes.length;
      if (part.complete) {
        next.frame += 1;
        next.offset = 0;
      } else {
        next.offset += part.bytes.length;
        break;
      }
    }
    if (chunks.length || !(sourceKey in positions)) entries.push({ ...header.data, chunks, next });
  }
  return entries;
}
