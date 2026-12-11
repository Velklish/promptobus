import type { ManagedRootOperations as RootOperations } from '../dist/index.js';
import type { LibDriver, LibLaunchPlan, LibPrepareContext } from './driver-runtime.js';
import type { RootHistory } from '../dist/index.js';
export type { RootHistory, RootScope } from '../dist/index.js';

export interface ManagedRootOperations extends Omit<RootOperations, 'prepare'> {
  prepare(
    context: Omit<LibPrepareContext, 'mcpConfigPath' | 'settingsPath'> & { home: string },
    history?: RootHistory,
  ): LibLaunchPlan;
}

export type RootDriver = LibDriver & {
  managedRoot: ManagedRootOperations;
  prepareRootLaunch: NonNullable<LibDriver['prepareRootLaunch']>;
};

export function supportsManagedRoot(driver: LibDriver): driver is RootDriver {
  const { spawn, inspect, stop, activation } = driver.capabilities;
  if (!spawn || !inspect || !stop || activation !== 'push') return false;
  const ops = driver.managedRoot;
  return [
    ops?.permission,
    ops?.prepare,
    ops?.verifyPublication,
    driver.prepareRootLaunch,
    driver.spawn,
    driver.stop,
    driver.activate,
    driver.inspect,
    driver.phrases.rootPreamble,
    driver.phrases.promptRulesFor,
  ].every((operation) => typeof operation === 'function');
}
