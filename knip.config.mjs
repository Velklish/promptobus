import { existsSync } from 'node:fs';
import manifest from './package.json' with { type: 'json' };

const publicEntries = Object.values(manifest.exports)
  .map((target) => (typeof target === 'string' ? target : target.default))
  .concat(Object.values(manifest.bin))
  .map((target) => target.replace(/\.js$/, '.ts'))
  .filter((target) => /^\.\/(?:bin|lib)\/.*\.ts$/.test(target) && existsSync(new URL(target, import.meta.url)));

export default {
  exclude: ['duplicates'],
  ignoreBinaries: ['ast-grep'],
  ignore: ['test/fixtures/import-scan/**'],
  ignoreExportsUsedInFile: true,
  workspaces: {
    '.': {
      entry: [
        ...publicEntries,
        'knip.config.mjs',
        'test/*.test.mjs',
        'scripts/{live-*,integration-preflight,codex-binary-probe,generate-codex-schema-contract}.mjs',
        'test/fixtures/**/*.{mjs,ts}',
      ],
      project: [
        '*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        '{src,lib,bin,scripts,test}/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        '!**/*.d.ts',
      ],
    },
    'integrations/bb': {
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
      entry: ['app.tsx', 'host.ts', 'server.ts', 'test/*.test.ts'],
      project: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    },
  },
};
