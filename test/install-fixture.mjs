import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { HOME_HOOK_DIRS, install } from '../lib/install.js';
import { makeSandbox } from './sandbox.mjs';

export function sandbox() {
  return { dir: makeSandbox('pb-install-'), home: makeSandbox('pb-home-') };
}

export const BIN = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
export function hostOf(dir, commandName = 'promptobus') {
  return createStandaloneHost({
    cwd: dir,
    commandName,
    version: '0.1.0',
    binPath: BIN,
    nodePath: process.execPath,
  });
}

export function envOf(home) {
  return { ...process.env, HOME: home, USERPROFILE: home };
}

export function listRel(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (base, rel = '') => {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(base, entry.name), next);
      else out.push(next);
    }
  };
  walk(dir);
  return out.sort();
}

export function homeHits(home) {
  return HOME_HOOK_DIRS.filter((name) => existsSync(path.join(home, name)));
}

export function readJson(dir, rel) {
  return JSON.parse(readFileSync(path.join(dir, rel), 'utf8'));
}

export function doInstall(dir, home, opts) {
  return install(hostOf(dir), { cwd: dir, env: envOf(home), ...opts });
}
