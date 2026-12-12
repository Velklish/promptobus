import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ParticipantV1 } from '../dist/index.js';
import type { LibLaunchPlan, LibPrepareContext } from './driver-runtime.js';
import type { ManagedRootOperations, RootScope } from './managed-root.js';
import {
  contained,
  processRecord,
  processState,
  readPrivate,
  recordOf,
  recordVersion,
  sameRecordVersion,
} from './service-state.js';
import {
  GateError,
  participantOf,
  pidAlive,
  readTask,
  taskExists,
  upsertParticipant,
  withTaskLock,
  workersDir,
  writeJsonAtomic,
} from './store.js';

export const claudeRootFile = (home: string, task: string) =>
  path.join(workersDir(home, task), 'orchestrator.session.json');

interface ClaudeRoot {
  permissionMode: string;
  resume?: {
    record: Record<string, unknown>;
    owner?: ParticipantV1;
    transition: {
      kind: string;
      record: string;
      previousLaunchId: string;
      previous: unknown;
      previousRecord: {
        version: string;
        ref: string;
        home: string;
        task: string;
        address: string;
        nativeId: string;
        nativeStore: string;
        cwd: string;
      };
      launcherReservation: { previous: number | null; current: number };
    };
    transcript: { file: string; size: number; digest: string };
  };
}

export type ClaudePlan = LibLaunchPlan & { claudeRoot?: ClaudeRoot };

function history(file: string, store: string, id: string, size?: number) {
  const stat = lstatSync(file);
  if (
    !contained(store, file) ||
    realpathSync(file) !== file ||
    !stat.isFile() ||
    stat.mode & 0o022 ||
    (process.getuid && stat.uid !== process.getuid()) ||
    path.basename(file) !== `${id}.jsonl`
  )
    throw new GateError('Claude history requires its owned native transcript');
  const bytes = readFileSync(file).subarray(0, size);
  if (
    !bytes
      .toString()
      .split('\n')
      .some((line) => {
        if (!line) return false;
        const row: unknown = JSON.parse(line);
        return (
          recordOf(row) &&
          row.sessionId === id &&
          (row.type === 'user' || row.type === 'assistant') &&
          recordOf(row.message)
        );
      })
  )
    throw new GateError('Claude transcript has no retained conversation');
  return { file, size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') };
}

export function matchesClaudeStart(record: Record<string, unknown>, source: unknown, id: string, transcript: unknown) {
  const command = recordOf(record.nativeCommand) ? record.nativeCommand : null;
  if (
    !command ||
    !Array.isArray(command.argv) ||
    command.argv[0] !== '--bg' ||
    !command.argv.every((value) => typeof value === 'string' && !value.includes('\0'))
  )
    return false;
  if (record.claudeRoot === true && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return false;
  const args = command.argv.slice(0, -1);
  const transition = record.nativeAdmissionTransition;
  if (transition === undefined) {
    if (source !== 'startup' || record.claudeHistory !== undefined) return false;
  } else {
    const saved = record.claudeHistory;
    if (
      source !== 'resume' ||
      record.claudeRoot !== true ||
      record.address !== 'orchestrator' ||
      !recordOf(transition) ||
      transition.kind !== 'managed-root-resume' ||
      !recordOf(transition.previousRecord) ||
      transition.previousRecord.nativeId !== id ||
      transition.previousRecord.nativeStore !== command.nativeStore ||
      typeof command.nativeStore !== 'string' ||
      !recordOf(saved) ||
      typeof transcript !== 'string' ||
      saved.file !== transcript ||
      typeof saved.size !== 'number' ||
      args.at(-2) !== '--resume' ||
      args.at(-1) !== id ||
      args.some((value) => /^--session-id(?:=|$)/.test(value)) ||
      !isDeepStrictEqual(saved, history(transcript, command.nativeStore, id, saved.size))
    )
      return false;
    args.splice(-2);
  }
  return !args.some((value) =>
    /^(?:--(?:resume|continue|fork-session|init-only|remote|attach)|-[rc])(?:=|$)/.test(value),
  );
}

function verified(scope: Omit<RootScope, 'env'> & { nativeId: string }, nativeStore: string) {
  const { home, task, address, ref, cwd, nativeId } = scope;
  const file = claudeRootFile(home, task);
  const version = recordVersion(file);
  const record = readPrivate(file);
  if (
    !recordOf(record) ||
    record.claudeRoot !== true ||
    address !== 'orchestrator' ||
    record.home !== home ||
    record.task !== task ||
    record.address !== address ||
    record.ref !== ref ||
    record.cwd !== cwd ||
    record.sessionId !== nativeId ||
    typeof record.launchId !== 'string' ||
    !record.launchId ||
    typeof record.permissionMode !== 'string' ||
    !recordOf(record.nativeCommand) ||
    record.nativeCommand.cwd !== cwd ||
    record.nativeCommand.nativeStore !== nativeStore
  )
    throw new GateError('Claude root has no matching retained launch');
  const binding = record.nativeAdmission,
    proof = record.nativeAdmissionEvidence;
  const proc = recordOf(binding) && processRecord(binding.process);
  if (
    !recordOf(record.nativeLaunchProvenance) ||
    record.nativeLaunchProvenance.state !== 'candidate' ||
    record.nativeLaunchProvenance.nativeStore !== nativeStore ||
    !recordOf(record.nativeCommand.executable) ||
    typeof record.nativeCommand.executable.version !== 'string' ||
    typeof record.nativeCommand.executable.file !== 'string' ||
    !proc ||
    !recordOf(binding) ||
    binding.harness !== 'claude' ||
    binding.nativeStore !== nativeStore ||
    binding.nativeId !== nativeId ||
    !recordOf(proof) ||
    proof.kind !== 'native-session-start' ||
    proof.launchId !== record.launchId ||
    proof.ref !== ref ||
    proof.nativeId !== nativeId ||
    proof.nativeStore !== nativeStore ||
    !isDeepStrictEqual(proof.process, proc) ||
    !isDeepStrictEqual(proof.executable, record.nativeCommand.executable) ||
    typeof proof.transcript !== 'string' ||
    !matchesClaudeStart(record, proof.source, nativeId, proof.transcript) ||
    !sameRecordVersion(version)
  )
    throw new GateError('Claude root has no verified SessionStart for this generation');
  return {
    version,
    record,
    proc,
    executable: { file: record.nativeCommand.executable.file, version: record.nativeCommand.executable.version },
    transcript: proof.transcript,
    launchId: record.launchId,
    permissionMode: record.permissionMode,
  };
}

export function claudeRootStopEvidence(
  home: string,
  task: string,
  ref: string,
  owner: ParticipantV1 | null,
  nativeStore: string,
) {
  const file = claudeRootFile(home, task);
  const nativeId = owner?.metadata.sessionId;
  const record = readPrivate(file);
  if (
    !owner ||
    owner.harness !== 'claude' ||
    owner.mode !== 'managed' ||
    owner.sessionRef !== ref ||
    typeof nativeId !== 'string' ||
    owner.metadata.sessionRecord !== file ||
    !recordOf(record) ||
    typeof record.cwd !== 'string'
  )
    throw new GateError('Claude root Stop lost the recorded owner');
  const address = 'orchestrator';
  const cwd = record.cwd;
  const { proc, version, launchId, transcript, executable } = verified(
    { home, task, address, ref, nativeId, cwd },
    nativeStore,
  );

  if (owner.metadata.nativeLaunchId !== launchId) throw new GateError('Claude root Stop lost the launch');
  const binding = { home, task, address, ref, launchId, threadId: nativeId, cwd };
  const receipt = {
    kind: 'claude-root-stop',
    ...binding,
    proc,
    version,
    history: history(transcript, nativeStore, nativeId),
  };
  const confirmHistory = () => {
    if (!isDeepStrictEqual(receipt.history, history(transcript, nativeStore, nativeId, receipt.history.size)))
      throw new GateError('Claude root Stop lost its retained history');
    receipt.history = history(transcript, nativeStore, nativeId);
  };
  return { binding, executable, receipt, receiptFile: file + '.stop', confirmHistory };
}

export function prepareClaudeRoot({ home, task }: Pick<RootScope, 'home' | 'task'>) {
  if (existsSync(claudeRootFile(home, task)))
    throw new GateError('Claude root retains an unbound attempt; inspect it before another launch');
}

export function claudeRoot(
  prepare: (context: LibPrepareContext) => LibLaunchPlan,
  store: (env: NodeJS.ProcessEnv) => string,
  modes: string[],
  defaultMode: string,
): ManagedRootOperations {
  return {
    permission(mode) {
      if (mode != null && !modes.includes(mode)) throw new GateError('Unsupported Claude root permission mode');
      return mode ?? defaultMode;
    },
    prepare(context, previous) {
      const { home, task, address, mcp } = context;
      if (context.role !== 'orchestrator' || !context.guardCommand || context.settingsSource)
        throw new GateError('Claude root requires its owned guard and settings');
      const dir = path.join(workersDir(home, task), randomUUID());
      const plan: ClaudePlan = prepare({
        ...context,
        mcp: { ...mcp, isolateProject: true },
        mcpConfigPath: path.join(dir, 'mcp.json'),
        settingsPath: path.join(dir, 'settings.json'),
      });
      const file = claudeRootFile(home, task);
      if (address !== 'orchestrator' || plan.prelaunchBinding?.sessionRecord !== file)
        throw new GateError('Claude root requires its owned session pointer');
      plan.files = plan.files.filter((entry) => entry.path !== file);
      plan.prepareMcpRoot = () => {
        mkdirSync(path.dirname(dir), { recursive: true });
        if (realpathSync(path.dirname(dir)) !== path.dirname(dir))
          throw new GateError('Claude root settings path changed');
        mkdirSync(dir, { mode: 0o700 });
      };
      plan.claudeRoot = { permissionMode: this.permission(context.permissionMode) };
      if (previous) plan.argv.splice(-3, 2, '--resume', previous.nativeId);
      return plan;
    },
    resumeState(scope) {
      const { home, task, address, ref, cwd, nativeId, launcherPid } = scope;
      const nativeStore = realpathSync(store(scope.env));
      const { version, record, proc, transcript, launchId, permissionMode } = verified(scope, nativeStore);
      const saved = history(transcript, nativeStore, nativeId);
      const requireDead = () => {
        if ((launcherPid !== undefined && pidAlive(launcherPid)) || processState(proc) !== 'dead')
          throw new GateError('Claude resume requires positive death of the previous launcher and native process');
      };
      if (!scope.deferProcessCheck) requireDead();
      return {
        version,
        nativeId,
        nativeStore,
        launchId,
        permissionMode,
        reserve(launch) {
          requireDead();
          const root = (launch as ClaudePlan).claudeRoot;
          if (
            !root ||
            !sameRecordVersion(version) ||
            launch.argv.at(-3) !== '--resume' ||
            launch.argv.at(-2) !== nativeId
          )
            throw new GateError('Claude resume lost its original launch');
          root.resume = {
            record,
            transcript: saved,
            transition: {
              kind: 'managed-root-resume',
              record: version.file,
              previousLaunchId: launchId,
              previous: record.nativeAdmission,
              previousRecord: { version: version.version, home, task, address, ref, cwd, nativeId, nativeStore },
              launcherReservation: { previous: launcherPid ?? null, current: process.pid },
            },
          };
        },
      };
    },
    verifyPublication(scope) {
      const nativeStore = realpathSync(store(scope.env));
      const { record, version, proc, launchId } = verified(scope, nativeStore);
      const previous = scope.history;
      const transition = record.nativeAdmissionTransition;
      if (
        launchId !== scope.launchId ||
        !isDeepStrictEqual(version, scope.version) ||
        processState(proc) !== 'alive' ||
        (previous
          ? !recordOf(transition) ||
            previous.nativeId !== scope.nativeId ||
            previous.nativeStore !== nativeStore ||
            previous.launchId === launchId ||
            transition.previousLaunchId !== previous.launchId ||
            !recordOf(transition.previousRecord) ||
            transition.previousRecord.version !== previous.version.version
          : transition !== undefined)
      )
        throw new GateError('Claude root publication changed generation or conversation');
    },
  };
}

export function writeClaudeRoot(
  file: string,
  root: ClaudeRoot,
  next: Record<string, unknown>,
  scope: RootScope,
  nativeStore: string,
) {
  const { home, task, address } = scope;
  const resume = root.resume;
  const record = { ...next, claudeRoot: true, cwd: scope.cwd, permissionMode: root.permissionMode };
  if (!resume) {
    if (taskExists(home, task)) throw new GateError('Claude root task already exists');
    writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    return;
  }
  const { transition, transcript } = resume;
  const prior = transition.previousRecord;
  withTaskLock(home, task, () => {
    const owner = participantOf(readTask(home, task), address);
    if (
      !owner ||
      !matchesClaudeResumeClaim({ ...record, nativeAdmissionTransition: transition }, owner, file, prior.nativeId) ||
      transition.record !== file ||
      prior.nativeStore !== nativeStore ||
      !sameRecordVersion({ file, version: prior.version }) ||
      !isDeepStrictEqual(transcript, history(transcript.file, nativeStore, prior.nativeId))
    )
      throw new GateError('Claude resume lost its launcher reservation or retained history');
    resume.owner = owner;
    writeJsonAtomic(
      file,
      { ...record, nativeAdmissionTransition: transition, claudeHistory: transcript },
      { mode: 0o600 },
    );
  });
}

export function matchesClaudeResumeClaim(
  record: Record<string, unknown>,
  owner: ParticipantV1 | null,
  file: string,
  id: string,
) {
  const change = record.nativeAdmissionTransition;
  if (
    !recordOf(change) ||
    !recordOf(change.previousRecord) ||
    !recordOf(change.launcherReservation) ||
    !recordOf(change.previous) ||
    !recordOf(record.nativeCommand)
  )
    return false;
  const prior = change.previousRecord;
  const launcher = change.launcherReservation.current;
  const previous = processRecord(change.previous.process);
  return (
    record.claudeRoot === true &&
    record.address === 'orchestrator' &&
    change.kind === 'managed-root-resume' &&
    change.record === file &&
    typeof change.previousLaunchId === 'string' &&
    change.previousLaunchId !== record.launchId &&
    owner?.mode === 'managed' &&
    owner.harness === 'claude' &&
    owner.sessionRef === record.ref &&
    owner.metadata.nativeLaunchId === change.previousLaunchId &&
    owner.metadata.sessionRecord === file &&
    owner.metadata.owner === id &&
    owner.metadata.sessionId === id &&
    !owner.metadata.nativeStop &&
    typeof launcher === 'number' &&
    launcher > 0 &&
    owner.metadata.launcherPid === launcher &&
    pidAlive(launcher) &&
    prior.home === record.home &&
    prior.task === record.task &&
    prior.address === record.address &&
    prior.ref === record.ref &&
    prior.cwd === record.cwd &&
    prior.nativeId === id &&
    typeof prior.version === 'string' &&
    prior.version.length > 0 &&
    prior.nativeStore === record.nativeCommand.nativeStore &&
    change.previous.harness === 'claude' &&
    change.previous.nativeId === id &&
    change.previous.nativeStore === prior.nativeStore &&
    previous !== null &&
    processState(previous) === 'dead'
  );
}

export function restoreClaudeRoot(root: ClaudeRoot, file: string, launchId: string) {
  const previous = root.resume;
  if (!previous?.owner) return;
  const { home, task, address } = previous.transition.previousRecord;
  withTaskLock(home, task, () => {
    const current = readPrivate(file);
    const owner = participantOf(readTask(home, task), address);
    if (
      !recordOf(current) ||
      current.launchId !== launchId ||
      !isDeepStrictEqual(current.nativeAdmissionTransition, previous.transition) ||
      owner?.metadata.launcherPid !== process.pid ||
      owner.metadata.sessionRecord !== file ||
      (owner.metadata.nativeLaunchId !== launchId && !isDeepStrictEqual(owner, previous.owner))
    )
      throw new GateError('Claude rollback lost its owned generation');
    writeJsonAtomic(file, previous.record, { mode: 0o600 });
    if (owner.metadata.nativeLaunchId === launchId) upsertParticipant(home, task, previous.owner!);
  });
}
