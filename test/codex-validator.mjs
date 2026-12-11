import Ajv from 'ajv';

const formats = Object.fromEntries(
  ['int64', 'uint64', 'uint32', 'uint', 'double', 'int32', 'uint16'].map((name) => [name, true]),
);

export function codexValidator({ allErrors = true } = {}) {
  return new Ajv({ strict: false, allErrors, formats });
}
