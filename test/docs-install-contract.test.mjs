import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SHIPPED_REGISTRY } from '../dist/index.js';
import { mcpTools } from '../dist/mcp/tools.js';
import { launchHarnesses } from '../lib/strict-launch.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
function assertContains(passage, ...checks) {
  const text = passage.replace(/\s+/g, ' ');
  for (const check of checks) {
    if (typeof check === 'string') assert.ok(text.includes(check.replace(/\s+/g, ' ')), 'Missing literal: ' + check);
    else assert.ok(check.test(text), 'Missing contract: ' + check);
  }
}

const manifest = JSON.parse(read('package.json'));
const { version } = manifest;
const section = (doc, start, end) => {
  const from = doc.indexOf(start);
  if (from < 0) return '';
  const to = end ? doc.indexOf(end, from + start.length) : -1;
  if (end && to < 0) return '';
  return doc.slice(from, to < 0 ? undefined : to);
};
const lines = (doc) => doc.split('\n');
const starts = (doc, value) => lines(doc).find((entry) => entry.startsWith(value)) ?? '';
const installSection = section(read('docs/guides/install.md'), '## 1. Package', '## 2. Workspace file');

const install = read('docs/guides/install.md');
const english = read('README.md');
const englishInstall = section(english, '## Installation', '### 1. Declare the workspace');
const snippet = (heading, language) =>
  mcpSection
    .split(heading)[1]
    ?.split('\n### ')[0]
    ?.match(new RegExp(`\x60\x60\x60${language}\\n([\\s\\S]*?)\\n\x60\x60\x60`))?.[1] ?? '';
const release = `github:Velklish/promptobus#v${version}`;
const nodeFloor = manifest.engines.node.slice(2);
function installationFacts(doc) {
  const installs = [];
  for (const block of doc.matchAll(/^```(?:bash|sh)\n([\s\S]*?)^```/gm)) {
    const label = doc
      .slice(0, block.index)
      .trim()
      .split(/\n\s*\n/)
      .at(-1);
    const local = /\blocal(?:ly)?\b/i.test(label);
    const global = /\bglobal(?:ly)?\b/i.test(label);
    for (const command of block[1].split('\n')) {
      if (/^npm install /.test(command))
        installs.push([local === global ? 'ambiguous' : local ? 'local' : 'global', command]);
    }
  }
  const preflight = doc.split('```')[0].replace(/\s+/g, ' ');
  const instruction = preflight.split(/(?<=[.!?])\s+/).find((sentence) => sentence.includes('`node --version`')) ?? '';
  const before = instruction.match(/\bbefore\b([^;]*?)(?:,?\s+(?:run|check|verify|use)\b|$)/i)?.[1] ?? '';
  return {
    installs: installs.sort(),
    unpinned: /^npm install (?:-g )?promptobus$/m.test(doc),
    check: preflight.includes('`node --version`'),
    minimum: preflight
      .match(/(?:Node\.js (\d+) or newer|major version is at least (\d+))/i)
      ?.slice(1)
      .find(Boolean),
    before:
      !/\b(?:after|until|skip|never|not)\b/i.test(instruction) &&
      /\binstall/i.test(before) &&
      /configur/i.test(before) &&
      /migrat/i.test(before),
    registry: /not (?:published )?on the npm registry/i.test(doc),
  };
}
const expectedInstall = {
  installs: [
    ['global', 'npm install -g ' + release],
    ['local', 'npm install ' + release],
  ],
  unpinned: false,
  check: true,
  minimum: nodeFloor,
  before: true,
  registry: true,
};
test('installation uses the manifest runtime and release tag locally and globally', () => {
  for (const doc of [installSection, englishInstall]) assert.deepEqual(installationFacts(doc), expectedInstall);
});

test('installation facts tolerate a reordered instruction but require the global flag and runtime check', () => {
  const paraphrase = [
    `Run \`node --version\` before migrating state, changing configuration or installing Promptobus. Select Node.js ${nodeFloor} or newer.`,
    'The release is not on the npm registry.',
    ...expectedInstall.installs.map(([scope, command]) =>
      ['For a ' + scope + ' installation:', '', '```bash', command, '```'].join('\n'),
    ),
  ].join('\n\n');
  assert.deepEqual(installationFacts(paraphrase), expectedInstall);
  for (const doc of [installSection, englishInstall]) {
    const recipes = /^[^\n]+\n\s*```(?:bash|sh)\nnpm install [\s\S]*?\n```/gm;
    const blocks = doc.match(recipes).reverse();
    const reordered = doc.replace(recipes, () => blocks.shift());
    assert.notEqual(reordered, doc);
    assert.deepEqual(installationFacts(reordered), expectedInstall);
    const swap = doc.replace(/\b(local|global)\b/gi, (scope) => (scope.toLowerCase() === 'local' ? 'global' : 'local'));
    assert.notDeepEqual(installationFacts(swap), expectedInstall);
  }
  for (const broken of [
    paraphrase.replace('global installation', 'local installation'),
    paraphrase.replace('local installation', 'global installation'),
    paraphrase.replace(
      /Run .*?Promptobus[.]/,
      'Before installing, but after changing configuration and migrating state, run `node --version`.',
    ),
    paraphrase.replace('npm install -g ', 'npm install '),
    paraphrase.replace('`node --version`', '`node --help`'),
    paraphrase.replace(`Node.js ${nodeFloor} or newer`, 'Node.js 1 or newer'),
    paraphrase.replace('Run', 'You must never run'),
    paraphrase.replace('before', 'after'),
    paraphrase.replace('or installing Promptobus', ''),
  ])
    assert.notDeepEqual(installationFacts(broken), expectedInstall);
});

const mcpSection = section(install, '## 3. MCP server for the orchestrator', '## 4. Project hooks');
test('PB-291 orchestrator MCP setup names three project formats', () => {
  const readmeMcp = section(english, '### 2. Give the orchestrator the MCP server', '### 3. Install the project hooks');

  assertContains(
    mcpSection,
    /`install`.{0,30}hooks.{0,20}skills.{0,20}(?:does not|never) register.{0,30}MCP server.{0,25}orchestrator/i,
    /participant lift.{0,20}(?:writes|creates|adds).{0,15}own MCP entry/i,
  );
  assertContains(mcpSection, /owner-bound.{0,40}mailbox.{0,25}copy.{0,40}originals unread/i);
  assertContains(
    readmeMcp,
    /orchestrator.{0,25}stdio.{0,20}separate/i,
    /Claude Code `\.mcp\.json`/i,
    /Cursor `\.cursor\/mcp\.json`/i,
    /Codex `\.codex\/config\.toml`/i,
    /`promptobus install`.{0,30}hooks and skills.{0,12}not.{0,15}MCP/i,
  );
});

const home = '/absolute/path/to/workspace/.promptobus';
const server = {
  command: 'node',
  args: ['/absolute/path/to/bin/promptobus.js', 'mcp'],
  env: { PROMPTOBUS_HOME: home },
};
function setupInstruction(passage, action) {
  const sentence = passage
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?]) /)
    .find((line) => action.test(line));
  return !!sentence && !/\b(?:not|never|avoid|skip|cannot|forbidden)\b/i.test(sentence);
}
test('MCP setup requires approval and permits a read-only command', () => {
  for (const [action, step] of [
    [/approve the server/i, 'approve the server'],
    [/`claude mcp list`/, 'use `claude mcp list`'],
  ]) {
    assert.ok(setupInstruction('In this workspace, ' + step + '.', action));
    for (const denial of ['Do not ', 'You must never ', 'Skip this step and avoid '])
      assert.ok(!setupInstruction(denial + step + '.', action));
  }
});
test('Claude Code uses project stdio with a read-only server check', () => {
  const claude = section(mcpSection, '### Claude Code:', '### Cursor:');
  assert.ok(setupInstruction(claude, /(?:trust|approve) (?:this|the) project.{0,20}Claude Code/i));
  assert.ok(setupInstruction(claude, /`claude mcp list`.{0,18}read-only/i));
  assertContains(claude, /`\.mcp\.json`.{0,15}workspace root/i);
  assert.deepEqual(JSON.parse(snippet('### Claude Code:', 'json')), {
    mcpServers: { promptobus: { type: 'stdio', ...server } },
  });
});
test('Cursor asks for approval before listing the project tools', () => {
  const cursor = section(mcpSection, '### Cursor:', '### Codex:');
  assert.ok(setupInstruction(cursor, /(?:approve|authorize) the server.{0,20}Cursor/i));
  assert.ok(
    setupInstruction(
      cursor,
      /`cursor-agent mcp list-tools promptobus` (?:reads|lists|shows) (?:the )?(?:available )?tool names/i,
    ),
  );
  assertContains(cursor, /`\.cursor\/mcp\.json`.{0,15}workspace root/i);
  assert.deepEqual(JSON.parse(snippet('### Cursor:', 'json')), { mcpServers: { promptobus: server } });
});
test('Codex loads the trusted project layer and names the MCP server', () => {
  const codex = section(mcpSection, '### Codex:', 'For a global CLI');
  assert.ok(setupInstruction(codex, /trust (?:this|the) project.{0,30}Codex.{0,30}`\.codex\/config\.toml`/i));
  assert.ok(setupInstruction(codex, /`codex mcp list` (?:checks|shows|lists) (?:the )?server entry/i));
  assertContains(codex, /`\.codex\/config\.toml`.{0,15}workspace root/i);
  assert.deepEqual(lines(snippet('### Codex:', 'toml')).filter(Boolean), [
    '[mcp_servers.promptobus]',
    'command = "node"',
    'args = ["/absolute/path/to/bin/promptobus.js", "mcp"]',
    '[mcp_servers.promptobus.env]',
    `PROMPTOBUS_HOME = "${home}"`,
  ]);
});

const shippedDocs = ['README.md', 'skills/orchestrate/SKILL.md', 'skills/solo-review/SKILL.md'];
const releasePrefix = 'https://github.com/Velklish/promptobus/blob/';
const markdownLinks = (file) => [...read(file).matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
const releaseLinks = (file) => markdownLinks(file).filter((target) => target.startsWith(releasePrefix));
const relativeLinks = (file) =>
  markdownLinks(file)
    .map((target) => target.split('#')[0])
    .filter((target) => target && !/^[a-z]+:/i.test(target));
const packageFiles = new Set(['README.md', 'LICENSE', 'package.json']);
const packagedLink = (file, target) => {
  const resolved = path.normalize(path.join(path.dirname(file), target));
  const inSkills = resolved.startsWith(`skills${path.sep}`);
  return (
    (file.startsWith('skills/') ? inSkills : packageFiles.has(resolved) || inSkills) &&
    path.resolve(root, resolved).startsWith(`${root}${path.sep}`) &&
    existsSync(path.join(root, resolved))
  );
};
const pinnedTarget = (target) => {
  try {
    const url = new URL(target);
    const parts = url.pathname.split('/');
    const rel = parts.slice(5).join('/');
    if (
      url.origin !== 'https://github.com' ||
      parts[1] !== 'Velklish' ||
      parts[2] !== 'promptobus' ||
      parts[3] !== 'blob' ||
      parts[4] !== `v${version}` ||
      !rel ||
      rel !== path.posix.normalize(rel) ||
      url.search
    )
      return null;
    return { rel, anchor: decodeURIComponent(url.hash.slice(1)) };
  } catch {
    return null;
  }
};
const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
const tag = `refs/tags/v${version}`;
const taggedContents = new Map();
const taggedFile = (rel) => {
  if (!taggedContents.has(rel)) {
    const result = git('show', `${tag}:${rel}`);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    taggedContents.set(rel, result.stdout);
  }
  return taggedContents.get(rel);
};
const headingAnchors = (doc) => {
  const anchors = new Set();
  const counts = new Map();
  let fenced = false;
  for (const entry of lines(doc)) {
    if (/^\s*(```|~~~)/.test(entry)) {
      fenced = !fenced;
      continue;
    }
    const heading = !fenced && entry.match(/^#{1,6} +(.+?)(?: +#+)?\s*$/)?.[1];
    if (!heading) continue;
    const slug = heading
      .replace(/<[^>]+>/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\s-]/gu, '')
      .replace(/\s/g, '-');
    const count = counts.get(slug) ?? 0;
    anchors.add(count ? `${slug}-${count}` : slug);
    counts.set(slug, count + 1);
  }
  return anchors;
};
const taggedAnchors = new Map();
const reachesTag = (target) => {
  const parsed = pinnedTarget(target);
  if (!parsed) return false;
  const content = taggedFile(parsed.rel);
  if (!parsed.anchor) return true;
  if (!taggedAnchors.has(parsed.rel)) taggedAnchors.set(parsed.rel, headingAnchors(content));
  return taggedAnchors.get(parsed.rel).has(parsed.anchor);
};
const overview = read('docs/reference/01-overview.md');
const packageOverview = section(overview, '### Documentation in the package', '## Store home');
const allReleaseLinks = shippedDocs.flatMap((file) => releaseLinks(file));
test('PB-292 shipped and installed documentation links use release targets', () => {
  for (const file of shippedDocs) {
    for (const target of relativeLinks(file)) {
      assert.ok(packagedLink(file, target), file + ' → ' + target);
    }
  }
  for (const file of shippedDocs.slice(0, 2)) {
    assert.ok(releaseLinks(file).length > 0);
  }
  for (const target of allReleaseLinks) {
    assert.notEqual(pinnedTarget(target), null, target);
  }
  assert.ok(relativeLinks('skills/orchestrate/SKILL.md').includes('../solo-review/SKILL.md'));
  assertContains(
    packageOverview,
    /README.{0,20}two process skills.{0,12}not `docs\/`/i,
    /`npm run release -- prepare X\.Y\.Z --date YYYY-MM-DD --receipt \/durable\/candidate\.json`.{0,35}metadata/i,
    /`package\.json` version.{0,15}both root versions.{0,12}`package-lock\.json`.{0,30}overview version.{0,25}`Unreleased`/i,
    /pinned.{0,40}examples.{0,15}`README\.md`.{0,12}`docs\/guides\/install\.md`.{0,12}`skills\/orchestrate\/SKILL\.md`/i,
    /(?:checks|verifies).{0,20}agreement.{0,20}commits.{0,20}before verification/i,
    /`npm run release -- verify --receipt \/durable\/candidate\.json`.{0,25}metadata before.{0,20}build or gates/i,
    /`main`.{0,70}last tagged release/i,
    /candidate.{0,50}future.{0,60}passed main CI.{0,25}tag is published/i,
    /absent public tag.{0,16}not proof.{0,24}remote installation/i,
  );
});
test('PB-292 pinned paths and anchors resolve on the release tag', (t) => {
  const result = git('rev-parse', '--verify', '--quiet', tag);
  if (result.status === 1) {
    const state = git('rev-parse', '--is-shallow-repository');
    assert.equal(state.status, 0, state.error?.message ?? state.stderr);
    const shallow = state.stdout.trim() === 'true';
    return t.skip(
      shallow
        ? `${tag} unavailable in shallow checkout; tag-tree reachability unverified`
        : `${tag} unavailable before release tag or without fetched tags; tag-tree reachability unverified`,
    );
  }
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.ok(allReleaseLinks.length > 0, 'No release links found in shipped Markdown');
  for (const target of allReleaseLinks) assert.ok(reachesTag(target), `Missing path or heading on ${tag}: ${target}`);
});

const englishFeatures = section(english, '## Features', '## Requirements');
test('PB-293 entry points match current hooks tools roles and package', () => {
  const glossary = read('docs/GLOSSARY.md');
  const trust = read('docs/guides/hooks-and-trust.md');
  const drivers = read('docs/reference/05-drivers.md');

  const englishHooks = starts(englishFeatures, '- **MCP server and hooks.**');
  const englishMcpTools = section(english, '### MCP tools', '### Model routing');
  const toolRows = (doc) => [...doc.matchAll(/^\| `(promptobus_[a-z]+)` \|/gm)].map((match) => match[1]);
  const toolNames = mcpTools(SHIPPED_REGISTRY)
    .map((tool) => tool.name)
    .sort();
  const participantTools = ['promptobus_send', 'promptobus_mailbox', 'promptobus_task'];
  const reporterTools = ['promptobus_digest', 'promptobus_status', 'promptobus_ask'];
  const overviewTools = section(overview, '### The tool declarations', '### Rendering a reply for a participant');
  const englishLibrary = section(english, '## Library', '## Development');
  const englishDevelopment = section(english, '## Development', '## Contributing');
  const trustRoles = section(trust, "## A participant's hooks are not the workspace's", '## What is never touched');
  const trustNeverTouched = section(trust, '## What is never touched', '## How to verify');
  const driversIntro = section(drivers, '# Drivers', '## Participant binding before launch');
  const rootRoleLocation = /\bteamleads? and reporters?(?: sessions)? work at the install root\b/i;

  assertContains(
    englishHooks,
    /`promptobus mcp`.{0,20}(?:6|six) tools.{0,15}stdio.{0,24}(?:3|three) restricted.{0,20}reporter/i,
    /Stop and SessionStart.{0,22}Claude Code and Codex.{0,20}stop.{0,15}Cursor/i,
    /(?:as soon as|immediately).{0,55}question from `user`/i,
  );
  assert.deepEqual(toolRows(englishMcpTools).sort(), toolNames);
  assert.deepEqual([...participantTools, ...reporterTools].sort(), toolNames);
  for (const name of toolNames) {
    const row = starts(englishMcpTools, `| \`${name}\` |`);
    assert.equal(/^Reporter only:/i.test(row.split('|').at(-2).trim()), reporterTools.includes(name), name);
  }
  const roleGroups = (text) => {
    const list = text.replace(/\s+/g, ' ').match(/(?:six|6) tools: ([^.]+)/i)?.[1] ?? '';
    if (/\b(?:not|never|except|excluding)\b/i.test(list)) return {};
    return Object.fromEntries(
      [...list.matchAll(/(.+?) for (?:a )?(?:proven )?(participants|reporter)\b/gi)].map(([, items, role]) => [
        role.toLowerCase(),
        [...items.matchAll(/`(\w+)`/g)].map(([, name]) => 'promptobus_' + name).sort(),
      ]),
    );
  };
  const expectedGroups = { participants: participantTools.sort(), reporter: reporterTools.sort() };
  assert.deepEqual(roleGroups(overviewTools), expectedGroups);
  const alternate =
    '6 tools: `ask`, `digest` and `status` for a proven reporter, and `task`, `mailbox`, `send` for participants.';
  assert.deepEqual(roleGroups(alternate), expectedGroups);
  assert.notDeepEqual(roleGroups(alternate.replace('`ask`', '`send`')), expectedGroups);
  assertContains(overviewTools, /(?:six|6) declarations.{0,18}`additionalProperties: false`/i);
  assertContains(
    section(overview, '### Rendering a reply for a participant', '### The package entry point'),
    'names the home, task and address',
  );
  assertContains(starts(englishLibrary, '| `promptobus/hooks` |'), 'Stop and SessionStart loop guard');
  assert.ok(!manifest.files.includes('models'));
  assert.ok(!englishDevelopment.includes('`models/`'));
  for (const dir of ['skills', 'schemas']) {
    assert.ok(manifest.files.includes(dir), dir);
    assert.ok(
      englishDevelopment
        .split('\n')
        .some(
          (line) =>
            line.includes('`' + dir + '/`') &&
            /(?:ship in|included in) the tarball/i.test(line) &&
            !/not (?:ship|included)/i.test(line),
        ),
      dir,
    );
  }
  assertContains(
    starts(glossary, '| hook |'),
    /Claude Code and Codex.{0,20}Stop and SessionStart.{0,15}Cursor.{0,12}stop/i,
    /PostToolUse.{0,35}only for removal/i,
  );
  assertContains(
    starts(glossary, '| unanswered |'),
    /question from `user`.{0,25}immediately.{0,20}before.{0,16}turn ends/i,
  );
  assertContains(
    section(trust, '# Hooks, trust, and troubleshooting', '## What the installer edits'),
    /Stop and SessionStart.{0,10}Claude Code and Codex.{0,20}stop on Cursor/i,
  );
  assertContains(
    trustRoles,
    /worker.{0,20}its worktree/i,
    /approver.{0,22}own worktree/i,
    /reviewer.{0,20}separate (?:directory|sandbox)/i,
  );
  assert.ok(rootRoleLocation.test(trustRoles));
  assert.ok(!trustNeverTouched.includes('runner must stay'));
  assertContains(driversIntro, /Claude Code and Codex.{0,15}Stop and SessionStart/i, /Cursor.{0,16}stop only/i);
  assert.ok(rootRoleLocation.test(driversIntro));
});
test('gate commands require current results for the same subject and the declared owner', () => {
  const englishCommands = section(english, '### Commands', '### MCP tools');
  const englishSteps = starts(englishFeatures, '- **Declared gate lifts.**');
  const englishAcceptance = starts(englishFeatures, '- **Addressed acceptance.**');
  const englishStepCommand = starts(englishCommands, '| `promptobus step <name> <path> --task <id>` |');
  for (const command of ['promptobus spawn --teamlead', 'promptobus report', 'promptobus step', 'promptobus ask']) {
    assertContains(englishCommands, `| \`${command}`);
  }
  for (const passage of [englishSteps, englishStepCommand]) {
    assertContains(
      passage,
      /first gate.{0,12}(?:no predecessor|does not require a predecessor)/i,
      /later gate (?:needs|requires).{0,35}preceding gate.{0,40}same subject.{0,38}after.{0,25}assignment boundary/i,
      /`writes-main-tree` gate (?:also )?(?:needs|requires).{0,16}owner's result.{0,50}same.{0,75}first gate/i,
    );
  }
  assertContains(
    englishAcceptance,
    /owner.{0,25}preceding gate.{0,90}each.{0,25}result.{0,15}same subject after.{0,28}assignment boundary/i,
  );
});

const cli = read('docs/reference/03-cli.md');
const orchestrate = read('skills/orchestrate/SKILL.md');
const soloReview = read('skills/solo-review/SKILL.md');
test('the orchestration skill names the harnesses a teamlead lifts on', () => {
  assertContains(
    orchestrate,
    `promptobus spawn --teamlead --brief <file> --task <root> [--slug <s>] [--prefer <preference>] [--complexity <level>] [--model <m>] [--effort <e>] [--harness ${launchHarnesses('teamlead').join('|')}] [--permission-mode <p>] [--allow-payg] [--refresh] [--dry-run]`,
    /teamlead.{0,28}install root.{0,15}Claude Code, Codex or opencode/i,
    '`--permission-mode full-access`',
  );
  assert.ok(!orchestrate.includes('The teamlead runs at the install root on Claude Code.'));
});
test('PB-293.1 CLI recipes state routed and task-selection conditions', () => {
  const cliWakeRecipe = section(cli, '### Claude Code: what its adapter asks').split('\n### ')[0];
  const englishWorkspace = section(
    english,
    '### 1. Declare the workspace',
    '### 2. Give the orchestrator the MCP server',
  );
  const orchestrateHarness = starts(orchestrate, '`--harness` must be listed');
  const soloClose = section(soloReview, '## Close', '## Not this skill');
  const overviewEntry = section(overview, '## Entry points', '### Documentation in the package');

  const wake = cliWakeRecipe.split('\n\n').find((p) => p.includes('`promptobus_send`'));
  assert.ok(wake?.includes('`promptobus mcp`') && wake.includes('stdio'));
  assert.deepEqual(
    [...wake.matchAll(/`(initialize|promptobus_send)`/g)].map((m) => m[1]),
    ['initialize', 'promptobus_send'],
  );
  assert.match(wake, /`promptobus send` is (?:also )?a CLI command/i);

  for (const route of [englishWorkspace, orchestrateHarness, overviewEntry]) {
    assertContains(
      route,
      /repeat `spawn` (?:re)?uses.{0,24}recorded (?:driver|harness)/i,
      /repeat `review` (?:re)?uses.{0,28}recorded (?:driver|harness) unless.{0,32}explicit.{0,12}rebind/i,
    );
  }
  assertContains(
    overviewEntry,
    /without a routing decision or an explicit choice.{0,26}requires exactly one eligible harness/i,
  );
  assertContains(englishWorkspace, /explicit harness, model and effort constraints/i);
  assertContains(orchestrateHarness, /native selection uses the eligible inventory/i, '`models initial`');
  for (const route of [soloClose, overviewEntry])
    assertContains(
      route,
      /`resolveTaskId`.{0,20}explicit.{0,52}then the session binding.{0,14}then the sole active task/i,
    );
  assertContains(
    soloClose,
    '`--task` or `PROMPTOBUS_TASK`',
    /several active tasks and no binding.{0,32}asks for `--task`/i,
    /`review <path>`.{0,18}separate directory pickup/,
  );
});

test('PB-300 host routing paths and writable behavior agree', () => {
  const host = read('docs/reference/02-host.md');
  const hostWritable = section(host, '## The writable layer', '## Harness state homes');
  const hostWriterContract = section(host, '### Local model evidence', '### `harnessStateHome`');
  const hostPaths = section(
    host,
    '### `HostRoutingPaths` — where model routing keeps its files',
    '### The binary version a host read',
  );

  assertContains(
    hostPaths,
    /cache and `user` overlay.{0,10}account-scoped/i,
    /do not derive from `promptobusHome\(\)`/,
    /`workspace` overlay is per-workspace.{0,30}`<promptobusHome>\/model-routing\.json`.{0,32}writable layer/i,
  );
  assertContains(hostWriterContract, 'resets evidence without rewriting overlays');
  assertContains(hostWritable, 'Selection reads overlays without changing them.');
  assert.ok(
    ![hostPaths, hostWriterContract, hostWritable].some((doc) =>
      /PB-32 adds|the writer PB-32 adds|Both are ACCOUNT-scoped/.test(doc),
    ),
  );
});

test('CLI help: service header alternatives, recovery path and first install', async (t) => {
  const result = spawnSync(process.execPath, [path.join(root, 'bin/promptobus.js'), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const blocks = result.stdout.split(/\n\s*promptobus\s+/);
  const command = (name) => blocks.find((block) => block.startsWith(name + ' ')).replace(/\s+/g, ' ');
  await t.test('only profile headers accept standalone', () => {
    const headers = command('service headers');
    const choices = headers
      .match(/\(([^)]+)\)/)[1]
      .split('|')
      .map((part) => part.trim());
    assert.deepEqual(choices.sort(), ['--client-file <path>', '--profile <id> [--standalone]']);
    assert.equal(headers.match(/--standalone/g)?.length, 1);
    assert.ok(headers.includes('[--service-home <path>]'));
  });
  await t.test('preflight permits a service home override', () => {
    const preflight = command('service preflight');
    assert.ok(preflight.includes('[--service-home <path>]'));
    for (const flag of ['--standalone', '--profile <id>', '--native-id <id>'])
      assert.ok(preflight.replace(/\[[^\]]+\]/g, '').includes(flag), flag);
  });
  await t.test('only the first write needs a harness list', () => {
    const rows = blocks
      .find((block) => block.startsWith('install '))
      .split('\n')
      .filter((line) => line.trimStart().startsWith('|'))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    assert.deepEqual(rows.shift(), ['Mode', '--harnesses']);
    assert.deepEqual(rows.sort(), [
      ['--check', 'optional'],
      ['--dry-run', 'optional'],
      ['first write', 'required'],
      ['saved list', 'optional'],
    ]);
  });
});
