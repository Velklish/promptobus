import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Regression probe for the live-script PATH boundary. Run: npm test
//
// An import is refused by the entry guard. This file reads source and exercises
// resolveToolBin: a direct `node scripts/live-*.mjs` remains the live route.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox, resolveToolBin, stubCommand, withStubPath } from './sandbox.mjs';
import { cursorDriver } from '../lib/driver-cursor.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const liveE2e = readFileSync(path.join(here, '..', 'scripts', 'live-e2e.mjs'), 'utf8');
const liveCanary = readFileSync(path.join(here, '..', 'scripts', 'live-canary.mjs'), 'utf8');
const tool = resolveToolBin('node');

await test('sandbox resolver returns a PATH name, not an install path', () =>
  assert.ok(tool.ok && tool.path === 'node' && path.dirname(tool.path) === '.', JSON.stringify(tool)));
await test('live-e2e does not prepend the resolver result to PATH', () =>
  assert.ok(!/(?:\bbinDir\b|process\.env\.PATH\s*=)/.test(liveE2e) && !/local\/bin/.test(liveE2e), liveE2e));
await test('live-canary does not prepend the resolver result to PATH', () =>
  assert.ok(
    !/(?:\bclaudeBin\b|\bbinDir\b|process\.env\.PATH\s*=)/.test(liveCanary) && !/local\/bin/.test(liveCanary),
    liveCanary,
  ));

const liveCursor = readFileSync(path.join(here, '..', 'scripts', 'live-cursor.mjs'), 'utf8');
const selection = liveCursor.match(/^const tool = .+;$/m)?.[0] ?? '';
const bin = path.join(makeSandbox('promptobus-promptobus-live-cursor-'), 'bin');
stubCommand(bin, 'cursor', "console.log('editor-fixture');");
stubCommand(bin, 'cursor-agent', "console.log('native-fixture');");
const restorePath = withStubPath(bin, { only: true });
try {
  await test('live-cursor selection fixture has both editor and native executables', () => {
    assert.equal(resolveToolBin('cursor').version, 'editor-fixture');
    assert.equal(resolveToolBin('cursor-agent').version, 'native-fixture');
  });
  await test('live-cursor preflight selects the native agent when the editor is also on PATH', () => {
    const selected = new Function('resolveToolBin', 'cursorDriver', 'guarded', `${selection}\nreturn tool;`)(
      resolveToolBin,
      cursorDriver,
      { stub: false },
    );
    assert.ok(
      selected.ok && selected.path === 'cursor-agent' && selected.version === 'native-fixture',
      JSON.stringify(selected),
    );
  });
} finally {
  restorePath();
}
