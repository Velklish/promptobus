import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { REACHABLE_BINARIES } from './hygiene.mjs';
import Ajv from 'ajv';
import { DEFAULT_PIPELINE, participantFileStem, SHIPPED_REGISTRY } from '../dist/index.js';
import { mcpTools } from '../dist/mcp/tools.js';
import { threadStartConfig } from '../lib/codex-session.js';
import { evidenceRow } from './driver-contract.mjs';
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
function assertContains(passage, ...checks) {
  const text = passage.replace(/\s+/g, ' ');
  for (const check of checks) {
    if (typeof check === 'string') assert.ok(text.includes(check.replace(/\s+/g, ' ')), 'Missing text: ' + check);
    else assert.ok(check.test(text), 'Missing contract: ' + check);
  }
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
function writerRules(text) {
  const sentences = compact(text).split(/(?<=[.!?]) /);
  return (
    sentences.some(
      (sentence) =>
        /\b(?:facts?|contracts?) (?:needs?|requires?|must have) (?:a )?regression/i.test(sentence) &&
        /(?:fails? on|rejects?) (?:the )?(?:old|previous) (?:text|wording)/i.test(sentence) &&
        !/\b(?:not|never|cannot)\b/i.test(sentence),
    ) &&
    sentences.some((sentence) =>
      /style[- ]only.{0,50}(?:does not (?:need|require)|needs no|requires no).{0,18}regression/i.test(sentence),
    ) &&
    sentences.some(
      (sentence) =>
        !/\b(?:never|not|cannot|except)\b/i.test(sentence) &&
        [/\bquote\b/i, /\btest\b/i, /\blint\b/i].every((term) => term.test(sentence)),
    )
  );
}

test('docs: release writer requires a regression for factual corrections, not style alone', () => {
  assert.ok(writerRules(section(read('docs/guides/releasing.md'), '## Technical-writer pass')));
  const alternate =
    'A style-only edit requires no regression. A corrected fact requires a regression that rejects the previous wording. Use a lint rule, quote or test.';
  assert.ok(writerRules(alternate));
  assert.ok(!writerRules(alternate.replace('requires a regression', 'does not require a regression')));
  assert.ok(!writerRules(alternate.replace('requires no', 'requires a')));
  assert.ok(!writerRules(alternate.replace('Use a lint rule', 'Never use a lint rule')));
});

test('docs: participant file-stem list includes the child root prefix', () => {
  const paragraph = read('docs/reference/04-protocol.md')
    .split('\n\n')
    .find((part) => part.includes('`participantFileStem`'));
  const documented = [...paragraph.matchAll(/`([a-z]+-<slug>)`/g)].map((match) => match[1]);
  const roles = ['reviewer', 'approver', 'teamlead', 'root', 'peer'];
  assert.deepEqual(documented.sort(), roles.map((role) => participantFileStem(role + ':<slug>')).sort());
});

function governanceRoutes(text) {
  const routes = compact(text).match(/governance routes (?:also )?(?:admit|allow|include) ([^.]+)/i)?.[1] ?? '';
  return (
    !/\b(?:never|not|except|excluding|without|only)\b/i.test(routes) &&
    ['teamleads', '`root:<root slug>`', 'linked peers', '`user`', 'message-type'].every((item) => routes.includes(item))
  );
}

test('docs: orchestration send routes admit the child-side root address', () => {
  const tools = section(read('skills/orchestrate/SKILL.md'), '## Tools');
  const to = tools.split('\n\n').find((part) => part.startsWith('`to`')) ?? '';
  assert.ok(governanceRoutes(to), to);
  assert.match(to, /reporter (?:has no send route|cannot send)/i);
  const alternate =
    'Governance routes allow `user`, linked peers, `root:<root slug>` and teamleads under the message-type rules.';
  assert.ok(governanceRoutes(alternate));
  for (const verb of ['do not allow', 'must never admit', 'allow all except'])
    assert.ok(!governanceRoutes(alternate.replace('allow', verb)), verb);
});

const hostReference = read('docs/reference/02-host.md');
const toolBinDocs = section(hostReference, '## Tool binaries');
test('docs: HostToolBin reader count describes the dynamic source scan', () => {
  const readerAssertion = read('test/host.test.mjs').match(/const expectedToolBinReaders = (\d+);/)?.[1];
  assert.notEqual(readerAssertion, undefined, 'Missing expectedToolBinReaders in test/host.test.mjs');
  const scan = toolBinDocs.split('\n\n').find((paragraph) => paragraph.includes('test/host.test.mjs')) ?? '';
  assert.equal(scan.match(/\b(\d+) source readers\b/i)?.[1], readerAssertion);
  assertContains(
    scan,
    /dynamically (?:discovers|scans).{0,15}driver.{0,25}availability adapter/i,
    /(?:adds|includes) `lib\/harness-home\.ts`/,
    /deduplicat\w+.{0,18}paths/i,
  );
  const investigation = compact(scan).match(/changed count ([^.]+) before [^.]*assertion/i)?.[1] ?? '';
  assert.doesNotMatch(investigation, /\b(?:never|not|skip)\b/i);
  assertContains(investigation, /\b(?:added|new)\b/i, /\bremoved\b/i, /\bmissed\b/i);
});

test('docs: passed Hosts do not bypass first native bindings or explicit service client context', () => {
  const standaloneDecision = adr('002', 'standalone-host-contract');
  const shortHost = section(hostReference, '### The host contract, in one sentence per member');

  for (const text of [standaloneDecision, shortHost]) {
    assertContains(
      text,
      /first.{0,20}harness-home.{0,30}tool-binary bindings (?:win|take precedence)/i,
      'explicit client context',
      /admission (?:checks|validates).{0,20}native bindings/i,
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
    /`tasks`.{0,36}`\{tasks, truncated, scanned\}`.{0,12}at most 256 valid tasks.{0,15}at most 4096 scanned/i,
    /`ownerFeed`.{0,24}`taskId`, `state`, `ownerParticipantId`, `ownerSessionRef`.{0,12}up to 4096.{0,20}headers.{0,20}`messages`.{0,10}`id`, `sender`, `recipients` and `type`.{0,10}without bodies/i,
    /missing task or store.{0,25}`not prepared`.{0,20}empty owner participant id.{0,10}null session reference.{0,12}no messages/i,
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
        /canonical `host\.workspaceRoot\(\)`.{0,20}`cwd`/i,
      );
      assert.ok(!has(read(doc), oldCitation));
    }
  });
}

test('docs: readable owner progress neither wakes nor escalates; blocking HOLD needs a question', () => {
  assertContains(
    read('docs/reference/04-protocol.md'),
    /warden (?:neither knocks nor escalates|does not knock or escalate).{0,10}`SILENT`/i,
    /unreadable inbox (?:remains|is) (?:conservatively )?actionable/i,
  );
  assertContains(
    read('docs/reference/03-cli.md'),
    /progress-only owner mail (?:is not|never triggers).{0,10}`SILENT`/i,
    /unreadable inboxes are (?:conservatively )?actionable/i,
  );
  assertContains(
    read('skills/orchestrate/SKILL.md'),
    /before .{0,22}blocking HOLD.{0,14}send.{0,18}`question`/i,
    /release.{0,18}`answer`.{0,24}`result` for completion/i,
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
    /(?:do not use|never use) `done --keep-sessions` before confirmed Stop/i,
    /task closure and service shutdown (?:are|remain) separate/i,
  );
  assertContains(
    stopDecision,
    /(?:refuses|rejects) an? unknown or attached participant/i,
    /managed orchestrator.{0,15}eligible.{0,18}same owner gate/i,
    /unconfirmed stop (?:is not|cannot prove).{0,18}closure/i,
  );
});

test('docs: native admission requires actual proof and Cursor observation preserves its registry revision', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    /missing proof (?:keeps|retains).{0,24}unresolved binding.{0,12}(?:refuses|blocks) actor tools/i,
    /Cursor.{0,40}observation.{0,36}transcript without (?:rewriting|changing) the registry/i,
  );
  assert.doesNotMatch(
    compact(read('docs/reference/05-drivers.md')),
    /bindings (?:remain|stay).{0,16}unresolved.{0,22}without disabling.{0,15}ordinary routes/i,
  );
});

test('docs: Cursor admission preserves concurrent wake metadata without accepting ownership changes', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    /Admission and wake updates.{0,25}under the task lock.{0,20}preserv.{0,20}`turns` and `last`/i,
    /other session field and (?:the )?participant ownership (?:must|shall) (?:still )?match (?:the )?captured generation/i,
  );
});

test('docs: standalone consumer launch preserves its owner entry and direct POSIX parent', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    /consumer Host (?:needs|requires).{0,15}POSIX wrapper.{0,28}`execPlanCommand` prefix/i,
    /`--launcher-pid "\$\$" -- <executable> \[args\.\.\.\]`/i,
    /source.{0,16}plan.{0,12}same launcher/i,
  );
});

test('docs: removed detached review delivery is distinct from finite inline protocol proof', () => {
  assertContains(
    read('docs/reference/05-drivers.md'),
    /(?:removes|excludes|rejects) detached review delivery/i,
    /`inline` review witness (?:remains|is) valid/i,
    /RPC forwarding (?:does not|cannot).{0,22}review parameters.{0,32}workflow readiness/i,
  );
  assertContains(read('CHANGELOG.md'), 'SessionStart and Stop hooks on codex-cli 0.164.0, plus a hidden-model turn');
});

test('docs: standalone workflows remain required while ordinary BB creation is optional', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    /BB creation is optional.{0,35}entrypoint.{0,10}unsupported/i,
    /standalone.{0,14}workflows (?:remain|are) required/i,
  );
});

test('docs: development generations and managed BB release delivery have distinct installation routes', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    /development generations.{0,18}local path/i,
    /managed releases.{0,16}collection/i,
  );
  assert.ok(!has(read('docs/reference/02-host.md'), 'Supported delivery is a local path:'));
});

test('docs: the native dashboard includes owner binding and background notifications', () => {
  assertContains(
    read('docs/reference/02-host.md'),
    /`selectTask` and `bindOwner` (?:persist|save).{0,12}configuration/i,
    /owner notifications.{0,22}background service/i,
    /mailbox consumption.{0,24}with the owner/i,
  );
  assert.ok(!has(read('docs/reference/02-host.md'), 'An installed bundle may also provide owner notifications;'));
});

test('docs: replacing a BB path source preserves journals and starts fresh bindings', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    /refuses.{0,22}Git source.{0,32}registered from `path:`/i,
    /(?:keep|preserve).{0,18}task stores.{0,24}command receipts in place/i,
    /(?:do not|never) restore.{0,14}binding database.{0,16}new installation/i,
  );
  assertContains(hostReference, /Git range updates (?:preserve|keep).{0,30}plugin.s state/i);
});

test('docs: explicit BB Stop separates runtime observation from child attention suppression', () => {
  assertContains(
    read('integrations/bb/README.md'),
    'childNotifications.complete',
    /child of a paused parent (?:starts|launches) with `off`/i,
  );
  assertContains(
    read('docs/reference/02-host.md'),
    /Stop waits for.{0,10}in-flight spawn/i,
    /unknown spawn outcomes (?:need|require) operator recovery/i,
  );
  assertContains(read('integrations/bb/README.md'), /(?:do not|never) repeat completed commands or widen permissions/i);
  assert.ok(!has(read('integrations/bb/README.md'), '`off` would also suppress attention and is not used.'));
});

test('docs: replacing a retained BB database starts fresh without deleting journals', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    /removal (?:retains|preserves|keeps).{0,15}database/i,
    /move.{0,16}complete private directory.{0,22}backup/i,
    /`bb promptobus bindings` (?:is|returns) empty/i,
  );
});

test('docs: BB Stop distinguishes runtime confirmation from child notification suppression', () => {
  const notifications = compact(section(read('integrations/bb/README.md'), '## Role instructions'));
  assertContains(
    notifications,
    "parentNotifications: 'stuck'",
    '`off`',
    '`confirmed`',
    '`childNotifications.complete`',
  );
  assert.match(notifications, /incomplete suppression exits 1 even if the parent stopped/);
  assertContains(read('docs/reference/02-host.md'), '`message.dispatch`', '`childNotifications.complete`');
  assertContains(read('integrations/bb/runtime.ts'), 'result.confirmed && result.childNotifications.complete ? 0 : 1');
});

test('docs: declined Stop evidence preserves the non-start outcome and null exit', () => {
  assertContains(
    section(read('docs/reference/05-drivers.md'), '### Codex holder shutdown'),
    /outcome (?:remains|is) `declined`.{0,14}null exit.{0,18}no command or test execution/i,
  );
  assertContains(read('README.md'), /null exit (?:stays|remains|is) null/i);
  assertContains(
    read('CHANGELOG.md'),
    /(?:keep|leave).{0,12}exit null.{0,16}reject conflicting evidence.{0,20}observation and receipt replay/i,
  );
});

test('docs: the publisher result file belongs to the keyed-publication fixture, not the lease contract', () => {
  const leaseSection = section(read('docs/reference/03-cli.md'), '## Lease');

  assertContains(leaseSection, 'promptobus lease [--as <address>]');
  assert.ok(!has(leaseSection, 'publisher result file'));
  assertContains(
    section(read('docs/guides/contributing.md'), '## Suite isolation'),
    /publisher result file is a fixture artifact/i,
  );
});

const adr008 = adr('008', 'codex-reviewer-working-directory');
const adr017 = adr('017', 'the-owner-gate-is-a-positive-proof');
const adr019 = adr('019', 'session-address-per-task-lands');
const adr024 = adr('024', 'approver-acceptance-in-own-worktree');
test('docs: finished Codex turns identify the hook source for each role', () => {
  const guide = section(read('docs/guides/hooks-and-trust.md'), "## A participant's hooks are not the workspace's");
  const matrix = 'test/fixtures/codex-app-server/0.164.0/README.md';
  assertContains(guide, matrix, '`hook/completed`', '`turn/completed`', '`--role`');
  assert.match(compact(guide), /worker and approver use the participant home's `hooks.json`/);
  assert.match(compact(guide), /reviewer uses the sandbox's `\.codex\/hooks.json`/);
  const rows = read(matrix)
    .split('\n')
    .filter((row) => /^\| (worker|reviewer|approver) \|/.test(row));
  assert.equal(rows.length, 3);
  for (const role of ['worker', 'reviewer', 'approver']) {
    const row = rows.find((line) => line.startsWith(`| ${role} |`));
    const [, , start, stop, turn, source] = row.split('|').map((field) => field.trim());
    assert.ok(start && start < stop && stop < turn, row);
    assert.equal(
      source,
      role === 'reviewer' ? 'reviewer sandbox `.codex/hooks.json`' : 'participant home `hooks.json`',
    );
  }
});

test('docs: Codex elicitation accepts only a home-configured tool-call approval', () => {
  const resolution = compact(section(adr008, '## Current resolution'));
  assertContains(
    resolution,
    '`mcpServer/elicitation/request`',
    '`environmentId`',
    '../reference/03-cli.md#the-codex-holder',
  );
  assert.match(resolution, /accepts only a tool-call approval for a server configured in the participant home/);
  assert.match(resolution, /any other elicitation is declined/);
});

test('docs: send requires a positive session binding', () => {
  const policy = section(adr019, '## Decision');
  assertContains(
    policy,
    '`promptobus send`',
    /unbound record.{0,32}cannot send/i,
    /no `--from`/,
    /`edits-tree` and `writes-main-tree`.{0,65}may communicate directly/,
    /bound sibling teamleads (?:may|can) exchange/i,
  );
  assert.doesNotMatch(policy, /only through the orchestrator/i);
  const allowed = compact(policy).match(/bound sibling teamleads (?:may|can) exchange ([^.]+)/i)[1];
  assert.doesNotMatch(allowed, /\b(?:never|not|except|excluding)\b/i);
  assert.deepEqual([...allowed.matchAll(/`([^\x60]+)`/g)].map((match) => match[1]).sort(), [
    'answer',
    'artifact',
    'question',
    'status',
  ]);
  const store = readSource('lib/store.js');
  assertContains(
    store,
    /owner = names\.find.{0,70}EDITS_TREE/,
    /writer = names\.find.{0,70}WRITES_MAIN_TREE/,
    /sender\.id !== recipient\.id && SIBLING_TYPES\.includes\(type\) && bound\(home, task, sender\) && bound\(home, task, recipient\)/,
    /SIBLING_TYPES = Object\.freeze\(\['question', 'answer', 'status', 'artifact'\]\)/,
  );
});

test('docs: acceptance gates use the owner and only an existing preceding gate for the same subject', () => {
  const rules = section(cli, '### Gate results');
  const rows = rules.split('|---|---|---|\n')[1].split('\n\n')[0].split('\n');
  const ids = (cell) => [...cell.matchAll(/`([a-z:]+)`/g)].map((m) => m[1]);
  const examples = rows.map((row) => row.split('|').slice(1, 4).map(ids));
  const owner = DEFAULT_PIPELINE.owner.name;
  const [review, accept] = DEFAULT_PIPELINE.gates.map((gate) => gate.name);
  assert.deepEqual(examples, [
    [[owner, review, accept], [accept + ':api'], [owner + ':api', review + ':api']],
    [[owner, 'accept'], ['accept:api'], [owner + ':api']],
  ]);
  assert.ok(rules.includes('`<step-name>:<slug>`'));
  assert.ok(rules.includes('`type=result`'));
  assert.ok(drivers.includes('03-cli.md#gate-results'));
  assert.ok(adr024.includes('../reference/03-cli.md#gate-results'));
  assert.ok(cli.includes('](#gate-results)'));
  const index = read('docs/README.md')
    .split('\n')
    .find((l) => l.startsWith('| [adr/adr-024-'));
  for (const text of [
    index,
    adr024,
    section(drivers, '## Approver launch admission'),
    section(cli, '### Gate results'),
  ])
    assert.doesNotMatch(
      text,
      /after a reviewer result|requires the matching reviewer|reviewer-result precondition|floor of 7/i,
    );
});

test('docs: approver lift requires a matching result and a separate worktree', () => {
  const lift = section(adr024, '## Decision');
  assertContains(
    lift,
    '`promptobus review <path> --task <id> --approver`',
    '`type=result`',
    '`metadata.assignmentAfterId`',
    '../reference/05-drivers.md#approver-launch-admission',
  );
  assert.match(lift, /separate worktree and branch.*local default branch/);
  for (const driver of ['Claude Code', 'Cursor', 'Codex', 'OpenCode']) {
    assert.ok(lift.includes(driver), driver);
    assert.match(readSource(`lib/driver-${driver.split(' ')[0].toLowerCase()}.js`), /approverLift: true/);
  }
  assertContains(
    section(adr024, '## Consequences'),
    'exported runtime lists',
    'both default maps',
    'all six schema surfaces',
  );
});

test('docs: sweep and the owner gate grant rights only by positive proof', () => {
  assertContains(
    section(adr017, '## Decision'),
    /`allowed`.{0,28}only by a proof.{0,64}recorded owner/i,
    /task records no owner and the call still names itself.{0,8}`done`, `stop` and `dismiss`/i,
    /`requireSweeper` (?:demands|requires) a recorded owner or a proven approver/i,
    '03-cli.md#requiresweeper--who-may-sweep-a-piece',
    /approver\]\([^)]+\) can (?:also )?call `stop`, `dismiss` and `sweep`/i,
    /(?:no right|no permission) to call `done`/i,
  );
  assertContains(
    readSource('lib/store.js'),
    /if \(!session\) return \{ gated: false, allowed: false, right: 'no-identity'/,
    /if \(!owner\) return \{ gated: false, allowed: true, right: 'ownerless'/,
  );
});

test('docs: an MCP child without identity cannot send', () => {
  assertContains(
    section(adr019, '## Consequences'),
    /MCP child no identity cannot send/i,
    /pointer.{0,22}Cursor and Codex.{0,64}prove.{0,16}binding before.{0,16}harness id/i,
  );
});

const index = read('docs/README.md');
test('docs: the index names positive send binding and the four-harness approver worktree', () => {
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
    /positive binding.{0,25}(?:send command|`promptobus send`)/i,
  );
  const acceptance = indexRows.get('adr-024-approver-acceptance-in-own-worktree.md')?.description ?? '';
  for (const name of ['Claude Code', 'Cursor', 'Codex', 'OpenCode']) assert.ok(acceptance.includes(name), name);
  assert.match(acceptance, /(?:separate|own) worktree/);
});

const protocol = read('docs/reference/04-protocol.md');
const shutdown = section(read('docs/reference/05-drivers.md'), '### Codex holder shutdown');
test('docs: Codex Stop distinguishes terminal accounting from interrupt ACK and original tool receipts', () => {
  for (const claim of [
    /interrupt ACK (?:is not|cannot prove) terminal/i,
    '`ok: false`',
    '`attempted: true`',
    '`stopped: false`',
    /outside.{0,32}`CODEX_HOME`/i,
    /not fabricated.{0,25}tool receipts/i,
    /(?:null or synthetic negative exits).{0,10}unresolved/i,
    /complete final command streams (?:still )?(?:requires|needs) a native API/i,
  ]) {
    assertContains(shutdown, claim);
  }
});
test('docs: native teamlead Stop retains the verified child proof before parent cleanup', () => {
  for (const claim of [
    /parent, child and session locks.{0,15}(?:order|sequence)/i,
    '`alias: {task, address}`',
    /both references must be published/i,
    /(?:keeps|retains).{0,14}entry for a repeat Stop/i,
    /(?:identical|same) child proof before cleanup/i,
    /parent alias.{0,12}no additional private home/i,
  ]) {
    assertContains(shutdown, claim);
  }
});
test('docs: native teamlead relift retains prior proof until the actual generation rebinds', () => {
  for (const claim of [
    /(?:checks|validates|verifies).{0,12}previous terminal proof/i,
    '`nativePendingLaunchId`',
    'actual new launch ID',
    /without inheriting `nativeStop`/i,
    /accepts only.{0,15}reserved old or intended new generation/i,
    /completed Stop.{0,28}new generation (?:retains|keeps).{0,12}proof/i,
    /previous receipt files.{0,12}unchanged/i,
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
    /shared workspace service (?:owns|runs).{0,8}one.{0,14}Worker.{0,20}task loops/i,
    /`lib\/warden\.js`.{0,16}each loop.{0,16}`lib\/service-warden\.js` (?:retains|keeps).{0,24}until.{0,26}cleanup.{0,15}finished/i,
  );
  for (const term of [
    'fs.watch',
    'Host',
    'nodePath()',
    'busArgv',
    'environment',
    'callbacks stay in main',
    /Worker (?:never|does not) execute.{0,18}consumer entry point/i,
    /only stall formatting.{0,30}typed request/i,
  ]) {
    assertContains(wardenRuntime, term);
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
  const reportsCheck = (text) => {
    const evidence =
      compact(text)
        .replaceAll('\\`', '`')
        .match(/evidence of a check\b(.+?)(?:\.(?:\s|$)|$)/i)?.[1] ?? '';
    return (
      !/\b(?:no|not|never|except|without|or)\b/i.test(evidence) &&
      ['command', 'exit code', 'gate count', 'participant report', '`result.md`'].every((field) =>
        evidence.includes(field),
      )
    );
  };
  const reordered =
    'Evidence of a check includes the gate count, command and exit code in the participant report and in `result.md`.';
  assert.ok(reportsCheck(reordered));
  for (const missing of ['command', 'exit code', 'gate count', ' and in `result.md`', 'the participant report and in '])
    assert.ok(!reportsCheck(reordered.replace(missing, '')), missing);
  assert.ok(!reportsCheck(reordered.replace('command', 'not the command')));
  assert.ok(!reportsCheck(reordered.replace('and in', 'or in')));
  const bespokeBan = /(?:do not|never) build a bespoke verification harness/i;
  const bannedExtras = (text) => {
    const ban =
      compact(text).match(/(?:orchestrator (?:does not|never) add|nobody adds their own|do not add) ([^.]+)/i)?.[1] ??
      '';
    return (
      !/\b(?:except|excluding)\b/i.test(ban) &&
      ['wrapper scripts', 'receipt files', 'hash manifests', 'frozen review packets'].every((item) =>
        ban.includes(item),
      )
    );
  };
  const ban = 'Do not add receipt files, hash manifests, frozen review packets or wrapper scripts.';
  assert.ok(bannedExtras(ban));
  assert.ok(!bannedExtras(ban.replace('Do not add', 'Add')));
  const closingRule = /closing criteria must be checkable.{0,16}current machine/i;
  const childCard = /moves to a child card.{0,30}parent closes.{0,20}checkable part/i;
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
    const evidence = text.split(/\n\s*\n/).find((part) => /evidence\s+of\s+a\s+check/i.test(part)) ?? '';
    assert.ok(reportsCheck(evidence), 'participant report evidence');
    assert.ok(bannedExtras(evidence), 'no custom verification packets');
    assertContains(text, bespokeBan, closingRule, childCard);
  }
  assertContains(
    workerProtocol,
    /orchestrator (?:does not|never) add [^.]*wrapper scripts/i,
    /(?:are not|do not constitute) a bespoke verification harness/i,
    'commands/evidence-prepare.js',
  );
  assert.ok(bannedExtras(section(protocol, '### The result hand-off')));
  assertContains(
    protocol,
    /bespoke verification harness is not (?:that )?evidence/i,
    /orchestrator (?:does not|never) add [^.]*wrapper scripts/i,
    /package.s own BB evidence recipe (?:stays|remains)/i,
  );
  assertContains(read('README.md'), /bespoke verification harness is not evidence/i);
  assertContains(bbGuide, bespokeBan);
  const guide = section(bbGuide, '### Compact current review evidence');
  assert.ok(bannedExtras(guide) && reportsCheck(guide));
  assertContains(read('lib/prompts/README.md'), 'bespoke verification harness');
  assertContains(read('CHANGELOG.md'), 'bespoke verification harness');
});
test('docs: BB evidence preparation follows terminal launcher capture before the first check', () => {
  for (const text of [bbEvidence, bbGuide, read('skills/orchestrate/SKILL.md')]) {
    assertContains(
      text,
      /before the first (?:relevant )?mechanical check/i,
      'commands/record-command.js',
      'commands/command-runner.js',
      'commands/evidence-prepare.js',
    );
  }
  assertContains(
    bbEvidence,
    /inner receipt.{0,18}`complete: true` alone (?:does not|cannot) prove launcher finalization/i,
  );
  for (const text of [bbEvidence, bbGuide]) {
    assertContains(text, /outer recorder from the exact granted command cwd/i);
  }
  assertContains(bbEvidence, /constructor (?:does not|cannot) run commands or suites/i);
});
test('docs: compact BB review keeps selected history outside current gate counts', () => {
  for (const text of [bbEvidence, section(bbGuide, '### Compact current review evidence')]) {
    assertContains(
      text,
      /optional `support`[^.]{0,100}required prior findings and failures/i,
      /historical (?:source and failed exits|errors) (?:stay|remain) (?:historical|errors) and (?:contribute|count) (?:zero|0) current gates/i,
      /without (?:repeating|rerunning) an unchanged suite/i,
    );
  }
  assertContains(
    bbEvidence,
    /support selection.{0,12}covered by.{0,14}exact owner declaration hash/i,
    /(?:does not|cannot) establish O\(current\) total I\/O.{0,10}cache or savings/i,
  );
});
function ordinaryLease(text) {
  return /(?:full )?suites and gates (?:need no|require no|do not require a) global (?:machine )?lease/i.test(
    compact(text),
  );
}

test('docs: resource isolation permits ordinary suites and preserves explicit cooperative conflicts', () => {
  for (const [file, heading] of [
    ['skills/orchestrate/SKILL.md', '## Machine lease'],
    ['docs/reference/01-overview.md', '## Machine lease'],
  ])
    assert.ok(ordinaryLease(section(read(file), heading)), file);
  assertContains(
    section(read('docs/reference/03-cli.md'), '## Lease'),
    /lease coordinates cooperating callers/i,
    /not command authorization or a host scheduler/i,
  );
  assertContains(
    section(adr('018', 'the-bus-leases-the-machine-for-measurements'), '## Decision'),
    /authority is (?:revalidated|checked again) after waiting/i,
    /launch-time snapshot is insufficient/i,
  );
});
function closeFence(text) {
  return [
    /close and new message commit (?:serialize under|share|use) the same task lock/i,
    /close (?:commits|wins) first, both send variants (?:refuse|fail).{0,20}`task-closed` before (?:reserving|allocating) an ID or creating an intent/i,
    /artifact metadata, blobs and adapter file links (?:remain|survive|stay) (?!deleted|lost|removed).{0,30}refusal/i,
    /committed intent (?:may|can) (?:finish|complete) fan-out and recover on a (?:done|closed) task/i,
  ].every((rule) => rule.test(compact(text)));
}
test('docs: task close fences new intents and preserves committed fan-out and adopted artifacts', () => {
  assert.ok(closeFence(section(protocol, '## Fan-out')));
});
test('docs: equivalent lease and close rules accept reordered facts and reject inverted obligations', () => {
  assert.ok(ordinaryLease('By default suites and gates do not require a global lease.'));
  assert.ok(!ordinaryLease('By default suites and gates require a global lease.'));
  const alternate =
    'A committed intent can complete fan-out and recover on a closed task. Artifact metadata, blobs and adapter file links survive refusal. Close and new message commit share the same task lock. If close wins first, both send variants fail with `task-closed` before allocating an ID or creating an intent.';
  assert.ok(closeFence(alternate));
  for (const [from, to] of [
    ['before', 'after'],
    ['survive', 'are deleted on'],
    ['can complete', 'cannot complete'],
    ['same task lock', 'separate locks'],
  ])
    assert.ok(!closeFence(alternate.replace(from, to)), from);
});
test('docs: the owner contact stamp determines whether to probe an existing socket', () => {
  const warden = section(read('docs/reference/01-overview.md'), '### Warden');
  const rows = warden
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .map((line) => line.split('|').map((cell) => cell.trim()));
  const contact = (stamp) => rows.find((row) => row[1] === stamp);
  assert.equal(contact('Matching `session`')[2], 'No');
  const unstamped = contact('No `session`');
  assert.equal(unstamped[2], 'Yes');
  assert.ok(unstamped[3].includes('`dead: true`'));
});

test('docs: the Codex replay disables only the personal skill collision by physical path', () => {
  const directory = 'test/fixtures/codex-app-server/0.170.0';
  const fixture = read(`${directory}/participant-config.md`);
  const personal = read(`${directory}/replay-participant.mjs`).match(
    /['"]([^'"\s]+\/skills\/collision\/SKILL\.md)['"]/,
  );
  assert.ok(personal, 'missing collision path in the replay');
  const example = section(fixture, '## Synthetic thread and tool boundaries')
    .split('`skills.config`')[1]
    .split('```json')[1]
    .split('```')[0];
  assert.deepEqual(JSON.parse(example), [{ path: `<physical HOME>/${personal[1]}`, enabled: false }]);
});

test('docs: former stores require the pinned upgrade while current malformed records keep their verdicts', () => {
  const upgrade = section(read('docs/reference/01-overview.md'), '### Upgrading a former store');

  assertContains(
    upgrade,
    /(?:use|install).{0,18}pinned.{0,36}`v0\.28\.0`.{0,12}isolated/i,
    /explicitly named arbitrary home/i,
    /(?:not|no) forensic detection.{0,18}damaged directory/i,
    /explicit `schemaVersion` (?:retains|keeps).{0,20}validator verdict/i,
    /completed `migrated\.json`.{0,18}`migration-broken\/` alone does not block/i,
  );
});

test('docs: publication holds the blob lock and piece sweep removes the worktree and the branch', () => {
  const storeLayout = section(protocol, '## Store layout');

  assertContains(
    storeLayout,
    /`\.lock-blobs\/`.{0,16}guards.{0,22}publication and metadata/i,
    /piece sweep removes.{0,10}worktree and.{0,8}branch/i,
  );
  assert.ok(!storeLayout.includes('sweep reachability'));
  assert.ok(!storeLayout.includes('the piece sweep both ask it'));
  assert.ok(!storeLayout.includes("the only later change to the set is the sweep's own removals"));
});

const retention = section(protocol, '### Artifacts: how a file becomes a message attachment');
test('docs: artifact retention leaves records on sweep and removes the journal from done', () => {
  assertContains(
    retention,
    /same payload.{0,20}two names.{0,12}two metadata records and one immutable blob/i,
    /`done` removes.{0,28}closed task and its blobs.{0,45}age threshold/i,
    /`sweep` (?:leaves|keeps).{0,30}artifact records, `files\/` entries and blobs.{0,18}journal/i,
    /`blobNamed`.{0,55}metadata record or other hard link/i,
  );
});

const claim = section(protocol, '## Claim').split('\n### ')[0];
test('docs: claim distinguishes enforced identity checks from owner liveness', () => {
  assertContains(
    claim,
    /`promptobus_mailbox`.{0,15}`claim: true` rebinds.{0,36}mailbox.{0,18}calling session/i,
    /requires.{0,15}orchestrator address.{0,22}session identity and a recorded owner/i,
    /`claimOwnership`.{0,60}replaces.{0,15}owner under the task lock/i,
    /(?:does not|cannot) check.{0,30}previous owner is live/i,
    /caller must (?:establish|verify).{0,45}session has ended before takeover/i,
  );
});

const cli = read('docs/reference/03-cli.md');
test('docs: sweepArtifacts prints nothing and retention removes the journal directory', () => {
  const artifactPlan = section(cli, '### `artifactPlan` — the blobs and files of one piece');
  const sweepArtifacts = section(cli, '### `sweepArtifacts` — the removals of one piece, under the publication lock');

  assertContains(
    sweepArtifacts,
    /`sweep` (?:does not|never) call.{0,42}prints nothing.{0,22}returns counts/i,
    /retention removes.{0,18}journal directory.{0,40}age threshold/i,
  );
  assertContains(artifactPlan, /inode does not match.{0,14}left in place/i);
  assertContains(
    section(cli, '## Status, done, sweep, dismiss, history'),
    /dry run.{0,16}each task.{0,15}size and.{0,12}artifact count/i,
    /`done --task <id> --older-than <days> --yes`/i,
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

  for (const text of [spawn, section(adr008, '## Decision')])
    assert.ok(text.includes('05-drivers.md#codex-the-phrases-a-participant-is-addressed-by'));
  const home = compact(codexPhrases);
  assert.match(home, /auth[.]json.{0,40}0600.{0,60}refresh token removed/i);
  assert.match(home, /missing file.{0,40}reported.{0,50}API key.{0,50}authenticate/i);
  assert.match(home, /linked worktree.{0,50}planned guard.{0,50}hooks[.]json.{0,40}participant home/i);
  assert.match(home, /not a linked worktree.{0,60}hook file.{0,25}[.]codex[/]/i);
  assert.match(readSource('lib/driver-codex.js'), /writeFileSync\(target, snapshot, \{ mode: 0o600/);
});
test('docs: reviewer trust stays in the sandbox with a conditional project guard', () => {
  const trust = section(adr008, '## Decision').split('**Reviewer trust.**')[1]?.split('\n\n')[0] ?? '';
  assertContains(
    trust,
    /sandbox realpath/,
    /reviewed repository.{0,48}`addDirs`.{0,20}never trusted/,
    '`.codex/.gitignore`',
    /when `guardCommand` is set, `\.codex\/hooks\.json` in the sandbox/,
    /copies.{0,15}skills/,
  );
  assert.doesNotMatch(adr008, /writes only the skills|nothing else writes there/i);
  assertContains(
    readSource('lib/driver-codex.js'),
    /if \(guardCommand && !privateProjectLayer && !homeHooks\) files\.push\(\{ path: path\.join\(fileRoot, CODEX_HOOKS_REL\)/,
  );
});

test("docs: a Claude Code lift binds the session's own id at its handshake through a session-record pointer", () => {
  const sessionIdentity = section(read('docs/reference/02-host.md'), '## Session identity');
  const afterLift = section(cli, '### The session id after a lift');

  assert.match(compact(sessionIdentity), /first.{0,30}handshake.{0,60}(?:nothing rebinds|cannot rebind)/i);
  assert.match(compact(sessionIdentity), /initialize.{0,70}UserPromptSubmit.{0,60}(?:need not|does not) wait/i);
  assert.match(compact(sessionIdentity), /subagent.{0,120}CLAUDE_CODE_SESSION_ID.{0,60}handshake/i);
  assert.match(compact(afterLift), /claude --bg.{0,60}ignore.{0,30}--session-id/i);
  const header = ['claude agents --json (sessionIdFull)', 'Lift', 'Handshake sessionId', 'sessionRecord'];
  assert.deepEqual(evidenceRow(afterLift, header, 'Same ID'), ['Continue', 'Keep', 'Keep']);
  assert.deepEqual(evidenceRow(afterLift, header, 'No ID'), ['Continue', 'Keep', 'Keep']);
  assert.deepEqual(evidenceRow(afterLift, header, 'Different ID'), ['Refuse', 'Keep', 'Detach if still owned']);
});

test('docs: launch reservation selects the worker or approver binding', () => {
  const managed = section(drivers, '### Preparing and activating a managed client');
  const header = ['reservesLaunchId', 'Participant metadata', 'Prebinding input'];
  assert.deepEqual(evidenceRow(managed, header, 'true'), ['nativeLaunchId', 'Native reservation']);
  assert.deepEqual(evidenceRow(managed, header, 'false'), ['driverLaunchId', 'driverReservation']);
});

test('docs: Codex thread/start overrides match the holder and role boundary', () => {
  const holder = section(cli, '## The Codex holder');
  const table = holder.split('`ThreadStartParams.config`')[1].split('\n\n')[1];
  const [header, , ...rows] = table
    .trim()
    .split('\n')
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  const roles = ['worker', 'reviewer', 'approver', 'teamlead', 'reporter', 'orchestrator'];
  assert.deepEqual(rows.map(([role]) => role).sort(), roles.sort());
  for (const [role, ...values] of rows) {
    assert.equal(values.length, header.length - 1);
    for (const effort of [undefined, 'high']) {
      const expected = threadStartConfig({ role, effort });
      const stated = {};
      for (const [index, cell] of values.entries()) {
        if (cell === '-' || (cell === 'effort' && !effort)) continue;
        stated[header[index + 1]] = cell === 'effort' ? effort : JSON.parse(cell);
      }
      assert.deepEqual(stated, expected, role);
    }
  }
  for (const text of [drivers, section(adr008, '## Decision')]) assert.ok(text.includes('03-cli.md#the-codex-holder'));
  assert.match(compact(holder), /first `turn[/]start`.{0,35}persists across wakes/);
  assert.match(compact(holder), /[Aa]dmission.{0,60}role and managed HTTP operations/);
});

test('docs: the generate dry-run rule does not read as the trustedHooks rule', () => {
  assertContains(
    spawn,
    /run reads.{0,16}worktree.{0,95}worktree decides/i,
    /`trustedHooks`.{0,175}main checkout.s working file for Codex.{0,36}index for Cursor/i,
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
  assertContains(participantTools, '1,000,000 UTF-8 bytes', /send.{0,20}separate terminal `result`/i);
  assert.ok(!has(participantTools, 'an `artifact` without `artifactPath`'));
});
const handoff = section(orchestrateSkill, '## Root thread handoff');
test('docs: root rotation checkpoints the run before a fresh conversation', () => {
  assertContains(
    handoff,
    /after.{0,14}batch of tasks or.{0,30}context threshold/i,
    /(?:write|create).{0,12}handoff file.{0,26}root task.s `files\/`/i,
    /new conversation with.{0,10}handoff.{0,12}not.{0,10}old transcript/i,
  );
});
test('docs: no outgoing exit before a continuation route and participant owner are agreed', () => {
  assertContains(
    handoff,
    /after checkpointing.{0,12}agree with.{0,12}owner.{0,24}continuation route.{0,48}responsible.{0,25}original (?:task and its )?participants/i,
    /without.{0,12}agreement.{0,26}checkpoint without dispatching/i,
  );
});
test('docs: fresh root succession requires exact consent and cannot transfer a managed launch', () => {
  assertContains(
    handoff,
    /explicit owner approval.{0,25}active root task.{0,16}full outgoing and incoming session IDs/i,
    'Verify the old session has ended',
    /`lead --resume --task <id>` (?:recovers|resumes).{0,15}same native thread and history/i,
    /mail, participants and Stop receipts (?:stay|remain).{0,12}original task/i,
  );
});
test('docs: ordinary claim checks resolved authority and host exit before transfer', () => {
  assertContains(
    handoff,
    'one authorized claimant',
    /(?:verify|check).{0,14}workspace and store.{0,15}recorded owner.{0,10}incoming harness identity.{0,18}effective mailbox/i,
    /neither an idle turn nor.{0,10}missing or refused wake proves exit/i,
    /only where.{0,26}dispatcher supports.{0,12}registered-peer exception/i,
    /explicitly declared `orchestrator`.{0,27}named root for claim.{0,32}exact-session linked peer/i,
    /only to explicit claim/i,
    /holds only the peer.{0,25}select the peer/i,
    /successful claim.{0,28}select the orchestrator/i,
  );
});
test('docs: an uncertain claim result requires reconciliation, not replay', () => {
  assertContains(
    handoff,
    /changes ownership and binding.{0,15}takes unread mail into history before replying/i,
    'Preserve returned headers and IDs',
    /lost or mismatched reply.{0,20}not retry or probe.{0,18}ordinary mailbox read/i,
    /reconcile ownership and binding.{0,25}non-consuming inspection/i,
    /compare saved IDs.{0,32}`history`.{0,24}does not mark mail read/i,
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
    /`pause` as `status`.{0,20}`promptobus_send`.{0,14}per teamlead/i,
    /before ending.{0,12}turn.{0,36}address saves.{0,20}state file.{0,12}`files\/`.{0,20}own task/i,
    /one-shot timer.{0,16}reset/i,
    /checkpoint.{0,14}idle turn and a timer are not Stop or drain evidence/i,
  );
});
test('docs: pause and continue correlate status without waking an orchestrator or requiring reporter mail', () => {
  assertContains(
    pauseAtLimit,
    /`status` both ways for `pause` and `continue`/i,
    /(?:do not|never) use `question` or `answer`/i,
    /acknowledge with `status`.{0,20}original message ID/i,
  );
  assertContains(
    continueAfterReset,
    /`continue` as `status`.{0,25}`status` acknowledgment.{0,24}`continue` message ID/i,
  );
  assertContains(
    pauseAtLimit,
    /status-only mail (?:does not|cannot) wake.{0,15}root or.{0,26}child `orchestrator`/i,
    /`promptobus_mailbox`.{0,18}own task.{0,20}acknowledgments by sender and.{0,14}outbound message ID/i,
    'leave that participant unconfirmed',
    /reporter cannot send mail.{0,20}not ask.{0,22}acknowledge.{0,12}`pause` or `continue`/i,
    /root records.{0,26}observed status separately.{0,36}not as an acknowledgment/i,
    /read-only reviewer sends.{0,16}state as `status`.{0,25}coordinator to save.{0,32}without gaining write/i,
  );
  assertContains(
    spawn,
    /pause and continue.{0,16}`status`.{0,14}both ways.{0,18}acknowledgments matched by message ID/i,
  );
});
test('docs: continuation uses the same teamlead address and all three inputs without bypassing authority', () => {
  assertContains(
    continueAfterReset,
    'promptobus spawn --teamlead --brief <continuation-file> --task <root> --slug <existing-slug>',
    '- the original brief',
    /previous teamlead.s state file.{0,22}child.s `files\/`/i,
    /unread mail.{0,26}teamlead.{0,24}root and child mailbox slots/i,
    /Codex relift.{0,12}requires.{0,24}retained terminal proof/i,
    /public relift.{0,48}Claude reconnect.{0,22}unverified/i,
    /relift (?:starts|creates) a new session.{0,12}not.{0,10}old conversation/i,
    /child health line.{0,32}accepted generation.{0,10}not inherited/i,
    /startup health.{0,16}does not prove binding, delivery or Stop/i,
    /synthetic reconnect.{0,30}generation and identity.{0,24}do not establish.{0,28}Claude reconnect or public relift/i,
  );
  assertContains(spawn, /`promptobus --help`.{0,16}(?:lists|includes).{0,12}syntax/i);
  assertContains(read('README.md'), 'skills/orchestrate/SKILL.md#planned-whole-run-pause');
});
test('docs: managed root self-Stop acknowledgement is pending until retained proof', () => {
  assertContains(
    orchestrateSkill,
    /managed Codex root stopping itself.{0,18}pending acknowledgement/i,
    /(?:check|verify).{0,18}retained Stop proof.{0,16}another authorized session/i,
  );
});
test('skills: Stop retires a session record only after confirmation, without changing ownership or watch', () => {
  assertContains(
    orchestrateSkill,
    /only confirmed Stop retires.{0,26}session record.{0,16}task, participant and mailbox stay/i,
    /unresolved Stop (?:retains|keeps).{0,10}session record/i,
  );
  assert.ok(!has(orchestrateSkill, "closes one participant's session and retires the harness's record of it"));
  assertContains(
    orchestrateSkill,
    /`dismiss <address>` only stops watching/i,
    /mailbox owner or an approver.{0,36}own recorded session.{0,36}`done` is the owner/i,
  );
});
test('docs: live-cap admission applies across preferences and explicit model choices', () => {
  assertContains(orchestrateSkill, /live-cap admission.{0,22}every automatic and explicit model choice/i);
});
test('docs: Stop decision and driver contract distinguish pending self-Stop from confirmation', () => {
  assertContains(
    read('docs/adr/adr-012-stopping-one-participant-is-a-verb-of-its-own.md'),
    /requires confirmed Stop.{0,14}native Codex participants/i,
    '`--keep-sessions`',
    'A managed orchestrator is eligible',
    /own Stop receives.{0,14}pending acknowledgement/i,
  );
  assertContains(
    read('README.md'),
    /self-Stop can be pending/i,
    /unconfirmed Stop (?:retains|keeps) the record/i,
    /\bconfirmed Stop retires.{0,28}session record/i,
  );
  assertContains(
    cli,
    /unconfirmed synchronous Stop returns exit 1 and retains the record/i,
    /\bconfirmed Stop retires.{0,28}session record/i,
  );
  assertContains(read('docs/reference/05-drivers.md'), /`Driver[.]stopSelf[(]ref[)]` is optional/i);
});
test('docs: every description of the lift order runs the generator after the dependency install', () => {
  assertContains(spawn, /runs \*\*after the dependency install\*\*.{0,46}tool.{0,28}pins.{0,20}lock/i);
  assertContains(installGuide, /`spawn`.{0,26}fresh worktree after.{0,16}checkout and after `npm ci`/i);
  assertContains(orchestrateSkill, /dependency installation.{0,16}first.{0,28}repository generator after/i);
  assertContains(
    drivers,
    /dependencies are installed from package-lock\.json.{0,22}declared repository generator runs/i,
  );
  assertContains(
    adr024,
    /fresh approver worktree.{0,24}dependency install.{0,40}declared generator before launch files/i,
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
    /refused install does not skip the generator.{0,66}enclosing/i,
    /generator that fails after a refused install.{0,40}`npm ci`.{0,15}first/i,
    /note depends on the worktree.{0,10}not on the generator/i,
    /no dependencies.{0,22}`npx --yes/i,
    /git does not answer.{0,55}reported as not checked/i,
    /`generate` is not a manifest producer/i,
    /`package\.json` or `package-lock\.json`.{0,24}gets no install/i,
    /tracked file.{0,20}generator changed.{0,20}reported apart.{0,12}`\.gitignore` cannot cure/i,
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
    /existing approver (?:keeps|retains).{0,16}original harness.{0,16}after it stops/i,
    /refused before native launch.{0,30}not evidence.{0,18}model or native outage/i,
    /rebind rules do not apply to approvers/i,
    /explicit owner authorization.{0,16}fresh owned subject.{0,22}same card.{0,14}fresh results.{0,48}intended harness.{0,22}first approver lift/i,
    /recovery sequence is not verified/i,
    /(?:do not|never) edit, claim or relift.{0,20}approver.{0,20}different harness/i,
    /fresh subject cannot serve as Stop proof.{0,16}old generation/i,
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
      /closed child.{0,32}matching retained Stop proof.{0,20}root close after the claim/i,
      'promptobus_mailbox { claim: true, task: <child> }',
      'done --task <child>',
      'done --task <root>',
      /claiming a live mailbox does not prove Stop/i,
    );
  }
  assertContains(read('README.md'), /root `done` accepts.{0,16}matching retained Stop proof/i);
});
test('docs: a teamlead has one mailbox over its child and root slots, and no drain is documented', () => {
  assertContains(
    addresses,
    /participant has one mailbox.{0,42}address aliases/i,
    /`orchestrator` of a root task \| `teamlead:<slug>` \| all seven \|.{0,28}root slot `teamlead-<slug>`/i,
    /`orchestrator` of a child task \| `root:<root slug>` of that task \| all seven \|.{0,44}`orchestrator` mailbox.{0,24}bound `teamlead:<slug>`/i,
  );
  assertContains(
    spawn,
    /teamlead has one mailbox.{0,35}child task.s `orchestrator`.{0,30}`teamlead:<slug>` in the root/i,
  );
  assert.ok(!has(spawn, 're-delivers before it marks read'));
  assertContains(
    teamleadSkill,
    /teamlead has one mailbox.{0,22}child task.s `orchestrator` slot.{0,20}root `teamlead:<slug>` slot.{0,12}read as one/i,
  );
  assert.ok(
    JSON.parse(read('schemas/bus/message.schema.json')).properties.originTask.description.includes(
      "the root whose orchestrator's mail was delivered into this child task",
    ),
  );
  const mailbox = section(adr('028', 'participant-mailbox'), '## Decision');
  assertContains(
    mailbox,
    /one read.{0,38}every slot.{0,40}oldest message first/i,
    /primary address.{0,80}task and address/i,
  );
  const teamlead = section(adr('026', 'teamlead-one-mailbox'), '## Decision');
  assertContains(teamlead, '`rootTask`', '`teamlead:<slug> → orchestrator`', /no session.{0,36}sends as it/);
});
test("docs: the Codex teamlead's two entries read one mailbox, and ADR-028 states the gate and handover order the code has", () => {
  assertContains(
    drivers,
    /root and sibling mail to `teamlead:<slug>`.{0,18}root slot/i,
    /both MCP entries read.{0,15}one participant mailbox/i,
    /root entry.{0,18}sends as `teamlead:<slug>`/i,
  );
  assert.ok(!has(drivers, "Root mail reaches the child entry's mailbox"));
  assertContains(
    adr('028', 'participant-mailbox'),
    /address alias.{0,20}gated at its primary address/i,
    /`registerWake` checks.{0,12}binding.{0,44}then resolves.{0,20}address alias.{0,18}writes at the primary/i,
  );
});
test('docs: 01-overview § join says an address alias is judged at its primary, by join and by the Stop guard', () => {
  assertContains(
    section(
      read('docs/reference/01-overview.md'),
      '### `join` — entering a task: hand over the contact point and lift a listener',
    ),
    /alias.{0,24}primary address.{0,15}`join`.{0,20}Stop guard/i,
    /does not own.{0,16}child.s `orchestrator`.{0,30}hands over nothing and marks no turn/i,
  );
});
test('docs: done refuses live native Codex work, the managed owner and a Codex reporter included', () => {
  assertContains(
    cli,
    /`done --task <id>` refuses.{0,24}managed owner or another native Codex participant lacks confirmed Stop.{0,10}`--keep-sessions` included/i,
  );
  assert.ok(!has(cli, 'stops the managed owner alongside other managed participants'));
  assertContains(cli, /Codex reporter (?:needs|requires) confirmed Stop before.{0,15}`done`/i);
  assert.ok(!has(cli, 'stops the reporter with the other managed sessions'));
});
test('docs: Codex Stop sends no signal fallback, and managed-root resume is guarded by process liveness', () => {
  assertContains(
    cli,
    /`stop` asks the holder.{0,34}one deadline.{0,28}only after terminal command accounting.{0,18}no signal fallback/i,
  );
  assert.ok(!has(cli, 'sends `SIGKILL` to the process GROUP of the holder pid'));
  assertContains(cli, /retained managed root.{0,30}holder and app-server have both exited.{0,20}`lead --resume/i);
  assert.ok(!has(cli, 'confirm Stop before `lead --resume`'));
  assertContains(drivers, /same native identity once.{0,16}holder and app-server have both exited/i);
  assert.ok(!has(drivers, 'with the same native identity after confirmed Stop.'));
});
const readme = read('README.md');
test('docs: managed resume keeps the owner and requires retained OpenCode and Claude Code history', () => {
  const leadDocs = section(cli, '## Lead');

  assertContains(
    readme,
    /resume.{0,18}retained managed root.{0,28}original native history.{0,12}live or closed owners refuse/i,
  );
  assertContains(leadDocs, /resume uses.{0,16}recorded driver and refuses.{0,16}different one/i);
  assertContains(readme, /resume needs.{0,16}original session and database/i);
  assertContains(leadDocs, /launcher and server must have exited.{0,18}missing session refuses recovery/i);
  assertContains(readme, /resume checks.{0,16}retained conversation.{0,30}fixture coverage only/i);
  assertContains(
    leadDocs,
    /after the launcher and native process have exited/i,
    /missing transcript or a different account store blocks/i,
  );
});

test('docs: the README resumes a managed root after its processes exit and names the native observer package', () => {
  assertContains(
    readme,
    /retained managed Codex root.{0,20}holder and app-server have both exited.{0,15}`lead --resume`.{0,38}only when.{0,12}current-version native binding and captured process births are retained/i,
    /birthless records refuse without migration or state deletion/i,
  );
  assert.ok(!has(readme, 'uses `lead --resume` after confirmed Stop'));
  assertContains(
    readme,
    /optional package.{0,12}`integrations\/bb-native-observer\/`.{0,18}read-only BB dashboard.{0,20}native Promptobus tasks/i,
  );
});
const soloReviewSkill = read('skills/solo-review/SKILL.md');
test('skills: one wording rule for messages to the person, and the asks link to it', () => {
  assert.equal((orchestrateSkill.match(/^## Messages to the person$/gm) || []).length, 1);
  assertContains(
    section(orchestrateSkill, '## Messages to the person'),
    /message to the person.{0,95}read.{0,18}queue.{0,14}run.{0,22}context closed/i,
    /what is asked.{0,12}why.{0,16}each answer changes/i,
    /no term or abbreviation.{0,25}introduced yourself/i,
    /never reach the person without.{0,30}description/i,
    /definition.{0,22}person.{0,20}only after.{0,18}confirm/i,
    /task.{0,16}number and.{0,12}title.{0,18}never by.{0,10}number alone/i,
    /first mention.{0,36}every heading.{0,18}every table row/i,
    /later mentions.{0,20}same paragraph.{0,28}number alone/i,
  );
  assertContains(orchestrateSkill, /question.{0,36}#messages-to-the-person/i);
  assertContains(
    section(orchestrateSkill, '## Choosing a flat task or a tree'),
    /(?:ask|question).{0,30}\(#messages-to-the-person\)/i,
  );
  assertContains(
    section(orchestrateSkill, '### Launch permissions'),
    /agreement.{0,38}\(#messages-to-the-person\)/i,
    /ask.{0,44}\(#messages-to-the-person\)/i,
  );
  assertContains(section(orchestrateSkill, '## Reporter for the person'), /answer.{0,38}\(#messages-to-the-person\)/i);
  assert.ok(!has(section(orchestrateSkill, '## Choosing a flat task or a tree'), 'what each answer changes'));
  assert.ok(!has(section(orchestrateSkill, '### Launch permissions'), 'what each answer changes'));
  assert.ok(!has(section(orchestrateSkill, '## Reporter for the person'), 'what each answer changes'));
  assertContains(
    section(read('docs/reference/03-cli.md'), '## Spawn'),
    /message to the person once.{0,48}\(\.\.\/\.\.\/skills\/orchestrate\/SKILL\.md#messages-to-the-person\)/i,
  );
  assertContains(read('README.md'), /one wording rule.{0,20}message to the person/i);
  assertContains(
    section(section(read('CHANGELOG.md'), '## [0.31.0] — 2026-10-29'), '### Changed'),
    'The orchestration skill words every message to the person once.',
  );
});
test('skills: shipped guidance requires confirmed native Stop before done and a fresh lift after changed owner access', () => {
  assertContains(
    orchestrateSkill,
    /`done` refuses.{0,18}managed root or another native Codex participant lacks confirmed Stop/i,
    /before each model input.{0,20}holder refuses changed owner access.{0,16}requires a fresh lift/i,
  );
  assert.ok(!has(orchestrateSkill, 'the holder reloads fresh access from the original owner account'));
  assertContains(
    orchestrateSkill,
    /refusing while.{0,12}native Codex participant lacks confirmed Stop.{0,12}`--keep-sessions` included/i,
    /unresolved Codex Stop (?:keeps|retains).{0,10}record and private home/i,
  );
  assertContains(
    soloReviewSkill,
    /Codex reviewer.{0,42}`done` refuses.{0,20}native Codex participant lacks confirmed Stop/i,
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
  assert.deepEqual(documentedPath?.split(', ').sort(), REACHABLE_BINARIES.map((name) => `\`${name}\``).sort());
});
test('docs: the bus entry point distinguishes shipped schema paths from wire identifiers', () => {
  const entry = section(read('docs/reference/04-protocol.md'), '### The bus entry point');
  const schema = (name) => JSON.parse(read(`schemas/bus/${name}.schema.json`));
  assertContains(entry, '`promptobus/schemas/bus/`', `\`${schema('participant').$id}\``);
  for (const [model, field] of [
    ['task', 'schemaVersion'],
    ['artifact', 'schemaVersion'],
    ['message', 'protocolVersion'],
  ]) {
    assertContains(entry, `\`${field}: ${schema(model).properties[field].const}\``);
  }
});
test('docs: participant fields and required and optional capabilities match the bus schema', () => {
  const participant = JSON.parse(read('schemas/bus/participant.schema.json'));
  const caps = participant.properties.capabilities;
  const rows = section(read('docs/reference/04-protocol.md'), '## Participant metadata').split('\n');
  const fields = (label) =>
    rows
      .find((row) => row.startsWith(`| ${label} |`))
      ?.match(/`[^`]+`/g)
      ?.map((field) => field.slice(1, -1))
      .sort();
  assert.deepEqual(fields('Participant'), participant.required.sort());
  assert.deepEqual(fields('Required capabilities'), caps.required.sort());
  assert.deepEqual(
    fields('Optional capabilities'),
    Object.keys(caps.properties)
      .filter((key) => !caps.required.includes(key))
      .sort(),
  );
});
test('docs: linked checkout lookup and warden binding keys match the registration checks', () => {
  assertContains(
    section(cli, '## Spawn'),
    '`git rev-parse --path-format=absolute --show-toplevel --absolute-git-dir --git-common-dir`',
  );
  const binding = section(cli, '## Guard and warden')
    .split(/\n\s*\n/)
    .find((paragraph) => paragraph.includes('`healthGeneration`'));
  assert.ok(binding, 'missing binding invalidation keys');
  assertContains(binding, '`driverLaunchId`', '`nativeLaunchId`', '`reviewLaunchId`', '`launchToken`');
});
test('docs: Claude registration distinguishes gone from unknown on the same binding', () => {
  const warden = section(cli, '## Guard and warden');
  const header = [
    'Claude state',
    'Extra inspections on match',
    'Extra inspections on mismatch',
    'Knock on publication',
  ];
  assert.deepEqual(evidenceRow(warden, header, 'gone'), ['1', '0', 'No']);
  assert.deepEqual(evidenceRow(warden, header, 'unknown'), ['0', '0', 'No']);
  assert.ok(warden.includes('](../../test/shared-warden-lifecycle.test.mjs)'));
  assert.ok(read('docs/guides/hooks-and-trust.md').includes('](../reference/03-cli.md#guard-and-warden)'));
});

test('docs: stand routing separates isolated fixtures from live coverage', () => {
  const checks = section(cli, '### Participant live checks');
  const header = ['Client', 'Inventory', 'Coverage'];
  assert.deepEqual(evidenceRow(checks, header, 'Claude stub'), ['Isolated cache', 'sonnet']);
  assert.deepEqual(evidenceRow(checks, header, 'Cursor stub'), ['Isolated cache', 'cursor-grok-4.6-xhigh-fast']);
  const [inventory, covered] = evidenceRow(checks, header, 'Codex stub');
  assert.equal(inventory, 'Stub model/list');
  assert.deepEqual(covered.split(/,\s*/).sort(), ['gpt-5.4-mini', 'gpt-6-astra']);
  assert.deepEqual(evidenceRow(checks, header, 'Live'), ['Selected client', 'User and workspace policy']);
  assert.ok(checks.includes('](../../test/live-routing.mjs)'));
  assert.ok(checks.includes('`PROMPTOBUS_ROUTING_STATE_DIR`'));
});

test('docs: the warden distinguishes reply equality from a permission prompt', () => {
  const guide = read('docs/guides/hooks-and-trust.md');
  const unknown = section(guide, '### `stallStands` — the grace window before a participant has ever spoken');
  const permission = section(
    guide,
    '### `promptStands` — whether a dialog mark is a permission prompt the participant is standing at,',
  );
  const grace = readSource('src/supervisor.js').match(/const SPAWN_GRACE_SEC = (\d+);/)[1];
  const bullets = unknown
    .split('\n- ')
    .slice(1)
    .map((item) => item.split('\n\n')[0]);
  assertContains(
    bullets.find((item) => item.includes('`SPAWN_GRACE_SEC`')),
    `${grace}-second`,
    '`metadata.started`',
  );
  assertContains(
    bullets.find((item) => item.includes('re-knock')),
    '`sent >= since`',
  );
  assertContains(permission, '`sent > since`', '`turn > since`');
});
test('docs: a fetch-then-send pause waits for the delivery mark, and a hold stays a sleep', () => {
  assertContains(
    suiteIsolation,
    '`untilDelivered`',
    '`health.json`',
    'newer `deliveredAt`',
    'Both waits share one deadline',
    /launch turns.{0,14}no preceding knock.{0,14}skip.{0,12}wait/i,
    '`{ wait: ms }`',
    'sleep for the whole interval',
    /lifecycle file.{0,48}journal or a thread file.{0,40}retries.{0,12}torn or missing read/i,
  );
  assertContains(
    section(
      read('docs/guides/hooks-and-trust.md'),
      '### `stallStands` — the grace window before a participant has ever spoken',
    ),
    'contributing.md#suite-isolation',
    '`untilDelivered`',
    '`sent >= since`',
  );
  assertContains(
    read('README.md'),
    /mailbox fetch.{0,32}send waits for.{0,24}`deliveredAt`.{0,24}sleeping a fixed interval/i,
    /pause.{0,18}holds the turn.{0,18}sleep/i,
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.31.0] — 2026-10-29'),
    "The pause between a mailbox fetch and the following send waits for the warden's delivery mark instead of sleeping one tick",
  );
});
test('docs: a probe that parses a file another process writes reads it through readCompleteJson', () => {
  assertContains(
    suiteIsolation,
    /`readCompleteJson`.{0,16}`test\/harness\.mjs`.{0,18}missing or unfinished file as `null`.{0,24}retries/i,
    /bare `JSON\.parse`.{0,24}aborts.{0,24}suite file/i,
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'Live suites no longer abort when they read a half-written marker file under',
  );
});
test('docs: a fixture that starts a copy of the Node executable copies it with copyNodeExecutable', () => {
  assertContains(
    suiteIsolation,
    /copy of the Node executable.{0,24}`copyNodeExecutable`/i,
    /symlink beside.{0,15}copy.{0,18}each.{0,40}rpath directories/i,
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'linked against a shared libnode, such as Homebrew',
  );
});
test('docs: a stand that kills its participants waits for them to die by the clock', () => {
  assertContains(
    suiteIsolation,
    /SIGTERM to every participant.{0,20}waits.{0,30}exit.{0,16}`timeoutMs` in total.{0,12}ten seconds by default/i,
  );
  assertContains(
    section(read('CHANGELOG.md'), '## [0.32.5] — 2026-11-09'),
    'The stub stand waits for killed participants to exit for up to ten seconds',
  );
});
test('docs: a window fixed in milliseconds is stretched by the load of the machine', () => {
  assertContains(
    suiteIsolation,
    /`loadScale\(\)`.{0,55}test\/sandbox\.mjs\).{0,32}child.{0,22}40 ms of CPU time.{0,30}reports.{0,40}clock/i,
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
    /only.{0,22}without a recorded pipeline.{0,36}inferred.{0,16}\*\*Done\*\*/i,
    /under \*\*Next step unconfirmed\*\*.{0,10}not Done/i,
  );
  assert.ok(!has(observerReadme, 'A piece every step has reported on is in **Done**.'));
  assertContains(
    hostReference,
    'An inferred pipeline ends in **Done**.',
    /recorded startup order.{0,30}final column is \*\*Next step unconfirmed\*\*/i,
  );
  assert.ok(!has(hostReference, 'a column per pipeline step plus Done'));
  assertContains(read(`${observerRoot}/dashboard.ts`), "label: run.startSteps ? 'Next step unconfirmed' : 'Done'");
});

test('docs: models probes by default in the orchestrate skill, abandon refuses a BB task, and the sweep ADR keeps artifacts', () => {
  const routing = orchestrateSkill.split('## Model routing')[1].split('\n## ')[0];
  const modes = [...routing.matchAll(/^\| (Default|`--refresh`|`--no-probe`) \| (Yes|No) \| (Yes|No) \|$/gm)];
  assert.deepEqual(
    modes.map((row) => row.slice(1)),
    [
      ['Default', 'Yes', 'Yes'],
      ['`--refresh`', 'Yes', 'Yes'],
      ['`--no-probe`', 'No', 'No'],
    ],
  );
  assert.ok(orchestrateSkill.includes('[--refresh | --no-probe] [--json]'));
  assertContains(
    read('docs/reference/03-cli.md'),
    'A task on the BB lifecycle is refused.',
    /`--yes` applies.{0,18}preview.{0,16}refused without `--older-than`/i,
  );
  assertContains(
    adr('017', 'the-owner-gate-is-a-positive-proof'),
    /artifact records, files and blobs.{0,25}stay with the journal/i,
  );
  assert.ok(
    !has(
      adr('017', 'the-owner-gate-is-a-positive-proof'),
      'the blobs and files of that piece, and the temporary stands may go',
    ),
  );
});

test('docs: automatic native reporter selection applies the shipped reviewer roles', async () => {
  const { launchHarnesses } = await import('../lib/strict-launch.js');
  const { eligibleHarnessesForRole, REGISTRY } = await import('../lib/drivers.js');
  const host = { declaredTools: () => Object.keys(REGISTRY.drivers) };
  const expected = eligibleHarnessesForRole(host, 'reviewer').filter((id) => launchHarnesses('reporter').includes(id));
  assert.ok(!expected.includes('cursor'));
  for (const line of [
    section(cli, '## Report')
      .split('\n')
      .find((line) => line.startsWith('| `reporter` |')),
    drivers.split('\n').find((line) => line.startsWith('| Reporter |')),
  ]) {
    assert.deepEqual(
      [
        ...line
          .split('|')
          .at(-2)
          .matchAll(/`([a-z]+)`/g),
      ]
        .map((m) => m[1])
        .sort(),
      [...expected].sort(),
    );
  }
});

test('docs: the optional Host version gates real managed Claude admission', () => {
  assertContains(
    toolBinDocs,
    /Host supplies no version.{0,30}`readToolVersion`/i,
    /admission requires.{0,22}Claude version of at least 2\.1\.295/i,
    /dry runs (?:do not|never) probe the binary/i,
  );
  assert.ok(!has(toolBinDocs, 'the rest are read to talk to a person'));
});

test('docs: Cursor deny preflight and the final executable check are distinct', () => {
  assertContains(
    toolBinDocs,
    /deny preflight uses.{0,16}nonblank `tool\.version`.{0,60}otherwise.{0,16}`<bin> --version`/i,
    /replaces.{0,16}Host.s version hint.{0,20}own read/i,
    /before pointwise enable.{0,18}driver probes.{0,26}executable again without trusting.{0,12}preflight version/i,
    /bus-only launches skip.{0,12}deny check.{0,30}no classified host MCP server/i,
  );
});
const cursorDenyDocs = section(drivers, '## Cursor: reviewer deny layer');
test('docs: Cursor reads transcripts without writes and snapshots descendants before Stop', () => {
  assertContains(drivers, /searches by chat ID.{0,22}neither path changes.{0,20}registry bytes or the revision/i);
  assertContains(
    cli,
    /snapshots.{0,16}pane.s process tree before.{0,16}`agent persist stop`/i,
    /confirms.{0,12}session is absent.{0,14}reaps.{0,14}recorded tool children/i,
  );
});
test('docs: managed Cursor denial and installed profile qualification are separate', async () => {
  const { MCP_DENY_MEASURED_VERSIONS } = await import('../lib/driver-cursor.js');
  for (const text of [readme, cursorDenyDocs, section(cli, '## Review')]) {
    for (const version of MCP_DENY_MEASURED_VERSIONS) assert.ok(text.includes(version), version);
    assert.ok(text.includes('Mcp(server:tool)'));
  }
  for (const text of [readme, cursorDenyDocs]) {
    assert.match(compact(text), /installed profiles.{0,40}(?:separate|independent) qualification/i);
    assert.match(compact(text), /macOS arm64/);
  }
  for (const token of ['read_probe', 'pb875-read-ok', 'write_probe', 'Error: Permission denied', 'type=result'])
    assert.ok(cursorDenyDocs.includes(token), token);
  assert.match(compact(cursorDenyDocs), /(?:zero|0) handler calls.{0,20}no sink file/i);
  assert.match(compact(cursorDenyDocs), /confirmed Stop.{0,40}service exit.{0,40}absence of new native sessions/i);
  assert.match(compact(drivers), /first-tool.{0,80}require.{0,40}installed-profile verification/);
  assertContains(
    readSource('lib/cursor-persist.js'),
    "Managed selection also requires a fresh start receipt, a new chat ID and the caller's ownership check",
  );
});

test('docs: solo review explains routing, recorded branch points and orphan pickup', () => {
  const soloReview = read('skills/solo-review/SKILL.md');

  assertContains(
    soloReview,
    /recommends `--prefer reliability`/i,
    /explicit `--base <sha\|ref>` takes precedence/i,
    /worker branch.{0,22}merged.{0,16}default branch.{0,15}rewound.{0,18}merge base is unavailable/i,
    'printed `diff base:`',
  );
  assertContains(orchestrateSkill, /repeated `review <path>` without `--task` skips/i);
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
    /transliteration table.{0,14}`src\/protocol\.ts`.{0,18}journal of closed tasks/i,
  );
  assert.ok(!has(read('docs/guides/contributing.md'), 'a run trace quoted in a card'));
});

test('docs: the handover schema describes byte restoration and the installed probe requirements', () => {
  const probeSchema = JSON.parse(read('schemas/bus/handover-record.schema.json')).$defs.mutationProbe;

  const probeFacts = (text) => {
    const statements = compact(text)
      .split(/[.!?]/)
      .filter((line) => !/\b(?:never|not|cannot)\b/i.test(line));
    return {
      restore: statements.some((line) => /\brestores? (?:the )?original bytes\b/i.test(line)),
      decode: statements.some((line) =>
        /(?:regex replacement|--mutate).{0,30}\bdecodes? (?:the )?input as UTF-8\b/i.test(line),
      ),
    };
  };
  const quality = section(read('docs/guides/contributing.md'), '## Source quality');
  const both = { restore: true, decode: true };
  for (const text of [probeSchema.properties.tree.description, quality]) assert.deepEqual(probeFacts(text), both);
  const decode = '`--mutate` decodes input as UTF-8.';
  const restore = 'After the check, restore the original bytes.';
  assert.deepEqual(probeFacts(decode + ' ' + restore), both);
  assert.deepEqual(probeFacts(decode), { restore: false, decode: true });
  assert.deepEqual(probeFacts(restore), { restore: true, decode: false });
  assertContains(read('docs/reference/04-protocol.md'), /restores.{0,20}file from.{0,10}pre-mutation byte snapshot/i);
  assertContains(
    probeSchema.properties.treeLag.description,
    /required when.{0,16}probe tree differs.{0,16}handover tree/i,
  );
  assertContains(
    probeSchema.properties.coverage.description,
    /performed probe requires both establishes and doesNotEstablish/i,
  );
});

test('docs: managedHttp reference lists proveManagedHookStart as optional and BB host/lifecycle docs record strict Host admission', () => {
  assertContains(
    drivers,
    /stageManagedLaunchProvenance`.{0,10}`verifyManagedAdmissionUnderLock`.{0,10}`proveManagedHookStart` hooks.{0,28}`options\.nativeBindingField`/i,
  );
  assert.ok(
    !has(
      drivers,
      '`stageManagedLaunchProvenance` and `verifyManagedAdmissionUnderLock` hooks), and configure `options.nativeBindingField`',
    ),
  );
  assertContains(
    hostReference,
    /`BbContextHost`.{0,26}optional `id`, `version` and `strictLaunchPolicy`/i,
    /`BbHostOptions`.{0,25}optional `resolveOwnerHost`, `resolveStrictHost` and `requireStrictPolicy`/i,
    /`openBbReviewer`.{0,25}optional `beforeStart`.{0,20}`BbReviewerLaunchContext`.{0,22}before `connect`/i,
    /enforce Host launch admission before `thread\/start` and `thread\/resume`/i,
    /`createHostReviewerBridge`.{0,18}`authorizeLaunch`.{0,24}`reviewerBridge` before calling `openBbReviewer`/i,
  );
  assertContains(
    section(cli, '## BB participant lifecycle'),
    /`launchAdmission` RPC on `hostContract`.{0,60}requires an explicit `declared` harness selection/,
    /refusing non-declared selections with `policy-conflict`/,
    /`preflight`, `prepareLaunch` and `final` before `task create`, `participant add`, `participant resume`.{0,20}`thread\/start` \/ `thread\/resume`/,
    /automatic delivery checks `launchAdmission` \(`phase: 'mode'`\)/i,
  );
  const binding =
    compact(section(cli, '## BB participant lifecycle')).match(/binds (`collection`.{0,160}`cwd`) through/)?.[1] ?? '';
  assert.deepEqual(
    [...binding.matchAll(/`([^`]+)`/g)].map(([, name]) => name).sort(),
    ['collection', 'projectId', 'environmentId', 'providerId', 'threadId', 'task', 'participant', 'role', 'cwd'].sort(),
  );
});

test('docs: guides reflect declared strict-Host BB selection and current worktree ignore roots', () => {
  assertContains(
    read('docs/guides/bb-plugins.md'),
    /launch admission requires.{0,16}explicit `declared` harness selection.{0,30}non-declared selections with `policy-conflict`.{0,20}binds every decision/i,
  );
  assertContains(
    read('docs/guides/contributing.md'),
    /worktrees under `\.promptobus-worktrees` and `\.claude\/worktrees`.{0,12}stay out/i,
  );
  assert.ok(!has(read('docs/guides/contributing.md'), 'agent worktrees under `.claude/worktrees` — stay out'));
});

function wakeFix(text) {
  const versions = text.match(/^## \[.+$/gm) ?? [];
  const heading = versions.find((line) => /^## \[0\.40\.0\] — \d{4}-\d{2}-\d{2}$/.test(line)) ?? '## [Unreleased]';
  const index = versions.indexOf(heading);
  if (index < 0 || !versions[index + 1]?.startsWith('## [0.39.0]')) return [];
  const fixed = section(section(text, heading), '### Fixed');
  const rows = fixed
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll('`', '').replace(/\s+/g, ' ')),
    );
  const head = rows.findIndex((row) => row.join('/') === 'Activation/registerWake/First MCP tool call');
  return head < 0
    ? []
    : rows
        .slice(head + 2)
        .filter(([mode]) => mode === 'pull' || mode === 'push')
        .sort();
}

test('docs: 0.40.0 records how missing registerWake affects the first MCP call', () => {
  const expected = [
    ['pull', 'absent', 'join'],
    ['push', 'absent', 'error'],
  ];
  assert.deepEqual(wakeFix(changelog), expected);
});

test('docs: later Unreleased or another release cannot supply the wake fix', () => {
  const fix = [
    '### Fixed',
    '| Activation | registerWake | First MCP tool call |',
    '| --- | --- | --- |',
    '|  push | absent | error |',
    '| pull | absent  | join |',
  ].join('\n');
  const current = '## [0.40.0] — 2030-01-01';
  const next = '## [Unreleased]';
  const older = '## [0.39.0] — 2026-12-07';
  for (const header of [next, current, next + '\n' + current]) {
    assert.equal(wakeFix([header, fix, older].join('\n')).length, 2);
  }
  assert.deepEqual(wakeFix([next, fix, current, older].join('\n')), []);
  assert.deepEqual(wakeFix([current, older, fix].join('\n')), []);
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
