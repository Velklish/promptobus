import './home.mjs';
await import('./routing-fixture.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { recoveryCount } from './planning-recover-counter.mjs';
import { capture, captureSplit, expectFail } from './console.mjs';
const { makeSandbox, writeHostConfig } = await import('./sandbox.mjs');
const { planningJournal, planningTreeHash } = await import('./planning-journal.mjs');
const { hostOf } = await import('../lib/host.js');
const { planLead, lead } = await import('../lib/lead.js');
const { bus, participantOf, claimWarden, clearWarden, participantRecord, taskExists, taskFile, upsertParticipant } =
  await import('../lib/store.js');
const { wardenLine } = await import('../lib/status.js');
const { runPromptobus, helpText } = await import('../lib/cli.js');
const { sessionFile, dropSession, readSession, writeSession, threadStartConfig, recoveryPrompt } =
  await import('../lib/codex-session.js');
const { codexDriver, participantCodexHome } = await import('../lib/driver-codex.js');
const { reviewerFiles } = await import('../lib/reviewer-files.js');
const { requireProcess } = await import('../lib/service-state.js');
const { prepareNativeContext } = await import('../lib/native-participant-context.js');

function workspace() {
  const root = makeSandbox('promptobus-lead-');
  writeHostConfig(root, { tools: ['codex'] });
  const host = hostOf(root);
  const brief = path.join(root, 'assignment.md');
  writeFileSync(brief, '# Codex owns this task\nCoordinate the workers and accept their results.\n');
  const opts = {
    brief,
    task: 'lead-t20261001-000001',
    model: 'gpt-6-astra',
    permissionMode: 'full-access',
    dryRun: true,
  };
  const newLeadArgs = ['lead', '--permission-mode', 'full-access', '--brief', brief, '--task', opts.task];

  return { root, host, brief, opts, newLeadArgs };
}
for (const permissionMode of [undefined, 'workspace-write', 'read-only', 'bypassPermissions']) {
  test(
    'Codex rejects ' + (permissionMode ?? 'implicit permissions') + ' before reading the brief or resolving rules',
    async () => {
      const { host, opts, root } = workspace();
      host.collectRules = () => assert.fail('unsupported permission reached rules collection');
      await assert.rejects(
        planLead(host, { ...opts, permissionMode, brief: path.join(root, 'missing.md') }),
        /requires explicit --permission-mode full-access/,
      );
      assert.equal(taskExists(host.promptobusHome(), opts.task), false);
    },
  );
}

test('invalid task and unsupported harness fail before session preparation', async () => {
  const { host, opts, root } = workspace();
  await assert.rejects(planLead(host, { ...opts, task: '../outside', brief: path.join(root, 'absent.md') }), {
    message: 'invalid task id: «../outside»',
  });
  await assert.rejects(planLead(host, { ...opts, harness: 'cursor' }), /managed root|not supported/);
  assert.equal(taskExists(host.promptobusHome(), opts.task), false);
});

test('Codex preview describes an isolated full-access orchestrator without writing a task or home', async () => {
  const { host, opts } = workspace();
  const plan = await planLead(host, opts);
  assert.equal(plan.address, 'orchestrator');
  assert.equal(plan.task, opts.task);
  assert.ok(!plan.rootTask);
  assert.partialDeepStrictEqual(plan.launch.mcpConfig.mcpServers.promptobus.env, {
    PROMPTOBUS_ROLE: 'orchestrator',
    PROMPTOBUS_TASK: opts.task,
  });
  assert.deepEqual(plan.launch.files, []);
  assert.equal(plan.launch.trustProject, false);
  assert.ok(plan.launch.codexHome);
  assert.equal(plan.launch.rootSessionRecord, null);
  assert.equal(plan.model, opts.model);
  assert.equal(plan.launch.settings.sandbox, 'danger-full-access');
  assert.equal((await planLead(host, { ...opts, model: undefined })).model, 'gpt-6-astra');
  assert.equal(threadStartConfig({ role: 'orchestrator' })['features.hooks'], false);
  assert.match(plan.prompt, /Codex root orchestrator/);
  assert.match(plan.prompt, /promptobus_mailbox/);
  assert.match(plan.prompt, /Coordinate the workers/);
  assert.doesNotMatch(plan.prompt, /separate Claude Code/);
  assert.match(await capture(() => lead(host, opts)), /dry-run: nothing written/);
  assert.equal(taskExists(host.promptobusHome(), opts.task), false);
  assert.equal(existsSync(plan.launch.codexHome), false);
});

async function previewJournal({ root, host, opts, newLeadArgs }, pending, retained) {
  const home = host.promptobusHome();
  const journal = retained ? opts.task : 'planning-journal-t20261001-000004';
  const engine = planningJournal(home, journal, { pending, owner: retained ? managedOwner() : undefined });
  if (retained) writeSession({ ...retained, home, cwd: root });
  const before = planningTreeHash(root);
  const plan = await planLead(host, retained ? { resume: true, task: opts.task, dryRun: true } : opts);
  if (retained) assert.equal(plan.launch.resumeThreadId, retained.threadId);
  else assert.equal(plan.task, opts.task);
  assert.equal(recoveryCount(home), 0);
  assert.equal(planningTreeHash(root), before);

  const args = retained ? ['lead', '--resume', '--task', opts.task] : newLeadArgs;
  const preview = retained ? args : [...args, '--model', opts.model];
  const context = { host, cwd: root, env: {} };
  const { value, out, err } = await captureSplit(() => runPromptobus([...preview, '--dry-run'], context));
  const expected = 'root task: ' + opts.task;
  const diagnostic = `CLI exit ${value}; recover() calls: ${recoveryCount(home)}\nstdout:\n${out}\nstderr:\n${err}`;
  assert.equal(value, 0, diagnostic);
  assert.ok(out.includes(expected), 'missing ' + expected + '\n' + diagnostic);
  assert.match(out, /dry-run: nothing written/, diagnostic);
  assert.doesNotMatch(out + err, /bus recovery/, diagnostic);
  if (!retained) assert.equal(engine.taskExists(opts.task), false);
  assert.equal(recoveryCount(home), 0);
  assert.equal(planningTreeHash(root), before);
  assert.equal(engine.readTask(journal).participants.length, 1);
  if (!pending) return;

  const reason = 'fixture stops launch after recovery';
  host.resolveToolBin = () => ({ ok: false, reason });
  const real = await expectFail(() => runPromptobus(args, { host, cwd: root, env: {} }));
  assert.equal(real.failed, true, real.out);
  assert.ok(real.out.includes(reason), real.out);
  assert.equal(recoveryCount(home), 1);
  assert.equal(engine.readTask(journal).participants.length, 2);
}
for (const pending of [true, false]) {
  test(
    pending
      ? 'only runtime lead repairs the interrupted link'
      : 'first lead API and CLI leave the clean journal untouched',
    () => previewJournal(workspace(), pending),
  );
}

test('context preview separates unresolved inventory from missing confirmed resources', async () => {
  const { root, host, opts, newLeadArgs } = workspace();
  const coldResource = path.join(root, 'snapshots', 'required.md');
  const pendingContext = {
    status: 'preparation-required',
    requirements: [{ source: 'workspace resource inventory', ref: 'example-module#stable' }],
  };
  let planCalls = 0;
  let selectCalls = 0;
  host.planParticipantContext = ({ repoDir, role, task }) => {
    assert.equal(repoDir, realpathSync(root));
    assert.equal(role, 'orchestrator');
    assert.equal(task.id, opts.task);
    planCalls++;
    return pendingContext;
  };
  host.selectParticipantContext = () => {
    selectCalls++;
    return { rules: [], skills: [], resources: [{ path: coldResource, reason: 'Required reference' }] };
  };
  host.resolveToolBin = () => assert.fail('context planning resolved a launch executable');
  const coldOpts = { ...opts, contextPurpose: 'technical' };
  const coldBefore = planningTreeHash(root);
  assert.deepEqual(await planLead(host, coldOpts), pendingContext);

  assert.equal(planCalls, 1);
  assert.equal(selectCalls, 0);
  assert.equal(planningTreeHash(root), coldBefore);
  const { value, out, err } = await captureSplit(() =>
    runPromptobus([...newLeadArgs, '--context-purpose', 'technical', '--dry-run'], {
      host: host,
      cwd: root,
      env: {},
    }),
  );
  assert.equal(value, 0, out + err);
  assert.match(out + err, /workspace resource inventory · unresolved ref: example-module#stable/);
  assert.equal(planCalls, 2);
  assert.equal(selectCalls, 0);
  assert.equal(planningTreeHash(root), coldBefore);
  const missing = /Selected Host resource .* unavailable: ENOENT/;
  await assert.rejects(lead(host, { ...coldOpts, dryRun: false }), missing);
  assert.equal(planCalls, 2);
  assert.equal(selectCalls, 1);
  assert.equal(planningTreeHash(root), coldBefore);
  host.planParticipantContext = () => ({ status: 'ready' });
  await assert.rejects(planLead(host, coldOpts), missing);
  assert.equal(selectCalls, 2);
  mkdirSync(path.dirname(coldResource));
  writeFileSync(coldResource, 'Cached fixture bytes');
  const cachedBefore = planningTreeHash(root);
  const cachedPlan = await planLead(host, coldOpts);

  assert.equal(cachedPlan.selectedContext.resources[0].path, realpathSync(coldResource));
  assert.match(cachedPlan.prompt, /Cached fixture bytes/);
  assert.equal(planningTreeHash(root), cachedBefore);
  assert.equal(selectCalls, 3);
  rmSync(coldResource);
  host.planParticipantContext = () => pendingContext;
  assert.throws(
    () =>
      prepareNativeContext(host, {
        root: realpathSync(root),
        role: 'orchestrator',
        taskId: opts.task,
        options: coldOpts,
        participant: { metadata: { participantContext: cachedPlan.selectedContext } },
      }),
    /Selected Host resource .* unavailable: ENOENT/,
  );

  assert.equal(selectCalls, 4);
});

function managedOwner() {
  return participantRecord('orchestrator', {
    harness: 'codex',
    mode: 'managed',
    model: 'gpt-6-astra',
    owner: 'fixture-owner',
    sessionId: 'fixture-owner',
    sessionRef: 'existing-owner',
  });
}

test('existing owner resists takeover and warden identifies delivery without claiming injection', async (t) => {
  const { host, opts } = workspace();
  const home = host.promptobusHome();
  bus(home, { cli: host.version }).createTask({ id: opts.task, title: 'Already owned root', owner: managedOwner() });
  const file = taskFile(home, opts.task);
  const before = readFileSync(file);
  host.collectRules = () => assert.fail('existing task reached session preparation');
  await assert.rejects(planLead(host, opts), /already exists.*cannot replace/);
  assert.deepEqual(readFileSync(file), before);
  claimWarden(home, opts.task, { cli: host.version });
  t.after(() => clearWarden(home, opts.task));
  const actual = wardenLine(home, opts.task, host);
  assert.ok(actual.alive, actual.line);
  assert.match(actual.line, /delivery via codex$/);
  assert.doesNotMatch(actual.line, /injection proven on/);
});

test('managed Codex resume checks native history and current owner independently', async (t) => {
  const { root, host, opts } = workspace();
  const engine = bus(host.promptobusHome(), { cli: host.version });
  const existing = engine.createTask({ id: opts.task, title: 'Already owned root', owner: managedOwner() });
  const privateHome = participantCodexHome({ task: opts.task, address: 'orchestrator' });
  mkdirSync(privateHome, { recursive: true });
  const [oldHolder, oldApp] = await Promise.all(
    [0, 1].map(async () => {
      const child = spawn(
        process.execPath,
        ['-e', 'process.send("ready");process.once("message",()=>process.exit(0));'],
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      await new Promise((resolve) => child.once('message', resolve));
      const identity = requireProcess(child.pid),
        closed = new Promise((resolve) => child.once('close', resolve));
      child.send('exit');
      return { ...identity, status: await closed };
    }),
  );

  for (const process of [oldHolder, oldApp]) {
    assert.equal(process.status, 0);
    assert.ok(Number.isSafeInteger(process.pid));
  }
  assert.notEqual(oldHolder.pid, oldApp.pid);
  const appProcess = { pid: oldApp.pid, birth: oldApp.birth };
  const nativeAdmission = {
    harness: 'codex',
    nativeStore: realpathSync(privateHome),
    nativeId: 'fixture-owner',
    process: appProcess,
  };
  // Private known current-version state exercises resume planning, not native genesis.
  const retained = {
    ref: 'existing-owner',
    threadId: 'fixture-owner',
    role: 'orchestrator',
    launchId: 'retained-current-generation',
    nativeAdmissionSchema: 1,
    task: opts.task,
    address: 'orchestrator',
    home: host.promptobusHome(),
    cwd: root,
    codexHome: privateHome,
    sandbox: 'danger-full-access',
    model: 'gpt-6-astra',
    holderPid: oldHolder.pid,
    appPid: oldApp.pid,
    holderProcess: { pid: oldHolder.pid, birth: oldHolder.birth },
    appProcess,
    nativeAdmission,
    nativeAdmissionEvidence: { ...nativeAdmission, kind: 'codex-thread-api', method: 'thread/start' },
    state: 'dead',
    turns: 3,
  };
  t.after(() => dropSession(retained.ref));
  writeSession(retained);
  const resumeOpts = { task: opts.task, resume: true, dryRun: true };

  await t.test('both previews defer process proof and preserve the owner and record', async (t) => {
    const file = taskFile(host.promptobusHome(), opts.task);
    const before = readFileSync(file);
    const previewBefore = planningTreeHash(root);
    const methods = ['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync', 'execSync', 'fork'];
    const previewProcesses = [];
    for (const name of methods) {
      t.mock.method(childProcess, name, (command) => {
        previewProcesses.push({ name, command });
        if (name === 'spawnSync' && command === '/bin/ps')
          return { status: null, error: Object.assign(new Error('fixture denies ps'), { code: 'EPERM' }) };
        assert.fail('preview attempted ' + name + ': ' + command);
      });
    }
    syncBuiltinESMExports();

    try {
      const plan = await planLead(host, resumeOpts);
      assert.equal(plan.resume.processCheck, 'deferred');
      const { value, out, err } = await captureSplit(() =>
        runPromptobus(['lead', '--resume', '--task', opts.task, '--dry-run'], { host, cwd: root, env: {} }),
      );
      assert.equal(value, 0, out + err);
      assert.match(out, /will verify that the previous launcher and native processes have stopped/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.deepEqual(previewProcesses, []);
    assert.equal(planningTreeHash(root), previewBefore);
    const resumed = await planLead(host, resumeOpts);
    assert.equal(resumed.launch.resumeThreadId, retained.threadId);
    assert.equal(resumed.name, retained.ref);
    assert.equal(resumed.launch.codexHome, privateHome);
    assert.equal(resumed.title, existing.title);
    assert.equal(resumed.launch.settings.sandbox, 'danger-full-access');
    assert.deepEqual(readFileSync(file), before);
    assert.equal(readSession(retained.ref).threadId, retained.threadId);
  });
  for (const pending of [true, false]) {
    await t.test(
      pending
        ? 'only runtime resume repairs the interrupted link'
        : 'resume API and CLI leave the clean journal untouched',
      () => previewJournal(workspace(), pending, retained),
    );
  }
  writeSession(retained);
  const preview = () => planLead(host, resumeOpts);
  const runResume = () => lead(host, { ...resumeOpts, dryRun: false });

  await t.test('missing registration never starts a replacement thread', async () => {
    unlinkSync(sessionFile(retained.ref));
    await assert.rejects(preview, /no retained record/);
    await assert.rejects(runResume, /no retained record/);
    assert.equal(existsSync(sessionFile(retained.ref)), false);
    assert.ok(existsSync(privateHome));
  });
  await t.test('legacy binding is refused without upgrading the record', async () => {
    writeSession({ ...retained, nativeAdmissionSchema: undefined });
    const file = sessionFile(retained.ref);
    const before = readFileSync(file);
    await assert.rejects(preview, /requires a current-version native binding/);
    assert.deepEqual(readFileSync(file), before);
  });
  await t.test('live process, changed thread or harness cannot resume', async () => {
    writeSession(retained);
    await assert.rejects(planLead(host, { ...resumeOpts, harness: 'claude' }), /cannot switch harness/);
    writeSession({ ...retained, holderPid: process.pid, holderProcess: requireProcess() });
    await assert.rejects(runResume, /Managed Codex resume has incomplete or live native process proof/);
    writeSession({ ...retained, threadId: 'another-thread' });
    await assert.rejects(preview, /no matching.*managed Codex root owner/);
  });
  await t.test('resume rejects a missing, attached, busy, superseded, unregistered or closed owner', async () => {
    const originalOwner = participantOf(engine.readTask(opts.task), 'orchestrator');
    function replaceOwner(fields, metadata = {}) {
      upsertParticipant(host.promptobusHome(), opts.task, {
        ...originalOwner,
        ...fields,
        metadata: { ...originalOwner.metadata, ...metadata },
      });
    }
    writeSession({ ...retained, threadId: null });
    replaceOwner({}, { owner: null });
    await assert.rejects(preview, /no matching/);
    writeSession(retained);
    replaceOwner({ mode: 'attached' });
    await assert.rejects(preview, /no matching/);
    replaceOwner({}, { launcherPid: process.pid });
    await assert.rejects(runResume, /live Codex launcher/);
    replaceOwner({}, { nativeLaunchId: 'another-generation' });
    const ownerFile = taskFile(host.promptobusHome(), opts.task);
    const before = readFileSync(ownerFile);
    await assert.rejects(preview, /current owner pointer/);
    await assert.rejects(runResume, /current owner pointer/);
    assert.deepEqual(readFileSync(ownerFile), before);
    replaceOwner({ harness: 'unregistered' });
    await assert.rejects(preview, /no matching/);
    replaceOwner({});
    engine.closeTask(opts.task);
    await assert.rejects(preview, /no matching/);
  });
});

test('only delivered user input or native injection suppresses replay of the original scope', () => {
  const initialPrompt = 'ORIGINAL SCOPE MARKER';
  const prompt = 'Continue with current instructions';
  const replay = initialPrompt + '\n\n## Recovery continuation\n' + prompt;
  const empty = { thread: { turns: [] } };
  const history = (item) => ({ thread: { turns: [{ items: [item] }] } });
  const recovery = { initialPrompt, prompt };
  assert.equal(recoveryPrompt(recovery, empty), replay);
  assert.equal(recoveryPrompt(recovery, history({ type: 'agentMessage', text: initialPrompt })), replay);
  assert.equal(
    recoveryPrompt(recovery, history({ type: 'userMessage', content: [{ type: 'text', text: initialPrompt }] })),
    prompt,
  );
  assert.equal(recoveryPrompt({ ...recovery, initialAssignmentInjected: true }, empty), prompt);
});

function reviewPlan(root, options = {}) {
  return codexDriver.prepare({
    root,
    cwd: path.join(root, 'source'),
    role: 'reviewer',
    ref: 'bounded-review',
    settingsPath: path.join(root, 'review.settings.json'),
    prompt: 'Review',
    model: 'gpt-6-astra',
    mcp: { servers: {} },
    ...options,
  });
}
const reviewRoots = (plan) => JSON.parse(plan.mcpConfig.mcpServers.reviewer_files.env.PROMPTOBUS_REVIEW_READ_ROOTS);

test('reviewer disables execution and limits file access to source and task files', () => {
  const { root, host, opts } = workspace();
  const reviewer = reviewPlan(root, {
    cwd: root,
    task: opts.task,
    address: 'reviewer:source',
    mcp: {
      servers: { promptobus: { command: process.execPath, args: [], env: { PROMPTOBUS_HOME: host.promptobusHome() } } },
    },
  });
  const config = threadStartConfig({ role: 'reviewer' });
  assert.equal(config['features.shell_tool'], false);
  assert.equal(config['features.unified_exec'], false);
  for (const role of ['worker', 'reporter'])
    assert.equal(threadStartConfig({ role })['features.shell_tool'], undefined, role);
  assert.equal(threadStartConfig({ role: 'approver' })['features.unified_exec'], undefined);
  const reader = reviewer.mcpConfig.mcpServers.reviewer_files;
  assert.equal(reader.command, process.execPath);
  assert.match(reader.args[0], /reviewer-files\.js$/);
  assert.equal(reviewer.settings.sandbox, 'read-only');
  const roots = reviewRoots(reviewer);
  assert.ok(roots.includes(root));
  assert.ok(roots.includes(path.join(host.promptobusHome(), 'tasks', opts.task, 'files')));
  assert.ok(!roots.includes(reviewer.cwd));
  assert.ok(!roots.includes(reviewer.codexHome));
});

test('declared rules and external skills grant no parent directories', () => {
  const { root, opts } = workspace();
  const outsideRules = path.join(root, 'outside-rules', 'AGENTS.md');
  mkdirSync(path.dirname(outsideRules), { recursive: true });
  writeFileSync(outsideRules, 'Declared rule file only');
  const externalSkill = path.join(root, 'external-review-skill');
  mkdirSync(externalSkill);
  writeFileSync(path.join(externalSkill, 'SKILL.md'), '---\nname: external-review\n---\nRead references.');

  const bounded = reviewPlan(root, {
    task: opts.task,
    address: 'reviewer:bounds',
    addDirs: [path.dirname(outsideRules)],
    readFiles: [outsideRules],
    readSkillDirs: [externalSkill],
  });
  const roots = reviewRoots(bounded);
  assert.ok(roots.includes(outsideRules));
  assert.ok(roots.includes(externalSkill));
  for (const dir of [root, path.dirname(outsideRules), bounded.cwd, bounded.codexHome])
    assert.ok(!roots.includes(dir), dir);
});
test('personal skills remain visible without granting their ancestors', (t) => {
  const { root } = workspace();
  const personalSkill = path.join(homedir(), '.agents', 'skills', 'visible-personal-reader');
  mkdirSync(personalSkill, { recursive: true });
  writeFileSync(
    path.join(personalSkill, 'SKILL.md'),
    '---\nname: visible-personal-reader\n---\nRead nearby references.',
  );

  t.after(() => rmSync(personalSkill, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'source'));
  const roots = reviewRoots(reviewPlan(root));
  assert.ok(roots.includes(realpathSync(personalSkill)));
  assert.ok(!roots.includes(homedir()));
  assert.ok(!roots.includes(path.dirname(personalSkill)));
});
test('CLI help names lead, resume and read-only follow-up and rejects report launch options', async () => {
  const { host, opts, root } = workspace();
  const help = helpText(host);
  assert.match(help, /lead --brief/);
  assert.doesNotMatch(help, /workspace-write\|full-access/);
  assert.match(help, /lead --resume --task <existing-id>/);
  assert.match(help, /read-only reporter for the root task/);
  assert.match(help, /report --task <root> --question <text>/);
  const incompatibleOutput = await expectFail(async () => {
    await runPromptobus(['report', '--task', opts.task, '--question', 'What changed?', '--model', 'other'], {
      host,
      cwd: root,
      env: {},
    });
  });

  assert.equal(incompatibleOutput.failed, true);
  assert.match(incompatibleOutput.out, /report --question cannot use launch options: --model/);
});
test('README quickstart previews the managed lead and directs the human question to its task', async () => {
  const { host, root, brief } = workspace();
  const doc = readFileSync(path.resolve('README.md'), 'utf8');
  const line = doc.match(/^promptobus lead --brief[^\n]+/m)?.[0];
  const args =
    line
      ?.match(/"[^"]*"|[^\s]+/g)
      ?.slice(1)
      .map((value) => value.replace(/^"|"$/g, '')) ?? [];
  const index = args.indexOf('--brief');
  if (index >= 0) args[index + 1] = brief;
  const ran = await expectFail(() => runPromptobus([...args, '--dry-run'], { host, cwd: root, env: {} }));

  assert.equal(args[0], 'lead');
  assert.equal(ran.failed, false, ran.out);
  assert.equal(ran.value, 0, ran.out);
  const from = doc.indexOf(line);
  const end = doc.indexOf('promptobus spawn', from);
  const question = doc.slice(from, end).match(/promptobus ask "[^"]*"[^\n`]*--task <id>/)?.[0];

  assert.ok(question);
});

function indexFixture() {
  const root = realpathSync(makeSandbox('promptobus-codex-'));
  const source = path.join(root, 'source');
  const privateDir = path.join(root, 'private');
  mkdirSync(source);
  mkdirSync(privateDir);
  const credential = path.join(privateDir, 'auth.json');
  writeFileSync(credential, 'PRIVATE_CREDENTIAL_FIXTURE');
  const index = path.join(root, '.agents', 'skills-index.md');
  mkdirSync(path.dirname(index));
  writeFileSync(index, 'PUBLIC_SKILLS_INDEX');

  const prepare = () =>
    reviewPlan(root, { env: { ...process.env, PROMPTOBUS_CODEX_HOME: path.join(root, 'registry') } }).mcpConfig
      .mcpServers.reviewer_files;
  const reader = (env) =>
    reviewerFiles(JSON.parse(env.PROMPTOBUS_REVIEW_READ_ROOTS), JSON.parse(env.PROMPTOBUS_REVIEW_CANONICAL_FILES));
  return { root, privateDir, credential, index, prepare, reader };
}

test('workspace index grants only its own file to reviewers and no file server to workers', () => {
  const { root, index } = indexFixture();
  const sibling = path.join(path.dirname(index), 'private.txt');
  writeFileSync(sibling, 'PRIVATE');
  const roots = reviewRoots(reviewPlan(root));
  const read = reviewerFiles(roots);
  assert.equal(read('read_file', { path: index }).lines[0].text, 'PUBLIC_SKILLS_INDEX');
  assert.throws(() => read('read_file', { path: sibling }), /outside the declared review roots/);
  assert.throws(() => read('list_files', { path: path.dirname(index) }), /outside the declared review roots/);
  assert.ok(!roots.includes(root));
  const workerPlan = codexDriver.prepare({
    ref: 'index-worker',
    role: 'worker',
    root,
    cwd: path.join(root, 'source'),
    prompt: 'Implement',
    model: 'gpt-6-astra',
    mcp: { servers: {} },
  });

  assert.ok(!workerPlan.mcpConfig.mcpServers.reviewer_files);
});
test('normal index is readable without its directory or neighbouring credentials', () => {
  const f = indexFixture(),
    env = f.prepare().env,
    read = f.reader(env);
  assert.deepEqual(JSON.parse(env.PROMPTOBUS_REVIEW_CANONICAL_FILES), [f.index]);
  assert.equal(read('read_file', { path: f.index }).lines[0].text, 'PUBLIC_SKILLS_INDEX');
  assert.throws(() => read('list_files', { path: path.dirname(f.index) }), /outside the declared review roots/);
  assert.throws(() => read('read_files', { files: [{ path: f.credential }] }), /outside the declared review roots/);
});
test('an index symlink cannot grant credentials outside the reviewed tree', () => {
  const f = indexFixture();
  unlinkSync(f.index);
  symlinkSync(f.credential, f.index);
  const env = f.prepare().env,
    read = f.reader(env);
  assert.deepEqual(JSON.parse(env.PROMPTOBUS_REVIEW_CANONICAL_FILES), []);
  for (const file of [f.index, f.credential])
    assert.throws(() => read('read_file', { path: file }), /outside the declared review roots/);
});
test('a redirected index parent cannot grant its external target', () => {
  const f = indexFixture();
  writeFileSync(path.join(f.privateDir, 'skills-index.md'), 'PRIVATE_PARENT_FIXTURE');
  rmSync(path.dirname(f.index), { recursive: true });
  symlinkSync(f.privateDir, path.dirname(f.index));
  const read = f.reader(f.prepare().env);
  for (const file of [f.index, path.join(f.privateDir, 'skills-index.md'), f.credential]) {
    assert.throws(() => read('read_file', { path: file }), /outside the declared review roots/);
  }
});

for (const replacement of ['symlink', 'directory']) {
  test('review server refuses index replaced before startup with a ' + replacement, () => {
    const f = indexFixture(),
      server = f.prepare();
    unlinkSync(f.index);
    if (replacement === 'symlink') symlinkSync(f.credential, f.index);
    else {
      mkdirSync(f.index);
      writeFileSync(path.join(f.index, 'private.txt'), 'PRIVATE_DIRECTORY_FIXTURE');
    }
    assert.throws(() => f.reader(server.env), /Canonical review file changed/);
    const child = spawnSync(server.command, server.args, {
      env: { ...process.env, ...server.env },
      input: '',
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Canonical review file changed/);

    assert.doesNotMatch(child.stdout, /PRIVATE_CREDENTIAL_FIXTURE|PRIVATE_DIRECTORY_FIXTURE/);
  });
}
test('parent replacement before startup is rejected and replacement after startup cannot escape', () => {
  const f = indexFixture(),
    server = f.prepare(),
    read = f.reader(server.env);
  writeFileSync(path.join(f.privateDir, 'skills-index.md'), 'PRIVATE_PARENT_FIXTURE');
  rmSync(path.dirname(f.index), { recursive: true });
  symlinkSync(f.privateDir, path.dirname(f.index));
  assert.throws(() => f.reader(server.env), /Canonical review file changed/);
  assert.throws(() => read('read_file', { path: f.index }), /outside the declared review roots/);
});
test('index replaced with a directory after startup retains an exact-file grant', () => {
  const f = indexFixture(),
    read = f.reader(f.prepare().env);
  unlinkSync(f.index);
  mkdirSync(f.index);
  const descendant = path.join(f.index, 'private.txt');
  writeFileSync(descendant, 'PRIVATE_DIRECTORY_FIXTURE');
  assert.throws(() => read('read_file', { path: descendant }), /outside the declared review roots/);
  assert.throws(() => read('read_files', { files: [{ path: descendant }] }), /outside the declared review roots/);
  assert.throws(() => read('search_text', { path: f.index, query: 'PRIVATE' }), /outside the declared review roots/);
});
