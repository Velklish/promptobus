import { needsServiceCleanup, makeServiceTestDirectory } from './service-test-directory.mjs';
// Stub Codex harness: a `codex` binary that speaks JSON-RPC `app-server` over stdio.
// Not a `*.test.mjs` — the runner takes only those from the directory.
//
// The stand repeats the live protocol misses the driver sits on:
// a stream without a turn is not resumed, steer before turn/started refuses,
// thread/items/list answers «not supported yet», an approval request without an answer
// hangs the turn, a read-only sandbox does not write a file.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { shellQuote } from '../dist/fs/shell.js';
import { protocolThread, protocolThreadResponse, protocolTurn } from './codex-contract-witnesses.mjs';
import { deliveryBarrier } from './delivery-wait.mjs';
import { diagnoseTrace as formatTraceDiagnosis } from './harness-shared.mjs';
import { DEFAULT_MODEL } from '../lib/driver-codex.js';
import { TURN_STARTED_TIMEOUT_MS } from '../lib/codex-session.js';
import { readPrivate } from '../lib/service-state.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const approvalResponseNames = {
  applyPatchApproval: 'ApplyPatchApproval',
  'item/commandExecution/requestApproval': 'CommandExecutionRequestApproval',
  'item/fileChange/requestApproval': 'FileChangeRequestApproval',
  'item/permissions/requestApproval': 'PermissionsRequestApproval',
  'item/tool/requestUserInput': 'ToolRequestUserInput',
  execCommandApproval: 'ExecCommandApproval',
};
let validators;
function approvalValidators() {
  if (validators) return validators;
  const require = createRequire(import.meta.url);
  const Ajv = require('ajv');
  const { protocol } = require('./codex-protocol.mjs');
  const codexFixtureAjv = new Ajv({
    strict: false,
    allErrors: true,
    formats: { int64: true, uint64: true, uint32: true, uint: true, double: true },
  });
  const validateServerRequest = codexFixtureAjv.compile(protocol.get('ServerRequest.json'));
  const validateApprovalResponse = new Map(
    Object.entries(approvalResponseNames).map(([method, name]) => [
      method,
      codexFixtureAjv.compile(protocol.get(`${name}Response.json`)),
    ]),
  );

  function validateCodexFixture(label, validate, value) {
    if (validate(value)) return;
    throw new Error(`${label} does not match the Codex contract: ${codexFixtureAjv.errorsText(validate.errors)}`);
  }

  validators = { validateServerRequest, validateApprovalResponse, validateCodexFixture };
  return validators;
}

export const CODEX_HOME_VAR = 'PROMPTOBUS_E2E_CODEX';
export const LIMIT_VAR = 'CODEX_STUB_LIMIT';
export const APPROVAL_VAR = 'CODEX_STUB_ASK_APPROVAL';
export const INIT_CAPTURE_VAR = 'CODEX_STUB_INIT_CAPTURE';
export const CURRENT_TIME_VAR = 'CODEX_STUB_CURRENT_TIME';
export const ELICIT_VAR = 'CODEX_STUB_ELICIT';
export const ELICIT_HANG_VAR = 'CODEX_STUB_ELICIT_HANG';
export const ELICIT_OVERLAP_VAR = 'CODEX_STUB_ELICIT_OVERLAP';
export const ELICIT_TOOL_VAR = 'CODEX_STUB_ELICIT_TOOL';
export const ELICIT_TOOL_LATE = 'late_server';
export const FAIL_TURN_VAR = 'CODEX_STUB_FAIL_TURN';
export const ORPHAN_VAR = 'CODEX_STUB_ORPHAN';
export const THREAD_DELAY_VAR = 'CODEX_STUB_THREAD_DELAY_MS';
export const FIRST_DELAY_VAR = 'CODEX_STUB_FIRST_DELAY_MS';
export const HANG_FIRST_VAR = 'CODEX_STUB_HANG_FIRST';
export const HANG_AFTER_START_VAR = 'CODEX_STUB_HANG_AFTER_START';
export const HARNESS_VERSION = 'codex-cli 0.0.0-fixture';

// What the availability probe meets before any thread exists. One variable with a
// comma-separated set rather than six switches: these are all shapes of the same
// preamble, they combine (a run is `stderr` AND `hidden` at once), and a stand
// that grows one env var per case stops being readable at the fourth.
//
//   hang            — never answer `initialize`; the probe must end on its budget
//   hold-init       — wait for the probe timer to remove the captured request
//   unsupported     — `account/rateLimits/read` refuses the way a binary WITHOUT
//                     the method refuses (serde `unknown variant`), which is what
//                     sends the probe to the notification
//   unauthenticated — the same call refuses the way it refuses on an account
//                     nobody is logged into (measured with an empty CODEX_HOME)
//   no-notify       — no `account/rateLimits/updated` at all
//   flat            — the notification carries the limit at its own top level,
//                     naming no window, which is the shape `rateLimitReached`
//                     and `rateLimitNote` have always also accepted
//   hidden          — `model/list` also lists a model app-server hides, only
//                     when asked with `includeHidden: true`
//   credits         — the account holds spendable credits (the flag and a balance)
//   spend-control   — the account's own spend control is at its ceiling
//   no-models       — `model/list` refuses; the limit is still known
//   no-catalog      — `debug models` exits 1: the catalog cannot be read, and
//                     a paid raise is refused on an unverified model
//   stderr          — the `base_instructions` cache ERROR a healthy app-server
//                     writes on every start
//   stderr-loop     — the same line every 200 ms. For the window between a
//                     removed registry and the holder's record watch: the holder
//                     logs every stderr chunk, and what is checked is that logging
//                     does not recreate the tree that was just removed
export const PROBE_VAR = 'CODEX_STUB_PROBE';

const probesOf = (env = process.env) =>
  new Set(
    String(env[PROBE_VAR] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

// Verbatim from codex-cli 0.146.0 on a run that then answered everything correctly.
const STDERR_NOISE =
  'ERROR codex_models_manager::cache: failed to load models cache: ' +
  'missing field `base_instructions` at line 132 column 5';

// The limit snapshot `account/rateLimits/read` answers, in the shape measured on
// codex-cli 0.146.0: the snapshot under `rateLimits`, `resetsAt` in unix SECONDS,
// the window length in minutes. The reset moments are fixed so a check can name
// them; the notification below keeps the ISO string it has always sent, and the
// adapter reads both.
export const STUB_RESET_PRIMARY = 4102444800;

/** How many "full reset" credits the stub account holds. Surfaced by the adapter, never spent. */
export const STUB_RESET_CREDITS = 2;
export const STUB_RESET_SECONDARY = 4102531200;

function addrKey(address) {
  return String(address).replace(/[^A-Za-z0-9._-]+/g, '-');
}

function scriptFile(home, address) {
  return path.join(home, 'scripts', `${addrKey(address)}.json`);
}

export function traceFile(home, address) {
  return path.join(home, 'trace', `${addrKey(address)}.jsonl`);
}

export function planParticipant(home, address, script) {
  mkdirSync(path.dirname(scriptFile(home, address)), { recursive: true });
  writeFileSync(scriptFile(home, address), `${JSON.stringify(script, null, 2)}\n`);
  return script;
}

export function readTrace(home, address) {
  try {
    return readFileSync(traceFile(home, address), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l };
        }
      });
  } catch {
    return [];
  }
}

export function diagnoseTrace(home, address, tail = 8) {
  return formatTraceDiagnosis(readTrace(home, address), address, tail);
}

function note(home, address, ev) {
  const file = traceFile(home, address ?? 'anon');
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...ev })}\n`);
}

function threadsDir(home) {
  return path.join(home, 'threads');
}

function threadFile(home, id) {
  return path.join(threadsDir(home), `${id}.json`);
}

function readThread(home, id) {
  try {
    return JSON.parse(readFileSync(threadFile(home, id), 'utf8'));
  } catch {
    return null;
  }
}

function writeThread(home, t) {
  mkdirSync(threadsDir(home), { recursive: true });
  writeFileSync(threadFile(home, t.id), `${JSON.stringify(t, null, 2)}\n`);
  return t;
}

function listThreads(home) {
  let names = [];
  try {
    names = readdirSync(threadsDir(home));
  } catch {
    return [];
  }
  return names
    .map((n) => {
      try {
        return JSON.parse(readFileSync(path.join(threadsDir(home), n), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function newId() {
  return `01e2e${randomUUID().replace(/-/g, '').slice(0, 21)}`;
}

/**
 * What the app-server found in its `CODEX_HOME` — the config text, the entry names,
 * and whether the credentials copy is there with the mode it was copied at. The stand
 * records rather than interprets: a check reads these, and nothing here decides
 * whether a home is right. The credential CONTENT is never read.
 */
function readCodexHome(dir) {
  if (!dir) return null;
  let config = null;
  try {
    config = readFileSync(path.join(dir, 'config.toml'), 'utf8');
  } catch {
    config = null;
  }
  let auth = null;
  try {
    auth = `0${(statSync(path.join(dir, 'auth.json')).mode & 0o777).toString(8)}`;
  } catch {
    auth = null;
  }
  let entries = [];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    entries = [];
  }
  return { dir, config, auth, entries };
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export async function installHarness({ binDir, env = process.env, scopePgrep = false } = {}) {
  const { stubCommand, withStubPath } = await import('./sandbox.mjs');
  if (scopePgrep) {
    stubCommand(
      binDir,
      'pgrep',
      `import { spawnSync } from 'node:child_process';
const ps = spawnSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
if (ps.status !== 0) process.exit(2);
const ownBinary = ${JSON.stringify(path.join(binDir, 'codex'))};
const pattern = process.argv[3];
const rows = ps.stdout.split('\\n').map(line => line.trim().match(/^(\\d+)\\s+(.*)$/)).filter(Boolean);
if (!rows.some(row => Number(row[1]) === process.pid)) process.exit(2);
const owned = rows.filter(row => row[2].includes(ownBinary) && row[2].includes(pattern));
if (owned.length) console.log(owned.map(row => row[1]).join('\\n'));
else process.exitCode = 1;`,
    );
  }
  const home = mkdtempSync(path.join(os.tmpdir(), 'promptobus-codex-'));
  armCleanup(home);
  const previousServiceHome = env.PROMPTOBUS_SERVICE_HOME;
  if (!previousServiceHome) {
    const serviceHome = makeServiceTestDirectory('pb-codex-service-');
    serviceHomes.add(serviceHome);
    env.PROMPTOBUS_SERVICE_HOME = serviceHome;
  }
  for (const dir of ['scripts', 'trace', 'threads', 'state']) {
    mkdirSync(path.join(home, dir), { recursive: true });
  }
  stubCommand(
    binDir,
    'codex',
    `import { codexMain } from ${JSON.stringify(path.join(here, 'harness-codex.mjs'))};\n` +
      'await codexMain(process.argv.slice(2));\n',
    {
      posix: `if [ "$#" = 2 ] && [ "$1" = debug ] && [ "$2" = models ] && [ -z "$CODEX_STUB_PROBE" ]; then printf '%s\\n' ${shellQuote(JSON.stringify({ models: DEBUG_CATALOG_MODELS }))}; exit; fi
if [ "$#" = 1 ] && [ "$1" = --version ]; then printf '%s\\n' '${HARNESS_VERSION}'; exit; fi`,
    },
  );
  const restore = withStubPath(binDir);
  const was = env.PROMPTOBUS_CODEX_HOME;
  env[CODEX_HOME_VAR] = home;
  env.PROMPTOBUS_CODEX_HOME = path.join(home, 'state');
  env.PROMPTOBUS_CODEX_READY_MS = env.PROMPTOBUS_CODEX_READY_MS ?? '20000';
  env.PROMPTOBUS_CODEX_TURN_MS = env.PROMPTOBUS_CODEX_TURN_MS ?? '20000';
  env.PROMPTOBUS_CODEX_LIMIT_MS = env.PROMPTOBUS_CODEX_LIMIT_MS ?? '400';
  return {
    home,
    stateHome: path.join(home, 'state'),
    restore: () => {
      restore();
      delete env[CODEX_HOME_VAR];
      if (previousServiceHome === undefined) delete env.PROMPTOBUS_SERVICE_HOME;
      else env.PROMPTOBUS_SERVICE_HOME = previousServiceHome;
      if (was === undefined) delete env.PROMPTOBUS_CODEX_HOME;
      else env.PROMPTOBUS_CODEX_HOME = was;
    },
  };
}

const armed = new Set();
const serviceHomes = new Set();
let hooked = false;
const exit0 = process.exit;

function armCleanup(home) {
  armed.add(home);
  if (hooked) return;
  hooked = true;
  const clean = () => {
    for (const dir of armed) {
      const state = path.join(dir, 'state', 'sessions');
      let files = [];
      try {
        files = readdirSync(state);
      } catch {
        files = [];
      }
      for (const f of files.filter((n) => n.endsWith('.json'))) {
        try {
          const rec = JSON.parse(readFileSync(path.join(state, f), 'utf8'));
          for (const pid of [rec.holderPid, rec.appPid]) {
            if (pidAlive(pid)) {
              try {
                process.kill(pid, 'SIGKILL');
              } catch {
                /* already gone */
              }
            }
          }
        } catch {
          // Broken record — the directory still gets removed.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
    for (const base of serviceHomes) {
      const stopped =
        needsServiceCleanup(base) &&
        spawnSync(process.execPath, [path.join(here, 'owned-service-cleanup.mjs'), base], {
          encoding: 'utf8',
          timeout: 15000,
        });
      if (stopped && stopped.status !== 0) {
        process.stderr.write(
          `owned shared-service cleanup refused: ${stopped.stderr || stopped.error?.message || stopped.status}\n`,
        );
        process.exitCode = 1;
      } else {
        rmSync(base, { recursive: true, force: true });
        serviceHomes.delete(base);
      }
    }
  };
  process.on('exit', clean);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      clean();
      exit0.call(process, 130);
    });
  }
}

// Global options: accepted only BEFORE the subcommand, refused after it, as the real
// binary does. A stand tolerant of either order cannot see the PB-170 defect at all.
const GLOBAL_OPTIONS = new Set(['--dangerously-bypass-hook-trust']);

// The catalog `debug models` prints — the same slugs `model/list` answers, with the visibility
// the real command carries; the driver's default is among them, and a hidden entry stays nameable.
const DEBUG_CATALOG_MODELS = [
  { slug: 'gpt-5.6-sol', visibility: 'list' },
  { slug: DEFAULT_MODEL, visibility: 'list' },
  { slug: 'gpt-5.4-mini', visibility: 'list' },
  { slug: 'gpt-5.6-internal', visibility: 'hide' },
];

export async function codexMain(args) {
  let argv = args;
  while (argv.length && GLOBAL_OPTIONS.has(argv[0])) argv = argv.slice(1);
  const late = argv.find((a) => GLOBAL_OPTIONS.has(a));
  if (late) {
    process.stderr.write(`codex-stub: unexpected argument ${late} found\n`);
    process.exitCode = 2;
    return;
  }
  if (argv.includes('--version') || argv[0] === '--version') {
    process.stdout.write(`${HARNESS_VERSION}\n`);
    return;
  }
  if (argv[0] === 'resume') {
    process.stdout.write(`resuming ${argv[1] ?? '?'}\n`);
    return;
  }
  if (argv[0] === 'debug' && argv[1] === 'models') {
    if (probesOf().has('no-catalog')) {
      process.stderr.write('codex-stub: debug models: the catalog is unavailable\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify({ models: DEBUG_CATALOG_MODELS })}\n`);
    return;
  }
  if (argv[0] === 'features' && argv[1] === 'list') {
    const config = readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    if (config.startsWith('[features\n')) {
      process.stderr.write('TOML parse error at line 1, column 10: unclosed table\n');
      process.exitCode = 1;
    } else process.stdout.write('hooks stable true\n');
    return;
  }
  if (argv[0] === 'exec') {
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'smoke' })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'turn.completed', status: 'completed' })}\n`);
    return;
  }
  if (argv[0] === 'app-server' && argv.includes('--stdio')) {
    await appServer();
    return;
  }
  process.stderr.write(`codex-stub: unknown command ${argv.join(' ')}\n`);
  process.exitCode = 2;
}

async function appServer() {
  const home = process.env[CODEX_HOME_VAR];
  if (!home) {
    process.stderr.write('codex-stub: PROMPTOBUS_E2E_CODEX is missing\n');
    process.exit(2);
  }
  const probe = probesOf();
  const nativeClients = new Map();
  // Native Codex shuts MCP clients down best-effort: a failed close is logged, not an exit status.
  process.stdin.once('end', async () => {
    const clients = [...nativeClients.entries()];
    nativeClients.clear();
    await Promise.all(
      clients.map(async ([thread, entry]) => {
        const client = await entry.client;
        try {
          await client.close();
        } catch (error) {
          note(home, entry.address, {
            kind: 'native-mcp-close-failed',
            thread,
            status: error.status ?? null,
            error: error.message,
          });
        }
      }),
    );
  });
  if (probe.has('stderr')) process.stderr.write(`${STDERR_NOISE}\n`);
  // `unref` so the noise is never the reason this process is alive: stdin is.
  if (probe.has('stderr-loop')) setInterval(() => process.stderr.write(`${STDERR_NOISE}\n`), 200).unref();
  let buf = '';
  const pendingApprovals = new Map();
  const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const reply = (id, result) => emit({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => emit({ jsonrpc: '2.0', id, error: { code, message } });
  const notify = (method, params) => emit({ jsonrpc: '2.0', method, params });

  const ask = (method, params) => {
    const id = `srv-${randomUUID()}`;
    const request = { jsonrpc: '2.0', id, method, params };
    const contract = Object.hasOwn(approvalResponseNames, method) ? approvalValidators() : null;
    if (contract) contract.validateCodexFixture(`server request ${method}`, contract.validateServerRequest, request);
    const done = new Promise((resolve) => {
      pendingApprovals.set(id, (result) => {
        if (contract)
          contract.validateCodexFixture(
            `holder response ${method}`,
            contract.validateApprovalResponse.get(method),
            result,
          );
        resolve(result);
      });
      emit(request);
    });
    done.requestId = id;
    return done;
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pendingApprovals.has(msg.id)) {
        pendingApprovals.get(msg.id)(msg.result ?? msg);
        pendingApprovals.delete(msg.id);
        continue;
      }
      if (!msg.method) continue;
      try {
        await handle(msg);
      } catch (err) {
        if (msg.id !== undefined) fail(msg.id, -32000, err.message);
      }
    }
  });

  async function handle(msg) {
    const { id, method, params = {} } = msg;
    if (method === 'initialize') {
      const capture = process.env[INIT_CAPTURE_VAR];
      if (capture) writeFileSync(capture, `${JSON.stringify(params)}\n`);
      // A binary that never answers: the probe has to end on its own budget, not
      // on a reply. The stand does not close stdin either — a closed stream is a
      // different failure and has its own case.
      if (probe.has('hang')) return;
      if (capture && probe.has('hold-init')) {
        const deadline = Date.now() + 3000;
        while (existsSync(capture)) {
          if (Date.now() >= deadline) throw new Error('probe timer did not release initialize');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      reply(id, {
        userAgent: 'codex-stub',
        platformOs: process.platform,
        platformFamily: 'unix',
        codexHome: process.env.CODEX_HOME ?? home,
        experimentalApi: true,
      });
      if (process.env[ORPHAN_VAR] === '1') {
        emit({ jsonrpc: '2.0', id: 999001, result: { unexpected: true } });
      }
      const exhausted = process.env[LIMIT_VAR] === '1';
      if (probe.has('no-notify')) return;
      setTimeout(() => {
        const used = exhausted ? 100 : 12;
        notify(
          'account/rateLimits/updated',
          probe.has('flat')
            ? { usedPercent: used, resetsAt: '2099-01-01T00:00:00Z', planType: 'plus' }
            : {
                usedPercent: used,
                primary: { usedPercent: used, resetsAt: '2099-01-01T00:00:00Z' },
                planType: 'plus',
                rateLimitReachedType: exhausted ? 'primary' : null,
              },
        );
      }, 20);
      return;
    }
    if (method === 'account/read') {
      reply(id, {
        account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' },
        requiresOpenaiAuth: true,
      });
      return;
    }
    if (method === 'account/rateLimits/read') {
      if (probe.has('unsupported')) {
        fail(
          id,
          -32600,
          'Invalid request: unknown variant `account/rateLimits/read`, ' +
            'expected one of `initialize`, `thread/start`, `model/list`',
        );
        return;
      }
      if (probe.has('unauthenticated')) {
        fail(id, -32600, 'codex account authentication required to read rate limits');
        return;
      }
      const exhausted = process.env[LIMIT_VAR] === '1';
      // The informational half, in the shape measured on codex-cli 0.146.0: the
      // plan beside the windows, the credit flags, and the "Full reset (Weekly +
      // 5 hr)" credits at the TOP level rather than inside `rateLimits` — which is
      // the whole reason the adapter reads the payload as well as the snapshot.
      // `credits` steers the two branches the adapter has for them.
      const credits = probe.has('credits')
        ? { hasCredits: true, unlimited: false, balance: '2' }
        : { hasCredits: false, unlimited: false, balance: '0' };
      reply(id, {
        rateLimits: {
          limitId: 'codex',
          primary: {
            usedPercent: exhausted ? 100 : 12,
            windowDurationMins: 300,
            resetsAt: STUB_RESET_PRIMARY,
          },
          secondary: { usedPercent: 46, windowDurationMins: 10080, resetsAt: STUB_RESET_SECONDARY },
          credits,
          planType: 'plus',
          spendControlReached: probe.has('spend-control'),
          rateLimitReachedType: exhausted ? 'primary' : null,
        },
        rateLimitResetCredits: {
          availableCount: STUB_RESET_CREDITS,
          credits: [
            {
              id: 'fixture-reset-credit',
              resetType: 'codexRateLimits',
              status: 'available',
              title: 'Full reset (Weekly + 5 hr)',
              grantedAt: 1788489076,
              expiresAt: 1791081076,
            },
          ],
        },
      });
      return;
    }
    if (method === 'skills/list') {
      const data = (params?.cwds ?? [process.cwd()]).map((cwd) => {
        const skills = [];
        const roots = [
          [path.join(cwd, '.codex', 'skills'), 'repo'],
          [path.join(process.env.CODEX_HOME ?? '', 'skills'), 'user'],
          [path.join(os.homedir(), '.agents', 'skills'), 'user'],
        ];
        for (const [root, scope] of roots) {
          let names = [];
          try {
            names = readdirSync(root);
          } catch {
            continue;
          }
          for (const name of names) {
            const file = path.join(root, name, 'SKILL.md');
            try {
              const text = readFileSync(file, 'utf8');
              skills.push({
                name: text.match(/^name:\s*(.+)$/m)?.[1] ?? name,
                path: file,
                scope,
                description: text.match(/^description:\s*(.+)$/m)?.[1] ?? '',
                enabled: true,
              });
            } catch {
              /* not a skill directory */
            }
          }
        }
        return { cwd, skills, errors: [] };
      });
      reply(id, { data });
      return;
    }
    if (method === 'model/list') {
      if (probe.has('no-models')) {
        fail(id, -32000, 'the model catalog is unavailable');
        return;
      }
      // `supportedReasoningEfforts` and `additionalSpeedTiers` are on the rows the
      // way codex-cli 0.146.0 prints them, `ultra` above `max` on sol included.
      // Nothing reads them yet — the snapshot's model object is closed to four
      // fields, and whether it should carry them is the open question PB-24.2 puts
      // to the owner. They are here so that the day it is answered the stand
      // already says what the harness says.
      const data = [
        {
          id: 'gpt-5.6-sol',
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          additionalSpeedTiers: ['fast'],
          isDefault: true,
        },
        { id: 'gpt-6-astra', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        { id: 'gpt-5.4-mini', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      ];
      if (probe.has('hidden') && params.includeHidden === true) {
        data.push({
          id: 'gpt-5.6-internal',
          hidden: true,
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          additionalSpeedTiers: ['fast'],
        });
      }
      reply(id, {
        data: data.map((row) => ({
          ...row,
          model: row.id,
          displayName: row.id,
          description: 'Fixture model',
          hidden: row.hidden ?? false,
          isDefault: row.isDefault ?? false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: row.supportedReasoningEfforts.map((reasoningEffort) => ({
            reasoningEffort,
            description: reasoningEffort,
          })),
        })),
      });
      return;
    }
    if (method === 'thread/items/list') {
      fail(id, -32601, 'not supported yet');
      return;
    }
    if (method === 'thread/start') {
      if (probe.has('thread-start-error') || probe.has('thread-start-null')) {
        note(home, process.env.PROMPTOBUS_ROLE, {
          kind: 'native-api-refusal',
          method,
          response: probe.has('thread-start-error') ? 'error' : 'null',
        });
        if (probe.has('thread-start-error')) fail(id, -32000, 'fixture native thread/start refused');
        else reply(id, { thread: null, id: 'unowned-null-thread-envelope-id' });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Number(process.env[THREAD_DELAY_VAR] ?? 0)));
      const t = writeThread(home, {
        id: newId(),
        cwd: params.cwd ?? process.cwd(),
        sandbox: params.sandbox,
        approvalPolicy: params.approvalPolicy,
        model: params.model,
        config: params.config ?? {},
        name: null,
        rollout: false,
        busy: false,
        turnStarted: false,
        turnId: null,
        status: 'idle',
        appServerEnv: {
          CODEX_HOME: process.env.CODEX_HOME,
          PROMPTOBUS_CODEX_HOME: process.env.PROMPTOBUS_CODEX_HOME,
        },
        // The real binary reads its configuration out of `CODEX_HOME` before it
        // answers this request; the stand does not parse TOML, it records what was
        // there so a check can read it. `codexHome` is the directory listing, so a
        // check can also say what a home does NOT contain.
        codexHome: readCodexHome(process.env.CODEX_HOME),
      });
      const response = protocolThreadResponse(t, false);
      if (probe.has('profile-model-mismatch')) response.model = 'gpt-unexpected';
      if (probe.has('profile-effort-mismatch')) response.reasoningEffort = 'xhigh';
      reply(id, response);
      notify('hook/started', {
        threadId: t.id,
        turnId: null,
        run: { eventName: 'sessionStart', status: 'running', sourcePath: '/hooks.json' },
      });
      notify('hook/completed', {
        threadId: t.id,
        turnId: null,
        run: { eventName: 'sessionStart', status: 'completed', sourcePath: '/hooks.json' },
      });
      notify('thread/status/changed', { type: 'idle' });
      return;
    }
    if (method === 'thread/resume') {
      const previousClient = nativeClients.get(params.threadId);
      if (previousClient) {
        nativeClients.delete(params.threadId);
        await (await previousClient.client).close();
      }
      const t = readThread(home, params.threadId);
      if (!t || !t.rollout) {
        fail(id, -32600, `no rollout found for thread id ${params.threadId}`);
        return;
      }
      if (probe.has('thread-resume-held')) {
        note(home, process.env.PROMPTOBUS_ROLE, { kind: 'native-api-held', method, threadId: t.id });
        const release = path.join(home, 'resume-release', t.id),
          deadline = Date.now() + 15000;
        while (!existsSync(release) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        if (!existsSync(release)) {
          fail(id, -32000, 'fixture native resume barrier was not released');
          return;
        }
      }
      if (probe.has('thread-resume-wrong-id')) {
        note(home, process.env.PROMPTOBUS_ROLE, { kind: 'native-api-refusal', method, response: 'wrong-id' });
        reply(id, protocolThreadResponse({ ...t, id: 'foreign-native-id' }, !params.excludeTurns));
      } else reply(id, protocolThreadResponse(t, !params.excludeTurns));
      return;
    }
    if (method === 'thread/inject_items') {
      const t = readThread(home, params.threadId);
      if (!t || !params.items?.length) {
        fail(id, -32600, 'items must not be empty');
        return;
      }
      t.injectedItems = [...(t.injectedItems ?? []), ...params.items];
      t.rollout = true;
      writeThread(home, t);
      reply(id, {});
      return;
    }
    if (method === 'thread/name/set') {
      const t = readThread(home, params.threadId);
      if (!t) {
        fail(id, -32602, 'thread not loaded');
        return;
      }
      t.name = params.name;
      writeThread(home, t);
      reply(id, { ok: true, name: t.name });
      return;
    }
    if (method === 'thread/read' || method === 'thread/list' || method === 'thread/loaded/list') {
      const all = listThreads(home);
      if (method === 'thread/read') {
        const t = readThread(home, params.threadId);
        if (!t) {
          fail(id, -32602, 'thread not loaded');
          return;
        }
        reply(id, { thread: protocolThread(t, params.includeTurns === true) });
        return;
      }
      reply(
        id,
        method === 'thread/loaded/list'
          ? { data: all.map((t) => t.id) }
          : { data: all.map((t) => protocolThread(t, false)) },
      );
      return;
    }
    if (method === 'turn/start' || method === 'review/start') {
      const threadId = params.threadId;
      const t = readThread(home, threadId);
      if (!t) {
        fail(id, -32602, 'thread not loaded');
        return;
      }
      const turnId = newId();
      if (t.busy) {
        t.pending = [...(t.pending ?? []), { turnId, params }];
        writeThread(home, t);
        reply(id, {
          turn: protocolTurn({ id: turnId, status: 'inProgress' }),
          ...(method === 'review/start' ? { reviewThreadId: threadId } : {}),
        });
        return;
      }
      t.busy = true;
      t.turnStarted = false;
      t.turnId = turnId;
      t.status = 'active';
      t.firstRpc ??= { method, params };
      t.turns = [...(t.turns ?? []), { id: turnId, items: [{ type: 'userMessage', content: params.input ?? [] }] }];
      writeThread(home, t);
      reply(id, {
        turn: protocolTurn({ id: turnId, status: 'inProgress' }),
        ...(method === 'review/start' ? { reviewThreadId: threadId } : {}),
      });
      setTimeout(() => playTurn(home, t, turnId, params, ask, notify, nativeClients), 40);
      return;
    }
    if (method === 'turn/steer') {
      const t = readThread(home, params.threadId);
      if (!t || !t.turnStarted) {
        fail(id, -32600, 'no active turn to steer');
        return;
      }
      const address = addressOf(t);
      note(home, address, { kind: 'steer', turnId: t.turnId, expected: params.expectedTurnId });
      t.steered = (t.steered ?? 0) + 1;
      writeThread(home, t);
      reply(id, { turnId: t.turnId });
      return;
    }
    if (method === 'turn/interrupt') {
      const t = readThread(home, params.threadId);
      if (t) {
        t.busy = false;
        t.turnStarted = false;
        t.status = 'idle';
        writeThread(home, t);
        notify('turn/completed', { id: t.turnId, status: 'interrupted' });
        notify('thread/status/changed', { type: 'idle' });
      }
      reply(id, { ok: true });
      return;
    }
    fail(id, -32601, `Method not found: ${method}`);
  }
}

// On the override the bus rides not under the canonical `promptobus` key, but with a
// prefix. Real Codex names tools by the config key; the stub calls the short
// `tools/call` names and must find OUR stdio server among the entries. Bus identity is
// the `PROMPTOBUS_ROLE` / `PROMPTOBUS_ADDRESS` env, not a key literal: after a rename
// the literal would silently return null, and the E2E loop would go green on a start
// with no tool calls.
// --- the participant home config, read back the way the binary reads it -------------
//
// The stand PARSES the `config.toml` the driver wrote instead of pattern-matching it.
// The binary loads this file before it answers `thread/start`, and a whole config that
// fails to load takes the participant's MCP set with it — so a stand that accepted a
// shape codex would refuse would hide exactly the break that matters. The vocabulary is
// the one the driver writes and nothing more: `[a.b."c d"]` headers, `key = "string"`,
// `key = ["s", "s"]`. Anything else throws, and the participant then has no bus server,
// no address, and an empty trace — which is what a check reads.
const TOML_HEADER = /^\[(.+)\]$/;
const TOML_PAIR = /^([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*")\s*=\s*(.+)$/;
const TOML_STRING = /"(?:[^"\\]|\\.)*"/g;

function tomlHeaderParts(header) {
  const parts = [];
  let rest = header.trim();
  while (rest) {
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest);
    const bare = /^[A-Za-z0-9_-]+/.exec(rest);
    const token = quoted?.[0] ?? bare?.[0];
    if (!token) throw new Error(`codex-stub: unreadable TOML header [${header}]`);
    parts.push(token.startsWith('"') ? JSON.parse(token) : token);
    rest = rest.slice(token.length).replace(/^\s*\.\s*/, '');
  }
  return parts;
}

function tomlValueOf(raw) {
  const text = raw.trim();
  if (!text.startsWith('[')) return JSON.parse(text);
  const inner = text.slice(1, -1);
  const items = [...inner.matchAll(TOML_STRING)].map((m) => JSON.parse(m[0]));
  if (inner.replace(TOML_STRING, '').replace(/[\s,]/g, '')) {
    throw new Error(`codex-stub: unreadable TOML array ${text}`);
  }
  return items;
}

export function parseHomeToml(text) {
  const out = {};
  let table = out;
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = TOML_HEADER.exec(trimmed);
    if (header) {
      table = tomlHeaderParts(header[1]).reduce((node, key) => {
        node[key] ??= {};
        return node[key];
      }, out);
      continue;
    }
    const pair = TOML_PAIR.exec(trimmed);
    if (!pair) throw new Error(`codex-stub: unreadable TOML line ${trimmed}`);
    table[pair[1].startsWith('"') ? JSON.parse(pair[1]) : pair[1]] = tomlValueOf(pair[2]);
  }
  return out;
}

function mechanismServerKey(configText) {
  let servers;
  try {
    servers = parseHomeToml(configText).mcp_servers ?? {};
  } catch {
    return '';
  }
  for (const [name, cfg] of Object.entries(servers)) {
    const env = cfg?.env;
    if (
      (env && typeof env === 'object' && (env.PROMPTOBUS_ROLE || env.PROMPTOBUS_ADDRESS)) ||
      (cfg?.url && cfg.bearer_token_env_var === 'PROMPTOBUS_CLIENT_TOKEN')
    )
      return name;
  }
  return '';
}

function busServer(thread) {
  let servers = null;
  try {
    servers = parseHomeToml(thread.codexHome?.config).mcp_servers ?? null;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return null;
  }
  if (!servers || typeof servers !== 'object') return null;
  for (const cfg of Object.values(servers)) {
    const env = cfg?.env;
    if (
      (env && typeof env === 'object' && (env.PROMPTOBUS_ROLE || env.PROMPTOBUS_ADDRESS)) ||
      (cfg?.url && cfg.bearer_token_env_var === 'PROMPTOBUS_CLIENT_TOKEN')
    )
      return cfg;
  }
  return null;
}

function addressOf(thread) {
  const server = busServer(thread);
  const env = server?.env ?? (server?.url ? process.env : null);
  return env?.PROMPTOBUS_ROLE ?? env?.PROMPTOBUS_ADDRESS ?? null;
}

async function playTurn(home, started, turnId, params, ask, notify, nativeClients) {
  const hang = process.env[HANG_FIRST_VAR] === '1';
  const delay = Number(process.env[FIRST_DELAY_VAR]);
  if (Number.isFinite(delay) && delay > 0) {
    await new Promise((r) => {
      setTimeout(r, delay);
    });
  }
  if (hang) {
    await new Promise(() => {});
    return;
  }
  const gate = process.env.CODEX_STUB_RESERVATION_GATE;
  if (gate && params.input?.[0]?.text === 'Continue in the same thread.') {
    note(home, addressOf(started), { kind: 'reservation-gate', turnId });
    await awaitRelease(gate);
  }
  const t = readThread(home, started.id) ?? started;
  t.turnStarted = true;
  t.turnId = turnId;
  writeThread(home, t);
  const turnStartedAt = Date.now();
  notify('thread/status/changed', { type: 'active', activeFlags: [] });
  notify('turn/started', { id: turnId, status: 'inProgress' });
  if (process.env[HANG_AFTER_START_VAR] === '1' && !t.rollout) {
    await new Promise(() => {});
    return;
  }
  const address = addressOf(t);
  const sandbox = t.sandbox;
  if (process.env[APPROVAL_VAR] === '1') {
    const startedAtMs = Date.now();
    await ask('execCommandApproval', {
      approvalId: null,
      callId: randomUUID(),
      command: ['true'],
      conversationId: t.id,
      cwd: t.cwd,
      parsedCmd: [{ cmd: 'true', type: 'unknown' }],
      reason: null,
    });
    await ask('applyPatchApproval', {
      callId: randomUUID(),
      conversationId: t.id,
      fileChanges: {
        [path.join(t.cwd, 'approval.md')]: { type: 'add', content: '' },
      },
      grantRoot: null,
      reason: null,
    });
    await ask('item/commandExecution/requestApproval', {
      approvalId: null,
      command: 'true',
      commandActions: null,
      cwd: t.cwd,
      environmentId: null,
      itemId: randomUUID(),
      networkApprovalContext: null,
      proposedExecpolicyAmendment: null,
      proposedNetworkPolicyAmendments: null,
      reason: null,
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    await ask('item/fileChange/requestApproval', {
      grantRoot: null,
      itemId: randomUUID(),
      reason: null,
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    // A command inside the writable root that asks to leave the network sandbox: the
    // cwd passes containment, and only the two network fields say what it wants.
    t.networkApproval = await ask('item/commandExecution/requestApproval', {
      approvalId: null,
      command: 'curl https://packages.invalid/x',
      commandActions: null,
      cwd: t.cwd,
      environmentId: null,
      itemId: randomUUID(),
      networkApprovalContext: { host: 'packages.invalid', protocol: 'https' },
      proposedExecpolicyAmendment: null,
      proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'packages.invalid' }],
      reason: 'request for network access',
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    // The same command without the network fields, so a check can say the refusal is
    // the network's doing and not the command's.
    t.plainApproval = await ask('item/commandExecution/requestApproval', {
      approvalId: null,
      command: 'curl https://packages.invalid/x',
      commandActions: null,
      cwd: t.cwd,
      environmentId: null,
      itemId: randomUUID(),
      networkApprovalContext: null,
      proposedExecpolicyAmendment: null,
      proposedNetworkPolicyAmendments: null,
      reason: null,
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    t.humanApproval = await ask('item/commandExecution/requestApproval', {
      approvalId: randomUUID(),
      command: 'true',
      cwd: t.cwd,
      kind: 'humanCommand',
      itemId: randomUUID(),
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    writeThread(home, t);
    await ask('item/permissions/requestApproval', {
      cwd: t.cwd,
      itemId: randomUUID(),
      permissions: {
        fileSystem: {
          entries: [
            {
              access: 'write',
              path: { type: 'path', path: path.join(t.cwd, 'approval-extra') },
            },
          ],
          read: [],
          write: [],
        },
        network: { enabled: false },
      },
      reason: null,
      startedAtMs,
      threadId: t.id,
      turnId,
    });
    t.userInputResponse = await ask('item/tool/requestUserInput', {
      isBlocking: true,
      itemId: randomUUID(),
      questions: [
        {
          header: 'Choice',
          id: 'choice',
          question: 'Choose an option',
          options: [{ label: 'Continue', description: 'Proceed with the turn' }],
        },
        { header: 'Freeform', id: 'freeform', question: 'Enter details', options: null },
      ],
      threadId: t.id,
      turnId,
    });
    writeThread(home, t);
  }
  if (process.env[CURRENT_TIME_VAR] === '1') {
    const first = await ask('currentTime/read', {});
    await new Promise((r) => {
      setTimeout(r, 5);
    });
    const second = await ask('currentTime/read', {});
    t.currentTimes = [first?.currentTime, second?.currentTime];
    writeThread(home, t);
  }
  if (process.env[ELICIT_VAR] === '1' || process.env[ELICIT_HANG_VAR] === '1') {
    const pendingElicit = ask('mcpServer/elicitation/request', {
      serverName: 'probe-mcp',
      threadId: t.id,
      mode: 'form',
      message: 'SECRET-PROMPT-DO-NOT-LOG',
      requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
    });
    const elicitation = await pendingElicit;
    t.elicitation = elicitation;
    writeThread(home, t);
    if (process.env[ELICIT_HANG_VAR] === '1') {
      await new Promise(() => {});
      return;
    }
    notify('serverRequest/resolved', { requestId: pendingElicit.requestId, threadId: t.id });
  }
  if (process.env[ELICIT_OVERLAP_VAR] === '1') {
    const first = ask('mcpServer/elicitation/request', {
      serverName: 'probe-a',
      threadId: t.id,
      mode: 'form',
      message: 'SECRET-PROMPT-DO-NOT-LOG',
    });
    ask('mcpServer/elicitation/request', {
      serverName: 'probe-b',
      threadId: t.id,
      mode: 'form',
      message: 'SECRET-PROMPT-DO-NOT-LOG',
    });
    await first;
    notify('serverRequest/resolved', { requestId: first.requestId, threadId: t.id });
    await new Promise(() => {});
    return;
  }
  if (process.env[ELICIT_TOOL_VAR] === '1') {
    // The holder already snapshotted this file. The third name is written after
    // that, so a holder that re-reads config.toml would allow it.
    const mechanism = mechanismServerKey(t.codexHome?.config);
    const toolCall = {
      mode: 'form',
      message: 'SECRET-PROMPT-DO-NOT-LOG',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call' },
    };
    const asked = [];
    for (const serverName of [mechanism, 'codex_apps']) {
      const pending = ask('mcpServer/elicitation/request', { ...toolCall, serverName, threadId: t.id });
      asked.push(await pending);
      notify('serverRequest/resolved', { requestId: pending.requestId, threadId: t.id });
    }
    appendFileSync(
      path.join(process.env.CODEX_HOME, 'config.toml'),
      `\n[mcp_servers.${ELICIT_TOOL_LATE}]\ncommand = "x"\n`,
    );
    const late = ask('mcpServer/elicitation/request', { ...toolCall, serverName: ELICIT_TOOL_LATE, threadId: t.id });
    asked.push(await late);
    notify('serverRequest/resolved', { requestId: late.requestId, threadId: t.id });
    t.toolCallApprovals = asked;
    writeThread(home, t);
  }
  const input = params.input?.[0]?.text ?? params.target?.instructions ?? '';
  note(home, address, { kind: 'turn-start', turnId, text: String(input).slice(0, 80), sandbox });
  await runScript({ home, address, thread: t, sandbox, nativeClients, turnStartedAt });
  const live = readThread(home, t.id) ?? t;
  live.busy = false;
  live.turnStarted = false;
  live.rollout = true;
  live.status = 'idle';
  writeThread(home, live);
  notify('item/completed', { type: 'agentMessage', item: { type: 'agentMessage', text: 'turn played' } });
  if (process.env[FAIL_TURN_VAR] === '1') {
    notify('turn/completed', {
      id: turnId,
      status: 'failed',
      error: { message: 'invalid_request_error: probe' },
    });
  } else {
    notify('turn/completed', { id: turnId, status: 'completed' });
  }
  notify('thread/status/changed', { type: 'idle' });
  note(home, address, { kind: 'turn-end', turnId, steered: live.steered ?? 0 });
  const next = live.pending?.shift();
  if (next) {
    live.busy = true;
    live.turnStarted = false;
    live.turnId = next.turnId;
    live.status = 'active';
    writeThread(home, live);
    setTimeout(() => playTurn(home, live, next.turnId, next.params, ask, notify, nativeClients), 40);
  }
}

async function awaitRelease(file) {
  const end = performance.now() + 10000;
  while (!existsSync(file) && performance.now() < end) await new Promise((r) => setTimeout(r, 10));
  if (!existsSync(file)) throw new Error(`fixture never released turn: ${file}`);
}

async function runScript({ home, address, thread, sandbox, nativeClients, turnStartedAt }) {
  if (!address) return;
  let script = { turns: [] };
  try {
    script = JSON.parse(readFileSync(scriptFile(home, address), 'utf8'));
  } catch {
    return;
  }
  const nFile = path.join(home, 'turns', `${addrKey(address)}.json`);
  let n = 0;
  try {
    n = Number(JSON.parse(readFileSync(nFile, 'utf8')).n) || 0;
  } catch {
    n = 0;
  }
  mkdirSync(path.dirname(nFile), { recursive: true });
  writeFileSync(nFile, `${JSON.stringify({ n: n + 1 })}\n`);
  const plan = script.turns?.[n] ?? null;
  if (!plan) return;
  const actions = plan.do ?? [];
  const cfg = busServer(thread);
  let bus = null;
  if (cfg && actions.some((a) => a.tool)) {
    if (cfg.url && process.env.PROMPTOBUS_CLIENT_FILE) {
      const client = readPrivate(process.env.PROMPTOBUS_CLIENT_FILE),
        proof = client.lifetime;
      const expected = readPrivate(proof.record),
        edge = turnStartedAt + TURN_STARTED_TIMEOUT_MS;
      for (;;) {
        const record = readPrivate(proof.record);
        if (
          proof.kind !== 'managed' ||
          record.launchId !== proof.launchId ||
          record.ref !== proof.ref ||
          record.threadId !== thread.id ||
          record.home !== expected.home ||
          record.task !== proof.task ||
          record.address !== proof.address
        )
          throw new Error('Codex fixture turn changed its owned native generation');
        // The scripted model follows its own holder notification; authenticated HTTP remains the authority.
        if (record.currentTurnId === thread.turnId && record.busy === true && record.state === 'alive') break;
        const remaining = edge - Date.now();
        if (remaining <= 0)
          throw new Error('Codex fixture holder did not acknowledge its own turn within the existing start allowance');
        await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
      }
    }
    // A leading release also gates MCP initialization while the launcher finishes its journal updates.
    while (actions[0]?.untilFile) {
      await awaitRelease(actions.shift().untilFile);
      note(home, address, { kind: 'release-file' });
    }
    const scope = JSON.stringify([
      cfg,
      process.env.CODEX_HOME,
      process.env.PROMPTOBUS_CLIENT_FILE,
      cfg.bearer_token_env_var ? process.env[cfg.bearer_token_env_var] : null,
    ]);
    let entry = nativeClients.get(thread.id);
    if (entry && entry.scope !== scope)
      throw new Error('Codex fixture native MCP client changed its exact launch scope');
    if (!entry) {
      entry = { scope, address, client: openBus(cfg, thread.id) };
      nativeClients.set(thread.id, entry);
    }
    bus = await entry.client;
  }
  const gate = actions.find((action) => action.untilDelivered);
  const delivery =
    gate &&
    (await deliveryBarrier(
      cfg?.env?.PROMPTOBUS_HOME ?? process.env.PROMPTOBUS_HOME,
      cfg?.env?.PROMPTOBUS_TASK ?? process.env.PROMPTOBUS_TASK,
      address,
      gate.untilDelivered,
    ));
  if (delivery?.ok === false) {
    note(home, address, { kind: 'action-failed', action: gate, error: delivery.note });
    return;
  }
  for (const action of actions) {
    if (action.untilFile) {
      await awaitRelease(action.untilFile);
      continue;
    }
    if (action.untilDelivered) {
      const marked = await delivery.wait();
      note(home, address, {
        kind: 'untilDelivered',
        ms: action.untilDelivered,
        deliveredAt: marked.deliveredAt,
        timeout: marked.note,
      });
      if (!marked.ok) break;
      continue;
    }
    if (action.wait) {
      await new Promise((r) => {
        setTimeout(r, action.wait);
      });
      note(home, address, { kind: 'wait', ms: action.wait });
      continue;
    }
    if (action.write) {
      if (sandbox === 'read-only') {
        note(home, address, { kind: 'write-denied', path: action.write.path });
        continue;
      }
      const file = path.join(thread.cwd, action.write.path);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, action.write.text);
      note(home, address, { kind: 'write', path: action.write.path });
      continue;
    }
    if (action.commit) {
      spawnSync('git', ['-C', thread.cwd, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'add', '-A']);
      spawnSync('git', [
        '-C',
        thread.cwd,
        '-c',
        'user.name=e2e',
        '-c',
        'user.email=e2e@example.invalid',
        'commit',
        '-m',
        action.commit.message,
      ]);
      note(home, address, { kind: 'commit' });
      continue;
    }
    if (action.tool && bus) {
      try {
        const answer = await bus.rpc('tools/call', { name: action.tool, arguments: action.args ?? {} });
        const text = answer?.result?.content?.map((c) => c.text).join('\n') ?? '';
        note(home, address, {
          kind: 'tool',
          tool: action.tool,
          isError: !!answer?.result?.isError,
          text: text.slice(0, 400),
        });
      } catch (e) {
        note(home, address, { kind: 'action-failed', tool: action.tool, error: e.message });
      }
    }
  }
}

async function openBus(cfg, nativeId) {
  if (cfg.url) return openHttpBus(cfg, nativeId);
  const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let seq = 0;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const resolve = pending.get(msg.id);
        if (resolve) {
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // A stray line is the server's trouble.
      }
    }
  });
  const rpc = (method, params) => {
    const rid = (seq += 1);
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 30000);
      pending.set(rid, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
    return answer;
  };
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'codex-stub', version: '1' },
  });
  return {
    rpc,
    close: () =>
      new Promise((r) => {
        child.on('close', r);
        child.stdin.end();
      }),
  };
}

async function openHttpBus(cfg, nativeId) {
  const token = process.env[cfg.bearer_token_env_var];
  if (!token || !nativeId) throw new Error('codex-stub HTTP MCP requires its own bearer and actual thread id');
  let session = null,
    sequence = 0;
  const rpc = async (method, params, notify = false) => {
    const response = await fetch(cfg.url, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(notify ? {} : { id: ++sequence }),
        method,
        params: method === 'tools/call' ? { ...params, _meta: { ...params?._meta, threadId: nativeId } } : params,
      }),
    });
    if (!response.ok) throw new Error(`codex-stub HTTP MCP ${method}: ${response.status} ${await response.text()}`);
    session = response.headers.get('mcp-session-id') ?? session;
    return response.status === 202 ? null : response.json();
  };
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'codex-stub', version: '1' },
  });
  await rpc('notifications/initialized', {}, true);
  return {
    rpc,
    close: async () => {
      if (!session) return;
      const response = await fetch(cfg.url, {
        method: 'DELETE',
        signal: AbortSignal.timeout(5000),
        headers: {
          authorization: `Bearer ${token}`,
          'mcp-session-id': session,
          'mcp-protocol-version': '2025-06-18',
        },
      });
      if (!response.ok && response.status !== 404 && response.status !== 401) {
        throw Object.assign(new Error(`codex-stub HTTP MCP close: ${response.status}`), { status: response.status });
      }
    },
  };
}
