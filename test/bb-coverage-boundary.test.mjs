// The BB worker and its evidence validator must agree on complete probe coverage.
import './home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceFile } from './source-files.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function requiresCoverageNow(text) {
  const names = text.includes('coverage.establishes') && text.includes('coverage.doesNotEstablish');
  const deferred = text.includes('so omit it') || text.includes('From the release that ships');
  return names && !deferred;
}

function validatorRequiresCoverage(source) {
  const at = source.indexOf("if (probe.status === 'complete')");
  const end = source.indexOf('const state = manifest.checks.treeState', at);
  if (at < 0 || end < 0) return false;
  const match = source
    .slice(at, end)
    .match(/coverage:\s*z\s*\.object\(\{[\s\S]*?\}\)\s*\.strict\(\)(?:\s*\.optional\s*\(\s*\))?/);
  if (!match) return false;
  return (
    match[0].includes('establishes:') && match[0].includes('doesNotEstablish:') && !/\.optional\s*\(/.test(match[0])
  );
}

test('BB worker text and the evidence validator agree that a complete probe requires coverage', () => {
  const prompt = readFileSync(sourceFile(path.join(ROOT, 'lib/prompts/bb.js')), 'utf8');
  assert.ok(requiresCoverageNow(prompt), 'worker prompt');
  assert.ok(requiresCoverageNow(read('integrations/bb/skills/promptobus-worker/SKILL.md')), 'worker skill');
  assert.ok(validatorRequiresCoverage(read('integrations/bb/review-evidence.ts')), 'evidence validator');
});
