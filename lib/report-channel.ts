import { isDeepStrictEqual } from 'node:util';
import { GateError, type ParticipantV1 } from '../dist/index.js';
import { driverOf, roleHarnessRefusal } from './drivers.js';
import { hostOf } from './host.js';
import { humanTerminalIdentity } from './send.js';
import { canonicalPath, participantOf, readTask, withPlanningStore, withTaskLock } from './store.js';

export type ReporterQuestion = (request: {
  home: string;
  task: string;
  participant: ParticipantV1;
  nativeId: string;
  ref: string;
  question: string;
  deadline: number;
  dispatch: (send: () => void) => void;
}) => Promise<{ nativeId: string; turnId: string; text: string; verify: () => void }>;

function currentReporter(home: string, task: string) {
  const meta = readTask(home, task);
  if (meta.parent) throw new GateError('report --question needs a root task');
  if (meta.status !== 'active') throw new GateError(`task ${task} is closed`);
  const p = participantOf(meta, 'reporter');
  if (
    !p ||
    p.role !== 'reporter' ||
    p.mode !== 'managed' ||
    p.metadata.pending ||
    p.metadata.nativeStop ||
    p.metadata.nativeUnlaunched ||
    (p.metadata.address && p.metadata.address !== 'reporter') ||
    (p.metadata.harness && p.metadata.harness !== driverOf(p).id) ||
    (p.metadata.sessionRef && p.metadata.sessionRef !== p.sessionRef)
  )
    throw new GateError('report --question needs a bound managed reporter');
  return p;
}

export async function reportQuestion(
  rootOrHost: unknown,
  opts: { question?: unknown; task?: string; [key: string]: unknown } = {},
  context: Parameters<typeof humanTerminalIdentity>[2] = {},
) {
  const { task, question } = opts;
  if (typeof question !== 'string' || !question.trim()) throw new GateError('report --question needs non-empty text');
  if (Object.keys(opts).some((key) => !['task', 'question'].includes(key)))
    throw new GateError('report --question cannot combine with reporter launch flags');
  if (!task) throw new GateError('report --question needs --task <root>');
  const host = hostOf(rootOrHost);
  const home = canonicalPath(host.promptobusHome());
  return withPlanningStore(host, async () => {
    humanTerminalIdentity(host, task, context, 'report --question');
    const participant = currentReporter(home, task);
    const ref = participant.sessionRef;
    const nativeId = participant.metadata.sessionId ?? participant.metadata.session;
    const driver = driverOf(participant);
    if (!ref || typeof nativeId !== 'string' || !nativeId.trim() || !driver.reporterQuestion)
      throw new GateError('missing reporter session or question channel');
    const refusal = roleHarnessRefusal(driver, 'reporter');
    if (refusal) throw new GateError(refusal);
    const deadline = Date.now() + 180_000;
    const guarded = (action: () => void) =>
      withTaskLock(home, task, () => {
        if (Date.now() >= deadline) throw new GateError('reporter question timed out');
        if (!isDeepStrictEqual(currentReporter(home, task), participant))
          throw new GateError('reporter binding changed during question');
        action();
      });
    let sent = false;
    const answer = await driver.reporterQuestion({
      home,
      task,
      participant: participant.harness === driver.id ? participant : { ...participant, harness: driver.id },
      nativeId,
      ref,
      question,
      deadline,
      dispatch(send) {
        if (sent) throw new GateError('reporter question already sent');
        guarded(() => {
          sent = true;
          send();
        });
      },
    });
    guarded(answer.verify);
    if (!sent || answer.nativeId !== nativeId || !answer.turnId?.trim() || !answer.text?.trim())
      throw new GateError('reporter returned no matching answer');
    return { threadId: nativeId, turnId: answer.turnId, text: answer.text };
  });
}
