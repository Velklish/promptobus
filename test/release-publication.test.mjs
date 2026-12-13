import './home.mjs';
import {
  requireQualifiedLinuxJob,
  requireQualifiedRun,
  requireRuntimeIdentity,
  requireTestLog,
} from '../scripts/release.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run, wouldResolve } from '../lib/exec.js';
import { makeSandbox, stubCommand } from './sandbox.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const remote = 'https://github.com/Velklish/promptobus.git';
const read = (file) => readFileSync(file, 'utf8');
const passed = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
const refused = (r, message) => {
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, message);
};

let prepared;
function fixture({ viaNpm = false } = {}) {
  const owner = makeSandbox('promptobus-release-fixture-publication-');
  const root = path.join(owner, 'source');
  const bare = path.join(owner, 'public.git');
  const file = path.join(owner, 'receipts/candidate.json');
  const put = (name, text) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  if (prepared) {
    const sourceBins = path.join(prepared, 'source/node_modules');
    cpSync(prepared, owner, { recursive: true, filter: (source) => source !== sourceBins });
    for (const name of ['npx', 'gh']) {
      stubCommand(path.join(root, 'node_modules/.bin'), name, read(path.join(sourceBins, '.bin', name + '.stub.mjs')));
    }
  }
  const config = path.join(owner, 'gitconfig');
  writeFileSync(config, `[url "file://${bare}"]\n\tinsteadOf = ${remote}\n`);
  const exec = (argv, cwd = root, env = {}) =>
    run(argv[0], argv.slice(1), {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_SYSTEM: path.join(owner, 'no-system'),
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        ...env,
      },
    });
  const git = (...args) => {
    const r = exec(['git', ...args]);
    passed(r);
    return r.stdout.trim();
  };
  const fixturePath = path.join(root, 'node_modules/.bin') + path.delimiter + process.env.PATH;
  const command = (args) => {
    const options = [...args, '--receipt', file];
    return viaNpm
      ? exec(['npm', 'run', 'release', '--', ...options])
      : exec(['node', 'scripts/release.mjs', ...options], root, { PATH: fixturePath });
  };
  const state = (value = {}) => put('.fixture/ci.json', JSON.stringify(value));
  if (!prepared) {
    prepare({ root, bare, put, git, command, state });
    prepared = owner;
    return fixture({ viaNpm });
  }
  const head = git('rev-parse', 'HEAD');
  const receipt = () => JSON.parse(read(file));
  const save = (value) => writeFileSync(file, JSON.stringify(value));
  const refs = () => git('ls-remote', remote, 'refs/tags/v1.1.0', 'refs/tags/v1.1.0^{}');
  const publish = () => command(['publish', '--run', '123']);
  const smoke = () => command(['smoke']);
  const calls = () =>
    existsSync(path.join(root, '.fixture/calls'))
      ? read(path.join(root, '.fixture/calls')).trim().split('\n').map(JSON.parse)
      : [];
  return { root, bare, file, head, put, exec, git, state, receipt, save, refs, publish, smoke, command, calls };
}

function prepare({ root, bare, put, git, command, state }) {
  put(
    'package.json',
    JSON.stringify(
      {
        name: 'promptobus',
        type: 'module',
        version: '1.0.0',
        scripts: {
          release: 'node scripts/release.mjs',
          prepare: 'node build.cjs',
          build: 'node build.cjs',
          test: 'node build.cjs',
          audit: 'node build.cjs',
          pins: 'node build.cjs',
          'codex-schema': 'node build.cjs',
          lint: 'node build.cjs',
        },
        bin: { promptobus: 'bin/promptobus.js' },
        files: ['bin', 'build.cjs'],
      },
      null,
      2,
    ) + '\n',
  );
  put(
    'package-lock.json',
    JSON.stringify({ version: '1.0.0', lockfileVersion: 3, packages: { '': { version: '1.0.0' } } }, null, 2) + '\n',
  );
  put(
    'backslop.json',
    JSON.stringify({
      gates: [
        'npm test',
        'npx --no-install backslop lint',
        'npm run audit',
        'npm run pins',
        'npm run codex-schema',
        'npm run lint',
      ],
    }),
  );
  put('CHANGELOG.md', '## [Unreleased]\n\n- New behavior.\n\n## [1.0.0] — 2026-01-01\n');
  put('docs/reference/01-overview.md', 'Version in `package.json` is `1.0.0`.\n');
  for (const name of ['README.md', 'docs/guides/install.md', 'skills/orchestrate/SKILL.md']) {
    put(name, 'npm install github:Velklish/promptobus#v1.0.0\n');
  }
  put('.gitignore', '.fixture/\nnode_modules/\n');
  put('build.cjs', `console.log('↷ SKIP fixture optional body — deliberate fixture');\n`);
  put(
    'bin/promptobus.js',
    `import { readFileSync } from 'node:fs';\nif (process.argv[2] === '--help') console.log('Usage: promptobus <command>');\nelse console.log('promptobus '+JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version);\n`,
  );
  for (const name of ['scripts/release.mjs', 'lib/exec.js']) put(name, read(path.join(repo, name)));
  put('scripts/integration-preflight.mjs', `console.log(JSON.stringify({ status: 'passed' }));\n`);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'fixture base');
  mkdirSync(path.join(root, '.fixture'));
  stubCommand(path.join(root, 'node_modules/.bin'), 'npx', `console.log('fixture lint');`);
  stubCommand(
    path.join(root, 'node_modules/.bin'),
    'gh',
    `
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync('.fixture/calls', JSON.stringify(args)+'\\n');
const state = JSON.parse(readFileSync('.fixture/ci.json','utf8'));
const head = readFileSync('.fixture/head','utf8');
const workflow = {id:7,path:'.github/workflows/ci.yml',state:'active',...state.workflow};
const ci = { id:123,workflow_id:7,path:'.github/workflows/ci.yml',name:'ci',
  repository:{full_name:'Velklish/promptobus'},head_repository:{full_name:'Velklish/promptobus'},
  event:'push',head_branch:'main',head_sha:head,status:'completed',conclusion:'success',run_attempt:1,
  html_url:'https://github.com/Velklish/promptobus/actions/runs/123',...state.run };
const steps = ['Install and check tmux','Install dependencies','Install ast-grep','Build','Install BB integration dependencies','Check source quality','Test',
  'Publicity audit','Pin gate','backslop init','backslop lint']
  .map(name=>({name,status:'completed',conclusion:name===state.badStep ? state.stepConclusion : 'success'}));
const job = {id:456,name:'Node 26 / ubuntu-latest',head_sha:head,run_id:123,status:'completed',conclusion:'success',
  labels:['ubuntu-latest'],steps};
const rawLog = () => {
  if(state.changeSource) writeFileSync('README.md',readFileSync('README.md','utf8')+'dirty\\n');
  if(state.changeAttempt) writeFileSync('.fixture/ci.json',JSON.stringify({run:{run_attempt:2}}));
  let lines = state.otherStepLogs ? ['##[group]Run npm run build','build passed','Cleaning up orphan processes']
    : ['##[group]Run npm test','##[endgroup]','↷ SKIP optional integration — deliberate fixture',
      'installed check notRun: fixture','280/280 test files passed','Cleaning up orphan processes'];
   if(state.footerInAudit) lines.splice(4,0,'##[group]Run npm run audit');
   if(state.duplicateTestGroup) lines.splice(5,0,'##[group]Run npm test','##[endgroup]',
     '##[group]Run npm run audit');
   if(state.partialDownload) lines=lines.slice(0,3);
  if(state.longLog) lines.splice(2,0,'x'.repeat(80_000));
  return state.emptyLogs ? '' : lines.map(line=>'2026-11-13T00:00:00.0000000Z '+line).join('\\n')+'\\n';
};
if(args[0]==='api') {
  assert.equal(args[1],'--hostname'); assert.equal(args[2],'github.com');
  const endpoint=args.at(-1);
  if(state.apiFailure) {console.error('fixture API unavailable');process.exit(8);}
  if(endpoint==='repos/Velklish/promptobus/actions/workflows/ci.yml') console.log(JSON.stringify(workflow));
  else if(endpoint==='repos/Velklish/promptobus/actions/runs/123') console.log(JSON.stringify(ci));
  else if(endpoint==='repos/Velklish/promptobus/actions/jobs/456/logs') {
    assert.equal(args.length,4);
    process.stdout.write(rawLog());
    if(state.signalDownload) process.kill(process.pid,'SIGTERM');
    if(state.downloadFailure||state.partialDownload) { console.error('fixture interrupted raw download');process.exit(8); }
  }
  else {
    assert.deepEqual(args.slice(3,5),['--paginate','--slurp']);
    assert.equal(endpoint,'repos/Velklish/promptobus/actions/runs/123/attempts/1/jobs?per_page=100');
    console.log(JSON.stringify([{jobs:state.missingJob?[]:[job]}]));
  }
} else if(args[0]==='run') {
  assert.equal(args[1],'list');
} else {
  assert.fail('Unexpected gh command: '+JSON.stringify(args));
}
`,
  );
  passed(command(['prepare', '1.1.0', '--date', '2026-11-13']));
  put('.fixture/head', git('rev-parse', 'HEAD'));
  state();
  passed(command(['verify']));
  git('clone', '--bare', '-q', root, bare);
}

test('prepared release copies keep independent refs, worktrees and receipts', () => {
  const first = fixture();
  first.git('tag', 'fixture-local');
  first.git('--git-dir', first.bare, 'tag', 'fixture-remote');
  first.put('README.md', 'changed fixture source');
  first.save({ modified: true });

  const second = fixture();
  assert.equal(second.git('tag', '--list'), '');
  assert.equal(second.git('--git-dir', second.bare, 'tag', '--list'), '');
  assert.equal(second.git('status', '--porcelain'), '');
  assert.equal(second.receipt().source.commit, second.head);
  assert.ok(second.receipt().steps.every((step) => step.status === 'passed'));
});

test('publication refuses if the suite has no passing preflight evidence', () => {
  const f = fixture();
  const receipt = f.receipt();
  delete receipt.steps[1].attempts[0].preflight;
  f.save(receipt);
  refused(f.publish(), /Complete integration preflight/);
  assert.equal(f.calls().length, 0);
});

test('completed receipt requires full runtime identity before any GitHub call', () => {
  const f = fixture();
  const original = f.receipt();
  const contexts = [
    undefined,
    null,
    false,
    0,
    'captured',
    [],
    {},
    { ...original.context, tools: null },
    { ...original.context, nodeSha256: 'invalid' },
    { ...original.context, tools: { npm: null } },
    { ...original.context, dependenciesSha256: undefined },
    { ...original.context, tmpdir: 42 },
  ];
  for (const key of Object.keys(original.context)) {
    const incomplete = structuredClone(original.context);
    delete incomplete[key];
    contexts.push(incomplete);
  }
  const brokenTool = structuredClone(original.context);
  brokenTool.tools.npm = { path: '', sha256: original.context.tools.npm.sha256 };
  contexts.push(brokenTool);
  for (const key of ['npm', 'npx', 'git', 'codex']) {
    const incomplete = structuredClone(original.context);
    delete incomplete.tools[key];
    contexts.push(incomplete);
  }
  for (const context of contexts) assert.throws(() => requireRuntimeIdentity(context), /runtime identity/);
  requireRuntimeIdentity(original.context);
  f.save({ ...original, context: brokenTool });
  refused(f.publish(), /runtime identity/);
  assert.equal(f.calls().length, 0);
  assert.equal(f.refs(), '');
  assert.equal(f.git('tag', '--list'), '');
});

test('raw Test proof requires a nonzero matching footer in the Test step before cleanup', () => {
  const group = '##[group]Run npm test',
    footer = '280/280 test files passed',
    cleanup = 'Cleaning up orphan processes';
  const audit = '##[group]Run npm run audit';
  const log = (lines) => lines.map((line) => `2026-11-13T00:00:00.0000000Z ${line}`).join('\r\n');
  requireTestLog(log([group, '##[endgroup]', `${footer}; 3 checks skipped in 3 files`, audit, cleanup]));
  for (const lines of [
    ['##[group]Run npm run build', 'build passed', cleanup],
    [footer, cleanup],
    [group, cleanup],
    [group, footer],
    [group, '279/280 test files passed', cleanup],
    [group, '0/0 test files passed', cleanup],
    [footer, group, cleanup],
    [group, cleanup, footer],
    [group, audit, footer, cleanup],
    [group, 'Post job cleanup.', footer, cleanup],
  ]) {
    assert.throws(() => requireTestLog(log(lines)), /Incomplete required Linux job log/, lines.join(' | '));
  }
  assert.throws(() => requireTestLog(log([group, footer, group, audit, cleanup])), /Ambiguous required Linux job log/);
});

test('raw required job logs refuse missing Test proof or incomplete download before publication', () => {
  const f = fixture();
  for (const state of [
    { otherStepLogs: true },
    { footerInAudit: true },
    { duplicateTestGroup: true },
    { downloadFailure: true },
    { partialDownload: true },
    { signalDownload: true },
  ]) {
    const directory = path.dirname(f.file);
    const previous = new Set(readdirSync(directory));
    f.state(state);
    refused(f.publish(), /(?:Incomplete|Ambiguous) required Linux job log|Linux job log download failed/);
    assert.equal(f.refs(), '');
    assert.equal(f.git('tag', '--list'), '');
    const evidence = readdirSync(directory).find((name) => !previous.has(name) && name.endsWith('.json'));
    assert.ok(evidence);
    const download = JSON.parse(read(path.join(directory, evidence))).download;
    const body = readFileSync(path.join(directory, evidence.replace(/\.json$/, '.log')));
    assert.equal(download.bytes, body.length);
    assert.equal(download.sha256, createHash('sha256').update(body).digest('hex'));
    if (state.downloadFailure || state.partialDownload) assert.equal(download.exitCode, 8);
    if (state.signalDownload) assert.equal(download.signal, 'SIGTERM');
  }
});

test('raw required job logs preserve diagnostics after an over-64KiB line', () => {
  const f = fixture();
  f.state({ longLog: true });
  passed(f.publish());
  const proof = f.receipt().qualification;
  assert.equal(proof.skips.length, 1);
  assert.equal(proof.notRun.length, 1);
  assert.ok(read(proof.log).includes('x'.repeat(80_000)));
  assert.equal(proof.jobId, 456);
  assert.equal(proof.bytes, readFileSync(proof.log).length);
  assert.equal(proof.sha256, createHash('sha256').update(readFileSync(proof.log)).digest('hex'));
  assert.ok(f.calls().some((args) => args.at(-1) === 'repos/Velklish/promptobus/actions/jobs/456/logs'));
  assert.ok(f.calls().every((args) => args[0] === 'api'));
});

test('release guide distinguishes preparation from publication side effects', () => {
  const intro = read(path.join(repo, 'docs/guides/releasing.md')).split('\n\n')[1];
  assert.match(intro, /\`prepare\` and \`verify\` never push or create, move or delete a tag/);
  assert.match(intro, /\`publish\` creates an annotated tag and pushes/);
  assert.doesNotMatch(intro, /The contributor command never pushes/);
});

test('CI run and Linux job matrices reject invalid publication proof', () => {
  const commit = '1'.repeat(40);
  const workflow = { id: 7, path: '.github/workflows/ci.yml', state: 'active' };
  const repository = { full_name: 'Velklish/promptobus' };
  const ci = {
    id: 123,
    workflow_id: 7,
    path: workflow.path,
    name: 'ci',
    repository,
    head_repository: repository,
    event: 'push',
    head_branch: 'main',
    head_sha: commit,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  };
  const run = (patch = {}, workflowPatch = {}) =>
    requireQualifiedRun({ ...workflow, ...workflowPatch }, { ...ci, ...patch }, '123', commit);
  run();
  for (const [status, conclusion] of [
    ['queued', null],
    ['in_progress', null],
    ['waiting', null],
    ...['failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'skipped', 'stale', null].map((c) => [
      'completed',
      c,
    ]),
  ]) {
    assert.throws(
      () => run({ status, conclusion }),
      /Linux CI must be completed with success/,
      `${status}/${conclusion}`,
    );
  }
  for (const patch of [
    { head_sha: '0'.repeat(40) },
    { repository: { full_name: 'foreign/repo' } },
    { head_repository: { full_name: 'foreign/repo' } },
    { head_branch: 'old-candidate' },
    { event: 'pull_request' },
    { workflow_id: 8 },
    { path: '.github/workflows/old.yml' },
    { name: 'other' },
    { id: 124 },
  ]) {
    assert.throws(
      () => run(patch),
      /Linux CI repository\/workflow\/main candidate SHA mismatch/,
      JSON.stringify(patch),
    );
  }
  assert.throws(
    () => run({}, { state: 'disabled_manually' }),
    /Linux CI repository\/workflow\/main candidate SHA mismatch/,
  );
  const steps = [
    'Install and check tmux',
    'Install dependencies',
    'Install ast-grep',
    'Build',
    'Install BB integration dependencies',
    'Check source quality',
    'Test',
    'Publicity audit',
    'Pin gate',
    'backslop init',
    'backslop lint',
  ].map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  const job = {
    id: 456,
    name: 'Node 26 / ubuntu-latest',
    head_sha: commit,
    run_id: 123,
    status: 'completed',
    conclusion: 'success',
    labels: ['ubuntu-latest'],
    steps,
  };
  const jobs = (value) => requireQualifiedLinuxJob(value, ci.id, commit);
  jobs([job]);
  assert.throws(() => jobs([]), /Missing successful required Linux job/);
  for (const patch of [
    { name: 'Node 26 / macos-latest' },
    { labels: ['macos-latest'] },
    { head_sha: '0'.repeat(40) },
    { run_id: 999 },
    { status: 'in_progress' },
    { conclusion: 'failure' },
  ]) {
    assert.throws(() => jobs([{ ...job, ...patch }]), /Missing successful required Linux job/, JSON.stringify(patch));
  }
  for (const { name } of steps) {
    assert.throws(() => jobs([{ ...job, steps: steps.filter((step) => step.name !== name) }]), {
      message: `Missing successful required Linux step: ${name}`,
    });
  }
  for (const conclusion of ['skipped', 'failure', 'cancelled', null]) {
    assert.throws(
      () => jobs([{ ...job, steps: steps.map((step) => (step.name === 'Test' ? { ...step, conclusion } : step)) }]),
      /Missing successful required Linux step: Test/,
      String(conclusion),
    );
  }
});

test('publish refuses invalid CI proof before creating local or public tags', () => {
  const f = fixture();
  refused(f.command(['publish']), /Use --run/);
  assert.equal(f.calls().length, 0);
  for (const [state, message] of [
    [{ run: { status: 'queued' } }, /Linux CI must be completed with success/],
    [{ run: { head_sha: '0'.repeat(40) } }, /candidate SHA mismatch/],
    [{ missingJob: true }, /Missing successful required Linux job/],
    [{ badStep: 'Test', stepConclusion: 'skipped' }, /Missing successful required Linux step: Test/],
    [{ apiFailure: true }, /fixture API unavailable/],
  ]) {
    f.state(state);
    refused(f.publish(), message);
    assert.equal(f.refs(), '');
    assert.equal(f.git('tag', '--list'), '');
  }
});

test('local success is required, and source, public main or CI attempt changes refuse before push', () => {
  const f = fixture();
  const saved = read(f.file);
  const receipt = f.receipt();
  receipt.steps[1].status = 'running';
  f.save(receipt);
  refused(f.publish(), /Complete local candidate verification/);
  assert.equal(f.calls().length, 0);
  writeFileSync(f.file, saved);
  f.state({ changeSource: true });
  refused(f.publish(), /clean committed tree/);
  assert.equal(f.refs(), '');
  f.git('restore', 'README.md');
  f.state({ changeAttempt: true });
  refused(f.publish(), /Linux CI changed during qualification/);
  assert.equal(f.refs(), '');
  f.state({ emptyLogs: true });
  refused(f.publish(), /Linux CI logs are required/);
  assert.equal(f.refs(), '');
  f.state();
  f.git('--git-dir', f.bare, 'update-ref', 'refs/heads/main', f.git('rev-parse', 'HEAD^'));
  refused(f.publish(), /Public main must still name the qualified candidate/);
  assert.equal(f.refs(), '');
  f.put('README.md', 'changed source\n');
  f.git('add', 'README.md');
  f.git('commit', '-qm', 'changed after qualification');
  refused(f.publish(), /Candidate source mismatch/);
  assert.equal(f.refs(), '');
});

test('successful exact-SHA proof publishes an annotated immutable tag, keeps skips, and installs actual public ref locally', () => {
  const f = fixture({ viaNpm: true });
  passed(f.publish());
  const published = f.refs();
  const receipt = f.receipt();
  assert.equal(receipt.publication.status, 'published');
  assert.equal(receipt.qualification.sha, f.head);
  assert.equal(receipt.qualification.skips.length, 1);
  assert.equal(receipt.qualification.notRun.length, 1);
  assert.match(read(receipt.qualification.log), /SKIP optional integration/);
  assert.equal(JSON.parse(read(receipt.qualification.evidence)).jobs[0].conclusion, 'success');
  assert.equal(f.git('cat-file', '-t', 'v1.1.0'), 'tag');
  assert.equal(f.git('rev-parse', 'v1.1.0^{commit}'), f.head);
  const npm = wouldResolve('npm', process.env, repo);
  const git = wouldResolve('git', process.env, repo);
  stubCommand(
    path.join(f.root, 'node_modules/.bin'),
    'git',
    `
import { spawnSync } from 'node:child_process';
const args=process.argv.slice(2).filter(arg=>arg!=='--recurse-submodules');
const r=spawnSync(${JSON.stringify(git)},args,{stdio:'inherit'});
process.exit(r.status??1);
`,
  );
  stubCommand(
    path.join(f.root, 'node_modules/.bin'),
    'npm',
    `
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const args=process.argv.slice(2);
assert.deepEqual(args.slice(0,1),['install']);
assert.equal(args.at(-1),'git+https://github.com/Velklish/promptobus.git#v1.1.0');
const prefix=args[args.indexOf('--prefix')+1];
args[args.length-1]=${JSON.stringify(`promptobus@git+file://${f.bare}#v1.1.0`)};
const r=spawnSync(${JSON.stringify(npm)},args,{stdio:'inherit'});
if(r.status!==0) process.exit(r.status??1);
const file=path.join(prefix,'package-lock.json');
const lock=JSON.parse(readFileSync(file,'utf8'));
const installed=lock.packages['node_modules/promptobus'];
assert.ok(installed, JSON.stringify(lock));
assert.equal(installed.resolved,${JSON.stringify(`git+file://${f.bare}#${f.head}`)});
installed.resolved=installed.resolved.replace(${JSON.stringify(`git+file://${f.bare}`)},'git+ssh://git@github.com/Velklish/promptobus.git');
writeFileSync(file,JSON.stringify(lock));
`,
  );
  // npm installs the real local Git tag; only its transport identity is simulated.
  const installed = f.exec(['node', 'scripts/release.mjs', 'smoke', '--receipt', f.file], f.root, {
    PATH: path.join(f.root, 'node_modules/.bin') + path.delimiter + process.env.PATH,
  });
  assert.equal(
    installed.status,
    0,
    `${installed.stdout}\n${installed.stderr}\n${read(f.receipt().publication.smoke.at(-1).stderr)}`,
  );
  const attempt = f.receipt().publication.smoke.at(-1);
  assert.equal(attempt.status, 'passed');
  assert.equal(attempt.version, '1.1.0');
  assert.equal(attempt.resolved, `git+ssh://git@github.com/Velklish/promptobus.git#${f.head}`);
  assert.equal(attempt.cliVersion, 'promptobus 1.1.0');
  assert.equal(f.refs(), published);
  rmSync(path.join(f.root, 'node_modules/.bin/npm'));
  rmSync(path.join(f.root, 'node_modules/.bin/git'));
  const resumed = f.publish();
  passed(resumed);
  assert.match(resumed.stdout, /installation smoke passed/);
  assert.equal(f.receipt().publication.smoke.length, 1);
  assert.equal(f.refs(), published);
  assert.ok(f.calls().every((args) => args[0] === 'api'));
});

test('interrupted tag push resumes without replacing local/remote objects or re-running verification', () => {
  const f = fixture();
  const hook = path.join(f.bare, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  refused(f.publish(), /pre-receive hook declined/);
  assert.equal(f.refs(), '');
  const object = f.git('rev-parse', 'v1.1.0');
  const receipt = f.receipt();
  assert.equal(receipt.publication.status, 'publishing');
  assert.equal(receipt.publication.object, object);
  rmSync(hook);
  const parent = f.git('rev-parse', 'HEAD^');
  f.git('--git-dir', f.bare, 'update-ref', 'refs/heads/main', parent);
  refused(f.publish(), /Public main must still name the qualified candidate/);
  assert.equal(f.refs(), '');
  f.git('--git-dir', f.bare, 'update-ref', 'refs/heads/main', f.head);
  passed(f.publish());
  assert.equal(f.git('rev-parse', 'v1.1.0'), object);
  const published = f.refs();
  const interrupted = f.receipt();
  interrupted.publication.status = 'publishing';
  f.save(interrupted);
  f.git('tag', '-d', 'v1.1.0');
  f.put('README.md', 'main advanced after publication\n');
  f.git('commit', '-qam', 'follow-up on main');
  f.git('push', f.bare, 'HEAD:refs/heads/main');
  f.git('switch', '--detach', f.head);
  f.save({ ...interrupted, publication: { status: 'notRun' } });
  refused(f.publish(), /Public main must still name the qualified candidate/);
  assert.equal(f.git('tag', '--list'), '');
  f.save(interrupted);
  const git = wouldResolve('git', process.env, repo);
  stubCommand(
    path.join(f.root, 'node_modules/.bin'),
    'git',
    `
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync('.fixture/recovery-git-calls', JSON.stringify(args) + '\\n');
const r = spawnSync(${JSON.stringify(git)}, args, {stdio:'inherit'});
process.exit(r.status ?? 1);
`,
  );
  passed(f.publish());
  const calls = read(path.join(f.root, '.fixture/recovery-git-calls'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.filter((args) => args.includes('fetch')).length, 1);
  assert.deepEqual(
    calls.filter((args) => args.includes('push')),
    [],
    'recovery must not invoke git push',
  );
  assert.equal(f.git('rev-parse', 'v1.1.0'), object);
  assert.equal(f.refs(), published);
  assert.deepEqual(
    f.receipt().steps.map((s) => s.attempts.length),
    receipt.steps.map((s) => s.attempts.length),
  );
});

test('conflicting tag targets, lightweight tags and changed annotated objects are never replaced', () => {
  const f = fixture();
  f.git('tag', 'v1.1.0');
  refused(f.publish(), /unchanged annotated candidate tag/);
  assert.equal(f.refs(), '');
  f.git('tag', '-d', 'v1.1.0');
  passed(f.publish());
  const published = f.refs();
  f.git('tag', '-f', '-a', 'v1.1.0', '-m', 'different annotation');
  refused(f.publish(), /unchanged annotated candidate tag/);
  assert.equal(f.refs(), published);
  passed(
    f.exec(['git', 'tag', '-f', '-a', 'v1.1.0', '-m', 'promptobus 1.1.0'], f.root, {
      GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z',
    }),
  );
  const altered = f.git('rev-parse', 'v1.1.0');
  f.git('push', '--force', f.bare, 'refs/tags/v1.1.0:refs/tags/v1.1.0');
  refused(f.publish(), /receipt object mismatch/);
  assert.equal(f.refs().split('\n')[0].split('\t')[0], altered);
  f.git('--git-dir', f.bare, 'update-ref', 'refs/tags/v1.1.0', f.git('rev-parse', 'HEAD^'));
  const conflict = f.refs();
  refused(f.publish(), /immutable/);
  assert.equal(f.refs(), conflict);
});

test('failed public installation or installed version/ref/CLI checks retain immutable public tag and failure evidence', () => {
  const f = fixture();
  passed(f.publish());
  const published = f.refs();
  const hook = path.join(f.root, 'node_modules/.bin/npm');
  // Invoke Node directly so only the installation subprocess uses the npm fixture.
  for (const mode of ['install-failure', 'version', 'ref', 'repository', 'cli', 'version-only']) {
    stubCommand(
      path.dirname(hook),
      'npm',
      `
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args=process.argv.slice(2);
if(${JSON.stringify(mode)}==='install-failure') { console.error('fixture installation failed'); process.exit(9); }
const prefix=args[args.indexOf('--prefix')+1];
mkdirSync(path.join(prefix,'node_modules/promptobus/bin'),{recursive:true});
writeFileSync(path.join(prefix,'node_modules/promptobus/package.json'),JSON.stringify({version:${JSON.stringify(mode === 'version' ? '0.0.0' : '1.1.0')}}));
writeFileSync(path.join(prefix,'package-lock.json'),JSON.stringify({packages:{'node_modules/promptobus':{resolved:${JSON.stringify(`git+${mode === 'repository' ? 'https://github.com/foreign/repo.git' : remote}#${mode === 'ref' ? '0'.repeat(40) : f.head}`)}}}}));
writeFileSync(path.join(prefix,'node_modules/promptobus/bin/promptobus.js'),${JSON.stringify(`console.log('promptobus ${mode === 'cli' ? '0.0.0' : '1.1.0'}');`)});
`,
    );
    refused(
      f.exec(['node', 'scripts/release.mjs', 'smoke', '--receipt', f.file], f.root, {
        PATH: path.dirname(hook) + path.delimiter + process.env.PATH,
      }),
      mode === 'version-only'
        ? /Installed CLI help failed/
        : /Public Git installation failed|version or resolved commit mismatch|CLI version mismatch/,
    );
    assert.equal(f.refs(), published);
    const attempt = f.receipt().publication.smoke.at(-1);
    assert.equal(attempt.status, 'failed');
    assert.ok(existsSync(attempt.stdout) && existsSync(attempt.stderr));
    if (mode === 'install-failure') {
      assert.equal(attempt.exitCode, 9);
      assert.match(read(attempt.stderr), /fixture installation failed/);
    }
  }
  assert.equal(f.receipt().publication.smoke.length, 6);
});

test('release guide and workflow retain main/PR coverage and qualify once before immutable publication', () => {
  const workflow = read(path.join(repo, '.github/workflows/ci.yml'));
  assert.match(workflow, /push:\s*\n\s*branches: \[main\]/);
  assert.match(workflow, /\n  pull_request:/);
  assert.doesNotMatch(workflow, /\btags:|workflow_dispatch:|gh run list|if:.*success/);
  assert.match(workflow, /^ +pool: \[[1-9]\d?\]$/m, 'one pool width for the single required Linux job');
  const testStep = workflow.split('      - name: Test\n')[1]?.split('\n\n')[0];
  assert.deepEqual(testStep?.split('\n'), [
    '        env:',
    '          TMPDIR: ${{ runner.temp }}',
    '          PROMPTOBUS_TEST_POOL: ${{ matrix.pool }}',
    "          npm_config_ignore_scripts: 'true'",
    '        run: npm test',
  ]);
  assert.equal(workflow.match(/npm_config_ignore_scripts:/g)?.length, 1);
  assert.equal([...workflow.matchAll(/^\s+run: npm test$/gm)].length, 1);
  for (const command of [
    'npm run build',
    'npm run lint',
    'npm test',
    'npm run audit',
    'npm run pins',
    'npx --no-install backslop init --hooks claude',
    'npx --no-install backslop lint',
  ])
    assert.ok(workflow.includes(command));
  const guide = read(path.join(repo, 'docs/guides/releasing.md'));
  assert.match(guide, /The required steps are [^.\n]*Install BB integration dependencies, Check source quality, Test/);
  for (const text of [
    'git push origin HEAD:main',
    'npm run release -- publish --receipt',
    '--run',
    'npm run release -- smoke --receipt',
    'immutable',
    'interrupted',
    'skipped integration bodies',
    'one full Linux qualification',
    'Node 26 / ubuntu-latest',
    'before the next workflow step',
    'even if `main` has advanced',
  ])
    assert.ok(guide.includes(text), `guide missing ${text}`);
  const inventory = guide.split('### Post-tag CI inventory')[1];
  assert.match(inventory, /published_sha=.*\.publication\.commit/);
  assert.match(inventory, /^gh run list --repo \S+ --workflow ci\.yml --commit "\$published_sha" --json [^\n]+$/m);
  assert.doesNotMatch(inventory, /\bHEAD\b|--branch/);
  assert.doesNotMatch(guide, /push the release commit and tag together/);
});

test('post-tag inventory queries the published receipt SHA even from a different checkout', () => {
  const f = fixture();
  const guide = read(path.join(repo, 'docs/guides/releasing.md'));
  const recipe = guide.split('### Post-tag CI inventory')[1].match(/```bash\n([\s\S]*?)```/)[1];
  const args = ['sh', '-c', recipe.replace(/^receipt=.*$/m, 'receipt=$1'), 'inventory', f.file];
  const env = { PATH: path.join(f.root, 'node_modules/.bin') + path.delimiter + process.env.PATH };
  const receipt = f.receipt();
  assert.equal(f.exec(args, f.root, env).status, 1);
  assert.deepEqual(f.calls(), []);
  f.save({ ...receipt, publication: { status: 'published', commit: f.head } });
  f.git('switch', '--detach', 'HEAD^');
  assert.notEqual(f.git('rev-parse', 'HEAD'), f.head);
  passed(f.exec(args, f.root, env));
  assert.deepEqual(f.calls(), [
    [
      'run',
      'list',
      '--repo',
      'github.com/Velklish/promptobus',
      '--workflow',
      'ci.yml',
      '--commit',
      f.head,
      '--json',
      'databaseId,event,headBranch,headSha,status,conclusion,url',
    ],
  ]);
});
