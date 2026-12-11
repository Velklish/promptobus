import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { launchHarnesses } from '../lib/strict-launch.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
function assertContains(passage, ...quotes) {
  for (const quote of quotes) assert.ok(passage.includes(quote), `Missing text: ${quote}`);
}

const version = JSON.parse(read('package.json')).version;
const section = (doc, start, end) => {
  const from = doc.indexOf(start);
  if (from < 0) return '';
  const to = end ? doc.indexOf(end, from + start.length) : -1;
  if (end && to < 0) return '';
  return doc.slice(from, to < 0 ? undefined : to);
};
const lines = (doc) => doc.split('\n');
const starts = (doc, value) => lines(doc).find((entry) => entry.startsWith(value)) ?? '';
const firstFencedCommandAfter = (doc, lead) => {
  const offset = doc.indexOf(lead);
  return offset < 0 ? '' : (doc.slice(offset + lead.length).match(/^\n\n```bash\n([^\n]+)\n/)?.[1] ?? '');
};
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const installLine = new RegExp(`^npm install (-g )?github:Velklish/promptobus#v${escaped}$`, 'gm');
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
test('PB-290 supported release source for local and global installation', () => {
  for (const doc of [installSection, englishInstall]) {
    assert.deepEqual(
      [...doc.matchAll(installLine)].map((match) => match[1] ?? ''),
      ['', '-g '],
    );
    assert.ok(!/^npm install(?: -g)? promptobus$/m.test(doc));
  }
  assert.equal(
    firstFencedCommandAfter(
      installSection,
      'As a local library dependency, pin the GitHub release tag (the package is not published on the npm registry):',
    ),
    `npm install ${release}`,
  );
  assert.equal(
    firstFencedCommandAfter(installSection, 'For a global CLI on `PATH`, install the same release globally:'),
    `npm install -g ${release}`,
  );
  assert.equal(
    firstFencedCommandAfter(
      englishInstall,
      'The package is not on the npm registry. Install the current GitHub release as a local library dependency:',
    ),
    `npm install ${release}`,
  );
  assert.equal(
    firstFencedCommandAfter(englishInstall, 'For a global CLI on `PATH`, use the same pinned tag:'),
    `npm install -g ${release}`,
  );
});

const mcpSection = section(install, '## 3. MCP server for the orchestrator', '## 4. Project hooks');
test('PB-291 orchestrator MCP setup names three project formats', () => {
  const readmeMcp = section(english, '### 2. Give the orchestrator the MCP server', '### 3. Install the project hooks');

  assertContains(
    mcpSection,
    '`install` writes project hooks and process skills; it does not register an MCP server for the orchestrator.',
    'Each participant lift writes its own MCP entry.',
  );
  assertContains(
    mcpSection,
    'an owner-bound orchestrator mailbox read then returns a copy and leaves the originals unread',
  );
  assertContains(
    readmeMcp,
    "Register the orchestrator's stdio server separately in the project file for its harness: Claude Code `.mcp.json`, Cursor `.cursor/mcp.json`, or Codex `.codex/config.toml`.",
    '`promptobus install` writes hooks and skills, not this MCP entry.',
  );
});

const home = '/absolute/path/to/workspace/.promptobus';
const server = {
  command: 'node',
  args: ['/absolute/path/to/bin/promptobus.js', 'mcp'],
  env: { PROMPTOBUS_HOME: home },
};
test('Claude Code uses project stdio with a read-only server check', () => {
  const claude = section(mcpSection, '### Claude Code:', '### Cursor:');
  assertContains(
    claude,
    '`.mcp.json` at the workspace root',
    'Trust this project when Claude Code asks.',
    '`claude mcp list` is a read-only check',
  );
  assert.deepEqual(JSON.parse(snippet('### Claude Code:', 'json')), {
    mcpServers: { promptobus: { type: 'stdio', ...server } },
  });
});
test('Cursor asks for approval before listing the project tools', () => {
  const cursor = section(mcpSection, '### Cursor:', '### Codex:');
  assertContains(
    cursor,
    '`.cursor/mcp.json` at the workspace root',
    'approve the server when Cursor asks.',
    '`cursor-agent mcp list-tools promptobus` reads the available tool names',
  );
  assert.deepEqual(JSON.parse(snippet('### Cursor:', 'json')), { mcpServers: { promptobus: server } });
});
test('Codex loads the trusted project layer and names the MCP server', () => {
  const codex = section(mcpSection, '### Codex:', 'For a global CLI');
  assertContains(
    codex,
    '`.codex/config.toml` at the workspace root',
    'Trust the project so Codex loads its `.codex/config.toml` layer.',
    '`codex mcp list` checks the server entry',
  );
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
    '`package.json` ships the README and the two process skills, but not `docs/`',
    'The contributor command `npm run release -- prepare X.Y.Z --date YYYY-MM-DD --receipt /durable/candidate.json` updates an explicit metadata list',
    '`package.json` version, both root versions in `package-lock.json`, the overview version above, the `Unreleased` changelog heading',
    'release-pinned blob links and installation examples in `README.md`, `docs/guides/install.md` and `skills/orchestrate/SKILL.md`',
    'checks their agreement and commits the candidate before verification',
    '`npm run release -- verify --receipt /durable/candidate.json` checks metadata before starting build or gates',
    "On `main` between releases, these links open the last tagged release's pages",
    'A prepared candidate points to a future destination until its candidate has passed main CI and its tag is published',
    'An absent public tag is not proof of a successful remote installation',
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
  const sixTools = [
    'promptobus_send',
    'promptobus_mailbox',
    'promptobus_task',
    'promptobus_digest',
    'promptobus_status',
    'promptobus_ask',
  ];
  const overviewTools = section(overview, '### The tool declarations', '### Rendering a reply for a participant');
  const englishLibrary = section(english, '## Library', '## Development');
  const englishDevelopment = section(english, '## Development', '## Contributing');
  const trustRoles = section(trust, "## A participant's hooks are not the workspace's", '## What is never touched');
  const trustNeverTouched = section(trust, '## What is never touched', '## How to verify');
  const driversIntro = section(drivers, '# Drivers', '## Participant binding before launch');
  const rootRoleLocation = /\bteamleads? and reporters?(?: sessions)? work at the install root\b/i;

  assertContains(
    englishHooks,
    '`promptobus mcp` exposes six tools over stdio, including three restricted to a proven reporter session.',
    'Stop and SessionStart loop guard for Claude Code and Codex, and a stop guard for Cursor.',
    'as soon as an orchestrator receives a question from `user`.',
  );
  assert.deepEqual(toolRows(englishMcpTools), sixTools);
  for (const name of sixTools.slice(3)) {
    assertContains(starts(englishMcpTools, `| \`${name}\` |`), 'Reporter only:');
  }
  assertContains(
    overviewTools,
    'The service declares six tools: `send`, `mailbox`, and `task` for participants,',
    'and `digest`, `status`, and `ask` for a proven reporter.',
    'six declarations carry `additionalProperties: false`',
  );
  assertContains(
    section(overview, '### Rendering a reply for a participant', '### The package entry point'),
    'names the home, task and address',
  );
  assertContains(starts(englishLibrary, '| `promptobus/hooks` |'), 'Stop and SessionStart loop guard');
  assertContains(englishDevelopment, '`skills/`, `schemas/` and `models/` ship in the tarball.');
  assertContains(
    starts(glossary, '| hook |'),
    'Claude Code and Codex use Stop and SessionStart; Cursor uses stop.',
    'former PostToolUse feed hook is recognised only for removal.',
  );
  assertContains(
    starts(glossary, '| unanswered |'),
    "an orchestrator's question from `user` is visible immediately, before its turn ends.",
  );
  assertContains(
    section(trust, '# Hooks, trust, and troubleshooting', '## What the installer edits'),
    'Stop and SessionStart on Claude Code and Codex, and stop on Cursor.',
  );
  assertContains(
    trustRoles,
    'A worker works in its worktree, an approver in its own worktree, and a diff reviewer in a separate directory or sandbox.',
  );
  assert.ok(rootRoleLocation.test(trustRoles));
  assert.ok(!trustNeverTouched.includes('runner must stay'));
  assertContains(
    driversIntro,
    'Claude Code and Codex install Stop and SessionStart,',
    'while Cursor installs stop only',
  );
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
  assertContains(
    englishSteps,
    "The first gate has no predecessor precondition; every later gate needs a result from the preceding gate's participant for the same subject, committed after its current causal assignment boundary. A `writes-main-tree` gate also needs the owner's result, under the same subject and currency condition, whether or not it is the first gate.",
  );
  assertContains(
    englishAcceptance,
    "once the owner, and the preceding gate's participant when the pipeline declares one, have each committed a result for the same subject after their current causal assignment boundary.",
  );
  assertContains(
    englishStepCommand,
    "the first gate has no predecessor precondition; a later gate needs the preceding gate's result for the same subject after its causal assignment boundary; a `writes-main-tree` gate also needs the owner's result under the same condition, whether or not it is the first gate",
  );
});

const cli = read('docs/reference/03-cli.md');
const orchestrate = read('skills/orchestrate/SKILL.md');
const soloReview = read('skills/solo-review/SKILL.md');
test('the orchestration skill names the harnesses a teamlead lifts on', () => {
  assertContains(
    orchestrate,
    `promptobus spawn --teamlead --brief <file> --task <root> [--slug <s>] [--strategy <s>] [--model <m>] [--effort <e>] [--harness ${launchHarnesses('teamlead').join('|')}] [--permission-mode <p>] [--allow-payg] [--refresh] [--dry-run]`,
    'The teamlead runs at the install root on Claude Code, Codex or opencode.',
    '`--permission-mode full-access`',
  );
  assert.ok(!orchestrate.includes('The teamlead runs at the install root on Claude Code.'));
});
test('PB-293.1 CLI recipes state routed and task-selection conditions', () => {
  const cliWakeRecipe = section(
    cli,
    '**Re-proving it costs one lift and one message.**',
    '**Nothing runs `claude` with a bare word.**',
  );
  const englishWorkspace = section(
    english,
    '### 1. Declare the workspace',
    '### 2. Give the orchestrator the MCP server',
  );
  const orchestrateHarness = starts(orchestrate, '`--harness` must be listed');
  const soloClose = section(soloReview, '## Close', '## Not this skill');
  const overviewEntry = section(overview, '## Entry points', '### Documentation in the package');

  assertContains(
    cliWakeRecipe,
    'The measured orchestrator side used `promptobus mcp` driven over stdio',
    '`promptobus send` is also a CLI command (`lib/cli.js`)',
  );
  assertContains(
    englishWorkspace,
    'An explicit or recorded strategy can select an eligible harness for a new `spawn` or `review`. Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness.',
    "A repeat `spawn` reuses its participant's recorded harness. A repeat `review` reuses the reviewer's recorded harness unless an allowed explicit harness rebind takes effect.",
  );
  assertContains(
    orchestrateHarness,
    'For a new ordinary `spawn` or `review` without the flag, an explicit or recorded strategy can select a harness from that list.',
    'Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness.',
    "A repeat `spawn` uses its participant's recorded harness; a repeat `review` uses the reviewer's recorded harness unless an allowed explicit harness rebind takes effect.",
  );
  assertContains(
    soloClose,
    'Commands using `resolveTaskId` try an explicit `--task` or `PROMPTOBUS_TASK`, then the session binding, then the sole active task.',
    'A single leftover active task can therefore be selected without a flag; with several active tasks and no binding, the command asks for `--task`.',
    '`review <path>` has separate directory pickup',
  );
  assertContains(
    overviewEntry,
    'Commands that call `resolveTaskId` try an explicit task, then the session binding, then the sole active task',
    'Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness',
    "A repeat `spawn` uses its participant's recorded driver; a repeat `review` uses its reviewer's recorded driver unless an allowed explicit rebind takes effect",
  );
});

test('PB-300 host routing paths and writable behavior agree', () => {
  const host = read('docs/reference/02-host.md');
  const hostWritable = section(host, '## The writable layer', '## Harness state homes');
  const hostWriterContract = section(host, '### The layer the tool writes', '### `harnessStateHome`');
  const hostPaths = section(
    host,
    '### `HostRoutingPaths` — where model routing keeps its files',
    '### The binary version a host read',
  );

  assertContains(
    hostPaths,
    'The cache and `user` overlay are account-scoped:',
    'They do not derive from\n`promptobusHome()`, the task store of one workspace.',
    'the `workspace` overlay is per-workspace and lives at\n`<promptobusHome>/model-routing.json`; it is the writable layer, independent\nof the account paths',
  );
  assertContains(
    hostWriterContract,
    'The writable flag names the layer that `models strategy --set` and `--clear` write.',
    '`--set` records `defaults.strategy`; `--clear` removes just that key and does\nnot create a file when there is nothing to clear.',
    'Both preserve other keys in\nthe writable document. A changed file is written atomically with mode `0600`.',
    'Exactly one layer carries it whenever any layer is declared; `readLayers`\nrefuses zero and refuses two',
    'If a layer above the writable\none already names `defaults.strategy`, a successful `--set` prints\n`what was just written is shadowed`',
  );
  assertContains(
    hostWritable,
    'The standalone `workspace` layer lives at `<promptobusHome>/model-routing.json`: `models strategy --set` writes its default there and `--clear` removes that key',
    'The cache and the `user` overlay are untouched by this and stay account-scoped',
  );
  assert.ok(
    ![hostPaths, hostWriterContract, hostWritable].some((doc) =>
      /PB-32 adds|the writer PB-32 adds|Both are ACCOUNT-scoped/.test(doc),
    ),
  );
});
