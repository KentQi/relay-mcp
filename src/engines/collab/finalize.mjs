import { createHash, randomUUID } from 'node:crypto';
import {
  cp,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  COLLAB_STATUSES,
  assertConfirmedReview,
  makeCollabReceipt,
} from './contract.mjs';
import {
  createCandidateExecutionFence,
  isTrustedCollabCandidateExecutionFence,
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
} from './execution-fence.mjs';
import {
  LITERAL_GIT_ENV,
  trustedGitRun as gitRun,
} from './git.mjs';
import { validateCollabWrite } from './permissions.mjs';
import {
  isGitObjectId,
  readGitObjectFormat,
} from '../facts.mjs';
import {
  assertRootBindingCurrent,
  collabApprovedScopeDigest,
  collabCandidateApprovalDigest,
  ensureBindingLedger,
  refreshRootBindingClaim,
  settleRootBinding,
  collabSessionClaim,
  collabSessionEnd,
} from './store.mjs';
import { createCollabWorktreeManager } from './worktrees.mjs';
import {
  assertNoSymlinkComponents,
  claimLockExpiry,
  parseLockContent,
} from '../../util.mjs';
import '../session.mjs';

const FINALIZE_VERSION = 1;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const FINALIZE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMPONENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_COMPONENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const safePathComponent = (value) => (
  COMPONENT_ID_RE.test(String(value || ''))
  && !/[. ]$/.test(String(value || ''))
  && !WINDOWS_RESERVED_COMPONENT_RE.test(String(value || ''))
);
const ACCEPTANCE_COPY_SKIP = new Set(['.git', '.relay', 'node_modules']);
const ACCEPTANCE_SENSITIVE = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.ssh',
  '.aws',
  '.gnupg',
]);
const MAX_ACCEPTANCE_FILES = 10_000;
const MAX_ACCEPTANCE_BYTES = 128 * 1024 * 1024;
const isAcceptanceSensitive = (name) => {
  const lower = name.toLowerCase();
  return (
    ACCEPTANCE_SENSITIVE.has(lower)
    || lower.startsWith('.env.')
    || lower.includes('credential')
    || lower.includes('secret')
    || /^id_(?:rsa|ed25519)(?:\.|$)/.test(lower)
    || /\.(?:key|pem)$/.test(lower)
  );
};

const clone = (value) => structuredClone(value);

const canonicalValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalValue(value[key])]),
  );
};

const digestOf = (value) =>
  `sha256:${createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex')}`;

const approvedScopeDigestFor = collabApprovedScopeDigest;
const candidateApprovalDigestFor = collabCandidateApprovalDigest;

const publicationMarkerFor = ({
  runId,
  finalizeId,
  candidateId,
  approvalDigest,
  scopeDigest,
}) => `relay-collab-finalize:${digestOf({
  version: FINALIZE_VERSION,
  runId,
  finalizeId,
  candidateId,
  approvalDigest,
  scopeDigest,
}).slice('sha256:'.length, 'sha256:'.length + 32)}`;

export class CollabFinalizeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CollabFinalizeError';
    this.code = code;
    Object.assign(this, details);
  }
}

const fail = (code, message, details = {}) => {
  throw new CollabFinalizeError(code, message, details);
};

const receipt = ({
  status,
  code = null,
  message = null,
  requestId = null,
  details = null,
}) => ({
  ok: status === COLLAB_STATUSES.COMPLETED,
  ...makeCollabReceipt({
    action: 'finalize',
    status,
    code,
    message,
    requestId,
    details,
  }),
});

const candidateOf = (run, candidateId) =>
  (run.candidates || []).find((candidate) => candidate.candidateId === candidateId)
  || null;

const assertCompletionAuthorization = (state, runId, finalizeId) => {
  const { run } = state;
  const operation = state.finalize;
  if (!operation || operation.finalizeId !== finalizeId) {
    fail('finalize_conflict', 'finalization operation no longer matches the durable intent');
  }
  const candidate = candidateOf(run, operation.candidateId);
  const confirmation = state.confirmation;
  const publishIntent = operation.publishIntent;
  const authorization = publishIntent?.authorization;
  if (
    !candidate
    || run.currentCandidateId !== candidate.candidateId
    || candidate.status !== 'confirmed'
    || candidate.planRevision !== run.planRevision
    || candidate.evidenceDigest !== operation.evidenceDigest
    || !DIGEST_RE.test(String(candidate.scopeDigest || ''))
    || candidate.scopeDigest !== approvedScopeDigestFor(run)
    || !DIGEST_RE.test(String(candidate.approvalDigest || ''))
    || candidate.approvalDigest !== candidateApprovalDigestFor(runId, candidate)
  ) {
    fail(
      'candidate_changed',
      'current candidate changed after finalization authorization',
    );
  }
  if (
    !confirmation
    || confirmation.candidateId !== candidate.candidateId
    || confirmation.evidenceDigest !== candidate.evidenceDigest
    || confirmation.decision !== 'accept'
    || confirmation.planRevision !== run.planRevision
    || confirmation.scopeDigest !== candidate.scopeDigest
    || confirmation.approvalDigest !== candidate.approvalDigest
  ) {
    fail(
      'candidate_changed',
      'initiator confirmation no longer matches the current candidate and plan',
    );
  }
  assertConfirmedReview(run, candidate, confirmation, fail);
  if (
    !publishIntent
    || publishIntent.candidateId !== candidate.candidateId
    || publishIntent.mode !== run.mode
    || publishIntent.task !== (run.task || null)
    || !authorization
    || authorization.runId !== runId
    || authorization.finalizeId !== finalizeId
    || authorization.candidateId !== candidate.candidateId
    || authorization.mode !== run.mode
    || authorization.task !== (run.task || null)
    || authorization.scopeDigest !== candidate.scopeDigest
    || authorization.approvalDigest !== candidate.approvalDigest
    || publishIntent.authorizationDigest !== digestOf(authorization)
    || publishIntent.marker !== publicationMarkerFor({
      runId,
      finalizeId,
      candidateId: candidate.candidateId,
      approvalDigest: candidate.approvalDigest,
      scopeDigest: candidate.scopeDigest,
    })
  ) {
    fail(
      'candidate_changed',
      'durable finalize publish intent no longer matches the candidate and confirmation',
    );
  }
  return { candidate, confirmation, publishIntent };
};

const acceptedResultForNode = (run, nodeId, nodeRevision = null) =>
  (run.results || [])
    .filter((result) => (
      result.nodeId === nodeId
      && result.status === 'accepted'
      && (
        nodeRevision == null
        || result.nodeRevision === nodeRevision
      )
    ))
    .sort((left, right) => (
      String(right.acceptedAt || '').localeCompare(String(left.acceptedAt || ''))
    ))[0] || null;

const artifactIdsFromResult = (result) => {
  const body = result?.body;
  if (Array.isArray(body?.artifactIds)) {
    return body.artifactIds.map((item) => {
      if (typeof item !== 'string' || !item.trim()) {
        fail('invalid_integration_result', 'artifactIds must contain non-empty strings');
      }
      return item;
    });
  }
  return [];
};

const capturedResultDigestFor = (result) => {
  const {
    acceptedAt,
    artifactId,
    artifactDigest,
    artifactIds,
    resultMessageId,
    ...staged
  } = result;
  return digestOf({
    ...staged,
    status: 'capturing',
  });
};

const capturedResultsFor = (run, integrationNode, integrationResult) => {
  const owners = [{ node: integrationNode, result: integrationResult }];
  const seen = new Set([integrationNode.nodeId]);
  for (const owner of owners) {
    const { node, result } = owner;
    const { artifactId, artifactDigest, artifactIds, inputSnapshot } = result;
    const requiresCapturedArtifact = node === integrationNode
      || (node.writeScope || []).length > 0
      || artifactId !== undefined
      || artifactDigest !== undefined
      || artifactIds !== undefined;
    if (
      requiresCapturedArtifact && (
        typeof artifactId !== 'string' || !artifactId
        || !DIGEST_RE.test(String(artifactDigest || ''))
        || !Array.isArray(artifactIds) || artifactIds.length !== 1 || artifactIds[0] !== artifactId
      )
    ) {
      fail('integration_artifact_missing', `accepted result ${result.resultId} has no captured output`);
    }
    const turn = (run.turns || []).find((item) => item.turnId === result.turnId);
    const turnResultMatches = requiresCapturedArtifact
      ? turn?.resultId === result.resultId
      : turn?.resultId === undefined || turn.resultId === result.resultId;
    if (
      node.status !== 'completed'
      || result.runId !== run.runId
      || result.participantId !== node.participantId
      || turn?.status !== 'completed'
      || turn.nodeId !== node.nodeId
      || turn.participantId !== node.participantId
      || turn.artifactId !== artifactId
      || !turnResultMatches
      || turn.nodeRevision !== node.nodeRevision
      || !Number.isInteger(turn.attempt) || turn.attempt !== node.attempt || turn.attempt !== result.attempt
      || !Number.isInteger(inputSnapshot?.planRevision)
      || inputSnapshot.planRevision > run.planRevision
      || (node === integrationNode && inputSnapshot.planRevision !== run.planRevision)
      || inputSnapshot.nodeRevision !== node.nodeRevision
      || inputSnapshot.grantVersion !== (node.grantVersion || run.grantVersion || 1)
      || digestOf(inputSnapshot) !== digestOf(turn.inputSnapshot ?? null)
    ) {
      fail('artifact_owner_stale', `captured output is not owned by the current turn of ${node.nodeId}`);
    }
    owner.turn = turn;
    const dependencyIds = [...new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])];
    const versions = inputSnapshot.dependencyVersions;
    if (!Array.isArray(versions) || versions.length !== dependencyIds.length) {
      fail('integration_dependency_stale', `captured inputs no longer match the plan for ${node.nodeId}`);
    }
    for (const dependencyId of dependencyIds) {
      const dependency = (run.nodes || []).find((item) => item.nodeId === dependencyId);
      const accepted = dependency && acceptedResultForNode(run, dependencyId, dependency.nodeRevision);
      if (!accepted || !versions.some((version) => (
        version?.nodeId === dependencyId
        && version.nodeRevision === dependency.nodeRevision
        && version.resultId === accepted.resultId
      ))) {
        fail('integration_dependency_stale', `captured inputs do not include the current result of ${dependencyId}`);
      }
      if (!seen.has(dependencyId)) {
        seen.add(dependencyId);
        owners.push({ node: dependency, result: accepted });
      }
    }
  }
  return owners;
};

const capturedChangesFor = async ({ run, binding, owner, artifact }) => {
  const { node, result, turn } = owner;
  const ref = artifact.ref;
  if (
    ref?.kind !== 'git_tree' || ref.source !== 'output'
    || !SHA_RE.test(String(ref.resolvedTree || ''))
    || ref.baseSha !== binding.baseSha
    || ref.executionBranch !== binding.executionBranch
    || ref.executionRoot !== binding.executionRoot
    || artifact.runId !== run.runId
    || artifact.nodeId !== node.nodeId
    || artifact.turnId !== turn.turnId
    || artifact.sha256 !== result.artifactDigest
    || ref.resultId !== result.resultId
    || ref.resultDigest !== capturedResultDigestFor(result)
    || ref.nodeRevision !== node.nodeRevision
    || ref.attempt !== turn.attempt
    || ref.planRevision !== result.inputSnapshot.planRevision
    || ref.grantVersion !== result.inputSnapshot.grantVersion
    || digestOf(ref.inputSnapshot ?? null) !== digestOf(result.inputSnapshot)
  ) {
    fail('integration_artifact_binding_changed', `captured artifact ${artifact.artifactId} does not match the accepted turn and task binding`);
  }
  const participant = (run.participants || []).find((item) => item.participantId === node.participantId);
  if (!participant) fail('integration_artifact_scope_changed', `participant for ${node.nodeId} is missing`);
  const approved = (run.constraints?.participants || []).find((item) => item.participantId === node.participantId);
  const scopes = new Map([participant.writeScope || [], approved?.writeScope]
    .filter((scope) => scope !== undefined).map((scope) => [JSON.stringify(scope), scope]));
  // With a common base, identical raw entries prove the blob, mode and deletion agree.
  const entries = (await gitOrFail(
    binding.executionRoot, 'diff-tree', '--no-commit-id', '--no-renames', '--raw',
    '--no-abbrev', '-r', '-z', binding.baseSha, ref.resolvedTree, '--',
  )).split('\0');
  entries.pop();
  if (!entries.length) fail('integration_artifact_missing', `captured artifact ${artifact.artifactId} has no changes`);
  const changes = new Map();
  for (let index = 0; index < entries.length; index += 2) {
    const file = entries[index + 1];
    for (const scope of scopes.values()) {
      const allowed = await validateCollabWrite({
        repositoryRoot: binding.executionRoot,
        participantId: node.participantId,
        adapterId: participant.adapterId,
        role: participant.role,
        participantWriteScope: scope,
        nodeWriteScope: node.writeScope || [],
        path: file,
      });
      if (!allowed.ok || allowed.normalizedPath !== file) {
        fail('integration_artifact_scope_changed', `captured change ${file} is outside the approved scope of ${node.nodeId}`);
      }
    }
    changes.set(file, entries[index]);
  }
  return changes;
};

const validateResultRefs = (resultRefs) => {
  if (resultRefs == null) return [];
  if (!Array.isArray(resultRefs)) fail('invalid_request', 'resultRefs must be an array');
  return resultRefs.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('invalid_request', `resultRefs[${index}] must be an object`);
    }
    if (typeof item.ref !== 'string' && typeof item.digest !== 'string') {
      fail('invalid_request', `resultRefs[${index}] requires ref or digest`);
    }
    const identity = item.digest || item.ref;
    if (!DIGEST_RE.test(identity)) {
      fail('invalid_request', `resultRefs[${index}] is not a sha256 digest`);
    }
    return {
      ...(typeof item.ref === 'string' ? { ref: item.ref } : {}),
      ...(typeof item.digest === 'string' ? { digest: item.digest } : {}),
    };
  });
};

const publicationSummaryFor = (run, candidate, actor) => {
  const artifactFacts = (candidate.artifactDigests || [])
    .map((item) => `${item.artifactId}@${item.digest}`)
    .sort();
  const resultFacts = (candidate.resultRefs || [])
    .map((item) => item.digest || item.ref)
    .filter(Boolean)
    .sort();
  return [
    'collab',
    `run=${run.runId}`,
    `candidate=${candidate.candidateId}`,
    `mode=${run.mode}`,
    ...(run.task ? [`task=${run.task}`] : []),
    ...(candidate.integrationNodeId
      ? [`node=${candidate.integrationNodeId}`]
      : []),
    ...(candidate.integrationResultId
      ? [`result=${candidate.integrationResultId}`]
      : []),
    `actor=${actor.kind}:${actor.id}`,
    `artifacts=${artifactFacts.length ? artifactFacts.join(',') : '-'}`,
    `results=${resultFacts.length ? resultFacts.join(',') : '-'}`,
    `evidence=${candidate.evidenceDigest}`,
  ].join(' ');
};

const validateArtifactDigests = (artifactDigests) => {
  if (artifactDigests == null) return [];
  if (!Array.isArray(artifactDigests)) {
    fail('invalid_request', 'artifactDigests must be an array');
  }
  return artifactDigests.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('invalid_request', `artifactDigests[${index}] must be an object`);
    }
    if (typeof item.artifactId !== 'string' || !item.artifactId.trim()) {
      fail('invalid_request', `artifactDigests[${index}].artifactId is required`);
    }
    if (!DIGEST_RE.test(String(item.digest || ''))) {
      fail('invalid_request', `artifactDigests[${index}].digest must be sha256`);
    }
    return {
      artifactId: item.artifactId,
      digest: item.digest,
    };
  });
};

const captureWorkingTree = async (executionRoot, head) => {
  const indexDir = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-index-'));
  const indexPath = path.join(indexDir, 'index');
  const objectFormat = await readGitObjectFormat(executionRoot);
  if (!objectFormat) {
    fail('tree_capture_failed', 'repository object format is unavailable');
  }
  const env = {
    ...LITERAL_GIT_ENV,
    GIT_INDEX_FILE: indexPath,
  };
  try {
    const readTree = await gitRun(
      executionRoot,
      'read-tree',
      head,
      { __gitOpts: true, env },
    );
    if (!readTree.ok) {
      fail('tree_capture_failed', readTree.stderr || readTree.stdout || 'git read-tree failed');
    }
    const add = await gitRun(
      executionRoot,
      'add',
      '-A',
      { __gitOpts: true, env },
    );
    if (!add.ok) {
      fail('tree_capture_failed', add.stderr || add.stdout || 'git add failed');
    }
    const written = await gitRun(
      executionRoot,
      'write-tree',
      { __gitOpts: true, env },
    );
    if (!written.ok || !isGitObjectId(written.stdout.trim(), objectFormat)) {
      fail('tree_capture_failed', written.stderr || written.stdout || 'git write-tree failed');
    }
    return written.stdout.trim();
  } finally {
    await rm(indexDir, { recursive: true, force: true });
  }
};

const gitOrFail = async (root, ...args) => {
  const result = await gitRun(root, ...args, {
    __gitOpts: true,
    env: { ...LITERAL_GIT_ENV },
  });
  if (!result.ok) {
    fail('git_error', result.stderr || result.stdout || `git ${args.join(' ')} failed`);
  }
  return result.stdout.trim();
};

const registeredWorktree = async (root, target) => {
  const listed = await gitRun(root, 'worktree', 'list', '--porcelain');
  if (!listed.ok) {
    fail('git_error', listed.stderr || listed.stdout || 'git worktree list failed');
  }
  return listed.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .some((candidate) => path.resolve(candidate) === path.resolve(target));
};

const candidateRootFor = (controlRoot, runId, finalizeId) => path.join(
  controlRoot,
  '.relay',
  'collab',
  runId,
  'finalize',
  finalizeId,
  'candidate',
);

const directoryIdentity = async (
  target,
  label,
  { requirePrivate = false } = {},
) => {
  const lexical = path.resolve(target);
  const info = await lstat(lexical);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('symlink_escape', `${label} is not a real directory`);
  }
  const [actual, bound] = await Promise.all([
    realpath(lexical),
    stat(lexical, { bigint: true }),
  ]);
  if (process.platform !== 'win32') {
    if (
      typeof process.getuid === 'function'
      && bound.uid !== BigInt(process.getuid())
    ) {
      fail('symlink_escape', `${label} is owned by another user`);
    }
    if (requirePrivate && (bound.mode & 0o077n) !== 0n) {
      fail('symlink_escape', `${label} is not private to the current user`);
    }
  }
  return {
    actual,
    dev: bound.dev,
    ino: bound.ino,
  };
};

const sameDirectoryIdentity = (left, right) => (
  left.actual === right.actual
  && left.dev === right.dev
  && left.ino === right.ino
);

const acceptancePathParts = (sourceRoot, sourcePath) => {
  const relative = path.relative(sourceRoot, sourcePath);
  if (!relative) return [];
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('candidate_environment_failed', 'candidate snapshot path escaped its frozen source');
  }
  return relative.split(path.sep);
};

const validateFrozenAcceptanceSource = async (
  sourceRoot,
  {
    expectedHead,
    expectedTree,
  },
) => {
  const head = await gitOrFail(sourceRoot, 'rev-parse', 'HEAD');
  const tree = await gitOrFail(sourceRoot, 'rev-parse', 'HEAD^{tree}');
  if (head !== expectedHead || tree !== expectedTree) {
    fail('candidate_changed', 'candidate snapshot no longer matches the frozen tree');
  }
  const status = await gitOrFail(
    sourceRoot,
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignored=matching',
  );
  if (status) {
    fail('candidate_changed', 'candidate snapshot is dirty before acceptance');
  }

  let files = 0;
  let bytes = 0;
  const pending = [sourceRoot];
  while (pending.length) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (ACCEPTANCE_COPY_SKIP.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (isAcceptanceSensitive(entry.name)) {
        fail(
          'candidate_environment_unsafe',
          `candidate acceptance source contains protected path ${path.relative(sourceRoot, absolute)}`,
        );
      }
      if (entry.isSymbolicLink()) {
        fail(
          'candidate_environment_unsupported',
          `candidate acceptance source contains a symlink: ${path.relative(sourceRoot, absolute)}`,
        );
      }
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) {
        fail(
          'candidate_environment_unsupported',
          `candidate acceptance source contains a non-regular entry: ${path.relative(sourceRoot, absolute)}`,
        );
      }
      const metadata = await lstat(absolute);
      files += 1;
      bytes += metadata.size;
      if (files > MAX_ACCEPTANCE_FILES || bytes > MAX_ACCEPTANCE_BYTES) {
        fail(
          'candidate_environment_too_large',
          'candidate acceptance source exceeds the private snapshot budget',
        );
      }
    }
  }
};

const copyFrozenAcceptanceSource = async (sourceRoot, workspaceRoot) => {
  await cp(sourceRoot, workspaceRoot, {
    recursive: true,
    errorOnExist: true,
    force: false,
    dereference: false,
    verbatimSymlinks: true,
    filter: (sourcePath) => (
      !acceptancePathParts(sourceRoot, sourcePath)
        .some((part) => ACCEPTANCE_COPY_SKIP.has(part))
    ),
  });
};

const HOOKS_CLEANUP_ATTEMPTS = 3;
const HOOKS_CLEANUP_RETRY_DELAY_MS = 10;
const HOOKS_CLEANUP_DIAGNOSTIC_LIMIT = 8;

const cleanupFreshHooksRoot = async (
  hooksRoot,
  { remove = rmdir, attempts = HOOKS_CLEANUP_ATTEMPTS } = {},
) => {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await remove(hooksRoot);
      return null;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(
          resolve,
          HOOKS_CLEANUP_RETRY_DELAY_MS * attempt,
        ));
      }
    }
  }
  return {
    code: 'candidate_hooks_cleanup_failed',
    path: hooksRoot,
    attempts,
    errorCode: lastError?.code || null,
    message: String(lastError?.message || lastError || 'hooks cleanup failed').slice(0, 500),
  };
};

const gitWithFreshEmptyHooks = async (finalizeRoot, root, hooksOptions = {}, ...args) => {
  const hooksRoot = await mkdtemp(path.join(finalizeRoot, '.candidate-hooks-'));
  try {
    return await gitRun(
      root,
      ...args,
      {
        __gitOpts: true,
        gitHooksPath: hooksRoot,
      },
    );
  } finally {
    // A cleanup failure must not replace the real Git receipt with an unrelated
    // filesystem error; report it through a bounded diagnostic instead.
    const diagnostic = await cleanupFreshHooksRoot(hooksRoot, {
      remove: hooksOptions.cleanup || rmdir,
    });
    if (diagnostic && typeof hooksOptions.onCleanupDiagnostic === 'function') {
      hooksOptions.onCleanupDiagnostic(diagnostic);
    }
  }
};

const withCleanupDiagnostics = (details, diagnostics) => {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return details;
  return {
    ...details,
    cleanupDiagnostics: clone(diagnostics.slice(0, HOOKS_CLEANUP_DIAGNOSTIC_LIMIT)),
  };
};

const claimForTask = async (controlRoot, task, {
  now = Date.now(),
} = {}) => {
  const claimPath = path.join(controlRoot, '.relay', 'claims', `${task}.lock`);
  const raw = await readFile(claimPath, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (raw == null) fail('claim_generation_missing', `${task} claim lock is missing`);
  const info = parseLockContent(raw);
  if (info.corrupt || !info.token || !info.holder) {
    fail('claim_generation_missing', `${task} claim lock is incomplete`);
  }
  const expiry = claimLockExpiry(info, { now });
  return { path: claimPath, raw, info, expiry };
};

const sessionFailureMessage = (result) =>
  String(result?.content?.[0]?.text || 'relay_session_end failed')
    .split('\n')
    .filter(Boolean)
    .slice(0, 8)
    .join('\n');

const ensureCompletionEvidence = (mode, details, candidate, publishIntent = null) => {
  if (!details || typeof details !== 'object') {
    fail('invalid_publish_evidence', 'relay_session_end returned no finalization evidence');
  }
  if (!DIGEST_RE.test(String(candidate.evidenceDigest || ''))) {
    fail('invalid_candidate', 'candidate evidenceDigest is invalid');
  }
  if (mode === 'worktree') {
    if (!SHA_RE.test(String(details.codeSha || ''))) {
      fail('invalid_publish_evidence', 'code commit SHA is missing');
    }
    if (!SHA_RE.test(String(details.controlSha || ''))) {
      fail('invalid_publish_evidence', 'control commit SHA is missing');
    }
    if (details.codeTreeSha !== candidate.treeSha) {
      fail(
        'candidate_changed',
        'published code tree differs from the confirmed candidate tree',
      );
    }
  } else if (!SHA_RE.test(String(details.controlSha || ''))) {
    fail('invalid_publish_evidence', 'maintenance summary commit SHA is missing');
  }
  if (publishIntent) {
    if (
      details.marker !== publishIntent.marker
      || details.authorizationDigest !== publishIntent.authorizationDigest
      || details.approvalDigest !== candidate.approvalDigest
      || details.scopeDigest !== candidate.scopeDigest
      || details.claimGeneration !== (
        publishIntent.authorization?.claimGeneration || null
      )
    ) {
      fail(
        'invalid_publish_evidence',
        'published Git receipt does not match the durable finalize authorization',
      );
    }
  }
  return clone(details);
};

export const collabFinalizeId = ({
  runId,
  candidateId,
  evidenceDigest,
}) => `finalize-${digestOf({
  version: FINALIZE_VERSION,
  runId,
  candidateId,
  evidenceDigest,
}).slice('sha256:'.length, 'sha256:'.length + 32)}`;

export class CollabFinalizer {
  constructor({
    controlRoot,
    store,
    sessionEnd = collabSessionEnd,
    verifyPublishedGit = sessionEnd === collabSessionEnd,
    now = () => Date.now(),
    executionFenceFactory = createCandidateExecutionFence,
    acceptanceWorkspaceCleanup = rm,
    hooksCleanup = rmdir,
  } = {}) {
    if (typeof controlRoot !== 'string' || !controlRoot.trim()) {
      throw new TypeError('controlRoot is required');
    }
    if (!store || typeof store.recover !== 'function' || typeof store.transact !== 'function') {
      throw new TypeError('a CollabStore-compatible store is required');
    }
    if (typeof sessionEnd !== 'function') {
      throw new TypeError('sessionEnd must be a function');
    }
    if (typeof executionFenceFactory !== 'function') {
      throw new TypeError('executionFenceFactory must be a function');
    }
    if (typeof acceptanceWorkspaceCleanup !== 'function') {
      throw new TypeError('acceptanceWorkspaceCleanup must be a function');
    }
    if (typeof hooksCleanup !== 'function') {
      throw new TypeError('hooksCleanup must be a function');
    }
    this.controlRoot = path.resolve(controlRoot);
    this.store = store;
    this.sessionEnd = sessionEnd;
    this.verifyPublishedGit = verifyPublishedGit === true;
    this.now = now;
    this.executionFenceFactory = executionFenceFactory;
    this.acceptanceWorkspaceCleanup = acceptanceWorkspaceCleanup;
    this.hooksCleanup = hooksCleanup;
    this.locks = new Map();
  }

  async #withRunLock(runId, operation) {
    const previous = this.locks.get(runId) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.locks.set(runId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(runId) === queued) this.locks.delete(runId);
    }
  }

  async #bindingForRun(runId, state, task) {
    if (state.run.mode !== 'worktree') return null;
    try {
      const current = await assertRootBindingCurrent({
        controlRoot: this.controlRoot,
        runId,
        task,
      });
      return current.binding;
    } catch (error) {
      fail(
        error?.code || 'binding_changed',
        error?.message || String(error),
        { retryable: true },
      );
    }
  }

  async #actorForRun(run, { requireActiveClaim = true } = {}) {
    if (run.mode === 'worktree') {
      const claim = await claimForTask(this.controlRoot, run.task, { now: this.now() });
      if (requireActiveClaim && claim.expiry.expired) {
        fail(
          'claim_expired',
          `${run.task} claim expired after ${claim.expiry.ageMinutes} minutes; complete TTL takeover before publishing`,
          { retryable: true },
        );
      }
      return { kind: 'claim', id: claim.info.holder };
    }
    if (typeof run.initiatorId !== 'string' || !run.initiatorId.trim()) {
      fail('invalid_run_identity', 'verified run initiator identity is missing');
    }
    return { kind: 'initiator', id: run.initiatorId };
  }

  async #publicationFor(run, candidate, {
    model = null,
    allowExpiredClaim = false,
  } = {}) {
    const storedActor = await this.#actorForRun(run, {
      requireActiveClaim: !allowExpiredClaim,
    });
    const actor = {
      ...storedActor,
      ...(model ? { id: model } : {}),
    };
    return {
      actor,
      model: actor.id,
      summary: publicationSummaryFor(run, candidate, actor),
    };
  }

  async #assertClaim({
    runId,
    state,
    task,
    model,
    allowClaimTakeover = false,
  }) {
    if (state.run.mode !== 'worktree') return null;
    let claim = await claimForTask(this.controlRoot, task, { now: this.now() });
    if (
      (claim.info.holder !== model || claim.expiry.expired)
      && allowClaimTakeover
      && claim.expiry.expired
    ) {
      const takeover = await collabSessionClaim(
        {
          root: this.controlRoot,
          task,
          model,
          worktree: true,
        },
        {
          takeover: {
            allow: true,
            runId,
            task,
          },
        },
      );
      if (takeover.isError) {
        fail(
          'claim_takeover_failed',
          String(takeover.content?.[0]?.text || 'claim takeover failed').slice(0, 2_000),
          { retryable: true },
        );
      }
      claim = await claimForTask(this.controlRoot, task, { now: this.now() });
    }
    if (claim.info.holder !== model) {
      fail(
        'claim_not_owned',
        `${task} is held by ${claim.info.holder}, not ${model || '(missing model)'}`,
      );
    }
    if (claim.expiry.expired) {
      fail(
        'claim_expired',
        `${task} claim expired after ${claim.expiry.ageMinutes} minutes; complete TTL takeover before publishing`,
        { retryable: true },
      );
    }
    const actualGeneration = `claim:${digestOf({
      task,
      holder: claim.info.holder,
      token: claim.info.token,
      acquiredAt: claim.info.acquiredAt,
    }).slice('sha256:'.length)}`;
    let binding;
    try {
      binding = (await assertRootBindingCurrent({
        controlRoot: this.controlRoot,
        runId,
        task,
      })).binding;
    } catch (error) {
      if (
        allowClaimTakeover
        && error?.code === 'stale_claim_generation'
      ) {
        const refreshed = await refreshRootBindingClaim({
          controlRoot: this.controlRoot,
          runId,
          task,
        });
        await this.store.transact(runId, {}, (next) => {
          next.claimTakeover = {
            task,
            model,
            claimGeneration: refreshed.claimGeneration,
            at: new Date(this.now()).toISOString(),
          };
          next.run.claimGeneration = refreshed.claimGeneration;
          return {
            state: next,
            events: [{ type: 'claim_takeover_rebound', task, model }],
          };
        });
        return refreshed;
      }
      fail(
        error?.code || 'binding_changed',
        error?.message || String(error),
        { retryable: true },
      );
    }
    if (binding.claimGeneration !== actualGeneration) {
      if (!allowClaimTakeover) {
        fail(
          'stale_claim_generation',
          `binding ${runId} no longer owns the current claim generation`,
          { retryable: true },
        );
      }
      const refreshed = await refreshRootBindingClaim({
        controlRoot: this.controlRoot,
        runId,
        task,
      });
      await this.store.transact(runId, {}, (next) => {
        next.claimTakeover = {
          task,
          model,
          claimGeneration: refreshed.claimGeneration,
          at: new Date(this.now()).toISOString(),
        };
        next.run.claimGeneration = refreshed.claimGeneration;
        return {
          state: next,
          events: [{ type: 'claim_takeover_rebound', task, model }],
        };
      });
      return refreshed;
    }
    return binding;
  }

  async #assertCandidate({
    runId,
    candidateId,
    evidenceDigest,
    publication = null,
    allowClaimTakeover = false,
    requireCleanHead = true,
  }) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    if (recovered.state.cancelled || recovered.state.cancelling
      || ['cancelled', 'cancelling'].includes(run.status)) {
      fail('run_cancelled', 'run is cancelling or cancelled before publication');
    }
    const candidate = candidateOf(run, candidateId);
    if (!candidate || run.currentCandidateId !== candidateId) {
      fail('candidate_changed', 'candidate is no longer current');
    }
    if (!['frozen', 'confirmed'].includes(candidate.status)) {
      fail('candidate_not_frozen', 'candidate is no longer frozen or confirmed');
    }
    if (candidate.evidenceDigest !== evidenceDigest) {
      fail('candidate_changed', 'candidate evidence digest changed');
    }
    if (
      candidate.planRevision !== undefined
      && run.planRevision !== undefined
      && candidate.planRevision !== run.planRevision
    ) {
      fail('candidate_changed', 'candidate plan revision is stale');
    }
    const currentScopeDigest = approvedScopeDigestFor(run);
    if (
      !DIGEST_RE.test(String(candidate.scopeDigest || ''))
      || candidate.scopeDigest !== currentScopeDigest
    ) {
      fail(
        'candidate_changed',
        'approved scope digest changed after the candidate was frozen',
      );
    }
    if (
      !DIGEST_RE.test(String(candidate.approvalDigest || ''))
      || candidate.approvalDigest !== candidateApprovalDigestFor(runId, candidate)
    ) {
      fail('candidate_changed', 'candidate approval digest is missing or changed');
    }
    const confirmation = recovered.state.confirmation;
    if (
      !confirmation
      || confirmation.candidateId !== candidateId
      || confirmation.evidenceDigest !== evidenceDigest
      || confirmation.approvalDigest !== candidate.approvalDigest
      || confirmation.scopeDigest !== candidate.scopeDigest
      || confirmation.decision !== 'accept'
      || (
        confirmation.planRevision !== undefined
        && confirmation.planRevision !== run.planRevision
      )
    ) {
      fail('confirmation_required', 'the current candidate requires initiator confirmation');
    }
    assertConfirmedReview(run, candidate, confirmation, fail);
    let binding = null;
    if (run.mode === 'worktree') {
      if (!publication?.model) {
        fail('claim_not_owned', 'model is required for worktree publication');
      }
      binding = await this.#assertClaim({
        runId,
        state: recovered.state,
        task: run.task,
        model: publication.model,
        allowClaimTakeover,
      });
      const currentBranch = await gitOrFail(
        binding.executionRoot,
        'branch',
        '--show-current',
      );
      if (
        candidate.task !== run.task
        || candidate.codeBranch !== currentBranch
      ) {
        fail(
          'candidate_changed',
          'candidate task branch no longer matches the active publication scope',
        );
      }
      const head = await gitOrFail(binding.executionRoot, 'rev-parse', 'HEAD');
      if (
        requireCleanHead
        && candidate.expectedHead
        && head !== candidate.expectedHead
      ) {
        fail('candidate_changed', 'task branch head changed before publication started');
      }
      const workingTree = await captureWorkingTree(binding.executionRoot, head);
      if (candidate.source === 'integration_result' && head === candidate.expectedHead) {
        const expectedTree = await gitOrFail(
          binding.executionRoot,
          'rev-parse',
          `${head}^{tree}`,
        );
        if (workingTree !== expectedTree) {
          fail(
            'integration_worktree_dirty',
            'executionRoot changed before the integrated candidate could be published',
          );
        }
      } else if (workingTree !== candidate.treeSha) {
        fail('candidate_changed', 'working tree differs from the confirmed candidate tree');
      }
    }
    return {
      recovered,
      run,
      candidate,
      confirmation,
      binding,
    };
  }

  async #invalidateCandidate(runId, {
    candidateId,
    finalizeId,
    reason,
  }) {
    if (!candidateId || !finalizeId) return;
    const invalidatedAt = new Date(this.now()).toISOString();
    await this.store.transact(runId, {}, (state) => {
      const candidate = candidateOf(state.run, candidateId);
      if (candidate) {
        candidate.status = 'invalidated';
        candidate.invalidatedAt = invalidatedAt;
        candidate.invalidatedReason = reason;
      }
      const ownsCurrentSlot = state.run.currentCandidateId === candidateId;
      const danglingCurrent = !candidateOf(state.run, state.run.currentCandidateId);
      const confirmationTargetsInvalidated =
        state.confirmation?.candidateId === candidateId;
      if (ownsCurrentSlot || danglingCurrent) {
        state.confirmation = null;
        state.run.currentCandidateId = null;
      } else if (confirmationTargetsInvalidated) {
        state.confirmation = null;
      }
      if (
        state.finalize?.finalizeId === finalizeId
        && state.finalize.candidateId === candidateId
      ) {
        state.finalize.status = 'invalidated';
        state.finalize.invalidatedAt = invalidatedAt;
        state.finalize.invalidatedReason = reason;
      }
      return {
        state,
        events: [{ type: 'candidate_invalidated', reason }],
      };
    });
  }

  async freezeCandidate({
    runId,
    candidateId,
    evidenceDigest,
    artifactDigests = [],
    acceptanceDigest,
    resultRefs = [],
  } = {}) {
    if (typeof runId !== 'string' || typeof candidateId !== 'string' || !runId || !candidateId) {
      fail('invalid_request', 'runId and candidateId are required');
    }
    if (!DIGEST_RE.test(String(evidenceDigest || ''))) {
      fail('invalid_request', 'evidenceDigest must be sha256');
    }
    if (!DIGEST_RE.test(String(acceptanceDigest || ''))) {
      fail('invalid_request', 'acceptanceDigest must be sha256');
    }
    const artifacts = validateArtifactDigests(artifactDigests);
    const results = validateResultRefs(resultRefs);

    try {
      const recovered = await this.store.recover(runId);
      const run = recovered.state.run;
      if (run.status === 'cancelled' || recovered.state.cancelled) {
        fail('run_cancelled', 'cannot freeze a candidate for a cancelled run');
      }
      await this.#actorForRun(run, { requireActiveClaim: false });
      let binding = null;
      let expectedHead = null;
      let treeSha = null;
      let codeBranch = null;
      if (run.mode === 'worktree') {
        binding = await this.#bindingForRun(runId, recovered.state, run.task);
        expectedHead = await gitOrFail(binding.executionRoot, 'rev-parse', 'HEAD');
        codeBranch = await gitOrFail(binding.executionRoot, 'branch', '--show-current');
        if (!codeBranch) fail('candidate_changed', 'task execution root is detached');
        treeSha = await captureWorkingTree(binding.executionRoot, expectedHead);
      }
      const scopeDigest = approvedScopeDigestFor(run);

      const frozenAt = new Date(this.now()).toISOString();
      const persisted = await this.store.transact(runId, {}, (state) => {
        if (state.run.status === 'cancelled' || state.cancelled) {
          return {
            state,
            events: [],
            result: receipt({
              status: COLLAB_STATUSES.REJECTED,
              code: 'run_cancelled',
              message: 'run was cancelled before candidate freeze',
            }),
          };
        }
        for (const candidate of state.run.candidates || []) {
          if (candidate.status === 'frozen' || candidate.status === 'confirmed') {
            candidate.status = 'invalidated';
            candidate.invalidatedAt = frozenAt;
            candidate.invalidatedReason = 'superseded by a new candidate';
          }
        }
        const candidate = {
          candidateId,
          status: 'frozen',
          planRevision: state.run.planRevision,
          evidenceDigest,
          artifactDigests: artifacts,
          acceptanceDigest,
          resultRefs: results,
          treeSha,
          expectedHead,
          codeBranch,
          task: state.run.task || null,
          claimGeneration: binding?.claimGeneration || null,
          scopeDigest,
          frozenAt,
        };
        candidate.approvalDigest = candidateApprovalDigestFor(runId, candidate);
        const existingIndex = (state.run.candidates || []).findIndex(
          (item) => item.candidateId === candidateId,
        );
        if (existingIndex >= 0) {
          state.run.candidates[existingIndex] = candidate;
        } else {
          state.run.candidates.push(candidate);
        }
        state.run.currentCandidateId = candidateId;
        state.confirmation = null;
        return {
          state,
          events: [{ type: 'candidate_frozen', candidateId }],
          result: { ok: true, candidate: clone(candidate) },
        };
      });
      if (persisted?.ok === false) return persisted;
      return { ok: true, ...persisted };
    } catch (error) {
      if (error instanceof CollabFinalizeError) {
        return receipt({
          status: COLLAB_STATUSES.REJECTED,
          code: error.code,
          message: error.message,
          details: error.details || null,
        });
      }
      throw error;
    }
  }

  async freezeFromRun({
    runId,
    nodeId,
    resultId = null,
    candidateId = null,
    acceptanceDigest = null,
  } = {}) {
    if (
      typeof runId !== 'string'
      || typeof nodeId !== 'string'
      || !runId
      || !nodeId
    ) {
      return receipt({
        status: COLLAB_STATUSES.REJECTED,
        code: 'invalid_request',
        message: 'runId and integration nodeId are required',
      });
    }
    try {
      const recovered = await this.store.recover(runId);
      const run = recovered.state.run;
      if (run.status === 'cancelled' || recovered.state.cancelled) {
        fail('run_cancelled', 'cannot integrate a candidate for a cancelled run');
      }
      const actor = await this.#actorForRun(run, { requireActiveClaim: false });
      const node = (run.nodes || []).find((item) => item.nodeId === nodeId);
      if (!node) fail('not_found', `integration node not found: ${nodeId}`);
      if (node.status !== 'completed') {
        fail('integration_not_complete', `integration node ${nodeId} is not completed`);
      }
      const result = acceptedResultForNode(run, nodeId, node.nodeRevision);
      if (!result || (resultId && result.resultId !== resultId)) {
        fail(
          'integration_result_missing',
          `integration node ${nodeId} has no accepted result at revision ${node.nodeRevision}`,
        );
      }
      if (
        result.inputSnapshot?.planRevision !== undefined
        && result.inputSnapshot.planRevision !== run.planRevision
      ) {
        fail('integration_result_stale', 'integration result belongs to an older plan revision');
      }
      const captured = run.mode === 'worktree' && (
        run.executionBranch
        || ['artifactId', 'artifactDigest', 'artifactIds'].some((key) => Object.hasOwn(result, key))
      ) ? capturedResultsFor(run, node, result) : null;
      const acceptedDependencies = captured ? captured.slice(1).map((owner) => owner.result) : [];
      for (const dependencyId of captured ? [] : node.dependsOn || []) {
        const dependency = (run.nodes || []).find((item) => item.nodeId === dependencyId);
        if (!dependency) {
          fail('integration_dependency_missing', `dependency node not found: ${dependencyId}`);
        }
        const dependencyResult = acceptedResultForNode(
          run,
          dependencyId,
          dependency.nodeRevision,
        );
        if (!dependencyResult) {
          fail(
            'integration_dependency_incomplete',
            `dependency ${dependencyId} has no accepted result at its current revision`,
          );
        }
        acceptedDependencies.push(dependencyResult);
      }

      let binding = null;
      let expectedHead = null;
      let treeSha = null;
      let codeBranch = null;
      const verifiedArtifacts = [];
      if (run.mode === 'worktree') {
        binding = await this.#assertClaim({
          runId,
          state: recovered.state,
          task: run.task,
          model: actor.id,
          allowClaimTakeover: false,
        });
        expectedHead = await gitOrFail(binding.executionRoot, 'rev-parse', 'HEAD');
        codeBranch = await gitOrFail(binding.executionRoot, 'branch', '--show-current');
        if (!codeBranch) {
          fail('integration_worktree_dirty', 'task execution root is detached');
        }
        if (captured && (
          codeBranch !== binding.executionBranch
          || run.executionBranch !== codeBranch
          || run.executionRoot !== binding.executionRoot
          || run.baseSha !== binding.baseSha
          || expectedHead !== binding.baseSha
        )) {
          fail('integration_candidate_changed', 'task root, branch or head has changed since the captured baseline');
        }
        const workingTree = await captureWorkingTree(binding.executionRoot, expectedHead);
        const expectedTree = await gitOrFail(
          binding.executionRoot,
          'rev-parse',
          `${expectedHead}^{tree}`,
        );
        if (workingTree !== expectedTree) {
          fail(
            'integration_worktree_dirty',
            'executionRoot must be clean before publishing a separately integrated artifact tree',
          );
        }

        const artifactIds = captured
          ? captured.map(({ result: ownerResult }) => ownerResult.artifactId).filter(Boolean)
          : [...new Set(artifactIdsFromResult(result))];
        if (artifactIds.length === 0) {
          fail(
            'integration_artifact_missing',
            'integration result must reference at least one verified artifact',
          );
        }
        const dependencyArtifactIds = new Set(captured ? [] :
          acceptedDependencies.flatMap((dependencyResult) =>
            artifactIdsFromResult(dependencyResult)),
        );
        const omittedDependencyArtifacts = [...dependencyArtifactIds].filter(
          (artifactId) => !artifactIds.includes(artifactId),
        );
        if (omittedDependencyArtifacts.length > 0) {
          fail(
            'integration_artifact_incomplete',
            `integration result omitted dependency artifacts: ${omittedDependencyArtifacts.join(', ')}`,
          );
        }
        const legacyOwners = new Map([result, ...acceptedDependencies].map((owner) => [owner.nodeId, owner]));
        const created = await createCollabWorktreeManager({
          controlRoot: this.controlRoot,
        });
        if (!created.ok) {
          fail(
            created.code || 'artifact_manager_unavailable',
            created.message || 'cannot create collaboration worktree manager',
          );
        }
        for (const artifactId of artifactIds) {
          const verified = await created.manager.verifyArtifact({ runId, artifactId });
          if (!verified.ok) {
            fail(
              verified.code || 'artifact_verification_failed',
              verified.message || `artifact ${artifactId} failed verification`,
            );
          }
          const artifact = verified.artifact;
          if (!captured && (artifact.ref?.kind === 'git_tree' || !legacyOwners.has(artifact.nodeId))) {
            fail(
              'integration_artifact_unauthorized',
              `artifact ${artifactId} is not a legacy artifact of an accepted integration input`,
            );
          }
          if (!captured && artifact.turnId !== legacyOwners.get(artifact.nodeId).turnId) {
            fail(
              'artifact_owner_stale',
              `artifact ${artifactId} was not emitted by the node's current accepted turn`,
            );
          }
          verifiedArtifacts.push(artifact);
        }
        const candidateArtifactId = captured
          ? result.artifactId
          : (result.body?.candidateArtifactId
            || (verifiedArtifacts.length === 1 ? verifiedArtifacts[0].artifactId : null));
        if (!candidateArtifactId) {
          fail(
            'integration_candidate_ambiguous',
            'integration result must select candidateArtifactId when multiple artifacts are present',
          );
        }
        const candidateArtifact = verifiedArtifacts.find(
          (artifact) => artifact.artifactId === candidateArtifactId,
        );
        if (!candidateArtifact) {
          fail(
            'integration_candidate_missing',
            `candidate artifact is not in the verified artifact set: ${candidateArtifactId}`,
          );
        }
        if (captured) {
          const candidateChanges = await capturedChangesFor({ run, binding, owner: captured[0], artifact: candidateArtifact });
          for (const owner of captured.slice(1)) {
            if (!owner.result.artifactId) continue;
            const artifact = verifiedArtifacts.find((item) => item.artifactId === owner.result.artifactId);
            const changes = await capturedChangesFor({ run, binding, owner, artifact });
            for (const [file, change] of changes) {
              if (candidateChanges.get(file) !== change) {
                fail('integration_dependency_not_integrated', `candidate does not preserve the captured change to ${file} from ${owner.node.nodeId}`);
              }
            }
          }
        } else {
          if (
            candidateArtifact.nodeId !== nodeId
            || candidateArtifact.ref?.kind !== 'git'
            || candidateArtifact.ref?.source !== 'output'
            || !SHA_RE.test(String(candidateArtifact.ref?.resolvedCommit || ''))
            || !SHA_RE.test(String(candidateArtifact.ref?.resolvedTree || ''))
          ) {
            fail(
              'integration_candidate_invalid',
              'candidateArtifactId must identify a Git output artifact from the integration node',
            );
          }
          const descends = await gitRun(
            binding.executionRoot, 'merge-base', '--is-ancestor', expectedHead, candidateArtifact.ref.resolvedCommit,
          );
          if (!descends.ok) {
            fail(
              'integration_candidate_changed',
              'candidate artifact does not descend from the current task branch head',
            );
          }
        }
        treeSha = candidateArtifact.ref.resolvedTree;
      }

      const resultRefs = validateResultRefs(
        result.body?.resultRefs
        || (run.mode === 'result'
          ? [{ digest: digestOf(result.body || result) }]
          : []),
      );
      const acceptance = acceptanceDigest || digestOf({
        task: run.task || null,
        acceptance: run.constraints?.acceptance || null,
      });
      if (!DIGEST_RE.test(String(acceptance || ''))) {
        fail('invalid_request', 'acceptanceDigest must be sha256');
      }
      const artifactDigests = verifiedArtifacts.map((artifact) => ({
        artifactId: artifact.artifactId,
        digest: artifact.sha256,
        nodeId: artifact.nodeId,
        turnId: artifact.turnId,
      }));
      const scopeDigest = approvedScopeDigestFor(run);
      const evidenceDigest = digestOf({
        version: FINALIZE_VERSION,
        runId,
        planRevision: run.planRevision,
        nodeId,
        nodeRevision: node.nodeRevision,
        resultId: result.resultId,
        dependencyResultIds: acceptedDependencies.map((item) => item.resultId).sort(),
        artifactDigests,
        resultRefs,
        acceptance,
        ...(captured ? { treeSha, expectedHead, codeBranch, scopeDigest } : {}),
      });
      const id = candidateId
        || `candidate-${nodeId}-${run.planRevision}-${evidenceDigest.slice(7, 15)}`;
      const frozenAt = new Date(this.now()).toISOString();
      const integrated = await this.store.transact(runId, {}, (state) => {
        if (state.cancelled || state.cancelling || ['cancelled', 'cancelling'].includes(state.run.status)) {
          fail('run_cancelled', 'run was cancelled before candidate freeze');
        }
        if (approvedScopeDigestFor(state.run) !== scopeDigest) {
          fail('plan_revision_changed', 'plan or approved scope changed while integrating the candidate');
        }
        if (captured) {
          const currentNode = state.run.nodes.find((item) => item.nodeId === nodeId);
          const currentResult = acceptedResultForNode(state.run, nodeId, currentNode.nodeRevision);
          if (
            !currentResult
            || state.run.baseSha !== binding.baseSha
            || state.run.executionBranch !== codeBranch
            || state.run.executionRoot !== binding.executionRoot
            || digestOf(capturedResultsFor(state.run, currentNode, currentResult)) !== digestOf(captured)
          ) {
            fail('integration_result_stale', 'captured integration evidence changed before candidate freeze');
          }
        }
        const replayed = (state.run.candidates || []).find((candidate) => (
          candidate.integrationResultId === result.resultId
          && candidate.evidenceDigest === evidenceDigest
        ));
        if (replayed) {
          if (['cancelled', 'invalidated'].includes(replayed.status)) {
            fail('candidate_changed', 'the integration result candidate is no longer valid');
          }
          return {
            state,
            events: [],
            result: { ok: true, candidate: clone(replayed), replayed: true },
          };
        }
        for (const candidate of state.run.candidates || []) {
          if (['frozen', 'confirmed'].includes(candidate.status)) {
            candidate.status = 'invalidated';
            candidate.invalidatedAt = frozenAt;
            candidate.invalidatedReason = 'superseded by an integrated candidate';
          }
        }
        const candidate = {
          candidateId: id,
          status: 'frozen',
          source: 'integration_result',
          planRevision: state.run.planRevision,
          integrationNodeId: nodeId,
          integrationResultId: result.resultId,
          evidenceDigest,
          artifactDigests,
          acceptanceDigest: acceptance,
          resultRefs,
          treeSha,
          expectedHead,
          codeBranch,
          task: state.run.task || null,
          claimGeneration: binding?.claimGeneration || null,
          scopeDigest,
          frozenAt,
        };
        candidate.approvalDigest = candidateApprovalDigestFor(runId, candidate);
        state.run.candidates.push(candidate);
        state.run.currentCandidateId = id;
        state.confirmation = null;
        return {
          state,
          events: [{
            type: 'candidate_integrated',
            candidateId: id,
            integrationNodeId: nodeId,
            resultId: result.resultId,
            evidenceDigest,
          }],
          result: { ok: true, candidate: clone(candidate) },
        };
      });
      return integrated;
    } catch (error) {
      if (error instanceof CollabFinalizeError) {
        return receipt({
          status: 'paused',
          code: error.code,
          message: error.message,
          details: error.details || null,
        });
      }
      throw error;
    }
  }

  async #prepare(request) {
    const {
      runId,
      candidateId,
      evidenceDigest,
      finalizeId,
      model,
      summary,
      requestId,
      allowClaimTakeover = false,
    } = request;
    const before = await this.store.recover(runId);
    const existing = before.state.finalize;
    const candidate = candidateOf(before.state.run, candidateId);
    if (!candidate) fail('candidate_changed', 'candidate is no longer current');
    const publication = await this.#publicationFor(before.state.run, candidate, {
      model,
      allowExpiredClaim: allowClaimTakeover,
    });
    const effectiveRequest = {
      ...request,
      model: model || publication.model,
      summary: summary || publication.summary,
    };
    const checked = await this.#assertCandidate({
      runId,
      candidateId,
      evidenceDigest,
      publication: { model: effectiveRequest.model },
      allowClaimTakeover,
      requireCleanHead: existing?.status === 'invalidated'
        || existing?.status === 'paused'
        || !(existing?.attempts > 0),
    });
    if (existing) {
      if (existing.finalizeId !== finalizeId) {
        const replacesSupersededIntent = ['prepared', 'paused'].includes(existing.status)
          && before.state.run.currentCandidateId !== existing.candidateId;
        if (existing.status !== 'invalidated' && !replacesSupersededIntent) {
          fail('finalize_conflict', 'run already owns a different finalize operation');
        }
      } else if (existing.status === 'completed') {
        return { checked, state: checked.recovered.state, completed: true };
      } else if (existing.status === 'cancelled') {
        fail('run_cancelled', 'finalize operation was cancelled');
      } else if (existing.status === 'invalidated') {
        fail('candidate_changed', 'finalize operation was invalidated');
      } else {
        return { checked, state: checked.recovered.state, completed: false };
      }
    }
    const prepared = await this.store.transact(runId, {}, (state) => {
      if (state.finalize) {
        if (state.finalize.finalizeId === finalizeId) {
          if (state.finalize.status === 'invalidated') {
            fail('candidate_changed', 'finalize operation was invalidated before preparation');
          }
          return {
            state,
            events: [],
            result: state.finalize,
          };
        }
        const replacesSupersededIntent = ['prepared', 'paused'].includes(state.finalize.status)
          && state.run.currentCandidateId !== state.finalize.candidateId;
        if (state.finalize.status !== 'invalidated' && !replacesSupersededIntent) {
          return {
            state,
            events: [],
            result: state.finalize,
          };
        }
      }
      const intent = {
        version: FINALIZE_VERSION,
        finalizeId,
        runId,
        candidateId,
        evidenceDigest,
        mode: state.run.mode,
        task: state.run.task || null,
        requestId: requestId || null,
        requestDigest: digestOf(effectiveRequest),
        model: effectiveRequest.model,
        summary: effectiveRequest.summary,
        status: 'prepared',
        attempts: 0,
        preparedAt: new Date(this.now()).toISOString(),
        acceptance: null,
        publishIntent: null,
        published: null,
        lastError: null,
        cancelRequestedAt: null,
      };
      state.finalize = intent;
      return {
        state,
        events: [{ type: 'finalize_prepared', finalizeId, candidateId }],
        result: clampFinalizeState(intent),
      };
    });
    if (prepared.finalizeId !== finalizeId) {
      fail('finalize_conflict', 'run already owns a different finalize operation');
    }
    return {
      checked,
      state: { ...checked.recovered.state, finalize: prepared },
      completed: false,
    };
  }

  async #recordAcceptance(runId, finalizeId, acceptance) {
    return this.store.transact(runId, {}, (state) => {
      const operation = state.finalize;
      if (!operation || operation.finalizeId !== finalizeId) {
        fail('finalize_conflict', 'acceptance callback does not match the durable finalize intent');
      }
      if (operation.status === 'cancelled') {
        fail('run_cancelled', 'finalize was cancelled before acceptance completed');
      }
      assertCompletionAuthorization(state, runId, finalizeId);
      const expectedAcceptanceRoot = operation.publishIntent?.acceptanceRoot;
      const expectedTree = operation.mode === 'worktree'
        ? operation.publishIntent?.treeSha
        : null;
      const expectedSourceRoot = operation.publishIntent?.acceptanceSourceRoot;
      const expectedSourceHead = operation.publishIntent?.acceptanceSourceHead;
      const expectedSourceTree = operation.publishIntent?.acceptanceSourceTree;
      if (
        !acceptance
        || acceptance.candidateId !== operation.candidateId
        || typeof acceptance.acceptanceRoot !== 'string'
        || typeof expectedAcceptanceRoot !== 'string'
        || path.resolve(acceptance.acceptanceRoot) !== path.resolve(expectedAcceptanceRoot)
        || acceptance.treeSha !== expectedTree
        || typeof acceptance.sourceRoot !== 'string'
        || typeof expectedSourceRoot !== 'string'
        || path.resolve(acceptance.sourceRoot) !== path.resolve(expectedSourceRoot)
        || acceptance.sourceHead !== expectedSourceHead
        || acceptance.sourceTree !== expectedSourceTree
        || !SHA_RE.test(String(acceptance.sourceHead || ''))
        || !SHA_RE.test(String(acceptance.sourceTree || ''))
        || !Number.isInteger(acceptance.executed)
        || acceptance.executed < 0
        || !/^[a-f0-9]{64}$/.test(String(acceptance.acceptanceDigest || ''))
      ) {
        fail(
          'candidate_changed',
          'acceptance does not match the current candidate and execution source',
        );
      }
      if (operation.status !== 'publishing') {
        operation.status = 'accepted';
      }
      operation.acceptance = clone(acceptance);
      operation.acceptedAt = new Date(this.now()).toISOString();
      return {
        state,
        events: [{ type: 'finalize_accepted', finalizeId }],
      };
    });
  }

  async #verifyPublishAuthorization({
    runId,
    candidateId,
    evidenceDigest,
    finalizeId,
    authorizationDigest,
    marker,
    model,
    allowClaimTakeover,
  }) {
    const recovered = await this.store.recover(runId);
    const operation = recovered.state.finalize;
    if (
      !operation
      || operation.finalizeId !== finalizeId
      || operation.candidateId !== candidateId
      || operation.evidenceDigest !== evidenceDigest
      || operation.status !== 'publishing'
      || !operation.publishIntent
    ) {
      fail('durable_authorization_missing', 'durable finalize publish intent is unavailable');
    }
    if (
      operation.publishIntent.authorizationDigest !== authorizationDigest
      || digestOf(operation.publishIntent.authorization) !== authorizationDigest
      || operation.publishIntent.marker !== marker
    ) {
      fail('durable_authorization_changed', 'durable finalize publish authorization changed');
    }
    return this.#assertCandidate({
      runId,
      candidateId,
      evidenceDigest,
      publication: { model },
      allowClaimTakeover,
      requireCleanHead: false,
    });
  }

  async #markPublishing(runId, finalizeId, publishIntent) {
    return this.store.transact(runId, {}, (state) => {
      const operation = state.finalize;
      if (!operation || operation.finalizeId !== finalizeId) {
        fail('finalize_conflict', 'publish request does not match the durable finalize intent');
      }
      if (operation.status === 'cancelled'
        || state.cancelled
        || state.cancelling
        || ['cancelled', 'cancelling'].includes(state.run.status)) {
        fail('run_cancelled', 'finalize was cancelled before publish started');
      }
      if (operation.status === 'completed') return { state, events: [] };
      operation.status = 'publishing';
      operation.lastError = null;
      operation.attempts = (operation.attempts || 0) + 1;
      operation.publishIntent = clone(publishIntent);
      operation.publishStartedAt = new Date(this.now()).toISOString();
      return {
        state,
        events: [{
          type: 'finalize_publish_started',
          finalizeId,
          attempt: operation.attempts,
        }],
      };
    });
  }

  async #recordPublished(runId, finalizeId, evidence) {
    return this.store.transact(runId, {}, (state) => {
      const operation = state.finalize;
      if (!operation || operation.finalizeId !== finalizeId) {
        fail('finalize_conflict', 'publish evidence does not match finalize intent');
      }
      if (
        operation.status === 'cancelled'
        || state.cancelled
        || state.cancelling
        || ['cancelled', 'cancelling'].includes(state.run.status)
      ) {
        fail('run_cancelled', 'finalize was cancelled before publish evidence was recorded');
      }
      if (!['publishing', 'published'].includes(operation.status)) {
        fail('finalize_conflict', 'publish evidence requires a publishing finalize intent');
      }
      assertCompletionAuthorization(state, runId, finalizeId);
      if (operation.status === 'published') {
        operation.published = clone(evidence);
        operation.publishedAt = new Date(this.now()).toISOString();
        return { state, events: [] };
      }
      operation.status = 'published';
      operation.published = clone(evidence);
      operation.publishedAt = new Date(this.now()).toISOString();
      return {
        state,
        events: [{ type: 'finalize_published', finalizeId }],
      };
    });
  }

  async #complete(runId, finalizeId, requestId, evidence) {
    const idempotencyKey = `finalize:${runId}:${finalizeId}`;
    try {
      return await this.store.transact(
        runId,
        {
          idempotencyKey,
          requestDigest: digestOf({
            runId,
            finalizeId,
            evidence,
          }),
        },
        (state) => {
          const operation = state.finalize;
          if (!operation || operation.finalizeId !== finalizeId) {
            fail('finalize_conflict', 'completion does not match finalize intent');
          }
          if (operation.status === 'cancelled') {
            fail('run_cancelled', 'finalize was cancelled before completion');
          }
          if (operation.status !== 'published') {
            fail('finalize_conflict', 'completion requires durable publish evidence');
          }
          assertCompletionAuthorization(state, runId, finalizeId);
          const completion = receipt({
            status: COLLAB_STATUSES.COMPLETED,
            requestId,
            details: {
              runId,
              finalizeId,
              candidateId: operation.candidateId,
              mode: operation.mode,
              task: operation.task,
              published: clone(evidence),
              ...(Array.isArray(evidence?.cleanupDiagnostics)
                && evidence.cleanupDiagnostics.length > 0
                ? { cleanupDiagnostics: clone(evidence.cleanupDiagnostics) }
                : {}),
            },
          });
          operation.status = 'completed';
          operation.completedAt = new Date(this.now()).toISOString();
          operation.receipt = clone(completion);
          state.run.status = 'completed';
          state.run.blocked = null;
          state.cancelled = false;
          state.cancelling = false;
          return {
            state,
            events: [{ type: 'finalize_completed', finalizeId }],
            receipt: completion,
          };
        },
      );
    } catch (error) {
      if (!(error instanceof CollabFinalizeError)) throw error;
      if (error.code === 'candidate_changed') {
        await this.#invalidateCandidate(runId, {
          candidateId: evidence?.candidateId || null,
          finalizeId,
          reason: error.message,
        }).catch(() => {});
      }
      return receipt({
        status: 'paused',
        code: error.code,
        message: error.message,
        requestId,
        details: withCleanupDiagnostics(
          error.details || null,
          evidence?.cleanupDiagnostics || [],
        ),
      });
    }
  }

  async #createCandidateRoot({
    runId,
    finalizeId,
    binding,
    candidate,
    cleanupDiagnostics = [],
  }) {
    const hooksOptions = (command) => ({
      cleanup: this.hooksCleanup,
      onCleanupDiagnostic: (diagnostic) => {
        if (cleanupDiagnostics.length < HOOKS_CLEANUP_DIAGNOSTIC_LIMIT) {
          cleanupDiagnostics.push({ ...diagnostic, command });
        }
      },
    });
    const finalizeRoot = path.join(
      this.controlRoot,
      '.relay',
      'collab',
      runId,
      'finalize',
      finalizeId,
    );
    const candidateRoot = candidateRootFor(this.controlRoot, runId, finalizeId);
    try {
      await assertNoSymlinkComponents(
        this.controlRoot,
        path.relative(this.controlRoot, finalizeRoot),
        'candidate finalize root',
      );
      await assertNoSymlinkComponents(
        this.controlRoot,
        path.relative(this.controlRoot, candidateRoot),
        'candidate leaf',
      );
    } catch (error) {
      fail('symlink_escape', error?.message || String(error));
    }
    const finalizeParent = path.dirname(finalizeRoot);
    await mkdir(finalizeParent, { recursive: true, mode: 0o700 });
    await assertNoSymlinkComponents(
      this.controlRoot,
      path.relative(this.controlRoot, finalizeParent),
      'candidate finalize parent',
    );
    let createdFinalizeRoot = false;
    try {
      await mkdir(finalizeRoot, { mode: 0o700 });
      createdFinalizeRoot = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const finalizeIdentityBefore = await directoryIdentity(
      finalizeRoot,
      'candidate finalize root',
      { requirePrivate: createdFinalizeRoot },
    );
    const candidateRegistered = await registeredWorktree(
      binding.executionRoot,
      candidateRoot,
    );
    if (candidateRegistered) {
      const removed = await gitWithFreshEmptyHooks(
        finalizeRoot,
        binding.executionRoot,
        hooksOptions('worktree remove'),
        'worktree',
        'remove',
        '--force',
        candidateRoot,
      );
      if (!removed.ok) {
        fail(
          'candidate_cleanup_failed',
          removed.stderr || removed.stdout || 'failed to remove owned candidate worktree',
        );
      }
    } else {
      const existing = await lstat(candidateRoot).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (existing) {
        fail(
          'candidate_environment_orphan',
          'candidate path exists without an exact Git worktree ownership record',
        );
      }
    }

    const headTree = await gitOrFail(
      binding.executionRoot,
      'rev-parse',
      `${candidate.expectedHead}^{tree}`,
    );
    let candidateCommit = candidate.expectedHead;
    if (headTree !== candidate.treeSha) {
      candidateCommit = await gitOrFail(
        binding.executionRoot,
        'commit-tree',
        candidate.treeSha,
        '-p',
        candidate.expectedHead,
        '-m',
        `relay collab candidate ${candidate.candidateId}`,
      );
    }
    const added = await gitWithFreshEmptyHooks(
      finalizeRoot,
      binding.executionRoot,
      hooksOptions('worktree add'),
      'worktree',
      'add',
      '--detach',
      candidateRoot,
      candidateCommit,
    );
    if (!added.ok) {
      fail('candidate_environment_failed', added.stderr || added.stdout || 'git worktree add failed');
    }
    try {
      await assertNoSymlinkComponents(
        this.controlRoot,
        path.relative(this.controlRoot, candidateRoot),
        'candidate root',
      );
      const [finalizeIdentityAfter, candidateInfo, candidateActual] = await Promise.all([
        directoryIdentity(finalizeRoot, 'candidate finalize root'),
        lstat(candidateRoot),
        realpath(candidateRoot),
      ]);
      if (
        !sameDirectoryIdentity(finalizeIdentityBefore, finalizeIdentityAfter)
        || candidateInfo.isSymbolicLink()
        || !candidateInfo.isDirectory()
        || path.dirname(candidateActual) !== finalizeIdentityAfter.actual
        || path.basename(candidateActual) !== path.basename(candidateRoot)
      ) {
        fail(
          'symlink_escape',
          'candidate root directory identity changed during creation',
        );
      }
    } catch (error) {
      if (error instanceof CollabFinalizeError) throw error;
      fail('symlink_escape', error?.message || String(error));
    }
    return {
      path: candidateRoot,
      commit: candidateCommit,
      cleanup: async () => {
        const ownership = await this.store.recover(runId);
        if (
          ownership.state.finalize?.finalizeId !== finalizeId
          || ownership.state.finalize?.publishIntent?.acceptanceRoot !== candidateRoot
        ) {
          return;
        }
        if (!await registeredWorktree(binding.executionRoot, candidateRoot)) return;
        const removed = await gitWithFreshEmptyHooks(
          finalizeRoot,
          binding.executionRoot,
          hooksOptions('worktree remove'),
          'worktree',
          'remove',
          '--force',
          candidateRoot,
        );
        if (!removed.ok) {
          fail(
            'candidate_cleanup_failed',
            removed.stderr || removed.stdout || 'failed to remove owned candidate worktree',
          );
        }
      },
    };
  }

  async #createCandidateAcceptanceEnvironment({
    sourceRoot,
    expectedHead,
    expectedTree,
    executionRoot,
  }) {
    const baseRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-acceptance-'));
    const cleanup = async () => this.acceptanceWorkspaceCleanup(
      baseRoot,
      {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      },
    );
    try {
      await validateFrozenAcceptanceSource(sourceRoot, {
        expectedHead,
        expectedTree,
      });
      const workspaceRoot = path.join(baseRoot, 'workspace');
      const tempRoot = path.join(baseRoot, 'temp');
      await mkdir(tempRoot, { mode: 0o700 });
      await copyFrozenAcceptanceSource(sourceRoot, workspaceRoot);
      await validateFrozenAcceptanceSource(sourceRoot, {
        expectedHead,
        expectedTree,
      });

      const [workspaceReal, controlReal, executionReal] = await Promise.all([
        realpath(workspaceRoot),
        realpath(this.controlRoot),
        realpath(executionRoot),
      ]);
      if (
        workspaceReal === controlReal
        || workspaceReal === executionReal
        || workspaceReal.startsWith(`${controlReal}${path.sep}`)
        || workspaceReal.startsWith(`${executionReal}${path.sep}`)
      ) {
        fail(
          'candidate_environment_unsafe',
          'candidate acceptance snapshot is not isolated from the publish roots',
        );
      }
      const workspaceEntries = await readdir(workspaceReal, { withFileTypes: true });
      const writeScope = [
        '*',
        ...workspaceEntries
          .filter((entry) => entry.isDirectory() && !ACCEPTANCE_COPY_SKIP.has(entry.name))
          .map((entry) => `${entry.name}/**`),
      ];
      const denied = new Set();
      for (const requested of [this.controlRoot, executionRoot, os.homedir()]) {
        const actual = await realpath(requested).catch(() => null);
        if (actual) denied.add(actual);
      }
      const fenceInput = {
        workspaceRoot: workspaceReal,
        writeScope,
        tempRoot,
        denyReadRoots: [...denied],
        readMode: 'workspace',
        network: false,
        networkPolicy: 'denied',
      };
      const created = await this.executionFenceFactory(fenceInput);
      if (!created?.ok || !created.fence) {
        fail(
          created?.code || 'execution_fence_required',
          created?.message || 'verified candidate acceptance fence is unavailable',
          created?.details || { status: created?.status || null },
        );
      }
      const checked = await validateCollabExecutionFenceHandle(created.fence, {
        candidateAcceptance: true,
        workspaceRoot: workspaceReal,
        writeScope,
        factoryVerified: true,
        captureIdentity: this.executionFenceFactory !== createCandidateExecutionFence
          && !isTrustedCollabExecutionFence(created.fence)
          && !isTrustedCollabCandidateExecutionFence(created.fence),
      });
      if (!checked.ok) {
        fail(
          'execution_fence_required',
          checked.message || 'candidate acceptance fence did not validate',
          checked.details || null,
        );
      }
      const runtimeTemp = path.join(tempRoot, 'run');
      await mkdir(runtimeTemp, { recursive: true, mode: 0o700 });
      const runtimeTempReal = await realpath(runtimeTemp);
      // Bubblewrap overrides HOME and XDG/npm cache paths to the writable
      // scratch root it mounts. Keep the host-side isolation env aligned with
      // that effective sandbox layout and pre-create every directory.
      const bubblewrapScratch = created.fence.backend === 'bubblewrap'
        ? await realpath(created.fence.tempRoot)
        : null;
      const runtimeHome = bubblewrapScratch
        ? bubblewrapScratch
        : path.join(tempRoot, 'home', 'run');
      if (!bubblewrapScratch) {
        await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
      }
      const runtimeHomeReal = bubblewrapScratch
        ? bubblewrapScratch
        : await realpath(runtimeHome);
      await Promise.all([
        mkdir(path.join(runtimeHomeReal, '.config'), { recursive: true, mode: 0o700 }),
        mkdir(path.join(runtimeHomeReal, '.cache'), { recursive: true, mode: 0o700 }),
        mkdir(path.join(runtimeHomeReal, '.local', 'share'), { recursive: true, mode: 0o700 }),
        mkdir(path.join(runtimeHomeReal, '.npm'), { recursive: true, mode: 0o700 }),
      ]);
      return {
        workspaceRoot: workspaceReal,
        tempRoot: runtimeTempReal,
        fence: created.fence,
        fenceFactoryVerified: true,
        fenceIdentity: checked.filesystemIdentity,
        writeScope,
        dependencyPolicy: 'frozen-tree-no-installed-dependencies',
        env: {
          PATH: [
            path.dirname(process.execPath),
            '/usr/local/bin',
            '/opt/homebrew/bin',
            '/usr/bin',
            '/bin',
            '/usr/sbin',
            '/sbin',
          ].join(path.delimiter),
          HOME: runtimeHomeReal,
          TMPDIR: runtimeTempReal,
          TMP: runtimeTempReal,
          TEMP: runtimeTempReal,
          XDG_CONFIG_HOME: path.join(runtimeHomeReal, '.config'),
          XDG_CACHE_HOME: path.join(runtimeHomeReal, '.cache'),
          XDG_DATA_HOME: path.join(runtimeHomeReal, '.local', 'share'),
          npm_config_cache: path.join(runtimeHomeReal, '.npm'),
          npm_config_offline: 'true',
          npm_config_audit: 'false',
          npm_config_fund: 'false',
          CI: '1',
        },
        cleanup,
      };
    } catch (error) {
      try {
        await cleanup();
      } catch (cleanupError) {
        throw new CollabFinalizeError(
          'candidate_acceptance_cleanup_failed',
          `candidate acceptance cleanup failed after ${error?.code || 'setup error'}: ${cleanupError?.message || cleanupError}`,
          {
            cause: error,
            cleanupError: cleanupError?.message || String(cleanupError),
          },
        );
      }
      throw error;
    }
  }

  async #commitReceipt(root, sha, label) {
    if (!SHA_RE.test(String(sha || ''))) {
      fail('invalid_publish_evidence', `${label} commit SHA is invalid`);
    }
    const resolved = await gitRun(root, 'rev-parse', '--verify', `${sha}^{commit}`);
    if (!resolved.ok || resolved.stdout.trim() !== sha) {
      fail('invalid_publish_evidence', `${label} commit does not exist at the recorded SHA`);
    }
    const tree = await gitRun(root, 'rev-parse', `${sha}^{tree}`);
    const metadata = await gitRun(root, 'show', '-s', '--format=%P%x00%B', sha);
    if (!tree.ok || !metadata.ok) {
      fail('invalid_publish_evidence', `${label} commit metadata is unavailable`);
    }
    const normalized = metadata.stdout.replace(/\r\n/g, '\n');
    const separator = normalized.indexOf('\0');
    if (separator < 0) {
      fail('invalid_publish_evidence', `${label} commit metadata is malformed`);
    }
    const parents = normalized
      .slice(0, separator)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const message = normalized.slice(separator + 1).trim();
    const changed = await gitRun(
      root,
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-only',
      '-r',
      sha,
      '--',
    );
    if (!changed.ok) {
      fail('invalid_publish_evidence', `${label} commit paths are unavailable`);
    }
    return {
      sha,
      treeSha: tree.stdout.trim(),
      parentSha: parents[0] || null,
      message,
      changedPaths: changed.stdout
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean)
        .sort(),
    };
  }

  async #markerCommits(root, marker) {
    const found = await gitRun(
      root,
      'log',
      '--all',
      '--format=%H',
      '--fixed-strings',
      '--grep',
      marker,
    );
    if (!found.ok) {
      fail('invalid_publish_evidence', found.stderr || found.stdout || 'git log failed');
    }
    return found.stdout.split('\n').map((item) => item.trim()).filter(Boolean);
  }

  async #verifyCompletionEvidence({ publishIntent, candidate, details }) {
    const shaped = ensureCompletionEvidence(
      publishIntent.mode,
      details,
      candidate,
      publishIntent,
    );
    if (!this.verifyPublishedGit) {
      return {
        ...shaped,
        receiptDigest: digestOf(shaped),
      };
    }
    const markerLine = `Relay-Collab-Finalize: ${publishIntent.marker}`;
    let codeReceipt = null;
    if (publishIntent.mode === 'worktree') {
      codeReceipt = await this.#commitReceipt(
        publishIntent.executionRoot,
        shaped.codeSha,
        'code',
      );
      if (
        codeReceipt.treeSha !== candidate.treeSha
        || !codeReceipt.message.includes(markerLine)
        || shaped.codeBranch !== candidate.codeBranch
      ) {
        fail(
          'invalid_publish_evidence',
          'code commit tree, marker, or branch does not match the confirmed candidate',
        );
      }
      if (
        candidate.expectedHead
        && codeReceipt.parentSha
        && codeReceipt.parentSha !== candidate.expectedHead
      ) {
        fail(
          'invalid_publish_evidence',
          'code commit parent does not match the frozen task branch head',
        );
      }
      const branchRef = await gitRun(
        publishIntent.executionRoot,
        'rev-parse',
        '--verify',
        `refs/heads/${candidate.codeBranch}`,
      );
      const inBranch = branchRef.ok
        ? await gitRun(
            publishIntent.executionRoot,
            'merge-base',
            '--is-ancestor',
            codeReceipt.sha,
            branchRef.stdout.trim(),
          )
        : { ok: false };
      if (!branchRef.ok || !inBranch.ok) {
        fail('invalid_publish_evidence', 'code receipt is not owned by the task branch');
      }
    }
    const controlReceipt = await this.#commitReceipt(
      this.controlRoot,
      shaped.controlSha,
      'control',
    );
    if (!controlReceipt.message.includes(markerLine)) {
      fail('invalid_publish_evidence', 'control commit is missing the finalize marker');
    }
    const expectedControlPaths = publishIntent.mode === 'worktree'
      ? ['LOG.md', 'TASKS.md']
      : ['LOG.md'];
    if (
      controlReceipt.changedPaths.length === 0
      || controlReceipt.changedPaths.some(
        (relative) => !expectedControlPaths.includes(relative),
      )
      || (
        publishIntent.mode === 'worktree'
        && expectedControlPaths.some(
          (relative) => !controlReceipt.changedPaths.includes(relative),
        )
      )
    ) {
      fail(
        'invalid_publish_evidence',
        `control commit changed unexpected paths: ${controlReceipt.changedPaths.join(', ') || '(none)'}`,
      );
    }
    if (publishIntent.mode === 'worktree') {
      const committedTasks = await gitRun(
        this.controlRoot,
        'show',
        `${controlReceipt.sha}:TASKS.md`,
      );
      const committedLog = await gitRun(
        this.controlRoot,
        'show',
        `${controlReceipt.sha}:LOG.md`,
      );
      if (
        !committedTasks.ok
        || !committedLog.ok
        || (committedTasks.stdout.match(
          new RegExp(`^- \\[x\\] ${candidate.task} `, 'gm'),
        ) || []).length !== 1
        || (committedLog.stdout.match(
          new RegExp(`task=${candidate.task} 完成`, 'g'),
        ) || []).length !== 1
      ) {
        fail(
          'invalid_publish_evidence',
          'control commit does not contain one exact task completion and LOG receipt',
        );
      }
    }
    const enriched = {
      ...shaped,
      codeParentSha: codeReceipt?.parentSha || null,
      controlParentSha: controlReceipt.parentSha,
      controlPaths: controlReceipt.changedPaths,
      gitVerified: true,
    };
    return {
      ...enriched,
      receiptDigest: digestOf(enriched),
    };
  }

  async #recoverMarkerPublication(operation, candidate) {
    if (
      !this.verifyPublishedGit
      || !operation?.publishIntent?.marker
      || !operation.publishIntent.authorizationDigest
    ) {
      return null;
    }
    const intent = operation.publishIntent;
    const controlCommits = await this.#markerCommits(this.controlRoot, intent.marker);
    const codeCommits = intent.mode === 'worktree'
      ? await this.#markerCommits(intent.executionRoot, intent.marker)
      : [null];
    const matches = [];
    for (const codeSha of codeCommits) {
      for (const controlSha of controlCommits) {
        const candidateEvidence = {
          runId: operation.runId,
          finalizeId: operation.finalizeId,
          candidateId: operation.candidateId,
          mode: operation.mode,
          task: operation.task || null,
          marker: intent.marker,
          authorizationDigest: intent.authorizationDigest,
          approvalDigest: candidate.approvalDigest,
          scopeDigest: candidate.scopeDigest,
          claimGeneration: intent.authorization?.claimGeneration || null,
          codeSha,
          codeBranch: intent.mode === 'worktree' ? candidate.codeBranch : null,
          codeTreeSha: intent.mode === 'worktree' ? candidate.treeSha : null,
          controlSha,
          controlCommitted: true,
          registryCompleted: true,
          acceptedAt: new Date(this.now()).toISOString(),
        };
        try {
          matches.push(await this.#verifyCompletionEvidence({
            publishIntent: intent,
            candidate,
            details: candidateEvidence,
          }));
        } catch (error) {
          if (!(error instanceof CollabFinalizeError)) throw error;
        }
      }
    }
    if (matches.length > 1) {
      fail(
        'publication_receipt_ambiguous',
        'multiple exact Git receipts match the same finalize marker',
      );
    }
    return matches[0] || null;
  }

  async #settleBinding(runId, operation) {
    if (operation.mode !== 'worktree') return null;
    return settleRootBinding({
      controlRoot: this.controlRoot,
      runId,
      task: operation.task,
      reason: `collab finalize ${operation.finalizeId} completed`,
    });
  }

  async #retryCompletedCleanup(runId, operation, receiptValue) {
    const diagnostics = receiptValue?.details?.cleanupDiagnostics;
    if (
      !Array.isArray(diagnostics)
      || diagnostics.length === 0
      || operation?.runId !== runId
      || operation.status !== 'completed'
    ) {
      return;
    }
    const intent = operation.publishIntent;
    const candidateRoot = candidateRootFor(
      this.controlRoot,
      runId,
      operation.finalizeId,
    );
    if (
      !intent
      || path.resolve(String(intent.acceptanceRoot || ''))
        !== path.resolve(candidateRoot)
      || typeof intent.executionRoot !== 'string'
      || !path.isAbsolute(intent.executionRoot)
      || intent.authorization?.executionRoot !== intent.executionRoot
    ) {
      return;
    }
    const finalizeRoot = path.dirname(candidateRoot);
    try {
      await assertNoSymlinkComponents(
        this.controlRoot,
        path.relative(this.controlRoot, finalizeRoot),
        'completed finalize cleanup root',
      );
      const candidateCleanupPending = diagnostics.some((diagnostic) => (
        diagnostic?.code === 'candidate_cleanup_failed'
        || diagnostic?.path === candidateRoot
      ));
      if (
        candidateCleanupPending
        && await registeredWorktree(intent.executionRoot, candidateRoot)
      ) {
        await gitWithFreshEmptyHooks(
          finalizeRoot,
          intent.executionRoot,
          {},
          'worktree',
          'remove',
          '--force',
          candidateRoot,
        );
      }
      const entries = await readdir(finalizeRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.name.startsWith('.candidate-hooks-') || !entry.isDirectory()) {
          continue;
        }
        await cleanupFreshHooksRoot(
          path.join(finalizeRoot, entry.name),
          { remove: this.hooksCleanup },
        );
      }
    } catch {
      // The durable completion remains authoritative; a later replay retries
      // cleanup without changing the stored receipt.
    }
  }

  async #recordCancelSettlementFailure(runId, finalizeId, error) {
    const at = new Date(this.now()).toISOString();
    return this.store.transact(runId, {}, (state) => {
      const failure = {
        code: 'binding_settlement_failed',
        message: `root binding settlement failed during finalizer cancellation: ${error?.message || String(error)}`,
        cause: {
          code: error?.code || 'binding_settlement_failed',
          message: error?.message || String(error),
        },
        at,
      };
      if (finalizeId && state.finalize?.finalizeId === finalizeId) {
        state.finalize.lastError = clone(failure);
      } else {
        state.cancelBindingError = clone(failure);
      }
      return {
        state,
        events: [{
          type: 'finalize_cancel_binding_settlement_failed',
          finalizeId: finalizeId || null,
          code: failure.cause.code,
        }],
        result: failure,
      };
    });
  }

  async prepare({
    runId,
    candidateId,
    evidenceDigest,
    finalizeId = collabFinalizeId({ runId, candidateId, evidenceDigest }),
    model = null,
    summary = null,
    requestId = null,
    allowClaimTakeover = false,
  } = {}) {
    return this.#prepare({
      runId,
      candidateId,
      evidenceDigest,
      finalizeId,
      model,
      summary,
      requestId,
      allowClaimTakeover,
    });
  }

  async finalize(options = {}) {
    const {
      runId,
      candidateId,
      evidenceDigest,
    } = options;
    if (!runId || !candidateId || !DIGEST_RE.test(String(evidenceDigest || ''))) {
      return receipt({
        status: COLLAB_STATUSES.REJECTED,
        code: 'invalid_request',
        message: 'runId, candidateId, and sha256 evidenceDigest are required',
        requestId: options.requestId || null,
      });
    }
    if (!safePathComponent(runId)) {
      return receipt({
        status: COLLAB_STATUSES.REJECTED,
        code: 'invalid_request',
        message: 'runId is not a bounded portable path component',
        requestId: options.requestId || null,
      });
    }
    const finalizeId = options.finalizeId
      || collabFinalizeId({ runId, candidateId, evidenceDigest });
    if (!safePathComponent(finalizeId) || !FINALIZE_ID_RE.test(finalizeId)) {
      return receipt({
        status: COLLAB_STATUSES.REJECTED,
        code: 'invalid_request',
        message: 'finalizeId contains unsafe path characters',
        requestId: options.requestId || null,
      });
    }
    return this.#withRunLock(runId, async () => {
      await ensureBindingLedger(this.controlRoot);
      const idempotencyKey = `finalize:${runId}:${finalizeId}`;
      const cleanupDiagnostics = [];
      const existingReceipt = await this.store.readReceipt(runId, idempotencyKey);
      if (existingReceipt) {
        await this.#retryCompletedCleanup(
          runId,
          (await this.store.recover(runId)).state.finalize,
          existingReceipt,
        );
        return existingReceipt;
      }

      const existing = await this.store.recover(runId);
      if (existing.state.finalize?.finalizeId === finalizeId
        && existing.state.finalize.status === 'published') {
        const operation = existing.state.finalize;
        const candidate = candidateOf(existing.state.run, operation.candidateId);
        let evidence;
        try {
          evidence = await this.#verifyCompletionEvidence({
            publishIntent: operation.publishIntent,
            candidate,
            details: operation.published,
          });
        } catch (error) {
          if (error instanceof CollabFinalizeError) {
            return receipt({
              status: 'paused',
              code: error.code,
              message: error.message,
              requestId: options.requestId || operation.requestId || null,
              details: {
                finalizeId,
                publishIntent: operation.publishIntent || null,
              },
            });
          }
          throw error;
        }
        const settled = await this.#settleBinding(runId, operation);
        return this.#complete(runId, finalizeId, options.requestId || operation.requestId, {
          ...evidence,
          candidateId: operation.candidateId,
          evidenceDigest: operation.evidenceDigest,
          bindingSettled: !!settled,
          finalizeId,
        });
      }
      if (
        existing.state.finalize?.finalizeId === finalizeId
        && ['accepted', 'publishing'].includes(existing.state.finalize.status)
        && this.verifyPublishedGit
      ) {
        const operation = existing.state.finalize;
        const recovered = existing.state;
        const candidate = candidateOf(recovered.run, operation.candidateId);
        const confirmation = recovered.confirmation;
        const currentScopeDigest = approvedScopeDigestFor(recovered.run);
        if (
          !candidate
          || recovered.run.currentCandidateId !== candidate.candidateId
          || candidate.candidateId !== candidateId
          || candidate.evidenceDigest !== evidenceDigest
          || candidate.scopeDigest !== currentScopeDigest
          || candidate.approvalDigest !== candidateApprovalDigestFor(runId, candidate)
          || !confirmation
          || (
            confirmation.candidateId !== candidate.candidateId
            || confirmation.evidenceDigest !== candidate.evidenceDigest
            || confirmation.scopeDigest !== candidate.scopeDigest
            || confirmation.approvalDigest !== candidate.approvalDigest
          )
        ) {
          return receipt({
            status: 'paused',
            code: 'candidate_changed',
            message: 'durable candidate or approved scope changed before receipt recovery',
            requestId: options.requestId || operation.requestId || null,
            details: { finalizeId },
          });
        }
        const recoveredEvidence = await this.#recoverMarkerPublication(
          operation,
          candidate,
        );
        if (recoveredEvidence) {
          await this.#recordPublished(runId, finalizeId, recoveredEvidence);
          const settled = await this.#settleBinding(runId, operation);
          return this.#complete(
            runId,
            finalizeId,
            options.requestId || operation.requestId,
            {
              ...recoveredEvidence,
              bindingSettled: !!settled,
              finalizeId,
            },
          );
        }
      }

      let prepared;
      try {
        prepared = await this.#prepare({
          ...options,
          runId,
          candidateId,
          evidenceDigest,
          finalizeId,
        });
      } catch (error) {
        if (error instanceof CollabFinalizeError) {
          if (error.code === 'candidate_changed') {
            await this.#invalidateCandidate(runId, {
              candidateId,
              finalizeId,
              reason: error.message,
            }).catch(() => {});
          }
          return receipt({
            status: 'paused',
            code: error.code,
            message: error.message,
            requestId: options.requestId || null,
            details: error.details || null,
          });
        }
        return receipt({
          status: COLLAB_STATUSES.EFFECT_UNKNOWN,
          code: error?.code || 'persistence_failed',
          message: error?.message || String(error),
          requestId: options.requestId || null,
          details: {
            finalizeId,
            boundaryCommitted: error?.boundaryCommitted === true,
            retryable: true,
          },
        });
      }
      if (prepared.completed) {
        return this.store.readReceipt(runId, idempotencyKey);
      }

      const initialOperation = prepared.state.finalize;
      if (initialOperation.status === 'published') {
        const evidence = await this.#verifyCompletionEvidence({
          publishIntent: initialOperation.publishIntent,
          candidate: candidateOf(prepared.state.run, initialOperation.candidateId),
          details: initialOperation.published,
        });
        const settled = await this.#settleBinding(runId, initialOperation);
        return this.#complete(
          runId,
          finalizeId,
          options.requestId || initialOperation.requestId,
          {
            ...evidence,
            bindingSettled: !!settled,
            finalizeId,
          },
        );
      }
      if (initialOperation.status === 'completed') {
        const completedReceipt = initialOperation.receipt
          || this.store.readReceipt(runId, idempotencyKey);
        await this.#retryCompletedCleanup(
          runId,
          initialOperation,
          completedReceipt,
        );
        return completedReceipt;
      }

      const model = options.model || initialOperation.model;
      const summary = options.summary || initialOperation.summary;
      if (!summary) {
        return receipt({
          status: COLLAB_STATUSES.REJECTED,
          code: 'invalid_request',
          message: 'summary is required for finalization',
          requestId: options.requestId || null,
        });
      }

      let candidateRoot = null;
      let candidateCleaned = false;
      const cleanupCandidate = async () => {
        if (candidateCleaned) return;
        candidateCleaned = true;
        if (!candidateRoot) return;
        try {
          await candidateRoot.cleanup();
        } catch (error) {
          if (cleanupDiagnostics.length < HOOKS_CLEANUP_DIAGNOSTIC_LIMIT) {
            cleanupDiagnostics.push({
              code: error?.code || 'candidate_cleanup_failed',
              command: 'worktree remove',
              path: candidateRoot?.path || null,
              errorCode: error?.code || null,
              message: String(
                error?.message || error || 'candidate cleanup failed',
              ).slice(0, 500),
            });
          }
        }
      };
      try {
        const checked = await this.#assertCandidate({
          runId,
          candidateId,
          evidenceDigest,
          publication: { model },
          allowClaimTakeover: options.allowClaimTakeover === true,
          requireCleanHead: initialOperation.status === 'paused' || !initialOperation.attempts,
        });
        const acceptanceSourceRoot = checked.binding?.executionRoot || this.controlRoot;
        const acceptanceSourceHead = checked.run.mode === 'worktree'
          ? checked.candidate.expectedHead
          : await gitOrFail(acceptanceSourceRoot, 'rev-parse', 'HEAD');
        const acceptanceSourceTree = checked.run.mode === 'worktree'
          ? checked.candidate.treeSha
          : await captureWorkingTree(acceptanceSourceRoot, acceptanceSourceHead);
        const expectedCandidateRoot = candidateRootFor(this.controlRoot, runId, finalizeId);
        const authorization = {
          version: FINALIZE_VERSION,
          runId,
          finalizeId,
          candidateId,
          evidenceDigest,
          mode: checked.run.mode,
          task: checked.run.task || null,
          expectedHead: checked.candidate.expectedHead || null,
          treeSha: checked.candidate.treeSha || null,
          codeBranch: checked.candidate.codeBranch || null,
          claimGeneration: checked.binding?.claimGeneration || null,
          approvalDigest: checked.candidate.approvalDigest,
          scopeDigest: checked.candidate.scopeDigest,
          controlRoot: this.controlRoot,
          executionRoot: checked.binding?.executionRoot || this.controlRoot,
          acceptanceRoot: expectedCandidateRoot,
          acceptanceSourceRoot,
          acceptanceSourceHead,
          acceptanceSourceTree,
        };
        const authorizationDigest = digestOf(authorization);
        const marker = publicationMarkerFor({
          runId,
          finalizeId,
          candidateId,
          approvalDigest: checked.candidate.approvalDigest,
          scopeDigest: checked.candidate.scopeDigest,
        });
        const publishIntent = {
          mode: checked.run.mode,
          task: checked.run.task || null,
          candidateId,
          expectedHead: checked.candidate.expectedHead,
          treeSha: checked.candidate.treeSha,
          acceptanceRoot: expectedCandidateRoot,
          acceptanceSourceRoot,
          acceptanceSourceHead,
          acceptanceSourceTree,
          controlRoot: this.controlRoot,
          executionRoot: checked.binding?.executionRoot || this.controlRoot,
          authorization,
          authorizationDigest,
          marker,
        };
        await this.#markPublishing(runId, finalizeId, publishIntent);
        const preflight = async () => {
          await this.#assertCandidate({
            runId,
            candidateId,
            evidenceDigest,
            publication: { model },
            allowClaimTakeover: options.allowClaimTakeover === true,
            requireCleanHead: initialOperation.status === 'paused' || !initialOperation.attempts,
          });
        };
        const createAcceptance = async () => {
          await preflight();
          if (!candidateRoot) {
            candidateRoot = await this.#createCandidateRoot({
              runId,
              finalizeId,
              binding: { executionRoot: acceptanceSourceRoot },
              candidate: {
                candidateId,
                expectedHead: acceptanceSourceHead,
                treeSha: acceptanceSourceTree,
              },
              cleanupDiagnostics,
            });
          }
          return this.#createCandidateAcceptanceEnvironment({
            sourceRoot: candidateRoot.path,
            expectedHead: candidateRoot.commit,
            expectedTree: acceptanceSourceTree,
            executionRoot: acceptanceSourceRoot,
          });
        };
        let acceptanceReached = false;
        const collabFinalize = {
          version: 1,
          runId,
          finalizeId,
          candidateId,
          mode: checked.run.mode,
          task: checked.run.mode === 'worktree' ? checked.run.task : null,
          treeSha: checked.run.mode === 'worktree' ? checked.candidate.treeSha : null,
          expectedHead: checked.run.mode === 'worktree' ? checked.candidate.expectedHead : null,
          acceptanceRoot: expectedCandidateRoot,
          sourceRoot: acceptanceSourceRoot,
          sourceHead: acceptanceSourceHead,
          sourceTree: acceptanceSourceTree,
          resultOnly: checked.run.mode === 'result',
          marker,
          authorizationDigest,
          scopeDigest: checked.candidate.scopeDigest,
          approvalDigest: checked.candidate.approvalDigest,
          claimGeneration: checked.binding?.claimGeneration || null,
          createAcceptance,
          verifyAuthorization: async () => this.#verifyPublishAuthorization({
            runId,
            candidateId,
            evidenceDigest,
            finalizeId,
            authorizationDigest,
            marker,
            model,
            allowClaimTakeover: options.allowClaimTakeover === true,
          }),
          preflight,
          precommitCheck: preflight,
          onAcceptance: async (acceptance) => {
            await this.#recordAcceptance(runId, finalizeId, acceptance);
            acceptanceReached = true;
          },
          onPublishEvidence: async (evidence) => {
            const verified = await this.#verifyCompletionEvidence({
              publishIntent,
              candidate: checked.candidate,
              details: withCleanupDiagnostics(evidence, cleanupDiagnostics),
            });
            await this.#recordPublished(runId, finalizeId, verified);
          },
        };
        const args = checked.run.mode === 'worktree'
          ? {
              root: checked.binding.executionRoot,
              model,
              summary,
              done_task: checked.run.task,
              ...(Array.isArray(options.negative_results)
                ? { negative_results: options.negative_results }
                : {}),
              ...(options.next ? { next: options.next } : {}),
              ...(options.blocked ? { blocked: options.blocked } : {}),
            }
          : {
              root: this.controlRoot,
              model,
              summary,
              maintenance: true,
              ...(Array.isArray(options.negative_results)
                ? { negative_results: options.negative_results }
                : {}),
            };

        let published;
        let sessionStarted = false;
        let sessionThrew = false;
        try {
          if (!candidateRoot) {
            candidateRoot = await this.#createCandidateRoot({
              runId,
              finalizeId,
              binding: { executionRoot: acceptanceSourceRoot },
              candidate: {
                candidateId,
                expectedHead: acceptanceSourceHead,
                treeSha: acceptanceSourceTree,
              },
              cleanupDiagnostics,
            });
          }
          sessionStarted = true;
          published = await this.sessionEnd(args, {
            finalize: collabFinalize,
          });
        } catch (error) {
          sessionThrew = sessionStarted;
          published = {
            details: sessionStarted ? null : {
              collabFinalizeErrorCode: error instanceof CollabFinalizeError
                ? error.code : 'candidate_environment_failed',
            },
            content: [{ type: 'text', text: error?.message || String(error) }],
            isError: true,
          };
        }
        // Remove the candidate worktree before constructing either the final
        // evidence or an error receipt so hooks-cleanup diagnostics from the
        // worktree-remove phase remain observable.
        await cleanupCandidate();
        if (published?.isError) {
          // A rejection before acceptance is reversible only for a fresh attempt.
          // A prior uncertain publication must still be reconciled against Git.
          const beforeAcceptance = !sessionThrew && !acceptanceReached
            && ['prepared', 'paused'].includes(initialOperation.status);
          const reported = published.details?.collabFinalizeErrorCode;
          const failureCode = beforeAcceptance
            ? (typeof reported === 'string' && /^[a-z0-9_]+$/.test(reported)
              ? reported : 'candidate_acceptance_failed')
            : 'publish_failed';
          const prePublishFailure = await this.store.transact(runId, {}, (state) => {
            const current = state.finalize;
            if (
              current?.finalizeId !== finalizeId || current.status !== 'publishing'
              || current.attempts !== (initialOperation.attempts || 0) + 1
              || current.publishIntent?.authorizationDigest !== authorizationDigest
            ) return { state, events: [], result: false };
            const paused = beforeAcceptance && !current.acceptance && !current.published;
            if (paused) current.status = 'paused';
            current.lastError = {
              code: failureCode,
              message: sessionFailureMessage(published).slice(0, 4_000),
              at: new Date(this.now()).toISOString(),
            };
            return {
              state,
              events: [{ type: 'finalize_publish_failed', finalizeId, code: failureCode }],
              result: paused,
            };
          }).catch(() => false);
          return receipt({
            status: prePublishFailure
              ? 'paused'
              : COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: prePublishFailure ? failureCode : 'publish_failed',
            message: sessionFailureMessage(published),
            requestId: options.requestId || initialOperation.requestId,
            details: withCleanupDiagnostics({
              finalizeId,
              retryable: true,
              boundaryCommitted: false,
            }, cleanupDiagnostics),
          });
        }

        const evidence = await this.#verifyCompletionEvidence({
          publishIntent,
          candidate: checked.candidate,
          details: withCleanupDiagnostics(
            published?.details?.collabFinalize,
            cleanupDiagnostics,
          ),
        });
        await this.#recordPublished(runId, finalizeId, evidence);
        const settled = await this.#settleBinding(runId, initialOperation);
        return this.#complete(
          runId,
          finalizeId,
          options.requestId || initialOperation.requestId,
          {
            ...evidence,
            candidateId,
            evidenceDigest,
            bindingSettled: !!settled,
            finalizeId,
          },
        );
      } catch (error) {
        await cleanupCandidate();
        if (error instanceof CollabFinalizeError) {
          if (error.code === 'candidate_changed') {
            await this.#invalidateCandidate(runId, {
              candidateId,
              finalizeId,
              reason: error.message,
            }).catch(() => {});
          }
          return receipt({
            status: 'paused',
            code: error.code,
            message: error.message,
            requestId: options.requestId || null,
            details: withCleanupDiagnostics(
              error.details || null,
              cleanupDiagnostics,
            ),
          });
        }
        if (error?.code) {
          return receipt({
            status: COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: error.code,
            message: error.message || String(error),
            requestId: options.requestId || null,
            details: withCleanupDiagnostics({
              finalizeId,
              boundaryCommitted: error.boundaryCommitted === true,
              retryable: true,
            }, cleanupDiagnostics),
          });
        }
        throw error;
      } finally {
        await cleanupCandidate();
      }
    });
  }

  async cancel(runId, {
    requestId = null,
    reason = 'cancelled by operator',
    settleBinding = true,
  } = {}) {
    const recovered = await this.store.recover(runId);
    const operation = recovered.state.finalize;
    if (!operation) {
      const updated = await this.store.transact(runId, {}, (state) => {
        state.cancelled = true;
        state.cancelling = false;
        state.run.status = 'cancelled';
        return {
          state,
          events: [{ type: 'cancel_before_finalize', reason }],
        };
      });
      let settled = null;
      if (settleBinding && updated.run.mode === 'worktree') {
        try {
          settled = await settleRootBinding({
            controlRoot: this.controlRoot,
            runId,
            task: updated.run.task,
            reason,
            allowMissing: true,
          });
        } catch (error) {
          let failure;
          try {
            failure = await this.#recordCancelSettlementFailure(runId, null, error);
          } catch (recordError) {
            failure = {
              code: 'binding_settlement_failed',
              message: `root binding settlement failed during finalizer cancellation: ${error?.message || String(error)}`,
              cause: {
                code: error?.code || 'binding_settlement_failed',
                message: error?.message || String(error),
              },
              diagnosticPersistenceError: {
                code: recordError?.code || 'cancel_settlement_diagnostic_failed',
                message: recordError?.message || String(recordError),
              },
            };
          }
          return receipt({
            status: COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: failure.code,
            message: failure.message,
            requestId,
            details: {
              runId,
              cancelled: true,
              status: 'cancelled',
              binding: {
                code: failure.cause.code,
                message: failure.cause.message,
                retryable: true,
                diagnosticPersistenceError: failure.diagnosticPersistenceError || null,
              },
            },
          });
        }
      }
      return receipt({
        status: COLLAB_STATUSES.COMPLETED,
        requestId,
        details: {
          runId,
          cancelled: true,
          status: updated.run.status,
          binding: settled
            ? {
                status: settled.status,
                bindingId: settled.bindingId,
              }
            : null,
        },
      });
    }
    if (operation.status === 'completed' || operation.status === 'published') {
      return receipt({
        status: COLLAB_STATUSES.EFFECT_UNKNOWN,
        code: 'publish_already_completed',
        message: 'publication already completed and cannot be cancelled',
        requestId,
        details: {
          runId,
          finalizeId: operation.finalizeId,
          status: operation.status,
          published: clone(operation.published || null),
          continueCondition: 'verify the published commits and finish recovery',
        },
      });
    }
    if (operation.status === 'publishing') {
      return receipt({
        status: COLLAB_STATUSES.EFFECT_UNKNOWN,
        code: 'publish_in_progress',
        message: 'publication side effects are in progress',
        requestId,
        details: {
          runId,
          finalizeId: operation.finalizeId,
          status: operation.status,
          publishIntent: clone(operation.publishIntent || null),
          continueCondition: 'wait for the existing publish to settle, then inspect Git evidence',
        },
      });
    }
    const cancelledAt = new Date(this.now()).toISOString();
    try {
      await this.store.transact(runId, {}, (state) => {
        if (!state.finalize || state.finalize.finalizeId !== operation.finalizeId) {
          fail('finalize_conflict', 'finalize changed while cancellation was waiting');
        }
        if (['publishing', 'published', 'completed'].includes(state.finalize.status)) {
          fail('publish_in_progress', 'publication started before cancellation was committed', {
            retryable: true,
          });
        }
        state.finalize.status = 'cancelled';
        state.finalize.cancelRequestedAt = cancelledAt;
        state.finalize.cancelReason = reason;
        state.cancelled = true;
        state.cancelling = false;
        state.run.status = 'cancelled';
        return {
          state,
          events: [{ type: 'finalize_cancelled', finalizeId: operation.finalizeId }],
        };
      });
    } catch (error) {
      if (error instanceof CollabFinalizeError && error.code === 'publish_in_progress') {
        return receipt({
          status: COLLAB_STATUSES.EFFECT_UNKNOWN,
          code: 'publish_in_progress',
          message: error.message,
          requestId,
          details: {
            runId,
            finalizeId: operation.finalizeId,
            status: 'publishing',
            continueCondition: 'wait for publication to settle, then inspect Git evidence',
          },
        });
      }
      throw error;
    }
    let settled = null;
    if (settleBinding) {
      try {
        settled = await this.#settleBinding(runId, operation);
      } catch (error) {
        let failure;
        try {
          failure = await this.#recordCancelSettlementFailure(
            runId,
            operation.finalizeId,
            error,
          );
        } catch (recordError) {
          failure = {
            code: 'binding_settlement_failed',
            message: `root binding settlement failed during finalizer cancellation: ${error?.message || String(error)}`,
            cause: {
              code: error?.code || 'binding_settlement_failed',
              message: error?.message || String(error),
            },
            diagnosticPersistenceError: {
              code: recordError?.code || 'cancel_settlement_diagnostic_failed',
              message: recordError?.message || String(recordError),
            },
          };
        }
        return receipt({
          status: COLLAB_STATUSES.EFFECT_UNKNOWN,
          code: failure.code,
          message: failure.message,
          requestId,
          details: {
            runId,
            finalizeId: operation.finalizeId,
            cancelled: true,
            status: 'cancelled',
            binding: {
              code: failure.cause.code,
              message: failure.cause.message,
              retryable: true,
              diagnosticPersistenceError: failure.diagnosticPersistenceError || null,
            },
          },
        });
      }
    }
    return receipt({
      status: COLLAB_STATUSES.COMPLETED,
      requestId,
      details: {
        runId,
        finalizeId: operation.finalizeId,
        cancelled: true,
        status: 'cancelled',
        binding: settled
          ? {
              status: settled.status,
              bindingId: settled.bindingId,
            }
          : null,
      },
    });
  }
}

const clampFinalizeState = (value) => clone(value);
