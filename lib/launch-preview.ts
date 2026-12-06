import { withGitPreview } from '../dist/git-preview.js';
import type { HostParticipantContextPlan, PromptobusHost } from '../dist/host.js';
import { withPlanningStore } from './store.js';
import { info, ok } from './util.js';

export type LaunchPreparationRequired = Extract<HostParticipantContextPlan, { status: 'preparation-required' }>;

export class LaunchPreparationNeeded extends Error {
  constructor(readonly plan: LaunchPreparationRequired) {
    super('Launch context requires preparation');
  }
}

export function previewLaunch<T>(
  host: PromptobusHost,
  work: () => Promise<T>,
  announce?: boolean,
): Promise<T | LaunchPreparationRequired>;
export function previewLaunch<T>(
  host: PromptobusHost,
  work: () => T,
  announce?: boolean,
): T | LaunchPreparationRequired;
export function previewLaunch<T>(host: PromptobusHost, work: () => T, announce = false) {
  function pending(error: unknown) {
    if (!(error instanceof LaunchPreparationNeeded)) throw error;
    if (announce) {
      for (const { source, ref } of error.plan.requirements)
        info(`preparation required: ${source} · unresolved ref: ${ref}`);
      ok('dry-run: nothing written to disk, participant not started');
    }
    return error.plan;
  }
  return withPlanningStore(host, () =>
    withGitPreview(() => {
      try {
        const result = work();
        return result instanceof Promise ? result.catch(pending) : result;
      } catch (error) {
        return pending(error);
      }
    }, process.env),
  );
}
