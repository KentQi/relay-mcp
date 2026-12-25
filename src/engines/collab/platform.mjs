import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  assertWindowsPrivateDirectory,
  currentWindowsPrincipal,
  ensureWindowsPrivateDirectory,
  isNativeWindows,
} from './windows-security.mjs';

export const PRIVATE_ENDPOINT_IDENTITY_VERSION = 1;
export const PRIVATE_ENDPOINT_PROTOCOL = 'relay-private-ipc-v1';
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_ENDPOINT_MAX_PATH_BYTES = process.platform === 'darwin'
  ? 100
  : process.platform === 'win32' ? 240 : 104;
export const PROCESS_START_TOKEN_PREFIX = 'relay-process-start-v1:';
// The token namespace is also used by the process-tree ledger. Version the
// run-lock comparator separately so a live Darwin lstart lock stays protected.
export const PROCESS_START_TOKEN_VERSION = process.platform === 'darwin' ? 2 : 1;
export const PROCESS_TREE_LEDGER_VERSION = 1;
export const PROCESS_TREE_PROTOCOL = 'relay-process-tree-v1';
export const PROCESS_GROUP_OWNERSHIP_VERSION = 1;
export const PROCESS_GROUP_OWNERSHIP_PROTOCOL = 'relay-process-group-v1';

const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');
const DARWIN_STRONG_START_TOKEN_RE =
  /^relay-process-start-v1:darwin:[1-9]\d*:(?:0|[1-9]\d{0,5})$/;
const DARWIN_LEGACY_START_TOKEN_RE =
  /^relay-process-start-v1:darwin:[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
const LINUX_STRONG_START_TOKEN_RE =
  /^relay-process-start-v1:linux:[0-9a-f-]+:\d+$/i;
const WINDOWS_STRONG_START_TOKEN_RE =
  /^relay-process-start-v1:win32:\d{17,19}$/;
const MAX_DARWIN_START_SECONDS = 8_640_000_000_000;
const MAX_POSIX_UID = 0xfffffffe;
const isPosixUid = (value) => (
  Number.isSafeInteger(value) && value >= 0 && value <= MAX_POSIX_UID
);

export const isStrongProcessStartToken = (
  token,
  { platform = process.platform } = {},
) => {
  const value = String(token || '');
  if (platform === 'darwin') return DARWIN_STRONG_START_TOKEN_RE.test(value);
  if (platform === 'linux') return LINUX_STRONG_START_TOKEN_RE.test(value);
  if (platform === 'win32') return WINDOWS_STRONG_START_TOKEN_RE.test(value);
  return false;
};

export const processStartTokenVersionOf = (token) => {
  const value = String(token || '');
  if (DARWIN_STRONG_START_TOKEN_RE.test(value)) return 2;
  return 1;
};

const legacyDarwinStartTokenMatches = (recordedToken, currentToken, createdAt) => {
  const normalizedRecorded = String(recordedToken || '').replace(/ +/g, ' ');
  if (!DARWIN_LEGACY_START_TOKEN_RE.test(normalizedRecorded)) return false;
  const match = String(currentToken || '').match(
    /^relay-process-start-v1:darwin:(\d+):(\d+)$/,
  );
  if (!match) return false;
  const seconds = Number(match[1]);
  const microseconds = Number(match[2]);
  if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(microseconds)) return false;
  const created = Date.parse(createdAt);
  if (!Number.isFinite(created)) return false;
  const started = seconds * 1000 + Math.floor(microseconds / 1000);
  if (!Number.isSafeInteger(started) || !(started <= created)) return false;
  const [weekday, day, month, year, time] = new Date(started).toUTCString().split(' ');
  const projected = `relay-process-start-v1:darwin:${
    weekday.slice(0, 3)
  } ${month} ${Number(day)} ${time} ${year}`;
  return normalizedRecorded === projected;
};

export const compareProcessStartToken = ({
  recordedToken,
  currentToken,
  recordedVersion = null,
  createdAt = null,
  platform = process.platform,
} = {}) => {
  if (
    typeof recordedToken !== 'string'
    || !recordedToken
    || typeof currentToken !== 'string'
    || !currentToken
  ) {
    return { compatible: false, strength: 'unverifiable' };
  }
  const inferredRecordedVersion = processStartTokenVersionOf(recordedToken);
  const recorded = Number.isInteger(recordedVersion)
    ? recordedVersion
    : inferredRecordedVersion;
  const currentVersion = processStartTokenVersionOf(currentToken);
  if (recorded === currentVersion) {
    const strength = (
      isStrongProcessStartToken(recordedToken, { platform })
      && isStrongProcessStartToken(currentToken, { platform })
    ) ? 'strong' : 'unverifiable';
    if (strength === 'unverifiable') {
      return { compatible: false, strength };
    }
    return {
      compatible: recordedToken === currentToken,
      strength,
    };
  }
  if (
    platform === 'darwin'
    && recorded === 1
    && currentVersion === 2
    && legacyDarwinStartTokenMatches(recordedToken, currentToken, createdAt)
  ) {
    return { compatible: true, strength: 'legacy' };
  }
  return { compatible: false, strength: 'unverifiable' };
};

const platformFailure = (code, message, details = {}) => {
  throw Object.assign(new Error(message), { code, ...details });
};

const processGroupOwnershipDigest = (record) => sha256(JSON.stringify([
  record.platform,
  record.rootIdentity,
  record.controllerGeneration,
  record.launchGeneration,
  record.leaderPid,
  record.leaderStartToken,
  record.processGroupId,
]));

const processGroupOwnershipMatches = (record, platform) => (
  record.platform === platform
  && record.processGroupId === record.leaderPid
  && typeof record.leaderStartToken === 'string'
  && record.leaderStartToken.startsWith(PROCESS_START_TOKEN_PREFIX)
  && record.processGroupOwnership?.version === PROCESS_GROUP_OWNERSHIP_VERSION
  && record.processGroupOwnership?.protocol === PROCESS_GROUP_OWNERSHIP_PROTOCOL
  && record.processGroupOwnership?.digest === processGroupOwnershipDigest(record)
);

const safeUsername = () =>
  os.userInfo().username || process.env.USER || process.env.USERNAME || 'unknown';

export const currentPrincipal = async () => {
  if (typeof process.getuid === 'function') {
    return Object.freeze({
      id: `uid:${process.getuid()}`,
      kind: 'posix-user',
      uid: process.getuid(),
      username: safeUsername(),
    });
  }
  if (isNativeWindows()) {
    return currentWindowsPrincipal();
  }
  platformFailure(
    'native_principal_unavailable',
    'a native principal identity is required on this platform',
  );
};

export const principalPathKey = (principalId) => sha256(principalId).slice(0, 8);

export const endpointRootId = (rootSource) => sha256(rootSource).slice(0, 24);

const endpointDirectoryKey = (rootId) => rootId.slice(0, 8);

const generationKey = (generation) => {
  const text = String(generation || '');
  if (!text) platformFailure('invalid_endpoint_generation', 'endpoint generation is required');
  return /^[a-zA-Z0-9-]{1,64}$/.test(text)
    ? text.slice(0, 10)
    : sha256(text).slice(0, 10);
};

const ensurePrivateDirectory = async (target, principal) => {
  if (isNativeWindows()) {
    const verdict = await ensureWindowsPrivateDirectory(target);
    if (!verdict.ok) {
      platformFailure('private_directory_unsafe', `${target}: ${verdict.reason}`);
    }
    return lstat(target);
  }
  let info = await lstat(target).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) {
    await mkdir(target, { recursive: true, mode: PRIVATE_DIR_MODE });
    await chmod(target, PRIVATE_DIR_MODE);
    info = await lstat(target);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    platformFailure('private_directory_unsafe', `${target} must be a real directory`);
  }
  if (typeof principal.uid === 'number' && info.uid !== principal.uid) {
    platformFailure('private_directory_unsafe', `${target} is owned by another principal`);
  }
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    platformFailure('private_directory_unsafe', `${target} must have mode 0700`);
  }
  return info;
};

const privateDirectoryIdentity = (info) => Object.freeze({
  device: String(info.dev),
  inode: String(info.ino),
});

const privateDirectoryIdentityMatches = (left, right) => (
  Boolean(left && right)
  && left.device === right.device
  && left.inode === right.inode
);

export const assertPrivateEndpointLayout = async (layout) => {
  const expected = layout?.directoryIdentity;
  if (!expected) {
    platformFailure('invalid_private_endpoint', 'endpoint layout identity is required');
  }
  for (const [name, target] of Object.entries({
    base: layout.runtimeBaseDir,
    principalRoot: layout.principalRoot,
    rootDirectory: layout.rootDirectory,
    runtimeDir: layout.runtimeDir,
  })) {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      platformFailure('private_directory_unsafe', `${target} must be a real directory`);
    }
    if (isNativeWindows()) {
      const verdict = await assertWindowsPrivateDirectory(target);
      if (!verdict.ok) {
        platformFailure('private_directory_unsafe', `${target}: ${verdict.reason}`);
      }
    } else {
      if (typeof layout.principal?.uid === 'number' && info.uid !== layout.principal.uid) {
        platformFailure('private_directory_unsafe', `${target} is owned by another principal`);
      }
      if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
        platformFailure('private_directory_unsafe', `${target} must have mode 0700`);
      }
    }
    if (!privateDirectoryIdentityMatches(
      privateDirectoryIdentity(info),
      expected[name],
    )) {
      platformFailure(
        'private_directory_unsafe',
        `${target} was renamed or replaced after endpoint preparation`,
      );
    }
  }
};

const WINDOWS_NAMED_PIPE_PREFIX = '\\\\.\\pipe\\';

export const windowsNamedPipeAddress = (runtimeDir) => (
  `${WINDOWS_NAMED_PIPE_PREFIX}relay-collab-${sha256(path.resolve(runtimeDir)).slice(0, 32)}`
);

export const isWindowsNamedPipeAddress = (target) => (
  typeof target === 'string'
  && target.startsWith(WINDOWS_NAMED_PIPE_PREFIX)
  && /^[A-Za-z0-9._-]+$/.test(target.slice(WINDOWS_NAMED_PIPE_PREFIX.length))
);

export const assertPrivateEndpointAddress = (target) => {
  if (isNativeWindows()) {
    const pipeAddress = String(target || '');
    if (
      !isWindowsNamedPipeAddress(pipeAddress)
      || Buffer.byteLength(pipeAddress, 'utf8') > PRIVATE_ENDPOINT_MAX_PATH_BYTES
    ) {
      platformFailure(
        'private_endpoint_path_too_long',
        `private endpoint named pipe address is invalid or too long: ${pipeAddress}`,
      );
    }
    return pipeAddress;
  }
  const address = path.resolve(String(target || ''));
  if (Buffer.byteLength(address, 'utf8') > PRIVATE_ENDPOINT_MAX_PATH_BYTES) {
    platformFailure(
      'private_endpoint_path_too_long',
      `private endpoint path is ${Buffer.byteLength(address, 'utf8')} bytes; `
        + `the local backend supports at most ${PRIVATE_ENDPOINT_MAX_PATH_BYTES}`,
    );
  }
  return address;
};

const endpointAddressForBase = ({
  base,
  principal,
  rootId,
  generation,
  perGeneration,
}) => path.join(
  base,
  `p-${principalPathKey(principal.id)}`,
  endpointDirectoryKey(rootId),
  ...(perGeneration ? [generationKey(generation)] : []),
  's',
);

const platformTemporaryDirectory = () => {
  const names = ['TMPDIR', 'TMP', 'TEMP'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    return os.tmpdir();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const canonicalRuntimeBase = async ({
  runtimeBaseDir,
  namespace,
  principal,
  rootId,
  generation,
  perGeneration,
}) => {
  const principalKey = principalPathKey(principal.id);
  const xdgRuntimeDir = process.platform !== 'win32'
    && typeof process.env.XDG_RUNTIME_DIR === 'string'
    && path.isAbsolute(process.env.XDG_RUNTIME_DIR)
    ? process.env.XDG_RUNTIME_DIR
    : null;
  const requested = runtimeBaseDir
    ? path.resolve(String(runtimeBaseDir))
    : path.join(xdgRuntimeDir || os.tmpdir(), `${namespace}-${principalKey}`);
  const candidates = [
    requested,
    path.join(os.tmpdir(), `relay-ipc-${principalKey}`),
    path.join(platformTemporaryDirectory(), `relay-ipc-${principalKey}`),
  ];
  for (const candidate of candidates) {
    let actual;
    let info;
    if (isNativeWindows()) {
      info = await ensurePrivateDirectory(candidate, principal);
      actual = await realpath(candidate);
      if (actual !== candidate) {
        info = await ensurePrivateDirectory(actual, principal);
      }
    } else {
      await mkdir(candidate, { recursive: true, mode: PRIVATE_DIR_MODE });
      actual = await realpath(candidate);
      info = await ensurePrivateDirectory(actual, principal);
    }
    const address = endpointAddressForBase({
      base: actual,
      principal,
      rootId,
      generation,
      perGeneration,
    });
    if (Buffer.byteLength(address, 'utf8') <= PRIVATE_ENDPOINT_MAX_PATH_BYTES) {
      return { info, path: actual };
    }
  }
  platformFailure(
    'private_endpoint_path_too_long',
    `no private endpoint base fits within ${PRIVATE_ENDPOINT_MAX_PATH_BYTES} bytes`,
  );
};

export const createEndpointIdentity = ({
  principal = null,
  rootSource,
  ownerPid = process.pid,
  ownerStartToken,
  generation,
  expiresAt,
}) => {
  if (!principal || typeof principal.id !== 'string' || !principal.id) {
    platformFailure('native_principal_unavailable', 'a native principal identity is required');
  }
  const rootId = endpointRootId(rootSource);
  const expiry = expiresAt instanceof Date ? expiresAt.toISOString() : String(expiresAt || '');
  if (!Number.isFinite(Date.parse(expiry))) {
    platformFailure('invalid_endpoint_expiry', 'endpoint expiry must be a valid ISO timestamp');
  }
  return Object.freeze({
    version: PRIVATE_ENDPOINT_IDENTITY_VERSION,
    protocol: PRIVATE_ENDPOINT_PROTOCOL,
    ownerPrincipal: principal.id,
    ownerPrincipalKind: principal.kind,
    ownerPid,
    ownerStartToken: String(ownerStartToken || ''),
    rootId,
    generation: String(generation || ''),
    expiresAt: expiry,
    localOnly: true,
    transport: process.platform === 'win32' ? 'named-pipe' : 'unix-socket',
  });
};

const IDENTITY_FIELDS = Object.freeze([
  'version',
  'protocol',
  'ownerPrincipal',
  'ownerPrincipalKind',
  'ownerPid',
  'ownerStartToken',
  'rootId',
  'generation',
  'expiresAt',
  'localOnly',
  'transport',
]);

export const endpointIdentityMatches = (left, right) =>
  Boolean(left && right)
  && IDENTITY_FIELDS.every((field) => left[field] === right[field]);

export const endpointIsExpired = (identity, now = Date.now()) => {
  const expiresAt = Date.parse(String(identity?.expiresAt || ''));
  return !Number.isFinite(expiresAt) || expiresAt <= now;
};

export const preparePrivateEndpoint = async ({
  namespace,
  rootSource,
  generation = randomUUID(),
  runtimeBaseDir = null,
  perGeneration = true,
  ownerStartToken = null,
  expiresAt,
  principal: requestedPrincipal = null,
} = {}) => {
  if (!namespace || !rootSource) {
    platformFailure('invalid_private_endpoint', 'endpoint namespace and root source are required');
  }
  const principal = requestedPrincipal || await currentPrincipal();
  const endpointRoot = endpointRootId(rootSource);
  const baseLayout = await canonicalRuntimeBase({
    runtimeBaseDir,
    namespace,
    principal,
    rootId: endpointRoot,
    generation,
    perGeneration,
  });
  const base = baseLayout.path;
  const principalRoot = path.join(base, `p-${principalPathKey(principal.id)}`);
  const principalRootInfo = await ensurePrivateDirectory(principalRoot, principal);
  const rootDirectory = path.join(principalRoot, endpointDirectoryKey(endpointRoot));
  const rootDirectoryInfo = await ensurePrivateDirectory(rootDirectory, principal);
  const runtimeDir = perGeneration
    ? path.join(rootDirectory, generationKey(generation))
    : rootDirectory;
  const runtimeDirInfo = await ensurePrivateDirectory(runtimeDir, principal);
  const socketPath = assertPrivateEndpointAddress(
    isNativeWindows()
      ? windowsNamedPipeAddress(runtimeDir)
      : path.join(runtimeDir, 's'),
  );
  const resolvedOwnerStartToken = ownerStartToken !== null
    ? ownerStartToken || ''
    : await processStartTokenFor(process.pid).catch(() => undefined) || '';
  const endpointIdentity = createEndpointIdentity({
    principal,
    rootSource,
    ownerStartToken: resolvedOwnerStartToken,
    generation,
    expiresAt,
  });
  const layout = {
    endpointIdentity,
    directoryIdentity: Object.freeze({
      base: privateDirectoryIdentity(baseLayout.info),
      principalRoot: privateDirectoryIdentity(principalRootInfo),
      rootDirectory: privateDirectoryIdentity(rootDirectoryInfo),
      runtimeDir: privateDirectoryIdentity(runtimeDirInfo),
    }),
    namespace,
    principal,
    principalRoot,
    rootDirectory,
    runtimeBaseDir: base,
    runtimeDir,
    socketPath,
    transport: endpointIdentity.transport,
  };
  await assertPrivateEndpointLayout(layout);
  return Object.freeze(layout);
};

const processProbe = (pid, { processGroup = false } = {}) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(processGroup ? -pid : pid, 0);
    return 'alive';
  } catch (error) {
    if (error?.code === 'ESRCH') return 'dead';
    if (error?.code === 'EPERM') return 'alive';
    return 'unknown';
  }
};

const runCapture = async (
  command,
  args,
  {
    timeoutMs = 5_000,
    killGraceMs = 2_000,
    signal = null,
  } = {},
) =>
  new Promise((resolve) => {
    const timeout = Number.isFinite(timeoutMs)
      ? Math.max(25, Math.min(timeoutMs, 60_000))
      : 5_000;
    const killGrace = Number.isFinite(killGraceMs)
      ? Math.max(25, Math.min(killGraceMs, 10_000))
      : 2_000;
    if (signal?.aborted) {
      resolve({
        state: 'aborted',
        output: '',
        stderr: '',
        timedOut: false,
        killAccepted: null,
        error: signal.reason,
      });
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          LANG: 'C',
          LC_ALL: 'C',
          LC_TIME: 'C',
          TZ: 'UTC',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        state: 'unknown',
        output: '',
        stderr: '',
        timedOut: false,
        killAccepted: null,
        error,
      });
      return;
    }
    let output = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killAccepted = null;
    let timeoutTimer = null;
    let killSettleTimer = null;
    const finish = (state, details = {}) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        state: aborted ? 'aborted' : state,
        output,
        stderr,
        timedOut,
        killAccepted,
        ...details,
      });
    };
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        killAccepted = child.kill('SIGKILL');
      } catch (error) {
        finish('aborted', { error, killSettled: false });
        return;
      }
      if (!killAccepted) {
        finish('aborted', {
          exitCode: child.exitCode ?? null,
          signal: child.signalCode ?? null,
          killSettled: child.exitCode !== null || child.signalCode !== null,
        });
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => finish(
      timedOut ? 'timeout' : 'unknown',
      { error, killSettled: false },
    ));
    child.once('close', (code, signal) => finish(
      timedOut ? 'timeout' : code === 0 ? 'ok' : 'missing',
      {
        exitCode: code,
        signal,
        killSettled: timedOut ? true : null,
      },
    ));
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        killAccepted = child.kill('SIGKILL');
      } catch (error) {
        finish('timeout', {
          error,
          exitCode: null,
          signal: null,
          killSettled: false,
        });
        return;
      }
      if (!killAccepted) {
        finish('timeout', {
          exitCode: child.exitCode ?? null,
          signal: child.signalCode ?? null,
          killSettled: child.exitCode !== null || child.signalCode !== null,
        });
        return;
      }
      killSettleTimer = setTimeout(() => finish('timeout', {
        exitCode: child.exitCode ?? null,
        signal: child.signalCode ?? null,
        killSettled: child.exitCode !== null || child.signalCode !== null,
      }), killGrace);
    }, timeout);
  });

export const readLinuxProcessStartToken = async (pid, { read = readFile } = {}) => {
  try {
    const [bootIdSource, statSource] = await Promise.all([
      read('/proc/sys/kernel/random/boot_id', 'utf8'),
      read(`/proc/${pid}/stat`, 'utf8'),
    ]);
    const bootId = bootIdSource.trim();
    const closeParen = statSource.lastIndexOf(')');
    if (!bootId || closeParen < 0) return undefined;
    const fields = statSource.slice(closeParen + 1).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
    const startTicks = fields[19];
    if (!/^\d+$/.test(startTicks || '')) return undefined;
    return `${PROCESS_START_TOKEN_PREFIX}linux:${bootId}:${startTicks}`;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return undefined;
  }
};

const DARWIN_PROC_PIDINFO_SOURCE = [
  'import ctypes,json,sys',
  'class ProcBSDInfo(ctypes.Structure):',
  '  _fields_=[',
  "    ('pbi_flags',ctypes.c_uint32),('pbi_status',ctypes.c_uint32),",
  "    ('pbi_xstatus',ctypes.c_uint32),('pbi_pid',ctypes.c_uint32),",
  "    ('pbi_ppid',ctypes.c_uint32),('pbi_uid',ctypes.c_uint32),",
  "    ('pbi_gid',ctypes.c_uint32),('pbi_ruid',ctypes.c_uint32),",
  "    ('pbi_rgid',ctypes.c_uint32),('pbi_svuid',ctypes.c_uint32),",
  "    ('pbi_svgid',ctypes.c_uint32),('rfu_1',ctypes.c_uint32),",
  "    ('pbi_comm',ctypes.c_char*16),('pbi_name',ctypes.c_char*32),",
  "    ('pbi_nfiles',ctypes.c_uint32),('pbi_pgid',ctypes.c_uint32),",
  "    ('pbi_pjobc',ctypes.c_uint32),('e_tdev',ctypes.c_uint32),",
  "    ('e_tpgid',ctypes.c_uint32),('pbi_nice',ctypes.c_int32),",
  "    ('pbi_start_tvsec',ctypes.c_uint64),",
  "    ('pbi_start_tvusec',ctypes.c_uint64),",
  '  ]',
  "lib=ctypes.CDLL('/usr/lib/libproc.dylib',use_errno=True)",
  'lib.proc_pidinfo.argtypes=[ctypes.c_int,ctypes.c_int,ctypes.c_uint64,ctypes.c_void_p,ctypes.c_int]',
  'lib.proc_pidinfo.restype=ctypes.c_int',
  'out={}',
  'for value in sys.argv[1:]:',
  '  pid=int(value)',
  '  info=ProcBSDInfo()',
  '  ctypes.set_errno(0)',
  '  size=lib.proc_pidinfo(pid,3,0,ctypes.byref(info),ctypes.sizeof(info))',
  '  error=ctypes.get_errno()',
  '  if size==ctypes.sizeof(info) and info.pbi_pid==pid and info.pbi_status!=5:',
  "    out[value]=f'ok:{info.pbi_start_tvsec}:{info.pbi_start_tvusec}:{info.pbi_uid}'",
  '  elif error in (2,3):',
  "    out[value]='missing'",
  '  else:',
  "    out[value]=f'unknown:{error}'",
  'print(json.dumps(out))',
].join('\n');

const DARWIN_OWNER_UID_CHUNK_SIZE = 128;

const readDarwinProcessOwnerUids = async (
  pids,
  { capture = runCapture, signal = null } = {},
) => {
  const uids = new Map();
  if (
    !Array.isArray(pids)
    || pids.some((pid) => (
      !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff
    ))
    || new Set(pids).size !== pids.length
  ) {
    return { uids, trusted: false };
  }
  if (pids.length === 0) return { uids, trusted: true };
  for (
    let offset = 0;
    offset < pids.length;
    offset += DARWIN_OWNER_UID_CHUNK_SIZE
  ) {
    const chunk = pids.slice(offset, offset + DARWIN_OWNER_UID_CHUNK_SIZE);
    let result;
    try {
      result = await capture('ps', [
        '-o',
        'pid=,uid=',
        '-p',
        chunk.join(','),
      ], {
        timeoutMs: 10_000,
        killGraceMs: 2_000,
        ...(signal ? { signal } : {}),
      });
    } catch {
      return { uids: new Map(), trusted: false };
    }
    if (result?.state !== 'ok' || typeof result.output !== 'string') {
      return { uids: new Map(), trusted: false };
    }
    const chunkSet = new Set(chunk);
    for (const line of result.output.split('\n')) {
      if (!line.trim()) continue;
      const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
      if (!match) return { uids: new Map(), trusted: false };
      const pid = Number(match[1]);
      const uid = Number(match[2]);
      if (!chunkSet.has(pid) || uids.has(pid) || !isPosixUid(uid)) {
        return { uids: new Map(), trusted: false };
      }
      uids.set(pid, uid);
    }
    for (const pid of chunk) {
      if (!uids.has(pid)) return { uids: new Map(), trusted: false };
    }
  }
  return { uids, trusted: true };
};

export const readDarwinProcessStartTokens = async (
  pids,
  { capture = runCapture, signal = null } = {},
) => {
  const unavailable = () => ({
    tokens: new Map(),
    ownerUids: new Map(),
    excludedPids: new Set(),
    trusted: false,
  });
  if (!Array.isArray(pids) || pids.some((pid) => (
    !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff
  )) || new Set(pids).size !== pids.length) return unavailable();
  const tokens = new Map();
  const ownerUids = new Map();
  const excludedPids = new Set();
  if (pids.length === 0) {
    return { tokens, ownerUids, excludedPids, trusted: true };
  }
  const currentUid = typeof process.getuid === 'function'
    ? process.getuid()
    : null;
  let result;
  try {
    result = await capture('/usr/bin/python3', [
      '-c',
      DARWIN_PROC_PIDINFO_SOURCE,
      ...pids.map(String),
    ], {
      timeoutMs: 10_000,
      killGraceMs: 2_000,
      ...(signal ? { signal } : {}),
    });
  } catch {
    return unavailable();
  }
  if (result?.state !== 'ok' || typeof result.output !== 'string') {
    return unavailable();
  }
  let parsed;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    return unavailable();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.keys(parsed).length !== pids.length) return unavailable();
  const pendingEpermPids = [];
  for (const pid of pids) {
    const observation = parsed[String(pid)];
    if (observation === 'missing') {
      tokens.set(pid, null);
      continue;
    }
    if (typeof observation !== 'string') return unavailable();
    const okMatch = observation.match(
      /^ok:([1-9]\d{0,15}):(0|[1-9]\d{0,5})(?::(0|[1-9]\d{0,9}))?$/,
    );
    if (okMatch) {
      const seconds = Number(okMatch[1]);
      if (!Number.isSafeInteger(seconds) || seconds > MAX_DARWIN_START_SECONDS) {
        return unavailable();
      }
      if (okMatch[3] !== undefined) {
        if (!isPosixUid(currentUid)) return unavailable();
        const uid = Number(okMatch[3]);
        if (!isPosixUid(uid)) return unavailable();
        ownerUids.set(pid, uid);
        if (uid !== currentUid) {
          excludedPids.add(pid);
          continue;
        }
      }
      tokens.set(
        pid,
        `${PROCESS_START_TOKEN_PREFIX}darwin:${okMatch[1]}:${okMatch[2]}`,
      );
      continue;
    }
    const unknownMatch = observation.match(/^unknown:(0|[1-9]\d*)$/);
    if (!unknownMatch) return unavailable();
    const errno = Number(unknownMatch[1]);
    if (!Number.isSafeInteger(errno) || errno !== 1) return unavailable();
    pendingEpermPids.push(pid);
  }
  if (pendingEpermPids.length > 0) {
    if (!isPosixUid(currentUid)) return unavailable();
    const lookup = await readDarwinProcessOwnerUids(pendingEpermPids, {
      capture,
      signal,
    });
    if (!lookup.trusted) return unavailable();
    for (const pid of pendingEpermPids) {
      const uid = lookup.uids.get(pid);
      if (!isPosixUid(uid) || uid === currentUid) return unavailable();
      ownerUids.set(pid, uid);
      excludedPids.add(pid);
    }
  }
  return { tokens, ownerUids, excludedPids, trusted: true };
};

const boundedProbeOutput = (value) =>
  String(value || '').replace(/\s+/g, ' ').trim().slice(0, 2_048);

let lastWindowsProcessStartTokenFailure = null;

const recordWindowsProcessStartTokenFailure = (result) => {
  lastWindowsProcessStartTokenFailure = Object.freeze({
    state: result.state,
    timedOut: result.timedOut === true,
    killAccepted: result.killAccepted ?? null,
    killSettled: result.killSettled ?? null,
    exitCode: result.exitCode ?? null,
    signal: result.signal ?? null,
    stdout: boundedProbeOutput(result.output),
    stderr: boundedProbeOutput(result.stderr),
    error: result.error?.message || null,
  });
  return lastWindowsProcessStartTokenFailure;
};

export const lastProcessStartTokenFailure = () => lastWindowsProcessStartTokenFailure;

const WINDOWS_PROCESS_START_TIMEOUT_MS = 20_000;
const WINDOWS_PROCESS_START_KILL_GRACE_MS = 2_000;

export const readWindowsProcessStartToken = async (pid, {
  runCaptureFn = runCapture,
  root = process.env.SystemRoot,
} = {}) => {
  if (!root || !path.isAbsolute(root)) return undefined;
  const powershell = path.join(
    root,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const result = await runCaptureFn(powershell, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-InputFormat',
    'None',
    '-OutputFormat',
    'Text',
    '-Command',
    `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}); `
      + '[Console]::WriteLine($p.StartTime.ToUniversalTime().Ticks) } '
      + 'catch [System.ArgumentException] { exit 3 } catch { exit 2 }',
  ], {
    timeoutMs: WINDOWS_PROCESS_START_TIMEOUT_MS,
    killGraceMs: WINDOWS_PROCESS_START_KILL_GRACE_MS,
  });
  if (result.exitCode === 3) return null;
  if (result.state !== 'ok') {
    recordWindowsProcessStartTokenFailure(result);
    return undefined;
  }
  const ticks = result.output.trim();
  if (!/^[1-9]\d{16,18}$/.test(ticks)) {
    recordWindowsProcessStartTokenFailure({
      ...result,
      state: 'invalid_output',
    });
    return undefined;
  }
  return `${PROCESS_START_TOKEN_PREFIX}win32:${ticks}`;
};

export const readProcessStartToken = async (pid, options = {}) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') return readLinuxProcessStartToken(pid);
  if (process.platform === 'win32') return readWindowsProcessStartToken(pid, options);
  if (process.platform !== 'darwin') return undefined;
  const inventory = await readDarwinProcessStartTokens([pid]);
  if (!inventory.trusted) return undefined;
  if (inventory.excludedPids?.has(pid)) return undefined;
  if (!inventory.tokens.has(pid)) return undefined;
  const token = inventory.tokens.get(pid);
  // libproc also reports missing for an unreaped zombie.
  if (token === null && processProbe(pid) !== 'dead') return undefined;
  return token;
};

let ownProcessStartTokenPromise = null;
export const processStartTokenFor = (
  pid,
  { readToken = readProcessStartToken } = {},
) => {
  if (pid !== process.pid) return readToken(pid);
  if (ownProcessStartTokenPromise) return ownProcessStartTokenPromise;
  const pendingProbe = Promise.resolve()
    .then(() => readToken(pid))
    .then((token) => {
      if (typeof token !== 'string' || token.trim() === '') {
        ownProcessStartTokenPromise = null;
      }
      return token;
    }, (error) => {
      ownProcessStartTokenPromise = null;
      throw error;
    });
  ownProcessStartTokenPromise = pendingProbe;
  return pendingProbe;
};

const writeJsonPrivate = async (target, value) => {
  const directory = path.dirname(target);
  if (isNativeWindows()) {
    const verdict = await ensureWindowsPrivateDirectory(directory);
    if (!verdict.ok) {
      platformFailure(
        'process_ledger_unsafe',
        `process ledger must be a private owned directory: ${verdict.reason}`,
      );
    }
  } else {
    await mkdir(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
    await chmod(directory, PRIVATE_DIR_MODE);
    const info = await lstat(directory);
    if (
      info.isSymbolicLink()
      || !info.isDirectory()
      || info.uid !== process.getuid?.()
      || (info.mode & 0o777) !== PRIVATE_DIR_MODE
    ) {
      platformFailure('process_ledger_unsafe', 'process ledger must be a private owned directory');
    }
  }
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle = null;
  let opened = false;
  let failure = null;
  const cleanupErrors = [];
  try {
    handle = await open(temporary, 'wx', PRIVATE_FILE_MODE);
    opened = true;
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, target);
    if (process.platform !== 'win32') await chmod(target, PRIVATE_FILE_MODE);
  } catch (error) {
    failure = error;
  }
  if (handle) {
    await handle.close().catch((error) => cleanupErrors.push(error));
  }
  if (opened) {
    await unlink(temporary).catch((error) => {
      if (error?.code !== 'ENOENT') cleanupErrors.push(error);
    });
  }
  if (failure) {
    if (failure && typeof failure === 'object') {
      failure.publicationTarget = target;
      failure.temporaryPath = temporary;
      if (cleanupErrors.length > 0) failure.cleanupErrors = cleanupErrors;
    }
    throw failure;
  }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
};

export const registerProcessTree = async (child, {
  ledgerDir,
  controllerPid = process.pid,
  controllerGeneration,
  launchGeneration = randomUUID(),
  rootIdentity,
  transport = 'stdio',
} = {}) => {
  if (!Number.isSafeInteger(child?.pid) || child.pid <= 0) {
    platformFailure('invalid_process_tree', 'a spawned child with a positive pid is required');
  }
  if (!ledgerDir || !rootIdentity || !controllerGeneration || !launchGeneration) {
    platformFailure(
      'invalid_process_tree',
      'process-tree registration requires ledgerDir, rootIdentity, and generations',
    );
  }
  const [leaderStartToken, controllerStartToken] = await Promise.all([
    readProcessStartToken(child.pid),
    readProcessStartToken(controllerPid),
  ]);
  if (
    process.platform !== 'win32'
    && !leaderStartToken
    && (child.exitCode !== null || child.signalCode !== null)
  ) {
    return Object.freeze({ record: null, recordPath: null });
  }
  if (process.platform !== 'win32' && !leaderStartToken) {
    platformFailure(
      'process_identity_unavailable',
      `cannot establish start identity for child pid ${child.pid}`,
    );
  }
  const record = Object.freeze({
    version: PROCESS_TREE_LEDGER_VERSION,
    protocol: PROCESS_TREE_PROTOCOL,
    product: 'relay-mcp',
    principal: (await currentPrincipal()).id,
    platform: process.platform,
    rootIdentity: path.resolve(String(rootIdentity)),
    controllerPid,
    controllerStartToken: controllerStartToken || null,
    controllerGeneration: String(controllerGeneration),
    launchGeneration: String(launchGeneration),
    leaderPid: child.pid,
    leaderStartToken: leaderStartToken || null,
    leaderStartTokenVersion: leaderStartToken ? PROCESS_START_TOKEN_VERSION : null,
    processGroupId: child.pid,
    processGroupOwnership: Object.freeze({
      version: PROCESS_GROUP_OWNERSHIP_VERSION,
      protocol: PROCESS_GROUP_OWNERSHIP_PROTOCOL,
      digest: processGroupOwnershipDigest({
        platform: process.platform,
        rootIdentity: path.resolve(String(rootIdentity)),
        controllerGeneration: String(controllerGeneration),
        launchGeneration: String(launchGeneration),
        leaderPid: child.pid,
        leaderStartToken: leaderStartToken || null,
        processGroupId: child.pid,
      }),
    }),
    transport: String(transport),
    createdAt: new Date().toISOString(),
  });
  const recordPath = path.join(ledgerDir, `${randomUUID()}.json`);
  await writeJsonPrivate(recordPath, record);
  return Object.freeze({ record, recordPath });
};

const readRegisteredProcessTree = async (registeredTree) => {
  if (!registeredTree?.recordPath) return registeredTree?.record || null;
  try {
    return JSON.parse(await readFile(registeredTree.recordPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return registeredTree.record || null;
    return null;
  }
};

export const observeProcessTreeExit = async (registeredTree, {
  exitCode = null,
  signal = null,
  observedAt = new Date().toISOString(),
} = {}) => {
  if (!registeredTree?.recordPath || !registeredTree?.record) {
    platformFailure(
      'invalid_process_tree',
      'exit observation requires a registered process tree and ledger path',
    );
  }
  const current = (await readRegisteredProcessTree(registeredTree))
    || registeredTree.record;
  const observed = Object.freeze({
    ...current,
    exitObservedAt: current.exitObservedAt || String(observedAt),
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    exitSignal: typeof signal === 'string' ? signal : null,
  });
  await writeJsonPrivate(registeredTree.recordPath, observed);
  return Object.freeze({
    ...registeredTree,
    record: observed,
  });
};

export const completeProcessTree = async (registeredTree, {
  platform = process.platform,
  readWindowsStartToken = readWindowsProcessStartToken,
} = {}) => {
  if (!registeredTree?.recordPath) {
    return { state: 'unconfirmable', reason: 'not_registered' };
  }
  const record = await readRegisteredProcessTree(registeredTree);
  const observed = await inspectProcessTree(record, {
    platform,
    readWindowsStartToken,
  });
  if (observed.state === 'dead' || observed.state === 'reused') {
    await unlink(registeredTree.recordPath).catch(() => {});
  }
  return observed;
};

const windowsTreeProbe = async (
  record,
  readWindowsStartToken = readWindowsProcessStartToken,
) => {
  const token = await readWindowsStartToken(record.leaderPid);
  if (token === null) {
    return record.exitObservedAt
      ? { state: 'dead', reason: 'exit_observed' }
      : { state: 'unconfirmable', reason: 'leader_missing_descendants_unknown' };
  }
  if (token === undefined) return { state: 'unconfirmable', reason: 'identity_probe_unavailable' };
  if (!record.leaderStartToken) return { state: 'unconfirmable', reason: 'recorded_identity_missing' };
  if (token !== record.leaderStartToken) {
    return record.exitObservedAt
      ? { state: 'reused', reason: 'start_identity_changed' }
      : { state: 'unconfirmable', reason: 'reused_leader_descendants_unknown' };
  }
  return { state: 'alive', reason: 'start_identity_matches' };
};

export const inspectProcessTree = async (record, {
  platform = process.platform,
  readWindowsStartToken = readWindowsProcessStartToken,
} = {}) => {
  if (
    !record
    || record.version !== PROCESS_TREE_LEDGER_VERSION
    || record.protocol !== PROCESS_TREE_PROTOCOL
  ) {
    return { state: 'unconfirmable', reason: 'record_invalid' };
  }
  if (platform === 'win32') {
    return windowsTreeProbe(record, readWindowsStartToken);
  }
  const leaderState = processProbe(record.leaderPid);
  const currentStartToken = await readProcessStartToken(record.leaderPid);
  if (leaderState === 'alive') {
    if (!record.leaderStartToken || !currentStartToken) {
      return { state: 'unconfirmable', reason: 'identity_unavailable' };
    }
    const comparison = compareProcessStartToken({
      recordedToken: record.leaderStartToken,
      currentToken: currentStartToken,
      recordedVersion: record.leaderStartTokenVersion,
      createdAt: record.createdAt,
      platform,
    });
    if (comparison.strength === 'unverifiable') {
      return { state: 'unconfirmable', reason: 'legacy_identity_unverifiable' };
    }
    if (!comparison.compatible) {
      const groupState = processProbe(record.processGroupId, { processGroup: true });
      if (groupState === 'dead') {
        return { state: 'reused', reason: 'start_identity_changed' };
      }
      if (groupState === 'unknown') {
        return { state: 'unconfirmable', reason: 'group_probe_unavailable' };
      }
      return { state: 'unconfirmable', reason: 'reused_leader_group_survived' };
    }
    const groupState = processProbe(record.processGroupId, { processGroup: true });
    if (groupState === 'dead') {
      return { state: 'unconfirmable', reason: 'owned_group_missing' };
    }
    if (groupState === 'unknown') {
      return { state: 'unconfirmable', reason: 'group_probe_unavailable' };
    }
    if (!processGroupOwnershipMatches(record, platform)) {
      return { state: 'unconfirmable', reason: 'group_ownership_unproven' };
    }
    return {
      state: 'alive',
      reason: comparison.strength === 'legacy'
        ? 'legacy_identity_compatible'
        : 'start_identity_matches',
      identityStrength: comparison.strength,
    };
  }
  if (leaderState === 'unknown') {
    return { state: 'unconfirmable', reason: 'leader_probe_unavailable' };
  }
  const groupState = processProbe(record.processGroupId, { processGroup: true });
  if (groupState === 'alive') {
    return processGroupOwnershipMatches(record, platform)
      ? { state: 'alive', reason: 'leader_dead_group_owned' }
      : { state: 'unconfirmable', reason: 'group_ownership_unproven' };
  }
  if (groupState === 'unknown') {
    return { state: 'unconfirmable', reason: 'group_probe_unavailable' };
  }
  return { state: 'dead', reason: 'leader_and_group_missing' };
};

const waitForProcessTreeExit = async (record, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const observed = await inspectProcessTree(record);
    if (observed.state === 'dead' || observed.state === 'reused') return observed;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return inspectProcessTree(record);
};

const reclaimProcessTree = async (record, terminationGraceMs) => {
  const observed = await inspectProcessTree(record);
  if (observed.state !== 'alive') return observed;
  if (observed.identityStrength === 'legacy') {
    return { state: 'unconfirmable', reason: 'legacy_identity_unverifiable' };
  }
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || '', 'System32', 'taskkill.exe');
    if (!path.isAbsolute(taskkill)) return { state: 'unconfirmable', reason: 'taskkill_unavailable' };
    const killed = await runCapture(
      taskkill,
      ['/PID', String(record.leaderPid), '/T', '/F'],
      { timeoutMs: Math.max(1_000, terminationGraceMs + 1_000) },
    );
    if (killed.state !== 'ok') {
      return { state: 'unconfirmable', reason: 'native_tree_termination_failed' };
    }
    const stopped = await waitForProcessTreeExit(record, terminationGraceMs);
    if (
      stopped.state === 'unconfirmable'
      && stopped.reason === 'leader_missing_descendants_unknown'
    ) {
      return { state: 'reclaimed', reason: 'native_taskkill_succeeded' };
    }
    return stopped.state === 'dead'
      ? { state: 'reclaimed', reason: 'terminated' }
      : stopped;
  }
  const reread = await inspectProcessTree(record);
  if (reread.state !== 'alive') return reread;
  if (reread.identityStrength === 'legacy') {
    return { state: 'unconfirmable', reason: 'legacy_identity_unverifiable' };
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-record.processGroupId, signal);
      return { state: 'signaled' };
    } catch (error) {
      if (error?.code === 'ESRCH') return { state: 'empty' };
      return { state: 'unknown', error };
    }
  };
  const graceful = signalGroup('SIGTERM');
  if (graceful.state === 'unknown') {
    return { state: 'unconfirmable', reason: 'group_termination_failed' };
  }
  if (graceful.state === 'empty') {
    const afterEmpty = await inspectProcessTree(record);
    return afterEmpty.state === 'dead' || afterEmpty.state === 'reused'
      ? afterEmpty
      : { state: 'unconfirmable', reason: 'group_disappeared_during_termination' };
  }
  const stoppedByTerm = await waitForProcessTreeExit(record, terminationGraceMs);
  if (stoppedByTerm.state === 'dead' || stoppedByTerm.state === 'reused') {
    return { state: 'reclaimed', reason: 'terminated' };
  }
  if (stoppedByTerm.state !== 'alive') {
    return stoppedByTerm;
  }
  const forced = signalGroup('SIGKILL');
  if (forced.state === 'unknown') {
    return { state: 'unconfirmable', reason: 'group_kill_failed' };
  }
  if (forced.state === 'empty') {
    const afterForcedEmpty = await inspectProcessTree(record);
    return afterForcedEmpty.state === 'dead' || afterForcedEmpty.state === 'reused'
      ? afterForcedEmpty
      : { state: 'unconfirmable', reason: 'group_disappeared_during_force_termination' };
  }
  const stoppedByKill = await waitForProcessTreeExit(record, terminationGraceMs);
  if (stoppedByKill.state === 'dead' || stoppedByKill.state === 'reused') {
    return { state: 'reclaimed', reason: 'terminated_after_sigkill' };
  }
  return stoppedByKill.state === 'unconfirmable'
    ? stoppedByKill
    : { state: 'unconfirmable', reason: 'group_survived_sigkill' };
};

export const recoverOwnedProcessTrees = async ({
  ledgerDir,
  rootIdentity,
  controllerGeneration = null,
  terminationGraceMs = 1_000,
} = {}) => {
  if (!ledgerDir || !rootIdentity) {
    platformFailure(
      'invalid_process_tree_recovery',
      'process-tree recovery requires ledgerDir and rootIdentity',
    );
  }
  const canonicalRoot = path.resolve(String(rootIdentity));
  const entries = await readdir(ledgerDir, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  const results = [];
  const reclaimed = [];
  const preserved = [];
  const boundedGrace = Number.isFinite(terminationGraceMs)
    ? Math.max(25, Math.min(terminationGraceMs, 10_000))
    : 1_000;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const recordPath = path.join(ledgerDir, entry.name);
    let record;
    try {
      record = JSON.parse(await readFile(recordPath, 'utf8'));
    } catch {
      results.push({
        record: entry.name,
        state: 'unconfirmable',
        reason: 'record_unreadable',
        launchGeneration: null,
      });
      preserved.push(entry.name);
      continue;
    }
    if (
      record.rootIdentity !== canonicalRoot
      || controllerGeneration && record.controllerGeneration === controllerGeneration
    ) {
      continue;
    }
    if (record.principal && record.principal !== (await currentPrincipal()).id) {
      results.push({
        record: entry.name,
        state: 'unconfirmable',
        reason: 'principal_mismatch',
        controllerGeneration: record.controllerGeneration || null,
        launchGeneration: record.launchGeneration || null,
      });
      preserved.push(entry.name);
      continue;
    }
    const observed = await reclaimProcessTree(record, boundedGrace);
    const result = {
      record: entry.name,
      controllerGeneration: record.controllerGeneration,
      launchGeneration: record.launchGeneration,
      leaderPid: record.leaderPid,
      transport: record.transport,
      state: observed.state,
      reason: observed.reason,
    };
    results.push(result);
    if (result.state === 'reclaimed') reclaimed.push(result.launchGeneration);
    if (result.state === 'dead' || result.state === 'reused' || result.state === 'reclaimed') {
      await unlink(recordPath).catch(() => {});
    } else {
      preserved.push(entry.name);
    }
  }
  return {
    checked: results.length,
    controllerGeneration,
    reclaimed,
    preserved,
    results,
  };
};
