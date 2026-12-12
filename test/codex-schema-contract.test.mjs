import './home.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codexDriver } from '../lib/driver-codex.js';

const fixtures = new URL('./fixtures/codex-app-server/', import.meta.url);

test('0.164.0 directs readers to the current-contract guide without relabeling native evidence', () => {
  const doc = readFileSync(new URL('0.164.0/README.md', fixtures), 'utf8');
  assert.match(doc, /\[parent README\]\(\.\.\/README\.md\) for the current consumed contract/);
  assert.match(doc, /Live measurements on 2026-10-28/);
});

test('Codex lift output and instructions make no unmeasured per-call cost claim', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  codexDriver.saidLiftoff({ seen: { role: 'orchestrator', codexHome: 'fixture' } });
  const output = log.mock.calls.map(({ arguments: args }) => args.join(' ')).join('\n');
  assert.match(output, /Codex home: fixture/);
  const instructions = ['worker', 'reviewer', 'approver', 'orchestrator', 'teamlead', 'reporter']
    .map((role) => codexDriver.phrases.promptRulesFor(role))
    .join('\n');
  assert.match(instructions, /Use the already attached persistent MCP servers/);
  for (const text of [output, instructions]) {
    assert.doesNotMatch(
      text,
      /auto-reviewer|19 thousand input tokens|3\.4 s|(?:each|every) bus (?:tool )?call[^\n]*costs a turn/i,
    );
  }
});
