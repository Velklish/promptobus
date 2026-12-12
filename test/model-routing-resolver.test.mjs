import './home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve, inventory } from '../lib/model-routing/resolver.js';
import { feedback, observe, distinct, emptyHistory, totals, key, DAY } from '../lib/model-routing/history.js';
const now = Date.now();
function setup() {
  const data = emptyHistory();
  const request = {
    now,
    role: 'worker',
    step: 'worker',
    data,
    project: 'p',
    policy: {
      account: { codex: { covered: true, subscription: 's' } },
      nearLimit: { usedPercent: 80, excludeAtUsedPercent: 90 },
      caps: {},
      rules: [],
    },
    snapshot: {
      harnesses: {
        codex: {
          state: 'available',
          inventorySource: 'probe',
          models: [{ model: 'A', isDefault: true }, { model: 'B' }],
        },
      },
    },
  };
  const add = (model, n = 1, outcome = 'first', extras = {}) => {
    for (let i = 0; i < n; i++) {
      const id = String(Object.keys(data.attempts).length);
      observe(
        data,
        id,
        {
          source: 'native',
          at: now,
          role: 'worker',
          project: 'p',
          model,
          harness: 'codex',
          effort: null,
          seconds: null,
          tokens: null,
          account: key('codex', 's'),
          ...extras,
        },
        now,
      );
      if (data.attempts[id]) feedback(data, { attempt: id, work: id, revision: 'r', outcome });
    }
  };
  return { data, add, q: request, pick: (extra = {}) => resolve({ ...request, ...extra }).chosen?.model };
}
test('confirmed series reverses the choice without changing policy, a single result and repeats do not', () => {
  const { q, add, pick, data } = setup();
  add('A', 6);
  add('B', 1);
  assert.equal(pick(), 'A');
  for (let i = 0; i < 20; i++) observe(data, '6', { ...data.attempts[6] }, now);
  assert.equal(Object.keys(data.attempts).length, 7);
  assert.equal(pick(), 'A');
  add('B', 9);
  assert.equal(pick(), 'B');
  assert.equal(pick({ model: 'A' }), 'A');
  assert.equal(resolve(q).chosen.stats.confirmed, 10);
  for (let i = 6; i < 16; i++)
    feedback(data, { attempt: String(i), work: String(i), revision: 'r', outcome: 'rejected' });
  assert.equal(pick(), 'A');
  assert.equal(pick({ model: 'B' }), 'B');
});
test('recency, role, complexity, project and expiry bound evidence', () => {
  const { add, pick, data } = setup();
  add('A', 12, 'first', { at: now - 80 * DAY });
  add('B', 5);
  assert.equal(pick(), 'B');
  add('A', 40, 'first', { project: 'elsewhere' });
  assert.equal(pick(), 'B');
  add('B', 25, 'rejected', { role: 'reviewer' });
  assert.equal(pick(), 'B');
  add('A', 20, 'first', { at: now - 91 * DAY });
  assert.equal(Object.keys(data.attempts).length, 82);
  assert.equal(pick({ now: now + 91 * DAY }), 'A');
  assert.equal(pick({ complexity: 'low' }), 'A');
});
test('speed and economy compare measured peers and never invent missing spend', () => {
  const { add, pick, q } = setup();
  add('A', 6, 'first', { seconds: 10, tokens: 2 });
  add('B', 6, 'first', { seconds: 2, tokens: 10 });
  assert.equal(pick({ prefer: 'speed' }), 'B');
  assert.equal(pick({ prefer: 'economy' }), 'A');
  assert.match(resolve({ ...q, prefer: 'speed' }).reason, /2 vs 10 seconds/);
  assert.match(resolve({ ...q, prefer: 'economy' }).reason, /2 vs 10 tokens/);
  q.policy.account.codex.subscription = 'other';
  assert.equal(resolve(q).chosen.stats.tokens, null);
  add('B', 10, 'rejected');
  assert.equal(pick({ prefer: 'speed' }), 'A');
});
test('changes and correction stay on their performers, review quality is independent', () => {
  const { data, add, q } = setup();
  add('A', 1, 'changes', { seconds: 3, tokens: 5 });
  add('B', 1, 'unknown', { seconds: 8, tokens: 13 });
  const a = data.attempts[1];
  delete a.work;
  delete a.revision;
  feedback(data, { attempt: '1', work: '0', revision: 'fixed', outcome: 'corrected', previous: '0' });
  assert.deepEqual(totals(data, a), { seconds: 11, tokens: 18 });
  assert.equal(resolve(q).candidates[0].stats.changes, 1);
  assert.equal(resolve(q).candidates[1].stats.corrected, 1);
  assert.equal(resolve({ ...q, step: 'reviewer', role: 'reviewer' }).candidates[0].stats.confirmed, 0);
  a.account = 'another';
  assert.equal(totals(data, a).tokens, null);
  data.attempts[0].seconds = null;
  assert.equal(totals(data, a).seconds, null);
});
test('hard constraints apply even to a named model and to proven candidates', () => {
  const { add, pick, q } = setup();
  add('B', 8);
  const named = { model: 'B' };
  const e = q.snapshot.harnesses.codex;
  assert.equal(pick({ ...named, effort: 'max' }), undefined);
  e.models[1].hidden = true;
  assert.equal(pick(named), undefined);
  delete e.models[1].hidden;
  q.policy.account.codex.covered = ['A'];
  assert.equal(pick(named), undefined);
  assert.equal(pick({ ...named, allowPayg: true }), 'B');
  q.policy.account.codex.covered = true;
  q.policy.caps.codex = 1;
  assert.equal(pick({ ...named, liveParticipants: [{ harness: 'codex' }] }), undefined);
  e.state = 'exhausted';
  assert.equal(pick(named), undefined);
  e.state = 'available';
  e.windows = [{ usedPercent: 90, scope: { model: 'B' } }];
  assert.equal(pick(named), undefined);
  assert.equal(pick(), 'A');
});
test('novelty is per model and survives outages, reordering and effort changes', () => {
  const { q, data, pick } = setup();
  const e = q.snapshot.harnesses.codex;
  inventory(data, q.snapshot);
  e.models.reverse();
  e.models[0].efforts = ['low'];
  inventory(data, q.snapshot);
  assert.equal(resolve(q).offer, null);
  e.models.push({ model: 'C', isDefault: true });
  inventory(data, q.snapshot);
  assert.equal(resolve(q).offer.model, 'C');
  assert.equal(pick(), 'A');
  const list = e.models;
  e.models = [];
  inventory(data, q.snapshot);
  e.models = list;
  data.pending = [];
  data.declined.push(key('codex', 'C'));
  inventory(data, q.snapshot);
  assert.equal(resolve(q).offer, null);
  assert.equal(pick(), 'A');
  assert.equal(pick({ model: 'C' }), 'C');
});
test('only overlapping provider work is suppressed, another action in that session remains', () => {
  const { add, data } = setup();
  add('A', 1, 'unknown', { run: 'x', start: now - 1000 });
  for (const at of [now - 500, now - 2000])
    observe(data, String(at), { ...data.attempts[0], source: 'codex', at }, now);
  assert.equal(distinct(data).length, 2);
});
test('off-allowance, scoped limits and role bans bind explicit paid picks', () => {
  const { q, pick } = setup(),
    e = q.snapshot.harnesses.codex;
  const named = { model: 'A', allowPayg: true };
  e.models[0].flags = ['off-allowance'];
  assert.equal(pick(named), undefined);
  delete e.models[0].flags;
  q.policy.rules.push({ kind: 'deny', role: 'worker', layer: 'user', selectors: { models: ['A'] } });
  assert.equal(pick(named), undefined);
  assert.equal(pick({ ...named, role: 'reviewer', step: 'reviewer' }), 'A');
  e.spendControlReached = true;
  assert.equal(pick({ model: 'B' }), undefined);
});
test('canonical tuple denial overrides a named covered choice and is scoped to the role', () => {
  const { q, pick } = setup();
  q.snapshot.harnesses.codex.models[1].efforts = ['high'];
  const named = { model: 'B', effort: 'high' };
  const tupleId = resolve({ ...q, ...named }).chosen.tupleId;
  assert.equal(tupleId, JSON.stringify(['codex', 'B', 'high']));
  q.policy.rules.push({ kind: 'deny', layer: 'user', role: 'worker', selectors: { tuples: [tupleId] } });
  assert.equal(pick(named), undefined);
  assert.equal(pick({ ...named, role: 'reviewer', step: 'reviewer' }), 'B');
  q.policy.rules[0].role = null;
  assert.equal(pick({ ...named, role: 'reviewer', step: 'reviewer' }), undefined);
  q.policy.rules = [
    { kind: 'allow', layer: 'user', selectors: { models: ['A'] } },
    { kind: 'allow', layer: 'workspace', selectors: { models: ['B'] } },
  ];
  assert.equal(pick(), undefined);
  assert.equal(pick(named), undefined);
});
test('expired readings cannot hide active limits or block the client default after reset', () => {
  const { q, pick, add } = setup();
  add('A', 2);
  add('B', 3, 'rejected');
  assert.equal(pick(), 'A');
  const e = q.snapshot.harnesses.codex;
  e.windows = [{ usedPercent: 100, resetAt: new Date(now - 1).toISOString() }, { usedPercent: 30 }];
  assert.equal(resolve(q).chosen.used, 30);
  e.windows[1].usedPercent = 92;
  assert.equal(pick(), undefined);
  e.windows.pop();
  assert.equal(resolve(q).chosen.used, null);
});
test('floating Claude names bind full model rules, windows and flags without carrying quality', () => {
  const { q, pick, add } = setup();
  const full = 'claude-opus-5-5';
  q.policy.account.claude = { covered: [full, 'fable'] };
  const e = { state: 'available', models: [{ model: 'opus' }, { model: full }, { model: 'fable' }] };
  q.snapshot.harnesses = { claude: e };
  const named = { model: 'opus' };
  assert.equal(pick(named), 'opus');
  q.policy.rules = [{ kind: 'allow', layer: 'user', selectors: { models: [full] } }];
  assert.equal(pick(named), 'opus');
  q.policy.rules[0].kind = 'deny';
  assert.equal(pick(named), undefined);
  q.policy.rules = [];
  e.windows = [{ scope: { model: full }, usedPercent: 98 }];
  assert.equal(pick(named), undefined);
  e.windows = [];
  e.models[1].flags = ['off-allowance'];
  assert.equal(pick({ ...named, allowPayg: true }), undefined);
  add('fable', 7, 'first', { harness: 'claude' });
  assert.equal(resolve({ ...q, model: 'fable' }).chosen.stats.confirmed, 0);
});
test('Cursor variants share admission, novelty and outcomes across both command spellings', () => {
  for (const level of ['high', 'extra-high']) {
    const { q, pick, add, data } = setup();
    q.policy.account.cursor = { covered: ['foo'] };
    const id = 'foo-' + level;
    const e = { state: 'available', inventorySource: 'probe', models: [{ model: 'foo-low' }], autoPoolModels: [id] };
    q.snapshot.harnesses = { cursor: e };
    inventory(data, q.snapshot);
    e.models = [{ model: id, isDefault: true }];
    inventory(data, q.snapshot);
    add('foo', 4, 'first', { harness: 'cursor', effort: level });
    for (const options of [{}, { model: id }, { model: 'foo', effort: level }]) {
      const result = resolve({ ...q, ...options });
      assert.equal(result.offer, null);
      assert.equal(result.chosen.stats.confirmed, 4);
      for (const selectors of [
        { models: ['foo'] },
        { models: [id] },
        { efforts: [level] },
        { tuples: [result.chosen.tupleId] },
        { tuples: [JSON.stringify(['cursor', id, null])] },
        { pools: ['cursor:auto'] },
      ]) {
        q.policy.rules = [{ kind: 'deny', layer: 'user', selectors }];
        assert.equal(pick(options), undefined, JSON.stringify(selectors));
        q.policy.rules = [];
      }
      e.windows = [{ scope: { pool: 'auto' }, usedPercent: 95 }];
      assert.equal(pick(options), undefined);
      e.windows = [];
    }
  }
});
test('successive revisions of one generation use deltas and withdrawing changes removes dependent quality', async () => {
  const { participantFeedback } = await import('../lib/model-routing/history.js');
  const { data } = setup();
  const row = {
    source: 'native',
    role: 'worker',
    harness: 'codex',
    model: 'A',
    account: 's',
    start: now - 11000,
    at: now - 8000,
    seconds: 3,
    tokens: 5,
  };
  const first = { work: 'w', revision: 'A', outcome: 'changes' };
  participantFeedback(data, 'g', row, first);
  participantFeedback(
    data,
    'g',
    { ...row, at: now, seconds: 11, tokens: 18 },
    { work: 'w', revision: 'B', outcome: 'corrected', previous: 'g' },
  );
  const corrected = data.attempts[key('g', 'B')];
  assert.equal(corrected.seconds, 8);
  assert.equal(corrected.tokens, 13);
  assert.deepEqual(totals(data, corrected), { seconds: 11, tokens: 18 });
  participantFeedback(data, 'g', row, { ...first, outcome: 'unknown' });
  assert.equal(corrected.outcome, 'unknown');
});
test('even medians and the executed role determine the comparison', () => {
  const { q, add } = setup();
  for (const n of [1, 1, 100, 100]) add('A', 1, 'first', { seconds: n, tokens: n, catalogRole: 'worker' });
  add('B', 4, 'first', { seconds: 70, tokens: 70, catalogRole: 'worker' });
  const { chosen } = resolve({ ...q, prefer: 'speed' });
  assert.equal(chosen.model, 'A');
  assert.equal(chosen.stats.seconds, 50.5);
  assert.equal(chosen.stats.tokens, 50.5);
  assert.equal(resolve({ ...q, role: 'reviewer' }).chosen.stats.confirmed, 0);
});
test('a speed tier preserves the exact Cursor ID and enforces the published effort', () => {
  const { q, pick } = setup();
  q.policy.account.cursor = { covered: true };
  q.snapshot.harnesses = { cursor: { state: 'available', models: [{ model: 'foo-xhigh-fast', isDefault: true }] } };
  assert.equal(pick(), 'foo-xhigh-fast');
  q.policy.rules = [{ kind: 'deny', layer: 'user', selectors: { efforts: ['xhigh'] } }];
  assert.equal(pick(), undefined);
  assert.equal(pick({ model: 'foo-xhigh-fast' }), undefined);
});
