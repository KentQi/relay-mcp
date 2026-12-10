import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeCollabRequest } from './contract.mjs';

const execFileAsync = promisify(execFile);
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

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

const sbplString = (value) =>
  `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

const sbplRegex = (value) =>
  `#"^${String(value).replace(/[\\"]/g, '\\$&')}$"`;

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
  const absolute = path.resolve(workspaceRoot, ...scope.split('/'));
  if (scope.endsWith('/**')) {
    const prefix = absolute.slice(0, -3);
    return `(allow file-write* (subpath ${sbplString(prefix)}))`;
  }
  if (scope.includes('*') || scope.includes('?')) {
    const regex = absolute
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('**', '.*')
      .replaceAll('*', '[^/]*')
      .replaceAll('?', '[^/]');
    return `(allow file-write* (regex ${sbplRegex(regex)}))`;
  }
  return `(allow file-write* (literal ${sbplString(absolute)}))`;
};

const validateFenceProfile = ({
  workspaceRoot,
  writeScope,
  denyReadRoots = [],
  readPaths = [],
  readMode = 'workspace',
  stateRoot = null,
  env = {},
  network = false,
  networkPolicy = network ? 'explicit' : 'denied',
}) => {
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
    || (stateRoot !== null && (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot)))
    || !env
    || typeof env !== 'object'
    || Array.isArray(env)
    || Object.values(env).some((item) => typeof item !== 'string')
    || !['denied', 'explicit', 'official-provider'].includes(networkPolicy)
    || (network === true && networkPolicy === 'denied')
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
    stateRoot,
    env: { ...env },
    network: network === true,
    networkPolicy,
  });
};

export const preflightCollabExecutionFence = (input = {}) =>
  validateFenceProfile(input);

export const createCollabExecutionFence = async ({
  workspaceRoot,
  writeScope,
  tempRoot,
  userId = null,
  grantVersion = null,
  denyReadRoots = [],
  readPaths = [],
  readMode = 'workspace',
  stateRoot = null,
  env = {},
  network = false,
  networkPolicy = network ? 'explicit' : 'denied',
}) => {
  const profileCheck = validateFenceProfile({
    workspaceRoot,
    writeScope,
    denyReadRoots,
    readPaths,
    readMode,
    stateRoot,
    env,
    network,
    networkPolicy,
  });
  if (!profileCheck.ok) return profileCheck;
  let root;
  try {
    const rootStat = await lstat(workspaceRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return failure('paused', 'invalid_request', 'execution fence root must be a real directory');
    }
    root = await realpath(workspaceRoot);
  } catch (error) {
    return failure('paused', 'invalid_request', error?.message || String(error));
  }
  const normalizedScope = profileCheck.writeScope;
  const temp = path.resolve(tempRoot || path.join(root, '.relay-collab-tmp'));
  if (!existsSync(temp)) {
    return failure('paused', 'invalid_request', 'execution temp root must be pre-created');
  }
  const tempReal = await realpath(temp);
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
  const stateReal = stateRoot ? await realpath(stateRoot).catch(() => null) : null;
  if (stateRoot && !stateReal) {
    return failure('paused', 'invalid_request', 'execution harness state root is unavailable');
  }
  const fenceEnv = {
    ...profileCheck.env,
    TMPDIR: profileCheck.env.TMPDIR || tempReal,
  };

  const writeRules = [
    `(allow file-write* (subpath ${sbplString(tempReal)}))`,
    ...(stateReal
      ? [`(allow file-write* (subpath ${sbplString(stateReal)}))`]
      : []),
    `(allow file-write* (literal ${sbplString('/dev/null')}))`,
    ...normalizedScope.map((scope) => allowRule(root, scope)),
  ];
  const readRules = [
    `(allow file-read-data (subpath ${sbplString(root)}))`,
    `(allow file-read-data (subpath ${sbplString(tempReal)}))`,
    ...(stateReal
      ? [`(allow file-read-data (subpath ${sbplString(stateReal)}))`]
      : []),
    ...normalizedReadPaths.map((item) =>
      `(allow file-read-data (${item.directory ? 'subpath' : 'literal'} ${sbplString(item.path)}))`),
  ];
  const protectedWriteRules = [
    `(deny file-write* (subpath ${sbplString(path.join(root, '.git'))}))`,
    `(deny file-write* (subpath ${sbplString(path.join(root, '.relay'))}))`,
    `(deny file-write* (subpath ${sbplString(path.join(root, 'node_modules'))}))`,
  ];
  const profileLines = readMode === 'approved-inputs'
    ? [
        '(version 1)',
        '(import "system.sb")',
        '(allow process*)',
        '(allow file-read-metadata (subpath "/"))',
        network ? '(allow network-outbound)' : '(deny network*)',
        '(deny file-write*)',
        ...writeRules,
        ...readRules,
        ...protectedWriteRules,
      ]
    : [
        '(version 1)',
        '(allow default)',
        ...(network ? [] : ['(deny network*)']),
        '(deny file-write*)',
        ...normalizedDenyReadRoots.map((candidate) =>
          `(deny file-read-data (subpath ${sbplString(candidate)}))`),
        ...writeRules,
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
    stateRoot: stateReal,
    network: network === true,
    networkPolicy,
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
        stateRoot: stateReal,
        env: fenceEnv,
        network: network === true,
        networkPolicy,
      };
    },
  };
  return success('ready', { fence });
};
