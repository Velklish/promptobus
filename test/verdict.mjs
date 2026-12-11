import { writeFileSync, writeSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

const params = new URL(import.meta.url).searchParams;
const skips = [];
let passed = 0;
let finished = false;
let legacy = [];

if (isMainThread && process.argv[1] === params.get('file')) {
  process.on('promptobus:checks', (results) => {
    legacy = results;
  });
  process.once('beforeExit', () => {
    finished = true;
  });
  process.once('exit', (code) => {
    for (const { name, outcome, reason } of legacy) {
      if (outcome === 'passed') passed++;
      if (outcome === 'skipped') skips.push([name, reason]);
    }
    if (!code && (!finished || (!passed && !skips.length))) {
      writeSync(
        2,
        '✖ abort: process exited with code 0 — notRun: ' + (finished ? 'no completed checks' : 'premature exit') + '\n',
      );
      process.exitCode = 1;
    }
    if (params.has('metadata')) writeFileSync(params.get('metadata'), JSON.stringify({ passed, skips }));
    else if (!code && !passed && skips.length) {
      writeSync(2, '✖ notRun: all checks skipped\n');
      process.exitCode = 1;
    }
  });
}

/** @public Node loads this export through --test-reporter. */
export default async function* verdict(events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary') passed += data.counts.passed;
    if ((type === 'test:pass' || type === 'test:fail') && (data.skip || data.todo)) {
      const reason = data.skip || data.todo;
      skips.push([data.name, reason === true ? 'no reason given' : reason]);
    }
  }
  yield '';
}
