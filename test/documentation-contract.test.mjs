import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { REACHABLE_BINARIES } from './hygiene.mjs';
import Ajv from 'ajv';
import { participantFileStem, SHIPPED_REGISTRY } from '../dist/index.js';
import { mcpTools } from '../dist/mcp/tools.js';
import { threadStartConfig } from '../lib/codex-session.js';
import { sourceFile } from './source-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) =>
  process.env.PROMPTOBUS_DOCS_REV
    ? execFileSync('git', ['show', `${process.env.PROMPTOBUS_DOCS_REV}:${file}`], { cwd: root, encoding: 'utf8' })
    : readFileSync(path.join(root, file), 'utf8');
const readSource = (file) =>
  read(
    sourceFile(file, (candidate) =>
      process.env.PROMPTOBUS_DOCS_REV
        ? spawnSync('git', ['cat-file', '-e', `${process.env.PROMPTOBUS_DOCS_REV}:${candidate}`], {
            cwd: root,
            stdio: 'ignore',
          }).status === 0
        : existsSync(path.join(root, candidate)),
    ),
  );
const adr = (number, slug) => read(`docs/adr/adr-${number}-${slug}.md`);
const compact = (value) => value.replace(/\s+/g, ' ').trim();
const has = (passage, claim) => compact(passage).includes(compact(claim));
function assertContains(passage, ...quotes) {
  for (const quote of quotes) assert.ok(has(passage, quote), `Missing text: ${quote}`);
}

const section = (document, heading) => {
  const lines = document.split('\n');
  const start = lines.findIndex((line) => line === heading);
  if (start < 0) return '';
  const depth = heading.match(/^#+/)[0].length;
  const end = lines.findIndex(
    (line, index) => index > start && /^#+ /.test(line) && line.match(/^#+/)[0].length <= depth,
  );
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
};
const decision = (document, label, nextLabel) =>
  section(document, '## Decision').split(`**${label}.**`)[1]?.split(`**${nextLabel}.**`)[0] ?? '';

test('docs: release writer requires a regression for factual corrections, not style alone', () => {
  assertContains(
    section(read('docs/guides/releasing.md'), '## Technical-writer pass'),
    'A currency correction that changes a documented fact or contract needs a regression check that fails on the old text: a quote, a test, or a lint rule. A style-only edit that changes no fact does not need a currency regression.',
  );
});

test('docs: participant file-stem list includes the child root prefix', () => {
  assertContains(
    read('docs/reference/04-protocol.md'),
    `\`teamlead-<slug>\`, \`${participantFileStem('root:<slug>')}\`, \`peer-<slug>\``,
  );
});

test('docs: orchestration send routes admit the child-side root address', () => {
  assertContains(
    read('skills/orchestrate/SKILL.md'),
    "governance routes also admit registered teamleads, a child task's `root:<root slug>`, linked peers and `user` under their message-type rules",
  );
});

const hostReference = read('docs/reference/02-host.md');
const toolBinDocs = section(hostReference, '## Tool binaries');
test('docs: HostToolBin reader count describes the dynamic source scan', () => {
  const readerAssertion = read('test/host.test.mjs').match(/const expectedToolBinReaders = (\d+);/)?.[1];
  assert.notEqual(readerAssertion, undefined, 'Missing expectedToolBinReaders in test/host.test.mjs');
  assertContains(
    toolBinDocs,
    'dynamically discovers driver and availability adapter source files, adds `lib/harness-home.ts`, deduplicates source paths',
    `asserts ${readerAssertion} source readers, not a fixed number of drivers or adapters`,
    'investigating which reader was added, removed or missed by the scan',
  );
  assert.ok(!has(toolBinDocs, 'finds seven readers'));
});

test('docs: passed Hosts do not bypass first native bindings or explicit service client context', () => {
  const standaloneDecision = adr('002', 'standalone-host-contract');
  const shortHost = section(hostReference, '### The host contract, in one sentence per member');

  for (const text of [standaloneDecision, shortHost]) {
    assertContains(
      text,
      'first process-wide harness-home and post-lift tool-binary bindings win',
      'explicit client context',
      'admission checks the common native bindings',
    );
  }
  assert.ok(
    !/Nothing hidden in module scope joins them|Two hosts in one process stay independent|one process are lawful and independent/.test(
      compact(standaloneDecision + shortHost),
    ),
  );
});

const observerRoot = 'integrations/bb-native-observer';
test('docs: observer catalogue and bounded owner feed follow their separate outputs', () => {
  const observerDocs = section(read(`${observerRoot}/README.md`), '## Observer boundary');
  const observerContract = read(`${observerRoot}/contract.ts`);

  assertContains(
    observerContract,
    'tasks: { input: rootsSchema, output: catalogueSchema }, ownerFeed: { input: selectionSchema, output: ownerFeedSchema }',
  );
  assertContains(
    observerDocs,
    '`tasks` returns the catalogue `{tasks, truncated, scanned}`: at most 256 valid tasks from at most 4096 scanned directory entries',
    '`ownerFeed` returns `taskId`, `state`, `ownerParticipantId`, `ownerSessionRef` and up to 4096 owner message headers in `messages`: `id`, `sender`, `recipients` and `type`, without bodies',
    'A missing task or store returns `not prepared`, an empty owner participant id, a null session reference and no messages',
  );
});

const launchDocs = ['docs/guides/hooks-and-trust.md', 'docs/reference/05-drivers.md'];
for (const [role, file, planner, oldCitation] of [
  ['teamlead', 'spawn', 'planTeamlead', 'lib/spawn.js:726'],
  ['reporter', 'report', 'planReport', 'lib/report.js:180'],
]) {
  test(`docs: ${role} install-root citation identifies the planner that supplies launch cwd`, () => {
    const source = read(`lib/${file}.ts`);
    const entry = source.split(`export async function ${planner}(`)[1]?.split('\n}', 1)[0] ?? '';
    const body = source.split(`async function ${planner}Impl(`)[1]?.split('\n}', 1)[0] ?? '';
    const launch = body.split('driver.prepare!({')[1]?.split('\n  });', 1)[0] ?? '';

    assert.ok(entry.includes(`${planner}Impl(host,`));
    assert.ok(source.includes(`withPlanningStore(host, () => ${planner}Impl(host, opts))`));
    assert.match(body, /const root = canonicalPath\(host\.workspaceRoot\(\)\)/);
    assert.match(launch, /^    cwd: root,$/m);
    assert.match(launch, /^    root,$/m);
    for (const doc of launchDocs) {
      assertContains(
        read(doc),
        `[\`${planner}\`](../../lib/${file}.ts)`,
        'both pass the canonical `host.workspaceRoot()` as the launch `cwd`',
      );
      assert.ok(!has(read(doc), oldCitation));
    }
  });
}

test('docs: readable owner progress neither wakes nor escalates; blocking HOLD needs a question', () => {
  assertContains(
    read('docs/reference/04-protocol.md'),
    'the warden neither knocks nor escalates to `SILENT`',
    'an unreadable inbox remains conservatively actionable',
  );
  assertContains(
    read('docs/reference/03-cli.md'),
    'Readable progress-only owner mail is not a `SILENT` trigger, but unreadable inboxes are conservatively actionable',
  );
  assertContains(
    read('skills/orchestrate/SKILL.md'),
    'Before ending a blocking HOLD, send an actionable `question`',
    'release comes as `answer`. Use `result` for completion',
  );
  assertContains(read('lib/prompts/roles.ts'), 'Before ending a blocking HOLD, send a question');
  assert.ok(
    !/knocks when mail arrives|wake this owner when mail arrives|deliver postcards when mail arrives/.test(
      read('skills/orchestrate/SKILL.md') + read('docs/reference/03-cli.md') + read('lib/lead.ts'),
    ),
  );
});

test('docs: managed child Stop precedes root self-Stop and authorized proof inspection', () => {
  const shutdownInstructions = read('skills/orchestrate/SKILL.md');
  const stopDecision = adr('012', 'stopping-one-participant-is-a-verb-of-its-own');

  assert.match(
    shutdownInstructions,
    /first stops each owned child with `stop teamlead:<slug>`.*Then it requests `stop orchestrator`.*pending self-Stop acknowledgement is not confirmation.*authorized observer/,
  );
  assertContains(
    shutdownInstructions,
    'Do not use `done --keep-sessions` before confirmed Stop',
    'Task closure and service shutdown are separate',
  );
  assertContains(
    stopDecision,
    'It refuses an unknown or attached participant',
    'A managed orchestrator is eligible under the same owner gate',
    'An unconfirmed stop is not a confirmed closure',
  );
});

test('docs: native admission requires actual proof and Cursor observation preserves its registry revision', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    'Missing proof retains an unresolved binding and refuses actor tools;',
    'Cursor turn-state observation reads or discovers its transcript without rewriting the registry.',
  );
  assert.ok(
    !has(
      read('docs/reference/05-drivers.md'),
      'These bindings remain explicitly unresolved, without disabling their ordinary routes',
    ),
  );
});

test('docs: Cursor admission preserves concurrent wake metadata without accepting ownership changes', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    'Admission and wake updates publish under the task lock, preserving concurrent `turns` and `last` metadata.',
    'Every other session field and the participant ownership must still match the captured generation;',
  );
});

test('docs: standalone consumer launch preserves its owner entry and direct POSIX parent', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    'A custom consumer Host requires its own POSIX wrapper using the returned `execPlanCommand` prefix.',
    'Append `--launcher-pid "$$" -- <executable> [args...]`',
    'source that plan in the same launcher.',
  );
});

test('docs: removed detached review delivery is distinct from finite inline protocol proof', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    'The current contract removes detached review delivery; the finite `inline` review witness remains valid.',
    'Generic holder RPC forwarding does not certify arbitrary review parameters or establish native workflow readiness.',
  );
  assertContains(read('CHANGELOG.md'), 'SessionStart and Stop hooks on codex-cli 0.164.0, plus a hidden-model turn');
});

test('docs: standalone workflows remain required while ordinary BB creation is optional', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    'Ordinary BB creation is optional for release; this entrypoint remains unsupported.',
    'Standalone ordinary workflows remain required.',
  );
});

test('docs: development generations and managed BB release delivery have distinct installation routes', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    'Development generations use local path delivery:',
    'Managed releases use the collection below.',
  );
  assert.ok(!has(read('docs/reference/02-host.md'), 'Supported delivery is a local path:'));
});

test('docs: the native dashboard includes owner binding and background notifications', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    'Both `selectTask` and `bindOwner` persist plugin configuration.',
    'Owner notifications are a built-in background service.',
    'canonical mailbox consumption remains with the owner.',
  );
  assert.ok(!has(read('docs/reference/02-host.md'), 'An installed bundle may also provide owner notifications;'));
});

test('docs: replacing a BB path source preserves journals and starts fresh bindings', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    'BB refuses installing a Git source over an id registered from `path:`.',
    'Keep canonical task stores and original command receipts in place.',
    'do not restore an old binding database into the new installation.',
  );
  assertContains(read('docs/reference/02-host.md'), "Later Git range updates preserve the installed plugin's state.");
});

test('docs: explicit BB Stop separates runtime observation from child attention suppression', () => {
  assertContains(
    read('integrations/bb/README.md'),
    'childNotifications.complete',
    'A child of a paused parent starts with `off`.',
  );
  assertContains(
    read('docs/reference/02-host.md'),
    'Stop waits for an in-flight spawn',
    'Unknown spawn outcomes need operator recovery.',
  );
  assertContains(
    read('integrations/bb/README.md'),
    'user message. Do not repeat completed commands or widen permissions.',
  );
  assert.ok(!has(read('integrations/bb/README.md'), '`off` would also suppress attention and is not used.'));
});

test('docs: replacing a retained BB database starts fresh without deleting journals', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    'BB removal retains the plugin database.',
    'move its complete private directory into the retained backup',
    'verify that `bb promptobus bindings` is empty',
  );
});

test('docs: bounded BB live measurements retain counts and provider recovery limits', () => {
  assertContains(read('docs/reference/02-host.md'), '1 request and started 1 turn', '0 new requests and 0 new turns.');
  assertContains(read('integrations/bb/README.md'), 'PermissionNotFoundError', 'the nine commands were not repeated.');
  assert.ok(!has(read('docs/reference/05-drivers.md'), 'the adapter is source-only and unreleased.'));
});

test('docs: declined Stop evidence preserves the non-start outcome and null exit', () => {
  assertContains(
    section(read('docs/reference/05-drivers.md'), '### Codex holder shutdown'),
    'The retained outcome remains `declined` with a null exit; it proves no command or test execution.',
  );
  assertContains(read('README.md'), 'its null exit stays null.');
  assertContains(
    read('CHANGELOG.md'),
    'Keep its exit null and reject conflicting evidence during observation and receipt replay.',
  );
});

test('docs: the publisher result file belongs to the keyed-publication fixture, not the lease contract', () => {
  const leaseSection = section(read('docs/reference/03-cli.md'), '## Lease');

  assertContains(leaseSection, 'promptobus lease [--as <address>]');
  assert.ok(!has(leaseSection, 'publisher result file'));
  assertContains(
    section(read('docs/guides/contributing.md'), '## Suite isolation'),
    'Its publisher result file is a fixture artifact.',
  );
});

const adr008 = adr('008', 'codex-reviewer-working-directory');
const adr017 = adr('017', 'the-owner-gate-is-a-positive-proof');
const adr019 = adr('019', 'session-address-per-task-lands');
const adr024 = adr('024', 'approver-acceptance-in-own-worktree');
test('docs: Codex Stop is recorded for worker and reviewer turns only', () => {
  assertContains(
    section(adr008, '## Current resolution'),
    'worker and reviewer turns recorded Stop; see [hooks and trust](../guides/hooks-and-trust.md#a-participants-hooks-are-not-the-workspaces) and [the Codex driver](../reference/05-drivers.md#codex--codex-harness-driver--the-third-production-bus-driver). The approver evidence in [ADR-024](adr-024-approver-acceptance-in-own-worktree.md) records SessionStart. It does not establish that an approver Stop hook ran.',
  );
});

test('docs: Codex elicitation accepts only a home-configured tool-call approval', () => {
  assertContains(
    section(adr008, '## Current resolution'),
    "The holder now accepts Codex's `mcpServer/elicitation/request` only for a tool-call approval from a server configured in the participant home; other elicitations remain declined. A later live reviewer sent a bus `result` after those approvals.",
  );
});

test('docs: send requires a positive session binding', () => {
  assertContains(
    section(adr019, '## Decision'),
    'The positive session binding now gates the registered `promptobus send` command. A sender must prove the address it holds in the named task; an unbound participant record grants no send right.',
  );
});

test('docs: approver lift covers three harnesses in a separate worktree', () => {
  assertContains(
    section(adr024, '## Decision'),
    'The earlier clone-root approver lift was restricted to Claude Code. That harness restriction no longer governs: acceptance is placed in a separate worktree. The current approver lift is available on Claude Code, Cursor and Codex after a reviewer result; see [the driver contract](../reference/05-drivers.md#approver-lift-after-a-reviewer-result).',
  );
  assertContains(
    section(adr024, '## Consequences'),
    'parity now checks the exported runtime lists, both default maps and all six schema surfaces.',
  );
});

test('docs: sweep and the owner gate grant rights only by positive proof', () => {
  assertContains(
    section(adr017, '## Decision'),
    'The owner gate of `done`, `stop` and `dismiss` grants rights only on positive proof, with the ownerless-task exception stated above. The approver proof for `stop`, `dismiss` and `sweep` is described in [the CLI cleanup contract](../reference/03-cli.md#requiresweeper--who-may-sweep-a-piece).',
  );
});

test('docs: an MCP child without identity cannot send', () => {
  assertContains(
    section(adr019, '## Consequences'),
    'A participant whose harness gives its MCP child no identity cannot send. The session-record pointer used by Cursor and Codex MCP children lets the normal lift prove its binding before a harness id appears.',
    'The barrier that closed that attempt is this positive session binding, and the command is registered only on it.',
  );
});

const index = read('docs/README.md');
test('docs: the index names positive send binding and the three-harness approver worktree', () => {
  const indexRows = new Map(
    index.split('\n').flatMap((line) => {
      const row = line.match(
        /^\| \[adr\/(adr-\d{3}-[a-z0-9-]+\.md)\]\(adr\/(adr-\d{3}-[a-z0-9-]+\.md)\) \| ([^|]+) \| ([^|]+) \|$/,
      );
      return row ? [[row[1], { target: row[2], description: row[3], status: row[4] }]] : [];
    }),
  );

  assert.equal(indexRows.get('adr-019-session-address-per-task-lands.md')?.status, 'Accepted');
  assertContains(
    indexRows.get('adr-019-session-address-per-task-lands.md')?.description ?? '',
    'a positive binding gates the registered send command',
  );
  assertContains(
    indexRows.get('adr-024-approver-acceptance-in-own-worktree.md')?.description ?? '',
    'accepts in its own worktree',
    'Claude Code, Cursor and Codex',
  );
});

const protocol = read('docs/reference/04-protocol.md');
const shutdown = section(read('docs/reference/05-drivers.md'), '### Codex holder shutdown');
test('docs: Codex Stop distinguishes terminal accounting from interrupt ACK and original tool receipts', () => {
  for (const claim of [
    'An interrupt ACK is not terminal proof',
    '`ok: false`',
    '`attempted: true`',
    '`stopped: false`',
    'outside the disposable participant `CODEX_HOME`',
    'not fabricated original native tool receipts',
    'Null or synthetic negative exits remain unresolved',
    'complete final command streams still requires',
  ]) {
    assertContains(shutdown, claim);
  }
});
test('docs: native teamlead Stop retains the verified child proof before parent cleanup', () => {
  for (const claim of [
    'parent, child and session locks, in that order',
    '`alias: {task, address}`',
    'Both references must be published',
    'keeps that entry for a repeat Stop',
    'identical child proof before cleanup',
    'parent alias owns no additional private home',
  ]) {
    assertContains(shutdown, claim);
  }
});
test('docs: native teamlead relift retains prior proof until the actual generation rebinds', () => {
  for (const claim of [
    'validates the previous terminal proof',
    '`nativePendingLaunchId`',
    'actual new launch ID',
    'without inheriting `nativeStop`',
    'accepts only the reserved old or intended new generation',
    'completed Stop of the new generation retains its proof',
    'Previous receipt files remain unchanged',
  ]) {
    assertContains(shutdown, claim);
  }
});
test('docs: the package owns the warden runtime and the Host supplies launch inputs', () => {
  const wardenRuntime = compact(
    section(read('docs/guides/hooks-and-trust.md'), '## The warden state machine: what is here and what is not').split(
      '\n### ',
    )[0],
  );

  assertContains(
    wardenRuntime,
    'The shared workspace service owns one package Worker for the task loops',
    "`lib/warden.js` owns each loop; `lib/service-warden.js` retains its task entry until the loop's actual cleanup has finished.",
  );
  for (const term of [
    'fs.watch',
    'Host',
    'nodePath()',
    'busArgv',
    'environment',
    'callbacks stay in main',
    'Worker never executes the consumer entry point',
    'Only stall formatting crosses back as a typed request',
  ]) {
    assert.ok(wardenRuntime.includes(term), term);
  }
});

test('docs: EngineOptions documents injected seams and the reader version', () => {
  const engineOptions = section(protocol, '## Engine');

  for (const type of ['now?: Clock', '() => Date', 'faults?: FaultHook', 'recover?: boolean', 'cli?: string | null']) {
    assertContains(engineOptions, type);
  }
  assert.match(engineOptions, /\brecover\b[\s\S]{0,80}\btrue\b/);
  assert.match(engineOptions, /\bcli\b[\s\S]{0,100}reader\/Host version/);
  assert.match(engineOptions, /package version[\s\S]{0,60}independent/);
});

test('docs: history exposes a typed page and an opaque cursor toward older records', () => {
  const historyContract = section(protocol, '### Messages: names, order and what a read marks');

  for (const type of [
    'task?',
    'participant?',
    'limit?',
    'before?',
    'all?',
    'strict?',
    'HistoryPage',
    'entries: HistoryEntry[]',
    'cursor: string | null',
    'broken: BrokenNote[]',
  ]) {
    assertContains(historyContract, type);
  }
  assert.match(historyContract, /\bopaque\b[\s\S]{0,40}\bcursor\b[\s\S]{0,80}\bbefore\b[\s\S]{0,80}\bolder\b/);
  assert.match(historyContract, /\bnull\b[\s\S]{0,40}\bnothing older\b/);
  assert.match(historyContract, /\bold to new\b/);
  assert.match(historyContract, /all: true[\s\S]{0,60}\blimit\b/);
  assert.match(historyContract, /strict: true[\s\S]{0,80}\bunreadable\b[\s\S]{0,30}\bdirectories\b/);
});

const bbEvidence = section(protocol, '#### Manifest before reviewer launch');
const bbGuide = read('integrations/bb/README.md');
test('docs: a bespoke verification harness is refused in the orchestrate skill and every BB participant skill', () => {
  const evidenceRule =
    'Evidence of a check is the command, its exit code and the gate count in the participant report and in';
  const bespokeBan = 'Do not build a bespoke verification harness.';
  const packetBan = 'wrapper scripts, receipt files, hash manifests or frozen review packets';
  const closingRule = "A task's closing criteria must be checkable on the current machine.";
  const childCard = 'moves to a child card, and the parent closes on the checkable part.';
  const bbParticipants = [
    'promptobus-worker',
    'promptobus-reviewer',
    'promptobus-approver',
    'promptobus-orchestrator',
    'promptobus-teamlead',
    'promptobus-reporter',
  ];
  const workerProtocol = section(read('skills/orchestrate/SKILL.md'), '## Worker protocol');

  for (const text of [
    workerProtocol,
    readSource('lib/prompts/bb.js'),
    ...bbParticipants.map((name) => read(`integrations/bb/skills/${name}/SKILL.md`)),
  ]) {
    assertContains(text, evidenceRule, bespokeBan, packetBan, closingRule, childCard);
  }
  assertContains(
    workerProtocol,
    'The orchestrator does not add wrapper scripts, receipt files, hash manifests or frozen review packets.',
    'They are not a bespoke verification harness',
    'commands/evidence-prepare.js',
  );
  assertContains(
    protocol,
    'A bespoke verification harness is not that evidence',
    'The orchestrator does not add wrapper scripts, receipt files, hash manifests or frozen review packets.',
    "The package's own BB evidence recipe stays.",
  );
  assertContains(read('README.md'), 'a bespoke verification harness is not evidence');
  assertContains(read('integrations/bb/README.md'), bespokeBan);
  assertContains(read('lib/prompts/README.md'), 'bespoke verification harness');
  assertContains(read('CHANGELOG.md'), 'bespoke verification harness');
});
test('docs: BB evidence preparation follows terminal launcher capture before the first check', () => {
  for (const text of [bbEvidence, bbGuide, read('skills/orchestrate/SKILL.md')]) {
    assertContains(
      text,
      'before the first relevant mechanical check',
      'commands/record-command.js',
      'commands/command-runner.js',
      'commands/evidence-prepare.js',
    );
  }
  assertContains(bbEvidence, 'An inner receipt with `complete: true` alone does not prove launcher finalization.');
  for (const text of [bbEvidence, bbGuide]) {
    assertContains(text, 'Run the outer recorder from the exact granted command cwd');
  }
  assertContains(bbEvidence, 'The constructor does not run commands or suites.');
});
test('docs: compact BB review keeps selected history outside current gate counts', () => {
  for (const text of [bbEvidence, bbGuide]) {
    assertContains(text, 'support', 'zero current gates', 'required prior findings and failures', 'unchanged suite');
  }
  assertContains(
    bbEvidence,
    'The support selection is covered by the exact owner declaration hash.',
    'This does not establish O(current) total I/O or a cache or savings claim.',
  );
});
test('docs: resource isolation permits ordinary suites and preserves explicit cooperative conflicts', () => {
  assertContains(
    section(read('skills/orchestrate/SKILL.md'), '## Machine lease'),
    'ordinary full suites and gates need no global machine lease',
  );
  assertContains(
    section(read('docs/reference/01-overview.md'), '## Machine lease'),
    'Full suites and gates require no global lease by default.',
  );
  assertContains(
    section(read('docs/reference/03-cli.md'), '## Lease'),
    'The lease coordinates cooperating callers; it is not command authorization or a host scheduler.',
  );
  assertContains(
    section(adr('018', 'the-bus-leases-the-machine-for-measurements'), '## Decision'),
    'Current execution authority is revalidated after waiting; a launch-time snapshot is insufficient.',
  );
});
test('docs: task close fences new intents and preserves committed fan-out and adopted artifacts', () => {
  const fanout = section(protocol, '## Fan-out');

  assertContains(
    fanout,
    'Close and new message commit serialize under the same task lock.',
    'If close commits first, both send variants refuse with typed `task-closed` before reserving an ID or creating an intent.',
    'Published artifact metadata, blobs and adapter file links remain on that refusal because another committed message or intent may already reference them.',
    'A committed intent may finish fan-out and recover on a done task.',
  );
});
test('docs: former stores require the pinned upgrade while current malformed records keep their verdicts', () => {
  const upgrade = section(read('docs/reference/01-overview.md'), '### Upgrading a former store');

  assertContains(
    upgrade,
    'use the pinned `promptobus` GitHub release `v0.28.0`',
    'including an explicitly named arbitrary home',
    'It is not forensic detection of every damaged directory.',
    'an explicit `schemaVersion` retains its existing validator verdict.',
    'A completed `migrated.json` or preserved `migration-broken/` alone does not block a current store.',
  );
});

test('docs: publication holds the blob lock and piece sweep removes the worktree and the branch', () => {
  const storeLayout = section(protocol, '## Store layout');

  assertContains(
    storeLayout,
    '`.lock-blobs/` separately guards artifact payload publication and metadata.',
    'A piece sweep removes the worktree and the branch.',
  );
  assert.ok(!storeLayout.includes('sweep reachability'));
  assert.ok(!storeLayout.includes('the piece sweep both ask it'));
  assert.ok(!storeLayout.includes("the only later change to the set is the sweep's own removals"));
});

const retention = section(protocol, '### Artifacts: how a file becomes a message attachment');
test('docs: artifact retention leaves records on sweep and removes the journal from done', () => {
  assertContains(
    retention,
    "The same payload under two names yields two metadata records and one immutable blob. Retention is separate: `done` removes a whole closed task and its blobs once that task is older than the age threshold, while `sweep` leaves an accepted sender's artifact records, `files/` entries and blobs on the task journal. `blobNamed` still answers whether any metadata record or other hard link names a payload. See [the CLI cleanup contract](03-cli.md#sweep--clean-up-after-one-accepted-piece).",
  );
});

const claim = section(protocol, '## Claim').split('\n### ')[0];
test('docs: claim distinguishes enforced identity checks from owner liveness', () => {
  assertContains(
    claim,
    "`promptobus_mailbox` with `claim: true` rebinds a task's orchestrator mailbox to the calling session. The tool requires the orchestrator address, a session identity and a recorded owner; `claimOwnership` in `lib/store.js` then replaces that owner under the task lock. It does not check whether the previous owner is live. The caller must establish that the previous session has ended before takeover; this is a precondition on the caller, not an enforced liveness gate.",
  );
});

const cli = read('docs/reference/03-cli.md');
test('docs: sweepArtifacts prints nothing and retention removes the journal directory', () => {
  const artifactPlan = section(cli, '### `artifactPlan` — the blobs and files of one piece');
  const sweepArtifacts = section(cli, '### `sweepArtifacts` — the removals of one piece, under the publication lock');

  assertContains(
    sweepArtifacts,
    '`sweep` does not call this. The function prints nothing: it returns counts.',
    'Retention removes the whole journal directory once the task is past the age threshold.',
  );
  assertContains(artifactPlan, 'An entry whose inode does not match is left in place.');
  assertContains(
    section(cli, '## Status, done, sweep, dismiss, history'),
    'The dry run names each task, its size and its artifact count, and its delete line is `done --task <id> --older-than <days> --yes`.',
  );
  assert.ok(!artifactPlan.includes('named out loud'));
  assert.ok(!artifactPlan.includes('surface as a line'));
  assert.ok(!sweepArtifacts.includes('names the two states it left in place'));
  assert.ok(!sweepArtifacts.includes("journal retention's reading"));
  assert.ok(!sweepArtifacts.includes('said out loud'));
});
const drivers = read('docs/reference/05-drivers.md');
test('docs: the package ships native drivers behind a harness-neutral core contract', () => {
  const driverContract = compact(section(drivers, '### The driver contract'));

  assert.match(driverContract, /\bpackage\b.{0,60}\b(?:ships|provides)\b.{0,60}\bdrivers\b/i);
  for (const term of [
    'lib/drivers.js',
    'src/driver.ts',
    'harness-neutral',
    'Host',
    'resolveToolBin',
    'Host-specific overrides',
    '02-host.md#tool-binaries',
    '02-host.md#the-standalone-host',
    'declared tool name',
  ]) {
    assert.ok(driverContract.includes(term), term);
  }
});
const spawn = section(cli, '## Spawn');
test('docs: Codex home inventory includes conditional hooks and auth', () => {
  const codexPhrases = section(drivers, '### Codex: the phrases a participant is addressed by');

  assertContains(
    spawn,
    'The lift writes an `auth.json` snapshot at mode 0600 when present, with the subscription refresh token removed; a missing copy is reported and an environment API key can still authenticate. A linked worktree with a planned guard hook also receives `hooks.json` in this home, while an ordinary working directory keeps the hook in its own `.codex/`.',
  );
  assertContains(
    codexPhrases,
    'The lift writes an `auth.json` snapshot at mode 0600 when it exists, with the subscription refresh token removed; a missing file is reported and an API key in the environment can still authenticate the participant.',
    "A linked worktree with a planned guard hooks file also gets `hooks.json` in the participant home at lift. Codex otherwise resolves the project's hooks file in the main checkout, which the lift does not trust. A directory that is not a linked worktree keeps its planned hook file in its own `.codex/`.",
  );
  assertContains(
    decision(adr008, '1B', '2B'),
    'An `auth.json` snapshot is written at mode 0600 when present, with the subscription refresh token removed. A linked worktree with a planned guard hooks file also gets `hooks.json` in this home; other working directories keep that file in their own `.codex/`.',
  );
});

test("docs: a Claude Code lift binds the session's own id at its handshake through a session-record pointer", () => {
  const sessionIdentity = section(read('docs/reference/02-host.md'), '## Session identity');
  const afterLift = section(cli, '### The session id after a lift');

  assertContains(
    sessionIdentity,
    "**Claude Code's pointer proves a binding, not an identity.**",
    'The first proven handshake binds and nothing rebinds after it',
    '**The order the pointer relies on was measured, not assumed.**',
  );
  assertContains(
    afterLift,
    '**The post-launch persist keeps a handshake binding and checks it against the harness alone.**',
    '`claude --bg` 2.1.284 ignores that flag',
  );
});

test('docs: Codex thread/start overrides match the holder and role boundary', () => {
  const workerConfig = threadStartConfig({ role: 'worker', effort: 'high' });
  const teamleadConfig = threadStartConfig({ role: 'teamlead' });
  const holder = section(cli, '## The Codex holder');

  const transports = section(
    drivers,
    '#### The two `mcp_servers` transports, and the field that kills the config load',
  );

  assert.deepEqual(workerConfig, { bypass_hook_trust: true, model_reasoning_effort: 'high' });
  assert.deepEqual(teamleadConfig, { bypass_hook_trust: true, 'features.hooks': false });
  assertContains(
    holder,
    '`ThreadStartParams.config` always carries `bypass_hook_trust = true`, the hook-trust override for app-server threads. It adds `model_reasoning_effort` when the lift names an effort; the first `turn/start` also carries that effort. A Codex install-root role (teamlead, reporter or orchestrator) also carries `features.hooks = false`, which disables project hook discovery even if project config enables it; admission itself depends on the registered driver’s role and managed HTTP operations independently of this branch ([Spawn](#spawn)).',
  );
  assertContains(
    transports,
    '`ThreadStartParams.config` is built by `threadStartConfig`: it always sets `bypass_hook_trust = true` for app-server hook trust, adds `model_reasoning_effort` when the lift names an effort, and sets `features.hooks = false` on Codex install-root roles (teamlead, reporter and orchestrator). Admission itself depends on the registered driver’s role and managed HTTP operations independently of that branch ([03-cli § Spawn](03-cli.md#spawn)). The MCP set remains in the home, not in this request.',
  );
  assertContains(
    decision(adr008, '2B', '3C'),
    '`ThreadStartParams.config` always carries `bypass_hook_trust`, optionally carries `model_reasoning_effort`, and a Codex install-root role (teamlead, reporter or orchestrator) adds `features.hooks = false`. Admission itself depends on the registered driver’s role and managed HTTP operations independently of that branch; the current overrides are listed in [the Codex holder](../reference/03-cli.md#the-codex-holder).',
  );
});

test('docs: the generate dry-run rule does not read as the trustedHooks rule', () => {
  assertContains(
    spawn,
    "the run reads it from the **worktree**, which is what the participant will see, so the two can disagree and the worktree decides. The same file lists, in `trustedHooks`, the project hook commands a Codex or Cursor lift keeps beside its guard, and that field is read where the hooks file it judges is: the main checkout's working file for Codex, the worktree's index for Cursor",
  );
});

const installGuide = read('docs/guides/install.md');
const orchestrateSkill = read('skills/orchestrate/SKILL.md');
test('docs: native attachments and reviewer checkpoint calls match the declared tools', () => {
  const participantTools = section(orchestrateSkill, '## Tools');
  const declarations = mcpTools(SHIPPED_REGISTRY);
  const sampleSubject = { assignmentAfterId: 'assignment', head: 'head', base: 'base', diffSha256: 'digest' };
  const examples = [...participantTools.matchAll(/^promptobus_(send|task) (\{".+\})$/gm)].map(([, tool, json]) => ({
    tool: `promptobus_${tool}`,
    input: JSON.parse(json.replace('SUBJECT', JSON.stringify(sampleSubject))),
  }));
  const ajv = new Ajv();

  assert.equal(examples.length, 3);
  for (const { tool, input } of examples) {
    const declaration = declarations.find((d) => d.name === tool);
    assert.ok(declaration, tool);
    assert.ok(ajv.validate(declaration.inputSchema, input), tool + ' ' + ajv.errorsText());
  }
  assert.ok(
    examples.some(({ tool, input }) => tool === 'promptobus_send' && input.type === 'artifact' && input.artifactPath),
  );
  assert.ok(examples.some(({ tool, input }) => tool === 'promptobus_task' && input.checkpointDiff));
  assert.ok(
    examples.some(
      ({ tool, input }) =>
        tool === 'promptobus_send' &&
        input.to === 'orchestrator' &&
        input.type === 'artifact' &&
        input.artifact?.content &&
        input.artifact.subject.diffSha256 === sampleSubject.diffSha256,
    ),
  );
  assertContains(participantTools, '1,000,000 UTF-8 bytes', 'send a separate terminal `result`');
  assert.ok(!has(participantTools, 'an `artifact` without `artifactPath`'));
});
const handoff = section(orchestrateSkill, '## Root thread handoff');
test('docs: root rotation checkpoints the run before a fresh conversation', () => {
  assertContains(
    handoff,
    "after the agreed batch of tasks or when the owner's context threshold is reached",
    "Write a new handoff file in the root task's `files/`",
    'opens a new conversation with the handoff, not the old transcript',
  );
});
test('docs: no outgoing exit before a continuation route and participant owner are agreed', () => {
  assertContains(
    handoff,
    'After checkpointing, agree with the owner on the continuation route and who remains responsible for the original task and its participants. Only then may the outgoing session exit',
    'Without that agreement, stay at the checkpoint without dispatching',
  );
});
test('docs: fresh root succession requires exact consent and cannot transfer a managed launch', () => {
  assertContains(
    handoff,
    'explicit owner approval for the exact active root task and the full outgoing and incoming session IDs',
    'Verify the old session has ended',
    '`lead --resume --task <id>` recovers the same native thread and history',
    'Mail, participants and Stop receipts stay on the original task',
  );
});
test('docs: ordinary claim checks resolved authority and host exit before transfer', () => {
  assertContains(
    handoff,
    'one authorized claimant',
    'verify the workspace and store, recorded owner, incoming harness identity and effective mailbox for this call',
    'neither an idle turn nor a missing or refused wake proves exit',
    'Only where the installed dispatcher supports the registered-peer exception',
    'an explicitly declared `orchestrator` select the named root for claim from its own exact-session linked peer',
    'The exception applies only to explicit claim. Ordinary reads follow current bindings: while the session holds only the peer they select the peer; after a successful claim they may select the orchestrator',
  );
});
test('docs: an uncertain claim result requires reconciliation, not replay', () => {
  assertContains(
    handoff,
    'changes ownership and binding and takes unread mail into history before replying',
    'Preserve returned headers and IDs',
    'On a lost or mismatched reply, do not retry or probe with an ordinary mailbox read: it could consume new root mail',
    "Reconcile ownership and binding through authorized non-consuming inspection; compare saved IDs with the named task's `history`, which does not mark mail read",
  );
});
const wholeRunPause = section(orchestrateSkill, '## Planned whole-run pause');
const pauseAtLimit = section(wholeRunPause, "### Pause at the owner's limit threshold");
const continueAfterReset = section(wholeRunPause, '### Continue after the reset');
test('docs: a planned whole-run pause checkpoints each task before the limit reset', () => {
  assertContains(
    pauseAtLimit,
    'The owner sets the threshold',
    'is one input, not a trigger',
    'Send `pause` as `status` mail with `promptobus_send`, one per teamlead',
    'Before ending the turn, each participating address saves a state file in `files/` of its own task.',
    'Set a one-shot timer for the reset',
    'A checkpoint, an idle turn and a timer are not Stop or drain evidence.',
  );
});
test('docs: pause and continue correlate status without waking an orchestrator or requiring reporter mail', () => {
  assertContains(
    pauseAtLimit,
    'Use `status` both ways for `pause` and `continue`. Do not use `question` or `answer` for this exchange: it must not create a new question or close an unrelated one.',
    'Acknowledge with `status` citing the original message ID',
  );
  assertContains(
    continueAfterReset,
    'send `continue` as `status` and check for a `status` acknowledgment citing that `continue` message ID',
  );
  assertContains(
    pauseAtLimit,
    "Status-only mail does not wake the root or a teamlead's child `orchestrator` mailbox.",
    'reads `promptobus_mailbox` in its own task and matches acknowledgments by sender and the outbound message ID.',
    'leave that participant unconfirmed',
    'The reporter cannot send mail: do not ask it to acknowledge either `pause` or `continue`.',
    "The root records the reporter's observed status separately, with any unknowns, not as an acknowledgment.",
    'A read-only reviewer sends its state as `status` for its coordinator to save in that task, without gaining write access.',
  );
  assertContains(spawn, 'Pause and continue use `status` mail both ways with acknowledgments matched by message ID.');
});
test('docs: continuation uses the same teamlead address and all three inputs without bypassing authority', () => {
  assertContains(
    continueAfterReset,
    'promptobus spawn --teamlead --brief <continuation-file> --task <root> --slug <existing-slug>',
    '- the original brief',
    "- the previous teamlead's state file in that child's `files/`",
    '- the unread mail for that teamlead in the linked root and child mailbox slots',
    'Codex relift still requires the previous retained terminal proof.',
    'public relift under that condition and real Claude reconnect behavior are unverified.',
    'A relift starts a new session, not the old conversation.',
    'The child health line is scoped to the accepted generation, not inherited from its predecessor.',
    'A startup health line does not prove binding, delivery or Stop.',
    'Synthetic reconnect checks exercise generation and identity fences; they do not establish a live Claude reconnect or public relift with an unreadable registry.',
  );
  assertContains(spawn, 'Top-level `promptobus --help` lists this syntax');
  assertContains(read('README.md'), 'skills/orchestrate/SKILL.md#planned-whole-run-pause');
});
test('docs: managed root self-Stop acknowledgement is pending until retained proof', () => {
  assertContains(
    orchestrateSkill,
    'A managed Codex root stopping itself receives a pending acknowledgement:',
    'check the retained Stop proof from another authorized session',
  );
});
test('skills: Stop retires a session record only after confirmation, without changing ownership or watch', () => {
  assertContains(
    orchestrateSkill,
    'Only confirmed Stop retires its disposable session record; the task, participant and mailbox stay.',
    'Across harnesses, an unresolved Stop retains the session record.',
  );
  assert.ok(!has(orchestrateSkill, "closes one participant's session and retires the harness's record of it"));
  assertContains(
    orchestrateSkill,
    '`dismiss <address>` only stops watching.',
    "The task mailbox owner or an approver of this task in its own recorded session may call these; `done` is the owner's alone",
  );
});
test('docs: live-cap admission applies across strategies and explicit model choices', () => {
  assertContains(orchestrateSkill, 'live-cap admission enforces it for every strategy and explicit model choice');
});
test('docs: Stop decision and driver contract distinguish pending self-Stop from confirmation', () => {
  assertContains(
    read('docs/adr/adr-012-stopping-one-participant-is-a-verb-of-its-own.md'),
    'A managed orchestrator is eligible',
    'own Stop receives a pending acknowledgement',
  );
  assertContains(
    read('README.md'),
    'Self-Stop can be pending. Unconfirmed Stop retains the record. Confirmed Stop retires the disposable session record.',
  );
  assertContains(
    cli,
    'Unconfirmed synchronous Stop returns exit 1 and retains the record. Confirmed Stop retires the disposable session record',
  );
  assertContains(read('docs/reference/05-drivers.md'), '`Driver.stopSelf(ref)` is optional:');
});
test('docs: every description of the lift order runs the generator after the dependency install', () => {
  assertContains(
    spawn,
    'It runs **after the dependency install**, so a generator may run a tool the repository pins in its own lock',
  );
  assertContains(installGuide, '`spawn` runs it in the fresh worktree after the checkout and after `npm ci`');
  assertContains(orchestrateSkill, 'dependency installation runs first and the repository generator after it');
  assertContains(
    drivers,
    'Dependencies are installed from package-lock.json, then a declared repository generator runs',
  );
  assertContains(
    adr024,
    "A fresh approver worktree runs its dependency install and then the repository's declared generator before launch files.",
  );
  assert.ok(
    ![spawn, installGuide, orchestrateSkill, drivers, adr024].some((text) =>
      /generator runs before dependency|runs \*\*before\*\* dependencies|before dependencies are installed|declared generator and dependency install/.test(
        compact(text),
      ),
    ),
  );
});

test("docs: the generator's outcome names a refused install, a tracked change and the lock it does not produce", () => {
  assertContains(
    spawn,
    'A refused install does not skip the generator, and the same upward resolution can then hand it the enclosing copy and a success; so can a repository without a lock, where nothing is installed. When the install refused, or the worktree has no `node_modules` when the generator starts, the preamble says which of the two it observed',
    'A generator that fails after a refused install tells the participant to get `npm ci` working first.',
    'The note depends on the worktree, not on the generator: one that uses no dependencies, such as `npx --yes <remote tool>`, still gets it when the worktree has no `node_modules`.',
    'When git does not answer, what the generator left is reported as not checked rather than as clean.',
    '`generate` is not a manifest producer, and a `package.json` or `package-lock.json` it writes gets no install.',
    'A tracked file the generator changed is reported apart: `.gitignore` cannot cure it',
  );
  assert.ok(
    !has(
      read('CHANGELOG.md'),
      'a generator that needs the dependencies fails as well, and the lift prints both warnings',
    ),
  );
});

const agentsDoc = read('AGENTS.md');
const contributingDoc = read('docs/guides/contributing.md');
test('docs: changing harness requires a fresh owned approver subject, not changing the old participant', () => {
  const approverRecovery = section(cli, '### Approver harness recovery');

  assertContains(
    approverRecovery,
    'An existing approver keeps its original harness even after it stops.',
    'refused before native launch; that refusal is not evidence of a model or native outage.',
    'Repeat-reviewer rebind rules do not apply to approvers.',
    'explicit owner authorization for a fresh owned subject for the same card, fresh results for that subject, and the intended harness selected on its first approver lift.',
    'The exact end-to-end recovery sequence is not verified here.',
    'Do not edit, claim or relift the old approver on a different harness.',
    'Evidence from the fresh subject cannot serve as Stop proof for the old generation.',
  );
});
test('docs: worktrees restore the root adapters and install both BB packages before source quality checks', () => {
  const setup = contributingDoc.split('\n## ')[0].split('\n').map(compact);
  for (const dir of ['integrations/bb', 'integrations/bb-native-observer']) {
    const install = `npm ci --prefix ${dir}`;
    assert.ok(setup.includes(install), `missing checkout setup command: ${install}`);
    assert.ok(JSON.parse(read(`${dir}/package-lock.json`)).packages[''], `missing lockfile root for ${dir}`);
  }
  const bb = section(read('integrations/bb/README.md'), '## Local task entry point');
  assert.match(bb, /^npm --prefix integrations\/bb ci$/m);
});
test('docs: this checkout restores its generated adapters with the command its promptobus.json declares', () => {
  const { generate } = JSON.parse(read('promptobus.json'));
  assert.deepEqual(generate, ['npx', '--no-install', 'backslop', 'init']);
  assert.equal(JSON.parse(read('backslop.json')).cli, generate.slice(0, -1).join(' '));
  assert.equal(read('CLAUDE.md').trim(), '@AGENTS.md');
  for (const [file, text] of [
    ['AGENTS.md', agentsDoc.slice(agentsDoc.indexOf('<!-- backslop:end -->'))],
    ['docs/guides/contributing.md', contributingDoc.split('\n## ')[0]],
  ]) {
    const setup = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes('`npm ci`'));
    assert.ok(setup, `${file}: missing npm ci`);
    const commands = [...setup.matchAll(/`([^`]+)`/g)].map((match) => compact(match[1]));
    const init = generate.join(' ');
    assert.ok(commands.indexOf(init) > commands.indexOf('npm ci'), `${file}: expected npm ci then ${init}`);
  }
});

const addresses = section(protocol, '## Addresses');
const teamleadSkill = section(read('skills/orchestrate/SKILL.md'), '## Teamleads and siblings');
test('docs: stopped Codex teamlead recovery closes the claimed child before the root and keeps Stop proof', () => {
  for (const text of [spawn, teamleadSkill]) {
    assertContains(
      text,
      "The closed child and the teamlead's matching retained Stop proof permit root close after the claim.",
      'promptobus_mailbox { claim: true, task: <child> }',
      'done --task <child>',
      'done --task <root>',
      'Claiming a live mailbox does not prove Stop.',
    );
  }
  assertContains(read('README.md'), 'root `done` accepts the matching retained Stop proof.');
});
test('docs: a teamlead has one mailbox over its child and root slots, and no drain is documented', () => {
  assertContains(
    addresses,
    '**A participant has one mailbox, and its addresses in tasks are address aliases of it**',
    "| `orchestrator` of a root task | `teamlead:<slug>` | all seven | lands in the root slot `teamlead-<slug>`, part of the teamlead's one mailbox |",
    "| `orchestrator` of a child task | `root:<root slug>` of that task | all seven | delivery enters the root's `orchestrator` mailbox as the bound `teamlead:<slug>` |",
  );
  assertContains(
    spawn,
    "The teamlead has one mailbox: the slot of its child task's `orchestrator` and the slot of `teamlead:<slug>` in the root",
  );
  assert.ok(!has(spawn, 're-delivers before it marks read'));
  assertContains(
    teamleadSkill,
    "A teamlead has one mailbox: its child task's `orchestrator` slot and its root `teamlead:<slug>` slot, read as one.",
  );
  assert.ok(
    JSON.parse(read('schemas/bus/message.schema.json')).properties.originTask.description.includes(
      "the root whose orchestrator's mail was delivered into this child task",
    ),
  );
  assertContains(
    adr('028', 'participant-mailbox'),
    '1A, 2C, 3A, 4A, 5B, 6A, 7B and 8A, approved by the owner on 2026-10-04.',
  );
  assertContains(adr('026', 'teamlead-one-mailbox'), '1A and 2B, decided by the owner on 2026-10-03.');
});
test("docs: the Codex teamlead's two entries read one mailbox, and ADR-028 states the gate and handover order the code has", () => {
  assertContains(
    drivers,
    'Root and sibling mail to `teamlead:<slug>` land in the root slot, both MCP entries read the one participant mailbox, and the root entry still sends as `teamlead:<slug>`',
  );
  assert.ok(!has(drivers, "Root mail reaches the child entry's mailbox"));
  assertContains(
    adr('028', 'participant-mailbox'),
    'a call that resolves to an address alias is gated at its primary address',
    '`registerWake` checks the binding of the record the handover names, then resolves the address alias and writes at the primary',
  );
});
test('docs: 01-overview § join says an address alias is judged at its primary, by join and by the Stop guard', () => {
  assertContains(
    section(
      read('docs/reference/01-overview.md'),
      '### `join` — entering a task: hand over the contact point and lift a listener',
    ),
    "An address alias is judged at its primary address, by `join` and by the Stop guard alike: a session that does not own the child's `orchestrator`, or names none, hands over nothing and marks no turn.",
  );
});
test('docs: done refuses live native Codex work, the managed owner and a Codex reporter included', () => {
  assertContains(
    cli,
    '`done --task <id>` refuses while the managed owner or another native Codex participant lacks confirmed Stop, `--keep-sessions` included.',
  );
  assert.ok(!has(cli, 'stops the managed owner alongside other managed participants'));
  assertContains(
    cli,
    'A Codex reporter needs confirmed Stop before that `done`, as every native Codex participant does.',
  );
  assert.ok(!has(cli, 'stops the reporter with the other managed sessions'));
});
test('docs: Codex Stop sends no signal fallback, and managed-root resume is guarded by process liveness', () => {
  assertContains(
    cli,
    'that `stop` asks the holder to shut down within one deadline, retires the record only after terminal command accounting and sends no signal fallback',
  );
  assert.ok(!has(cli, 'sends `SIGKILL` to the process GROUP of the holder pid'));
  assertContains(cli, 'A retained managed root whose holder and app-server have both exited can use `lead --resume`;');
  assert.ok(!has(cli, 'confirm Stop before `lead --resume`'));
  assertContains(drivers, 'with the same native identity once its holder and app-server have both exited.');
  assert.ok(!has(drivers, 'with the same native identity after confirmed Stop.'));
});
const readme = read('README.md');
test('docs: managed resume keeps the owner and requires retained OpenCode and Claude Code history', () => {
  const leadDocs = section(cli, '## Lead');

  assertContains(
    readme,
    'Resume an active retained managed root with its original native history; live or closed owners refuse',
  );
  assertContains(leadDocs, 'Resume uses the recorded driver and refuses a different one.');
  assertContains(readme, 'Resume needs the original session and database.');
  assertContains(leadDocs, 'The previous launcher and server must have exited. A missing session refuses recovery.');
  assertContains(readme, 'Resume checks the retained conversation. This path has fixture coverage only.');
  assertContains(
    leadDocs,
    'after the launcher and native process have exited. A missing transcript or a different account store blocks the launch.',
  );
});

test('docs: the README resumes a managed root after its processes exit and names the native observer package', () => {
  assertContains(
    readme,
    'A retained managed Codex root whose holder and app-server have both exited uses `lead --resume` to start a new app-server only when its current-version native binding and captured process births are retained.',
    'Legacy birthless records refuse without migration or state deletion.',
  );
  assert.ok(!has(readme, 'uses `lead --resume` after confirmed Stop'));
  assertContains(
    readme,
    'A second optional package, `integrations/bb-native-observer/`, is a read-only BB dashboard for native Promptobus tasks.',
  );
});
const soloReviewSkill = read('skills/solo-review/SKILL.md');
test('skills: one wording rule for messages to the person, and the asks link to it', () => {
  assert.equal((orchestrateSkill.match(/^## Messages to the person$/gm) || []).length, 1);
  assertContains(
    section(orchestrateSkill, '## Messages to the person'),
    "A message to the person — your question, your status report, or the reporter's answer — is read with the queue, the run and your context closed.",
    'it says what is asked, why, and what each answer changes',
    'Use no term or abbreviation you introduced yourself',
    'never reach the person without a plain description of the work',
    'A definition new to the person is used only after they confirm it.',
    'Name a task by its number and its title, never by the number alone: the title goes with the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone.',
  );
  assertContains(orchestrateSkill, 'Word that question as [Messages to the person](#messages-to-the-person) says.');
  assertContains(
    section(orchestrateSkill, '## Choosing a flat task or a tree'),
    'Word each ask as [Messages to the person](#messages-to-the-person) says.',
  );
  assertContains(
    section(orchestrateSkill, '### The strategy envelope'),
    'Word that agreement as [Messages to the person](#messages-to-the-person) says.',
    'Ask, in the words [Messages to the person](#messages-to-the-person) gives;',
  );
  assertContains(
    section(orchestrateSkill, '## Reporter for the person'),
    'Word that answer as [Messages to the person](#messages-to-the-person) says.',
  );
  assert.ok(!has(section(orchestrateSkill, '## Choosing a flat task or a tree'), 'what each answer changes'));
  assert.ok(!has(section(orchestrateSkill, '### The strategy envelope'), 'what each answer changes'));
  assert.ok(!has(section(orchestrateSkill, '## Reporter for the person'), 'what each answer changes'));
  assertContains(
    section(read('docs/reference/03-cli.md'), '## Spawn'),
    'The same skill words every message to the person once, in [Messages to the person](../../skills/orchestrate/SKILL.md#messages-to-the-person).',
  );
  assertContains(read('README.md'), 'one wording rule for a message to the person');
  assertContains(
    section(section(read('CHANGELOG.md'), '## [0.31.0] — 2026-10-29'), '### Changed'),
    'The orchestration skill words every message to the person once.',
  );
});
test('skills: shipped guidance requires confirmed native Stop before done and a fresh lift after changed owner access', () => {
  assertContains(
    orchestrateSkill,
    '`done` refuses while the managed root or another native Codex participant lacks confirmed Stop.',
    'Before each model input, the holder refuses changed owner access and requires a fresh lift; restoring the old file does not clear the refusal.',
  );
  assert.ok(!has(orchestrateSkill, 'the holder reloads fresh access from the original owner account'));
  assertContains(
    orchestrateSkill,
    'first refusing while any native Codex participant lacks confirmed Stop (`--keep-sessions` included)',
    'An unresolved Codex Stop keeps the record and private home.',
  );
  assertContains(
    soloReviewSkill,
    'For a Codex reviewer the order is required: `done` refuses while a native Codex participant lacks confirmed Stop.',
  );
  assert.ok(!has(soloReviewSkill, 'The two halves are independent'));
});
const changelog = read('CHANGELOG.md');
test('docs: native board release notes distinguish recorded and inferred final columns', () => {
  const boardRelease = section(changelog, '## [0.34.0] — 2026-11-20');

  assertContains(boardRelease, 'Next step unconfirmed for a recorded pipeline and Done for an inferred pipeline');
  assert.ok(!has(boardRelease, 'columns per pipeline step plus Done'));
});

test('docs: the 0.30.0 CHANGELOG lists the done and owner-access behaviour changes under Changed', () => {
  const releaseChanged = section(section(changelog, '## [0.30.0] — 2026-10-27'), '### Changed');

  assertContains(
    releaseChanged,
    '`done` no longer stops native Codex participants. Stop each one with `promptobus stop <address>` first',
    'Refuse changed Codex owner access before another model input and require a fresh lift.',
  );
});
const suiteIsolation = section(contributingDoc, '## Suite isolation');
test('docs: sealed PATH lists the REACHABLE_BINARIES inventory', () => {
  const documentedPath = compact(suiteIsolation).match(/`REACHABLE_BINARIES`[^:]*: ((?:`[^`]+`, )*`[^`]+`)\./)?.[1];
  const expectedPath = REACHABLE_BINARIES.map((name) => `\`${name}\``).join(', ');

  assert.equal(documentedPath, expectedPath);
});
test('docs: a fetch-then-send pause waits for the delivery mark, and a hold stays a sleep', () => {
  assertContains(
    suiteIsolation,
    'only on the pause that sits between that fetch and the send',
    'A scripted pause that must hold the turn, `{ wait: ms }`, stays a sleep for the whole interval',
    'A fixed sleep of one warden tick between the fetch and the send was late when the machine was loaded',
    'A lifecycle file that reads the task journal or a thread file another process writes retries a torn or missing read.',
  );
  assertContains(
    read('docs/guides/hooks-and-trust.md'),
    'The fetch-then-send pause in the scripted end-to-end turn polls the health file until `deliveredAt` is newer than it was at the fetch, then sends.',
    'A pause that holds the turn stays a sleep for its whole interval.',
  );
  assertContains(
    read('README.md'),
    "The pause between a mailbox fetch and the following send waits for the warden's `deliveredAt` mark instead of sleeping a fixed interval.",
    'A pause that holds the turn stays a sleep.',
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.31.0] — 2026-10-29'),
    "The pause between a mailbox fetch and the following send waits for the warden's delivery mark instead of sleeping one tick",
  );
});
test('docs: a probe that parses a file another process writes reads it through readCompleteJson', () => {
  assertContains(
    suiteIsolation,
    'must not let a half-written file throw out of the wait: `readCompleteJson` in `test/harness.mjs` reads a missing or unfinished file as `null` so the wait retries, while a bare `JSON.parse` in the probe aborts the whole suite file',
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'Live suites no longer abort when they read a half-written marker file under',
  );
});
test('docs: a fixture that starts a copy of the Node executable copies it with copyNodeExecutable', () => {
  assertContains(
    suiteIsolation,
    'A fixture that starts a copy of the Node executable copies it with `copyNodeExecutable`',
    "puts a symlink beside the copy to each one it finds in the executable's own rpath directories",
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'linked against a shared libnode, such as Homebrew',
  );
});
test('docs: a stand that kills its participants waits for them to die by the clock', () => {
  assertContains(
    suiteIsolation,
    'sends SIGTERM to every participant and then waits for all of them to exit, up to `timeoutMs` in total, ten seconds by default',
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'The stub stand waits for killed participants to exit for up to ten seconds',
  );
});
test('docs: a window fixed in milliseconds is stretched by the load of the machine', () => {
  assertContains(
    suiteIsolation,
    '`loadScale()` in [test/sandbox.mjs](../../test/sandbox.mjs) starts a child that burns 40 ms of CPU time and reports how long that took on the clock',
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'stretch their fixed deadlines and waits by the measured load of the machine',
  );
});
test('docs: the observer board has a Done column only for an inferred pipeline', () => {
  const observerReadme = read(`${observerRoot}/README.md`);

  assertContains(
    observerReadme,
    'Only a run without a recorded pipeline, where the order is inferred, has a **Done** column',
    'go under **Next step unconfirmed**, not Done.',
  );
  assert.ok(!has(observerReadme, 'A piece every step has reported on is in **Done**.'));
  assertContains(
    hostReference,
    'An inferred pipeline ends in **Done**.',
    'For a recorded startup order, the final column is **Next step unconfirmed**.',
  );
  assert.ok(!has(hostReference, 'a column per pipeline step plus Done'));
  assertContains(read(`${observerRoot}/dashboard.ts`), "label: run.startSteps ? 'Next step unconfirmed' : 'Done'");
});

test('docs: models probes by default in the orchestrate skill, abandon refuses a BB task, and the sweep ADR keeps artifacts', () => {
  assertContains(
    orchestrateSkill,
    '[--refresh | --no-probe] [--json]',
    'It probes the harnesses by default and updates the availability cache; `--no-probe` reads the cached readings only.',
  );
  assert.ok(!has(orchestrateSkill, 'It reads the availability cache; `--refresh` probes the harnesses instead.'));
  assertContains(
    read('docs/reference/03-cli.md'),
    'A task on the BB lifecycle is refused.',
    '`--yes` applies the preview and is refused without `--older-than`.',
  );
  assertContains(
    adr('017', 'the-owner-gate-is-a-positive-proof'),
    'the artifact records, files and blobs of that piece stay with the journal.',
  );
  assert.ok(
    !has(
      adr('017', 'the-owner-gate-is-a-positive-proof'),
      'the blobs and files of that piece, and the temporary stands may go',
    ),
  );
});

test('docs: automatic native reporter selection applies the shipped reviewer roles', () => {
  for (const text of [cli, drivers]) {
    assertContains(text, 'The shipped catalog admits Claude and Codex reporters.');
  }
  assert.ok(!has(cli, 'an overlay can make an OpenCode tuple eligible'));
});

test('docs: the optional Host version gates real managed Claude admission', () => {
  assertContains(
    toolBinDocs,
    'If the Host supplies no version, the lift asks `readToolVersion`.',
    'Admission requires a parseable Claude version of at least 2.1.295',
    'Dry runs do not probe the binary.',
  );
  assert.ok(!has(toolBinDocs, 'the rest are read to talk to a person'));
});

test('docs: Cursor deny preflight and the final executable check are distinct', () => {
  assertContains(
    toolBinDocs,
    'deny preflight uses a nonblank `tool.version` on the descriptor it receives, otherwise it probes `<bin> --version`',
    "replaces the Host's version hint with its own read",
    'Before pointwise enable, the driver probes the selected executable again without trusting the preflight version',
    'Bus-only launches skip this deny check because they enable no classified host MCP server',
  );
});
const cursorDenyDocs = section(drivers, '## Cursor: reviewer deny layer');
test('docs: Cursor reads transcripts without writes and snapshots descendants before Stop', () => {
  assertContains(drivers, 'otherwise searches by chat ID. Neither path changes the registry bytes or the revision');
  assertContains(
    cli,
    "snapshots the pane's process tree before running `agent persist stop`",
    'Once it confirms the session is absent, it reaps the recorded tool children',
  );
});
test('docs: the measured Cursor managed round trip does not qualify ordinary installed profiles', () => {
  assertContains(
    cursorDenyDocs,
    'on macOS arm64 used the official `cursor-agent` build `2026.11.22-e9042b2`',
    'The permitted `read_probe` reached the fixture and returned `pb875-read-ok`',
    '`Error: Permission denied` for `write_probe`, with zero write-handler calls and no sink file',
    '`type=result` message with the exact marker and both observations',
    'confirmed Stop, the temporary service exited, and no new native session remained',
    "that managed fixture's round trip on that build, not ordinary installed-profile qualification",
  );
  assertContains(
    drivers,
    'producer and first-tool/order guarantees still require ordinary installed-profile verification',
  );
  assertContains(
    readme,
    '[recorded managed Cursor run](https://github.com/Velklish/promptobus/commit/048443066baf4824a4112189bc8dcb090fc2daf0) confirmed the round trip on one build, not ordinary installed-profile qualification.',
  );
  assertContains(
    readSource('lib/cursor-persist.js'),
    "Managed selection also requires a fresh start receipt, a new chat ID and the caller's ownership check",
  );
});

test('docs: solo review explains routing, recorded branch points and orphan pickup', () => {
  const soloReview = read('skills/solo-review/SKILL.md');

  assertContains(
    soloReview,
    'This skill recommends `--strategy quality`.',
    'An explicit `--base <sha|ref>` takes precedence',
    'the worker branch has already merged, the default branch has rewound, or the merge base is unavailable',
    'printed `diff base:`',
  );
  assertContains(orchestrateSkill, 'a repeated `review <path>` without `--task` skips');
});

test('docs: BB setup and provider selection use the manifest host range', () => {
  const bbRange = JSON.parse(read('integrations/bb/package.json')).engines.bb;

  for (const heading of ['## Setup', '## Provider and model selection']) {
    assert.ok(section(bbGuide, heading).includes(bbRange), bbRange);
  }
});

test('docs: the English authoring guide names the closed snapshot list', () => {
  assertContains(
    read('docs/guides/contributing.md'),
    'the transliteration table in `src/protocol.ts` and the journal of closed tasks.',
  );
  assert.ok(!has(read('docs/guides/contributing.md'), 'a run trace quoted in a card'));
});

test('docs: the handover schema describes byte restoration and the installed probe requirements', () => {
  const probeSchema = JSON.parse(read('schemas/bus/handover-record.schema.json')).$defs.mutationProbe;

  for (const text of [probeSchema.properties.tree.description, read('docs/guides/contributing.md')]) {
    assertContains(text, 'saves and restores the original bytes. Regex replacement decodes the input as UTF-8');
  }
  assertContains(read('docs/reference/04-protocol.md'), 'restores the file from a pre-mutation byte snapshot');
  assertContains(
    probeSchema.properties.treeLag.description,
    'Required when the probe tree differs from the handover tree',
  );
  assertContains(
    probeSchema.properties.coverage.description,
    'A performed probe requires both establishes and doesNotEstablish',
  );
});

test('docs: managedHttp reference lists proveManagedHookStart as optional and BB host/lifecycle docs record strict Host admission', () => {
  assertContains(
    drivers,
    'stageManagedLaunchProvenance`, `verifyManagedAdmissionUnderLock` and `proveManagedHookStart` hooks), and configure `options.nativeBindingField`',
  );
  assert.ok(
    !has(
      drivers,
      '`stageManagedLaunchProvenance` and `verifyManagedAdmissionUnderLock` hooks), and configure `options.nativeBindingField`',
    ),
  );
  assertContains(
    hostReference,
    'returning a `BbContextHost` (which also accepts optional `id`, `version` and `strictLaunchPolicy`)',
    '`BbHostOptions` also accepts optional `resolveOwnerHost`, `resolveStrictHost` and `requireStrictPolicy`.',
    '`openBbReviewer` also accepts an optional `beforeStart` hook (`BbReviewerLaunchContext`), awaited before `connect`, for direct callers, while strict host-resolved BB collections enforce Host launch admission before `thread/start` and `thread/resume` through `createHostReviewerBridge` passing an `authorizeLaunch` callback to `reviewerBridge` before calling `openBbReviewer`',
  );
  assertContains(
    section(cli, '## BB participant lifecycle'),
    "In a strict host-resolved BB collection (`launchAdmission` RPC on `hostContract`), strict Host launch admission requires an explicit `declared` harness selection (refusing non-declared selections with `policy-conflict`) and binds `collection` build identity plus `projectId`, `environmentId`, `providerId`, `threadId`, `task`, `participant`, `role` and `cwd` through `preflight`, `prepareLaunch` and `final` before `task create`, `participant add`, `participant resume`, and reviewer `thread/start` / `thread/resume`. Automatic delivery checks `launchAdmission` (`phase: 'mode'`)",
  );
});

test('docs: guides reflect declared strict-Host BB selection and current worktree ignore roots', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    'Host launch admission requires an explicit `declared` harness selection (refusing non-declared selections with `policy-conflict`) and binds every decision',
  );
  assertContains(
    read('docs/guides/contributing.md'),
    'agent worktrees under `.promptobus-worktrees` and `.claude/worktrees` — stay out',
  );
  assert.ok(!has(read('docs/guides/contributing.md'), 'agent worktrees under `.claude/worktrees` — stay out'));
});

test('docs: Unreleased records first MCP calls for pull drivers without registerWake', () => {
  assertContains(
    section(changelog, '## [Unreleased]'),
    'Allow pull drivers without `registerWake` to join the bus. Their first MCP tool call previously failed with a missing-method error.',
  );
});

test('docs: 0.39.0 changelog records declared strict-Host selection and ambient git/resume fixes', () => {
  const releaseEntry = section(changelog, '## [0.39.0] — 2026-12-07');

  assertContains(
    releaseEntry,
    'require an explicit `declared` harness selection (refusing non-declared selections with `policy-conflict`)',
    'through `preflight`, `prepareLaunch`, and `final` before `task create`',
    'Clear ambient `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`, and `GIT_INDEX_FILE` in `gitIn`',
    'Run strict Host preflight authorization before `routeLift` refuses an ineligible `codex` harness on `lead --resume`',
  );
});
