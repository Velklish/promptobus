import './home.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Keep imports inside each case so one missing entry does not hide failures in another.
test('entry point "." yields the protocol version and the package name', async () => {
  const index = await import('../dist/index.js');
  assert.equal(index.PROTOCOL_VERSION, 1);
  assert.equal(index.PACKAGE_NAME, 'promptobus');
});

for (const [module, functions] of [
  ['driver', ['createRegistry', 'driverFor']],
  ['host-index', ['createStandaloneHost', 'isPromptobusHost']],
  ['hooks', ['planPromptobusHooks', 'guardHookCommand']],
]) {
  test(`standalone ${module} exposes its runtime entry points`, async () => {
    const entry = await import(`../dist/${module}.js`);
    assert.equal(typeof entry, 'object');
    for (const name of functions) assert.equal(typeof entry[name], 'function', name);
    if (module === 'host-index') assert.equal(typeof entry.HOST_KIND, 'string');
  });
}

test('declarations are built next to the code', async () => {
  const dts = await readFile(new URL('../dist/driver.d.ts', import.meta.url), 'utf8');
  assert.match(dts, /interface Driver\b/);
});

test('relocated core imports without package metadata and accepts explicit Host runtime options', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'promptobus-standalone-root-relocated-'));
  try {
    cpSync(new URL('../dist', import.meta.url), path.join(root, 'dist'), { recursive: true });
    const entry = pathToFileURL(path.join(root, 'dist/index.js')).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      const {createStandaloneHost, PROTOCOL_VERSION} = await import(${JSON.stringify(entry)});
      assert.equal(PROTOCOL_VERSION, 1);
      const host = createStandaloneHost({cwd:${JSON.stringify(root)}, version:'fixture', binPath:'/fixture/promptobus.js'});
      assert.equal(host.version, 'fixture');
      assert.equal(host.binPath(), '/fixture/promptobus.js');
    `,
      ],
      { stdio: 'pipe' },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
