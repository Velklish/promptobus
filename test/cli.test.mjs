// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GateError as ProtocolGateError, PromptobusError } from '../dist/index.js';
import { HostResolveError } from '../dist/host.js';
import { COMMANDS, helpText, runPromptobus } from '../lib/cli.js';
import { TEAMLEAD_HARNESSES } from '../lib/contract.js';
import { capture, expectFail } from './console.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { planningJournal, planningTreeHash } from './planning-journal.mjs';
import { sourceFile, sourceFilesUnder } from './source-files.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(here, '..', 'lib');

function collect() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function fakeHost(commandName, version = '0.0.0') {
  return {
    kind: 'promptobus-host',
    commandName,
    version,
  };
}

function cliHost(root, workspaceRoot) {
  return {
    ...fakeHost('promptobus'),
    workspaceRoot,
    promptobusHome: () => path.join(root, '.promptobus'),
  };
}

test('runPromptobus accepts two different hosts in one process', async () => {
  const a = collect();
  const b = collect();
  const hostA = fakeHost('alpha', '1.2.3');
  const hostB = fakeHost('beta', '9.9.9');

  const codeA = await runPromptobus(['--help'], {
    host: hostA,
    cwd: '.',
    env: {},
    input: null,
    output: a.stream,
  });
  const codeB = await runPromptobus(['--version'], {
    host: hostB,
    cwd: '.',
    env: {},
    input: null,
    output: b.stream,
  });

  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.match(a.text(), /Usage: alpha /);
  assert.doesNotMatch(a.text(), /Usage: beta /);
  assert.equal(b.text().trim(), 'beta 9.9.9');
  assert.doesNotMatch(b.text(), /alpha/);
});

test('helpText takes the command name from the host, not a literal', () => {
  const text = helpText(fakeHost('gamma'));
  assert.match(text, /Usage: gamma /);
  assert.match(text, /gamma spawn /);
  // No fragment is the brand word alone: the publicity audit reads this file for it.
  const banned = ['a', 'ti-agents'].join('');
  assert.match(text, /--role <worker\|reviewer\|approver\|step-name>/);
  assert.equal(text.includes(banned), false);
});

test('the spawn --teamlead help names every harness a teamlead lifts on, and nothing else', () => {
  const text = helpText(fakeHost('gamma'));
  const start = text.indexOf('gamma spawn --teamlead');
  const block = text.slice(start, text.indexOf('gamma report', start));
  assert.ok(start >= 0, 'the teamlead usage is in the help');
  assert.match(block, new RegExp(`\\[--harness ${TEAMLEAD_HARNESSES.join('\\|')}\\]`));
  for (const name of ['Claude Code', 'Codex']) assert.ok(block.includes(name), `${name} is named`);
  assert.match(block, /Cursor is refused before start/);
  assert.match(block, /--permission-mode full-access/);
  assert.doesNotMatch(block, /Codex (?:is|are) refused/);
});

test('CLI recognizes expected errors by class, not constructor name', async () => {
  const expectedErrors = [
    new ProtocolGateError('gate refusal'),
    new PromptobusError('strategy-unknown', 'routing refusal'),
    new HostResolveError('host resolution refusal'),
  ];

  for (const error of expectedErrors) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-run-'));
    try {
      const host = cliHost(root, () => {
        throw error;
      });
      const result = await expectFail(() =>
        runPromptobus(['spawn'], {
          host,
          cwd: root,
          env: {},
          input: null,
          output: collect().stream,
        }),
      );
      assert.equal(result.failed, true);
      assert.equal(result.out, `✖ ${error.message}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  class GateError extends Error {}
  const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-run-'));
  try {
    const host = cliHost(root, () => {
      throw new GateError('name collision');
    });
    const result = await expectFail(() =>
      runPromptobus(['spawn'], {
        host,
        cwd: root,
        env: {},
        input: null,
        output: collect().stream,
      }),
    );
    assert.equal(result.failed, true);
    assert.match(result.out, /Error: name collision/);
    assert.match(result.out, /at runPromptobus \(.*lib\/cli\.js:/);
    assert.match(result.out, /✖ name collision\n$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const planTask = 'planning-root-t20261001-000001';
const newPlanTask = 'planning-lead-t20261001-000002';

for (const pending of [true, false]) {
  for (const command of ['spawn', 'step', 'review', 'report', 'lead']) {
    test(`${command} CLI dry-run reads ${pending ? 'an interrupted' : 'a clean'} journal without recovery or writes`, async (t) => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-plan-cli-')));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const home = path.join(root, '.promptobus');
      const engine = planningJournal(home, planTask, { pending });
      const repo = path.join(root, 'repo');
      mkdirSync(repo);
      const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
      git('init', '-b', 'main');
      const tracked = path.join(repo, 'tracked.txt');
      writeFileSync(tracked, 'fixture\n');
      git('add', 'tracked.txt');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
      utimesSync(tracked, 0, 0);
      const brief = path.join(root, 'brief.md');
      writeFileSync(brief, '# Planning fixture\n');
      const host = createStandaloneHost({ cwd: root, home, version: '0.36.1', config: { tools: ['codex'] } });
      host.resolveToolBin = () => assert.fail('preview tried to resolve a launch executable');
      const args = {
        spawn: [
          'spawn',
          '--repo',
          'repo',
          '--task',
          planTask,
          '--worker',
          'preview',
          '--brief',
          brief,
          '--harness',
          'codex',
        ],
        step: ['step', 'reviewer', repo, '--task', planTask, '--base', 'HEAD', '--harness', 'codex'],
        review: ['review', repo, '--task', planTask, '--base', 'HEAD', '--harness', 'codex'],
        report: ['report', '--task', planTask, '--harness', 'codex'],
        lead: ['lead', '--task', newPlanTask, '--brief', brief, '--permission-mode', 'full-access'],
      }[command];
      const before = planningTreeHash(root);
      let exit;
      const out = await capture(async () => {
        exit = await runPromptobus([...args, '--dry-run'], { host, cwd: root, env: {} });
      });
      assert.equal(exit, 0, out);
      assert.match(out, /dry-run: nothing|no changes — nothing to review/);
      assert.doesNotMatch(out, /bus recovery|tracked tree dirty/);
      assert.equal(planningTreeHash(root), before, 'dry-run rewrote the journal or checkout');
      assert.equal(engine.readTask(planTask).participants.length, 1);

      if (pending) {
        if (command === 'spawn') {
          const real = await expectFail(() => runPromptobus(['spawn'], { host, cwd: root, env: {} }));
          assert.equal(real.failed, true);
          assert.match(real.out, /bus recovery:[\s\S]*needed --brief/);
        } else {
          await capture(async () => {
            assert.equal(await runPromptobus(['status', '--task', planTask], { host, cwd: root, env: {} }), 0);
          });
        }
        assert.equal(engine.readTask(planTask).participants.length, 2, 'real store open still recovers');
        assert.notEqual(planningTreeHash(root), before);
      }
    });
  }
}

/**
 * Commands the dispatcher answers. `lib/cli.js` is the truth and the only one: a list
 * written down anywhere else is a copy that drifts, and this gate exists because a copy
 * drifted.
 */
function subcommands() {
  const cli = readFileSync(sourceFile(path.join(LIB, 'cli.js')), 'utf8');
  return new Set([...cli.matchAll(/^\s*case '([^']+)':/gm)].map((m) => m[1]));
}

function optionNames(command) {
  const cli = readFileSync(sourceFile(path.join(LIB, 'cli.js')), 'utf8');
  const start = cli.indexOf(`case '${command}':`);
  assert.notEqual(start, -1, `dispatcher case for ${command} was not found`);
  const end = cli.indexOf('\n      case ', start + 1);
  const body = cli.slice(start, end === -1 ? cli.length : end);
  const options = body.indexOf('options: {');
  assert.notEqual(options, -1, `${command} has no parseArgs options object`);
  const open = body.indexOf('{', options);
  let depth = 0;
  let close = -1;
  for (let i = open; i < body.length; i += 1) {
    const char = body[i];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  assert.notEqual(close, -1, `${command} options object is not closed`);
  const object = body.slice(open + 1, close);
  return new Set(
    [...object.matchAll(/(?:'([^']+)'|([A-Za-z][\w-]*))\s*:/g)]
      .filter((match) => {
        const before = object.slice(0, match.index);
        return (before.match(/{/g)?.length ?? 0) === (before.match(/}/g)?.length ?? 0);
      })
      .map((match) => match[1] ?? match[2]),
  );
}

function skillSynopsisFlags() {
  const skills = path.join(LIB, '..', 'skills');
  const flags = new Map();
  for (const entry of readdirSync(skills, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(skills, entry.name, 'SKILL.md');
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const block of text.matchAll(/```bash\s*\n([\s\S]*?)```/g)) {
      for (const line of block[1].split('\n')) {
        const command = line.match(/^\s*promptobus\s+(\w+)/)?.[1];
        if (!command) continue;
        const commandFlags = flags.get(command) ?? new Set();
        for (const flag of line.matchAll(/--[a-z][a-z-]*/g)) commandFlags.add(flag[0].slice(2));
        flags.set(command, commandFlags);
      }
    }
  }
  return flags;
}

test('skill CLI synopses stay aligned with parseArgs options', () => {
  const documented = skillSynopsisFlags();
  const mismatches = [];
  for (const command of ['spawn', 'done', 'review']) {
    const cli = optionNames(command);
    const skill = documented.get(command) ?? new Set();
    const missing = [...cli].filter((flag) => !skill.has(flag)).sort();
    const extra = [...skill].filter((flag) => !cli.has(flag)).sort();
    if (missing.length || extra.length) mismatches.push({ command, missing, extra });
  }
  assert.deepEqual(mismatches, []);
});

/**
 * Commands the CONSUMER CLI owns, which the package prints through the host without
 * having them itself. The list is one entry long and each entry names the task that
 * will decide it — an exemption with nowhere to lead is a hole shaped exactly like the
 * thing being looked for.
 */

test('no message names a command the CLI does not have', () => {
  // `promptobus tools add <harness>` was printed at the one moment an operator most
  // needs a true instruction — an undeclared harness — and there is no `tools`
  // subcommand at all. The message looked helpful and complete, which is why nobody
  // caught it until someone tried to document the command (PB-1).
  //
  // The subject is the FIRST element of the argument list: `busCommand(['done', …])`
  // names `done`, and everything after it is that command's flags. A package-owned
  // command must use `busCommand`, not a consumer-command wrapper such as `formatNpx`.
  const known = subcommands();
  const HEAD = /\b(busCommand|formatCommand|formatNpx)\(\s*\[\s*'([^']+)'/g;
  const stray = [];
  const wrongWrapper = [];
  // Recursive: `lib/model-routing/` is a whole subsystem, and a gate that read only the
  // top level would be green about the half of the runtime it never opened.
  for (const file of sourceFilesUnder(LIB)) {
    for (const m of readFileSync(file, 'utf8').matchAll(HEAD)) {
      const wrapper = m[1];
      const command = m[2];
      const relative = path.relative(path.join(LIB, '..'), file);
      if (!known.has(command)) {
        stray.push(`${relative}: ${command}`);
      } else if (wrapper !== 'busCommand') {
        wrongWrapper.push(`${relative}: ${wrapper}(${command})`);
      }
    }
  }
  assert.deepEqual(stray, []);
  assert.deepEqual(wrongWrapper, []);

  const literalStray = [];
  const STRING = /(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
  for (const file of sourceFilesUnder(LIB)) {
    const relative = path.relative(path.join(LIB, '..'), file);
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const [lineNumber, line] of lines.entries()) {
      if (/^\s*(?:\/\/|\*)/.test(line)) continue;
      for (const literal of line.matchAll(STRING)) {
        const text = literal[2];
        for (const match of text.matchAll(/\bpromptobus\s+([a-z][a-z-]*)\b/g)) {
          if (!known.has(match[1])) continue;
          const before = line.slice(0, literal.index);
          const wrapped = /\b(?:busCommand|formatCommand|formatNpx)\s*\([^)]*$/.test(before);
          if (!wrapped) literalStray.push(`${relative}:${lineNumber + 1}: ${match[1]}`);
        }
      }
    }
  }
  assert.deepEqual(literalStray, []);
});

test('the gate above reads a command list that is not empty and holds the real commands', () => {
  // Without this the gate is green on a `lib/cli.js` whose shape changed under it: an
  // empty `known` set would report every call site, and a `known` set that swallowed
  // the whole file would report none. Both are the same failure — the gate stopped
  // reading the dispatcher — and only the second is silent.
  const known = subcommands();
  for (const cmd of ['spawn', 'review', 'status', 'done', 'mcp', 'install']) {
    assert.ok(known.has(cmd), `dispatcher case for ${cmd} was not found`);
  }
  assert.equal(known.has('tools'), false);
  assert.equal(known.has('clone'), false);
  // …and the walk itself: an empty file list reports no stray command for the same
  // reason an empty command list reports every one of them.
  const walked = sourceFilesUnder(LIB).map((f) => path.relative(LIB, f));
  assert.ok(walked.includes(path.basename(sourceFile(path.join(LIB, 'cli.js')))), walked.join(', '));
  assert.ok(
    walked.some((f) => f.includes(path.sep)),
    `no subdirectory was walked: ${walked.join(', ')}`,
  );
});

test('the reference command list is the dispatcher, aliases aside', () => {
  const doc = readFileSync(path.join(LIB, '..', 'docs', 'reference', '03-cli.md'), 'utf8');
  const line = doc.split('\n').find((row) => row.includes('Commands:') && row.includes('whole vocabulary'));
  assert.ok(line, '03-cli Commands line was not found');
  const head = line.slice(line.indexOf('Commands:'), line.indexOf('That list'));
  const listed = [...head.matchAll(/`([a-z][a-z-]*)`/g)].map((match) => match[1]).sort();
  const aliases = new Set(['help', '--help', '-h', '--version', '-v']);
  const dispatcherCommands = [...subcommands()].filter((cmd) => !aliases.has(cmd)).sort();
  assert.deepEqual(listed, dispatcherCommands);
});

test('the unknown-command refusal names every command the dispatcher knows', () => {
  // COMMANDS is a hand copy of the dispatcher's case labels; held equal here, and the refusal joins it.
  const cli = readFileSync(sourceFile(path.join(LIB, 'cli.js')), 'utf8');
  const aliases = new Set(['help', '--help', '-h', '--version', '-v']);
  const dispatcherCommands = [...subcommands()].filter((cmd) => !aliases.has(cmd)).sort();
  assert.deepEqual([...COMMANDS].sort(), dispatcherCommands);
  assert.ok(Object.isFrozen(COMMANDS), 'COMMANDS is exported frozen');
  assert.match(cli, /unknown command "\$\{cmd \?\? ''\}" — \$\{COMMANDS\.join\(', '\)\}/);
});
