import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { managedHttpRefusal, requireManagedHttp } from '../dist/index.js';
import type { PromptobusHost } from '../dist/index.js';
import type { LibDriver, LibLaunchPlan, LibMcpServer, ManagedServiceLaunch } from './driver-runtime.js';
import {
  actorIdentityVariables,
  driverByHarness,
  managedRecordVariables,
  REGISTRY,
  replaceManagedMcpServers,
} from './drivers.js';
import { PROMPTOBUS_SERVER } from './contract.js';
import { canonicalPath, taskExists, withTaskLock, writeJsonAtomic } from './store.js';
import { revokeFailedManagedLaunch } from './driver-common.js';
import {
  bindServiceClient,
  realizeServiceClient,
  registerServiceClient,
  revokeServiceClient,
} from './service-client.js';
import type { ServiceCallOptions } from './service-client.js';
import type { ServiceClientInput, ServiceNativeHarness } from './service.js';
import { nativeBindingId, nativeBindingOf } from './service-grant.js';
import {
  attachStrictLaunchToPlan,
  authorizeFinalStrictLaunch,
  ensureStrictFinalLaunchReady,
  strictLaunchOfPlan,
} from './strict-launch.js';
import type { StrictLaunchContext } from './strict-launch.js';
import {
  prepareServicePaths,
  readPrivate,
  recordOf,
  recordVersion,
  runtimeIdentity,
  sameRecordVersion,
  servicePaths,
  writePrivate,
} from './service-state.js';
import { readMcpConnection } from './service-mcp-request.js';

export const OWNER_ENV_FILE = 'PROMPTOBUS_OWNER_ENV_FILE';
export const CLIENT_TOKEN = 'PROMPTOBUS_CLIENT_TOKEN';
export const CLIENT_FILE = 'PROMPTOBUS_CLIENT_FILE';
const CLIENT_ID = /^[a-f0-9-]{36}$/;

export interface ManagedServiceLaunchInput {
  launch: LibLaunchPlan;
  driver: LibDriver;
  home: string;
  task: string;
  address: string;
  ref: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  commonEnv: NodeJS.ProcessEnv;
  files?: NonNullable<ServiceClientInput['files']>;
  deferTaskBinding?: boolean;
  strictLaunch?: StrictLaunchContext | null;
  deferFinalAdmission?: boolean;
}

function stringEnvironment(value: unknown): NodeJS.ProcessEnv {
  if (!recordOf(value) || Object.values(value).some((item) => item !== undefined && typeof item !== 'string')) {
    throw new Error('Owner environment snapshot must contain string values');
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, item] of Object.entries(value)) if (typeof item === 'string') env[key] = item;
  return env;
}

export function createOwnerEnvironment(host: PromptobusHost, env: NodeJS.ProcessEnv) {
  const paths = servicePaths(host, env);
  prepareServicePaths(paths);
  const file = path.join(paths.directory, `owner-environment-${randomUUID()}.json`);
  const snapshot = { ...env };
  delete snapshot[OWNER_ENV_FILE];
  for (const key of host.privateEnvironmentKeys?.(snapshot) ?? []) delete snapshot[key];
  for (const name of Object.keys(snapshot))
    if (name.startsWith('PROMPTOBUS_CLIENT_') || name.startsWith('PROMPTOBUS_ROOT_')) delete snapshot[name];
  writePrivate(file, {
    schemaVersion: 1,
    root: paths.root,
    home: paths.home,
    runtime: runtimeIdentity(host),
    env: snapshot,
  });
  return file;
}

export function readOwnerEnvironment(
  host: PromptobusHost,
  file: string,
  { env = process.env }: ServiceCallOptions = {},
) {
  const paths = servicePaths(host, env);
  if (
    !path.isAbsolute(file) ||
    path.dirname(file) !== paths.directory ||
    !/^owner-environment-[a-f0-9-]{36}\.json$/.test(path.basename(file))
  ) {
    throw new Error('Owner environment snapshot belongs to a different shared service');
  }
  const value = readPrivate(file);
  if (
    !recordOf(value) ||
    value.schemaVersion !== 1 ||
    value.root !== paths.root ||
    value.home !== paths.home ||
    value.runtime !== runtimeIdentity(host)
  ) {
    throw new Error('Owner environment snapshot identity does not match this workspace and runtime');
  }
  const snapshot = stringEnvironment(value.env);
  if ([...(host.privateEnvironmentKeys?.(snapshot) ?? [])].some((key) => Object.hasOwn(snapshot, key))) {
    throw new Error(
      'Owner environment snapshot predates the host private environment policy; reconnect with a new root profile',
    );
  }
  return Object.freeze(snapshot);
}

function ownerEnvironment(host: PromptobusHost, env: NodeJS.ProcessEnv, commonEnv: NodeJS.ProcessEnv) {
  const file = env[OWNER_ENV_FILE] || commonEnv[OWNER_ENV_FILE];
  if (file) return { file, env: readOwnerEnvironment(host, file, { env: { ...commonEnv, ...env } }) };
  const managed = (source: NodeJS.ProcessEnv) => {
    const role = source.PROMPTOBUS_ROLE?.trim();
    return (role && role !== 'orchestrator') || managedRecordVariables().some((name) => source[name]?.trim());
  };
  if (managed(env) || managed(commonEnv)) {
    throw new Error(
      'Managed launch requires the private root owner environment reference; reconnect through the root launcher',
    );
  }
  const created = createOwnerEnvironment(host, commonEnv);
  return { file: created, env: readOwnerEnvironment(host, created, { env: commonEnv }) };
}

export function managedServiceServers(
  harnessOrDriver: ServiceNativeHarness | LibDriver,
  credential: { busUrl: string; filesUrl: string | null },
  tokenVariable = CLIENT_TOKEN,
  context?: { credentialFile?: string; serviceHome?: string; host?: PromptobusHost },
) {
  const driver = typeof harnessOrDriver === 'string' ? driverByHarness(harnessOrDriver) : harnessOrDriver;
  const server = (url: string): LibMcpServer =>
    (driver.managedHttpServer?.({
      url,
      tokenVariable,
      ...(context?.credentialFile ? { credentialFile: context.credentialFile } : {}),
      ...(context?.serviceHome ? { serviceHome: context.serviceHome } : {}),
      ...(context?.host ? { host: context.host } : {}),
    }) as LibMcpServer | undefined) ?? {
      type: 'http',
      url,
      headers: { Authorization: `Bearer ${'${' + tokenVariable + '}'}` },
    };
  return {
    [PROMPTOBUS_SERVER]: server(credential.busUrl),
    ...(credential.filesUrl ? { reviewer_files: server(credential.filesUrl) } : {}),
  };
}

function clientEnvironment(env: NodeJS.ProcessEnv) {
  const own = { ...env };
  for (const name of [
    ...actorIdentityVariables(),
    'OPENCODE_SESSION_ID',
    'CLAUDE_CODE_HOST_SESSION_ID',
    'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_MESSAGING_TOKEN',
  ])
    delete own[name];
  for (const name of Object.keys(own))
    if (name.startsWith('PROMPTOBUS_CLIENT_') || name.startsWith('PROMPTOBUS_ROOT_')) delete own[name];
  return own;
}

interface ManagedHookContext {
  harness: ServiceNativeHarness;
  home: string;
  task: string;
  address: string;
  ref: string;
  record: string;
  launchId: string;
  deferTaskBinding: boolean;
}
const stagedLaunchFile = (directory: string, id: string) => path.join(directory, `launch-${id}.json`);

function managedCredential(host: PromptobusHost, file: string, options: ServiceCallOptions) {
  const paths = servicePaths(host, options.env),
    id = path.basename(file, '.json');
  if (!CLIENT_ID.test(id) || file !== path.join(paths.clients, `${id}.json`))
    throw new Error('Managed client credential belongs to another service');
  const value = readPrivate(file);
  if (
    !recordOf(value) ||
    value.id !== id ||
    value.runtime !== runtimeIdentity(host) ||
    !recordOf(value.lifetime) ||
    !recordOf(value.nativeBinding)
  )
    throw new Error('Managed client has no native launch binding');
  return { id, paths, value };
}

function requireLaunchRecord(
  record: unknown,
  expected: Pick<ManagedHookContext, 'home' | 'task' | 'address' | 'ref' | 'launchId'>,
): asserts record is Record<string, unknown> {
  if (
    !recordOf(record) ||
    typeof record.home !== 'string' ||
    canonicalPath(record.home) !== expected.home ||
    record.task !== expected.task ||
    record.address !== expected.address ||
    record.ref !== expected.ref ||
    record.launchId !== expected.launchId
  )
    throw new Error('Managed launch record identity changed');
}

export function readManagedServiceHookContext(
  host: PromptobusHost,
  file: string,
  options: ServiceCallOptions = {},
): ManagedHookContext {
  const { id, paths, value: grant } = managedCredential(host, file, options);
  const value = readPrivate(stagedLaunchFile(paths.directory, id));
  if (
    !recordOf(value) ||
    value.runtime !== runtimeIdentity(host) ||
    value.home !== paths.home ||
    !recordOf(grant.nativeBinding) ||
    typeof value.harness !== 'string' ||
    !Object.hasOwn(REGISTRY.drivers, value.harness) ||
    managedHttpRefusal(REGISTRY.drivers[value.harness]!) !== null ||
    value.harness !== grant.nativeBinding.kind ||
    typeof value.task !== 'string' ||
    typeof value.address !== 'string' ||
    typeof value.ref !== 'string' ||
    typeof value.launchId !== 'string' ||
    typeof value.record !== 'string' ||
    !path.isAbsolute(value.record) ||
    typeof value.deferTaskBinding !== 'boolean'
  )
    throw new Error('Managed launch has no matching staged record');
  if (!recordOf(grant.env) || grant.env.PROMPTOBUS_TASK !== value.task || grant.env.PROMPTOBUS_ROLE !== value.address) {
    throw new Error('Managed launch task and address do not match the client');
  }
  if (
    !recordOf(grant.lifetime) ||
    (grant.lifetime.kind !== 'managed' && (grant.lifetime.kind !== 'reservation' || !value.deferTaskBinding)) ||
    (grant.lifetime.kind === 'managed' &&
      (grant.lifetime.task !== value.task ||
        grant.lifetime.address !== value.address ||
        grant.lifetime.ref !== value.ref ||
        grant.lifetime.launchId !== value.launchId ||
        grant.lifetime.record !== value.record))
  ) {
    throw new Error('Managed launch lifetime does not match the staged record');
  }
  requireLaunchRecord(readPrivate(value.record), {
    home: paths.home,
    task: value.task,
    address: value.address,
    ref: value.ref,
    launchId: value.launchId,
  });
  return {
    harness: value.harness,
    home: paths.home,
    task: value.task,
    address: value.address,
    ref: value.ref,
    record: value.record,
    launchId: value.launchId,
    deferTaskBinding: value.deferTaskBinding,
  };
}

export async function revokeRefusedOpenCodeGrant(
  host: PromptobusHost,
  file: string,
  expected: Pick<ManagedHookContext, 'home' | 'task' | 'address' | 'ref' | 'launchId' | 'record'>,
  options: ServiceCallOptions,
) {
  const paths = servicePaths(host, options.env);
  const id = path.basename(file, '.json');
  if (!CLIENT_ID.test(id) || file !== path.join(paths.clients, `${id}.json`) || paths.home !== expected.home)
    throw new Error('Refused OpenCode grant belongs to another service');
  const grant = readPrivate(file);
  if (grant !== null) {
    const staged = readManagedServiceHookContext(host, file, options);
    if (
      !recordOf(grant) ||
      !recordOf(grant.nativeBinding) ||
      grant.nativeBinding.state !== 'pending' ||
      staged.harness !== 'opencode' ||
      staged.deferTaskBinding ||
      staged.home !== expected.home ||
      staged.task !== expected.task ||
      staged.address !== expected.address ||
      staged.ref !== expected.ref ||
      staged.launchId !== expected.launchId ||
      canonicalPath(staged.record) !== canonicalPath(expected.record)
    )
      throw new Error('Refused OpenCode grant does not match the retained launch');
    await revokeServiceClient(host, id, options);
    if (readPrivate(file) !== null) throw new Error('Refused OpenCode grant revocation is unconfirmed');
  }
  const stageFile = stagedLaunchFile(paths.directory, id);
  const stage = readPrivate(stageFile);
  if (stage !== null) {
    if (
      !recordOf(stage) ||
      stage.runtime !== runtimeIdentity(host) ||
      stage.harness !== 'opencode' ||
      stage.home !== expected.home ||
      stage.task !== expected.task ||
      stage.address !== expected.address ||
      stage.ref !== expected.ref ||
      stage.launchId !== expected.launchId ||
      typeof stage.record !== 'string' ||
      canonicalPath(stage.record) !== canonicalPath(expected.record)
    )
      throw new Error('Refused OpenCode staged grant belongs to another launch');
    rmSync(stageFile, { force: true });
  }
}

/** Read only the exact staged launch capability; this helper never starts the service. */
export function managedServiceHeaders(host: PromptobusHost, file: string, options: ServiceCallOptions = {}) {
  const { value } = managedCredential(host, file, options);
  const context = readManagedServiceHookContext(host, file, options);
  const driver = REGISTRY.drivers[context.harness];
  if (!driver?.options.managedHeadersHelper || typeof value.token !== 'string' || !value.token) {
    throw new Error('Managed headers require a staged Claude client');
  }
  return { Authorization: `Bearer ${value.token}` };
}

export async function realizeManagedServiceClient(
  host: PromptobusHost,
  file: string,
  nativeId: string,
  options: ServiceCallOptions = {},
) {
  const { id, value } = managedCredential(host, file, options);
  const context = readManagedServiceHookContext(host, file, options);
  if (recordOf(value.lifetime) && value.lifetime.kind === 'reservation') {
    if (!context.deferTaskBinding) throw new Error('Managed lifetime has not been published');
    await bindServiceClient(
      host,
      id,
      {
        kind: 'managed',
        task: context.task,
        address: context.address,
        ref: context.ref,
        launchId: context.launchId,
        record: context.record,
      },
      options,
    );
  }
  await realizeServiceClient(host, id, nativeId, options);
  const { value: realized } = managedCredential(host, file, options);
  const binding = nativeBindingOf(realized.nativeBinding);
  if (
    binding?.kind !== context.harness ||
    nativeBindingId(binding) !== nativeId ||
    !recordOf(realized.lifetime) ||
    realized.lifetime.launchId !== context.launchId ||
    realized.lifetime.record !== context.record
  )
    throw new Error('Managed native binding changed during realization');
}

export function requireManagedClaudeMcp(host: PromptobusHost, file: string, options: ServiceCallOptions = {}) {
  const { paths, value } = managedCredential(host, file, options);
  const context = readManagedServiceHookContext(host, file, options);
  if (context.harness !== 'claude' || !recordOf(value.nativeBinding) || value.nativeBinding.state !== 'bound') {
    throw new Error('Claude execution requires its admitted native MCP client');
  }
  const missing = missingEndpoint(paths, value);
  if (missing) throw new Error(`Claude native MCP setup has no initialized ${missing} connection for this launch`);
}

function missingEndpoint(paths: ReturnType<typeof servicePaths>, client: Record<string, unknown>) {
  const connections = readdirSync(paths.sessions)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readMcpConnection(paths, name.slice(0, -5)));
  return ['bus', ...(client.files ? ['reviewer_files'] : [])].find(
    (endpoint) =>
      !connections.some(
        (connection) => connection?.initialized && connection.client === client.id && connection.endpoint === endpoint,
      ),
  );
}

export async function registerManagedServiceLaunch(host: PromptobusHost, input: ManagedServiceLaunchInput) {
  return setupManagedServiceLaunch(host, input, false);
}

export async function finalizeManagedServiceLaunch(host: PromptobusHost, input: ManagedServiceLaunchInput) {
  return setupManagedServiceLaunch(host, input, !input.deferFinalAdmission);
}

async function setupManagedServiceLaunch(
  host: PromptobusHost,
  input: ManagedServiceLaunchInput,
  finalAdmission: boolean,
) {
  const { launch, driver, home, task, address, ref, cwd, env, commonEnv, files, deferTaskBinding = false } = input;
  if (launch.service) throw new Error('Managed HTTP launch was already finalized');
  requireManagedHttp(driver);
  if (!Object.hasOwn(REGISTRY.drivers, driver.id))
    throw new Error(`Managed HTTP harness "${driver.id}" is not registered`);
  if (driver.options.managedBindingMode === 'hook') {
    if (!driver.options.managedStartHook) throw new Error('Managed hook start requires managedStartHook');
    if (typeof driver.bindManagedStart !== 'function') throw new Error('Managed hook start requires bindManagedStart');
    if (typeof driver.proveManagedHookStart !== 'function')
      throw new Error('Managed hook start requires proveManagedHookStart');
  }
  if (canonicalPath(home) !== canonicalPath(host.promptobusHome()))
    throw new Error('Managed HTTP launch belongs to another store');
  const owner = ownerEnvironment(host, env, commonEnv),
    actorEnv = clientEnvironment({ ...env, ...launch.env });
  for (const key of host.privateEnvironmentKeys?.(actorEnv) ?? []) delete actorEnv[key];
  actorEnv.PROMPTOBUS_HOME = canonicalPath(home);
  actorEnv.PROMPTOBUS_TASK = task;
  actorEnv.PROMPTOBUS_ROLE = address;
  const options: ServiceCallOptions = {
    cwd,
    env: { ...owner.env, PROMPTOBUS_SERVICE_HOME: servicePaths(host, env).base },
    pollEnv: owner.env,
  };
  const paths = servicePaths(host, options.env);
  const launchId = launch.launchId ?? randomUUID();
  const scopes: {
    server: string;
    task: string;
    address: string;
    record: string | null;
    files?: ManagedServiceLaunchInput['files'];
    deferTaskBinding: boolean;
  }[] = [
    { server: PROMPTOBUS_SERVER, task, address, record: null, files: files ?? launch.serviceFiles, deferTaskBinding },
    ...(launch.serviceScopes ?? []).map((scope) => ({ ...scope, files: undefined, deferTaskBinding: true })),
  ];
  if (new Set(scopes.map((scope) => scope.server)).size !== scopes.length)
    throw new Error('Managed launch server scopes overlap');
  const registrations: {
    scope: (typeof scopes)[number];
    credential: Awaited<ReturnType<typeof registerServiceClient>>;
    tokenVariable: string;
  }[] = [];
  let revocation: Promise<void> | null = null;
  const revoke = () =>
    (revocation ??= (async () => {
      const failures: { clientId: string; credentialFile: string; error: unknown }[] = [];
      for (const { credential } of registrations) {
        try {
          await revokeServiceClient(host, credential.clientId, options);
          if (readPrivate(credential.credentialFile) !== null)
            throw new Error('Managed grant revocation is unconfirmed');
          rmSync(stagedLaunchFile(paths.directory, credential.clientId), { force: true });
        } catch (error) {
          failures.push({ clientId: credential.clientId, credentialFile: credential.credentialFile, error });
        }
      }
      if (failures.length) {
        const details = failures
          .map(
            (failure) =>
              `${failure.clientId} (${failure.credentialFile}): ` +
              `${failure.error instanceof Error ? failure.error.message : String(failure.error)}`,
          )
          .join('; ');
        throw new AggregateError(
          failures.map((failure) => failure.error),
          `Managed grant cleanup failed: ${details}. ` +
            'Failed owned grant references remain unresolved; inspect them before retrying',
        );
      }
    })());
  try {
    for (const scope of scopes) {
      const credential = await registerServiceClient(
        host,
        {
          cwd,
          env: { ...actorEnv, PROMPTOBUS_TASK: scope.task, PROMPTOBUS_ROLE: scope.address },
          pollEnv: owner.env,
          nativeBinding: { kind: driver.id, state: 'pending' },
          ...(scope.files ? { files: scope.files } : {}),
        },
        options,
      );
      registrations.push({
        scope,
        credential,
        tokenVariable:
          registrations.length === 0
            ? CLIENT_TOKEN
            : `${CLIENT_TOKEN}_${credential.clientId.replaceAll('-', '').toUpperCase()}`,
      });
    }
    const first = registrations[0]!;
    let stagedRecord: string | null = null;
    const service: ManagedServiceLaunch = {
      launchId,
      clientId: first.credential.clientId,
      credentialFile: first.credential.credentialFile,
      async beforeStart(record) {
        if (stagedRecord && stagedRecord !== record) throw new Error('Managed launch already owns another record');
        await ensureStrictFinalLaunchReady(strictLaunchOfPlan(launch) ?? input.strictLaunch, { driver, checkout: cwd });
        for (const { scope, credential } of registrations) {
          const ownedFile = scope.record ?? record;
          const stage = () => {
            const version = recordVersion(ownedFile),
              owned = readPrivate(ownedFile);
            requireLaunchRecord(owned, { home: paths.home, task: scope.task, address: scope.address, ref, launchId });
            const provenance = driver.stageManagedLaunchProvenance?.({
              ownerEnv: owner.env,
              actorEnv,
            }) ?? {
              state: 'unknown' as const,
              nativeStore: null,
              source: 'unknown',
              reason: 'actual native identity store is not established by the trusted launch snapshot',
            };
            if (!sameRecordVersion(version)) throw new Error('Managed launch record changed before provenance staging');
            writeJsonAtomic(
              ownedFile,
              {
                ...owned,
                nativeLaunchProvenance: {
                  harness: driver.id,
                  ownerEnvironment: owner.file,
                  ...provenance,
                },
              },
              { mode: 0o600 },
            );
          };
          if (taskExists(home, scope.task)) withTaskLock(home, scope.task, stage);
          else stage();
          writePrivate(stagedLaunchFile(paths.directory, credential.clientId), {
            runtime: runtimeIdentity(host),
            harness: driver.id,
            home: paths.home,
            task: scope.task,
            address: scope.address,
            ref,
            launchId,
            record: ownedFile,
            deferTaskBinding: scope.deferTaskBinding,
          });
          if (!scope.deferTaskBinding)
            await bindServiceClient(
              host,
              credential.clientId,
              { kind: 'managed', task: scope.task, address: scope.address, ref, launchId, record: ownedFile },
              options,
            );
          readManagedServiceHookContext(host, credential.credentialFile, options);
        }
        stagedRecord = record;
      },
      async realize(nativeId) {
        for (const { credential } of registrations)
          await realizeManagedServiceClient(host, credential.credentialFile, nativeId, options);
      },
      mcpReady(nativeId) {
        return registrations.every(({ credential }) => {
          const { value } = managedCredential(host, credential.credentialFile, options);
          const binding = nativeBindingOf(value.nativeBinding);
          return binding?.kind === driver.id && nativeBindingId(binding) === nativeId && !missingEndpoint(paths, value);
        });
      },
      revoke,
    };
    const servers: Record<string, LibMcpServer> = {};
    const ownEnv: NodeJS.ProcessEnv = {
      ...actorEnv,
      [OWNER_ENV_FILE]: owner.file,
      PROMPTOBUS_SERVICE_HOME: paths.base,
      [CLIENT_FILE]: first.credential.credentialFile,
    };
    for (const { scope, credential, tokenVariable } of registrations) {
      const prepared = managedServiceServers(driver, credential, tokenVariable, {
        credentialFile: credential.credentialFile,
        serviceHome: paths.base,
        host,
      });
      servers[scope.server] = prepared[PROMPTOBUS_SERVER]!;
      if (prepared.reviewer_files) servers.reviewer_files = prepared.reviewer_files;
      ownEnv[tokenVariable] = credential.token;
    }
    launch.service = service;
    launch.env = ownEnv;
    attachStrictLaunchToPlan(launch, input.strictLaunch);
    replaceManagedMcpServers(driver, launch, servers);
    if (finalAdmission) {
      await authorizeFinalStrictLaunch(input.strictLaunch, { driver, checkout: cwd });
    }
    return { service, env: ownEnv };
  } catch (error) {
    return revokeFailedManagedLaunch(launch, error, undefined, revoke);
  }
}

export { revokeFailedManagedLaunch };
