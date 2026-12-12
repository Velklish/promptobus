import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { processState, readPrivate, writePrivate, requireProcess } from '../../lib/service-state.js';

async function finish(owner) {
  if (processState(owner) === 'dead') return;
  if (processState(owner) !== 'alive') throw Error('Pilot process owner changed');
  process.kill(owner.pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (processState(owner) !== 'dead' && Date.now() < deadline) await wait(25);
  if (processState(owner) !== 'dead') throw Error('Pilot process exit not confirmed');
}

async function rpc(client, method, params, session, id = randomUUID()) {
  const res = await fetch(client.url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + client.token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  return { id, status: res.status, session: res.headers.get('mcp-session-id'), text };
}

function drivers({ ids, reserve, omit, activation = 'pull', wake, managedHttp = true }) {
  const root = import.meta.dirname;
  const missing = readPrivate(path.join(root, 'missing'));
  const trace = (event) =>
    appendFileSync(path.join(root, 'trace'), JSON.stringify({ pid: process.pid, ...event }) + '\n');
  const service = process.argv[2] === 'service' && process.argv[3] === 'run';
  trace({ event: 'registry', service, owner: service ? requireProcess() : undefined, ids: service && omit ? [] : ids });
  if (service && omit) return {};
  const record = (ref) => path.join(root, encodeURIComponent(ref) + '.session');
  return Object.fromEntries(
    ids.map((id) => [
      id,
      {
        id,
        capabilities: {
          spawn: true,
          attach: false,
          activation,
          inspect: true,
          stop: true,
          workerLift: true,
          reviewerLift: true,
          managedHttp,
          launchReservation: reserve,
          denyTools: missing !== 'denyTools',
          mcpDenyTools: missing !== 'mcpDenyTools',
          systemPrompt: true,
        },
        options: {
          tool: 'node',
          readsVersion: false,
          effortLevels: [],
          permissionModes: ['read-only', 'workspace-write'],
          defaultPermissionMode: 'workspace-write',
          defaultModel: 'pilot',
          denyTools: ['Edit', 'Write'],
          identityVar: id + '_SESSION_ID',
          mcpIdentity: { recordVar: id + '_RECORD', idField: 'sessionId' },
          managedBindingMode: 'api',
          envDrop: [],
          launchDirs: [],
          selectedContext: true,
        },
        phrases: {
          sessions: 'pilot sessions',
          tool: (server, name) => server + ':' + name,
          stop: (id) => 'stop ' + id,
          promptRules: '',
          mcpBoundary: 'read only',
          reviewerCommands: {},
        },
        sessionEnv: (env, extra) => ({ ...env, ...extra }),
        optionRefusal: () => null,
        shadowedUserServers: () => [],
        saidLiftoff: () => {},
        mcpDenyTools:
          missing === 'method' ? undefined : (tools) => tools.map(({ server, tool }) => server + ':' + tool),
        prepare({ ref, denyTools, role, cwd }) {
          trace({ event: 'prepare', id, role });
          return {
            serviceFiles: role === 'reviewer' ? { roots: [cwd] } : undefined,
            argv: [],
            settings: {},
            files: role === 'worker' ? [{ path: path.join(cwd, id + '.ini'), text: id, secret: false }] : [],
            denyTools,
            prelaunchBinding: { sessionRecord: record(ref) },
          };
        },
        refuseForeignProjectLayer(_lookup, written, tool, _guard, _projectGuard, files) {
          trace({ event: 'layer', lift: !!tool, paths: files?.map?.((file) => path.relative(written, file.path)) });
        },
        replaceMcpServers(launch, servers) {
          launch.servers = servers;
        },
        registerWake: wake
          ? (_home, _task, address, _env, session, phase = 'spawn') => {
              trace({ event: 'wake', id, address, session, phase });
              if (wake === 'throw') throw Error('Pilot wake failed');
              return false;
            }
          : undefined,
        verifyManagedToolCall(nativeId, params) {
          trace({ event: 'call', id, nativeId, tool: params.name });
          return nativeId === params._meta?.sessionId ? null : 'Pilot session mismatch';
        },
        verifyManagedNativeAdmission({ record, nativeId, nativeStore, process: owner }) {
          if (
            nativeStore !== root ||
            !isDeepStrictEqual(record.nativeAdmission, { harness: id, nativeId, nativeStore, process: owner }) ||
            !isDeepStrictEqual(record.nativeAdmissionEvidence, {
              harness: id,
              method: 'session/create',
              nativeId,
              nativeStore,
              process: owner,
            })
          )
            throw Error('Pilot native identity mismatch');
        },
        isFreshManagedNativeAdmission: ({ record }) =>
          record.nativeAdmissionEvidence?.harness === id && record.nativeAdmissionEvidence.method === 'session/create',
        async stop(ref) {
          if (!existsSync(path.join(root, 'confirm')))
            return { ok: true, attempted: true, stopped: false, note: 'pending' };
          const current = readPrivate(record(ref));
          await finish(current.nativeAdmission.process);
          const { retainNativeStop } = await import('../../lib/native-lifecycle.js');
          const proof = { ...current, threadId: current.sessionId };
          const receipt = path.join(root, current.launchId + '.proof');
          writePrivate(receipt, proof);
          retainNativeStop(proof, receipt);
          return { ok: true, attempted: true, stopped: true, note: 'confirmed' };
        },
        inspect(ref) {
          const current = readPrivate(record(ref));
          return {
            state: current?.nativeAdmission ? processState(current.nativeAdmission.process) : 'dead',
            busy: false,
            stall: null,
            id: current?.sessionId ?? null,
          };
        },
        async spawn({ service, servers, env, denyTools, driverReservation }, { ref, home, task, address, persist }) {
          trace({ event: 'spawn', id, ref, address, denyTools });
          const file = record(ref),
            launchId = service.launchId;
          const { bindBeforeLaunch } = await import('../../lib/driver-common.js');
          bindBeforeLaunch(
            home,
            task,
            address,
            { sessionRecord: file },
            reserve ? { harness: id, sessionRef: ref, metadata: { nativeLaunchId: launchId } } : driverReservation,
          );
          writePrivate(file, { home, task, address, ref, launchId, sessionId: null });
          await service.beforeStart(file);
          const client = { url: servers.promptobus.url, token: env.PROMPTOBUS_CLIENT_TOKEN };
          const init = await rpc(client, 'initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'pilot', version: '1' },
          });
          await rpc(client, 'notifications/initialized', {}, init.session, null);
          const pending = await rpc(client, 'tools/call', { name: 'promptobus_task', arguments: {} }, init.session);
          const sessionId = randomUUID();
          const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},120000)'], {
            stdio: 'ignore',
            detached: true,
            env: {},
          });
          child.unref();
          let owner;
          try {
            owner = requireProcess(child.pid);
            trace({ event: 'holder', owner });
          } catch (error) {
            child.kill();
            throw error;
          }
          const nativeAdmission = { harness: id, nativeStore: root, nativeId: sessionId, process: owner };
          writePrivate(file, {
            ...readPrivate(file),
            sessionId,
            nativeAdmission,
            nativeAdmissionEvidence: { ...nativeAdmission, method: 'session/create' },
          });
          persist(ref, 'alive', sessionId);
          await service.realize(sessionId);
          trace({
            event: 'bound',
            launchId,
            id,
            sessionId,
            address,
            session: init.session,
            url: client.url,
            files: servers.reviewer_files?.url,
            credential: service.credentialFile,
            pending: pending.status,
            pendingError: pending.text,
            init: init.status,
          });
          return { output: '', session: ref, seen: { id: sessionId } };
        },
      },
    ]),
  );
}

export const pilot = { drivers, rpc, finish };
