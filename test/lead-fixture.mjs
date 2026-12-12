import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';
import { installHarness } from './harness-codex.mjs';

export async function codexLeadFixture() {
  await import('./routing-fixture.mjs');
  const root = makeSandbox('promptobus-lead-');
  writeHostConfig(root, { tools: ['codex'] });
  const ownerHome = path.join(root, 'owner-home');
  mkdirSync(ownerHome);
  writeFileSync(path.join(ownerHome, 'auth.json'), '{"stub":"credentials"}\n');
  const harness = await installHarness({ binDir: path.join(root, 'bin') });
  const env = {
    ...process.env,
    CODEX_HOME: ownerHome,
    PROMPTOBUS_CODEX_OWNER_HOME: ownerHome,
    PROMPTOBUS_WARDEN: 'off',
  };
  return { root, ownerHome, harness, env };
}
