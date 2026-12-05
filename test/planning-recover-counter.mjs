import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';

const engine = new URL('../dist/v1/engine.js', import.meta.url).href;
const event = 'promptobus-test-engine-recover';
const recoveries = new Map();

function recoveryKey(home) {
  try {
    return realpathSync(home);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return home;
  }
}

process.on(event, (home) => {
  const key = recoveryKey(home);
  recoveries.set(key, recoveryCount(key) + 1);
});

export function recoveryCount(home) {
  return recoveries.get(recoveryKey(home)) ?? 0;
}

const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== engine) return loaded;
    hook.deregister();
    const source = Buffer.from(loaded.source).toString('utf8');
    const entry = 'recover(task) {';
    if (!source.includes(entry)) throw new Error('recover instrumentation missed its entry');
    return {
      ...loaded,
      source: source.replace(entry, `${entry} process.emit(${JSON.stringify(event)}, normalizedHome);`),
    };
  },
});
