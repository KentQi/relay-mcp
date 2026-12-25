// Windows does not expose POSIX permission bits. Collaboration-store tests use
// this facade so portable logic can run while Windows ACL behavior stays
// explicitly unverified.
import { realpathSync, statSync } from 'node:fs';
import {
  lstat as realLstat,
  open as realOpen,
} from 'node:fs/promises';
import path from 'node:path';

export * from 'node:fs/promises';

const isWindowsPath = (value) =>
  /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);

const nativePath = (left, right) =>
  isWindowsPath(left) || isWindowsPath(right) ? path.win32 : path.posix;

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

export const wrapWindowsStructuralDirectoryHandle = (
  handle,
  { directory = false } = {},
) => {
  if (!directory) return handle;
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'sync') {
        return async (...args) => {
          try {
            return await target.sync(...args);
          } catch (error) {
            // This models Win32 directory-handle durability limitations for
            // the structural fixture. File and non-EPERM errors stay visible.
            if (error?.code === 'EPERM') return undefined;
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

export const open = async (target, ...args) => {
  const handle = await realOpen(target, ...args);
  const info = await realLstat(target).catch(() => null);
  return wrapWindowsStructuralDirectoryHandle(handle, {
    directory: info?.isDirectory() === true,
  });
};

export const sameStructuralPath = (
  left,
  right,
  realpath = realpathSync.native,
) => {
  try {
    const leftReal = realpath(left);
    const rightReal = realpath(right);
    if (nativePath(leftReal, rightReal).relative(leftReal, rightReal) === '') {
      return true;
    }
  } catch {
    // Fall back to directory identity below.
  }
  try {
    const leftStat = statSync(left, { bigint: true });
    const rightStat = statSync(right, { bigint: true });
    return (
      leftStat.dev === rightStat.dev
      && leftStat.ino === rightStat.ino
      && leftStat.ino !== 0n
    );
  } catch {
    return false;
  }
};

export const relativeStructuralPath = (
  root,
  target,
  realpath = realpathSync.native,
) => {
  const rootReal = (() => {
    try {
      return realpath(root);
    } catch {
      return root;
    }
  })();
  const targetReal = (() => {
    try {
      return realpath(target);
    } catch {
      return target;
    }
  })();
  return nativePath(rootReal, targetReal).relative(rootReal, targetReal);
};
