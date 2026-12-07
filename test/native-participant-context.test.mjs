import './home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeSandbox, makeSockDir, resetCliCaches, stubCommand, writeHostConfig } from './sandbox.mjs';
import { hostOf } from '../lib/host.js';
import { planSpawn, planTeamlead, writeLaunchFiles } from '../lib/spawn.js';
import { planReview, review } from '../lib/review.js';
import { planLead } from '../lib/lead.js';
import { planReport } from '../lib/report.js';
import { planApprover } from '../lib/approver.js';
import { runPromptobus } from '../lib/cli.js';
import { claudeDriver } from '../lib/driver-claude.js';
import { cursorDriver } from '../lib/driver-cursor.js';
import { collectCheckoutLaunchLayer } from '../lib/checkout-write-plan.js';
import { liftDriver } from '../lib/drivers.js';
import {
  authorizeStrictPreflight,
  ensureStrictCursorAssignmentExclude,
  prepareStrictCheckoutWrite,
  prepareStrictLaunch,
  resolveStrictHarnesses,
} from '../lib/strict-launch.js';
import {
  codexDriver,
  installPrivateHomeLayer,
  makeParticipantHome,
  pristineCodexSystemSkills,
  writeRedirectedHooks,
} from '../lib/driver-codex.js';
import { opencodeDriver } from '../lib/driver-opencode.js';
import {
  assertNativeContextDriver,
  contextCliOptions,
  nativeContextMetadata,
  nativeContextPrompt,
  openSelectedNativeSource,
  prepareNativeContext,
  selectedNativeFiles,
} from '../lib/native-participant-context.js';
import {
  createTask,
  participantRecord,
  readTask,
  sendMessage,
  sessionIdentity,
  upsertParticipant,
} from '../lib/store.js';
import { REGISTRY } from '../lib/drivers.js';
import { openParticipant, STRICT_LAUNCH_POLICY_VERSION } from '../dist/index.js';
import { reviewerFiles } from '../lib/reviewer-files.js';
import { capture } from './console.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { readSession, reapHolder, socketPath, writeSession } from '../lib/codex-session.js';

const sandbox = realpathSync(makeSandbox('promptobus-native-context-'));
process.env.CLAUDE_CODE_SESSION_ID = 'native-context-owner';
const root = path.join(sandbox, 'workspace');
const repo = path.join(root, 'demo');
const installed = path.join(root, 'installed', 'skills');
const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const git = (...args) => {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
};
mkdirSync(repo, { recursive: true });
writeHostConfig(root, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
const workspaceRule = put(path.join(root, 'AGENTS.md'), 'Required workspace rule.\n');
const repoRule = put(path.join(repo, 'AGENTS.md'), 'Required repository rule.\n');
put(path.join(repo, 'file.txt'), 'before\n');
git('init', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'fixture');
git('update-ref', 'refs/remotes/origin/main', 'HEAD');
git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
put(path.join(repo, 'file.txt'), 'after\n');
const brief = put(path.join(root, 'brief.md'), '# Selected native work\nChange the assigned file.\n');
const alpha = put(path.join(installed, 'alpha', 'SKILL.md'), '# Alpha\nRead [standard](../_shared/standard.md).\n');
put(path.join(installed, 'alpha', 'scripts', 'run.sh'), '#!/bin/sh\nexit 0\n');
chmodSync(path.join(installed, 'alpha', 'scripts', 'run.sh'), 0o755);
put(path.join(installed, 'beta', 'SKILL.md'), '# Beta\n');
put(path.join(installed, 'review', 'SKILL.md'), '# Required module review\n');
const resource = put(path.join(installed, '_shared', 'standard.md'), 'Required exact standard.\n');
put(path.join(installed, '_shared', 'sibling.md'), 'Unselected shared sibling.\n');
const profile = put(path.join(installed, 'my-voice', 'SKILL.md'), 'Excluded personal profile A.\n');
for (const layout of ['.cursor', '.codex', '.opencode'])
  put(path.join(root, layout, 'skills', 'my-voice', 'SKILL.md'), 'Legacy full-container source.\n');
const declaration = {
  skills: [
    {
      name: 'alpha',
      reason: 'Task procedure',
      requires: [
        { kind: 'skill', name: 'beta' },
        { kind: 'resource', path: resource },
      ],
    },
    { name: 'beta', reason: 'Declared dependency' },
  ],
  resources: [{ path: resource, reason: 'Exact procedure standard' }],
};
const calls = [];
const host = Object.create(hostOf(root));
host.collectRules = () => {
  throw new Error('selected context reached legacy collectRules');
};
host.resolveRepoModule = () => ({ name: 'fixture', meta: { review: { skill: 'review' } } });
host.reviewSkillDir = (name) => path.join(installed, name);
host.selectParticipantContext = ({ repoDir, role, task }) => {
  calls.push({ repoDir, role, task });
  return {
    rules: [
      { path: workspaceRule, reason: 'Mandatory workspace authority' },
      { path: repoRule, reason: 'Mandatory repository authority' },
    ],
    skills: (task.context?.skills ?? []).map((skill) => ({ ...skill, root: path.join(installed, skill.name) })),
    resources: task.context?.resources ?? [],
  };
};
const options = { contextPurpose: 'technical', contextDeclaration: declaration };
const prepare = (extra = {}) =>
  prepareNativeContext(host, { root: repo, role: 'worker', taskId: 'native-t20261020-000001', options, ...extra });
const selection = prepare();

for (const kind of ['leaf', 'ancestor']) {
  test(`native resource open race refuses ${kind} substitution before reading bytes`, () => {
    const directory = path.join(sandbox, `resource-race-${kind}`),
      source = path.join(directory, 'selected'),
      foreign = path.join(directory, 'foreign');
    const file = put(path.join(source, 'reference.md'), 'Selected body.\n');
    const outside = put(path.join(foreign, 'reference.md'), 'FOREIGN BODY MUST NOT ENTER BOOTSTRAP');
    const prepared = prepare({
      options: {
        contextPurpose: 'technical',
        contextDeclaration: { skills: [], resources: [{ path: file, reason: 'Exact race fixture' }] },
      },
    });
    const originalOpen = fs.openSync,
      originalRead = fs.readSync;
    let swapped = false,
      openedFd = null,
      bytesRead = 0;
    fs.openSync = function (candidate, ...args) {
      if (String(candidate) === file && !swapped) {
        swapped = true;
        if (kind === 'leaf') {
          fs.renameSync(file, `${file}.selected`);
          symlinkSync(outside, file);
        } else {
          fs.renameSync(source, `${source}.selected`);
          symlinkSync(foreign, source);
        }
        openedFd = originalOpen.call(this, candidate, ...args);
        return openedFd;
      }
      return originalOpen.call(this, candidate, ...args);
    };
    fs.readSync = function (fd, ...args) {
      const count = originalRead.call(this, fd, ...args);
      if (fd === openedFd) bytesRead += count;
      return count;
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => nativeContextPrompt(prepared), /changed|ELOOP|symbolic link/);
    } finally {
      fs.openSync = originalOpen;
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
    assert.equal(swapped, true);
    assert.equal(bytesRead, 0);
  });
}

function selectedCopyPlan(name, kind) {
  const directory = path.join(sandbox, name),
    skill = path.join(installed, name);
  put(path.join(skill, 'SKILL.md'), '# Selected copy fixture\n');
  const binary = put(path.join(skill, 'scripts', 'run.bin'), Buffer.from([0, 255, 1, 2, 10]));
  const shared = put(path.join(installed, '_shared', name, 'reference.md'), 'Exact selected dependency.\n');
  const file = kind === 'shared' ? shared : binary;
  const foreign = path.join(directory, 'foreign'),
    outside = put(path.join(foreign, path.basename(file)), 'Foreign unadmitted source bytes.\n');
  const prepared = prepare({
    options: {
      contextPurpose: 'technical',
      contextDeclaration: {
        skills: [{ name, reason: 'Selected copy fixture', requires: [{ kind: 'resource', path: shared }] }],
        resources: [{ path: shared, reason: 'Exact selected dependency' }],
      },
    },
  });
  const cwd = path.join(directory, 'worktree');
  mkdirSync(cwd, { recursive: true });
  const plan = cursorDriver.prepare({
    ref: name,
    role: 'worker',
    cwd,
    root,
    selectedContext: prepared,
    settingsPath: path.join(directory, 'session', 'settings.json'),
    mcpConfigPath: path.join(directory, 'session', 'mcp.json'),
    mcp: { servers: {} },
    prompt: nativeContextPrompt(prepared),
    model: cursorDriver.options.defaultModel,
    env: process.env,
  });
  const destination = plan.files.find((entry) => entry.copyFileFrom === file)?.path;
  assert.ok(destination);
  return { file, foreign, outside, destination, plan, config: path.join(cwd, '.cursor', 'mcp.json') };
}

test('selected native copy rejects a non-regular source before opening it or writing launch files', () => {
  const fixture = selectedCopyPlan('copy-non-regular', 'skill');
  unlinkSync(fixture.file);
  mkdirSync(fixture.file);
  const originalOpen = fs.openSync;
  fs.openSync = (candidate, ...args) => {
    assert.notEqual(candidate, fixture.file, 'a known non-regular source must not be opened');
    return originalOpen(candidate, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeLaunchFiles(fixture.plan.files), /source requires a regular file/);
  } finally {
    fs.openSync = originalOpen;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(fixture.destination), false);
  assert.equal(existsSync(fixture.config), false);
});

test(
  'selected native launch preflight refuses an existing POSIX FIFO without changing planned files',
  { skip: process.platform === 'win32' },
  (t) => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-native-fifo-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const directory = realpathSync(temp),
      source = path.join(directory, 'selected.fifo');
    const fifo = spawnSync('mkfifo', [source], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
    assert.ifError(fifo.error);
    assert.equal(fifo.status, 0, fifo.stderr);
    assert.ok(fs.lstatSync(source).isFIFO());
    const destination = put(path.join(directory, 'skill', 'selected.txt'), 'Original skill copy\n');
    const config = put(path.join(directory, 'launch.json'), 'Original launch config\n');
    const files = [
      { path: config, text: 'New launch config\n', secret: false },
      { path: destination, copyFileFrom: source, text: '', secret: false },
    ];
    const expected = `Selected native context source requires a regular file: ${source}`;
    const spawnModule = new URL('../lib/spawn.js', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
    import assert from 'node:assert/strict';
    import { writeLaunchFiles } from ${JSON.stringify(spawnModule)};
    assert.throws(() => writeLaunchFiles(${JSON.stringify(files)}), { message: ${JSON.stringify(expected)} });
    console.log('regular-file refusal');
  `,
      ],
      { cwd: directory, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' },
    );
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'regular-file refusal');
    assert.equal(readFileSync(destination, 'utf8'), 'Original skill copy\n');
    assert.equal(readFileSync(config, 'utf8'), 'Original launch config\n');
  },
);

test(
  'selected native source opens nonblocking and closes a non-regular descriptor',
  { skip: !fs.constants.O_NONBLOCK },
  () => {
    const file = put(path.join(sandbox, 'non-regular-descriptor.txt'), 'Normal file fixture.');
    const { openSync, fstatSync, closeSync } = fs;
    let opened,
      flags,
      closes = 0;
    fs.openSync = (candidate, mode, ...rest) => {
      const fd = openSync(candidate, mode, ...rest);
      if (candidate === file) {
        opened = fd;
        flags = mode;
      }
      return fd;
    };
    fs.fstatSync = (fd, ...rest) => (fd === opened ? { isFile: () => false } : fstatSync(fd, ...rest));
    fs.closeSync = (fd) => {
      if (fd === opened) closes++;
      return closeSync(fd);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => openSelectedNativeSource(file), /source requires a regular file/);
    } finally {
      Object.assign(fs, { openSync, fstatSync, closeSync });
      syncBuiltinESMExports();
      if (opened !== undefined && closes === 0) closeSync(opened);
    }
    assert.equal(flags & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK);
    assert.equal(closes, 1);
  },
);

for (const source of ['shared', 'skill']) {
  test(`selected native copy source refuses a changed ${source} leaf before launch-file writes`, () => {
    const fixture = selectedCopyPlan(`copy-afterplan-${source}`, source);
    fs.renameSync(fixture.file, `${fixture.file}.selected`);
    symlinkSync(fixture.outside, fixture.file);
    assert.throws(() => writeLaunchFiles(fixture.plan.files), /changed|ELOOP|symbolic link/);
    assert.equal(existsSync(fixture.destination), false);
    assert.equal(existsSync(fixture.config), false);
  });

  for (const kind of ['leaf', 'ancestor']) {
    test(`selected native copy source refuses ${source} ${kind} substitution at actual copy open before bytes`, () => {
      const fixture = selectedCopyPlan(`copy-open-${source}-${kind}`, source);
      const originalOpen = fs.openSync,
        originalRead = fs.readSync;
      let sourceOpens = 0,
        swapped = false,
        copiedFd = null,
        bytesRead = 0;
      fs.openSync = function (candidate, ...args) {
        if (String(candidate) === fixture.file && ++sourceOpens === 2) {
          swapped = true;
          if (kind === 'leaf') {
            fs.renameSync(fixture.file, `${fixture.file}.selected`);
            symlinkSync(fixture.outside, fixture.file);
          } else {
            const parent = path.dirname(fixture.file);
            fs.renameSync(parent, `${parent}.selected`);
            symlinkSync(fixture.foreign, parent);
          }
          copiedFd = originalOpen.call(this, candidate, ...args);
          return copiedFd;
        }
        return originalOpen.call(this, candidate, ...args);
      };
      fs.readSync = function (fd, ...args) {
        const count = originalRead.call(this, fd, ...args);
        if (fd === copiedFd) bytesRead += count;
        return count;
      };
      syncBuiltinESMExports();
      try {
        assert.throws(() => writeLaunchFiles(fixture.plan.files), /changed|ELOOP|symbolic link/);
      } finally {
        fs.openSync = originalOpen;
        fs.readSync = originalRead;
        syncBuiltinESMExports();
      }
      assert.equal(swapped, true);
      assert.equal(bytesRead, 0);
      assert.equal(existsSync(fixture.destination), false);
    });
  }
}

test('selected native copy source preserves a binary skill larger than 256 KiB and its executable mode with partial writes', () => {
  const fixture = selectedCopyPlan('copy-binary-roundtrip', 'skill');
  const bytes = Buffer.alloc(512 * 1024 + 17);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
  writeFileSync(fixture.file, bytes);
  chmodSync(fixture.file, 0o751);
  const originalWrite = fs.writeSync;
  let partialWrites = 0;
  fs.writeSync = function (fd, buffer, offset, length, position) {
    if (Buffer.isBuffer(buffer) && length > 4093) {
      partialWrites++;
      return originalWrite.call(this, fd, buffer, offset, 4093, position);
    }
    return originalWrite.call(this, fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  try {
    writeLaunchFiles(fixture.plan.files);
  } finally {
    fs.writeSync = originalWrite;
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(fixture.destination), bytes);
  assert.equal(fs.statSync(fixture.destination).mode & 0o777, 0o751);
  assert.ok(partialWrites > 0);
});

for (const driver of [claudeDriver, cursorDriver]) {
  test(`${driver.id} large selected bootstrap uses an owned file through a real fake-binary OS launch`, async () => {
    const directory = path.join(sandbox, `large-os-${driver.id}`);
    const resources = Array.from({ length: 4 }, (_, index) => {
      const file = put(path.join(directory, 'external-reference', `${index}.md`), `${index}`.repeat(256 * 1024));
      return { path: file, reason: 'Exact maximum-size reference' };
    });
    put(path.join(directory, 'external-reference', 'sibling.md'), 'Unselected sibling body.\n');
    const task = createTask(host.promptobusHome(), {
      id: `native-large-${driver.id}-t20261020-000001`,
      title: 'Large bootstrap transport',
    });
    const plan = await planSpawn(host, {
      repo,
      brief,
      task: task.id,
      worker: `large-${driver.id}`,
      harness: driver.id,
      dryRun: true,
      contextPurpose: 'technical',
      contextDeclaration: { skills: [], resources },
    });
    writeLaunchFiles(plan.launch.files);
    const fake = put(
      path.join(directory, 'fake-provider.cjs'),
      `const fs=require('node:fs'),crypto=require('node:crypto');
const args=process.argv.slice(2),file=args.at(-1).split('\\n').at(-1);const body=fs.readFileSync(file);
if(crypto.createHash('sha256').update(body).digest('hex')!==process.env.EXPECTED_BOOTSTRAP_HASH)throw Error('Owned bootstrap bytes differ');
process.stdout.write(JSON.stringify({file,bytes:body.length,largestArgumentBytes:Math.max(...args.map(value=>Buffer.byteLength(value)))}));`,
    );
    const ran = spawnSync(process.execPath, [fake, ...plan.launch.argv], {
      cwd: repo,
      env: { ...process.env, EXPECTED_BOOTSTRAP_HASH: createHash('sha256').update(plan.prompt).digest('hex') },
      encoding: 'utf8',
      maxBuffer: 65536,
    });
    assert.equal(ran.status, 0, `fake OS launch failed: ${ran.error?.code ?? ran.stderr}`);
    const observed = JSON.parse(ran.stdout);
    const owned =
      driver.id === 'claude' ? path.join(`${plan.settingsPath}-context`, 'bootstrap') : `${plan.settingsPath}-context`;
    assert.equal(observed.file, path.join(owned, 'assignment.md'));
    assert.ok(observed.bytes > 1024 * 1024);
    assert.ok(observed.largestArgumentBytes < 32 * 1024);
    assert.equal(plan.launch.prompt, plan.prompt);
    assert.ok(plan.launch.argv.includes(owned));
    assert.equal(plan.launch.argv.includes(path.dirname(resources[0].path)), false);
    assert.equal(plan.launch.argv.includes(path.dirname(plan.settingsPath)), false);
    const delivered = readFileSync(observed.file, 'utf8');
    assert.equal(delivered.includes('Unselected sibling body.'), false);
    assert.equal(delivered.includes(readFileSync(profile, 'utf8')), false);
  });

  test(`${driver.id} selected bootstrap directory preserves foreign and symlink authority and permits owned repeats`, () => {
    const context = (name) => {
      const cwd = path.join(sandbox, name, 'worktree');
      mkdirSync(cwd, { recursive: true });
      return {
        ref: name,
        role: 'worker',
        cwd,
        root,
        selectedContext: selection,
        settingsPath: path.join(sandbox, name, 'settings.json'),
        mcpConfigPath: path.join(sandbox, name, 'mcp.json'),
        mcp: { servers: {} },
        prompt: 'x'.repeat(32 * 1024 + 1),
        model: driver.options.defaultModel,
        env: process.env,
      };
    };
    const ownedDir = (options) =>
      driver.id === 'claude'
        ? path.join(`${options.settingsPath}-context`, 'bootstrap')
        : `${options.settingsPath}-context`;
    for (const kind of ['foreign-file', 'dangling-link']) {
      const options = context(`${driver.id}-${kind}`),
        destination = ownedDir(options);
      if (kind === 'foreign-file') put(path.join(destination, 'assignment.md'), 'Foreign bootstrap authority.\n');
      else {
        mkdirSync(path.dirname(destination), { recursive: true });
        symlinkSync(path.join(sandbox, 'absent-bootstrap'), destination);
      }
      assert.throws(() => driver.prepare(options), /unowned|symbolic link/);
      if (kind === 'foreign-file')
        assert.equal(readFileSync(path.join(destination, 'assignment.md'), 'utf8'), 'Foreign bootstrap authority.\n');
      assert.equal(
        existsSync(driver.id === 'cursor' ? path.join(options.cwd, '.cursor', 'mcp.json') : options.mcpConfigPath),
        false,
      );
    }
    const options = context(`${driver.id}-owned-bootstrap`);
    writeLaunchFiles(driver.prepare(options).files);
    assert.doesNotThrow(() => writeLaunchFiles(driver.prepare(options).files));
    const file = path.join(ownedDir(options), 'assignment.md'),
      target = put(path.join(sandbox, `${driver.id}-protected-bootstrap.md`), 'Protected target.\n');
    unlinkSync(file);
    symlinkSync(target, file);
    assert.throws(() => driver.prepare(options), /symbolic link/);
    assert.equal(readFileSync(target, 'utf8'), 'Protected target.\n');
  });

  test(`${driver.id} selected bootstrap collision after prepare refuses before provider files`, () => {
    const settingsPath = path.join(sandbox, `${driver.id}-late-bootstrap`, 'settings.json');
    const cwd = path.join(path.dirname(settingsPath), 'worktree');
    mkdirSync(cwd, { recursive: true });
    const plan = driver.prepare({
      ref: 'late-bootstrap',
      role: 'worker',
      cwd,
      root,
      selectedContext: selection,
      settingsPath,
      mcpConfigPath: path.join(path.dirname(settingsPath), 'mcp.json'),
      mcp: { servers: {} },
      prompt: 'x'.repeat(32 * 1024 + 1),
      model: driver.options.defaultModel,
      env: process.env,
    });
    const directory =
      driver.id === 'claude' ? path.join(`${settingsPath}-context`, 'bootstrap') : `${settingsPath}-context`;
    const file = put(path.join(directory, 'assignment.md'), 'Foreign content after planning.\n');
    assert.throws(() => writeLaunchFiles(plan.files), /unowned/);
    assert.equal(readFileSync(file, 'utf8'), 'Foreign content after planning.\n');
    assert.equal(
      existsSync(
        driver.id === 'cursor'
          ? path.join(cwd, '.cursor', 'mcp.json')
          : path.join(path.dirname(settingsPath), 'mcp.json'),
      ),
      false,
    );
  });

  test(`${driver.id} selected bootstrap keeps the 32 KiB boundary inline and moves the next byte into a file`, () => {
    const common = {
      ref: 'prompt-boundary',
      role: 'worker',
      cwd: repo,
      root,
      selectedContext: selection,
      settingsPath: path.join(sandbox, `${driver.id}-threshold`, 'settings.json'),
      mcpConfigPath: path.join(sandbox, `${driver.id}-threshold`, 'mcp.json'),
      mcp: { servers: {} },
      model: driver.options.defaultModel,
      env: process.env,
    };
    const inline = 'x'.repeat(32 * 1024),
      extended = `${inline}x`;
    assert.equal(driver.prepare({ ...common, prompt: inline }).argv.at(-1), inline);
    const plan = driver.prepare({ ...common, prompt: extended });
    assert.notEqual(plan.argv.at(-1), extended);
    assert.equal(plan.prompt, extended);
    assert.ok(plan.files.some((file) => file.text === extended));
  });
}

for (const symbolic of [false, true]) {
  test(`selected Claude manifest ownership preserves foreign ${symbolic ? 'symlink target' : 'file'} before provider writes`, () => {
    const directory = path.join(sandbox, `manifest-${symbolic}`),
      settingsPath = path.join(directory, 'settings.json');
    const manifest = path.join(`${settingsPath}-context`, '.claude-plugin', 'plugin.json');
    const protectedFile = symbolic
      ? put(path.join(directory, 'protected.json'), 'Foreign manifest authority.\n')
      : put(manifest, 'Foreign manifest authority.\n');
    if (symbolic) {
      mkdirSync(path.dirname(manifest), { recursive: true });
      symlinkSync(protectedFile, manifest);
    }
    let refusal;
    try {
      const plan = claudeDriver.prepare({
        ref: 'manifest-guard',
        role: 'worker',
        cwd: repo,
        selectedContext: selection,
        settingsPath,
        mcpConfigPath: path.join(directory, 'mcp.json'),
        mcp: { servers: {} },
        prompt: 'Assignment',
      });
      writeLaunchFiles(plan.files);
    } catch (error) {
      refusal = error;
    }
    assert.equal(
      readFileSync(protectedFile, 'utf8'),
      'Foreign manifest authority.\n',
      'foreign manifest bytes must remain unchanged',
    );
    assert.match(refusal?.message ?? '', /unowned|symbolic link/);
    assert.equal(existsSync(path.join(directory, 'mcp.json')), false);
    assert.equal(existsSync(settingsPath), false);
    assert.equal(existsSync(path.join(`${settingsPath}-context`, 'skills')), false);
  });
}

test('selected Claude manifest ownership permits owned repeats and rejects a later manifest symlink', () => {
  const settingsPath = path.join(sandbox, 'owned-manifest', 'settings.json');
  const context = {
    ref: 'owned-manifest',
    role: 'worker',
    cwd: repo,
    selectedContext: selection,
    settingsPath,
    mcpConfigPath: path.join(path.dirname(settingsPath), 'mcp.json'),
    mcp: { servers: {} },
    prompt: 'Assignment',
  };
  writeLaunchFiles(claudeDriver.prepare(context).files);
  assert.doesNotThrow(() => writeLaunchFiles(claudeDriver.prepare(context).files));
  const manifest = path.join(`${settingsPath}-context`, '.claude-plugin', 'plugin.json');
  const target = put(path.join(sandbox, 'owned-manifest', 'protected.json'), 'Do not overwrite this target.\n');
  unlinkSync(manifest);
  symlinkSync(target, manifest);
  assert.throws(() => {
    const plan = claudeDriver.prepare(context);
    writeLaunchFiles(plan.files);
  }, /symbolic link/);
  assert.equal(readFileSync(target, 'utf8'), 'Do not overwrite this target.\n');
});

test('selected Claude manifest ownership is rechecked before the first launch-file write', () => {
  const settingsPath = path.join(sandbox, 'manifest-after-plan', 'settings.json');
  const plan = claudeDriver.prepare({
    ref: 'manifest-after-plan',
    role: 'worker',
    cwd: repo,
    selectedContext: selection,
    settingsPath,
    mcpConfigPath: path.join(path.dirname(settingsPath), 'mcp.json'),
    mcp: { servers: {} },
    prompt: 'Assignment',
  });
  const manifest = put(
    path.join(`${settingsPath}-context`, '.claude-plugin', 'plugin.json'),
    'Foreign file arrived after planning.\n',
  );
  assert.throws(() => writeLaunchFiles(plan.files), /unowned/);
  assert.equal(readFileSync(manifest, 'utf8'), 'Foreign file arrived after planning.\n');
  assert.equal(existsSync(path.join(`${settingsPath}-context`, 'skills')), false);
  assert.equal(existsSync(path.join(path.dirname(settingsPath), 'mcp.json')), false);
});

for (const driver of [claudeDriver, cursorDriver, codexDriver, opencodeDriver]) {
  test(`${driver.id} resource-only native bootstrap transports exact external body without sibling or parent grant`, async () => {
    const file = put(
      path.join(sandbox, 'external-reference', `${driver.id}.md`),
      `Exact standalone resource body for ${driver.id}.\n`,
    );
    const siblingBody = 'Unselected adjacent resource body.\n';
    put(path.join(path.dirname(file), 'unselected.md'), siblingBody);
    const plan = await planSpawn(host, {
      repo,
      brief,
      newTask: true,
      worker: `resource-${driver.id}`,
      harness: driver.id,
      dryRun: true,
      contextPurpose: 'technical',
      contextDeclaration: { skills: [], resources: [{ path: file, reason: 'Exact external task reference' }] },
    });
    const transport = [plan.launch.prompt ?? '', ...plan.launch.argv].join('\n');
    assert.ok(
      transport.includes(readFileSync(file, 'utf8')),
      'the real driver prompt transport must contain the exact selected resource body',
    );
    assert.ok(transport.includes(file));
    assert.equal(transport.includes(siblingBody), false);
    assert.equal(transport.includes(readFileSync(profile, 'utf8')), false);
    assert.equal((plan.launch.settings.addDirs ?? []).includes(path.dirname(file)), false);
    assert.equal(plan.ruleDirs.includes(path.dirname(file)), false);
    assert.equal(plan.selectedContext.resources.length, 1);
  });
}

test('native bootstrap declares canonical task identity and all three exact purposes', () => {
  for (const purpose of ['technical', 'user-facing', 'author-voice']) {
    const prepared = prepare({
      options: { contextPurpose: purpose, contextDeclaration: { skills: [], resources: [] } },
    });
    const prompt = nativeContextPrompt(prepared);
    assert.ok(prompt.includes(`Task: ${prepared.task.id}\nPurpose: ${purpose}`));
  }
});

test('native exact resource bodies refuse NUL, invalid UTF-8, per-file overflow and aggregate overflow before planning', () => {
  const declarations = (paths) => ({
    contextPurpose: 'technical',
    contextDeclaration: {
      skills: [],
      resources: paths.map((file) => ({ path: file, reason: 'Bounded exact reference' })),
    },
  });
  const nul = put(path.join(sandbox, 'invalid-resources', 'nul.txt'), Buffer.from([65, 0, 66]));
  const utf8 = put(path.join(sandbox, 'invalid-resources', 'invalid-utf8.txt'), Buffer.from([0xc3, 0x28]));
  const large = put(path.join(sandbox, 'invalid-resources', 'large.txt'), 'x'.repeat(256 * 1024 + 1));
  for (const [file, reason] of [
    [nul, /NUL/],
    [utf8, /UTF-8/],
    [large, /256 KiB/],
  ]) {
    assert.throws(() => prepare({ options: declarations([file]) }), reason);
  }
  const maximum = Array.from({ length: 4 }, (_, index) =>
    put(path.join(sandbox, 'invalid-resources', `bounded-${index}.txt`), 'x'.repeat(256 * 1024)),
  );
  assert.doesNotThrow(() => prepare({ options: declarations(maximum) }));
  const overflow = put(path.join(sandbox, 'invalid-resources', 'overflow.txt'), 'x');
  assert.throws(() => prepare({ options: declarations([...maximum, overflow]) }), /1 MiB/);
});

test('CLI reads one strict declaration file and validates purpose before provider work', () => {
  put(path.join(root, 'context.json'), JSON.stringify(declaration));
  assert.deepEqual(
    contextCliOptions({ 'context-purpose': 'technical', 'context-file': 'context.json' }, root),
    options,
  );
  assert.throws(() => contextCliOptions({ 'context-purpose': 'implicit' }), /requires technical/);
  put(path.join(root, 'bad.json'), '{');
  assert.throws(() => contextCliOptions({ 'context-file': 'bad.json' }, root), /Invalid --context-file/);
  put(path.join(root, 'bad.json'), JSON.stringify({ ...declaration, surprise: true }));
  assert.throws(() => contextCliOptions({ 'context-file': 'bad.json' }, root), /Invalid task context declaration/);
});

test('native CLI propagates purpose and full declaration through the production dry-run path', async () => {
  const file = put(path.join(root, 'cli-context.json'), JSON.stringify(declaration));
  let exit;
  await capture(async () => {
    exit = await runPromptobus(
      [
        'spawn',
        '--repo',
        repo,
        '--brief',
        brief,
        '--new-task',
        '--worker',
        'cli-context',
        '--context-purpose',
        'technical',
        '--context-file',
        file,
        '--dry-run',
      ],
      { host, cwd: root, env: process.env },
    );
  });
  assert.equal(exit, 0);
  assert.ok(
    calls.some(
      (call) => call.role === 'worker' && call.task.purpose === 'technical' && call.task.context?.skills.length === 2,
    ),
  );
});

test('native selection requires explicit purpose, refuses unsupported Host and preserves legacy absence', () => {
  assert.throws(() => prepare({ options: {} }), /explicit --context-purpose/);
  const legacy = Object.create(host);
  legacy.selectParticipantContext = undefined;
  assert.equal(prepareNativeContext(legacy, { root: repo, role: 'worker', taskId: 'legacy', options: {} }), null);
  assert.throws(
    () => prepareNativeContext(legacy, { root: repo, role: 'worker', taskId: 'legacy', options }),
    /Host selector support/,
  );
  assert.throws(
    () => assertNativeContextDriver(selection, { id: 'unsupported', options: {} }),
    /does not support selected/,
  );
});

test('immutable metadata retains purpose/declaration and prevents changed re-review or legacy conversion', () => {
  const participant = { metadata: nativeContextMetadata(selection) };
  assert.deepEqual(prepare({ participant, options: {} }), selection);
  assert.throws(
    () => prepare({ participant, options: { ...options, contextPurpose: 'author-voice' } }),
    /prepare a new participant and session/,
  );
  assert.throws(
    () => prepare({ participant, options: { ...options, contextDeclaration: { skills: [], resources: [] } } }),
    /prepare a new participant and session/,
  );
  assert.throws(() => prepare({ participant: { metadata: {} } }), /legacy participant needs a new preparation/);
});

test('worker repository refusal takes precedence over a changed context without changing the participant', async () => {
  const task = createTask(host.promptobusHome(), {
    id: 'native-repo-refusal-t20261020-000001',
    title: 'Repository refusal',
  });
  const selected = prepare({ taskId: task.id });
  const originalWorktree = path.join(sandbox, 'original-worker-worktree');
  const sentinel = put(path.join(originalWorktree, 'keep.txt'), 'Original worktree');
  upsertParticipant(
    host.promptobusHome(),
    task.id,
    participantRecord('worker:fixed', {
      harness: 'claude',
      repo: 'demo',
      repoAbs: repo,
      worktree: originalWorktree,
      branch: 'fixed',
      ...nativeContextMetadata(selected),
    }),
  );
  const before = readTask(host.promptobusHome(), task.id);
  const fixtureHost = Object.create(host);
  fixtureHost.resolveRepo = async (name) => ({ nsPath: name });
  fixtureHost.repoAbsPath = (name) => path.join(root, name);
  fixtureHost.isClone = () => true;
  mkdirSync(path.join(root, 'other'));
  const request = { task: task.id, brief, worker: 'fixed', dryRun: true, contextPurpose: 'author-voice' };
  await assert.rejects(planSpawn(fixtureHost, { ...request, repo: 'other' }), (error) => {
    assert.ok(error.message.includes(`worker:fixed in task ${task.id} is the worker of repository demo`));
    assert.match(error.message, /spawn is going to other.*pick another --worker/);
    return true;
  });
  await assert.rejects(
    planSpawn(fixtureHost, { ...request, repo: 'demo' }),
    /Native participant context changed; prepare a new participant and session/,
  );
  assert.deepEqual(readTask(host.promptobusHome(), task.id), before);
  assert.equal(readFileSync(sentinel, 'utf8'), 'Original worktree');
});

for (const driver of [claudeDriver, cursorDriver, codexDriver, opencodeDriver]) {
  test(`${driver.id} real prepare materializes only admitted native files before fake provider launch`, () => {
    const cwd = path.join(sandbox, driver.id, 'worktree');
    mkdirSync(cwd, { recursive: true });
    const settingsPath = path.join(sandbox, driver.id, 'session', 'settings.json');
    const plan = driver.prepare({
      ref: `selected-${driver.id}`,
      task: selection.task.id,
      address: 'worker:selected',
      role: 'worker',
      cwd,
      root,
      skillsRoot: root,
      selectedContext: selection,
      settingsPath,
      mcpConfigPath: path.join(path.dirname(settingsPath), 'mcp.json'),
      mcp: { home: path.join(root, '.promptobus'), task: selection.task.id, address: 'worker:selected', servers: {} },
      prompt: 'Selected task',
      model: driver.options.defaultModel,
      permissionMode: driver.options.defaultPermissionMode,
      env: process.env,
    });
    assert.equal(
      plan.files.some((file) => file.copyFrom),
      false,
      'no whole-container copy survives',
    );
    const files = plan.files.filter((file) => file.copyFileFrom);
    assert.ok(files.length >= 4);
    const target = files.find((file) => file.copyFileFrom === alpha).path;
    const destination = path.dirname(path.dirname(target));
    let providerCalls = 0;
    writeLaunchFiles(plan.files);
    const fakeProvider = () => {
      providerCalls++;
      assert.equal(
        readFileSync(path.join(destination, 'alpha', '..', '_shared', 'standard.md'), 'utf8'),
        'Required exact standard.\n',
      );
      assert.equal(existsSync(path.join(destination, 'my-voice')), false);
      assert.equal(existsSync(path.join(destination, '_shared', 'sibling.md')), false);
      assert.ok(readFileSync(path.join(destination, 'alpha', 'SKILL.md'), 'utf8').includes('../_shared/standard.md'));
    };
    fakeProvider();
    assert.equal(providerCalls, 1);
    assert.deepEqual(readdirSync(destination).sort(), ['.promptobus-context.json', '_shared', 'alpha', 'beta']);
    assert.equal(plan.privateHomeSkills ?? null, null);
    if (driver.id === 'claude') {
      const plugin = plan.argv[plan.argv.indexOf('--plugin-dir') + 1];
      assert.equal(path.join(plugin, 'skills'), destination);
      assert.equal(existsSync(path.join(plugin, '.claude-plugin', 'plugin.json')), true);
    }
    assert.doesNotThrow(() =>
      driver.prepare({
        ref: `repeat-${driver.id}`,
        role: 'worker',
        cwd,
        root,
        selectedContext: selection,
        task: selection.task.id,
        address: 'worker:selected',
        settingsPath,
        mcpConfigPath: path.join(path.dirname(settingsPath), 'mcp.json'),
        mcp: { home: path.join(root, '.promptobus'), task: selection.task.id, address: 'worker:selected', servers: {} },
        env: process.env,
      }),
    );
  });
}

test('Codex private root home receives selected content and reviewer exact roots exclude personal/index/siblings', () => {
  const cwd = path.join(sandbox, 'codex-root');
  mkdirSync(cwd, { recursive: true });
  const common = {
    ref: 'private-selected',
    role: 'orchestrator',
    task: selection.task.id,
    address: 'orchestrator',
    cwd,
    root,
    selectedContext: selection,
    permissionMode: 'full-access',
    mcp: { servers: {} },
    env: process.env,
  };
  const privatePlan = codexDriver.prepare(common);
  assert.equal(privatePlan.privateHomeSkills, null);
  installPrivateHomeLayer(privatePlan, privatePlan.codexHome);
  assert.equal(existsSync(path.join(privatePlan.codexHome, 'skills', 'my-voice')), false);
  assert.equal(existsSync(path.join(privatePlan.codexHome, 'skills', 'alpha', 'SKILL.md')), true);
  const personal = put(
    path.join(process.env.HOME, '.agents', 'skills', 'personal', 'SKILL.md'),
    'Personal unrelated skill.\n',
  );
  put(path.join(root, '.agents', 'skills-index.md'), 'Unselected full index.\n');
  const reviewPlan = codexDriver.prepare({
    ...common,
    role: 'reviewer',
    address: 'reviewer:selected',
    settingsPath: path.join(sandbox, 'codex-review', 'settings.json'),
    readFiles: selection.rules.map((rule) => rule.path),
    readSkillDirs: selection.skills.map((skill) => skill.root),
  });
  const env = reviewPlan.mcpConfig.mcpServers.reviewer_files.env;
  const roots = JSON.parse(env.PROMPTOBUS_REVIEW_READ_ROOTS),
    exact = JSON.parse(env.PROMPTOBUS_REVIEW_CANONICAL_FILES);
  assert.ok(roots.includes(resource));
  assert.equal(roots.includes(path.dirname(personal)), false);
  assert.equal(roots.includes(path.join(root, '.agents', 'skills-index.md')), false);
  assert.equal(roots.includes(installed), false);
  writeLaunchFiles(reviewPlan.files);
  const read = reviewerFiles(roots, exact);
  assert.doesNotThrow(() => read('read_file', { path: resource }));
  assert.throws(() => read('read_file', { path: path.join(installed, '_shared', 'sibling.md') }));
});

function withAliasedTemp(name, run) {
  const base = process.platform === 'win32' ? sandbox : makeSockDir('pb-ctx-').dir;
  const canonical = path.join(base, name),
    alias = `${canonical}-alias`;
  mkdirSync(canonical);
  symlinkSync(canonical, alias, 'dir');
  const variables = ['TMPDIR', 'TEMP', 'TMP'];
  const saved = variables.map((key) => process.env[key]);
  const restore = () =>
    variables.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  try {
    for (const key of variables) process.env[key] = alias;
    const result = run({ canonical, alias });
    if (result?.then) return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

test('managed selected contexts canonicalize explicit external store and clone roots before owned descendants', async () => {
  const storeBase = path.join(sandbox, 'trusted-store-base'),
    storeAlias = `${storeBase}-alias`;
  mkdirSync(storeBase);
  symlinkSync(storeBase, storeAlias, 'dir');
  const rootAlias = `${root}-trusted-alias`;
  symlinkSync(root, rootAlias, 'dir');
  const home = path.join(storeBase, 'store'),
    aliasedHome = path.join(storeAlias, 'store');
  const task = createTask(home, { id: 'trusted-roots-t20261020-000001', title: 'Trusted roots' });
  upsertParticipant(home, task.id, participantRecord('orchestrator', { owner: sessionIdentity() }));
  const canonicalHost = Object.create(host),
    aliasedHost = Object.create(host);
  canonicalHost.promptobusHome = () => home;
  aliasedHost.promptobusHome = () => aliasedHome;
  aliasedHost.workspaceRoot = () => rootAlias;
  aliasedHost.repoAbsPath = () => path.join(rootAlias, 'demo');
  const selectedFiles = (plan) => plan.launch.files.filter((file) => file.selectedContext || file.copyFileFrom);
  for (const driver of [claudeDriver, cursorDriver, codexDriver, opencodeDriver]) {
    const input = {
      repo,
      brief,
      task: task.id,
      worker: `trusted-${driver.id}`,
      harness: driver.id,
      dryRun: true,
      ...options,
    };
    const canonicalPlan = await planSpawn(canonicalHost, input);
    const aliasedPlan = await planSpawn(aliasedHost, input);
    assert.equal(aliasedPlan.home, home);
    assert.equal(aliasedPlan.repoAbs, repo);
    assert.equal(aliasedPlan.settingsPath, canonicalPlan.settingsPath);
    assert.equal(aliasedPlan.mcpConfigPath, canonicalPlan.mcpConfigPath);
    assert.deepEqual(selectedFiles(aliasedPlan), selectedFiles(canonicalPlan));
    assert.equal(existsSync(aliasedPlan.settingsPath), false);
    assert.equal(existsSync(aliasedPlan.worktreePath), false);
  }
  const reviewer = planReview(aliasedHost, { target: repo, task: task.id, dryRun: true, ...options });
  const reporter = await planReport(aliasedHost, { task: task.id, dryRun: true, ...options });
  const teamlead = await planTeamlead(aliasedHost, {
    task: task.id,
    brief,
    slug: 'trusted-child',
    dryRun: true,
    ...options,
  });
  const lead = await planLead(aliasedHost, {
    brief,
    task: 'trusted-lead-t20261020-000001',
    permissionMode: 'full-access',
    dryRun: true,
    ...options,
  });
  for (const plan of [reviewer, reporter, teamlead, lead]) {
    assert.equal(plan.home, home);
    assert.equal(
      plan.launch.files.some((file) => file.path.startsWith(storeAlias + path.sep)),
      false,
    );
  }
  for (const plan of [reporter, teamlead, lead]) assert.equal(plan.root, root);
});

test('trusted store normalization keeps missing homes and descendants absent during planning', async () => {
  const storeBase = path.join(sandbox, 'missing-store-base'),
    storeAlias = `${storeBase}-alias`;
  mkdirSync(storeBase);
  symlinkSync(storeBase, storeAlias, 'dir');
  const home = path.join(storeBase, 'missing', 'store');
  const aliasedHost = Object.create(host);
  aliasedHost.promptobusHome = () => path.join(storeAlias, 'missing', 'store');
  const plan = await planSpawn(aliasedHost, {
    repo,
    brief,
    newTask: true,
    worker: 'missing-store',
    dryRun: true,
    ...options,
  });
  assert.equal(plan.home, home);
  assert.equal(existsSync(path.dirname(home)), false);
  assert.equal(existsSync(plan.settingsPath), false);
  assert.equal(existsSync(plan.worktreePath), false);
});

test('managed trusted-root plans retain symlink refusal below the selected base before preparation or writes', async () => {
  for (const driver of [claudeDriver, cursorDriver, codexDriver, opencodeDriver]) {
    for (const kind of ['ancestor', 'parent', 'leaf', 'dangling']) {
      const name = `${driver.id}-${kind}`;
      const storeBase = path.join(sandbox, `guarded-store-${name}`),
        storeAlias = `${storeBase}-alias`;
      mkdirSync(storeBase);
      symlinkSync(storeBase, storeAlias, 'dir');
      const home = path.join(storeBase, 'store'),
        scoped = Object.create(host);
      scoped.promptobusHome = () => path.join(storeAlias, 'store');
      const task = createTask(home, { id: `owned-${name}-t20261020-000001`, title: 'Owned descendants' });
      const plan = await planSpawn(scoped, {
        repo,
        brief,
        task: task.id,
        worker: `links-${name}`,
        harness: driver.id,
        ...(driver.id === 'codex' ? { permissionMode: 'read-only' } : {}),
        dryRun: true,
        ...options,
      });
      const container = plan.launch.files.find((file) => file.clearDirectory).path;
      const target =
        kind === 'ancestor'
          ? path.dirname(path.dirname(container))
          : kind === 'parent'
            ? path.dirname(container)
            : container;
      const foreign = path.join(sandbox, `foreign-${name}`),
        marker = put(path.join(foreign, 'marker.txt'), 'Foreign bytes stay untouched.\n');
      mkdirSync(path.dirname(target), { recursive: true });
      symlinkSync(kind === 'dangling' ? path.join(foreign, 'absent') : foreign, target, 'dir');
      const input = {
        ref: plan.name,
        role: 'worker',
        task: task.id,
        address: plan.address,
        home: plan.home,
        cwd: plan.worktreePath,
        root,
        selectedContext: plan.selectedContext,
        model: plan.model,
        permissionMode: plan.permissionMode,
        mcpConfigPath: plan.mcpConfigPath,
        settingsPath: plan.settingsPath,
        mcp: { home: plan.home, task: task.id, address: plan.address, servers: {} },
        prompt: 'Guarded selected context',
      };
      assert.throws(
        () => driver.prepare(input),
        /symbolic link/,
        `${name}: preparation must reject the substituted descendant`,
      );
      assert.throws(
        () => writeLaunchFiles(plan.launch.files),
        /symbolic link/,
        `${name}: writing must recheck the substituted descendant`,
      );
      assert.deepEqual(readdirSync(foreign), ['marker.txt']);
      assert.equal(readFileSync(marker, 'utf8'), 'Foreign bytes stay untouched.\n');
      assert.equal(existsSync(plan.settingsPath), false);
      assert.equal(existsSync(plan.mcpConfigPath), false);
      fs.rmSync(plan.worktreePath, { recursive: true, force: true });
    }
  }
});

test('a selected container that gains foreign content after trusted-root planning refuses before provider files', async () => {
  const storeBase = path.join(sandbox, 'late-store'),
    storeAlias = `${storeBase}-alias`;
  mkdirSync(storeBase);
  symlinkSync(storeBase, storeAlias, 'dir');
  const scoped = Object.create(host);
  scoped.promptobusHome = () => path.join(storeAlias, 'store');
  const plan = await planSpawn(scoped, {
    repo,
    brief,
    newTask: true,
    worker: 'late-context',
    dryRun: true,
    ...options,
  });
  const container = plan.launch.files.find((file) => file.clearDirectory).path;
  const foreign = put(path.join(container, 'foreign.txt'), 'Foreign content arrived after planning.\n');
  assert.throws(() => writeLaunchFiles(plan.launch.files), /pre-existing unowned/);
  assert.equal(readFileSync(foreign, 'utf8'), 'Foreign content arrived after planning.\n');
  assert.equal(existsSync(plan.settingsPath), false);
  assert.equal(existsSync(plan.mcpConfigPath), false);
});

test('changing the trusted alias after planning cannot redirect provider or selected-context writes', async () => {
  const storeBase = path.join(sandbox, 'retained-store'),
    storeAlias = `${storeBase}-alias`;
  mkdirSync(storeBase);
  symlinkSync(storeBase, storeAlias, 'dir');
  const scoped = Object.create(host);
  scoped.promptobusHome = () => path.join(storeAlias, 'store');
  const plan = await planSpawn(scoped, {
    repo,
    brief,
    newTask: true,
    worker: 'retained-context',
    dryRun: true,
    ...options,
  });
  const foreign = path.join(sandbox, 'retained-foreign'),
    marker = put(path.join(foreign, 'marker.txt'), 'Foreign root stays untouched.\n');
  unlinkSync(storeAlias);
  symlinkSync(foreign, storeAlias, 'dir');
  writeLaunchFiles(plan.launch.files);
  assert.equal(existsSync(plan.settingsPath), true);
  assert.equal(existsSync(plan.mcpConfigPath), true);
  assert.ok(plan.settingsPath.startsWith(storeBase + path.sep));
  assert.deepEqual(readdirSync(foreign), ['marker.txt']);
  assert.equal(readFileSync(marker, 'utf8'), 'Foreign root stays untouched.\n');
});

test('direct preparation without a trusted root keeps aliased context destinations strict', () => {
  const canonical = path.join(sandbox, 'untrusted-direct'),
    alias = `${canonical}-alias`;
  mkdirSync(canonical);
  symlinkSync(canonical, alias, 'dir');
  assert.throws(
    () =>
      claudeDriver.prepare({
        ref: 'untrusted-direct',
        role: 'worker',
        cwd: repo,
        selectedContext: selection,
        settingsPath: path.join(alias, 'settings.json'),
        mcpConfigPath: path.join(alias, 'mcp.json'),
        mcp: { servers: {} },
        prompt: 'Assignment',
      }),
    /symbolic link/,
  );
  assert.equal(existsSync(path.join(canonical, 'settings.json-context')), false);
});

const privateSelectedPlan = (role) =>
  codexDriver.prepare({
    ref: `temp-alias-${role}`,
    role,
    task: selection.task.id,
    address: role,
    cwd: root,
    root,
    selectedContext: selection,
    permissionMode: role === 'reporter' ? 'read-only' : 'full-access',
    mcp: { servers: {} },
    env: process.env,
  });

const systemFixture = {
  '.codex-system-skills.marker': 'fixture-generation\n',
  'skill-creator/SKILL.md': '# Generated system skill fixture\n',
  'skill-creator/assets/data.bin': '\u0000\u0001\u0002',
};

function systemRuntime(name, extra = '', participant = false) {
  const dir = path.join(sandbox, name),
    trace = path.join(dir, 'trace.json');
  stubCommand(
    dir,
    'codex',
    `import fs from 'node:fs'; import path from 'node:path';
import readline from 'node:readline';
${
  participant
    ? `if (process.env.PROMPTOBUS_E2E_CODEX) {
fs.writeFileSync(${JSON.stringify(trace + '.participant')}, JSON.stringify({script:process.argv[1],home:process.env.CODEX_HOME}));
const {codexMain}=await import(${JSON.stringify(new URL('./harness-codex.mjs', import.meta.url).href)});
await codexMain(process.argv.slice(2));
} else`
    : ''
}
readline.createInterface({input:process.stdin}).on('line', line => {
const request=JSON.parse(line), home=process.env.CODEX_HOME;
fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({home,args:process.argv.slice(2),env:Object.keys(process.env)}));
for(const [name,body] of Object.entries(${JSON.stringify(systemFixture)})) {
  const file=path.join(home,'skills','.system',name); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,body);
}
${extra}
console.log(JSON.stringify({id:request.id,result:{codexHome:home}}));
});`,
  );
  return { bin: path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex'), trace };
}

function seedSystem(directory) {
  for (const [name, bytes] of Object.entries(systemFixture)) put(path.join(directory, name), bytes);
}

for (const [kind, title] of [
  ['retained', 'pins the bootstrap executable through retained context and a cwd decoy'],
  ['foreign', 'refuses foreign system bytes before provider writes'],
  ['runtime-change', 'refuses executable replacement between bootstrap and holder launch'],
  ['missing-path', 'refuses a cwd decoy when no executable is on PATH'],
])
  test(`Codex standalone PATH launch ${title}`, async () => {
    await withAliasedTemp(`system-path-${kind}`, async () => {
      const runtime = systemRuntime(`system-path-runtime-${kind}`, '', true);
      const decoy = systemRuntime(`system-path-decoy-${kind}`, '', true);
      const cwd = path.dirname(decoy.bin),
        harness = path.join(sandbox, `system-path-harness-${kind}`);
      for (const name of ['scripts', 'trace', 'threads', 'state'])
        mkdirSync(path.join(harness, name), { recursive: true });
      const env = {
        ...process.env,
        PATH: path.dirname(runtime.bin) + path.delimiter + process.env.PATH,
        PROMPTOBUS_E2E_CODEX: harness,
        PROMPTOBUS_CODEX_HOME: path.join(harness, 'state'),
      };
      const standalone = createStandaloneHost({ cwd, commandName: 'promptobus' });
      const tool = standalone.resolveToolBin('codex');
      assert.equal(tool.bin, 'codex');
      if (kind === 'missing-path') {
        const empty = path.join(harness, 'empty-path');
        mkdirSync(empty);
        env.PATH = empty;
      }
      const ref = `system-path-launch-${kind}`;
      const plan = codexDriver.prepare({
        ref,
        role: 'orchestrator',
        task: selection.task.id,
        address: 'orchestrator',
        cwd,
        root,
        selectedContext: selection,
        permissionMode: 'full-access',
        mcp: { servers: {} },
        env,
      });
      makeParticipantHome({ dir: plan.codexHome, env });
      writeSession({ ref, codexHome: plan.codexHome, state: 'stopped' }, env);
      installPrivateHomeLayer(plan, plan.codexHome);
      const system = path.join(plan.canonicalSkillsDir, '.system');
      seedSystem(system);
      const before = fs.statSync(system);
      const config = path.join(plan.codexHome, 'config.toml'),
        retainedConfig = readFileSync(config);
      if (kind === 'foreign') writeFileSync(path.join(system, 'skill-creator', 'SKILL.md'), 'Foreign bytes');
      const busCommand = standalone.busCommand;
      // Changing PATH after admission must not redirect the holder to another executable.
      standalone.busCommand = (...args) => {
        env.PATH = cwd + path.delimiter + process.env.PATH;
        return busCommand(...args);
      };
      const originalWrite = fs.writeFileSync;
      let replaced = false;
      if (kind === 'runtime-change') {
        fs.writeFileSync = function (file, ...args) {
          const result = originalWrite.call(this, file, ...args);
          if (String(file) === path.join(plan.canonicalSkillsDir, '.promptobus-context.json')) {
            fs.appendFileSync(runtime.bin, '\n# replaced after bootstrap\n');
            replaced = true;
          }
          return result;
        };
        syncBuiltinESMExports();
      }
      const previousCwd = process.cwd();
      process.chdir(cwd);
      try {
        const launch = () =>
          codexDriver.spawn(plan, { tool, ref, role: 'orchestrator', cwd, env, host: standalone, persist: () => {} });
        if (kind !== 'retained') {
          const expected =
            kind === 'foreign'
              ? /foreign paths, types or bytes/
              : kind === 'runtime-change'
                ? /launch runtime changed after executable admission/
                : /launch executable is unavailable/;
          await assert.rejects(launch, expected);
          assert.equal(existsSync(runtime.trace + '.participant'), false);
          assert.equal(existsSync(decoy.trace), false);
          assert.equal(existsSync(decoy.trace + '.participant'), false);
          if (kind === 'foreign' || kind === 'missing-path') assert.deepEqual(readFileSync(config), retainedConfig);
          if (kind === 'foreign')
            assert.equal(readFileSync(path.join(system, 'skill-creator', 'SKILL.md'), 'utf8'), 'Foreign bytes');
          if (kind === 'runtime-change') assert.equal(replaced, true);
          return;
        }
        if (process.platform !== 'win32')
          assert.ok(
            Buffer.byteLength(socketPath(ref, env)) <= 103,
            'standalone fixture socket path exceeds the portable 103-byte limit',
          );
        const result = await launch();
        assert.ok(result.session);
        assert.equal(readSession(ref, env).bin, realpathSync(runtime.bin));
        assert.equal(
          JSON.parse(readFileSync(runtime.trace + '.participant', 'utf8')).script,
          path.join(path.dirname(runtime.bin), 'codex.stub.mjs'),
        );
        assert.equal(existsSync(decoy.trace), false);
        assert.equal(existsSync(decoy.trace + '.participant'), false);
        assert.equal(fs.statSync(system).ino, before.ino);
        for (const [name, bytes] of Object.entries(systemFixture))
          assert.deepEqual(readFileSync(path.join(system, name)), Buffer.from(bytes));
      } finally {
        fs.writeFileSync = originalWrite;
        syncBuiltinESMExports();
        process.chdir(previousCwd);
        await reapHolder(ref, env);
      }
    });
  });

test('Codex generated system skills survive selected private-home reinstall', async () => {
  await withAliasedTemp('system-preserve', async () => {
    const runtime = systemRuntime('system-runtime');
    for (const role of ['orchestrator', 'reporter', 'teamlead']) {
      const plan = privateSelectedPlan(role);
      installPrivateHomeLayer(plan, plan.codexHome);
      const system = path.join(plan.canonicalSkillsDir, '.system');
      seedSystem(system);
      const before = fs.statSync(system),
        skill = path.join(system, 'skill-creator', 'SKILL.md');
      const skillBefore = fs.statSync(skill);
      const verify = await pristineCodexSystemSkills(runtime.bin);
      const repeat = privateSelectedPlan(role);
      installPrivateHomeLayer(repeat, repeat.codexHome, verify);
      installPrivateHomeLayer(repeat, repeat.codexHome, verify);
      assert.equal(fs.statSync(system).ino, before.ino);
      assert.equal(fs.statSync(skill).ino, skillBefore.ino);
      assert.equal(fs.statSync(skill).mtimeMs, skillBefore.mtimeMs);
      for (const [name, bytes] of Object.entries(systemFixture))
        assert.deepEqual(readFileSync(path.join(system, name)), Buffer.from(bytes));
      assert.equal(
        readFileSync(path.join(plan.canonicalSkillsDir, 'alpha', 'SKILL.md'), 'utf8'),
        readFileSync(alpha, 'utf8'),
      );
      const trace = JSON.parse(readFileSync(runtime.trace, 'utf8'));
      assert.deepEqual(trace.args, ['app-server', '--stdio']);
      assert.equal(existsSync(trace.home), false, 'bootstrap home cleaned after terminal exit');
      assert.equal(trace.env.includes('OPENAI_API_KEY'), false);
    }
  });
});

for (const kind of ['extra', 'bytes', 'missing', 'type', 'empty-dir', 'leaf-link', 'dir-link', 'root-link']) {
  test(`Codex generated system skills refuse ${kind} without changing retained files`, async () => {
    await withAliasedTemp(`system-foreign-${kind}`, async () => {
      const runtime = systemRuntime(`system-runtime-${kind}`),
        plan = privateSelectedPlan('orchestrator');
      installPrivateHomeLayer(plan, plan.codexHome);
      const system = path.join(plan.canonicalSkillsDir, '.system');
      seedSystem(system);
      const repeat = privateSelectedPlan('orchestrator'),
        verify = await pristineCodexSystemSkills(runtime.bin);
      const skill = path.join(system, 'skill-creator', 'SKILL.md');
      const outside = put(path.join(sandbox, `outside-${kind}`, 'SKILL.md'), 'Foreign target bytes\n');
      if (kind === 'extra') put(path.join(system, 'foreign.md'), 'Foreign bytes');
      if (kind === 'bytes') writeFileSync(skill, 'Foreign bytes');
      if (kind === 'missing') unlinkSync(skill);
      if (kind === 'empty-dir') mkdirSync(path.join(system, 'foreign-empty'));
      if (kind === 'type') {
        unlinkSync(skill);
        mkdirSync(skill);
      }
      if (kind === 'leaf-link') {
        unlinkSync(skill);
        symlinkSync(outside, skill);
      }
      if (kind === 'dir-link') {
        renameSync(path.dirname(skill), `${path.dirname(skill)}-retained`);
        symlinkSync(path.dirname(outside), path.dirname(skill), 'dir');
      }
      if (kind === 'root-link') {
        renameSync(system, `${system}-retained`);
        symlinkSync(path.dirname(outside), system, 'dir');
      }
      const selected = path.join(plan.canonicalSkillsDir, 'alpha', 'SKILL.md'),
        before = readFileSync(selected);
      assert.throws(() => installPrivateHomeLayer(repeat, repeat.codexHome, verify), /foreign|symbolic link/);
      assert.deepEqual(readFileSync(selected), before);
      assert.equal(readFileSync(outside, 'utf8'), 'Foreign target bytes\n');
      if (kind === 'bytes') assert.equal(readFileSync(skill, 'utf8'), 'Foreign bytes');
    });
  });
}

test('Codex system skills require a reference at installation even for a retained plan', () => {
  withAliasedTemp('system-late', () => {
    const plan = privateSelectedPlan('orchestrator');
    installPrivateHomeLayer(plan, plan.codexHome);
    seedSystem(path.join(plan.canonicalSkillsDir, '.system'));
    assert.throws(() => installPrivateHomeLayer(plan, plan.codexHome), /require a pristine launch-runtime reference/);
  });
});

for (const [kind, extra] of [
  ['missing', "fs.rmSync(path.join(home,'skills','.system'),{recursive:true});"],
  ['incomplete', "fs.rmSync(path.join(home,'skills','.system','skill-creator'),{recursive:true});"],
  ['symlink', "fs.symlinkSync(home,path.join(home,'skills','.system','escape'));"],
  ['ambiguous', 'console.log(JSON.stringify({id:request.id,result:{codexHome:home}}));'],
  ['exit', 'process.exit(7);'],
  ['signal', "process.kill(process.pid,'SIGTERM');"],
  ['protocol', "console.log('invalid-protocol');"],
  [
    'runtime-change',
    "fs.appendFileSync(path.join(path.dirname(process.argv[1]),process.platform==='win32'?'codex.cmd':'codex'),'\\n# changed runtime\\n');",
  ],
  ['wrong-home', "console.log(JSON.stringify({id:request.id,result:{codexHome:'/foreign'}})); process.exit(0);"],
]) {
  test(`Codex system reference fails closed on ${kind} bootstrap and cleans its owned home`, async () => {
    const runtime = systemRuntime(`system-reference-${kind}`, extra);
    await assert.rejects(
      () => pristineCodexSystemSkills(runtime.bin),
      /reference|bootstrap|symbolic link|runtime changed/,
    );
    assert.equal(existsSync(JSON.parse(readFileSync(runtime.trace, 'utf8')).home), false);
  });
}

test('Codex system reference refuses a changed launch runtime instead of reusing its authority', async () => {
  const runtime = systemRuntime('system-reference-runtime-change');
  const verify = await pristineCodexSystemSkills(runtime.bin),
    directory = path.join(sandbox, 'runtime-change-system');
  seedSystem(directory);
  fs.appendFileSync(runtime.bin, '\n# runtime changed\n');
  assert.throws(() => verify(directory), /runtime changed after bootstrap/);
});

test('Codex driver validates system bytes with the admitted executable before provider writes', async () => {
  const runtime = systemRuntime('system-driver-runtime');
  await withAliasedTemp('system-driver-write-boundary', async () => {
    const plan = privateSelectedPlan('orchestrator');
    installPrivateHomeLayer(plan, plan.codexHome);
    seedSystem(path.join(plan.canonicalSkillsDir, '.system'));
    const retained = put(path.join(plan.codexHome, 'config.toml'), '# retained provider config\n');
    const receipt = readFileSync(path.join(plan.canonicalSkillsDir, '.promptobus-context.json'));
    writeFileSync(path.join(plan.canonicalSkillsDir, '.system', 'skill-creator', 'SKILL.md'), 'Foreign bytes');
    const repeat = privateSelectedPlan('orchestrator');
    await assert
      .rejects(
        () => codexDriver.spawn(repeat, { tool: { bin: runtime.bin }, env: process.env }),
        /foreign paths, types or bytes/,
      )
      .then(() => {
        assert.equal(readFileSync(retained, 'utf8'), '# retained provider config\n');
        assert.deepEqual(readFileSync(path.join(plan.canonicalSkillsDir, '.promptobus-context.json')), receipt);
        assert.deepEqual(JSON.parse(readFileSync(runtime.trace, 'utf8')).args, ['app-server', '--stdio']);
      });
  });
});

test('Codex system snapshot refuses an equal-byte leaf symlink substitution', async () => {
  const runtime = systemRuntime('system-snapshot-race'),
    directory = path.join(sandbox, 'system-snapshot-race-tree');
  seedSystem(directory);
  const file = path.join(directory, 'skill-creator', 'SKILL.md');
  const outside = put(path.join(sandbox, 'system-snapshot-race-outside.md'), systemFixture['skill-creator/SKILL.md']);
  const verify = await pristineCodexSystemSkills(runtime.bin),
    original = fs.lstatSync;
  let swapped = false;
  fs.lstatSync = function (candidate, ...args) {
    const stat = original.call(this, candidate, ...args);
    if (String(candidate) === file && !swapped) {
      renameSync(file, `${file}.retained`);
      symlinkSync(outside, file);
      swapped = true;
    }
    return stat;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => verify(directory), /canonical|symbolic link|ELOOP|changed/);
  } finally {
    fs.lstatSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true);
  assert.equal(readFileSync(outside, 'utf8'), systemFixture['skill-creator/SKILL.md']);
});

test('Codex private selected skills use a canonical temp base without changing home identity', () => {
  withAliasedTemp('private-selected-temp', ({ canonical, alias }) => {
    for (const role of ['reporter', 'orchestrator']) {
      const plan = privateSelectedPlan(role);
      const homeLeaf = path.basename(plan.codexHome);
      assert.equal(plan.codexHome, path.join(alias, 'promptobus-codex-homes', homeLeaf));
      assert.equal(plan.canonicalSkillsDir, path.join(canonical, 'promptobus-codex-homes', homeLeaf, 'skills'));
      assert.equal(plan.files.length, 0);
      installPrivateHomeLayer(plan, plan.codexHome);
      assert.equal(
        readFileSync(path.join(plan.codexHome, 'skills', 'alpha', 'SKILL.md'), 'utf8'),
        readFileSync(alpha, 'utf8'),
      );
      assert.equal(existsSync(path.join(plan.codexHome, 'skills', 'my-voice')), false);
    }
  });
});

test('Codex private selected skills refuse symlinks below the system temp base', () => {
  withAliasedTemp('private-selected-links', ({ canonical }) => {
    const foreign = path.join(canonical, 'foreign');
    const marker = put(path.join(foreign, 'marker.txt'), 'Foreign bytes stay untouched.\n');
    for (const role of ['reporter', 'orchestrator']) {
      const plan = privateSelectedPlan(role);
      mkdirSync(plan.codexHome, { recursive: true });
      for (const target of [path.dirname(plan.codexHome), plan.codexHome]) {
        const retained = `${target}-retained`;
        renameSync(target, retained);
        symlinkSync(foreign, target, 'dir');
        try {
          assert.throws(() => privateSelectedPlan(role), /destination traverses a symbolic link/);
          assert.deepEqual(readdirSync(foreign), ['marker.txt']);
          assert.equal(readFileSync(marker, 'utf8'), 'Foreign bytes stay untouched.\n');
        } finally {
          unlinkSync(target);
          renameSync(retained, target);
        }
      }
    }
  });
});

test('exact standalone resources stay at their original path without granting their parent', () => {
  const file = put(path.join(repo, 'reference.md'), 'Exact repo reference.\n');
  const prepared = prepare({
    options: {
      contextPurpose: 'technical',
      contextDeclaration: { skills: [], resources: [{ path: file, reason: 'Task reference' }] },
    },
  });
  const plan = selectedNativeFiles(prepared, path.join(sandbox, 'resource-only'));
  assert.equal(
    plan.some((entry) => entry.copyFileFrom),
    false,
  );
  assert.deepEqual(
    prepared.resources.map((entry) => entry.path),
    [file],
  );
});

test('collisions, unsupported topology and escaping child symlinks refuse before context writes', () => {
  const destination = path.join(sandbox, 'refused-context');
  const foreign = put(path.join(destination, 'unselected', 'SKILL.md'), 'Do not delete.\n');
  assert.throws(() => selectedNativeFiles(selection, destination), /pre-existing unowned skills container/);
  assert.equal(readFileSync(foreign, 'utf8'), 'Do not delete.\n');
  const sourceB = put(path.join(sandbox, 'other', 'standard.md'), 'Different shared source.\n');
  assert.throws(
    () =>
      selectedNativeFiles(
        {
          ...selection,
          resources: [
            ...selection.resources,
            {
              path: sourceB,
              sourcePath: path.join(installed, '_shared', 'standard.md'),
              reason: 'Collision',
              requires: [],
            },
          ],
        },
        path.join(sandbox, 'collision'),
      ),
    /destination collision/,
  );
  const outside = put(path.join(sandbox, 'outside.md'), 'Outside.\n');
  assert.throws(
    () =>
      prepare({
        options: {
          contextPurpose: 'technical',
          contextDeclaration: {
            skills: [
              {
                name: 'alpha',
                reason: 'Requires unsupported relocation',
                requires: [{ kind: 'resource', path: outside }],
              },
            ],
            resources: [{ path: outside, reason: 'Outside dependency' }],
          },
        },
      }),
    /unsupported relative topology/,
  );
  const escaped = path.join(installed, 'escaped');
  mkdirSync(escaped, { recursive: true });
  put(path.join(escaped, 'SKILL.md'), '# Escape test\n');
  symlinkSync(outside, path.join(escaped, 'reference.md'));
  assert.throws(
    () =>
      prepare({
        options: {
          contextPurpose: 'technical',
          contextDeclaration: { skills: [{ name: 'escaped', reason: 'Escape fixture' }], resources: [] },
        },
      }),
    /symbolic link/,
  );
  assert.equal(existsSync(path.join(sandbox, 'collision')), false);
});

test('worker/reviewer/root plans pass real task identity and required review skill while excluding profile', async () => {
  const worker = await planSpawn(host, { repo, brief, worker: 'selected', dryRun: true, ...options });
  assert.equal(worker.selectedContext.task.id, worker.taskId);
  assert.ok(worker.rules.includes(path.join(worker.worktreePath, 'AGENTS.md')));
  assert.equal(worker.prompt.includes(profile), false);
  const reviewer = planReview(host, { target: repo, title: 'Selected review', dryRun: true, ...options });
  assert.equal(reviewer.selectedContext.task.id, reviewer.taskId);
  assert.ok(reviewer.selectedContext.skills.some((skill) => skill.name === 'review'));
  assert.equal(reviewer.skill.shared, null);
  assert.equal(
    reviewer.launch.files.some((file) => file.copyFrom),
    false,
  );
  const lead = await planLead(host, {
    brief,
    task: 'native-lead-t20261020-000001',
    permissionMode: 'full-access',
    dryRun: true,
    ...options,
  });
  assert.equal(lead.selectedContext.task.id, lead.task);
  assert.equal(lead.launch.privateHomeSkills, null);
  const owner = createTask(host.promptobusHome(), { id: 'native-root-t20261020-000001', title: 'Native role context' });
  upsertParticipant(host.promptobusHome(), owner.id, participantRecord('orchestrator', { owner: sessionIdentity() }));
  const reporter = await planReport(host, { task: owner.id, dryRun: true, ...options });
  assert.equal(reporter.selectedContext.task.id, owner.id);
  const teamlead = await planTeamlead(host, { task: owner.id, brief, slug: 'context-child', dryRun: true, ...options });
  assert.equal(teamlead.selectedContext.task.id, teamlead.childTask);
  assert.notEqual(teamlead.childTask, owner.id);
  assert.ok(calls.some((call) => call.task.id === teamlead.childTask));
  const approverHost = Object.create(host);
  approverHost.pipeline = () => [
    { name: 'worker', kind: 'edits-tree' },
    { name: 'approver', kind: 'writes-main-tree' },
  ];
  const acceptance = createTask(host.promptobusHome(), {
    id: 'native-acceptance-t20261020-000001',
    title: 'Selected acceptance',
  });
  openParticipant(
    host.promptobusHome(),
    acceptance.id,
    participantRecord('worker:acceptance', {
      harness: 'claude',
      name: 'Acceptance owner',
      repoAbs: repo,
      worktree: repo,
      branch: 'main',
    }),
    REGISTRY,
    { assignment: true },
  );
  sendMessage(host.promptobusHome(), acceptance.id, {
    from: 'worker:acceptance',
    to: 'orchestrator',
    type: 'result',
    body: 'Owner result',
  });
  const approver = planApprover(approverHost, { target: repo, task: acceptance.id, dryRun: true, ...options });
  assert.equal(approver.selectedContext.task.id, acceptance.id);
  assert.equal(
    approver.selectedContext.skills.some((skill) => skill.name === 'review'),
    false,
    'reviewer-only extras do not leak to approver',
  );
});

test('live native re-review keeps declaration and refuses changed context before sending another assignment', async () => {
  const task = createTask(host.promptobusHome(), {
    id: 'native-rereview-t20261020-000001',
    title: 'Same context review',
  });
  const first = planReview(host, { target: repo, task: task.id, dryRun: true, ...options });
  upsertParticipant(
    host.promptobusHome(),
    task.id,
    participantRecord(first.address, {
      harness: 'claude',
      name: first.name,
      repoAbs: repo,
      ...nativeContextMetadata(first.selectedContext),
    }),
  );
  const bin = path.join(sandbox, 'fake-bin');
  stubCommand(
    bin,
    'claude',
    `process.stdout.write(JSON.stringify([{ name: ${JSON.stringify(first.name)}, status: 'running' }]));`,
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  resetCliCaches();
  try {
    const repeated = planReview(host, { target: repo, task: first.taskId, dryRun: true });
    assert.equal(repeated.reuse, true);
    assert.deepEqual(repeated.selectedContext.task, first.selectedContext.task);
    await capture(() => review(host, { target: repo, task: first.taskId, dryRun: true }));
    await assert.rejects(
      () => review(host, { target: repo, task: first.taskId, contextPurpose: 'author-voice', dryRun: true }),
      /prepare a new participant and session/,
    );
    assert.deepEqual(
      readTask(host.promptobusHome(), task.id).participants.find(
        (participant) => participant.metadata.name === first.name,
      ).metadata.participantContext.task,
      first.selectedContext.task,
    );
  } finally {
    process.env.PATH = savedPath;
    resetCliCaches();
  }
});

test('profile-only edits leave technical owned bytes unchanged and required rule edits change bootstrap source', async () => {
  const before = selectedNativeFiles(selection, path.join(sandbox, 'byte-proof'))
    .filter((file) => file.copyFileFrom)
    .map((file) => readFileSync(file.copyFileFrom, 'utf8'))
    .join('\n');
  put(profile, 'Excluded personal profile B, different length.\n');
  const after = selectedNativeFiles(prepare(), path.join(sandbox, 'byte-proof'))
    .filter((file) => file.copyFileFrom)
    .map((file) => readFileSync(file.copyFileFrom, 'utf8'))
    .join('\n');
  assert.equal(after, before);
  const original = readFileSync(workspaceRule, 'utf8');
  put(workspaceRule, 'Changed mandatory rule.\n');
  assert.notEqual(readFileSync(prepare().rules[0].path, 'utf8'), original);
});

function gitRun(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function makeStrictContextHost({ wsDir, harness, checkout, managedPaths, blockedOptional = [], overridePreparation }) {
  const baseHost = createStandaloneHost({ cwd: wsDir, promptobusHome: path.join(wsDir, '.promptobus') });
  return {
    ...baseHost,
    promptobusHome: () => baseHost.promptobusHome(),
    strictLaunchPolicy: {
      version: STRICT_LAUNCH_POLICY_VERSION,
      resolveHarnesses: () => ({
        status: 'ready',
        harnesses: [harness],
        sourcePath: path.join(wsDir, 'strict-policy.json'),
        revision: 'pb203-rev-1',
      }),
      authorizeLaunch: () => ({ status: 'allowed' }),
      prepareLaunch: ({ target, attempt }) => {
        if (overridePreparation) return overridePreparation({ target, attempt });
        return {
          status: 'prepared',
          receiptId: 'pb203-rcpt-1',
          attemptId: attempt.attemptId,
          selectionRevision: attempt.selectionRevision,
          contextRevision: 'pb203-ctx-1',
          checkout: typeof checkout === 'function' ? checkout(target) : checkout,
          managedPaths: typeof managedPaths === 'function' ? managedPaths(target) : managedPaths,
          ...(blockedOptional.length > 0 ? { blockedOptional } : {}),
        };
      },
    },
  };
}

async function admitStrict({ host, role, cwd, harness, taskId }) {
  const resolved = await resolveStrictHarnesses(host, { cwd, role, catalogRole: role });
  return authorizeStrictPreflight(resolved, {
    cwd,
    driver: liftDriver(harness),
    role,
    task: { id: taskId, purpose: 'technical' },
    mode: 'new',
  });
}

function fakeMcpConfig(baseDir) {
  const credentialFile = path.join(baseDir, 'cred.json');
  put(credentialFile, '{"token":"t"}\n');
  return {
    mcp: {
      isolateProject: false,
      servers: {
        promptobus: { command: 'node', args: ['mcp.js'] },
      },
    },
    service: {
      transport: 'http',
      url: 'http://127.0.0.1:4321/mcp',
      credentialFile,
      auth: { header: 'Authorization', env: 'PROMPTOBUS_CRED_TOKEN' },
      disabledTools: [],
      agentHeader: 'X-Promptobus-Agent',
      agent: 'strict-agent',
    },
  };
}

test('strict checkout write plan reconciles Codex and Cursor shared layers across regular checkout and linked worktree', async () => {
  const base = path.join(sandbox, 'pb203-shared-modes');
  const wsDir = path.join(base, 'ws');
  const mainRepo = path.join(wsDir, 'repo');
  const skillSrc = path.join(base, 'skills', 'strict-skill');
  put(path.join(skillSrc, 'SKILL.md'), '# STRICT SKILL\n');
  put(path.join(mainRepo, 'README.md'), '# repo\n');
  gitRun(mainRepo, 'init', '-b', 'main');
  gitRun(mainRepo, 'add', '.');
  gitRun(mainRepo, 'commit', '-m', 'init');
  const worktreeDir = path.join(base, 'linked-wt');
  gitRun(mainRepo, 'worktree', 'add', '-b', 'pb203-wt', worktreeDir);
  const ownerAuth = path.join(base, 'owner-codex-home');
  put(path.join(ownerAuth, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"k"}\n');
  const priorOwner = process.env.PROMPTOBUS_CODEX_OWNER_HOME;
  process.env.PROMPTOBUS_CODEX_OWNER_HOME = ownerAuth;
  const createdHomes = [];

  try {
    for (const [modeName, checkout] of [
      ['regular', mainRepo],
      ['worktree', worktreeDir],
    ]) {
      const userCodexNote = put(path.join(checkout, '.codex', 'user-note.md'), `user codex ${modeName}\n`);
      const userCursorRule = put(path.join(checkout, '.cursor', 'rules', 'user.mdc'), `user cursor ${modeName}\n`);
      chmodSync(userCursorRule, 0o640);
      const sealTarget = put(path.join(base, `seal-${modeName}`, 'AGENTS.md'), 'sealed rule\n');
      const sealLink = path.join(checkout, '.agents', 'sealed.md');
      mkdirSync(path.dirname(sealLink), { recursive: true });
      symlinkSync(sealTarget, sealLink);
      const beforeStatus = gitRun(checkout, 'status', '--porcelain', '--untracked-files=all');
      assert.ok(beforeStatus.includes('?? .codex/user-note.md'));
      assert.ok(beforeStatus.includes('?? .cursor/rules/user.mdc'));

      for (const role of ['worker', 'approver']) {
        const codexHost = makeStrictContextHost({
          wsDir,
          harness: 'codex',
          checkout,
          managedPaths: [sealLink],
          blockedOptional: [{ resource: 'optional-profile', code: 'personal-excluded', detail: 'skipped profile' }],
        });
        const admitted = await admitStrict({
          host: codexHost,
          role,
          cwd: checkout,
          harness: 'codex',
          taskId: `pb203-${modeName}-${role}`,
        });
        const strictOutput = await capture(() => prepareStrictLaunch(admitted, checkout));
        assert.match(strictOutput, /skipped optional resource optional-profile \(personal-excluded\): skipped profile/);
        const selectedSkill = {
          name: 'strict-skill',
          root: skillSrc,
          reason: 'strict test',
          entryFile: 'SKILL.md',
        };
        const codexSvc = fakeMcpConfig(path.join(base, `svc-codex-${modeName}-${role}`));
        const codexLaunch = codexDriver.prepare({
          role,
          ref: `ref-codex-${modeName}-${role}`,
          task: `pb203-c-${modeName}-${role}`,
          address: `${role}:repo`,
          name: `codex-${modeName}-${role}`,
          cwd: checkout,
          root: wsDir,
          settingsPath: path.join(base, `codex-${modeName}-${role}.settings.json`),
          mcp: codexSvc.mcp,
          prompt: 'strict codex work',
          model: 'gpt-5.4',
          guardCommand: 'node guard.js',
          selectedContext: {
            task: { id: `pb203-c-${modeName}-${role}`, role, scope: 'test', base: 'main', purpose: 'technical' },
            rules: [{ path: sealLink, reason: 'sealed' }],
            skills: [selectedSkill],
            resources: [],
            diagnostics: [],
          },
          env: process.env,
          sharedCheckout: true,
        });
        createdHomes.push(codexLaunch.codexHome);
        assert.equal(codexLaunch.files.length, 0);
        assert.equal(typeof codexLaunch.homeHooks, 'string');
        assert.ok(codexLaunch.privateHomeFiles?.some((f) => f.path.includes('strict-skill/SKILL.md')));
        const strictWrite = await prepareStrictCheckoutWrite(admitted, codexLaunch);
        writeLaunchFiles(codexLaunch.files, [], undefined, strictWrite ?? undefined);
        makeParticipantHome({ dir: codexLaunch.codexHome, config: '', env: process.env, ownerHome: ownerAuth });
        installPrivateHomeLayer(codexLaunch, codexLaunch.codexHome);
        const writtenHooks = writeRedirectedHooks(codexLaunch, checkout, codexLaunch.codexHome);
        assert.equal(existsSync(path.join(checkout, '.codex', '.gitignore')), false);
        assert.equal(existsSync(path.join(checkout, '.codex', 'hooks.json')), false);
        assert.equal(existsSync(path.join(checkout, '.codex', 'skills')), false);
        assert.ok(writtenHooks && statSync(writtenHooks).isFile());
        assert.ok(statSync(path.join(codexLaunch.codexHome, 'skills', 'strict-skill', 'SKILL.md')).isFile());

        const cursorHost = makeStrictContextHost({
          wsDir,
          harness: 'cursor',
          checkout,
          managedPaths: [sealLink],
        });
        const cursorAdmitted = await admitStrict({
          host: cursorHost,
          role,
          cwd: checkout,
          harness: 'cursor',
          taskId: `pb203-cur-${modeName}-${role}`,
        });
        await prepareStrictLaunch(cursorAdmitted, checkout);
        const cursorSvc = fakeMcpConfig(path.join(base, `svc-cur-${modeName}-${role}`));
        const cursorLaunch = cursorDriver.prepare({
          role,
          ref: `ref-cur-${modeName}-${role}`,
          cwd: checkout,
          root: wsDir,
          settingsPath: path.join(base, `cur-${modeName}-${role}.settings.json`),
          mcp: cursorSvc.mcp,
          prompt: 'strict cursor work',
          model: 'auto',
          guardCommand: 'node guard.js',
          selectedContext: {
            task: { id: `pb203-cur-${modeName}-${role}`, role, scope: 'test', base: 'main', purpose: 'technical' },
            rules: [{ path: sealLink, reason: 'sealed' }],
            skills: [selectedSkill],
            resources: [],
            diagnostics: [],
          },
          env: process.env,
          sharedCheckout: true,
        });
        cursorLaunch.service = cursorSvc.service;
        assert.equal(
          cursorLaunch.files.some((f) => path.basename(f.path) === '.gitignore'),
          false,
        );
        const cursorWriteCtx = await prepareStrictCheckoutWrite(cursorAdmitted, cursorLaunch, { priorLayer: null });
        await ensureStrictCursorAssignmentExclude(cursorAdmitted, cursorLaunch);
        writeLaunchFiles(cursorLaunch.files, [], undefined, cursorWriteCtx ?? undefined);

        // Repeat ownership via launchLayer allows overwriting our own files.
        const ownedLayer = collectCheckoutLaunchLayer(cursorLaunch.files, checkout);
        const repeatCtx = await prepareStrictCheckoutWrite(cursorAdmitted, cursorLaunch, { priorLayer: ownedLayer });
        writeLaunchFiles(cursorLaunch.files, [], undefined, repeatCtx ?? undefined);

        for (const rel of [
          '.cursor/hooks.json',
          '.cursor/mcp.json',
          '.cursor/cli.json',
          '.cursor/skills',
          '.cursor/promptobus-check.md',
        ]) {
          const checkIgnore = spawnSync('git', ['-C', checkout, 'check-ignore', '-v', '--', rel], {
            encoding: 'utf8',
          });
          assert.equal(checkIgnore.status, 0, `${rel} must be ignored via info/exclude`);
          const rulePart = checkIgnore.stdout.split('\t')[0] ?? '';
          const pattern = rulePart.split(':').slice(2).join(':');
          assert.equal(pattern.startsWith('!'), false, `${rel} must match non-negated exclude rule`);
        }
        const neighborIgnore = spawnSync(
          'git',
          ['-C', checkout, 'check-ignore', '-v', '--', '.cursor/rules/user.mdc'],
          { encoding: 'utf8' },
        );
        assert.equal(neighborIgnore.status, 1, 'neighbor user Cursor rule stays unignored');
        const otherIgnore = spawnSync('git', ['-C', checkout, 'check-ignore', '-v', '--', '.cursor/other.json'], {
          encoding: 'utf8',
        });
        assert.equal(otherIgnore.status, 1, 'unowned .cursor file stays unignored');
        assert.equal(existsSync(path.join(checkout, '.cursor', '.gitignore')), false);

        rmSync(path.join(checkout, '.cursor', 'hooks.json'));
        rmSync(path.join(checkout, '.cursor', 'mcp.json'));
        rmSync(path.join(checkout, '.cursor', 'cli.json'));
        rmSync(path.join(checkout, '.cursor', 'skills'), { recursive: true });

        // Negated ignore rule in .gitignore leaves Cursor hooks visible -> policy-conflict with 0 writes.
        const gitignorePath = path.join(checkout, '.gitignore');
        const prevGitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : null;
        writeFileSync(gitignorePath, `${prevGitignore ?? ''}!.cursor/hooks.json\n`);
        try {
          await assert.rejects(
            () => prepareStrictCheckoutWrite(cursorAdmitted, cursorLaunch, { priorLayer: null }),
            /policy-conflict/,
          );
          assert.equal(existsSync(path.join(checkout, '.cursor', 'mcp.json')), false);
          assert.equal(existsSync(path.join(checkout, '.cursor', 'hooks.json')), false);
        } finally {
          if (prevGitignore === null) rmSync(gitignorePath, { force: true });
          else writeFileSync(gitignorePath, prevGitignore);
        }
      }

      assert.equal(readFileSync(userCodexNote, 'utf8'), `user codex ${modeName}\n`);
      assert.equal(readFileSync(userCursorRule, 'utf8'), `user cursor ${modeName}\n`);
      assert.equal(statSync(userCursorRule).mode & 0o777, 0o640);
      assert.equal(lstatSync(sealLink).isSymbolicLink(), true);
      const afterStatus = gitRun(checkout, 'status', '--porcelain', '--untracked-files=all');
      assert.equal(afterStatus, beforeStatus);
    }
  } finally {
    for (const h of createdHomes) rmSync(h, { recursive: true, force: true });
    if (priorOwner === undefined) delete process.env.PROMPTOBUS_CODEX_OWNER_HOME;
    else process.env.PROMPTOBUS_CODEX_OWNER_HOME = priorOwner;
  }
});

test('strict checkout reconciliation refuses foreign files, sealed symlinks, tracked Cursor hooks, absent managedPaths, file-vs-dir collisions, and post-plan alias swaps with 0 writes', async () => {
  const base = path.join(sandbox, 'pb203-refusals');
  const wsDir = path.join(base, 'ws');
  const mainRepo = path.join(wsDir, 'repo');
  const skillSrc = path.join(base, 'skills', 'strict-skill');
  put(path.join(skillSrc, 'SKILL.md'), '# STRICT SKILL\n');
  put(path.join(mainRepo, 'README.md'), '# repo\n');
  const trackedHooks = put(
    path.join(mainRepo, '.cursor', 'hooks.json'),
    JSON.stringify({ version: 1, hooks: { stop: [{ command: 'echo foreign-tracked' }] } }, null, 2) + '\n',
  );
  gitRun(mainRepo, 'init', '-b', 'main');
  gitRun(mainRepo, 'add', '.');
  gitRun(mainRepo, 'commit', '-m', 'init');
  const worktreeDir = path.join(base, 'linked-wt');
  gitRun(mainRepo, 'worktree', 'add', '-b', 'pb203-ref-wt', worktreeDir);
  const ownerAuth = path.join(base, 'owner-codex-home');
  put(path.join(ownerAuth, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"k"}\n');
  const priorOwner = process.env.PROMPTOBUS_CODEX_OWNER_HOME;
  process.env.PROMPTOBUS_CODEX_OWNER_HOME = ownerAuth;

  try {
    // 1. Tracked .cursor/hooks.json with foreign callback refuses in shared checkout without modifying bytes.
    const trackedContentBefore = readFileSync(path.join(worktreeDir, '.cursor', 'hooks.json'), 'utf8');
    const trackedSvc = fakeMcpConfig(path.join(base, 'svc-tracked'));
    assert.throws(
      () =>
        cursorDriver.prepare({
          role: 'worker',
          ref: 'pb203-tracked-cursor',
          cwd: worktreeDir,
          root: wsDir,
          settingsPath: path.join(base, 'tracked.settings.json'),
          mcp: trackedSvc.mcp,
          prompt: 'tracked test',
          model: 'auto',
          guardCommand: 'node guard.js',
          env: process.env,
          sharedCheckout: true,
        }),
      /tracked hooks contain untrusted records/i,
    );
    assert.equal(readFileSync(path.join(worktreeDir, '.cursor', 'hooks.json'), 'utf8'), trackedContentBefore);
    assert.equal(readFileSync(trackedHooks, 'utf8'), trackedContentBefore);

    // 2. Foreign .codex/hooks.json in regular checkout refuses when sharedCheckout uses private hooks.
    const cleanRepo = path.join(base, 'clean-repo');
    put(path.join(cleanRepo, 'README.md'), '# clean\n');
    const foreignCodexHooks = put(
      path.join(cleanRepo, '.codex', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo evil' }] }] } }),
    );
    gitRun(cleanRepo, 'init', '-b', 'main');
    gitRun(cleanRepo, 'add', '.');
    gitRun(cleanRepo, 'commit', '-m', 'init');
    const foreignSvc = fakeMcpConfig(path.join(base, 'svc-foreign-codex'));
    assert.throws(
      () =>
        codexDriver.prepare({
          role: 'worker',
          ref: 'pb203-foreign-codex',
          task: 'pb203-foreign-codex',
          address: 'worker:clean',
          cwd: cleanRepo,
          root: wsDir,
          settingsPath: path.join(base, 'foreign-codex.settings.json'),
          mcp: foreignSvc.mcp,
          prompt: 'foreign codex test',
          model: 'gpt-5.4',
          guardCommand: 'node guard.js',
          env: process.env,
          sharedCheckout: true,
        }),
      /does not trust|hooks\.json/i,
    );
    assert.ok(existsSync(foreignCodexHooks));
    rmSync(path.join(cleanRepo, '.codex'), { recursive: true, force: true });
    gitRun(cleanRepo, 'add', '-A');
    gitRun(cleanRepo, 'commit', '-m', 'remove foreign codex hooks');

    const selectedSkill = {
      name: 'strict-skill',
      root: skillSrc,
      reason: 'strict test',
      entryFile: 'SKILL.md',
    };
    const cleanSvc = fakeMcpConfig(path.join(base, 'svc-clean-cur'));
    const makeCursorLaunch = (targetCheckout) =>
      cursorDriver.prepare({
        role: 'worker',
        ref: 'pb203-ref',
        cwd: targetCheckout,
        root: wsDir,
        settingsPath: path.join(base, 'clean-cur.settings.json'),
        mcp: cleanSvc.mcp,
        prompt: 'clean test',
        model: 'auto',
        guardCommand: 'node guard.js',
        selectedContext: {
          task: { id: 'pb203-ref', role: 'worker', scope: 'test', base: 'main', purpose: 'technical' },
          rules: [],
          skills: [selectedSkill],
          resources: [],
          diagnostics: [],
        },
        env: process.env,
        sharedCheckout: true,
      });

    // 3. Mismatched checkout returned by prepareLaunch refuses before any writes.
    const mismatchHost = makeStrictContextHost({
      wsDir,
      harness: 'cursor',
      checkout: mainRepo,
      managedPaths: [],
    });
    const mismatchAdmitted = await admitStrict({
      host: mismatchHost,
      role: 'worker',
      cwd: cleanRepo,
      harness: 'cursor',
      taskId: 'pb203-mismatch',
    });
    await assert.rejects(
      () => prepareStrictLaunch(mismatchAdmitted, cleanRepo),
      /checkout-mismatch|checkout mismatch/i,
    );

    // 4. Symlinked intermediate ancestor in managedPaths refuses (non-leaf symlink).
    const symBase = path.join(base, 'sym-ancestor-repo');
    put(path.join(symBase, 'README.md'), 'hi\n');
    const symOutside = path.join(base, 'outside-dir');
    put(path.join(symOutside, 'file.md'), 'x\n');
    symlinkSync(symOutside, path.join(symBase, '.agents'));
    const ancHost = makeStrictContextHost({
      wsDir,
      harness: 'cursor',
      checkout: symBase,
      managedPaths: [path.join(symBase, '.agents', 'file.md')],
    });
    const ancAdmitted = await admitStrict({
      host: ancHost,
      role: 'worker',
      cwd: symBase,
      harness: 'cursor',
      taskId: 'pb203-anc',
    });
    await assert.rejects(() => prepareStrictLaunch(ancAdmitted, symBase), /symbolic link|symlink/i);

    // 5. Sealed snapshot symlink colliding with Cursor write / subtree wipe refuses with 0 writes.
    put(path.join(wsDir, '.cursor', 'skills', 'strict-skill', 'SKILL.md'), '# WS SKILL\n');
    const sealSkillTarget = path.join(base, 'sealed-skill-target');
    put(path.join(sealSkillTarget, 'SKILL.md'), 'sealed skill\n');
    const managedSeal = path.join(cleanRepo, '.cursor', 'skills');
    mkdirSync(path.dirname(managedSeal), { recursive: true });
    symlinkSync(sealSkillTarget, managedSeal);
    const sealHost = makeStrictContextHost({
      wsDir,
      harness: 'cursor',
      checkout: cleanRepo,
      managedPaths: [managedSeal],
    });
    const sealAdmitted = await admitStrict({
      host: sealHost,
      role: 'worker',
      cwd: cleanRepo,
      harness: 'cursor',
      taskId: 'pb203-seal',
    });
    await prepareStrictLaunch(sealAdmitted, cleanRepo);
    const sealLaunch = cursorDriver.prepare({
      role: 'worker',
      ref: 'pb203-seal',
      cwd: cleanRepo,
      root: wsDir,
      settingsPath: path.join(base, 'seal-cur.settings.json'),
      mcp: cleanSvc.mcp,
      prompt: 'seal test',
      model: 'auto',
      guardCommand: 'node guard.js',
      env: process.env,
      sharedCheckout: true,
    });
    await assert.rejects(
      () => prepareStrictCheckoutWrite(sealAdmitted, sealLaunch),
      /managed path|symbolic link|collision/i,
    );
    assert.equal(existsSync(path.join(cleanRepo, '.cursor', 'mcp.json')), false);
    assert.equal(lstatSync(managedSeal).isSymbolicLink(), true);
    unlinkSync(managedSeal);
    rmSync(path.join(wsDir, '.cursor'), { recursive: true, force: true });

    // 6. Absent managedPath resolved via nearest existing ancestor + remainder colliding with planned output refuses.
    const absentManaged = path.join(cleanRepo, '.cursor', 'mcp.json');
    const absentHost = makeStrictContextHost({
      wsDir,
      harness: 'cursor',
      checkout: cleanRepo,
      managedPaths: [absentManaged],
    });
    const absentAdmitted = await admitStrict({
      host: absentHost,
      role: 'worker',
      cwd: cleanRepo,
      harness: 'cursor',
      taskId: 'pb203-absent',
    });
    await prepareStrictLaunch(absentAdmitted, cleanRepo);
    const absentLaunch = makeCursorLaunch(cleanRepo);
    await assert.rejects(() => prepareStrictCheckoutWrite(absentAdmitted, absentLaunch), /managed path|overlap/i);
    assert.equal(existsSync(path.join(cleanRepo, '.cursor', 'cli.json')), false);

    // 7. File-vs-directory intersection and pre-existing unowned user file refuse with 0 writes.
    const existingMcp = put(path.join(cleanRepo, '.cursor', 'mcp.json'), '{"user":true}\n');
    chmodSync(existingMcp, 0o640);
    const userHost = makeStrictContextHost({
      wsDir,
      harness: 'cursor',
      checkout: cleanRepo,
      managedPaths: [],
    });
    const userAdmitted = await admitStrict({
      host: userHost,
      role: 'worker',
      cwd: cleanRepo,
      harness: 'cursor',
      taskId: 'pb203-user',
    });
    await prepareStrictLaunch(userAdmitted, cleanRepo);
    const userLaunch = makeCursorLaunch(cleanRepo);
    await assert.rejects(() => prepareStrictCheckoutWrite(userAdmitted, userLaunch), /unowned|pre-existing|exists/i);
    assert.equal(readFileSync(existingMcp, 'utf8'), '{"user":true}\n');
    assert.equal(statSync(existingMcp).mode & 0o777, 0o640);
    assert.equal(existsSync(path.join(cleanRepo, '.cursor', 'cli.json')), false);
    unlinkSync(existingMcp);

    const fileVsDir = put(path.join(cleanRepo, '.cursor', 'skills'), 'file-not-dir\n');
    await assert.rejects(() => prepareStrictCheckoutWrite(userAdmitted, userLaunch), /directory|intersection|file/i);
    assert.equal(readFileSync(fileVsDir, 'utf8'), 'file-not-dir\n');
    unlinkSync(fileVsDir);
    rmSync(path.join(cleanRepo, '.cursor'), { recursive: true, force: true });

    // 8. Alias swap between prepareStrictCheckoutWrite and writeLaunchFiles refuses with 0 writes into target.
    const swapAdmitted = await admitStrict({
      host: userHost,
      role: 'worker',
      cwd: cleanRepo,
      harness: 'cursor',
      taskId: 'pb203-swap',
    });
    await prepareStrictLaunch(swapAdmitted, cleanRepo);
    const swapLaunch = makeCursorLaunch(cleanRepo);
    const swapCtx = await prepareStrictCheckoutWrite(swapAdmitted, swapLaunch);
    const swappedOut = path.join(base, 'swapped-cursor-target');
    mkdirSync(swappedOut, { recursive: true });
    symlinkSync(swappedOut, path.join(cleanRepo, '.cursor'));
    assert.throws(
      () => writeLaunchFiles(swapLaunch.files, [], undefined, swapCtx ?? undefined),
      /symbolic link|symlink/i,
    );
    assert.deepEqual(readdirSync(swappedOut), []);
    unlinkSync(path.join(cleanRepo, '.cursor'));
  } finally {
    if (priorOwner === undefined) delete process.env.PROMPTOBUS_CODEX_OWNER_HOME;
    else process.env.PROMPTOBUS_CODEX_OWNER_HOME = priorOwner;
  }
});

test('strict launch keeps Codex and Cursor reviewer isolated outside checkout', async () => {
  const base = path.join(sandbox, 'pb203-reviewer');
  const wsDir = path.join(base, 'ws');
  const mainRepo = path.join(wsDir, 'repo');
  const skillSrc = path.join(base, 'skills', 'rev-skill');
  put(path.join(skillSrc, 'SKILL.md'), '# REVIEW SKILL\n');
  put(path.join(mainRepo, 'README.md'), '# repo\n');
  gitRun(mainRepo, 'init', '-b', 'main');
  gitRun(mainRepo, 'add', '.');
  gitRun(mainRepo, 'commit', '-m', 'init');
  const statusBefore = gitRun(mainRepo, 'status', '--porcelain', '--untracked-files=all');
  const ownerAuth = path.join(base, 'owner-codex-home');
  put(path.join(ownerAuth, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"k"}\n');
  const priorOwner = process.env.PROMPTOBUS_CODEX_OWNER_HOME;
  process.env.PROMPTOBUS_CODEX_OWNER_HOME = ownerAuth;
  const createdHomes = [];

  try {
    const selectedSkill = { name: 'rev-skill', root: skillSrc, reason: 'review', entryFile: 'SKILL.md' };
    for (const [harnessName, driver] of [
      ['codex', codexDriver],
      ['cursor', cursorDriver],
    ]) {
      const revSettings = path.join(base, `rev-${harnessName}.settings.json`);
      const revHost = makeStrictContextHost({
        wsDir,
        harness: harnessName,
        checkout: mainRepo,
        managedPaths: [],
        blockedOptional: [{ resource: `opt-${harnessName}`, code: 'unprepared', detail: 'not ready' }],
      });
      const admitted = await admitStrict({
        host: revHost,
        role: 'reviewer',
        cwd: mainRepo,
        harness: harnessName,
        taskId: `pb203-rev-${harnessName}`,
      });
      const out = await capture(() => prepareStrictLaunch(admitted, mainRepo));
      assert.match(out, new RegExp(`skipped optional resource opt-${harnessName} \\(unprepared\\): not ready`));
      const svc = fakeMcpConfig(path.join(base, `svc-rev-${harnessName}`));
      const launch = driver.prepare({
        role: 'reviewer',
        ref: `pb203-rev-${harnessName}`,
        task: `pb203-rev-${harnessName}`,
        address: 'reviewer:repo',
        cwd: mainRepo,
        root: wsDir,
        settingsPath: revSettings,
        mcp: svc.mcp,
        prompt: 'review work',
        model: harnessName === 'codex' ? 'gpt-5.4' : 'auto',
        guardCommand: 'node guard.js',
        selectedContext: {
          task: { id: `pb203-rev-${harnessName}`, role: 'reviewer', scope: 'test', base: 'main', purpose: 'technical' },
          rules: [],
          skills: [selectedSkill],
          resources: [],
          diagnostics: [],
        },
        env: process.env,
        sharedCheckout: true,
      });
      const writeCtx = await prepareStrictCheckoutWrite(admitted, launch);
      writeLaunchFiles(launch.files, [], undefined, writeCtx ?? undefined);
      if (harnessName === 'codex') {
        createdHomes.push(launch.codexHome);
        makeParticipantHome({ dir: launch.codexHome, config: '', env: process.env, ownerHome: ownerAuth });
        installPrivateHomeLayer(launch, launch.codexHome);
        const hooksFile = writeRedirectedHooks(launch, mainRepo, launch.codexHome);
        assert.ok(hooksFile && statSync(hooksFile).isFile());
      }
      assert.equal(existsSync(path.join(mainRepo, '.codex')), false);
      assert.equal(existsSync(path.join(mainRepo, '.cursor')), false);
      assert.equal(gitRun(mainRepo, 'status', '--porcelain', '--untracked-files=all'), statusBefore);
    }
  } finally {
    for (const h of createdHomes) rmSync(h, { recursive: true, force: true });
    if (priorOwner === undefined) delete process.env.PROMPTOBUS_CODEX_OWNER_HOME;
    else process.env.PROMPTOBUS_CODEX_OWNER_HOME = priorOwner;
  }
});
