// The bus entry point.
// [reference/04-protocol.md#the-bus-entry-point](../../docs/reference/04-protocol.md#the-bus-entry-point)
export { ERROR_CODES, PromptobusError } from './errors.js';
export type { ErrorCode, ErrorContext } from './errors.js';
export { MESSAGE_PROTOCOL_VERSION, MODELS, PARTICIPANT_ID_RE, SCHEMA_VERSION } from './model.js';
export type {
  Artifact,
  CapabilitiesSnapshot,
  Message,
  ModelName,
  ParticipantMode,
  Participant,
  Task,
} from './model.js';
export { requireValid, validate } from './validate.js';
export type { Verdict } from './validate.js';
export { ROOT_DIR } from './layout.js';
export { INTENT_STALE_MS } from './messages.js';
export { inspectStoreMigrationState, openEngine } from './engine.js';
export type {
  Engine,
  EngineOptions,
  PruneResult,
  RecoverResult,
  RoutingDecision,
  RoutingPolicy,
  SendInput,
  SendResult,
  SendSyncInput,
  StoreMigrationReason,
  StoreMigrationState,
} from './engine.js';
export { blobNamed, listArtifacts } from './artifacts.js';
export type { ArtifactSource } from './artifacts.js';
export type {
  BrokenTask,
  Clock,
  NewTask,
  ParticipantPatch,
  ReaderVersion,
  TaskLinkFailure,
  TaskLinkRepair,
} from './store.js';
export type {
  ActivationEvent,
  BrokenNote,
  FanoutStep,
  FaultHook,
  HistoryEntry,
  HistoryPage,
  HistoryQuery,
  RecoverFailure,
  Repair,
} from './messages.js';
