import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';

export function evidenceRow(text, header, key) {
  const tables = text.split(/\n\s*\n/).filter((block) => block.trimStart().startsWith('|'));
  const cells = (line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.replaceAll('`', '').trim().replace(/\s+/g, ' '));
  const matches = tables.map((table) => table.trim().split('\n')).filter(([line]) => cells(line)[0] === header[0]);
  assert.equal(matches.length, 1, header[0]);
  const [titles, separator, ...rows] = matches[0].map(cells);
  assert.deepEqual(titles, header);
  assert.equal(separator.length, header.length);
  assert.ok(separator.every((cell) => /^:?-+:?$/.test(cell)));
  const selected = rows.filter(([name]) => name === key);
  assert.equal(selected.length, 1, key);
  return selected[0].slice(1);
}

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
