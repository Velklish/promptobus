import { spawn } from 'node:child_process';

// The child's stdin owns its lifetime. Subscribe before readiness so cleanup cannot miss a close.
export async function startHolder() {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stdin.resume()"], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', resolve);
    closed.then(() => reject(new Error('owned holder exited before readiness')));
  });
  if (!Number.isInteger(child.pid) || child.pid <= 1) throw new Error('owned holder did not publish a valid PID');
  return {
    pid: child.pid,
    close() {
      child.stdin.end();
      return closed;
    },
  };
}
