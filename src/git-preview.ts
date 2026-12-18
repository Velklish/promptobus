import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GateError } from './protocol.js';

const preview = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function withGitPreview<T>(work: () => T, baseEnv: NodeJS.ProcessEnv): T {
  return preview.run(baseEnv, work);
}

export function previewGitEnv(): NodeJS.ProcessEnv | undefined {
  const baseEnv = preview.getStore();
  if (!baseEnv) return undefined;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
  // GIT_CONFIG redirects only the config subcommand, which must inspect the same configuration as diff.
  delete env.GIT_CONFIG;
  return env;
}

export function previewGitArgs(args: readonly string[]): readonly string[] {
  return preview.getStore() ? ['--no-lazy-fetch', '-c', 'core.fsmonitor=false', ...args] : args;
}

export function previewGitRefusal(status: number | null, stderr: string | Buffer | null | undefined) {
  if (!preview.getStore() || status === 0 || !stderr) return;
  if (/unknown option:\s*`?--no-lazy-fetch\b/i.test(String(stderr)))
    return 'Git does not support --no-lazy-fetch; preview cannot prove that objects will stay local. Use Git 2.45 or newer';
  const missing =
    /(?:unable to read(?: tree)?|could not read|could not fetch|cannot read|bad object|failed to load tree with object id)\s+([0-9a-f]{64}|[0-9a-f]{40})\b/i;
  const oid = missing.exec(String(stderr))?.[1];
  if (oid) return `missing local Git object ${oid}; fetch the required objects before previewing again`;
}

export function checkPreviewGit(status: number | null, stderr: string | Buffer | null | undefined) {
  const refusal = previewGitRefusal(status, stderr);
  if (refusal) throw new GateError(refusal);
}

export function previewWorktreeGit(repo: string, { timeout, maxBuffer }: { timeout: number; maxBuffer: number }) {
  const read = (args: string[], input?: string) =>
    spawnSync('git', previewGitArgs(['-C', repo, ...args]), {
      env: previewGitEnv(),
      encoding: 'utf8',
      timeout,
      maxBuffer,
      input,
    });
  const refusal = (op: string, r: ReturnType<typeof read>) =>
    previewGitRefusal(r.status, r.stderr) ??
    `cannot verify external Git filters (${op}): ${r.error?.message ?? ((r.stderr ?? '').trim() || `exit ${r.status}`)}`;
  const layout = read([
    'rev-parse',
    '--path-format=absolute',
    '--absolute-git-dir',
    '--git-path',
    'index',
    '--git-path',
    'objects',
    '--git-path',
    'info/attributes',
    '--show-object-format',
  ]);
  if (layout.status !== 0) return { refusal: refusal('rev-parse', layout) };
  const [gitDir, index, objects, infoAttributes, format, ...extra] = layout.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (
    extra.length ||
    ![gitDir, index, objects, infoAttributes].every((file) => file && path.isAbsolute(file)) ||
    (format !== 'sha1' && format !== 'sha256')
  )
    return { refusal: 'cannot verify Git repository layout for a filter-free comparison' };

  const verifyInfoAttributes = () => {
    try {
      if (lstatSync(infoAttributes, { throwIfNoEntry: false }))
        return `review preview cannot preserve repository Git attributes from ${JSON.stringify(infoAttributes)}`;
    } catch (error) {
      return `review preview cannot verify repository Git attributes at ${JSON.stringify(infoAttributes)}: ${(error as NodeJS.ErrnoException).code}`;
    }
  };
  const unsupported = verifyInfoAttributes();
  if (unsupported) return { refusal: unsupported };

  const config = read([
    'config',
    '--includes',
    '-z',
    '--get-regexp',
    '^(filter\\..*\\.(clean|process)|core\\.(attributesfile|autocrlf|eol|safecrlf|filemode|symlinks)|attr\\.tree)$',
  ]);
  if (config.status !== 0 && (config.status !== 1 || config.stderr)) return { refusal: refusal('config', config) };
  const names = new Set<string>();
  const args: string[] = [];
  let attrTree: string | undefined;
  for (const entry of config.stdout.split('\0').filter(Boolean)) {
    const end = entry.indexOf('\n');
    const key = end === -1 ? entry : entry.slice(0, end);
    const driver = /^filter\.(.+)\.(?:clean|process)$/.exec(key)?.[1];
    if (driver) names.add(driver);
    else if (/^core\.(?:attributesfile|autocrlf|eol|safecrlf|filemode|symlinks)$/.test(key))
      args.push('-c', end === -1 ? key : `${key}=${entry.slice(end + 1)}`);
    else if (key === 'attr.tree') attrTree = end === -1 ? '' : entry.slice(end + 1);
    else return { refusal: 'cannot verify external Git filters: unexpected git config output' };
  }

  const rawAttrSource = preview.getStore()?.GIT_ATTR_SOURCE ?? attrTree;
  let resolvedAttrSource: string | undefined;
  if (rawAttrSource !== undefined) {
    const tree = read(['rev-parse', '--verify', '--end-of-options', `${rawAttrSource}^{tree}`]);
    const oid = tree.stdout?.trim();
    if (tree.status !== 0 || !oid || !/^[0-9a-f]+$/.test(oid) || oid.length !== (format === 'sha1' ? 40 : 64))
      return { refusal: `review preview cannot resolve Git attribute tree ${JSON.stringify(rawAttrSource)}` };
    resolvedAttrSource = oid;
  }

  if (names.size) {
    const index = read(['ls-files', '-z', '--cached']);
    if (index.status !== 0) return { refusal: refusal('ls-files', index) };
    const attrs = spawnSync('git', previewGitArgs(['-C', repo, 'check-attr', '-z', '--stdin', 'filter']), {
      env: { ...previewGitEnv(), ...(resolvedAttrSource !== undefined ? { GIT_ATTR_SOURCE: resolvedAttrSource } : {}) },
      encoding: 'utf8',
      timeout,
      maxBuffer,
      input: index.stdout,
    });
    if (attrs.status !== 0) return { refusal: refusal('check-attr', attrs) };
    const fields = attrs.stdout.split('\0');
    if (fields.pop() !== '' || fields.length !== (index.stdout.split('\0').length - 1) * 3)
      return { refusal: 'cannot verify external Git filters: incomplete git check-attr output' };
    for (let i = 0; i < fields.length; i += 3) {
      const [file, , filter] = fields.slice(i, i + 3);
      if (names.has(filter)) {
        return {
          refusal: `external Git filter ${JSON.stringify(filter)} is configured for ${JSON.stringify(file)}; review preview cannot run it`,
        };
      }
    }
  }

  // Only the worktree and object/index storage come from the target.
  const env: NodeJS.ProcessEnv = {
    ...previewGitEnv(),
    GIT_DIR: gitDir,
    GIT_WORK_TREE: repo,
    GIT_COMMON_DIR: fileURLToPath(new URL(`../git-preview/${format}`, import.meta.url)),
    GIT_INDEX_FILE: index,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_GLOBAL: fileURLToPath(new URL('../git-preview/global-config', import.meta.url)),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  if (resolvedAttrSource !== undefined) env.GIT_ATTR_SOURCE = resolvedAttrSource;
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  return { args, env, verifyInfoAttributes };
}
