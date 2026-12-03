import { lstatSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import { approvalReply } from '../lib/codex-session.js';
import {
  holderParams,
  protocolThread,
  protocolThreadResponse,
  protocolTurn,
} from '../test/codex-contract-witnesses.mjs';

const formats = Object.fromEntries(
  ['int64', 'uint64', 'uint32', 'uint', 'double', 'int32', 'uint16', 'uint8'].map((n) => [n, true]),
);
const fail = (where, reason) => {
  throw new Error(`${where}: ${reason}; regenerate the capture or review the consumed protocol`);
};
const datedEvidence = (name) => /-\d+\.\d+\.\d+-\d{4}-\d{2}-\d{2}\.json$/.test(name);
const requests = {
  initialize: 'InitializeParams',
  'thread/start': 'ThreadStartParams',
  'thread/resume': 'ThreadResumeParams',
  'thread/read': 'ThreadReadParams',
  'thread/list': 'ThreadListParams',
  'thread/loaded/list': 'ThreadLoadedListParams',
  'thread/name/set': 'ThreadSetNameParams',
  'thread/inject_items': 'ThreadInjectItemsParams',
  'turn/start': 'TurnStartParams',
  'turn/steer': 'TurnSteerParams',
  'turn/interrupt': 'TurnInterruptParams',
  'review/start': 'ReviewStartParams',
  'skills/list': 'SkillsListParams',
  'model/list': 'ModelListParams',
  'account/read': 'GetAccountParams',
  'account/rateLimits/read': 'GetAccountRateLimitsParams',
};
const approvals = {
  execCommandApproval: 'ExecCommandApproval',
  applyPatchApproval: 'ApplyPatchApproval',
  'item/commandExecution/requestApproval': 'CommandExecutionRequestApproval',
  'item/fileChange/requestApproval': 'FileChangeRequestApproval',
  'item/permissions/requestApproval': 'PermissionsRequestApproval',
  'item/tool/requestUserInput': 'ToolRequestUserInput',
  'mcpServer/elicitation/request': 'McpServerElicitationRequest',
};
const unhandled = ['account/chatgptAuthTokens/refresh', 'attestation/generate', 'item/tool/call'];
const responses = [
  'InitializeResponse',
  'ThreadStartResponse',
  'ThreadResumeResponse',
  'ThreadReadResponse',
  'ThreadListResponse',
  'ThreadLoadedListResponse',
  'ThreadSetNameResponse',
  'ThreadInjectItemsResponse',
  'TurnStartResponse',
  'ReviewStartResponse',
  'TurnSteerResponse',
  'TurnInterruptResponse',
  'SkillsListResponse',
  'ModelListResponse',
  'GetAccountResponse',
  'GetAccountRateLimitsResponse',
];
const notifications = [
  'TurnStartedNotification',
  'TurnCompletedNotification',
  'ThreadStatusChangedNotification',
  'AccountRateLimitsUpdatedNotification',
];
export const consumedSchemaNames = Object.freeze(
  [
    ...new Set([
      'ClientRequest',
      'ServerRequest',
      'ServerNotification',
      ...Object.values(requests)
        .filter((name) => name !== 'GetAccountRateLimitsParams')
        .map((name) => `${name === 'InitializeParams' ? 'v1' : 'v2'}/${name}`),
      ...Object.values(approvals).flatMap((name) => [`${name}Params`, `${name}Response`]),
      ...responses.map((name) => `${name === 'InitializeResponse' ? 'v1' : 'v2'}/${name}`),
      ...notifications.map((name) => `v2/${name}`),
    ]),
  ].sort(),
);

export function consumedContract(schemas) {
  const contract = new Map();
  for (const name of consumedSchemaNames) {
    const file = `${name}.json`;
    const source = schemas.get(file) ?? fail(name, 'required schema missing');
    const schema = structuredClone(source);
    if (name === 'ClientRequest')
      schema.oneOf = schema.oneOf.filter((arm) =>
        arm.properties?.method?.enum?.some((method) => Object.hasOwn(requests, method)),
      );
    if (name === 'ServerNotification')
      schema.oneOf = schema.oneOf.filter((arm) =>
        ['turn/started', 'turn/completed', 'thread/status/changed', 'account/rateLimits/updated'].some((method) =>
          arm.properties?.method?.enum?.includes(method),
        ),
      );
    const definitions = schema.definitions ?? {};
    const used = new Set(
      ['ClientRequest', 'v2/ThreadStartParams'].includes(name)
        ? ['TurnEnvironmentParams']
        : name === 'CommandExecutionRequestApprovalParams'
          ? ['NetworkApprovalContext', 'NetworkPolicyAmendment', 'CommandExecutionApprovalKind']
          : [],
    );
    const visit = (value) => {
      if (!value || typeof value !== 'object') return;
      if (typeof value.$ref === 'string' && value.$ref.startsWith('#/definitions/')) {
        const key = value.$ref.slice('#/definitions/'.length).split('/')[0].replace(/~1/g, '/').replace(/~0/g, '~');
        if (!Object.hasOwn(definitions, key)) fail(file, `unresolved reference ${value.$ref}`);
        if (!used.has(key)) {
          used.add(key);
          visit(definitions[key]);
        }
      }
      for (const [key, child] of Object.entries(value)) if (key !== 'definitions') visit(child);
    };
    for (const key of [...used]) visit(definitions[key]);
    visit(schema);
    if (schema.definitions)
      schema.definitions = Object.fromEntries(Object.entries(definitions).filter(([key]) => used.has(key)));
    contract.set(file, schema);
  }
  return contract;
}

export function writeConsumedContract(schemas, dir, version) {
  const contract = consumedContract(schemas);
  validateConsumedContract(contract);
  mkdirSync(dir, { recursive: true });
  for (const [name, schema] of contract) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(schema)}\n`);
  }
  writeFileSync(
    path.join(dir, 'contract-provenance.json'),
    `${JSON.stringify(
      {
        version,
        generator: 'codex app-server generate-json-schema --out <directory>',
        schemas: [...contract.keys()],
      },
      null,
      2,
    )}\n`,
  );
  return contract;
}

export function readConsumedContract(dir, version) {
  const files = readdirSync(dir, { recursive: true })
    .filter((name) => {
      if (!name.endsWith('.json') || name === 'capture-provenance.json' || !lstatSync(path.join(dir, name)).isFile())
        return false;
      if (name === 'contract-provenance.json') return true;
      const schema = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
      return Boolean(schema.$schema) || !datedEvidence(name);
    })
    .sort();
  const expected = [...consumedSchemaNames.map((name) => `${name}.json`), 'contract-provenance.json'].sort();
  if (JSON.stringify(files) !== JSON.stringify(expected)) fail(dir, 'consumed contract file set differs');
  const provenance = JSON.parse(readFileSync(path.join(dir, 'contract-provenance.json'), 'utf8'));
  if (
    provenance.version !== version ||
    provenance.generator !== 'codex app-server generate-json-schema --out <directory>' ||
    JSON.stringify(provenance.schemas) !== JSON.stringify(consumedSchemaNames.map((name) => `${name}.json`))
  ) {
    fail(dir, 'contract provenance differs');
  }
  const schemas = readCapture(dir, { allowEvidence: true });
  const canonical = consumedContract(schemas);
  for (const [name, schema] of canonical) {
    if (JSON.stringify(schema) !== JSON.stringify(schemas.get(name)))
      fail(name, 'contract includes unconsumed schema content');
  }
  return schemas;
}

export function readCapture(dir, { allowEvidence = false } = {}) {
  const entries = readdirSync(dir, { recursive: true }).map((n) => n.split(path.sep).join('/'));
  for (const name of entries) if (lstatSync(path.join(dir, name)).isSymbolicLink()) fail(name, 'symlink in capture');
  const files = entries.filter((n) => lstatSync(path.join(dir, n)).isFile()).sort();
  const generated = files.filter(
    (n) => n.endsWith('.json') && !['capture-provenance.json', 'contract-provenance.json'].includes(n),
  );
  const schemas = new Map();
  for (const name of generated) {
    const bytes = readFileSync(path.join(dir, name));
    let schema;
    try {
      schema = JSON.parse(bytes);
    } catch (error) {
      fail(name, `malformed JSON (${error.message})`);
    }
    if (!schema || typeof schema !== 'object' || !schema.$schema) {
      if (allowEvidence && datedEvidence(name)) continue;
      fail(name, 'missing schema document');
    }
    schemas.set(name, schema);
  }
  const ajv = new Ajv({ strict: false, allErrors: true, formats });
  for (const [name, schema] of schemas) {
    if (!ajv.validateSchema(schema)) fail(name, `invalid schema (${ajv.errorsText()})`);
    const visit = (value) => {
      if (!value || typeof value !== 'object') return;
      if (typeof value.$ref === 'string') {
        if (!value.$ref.startsWith('#/')) fail(name, `unsupported reference ${value.$ref}`);
        const target = value.$ref
          .slice(2)
          .split('/')
          .reduce((v, k) => v?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], schema);
        if (!target) fail(name, `unresolved reference ${value.$ref}`);
      }
      Object.values(value).forEach(visit);
    };
    visit(schema);
  }
  return schemas;
}

// Compiled validators are reused by content across calls: a validator is self-contained once compiled.
const compiledByContent = new Map();
const definitionsKeys = new WeakMap();
const definitionsKey = (root) => {
  if (!definitionsKeys.has(root)) definitionsKeys.set(root, JSON.stringify(root.definitions ?? null));
  return definitionsKeys.get(root);
};

export function validateConsumedContract(schemas, { requireRegistrationScope = false } = {}) {
  const load = (name) => schemas.get(`${name}.json`) ?? fail(name, 'required schema missing');
  const ajv = new Ajv({ strict: false, allErrors: true, formats });
  const validators = new WeakMap();
  const compile = (schema, root) => {
    if (typeof schema === 'boolean') return ajv.compile(schema);
    if (!validators.has(schema)) {
      const key = `${JSON.stringify(schema)}\0${definitionsKey(root)}`;
      if (!compiledByContent.has(key))
        compiledByContent.set(key, ajv.compile({ ...schema, definitions: root.definitions }));
      validators.set(schema, compiledByContent.get(key));
    }
    return validators.get(schema);
  };
  const deref = (schema, root) =>
    schema.$ref
      ? deref(
          schema.$ref
            .slice(2)
            .split('/')
            .reduce((v, k) => v?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], root),
          root,
        )
      : schema;
  const declaredFields = (schema, value, root, where) => {
    schema = deref(schema, root);
    const choices = schema.oneOf ?? schema.anyOf;
    if (choices) {
      const arm = choices.find((s) => compile(s, root)(value));
      if (arm) {
        const picked = deref(arm, root);
        declaredFields(
          {
            ...schema,
            ...picked,
            oneOf: undefined,
            anyOf: undefined,
            properties: { ...schema.properties, ...picked.properties },
          },
          value,
          root,
          where,
        );
      }
      return;
    }
    if (Array.isArray(value) && schema.items)
      value.forEach((v, i) => declaredFields(schema.items, v, root, `${where}/${i}`));
    else if (value && typeof value === 'object') {
      if (!schema.properties && !schema.additionalProperties && !schema.required?.length) return;
      for (const [key, v] of Object.entries(value)) {
        const roots =
          key === 'runtimeWorkspaceRoots' && /(?:thread\/start\/params|ThreadStartParams)$/.test(where)
            ? root.definitions?.TurnEnvironmentParams?.properties?.runtimeWorkspaceRoots
            : null;
        const field = schema.properties?.[key] ?? schema.additionalProperties ?? roots;
        if (roots && !compile(roots, root)(v)) fail(`${where}/${key}`, 'runtime workspace roots type incompatible');
        if (!field) fail(`${where}/${key}`, 'consumed field is not declared');
        if (typeof field === 'object') declaredFields(field, v, root, `${where}/${key}`);
      }
    }
  };
  const incomingProjection = (schema, value, root) => {
    schema = deref(schema, root);
    if (!schema || typeof schema !== 'object') return schema;
    const projected = { ...schema };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (schema.required) projected.required = schema.required.filter((key) => Object.hasOwn(value, key));
      if (schema.properties)
        projected.properties = Object.fromEntries(
          Object.entries(schema.properties)
            .filter(([key]) => Object.hasOwn(value, key))
            .map(([key, field]) => [key, incomingProjection(field, value[key], root)]),
        );
    }
    if (Array.isArray(value) && value.length && schema.items)
      projected.items = incomingProjection(schema.items, value[0], root);
    for (const key of ['oneOf', 'anyOf', 'allOf']) {
      if (schema[key]) projected[key] = schema[key].map((arm) => incomingProjection(arm, value, root));
    }
    return projected;
  };
  const witness = (name, value, { negative = false, schema = load(name), root = schema, fields = true } = {}) => {
    const validate = compile(schema, root);
    const valid = validate(value);
    if (negative ? valid : !valid)
      fail(name, negative ? 'malformed consumed witness was accepted' : ajv.errorsText(validate.errors));
    if (!negative && fields) declaredFields(schema, value, root, name);
  };
  const armFor = (name, method) => {
    const root = load(name);
    const arms = (root.oneOf ?? []).filter((a) => a.properties?.method?.enum?.includes(method));
    if (arms.length !== 1) fail(`${name}/${method}`, 'required method must have exactly one request arm');
    return { schema: arms[0], root };
  };
  const allTypes = ['null', 'boolean', 'object', 'array', 'string', 'integer', 'number'];
  const typesOf = (schema, root) => {
    schema = deref(schema, root);
    if (schema === false) return [];
    if (schema === true) return allTypes;
    const named = [schema.type ?? allTypes].flat();
    let types = allTypes.filter((type) => named.includes(type) || (type === 'integer' && named.includes('number')));
    const intersect = (allowed) => {
      types = types.filter((type) => allowed.includes(type));
    };
    if (schema.enum || Object.hasOwn(schema, 'const')) {
      const values = schema.enum ?? [schema.const];
      intersect(
        values.map((value) =>
          value === null
            ? 'null'
            : Array.isArray(value)
              ? 'array'
              : typeof value === 'number' && Number.isInteger(value)
                ? 'integer'
                : typeof value,
        ),
      );
    }
    for (const key of ['anyOf', 'oneOf']) {
      if (schema[key]) intersect(schema[key].flatMap((arm) => typesOf(arm, root)));
    }
    for (const arm of schema.allOf ?? []) intersect(typesOf(arm, root));
    return types;
  };
  const fieldOf = (schema, key, root, parentTypes = allTypes) => {
    schema = deref(schema, root);
    if (typeof schema === 'boolean') return null;
    const applicable = typesOf(schema, root).filter((type) => parentTypes.includes(type));
    const direct = key === '[]' ? schema.items : schema.properties?.[key];
    const constraints = direct === undefined ? [] : [direct];
    for (const arm of schema.allOf ?? []) {
      const field = fieldOf(arm, key, root, applicable);
      if (field !== null) constraints.push(field);
    }
    for (const kind of ['anyOf', 'oneOf']) {
      if (!schema[kind]) continue;
      const arms = schema[kind].filter((arm) =>
        typesOf(arm, root).some((type) => type !== 'null' && applicable.includes(type)),
      );
      const fields = arms.map((arm) => fieldOf(arm, key, root, applicable));
      if (fields.some((field) => field !== null)) constraints.push({ anyOf: fields.map((field) => field ?? true) });
    }
    return constraints.length ? { allOf: constraints } : null;
  };
  const checkFields = (name, fields, root, schema = root) => {
    for (const [trail, supported] of Object.entries(fields)) {
      let field = schema;
      for (const key of trail.split('.')) {
        field = fieldOf(field, key, root);
        if (field === null) fail(`${name}/${trail}`, 'consumed field is not declared');
      }
      const types = typesOf(field, root);
      const allowed = supported.split('|').flatMap((type) => (type === 'number' ? ['integer', 'number'] : [type]));
      if (!types.length || types.some((type) => !allowed.includes(type))) {
        fail(`${name}/${trail}`, `consumed response type incompatible with ${supported}`);
      }
    }
  };
  const incoming = (name, value, required, fields, { schema = load(name), root = schema } = {}) => {
    checkFields(name, fields, root, schema);
    const projected = incomingProjection(schema, value, root);
    witness(name, value, { schema: projected, root, fields: false });
    for (const trail of required) {
      const missing = structuredClone(value);
      const keys = trail.split('.');
      const key = keys.pop();
      delete keys.reduce((v, k) => v[k], missing)[key];
      witness(`${name}/${trail}`, missing, { schema: projected, root, fields: false, negative: true });
    }
  };
  for (const [method, name] of Object.entries(requests)) {
    const params = holderParams[name] ?? {};
    witness(`ClientRequest/${method}`, { id: 1, method, params }, armFor('ClientRequest', method));
    if (method !== 'account/rateLimits/read') witness(`${method === 'initialize' ? 'v1' : 'v2'}/${name}`, params);
  }
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    witness(
      'ClientRequest/thread/start',
      { id: 1, method: 'thread/start', params: { ...holderParams.ThreadStartParams, sandbox } },
      armFor('ClientRequest', 'thread/start'),
    );
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    witness(
      'ClientRequest/turn/start',
      { id: 1, method: 'turn/start', params: { ...holderParams.TurnStartParams, effort } },
      armFor('ClientRequest', 'turn/start'),
    );
  }
  const server = load('ServerRequest');
  const methods = (server.oneOf ?? []).flatMap((a) => a.properties?.method?.enum ?? []).sort();
  if (JSON.stringify(methods) !== JSON.stringify([...Object.keys(approvals), ...unhandled].sort()))
    fail('ServerRequest', 'handler/security inventory changed; explicit security review required');
  for (const method of unhandled)
    if (approvalReply(method, false).__error?.code !== -32601)
      fail(method, 'unknown request must remain refused with -32601');
  for (const [method, name] of Object.entries(approvals)) {
    for (const allowed of [true, false])
      witness(`${name}Response`, approvalReply(method, allowed, { questions: [{ id: 'question' }] }));
  }
  witness('v2/TurnInterruptParams', { threadId: 'thread' }, { negative: true });
  witness('v2/TurnSteerResponse', { turn: { id: 'turn', status: 'inProgress' } }, { negative: true });
  witness('CommandExecutionRequestApprovalResponse', { decision: 'allow-everything' }, { negative: true });
  const serverParams = {
    'item/commandExecution/requestApproval': {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      startedAtMs: 1,
      command: 'true',
      cwd: '/fixture/root',
      kind: 'command',
      networkApprovalContext: { host: 'packages.invalid', protocol: 'https' },
      proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'packages.invalid' }],
    },
    'item/fileChange/requestApproval': {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      startedAtMs: 1,
      grantRoot: null,
    },
    'item/permissions/requestApproval': {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      startedAtMs: 1,
      cwd: '/fixture/root',
      permissions: {},
    },
    'item/tool/requestUserInput': {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      isBlocking: true,
      questions: [],
    },
    'mcpServer/elicitation/request': {
      serverName: 'fixture',
      threadId: 'thread',
      mode: 'form',
      message: 'Fixture input',
      requestedSchema: { type: 'object', properties: {} },
    },
    applyPatchApproval: { callId: 'call', conversationId: 'thread', fileChanges: {}, grantRoot: null },
    execCommandApproval: {
      callId: 'call',
      conversationId: 'thread',
      command: ['true'],
      cwd: '/fixture/root',
      parsedCmd: [],
    },
  };
  const approvalFields = {
    'item/commandExecution/requestApproval': {
      threadId: 'string',
      turnId: 'string',
      itemId: 'string',
      kind: 'string',
      networkApprovalContext: 'object|null',
      'networkApprovalContext.host': 'string',
      'networkApprovalContext.protocol': 'string',
      proposedNetworkPolicyAmendments: 'array|null',
      'proposedNetworkPolicyAmendments.[]': 'object',
      'proposedNetworkPolicyAmendments.[].host': 'string',
      'proposedNetworkPolicyAmendments.[].action': 'string',
    },
    'item/fileChange/requestApproval': {
      threadId: 'string',
      turnId: 'string',
      itemId: 'string',
      grantRoot: 'string|null',
    },
    'item/permissions/requestApproval': {
      threadId: 'string',
      turnId: 'string',
      itemId: 'string',
      cwd: 'string',
      permissions: 'object',
    },
    'item/tool/requestUserInput': {
      threadId: 'string',
      turnId: 'string',
      itemId: 'string',
      isBlocking: 'boolean',
      questions: 'array',
    },
    'mcpServer/elicitation/request': { serverName: 'string', threadId: 'string' },
    applyPatchApproval: { callId: 'string', conversationId: 'string', fileChanges: 'object', grantRoot: 'string|null' },
    execCommandApproval: {
      callId: 'string',
      conversationId: 'string',
      command: 'array',
      cwd: 'string',
      parsedCmd: 'array',
    },
  };
  const approvalRequired = {
    'item/commandExecution/requestApproval': [
      'threadId',
      'turnId',
      'itemId',
      'networkApprovalContext.host',
      'networkApprovalContext.protocol',
      'proposedNetworkPolicyAmendments.0.action',
      'proposedNetworkPolicyAmendments.0.host',
    ],
    'item/fileChange/requestApproval': ['threadId', 'turnId', 'itemId'],
    'item/permissions/requestApproval': ['threadId', 'turnId', 'itemId', 'cwd', 'permissions'],
    'item/tool/requestUserInput': ['threadId', 'turnId', 'itemId', 'isBlocking', 'questions'],
    'mcpServer/elicitation/request': ['serverName', 'threadId'],
    applyPatchApproval: ['callId', 'conversationId', 'fileChanges'],
    execCommandApproval: ['callId', 'conversationId', 'command', 'cwd', 'parsedCmd'],
  };
  for (const [method, params] of Object.entries(serverParams)) {
    incoming(
      `ServerRequest/${method}`,
      { id: 1, method, params },
      ['id', 'method', 'params', ...approvalRequired[method].map((key) => `params.${key}`)],
      Object.fromEntries(Object.entries(approvalFields[method]).map(([key, type]) => [`params.${key}`, type])),
      armFor('ServerRequest', method),
    );
    incoming(`${approvals[method]}Params`, params, approvalRequired[method], approvalFields[method]);
  }
  incoming(
    'ServerRequest/command/writeStdin',
    {
      id: 1,
      method: 'item/commandExecution/requestApproval',
      params: { ...serverParams['item/commandExecution/requestApproval'], kind: 'writeStdin' },
    },
    [],
    {},
    armFor('ServerRequest', 'item/commandExecution/requestApproval'),
  );
  if (requireRegistrationScope) {
    const method = 'mcpServer/elicitation/request';
    const arm = armFor('ServerRequest', method);
    for (const [name, params] of [
      ['McpServerElicitationRequestParams', load('McpServerElicitationRequestParams')],
      ['ServerRequest', deref(arm.schema.properties.params, arm.root)],
    ]) {
      const types = params.properties?.environmentId?.type;
      if (
        !Array.isArray(types) ||
        types.length !== 2 ||
        !types.includes('string') ||
        !types.includes('null') ||
        params.required?.includes('environmentId')
      ) {
        fail(`${name}/environmentId`, 'expected an optional string or null registration scope');
      }
    }
  }
  const command = load('CommandExecutionRequestApprovalParams');
  for (const key of ['networkApprovalContext', 'proposedNetworkPolicyAmendments']) {
    if (!command.properties?.[key])
      fail(`CommandExecutionRequestApprovalParams/${key}`, 'required security field missing');
  }
  for (const [name, keys] of Object.entries({
    NetworkApprovalContext: ['host', 'protocol'],
    NetworkPolicyAmendment: ['action', 'host'],
  })) {
    if (!keys.every((key) => command.definitions?.[name]?.required?.includes(key)))
      fail(name, 'required security fields changed');
  }
  const kindDescription = 'Distinguishes a command approval from input sent to an existing terminal.';
  const legacyKind = { description: kindDescription, enum: ['command', 'writeStdin'], type: 'string' };
  const humanKind = {
    description: kindDescription,
    oneOf: [
      { enum: ['command', 'writeStdin'], type: 'string' },
      {
        description:
          'A managed checkpoint requiring a fresh human decision. Only `accept`, `decline`, and `cancel` are valid. Requires the `requiredHumanApproval` initialize capability. This prompt does not itself start a command execution item.',
        enum: ['humanCommand'],
        type: 'string',
      },
    ],
  };
  const humanApproval = Boolean(command.definitions?.CommandExecutionApprovalKind?.oneOf);
  for (const [name, root] of [
    ['CommandExecutionRequestApprovalParams', command],
    ['ServerRequest', server],
  ]) {
    if (
      JSON.stringify(root.definitions?.CommandExecutionApprovalKind) !==
      JSON.stringify(humanApproval ? humanKind : legacyKind)
    ) {
      fail(`${name}/CommandExecutionApprovalKind`, 'command/writeStdin/humanCommand security inventory changed');
    }
    const schema = root.definitions.CommandExecutionApprovalKind;
    for (const kind of ['command', 'writeStdin', 'humanCommand']) {
      witness(`${name}/kind/${kind}`, kind, { schema, root, negative: kind === 'humanCommand' && !humanApproval });
    }
    for (const kind of [null, false, 1, '', 'futureCommand', [], ['humanCommand'], {}, { type: 'humanCommand' }]) {
      witness(`${name}/kind`, kind, { schema, root, negative: true });
    }
  }
  if (humanApproval) {
    for (const name of ['ClientRequest', 'v1/InitializeParams']) {
      const root = load(name),
        capability = root.definitions?.InitializeCapabilities?.properties?.requiredHumanApproval;
      if (capability?.type !== 'boolean')
        fail(`${name}/requiredHumanApproval`, 'human approval capability must be boolean');
      for (const value of [true, false]) witness(`${name}/requiredHumanApproval`, value, { schema: capability, root });
      for (const value of [null, 'true', 1, [], {}])
        witness(`${name}/requiredHumanApproval`, value, { schema: capability, root, negative: true });
    }
  }
  const thread = {
    id: 'fixture-thread',
    cwd: '/fixture/root',
    turns: [],
    busy: false,
    config: { model_reasoning_effort: 'high' },
  };
  const turn = protocolTurn({ id: 'fixture-turn', status: 'inProgress' });
  const nativeThread = protocolThread(thread);
  const coreThread = {
    id: nativeThread.id,
    cwd: nativeThread.cwd,
    status: nativeThread.status,
    turns: nativeThread.turns,
  };
  const profile = { ...protocolThreadResponse(thread), thread: coreThread };
  const responses = {
    'v1/InitializeResponse': {
      codexHome: '/fixture/home',
      platformFamily: 'unix',
      platformOs: 'macos',
      userAgent: 'fixture',
    },
    'v2/ThreadStartResponse': profile,
    'v2/ThreadResumeResponse': profile,
    'v2/ThreadReadResponse': { thread: coreThread },
    'v2/ThreadListResponse': { data: [coreThread] },
    'v2/ThreadLoadedListResponse': { data: [thread.id] },
    'v2/ThreadSetNameResponse': {},
    'v2/ThreadInjectItemsResponse': {},
    'v2/TurnStartResponse': { turn },
    'v2/ReviewStartResponse': { turn, reviewThreadId: thread.id },
    'v2/TurnSteerResponse': { turnId: turn.id },
    'v2/TurnInterruptResponse': {},
    'v2/SkillsListResponse': {
      data: [
        {
          cwd: thread.cwd,
          skills: [
            { name: 'fixture', path: '/fixture/SKILL.md', scope: 'repo', description: 'Fixture', enabled: true },
          ],
          errors: [],
        },
      ],
    },
    'v2/ModelListResponse': {
      data: [
        {
          id: 'fixture-model',
          model: 'fixture-model',
          hidden: true,
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
        },
      ],
    },
    'v2/GetAccountResponse': {
      account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' },
      requiresOpenaiAuth: true,
    },
    'v2/GetAccountRateLimitsResponse': {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 2000000000 },
        secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 2000000000 },
        credits: null,
        planType: 'plus',
      },
    },
  };
  const requiredIncoming = {
    'v1/InitializeResponse': ['userAgent'],
    'v2/ThreadStartResponse': ['thread', 'thread.id', 'cwd', 'model', 'sandbox', 'approvalPolicy'],
    'v2/ThreadResumeResponse': ['thread', 'thread.id', 'cwd', 'model', 'sandbox', 'approvalPolicy'],
    'v2/ThreadReadResponse': ['thread', 'thread.id'],
    'v2/ThreadListResponse': ['data', 'data.0.id'],
    'v2/ThreadLoadedListResponse': ['data'],
    'v2/TurnStartResponse': ['turn', 'turn.id', 'turn.status', 'turn.items'],
    'v2/ReviewStartResponse': ['turn', 'turn.id', 'reviewThreadId'],
    'v2/TurnSteerResponse': ['turnId'],
    'v2/SkillsListResponse': ['data', 'data.0.cwd', 'data.0.skills'],
    'v2/ModelListResponse': ['data', 'data.0.id', 'data.0.model', 'data.0.hidden'],
    'v2/GetAccountResponse': ['requiresOpenaiAuth'],
    'v2/GetAccountRateLimitsResponse': [
      'rateLimits',
      'rateLimits.primary.usedPercent',
      'rateLimits.secondary.usedPercent',
    ],
  };
  const rateFields = {
    rateLimits: 'object',
    'rateLimits.primary': 'object|null',
    'rateLimits.primary.usedPercent': 'number',
    'rateLimits.primary.windowDurationMins': 'number|null',
    'rateLimits.secondary': 'object|null',
    'rateLimits.secondary.usedPercent': 'number',
    'rateLimits.secondary.windowDurationMins': 'number|null',
  };
  const requiredFields = {
    'v2/ThreadStartResponse': {
      'thread.id': 'string',
      'thread.cwd': 'string',
      'thread.turns': 'array',
      'thread.status': 'object',
      cwd: 'string',
      model: 'string',
      sandbox: 'object',
      'sandbox.type': 'string',
      approvalPolicy: 'string|object',
      reasoningEffort: 'string|null',
    },
    'v2/ThreadResumeResponse': {
      'thread.id': 'string',
      cwd: 'string',
      model: 'string',
      sandbox: 'object',
      'sandbox.type': 'string',
      approvalPolicy: 'string|object',
      reasoningEffort: 'string|null',
    },
    'v2/ThreadReadResponse': { 'thread.id': 'string', 'thread.turns': 'array' },
    'v2/ThreadListResponse': { data: 'array', 'data.[].id': 'string', 'data.[].cwd': 'string' },
    'v2/ThreadLoadedListResponse': { data: 'array', 'data.[]': 'string' },
    'v2/TurnStartResponse': { 'turn.id': 'string', 'turn.status': 'string', 'turn.items': 'array' },
    'v2/ReviewStartResponse': { reviewThreadId: 'string', 'turn.id': 'string' },
    'v2/TurnSteerResponse': { turnId: 'string' },
    'v2/ModelListResponse': {
      data: 'array',
      'data.[].id': 'string',
      'data.[].model': 'string',
      'data.[].hidden': 'boolean',
      'data.[].supportedReasoningEfforts': 'array',
    },
    'v2/SkillsListResponse': {
      data: 'array',
      'data.[].cwd': 'string',
      'data.[].skills': 'array',
      'data.[].errors': 'array',
    },
    'v2/GetAccountResponse': { requiresOpenaiAuth: 'boolean' },
    'v2/GetAccountRateLimitsResponse': rateFields,
  };
  for (const [name, value] of Object.entries(responses)) {
    incoming(name, value, requiredIncoming[name] ?? [], requiredFields[name] ?? {});
  }
  for (const [method, name, params, required, fields] of [
    [
      'turn/started',
      'TurnStartedNotification',
      { threadId: thread.id, turn },
      ['threadId', 'turn', 'turn.id'],
      { threadId: 'string', turn: 'object', 'turn.id': 'string' },
    ],
    [
      'turn/completed',
      'TurnCompletedNotification',
      { threadId: thread.id, turn: { ...turn, status: 'completed' } },
      ['threadId', 'turn', 'turn.id', 'turn.status'],
      { threadId: 'string', turn: 'object', 'turn.id': 'string', 'turn.status': 'string' },
    ],
    [
      'thread/status/changed',
      'ThreadStatusChangedNotification',
      { threadId: thread.id, status: { type: 'idle' } },
      ['threadId', 'status'],
      { threadId: 'string', status: 'object', 'status.type': 'string' },
    ],
    [
      'account/rateLimits/updated',
      'AccountRateLimitsUpdatedNotification',
      responses['v2/GetAccountRateLimitsResponse'],
      ['rateLimits', 'rateLimits.primary.usedPercent', 'rateLimits.secondary.usedPercent'],
      rateFields,
    ],
  ]) {
    incoming(
      `ServerNotification/${method}`,
      { method, params },
      ['method', 'params', ...required.map((key) => `params.${key}`)],
      Object.fromEntries(Object.entries(fields).map(([key, type]) => [`params.${key}`, type])),
      armFor('ServerNotification', method),
    );
    incoming(`v2/${name}`, params, required, fields);
  }
  return {
    requests: Object.keys(requests).length,
    serverRequests: methods.length,
    responses: Object.keys(responses).length,
    notifications: 4,
  };
}
