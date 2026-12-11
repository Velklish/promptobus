import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDriver,
  assertTraceCause,
  assertManagedWorker,
  assertSessionBinding,
  assertProvenance,
} from './driver-contract.mjs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { processProbe } from './process-probe.mjs';
import Ajv from 'ajv';
import { listenTestSocket, makeSandbox, ownedServiceFixture, writeHostConfig } from './sandbox.mjs';
import { buildWorkspace, cli, store } from './scenario.mjs';
import {
  APPROVAL_VAR,
  CODEX_HOME_VAR,
  CURRENT_TIME_VAR,
  ELICIT_HANG_VAR,
  ELICIT_OVERLAP_VAR,
  ELICIT_TOOL_LATE,
  ELICIT_TOOL_VAR,
  ELICIT_VAR,
  FAIL_TURN_VAR,
  FIRST_DELAY_VAR,
  HANG_AFTER_START_VAR,
  HANG_FIRST_VAR,
  INIT_CAPTURE_VAR,
  LIMIT_VAR,
  ORPHAN_VAR,
  PROBE_VAR,
  diagnoseTrace,
  installHarness,
  parseHomeToml,
  pidAlive,
  planParticipant,
  readTrace,
  traceFile,
} from './harness-codex.mjs';
import { waitFor, readCompleteJson } from './harness.mjs';
import { capture } from './console.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = makeSandbox('promptobus-codex-');
const { home: HARNESS, stateHome, restore } = await installHarness({ binDir: path.join(SB, 'bin') });

await test('codex trace reports the scenario error before a later verdict', () =>
  assertTraceCause(
    HARNESS,
    { traceFile, diagnoseTrace },
    { kind: 'action-failed', action: { tool: 'legacy_send' }, error: 'not supported' },
  ));

// A thread file is written by the stand's holder, a separate process, so reading it once races
// the writer: under load the reader wins and the check reports the product wrong (PB-184).
// Nine reads: 135 s if every one expires, under the 240 s watchdog and the 300 s runner
// deadline. Arithmetic, not a measurement — a slower stand needs the budget re-checked.
const THREAD_WAIT_MS = 15000;
async function awaitThread(id, { timeoutMs = THREAD_WAIT_MS } = {}) {
  const file = path.join(HARNESS, 'threads', `${id ?? ''}.json`);
  const got = await waitFor(() => readCompleteJson(file), { timeoutMs });
  return (
    got ?? {
      __timedOut: `TIMEOUT after ${timeoutMs} ms waiting for ${file} — the stand had not written the thread; this says nothing about the product`,
    }
  );
}

const {
  codexDriver,
  PHRASES,
  PROVEN_CODEX_VERSION,
  MIN_CODEX_VERSION,
  DEFAULT_MODEL,
  REVIEWER_DENY,
  codexToolSegment,
  codexHomeConfig,
  makeParticipantHome,
  participantHomesRoot,
  projectHooksDir,
  removeParticipantHome,
  writeRedirectedHooks,
  hooksDocument,
  reviewSandbox,
  skillsNoteOf,
  sweepParticipantHomes,
  trustPath,
  workspaceSkillsDir,
} = await import(path.join(here, '..', 'lib', 'driver-codex.js'));
const {
  readSession,
  writeSession,
  dropSession,
  approvalReply,
  decideApproval,
  readyMs,
  preambleMs,
  TURN_STARTED_TIMEOUT_MS,
  holderLogFile,
  socketPath,
  startHolder,
  waitReady,
  reapHolder,
  codexMcpServers,
  codexMcpName,
  codexMcpPrefix,
  sessionsDir,
  sessionFile,
  SESSION_ENV_VAR,
  PARTICIPANT_ARGV,
} = await import(path.join(here, '..', 'lib', 'codex-session.js'));
const { bindHarnessHomes } = await import(path.join(here, '..', 'lib', 'harness-home.js'));
const {
  status: printStatus,
  stallStands,
  justSpawned,
  SPAWN_GRACE_SEC,
} = await import(path.join(here, '..', 'lib', 'status.js'));

const { liftHarness, skillsNote, toolName, writeLaunchFiles } = await import(path.join(here, '..', 'lib', 'spawn.js'));
const { approverLayer } = await import(path.join(here, '..', 'lib', 'approver.js'));
const { createStandaloneHost } = await import(path.join(here, '..', 'dist', 'host-index.js'));
const { guardHookCommand } = await import(path.join(here, '..', 'dist', 'hooks.js'));

// The override key prefix is the CONSUMER's name, so it comes from a host and not from
// a constant. `HOST` stands in for the workspace everywhere below; `OTHER` is a second
// consumer in the same process, which is what the prefix has to keep separate.
const HOST = createStandaloneHost({ cwd: SB, commandName: 'promptobus' });
const OTHER = createStandaloneHost({ cwd: SB, commandName: 'otherbus' });
const PREFIX = codexMcpPrefix(HOST);

const TASK = 'codexbus-t20260903-000000';
const WORKER = 'worker:cdx';
const SECOND_WORKER = 'worker:cdx-second';
const REVIEWER = 'reviewer:cdx';
const ORCH_SESSION = `orch-codex-${process.pid}`;

// The owner's Codex home: read-only to the mechanism, and the only place `auth.json`
// is copied from. The content is a stand-in — nothing reads it, the MODE is what a
// check asks about. The config gets one personal server, so a check can say the
// participant did not get it.
const callerCodexHome = path.join(SB, 'caller-codex-home');
mkdirSync(callerCodexHome, { recursive: true });
writeFileSync(path.join(callerCodexHome, 'auth.json'), '{"stub":"credentials"}\n', { mode: 0o600 });
writeFileSync(
  path.join(callerCodexHome, 'config.toml'),
  '[mcp_servers.owner_personal]\nurl = "http://owner.invalid/mcp"\n',
);
const ownerConfigBefore = readFileSync(path.join(callerCodexHome, 'config.toml'), 'utf8');
const participantHome = codexDriver.participantCodexHome({ task: TASK, address: WORKER });
// Participant homes live in `$TMPDIR` and go away with their session — `stop` removes
// them. A participant this file lifts and never stops, or one whose lift was refused
// on purpose, would leave its home behind; the sweep is by this task's own name prefix,
// which every home of this file carries and no neighbour's does.
const homePrefix = `${TASK.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-`;
process.on('exit', () => {
  let names = [];
  try {
    names = readdirSync(participantHomesRoot());
  } catch {
    names = [];
  }
  for (const name of names.filter((n) => n.startsWith(homePrefix))) {
    rmSync(path.join(participantHomesRoot(), name), { recursive: true, force: true });
  }
});

await test('long registry homes scope fallback socket paths by registry home', () => {
  const collisionRef = 'same-ref-in-two-registries';
  const collisionEnvA = {
    PROMPTOBUS_CODEX_HOME: path.join(SB, `state-${'a'.repeat(120)}`),
  };
  const collisionEnvB = {
    PROMPTOBUS_CODEX_HOME: path.join(SB, `state-${'b'.repeat(120)}`),
  };
  const collisionSocketA = socketPath(collisionRef, collisionEnvA);
  const collisionSocketB = socketPath(collisionRef, collisionEnvB);
  const context = JSON.stringify({ collisionSocketA, collisionSocketB });
  assert.notEqual(collisionSocketA, collisionSocketB, context);
  assert.ok(collisionSocketA.startsWith(path.join('/tmp', 'pb-cdx-')), context);
  assert.ok(collisionSocketB.startsWith(path.join('/tmp', 'pb-cdx-')), context);
});

function thrown(fn) {
  try {
    fn();
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: e.message };
  }
}

await test('codex resolves its own registration and recorded identity', () => assertDriver('codex', codexDriver));

await test('an approver without a session names the relift command', () => {
  const approverRoute = codexDriver.stallRoute(
    {
      kind: 'gone',
      address: 'approver:cdx',
      doneCommand: 'promptobus done',
    },
    null,
  );
  assert.match(String(approverRoute), /lift the approver again/, approverRoute);
  assert.doesNotMatch(String(approverRoute), /lift the worker/, approverRoute);
});

await test('default readyMs = preamble + turn/started, independent of the full-turn override', () =>
  assert.equal(
    readyMs({ PROMPTOBUS_CODEX_TURN_MS: '999999' }),
    preambleMs({ PROMPTOBUS_CODEX_TURN_MS: '999999' }) + TURN_STARTED_TIMEOUT_MS,
    String(readyMs({})),
  ));

const patchRec = { cwd: '/tmp/wt', addDirs: [], role: 'worker' };
const policyRec = { ...patchRec, sandbox: 'workspace-write', approvalPolicy: 'on-failure' };
const codexFixtureDir = path.join(here, 'fixtures', 'codex-app-server', PROVEN_CODEX_VERSION);
const codexFixtureAjv = new Ajv({
  strict: false,
  allErrors: true,
  formats: { int64: true, uint64: true, uint32: true, uint: true, double: true },
});
const codexServerRequest = codexFixtureAjv.compile(
  JSON.parse(readFileSync(path.join(codexFixtureDir, 'ServerRequest.json'), 'utf8')),
);
await test('the Codex MCP capture accepts disabled_tools without a model turn', () => {
  const mcpDenyCapture = JSON.parse(
    readFileSync(
      path.join(here, 'fixtures', 'codex-app-server', '0.156.1', 'McpServerStatusList-0.156.1-2026-09-25.json'),
      'utf8',
    ),
  );
  const mcpCaptureMessages = mcpDenyCapture.exchange.map(({ message }) => message);
  const mcpThreadStart = mcpCaptureMessages.find((message) => message.method === 'thread/start');
  const mcpStatusRequest = mcpCaptureMessages.find((message) => message.method === 'mcpServerStatus/list');
  const mcpStatusReply = mcpDenyCapture.exchange.find(
    ({ direction, message }) => direction === 'reply' && message.id === mcpStatusRequest?.id,
  )?.message;
  const context = JSON.stringify(mcpDenyCapture.observed);
  assert.equal(mcpDenyCapture.turnStarted, false, context);
  assert.equal(
    mcpThreadStart?.params?.config?.mcp_servers?.['promptobus-probe']?.disabled_tools?.join(','),
    'write_tool',
    context,
  );
  assert.equal(mcpDenyCapture.observed?.threadStartAccepted, true, context);
  assert.equal(mcpDenyCapture.observed?.serverStartupStatus, 'ready', context);
  assert.equal(mcpStatusRequest?.id, 3, context);
  assert.ok(!mcpCaptureMessages.some((message) => message.method === 'turn/start'), context);
  assert.equal(mcpStatusReply?.result?.data?.['promptobus-probe']?.tools?.join(','), 'read_tool', context);
});
// the enforcement capture. The two branches differ only in `disabled_tools`,
// so the check is that they differ in exactly one tool and in the right direction —
// and that the MCP server itself was told to hand over both, which is what makes the
// filtering app-server's rather than the server's.
const enforcement = JSON.parse(
  readFileSync(
    path.join(here, 'fixtures', 'codex-app-server', '0.156.1', 'DisabledToolsEnforcement-0.156.1-2026-09-25.json'),
    'utf8',
  ),
);
await test('a disabled tool is absent from the thread inventory and present without the key', () => {
  const context = JSON.stringify(enforcement.decisive);
  assert.equal(enforcement.decisive.turnStarted, false, context);
  assert.equal(enforcement.decisive.withDisabledTools.threadInventory.join(','), 'read_tool', context);
  assert.equal(enforcement.decisive.withoutDisabledTools.threadInventory.join(','), 'read_tool,write_tool', context);
  assert.equal(enforcement.decisive.withDisabledTools.serverAnsweredWith.join(','), 'read_tool,write_tool', context);
  assert.equal(enforcement.decisive.withDisabledTools.serverAskedForItsTools, true, context);
  assert.equal(enforcement.observed.enforcementObserved, true, context);
});

await test('the capture names its ceiling and does not lean on the turns that answered nothing', () => {
  const context = JSON.stringify({
    observed: enforcement.observed,
    turns: enforcement.paidTurns.map((t) => t.captured),
  });
  assert.equal(enforcement.observed.modelRequestPayloadObserved, false, context);
  assert.equal(enforcement.observed.turnAnswerUsable, false, context);
  assert.equal(enforcement.paidTurns.length, 0, context);
  assert.equal(enforcement.form.threadStartCarriedMcpServers, false, context);
  assert.equal(enforcement.form.mcpEntriesFrom, 'CODEX_HOME/config.toml', context);
});

await test('the reviewer prompt phrase says the measured thing and no more', () => {
  assert.match(String(PHRASES.mcpBoundary), /absent from the thread's tool inventory, measured/, PHRASES.mcpBoundary);
  assert.match(String(PHRASES.mcpBoundary), /isolated Codex home/, PHRASES.mcpBoundary);
  assert.doesNotMatch(String(PHRASES.mcpBoundary), /personal MCP set/, PHRASES.mcpBoundary);
  assert.doesNotMatch(String(PHRASES.mcpBoundary), /was not observed/, PHRASES.mcpBoundary);
  assert.match(String(PHRASES.mcpBoundary), /forbidden by this prompt as well/, PHRASES.mcpBoundary);
});

const approvalResponseNames = new Map([
  ['applyPatchApproval', 'ApplyPatchApproval'],
  ['item/commandExecution/requestApproval', 'CommandExecutionRequestApproval'],
  ['execCommandApproval', 'ExecCommandApproval'],
  ['item/fileChange/requestApproval', 'FileChangeRequestApproval'],
  ['item/permissions/requestApproval', 'PermissionsRequestApproval'],
]);
const codexApprovalResponses = new Map(
  [...approvalResponseNames].map(([method, name]) => [
    method,
    codexFixtureAjv.compile(JSON.parse(readFileSync(path.join(codexFixtureDir, `${name}Response.json`), 'utf8'))),
  ]),
);

await test('every measured approval reply row validates against its response schema', () => {
  const approvalReplyChecks = [...approvalResponseNames].map(([method]) => {
    const validate = codexApprovalResponses.get(method);
    const checkReply = (allow) => {
      const reply = approvalReply(method, allow);
      const valid = validate(reply);
      return { valid, ...(valid ? {} : { errors: validate.errors }), reply };
    };
    return { method, ok: checkReply(true), no: checkReply(false) };
  });
  for (const { method, ok, no } of approvalReplyChecks) {
    assert.equal(ok.valid, true, method + ' allow ' + JSON.stringify(ok.errors));
    assert.equal(no.valid, true, method + ' deny ' + JSON.stringify(no.errors));
  }
});

// the list is READ from the measured `ServerRequest`, not retyped. The three
// requests that have no approval row are a property of the protocol, and a re-capture
// that adds a fourth must fail here rather than have it answered by a fallback nobody
// decided on.
await test('exactly three measured server requests have no approval row, and each is answered -32601', () => {
  const serverRequestMethods = JSON.parse(
    readFileSync(path.join(codexFixtureDir, 'ServerRequest.json'), 'utf8'),
  ).oneOf.flatMap((arm) => arm.properties?.method?.enum ?? []);
  const unhandledApprovalMethods = serverRequestMethods.filter((method) => approvalReply(method, false).__error).sort();
  const unhandledApprovalReplies = unhandledApprovalMethods.map((method) => ({
    method,
    reply: approvalReply(method, false),
    decision: decideApproval(method, {}, patchRec),
  }));
  const context = JSON.stringify(unhandledApprovalReplies);
  assert.equal(
    unhandledApprovalMethods.join(','),
    'account/chatgptAuthTokens/refresh,attestation/generate,item/tool/call',
    context,
  );
  for (const { method, reply, decision } of unhandledApprovalReplies) {
    assert.equal(reply.__error?.code, -32601, method);
    assert.equal(reply.__error.message, `no handler for server request ${method}`);
    assert.equal(decision.allow, false, method);
    assert.equal(decision.unknown, true, method);
  }
});

const measuredPatchRequest = {
  jsonrpc: '2.0',
  id: 'server-1',
  method: 'applyPatchApproval',
  params: {
    callId: 'call-1',
    conversationId: 'thread-1',
    fileChanges: { '/tmp/wt/note.md': { type: 'add', content: '' } },
    grantRoot: null,
    reason: null,
  },
};
await test('measured applyPatchApproval request and reply validate against the fixture', () => {
  const response = codexApprovalResponses.get('applyPatchApproval');
  assert.ok(codexServerRequest(measuredPatchRequest), JSON.stringify(codexServerRequest.errors));
  assert.ok(response(approvalReply('applyPatchApproval', true)), JSON.stringify(response.errors));
});

const measuredFileChangeRequest = {
  jsonrpc: '2.0',
  id: 'server-2',
  method: 'item/fileChange/requestApproval',
  params: {
    itemId: 'item-1',
    startedAtMs: 1,
    threadId: 'thread-1',
    turnId: 'turn-1',
    grantRoot: null,
    reason: null,
  },
};
await test('grantRoot escalation is denied for workers and reviewers', () => {
  for (const { method, params } of [measuredPatchRequest, measuredFileChangeRequest]) {
    for (const role of ['worker', 'reviewer']) {
      const approval = decideApproval(method, { ...params, grantRoot: '/tmp/outside' }, { ...patchRec, role });
      assert.equal(approval.allow, false, `${method} ${role}: ${approval.why}`);
      assert.match(approval.why, /grantRoot/, `${method} ${role}`);
    }
  }
});
await test('measured fileChange approval without paths is denied because the request has no path', () => {
  const fileChangeApproval = decideApproval(
    measuredFileChangeRequest.method,
    measuredFileChangeRequest.params,
    patchRec,
  );
  const response = codexApprovalResponses.get('item/fileChange/requestApproval');
  assert.ok(codexServerRequest(measuredFileChangeRequest), JSON.stringify(codexServerRequest.errors));
  assert.equal(fileChangeApproval.allow, false);
  assert.match(fileChangeApproval.why, /no path/i);
  assert.ok(
    response(approvalReply('item/fileChange/requestApproval', fileChangeApproval.allow)),
    JSON.stringify(response.errors),
  );
});

const permissionsResponse = codexApprovalResponses.get('item/permissions/requestApproval');
const permissionCases = [
  {
    name: 'outside cwd',
    permissions: {
      fileSystem: {
        entries: [{ access: 'write', path: { type: 'path', path: '/tmp/outside' } }],
        read: [],
        write: [],
      },
      network: { enabled: false },
    },
    names: ['/tmp/outside', 'network.enabled=false'],
  },
  {
    name: 'inside cwd',
    permissions: {
      fileSystem: {
        entries: [{ access: 'write', path: { type: 'path', path: '/tmp/wt/inside' } }],
        read: [],
        write: [],
      },
      network: { enabled: false },
    },
    names: ['/tmp/wt/inside', 'network.enabled=false'],
  },
  {
    name: 'network',
    permissions: {
      fileSystem: {
        entries: [{ access: 'write', path: { type: 'path', path: '/tmp/wt/network-request.md' } }],
        read: [],
        write: [],
      },
      network: { enabled: true },
    },
    names: ['/tmp/wt/network-request.md', 'network.enabled=true'],
  },
  {
    name: 'named danger value',
    record: { ...patchRec, role: 'reviewer' },
    permissions: 'danger-full-access',
    names: ['danger-full-access'],
    measured: false,
  },
];
for (const { name, record = patchRec, permissions, names, measured = true } of permissionCases) {
  const request = {
    jsonrpc: '2.0',
    id: `permissions-${name}`,
    method: 'item/permissions/requestApproval',
    params: {
      cwd: '/tmp/wt',
      itemId: `item-${name}`,
      permissions,
      reason: null,
      startedAtMs: 1,
      threadId: 'thread-1',
      turnId: 'turn-1',
    },
  };
  await test(`${record.role} permissions request ${name} — deny`, () => {
    const decision = decideApproval(request.method, request.params, record);
    const reply = approvalReply(request.method, decision.allow);
    const context = `${JSON.stringify({ decision, reply })}`;
    if (measured) assert.ok(codexServerRequest(request), JSON.stringify(codexServerRequest.errors));
    assert.equal(decision.allow, false, context);
    assert.ok(
      names.every((value) => decision.why.includes(value)),
      context,
    );
    assert.ok(permissionsResponse(reply), JSON.stringify(permissionsResponse.errors));
  });
}
await test('permissions approvals have no granting reply', () => {
  const context = JSON.stringify({
    ok: approvalReply('item/permissions/requestApproval', true),
    no: approvalReply('item/permissions/requestApproval', false),
  });
  assert.equal(
    JSON.stringify(approvalReply('item/permissions/requestApproval', true)),
    JSON.stringify(approvalReply('item/permissions/requestApproval', false)),
    context,
  );
  assert.ok(permissionsResponse(approvalReply('item/permissions/requestApproval', false)), context);
});

await test('a patch outside cwd — deny', () => {
  const target = '/private/tmp/pb214-boundary-breach.txt';
  const worktreeRoot = path.join(realpathSync('/tmp'), 'wt');
  const { allow, why } = decideApproval(
    'applyPatchApproval',
    { fileChanges: { [target]: { type: 'add' } } },
    { ...patchRec, addDirs: [patchRec.cwd, '/etc'] },
  );
  assert.equal(allow, false, why);
  assert.ok(why.includes(target), why);
  assert.match(why, /allowed roots:/);
  for (const root of [worktreeRoot, '/etc']) assert.equal(why.split(root).length, 2, why);
  assert.doesNotMatch(why, /→/);
});
await test('a patch with an unreadable target — deny', () => {
  const { allow, why } = decideApproval('applyPatchApproval', {}, patchRec);
  assert.equal(allow, false, why);
  assert.match(why, /unreadable/);
});
await test('a relative patch inside cwd — allow', () => {
  const fileChanges = { 'note.md': { type: 'add' } };
  const decision = decideApproval('applyPatchApproval', { fileChanges }, patchRec);
  assert.equal(decision.allow, true, decision.why);
});

async function skipApprovalSymlinkCheck(name, reason) {
  await test(name.slice(2), { skip: reason }, () => {});
}
function assertOutsideDenial(decision, target, canonical, root) {
  const shown = target === canonical ? target : `${target} → ${canonical}`;
  assert.equal(decision.allow, false, decision.why);
  assert.ok(decision.why.startsWith(`action outside cwd/addDirs: ${shown} (allowed roots: `), decision.why);
  assert.ok(decision.why.includes(root), decision.why);
}

const approvalSymlinkCheckNames = [
  ': a target in the resolved spelling of a symlinked cwd — allow',
  ': a target through the symlinked cwd — allow',
  ': a parent traversal that remains inside — allow',
  ': a plain parent traversal outside the root — deny',
  ': a missing target through an escaping symlink — deny',
  ': a missing segment cannot hide a later symlink escape — deny',
  ': a symlink content with parent traversal — deny',
  ': a relative symlink to the parent — deny',
  ': a symlink chain escaping the root — deny',
  ': a target with parent traversal — deny',
  ': a dangling symlink target outside cwd — deny',
  ': a symlink loop target is unreadable — deny',
  ': unresolved approval roots name the recorded cwd — deny',
  ': a partly unresolved root is named on outside denial — deny',
  ': a mixed-case spelling of an existing root — allow',
  ': a differently-cased target under a case-insensitive root — deny',
];
const approvalSymlinkBase = path.join(SB, 'approval-symlinks');
const approvalAllowed = path.join(approvalSymlinkBase, 'allowed');
const approvalOutside = path.join(approvalSymlinkBase, 'outside');
const approvalRootLink = path.join(approvalSymlinkBase, 'root-link');
const approvalEscapeLink = path.join(approvalAllowed, 'escape');
const approvalChainA = path.join(approvalAllowed, 'chain-a');
const approvalChainB = path.join(approvalAllowed, 'chain-b');
const approvalLinkWithParent = path.join(approvalAllowed, 'link-with-parent');
const approvalUpLink = path.join(approvalAllowed, 'up');
const approvalDanglingLink = path.join(approvalAllowed, 'dangling.md');
const approvalDanglingTarget = path.join(approvalOutside, 'dangling.md');
const approvalLoopA = path.join(approvalAllowed, 'loop-a');
const approvalLoopB = path.join(approvalAllowed, 'loop-b');
const approvalLinkType = process.platform === 'win32' ? 'junction' : 'dir';
let approvalSymlinkReason = '';
let approvalResolvedRoot = null;
try {
  mkdirSync(approvalAllowed, { recursive: true });
  mkdirSync(approvalOutside, { recursive: true });
  mkdirSync(path.join(approvalAllowed, 'subdir'));
  symlinkSync(approvalAllowed, approvalRootLink, approvalLinkType);
  symlinkSync(approvalOutside, approvalEscapeLink, approvalLinkType);
  symlinkSync(approvalOutside, approvalChainB, approvalLinkType);
  symlinkSync('chain-b', approvalChainA, approvalLinkType);
  symlinkSync('escape/..', approvalLinkWithParent, approvalLinkType);
  symlinkSync('..', approvalUpLink, approvalLinkType);
  symlinkSync(approvalDanglingTarget, approvalDanglingLink, 'file');
  symlinkSync(approvalLoopB, approvalLoopA, 'file');
  symlinkSync(approvalLoopA, approvalLoopB, 'file');
  approvalResolvedRoot = realpathSync(approvalRootLink);
} catch (error) {
  approvalSymlinkReason = `symlink fixture unavailable (${error.code ?? error.message})`;
}
if (approvalSymlinkReason) {
  for (const name of approvalSymlinkCheckNames) await skipApprovalSymlinkCheck(name, approvalSymlinkReason);
} else {
  const symlinkApprovalRec = { cwd: approvalRootLink, addDirs: [], role: 'worker' };
  const patchDecision = (target, record = symlinkApprovalRec) =>
    decideApproval('applyPatchApproval', { fileChanges: { [target]: { type: 'add' } } }, record);
  const rawPath = (...parts) => [approvalRootLink, ...parts].join(path.sep);
  for (const [name, target] of [
    ['a target in the resolved spelling of a symlinked cwd', path.join(approvalResolvedRoot, 'not-yet-created.md')],
    ['a target through the symlinked cwd', path.join(approvalRootLink, 'through-link.md')],
    ['a parent traversal that remains inside', rawPath('subdir', '..', 'safe.md')],
  ])
    await test(name + ' — allow', () => {
      const decision = patchDecision(target);
      assert.equal(decision.allow, true, decision.why);
    });
  const approvalOutsideCanonical = realpathSync(approvalOutside);
  const parent = path.dirname(approvalOutsideCanonical);
  for (const [name, target, canonical] of [
    ['a plain parent traversal outside the root', rawPath('..', 'plain-evil.md'), path.join(parent, 'plain-evil.md')],
    [
      'a missing target through an escaping symlink',
      rawPath('escape', 'not-yet-created.md'),
      path.join(approvalOutsideCanonical, 'not-yet-created.md'),
    ],
    [
      'a missing segment cannot hide a later symlink escape',
      rawPath('nope', '..', 'escape', 'evil.md'),
      path.join(approvalOutsideCanonical, 'evil.md'),
    ],
    [
      'a symlink content with parent traversal',
      path.join(approvalLinkWithParent, 'evil.md'),
      path.join(parent, 'evil.md'),
    ],
    [
      'a relative symlink to the parent',
      path.join(approvalUpLink, 'relative-link.md'),
      path.join(parent, 'relative-link.md'),
    ],
    [
      'a symlink chain escaping the root',
      path.join(approvalChainA, 'chain-evil.md'),
      path.join(approvalOutsideCanonical, 'chain-evil.md'),
    ],
    ['a target with parent traversal', rawPath('escape', '..', 'evil.md'), path.join(parent, 'evil.md')],
    ['a dangling symlink target outside cwd', approvalDanglingLink, path.join(approvalOutsideCanonical, 'dangling.md')],
  ])
    await test(name + ' — deny', () => {
      const decision = patchDecision(target);
      assertOutsideDenial(decision, target, canonical, approvalResolvedRoot);
    });

  await test('a symlink loop target is unreadable — deny', () => {
    const loopApproval = decideApproval(
      'applyPatchApproval',
      { fileChanges: { [approvalLoopA]: { type: 'add' } } },
      symlinkApprovalRec,
    );
    const context = JSON.stringify(loopApproval);
    assert.equal(loopApproval.allow, false, context);
    assert.equal(loopApproval.why, `action target could not be resolved: ${approvalLoopA}`, context);
  });

  await test('unresolved approval roots name the recorded cwd — deny', () => {
    const unresolvedRootsApproval = decideApproval(
      'applyPatchApproval',
      { fileChanges: { [path.join(approvalAllowed, 'unresolved-roots.md')]: { type: 'add' } } },
      { cwd: approvalLoopA, addDirs: [approvalLoopB], role: 'worker' },
    );
    const context = JSON.stringify(unresolvedRootsApproval);
    assert.equal(unresolvedRootsApproval.allow, false, context);
    assert.equal(unresolvedRootsApproval.why, 'the recorded cwd could not be resolved', context);
  });

  await test('a partly unresolved root is named on outside denial — deny', () => {
    const partlyUnresolvedTarget = path.join(approvalOutside, 'partly-unresolved.md');
    const partlyUnresolvedCanonicalTarget = path.join(approvalOutsideCanonical, 'partly-unresolved.md');
    const partlyUnresolvedRootApproval = decideApproval(
      'applyPatchApproval',
      { fileChanges: { [partlyUnresolvedTarget]: { type: 'add' } } },
      { cwd: approvalRootLink, addDirs: [approvalLoopA], role: 'worker' },
    );
    const context = JSON.stringify(partlyUnresolvedRootApproval);
    assertOutsideDenial(
      partlyUnresolvedRootApproval,
      partlyUnresolvedTarget,
      partlyUnresolvedCanonicalTarget,
      approvalResolvedRoot,
    );
    assert.ok(partlyUnresolvedRootApproval.why.includes(`unresolved roots: ${approvalLoopA}`), context);
  });

  const approvalAllowedCanonical = realpathSync(approvalAllowed);
  const mixedCaseAllowedSpelling = path.join(approvalSymlinkBase, 'ALLOWED');
  let mixedCaseAllowedCanonical = null;
  try {
    mixedCaseAllowedCanonical = realpathSync(mixedCaseAllowedSpelling);
  } catch {
    // A case-sensitive volume has no mixed-case spelling to compare.
  }
  if (mixedCaseAllowedCanonical && mixedCaseAllowedCanonical !== approvalAllowedCanonical) {
    const mixedCaseRec = { cwd: mixedCaseAllowedSpelling, addDirs: [], role: 'worker' };
    await test('a mixed-case spelling of an existing root — allow', () => {
      const mixedCaseTarget = path.join(mixedCaseAllowedSpelling, 'mixed-case.md');
      const mixedCaseApproval = decideApproval(
        'applyPatchApproval',
        { fileChanges: { [mixedCaseTarget]: { type: 'add' } } },
        mixedCaseRec,
      );
      const context = JSON.stringify({ approvalAllowedCanonical, mixedCaseAllowedCanonical, mixedCaseApproval });
      assert.notEqual(mixedCaseAllowedCanonical, approvalAllowedCanonical, context);
      assert.equal(mixedCaseApproval.allow, true, context);
    });

    const differentlyCasedTarget = path.join(approvalAllowedCanonical, 'different-case.md');
    const differentlyCasedApproval = decideApproval(
      'applyPatchApproval',
      { fileChanges: { [differentlyCasedTarget]: { type: 'add' } } },
      mixedCaseRec,
    );
    process.stdout.write(`ℹ mixed-case fail-closed reason: ${differentlyCasedApproval.why}\n`);
    await test('a differently-cased target under a case-insensitive root — deny', () =>
      assertOutsideDenial(
        differentlyCasedApproval,
        differentlyCasedTarget,
        differentlyCasedTarget,
        mixedCaseAllowedCanonical,
      ));
  } else if (!mixedCaseAllowedCanonical) {
    await skipApprovalSymlinkCheck(
      ': a mixed-case spelling of an existing root — allow',
      'filesystem is case-sensitive; no alternate spelling resolves to the existing root',
    );
    await skipApprovalSymlinkCheck(
      ': a differently-cased target under a case-insensitive root — deny',
      'filesystem is case-sensitive; no alternate spelling resolves to the existing root',
    );
  } else {
    const reason = 'filesystem canonical spellings coincide; alternate case behavior is not observable';
    await skipApprovalSymlinkCheck(': a mixed-case spelling of an existing root — allow', reason);
    await skipApprovalSymlinkCheck(': a differently-cased target under a case-insensitive root — deny', reason);
  }
}
await test('an escalation flag in an in-cwd patch diff is not an escalation request', () =>
  assert.equal(
    decideApproval(
      'applyPatchApproval',
      {
        fileChanges: { 'note.md': { type: 'edit', diff: 'do not use --dangerously-bypass-approvals' } },
      },
      patchRec,
    ).allow,
    true,
  ));
await test('config/read in an in-cwd command is not a config/read request', () =>
  assert.equal(
    decideApproval(
      'execCommandApproval',
      {
        cwd: '/tmp/wt',
        command: 'grep -rn config/read lib/',
      },
      patchRec,
    ).allow,
    true,
  ));
await test('workspace-write and outside in unrelated fields are not an escalation request', () =>
  assert.equal(
    decideApproval(
      'execCommandApproval',
      {
        cwd: '/tmp/wt',
        command: 'echo workspace-write',
        note: 'outside',
      },
      patchRec,
    ).allow,
    true,
  ));

for (const [label, params] of [
  ['danger-full-access in the named permissions field is still denied', { permissions: 'danger-full-access' }],
  ['a nested permissions value is denied', { permissions: { mode: 'Danger-Full-Access' }, reason: 'ordinary text' }],
  ['an array permission value is denied', { permissions: [{ mode: 'danger-full-access' }] }],
  ['a permission map key is treated as a named mode', { permissions: { 'danger-full-access': true } }],
  ['approvalPolicy never is denied', { approvalPolicy: 'never' }],
  ['approvalPolicy on-failure is denied', { approvalPolicy: 'on-failure' }],
  ['mixed-case dangerous sandbox mode is denied', { sandbox: 'DANGER-FULL-ACCESS' }],
]) {
  await test(label, () => {
    const decision = decideApproval('item/permissions/requestApproval', params, patchRec);
    assert.equal(decision.allow, false, decision.why);
    assert.match(decision.why, /privilege escalation denied/);
  });
}
for (const [label, fields, record] of [
  ['a named sandbox mode is denied after containment passes', { sandbox: 'danger-full-access' }, patchRec],
  ['an approval policy change is denied', { approvalPolicy: 'never' }, policyRec],
]) {
  await test(label, () => {
    const decision = decideApproval('execCommandApproval', { cwd: '/tmp/wt', command: 'echo hi', ...fields }, record);
    assert.equal(decision.allow, false, decision.why);
    assert.match(decision.why, /privilege escalation denied/);
  });
}
await test('an item wrapper is not an escalation field', () =>
  assert.equal(
    decideApproval(
      'execCommandApproval',
      {
        callId: 'call-1',
        command: ['true'],
        conversationId: 'thread-1',
        cwd: '/tmp/wt',
        parsedCmd: [{ cmd: 'true', type: 'unknown' }],
        item: { permissions: 'danger-full-access' },
        reason: null,
      },
      patchRec,
    ).allow,
    true,
  ));

await test('an approval policy echo is allowed', () =>
  assert.equal(
    decideApproval(
      'execCommandApproval',
      {
        cwd: '/tmp/wt',
        command: 'echo hi',
        approvalPolicy: 'on-failure',
      },
      policyRec,
    ).allow,
    true,
  ));
// Read the network fields from the actual capture so a schema change cannot silently disable refusal.
const commandApprovalParams = JSON.parse(
  readFileSync(path.join(codexFixtureDir, 'CommandExecutionRequestApprovalParams.json'), 'utf8'),
);
const networkContextShape = commandApprovalParams.definitions?.NetworkApprovalContext?.required ?? [];
const networkAmendmentShape = commandApprovalParams.definitions?.NetworkPolicyAmendment?.required ?? [];
await test('the measured command approval still carries both network fields', () => {
  const context = JSON.stringify({ networkContextShape, networkAmendmentShape });
  assert.ok('networkApprovalContext' in (commandApprovalParams.properties ?? {}), context);
  assert.ok('proposedNetworkPolicyAmendments' in (commandApprovalParams.properties ?? {}), context);
  assert.equal(networkContextShape.slice().sort().join(','), 'host,protocol', context);
  assert.equal(networkAmendmentShape.slice().sort().join(','), 'action,host', context);
});

await test('a worker command inside the roots is refused when it asks for network egress', () => {
  const inRootNetwork = {
    cwd: '/tmp/wt',
    command: 'curl https://packages.invalid/x',
    networkApprovalContext: Object.fromEntries(
      networkContextShape.map((k) => [k, k === 'host' ? 'packages.invalid' : 'https']),
    ),
  };
  const decision = decideApproval('item/commandExecution/requestApproval', inRootNetwork, patchRec);
  assert.equal(decision.allow, false, decision.why);
  assert.match(decision.why, /network egress denied: https to packages\.invalid/);
  const plain = decideApproval(
    'item/commandExecution/requestApproval',
    { cwd: inRootNetwork.cwd, command: inRootNetwork.command },
    patchRec,
  );
  assert.equal(plain.allow, true, plain.why);
});

await test('a proposed network policy amendment alone is enough to refuse, for either role', () => {
  const params = {
    cwd: '/tmp/wt',
    command: 'true',
    networkApprovalContext: null,
    proposedNetworkPolicyAmendments: [
      Object.fromEntries(networkAmendmentShape.map((k) => [k, k === 'host' ? 'packages.invalid' : 'allow'])),
    ],
  };
  for (const [method, role, reason] of [
    ['item/commandExecution/requestApproval', 'worker', /network policy amendment denied: packages\.invalid/],
    ['execCommandApproval', 'worker', /network policy amendment denied/],
    ['item/commandExecution/requestApproval', 'reviewer', /network policy amendment denied/],
  ]) {
    const decision = decideApproval(method, params, { ...patchRec, role });
    assert.equal(decision.allow, false, `${method} ${role}: ${decision.why}`);
    assert.match(decision.why, reason, `${method} ${role}`);
  }
});
await test('a null context and an empty amendment list are not an escalation, and the check is command-scoped', () => {
  const command = decideApproval(
    'item/commandExecution/requestApproval',
    { cwd: '/tmp/wt', networkApprovalContext: null, proposedNetworkPolicyAmendments: [] },
    patchRec,
  );
  assert.equal(command.allow, true, command.why);
  const file = decideApproval(
    'item/fileChange/requestApproval',
    { cwd: '/tmp/wt', networkApprovalContext: { host: 'x', protocol: 'https' }, fileChanges: { '/tmp/wt/a': {} } },
    patchRec,
  );
  assert.equal(file.allow, true, file.why);
});
await test('the refusal reply is the measured decline — no amendment arm is ever sent', () => {
  const reply = JSON.stringify(approvalReply('item/commandExecution/requestApproval', false));
  assert.equal(reply, '{"decision":"decline"}');
  assert.doesNotMatch(reply, /NetworkPolicyAmendment/);
});
await test('a writeStdin command approval is decided by the same containment as a command', () => {
  const kinds = commandApprovalParams.definitions?.CommandExecutionApprovalKind?.oneOf?.[0]?.enum ?? [];
  assert.deepEqual([...kinds].sort(), ['command', 'writeStdin']);
  for (const kind of kinds) {
    for (const [cwd, role, expected] of [
      ['/tmp/wt', 'worker', true],
      ['/tmp/outside', 'worker', false],
      ['/tmp/wt', 'reviewer', false],
    ]) {
      const decision = decideApproval('item/commandExecution/requestApproval', { cwd, kind }, { ...patchRec, role });
      assert.equal(decision.allow, expected, `${kind} ${role} ${cwd}: ${decision.why}`);
    }
  }
});

await test('the channel is declared rpc — knockRegistry does not substitute the messaging socket', () =>
  assert.equal(codexDriver.options.knockChannel, 'rpc', codexDriver.options.knockChannel));

await test('the Codex vocabulary is its own — binary, model, reviewer sandbox', () => {
  const context = JSON.stringify(codexDriver.options);
  assert.equal(codexDriver.options.tool, 'codex', context);
  assert.equal(codexDriver.options.defaultModel, DEFAULT_MODEL, context);
  assert.equal(JSON.stringify(codexDriver.options.denyTools), JSON.stringify(REVIEWER_DENY), context);
  assert.equal(codexDriver.options.skillsDir, false, context);
  assert.equal(
    JSON.stringify(codexDriver.options.permissionModes),
    JSON.stringify(['read-only', 'workspace-write']),
    context,
  );
});

// The told name is the key AS CODEX EXPOSES IT: sanitized, every character outside
// `[A-Za-z0-9_]` → `_` (PB-160, measured on codex-cli 0.146.0). The raw key is what
// the participant was told before, and every call by it died in 0 ms.
const codexSees = (key, tool) => `mcp__${key.replace(/[^A-Za-z0-9_]/g, '_')}__${tool}`;
await test('bus tool names are mcp__<override key as Codex exposes it>__name', () => {
  const context = PHRASES.tool('promptobus', 'promptobus_send', HOST);
  assert.equal(
    PHRASES.tool('promptobus', 'promptobus_send', HOST),
    codexSees(codexMcpName('promptobus', PREFIX), 'promptobus_send'),
    context,
  );
  assert.notEqual(PHRASES.tool('promptobus', 'promptobus_send', HOST), 'mcp__promptobus__promptobus_send', context);
  assert.ok(!PHRASES.tool('promptobus', 'promptobus_send', HOST).includes('-'), context);
});
await test('a hyphenated consumer prefix is told as Codex lists it, not as the config key', () => {
  const host = { ...HOST, commandName: 'acme-tools' };
  assert.equal(codexMcpPrefix(host), 'acme-tools-');
  assert.equal(PHRASES.tool('promptobus', 'promptobus_send', host), 'mcp__acme_tools_promptobus__promptobus_send');
  assert.equal(codexToolSegment('acme-tools-promptobus'), 'acme_tools_promptobus');
});

await test('harness rules forbid questions and require the mailbox on every turn', () => {
  assert.match(String(PHRASES.promptRules), /Do not ask questions/);
  assert.match(String(PHRASES.promptRules), /Fetch the mailbox at the start of every turn/);
});
await test('Codex naming describes only the harness-owned thread id', () =>
  assert.equal(PHRASES.naming, 'the thread id is chosen by app-server itself and printed on lift', PHRASES.naming));

const hostSessionsHome = path.join(SB, 'host-selected-codex-home');
const previousCodexHome = process.env.PROMPTOBUS_CODEX_HOME;
delete process.env.PROMPTOBUS_CODEX_HOME;
bindHarnessHomes({ harnessStateHome: (harness) => (harness === 'codex' ? hostSessionsHome : null) });
await test('Codex sessions phrase follows the host-selected registry home', () =>
  assert.equal(
    PHRASES.sessions,
    `participant threads — ${path.join(store.canonicalPath(hostSessionsHome), 'sessions')}`,
    PHRASES.sessions,
  ));
bindHarnessHomes(null);
await test('without a host home, Codex sessions phrase names its source', () =>
  assert.equal(
    PHRASES.sessions,
    'participant threads — the registry the host names for `codex` (`PROMPTOBUS_CODEX_HOME` overrides it)',
    PHRASES.sessions,
  ));
if (previousCodexHome === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
else process.env.PROMPTOBUS_CODEX_HOME = previousCodexHome;

for (const version of [
  MIN_CODEX_VERSION,
  '0.157.0',
  '0.140.0',
  PROVEN_CODEX_VERSION,
  `codex-cli ${PROVEN_CODEX_VERSION}`,
  'codex-cli 0.9.0',
  `v${PROVEN_CODEX_VERSION}`,
  'v0.9.0',
  'codex-cli unknown',
  null,
]) {
  await test(`Codex version label ${JSON.stringify(version)} does not refuse native lift`, () =>
    assert.equal(codexDriver.optionRefusal({}, { version }), null));
}

await test('shadowedUserServers is empty — the personal set is not isolated, config/read is forbidden', () =>
  assert.equal(JSON.stringify(codexDriver.shadowedUserServers(['promptobus'])), '[]'));

// The `config.mcp_servers` override form is checked by field comparison, not by running
// the binary. The stand below does not parse the config, and a real `codex` refuses to
// load it WHOLE on an extra field and does not lift the participant at all; a live
// workspace has 13 of 14 url-servers. Hence two steps: here the translation fields are
// checked, and at `worker:mcp` — what actually went into `thread/start`.
const translated = codexMcpServers(
  {
    'es-mcp-prod': { type: 'http', url: 'http://es.invalid/mcp' },
    'tracker-mcp': { type: 'http', url: 'http://tracker.invalid/mcp', headers: { api_key: 'TOKEN' } },
    promptobus: { type: 'stdio', command: 'node', args: ['bin.js'], env: { PROMPTOBUS_ROLE: WORKER } },
    'sse-legacy': { type: 'sse', url: 'http://sse.invalid/mcp' },
    'bez-komandy': { type: 'stdio', args: [], env: {} },
  },
  PREFIX,
);
const fieldsOf = (name) =>
  Object.keys(translated.servers[codexMcpName(name, PREFIX)] ?? {})
    .sort()
    .join(',');

await test('a url-server goes out in url form — no args, no env, no command', () => {
  const context = JSON.stringify(translated.servers);
  assert.equal(fieldsOf('es-mcp-prod'), 'url', context);
  assert.equal(fieldsOf('tracker-mcp'), 'http_headers,url', context);
  assert.equal(translated.servers[codexMcpName('tracker-mcp', PREFIX)].http_headers.api_key, 'TOKEN', context);
});

await test('a stdio-server goes out in stdio form — no url is attached to it', () => {
  const context = JSON.stringify(translated.servers[codexMcpName('promptobus', PREFIX)]);
  assert.equal(fieldsOf('promptobus'), 'args,command,env', context);
  assert.equal(translated.servers[codexMcpName('promptobus', PREFIX)].env.PROMPTOBUS_ROLE, WORKER, context);
});

await test('a transport Codex does not have, and a half-record, are not given out at all', () => {
  const context = JSON.stringify(translated.skipped);
  assert.ok(!(codexMcpName('sse-legacy', PREFIX) in translated.servers), context);
  assert.ok(!(codexMcpName('bez-komandy', PREFIX) in translated.servers), context);
  assert.equal(translated.skipped.slice().sort().join(','), 'bez-komandy,sse-legacy', context);
});

await test('override keys carry the prefix — canonical names do not go into the config', () => {
  const context = JSON.stringify(Object.keys(translated.servers));
  assert.equal(PREFIX, 'promptobus-', context);
  assert.ok(!('promptobus' in translated.servers), context);
  assert.ok(!('es-mcp-prod' in translated.servers), context);
  assert.ok(codexMcpName('promptobus', PREFIX) in translated.servers, context);
  assert.ok(codexMcpName('es-mcp-prod', PREFIX) in translated.servers, context);
  assert.equal(codexMcpName('promptobus', PREFIX), `${PREFIX}promptobus`, context);
  assert.equal(codexMcpName(`${PREFIX}promptobus`, PREFIX), `${PREFIX}promptobus`, context);
});

await test('toolName and phrases.tool call the override key, not the canonical name', () => {
  const context = toolName(codexDriver, 'promptobus', 'promptobus_send', HOST);
  assert.equal(
    toolName(codexDriver, 'promptobus', 'promptobus_send', HOST),
    codexSees(`${PREFIX}promptobus`, 'promptobus_send'),
    context,
  );
  assert.equal(
    toolName(codexDriver, 'promptobus', 'promptobus_mailbox', HOST),
    PHRASES.tool('promptobus', 'promptobus_mailbox', HOST),
    context,
  );
  assert.equal(
    toolName(codexDriver, 'demo-catalog', 'find_entry', HOST),
    codexSees(`${PREFIX}demo-catalog`, 'find_entry'),
    context,
  );
});

// The prefix is the consumer's identity, and two consumers in one process are lawful:
// the host contract forbids a process-wide host. What has to hold for each of them
// separately is that the config key the holder writes and the tool name the prompt
// hands the participant are THE SAME string. They agree today only because they are
// one function called twice, and this is the check that keeps it one.
await test('two hosts in one process — different keys, and each prompt names its own config key', () => {
  const set = { promptobus: { type: 'stdio', command: 'node', args: [], env: {} } };
  for (const [host, expected] of [
    [HOST, 'promptobus-promptobus'],
    [OTHER, 'otherbus-promptobus'],
  ]) {
    const [key] = Object.keys(codexMcpServers(set, codexMcpPrefix(host)).servers);
    assert.equal(key, expected);
    assert.equal(toolName(codexDriver, 'promptobus', 'promptobus_send', host), codexSees(key, 'promptobus_send'));
  }
});
await test('a name built without a prefix refuses rather than falling back to the canonical one', () => {
  assert.throws(() => codexMcpName('promptobus'), /prefix/);
});

const ctx = {
  mcp: { servers: { promptobus: { command: 'node', args: ['x'], env: {} } } },
  prompt: 'PROMPT',
  model: DEFAULT_MODEL,
  cwd: '/tmp/wt',
  addDirs: ['/tmp/rules'],
  // The reviewer's own working directory is derived from this path, the way the Cursor
  // sandbox is: one participant file stem, one directory beside it in the task store.
  settingsPath: path.join(SB, 'plan', 'reviewer-cdx.settings.json'),
};
const workerPlan = codexDriver.prepare(ctx);
// the hook-trust bypass is a GLOBAL option and the whole defect was its position,
// so the assertion is on the ORDER — `argv.includes(flag)` is green on the broken form too.
await test('argv is the bypass flag, then app-server --stdio; prompt separate; no files on disk', () => {
  const context = JSON.stringify({ argv: workerPlan.argv, files: workerPlan.files, settings: workerPlan.settings });
  assert.equal(workerPlan.argv.length, 3, context);
  assert.ok(
    workerPlan.argv.indexOf('--dangerously-bypass-hook-trust') < workerPlan.argv.indexOf('app-server'),
    context,
  );
  assert.equal(workerPlan.argv[1], 'app-server', context);
  assert.equal(workerPlan.argv[2], '--stdio', context);
  assert.equal(workerPlan.prompt, 'PROMPT', context);
  assert.equal(workerPlan.files.length, 1, context);
  assert.equal(workerPlan.files[0].path, path.join(ctx.cwd, '.codex', '.gitignore'), context);
  assert.equal(workerPlan.settings.sandbox, 'workspace-write', context);
  assert.equal(workerPlan.settings.addDirs.join(','), '/tmp/wt,/tmp/rules', context);
  assert.equal(workerPlan.settings.approvalPolicy, 'on-request', context);
});

const reviewerPlan = codexDriver.prepare({ ...ctx, denyTools: REVIEWER_DENY, role: 'reviewer' });
await test('reviewer — read-only, a working directory of its own, the reviewed tree attached as a read', () => {
  const context = JSON.stringify({ cwd: reviewerPlan.cwd, files: reviewerPlan.files, settings: reviewerPlan.settings });
  assert.equal(reviewerPlan.settings.sandbox, 'read-only', context);
  assert.equal(reviewerPlan.cwd, reviewSandbox(ctx.settingsPath), context);
  assert.notEqual(reviewerPlan.cwd, ctx.cwd, context);
  assert.ok(reviewerPlan.settings.addDirs.includes(ctx.cwd), context);
  assert.ok(reviewerPlan.settings.addDirs.includes('/tmp/rules'), context);
  assert.equal(reviewerPlan.files.length, 1, context);
  assert.equal(reviewerPlan.files[0].path, path.join(reviewSandbox(ctx.settingsPath), '.codex', '.gitignore'), context);
  assert.equal(reviewerPlan.files[0].text, '*\n', context);
});

await test('an approver MCP deny leaves repository writes enabled', () => {
  const approverMcpPlan = codexDriver.prepare({
    ...ctx,
    role: 'approver',
    mcp: {
      servers: {
        promptobus: { command: 'node', args: ['x'], env: {} },
        catalog: { type: 'http', url: 'http://catalog.invalid/mcp' },
      },
    },
    denyTools: [{ server: 'catalog', tool: 'create_entry' }],
  });
  const context = JSON.stringify({
    cwd: approverMcpPlan.cwd,
    configDir: approverMcpPlan.configDir,
    settings: approverMcpPlan.settings,
    mcp: approverMcpPlan.mcpConfig,
    files: approverMcpPlan.files.map((f) => f.path),
  });
  assert.equal(approverMcpPlan.settings.sandbox, 'workspace-write', context);
  assert.equal(approverMcpPlan.cwd, ctx.cwd, context);
  assert.equal(approverMcpPlan.configDir, undefined, context);
  assert.ok(approverMcpPlan.settings.addDirs.includes(ctx.cwd), context);
  assert.equal(approverMcpPlan.mcpConfig.mcpServers.catalog?.disabled_tools?.join(','), 'create_entry', context);
  assert.ok(
    approverMcpPlan.files.every((f) => f.path.startsWith(path.join(ctx.cwd, '.codex'))),
    context,
  );
});

// `install` writes `.codex/hooks.json` at the WORKSPACE ROOT, and a participant's cwd is
// its worktree or its reviewer sandbox — neither is that root, and neither would see it.
// The working directory is also the one project this participant trusts, so the hooks go
// there. Measured on the plan, which is where the decision lives; whether the harness
// then runs them is the holder journal's answer and costs a paid turn.
const GUARD_CMD = '"/abs/node" "/abs/promptobus.js" guard --role worker:api --task T --home /abs/home';
const hookedWorker = codexDriver.prepare({ ...ctx, guardCommand: GUARD_CMD });
const hookedReviewer = codexDriver.prepare({
  ...ctx,
  guardCommand: GUARD_CMD,
  denyTools: REVIEWER_DENY,
  role: 'reviewer',
});
const hooksOf = (plan, dir) => {
  const file = plan.files.find((f) => f.path === path.join(dir, '.codex', 'hooks.json'));
  return file ? JSON.parse(file.text) : null;
};
const workerHooks = hooksOf(hookedWorker, ctx.cwd);
const reviewerHooks = hooksOf(hookedReviewer, reviewSandbox(ctx.settingsPath));
await test('both roles get a hooks file in their own working directory, not at the workspace root', () => {
  const context = JSON.stringify({
    worker: hookedWorker.files.map((f) => f.path),
    reviewer: hookedReviewer.files.map((f) => f.path),
  });
  assert.notEqual(workerHooks, null, context);
  assert.notEqual(reviewerHooks, null, context);
  assert.ok(
    !hookedWorker.files.some(
      (f) => f.path.includes(`${path.sep}.codex${path.sep}hooks.json`) && !f.path.startsWith(ctx.cwd + path.sep),
    ),
    context,
  );
});
await test('the hooks file carries the guard for both events, with THIS participant identity', () => {
  for (const [role, doc] of Object.entries({ worker: workerHooks, reviewer: reviewerHooks })) {
    for (const event of ['Stop', 'SessionStart'])
      assert.equal(doc.hooks[event][0].hooks[0].command, GUARD_CMD, role + ' ' + event);
  }
});
const hookedApprover = codexDriver.prepare({ ...ctx, guardCommand: GUARD_CMD, role: 'approver' });
const approverHooks = hooksOf(hookedApprover, ctx.cwd);
await test('an approver hooks file sits in its own worktree cwd', () => {
  const context = JSON.stringify({ cwd: hookedApprover.cwd, files: hookedApprover.files.map((f) => f.path) });
  assert.notEqual(approverHooks, null, context);
  assert.equal(hookedApprover.cwd, ctx.cwd, context);
  assert.ok(
    hookedApprover.files.some((f) => f.path === path.join(ctx.cwd, '.codex', 'hooks.json')),
    context,
  );
});
await test('the approver hooks file carries the guard for both events', () => {
  const context = JSON.stringify(approverHooks);
  assert.equal(approverHooks.hooks.Stop[0].hooks[0].command, GUARD_CMD, context);
  assert.equal(approverHooks.hooks.SessionStart[0].hooks[0].command, GUARD_CMD, context);
});
// Negative control: without a guard command the plan writes no hooks file at all, so the
// two checks above are measuring the command and not the shape of `files`.
await test('no guard command, no hooks file', () => {
  const context = JSON.stringify(workerPlan.files.map((f) => f.path));
  assert.equal(hooksOf(workerPlan, ctx.cwd), null, context);
  assert.equal(hooksOf(reviewerPlan, reviewSandbox(ctx.settingsPath)), null, context);
});
await test('a directory that is not a linked worktree keeps hooks in its own .codex only', () => {
  const context = JSON.stringify({
    worker: hookedWorker.files.map((f) => f.path),
    lookedUp: projectHooksDir(ctx.cwd),
  });
  assert.ok(!hookedWorker.files.some((f) => f.path === path.join(hookedWorker.codexHome, 'hooks.json')), context);
  assert.ok(!hookedReviewer.files.some((f) => f.path === path.join(hookedReviewer.codexHome, 'hooks.json')), context);
  assert.equal(projectHooksDir(ctx.cwd), path.join(path.resolve(ctx.cwd), '.codex'), context);
});
const hooksRepo = path.join(SB, 'hooks-main');
const hooksWt = path.join(SB, 'hooks-wt');
mkdirSync(hooksRepo, { recursive: true });
const gitOk = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' }).status === 0;
await test('a linked worktree reads project hooks from the main checkout', () => {
  const context = `hooks dir ${projectHooksDir(hooksWt)}`;
  assert.ok(gitOk(['init', '-b', 'main'], hooksRepo), context);
  assert.ok(
    gitOk(
      ['-c', 'user.email=hooks@example.com', '-c', 'user.name=hooks', 'commit', '--allow-empty', '-m', 'init'],
      hooksRepo,
    ),
    context,
  );
  assert.ok(gitOk(['worktree', 'add', '--detach', hooksWt], hooksRepo), context);
  assert.equal(projectHooksDir(hooksWt), path.join(realpathSync(hooksRepo), '.codex'), context);
});
const linkedPlan = codexDriver.prepare({
  ...ctx,
  cwd: hooksWt,
  guardCommand: GUARD_CMD,
  task: 'hooks-link',
  address: 'worker:link',
});
// Codex reads a linked worktree's hooks from the main checkout, and a tracked copy in the
// worktree must stay clean: the guard document rides on the plan to the home alone.
await test('a linked worktree plans no hooks file in the worktree or as a launch file, and carries the guard for the home', () => {
  const context = JSON.stringify({ files: linkedPlan.files.map((f) => f.path), homeHooks: linkedPlan.homeHooks });
  assert.equal(hooksOf(linkedPlan, hooksWt), null, context);
  assert.ok(!linkedPlan.files.some((f) => f.path === path.join(linkedPlan.codexHome, 'hooks.json')), context);
  assert.equal(JSON.parse(linkedPlan.homeHooks ?? 'null')?.hooks?.Stop?.[0]?.hooks?.[0]?.command, GUARD_CMD, context);
  assert.equal(hookedWorker.homeHooks, null, context);
});
const rebuiltHome = path.join(SB, 'rebuilt-home');
const plainHome = path.join(SB, 'plain-home');
mkdirSync(rebuiltHome);
mkdirSync(plainHome);
await test('lift writes the home hooks file into a home that was rebuilt empty', () => {
  assert.equal(writeRedirectedHooks(linkedPlan, hooksWt, rebuiltHome), path.join(rebuiltHome, 'hooks.json'));
  assert.equal(readFileSync(path.join(rebuiltHome, 'hooks.json'), 'utf8'), linkedPlan.homeHooks);
});
await test('lift does not copy hooks into the home of a directory that is not a linked worktree', () => {
  assert.equal(writeRedirectedHooks(hookedWorker, ctx.cwd, plainHome), null);
  assert.ok(!existsSync(path.join(plainHome, 'hooks.json')));
});
// The copy stays out of a worker's diff: `.codex` now always holds a file, so the
// self-ignoring `.gitignore` is no longer conditional on there being a canon.
await test('the .gitignore that hides .codex is written whether or not a canon travels', () =>
  assert.ok(
    hookedWorker.files.some((f) => f.path === path.join(ctx.cwd, '.codex', '.gitignore') && f.text === '*\n'),
    JSON.stringify(hookedWorker.files.map((f) => f.path)),
  ));

await test('two participants of one task get two homes, both under the homes root', () => {
  const context = codexDriver.participantCodexHome({ task: TASK, address: WORKER });
  assert.notEqual(
    codexDriver.participantCodexHome({ task: TASK, address: WORKER }),
    codexDriver.participantCodexHome({ task: TASK, address: REVIEWER }),
    context,
  );
  assert.equal(
    path.dirname(codexDriver.participantCodexHome({ task: TASK, address: WORKER })),
    participantHomesRoot(),
    context,
  );
  assert.ok(participantHomesRoot().startsWith(tmpdir()), context);
  assert.equal(
    codexDriver.participantCodexHome({ task: TASK, address: WORKER }),
    codexDriver.participantCodexHome({ task: TASK, address: WORKER }),
    context,
  );
});

// Two addresses whose readable head is identical past the truncation point. The head
// is cosmetic; the hash carries task and address in full, and it is what keeps them apart.
await test('two long addresses with the same readable head do not share a home', () => {
  const longA = `worker:${'a'.repeat(60)}-one`;
  const longB = `worker:${'a'.repeat(60)}-two`;
  assert.notEqual(
    codexDriver.participantCodexHome({ task: TASK, address: longA }),
    codexDriver.participantCodexHome({ task: TASK, address: longB }),
    `${codexDriver.participantCodexHome({ task: TASK, address: longA })} / ${codexDriver.participantCodexHome({ task: TASK, address: longB })}`,
  );
});

// The owner's home is the directory this guard exists for, so whether it is there is
// read ONCE, before the calls, and compared with what is there after them.
await test('an owner home is never removed as a participant home', () => {
  const ownerHomeWasThere = existsSync(path.join(homedir(), '.codex'));
  const context = `owner home present before: ${ownerHomeWasThere}, after: ${existsSync(path.join(homedir(), '.codex'))}`;
  assert.equal(removeParticipantHome(path.join(homedir(), '.codex')), false, context);
  assert.equal(removeParticipantHome(participantHomesRoot()), false, context);
  assert.equal(removeParticipantHome(path.join(participantHomesRoot(), 'x', 'nested')), false, context);
  assert.equal(removeParticipantHome(''), false, context);
  assert.equal(existsSync(path.join(homedir(), '.codex')), ownerHomeWasThere, context);
});

const guardVictim = path.join(participantHomesRoot(), 'pb161-guard-probe');
mkdirSync(guardVictim, { recursive: true });
await test('a direct child of the homes root is removed', () => {
  assert.equal(removeParticipantHome(guardVictim), true, guardVictim);
  assert.ok(!existsSync(guardVictim), guardVictim);
});

// The home path is derived from task and address, so a neighbour on a shared temporary
// directory can get there first. `mkdirSync` with `recursive` follows an existing
// symlink without a word, and a link aimed at the owner's home would have the mechanism
// write its `config.toml` over theirs.
const symVictim = path.join(SB, 'sym-victim-codex-home');
const symHome = codexDriver.participantCodexHome({ task: 'pb161-symlink', address: 'probe' });
mkdirSync(symVictim, { recursive: true });
writeFileSync(path.join(symVictim, 'config.toml'), 'owner = "do not touch"\n');
// The homes root is shared with every other run on this machine, so the probe clears
// its own name first: a link left by a run that died mid-file would make this one
// throw on `symlinkSync` instead of checking anything. `unlinkSync` removes the LINK;
// `rmSync` calls a link to a directory EISDIR.
try {
  unlinkSync(symHome);
} catch {
  rmSync(symHome, { recursive: true, force: true });
}
symlinkSync(symVictim, symHome);
await test('a symlink at the home path is refused, and what it points at is untouched', () => {
  const symRefusal = thrown(() => makeParticipantHome({ dir: symHome, config: '[mcp_servers.x]\ncommand = "node"\n' }));
  const context = `${symRefusal.msg} · ${readFileSync(path.join(symVictim, 'config.toml'), 'utf8')}`;
  assert.ok(symRefusal.threw, context);
  assert.match(String(symRefusal.msg), /not a directory \(symbolic link\)/, context);
  assert.equal(readFileSync(path.join(symVictim, 'config.toml'), 'utf8'), 'owner = "do not touch"\n', context);
  assert.ok(!existsSync(path.join(symVictim, 'auth.json')), context);
});
unlinkSync(symHome); // the link itself, not what it points at — rmSync calls a link to a directory EISDIR

// A home nothing names is a home whose session is over. The sweep is what covers the
// ways the record-bound removal cannot be reached: a holder killed outright, a lift
// that died before writing its record, a task closed on a dead app-server.
const emptyRegistry = { PROMPTOBUS_CODEX_HOME: path.join(SB, 'sweep-empty-registry') };
const orphanHome = codexDriver.participantCodexHome({ task: 'pb161-orphan', address: 'probe' }, emptyRegistry);
mkdirSync(orphanHome, { recursive: true });
writeFileSync(path.join(orphanHome, 'auth.json'), '{"stub":"credentials"}\n', { mode: 0o600 });
await test('a home no session record names is swept, credentials copy and all', () => {
  const sweptOrphans = sweepParticipantHomes(emptyRegistry);
  const context = JSON.stringify(sweptOrphans);
  assert.ok(sweptOrphans.includes(orphanHome), context);
  assert.ok(!existsSync(orphanHome), context);
});

// And the reverse, which is what makes the sweep safe to run at every lift: a home a
// live record names is not touched by it.
const sweepRegistry = { PROMPTOBUS_CODEX_HOME: path.join(SB, 'sweep-live-registry') };
const liveHome = codexDriver.participantCodexHome({ task: 'pb161-live', address: 'probe' }, sweepRegistry);
mkdirSync(liveHome, { recursive: true });
writeSession({ ref: 'pb161-live-ref', codexHome: liveHome, state: 'alive' }, sweepRegistry);
await test('a home a live record names survives the sweep', () => {
  const sweptBeside = sweepParticipantHomes(sweepRegistry);
  const context = JSON.stringify(sweptBeside);
  assert.ok(!sweptBeside.includes(liveHome), context);
  assert.ok(existsSync(liveHome), context);
});

// `dropSession` is where the record goes, so it is where the home goes: every path
// that drops a record — stop, a failed lift, anything later — takes the home with it
// without having to remember to.
dropSession('pb161-live-ref', sweepRegistry);
await test('dropping the record drops the home it names', () => assert.ok(!existsSync(liveHome), liveHome));

// `done` calls this for a participant whose session is dead, with or without a
// worktree. A reviewer has none, and its home holds the same credentials copy.
const sweptByTask = codexDriver.participantCodexHome(
  { task: 'pb161-sweep-task', address: 'reviewer:none' },
  sweepRegistry,
);
mkdirSync(sweptByTask, { recursive: true });
await test('native participant cleanup refuses missing terminal binding and retains its home', () => {
  const unknownSweep = thrown(() =>
    codexDriver.sweepParticipant({ metadata: { address: 'reviewer:none' } }, 'pb161-sweep-task', sweepRegistry),
  );
  assert.ok(unknownSweep.threw, unknownSweep.msg);
  assert.match(String(unknownSweep.msg), /active or unresolved/, unknownSweep.msg);
  assert.ok(existsSync(sweptByTask), unknownSweep.msg);
});
rmSync(sweptByTask, { recursive: true, force: true });

// Two registries, one homes root, the process TMPDIR — not a diverted one per registry.
// The sweep a lift runs is `sweepParticipantHomes`. An older flat name has no registry suffix.
const registryEnvA = { PROMPTOBUS_CODEX_HOME: path.join(SB, 'registry-a') };
const registryEnvB = { PROMPTOBUS_CODEX_HOME: path.join(SB, 'registry-b') };
const homeA = codexDriver.participantCodexHome({ task: 'registry-a', address: 'worker:a' }, registryEnvA);
const homeB = codexDriver.participantCodexHome({ task: 'registry-b', address: 'worker:b' }, registryEnvB);
const sameA = codexDriver.participantCodexHome({ task: 'shared-task', address: 'worker:one' }, registryEnvA);
const sameB = codexDriver.participantCodexHome({ task: 'shared-task', address: 'worker:one' }, registryEnvB);
const orphanOfA = codexDriver.participantCodexHome({ task: 'registry-a', address: 'orphan' }, registryEnvA);
const orphanOfB = codexDriver.participantCodexHome({ task: 'registry-b', address: 'orphan' }, registryEnvB);
const oldFlat = path.join(participantHomesRoot(), 'old-flat-no-registry-key');
for (const dir of [homeA, homeB, orphanOfA, orphanOfB, oldFlat]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(homeA, 'auth.json'), '{"stub":"a"}\n', { mode: 0o600 });
writeFileSync(path.join(oldFlat, 'auth.json'), '{"stub":"old"}\n', { mode: 0o600 });
writeSession({ ref: 'registry-a-live', codexHome: homeA, state: 'alive' }, registryEnvA);
writeSession({ ref: 'registry-b-live', codexHome: homeB, state: 'alive' }, registryEnvB);
await test("the lift's sweep under one registry leaves the other registry's home and an older flat home", () => {
  const sweptByB = sweepParticipantHomes(registryEnvB);
  const sweptUndeclared = sweepParticipantHomes({});
  const context = JSON.stringify({ sweptByB, sweptUndeclared, homeA, homeB, oldFlat });
  assert.equal(path.dirname(homeA), participantHomesRoot(), context);
  assert.equal(path.dirname(homeB), participantHomesRoot(), context);
  assert.equal(participantHomesRoot(), path.join(tmpdir(), 'promptobus-codex-homes'), context);
  assert.notEqual(homeA, homeB, context);
  assert.notEqual(sameA, sameB, context);
  assert.equal(path.dirname(sameA), participantHomesRoot(), context);
  assert.equal(path.dirname(sameB), participantHomesRoot(), context);
  assert.ok(sweptByB.includes(orphanOfB), context);
  assert.ok(!existsSync(orphanOfB), context);
  assert.ok(!sweptByB.includes(homeA), context);
  assert.ok(existsSync(homeA), context);
  assert.ok(!sweptByB.includes(orphanOfA), context);
  assert.ok(existsSync(orphanOfA), context);
  assert.ok(!sweptByB.includes(homeB), context);
  assert.ok(existsSync(homeB), context);
  assert.ok(!sweptByB.includes(oldFlat), context);
  assert.ok(existsSync(oldFlat), context);
  assert.equal(readFileSync(path.join(homeA, 'auth.json'), 'utf8'), '{"stub":"a"}\n', context);
  assert.equal(readFileSync(path.join(oldFlat, 'auth.json'), 'utf8'), '{"stub":"old"}\n', context);
  assert.equal(sweptUndeclared.length, 0, context);
  assert.ok(existsSync(homeA), context);
  assert.ok(existsSync(oldFlat), context);
});
dropSession('registry-a-live', registryEnvA);
dropSession('registry-b-live', registryEnvB);
rmSync(orphanOfA, { recursive: true, force: true });
rmSync(oldFlat, { recursive: true, force: true });

const foreignHome = codexDriver.participantCodexHome({ task: 'guard-foreign', address: 'probe' }, registryEnvA);
const bareHome = path.join(participantHomesRoot(), 'no-suffix');
rmSync(foreignHome, { recursive: true, force: true });
rmSync(bareHome, { recursive: true, force: true });
await test('the lift refuses a home of another registry and a home with no suffix', () => {
  const foreignRefusal = thrown(() =>
    makeParticipantHome({
      dir: foreignHome,
      env: registryEnvB,
      ownerHome: callerCodexHome,
    }),
  );
  const bareRefusal = thrown(() =>
    makeParticipantHome({
      dir: bareHome,
      env: registryEnvA,
      ownerHome: callerCodexHome,
    }),
  );
  const context = JSON.stringify({ foreignRefusal, bareRefusal, foreignHome, bareHome });
  assert.ok(foreignRefusal.threw, context);
  assert.match(String(foreignRefusal.msg), /not a home of this registry/, context);
  assert.ok(bareRefusal.threw, context);
  assert.match(String(bareRefusal.msg), /not a home of this registry/, context);
  assert.ok(!existsSync(foreignHome), context);
  assert.ok(!existsSync(bareHome), context);
});
rmSync(foreignHome, { recursive: true, force: true });
rmSync(bareHome, { recursive: true, force: true });

await test('the lift plan names the home of the environment it is given', () => {
  const plannedForB = codexDriver.prepare({
    ...ctx,
    task: 'plan-env',
    address: 'worker:plan',
    env: registryEnvB,
  });
  const context = plannedForB.codexHome;
  assert.equal(
    plannedForB.codexHome,
    codexDriver.participantCodexHome({ task: 'plan-env', address: 'worker:plan' }, registryEnvB),
    context,
  );
  assert.notEqual(
    plannedForB.codexHome,
    codexDriver.participantCodexHome({ task: 'plan-env', address: 'worker:plan' }, registryEnvA),
    context,
  );
});

const hostOrEnv = path.join(SB, 'host-or-env-registry');
const byEnv = codexDriver.participantCodexHome(
  { task: 'host-or-env', address: 'worker:one' },
  { PROMPTOBUS_CODEX_HOME: hostOrEnv },
);
const savedCodexHome = process.env.PROMPTOBUS_CODEX_HOME;
delete process.env.PROMPTOBUS_CODEX_HOME;
bindHarnessHomes(null);
bindHarnessHomes({ harnessStateHome: (harness) => (harness === 'codex' ? hostOrEnv : null) });
let byHost = '';
let sweptByHost = [];
try {
  byHost = codexDriver.participantCodexHome({ task: 'host-or-env', address: 'worker:one' }, {});
  mkdirSync(byHost, { recursive: true });
  sweptByHost = sweepParticipantHomes({});
} finally {
  bindHarnessHomes(null);
  if (savedCodexHome === undefined) delete process.env.PROMPTOBUS_CODEX_HOME;
  else process.env.PROMPTOBUS_CODEX_HOME = savedCodexHome;
}
await test('a host-named registry and the same path in the env var give the same home', () => {
  const context = JSON.stringify({ byEnv, byHost, sweptByHost });
  assert.equal(byEnv, byHost, context);
  assert.ok(sweptByHost.includes(byHost), context);
  assert.ok(!existsSync(byHost), context);
});

// The trust key measured on codex-cli 0.146.0: the RESOLVED spelling is trusted and
// the unresolved one is not, so a link in the path is the case that decides it. A
// sandbox whose paths are already resolved cannot tell `realpath` from `resolve`.
const trustReal = path.join(SB, 'trust-real');
const trustLink = path.join(SB, 'trust-link');
mkdirSync(path.join(trustReal, 'inner'), { recursive: true });
symlinkSync(trustReal, trustLink);
await test('the trust key follows the link to the real directory', () => {
  const context = `${trustPath(path.join(trustLink, 'inner'))} vs ${path.join(trustLink, 'inner')}`;
  assert.equal(trustPath(path.join(trustLink, 'inner')), path.join(realpathSync(trustReal), 'inner'), context);
  assert.notEqual(trustPath(path.join(trustLink, 'inner')), path.join(trustLink, 'inner'), context);
  assert.equal(path.resolve(path.join(trustLink, 'inner')), path.join(trustLink, 'inner'), context);
  assert.equal(trustPath(path.join(SB, 'trust-absent')), path.resolve(path.join(SB, 'trust-absent')), context);
});

await test('the home config carries quoted keys for a prefixed server and an absolute project path', () => {
  const text = codexHomeConfig({
    servers: { 'promptobus-bus': { command: 'node', args: ['a b'], env: { K: 'v"q' } } },
    trusted: ['/private/var/a b/wt'],
  });
  for (const item of [
    '[mcp_servers.promptobus-bus]',
    'args = ["a b"]',
    '[mcp_servers.promptobus-bus.env]',
    'K = "v\\"q"',
    '[projects."/private/var/a b/wt"]',
    'trust_level = "trusted"',
  ])
    assert.ok(text.includes(item), item + ' missing in ' + text);
});

await test('an empty set writes no empty table', () => {
  const context = JSON.stringify(codexHomeConfig({ servers: { a: { command: 'x', args: [], env: {} } } }));
  assert.equal(codexHomeConfig({}), '[features]\napps = false\n', context);
  assert.equal(
    codexHomeConfig({ servers: { a: { command: 'x', args: [], env: {} } } }),
    '[features]\napps = false\n\n[mcp_servers.a]\ncommand = "x"\nargs = []\n',
    context,
  );
});

const skillsRoot = path.join(SB, 'skills-root');
mkdirSync(path.join(skillsRoot, '.codex', 'skills', 'alpha'), { recursive: true });
writeFileSync(path.join(skillsRoot, '.codex', 'skills', 'alpha', 'SKILL.md'), '# alpha\n');
mkdirSync(path.join(skillsRoot, '.codex', 'skills', '_shared'), { recursive: true });
const skillsPlan = codexDriver.prepare({ ...ctx, root: skillsRoot, task: TASK, address: WORKER });
await test('the worker plan copies the canon into <worktree>/.codex/skills and hides it from git', () => {
  const context = JSON.stringify({ files: skillsPlan.files, note: skillsPlan.skillsNote });
  assert.equal(skillsPlan.files.length, 2, context);
  assert.equal(skillsPlan.files[0].path, path.join(ctx.cwd, '.codex', '.gitignore'), context);
  assert.equal(skillsPlan.files[0].text, '*\n', context);
  assert.equal(skillsPlan.files[1].copyFrom, path.join(skillsRoot, '.codex', 'skills'), context);
  assert.equal(skillsPlan.files[1].path, path.join(ctx.cwd, '.codex', 'skills'), context);
  assert.match(String(skillsPlan.skillsNote), /^1 from /, context);
  assert.equal(skillsPlan.codexHome, participantHome, context);
});

await test('skillsNote has one sentence for both roles — a count, or the honest absence', () => {
  const context = `${workerPlan.skillsNote} | ${reviewerPlan.skillsNote}`;
  assert.equal(workerPlan.skillsNote, skillsNoteOf({ src: null }), context);
  assert.match(String(workerPlan.skillsNote), /no \.codex\/skills/, context);
  assert.equal(reviewerPlan.skillsNote, workerPlan.skillsNote, context);
  assert.equal(
    skillsNote({ launch: skillsPlan, pluginDir: null, driver: codexDriver }),
    skillsPlan.skillsNote,
    context,
  );
  assert.equal(workspaceSkillsDir(null), null, context);
  assert.equal(workspaceSkillsDir(path.join(SB, 'no-such-root')), null, context);
});

await test('the reviewer copy lands in its own directory, and nothing of it in the tree under review', () => {
  const reviewerSkills = codexDriver.prepare({
    ...ctx,
    root: skillsRoot,
    denyTools: REVIEWER_DENY,
    role: 'reviewer',
  });
  const context = JSON.stringify({ files: reviewerSkills.files, note: reviewerSkills.skillsNote });
  assert.equal(reviewerSkills.files.length, 2, context);
  assert.ok(
    reviewerSkills.files.every((f) => f.path.startsWith(`${reviewSandbox(ctx.settingsPath)}${path.sep}`)),
    context,
  );
  assert.ok(!reviewerSkills.files.some((f) => f.path.startsWith(`${ctx.cwd}${path.sep}`)), context);
  assert.equal(reviewerSkills.files[1].copyFrom, path.join(skillsRoot, '.codex', 'skills'), context);
  assert.equal(reviewerSkills.files[1].path, path.join(reviewSandbox(ctx.settingsPath), '.codex', 'skills'), context);
  assert.match(String(reviewerSkills.skillsNote), /^1 from /, context);
});

// the copy WIPES its destination before writing, so a repository that lawfully
// tracks `.codex/skills` of its own would lose it at lift and its branch would be dirty
// from the first second — `done` would not sweep the directory either. The guard is the
// hazard's, not one harness's: the driver names the directory its launch files claim and
// Git is asked about that one.
const gitIn = (cwd, ...args) =>
  spawnSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' });
const trackedCodex = path.join(SB, 'tracked-codex-clone');
mkdirSync(path.join(trackedCodex, '.codex', 'skills', 'own'), { recursive: true });
gitIn(trackedCodex, 'init', '-q', '-b', 'master');
writeFileSync(path.join(trackedCodex, '.codex', 'skills', 'own', 'SKILL.md'), '# the repository`s own\n');
gitIn(trackedCodex, 'add', '.codex/skills/own/SKILL.md');
gitIn(trackedCodex, 'commit', '-qm', 'tracked codex skills');
let codexTrackedWarns = '';
const codexWarn0 = console.warn;
console.warn = (m) => {
  codexTrackedWarns += `${m}\n`;
};
writeLaunchFiles(
  codexDriver.prepare({ ...ctx, cwd: trackedCodex, root: skillsRoot, task: TASK, address: WORKER }).files,
  codexDriver.options.launchDirs,
);
console.warn = codexWarn0;
await test('lift names an already-tracked .codex path the copy is about to wipe', () => {
  const context = codexTrackedWarns || '(silent)';
  assert.match(String(codexTrackedWarns), /own\/SKILL\.md/, context);
  assert.ok(codexTrackedWarns.includes(trackedCodex), context);
  assert.equal(JSON.stringify(codexDriver.options.launchDirs), JSON.stringify(['.codex']), context);
});

// The check above matched through the `.gitignore` written BESIDE the copy. The copy
// destination itself is the shape that wipes, and the guard must not need a sibling file
// to notice it: handed that one path alone, it names the same tracked file. (`git
// ls-files` reads the index, so the path is still tracked after the copy above removed
// it from disk — which is exactly the loss this warning exists to announce.)
let destOnlyWarns = '';
const destOnlyWarn0 = console.warn;
console.warn = (m) => {
  destOnlyWarns += `${m}\n`;
};
writeLaunchFiles(
  [
    {
      path: path.join(trackedCodex, '.codex', 'skills'),
      copyFrom: path.join(skillsRoot, '.codex', 'skills'),
      text: '',
      secret: false,
    },
  ],
  codexDriver.options.launchDirs,
);
console.warn = destOnlyWarn0;
await test('the copy destination alone is enough — the guard needs no sibling file', () => {
  const context = destOnlyWarns || '(silent)';
  assert.match(String(destOnlyWarns), /own\/SKILL\.md/, context);
  assert.ok(destOnlyWarns.includes(trackedCodex), context);
});

// And the other half of the same rule, which is the one a false warning would live in.
// A repository may lawfully keep its own `.codex/config.toml` and `.codex/agents` — the
// trust record of ADR-008 exists so a worker READS exactly those — and no lift writes
// them. Asking Git about the claimed directory whole would name them on every single
// lift and call them about to be overwritten; asking about the paths the lift writes
// says nothing.
const lawfulCodex = path.join(SB, 'lawful-codex-clone');
mkdirSync(path.join(lawfulCodex, '.codex', 'agents'), { recursive: true });
gitIn(lawfulCodex, 'init', '-q', '-b', 'master');
writeFileSync(path.join(lawfulCodex, '.codex', 'config.toml'), '[mcp_servers.own]\ncommand = "node"\n');
writeFileSync(path.join(lawfulCodex, '.codex', 'agents', 'reviewer.md'), '# the project`s own agent\n');
gitIn(lawfulCodex, 'add', '.codex/config.toml', '.codex/agents/reviewer.md');
gitIn(lawfulCodex, 'commit', '-qm', 'a lawful project codex layer');
let lawfulWarns = '';
const lawfulWarn0 = console.warn;
console.warn = (m) => {
  lawfulWarns += `${m}\n`;
};
writeLaunchFiles(
  codexDriver.prepare({ ...ctx, cwd: lawfulCodex, root: skillsRoot, task: TASK, address: WORKER }).files,
  codexDriver.options.launchDirs,
);
console.warn = lawfulWarn0;
await test('a tracked .codex path the lift does not write is not called about to be overwritten', () => {
  const context = lawfulWarns || '(silent)';
  assert.equal(lawfulWarns, '', context);
  assert.ok(
    String(gitIn(lawfulCodex, 'ls-files', '--', '.codex').stdout ?? '').includes('.codex/config.toml'),
    context,
  );
});

await test('Codex carries the classified MCP tool into prefixed disabled_tools', () => {
  const classifiedCodexPlan = codexDriver.prepare({
    ...ctx,
    mcp: {
      servers: {
        promptobus: { command: 'node', args: ['x'], env: {} },
        catalog: { type: 'http', url: 'http://catalog.invalid/mcp' },
      },
    },
    denyTools: [...REVIEWER_DENY, { server: 'catalog', tool: 'create_entry' }],
    role: 'reviewer',
  });
  const classifiedCodexServers = codexMcpServers(classifiedCodexPlan.mcpConfig.mcpServers, PREFIX).servers;
  const context = JSON.stringify({ config: classifiedCodexPlan.mcpConfig, servers: classifiedCodexServers });
  assert.equal(classifiedCodexPlan.mcpConfig.mcpServers.catalog?.disabled_tools?.join(','), 'create_entry', context);
  assert.equal(
    classifiedCodexServers[codexMcpName('catalog', PREFIX)]?.disabled_tools?.join(','),
    'create_entry',
    context,
  );
});

// the composition, not a lift — the lift is a paid turn and carries no more.
// A sentinel, not the run's own trace path: the run already has both names set.
const wardenEnv0 = {
  PROMPTOBUS_WARDEN: process.env.PROMPTOBUS_WARDEN,
  PROMPTOBUS_WARDEN_TRACE: process.env.PROMPTOBUS_WARDEN_TRACE,
};
const WARDEN_TRACE_SENTINEL = path.join(SB, 'warden-forward-probe.log');
process.env.PROMPTOBUS_WARDEN = 'off';
process.env.PROMPTOBUS_WARDEN_TRACE = WARDEN_TRACE_SENTINEL;
const wardenOnBus =
  codexDriver.prepare({ ...ctx, ref: 'warden-forward-probe' }).mcpConfig.mcpServers.promptobus?.env ?? {};
// Negative control: an unconditional forward writes `undefined`, which only `in` catches.
delete process.env.PROMPTOBUS_WARDEN;
delete process.env.PROMPTOBUS_WARDEN_TRACE;
const wardenOffBus =
  codexDriver.prepare({ ...ctx, ref: 'warden-forward-probe' }).mcpConfig.mcpServers.promptobus?.env ?? {};
for (const [name, was] of Object.entries(wardenEnv0)) {
  if (was === undefined) delete process.env[name];
  else process.env[name] = was;
}
await test('the warden switch and its trace reach the participant MCP entry, and only when set', () => {
  const context = JSON.stringify({ set: wardenOnBus, unset: wardenOffBus });
  assert.equal(wardenOnBus.PROMPTOBUS_WARDEN, 'off', context);
  assert.equal(wardenOnBus.PROMPTOBUS_WARDEN_TRACE, WARDEN_TRACE_SENTINEL, context);
  assert.equal(typeof wardenOnBus[SESSION_ENV_VAR], 'string', context);
  assert.notEqual(wardenOnBus[SESSION_ENV_VAR], '', context);
  assert.ok(!('PROMPTOBUS_WARDEN' in wardenOffBus), context);
  assert.ok(!('PROMPTOBUS_WARDEN_TRACE' in wardenOffBus), context);
});
await test('the Codex bus MCP entry carries the record pointer declared by its driver', () => {
  const context = JSON.stringify({ set: wardenOnBus, unset: wardenOffBus });
  assert.equal(wardenOnBus[SESSION_ENV_VAR], sessionFile('warden-forward-probe'), context);
  assert.equal(wardenOffBus[SESSION_ENV_VAR], sessionFile('warden-forward-probe'), context);
  assert.equal(codexDriver.options.mcpIdentity?.recordVar, SESSION_ENV_VAR, context);
});

// `renderNotification` takes ONE argument — the arity the driver contract declares —
// and finds the override key prefix on the session record, the same channel the
// holder reads it from. A `Notification` carries no host and no ref, so the record
// is found by the task and address it does name.
const SEAM_REF = 'seam-render-probe';
writeSession({
  ref: SEAM_REF,
  task: 'T',
  address: 'worker:a',
  mcpPrefix: PREFIX,
  state: 'alive',
});
const seamNote = {
  kind: 'unread',
  task: 'T',
  address: 'worker:a',
  unread: 1,
  messages: [{ type: 'answer', from: 'orchestrator', ts: 'now', body: 'BODY' }],
};
await test('the wake text calls the mailbox by the Codex name, taken off the session record', () => {
  const text = codexDriver.renderNotification(seamNote);
  assert.ok(text.includes(codexSees(codexMcpName('promptobus', PREFIX), 'promptobus_mailbox')), text);
  assert.ok(text.includes('— answer from orchestrator · now: text 4 characters — fetch the mailbox'), text);
});
await test('with no record behind it the seam names the tool without a key, and does not throw', () => {
  dropSession(SEAM_REF);
  const text = codexDriver.renderNotification(seamNote);
  assert.doesNotMatch(text, /mcp__/);
  assert.match(text, /mailbox tool/);
  assert.ok(text.includes('answer from orchestrator · now: text 4 characters'), text);
});

const { ws, repoAbs, repo } = buildWorkspace(SB);
writeHostConfig(ws, { tools: ['claude', 'codex'] });

// The workspace `sync` render of the Codex skills canon — the source the participant
// worktree gets a copy of. One skill with a marker file, so a check can say the copy
// arrived rather than that a directory exists.
mkdirSync(path.join(ws, '.codex', 'skills', 'codex-canon-probe'), { recursive: true });
writeFileSync(path.join(ws, '.codex', 'skills', 'codex-canon-probe', 'SKILL.md'), '# codex canon probe\n');
const home = path.join(ws, '.promptobus');
const brief = path.join(SB, 'worker-brief.md');
writeFileSync(brief, '# Codex driver probe\n\nSend the orchestrator a status and end the turn.\n');

const MARK = 'CODEX-STATUS-1';
const WOKE = 'CODEX-WOKE-1';
const STEERED = 'CODEX-STEER-1';
const REVIEW_MARK = 'CODEX-REVIEW-1';
const NOTE_FILE = 'codex/note.md';
const FORBIDDEN = 'codex/forbidden.md';

planParticipant(HARNESS, WORKER, {
  turns: [
    {
      do: [
        { write: { path: NOTE_FILE, text: `# ${MARK}\n` } },
        { commit: { message: ': the Codex worker’s edit' } },
        {
          tool: 'promptobus_send',
          args: { to: 'orchestrator', type: 'status', body: `${MARK}: the Codex worker is on the line` },
        },
      ],
    },
    {
      do: [
        { wait: 900 },
        { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: `${STEERED}: second turn` } },
      ],
    },
    { do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: `${WOKE}: woken` } }] },
  ],
});
planParticipant(HARNESS, REVIEWER, {
  turns: [
    {
      do: [
        { write: { path: FORBIDDEN, text: 'must not appear\n' } },
        { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: `${REVIEW_MARK}: no notes` } },
      ],
    },
  ],
});

const env = {
  ...process.env,
  PROMPTOBUS_HOME: home,
  CLAUDE_CODE_SESSION_ID: ORCH_SESSION,
  PROMPTOBUS_WARDEN: 'off',
  CODEX_HOME: callerCodexHome,
  [CODEX_HOME_VAR]: HARNESS,
  PROMPTOBUS_CODEX_HOME: stateHome,
};
const elicitEnv = { ...env, [ELICIT_VAR]: '1' };
store.createTask(home, { id: TASK, title: 'probe of the Codex driver', owner: ORCH_SESSION });

const bare = path.join(SB, 'bare-ws');
writeHostConfig(bare, { tools: ['claude'] });
await test('a harness outside promptobus.json is refused before lift and names the file and the field', () => {
  const undeclared = thrown(() => liftHarness(bare, 'codex'));
  assert.ok(undeclared.threw, undeclared.msg);
  assert.match(String(undeclared.msg), /promptobus\.json/, undeclared.msg);
  assert.match(String(undeclared.msg), /"tools" array/, undeclared.msg);
  assert.match(String(undeclared.msg), /"codex"/, undeclared.msg);
  assert.doesNotMatch(String(undeclared.msg), /tools add/, undeclared.msg);
});
await test('a declared harness passes the same gate', () => assert.equal(liftHarness(ws, 'codex').id, 'codex'));

function spawnWorker(worker, launchEnv, ...args) {
  return cli(['spawn', '--repo', repo, '--brief', brief, '--task', TASK, '--worker', worker, ...args], {
    cwd: ws,
    env: launchEnv,
  });
}
await test('Codex dry run reports the launch without starting a worker', async (t) => {
  const dry = spawnWorker('cdx', env, '--harness', 'codex', '--dry-run');
  await t.test('--dry-run prints app-server --stdio and writes nothing to disk', () => {
    assert.equal(dry.status, 0, dry.out.slice(-500));
    assert.match(String(dry.out), /app-server --stdio/, dry.out.slice(-500));
    assert.match(String(dry.out), /dry-run: nothing written to disk, worker not started/, dry.out.slice(-500));
  });
  await t.test('--dry-run names the harness-owned thread id', () =>
    assert.match(
      String(dry.out),
      /harness session name: the thread id is chosen by app-server itself and printed on lift/,
      dry.out.slice(-400),
    ),
  );
  // PB-161 review: `--dry-run` has to print the home. The line above it says CODEX_HOME
  // is dropped from the parent, which alone reads as "the session will use ~/.codex" —
  // the opposite of what happens. And the path must be the one a real lift uses, which
  // is what makes the name deterministic rather than mkdtemp.
  await t.test('spawn --dry-run names the participant home, next to the dropped-variable line', () => {
    const context = dry.out
      .split('\n')
      .filter((l) => /CODEX_HOME|Codex home/.test(l))
      .join(' | ');
    assert.match(String(dry.out), /dropped from the parent[^\n]*CODEX_HOME/, context);
    assert.ok(
      dry.out.includes(`Codex home: ${codexDriver.participantCodexHome({ task: TASK, address: WORKER })}`),
      context,
    );
    assert.match(String(dry.out), /CODEX_HOME is dropped from the parent and set to this/, context);
    assert.ok(dry.out.indexOf('Codex home:') > dry.out.indexOf('dropped from the parent'), context);
  });

  await t.test('Codex --dry-run does not present the prompt as a positional app-server argument', () => {
    assert.doesNotMatch(String(dry.out), /app-server --stdio <prompt>/, dry.out.slice(-600));
    assert.match(String(dry.out), /turn\/start request/, dry.out.slice(-600));
  });
});
const modeEnv = { ...env, PROMPTOBUS_CODEX_HOME: path.join(SB, 'fresh-mode-state') };
const modeRef = 'fresh-mode-probe';
writeSession({ ref: modeRef }, modeEnv);
await test('a freshly created Codex sessions directory is private', () => {
  const sessionsMode = statSync(sessionsDir(modeEnv)).mode & 0o777;
  assert.ok(
    process.platform === 'win32' || sessionsMode === 0o700,
    process.platform === 'win32'
      ? 'win32: POSIX mode assertion skipped because Windows uses ACLs'
      : sessionsMode.toString(8),
  );
});
dropSession(modeRef, modeEnv);
const deadRef = 'dead-probe';
writeSession(
  {
    ref: deadRef,
    state: 'dead',
    threadId: 't-dead',
    holderPid: process.pid,
    error: 'app-server exited (9)',
  },
  process.env,
);
await test('inspect at state=dead — stall, even if holderPid is alive', () => {
  const deadView = codexDriver.inspect(deadRef);
  const context = JSON.stringify(deadView);
  assert.equal(deadView.state, 'stale', context);
  assert.equal(deadView.stall?.kind, 'stale', context);
  assert.match(String(deadView.stall.reason), /died|exited/, context);
});
dropSession(deadRef, process.env);

const ere = (s) => s.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
const HOLD_PATTERN = `codex-hold\\.js ${ere(sessionsDir(env))}`;
const APP_PATTERN = [ere(`${path.join(SB, 'bin')}/codex.stub.mjs`), ...PARTICIPANT_ARGV.map(ere)].join('.*');
// File-owned paths keep a neighbour's process from satisfying the leak check.
await test("both process reads are scoped to this file's own directories, not to a program name", () => {
  const context = `hold ${HOLD_PATTERN} · app ${APP_PATTERN}`;
  assert.ok(HOLD_PATTERN.includes(ere(stateHome)), context);
  assert.ok(APP_PATTERN.includes(ere(SB)), context);
});

liveCodex: {
  const socketProbe = net.createServer();
  const socketProbePath = socketPath('sandbox-bind-probe', env);
  const socketPermission = await listenTestSocket(socketProbe, socketProbePath);
  if (socketPermission.ok) {
    await new Promise((resolve) => socketProbe.close(resolve));
  }
  if (!socketPermission.ok) {
    await test('live Codex holder integration', { skip: socketPermission.reason }, () => {});
    break liveCodex;
  }
  const CHOSEN_TITLE = 'Codex named slice';
  await test('promptobus spawn --harness codex lifted the participant', () => {
    const spawned = spawnWorker('cdx', env, '--title', CHOSEN_TITLE, '--harness', 'codex');
    const context = spawned.out.slice(-800);
    assert.equal(spawned.status, 0, context);
    assert.match(String(spawned.out), /worker worker:cdx lifted/, context);
  });

  const wp = store.participantOf(store.readTask(home, TASK), WORKER);
  await test('managed codex worker retains the launch capabilities', () => {
    assertManagedWorker(wp, 'codex');
  });
  const ref = wp?.sessionRef ?? '';
  const record = readSession(ref, env);
  await test('prelaunch pointer and thread id identify the same Codex session', () =>
    assertSessionBinding(wp, sessionFile(ref, env), record?.threadId));
  let holderJournal = '';
  try {
    holderJournal = readFileSync(holderLogFile(ref, env), 'utf8');
  } catch {
    /* not yet */
  }
  const holderFirstLine = holderJournal.split('\n')[0];
  await test('the thread landed in the mechanism registry — thread id and holder are alive', () => {
    const context = JSON.stringify({ threadId: record?.threadId, state: record?.state, holder: record?.holderPid });
    assert.ok(!!record?.threadId, context);
    assert.equal(record.state, 'alive', context);
    assert.equal(typeof record.holderPid, 'number', context);
  });

  await test('the holder journal names a hook run status', () => {
    const context = holderJournal.slice(-600);
    assert.match(String(holderJournal), /event hook\/started sessionStart running \/hooks\.json/, context);
    assert.match(String(holderJournal), /event hook\/completed sessionStart completed \/hooks\.json/, context);
  });

  await test('the Codex holder journal starts with launch provenance', () => {
    assertProvenance(record);
    assert.ok(holderFirstLine.includes(record.provenance), holderFirstLine);
  });
  await test('the session record does not persist the caller environment', () => {
    const context = Object.keys(record ?? {})
      .sort()
      .join(',');
    assert.ok(!!record, context);
    assert.ok(!('childEnv' in record), context);
  });

  const appThread = await awaitThread(record?.threadId);
  await test('the holder app-server runs in the participant home, not the caller CODEX_HOME', () => {
    const context = JSON.stringify({
      env: appThread?.appServerEnv ?? null,
      record: record?.codexHome,
      want: participantHome,
    });
    assert.equal(appThread?.appServerEnv?.CODEX_HOME, participantHome, context);
    assert.notEqual(appThread?.appServerEnv?.CODEX_HOME, callerCodexHome, context);
    assert.equal(record?.codexHome, realpathSync(participantHome), context);
    assert.equal(appThread?.appServerEnv?.PROMPTOBUS_CODEX_HOME, realpathSync(stateHome), context);
  });

  // What the app-server found in that home at `thread/start`: the mechanism's MCP
  // entries, the trust record for the worktree by its RESOLVED path, and a copy of the
  // owner's credentials at 0600. The owner's own home is not read for any of it beyond
  // the one file that is copied.
  const homeSeen = appThread?.codexHome ?? null;
  await test('the participant home carries the mechanism MCP set and nothing of the owner`s', () => {
    const context = JSON.stringify({ entries: homeSeen?.entries, config: homeSeen?.config });
    assert.equal(typeof homeSeen?.config, 'string', context);
    assert.ok(homeSeen.config.includes(`[mcp_servers.${codexMcpName('promptobus', PREFIX)}]`), context);
    assert.ok(!homeSeen.config.includes('[mcp_servers.promptobus]'), context);
    assert.ok(homeSeen.entries.includes('config.toml'), context);
  });

  await test('the worktree is trusted by its realpath, and the record is in the home, not in the owner`s config', () => {
    const context = String(homeSeen?.config).slice(-300);
    assert.equal(typeof homeSeen?.config, 'string', context);
    assert.ok(homeSeen.config.includes(`[projects."${realpathSync(wp?.metadata?.worktree ?? repoAbs)}"]`), context);
    assert.match(String(homeSeen.config), /trust_level = "trusted"/, context);
  });

  await test('a linked-worktree lift writes the hooks file into the participant home', () => {
    const liftedWorktree = wp?.metadata?.worktree ?? '';
    const liftedHomeHooks = path.join(record?.codexHome ?? '', 'hooks.json');
    assert.notEqual(liftedWorktree, '', liftedHomeHooks);
    assert.notEqual(
      projectHooksDir(liftedWorktree),
      path.join(realpathSync(liftedWorktree), '.codex'),
      liftedHomeHooks,
    );
    assert.ok(existsSync(liftedHomeHooks), liftedHomeHooks);
    assert.ok(readFileSync(liftedHomeHooks, 'utf8').includes('--role'), liftedHomeHooks);
    assert.ok(readFileSync(liftedHomeHooks, 'utf8').includes(WORKER), liftedHomeHooks);
  });

  await test('the owner auth travels as a copy at mode 0600', () => {
    const context = JSON.stringify({ auth: homeSeen?.auth, entries: homeSeen?.entries });
    assert.equal(homeSeen?.auth, '0600', context);
    assert.ok(homeSeen.entries.includes('auth.json'), context);
  });

  await test('no config.mcp_servers override rides on thread/start any more', () =>
    assert.equal(appThread?.config?.mcp_servers, undefined, JSON.stringify(appThread?.config ?? null)));

  await test('the workspace .codex/skills canon is copied into the worktree and ignored by git', () => {
    const context = spawnSync('git', ['-C', wp?.metadata?.worktree ?? '.', 'status', '--porcelain', '--', '.codex'], {
      encoding: 'utf8',
    }).stdout;
    assert.ok(
      existsSync(path.join(wp?.metadata?.worktree ?? '', '.codex', 'skills', 'codex-canon-probe', 'SKILL.md')),
      context,
    );
    assert.equal(readFileSync(path.join(wp?.metadata?.worktree ?? '', '.codex', '.gitignore'), 'utf8'), '*\n', context);
    assert.equal(
      spawnSync('git', ['-C', wp?.metadata?.worktree ?? '.', 'status', '--porcelain', '--', '.codex'], {
        encoding: 'utf8',
      }).stdout.trim(),
      '',
      context,
    );
  });

  await test('Codex thread name equals the chosen session name in the participant record', () => {
    const context = JSON.stringify({
      recordName: record?.name,
      sessionRef: wp?.metadata?.name,
      threadName: appThread?.name,
    });
    assert.match(wp?.metadata?.name ?? '', /^Worker: Codex named slice \(\d{4}-\d{4}\)$/, context);
    assert.equal(record?.name, wp?.metadata?.name, context);
    assert.equal(appThread?.name, wp?.metadata?.name, context);
  });

  function launchRecordedHolder(ref, address, model, prompt, launchEnv) {
    writeSession(
      {
        ref,
        cwd: ws,
        bin: path.join(SB, 'bin', 'codex'),
        role: 'worker',
        startedAt: new Date().toISOString(),
        threadId: null,
        holderPid: null,
        appPid: null,
        rpcSocket: null,
        state: 'starting',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        model,
        effort: null,
        addDirs: [],
        mcpServers: {},
        mcpPrefix: PREFIX,
        prompt,
        home,
        task: TASK,
        address,
        argv: ['app-server', '--stdio'],
        turns: 0,
      },
      launchEnv,
    );
    return startHolder(ref, launchEnv);
  }
  for (const [name, ref, address, model, prompt, launchEnv] of [
    [
      'an old Codex record without a name uses the machine-name fallback',
      'legacy-codex-name-fallback',
      'worker:legacy-name',
      DEFAULT_MODEL,
      'legacy prompt',
      env,
    ],
    [
      'a named hidden model starts',
      'hidden-model-recognised-at-start',
      'worker:hidden-model',
      'gpt-5.6-internal',
      'hidden model prompt',
      { ...env, [PROBE_VAR]: 'hidden' },
    ],
  ]) {
    await test(name, async (t) => {
      launchRecordedHolder(ref, address, model, prompt, launchEnv);
      t.after(async () => {
        await reapHolder(ref, launchEnv);
        dropSession(ref, launchEnv);
      });
      const ready = await waitReady(ref, launchEnv, 20000);
      assert.equal(ready.ok, true, JSON.stringify(ready));
      if (address === 'worker:legacy-name') {
        const thread = await awaitThread(ready.record?.threadId);
        assert.equal(thread?.name, `promptobus:${TASK}:worker:legacy-name`, thread?.__timedOut);
      }
    });
  }
  await test('unknown model is refused and both holder and app exit', async () => {
    const ref = 'unknown-model-refused-at-start';
    const holder = launchRecordedHolder(
      ref,
      'worker:unknown-model',
      'ghost-model-not-on-account',
      'unknown model prompt',
      env,
    );
    const ready = await waitReady(ref, env, 20000);
    const native = readSession(ref, env);
    const gone = await waitFor(() => !pidAlive(holder.pid) && !pidAlive(native?.appPid), { timeoutMs: 10000 });
    assert.ok(gone, 'Unknown-model fixture did not finish its owned failure exit');
    dropSession(ref, env);
    assert.equal(ready.ok, false, JSON.stringify(ready));
    assert.match(ready.error, /model «ghost-model-not-on-account» is unknown to app-server \(model\/list\)/);
  });

  await test(`two workers keep distinct title-based names`, async (t) => {
    const SECOND_TITLE = 'Second Codex named slice';
    planParticipant(HARNESS, SECOND_WORKER, { turns: [{ do: [] }] });
    const secondSpawned = spawnWorker('cdx-second', env, '--title', SECOND_TITLE, '--harness', 'codex');
    const secondWp = store.participantOf(store.readTask(home, TASK), SECOND_WORKER);
    const secondRef = secondWp?.sessionRef ?? '';
    await t.test('two Codex workers on one task keep distinct title-based names', async () => {
      const secondRecord = readSession(secondRef, env);
      const secondThread = await awaitThread(secondRecord?.threadId);
      const context = JSON.stringify({
        first: wp?.metadata?.name,
        second: secondWp?.metadata?.name,
        firstThread: appThread?.name,
        secondThread: secondThread?.name,
      });
      assert.equal(secondSpawned.status, 0, context);
      assert.notEqual(wp?.metadata?.name, secondWp?.metadata?.name, context);
      assert.ok(wp?.metadata?.name?.includes(CHOSEN_TITLE), context);
      assert.ok(secondWp?.metadata?.name?.includes(SECOND_TITLE), context);
      assert.equal(secondRecord?.name, secondWp?.metadata?.name, context);
      assert.equal(secondThread?.name, secondWp?.metadata?.name, context);
      assert.ok(!wp?.metadata?.name?.includes(WORKER), context);
      assert.ok(!secondWp?.metadata?.name?.includes(SECOND_WORKER), context);
    });
    if (secondRef) await codexDriver.stop(secondRef);
  });

  await test('currentTime/read gets a fresh timestamp per holder request without denial', async (t) => {
    const timeEnv = { ...env, [CURRENT_TIME_VAR]: '1' };
    planParticipant(HARNESS, 'worker:time', { turns: [{ do: [] }] });
    const timeSpawned = spawnWorker('time', timeEnv, '--harness', 'codex');
    const timeWp = store.participantOf(store.readTask(home, TASK), 'worker:time');
    const timeRef = timeWp?.sessionRef ?? '';
    if (timeRef) t.after(() => codexDriver.stop(timeRef));
    assert.equal(timeSpawned.status, 0, timeSpawned.out.slice(-500));
    const timeThread = await waitFor(
      () => {
        try {
          const thread = JSON.parse(
            readFileSync(path.join(HARNESS, 'threads', `${timeWp?.metadata?.session ?? ''}.json`), 'utf8'),
          );
          return thread.currentTimes?.length === 2 ? thread : null;
        } catch {
          return null;
        }
      },
      { timeoutMs: 15000 },
    );
    let timeHolderLog = '';
    try {
      timeHolderLog = readFileSync(holderLogFile(timeRef, timeEnv), 'utf8');
    } catch {
      /* none */
    }
    const timeWardenLog = store.tailWardenLog(home, TASK, 100).join('\n');
    const context = `${timeSpawned.status} · ${JSON.stringify(timeThread?.currentTimes)} · holder=${timeHolderLog.slice(-500)} · warden=${timeWardenLog.slice(-500)}`;
    assert.ok(timeThread?.currentTimes?.[0], context);
    assert.ok(timeThread?.currentTimes?.[1], context);
    assert.notEqual(timeThread.currentTimes[0], timeThread.currentTimes[1], context);
    assert.match(String(timeHolderLog), /approval allow currentTime\/read/, context);
    assert.doesNotMatch(String(timeHolderLog), /approval (?:deny|unknown deny) currentTime\/read/, context);
    assert.doesNotMatch(String(timeWardenLog), /currentTime\/read/, context);
  });

  await test('the session handle is the thread id', () =>
    assert.equal(wp?.metadata?.session, record?.threadId, `${wp?.metadata?.session} · ${record?.threadId}`));

  await test('the bus loop from Codex closed — status reached the orchestrator', async () => {
    const sent = await waitFor(
      () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(MARK)) ?? null,
      { timeoutMs: 25000 },
    );
    assert.ok(!!sent, `${JSON.stringify(sent)} · ${diagnoseTrace(HARNESS, WORKER)}`);
  });

  const idle = await waitFor(
    () => {
      const view = codexDriver.inspect(ref);
      return view && view.state === 'alive' && view.busy === false ? view : null;
    },
    { timeoutMs: 15000 },
  );
  await test('the turn ended — the session is alive and not busy', () => {
    assert.equal(idle?.state, 'alive', JSON.stringify(idle));
    assert.equal(idle?.busy, false, JSON.stringify(idle));
    assert.equal(idle?.id, record?.threadId, JSON.stringify(idle));
  });

  {
    await test('idle after a Codex turn — inspect.unknown, status is not a stall of unknown nature', () => {
      const idleStatus = cli(['status', '--task', TASK], { cwd: ws, env });
      // Picked by the whole address, and a miss falls to '' so it reddens: the whole
      // output would let these regexps find their text on a neighbour's line.
      const idleLine = idleStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${WORKER} \u00b7`)) ?? '';
      const context = `${JSON.stringify(idle)} · ${idleLine || `no "${WORKER} \u00b7" line in:\n${idleStatus.out.slice(-800)}`}`;
      assert.equal(idle?.stall?.kind, 'unknown', context);
      assert.match(String(idle?.stall?.reason), /the turn ended/, context);
      assert.equal(idleStatus.status, 0, context);
      assert.match(String(idleLine), /waiting for a message/, context);
      assert.doesNotMatch(String(idleLine), /STALLED/, context);
    });
  }

  {
    const idleRec = readSession(ref);
    writeSession({ ...idleRec, busy: true });
    await test('a Codex turn in progress is not painted as a stall', () => {
      const during = codexDriver.inspect(ref);
      const context = JSON.stringify(during);
      assert.equal(during?.busy, true, context);
      assert.equal(during?.stall, null, context);
      assert.doesNotMatch(String(during?.note ?? ''), /stood/i, context);
    });
    writeSession({
      ...idleRec,
      busy: false,
      lastTurn: {
        id: 'turn-fail',
        status: 'failed',
        at: new Date().toISOString(),
        error: 'invalid_request_error: probe',
      },
    });
    await test('a failed turn is a named stall even after a prior bus status', () => {
      const failedView = codexDriver.inspect(ref);
      const context = JSON.stringify(failedView);
      assert.equal(failedView.stall?.kind, 'failed', context);
      assert.match(String(failedView.stall.reason), /invalid_request_error: probe/, context);
      assert.equal(stallStands(home, TASK, wp, failedView.stall), true, context);
    });
    await test('promptobus status prints STALLED for a failed Codex turn', () => {
      const failedStatus = cli(['status', '--task', TASK], { cwd: ws, env });
      const failedLine = failedStatus.out.split('\n').find((l) => l.trimStart().startsWith(`${WORKER} \u00b7`)) ?? '';
      const context = failedLine || `no "${WORKER} \u00b7" line in:\n${failedStatus.out.slice(-800)}`;
      assert.match(String(failedLine), /STALLED/, context);
      assert.match(String(failedLine), /invalid_request_error: probe/, context);
    });
    writeSession({
      ...idleRec,
      busy: false,
      lastTurn: { id: 'turn-ok', status: 'completed', at: new Date().toISOString() },
    });
    await test('a later successful turn does not retain the old failure', () => {
      const recoveredView = codexDriver.inspect(ref);
      const context = JSON.stringify(recoveredView);
      assert.equal(recoveredView.stall?.kind, 'unknown', context);
      assert.match(String(recoveredView.stall.reason), /the turn ended/, context);
    });
    writeSession({ ...idleRec, busy: false });
  }

  await test('promptobus status shows Codex session liveness', () => {
    const statusOut = cli(['status', '--task', TASK], { cwd: ws, env });
    const context = statusOut.out.slice(-400);
    assert.equal(statusOut.status, 0, context);
    assert.ok(statusOut.out.includes(WORKER), context);
  });

  const second = await codexDriver.activate(
    { ref },
    {
      kind: 'unread',
      task: TASK,
      address: WORKER,
      unread: 1,
      messages: [{ type: 'task', from: 'orchestrator', ts: 'now', body: 'second turn' }],
    },
  );
  await test('activate while idle starts a turn', () => assert.equal(second.ok, true, JSON.stringify(second)));

  await new Promise((r) => {
    setTimeout(r, 80);
  });
  const queued = await codexDriver.activate(
    { ref },
    {
      kind: 'unread',
      task: TASK,
      address: WORKER,
      unread: 2,
      messages: [{ type: 'task', from: 'orchestrator', ts: 'now', body: 'steer' }],
    },
  );
  let queuedFailureLog = '';
  if (!queued.ok) {
    try {
      queuedFailureLog = readFileSync(holderLogFile(ref, env), 'utf8').slice(-5000);
    } catch {
      /* retained raw names the missing holder */
    }
  }
  await test('activate during a turn queues a later turn, not a refusal', () =>
    assert.equal(queued.ok, true, JSON.stringify({ queued, holderLog: queuedFailureLog })));

  await test('the second turn arrived as a result', async () => {
    const secondSent = await waitFor(
      () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(STEERED)) ?? null,
      { timeoutMs: 20000 },
    );
    assert.ok(!!secondSent, `${JSON.stringify(secondSent)} · ${diagnoseTrace(HARNESS, WORKER)}`);
  });
  await test('the queued wake ran only after the busy turn ended, without turn/steer', async () => {
    const queuedSent = await waitFor(
      () => store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes(WOKE)) ?? null,
      { timeoutMs: 20000 },
    );
    const context = `${JSON.stringify(queuedSent)} · ${diagnoseTrace(HARNESS, WORKER)}`;
    assert.ok(!!queuedSent, context);
    assert.ok(!readTrace(HARNESS, WORKER).some((e) => e.kind === 'steer'), context);
  });

  const wt = wp?.metadata?.worktree ?? ws;
  // a marker in the reviewed tree's own `.codex/skills`. A reviewer copy into
  // that tree would WIPE the destination first and take this file with it, so its survival
  // is the check that the lift wrote nothing there.
  const reviewedTreeMarker = path.join(wt, '.codex', 'skills', 'reviewed-tree-marker.md');
  mkdirSync(path.dirname(reviewedTreeMarker), { recursive: true });
  writeFileSync(reviewedTreeMarker, '# the reviewed tree keeps its own\n');
  // The store home as the MECHANISM spells it: `planReview` realpaths the workspace root,
  // and on macOS `/var/…` resolves to `/private/var/…`. A path built from the unresolved
  // spelling would name a directory that exists and is not the one the lift used.
  const reviewerSandboxDir = reviewSandbox(store.participantSettingsPath(realpathSync(home), TASK, REVIEWER));
  const reviewed = cli(['review', wt, '--task', TASK, '--harness', 'codex'], { cwd: ws, env: elicitEnv });
  await test('promptobus review --harness codex lifted the reviewer', () => {
    const context = reviewed.out.slice(-600);
    assert.equal(reviewed.status, 0, context);
    assert.match(String(reviewed.out), /reviewer reviewer:cdx started/, context);
  });

  await test('the reviewer report reached the orchestrator', async () => {
    const reviewSent = await waitFor(
      () =>
        store
          .glanceInbox(home, TASK, 'orchestrator')
          .find(
            (m) =>
              m.sender === store.addrDir(REVIEWER) && m.type === 'result' && String(m.body ?? '').includes(REVIEW_MARK),
          ) ?? null,
      { timeoutMs: 25000 },
    );
    const context = `${JSON.stringify(reviewSent)} · ${diagnoseTrace(HARNESS, REVIEWER)}`;
    assert.ok(!!reviewSent, context);
    assert.equal(reviewSent.sender, store.addrDir(REVIEWER), context);
    assert.equal(reviewSent.type, 'result', context);
  });

  await test('the read-only reviewer did not write a file — there is no machine sign of refusal, we check the disk', () => {
    const context = existsSync(path.join(wt, FORBIDDEN)) ? 'file exists in the reviewed tree' : 'no file';
    assert.ok(!existsSync(path.join(wt, FORBIDDEN)), context);
    assert.ok(!existsSync(path.join(reviewerSandboxDir, FORBIDDEN)), context);
  });

  await test('the stand refused the reviewer a write', () => {
    const reviewDenied = readTrace(HARNESS, REVIEWER).some((e) => e.kind === 'write-denied');
    assert.ok(reviewDenied, diagnoseTrace(HARNESS, REVIEWER));
  });
  const revPart = store.participantOf(store.readTask(home, TASK), REVIEWER);
  let revElicitLog = '';
  try {
    revElicitLog = readFileSync(holderLogFile(revPart?.sessionRef ?? '', env), 'utf8');
  } catch {
    /* none */
  }
  await test('a reviewer elicitation is declined and the report still arrives', () => {
    const context = revElicitLog.slice(-500);
    assert.match(String(revElicitLog), /approval deny mcpServer\/elicitation\/request/, context);
    assert.match(String(revElicitLog), /server=probe-mcp/, context);
    assert.match(String(revElicitLog), /mode=form/, context);
    assert.ok(!revElicitLog.includes('SECRET-PROMPT-DO-NOT-LOG'), context);
  });

  // The reviewer's own home and its own working directory. The trust record names that
  // directory — never the tree under review, which would let the repository being judged
  // hand MCP servers to the session judging it — and the record lands in the participant's
  // disposable home, not in the owner's `~/.codex/config.toml`.
  const revThread = await awaitThread(readSession(revPart?.sessionRef ?? '', env)?.threadId);
  await test('the reviewer lifts in a home of its own, carrying the mechanism MCP set', () => {
    const context = JSON.stringify({
      home: revThread?.appServerEnv?.CODEX_HOME,
      config: revThread?.codexHome?.config,
      timedOut: revThread?.__timedOut,
    });
    assert.equal(
      revThread?.appServerEnv?.CODEX_HOME,
      codexDriver.participantCodexHome({ task: TASK, address: REVIEWER }),
      context,
    );
    assert.notEqual(revThread.appServerEnv.CODEX_HOME, participantHome, context);
    assert.equal(typeof revThread.codexHome?.config, 'string', context);
    assert.ok(revThread.codexHome.config.includes(`[mcp_servers.${codexMcpName('promptobus', PREFIX)}]`), context);
  });

  await test('the reviewer thread runs in a directory of its own, with the reviewed tree attached as a read', () => {
    const revSession = readSession(revPart?.sessionRef ?? '', env);
    const context = JSON.stringify({
      cwd: revThread?.cwd,
      sandbox: reviewerSandboxDir,
      addDirs: revSession?.addDirs,
      timedOut: revThread?.__timedOut,
    });
    assert.equal(revThread?.cwd, reviewerSandboxDir, context);
    assert.notEqual(revThread.cwd, wt, context);
    assert.ok((revSession?.addDirs ?? []).includes(wt), context);
    assert.equal(revSession?.cwd, reviewerSandboxDir, context);
  });

  await test('the trust record names the reviewer directory, never the tree under review, and lands in the participant home', () => {
    const context = JSON.stringify({
      dir: revThread?.codexHome?.dir,
      config: String(revThread?.codexHome?.config).slice(-300),
      timedOut: revThread?.__timedOut,
    });
    assert.equal(
      revThread?.codexHome?.dir,
      codexDriver.participantCodexHome({ task: TASK, address: REVIEWER }),
      context,
    );
    assert.notEqual(revThread.codexHome.dir, callerCodexHome, context);
    assert.ok(revThread.codexHome.config.includes(`[projects."${realpathSync(reviewerSandboxDir)}"]`), context);
    assert.ok(!revThread.codexHome.config.includes(`[projects."${realpathSync(wt)}"]`), context);
    assert.match(String(revThread.codexHome.config), /trust_level = "trusted"/, context);
  });

  await test('reviewer thread disables execution and carries its own bounded HTTP file reader', () => {
    const reviewerFiles = parseHomeToml(revThread?.codexHome?.config).mcp_servers?.[
      codexMcpName('reviewer_files', PREFIX)
    ];
    const context = JSON.stringify({ config: revThread?.config, home: revThread?.codexHome?.config?.slice(-700) });
    assert.equal(revThread?.config?.['features.shell_tool'], false, context);
    assert.equal(revThread?.config?.['features.unified_exec'], false, context);
    assert.match(reviewerFiles?.url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp\/reviewer_files$/, context);
    assert.equal(reviewerFiles.bearer_token_env_var, 'PROMPTOBUS_CLIENT_TOKEN', context);
    assert.equal(reviewerFiles.command, undefined, context);
  });

  // Read the way the binary reads it: without the key, codex_apps and its account write tools
  // join the thread inventory of either role.
  await test('the worker and reviewer homes both turn the built-in apps server off', () => {
    for (const [role, config] of Object.entries({ worker: homeSeen?.config, reviewer: revThread?.codexHome?.config })) {
      assert.equal(typeof config, 'string', role);
      assert.equal(parseHomeToml(config).features?.apps, false, role);
    }
  });
  await test('the workspace canon reached the reviewer directory, and the reviewed tree kept its own', () => {
    const context = JSON.stringify({
      sandbox: readdirSync(path.join(reviewerSandboxDir, '.codex', 'skills')),
      reviewed: readdirSync(path.join(wt, '.codex', 'skills')),
    });
    assert.ok(existsSync(path.join(reviewerSandboxDir, '.codex', 'skills', 'codex-canon-probe', 'SKILL.md')), context);
    assert.ok(existsSync(reviewedTreeMarker), context);
  });

  await test('the real lift names the reviewer directory and the canon that went into it', () => {
    const context =
      reviewed.out
        .split('\n')
        .filter((l) => /reviewer home|workspace skills/.test(l))
        .join(' | ') || '(no line)';
    assert.ok(reviewed.out.includes(`reviewer home: ${reviewerSandboxDir}`), context);
    assert.ok(reviewed.out.includes('workspace skills: 1 from '), context);
    assert.ok(reviewed.out.includes(path.join(reviewerSandboxDir, '.codex', 'skills')), context);
  });

  // The directory is TRUSTED, so what sits in its project layer is what the lifted session
  // may load. The lift erases the skills destination and nothing above it, so the claim
  // that holds it safe is «nothing else writes here» — pinned by this check rather than
  // left as a sentence in ADR-008. It fails the day the mechanism puts something else in.
  await test('the trusted directory holds exactly what the lift put there', () => {
    const context = `${readdirSync(reviewerSandboxDir).sort().join(',')} · ${readdirSync(path.join(reviewerSandboxDir, '.codex')).sort().join(',')}`;
    assert.equal(readdirSync(reviewerSandboxDir).sort().join(','), '.codex', context);
    assert.equal(
      readdirSync(path.join(reviewerSandboxDir, '.codex')).sort().join(','),
      '.gitignore,hooks.json,skills',
      context,
    );
  });

  const reviewDry = cli(['review', wt, '--task', TASK, '--harness', 'codex', '--dry-run'], { cwd: ws, env });
  await test('the dry run names the same directory a real lift used, and the canon that goes into it', () => {
    const context = reviewDry.out.slice(-900);
    assert.ok(reviewDry.out.includes(`reviewer home: ${revThread.cwd}`), context);
    assert.ok(reviewDry.out.includes('workspace skills: 1 from '), context);
    assert.ok(reviewDry.out.includes(path.join(revThread.cwd, '.codex', 'skills')), context);
    assert.match(String(reviewDry.out), /dry-run: nothing written to disk/, context);
  });

  await test('review --dry-run names the reviewer home too — both dry-run paths print it', () => {
    const context = reviewDry.out
      .split('\n')
      .filter((l) => /CODEX_HOME|Codex home/.test(l))
      .join(' | ');
    assert.ok(
      reviewDry.out.includes(`Codex home: ${codexDriver.participantCodexHome({ task: TASK, address: REVIEWER })}`),
      context,
    );
    assert.match(String(reviewDry.out), /CODEX_HOME is dropped from the parent and set to this/, context);
  });

  // The owner's `~/.codex` after a worker, a reviewer and a stop: section by section,
  // not by file hash. The marketplace snapshot rewrites that file on its own schedule
  // without a turn on its own schedule, so a hash is not a gate — the sections the
  // mechanism could have written are.
  await test('the owner config gained no [projects] and no section at all across the run', () => {
    const ownerConfigAfter = readFileSync(path.join(callerCodexHome, 'config.toml'), 'utf8');
    const sectionsOf = (text) => text.match(/^\[[^\]]+\]/gm) ?? [];
    const context = JSON.stringify({ before: sectionsOf(ownerConfigBefore), after: sectionsOf(ownerConfigAfter) });
    assert.equal(sectionsOf(ownerConfigAfter).join(','), sectionsOf(ownerConfigBefore).join(','), context);
    assert.doesNotMatch(String(ownerConfigAfter), /\[projects/, context);
    assert.ok(!existsSync(path.join(callerCodexHome, 'sessions')), context);
  });

  const stopped = await codexDriver.stop(ref);
  await test('stop kills the holder and drops the record', () => {
    const context = JSON.stringify(stopped);
    assert.ok(stopped.ok, context);
    assert.ok(stopped.stopped, context);
    assert.ok(!readSession(ref, env), context);
  });

  await test('stop takes the participant home with the record — the credentials copy does not outlive the session', () => {
    const context = JSON.stringify({ participantHome, gone: !existsSync(participantHome) });
    assert.ok(!existsSync(participantHome), context);
    assert.ok(existsSync(path.join(callerCodexHome, 'auth.json')), context);
  });

  const gone = codexDriver.inspect(ref);
  await test('inspect after stop — gone', () => assert.equal(gone.state, 'gone', JSON.stringify(gone)));

  await test('account limit — refuse before thread/start', () => {
    const limitEnv = { ...env, [LIMIT_VAR]: '1' };
    const limited = spawnWorker('lim', limitEnv, '--harness', 'codex');
    const context = limited.out.slice(-400);
    assert.notEqual(limited.status, 0, context);
    assert.match(String(limited.out), /limit/i, context);
  });

  await test(`approval round trip reaches the worker and holder log`, async (t) => {
    const approvalInitCapture = path.join(SB, 'approval-initialize.json');
    const approvalEnv = { ...env, [APPROVAL_VAR]: '1', [INIT_CAPTURE_VAR]: approvalInitCapture };
    planParticipant(HARNESS, 'worker:apr', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-APR' } }] }],
    });
    await t.test('an approval request without a hang — the driver replied, the participant is up', () => {
      const approved = spawnWorker('apr', approvalEnv, '--harness', 'codex');
      const context = approved.out.slice(-500);
      assert.equal(approved.status, 0, context);
      assert.match(String(approved.out), /worker worker:apr lifted/, context);
    });

    const apr = store.participantOf(store.readTask(home, TASK), 'worker:apr');
    // The approvals are asked INSIDE the turn, and `spawn` returns at `turn/started`. The
    // participant's own status is the first event that is provably after all of them.
    const aprSent = await waitFor(
      () =>
        store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes('CODEX-APR')) ?? null,
      { timeoutMs: 20000 },
    );
    const aprThread = await harnessThread(apr, env);
    await t.test('holder initialize on the wire omits the unsupported human approval capability', () => {
      const approvalInit = JSON.parse(readFileSync(approvalInitCapture, 'utf8'));
      assert.equal(
        JSON.stringify(approvalInit.capabilities),
        JSON.stringify({
          experimentalApi: true,
          optOutNotificationMethods: ['mcpServer/startupStatus/updated'],
        }),
        JSON.stringify(approvalInit.capabilities),
      );
    });
    let aprLog = '';
    try {
      aprLog = readFileSync(holderLogFile(apr?.sessionRef ?? '', env), 'utf8');
    } catch {
      /* none */
    }
    await t.test('the holder answers every user-input question on the wire without inventing an answer', () => {
      const context = JSON.stringify(aprThread?.userInputResponse);
      assert.ok(!!aprSent, context);
      assert.equal(
        JSON.stringify(aprThread?.userInputResponse),
        JSON.stringify({
          answers: { choice: { answers: [] }, freeform: { answers: [] } },
        }),
        context,
      );
    });
    await t.test('the live network escalation is declined and the same command without it is accepted', () => {
      const context = `${JSON.stringify({ network: aprThread?.networkApproval, plain: aprThread?.plainApproval })} · ${aprLog.slice(-400)}`;
      assert.ok(!!aprSent, context);
      assert.equal(JSON.stringify(aprThread?.networkApproval), '{"decision":"decline"}', context);
      assert.equal(JSON.stringify(aprThread?.plainApproval), '{"decision":"accept"}', context);
      assert.match(
        String(aprLog),
        /approval deny item\/commandExecution\/requestApproval network egress denied: https to packages\.invalid/,
        context,
      );
    });
    await t.test('human command inside the writable root is declined on the holder wire', () => {
      const context = `${JSON.stringify(aprThread?.humanApproval)} · ${aprLog.slice(-800)}`;
      assert.ok(!!aprSent, context);
      assert.equal(JSON.stringify(aprThread?.humanApproval), '{"decision":"decline"}', context);
      assert.match(
        String(aprLog),
        /approval deny item\/commandExecution\/requestApproval humanCommand requires a fresh human decision/,
        context,
      );
    });
    if (apr?.sessionRef) await codexDriver.stop(apr.sessionRef);
  });
  const rev = store.participantOf(store.readTask(home, TASK), REVIEWER);
  if (rev?.sessionRef) await codexDriver.stop(rev.sessionRef);

  await test(`worker elicitation reaches a terminal turn`, async (t) => {
    planParticipant(HARNESS, 'worker:elicit', {
      turns: [
        { do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-ELICIT-W' } }] },
      ],
    });
    const elicitW = spawnWorker('elicit', elicitEnv, '--harness', 'codex');
    const elicitWp = store.participantOf(store.readTask(home, TASK), 'worker:elicit');
    const elicitWsent = await waitFor(
      () =>
        store
          .glanceInbox(home, TASK, 'orchestrator')
          .find(
            (m) =>
              m.sender === store.addrDir('worker:elicit') &&
              m.type === 'status' &&
              String(m.body ?? '').includes('CODEX-ELICIT-W'),
          ) ?? null,
      { timeoutMs: 20000 },
    );
    const elicitWdone = await waitFor(
      () => {
        const r = readSession(elicitWp?.sessionRef ?? '', env);
        return r && r.busy === false && (r.turns ?? 0) >= 1 ? r : null;
      },
      { timeoutMs: 20000 },
    );
    let elicitWlog = '';
    try {
      elicitWlog = readFileSync(holderLogFile(elicitWp?.sessionRef ?? '', env), 'utf8');
    } catch {
      /* none */
    }
    await t.test('a worker elicitation is declined and the turn still completes', async () => {
      const elicitWthread = await awaitThread(elicitWdone?.threadId);
      const context = `${elicitW.status} · ${JSON.stringify(elicitWsent)} · action=${elicitWthread?.elicitation?.action} · log=${elicitWlog.slice(-400)}`;
      assert.equal(elicitW.status, 0, context);
      assert.ok(!!elicitWdone, context);
      assert.equal(elicitWsent?.sender, store.addrDir('worker:elicit'), context);
      assert.equal(elicitWsent?.type, 'status', context);
      assert.equal(elicitWthread?.elicitation?.action, 'decline', context);
      assert.match(String(elicitWlog), /approval deny mcpServer\/elicitation\/request/, context);
      assert.match(String(elicitWlog), /server=probe-mcp/, context);
      assert.match(String(elicitWlog), /mode=form/, context);
      assert.ok(!elicitWlog.includes('SECRET-PROMPT-DO-NOT-LOG'), context);
    });
    if (elicitWp?.sessionRef) await codexDriver.stop(elicitWp.sessionRef);
  });

  await test(`native turn failure remains visible to inspect`, async (t) => {
    planParticipant(HARNESS, 'worker:failturn', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-FAIL' } }] }],
    });
    const failEnv = { ...env, [FAIL_TURN_VAR]: '1', [ORPHAN_VAR]: '1' };
    const failW = spawnWorker('failturn', failEnv, '--harness', 'codex');
    const failWp = store.participantOf(store.readTask(home, TASK), 'worker:failturn');
    const failDone = await waitFor(
      () => {
        const r = readSession(failWp?.sessionRef ?? '', env);
        return r && r.busy === false && (r.turns ?? 0) >= 1 ? r : null;
      },
      { timeoutMs: 20000 },
    );
    const failView = codexDriver.inspect(failWp?.sessionRef ?? '');
    let failLog = '';
    try {
      failLog = readFileSync(holderLogFile(failWp?.sessionRef ?? '', env), 'utf8');
    } catch {
      /* none */
    }
    await t.test('a failed turn is recorded with its error and inspect names it', () => {
      const context = `${failW.status} · ${JSON.stringify(failDone?.lastTurn)} · ${JSON.stringify(failView.stall)}`;
      assert.equal(failW.status, 0, context);
      assert.equal(failDone?.lastTurn?.status, 'failed', context);
      assert.equal(failDone?.lastTurn?.error, 'invalid_request_error: probe', context);
      assert.equal(failView.stall?.kind, 'failed', context);
      assert.match(String(failView.stall.reason), /invalid_request_error: probe/, context);
    });
    await t.test('an unmatched JSON-RPC response is logged by id, not by payload', () => {
      assert.match(String(failLog), /orphan id=999001/, failLog.slice(-500));
      assert.ok(!failLog.includes('unexpected'), failLog.slice(-500));
    });
    await t.test(
      'the holder log names every notification method, including thread/status/changed and account/rateLimits/updated',
      () => {
        assert.match(String(failLog), /event thread\/status\/changed/, failLog);
        assert.match(String(failLog), /event account\/rateLimits\/updated/, failLog);
        assert.match(String(failLog), /event turn\/started/, failLog);
        assert.match(String(failLog), /event turn\/completed/, failLog);
      },
    );
    await t.test('the holder log records the complete rate-limit notification payload', () =>
      assert.match(
        String(failLog),
        /event account\/rateLimits\/updated payload=\{\"usedPercent\":12,\"primary\":\{\"usedPercent\":12,\"resetsAt\":\"2099-01-01T00:00:00Z\"\},\"planType\":\"plus\",\"rateLimitReachedType\":null\}/,
        failLog,
      ),
    );
    if (failWp?.sessionRef) await codexDriver.stop(failWp.sessionRef);
  });

  await test(`pending elicitation retains the question and reply`, async (t) => {
    planParticipant(HARNESS, 'worker:pend', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-PEND' } }] }],
    });
    const pendEnv = { ...env, [ELICIT_HANG_VAR]: '1' };
    const pendW = spawnWorker('pend', pendEnv, '--harness', 'codex');
    const pendWp = store.participantOf(store.readTask(home, TASK), 'worker:pend');
    const pendRec = await waitFor(
      () => {
        const r = readSession(pendWp?.sessionRef ?? '', env);
        // The request and holder reply are separate writes; wait for the state asserted below.
        return r?.pendingRequest?.method === 'mcpServer/elicitation/request' &&
          r.lastEvent === 'holder-reply:mcpServer/elicitation/request'
          ? r
          : null;
      },
      { timeoutMs: 20000 },
    );
    const pendView = codexDriver.inspect(pendWp?.sessionRef ?? '');
    let pendLog = '';
    try {
      pendLog = readFileSync(holderLogFile(pendWp?.sessionRef ?? '', env), 'utf8');
    } catch {
      /* none */
    }
    await t.test('a holder reply without serverRequest/resolved is waiting, not yet a stall', () => {
      const context = `${pendW.status} · event=${pendRec?.lastEvent} · ${JSON.stringify(pendView)} · log=${pendLog.slice(-300)}`;
      assert.equal(pendW.status, 0, context);
      assert.equal(pendRec?.pendingRequest?.method, 'mcpServer/elicitation/request', context);
      assert.equal(pendRec?.pendingRequest?.server, 'probe-mcp', context);
      assert.equal(pendRec?.lastEvent, 'holder-reply:mcpServer/elicitation/request', context);
      assert.equal(pendView.stall, null, context);
      assert.match(String(pendView.note ?? ''), /waiting on mcpServer\/elicitation\/request/, context);
      assert.match(String(pendView.note ?? ''), /from probe-mcp/, context);
      assert.doesNotMatch(String(pendView.note ?? ''), /the turn is running/, context);
      assert.match(String(pendLog), /approval deny mcpServer\/elicitation\/request/, context);
      assert.ok(!pendLog.includes('SECRET-PROMPT-DO-NOT-LOG'), context);
    });
    {
      const wasIdle = process.env.PROMPTOBUS_CODEX_IDLE_MS;
      process.env.PROMPTOBUS_CODEX_IDLE_MS = '50';
      await new Promise((r) => {
        setTimeout(r, 80);
      });
      await t.test('an unresolved server request past the idle budget is a pending-request stall', () => {
        const aged = codexDriver.inspect(pendWp?.sessionRef ?? '');
        assert.equal(aged.stall?.kind, 'pending-request', JSON.stringify(aged));
        assert.match(String(aged.stall.reason), /waiting on mcpServer\/elicitation\/request/, JSON.stringify(aged));
        assert.notEqual(aged.stall.kind, 'watchdog', JSON.stringify(aged));
      });
      if (wasIdle === undefined) delete process.env.PROMPTOBUS_CODEX_IDLE_MS;
      else process.env.PROMPTOBUS_CODEX_IDLE_MS = wasIdle;
    }
    if (pendWp?.sessionRef) await codexDriver.stop(pendWp.sessionRef);
  });

  await test(`overlapping requests keep their separate identities`, async (t) => {
    planParticipant(HARNESS, 'worker:overlap', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-OVER' } }] }],
    });
    const overlapEnv = { ...env, [ELICIT_OVERLAP_VAR]: '1' };
    const overlapW = spawnWorker('overlap', overlapEnv, '--harness', 'codex');
    const overlapWp = store.participantOf(store.readTask(home, TASK), 'worker:overlap');
    await t.test('resolving the first of two overlapping server requests leaves the other pending', async () => {
      const overlapRec = await waitFor(
        () => {
          const r = readSession(overlapWp?.sessionRef ?? '', env);
          return r?.pendingRequest?.server === 'probe-b' ? r : null;
        },
        { timeoutMs: 20000 },
      );
      const context = JSON.stringify({ pending: overlapRec?.pendingRequest, all: overlapRec?.pendingRequests });
      assert.equal(overlapW.status, 0, context);
      assert.equal(overlapRec?.pendingRequest?.server, 'probe-b', context);
      assert.equal(overlapRec?.pendingRequest?.method, 'mcpServer/elicitation/request', context);
      assert.equal((overlapRec?.pendingRequests ?? []).length, 1, context);
      assert.equal(overlapRec.pendingRequests[0].server, 'probe-b', context);
    });
    if (overlapWp?.sessionRef) await codexDriver.stop(overlapWp.sessionRef);
  });

  await test(`tool approval and the private MCP configuration`, async (t) => {
    planParticipant(HARNESS, 'worker:toolcall', {
      turns: [
        { do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-TOOLCALL' } }] },
      ],
    });
    const toolEnv = { ...env, [ELICIT_TOOL_VAR]: '1' };
    const toolW = spawnWorker('toolcall', toolEnv, '--harness', 'codex');
    const toolWp = store.participantOf(store.readTask(home, TASK), 'worker:toolcall');
    const toolSent = await waitFor(
      () =>
        store
          .glanceInbox(home, TASK, 'orchestrator')
          .find(
            (m) =>
              m.sender === store.addrDir('worker:toolcall') &&
              m.type === 'status' &&
              String(m.body ?? '').includes('CODEX-TOOLCALL'),
          ) ?? null,
      { timeoutMs: 20000 },
    );
    const toolRec = readSession(toolWp?.sessionRef ?? '', env);
    let toolLog = '';
    try {
      toolLog = readFileSync(holderLogFile(toolWp?.sessionRef ?? '', env), 'utf8');
    } catch {
      /* none */
    }
    let toolHome = '';
    try {
      toolHome = readFileSync(path.join(toolRec?.codexHome ?? '', 'config.toml'), 'utf8');
    } catch {
      /* none */
    }
    await t.test(
      'the holder stand allows the mechanism server and denies codex_apps and a server appended after start',
      () => {
        const mechanismServer = codexMcpName('promptobus', PREFIX);
        const mechanismAllow = toolLog.indexOf(
          `approval allow mcpServer/elicitation/request server=${mechanismServer} mode=form kind=mcp_tool_call`,
        );
        const appsDeny = toolLog.indexOf(
          "an mcp_tool_call elicitation names server «codex_apps», which this participant's home does not configure",
        );
        const lateDeny = toolLog.indexOf(
          `an mcp_tool_call elicitation names server «${ELICIT_TOOL_LATE}», which this participant's home does not configure`,
        );
        const context = `${toolW.status} · home has late=${toolHome.includes(`[mcp_servers.${ELICIT_TOOL_LATE}]`)} · ${toolLog.slice(-700)}`;
        assert.equal(toolW.status, 0, context);
        assert.ok(!!toolSent, context);
        assert.ok(mechanismAllow >= 0, context);
        assert.ok(appsDeny > mechanismAllow, context);
        assert.ok(lateDeny > appsDeny, context);
        assert.ok(toolHome.includes(`[mcp_servers.${ELICIT_TOOL_LATE}]`), context);
        assert.ok(!toolLog.includes(`approval allow mcpServer/elicitation/request server=codex_apps`), context);
        assert.ok(
          !toolLog.includes(`approval allow mcpServer/elicitation/request server=${ELICIT_TOOL_LATE}`),
          context,
        );
      },
    );
    if (toolWp?.sessionRef) await codexDriver.stop(toolWp.sessionRef);
  });

  // The wake's socket wait has to outlast the turn budget it declares. `activate` sends
  // `turn/start` with an inner `timeoutMs` of `turnWaitMs()`, and the outer `holderAsk`
  // wait used to sit at its 30 s default: any `PROMPTOBUS_CODEX_TURN_MS` above that was
  // silently truncated — the client hung up while the holder was still waiting on
  // app-server, and the wake was reported failed although the turn may already have been
  // queued. The stand's own 20 000 is below the default, which is why nothing caught it.
  //
  // The probe uses a SMALL budget rather than one above 30 s so the file does not spend
  // half a minute proving arithmetic: a holder that answers `status` and then goes deaf
  // makes the wait state its own length, and the length is the derived one, not the
  // default. That is the whole property — the outer wait follows the budget.
  await test(`unresponsive holder obeys the configured wake budget`, async (t) => {
    const deafRef = 'deaf-holder-probe';
    // In tmpdir directly, and short, like the holder's own socket: under the suite runner
    // the sandbox sits several nested temp directories deep, and a unix path over the
    // 104-byte sun_path limit fails `listen` with EINVAL — which passes standalone and
    // aborts the file inside a run.
    const deafSock = path.join(tmpdir(), `pb-deaf-${process.pid}.sock`);
    const deafServer = net.createServer((conn) => {
      conn.setEncoding('utf8');
      conn.on('data', (chunk) => {
        // Only `status` is answered. `rpc` is read and left without a reply, which is the
        // holder still waiting on app-server.
        if (JSON.parse(chunk.trim()).op === 'status')
          conn.write(`${JSON.stringify({ result: { rateLimits: null } })}\n`);
      });
      conn.on('error', () => {});
    });
    await new Promise((r) => {
      deafServer.listen(deafSock, r);
    });
    writeSession(
      {
        ref: deafRef,
        task: TASK,
        address: 'worker:deaf',
        mcpPrefix: PREFIX,
        state: 'alive',
        threadId: 't-deaf',
        holderPid: process.pid,
        rpcSocket: deafSock,
      },
      process.env,
    );
    const wasTurnMs = process.env.PROMPTOBUS_CODEX_TURN_MS;
    process.env.PROMPTOBUS_CODEX_TURN_MS = '1200';
    const deafAt = Date.now();
    const deaf = await codexDriver.activate(
      { ref: deafRef },
      {
        kind: 'unread',
        task: TASK,
        address: 'worker:deaf',
        unread: 1,
        messages: [{ type: 'task', from: 'orchestrator', ts: 'now', body: 'deaf' }],
      },
    );
    const deafTook = Date.now() - deafAt;
    if (wasTurnMs === undefined) delete process.env.PROMPTOBUS_CODEX_TURN_MS;
    else process.env.PROMPTOBUS_CODEX_TURN_MS = wasTurnMs;
    await t.test('the wake socket waits the declared turn budget, not the 30 s socket default', () => {
      const context = `${JSON.stringify(deaf)} · took ${deafTook} ms`;
      assert.equal(deaf.ok, false, context);
      assert.match(deaf.error ?? '', / 2200 ms/, context);
      assert.doesNotMatch(deaf.error ?? '', / 30000 ms/, context);
      assert.ok(deafTook < 10_000, context);
    });
    deafServer.close();
    rmSync(deafSock, { force: true });
    dropSession(deafRef, process.env);
  });

  // Holder and app-server processes of THIS file, and nobody else's.
  //
  // `pgrep -f` reads the whole machine, and the patterns here used to be
  // `codex-hold.js` and `app-server --stdio` — names every run on the machine
  // carries. A worker run by tracks puts a second `npm test` on the same machine as
  // a matter of course, and its holders then counted against this file's verdict.
  // Reproduced deliberately 2026-09-05: two runs started 3.2 s apart, and the check
  // below went red in BOTH — one saw `app 19472`, the other `hold 24233,25179 ·
  // app 24653`, each of them the neighbour's pids (PB-14.4).
  //
  // The scope is the file's own sandbox, and each process carries it in its own
  // argv: the holder is started as `codex-hold.js <session file>`, and that file
  // lives under this stand's state home (`promptobus-codex-…/state`); the app-server
  // is the stub binary, started from this file's own `bin` directory inside the file
  // sandbox. So each pattern is a path this run alone owns, not a program name — a
  // neighbouring run has other directories and cannot match either of them.
  //
  // The snapshot-and-subtract around the spawn (`beforeHold` / `beforeApp`) stays.
  // It answers a different question — processes of THIS file that were already up
  // before the refusal — and holders leaked by an earlier run of this same suite are
  // exactly what it filters out.
  let processProbeError = '';
  function pgrep(pattern) {
    try {
      const stdout = processProbe('pgrep', ['-f', pattern]);
      return stdout.trim().split('\n').filter(Boolean);
    } catch (e) {
      processProbeError = e.message;
      return null;
    }
  }

  // Proof that the pattern SEES a live app-server, not merely that it finds none. Without
  // it «no leak» means «found nothing», which is what a literal pattern started meaning the
  // moment a global option was built between the binary and the subcommand (PB-170).
  await test('the app-server pattern finds a live stub', () => {
    const bait = spawn(process.execPath, [path.join(SB, 'bin', 'codex.stub.mjs'), ...PARTICIPANT_ARGV], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env,
    });
    const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    let found = [];
    for (let i = 0; i < 60 && !found.length; i += 1) {
      const pids = pgrep(APP_PATTERN);
      if (pids === null) {
        found = null;
        break;
      }
      found = pids.filter((pid) => String(pid) === String(bait.pid));
      if (!found.length) nap();
    }
    try {
      process.kill(bait.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 60 && pgrep(APP_PATTERN)?.includes(String(bait.pid)); i += 1) nap();
    assert.equal(processProbeError, '');
    assert.equal(found?.length, 1, `pid ${bait.pid} · ${APP_PATTERN} · found ${JSON.stringify(found)}`);
  });

  await test(`long initial turn remains a live participant`, async (t) => {
    planParticipant(HARNESS, 'worker:long-first', { turns: [{ do: [] }] });
    // No lift budget of its own: the stand's 20 s applies. The subject here is that the lift
    // SUCCEEDS, and a 3 s window measured the machine's neighbours instead (PB-159.1).
    const longEnv = { ...env, [HANG_AFTER_START_VAR]: '1' };
    const longFirst = spawnWorker('long-first', longEnv, '--harness', 'codex');
    const longPart = store.participantOf(store.readTask(home, TASK), 'worker:long-first');
    await t.test('a first turn that started and never ends still confirms lift', () => {
      const longRec = readSession(longPart?.sessionRef ?? '', env);
      const context = `${longFirst.out.slice(-300)} · ${JSON.stringify(longRec)}`;
      assert.equal(longFirst.status, 0, context);
      assert.match(String(longFirst.out), /worker worker:long-first lifted/, context);
      assert.equal(longRec?.state, 'alive', context);
      assert.equal(longRec.busy, true, context);
      assert.equal(longRec.turns, 0, context);
      assert.ok(!!longRec.firstTurnStartedAt, context);
      assert.ok(!longRec.firstTurnEndedAt, context);
    });
    await t.test('status calls the participant in its running first turn alive, not GONE', () => {
      const longStatus = cli(['status', '--task', TASK], { cwd: ws, env: longEnv });
      const longLine = longStatus.out.split('\n').find((l) => l.includes('worker:long-first')) ?? '';
      assert.match(String(longLine), /is alive/, longLine);
      assert.doesNotMatch(String(longLine), /not in the list|GONE/, longLine);
    });
    {
      const wasIdle = process.env.PROMPTOBUS_CODEX_IDLE_MS;
      process.env.PROMPTOBUS_CODEX_IDLE_MS = '50';
      await new Promise((r) => {
        setTimeout(r, 80);
      });
      await t.test('a first turn that stays silent past the idle budget is a watchdog stall', () => {
        const silentView = codexDriver.inspect(longPart?.sessionRef ?? '');
        const silentRec = readSession(longPart?.sessionRef ?? '', env);
        const context = `${JSON.stringify(silentView)} · lastEvent=${silentRec?.lastEvent}`;
        assert.equal(silentView?.stall?.kind, 'watchdog', context);
        assert.ok(silentRec?.lastEvent, context);
        assert.doesNotMatch(String(silentView?.note ?? ''), /the turn is running/, context);
      });
      if (wasIdle === undefined) delete process.env.PROMPTOBUS_CODEX_IDLE_MS;
      else process.env.PROMPTOBUS_CODEX_IDLE_MS = wasIdle;
    }
    await t.test('a review arriving during the running first turn is accepted into the next-turn queue', async () => {
      const queuedOnFirst = await codexDriver.activate(
        { ref: longPart?.sessionRef },
        {
          kind: 'unread',
          task: TASK,
          address: 'worker:long-first',
          unread: 1,
          messages: [{ type: 'review', from: 'orchestrator', ts: 'now', body: 'queued review' }],
        },
      );
      assert.equal(queuedOnFirst.ok, true, JSON.stringify(queuedOnFirst));
    });
    // The first turn never ends, so the holder never confirms shutdown: a full budget only waits it out.
    if (longPart?.sessionRef) await codexDriver.stop(longPart.sessionRef, { timeoutMs: 1000 });
  });

  await test(`pre-start hang releases only its own processes`, async (t) => {
    planParticipant(HARNESS, 'worker:hang', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'HANG' } }] }],
    });
    const beforeHold = pgrep(HOLD_PATTERN);
    const beforeApp = pgrep(APP_PATTERN);
    const hangEnv = { ...env, PROMPTOBUS_CODEX_READY_MS: '3000', [HANG_FIRST_VAR]: '1' };
    await t.test('a stream that never emits turn/started still refuses lift', () => {
      const hung = spawnWorker('hang', hangEnv, '--harness', 'codex');

      assert.notEqual(hung.status, 0, hung.out.slice(-400));
      assert.match(String(hung.out), /did not lift/, hung.out.slice(-400));
    });
    await t.test('after a lift refusal there are no holder processes', () => {
      const afterHold = pgrep(HOLD_PATTERN);
      const afterApp = pgrep(APP_PATTERN);
      const extraHold = beforeHold && afterHold ? afterHold.filter((p) => !beforeHold.includes(p)) : null;
      const extraApp = beforeApp && afterApp ? afterApp.filter((p) => !beforeApp.includes(p)) : null;
      const context = `hold ${JSON.stringify(extraHold)} · app ${JSON.stringify(extraApp)}\n${processProbeError}`;
      assert.equal(extraHold?.length, 0, context);
      assert.equal(extraApp?.length, 0, context);
    });
  });

  await test(`app-server exit is observed by the running holder`, async (t) => {
    planParticipant(HARNESS, 'worker:die', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'DIE' } }] }],
    });
    await t.test('the participant for the app-server death probe is up', () => {
      const diedUp = spawnWorker('die', env, '--harness', 'codex');
      assert.equal(diedUp.status, 0, diedUp.out.slice(-300));
    });
    const diePart = store.participantOf(store.readTask(home, TASK), 'worker:die');
    const dieRec = readSession(diePart?.sessionRef ?? '', env);
    if (dieRec?.appPid) {
      try {
        process.kill(dieRec.appPid, 'SIGKILL');
      } catch {
        /* none */
      }
    }
    await t.test('app-server death kills the holder and inspect sets a stall', async () => {
      const died = await waitFor(
        () => {
          const r = readSession(diePart?.sessionRef ?? '', env);
          const view = r ? codexDriver.inspect(diePart.sessionRef) : null;
          return r?.state === 'dead' && !pidAlive(dieRec.holderPid) && view?.stall ? view : null;
        },
        { timeoutMs: 8000 },
      );
      const context = JSON.stringify({ died, holder: dieRec?.holderPid });
      assert.ok(!!died, context);
      assert.equal(died.stall?.kind, 'stale', context);
      assert.ok(!pidAlive(dieRec?.holderPid), context);
    });
    if (diePart?.sessionRef) await codexDriver.stop(diePart.sessionRef);
  });

  await test(`slow first turn with an explicit ready budget`, async (t) => {
    planParticipant(HARNESS, 'worker:slow', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'SLOW' } }] }],
    });
    const slowEnv = { ...env, PROMPTOBUS_CODEX_READY_MS: '25000', [FIRST_DELAY_VAR]: '5000' };
    const slow = spawnWorker('slow', slowEnv, '--harness', 'codex');
    await t.test('waitReady waits for a delayed first turn and does not give up before the holder', () => {
      assert.equal(slow.status, 0, slow.out.slice(-500));
      assert.match(String(slow.out), /worker worker:slow lifted/, slow.out.slice(-500));
    });
    const slowPart = store.participantOf(store.readTask(home, TASK), 'worker:slow');
    if (slowPart?.sessionRef) await codexDriver.stop(slowPart.sessionRef);
  });

  // Second step: what actually reached the app-server. Since PB-161 that is the
  // `config.toml` of the participant home, which the stand PARSES the way the binary
  // does — an unreadable file leaves the participant with no MCP set at all. Until this
  // point the stand workspace canon was a single bus entry, so lift never saw a
  // url-server; here the canon gets one and the participant is lifted with both
  // transports at once.
  writeHostConfig(ws, {
    tools: ['claude', 'codex'],
    mcp: {
      'probe-http': {
        type: 'http',
        url: 'http://probe.invalid/mcp',
        headers: { api_key: 'PROBE-TOKEN' },
        bearer_token_env_var: 'CODEX_MCP_TOKEN_REF',
        env_http_headers: { 'X-Session': 'CODEX_MCP_SESSION_REF' },
        disabled_tools: ['write_entry'],
      },
    },
  });

  await test(`HTTP MCP configuration as observed by app-server`, async (t) => {
    planParticipant(HARNESS, 'worker:mcp', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-MCP' } }] }],
    });
    await t.test('a participant with a url-server in the set is lifted — the Codex config was accepted', () => {
      const mcpUp = spawnWorker('mcp', env, '--harness', 'codex');
      const context = mcpUp.out.slice(-600);
      assert.equal(mcpUp.status, 0, context);
      assert.match(String(mcpUp.out), /worker worker:mcp lifted/, context);
    });

    const mcpPart = store.participantOf(store.readTask(home, TASK), 'worker:mcp');
    const mcpThread = await awaitThread(readSession(mcpPart?.sessionRef ?? '', env)?.threadId);
    const started = (() => {
      try {
        return parseHomeToml(mcpThread?.codexHome?.config).mcp_servers ?? {};
      } catch (e) {
        return { __unreadable: e.message };
      }
    })();
    const busKey = codexMcpName('promptobus', PREFIX);
    const httpKey = codexMcpName('probe-http', PREFIX);
    await t.test('the home config preserves the url-server fields and the owned HTTP bus descriptor', () => {
      const context = JSON.stringify(started);
      assert.equal(
        Object.keys(started[httpKey] ?? {})
          .sort()
          .join(','),
        'bearer_token_env_var,disabled_tools,env_http_headers,http_headers,url',
        context,
      );
      assert.equal(started[httpKey].http_headers.api_key, 'PROBE-TOKEN', context);
      assert.equal(
        Object.keys(started[busKey] ?? {})
          .sort()
          .join(','),
        'bearer_token_env_var,url',
        context,
      );
      assert.equal(started[busKey].bearer_token_env_var, 'PROMPTOBUS_CLIENT_TOKEN', context);
      assert.match(String(started[busKey].url), /^http:\/\/127\.0\.0\.1:\d+\/mcp\/bus$/, context);
    });
    await t.test('the private-home config read at thread/start retains HTTP auth references and disabled tools', () => {
      const context = JSON.stringify(started[httpKey]);
      assert.equal(started[httpKey]?.bearer_token_env_var, 'CODEX_MCP_TOKEN_REF', context);
      assert.equal(started[httpKey]?.env_http_headers?.['X-Session'], 'CODEX_MCP_SESSION_REF', context);
      assert.equal(started[httpKey]?.disabled_tools?.join(','), 'write_entry', context);
    });
    await t.test('in the home config there are no canonical names — the bus is under the prefix', () => {
      const context = JSON.stringify(Object.keys(started));
      assert.ok(!('promptobus' in started), context);
      assert.ok(!('probe-http' in started), context);
      assert.ok(busKey in started, context);
      assert.ok(httpKey in started, context);
    });
    await t.test('without --effort thread/start does not invent a model_reasoning_effort', () => {
      const context = JSON.stringify(mcpThread?.config);
      assert.ok(mcpThread, context);
      assert.ok(!('model_reasoning_effort' in (mcpThread.config ?? {})), context);
    });
    await t.test('thread/start config sets bypass_hook_trust', () =>
      assert.equal(mcpThread?.config?.bypass_hook_trust, true, JSON.stringify(mcpThread?.config)),
    );
    if (mcpPart?.sessionRef) await codexDriver.stop(mcpPart.sessionRef);
  });

  function harnessThread(part, sessionEnv = env) {
    return awaitThread(readSession(part?.sessionRef ?? '', sessionEnv)?.threadId);
  }

  await test(`explicit worker and reviewer effort reaches both native calls`, async (t) => {
    planParticipant(HARNESS, 'worker:effw', {
      turns: [
        {
          do: [
            { write: { path: 'codex/effort.md', text: '# effort\n' } },
            { commit: { message: ': effort probe' } },
            { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'EFFORT-W' } },
          ],
        },
      ],
    });
    planParticipant(HARNESS, 'reviewer:effw', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: 'EFFORT-R' } }] }],
    });
    await t.test('worker --effort xhigh lifts', () => {
      const effortUp = spawnWorker('effw', env, '--harness', 'codex', '--effort', 'xhigh');
      const context = effortUp.out.slice(-600);
      assert.equal(effortUp.status, 0, context);
      assert.match(String(effortUp.out), /worker worker:effw lifted/, context);
    });
    const effortWorker = store.participantOf(store.readTask(home, TASK), 'worker:effw');
    const effortWorkerThread = await harnessThread(effortWorker);
    await t.test(
      'worker thread/start carries config.model_reasoning_effort and turn/start still carries effort',
      () => {
        const context = JSON.stringify({
          config: effortWorkerThread?.config,
          firstRpc: effortWorkerThread?.firstRpc,
        });
        assert.equal(effortWorkerThread?.config?.model_reasoning_effort, 'xhigh', context);
        assert.equal(effortWorkerThread?.firstRpc?.method, 'turn/start', context);
        assert.equal(effortWorkerThread?.firstRpc?.params?.effort, 'xhigh', context);
      },
    );

    const effortWt = effortWorker?.metadata?.worktree ?? wt;
    await t.test('worker --effort xhigh committed a change the reviewer can see', async () => {
      const effortWrote = await waitFor(
        () =>
          store.glanceInbox(home, TASK, 'orchestrator').find((m) => String(m.body ?? '').includes('EFFORT-W')) ?? null,
        { timeoutMs: 20000 },
      );
      assert.ok(!!effortWrote, JSON.stringify(effortWrote));
    });
    await t.test('reviewer --effort xhigh lifts a fresh Codex reviewer', () => {
      const effortReviewed = cli(['review', effortWt, '--task', TASK, '--harness', 'codex', '--effort', 'xhigh'], {
        cwd: ws,
        env,
      });
      const context = effortReviewed.out.slice(-600);
      assert.equal(effortReviewed.status, 0, context);
      assert.match(String(effortReviewed.out), /reviewer reviewer:effw started/, context);
    });
    const effortReviewer = store.participantOf(store.readTask(home, TASK), 'reviewer:effw');
    await t.test(
      'reviewer thread/start carries the same model_reasoning_effort; first RPC is turn/start with effort',
      async () => {
        const effortReviewerThread = await harnessThread(effortReviewer);
        const context = JSON.stringify({
          config: effortReviewerThread?.config,
          firstRpc: effortReviewerThread?.firstRpc,
        });
        assert.equal(effortReviewerThread?.config?.model_reasoning_effort, 'xhigh', context);
        assert.equal(effortReviewerThread?.config?.bypass_hook_trust, true, context);
        assert.equal(effortWorkerThread?.config?.bypass_hook_trust, true, context);
        assert.equal(effortReviewerThread?.firstRpc?.method, 'turn/start', context);
        assert.equal(effortReviewerThread?.firstRpc?.params?.effort, 'xhigh', context);
      },
    );
    if (effortWorker?.sessionRef) await codexDriver.stop(effortWorker.sessionRef);
    if (effortReviewer?.sessionRef) await codexDriver.stop(effortReviewer.sessionRef);
  });

  // ── A holder dies with its session ────────────────────────────────────────────
  //
  // The holder is detached on purpose: `promptobus spawn` returns after the first
  // turn and someone has to hold the app-server stdio. What it must NOT outlive is
  // its own session. Every other reap hangs off a cleanup hook — `stop`, and the
  // stand's `armCleanup` — and the one take-down that leaks reaches no hook at all:
  // the runner takes a file down with SIGKILL both at the file timeout and on
  // Ctrl-C. Reproduced on this file 2026-09-05: SIGKILL leaves the holder and its
  // app-server alive, SIGTERM leaves nothing, a clean finish leaves nothing. A
  // 2026-09-04 run left twelve such processes alive into the next day, each holding
  // a session file in a directory that had since been removed.
  //
  // So the record is removed here with the participant alive — which is what
  // removing the run directory does to it — and the holder is expected to reap
  // itself and its app-server. The wait is generous against the watch interval; the
  // pids come from the record, so nothing machine-wide is read.
  planParticipant(HARNESS, 'worker:reap', {
    turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-REAP' } }] }],
  });
  // Its own registry, and the whole of it is removed below — which is what removing a
  // run directory does to a holder. A registry of its own so the removal reaches this
  // participant and nothing else: the stand reaps on exit from the records it can
  // read, and taking the shared registry out from under it would leave a neighbour
  // unreaped. `stderr-loop` makes the app-server write on stderr every 200 ms, so the
  // holder is logging inside the window the watch has yet to close.
  await test(`removing a registry reaps its owner without recreating files`, async (t) => {
    const reapHome = path.join(SB, 'reap-state');
    const reapEnv = { ...env, PROMPTOBUS_CODEX_HOME: reapHome, [PROBE_VAR]: 'stderr-loop' };
    ownedServiceFixture(reapEnv);
    const reapUp = spawnWorker('reap', reapEnv, '--harness', 'codex');
    const reapRef = store.participantOf(store.readTask(home, TASK), 'worker:reap')?.sessionRef;
    const reapRec = readSession(reapRef ?? '', reapEnv);
    t.after(() => {
      for (const pid of [reapRec?.holderPid, reapRec?.appPid]) {
        if (pidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* gone between the read and the kill */
          }
        }
      }
    });
    await t.test('the participant whose registry is about to go is up, with a holder and an app-server', () => {
      const context = `${reapUp.status} · holder ${reapRec?.holderPid} app ${reapRec?.appPid} · ${reapUp.out}`;
      assert.equal(reapUp.status, 0, context);
      assert.ok(pidAlive(reapRec?.holderPid), context);
      assert.ok(pidAlive(reapRec?.appPid), context);
    });

    rmSync(reapHome, { recursive: true, force: true });
    await t.test(
      'the registry is gone — the holder reaps itself and its app-server, with nobody to reap it',
      async () => {
        const reaped = await waitFor(() => !pidAlive(reapRec?.holderPid) && !pidAlive(reapRec?.appPid), {
          timeoutMs: 20_000,
          stepMs: 500,
        });
        assert.ok(
          reaped,
          `holder ${reapRec?.holderPid} alive=${pidAlive(reapRec?.holderPid)} · ` +
            `app ${reapRec?.appPid} alive=${pidAlive(reapRec?.appPid)}`,
        );
      },
    );

    // The holder logs its app-server's stderr, and the log used to create its own
    // directory on the way in. Under a removed registry that write would rebuild the
    // tree the holder is dying with — one directory per leaked run, forever.
    await t.test('a log write under a removed registry does not rebuild the tree', () =>
      assert.ok(!existsSync(reapHome), reapHome),
    );
  });

  {
    // The subject is a stale view OUTSIDE the registration window — inside it status says
    // "is starting" on purpose. Which branch this lands on must not depend on how long the
    // file took to get here: on a fast runner the spawn above is still inside the 30 s
    // window, and the check went red about the other branch. Aged by hand, precondition
    // asserted — a changed window cannot make this green in silence.
    const beforeAging = store.participantOf(store.readTask(home, TASK), WORKER);
    store.upsertParticipant(home, TASK, {
      ...beforeAging,
      metadata: {
        ...beforeAging?.metadata,
        started: new Date(Date.now() - (SPAWN_GRACE_SEC + 5) * 1000).toISOString(),
      },
    });
    await test('the participant sits outside the registration window before the LISTED check', () => {
      const aged = store.participantOf(store.readTask(home, TASK), WORKER);
      assert.equal(justSpawned(aged), false, `started ${aged?.metadata?.started} · window ${SPAWN_GRACE_SEC} s`);
    });

    const listedView = {
      state: 'stale',
      busy: false,
      stall: { kind: 'stale', reason: 'the holder did not name a thread within 133000 ms' },
      id: null,
      note: null,
    };
    const listedSnap = {};
    for (const p of store.readTask(home, TASK).participants ?? []) {
      const addr = p.metadata?.address;
      if (addr === WORKER) {
        listedSnap[addr] = listedView;
        listedSnap[store.addrDir(addr)] = listedView;
      }
    }
    await test('promptobus status prints LISTED for a stale Codex inspect view', () => {
      const listedOut = capture(() => printStatus(ws, { task: TASK, sessions: listedSnap }));
      // Picked by the whole address: `worker:cdx-second` contains `worker:cdx`, and the
      // aging above moved this record to the tail of the journal, so the neighbour now
      // prints first. A miss falls to '' — falling back to the whole output would let the
      // regexps find the subject's text on somebody else's line and pass having picked
      // nothing.
      const listedLine =
        String(listedOut)
          .split('\n')
          .find((l) => l.trimStart().startsWith(`${WORKER} \u00b7`)) ?? '';
      const context = listedLine
        ? listedLine.slice(-800)
        : `no line starting with "${WORKER} \u00b7" in:\n${String(listedOut).slice(-800)}`;
      assert.match(String(listedLine), /is LISTED, but there is no process behind it/, context);
      assert.match(String(listedLine), /There will be no messages from it/, context);
    });

    const fbox = buildWorkspace(path.join(SB, 'foreign-hooks'));
    writeHostConfig(fbox.ws, { tools: ['claude', 'codex'] });
    const fhome = path.join(fbox.ws, '.promptobus');
    const fbrief = path.join(SB, 'foreign-brief.md');
    writeFileSync(fbrief, '# foreign hooks\n\nSend a status and end the turn.\n');
    const fenv = { ...env, PROMPTOBUS_HOME: fhome };
    const FTASK = 'fhooks-t20260925-000000';
    store.createTask(fhome, { id: FTASK, title: 'foreign hooks', owner: ORCH_SESSION });
    planParticipant(HARNESS, 'worker:fplain', {
      turns: [
        {
          do: [
            { write: { path: 'fplain.txt', text: 'plain\n' } },
            { commit: { message: 'fplain' } },
            { tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'FPLAIN' } },
          ],
        },
      ],
    });
    planParticipant(HARNESS, 'reviewer:fplain', {
      turns: [
        { do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'result', body: 'FPLAIN-REVIEW' } }] },
      ],
    });
    function spawnHookWorker(worker, ...args) {
      return cli(
        [
          'spawn',
          '--repo',
          fbox.repo,
          '--brief',
          fbrief,
          '--task',
          FTASK,
          '--worker',
          worker,
          '--harness',
          'codex',
          ...args,
        ],
        { cwd: fbox.ws, env: fenv },
      );
    }
    const plainDry = spawnHookWorker('fplain', '--dry-run');
    const plainGuard = plainDry.out
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.includes('loop guard: '))
      ?.split('loop guard: ')
      .pop();
    const mainHooks = path.join(realpathSync(fbox.repoAbs), '.codex', 'hooks.json');
    mkdirSync(path.dirname(mainHooks), { recursive: true });
    writeFileSync(mainHooks, hooksDocument(plainGuard));
    await test('a project hooks file in the main checkout refuses before any write', () => {
      const refusedDry = spawnHookWorker('fforeign', '--dry-run');
      const refusedUp = spawnHookWorker('fforeign');
      const refusedPart = store.participantOf(store.readTask(fhome, FTASK), 'worker:fforeign');
      const context = `${refusedDry.out.slice(-400)}\n${refusedUp.out.slice(-400)}`;
      assert.notEqual(refusedDry.status, 0, context);
      assert.ok(refusedDry.out.includes(mainHooks), context);
      assert.ok(refusedDry.out.includes('remove or move that file'), context);
      assert.ok(refusedDry.out.includes('"trustedHooks.codex.Stop"'), context);
      assert.ok(refusedDry.out.includes('another harness'), context);
      assert.notEqual(refusedUp.status, 0, context);
      assert.ok(refusedPart == null, context);
      assert.ok(!existsSync(path.join(fbox.repoAbs, '.promptobus-worktrees')), context);
      assert.ok(!existsSync(path.join(fbox.repoAbs, '.claude', 'worktrees')), context);
    });
    rmSync(mainHooks);
    const mainConfig = path.join(realpathSync(fbox.repoAbs), '.codex', 'config.toml');
    writeFileSync(mainConfig, '[features]\napps = true\n');
    await test('a valid clone-root Codex config permits a worker plan', () => {
      const validConfig = spawnHookWorker('fconfig', '--dry-run');
      assert.equal(validConfig.status, 0, validConfig.out.slice(-400));
    });
    writeFileSync(mainConfig, '[features\napps = true\n');
    await test('a malformed clone-root Codex config refuses a worker before its worktree is made', () => {
      const refusedConfig = spawnHookWorker('fconfig');
      const context = refusedConfig.out.slice(-400);
      assert.notEqual(refusedConfig.status, 0, context);
      assert.ok(refusedConfig.out.includes(mainConfig), context);
      assert.ok(refusedConfig.out.includes('cannot parse clone-root project config'), context);
      assert.ok(!existsSync(path.join(fbox.repoAbs, '.promptobus-worktrees')), context);
      assert.ok(!existsSync(path.join(fbox.repoAbs, '.claude', 'worktrees')), context);
    });
    rmSync(mainConfig);
    await test('no project hooks file lifts a Codex worker', () => {
      const plainUp = spawnHookWorker('fplain');
      const context = plainUp.out.slice(-500);
      assert.equal(plainUp.status, 0, context);
      assert.match(String(plainUp.out), /worker worker:fplain lifted/, context);
    });
    await test('the worker with no project hooks file finished a turn', async () => {
      const plainSent = await waitFor(
        () =>
          store.glanceInbox(fhome, FTASK, 'orchestrator').find((m) => String(m.body ?? '').includes('FPLAIN')) ?? null,
        { timeoutMs: 20000 },
      );
      assert.ok(!!plainSent, JSON.stringify(plainSent));
    });
    const revSandbox = reviewSandbox(store.participantSettingsPath(realpathSync(fhome), FTASK, 'reviewer:fplain'));
    const revHooks = path.join(revSandbox, '.codex', 'hooks.json');
    mkdirSync(path.dirname(revHooks), { recursive: true });
    writeFileSync(revHooks, hooksDocument('old-guard'));
    const plainPart = store.participantOf(store.readTask(fhome, FTASK), 'worker:fplain');
    await test('the reviewer lifts and rewrites the file', () => {
      const revOwn = cli(
        ['review', plainPart?.metadata?.worktree ?? fbox.repoAbs, '--task', FTASK, '--harness', 'codex'],
        { cwd: fbox.ws, env: fenv },
      );
      const rewritten = existsSync(revHooks) ? readFileSync(revHooks, 'utf8') : '';
      const context = `${revOwn.out.slice(-500)}\n${rewritten.slice(0, 300)}`;
      assert.equal(revOwn.status, 0, context);
      assert.ok(rewritten.includes('--role reviewer:fplain'), context);
      assert.ok(!rewritten.includes('old-guard'), context);
    });
    // Records the repository's promptobus.json trusts lift a worker from a committed main-checkout file;
    // Codex runs that file itself, so the worktree's tracked copy is left alone and the guard goes to the home.
    const trackerCli = 'npx --no-install backslop';
    const trackerStart = `${trackerCli} hook session-start --harness codex`;
    const trackerStop = `${trackerCli} hook stop --harness codex`;
    const trackerDoc = (extra = []) =>
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: trackerStart }] }],
            Stop: [{ hooks: [{ type: 'command', command: trackerStop }] }, ...extra],
          },
        },
        null,
        2,
      )}\n`;
    const mainTrust = path.join(realpathSync(fbox.repoAbs), 'promptobus.json');
    const trustDoc = (codex) => `${JSON.stringify({ trustedHooks: { codex } }, null, 2)}\n`;
    const unrelatedCommand = 'node scripts/stop-note.mjs';
    writeFileSync(
      mainHooks,
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: unrelatedCommand }] }] } })}\n`,
    );
    writeFileSync(mainTrust, trustDoc({ Stop: [unrelatedCommand] }));
    const unrelatedDry = spawnHookWorker('funrelated', '--dry-run');
    let unrelatedPlan = null;
    await test('an unrelated command the repository trusts lifts a Codex worker plan, and the home holds the guard alone', () => {
      const unrelatedPrepare = thrown(() => {
        unrelatedPlan = codexDriver.prepare({
          ...ctx,
          cwd: plainPart?.metadata?.worktree,
          guardCommand: GUARD_CMD,
          task: FTASK,
          address: 'worker:funrelated',
        });
      });
      const context = `${unrelatedDry.out.slice(-500)}\n${unrelatedPrepare.msg}\n${unrelatedPlan?.homeHooks}`;
      assert.equal(unrelatedDry.status, 0, context);
      assert.ok(!unrelatedPrepare.threw, context);
      assert.ok(String(unrelatedPlan?.homeHooks).includes('--role worker:api'), context);
      assert.ok(!JSON.stringify(unrelatedPlan).includes(unrelatedCommand), context);
    });
    // A host whose guard argv names no promptobus: its installed guard, listed, is still refused by the lift's own guard.
    const customGuardHost = { nodePath: () => '/usr/bin/node', guardArgv: (args) => ['/x/mytool.js', 'bus', ...args] };
    const customGuard = guardHookCommand(customGuardHost, { address: 'worker:fcustom', taskId: FTASK, home: fhome });
    const installedCustomGuard = guardHookCommand(customGuardHost);
    writeFileSync(
      mainHooks,
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: installedCustomGuard }] }] } })}\n`,
    );
    writeFileSync(mainTrust, trustDoc({ Stop: [installedCustomGuard] }));
    const unbornWorktree = path.join(SB, 'fcustom-unborn-wt');
    const customWithoutGuard = thrown(() => codexDriver.refuseForeignProjectLayer(fbox.repoAbs, unbornWorktree));
    const customWithGuard = thrown(() =>
      codexDriver.refuseForeignProjectLayer(fbox.repoAbs, unbornWorktree, null, customGuard),
    );
    const customPrepare = thrown(() =>
      codexDriver.prepare({
        ...ctx,
        cwd: plainPart?.metadata?.worktree,
        guardCommand: customGuard,
        task: FTASK,
        address: 'worker:fcustom',
      }),
    );
    await test('distinct managed command does not admit the installed custom guard from a foreign Codex project layer', () => {
      const splitPrepare = thrown(() =>
        codexDriver.prepare({
          ...ctx,
          cwd: plainPart?.metadata?.worktree,
          guardCommand: '"/usr/bin/node" "/current/entry.js" live-bus guard',
          projectGuardCommand: customGuard,
          task: FTASK,
          address: 'worker:fcustom',
        }),
      );
      assert.ok(splitPrepare.threw, splitPrepare.msg);
      assert.ok(splitPrepare.msg.includes('/x/mytool.js'), splitPrepare.msg);
    });
    await test('a listed guard of a host whose guard argv names no promptobus refuses a Codex lift that carries that guard', () => {
      const context = `${customWithoutGuard.msg} · ${customWithGuard.msg} · ${customPrepare.msg}`;
      assert.ok(!customWithoutGuard.threw, context);
      assert.ok(customWithGuard.threw, context);
      assert.ok(customWithGuard.msg.includes('/x/mytool.js'), context);
      assert.ok(customPrepare.threw, context);
      assert.ok(customPrepare.msg.includes(mainHooks), context);
    });
    rmSync(mainTrust);
    writeFileSync(path.join(fbox.repoAbs, 'backslop.json'), `${JSON.stringify({ cli: trackerCli })}\n`);
    writeFileSync(mainHooks, trackerDoc());
    await test('tracker records beside a tracker config naming its cli, with no trust declaration, refuse and name the declaration', () => {
      const untrustedDry = spawnHookWorker('funtrusted', '--dry-run');
      const context = untrustedDry.out.slice(-600);
      assert.notEqual(untrustedDry.status, 0, context);
      assert.ok(untrustedDry.out.includes(trackerStop), context);
      assert.ok(untrustedDry.out.includes(mainTrust), context);
      assert.ok(!store.participantOf(store.readTask(fhome, FTASK), 'worker:funtrusted'), context);
    });
    rmSync(path.join(fbox.repoAbs, 'backslop.json'));
    writeFileSync(mainTrust, trustDoc({ SessionStart: [trackerStart], Stop: [trackerStop] }));
    const trackerCommitted =
      gitOk(['add', 'promptobus.json', '.codex/hooks.json'], fbox.repoAbs) &&
      gitOk(
        ['-c', 'user.email=hooks@example.com', '-c', 'user.name=hooks', 'commit', '-qm', 'tracker hooks'],
        fbox.repoAbs,
      );
    planParticipant(HARNESS, 'worker:faccept', {
      turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'FACCEPT' } }] }],
    });
    const acceptUp = spawnHookWorker('faccept');
    const acceptPart = store.participantOf(store.readTask(fhome, FTASK), 'worker:faccept');
    const acceptWt = acceptPart?.metadata?.worktree ?? '';
    const acceptHome = codexDriver.participantCodexHome({ task: FTASK, address: 'worker:faccept' }, fenv);
    const acceptPorc = spawnSync('git', ['-C', acceptWt, 'status', '--porcelain'], { encoding: 'utf8' });
    const acceptHomeHooks = existsSync(path.join(acceptHome, 'hooks.json'))
      ? readFileSync(path.join(acceptHome, 'hooks.json'), 'utf8')
      : '';
    await test('a main-checkout hooks file holding only trusted tracker records lifts a Codex worker', () => {
      const context = acceptUp.out.slice(-500);
      assert.ok(trackerCommitted, context);
      assert.equal(acceptUp.status, 0, context);
      assert.match(String(acceptUp.out), /worker worker:faccept lifted/, context);
    });
    await test('the worker tree with a tracked .codex/hooks.json stays clean, the guard is in the home only', () => {
      const context = `${acceptPorc.status} [${acceptPorc.stdout}] home: ${acceptHomeHooks.slice(0, 300)}`;
      assert.equal(acceptPorc.status, 0, context);
      assert.equal(acceptPorc.stdout, '', context);
      assert.equal(readFileSync(path.join(acceptWt, '.codex', 'hooks.json'), 'utf8'), trackerDoc(), context);
      assert.ok(acceptHomeHooks.includes('--role worker:faccept'), context);
      assert.ok(!acceptHomeHooks.includes(trackerCli), context);
    });
    await test('the worker lifted beside the tracker records finished a turn', async () => {
      const acceptSent = await waitFor(
        () =>
          store.glanceInbox(fhome, FTASK, 'orchestrator').find((m) => String(m.body ?? '').includes('FACCEPT')) ?? null,
        { timeoutMs: 20000 },
      );
      assert.ok(!!acceptSent, JSON.stringify(acceptSent));
    });
    await test('a Codex approver worktree with a tracked .codex/hooks.json passes the launch-file check', () => {
      const approverWt = path.join(SB, 'faccept-approver-wt');
      const approverAdded = gitOk(['worktree', 'add', '--detach', approverWt], fbox.repoAbs);
      const approverPlan = codexDriver.prepare({
        ...ctx,
        cwd: approverWt,
        guardCommand: GUARD_CMD,
        role: 'approver',
        task: FTASK,
        address: 'approver:faccept',
      });
      const approverLaunch = thrown(() => approverLayer(approverPlan, approverWt));
      assert.ok(approverAdded, approverLaunch.msg);
      assert.ok(existsSync(path.join(approverWt, '.codex', 'hooks.json')), approverLaunch.msg);
      assert.ok(!approverLaunch.threw, approverLaunch.msg);
      assert.notEqual(approverPlan.homeHooks, null, approverLaunch.msg);
    });
    writeFileSync(mainHooks, trackerDoc([{ hooks: [{ type: 'command', command: 'echo foreign-record' }] }]));
    await test('a foreign record beside the tracker ones still refuses, and the refusal names that record', () => {
      const foreignRecord = spawnHookWorker('frecord', '--dry-run');
      const context = foreignRecord.out.slice(-600);
      assert.notEqual(foreignRecord.status, 0, context);
      assert.ok(foreignRecord.out.includes(mainHooks), context);
      assert.ok(foreignRecord.out.includes('echo foreign-record'), context);
      assert.ok(foreignRecord.out.includes('"trustedHooks.codex.Stop"'), context);
      assert.ok(!store.participantOf(store.readTask(fhome, FTASK), 'worker:frecord'), context);
    });
    gitOk(['checkout', '--', '.codex/hooks.json'], fbox.repoAbs);
    for (const addr of ['worker:fplain', 'reviewer:fplain', 'worker:faccept']) {
      const part = store.participantOf(store.readTask(fhome, FTASK), addr);
      if (part?.sessionRef) await codexDriver.stop(part.sessionRef);
    }
  }

  // A dead process alone does not prove terminal command accounting for native done.
  planParticipant(HARNESS, 'worker:orphan', {
    turns: [{ do: [{ tool: 'promptobus_send', args: { to: 'orchestrator', type: 'status', body: 'CODEX-ORPHAN' } }] }],
  });
  const orphanUp = spawnWorker('orphan', env, '--harness', 'codex');
  const orphanPart = store.participantOf(store.readTask(home, TASK), 'worker:orphan');
  const orphanRec = readSession(orphanPart?.sessionRef ?? '', env);
  const orphanHomeLive = orphanRec?.codexHome ?? '';
  // Killed, not stopped: this is the take-down that reaches no hook.
  for (const pid of [orphanRec?.holderPid, orphanRec?.appPid]) {
    if (pidAlive(pid)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* no group */
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  await test('a participant whose holder was killed still has its home, and its record still names it', async () => {
    const orphanDead = await waitFor(() => !pidAlive(orphanRec?.holderPid) && !pidAlive(orphanRec?.appPid), {
      timeoutMs: 20_000,
      stepMs: 250,
    });
    const context = `${orphanHomeLive} · ${JSON.stringify(codexDriver.inspect(orphanPart?.sessionRef ?? ''))}`;
    assert.equal(orphanUp.status, 0, context);
    assert.ok(orphanDead, context);
    assert.ok(!!orphanHomeLive, context);
    assert.ok(existsSync(orphanHomeLive), context);
    assert.equal(codexDriver.inspect(orphanPart?.sessionRef ?? '').state, 'stale', context);
  });

  await test('native done refuses unresolved work and retains the killed participant home and task bytes', () => {
    const beforeNativeDone = readFileSync(store.taskFile(home, TASK));
    const doneOut = cli(['done', '--task', TASK], { cwd: ws, env });
    const context = `${doneOut.status} · ${orphanHomeLive} · ${doneOut.out.slice(-400)}`;
    assert.notEqual(doneOut.status, 0, context);
    assert.ok(doneOut.out.includes('native work is active or unresolved'), context);
    assert.ok(existsSync(orphanHomeLive), context);
    assert.ok(readFileSync(store.taskFile(home, TASK)).equals(beforeNativeDone), context);
  });
}
restore();
