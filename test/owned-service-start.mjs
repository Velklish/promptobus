import { createStandaloneHost } from '../dist/host-index.js';
import { ensureWorkspaceService } from '../lib/service-client.js';

export async function startOwnedFixtureService(cwd, home, allocate) {
  const { directory } = await allocate();
  const host = createStandaloneHost({ cwd, home });
  const discovery = await ensureWorkspaceService(host, { env: { ...process.env, PROMPTOBUS_SERVICE_HOME: directory } });
  return { directory, host, discovery };
}
