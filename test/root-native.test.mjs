import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import { readCodexRootTranscript } from '../lib/root-native.js';

const meta = (source) => ({ type: 'session_meta', payload: { id: 'native-root', source } });
function fixture(t) {
  const base = realpathSync(makeSandbox('promptobus-root-admission-native-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const store = path.join(base, 'account');
  const sessions = path.join(store, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const transcript = path.join(sessions, 'root.jsonl');
  const write = (...records) =>
    writeFileSync(transcript, records.map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  const read = (changes = {}) =>
    readCodexRootTranscript({ nativeStore: store, transcript, nativeThreadId: 'native-root', ...changes });
  return { base, store, sessions, transcript, write, read };
}

for (const source of ['cli', 'vscode', 'exec']) {
  test(`first ${source} SessionMeta binds the exact root ID`, (t) => {
    const { write, read } = fixture(t);
    write(meta(source), { type: 'event_msg' });
    const proof = read();
    assert.equal(proof.nativeThreadId, 'native-root');
    assert.equal(proof.source, source);
    assert.throws(() => read({ nativeThreadId: 'another-thread' }));
  });
}
for (const source of [
  ['cli'],
  ['vscode'],
  { value: 'cli' },
  { subagent: { parent_thread_id: 'native-parent' } },
  'subagent',
  'unknown',
  null,
]) {
  test(`refuse non-root SessionMeta source ${JSON.stringify(source)}`, (t) => {
    const { write, read } = fixture(t);
    write(meta(source));
    assert.throws(read);
  });
}
test('only a complete first SessionMeta in a private account transcript counts', (t) => {
  const { base, write, read, transcript } = fixture(t);
  write({ ...meta('cli'), type: 'event_msg' }, meta('cli'));
  assert.throws(read, 'later metadata');
  writeFileSync(transcript, JSON.stringify(meta('cli')));
  assert.throws(read, 'partial line');
  write(meta('cli'));
  chmodSync(transcript, 0o622);
  assert.throws(read, 'foreign writer');
  const outside = path.join(base, 'outside.jsonl');
  writeFileSync(outside, JSON.stringify(meta('cli')) + '\n', { mode: 0o600 });
  assert.throws(() => read({ transcript: outside }), 'outside the approved store');
});
test(
  'only the approved account root may be aliased',
  { skip: process.platform === 'win32' && 'The fixture requires POSIX symlinks' },
  (t) => {
    const { base, store, sessions, transcript, write, read } = fixture(t);
    write(meta('cli'));
    const alias = path.join(base, 'approved-account-alias');
    symlinkSync(store, alias);
    assert.equal(
      read({ nativeStore: alias, transcript: path.join(alias, 'sessions', 'root.jsonl') }).nativeStore,
      store,
    );
    const outside = path.join(base, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify(meta('cli')) + '\n', { mode: 0o600 });
    const link = path.join(sessions, 'linked.jsonl');
    symlinkSync(outside, link);
    assert.throws(() => read({ transcript: link }));
    const directory = path.join(store, 'linked-sessions');
    symlinkSync(sessions, directory);
    assert.throws(() => read({ transcript: path.join(directory, path.basename(transcript)) }));
  },
);
