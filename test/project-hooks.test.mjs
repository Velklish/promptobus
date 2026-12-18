import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeSandbox } from './sandbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { judgeHookRecords, trustRule } = await import(
  pathToFileURL(path.join(here, '..', 'lib', 'project-hooks.js')).href
);
const { resolveProjectRoot } = await import(pathToFileURL(path.join(here, '..', 'lib', 'install.js')).href);
const { WORKTREE_DIR_REL } = await import(pathToFileURL(path.join(here, '..', 'lib', 'worktree.js')).href);
const { createStandaloneHost } = await import(pathToFileURL(path.join(here, '..', 'dist', 'host-index.js')).href);
const { admitsAddress, registryOf } = await import(pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href);
const { guardHookCommand, managedGuardHookCommand } = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'hooks.js')).href
);

const SB = makeSandbox('promptobus-project-hooks-');
const projectWith = (name, files) => {
  const dir = path.join(SB, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  return dir;
};
const json = (value) => `${JSON.stringify(value)}\n`;

const TRACKER = 'npx --no-install backslop';
const tracker = (event, harness) => `${TRACKER} hook ${event} --harness ${harness}`;
const UNRELATED = 'node scripts/stop-note.mjs';
const GUARD = '"/usr/bin/node" "/opt/promptobus/bin/promptobus.js" guard --role worker:a --task t --home /h';
const GUARD_SPELLINGS = [
  GUARD,
  'node /abs/promptobus.js guard --role worker:a --task t --home /h',
  'npx promptobus guard',
  '"/bin/node" "/bin/agents.js" promptobus guard --role worker:cur',
];
const NEAR_GUARD = 'node scripts/lint.mjs guard';

const trusted = projectWith('trusted', {
  'promptobus.json': json({
    tools: ['codex'],
    trustedHooks: {
      codex: {
        SessionStart: [tracker('session-start', 'codex')],
        Stop: [tracker('stop', 'codex'), UNRELATED, ...GUARD_SPELLINGS, NEAR_GUARD],
        PreToolUse: [UNRELATED],
      },
      cursor: { sessionStart: [tracker('session-start', 'cursor')], stop: [tracker('stop', 'cursor')] },
    },
  }),
});
const unrelatedOnly = projectWith('unrelated', {
  'promptobus.json': json({ trustedHooks: { codex: { Stop: [UNRELATED] } } }),
});
const trackerConfigOnly = projectWith('tracker-config', { 'backslop.json': json({ prefix: 'X', cli: TRACKER }) });
const notJson = projectWith('not-json', { 'promptobus.json': '{ "trustedHooks": ' });
const notObject = projectWith('not-object', { 'promptobus.json': '[]\n' });
const notObjectString = projectWith('not-object-string', { 'promptobus.json': '"x"\n' });
const noField = projectWith('no-field', { 'promptobus.json': json({ tools: ['codex'] }) });
const otherHarness = projectWith('other-harness', {
  'promptobus.json': json({ trustedHooks: { cursor: { stop: [tracker('stop', 'cursor')] } } }),
});
const misshaped = projectWith('misshaped', {
  'promptobus.json': json({ trustedHooks: { codex: { Stop: UNRELATED } } }),
});

const codexRecord = (command, extra = {}) => ({ hooks: [{ type: 'command', command, ...extra }] });
const codexFile = (hooks) => JSON.stringify({ hooks });
const judged = (root, hooks) => judgeHookRecords(codexFile(hooks), root, 'codex');
const trackerHooks = {
  SessionStart: [codexRecord(tracker('session-start', 'codex'))],
  Stop: [codexRecord(tracker('stop', 'codex'))],
};

test('Codex keeps trusted commands once per event', () => {
  const unrelated = judged(unrelatedOnly, { Stop: [codexRecord(UNRELATED)] });
  assert.equal(unrelated.refused.length, 0);
  assert.equal(unrelated.broken, null);
  assert.equal(JSON.stringify(unrelated.accepted), JSON.stringify([{ key: 'Stop', command: UNRELATED }]));

  const declared = judged(trusted, trackerHooks);
  assert.equal(declared.refused.length, 0);
  assert.equal(declared.accepted.length, 2);
  assert.equal(declared.accepted.filter((r) => r.key === 'Stop' && r.command === tracker('stop', 'codex')).length, 1);
  assert.equal(declared.accepted.filter((r) => r.key === 'SessionStart').length, 1);
});

test('Codex refuses near misses, foreign commands and malformed groups', () => {
  const scoped = judged(trusted, {
    SessionStart: [codexRecord(tracker('stop', 'codex'))],
    PreToolUse: [codexRecord(UNRELATED)],
    Stop: [
      codexRecord(tracker('stop', 'cursor')),
      codexRecord(`${tracker('stop', 'codex')} `),
      codexRecord('echo foreign'),
    ],
  });
  assert.equal(scoped.accepted.length, 0);
  assert.equal(scoped.refused.length, 5);
  assert.ok(scoped.refused.some((r) => r.startsWith('PreToolUse: ')));
  assert.ok(scoped.refused.some((r) => r.startsWith('Stop: ') && r.includes('echo foreign')));

  const shaped = judged(trusted, {
    Stop: [
      codexRecord(UNRELATED, { timeout: 600 }),
      { matcher: '*', hooks: [{ type: 'command', command: UNRELATED }] },
      { hooks: [{ type: 'prompt', command: UNRELATED }] },
    ],
  });
  assert.equal(shaped.accepted.length, 0);
  assert.equal(shaped.refused.length, 3);
});

test('guard spellings are reserved but a bare guard word is allowed', () => {
  const guard = judged(trusted, { Stop: GUARD_SPELLINGS.map((command) => codexRecord(command)) });
  assert.equal(guard.accepted.length, 0);
  assert.equal(guard.refused.length, GUARD_SPELLINGS.length);
  const nearGuard = judged(trusted, { Stop: [codexRecord(NEAR_GUARD)] });
  assert.equal(nearGuard.refused.length, 0);
  assert.equal(nearGuard.accepted.length, 1);
});

test('Cursor checks flat records against exact harness and event', () => {
  const cursor = judgeHookRecords(
    JSON.stringify({
      version: 1,
      hooks: {
        sessionStart: [{ command: tracker('session-start', 'cursor') }],
        stop: [
          { command: tracker('stop', 'cursor') },
          { command: 'echo foreign' },
          { command: tracker('stop', 'codex') },
        ],
        afterFileEdit: [{ command: tracker('stop', 'cursor'), type: 'command' }],
      },
    }),
    trusted,
    'cursor',
  );
  assert.equal(cursor.accepted.length, 2);
  assert.equal(cursor.refused.length, 3);
  assert.ok(cursor.refused.some((r) => r.includes('echo foreign')));
  assert.ok(cursor.refused.some((r) => r.includes('--harness codex')));
  assert.ok(cursor.refused.some((r) => r.startsWith('afterFileEdit: ')));
});

test('invalid JSON and malformed lists break trust', () => {
  const unreadable = judged(notJson, trackerHooks);
  const wrongShape = judged(misshaped, { Stop: [codexRecord(UNRELATED)] });
  assert.equal(unreadable.accepted.length, 0);
  assert.ok(unreadable.broken?.includes(path.join(notJson, 'promptobus.json')));
  assert.equal(wrongShape.accepted.length, 0);
  assert.equal(wrongShape.refused.length, 1);
  assert.ok(wrongShape.broken?.includes('"trustedHooks"'), JSON.stringify({ unreadable, wrongShape }));
});

test('malformed hook payloads and unknown keys are diagnosed', () => {
  const broken = judgeHookRecords('{ not json', trusted, 'codex');
  const topLevel = judgeHookRecords(JSON.stringify({ version: 1, hooks: {} }), trusted, 'codex');
  assert.equal(broken.accepted.length, 0);
  assert.equal(broken.refused.length, 1);
  assert.ok(broken.refused[0].startsWith('not JSON'));
  assert.equal(topLevel.refused.length, 1);
  assert.ok(topLevel.refused[0].startsWith('version: '), JSON.stringify({ broken, topLevel }));
});

test('explicit declarations replace disk trust, including null', () => {
  const declaredText = json({
    trustedHooks: { codex: { SessionStart: [tracker('session-start', 'codex')], Stop: [tracker('stop', 'codex')] } },
  });
  const noDeclaration = judgeHookRecords(codexFile(trackerHooks), trusted, 'codex', { declaration: null });
  const fromText = judgeHookRecords(codexFile(trackerHooks), trackerConfigOnly, 'codex', { declaration: declaredText });
  assert.equal(noDeclaration.accepted.length, 0);
  assert.equal(noDeclaration.broken, null);
  assert.equal(fromText.accepted.length, 2);
  assert.equal(fromText.refused.length, 0, JSON.stringify({ noDeclaration, fromText }));
});

test('custom host guard uses current argv and rejects its own installed commands', () => {
  const customHost = { nodePath: () => '/usr/bin/node', guardArgv: (args) => ['/x/mytool.js', 'bus', ...args] };
  const customGuard = guardHookCommand(customHost, { address: 'worker:a', taskId: 't', home: '/h' });
  const installedCustomGuard = guardHookCommand(customHost);
  const splitHost = { ...customHost, busArgv: (args) => ['/current/entry.js', 'live-bus', ...args] };
  assert.equal(
    managedGuardHookCommand(splitHost, { address: 'worker:a', taskId: 't', home: '/h with space' }),
    '"/usr/bin/node" "/current/entry.js" live-bus guard --role worker:a --task t --home \'/h with space\'',
  );
  assert.equal(guardHookCommand(splitHost), installedCustomGuard);
  const customSpellings = [installedCustomGuard, 'node /x/mytool.js bus guard'];
  const customTrusted = projectWith('custom-guard', {
    'promptobus.json': json({ trustedHooks: { codex: { Stop: customSpellings } } }),
  });
  const customHooks = { Stop: customSpellings.map((command) => codexRecord(command)) };
  const currentGuard = managedGuardHookCommand(splitHost, { address: 'worker:a', taskId: 't', home: '/h' });
  const bothGuards = judgeHookRecords(
    codexFile({ Stop: [installedCustomGuard, currentGuard].map((command) => codexRecord(command)) }),
    customTrusted,
    'codex',
    {
      declaration: json({ trustedHooks: { codex: { Stop: [installedCustomGuard, currentGuard] } } }),
      guard: currentGuard,
      projectGuard: customGuard,
    },
  );
  assert.equal(bothGuards.accepted.length, 0);
  assert.equal(bothGuards.refused.length, 2);
  const withoutOwnGuard = judgeHookRecords(codexFile(customHooks), customTrusted, 'codex');
  const withOwnGuard = judgeHookRecords(codexFile(customHooks), customTrusted, 'codex', { guard: customGuard });
  assert.equal(withoutOwnGuard.accepted.length, 2);
  assert.equal(withOwnGuard.accepted.length, 0);
  assert.equal(withOwnGuard.refused.length, 2, JSON.stringify({ customGuard, withoutOwnGuard, withOwnGuard }));
});

test('trust advice names event keys and omits the tracker', () => {
  const rule = trustRule(trusted, 'cursor');
  assert.ok(rule.includes(path.join(trusted, 'promptobus.json')));
  assert.ok(rule.includes('"trustedHooks.cursor.sessionStart"'));
  assert.ok(rule.includes('"trustedHooks.cursor.stop"'));
  assert.ok(!/backslop|--harness/.test(rule), rule);
});

for (const root of [trackerConfigOnly, noField, otherHarness]) {
  test('no implicit trust in ' + path.basename(root), () => {
    const result = judged(root, trackerHooks);
    assert.deepEqual(result.accepted, []);
    assert.equal(result.refused.length, 2);
    assert.equal(result.broken, null);
  });
}
for (const root of [notObject, notObjectString]) {
  test('non-object declaration in ' + path.basename(root), () => {
    const result = judged(root, trackerHooks);
    assert.deepEqual(result.accepted, []);
    assert.equal(result.broken, path.join(root, 'promptobus.json') + ' must hold a JSON object');
  });
}
const admits = (cwd, address) => admitsAddress(registryOf(createStandaloneHost({ cwd })), address);
const rootsFrom = (cwd) => {
  const host = createStandaloneHost({ cwd });
  return { root: host.workspaceRoot(), home: host.promptobusHome(), install: resolveProjectRoot(host, cwd) };
};

function expectedRoots(dir) {
  const root = realpathSync(dir);
  return { root, home: path.join(root, '.promptobus'), install: root };
}
const committed = { trustedHooks: { codex: { Stop: [UNRELATED] } } };
const generate = ['npx', '--yes', 'github:owner/tool', 'init'];
function nestedProject(name) {
  const installRoot = projectWith(name, {
    'promptobus.json': json({
      tools: ['codex'],
      pipeline: { owner: { name: 'worker', kind: 'edits-tree' }, gates: [{ name: 'security', kind: 'reads-diff' }] },
    }),
  });
  const nested = path.join(installRoot, 'repos', 'r');
  mkdirSync(nested, { recursive: true });

  return { installRoot, nested };
}
for (const [name, doc, inherits] of [
  ['trust', committed, true],
  ['generator', { generate }, true],
  ['both', { ...committed, generate: ['node', 'gen.mjs'] }, true],
  ['host', { tools: ['codex'], ...committed }, false],
  ['empty', {}, false],
]) {
  test(name + ' declaration selects workspace, install root and pipeline together', () => {
    const { installRoot, nested } = nestedProject(name);
    writeFileSync(path.join(nested, 'promptobus.json'), json(doc));
    assert.deepEqual(rootsFrom(nested), expectedRoots(inherits ? installRoot : nested));
    assert.equal(admits(nested, 'security:x'), inherits);
    assert.ok(admits(installRoot, 'security:x'));
    assert.ok(admits(nested, 'worker:x'));
  });
}
const worktreeOf = (repo) => {
  const dir = path.join(repo, WORKTREE_DIR_REL, 'w');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'promptobus.json'), json(committed));
  return dir;
};

test('linked declarations inherit a real host or select the nearest declaration', () => {
  const { nested, installRoot } = nestedProject('linked');
  writeFileSync(path.join(nested, 'promptobus.json'), json(committed));
  const linked = worktreeOf(nested);
  assert.deepEqual(rootsFrom(linked), expectedRoots(installRoot));
  assert.ok(admits(linked, 'security:x'));
  const alone = projectWith('alone', { 'promptobus.json': json({ trustedHooks: { codex: { Stop: [UNRELATED] } } }) });
  mkdirSync(path.join(alone, 'src'), { recursive: true });

  assert.deepEqual(rootsFrom(path.join(alone, 'src')), expectedRoots(alone));
  const local = worktreeOf(alone);
  assert.deepEqual(rootsFrom(local), expectedRoots(local));
});
