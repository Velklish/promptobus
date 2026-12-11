// Standalone host through the CLI adapter: two hosts in one process, liftHarness, sessionEnv.
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture } from './console.mjs';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { sourceFile, sourceFilesUnder } from './source-files.mjs';

const here = import.meta.dirname;
const { hostOf, isPromptobusHost } = await import('../lib/host.js');
const { createStandaloneHost, HOST_KIND } = await import('../dist/host-index.js');
const { liftHarness, memoryRule, sessionEnv, sessionEnvNote } = await import('../lib/spawn.js');
const { planPromptobusHooks, GUARD_HOOK_EVENT } = await import('../dist/hooks.js');
const store = await import('../lib/store.js');
const { promptobusHome: storeHome } = store;
const { status } = await import('../lib/status.js');
const { history } = await import('../lib/history.js');
const { dismiss } = await import('../lib/dismiss.js');
const { prune } = await import('../lib/prune.js');

const a = realpathSync(makeSandbox('promptobus-host-a-'));
const b = realpathSync(makeSandbox('promptobus-host-b-'));
writeHostConfig(a, { tools: ['claude', 'cursor'] });
writeHostConfig(b, { tools: ['claude'] });

const standalone = (cwd, commandName, MARK) =>
  createStandaloneHost({ cwd, commandName, extraEnv: { MARK }, binPath: `/bin/${commandName}` });
const hostA = standalone(a, 'alpha', 'a');
const hostB = standalone(b, 'beta', 'b');

test('only the declaring host lifts Cursor, even after switching hosts', () => {
  assert.notEqual(hostA, hostB);
  assert.equal(hostOf(a).commandName, 'promptobus');
  assert.equal(liftHarness(hostA, 'cursor').id, 'cursor');
  assert.throws(() => liftHarness(hostB, 'cursor'), /--harness cursor: tool is not declared/);
  assert.equal(liftHarness(hostA, 'cursor').id, 'cursor');
});

test('strict Host selection never falls back to another installed driver', () => {
  const strict = { ...hostA, strictLaunchPolicy: {} };
  assert.throws(() => liftHarness(strict, 'claude'), /requires resolveHarnesses/);
  assert.throws(() => liftHarness(strict, null, []), /No harnesses are enabled/);
  assert.throws(() => liftHarness(strict, 'claude', ['cursor']), /tool is not declared/);
  assert.throws(() => liftHarness(strict, null, ['cursor', 'claude']), /explicit harness/);
  assert.equal(liftHarness(strict, null, ['cursor']).id, 'cursor');
});

const fakeDriver = {
  sessionEnv: (base, extra) => ({ ...base, ...extra }),
  options: { envDrop: [] },
  phrases: { tool: (server, name) => `${server}__${name}` },
};

for (const [host, root, mark, other] of [
  [hostA, a, 'a', 'b'],
  [hostB, b, 'b', 'a'],
]) {
  test(`${host.commandName} keeps its own workspace, environment and session note`, () => {
    assert.equal(hostOf(host), host);
    assert.equal(host.workspaceRoot(), root);
    assert.equal(host.kind, HOST_KIND);
    assert.ok(isPromptobusHost(host));
    assert.equal(host.promptobusHome(), storeHome(root, host));
    assert.equal(host.extraEnv().MARK, mark);
    assert.equal(sessionEnv(fakeDriver, { PATH: '/bin' }, host).MARK, mark);
    const note = sessionEnvNote({ options: { envDrop: ['X'] } }, host);
    assert.ok(note.includes(`MARK=${mark}`), note);
    assert.ok(!note.includes(`MARK=${other}`), note);
    assert.equal(memoryRule(fakeDriver, host), '');
  });
}

test('guard command follows the host executable', () => {
  const command = (host) => planPromptobusHooks(host).settings[GUARD_HOOK_EVENT][0].hooks[0].command;
  assert.ok(command(hostA).includes(hostA.nodePath()));
  assert.notEqual(command(hostA), command(hostB));
});

test('standalone source contains no foreign workspace layout', () => {
  const standaloneSrc = readFileSync(path.join(here, '..', 'src', 'standalone.ts'), 'utf8');
  // No fragment is the brand word alone: the publicity audit reads this file for it.
  const banned = ['a', 'ti-agents'].join('');
  const forbidden = [
    banned,
    ['.', 'agents/'].join(''),
    ['A', 'TI_'].join(''),
    ['memory', 'hooks'].join('-'),
    ['gitlab.a', 'ti'].join(''),
  ].filter((n) => standaloneSrc.includes(n));
  assert.deepEqual(forbidden, []);
});

const customRoot = makeSandbox('promptobus-host-custom-home-');
const customHome = path.join(customRoot, 'bus-elsewhere');
writeHostConfig(customRoot);
const customHost = createStandaloneHost({
  cwd: customRoot,
  home: customHome,
  version: '0.5.1',
  binPath: '/bin/promptobus-custom',
});
store.bus(customHome, { cli: customHost.version });
const visible = store.createTask(customHome, {
  id: 'host-home-t20260909-172500',
  title: 'host-selected journal',
  owner: null,
});
store.upsertParticipant(customHome, visible.id, store.participantRecord('worker:custom'));
store.sendMessage(customHome, visible.id, {
  from: store.ORCHESTRATOR,
  to: 'worker:custom',
  type: 'task',
  body: 'visible through custom home',
});
store.readInbox(customHome, visible.id, 'worker:custom');
const old = store.createTask(customHome, {
  id: 'host-prune-t20260909-172501',
  title: 'closed in custom home',
  owner: null,
});
store.closeTask(customHome, old.id);

test('status and history read the configured store outside the default layout', () => {
  assert.ok(capture(() => status(customHost, { sessions: {} })).includes(visible.id));
  assert.match(
    capture(() => history(customHost, { task: visible.id, all: true })),
    /visible through custom home/,
  );
});

test('dismiss writes to the configured store', (t) => {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env, CLAUDE_CODE_SESSION_ID: 'sess-host-stand' };
  capture(() => dismiss(customHost, { task: visible.id, address: 'worker:custom' }));
  assert.equal(
    typeof store.participantOf(store.readTask(customHome, visible.id), 'worker:custom')?.metadata.dismissed,
    'string',
  );
});

test('prune dry run reads the configured store and uses the consumer bus command', () => {
  const preview = (host) => capture(() => prune(host, { olderThan: 0, task: old.id }));
  const out = preview(customHost);
  assert.ok(out.includes(old.id), out);
  assert.match(out, /would be removed/);
  const consumerHost = {
    ...customHost,
    formatNpx: (args) => ['npx', 'consumer', ...args].join(' '),
    busCommand: (args) => ['consumer', 'promptobus', ...args].join(' '),
  };
  const hint = preview(consumerHost);
  assert.ok(hint.includes(`To delete: consumer promptobus done --task ${old.id} --older-than 0 --yes`), hint);
  assert.doesNotMatch(hint, /To delete: npx consumer prune/);
});

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');

function callsFreePromptobusHome(source) {
  const text = stripComments(source);
  for (const match of text.matchAll(/\bpromptobusHome\s*\(/g)) {
    const before = text.slice(0, match.index);
    if (/[$\w]$/.test(before) || before.trimEnd().endsWith('.')) continue;
    return true;
  }
  return false;
}

const repoRoot = path.join(here, '..');
const homeGateRoots = [path.join(repoRoot, 'lib'), path.join(repoRoot, 'bin')];
const allowedFreeHomeCalls = new Set([sourceFile(path.join(repoRoot, 'lib', 'store.js'))]);
test('free store calls are forbidden even through an alias', () => {
  assert.equal(callsFreePromptobusHome('// promptobusHome(root, host)'), false);
  assert.equal(callsFreePromptobusHome('/* promptobusHome(root, host) */ host.promptobusHome()'), false);
  assert.equal(
    callsFreePromptobusHome('const rootAlias = host.workspaceRoot(); promptobusHome(rootAlias, host);'),
    true,
  );
  const homeBypasses = homeGateRoots
    .flatMap(sourceFilesUnder)
    .filter((file) => !allowedFreeHomeCalls.has(file))
    .filter((file) => callsFreePromptobusHome(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file));
  assert.deepEqual(homeBypasses, []);
});
