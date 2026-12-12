import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function spawnWaitingChild(release) {
  return spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import { existsSync } from "node:fs"; while (!existsSync(process.argv[1])) await new Promise(resolve => setTimeout(resolve, 10));',
      release,
    ],
    { stdio: 'ignore' },
  );
}

// Stay synchronous so the parent cannot reap an exited child before the observer sees it.
export function observeLifetime({ pid, birth }, args = [], env = process.env) {
  const observer = fileURLToPath(new URL('./process-lifetime-observer.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [observer, String(pid), birth, ...args], {
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.status !== 0)
    throw new Error(
      `lifetime observer for ${pid} exited ${result.status}, signal ${result.signal}: ${result.stderr?.slice(-500)}`,
      { cause: result.error },
    );
  return JSON.parse(result.stdout);
}

export async function refused(action, pattern) {
  try {
    await action();
    return false;
  } catch (error) {
    return !pattern || pattern.test(error.message);
  }
}

export const priorBirth = (birth) => {
  if (birth.startsWith('v2:linux:'))
    return birth.replace(/:(\d+)$/, (_, ticks) => `:${BigInt(ticks) > 0n ? BigInt(ticks) - 1n : 1n}`);
  if (!birth.startsWith('v2:darwin:utc-c:')) throw new Error('Owned shell fixture requires a comparable birth');
  const date = new Date(`${birth.slice('v2:darwin:utc-c:'.length)} GMT`);
  date.setUTCSeconds(date.getUTCSeconds() - 1);
  const [weekday, , month, year, time] = date.toUTCString().split(' ');
  return `v2:darwin:utc-c:${weekday.slice(0, -1)} ${month} ${date.getUTCDate()} ${time} ${year}`;
};
