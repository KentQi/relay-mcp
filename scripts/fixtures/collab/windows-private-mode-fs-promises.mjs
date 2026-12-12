// Windows does not expose POSIX permission bits. Collaboration-store tests use
// this facade so portable logic can run while Windows ACL behavior stays
// explicitly unverified.
import { lstat as realLstat } from 'node:fs/promises';

export * from 'node:fs/promises';

export const normalizeWindowsPrivateDirectory = (info) => {
  if (!info?.isDirectory?.() || (info.mode & 0o777) === 0o700) return info;
  return new Proxy(info, {
    get(target, property, receiver) {
      if (property === 'mode') return (target.mode & ~0o777) | 0o700;
      return Reflect.get(target, property, receiver);
    },
  });
};

export const lstat = async (...args) =>
  normalizeWindowsPrivateDirectory(await realLstat(...args));
