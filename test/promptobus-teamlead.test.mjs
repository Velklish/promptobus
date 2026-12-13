import './home.mjs';
import './routing-fixture.mjs';
import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureSplit, quiet } from './console.mjs';
import { makeSandbox, ownedServiceFixture, stubCommand, writeHostConfig } from './sandbox.mjs';
import * as store from '../lib/store.js';
import { hostOf } from '../lib/host.js';
import { planTeamlead, recoverTeamleadRebind, spawnTeamlead } from '../lib/spawn.js';
import { participantSession, status } from '../lib/status.js';
import { snapshotOf } from '../lib/drivers.js';
import { GateError, liveWatched, blockedParticipants } from '../dist/index.js';
import { launchHarnesses } from '../lib/strict-launch.js';
import { SESSION_RECORD_VAR } from '../lib/driver-opencode.js';
import { send } from '../lib/send.js';
import { wardenRound } from '../lib/warden.js';
import { taskHash, telemetryRecords } from '../lib/model-routing/telemetry.js';
const cli = fileURLToPath(new URL('../bin/promptobus.js', import.meta.url));
const task = 'root-t20260927-010000';

const address = 'teamlead:group-one';
const cursorModel = { model: 'grok-4.7-medium' };
const cursorRefusal = /ADR-024.*without writing the shared install root/;
let service;
before(() => {
  service = ownedServiceFixture();
});
after(() => service.restore());

function project(t) {
  const scratch = makeSandbox('promptobus-test-teamlead-');
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const root = path.join(scratch, 'install');
  const brief = path.join(scratch, 'group.md');
  const marker = path.join(scratch, 'started');
  const bin = path.join(scratch, 'bin');
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  const git = (...args) => {
    const ran = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    if (ran.status !== 0) throw new Error(ran.stderr);
    return ran.stdout.trim();
  };
  const prior = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'root-session';

  t.after(() => {
    process.env.PATH = originalPath;
    if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = prior;
    rmSync(scratch, { recursive: true, force: true });
  });
  writeHostConfig(root, { tools: ['claude', 'cursor', 'codex', 'opencode'] });
  writeFileSync(path.join(root, 'AGENTS.md'), 'Root rules.\n');
  writeFileSync(path.join(root, '.gitignore'), '.promptobus/\n');
  writeFileSync(brief, '# Group One\n\nOwn the repositories in this brief.\n');

  const host = hostOf(root);
  const home = host.promptobusHome();
  store.bus(home, { cli: host.version });
  store.createTask(home, { id: task, title: 'Root', owner: 'root-session' });
  const opts = { task, brief, slug: 'group-one' };
  const claudeOpts = { ...opts, harness: 'claude' };

  function spawnCli({ brief, slug }, ...extra) {
    return spawnSync(
      process.execPath,
      [cli, 'spawn', '--teamlead', '--task', task, '--brief', brief, '--slug', slug, ...extra],
      { cwd: root, encoding: 'utf8' },
    );
  }
  return { scratch, root, marker, bin, host, home, git, opts, claudeOpts, spawnCli };
}

test('teamlead planning selects a permitted driver without starting a session', async (t) => {
  const { host, home, opts, claudeOpts, marker, root, spawnCli } = project(t);
  const planned = await planTeamlead(host, claudeOpts);
  await t.test('Claude Stop uses the bus entry and startup uses the child orchestrator grant', async () => {
    const splitRuntimeHost = Object.create(host);
    splitRuntimeHost.guardArgv = (args) => ['/installed/layout-entry.mjs', 'bus', ...args];
    const splitRuntimePlan = await planTeamlead(splitRuntimeHost, claudeOpts);

    const stop = splitRuntimePlan.launch.settings.hooks.Stop[0].hooks[0].command;
    assert.ok(stop.includes('"' + host.busArgv([])[0] + '"'), stop);
    assert.doesNotMatch(stop, /installed\/layout-entry\.mjs/);
    const start = planned.launch.claudeStartHook.command;
    assert.ok(start.includes('--role orchestrator --task ' + planned.childTask), start);
    assert.doesNotMatch(start, /--role teamlead:group-one/);
    assert.partialDeepStrictEqual(planned.launch.mcpConfig.mcpServers.promptobus.env, {
      PROMPTOBUS_TASK: planned.childTask,
      PROMPTOBUS_ROOT_TASK: task,
      PROMPTOBUS_ROLE: 'orchestrator',
    });
  });
  await t.test('Claude preview names the child, root, teamlead and install directory', async () => {
    const dry = await captureSplit(() => spawnTeamlead(host, { ...claudeOpts, dryRun: true }));
    const dryChild = dry.out.match(/child task: ([a-z0-9-]+)/)?.[1];

    assert.ok(dryChild, dry.out);
    for (const expected of [task, address, root]) assert.ok(dry.out.includes(expected), dry.out);
    assert.equal(existsSync(marker), false);
    assert.equal(store.taskExists(home, dryChild), false);
  });
  await t.test('first status lists rules, both root addresses share a mailbox and sibling assignments escalate', () => {
    const firstStatusInstruction =
      'In your first status to the root orchestrator, list every rule file you read by path.';

    assert.ok(planned.rules.length > 0);
    for (const expected of [
      firstStatusInstruction,
      ...planned.rules.map((file) => '- ' + file),
      `## Whom you may write\n\n- root:${task} (all seven types) in task ${planned.childTask} ` +
        `or orchestrator (all seven types) in task ${task}\n\nThe bus refuses`,

      `Your one mailbox also holds the mail sent to ${address} in root task ${task}`,
      'A send to:"root:' + task + '" reaches the root orchestrator as ' + address,
      'The bus refuses task, result and review to a sibling.',
      'Raise a change of logic, a change of requirements',
      'Bring a contract between groups to the root.',
    ])
      assert.ok(planned.prompt.includes(expected), 'missing ' + expected + ' in ' + planned.prompt);
  });
  await t.test('Cursor-only model and explicit CLI choice fail before journal or install writes', async () => {
    const parent = store.taskFile(home, task);
    const before = readFileSync(parent);
    await assert.rejects(planTeamlead(host, { ...opts, ...cursorModel }), (error) => {
      assert.match(error.message, /constraint-mismatch|teamlead lift/);
      assert.doesNotMatch(error.message, /PB-\d/);
      return true;
    });
    assert.equal(existsSync(marker), false);
    const refused = spawnCli(opts, '--harness', 'cursor');
    assert.ok(refused.status > 0, refused.stderr);
    assert.match(refused.stderr, cursorRefusal);
    assert.doesNotMatch(refused.stderr, /PB-\d/);
    assert.equal(existsSync(marker), false);
    assert.equal(store.taskExists(home, planned.childTask), false);
    assert.deepEqual(readFileSync(parent), before);
    assert.equal(existsSync(path.join(root, '.cursor')), false);
  });
  await t.test('Codex-only model selects Codex and both sandbox previews leave the child absent', async () => {
    const model = 'gpt-5.6-sol';
    const inferred = await planTeamlead(host, { ...opts, model });
    assert.equal(inferred.driver.id, 'codex');
    assert.equal(inferred.model, model);
    assert.equal(existsSync(marker), false);
    const options = { ...opts, harness: 'codex' };
    const plan = await planTeamlead(host, options);
    assert.equal(plan.driver.id, 'codex');
    for (const [permissionMode, sandbox] of [
      [undefined, 'workspace-write'],
      ['full-access', 'danger-full-access'],
    ]) {
      const { out } = await captureSplit(() => spawnTeamlead(host, { ...options, permissionMode, dryRun: true }));
      for (const expected of [
        'harness: Codex',
        'features.hooks=false',
        'Codex sandbox: ' + sandbox,
        'promptobus-root · stdio',
        'codex --dangerously-bypass-hook-trust app-server --stdio',
      ])
        assert.ok(out.includes(expected), `missing ${expected} in ${out}`);
      assert.equal(existsSync(marker), false);
      assert.equal(store.taskExists(home, plan.childTask), false);
    }
    assert.ok(plan.prompt.includes(`Your second entry is bound to ${address} in task ${task};`), plan.prompt);
    assert.match(plan.prompt, /returns the same mailbox\./);
    assert.ok(
      plan.prompt.includes(`Your one mailbox also holds the mail sent to ${address} in root task ${task}`),
      plan.prompt,
    );
  });
  await t.test('reliability preference considers Codex and excludes Cursor', async () => {
    const routed = await planTeamlead(host, { ...opts, harness: 'codex', prefer: 'reliability', dryRun: true });
    assert.ok(['claude', 'codex'].includes(routed.driver.id), routed.driver.id);
    assert.ok(routed.decision.candidates.some((c) => c.harness === 'codex'));
    assert.notEqual(routed.decision.chosen.harness, 'cursor');
  });
  for (const [harness, model] of [
    ['claude', 'claude-next-9'],
    ['codex', 'gpt-next-9'],
  ]) {
    await t.test(harness + ' keeps the discovered model as typed', async () => {
      const { value, err } = await captureSplit(() =>
        planTeamlead(host, { ...opts, harness, model, prefer: 'reliability', dryRun: true }),
      );
      assert.equal(value.driver.id, harness);
      assert.equal(value.model, model);
      assert.equal(value.decision.chosen.model, model);
      assert.doesNotMatch(err, /catalog/);
    });
  }
  await t.test('admitted harnesses match help and an unknown driver lists the choices', async () => {
    const allowed = launchHarnesses('teamlead');
    const admitted = [];
    for (const harness of host.declaredTools()) {
      const plan = planTeamlead(host, { ...opts, harness });
      if (allowed.includes(harness)) admitted.push((await plan).driver.id);
      else await assert.rejects(plan, GateError);
    }
    assert.deepEqual(admitted.sort(), [...allowed].sort());
    await assert.rejects(planTeamlead(host, { ...opts, harness: 'other' }), (error) => {
      assert.match(error.message, /«other» is unknown/);
      for (const id of allowed) assert.ok(error.message.includes(id), error.message);
      return true;
    });
  });
  await t.test('OpenCode passes the same session record to the holder and bus', async () => {
    const { launch } = await planTeamlead(host, { ...opts, harness: 'opencode' });
    const file = launch.env[SESSION_RECORD_VAR];
    assert.match(file, /\.session\.json$/);
    assert.equal(launch.mcpConfig.mcp.servers.promptobus.environment[SESSION_RECORD_VAR], file);
  });
});

function claudeRegistry({ bin, marker }) {
  return (sessions) =>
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
  const nativeId = ${JSON.stringify(sessions.at(-1).sessionId)};
  const { publishOwnedClaudeFixtureStart } = await import(${JSON.stringify(new URL('./harness.mjs', import.meta.url).href)});
  await publishOwnedClaudeFixtureStart({ nativeId: nativeId, argv: args, pid: ${process.pid} });
}
process.stdout.write('backgrounded · ${sessions.at(-1).id}\\n');
`,
    );
}
const row = (id, sessionId, name, pid) => ({ id, sessionId, name, state: 'working', pid });
const sid1 = '11111111-1111-1111-1111-111111111111';
const sid2 = '22222222-2222-2222-2222-222222222222';
const sid3 = '33333333-3333-3333-3333-333333333333';
const sid4 = '44444444-4444-4444-4444-444444444444';
const sid5 = '55555555-5555-5555-5555-555555555555';
const sid6 = '66666666-6666-6666-6666-666666666666';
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

function transcript(scratch, home, child, lead, session, id, input) {
  const file = path.join(scratch, id + '.jsonl');
  writeFileSync(file, JSON.stringify(leadUsage(session, id, input)) + '\n');
  store.markTranscript(home, task, lead, file, session);
  store.markTranscript(home, child, 'orchestrator', file, session);
}

test('Claude teamlead registration binds both journals and survives interrupted relifts', async (t) => {
  const fixture = project(t);
  const { scratch, root, marker, bin, host, home, git, opts, claudeOpts, spawnCli } = fixture;
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'root');
  const installStub = claudeRegistry(fixture);
  const tool = { ok: true, bin: path.join(bin, 'claude'), version: '2.1.295' };
  const planned = await planTeamlead(host, claudeOpts);
  const first = row('aabbccdd', sid1, planned.name, 4242);
  installStub([first]);
  const lift = (options) => quiet(() => spawnTeamlead(host, { ...options, tool }));
  const participant = (id, role) => store.participantOf(store.readTask(home, id), role);
  const launches = () => readFileSync(marker, 'utf8').length;
  const launched = await lift(claudeOpts);
  const child = store.readTask(home, launched.childTask);
  const lead = participant(task, address);

  async function deliver(session, childId, to, body, from) {
    const target = to === 'orchestrator' ? task : childId;
    const env = {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: session,
      PROMPTOBUS_ROLE: 'orchestrator',
      PROMPTOBUS_TASK: childId,
      PROMPTOBUS_HOME: home,
    };
    const message = { task: target, to, type: target === task ? 'status' : 'task', body };
    assert.equal(await quiet(() => send(host, message, { env, cwd: root })), 0);
    const mail = store.glanceInbox(home, target, to);
    assert.ok(
      mail.some((m) => m.sender === from && m.body === body),
      JSON.stringify({ from, body, mail }),
    );
  }
  const childOwnerLine = () =>
    captureSplit(() => status(host, { task: child.id, sessions: [] }))
      .out.split('\n')
      .find((line) => line.trimStart().startsWith('orchestrator ·')) ?? '';
  const upward = (session, body) => deliver(session, child.id, 'orchestrator', body, lead.id);
  await t.test('first lift binds the child before root mail and refuses a duplicate live address', async () => {
    const rootRecord = store.rootRecordOf(child);
    assert.equal(store.addressOf(rootRecord), 'root:' + task);
    assert.equal(rootRecord.metadata.rootTask, task);
    assert.equal(child.parent, task);
    assert.equal(store.participantOf(child, 'orchestrator').metadata.owner, sid1);
    assert.equal(lead.metadata.sessionId, sid1);
    assert.equal(lead.metadata.childTask, child.id);
    await assert.rejects(planTeamlead(host, opts), /teamlead:group-one.*already running/);
    const { out } = captureSplit(() => status(host, { task, sessions: [] }));
    for (const expected of [address, 'child task ' + child.id, '  ' + child.id + ' ·'])
      assert.ok(out.includes(expected), `missing ${expected} in ${out}`);
    store.upsertParticipant(home, child.id, store.participantRecord('worker:one', { sessionId: 'worker-session' }));

    await upward(sid1, 'ready');
    await deliver(sid1, child.id, 'worker:one', 'go', 'orchestrator');
  });
  const siblingBrief = path.join(scratch, 'sibling.md');
  writeFileSync(siblingBrief, '# Group One\n');
  const siblingOpts = { harness: 'claude', task, brief: siblingBrief, slug: 'group-two' };
  const sibling = await planTeamlead(host, siblingOpts);

  assert.notEqual(sibling.name, planned.name);
  assert.ok(sibling.prompt.includes(address), sibling.prompt);
  const sidCollision = '99999999-9999-9999-9999-999999999999';

  installStub([first, row('deadbeef', sidCollision, sibling.name, 4245), row('bbccddee', sid2, sibling.name, 4243)]);
  const siblingLift = await lift(siblingOpts);
  const siblingId = siblingLift.childTask;
  const siblingAddress = 'teamlead:group-two';
  await t.test('same heading and older same-name registry row cannot steal either mailbox', async () => {
    const siblingLead = participant(task, siblingAddress);
    assert.equal(participant(siblingId, 'orchestrator').metadata.owner, sid2);
    assert.equal(siblingLead.metadata.sessionId, sid2);
    assert.equal(participant(task, address).metadata.sessionId, sid1);
    store.upsertParticipant(
      home,
      siblingId,
      store.participantRecord('worker:two', { sessionId: 'worker-two-session' }),
    );
    await upward(sid1, 'first');
    await deliver(sid2, siblingId, 'orchestrator', 'second', siblingLead.id);
    await deliver(sid2, siblingId, 'worker:two', 'go', 'orchestrator');
    assert.equal(git('status', '--porcelain'), '');
  });

  const reliftBrief = path.join(scratch, 'relift.md');
  await t.test('relift hands over only after rebind and counts each session once on both roles', async (t) => {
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
    const predecessorLine = childOwnerLine();

    assert.ok(predecessorLine.includes('owner ' + sid1 + ' is dead since ' + predecessorTriedAt), predecessorLine);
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

    const replies = createInterface({ input: leadMcp.stdout })[Symbol.asyncIterator]();
    const closed = new Promise((resolve) => leadMcp.once('close', resolve));
    t.after(async () => {
      leadMcp.stdin.end();
      leadMcp.kill();
      await closed;
    });
    async function leadCall(id, method, params) {
      leadMcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const { done, value } = await replies.next();
        assert.equal(done, false, 'MCP closed before ' + method);
        const reply = JSON.parse(value);
        if (reply.id === id) {
          assert.equal(reply.error, undefined);
          return;
        }
      }
    }
    await leadCall(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });

    assert.equal(store.readWake(home, child.id, 'orchestrator').session, sid1);

    writeFileSync(reliftBrief, '# Renewed Group One\n');
    const reliftOpts = { ...opts, brief: reliftBrief };
    const reliftPlan = await planTeamlead(host, { ...reliftOpts, sessions: [] });

    transcript(scratch, home, child.id, address, sid1, 'first', 7);
    installStub([row('ccddeeaa', sid3, reliftPlan.name, 4244)]);
    const relift = await lift({ ...reliftOpts, sessions: [] });
    assert.equal(relift.childTask, child.id);
    assert.notEqual(reliftPlan.name, planned.name);
    const rootLead = participant(task, address);
    const owner = participant(child.id, 'orchestrator');
    assert.equal(rootLead.metadata.sessionId, sid3);
    assert.equal(owner.metadata.owner, sid3);
    const reliftSessions = snapshotOf([rootLead, owner]);
    const beforeKnock = childOwnerLine();
    assert.ok(beforeKnock.includes('owner ' + sid3), beforeKnock);
    assert.match(beforeKnock, /alarm: (?:awaiting the handover|self-wake — starting up)/);
    assert.doesNotMatch(beforeKnock, /is dead since|ENOENT/);
    transcript(scratch, home, child.id, address, sid3, 'second', 5);
    for (const [id, role, p] of [
      [task, address, rootLead],
      [child.id, 'orchestrator', owner],
    ]) {
      assert.equal(p.sessionRef, reliftPlan.name, role);
      assert.equal(p.metadata.name, reliftPlan.name, role);
      assert.equal(p.metadata.session, 'ccddeeaa', role);
      assert.equal(participantSession(p, reliftSessions), 'alive', role);
      assert.equal(store.readWake(home, id, role), null, role);
      assert.deepEqual(
        p.metadata.tokenLogHistory.map((item) => item.sessionId),
        [sid1],
        role,
      );
      const records = telemetryRecords(host, home, store.readTask(home, id));
      const usage = records.find(
        (item) => item.step === p.role && item.generation === 0 && item.participant === taskHash(p.id),
      );
      assert.deepEqual(usage?.tokens, { input: 12, cacheRead: 8, cacheWrite: 6, output: 4, reason: null }, role);
    }
    assert.ok(liveWatched(home, child.id, reliftSessions).includes('orchestrator'));
    // Read past the spawn grace, where a point held by another session is reported as a deaf channel.
    const pastGrace = store.readTask(home, task).participants.map((p) => ({
      ...p,
      metadata: { ...p.metadata, started: new Date(Date.now() - 120000).toISOString() },
    }));
    const rootStalls = blockedParticipants(home, task, pastGrace, reliftSessions) ?? [];

    assert.deepEqual(
      rootStalls.filter((stall) => stall.address === address),
      [],
    );
    await leadCall(2, 'tools/call', { name: 'promptobus_task', arguments: {} });

    assert.partialDeepStrictEqual(store.readWake(home, child.id, 'orchestrator'), { session: sid3, socket: leadSock });
  });
  await t.test('only child warden delivers root mail and attributes a refusal to the current session', async () => {
    const rootMail = await quiet(() =>
      send(
        host,
        { task, to: 'teamlead:group-one', type: 'question', body: 'after the relift' },
        { env: process.env, cwd: root },
      ),
    );

    assert.equal(rootMail, 0);
    async function knocks(id) {
      const observed = [];
      await wardenRound(home, id, {
        knock: async (endpoint) => {
          observed.push(endpoint);
          return { ok: true };
        },
      });
      return observed;
    }
    assert.deepEqual(
      (await knocks(child.id)).map((e) => e.session),
      [sid3],
    );
    assert.deepEqual(
      (await knocks(task)).filter((e) => e.address === address),
      [],
    );
    store.writeWake(home, child.id, 'orchestrator', { socket: reliftBrief, session: sid3 });
    await wardenRound(home, child.id, { knock: async () => ({ ok: false, error: 'current child refusal' }) });

    const current = childOwnerLine();
    assert.ok(current.includes('owner ' + sid3), current);
    assert.ok(current.includes('alarm: self-wake (reason: current child refusal)'), current);
  });

  const intentFile = path.join(path.dirname(store.taskFile(home, task)), 'rebinds', 'group-one.json');
  const readPending = () =>
    [store.taskFile(home, task), store.taskFile(home, child.id), intentFile].map((file) => readFileSync(file, 'utf8'));
  await t.test(
    'fault after child journal leaves durable intent until a real retry repairs both addresses',
    async () => {
      installStub([row('ddeeffaa', sid4, planned.name, 4246)]);
      await assert.rejects(
        lift({
          ...opts,
          sessions: [],
          fault(step) {
            if (step === 'teamlead-rebind-after-child') throw new Error('injected between journals');
          },
        }),
        /injected between journals/,
      );
      assert.ok(existsSync(intentFile));
      assert.equal(participant(child.id, 'orchestrator').metadata.owner, sid4);
      assert.equal(participant(task, address).metadata.sessionId, sid3);
      const pending = readPending();
      const count = launches();
      const dry = await captureSplit(() => spawnTeamlead(host, { ...opts, sessions: [], dryRun: true }));
      assert.match(dry.out, /dry-run: nothing written/);
      assert.deepEqual(readPending(), pending);
      for (const [choice, reason] of [
        [{ harness: 'cursor' }, /ADR-024/],
        [{ harness: 'codex' }, /relift cannot change its harness/],
        [cursorModel, /relift cannot change its model/],
      ]) {
        await assert.rejects(planTeamlead(host, { ...opts, ...choice }), reason);
        assert.deepEqual(readPending(), pending);
        assert.equal(launches(), count);
      }
      const retry = spawnCli(opts);
      assert.notEqual(retry.status, 0);
      assert.match(retry.stderr, /already running/);
      assert.equal(existsSync(intentFile), false);
      assert.equal(launches(), count);
      assert.equal(participant(task, address).metadata.sessionId, sid4);
      assert.equal(participant(child.id, 'orchestrator').metadata.owner, sid4);
      await upward(sid4, 'recovered');
    },
  );
  await t.test('recovery rechecks intent under lock and only the newest owner can publish', async () => {
    const intentFor = (id, oldSession, sessionId) => {
      const rootParticipant = store.participantRecord('teamlead:group-one', {
        ...participant(task, address).metadata,
        owner: undefined,
        sessionId,
      });
      const childParticipant = store.participantRecord('orchestrator', {
        ...participant(child.id, 'orchestrator').metadata,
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

    const priorChild = store.readTask(home, child.id);
    store.writeJsonAtomic(intentFile, intentFor('conflicting-contact', sid4, sid5));
    store.upsertParticipant(home, child.id, store.participantRecord('root:' + task, { rootTask: 'other' }));
    const conflict = readPending();
    assert.throws(() => recoverTeamleadRebind(home, task, address), /conflicting root contact/);
    assert.deepEqual(readPending(), conflict);
    store.writeJsonAtomic(store.taskFile(home, child.id), {
      ...priorChild,
      participants: priorChild.participants.filter((p) => p.role !== 'root'),
    });
    store.writeJsonAtomic(intentFile, intentFor('foreign-intent', sid1, sid5));
    const before = readPending();
    assert.throws(() => recoverTeamleadRebind(home, task, address), /no longer matches the root and child journals/);
    assert.deepEqual(readPending(), before);
    store.writeJsonAtomic(intentFile, intentFor('old-intent', sid4, sid5));
    const staleRecovery = recoverTeamleadRebind(home, task, 'teamlead:group-one', (step) => {
      if (step !== 'teamlead-rebind-before-lock') return;
      recoverTeamleadRebind(home, task, 'teamlead:group-one');
      store.withTaskLock(home, task, () => store.writeJsonAtomic(intentFile, intentFor('new-intent', sid5, sid6)));
    });
    assert.equal(staleRecovery, false, 'stale recovery must leave the newer intent pending');
    assert.ok(existsSync(intentFile), 'newer rebind intent disappeared');
    const newerIntent = JSON.parse(readFileSync(intentFile, 'utf8'));
    assert.equal(newerIntent.id, 'new-intent');
    assert.equal(newerIntent.sessionId, sid6);
    assert.equal(participant(task, address).metadata.sessionId, sid5);
    assert.equal(participant(child.id, 'orchestrator').metadata.owner, sid5);
    assert.equal(participant(child.id, 'root:' + task).metadata.rootTask, task);
    assert.equal(recoverTeamleadRebind(home, task, address), true);
    assert.equal(existsSync(intentFile), false);
    assert.equal(participant(task, address).metadata.sessionId, sid6);
    assert.equal(participant(child.id, 'orchestrator').metadata.owner, sid6);
    await upward(sid6, 'newest');
  });
  await t.test('fault after first link preserves ownership and retry cannot launch twice', async () => {
    const freshBrief = path.join(scratch, 'fresh.md');
    writeFileSync(freshBrief, '# Group Three\n');
    const freshOpts = { harness: 'claude', task, brief: freshBrief, slug: 'group-three' };
    const freshPlan = await planTeamlead(host, freshOpts);
    const sid7 = '77777777-7777-7777-7777-777777777777';

    installStub([row('eeffaabb', sid7, freshPlan.name, 4247)]);
    const before = launches();
    await assert.rejects(
      lift({
        ...freshOpts,
        fault(step) {
          if (step === 'teamlead-first-after-link') throw new Error('injected after first link');
        },
      }),
      /injected after first link/,
    );
    const fresh = participant(task, 'teamlead:group-three');
    // The preview and the actual launch can generate their timestamps in different seconds.
    const freshChild = fresh.metadata.childTask;
    assert.match(freshChild, /^group-three-t\d{8}-\d{6}$/);
    assert.equal(participant(freshChild, 'root:' + task).metadata.rootTask, task);
    assert.equal(fresh.metadata.sessionId, sid7);
    assert.equal(fresh.sessionRef, freshPlan.name);
    assert.equal(fresh.metadata.name, freshPlan.name);
    const owner = participant(freshChild, 'orchestrator');
    assert.equal(owner.metadata.owner, sid7);
    assert.equal(owner.metadata.sessionId, sid7);
    assert.equal(launches(), before + 1);
    const retry = spawnCli(freshOpts);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /already running/);
    assert.equal(launches(), before + 1);
    assert.equal(participant(task, 'teamlead:group-three').metadata.sessionId, sid7);
    assert.equal(participant(task, 'teamlead:group-three').metadata.childTask, freshChild);
    assert.equal(participant(freshChild, 'orchestrator').metadata.owner, sid7);
    await deliver(sid7, freshChild, 'orchestrator', 'first-link', fresh.id);
  });
  await t.test('missing predecessor log keeps all token totals unknown on both roles', async () => {
    const missingPlan = await planTeamlead(host, { ...siblingOpts, sessions: [] });
    const missingSid = '88888888-8888-8888-8888-888888888888';

    installStub([row('ffaabbcc', missingSid, missingPlan.name, 4248)]);
    await lift({ ...siblingOpts, sessions: [] });
    transcript(scratch, home, siblingId, siblingAddress, missingSid, 'after-missing', 9);
    for (const [id, role] of [
      [task, siblingAddress],
      [siblingId, 'orchestrator'],
    ]) {
      const p = participant(id, role);
      const previous = p.metadata.tokenLogHistory[0];
      assert.equal(previous.sessionId, sid2, role);
      assert.equal(previous.path, null, role);
      const records = telemetryRecords(host, home, store.readTask(home, id));
      const usage = records.find((item) => item.participant === taskHash(p.id) && item.step === p.role);
      assert.partialDeepStrictEqual(
        usage?.tokens,
        { input: null, cacheRead: null, cacheWrite: null, output: null, reason: 'session_log_unavailable' },
        role,
      );
    }
  });
});
