import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { processIdentity, processRecord, processState, readPrivate } from '../lib/service-state.js';
import { MIN_AGE_MS } from '../scripts/canary-runs.mjs';
import { testSocketParent } from './test-socket-parent.mjs';

export { testSocketParent };

export const SERVICE_TEST_PREFIXES = Object.freeze([
  'pb-admission-',
  'pb-bb-next-',
  'pb-br-',
  'pb-claude-genesis-',
  'pb-close-',
  'pb-codex-service-',
  'pb-cur-http-',
  'pb-default-',
  'pb-exec-',
  'pb-host-consumer-',
  'pb-integrity-',
  'pb-managed-stores-',
  'pb-native-file-',
  'pb-native-start-',
  'pb-owned-service-',
  'pb-recovery-',
  'pb-resume-',
  'pb-retirement-',
  'pb-root-',
  'pb-root-profile-',
  'pb-service-stores-',
  'pb-stores-',
  'pb-transition-',
  'pbcur-fixture-',
  'pbsvc-',
]);
export const LIVE_SERVICE_PREFIXES = Object.freeze(['pbcur-', 'pbmix-']);
export const SERVICE_FIXTURE_OWNER = '.promptobus-service-fixture.json';

export function needsServiceCleanup(directory) {
  try {
    return readdirSync(directory).some((name) => name !== SERVICE_FIXTURE_OWNER);
  } catch {
    return true;
  }
}

export function makeServiceTestDirectory(prefix, subdirectory = '', { temporary, fallback } = {}) {
  const suite = SERVICE_TEST_PREFIXES.includes(prefix);
  if (!suite && !LIVE_SERVICE_PREFIXES.includes(prefix))
    throw new Error(`Unregistered service fixture prefix: ${prefix}`);
  const socketName = path.join(subdirectory, '0'.repeat(24) + '.sock');
  const parent = testSocketParent(prefix, socketName, temporary, fallback);
  if (!suite || !process.getuid) return mkdtempSync(path.join(parent, prefix));

  while (true) {
    // The staging name is never returned to a fixture consumer.
    const staged = mkdtempSync(path.join(parent, `.${prefix}`));
    const directory = path.join(parent, path.basename(staged).slice(1));
    const { dev, ino } = lstatSync(staged);
    const owner = { schemaVersion: 2, dev, ino, process: processIdentity(process.pid) };
    const marker = path.join(staged, SERVICE_FIXTURE_OWNER);
    writeFileSync(marker, JSON.stringify({ ...owner, directory: staged, phase: 'staging' }), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST' || !directoryIdMatches(owner, lstatSync(staged))) throw error;
      unlinkSync(marker);
      rmdirSync(staged);
      continue;
    }
    renameSync(staged, directory);
    writeFileSync(
      path.join(directory, SERVICE_FIXTURE_OWNER),
      JSON.stringify({ ...owner, directory, phase: 'published' }),
    );
    return directory;
  }
}

const directoryIdMatches = (a, b) => a.dev === b.dev && a.ino === b.ino;
const privateDirectory = (entry) => entry.isDirectory() && entry.uid === process.getuid() && !(entry.mode & 0o077);
const trustedRoot = (entry) =>
  entry.isDirectory() &&
  (entry.uid === 0 || entry.uid === process.getuid()) &&
  (!(entry.mode & 0o022) || Boolean(entry.mode & 0o1000));
const processExited = (value) => {
  const identity = processRecord(value);
  return identity !== null && processState(identity) === 'dead';
};
function abandonedStage(directory, original, identity) {
  if (!privateDirectory(identity) || readdirSync(directory).join() !== SERVICE_FIXTURE_OWNER) return false;
  const file = path.join(directory, SERVICE_FIXTURE_OWNER);
  if (!lstatSync(file).isFile()) return false;
  const owner = readPrivate(file);
  return (
    owner?.schemaVersion === 2 &&
    owner.phase === 'staging' &&
    owner.directory === original &&
    directoryIdMatches(owner, identity) &&
    processExited(owner.process)
  );
}

function removeAbandonedStage(original, identity) {
  const quarantine = mkdtempSync(path.join(path.dirname(original), '.q-'));
  const isolated = path.join(quarantine, 'd');
  // Only this private name is removed; the public name may already belong to another generation.
  let retained = false;
  let outcome;
  try {
    renameSync(original, isolated);
    retained = true;
    const entry = lstatSync(isolated);
    if (!directoryIdMatches(identity, entry) || !abandonedStage(isolated, original, entry)) {
      return { retained: isolated, reason: 'staging generation or contents changed' };
    }
    unlinkSync(path.join(isolated, SERVICE_FIXTURE_OWNER));
    rmdirSync(isolated);
    retained = false;
    outcome = { removed: true };
  } catch (error) {
    outcome = { ...(retained ? { retained: isolated } : {}), reason: error.code || error.message };
  }
  try {
    if (!retained) rmdirSync(quarantine);
  } catch (error) {
    outcome.cleanup = `${quarantine}: ${error.code || error.message}`;
  }
  return outcome;
}

export function sweepTestServiceHomes(root, { now = Date.now(), refused = [], held = [], published = held } = {}) {
  if (!process.getuid) return [];
  let dir, names, rootEntry;
  try {
    dir = realpathSync(root);
    rootEntry = lstatSync(dir);
    if (!trustedRoot(rootEntry)) {
      refused.push(`${root}: unsafe sweep root`);
      return [];
    }
    names = readdirSync(dir);
  } catch (error) {
    refused.push(`${root}: ${error.code || error.message}`);
    return [];
  }
  const swept = [];
  for (const name of names) {
    const staging = name.startsWith('.');
    const allocation = staging ? name.slice(1) : name;
    if (
      !SERVICE_TEST_PREFIXES.some(
        (prefix) => allocation.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(allocation.slice(prefix.length)),
      )
    )
      continue;
    const full = path.join(dir, name);
    let entry, fd;
    try {
      entry = lstatSync(full);
      if (!entry.isDirectory() || now - entry.mtimeMs < MIN_AGE_MS) continue;
      // Production admission does not share a fixture-root lock; never move a published home.
      if (!staging) {
        published.push(name);
        continue;
      }
      if (!privateDirectory(entry)) {
        held.push(name);
        continue;
      }
      fd = openSync(full, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const identity = fstatSync(fd);
      if (
        !directoryIdMatches(entry, identity) ||
        now - identity.mtimeMs < MIN_AGE_MS ||
        !abandonedStage(full, full, identity)
      ) {
        held.push(name);
        continue;
      }
      if (!directoryIdMatches(rootEntry, lstatSync(dir))) {
        refused.push(`${dir}: sweep root changed`);
        break;
      }
      const outcome = removeAbandonedStage(full, identity);
      if (outcome.cleanup) refused.push(outcome.cleanup);
      if (outcome.removed) swept.push(name);
      else if (outcome.retained) held.push(`${name}: preserved at ${outcome.retained} (${outcome.reason})`);
      else refused.push(`${full}: ${outcome.reason}`);
    } catch (error) {
      if (entry || error.code !== 'ENOENT') held.push(name);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return swept.sort();
}
