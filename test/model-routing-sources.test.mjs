import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, renameSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { models } from '../lib/models.js';
import { createStandaloneHost } from '../dist/host-index.js';
test('five source readers, per-turn counters, changed model, broken tail, private feedback and erasure', async (t) => {
  const root = makeSandbox('promptobus-routing-sources-');
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['codex'] },
    routingStateDir: path.join(root, 'state'),
  });
  const now = Date.now(),
    timestamp = new Date(now - 1000).toISOString();
  for (const k of ['XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CURSOR_CONFIG_DIR', 'CODEX_HOME', 'PATH']) {
    const old = process.env[k];
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
    process.env[k] = k === 'PATH' ? root + path.delimiter + old : path.join(root, k);
  }
  const file = (where, rows) => {
    mkdirSync(path.dirname(where), { recursive: true });
    writeFileSync(
      where,
      rows.map((r) => JSON.stringify({ timestamp, content: 'PRIVATE_TEXT', ...r })).join('\n') + '\n',
    );
    return where;
  };
  const run = 'secret-session';
  const codex = file(
    path.join(process.env.CODEX_HOME, 'sessions', timestamp.slice(0, 10).replaceAll('-', '/'), 'rollout.jsonl'),
    [
      { type: 'session_meta', payload: { id: run, cwd: root } },
      { type: 'turn_context', payload: { model: 'A', effort: 'high', turn_id: 't1' } },
      ...[
        [2, 2],
        [2, 2],
        [3, 5],
      ].map(([total_tokens, total]) => ({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { total_tokens }, total_token_usage: { total_tokens: total } },
        },
      })),
    ],
  );
  appendFileSync(codex, '{"type":"turn_context",');
  const claude = file(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'private', 'run.jsonl'), [
    {
      type: 'assistant',
      sessionId: run,
      message: { id: 'm1', model: 'A', usage: { input_tokens: 1, output_tokens: 2 } },
    },
    { type: 'assistant', sessionId: run, message: { id: 'm2', model: 'B' } },
  ]);
  appendFileSync(claude, 'x'.repeat(16777217) + '\n');
  file(path.join(process.env.CURSOR_CONFIG_DIR, 'projects', 'private', 'agent-transcripts', run, run + '.jsonl'), [
    { role: 'assistant', message: { model: 'A' } },
    { role: 'assistant', message: { model: 'B' } },
    { role: 'assistant', message: { content: [] }, timestamp: undefined },
  ]);
  const dbFile = path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db');
  mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
  for (const id of ['A', 'B'])
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
      id,
      run,
      now - 1000,
      now,
      JSON.stringify({ role: 'assistant', modelID: id, providerID: 'p', tokens: { total: 6 } }),
    );
  db.close();
  const usage = { cachedInputTokens: 0, inputTokens: 1, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 3 };
  const events = [];
  const add = (turnId, type, data) =>
    events.push({
      id: 'ev' + events.length,
      threadId: 'thr_example',
      scope: { kind: 'turn', turnId },
      type,
      data,
      seq: events.length + 1,
      createdAt: now - 1000,
    });
  const provider = { providerThreadId: run };
  add('one', 'turn/started', provider);
  add('one', 'thread/contextWindowUsage/updated', {
    ...provider,
    contextWindowUsage: {
      estimated: false,
      usedTokens: 2,
      modelContextWindow: 200,
      snapshot: {
        autoCompactAtTokens: null,
        capturedAt: timestamp,
        categories: [],
        contextWindowTokens: 200,
        estimated: false,
        model: 'A',
        providerSessionId: run,
        providerTurnId: 't1',
        usedTokens: 2,
      },
    },
  });
  add('one', 'turn/completed', { ...provider, status: 'completed' });
  add('two', 'client/turn/requested', {
    direction: 'outbound',
    initiator: 'user',
    input: [],
    execution: {
      model: 'X',
      reasoningLevel: 'high',
      source: 'client/turn/requested',
      permissionMode: 'readonly',
      serviceTier: 'default',
    },
  });
  add('two', 'turn/started', provider);
  const second = structuredClone(events[1].data);
  second.contextWindowUsage.snapshot.providerTurnId = 'other';
  add('two', 'thread/contextWindowUsage/updated', second);
  add('two', 'provider/modelFallback', {
    ...provider,
    originalModel: 'X',
    fallbackModel: 'C',
    message: 'PRIVATE',
    reason: 'refusal',
  });
  for (let i = 0; i < 2; i++)
    add('two', 'thread/tokenUsage/updated', {
      ...provider,
      tokenUsage: { last: usage, total: { ...usage, totalTokens: 100 }, modelContextWindow: null },
    });
  add('two', 'turn/completed', { ...provider, status: 'completed' });
  add('three', 'turn/started', provider);
  add('three', 'turn/completed', { ...provider, status: 'failed' });
  writeFileSync(
    path.join(root, 'bb'),
    '#!' +
      process.execPath +
      '\nconst a=process.argv; if(a[2]==="machine"){console.log(JSON.stringify([{id:"machine123",machineProviderId:null}]));process.exit(0)} if(a[2]!=="thread")process.exit(2); console.log(JSON.stringify(a[3]==="list"?' +
      JSON.stringify([
        {
          id: 'thr_example',
          environmentHostId: 'machine123',
          providerId: 'codex',
          updatedAt: timestamp,
          title: 'PRIVATE_TEXT',
        },
      ]) +
      ':' +
      JSON.stringify(events) +
      '.filter(e=>e.seq>Number(a[a.indexOf("--after-seq")+1]))))',
    { mode: 0o700 },
  );
  const runCommand = async (subcommand, extra = {}) => {
    let out = '';
    await models(host, { subcommand, now, output: { write: (s) => (out += s) }, ...extra });
    return JSON.parse(out);
  };
  assert.equal((await runCommand('history')).attempts.length, 0);
  const first = await runCommand('connect', { source: 'bb' });
  const linked = first.attempts.find((a) => a.model === 'A');
  assert.equal(linked.effort, null);
  await runCommand('feedback', {
    attempt: linked.id,
    role: 'worker',
    work: 'PRIVATE_WORK',
    revision: 'PRIVATE_REVISION',
    outcome: 'first',
  });
  for (const source of ['codex', 'cursor', 'opencode', 'claude']) await runCommand('connect', { source });
  appendFileSync(
    codex,
    JSON.stringify({ timestamp, payload: { model: 'B', effort: 'low', turn_id: 't2' } }).slice(1) + '\n',
  );
  await runCommand('history');
  const list = await runCommand('history');
  assert.deepEqual(list.issues, ['cursor: undated rows omitted']);
  assert.deepEqual(list.attempts.map((a) => [a.source, a.model, a.tokens]).sort(), [
    ['bb', null, null],
    ['bb', 'C', 3],
    ['claude', 'A', null],
    ['claude', 'B', null],
    ['codex', 'A', 5],
    ['codex', 'B', null],
    ['cursor', 'A', null],
    ['cursor', 'B', null],
    ['opencode', 'p/A', 6],
    ['opencode', 'p/B', 6],
  ]);
  assert.equal(list.attempts.filter((a) => a.outcome === 'unknown').length, 9);
  assert.equal(list.attempts.find((a) => a.id === linked.id).outcome, 'first');
  assert.deepEqual(await runCommand('history'), list);
  copyFileSync(codex, codex + '.copy.jsonl');
  assert.deepEqual(await runCommand('history'), list);
  renameSync(codex + '.copy.jsonl', codex);
  assert.deepEqual(await runCommand('history'), list);
  const reverse = createStandaloneHost({
    cwd: root,
    config: { tools: ['codex'] },
    routingStateDir: path.join(root, 'reverse'),
  });
  let answer;
  for (const source of ['codex', 'bb'])
    await models(reverse, { subcommand: 'connect', source, now, output: { write: (s) => (answer = JSON.parse(s)) } });
  const matching = answer.attempts.filter((a) => a.id === linked.id);
  assert.equal(matching.length, 1);
  assert.equal(matching[0].seconds, 0);
  assert.equal(matching[0].tokens, 5);
  assert.equal(list.attempts.find((a) => a.id === linked.id).seconds, matching[0].seconds);
  const cached = await runCommand('history', { noProbe: true });
  assert.deepEqual(cached.attempts, list.attempts);
  const attempt = list.attempts.find((a) => a.source === 'codex').id;
  const f = { attempt, role: 'worker', work: 'PRIVATE_WORK', revision: 'PRIVATE_REVISION' };
  await runCommand('feedback', { ...f, outcome: 'first' });
  await runCommand('feedback', { ...f, outcome: 'rejected' });
  const result = await runCommand('history');
  assert.equal(result.attempts.filter((a) => a.outcome === 'rejected').length, 1);
  assert.equal(result.attempts.length, 10);
  const state = readFileSync(path.join(root, 'state', 'outcomes.json'), 'utf8');
  for (const secret of [root, run, 'PRIVATE', 'thr_example'])
    assert.ok(!(state + JSON.stringify(result)).includes(secret));
  const { recordReviewedWork } = await import('../lib/integration.js');
  const review = {
    task: 'example',
    producer: 'alice',
    review: 'lane',
    thread: 'thr_example',
    base: 'base',
    start: now - 2000,
    revision: 'a',
    role: 'worker',
    harness: 'codex',
    model: 'A',
    effort: 'high',
    changes: true,
  };
  const original = recordReviewedWork(host, review);
  const fixed = recordReviewedWork(host, {
    ...review,
    producer: 'bob',
    thread: 'other',
    revision: 'b',
    model: 'B',
    changes: false,
  });
  const merged = await runCommand('history', { noProbe: true });
  assert.equal(merged.attempts.length, 11);
  assert.equal(merged.attempts.find((a) => a.id === original).tokens, 5);
  assert.equal(merged.attempts.find((a) => a.id === fixed).outcome, 'corrected');
  assert.equal(
    merged.attempts.some((a) => a.id === linked.id),
    false,
  );
  assert.equal(merged.attempts.filter((a) => a.source === 'codex' && a.model === 'B').length, 1);
  await runCommand('disconnect', { source: 'bb' });
  await runCommand('forget');
  await runCommand('connect', { source: 'bb' });
  assert.equal((await runCommand('history')).attempts.length, 0);
});
test('BB paginates beyond 200 local threads, isolates overlapping turn ids and resumes across an unavailable log', async (t) => {
  const root = makeSandbox('promptobus-routing-bb-pages-');
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['codex'] },
    routingStateDir: path.join(root, 'state'),
  });
  const old = process.env.PATH;
  t.after(() => (process.env.PATH = old));
  process.env.PATH = root + path.delimiter + old;
  const now = Date.now();
  const marker = path.join(root, 'calls');
  writeFileSync(
    path.join(root, 'bb'),
    '#!' +
      process.execPath +
      '\n' +
      `
 const args=process.argv.slice(2);
 const flag=k=>args[args.indexOf(k)+1];
 const at=${now}-500;
 const emit=x=>console.log(JSON.stringify(x));
 if(args[0]==='machine'&&args[1]==='list'){emit([{id:'local-id',machineProviderId:null},{id:'remote-id',machineProviderId:'manual'}]);process.exit(0)}
 if(args[0]!=='thread'||!args.includes('--json'))process.exit(2);
 if(args[1]==='list'){
 if(flag('--machine')!=='local-id'||flag('--limit')!=='50'||!args.includes('--include-archived'))process.exit(1);
 const offset=Number(flag('--offset'));
 emit(Array.from({length:203},(_,i)=>({id:'thr_'+i,providerId:i===201?'acp-cursor':i===202?'acp-opencode':'codex',updatedAt:i<199?1:at,environmentHostId:i===199?'remote-id':'local-id'})).slice(offset,offset+50));
 }else{
 if(args[1]!=='log'||flag('--limit')!=='100'||!args.includes('--after-seq'))process.exit(2);
 const threadId=args[2];
 require('node:fs').appendFileSync(${JSON.stringify(marker)},threadId+'\\n');
 if(threadId==='thr_200')process.exit(1);
 const data={providerThreadId:'provider_'+threadId};
 const row=(seq,type,more)=>({threadId,id:'e'+seq,seq,type,createdAt:at,data:{...data,...more},scope:{kind:'turn',turnId:'same'}});
 const rows=[row(1,'turn/started',{}),row(2,'provider/modelFallback',{reason:'provider',message:'PRIVATE',originalModel:'requested',fallbackModel:threadId==='thr_201'?'A':'B'})];
 if(threadId==='thr_201')while(rows.length<100)rows.push(row(rows.length+1,'thread/identity',{}));
 rows.push(row(rows.length+1,'turn/completed',{status:'completed'}));
 emit(rows.filter(e=>e.seq>Number(flag('--after-seq'))).slice(0,100));
 }
 `,
    { mode: 0o700 },
  );
  const read = async (subcommand) => {
    let out = '';
    await models(host, { subcommand, source: 'bb', now, output: { write: (s) => (out += s) } });
    return JSON.parse(out);
  };
  const issues = [];
  let result = await read('connect');
  for (let i = 0; i < 13; i++) {
    issues.push(...result.issues);
    result = await read('history');
  }
  assert.ok(issues.includes('bb: thread unavailable'));
  assert.ok(issues.includes('bb: log pending'));
  assert.deepEqual(result.attempts.map((a) => [a.model, a.harness]).sort(), [
    ['A', 'cursor'],
    ['B', 'opencode'],
  ]);
  assert.doesNotMatch(readFileSync(marker, 'utf8'), /thr_199/);
  assert.equal(
    readFileSync(marker, 'utf8')
      .trim()
      .split('\n')
      .filter((t) => t === 'thr_201').length,
    2,
  );
});
test('incremental Codex scan passes active files, keeps missing counters unknown and detects resets', async (t) => {
  const root = makeSandbox('promptobus-routing-source-pages-'),
    now = Date.now();
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['codex'] },
    routingStateDir: path.join(root, 'state'),
  });
  const old = process.env.CODEX_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  });
  process.env.CODEX_HOME = root;
  const dir = path.join(root, 'sessions');
  mkdirSync(dir);
  const stamp = new Date(now - 1).toISOString();
  const write = (id, counts) => {
    const rows = [
      { type: 'session_meta', payload: { id } },
      { type: 'turn_context', payload: { turn_id: 't', model: id } },
      ...counts.map(([last, total]) => ({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { total_tokens: last }, total_token_usage: { total_tokens: total } },
        },
      })),
    ];
    appendFileSync(
      path.join(dir, id + '.jsonl'),
      rows.map((r) => JSON.stringify({ ...r, timestamp: stamp })).join('\n') + '\n',
    );
  };
  for (let i = 0; i < 260; i++)
    write('early' + String(i).padStart(3, '0'), [
      [2, 2],
      [2, 2],
      [1, 3],
    ]);
  write('tail-reset', [
    [3, 8],
    [1, 1],
  ]);
  write('tail-partial', [
    [1, 2],
    [undefined, 4],
  ]);
  write('tail-total', [[undefined, 900]]);
  const read = async (subcommand) => {
    let out = '';
    await models(host, { subcommand, now, source: 'codex', output: { write: (s) => (out += s) } });
    return JSON.parse(out);
  };
  let result = await read('connect');
  assert.ok(result.issues.includes('codex: import pending'));
  assert.ok(result.attempts.length <= 128);
  for (let i = 0; i < 2; i++) {
    appendFileSync(path.join(dir, 'early000.jsonl'), '{}\n');
    result = await read('history');
  }
  assert.equal(result.attempts.length, 263);
  for (const a of result.attempts) assert.equal(a.tokens, a.model.startsWith('tail') ? null : 3);
});

test('BB does not read logs without a unique local machine and no-probe is offline', async (t) => {
  const root = makeSandbox('promptobus-routing-bb-local-');
  const host = createStandaloneHost({
    cwd: root,
    config: { tools: ['codex'] },
    routingStateDir: path.join(root, 'state'),
  });
  const old = process.env.PATH;
  t.after(() => (process.env.PATH = old));
  process.env.PATH = root + path.delimiter + old;
  const calls = path.join(root, 'calls');
  writeFileSync(
    path.join(root, 'bb'),
    '#!' +
      process.execPath +
      '\nrequire("node:fs").appendFileSync(' +
      JSON.stringify(calls) +
      ',process.argv.slice(2).join(" ")+"\\n");console.log(JSON.stringify([{id:"foreign",machineProviderId:"manual"}]))',
    { mode: 0o700 },
  );
  await assert.rejects(models(host, { subcommand: 'connect', source: 'bb' }), /local BB machine/);
  const { history } = await import('../lib/model-routing/history.js');
  history(host, Date.now(), true, (d) => (d.sources.bb = 'old-machine'));
  const output = { write: () => {} };
  await models(host, { subcommand: 'history', output, noProbe: true });
  assert.equal(readFileSync(calls, 'utf8'), 'machine list --json\n');
  await models(host, { subcommand: 'history', output });
  assert.equal(readFileSync(calls, 'utf8'), 'machine list --json\nmachine list --json\n');
});
