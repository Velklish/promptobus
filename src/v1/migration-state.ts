// Read-only store migration marker inspection shared by engine open and host integration.
// [reference/01-overview.md](../../docs/reference/01-overview.md)
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './layout.js';

export type StoreMigrationReason = 'migrating-dir' | 'migrating-lock' | 'migrating-marker';

export type StoreMigrationState =
  | { status: 'ok'; home: string }
  | { status: 'unfinished-migration'; home: string; marker: string; reason: StoreMigrationReason };

const MIGRATING_DIR_NAME = `${ROOT_DIR}.migrating`;
const MIGRATING_LOCK_NAME = `${ROOT_DIR}.migrating.lock`;
const MIGRATING_MARKER_NAME = 'migrating.json';

function entryPresent(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function physicalPathOf(lexical: string): string {
  let existing = lexical;
  const tail: string[] = [];
  while (!entryPresent(existing) && existing !== path.dirname(existing)) {
    tail.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  try {
    return path.join(realpathSync(existing), ...tail);
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return lexical;
    throw error;
  }
}

/** Inspects a store home for unfinished conversion markers without opening or mutating disk state. */
export function inspectStoreMigrationState(home: string): StoreMigrationState {
  const lexical = path.resolve(home);
  const physical = physicalPathOf(lexical);
  for (const absolute of new Set([lexical, physical])) {
    const name = path.basename(absolute);
    if (name === MIGRATING_DIR_NAME) {
      return { status: 'unfinished-migration', home: lexical, marker: absolute, reason: 'migrating-dir' };
    }
    if (name === MIGRATING_LOCK_NAME) {
      return { status: 'unfinished-migration', home: lexical, marker: absolute, reason: 'migrating-lock' };
    }
    if (name === ROOT_DIR) {
      const migratingDir = `${absolute}.migrating`;
      if (entryPresent(migratingDir)) {
        return { status: 'unfinished-migration', home: lexical, marker: migratingDir, reason: 'migrating-dir' };
      }
      const migratingLock = `${absolute}.migrating.lock`;
      if (entryPresent(migratingLock)) {
        return { status: 'unfinished-migration', home: lexical, marker: migratingLock, reason: 'migrating-lock' };
      }
    }
    const marker = path.join(absolute, MIGRATING_MARKER_NAME);
    if (entryPresent(marker)) {
      return { status: 'unfinished-migration', home: lexical, marker, reason: 'migrating-marker' };
    }
  }
  return { status: 'ok', home: lexical };
}
