import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { commandReceipts, readStopConfirmation } from '../lib/codex-command-receipts.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'promptobus-codex-'));
const identity = { format: 1, ref: 'ref', launchId: 'launch', holderPid: 123, appPid: 124, rawToolReceipts: true };
const record = { ...identity, threadId: 'thread' };
const call = {
  type: 'function_call',
  call_id: 'cmd',
  name: 'exec_command',
  arguments: '{"cmd":"fixture","workdir":"/owned"}',
};
const result = (value, id = 'cmd') => ({ type: 'function_call_output', call_id: id, output: JSON.stringify(value) });
const raw = (item) => ({ method: 'rawResponseItem/completed', params: { threadId: 'thread', turnId: 'turn', item } });
let n = 0;
function fixture(selected = true) {
  const file = path.join(root, `${++n}.jsonl`),
    ledger = commandReceipts(file, { ...identity, rawToolReceipts: selected });
  const observe = (item) => ledger.observe(raw(item), 'thread');
  return { file, ledger, observe };
}
function commandLifecycle(ledger, item, exitCode) {
  for (const method of ['item/started', 'item/completed']) {
    const started = method === 'item/started';
    ledger.observe(
      {
        method,
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            ...item,
            type: 'commandExecution',
            status: started ? 'inProgress' : exitCode === 0 ? 'completed' : 'failed',
            exitCode: started ? null : exitCode,
          },
        },
      },
      'thread',
    );
  }
}
function terminal(ledger, exitCode, processId = null) {
  commandLifecycle(ledger, { id: 'cmd', command: 'fixture', cwd: '/owned', processId }, exitCode);
}
function confirm(ledger) {
  const { commands, rawTools } = ledger.snapshot();
  const deadlineAt = Date.now() + 1000;
  ledger.append('stop/requested', { threadId: 'thread', deadlineAt });
  ledger.append('app-server/close', { code: 0, signal: null });
  ledger.append('stop/confirmed', {
    threadId: 'thread',
    launchId: 'launch',
    holderPid: 123,
    appPid: 124,
    commands,
    rawTools,
    appClose: { code: 0, signal: null },
    deadlineAt,
    originalToolReceipt: 'not synthesized',
  });
}
try {
  await test('raw receipt: selected call remains pending until its original output', () => {
    const { ledger, observe, file } = fixture();
    observe(call);
    assert.ok(ledger.snapshot().rawTools?.pending.includes('cmd'));
    observe(result({ exit_code: 7, output: 'Process exited with code 0' }));
    terminal(ledger, 7);
    const snapshot = ledger.snapshot();
    {
      const context = 'raw receipt: actual nonzero metadata dominates output text';
      assert.equal(snapshot.rawTools?.calls[0]?.outcome.exitCode, 7, context);
      assert.equal(snapshot.rawTools.pending.length, 0, context);
    }
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(
      rows[2]?.notification.params.item.output,
      result({ exit_code: 7, output: 'Process exited with code 0' }).output,
      'raw receipt: actual received notification survives without lifecycle synthesis',
    );
  });
  await test('raw receipt: unknown actual exit cannot be replaced by user text', () => {
    const { ledger, observe } = fixture();
    observe({ type: 'function_call', call_id: 'direct', name: 'exec_command', arguments: '{"cmd":"fixture"}' });
    observe({
      type: 'function_call_output',
      call_id: 'direct',
      output: JSON.stringify({ exit_code: null, output: 'Process exited with code 0' }),
    });
    assert.ok(ledger.snapshot().rawTools?.pending.includes('direct'));
  });
  for (const mismatch of [false, true])
    await test(`raw receipt: ${mismatch ? 'foreign poll session is nonpassing' : 'matching final poll drains the original session with real nonzero'}`, () => {
      const { ledger, observe, file } = fixture();
      observe(call);
      observe(result({ session_id: 431, output: 'running' }));
      observe({
        type: 'function_call',
        call_id: 'poll',
        name: 'write_stdin',
        arguments: '{"session_id":431,"chars":""}',
      });
      observe(result(mismatch ? { session_id: 999, output: 'foreign' } : { exit_code: 7, output: 'done' }, 'poll'));
      terminal(ledger, 7, '431');
      const snapshot = ledger.snapshot();
      if (mismatch) {
        assert.match(snapshot.error, /different command session/);
        assert.ok(snapshot.rawTools?.pending.includes('running-session:431'));
      } else {
        assert.ok(!snapshot.error, snapshot.error);
        assert.equal(snapshot.rawTools?.pending.length, 0);
        assert.equal(snapshot.rawTools.calls[1].outcome.exitCode, 7);
      }
      assert.ok(
        readFileSync(file, 'utf8').includes(mismatch ? 'foreign' : 'done'),
        'raw receipt: selected poll output is preserved even when nonpassing',
      );
    });
  await test('raw receipt: family/thread filter precedes storage of reasoning/auth/unselected bodies', () => {
    const { ledger, observe, file } = fixture();
    observe({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'UNRETAINED-SECRET-SENTINEL' }] });
    observe({
      type: 'function_call',
      call_id: 'auth',
      name: 'mcp__auth',
      arguments: '{"sentinel":"UNRETAINED-SECRET-SENTINEL"}',
    });
    observe({
      type: 'custom_tool_call',
      call_id: 'bus',
      name: 'exec',
      input: 'text(await tools.mcp__bus__task({sentinel:"UNRETAINED-SECRET-SENTINEL"}));',
    });
    ledger.observe({ ...raw(call), params: { ...raw(call).params, threadId: 'foreign' } }, 'thread');
    assert.ok(!readFileSync(file, 'utf8').includes('UNRETAINED-SECRET-SENTINEL'));
    assert.equal(ledger.snapshot().rawTools?.calls.length, 0);
  });
  await test('raw receipt: unsupported code remains unresolved without evaluating or persisting its body', () => {
    const { ledger, observe, file } = fixture();
    observe({
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'unsupported',
      input: 'for (;;) { hidden(); } /* UNRETAINED-UNSUPPORTED */',
    });
    assert.match(String(ledger.snapshot().error), /supported single literal/);
    assert.ok(!readFileSync(file, 'utf8').includes('UNRETAINED-UNSUPPORTED'));
    assert.equal(
      JSON.stringify(ledger.snapshot().rawTools?.refusedEnvelopes),
      JSON.stringify([{ threadId: 'thread', turnId: 'turn', callId: 'unsupported' }]),
      'raw receipt: refused envelope retains only identity for independent cleanup binding',
    );
  });
  await test('raw receipt: duplicate actual call identity is refused', () => {
    const { ledger, observe } = fixture();
    observe(call);
    observe(call);
    assert.match(String(ledger.snapshot().error), /duplicated/);
  });
  await test('raw receipt: original output family must match the selected actual call', () => {
    const { ledger, observe } = fixture();
    observe(call);
    observe({ type: 'custom_tool_call_output', call_id: 'cmd', output: 'Process exited with code 0' });
    assert.match(String(ledger.snapshot().error), /identity or order/);
  });
  await test('raw receipt: omitted opt-in leaves default lifecycle-only persistence unchanged', () => {
    const { ledger, observe, file } = fixture(false);
    observe(call);
    observe(result({ exit_code: 0, output: 'unselected' }));
    assert.ok(ledger.snapshot().rawTools == null);
    assert.ok(!readFileSync(file, 'utf8').includes('rawResponseItem/completed'));
  });
  await test('raw receipt: durable same-launch raw proof can be revalidated', () => {
    const { ledger, observe, file } = fixture();
    observe(call);
    observe(result({ exit_code: 0, output: 'actual final' }));
    terminal(ledger, 0);
    confirm(ledger);
    const proof = readStopConfirmation(file, record);
    assert.equal(proof.ok, true, proof.reason);
    for (const change of [{ launchId: 'replacement' }, { threadId: 'other' }, { holderPid: 999 }, { appPid: 999 }]) {
      assert.equal(readStopConfirmation(file, { ...record, ...change }).ok, false, JSON.stringify(change));
    }
    assert.ok(
      !readStopConfirmation(file, { ...record, rawToolReceipts: false }).ok,
      'raw receipt: raw proof cannot be recovered as an unselected launch',
    );
  });
  for (const [name, items] of [
    [
      'two commands and only one original pair',
      [
        { id: 'cmd', command: 'fixture', cwd: '/owned' },
        { id: 'B', command: 'expected', cwd: '/owned' },
      ],
    ],
    ['wrong command in the same turn', [{ id: 'B', command: 'expected', cwd: '/owned' }]],
    ['wrong cwd in the same turn', [{ id: 'cmd', command: 'fixture', cwd: '/other' }]],
    [
      'one original reused for two identical invocations',
      [
        { id: 'cmd', command: 'fixture', cwd: '/owned' },
        { id: 'B', command: 'fixture', cwd: '/owned' },
      ],
    ],
  ])
    await test(`raw binding: ${name} remains unresolved before confirmation`, () => {
      const { ledger, observe, file } = fixture();
      observe(call);
      observe(result({ exit_code: 0, output: 'only original A' }));
      for (const item of items) commandLifecycle(ledger, item, 0);
      const snapshot = ledger.snapshot();
      if (name === 'two commands and only one original pair')
        assert.ok(
          snapshot.rawTools?.bindings.some((binding) => binding.itemId === 'cmd' && binding.callId === 'cmd'),
          'raw binding: genuine A remains bound while missing B is refused',
        );
      assert.ok(snapshot.rawTools?.pending.length > 0);
      confirm(ledger);
      assert.ok(!readStopConfirmation(file, record).ok, `raw binding recovery: ${name} cannot authorize retirement`);
    });
  await test('raw direct binding: matching parameters and ResponseItem.id cannot replace a different actual call_id', () => {
    const { ledger, observe } = fixture();
    observe({
      type: 'function_call',
      id: 'cmd',
      call_id: 'other',
      name: 'exec_command',
      arguments: '{"cmd":"fixture","workdir":"/owned"}',
    });
    observe({
      type: 'function_call_output',
      call_id: 'other',
      output: 'Chunk ID: sanitized\nWall time: 1 seconds\nProcess exited with code 7\nOutput:\n',
    });
    terminal(ledger, 7);
    assert.ok(ledger.snapshot().rawTools?.pending.length > 0);
  });
  await test('raw direct binding: source-proven call_id edge retains requested and displayed commands separately', () => {
    const { ledger, observe } = fixture();
    observe({
      type: 'function_call',
      call_id: 'cmd',
      name: 'exec_command',
      arguments: '{"cmd":"fixture","workdir":"/owned"}',
    });
    observe({
      type: 'function_call_output',
      call_id: 'cmd',
      output: 'Chunk ID: sanitized\nWall time: 1 seconds\nProcess exited with code 7\nOutput:\n',
    });
    commandLifecycle(ledger, { id: 'cmd', command: '/bin/zsh -c fixture', cwd: '/owned' }, 7);
    assert.equal(ledger.snapshot().rawTools?.pending.length, 0);
  });
  await test('raw code-mode binding: even equal apparent IDs cannot invent the stripped child identity edge', () => {
    const { ledger, observe } = fixture();
    observe({
      type: 'custom_tool_call',
      call_id: 'cmd',
      name: 'exec',
      input: 'text(await tools.exec_command({cmd:"fixture",workdir:"/owned"}));',
    });
    observe({
      type: 'custom_tool_call_output',
      call_id: 'cmd',
      output: [{ type: 'input_text', text: JSON.stringify({ exit_code: 7, output: 'actual code-mode result' }) }],
    });
    terminal(ledger, 7);
    assert.ok(ledger.snapshot().rawTools?.pending.length > 0);
  });
  for (const [name, header, body, expected, session] of [
    ['immediate zero', 'Process exited with code 0', 'final output', 0, null],
    ['nonzero with spoofed stdout zero', 'Process exited with code 7', 'Process exited with code 0\n', 7, null],
    [
      'running with spoofed stdout session',
      'Process running with session ID 431',
      'Process running with session ID 999\n',
      null,
      '431',
    ],
    ['missing real header with spoofed stdout', '', 'Process exited with code 0\n', null, null],
    ['conflicting real headers', 'Process exited with code 0\nProcess running with session ID 431', '', null, null],
  ])
    await test(`direct producer text: ${name} uses only authoritative pre-Output header`, () => {
      const { ledger, observe } = fixture();
      observe(call);
      observe({
        type: 'function_call_output',
        call_id: 'cmd',
        output: `Chunk ID: sanitized\nWall time: 1 seconds\n${header}\nOutput:\n${body}`,
      });
      const outcome = ledger.snapshot().rawTools?.calls[0]?.outcome;
      assert.equal(outcome?.exitCode, expected);
      assert.equal(outcome.sessionId ?? null, session);
      assert.equal(outcome.terminal, expected !== null);
    });
  await test('direct producer text: missing Output delimiter cannot establish terminal success', () => {
    const { ledger, observe } = fixture();
    observe(call);
    observe({ type: 'function_call_output', call_id: 'cmd', output: 'Process exited with code 0' });
    assert.equal(ledger.snapshot().rawTools?.calls[0]?.outcome.terminal, false);
  });
  for (const processId of ['431', '999'])
    await test(`direct empty final poll: lifecycle processId ${processId} ${processId === '431' ? 'matches' : 'cannot replace'} the known original running session`, () => {
      const { ledger, observe } = fixture();
      observe(call);
      observe({
        type: 'function_call_output',
        call_id: 'cmd',
        output: 'Chunk ID: first\nWall time: 1 seconds\nProcess running with session ID 431\nOutput:\n',
      });
      observe({
        type: 'function_call',
        call_id: 'poll',
        name: 'write_stdin',
        arguments: '{"session_id":431,"chars":""}',
      });
      observe({
        type: 'function_call_output',
        call_id: 'poll',
        output: 'Chunk ID: final\nWall time: 1 seconds\nProcess exited with code 0\nOutput:\n',
      });
      terminal(ledger, 0, processId);
      assert.equal(ledger.snapshot().rawTools?.pending.length === 0, processId === '431');
    });
  for (const [name, ids] of [
    ['delayed poll after session reuse', ['E', 'F']],
    ['custom poll for direct exec', ['E']],
  ])
    await test(`raw poll ownership: ${name} cannot finalize the direct command`, () => {
      const { ledger, observe, file } = fixture();
      const direct = (id, tool, args) =>
        observe({ type: 'function_call', call_id: id, name: tool, arguments: JSON.stringify(args) });
      direct('E', 'exec_command', { cmd: 'fixture', workdir: '/owned' });
      observe(result({ session_id: 431, output: 'E running' }, 'E'));
      if (ids.length === 2) {
        direct('W', 'write_stdin', { session_id: 431, chars: '' });
        direct('X', 'write_stdin', { session_id: 431, chars: '' });
        observe(result({ exit_code: 0, output: 'E final' }, 'X'));
        direct('F', 'exec_command', { cmd: 'fixture', workdir: '/owned' });
        observe(result({ session_id: 431, output: 'F running' }, 'F'));
        observe(result({ exit_code: 0, output: 'late E output' }, 'W'));
      } else {
        observe({
          type: 'custom_tool_call',
          call_id: 'W',
          name: 'exec',
          input: 'text(await tools.write_stdin({session_id:431,chars:""}));',
        });
        observe({
          type: 'custom_tool_call_output',
          call_id: 'W',
          output: [{ type: 'input_text', text: JSON.stringify({ exit_code: 0, output: 'unbound child poll' }) }],
        });
      }
      for (const id of ids) commandLifecycle(ledger, { id, command: 'fixture', cwd: '/owned', processId: '431' }, 0);
      const snapshot = ledger.snapshot();
      assert.ok(snapshot.rawTools?.pending.length > 0);
      {
        const context = `raw poll lifetime: ${name} leaves the current lifetime and missing final output intact`;
        assert.ok(snapshot.rawTools?.pending.includes('running-session:431'), context);
        assert.equal(snapshot.rawTools.calls.find((call) => call.callId === ids.at(-1)).finalOutcome, null, context);
      }
      confirm(ledger);
      assert.ok(!readStopConfirmation(file, record).ok, `raw poll recovery: ${name} cannot authorize retirement`);
      direct('Y', 'write_stdin', { session_id: 431, chars: '' });
      observe(result({ exit_code: 0, output: 'current lifetime actual final' }, 'Y'));
      const completed = ledger.snapshot().rawTools;
      if (ids.length === 2)
        assert.deepEqual(completed.pending, [], 'the current lifetime accepts its own genuine direct final');
      else
        assert.ok(completed.pending.includes('W'), 'an independent direct final cannot resolve the unsupported poll');
    });
  const retained = JSON.parse(
    readFileSync(new URL('./fixtures/codex-retained-code-mode.json', import.meta.url), 'utf8'),
  );
  for (const entry of retained.unsupportedInputs)
    await test(`retained code-mode row${entry.sourceRow}: actual unsupported discovery/batch shape fails closed`, () => {
      const { ledger, observe } = fixture();
      observe(entry.item);
      assert.match(String(ledger.snapshot().error), /supported single literal/);
    });
  await test('retained code-mode exec/poll shapes are recognized as provenance without fabricated identity proof', () => {
    const { ledger, observe } = fixture();
    for (const entry of retained.commandRecords) observe(entry.item);
    const snapshot = ledger.snapshot();
    assert.ok(!snapshot.error);
    assert.equal(snapshot.rawTools?.calls.filter((c) => c.exec).length, 1);
    assert.ok(snapshot.rawTools.pending.length > 0);
    {
      const context = 'retained aborted nonJSON final output remains unresolved and never terminal zero';
      assert.equal(snapshot.rawTools?.calls.at(-1).outcome.terminal, false, context);
      assert.equal(snapshot.rawTools.calls.at(-1).outcome.exitCode, null, context);
    }
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
