import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GateError } from '../dist/index.js';
import { readWake } from './store.js';
import { reporterRecord, type Question } from './report-native.js';
import { findSession, findTranscript, injectText, readSession, sessionFile } from './cursor-persist.js';
import type { ReporterQuestion } from './report-channel.js';
import type { ActivateResult, ActivationTarget } from '../dist/index.js';

interface Event {
  type?: string;
  role?: string;
  status?: string;
  sessionId?: string;
  uuid?: string;
  parentUuid?: string;
  message?: { stop_reason?: string; content?: string | { type: string; text?: string }[] };
}

export function transcriptAnswer(events: Event[], body: string, nativeId: string, claude: boolean) {
  let active = false,
    parent: string | undefined,
    text = '';
  for (const event of events) {
    const role = event.role ?? event.type;
    if (role !== 'user' && role !== 'assistant' && role !== 'turn_ended') continue;
    const content = event.message?.content;
    const parts =
      typeof content === 'string'
        ? content
        : (content ?? [])
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n');
    if (!active) {
      if (role !== 'user' || (parts !== body && (claude || parts !== `<user_query>\n${body}\n</user_query>`))) continue;
      if (claude && (event.sessionId !== nativeId || !event.uuid))
        throw new GateError('unbound Claude reporter question');
      active = true;
      parent = event.uuid;
      continue;
    }
    if (!claude && role === 'turn_ended') {
      if (event.status !== 'success' || !text.trim()) throw new GateError('Cursor reporter failed or empty');
      return text;
    }
    if (role !== 'assistant' && role !== 'user') continue;
    if (claude && (event.sessionId !== nativeId || !event.uuid || !parent || event.parentUuid !== parent))
      throw new GateError('broken Claude reporter turn ancestry');
    parent = event.uuid;
    if (role === 'user') {
      if (!claude || !Array.isArray(content) || !content.length || content.some((p) => p.type !== 'tool_result'))
        throw new GateError('overlapping reporter questions');
      continue;
    }
    text = parts;
    if (claude && event.message?.stop_reason && event.message.stop_reason !== 'tool_use') {
      if (event.message.stop_reason !== 'end_turn' || !text.trim())
        throw new GateError('Claude reporter failed or empty');
      return text;
    }
  }
  return null;
}

async function fromTranscript(
  request: Question,
  file: string,
  check: () => void,
  send: (body: string, verify: () => void) => Promise<ActivateResult>,
) {
  const { nativeId, question, deadline, participant } = request;
  if (path.basename(file) !== nativeId + '.jsonl' || realpathSync(file) !== file)
    throw new GateError('foreign reporter transcript');
  const initial = statSync(file);
  if (!initial.isFile()) throw new GateError('invalid reporter transcript');
  const verify = () => {
    check();
    const now = statSync(file);
    if (now.dev !== initial.dev || now.ino !== initial.ino || now.size < initial.size)
      throw new GateError('reporter transcript changed');
  };
  const turnId = randomUUID();
  const body = `[report question ${turnId}]\n${question}`;
  const result = await send(body, verify);
  if (!result.ok) throw new GateError(result.error ?? 'reporter delivery failed');
  while (Date.now() < deadline) {
    verify();
    const rows = readFileSync(file, 'utf8')
      .split('\n')
      .slice(0, -1)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Event);
    const text = transcriptAnswer(rows, body, nativeId, participant.harness === 'claude');
    if (text) return { nativeId, turnId, text, verify };
    await delay(250);
  }
  throw new GateError('reporter transcript timed out');
}

type Knock = (
  endpoint: ActivationTarget['endpoint'],
  body: string,
  dispatch: Question['dispatch'],
) => Promise<ActivateResult>;

export function askClaudeReporter(knock: Knock): ReporterQuestion {
  return async (request) => {
    const { home, task, nativeId, dispatch } = request;
    const { evidence, verify } = reporterRecord(request, 'claude');
    const wake = readWake(home, task, 'reporter');
    if (
      !wake?.socket ||
      wake.session !== nativeId ||
      evidence.kind !== 'native-session-start' ||
      evidence.source !== 'startup' ||
      typeof evidence.transcript !== 'string'
    )
      throw new GateError('missing Claude reporter socket or transcript');
    const check = () => {
      verify();
      const now = readWake(home, task, 'reporter');
      if (now?.session !== nativeId || now.socket !== wake.socket || now.token !== wake.token)
        throw new GateError('Claude reporter socket changed');
    };
    return fromTranscript(request, evidence.transcript, check, (body, guard) =>
      knock(wake, body, (send) =>
        dispatch(() => {
          guard();
          send();
        }),
      ),
    );
  };
}

export const askCursorReporter: ReporterQuestion = async (request) => {
  const { ref, nativeId, participant, dispatch } = request;
  const { verify } = reporterRecord(request, 'cursor');
  const record = readSession(ref);
  const file = findTranscript(nativeId);
  if (
    !file ||
    sessionFile(ref) !== participant.metadata.sessionRecord ||
    !record?.sessionName ||
    record.chatId !== nativeId
  )
    throw new GateError('missing Cursor reporter chat or transcript');
  const check = () => {
    verify();
    const pane = findSession(record.sessionName, { server: record.tmuxServer });
    if (
      !pane?.managed ||
      pane.chatId !== nativeId ||
      pane.panePid !== record.panePid ||
      pane.hash !== record.workspaceHash
    )
      throw new GateError('Cursor reporter pane changed');
  };
  check();
  return fromTranscript(request, file, check, (body, guard) =>
    injectText(record, body, {
      dispatch: (send) =>
        dispatch(() => {
          guard();
          send();
        }),
      beforeEnter: guard,
    }),
  );
};
