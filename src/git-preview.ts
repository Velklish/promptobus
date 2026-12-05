import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { GateError } from './protocol.js';

const preview = new AsyncLocalStorage<true>();

export function withGitPreview<T>(work: () => T): T {
  return preview.run(true, work);
}

export function previewGitEnv(): NodeJS.ProcessEnv | undefined {
  if (!preview.getStore()) return undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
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

export function previewWorktreeGitOptions(
  repo: string,
  { timeout, maxBuffer }: { timeout: number; maxBuffer: number },
) {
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
  const config = read(['config', '--includes', '-z', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
  if (config.status === 1 && !config.stderr) return { args: [] };
  if (config.status !== 0) return { refusal: refusal('config', config) };
  const names = new Set<string>();
  for (const entry of config.stdout.split('\0').filter(Boolean)) {
    const name = /^filter\.(.+)\.(?:clean|process)(?:\n|$)/.exec(entry)?.[1];
    if (!name) return { refusal: 'cannot verify external Git filters: unexpected git config output' };
    names.add(name);
  }

  const index = read(['ls-files', '-z', '--cached']);
  if (index.status !== 0) return { refusal: refusal('ls-files', index) };
  if (index.stdout) {
    const attrs = read(['check-attr', '-z', '--stdin', 'filter'], index.stdout);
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

  // Keep the configured commands disabled if attributes change after the check.
  return {
    args: Array.from(names).flatMap((name) => ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.process=`]),
  };
}
