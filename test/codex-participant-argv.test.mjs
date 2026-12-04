// PB-170: the participant argv, and the ORDER in it — 03-cli § The Codex holder.
// `includes(flag)` is green on the broken form, so every assertion is about position.
import { check } from './check.mjs';
import { PARTICIPANT_ARGV } from '../lib/codex-session.js';

const FLAG = '--dangerously-bypass-hook-trust';
const SUB = 'app-server';

{
  // One constant, so the holder's `spawn` and the driver's plan cannot drift apart.
  check(
    ': the argv is exactly the three tokens, in that order',
    JSON.stringify(PARTICIPANT_ARGV) === JSON.stringify([FLAG, SUB, '--stdio']),
    JSON.stringify(PARTICIPANT_ARGV),
  );
}
