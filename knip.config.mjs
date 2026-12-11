import { existsSync } from 'node:fs';
import { testFiles } from './test/discovery.mjs';
import manifest from './package.json' with { type: 'json' };

const publicEntries = Object.values(manifest.exports)
  .map((target) => (typeof target === 'string' ? target : target.default))
  .concat(Object.values(manifest.bin))
  .map((target) => target.replace(/\.js$/, '.ts'))
  .filter((target) => target.endsWith('.ts') && existsSync(new URL(target, import.meta.url)));
const publicExports = Object.fromEntries(
  publicEntries.map((target) => [target.replace(/^\.\/dist\//, './src/').slice(2), ['exports', 'types']]),
);

export default {
  exclude: ['duplicates'],
  ignoreBinaries: ['ast-grep'],
  ignore: ['test/fixtures/import-scan/**'],
  ignoreExportsUsedInFile: true,
  includeEntryExports: true,
  ignoreIssues: {
    ...publicExports,
    'knip.config.mjs': ['exports'],
    'test/fixtures/host-integration/consumer.ts': ['exports', 'types'],
  },
  workspaces: {
    '.': {
      entry: [
        ...publicEntries.filter((target) => !target.startsWith('./dist/')),
        'knip.config.mjs',
        'test/verdict.mjs',
        ...testFiles(import.meta.dirname + '/test').map((file) => 'test/' + file),
        'test/contained-service-child.mjs',
        'scripts/{live-canary,live-codex,live-cursor,live-e2e,live-mixed,integration-preflight,generate-codex-schema-contract}.mjs',
        'test/fixtures/bb-reviewer/app-server.mjs',
        'test/fixtures/codex-app-server/0.170.0/{marker-server,replay-participant}.mjs',
        'test/fixtures/host-integration/consumer.{mjs,ts}',
        'test/fixtures/{git-exclude-writer,live-reservation-child,model-routing-lock-handoff,opencode-listen-error}.mjs',
        'test/fixtures/live-reservation-driver.ts',
      ],
      project: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}', '!integrations/**', '!**/*.d.ts'],
    },
    'integrations/bb': {
      ignoreIssues: { 'host.ts': ['exports'], 'server.ts': ['exports'], 'reviewer-bridge.ts': ['exports'] },
      entry: [
        'host.ts',
        'server.ts',
        'command-runner.ts',
        'record-command.ts',
        'evidence-prepare.ts',
        'scripts/create-host-plugin.mjs',
        'test/*.test.mjs',
      ],
      project: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    },
    'integrations/bb-native-observer': {
      ignoreIssues: { 'app.tsx': ['exports'], 'server.ts': ['exports'] },
      entry: ['app.tsx', 'host.ts', 'server.ts', 'test/*.test.ts'],
      project: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    },
  },
};
