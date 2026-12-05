import { AsyncLocalStorage } from 'node:async_hooks';
import { GateError } from './protocol.js';

const preview = new AsyncLocalStorage<true>();

export function withGitPreview<T>(work: () => T): T {
  return preview.run(true, work);
}

export function previewGitEnv(): NodeJS.ProcessEnv | undefined {
  if (!preview.getStore()) return undefined;
  // Disallow transport as a fallback for Git versions that ignore GIT_NO_LAZY_FETCH.
  return { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' };
}

export function previewGitRefusal(status: number | null, stderr: string | Buffer | null | undefined) {
  if (!preview.getStore() || status === 0 || !stderr) return;
  const missing =
    /(?:unable to read(?: tree)?|could not read|could not fetch|cannot read|bad object|failed to load tree with object id)\s+([0-9a-f]{64}|[0-9a-f]{40})\b/i;
  const oid = missing.exec(String(stderr))?.[1];
  if (oid) return `missing local Git object ${oid}; fetch the required objects before previewing again`;
}

export function checkPreviewGit(status: number | null, stderr: string | Buffer | null | undefined) {
  const refusal = previewGitRefusal(status, stderr);
  if (refusal) throw new GateError(refusal);
}
