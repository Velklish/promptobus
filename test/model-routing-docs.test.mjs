import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { createStandaloneHost } from '../dist/host-index.js';
import { loadCatalog } from '../lib/model-routing/catalog.js';
import { spentWindow, usageWindows } from '../lib/model-routing/adapter-claude.js';
import { SOURCES } from '../lib/model-routing/sources.js';
import { REGISTRY } from '../lib/drivers.js';

const guide = readFileSync(new URL('../docs/guides/model-routing.md', import.meta.url), 'utf8');
const cli = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
const glossary = readFileSync(new URL('../docs/GLOSSARY.md', import.meta.url), 'utf8');
const roadmap = readFileSync(new URL('../docs/ROADMAP.md', import.meta.url), 'utf8');
const drivers = readFileSync(new URL('../docs/reference/05-drivers.md', import.meta.url), 'utf8');
const adr = readFileSync(
  new URL('../docs/adr/adr-005-local-evidence-for-native-model-selection.md', import.meta.url),
  'utf8',
);
const orchestrate = readFileSync(new URL('../skills/orchestrate/SKILL.md', import.meta.url), 'utf8');

const section = (text, heading) => text.split(heading)[1]?.split(/\n#+ /)[0] ?? '';
const registryPassages = [
  glossary.match(/^\| harness \|.*$/m)?.[0],
  roadmap.match(/^2\. \*\*.*harnesses in one CLI\..*$/m)?.[0],
  drivers.match(/The CLI registry contains [\s\S]*?\. This is a source inventory/)?.[0],
];
test('routing docs: current harness inventories match the registry', () => {
  for (const passage of registryPassages)
    assert.deepEqual(
      [...passage.matchAll(/`([a-z]+)`/g)].map((m) => m[1]),
      Object.keys(REGISTRY.drivers),
    );
});
test('routing skill and reference require evidence, permission and deliberate changes', () => {
  for (const doc of [guide, cli, orchestrate]) {
    assert.match(doc, /--prefer/);
    assert.match(doc, /--allow-payg/);
    assert.match(doc, /feedback/);
    assert.doesNotMatch(doc, /models strategy|models calibrate/);
  }
  assert.match(cli, /New records omit both historical fields/);
  assert.match(guide, /cannot add another vote/);
  assert.match(guide, /separates cached inventory, usage and exhaustion/);
  assert.match(adr, /90 days/);
  assert.match(guide, /without linked feedback/);
  assert.match(guide, /declared routed step inherits the restrictions on its catalog role/);
  assert.match(cli, /declared routed step with a catalog role/);
});
test('routing docs: connected sources and Cursor verdicts form complete tables', () => {
  const sources = section(guide, '## Connecting local sources').split('|---|---|---|\n')[1].split('\n\n')[0];
  const ids = [...sources.matchAll(/^\| `([a-z]+)` \| [^|]+ \| [^|]+ \|$/gm)].map((m) => m[1]);
  assert.deepEqual(ids.sort(), [...SOURCES].sort());
  const cursor = section(cli, '### Cursor\n')
    .split('| What the probe sees | Verdict |\n|---|---|\n')[1]
    .split('\n\n')[0];
  assert.match(cursor, /401 or 403.*keychain.*`unavailable` \/ `not_authenticated`/);
  assert.match(cursor, /401 or 403.*`CURSOR_API_KEY`.*`unknown` \/ `quota_unknown`/);
});
test('routing docs: consumer validation uses exported entries and a working overlay', async () => {
  for (const doc of [guide, cli]) assert.ok(doc.includes('02-host.md#model-routing-paths'));
  const reference = readFileSync(new URL('../docs/reference/02-host.md', import.meta.url), 'utf8');
  const example = section(reference, '## Model-routing paths').split('```js\n')[1].split('```')[0];
  const { routingDiagnosis } = await import('promptobus/integration');
  const { runPromptobus } = await import('promptobus/cli');
  assert.ok(example.includes("import { routingDiagnosis } from 'promptobus/integration'"));
  assert.ok(example.includes("import { runPromptobus } from 'promptobus/cli'"));
  assert.ok(example.includes('await routingDiagnosis(host)'));
  assert.ok(example.includes("await runPromptobus(['models', 'validate'], { host })"));
  const cwd = makeSandbox('promptobus-test-routing-docs-');
  writeFileSync(path.join(cwd, 'promptobus.json'), JSON.stringify({ tools: ['codex'] }));
  const host = createStandaloneHost({ cwd, routingStateDir: path.join(cwd, 'state') });
  const file = host.routingPaths().overlays.at(-1).path;
  mkdirSync(path.dirname(file), { recursive: true });
  const policy = section(guide, '## The overlay to copy').split('```json\n')[1].split('```')[0];
  writeFileSync(file, policy);
  assert.deepEqual((await routingDiagnosis(host)).errors, []);
  assert.equal(await runPromptobus(['models', 'validate'], { host }), 0);
  const { account, caps } = loadCatalog({ host }).policy;
  assert.deepEqual(account.codex.covered, ['example']);
  assert.equal(account.codex.subscription, 'work');
  assert.equal(caps.codex, 2);
  assert.equal(readFileSync(file, 'utf8'), policy);
});

test('routing docs: account comparisons require matching subscriptions and fresh windows for percentages', () => {
  const account = section(guide, '## Comparing candidates').split('|---|---|---|\n')[1].split('\n\n')[0];
  const rows = Object.fromEntries(
    account
      .trim()
      .split('\n')
      .map((line) => {
        const [, scope, end, tokens] = line.split('|').map((s) => s.trim());
        return [scope, [end, tokens]];
      }),
  );
  assert.deepEqual(rows, {
    'Same label, fresh matching window': ['Measured', 'Requires complete totals'],
    'Same label, stale window': ['Unknown', 'Requires complete totals'],
    'Different label': ['Unknown', 'Unavailable'],
    'No label at either end, fresh matching window': ['Measured', 'Unavailable'],
  });
});

const inventory = section(guide, '### Claude Code adapter:');
const lateLimit = guide;
const telemetry = section(guide, '### Participant telemetry: the collecting half');
const cacheGuide = section(guide, '### The availability cache: the first disk boundary of routing');
test('routing docs: expiry retains dated cache readings without confirming availability', async () => {
  const { writeEntries } = await import('../lib/model-routing/cache.js');
  const { preflight } = await import('../lib/model-routing/preflight.js');
  const { helpText } = await import('../lib/cli.js');
  const cacheFile = path.join(makeSandbox('promptobus-test-routing-docs-'), 'cache.json');
  const host = { routingPaths: () => ({ cacheFile }) };
  const entry = {
    state: 'available',
    reason: null,
    source: 'probe',
    checkedAt: '2025-01-01T10:00:00.000Z',
    models: [{ model: 'example' }],
    inventoryCheckedAt: '2025-01-01T09:55:00.000Z',
    inventorySource: 'probe',
    windows: [
      {
        id: 'day',
        kind: 'session',
        lengthSec: 86400,
        scope: null,
        usedPercent: 40,
        checkedAt: '2025-01-01T09:58:00.000Z',
        source: 'probe',
      },
    ],
  };
  writeEntries(host, { example: entry });
  const result = await preflight({ host, harnesses: ['example'], dryRun: true });
  const [header, , ...rows] = exampleRows(cacheGuide, 'Field');
  assert.ok(cacheGuide.includes('`~/.promptobus/model-routing/cache.json`'));
  assert.deepEqual(header, ['Field', 'Stored entry', 'Expired, no probe']);
  const fields = [
    'state',
    'reason',
    'source',
    'checkedAt',
    'models[0].model',
    'inventorySource',
    'inventoryCheckedAt',
    'windows[0].usedPercent',
    'windows[0].source',
    'windows[0].checkedAt',
  ];
  const value = (obj, field) =>
    String(
      field
        .replace('[0]', '.0')
        .split('.')
        .reduce((row, name) => row[name], obj),
    );
  assert.deepEqual(
    rows.sort(),
    fields.map((field) => [field, value(entry, field), value(result.harnesses.example, field)]).sort(),
  );
  assert.match(cacheGuide, /`promptobus\s+models\s+--refresh`/);
  const help = helpText(createStandaloneHost({ cwd: path.dirname(cacheFile) }));
  const models = help.split(/\n\s*promptobus\s+/).find((block) => block.startsWith('models ['));
  assert.ok(models?.includes('--refresh'));
  assert.ok(!cacheGuide.includes('windowsExpiry'));
});

test('routing docs: Codex duration selects a kind before the snapshot and display', () => {
  assert.match(
    glossary,
    /^\| window \|.*Codex selects the kind from source duration.*seven days or longer.*`weekly`.*shorter positive duration.*`session`.*\|/m,
  );
  assert.match(
    cli,
    /^A `kind` is a name.*Codex adapter selects its kind from source duration before writing the snapshot/m,
  );
  assert.match(guide, /The length determines `kind`: seven days or longer is `weekly`/);
});

test('routing docs: late-limit marks are read and clearable', () => {
  assert.match(lateLimit, /preflight reads this cache mark on the next routing decision/);
  assert.match(lateLimit, /A mark with a readable\s+reset expires at its reset time/);
  assert.match(lateLimit, /`promptobus models --clear-exhausted <harness>` clears a\s+reset-less mark\./);
});

function exampleRows(text, firstColumn) {
  const cells = (line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim().replaceAll('`', ''));
  const tables = text
    .trim()
    .split(/\n\s*\n/)
    .filter((block) => cells(block.split('\n')[0])[0] === firstColumn);
  assert.equal(tables.length, 1, firstColumn);
  return tables[0].split('\n').map(cells);
}

test('routing docs: Claude wake diagnosis uses the native status command', async () => {
  const { claudeDriver, PROVEN_CLAUDE_VERSION } = await import('../lib/driver-claude.js');
  const { COMMANDS } = await import('../lib/cli.js');
  const block = section(cli, '### Claude Code:')
    .split(/\n\s*\n/)
    .find((part) => part.includes('`PROVEN_CLAUDE_VERSION`'));
  assert.ok(block);
  assert.equal(claudeDriver.options.provenVersion, PROVEN_CLAUDE_VERSION);
  assert.ok(block.includes('`claude --version`'));
  assert.ok(COMMANDS.includes('status'));
  assert.match(block, /`promptobus status --task <id>`/);
  assert.ok(block.includes('`injection proven on claude <version>`'));
  assert.doesNotMatch(block, /\bdoctor\b/);
});

test('routing docs: discovery baseline and later offers follow visible model IDs', async () => {
  const { inventory } = await import('../lib/model-routing/resolver.js');
  const { emptyHistory, key } = await import('../lib/model-routing/history.js');
  const data = emptyHistory();
  const [header, , ...rows] = exampleRows(adr, 'Visible IDs');
  assert.deepEqual(header, ['Visible IDs', 'Pending IDs']);
  assert.deepEqual(
    rows.map(([, pending]) => JSON.parse(pending).length),
    [0, 1],
  );
  for (const [ids, pending] of rows) {
    const models = JSON.parse(ids).map((model) => ({ model }));
    inventory(data, { harnesses: { codex: { state: 'available', inventorySource: 'probe', models } } });
    assert.deepEqual(
      data.pending,
      JSON.parse(pending).map((model) => key('codex', model)),
    );
  }
});

test('routing docs: Claude requests and verdicts distinguish auth failure from unknown quota', () => {
  const [header, , ...rows] = exampleRows(section(cli, '### Claude Code:'), 'loggedIn');
  assert.deepEqual(header, [
    'loggedIn',
    'Credentials',
    'GET /api/oauth/usage',
    'GET /api/oauth/profile',
    'state',
    'reason',
  ]);
  assert.deepEqual(
    rows.sort(),
    [
      ['unreadable', 'skipped', 'skipped', 'skipped', 'unknown', 'probe_failed'],
      ['true', 'unreadable', 'skipped', 'skipped', 'unknown', 'quota_unknown'],
      ['true', 'expired', 'skipped', 'skipped', 'unknown', 'quota_unknown'],
      ['true', 'with tier', '200', 'skipped', 'available', 'null'],
      ['true', 'no tier', '401', 'skipped', 'unavailable', 'not_authenticated'],
      ['true', 'no tier', '200', 'budget expired', 'available', 'null'],
      ['true', 'no tier', '200', '200', 'available', 'null'],
    ].sort(),
  );
});

test('routing docs: Claude window examples match projection and account exhaustion', () => {
  const [header, , ...rows] = exampleRows(section(guide, '### `spentWindow`'), 'kind');
  assert.deepEqual(header, ['kind', 'percent', 'is_active', 'locked_reason', 'usedPercent', 'spentWindow.id']);
  assert.deepEqual(
    rows.map((row) => row.slice(0, 4)).sort(),
    [
      ['session', '100', 'false', 'null'],
      ['session', '3', 'false', 'plan_paused'],
      ['weekly_all', '100', 'true', 'null'],
      ['weekly_all', '100', 'absent', 'null'],
      ['weekly_scoped', '100', 'true', 'null'],
    ].sort(),
  );
  for (const [kind, percent, active, lock, ...expected] of rows) {
    const row = {
      kind,
      percent: Number(percent),
      locked_reason: lock === 'null' ? null : lock,
      scope: { model: { display_name: 'Opus' } },
    };
    if (active !== 'absent') row.is_active = active === 'true';
    const usage = { limits: [row] };
    assert.deepEqual(expected, [String(usageWindows(usage)[0].usedPercent), spentWindow(usage)?.id ?? 'null']);
  }
});

test('routing docs: Claude inventory includes IDs and aliases without inventing a client default', () => {
  assert.ok(inventory.includes('](#claudeavailability--the-adapter-a-driver-declares-as-availability)'));
  const rules = section(guide, '### `claudeAvailability`');
  assert.match(rules, /^\| `DEFAULT_MODEL` implies client preference \| No \|$/m);
  for (const field of ['MODEL_IDS', 'MODEL_ALIASES']) assert.ok(rules.includes('`' + field + '`'));
  assert.match(guide, /models history --no-probe/);
  assert.match(guide, /environmentHostId/);
  assert.doesNotMatch(inventory, /inventory reported here is the driver's own\s+alias set/);
});

test('routing docs: telemetry includes generations and explicit unrouted models', () => {
  assert.match(telemetry, /one JSON Lines record per harness generation/);
  assert.match(telemetry, /closed generation/);
  assert.match(telemetry, /unrouted/);
  assert.match(telemetry, /--model/);
  assert.doesNotMatch(telemetry, /one JSON Lines record per routed participant|one row per participant run/);
});

test('routing docs: reviewer initial selection requires an explicit harness and model', () => {
  const skill = readFileSync(new URL('../skills/solo-review/SKILL.md', import.meta.url), 'utf8');
  const args = skill.match(/`promptobus models initial ([^`]+)`/)?.[1] ?? '';
  const required = args
    .replace(/\[[^\]]+\]/g, '')
    .trim()
    .split(/\s+/);
  assert.equal(required.length, 6);
  assert.deepEqual(Object.fromEntries([0, 2, 4].map((i) => [required[i], required[i + 1]])), {
    '--role': 'reviewer',
    '--harness': '<id>',
    '--model': '<id>',
  });
  assert.ok(args.includes('[--effort <level>]'));
});

test('routing docs: warning output and reset instructions use separate decision and snapshot fields', async () => {
  const { resolve } = await import('../lib/model-routing/resolver.js');
  const { render } = await import('../lib/model-routing/render.js');
  const { emptyHistory } = await import('../lib/model-routing/history.js');
  const snapshot = JSON.parse(readFileSync(new URL('./fixtures/model-routing/snapshot.json', import.meta.url)));
  const request = {
    role: 'worker',
    step: 'worker',
    model: 'example-deep',
    snapshot,
    data: emptyHistory(),
    now: Date.parse(snapshot.takenAt),
    policy: {
      account: { example: { covered: true, subscription: 'work' } },
      rules: [],
      caps: {},
      nearLimit: { usedPercent: 40, excludeAtUsedPercent: 90 },
    },
  };
  const decision = resolve(request);
  const pause = section(orchestrate, "### Pause at the owner's limit threshold");
  const warning = decision.warnings.find((w) => w.code === 'near-limit');
  assert.ok(render(decision).split('\n').includes(warning.message));
  assert.ok(pause.includes('| `promptobus models` | `' + warning.message.replace('example', '<harness>') + '` |'));
  assert.ok(pause.includes('| `promptobus models --json` | `warnings[].code` = `' + warning.code + '` |'));
  const cache = section(cli, '### Availability:');
  for (const field of ['harness', 'subscription']) {
    assert.ok(Object.hasOwn(decision.chosen, field));
    assert.ok(pause.includes('`chosen.' + field + '`'));
  }
  for (const key of ['harnesses', 'otherAccounts', 'subscription', 'accountScope']) {
    assert.ok(cache.includes('`' + key + '`'), key);
    if (key !== 'accountScope' && key !== 'subscription') assert.ok(pause.includes('`' + key + '`'), key);
  }
  assert.ok(pause.includes('`windows[].resetAt`'));
  const unknownReset = (doc) =>
    ['`resetAt: null`', 'Missing window'].every((key) => doc.split('\n').includes('| ' + key + ' | unknown |'));
  assert.ok(unknownReset(pause));
  assert.ok(unknownReset(pause.replace(/If resetAt[^.]+[.]/, 'A missing reset time remains unknown.')));
  assert.ok(!unknownReset(pause.replace('| unknown |', '| midnight |')));
  assert.ok(!Object.hasOwn(decision.chosen, 'resetAt'));
  assert.doesNotMatch(cache, /carries no account key|one locally authenticated account|elapsedShare/);
  const terms = glossary.slice(glossary.indexOf('| subscription limit |'), glossary.indexOf('| overlay |'));
  assert.doesNotMatch(terms, /penali[sz]|paceOf|pace\.window|reports its age|decision reports.*tier/i);
  snapshot.harnesses.example.windows = [];
  const unknown = resolve(request);
  assert.equal(unknown.chosen.used, null);
  assert.ok(unknown.warnings.some((w) => w.code === 'unknown-remaining'));
  assert.ok(terms.includes('`unknown-remaining`'));
  assert.ok(terms.includes('`inventoryCheckedAt`'));
  assert.ok(terms.includes('`routingDiagnosis`'));
});

test('routing docs: optional driver inputs match their public declarations', () => {
  const source = readFileSync(new URL('../src/driver.ts', import.meta.url), 'utf8');
  const tokens = (s) => s.replace(/\s+/g, '');
  for (const [type, field] of [
    ['SpawnContext', 'settingsSource'],
    ['DriverOptions', 'provenVersion'],
  ]) {
    const declaration = source.split('export interface ' + type + ' {')[1].split('\n}')[0];
    const signature = declaration.split('\n').find((line) => line.trim().startsWith(field + '?:'));
    assert.ok(signature, type + '.' + field);
    const rows = drivers.split('\n').filter((line) => tokens(line).startsWith('|`' + type + '`|'));
    const fields = rows.map((row) => tokens(row.split('`')[3].replaceAll('\\|', '|')));
    assert.deepEqual(
      fields.filter((item) => item.startsWith(field)),
      [tokens(signature)],
      type + '.' + field,
    );
  }
});

test('routing docs: preflight examples distinguish refresh, reuse and cache only', () => {
  const availability = section(cli, '### Availability:');
  const table = availability.split(/\n\s*\n/).find((block) => /\|\s*`spawn`\s*\|/.test(block));
  const rows = (table ?? '')
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll('`', '').replace(/\s+/g, ' ')),
    );
  for (const [call, policy] of [
    ['spawn', 'reuse'],
    ['spawn --refresh', 'refresh'],
    ['spawn --dry-run', 'cache-only'],
    ['models', 'refresh'],
    ['models --no-probe', 'cache-only'],
    ['spawn --refresh --dry-run', 'cache-only'],
  ]) {
    assert.deepEqual(
      rows.filter(([name]) => name === call).map((row) => row[1]),
      [policy],
      call,
    );
  }
});
