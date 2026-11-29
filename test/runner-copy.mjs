import { readFileSync } from 'node:fs';

export function privateRunnerCopySource() {
  const source = readFileSync(new URL('./run.mjs', import.meta.url), 'utf8');
  const sharedFallback = "realpathSync('/tmp')";
  const osImport = "import os from 'node:os';";
  if ([sharedFallback, osImport].some((anchor) => source.split(anchor).length !== 2)) {
    throw new Error('Cannot isolate both temporary roots of the copied runner');
  }
  return source
    .replace(sharedFallback, 'realpathSync(here)')
    .replace(osImport, `import hostOs from 'node:os';\nconst os = { ...hostOs, tmpdir: () => here };`);
}
