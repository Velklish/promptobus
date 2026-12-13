// Home diversion before any import that is not a Node built-in: a module that
// resolved a home path at load would see the real one. [home.mjs](home.mjs) says
// what it applies; the sentinel in tmpdir-sweep.test.mjs keeps the order.
import './home.mjs';
import { recoveryCount } from './planning-recover-counter.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { capture, expectFail } from './console.mjs';
import { sourceFile, sourceFilesUnder } from './source-files.mjs';

// Load the engine only after the recovery counter installs its module hook.
const { GateError: ProtocolGateError, PromptobusError } = await import('../dist/index.js');
const { HostResolveError } = await import('../dist/host.js');
const { COMMANDS, helpText, runPromptobus } = await import('../lib/cli.js');
const { REGISTRY } = await import('../lib/drivers.js');
const { createStandaloneHost } = await import('../dist/host-index.js');
const { planningJournal, planningTreeHash } = await import('./planning-journal.mjs');

const { openLaunchStore } = await import('../lib/spawn.js');
const { planReport } = await import('../lib/report.js');
const { planReview } = await import('../lib/review.js');
const { planApprover } = await import('../lib/approver.js');
const { participantOf, participantRecord } = await import('../lib/store.js');
const { stubCommand, writeHostConfig } = await import('./sandbox.mjs');
const { brokenMessagesDir, intentFile, intentsDir, messagesDir } = await import('../dist/bus/layout.js');
const { commitIntent, newMessage } = await import('../dist/bus/messages.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(here, '..', 'lib');

test('version aliases work without loading the CLI or resolving a workspace', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-version-'));
  try {
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', version: '4.5.6' }));
    const entry = path.join(dir, 'bin', 'promptobus.js');
    fs.copyFileSync(path.join(here, '..', 'bin', 'promptobus.js'), entry);
    for (const flag of ['--version', '-v']) {
      const result = spawnSync(process.execPath, [entry, flag], { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'promptobus 4.5.6\n');
      assert.equal(result.stderr, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test('launch help follows each registered role and its operations', (t) => {
  const id = 'helpfixture';
  const driver = { ...REGISTRY.drivers.codex, id };
  assert.ok(!Object.hasOwn(REGISTRY.drivers, id));
  t.after(() => delete REGISTRY.drivers[id]);
  const choices = (command) => {
    const block = helpText(fakeHost('gamma'))
      .split('  gamma ' + command + ' ')[1]
      ?.split('\n  gamma ')[0];
    const flags = block?.match(/\[--harness ([^\]]+)\]/);
    assert.ok(flags, command);
    return flags[1].split('|').sort();
  };
  const expected = ['claude', 'codex', 'opencode'];
  const commands = ['lead', 'spawn --teamlead', 'report'];
  for (const command of commands) assert.deepEqual(choices(command), expected, command);
  for (const [missing, allowed] of [
    ['prepareRootLaunch', ['spawn --teamlead', 'report']],
    ['mcpDenyTools', ['lead', 'spawn --teamlead']],
    ['verifyManagedNativeAdmission', []],
  ]) {
    REGISTRY.drivers[id] = { ...driver, [missing]: undefined };
    for (const command of commands)
      assert.deepEqual(
        choices(command),
        allowed.includes(command) ? [...expected, id].sort() : expected,
        missing + ' ' + command,
      );
  }
  const block = helpText(fakeHost('gamma')).split('gamma spawn --teamlead')[1].split('gamma report')[0];
  for (const name of ['Claude Code', 'Codex']) assert.ok(block.includes(name), name);
  assert.match(block, /--permission-mode full-access/);
  assert.doesNotMatch(block, /Codex (?:is|are) refused/);
});

test('CLI recognizes expected errors by class, not constructor name', async () => {
  const expectedErrors = [
    new ProtocolGateError('gate refusal'),
    new PromptobusError('candidates-empty', 'routing refusal'),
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

test('recovery cannot turn an admitted new launch into a relift', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-launch-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.promptobus');
  const engine = planningJournal(home, planTask);
  const host = createStandaloneHost({ cwd: root, home, version: '0.36.1', config: { tools: ['codex'] } });
  const plan = { home, taskId: planTask, address: 'teamlead:child', participant: null, driver: REGISTRY.drivers.codex };
  assert.equal(recoveryCount(home), 0);
  assert.throws(() => openLaunchStore(host, plan), /changed during launch planning/);
  assert.equal(recoveryCount(home), 1);
  const recovered = engine.readTask(planTask);
  assert.equal(recovered.participants.length, 2);
  const participant = participantOf(recovered, plan.address);
  assert.equal(participant.metadata.sessionId, 'child-owner');
  openLaunchStore(host, { ...plan, participant });
  assert.equal(recoveryCount(home), 1);
  assert.deepEqual(engine.readTask(planTask), recovered);
});

for (const stage of ['before', 'after']) {
  test(`a removed reporter harness stops launch ${stage} recovery without switching`, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-launch-declaration-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, '.promptobus');
    const engine = planningJournal(home, planTask);
    writeHostConfig(root, { tools: ['claude', 'codex'] });
    const host = createStandaloneHost({ cwd: root, home });
    const before = planningTreeHash(home);
    const plan = await planReport(host, { task: planTask, harness: 'codex' });
    assert.equal(plan.driver.id, 'codex');
    assert.equal(recoveryCount(home), 0);
    const revoke = () => writeHostConfig(root, { tools: ['claude'] });
    if (stage === 'before') revoke();
    else {
      process.once('promptobus-test-engine-recover', revoke);
      t.after(() => process.off('promptobus-test-engine-recover', revoke));
    }
    const selected = { ...plan, taskId: plan.task, address: 'reporter', participant: plan.former };
    assert.throws(() => openLaunchStore(host, selected), /--harness codex: tool is not declared/);
    assert.equal(recoveryCount(home), stage === 'after' ? 1 : 0);
    assert.equal(engine.readTask(planTask).participants.length, stage === 'after' ? 2 : 1);
    if (stage === 'before') assert.equal(planningTreeHash(home), before);
  });
}

const previewSeeds = new Map();
test.after(() => {
  for (const dir of previewSeeds.values()) rmSync(dir, { recursive: true, force: true });
});

function copyPreviewRepo(repo, filename) {
  let seed = previewSeeds.get(filename);
  if (!seed) {
    seed = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-preview-template-'));
    previewSeeds.set(filename, seed);
    const git = (...args) => execFileSync('git', args, { cwd: seed, stdio: 'pipe', encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    writeFileSync(path.join(seed, filename), 'fixture\n');
    git('add', filename);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
    assert.match(git('rev-parse', 'HEAD'), /^[0-9a-f]{40,64}$/);
    assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  }
  assert.equal(fs.lstatSync(repo, { throwIfNoEntry: false }), undefined);
  fs.cpSync(seed, repo, { recursive: true, force: false, errorOnExist: true, mode: fs.constants.COPYFILE_FICLONE });
  return path.join(repo, filename);
}

test('preview repositories isolate the index, branch and working files', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-preview-copies-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const name = 'fixture.txt';
  const first = copyPreviewRepo(a, name);
  const second = copyPreviewRepo(b, name);
  writeFileSync(first, 'only in a\n');
  execFileSync('git', ['add', name], { cwd: a });
  execFileSync('git', ['branch', '-m', 'renamed'], { cwd: a });
  assert.equal(readFileSync(second, 'utf8'), 'fixture\n');
  assert.equal(execFileSync('git', ['status', '--porcelain', '--branch'], { cwd: b, encoding: 'utf8' }), '## main\n');
});

for (const pending of [true, false]) {
  for (const command of ['spawn', 'step', 'review', 'report', 'lead']) {
    test(`${command} CLI dry-run reads ${pending ? 'an interrupted' : 'a clean'} journal without recovery or writes`, async (t) => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-plan-cli-')));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const home = path.join(root, '.promptobus');
      const engine = planningJournal(home, planTask, { pending });
      const repo = path.join(root, 'repo');
      const tracked = copyPreviewRepo(repo, 'tracked.txt');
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
        lead: [
          'lead',
          '--task',
          newPlanTask,
          '--brief',
          brief,
          '--permission-mode',
          'full-access',
          '--harness',
          'codex',
        ],
      }[command];
      const shared = command === 'lead' || command === 'report';
      writeHostConfig(root, { tools: shared ? ['opencode', 'cursor', 'codex'] : ['codex', 'claude'] });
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
        const env = { ...process.env, PROMPTOBUS_HOME: home, PROMPTOBUS_SERVICE_HOME: path.join(root, 'service') };
        const ambiguity = spawnSync(
          process.execPath,
          [path.join(here, '..', 'bin', 'promptobus.js'), ...args.slice(0, -2)],
          {
            cwd: root,
            env,
            encoding: 'utf8',
          },
        );
        assert.equal(ambiguity.status, 1, ambiguity.stderr);
        assert.match(ambiguity.stderr, /Multiple harnesses are eligible.*--harness/);
        assert.match(ambiguity.stderr, /codex/);
        assert.match(ambiguity.stderr, shared ? /opencode/ : /claude/);
        assert.doesNotMatch(ambiguity.stderr, /bus recovery/);
        assert.equal(
          planningTreeHash(root),
          before,
          'ambiguity changed the checkout or recovered the interrupted link',
        );

        const refusalHost = createStandaloneHost({ cwd: root, home, version: host.version });
        const reject = async (argv, reason) => {
          const stop = new Error('CLI exited');
          const diagnostics = [];
          const record = (line) => diagnostics.push(line);
          const warn = t.mock.method(console, 'warn', record);
          const error = t.mock.method(console, 'error', record);
          let refusal;
          const exit = t.mock.method(process, 'exit', (code) => {
            // The CLI can catch the mock's throw and call fail again. A real exit ends at the first call.
            refusal ??= { code, err: diagnostics.join('\n') };
            throw stop;
          });
          try {
            await assert.rejects(
              () => runPromptobus(argv, { host: refusalHost, cwd: root, env }),
              (e) => e === stop,
            );
            assert.equal(refusal.code, 1, refusal.err);
            assert.match(refusal.err, reason);
            assert.doesNotMatch(refusal.err, /bus recovery/);
            assert.equal(
              planningTreeHash(root),
              before,
              'refusal changed the checkout or recovered the interrupted link',
            );
          } finally {
            exit.mock.restore();
            error.mock.restore();
            warn.mock.restore();
          }
        };
        await reject(
          [...args.slice(0, -1), 'cursor'],
          command === 'lead'
            ? /managed root lead supports only|not supported for orchestrator/
            : command === 'report'
              ? /ADR-024/
              : /not declared/,
        );
        await reject([...args.slice(0, -1), ''], /non-empty harness id/);
        if (command === 'report') await reject([...args, '--question', 'test'], /cannot use launch options/);
        await capture(async () => {
          assert.equal(await runPromptobus(['status', '--task', planTask], { host, cwd: root, env: {} }), 0);
        });
        assert.equal(engine.readTask(planTask).participants.length, 2, 'real store open still recovers');
        assert.notEqual(planningTreeHash(root), before);
      }
    });
  }
}

function launchPreviewFixture(t, tools = ['claude']) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-launch-preview-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.promptobus');
  const repo = path.join(root, 'repo');
  const brief = path.join(root, 'brief.md');
  writeHostConfig(root, { tools });
  const file = copyPreviewRepo(repo, 'fixture.txt');
  writeFileSync(file, 'edited fixture\n');
  writeFileSync(brief, '# Preview fixture\n');
  const engine = planningJournal(home, planTask, { pending: false });
  return { root, home, repo, brief, engine };
}

for (const command of ['spawn', 'review']) {
  test(`${command} preview does not start a harness when local observations are absent`, (t) => {
    const { root, repo, brief, engine } = launchPreviewFixture(t);
    const bin = path.join(root, 'bin');
    const marker = path.join(root, 'harness-started');
    stubCommand(
      bin,
      'claude',
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));
      console.log('[]');`,
    );
    if (command === 'review')
      engine.addParticipant(
        planTask,
        participantRecord('reviewer:repo', {
          harness: 'claude',
          sessionRef: 'unobserved-reviewer',
          sessionId: 'reviewer-id',
        }),
      );
    const args =
      command === 'review'
        ? ['review', repo, '--task', planTask, '--base', 'HEAD', '--harness', 'claude']
        : ['spawn', '--repo', 'repo', '--task', planTask, '--brief', brief, '--refresh', '--prefer', 'speed'];
    const before = planningTreeHash(root);
    const cli = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'promptobus.js'), ...args, '--dry-run'], {
      cwd: root,
      env: {
        ...process.env,
        PROMPTOBUS_ROUTING_STATE_DIR: path.join(root, 'empty-state'),
        PATH: bin + path.delimiter + process.env.PATH,
      },
      encoding: 'utf8',
    });
    const output = cli.stdout + cli.stderr;
    assert.equal(fs.existsSync(marker), false, 'preview started the Claude fixture');
    assert.equal(cli.status, command === 'review' ? 0 : 1, output);
    assert.match(output, command === 'review' ? /session liveness is not confirmed/ : /inventory unavailable/);
    assert.equal(planningTreeHash(root), before);
  });
}

test('library review preview reuses cached Claude observations without a second harness start', (t) => {
  const { root, repo, home, engine } = launchPreviewFixture(t);
  const marker = path.join(root, 'registry-reads');
  const bin = path.join(root, 'bin');
  stubCommand(
    bin,
    'claude',
    `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(marker)}, 'read');
    console.log('[]');`,
  );
  engine.addParticipant(
    planTask,
    participantRecord('reviewer:repo', {
      harness: 'claude',
      sessionRef: 'reviewer-absent-from-observed-list',
      sessionId: 'reviewer-id',
    }),
  );
  const cli = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createStandaloneHost } from './dist/host-index.js';
    import { bindHarnessBins } from './lib/harness-home.js';
    import { readBgSessions } from './lib/liftoff.js';
    import { planReview } from './lib/review.js';
    const host = createStandaloneHost({ cwd: ${JSON.stringify(root)}, home: ${JSON.stringify(home)} });
    bindHarnessBins(host);
    assert.deepEqual(readBgSessions().list, []);
    const plan = planReview(host, {
      target: ${JSON.stringify(repo)}, task: ${JSON.stringify(planTask)}, base: 'HEAD', harness: 'claude',
    });
    assert.equal(plan.sessionState, 'dead');
    assert.equal(readFileSync(${JSON.stringify(marker)}, 'utf8'), 'read');
  `,
    ],
    {
      cwd: path.join(here, '..'),
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
      encoding: 'utf8',
    },
  );
  assert.equal(cli.status, 0, cli.stderr);
});

for (const race of ['message-order head changed', 'intent moved to quarantine']) {
  test(`approver preview refuses when ${race} during facts read`, (t) => {
    const { root, repo, home, engine } = launchPreviewFixture(t);
    const worker = participantRecord('worker:repo');
    engine.addParticipant(planTask, worker);
    const send = () =>
      engine.sendSync(planTask, { from: 'orchestrator', to: [worker.id], type: 'task', body: 'fixture' });
    send();
    const host = createStandaloneHost({ cwd: root, home, config: { tools: ['claude'] } });
    const quarantine = race === 'intent moved to quarantine';
    let afterWriter;
    let pending;
    if (quarantine) {
      const now = new Date();
      pending = commitIntent(
        home,
        planTask,
        newMessage(planTask, 'orchestrator', [worker.id], 'task', 'pending', null, now),
        now,
      );
      mkdirSync(brokenMessagesDir(home, planTask), { recursive: true });
    }
    const target = quarantine ? intentsDir(home, planTask) : messagesDir(home, planTask);
    const change = (dir) => {
      if (dir !== target || afterWriter !== undefined) return;
      afterWriter = '';
      if (quarantine) {
        fs.renameSync(
          intentFile(home, planTask, pending.id),
          path.join(brokenMessagesDir(home, planTask), pending.id + '.json'),
        );
      } else {
        send();
      }
      afterWriter = planningTreeHash(root);
    };
    const readdir = fs.readdirSync;
    const opendir = fs.opendirSync;
    fs.readdirSync = (dir, ...args) => {
      change(dir);
      return readdir(dir, ...args);
    };
    fs.opendirSync = (dir, ...args) => {
      change(dir);
      return opendir(dir, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => planApprover(host, { target: repo, task: planTask }),
        quarantine ? /unresolved broken message/ : /message order.*(?:busy|changed)/,
      );
    } finally {
      fs.readdirSync = readdir;
      fs.opendirSync = opendir;
      syncBuiltinESMExports();
    }
    assert.ok(afterWriter, 'fixture writer reached the facts read');
    assert.equal(planningTreeHash(root), afterWriter, 'preview wrote beyond the fixture writer');
  });
}

function withGitTrace(trace, work) {
  const prior = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  return Promise.resolve()
    .then(work)
    .finally(() => {
      if (prior === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = prior;
    });
}

for (const entry of ['CLI', 'library']) {
  test(`${entry} review preview refuses an external clean filter before invoking it`, async (t) => {
    const { root, repo, home } = launchPreviewFixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    const bin = path.join(root, 'bin');
    const marker = path.join(root, 'clean-filter-started');
    const trace = path.join(root, 'filter.trace');
    stubCommand(
      bin,
      'preview-mark-clean',
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'started');
      process.stdin.pipe(process.stdout);
      `,
    );
    git(
      'config',
      'filter.fixture.clean',
      [process.execPath, path.join(bin, 'preview-mark-clean.stub.mjs')].map((arg) => JSON.stringify(arg)).join(' '),
    );
    git('config', 'filter.fixture.required', 'true');
    const host = createStandaloneHost({ cwd: root, home });
    const args = ['review', repo, '--task', planTask, '--base', 'HEAD'];
    assert.match(planReview(host, { target: repo, task: planTask, base: 'HEAD' }).diff, /edited fixture/);
    assert.equal(existsSync(marker), false, 'a configured but unassigned filter stays idle');
    writeFileSync(path.join(repo, '.gitattributes'), 'fixture.txt filter=fixture\n');
    const before = planningTreeHash(repo);
    const homeBefore = planningTreeHash(home);
    const verdict = await withGitTrace(trace, async () => {
      if (entry === 'CLI')
        return (await expectFail(() => runPromptobus([...args, '--dry-run'], { host, cwd: root, env: {} }))).out;
      return planReview(host, { target: repo, task: planTask, base: 'HEAD' }).refusal ?? '';
    });
    assert.equal(existsSync(marker), false, 'preview started the external clean filter');
    assert.doesNotMatch(readFileSync(trace, 'utf8'), /run_command:.*preview-mark-clean/);
    assert.match(verdict, /external Git filter "fixture".*"fixture.txt"/);
    assert.equal(planningTreeHash(repo), before);
    assert.equal(planningTreeHash(home), homeBefore);

    host.resolveToolBin = () => ({ ok: false, reason: 'fixture refuses reviewer tool after diff' });
    const runtime = await expectFail(() => runPromptobus(args, { host, cwd: root, env: {} }));
    assert.match(runtime.out, /fixture refuses reviewer tool after diff/);
    assert.equal(readFileSync(marker, 'utf8'), 'started');
  });
}

for (const entry of ['CLI', 'library']) {
  test(`${entry} review preview matches Git for CRLF with -text from core.attributesFile`, async (t) => {
    const { root, repo, home } = launchPreviewFixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
    const attributes = path.join(root, 'effective attributes');
    const included = path.join(root, 'included git config');
    const earlier = path.join(root, 'earlier attributes');
    writeFileSync(earlier, 'fixture.txt text\n');
    writeFileSync(attributes, 'fixture.txt -text\n');
    git('config', 'core.autocrlf', 'true');
    git('config', 'core.attributesFile', earlier);
    git(
      'config',
      '-f',
      included,
      'core.attributesFile',
      entry === 'CLI' ? attributes : path.relative(repo, attributes),
    );
    git('config', '--add', 'include.path', included);
    writeFileSync(path.join(repo, 'fixture.txt'), 'fixture\r\n');

    const expectedPatch = git('diff', 'HEAD', '--', 'fixture.txt');
    assert.ok(expectedPatch.includes('+fixture\r\n'), 'ordinary Git keeps the CRLF change');
    const expectedPaths = git('diff', '--name-only', 'HEAD').trim();
    const expectedStat = git('diff', '--stat', 'HEAD').trim();
    assert.equal(expectedPaths, 'fixture.txt');
    const before = planningTreeHash(root);
    const host = createStandaloneHost({ cwd: root, home });
    if (entry === 'CLI') {
      const quote = await capture(async () => {
        assert.equal(
          await runPromptobus(['review', repo, '--task', planTask, '--base', 'HEAD', '--dry-run'], {
            host,
            cwd: root,
            env: {},
          }),
          0,
        );
      });
      assert.match(quote, /modified tracked paths: fixture\.txt/);
      assert.equal(quote.match(/Change summary:\n([\s\S]*?)\n\n/)?.[1].trim(), expectedStat);
    } else {
      const plan = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
      assert.equal(plan.diff, expectedPatch);
      assert.deepEqual(plan.snapshot.modifiedTracked, expectedPaths.split('\n'));
    }
    assert.equal(planningTreeHash(root), before);
  });
}

for (const entry of ['CLI', 'library']) {
  test(`${entry} review preview refuses before diff when info/attributes overrides CRLF conversion`, async (t) => {
    const { root, repo, home } = launchPreviewFixture(t);
    const checkout = entry === 'CLI' ? repo : path.join(root, 'linked');
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
    if (entry === 'library') git(repo, 'worktree', 'add', '-b', 'linked', checkout);
    git(checkout, 'config', 'core.autocrlf', 'true');
    const userAttributes = path.join(root, 'user attributes');
    writeFileSync(userAttributes, 'fixture.txt text\n');
    git(checkout, 'config', 'core.attributesFile', userAttributes);
    writeFileSync(path.join(checkout, '.gitattributes'), 'fixture.txt text\n');
    writeFileSync(path.join(checkout, 'fixture.txt'), 'fixture\r\n');
    const info = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'info/attributes').trim();
    mkdirSync(path.dirname(info), { recursive: true });
    writeFileSync(info, 'fixture.txt -text\n');
    if (entry === 'library')
      assert.equal(info, git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/attributes').trim());
    assert.match(git(checkout, 'diff', 'HEAD', '--', 'fixture.txt'), /[+]fixture\r\n/);

    const before = planningTreeHash(root);
    const host = createStandaloneHost({ cwd: root, home });
    const spawn = childProcess.spawnSync;
    let comparisons = 0;
    childProcess.spawnSync = (command, args, options) => {
      if (command === 'git' && args.includes('diff')) comparisons++;
      return spawn(command, args, options);
    };
    syncBuiltinESMExports();
    let result;
    try {
      result =
        entry === 'CLI'
          ? await expectFail(() =>
              runPromptobus(['review', checkout, '--task', planTask, '--base', 'HEAD', '--dry-run'], {
                host,
                cwd: root,
                env: {},
              }),
            )
          : planReview(host, { target: checkout, task: planTask, base: 'HEAD' });
    } finally {
      childProcess.spawnSync = spawn;
      syncBuiltinESMExports();
    }
    assert.equal(comparisons, 0, 'preview compared files without repository attributes');
    if (entry === 'CLI') assert.equal(result.failed, true);
    const refusal = entry === 'CLI' ? result.out : result.refusal;
    assert.match(refusal, /review preview cannot preserve repository Git attributes/);
    assert.ok(refusal.includes(info), refusal);
    assert.equal(planningTreeHash(root), before);
  });
}

test('review preview discards the diff if info/attributes appears during comparison', (t) => {
  const { root, repo, home } = launchPreviewFixture(t);
  const info = path.join(repo, '.git', 'info', 'attributes');
  const host = createStandaloneHost({ cwd: root, home });
  const spawn = childProcess.spawnSync;
  let afterWriter;
  let comparisons = 0;
  childProcess.spawnSync = (command, args, options) => {
    if (command === 'git' && args.includes('diff')) {
      comparisons++;
      if (args.includes('--numstat')) {
        writeFileSync(info, 'fixture.txt -text\n');
        afterWriter = planningTreeHash(root);
      }
    }
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
  try {
    const plan = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
    assert.equal(comparisons, 2, 'fixture reached both comparisons');
    assert.ok(afterWriter, 'fixture writer reached the changed-path comparison');
    assert.match(plan.refusal ?? '', /review preview cannot preserve repository Git attributes/);
    assert.ok(plan.refusal.includes(info));
    assert.equal(planningTreeHash(root), afterWriter);
  } finally {
    childProcess.spawnSync = spawn;
    syncBuiltinESMExports();
  }
});

test('review preview keeps system and user sources, worktree nesting and index fallback in Git attribute order', (t) => {
  const { root, repo, home } = launchPreviewFixture(t);
  const oldXdg = process.env.XDG_CONFIG_HOME;
  const oldSystem = process.env.GIT_ATTR_NOSYSTEM;
  t.after(() => {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
    if (oldSystem === undefined) delete process.env.GIT_ATTR_NOSYSTEM;
    else process.env.GIT_ATTR_NOSYSTEM = oldSystem;
  });
  const xdg = path.join(root, 'xdg');
  const nested = path.join(repo, 'sub');
  mkdirSync(path.join(xdg, 'git'), { recursive: true });
  mkdirSync(nested);
  process.env.XDG_CONFIG_HOME = xdg;
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  const commit = () =>
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'attrs fixture');
  const file = 'sub/fixture.txt';
  const nestedAttributes = path.join(nested, '.gitattributes');
  writeFileSync(path.join(repo, 'fixture.txt'), 'fixture\n');
  writeFileSync(path.join(repo, file), 'fixture\n');
  git('add', file);
  commit();
  git('config', 'core.autocrlf', 'true');
  writeFileSync(path.join(repo, file), 'fixture\r\n');

  const host = createStandaloneHost({ cwd: root, home });
  const compare = (stage, dirty) => {
    const expected = git('diff', '--name-only', 'HEAD').trim().split('\n').filter(Boolean).sort();
    assert.equal(expected.includes(file), dirty, `ordinary Git: ${stage}`);
    const before = planningTreeHash(root);
    const plan = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
    assert.deepEqual(plan.snapshot.modifiedTracked, expected, stage);
    assert.equal(planningTreeHash(root), before, stage);
  };
  writeFileSync(path.join(xdg, 'git', 'attributes'), `${file} -text\n`);
  for (const disabled of ['0', '1']) {
    process.env.GIT_ATTR_NOSYSTEM = disabled;
    const spawn = childProcess.spawnSync;
    const standard = spawn('git', ['-C', repo, 'var', 'GIT_ATTR_SYSTEM'], { encoding: 'utf8' });
    assert.equal(standard.status, disabled === '0' ? 0 : 1);
    let comparisons = 0;
    childProcess.spawnSync = (command, args, options) => {
      if (command === 'git' && args.includes('diff') && args.includes('--no-lazy-fetch')) {
        comparisons++;
        const check = spawn(command, [...args.slice(0, args.indexOf('diff')), 'var', 'GIT_ATTR_SYSTEM'], options);
        assert.equal(check.status, standard.status, 'system attributes enablement');
        assert.equal(check.stdout, standard.stdout, 'system attributes location');
      }
      return spawn(command, args, options);
    };
    syncBuiltinESMExports();
    try {
      compare(`default user file, GIT_ATTR_NOSYSTEM=${disabled}`, true);
    } finally {
      childProcess.spawnSync = spawn;
      syncBuiltinESMExports();
    }
    assert.equal(comparisons, 2);
  }

  const user = path.join(root, 'configured attributes');
  writeFileSync(user, `${file} text\n`);
  git('config', 'core.attributesFile', user);
  compare('configured user file takes the place of XDG attributes', false);
  writeFileSync(path.join(repo, '.gitattributes'), `${file} -text\n`);
  compare('checkout root overrides the user file', true);
  writeFileSync(nestedAttributes, 'fixture.txt text\n');
  compare('nearest directory overrides the checkout root', false);
  git('add', 'sub/.gitattributes');
  commit();
  rmSync(nestedAttributes);
  compare('checkout file missing, nested attributes read from the index', false);
  writeFileSync(nestedAttributes, 'fixture.txt binary\n');
  compare('checkout takes precedence over index and can use the built-in binary macro', true);
});

test('review preview pins Git attribute tree selectors before isolating refs', (t) => {
  const { root, repo, home } = launchPreviewFixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  writeFileSync(path.join(repo, '.gitattributes'), 'fixture.txt -text\n');
  git('add', '.gitattributes');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'attr source');
  writeFileSync(path.join(repo, '.gitattributes'), 'fixture.txt text\n');
  writeFileSync(path.join(repo, 'fixture.txt'), 'fixture\r\n');
  git('config', 'core.autocrlf', 'true');
  git('config', 'attr.tree', 'refs/heads/main');
  const host = createStandaloneHost({ cwd: root, home });
  const compare = (hasCrLfChange) => {
    const ordinary = git('diff', 'HEAD');
    assert.equal(ordinary.includes('+fixture\r\n'), hasCrLfChange);
    const before = planningTreeHash(root);
    const plan = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
    assert.equal(plan.diff, ordinary);
    assert.equal(planningTreeHash(root), before);
  };
  compare(true);
  const oldSource = process.env.GIT_ATTR_SOURCE;
  process.env.GIT_ATTR_SOURCE = 'HEAD^';
  try {
    compare(false);
    process.env.GIT_ATTR_SOURCE = 'refs/heads/missing-attributes';
    const missing = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
    assert.match(missing.refusal, /review preview cannot resolve Git attribute tree "refs\/heads\/missing-attributes"/);
    git('config', 'filter.lfs.clean', 'cat');
    const missingWithFilter = planReview(host, { target: repo, task: planTask, base: 'HEAD' });
    assert.match(
      missingWithFilter.refusal,
      /review preview cannot resolve Git attribute tree "refs\/heads\/missing-attributes"/,
    );
  } finally {
    if (oldSource === undefined) delete process.env.GIT_ATTR_SOURCE;
    else process.env.GIT_ATTR_SOURCE = oldSource;
  }
});

for (const entry of ['CLI', 'library', 'library with core.attributesFile']) {
  test(`${entry} review preview cannot start a filter installed at compare time`, async (t) => {
    const { root, repo, home } = launchPreviewFixture(t);
    const marker = path.join(root, 'late-filter-called');
    const filter = path.join(root, 'late-filter.mjs');
    const trace = path.join(root, 'late-filter.trace');
    writeFileSync(
      filter,
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'called');
      process.stdin.pipe(process.stdout);
    `,
    );
    const configuredAttributes = entry === 'library with core.attributesFile';
    const attributes = configuredAttributes ? path.join(root, 'allowed attributes') : path.join(repo, '.gitattributes');
    if (entry === 'CLI') writeFileSync(attributes, 'fixture.txt filter=late\n');
    else execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: repo, stdio: 'pipe' });
    if (configuredAttributes) {
      writeFileSync(attributes, 'fixture.txt -text\n');
      execFileSync('git', ['config', 'core.attributesFile', attributes], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['config', 'core.autocrlf', 'true'], { cwd: repo, stdio: 'pipe' });
    }
    if (configuredAttributes) writeFileSync(path.join(repo, 'fixture.txt'), 'edited fixture\r\n');
    const child = childProcess.spawnSync;
    const host = createStandaloneHost({ cwd: root, home });
    const args = ['review', repo, '--task', planTask, '--base', 'HEAD'];
    let afterWriter;
    let compares = 0;
    childProcess.spawnSync = (command, argv, options) => {
      if (command === 'git' && argv.includes('diff')) {
        compares++;
        if (afterWriter === undefined) {
          if (entry !== 'CLI') writeFileSync(attributes, 'fixture.txt -text filter=late\n');
          execFileSync(
            'git',
            [
              'config',
              ...(entry !== 'CLI' ? ['--worktree'] : []),
              'filter.late.clean',
              [process.execPath, filter].map((arg) => JSON.stringify(arg)).join(' '),
            ],
            { cwd: repo, stdio: 'pipe' },
          );
          afterWriter = [repo, home].map(planningTreeHash);
        }
      }
      return child(command, argv, options);
    };
    syncBuiltinESMExports();
    let preview;
    try {
      preview = await withGitTrace(trace, async () => {
        if (entry === 'CLI') {
          let code;
          const out = await capture(async () => {
            code = await runPromptobus([...args, '--dry-run'], { host, cwd: root, env: {} });
          });
          return { code, out };
        }
        return planReview(host, { target: repo, task: planTask, base: 'HEAD' });
      });
    } finally {
      childProcess.spawnSync = child;
      syncBuiltinESMExports();
    }
    assert.ok(afterWriter, 'fixture writer reached the actual diff');
    assert.equal(existsSync(marker), false, 'comparison started the newly installed external Git filter');
    assert.doesNotMatch(readFileSync(trace, 'utf8'), /run_command:.*late-filter\.mjs/);
    assert.equal(compares, 2, 'patch and changed-path comparisons were both exercised');
    // The test trace is intentionally outside the checkout and journal.
    assert.deepEqual([repo, home].map(planningTreeHash), afterWriter, 'only the fixture writer changed repo files');
    if (entry === 'CLI') {
      assert.equal(preview.code, 0);
      assert.match(preview.out, /modified tracked paths: fixture.txt/);
    } else assert.match(preview.diff, configuredAttributes ? /edited fixture\r\n/ : /edited fixture/);
    host.resolveToolBin = () => ({ ok: false, reason: 'fixture stops runtime after comparison' });
    const real = await expectFail(() => runPromptobus(args, { host, cwd: root, env: {} }));
    assert.match(real.out, /fixture stops runtime after comparison/);
    assert.equal(readFileSync(marker, 'utf8'), 'called');
  });
}

test('filter-free review preview reads a SHA-256 linked worktree and split index', (t) => {
  const { root, home } = launchPreviewFixture(t);
  const repo = path.join(root, 'sha256');
  const checkout = path.join(root, 'linked');
  execFileSync('git', ['init', '-b', 'main', '--object-format=sha256', repo], { stdio: 'pipe' });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  writeFileSync(path.join(repo, 'tracked.txt'), 'original\n');
  git('add', 'tracked.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
  git('worktree', 'add', '-b', 'linked', checkout);
  execFileSync('git', ['update-index', '--split-index'], { cwd: checkout, stdio: 'pipe' });
  writeFileSync(path.join(checkout, 'tracked.txt'), 'modified in linked worktree\n');
  const before = planningTreeHash(root);
  const host = createStandaloneHost({ cwd: root, home });
  const plan = planReview(host, { target: checkout, task: planTask, base: 'HEAD' });
  assert.match(plan.diff, /modified in linked worktree/);
  assert.match(plan.snapshot.head, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.snapshot.modifiedTracked, ['tracked.txt']);
  assert.equal(planningTreeHash(root), before);
});

function partialClone(t) {
  const { root, repo: source, home } = launchPreviewFixture(t);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  const base = git(source, 'rev-parse', 'HEAD');
  const blob = git(source, 'rev-parse', 'HEAD:fixture.txt');
  git(source, 'add', 'fixture.txt');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'edited');
  const checkout = path.join(root, 'partial');
  git(root, 'clone', '--no-checkout', '--filter=blob:none', pathToFileURL(source).href, checkout);
  git(checkout, 'checkout', '-q', 'HEAD');
  assert.ok(git(checkout, 'rev-list', '--objects', '--missing=print', 'HEAD').split('\n').includes(`?${blob}`));
  return { root, source, home, checkout, base, blob };
}

test(
  'partial clone preview refuses Git without the no-lazy-fetch option before an object read',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, source, home, checkout, base } = partialClone(t);
    const bin = path.join(root, 'old-git');
    const commands = path.join(root, 'git-commands.jsonl');
    const gitPath = process.env.PATH.split(path.delimiter)
      .map((dir) => path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git'))
      .find(existsSync);
    assert.ok(gitPath, 'fixture needs the installed Git executable');
    stubCommand(
      bin,
      'git',
      `
    import { appendFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(commands)}, JSON.stringify(args) + '\\n');
    if (args.includes('--no-lazy-fetch')) {
      console.error('unknown option: --no-lazy-fetch');
      process.exit(129);
    }
    const env = { ...process.env };
    delete env.GIT_NO_LAZY_FETCH;
    process.exit(spawnSync(${JSON.stringify(gitPath)}, args, { env, stdio: 'inherit' }).status ?? 1);
  `,
    );
    const oldPath = process.env.PATH;
    const trace = path.join(root, 'old-git.trace');
    const before = [checkout, source, home].map(planningTreeHash);
    const host = createStandaloneHost({ cwd: root, home });
    process.env.PATH = bin + path.delimiter + oldPath;
    let outcome;
    try {
      outcome = await withGitTrace(trace, () =>
        expectFail(() =>
          runPromptobus(['review', checkout, '--task', planTask, '--base', base, '--dry-run'], {
            host,
            cwd: root,
            env: {},
          }),
        ),
      );
      assert.doesNotMatch(
        existsSync(trace) ? readFileSync(trace, 'utf8') : '',
        /git fetch|git-upload-pack|upload-pack /,
        'preview dispatched a fetch with Git that cannot disable lazy fetch',
      );
      assert.match(outcome.out, /Git does not support --no-lazy-fetch/);
      assert.throws(
        () => planReview(host, { target: checkout, task: planTask, base }),
        /Git does not support --no-lazy-fetch/,
      );
    } finally {
      process.env.PATH = oldPath;
    }
    const seen = readFileSync(commands, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(
      seen.some((args) => args.includes('diff') || args.includes('merge-base')),
      false,
    );
    assert.deepEqual([checkout, source, home].map(planningTreeHash), before);
  },
);

for (const entry of ['CLI', 'library']) {
  test(`${entry} review preview identifies a missing blob without contacting the promisor`, async (t) => {
    const { root, source, home, checkout, base, blob } = partialClone(t);
    const trace = path.join(root, 'git-preview.trace');
    const previousTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    const host = createStandaloneHost({ cwd: root, home });
    const args = ['review', checkout, '--task', planTask, '--base', base, '--dry-run'];
    const before = planningTreeHash(checkout);
    const sourceBefore = planningTreeHash(source);
    const homeBefore = planningTreeHash(home);
    let verdict;
    try {
      if (entry === 'CLI') {
        const outcome = await expectFail(() => runPromptobus(args, { host, cwd: root, env: {} }));
        verdict = outcome.out;
      } else {
        const plan = planReview(host, { target: checkout, task: planTask, base });
        verdict = plan.refusal ?? '';
      }
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
    }
    assert.doesNotMatch(
      readFileSync(trace, 'utf8'),
      /git fetch|git-upload-pack|upload-pack /,
      'preview contacted the promisor source',
    );
    assert.match(verdict, /missing local Git object/i);
    assert.ok(verdict.includes(blob), verdict);
    assert.equal(planningTreeHash(checkout), before);
    assert.equal(planningTreeHash(source), sourceBefore);
    assert.equal(planningTreeHash(home), homeBefore);

    const runtimeTrace = path.join(root, 'git-runtime.trace');
    host.resolveToolBin = () => ({ ok: false, reason: 'fixture refuses reviewer tool after diff' });
    process.env.GIT_TRACE = runtimeTrace;
    try {
      const runtime = await expectFail(() => runPromptobus(args.slice(0, -1), { host, cwd: root, env: {} }));
      assert.equal(runtime.failed, true);
      assert.match(runtime.out, /fixture refuses reviewer tool after diff/);
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
    }
    assert.match(
      readFileSync(runtimeTrace, 'utf8'),
      /git fetch|git-upload-pack|upload-pack /,
      'real review still obtains missing objects',
    );
    const prepared = planningTreeHash(checkout);
    const plan = planReview(host, { target: checkout, task: planTask, base });
    assert.match(plan.diff, /edited fixture/);
    assert.equal(planningTreeHash(checkout), prepared);
  });
}

test('approver preview accepts large valid journal records', async (t) => {
  const { root, repo, home, engine } = launchPreviewFixture(t);
  const worker = participantRecord('worker:repo', { worktree: repo });
  const reviewer = participantRecord('reviewer:repo', { reviewSubject: repo });
  engine.addParticipant(planTask, worker);
  engine.addParticipant(planTask, reviewer);
  for (const actor of [worker, reviewer]) {
    engine.sendSync(planTask, { from: 'orchestrator', to: [actor.id], type: 'task', body: 'fixture' });
    engine.sendSync(planTask, {
      from: actor.id,
      to: ['orchestrator'],
      type: 'result',
      body: 'x'.repeat(1024 * 1024 + 1),
    });
  }
  assert.equal(engine.facts(planTask).messages.filter((message) => message.type === 'result').length, 2);
  const before = planningTreeHash(root);
  const host = createStandaloneHost({ cwd: root, home });
  const plan = planApprover(host, { target: repo, task: planTask });
  assert.equal(plan.address, 'approver:repo');
  assert.equal(planningTreeHash(root), before);
});

test('approver preview refuses a valid canonical message reached through a symlink', (t) => {
  const { root, repo, home, engine } = launchPreviewFixture(t);
  const worker = participantRecord('worker:repo');
  engine.addParticipant(planTask, worker);
  const { message } = engine.sendSync(planTask, {
    from: 'orchestrator',
    to: [worker.id],
    type: 'task',
    body: 'fixture',
  });
  const file = path.join(messagesDir(home, planTask), message.id + '.json');
  const moved = path.join(root, 'original-message.json');
  fs.renameSync(file, moved);
  fs.symlinkSync(moved, file);
  const before = planningTreeHash(root);
  const host = createStandaloneHost({ cwd: root, home });
  assert.throws(() => planApprover(host, { target: repo, task: planTask }), /owned regular-file boundary/);
  assert.equal(fs.readlinkSync(file), moved);
  assert.equal(planningTreeHash(root), before);
});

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
