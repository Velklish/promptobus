import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';

export async function assertDriver(id, driver) {
  const { REGISTRY, driverByHarness, driverOf } = await import('../lib/drivers.js');
  assert.equal(driver.id, id);
  assert.equal(REGISTRY.drivers[id], driver);
  assert.equal(driverByHarness(id), driver);
  assert.equal(driverOf({ harness: id }), driver);
  assert.throws(() => driverOf({ harness: id + '-unknown' }), /is unknown — known:/);
  const capabilities = driver.capabilities;
  for (const key of [
    'spawn',
    'inspect',
    'stop',
    'denyTools',
    'mcpDenyTools',
    'systemPrompt',
    'sessionList',
    'enter',
    'approverLift',
  ]) {
    assert.equal(capabilities[key], true, id + ' ' + key);
  }
  assert.equal(capabilities.attach, false);
  assert.equal(capabilities.activation, 'push');
}

export function assertTraceCause(home, { traceFile, diagnoseTrace }, failure) {
  const address = 'worker:diagnose';
  const events = [{ kind: 'up' }, failure, { kind: 'turn', no: 1 }, { kind: 'later-red-verdict' }];
  writeFileSync(traceFile(home, address), events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  const diagnosis = diagnoseTrace(home, address);
  assert.ok(diagnosis.startsWith(`scenario errors for ${address} (the cause is usually here):`), diagnosis);
  assert.ok(diagnosis.includes(failure.kind), diagnosis);
  assert.match(diagnosis, /later-red-verdict/);
}

export function assertManagedWorker(worker, id) {
  assert.equal(worker?.harness, id);
  assert.equal(worker.mode, 'managed');
  assert.equal(worker.capabilities?.activation, 'push');
  assert.equal(worker.capabilities.sessionList, true);
}

export function assertSessionBinding(worker, file, nativeId) {
  assert.ok(nativeId, 'native session id missing');
  assert.equal(worker.metadata.sessionRecord, file);
  assert.equal(worker.metadata.sessionId, nativeId);
}

export function assertProvenance(record) {
  const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
  const { version } = JSON.parse(readFileSync(packagePath, 'utf8'));
  assert.match(record.provenance, /^promptobus copy: cli=/);
  for (const field of [
    'package=' + packagePath + '@' + version,
    'host=' + version,
    'participant=' + record.bin,
    'version=',
  ])
    assert.ok(record.provenance.includes(field), field + ' missing from ' + record.provenance);
  assert.equal(record.packagePath, packagePath);
  assert.equal(record.packageVersion, version);
  assert.equal(record.mechanismVersion, record.hostVersion);
  assert.equal(record.hostVersion, version);
  assert.equal(typeof record.mechanismPath, 'string');
}
