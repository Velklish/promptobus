import './home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkCodexHygiene, readCodexHygiene } from '../scripts/codex-hygiene.mjs';
import { entrypoint } from './live-hygiene-entrypoint.mjs';

const config = '/fixture-home/.codex/config.toml';
const patterns = ['Caskroom/codex', 'app-server --stdio'];
const match = (...pids) => ({ status: 0, stdout: `${pids.join('\n')}\n` });
const noMatch = { status: 1, stdout: '' };
const ioError = (code) => Object.assign(new Error(`stub ${code}`), { code });

function stubIO({ pgrep = {}, configError, text = 'model = "fake"\n' } = {}) {
  return {
    run(command, [flag, pattern], options) {
      assert.equal(command, 'pgrep');
      assert.equal(flag, '-f');
      assert.ok(patterns.includes(pattern));
      assert.equal(options.encoding, 'utf8');
      return pgrep[pattern] ?? noMatch;
    },
    read(file, encoding) {
      assert.equal(file, config);
      assert.equal(encoding, 'utf8');
      if (configError) throw ioError(configError);
      return text;
    },
  };
}

// Cover each reader failure independently of the slower provider scenarios below.
{
  function run(before, after) {
    const verdicts = [],
      errors = [];
    let baseline;
    try {
      baseline = readCodexHygiene(config, stubIO(before));
    } catch (error) {
      errors.push(error.message);
      return { began: false, code: 1, verdicts, errors };
    }
    checkCodexHygiene(config, baseline, (name, ok, detail) => verdicts.push({ name, ok, detail }), stubIO(after));
    return { began: true, code: verdicts.every((item) => item.ok) ? 0 : 1, verdicts, errors };
  }

  const absent = { configError: 'ENOENT' };
  await test(`hygiene: pgrep exit 1 and two missing configs pass`, () => {
    const clean = run(absent, absent);
    assert.ok(
      clean.code === 0 && clean.began && clean.verdicts.length === 3 && clean.verdicts.every((v) => v.ok),
      JSON.stringify(clean),
    );
  });

  for (const pattern of patterns) {
    const foreign = { pgrep: { [pattern]: match(101) } };
    const existing = run(foreign, foreign);
    const gone = run(foreign, {});
    const added = run(foreign, { pgrep: { [pattern]: match(101, 202) } });
    const replaced = run(foreign, { pgrep: { [pattern]: match(202) } });
    const failsOn202 = (result) =>
      result.code === 1 &&
      result.verdicts.filter((v) => !v.ok).some((v) => v.name.includes(pattern) && v.detail === '202');
    await test(`hygiene: ${pattern} subtracts foreign PIDs, but fails for a new PID`, () =>
      assert.ok(existing.code === 0 && gone.code === 0 && failsOn202(added), JSON.stringify(added)));
    await test(`hygiene: ${pattern} fails when a new PID replaces a foreign one at the same count`, () =>
      assert.ok(failsOn202(replaced), JSON.stringify(replaced)));
  }

  const failures = [
    ...patterns.flatMap((pattern) =>
      [
        [{ status: null, error: ioError('ENOENT') }, 'ENOENT'],
        [{ status: null, signal: 'SIGTERM' }, 'SIGTERM'],
        [{ status: 2, stdout: '202\n', stderr: 'stub pgrep failure' }, 'status=2', 'stub pgrep failure'],
      ].map(([result, reason, ...detail]) => [
        `${pattern} ${reason}`,
        { pgrep: { [pattern]: result } },
        [pattern, reason, ...detail],
      ]),
    ),
    ['config EACCES', { configError: 'EACCES' }, [config, 'EACCES']],
  ];
  for (const [label, failure, fragments] of failures) {
    const before = run(failure, absent);
    const after = run(absent, failure);
    await test(`hygiene: ${label} before the run refuses before launch`, () =>
      assert.ok(
        before.code === 1 &&
          !before.began &&
          before.verdicts.length === 0 &&
          fragments.every((part) => before.errors[0]?.includes(part)),
        JSON.stringify(before),
      ));
    await test(`hygiene: ${label} after cleanup cannot produce a passing hygiene verdict`, () =>
      assert.ok(
        after.code === 1 &&
          after.began &&
          after.verdicts.length === 1 &&
          after.verdicts[0].ok === false &&
          fragments.every((part) => after.verdicts[0].detail.includes(part)),
        JSON.stringify(after),
      ));
  }

  for (const [before, after] of [
    [absent, {}],
    [{}, absent],
  ]) {
    await test(`hygiene: a config ${before === absent ? 'appearing' : 'disappearing'} is a change`, () => {
      const changed = run(before, after);
      assert.ok(
        changed.code === 1 && changed.verdicts.some((v) => v.name.includes('config.toml') && !v.ok),
        JSON.stringify(changed),
      );
    });
  }
}

const reference = readFileSync(new URL('../docs/reference/03-cli.md', import.meta.url), 'utf8');
await test('CLI reference distinguishes no matches and missing config from unavailable observations', () => {
  assert.ok(reference.includes('Only a normal `pgrep` exit 1 means no matches.'));
  assert.ok(reference.includes('Only `ENOENT` counts as a missing config file.'));
});

for (const stage of [0, 1, 2, 3]) await entrypoint('codex', stage);
await entrypoint('cursor', 1, true);
await entrypoint('cursor', 2, true);
for (const fault of ['stop-refused', 'registry-left']) await entrypoint('codex', 0, false, fault);
for (const fault of ['ps-detail', 'tmux-unread']) await entrypoint('cursor', 0, false, fault);
