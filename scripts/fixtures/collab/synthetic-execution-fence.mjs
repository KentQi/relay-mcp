// Structural collaboration tests use this explicit fixture so their result does
// not depend on a host sandbox backend. It cannot prove OS-level isolation.
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { normalizeCollabRequest } from '../../../src/engines/collab/contract.mjs';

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

let afterFenceCreation = null;

export const setSyntheticExecutionFenceHook = (hook) => {
  afterFenceCreation = typeof hook === 'function' ? hook : null;
};

const normalizeScopes = (workspaceRoot, writeScope) => {
  const normalized = normalizeCollabRequest({
    root: workspaceRoot,
    action: 'plan',
    runId: 'synthetic-execution-fence',
    expectedPlanRevision: 0,
    participants: [{
      participantId: 'fence-node',
      adapterId: 'synthetic-execution-fence',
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
    requestId: 'synthetic-execution-fence',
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
      'provider networking requires a sandbox-external destination broker',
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
    fixtureOnly: true,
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

  const env = { TMPDIR: tempReal };
  const fence = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: root,
    writeScope: profileCheck.writeScope,
    tempRoot: tempReal,
    userId,
    grantVersion,
    denyReadRoots: normalizedDenyReadRoots,
    readMode,
    readPaths: normalizedReadPaths,
    network: false,
    networkPolicy: 'denied',
    env,
    fixtureOnly: true,
    wrapInvocation({ binary, args }) {
      return {
        binary,
        args: [...args],
        argv: [binary, ...args],
      };
    },
    toRecord() {
      return {
        version: 1,
        verified: true,
        backend: 'sandbox-exec',
        workspaceRoot: root,
        writeScope: profileCheck.writeScope,
        tempRoot: tempReal,
        userId,
        grantVersion,
        denyReadRoots: normalizedDenyReadRoots,
        readMode,
        readPaths: normalizedReadPaths,
        env,
        network: false,
        networkPolicy: 'denied',
        fixtureOnly: true,
      };
    },
  };
  if (afterFenceCreation) {
    await afterFenceCreation({
      workspaceRoot: root,
      tempRoot: tempReal,
      writeScope: profileCheck.writeScope,
    });
  }
  return success('ready', { fence });
};
