import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The service uses 24 hex digits in the socket name and limits the canonical path to 100 bytes.
export function testSocketParent(
  prefix,
  socketName = '0'.repeat(24) + '.sock',
  temporary = process.env.PROMPTOBUS_TEST_SOCKET_PARENT || os.tmpdir(),
  fallback = '/tmp',
) {
  const tmp = realpathSync(temporary);
  if (process.platform === 'win32') return tmp;
  const socket = path.join(tmp, prefix + 'XXXXXX', socketName);
  return Buffer.byteLength(socket) <= 100 ? tmp : realpathSync(fallback);
}
