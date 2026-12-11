import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GateError } from '../dist/index.js';
import { pidAlive, readSession, sendHolder, sessionFile } from './codex-session.js';
import { processState } from './service-state.js';
import { sameStoreHome } from './store.js';
import type { ReporterQuestion } from './report-channel.js';

interface Turn {
  id?: string;
  status?: string;
  items?: { type?: string; text?: unknown }[];
  error?: { message?: string };
}

export const askCodexReporter: ReporterQuestion = async ({
  home,
  task,
  participant,
  nativeId,
  ref,
  question,
  deadline,
  dispatch,
}) => {
  const initial = readSession(ref);
  const socket = initial?.rpcSocket;
  if (participant.metadata.sessionRecord && participant.metadata.sessionRecord !== sessionFile(ref))
    throw new GateError('foreign Codex reporter session record');
  const launchId = initial?.launchId;
  const verify = () => {
    const r = readSession(ref);
    if (
      !r ||
      r.ref !== ref ||
      r.role !== 'reporter' ||
      r.address !== 'reporter' ||
      !sameStoreHome(r.home, home) ||
      r.task !== task ||
      r.threadId !== nativeId ||
      r.state !== 'alive' ||
      r.stopping ||
      r.stopConfirmed ||
      !socket ||
      r.rpcSocket !== socket ||
      r.launchId !== launchId ||
      (participant.metadata.nativeLaunchId ?? null) !== (launchId ?? null) ||
      !r.holderPid ||
      r.holderPid !== initial?.holderPid ||
      !pidAlive(r.holderPid) ||
      (r.holderProcess && (r.holderProcess.pid !== r.holderPid || processState(r.holderProcess) !== 'alive')) ||
      !isDeepStrictEqual(r.holderProcess, initial?.holderProcess) ||
      (r.nativeAdmissionSchema === 1 &&
        (!launchId ||
          !r.holderProcess ||
          !r.appProcess ||
          !isDeepStrictEqual(r.appProcess, initial?.appProcess) ||
          r.appProcess.pid !== r.appPid ||
          processState(r.appProcess) !== 'alive' ||
          r.sandbox !== 'read-only' ||
          !isDeepStrictEqual(r.nativeAdmission, {
            harness: 'codex',
            nativeId,
            nativeStore: r.codexHome,
            process: r.appProcess,
          }))) ||
      (r.sandbox && r.sandbox !== 'read-only')
    )
      throw new GateError('the reporter session is stale or belongs to another task');
  };
  const rpc = async (method: string, params: object) => {
    verify();
    const id = randomUUID();
    const timeoutMs = Math.min(60_000, deadline - Date.now());
    if (timeoutMs <= 0) throw new GateError('reporter question timed out');
    const reply = await sendHolder(
      socket!,
      { id, op: 'rpc', launchId, method, params, timeoutMs },
      timeoutMs,
      (send) => {
        const write = () => {
          verify();
          send();
        };
        if (method === 'turn/start') dispatch(write);
        else write();
      },
    );
    if (reply.id !== id) throw new GateError('wrong reporter RPC response id');
    if (reply.error)
      throw new GateError(
        typeof reply.error === 'string' ? reply.error : (reply.error.message ?? 'reporter RPC failed'),
      );
    return reply.result as { turn?: Turn; thread?: { id: string; turns: Turn[] } };
  };
  const started = await rpc('turn/start', { threadId: nativeId, input: [{ type: 'text', text: question }] });
  const turnId = started?.turn?.id;
  if (typeof turnId !== 'string' || !turnId.trim())
    throw new GateError('the reporter did not return a question turn id');
  while (Date.now() < deadline) {
    const { thread } = await rpc('thread/read', { threadId: nativeId, includeTurns: true });
    if (thread?.id !== nativeId) throw new GateError('wrong reporter thread');
    const matches = thread.turns.filter((entry) => entry.id === turnId);
    if (matches.length > 1) throw new GateError('ambiguous reporter turn id');
    const turn = matches[0];
    if (turn?.status === 'completed') {
      const text = (turn.items ?? [])
        .flatMap((item) => (item.type === 'agentMessage' && typeof item.text === 'string' ? [item.text] : []))
        .join('\n');
      if (!text.trim()) throw new GateError(`reporter turn ${turnId} completed without an answer`);
      return { nativeId, turnId, text, verify };
    }
    if (turn?.status === 'failed' || turn?.status === 'interrupted')
      throw new GateError(`reporter turn ${turnId} ${turn.status}: ${turn.error?.message ?? 'no answer'}`);
    await delay(250);
  }
  throw new GateError(`reporter question turn ${turnId} timed out`);
};
