import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './check.mjs';
import { captureSplit, quiet } from './console.mjs';
import { ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
import * as store from '../lib/store.js';
import { hostOf } from '../lib/host.js';
import { planTeamlead, recoverTeamleadRebind, spawnTeamlead } from '../lib/spawn.js';
import { participantSession, status } from '../lib/status.js';
import { snapshotOf } from '../lib/drivers.js';
import { GateError, liveWatched } from '../dist/index.js';
import { launchHarnesses } from '../lib/strict-launch.js';
import { SESSION_RECORD_VAR } from '../lib/driver-opencode.js';
import { send } from '../lib/send.js';
import { wardenRound } from '../lib/warden.js';
import { blockedParticipants } from '../dist/index.js';
import { taskHash, telemetryRecords } from '../lib/model-routing/telemetry.js';

ownedServiceFixture();
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
const scratch = mkdtempSync(path.join(os.tmpdir(), 'promptobus-test-teamlead-'));
const root = path.join(scratch, 'install');
const brief = path.join(scratch, 'group.md');
const marker = path.join(scratch, 'started');
const bin = path.join(scratch, 'bin');
const cli = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const originalPath = process.env.PATH;
process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
const git = (...args) => {
  const ran = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (ran.status !== 0) throw new Error(ran.stderr);
  return ran.stdout.trim();
};
const prior = process.env.CLAUDE_CODE_SESSION_ID;
process.env.CLAUDE_CODE_SESSION_ID = 'root-session';
writeHostConfig(root, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
writeFileSync(path.join(root, 'AGENTS.md'), 'Root rules.\n');
writeFileSync(path.join(root, '.gitignore'), '.promptobus/\n');
writeFileSync(brief, '# Group One\n\nOwn the repositories in this brief.\n');
git('init', '-q');
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'root');
const host = hostOf(root);
const home = host.promptobusHome();
store.bus(home, { cli: host.version });
const task = 'root-t20260927-010000';
store.createTask(home, { id: task, title: 'Root', owner: 'root-session' });
const opts = { task, brief, slug: 'group-one' };
const claudeOpts = { ...opts, harness: 'claude' };
const planned = await planTeamlead(host, claudeOpts);
const splitRuntimeHost = Object.create(host);
splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
const splitRuntimePlan = await planTeamlead(splitRuntimeHost, claudeOpts);
check(
  'teamlead owned hooks use busArgv when the project guard has a distinct installed entry',
  splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes(`"${host.busArgv([])[0]}"`) &&
    !splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command.includes('/installed/layout-entry.mjs'),
  JSON.stringify(splitRuntimePlan.launch.settings.hooks),
);
const claudeStartCommand = planned.launch.claudeStartHook.command;
check(
  'Claude teamlead startup guard uses the child task and orchestrator address of its grant',
  claudeStartCommand.includes(`--role orchestrator --task ${planned.childTask}`) &&
    !claudeStartCommand.includes('--role teamlead:group-one'),
  claudeStartCommand,
);
const dry = await captureSplit(() => spawnTeamlead(host, { ...claudeOpts, dryRun: true }));
const dryChild = dry.out.match(/child task: ([a-z0-9-]+)/)?.[1];
check(
  'teamlead dry-run names the child, root, address and install cwd without starting',
  dryChild &&
    dry.out.includes(task) &&
    dry.out.includes('teamlead:group-one') &&
    dry.out.includes(root) &&
    !existsSync(marker) &&
    !store.taskExists(home, dryChild),
  dry.out,
);
const firstStatusInstruction = 'In your first status to the root orchestrator, list every rule file you read by path.';
check(
  'teamlead prompt instructs first status to list rule files read',
  planned.prompt.includes(firstStatusInstruction) &&
    planned.rules.length > 0 &&
    planned.rules.every((file) => planned.prompt.includes(`- ${file}`)),
  planned.prompt,
);
check(
  'teamlead prompt lists whom it may write, the root orchestrator by both its addresses as one entry',
  planned.prompt.includes(
    `## Whom you may write\n\n- root:${task} (all seven types) in task ${planned.childTask} ` +
      `or orchestrator (all seven types) in task ${task}\n\nThe bus refuses`,
  ),
  planned.prompt,
);
check(
  'teamlead prompt says its one mailbox holds root and sibling mail, and names the child-side root address for replies',
  planned.prompt.includes(`Your one mailbox also holds the mail sent to teamlead:group-one in root task ${task}`) &&
    planned.prompt.includes(`A send to:"root:${task}" reaches the root orchestrator as teamlead:group-one`),
  planned.prompt,
);
check(
  'teamlead lift keeps sibling assignments vertical',
  planned.prompt.includes('The bus refuses task, result and review to a sibling.') &&
    planned.prompt.includes('Raise a change of logic, a change of requirements') &&
    planned.prompt.includes('Bring a contract between groups to the root.'),
  planned.prompt,
);
check(
  'teamlead dry-run MCP entry defaults to child and names reporting root',
  planned.launch.mcpConfig.mcpServers.promptobus.env.PROMPTOBUS_TASK === planned.childTask &&
    planned.launch.mcpConfig.mcpServers.promptobus.env.PROMPTOBUS_ROOT_TASK === task &&
    planned.launch.mcpConfig.mcpServers.promptobus.env.PROMPTOBUS_ROLE === 'orchestrator',
  JSON.stringify(planned.launch.mcpConfig.mcpServers.promptobus.env),
);
const cursorModel = { model: 'grok-4.7-medium' };
const cursorRefusal = /ADR-024.*without writing the shared install root/;
const refusalOf = (choice) =>
  planTeamlead(host, { ...opts, ...choice }).then(
    () => '',
    (error) => error.message,
  );
const modelRefusal = await refusalOf(cursorModel);
check(
  'teamlead refuses a Cursor-only model before start',
  cursorRefusal.test(modelRefusal) && !/PB-\d/.test(modelRefusal) && !existsSync(marker),
  modelRefusal,
);
const codexModelPlan = await planTeamlead(host, { ...opts, model: 'gpt-5.6-sol' });
check(
  'teamlead admits a Codex-only model without a harness flag',
  codexModelPlan.driver.id === 'codex' && codexModelPlan.model === 'gpt-5.6-sol' && !existsSync(marker),
  codexModelPlan.driver.id,
);
const codexPlan = await planTeamlead(host, { ...opts, harness: 'codex' });
const codexDry = await captureSplit(() => spawnTeamlead(host, { ...opts, harness: 'codex', dryRun: true }));
const codexFull = await captureSplit(() =>
  spawnTeamlead(host, {
    ...opts,
    harness: 'codex',
    permissionMode: 'full-access',
    dryRun: true,
  }),
);
check(
  'Codex teamlead dry-run names its driver, hook override and root MCP entry',
  codexPlan.driver.id === 'codex' &&
    codexDry.out.includes('harness: Codex') &&
    codexDry.out.includes('features.hooks=false') &&
    codexDry.out.includes('Codex sandbox: workspace-write') &&
    codexDry.out.includes('promptobus-root · stdio') &&
    codexDry.out.includes('codex --dangerously-bypass-hook-trust app-server --stdio') &&
    !existsSync(marker) &&
    !store.taskExists(home, codexPlan.childTask),
  codexDry.out,
);
check(
  'Codex teamlead prompt says both its MCP entries read the one mailbox',
  codexPlan.prompt.includes(`Your second entry is bound to teamlead:group-one in task ${task};`) &&
    codexPlan.prompt.includes('returns the same mailbox.') &&
    codexPlan.prompt.includes(`Your one mailbox also holds the mail sent to teamlead:group-one in root task ${task}`),
  codexPlan.prompt,
);
check(
  'Codex teamlead full access dry-run names its sandbox',
  codexFull.out.includes('Codex sandbox: danger-full-access') &&
    !existsSync(marker) &&
    !store.taskExists(home, codexPlan.childTask),
  codexFull.out,
);
const routed = await planTeamlead(host, { ...opts, strategy: 'quality', dryRun: true });
check(
  'teamlead strategy considers Claude Code and Codex but cannot choose Cursor',
  ['claude', 'codex'].includes(routed.driver.id) &&
    routed.decision?.candidates.some((candidate) => candidate.harness === 'codex') &&
    routed.decision?.chosen?.harness !== 'cursor',
  JSON.stringify(routed.decision?.chosen),
);

const unratedTeamlead = await captureSplit(() =>
  planTeamlead(host, {
    ...claudeOpts,
    strategy: 'quality',
    model: 'claude-next-9',
    dryRun: true,
  }),
);
check(
  'teamlead strategy lifts an unrated --model as typed on Claude Code, without a decision',
  unratedTeamlead.value.driver.id === 'claude' &&
    unratedTeamlead.value.model === 'claude-next-9' &&
    !unratedTeamlead.value.decision &&
    /no tuple of the merged catalog rates it/.test(unratedTeamlead.err),
  unratedTeamlead.err,
);
const unratedCodexTeamlead = await captureSplit(() =>
  planTeamlead(host, {
    ...opts,
    strategy: 'quality',
    harness: 'codex',
    model: 'gpt-next-9',
    dryRun: true,
  }),
);
check(
  'teamlead strategy lifts an unrated --model on the named --harness',
  unratedCodexTeamlead.value.driver.id === 'codex' &&
    unratedCodexTeamlead.value.model === 'gpt-next-9' &&
    !unratedCodexTeamlead.value.decision,
  unratedCodexTeamlead.err,
);

const teamleads = launchHarnesses('teamlead');
const admitted = [];
const refusals = [];
for (const harness of host.declaredTools()) {
  try {
    await planTeamlead(host, { ...opts, harness });
    admitted.push(harness);
  } catch (error) {
    refusals.push({ harness, gate: error instanceof GateError, message: error.message });
  }
}
check(
  'planTeamlead admits exactly the harnesses the help names, and refuses the rest as a gate',
  JSON.stringify(admitted.sort()) === JSON.stringify([...teamleads].sort()) &&
    refusals.every((refusal) => refusal.gate),
  JSON.stringify({ admitted, refusals }),
);

const otherRefusal = await refusalOf({ harness: 'other' });
check(
  'a harness outside the list is refused with the list named',
  otherRefusal.includes('«other» is unknown') && teamleads.every((id) => otherRefusal.includes(id)),
  otherRefusal,
);

const opencodeLead = await planTeamlead(host, { ...opts, harness: 'opencode' });
check(
  'opencode teamlead binds the session record pointer into holder env and bus entry',
  typeof opencodeLead.launch.env[SESSION_RECORD_VAR] === 'string' &&
    opencodeLead.launch.env[SESSION_RECORD_VAR].endsWith('.session.json') &&
    opencodeLead.launch.mcpConfig.mcp?.servers?.promptobus?.environment?.[SESSION_RECORD_VAR] ===
      opencodeLead.launch.env[SESSION_RECORD_VAR],
  JSON.stringify(opencodeLead.launch.env[SESSION_RECORD_VAR]),
);

const parentBefore = readFileSync(store.taskFile(home, task));
const refused = spawnSync(
  process.execPath,
  [cli, 'spawn', '--teamlead', '--task', task, '--brief', brief, '--slug', opts.slug, '--harness', 'cursor'],
  { cwd: root, encoding: 'utf8' },
);
check(
  'teamlead --harness cursor exits non-zero before start with its return condition',
  refused.status > 0 &&
    cursorRefusal.test(refused.stderr) &&
    !/PB-\d/.test(refused.stderr) &&
    !existsSync(marker) &&
    !store.taskExists(home, planned.childTask),
  `exit ${refused.status}, signal ${refused.signal}: ${refused.error ?? refused.stderr}`,
);
check(
  'Cursor refusal leaves the parent journal unchanged',
  parentBefore.equals(readFileSync(store.taskFile(home, task))),
);
check('Cursor refusal creates no shared .cursor directory', !existsSync(path.join(root, '.cursor')));

const installStub = (sessions, launchId = sessions.at(-1)?.id) =>
  stubCommand(
    bin,
    'claude',
    `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.295\\n'); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write(${JSON.stringify(JSON.stringify(sessions))}); process.exit(0); }
if (args[0] === '--bg') {
  appendFileSync(${JSON.stringify(marker)}, 'x');
  const nativeId = ${JSON.stringify(sessions)}.find(row => row.id === ${JSON.stringify(launchId)})?.sessionId;
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
}
process.stdout.write('backgrounded · ${launchId}\\n');
`,
  );
const sid1 = '11111111-1111-1111-1111-111111111111';
const sid2 = '22222222-2222-2222-2222-222222222222';
const tool = () => ({ ok: true, bin: path.join(bin, 'claude'), version: '2.1.295' });
installStub([{ id: 'aabbccdd', sessionId: sid1, name: planned.name, state: 'working', pid: 4242 }]);
const launched = await quiet(() => spawnTeamlead(host, { ...claudeOpts, tool: tool() }));
const child = store.readTask(home, launched.childTask);
const rootTask = store.readTask(home, task);
const lead = store.participantOf(rootTask, 'teamlead:group-one');
check(
  'teamlead lift writes the child-side root record before the first root mail',
  store.addressOf(store.rootRecordOf(child)) === `root:${task}` && store.rootRecordOf(child).metadata.rootTask === task,
  JSON.stringify(child.participants),
);
check(
  'teamlead lift links child and binds both addresses to one session',
  child.parent === task &&
    child.participants[0].metadata.owner === sid1 &&
    lead.metadata.sessionId === sid1 &&
    lead.metadata.childTask === child.id,
  JSON.stringify({ child: child.id, lead: lead.metadata }),
);
const liveRefusal = await refusalOf({});
check(
  'a live teamlead address refuses a second lift',
  liveRefusal.includes('already running') && liveRefusal.includes('teamlead:group-one'),
  liveRefusal,
);
const printed = captureSplit(() => status(host, { task, sessions: [] }));
check(
  'status prints teamlead under root and child beneath it',
  printed.out.includes('teamlead:group-one') &&
    printed.out.includes(`child task ${child.id}`) &&
    printed.out.includes(`  ${child.id} ·`),
  printed.out,
);
store.upsertParticipant(home, child.id, store.participantRecord('worker:one', { sessionId: 'worker-session' }));
const teamleadEnv = {
  ...process.env,
  CLAUDE_CODE_SESSION_ID: sid1,
  PROMPTOBUS_ROLE: 'orchestrator',
  PROMPTOBUS_TASK: child.id,
  PROMPTOBUS_HOME: home,
};
const rootSent = await quiet(() =>
  send(host, { task, to: 'orchestrator', type: 'status', body: 'ready' }, { env: teamleadEnv, cwd: root }),
);
const childSent = await quiet(() =>
  send(host, { task: child.id, to: 'worker:one', type: 'task', body: 'go' }, { env: teamleadEnv, cwd: root }),
);
check(
  'teamlead status reaches root and child worker task is from orchestrator',
  rootSent === 0 &&
    childSent === 0 &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === lead.id) &&
    store.glanceInbox(home, child.id, 'worker:one').some((m) => m.sender === 'orchestrator'),
  JSON.stringify({ rootSent, childSent }),
);

const siblingBrief = path.join(scratch, 'sibling.md');
writeFileSync(siblingBrief, '# Group One\n');
const siblingOpts = { harness: 'claude', task, brief: siblingBrief, slug: 'group-two' };
const sibling = await planTeamlead(host, siblingOpts);
check(
  'equal teamlead headings still produce distinct session names',
  sibling.name !== planned.name,
  JSON.stringify([planned.name, sibling.name]),
);
const sidCollision = '99999999-9999-9999-9999-999999999999';
installStub([
  { id: 'aabbccdd', sessionId: sid1, name: planned.name, state: 'working', pid: 4242 },
  { id: 'deadbeef', sessionId: sidCollision, name: sibling.name, state: 'working', pid: 4245 },
  { id: 'bbccddee', sessionId: sid2, name: sibling.name, state: 'working', pid: 4243 },
]);
const siblingLift = await quiet(() => spawnTeamlead(host, { ...siblingOpts, tool: tool() }));
const siblingChild = store.readTask(home, siblingLift.childTask);
const siblingLead = store.participantOf(store.readTask(home, task), 'teamlead:group-two');
check(
  'second teamlead binds the session launched despite an older same-name registry row',
  siblingChild.participants[0].metadata.owner === sid2 &&
    siblingLead.metadata.sessionId === sid2 &&
    lead.metadata.sessionId === sid1,
  JSON.stringify({ sibling: siblingLead.metadata, first: lead.metadata }),
);
store.upsertParticipant(
  home,
  siblingChild.id,
  store.participantRecord('worker:two', { sessionId: 'worker-two-session' }),
);
const siblingEnv = {
  ...process.env,
  CLAUDE_CODE_SESSION_ID: sid2,
  PROMPTOBUS_ROLE: 'orchestrator',
  PROMPTOBUS_TASK: siblingChild.id,
  PROMPTOBUS_HOME: home,
};
const firstAgain = await quiet(() =>
  send(host, { task, to: 'orchestrator', type: 'status', body: 'first' }, { env: teamleadEnv, cwd: root }),
);
const secondUp = await quiet(() =>
  send(host, { task, to: 'orchestrator', type: 'status', body: 'second' }, { env: siblingEnv, cwd: root }),
);
const secondDown = await quiet(() =>
  send(host, { task: siblingChild.id, to: 'worker:two', type: 'task', body: 'go' }, { env: siblingEnv, cwd: root }),
);
check(
  'both live teamlead sessions send through their own root and child addresses',
  firstAgain === 0 &&
    secondUp === 0 &&
    secondDown === 0 &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === lead.id && m.body === 'first') &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === siblingLead.id && m.body === 'second') &&
    store.glanceInbox(home, siblingChild.id, 'worker:two').some((m) => m.sender === 'orchestrator'),
  JSON.stringify({ firstAgain, secondUp, secondDown }),
);
check(
  'two teamlead lifts leave install root git status clean',
  git('status', '--porcelain') === '',
  git('status', '--porcelain'),
);
check(
  'second teamlead prompt lists its sibling address',
  sibling.prompt.includes('teamlead:group-one'),
  sibling.prompt,
);

const sid3 = '33333333-3333-3333-3333-333333333333';
// The dead session's points, and the new session's bus entry shaking hands before the rebind lands.
const predecessorWake = store.writeWake(home, child.id, 'orchestrator', {
  socket: path.join(scratch, 'dead-child.sock'),
  session: sid1,
});
const predecessorTriedAt = new Date(Date.parse(predecessorWake.at) + 1).toISOString();
store.writeHealth(home, child.id, {
  ...store.readHealth(home, child.id),
  orchestrator: {
    channel: 'self-wake',
    selfWake: 'refused',
    knockError: 'ENOENT',
    triedAt: predecessorTriedAt,
  },
});
const childOwnerLine = () =>
  captureSplit(() => status(host, { task: child.id, sessions: [] }))
    .out.split('\n')
    .find((line) => line.trimStart().startsWith('orchestrator ·')) ?? '';
const predecessorLine = childOwnerLine();
check(
  'the child status attributes the failed knock to the predecessor before rebind',
  predecessorLine.includes(`owner ${sid1} is dead since ${predecessorTriedAt}`),
  predecessorLine,
);
store.writeWake(home, task, 'teamlead:group-one', { socket: path.join(scratch, 'dead-root.sock'), session: sid1 });
const leadSock = path.join(scratch, 'lead-3.sock');
const leadMcp = spawn(process.execPath, [cli, 'mcp'], {
  cwd: root,
  stdio: ['pipe', 'pipe', 'ignore'],
  env: {
    ...process.env,
    CLAUDE_CODE_SESSION_ID: sid3,
    CLAUDE_CODE_MESSAGING_SOCKET: leadSock,
    PROMPTOBUS_ROLE: 'orchestrator',
    PROMPTOBUS_TASK: child.id,
    PROMPTOBUS_ROOT_TASK: task,
    PROMPTOBUS_HOME: home,
  },
});
const leadReplies = new Map();
let leadBuf = '';
leadMcp.stdout.setEncoding('utf8');
leadMcp.stdout.on('data', (chunk) => {
  leadBuf += chunk;
  for (let nl = leadBuf.indexOf('\n'); nl >= 0; nl = leadBuf.indexOf('\n')) {
    const msg = JSON.parse(leadBuf.slice(0, nl));
    leadBuf = leadBuf.slice(nl + 1);
    leadReplies.get(msg.id)?.(msg);
  }
});
const leadCall = (id, method, params) =>
  new Promise((resolve) => {
    leadReplies.set(id, resolve);
    leadMcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
await leadCall(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
check(
  "a relifted teamlead's handshake before the rebind hands over nothing: the child owner is still the dead session",
  store.readWake(home, child.id, 'orchestrator')?.session === sid1,
  JSON.stringify(store.readWake(home, child.id, 'orchestrator')),
);
const reliftBrief = path.join(scratch, 'relift.md');
writeFileSync(reliftBrief, '# Renewed Group One\n');
const reliftOpts = { ...opts, brief: reliftBrief };
const reliftPlan = await planTeamlead(host, { ...reliftOpts, sessions: [] });
const leadFirstLog = path.join(scratch, 'lead-first.jsonl');
const leadUsage = (sessionId, id, input) => ({
  type: 'assistant',
  sessionId,
  timestamp: new Date().toISOString(),
  message: {
    id,
    role: 'assistant',
    usage: {
      input_tokens: input,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 3,
      output_tokens: 2,
    },
  },
});
writeFileSync(leadFirstLog, `${JSON.stringify(leadUsage(sid1, 'first', 7))}\n`);
for (const [taskId, address] of [
  [task, 'teamlead:group-one'],
  [child.id, 'orchestrator'],
]) {
  store.markTranscript(home, taskId, address, leadFirstLog, sid1);
}
installStub([{ id: 'ccddeeaa', sessionId: sid3, name: reliftPlan.name, state: 'working', pid: 4244 }]);
const relift = await quiet(() => spawnTeamlead(host, { ...reliftOpts, sessions: [], tool: tool() }));
const reliftLead = store.participantOf(store.readTask(home, task), 'teamlead:group-one');
const reliftOwner = store.participantOf(store.readTask(home, child.id), 'orchestrator');
const reliftSessions = snapshotOf([reliftLead, reliftOwner]);
const beforeKnock = childOwnerLine();
check(
  'before its first knock the accepted child owner has a fresh alarm, not the predecessor death verdict',
  reliftOwner.metadata.owner === sid3 &&
    beforeKnock.includes(`owner ${sid3}`) &&
    /alarm: (?:awaiting the handover|self-wake — starting up)/.test(beforeKnock) &&
    !/is dead since|ENOENT/.test(beforeKnock),
  JSON.stringify({ sid1, sid3, predecessorLine, beforeKnock }),
);
const leadSecondLog = path.join(scratch, 'lead-second.jsonl');
writeFileSync(leadSecondLog, `${JSON.stringify(leadUsage(sid3, 'second', 5))}\n`);
for (const [taskId, address] of [
  [task, 'teamlead:group-one'],
  [child.id, 'orchestrator'],
]) {
  store.markTranscript(home, taskId, address, leadSecondLog, sid3);
}
const leadExpected = { input: 12, cacheRead: 8, cacheWrite: 6, output: 4, reason: null };
for (const [taskId, address, participant] of [
  [task, 'teamlead:group-one', reliftLead],
  [child.id, 'orchestrator', reliftOwner],
]) {
  const row = telemetryRecords(host, home, store.readTask(home, taskId)).find(
    (item) => item.step === participant.role && item.generation === 0,
  );
  check(
    `teamlead relift preserves both distinct sessions once for ${address}`,
    participant.metadata.tokenLogHistory?.length === 1 &&
      participant.metadata.tokenLogHistory[0].sessionId === sid1 &&
      JSON.stringify(row?.tokens) === JSON.stringify(leadExpected),
    JSON.stringify({ participant, row }),
  );
}
check(
  'dead teamlead relifts into the same child task with both addresses on the new live session',
  relift.childTask === child.id &&
    reliftPlan.name !== planned.name &&
    reliftLead.metadata.sessionId === sid3 &&
    reliftOwner.metadata.owner === sid3 &&
    reliftLead.sessionRef === reliftPlan.name &&
    reliftOwner.sessionRef === reliftPlan.name &&
    reliftLead.metadata.name === reliftPlan.name &&
    reliftOwner.metadata.name === reliftPlan.name &&
    reliftLead.metadata.session === 'ccddeeaa' &&
    reliftOwner.metadata.session === 'ccddeeaa' &&
    participantSession(reliftLead, reliftSessions) === 'alive' &&
    participantSession(reliftOwner, reliftSessions) === 'alive' &&
    liveWatched(home, child.id, reliftSessions).includes('orchestrator'),
  JSON.stringify({ lead: reliftLead.metadata, owner: reliftOwner.metadata, reliftSessions }),
);
check(
  "the relift drops the dead session's child point and its root teamlead point",
  store.readWake(home, child.id, 'orchestrator') === null && store.readWake(home, task, 'teamlead:group-one') === null,
  JSON.stringify([store.readWake(home, child.id, 'orchestrator'), store.readWake(home, task, 'teamlead:group-one')]),
);
// Read past the spawn grace, where a point held by another session is reported as a deaf channel.
const pastGrace = store.readTask(home, task).participants.map((p) => ({
  ...p,
  metadata: { ...p.metadata, started: new Date(Date.now() - 120000).toISOString() },
}));
const rootStalls = blockedParticipants(home, task, pastGrace, reliftSessions) ?? [];
check(
  'the root warden flags no deaf channel on the relifted teamlead record',
  !rootStalls.some((stall) => stall.address === 'teamlead:group-one'),
  JSON.stringify(rootStalls),
);
await leadCall(2, 'tools/call', { name: 'promptobus_task', arguments: {} });
check(
  "the teamlead's first bus call after the rebind hands over its child point",
  store.readWake(home, child.id, 'orchestrator')?.session === sid3 &&
    store.readWake(home, child.id, 'orchestrator')?.socket === leadSock,
  JSON.stringify(store.readWake(home, child.id, 'orchestrator')),
);
leadMcp.stdin.end();
leadMcp.kill();
const rootMail = await quiet(() =>
  send(
    host,
    { task, to: 'teamlead:group-one', type: 'question', body: 'after the relift' },
    { env: process.env, cwd: root },
  ),
);
const childKnocks = [];
await wardenRound(home, child.id, {
  knock: async (endpoint) => {
    childKnocks.push(endpoint);
    return { ok: true };
  },
});
const rootKnocks = [];
await wardenRound(home, task, {
  knock: async (endpoint) => {
    rootKnocks.push(endpoint);
    return { ok: true };
  },
});
check(
  'the child warden knocks the relifted teamlead once for root mail, and the root warden knocks nobody for it',
  rootMail === 0 &&
    childKnocks.length === 1 &&
    childKnocks[0].session === sid3 &&
    !rootKnocks.some((endpoint) => endpoint.address === 'teamlead:group-one'),
  JSON.stringify({ rootMail, childKnocks, rootKnocks }),
);
store.writeWake(home, child.id, 'orchestrator', { socket: reliftBrief, session: sid3 });
await wardenRound(home, child.id, { knock: async () => ({ ok: false, error: 'current child refusal' }) });
const currentRefusal = childOwnerLine();
check(
  'a failed knock on the accepted child generation still reports its own self-wake reason',
  currentRefusal.includes(`owner ${sid3}`) &&
    currentRefusal.includes('alarm: self-wake (reason: current child refusal)'),
  currentRefusal,
);
const sid4 = '44444444-4444-4444-4444-444444444444';
installStub([{ id: 'ddeeffaa', sessionId: sid4, name: planned.name, state: 'working', pid: 4246 }]);
let faultMessage = '';
try {
  await quiet(() =>
    spawnTeamlead(host, {
      ...opts,
      sessions: [],
      tool: tool(),
      fault: (step) => {
        if (step === 'teamlead-rebind-after-child') throw new Error('injected between journals');
      },
    }),
  );
} catch (error) {
  faultMessage = error.message;
}
const intentFile = path.join(path.dirname(store.taskFile(home, task)), 'rebinds', 'group-one.json');
check(
  'fault between child and root journal writes leaves a durable rebind intent',
  faultMessage.includes('injected between journals') &&
    existsSync(intentFile) &&
    store.participantOf(store.readTask(home, child.id), 'orchestrator').metadata.owner === sid4 &&
    store.participantOf(store.readTask(home, task), 'teamlead:group-one').metadata.sessionId === sid3,
  faultMessage,
);
const readPending = () =>
  [store.taskFile(home, task), store.taskFile(home, child.id), intentFile].map((file) => readFileSync(file, 'utf8'));
const pendingSnapshot = readPending();
const pendingLaunches = readFileSync(marker, 'utf8').length;
const pendingDry = await captureSplit(() => spawnTeamlead(host, { ...opts, sessions: [], dryRun: true }));
const pendingCursor = await refusalOf({ harness: 'cursor' });
const pendingCodex = await refusalOf({ harness: 'codex' });
const pendingModel = await refusalOf(cursorModel);
check(
  'pending rebind dry-run and unsupported choices leave journals and intent untouched',
  pendingDry.out.includes('dry-run: nothing written') &&
    pendingCursor.includes('ADR-024') &&
    pendingCodex.includes('relift cannot change its harness') &&
    pendingModel.includes('ADR-024') &&
    readPending().every((text, i) => text === pendingSnapshot[i]) &&
    readFileSync(marker, 'utf8').length === pendingLaunches,
  JSON.stringify({ pendingCursor, pendingCodex, pendingModel, dry: pendingDry.out.slice(-180) }),
);
const launchesBeforeRetry = readFileSync(marker, 'utf8').length;
const retry = spawnSync(
  process.execPath,
  [cli, 'spawn', '--teamlead', '--task', task, '--brief', brief, '--slug', 'group-one'],
  { cwd: root, encoding: 'utf8', env: process.env },
);
const retryMessage = retry.stderr;
const recoveredLead = store.participantOf(store.readTask(home, task), 'teamlead:group-one');
const recoveredOwner = store.participantOf(store.readTask(home, child.id), 'orchestrator');
const recoveredEnv = { ...teamleadEnv, CLAUDE_CODE_SESSION_ID: sid4 };
let recoveredUp;
try {
  recoveredUp = await quiet(() =>
    send(host, { task, to: 'orchestrator', type: 'status', body: 'recovered' }, { env: recoveredEnv, cwd: root }),
  );
} catch (error) {
  recoveredUp = error.message;
}
check(
  'retry recovers both addresses and an upward send after interrupted relift',
  retry.status !== 0 &&
    retryMessage.includes('already running') &&
    !existsSync(intentFile) &&
    readFileSync(marker, 'utf8').length === launchesBeforeRetry &&
    recoveredLead.metadata.sessionId === sid4 &&
    recoveredOwner.metadata.owner === sid4 &&
    recoveredUp === 0 &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === recoveredLead.id && m.body === 'recovered'),
  JSON.stringify({
    retryMessage,
    recoveredUp,
    recoveredLead: recoveredLead.metadata,
    recoveredOwner: recoveredOwner.metadata,
  }),
);

const sid5 = '55555555-5555-5555-5555-555555555555';
const sid6 = '66666666-6666-6666-6666-666666666666';
const intentFor = (id, oldSession, sessionId) => {
  const rootParticipant = store.participantRecord('teamlead:group-one', {
    ...store.participantOf(store.readTask(home, task), 'teamlead:group-one').metadata,
    owner: undefined,
    sessionId,
  });
  const childParticipant = store.participantRecord('orchestrator', {
    ...store.participantOf(store.readTask(home, child.id), 'orchestrator').metadata,
    owner: sessionId,
    sessionId,
  });
  return {
    id,
    rootTask: task,
    childTask: child.id,
    address: 'teamlead:group-one',
    oldRootSession: oldSession,
    oldChildSession: oldSession,
    sessionId,
    rootParticipant,
    childParticipant,
  };
};
store.writeJsonAtomic(intentFile, intentFor('old-intent', sid4, sid5));
const staleRecovery = recoverTeamleadRebind(home, task, 'teamlead:group-one', (step) => {
  if (step !== 'teamlead-rebind-before-lock') return;
  recoverTeamleadRebind(home, task, 'teamlead:group-one');
  store.withTaskLock(home, task, () => store.writeJsonAtomic(intentFile, intentFor('new-intent', sid5, sid6)));
});
const newerIntent = JSON.parse(readFileSync(intentFile, 'utf8'));
check(
  'stale rebind recovery leaves the newer intent and its session unchanged',
  staleRecovery === false &&
    newerIntent.id === 'new-intent' &&
    store.participantOf(store.readTask(home, task), 'teamlead:group-one').metadata.sessionId === sid5 &&
    store.participantOf(store.readTask(home, child.id), 'orchestrator').metadata.owner === sid5,
  JSON.stringify({ staleRecovery, newerIntent: newerIntent.id }),
);
const newestRecovery = recoverTeamleadRebind(home, task, 'teamlead:group-one');
const newestLead = store.participantOf(store.readTask(home, task), 'teamlead:group-one');
const newestOwner = store.participantOf(store.readTask(home, child.id), 'orchestrator');
const newestEnv = { ...teamleadEnv, CLAUDE_CODE_SESSION_ID: sid6 };
const newestUp = await quiet(() =>
  send(host, { task, to: 'orchestrator', type: 'status', body: 'newest' }, { env: newestEnv, cwd: root }),
);
check(
  'retry recovers the newer intent as one owner and permits upward send',
  newestRecovery &&
    !existsSync(intentFile) &&
    newestLead.metadata.sessionId === sid6 &&
    newestOwner.metadata.owner === sid6 &&
    newestUp === 0 &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === newestLead.id && m.body === 'newest'),
  JSON.stringify({ newestRecovery, newestLead: newestLead.metadata, newestOwner: newestOwner.metadata }),
);

const freshBrief = path.join(scratch, 'fresh.md');
writeFileSync(freshBrief, '# Group Three\n');
const freshOpts = { harness: 'claude', task, brief: freshBrief, slug: 'group-three' };
const freshPlan = await planTeamlead(host, freshOpts);
const sid7 = '77777777-7777-7777-7777-777777777777';
installStub([{ id: 'eeffaabb', sessionId: sid7, name: freshPlan.name, state: 'working', pid: 4247 }]);
const firstLaunches = readFileSync(marker, 'utf8').length;
let firstFault = '';
try {
  await quiet(() =>
    spawnTeamlead(host, {
      ...freshOpts,
      tool: tool(),
      fault: (step) => {
        if (step === 'teamlead-first-after-link') throw new Error('injected after first link');
      },
    }),
  );
} catch (error) {
  firstFault = error.message;
}
const freshLead = store.participantOf(store.readTask(home, task), 'teamlead:group-three');
const freshOwner = store.participantOf(store.readTask(home, freshPlan.childTask), 'orchestrator');
check(
  'first link persists the complete root and child participants before post-link fault',
  firstFault.includes('injected after first link') &&
    freshLead.metadata.sessionId === sid7 &&
    freshLead.sessionRef === freshPlan.name &&
    freshLead.metadata.name === freshPlan.name &&
    freshOwner.metadata.owner === sid7 &&
    freshOwner.metadata.sessionId === sid7 &&
    readFileSync(marker, 'utf8').length === firstLaunches + 1,
  JSON.stringify({ firstFault, freshLead: freshLead?.metadata, freshOwner: freshOwner?.metadata }),
);
const firstRetry = spawnSync(
  process.execPath,
  [cli, 'spawn', '--teamlead', '--task', task, '--brief', freshBrief, '--slug', 'group-three'],
  { cwd: root, encoding: 'utf8', env: process.env },
);
const freshEnv = { ...teamleadEnv, CLAUDE_CODE_SESSION_ID: sid7 };
const freshUp = await quiet(() =>
  send(host, { task, to: 'orchestrator', type: 'status', body: 'first-link' }, { env: freshEnv, cwd: root }),
);
check(
  'first-link retry refuses duplicate launch and preserves upward ownership',
  firstRetry.status !== 0 &&
    firstRetry.stderr.includes('already running') &&
    readFileSync(marker, 'utf8').length === firstLaunches + 1 &&
    store.participantOf(store.readTask(home, task), 'teamlead:group-three').metadata.sessionId === sid7 &&
    store.participantOf(store.readTask(home, freshPlan.childTask), 'orchestrator').metadata.owner === sid7 &&
    freshUp === 0 &&
    store.glanceInbox(home, task, 'orchestrator').some((m) => m.sender === freshLead.id && m.body === 'first-link'),
  JSON.stringify({ retry: firstRetry.stderr, freshUp }),
);
const missingPlan = await planTeamlead(host, { ...siblingOpts, sessions: [] });
const missingSid = '88888888-8888-8888-8888-888888888888';
installStub([{ id: 'ffaabbcc', sessionId: missingSid, name: missingPlan.name, state: 'working', pid: 4248 }]);
await quiet(() => spawnTeamlead(host, { ...siblingOpts, sessions: [], tool: tool() }));
const missingLog = path.join(scratch, 'lead-after-missing.jsonl');
writeFileSync(missingLog, `${JSON.stringify(leadUsage(missingSid, 'after-missing', 9))}\n`);
for (const [taskId, address] of [
  [task, 'teamlead:group-two'],
  [siblingChild.id, 'orchestrator'],
]) {
  store.markTranscript(home, taskId, address, missingLog, missingSid);
  const participant = store.participantOf(store.readTask(home, taskId), address);
  const row = telemetryRecords(host, home, store.readTask(home, taskId)).find(
    (item) => item.participant === taskHash(participant.id),
  );
  check(
    `teamlead relift keeps unavailable earlier identity unknown for ${address}`,
    participant.metadata.tokenLogHistory?.[0]?.sessionId === sid2 &&
      participant.metadata.tokenLogHistory[0].path === null &&
      row?.tokens?.reason === 'session_log_unavailable' &&
      ['input', 'cacheRead', 'cacheWrite', 'output'].every((key) => row?.tokens?.[key] === null),
    JSON.stringify({ participant, row }),
  );
}
if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
else process.env.CLAUDE_CODE_SESSION_ID = prior;
process.env.PATH = originalPath;
