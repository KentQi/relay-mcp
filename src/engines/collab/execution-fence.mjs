import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  collabConstraintsDigest,
  normalizeCollabRequest,
  normalizeCollabWriteScope,
} from './contract.mjs';

const execFileAsync = promisify(execFile);
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const BWRAP = '/usr/bin/bwrap';
const TRUSTED_FENCE_IDENTITY = new WeakMap();
// Candidate snapshots are disposable. Their whole-tree write access must never
// qualify as a participant's scoped writer or as provider egress authority.
const LINUX_CANDIDATE_IDENTITY = new WeakMap();
const DIRECTORY_IDENTITY_FIELDS = Object.freeze([
  'dev',
  'ino',
  'birthtimeNs',
]);
const DIRECTORY_IDENTITY_CAPABILITY = 'stable_directory_identity';
const OBSERVATION_FIELDS = Object.freeze([
  'version',
  'revision',
  'verified',
  'backend',
  'workspaceRoot',
  'writeScope',
  'tempRoot',
  'userId',
  'grantVersion',
  'denyReadRoots',
  'readMode',
  'readPaths',
  'env',
  'network',
  'networkPolicy',
  'bindingDigest',
]);
const OBSERVATION_AUTHORITY_FIELDS = Object.freeze([
  'version',
  'revision',
  'runId',
  'planRevision',
  'nodeId',
  'nodeRevision',
  'participantId',
  'adapterId',
  'grantVersion',
  'mode',
  'task',
  'controlRoot',
]);
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;

export const isTrustedCollabExecutionFence = (value) =>
  TRUSTED_FENCE_IDENTITY.has(value);

export const isTrustedCollabCandidateExecutionFence = (value) =>
  LINUX_CANDIDATE_IDENTITY.has(value);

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

const normalizedObservation = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    OBSERVATION_FIELDS
      .filter((field) => Object.hasOwn(value, field))
      .map((field) => [field, structuredClone(value[field])]),
  );
};

export const createCollabExecutionFenceObservation = (value, binding = {}) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = normalizedObservation(value);
  if (
    !record
    || record.version !== 1
    || typeof record.tempRoot !== 'string'
    || !Number.isInteger(binding.revision)
    || binding.revision < 1
  ) {
    return null;
  }
  const authority = Object.fromEntries(
    OBSERVATION_AUTHORITY_FIELDS.map((field) => [field, structuredClone(binding[field])]),
  );
  const fence = {
    ...record,
    revision: binding.revision,
  };
  return {
    ...fence,
    bindingDigest: collabConstraintsDigest({ fence, authority }),
  };
};

const sessionFenceMismatch = (message, details = null) =>
  failure(
    'invalid_request',
    'session_fence_mismatch',
    message,
    {
      requirement: 'executionFence',
      ...(details || {}),
    },
  );

const directoryIdentityCapability = (role, unavailableFields) => Object.freeze({
  requirement: 'executionFence',
  role,
  capability: DIRECTORY_IDENTITY_CAPABILITY,
  requiredFields: [...DIRECTORY_IDENTITY_FIELDS],
  unavailableFields: [...unavailableFields],
});

const inspectDirectoryIdentity = async (target) => {
  const requested = await lstat(target, { bigint: true });
  if (requested.isSymbolicLink() || !requested.isDirectory()) {
    return { ok: false };
  }
  const real = await realpath(target);
  const metadata = await lstat(real, { bigint: true });
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    return { ok: false };
  }
  const unavailableFields = DIRECTORY_IDENTITY_FIELDS.filter((field) => {
    const value = metadata[field];
    return typeof value !== 'bigint'
      || value < 0n
      || ((field === 'ino' || field === 'birthtimeNs') && value === 0n);
  });
  if (unavailableFields.length > 0) {
    return { ok: false, unavailableFields };
  }
  // A filesystem can immediately reuse the inode of a deleted directory.
  // Require its creation time as well as the path, device and inode.
  const changedFields = DIRECTORY_IDENTITY_FIELDS.filter(
    (field) => requested[field] !== metadata[field],
  );
  const stablePath = await realpath(target).then(
    (current) => current === real,
    () => false,
  );
  if (changedFields.length > 0 || !stablePath) {
    return { ok: false };
  }
  return {
    ok: true,
    identity: Object.freeze({
      type: 'directory',
      path: real,
      device: String(metadata.dev),
      inode: String(metadata.ino),
      birthtimeNs: String(metadata.birthtimeNs),
    }),
  };
};

const sameDirectoryIdentity = (left, right) => (
  left
  && right
  && left.type === right.type
  && left.path === right.path
  && left.device === right.device
  && left.inode === right.inode
  && left.birthtimeNs === right.birthtimeNs
);

export const validateCollabExecutionFenceHandle = async (
  value,
  {
    workspaceRoot = null,
    writeScope = null,
    userId,
    grantVersion,
    factoryVerified = false,
    trustedIdentity = null,
    captureIdentity = false,
    candidateAcceptance = false,
  } = {},
) => {
  const linuxCandidate = candidateAcceptance && LINUX_CANDIDATE_IDENTITY.has(value);
  const brandedFence = linuxCandidate || isTrustedCollabExecutionFence(value);
  const executable = typeof value?.wrapInvocation === 'function';
  if (
    (!brandedFence && factoryVerified !== true)
    || !value
    || typeof value !== 'object'
    || value.verified !== true
    || value.backend !== (linuxCandidate ? 'bubblewrap' : 'sandbox-exec')
    || value.network !== false
    || value.networkPolicy !== 'denied'
    || typeof value.workspaceRoot !== 'string'
    || !Array.isArray(value.writeScope)
    || typeof value.tempRoot !== 'string'
    || !executable
    || (captureIdentity && (brandedFence || factoryVerified !== true))
  ) {
    return sessionFenceMismatch('a live trusted execution fence is required');
  }
  const liveScope = normalizeCollabWriteScope(
    value.writeScope,
    'executionFence.writeScope',
  );
  const expectedScope = normalizeCollabWriteScope(
    writeScope,
    'expectedWriteScope',
  );
  if (
    !liveScope.ok
    || !expectedScope.ok
    || collabConstraintsDigest(liveScope.value)
      !== collabConstraintsDigest(expectedScope.value)
  ) {
    return sessionFenceMismatch('execution fence writeScope changed');
  }
  const [liveRoot, requestedRoot] = await Promise.all([
    realpath(value.workspaceRoot).catch(() => null),
    typeof workspaceRoot === 'string'
      ? realpath(workspaceRoot).catch(() => null)
      : null,
  ]);
  if (!liveRoot || !requestedRoot || liveRoot !== requestedRoot) {
    return sessionFenceMismatch('execution fence workspace identity changed');
  }
  const [workspaceCheck, tempCheck] = await Promise.all([
    inspectDirectoryIdentity(value.workspaceRoot).catch(() => null),
    inspectDirectoryIdentity(value.tempRoot).catch(() => null),
  ]);
  const capabilityIssue = [
    ['workspace', workspaceCheck],
    ['temp', tempCheck],
  ].find(([, check]) => check?.unavailableFields?.length > 0);
  if (capabilityIssue) {
    return sessionFenceMismatch(
      `execution fence ${capabilityIssue[0]} filesystem identity is unavailable or changed`,
      directoryIdentityCapability(
        capabilityIssue[0],
        capabilityIssue[1].unavailableFields,
      ),
    );
  }
  if (!workspaceCheck?.ok) {
    return sessionFenceMismatch(
      'execution fence workspace filesystem identity is unavailable or changed',
    );
  }
  if (!tempCheck?.ok) {
    return sessionFenceMismatch(
      'execution fence temp filesystem identity is unavailable or changed',
    );
  }
  const workspaceIdentity = workspaceCheck.identity;
  const tempIdentity = tempCheck.identity;
  const filesystemIdentity = Object.freeze({
    workspace: workspaceIdentity,
    temp: tempIdentity,
  });
  if (!captureIdentity) {
    const expectedIdentity = brandedFence
      ? (linuxCandidate ? LINUX_CANDIDATE_IDENTITY : TRUSTED_FENCE_IDENTITY).get(value)
      : trustedIdentity;
    if (!expectedIdentity) {
      return sessionFenceMismatch('execution fence filesystem identity is unavailable');
    }
    if (!sameDirectoryIdentity(workspaceIdentity, expectedIdentity.workspace)) {
      return sessionFenceMismatch('execution fence workspace identity changed');
    }
    if (!sameDirectoryIdentity(tempIdentity, expectedIdentity.temp)) {
      return sessionFenceMismatch('execution fence temp identity changed');
    }
  }
  if (userId !== undefined && value.userId !== userId) {
    return sessionFenceMismatch('execution fence user changed', {
      expected: userId,
      actual: value.userId,
    });
  }
  if (grantVersion !== undefined && value.grantVersion !== grantVersion) {
    return sessionFenceMismatch('execution fence grant version changed', {
      expected: grantVersion,
      actual: value.grantVersion,
    });
  }
  return success('verified', {
    requirement: 'executionFence',
    live: brandedFence,
    executable,
    factoryIssued: !brandedFence,
    workspaceRoot: liveRoot,
    scopeDigest: collabConstraintsDigest(liveScope.value),
    filesystemIdentity,
  });
};

export const validateCollabExecutionFenceObservation = async (
  value,
  {
    expected = null,
    expectedObservation = null,
    workspaceRoot = null,
    writeScope = null,
    userId,
    grantVersion,
  } = {},
) => {
  if (value == null) {
    return success('omitted', {
      requirement: 'executionFence',
      live: false,
      executable: false,
    });
  }
  if (
    typeof value !== 'object'
    || Array.isArray(value)
    || value.verified !== true
    || typeof value.backend !== 'string'
    || value.backend !== expected?.backend
    || value.network !== false
    || value.networkPolicy !== 'denied'
    || typeof value.workspaceRoot !== 'string'
    || !Array.isArray(value.writeScope)
  ) {
    return sessionFenceMismatch('session execution fence does not match the P5 workspace');
  }
  if (
    !expected
    || typeof workspaceRoot !== 'string'
    || !Array.isArray(writeScope)
  ) {
    return sessionFenceMismatch('session execution fence bindings are missing');
  }
  const liveScope = normalizeCollabWriteScope(
    value.writeScope,
    'executionFence.writeScope',
  );
  const expectedScope = normalizeCollabWriteScope(
    writeScope,
    'expectedWriteScope',
  );
  if (
    !liveScope.ok
    || !expectedScope.ok
    || collabConstraintsDigest(liveScope.value)
      !== collabConstraintsDigest(expectedScope.value)
  ) {
    return sessionFenceMismatch('session execution fence writeScope changed');
  }
  if (
    value.version !== 1
    || !Number.isInteger(value.revision)
    || value.revision < 1
    || typeof value.tempRoot !== 'string'
    || !SHA256_RE.test(String(value.bindingDigest || ''))
  ) {
    return sessionFenceMismatch(
      'session execution fence observation schema or binding is invalid',
    );
  }
  const [liveRoot, requestedRoot] = await Promise.all([
    realpath(value.workspaceRoot).catch(() => null),
    realpath(workspaceRoot).catch(() => null),
  ]);
  if (!liveRoot || !requestedRoot || liveRoot !== requestedRoot) {
    return sessionFenceMismatch('session execution fence workspace identity changed');
  }
  const expectedUser = userId ?? expected?.userId;
  if (expectedUser !== undefined && value.userId !== expectedUser) {
    return sessionFenceMismatch('session execution fence user changed');
  }
  const expectedGrantVersion = grantVersion ?? expected?.grantVersion;
  if (
    expectedGrantVersion !== undefined
    && value.grantVersion !== expectedGrantVersion
  ) {
    return sessionFenceMismatch('session execution fence grant version changed');
  }
  if (typeof expected.tempRoot === 'string') {
    const [observedTempRoot, expectedTempRoot] = await Promise.all([
      realpath(value.tempRoot).catch(() => null),
      realpath(expected.tempRoot).catch(() => null),
    ]);
    if (!observedTempRoot || observedTempRoot !== expectedTempRoot) {
      return sessionFenceMismatch('session execution fence temp identity changed');
    }
  }
  if (!expectedObservation) {
    return sessionFenceMismatch(
      'authoritative execution fence observation is required',
    );
  }
  const observed = normalizedObservation(value);
  const authoritative = normalizedObservation(expectedObservation);
  if (
    !authoritative
    || authoritative.version !== 1
    || !Number.isInteger(authoritative.revision)
    || authoritative.revision < 1
    || typeof authoritative.tempRoot !== 'string'
    || !SHA256_RE.test(String(authoritative.bindingDigest || ''))
    || !observed
    || observed.version !== authoritative.version
    || observed.revision !== authoritative.revision
    || observed.tempRoot !== authoritative.tempRoot
    || !SHA256_RE.test(String(observed.bindingDigest || ''))
    || collabConstraintsDigest(observed) !== collabConstraintsDigest(authoritative)
  ) {
    return sessionFenceMismatch('session execution fence binding digest changed');
  }
  return success('observed', {
    requirement: 'executionFence',
    live: false,
    executable: false,
    workspaceRoot: liveRoot,
    scopeDigest: collabConstraintsDigest(liveScope.value),
  });
};

const sbplString = (value) =>
  `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

const regexLiteral = (value) =>
  String(value).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

const scopeSegmentPattern = (segment) =>
  segment
    .split('*')
    .map(regexLiteral)
    .join('[^/]*');

const scopePathPattern = (workspaceRoot, scope) => {
  const segments = scope.split('/');
  const recursive = segments.at(-1) === '**';
  const pathSegments = recursive ? segments.slice(0, -1) : segments;
  const scopePattern = pathSegments.map(scopeSegmentPattern).join('/');
  const root = workspaceRoot.length > 1 && workspaceRoot.endsWith(path.sep)
    ? workspaceRoot.slice(0, -1)
    : workspaceRoot;
  const absolute = scopePattern
    ? `${regexLiteral(root)}${root === path.sep ? '' : path.sep}${scopePattern}`
    : regexLiteral(root);
  return `^${absolute}${recursive ? '(/.*)?' : ''}$`;
};

const normalizeScopes = (workspaceRoot, writeScope) => {
  const normalized = normalizeCollabRequest({
    root: workspaceRoot,
    action: 'plan',
    runId: 'execution-fence',
    expectedPlanRevision: 0,
    participants: [{
      participantId: 'fence-node',
      adapterId: 'execution-fence',
      role: 'worker',
      writeScope,
    }],
    nodes: [{
      nodeId: 'fence-node',
      participantId: 'fence-node',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope,
    }],
    requestId: 'execution-fence',
  });
  if (!normalized.ok) return normalized;
  return success('normalized', {
    writeScope: normalized.request.nodes[0].writeScope,
  });
};

const protectedScope = (scope) => {
  const segments = scope.toLowerCase().split('/');
  return (
    segments.includes('.git')
    || segments.includes('.relay')
    || segments.includes('node_modules')
    || segments.some((segment) => [
      '.env',
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.ssh',
      '.aws',
      '.gnupg',
    ].includes(segment))
  );
};

const allowRule = (workspaceRoot, scope) => {
  const recursivePrefix = scope === '**'
    ? ''
    : scope.endsWith('/**')
      ? scope.slice(0, -3)
      : null;
  if (recursivePrefix !== null && !recursivePrefix.includes('*')) {
    const prefix = path.resolve(
      workspaceRoot,
      ...recursivePrefix.split('/').filter(Boolean),
    );
    return `(allow file-write* (subpath ${sbplString(prefix)}))`;
  }
  if (scope.includes('*')) {
    return `(allow file-write* (regex ${sbplString(scopePathPattern(workspaceRoot, scope))}))`;
  }
  const absolute = path.resolve(workspaceRoot, ...scope.split('/'));
  return `(allow file-write* (literal ${sbplString(absolute)}))`;
};

const validateFenceProfile = ({
  workspaceRoot,
  writeScope,
  denyReadRoots = [],
  readPaths = [],
  readMode = 'workspace',
  network = false,
  networkPolicy = network ? 'explicit' : 'denied',
}) => {
  if (network === true || networkPolicy !== 'denied') {
    return failure(
      'capability_unavailable',
      'capability_unavailable',
      'provider networking requires a sandbox-external destination broker; no verified broker is configured',
    );
  }
  if (!existsSync(SANDBOX_EXEC)) {
    return failure(
      'capability_unavailable',
      'capability_unavailable',
      'verified execution fence backend is unavailable on this host',
    );
  }
  const scopes = normalizeScopes(path.resolve(workspaceRoot), writeScope);
  if (!scopes.ok) return scopes;
  const protectedEntry = scopes.writeScope.find(protectedScope);
  if (protectedEntry) {
    return failure(
      'paused',
      'protected_path',
      `execution write scope crosses a protected path: ${protectedEntry}`,
    );
  }
  if (
    !['workspace', 'approved-inputs'].includes(readMode)
    || !Array.isArray(denyReadRoots)
    || denyReadRoots.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
    || !Array.isArray(readPaths)
    || readPaths.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
    || networkPolicy !== 'denied'
  ) {
    return failure(
      'invalid_request',
      'invalid_request',
      'execution read mode and absolute read paths are required',
    );
  }
  return success('ready', {
    backend: 'sandbox-exec',
    writeScope: scopes.writeScope,
    denyReadRoots: [...new Set(denyReadRoots)],
    readMode,
    readPaths: [...new Set(readPaths)],
    network: false,
    networkPolicy,
  });
};

export const preflightCollabExecutionFence = (input = {}) =>
  validateFenceProfile(input);

// Only the finalizer creates this private sibling pair after validating and
// copying the frozen tree without Git metadata, credentials or dependencies.
export const createCandidateExecutionFence = async (input) => {
  if (process.platform !== 'linux') return createCollabExecutionFence(input);
  const unavailable = (message) =>
    failure('capability_unavailable', 'capability_unavailable', message);
  if (
    input.network !== false || input.networkPolicy !== 'denied'
    || input.readMode !== 'workspace' || input.readPaths?.length
    || !Array.isArray(input.denyReadRoots) || !existsSync(BWRAP)
    || process.getuid() === 0
  ) return unavailable('Linux candidate acceptance requires unprivileged offline bubblewrap');

  try {
    const [workspace, temp] = await Promise.all([
      inspectDirectoryIdentity(input.workspaceRoot),
      inspectDirectoryIdentity(input.tempRoot),
    ]);
    if (!workspace.ok || !temp.ok) return unavailable('unstable candidate directory identity');
    const root = workspace.identity.path;
    const scratch = temp.identity.path;
    const base = path.dirname(root);
    const metadata = await lstat(base);
    if (
      !path.basename(base).startsWith('relay-collab-acceptance-')
      || root !== path.join(base, 'workspace') || scratch !== path.join(base, 'temp')
      || metadata.uid !== process.getuid() || (metadata.mode & 0o077) !== 0
      || ['.git', '.relay', 'node_modules'].some((name) => existsSync(path.join(root, name)))
    ) return unavailable('Linux acceptance requires a private candidate snapshot');
    const scopes = normalizeScopes(root, input.writeScope);
    if (!scopes.ok) return scopes;
    if (!scopes.writeScope.includes('*') || scopes.writeScope.some(protectedScope)) {
      return unavailable('invalid candidate snapshot scope');
    }

    const libraries = ['/usr/lib', '/usr/lib64'].filter((dir) => existsSync(dir));
    const shell = await realpath('/bin/sh');
    const node = await realpath(process.execPath);
    const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    const mounts = [root, scratch, node, shell, ...libraries];
    if (input.denyReadRoots.some((denied) =>
      denied === '/' || mounts.some((mount) => overlaps(denied, mount)))) {
      return unavailable('candidate mounts overlap a denied host path');
    }
    const prefix = [
      '--die-with-parent', '--new-session', '--unshare-user', '--disable-userns',
      '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
      '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      ...libraries.flatMap((dir) => [
        '--ro-bind', dir, dir, '--symlink', dir, '/' + path.basename(dir),
      ]),
      '--ro-bind', shell, '/bin/sh', '--ro-bind', node, '/bin/node',
      '--bind', root, root, '--bind', scratch, scratch,
      '--setenv', 'PATH', '/bin', '--setenv', 'HOME', scratch,
      '--setenv', 'XDG_CONFIG_HOME', path.join(scratch, '.config'),
      '--setenv', 'XDG_CACHE_HOME', path.join(scratch, '.cache'),
      '--setenv', 'XDG_DATA_HOME', path.join(scratch, '.local', 'share'),
      '--setenv', 'npm_config_cache', path.join(scratch, '.npm'),
      '--chdir', root, '--',
    ];
    const wrapInvocation = ({ binary, args }) => {
      const command = binary === process.execPath ? '/bin/node' : binary;
      const wrapped = [...prefix, command, ...args];
      return { binary: BWRAP, args: wrapped, argv: [BWRAP, ...wrapped] };
    };
    const namespaces = ['net', 'pid', 'mnt'].map((name) => '/proc/self/ns/' + name);
    const hostNamespaces = await Promise.all(namespaces.map((file) => readlink(file)));
    const probe = [
      "const fs = require('node:fs');",
      "const ids = ['net', 'pid', 'mnt'].map(name => fs.readlinkSync('/proc/self/ns/' + name));",
      "process.stdout.write(JSON.stringify(ids));",
    ].join('\n');
    const { stdout } = await execFileAsync(BWRAP, [...prefix, '/bin/node', '-e', probe], {
      env: {}, timeout: 5000, maxBuffer: 65536,
    });
    const isolated = JSON.parse(stdout);
    if (!Array.isArray(isolated) || isolated.length !== hostNamespaces.length
      || isolated.some((id, i) => typeof id !== 'string' || !id || id === hostNamespaces[i])) {
      return unavailable('Linux candidate namespace isolation was not observed');
    }
    const fence = Object.freeze({
      version: 1, verified: true, backend: 'bubblewrap',
      workspaceRoot: root, tempRoot: scratch, writeScope: Object.freeze(scopes.writeScope),
      network: false, networkPolicy: 'denied', wrapInvocation,
    });
    LINUX_CANDIDATE_IDENTITY.set(fence, Object.freeze({
      workspace: workspace.identity, temp: temp.identity,
    }));
    return success('ready', { fence });
  } catch (error) {
    return unavailable(`Linux candidate isolation failed: ${error.message}`);
  }
};

export const createCollabExecutionFence = async ({
  workspaceRoot,
  writeScope,
  tempRoot,
  userId = null,
  grantVersion = null,
  denyReadRoots = [],
  readPaths = [],
  readMode = 'workspace',
  network = false,
  networkPolicy = network ? 'explicit' : 'denied',
}) => {
  const profileCheck = validateFenceProfile({
    workspaceRoot,
    writeScope,
    denyReadRoots,
    readPaths,
    readMode,
    network,
    networkPolicy,
  });
  if (!profileCheck.ok) return profileCheck;
  const rootCheck = await inspectDirectoryIdentity(workspaceRoot).catch(() => null);
  if (!rootCheck?.ok) {
    return failure(
      'paused',
      'invalid_request',
      'execution fence root must be a real directory',
      rootCheck?.unavailableFields
        ? directoryIdentityCapability('workspace', rootCheck.unavailableFields)
        : null,
    );
  }
  const rootIdentity = rootCheck.identity;
  const root = rootIdentity.path;
  const normalizedScope = profileCheck.writeScope;
  const temp = path.resolve(tempRoot || path.join(root, '.relay-collab-tmp'));
  if (!existsSync(temp)) {
    return failure('paused', 'invalid_request', 'execution temp root must be pre-created');
  }
  const tempCheck = await inspectDirectoryIdentity(temp).catch(() => null);
  if (!tempCheck?.ok) {
    return failure(
      'paused',
      'invalid_request',
      'execution temp root must be a real directory',
      tempCheck?.unavailableFields
        ? directoryIdentityCapability('temp', tempCheck.unavailableFields)
        : null,
    );
  }
  const tempIdentity = tempCheck.identity;
  const tempReal = tempIdentity.path;
  const normalizedDenyReadRoots = [];
  for (const requested of profileCheck.denyReadRoots) {
    const actual = await realpath(requested).catch(() => null);
    if (!actual) {
      return failure('paused', 'invalid_request', `execution denied read root is unavailable: ${requested}`);
    }
    normalizedDenyReadRoots.push(actual);
  }
  const normalizedReadPaths = [];
  for (const requested of profileCheck.readPaths) {
    const actual = await realpath(requested).catch(() => null);
    if (!actual) {
      return failure('paused', 'invalid_request', `execution read path is unavailable: ${requested}`);
    }
    const itemStat = await lstat(actual);
    if (!itemStat.isFile() && !itemStat.isDirectory()) {
      return failure('paused', 'invalid_request', `execution read path is unsupported: ${requested}`);
    }
    normalizedReadPaths.push({
      path: actual,
      directory: itemStat.isDirectory(),
    });
  }
  const fenceEnv = { TMPDIR: tempReal };

  const writeRules = [
    `(allow file-write* (subpath ${sbplString(tempReal)}))`,
    `(allow file-write* (literal ${sbplString('/dev/null')}))`,
    ...normalizedScope.map((scope) => allowRule(root, scope)),
  ];
  const readDenyRules = normalizedDenyReadRoots.map((denied) =>
    `(deny file-read-data (subpath ${sbplString(denied)}))`);
  const readRules = [
    `(allow file-read-data (subpath ${sbplString(root)}))`,
    `(allow file-read-data (subpath ${sbplString(tempReal)}))`,
    ...normalizedReadPaths.map((item) =>
      `(allow file-read-data (${item.directory ? 'subpath' : 'literal'} ${sbplString(item.path)}))`),
  ];
  const protectedWriteRules = [
    `(deny file-write* (subpath ${sbplString(path.join(root, '.git'))}))`,
    `(deny file-write* (subpath ${sbplString(path.join(root, '.relay'))}))`,
    `(deny file-write* (subpath ${sbplString(path.join(root, 'node_modules'))}))`,
  ];
  const profileLines = [
    '(version 1)',
    '(import "system.sb")',
    '(allow process*)',
    '(allow file-read-metadata (subpath "/"))',
    '(deny network*)',
    '(deny file-write*)',
    ...writeRules,
    ...readDenyRules,
    ...readRules,
    ...protectedWriteRules,
  ];
  const profile = profileLines.join('\n');
  try {
    await execFileAsync(SANDBOX_EXEC, ['-p', profile, '--', '/usr/bin/true'], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    return failure(
      'capability_unavailable',
      'capability_unavailable',
      `execution fence backend smoke test failed: ${error?.stderr || error?.message || String(error)}`,
    );
  }

  const fence = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: root,
    writeScope: normalizedScope,
    tempRoot: tempReal,
    userId,
    grantVersion,
    denyReadRoots: normalizedDenyReadRoots,
    readMode,
    readPaths: normalizedReadPaths,
    network: false,
    networkPolicy: 'denied',
    profile,
    env: fenceEnv,
    wrapInvocation({ binary, args }) {
      const wrappedArgs = ['-p', profile, '--', binary, ...args];
      return {
        binary: SANDBOX_EXEC,
        args: wrappedArgs,
        argv: [SANDBOX_EXEC, ...wrappedArgs],
      };
    },
    toRecord() {
      return {
        version: 1,
        verified: true,
        backend: 'sandbox-exec',
        workspaceRoot: root,
        writeScope: normalizedScope,
        tempRoot: tempReal,
        userId,
        grantVersion,
        denyReadRoots: normalizedDenyReadRoots,
        readMode,
        readPaths: normalizedReadPaths,
        env: fenceEnv,
        network: false,
        networkPolicy: 'denied',
      };
    },
  };
  // The launch method and its policy must stay bound to this exact object.
  Object.freeze(normalizedScope);
  Object.freeze(normalizedDenyReadRoots);
  Object.freeze(normalizedReadPaths);
  Object.freeze(fenceEnv);
  Object.freeze(fence);
  TRUSTED_FENCE_IDENTITY.set(fence, Object.freeze({
    workspace: rootIdentity,
    temp: tempIdentity,
  }));
  return success('ready', { fence });
};
