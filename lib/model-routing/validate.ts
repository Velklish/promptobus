import { pipelineVerdict } from '../../dist/pipeline.js';
import type { PromptobusHost } from '../../dist/index.js';
import { loadCatalog, readLayers } from './catalog.js';
export function validate({ host }: { host: PromptobusHost }) {
  const { findings, steps } = pipelineVerdict(host);
  const errors: { code: 'pipeline-invalid' | 'overlay-invalid'; message: string }[] = findings.map((f) => ({
    code: 'pipeline-invalid',
    message: f.line,
  }));
  let layers: ReturnType<typeof readLayers>['overlays'][number][] = [];
  try {
    layers = readLayers(host).overlays;
    if (!findings.length) loadCatalog({ host });
  } catch (e) {
    errors.unshift({ code: 'overlay-invalid', message: (e as Error).message });
  }
  return {
    ok: !errors.length,
    errors,
    layers: layers.map(({ id, path, present, writable }) => ({ id, path, present, writable })),
    warnings: [],
    pipeline: steps,
  };
}
