import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Consumer documentation stands without a task record or a private run file.
// This list is the set. docs/adr/ is outside it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { linksOf } from '../scripts/docs-links.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const trackedSet = new Set(tracked);

const roots = ['README.md', 'docs/README.md', 'docs/GLOSSARY.md', 'docs/ROADMAP.md'];
const agentsDir = ['.', 'agents'].join('');
const projectSkills = `${agentsDir}/skills/`;
const trees = ['docs/roadmap/', 'docs/guides/', 'docs/reference/', 'skills/', projectSkills];
const fixtureReadme = (file) => file.startsWith('test/fixtures/') && file.endsWith('/README.md');

export const consumerDocs = tracked.filter(
  (file) =>
    file.endsWith('.md') &&
    (roots.includes(file) || trees.some((prefix) => file.startsWith(prefix)) || fixtureReadme(file)),
);

const adrRow = /^\| \[adr\//;
const adrRule = /^Create a new ADR with /;

const texts = new Map(consumerDocs.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]));
function linesOf(file) {
  return texts
    .get(file)
    .split('\n')
    .flatMap((line, index) => {
      if (file === 'docs/README.md' && (adrRow.test(line) || adrRule.test(line))) return [];
      return [{ file, line: index + 1, text: line }];
    });
}

const body = consumerDocs.flatMap(linesOf);
const taskId = /\bPB-\d+(?:\.\d+)?\b/;
const reportSection = /REPORT §/;
const productNames = new Map(
  Object.entries({
    'README.md': ['.mcp.json', 'task.json'],
    'docs/GLOSSARY.md': ['telemetry.jsonl'],
    'docs/guides/contributing.md': ['health.json'],
    'docs/guides/hooks-and-trust.md': ['hooks.json', 'state.json'],
    'docs/guides/install.md': ['.mcp.json'],
    'docs/guides/model-routing.md': ['auth.json', 'task.json'],
    'docs/reference/01-overview.md': ['holder.json', 'migrated.json', 'migrating.json', 'model-routing.json'],
    'docs/reference/02-host.md': ['auth.json', 'telemetry.jsonl'],
    'docs/reference/03-cli.md': [
      '.mcp.json',
      'auth.json',
      'health.json',
      'holder.json',
      'hooks.json',
      'promptobus-owner.json',
      'stalls.json',
      'task.json',
      'telemetry.jsonl',
    ],
    'docs/reference/04-protocol.md': ['health.json', 'review-findings.txt', 'stalls.json', 'task.json'],
    'docs/reference/05-drivers.md': ['auth.json', 'hooks.json'],
    'test/fixtures/codex-app-server/0.164.0/README.md': ['hooks.json'],
  }),
);

/** Destinations come from the documentation-link parser, including titles and reference links. */
function destinations(text) {
  return linksOf(text).flatMap((link) => (link.dest == null ? [] : [{ line: link.line, dest: link.dest }]));
}

function localFile(dest) {
  if (!dest || /^[a-z][a-z0-9+.-]*:/i.test(dest)) return null;
  return dest.split('#')[0].split('?')[0];
}

function sameRepoTaskDest(dest) {
  if (!/^https?:\/\//i.test(dest)) return null;
  let url;
  try {
    url = new URL(dest);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase() !== 'github.com') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 5) return null;
  if (parts[0].toLowerCase() !== 'velklish' || parts[1].toLowerCase() !== 'promptobus') return null;
  if (parts[2] !== 'blob' && parts[2] !== 'tree') return null;
  const rest = decodeURIComponent(parts.slice(3).join('/'));
  const at = rest.search(/(?:^|\/)docs\/(?:backlog|archive)\//i);
  if (at !== -1) return rest.slice(at === 0 ? 0 : at + 1);
  return /(?:^|\/)docs\/TRACKS\.md$/i.test(rest) ? 'docs/TRACKS.md' : null;
}

function isTracker(dest) {
  if (sameRepoTaskDest(dest)) return true;
  const file = localFile(dest);
  if (file == null) return false;
  return /(?:^|\/)(?:backlog|archive)\//i.test(file) || /(?:^|\/)TRACKS\.md$/i.test(file);
}

function candidates(fromRel, raw, inline) {
  const clean = localFile(raw);
  if (clean == null || clean === '') return [];
  if (clean.startsWith('./') || clean.startsWith('../')) {
    return [path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), clean))];
  }
  if (clean.startsWith('/')) return [path.posix.normalize(clean.slice(1))];
  if (clean.includes('/')) {
    return [path.posix.normalize(clean), path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), clean))];
  }
  const besideDoc = path.posix.join(path.posix.dirname(fromRel), clean);
  return inline ? [clean, besideDoc] : [besideDoc];
}

function isTrackedPath(cands) {
  return cands.some((cand) => trackedSet.has(cand));
}

// Templates (`<…>`, `*`) are skipped in isPrivateEvidence; an untracked concrete name passes only
// as a product file, a listed location, or a naming example below.
const namingExamples = new Map([
  ['docs/reference/04-protocol.md', new Set(['.gates-t2.json', 'gates-t2.json', 'gates-x-2.json'])],
  ['docs/guides/bb-plugins.md', new Set(['release.json'])],
]);
const productLocations = new Set([
  '~/.promptobus/model-routing.json',
  '~/.promptobus/model-routing/cache.json',
  `~/${agentsDir}/model-routing/cache.json`,
  `${agentsDir}/installed.json`,
  `${agentsDir}/tools.json`,
  `${agentsDir}/manifest.json`,
  `${agentsDir}/promptobus-install-owner.json`,
  `${agentsDir}/promptobus-install-owner.previous.json`,
  '.promptobus/manifest.json',
  '.claude/settings.json',
  '~/.claude/.credentials.json',
  '~/.claude/plugins/known_marketplaces.json',
  '.cursor/mcp.json',
  '~/.cursor/mcp.json',
  '.cursor/cli.json',
  '.cursor/hooks.json',
  '~/.cursor/cli-config.json',
  '.codex/hooks.json',
  '~/.codex/hooks.json',
  '$CODEX_HOME/hooks.json',
  'waits/warden.exit.json',
  'waits/warden.gen.json',
  'integrations/bb/dist/build-manifest.json',
  '.promptobus/message-order.json',
  '.bb/plugins.json',
  'node_modules/.cache/promptobus-test-ledger.jsonl',
]);

function isPlaceholder(clean, fromRel) {
  if (clean.includes('/')) return false;
  if (/^\.(?:json|jsonl|txt)$/.test(clean)) return true;
  if (namingExamples.get(fromRel)?.has(clean)) return true;
  return productNames.get(fromRel)?.includes(clean) ?? false;
}

function isDocumentedProductLocation(clean) {
  return productLocations.has(clean);
}

function isPrivateEvidence(raw, fromRel, inline = false) {
  const clean = localFile(raw);
  if (clean == null || /[\s*<>{}]/.test(clean)) return false;
  if (!/\.(?:json|jsonl|txt)$/i.test(clean)) return false;
  if (isTrackedPath(candidates(fromRel, clean, inline))) return false;
  if ((inline && isPlaceholder(clean, fromRel)) || isDocumentedProductLocation(clean)) return false;
  return true;
}

function evidenceIn(text, fromRel) {
  const hits = [];
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    if (isPrivateEvidence(match[1].trim(), fromRel, true)) hits.push(match[1].trim());
  }
  for (const link of destinations(text)) {
    if (isPrivateEvidence(link.dest, fromRel)) hits.push(link.dest);
  }
  for (const match of text.matchAll(/\blive\.[A-Za-z0-9]+\b/g)) hits.push(match[0]);
  return hits;
}

const taskIds = body.filter((row) => taskId.test(row.text));
const reports = body.filter((row) => reportSection.test(row.text));
const trackerLinks = [...texts.entries()].flatMap(([file, text]) =>
  destinations(text)
    .filter((link) => isTracker(link.dest))
    .map((link) => ({ file, line: link.line, target: link.dest })),
);
const artifacts = [...texts.entries()].flatMap(([file, text]) => {
  const hits = evidenceIn(text, file);
  if (hits.length === 0) return [];
  return hits.map((name) => ({ file, line: 0, name }));
});

const show = (rows, extra = (_row) => '') => rows.map((row) => `${row.file}:${row.line}${extra(row)}`).join('; ');

const titled = destinations('[history](../archive/LOG.md "history")');
const referenced = destinations('[history][record]\n\n[record]: ../archive/LOG.md');
const archiveUrl = destinations(
  '[measurement](https://github.com/Velklish/promptobus/blob/main/docs/archive/LOG.md#pb-243)\n' +
    '[queue](https://github.com/Velklish/promptobus/tree/release/1.0/docs/backlog/README.md)',
);
const foreignUrl = destinations('[codex](https://github.com/openai/codex/blob/main/codex-rs/README.md)');
const fromGuide = 'docs/guides/example.md';

test('docs: the consumer set is non-empty', () => assert.ok(consumerDocs.length >= 8, String(consumerDocs.length)));
test('docs: the consumer set includes fixture READMEs and shipped skills', () =>
  assert.ok(
    consumerDocs.includes('test/fixtures/codex-app-server/0.146.0/README.md') &&
      consumerDocs.includes('docs/guides/model-routing.md') &&
      consumerDocs.includes('docs/guides/releasing.md') &&
      consumerDocs.includes('skills/orchestrate/SKILL.md') &&
      !consumerDocs.some((file) => file.startsWith('docs/adr/')),
    String(consumerDocs.length),
  ));
test('docs: archive index preserves bulk-fold provenance and date facts', () => {
  const archiveRow =
    texts
      .get('docs/README.md')
      ?.split('\n')
      .find((line) => line.startsWith('| `archive/` |')) ?? '';
  assert.ok(
    archiveRow.includes('The first 312 journal entries, ending at task 249, are in number order') &&
      archiveRow.includes('each names the last commit touching the task directory') &&
      archiveRow.includes('uses the fold date if `result.md` had no closing date'),
    archiveRow,
  );
});
test('docs: consumer set has no task identifier', () => assert.equal(taskIds.length, 0, show(taskIds)));
test('docs: consumer set does not link into the tracker', () =>
  assert.equal(
    trackerLinks.length,
    0,
    show(trackerLinks, (row) => ` -> ${row.target}`),
  ));
test('docs: a titled inline link into the archive is refused', () =>
  assert.ok(
    titled.some((link) => isTracker(link.dest)),
    titled.map((link) => link.dest).join(','),
  ));
test('docs: a reference link into the archive is refused', () =>
  assert.ok(
    referenced.some((link) => isTracker(link.dest)),
    referenced.map((link) => link.dest).join(','),
  ));
test('docs: a same-repository archive URL is refused', () =>
  assert.ok(
    archiveUrl.length === 2 && archiveUrl.every((link) => isTracker(link.dest)),
    archiveUrl.map((link) => link.dest).join(','),
  ));
test('docs: an unrelated external link is not a task link', () =>
  assert.ok(
    foreignUrl.length > 0 && foreignUrl.every((link) => !isTracker(link.dest)),
    foreignUrl.map((link) => link.dest).join(','),
  ));
test('docs: consumer set cites no missing run artifact', () =>
  assert.equal(
    artifacts.length,
    0,
    show(artifacts, (row) => ` ${row.name}`),
  ));
for (const [name, sample, refused] of [
  ['a relative evidence path', '`runs/codex-stop-live-evidence.json`', 'runs/codex-stop-live-evidence.json'],
  ['an evidence link', '[log](../runs/session.txt)', '../runs/session.txt'],
  ['a jsonl transcript', '`session.jsonl`', 'session.jsonl'],
  ['a text transcript', '`turn.txt`', 'turn.txt'],
  ['a stand locator', 'shown in `live.ej1Piv`', 'live.ej1Piv'],
]) {
  test(`docs: ${name} is refused`, () => {
    const evidence = evidenceIn(sample, fromGuide);
    assert.ok(evidence.includes(refused), JSON.stringify({ sample, evidence }));
  });
}
test('docs: a tracked fixture file is not a missing artifact', () => {
  assert.equal(
    evidenceIn('`test/fixtures/codex-app-server/0.146.0/TokenUsage-0.146.0-2026-09-12.json`', fromGuide).length,
    0,
  );
  assert.equal(
    evidenceIn('`TokenUsage-0.146.0-2026-09-12.json`', 'test/fixtures/codex-app-server/0.146.0/README.md').length,
    0,
  );
});
test('docs: a bare evidence name is refused even when a tracked file shares its basename', () => {
  assert.ok(trackedSet.has('schemas/bus/handover-record.schema.json'));
  assert.ok(evidenceIn('`handover-record.schema.json`', fromGuide).includes('handover-record.schema.json'));
  assert.ok(evidenceIn('[record](handover-record.schema.json)', fromGuide).includes('handover-record.schema.json'));
  assert.equal(evidenceIn('[schema](../../schemas/bus/handover-record.schema.json)', fromGuide).length, 0);
});
test('docs: the contributor example uses this repository’s runner without a consumer path', () => {
  assert.ok(trackedSet.has('test/run.mjs'));
  assert.ok(
    texts.get('docs/guides/contributing.md').includes('`pgrep -f "test/run.mjs"` matches a command-line substring'),
  );
  assert.ok(!texts.get('docs/guides/contributing.md').includes(['cli', 'test', 'run.mjs'].join('/')));
});
test('docs: a product placeholder is not a missing artifact', () => {
  assert.equal(evidenceIn('`promptobus.json`', fromGuide).length, 0);
  assert.equal(evidenceIn('`~/.promptobus/model-routing.json`', fromGuide).length, 0);
  assert.equal(evidenceIn('`.cursor/hooks.json`', fromGuide).length, 0);
  assert.equal(evidenceIn('`waits/warden.exit.json`', fromGuide).length, 0);
});
test('docs: only the canonical BB build manifest location is a product artifact', () => {
  assert.equal(evidenceIn('`integrations/bb/dist/build-manifest.json`', fromGuide).length, 0);
  assert.ok(
    ['runs/proof/build-manifest.json', 'other/dist/build-manifest.json', 'dist/build-manifest.json'].every((name) =>
      evidenceIn(`\`${name}\``, fromGuide).includes(name),
    ),
  );
});
test('docs: only the canonical Claude marketplace registry location is a product artifact', () => {
  assert.equal(evidenceIn('`~/.claude/plugins/known_marketplaces.json`', fromGuide).length, 0);
  assert.ok(
    ['runs/proof/known_marketplaces.json', '~/.claude/plugins/run-evidence.json'].every((name) =>
      evidenceIn(`\`${name}\``, fromGuide).includes(name),
    ),
  );
});
test('docs: a relative product-named capture is refused', () => {
  assert.ok(evidenceIn('`../runs/proof/state.json`', fromGuide).includes('../runs/proof/state.json'));
  assert.ok(evidenceIn('`../runs/.mcp.json`', fromGuide).includes('../runs/.mcp.json'));
});
test('docs: bare product names are local prose exceptions, not capture names or links', () => {
  assert.ok(
    ['state.json', 'cache.json', 'hooks.json'].every((name) => evidenceIn(`\`${name}\``, fromGuide).includes(name)),
  );
  assert.equal(evidenceIn('`hooks.json`', 'docs/guides/hooks-and-trust.md').length, 0);
  assert.ok(evidenceIn('[capture](hooks.json)', 'docs/guides/hooks-and-trust.md').includes('hooks.json'));
});
test('docs: only the native store message-order head location is a product artifact', () => {
  assert.equal(evidenceIn('`.promptobus/message-order.json`', fromGuide).length, 0);
  assert.ok(
    ['message-order.json', 'runs/proof/message-order.json', 'other/.promptobus/message-order.json'].every((name) =>
      evidenceIn(`\`${name}\``, fromGuide).includes(name),
    ),
  );
});
test('docs: a concrete gates or handover path is refused', () => {
  assert.ok(evidenceIn('`../runs/gates-review.json`', fromGuide).includes('../runs/gates-review.json'));
  assert.ok(evidenceIn('`../runs/handover-note.json`', fromGuide).includes('../runs/handover-note.json'));
});
test('docs: a bare gates or handover capture is refused', () => {
  assert.ok(evidenceIn('`gates-review.json`', fromGuide).includes('gates-review.json'));
  assert.ok(evidenceIn('[record](handover-review.json)', fromGuide).includes('handover-review.json'));
});
test('docs: a concrete capture under a product root is refused', () => {
  assert.ok(
    evidenceIn('`.promptobus/tasks/run-20260927/files/evidence.json`', fromGuide).includes(
      '.promptobus/tasks/run-20260927/files/evidence.json',
    ),
  );
  assert.ok(
    evidenceIn('`~/.promptobus/tasks/run-20260927/files/gates-w.json`', fromGuide).includes(
      '~/.promptobus/tasks/run-20260927/files/gates-w.json',
    ),
  );
});
test('docs: a record template and a documented product location are not captures', () => {
  assert.equal(evidenceIn('`gates-<slug>.json` `handover-*.json` `.promptobus/manifest.json`', fromGuide).length, 0);
  assert.equal(evidenceIn('`~/.claude/jobs/<id>/state.json` `$CODEX_HOME/hooks.json`', fromGuide).length, 0);
});
test('docs: the gate-record naming examples are legal in 04-protocol only', () => {
  assert.equal(
    evidenceIn('`.gates-t2.json` `gates-t2.json` `gates-x-2.json`', 'docs/reference/04-protocol.md').length,
    0,
  );
  assert.ok(
    ['.gates-t2.json', 'gates-t2.json', 'gates-x-2.json'].every((name) =>
      evidenceIn(`\`${name}\``, fromGuide).includes(name),
    ),
  );
});
test('docs: consumer set cites no unidentified report section', () => assert.equal(reports.length, 0, show(reports)));
test('docs: the planning snapshot is not a tracked file', () =>
  assert.ok(!trackedSet.has('docs/TRACKS.md') && !existsSync(path.join(root, 'docs/TRACKS.md')), 'docs/TRACKS.md'));

test('docs: the roadmap links the three designs outside the operational guides and reference', () => {
  const links = destinations(texts.get('docs/ROADMAP.md')).map(({ dest }) => dest.split('#')[0]);
  for (const name of [
    'managed-participant-launch-design',
    'bb-participant-transition-design',
    'review-dispatch-proposal',
  ]) {
    const target = `roadmap/${name}.md`;
    assert.ok(links.includes(target), target);
    assert.ok(texts.has(`docs/${target}`), target);
    assert.ok(!trackedSet.has(`docs/guides/${name}.md`), name);
    for (const [file, text] of texts) {
      if (/^docs\/(guides|reference)\//.test(file)) assert.ok(!text.includes(`${name}.md`), file);
    }
  }
});

test('docs: manual reviewer entry points name the command and the BB evidence input', () => {
  const host = texts.get('docs/reference/02-host.md');
  for (const [command, options] of [
    ['promptobus review <path>', ['--title', '--task']],
    ['bb promptobus participant add', ['--launch-context', '--evidence-manifest']],
  ]) {
    const row = host.split('\n').find((line) => line.startsWith('| ') && line.includes(`\`${command}\``));
    assert.ok(row, command);
    const [, , trigger, , inputs] = row.split('|').map((cell) => cell.trim());
    assert.equal(trigger, 'Owner request', command);
    for (const flag of options) assert.ok(inputs.includes(`\`${flag}\``), flag);
  }
});

test('the roadmap records the approved dispatch planning scope and separate pilot', () => {
  const plan = texts.get('docs/roadmap/review-dispatch-proposal.md');
  const budget = plan
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .map((line) => line.split('|').map((s) => s.trim()));
  const row = (scope) => budget.find((cells) => cells[1] === scope)?.slice(2, 4);
  assert.deepEqual(row('BB design'), ['Approved', 'BB only']);
  assert.deepEqual(row('Implementation'), ['Separate assignment', 'Disabled by default']);
  const [replay, synthetic] = row('Synthetic replay');
  assert.equal(replay, 'Approved budget');
  assert.match(synthetic, /\b12 synthetic scenarios\b/);
  assert.match(synthetic, /\b120-second idle alert\b/);
  const [pilot, limits] = row('Live pilot');
  assert.equal(pilot, 'Separate explicit authorization');
  assert.match(limits, /\b60-second busy window\b/);
  assert.match(limits, /\b15 minutes\b/);
  assert.match(limits, /\bone correction per arm\b/);
});

function currentStateViolations(file, text) {
  if (!file.endsWith('.md') || file === 'CHANGELOG.md' || /^docs\/(?:archive|backlog)\//.test(file)) return [];
  const violations = [];
  if (taskId.test(text)) violations.push('task identifier');
  const narrative =
    /\b(?:(?:since|until|prior to|starting (?:in|with)) (?:version |release )?v?\d+\.\d+\.\d+|(?:(?:version|release|promptobus|in|at) v?|v)\d+\.\d+\.\d+,? (?:we |it |promptobus )?(?:adds?|added|introduces?|introduced|changes?|changed|removes?|removed|raises?|raised|replaces?|replaced|drops?|dropped|was released)\b)/i;
  const prose = text.replace(/\s+/g, ' ');
  if (
    narrative.test(prose) ||
    /\bbefore the fix\b.{1,180}\bafterwards\b/i.test(prose) ||
    /\b(?:was|were) (?:installed|enabled|supported) until (?:the )?v?\d+\.\d+\.x (?:line|series)\b/i.test(prose) ||
    /\bfor (?:(?:release|version) )?v?\d+\.\d+\.\d+, (?:run|use|install|perform|check|verify|validate|execute|skip|test)\b/i.test(
      prose,
    ) ||
    /\b(?:measured|observed) (?:on )?\d{4}-\d{2}-\d{2} (?:on|in|during) (?:a |an |the )?(?:live )?(?:worker|run|session|stand|test|probe)\b/i.test(
      prose,
    ) ||
    /\b(?:was|were) (?:added|introduced|changed|removed|replaced|dropped) in (?:version |release )?v?\d+\.\d+\.\d+\b/i.test(
      prose,
    )
  )
    violations.push('release history');
  if (/\brun (?=[a-f]*\d)[a-f\d]{5,12}\b/i.test(prose) && !file.startsWith('test/fixtures/'))
    violations.push('run identifier');
  for (const { dest } of destinations(text)) {
    if (
      /^(?:file:|\/(?:Users|home|private|tmp|var)\/)|(?:^|\/)\.bb\/thread-storage\/|(?:^|\/)(?:runs|private|evidence)\/.*\.(?:md|log|html?)\b/i.test(
        dest,
      )
    ) {
      violations.push(dest);
    }
  }
  return violations;
}

test('docs: working documents and shipped instructions describe current state', () => {
  const problems = [];
  for (const file of tracked.filter((name) => name.endsWith('.md'))) {
    const text = texts.get(file) ?? readFileSync(path.join(root, file), 'utf8');
    for (const problem of currentStateViolations(file, text)) problems.push(`${file}: ${problem}`);
  }
  assert.deepEqual(problems, []);
});

test('docs: current requirements, formats and installation pins are distinct from release history', () => {
  const guide = 'docs/guides/install.md';
  assert.deepEqual(currentStateViolations('AGENTS.md', '## Archived task identities\n\nSee PB-123.4.'), [
    'task identifier',
  ]);
  for (const sample of [
    'The hook was installed until the 0.6.x line.',
    'At v0.6.0 it changed fourteen lines.',
    'Before the fix neither request included `skills.config`.\nAfterwards both did.',
    'At version 1.2.3,\nit removed the file.',
    'For 0.32.3, run macOS validation locally.',
    'For version\n0.32.3,\nrun validation.',
    'For v0.32.3, verify the release.',
    'Version 0.32.1 raises the minimum from Node.js 20.',
    'Since v1.2.3 the client retries.',
    'This command was introduced in version 0.32.1.',
    'In 0.35.0, we added a CLI command.',
    'Observed 2026-09-12 on a live worker of a run.',
    'Measured at the end of run 0911e.',
    'Promptobus 1.2.3\nremoved the flag.',
    'See PB-123.4.',
    '[report](/tmp/run.md)',
    '[report](file:///tmp/run.md)',
    '[log](../runs/qualification.log)',
    '[proof][id]\n\n[id]: ../../.bb/thread-storage/abc/report.md',
  ]) {
    assert.ok(currentStateViolations(guide, sample).length, sample);
    for (const file of ['CHANGELOG.md', 'docs/archive/LOG.md', 'docs/backlog/active/example.md']) {
      assert.deepEqual(currentStateViolations(file, sample), []);
    }
  }
  for (const sample of [
    'Pin the package at v0.6.0 for this example.',
    'At v2.1.295 the managed launch requires a service grant.',
    'Requires BB >=0.50.1',
    'Record both profiles before the first turn and compare the results afterwards.',
    'The old holder must exit before the replacement starts.',
    'Use the pinned `promptobus` GitHub release `v0.28.0` in an isolated temporary installation.',
    'For BB >=0.50.1, run `bb plugin list`.',
    'For format version 1.2.3, check the header.',
    'Format version 1.2.3',
    'npm install github:Velklish/promptobus#v1.2.3',
  ]) {
    assert.deepEqual(currentStateViolations(guide, sample), []);
  }
});
