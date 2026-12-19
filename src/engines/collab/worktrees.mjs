import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  acquireRepoLock,
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  ensureDir,
  readFileSafe,
  sha256Hex,
  writeFileAtomic,
} from '../../util.mjs';
import { ensureGitignoreBaseline } from '../../config.mjs';
import { normalizeCollabWriteScope } from './contract.mjs';
import {
  isGitObjectId,
  readGitObjectFormat,
} from '../facts.mjs';
import { resolveRelayRoots } from '../worktree.mjs';
import {
  createCollabExecutionFence,
  preflightCollabExecutionFence,
} from './execution-fence.mjs';
import {
  LITERAL_GIT_ENV,
  trustedGitArgs,
  trustedGitEnvironment,
  trustedGitRun as gitRun,
} from './git.mjs';
import { validateCollabWrite } from './permissions.mjs';

const execFileAsync = promisify(execFile);
const COLLAB_ROOT = '.relay/collab';
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

const sameStringSet = (left, right) => {
  const leftValues = [...new Set(Array.isArray(left) ? left : [])].sort();
  const rightValues = [...new Set(Array.isArray(right) ? right : [])].sort();
  return leftValues.length === rightValues.length
    && leftValues.every((value, index) => value === rightValues[index]);
};
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CAPTURE_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_FILES = 2048;
const ARTIFACT_INPUT_MANIFEST = '.artifacts.json';

const failure = (status, code, message, details = null) => ({
  ok: false,
  status,
  code,
  message,
  details,
});

const success = (status, details = {}) => ({
  ok: true,
  status,
  ...details,
});

export const createCollabTurnCaptureAuthority = () => {
  const capabilities = new WeakMap();
  return {
    mint(facts) {
      const capability = Object.freeze({});
      capabilities.set(capability, structuredClone(facts));
      return capability;
    },
    read(capability) {
      if ((typeof capability !== 'object' && typeof capability !== 'function') || capability === null) {
        return null;
      }
      const facts = capabilities.get(capability);
      return facts ? structuredClone(facts) : null;
    },
  };
};

const safeId = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
const sha256 = (buffer) =>
  `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
const objectIdPattern = (objectFormat) =>
  objectFormat === 'sha256' ? '[0-9a-f]{64}' : '[0-9a-f]{40}';
const objectIdWidth = (objectFormat) => (objectFormat === 'sha256' ? 64 : 40);

const contained = (root, candidate, allowEqual = false) => {
  const relative = path.relative(root, candidate);
  return (
    (allowEqual && relative === '')
    || (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const ARTIFACT_READ_CAPABILITY = 'linux_proc_fd_dirfd_open';
const RESULT_RELEASE_CAPABILITY = 'linux_proc_fd_dirfd_release';

const artifactFileStatsCapability = (info) => {
  const unavailableFields = [];
  for (const field of [
    'dev',
    'ino',
    'mode',
    'nlink',
    'uid',
    'size',
    'birthtimeNs',
    'mtimeNs',
    'ctimeNs',
  ]) {
    if (typeof info?.[field] !== 'bigint') unavailableFields.push(field);
  }
  return unavailableFields;
};

const artifactFileCapabilityFailure = ({
  capability = ARTIFACT_READ_CAPABILITY,
  platform = process.platform,
  reason = 'linux_proc_fd_dirfd_open_required',
  unavailableFields = [],
} = {}) => failure(
  'capability_unavailable',
  'artifact_read_capability_unavailable',
  'dirfd-relative atomically-bound artifact reads are unavailable on this platform',
  {
    capability,
    platform,
    reason,
    ...(unavailableFields.length > 0 ? { unavailableFields } : {}),
  },
);

const artifactFileReadFailure = (error) => {
  if (error?.capabilityCode) {
    return failure(
      'paused',
      error.capabilityCode,
      error?.message || String(error),
    );
  }
  if (error?.artifactCode) {
    return failure(
      'paused',
      error.artifactCode,
      error?.message || String(error),
    );
  }
  if (error?.code === 'ENOENT') {
    return failure('not_found', 'artifact_not_found', 'artifact file does not exist');
  }
  if (error?.code === 'ELOOP') {
    return failure('paused', 'symlink_escape', error?.message || String(error));
  }
  if (error?.code === 'EACCES' || error?.code === 'EPERM') {
    return failure('paused', 'artifact_unreadable', 'artifact file is not readable');
  }
  return failure(
    'paused',
    'artifact_read_failed',
    error?.message || String(error),
  );
};

const sameArtifactFileIdentity = (left, right) => (
  Boolean(left && right)
  && left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeNs === right.birthtimeNs
);

const sameArtifactFileVersion = (left, right) => (
  sameArtifactFileIdentity(left, right)
  && left.mode === right.mode
  && left.nlink === right.nlink
  && left.uid === right.uid
  && left.size === right.size
  && left.mtimeNs === right.mtimeNs
  && left.ctimeNs === right.ctimeNs
);

const artifactIdentityFailure = (message) => Object.assign(
  new Error(message),
  { artifactCode: 'artifact_identity_changed' },
);

const capabilityUnavailableError = (message) => Object.assign(
  new Error(message),
  { capabilityUnavailable: true },
);

const directoryReadFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const artifactFileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const capabilityMethodError = (code, message) => Object.assign(
  new Error(message),
  {
    capabilityInvalid: true,
    capabilityCode: code,
  },
);

const assertSingleCapabilityChildName = (child) => {
  if (
    typeof child !== 'string'
    || child === ''
    || child === '.'
    || child === '..'
    || /[\\/\u0000]/.test(child)
    || path.posix.basename(child) !== child
    || path.win32.basename(child) !== child
  ) {
    throw capabilityMethodError(
      'result_release_child_name_invalid',
      'capability child must be a single basename',
    );
  }
};

const assertOwnedCapabilityHandle = (ownedHandles, handle, role) => {
  if (
    !handle
    || typeof handle !== 'object'
    || !ownedHandles.has(handle)
    || !Number.isInteger(handle.fd)
    || handle.fd < 0
  ) {
    throw capabilityMethodError(
      'result_release_parent_handle_invalid',
      `${role} is not an owned open capability handle`,
    );
  }
};

const guardDirfdCapabilityHandles = (capability) => {
  const ownedHandles = new WeakSet();
  const remember = (handle) => {
    ownedHandles.add(handle);
    return handle;
  };
  const guarded = {
    capability: capability.capability,
    platform: capability.platform,
    supported: capability.supported,
    unavailableReason: capability.unavailableReason,
    async ensureAvailable(...args) {
      return capability.ensureAvailable(...args);
    },
    async openRoot(...args) {
      return remember(await capability.openRoot(...args));
    },
    async openDirectoryAt(parentHandle, child, ...args) {
      assertOwnedCapabilityHandle(ownedHandles, parentHandle, 'directory parent handle');
      assertSingleCapabilityChildName(child);
      return remember(await capability.openDirectoryAt(parentHandle, child, ...args));
    },
    async openFileAt(parentHandle, child, ...args) {
      assertOwnedCapabilityHandle(ownedHandles, parentHandle, 'file parent handle');
      assertSingleCapabilityChildName(child);
      return remember(await capability.openFileAt(parentHandle, child, ...args));
    },
    async descriptorPath(handle) {
      assertOwnedCapabilityHandle(ownedHandles, handle, 'descriptor handle');
      return capability.descriptorPath(handle);
    },
  };
  if (typeof capability.removeDirectoryAt === 'function') {
    guarded.removeDirectoryAt = async (parentHandle, child) => {
      assertOwnedCapabilityHandle(
        ownedHandles,
        parentHandle,
        'directory-removal parent handle',
      );
      assertSingleCapabilityChildName(child);
      return capability.removeDirectoryAt(parentHandle, child);
    };
  }
  return Object.freeze(guarded);
};

const createLinuxProcFdArtifactReadCapability = (
  capability = ARTIFACT_READ_CAPABILITY,
) => {
  const supported = process.platform === 'linux';
  const procFdRoot = '/proc/self/fd';
  const ownedHandles = new WeakSet();
  const unavailableReason = supported
    ? null
    : 'linux_proc_fd_dirfd_open_required';
  const remember = (handle) => {
    ownedHandles.add(handle);
    return handle;
  };
  const anchoredTarget = (parentHandle, child) => {
    assertOwnedCapabilityHandle(ownedHandles, parentHandle, 'procfs parent handle');
    assertSingleCapabilityChildName(child);
    return path.join(procFdRoot, String(parentHandle.fd), child);
  };
  const runAnchored = async (parentHandle, child, operation) => {
    try {
      return await operation(anchoredTarget(parentHandle, child));
    } catch (error) {
      if (
        ['ENOTDIR', 'ENOSYS', 'ENOTSUP'].includes(error?.code)
        || (
          error?.code === 'ENOENT'
          && !existsSync(path.join(procFdRoot, String(parentHandle.fd)))
        )
      ) {
        throw capabilityUnavailableError(
          'procfs does not provide dirfd-relative artifact opens',
        );
      }
      throw error;
    }
  };
  const openAnchored = (parentHandle, child, flags) => (
    runAnchored(
      parentHandle,
      child,
      async (target) => remember(await open(target, flags)),
    )
  );
  return Object.freeze({
    capability,
    platform: process.platform,
    supported,
    unavailableReason,
    async ensureAvailable() {
      if (!supported) {
        return artifactFileCapabilityFailure({
          capability,
          platform: process.platform,
          reason: unavailableReason,
        });
      }
      try {
        const info = await stat(procFdRoot, { bigint: true });
        if (!info.isDirectory()) {
          throw capabilityUnavailableError('procfs file descriptor namespace is unavailable');
        }
        return success('available');
      } catch {
        return artifactFileCapabilityFailure({
          capability,
          platform: process.platform,
          reason: 'proc_self_fd_unavailable',
        });
      }
    },
    async openRoot(target, flags) {
      return remember(await open(target, flags));
    },
    openDirectoryAt(parentHandle, child, flags) {
      return openAnchored(parentHandle, child, flags);
    },
    openFileAt(parentHandle, child, flags) {
      return openAnchored(parentHandle, child, flags);
    },
    removeDirectoryAt(parentHandle, child) {
      return runAnchored(
        parentHandle,
        child,
        (target) => rmdir(target),
      );
    },
    async descriptorPath(handle) {
      assertOwnedCapabilityHandle(ownedHandles, handle, 'procfs descriptor handle');
      try {
        return await readlink(path.join(procFdRoot, String(handle.fd)));
      } catch {
        throw capabilityUnavailableError(
          'procfs cannot resolve the opened artifact descriptor',
        );
      }
    },
  });
};

const defaultArtifactReadCapability = createLinuxProcFdArtifactReadCapability();
const defaultResultReleaseCapability = createLinuxProcFdArtifactReadCapability(
  RESULT_RELEASE_CAPABILITY,
);

const capabilityHasRequiredMethods = (capability) => (
  capability
  && typeof capability === 'object'
  && typeof capability.ensureAvailable === 'function'
  && typeof capability.openRoot === 'function'
  && typeof capability.openDirectoryAt === 'function'
  && typeof capability.openFileAt === 'function'
  && typeof capability.descriptorPath === 'function'
);

const resultReleaseCapabilityHasRequiredMethods = (capability) => (
  capabilityHasRequiredMethods(capability)
  && typeof capability.removeDirectoryAt === 'function'
);

const resultReleaseCapabilityFailure = ({
  platform = process.platform,
  reason = 'linux_proc_fd_dirfd_open_required',
  unavailableFields = [],
} = {}) => failure(
  'capability_unavailable',
  'result_release_capability_unavailable',
  'identity-bound result workspace release is unavailable on this platform',
  {
    capability: RESULT_RELEASE_CAPABILITY,
    platform,
    reason,
    ...(unavailableFields.length > 0 ? { unavailableFields } : {}),
  },
);

const ensureResultReleaseCapability = async (capability) => {
  if (!resultReleaseCapabilityHasRequiredMethods(capability)) {
    return resultReleaseCapabilityFailure({
      reason: 'result_release_capability_invalid',
    });
  }
  if (capability.supported !== true) {
    return resultReleaseCapabilityFailure({
      platform: capability.platform || process.platform,
      reason: capability.unavailableReason || 'linux_proc_fd_dirfd_open_required',
    });
  }
  if (
    typeof process.getuid !== 'function'
    || !Number.isInteger(constants.O_DIRECTORY)
    || constants.O_DIRECTORY === 0
    || !Number.isInteger(constants.O_NOFOLLOW)
    || constants.O_NOFOLLOW === 0
  ) {
    const unavailableFields = [];
    if (typeof process.getuid !== 'function') unavailableFields.push('uid');
    if (!Number.isInteger(constants.O_DIRECTORY) || constants.O_DIRECTORY === 0) {
      unavailableFields.push('O_DIRECTORY');
    }
    if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
      unavailableFields.push('O_NOFOLLOW');
    }
    return resultReleaseCapabilityFailure({
      platform: capability.platform || process.platform,
      reason: 'identity_primitives_unavailable',
      unavailableFields,
    });
  }
  const available = await capability.ensureAvailable();
  if (!available.ok) {
    return resultReleaseCapabilityFailure({
      platform: capability.platform || process.platform,
      reason: available.details?.reason || 'result_release_capability_unavailable',
    });
  }
  return success('available');
};

const verifyOpenedArtifactDirectory = async ({
  handle,
  expectedOwner,
  expectedPath,
  capability,
}) => {
  const info = await handle.stat({ bigint: true });
  const unavailableFields = artifactFileStatsCapability(info);
  if (unavailableFields.length > 0) {
    const error = capabilityUnavailableError('artifact directory identity fields are unavailable');
    error.unavailableFields = unavailableFields;
    throw error;
  }
  if (!info.isDirectory()) {
    throw artifactIdentityFailure('artifact parent is not a directory');
  }
  if (info.uid !== expectedOwner) {
    throw artifactIdentityFailure('artifact parent is owned by another principal');
  }
  const descriptorPath = path.resolve(String(await capability.descriptorPath(handle)));
  if (descriptorPath !== expectedPath) {
    throw artifactIdentityFailure('artifact parent descriptor does not match the trusted path');
  }
  return { handle, info, expectedPath };
};

const assertOpenedArtifactHandleIdentity = async ({
  entry,
  expectedOwner,
  capability,
  file = false,
  initialInfo = null,
}) => {
  const info = await entry.handle.stat({ bigint: true });
  if (
    !sameArtifactFileIdentity(entry.info, info)
    || info.uid !== expectedOwner
    || (file ? !info.isFile() || info.nlink !== 1n : !info.isDirectory())
  ) {
    throw artifactIdentityFailure('opened artifact authority changed during read');
  }
  if (file && !sameArtifactFileVersion(initialInfo, info)) {
    throw artifactIdentityFailure('artifact file changed while its bytes were read');
  }
  const descriptorPath = path.resolve(String(await capability.descriptorPath(entry.handle)));
  if (descriptorPath !== entry.expectedPath) {
    throw artifactIdentityFailure('artifact descriptor path changed during read');
  }
};

const readBoundedFileHandle = async ({
  handle,
  info,
  label,
  maxBytes,
  expectedSize = null,
}) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return failure('paused', 'artifact_too_large', `${label} has no safe read limit`);
  }
  if (info.size < 0n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return failure('paused', 'artifact_too_large', `${label} has an unsafe byte size`);
  }
  const expected = expectedSize === null ? Number(info.size) : expectedSize;
  if (!Number.isSafeInteger(expected) || expected < 0) {
    return failure('paused', 'artifact_size_mismatch', `${label} has an invalid expected size`);
  }
  if (expected > maxBytes) {
    return failure(
      'paused',
      'artifact_too_large',
      `${label} exceeds the ${maxBytes}-byte read limit`,
    );
  }

  const readLimit = expected + 1;
  const chunks = [];
  let total = 0;
  while (total < readLimit) {
    const requested = Math.min(64 * 1024, readLimit - total);
    const buffer = Buffer.allocUnsafe(requested);
    const { bytesRead } = await handle.read(buffer, 0, requested, total);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
    if (total > expected) {
      return failure(
        'paused',
        'artifact_size_mismatch',
        `${label} grew beyond its expected ${expected}-byte size`,
      );
    }
  }
  if (total !== expected) {
    return failure(
      'paused',
      'artifact_size_mismatch',
      `${label} no longer has its expected ${expected}-byte size`,
    );
  }
  return success('read', {
    bytes: Buffer.concat(chunks, total),
  });
};

const readVerifiedArtifactFile = async ({
  root,
  relative,
  label,
  maxBytes,
  expectedSize = null,
  expectedMode = null,
  capability = defaultArtifactReadCapability,
}) => {
  if (!capabilityHasRequiredMethods(capability)) {
    return artifactFileCapabilityFailure({
      reason: 'artifact_read_capability_invalid',
    });
  }
  if (capability.supported !== true) {
    return artifactFileCapabilityFailure({
      platform: capability.platform || process.platform,
      reason: capability.unavailableReason || 'linux_proc_fd_dirfd_open_required',
    });
  }
  if (
    typeof process.getuid !== 'function'
    || !Number.isInteger(constants.O_DIRECTORY)
    || constants.O_DIRECTORY === 0
    || !Number.isInteger(constants.O_NOFOLLOW)
    || constants.O_NOFOLLOW === 0
  ) {
    const unavailableFields = [];
    if (typeof process.getuid !== 'function') unavailableFields.push('uid');
    if (!Number.isInteger(constants.O_DIRECTORY) || constants.O_DIRECTORY === 0) {
      unavailableFields.push('O_DIRECTORY');
    }
    if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
      unavailableFields.push('O_NOFOLLOW');
    }
    return artifactFileCapabilityFailure({
      platform: capability.platform || process.platform,
      reason: 'identity_primitives_unavailable',
      unavailableFields,
    });
  }
  const available = await capability.ensureAvailable();
  if (!available.ok) return available;

  const absolute = path.resolve(root, ...relative.split('/'));
  if (!contained(root, absolute)) {
    return failure('paused', 'path_escape', `${label} escapes its trusted root`);
  }

  const directories = [];
  let fileHandle = null;
  try {
    const expectedOwner = BigInt(process.getuid());
    const rootReal = await realpath(root);
    const expectedLeaf = path.resolve(rootReal, ...relative.split('/'));
    const rootHandle = await capability.openRoot(rootReal, directoryReadFlags);
    try {
      directories.push(await verifyOpenedArtifactDirectory({
        handle: rootHandle,
        expectedOwner,
        expectedPath: rootReal,
        capability,
      }));
    } catch (error) {
      await rootHandle.close().catch(() => {});
      throw error;
    }

    let parentHandle = rootHandle;
    let current = rootReal;
    const segments = relative.split('/');
    for (const segment of segments.slice(0, -1)) {
      current = path.join(current, segment);
      const childHandle = await capability.openDirectoryAt(
        parentHandle,
        segment,
        directoryReadFlags,
      );
      try {
        parentHandle = childHandle;
        directories.push(await verifyOpenedArtifactDirectory({
          handle: parentHandle,
          expectedOwner,
          expectedPath: current,
          capability,
        }));
      } catch (error) {
        await childHandle.close().catch(() => {});
        throw error;
      }
    }

    fileHandle = await capability.openFileAt(
      parentHandle,
      segments.at(-1),
      artifactFileReadFlags,
    );
    const openedInfo = await fileHandle.stat({ bigint: true });
    const unavailableFields = artifactFileStatsCapability(openedInfo);
    if (unavailableFields.length > 0) {
      return artifactFileCapabilityFailure({
        platform: capability.platform || process.platform,
        reason: 'file_identity_primitives_unavailable',
        unavailableFields,
      });
    }
    if (openedInfo.isSymbolicLink() || !openedInfo.isFile()) {
      return failure('paused', 'artifact_kind_mismatch', `${label} is not a regular file`);
    }
    if (openedInfo.uid !== expectedOwner) {
      return failure('paused', 'artifact_owner_mismatch', `${label} is owned by another principal`);
    }
    if (openedInfo.nlink !== 1n) {
      return failure(
        'paused',
        'hardlink_target',
        'artifact has multiple hard links and may alias content outside the node workspace',
      );
    }
    if (expectedSize !== null && openedInfo.size !== BigInt(expectedSize)) {
      return failure('paused', 'artifact_size_mismatch', `${label} size changed`);
    }
    if (openedInfo.size > BigInt(maxBytes)) {
      return failure(
        'paused',
        'artifact_too_large',
        `${label} exceeds the ${maxBytes}-byte registration limit`,
      );
    }
    if (
      expectedMode !== null
      && Number(openedInfo.mode & 0o777n) !== expectedMode
    ) {
      return failure('paused', 'artifact_mode_mismatch', `${label} permissions changed`);
    }
    const fileDescriptorPath = path.resolve(
      String(await capability.descriptorPath(fileHandle)),
    );
    if (
      fileDescriptorPath !== expectedLeaf
      || !contained(rootReal, fileDescriptorPath)
    ) {
      return failure(
        'paused',
        'artifact_identity_changed',
        `${label} descriptor does not identify the trusted artifact path`,
      );
    }
    const fileEntry = {
      handle: fileHandle,
      info: openedInfo,
      expectedPath: expectedLeaf,
    };

    const bounded = await readBoundedFileHandle({
      handle: fileHandle,
      info: openedInfo,
      label,
      maxBytes,
      expectedSize: expectedSize === null ? Number(openedInfo.size) : expectedSize,
    });
    if (!bounded.ok) return bounded;
    const { bytes } = bounded;
    await assertOpenedArtifactHandleIdentity({
      entry: fileEntry,
      expectedOwner,
      capability,
      file: true,
      initialInfo: openedInfo,
    });
    if (bytes.length !== Number(openedInfo.size) || bytes.length > maxBytes) {
      return failure('paused', 'artifact_size_mismatch', `${label} size changed during read`);
    }
    for (const directory of directories) {
      await assertOpenedArtifactHandleIdentity({
        entry: directory,
        expectedOwner,
        capability,
      });
    }
    return success('read', {
      bytes,
      info: openedInfo,
      path: fileDescriptorPath,
    });
  } catch (error) {
    if (error?.capabilityUnavailable) {
      return artifactFileCapabilityFailure({
        platform: capability.platform || process.platform,
        reason: 'linux_proc_fd_dirfd_open_failed_declared_available',
      });
    }
    return artifactFileReadFailure(error);
  } finally {
    await fileHandle?.close().catch(() => {});
    for (const directory of directories.reverse()) {
      await directory.handle.close().catch(() => {});
    }
  }
};

const relativePath = (value) => {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const portable = value.trim().replaceAll('\\', '/');
  if (
    portable.startsWith('/')
    || portable === '~'
    || portable.startsWith('~/')
    || /^[A-Za-z]:\//.test(portable)
  ) {
    return null;
  }
  const segments = portable.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
};

const readJsonState = async (target, fallback) => {
  await assertNotSymlinkFile(target, 'collaboration runtime state');
  const raw = await readFileSafe(target, null, { onlyMissing: true });
  if (raw == null) {
    return {
      state: structuredClone(fallback),
      hash: sha256Hex(''),
    };
  }
  try {
    const parsed = JSON.parse(raw);
    const collection = fallback.worktrees ? 'worktrees' : 'artifacts';
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.version !== 1
      || parsed.runId !== fallback.runId
      || !Array.isArray(parsed[collection])
    ) {
      throw new Error('shape mismatch');
    }
    return {
      state: parsed,
      hash: sha256Hex(raw),
    };
  } catch {
    throw new Error(`collaboration runtime state is corrupt: ${target}`);
  }
};

const writeJsonState = async (target, value, { expectedHash = null } = {}) => {
  await assertNotSymlinkFile(target, 'collaboration runtime state');
  await ensureDir(path.dirname(target));
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await writeFileAtomic(
    target,
    serialized,
    {
      label: path.basename(target),
      mode: 0o600,
      expectedHash,
    },
  );
  return sha256Hex(serialized);
};

const readRuntimeState = async (target, fallback) => {
  try {
    return success('read', await readJsonState(target, fallback));
  } catch (error) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      error?.message || String(error),
    );
  }
};

const runtimePaths = (controlRoot, runId) => {
  const base = path.join(controlRoot, ...COLLAB_ROOT.split('/'), runId);
  return {
    base,
    worktrees: path.join(base, 'worktrees.json'),
    artifacts: path.join(base, 'artifacts.json'),
    artifactBytes: path.join(base, 'artifact-bytes'),
    checkouts: path.join(base, 'worktrees'),
    inputs: path.join(base, 'inputs'),
    results: path.join(base, 'results'),
  };
};

const durableFileArtifactRelative = (runId, artifactId) =>
  path.posix.join(COLLAB_ROOT, runId, 'artifact-bytes', `${artifactId}.blob`);

const durableFileArtifactMetadata = (runId, artifactId, bytes, digest) => ({
  version: 1,
  path: durableFileArtifactRelative(runId, artifactId),
  bytes: bytes.length,
  sha256: digest,
});

const readDurableFileArtifact = async ({
  root,
  artifact,
  capability = defaultArtifactReadCapability,
  expectedMode = 0o400,
}) => {
  const durable = artifact?.durableBytes;
  if (durable === undefined) return success('missing', { present: false });
  if (Number.isSafeInteger(durable?.bytes) && durable.bytes > MAX_ARTIFACT_BYTES) {
    return failure(
      'paused',
      'artifact_too_large',
      `durable file artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
    );
  }
  if (
    !durable
    || durable.version !== 1
    || durable.path !== durableFileArtifactRelative(artifact.runId, artifact.artifactId)
    || !Number.isSafeInteger(durable.bytes)
    || durable.bytes < 0
    || !/^sha256:[0-9a-f]{64}$/.test(String(durable.sha256 || ''))
    || durable.sha256 !== artifact.sha256
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'durable file artifact metadata is invalid',
    );
  }
  const verified = await readVerifiedArtifactFile({
    root,
    relative: durable.path,
    label: 'durable file artifact',
    maxBytes: durable.bytes,
    expectedSize: durable.bytes,
    expectedMode,
    capability,
  });
  if (!verified.ok) {
    if (verified.code === 'artifact_read_capability_unavailable') return verified;
    if (verified.code === 'path_escape' || verified.code === 'symlink_escape') {
      return verified;
    }
    if (
      [
        'artifact_kind_mismatch',
        'artifact_owner_mismatch',
        'hardlink_target',
        'artifact_not_found',
        'artifact_identity_changed',
      ].includes(verified.code)
    ) {
      return failure(
        'paused',
        'artifact_bytes_missing',
        'durable file artifact is missing or aliased',
      );
    }
    return failure(
      'paused',
      'artifact_bytes_mismatch',
      'durable file artifact bytes changed',
    );
  }
  const { bytes } = verified;
  if (!bytes || sha256(bytes) !== durable.sha256) {
    return failure('paused', 'artifact_bytes_mismatch', 'durable file artifact bytes changed');
  }
  return success('ready', {
    present: true,
    path: verified.path,
    bytes,
  });
};

const inspectDurableFileArtifactForRelease = async ({
  root,
  artifact,
  capability,
}) => {
  const durable = artifact?.durableBytes;
  if (durable === undefined) return success('missing', { present: false });
  if (Number.isSafeInteger(durable?.bytes) && durable.bytes > MAX_ARTIFACT_BYTES) {
    return failure(
      'paused',
      'artifact_too_large',
      `durable file artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
    );
  }
  if (
    !durable
    || durable.version !== 1
    || durable.path !== durableFileArtifactRelative(artifact.runId, artifact.artifactId)
    || !Number.isSafeInteger(durable.bytes)
    || durable.bytes < 0
    || !/^sha256:[0-9a-f]{64}$/.test(String(durable.sha256 || ''))
    || durable.sha256 !== artifact.sha256
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'durable file artifact metadata is invalid',
    );
  }
  const verified = await readDurableFileArtifact({
    root,
    artifact,
    capability,
    expectedMode: null,
  });
  if (!verified.ok) {
    if (verified.code === 'artifact_read_capability_unavailable') {
      return resultReleaseCapabilityFailure({
        platform: verified.details?.platform || capability.platform || process.platform,
        reason: verified.details?.reason || 'linux_proc_fd_dirfd_open_required',
      });
    }
    if (verified.code === 'artifact_bytes_mismatch') {
      return failure(
        'paused',
        'artifact_hash_mismatch',
        'durable file artifact bytes changed',
      );
    }
    return verified;
  }
  if (!verified.present) {
    return failure(
      'paused',
      'artifact_bytes_missing',
      'durable file artifact is missing',
    );
  }
  return success('available', {
    present: true,
    bytes: durable.bytes,
  });
};

const persistDurableFileArtifact = async ({
  root,
  runId,
  artifactId,
  bytes,
  digest,
  capability = defaultArtifactReadCapability,
}) => {
  const relative = durableFileArtifactRelative(runId, artifactId);
  const absolute = path.resolve(root, ...relative.split('/'));
  if (!contained(root, absolute)) {
    return failure('paused', 'path_escape', 'durable file artifact escapes the repository');
  }
  try {
    await assertNoSymlinkComponents(root, path.posix.dirname(relative), 'durable file artifact');
  } catch (error) {
    return failure('paused', 'symlink_escape', error?.message || String(error));
  }
  await ensureDir(path.dirname(absolute));
  const existing = await readVerifiedArtifactFile({
    root,
    relative,
    label: 'durable file artifact',
    maxBytes: MAX_ARTIFACT_BYTES,
    expectedMode: 0o400,
    capability,
  });
  if (!existing.ok && existing.code !== 'artifact_not_found') {
    if (existing.code === 'artifact_read_capability_unavailable') return existing;
    return failure(
      'paused',
      'artifact_bytes_mismatch',
      'durable file artifact could not be revalidated',
    );
  }
  if (existing.ok) {
    if (!existing.bytes.equals(bytes)) {
      return failure('paused', 'artifact_hash_mismatch', 'durable file artifact collides with different bytes');
    }
  } else {
    await writeFileAtomic(absolute, bytes, {
      label: 'durable collaboration file artifact',
      mode: 0o400,
    });
  }
  const durable = durableFileArtifactMetadata(runId, artifactId, bytes, digest);
  const checked = await readDurableFileArtifact({
    root,
    artifact: {
      runId,
      artifactId,
      sha256: digest,
      durableBytes: durable,
    },
    capability,
  });
  if (!checked.ok) return checked;
  return success('stored', { durableBytes: durable });
};

const assertRuntimeRoot = async (controlRoot, runId) => {
  await assertNoSymlinkComponents(
    controlRoot,
    `${COLLAB_ROOT}/${runId}`,
    'collaboration runtime',
  );
};

const ensureRuntimeIgnored = async (controlRoot) => {
  try {
    await ensureGitignoreBaseline(controlRoot, [`${COLLAB_ROOT}/`]);
    return success('ready');
  } catch (error) {
    return failure(
      'paused',
      'gitignore_guard_failed',
      error?.message || String(error),
    );
  }
};

const emptyWorktreeState = (runId) => ({ version: 1, runId, worktrees: [] });
const emptyArtifactState = (runId) => ({ version: 1, runId, artifacts: [] });

const userStatusSnapshot = async (controlRoot) => {
  const status = await gitRun(
    controlRoot,
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    '-uall',
    '--ignored=matching',
  );
  if (!status.ok) {
    return failure(
      'paused',
      'user_state_unavailable',
      status.stderr || status.stdout || 'cannot capture user change state',
    );
  }
  const text = status.stdout
    .split('\n')
    .filter(Boolean)
    .filter((line) => {
      const changed = line.slice(3).replace(/^"|"$/g, '');
      return changed !== '.relay' && !changed.startsWith('.relay/');
    })
    .join('\n');
  return success('ready', {
    text,
    sha256: sha256(Buffer.from(text, 'utf8')),
  });
};

const gitOutput = async (cwd, object, filePath) => {
  try {
    const environment = trustedGitEnvironment();
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        cwd,
        ...await trustedGitArgs(cwd, { env: environment, discoverFilters: false }),
        'show',
        `${object}:${filePath}`,
      ],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARTIFACT_BYTES,
        env: environment,
      },
    );
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch (error) {
    return null;
  }
};

const artifactIdentity = (artifact) =>
  `artifact-${createHash('sha256')
    .update(JSON.stringify({
      runId: artifact.runId,
      nodeId: artifact.nodeId,
      turnId: artifact.turnId,
      ref: Object.fromEntries(
        Object.entries(artifact.ref || {}).filter(([key]) => key !== 'durableRef'),
      ),
    }))
    .digest('hex')
    .slice(0, 24)}`;

const normalizeExpectedDigest = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') return '';
  return value.trim().startsWith('sha256:') ? value.trim() : `sha256:${value.trim()}`;
};

const treeManifest = async (root, tree, env = {}) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'git_tree_unreadable', 'Git object format is unavailable');
  }
  const environment = trustedGitEnvironment(env, { literalLast: true });
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        root,
        ...await trustedGitArgs(root, { env: environment, discoverFilters: false }),
        'ls-tree',
        '-r',
        '-l',
        '-z',
        '--full-tree',
        tree,
      ],
      {
        encoding: 'buffer',
        timeout: 8000,
        maxBuffer: MAX_INPUT_BYTES,
        env: environment,
      },
    );
    const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    const validated = validateTreeManifest(bytes, objectFormat);
    if (!validated.ok) return validated;
    return success('read', {
      bytes,
      sha256: sha256(bytes),
    });
  } catch (error) {
    return failure(
      'paused',
      'git_tree_unreadable',
      `Git tree manifest is unreadable: exit=${error?.code ?? 'unknown'} bytes=${
        Buffer.byteLength(String(error?.stderr || error?.stdout || ''))
      }`,
    );
  }
};

const gitBuffer = async (root, args, env = {}) => {
  const environment = trustedGitEnvironment(env);
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      root,
      ...await trustedGitArgs(root, { env: environment }),
      ...args,
    ], {
      encoding: 'buffer',
      timeout: 8000,
      maxBuffer: MAX_CAPTURE_TOTAL_BYTES + (4 * 1024 * 1024),
      env: environment,
    });
    return { ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
  } catch (error) {
    return {
      ok: false,
      stdout: Buffer.from(error?.stdout || ''),
      stderr: Buffer.from(error?.stderr || ''),
      code: error?.code || null,
    };
  }
};

const exactGitPath = (bytes) => {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  const value = bytes.toString('utf8');
  if (!Buffer.from(value, 'utf8').equals(bytes)) return null;
  if (
    value !== value.trim()
    || /[\u0000-\u001f\u007f\\]/.test(value)
    || value.startsWith('/')
    || value.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return null;
  }
  return value;
};

const splitNullBuffer = (value) => {
  const records = [];
  let start = 0;
  for (;;) {
    const end = value.indexOf(0, start);
    if (end < 0) {
      if (start !== value.length) return null;
      return records;
    }
    records.push(value.subarray(start, end));
    start = end + 1;
  }
};

const validateTreeManifest = (bytes, objectFormat) => {
  const records = splitNullBuffer(bytes);
  if (!records || records.length > MAX_CAPTURE_FILES) {
    return failure('paused', 'capture_file_count_exceeded', 'captured tree exceeds the file count or NUL layout budget');
  }
  let totalBytes = 0;
  for (const record of records) {
    const tab = record.indexOf(0x09);
    const header = tab < 0 ? '' : record.subarray(0, tab).toString('ascii');
    const match = header.match(new RegExp(
      `^([0-7]{6}) ([a-z]+) (${objectIdPattern(objectFormat)}) +(\\d+|-)$`,
    ));
    const value = tab < 0 ? null : exactGitPath(record.subarray(tab + 1));
    if (!match || !value || match[2] !== 'blob' || !['100644', '100755'].includes(match[1])) {
      return failure(
        'paused',
        'invalid_git_tree_entry',
        'captured tree contains a non-regular mode, non-blob type, or non-identical Git path',
      );
    }
    const size = Number(match[4]);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CAPTURE_FILE_BYTES) {
      return failure('paused', 'capture_file_too_large', `captured blob exceeds the byte budget: ${value}`);
    }
    totalBytes += size;
    if (totalBytes > MAX_CAPTURE_TOTAL_BYTES) {
      return failure('paused', 'capture_total_bytes_exceeded', 'captured tree exceeds the total byte budget');
    }
  }
  return success('validated');
};

const parseGitStatus = (output) => {
  const records = splitNullBuffer(output);
  if (!records) return failure('paused', 'git_status_invalid', 'Git status output did not end at a NUL boundary');
  const entries = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) return failure('paused', 'git_status_invalid', 'Git status returned a truncated NUL record');
    const code = record.subarray(0, 2).toString('ascii');
    const value = exactGitPath(record.subarray(3));
    if (!value) return failure('paused', 'invalid_git_path', 'Git path bytes are not an exact portable repository path');
    const entry = { code, path: value };
    entries.push(entry);
    if (code.includes('R') || code.includes('C')) {
      index += 1;
      const original = index < records.length ? exactGitPath(records[index]) : null;
      if (!original) return failure('paused', 'invalid_git_path', 'Git rename source path is invalid');
      entry.originalPath = original;
      entries.push({ code, path: original, renameSource: true });
    }
  }
  return success('ready', { entries });
};

const snapshotCapturePaths = async (workspace, entries) => {
  const snapshots = new Map();
  let totalBytes = 0;
  const changed = entries.filter((entry) => entry.code !== '!!');
  if (changed.length > MAX_CAPTURE_FILES) {
    return failure('paused', 'capture_file_count_exceeded', 'writer changed too many files for one capture');
  }
  for (const entry of changed) {
    const absolute = path.resolve(workspace, ...entry.path.split('/'));
    if (!contained(workspace, absolute)) {
      return failure('paused', 'path_escape', 'capture path escapes its writer workspace');
    }
    const before = await lstat(absolute).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!before) {
      snapshots.set(entry.path, { missing: true });
      continue;
    }
    if (before.isSymbolicLink()) {
      return failure('paused', 'symlink_escape', `capture path is a symbolic link: ${entry.path}`);
    }
    if (!before.isFile()) {
      return failure('paused', 'invalid_worktree_change', `capture path is not a regular file: ${entry.path}`);
    }
    if (before.nlink > 1) {
      return failure('paused', 'hardlink_target', `capture path has multiple hard links: ${entry.path}`);
    }
    if (before.size > MAX_CAPTURE_FILE_BYTES) {
      return failure('paused', 'capture_file_too_large', `capture file exceeds the byte budget: ${entry.path}`);
    }
    totalBytes += before.size;
    if (totalBytes > MAX_CAPTURE_TOTAL_BYTES) {
      return failure('paused', 'capture_total_bytes_exceeded', 'writer output exceeds the total capture byte budget');
    }
    const bytes = await readFile(absolute);
    const after = await lstat(absolute);
    if (
      bytes.length !== before.size
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ino !== before.ino
    ) {
      return failure('paused', 'capture_toctou', `capture file changed while being read: ${entry.path}`);
    }
    snapshots.set(entry.path, {
      missing: false,
      size: before.size,
      mode: before.mode,
      ino: before.ino,
      mtimeMs: before.mtimeMs,
      sha256: sha256(bytes),
    });
  }
  return success('ready', { snapshots });
};

const verifyCaptureSnapshots = async (workspace, snapshots) => {
  for (const [relative, expected] of snapshots) {
    const absolute = path.resolve(workspace, ...relative.split('/'));
    const current = await lstat(absolute).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (expected.missing) {
      if (current) return false;
      continue;
    }
    if (
      !current?.isFile()
      || current.isSymbolicLink()
      || current.nlink > 1
      || current.size !== expected.size
      || current.mode !== expected.mode
      || current.ino !== expected.ino
      || current.mtimeMs !== expected.mtimeMs
      || sha256(await readFile(absolute)) !== expected.sha256
    ) {
      return false;
    }
  }
  return true;
};

const promoteQuarantineObjects = async (
  quarantineObjects,
  formalObjects,
  objectFormat,
) => {
  const fans = await readdir(quarantineObjects, { withFileTypes: true });
  for (const fan of fans) {
    if (!/^[0-9a-f]{2}$/.test(fan.name)) {
      if (['info', 'pack'].includes(fan.name) && fan.isDirectory()) continue;
      throw new Error('quarantine object directory contains an unsupported entry');
    }
    if (!fan.isDirectory() || fan.isSymbolicLink()) throw new Error('quarantine fanout is not a real directory');
    const sourceDir = path.join(quarantineObjects, fan.name);
    const targetDir = path.join(formalObjects, fan.name);
    await ensureDir(targetDir);
    for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
      const fanoutLength = objectIdWidth(objectFormat) - 2;
      if (
        !entry.isFile()
        || entry.isSymbolicLink()
        || !new RegExp(`^[0-9a-f]{${fanoutLength}}$`).test(entry.name)
      ) {
        throw new Error('quarantine object is not a regular loose Git object');
      }
      const source = path.join(sourceDir, entry.name);
      const target = path.join(targetDir, entry.name);
      try {
        await copyFile(source, target, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const [left, right] = await Promise.all([readFile(source), readFile(target)]);
        if (!left.equals(right)) throw new Error('formal Git object collides with quarantine content');
      }
    }
  }
};

const captureWorkspaceTree = async ({ workspace, worktree }) => {
  let tempRoot;
  let preserveQuarantine = false;
  try {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'relay-collab-capture-'));
    const objectFormat = await readGitObjectFormat(workspace);
    if (!objectFormat) {
      return failure('paused', 'git_tree_capture_failed', 'repository object format is unavailable');
    }
    const objectPath = await gitRun(workspace, 'rev-parse', '--git-path', 'objects');
    if (!objectPath.ok) return failure('paused', 'git_tree_capture_failed', 'formal Git object directory is unavailable');
    const formalObjects = path.resolve(workspace, objectPath.stdout.trim());
    const quarantineObjects = path.join(tempRoot, 'objects');
    await ensureDir(quarantineObjects);
    const gitEnv = {
      GIT_INDEX_FILE: path.join(tempRoot, 'index'),
      GIT_OBJECT_DIRECTORY: quarantineObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: formalObjects,
      GIT_OPTIONAL_LOCKS: '0',
    };
    const gitOptions = {
      __gitOpts: true,
      maxBuffer: MAX_INPUT_BYTES,
      env: gitEnv,
    };
    const readTree = await gitRun(workspace, 'read-tree', worktree.baseSha, gitOptions);
    if (!readTree.ok) {
      return failure(
        'paused',
        'git_tree_unreadable',
        `registered baseline cannot be loaded into the capture index: ${readTree.stderr || readTree.stdout}`,
      );
    }
    const status = await gitBuffer(workspace, [
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching',
    ], gitEnv);
    if (!status.ok) return failure('paused', 'git_status_invalid', 'writer status could not be read before capture');
    const parsedStatus = parseGitStatus(status.stdout);
    if (!parsedStatus.ok) return parsedStatus;
    const authorizedPaths = [];
    for (const entry of parsedStatus.entries) {
      const allowed = await validateCollabWrite({
        repositoryRoot: workspace,
        adapterId: worktree.adapterId || 'relay-capture',
        participantId: worktree.nodeId,
        role: 'worker',
        participantWriteScope: worktree.writeScope,
        nodeWriteScope: worktree.writeScope,
        path: entry.path,
      });
      if (entry.code === '!!') {
        if (allowed.ok) {
          return failure(
            'paused',
            'ignored_output',
            `ignored writer output must be registered explicitly before capture: ${entry.path}`,
          );
        }
        if (allowed.code === 'user_constraint_violation') continue;
        return allowed;
      }
      if (!allowed.ok || allowed.normalizedPath !== entry.path) {
        return allowed.ok
          ? failure('paused', 'invalid_git_path', 'Git path changed during scope validation')
          : allowed;
      }
      authorizedPaths.push(entry.path);
    }
    authorizedPaths.sort();
    const before = await snapshotCapturePaths(workspace, parsedStatus.entries);
    if (!before.ok) return before;

    const staged = await gitRun(workspace, 'add', '-A', '--', '.', gitOptions);
    if (!staged.ok) {
      return failure(
        'paused',
        'git_tree_capture_failed',
        `worktree changes cannot be staged in the isolated index: ${staged.stderr || staged.stdout}`,
      );
    }
    const changed = await gitRun(
      workspace,
      'diff',
      '--cached',
      '--name-only',
      '--no-renames',
      '-z',
      worktree.baseSha,
      gitOptions,
    );
    if (!changed.ok) {
      return failure(
        'paused',
        'git_tree_capture_failed',
        `captured tree changes are unreadable: ${changed.stderr || changed.stdout}`,
      );
    }
    const changedPaths = changed.stdout.split('\0').filter(Boolean).sort();
    if (JSON.stringify(changedPaths) !== JSON.stringify([...new Set(authorizedPaths)].sort())) {
      return failure(
        'paused',
        'capture_toctou',
        'writer paths changed between authorization and isolated tree construction',
      );
    }
    if (changedPaths.length === 0) {
      return failure(
        'paused',
        'no_turn_output',
        'completed writer turn has no captured file changes',
      );
    }
    for (const changedPath of changedPaths) {
      const normalized = relativePath(changedPath);
      if (!normalized) {
        return failure(
          'paused',
          'invalid_worktree_change',
          'captured tree contains a path with unsupported control or traversal syntax',
        );
      }
      const absolute = path.resolve(workspace, ...normalized.split('/'));
      if (!contained(workspace, absolute)) {
        return failure(
          'paused',
          'path_escape',
          'captured tree change escapes the registered writer workspace',
        );
      }
      const item = await lstat(absolute).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (item?.isSymbolicLink()) {
        return failure(
          'paused',
          'symlink_escape',
          `captured tree change is a symbolic link: ${normalized}`,
        );
      }
      if (item && !item.isFile()) {
        return failure(
          'paused',
          'invalid_worktree_change',
          `captured tree change is not a regular file: ${normalized}`,
        );
      }
      const allowed = await validateCollabWrite({
        repositoryRoot: workspace,
        adapterId: worktree.adapterId || 'relay-capture',
        participantId: worktree.nodeId,
        role: 'worker',
        participantWriteScope: worktree.writeScope,
        nodeWriteScope: worktree.writeScope,
        path: normalized,
      });
      if (!allowed.ok) return allowed;
    }
    const afterStatus = await gitBuffer(workspace, [
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching',
    ], gitEnv);
    if (!afterStatus.ok) return failure('paused', 'capture_toctou', 'writer status could not be rechecked');
    const parsedAfter = parseGitStatus(afterStatus.stdout);
    if (!parsedAfter.ok) return parsedAfter;
    if (parsedAfter.entries.some((entry) => entry.code !== '!!' && entry.code[1] !== ' ')) {
      return failure('paused', 'capture_toctou', 'writer changed while the isolated tree was built');
    }
    if (!(await verifyCaptureSnapshots(workspace, before.snapshots))) {
      return failure('paused', 'capture_toctou', 'writer file bytes or metadata changed during capture');
    }
    const written = await gitRun(workspace, 'write-tree', gitOptions);
    if (!written.ok || !isGitObjectId(written.stdout.trim(), objectFormat)) {
      return failure(
        'paused',
        'git_tree_capture_failed',
        `captured tree cannot be written: ${written.stderr || written.stdout}`,
      );
    }
    preserveQuarantine = true;
    return success('captured', {
      resolvedTree: written.stdout.trim(),
      objectFormat,
      changedPaths,
      quarantineRoot: tempRoot,
      quarantineObjects,
      formalObjects,
      gitEnv,
      snapshots: before.snapshots,
    });
  } catch (error) {
    return failure(
      'paused',
      'git_tree_capture_failed',
      error?.message || String(error),
    );
  } finally {
    if (tempRoot && !preserveQuarantine) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
};

const registerArtifactRecord = async ({
  root,
  readArtifacts,
  artifact,
  pinObject = null,
}) => {
  const ensureDurableRef = async (durableRef) => {
    const existing = await gitRun(root, 'rev-parse', '--verify', '--quiet', durableRef);
    if (existing.ok) {
      if (existing.stdout.trim() !== pinObject) {
        return failure('paused', 'artifact_ref_conflict', 'durable artifact ref points to another object');
      }
      return success('existing', { created: false, recovered: true });
    }
    const expectedOld = '0'.repeat(pinObject.length);
    const updated = await gitRun(root, 'update-ref', durableRef, pinObject, expectedOld);
    if (!updated.ok) {
      const raced = await gitRun(root, 'rev-parse', '--verify', '--quiet', durableRef);
      if (raced.ok && raced.stdout.trim() === pinObject) {
        return success('existing', { created: false, recovered: true });
      }
      return failure(
        'effect_unknown',
        'artifact_ref_cas_failed',
        updated.stderr || updated.stdout || 'durable artifact ref CAS failed',
      );
    }
    return success('created', { created: true, recovered: false });
  };
  const artifactState = readArtifacts.state;
  artifact.artifactId = artifactIdentity(artifact);
  const previous = artifactState.artifacts.find(
    (entry) => entry.artifactId === artifact.artifactId,
  );
  if (previous) {
    if (previous.sha256 !== artifact.sha256) {
      return failure('paused', 'artifact_hash_mismatch', 'registered artifact changed');
    }
    if (
      artifact.durableBytes
      && JSON.stringify(previous.durableBytes || null)
        !== JSON.stringify(artifact.durableBytes)
    ) {
      previous.durableBytes = structuredClone(artifact.durableBytes);
      try {
        await writeJsonState(runtimePaths(root, artifact.runId).artifacts, artifactState, {
          expectedHash: readArtifacts.hash,
        });
      } catch (error) {
        return failure(
          'paused',
          'registry_cas_failed',
          `durable artifact metadata could not be registered: ${error?.message || error}`,
        );
      }
    }
    if (pinObject) {
      const expectedRef = `refs/relay/collab/${previous.runId}/artifacts/${previous.artifactId}`;
      if (previous.ref?.durableRef !== expectedRef) {
        return failure(
          'paused',
          'runtime_state_corrupt',
          'registered artifact durable ref metadata is invalid',
        );
      }
      const ensured = await ensureDurableRef(expectedRef);
      if (!ensured.ok) return ensured;
      return success('registered', {
        artifact: structuredClone(previous),
        replayed: true,
        recoveredFromRef: ensured.recovered,
      });
    }
    return success('registered', { artifact: structuredClone(previous), replayed: true });
  }

  let durableRef = null;
  let createdDurableRef = false;
  let recoveredFromRef = false;
  if (pinObject) {
    durableRef = `refs/relay/collab/${artifact.runId}/artifacts/${artifact.artifactId}`;
    const ensured = await ensureDurableRef(durableRef);
    if (!ensured.ok) return ensured;
    createdDurableRef = ensured.created;
    recoveredFromRef = ensured.recovered;
    artifact.ref.durableRef = durableRef;
  }
  artifactState.artifacts.push(artifact);
  try {
    await writeJsonState(runtimePaths(root, artifact.runId).artifacts, artifactState, {
      expectedHash: readArtifacts.hash,
    });
  } catch (error) {
    if (createdDurableRef) {
      await gitRun(root, 'update-ref', '-d', durableRef, pinObject);
    }
    return failure('paused', 'registry_cas_failed', error?.message || String(error));
  }
  return success('registered', {
    artifact: structuredClone(artifact),
    replayed: false,
    recoveredFromRef,
  });
};

const publicWorktree = (record, executionFence = null) => ({
  ...structuredClone(record),
  registeredPath: record.path,
  path: record.absolutePath || record.path,
  executionFence,
});

const normalizeIdList = (value, label) => {
  if (value === undefined) return success('ready', { value: [] });
  if (!Array.isArray(value) || value.some((item) => !safeId(item))) {
    return failure('invalid_request', 'invalid_request', `${label} must be an array of safe ids`);
  }
  return success('ready', { value: [...new Set(value)] });
};

const normalizeEnvironment = (value) => {
  if (value === undefined) return success('ready', { value: {} });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failure('invalid_request', 'invalid_request', 'environment must be an object');
  }
  const normalized = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z0-9._-]+$/.test(key)) {
      return failure('invalid_request', 'invalid_request', `environment key is invalid: ${key}`);
    }
    if (
      item !== null
      && !['string', 'number', 'boolean'].includes(typeof item)
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        `environment value must be scalar: ${key}`,
      );
    }
    normalized[key] = item;
  }
  return success('ready', { value: normalized });
};

const normalizeGitInputs = async ({
  root,
  baseSha,
  inputRefs,
  gitInputs,
}) => {
  if (gitInputs === undefined) return success('ready', { value: [] });
  if (!Array.isArray(gitInputs)) {
    return failure('invalid_request', 'invalid_request', 'gitInputs must be an array');
  }
  const refs = new Set(inputRefs);
  const normalized = [];
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'git_input_unreadable', 'repository object format is unavailable');
  }
  for (const input of gitInputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failure('invalid_request', 'invalid_request', 'git input must be an object');
    }
    if (!safeId(input.inputRef) || !refs.has(input.inputRef)) {
      return failure(
        'invalid_request',
        'unknown_input_ref',
        'git input must reference a registered inputRef',
      );
    }
    if (typeof input.object !== 'string' || !/^[A-Za-z0-9._/@^~-]+$/.test(input.object)) {
      return failure('invalid_request', 'invalid_request', 'git input object is invalid');
    }
    const inputPath = relativePath(input.path);
    if (!inputPath) {
      return failure('invalid_request', 'invalid_request', 'git input path is invalid');
    }
    const commit = await gitRun(root, 'rev-parse', '--verify', `${input.object}^{commit}`);
    const tree = await gitRun(root, 'rev-parse', '--verify', `${input.object}^{tree}`);
    if (!commit.ok || !tree.ok) {
      return failure('not_found', 'unknown_reference', 'git input object is not a commit');
    }
    const resolvedCommit = commit.stdout.trim();
    const resolvedTree = tree.stdout.trim();
    if (
      !isGitObjectId(resolvedCommit, objectFormat)
      || !isGitObjectId(resolvedTree, objectFormat)
    ) {
      return failure('paused', 'git_input_invalid', 'git input resolved to an unexpected object format');
    }
    const ancestry = resolvedCommit === baseSha
      ? { ok: true }
      : await gitRun(root, 'merge-base', '--is-ancestor', resolvedCommit, baseSha);
    if (!ancestry.ok) {
      return failure(
        'paused',
        'unapproved_git_input',
        'git input is not an ancestor of the registered base',
      );
    }
    const exists = await gitRun(root, 'cat-file', '-e', `${resolvedCommit}:${inputPath}`);
    if (!exists.ok) {
      return failure('not_found', 'unknown_reference', 'git input path does not exist in the commit');
    }
    normalized.push({
      inputRef: input.inputRef,
      object: resolvedCommit,
      resolvedCommit,
      resolvedTree,
      path: inputPath,
    });
  }
  return success('ready', { value: normalized });
};

const normalizeAcceptedArtifacts = (artifacts, sources) => {
  if (!Array.isArray(artifacts) || artifacts.length > MAX_CAPTURE_FILES) {
    return failure('invalid_request', 'invalid_request', 'acceptedArtifacts must be a bounded list');
  }
  const ids = new Set();
  const value = [];
  for (const artifact of artifacts) {
    const { nodeId, nodeRevision, resultId, artifactId, artifactDigest } = artifact || {};
    if (
      !sources.has(nodeId)
      || !Number.isInteger(nodeRevision)
      || nodeRevision < 1
      || !safeId(resultId)
      || typeof artifactId !== 'string'
      || !/^artifact-[0-9a-f]{24}$/.test(artifactId)
      || ids.has(artifactId)
      || typeof artifactDigest !== 'string'
      || !/^sha256:[0-9a-f]{64}$/.test(artifactDigest)
    ) {
      return failure('paused', 'artifact_input_mismatch', 'invalid accepted artifact or upstream dependency');
    }
    ids.add(artifactId);
    value.push({ nodeId, nodeRevision, resultId, artifactId, artifactDigest });
  }
  value.sort((left, right) => left.artifactId.localeCompare(right.artifactId));
  return success('ready', { value });
};

const artifactTreeChanges = async (root, baseSha, tree) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'artifact_input_invalid', 'repository object format is unavailable');
  }
  const diff = await gitBuffer(root, [
    'diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-commit-id',
    '--no-ext-diff', '--no-textconv', '--no-relative', baseSha, tree, '--',
  ], LITERAL_GIT_ENV);
  const records = diff.ok ? splitNullBuffer(diff.stdout) : null;
  if (!records || records.length % 2 !== 0 || records.length > 2 * MAX_CAPTURE_FILES) {
    return failure('paused', 'artifact_input_invalid', 'accepted tree delta is unreadable or exceeds the file budget');
  }
  const entries = [];
  const deletedPaths = [];
  for (let index = 0; index < records.length; index += 2) {
    const header = records[index].toString('ascii')
      .match(new RegExp(
        `^:[0-7]{6} ([0-7]{6}) ${objectIdPattern(objectFormat)}`
        + ` (${objectIdPattern(objectFormat)}) ([AMDT])$`,
      ));
    const entryPath = exactGitPath(records[index + 1]);
    if (!header || !entryPath || entryPath !== relativePath(entryPath)) {
      return failure('paused', 'artifact_input_invalid', 'accepted tree delta contains an invalid Git path or mode');
    }
    const [, mode, object, change] = header;
    if (change === 'D' && mode === '000000') {
      deletedPaths.push(entryPath);
    } else if (change !== 'D' && ['100644', '100755'].includes(mode)) {
      entries.push({ mode, object, path: entryPath });
    } else {
      return failure('paused', 'artifact_input_invalid', 'accepted tree delta contains an unsupported Git mode');
    }
  }
  return success('ready', { entries, deletedPaths });
};

const gitInputBlobEntries = async (root, input) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'git_input_unreadable', 'repository object format is unavailable');
  }
  let stdout;
  const environment = trustedGitEnvironment();
  const safetyArgs = await trustedGitArgs(root, {
    env: environment,
    discoverFilters: false,
  });
  try {
    ({ stdout } = await execFileAsync(
      'git',
      [
        '-C',
        root,
        ...safetyArgs,
        'ls-tree',
        '-r',
        '-z',
        '--full-tree',
        input.resolvedCommit,
        '--',
        input.path,
      ],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARTIFACT_BYTES,
        env: environment,
      },
    ));
  } catch (error) {
    return failure(
      'paused',
      'git_input_unreadable',
      `registered input tree is unreadable: ${error?.message || String(error)}`,
    );
  }
  const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  const entries = [];
  for (const record of output.toString('utf8').split('\0')) {
    if (!record) continue;
    const match = record.match(new RegExp(
      `^([0-7]{6}) ([a-z]+) (${objectIdPattern(objectFormat)})\\t(.+)$`,
      's',
    ));
    if (!match) {
      return failure(
        'paused',
        'git_input_invalid',
        'registered input contains an unsupported Git tree entry',
      );
    }
    const [, mode, type, object, rawPath] = match;
    const entryPath = relativePath(rawPath);
    if (
      !entryPath
      || (
        entryPath !== input.path
        && !entryPath.startsWith(`${input.path}/`)
      )
    ) {
      return failure(
        'paused',
        'git_input_path_escape',
        'registered input tree escaped its declared path',
      );
    }
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
      return failure(
        'paused',
        'git_input_unsupported',
        `registered input contains unsupported Git entry mode/type: ${mode} ${type}`,
      );
    }
    entries.push({ mode, object, path: entryPath });
  }
  if (entries.length === 0) {
    return failure(
      'paused',
      'git_input_empty',
      `registered input has no regular files: ${input.path}`,
    );
  }
  return success('ready', { entries });
};

const gitBlobBatch = async (root, objectIds, { includeBytes = false } = {}) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'git_input_unreadable', 'repository object format is unavailable');
  }
  const environment = trustedGitEnvironment();
  const safetyArgs = await trustedGitArgs(root, {
    env: environment,
    discoverFilters: false,
  });
  return new Promise((resolve) => {
    const ids = [...new Set(objectIds)];
    if (ids.length === 0) {
      resolve(success('ready', { blobs: new Map(), totalBytes: 0 }));
      return;
    }
    const child = spawn('git', ['-C', root, ...safetyArgs, 'cat-file', '--batch'], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: environment,
    });
    const chunks = [];
    let outputBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let overflow = false;
    const limit = MAX_INPUT_BYTES + 4 * 1024 * 1024;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > limit) {
        overflow = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      finish(failure(
        'paused',
        'git_input_unreadable',
        `Git batch reader failed: ${error?.code || 'spawn_error'}`,
      ));
    });
    child.on('close', (exitCode, signal) => {
      if (overflow) {
        finish(failure(
          'paused',
          'input_too_large',
          `registered Git inputs exceed the ${MAX_INPUT_BYTES}-byte limit`,
        ));
        return;
      }
      if (exitCode !== 0) {
        finish(failure(
          'paused',
          'git_input_unreadable',
          `Git batch reader failed with exit=${exitCode} signal=${signal || 'none'} stderr_bytes=${stderrBytes}`,
        ));
        return;
      }
      const output = Buffer.concat(chunks, outputBytes);
      let offset = 0;
      let totalBytes = 0;
      const blobs = new Map();
      for (const id of ids) {
        const headerEnd = output.indexOf(0x0a, offset);
        if (headerEnd < 0) {
          finish(failure('paused', 'git_input_invalid', 'Git batch reader returned a truncated header'));
          return;
        }
        const header = output.subarray(offset, headerEnd).toString('utf8');
        offset = headerEnd + 1;
        const match = header.match(new RegExp(
          `^(${objectIdPattern(objectFormat)}) blob (\\d+)$`,
        ));
        if (!match || match[1] !== id) {
          finish(failure('paused', 'git_input_invalid', 'Git batch reader returned a non-blob object'));
          return;
        }
        const size = Number(match[2]);
        if (
          !Number.isSafeInteger(size)
          || size < 0
          || offset + size + 1 > output.length
          || output[offset + size] !== 0x0a
        ) {
          finish(failure('paused', 'git_input_invalid', 'Git batch reader returned truncated blob data'));
          return;
        }
        totalBytes += size;
        if (totalBytes > MAX_INPUT_BYTES) {
          finish(failure(
            'paused',
            'input_too_large',
            `registered Git inputs exceed the ${MAX_INPUT_BYTES}-byte limit`,
          ));
          return;
        }
        const bytes = output.subarray(offset, offset + size);
        const objectHash = createHash(objectFormat).update(`blob ${size}\0`).update(bytes).digest('hex');
        if (objectHash !== id) {
          finish(failure('paused', 'git_input_invalid', 'Git blob bytes do not match their object ID'));
          return;
        }
        blobs.set(id, {
          bytes: includeBytes ? Buffer.from(bytes) : null,
          size,
          sha256: sha256(bytes),
        });
        offset += size + 1;
      }
      if (offset !== output.length) {
        finish(failure('paused', 'git_input_invalid', 'Git batch reader returned trailing data'));
        return;
      }
      finish(success('ready', { blobs, totalBytes }));
    });
    child.stdin.on('error', () => {
      // Close/error evidence decides the result.
    });
    child.stdin.end(`${ids.join('\n')}\n`);
  });
};

const buildGitInputSnapshot = async ({ root, gitInputs, artifactInputs, includeBytes = false }) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'git_input_unreadable', 'repository object format is unavailable');
  }
  const pending = [];
  const storagePaths = new Set();
  const inputs = [
    ...gitInputs,
    ...artifactInputs.map(({ artifactId, entries }) => ({ inputRef: artifactId, entries })),
  ];
  for (const input of inputs) {
    const entries = input.entries
      ? success('ready', { entries: input.entries })
      : await gitInputBlobEntries(root, input);
    if (!entries.ok) return entries;
    for (const entry of entries.entries) {
      const storagePath = path.posix.join(input.inputRef, entry.path);
      if (storagePaths.has(storagePath)) {
        return failure(
          'paused',
          'git_input_invalid',
          `duplicate materialized input path: ${storagePath}`,
        );
      }
      storagePaths.add(storagePath);
      pending.push({ input, entry, storagePath });
    }
  }
  const batch = await gitBlobBatch(
    root,
    pending.map((item) => item.entry.object),
    { includeBytes },
  );
  if (!batch.ok) return batch;
  const files = pending.map(({ input, entry, storagePath }) => {
    const blob = batch.blobs.get(entry.object);
    return {
      inputRef: input.inputRef,
      path: entry.path,
      storagePath,
      gitObject: entry.object,
      mode: entry.mode,
      bytes: blob.size,
      sha256: blob.sha256,
    };
  });
  files.sort((left, right) => left.storagePath.localeCompare(right.storagePath));
  const materializedBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (materializedBytes > MAX_INPUT_BYTES) {
    return failure(
      'paused',
      'input_too_large',
      `registered Git inputs exceed the ${MAX_INPUT_BYTES}-byte materialized limit`,
    );
  }
  return success('ready', {
    objectFormat,
    files,
    blobs: batch.blobs,
  });
};

const listMaterializedFiles = async (root, current = root, output = []) => {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolute = path.join(current, entry.name);
    const itemStat = await lstat(absolute);
    if (itemStat.isSymbolicLink()) {
      throw new Error(`materialized input contains a symbolic link: ${absolute}`);
    }
    if (itemStat.isDirectory()) {
      await listMaterializedFiles(root, absolute, output);
      continue;
    }
    if (!itemStat.isFile()) {
      throw new Error(`materialized input contains an unsupported file: ${absolute}`);
    }
    output.push(path.relative(root, absolute).split(path.sep).join('/'));
  }
  return output.sort();
};

const materializedInputDigest = (files, manifest) =>
  sha256(Buffer.from(JSON.stringify(manifest ? { files, manifest: sha256(manifest) } : files)));

const verifyMaterializedInputs = async ({ root, runId, nodeId, record, manifest = null }) => {
  const materialized = record?.materializedInputs;
  const objectFormat = await readGitObjectFormat(root);
  const expectedRelative = path.posix.join(
    COLLAB_ROOT,
    runId,
    'inputs',
    nodeId,
  );
  if (
    !materialized
    || materialized.version !== 1
    || materialized.path !== expectedRelative
    || typeof materialized.root !== 'string'
    || !Array.isArray(materialized.files)
    || !/^sha256:[0-9a-f]{64}$/.test(String(materialized.digest || ''))
    || !objectFormat
    || (
      materialized.objectFormat !== undefined
      && materialized.objectFormat !== objectFormat
    )
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot metadata is incomplete or invalid',
    );
  }
  let actual;
  try {
    await assertNoSymlinkComponents(root, expectedRelative, 'materialized collaboration input');
    actual = await realpath(path.resolve(root, ...expectedRelative.split('/')));
  } catch {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot is missing',
    );
  }
  if (materialized.root !== actual) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input root no longer matches its registered path',
    );
  }
  const runBase = await realpath(path.resolve(root, ...COLLAB_ROOT.split('/'), runId));
  if (!contained(runBase, actual)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input root escapes its collaboration run',
    );
  }
  const expectedFiles = new Map();
  for (const file of materialized.files) {
    const filePath = relativePath(file?.path);
    if (
      !safeId(file?.inputRef)
      || !filePath
      || file.path !== filePath
      || file.storagePath !== path.posix.join(file.inputRef, filePath)
      || !isGitObjectId(file.gitObject, objectFormat)
      || !['100644', '100755'].includes(file.mode)
      || !/^sha256:[0-9a-f]{64}$/.test(String(file.sha256 || ''))
      || !Number.isSafeInteger(file.bytes)
      || file.bytes < 0
      || expectedFiles.has(file.storagePath)
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'materialized input file metadata is invalid',
      );
    }
    expectedFiles.set(file.storagePath, file);
  }
  if (manifest) {
    if (materialized.manifestPath !== path.join(actual, ARTIFACT_INPUT_MANIFEST)) {
      return failure('paused', 'runtime_state_corrupt', 'artifact input manifest path is invalid');
    }
    expectedFiles.set(ARTIFACT_INPUT_MANIFEST, { bytes: manifest.length, sha256: sha256(manifest) });
  }
  if (materialized.digest !== materializedInputDigest(materialized.files, manifest)) {
    return failure('paused', 'runtime_state_corrupt', 'materialized input snapshot digest changed');
  }
  let listed;
  try {
    listed = await listMaterializedFiles(actual);
  } catch (error) {
    return failure('paused', 'runtime_state_corrupt', error?.message || String(error));
  }
  const expectedPaths = [...expectedFiles.keys()].sort();
  if (
    listed.length !== expectedPaths.length
    || listed.some((item, index) => item !== expectedPaths[index])
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot contains unregistered or missing files',
    );
  }
  for (const [storagePath, file] of expectedFiles) {
    const absolute = path.resolve(actual, ...storagePath.split('/'));
    if (!contained(actual, absolute)) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'materialized input file escapes its snapshot root',
      );
    }
    const itemStat = await lstat(absolute).catch(() => null);
    if (
      !itemStat?.isFile()
      || itemStat.nlink !== 1
      || itemStat.size !== file.bytes
      || (process.getuid && itemStat.uid !== process.getuid())
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file is missing, linked, or changed: ${storagePath}`,
      );
    }
    if ((itemStat.mode & 0o222) !== 0) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file is writable: ${storagePath}`,
      );
    }
    const bytes = await readFile(absolute, {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    }).catch(() => null);
    if (!bytes || sha256(bytes) !== file.sha256) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file hash changed: ${storagePath}`,
      );
    }
  }
  return success('ready', { root: actual });
};

const materializedReadPaths = (materializedInputs) => [
  ...(materializedInputs?.files || []).map((file) =>
    path.resolve(materializedInputs.root, ...file.storagePath.split('/'))),
  ...(materializedInputs?.manifestPath ? [materializedInputs.manifestPath] : []),
];

const materializeGitInputs = async ({
  root,
  runId,
  nodeId,
  gitInputs = [],
  artifactInputs = [],
  previous = null,
}) => {
  const relativeRoot = path.posix.join(COLLAB_ROOT, runId, 'inputs', nodeId);
  const inputRoot = path.resolve(root, ...relativeRoot.split('/'));
  const runBase = path.resolve(root, ...COLLAB_ROOT.split('/'), runId);
  if (!contained(runBase, inputRoot)) {
    return failure(
      'invalid_request',
      'path_escape',
      'materialized input path escapes its collaboration run',
    );
  }
  try {
    await assertNoSymlinkComponents(root, relativeRoot, 'materialized collaboration input');
  } catch (error) {
    return failure('paused', 'symlink_escape', error?.message || String(error));
  }
  const existed = existsSync(inputRoot);
  if (previous && !existed) {
    return failure('paused', 'input_snapshot_mismatch', 'active workspace input snapshot is missing');
  }
  const snapshot = await buildGitInputSnapshot({
    root,
    gitInputs,
    artifactInputs,
    includeBytes: !existed,
  });
  if (!snapshot.ok) return snapshot;
  const manifest = artifactInputs.length > 0
    ? Buffer.from(`${JSON.stringify({
        version: 1,
        artifacts: artifactInputs.map(({ entries, ...artifact }) => ({
          ...artifact,
          files: entries.map(({ path: filePath, mode }) => ({ path: filePath, mode })),
        })),
      }, null, 2)}\n`)
    : null;
  const recordAt = (actualRoot) => ({
    materializedInputs: {
      version: 1,
      path: relativeRoot,
      root: actualRoot,
      digest: materializedInputDigest(snapshot.files, manifest),
      objectFormat: snapshot.objectFormat,
      files: snapshot.files,
      ...(manifest ? { manifestPath: path.join(actualRoot, ARTIFACT_INPUT_MANIFEST) } : {}),
    },
  });
  if (existed) {
    let actualRoot;
    try {
      actualRoot = await realpath(inputRoot);
    } catch (error) {
      return failure(
        'paused',
        'input_snapshot_mismatch',
        `materialized input snapshot is unreadable and was preserved: ${error?.message || error}`,
      );
    }
    const record = recordAt(actualRoot);
    if (previous && JSON.stringify(previous) !== JSON.stringify(record.materializedInputs)) {
      return failure('paused', 'input_snapshot_mismatch', 'active workspace input snapshot metadata changed');
    }
    const verified = await verifyMaterializedInputs({
      root,
      runId,
      nodeId,
      record,
      manifest,
    });
    if (!verified.ok) {
      return failure(
        'paused',
        'input_snapshot_mismatch',
        `unregistered materialized input snapshot was preserved: ${verified.message}`,
        { root: actualRoot },
      );
    }
    return success('ready', {
      materializedInputs: record.materializedInputs,
      created: false,
      adopted: true,
    });
  }
  let created = false;
  try {
    await ensureDir(path.dirname(inputRoot));
    await mkdir(inputRoot, { mode: 0o700 });
    created = true;
    const actualRoot = await realpath(inputRoot);
    const actualRunBase = await realpath(runBase);
    if (!contained(actualRunBase, actualRoot)) {
      throw new Error('materialized input realpath escaped its collaboration run');
    }
    for (const file of snapshot.files) {
      const blob = snapshot.blobs.get(file.gitObject);
      if (!blob?.bytes) {
        throw new Error(`materialized Git blob is unavailable: ${file.gitObject}`);
      }
      const target = path.resolve(actualRoot, ...file.storagePath.split('/'));
      if (!contained(actualRoot, target)) {
        throw new Error(`materialized input path escaped its snapshot: ${file.storagePath}`);
      }
      await ensureDir(path.dirname(target));
      await writeFileAtomic(target, blob.bytes, {
        label: 'materialized collaboration input',
        mode: 0o400,
      });
    }
    const record = recordAt(actualRoot);
    if (manifest) {
      await writeFileAtomic(record.materializedInputs.manifestPath, manifest, {
        label: 'accepted Git tree input manifest',
        mode: 0o400,
      });
    }
    const verified = await verifyMaterializedInputs({
      root,
      runId,
      nodeId,
      record,
      manifest,
    });
    if (!verified.ok) throw new Error(verified.message);
    return success('ready', {
      materializedInputs: record.materializedInputs,
      created: true,
      adopted: false,
    });
  } catch (error) {
    if (created) await rm(inputRoot, { recursive: true, force: true }).catch(() => {});
    return failure(
      'paused',
      'input_materialization_failed',
      error?.message || String(error),
    );
  }
};

const withRepoLock = async (root, holder, callback) => {
  const lock = await acquireRepoLock(root, holder, { waitMs: 30_000 });
  if (!lock.ok) {
    return failure('paused', 'repository_locked', `repository lock is held by ${lock.holder}`);
  }
  try {
    return await callback(lock);
  } finally {
    await lock.release();
  }
};

const rollbackCreatedWorktree = async (root, target) => {
  // This path is only used after a successful `worktree add` to a target that
  // preflight proved absent. Force-removing it cannot discard pre-existing user
  // content, and is required when repository hooks write inside the new checkout.
  const removed = await gitRun(root, 'worktree', 'remove', '--force', target);
  if (removed.ok) return success('rolled_back');
  return failure(
    'preserved',
    'rollback_failed',
    `post-create rollback failed: ${removed.stderr || removed.stdout}`,
    { path: target },
  );
};

const expectedWorkspaceRelative = (runId, nodeId, mode = 'worktree') =>
  path.posix.join(
    COLLAB_ROOT,
    runId,
    mode === 'result' ? 'results' : 'worktrees',
    nodeId,
  );

const validateWorkspaceRecord = async ({
  root,
  runId,
  nodeId,
  record,
  requireBaseHead = true,
  allowMissing = false,
  allowedStatuses = ['active'],
}) => {
  const mode = record?.mode === 'result' ? 'result' : 'worktree';
  const expected = expectedWorkspaceRelative(runId, nodeId, mode);
  const objectFormat = await readGitObjectFormat(root);
  const workspaceBindingValid = mode !== 'worktree' || (
    !!objectFormat
    && isGitObjectId(record?.baseSha, objectFormat)
    && typeof record.executionRoot === 'string'
    && path.isAbsolute(record.executionRoot)
    && typeof record.executionBranch === 'string'
    && record.executionBranch.trim() !== ''
  );
  if (
    !record
    || record.runId !== runId
    || record.nodeId !== nodeId
    || !allowedStatuses.includes(record.status)
    || record.path !== expected
    || !workspaceBindingValid
    || !record.executionFence
    || record.executionFence.verified !== true
    || record.executionFence.backend !== 'sandbox-exec'
    || record.executionFence.network !== false
    || record.executionFence.networkPolicy !== 'denied'
    || Object.hasOwn(record.executionFence, 'stateRoot')
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace record does not match its run/node path',
    );
  }
  if (mode === 'worktree') {
    const executionRoot = await realpath(record.executionRoot).catch(() => null);
    if (!executionRoot) {
      return failure('paused', 'runtime_state_corrupt', 'registered executionRoot is unavailable');
    }
    const executionBranch = await gitRun(
      executionRoot,
      'symbolic-ref',
      '-q',
      '--short',
      'HEAD',
    );
    if (!executionBranch.ok || executionBranch.stdout.trim() !== record.executionBranch) {
      return failure(
        'paused',
        'workspace_binding_changed',
        'registered executionRoot no longer resolves to executionBranch',
      );
    }
  }
  const absolute = path.resolve(root, ...record.path.split('/'));
  const runBase = path.resolve(root, ...COLLAB_ROOT.split('/'), runId);
  if (!contained(runBase, absolute)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace record escapes its collaboration run directory',
    );
  }
  const runBaseReal = await realpath(runBase);
  if (!existsSync(absolute)) {
    if (allowMissing) {
      return success('valid', {
        absolute,
        mode,
        missing: true,
        status: record.status,
      });
    }
    return failure('not_found', 'unknown_worktree', 'artifact owner worktree is missing');
  }
  const actual = await realpath(absolute);
  if (!contained(runBaseReal, actual)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace realpath escapes its collaboration run directory',
    );
  }
  if (mode === 'worktree' && requireBaseHead) {
    const head = await gitRun(actual, 'rev-parse', 'HEAD');
    if (!head.ok || head.stdout.trim() !== record.baseSha) {
      return failure(
        'paused',
        'worktree_state_mismatch',
        'node worktree HEAD no longer matches its registered baseline',
      );
    }
  }
  return success('valid', { absolute: actual, mode });
};

const resultWorkspaceReleasePlan = async ({
  root,
  nodeId,
  absolute,
  artifacts,
  capability,
}) => {
  const available = await ensureResultReleaseCapability(capability);
  if (!available.ok) return available;
  const identity = await workspaceDirectoryIdentity(absolute);
  const rootInfo = await lstat(absolute, { bigint: true });
  const entryIdentities = [
    workspaceEntryIdentity('', rootInfo, 'directory'),
  ];
  const fileArtifacts = new Map(
    artifacts
      .filter((artifact) => artifact.nodeId === nodeId && artifact.ref?.kind === 'file')
      .map((artifact) => [artifact.ref.path, artifact]),
  );
  const allowedFiles = [];
  const allowedArtifacts = [];
  const allowedEvidence = [];
  const allowedDirectories = new Set();
  const preserved = [];
  let evidenceTree = null;
  const walk = async (directory, relativeDirectory = '') => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      const current = path.join(directory, entry.name);
      const info = await lstat(current, { bigint: true });
      if (info.isSymbolicLink()) {
        return failure(
          'paused',
          'symlink_escape',
          `result workspace contains a symbolic link: ${relative}`,
        );
      }
      if (info.isDirectory()) {
        const artifactPrefix = [...fileArtifacts.keys()].some(
          (artifactPath) => artifactPath.startsWith(`${relative}/`),
        );
        if (relative !== '.tmp' && !artifactPrefix) {
          preserved.push({ path: relative, reason: 'unknown_directory' });
          continue;
        }
        allowedDirectories.add(relative);
        entryIdentities.push(workspaceEntryIdentity(relative, info, 'directory'));
        const nested = await walk(current, relative);
        if (!nested.ok) return nested;
        continue;
      }
      if (!info.isFile() || info.nlink !== 1n) {
        return failure(
          'paused',
          'workspace_not_clean',
          `result workspace contains a linked or unsupported entry: ${relative}`,
        );
      }
      if (
        relative === '.tmp/termination-evidence.json'
        && (process.getuid == null || info.uid === BigInt(process.getuid()))
      ) {
        if (info.size > BigInt(MAX_ARTIFACT_BYTES)) {
          return failure(
            'paused',
            'artifact_too_large',
            `termination evidence exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
          );
        }
        const entryIdentity = workspaceEntryIdentity(relative, info, 'file');
        evidenceTree ||= await createHeldReleaseTree({
          capability,
          root: absolute,
          expectedIdentity: identity,
        });
        const evidenceRead = await readHeldReleaseFile({
          tree: evidenceTree,
          relative,
          expectedBytes: Number(info.size),
          expectedIdentity: entryIdentity,
        });
        if (!evidenceRead.ok) return evidenceRead;
        let evidence = null;
        try {
          evidence = JSON.parse(evidenceRead.bytes.toString('utf8'));
        } catch {
          evidence = null;
        }
        if (evidence?.status === 'terminated') {
          allowedFiles.push(relative);
          allowedEvidence.push({
            path: relative,
            bytes: evidenceRead.bytes.length,
            digest: evidenceRead.digest,
            identity: evidenceRead.identity,
          });
          entryIdentities.push(entryIdentity);
          continue;
        }
      }
      const artifact = fileArtifacts.get(relative);
      if (!artifact) {
        preserved.push({ path: relative, reason: 'unknown_content' });
        continue;
      }
      const durable = await inspectDurableFileArtifactForRelease({
        root,
        artifact,
        capability,
      });
      if (!durable.ok) return durable;
      if (!durable.present) {
        preserved.push({ path: relative, reason: 'artifact_referenced' });
        continue;
      }
      const entryIdentity = workspaceEntryIdentity(relative, info, 'file');
      const currentRead = await readVerifiedArtifactFile({
        root: absolute,
        relative,
        label: 'result workspace artifact',
        maxBytes: MAX_ARTIFACT_BYTES,
        expectedSize: durable.bytes,
        capability,
      });
      if (!currentRead.ok) {
        if (currentRead.code === 'artifact_read_capability_unavailable') {
          return resultReleaseCapabilityFailure({
            platform: currentRead.details?.platform || capability.platform || process.platform,
            reason: currentRead.details?.reason || 'linux_proc_fd_dirfd_open_required',
          });
        }
        if (currentRead.code === 'artifact_size_mismatch') {
          return failure(
            'paused',
            'artifact_hash_mismatch',
            `${currentRead.message}`,
          );
        }
        return currentRead;
      }
      if (sha256(currentRead.bytes) !== artifact.sha256) {
        preserved.push({ path: relative, reason: 'artifact_hash_mismatch' });
        continue;
      }
      allowedFiles.push(relative);
      allowedArtifacts.push({
        path: relative,
        digest: artifact.sha256,
        bytes: durable.bytes,
      });
      entryIdentities.push(entryIdentity);
    }
    return success('ready');
  };
  let walked;
  try {
    walked = await walk(absolute);
  } finally {
    await evidenceTree?.close().catch(() => {});
  }
  if (!walked.ok) return walked;
  if (preserved.length > 0) {
    const reason = preserved.some((item) => item.reason === 'artifact_referenced')
      ? 'artifact_referenced'
      : preserved.some((item) => item.reason === 'artifact_hash_mismatch')
        ? 'artifact_hash_mismatch'
        : 'workspace_not_clean';
    return failure(
      'preserved',
      reason,
      `result workspace contains ${preserved.length} preserved path${preserved.length === 1 ? '' : 's'}`,
      { preserved },
    );
  }
  return success('ready', {
    identity,
    allowedFiles: allowedFiles.sort(),
    allowedArtifacts: allowedArtifacts.sort(
      (left, right) => left.path.localeCompare(right.path),
    ),
    allowedEvidence: allowedEvidence.sort(
      (left, right) => left.path.localeCompare(right.path),
    ),
    allowedDirectories: [...allowedDirectories].sort(
      (left, right) => right.split('/').length - left.split('/').length
        || right.localeCompare(left),
    ),
    entryIdentities: entryIdentities.sort(
      (left, right) => left.path.localeCompare(right.path),
    ),
    preserved,
  });
};

const workspaceIdentityMismatch = (message) => Object.assign(
  new Error(message),
  { code: 'workspace_identity_mismatch' },
);

const workspaceBirthtimeIdentity = (info) => (
  typeof info.birthtimeNs === 'bigint'
    ? info.birthtimeNs.toString()
    : String(info.birthtimeMs)
);

const workspaceEntryIdentity = (relative, info, kind) => {
  const expectedType = kind === 'directory' ? info.isDirectory() : info.isFile();
  if (info.isSymbolicLink() || !expectedType) {
    throw workspaceIdentityMismatch(
      `workspace ${kind} is a symbolic link or has the wrong type: ${relative || '.'}`,
    );
  }
  if (kind === 'file' && info.nlink !== 1n) {
    throw workspaceIdentityMismatch(
      `workspace file is linked outside its release tree: ${relative}`,
    );
  }
  return {
    path: relative,
    kind,
    dev: String(info.dev),
    ino: String(info.ino),
    birthtimeNs: workspaceBirthtimeIdentity(info),
    nlink: kind === 'file' ? String(info.nlink) : null,
  };
};

const createHeldReleaseTree = async ({
  capability,
  root,
  expectedIdentity = null,
}) => {
  const expectedOwner = BigInt(process.getuid());
  const rootReal = await realpath(root);
  const entries = new Map();
  const rootHandle = await capability.openRoot(rootReal, directoryReadFlags);
  let rootEntry;
  try {
    rootEntry = await verifyOpenedArtifactDirectory({
      handle: rootHandle,
      expectedOwner,
      expectedPath: rootReal,
      capability,
    });
  } catch (error) {
    await rootHandle.close().catch(() => {});
    throw error;
  }
  if (
    expectedIdentity
    && (
      rootEntry.info.dev !== expectedIdentity.dev
      || rootEntry.info.ino !== expectedIdentity.ino
      || rootEntry.info.birthtimeNs !== expectedIdentity.birthtimeNs
    )
  ) {
    await rootHandle.close().catch(() => {});
    throw workspaceIdentityMismatch(
      `held release directory opened a different identity: ${root}`,
    );
  }
  entries.set('', rootEntry);
  const openDirectory = async (relative) => {
    if (entries.has(relative)) return entries.get(relative);
    const parentRelative = path.posix.dirname(relative);
    const parent = await openDirectory(parentRelative === '.' ? '' : parentRelative);
    const child = path.posix.basename(relative);
    const expectedPath = path.join(rootReal, ...relative.split('/'));
    const handle = await capability.openDirectoryAt(
      parent.handle,
      child,
      directoryReadFlags,
    );
    let entry;
    try {
      entry = await verifyOpenedArtifactDirectory({
        handle,
        expectedOwner,
        expectedPath,
        capability,
      });
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    entries.set(relative, entry);
    return entry;
  };
  return {
    capability,
    entries,
    expectedOwner,
    rootReal,
    openDirectory,
    async close() {
      for (const entry of [...entries.values()].reverse()) {
        await entry.handle.close().catch(() => {});
      }
      entries.clear();
    },
  };
};

const readHeldReleaseFile = async ({
  tree,
  relative,
  expectedBytes,
  digest = null,
  expectedIdentity = null,
}) => {
  if (
    !Number.isSafeInteger(expectedBytes)
    || expectedBytes < 0
    || expectedBytes > MAX_ARTIFACT_BYTES
  ) {
    return failure(
      'paused',
      'artifact_too_large',
      `result workspace artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
    );
  }
  const parentRelative = path.posix.dirname(relative);
  const parent = await tree.openDirectory(parentRelative === '.' ? '' : parentRelative);
  const child = path.posix.basename(relative);
  let handle = null;
  try {
    handle = await tree.capability.openFileAt(
      parent.handle,
      child,
      artifactFileReadFlags,
    );
    const opened = await handle.stat({ bigint: true });
    if (
      expectedIdentity
      && (
        expectedIdentity.dev !== String(opened.dev)
        || expectedIdentity.ino !== String(opened.ino)
        || expectedIdentity.birthtimeNs !== workspaceBirthtimeIdentity(opened)
        || expectedIdentity.kind !== 'file'
      )
    ) {
      return failure(
        'paused',
        'artifact_identity_changed',
        'result workspace artifact directory entry changed before it was opened',
      );
    }
    if (opened.isSymbolicLink() || !opened.isFile()) {
      return failure('paused', 'artifact_kind_mismatch', 'result workspace artifact is not a regular file');
    }
    if (opened.uid !== tree.expectedOwner) {
      return failure('paused', 'artifact_owner_mismatch', 'result workspace artifact owner changed');
    }
    if (opened.nlink !== 1n) {
      return failure('paused', 'hardlink_target', 'result workspace artifact is linked');
    }
    if (opened.size !== BigInt(expectedBytes)) {
      return failure('paused', 'artifact_hash_mismatch', 'result workspace artifact size changed');
    }
    if (opened.size > BigInt(MAX_ARTIFACT_BYTES)) {
      return failure(
        'paused',
        'artifact_too_large',
        `result workspace artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
      );
    }
    const expectedPath = path.join(tree.rootReal, ...relative.split('/'));
    const descriptorPath = path.resolve(String(
      await tree.capability.descriptorPath(handle),
    ));
    if (descriptorPath !== expectedPath) {
      return failure(
        'paused',
        'artifact_identity_changed',
        'result workspace artifact descriptor changed',
      );
    }
    const entry = {
      handle,
      info: opened,
      expectedPath,
    };
    const bounded = await readBoundedFileHandle({
      handle,
      info: opened,
      label: 'result workspace artifact',
      maxBytes: MAX_ARTIFACT_BYTES,
      expectedSize: expectedBytes,
    });
    if (!bounded.ok) {
      return failure(
        'paused',
        bounded.code === 'artifact_too_large'
          ? 'artifact_too_large'
          : 'artifact_hash_mismatch',
        bounded.message,
      );
    }
    const { bytes } = bounded;
    await assertOpenedArtifactHandleIdentity({
      entry,
      expectedOwner: tree.expectedOwner,
      capability: tree.capability,
      file: true,
      initialInfo: opened,
    });
    const actualDigest = sha256(bytes);
    if (bytes.length !== expectedBytes || (digest !== null && actualDigest !== digest)) {
      return failure(
        'paused',
        'artifact_hash_mismatch',
        'result workspace artifact content changed',
      );
    }
    return success('read', {
      bytes,
      digest: actualDigest,
      info: opened,
      identity: workspaceEntryIdentity(relative, opened, 'file'),
    });
  } finally {
    await handle?.close().catch(() => {});
  }
};

const removeHeldReleaseDirectory = async ({ tree, relative }) => {
  const parentRelative = path.posix.dirname(relative);
  const parent = await tree.openDirectory(parentRelative === '.' ? '' : parentRelative);
  const child = path.posix.basename(relative);
  const childEntry = tree.entries.get(relative);
  if (childEntry) {
    await childEntry.handle.close().catch(() => {});
    tree.entries.delete(relative);
  }
  await tree.capability.removeDirectoryAt(parent.handle, child);
};

const workspaceDirectoryIdentity = async (target) => {
  const info = await lstat(target, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw workspaceIdentityMismatch(
      `workspace is not a real directory: ${target}`,
    );
  }
  const actual = await realpath(target);
  return {
    actual,
    dev: info.dev,
    ino: info.ino,
    birthtimeNs: info.birthtimeNs,
  };
};

const sameWorkspaceIdentity = (left, right) => (
  left.actual === right.actual
  && left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeNs === right.birthtimeNs
);

const sameWorkspaceInode = (left, right) => (
  left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeNs === right.birthtimeNs
);

const sameWorkspaceReleaseTopology = (left, right) =>
  Boolean(left && right)
  && JSON.stringify(left.allowedFiles) === JSON.stringify(right.allowedFiles)
  && JSON.stringify(left.allowedArtifacts) === JSON.stringify(right.allowedArtifacts)
  && JSON.stringify(left.allowedEvidence || []) === JSON.stringify(right.allowedEvidence || [])
  && JSON.stringify(left.allowedDirectories) === JSON.stringify(right.allowedDirectories)
  && JSON.stringify(left.entryIdentities) === JSON.stringify(right.entryIdentities);

const validateRegisteredGitInputs = async (root, record) => {
  const objectFormat = await readGitObjectFormat(root);
  if (!objectFormat) {
    return failure('paused', 'runtime_state_corrupt', 'repository object format is unavailable');
  }
  const refs = new Set(record.inputRefs || []);
  for (const input of record.gitInputs || []) {
    if (
      !input
      || !safeId(input.inputRef)
      || !refs.has(input.inputRef)
      || !relativePath(input.path)
      || !isGitObjectId(input.object, objectFormat)
      || input.object !== input.resolvedCommit
      || !isGitObjectId(input.resolvedCommit, objectFormat)
      || !isGitObjectId(input.resolvedTree, objectFormat)
    ) {
      return failure('paused', 'runtime_state_corrupt', 'registered git input metadata is invalid');
    }
    const commit = await gitRun(root, 'rev-parse', '--verify', `${input.resolvedCommit}^{commit}`);
    const tree = await gitRun(root, 'rev-parse', '--verify', `${input.resolvedCommit}^{tree}`);
    const ancestry = input.resolvedCommit === record.baseSha
      ? { ok: true }
      : await gitRun(root, 'merge-base', '--is-ancestor', input.resolvedCommit, record.baseSha);
    const exists = await gitRun(
      root,
      'cat-file',
      '-e',
      `${input.resolvedCommit}:${input.path}`,
    );
    if (
      !commit.ok
      || commit.stdout.trim() !== input.resolvedCommit
      || !tree.ok
      || tree.stdout.trim() !== input.resolvedTree
      || !ancestry.ok
      || !exists.ok
    ) {
      return failure('paused', 'runtime_state_corrupt', 'registered git input no longer verifies');
    }
  }
  return success('valid');
};

export const createCollabWorktreeManager = ({
  controlRoot,
  captureAuthority = null,
  artifactReadCapability = null,
  resultReleaseCapability = null,
} = {}) => {
  if (typeof controlRoot !== 'string' || controlRoot.trim() === '') {
    return failure('invalid_request', 'invalid_request', 'controlRoot is required');
  }
  const fileArtifactReadCapability =
    guardDirfdCapabilityHandles(artifactReadCapability || defaultArtifactReadCapability);
  const resultRelease = guardDirfdCapabilityHandles(
    resultReleaseCapability || defaultResultReleaseCapability,
  );

  const resolveRoot = async () => {
    const roots = await resolveRelayRoots(controlRoot);
    return roots.controlRoot;
  };

  const resolveAcceptedArtifactInputs = async ({
    root,
    runId,
    baseSha,
    executionRoot,
    executionBranch,
    acceptedArtifacts,
  }) => {
    const value = [];
    let changeCount = 0;
    for (const accepted of acceptedArtifacts) {
      const verified = await verifyArtifact({
        runId,
        artifactId: accepted.artifactId,
        expectedKind: 'git_tree',
      });
      if (!verified.ok) return verified;
      const { artifact } = verified;
      const { ref } = artifact;
      if (
        artifact.artifactId !== artifactIdentity(artifact)
        || verified.actual !== accepted.artifactDigest
        || artifact.nodeId !== accepted.nodeId
        || ref.nodeRevision !== accepted.nodeRevision
        || ref.resultId !== accepted.resultId
        || ref.baseSha !== baseSha
        || ref.executionRoot !== executionRoot
        || ref.executionBranch !== executionBranch
      ) {
        return failure('paused', 'artifact_input_mismatch', 'artifact does not match the accepted upstream result or run binding');
      }
      const changes = await artifactTreeChanges(root, ref.baseSha, verified.resolvedTree);
      if (!changes.ok) return changes;
      changeCount += changes.entries.length + changes.deletedPaths.length;
      if (changeCount > MAX_CAPTURE_FILES) {
        return failure('paused', 'artifact_input_invalid', 'accepted tree deltas exceed the combined file budget');
      }
      value.push({ ...accepted, entries: changes.entries, deletedPaths: changes.deletedPaths });
    }
    return success('ready', { value });
  };

  const createWriterWorktree = async ({
    runId,
    nodeId,
    baseSha,
    expectedBranch,
    expectedHead,
    executionRoot = null,
    executionBranch = null,
    writeScope,
    inputRefs,
    dependencies,
    environment,
    gitInputs,
    acceptedArtifacts = [],
    adapterId = null,
    userId = null,
    grantVersion = 1,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider execution requires a sandbox-external credential and destination broker',
      );
    }
    const root = await resolveRoot();
    const objectFormat = await readGitObjectFormat(root);
    if (!objectFormat || !isGitObjectId(baseSha, objectFormat)) {
      return failure(
        'invalid_request',
        'invalid_request',
        `baseSha must be a full ${objectFormat || 'repository'}-format commit SHA`,
      );
    }
    if (!Array.isArray(writeScope) || writeScope.some((item) => typeof item !== 'string')) {
      return failure('invalid_request', 'invalid_request', 'writeScope must be an array of paths');
    }
    const normalizedWriteScope = normalizeCollabWriteScope(writeScope);
    if (!normalizedWriteScope.ok) {
      return failure(
        'invalid_request',
        'invalid_request',
        normalizedWriteScope.message || 'writeScope is invalid',
      );
    }
    writeScope = normalizedWriteScope.value;
    if (userId !== null && (typeof userId !== 'string' || userId.trim() === '')) {
      return failure('invalid_request', 'invalid_request', 'userId must be a non-empty string');
    }
    if (!Number.isInteger(grantVersion) || grantVersion < 1) {
      return failure('invalid_request', 'invalid_request', 'grantVersion must be a positive integer');
    }
    const rootReal = await realpath(root);
    const resolvedExecutionRoot = executionRoot
      ? await realpath(path.resolve(String(executionRoot))).catch(() => null)
      : rootReal;
    if (!resolvedExecutionRoot) {
      return failure('invalid_request', 'invalid_request', 'executionRoot must be an accessible directory');
    }
    const rootCommonDir = await gitRun(
      root,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    const executionCommonDir = await gitRun(
      resolvedExecutionRoot,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    if (
      !rootCommonDir.ok
      || !executionCommonDir.ok
      || path.resolve(rootCommonDir.stdout.trim()) !== path.resolve(executionCommonDir.stdout.trim())
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        'executionRoot must belong to the same Git repository as controlRoot',
      );
    }
    const executionBranchResult = await gitRun(
      resolvedExecutionRoot,
      'symbolic-ref',
      '-q',
      '--short',
      'HEAD',
    );
    const expectedExecutionBranch = executionBranch || executionBranchResult.stdout.trim();
    if (
      !executionBranchResult.ok
      || !expectedExecutionBranch
      || executionBranchResult.stdout.trim() !== expectedExecutionBranch
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        'executionBranch must match the branch checked out at executionRoot',
      );
    }
    const inputRefsRead = normalizeIdList(inputRefs, 'inputRefs');
    if (!inputRefsRead.ok) return inputRefsRead;
    const dependenciesRead = normalizeIdList(dependencies, 'dependencies');
    if (!dependenciesRead.ok) return dependenciesRead;
    const acceptedRead = normalizeAcceptedArtifacts(
      acceptedArtifacts,
      new Set([...inputRefsRead.value, ...dependenciesRead.value]),
    );
    if (!acceptedRead.ok) return acceptedRead;
    const environmentRead = normalizeEnvironment(environment);
    if (!environmentRead.ok) return environmentRead;
    const gitInputsRead = await normalizeGitInputs({
      root,
      baseSha,
      inputRefs: inputRefsRead.value,
      gitInputs,
    });
    if (!gitInputsRead.ok) return gitInputsRead;

    // All non-mutating preflight checks finish before .gitignore or worktrees are written.
    const head = await gitRun(root, 'rev-parse', 'HEAD');
    if (!head.ok) return failure('error', 'git_error', head.stderr || head.stdout);
    if (expectedHead && head.stdout.trim() !== expectedHead) {
      return failure('paused', 'head_changed', 'controlRoot HEAD changed before worktree materialization');
    }
    const branch = await gitRun(root, 'symbolic-ref', '-q', '--short', 'HEAD');
    if (!branch.ok) {
      return failure('paused', 'branch_unavailable', 'controlRoot must be on a named task branch');
    }
    if (expectedBranch && branch.stdout.trim() !== expectedBranch) {
      return failure('paused', 'branch_changed', 'controlRoot is not on the registered task branch');
    }
    const commit = await gitRun(root, 'cat-file', '-e', `${baseSha}^{commit}`);
    if (!commit.ok) {
      return failure('invalid_request', 'unknown_reference', 'baseSha is not a commit in this repository');
    }
    const paths = runtimePaths(root, runId);
    await assertNoSymlinkComponents(root, `${COLLAB_ROOT}/${runId}`, 'collaboration runtime');
    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'worktrees', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    const tempRoot = path.join(paths.base, 'tmp', nodeId);
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'node worktree path escapes its run directory');
    }
    const fencePreflight = await preflightCollabExecutionFence({
      workspaceRoot: target,
      writeScope,
      denyReadRoots: [root],
    });
    if (!fencePreflight.ok) return fencePreflight;
    const preflightState = await readRuntimeState(
      paths.worktrees,
      emptyWorktreeState(runId),
    );
    if (!preflightState.ok) return preflightState;
    const preflightRecord = preflightState.state.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (preflightRecord?.adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider execution requires a sandbox-external credential and destination broker',
      );
    }
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active node worktree belongs to another adapter');
    }
    if (preflightRecord?.status !== 'active' && existsSync(target)) {
      return failure(
        'paused',
        'orphan_worktree',
        'node worktree path exists without a matching active runtime record',
      );
    }
    const initialStatus = await userStatusSnapshot(root);
    if (!initialStatus.ok) return initialStatus;

    return withRepoLock(root, `collab-writer:${runId}:${nodeId}`, async () => {
      const lockedHead = await gitRun(root, 'rev-parse', 'HEAD');
      const lockedBranch = await gitRun(root, 'symbolic-ref', '-q', '--short', 'HEAD');
      if (
        !lockedHead.ok
        || lockedHead.stdout.trim() !== head.stdout.trim()
        || !lockedBranch.ok
        || lockedBranch.stdout.trim() !== branch.stdout.trim()
      ) {
        return failure('paused', 'source_changed', 'controlRoot changed while waiting for the repo lock');
      }
      const acceptedInputs = await resolveAcceptedArtifactInputs({
        root,
        runId,
        baseSha,
        executionRoot: resolvedExecutionRoot,
        executionBranch: expectedExecutionBranch,
        acceptedArtifacts: acceptedRead.value,
      });
      if (!acceptedInputs.ok) return acceptedInputs;
      const artifactInputs = acceptedInputs.value;
      if (artifactInputs.length > 0) {
        try {
          await assertNoSymlinkComponents(root, targetRelative, 'writer workspace');
          await assertNoSymlinkComponents(root, path.relative(root, tempRoot), 'writer temp directory');
        } catch (error) {
          return failure('paused', 'symlink_escape', error?.message || String(error));
        }
      }
      const ignore = await ensureRuntimeIgnored(root);
      if (!ignore.ok) return ignore;
      const beforeStatus = await userStatusSnapshot(root);
      if (!beforeStatus.ok) return beforeStatus;
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const worktreeState = readWorktrees.state;
      const previous = worktreeState.worktrees.find((entry) => entry.nodeId === nodeId);
      if (previous?.status === 'active') {
        if (previous.adapterId === 'codex') {
          return failure(
            'capability_unavailable',
            'capability_unavailable',
            'unsafe Codex official-provider workspaces cannot be reused',
          );
        }
        if (previous.adapterId && adapterId && previous.adapterId !== adapterId) {
          return failure('paused', 'adapter_changed', 'active node worktree belongs to another adapter');
        }
        if (previous.baseSha !== baseSha) {
          return failure('paused', 'base_changed', 'active node worktree was created from another base');
        }
        if (
          previous.executionRoot !== resolvedExecutionRoot
          || previous.executionBranch !== expectedExecutionBranch
        ) {
          return failure(
            'paused',
            'workspace_binding_changed',
            'active node worktree belongs to another execution root or branch',
          );
        }
        const previousScope = normalizeCollabWriteScope(
          previous.writeScope,
          'previous.executionFence.writeScope',
        );
        if (!previousScope.ok) {
          return failure(
            'paused',
            'runtime_state_corrupt',
            previousScope.message || 'active node worktree has an invalid writeScope',
          );
        }
        if (!sameStringSet(previousScope.value, writeScope)) {
          return failure('paused', 'write_scope_changed', 'active node worktree has another writeScope');
        }
        if (JSON.stringify(previous.acceptedArtifacts || []) !== JSON.stringify(acceptedRead.value)) {
          return failure('paused', 'inputs_changed', 'active writer workspace has a different accepted artifact set');
        }
        const valid = await validateWorkspaceRecord({
          root,
          runId,
          nodeId,
          record: previous,
        });
        if (!valid.ok) return valid;
        let materializedInputs = null;
        if (artifactInputs.length > 0) {
          if (!previous.materializedInputs) {
            return failure('paused', 'input_snapshot_mismatch', 'active writer has no registered input snapshot');
          }
          const materialized = await materializeGitInputs({
            root,
            runId,
            nodeId,
            artifactInputs,
            previous: previous.materializedInputs,
          });
          if (!materialized.ok) return materialized;
          materializedInputs = materialized.materializedInputs;
        }
        const restored = await createCollabExecutionFence({
          workspaceRoot: valid.absolute,
          writeScope,
          tempRoot: materializedInputs ? tempRoot : previous.executionFence?.tempRoot,
          userId: previous.executionFence?.userId || null,
          grantVersion: previous.executionFence?.grantVersion || null,
          denyReadRoots: [root],
          readPaths: materializedReadPaths(materializedInputs),
        });
        if (!restored.ok) return restored;
        const previousFenceScope = normalizeCollabWriteScope(
          previous.executionFence?.writeScope,
          'previous.executionFence.writeScope',
        );
        const canonicalScopePersisted = (
          previousFenceScope.ok
          && JSON.stringify(previous.writeScope) === JSON.stringify(writeScope)
          && JSON.stringify(previousFenceScope.value)
            === JSON.stringify(writeScope)
          && JSON.stringify(previous.executionFence?.writeScope)
            === JSON.stringify(writeScope)
        );
        if (!canonicalScopePersisted) {
          previous.writeScope = [...writeScope];
          previous.executionFence = restored.fence.toRecord();
          try {
            await writeJsonState(paths.worktrees, worktreeState, {
              expectedHash: readWorktrees.hash,
            });
          } catch (error) {
            return failure(
              'error',
              'worktree_state_write_failed',
              error?.message || String(error),
            );
          }
        }
        return success('ready', {
          worktree: publicWorktree(
            {
              ...previous,
              writeScope: [...writeScope],
            },
            restored.fence,
          ),
          reused: true,
        });
      }
      if (existsSync(target)) {
        return failure(
          'paused',
          'orphan_worktree',
          'node worktree path exists without a matching active runtime record',
        );
      }
      await ensureDir(paths.checkouts);
      await ensureDir(tempRoot);
      const added = await gitRun(root, 'worktree', 'add', '--detach', target, baseSha);
      if (!added.ok) {
        return failure('error', 'git_worktree_add_failed', added.stderr || added.stdout);
      }
      let materialized = null;
      const rollback = async (reason) => {
        if (materialized?.created) {
          await rm(materialized.materializedInputs.root, { recursive: true, force: true }).catch(() => {});
        }
        const removed = await rollbackCreatedWorktree(root, target);
        return removed.ok ? reason : removed;
      };
      try {
        const actual = await realpath(target);
        const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
        if (!contained(runBase, actual)) {
          return await rollback(failure('paused', 'path_escape', 'node worktree realpath escaped its run directory'));
        }
        const afterStatus = await userStatusSnapshot(root);
        if (!afterStatus.ok) {
          return await rollback(afterStatus);
        }
        if (beforeStatus.text !== afterStatus.text) {
          return await rollback(failure(
            'paused',
            'user_state_changed',
            'controlRoot user state changed while materializing the node worktree',
          ));
        }
        if (artifactInputs.length > 0) {
          materialized = await materializeGitInputs({ root, runId, nodeId, artifactInputs });
          if (!materialized.ok) return await rollback(materialized);
        }
        const materializedInputs = materialized?.materializedInputs;
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope,
          tempRoot,
          userId,
          grantVersion,
          denyReadRoots: [root],
          readPaths: materializedReadPaths(materializedInputs),
        });
        if (!fenced.ok) {
          return await rollback(fenced);
        }
        const fence = fenced.fence;
        const record = {
          runId,
          nodeId,
          mode: 'worktree',
          path: targetRelative,
          absolutePath: actual,
          baseSha,
          objectFormat,
          executionRoot: resolvedExecutionRoot,
          executionBranch: expectedExecutionBranch,
          branch: 'detached',
          writeScope: fence.writeScope,
          inputRefs: inputRefsRead.value,
          dependencies: dependenciesRead.value,
          environment: environmentRead.value,
          gitInputs: gitInputsRead.value,
          ...(materializedInputs ? { acceptedArtifacts: acceptedRead.value, materializedInputs } : {}),
          adapterId: adapterId || previous?.adapterId || null,
          localChangesFingerprint: beforeStatus.sha256,
          executionFence: fence.toRecord(),
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        if (previous) Object.assign(previous, record);
        else worktreeState.worktrees.push(record);
        try {
          await writeJsonState(paths.worktrees, worktreeState, {
            expectedHash: readWorktrees.hash,
          });
        } catch (error) {
          return await rollback(failure('paused', 'registry_cas_failed', error?.message || String(error)));
        }
        return success('ready', {
          worktree: publicWorktree(record, fence),
          reused: false,
        });
      } catch (error) {
        return await rollback(failure('error', 'worktree_materialization_failed', error?.message || String(error)));
      }
    });
  };

  const createResultWorkspace = async ({
    runId,
    nodeId,
    baseSha,
    inputRefs,
    dependencies,
    environment,
    gitInputs,
    adapterId = null,
    userId = null,
    grantVersion = 1,
    writeScope,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider result execution requires a sandbox-external credential and destination broker',
      );
    }
    if (userId !== null && (typeof userId !== 'string' || userId.trim() === '')) {
      return failure('invalid_request', 'invalid_request', 'userId must be a non-empty string');
    }
    if (!Number.isInteger(grantVersion) || grantVersion < 1) {
      return failure('invalid_request', 'invalid_request', 'grantVersion must be a positive integer');
    }
    if (!Array.isArray(writeScope) || writeScope.some((item) => typeof item !== 'string')) {
      return failure('invalid_request', 'invalid_request', 'writeScope must be an array of paths');
    }
    const normalizedWriteScope = normalizeCollabWriteScope(writeScope);
    if (!normalizedWriteScope.ok) {
      return failure(
        'invalid_request',
        'invalid_request',
        normalizedWriteScope.message || 'writeScope is invalid',
      );
    }
    writeScope = normalizedWriteScope.value;
    const root = await resolveRoot();
    const objectFormat = await readGitObjectFormat(root);
    if (!objectFormat) {
      return failure('paused', 'git_object_format_unavailable', 'repository object format is unavailable');
    }
    const head = await gitRun(root, 'rev-parse', 'HEAD');
    if (!head.ok) return failure('error', 'git_error', head.stderr || head.stdout);
    const registeredBase = baseSha || head.stdout.trim();
    if (!isGitObjectId(registeredBase, objectFormat)) {
      return failure(
        'invalid_request',
        'invalid_request',
        `result workspace baseSha must be a full ${objectFormat} commit SHA`,
      );
    }
    const commit = await gitRun(root, 'cat-file', '-e', `${registeredBase}^{commit}`);
    if (!commit.ok) return failure('invalid_request', 'unknown_reference', 'result baseSha is unknown');
    const inputRefsRead = normalizeIdList(inputRefs, 'inputRefs');
    if (!inputRefsRead.ok) return inputRefsRead;
    const dependenciesRead = normalizeIdList(dependencies, 'dependencies');
    if (!dependenciesRead.ok) return dependenciesRead;
    const environmentRead = normalizeEnvironment(environment);
    if (!environmentRead.ok) return environmentRead;
    const gitInputsRead = await normalizeGitInputs({
      root,
      baseSha: registeredBase,
      inputRefs: inputRefsRead.value,
      gitInputs,
    });
    if (!gitInputsRead.ok) return gitInputsRead;
    const initialStatus = await userStatusSnapshot(root);
    if (!initialStatus.ok) return initialStatus;
    const paths = runtimePaths(root, runId);
    await assertNoSymlinkComponents(root, `${COLLAB_ROOT}/${runId}`, 'collaboration runtime');
    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'results', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'result workspace escapes its run directory');
    }
    const fencePreflight = await preflightCollabExecutionFence({
      workspaceRoot: target,
      writeScope,
      denyReadRoots: [root],
      readPaths: [],
      readMode: 'approved-inputs',
    });
    if (!fencePreflight.ok) return fencePreflight;
    const preflightState = await readRuntimeState(
      paths.worktrees,
      emptyWorktreeState(runId),
    );
    if (!preflightState.ok) return preflightState;
    const preflightRecord = preflightState.state.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (preflightRecord?.adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'unsafe Codex official-provider result workspaces cannot be reused',
      );
    }
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
    }
    if (preflightRecord?.status !== 'active' && existsSync(target)) {
      return failure(
        'paused',
        'orphan_workspace',
        'result workspace exists without a matching active runtime record',
      );
    }
    return withRepoLock(root, `collab-result:${runId}:${nodeId}`, async () => {
      const lockedHead = await gitRun(root, 'rev-parse', 'HEAD');
      if (!lockedHead.ok || lockedHead.stdout.trim() !== head.stdout.trim()) {
        return failure('paused', 'source_changed', 'controlRoot HEAD changed while waiting for the repo lock');
      }
      const ignore = await ensureRuntimeIgnored(root);
      if (!ignore.ok) return ignore;
      const beforeStatus = await userStatusSnapshot(root);
      if (!beforeStatus.ok) return beforeStatus;
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const state = readWorktrees.state;
      const previous = state.worktrees.find((entry) => entry.nodeId === nodeId);
      if (previous?.status === 'active') {
        if (previous.adapterId === 'codex') {
          return failure(
            'capability_unavailable',
            'capability_unavailable',
            'unsafe Codex official-provider result workspaces cannot be reused',
          );
        }
        if (previous.adapterId && adapterId && previous.adapterId !== adapterId) {
          return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
        }
        if (previous.mode !== 'result') {
          return failure('paused', 'workspace_conflict', 'node already owns an active worktree');
        }
        if (previous.baseSha !== registeredBase) {
          return failure('paused', 'base_changed', 'active result workspace was created from another base');
        }
        if (!sameStringSet(previous.writeScope, writeScope)) {
          return failure(
            'paused',
            'write_scope_changed',
            'active result workspace has another writeScope',
          );
        }
        if (
          JSON.stringify(previous.inputRefs || []) !== JSON.stringify(inputRefsRead.value)
          || JSON.stringify(previous.gitInputs || []) !== JSON.stringify(gitInputsRead.value)
          || JSON.stringify(previous.dependencies || []) !== JSON.stringify(dependenciesRead.value)
          || JSON.stringify(previous.environment || {}) !== JSON.stringify(environmentRead.value)
        ) {
          return failure(
            'paused',
            'inputs_changed',
            'active result workspace was created with another registered input set',
          );
        }
        const valid = await validateWorkspaceRecord({
          root,
          runId,
          nodeId,
          record: previous,
          requireBaseHead: false,
        });
        if (!valid.ok) return valid;
        const gitInputsValid = await validateRegisteredGitInputs(root, previous);
        if (!gitInputsValid.ok) return gitInputsValid;
        const materialized = await verifyMaterializedInputs({
          root,
          runId,
          nodeId,
          record: previous,
        });
        if (!materialized.ok) return materialized;
        const restored = await createCollabExecutionFence({
          workspaceRoot: valid.absolute,
          writeScope: previous.writeScope,
          tempRoot: previous.executionFence?.tempRoot,
          userId: previous.executionFence?.userId || null,
          grantVersion: previous.executionFence?.grantVersion || null,
          denyReadRoots: [root],
          readPaths: materializedReadPaths(previous.materializedInputs),
          readMode: 'approved-inputs',
        });
        if (!restored.ok) return restored;
        return success('ready', {
          workspace: publicWorktree({
            ...previous,
            writeScope,
          }, restored.fence),
          reused: true,
        });
      }
      if (existsSync(target)) {
        return failure(
          'paused',
          'orphan_workspace',
          'result workspace exists without a matching active runtime record',
        );
      }
      const materialized = await materializeGitInputs({
        root,
        runId,
        nodeId,
        gitInputs: gitInputsRead.value,
      });
      if (!materialized.ok) return materialized;
      const materializedInputs = materialized.materializedInputs;
      let tempRoot = null;
      let createdTargetIdentity = null;
      let createdTempIdentity = null;
      try {
        await ensureDir(path.dirname(target));
        await mkdir(target, { mode: 0o700 });
        createdTargetIdentity = await workspaceDirectoryIdentity(target);
        tempRoot = path.join(target, '.tmp');
        await mkdir(tempRoot, { mode: 0o700 });
        createdTempIdentity = await workspaceDirectoryIdentity(tempRoot);
        const actual = await realpath(target);
        const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
        if (!contained(runBase, actual)) throw new Error('result workspace realpath escaped its run directory');
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope,
          denyReadRoots: [root],
          readPaths: materializedReadPaths(materializedInputs),
          readMode: 'approved-inputs',
          tempRoot,
          userId,
          grantVersion,
        });
        if (!fenced.ok) throw new Error(fenced.message);
        const afterStatus = await userStatusSnapshot(root);
        if (!afterStatus.ok) throw new Error(afterStatus.message);
        if (beforeStatus.text !== afterStatus.text) {
          throw new Error('controlRoot user state changed while creating the result workspace');
        }
        const record = {
          runId,
          nodeId,
          mode: 'result',
          path: targetRelative,
          absolutePath: actual,
          baseSha: registeredBase,
          objectFormat,
          branch: null,
          writeScope: fenced.fence.writeScope,
          inputRefs: inputRefsRead.value,
          dependencies: dependenciesRead.value,
          environment: environmentRead.value,
          gitInputs: gitInputsRead.value,
          materializedInputs,
          adapterId: adapterId || previous?.adapterId || null,
          localChangesFingerprint: beforeStatus.sha256,
          executionFence: fenced.fence.toRecord(),
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        if (previous) {
          Object.assign(previous, record);
          for (const field of ['release', 'releaseCleanup', 'releaseIntent', 'releasedAt']) {
            delete previous[field];
          }
        } else state.worktrees.push(record);
        await writeJsonState(paths.worktrees, state, { expectedHash: readWorktrees.hash });
        return success('ready', {
          workspace: publicWorktree(record, fenced.fence),
          reused: false,
        });
      } catch (error) {
        if (createdTargetIdentity) {
          const currentTarget = await workspaceDirectoryIdentity(target).catch(() => null);
          if (currentTarget && sameWorkspaceIdentity(createdTargetIdentity, currentTarget)) {
            if (createdTempIdentity) {
              const currentTemp = await workspaceDirectoryIdentity(tempRoot).catch(() => null);
              if (currentTemp && sameWorkspaceIdentity(createdTempIdentity, currentTemp)) {
                await rmdir(tempRoot).catch(() => {});
              }
            }
            await rmdir(target).catch(() => {});
          }
        }
        if (materialized.created === true) {
          await rm(materializedInputs.root, { recursive: true, force: true }).catch(() => {});
        }
        return failure('error', 'result_workspace_failed', error?.message || String(error));
      }
    });
  };

  const artifactBytes = async ({ runId, nodeId, ref }) => {
    const root = await resolveRoot();
    const objectFormat = await readGitObjectFormat(root);
    if (!objectFormat) {
      return failure('paused', 'git_object_format_unavailable', 'repository object format is unavailable');
    }
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const paths = runtimePaths(root, runId);
    const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
    if (!readWorktrees.ok) return readWorktrees;
    const worktreeState = readWorktrees.state;
    const worktree = worktreeState.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (!worktree) {
      return failure('not_found', 'unknown_worktree', 'artifact owner worktree is not active');
    }
    const workspace = await validateWorkspaceRecord({
      root,
      runId,
      nodeId,
      record: worktree,
      requireBaseHead: false,
    });
    if (!workspace.ok) return workspace;
    const worktreePath = workspace.absolute;
    const gitInputsValid = await validateRegisteredGitInputs(root, worktree);
    if (!gitInputsValid.ok) return gitInputsValid;
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
      return failure('invalid_request', 'invalid_request', 'artifact ref must be an object');
    }
    const filePath = relativePath(ref.path);
    if (!filePath) {
      return failure(
        'invalid_request',
        'invalid_request',
        'artifact path must be repository-relative without traversal',
      );
    }
    if (ref.kind === 'file') {
      const absolute = path.resolve(worktreePath, ...filePath.split('/'));
      if (!contained(worktreePath, absolute)) {
        return failure('invalid_request', 'path_escape', 'artifact path escapes the node worktree');
      }
      const read = await readVerifiedArtifactFile({
        root: worktreePath,
        relative: filePath,
        label: 'artifact',
        maxBytes: MAX_ARTIFACT_BYTES,
        capability: fileArtifactReadCapability,
      });
      if (!read.ok) return read;
      return success('read', { bytes: read.bytes, worktree });
    }
    if (ref.kind === 'git') {
      const source = ref.source || 'input';
      if (source === 'input') {
        if (!safeId(ref.inputRef)) {
          return failure(
            'invalid_request',
            'unknown_input_ref',
            'input git artifact requires a registered inputRef',
          );
        }
        const registered = (worktree.gitInputs || []).find(
          (input) => input.inputRef === ref.inputRef && input.path === filePath,
        );
        if (!registered) {
          return failure(
            'invalid_request',
            'unknown_input_ref',
            'git artifact is not registered to this node/run input set',
          );
        }
        if (ref.object && ref.object !== registered.resolvedCommit) {
          return failure(
            'paused',
            'unapproved_git_input',
            'git artifact object differs from the resolved registered input',
          );
        }
        const bytes = await gitOutput(root, registered.resolvedCommit, filePath);
        if (!bytes) {
          return failure('not_found', 'artifact_not_found', 'git artifact path does not exist in the object');
        }
        if (bytes.length > MAX_ARTIFACT_BYTES) {
          return failure('paused', 'artifact_too_large', 'git artifact exceeds the registration size limit');
        }
        return success('read', {
          bytes,
          worktree,
          gitMeta: {
            source: 'input',
            inputRef: registered.inputRef,
            resolvedCommit: registered.resolvedCommit,
            resolvedTree: registered.resolvedTree,
          },
        });
      }
      if (source === 'output') {
        if (ref.inputRef !== undefined) {
          return failure(
            'invalid_request',
            'invalid_request',
            'node output git artifact must not claim an inputRef',
          );
        }
        if (
          typeof ref.object !== 'string'
          || !/^[A-Za-z0-9._/@^~-]+$/.test(ref.object)
        ) {
          return failure(
            'invalid_request',
            'invalid_request',
            'node output git artifact requires a resolvable object',
          );
        }
        const commit = await gitRun(worktreePath, 'rev-parse', '--verify', `${ref.object}^{commit}`);
        const tree = await gitRun(worktreePath, 'rev-parse', '--verify', `${ref.object}^{tree}`);
        const head = await gitRun(worktreePath, 'rev-parse', 'HEAD');
        if (!commit.ok || !tree.ok || !head.ok) {
          return failure('not_found', 'unknown_reference', 'node output git object is unavailable');
        }
        const resolvedCommit = commit.stdout.trim();
        const nodeHead = head.stdout.trim();
        const resolvedTree = tree.stdout.trim();
        if (
          !isGitObjectId(resolvedCommit, objectFormat)
          || !isGitObjectId(nodeHead, objectFormat)
          || !isGitObjectId(resolvedTree, objectFormat)
        ) {
          return failure(
            'paused',
            'unapproved_git_output',
            'node output resolved to an unexpected Git object format',
          );
        }
        const fromBase = resolvedCommit === worktree.baseSha
          ? { ok: false }
          : await gitRun(root, 'merge-base', '--is-ancestor', worktree.baseSha, resolvedCommit);
        const inNodeHead = await gitRun(root, 'merge-base', '--is-ancestor', resolvedCommit, nodeHead);
        if (!fromBase.ok || !inNodeHead.ok) {
          return failure(
            'paused',
            'unapproved_git_output',
            'node output must descend from the registered base and belong to the current worktree HEAD',
          );
        }
        const exists = await gitRun(worktreePath, 'cat-file', '-e', `${resolvedCommit}:${filePath}`);
        if (!exists.ok) {
          return failure('not_found', 'artifact_not_found', 'node output path does not exist in the commit');
        }
        const bytes = await gitOutput(worktreePath, resolvedCommit, filePath);
        if (!bytes) {
          return failure('not_found', 'artifact_not_found', 'node output path is unreadable');
        }
        if (bytes.length > MAX_ARTIFACT_BYTES) {
          return failure('paused', 'artifact_too_large', 'git artifact exceeds the registration size limit');
        }
        return success('read', {
          bytes,
          worktree,
          gitMeta: {
            source: 'output',
            resolvedCommit,
            resolvedTree,
            nodeHeadAtRegistration: nodeHead,
          },
        });
      }
      return failure(
        'invalid_request',
        'invalid_request',
        'git artifact source must be input or output',
      );
    }
    return failure('invalid_request', 'invalid_request', 'artifact ref.kind must be file or git');
  };

  const captureTurnOutput = async ({
    capability,
  } = {}) => {
    let facts = captureAuthority?.read?.(capability) || null;
    if (!facts) {
      return failure(
        'unauthorized',
        'capture_capability_required',
        'Git tree capture requires a capability minted from the committed coordinator turn',
      );
    }
    if (typeof captureAuthority?.verify !== 'function') {
      return failure(
        'unauthorized',
        'capture_authority_unavailable',
        'Git tree capture requires a fresh authoritative ledger verifier',
      );
    }
    const verified = await captureAuthority.verify(facts);
    if (!verified?.ok || !verified.facts) {
      return failure(
        'paused',
        verified?.code || 'stale_turn',
        verified?.message || 'capture facts no longer match the authoritative ledger',
      );
    }
    facts = verified.facts;
    const {
      runId,
      nodeId,
      turnId,
      grantVersion,
      baseSha,
      executionRoot,
      executionBranch,
      planRevision,
      nodeRevision,
      attempt,
      inputSnapshot,
      resultId,
      resultDigest,
    } = facts;
    const root = await resolveRoot();
    const objectFormat = await readGitObjectFormat(root);
    if (
      !safeId(runId)
      || !safeId(nodeId)
      || !safeId(turnId)
      || !safeId(resultId)
      || !Number.isInteger(grantVersion)
      || grantVersion < 1
      || !objectFormat
      || !isGitObjectId(baseSha, objectFormat)
      || typeof executionRoot !== 'string'
      || !path.isAbsolute(executionRoot)
      || typeof executionBranch !== 'string'
      || executionBranch.trim() === ''
      || !Number.isInteger(planRevision)
      || !Number.isInteger(nodeRevision)
      || !Number.isInteger(attempt)
      || !inputSnapshot
      || typeof inputSnapshot !== 'object'
      || !/^sha256:[0-9a-f]{64}$/.test(String(resultDigest || ''))
    ) {
      return failure('unauthorized', 'capture_capability_invalid', 'capture capability facts are invalid');
    }
    return withRepoLock(root, `collab-capture:${runId}:${nodeId}:${turnId}`, async () => {
      try {
        await assertRuntimeRoot(root, runId);
      } catch (error) {
        return failure('paused', 'symlink_escape', error?.message || String(error));
      }
      const paths = runtimePaths(root, runId);
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const worktree = readWorktrees.state.worktrees.find(
        (entry) => entry.nodeId === nodeId,
      );
      if (!worktree || worktree.status !== 'active') {
        return failure('not_found', 'unknown_worktree', 'capture requires an active registered writer workspace');
      }
      if (worktree.mode !== 'worktree') {
        return failure('paused', 'unsupported_mode', 'Git tree capture requires a writer worktree');
      }
      const workspace = await validateWorkspaceRecord({
        root,
        runId,
        nodeId,
        record: worktree,
      });
      if (!workspace.ok) return workspace;
      if (worktree.executionFence.grantVersion !== grantVersion) {
        return failure(
          'paused',
          'grant_version_changed',
          'capture grantVersion does not match the registered writer authorization',
        );
      }
      if (
        worktree.baseSha !== baseSha
        || worktree.executionRoot !== executionRoot
        || worktree.executionBranch !== executionBranch
      ) {
        return failure(
          'paused',
          'workspace_binding_changed',
          'capture facts do not match the registered workspace binding',
        );
      }

      const captured = await captureWorkspaceTree({
        workspace: workspace.absolute,
        worktree,
      });
      if (!captured.ok) return captured;
      const stillCurrent = await captureAuthority.verify(facts);
      if (!stillCurrent?.ok || !stillCurrent.facts) {
        await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
        return failure(
          'paused',
          stillCurrent?.code || 'stale_turn',
          stillCurrent?.message || 'capture facts changed during quarantine capture',
        );
      }
      const manifest = await treeManifest(root, captured.resolvedTree, captured.gitEnv);
      if (!manifest.ok) return manifest;
      const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
      if (!readArtifacts.ok) return readArtifacts;
      const priorTree = readArtifacts.state.artifacts.find(
        (entry) =>
          entry.nodeId === nodeId
          && entry.ref?.kind === 'git_tree'
          && entry.ref.resolvedTree === captured.resolvedTree,
      );
      if (priorTree && priorTree.turnId !== turnId) {
        await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
        return failure(
          'paused',
          'turn_output_reused',
          'a different completed turn already owns the same Git tree',
        );
      }
      const priorTurn = readArtifacts.state.artifacts.find(
        (entry) =>
          entry.nodeId === nodeId
          && entry.turnId === turnId
          && entry.ref?.kind === 'git_tree',
      );
      if (priorTurn) {
        if (priorTurn.ref.resolvedTree !== captured.resolvedTree) {
          await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
          return failure(
            'paused',
            'turn_output_changed',
            'completed turn output changed after its Git tree was captured',
          );
        }
        if (
          priorTurn.ref.baseSha !== worktree.baseSha
          || priorTurn.ref.grantVersion !== grantVersion
          || priorTurn.ref.executionRoot !== worktree.executionRoot
          || priorTurn.ref.executionBranch !== worktree.executionBranch
          || priorTurn.ref.planRevision !== planRevision
          || priorTurn.ref.nodeRevision !== nodeRevision
          || priorTurn.ref.attempt !== attempt
          || priorTurn.ref.resultId !== resultId
          || priorTurn.ref.resultDigest !== resultDigest
          || JSON.stringify(priorTurn.ref.inputSnapshot) !== JSON.stringify(inputSnapshot)
        ) {
          return failure(
            'paused',
            'turn_binding_changed',
            'captured turn tree belongs to another baseline or authorization version',
          );
        }
        const registered = await registerArtifactRecord({
          root,
          readArtifacts,
          artifact: structuredClone(priorTurn),
          pinObject: captured.resolvedTree,
        });
        if (!registered.ok) return registered;
        await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
        return success('captured', {
          artifact: registered.artifact,
          artifactId: registered.artifact.artifactId,
          resolvedTree: registered.artifact.ref.resolvedTree,
          baseSha: registered.artifact.ref.baseSha,
          grantVersion: registered.artifact.ref.grantVersion,
          changedPaths: captured.changedPaths,
          replayed: true,
          recoveredFromRef: registered.recoveredFromRef === true,
        });
      }

      const artifact = {
        runId,
        nodeId,
        turnId,
        ref: {
          kind: 'git_tree',
          source: 'output',
          baseSha: worktree.baseSha,
          executionRoot: worktree.executionRoot,
          executionBranch: worktree.executionBranch,
          grantVersion,
          planRevision,
          nodeRevision,
          attempt,
          inputSnapshot: structuredClone(inputSnapshot),
          resultId,
          resultDigest,
          resolvedTree: captured.resolvedTree,
        },
        sha256: manifest.sha256,
        bytes: manifest.bytes.length,
        registeredAt: new Date().toISOString(),
      };
      try {
        await promoteQuarantineObjects(
          captured.quarantineObjects,
          captured.formalObjects,
          captured.objectFormat,
        );
        const promoted = await gitRun(root, 'cat-file', '-e', captured.resolvedTree);
        if (!promoted.ok) throw new Error('promoted Git tree is not readable from the formal object database');
      } catch (error) {
        await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
        return failure(
          'effect_unknown',
          'capture_promotion_unknown',
          `quarantine promotion did not complete cleanly: ${error?.message || error}`,
        );
      }
      if (!(await verifyCaptureSnapshots(workspace.absolute, captured.snapshots))) {
        await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
        return failure(
          'effect_unknown',
          'capture_toctou',
          'writer changed while verified objects were promoted; artifact was not registered',
        );
      }
      const registered = await registerArtifactRecord({
        root,
        readArtifacts,
        artifact,
        pinObject: captured.resolvedTree,
      });
      if (!registered.ok) return registered;
      await rm(captured.quarantineRoot, { recursive: true, force: true }).catch(() => {});
      return success('captured', {
        artifact: registered.artifact,
        artifactId: registered.artifact.artifactId,
        resolvedTree: registered.artifact.ref.resolvedTree,
        baseSha: registered.artifact.ref.baseSha,
        grantVersion: registered.artifact.ref.grantVersion,
        changedPaths: captured.changedPaths,
        replayed: registered.replayed,
        recoveredFromRef: registered.recoveredFromRef === true,
      });
    });
  };

  const recordArtifact = async ({
    runId,
    nodeId,
    turnId,
    ref,
    expectedSha256,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId) || !safeId(turnId)) {
      return failure('invalid_request', 'invalid_request', 'runId, nodeId, and turnId must be safe ids');
    }
    const expected = normalizeExpectedDigest(expectedSha256);
    if (expected === '') {
      return failure('invalid_request', 'invalid_request', 'expectedSha256 must be a non-empty digest');
    }
    const root = await resolveRoot();
    return withRepoLock(root, `collab-artifact:${runId}:${nodeId}`, async () => {
      const owned = await artifactBytes({ runId, nodeId, ref });
      if (!owned.ok) return owned;
      const digest = sha256(owned.bytes);
      if (expected && expected !== digest) {
        return failure(
          'paused',
          'artifact_hash_mismatch',
          'artifact bytes do not match the registered hash',
          { expected, actual: digest },
        );
      }
      const paths = runtimePaths(root, runId);
      const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
      if (!readArtifacts.ok) return readArtifacts;
      const artifact = {
        runId,
        nodeId,
        turnId,
        ref: {
          kind: ref.kind,
          path: relativePath(ref.path),
          ...(owned.gitMeta || {}),
        },
        sha256: digest,
        bytes: owned.bytes.length,
        registeredAt: new Date().toISOString(),
      };
      if (ref.kind === 'file') {
        artifact.artifactId = artifactIdentity(artifact);
        const durable = await persistDurableFileArtifact({
          root,
          runId,
          artifactId: artifact.artifactId,
          bytes: owned.bytes,
          digest,
          capability: fileArtifactReadCapability,
        });
        if (!durable.ok) return durable;
        artifact.durableBytes = durable.durableBytes;
      }
      return registerArtifactRecord({
        root,
        readArtifacts,
        artifact,
        pinObject: ref.kind === 'git' ? owned.gitMeta.resolvedCommit : null,
      });
    });
  };

  const verifyArtifact = async ({ runId, artifactId, expectedKind } = {}) => {
    if (!safeId(runId) || !safeId(artifactId)) {
      return failure('invalid_request', 'invalid_request', 'runId and artifactId are required');
    }
    const root = await resolveRoot();
    const objectFormat = await readGitObjectFormat(root);
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const paths = runtimePaths(root, runId);
    const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
    if (!readArtifacts.ok) return readArtifacts;
    const artifactState = readArtifacts.state;
    const artifact = artifactState.artifacts.find((entry) => entry.artifactId === artifactId);
    if (!artifact) return failure('not_found', 'not_found', 'artifact is not registered');
    if (
      artifact.runId !== runId
      || !safeId(artifact.nodeId)
      || !safeId(artifact.turnId)
      || !artifact.ref
      || !/^sha256:[0-9a-f]{64}$/.test(String(artifact.sha256 || ''))
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'registered artifact metadata is incomplete or crosses its run',
      );
    }
    if (expectedKind && artifact.ref.kind !== expectedKind) {
      return failure('paused', 'artifact_input_mismatch', 'registered artifact has an unexpected kind');
    }
    let actual;
    let resolvedTree = null;
    if (artifact.ref.kind === 'git_tree') {
      if (
        artifact.ref.source !== 'output'
        || !objectFormat
        || !isGitObjectId(artifact.ref.baseSha, objectFormat)
        || !path.isAbsolute(String(artifact.ref.executionRoot || ''))
        || typeof artifact.ref.executionBranch !== 'string'
        || artifact.ref.executionBranch.trim() === ''
        || !Number.isInteger(artifact.ref.grantVersion)
        || artifact.ref.grantVersion < 1
        || !isGitObjectId(artifact.ref.resolvedTree, objectFormat)
        || !/^sha256:[0-9a-f]{64}$/.test(String(artifact.ref.resultDigest || ''))
        || artifact.ref.durableRef
          !== `refs/relay/collab/${runId}/artifacts/${artifact.artifactId}`
        || artifact.ref.path !== undefined
      ) {
        return failure('paused', 'runtime_state_corrupt', 'registered Git tree artifact metadata is invalid');
      }
      const liveRef = await gitRun(
        root,
        'rev-parse',
        '--verify',
        '--quiet',
        artifact.ref.durableRef,
      );
      const liveTree = await gitRun(
        root,
        'rev-parse',
        '--verify',
        '--quiet',
        `${artifact.ref.durableRef}^{tree}`,
      );
      const liveType = await gitRun(root, 'cat-file', '-t', artifact.ref.durableRef);
      if (
        !liveRef.ok
        || !liveTree.ok
        || !liveType.ok
        || liveRef.stdout.trim() !== artifact.ref.resolvedTree
        || liveTree.stdout.trim() !== artifact.ref.resolvedTree
        || liveType.stdout.trim() !== 'tree'
      ) {
        return failure(
          'paused',
          'artifact_tree_mismatch',
          'durable Git tree ref no longer matches the registered tree',
        );
      }
      const manifest = await treeManifest(root, liveTree.stdout.trim());
      if (!manifest.ok) return manifest;
      actual = manifest.sha256;
      resolvedTree = liveTree.stdout.trim();
    } else if (artifact.ref.kind === 'git') {
      const source = artifact.ref.source || 'input';
      if (
        !['input', 'output'].includes(source)
        || !objectFormat
        || !isGitObjectId(artifact.ref.resolvedCommit, objectFormat)
        || !isGitObjectId(artifact.ref.resolvedTree, objectFormat)
        || artifact.ref.durableRef
          !== `refs/relay/collab/${runId}/artifacts/${artifact.artifactId}`
        || (source === 'input' && !safeId(artifact.ref.inputRef))
        || (
          source === 'output'
          && (
            artifact.ref.inputRef !== undefined
            || !isGitObjectId(artifact.ref.nodeHeadAtRegistration, objectFormat)
          )
        )
      ) {
        return failure('paused', 'runtime_state_corrupt', 'registered git artifact metadata is invalid');
      }
      const durable = await gitRun(
        root,
        'rev-parse',
        '--verify',
        '--quiet',
        artifact.ref.durableRef,
      );
      if (!durable.ok || durable.stdout.trim() !== artifact.ref.resolvedCommit) {
        return failure('paused', 'artifact_ref_missing', 'durable git artifact ref is missing or moved');
      }
      const bytes = await gitOutput(
        root,
        artifact.ref.resolvedCommit,
        artifact.ref.path,
      );
      if (!bytes) return failure('not_found', 'artifact_not_found', 'durable git artifact is unreadable');
      actual = sha256(bytes);
    } else {
      const durable = await readDurableFileArtifact({
        root,
        artifact,
        capability: fileArtifactReadCapability,
      });
      if (!durable.ok) return durable;
      if (durable.present) {
        actual = sha256(durable.bytes);
      } else {
        const current = await artifactBytes({
          runId: artifact.runId,
          nodeId: artifact.nodeId,
          ref: artifact.ref,
        });
        if (!current.ok) return current;
        actual = sha256(current.bytes);
      }
    }
    if (actual !== artifact.sha256) {
      return failure(
        'paused',
        'artifact_hash_mismatch',
        'artifact bytes changed after registration',
        { expected: artifact.sha256, actual },
      );
    }
    return success('verified', {
      artifact: structuredClone(artifact),
      actual,
      ...(resolvedTree ? { resolvedTree } : {}),
    });
  };

  const releaseWriterWorktree = async ({
    runId,
    nodeId,
    beforeResultWorkspaceDelete = null,
    afterResultWorkspaceFileDelete = null,
    afterResultWorkspaceCleanupPersisted = null,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId are required');
    }
    const root = await resolveRoot();
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    return withRepoLock(root, `collab-release:${runId}:${nodeId}`, async () => {
      const paths = runtimePaths(root, runId);
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const worktreeState = readWorktrees.state;
      let stateHash = readWorktrees.hash;
      const worktree = worktreeState.worktrees.find((entry) => entry.nodeId === nodeId);
      if (!worktree) return failure('not_found', 'not_found', 'node worktree is not registered');
      if (worktree.status === 'released') {
        return success('released', {
          worktree: structuredClone(worktree),
          ...(worktree.release?.cleanup || worktree.releaseCleanup
            ? { cleanup: structuredClone(worktree.release?.cleanup || worktree.releaseCleanup) }
            : {}),
        });
      }
      if (worktree.status === 'preserved') {
        const release = worktree.release || {};
        return Object.assign(
          failure(
            'preserved',
            release.code || 'result_release_identity_unlink_unavailable',
            release.message || 'result workspace is preserved without identity-bound leaf unlink',
            {
              ...(release.details || {}),
              terminal: true,
              worktree: structuredClone(worktree),
            },
          ),
          {
            retryable: false,
            recoveryRequired: true,
            ...(release.cleanup ? { cleanup: structuredClone(release.cleanup) } : {}),
          },
        );
      }
      if (!['active', 'releasing'].includes(worktree.status)) {
        return failure(
          'paused',
          'runtime_state_corrupt',
          'node worktree has an unsupported release status',
        );
      }

      const workspace = await validateWorkspaceRecord({
        root,
        runId,
        nodeId,
        record: worktree,
        requireBaseHead: false,
        allowedStatuses: ['active', 'releasing'],
        allowMissing: worktree.status === 'releasing',
      });
      if (!workspace.ok) return workspace;

      const restoreActive = async (message, code, details = null) => {
        if (worktree.status === 'releasing') {
          worktree.status = 'active';
          delete worktree.releaseIntent;
          try {
            stateHash = await writeJsonState(paths.worktrees, worktreeState, {
              expectedHash: stateHash,
            });
          } catch (error) {
            return failure(
              'paused',
              'registry_cas_failed',
              `worktree was preserved but release intent could not be cleared: ${error?.message || error}`,
            );
          }
        }
        return failure('preserved', code, message, details);
      };
      const releasePlanErrorCode = (error) => (
        error?.capabilityCode
        || error?.artifactCode
        || (['ELOOP', 'ENOTDIR'].includes(error?.code)
          ? 'artifact_identity_changed'
          : error?.code)
        || 'workspace_status_unavailable'
      );

      let releasePlan = null;
      let releaseCleanup = null;
      if (!workspace.missing) {
        const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
        if (!readArtifacts.ok) return readArtifacts;
        if (worktree.mode === 'result') {
          try {
            releasePlan = await resultWorkspaceReleasePlan({
              root,
              nodeId,
              absolute: workspace.absolute,
              artifacts: readArtifacts.state.artifacts,
              capability: resultRelease,
            });
          } catch (error) {
            return restoreActive(
              error?.message || String(error),
              releasePlanErrorCode(error),
            );
          }
          if (!releasePlan.ok) {
            return restoreActive(
              releasePlan.message,
              releasePlan.code,
              releasePlan.details,
            );
          }
          if (releasePlan.allowedFiles.length > 0) {
            const preservedEntries = releasePlan.allowedFiles.map((relative) => ({
              path: relative,
              reason: 'identity_bound_unlink_unavailable',
            }));
            const cleanup = {
              strategy: 'preserve',
              files: [],
              directories: [],
              preserved: preservedEntries,
            };
            const message = [
              'result workspace contains file entries, but portable Node cannot bind',
              'an unlink to the already-opened file identity',
            ].join(' ');
            const release = {
              status: 'preserved',
              code: 'result_release_identity_unlink_unavailable',
              message,
              strategy: 'identity_unlink_unavailable',
              terminal: true,
              cleanup,
              recordedAt: new Date().toISOString(),
            };
            worktree.status = 'preserved';
            worktree.release = release;
            delete worktree.releaseIntent;
            try {
              stateHash = await writeJsonState(paths.worktrees, worktreeState, {
                expectedHash: stateHash,
              });
            } catch (error) {
              return Object.assign(
                failure(
                  'effect_unknown',
                  'effect_unknown',
                  `result workspace was preserved but its terminal registry CAS failed: ${error?.message || error}`,
                  {
                    worktree: structuredClone(worktree),
                    preserved: preservedEntries,
                  },
                ),
                {
                  retryable: false,
                  recoveryRequired: true,
                  cleanup: structuredClone(cleanup),
                },
              );
            }
            return Object.assign(
              failure(
                'preserved',
                release.code,
                release.message,
                {
                  preserved: preservedEntries,
                  worktree: structuredClone(worktree),
                  terminal: true,
                },
              ),
              {
                retryable: false,
                recoveryRequired: true,
                cleanup: structuredClone(cleanup),
              },
            );
          }
        } else if (
          readArtifacts.state.artifacts.some(
            (artifact) => artifact.nodeId === nodeId && artifact.ref.kind === 'file',
          )
        ) {
          return restoreActive(
            'node worktree still backs a registered file artifact',
            'artifact_referenced',
          );
        }
        if (worktree.mode !== 'result') {
          const status = await gitRun(
            workspace.absolute,
            '-c',
            'core.quotePath=false',
            'status',
            '--porcelain',
            '-uall',
            '--ignored=matching',
          );
          if (!status.ok) {
            return restoreActive(
              status.stderr || status.stdout || 'cannot inspect node worktree status',
              'worktree_status_unavailable',
            );
          }
          if (status.stdout.trim() !== '') {
            return restoreActive(
              'worktree has untracked, ignored, or modified local content and was preserved',
              'worktree_not_clean',
            );
          }
        }
        if (worktree.status === 'active') {
          worktree.status = 'releasing';
          worktree.releaseIntent = {
            path: worktree.path,
            recordedAt: new Date().toISOString(),
          };
          try {
            stateHash = await writeJsonState(paths.worktrees, worktreeState, {
              expectedHash: stateHash,
            });
          } catch (error) {
            return failure(
              'paused',
              'registry_cas_failed',
              `release intent could not be persisted: ${error?.message || error}`,
            );
          }
        }
        if (worktree.mode === 'result') {
          let confirmedPlan;
          try {
            confirmedPlan = await resultWorkspaceReleasePlan({
              root,
              nodeId,
              absolute: workspace.absolute,
              artifacts: readArtifacts.state.artifacts,
              capability: resultRelease,
            });
          } catch (error) {
            return restoreActive(
              error?.message || String(error),
              releasePlanErrorCode(error),
            );
          }
          if (!confirmedPlan.ok) {
            return restoreActive(
              confirmedPlan.message,
              confirmedPlan.code,
              confirmedPlan.details,
            );
          }
          if (
            !sameWorkspaceReleaseTopology(confirmedPlan, releasePlan)
            || !sameWorkspaceIdentity(confirmedPlan.identity, releasePlan.identity)
          ) {
            return restoreActive(
              'result workspace changed while release intent was persisted',
              'workspace_not_clean',
            );
          }
          if (beforeResultWorkspaceDelete !== null) {
            if (typeof beforeResultWorkspaceDelete !== 'function') {
              return restoreActive(
                'beforeResultWorkspaceDelete must be a function',
                'invalid_request',
              );
            }
          }
          if (afterResultWorkspaceFileDelete !== null) {
            if (typeof afterResultWorkspaceFileDelete !== 'function') {
              return restoreActive(
                'afterResultWorkspaceFileDelete must be a function',
                'invalid_request',
              );
            }
          }
          if (afterResultWorkspaceCleanupPersisted !== null) {
            if (typeof afterResultWorkspaceCleanupPersisted !== 'function') {
              return restoreActive(
                'afterResultWorkspaceCleanupPersisted must be a function',
                'invalid_request',
              );
            }
          }
          if (beforeResultWorkspaceDelete !== null) {
            try {
              await beforeResultWorkspaceDelete({
                path: workspace.absolute,
                plan: structuredClone(confirmedPlan),
              });
            } catch (error) {
              return restoreActive(
                error?.message || String(error),
                'workspace_identity_mismatch',
              );
            }
          }
          let quarantineParent = null;
          let quarantineWorkspace = null;
          let moved = false;
          let workspaceRemoved = false;
          let cleanupWarning = null;
          const rollbackQuarantine = async () => {
            if (moved) {
              const original = await lstat(workspace.absolute).catch(() => null);
              if (!original) {
                await rename(quarantineWorkspace, workspace.absolute).catch(() => {});
              }
            }
          };
          try {
            const beforeMove = await workspaceDirectoryIdentity(workspace.absolute);
            if (!sameWorkspaceIdentity(beforeMove, confirmedPlan.identity)) {
              throw Object.assign(
                new Error('result workspace identity changed before quarantine'),
                { code: 'workspace_identity_mismatch' },
              );
            }
            quarantineParent = await mkdtemp(path.join(
              path.dirname(workspace.absolute),
              '.release-',
            ));
            const quarantineParentIdentity = await workspaceDirectoryIdentity(
              quarantineParent,
            );
            quarantineWorkspace = path.join(quarantineParent, 'workspace');
            await rename(workspace.absolute, quarantineWorkspace);
            moved = true;
            const movedIdentity = await workspaceDirectoryIdentity(quarantineWorkspace);
            if (!sameWorkspaceInode(movedIdentity, confirmedPlan.identity)) {
              throw Object.assign(
                new Error('quarantined result workspace has a different identity'),
                { code: 'workspace_identity_mismatch' },
              );
            }
            const grandparentIdentity = await workspaceDirectoryIdentity(
              path.dirname(quarantineParent),
            );
            const quarantinedPlan = await resultWorkspaceReleasePlan({
              root,
              nodeId,
              absolute: quarantineWorkspace,
              artifacts: readArtifacts.state.artifacts,
              capability: resultRelease,
            });
            if (!quarantinedPlan.ok) {
              throw Object.assign(
                new Error(quarantinedPlan.message),
                {
                  code: quarantinedPlan.code,
                  details: quarantinedPlan.details,
                },
              );
            }
            if (!sameWorkspaceReleaseTopology(quarantinedPlan, confirmedPlan)) {
              throw Object.assign(
                new Error('result workspace topology changed during quarantine'),
                { code: 'workspace_identity_mismatch' },
              );
            }
            let workspaceTree = null;
            let parentTree = null;
            let grandparentTree = null;
            try {
              workspaceTree = await createHeldReleaseTree({
                capability: resultRelease,
                root: quarantineWorkspace,
                expectedIdentity: movedIdentity,
              });
              parentTree = await createHeldReleaseTree({
                capability: resultRelease,
                root: quarantineParent,
                expectedIdentity: quarantineParentIdentity,
              });
              grandparentTree = await createHeldReleaseTree({
                capability: resultRelease,
                root: path.dirname(quarantineParent),
                expectedIdentity: grandparentIdentity,
              });
              for (const relative of [...quarantinedPlan.allowedDirectories].reverse()) {
                await workspaceTree.openDirectory(relative);
              }

              for (const relative of quarantinedPlan.allowedDirectories) {
                await removeHeldReleaseDirectory({
                  tree: workspaceTree,
                  relative,
                });
              }
              await workspaceTree.close();
              await removeHeldReleaseDirectory({
                tree: parentTree,
                relative: 'workspace',
              });
              workspaceRemoved = true;
              await parentTree.close();
              await removeHeldReleaseDirectory({
                tree: grandparentTree,
                relative: path.basename(quarantineParent),
              });
              quarantineParent = null;
            } finally {
              await workspaceTree?.close().catch(() => {});
              await parentTree?.close().catch(() => {});
              await grandparentTree?.close().catch(() => {});
            }
          } catch (error) {
            if (workspaceRemoved) {
              cleanupWarning = {
                code: error?.code || 'workspace_cleanup_failed',
                message: error?.message || String(error),
                path: quarantineParent,
              };
            } else {
              await rollbackQuarantine();
              return restoreActive(
                error?.message || String(error),
                error?.code || 'workspace_remove_failed',
                error?.details || {
                  preserved: [{
                    path: workspace.absolute,
                    reason: 'workspace_identity_mismatch',
                  }],
                },
              );
            }
          }
          releasePlan = {
            ...confirmedPlan,
            preserved: [],
            strategy: 'directory_entries',
            ...(cleanupWarning ? { cleanupWarning } : {}),
          };
          releaseCleanup = {
            strategy: 'directory_entries',
            files: confirmedPlan.allowedFiles,
            directories: confirmedPlan.allowedDirectories,
            preserved: confirmedPlan.preserved,
            ...(cleanupWarning ? { warning: cleanupWarning } : {}),
          };
          if (cleanupWarning) {
            worktree.releaseCleanup = structuredClone(releaseCleanup);
            try {
              stateHash = await writeJsonState(paths.worktrees, worktreeState, {
                expectedHash: stateHash,
              });
            } catch (error) {
              return Object.assign(
                failure(
                  'effect_unknown',
                  'effect_unknown',
                  `result workspace was removed but its cleanup warning CAS failed: ${error?.message || error}`,
                  {
                    worktree: structuredClone(worktree),
                    warning: structuredClone(cleanupWarning),
                  },
                ),
                {
                  retryable: false,
                  recoveryRequired: true,
                  cleanup: structuredClone(releaseCleanup),
                },
              );
            }
            if (afterResultWorkspaceCleanupPersisted !== null) {
              try {
                await afterResultWorkspaceCleanupPersisted({
                  warning: structuredClone(cleanupWarning),
                  cleanup: structuredClone(releaseCleanup),
                  worktree: structuredClone(worktree),
                });
              } catch (error) {
                return Object.assign(
                  failure(
                    'effect_unknown',
                    'effect_unknown',
                    `cleanup warning was persisted but release continuation failed: ${error?.message || error}`,
                    {
                      worktree: structuredClone(worktree),
                      warning: structuredClone(cleanupWarning),
                    },
                  ),
                  {
                    retryable: false,
                    recoveryRequired: true,
                    cleanup: structuredClone(releaseCleanup),
                  },
                );
              }
            }
          }
        } else {
          const removed = await gitRun(root, 'worktree', 'remove', workspace.absolute);
          if (!removed.ok) {
            return failure(
              'preserved',
              'worktree_remove_failed',
              removed.stderr || removed.stdout,
            );
          }
        }
      }

      if (worktree.mode === 'result' && releaseCleanup === null) {
        releaseCleanup = worktree.releaseCleanup || {
          strategy: 'directory_entries',
          files: releasePlan?.allowedFiles || [],
          directories: releasePlan?.allowedDirectories || [],
          preserved: releasePlan?.preserved || [],
        };
      }
      worktree.status = 'released';
      worktree.releasedAt = new Date().toISOString();
      if (worktree.mode === 'result') {
        worktree.release = {
          status: 'released',
          cleanup: structuredClone(releaseCleanup),
          recordedAt: worktree.releasedAt,
        };
        delete worktree.releaseCleanup;
      }
      try {
        await writeJsonState(paths.worktrees, worktreeState, {
          expectedHash: stateHash,
        });
      } catch (error) {
        const current = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
        const currentWorktree = current.ok
          ? current.state.worktrees.find((entry) => entry.nodeId === nodeId)
          : null;
        const persistedCleanup = currentWorktree?.release?.cleanup
          || currentWorktree?.releaseCleanup
          || releaseCleanup;
        return Object.assign(
          failure(
            'effect_unknown',
            'effect_unknown',
            `worktree was removed but release state CAS failed: ${error?.message || error}`,
            {
              worktree: structuredClone(currentWorktree || worktree),
            },
          ),
          {
            retryable: false,
            recoveryRequired: true,
            ...(persistedCleanup
              ? { cleanup: structuredClone(persistedCleanup) }
              : {}),
          },
        );
      }
      return success('released', {
        worktree: structuredClone(worktree),
        ...(worktree.mode === 'result'
          ? {
              cleanup: structuredClone(releaseCleanup),
            }
          : {}),
      });
    });
  };

  return success('ready', {
    manager: {
      createWriterWorktree,
      createResultWorkspace,
      captureTurnOutput,
      recordArtifact,
      verifyArtifact,
      releaseWriterWorktree,
    },
  });
};
