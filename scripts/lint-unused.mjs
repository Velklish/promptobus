import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);
const source = mkdtempSync(join(tmpdir(), 'promptobus-knip-'));

try {
  // Generated .js files beside .ts sources otherwise win Knip's module resolution.
  for (const file of new Set(files)) {
    if (file.split('/').includes('node_modules')) continue;
    const target = join(source, file);
    mkdirSync(dirname(target), { recursive: true });
    try {
      copyFileSync(join(root, file), target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const workspace of ['.', 'integrations/bb', 'integrations/bb-native-observer']) {
    const modules = join(workspace, 'node_modules');
    if (existsSync(join(root, modules))) symlinkSync(join(root, modules), join(source, modules), 'junction');
  }
  symlinkSync(join(source, 'src'), join(source, 'dist'), 'junction');
  symlinkSync(join(source, 'integrations/bb'), join(source, 'integrations/bb/.test-build'), 'junction');
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/knip/bin/knip.js'),
      '--config',
      join(source, 'knip.config.mjs'),
      ...process.argv.slice(2),
    ],
    { cwd: source, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(source, { recursive: true, force: true });
}
