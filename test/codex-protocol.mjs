// Local examples of the wire shapes the holder and mock exchange. The installed generator
// is checked independently by running the same witnesses against its own declarations.
import {
  requests,
  approvals,
  notifications,
  unhandled,
  consumedContract,
  consumedSchemaNames,
} from '../scripts/codex-schema-contract.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const number = { type: 'number' };
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const strings = (...values) => ({ type: 'string', enum: values });
const ref = (name) => ({ $ref: '#/definitions/' + name });
const array = (items) => ({ type: 'array', items });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const item = { threadId: string, turnId: string, itemId: string };
const approval = { ...item, startedAtMs: number };
const command = { callId: string, conversationId: string };
const workspace = {
  cwd: nullable(string),
  model: string,
  sandbox: strings('read-only', 'workspace-write', 'danger-full-access'),
  approvalPolicy: string,
  config: { type: 'object' },
};
const turn = object({ threadId: string, turn: ref('Turn') });
const thread = object(
  {
    thread: ref('Thread'),
    cwd: string,
    model: string,
    sandbox: object({ type: string }),
    approvalPolicy: { type: ['string', 'object'] },
    reasoningEffort: nullable(string),
  },
  ['thread', 'cwd', 'model', 'sandbox', 'approvalPolicy'],
);
const rates = object({ rateLimits: ref('RateLimitSnapshot') });
const legacyDecision = object({
  decision: { oneOf: [strings('approved'), object({ denied: object({ rejection: string }) })] },
});
const input = array(ref('UserInput'));

const definitions = {
  InitializeCapabilities: object(
    { experimentalApi: boolean, optOutNotificationMethods: array(string), requiredHumanApproval: boolean },
    [],
  ),
  InitializeParams: object(
    { clientInfo: object({ name: string, version: string }), capabilities: ref('InitializeCapabilities') },
    ['clientInfo'],
  ),
  TurnEnvironmentParams: object({ runtimeWorkspaceRoots: array(string) }, []),
  ThreadStartParams: object(workspace, []),
  ThreadResumeParams: object({ ...workspace, threadId: string, excludeTurns: boolean }, ['threadId']),
  ThreadReadParams: object({ threadId: string, includeTurns: boolean }, ['threadId']),
  ThreadListParams: object({}),
  ThreadLoadedListParams: object({}),
  ThreadSetNameParams: object({ threadId: string, name: string }),
  ThreadInjectItemsParams: object({
    threadId: string,
    items: array(object({ type: string, role: string, content: array(object({ type: string, text: string })) })),
  }),
  UserInput: {
    oneOf: [
      object({ type: strings('text'), text: string }),
      {
        ...object({ type: strings('audio'), fileId: string, url: string }, ['type']),
        anyOf: [{ required: ['fileId'] }, { required: ['url'] }],
      },
    ],
  },
  TurnStartParams: object(
    { threadId: string, input, effort: strings('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
    ['threadId', 'input'],
  ),
  TurnSteerParams: object({ threadId: string, input, expectedTurnId: string }),
  TurnInterruptParams: object({ threadId: string, turnId: string }),
  ReviewStartParams: object(
    { threadId: string, target: object({ type: strings('uncommittedChanges') }), delivery: strings('inline') },
    ['threadId', 'target'],
  ),
  SkillsListParams: object({ cwds: array(string), forceReload: boolean }, []),
  ModelListParams: object({ includeHidden: boolean }, []),
  GetAccountParams: object({ refreshToken: boolean }, []),
  GetAccountRateLimitsParams: object({}),

  NetworkApprovalContext: object({ host: string, protocol: string }),
  NetworkPolicyAmendment: object({ action: strings('allow', 'deny'), host: string }),
  CommandExecutionApprovalKind: { oneOf: [strings('command', 'writeStdin'), strings('humanCommand')] },
  CommandExecutionRequestApprovalParams: object(
    {
      ...approval,
      kind: ref('CommandExecutionApprovalKind'),
      cwd: nullable(string),
      command: nullable(string),
      networkApprovalContext: nullable(ref('NetworkApprovalContext')),
      proposedNetworkPolicyAmendments: nullable(array(ref('NetworkPolicyAmendment'))),
    },
    Object.keys(approval),
  ),
  FileChangeRequestApprovalParams: object({ ...approval, grantRoot: nullable(string) }, Object.keys(approval)),
  PermissionsRequestApprovalParams: object({ ...approval, cwd: string, permissions: object({}) }),
  ToolRequestUserInputParams: object({ ...item, isBlocking: boolean, questions: array(object({ id: string })) }),
  McpServerElicitationRequestParams: object(
    { serverName: string, threadId: string, environmentId: { type: ['string', 'null'] } },
    ['serverName', 'threadId'],
  ),
  ApplyPatchApprovalParams: object({ ...command, fileChanges: object({}), grantRoot: nullable(string) }, [
    ...Object.keys(command),
    'fileChanges',
  ]),
  ExecCommandApprovalParams: object({
    ...command,
    command: array(string),
    cwd: string,
    parsedCmd: array(object({ type: string })),
  }),
  ExecCommandApprovalResponse: legacyDecision,
  ApplyPatchApprovalResponse: legacyDecision,
  CommandExecutionApprovalDecision: { oneOf: [strings('accept', 'decline')] },
  CommandExecutionRequestApprovalResponse: object({ decision: ref('CommandExecutionApprovalDecision') }),
  FileChangeRequestApprovalResponse: object({ decision: strings('accept', 'decline') }),
  PermissionsRequestApprovalResponse: object({ permissions: object({}), scope: strings('turn') }),
  ToolRequestUserInputResponse: object({
    answers: { type: 'object', additionalProperties: object({ answers: array(string) }) },
  }),
  McpServerElicitationRequestResponse: object({ action: strings('accept', 'decline'), content: object({}) }, [
    'action',
  ]),

  Turn: object({ id: string, status: string, items: array(object({ id: string, type: string })) }),
  Thread: object({ id: string, cwd: string, status: object({ type: string }), turns: array(ref('Turn')) }),
  InitializeResponse: object({ userAgent: string }),
  ThreadStartResponse: thread,
  ThreadResumeResponse: thread,
  ThreadReadResponse: object({ thread: ref('Thread') }),
  ThreadListResponse: object({ data: array(ref('Thread')) }),
  ThreadLoadedListResponse: object({ data: array(string) }),
  ThreadSetNameResponse: object({}),
  ThreadInjectItemsResponse: object({}),
  TurnInterruptResponse: object({}),
  TurnStartResponse: object({ turn: ref('Turn') }),
  ReviewStartResponse: object({ turn: ref('Turn'), reviewThreadId: string }),
  TurnSteerResponse: object({ turnId: string }),
  SkillsListResponse: object({
    data: array(
      object({
        cwd: string,
        skills: array(object({ name: string, path: string, enabled: boolean })),
        errors: array({}),
      }),
    ),
  }),
  Model: object({
    id: string,
    model: string,
    hidden: boolean,
    supportedReasoningEfforts: array(object({ reasoningEffort: string })),
  }),
  ModelListResponse: object({ data: array(ref('Model')) }),
  GetAccountResponse: object({ requiresOpenaiAuth: boolean }),
  RateLimitWindow: object({ usedPercent: number, windowDurationMins: nullable(number) }, ['usedPercent']),
  RateLimitSnapshot: object(
    { primary: nullable(ref('RateLimitWindow')), secondary: nullable(ref('RateLimitWindow')) },
    [],
  ),
  GetAccountRateLimitsResponse: rates,
  AccountRateLimitsUpdatedNotification: rates,
  ThreadStatusChangedNotification: object({ threadId: string, status: object({ type: string }) }),
  TurnStartedNotification: turn,
  TurnCompletedNotification: turn,
};
const request = (method, params) => object({ method: strings(method), id: { type: ['integer', 'string'] }, params });
definitions.ClientRequest = { oneOf: Object.entries(requests).map(([method, name]) => request(method, ref(name))) };
definitions.ServerRequest = {
  oneOf: [
    ...Object.entries(approvals).map(([method, name]) => request(method, ref(name + 'Params'))),
    ...unhandled.map((method) => request(method, {})),
  ],
};
definitions.ServerNotification = {
  oneOf: Object.entries(notifications).map(([method, name]) => object({ method: strings(method), params: ref(name) })),
};

export const protocol = consumedContract(
  new Map(
    consumedSchemaNames.map((name) => [
      name + '.json',
      { $schema: 'http://json-schema.org/draft-07/schema#', ...definitions[name.split('/').at(-1)], definitions },
    ]),
  ),
);
