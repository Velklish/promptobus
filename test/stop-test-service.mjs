import { serviceControl } from '../lib/service-client.js';

// A revoked grant can still have an observation in flight. Any other Stop refusal is a test failure.
export async function stopTestService(paths, runtime, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await serviceControl(paths, { operation: 'stop', runtime });
    } catch (error) {
      if (
        !/^Shared service still has live clients or active work \[clients: 0, activeWork: true, pendingObservations: [1-9][0-9]*, requests: 1\]$/.test(
          error?.message ?? '',
        )
      )
        throw error;
      if (Date.now() < deadline) {
        const status = await serviceControl(paths, { operation: 'status' });
        if (status.clients || status.warden.tasks.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (Date.now() >= deadline)
        throw new Error('Owned service observations did not settle before shutdown', { cause: error });
    }
  }
}
