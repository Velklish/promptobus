import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { GateError } from '../dist/index.js';
import { readMessages, sendPrompt, sessionHasModel, type OpenCodeModelSelection } from './opencode-session.js';
import { reporterRecord } from './report-native.js';
import type { ReporterQuestion } from './report-channel.js';

interface Message {
  type: string;
  id: string;
  text?: string;
  outcome?: string;
  content?: { type: string; text?: string }[];
}

export const askOpenCodeReporter: ReporterQuestion = async (request) => {
  const { nativeId, question, dispatch, deadline } = request;
  const { record, evidence, owner, verify } = reporterRecord(request, 'opencode');
  const { url, password, modelSelection } = record;
  if (
    typeof url !== 'string' ||
    !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url) ||
    typeof password !== 'string' ||
    !password ||
    record.holderPid !== owner.pid ||
    !isDeepStrictEqual(record.holderProcess, owner) ||
    evidence.kind !== 'opencode-session-api' ||
    evidence.endpoint !== url ||
    evidence.method !== 'session/create' ||
    !/^ses_[a-zA-Z0-9_-]+$/u.test(nativeId)
  )
    throw new GateError('unproved OpenCode reporter endpoint');
  const history = async () => {
    verify();
    const res = await readMessages(url, password, nativeId, 100);
    const items = (res.data as { data?: Message[] })?.data;
    if (res.status !== 200 || !Array.isArray(items)) throw new GateError('unreadable OpenCode reporter history');
    return items;
  };
  const before = await history();
  if (before[0]?.type !== 'idle') throw new GateError('OpenCode reporter is busy');
  if (!modelSelection || !(await sessionHasModel(url, password, nativeId, modelSelection as OpenCodeModelSelection)))
    throw new GateError('OpenCode reporter model changed');
  let sent!: ReturnType<typeof sendPrompt>;
  dispatch(() => {
    verify();
    sent = sendPrompt(url, password, nativeId, question);
  });
  const res = await sent;
  const user = (res.data as { data?: { id: string; sessionID: string; type: string; payload?: { text: string } } })
    ?.data;
  if (
    res.status !== 200 ||
    user?.sessionID !== nativeId ||
    user.type !== 'user' ||
    user.payload?.text !== question ||
    !user.id?.trim() ||
    before.some((row) => row.id === user.id)
  )
    throw new GateError('OpenCode did not acknowledge this reporter question');
  while (Date.now() < deadline) {
    const rows = await history();
    const index = rows.findIndex((row) => row.id === user.id);
    if (index >= 0) {
      const start = rows[index]!;
      if (start.type !== 'user' || start.text !== question) throw new GateError('OpenCode question mismatch');
      let text = '';
      for (const row of rows.slice(0, index).reverse()) {
        if (row.type === 'user') throw new GateError('overlapping OpenCode reporter questions');
        if (row.type === 'assistant')
          text = (row.content ?? [])
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
        if (row.type === 'idle') {
          if (row.outcome !== 'succeeded' || !text.trim())
            throw new GateError('OpenCode reporter turn failed or empty');
          return { nativeId, turnId: user.id, text, verify };
        }
      }
    }
    await delay(250);
  }
  throw new GateError('OpenCode reporter question timed out');
};
