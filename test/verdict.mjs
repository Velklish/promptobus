import { writeFileSync, writeSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

const IDLE_REPORT_MS = 5000;
const params = new URL(import.meta.url).searchParams;
const skips = [];
let counts;
let finishedAt;
let lastVerdictAt;
let lastName;
let unnamed = false;

if (isMainThread && process.argv[1] === params.get('file')) {
  process.on('beforeExit', () => {
    finishedAt = Date.now();
  });
  process.once('exit', (code) => {
    const passed = counts?.passed ?? 0;
    let why;
    if (counts?.cancelled) why = 'cancelled test';
    else if (finishedAt === undefined || code !== (counts?.failed ? 1 : 0)) why = 'premature exit';
    else if (unnamed) why = 'unnamed test';
    else if (!counts?.tests) why = 'no completed checks';
    else if (counts.skipped + counts.todo !== skips.length) why = 'incomplete skip report';
    if (why) {
      const last = lastName ? ' after ' + JSON.stringify(lastName) : '';
      writeSync(2, '✖ abort: process exited with code ' + code + last + ' — notRun: ' + why + '\n');
      if (!code) process.exitCode = 1;
    } else if (finishedAt - lastVerdictAt >= IDLE_REPORT_MS) {
      writeSync(1, '⏸ idle ' + ((finishedAt - lastVerdictAt) / 1000).toFixed(1) + ' s after the last verdict\n');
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
    if (type === 'test:summary') counts = data.counts;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    lastVerdictAt = Date.now();
    lastName = data.name;
    if (!lastName.trim() || lastName === '<anonymous>') unnamed = true;
    if (data.skip || data.todo) {
      const reason = data.skip || data.todo;
      skips.push([data.name, reason === true ? 'no reason given' : reason]);
    }
  }
  yield '';
}
