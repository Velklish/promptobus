import type { resolve } from './resolver.js';
export function render(d: ReturnType<typeof resolve>) {
  const lines = [];
  if (d.offer) lines.push('New model: ' + d.offer.tupleId + ' (requires consent)');
  lines.push('Selection: ' + (d.chosen?.tupleId ?? 'none') + ' — ' + d.reason + ' (' + d.prefer + ')');
  for (const c of d.candidates) {
    const s = c.stats;
    lines.push(
      c.tupleId +
        ' — ' +
        (c.excluded ??
          [
            s.scope,
            s.confirmed + ' confirmed',
            s.first + ' first',
            s.corrected + ' corrected',
            s.changes + ' changes',
            s.rejected + ' rejected',
            (s.seconds ?? 'unknown') + ' seconds',
            (s.tokens ?? 'unknown') + ' tokens',
            (c.used ?? 'unknown') + '% used',
          ].join(', ')),
    );
  }
  return [...lines, ...d.warnings.map((w) => w.message)].join('\n');
}
