import { closeSync, constants, fstatSync, openSync, statSync } from 'node:fs';

export type DirectoryIdentity = { dev: string; ino: string };

export function openInstallDirectory(file: string, expected: DirectoryIdentity) {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error('No physical directory anchor on this platform');
  const fd = openSync(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const held = fstatSync(fd, { bigint: true });
    const address = process.platform === 'darwin' ? `/.vol/${held.dev}/${held.ino}` : `/proc/self/fd/${fd}`;
    const current = statSync(address, { bigint: true });
    if (
      !held.isDirectory() ||
      held.ino <= 0n ||
      String(held.dev) !== expected.dev ||
      String(held.ino) !== expected.ino ||
      held.dev !== current.dev ||
      held.ino !== current.ino
    )
      throw new Error('Cannot bind the install directory ' + file);
    return { address, close: () => closeSync(fd) };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}
