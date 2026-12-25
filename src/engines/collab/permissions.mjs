import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  COLLAB_MODES,
  COLLAB_ERROR_CODES,
  collabConstraintsDigest,
  collabProviderActionDigest,
  validateCollabRequest,
  collabWriteScopeAllows,
} from './contract.mjs';
import { isTrustedCollabExecutionFence } from './execution-fence.mjs';
import {
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  findSensitivePaths,
} from '../../util.mjs';

const ACTION_KINDS = Object.freeze([
  'file_write',
  'file_read',
  'network',
  'subprocess',
  'git_metadata',
  'control_plane',
  'credential',
]);

const EXECUTION_POLICIES = Object.freeze({
  codex: Object.freeze({
    available: false,
    fileWrite: false,
    network: false,
    subprocess: false,
    basis: 'secure sandbox-external credential and destination broker unavailable',
  }),
  'kimi-code': Object.freeze({
    available: false,
    fileWrite: false,
    network: false,
    subprocess: false,
    basis: 'P0 provider/default model missing',
  }),
  'claude-code': Object.freeze({
    available: false,
    fileWrite: false,
    network: false,
    subprocess: false,
    basis: 'P0 structured session blocked by repeated 429 responses',
  }),
  'claude-code-permission-host': Object.freeze({
    available: false,
    fileWrite: false,
    network: false,
    subprocess: false,
    basis: 'secure provider execution broker unavailable',
  }),
  synthetic: Object.freeze({
    available: true,
    fileWrite: true,
    network: true,
    subprocess: true,
    basis: 'offline synthetic adapter contract fixture',
  }),
});

export const executionPolicyForProfile = (adapterId) => {
  const policy = EXECUTION_POLICIES[adapterId];
  return policy
    ? structuredClone(policy)
    : {
        available: false,
        fileWrite: false,
        network: false,
        subprocess: false,
        basis: 'unknown adapter profile',
      };
};

export const validateExecutionAction = (adapterId, action) => {
  const policy = executionPolicyForProfile(adapterId);
  if (!policy.available) {
    return failure(
      'capability_unavailable',
      'capability_unavailable',
      `${adapterId}: ${policy.basis}`,
    );
  }
  if (action.kind === 'file_write') {
    if (policy.fileWrite !== true) {
      return failure('capability_unavailable', 'capability_unavailable', 'file writes are not enabled');
    }
    if (!normalizeDigest(action.contentSha256)) {
      return failure(
        'invalid_request',
        'invalid_request',
        'file_write approval must bind contentSha256 before execution',
      );
    }
  } else if (action.kind === 'network' && policy.network !== true) {
    return failure('capability_unavailable', 'capability_unavailable', 'network execution has no verified isolation boundary');
  } else if (action.kind === 'subprocess' && policy.subprocess !== true) {
    return failure('capability_unavailable', 'capability_unavailable', 'subprocess execution has no verified isolation boundary');
  } else if (['git_metadata', 'control_plane', 'credential'].includes(action.kind)) {
    return failure(
      'paused',
      'protected_path',
      `${action.kind} actions cross the Relay control boundary`,
    );
  }
  return success('validated');
};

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

const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const safeId = (value) =>
  nonEmptyString(value) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.trim());
const positiveInteger = (value) => Number.isInteger(value) && value >= 1;

const normalizeDigest = (value) => {
  if (!nonEmptyString(value)) return null;
  const text = value.trim();
  const candidate = text.startsWith('sha256:') ? text : `sha256:${text}`;
  return /^sha256:[0-9a-f]{64}$/.test(candidate) ? candidate : null;
};

const normalizedArray = (value) => {
  if (!Array.isArray(value)) return null;
  const result = [];
  for (const item of value) {
    if (!nonEmptyString(item)) return null;
    const text = item.trim().replaceAll('\\', '/');
    if (!result.includes(text)) result.push(text);
  }
  return result;
};

const normalizeAction = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return failure('invalid_request', 'invalid_request', 'permission action must be an object');
  }
  if (!ACTION_KINDS.includes(raw.kind)) {
    return failure('invalid_request', 'invalid_request', `unsupported permission action: ${raw.kind}`);
  }
  if (raw.kind === 'file_write') {
    if (!nonEmptyString(raw.path) || /[\u0000-\u001f\u007f]/.test(raw.path)) {
      return failure('invalid_request', 'invalid_request', 'file_write requires a safe path');
    }
    const contentSha256 = raw.contentSha256 ? normalizeDigest(raw.contentSha256) : null;
    if (raw.contentSha256 && !contentSha256) {
      return failure(
        'invalid_request',
        'invalid_request',
        'file_write contentSha256 must be a SHA-256 digest',
      );
    }
    return success('normalized', {
      action: {
        kind: 'file_write',
        path: raw.path.trim().replaceAll('\\', '/'),
        ...(contentSha256 ? { contentSha256 } : {}),
      },
    });
  }
  if (raw.kind === 'file_read') {
    if (!nonEmptyString(raw.path) || /[\u0000-\u001f\u007f]/.test(raw.path)) {
      return failure('invalid_request', 'invalid_request', 'file_read requires a safe path');
    }
    return success('normalized', {
      action: { kind: 'file_read', path: raw.path.trim().replaceAll('\\', '/') },
    });
  }
  if (raw.kind === 'network') {
    if (!nonEmptyString(raw.target)) {
      return failure('invalid_request', 'invalid_request', 'network action requires a target');
    }
    return success('normalized', {
      action: {
        kind: 'network',
        target: raw.target.trim(),
        ...(nonEmptyString(raw.method) ? { method: raw.method.trim().toUpperCase() } : {}),
      },
    });
  }
  if (raw.kind === 'subprocess') {
    const argv = normalizedArray(raw.argv);
    if (!argv || argv.length === 0) {
      return failure('invalid_request', 'invalid_request', 'subprocess action requires non-empty argv');
    }
    return success('normalized', {
      action: {
        kind: 'subprocess',
        argv,
        ...(nonEmptyString(raw.cwd) ? { cwd: raw.cwd.trim().replaceAll('\\', '/') } : {}),
        ...(nonEmptyString(raw.toolCallId) ? { toolCallId: raw.toolCallId } : {}),
      },
    });
  }
  return success('normalized', { action: { kind: raw.kind } });
};

const actionDigest = (action) => collabConstraintsDigest(action);
const providerActionDigestFor = (action) => collabProviderActionDigest(action);

export const collabEffectiveWriteScope = (...scopes) => {
  const normalized = scopes
    .filter(Array.isArray)
    .map((scope) => [...new Set(scope)]);
  if (normalized.length === 0) return [];
  const candidates = [...new Set(normalized.flat())];
  return candidates.filter((candidate) =>
    normalized.every((allowed) =>
      allowed.some((scope) =>
        collabWriteScopeAllows([scope], candidate))));
};

const exactProviderDigest = (value) =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value)
    ? value
    : null;

export const collabProviderEvidenceDigest = (request) => {
  const hasProviderAction = Object.hasOwn(request, 'providerAction');
  const hasProviderDigest = Object.hasOwn(request, 'providerActionDigest');
  if (!hasProviderAction && !hasProviderDigest) return null;
  const providerAction = request.providerAction;
  if (
    hasProviderAction
    && (!providerAction || typeof providerAction !== 'object' || Array.isArray(providerAction))
  ) {
    return null;
  }
  const computed = hasProviderAction
    ? providerActionDigestFor(providerAction)
    : null;
  const supplied = hasProviderDigest
    ? exactProviderDigest(request.providerActionDigest)
    : null;
  if ((hasProviderDigest && !supplied) || (computed && supplied && computed !== supplied)) {
    return { error: 'provider_action_mismatch' };
  }
  return { digest: computed || supplied };
};
const approvalDigest = (value) =>
  createHash('sha256')
    .update(collabConstraintsDigest(value))
    .digest('hex');

const sameJson = (left, right) =>
  collabConstraintsDigest(left) === collabConstraintsDigest(right);

const officialRequestKey = ({
  officialRequestId,
  runId,
  nodeId,
  turnId,
  grantVersion,
  sessionKey = null,
}) => [
  officialRequestId,
  runId,
  nodeId,
  turnId,
  grantVersion,
  sessionKey,
].join('\0');

const contained = (root, candidate, allowEqual = false) => {
  const relative = path.relative(root, candidate);
  return (
    (allowEqual && relative === '')
    || (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const relativePortablePath = (value) => {
  if (!nonEmptyString(value) || /[\u0000-\u001f\u007f]/.test(value)) return null;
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

const protectedPathReason = (relativePath) => {
  const segments = relativePath.split('/').map((segment) => segment.toLowerCase());
  if (segments.includes('.git')) return 'shared Git metadata is outside a node write boundary';
  if (segments.includes('.relay')) return 'the Relay control plane is outside a node write boundary';
  if (segments.includes('node_modules')) return 'dependency and runtime trees are outside the approved write boundary';
  if (
    segments.some((segment) => ['.npmrc', '.netrc', '.pypirc', '.ssh', '.aws', '.gnupg'].includes(segment))
    || relativePath.toLowerCase().endsWith('/.config/gcloud')
  ) {
    return 'credential and identity configuration paths are outside the approved write boundary';
  }
  const sensitive = findSensitivePaths([relativePath]);
  if (sensitive.length > 0) {
    return `credential-like path is protected: ${sensitive[0].why}`;
  }
  return null;
};

const nearestExistingAncestor = async (target) => {
  let current = target;
  for (;;) {
    const item = await lstat(current).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (item) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
};

const validatedWrite = async ({
  repositoryRoot,
  adapterId,
  participantId,
  role,
  participantWriteScope,
  nodeWriteScope,
  path: requestedPath,
}) => {
  let root;
  try {
    const rootStat = await lstat(repositoryRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return failure('paused', 'invalid_request', 'repositoryRoot must be a real directory');
    }
    root = await realpath(repositoryRoot);
  } catch (error) {
    return failure('paused', 'invalid_request', `repositoryRoot is unavailable: ${error?.message || error}`);
  }

  const participant = {
    participantId,
    adapterId,
    role,
    writeScope: participantWriteScope,
  };
  const node = {
    nodeId: 'approval-scope-check',
    participantId,
    role,
    nodeRevision: 1,
    grantVersion: 1,
    dependsOn: [],
    inputRefs: [],
    writeScope: [requestedPath],
  };
  const scopeRequest = {
    root,
    action: 'plan',
    runId: 'approval-scope-check',
    expectedPlanRevision: 0,
    participants: [participant],
    nodes: [node],
    requestId: 'approval-scope-check',
  };
  const receipt = validateCollabRequest(scopeRequest, {
    trustedChannel: true,
    identity: {
      kind: 'initiator',
      id: 'approval-scope-check',
      authenticated: true,
    },
    run: {
      runId: 'approval-scope-check',
      mode: 'worktree',
      controlRoot: root,
      initiatorId: 'approval-scope-check',
      planRevision: 0,
      constraints: {
        version: 1,
        participants: [participant],
      },
    },
  });
  if (receipt.status !== 'validated') {
    return failure(
      'paused',
      receipt.code,
      receipt.error?.message || 'writeScope validation failed',
    );
  }

  const normalizedScope = receipt.details.request.nodes[0].writeScope[0];
  if (!collabWriteScopeAllows(nodeWriteScope, normalizedScope)
      || !collabWriteScopeAllows(participantWriteScope, normalizedScope)) {
    return failure('paused', COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
      'file write exceeds the participant or node writeScope');
  }
  const protectedReason = protectedPathReason(normalizedScope);
  if (protectedReason) {
    return failure('paused', 'protected_path', protectedReason);
  }
  const relativePath = relativePortablePath(normalizedScope);
  if (!relativePath) {
    return failure('paused', 'invalid_request', 'write path must be repository-relative');
  }
  if (/[*?[\]{}:]/.test(relativePath)) {
    return failure(
      'paused',
      'invalid_request',
      'file write target must be a concrete path without glob or drive syntax',
    );
  }

  const absolute = path.resolve(root, ...relativePath.split('/'));
  if (!contained(root, absolute)) {
    return failure('paused', 'path_escape', 'write path resolves outside the repository');
  }
  const parentRelative = path.posix.dirname(relativePath);
  try {
    if (parentRelative !== '.') {
      await assertNoSymlinkComponents(root, parentRelative, 'write path');
    }
    await assertNotSymlinkFile(absolute, 'write target');
  } catch (error) {
    return failure('paused', 'symlink_escape', error?.message || String(error));
  }
  const existing = await lstat(absolute).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) {
    return failure('paused', 'symlink_escape', 'write target is a symbolic link');
  }
  if (existing?.isDirectory()) {
    return failure('paused', 'invalid_request', 'write target is a directory');
  }
  if (existing) {
    const existingStat = await stat(absolute);
    if (existingStat.nlink > 1) {
      return failure(
        'paused',
        'hardlink_target',
        'write target has multiple hard links and can alias content outside the node boundary',
      );
    }
  }
  const ancestor = await nearestExistingAncestor(path.dirname(absolute));
  const ancestorReal = await realpath(ancestor);
  if (!contained(root, ancestorReal, ancestorReal === root)) {
    return failure('paused', 'path_escape', 'write target parent resolves outside the repository');
  }
  if (existing) {
    const existingReal = await realpath(absolute);
    if (!contained(root, existingReal)) {
      return failure('paused', 'path_escape', 'write target resolves outside the repository');
    }
  }
  return success('allowed', {
    normalizedPath: relativePath,
    root,
    absolute,
  });
};

const contentDigest = (bytes) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const normalizeFileContent = (value) => {
  if (typeof value === 'string') return Buffer.from(value);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
};

const prepareFencedFileWrite = async ({ startGrant, approval, binding, content }) => {
  const fence = binding.executionFence;
  const trustedFence = isTrustedCollabExecutionFence(fence)
    && fence.verified === true
    && fence.backend === 'sandbox-exec'
    && fence.network === false
    && fence.networkPolicy === 'denied'
    && typeof fence.workspaceRoot === 'string'
    && typeof fence.wrapInvocation === 'function'
    && Array.isArray(fence.writeScope);
  const bytes = normalizeFileContent(content);
  if (!bytes) {
    return failure(
      'invalid_request',
      'invalid_request',
      'file_write execution requires string or byte content',
    );
  }
  const expectedDigest = normalizeDigest(approval.action.contentSha256);
  if (!expectedDigest) {
    return failure(
      'paused',
      'content_digest_required',
      'file_write approval must bind contentSha256 before execution',
    );
  }
  const actualDigest = contentDigest(bytes);
  if (actualDigest !== expectedDigest) {
    return failure(
      'paused',
      'content_hash_mismatch',
      'file_write content does not match the approved contentSha256',
      { expected: expectedDigest, actual: actualDigest },
    );
  }
  const participant = startGrantParticipantFor(approval, startGrant);
  if (!participant) {
    return failure('paused', 'binding_changed', 'participant is no longer bound to the approval');
  }
  let fenceRoot = null;
  if (trustedFence) {
    if (
      fence.userId !== approval.userId
      || fence.grantVersion !== approval.grantVersion
      || collabConstraintsDigest(fence.writeScope) !== collabConstraintsDigest(approval.writeScope)
    ) {
      return failure(
        'paused',
        'binding_changed',
        'execution fence identity or writeScope changed after approval',
      );
    }
    try {
      fenceRoot = await realpath(fence.workspaceRoot);
      const rootStat = await lstat(fenceRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error('execution fence root is not a real directory');
      }
    } catch (error) {
      return failure(
        'capability_unavailable',
        'execution_fence_required',
        `trusted execution fence is unavailable: ${error?.message || error}`,
      );
    }
  }
  const scope = await validatedWrite({
    repositoryRoot: fenceRoot || startGrant.controlRoot,
    adapterId: approval.adapterId,
    participantId: approval.participantId,
    role: participant.role || 'worker',
    participantWriteScope: participant.writeScope || [],
    nodeWriteScope: approval.writeScope,
    path: approval.action.path,
  });
  if (!scope.ok) return scope;
  if (!trustedFence) {
    return failure(
      'capability_unavailable',
      'execution_fence_required',
      'file_write requires a trusted, verified, current execution fence',
    );
  }
  const parent = await lstat(path.dirname(scope.absolute)).catch(() => null);
  if (!parent?.isDirectory() || parent.isSymbolicLink()) {
    return failure(
      'paused',
      'parent_not_materialized',
      'file_write parent directory must already exist and be a real directory',
    );
  }
  return success('ready', {
    fence,
    fenceRoot,
    bytes,
    expectedDigest,
    normalizedPath: scope.normalizedPath,
    absolute: scope.absolute,
  });
};

const startGrantParticipantFor = (approval, startGrant) => {
  const participants = startGrant?.constraints?.participants;
  if (!Array.isArray(participants)) return null;
  return participants.find((participant) =>
    participant?.participantId === approval.participantId
    && participant?.adapterId === approval.adapterId) || null;
};

const FILE_WRITE_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const crypto = require('node:crypto');",
  'const root = fs.realpathSync(process.cwd());',
  'const target = path.resolve(root, ...process.argv[1].split("/"));',
  'const rel = path.relative(root, target);',
  'if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) process.exit(41);',
  'const bytes = fs.readFileSync(0);',
  "fs.writeFileSync(target, bytes, { flag: 'w' });",
  'const written = fs.readFileSync(target);',
  'const digest = "sha256:" + crypto.createHash("sha256").update(written).digest("hex");',
  'if (digest !== process.argv[2]) process.exit(42);',
  'process.stdout.write(JSON.stringify({ sha256: digest, bytes: written.length }));',
].join('');

const runFencedFileWrite = ({ wrapped, cwd, env, input }) =>
  new Promise((resolve) => {
    const child = spawn(wrapped.binary, wrapped.args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 15_000);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...value,
        timedOut,
        stdoutBytes,
        stderrBytes,
      });
    };
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      finish({
        exitCode: null,
        signal: null,
        spawnErrorCode: error?.code || 'UNKNOWN',
      });
    });
    child.on('close', (exitCode, signal) => {
      finish({
        exitCode,
        signal,
        spawnErrorCode: null,
      });
    });
    child.stdin.on('error', () => {
      // A failed child may close stdin early. Close evidence decides the result.
    });
    child.stdin.end(input);
  });

const executeFencedFileWrite = async ({
  startGrant,
  approval,
  binding,
  execute,
  content,
  claimApproval,
}) => {
  const prepared = await prepareFencedFileWrite({
    startGrant,
    approval,
    binding,
    content,
  });
  if (!prepared.ok) return prepared;
  if (typeof execute === 'function') {
    return failure(
      'invalid_request',
      'external_callback_forbidden',
      'file_write execution is owned by Relay and rejects external callbacks',
    );
  }
  const claimed = claimApproval();
  if (!claimed.ok) return claimed;
  const wrapped = prepared.fence.wrapInvocation({
    binary: process.execPath,
    args: [
      '-e',
      FILE_WRITE_SCRIPT,
      prepared.normalizedPath,
      prepared.expectedDigest,
    ],
    cwd: prepared.fenceRoot,
  });
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    TMPDIR: prepared.fence.env?.TMPDIR || prepared.fence.tempRoot || '/tmp',
  };
  const processResult = await runFencedFileWrite({
    wrapped,
    cwd: prepared.fenceRoot,
    env,
    input: prepared.bytes,
  });
  const observed = await (async () => {
    try {
      const targetStat = await lstat(prepared.absolute);
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) return null;
      const bytes = await readFile(prepared.absolute);
      return {
        bytes: bytes.length,
        sha256: contentDigest(bytes),
      };
    } catch {
      return null;
    }
  })();
  const evidence = {
    path: prepared.normalizedPath,
    expectedSha256: prepared.expectedDigest,
    observed,
    fence: {
      backend: prepared.fence.backend,
      workspaceRoot: prepared.fenceRoot,
      writeScope: [...prepared.fence.writeScope],
    },
    termination: processResult,
  };
  if (
    processResult.exitCode !== 0
    || !observed
    || observed.sha256 !== prepared.expectedDigest
  ) {
    return failure(
      'effect_unknown',
      'effect_unknown',
      'fenced file write did not produce the approved, independently verified effect',
      { approval: structuredClone(approval), evidence },
    );
  }
  return success('executed', {
    approval: structuredClone(approval),
    result: {
      sha256: observed.sha256,
      bytes: observed.bytes,
      evidence,
    },
  });
};

export const validateCollabWrite = (input = {}) =>
  validatedWrite(input);

export const createApprovalStore = async ({
  adapterId,
  startGrant,
  mode,
  task,
  now = () => Date.now(),
} = {}) => {
  if (!nonEmptyString(adapterId)) {
    return failure('invalid_request', 'invalid_request', 'adapterId is required');
  }
  if (!startGrant || typeof startGrant !== 'object') {
    return failure('unauthorized', 'unauthorized', 'user-bound startGrant is required');
  }
  if (!COLLAB_MODES.includes(mode)) {
    return failure('invalid_request', 'invalid_request', 'actual collaboration mode is required');
  }
  const current = now();
  const grantReceipt = validateCollabRequest(
    {
      root: startGrant.controlRoot,
      action: 'start',
      mode,
      ...(task === undefined ? {} : { task }),
      constraints: startGrant.constraints,
      requestId: 'approval-store-start-grant',
    },
    {
      trustedChannel: true,
      now: current,
      identity: {
        kind: 'initiator',
        id: startGrant.initiatorId,
        authenticated: true,
      },
      startGrant,
    },
  );
  if (grantReceipt.status !== 'validated') {
    return failure(
      'unauthorized',
      grantReceipt.code || COLLAB_ERROR_CODES.START_GRANT_INVALID,
      grantReceipt.error?.message || 'startGrant is invalid',
    );
  }

  const approvals = new Map();
  const officialRequests = new Map();
  let counter = 0;

  const participantForApproval = (approval) => [
    ...startGrant.constraints.participants,
    ...(startGrant.constraints.allowedParticipants || []),
  ].find((participant) => participant.participantId === approval?.participantId) || null;

  const requestApproval = async (request = {}) => {
    if (
      request.trustedChannel !== true
      || request.actor?.kind !== 'participant'
      || request.actor?.authenticated !== true
    ) {
      return failure('unauthorized', 'unauthorized', 'permission request requires a trusted participant channel');
    }
    for (const [key, value] of Object.entries({
      officialRequestId: request.officialRequestId,
      runId: request.runId,
      nodeId: request.nodeId,
      turnId: request.turnId,
    })) {
      if (!safeId(value)) {
        return failure('invalid_request', 'invalid_request', `${key} is required and must be a safe id`);
      }
    }
    if (!positiveInteger(request.grantVersion)) {
      return failure('invalid_request', 'invalid_request', 'grantVersion must be a positive integer');
    }
    if (!Number.isFinite(request.expiresAt)) {
      return failure('invalid_request', 'invalid_request', 'approval requires a finite expiresAt');
    }
    if (request.expiresAt > startGrant.expiresAt) {
      return failure(
        'invalid_request',
        'invalid_request',
        'approval validity cannot exceed the user-bound startGrant expiry',
      );
    }
    const requestedWriteScope = normalizedArray(request.writeScope);
    if (!requestedWriteScope) {
      return failure('invalid_request', 'invalid_request', 'writeScope must be an array of paths');
    }
    const participantId = request.actor.participantId || request.actor.id;
    const fixedParticipant = [
      ...startGrant.constraints.participants,
      ...(startGrant.constraints.allowedParticipants || []),
    ].find(
      (participant) => participant.participantId === participantId,
    );
    if (!fixedParticipant || fixedParticipant.adapterId !== adapterId) {
      return failure(
        'unauthorized',
        'user_constraint_violation',
        'permission requester is not bound to this adapter in the user startGrant',
      );
    }
    const normalized = normalizeAction(request.action);
    if (!normalized.ok) return normalized;
    const providerEvidence = collabProviderEvidenceDigest(request);
    if (!providerEvidence?.digest) {
      return failure(
        'invalid_request',
        providerEvidence?.error || 'provider_action_required',
        providerEvidence?.error
          ? 'provider action and adapter-supplied digest disagree'
          : 'permission request requires an explicit raw provider action or adapter-supplied digest',
      );
    }
    const providerActionDigest = providerEvidence.digest;
    const digest = actionDigest(normalized.action);
    const participantWriteScope = normalizedArray(fixedParticipant.writeScope ?? []);
    if (
      request.participantWriteScope !== undefined
      && !sameJson(request.participantWriteScope, participantWriteScope)
    ) {
      return failure(
        'unauthorized',
        'user_constraint_violation',
        'participantWriteScope must match the verified startGrant participant scope',
      );
    }
    const nodeWriteScope = normalizedArray(
      request.nodeWriteScope ?? requestedWriteScope,
    );
    const executionFenceWriteScope = normalizedArray(
      request.executionFenceWriteScope ?? requestedWriteScope,
    );
    const effectiveWriteScope = collabEffectiveWriteScope(
      participantWriteScope,
      nodeWriteScope,
      executionFenceWriteScope,
    );
    if (
      !participantWriteScope
      || !nodeWriteScope
      || !executionFenceWriteScope
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        'approval scopes must be arrays of repository-relative paths',
      );
    }
    const suppliedEffectiveWriteScope = normalizedArray(
      request.effectiveWriteScope ?? requestedWriteScope,
    );
    if (
      !suppliedEffectiveWriteScope
      || !sameJson(effectiveWriteScope, suppliedEffectiveWriteScope)
    ) {
      return failure(
        'paused',
        'write_scope_changed',
        'effectiveWriteScope must equal the participant, node, and execution-fence intersection',
      );
    }
    const workspaceHandle = request.workspaceHandle == null
      ? null
      : structuredClone(request.workspaceHandle);
    const workspaceDigest = collabConstraintsDigest(workspaceHandle);
    const policy = executionPolicyForProfile(adapterId);
    const policyDigest = collabConstraintsDigest(policy);
    const sessionKey = nonEmptyString(request.sessionKey)
      ? request.sessionKey
      : null;
    const officialKey = officialRequestKey({
      officialRequestId: request.officialRequestId,
      runId: request.runId,
      nodeId: request.nodeId,
      turnId: request.turnId,
      grantVersion: request.grantVersion,
      sessionKey,
    });
    const existingId = officialRequests.get(officialKey);
    if (existingId) {
      const existing = approvals.get(existingId);
      if (
        existing
        && existing.status === 'pending'
        && existing.providerActionDigest === providerActionDigest
        && sameJson(existing.action, normalized.action)
        && sameJson(existing.participantWriteScope, participantWriteScope)
        && sameJson(existing.nodeWriteScope, nodeWriteScope)
        && sameJson(existing.executionFenceWriteScope, executionFenceWriteScope)
        && sameJson(existing.effectiveWriteScope, effectiveWriteScope)
        && existing.workspaceDigest === workspaceDigest
        && existing.expiresAt === request.expiresAt
        && existing.policyDigest === policyDigest
      ) {
        return success('pending', { approval: structuredClone(existing), replayed: true });
      }
      if (!existing?.providerActionDigest) {
        return failure(
          'paused',
          'permission_rebind_required',
          'legacy pending permission lacks exact provider-action evidence and must be requested again',
        );
      }
      if (existing?.status === 'consumed') {
        return failure(
          'paused',
          'approval_consumed',
          'the official request ID was already consumed',
        );
      }
      return failure(
        'invalid_request',
        'idempotency_conflict',
        'official request was reused for a different action, scope, workspace, policy, or expiry',
      );
    }

    counter += 1;
    const approvalId = `approval-${counter}-${approvalDigest({
      runId: request.runId,
      nodeId: request.nodeId,
      turnId: request.turnId,
      grantVersion: request.grantVersion,
      officialRequestId: request.officialRequestId,
      action: normalized.action,
      providerActionDigest,
      policyDigest,
    }).slice(0, 16)}`;
    const approval = {
      approvalId,
      adapterId,
      userId: startGrant.userId,
      officialRequestId: request.officialRequestId,
      participantId,
      runId: request.runId,
      nodeId: request.nodeId,
      turnId: request.turnId,
      grantVersion: request.grantVersion,
      sessionKey,
      writeScope: structuredClone(effectiveWriteScope),
      participantWriteScope: structuredClone(participantWriteScope),
      nodeWriteScope: structuredClone(nodeWriteScope),
      executionFenceWriteScope: structuredClone(executionFenceWriteScope),
      effectiveWriteScope: structuredClone(effectiveWriteScope),
      workspaceHandle,
      workspaceDigest,
      action: structuredClone(normalized.action),
      actionDigest: digest,
      providerActionDigest,
      providerEventSeq: Number.isSafeInteger(request.providerEventSeq)
        ? request.providerEventSeq
        : null,
      providerEventIdentity: {
        seq: Number.isSafeInteger(request.providerEventSeq)
          ? request.providerEventSeq
          : null,
        officialRequestId: request.officialRequestId,
        actionDigest: digest,
        providerActionDigest,
        turnId: request.turnId,
        nodeId: request.nodeId,
        participantId,
        adapterId,
      },
      policy,
      policyDigest,
      expiresAt: request.expiresAt,
      requestedAt: new Date(current).toISOString(),
      decision: null,
      status: 'pending',
      usedAt: null,
    };
    approvals.set(approvalId, approval);
    officialRequests.set(officialKey, approvalId);
    return success('pending', { approval: structuredClone(approval) });
  };

  const authorizeApproval = async (decision = {}) => {
    if (
      decision.trustedChannel !== true
      || decision.actor?.kind !== 'user'
      || decision.actor?.authenticated !== true
      || decision.actor?.id !== startGrant.userId
    ) {
      return failure('unauthorized', 'unauthorized', 'only the bound trusted user may authorize this request');
    }
    if (!nonEmptyString(decision.requestId)) {
      return failure('invalid_request', 'invalid_request', 'authorization requestId is required');
    }
    if (!['allow', 'deny'].includes(decision.decision)) {
      return failure('invalid_request', 'invalid_request', 'decision must be allow or deny');
    }
    const approval = approvals.get(decision.approvalId);
    if (!approval) {
      return failure('not_found', 'not_found', 'approval request was not found');
    }
    const authorizedScope = collabEffectiveWriteScope(
      participantForApproval(approval)?.writeScope || [],
      approval.nodeWriteScope || [],
      approval.executionFenceWriteScope || [],
    );
    if (
      !sameJson(authorizedScope, approval.effectiveWriteScope)
      || !sameJson(authorizedScope, approval.writeScope)
      || (
        decision.effectiveWriteScope !== undefined
        && !sameJson(authorizedScope, decision.effectiveWriteScope)
      )
    ) {
      return failure(
        'paused',
        'write_scope_changed',
        'approval scope no longer equals the verified effective intersection',
      );
    }
    if (
      decision.actionDigest !== undefined
      && decision.actionDigest !== approval.actionDigest
    ) {
      return failure('paused', 'approval_mismatch', 'normalized permission action changed');
    }
    if (!approval.providerActionDigest) {
      return failure(
        'paused',
        'permission_rebind_required',
        'legacy pending permission lacks exact provider-action evidence',
      );
    }
    if (
      decision.providerActionDigest !== undefined
      && decision.providerActionDigest !== approval.providerActionDigest
    ) {
      return failure('paused', 'approval_mismatch', 'provider permission action changed');
    }
    if (
      decision.policyDigest !== undefined
      && decision.policyDigest !== approval.policyDigest
    ) {
      return failure('paused', 'policy_changed', 'permission execution policy changed');
    }
    if (now() >= approval.expiresAt) {
      approval.status = 'expired';
      return failure('paused', 'approval_expired', 'approval request has expired');
    }
    if (approval.decision) {
      if (approval.decision === decision.decision) {
        return success('authorized', { approval: structuredClone(approval), replayed: true });
      }
      return failure('invalid_request', 'decision_conflict', 'approval already has a different decision');
    }
    approval.decision = decision.decision;
    approval.decisionRequestId = decision.requestId || null;
    approval.decidedAt = new Date(now()).toISOString();
    approval.status = decision.decision === 'allow' ? 'authorized' : 'denied';
    return success('authorized', { approval: structuredClone(approval) });
  };

  const claimApproval = (approvalId, expected) => {
    const current = approvals.get(approvalId);
    if (current !== expected) {
      return failure('paused', 'approval_changed', 'approval changed while execution was prepared');
    }
    if (current.usedAt || current.status === 'consumed') {
      return failure('paused', 'approval_consumed', 'approval has already been consumed');
    }
    if (current.decision !== 'allow' || current.status !== 'authorized') {
      return failure('paused', 'approval_not_allowed', 'approval is not authorized for execution');
    }
    if (now() >= current.expiresAt) {
      current.status = 'expired';
      return failure('paused', 'approval_expired', 'approval expired while execution was prepared');
    }
    current.usedAt = new Date(now()).toISOString();
    current.status = 'consumed';
    return success('claimed');
  };

  const executeApproval = async ({ approvalId, binding = {}, execute, content } = {}) => {
    const approval = approvals.get(approvalId);
    if (!approval) {
      return failure('not_found', 'not_found', 'approval request was not found');
    }
    if (approval.decision !== 'allow') {
      return failure('paused', 'approval_not_allowed', 'approval has not been allowed by the bound user');
    }
    if (approval.usedAt) {
      return failure('paused', 'approval_consumed', 'approval has already been consumed');
    }
    if (now() >= approval.expiresAt) {
      approval.status = 'expired';
      return failure('paused', 'approval_expired', 'approval expired before execution');
    }
    if (binding.participantId !== approval.participantId) {
      return failure('paused', 'binding_changed', 'participant does not own this approval');
    }
    for (const key of ['runId', 'nodeId', 'turnId']) {
      if (binding[key] !== approval[key]) {
        return failure('paused', 'binding_changed', `${key} does not match the approved node turn`);
      }
    }
    if (binding.grantVersion !== approval.grantVersion) {
      return failure('paused', 'grant_version_changed', 'grantVersion changed after approval');
    }
    const executionScope = collabEffectiveWriteScope(
      participantForApproval(approval)?.writeScope || [],
      binding.nodeWriteScope ?? approval.nodeWriteScope ?? [],
      binding.executionFenceWriteScope ?? approval.executionFenceWriteScope ?? [],
    );
    if (
      !sameJson(executionScope, approval.effectiveWriteScope)
      || !sameJson(executionScope, approval.writeScope)
      || (
        binding.effectiveWriteScope !== undefined
        && !sameJson(executionScope, binding.effectiveWriteScope)
      )
    ) {
      return failure(
        'paused',
        'write_scope_changed',
        'effective scope changed after approval',
      );
    }
    if (!sameJson(binding.writeScope, approval.writeScope)) {
      return failure('paused', 'write_scope_changed', 'writeScope changed after approval');
    }
    for (const key of [
      'participantWriteScope',
      'nodeWriteScope',
      'executionFenceWriteScope',
      'effectiveWriteScope',
    ]) {
      if (
        binding[key] !== undefined
        && !sameJson(binding[key], approval[key])
      ) {
        return failure('paused', 'write_scope_changed', `${key} changed after approval`);
      }
    }
    if (
      binding.workspaceHandle !== undefined
      && collabConstraintsDigest(binding.workspaceHandle) !== approval.workspaceDigest
    ) {
      return failure('paused', 'workspace_changed', 'workspace handle changed after approval');
    }
    const normalizedBinding = normalizeAction(binding.action);
    if (!normalizedBinding.ok) return normalizedBinding;
    if (actionDigest(normalizedBinding.action) !== approval.actionDigest) {
      return failure('paused', 'action_changed', 'action changed after approval');
    }
    const providerBinding = Object.hasOwn(binding, 'providerAction')
      ? providerActionDigestFor(binding.providerAction)
      : binding.providerActionDigest;
    if (
      providerBinding !== undefined
      && providerBinding !== approval.providerActionDigest
    ) {
      return failure('paused', 'action_changed', 'provider action changed after approval');
    }
    const policyCheck = validateExecutionAction(
      adapterId,
      normalizedBinding.action,
    );
    if (!policyCheck.ok) return policyCheck;
    if (normalizedBinding.action.kind === 'file_write') {
      return executeFencedFileWrite({
        startGrant,
        approval,
        binding,
        execute,
        content,
        claimApproval: () => claimApproval(approvalId, approval),
      });
    }
    if (typeof execute !== 'function') {
      return failure('invalid_request', 'invalid_request', 'execute callback is required');
    }

    approval.usedAt = new Date(now()).toISOString();
    approval.status = 'consumed';
    try {
      const result = await execute(structuredClone(normalizedBinding.action));
      return success('executed', {
        approval: structuredClone(approval),
        result,
      });
    } catch (error) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        `approved action failed after consumption: ${error?.message || String(error)}`,
        { approval: structuredClone(approval) },
      );
    }
  };

  const consumePermissionApproval = async (decision = {}) => {
    if (
      decision.trustedChannel !== true
      || decision.actor?.kind !== 'user'
      || decision.actor?.authenticated !== true
      || decision.actor?.id !== startGrant.userId
    ) {
      return failure('unauthorized', 'unauthorized', 'only the bound trusted user may consume approval');
    }
    const approval = approvals.get(decision.approvalId);
    if (!approval) return failure('not_found', 'unknown_approval', 'approval request was not found');
    if (!approval.providerActionDigest) {
      return failure(
        'paused',
        'permission_rebind_required',
        'legacy pending permission lacks exact provider-action evidence',
      );
    }
    if (approval.usedAt || approval.status === 'consumed') {
      return failure('paused', 'approval_consumed', 'approval has already been consumed');
    }
    if (now() >= approval.expiresAt || approval.expiresAt !== decision.expiresAt) {
      return failure('paused', 'approval_expired', 'approval is expired or its expiry changed');
    }
    if (!['allow', 'deny'].includes(decision.decision)) {
      return failure('invalid_request', 'invalid_request', 'approval decision must be allow or deny');
    }
    if (
      approval.decision !== decision.decision
      || approval.turnId !== decision.turnId
      || approval.actionDigest !== decision.actionDigest
      || (
        decision.providerActionDigest !== undefined
        && approval.providerActionDigest !== decision.providerActionDigest
      )
      || approval.grantVersion !== decision.grantVersion
      || (
        decision.workspaceDigest !== undefined
        && approval.workspaceDigest !== decision.workspaceDigest
      )
      || (
        decision.policyDigest !== undefined
        && approval.policyDigest !== decision.policyDigest
      )
    ) {
      return failure('paused', 'approval_mismatch', 'permission continuation does not match pending approval');
    }
    approval.usedAt = new Date(now()).toISOString();
    approval.status = 'consumed';
    return success('consumed', { approval: structuredClone(approval) });
  };

  return success('ready', {
    store: {
      adapterId,
      userId: startGrant.userId,
      requestApproval,
      authorizeApproval,
      executeApproval,
      consumePermissionApproval,
      restoreApprovals(records = []) {
        let restored = 0;
        for (const record of records) {
          if (
            !record
            || typeof record !== 'object'
            || !nonEmptyString(record.approvalId)
            || !nonEmptyString(record.officialRequestId)
            || approvals.has(record.approvalId)
          ) {
            continue;
          }
          const approval = structuredClone(record);
          approvals.set(approval.approvalId, approval);
          officialRequests.set(officialRequestKey(approval), approval.approvalId);
          const counterMatch = /^approval-(\d+)-/.exec(approval.approvalId);
          if (counterMatch) {
            counter = Math.max(counter, Number(counterMatch[1]) || 0);
          }
          restored += 1;
        }
        return restored;
      },
      getApproval(approvalId) {
        const approval = approvals.get(approvalId);
        return approval ? structuredClone(approval) : null;
      },
    },
  });
};
