import './home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('strict consumers compile against the public package declarations', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'promptobus-test-declarations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'node_modules', 'promptobus');
  mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  cpSync(path.join(ROOT, 'package.json'), path.join(pkg, 'package.json'));
  cpSync(path.join(ROOT, 'dist'), path.join(pkg, 'dist'), { recursive: true });
  cpSync(path.join(ROOT, 'lib'), path.join(pkg, 'lib'), {
    recursive: true,
    filter: (file) => !file.endsWith('.ts') || file.endsWith('.d.ts'),
  });
  symlinkSync(path.join(ROOT, 'node_modules', '@types'), path.join(dir, 'node_modules', '@types'), 'junction');
  for (const [name, source] of Object.entries(consumers)) writeFileSync(path.join(dir, name), source);
  writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        types: ['node'],
      },
      files: Object.keys(consumers),
    }),
  );
  const compiled = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--project', path.join(dir, 'tsconfig.json')],
    { encoding: 'utf8' },
  );
  assert.equal(compiled.status, 0, `public declaration consumer compile failed:\n${compiled.stdout}${compiled.stderr}`);
});

const consumers = {
  'driver.mts': `
import { createRegistry, driverFor } from 'promptobus/driver';
import type { Driver, DriverOptions, Registry, SpawnContext, LaunchPlan } from 'promptobus/driver';
import { DRIVER_DECLARATIONS } from 'promptobus/integration';

declare const harness: string;
const declaration = driverFor(DRIVER_DECLARATIONS, harness);
const options: Readonly<DriverOptions> = declaration.options;
// @ts-expect-error: effort levels have no per-version admission map.
options.effortMinVersion;
// @ts-expect-error: the declaration does not carry driver phrases.
declaration.phrases;
// @ts-expect-error: the declaration does not carry driver operations.
declaration.prepare;

declare const registry: Registry;
declare const context: SpawnContext;
declare const plan: LaunchPlan;
const driver: Driver = driverFor(registry, harness);
const extension = { ...driver, privateOption: 1 };
const exact: number = driverFor(createRegistry({ drivers: { [extension.id]: extension } }), extension.id).privateOption;
void exact;
driver.phrases;
driver.prepare?.(context);
driver.spawn?.(plan, context);
driver.inspect?.('session');
driver.stop?.('session');
void options;
`,
  'tool-version.mts': `
import type { HostToolBin } from 'promptobus/host';

const unread: HostToolBin = { ok: true, bin: 'harness', version: null };
const read: HostToolBin = { ok: true, bin: 'harness', version: 'harness 1.2.3' };
const omitted: HostToolBin = { ok: false };
const version: string | null | undefined = unread.version;
// @ts-expect-error: a version is a string or unread, never a number.
const numeric: HostToolBin = { ok: true, version: 123 };
// @ts-expect-error: a version is a string or unread, never a boolean.
const boolean: HostToolBin = { ok: true, version: false };
void [read, omitted, version, numeric, boolean];
`,
  'strict-policy.mts': `
import { STRICT_LAUNCH_POLICY_VERSION } from 'promptobus/host';
import type {
  HostHarnessSelection,
  HostLaunchAttempt,
  HostLaunchDecision,
  HostLaunchPreparation,
  HostLaunchTarget,
  PromptobusHost,
  StrictLaunchPolicy,
} from 'promptobus/host';

const policyVersion: 1 = STRICT_LAUNCH_POLICY_VERSION;
const readySelection: HostHarnessSelection = {
  status: 'ready',
  harnesses: ['codex'],
  source: 'declared',
  sourcePath: '/ws/promptobus.json',
  revision: 'rev-1',
};
const emptySelection: HostHarnessSelection = {
  status: 'ready',
  harnesses: [],
  source: 'verified-legacy',
  sourcePath: '/ws/promptobus.json',
  revision: 'rev-2',
};
const refusedSelection: HostHarnessSelection = {
  status: 'refused',
  code: 'invalid-declaration',
  detail: 'missing tools',
};
const target: HostLaunchTarget = {
  kind: 'participant',
  cwd: '/ws/repo',
  harness: 'codex',
  role: 'worker',
  task: { id: 't1', purpose: 'technical' },
  mode: 'new',
};
const attempt: HostLaunchAttempt = {
  attemptId: 'att-1',
  selectionRevision: 'rev-1',
  requestedCwd: '/ws/repo',
};
const decision: HostLaunchDecision = { status: 'allowed' };
const prepared: HostLaunchPreparation = {
  status: 'prepared',
  checkout: '/ws/repo/.claude/worktrees/w1',
  attemptId: 'att-1',
  selectionRevision: 'rev-1',
  contextRevision: 'ctx-1',
  receiptId: 'rcpt-1',
  managedPaths: ['/ws/repo/.claude/worktrees/w1/AGENTS.md'],
};
const policy: StrictLaunchPolicy = {
  version: STRICT_LAUNCH_POLICY_VERSION,
  resolveHarnesses: async () => readySelection,
  authorizeLaunch: async () => decision,
  prepareLaunch: async () => prepared,
};
declare const host: PromptobusHost;
const optionalPolicy: StrictLaunchPolicy | undefined = host.strictLaunchPolicy;
void [policyVersion, emptySelection, refusedSelection, target, attempt, policy, optionalPolicy];
`,
  'migration.mts': `
import { inspectStoreMigrationState } from 'promptobus';
import type { StoreMigrationReason, StoreMigrationState } from 'promptobus';
import { inspectStoreMigrationState as inspectIntegration } from 'promptobus/integration';
import type {
  StoreMigrationReason as IntegrationReason,
  StoreMigrationState as IntegrationState,
} from 'promptobus/integration';

const coreState: StoreMigrationState = inspectStoreMigrationState('/tmp/.promptobus');
const integrationState: IntegrationState = inspectIntegration('/tmp/.promptobus');
const coreReason: StoreMigrationReason | null =
  coreState.status === 'unfinished-migration' ? coreState.reason : null;
const integrationReason: IntegrationReason | null =
  integrationState.status === 'unfinished-migration' ? integrationState.reason : null;
const sameHome: string = coreState.home;
const sameMarker: string | null =
  integrationState.status === 'unfinished-migration' ? integrationState.marker : null;
void [coreReason, integrationReason, sameHome, sameMarker];
`,
};
