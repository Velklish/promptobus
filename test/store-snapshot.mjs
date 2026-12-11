import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';

export function treeSnapshot(dir) {
  if (!existsSync(dir)) return [];
  const walk = (current) =>
    readdirSync(current)
      .sort()
      .flatMap((name) => {
        const entryPath = path.join(current, name);
        const rel = path.relative(dir, entryPath);
        const stat = lstatSync(entryPath);
        if (stat.isSymbolicLink()) return [[rel, `symlink:${readlinkSync(entryPath)}`]];
        if (stat.isDirectory()) return [[rel, 'dir'], ...walk(entryPath)];
        return [[rel, readFileSync(entryPath)]];
      });
  return walk(dir);
}
