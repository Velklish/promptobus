import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function suiteSources(root) {
  const sources = [];
  function visit(dir) {
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'fixtures' || entry.name === 'node_modules') continue;
      const name = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && name.endsWith('.mjs')) sources.push(name);
      else if (name.endsWith('.test.mjs')) throw new Error(`not a regular test file: ${name}`);
    }
  }
  visit('');
  return sources.sort();
}

export function testFiles(root) {
  const files = suiteSources(root).filter((name) => name.endsWith('.test.mjs'));
  const seen = new Set();
  for (const file of files) {
    const name = path.posix.basename(file);
    if (seen.has(name)) throw new Error(`duplicate test basename: ${name}`);
    seen.add(name);
  }
  return files;
}

export function selectFiles(files, requested) {
  const byName = new Map(files.map((file) => [path.posix.basename(file), file]));
  const selected = requested.map((name) => byName.get(name) ?? name);
  if (!selected.length || new Set(selected).size !== selected.length || selected.some((file) => !files.includes(file)))
    throw new Error('invalid test file selection: expected distinct existing test paths relative to test/');
  return selected.sort();
}

export function testArgs(root, file, metadata) {
  const reporter = pathToFileURL(path.join(root, 'verdict.mjs'));
  reporter.searchParams.set('file', path.join(root, file));
  if (metadata) reporter.searchParams.set('metadata', metadata);
  return [
    '--import',
    reporter.href,
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${reporter.href}`,
    '--test-reporter-destination=stdout',
    path.join(root, file),
  ];
}
