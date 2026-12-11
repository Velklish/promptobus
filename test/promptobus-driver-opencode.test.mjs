// OpenCode driver — the worker-lift halves. Run: npm test
//
// Subject: what `prepare` hands the lift (holder argv, config file, env), the registry entry,
// the holder protocol mapping against a stub server, and the availability probe. The live lift
// is the task's verification, run once by hand against the real binary.
import { check, skip } from './check.mjs';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { fileURLToPath } from 'node:url';
import { listenTestSocket, makeSandbox, stubCommand } from './sandbox.mjs';
import { participantRecord } from '../lib/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SB = makeSandbox('promptobus-driver-opencode-');

const {
  OPENCODE,
  opencodeDriver,
  prepare,
  permissionDeny,
  PERMISSION_MODES,
  apiArgv,
  parseSessionList,
  viewOf,
  REVIEWER_DENY,
  listSessionsSync,
  SESSION_RECORD_VAR,
  OPENCODE_PROVEN_VERSION,
  opencodeMcpCompatibility,
  diagnoseSelectedOpenCode,
  openCodeLaunchExecutable,
  openCodeVersionLabel,
  mcpDenyTools,
  activate,
  checkWake,
  registerWake,
  renderNotification,
  holderRecord,
  waitManagedMcp,
} = await import(path.join(here, '..', 'lib', 'driver-opencode.js'));
const { sessionKey } = await import('../lib/harness-registry.js');
const {
  holderPassword,
  holderUrl,
  portOfLog,
  idleOutcome,
  createSession,
  sendPrompt,
  readMessages,
  deleteSession,
  waitReady,
} = await import(path.join(here, '..', 'lib', 'opencode-session.js'));
const { REGISTRY } = await import(path.join(here, '..', 'lib', 'drivers.js'));
const { launchHarnesses } = await import(path.join(here, '..', 'lib', 'strict-launch.js'));
const { opencodeGuardNote } = await import(path.join(here, '..', 'lib', 'spawn.js'));
const { planRun } = await import(path.join(here, '..', 'lib', 'exec.js'));

check(
  ': dry-run names the missing loop-guard hook instead of files that never land',
  opencodeGuardNote({ mcpConfigPath: path.join(SB, 'opencode.json') }).includes('no loop-guard hook'),
  'guard note',
);

check(
  ': opencode is admitted to teamlead lifts',
  launchHarnesses('teamlead').includes('opencode'),
  launchHarnesses('teamlead').join(','),
);
const { opencodeAvailability } = await import(path.join(here, '..', 'lib', 'model-routing', 'adapter-opencode.js'));

// --- registry ---------------------------------------------------------------

check(
  ': opencode is registered under its own name',
  OPENCODE === 'opencode' && REGISTRY.drivers.opencode === opencodeDriver,
  Object.keys(REGISTRY.drivers).sort().join(','),
);

check(
  ': worker capabilities are spawn/inspect/stop with push activation and approver lift',
  opencodeDriver.capabilities.spawn === true &&
    opencodeDriver.capabilities.inspect === true &&
    opencodeDriver.capabilities.stop === true &&
    opencodeDriver.capabilities.activation === 'push' &&
    opencodeDriver.capabilities.mcpDenyTools === true &&
    opencodeDriver.capabilities.approverLift === true,
  JSON.stringify(opencodeDriver.capabilities),
);

check(
  ': the default model names the owner-ordered provider and model',
  opencodeDriver.options.defaultModel === 'opencode-go/muse-spark-1.3-contributor',
  opencodeDriver.options.defaultModel,
);

check(
  ': the contract dictionary is complete — deny list, http channel, null identity',
  Array.isArray(opencodeDriver.options.denyTools) &&
    opencodeDriver.options.denyTools.length > 0 &&
    opencodeDriver.options.knockChannel === 'http' &&
    opencodeDriver.options.identityVar === null &&
    opencodeDriver.options.mcpIdentity?.recordVar === 'PROMPTOBUS_OPENCODE_SESSION',
  JSON.stringify({
    deny: opencodeDriver.options.denyTools,
    knock: opencodeDriver.options.knockChannel,
    identity: opencodeDriver.options.identityVar,
  }),
);

// --- holder words -----------------------------------------------------------

check(
  ': holder passwords have the binary shape',
  /^[A-Za-z0-9]{43}$/.test(holderPassword()) && holderPassword() !== holderPassword(),
  'password shape or collision',
);

check(
  ': the listening port is read off the holder log line',
  portOfLog('server listening on http://127.0.0.1:57936\n') === 57936 &&
    portOfLog('Server Listening on http://127.0.0.1:57936\n') === 57936 &&
    portOfLog('starting up\n') === null,
  'log port parse',
);

check(': holder url is loopback with the port', holderUrl(57936) === 'http://127.0.0.1:57936', holderUrl(57936));

check(
  ': a trailing idle outcome ends the wait, anything else does not',
  idleOutcome({ data: [{ type: 'idle', outcome: 'succeeded' }] }) === 'succeeded' &&
    idleOutcome({ data: [{ type: 'idle', outcome: 'succeeded' }, { type: 'assistant' }] }) === 'succeeded' &&
    idleOutcome({ data: [{ type: 'assistant' }, { type: 'idle', outcome: 'succeeded' }] }) === null &&
    idleOutcome({ data: [{ type: 'assistant' }] }) === null &&
    idleOutcome({ data: [] }) === null,
  'idle outcome parse',
);

// --- prepare ----------------------------------------------------------------

const SERVERS = {
  promptobus: {
    type: 'stdio',
    command: 'node',
    args: ['bus.mjs'],
    env: { PROMPTOBUS_ROLE: 'worker:x' },
  },
  bus: { type: 'stdio', command: '/bin/node', args: ['/bin/node', 'mcp'] },
  docs: { url: 'https://docs.example/mcp', headers: { api_key: 'k' } },
  skip: 'not-an-entry',
};
const planFor = (extra = {}) =>
  prepare({
    ref: 'worker:x',
    mcp: { servers: SERVERS },
    prompt: 'work',
    model: null,
    permissionMode: 'auto',
    mcpConfigPath: path.join(SB, 'opencode.json'),
    env: {},
    ...extra,
  });

const plan = planFor();
check(
  ': argv lifts a holder on a chosen-at-start port, prompt beside it, not inside it',
  plan.argv.join(' ') === 'serve --port 0 --hostname 127.0.0.1' &&
    plan.prompt === 'work' &&
    plan.holder?.title === 'worker:x' &&
    /^[A-Za-z0-9]{43}$/.test(plan.holder?.password ?? ''),
  JSON.stringify({ argv: plan.argv, holder: { ...plan.holder, password: '<redacted>' } }),
);

check(
  ': the lift learns config, skills and password through env, and the worktree stays clean',
  plan.env.OPENCODE_CONFIG === path.join(SB, 'opencode.json') &&
    typeof plan.env.OPENCODE_CONFIG_DIR === 'string' &&
    plan.env.OPENCODE_SERVER_PASSWORD === plan.holder.password &&
    opencodeDriver.options.launchDirs.length === 0,
  JSON.stringify({ config: plan.env.OPENCODE_CONFIG, dir: plan.env.OPENCODE_CONFIG_DIR }),
);

const written = JSON.parse(plan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
check(
  ': the config names the lift model default',
  written.model === 'opencode-go/muse-spark-1.3-contributor',
  written.model,
);

check(
  ': stdio servers become local entries, url entries remote ones, junk is dropped',
  written.mcp.servers?.promptobus?.type === 'local' &&
    written.mcp.servers?.promptobus?.command.join(' ') === 'node bus.mjs' &&
    written.mcp.servers?.promptobus?.environment?.PROMPTOBUS_ROLE === 'worker:x' &&
    written.mcp.servers?.docs?.type === 'remote' &&
    written.mcp.servers?.docs?.url === 'https://docs.example/mcp' &&
    written.mcp.servers?.bus?.command.join(' ') === '/bin/node /bin/node mcp' &&
    !('skip' in written.mcp.servers) &&
    !('promptobus' in written.mcp),
  JSON.stringify(written.mcp),
);

check(': no permission section without denied tools', written.permission === undefined, JSON.stringify(written));

const denied = JSON.parse(
  planFor({ denyTools: ['Edit', 'Bash'] }).files.find((f) => f.path === path.join(SB, 'opencode.json')).text,
);
check(
  ': denied tools land in the permission map in opencode spelling',
  denied.permission?.edit === 'deny' && denied.permission?.bash === 'deny',
  JSON.stringify(denied.permission),
);
check(
  ': the deny map helper lowercases unknown names instead of dropping them',
  permissionDeny(['CustomTool']).customtool === 'deny',
  JSON.stringify(permissionDeny(['CustomTool'])),
);

check(
  ': only auto is a mode — anything else refuses in the engine',
  PERMISSION_MODES.join(',') === 'auto',
  PERMISSION_MODES.join(','),
);

let effortRefused = null;
try {
  planFor({ effort: 'high' });
} catch (error) {
  effortRefused = error;
}
check(
  ': an unsupported effort refuses — no variant mapping is guessed',
  effortRefused !== null && /effort/i.test(effortRefused.message ?? ''),
  effortRefused?.message ?? 'no refusal',
);

const variantPlan = planFor({ model: 'fixture-provider/review/model', effort: 'xhigh' });
check(
  ': xhigh preserves provider and model id for session selection without putting a variant in the default',
  JSON.stringify(variantPlan.modelSelection) ===
    JSON.stringify({ providerID: 'fixture-provider', id: 'review/model', variant: 'xhigh' }) &&
    variantPlan.mcpConfig.model === 'fixture-provider/review/model',
  JSON.stringify(variantPlan.modelSelection),
);

for (const role of ['reviewer', 'approver']) {
  const rolePlan = planFor({ role, denyTools: ['edit', 'bash'] });
  const roleCfg = JSON.parse(rolePlan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
  check(
    `: a ${role} lift carries the deny map instead of refusing`,
    roleCfg.permission?.edit === 'deny' && roleCfg.permission?.bash === 'deny',
    JSON.stringify(roleCfg.permission),
  );
}

const managedPlan = planFor();
const launchServer = (suffix = '') => ({
  url: 'http://127.0.0.1:1234/mcp/bus',
  oauth: false,
  headers: { Authorization: `Bearer {env:PROMPTOBUS_CLIENT_TOKEN${suffix}}` },
});
opencodeDriver.replaceMcpServers(managedPlan, { promptobus: launchServer(), root_promptobus: launchServer('_ABC') });
const overlay = JSON.parse(managedPlan.env.OPENCODE_CONFIG_CONTENT);
check(
  ': managed launch gives only its named connections the late config layer',
  Object.keys(overlay.mcp.servers).join(',') === 'promptobus,root_promptobus' &&
    overlay.mcp.servers.promptobus.headers.Authorization === 'Bearer {env:PROMPTOBUS_CLIENT_TOKEN}' &&
    overlay.mcp.servers.root_promptobus.headers.Authorization === 'Bearer {env:PROMPTOBUS_CLIENT_TOKEN_ABC}' &&
    managedPlan.mcpConfig.mcp.servers.docs.type === 'remote' &&
    !('docs' in overlay.mcp.servers) &&
    !('OPENCODE_CONFIG_PROJECT_DISABLE' in managedPlan.env),
);

const schemaBytes = readFileSync(path.join(here, 'fixtures', 'opencode-config.schema.json'));
const schemaHash = createHash('sha256').update(schemaBytes).digest('hex');
const schemaDocument = JSON.parse(schemaBytes.toString('utf8'));
const mcpSchema = { $id: schemaDocument.$id, $defs: schemaDocument.$defs, ...schemaDocument.properties.mcp };
const validateMcp = new Ajv2020({ strict: false, allErrors: true }).compile(mcpSchema);
const mcpErrors = (value) => (validateMcp(value) ? '' : validateMcp.errors.map((error) => error.message).join('; '));
const timedPlan = planFor({
  mcp: {
    servers: {
      local_probe: { type: 'stdio', command: 'node', args: ['probe.mjs'], tool_timeout_sec: 1.5 },
      remote_probe: {
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer {env:TOKEN}' },
        oauth: false,
        tool_timeout_sec: 2,
      },
    },
  },
});
opencodeDriver.replaceMcpServers(timedPlan, {
  remote_probe: {
    url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer {env:TOKEN}' },
    oauth: false,
    tool_timeout_sec: 2,
  },
});
const timedFile = timedPlan.files.find((file) => file.path === timedPlan.mcpConfigPath);
const timedWritten = JSON.parse(timedFile.text);
const timedOverlay = JSON.parse(timedPlan.env.OPENCODE_CONFIG_CONTENT);
const rebound = planFor({ home: 'h', task: 't', address: 'worker:bind' });
const reboundPointer = rebound.env[SESSION_RECORD_VAR];
opencodeDriver.replaceMcpServers(rebound, { promptobus: { type: 'stdio', command: 'node', args: ['bus.mjs'] } });
const reboundOverlay = JSON.parse(rebound.env.OPENCODE_CONFIG_CONTENT);
let zeroTimeout = null;
try {
  planFor({ mcp: { servers: { slow: { url: 'https://example.invalid/mcp', tool_timeout_sec: 0 } } } });
} catch (error) {
  zeroTimeout = error;
}
const nestedRemote = {
  type: 'remote',
  url: 'https://docs.example/mcp',
  oauth: false,
  headers: { api_key: 'k' },
  timeout: { execution: 1500 },
};
const formats = {
  v2: opencodeMcpCompatibility({ mcp: { servers: { docs: nestedRemote } } }),
  v1: opencodeMcpCompatibility({ mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: false } } }),
  flatNested: opencodeMcpCompatibility({ mcp: { docs: nestedRemote } }),
  zero: opencodeMcpCompatibility({ mcp: { servers: { docs: { ...nestedRemote, timeout: { execution: 0 } } } } }),
  mixed: opencodeMcpCompatibility({
    mcp: { servers: { docs: nestedRemote }, docs: { type: 'remote', url: 'https://docs.example/mcp' } },
  }),
  otherVersion: opencodeMcpCompatibility({ mcp: { servers: { docs: nestedRemote } } }, '1.2.3'),
};
check(
  ': both OpenCode inputs match proven 2.0.20 mcp.servers, including timeout, oauth and headers',
  schemaHash === 'e0e44be6daf94879e0ba25691dbe3581f3516dbf98912b9b7088587307fbbd84' &&
    opencodeDriver.options.provenVersion === OPENCODE_PROVEN_VERSION &&
    timedFile.secret === true &&
    timedFile.path === timedPlan.env.OPENCODE_CONFIG &&
    reboundOverlay.mcp.servers.promptobus.environment[SESSION_RECORD_VAR] === reboundPointer &&
    mcpErrors(timedWritten.mcp) === '' &&
    mcpErrors(timedOverlay.mcp) === '' &&
    timedWritten.mcp.servers.local_probe.timeout?.execution === 1500 &&
    timedWritten.mcp.servers.local_probe.command.join(' ') === 'node probe.mjs' &&
    timedOverlay.mcp.servers.remote_probe.timeout?.execution === 2000 &&
    timedOverlay.mcp.servers.remote_probe.oauth === false &&
    timedOverlay.mcp.servers.remote_probe.headers.Authorization === 'Bearer {env:TOKEN}' &&
    !('local_probe' in timedOverlay.mcp.servers) &&
    timedWritten.mcp.servers.local_probe.type === 'local' &&
    zeroTimeout instanceof Error &&
    /tool_timeout_sec/.test(zeroTimeout.message) &&
    mcpErrors({ servers: { docs: { ...nestedRemote, timeout: { execution: 0 } } } }) !== '' &&
    mcpErrors({ docs: nestedRemote }) !== '' &&
    formats.v2.kind === 'v2' &&
    formats.v1.kind === 'v1' &&
    formats.flatNested.kind === 'unsupported' &&
    formats.zero.kind === 'unsupported' &&
    formats.mixed.kind === 'undefined' &&
    formats.otherVersion.kind === 'undefined',
  JSON.stringify({
    schemaHash,
    file: mcpErrors(timedWritten.mcp),
    overlay: mcpErrors(timedOverlay.mcp),
    zero: zeroTimeout?.message,
    formats,
  }),
);

let fractionalMs = null;
let fractionalError = null;
try {
  const fractional = planFor({
    mcp: { servers: { remote_probe: { url: 'https://example.invalid/mcp', tool_timeout_sec: 1.001 } } },
  });
  const fractionalWritten = JSON.parse(fractional.files.find((file) => file.path === fractional.mcpConfigPath).text);
  fractionalMs = fractionalWritten.mcp.servers.remote_probe.timeout?.execution ?? null;
} catch (error) {
  fractionalError = error;
}
check(
  ': 1.001 seconds round-trip to 1001 milliseconds',
  fractionalError === null && fractionalMs === 1001 && fractionalMs / 1000 === 1.001,
  fractionalError instanceof Error ? fractionalError.message : String(fractionalMs),
);
let drifted = null;
try {
  planFor({ mcp: { servers: { slow: { url: 'https://example.invalid/mcp', tool_timeout_sec: 1.0004 } } } });
} catch (error) {
  drifted = error;
}
check(
  ': a fractional timeout that does not round-trip is refused',
  drifted instanceof Error && /tool_timeout_sec/.test(drifted.message),
  drifted?.message ?? 'no refusal',
);
const negativeTimeout = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', timeout: -1 } },
});
const negativePort = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: -1 } } },
});
check(
  ': a negative flat V1 timeout is diagnosed',
  negativeTimeout.kind === 'unsupported' && negativeTimeout.diagnosis.includes('flat V1 timeout is negative'),
  JSON.stringify(negativeTimeout),
);
check(
  ': a negative flat V1 oauth.callbackPort is diagnosed',
  negativePort.kind === 'unsupported' && negativePort.diagnosis.includes('flat V1 oauth.callbackPort is negative'),
  JSON.stringify(negativePort),
);
const camelOauth = {
  type: 'remote',
  url: 'https://docs.example/mcp',
  oauth: { callbackPort: 19876 },
};
const camel = opencodeMcpCompatibility({ mcp: { servers: { docs: camelOauth } } });
const encodedOauth = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callback_port: 19876 } } } },
});
check(
  ': V2 oauth.callbackPort is not the proven callback_port field',
  camel.kind === 'unsupported' &&
    camel.diagnosis.includes('oauth.callbackPort is not in the proven') &&
    encodedOauth.kind === 'v2' &&
    mcpErrors({ servers: { docs: camelOauth } }) !== '' &&
    mcpErrors({
      servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callback_port: 19876 } } },
    }) === '',
  JSON.stringify({ camel, encodedOauth, schema: mcpErrors({ servers: { docs: camelOauth } }) }),
);
const versionDir = path.join(SB, 'version-bins');
const versionBody = (line) =>
  `if (process.argv[2] === '--version') console.log(${JSON.stringify(line)});\nelse process.exitCode = 1;\n`;
stubCommand(versionDir, 'version-opencode', versionBody('opencode v2.3.2'));
stubCommand(versionDir, 'proven-opencode', versionBody('opencode v2.0.20'));
stubCommand(versionDir, 'unread-opencode', versionBody('opencode build'));
stubCommand(versionDir, 'prerelease-opencode', versionBody('opencode v2.0.20-rc.1'));
const versionBin = path.join(versionDir, 'version-opencode');
const provenBin = path.join(versionDir, 'proven-opencode');
const unreadBin = path.join(versionDir, 'unread-opencode');
const prereleaseBin = path.join(versionDir, 'prerelease-opencode');
const v2Doc = { mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: false } } } };
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => warnings.push(args.map(String).join(' '));
let foreignLaunch;
let provenLaunch;
let unreadLaunch;
try {
  foreignLaunch = diagnoseSelectedOpenCode(versionBin, v2Doc, process.env);
  provenLaunch = diagnoseSelectedOpenCode(provenBin, v2Doc, process.env);
  unreadLaunch = diagnoseSelectedOpenCode(unreadBin, v2Doc, process.env);
} finally {
  console.warn = originalWarn;
}
check(
  ': the selected binary version is diagnosed before launch',
  foreignLaunch.kind === 'undefined' &&
    foreignLaunch.diagnosis.includes('2.3.2') &&
    warnings.some((line) => line.includes('2.3.2')) &&
    provenLaunch.kind === 'v2' &&
    warnings.length === 2 &&
    !warnings.some((line) => line.includes('undefined for 2.0.20')) &&
    unreadLaunch.kind === 'undefined' &&
    unreadLaunch.diagnosis.includes('unknown'),
  JSON.stringify({ foreignLaunch, provenLaunch, unreadLaunch, warnings }),
);
const prereleaseLaunch = diagnoseSelectedOpenCode(prereleaseBin, v2Doc, process.env);
check(
  ': a prerelease token is not the proven OpenCode release',
  openCodeVersionLabel('opencode v2.0.20-rc.1\n') === '2.0.20-rc.1' &&
    openCodeVersionLabel('opencode v2.0.20\n') === '2.0.20' &&
    prereleaseLaunch.kind === 'undefined' &&
    prereleaseLaunch.diagnosis.includes('2.0.20-rc.1'),
  JSON.stringify(prereleaseLaunch),
);
const launchDir = path.join(SB, 'launch-cwd');
const decoyDir = path.join(SB, 'decoy-cwd');
stubCommand(path.join(launchDir, 'bin'), 'opencode', versionBody('opencode v2.0.20'));
stubCommand(path.join(decoyDir, 'bin'), 'opencode', versionBody('opencode v9.9.9'));
const previousCwd = process.cwd();
const winLaunch = path.join(SB, 'win-launch');
const winDecoy = path.join(SB, 'win-decoy');
stubCommand(path.join(winLaunch, 'bin'), 'opencode', versionBody('opencode v2.0.20'), { platform: 'win32' });
stubCommand(path.join(winDecoy, 'bin'), 'opencode', versionBody('opencode v9.9.9'), { platform: 'win32' });
process.chdir(decoyDir);
let holder = null;
let sameFileLaunch;
let winHolder = null;
try {
  const relativePath = { ...process.env, PATH: 'bin', Path: 'bin' };
  holder = openCodeLaunchExecutable('opencode', relativePath, launchDir);
  sameFileLaunch = diagnoseSelectedOpenCode(holder, v2Doc, process.env, launchDir);
  process.chdir(winDecoy);
  winHolder = openCodeLaunchExecutable('opencode', relativePath, winLaunch, 'win32');
} finally {
  process.chdir(previousCwd);
}
const fixtureExecutable = (dir, name, platform = process.platform) => {
  const file = path.join(dir, 'bin', platform === 'win32' ? `${name}.cmd` : name);
  return existsSync(file) ? realpathSync(file) : file;
};
const launchFile = fixtureExecutable(launchDir, 'opencode');
const winLaunchFile = fixtureExecutable(winLaunch, 'opencode', 'win32');
const winDecoyFile = fixtureExecutable(winDecoy, 'opencode', 'win32');
const winPlan = planRun(winLaunchFile, ['--version'], { platform: 'win32' });
check(
  ': version is read from the resolved binary in the launch directory',
  holder === launchFile && sameFileLaunch.kind === 'v2',
  JSON.stringify({ holder, launchFile, sameFileLaunch }),
);
check(
  ': the Windows holder path is the launch directory executable',
  winHolder === winLaunchFile &&
    winHolder !== winDecoyFile &&
    winPlan.ok === true &&
    winPlan.verbatim === true &&
    /(^|[\\/])cmd\.exe$/i.test(winPlan.file) &&
    winPlan.args.join(' ').includes(path.basename(winLaunchFile)),
  JSON.stringify({ winHolder, winLaunchFile, winDecoyFile, winPlan }),
);
const stringDisabled = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: 'false' } } },
});
const zeroPort = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: 0 } } },
});
const protocolList = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', protocol: ['auto'] } } },
});
const oauthTrue = opencodeMcpCompatibility({
  mcp: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } },
});
const encodedOauthTrue = opencodeMcpCompatibility({
  mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } } },
});
const flatCommand = opencodeMcpCompatibility({ mcp: { docs: { type: 'local', command: [42] } } });
const flatCwd = opencodeMcpCompatibility({ mcp: { docs: { type: 'local', command: ['node'], cwd: 1 } } });
check(
  ': a string disabled value is not the proven boolean',
  stringDisabled.kind === 'unsupported' &&
    stringDisabled.diagnosis.includes('disabled must be a boolean') &&
    mcpErrors({ servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', disabled: 'false' } } }) !== '',
  JSON.stringify(stringDisabled),
);
check(
  ': a flat V1 oauth.callbackPort of 0 is not a port',
  zeroPort.kind === 'unsupported' &&
    zeroPort.diagnosis.includes('oauth.callbackPort is not an integer port from 1 to 65535') &&
    mcpErrors({ docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: { callbackPort: 0 } } }) !== '',
  JSON.stringify(zeroPort),
);
check(
  ': a protocol array is not the proven protocol string',
  protocolList.kind === 'unsupported' &&
    protocolList.diagnosis.includes('protocol is not a proven') &&
    mcpErrors({ servers: { docs: { type: 'remote', url: 'https://docs.example/mcp', protocol: ['auto'] } } }) !== '',
  JSON.stringify(protocolList),
);
check(
  ': oauth true is neither false nor an oauth object',
  oauthTrue.kind === 'unsupported' &&
    oauthTrue.diagnosis.includes('oauth is neither false nor an oauth object') &&
    encodedOauthTrue.kind === 'unsupported' &&
    encodedOauthTrue.diagnosis.includes('oauth is neither false nor an oauth object') &&
    mcpErrors({ docs: { type: 'remote', url: 'https://docs.example/mcp', oauth: true } }) !== '',
  JSON.stringify({ oauthTrue, encodedOauthTrue }),
);
check(
  ': a flat V1 local command of non-strings is not a string array',
  flatCommand.kind === 'unsupported' &&
    flatCommand.diagnosis.includes('flat V1 local command is not a string array') &&
    flatCwd.kind === 'unsupported' &&
    flatCwd.diagnosis.includes('cwd must be a string') &&
    mcpErrors({ docs: { type: 'local', command: [42] } }) !== '',
  JSON.stringify({ flatCommand, flatCwd }),
);

const mcpNames = ['promptobus', 'root_promptobus'];
const mcpState = (bus, root) => ({
  status: 200,
  data: { data: [bus, root].map((status, i) => ({ name: mcpNames[i], status: { status } })) },
});
const mcpCalls = [];
let grantChecks = 0;
await waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => ++grantChecks > 1, {
  fetchFn: async (_url, _password, method, route) => {
    mcpCalls.push([method, route]);
    return mcpCalls.length === 1 ? mcpState('connected', 'pending') : mcpState('connected', 'connected');
  },
  sleepFn: async () => {},
});
check(
  ': managed holder waits for all names in one snapshot and the exact grant connections',
  mcpCalls.length === 3 &&
    grantChecks === 2 &&
    mcpCalls.every(([method, route]) => method === 'GET' && route === '/api/mcp'),
);

let snapshots = 0;
await assert.rejects(
  waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => true, {
    fetchFn: async () => (++snapshots === 1 ? mcpState('connected', 'pending') : mcpState('failed', 'connected')),
    sleepFn: async () => {},
  }),
  /promptobus did not connect/,
);
await assert.rejects(
  waitManagedMcp('http://127.0.0.1:9', 'fixture', mcpNames, () => false, {
    timeoutMs: 0,
    fetchFn: async () => mcpState('connected', 'connected'),
  }),
  /did not initialize its launch-owned connections/,
);
// --- inspect core -----------------------------------------------------------

const RECORD = { url: 'http://127.0.0.1:9', password: 'secret', sessionId: 'ses_x', cwd: SB };
check(
  ': the list call names the holder server and the list operation',
  apiArgv(RECORD).join(' ') === 'api --server http://127.0.0.1:9 session.list',
  apiArgv(RECORD).join(' '),
);

check(
  ': the list envelope parses, garbage does not',
  parseSessionList(JSON.stringify({ data: [{ id: 'ses_x' }] }))?.[0]?.id === 'ses_x' &&
    parseSessionList('nope') === null &&
    parseSessionList(JSON.stringify({ data: {} })) === null,
  'envelope parse',
);

check(
  ': the view is alive-busy without idle time, alive-idle with it, gone off-list',
  viewOf(RECORD, [{ id: 'ses_x', time: {} }]).busy === true &&
    viewOf(RECORD, [{ id: 'ses_x', time: { idle: 1 } }]).busy === false &&
    viewOf(RECORD, [{ id: 'ses_x', time: { idle: 1 } }]).state === 'alive' &&
    viewOf(RECORD, [{ id: 'ses_other' }]).state === 'gone',
  'snapshot view',
);

check(
  ': an unreadable list is unknown, not death',
  listSessionsSync(RECORD, () => ({ error: new Error('nope'), status: 1 })) === null &&
    listSessionsSync(RECORD, () => ({ status: 0, stdout: 'garbage' })) === null,
  'unreadable list',
);

const boundPlan = planFor({ home: 'h', task: 't', address: 'worker:x' });
const boundCfg = JSON.parse(boundPlan.files.find((f) => f.path === path.join(SB, 'opencode.json')).text);
check(
  ': a bound lift points its bus entry and env at the session record',
  boundCfg.mcp.servers?.promptobus?.environment?.[SESSION_RECORD_VAR] !== undefined &&
    boundPlan.env[SESSION_RECORD_VAR] === boundCfg.mcp.servers.promptobus.environment[SESSION_RECORD_VAR],
  JSON.stringify(boundCfg.mcp.servers?.promptobus?.environment),
);

const slotPlan = planFor({ home: 'h', task: 't', address: 'orchestrator' });
check(
  ': an address without a file stem falls back to the lift ref, same file every relift',
  slotPlan.env[SESSION_RECORD_VAR] !== undefined &&
    slotPlan.env[SESSION_RECORD_VAR].endsWith('.session.json') &&
    slotPlan.env[SESSION_RECORD_VAR] ===
      planFor({ home: 'h', task: 't', address: 'orchestrator' }).env[SESSION_RECORD_VAR],
  slotPlan.env[SESSION_RECORD_VAR],
);

check(
  ': the wake operations ride the driver map, not beside it',
  typeof opencodeDriver.mcpDenyTools === 'function' &&
    typeof opencodeDriver.activate === 'function' &&
    typeof opencodeDriver.registerWake === 'function' &&
    typeof opencodeDriver.checkWake === 'function' &&
    typeof opencodeDriver.sayForeignWrite === 'function' &&
    typeof opencodeDriver.sweepParticipant === 'function' &&
    typeof opencodeDriver.renderNotification === 'function',
  'wake map',
);

check(
  ': the reviewer deny list is non-empty opencode permission keys',
  REVIEWER_DENY.length > 0 && REVIEWER_DENY.every((k) => k === k.toLowerCase()),
  REVIEWER_DENY.join(','),
);

// --- inspect / stop without a record ----------------------------------------

process.env.PROMPTOBUS_OPENCODE_HOME = path.join(SB, 'state');

check(
  ': inspect with no entry is unknown, not death',
  opencodeDriver.inspect('worker:x') === null,
  'non-null without an entry',
);

const stopped = await opencodeDriver.stop('worker:x');
check(': stop with no entry is idempotent', stopped.ok === true && stopped.stopped === false, JSON.stringify(stopped));

import { mkdirSync, readdirSync, writeFileSync as writeFile } from 'node:fs';
const sweepState = path.join(SB, 'state', 'sessions');
mkdirSync(sweepState, { recursive: true });
const sweepRecord = path.join(SB, 'sweep-session.json');
const sweepRef = 'worker:gone',
  sweepLaunch = 'owned-empty-sweep-generation';
writeFile(
  sweepRecord,
  JSON.stringify({
    ref: sweepRef,
    launchId: sweepLaunch,
    home: 'h',
    task: 't-sweep',
    address: sweepRef,
    holderPid: 4194304,
    url: null,
    sessionId: null,
    log: `${sweepRecord}.holder.log`,
  }),
);
writeFile(`${sweepRecord}.holder.log`, 'stale log\n');
writeFile(
  path.join(sweepState, `${sessionKey('worker:gone')}.json`),
  JSON.stringify({
    ref: sweepRef,
    launchId: sweepLaunch,
    recordPath: sweepRecord,
    sessionId: null,
    home: 'h',
    task: 't-sweep',
    address: sweepRef,
  }),
);
const selected = participantRecord(sweepRef, {
  harness: 'opencode',
  sessionRef: sweepRef,
  sessionId: null,
  nativeLaunchId: sweepLaunch,
  sessionRecord: sweepRecord,
});
let unrelatedRefusal;
try {
  await opencodeDriver.sweepParticipant(selected, 't-other');
} catch (error) {
  unrelatedRefusal = error;
}
const swept = await opencodeDriver.sweepParticipant(selected, 't-sweep');
check(
  ': sweep reaps the dead registry entries of the closed task and nothing else',
  swept.swept === 1 &&
    readdirSync(sweepState).length === 0 &&
    !readdirSync(SB).includes('sweep-session.json') &&
    !readdirSync(SB).some((n) => n.endsWith('.holder.log')) &&
    /cannot prove the owned primary record absent without its task scope/.test(unrelatedRefusal?.message ?? ''),
  JSON.stringify(swept),
);

// --- holder protocol against a stub -----------------------------------------

const seen = [];
const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    seen.push(`${req.method} ${req.url}`);
    const auth = req.headers.authorization ?? '';
    if (auth !== `Basic ${Buffer.from('opencode:secret').toString('base64')}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/api/session') return void res.end('[]');
    if (req.method === 'POST' && req.url === '/api/session') {
      return void res.end(JSON.stringify({ data: { id: 'ses_stub' } }));
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_stub/prompt') {
      const parsed = JSON.parse(body);
      if (parsed.text !== 'work') return void res.writeHead(400).end();
      return void res.end(JSON.stringify({ data: { id: 'msg_1' } }));
    }
    if (req.method === 'GET' && req.url === '/api/session/ses_stub/message?limit=5') {
      return void res.end(JSON.stringify({ data: [{ type: 'idle', outcome: 'succeeded' }] }));
    }
    if (req.method === 'DELETE' && req.url === '/api/session/ses_stub') {
      return void res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });
});
const stubListening = await listenTestSocket(stub, { port: 0, host: '127.0.0.1' });
const stubUrl = holderUrl(stubListening.ok ? stub.address().port : 1);

if (stubListening.ok) {
  check(
    ': readiness is an answered session list',
    (await waitReady(stubUrl, 'secret', { timeoutMs: 2000, stepMs: 50 })) === true &&
      (await waitReady(holderUrl(1), 'secret', { timeoutMs: 300, stepMs: 50 })) === false,
    'stub readiness',
  );

  const created = await createSession(stubUrl, 'secret', 'worker:x');
  check(
    ': session create returns the server id',
    created.status === 200 && created.data?.data?.id === 'ses_stub',
    JSON.stringify(created.data),
  );

  const sent = await sendPrompt(stubUrl, 'secret', 'ses_stub', 'work');
  check(': the first turn posts the prompt text', sent.status === 200, JSON.stringify(sent.data));

  const messages = await readMessages(stubUrl, 'secret', 'ses_stub');
  check(
    ': the message tail carries the idle outcome',
    idleOutcome(messages?.data) === 'succeeded',
    JSON.stringify(messages?.data),
  );

  const deleted = await deleteSession(stubUrl, 'secret', 'ses_stub');
  check(': session delete answers 204', deleted.status === 204, String(deleted.status));

  check(
    ': every holder call went to the measured paths with basic auth',
    [
      'GET /api/session',
      'POST /api/session',
      'POST /api/session/ses_stub/prompt',
      'GET /api/session/ses_stub/message?limit=5',
      'DELETE /api/session/ses_stub',
    ].every((line) => seen.includes(line)),
    seen.join(' · '),
  );
  stub.close();
} else {
  for (const name of [
    ': readiness is an answered session list',
    ': session create returns the server id',
    ': the first turn posts the prompt text',
    ': the message tail carries the idle outcome',
    ': session delete answers 204',
    ': every holder call went to the measured paths with basic auth',
  ])
    skip(name, stubListening.reason);
}

// --- availability -----------------------------------------------------------

const probeWith = (capture) => opencodeAvailability({ capture }).probe;

const noTool = await probeWith(async () => ({}))({ toolBin: null, timeoutMs: 1000 });
check(': no resolved binary is unknown, not unavailable', noTool.state === 'unknown', JSON.stringify(noTool));

const missing = await probeWith(async () => ({}))({ toolBin: { ok: false, bin: null }, timeoutMs: 1000 });
check(
  ': an unresolvable binary is unavailable',
  missing.state === 'unavailable' && missing.reason === 'binary_missing',
  JSON.stringify(missing),
);

const timeout = await probeWith(async () => ({
  launched: true,
  timedOut: true,
  status: null,
  signal: 'SIGKILL',
  stdout: '',
}))({ toolBin: { ok: true, bin: 'opencode' }, timeoutMs: 50 });
check(
  ': a hanging version call is a timeout, and the harness is not blamed',
  timeout.state === 'unknown' && timeout.reason === 'probe_timeout',
  JSON.stringify(timeout),
);

const versionCapture =
  (stdout) =>
  async (_bin, argv = []) => {
    const key = argv.join(' ');
    if (key === 'models') {
      return { launched: true, timedOut: false, status: 0, signal: null, stdout: 'opencode-go/minimax-m3\n' };
    }
    if (key.startsWith('stats ')) {
      return { launched: true, timedOut: false, status: 0, signal: null, stdout: '{"models":[]}\n' };
    }
    return { launched: true, timedOut: false, status: 0, signal: null, stdout };
  };
const old = await probeWith(versionCapture('opencode v1.9.0\n'))({
  toolBin: { ok: true, bin: 'opencode' },
  timeoutMs: 1000,
});
check(
  ': an old OpenCode label retains successful binary response telemetry',
  old.state === 'available' && old.version === '1.9.0' && old.reason === null,
  JSON.stringify(old),
);
for (const label of ['future-build', 'opencode v99.1.0', '']) {
  const value = await probeWith(versionCapture(label))({ toolBin: { ok: true, bin: 'opencode' }, timeoutMs: 1000 });
  check(
    `OpenCode successful label ${JSON.stringify(label)} does not refuse availability`,
    value.state === 'available' && value.reason === null && /auth is checked by the lift/.test(value.message),
    JSON.stringify(value),
  );
}
const failedVersion = await probeWith(async () => ({ status: 1, stderr: 'fixture command failure' }))({
  toolBin: { ok: true, bin: 'opencode' },
  timeoutMs: 1000,
});
check(
  'OpenCode actual version command failure remains probe_failed',
  failedVersion.state === 'unknown' && failedVersion.reason === 'probe_failed',
);

const good = await probeWith(versionCapture('opencode v2.0.20\n'))({
  toolBin: { ok: true, bin: 'opencode' },
  timeoutMs: 1000,
});
check(
  ': a responding binary is available with its version on the verdict',
  good.state === 'available' && good.version === '2.0.20',
  JSON.stringify(good),
);

// --- documentation ----------------------------------------------------------

const driversDoc = readFileSync(path.join(here, '..', 'docs', 'reference', '05-drivers.md'), 'utf8');
check(
  ': the drivers reference names OpenCode version telemetry and actual capability boundary',
  driversDoc.includes('`OPENCODE` — opencode harness driver') &&
    driversDoc.includes('Version labels are telemetry; actual command, auth and holder failures still refuse.') &&
    driversDoc.includes('Proven OpenCode 2.0.20 reads MCP servers from `mcp.servers`') &&
    driversDoc.includes('A flat `mcp` map is the old V1 shape') &&
    driversDoc.includes('has undefined compatibility') &&
    driversDoc.includes('passes that absolute path to `--version` and to the holder') &&
    driversDoc.includes('The owned serve image is the canonical target file') &&
    driversDoc.includes('`protocol` must be one of the strings `legacy`, `auto`') &&
    driversDoc.includes('`true` is neither') &&
    driversDoc.includes('A flat V1 local `command` is an array of strings, so `[42]` is not that command.') &&
    driversDoc.includes('`2.0.20-rc.1` is not proven `2.0.20`') &&
    driversDoc.includes('A string `disabled` value is not the boolean') &&
    driversDoc.includes('`oauth.callbackPort` of `0` is not a port') &&
    driversDoc.includes('`1.001` becomes `1001`') &&
    driversDoc.includes('`callbackPort` is not that field'),
  '05-drivers.md lacks the OPENCODE section',
);
check(
  ': source-identical verification of published OpenCode 2.0.20 is not run',
  driversDoc.includes('under a private XDG') &&
    driversDoc.includes('Source-identical verification against Git commit `84c9be93` is not run') &&
    driversDoc.includes('carries no `gitHead`'),
  '05-drivers.md lacks the source-identical boundary',
);
check(
  ': the drivers reference states the measured wake boundary — no hook channel in serve holders',
  driversDoc.includes('never under `serve`') && driversDoc.includes('no hook channel at all'),
  '05-drivers.md lacks the serve-holder hook boundary',
);
check(
  ': the drivers reference claims clean teamlead delivery with its proof',
  driversDoc.includes('opencode-teamlead-proof.json') && driversDoc.includes('by the clean bus route'),
  '05-drivers.md lacks the clean-delivery claim',
);

// --- wake path --------------------------------------------------------------

check(
  ': classified MCP writes become both opencode permission spellings',
  JSON.stringify(mcpDenyTools([{ server: 'promptobus', tool: 'promptobus_send' }])) ===
    JSON.stringify(['promptobus_promptobus_send', 'mcp__promptobus__promptobus_send']) &&
    mcpDenyTools([{ server: '', tool: '' }]).length === 0 &&
    mcpDenyTools(null).length === 0,
  JSON.stringify(mcpDenyTools([{ server: 'promptobus', tool: 'promptobus_send' }])),
);

check(
  ': the notification names the task, the address and the mailbox fetch',
  renderNotification({ task: 't1', address: 'worker:w', unread: 2, messages: [] }).includes('t1') &&
    renderNotification({ task: 't1', address: 'worker:w', unread: 2, messages: [] }).includes('promptobus_mailbox'),
  'notification body',
);

import { writeFileSync } from 'node:fs';
const WAKE_HOME = path.join(SB, 'wake');
const WAKE_TASK = 't-wake-1';
const store = await import(path.join(here, '..', 'lib', 'store.js'));
store.createTask(WAKE_HOME, { id: WAKE_TASK, title: 'wake probe' });
store.upsertParticipant(
  WAKE_HOME,
  WAKE_TASK,
  store.participantRecord('worker:wake', { harness: 'opencode', sessionId: 'ses_stub' }),
);

const wakeRecord = path.join(SB, 'wake-session.json');
writeFileSync(
  wakeRecord,
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    sessionId: 'ses_stub',
    holderPid: process.pid,
  }),
);
const wakeEnv = { [SESSION_RECORD_VAR]: wakeRecord };

const woken = registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, 'ses_stub');
check(
  ': a matching session hands over the record path as the contact point',
  !!woken && woken.session === 'ses_stub',
  JSON.stringify(woken),
);

const storedWake = JSON.stringify(store.readWake(WAKE_HOME, WAKE_TASK, 'worker:wake'));
check(
  ': a foreign session hands over nothing',
  registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, 'ses_other') === null &&
    JSON.stringify(store.readWake(WAKE_HOME, WAKE_TASK, 'worker:wake')) === storedWake,
  'foreign handoff',
);
check(
  ': with no session argument the record names the session, as the bus server hands over',
  registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', wakeEnv, null)?.session === 'ses_stub' &&
    registerWake(WAKE_HOME, WAKE_TASK, 'worker:wake', {}, 'ses_stub') === null,
  'sessionless handoff',
);
writeFileSync(
  path.join(SB, 'empty-session.json'),
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    holderPid: process.pid,
  }),
);
check(
  ': with no session anywhere there is nothing to hand over',
  registerWake(
    WAKE_HOME,
    WAKE_TASK,
    'worker:wake',
    { [SESSION_RECORD_VAR]: path.join(SB, 'empty-session.json') },
    null,
  ) === null,
  'empty handoff',
);

// --- holder record identity ---------------------------------------------------

const { mcpIdentityCandidates } = await import(path.join(here, '..', 'lib', 'drivers.js'));
const homedRecord = path.join(SB, 'homed-session.json');
writeFileSync(
  homedRecord,
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    sessionId: 'ses_stub',
    holderPid: process.pid,
    home: WAKE_HOME,
    task: WAKE_TASK,
    address: 'worker:wake',
  }),
);
const homedScope = { home: WAKE_HOME, task: WAKE_TASK, address: 'worker:wake' };
const homed = mcpIdentityCandidates({ [SESSION_RECORD_VAR]: homedRecord }, homedScope);
check(
  ': a record carrying home/task/address proves the caller session',
  homed.length === 1 && homed[0].id === 'ses_stub',
  JSON.stringify(homed),
);
const unhomed = mcpIdentityCandidates(wakeEnv, homedScope);
check(': a record without them proves nothing — sends would be refused', unhomed.length === 0, JSON.stringify(unhomed));

const staged = holderRecord({
  home: 'h',
  task: 't',
  address: 'worker:x',
  password: 'pw',
  pid: 123,
  log: 'l',
  cwd: 'c',
});
check(
  ': the staged holder record carries the identity the MCP check reads',
  staged.home === 'h' &&
    staged.task === 't' &&
    staged.address === 'worker:x' &&
    staged.sessionId === null &&
    staged.holderPid === 123,
  JSON.stringify({ home: staged.home, task: staged.task, address: staged.address }),
);

const smoke = checkWake(wakeEnv);
check(
  ': the channel smoke answers on the record, spending no turn',
  smoke.ok === true && smoke.endpoint === wakeRecord,
  JSON.stringify(smoke),
);
check(': the smoke refuses outside a participant session', checkWake({}).ok === false, JSON.stringify(checkWake({})));

const idleRecord = path.join(SB, 'idle-session.json');
writeFileSync(
  idleRecord,
  JSON.stringify({
    url: stubUrl,
    password: 'secret',
    sessionId: 'ses_idle',
    holderPid: process.pid,
  }),
);
const idleStub = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/api/session/ses_idle/message?limit=3') {
      return void res.end(JSON.stringify({ data: idleMessages }));
    }
    if (req.method === 'GET' && req.url === '/api/session/ses_idle') {
      return void res.end(JSON.stringify({ data: { id: 'ses_idle', model: selectedModel } }));
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_idle/prompt') {
      idlePrompts.push(body);
      return void res.end(JSON.stringify({ data: { id: 'msg_2' } }));
    }
    res.writeHead(404).end();
  });
});
let idleMessages = [{ type: 'idle', outcome: 'succeeded' }];
const expectedModel = { providerID: 'fixture-provider', id: 'review-model', variant: 'xhigh' };
let selectedModel = expectedModel;
const idlePrompts = [];
const idleListening = await listenTestSocket(idleStub, { port: 0, host: '127.0.0.1' });
if (idleListening.ok) {
  const idleUrl = holderUrl(idleStub.address().port);
  writeFileSync(
    idleRecord,
    JSON.stringify({
      url: idleUrl,
      password: 'secret',
      sessionId: 'ses_idle',
      holderPid: process.pid,
    }),
  );

  const wokenIdle = await activate(
    { ref: 'worker:wake', endpoint: idleRecord },
    { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
  );
  check(
    ': an idle session takes the follow-up turn',
    wokenIdle.ok === true && idlePrompts.length === 1 && idlePrompts[0].includes(WAKE_TASK),
    `${JSON.stringify(wokenIdle)} · prompts ${idlePrompts.length}`,
  );

  const wokenShape = await activate(
    { ref: 'worker:wake', endpoint: { socket: idleRecord, token: null } },
    { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
  );
  check(
    ': the warden-shaped target wakes through its socket',
    wokenShape.ok === true && idlePrompts.length === 2,
    `${JSON.stringify(wokenShape)} · prompts ${idlePrompts.length}`,
  );

  idleMessages = [{ type: 'assistant' }];
  const wokenBusy = await activate(
    { ref: 'worker:wake', endpoint: idleRecord },
    { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
  );
  check(
    ': a running turn refuses honestly instead of queueing blind',
    wokenBusy.ok === false && /running/.test(wokenBusy.error ?? ''),
    JSON.stringify(wokenBusy),
  );

  idleMessages = [{ type: 'idle', outcome: 'succeeded' }];
  writeFileSync(
    idleRecord,
    JSON.stringify({
      url: idleUrl,
      password: 'secret',
      sessionId: 'ses_idle',
      holderPid: process.pid,
      modelSelection: expectedModel,
    }),
  );
  const requestWake = () =>
    activate(
      { ref: 'worker:wake', endpoint: idleRecord },
      { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
    );
  const selectedWake = await requestWake();
  check(
    ': a wake with the bound variant sends the follow-up',
    selectedWake.ok && idlePrompts.length === 3,
    JSON.stringify(selectedWake),
  );
  selectedModel = { ...expectedModel, variant: 'high' };
  const changedWake = await requestWake();
  check(
    ': a wake refuses variant drift without sending a follow-up',
    !changedWake.ok && idlePrompts.length === 3,
    JSON.stringify(changedWake),
  );

  idleStub.close();
} else {
  for (const name of [
    ': an idle session takes the follow-up turn',
    ': the warden-shaped target wakes through its socket',
    ': a running turn refuses honestly instead of queueing blind',
    ': a wake with the bound variant sends the follow-up',
    ': a wake refuses variant drift without sending a follow-up',
  ])
    skip(name, idleListening.reason);
}

const wokenNowhere = await activate(
  { ref: 'worker:wake', endpoint: path.join(SB, 'missing.json') },
  { task: WAKE_TASK, address: 'worker:wake', unread: 1, messages: [] },
);
check(': a contact point with no record refuses', wokenNowhere.ok === false, JSON.stringify(wokenNowhere));

// --- live proof fixture -------------------------------------------------------

const proof = JSON.parse(readFileSync(path.join(here, 'fixtures', 'opencode-refonly-stop.json'), 'utf8'));
check(
  ': the ref-only stop proof emptied workers dir and registry after a live turn',
  proof.before.workers.length === 2 &&
    proof.before.registry.length === 1 &&
    proof.before.inspect?.state === 'alive' &&
    proof.before.inspect?.busy === false &&
    proof.stop?.ok === true &&
    proof.stop?.stopped === true &&
    proof.after.workers.length === 0 &&
    proof.after.registry.length === 0,
  JSON.stringify({ before: proof.before.workers, after: proof.after.workers }),
);

// --- teamlead transcript fixture ----------------------------------------------

const transcript = JSON.parse(readFileSync(path.join(here, 'fixtures', 'opencode-teamlead-proof.json'), 'utf8'));
check(
  ': the teamlead proof carries clean status+result delivery, not the fallback route',
  transcript.delivery === 'clean' &&
    transcript.messages.some((m) => m.type === 'status' && m.body.includes('TEAM-UP')) &&
    transcript.messages.some((m) => m.type === 'result' && m.body.includes('TEAM-DONE')) &&
    transcript.messages.every((m) => m.type !== 'question') &&
    typeof transcript.wake?.session === 'string',
  JSON.stringify(transcript.messages.map((m) => m.type)),
);

// --- consumer surface ---------------------------------------------------------

const readme = readFileSync(path.join(here, '..', 'README.md'), 'utf8');
check(
  ': the README names the opencode reviewer deny map',
  readme.includes('An opencode reviewer denies file and shell writes through the holder permission map'),
  'README reviewer paragraph',
);

// --- release currency ----------------------------------------------------------

const cliRef = readFileSync(path.join(here, '..', 'docs', 'reference', '03-cli.md'), 'utf8');
check(
  ': the repeat-spawn sentence counts all four stop drivers',
  cliRef.includes('for any harness whose driver declares `stop` — all four do —'),
  '03-cli stop-drivers sentence',
);
