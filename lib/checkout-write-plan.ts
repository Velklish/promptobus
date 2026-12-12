import { PROC_MAX_OUTPUT } from './exec.js';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GateError } from '../dist/index.js';
import type { HostLaunchPreparation, LaunchFile } from '../dist/index.js';
import { applyGitExclude, inspectGitExclude } from './git-exclude.js';
import type { GitExcludeRule } from './git-exclude.js';
import { assertSelectedNativeFiles } from './native-participant-context.js';
import { GIT_NET_TIMEOUT_MS, runProc, warn } from './util.js';

export interface PathIdentitySnapshot {
  path: string;
  exists: boolean;
  isSymbolicLink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  dev: string | null;
  ino: string | null;
  linkTarget: string | null;
}

export interface StrictPreparationSnapshot {
  preparation: Extract<HostLaunchPreparation, { status: 'prepared' }>;
  checkoutIdentity: { dev: string; ino: string };
  managedSnapshots: readonly PathIdentitySnapshot[];
}

export interface StrictWriteContext {
  snapshot: StrictPreparationSnapshot;
  priorLayer?: Record<string, unknown> | null;
  extraCheckoutPaths?: readonly string[];
}

const toPosix = (value: string) => value.split(path.sep).join('/');
const insideOrEqual = (parent: string, child: string) => child === parent || child.startsWith(`${parent}${path.sep}`);

export function pathDigest(at: string): string | null {
  let stat;
  try {
    stat = lstatSync(at);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const hash = createHash('sha256');
  if (stat.isSymbolicLink()) hash.update(`link:${readlinkSync(at)}`);
  else if (stat.isDirectory()) {
    hash.update('directory');
    for (const name of readdirSync(at).sort()) {
      hash.update(name);
      hash.update(pathDigest(path.join(at, name)) ?? 'missing');
    }
  } else if (stat.isFile()) {
    hash.update('file');
    hash.update(readFileSync(at));
  } else hash.update(`other:${stat.mode}`);
  return hash.digest('hex');
}

// A launch file merged over a tracked path may match the index blob (`git hash-object` handles eol).
export function holdsTrackedBlob(file: LaunchFile, worktreePath: string): boolean {
  if (file.tracked === undefined) return false;
  try {
    if (!lstatSync(file.path).isFile()) return false;
  } catch {
    return false;
  }
  const rel = toPosix(path.relative(worktreePath, file.path));
  const indexed = runProc('git', ['-C', worktreePath, 'rev-parse', '--verify', '-q', `:${rel}`], {
    encoding: 'utf8',
    timeout: GIT_NET_TIMEOUT_MS,
    maxBuffer: PROC_MAX_OUTPUT,
  });
  const working = runProc('git', ['-C', worktreePath, 'hash-object', `--path=${rel}`, '--', rel], {
    encoding: 'utf8',
    timeout: GIT_NET_TIMEOUT_MS,
    maxBuffer: PROC_MAX_OUTPUT,
  });
  return (
    indexed.status === 0 &&
    working.status === 0 &&
    String(indexed.stdout ?? '').trim() === String(working.stdout ?? '').trim()
  );
}

export function verifyPhysicalTarget(
  rawPath: string,
  {
    allowLeafSymlink = false,
    allowMissing = true,
    requireCanonicalAncestors = true,
  }: { allowLeafSymlink?: boolean; allowMissing?: boolean; requireCanonicalAncestors?: boolean } = {},
): PathIdentitySnapshot {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0') || !path.isAbsolute(rawPath)) {
    throw new GateError(`Launch path requires a valid absolute path: ${String(rawPath)}`);
  }
  const resolved = path.resolve(rawPath);
  if (requireCanonicalAncestors && resolved !== rawPath) {
    throw new GateError(`Launch path must be canonical: ${rawPath}`);
  }
  try {
    const stat = lstatSync(resolved, { bigint: true });
    if (stat.isSymbolicLink()) {
      if (!allowLeafSymlink) {
        throw new GateError(`Launch path refuses a symbolic link: ${rawPath}`);
      }
      const parent = path.dirname(resolved);
      const parentStat = lstatSync(parent);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        throw new GateError(`Launch path parent is not a physical directory: ${parent}`);
      }
      if (requireCanonicalAncestors && realpathSync(parent) !== parent) {
        throw new GateError(`Launch path traverses an alias or symbolic link: ${parent}`);
      }
      return {
        path: resolved,
        exists: true,
        isSymbolicLink: true,
        isDirectory: false,
        isFile: false,
        dev: String(stat.dev),
        ino: String(stat.ino),
        linkTarget: readlinkSync(resolved),
      };
    }
    if (requireCanonicalAncestors && realpathSync(resolved) !== resolved) {
      throw new GateError(`Launch path traverses an alias or symbolic link: ${rawPath}`);
    }
    return {
      path: resolved,
      exists: true,
      isSymbolicLink: false,
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
      dev: String(stat.dev),
      ino: String(stat.ino),
      linkTarget: null,
    };
  } catch (error) {
    if (error instanceof GateError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new GateError(`Launch path cannot be inspected (${code ?? (error as Error).message}): ${rawPath}`);
    }
    if (!allowMissing) {
      throw new GateError(`Launch path does not exist: ${rawPath}`);
    }
  }
  const tail: string[] = [path.basename(resolved)];
  let parent = path.dirname(resolved);
  for (;;) {
    let ancStat;
    try {
      ancStat = lstatSync(parent);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const next = path.dirname(parent);
        if (next === parent) {
          throw new GateError(`Launch path has no existing directory ancestor: ${rawPath}`);
        }
        tail.push(path.basename(parent));
        parent = next;
        continue;
      }
      throw new GateError(`Launch path ancestor cannot be inspected (${code ?? (error as Error).message}): ${parent}`);
    }
    if (ancStat.isSymbolicLink()) {
      throw new GateError(`Launch path ancestor is a symbolic link: ${parent}`);
    }
    if (!ancStat.isDirectory()) {
      throw new GateError(`Launch path ancestor is not a directory: ${parent}`);
    }
    if (requireCanonicalAncestors && realpathSync(parent) !== parent) {
      throw new GateError(`Launch path traverses an alias or symbolic link: ${parent}`);
    }
    const physical = path.join(parent, ...tail.reverse());
    if (requireCanonicalAncestors && physical !== rawPath) {
      throw new GateError(`Launch path does not match canonical physical path: ${rawPath}`);
    }
    return {
      path: physical,
      exists: false,
      isSymbolicLink: false,
      isDirectory: false,
      isFile: false,
      dev: null,
      ino: null,
      linkTarget: null,
    };
  }
}

export function assertNonSymlinkCheckout(dir: string): string {
  const checked = verifyPhysicalTarget(dir, {
    allowLeafSymlink: false,
    allowMissing: false,
    requireCanonicalAncestors: true,
  });
  if (!checked.isDirectory) {
    throw new GateError(`Launch checkout is not a directory: ${dir}`);
  }
  return checked.path;
}

export function validateHostPreparation(
  preparation: Extract<HostLaunchPreparation, { status: 'prepared' }>,
  actualCheckout: string,
): StrictPreparationSnapshot {
  const checkout = assertNonSymlinkCheckout(actualCheckout);
  if (typeof preparation.checkout !== 'string' || !path.isAbsolute(preparation.checkout)) {
    throw new GateError('Launch preparation refused (checkout-mismatch): preparation checkout must be absolute');
  }
  const prepCheckout = verifyPhysicalTarget(preparation.checkout, {
    allowLeafSymlink: false,
    allowMissing: false,
    requireCanonicalAncestors: true,
  });
  if (!prepCheckout.isDirectory || prepCheckout.path !== checkout) {
    throw new GateError(
      `Launch preparation refused (checkout-mismatch): expected ${checkout}, got ${preparation.checkout}`,
    );
  }
  if (typeof preparation.contextRevision !== 'string' || !preparation.contextRevision.trim()) {
    throw new GateError('Launch preparation refused (policy-conflict): missing contextRevision');
  }
  if (typeof preparation.receiptId !== 'string' || !preparation.receiptId.trim()) {
    throw new GateError('Launch preparation refused (policy-conflict): missing receiptId');
  }
  if (!Array.isArray(preparation.managedPaths)) {
    throw new GateError('Launch preparation refused (policy-conflict): managedPaths must be an array');
  }
  const seen = new Set<string>();
  const managedSnapshots: PathIdentitySnapshot[] = [];
  for (const managed of preparation.managedPaths) {
    const verified = verifyPhysicalTarget(managed, {
      allowLeafSymlink: true,
      allowMissing: true,
      requireCanonicalAncestors: true,
    });
    if (!insideOrEqual(checkout, verified.path)) {
      throw new GateError(`Launch preparation refused (checkout-mismatch): managedPath escapes checkout: ${managed}`);
    }
    if (seen.has(verified.path)) {
      throw new GateError(`Launch preparation refused (policy-conflict): duplicate managedPath: ${managed}`);
    }
    seen.add(verified.path);
    managedSnapshots.push(verified);
  }
  if (preparation.blockedOptional !== undefined) {
    if (!Array.isArray(preparation.blockedOptional)) {
      throw new GateError('Launch preparation refused (policy-conflict): blockedOptional must be an array');
    }
    for (const entry of preparation.blockedOptional) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.resource !== 'string' ||
        !entry.resource.trim() ||
        typeof entry.code !== 'string' ||
        !entry.code.trim() ||
        typeof entry.detail !== 'string' ||
        !entry.detail.trim()
      ) {
        throw new GateError('Launch preparation refused (policy-conflict): invalid blockedOptional entry');
      }
    }
  }
  return {
    preparation,
    checkoutIdentity: { dev: prepCheckout.dev!, ino: prepCheckout.ino! },
    managedSnapshots,
  };
}

export function reportBlockedOptional(preparation: Extract<HostLaunchPreparation, { status: 'prepared' }>): void {
  for (const entry of preparation.blockedOptional ?? []) {
    warn(`skipped optional resource ${entry.resource} (${entry.code}): ${entry.detail}`);
  }
}

function sameIdentity(expected: PathIdentitySnapshot, actual: PathIdentitySnapshot): boolean {
  return (
    expected.exists === actual.exists &&
    expected.isSymbolicLink === actual.isSymbolicLink &&
    expected.isDirectory === actual.isDirectory &&
    expected.isFile === actual.isFile &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.linkTarget === actual.linkTarget
  );
}

function gitHasTrackedPath(checkout: string, rel: string): boolean {
  const listed = runProc('git', ['-c', 'core.quotePath=false', '-C', checkout, 'ls-files', '--', rel], {
    encoding: 'utf8',
    timeout: GIT_NET_TIMEOUT_MS,
    maxBuffer: PROC_MAX_OUTPUT,
  });
  return listed.status === 0 && String(listed.stdout ?? '').trim().length > 0;
}

function assertNoManagedOverlap(targetPath: string, managedPaths: readonly string[]): void {
  for (const managed of managedPaths) {
    if (insideOrEqual(managed, targetPath) || insideOrEqual(targetPath, managed)) {
      throw new GateError(`Driver launch write ${targetPath} conflicts with host managed path ${managed}`);
    }
  }
}

export function assertPreparationSnapshotCurrent(snapshot: StrictPreparationSnapshot): void {
  const checkout = snapshot.preparation.checkout;
  const currentCheckout = verifyPhysicalTarget(checkout, {
    allowLeafSymlink: false,
    allowMissing: false,
    requireCanonicalAncestors: true,
  });
  if (
    !currentCheckout.isDirectory ||
    currentCheckout.dev !== snapshot.checkoutIdentity.dev ||
    currentCheckout.ino !== snapshot.checkoutIdentity.ino
  ) {
    throw new GateError(`Launch refused (checkout-mismatch): checkout changed before write: ${checkout}`);
  }
  for (const expectedManaged of snapshot.managedSnapshots) {
    const actualManaged = verifyPhysicalTarget(expectedManaged.path, {
      allowLeafSymlink: true,
      allowMissing: true,
      requireCanonicalAncestors: true,
    });
    if (!sameIdentity(expectedManaged, actualManaged)) {
      throw new GateError(
        `Launch refused (checkout-mismatch): managed path changed before write: ${expectedManaged.path}`,
      );
    }
  }
}

export function reconcileStrictWriteContext(files: readonly LaunchFile[], context: StrictWriteContext): void {
  const { snapshot, priorLayer, extraCheckoutPaths = [] } = context;
  const checkout = snapshot.preparation.checkout;
  assertPreparationSnapshotCurrent(snapshot);
  assertSelectedNativeFiles([...files]);
  const clearDirs = files.filter((file) => file.clearDirectory).map((file) => path.resolve(file.path));
  const managedPaths = snapshot.preparation.managedPaths;
  for (const file of files) {
    const isSubtreeWipe = Boolean(file.copyFrom || file.clearDirectory);
    const target = verifyPhysicalTarget(file.path, {
      allowLeafSymlink: false,
      allowMissing: true,
      requireCanonicalAncestors: true,
    });
    if (!isSubtreeWipe && target.exists && !target.isFile) {
      throw new GateError(`Driver launch file target is not a regular file: ${file.path}`);
    }
    if (isSubtreeWipe && target.exists && !target.isDirectory) {
      throw new GateError(`Driver launch directory target is not a directory: ${file.path}`);
    }
    if (!insideOrEqual(checkout, target.path)) continue;
    assertNoManagedOverlap(target.path, managedPaths);
    const rel = toPosix(path.relative(checkout, target.path));
    if (file.tracked === undefined) {
      if (gitHasTrackedPath(checkout, rel)) {
        throw new GateError(`Driver launch write ${target.path} refuses to overwrite tracked Git path ${rel}`);
      }
      const underClearDir = clearDirs.some((dir) => dir !== target.path && insideOrEqual(dir, target.path));
      if (target.exists && !underClearDir && !file.clearDirectory) {
        const emptySubtree = isSubtreeWipe && readdirSync(target.path).length === 0;
        const currentDigest = emptySubtree ? null : pathDigest(target.path);
        const formerDigest = priorLayer?.[rel] ?? null;
        if (currentDigest && currentDigest !== formerDigest) {
          throw new GateError(
            `Driver launch target ${target.path} already exists and does not match owned launch state`,
          );
        }
      }
    } else if (target.exists) {
      const currentDigest = pathDigest(target.path);
      const formerDigest = priorLayer?.[rel] ?? null;
      if (currentDigest !== formerDigest && !holdsTrackedBlob(file, checkout)) {
        throw new GateError(`Driver tracked launch file ${target.path} has local edits and is not owned by this lift`);
      }
    }
  }
  for (const extra of extraCheckoutPaths) {
    const target = verifyPhysicalTarget(extra, {
      allowLeafSymlink: false,
      allowMissing: true,
      requireCanonicalAncestors: true,
    });
    if (insideOrEqual(checkout, target.path)) {
      assertNoManagedOverlap(target.path, managedPaths);
    }
  }
}

function excludeKeyFor(rel: string): string {
  const hash = createHash('sha256').update(rel).digest('hex').slice(0, 12);
  const slug = rel
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 48);
  return slug ? `pb-${slug}-${hash}` : `pb-${hash}`;
}

export async function ensureStrictCheckoutGitExcludes(
  checkout: string,
  files: readonly LaunchFile[],
  extraRules: readonly GitExcludeRule[] = [],
): Promise<void> {
  const subtreeDirs = files
    .filter((file) => Boolean(file.copyFrom || file.clearDirectory) && insideOrEqual(checkout, path.resolve(file.path)))
    .map((file) => path.resolve(file.path));
  const rulesByPattern = new Map<string, { rule: GitExcludeRule; queryPath: string }>();
  for (const file of files) {
    if (file.tracked !== undefined) continue;
    const resolved = path.resolve(file.path);
    if (!insideOrEqual(checkout, resolved) || resolved === checkout) continue;
    const isSubtreeDir = Boolean(file.copyFrom || file.clearDirectory);
    if (!isSubtreeDir && subtreeDirs.some((dir) => dir !== resolved && insideOrEqual(dir, resolved))) continue;
    const rel = toPosix(path.relative(checkout, resolved));
    const pattern = isSubtreeDir ? `/${rel}/` : `/${rel}`;
    if (!rulesByPattern.has(pattern)) {
      rulesByPattern.set(pattern, {
        rule: { owner: 'promptobus', key: excludeKeyFor(pattern), pattern },
        queryPath: isSubtreeDir ? `${rel}/` : rel,
      });
    }
  }
  for (const rule of extraRules) {
    if (!rulesByPattern.has(rule.pattern)) {
      rulesByPattern.set(rule.pattern, {
        rule,
        queryPath: rule.pattern.replace(/^\//, '').replace(/\*/g, 'probe'),
      });
    }
  }
  if (rulesByPattern.size === 0) return;
  const entries = [...rulesByPattern.values()];
  const rules = entries.map((entry) => entry.rule);
  const inspected = await inspectGitExclude(checkout, rules);
  if (inspected.status === 'refused') {
    throw new GateError(`Launch refused (${inspected.code}): ${inspected.reason}`);
  }
  const changes = inspected.rules
    .filter((entry) => entry.before === 'absent')
    .map((entry) => ({ rule: entry.rule, expected: 'absent' as const, action: 'ensure' as const }));
  if (changes.length > 0) {
    const applied = await applyGitExclude(checkout, changes);
    if (applied.status === 'refused') {
      throw new GateError(`Launch refused (${applied.code}): ${applied.reason}`);
    }
  }
  for (const { queryPath, rule } of entries) {
    const checked = runProc(
      'git',
      ['-c', 'core.quotePath=false', '-C', checkout, 'check-ignore', '-v', '--', queryPath],
      {
        encoding: 'utf8',
        timeout: GIT_NET_TIMEOUT_MS,
        maxBuffer: PROC_MAX_OUTPUT,
      },
    );
    const matched =
      String(checked.stdout ?? '')
        .trim()
        .split('\t')[0] ?? '';
    const patternPart = /:\d+:([\s\S]*)$/.exec(matched)?.[1] ?? '';
    if (checked.status !== 0 || !patternPart || patternPart.startsWith('!')) {
      throw new GateError(
        `Launch refused (policy-conflict): Git exclude rule ${rule.pattern} leaves ${queryPath} visible in ${checkout}`,
      );
    }
  }
}

export function collectCheckoutLaunchLayer(
  files: readonly LaunchFile[],
  checkout: string,
): Record<string, string | null> {
  const layer: Record<string, string | null> = {};
  for (const file of files) {
    const resolved = path.resolve(file.path);
    if (!insideOrEqual(checkout, resolved) || resolved === checkout) continue;
    const rel = toPosix(path.relative(checkout, resolved));
    layer[rel] = pathDigest(resolved);
  }
  return layer;
}
