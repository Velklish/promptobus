import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox } from './sandbox.mjs';
import * as cursor from '../lib/cursor-persist.js';
import { recordVersion, sameRecordVersion } from '../lib/service-state.js';

export function transcriptFixture(prefix, cache, actual, known = actual) {
  const home = makeSandbox(prefix);
  const env = {
    ...process.env,
    PROMPTOBUS_CURSOR_HOME: path.join(home, 'state'),
    PROMPTOBUS_CURSOR_USER_HOME: path.join(home, 'user'),
  };
  const chatId = 'owned-transcript',
    ref = 'owned transcript bookkeeping';
  const file = path.join(
    env.PROMPTOBUS_CURSOR_USER_HOME,
    'projects',
    'owned',
    'agent-transcripts',
    chatId,
    `${chatId}.jsonl`,
  );
  mkdirSync(path.dirname(file), { recursive: true });
  const cached = path.join(home, 'known.jsonl');
  writeFileSync(file, JSON.stringify(actual) + '\n');
  writeFileSync(cached, JSON.stringify(known) + '\n');
  const transcript = { known: cached, absent: undefined, deleted: path.join(home, 'deleted.jsonl') }[cache];
  cursor.writeSession({ ref, chatId, transcript }, env);
  const session = cursor.sessionFile(ref, env);
  const before = readFileSync(session),
    revision = recordVersion(session);
  return {
    home,
    ref,
    expected: cache === 'known' ? cached : file,
    reader: {
      readSession: (owned) => cursor.readSession(owned, env),
      findTranscript: (id) => cursor.findTranscript(id, env),
    },
    assertUnchanged() {
      assert.ok(sameRecordVersion(revision), `${cache} cache changed session revision`);
      assert.deepEqual(readFileSync(session), before, `${cache} cache changed session bytes`);
    },
  };
}
