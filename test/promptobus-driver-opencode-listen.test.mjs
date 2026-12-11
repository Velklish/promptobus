import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const subject = new URL('./promptobus-driver-opencode.test.mjs', import.meta.url);
const fixture = new URL('./fixtures/opencode-listen-error.mjs', import.meta.url);
const holderNames = [
  'readiness is an answered session list',
  'session create returns the server id',
  'the first turn posts the prompt text',
  'the message tail carries the idle outcome',
  'session delete answers 204',
  'every holder call went to the measured paths with basic auth',
];
const activationNames = [
  'an idle session takes the follow-up turn',
  'the warden-shaped target wakes through its socket',
  'a running turn refuses honestly instead of queueing blind',
  'a wake with the bound variant sends the follow-up',
  'a wake refuses variant drift without sending a follow-up',
];

function run(code = null, site = 0, syscall = 'listen') {
  const injection = new URL(fixture);
  injection.search = new URLSearchParams({ code, site, syscall }).toString();
  const result = spawnSync(
    process.execPath,
    ['--test-reporter=tap', ...(code ? ['--import', injection.href] : []), fileURLToPath(subject)],
    {
      encoding: 'utf8',
      timeout: 20000,
    },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const rows = [...output.matchAll(/^ok (\d+) - (.+?)(?: # SKIP ?(.*))?$/gm)];
  const names = rows.map(([, , name]) => name);
  const skipped = rows.filter((row) => row[3] !== undefined).map(([, , name, reason]) => ({ name, reason }));
  const passed = rows.filter((row) => row[3] === undefined).map(([, , name]) => name);
  assert.deepEqual(
    rows.map((row) => Number(row[1])),
    names.map((_, i) => i + 1),
  );
  if (result.status === 0) {
    assert.deepEqual(output.match(/^1\.\.\d+$/gm), [`1..${names.length}`], output);
    assert.doesNotMatch(output, /^not ok | # TODO/m);
  }
  return { status: result.status, output, names, passed, skipped };
}

let normal;
await test('OpenCode reaches both listeners, MCP refusals and the final driver check', () => {
  normal = run();
  assert.equal(normal.status, 0, normal.output);
  const socketNames = [...holderNames, ...activationNames];
  const required = [
    'opencode is admitted to teamlead lifts',
    'opencode resolves its own registration and recorded identity',
    'OpenCode protocol uses the registered identifier',
    ...socketNames,
    'MCP connections must coexist in one snapshot',
    'connected MCP without launch-owned grants fails',
    'the repeat-spawn sentence counts all four stop drivers',
  ];
  assert.deepEqual(
    normal.names.filter((name) => required.includes(name)),
    required,
  );
  assert.equal(normal.names.at(-1), required.at(-1));
  assert.equal(new Set(normal.names).size, normal.names.length);
  for (const { name, reason } of normal.skipped) {
    assert.ok(socketNames.includes(name), name);
    assert.match(reason, /listen (EACCES|EPERM)/);
  }
});

for (const code of ['EACCES', 'EPERM']) {
  for (const [site, dependent] of [
    [1, holderNames],
    [2, activationNames],
    [0, [...holderNames, ...activationNames]],
  ]) {
    const label = `${code} at ${site === 0 ? 'both listeners' : 'listener ' + site}`;
    await test(`${label} names only the dependent socket checks as skipped`, async (t) => {
      const expected = normal.names.flatMap((name) =>
        dependent.includes(name)
          ? [{ name, reason: `injected listen ${code}` }]
          : normal.skipped.filter((skip) => skip.name === name),
      );
      const result = run(code, site);

      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.skipped, expected);

      await t.test(`reaches every original check`, () => {
        assert.deepEqual(result.names, normal.names);
      });
      await t.test(`keeps the other checks passing`, () =>
        assert.deepEqual(
          result.passed,
          normal.passed.filter((name) => !dependent.includes(name)),
        ),
      );
    });
  }
}
for (const [code, syscall] of [
  ['EADDRINUSE', 'listen'],
  ['EACCES', 'connect'],
  ['ERR_SOCKET_BAD_PORT', 'listen'],
]) {
  for (const site of [1, 2]) {
    await test(`${code} from ${syscall} at listener ${site} remains a real failure`, () => {
      const result = run(code, site, syscall);
      assert.equal(result.status, 1, result.output);
      assert.deepEqual(
        result.skipped,
        site === 1 ? [] : normal.skipped.filter(({ name }) => holderNames.includes(name)),
      );
      assert.ok(result.output.includes(code), result.output);
      const firstDependent = site === 1 ? holderNames[0] : activationNames[0];
      assert.deepEqual(result.names, normal.names.slice(0, normal.names.indexOf(firstDependent)));
      assert.ok(!result.output.split('\n').includes(`1..${normal.names.length}`), result.output);
    });
  }
}
