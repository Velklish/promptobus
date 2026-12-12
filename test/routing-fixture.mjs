import { fixtureHome } from './home.mjs';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../dist/fs/atomic.js';
import { REGISTRY } from '../lib/drivers.js';

const home = fixtureHome();
const config = path.join(home, '.promptobus');
const state = path.join(config, 'model-routing');
const cache = path.join(state, 'cache.json');
mkdirSync(config);
mkdirSync(state);
const ownedState = realpathSync(state);
const checkedAt = new Date().toISOString();
const harnesses = {},
  account = {};
const extras = {
  claude: ['fixture/shared', 'sonnet', 'haiku', 'claude-next-9', 'claude-opus-5'],
  codex: ['fixture/shared', 'gpt-5.6-sol', 'gpt-5.4', 'gpt-6.1-sol', 'gpt-next-9'],
  cursor: ['gemini-3.8-high', 'grok-4.7-medium'],
  opencode: ['fixture/one', 'fixture/local', 'opencode-go/minimax-m3'],
};
for (const [id, names] of Object.entries(extras)) {
  const { defaultModel } = REGISTRY.drivers[id].options;
  const models = [...new Set([defaultModel, ...names])].map((model) => ({
    model,
    efforts: REGISTRY.drivers[id].options.effortLevels,
    ...((id === 'opencode' ? model === 'fixture/one' : model === defaultModel) ? { isDefault: true } : {}),
  }));
  harnesses[id] = {
    state: 'available',
    checkedAt,
    source: 'probe',
    message: 'fixture',
    reason: null,
    resetAt: null,
    models,
  };
  account[id] = { covered: true };
}
writeFileSync(cache, JSON.stringify({ schemaVersion: 2, takenAt: checkedAt, harnesses }), { flag: 'wx' });
writeFileSync(path.join(config, 'model-routing.json'), JSON.stringify({ schemaVersion: 2, account }), { flag: 'wx' });

export function seedDriver(id, model) {
  if (realpathSync(state) !== ownedState) throw new Error('Routing fixture directory changed');
  harnesses[id] = { ...harnesses.codex, models: [{ model, isDefault: true }] };
  writeFileAtomic(cache, JSON.stringify({ schemaVersion: 2, takenAt: checkedAt, harnesses }));
}
