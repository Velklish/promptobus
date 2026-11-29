// Socket prefixes for the suite-run sweep in `test/run.mjs`. Not
// `*.test.mjs` — the runner takes only those from the directory, so
// this file is not in the run.
//
// The runner sweeps the harness temp root and `/tmp` using this list.
// Service fixture prefixes are separate and need ownership and exit proof.
//
// The list is hand-built in the shared sweep helper, like `SUITE_PREFIXES`. Completeness is
// watched by [tmpdir-sweep.test.mjs](tmpdir-sweep.test.mjs): every
// `makeSockPath('…')` and `makeSockDir('…')` literal in `test/` and
// `scripts/` must start with one of the entries. Without the check a
// new prefix would leak in silence — a live case: `ags-` in
// `promptobus-guard.test.mjs` was not in the gate literal.
export { SOCK_PREFIXES } from '../scripts/canary-runs.mjs';
