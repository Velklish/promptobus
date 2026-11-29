import { realpathSync } from 'node:fs';
import { markRunOwner } from '../scripts/canary-runs.mjs';
import { makeSandbox } from './sandbox.mjs';

export function makeOwnedServiceSweepStand() {
  const directory = realpathSync(makeSandbox('promptobus-test-'));
  markRunOwner(directory);
  return directory;
}
