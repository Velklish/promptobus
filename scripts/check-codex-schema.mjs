import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { protocol } from '../test/codex-protocol.mjs';
import { readCapture, validateConsumedContract } from './codex-schema-contract.mjs';

export function checkCodexSchema({
  local = protocol,
  run = spawnSync,
  say = (s) => process.stdout.write(`${s}\n`),
} = {}) {
  let temporary;
  try {
    const counts = validateConsumedContract(local);
    say(
      `✔ offline Codex contract: ${counts.requests} requests, ${counts.responses} responses, ${counts.notifications} notifications, ${counts.serverRequests} server requests`,
    );
    temporary = mkdtempSync(path.join(tmpdir(), 'promptobus-codex-schema-'));
    const output = path.join(temporary, 'schemas');
    const env = { PATH: process.env.PATH, HOME: temporary, CODEX_HOME: path.join(temporary, 'codex') };
    mkdirSync(env.CODEX_HOME);
    mkdirSync(output);
    const options = { cwd: temporary, env, encoding: 'utf8', timeout: 20_000, maxBuffer: 2 * 1024 * 1024 };
    const version = run('codex', ['--version'], options);
    if (version.error?.code === 'ENOENT') {
      say('installed comparison notRun: codex binary missing; offline contract validated');
      return 0;
    }
    const label = /^codex-cli (\d+\.\d+\.\d+)$/.exec(version.stdout?.trim())?.[1] ?? 'unknown';
    say(`Codex version telemetry: ${label}; exit ${version.status ?? 'unknown'}`);
    const generated = run('codex', ['app-server', 'generate-json-schema', '--out', output], options);
    if (generated.error || generated.status !== 0 || generated.signal) {
      throw new Error(
        `codex app-server generate-json-schema failed: exit ${generated.status}, signal ${generated.signal ?? 'none'}, ${generated.error?.code ?? 'no error code'}`,
      );
    }
    const installed = readCapture(output);
    validateConsumedContract(installed);
    say('✔ installed Codex supports the consumed protocol');
    return 0;
  } catch (error) {
    say(`✖ ${error.message}`);
    return 1;
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = checkCodexSchema();
