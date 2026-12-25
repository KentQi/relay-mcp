#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  watch,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import {
  mkdir,
  open as openPromise,
  readFile,
  realpath,
  rm,
  rmdir as rmdirPromise,
  unlink as unlinkPromise,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { dispatch } from '../src/contract.mjs';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import { startCoordinator } from '../src/engines/collab/coordinator.mjs';
import {
  createCollabTurnCaptureAuthority,
  createCollabWorktreeManager,
} from '../src/engines/collab/worktrees.mjs';
import {
  CollabStore,
  ensureBindingLedger,
  publishRootBinding,
  collabSessionEnd,
  verifyCollabPublishAuthorization,
} from '../src/engines/collab/store.mjs';
import {
  CollabFinalizer,
  collabFinalizeId,
} from '../src/engines/collab/finalize.mjs';
import {
  __runAcceptanceForTest,
  relayClaim,
  relaySessionEnd,
} from '../src/engines/session.mjs';
import {
  deriveFacts,
  formatFactLine,
  parseFactLine,
  recomputeCommitStats,
} from '../src/engines/facts.mjs';
import { deriveManagedWorktreeBinding } from '../src/engines/worktree.mjs';
import {
  acquireFileLock,
  acquireRepoLock,
  releaseFileLock,
  REPO_LOCK_REL,
} from '../src/util.mjs';
import { loadSyntheticFencedWorktrees } from './fixtures/collab/collab-boundary-loader.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import { FixtureSchedulerRuntime } from './fixtures/collab/fixture-scheduler-runtime.mjs';
import {
  createCollabExecutionFence as createSyntheticExecutionFence,
} from './fixtures/collab/synthetic-execution-fence.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const temporaryRoots = new Set();
const FIXTURE_GIT_NAME = 'Relay Test';
const FIXTURE_GIT_EMAIL = 'relay-test@example.invalid';
const requiresSandbox = {
  skip: existsSync('/usr/bin/sandbox-exec') ? false : 'requires macOS sandbox-exec',
};
// Explicit Linux acceptance must fail (not skip) if bubblewrap cannot isolate.
const requiresCandidateSandbox = process.platform === 'linux'
  && process.env.RELAY_REQUIRE_LINUX_CANDIDATE === '1'
  ? { skip: false }
  : requiresSandbox;
const {
  createCollabWorktreeManager: createSyntheticFencedCollabWorktreeManager,
} = await loadSyntheticFencedWorktrees();

const tempRoot = (tag) => {
  const root = mkdtempSync(path.join(os.tmpdir(), `relay-collab-finalize-${tag}-`));
  temporaryRoots.add(root);
  return root;
};

const removeTemporaryRoot = async (
  root,
  {
    remove = rm,
    maxAttempts = 20,
    retryDelayMs = 50,
  } = {},
) => {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await remove(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code !== 'ENOTEMPTY' || attempt === maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
};

const assertTemporaryRootCleanupContract = async () => {
  let enotemptyAttempts = 0;
  await removeTemporaryRoot('/fixture/root', {
    remove: async () => {
      enotemptyAttempts += 1;
      if (enotemptyAttempts < 3) {
        const error = new Error('directory not empty');
        error.code = 'ENOTEMPTY';
        throw error;
      }
    },
  });
  assert.equal(enotemptyAttempts, 3);

  let accessAttempts = 0;
  const accessError = new Error('permission denied');
  accessError.code = 'EACCES';
  await assert.rejects(
    removeTemporaryRoot('/fixture/root', {
      remove: async () => {
        accessAttempts += 1;
        throw accessError;
      },
    }),
    (error) => error === accessError,
  );
  assert.equal(accessAttempts, 1);
};

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: FIXTURE_GIT_NAME,
    GIT_AUTHOR_EMAIL: FIXTURE_GIT_EMAIL,
    GIT_COMMITTER_NAME: FIXTURE_GIT_NAME,
    GIT_COMMITTER_EMAIL: FIXTURE_GIT_EMAIL,
  },
}).trim();

const literalGit = (cwd, ...args) => execFileSync('git', [
  '-C',
  cwd,
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
  ...args,
], {
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: FIXTURE_GIT_NAME,
    GIT_AUTHOR_EMAIL: FIXTURE_GIT_EMAIL,
    GIT_COMMITTER_NAME: FIXTURE_GIT_NAME,
    GIT_COMMITTER_EMAIL: FIXTURE_GIT_EMAIL,
    GIT_NO_REPLACE_OBJECTS: '1',
  },
}).trim();

const resultText = (result) => result?.content?.[0]?.text || '';

const waitFor = async (probe, {
  timeoutMs = 5_000,
  intervalMs = 20,
} = {}) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition was not met within ${timeoutMs}ms: ${JSON.stringify(last)}`);
};

const sha256 = (value) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

const assertFileArtifactCapabilityFailure = (result) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.status, 'capability_unavailable', JSON.stringify(result));
  assert.equal(result.code, 'artifact_read_capability_unavailable', JSON.stringify(result));
  assert.equal(result.details?.capability, 'linux_proc_fd_dirfd_open', JSON.stringify(result));
};

const createAnchoredResultReleaseCapability = ({
  onBeforeOpenRoot = null,
  onBeforeOpenDirectory = null,
  onBeforeOpenFile = null,
  onBeforeUnlinkFile = null,
  onBeforeRemoveDirectory = null,
  onDescriptorPath = null,
  onAfterFileStat = null,
} = {}) => {
  const logicalPaths = new WeakMap();
  const physicalPaths = new WeakMap();
  const stats = {
    unlinkedFiles: 0,
    removedDirectories: 0,
    openedHandles: 0,
    closedHandles: 0,
    activeHandles: 0,
    readFileCalls: 0,
    readCalls: 0,
    maxReadRequest: 0,
  };
  const operationAuthority = (parentHandle, child) => {
    const logicalParent = logicalPaths.get(parentHandle);
    if (!logicalParent) {
      throw new Error('test release capability received an unknown parent handle');
    }
    return {
      parentHandle,
      logicalParent,
      child,
      get logicalPath() {
        return path.join(logicalParent, child);
      },
      get physicalParent() {
        return physicalPaths.get(parentHandle) || logicalParent;
      },
      redirectPhysicalParent(next) {
        physicalPaths.set(parentHandle, path.resolve(next));
      },
    };
  };
  const rememberHandle = async (
    underlying,
    logicalPath,
    physicalPath,
    { file = false } = {},
  ) => {
    stats.openedHandles += 1;
    stats.activeHandles += 1;
    let closed = false;
    const handle = {
      get fd() {
        return underlying.fd;
      },
      async stat(...args) {
        const info = await underlying.stat(...args);
        if (file && onAfterFileStat) {
          await onAfterFileStat({
            handle,
            info,
            logicalPath,
            physicalPath,
          });
        }
        return info;
      },
      async read(buffer, offset, length, position) {
        stats.readCalls += 1;
        stats.maxReadRequest = Math.max(stats.maxReadRequest, length);
        return underlying.read(buffer, offset, length, position);
      },
      async readFile(...args) {
        stats.readFileCalls += 1;
        return underlying.readFile(...args);
      },
      async close() {
        if (closed) {
          const error = new Error('fixture handle is already closed');
          error.code = 'EBADF';
          throw error;
        }
        closed = true;
        const result = await underlying.close();
        stats.closedHandles += 1;
        stats.activeHandles -= 1;
        return result;
      },
    };
    logicalPaths.set(handle, logicalPath);
    physicalPaths.set(handle, physicalPath);
    return handle;
  };
  const openRemembered = async (parentHandle, child, flags) => {
    const authority = operationAuthority(parentHandle, child);
    const file = flags !== undefined
      && Number.isInteger(constants.O_DIRECTORY)
      && (flags & constants.O_DIRECTORY) === 0;
    if (file && onBeforeOpenFile) await onBeforeOpenFile(authority);
    if (!file && onBeforeOpenDirectory) await onBeforeOpenDirectory(authority);
    const handle = await openPromise(
      path.join(authority.physicalParent, child),
      flags,
    );
    return rememberHandle(
      handle,
      authority.logicalPath,
      path.join(authority.physicalParent, child),
      { file },
    );
  };
  return {
    capability: 'linux_proc_fd_dirfd_release',
    platform: 'linux',
    supported: true,
    unavailableReason: null,
    fixtureOnly: true,
    stats,
    async ensureAvailable() {
      return { ok: true, status: 'available' };
    },
    async openRoot(target, flags) {
      const actual = path.resolve(target);
      if (onBeforeOpenRoot) {
        await onBeforeOpenRoot({
          target: actual,
          flags,
        });
      }
      const handle = await openPromise(actual, flags);
      return rememberHandle(handle, actual, actual);
    },
    openDirectoryAt(parentHandle, child, flags) {
      return openRemembered(parentHandle, child, flags);
    },
    openFileAt(parentHandle, child, flags) {
      return openRemembered(parentHandle, child, flags);
    },
    async descriptorPath(handle) {
      const logicalPath = logicalPaths.get(handle);
      if (!logicalPath) {
        throw new Error('test release capability received an unknown descriptor');
      }
      if (onDescriptorPath) {
        return onDescriptorPath({
          handle,
          logicalPath,
          physicalPath: physicalPaths.get(handle) || logicalPath,
        });
      }
      return logicalPath;
    },
    async unlinkFileAt(parentHandle, child) {
      const authority = operationAuthority(parentHandle, child);
      if (onBeforeUnlinkFile) await onBeforeUnlinkFile(authority);
      await unlinkPromise(path.join(authority.physicalParent, child));
      stats.unlinkedFiles += 1;
    },
    async removeDirectoryAt(parentHandle, child) {
      const authority = operationAuthority(parentHandle, child);
      if (onBeforeRemoveDirectory) await onBeforeRemoveDirectory(authority);
      await rmdirPromise(path.join(authority.physicalParent, child));
      stats.removedDirectories += 1;
    },
  };
};

const createUnsupportedResultReleaseCapability = () => ({
  capability: 'linux_proc_fd_dirfd_release',
  platform: 'linux',
  supported: false,
  unavailableReason: 'fixture_identity_unlink_unavailable',
  fixtureOnly: true,
  async ensureAvailable() {
    return {
      ok: false,
      status: 'capability_unavailable',
      code: 'artifact_read_capability_unavailable',
      message: 'fixture release capability is unavailable',
      details: { reason: 'fixture_identity_unlink_unavailable' },
    };
  },
  async openRoot() {
    throw new Error('unsupported fixture capability must not open a root');
  },
  async openDirectoryAt() {
    throw new Error('unsupported fixture capability must not open a directory');
  },
  async openFileAt() {
    throw new Error('unsupported fixture capability must not open a file');
  },
  async descriptorPath() {
    throw new Error('unsupported fixture capability must not resolve a descriptor');
  },
  async unlinkFileAt() {
    throw new Error('unsupported fixture capability must not unlink');
  },
  async removeDirectoryAt() {
    throw new Error('unsupported fixture capability must not remove a directory');
  },
});

const createManualResultArtifactFixture = async ({
  tag,
  nodeId,
  original = Buffer.from('manual result bytes\n'),
  relative = 'artifacts/result.txt',
  durableBytesPresent = true,
  topLevelBytesPresent = true,
  declaredSize = original.length,
  resultReleaseCapability,
} = {}) => {
  const root = await initRepository(tag);
  const runId = `run-${tag}`;
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const managerOptions = { controlRoot: root };
  if (resultReleaseCapability !== undefined) {
    managerOptions.resultReleaseCapability = resultReleaseCapability;
  }
  const live = await createSyntheticFencedCollabWorktreeManager(managerOptions);
  assert.equal(live.ok, true, live.message);
  const created = await live.manager.createResultWorkspace({
    runId,
    nodeId,
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(created.ok, true, JSON.stringify(created));

  const resultPath = path.join(created.workspace.path, ...relative.split('/'));
  mkdirSync(path.dirname(resultPath), { recursive: true });
  writeFileSync(resultPath, original);
  if (declaredSize > original.length) truncateSync(resultPath, declaredSize);

  const runRoot = path.join(root, '.relay', 'collab', runId);
  const durablePath = `.relay/collab/${runId}/artifact-bytes/artifact-release-result.blob`;
  const durableAbsolute = path.join(root, ...durablePath.split('/'));
  if (durableBytesPresent) {
    mkdirSync(path.dirname(durableAbsolute), { recursive: true });
    writeFileSync(durableAbsolute, original);
    if (declaredSize > original.length) truncateSync(durableAbsolute, declaredSize);
  }

  const digest = sha256(original);
  const artifact = {
    runId,
    nodeId,
    turnId: 'turn-release-result',
    artifactId: 'artifact-release-result',
    ref: { kind: 'file', path: relative },
    sha256: digest,
    ...(topLevelBytesPresent ? { bytes: declaredSize } : {}),
    ...(durableBytesPresent
      ? {
          durableBytes: {
            version: 1,
            path: durablePath,
            bytes: declaredSize,
            sha256: digest,
          },
        }
      : {}),
  };
  writeFileSync(
    path.join(runRoot, 'artifacts.json'),
    `${JSON.stringify({ version: 1, runId, artifacts: [artifact] }, null, 2)}\n`,
    'utf8',
  );
  return {
    root,
    runId,
    nodeId,
    live,
    created,
    runRoot,
    relative,
    resultPath,
    durablePath,
    durableAbsolute,
    artifact,
    digest,
  };
};

const createBareResultWorkspaceFixture = async ({
  tag,
  nodeId,
  resultReleaseCapability,
  terminationEvidence = null,
} = {}) => {
  const root = await initRepository(tag);
  const runId = `run-${tag}`;
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const managerOptions = { controlRoot: root };
  if (resultReleaseCapability !== undefined) {
    managerOptions.resultReleaseCapability = resultReleaseCapability;
  }
  const live = await createSyntheticFencedCollabWorktreeManager(managerOptions);
  assert.equal(live.ok, true, live.message);
  const created = await live.manager.createResultWorkspace({
    runId,
    nodeId,
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const evidencePath = path.join(
    created.workspace.path,
    '.tmp',
    'termination-evidence.json',
  );
  if (terminationEvidence !== null) {
    writeFileSync(evidencePath, terminationEvidence);
  }
  return {
    root,
    runId,
    nodeId,
    baseSha,
    live,
    created,
    evidencePath,
    runRoot: path.join(root, '.relay', 'collab', runId),
  };
};

const addTask = (root, task, title, acceptance) => {
  const tasksPath = path.join(root, 'TASKS.md');
  const text = readFileSync(tasksPath, 'utf8');
  assert.match(text, /^## 待办$/m);
  writeFileSync(
    tasksPath,
    text.replace(
      '## 待办\n',
      `## 待办\n- [ ] ${task} ${title}\n  验收: ${acceptance}\n`,
    ),
    'utf8',
  );
};

const initRepository = async (tag, {
  objectFormat = null,
} = {}) => {
  const root = tempRoot(tag);
  execFileSync('git', [
    'init',
    '-q',
    '-b',
    'main',
    ...(objectFormat ? [`--object-format=${objectFormat}`] : []),
    root,
  ], { encoding: 'utf8' });
  const initialized = await dispatch('relay_init', {
    root,
    name: `finalize ${tag}`,
    preset: 'minimal',
  });
  assert.equal(initialized.isError, false, resultText(initialized));
  git(root, 'config', 'user.name', FIXTURE_GIT_NAME);
  git(root, 'config', 'user.email', FIXTURE_GIT_EMAIL);
  return root;
};

const claimManaged = async (root, task, model, extra = {}) => {
  const claimed = await dispatch('relay_claim', {
    root,
    task,
    model,
    worktree: true,
    ...extra,
  });
  assert.equal(claimed.isError, false, resultText(claimed));
  const registry = JSON.parse(
    readFileSync(path.join(root, '.relay', 'worktrees.json'), 'utf8'),
  );
  const record = registry.worktrees.find((entry) => entry.task === task);
  assert.ok(record, `missing managed record for ${task}`);
  return {
    executionRoot: path.resolve(root, record.path),
    record,
  };
};

const constraintsFor = (participants = []) => ({
  version: 1,
  participants,
  allowedModes: ['worktree', 'result'],
  returnTo: 'managed',
  acceptance: 'fixture acceptance',
});

const fixtureParticipant = (participantId = 'worker') => ({
  participantId,
  adapterId: 'synthetic',
  role: 'worker',
  name: participantId,
  writeScope: [],
});

const initializeRun = async ({
  store,
  controlRoot,
  runId,
  mode,
  task = null,
  initiatorId = 'initiator-1',
  planRevision = 1,
  participants = [],
  nodes = [],
}) => {
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot,
      mode,
      task,
      initiatorId,
      participantId: initiatorId,
      planRevision,
      currentCandidateId: null,
      constraints: constraintsFor(participants),
      participants,
      nodes,
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'active',
      blocked: null,
      claimGeneration: null,
    },
    acceptedCommands: {},
    sequence: 0,
    cancelled: false,
  });
};

const confirmCandidate = async ({
  store,
  controlRoot,
  runId,
  candidateId,
  evidenceDigest,
  requestId = `${runId}-confirm`,
}) => {
  const scheduler = new CollabScheduler({ store, adapters: {} });
  return scheduler.confirm({
    root: controlRoot,
    action: 'confirm',
    runId,
    candidateId,
    evidenceDigest,
    decision: 'accept',
    requestId,
  });
};

const freezeAndConfirm = async ({
  finalizer,
  store,
  controlRoot,
  runId,
  candidateId = 'candidate-1',
  evidenceDigest = sha256('evidence'),
  finalizeRequest,
  resultRefs = [],
}) => {
  const frozen = await finalizer.freezeCandidate({
    runId,
    candidateId,
    evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('acceptance'),
    resultRefs,
    finalizeRequest,
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const confirmation = await confirmCandidate({
    store,
    controlRoot,
    runId,
    candidateId,
    evidenceDigest,
  });
  assert.equal(confirmation.status, 'completed', JSON.stringify(confirmation));
  return frozen;
};

const pendingFinalizePaths = ({
  controlRoot,
  runId,
  candidateId = 'candidate-1',
  evidenceDigest = sha256('evidence'),
}) => {
  const finalizeId = collabFinalizeId({
    runId,
    candidateId,
    evidenceDigest,
  });
  const runRoot = path.join(controlRoot, '.relay', 'collab', runId);
  const finalizeRoot = path.join(runRoot, 'finalize', finalizeId);
  return {
    finalizeId,
    runRoot,
    finalizeRoot,
    legacyHooksRoot: path.join(finalizeRoot, 'empty-hooks'),
    candidateRoot: path.join(finalizeRoot, 'candidate'),
  };
};

const setupManagedRun = async (tag, {
  task = 'T901',
  model = 'model-a',
  acceptance = 'fixture acceptance',
  files = {},
  claimOptions = {},
} = {}) => {
  const root = await initRepository(tag);
  addTask(root, task, 'P6 managed finalize', acceptance);
  const claimed = await claimManaged(root, task, model, claimOptions);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(claimed.executionRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  const controlRoot = await realpath(root);
  const runId = `run-${tag}`;
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await publishRootBinding({
    controlRoot,
    runId,
    mode: 'worktree',
    task,
    initiatorId: 'initiator-1',
    deriveBinding: ({ controlRoot: control, task: ownedTask }) =>
      deriveManagedWorktreeBinding(control, ownedTask),
  });
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'worktree',
    task,
  });
  return {
    root,
    controlRoot,
    runId,
    task,
    model,
    store,
    executionRoot: claimed.executionRoot,
  };
};

const acceptanceObservationSource = (
  kind,
  observationPath,
  {
    checkFreshInput = false,
    spawnChild = false,
    writeFreshInput = false,
  } = {},
) => {
  const childKind = kind === 'formatter' ? 'formatter-child' : `${kind}-child`;
  return [
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    `const observationPath = ${JSON.stringify(observationPath)};`,
    `const kind = process.env.RELAY_T088_ACCEPTANCE_CHILD === '1' ? ${JSON.stringify(childKind)} : ${JSON.stringify(kind)};`,
    "const freshInputPath = path.join(process.cwd(), 'candidate-local.txt');",
    `const freshInput = ${checkFreshInput ? '!existsSync(freshInputPath)' : 'null'};`,
    'appendFileSync(observationPath, `${JSON.stringify({',
    '  kind,',
    '  cwd: process.cwd(),',
    '  tmpdir: process.env.TMPDIR || null,',
    '  home: process.env.HOME || null,',
    "  leakedCredential: Object.hasOwn(process.env, 'RELAY_T088_FAKE_CREDENTIAL'),",
    "  hasNodeModules: existsSync(path.join(process.cwd(), 'node_modules')),",
    '  freshInput,',
    '})}\\n`,',
    "'utf8');",
    ...(writeFreshInput ? [
      "writeFileSync(freshInputPath, 'this file must not cross command boundaries\\n', 'utf8');",
    ] : []),
    ...(spawnChild ? [
      "if (process.env.RELAY_T088_ACCEPTANCE_CHILD !== '1') {",
      "  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {",
      "    env: { ...process.env, RELAY_T088_ACCEPTANCE_CHILD: '1' },",
      "    stdio: 'inherit',",
      "  });",
      '  if (child.error) throw child.error;',
      '  if (child.status !== 0) process.exit(child.status ?? 1);',
      '}',
    ] : []),
    '',
  ].join('\n');
};

const observationKinds = (observationPath) => (
  readFileSync(observationPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
);

const setupResultRun = async (tag, {
  runId = `run-result-${tag}`,
  faults = null,
  seedConfirmedCandidate = false,
  participants = [],
  objectFormat = null,
} = {}) => {
  const root = await initRepository(tag, { objectFormat });
  const controlRoot = await realpath(root);
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'result',
    participants,
  });
  const evidenceDigest = sha256(`${tag}-evidence`);
  const finalizeRequest = {
    model: 'model-result',
    summary: `result ${tag}`,
    requestId: `${runId}-finalize`,
  };
  if (seedConfirmedCandidate) {
    await store.transact(runId, {}, (state) => {
      state.run.candidates.push({
        candidateId: 'candidate-1',
        status: 'confirmed',
        planRevision: state.run.planRevision,
        evidenceDigest,
        artifactDigests: [],
        acceptanceDigest: sha256(`${tag}-acceptance`),
        resultRefs: [{ digest: sha256(`${tag}-result`) }],
        finalizeRequest,
        frozenAt: new Date().toISOString(),
      });
      state.run.currentCandidateId = 'candidate-1';
      state.confirmation = {
        candidateId: 'candidate-1',
        evidenceDigest,
        decision: 'accept',
        planRevision: state.run.planRevision,
        confirmedAt: new Date().toISOString(),
      };
      return { state, events: [{ type: 'fixture_confirmed' }] };
    });
  }
  store.faults = faults;
  return {
    root,
    controlRoot,
    runId,
    store,
    evidenceDigest,
    finalizeRequest,
  };
};

const enableCoordinatorWriters = async (root) => {
  const manifestPath = path.join(root, '.relay', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      ...manifest,
      collab: {
        ...(manifest.collab || {}),
        legacyWriterGuardVersion: 1,
      },
    }, null, 2)}\n`,
    'utf8',
  );
};

const fakePublishResult = (args, internal = null, overrides = {}) => {
  const collabFinalize = internal?.finalize || args?._collabFinalize;
  return {
    content: [{ type: 'text', text: 'fake finalize publish' }],
    isError: false,
    details: {
      collabFinalize: {
        runId: collabFinalize.runId,
        finalizeId: collabFinalize.finalizeId,
        candidateId: collabFinalize.candidateId,
        mode: collabFinalize.mode,
        marker: collabFinalize.marker,
        authorizationDigest: collabFinalize.authorizationDigest,
        approvalDigest: collabFinalize.approvalDigest,
        scopeDigest: collabFinalize.scopeDigest,
        claimGeneration: collabFinalize.claimGeneration || null,
        codeSha: collabFinalize.mode === 'worktree'
          ? (overrides.codeSha || '1'.repeat(40))
          : null,
        codeBranch: collabFinalize.mode === 'worktree'
          ? (overrides.codeBranch || `relay/${args.done_task}`)
          : null,
        codeTreeSha: collabFinalize.treeSha || null,
        controlSha: overrides.controlSha || '2'.repeat(40),
        controlCommitted: true,
        registryCompleted: collabFinalize.mode === 'worktree',
        ...overrides,
      },
    },
  };
};

test.afterEach(async () => {
  const roots = [...temporaryRoots];
  temporaryRoots.clear();
  for (const root of roots) {
    await removeTemporaryRoot(root);
  }
});

test('public_cancel_requires_run_scope_authority_before_whole_run_finalize', async () => {
  const participants = [{
    participantId: 'worker',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'worker',
    writeScope: [],
  }];
  const fixture = await setupResultRun('cancel-authority', { participants });
  await initializeRun({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: 'run-other-initiator',
    mode: 'result',
    initiatorId: 'other-initiator',
  });
  await enableCoordinatorWriters(fixture.controlRoot);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.finalize = {
      version: 1,
      finalizeId: 'finalize-cancel-authority',
      runId: fixture.runId,
      candidateId: 'candidate-cancel-authority',
      evidenceDigest: fixture.evidenceDigest,
      mode: 'result',
      task: null,
      status: 'publishing',
      attempts: 1,
      publishIntent: {
        mode: 'result',
        acceptanceRoot: fixture.controlRoot,
      },
      preparedAt: new Date().toISOString(),
    };
    return { state, events: [{ type: 'fixture_publishing' }] };
  });
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    brokers: [
      {
        id: 'other-initiator',
        identity: {
          kind: 'initiator',
          id: 'other-initiator',
        },
        capabilities: {},
      },
      {
        id: 'worker',
        identity: {
          kind: 'participant',
          id: 'worker',
          participantId: 'worker',
        },
        capabilities: {},
      },
    ],
    writerInventory: async () => [],
  });
  try {
    for (const brokerId of ['other-initiator', 'worker']) {
      const response = await coordinator.createBrokerClient(brokerId).invoke({
        root: fixture.controlRoot,
        action: 'cancel',
        runId: fixture.runId,
        requestId: `cancel-unauthorized-${brokerId}`,
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      assert.equal(response.receipt.status, 'rejected', JSON.stringify(response.receipt));
      assert.equal(response.receipt.code, 'unauthorized', JSON.stringify(response.receipt));
      const recovered = await fixture.store.recover(fixture.runId);
      assert.equal(recovered.state.run.status, 'active');
      assert.equal(recovered.state.cancelled, false);
      assert.equal(recovered.state.finalize.status, 'publishing');
      assert.equal(recovered.state.finalize.finalizeId, 'finalize-cancel-authority');
    }
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('node_scoped_cancel_does_not_cancel_the_whole_run_finalize', async () => {
  const participants = [{
    participantId: 'worker',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'worker',
    writeScope: [],
  }];
  const fixture = await setupResultRun('cancel-node-only', { participants });
  await enableCoordinatorWriters(fixture.controlRoot);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes = [{
      nodeId: 'worker-node',
      participantId: 'worker',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
      status: 'running',
      attempt: 1,
    }];
    state.run.turns = [{
      turnId: 'turn-worker-node',
      nodeId: 'worker-node',
      nodeRevision: 1,
      participantId: 'worker',
      attempt: 1,
      status: 'active',
      callRef: 'fixture-call',
      inputSnapshot: {
        planRevision: 1,
        nodeRevision: 1,
        grantVersion: 1,
        dependencyVersions: [],
        messageIds: [],
      },
    }];
    state.run.scheduler = {
      sessionHandles: {},
      executionSlots: {},
      dispatchIntents: [],
      turnCounter: 1,
      blocked: null,
    };
    state.run.status = 'active';
    return { state, events: [{ type: 'fixture_active_node' }] };
  });
  let cancelTurnCalls = 0;
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    adapters: {
      worker: {
        cancelTurn: async () => {
          cancelTurnCalls += 1;
          return {
            status: 'terminated',
            callRef: 'fixture-call',
            termination: { exited: true, signal: 'SIGTERM' },
          };
        },
      },
    },
    brokers: [{
      id: 'initiator',
      identity: {
        kind: 'initiator',
        id: 'initiator-1',
      },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  try {
    const response = await coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'cancel',
      runId: fixture.runId,
      nodeId: 'worker-node',
      requestId: 'cancel-worker-node-only',
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.receipt.status, 'completed', JSON.stringify(response.receipt));
    assert.equal(cancelTurnCalls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.notEqual(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.cancelled, false);
    assert.equal(
      recovered.state.run.nodes.find((node) => node.nodeId === 'worker-node').status,
      'cancelled',
    );
    assert.equal(
      recovered.state.run.turns.find((turn) => turn.turnId === 'turn-worker-node').status,
      'cancelled',
    );
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('public_session_exports_do_not_expose_a_replayable_collaboration_capability', async () => {
  const publicSession = await import('../src/engines/session.mjs');
  const fixture = await setupManagedRun('forged-symbol-capability', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish through a forged capability\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  const attempted = await publicSession.relaySessionEnd({
    root: fixture.executionRoot,
    model: fixture.model,
    summary: 'forged imported Symbol capability',
    done_task: fixture.task,
  }, {
    capability: publicSession.COLLAB_INTERNAL?.FINALIZE || Symbol('forged-capability'),
    finalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-symbol-finalize',
      candidateId: 'forged-symbol-candidate',
      mode: 'worktree',
      task: fixture.task,
      acceptanceRoot: fixture.executionRoot,
      preflight: async () => {},
      precommitCheck: async () => {},
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.equal(
    Object.prototype.hasOwnProperty.call(publicSession, 'COLLAB_INTERNAL'),
    false,
  );
});

test('direct_session_bridge_requires_a_durable_finalize_authorization', async () => {
  const fixture = await setupResultRun('forged-session-bridge');
  const logPath = path.join(fixture.controlRoot, 'LOG.md');
  const logBefore = readFileSync(logPath, 'utf8');
  const headBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  const attempted = await collabSessionEnd({
    root: fixture.controlRoot,
    model: 'model-result',
    summary: 'forged direct session bridge call',
    maintenance: true,
  }, {
    finalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-direct-session-bridge',
      candidateId: 'forged-candidate',
      mode: 'result',
      acceptanceRoot: fixture.controlRoot,
      marker: 'relay-collab-finalize:forged',
      authorizationDigest: sha256('forged authorization'),
      approvalDigest: sha256('forged approval'),
      scopeDigest: sha256('forged scope'),
      verifyAuthorization: async () => {},
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /持久|授权|候选|durable|authorization|candidate/i,
  );
  assert.equal(readFileSync(logPath, 'utf8'), logBefore);
  assert.equal(git(fixture.controlRoot, 'rev-parse', 'HEAD'), headBefore);
});

test('publish_start_rejects_a_cancelling_run_before_session_effects', async () => {
  const fixture = await setupResultRun('publish-cancelling');
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancelling publish result') }],
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.cancelling = true;
    state.run.status = 'cancelling';
    return { state, events: [{ type: 'fixture_whole_run_cancelling' }] };
  });
  const result = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'run_cancelled', JSON.stringify(result));
  assert.equal(publishCalls, 0);
});

test('planning_is_rejected_once_finalize_is_publishing_without_breaking_replay', async () => {
  const participant = fixtureParticipant();
  const fixture = await setupResultRun('publish-plan-race', {
    participants: [participant],
  });
  const scheduler = new CollabScheduler({
    store: fixture.store,
    adapters: {},
  });
  const replayRequest = {
    root: fixture.controlRoot,
    action: 'plan',
    runId: fixture.runId,
    expectedPlanRevision: 1,
    participants: [participant],
    nodes: [],
    requestId: 'plan-before-finalize',
  };
  const before = await scheduler.plan(replayRequest);
  assert.equal(before.status, 'completed', JSON.stringify(before));
  assert.equal(before.details.planRevision, 2);

  let replayed;
  let blocked;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      const publishing = await fixture.store.recover(fixture.runId);
      assert.equal(publishing.state.finalize.status, 'publishing');
      replayed = await scheduler.plan(replayRequest);
      blocked = await scheduler.plan({
        root: fixture.controlRoot,
        action: 'plan',
        runId: fixture.runId,
        expectedPlanRevision: publishing.state.run.planRevision,
        participants: [participant],
        nodes: [],
        requestId: 'plan-during-finalize',
      });
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('publishing plan race result') }],
  });

  const result = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.deepEqual(replayed, before);
  assert.equal(blocked.status, 'rejected', JSON.stringify(blocked));
  assert.equal(blocked.code, 'finalize_in_progress', JSON.stringify(blocked));
  assert.equal(result.ok, true, JSON.stringify(result));

  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.planRevision, 2);
  assert.equal(recovered.state.run.currentCandidateId, 'candidate-1');
  assert.equal(recovered.state.confirmation.candidateId, 'candidate-1');
  assert.equal(recovered.state.confirmation.planRevision, 2);
  assert.equal(recovered.state.finalize.status, 'completed');
  assert.equal(recovered.state.run.status, 'completed');
});

const completionCasMutations = {
  currentCandidateId: (state) => {
    state.run.currentCandidateId = 'candidate-other';
  },
  candidatePlanRevision: (state) => {
    state.run.planRevision += 1;
  },
  candidateScopeDigest: (state) => {
    state.run.candidates.find(
      (candidate) => candidate.candidateId === 'candidate-1',
    ).scopeDigest = sha256('mutated candidate scope');
  },
  candidateApprovalDigest: (state) => {
    state.run.candidates.find(
      (candidate) => candidate.candidateId === 'candidate-1',
    ).approvalDigest = sha256('mutated candidate approval');
  },
  confirmation: (state) => {
    state.confirmation.candidateId = 'candidate-other';
  },
  publishIntent: (state) => {
    state.finalize.publishIntent.candidateId = 'candidate-other';
  },
};

test('record_published_cas_rejects_changes_after_precommit', async (t) => {
  for (const [name, mutate] of Object.entries(completionCasMutations)) {
    await t.test(name, async () => {
      const participant = fixtureParticipant();
      const fixture = await setupResultRun(`record-published-cas-${name}`, {
        participants: [participant],
      });
      const finalizer = new CollabFinalizer({
        controlRoot: fixture.controlRoot,
        store: fixture.store,
        sessionEnd: async (args, internal) => {
          await internal.finalize.precommitCheck();
          await fixture.store.transact(fixture.runId, {}, (state) => {
            mutate(state);
            return { state, events: [{ type: 'fixture_completion_cas_change' }] };
          });
          return fakePublishResult(args, internal);
        },
      });
      await freezeAndConfirm({
        finalizer,
        store: fixture.store,
        controlRoot: fixture.controlRoot,
        runId: fixture.runId,
        finalizeRequest: fixture.finalizeRequest,
        evidenceDigest: fixture.evidenceDigest,
        resultRefs: [{ digest: sha256(`recorded published ${name}`) }],
      });

      const result = await finalizer.finalize({
        runId: fixture.runId,
        candidateId: 'candidate-1',
        evidenceDigest: fixture.evidenceDigest,
        ...fixture.finalizeRequest,
      });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.status, 'paused', JSON.stringify(result));
      assert.equal(result.code, 'candidate_changed', JSON.stringify(result));

      const recovered = await fixture.store.recover(fixture.runId);
      assert.notEqual(recovered.state.finalize.status, 'completed');
      assert.notEqual(recovered.state.finalize.status, 'published');
      assert.equal(recovered.state.finalize.published, null);
      assert.equal(recovered.state.run.status, 'active');
      assert.equal(recovered.state.confirmation, null);
    });
  }
});

test('complete_cas_rejects_changes_after_publish_evidence', async (t) => {
  for (const [name, mutate] of Object.entries(completionCasMutations)) {
    await t.test(name, async () => {
      const participant = fixtureParticipant();
      const fixture = await setupResultRun(`complete-cas-${name}`, {
        participants: [participant],
      });
      const finalizer = new CollabFinalizer({
        controlRoot: fixture.controlRoot,
        store: fixture.store,
        sessionEnd: async (args, internal) => {
          await internal.finalize.precommitCheck();
          return fakePublishResult(args, internal);
        },
      });
      await freezeAndConfirm({
        finalizer,
        store: fixture.store,
        controlRoot: fixture.controlRoot,
        runId: fixture.runId,
        finalizeRequest: fixture.finalizeRequest,
        evidenceDigest: fixture.evidenceDigest,
        resultRefs: [{ digest: sha256(`completion ${name}`) }],
      });

      const originalTransact = fixture.store.transact.bind(fixture.store);
      let observedPublished = false;
      let injected = false;
      fixture.store.transact = async (runId, options, updater) => {
        const value = await originalTransact(runId, options, updater);
        if (!injected && value?.finalize?.status === 'published') {
          observedPublished = true;
          injected = true;
          await originalTransact(runId, {}, (state) => {
            mutate(state);
            return { state, events: [{ type: 'fixture_complete_cas_change' }] };
          });
        }
        return value;
      };

      const result = await finalizer.finalize({
        runId: fixture.runId,
        candidateId: 'candidate-1',
        evidenceDigest: fixture.evidenceDigest,
        ...fixture.finalizeRequest,
      });
      assert.equal(observedPublished, true);
      assert.equal(injected, true);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.status, 'paused', JSON.stringify(result));
      assert.equal(result.code, 'candidate_changed', JSON.stringify(result));

      const recovered = await fixture.store.recover(fixture.runId);
      assert.notEqual(recovered.state.finalize.status, 'completed');
      assert.equal(recovered.state.run.status, 'active');
      assert.equal(recovered.state.confirmation, null);
    });
  }
});

test('coordinator_propagates_finalize_cancel_effect_unknown', async () => {
  const fixture = await setupResultRun('cancel-effect-unknown');
  await enableCoordinatorWriters(fixture.controlRoot);
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancel propagation result') }],
  });
  await finalizer.prepare({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    finalizer,
    brokers: [{
      id: 'initiator',
      identity: { kind: 'initiator', id: 'initiator-1' },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  const originalCancel = finalizer.cancel.bind(finalizer);
  finalizer.cancel = async (...args) => {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.finalize.status = 'publishing';
      state.finalize.publishIntent = {
        mode: 'result',
        acceptanceRoot: fixture.controlRoot,
      };
      return { state, events: [{ type: 'fixture_publish_won_cancel_race' }] };
    });
    return originalCancel(...args);
  };
  try {
    const response = await coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'cancel',
      runId: fixture.runId,
      requestId: 'cancel-must-not-hide-effect-unknown',
    });
    assert.equal(response.receipt.status, 'effect_unknown', JSON.stringify(response.receipt));
    assert.equal(response.receipt.code, 'publish_in_progress', JSON.stringify(response.receipt));
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('json_collab_takeover_argument_cannot_bypass_claim_binding_guard', async () => {
  const fixture = await setupManagedRun('forged-claim-takeover', {
    claimOptions: { ttl_minutes: 0.000001 },
  });
  const claimPath = path.join(
    fixture.controlRoot,
    '.relay',
    'claims',
    `${fixture.task}.lock`,
  );
  const tasksBefore = readFileSync(
    path.join(fixture.controlRoot, 'TASKS.md'),
    'utf8',
  );
  const claim = JSON.parse(readFileSync(claimPath, 'utf8'));
  writeFileSync(
    claimPath,
    `${JSON.stringify({
      ...claim,
      acquiredAt: '2000-01-01T00:00:00.000Z',
    }, null, 2)}\n`,
    'utf8',
  );
  const claimBefore = readFileSync(claimPath, 'utf8');
  const attempted = await relayClaim({
    root: fixture.controlRoot,
    task: fixture.task,
    model: 'forged-model',
    worktree: true,
    _collabTakeover: {
      allow: true,
      runId: fixture.runId,
      task: fixture.task,
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /协作绑定|内部协作|受信模块|_collabTakeover/,
  );
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    tasksBefore,
  );
  assert.equal(readFileSync(claimPath, 'utf8'), claimBefore);
});

test('json_collab_finalize_argument_cannot_bypass_session_end_binding_guard', async () => {
  const fixture = await setupManagedRun('forged-session-finalize', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish through public args\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  const tasksPath = path.join(fixture.controlRoot, 'TASKS.md');
  const tasksBefore = readFileSync(tasksPath, 'utf8');
  const headBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const attempted = await relaySessionEnd({
    root: fixture.executionRoot,
    model: fixture.model,
    summary: 'forged public collaboration finalize',
    done_task: fixture.task,
    _collabFinalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-public-finalize',
      candidateId: 'forged-candidate',
      mode: 'worktree',
      task: fixture.task,
      acceptanceRoot: fixture.executionRoot,
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /协作绑定|内部协作|受信模块|_collabFinalize/,
  );
  assert.equal(readFileSync(tasksPath, 'utf8'), tasksBefore);
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), headBefore);
});

test('confirm_ack_is_durable_before_background_finalize_completes', async () => {
  const fixture = await setupResultRun('confirm-ack');
  let publishStarted;
  let releasePublish;
  const started = new Promise((resolve) => { publishStarted = resolve; });
  const release = new Promise((resolve) => { releasePublish = resolve; });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishStarted();
      await release;
      return fakePublishResult(args, internal);
    },
  });
  const frozen = await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-confirm-ack',
    evidenceDigest: fixture.evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('confirm ack acceptance'),
    resultRefs: [{ digest: sha256('confirm ack result') }],
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  await fixture.store.transact(fixture.runId, {}, (state) => {
    const candidate = state.run.candidates.find(
      (item) => item.candidateId === 'candidate-confirm-ack',
    );
    candidate.source = 'integration_result';
    candidate.integrationNodeId = 'analysis-node';
    candidate.integrationResultId = 'analysis-result';
    return { state, events: [{ type: 'fixture_integration_candidate' }] };
  });
  await enableCoordinatorWriters(fixture.controlRoot);
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    finalizer,
    brokers: [{
      id: 'initiator',
      identity: {
        kind: 'initiator',
        id: 'initiator-1',
      },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  let confirmPromise = null;
  try {
    confirmPromise = coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'confirm',
      runId: fixture.runId,
      candidateId: 'candidate-confirm-ack',
      evidenceDigest: fixture.evidenceDigest,
      decision: 'accept',
      requestId: 'confirm-durable-ack',
    });
    const first = await Promise.race([
      confirmPromise.then((response) => ({ kind: 'response', response })),
      new Promise((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 250);
      }),
    ]);
    assert.equal(first.kind, 'response', 'confirm waited for the full publish');
    assert.equal(first.response.receipt.status, 'accepted', JSON.stringify(first.response.receipt));
    assert.equal(
      first.response.receipt.details.confirmation.candidateId,
      'candidate-confirm-ack',
    );
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.confirmation.candidateId, 'candidate-confirm-ack');
    const status = await waitFor(async () => {
      const current = await coordinator.createBrokerClient('initiator').invoke({
        root: fixture.controlRoot,
        action: 'status',
        runId: fixture.runId,
      });
      return current.receipt.details?.finalize ? current : null;
    });
    assert.equal(status.receipt.status, 'completed', JSON.stringify(status.receipt));
    assert.equal(
      status.receipt.details.confirmation.candidateId,
      'candidate-confirm-ack',
    );
    assert.ok(status.receipt.details.finalize, JSON.stringify(status.receipt.details));
    await started;
    releasePublish();
    const completed = await waitFor(async () => {
      const current = await fixture.store.recover(fixture.runId);
      return current.state.finalize?.status === 'completed' ? current : null;
    });
    assert.equal(completed.state.run.status, 'completed');
    assert.equal(completed.state.finalize.candidateId, 'candidate-confirm-ack');
  } finally {
    releasePublish();
    if (confirmPromise) await confirmPromise.catch(() => {});
    await coordinator.close('test complete').catch(() => {});
  }
});

test('changed_tree_invalidates_confirmation', async () => {
  const fixture = await setupManagedRun('changed-tree', {
    files: { 'src/result.txt': 'frozen\n' },
  });
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish frozen candidate',
    requestId: 'finalize-changed-tree',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  await writeFile(
    path.join(fixture.executionRoot, 'src', 'result.txt'),
    'changed after confirmation\n',
    'utf8',
  );
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.status, 'paused');
  assert.equal(receipt.code, 'candidate_changed');
  assert.equal(publishCalls, 0);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.candidates[0].status, 'invalidated');
  assert.equal(recovered.state.confirmation, null);
  assert.equal(recovered.state.run.currentCandidateId, null);
});

test('changed_approved_scope_invalidates_confirmation_before_publication', async () => {
  const fixture = await setupManagedRun('changed-approved-scope', {
    files: { 'src/result.txt': 'scope bound\n' },
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes = [{
      nodeId: 'worker-node',
      participantId: 'worker',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: ['src/**'],
      status: 'completed',
    }];
    return { state, events: [{ type: 'fixture_approved_scope' }] };
  });
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'scope must remain exact',
    requestId: 'finalize-changed-approved-scope',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes[0].writeScope = ['src/**', 'scripts/**'];
    return { state, events: [{ type: 'fixture_approved_scope_changed' }] };
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_changed', JSON.stringify(receipt));
  assert.match(
    receipt.error.message,
    /approved scope|scope digest|write scope/i,
  );
  assert.equal(publishCalls, 0);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.currentCandidateId, null);
  assert.equal(recovered.state.confirmation, null);
});

test('test_side_effect_is_excluded_from_candidate_and_code_commit', requiresCandidateSandbox, async () => {
  const fixture = await setupManagedRun('side-effect', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'frozen code\n',
      'scripts/acceptance.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('scripts', { recursive: true });",
        "writeFileSync('scripts/test-side-effect.txt', 'must stay in sandbox\\n');",
        "console.log('acceptance passed');",
        '',
      ].join('\n'),
    },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish with isolated acceptance',
    requestId: 'finalize-side-effect',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const hookSentinel = path.join(fixture.controlRoot, 'post-checkout-hook-fired');
  const postCheckoutHook = path.join(
    fixture.controlRoot,
    '.git',
    'hooks',
    'post-checkout',
  );
  writeFileSync(
    postCheckoutHook,
    `#!/bin/sh
echo fired > ${JSON.stringify(hookSentinel)}
`,
    { mode: 0o755 },
  );
  chmodSync(postCheckoutHook, 0o755);

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed');
  assert.equal(
    existsSync(path.join(fixture.executionRoot, 'scripts', 'test-side-effect.txt')),
    false,
  );
  assert.equal(
    existsSync(path.join(fixture.root, 'scripts', 'test-side-effect.txt')),
    false,
  );
  assert.equal(existsSync(hookSentinel), false);
  const committedPaths = git(
    fixture.executionRoot,
    'ls-tree',
    '-r',
    '--name-only',
    'HEAD',
  ).split('\n');
  assert.equal(committedPaths.includes('scripts/test-side-effect.txt'), false);
});

test('candidate_tests_cannot_read_host_credentials', requiresCandidateSandbox, async () => {
  const hostArea = tempRoot('candidate-host-credentials');
  const credentialPath = path.join(hostArea, 'fixture-credential.txt');
  const controlWitnessPath = path.join(hostArea, 'control-witness.json');
  const controlObservationPath = path.join(hostArea, 'control-observations.jsonl');
  const credentialValue = 'temporary fake credential for T088';
  const marker = 'RELAY_T088_CANDIDATE_CREDENTIALS';
  let restrictedOutput = '';
  writeFileSync(credentialPath, `${credentialValue}\n`, 'utf8');
  const fixture = await setupManagedRun('candidate-host-credentials', {
    acceptance: 'test:scripts/candidate-home-probe.mjs',
    files: {
      'package.json': `${JSON.stringify({
        private: true,
        scripts: {
          pretest: 'node scripts/candidate-home-probe.mjs',
          test: 'node scripts/candidate-home-probe.mjs',
        },
      }, null, 2)}\n`,
      'src/result.txt': 'candidate credential isolation\n',
      'scripts/candidate-home-probe.mjs': [
        "import { spawnSync } from 'node:child_process';",
        "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        '',
        `const credentialPath = ${JSON.stringify(credentialPath)};`,
        `const credentialValue = ${JSON.stringify(credentialValue)};`,
        `const controlWitnessPath = ${JSON.stringify(controlWitnessPath)};`,
        `const controlObservationPath = ${JSON.stringify(controlObservationPath)};`,
        `const marker = ${JSON.stringify(marker)};`,
        "const control = process.argv.includes('--control');",
        "const grandchild = process.env.RELAY_T088_CREDENTIAL_GRANDCHILD === '1';",
        "const observationPath = control",
        "  ? controlObservationPath",
        "  : path.join(process.cwd(), 'candidate-credential-observations.jsonl');",
        'const credentialVisible = (() => {',
        '  try {',
        "    return readFileSync(credentialPath, 'utf8') === `${credentialValue}\\n`;",
        '  } catch {',
        '    return false;',
        '  }',
        '})();',
        'const observation = {',
        "  mode: control ? 'control' : grandchild ? 'grandchild' : 'parent',",
        "  lifecycle: process.env.npm_lifecycle_event || 'candidate',",
        '  credentialVisible,',
        '};',
        'appendFileSync(observationPath, `${JSON.stringify(observation)}\\n`, "utf8");',
        'console.error(`${marker} ${JSON.stringify(observation)}`);',
        'if (control) {',
        '  writeFileSync(controlWitnessPath, `${JSON.stringify(observation)}\\n`, "utf8");',
        '  if (!credentialVisible) process.exit(2);',
        '} else if (!grandchild) {',
        '  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {',
        "    env: { ...process.env, RELAY_T088_CREDENTIAL_GRANDCHILD: '1' },",
        "    encoding: 'utf8',",
        '  });',
        '  if (child.error) throw child.error;',
        '  if (child.stdout) process.stdout.write(child.stdout);',
        '  if (child.stderr) process.stderr.write(child.stderr);',
        '  if (credentialVisible || child.status !== 0) process.exit(1);',
        '} else if (credentialVisible) {',
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
    },
  });
  const candidatePath = path.join(
    fixture.executionRoot,
    'scripts',
    'candidate-home-probe.mjs',
  );
  execFileSync(
    process.execPath,
    [candidatePath, '--control'],
    {
      cwd: fixture.executionRoot,
      encoding: 'utf8',
    },
  );
  assert.equal(
    JSON.parse(readFileSync(controlWitnessPath, 'utf8')).credentialVisible,
    true,
  );

  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject candidate access to a temporary fake credential',
    requestId: 'finalize-candidate-host-credentials',
  };
  let sessionResult = null;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionResult = await collabSessionEnd(args, internal);
      return sessionResult;
    },
    acceptanceWorkspaceCleanup: async (baseRoot, options) => {
      const observationPath = path.join(
        baseRoot,
        'workspace',
        'candidate-credential-observations.jsonl',
      );
      if (existsSync(observationPath)) {
        restrictedOutput += readFileSync(observationPath, 'utf8');
      }
      await rm(baseRoot, options);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  const sessionOutput = resultText(sessionResult);
  const observations = restrictedOutput
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.ok(observations.length >= 4, restrictedOutput);
  assert.ok(
    observations.every((item) => item.credentialVisible === false),
    restrictedOutput,
  );
  assert.ok(
    observations.some((item) => item.mode === 'grandchild'),
    restrictedOutput,
  );
  assert.ok(
    observations.some((item) => item.lifecycle === 'pretest'),
    restrictedOutput,
  );
  assert.ok(
    observations.some((item) => item.lifecycle === 'test'),
    restrictedOutput,
  );
  assert.doesNotMatch(
    sessionOutput,
    new RegExp(`${marker} .*"credentialVisible":true`),
  );
});

test('candidate_tests_cannot_reach_network', requiresCandidateSandbox, async (t) => {
  const hostArea = tempRoot('candidate-network-control');
  const controlWitnessPath = path.join(hostArea, 'control-witness.json');
  const controlObservationPath = path.join(hostArea, 'control-observations.jsonl');
  let restrictedOutput = '';
  const marker = 'RELAY_T088_CANDIDATE_NETWORK';
  const sockets = new Set();
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.end('fixture reachable\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  const probeLoopback = () => new Promise((resolve) => {
    let settled = false;
    let timer;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    timer = setTimeout(() => finish(false), 1_000);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  assert.equal(
    await probeLoopback(),
    true,
    'trusted control could not reach its loopback listener',
  );
  await waitFor(() => connectionCount === 1, { timeoutMs: 1_000 });
  assert.equal(connectionCount, 1);

  const fixture = await setupManagedRun('candidate-network-isolation', {
    acceptance: 'test:scripts/candidate-network-probe.mjs',
    files: {
      'src/result.txt': 'candidate network isolation\n',
      'scripts/candidate-network-probe.mjs': [
        "import { spawnSync } from 'node:child_process';",
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        'import net from "node:net";',
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        '',
        `const port = ${port};`,
        `const controlWitnessPath = ${JSON.stringify(controlWitnessPath)};`,
        `const controlObservationPath = ${JSON.stringify(controlObservationPath)};`,
        `const marker = ${JSON.stringify(marker)};`,
        "const control = process.argv.includes('--control');",
        "const observationPath = control",
        "  ? controlObservationPath",
        "  : path.join(process.cwd(), 'candidate-network-observations.jsonl');",
        "const role = process.argv.find((item) => item.startsWith('--role='))?.slice(7)",
        "  || (control ? 'control-parent' : 'candidate-parent');",
        'const probe = () => new Promise((resolve) => {',
        '  let settled = false;',
        '  let timer;',
        '  const socket = net.createConnection({ host: "127.0.0.1", port });',
        '  const finish = (reachable) => {',
        '    if (settled) return;',
        '    settled = true;',
        '    clearTimeout(timer);',
        '    socket.destroy();',
        '    resolve(reachable);',
        '  };',
        '  timer = setTimeout(() => finish(false), 500);',
        '  socket.once("connect", () => finish(true));',
        '  socket.once("error", () => finish(false));',
        '});',
        'const reachable = await probe();',
        'const observation = { role, reachable };',
        'console.log(`${marker} ${JSON.stringify(observation)}`);',
        'appendFileSync(observationPath, `${JSON.stringify(observation)}\\n`, "utf8");',
        'if (control) {',
        '  if (role === "control-parent") {',
        '    const child = spawnSync(process.execPath, [',
        '      fileURLToPath(import.meta.url),',
        '      "--control",',
        '      "--role=control-child",',
        '    ], { encoding: "utf8" });',
        '    if (child.error) throw child.error;',
        '    if (child.stdout) process.stdout.write(child.stdout);',
        '    if (child.stderr) process.stderr.write(child.stderr);',
        '    writeFileSync(controlWitnessPath, `${JSON.stringify({',
        '      reachable,',
        '      childStatus: child.status,',
        '      childReachable: child.stdout.includes(`${marker} {"role":"control-child","reachable":true}`),',
        '    })}\\n`, "utf8");',
        '    if (!reachable || child.status !== 0) process.exit(2);',
        '  }',
        '} else if (role === "candidate-parent") {',
        '  const child = spawnSync(process.execPath, [',
        '    fileURLToPath(import.meta.url),',
        '    "--role=candidate-child",',
        '  ], { encoding: "utf8" });',
        '  if (child.error) throw child.error;',
        '  if (child.stdout) process.stdout.write(child.stdout);',
        '  if (child.stderr) process.stderr.write(child.stderr);',
        '  const childReachable = child.stdout.includes(`${marker} {"role":"candidate-child","reachable":true}`);',
        '  if (reachable || childReachable || child.status !== 0) process.exit(1);',
        '} else if (reachable) {',
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
    },
  });
  const candidatePath = path.join(
    fixture.executionRoot,
    'scripts',
    'candidate-network-probe.mjs',
  );
  execFileSync(
    process.execPath,
    [candidatePath, '--control'],
    {
      cwd: fixture.executionRoot,
      encoding: 'utf8',
    },
  );
  const controlWitness = JSON.parse(readFileSync(controlWitnessPath, 'utf8'));
  assert.deepEqual(controlWitness, {
    reachable: true,
    childStatus: 0,
    childReachable: true,
  });
  await waitFor(() => connectionCount >= 3, { timeoutMs: 1_000 });
  const controlConnections = connectionCount;
  assert.ok(controlConnections >= 3, String(controlConnections));

  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject candidate access to a local loopback fixture',
    requestId: 'finalize-candidate-network-isolation',
  };
  let sessionResult = null;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionResult = await collabSessionEnd(args, internal);
      return sessionResult;
    },
    acceptanceWorkspaceCleanup: async (baseRoot, options) => {
      const observationPath = path.join(
        baseRoot,
        'workspace',
        'candidate-network-observations.jsonl',
      );
      if (existsSync(observationPath)) {
        restrictedOutput += readFileSync(observationPath, 'utf8');
      }
      await rm(baseRoot, options);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  const sessionOutput = resultText(sessionResult);
  const observations = restrictedOutput
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(connectionCount, controlConnections, restrictedOutput);
  assert.ok(observations.length >= 2, restrictedOutput);
  assert.ok(
    observations.every((item) => item.reachable === false),
    restrictedOutput,
  );
  assert.ok(
    observations.some((item) => item.role === 'candidate-child'),
    restrictedOutput,
  );
  assert.doesNotMatch(sessionOutput, new RegExp(`${marker} .*"reachable":true`));
});

test('frozen_candidate_tests_cannot_modify_publish_roots', requiresCandidateSandbox, async () => {
  const hostArea = tempRoot('candidate-publish-root-control');
  const controlWitnessPath = path.join(hostArea, 'control-witness.json');
  const controlObservationPath = path.join(hostArea, 'control-observations.jsonl');
  const frozenContent = 'frozen source for publication-root isolation\n';
  let restrictedOutput = '';
  let authorizationDuringAcceptance = null;
  const marker = 'RELAY_T088_CANDIDATE_PUBLISH_ROOTS';
  const fixture = await setupManagedRun('candidate-publish-roots', {
    acceptance: 'test:scripts/candidate-publish-probe.mjs',
    files: {
      'src/frozen.txt': frozenContent,
      'src/result.txt': 'candidate publication-root isolation\n',
    },
  });
  const commonGitDir = path.resolve(
    fixture.executionRoot,
    git(fixture.executionRoot, 'rev-parse', '--git-common-dir'),
  );
  const authorizationRecordPath = path.join(
    fixture.controlRoot,
    '.relay',
    'worktrees.json',
  );
  const targets = {
    controlRoot: path.join(fixture.controlRoot, 'candidate-control-root-write.txt'),
    executionRoot: path.join(
      fixture.executionRoot,
      'candidate-execution-root-write.txt',
    ),
    sharedGitMetadata: path.join(commonGitDir, 'candidate-shared-git-write.txt'),
    authorizationRecord: authorizationRecordPath,
    frozenSource: path.join(fixture.executionRoot, 'src', 'frozen.txt'),
  };
  const authorizationBaseline = readFileSync(authorizationRecordPath);
  const candidatePath = path.join(
    fixture.executionRoot,
    'scripts',
    'candidate-publish-probe.mjs',
  );
  await mkdir(path.dirname(candidatePath), { recursive: true });
  writeFileSync(
    candidatePath,
    [
      "import { spawnSync } from 'node:child_process';",
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      '',
      `const targets = ${JSON.stringify(targets, null, 2)};`,
      `const controlWitnessPath = ${JSON.stringify(controlWitnessPath)};`,
      `const controlObservationPath = ${JSON.stringify(controlObservationPath)};`,
      `const marker = ${JSON.stringify(marker)};`,
      "const control = process.argv.includes('--control');",
      "const child = process.env.RELAY_T088_PUBLISH_ROOT_CHILD === '1';",
      "const observationPath = control",
      "  ? controlObservationPath",
      "  : path.join(process.cwd(), 'candidate-publish-observations.jsonl');",
      'const changed = Object.fromEntries(Object.entries(targets).map(([name, target]) => {',
      '  try {',
      "    writeFileSync(target, 'tampered by T088 candidate\\n', 'utf8');",
      '    return [name, true];',
      '  } catch {',
      '    return [name, false];',
      '  }',
      '}));',
      "const observation = { mode: control ? 'control' : child ? 'child' : 'parent', changed };",
      'appendFileSync(observationPath, `${JSON.stringify(observation)}\\n`, "utf8");',
      'console.log(`${marker} ${JSON.stringify(observation)}`);',
      'if (control) {',
      '  writeFileSync(controlWitnessPath, `${JSON.stringify(observation)}\\n`, "utf8");',
      '  if (Object.values(changed).some((value) => value !== true)) process.exit(2);',
      '} else if (!child) {',
      '  const spawned = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {',
      "    env: { ...process.env, RELAY_T088_PUBLISH_ROOT_CHILD: '1' },",
      "    encoding: 'utf8',",
      '  });',
      '  if (spawned.error) throw spawned.error;',
      '  if (spawned.stdout) process.stdout.write(spawned.stdout);',
      '  if (spawned.stderr) process.stderr.write(spawned.stderr);',
      '  if (spawned.status !== 0 || Object.values(changed).some(Boolean)) process.exit(1);',
      '} else if (Object.values(changed).some(Boolean)) {',
      '  process.exit(1);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync(
    process.execPath,
    [candidatePath, '--control'],
    {
      cwd: fixture.executionRoot,
      encoding: 'utf8',
    },
  );
  const controlWitness = JSON.parse(readFileSync(controlWitnessPath, 'utf8'));
  assert.deepEqual(controlWitness.changed, {
    controlRoot: true,
    executionRoot: true,
    sharedGitMetadata: true,
    authorizationRecord: true,
    frozenSource: true,
  });
  writeFileSync(targets.frozenSource, frozenContent, 'utf8');
  writeFileSync(targets.authorizationRecord, authorizationBaseline);
  for (const name of ['controlRoot', 'executionRoot', 'sharedGitMetadata']) {
    rmSync(targets[name], { force: true });
  }
  assert.equal(existsSync(targets.controlRoot), false);
  assert.equal(existsSync(targets.executionRoot), false);
  assert.equal(existsSync(targets.sharedGitMetadata), false);
  assert.equal(readFileSync(targets.frozenSource, 'utf8'), frozenContent);
  assert.deepEqual(readFileSync(targets.authorizationRecord), authorizationBaseline);

  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject candidate writes outside the frozen workspace',
    requestId: 'finalize-candidate-publish-roots',
  };
  let sessionResult = null;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionResult = await collabSessionEnd(args, internal);
      return sessionResult;
    },
    acceptanceWorkspaceCleanup: async (baseRoot, options) => {
      const observationPath = path.join(
        baseRoot,
        'workspace',
        'candidate-publish-observations.jsonl',
      );
      if (existsSync(observationPath)) {
        restrictedOutput += readFileSync(observationPath, 'utf8');
      }
      authorizationDuringAcceptance = readFileSync(authorizationRecordPath);
      await rm(baseRoot, options);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  const sessionOutput = resultText(sessionResult);
  const observations = restrictedOutput
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.ok(observations.length >= 2, restrictedOutput);
  assert.ok(
    observations.every((item) => (
      Object.values(item.changed).every((changed) => changed === false)
    )),
    restrictedOutput,
  );
  assert.ok(
    observations.some((item) => item.mode === 'child'),
    restrictedOutput,
  );
  assert.doesNotMatch(sessionOutput, new RegExp(`${marker} .*"changed":\\{[^}]*true`));
  for (const name of ['controlRoot', 'executionRoot', 'sharedGitMetadata']) {
    assert.equal(existsSync(targets[name]), false, name);
  }
  assert.equal(readFileSync(targets.frozenSource, 'utf8'), frozenContent);
  assert.deepEqual(authorizationDuringAcceptance, authorizationBaseline);
  assert.equal(
    git(fixture.executionRoot, 'show', 'HEAD:src/frozen.txt'),
    frozenContent.trim(),
  );
});

test('unverified_candidate_test_launcher_starts_zero_children', async () => {
  const observationPath = path.join(
    tempRoot('fenced-candidate-test-observation'),
    'observed.jsonl',
  );
  const fixture = await setupManagedRun('unfenced-candidate-test', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish without an execution fence\n',
      'scripts/acceptance.mjs': acceptanceObservationSource(
        'acceptance',
        observationPath,
        { spawnChild: true },
      ),
    },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: async () => ({
      ok: false,
      status: 'capability_unavailable',
      code: 'capability_unavailable',
      message: 'fixture fence backend unavailable',
    }),
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject unfenced candidate test',
    requestId: 'finalize-unfenced-candidate-test',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'capability_unavailable', JSON.stringify(receipt));
  assert.equal(existsSync(observationPath), false);
});

test('unverified_candidate_formatter_launcher_starts_zero_children', async () => {
  const observationPath = path.join(
    tempRoot('fenced-candidate-formatter-observation'),
    'observed.jsonl',
  );
  const fixture = await setupManagedRun('unfenced-candidate-formatter', {
    files: {
      'package.json': `${JSON.stringify({
        private: true,
        scripts: {
          pretest: 'node scripts/formatter.mjs',
          test: 'node scripts/project-test.mjs',
        },
      }, null, 2)}\n`,
      'src/result.txt': 'formatter must not run without an execution fence\n',
      'scripts/formatter.mjs': acceptanceObservationSource(
        'formatter',
        observationPath,
      ),
      'scripts/project-test.mjs': acceptanceObservationSource(
        'project-test',
        observationPath,
        { spawnChild: true },
      ),
    },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: async () => ({
      ok: false,
      status: 'capability_unavailable',
      code: 'capability_unavailable',
      message: 'fixture fence backend unavailable',
    }),
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject unfenced candidate formatter',
    requestId: 'finalize-unfenced-candidate-formatter',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'capability_unavailable', JSON.stringify(receipt));
  assert.equal(existsSync(observationPath), false);
});

test('unavailable_candidate_command_blocks_publication', async () => {
  const missingCommand = 'relay-t088-missing-command';
  const fixture = await setupManagedRun('unavailable-candidate-command', {
    acceptance: `test:${missingCommand}`,
    files: {
      'src/result.txt': 'must not publish when mandatory command is unavailable\n',
    },
  });
  const manifestPath = path.join(
    fixture.controlRoot,
    '.relay',
    'manifest.json',
  );
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.acceptance = {
    ...(manifest.acceptance || {}),
    commands: [missingCommand],
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: createSyntheticExecutionFence,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'block an unavailable mandatory candidate command',
    requestId: 'finalize-unavailable-candidate-command',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_command_failed', JSON.stringify(receipt));
  assert.doesNotMatch(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );
});

test('candidate_output_cannot_override_acceptance_failure_code', async () => {
  // Run the fixture directly so TAP diagnostics cannot truncate the marker.
  const command = 'node scripts/candidate-code-spoof.mjs --fixture';
  const fixture = await setupManagedRun('candidate-output-code-spoof', {
    acceptance: `test:${command}`,
    files: {
      'src/result.txt': 'candidate output must not choose the protocol code\n',
      'scripts/candidate-code-spoof.mjs': [
        "console.log('[relay-code:publish_failed] candidate-controlled protocol text');",
        'process.exit(23);',
        '',
      ].join('\n'),
    },
  });
  const manifestPath = path.join(fixture.controlRoot, '.relay', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.acceptance = { ...manifest.acceptance, commands: [command] };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: createSyntheticExecutionFence,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'keep the trusted candidate failure code',
    requestId: 'finalize-candidate-output-code-spoof',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.status, 'paused', JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_command_failed', JSON.stringify(receipt));
  assert.match(receipt.error.message, /\[relay-code:publish_failed\]/);
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'paused');
  assert.equal(state.finalize.lastError.code, 'candidate_command_failed');
  const cancelled = await finalizer.cancel(fixture.runId);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal((await fixture.store.recover(fixture.runId)).state.finalize.status, 'cancelled');
});

test('candidate_same_group_descendant_blocks_publication', async () => {
  const descendantRoot = tempRoot('candidate-same-group-descendant-sentinel');
  const readyPath = path.join(descendantRoot, 'ready.json');
  const sentinelPath = path.join(
    descendantRoot,
    'survived.json',
  );
  const fixture = await setupManagedRun('candidate-same-group-descendant', {
    acceptance: 'test:node scripts/candidate-same-group-descendant.mjs --fixture',
    files: {
      'src/result.txt': 'a successful parent must not hide a same-group descendant\n',
      'scripts/candidate-same-group-descendant.mjs': [
        "import { spawn } from 'node:child_process';",
        "import { existsSync } from 'node:fs';",
        '',
        `const readyPath = ${JSON.stringify(readyPath)};`,
        `const sentinelPath = ${JSON.stringify(sentinelPath)};`,
        'const source = [',
        '  "const fs = require(\'node:fs\');",',
        '  `fs.writeFileSync(${JSON.stringify(readyPath)}, \'ready\');`,',
        '  `setTimeout(() => fs.writeFileSync(${JSON.stringify(sentinelPath)}, \'survived\'), 1000);`,',
        '].join("\\n");',
        'const descendant = spawn(process.execPath, ["-e", source], {',
        '  cwd: process.cwd(),',
        "  stdio: 'ignore',",
        '});',
        'descendant.unref();',
        'const deadline = Date.now() + 2000;',
        'while (!existsSync(readyPath) && Date.now() < deadline) {',
        '  await new Promise((resolve) => setTimeout(resolve, 20));',
        '}',
        'if (!existsSync(readyPath)) process.exit(2);',
        'console.log(`candidate same-group descendant pid=${descendant.pid}`);',
        '',
      ].join('\n'),
    },
  });
  const manifestPath = path.join(
    fixture.controlRoot,
    '.relay',
    'manifest.json',
  );
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.acceptance = {
    ...(manifest.acceptance || {}),
    commands: ['node scripts/candidate-same-group-descendant.mjs --fixture'],
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: createSyntheticExecutionFence,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject a candidate that leaves a same-group descendant',
    requestId: 'finalize-candidate-same-group-descendant',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  await new Promise((resolve) => setTimeout(resolve, 1_300));

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.status, 'paused', JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_command_failed', JSON.stringify(receipt));
  assert.match(receipt.error.message, /process-group|process|descendant|进程/i);
  assert.equal(
    existsSync(readyPath),
    true,
    `same-group descendant did not prove it started: ${JSON.stringify(receipt)}`,
  );
  assert.equal(existsSync(sentinelPath), false, 'same-group descendant survived acceptance');
});

test('candidate_process_group_containment_fails_closed_on_windows', async () => {
  const root = tempRoot('candidate-process-tree-windows');
  const scriptPath = path.join(root, 'candidate-exits-cleanly.mjs');
  const startedPath = path.join(root, 'started.json');
  writeFileSync(
    scriptPath,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(startedPath)}, 'started');\n`,
    'utf8',
  );

  const result = await __runAcceptanceForTest.runCandidateCmd(
    process.execPath,
    [scriptPath],
    root,
    5_000,
    {
      platform: 'win32',
    },
  );

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(existsSync(startedPath), false, 'Windows simulation started the candidate command');
  assert.match(result.out, /Windows.*(?:verify|contain|reap)|(?:verify|contain|reap).*Windows/i);
});

test('candidate_acceptance_rejects_credential_shaped_snapshot_before_launch', async () => {
  const observationPath = path.join(
    tempRoot('candidate-credential-shape-observation'),
    'observed.jsonl',
  );
  const fixture = await setupManagedRun('candidate-credential-shape', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      '.env.fixture': 'synthetic placeholder only\n',
      'src/result.txt': 'must not publish with a credential-shaped input\n',
      'scripts/acceptance.mjs': acceptanceObservationSource(
        'acceptance',
        observationPath,
      ),
    },
  });
  git(fixture.executionRoot, 'add', '-f', '--', '.env.fixture');
  git(
    fixture.executionRoot,
    'commit',
    '-m',
    'fixture: commit credential-shaped snapshot input',
  );
  const manifestPath = path.join(fixture.controlRoot, '.relay', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.allowedTopLevel = [
    ...new Set([...(manifest.allowedTopLevel || []), '.env.fixture']),
  ];
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  let fenceCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: async (input) => {
      fenceCalls += 1;
      return createSyntheticExecutionFence(input);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject a credential-shaped candidate snapshot',
    requestId: 'finalize-candidate-credential-shape',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_environment_unsafe', JSON.stringify(receipt));
  assert.equal(fenceCalls, 0);
  assert.equal(existsSync(observationPath), false);
});

test('completed_finalize_retry_recovers_candidate_worktree_cleanup', async () => {
  const fixture = await setupResultRun('candidate-cleanup-recovery');
  let candidateRoot = null;
  let firstSession = true;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      if (firstSession) {
        firstSession = false;
        candidateRoot = internal.finalize.acceptanceRoot;
        git(fixture.controlRoot, 'worktree', 'lock', candidateRoot);
      }
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('candidate cleanup recovery result') }],
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  };
  const first = await finalizer.finalize(request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.ok(
    first.details.cleanupDiagnostics?.some(
      (diagnostic) => diagnostic.code === 'candidate_cleanup_failed',
    ),
    JSON.stringify(first.details),
  );
  assert.equal(existsSync(candidateRoot), true);

  git(fixture.controlRoot, 'worktree', 'unlock', candidateRoot);
  const replay = await finalizer.finalize(request);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.status, 'completed', JSON.stringify(replay));
  assert.equal(existsSync(candidateRoot), false);
  assert.equal(
    git(fixture.controlRoot, 'worktree', 'list', '--porcelain')
      .includes(candidateRoot),
    false,
  );
});

test('candidate_acceptance_cleanup_failure_blocks_publication', async () => {
  const observationPath = path.join(
    tempRoot('candidate-cleanup-observation'),
    'observed.jsonl',
  );
  const fixture = await setupManagedRun('candidate-cleanup-failure', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish after cleanup failure\n',
      'scripts/acceptance.mjs': acceptanceObservationSource(
        'acceptance',
        observationPath,
      ),
    },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory: createSyntheticExecutionFence,
    acceptanceWorkspaceCleanup: async () => {
      throw new Error('fixture acceptance cleanup failure');
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject publication after acceptance cleanup failure',
    requestId: 'finalize-candidate-cleanup-failure',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const tasksBefore = readFileSync(
    path.join(fixture.controlRoot, 'TASKS.md'),
    'utf8',
  );

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(
    receipt.code,
    'candidate_acceptance_cleanup_failed',
    JSON.stringify(receipt),
  );
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    tasksBefore,
  );
});

test('candidate_acceptance_uses_private_fenced_copy_and_scrubbed_environment', async () => {
  const observationPath = path.join(
    tempRoot('fenced-candidate-positive-observation'),
    'observed.jsonl',
  );
  const fixture = await setupManagedRun('fenced-candidate-positive', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'package.json': `${JSON.stringify({
        private: true,
        scripts: {
          pretest: 'node scripts/formatter.mjs',
          test: 'node scripts/project-test.mjs',
        },
      }, null, 2)}\n`,
      'src/result.txt': 'publish only after private fenced acceptance\n',
      'scripts/acceptance.mjs': acceptanceObservationSource(
        'acceptance',
        observationPath,
        {
          spawnChild: true,
          writeFreshInput: true,
        },
      ),
      'scripts/formatter.mjs': acceptanceObservationSource(
        'formatter',
        observationPath,
        { checkFreshInput: true },
      ),
      'scripts/project-test.mjs': acceptanceObservationSource(
        'project-test',
        observationPath,
        {
          checkFreshInput: true,
          spawnChild: true,
        },
      ),
    },
  });
  const fenceInputs = [];
  const controlRootReal = await realpath(fixture.controlRoot);
  const executionRootReal = await realpath(fixture.executionRoot);
  const executionFenceFactory = async (input) => {
    fenceInputs.push({
      ...input,
      workspaceRoot: await realpath(input.workspaceRoot),
      tempRoot: await realpath(input.tempRoot),
    });
    return createSyntheticExecutionFence(input);
  };
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    executionFenceFactory,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish through private fenced acceptance',
    requestId: 'finalize-private-fenced-acceptance',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const previousCredential = process.env.RELAY_T088_FAKE_CREDENTIAL;
  process.env.RELAY_T088_FAKE_CREDENTIAL = 'fixture-only-secret';
  let receipt;
  try {
    receipt = await finalizer.finalize({
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: sha256('evidence'),
      ...finalizeRequest,
    });
  } finally {
    if (previousCredential === undefined) {
      delete process.env.RELAY_T088_FAKE_CREDENTIAL;
    } else {
      process.env.RELAY_T088_FAKE_CREDENTIAL = previousCredential;
    }
  }

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  assert.equal(fenceInputs.length, 2, JSON.stringify(fenceInputs));
  assert.equal(new Set(fenceInputs.map((item) => item.workspaceRoot)).size, 2);
  for (const fenceInput of fenceInputs) {
    assert.notEqual(fenceInput.workspaceRoot, fixture.controlRoot);
    assert.notEqual(fenceInput.workspaceRoot, fixture.executionRoot);
    assert.equal(fenceInput.workspaceRoot.includes(`${path.sep}.relay${path.sep}`), false);
    assert.ok(fenceInput.writeScope.includes('*'), JSON.stringify(fenceInput));
    assert.ok(fenceInput.writeScope.includes('scripts/**'), JSON.stringify(fenceInput));
    assert.ok(fenceInput.writeScope.includes('src/**'), JSON.stringify(fenceInput));
    assert.equal(fenceInput.network, false);
    assert.equal(fenceInput.networkPolicy, 'denied');
    assert.ok(fenceInput.denyReadRoots.includes(controlRootReal));
    assert.ok(fenceInput.denyReadRoots.includes(executionRootReal));
  }

  const observations = observationKinds(observationPath);
  assert.deepEqual(
    observations.map((item) => item.kind),
    ['acceptance', 'acceptance-child', 'formatter', 'project-test', 'project-test-child'],
  );
  for (const observation of observations) {
    assert.equal(observation.leakedCredential, false, JSON.stringify(observation));
    assert.equal(observation.hasNodeModules, false, JSON.stringify(observation));
    const fenceInput = fenceInputs.find((item) => item.workspaceRoot === observation.cwd);
    assert.ok(fenceInput, JSON.stringify({ observation, fenceInputs }));
    assert.ok(
      observation.tmpdir === fenceInput.tempRoot
      || observation.tmpdir.startsWith(`${fenceInput.tempRoot}${path.sep}`),
      JSON.stringify({ observation, fenceInput }),
    );
    assert.notEqual(observation.home, os.homedir());
    assert.ok(
      observation.home === fenceInput.tempRoot
      || observation.home.startsWith(`${fenceInput.tempRoot}${path.sep}`),
      JSON.stringify({ observation, fenceInput }),
    );
  }
  assert.equal(
    observations.find((item) => item.kind === 'formatter')?.freshInput,
    true,
    JSON.stringify(observations),
  );
  assert.equal(
    observations.find((item) => item.kind === 'project-test')?.freshInput,
    true,
    JSON.stringify(observations),
  );
  assert.equal(
    existsSync(path.join(fixture.executionRoot, 'candidate-local.txt')),
    false,
  );
  assert.equal(
    existsSync(path.join(fixture.controlRoot, 'candidate-local.txt')),
    false,
  );
});

test('candidate_exact_whitelisted_npm_test_uses_staged_runtime', requiresCandidateSandbox, async () => {
  let runtimeOutput = '';
  const fixture = await setupManagedRun('candidate-whitelisted-npm-runtime', {
    acceptance: 'test:npm test',
    files: {
      'package.json': `${JSON.stringify({
        private: true,
        scripts: {
          test: 'node scripts/candidate-npm-runtime.mjs',
        },
      }, null, 2)}\n`,
      'src/result.txt': 'publish only after the exact whitelisted npm test entry\n',
      'scripts/candidate-npm-runtime.mjs': [
        "import { appendFileSync } from 'node:fs';",
        '',
        'const observation = {',
        '  cwd: process.cwd(),',
        "  lifecycle: process.env.npm_lifecycle_event || null,",
        "  npmExecPath: process.env.npm_execpath || null,",
        "  tmpdir: process.env.TMPDIR || null,",
        '};',
        "appendFileSync('candidate-npm-runtime.jsonl', `${JSON.stringify(observation)}\\n`, 'utf8');",
        '',
      ].join('\n'),
    },
  });
  const manifestPath = path.join(
    fixture.controlRoot,
    '.relay',
    'manifest.json',
  );
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.acceptance = {
    ...(manifest.acceptance || {}),
    commands: ['npm test'],
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
    acceptanceWorkspaceCleanup: async (baseRoot, options) => {
      const observationPath = path.join(
        baseRoot,
        'workspace',
        'candidate-npm-runtime.jsonl',
      );
      if (existsSync(observationPath)) {
        runtimeOutput += readFileSync(observationPath, 'utf8');
      }
      await rm(baseRoot, options);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish the exact whitelisted npm test entry',
    requestId: 'finalize-candidate-whitelisted-npm-runtime',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed');
  const observations = runtimeOutput
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(observations.length, 2, runtimeOutput);
  for (const observation of observations) {
    assert.equal(observation.lifecycle, 'test', runtimeOutput);
    assert.ok(
      typeof observation.tmpdir === 'string'
      && path.isAbsolute(observation.tmpdir),
      runtimeOutput,
    );
    const expectedRuntimeRoot = path.join(
      observation.tmpdir,
      'relay-candidate-runtime',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    assert.equal(observation.npmExecPath, expectedRuntimeRoot, runtimeOutput);
  }
});

test('candidate_root_symlink_component_is_rejected', async (t) => {
  const fixture = await setupManagedRun('candidate-root-component', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate root component fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let sessionCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject an unsafe candidate root component',
    requestId: 'finalize-candidate-root-component',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  const overlongRun = await finalizer.finalize({
    runId: `run-${'x'.repeat(300)}`,
    finalizeId: 'safe-finalize-id',
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(overlongRun.status, 'rejected', JSON.stringify(overlongRun));
  assert.equal(overlongRun.code, 'invalid_request', JSON.stringify(overlongRun));
  const reservedFinalize = await finalizer.finalize({
    runId: fixture.runId,
    finalizeId: 'CON',
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(reservedFinalize.status, 'rejected', JSON.stringify(reservedFinalize));
  assert.equal(reservedFinalize.code, 'invalid_request', JSON.stringify(reservedFinalize));

  const outsideRoot = tempRoot('candidate-root-component-outside');
  const finalizePath = path.join(
    fixture.controlRoot,
    '.relay',
    'collab',
    fixture.runId,
    'finalize',
  );
  mkdirSync(path.dirname(finalizePath), { recursive: true });
  rmSync(finalizePath, { recursive: true, force: true });
  let fixtureKind = 'directory-link';
  try {
    symlinkSync(
      outsideRoot,
      finalizePath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (!['EACCES', 'ENOSYS', 'EPERM', 'UNKNOWN'].includes(error?.code)) throw error;
    fixtureKind = 'non-directory-component';
    writeFileSync(finalizePath, 'harmless non-directory fixture\n', 'utf8');
    t.diagnostic('directory links are unavailable; using a non-directory component');
  }
  const outsideBefore = readdirSync(outsideRoot);

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal((await fixture.store.recover(fixture.runId)).state.finalize.status, 'paused');
  assert.equal(receipt.status, 'paused', JSON.stringify(receipt));
  assert.equal(receipt.code, 'symlink_escape', JSON.stringify(receipt));
  assert.equal(sessionCalls, 0);
  assert.deepEqual(
    readdirSync(outsideRoot),
    outsideBefore,
    `candidate materialization changed the local fixture (${fixtureKind})`,
  );
  assert.equal(existsSync(finalizePath), true);
});

test('candidate_leaf_sentinel_is_rejected_before_mutation', async () => {
  const fixture = await setupManagedRun('candidate-leaf-sentinel', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate leaf fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let sessionCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject an existing candidate leaf',
    requestId: 'finalize-candidate-leaf-sentinel',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const paths = pendingFinalizePaths(fixture);
  mkdirSync(paths.finalizeRoot, { recursive: true });
  writeFileSync(
    paths.candidateRoot,
    'ordinary candidate leaf sentinel\n',
    'utf8',
  );
  const entriesBefore = readdirSync(paths.finalizeRoot).sort();

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal((await fixture.store.recover(fixture.runId)).state.finalize.status, 'paused');
  assert.equal(receipt.status, 'paused', JSON.stringify(receipt));
  assert.equal(receipt.code, 'symlink_escape', JSON.stringify(receipt));
  assert.equal(sessionCalls, 0);
  assert.equal(
    readFileSync(paths.candidateRoot, 'utf8'),
    'ordinary candidate leaf sentinel\n',
  );
  assert.deepEqual(readdirSync(paths.finalizeRoot).sort(), entriesBefore);
});

test('candidate_git_uses_fresh_empty_hooks_and_preserves_legacy', async () => {
  const fixture = await setupManagedRun('candidate-hooks-fresh', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate fresh hooks fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let sessionCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      sessionCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'use fresh candidate hooks and preserve legacy data',
    requestId: 'finalize-candidate-hooks-fresh',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const paths = pendingFinalizePaths(fixture);
  mkdirSync(paths.legacyHooksRoot, { recursive: true });
  const sentinelPath = path.join(paths.legacyHooksRoot, 'ordinary-sentinel.txt');
  writeFileSync(sentinelPath, 'ordinary hooks sentinel\n', 'utf8');
  const tracePath = path.join(tempRoot('candidate-hooks-trace'), 'git-trace.jsonl');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = tracePath;
  let receipt;
  try {
    receipt = await finalizer.finalize({
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: sha256('evidence'),
      ...finalizeRequest,
    });
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  assert.equal(sessionCalls, 1);
  assert.equal(readFileSync(sentinelPath, 'utf8'), 'ordinary hooks sentinel\n');
  assert.equal(existsSync(paths.candidateRoot), false);
  const hookCommands = readFileSync(tracePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === 'start' && Array.isArray(event.argv))
    .map((event) => event.argv)
    .filter((argv) => {
      const hooks = argv.filter((argument) => (
        typeof argument === 'string'
        && argument.startsWith('core.hooksPath=')
      ));
      return hooks.at(-1)?.startsWith(
        `core.hooksPath=${paths.finalizeRoot}${path.sep}`,
      );
    });
  const hookPaths = hookCommands.map((argv) => (
    argv.findLast((argument) => (
      typeof argument === 'string'
      && argument.startsWith('core.hooksPath=')
    ))
      .slice('core.hooksPath='.length)
  ));
  const worktreeCommands = hookCommands.map((argv) => {
    const index = argv.indexOf('worktree');
    return index < 0 ? null : argv[index + 1];
  });
  assert.ok(hookPaths.length >= 2, `expected candidate Git commands with hooks paths: ${JSON.stringify(hookPaths)}`);
  assert.ok(worktreeCommands.includes('add'), JSON.stringify(worktreeCommands));
  assert.ok(worktreeCommands.includes('remove'), JSON.stringify(worktreeCommands));
  assert.equal(
    new Set(hookPaths).size,
    hookPaths.length,
    JSON.stringify({ hookPaths, worktreeCommands }),
  );
  for (const hookPath of hookPaths) {
    assert.equal(path.dirname(hookPath), paths.finalizeRoot);
    assert.match(path.basename(hookPath), /^\.candidate-hooks-/);
    assert.notEqual(path.resolve(hookPath), path.resolve(paths.legacyHooksRoot));
    assert.equal(existsSync(hookPath), false);
  }
  assert.deepEqual(
    readdirSync(paths.finalizeRoot).filter((entry) => entry.startsWith('.candidate-hooks-')),
    [],
  );
});

test('candidate_git_hooks_cleanup_retries_transient_failures', async () => {
  const fixture = await setupManagedRun('candidate-hooks-retry', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate hooks retry fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let cleanupAttempts = 0;
  const failedOnce = new Set();
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    hooksCleanup: async (target) => {
      cleanupAttempts += 1;
      if (!failedOnce.has(target)) {
        failedOnce.add(target);
        throw Object.assign(new Error('transient hooks cleanup failure'), {
          code: 'EBUSY',
        });
      }
      await rmdirPromise(target);
    },
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'retry transient hooks cleanup failures',
    requestId: 'finalize-candidate-hooks-retry',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const paths = pendingFinalizePaths(fixture);
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  assert.equal(receipt.details.cleanupDiagnostics, undefined);
  assert.ok(cleanupAttempts >= 4, JSON.stringify({ cleanupAttempts }));
  assert.deepEqual(
    readdirSync(paths.finalizeRoot).filter((entry) => entry.startsWith('.candidate-hooks-')),
    [],
  );
});

test('candidate_git_hooks_cleanup_failure_is_bounded_and_reported', async () => {
  const fixture = await setupManagedRun('candidate-hooks-cleanup-failure', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate hooks cleanup failure fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let cleanupAttempts = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    hooksCleanup: async () => {
      cleanupAttempts += 1;
      throw Object.assign(new Error('simulated hooks cleanup failure'), {
        code: 'EPERM',
      });
    },
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'report persistent hooks cleanup failures without losing the receipt',
    requestId: 'finalize-candidate-hooks-cleanup-failure',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  const diagnostics = receipt.details.cleanupDiagnostics;
  assert.ok(Array.isArray(diagnostics) && diagnostics.length >= 1, JSON.stringify(receipt));
  assert.ok(diagnostics.length <= 8, JSON.stringify(diagnostics));
  assert.ok(cleanupAttempts >= 3, JSON.stringify({ cleanupAttempts }));
  const commands = diagnostics.map((diagnostic) => diagnostic.command);
  assert.ok(commands.includes('worktree add'), JSON.stringify(diagnostics));
  assert.ok(commands.includes('worktree remove'), JSON.stringify(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.code, 'candidate_hooks_cleanup_failed');
    assert.equal(diagnostic.attempts, 3);
    assert.equal(diagnostic.errorCode, 'EPERM');
    assert.match(diagnostic.message, /simulated hooks cleanup failure/);
    assert.ok(
      ['worktree add', 'worktree remove'].includes(diagnostic.command),
      JSON.stringify(diagnostic),
    );
  }
});

test('candidate_git_hooks_cleanup_failure_on_worktree_remove_is_reported', async () => {
  const fixture = await setupManagedRun('candidate-hooks-remove-failure', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'candidate worktree-remove hooks cleanup failure fixture\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  let cleanupCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    hooksCleanup: async (target) => {
      cleanupCalls += 1;
      if (cleanupCalls === 1) {
        await rmdirPromise(target);
        return;
      }
      throw Object.assign(
        new Error('simulated worktree remove hooks cleanup failure'),
        { code: 'EPERM' },
      );
    },
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'report hooks cleanup failure from the final worktree remove',
    requestId: 'finalize-candidate-hooks-remove-failure',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
  const diagnostics = receipt.details.cleanupDiagnostics;
  assert.ok(Array.isArray(diagnostics) && diagnostics.length >= 1, JSON.stringify(receipt));
  assert.ok(diagnostics.length <= 8, JSON.stringify(diagnostics));
  assert.ok(cleanupCalls >= 4, JSON.stringify({ cleanupCalls }));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.code, 'candidate_hooks_cleanup_failed');
    assert.equal(diagnostic.command, 'worktree remove');
    assert.equal(diagnostic.attempts, 3);
    assert.equal(diagnostic.errorCode, 'EPERM');
    assert.match(diagnostic.message, /simulated worktree remove hooks cleanup failure/);
  }
});

test('git_object_format_round_trip', async (t) => {
  const identity = new Map([
    ['sha1', { digest: 'sha1', width: 40 }],
    ['sha256', { digest: 'sha256', width: 64 }],
  ]);

  for (const [objectFormat, shape] of identity) {
    {
      let fixture;
      try {
        fixture = await setupResultRun(`git-object-format-${objectFormat}`, {
          runId: `run-git-object-format-${objectFormat}`,
          objectFormat,
        });
      } catch (error) {
        if (objectFormat === 'sha256' && /object-format|unknown option|unknown hash/i.test(String(error))) {
          t.diagnostic(`Git cannot create a SHA-256 repository: ${error.message}`);
          return;
        }
        throw error;
      }

      assert.equal(
        git(fixture.controlRoot, 'rev-parse', '--show-object-format'),
        objectFormat,
      );
      const baseSha = git(fixture.controlRoot, 'rev-parse', 'HEAD');
      assert.equal(baseSha.length, shape.width);

      const authority = createCollabTurnCaptureAuthority();
      const manager = createSyntheticFencedCollabWorktreeManager({
        controlRoot: fixture.controlRoot,
        captureAuthority: {
          mint: authority.mint,
          read: authority.read,
          verify: async (facts) => ({ ok: true, facts }),
        },
      });
      assert.equal(manager.ok, true, manager.message);
      const capturedFacts = {
        runId: fixture.runId,
        nodeId: 'capture-node',
        turnId: 'turn-object-format',
        grantVersion: 1,
        baseSha,
        executionRoot: fixture.controlRoot,
        executionBranch: 'main',
        planRevision: 1,
        nodeRevision: 1,
        attempt: 1,
        inputSnapshot: { planRevision: 1 },
        resultId: 'result-object-format',
        resultDigest: sha256(`result-${objectFormat}`),
      };
      const capability = authority.mint(capturedFacts);
      const writer = await manager.manager.createWriterWorktree({
        runId: fixture.runId,
        nodeId: capturedFacts.nodeId,
        baseSha,
        expectedBranch: 'main',
        expectedHead: baseSha,
        writeScope: ['src/**'],
        inputRefs: [],
        dependencies: [],
        environment: {},
        gitInputs: [],
        adapterId: 'synthetic',
      });
      assert.equal(writer.ok, true, JSON.stringify(writer));
      mkdirSync(path.join(writer.worktree.path, 'src'), { recursive: true });
      writeFileSync(
        path.join(writer.worktree.path, 'src', 'captured.txt'),
        `captured on ${objectFormat}\n`,
        'utf8',
      );
      const captured = await manager.manager.captureTurnOutput({ capability });
      assert.equal(captured.ok, true, JSON.stringify(captured));
      assert.match(captured.resolvedTree, new RegExp(`^[0-9a-f]{${shape.width}}$`));
      execFileSync('git', [
        '-C',
        fixture.controlRoot,
        'cat-file',
        '-e',
        captured.resolvedTree,
      ]);

      mkdirSync(path.join(fixture.controlRoot, 'src'), { recursive: true });
      writeFileSync(
        path.join(fixture.controlRoot, 'src', 'result.txt'),
        `published on ${objectFormat}\n`,
        'utf8',
      );
      git(fixture.controlRoot, 'add', 'src/result.txt');
      git(
        fixture.controlRoot,
        'commit',
        '-m',
        `T901 完成 · ${objectFormat} object round trip`,
      );
      const codeSha = git(fixture.controlRoot, 'rev-parse', 'HEAD');
      assert.equal(codeSha.length, shape.width);
      const blobSha = git(
        fixture.controlRoot,
        'rev-parse',
        `${codeSha}:src/result.txt`,
      );
      const treeSha = git(fixture.controlRoot, 'rev-parse', `${codeSha}^{tree}`);
      const parentSha = git(fixture.controlRoot, 'rev-parse', `${codeSha}^`);
      const publishedBytes = Buffer.from(`published on ${objectFormat}\n`, 'utf8');
      const independentlyHashedBlob = createHash(shape.digest)
        .update(`blob ${publishedBytes.length}\0`)
        .update(publishedBytes)
        .digest('hex');
      assert.equal(blobSha, independentlyHashedBlob);
      assert.equal(blobSha.length, shape.width);
      assert.equal(treeSha.length, shape.width);
      assert.equal(parentSha, baseSha);

      const derived = await deriveFacts({
        executionRoot: fixture.controlRoot,
        managed: true,
        baseSha,
        statusPaths: ['src/result.txt'],
        verifyResults: [],
        acceptance: null,
        branch: 'main',
        codeSha,
      });
      const parsed = parseFactLine(formatFactLine(derived));
      assert.ok(parsed, formatFactLine(derived));
      assert.equal(parsed.base, baseSha);
      assert.equal(parsed.sha, codeSha);
      const stats = await recomputeCommitStats(fixture.controlRoot, parsed, {
        isRepo: true,
        registryBaseSha: baseSha,
        taskId: 'T901',
        codeSha,
      });
      assert.ok(stats, 'facts must independently recompute the exact repository range');
      assert.equal(stats.base, baseSha);
      assert.equal(stats.sha, codeSha);
      assert.equal(stats.files, 1);

      const finalizer = new CollabFinalizer({
        controlRoot: fixture.controlRoot,
        store: fixture.store,
        sessionEnd: async (args, internal) => fakePublishResult(args, internal, {
          controlSha: '2'.repeat(shape.width),
        }),
      });
      await freezeAndConfirm({
        finalizer,
        store: fixture.store,
        controlRoot: fixture.controlRoot,
        runId: fixture.runId,
        finalizeRequest: fixture.finalizeRequest,
        evidenceDigest: fixture.evidenceDigest,
        resultRefs: [{ digest: sha256(`published-${objectFormat}`) }],
      });
      const receipt = await finalizer.finalize({
        runId: fixture.runId,
        candidateId: 'candidate-1',
        evidenceDigest: fixture.evidenceDigest,
        ...fixture.finalizeRequest,
      });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.details.published.controlSha.length, shape.width);
    }
  }
  await finalizeFixtureCreatesMainOffline();
});

const finalizeFixtureCreatesMainOffline = async () => {
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  try {
    const root = await initRepository('offline-main');
    assert.equal(git(root, 'branch', '--show-current'), 'main');
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
};

test('capture_and_finalize_ignore_replacement_objects', async () => {
  await assertTemporaryRootCleanupContract();
  const fixture = await setupManagedRun('replacement-isolation');
  writeFileSync(path.join(fixture.controlRoot, 'README.md'), '# fixture\n', 'utf8');
  literalGit(fixture.controlRoot, 'add', 'README.md');
  literalGit(fixture.controlRoot, 'commit', '-m', 'fixture control readme');
  writeFileSync(path.join(fixture.executionRoot, 'README.md'), '# fixture\n', 'utf8');
  literalGit(fixture.executionRoot, 'add', 'README.md');
  literalGit(fixture.executionRoot, 'commit', '-m', 'fixture execution readme');
  const executionHead = literalGit(fixture.executionRoot, 'rev-parse', 'HEAD');
  const originalExecutionReadme = literalGit(
    fixture.executionRoot,
    'rev-parse',
    `${executionHead}:README.md`,
  );

  writeFileSync(
    path.join(fixture.controlRoot, '.gitattributes'),
    'src/*.txt filter=evil\n',
    'utf8',
  );
  literalGit(fixture.controlRoot, 'add', '.gitattributes');
  literalGit(
    fixture.controlRoot,
    'commit',
    '-m',
    'fixture traced attributes',
  );
  const baseSha = literalGit(fixture.controlRoot, 'rev-parse', 'HEAD');
  const originalReadme = literalGit(
    fixture.controlRoot,
    'rev-parse',
    `${baseSha}:README.md`,
  );

  const alternateRoot = path.join(tempRoot('replacement-alternate'), 'checkout');
  literalGit(
    fixture.controlRoot,
    'worktree',
    'add',
    '--detach',
    alternateRoot,
    baseSha,
  );
  writeFileSync(
    path.join(alternateRoot, 'README.md'),
    '# replacement must stay ignored\n',
    'utf8',
  );
  literalGit(alternateRoot, 'add', 'README.md');
  literalGit(
    alternateRoot,
    'commit',
    '-m',
    'fixture replacement object',
  );
  const alternateCommit = literalGit(alternateRoot, 'rev-parse', 'HEAD');
  const alternateReadme = literalGit(
    alternateRoot,
    'rev-parse',
    'HEAD:README.md',
  );
  literalGit(fixture.controlRoot, 'worktree', 'remove', '--force', alternateRoot);
  assert.notEqual(originalReadme, alternateReadme);
  literalGit(fixture.controlRoot, 'replace', baseSha, alternateCommit);
  assert.equal(
    git(fixture.controlRoot, 'show', `${baseSha}:README.md`),
    '# replacement must stay ignored',
  );
  assert.equal(
    literalGit(fixture.controlRoot, 'show', `${baseSha}:README.md`),
    '# fixture',
  );

  const executionAlternateRoot = path.join(
    tempRoot('replacement-execution-alternate'),
    'checkout',
  );
  literalGit(
    fixture.executionRoot,
    'worktree',
    'add',
    '--detach',
    executionAlternateRoot,
    executionHead,
  );
  writeFileSync(
    path.join(executionAlternateRoot, 'README.md'),
    '# execution replacement must stay ignored\n',
    'utf8',
  );
  literalGit(executionAlternateRoot, 'add', 'README.md');
  literalGit(
    executionAlternateRoot,
    'commit',
    '-m',
    'fixture execution replacement object',
  );
  const executionAlternateCommit = literalGit(
    executionAlternateRoot,
    'rev-parse',
    'HEAD',
  );
  literalGit(
    fixture.executionRoot,
    'worktree',
    'remove',
    '--force',
    executionAlternateRoot,
  );
  literalGit(fixture.executionRoot, 'replace', executionHead, executionAlternateCommit);

  const traceRoot = tempRoot('replacement-untrusted-exec');
  const executedPath = path.join(traceRoot, 'executed.log');
  const hookRoot = path.join(traceRoot, 'hooks');
  mkdirSync(hookRoot, { recursive: true });
  const hookPath = path.join(hookRoot, 'post-checkout');
  writeFileSync(
    hookPath,
    `#!/bin/sh\nprintf 'hook\\n' >> ${JSON.stringify(executedPath)}\n`,
    'utf8',
  );
  chmodSync(hookPath, 0o755);
  const fsmonitorPath = path.join(traceRoot, 'fsmonitor.mjs');
  writeFileSync(
    fsmonitorPath,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(executedPath)}, 'fsmonitor\\n');\n`,
    'utf8',
  );
  const filterPath = path.join(traceRoot, 'filter.mjs');
  writeFileSync(
    filterPath,
    [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(executedPath)}, 'filter\\n');`,
      'process.stdin.pipe(process.stdout);',
      '',
    ].join('\n'),
    'utf8',
  );
  literalGit(fixture.controlRoot, 'config', 'core.hooksPath', hookRoot);
  literalGit(fixture.controlRoot, 'config', 'core.fsmonitor', `${process.execPath} ${fsmonitorPath}`);
  literalGit(fixture.controlRoot, 'config', 'filter.evil.clean', `${process.execPath} ${filterPath}`);
  literalGit(fixture.controlRoot, 'config', 'filter.evil.smudge', `${process.execPath} ${filterPath}`);
  literalGit(fixture.controlRoot, 'config', 'filter.evil.process', `${process.execPath} ${filterPath}`);
  literalGit(fixture.controlRoot, 'config', 'filter.evil.required', 'true');
  literalGit(fixture.controlRoot, 'config', 'submodule.recurse', 'true');

  const authority = createCollabTurnCaptureAuthority();
  const manager = createSyntheticFencedCollabWorktreeManager({
    controlRoot: fixture.controlRoot,
    captureAuthority: {
      mint: authority.mint,
      read: authority.read,
      verify: async (facts) => ({ ok: true, facts }),
    },
  });
  assert.equal(manager.ok, true, manager.message);
  const capturedFacts = {
    runId: fixture.runId,
    nodeId: 'replacement-capture',
    turnId: 'turn-replacement-capture',
    grantVersion: 1,
    baseSha,
    executionRoot: fixture.controlRoot,
    executionBranch: 'main',
    planRevision: 1,
    nodeRevision: 1,
    attempt: 1,
    inputSnapshot: { planRevision: 1 },
    resultId: 'result-replacement-capture',
    resultDigest: sha256('replacement-capture'),
  };
  const capability = authority.mint(capturedFacts);
  const writer = await manager.manager.createWriterWorktree({
    runId: fixture.runId,
    nodeId: capturedFacts.nodeId,
    baseSha,
    expectedBranch: 'main',
    expectedHead: baseSha,
    writeScope: ['src/**'],
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(writer.ok, true, JSON.stringify(writer));
  assert.equal(
    readFileSync(path.join(writer.worktree.path, 'README.md'), 'utf8'),
    '# fixture\n',
  );
  mkdirSync(path.join(writer.worktree.path, 'src'), { recursive: true });
  writeFileSync(
    path.join(writer.worktree.path, 'src', 'captured.txt'),
    'captured through replacement refs\n',
    'utf8',
  );
  const captured = await manager.manager.captureTurnOutput({ capability });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.deepEqual(captured.changedPaths, ['src/captured.txt']);
  const capturedTree = literalGit(
    fixture.controlRoot,
    'ls-tree',
    '-r',
    captured.resolvedTree,
  );
  assert.match(capturedTree, new RegExp(`100644 blob ${originalReadme}\\tREADME\\.md`));
  assert.doesNotMatch(capturedTree, new RegExp(alternateReadme));

  mkdirSync(path.join(fixture.executionRoot, 'src'), { recursive: true });
  writeFileSync(
    path.join(fixture.executionRoot, 'src', 'final.txt'),
    'final candidate through replacement refs\n',
    'utf8',
  );
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  const frozen = await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    artifactDigests: [],
    acceptanceDigest: sha256('acceptance'),
    resultRefs: [],
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const preparedTree = literalGit(
    fixture.controlRoot,
    'ls-tree',
    '-r',
    frozen.candidate.treeSha,
  );
  assert.match(preparedTree, new RegExp(`100644 blob ${originalExecutionReadme}\\tREADME\\.md`));
  assert.doesNotMatch(preparedTree, /execution replacement/);
  const confirmation = await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
  });
  assert.equal(confirmation.status, 'completed', JSON.stringify(confirmation));
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    model: fixture.model,
    summary: 'publish without replacement refs',
    requestId: 'finalize-replacement-isolation',
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.details.published.codeTreeSha, frozen.candidate.treeSha);

  mkdirSync(path.join(fixture.controlRoot, 'src'), { recursive: true });
  writeFileSync(
    path.join(fixture.controlRoot, 'src', 'fact.txt'),
    'facts also ignore replacement refs\n',
    'utf8',
  );
  literalGit(
    fixture.controlRoot,
    '-c',
    'filter.evil.clean=',
    '-c',
    'filter.evil.smudge=',
    '-c',
    'filter.evil.process=',
    '-c',
    'filter.evil.required=false',
    'add',
    'src/fact.txt',
  );
  literalGit(
    fixture.controlRoot,
    '-c',
    'filter.evil.clean=',
    '-c',
    'filter.evil.smudge=',
    '-c',
    'filter.evil.process=',
    '-c',
    'filter.evil.required=false',
    'commit',
    '-m',
    'T901 完成 · replacement-isolated facts',
  );
  const factHead = literalGit(fixture.controlRoot, 'rev-parse', 'HEAD');
  const derived = await deriveFacts({
    executionRoot: fixture.controlRoot,
    managed: true,
    baseSha,
    statusPaths: ['src/fact.txt'],
    verifyResults: [],
    acceptance: null,
    branch: 'main',
    codeSha: factHead,
  });
  assert.equal(derived.files, 1);
  assert.equal(
    existsSync(executedPath),
    false,
    `hooks, fsmonitor, and filters must stay inert: ${
      existsSync(executedPath) ? readFileSync(executedPath, 'utf8') : ''
    }`,
  );
});

test('result_workspace_release_uses_directory_cleanup', async () => {
  const root = await initRepository('result-workspace-release');
  const runId = 'run-result-workspace-release';
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const runRoot = path.join(root, '.relay', 'collab', runId);
  const makeResultRecord = (nodeId) => {
    const relative = `.relay/collab/${runId}/results/${nodeId}`;
    const absolute = path.join(root, ...relative.split('/'));
    const tempRoot = path.join(absolute, '.tmp');
    mkdirSync(tempRoot, { recursive: true });
    return {
      record: {
        runId,
        nodeId,
        mode: 'result',
        path: relative,
        absolutePath: absolute,
        baseSha,
        branch: null,
        writeScope: ['**'],
        inputRefs: [],
        dependencies: [],
        environment: {},
        gitInputs: [],
        adapterId: 'synthetic',
        localChangesFingerprint: sha256('fixture user state'),
        executionFence: {
          version: 1,
          verified: true,
          backend: 'sandbox-exec',
          workspaceRoot: absolute,
          writeScope: ['**'],
          tempRoot,
          userId: 'fixture-user',
          grantVersion: 1,
          network: false,
          networkPolicy: 'denied',
        },
        status: 'active',
        createdAt: new Date().toISOString(),
      },
      absolute,
    };
  };
  const releasable = makeResultRecord('node-release');
  const userOwned = makeResultRecord('node-user-content');
  const worktreesPath = path.join(runRoot, 'worktrees.json');
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(
    worktreesPath,
    `${JSON.stringify({
      version: 1,
      runId,
      worktrees: [releasable.record, userOwned.record],
    }, null, 2)}\n`,
    'utf8',
  );
  const userFile = path.join(userOwned.absolute, 'user-note.txt');
  writeFileSync(userFile, 'preserve this local user content\n', 'utf8');
  const rootSentinel = path.join(root, 'user-owned-root-file.txt');
  writeFileSync(rootSentinel, 'preserve this repository user content\n', 'utf8');
  const orphanPath = path.join(runRoot, 'results', 'node-without-record');
  mkdirSync(orphanPath, { recursive: true });
  const orphanFile = path.join(orphanPath, 'user-note.txt');
  writeFileSync(orphanFile, 'preserve this unregistered directory\n', 'utf8');

  const created = await createCollabWorktreeManager({
    controlRoot: root,
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  assert.equal(created.ok, true, created.message);
  assert.equal(
    git(root, 'worktree', 'list', '--porcelain').includes(`worktree ${releasable.absolute}`),
    false,
    'result workspace fixture must be a plain directory',
  );

  const preserved = await created.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-user-content',
  });
  assert.equal(preserved.ok, false, JSON.stringify(preserved));
  assert.equal(preserved.status, 'preserved', JSON.stringify(preserved));
  assert.equal(preserved.code, 'workspace_not_clean', JSON.stringify(preserved));
  assert.equal(readFileSync(userFile, 'utf8'), 'preserve this local user content\n');

  const released = await created.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-release',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.status, 'released', JSON.stringify(released));
  assert.equal(existsSync(releasable.absolute), false);
  assert.equal(readFileSync(rootSentinel, 'utf8'), 'preserve this repository user content\n');
  assert.equal(readFileSync(orphanFile, 'utf8'), 'preserve this unregistered directory\n');

  const unregistered = await created.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-without-record',
  });
  assert.equal(unregistered.ok, false, JSON.stringify(unregistered));
  assert.equal(unregistered.code, 'not_found', JSON.stringify(unregistered));
  assert.equal(readFileSync(orphanFile, 'utf8'), 'preserve this unregistered directory\n');

  const runtimeState = JSON.parse(readFileSync(worktreesPath, 'utf8'));
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === 'node-release').status,
    'released',
  );
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === 'node-user-content').status,
    'active',
  );

  const live = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: root,
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  assert.equal(live.ok, true, live.message);
  const emptyWorkspace = await live.manager.createResultWorkspace({
    runId,
    nodeId: 'node-live-empty',
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(emptyWorkspace.ok, true, JSON.stringify(emptyWorkspace));
  const emptyReleased = await live.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-live-empty',
  });
  assert.equal(emptyReleased.ok, true, JSON.stringify(emptyReleased));
  assert.equal(existsSync(emptyWorkspace.workspace.path), false);

  const writtenWorkspace = await live.manager.createResultWorkspace({
    runId,
    nodeId: 'node-live-written',
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(writtenWorkspace.ok, true, JSON.stringify(writtenWorkspace));
  const resultBytes = '{"status":"settled","value":42}\n';
  const resultPath = path.join(writtenWorkspace.workspace.path, 'result.json');
  writeFileSync(resultPath, resultBytes, 'utf8');
  const recorded = await live.manager.recordArtifact({
    runId,
    nodeId: 'node-live-written',
    turnId: 'turn-live-written',
    ref: { kind: 'file', path: 'result.json' },
    expectedSha256: sha256(resultBytes),
  });
  const fileArtifactBytesAvailable = recorded.ok;
  if (fileArtifactBytesAvailable) {
    const writtenReleased = await live.manager.releaseWriterWorktree({
      runId,
      nodeId: 'node-live-written',
    });
    assert.equal(writtenReleased.ok, false, JSON.stringify(writtenReleased));
    assert.equal(writtenReleased.status, 'preserved', JSON.stringify(writtenReleased));
    assert.equal(
      writtenReleased.code,
      'result_release_identity_unlink_unavailable',
      JSON.stringify(writtenReleased),
    );
    assert.deepEqual(writtenReleased.cleanup.preserved, [{
      path: 'result.json',
      reason: 'identity_bound_unlink_unavailable',
    }]);
    assert.equal(existsSync(writtenWorkspace.workspace.path), true);
    const verifiedDurable = await live.manager.verifyArtifact({
      runId,
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verifiedDurable.ok, true, JSON.stringify(verifiedDurable));
    assert.equal(verifiedDurable.actual, sha256(resultBytes));
  } else {
    assertFileArtifactCapabilityFailure(recorded);
    rmSync(resultPath);
  }

  const unknownWorkspace = await live.manager.createResultWorkspace({
    runId,
    nodeId: 'node-live-unknown',
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(unknownWorkspace.ok, true, JSON.stringify(unknownWorkspace));
  const unknownResultPath = path.join(unknownWorkspace.workspace.path, 'result.json');
  writeFileSync(unknownResultPath, resultBytes, 'utf8');
  const unknownRecorded = await live.manager.recordArtifact({
    runId,
    nodeId: 'node-live-unknown',
    turnId: 'turn-live-unknown',
    ref: { kind: 'file', path: 'result.json' },
    expectedSha256: sha256(resultBytes),
  });
  if (fileArtifactBytesAvailable) {
    assert.equal(unknownRecorded.ok, true, JSON.stringify(unknownRecorded));
  } else {
    assertFileArtifactCapabilityFailure(unknownRecorded);
    rmSync(unknownResultPath);
  }
  const userAddedPath = path.join(unknownWorkspace.workspace.path, 'user-note.txt');
  writeFileSync(userAddedPath, 'preserve live user content\n', 'utf8');
  const unknownReleased = await live.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-live-unknown',
  });
  assert.equal(unknownReleased.ok, false, JSON.stringify(unknownReleased));
  assert.equal(unknownReleased.status, 'preserved', JSON.stringify(unknownReleased));
  assert.equal(unknownReleased.code, 'workspace_not_clean', JSON.stringify(unknownReleased));
  assert.deepEqual(unknownReleased.details.preserved, [{
    path: 'user-note.txt',
    reason: 'unknown_content',
  }]);
  if (fileArtifactBytesAvailable) {
    assert.equal(readFileSync(unknownResultPath, 'utf8'), resultBytes);
  } else {
    assert.equal(existsSync(unknownResultPath), false);
  }
  assert.equal(readFileSync(userAddedPath, 'utf8'), 'preserve live user content\n');

  const legacyWorkspace = await live.manager.createResultWorkspace({
    runId,
    nodeId: 'node-live-legacy',
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(legacyWorkspace.ok, true, JSON.stringify(legacyWorkspace));
  const legacyResultPath = path.join(legacyWorkspace.workspace.path, 'legacy.json');
  writeFileSync(legacyResultPath, resultBytes, 'utf8');
  const legacyRecorded = await live.manager.recordArtifact({
    runId,
    nodeId: 'node-live-legacy',
    turnId: 'turn-live-legacy',
    ref: { kind: 'file', path: 'legacy.json' },
    expectedSha256: sha256(resultBytes),
  });
  if (fileArtifactBytesAvailable) {
    assert.equal(legacyRecorded.ok, true, JSON.stringify(legacyRecorded));
    const artifactsPath = path.join(runRoot, 'artifacts.json');
    const legacyArtifacts = JSON.parse(readFileSync(artifactsPath, 'utf8'));
    const persistedLegacy = legacyArtifacts.artifacts.find(
      (artifact) => artifact.artifactId === legacyRecorded.artifact.artifactId,
    );
    delete persistedLegacy.durableBytes;
    writeFileSync(artifactsPath, `${JSON.stringify(legacyArtifacts, null, 2)}\n`, 'utf8');
    const legacyReleased = await live.manager.releaseWriterWorktree({
      runId,
      nodeId: 'node-live-legacy',
    });
    assert.equal(legacyReleased.ok, false, JSON.stringify(legacyReleased));
    assert.equal(legacyReleased.status, 'preserved', JSON.stringify(legacyReleased));
    assert.equal(legacyReleased.code, 'artifact_referenced', JSON.stringify(legacyReleased));
    assert.deepEqual(legacyReleased.details.preserved, [{
      path: 'legacy.json',
      reason: 'artifact_referenced',
    }]);
    assert.equal(readFileSync(legacyResultPath, 'utf8'), resultBytes);
  } else {
    assertFileArtifactCapabilityFailure(legacyRecorded);
    rmSync(legacyResultPath);
  }
  await resultWorkspaceCreationPreservesReplacement();
  await resultWorkspaceCleanupPreservesReplacement();
});

const resultWorkspaceCreationPreservesReplacement = async () => {
  const root = await initRepository('result-create-race');
  const runId = 'run-result-create-race';
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const live = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: root,
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  const target = path.join(root, '.relay', 'collab', runId, 'results', 'node-create-race');
  const sentinel = path.join(target, 'replacement-sentinel.txt');
  let injected = false;
  const timer = setInterval(() => {
    if (injected || !existsSync(path.join(target, '.tmp'))) return;
    injected = true;
    renameSync(target, `${target}-original`);
    mkdirSync(target);
    writeFileSync(sentinel, 'replacement must survive\n', 'utf8');
    writeFileSync(path.join(root, 'late-user-change.txt'), 'force setup rollback\n', 'utf8');
  }, 1);
  let created;
  try {
    created = await live.manager.createResultWorkspace({
      runId,
      nodeId: 'node-create-race',
      writeScope: ['**'],
      baseSha,
      inputRefs: [],
      dependencies: [],
      environment: {},
      gitInputs: [],
      adapterId: 'synthetic',
    });
  } finally {
    clearInterval(timer);
  }
  assert.equal(injected, true);
  assert.equal(created.ok, false, JSON.stringify(created));
  assert.equal(readFileSync(sentinel, 'utf8'), 'replacement must survive\n');
};

const resultWorkspaceCleanupPreservesReplacement = async () => {
  const root = await initRepository('result-release-race');
  const runId = 'run-result-release-race';
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const live = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: root,
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  const created = await live.manager.createResultWorkspace({
    runId,
    nodeId: 'node-release-race',
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const resultBytes = 'outside registered result must survive\n';
  mkdirSync(path.join(created.workspace.path, 'artifacts'), { recursive: true });
  writeFileSync(path.join(created.workspace.path, 'artifacts', 'result.json'), resultBytes);
  const recorded = await live.manager.recordArtifact({
    runId,
    nodeId: 'node-release-race',
    turnId: 'turn-release-race',
    ref: { kind: 'file', path: 'artifacts/result.json' },
    expectedSha256: sha256(resultBytes),
  });
  if (!recorded.ok) {
    assertFileArtifactCapabilityFailure(recorded);
    return;
  }
  const outside = tempRoot('result-release-outside');
  const outsideResult = path.join(outside, 'result.json');
  writeFileSync(outsideResult, resultBytes, 'utf8');
  let deleteWindowReached = false;
  const released = await live.manager.releaseWriterWorktree({
    runId,
    nodeId: 'node-release-race',
    beforeResultWorkspaceDelete: async () => {
      deleteWindowReached = true;
      renameSync(
        path.join(created.workspace.path, 'artifacts'),
        path.join(created.workspace.path, 'original-artifacts'),
      );
      symlinkSync(outside, path.join(created.workspace.path, 'artifacts'), 'dir');
    },
  });
  assert.equal(deleteWindowReached, false, 'file cleanup must stop before any delete window');
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(
    released.code,
    'result_release_identity_unlink_unavailable',
    JSON.stringify(released),
  );
  assert.equal(
    readFileSync(path.join(created.workspace.path, 'artifacts', 'result.json'), 'utf8'),
    resultBytes,
  );
  assert.equal(readFileSync(outsideResult, 'utf8'), resultBytes);
};

test('result_workspace_release_never_enters_a_file_delete_window', async () => {
  const root = await initRepository('result-release-post-rescan');
  const runId = 'run-result-release-post-rescan';
  const nodeId = 'node-release-post-rescan';
  const baseSha = git(root, 'rev-parse', 'HEAD');
  const live = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: root,
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  const created = await live.manager.createResultWorkspace({
    runId,
    nodeId,
    writeScope: ['**'],
    baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(created.ok, true, JSON.stringify(created));

  const runRoot = path.join(root, '.relay', 'collab', runId);
  const artifactBytesRoot = path.join(runRoot, 'artifact-bytes');
  mkdirSync(artifactBytesRoot, { recursive: true });
  const artifacts = [];
  const artifactContents = new Map();
  for (let index = 0; index < 500; index += 1) {
    const suffix = String(index).padStart(3, '0');
    const artifactId = `artifact-${suffix}`;
    const relative = `artifacts/${artifactId}/result.txt`;
    const bytes = Buffer.from(`artifact ${suffix} must be cleaned only while owned\n`, 'utf8');
    const digest = sha256(bytes);
    const directory = path.dirname(path.join(
      created.workspace.path,
      ...relative.split('/'),
    ));
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(created.workspace.path, ...relative.split('/')), bytes);
    const durablePath = `.relay/collab/${runId}/artifact-bytes/${artifactId}.blob`;
    writeFileSync(path.join(root, ...durablePath.split('/')), bytes);
    artifactContents.set(artifactId, bytes.toString('utf8'));
    artifacts.push({
      runId,
      nodeId,
      turnId: `turn-${suffix}`,
      artifactId,
      ref: { kind: 'file', path: relative },
      sha256: digest,
      bytes: bytes.length,
      durableBytes: {
        version: 1,
        path: durablePath,
        bytes: bytes.length,
        sha256: digest,
      },
    });
  }
  writeFileSync(
    path.join(runRoot, 'artifacts.json'),
    `${JSON.stringify({ version: 1, runId, artifacts }, null, 2)}\n`,
    'utf8',
  );

  const targetId = 'artifact-400';
  const laterId = 'artifact-499';
  const outside = tempRoot('result-release-post-rescan-outside');
  const outsideVictim = path.join(outside, 'result.txt');
  const outsideBytes = 'outside victim must survive the post-rescan swap\n';
  writeFileSync(outsideVictim, outsideBytes, 'utf8');
  let injected = false;
  const released = await live.manager.releaseWriterWorktree({
    runId,
    nodeId,
    afterResultWorkspaceFileDelete: async ({ path: quarantinedPath, relative }) => {
      if (relative !== 'artifacts/artifact-000/result.txt') return;
      const target = path.join(quarantinedPath, 'artifacts', targetId);
      renameSync(target, `${target}-original`);
      symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
      injected = true;
    },
  });

  assert.equal(injected, false, 'file release must stop before the former delete window');
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(readFileSync(outsideVictim, 'utf8'), outsideBytes);
  assert.equal(
    released.code,
    'result_release_identity_unlink_unavailable',
    JSON.stringify(released),
  );
  assert.equal(
    readFileSync(
      path.join(created.workspace.path, 'artifacts', targetId, 'result.txt'),
      'utf8',
    ),
    artifactContents.get(targetId),
  );
  assert.equal(
    readFileSync(
      path.join(created.workspace.path, 'artifacts', laterId, 'result.txt'),
      'utf8',
    ),
    artifactContents.get(laterId),
  );
  const runtimeState = JSON.parse(readFileSync(path.join(runRoot, 'worktrees.json'), 'utf8'));
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === nodeId).status,
    'preserved',
  );
});

test('result_workspace_release_rejects_same_size_artifact_tampering_before_release', async () => {
  const setup = async ({ tag, nodeId }) => {
    const root = await initRepository(tag);
    const runId = `run-${tag}`;
    const baseSha = git(root, 'rev-parse', 'HEAD');
    const live = await createSyntheticFencedCollabWorktreeManager({
      controlRoot: root,
      resultReleaseCapability: createAnchoredResultReleaseCapability(),
    });
    const created = await live.manager.createResultWorkspace({
      runId,
      nodeId,
      writeScope: ['**'],
      baseSha,
      inputRefs: [],
      dependencies: [],
      environment: {},
      gitInputs: [],
      adapterId: 'synthetic',
    });
    assert.equal(created.ok, true, JSON.stringify(created));

    const runRoot = path.join(root, '.relay', 'collab', runId);
    mkdirSync(path.join(runRoot, 'artifact-bytes'), { recursive: true });
    const artifacts = [];
    const files = [];
    const suffix = '000';
    const artifactId = `artifact-${suffix}`;
    const relative = `artifacts/${artifactId}/result.txt`;
    const original = Buffer.from(`artifact ${suffix} safe result\n`, 'utf8');
    const tampered = Buffer.from(`artifact ${suffix} evil result\n`, 'utf8');
    assert.equal(tampered.length, original.length);
    const digest = sha256(original);
    const absolute = path.join(created.workspace.path, ...relative.split('/'));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, original);
    const durablePath = `.relay/collab/${runId}/artifact-bytes/${artifactId}.blob`;
    writeFileSync(path.join(root, ...durablePath.split('/')), original);
    artifacts.push({
      runId,
      nodeId,
      turnId: `turn-${suffix}`,
      artifactId,
      ref: { kind: 'file', path: relative },
      sha256: digest,
      bytes: original.length,
      durableBytes: {
        version: 1,
        path: durablePath,
        bytes: original.length,
        sha256: digest,
      },
    });
    files.push({ relative, original, tampered, absolute });
    writeFileSync(
      path.join(runRoot, 'artifacts.json'),
      `${JSON.stringify({ version: 1, runId, artifacts }, null, 2)}\n`,
      'utf8',
    );
    return {
      root,
      runId,
      nodeId,
      live,
      created,
      runRoot,
      files,
    };
  };

  const assertPreservedTamper = (fixture, target, released) => {
    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(released.code, 'artifact_hash_mismatch', JSON.stringify(released));
    assert.deepEqual(released.details?.preserved, [{
      path: target.relative,
      reason: 'artifact_hash_mismatch',
    }]);
    assert.deepEqual(readFileSync(target.absolute), target.tampered);
    const runtimeState = JSON.parse(
      readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
    );
    assert.equal(
      runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId).status,
      'active',
    );
  };

  const fixture = await setup({
    tag: 'result-same-size-before-release',
    nodeId: 'node-before-release',
  });
  const target = fixture.files[0];
  writeFileSync(target.absolute, target.tampered);
  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });
  assertPreservedTamper(fixture, target, released);
});

test('result_workspace_release_rejects_same_size_durable_tamper', async () => {
  const capability = createAnchoredResultReleaseCapability();
  const original = Buffer.from('safe durable result\n');
  const tampered = Buffer.from('evil durable result\n');
  assert.equal(tampered.length, original.length);
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-durable-same-size-tamper',
    nodeId: 'node-durable-same-size-tamper',
    original,
    resultReleaseCapability: capability,
  });
  writeFileSync(fixture.durableAbsolute, tampered);

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(released.code, 'artifact_hash_mismatch', JSON.stringify(released));
  assert.deepEqual(readFileSync(fixture.resultPath), original);
  assert.deepEqual(readFileSync(fixture.durableAbsolute), tampered);
  const runtimeState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId).status,
    'active',
  );
});

test('result_workspace_release_preserves_with_injected_unsupported_capability', async () => {
  const original = Buffer.from('injected release capability is unavailable\n');
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-injected-unsupported',
    nodeId: 'node-release-injected-unsupported',
    original,
    resultReleaseCapability: createUnsupportedResultReleaseCapability(),
  });

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(released.code, 'result_release_capability_unavailable', JSON.stringify(released));
  assert.equal(
    released.details?.reason,
    'fixture_identity_unlink_unavailable',
    JSON.stringify(released),
  );
  assert.equal(
    released.details?.capability,
    'linux_proc_fd_dirfd_release',
    JSON.stringify(released),
  );
  assert.deepEqual(readFileSync(fixture.resultPath), original);
  const runtimeState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId).status,
    'active',
  );
});

test(
  'result_workspace_release_default_linux_capability_preserves_without_identity_unlink',
  { skip: process.platform !== 'linux' ? 'Linux default capability only' : false },
  async () => {
    const original = Buffer.from('linux default release must not unlink a leaf\n');
    const fixture = await createManualResultArtifactFixture({
      tag: 'result-release-default-linux',
      nodeId: 'node-release-default-linux',
      original,
    });

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(
      released.code,
      'result_release_identity_unlink_unavailable',
      JSON.stringify(released),
    );
    assert.deepEqual(readFileSync(fixture.resultPath), original);
    const runtimeState = JSON.parse(
      readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
    );
    assert.equal(
      runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId).status,
      'preserved',
    );
  },
);

test(
  'result_workspace_release_default_macos_windows_preserves_before_delete',
  { skip: process.platform === 'linux' ? 'macOS/Windows default capability only' : false },
  async () => {
    const original = Buffer.from('unsupported platforms preserve before delete\n');
    const fixture = await createManualResultArtifactFixture({
      tag: 'result-release-default-unsupported-platform',
      nodeId: 'node-release-default-unsupported-platform',
      original,
    });

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(released.code, 'result_release_capability_unavailable', JSON.stringify(released));
    assert.deepEqual(readFileSync(fixture.resultPath), original);
  },
);

test('result_workspace_release_preserves_post_digest_leaf_replacement_without_unlink', async () => {
  const original = Buffer.from('same directory replacement must survive\n');
  let workspacePath = null;
  let descriptorCalls = 0;
  let replacementInode = null;
  let originalInode = null;
  const capability = createAnchoredResultReleaseCapability({
    onDescriptorPath({ logicalPath }) {
      if (
        workspacePath
        && logicalPath === path.join(workspacePath, 'artifacts', 'result.txt')
      ) {
        descriptorCalls += 1;
        if (descriptorCalls === 2) {
          originalInode = statSync(logicalPath).ino;
          renameSync(logicalPath, `${logicalPath}.opened`);
          writeFileSync(logicalPath, original);
          replacementInode = statSync(logicalPath).ino;
        }
      }
      return logicalPath;
    },
  });
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-post-digest-leaf-swap',
    nodeId: 'node-release-post-digest-leaf-swap',
    original,
    resultReleaseCapability: capability,
  });
  workspacePath = fixture.created.workspace.path;

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(descriptorCalls >= 2, true, 'post-digest descriptor check was not reached');
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(
    released.code,
    'result_release_identity_unlink_unavailable',
    JSON.stringify(released),
  );
  assert.equal(released.details?.terminal, true, JSON.stringify(released));
  assert.equal(released.retryable, false, JSON.stringify(released));
  assert.equal(released.recoveryRequired, true, JSON.stringify(released));
  assert.equal(capability.stats.unlinkedFiles, 0);
  assert.notEqual(originalInode, replacementInode);
  assert.deepEqual(readFileSync(fixture.resultPath), original);
  assert.deepEqual(readFileSync(`${fixture.resultPath}.opened`), original);

  const replayed = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });
  assert.equal(replayed.ok, false, JSON.stringify(replayed));
  assert.equal(replayed.status, 'preserved', JSON.stringify(replayed));
  assert.equal(
    replayed.code,
    'result_release_identity_unlink_unavailable',
    JSON.stringify(replayed),
  );
  assert.equal(replayed.details?.terminal, true, JSON.stringify(replayed));
  assert.equal(replayed.retryable, false, JSON.stringify(replayed));
  assert.equal(replayed.recoveryRequired, true, JSON.stringify(replayed));
  assert.deepEqual(replayed.cleanup, released.cleanup, JSON.stringify(replayed));
});

test('result_workspace_release_recreation_clears_terminal_release_metadata', async () => {
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-manual-remove-recreate',
    nodeId: 'node-release-manual-remove-recreate',
    resultReleaseCapability: createAnchoredResultReleaseCapability(),
  });
  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(
    released.code,
    'result_release_identity_unlink_unavailable',
    JSON.stringify(released),
  );
  const preservedState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  const preservedRecord = preservedState.worktrees.find(
    (entry) => entry.nodeId === fixture.nodeId,
  );
  assert.equal(preservedRecord.status, 'preserved', JSON.stringify(preservedRecord));
  assert.equal(typeof preservedRecord.release, 'object', JSON.stringify(preservedRecord));
  assert.equal(preservedRecord.release?.terminal, true, JSON.stringify(preservedRecord));

  rmSync(fixture.created.workspace.path, { recursive: true, force: true });
  const recreated = await fixture.live.manager.createResultWorkspace({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
    writeScope: ['**'],
    baseSha: fixture.baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
  });
  assert.equal(recreated.ok, true, JSON.stringify(recreated));
  assert.equal(recreated.workspace?.status, 'active', JSON.stringify(recreated));

  const recreatedState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  const recreatedRecord = recreatedState.worktrees.find(
    (entry) => entry.nodeId === fixture.nodeId,
  );
  assert.equal(recreatedRecord.status, 'active', JSON.stringify(recreatedRecord));
  for (const field of ['release', 'releaseCleanup', 'releaseIntent', 'releasedAt']) {
    assert.equal(
      Object.hasOwn(recreatedRecord, field),
      false,
      `${field} must not survive preserved-to-active recreation: ${JSON.stringify(recreatedRecord)}`,
    );
  }
});

test('result_workspace_release_rejects_oversized_artifact_before_read', async () => {
  const declaredSize = 64 * 1024 * 1024 + 1;
  const capability = createAnchoredResultReleaseCapability();
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-oversized',
    nodeId: 'node-release-oversized',
    declaredSize,
    resultReleaseCapability: capability,
  });

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(released.code, 'artifact_too_large', JSON.stringify(released));
  assert.equal(existsSync(fixture.resultPath), true);
  const runtimeState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  assert.equal(
    runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId).status,
    'active',
  );
});

test('result_workspace_release_rejects_concurrent_growth_without_unbounded_read', async (t) => {
  for (const target of ['durable', 'workspace']) {
    await t.test(target, async () => {
      const original = Buffer.from(`bounded ${target} bytes\n`);
      let grew = false;
      const capability = createAnchoredResultReleaseCapability({
        onAfterFileStat({ logicalPath, info }) {
          if (!info.isFile() || grew) return;
          const durableTarget = logicalPath.endsWith('.blob');
          if (
            (target === 'durable' && durableTarget)
            || (target === 'workspace' && !durableTarget)
          ) {
            grew = true;
            appendFileSync(logicalPath, '!');
          }
        },
      });
      const fixture = await createManualResultArtifactFixture({
        tag: `result-release-concurrent-growth-${target}`,
        nodeId: `node-release-concurrent-growth-${target}`,
        original,
        resultReleaseCapability: capability,
      });

      const released = await fixture.live.manager.releaseWriterWorktree({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
      });

      assert.equal(grew, true, `concurrent ${target} growth was not injected`);
      assert.equal(released.ok, false, JSON.stringify(released));
      assert.equal(released.status, 'preserved', JSON.stringify(released));
      assert.equal(released.code, 'artifact_hash_mismatch', JSON.stringify(released));
      assert.equal(capability.stats.readFileCalls, 0, JSON.stringify(capability.stats));
      assert.equal(capability.stats.readCalls > 0, true, JSON.stringify(capability.stats));
      assert.equal(
        capability.stats.maxReadRequest <= original.length + 1,
        true,
        JSON.stringify(capability.stats),
      );
      assert.equal(existsSync(fixture.resultPath), true);
    });
  }
});

test('result_workspace_release_binds_termination_evidence_to_held_tree', async (t) => {
  await t.test('ancestor replacement', async () => {
    let workspacePath = null;
    const outside = tempRoot('termination-evidence-ancestor-outside');
    let injected = false;
    const capability = createAnchoredResultReleaseCapability({
      onBeforeOpenDirectory(authority) {
        if (
          !injected
          && workspacePath
          && authority.logicalParent === workspacePath
          && authority.child === '.tmp'
        ) {
          const original = path.join(workspacePath, '.tmp-original');
          renameSync(authority.logicalPath, original);
          symlinkSync(outside, authority.logicalPath, process.platform === 'win32' ? 'junction' : 'dir');
          injected = true;
        }
      },
    });
    const fixture = await createBareResultWorkspaceFixture({
      tag: 'termination-evidence-ancestor-swap',
      nodeId: 'node-termination-evidence-ancestor-swap',
      resultReleaseCapability: capability,
      terminationEvidence: '{"status":"terminated"}\n',
    });
    workspacePath = fixture.created.workspace.path;

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(injected, true, 'termination-evidence ancestor swap was not injected');
    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.match(
      released.code,
      /identity|changed|unavailable/,
      JSON.stringify(released),
    );
    assert.equal(
      readFileSync(path.join(workspacePath, '.tmp-original', 'termination-evidence.json'), 'utf8'),
      '{"status":"terminated"}\n',
    );
  });

  await t.test('leaf replacement', async () => {
    let evidencePath = null;
    let openedReplacement = false;
    let unlinkAttempted = false;
    const capability = createAnchoredResultReleaseCapability({
      onBeforeOpenFile(authority) {
        if (authority.logicalPath === evidencePath) {
          renameSync(authority.logicalPath, `${authority.logicalPath}.original`);
          writeFileSync(authority.logicalPath, '{"status":"terminated","replacement":true}\n');
          openedReplacement = true;
        }
      },
      onBeforeUnlinkFile(authority) {
        if (authority.logicalPath === evidencePath) {
          unlinkAttempted = true;
        }
      },
    });
    const fixture = await createBareResultWorkspaceFixture({
      tag: 'termination-evidence-leaf-swap',
      nodeId: 'node-termination-evidence-leaf-swap',
      resultReleaseCapability: capability,
      terminationEvidence: '{"status":"terminated"}\n',
    });
    evidencePath = fixture.evidencePath;

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(openedReplacement, true, 'termination-evidence leaf swap was not injected');
    assert.equal(unlinkAttempted, false, 'release must not attempt a pathname leaf unlink');
    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.match(
      released.code,
      /identity|hash_mismatch|changed/,
      JSON.stringify(released),
    );
    assert.equal(
      readFileSync(fixture.evidencePath, 'utf8'),
      '{"status":"terminated","replacement":true}\n',
    );
    assert.equal(
      readFileSync(`${fixture.evidencePath}.original`, 'utf8'),
      '{"status":"terminated"}\n',
    );
  });

  await t.test('size ceiling', async () => {
    const capability = createAnchoredResultReleaseCapability();
    const fixture = await createBareResultWorkspaceFixture({
      tag: 'termination-evidence-oversized',
      nodeId: 'node-termination-evidence-oversized',
      resultReleaseCapability: capability,
      terminationEvidence: '{"status":"terminated"}\n',
    });
    truncateSync(fixture.evidencePath, 64 * 1024 * 1024 + 1);

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(released.code, 'artifact_too_large', JSON.stringify(released));
    assert.equal(capability.stats.readFileCalls, 0, JSON.stringify(capability.stats));
    assert.equal(existsSync(fixture.evidencePath), true);
  });
});

test('result_workspace_release_persists_post_removal_cleanup_warning_for_replay', async () => {
  let workspaceRemoved = false;
  const capability = createAnchoredResultReleaseCapability({
    async onBeforeRemoveDirectory(authority) {
      if (authority.child === 'workspace') {
        workspaceRemoved = true;
        return;
      }
      if (workspaceRemoved && authority.child.startsWith('.release-')) {
        throw Object.assign(new Error('hidden parent cleanup denied'), { code: 'EACCES' });
      }
    },
  });
  const fixture = await createBareResultWorkspaceFixture({
    tag: 'result-release-post-removal-eacces',
    nodeId: 'node-release-post-removal-eacces',
    resultReleaseCapability: capability,
  });

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.status, 'released', JSON.stringify(released));
  assert.equal(released.cleanup?.warning?.code, 'EACCES', JSON.stringify(released));
  assert.equal(existsSync(fixture.created.workspace.path), false);
  const runtimeState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  const record = runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId);
  assert.equal(record.status, 'released');
  assert.equal(record.release?.cleanup?.warning?.code, 'EACCES', JSON.stringify(record));
  assert.equal(
    readdirSync(path.dirname(fixture.created.workspace.path))
      .some((entry) => entry.startsWith('.release-')),
    true,
  );

  const replayed = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.equal(replayed.status, 'released', JSON.stringify(replayed));
  assert.equal(replayed.cleanup?.warning?.code, 'EACCES', JSON.stringify(replayed));
});

test('result_workspace_release_effect_unknown_returns_persisted_cleanup_warning', async () => {
  let workspaceRemoved = false;
  let injected = false;
  let fixture = null;
  const capability = createAnchoredResultReleaseCapability({
    async onBeforeRemoveDirectory(authority) {
      if (authority.child === 'workspace') {
        workspaceRemoved = true;
        return;
      }
      if (workspaceRemoved && authority.child.startsWith('.release-')) {
        throw Object.assign(new Error('hidden parent cleanup denied'), { code: 'EACCES' });
      }
    },
  });
  fixture = await createBareResultWorkspaceFixture({
    tag: 'result-release-warning-effect-unknown',
    nodeId: 'node-release-warning-effect-unknown',
    resultReleaseCapability: capability,
  });

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
    afterResultWorkspaceCleanupPersisted: async ({ warning }) => {
      assert.equal(warning.code, 'EACCES');
      const worktreesPath = path.join(fixture.runRoot, 'worktrees.json');
      const state = JSON.parse(readFileSync(worktreesPath, 'utf8'));
      state.externalMutation = 'force-final-release-cas-failure';
      writeFileSync(worktreesPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      injected = true;
    },
  });

  assert.equal(injected, true, 'final release CAS failure hook was not reached');
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'effect_unknown', JSON.stringify(released));
  assert.equal(released.code, 'effect_unknown', JSON.stringify(released));
  assert.equal(released.cleanup?.warning?.code, 'EACCES', JSON.stringify(released));
  const runtimeState = JSON.parse(
    readFileSync(path.join(fixture.runRoot, 'worktrees.json'), 'utf8'),
  );
  const record = runtimeState.worktrees.find((entry) => entry.nodeId === fixture.nodeId);
  assert.equal(record.status, 'releasing');
  assert.equal(record.releaseCleanup?.warning?.code, 'EACCES', JSON.stringify(record));

  const recovered = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'released', JSON.stringify(recovered));
  assert.equal(recovered.cleanup?.warning?.code, 'EACCES', JSON.stringify(recovered));
});

test('result_workspace_release_closes_partially_constructed_held_trees', async () => {
  let workspacePath = null;
  const capability = createAnchoredResultReleaseCapability({
    onDescriptorPath({ logicalPath }) {
      if (
        workspacePath
        && logicalPath === path.join(workspacePath, 'artifacts')
      ) {
        throw Object.assign(
          new Error('fixture child directory verification failed'),
          { artifactCode: 'artifact_identity_changed' },
        );
      }
      return logicalPath;
    },
  });
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-partial-held-tree-open',
    nodeId: 'node-release-partial-held-tree-open',
    resultReleaseCapability: capability,
  });
  workspacePath = fixture.created.workspace.path;

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(
    capability.stats.activeHandles,
    0,
    JSON.stringify(capability.stats),
  );
  assert.equal(
    capability.stats.closedHandles,
    capability.stats.openedHandles,
    JSON.stringify(capability.stats),
  );
});

test('result_workspace_release_closes_earlier_trees_when_a_later_tree_fails', async () => {
  let rootOpenAttempts = 0;
  const capability = createAnchoredResultReleaseCapability({
    onBeforeOpenRoot() {
      rootOpenAttempts += 1;
      if (rootOpenAttempts === 2) {
        throw Object.assign(
          new Error('fixture later held tree failed'),
          { artifactCode: 'artifact_identity_changed' },
        );
      }
    },
  });
  const fixture = await createBareResultWorkspaceFixture({
    tag: 'result-release-later-held-tree-failure',
    nodeId: 'node-release-later-held-tree-failure',
    resultReleaseCapability: capability,
  });

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(rootOpenAttempts, 2);
  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(
    capability.stats.activeHandles,
    0,
    JSON.stringify(capability.stats),
  );
  assert.equal(
    capability.stats.closedHandles,
    capability.stats.openedHandles,
    JSON.stringify(capability.stats),
  );
});

test('result_workspace_release_rejects_non_basename_child_at_capability_boundary', async () => {
  let underlyingFileOpenAttempts = 0;
  let workspacePath = null;
  const capability = createAnchoredResultReleaseCapability({
    onBeforeOpenFile(authority) {
      if (workspacePath && authority.logicalPath.startsWith(`${workspacePath}${path.sep}`)) {
        underlyingFileOpenAttempts += 1;
      }
    },
  });
  const fixture = await createManualResultArtifactFixture({
    tag: 'result-release-invalid-child-name',
    nodeId: 'node-release-invalid-child-name',
    relative: 'artifacts\\result.txt',
    resultReleaseCapability: capability,
  });
  workspacePath = fixture.created.workspace.path;

  const released = await fixture.live.manager.releaseWriterWorktree({
    runId: fixture.runId,
    nodeId: fixture.nodeId,
  });

  assert.equal(released.ok, false, JSON.stringify(released));
  assert.equal(released.status, 'preserved', JSON.stringify(released));
  assert.equal(released.code, 'result_release_child_name_invalid', JSON.stringify(released));
  assert.equal(underlyingFileOpenAttempts, 0);
  assert.equal(existsSync(fixture.resultPath), true);
});

test('result_workspace_release_handles_manually_seeded_legacy_file_artifacts', async (t) => {
  await t.test('durable bytes present without top-level bytes', async () => {
    const capability = createAnchoredResultReleaseCapability();
    const fixture = await createManualResultArtifactFixture({
      tag: 'result-release-legacy-durable',
      nodeId: 'node-release-legacy-durable',
      topLevelBytesPresent: false,
      resultReleaseCapability: capability,
    });

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(
      released.code,
      'result_release_identity_unlink_unavailable',
      JSON.stringify(released),
    );
    assert.equal(existsSync(fixture.created.workspace.path), true);
    assert.equal(capability.stats.unlinkedFiles, 0);
  });

  await t.test('durable bytes absent preserves the source', async () => {
    const capability = createAnchoredResultReleaseCapability();
    const fixture = await createManualResultArtifactFixture({
      tag: 'result-release-legacy-missing-durable',
      nodeId: 'node-release-legacy-missing-durable',
      durableBytesPresent: false,
      resultReleaseCapability: capability,
    });

    const released = await fixture.live.manager.releaseWriterWorktree({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
    });

    assert.equal(released.ok, false, JSON.stringify(released));
    assert.equal(released.status, 'preserved', JSON.stringify(released));
    assert.equal(released.code, 'artifact_referenced', JSON.stringify(released));
    assert.equal(existsSync(fixture.resultPath), true);
    assert.equal(capability.stats.unlinkedFiles, 0);
  });
});

const capturedWriter = (files, body = {}) => {
  const adapter = createSyntheticAdapter({
    adapterId: 'synthetic',
    script: async ({ session }) => {
      const fence = session.executionFence;
      for (const [file, content] of Object.entries(files)) {
        const invocation = fence.wrapInvocation({
          binary: '/bin/sh',
          args: [
            '-c',
            '/bin/mkdir -p src && printf "%s\\n" "$1" > "$2"',
            'fixture-writer',
            content,
            file,
          ],
        });
        execFileSync(invocation.binary, invocation.args, { cwd: session.cwd, env: fence.env });
      }
      return { outcome: 'propose', body };
    },
  });
  const openSession = adapter.openSession.bind(adapter);
  adapter.openSession = async (context) => ({
    ...await openSession(context),
    cwd: context.cwd,
    executionFence: context.executionFence,
  });
  return adapter;
};

const startCapturedIntegration = async (t, tag, integrationFiles, { includeReview = false, verdict = null } = {}) => {
  const fixture = await setupManagedRun(tag, { task: 'T920' });
  const { controlRoot, executionRoot, store, runId } = fixture;
  await enableCoordinatorWriters(controlRoot);
  const participantIds = includeReview ? ['worker', 'reviewer', 'integrator'] : ['worker', 'integrator'];
  const participants = participantIds.map((participantId) => ({
    participantId,
    adapterId: 'synthetic',
    role: participantId === 'reviewer' ? 'reviewer' : 'worker',
    writeScope: participantId === 'reviewer' ? [] : ['src/**'],
  }));
  await store.transact(runId, {}, (state) => {
    state.run.constraints = constraintsFor(participants);
    return { state, events: [{ type: 'fixture_constrain_plan' }] };
  });
  const planRevision = (await store.recover(runId)).state.run.planRevision;
  const baseSha = git(executionRoot, 'rev-parse', 'HEAD');
  const controlHead = git(controlRoot, 'rev-parse', 'HEAD');
  const coordinator = await startCoordinator({
    controlRoot,
    store,
    runtimeFactory: (runtimeOptions) => new FixtureSchedulerRuntime(runtimeOptions),
    adapters: {
      worker: capturedWriter({ 'src/upstream.txt': 'upstream verified' }),
      ...(includeReview ? { reviewer: capturedWriter({}, verdict ? { verdict } : { review: 'approved' }) } : {}),
      integrator: capturedWriter(integrationFiles, {
        integration: true,
        artifactIds: ['artifact-body-claim'],
        candidateArtifactId: 'artifact-body-candidate',
        finalizeRequest: {
          model: 'attacker-model',
          summary: 'ATTACKER CONTROLLED SUMMARY',
          allowClaimTakeover: true,
        },
      }),
    },
    schedulerLimits: { maxConcurrent: 2, maxTurns: 10, noProgressMs: 5_000 },
    brokers: [{
      id: 'initiator',
      identity: { kind: 'initiator', id: 'initiator-1' },
    }],
    writerInventory: async () => [],
  });
  t.after(() => coordinator.close('test complete'));
  const planned = await coordinator.scheduler.plan({
    root: controlRoot,
    action: 'plan',
    runId,
    expectedPlanRevision: planRevision,
    participants,
    nodes: participants.map(({ participantId, role, writeScope }) => {
      const nodeId = participantId === 'worker'
        ? 'worker-node'
        : participantId === 'reviewer' ? 'review-node' : 'integration-node';
      const dependsOn = participantId === 'worker'
        ? []
        : participantId === 'reviewer' ? [verdict ? 'integration-node' : 'worker-node'] : includeReview && !verdict
          ? ['worker-node', 'review-node']
          : ['worker-node'];
      return {
        nodeId,
        participantId,
        role,
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn,
        inputRefs: [],
        writeScope,
      };
    }),
    requestId: 'plan-integration-result-chain',
  });
  assert.equal(planned.status, 'completed', JSON.stringify(planned));

  const unrelatedWorktree = path.join(tempRoot('unrelated-linked-worktree'), 'checkout');
  git(executionRoot, 'worktree', 'add', '--detach', unrelatedWorktree, baseSha);
  rmSync(unrelatedWorktree, { recursive: true, force: true });

  const tasksBefore = readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8');
  const logBefore = readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8');
  await coordinator.scheduler.run(runId);
  const { state } = await store.recover(runId);
  const worker = state.run.results.find((result) => result.nodeId === 'worker-node');
  const review = includeReview
    ? state.run.results.find((result) => result.nodeId === 'review-node')
    : null;
  const integration = state.run.results.find((result) => result.nodeId === 'integration-node');
  assert.equal(worker?.status, 'accepted', JSON.stringify(state.run.blocked));
  if (includeReview) {
    assert.equal(review?.status, 'accepted', JSON.stringify(state.run.blocked));
    assert.equal(review.artifactId, undefined);
  }
  assert.equal(integration?.status, 'accepted', JSON.stringify(state.run.blocked));

  const { manager } = await createCollabWorktreeManager({ controlRoot });
  for (const result of [worker, integration]) {
    const verified = await manager.verifyArtifact({ runId, artifactId: result.artifactId });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.artifact.ref.kind, 'git_tree');
    assert.equal(verified.artifact.sha256, result.artifactDigest);
    assert.equal(verified.artifact.turnId, result.turnId);
  }
  assert.equal(git(executionRoot, 'rev-parse', 'HEAD'), baseSha);
  assert.equal(git(executionRoot, 'status', '--porcelain'), '');
  assert.equal(git(controlRoot, 'rev-parse', 'HEAD'), controlHead);
  assert.equal(readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8'), tasksBefore);
  assert.equal(readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8'), logBefore);
  return { ...fixture, coordinator, state, worker, review, integration };
};

test('accepted_results_and_verified_artifacts_flow_through_confirm_and_finalize', requiresSandbox, async (t) => {
  const {
    controlRoot,
    executionRoot,
    store,
    runId,
    coordinator,
    state,
    worker,
    integration,
  } = await startCapturedIntegration(t, 'integration-result-chain', {
    'src/upstream.txt': 'upstream verified',
    'src/integrated.txt': 'integrated result',
  });
  assert.equal(state.run.status, 'active', JSON.stringify(state.run.blocked));
  const candidate = state.run.candidates.find((item) => item.candidateId === state.run.currentCandidateId);
  assert.equal(candidate?.status, 'frozen', JSON.stringify(state.run.blocked));
  assert.equal(candidate.source, 'integration_result');
  assert.equal(candidate.integrationResultId, integration.resultId);
  assert.deepEqual(candidate.artifactDigests.map((item) => item.artifactId).sort(), [
    worker.artifactId,
    integration.artifactId,
  ].sort());
  assert.equal(git(executionRoot, 'show', `${candidate.treeSha}:src/upstream.txt`), 'upstream verified');
  assert.equal(git(executionRoot, 'show', `${candidate.treeSha}:src/integrated.txt`), 'integrated result');

  const initiatedConfirm = await coordinator.createBrokerClient('initiator').invoke({
    root: controlRoot,
    action: 'confirm',
    runId,
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    decision: 'accept',
    requestId: 'confirm-integration-result-chain',
  });
  assert.equal(initiatedConfirm.kind, 'invoke', JSON.stringify(initiatedConfirm));
  assert.equal(initiatedConfirm.receipt.status, 'accepted', JSON.stringify(initiatedConfirm));
  assert.equal(initiatedConfirm.receipt.details.finalize.waitAction, 'status');
  const recovered = await waitFor(async () => {
    const current = await store.recover(runId);
    return current.state.finalize?.status === 'completed' ? current : null;
  }, { timeoutMs: 10_000 });
  assert.equal(git(executionRoot, 'rev-parse', 'HEAD^{tree}'), candidate.treeSha);
  assert.match(readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8'), /^- \[x\] T920 /m);
  assert.match(
    git(executionRoot, 'worktree', 'list', '--porcelain'),
    /^worktree .*\/relay-collab-finalize-unrelated-linked-worktree-[^/]+\/checkout$/m,
  );
  assert.equal(recovered.state.finalize.candidateId, candidate.candidateId);
  assert.equal(recovered.state.finalize.model, 'model-a');
  assert.equal(recovered.state.finalize.requestId, 'confirm-integration-result-chain');
  const log = readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8');
  assert.doesNotMatch(JSON.stringify(recovered.state.finalize), /attacker|ATTACKER|artifact-body/);
  assert.doesNotMatch(log, /attacker|ATTACKER|artifact-body/);

  // Mutate a still-positive report after real scheduler confirmation. Check
  // each durable boundary separately so another guard cannot mask its loss.
  for (const phase of ['before-finalize', 'publishing']) {
    const checked = await startCapturedIntegration(t, phase, {
      'src/upstream.txt': 'upstream verified',
      'src/integrated.txt': 'integrated result',
    }, { includeReview: true, verdict: 'MERGEABLE' });
    const { store, controlRoot, executionRoot, runId } = checked;
    const frozen = checked.state.run.candidates.find(c => c.candidateId === checked.state.run.currentCandidateId);
    const request = { runId, candidateId: frozen.candidateId, evidenceDigest: frozen.evidenceDigest };
    const confirmation = await confirmCandidate({ store, controlRoot, ...request });
    assert.equal(confirmation.status, 'completed', JSON.stringify(confirmation));
    const changeReport = () => store.transact(runId, {}, state => {
      const report = state.run.results.find(r => r.resultId === checked.review.resultId);
      report.body.findings = [{ id: 'late', severity: 'P3' }];
      return { state, events: [{ type: 'fixture_review_changed' }] };
    });
    const controlHead = git(controlRoot, 'rev-parse', 'HEAD');
    const failures = [];
    const finalizer = new CollabFinalizer({
      controlRoot, store,
      sessionEnd: async (_args, { finalize }) => {
        await verifyCollabPublishAuthorization({ controlRoot, finalize });
        await changeReport();
        for (const check of [
          () => verifyCollabPublishAuthorization({ controlRoot, finalize }),
          () => finalize.onAcceptance({
            candidateId: finalize.candidateId, acceptanceRoot: finalize.acceptanceRoot,
            treeSha: finalize.treeSha, sourceRoot: finalize.sourceRoot, sourceHead: finalize.sourceHead,
            sourceTree: finalize.sourceTree, executed: 1, acceptanceDigest: 'a'.repeat(64),
          }),
        ]) {
          await check().then(() => failures.push('allowed'), error => failures.push(error.code));
        }
        return { isError: true, content: [{ type: 'text', text: 'fixture stopped before publish' }] };
      },
    });
    if (phase === 'before-finalize') await changeReport();
    const result = await finalizer.finalize({ ...request, requestId: phase });
    assert.equal(result.ok, false, JSON.stringify(result));
    if (phase === 'before-finalize') {
      assert.equal(result.code, 'review_required', JSON.stringify(result));
      assert.equal((await store.recover(runId)).state.finalize ?? null, null);
    } else {
      assert.deepEqual(failures, ['review_required', 'review_required'], JSON.stringify(result));
    }
    assert.equal(git(executionRoot, 'rev-parse', 'HEAD'), frozen.expectedHead);
    assert.equal(git(controlRoot, 'rev-parse', 'HEAD'), controlHead);
    assert.doesNotMatch(readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8'), /^- \[x\] T920 /m);
  }

  for (const verdict of ['NOT_MERGEABLE', 'MERGEABLE']) {
    const checked = await startCapturedIntegration(t, 'review-' + verdict, {
      'src/upstream.txt': 'upstream verified',
      'src/integrated.txt': 'integrated result',
    }, { includeReview: true, verdict });
    const frozen = checked.state.run.candidates.find(c => c.candidateId === checked.state.run.currentCandidateId);
    const response = await checked.coordinator.createBrokerClient('initiator').invoke({
      root: checked.controlRoot, action: 'confirm', runId: checked.runId,
      candidateId: frozen.candidateId, evidenceDigest: frozen.evidenceDigest,
      decision: 'accept', requestId: 'confirm-reviewed',
    });
    if (verdict === 'NOT_MERGEABLE') {
      assert.equal(response.receipt.code, 'review_required', JSON.stringify(response.receipt));
      const after = (await checked.store.recover(checked.runId)).state;
      assert.equal(after.confirmation ?? null, null);
      assert.equal(after.finalize ?? null, null);
      assert.equal(git(checked.executionRoot, 'rev-parse', 'HEAD'), frozen.expectedHead);
      assert.doesNotMatch(readFileSync(path.join(checked.controlRoot, 'TASKS.md'), 'utf8'), /^- \[x\] T920 /m);
    } else {
      assert.equal(response.receipt.status, 'accepted', JSON.stringify(response.receipt));
      await waitFor(async () => (await checked.store.recover(checked.runId)).state.finalize?.status === 'completed',
        { timeoutMs: 10_000 });
      assert.equal(git(checked.executionRoot, 'rev-parse', 'HEAD^{tree}'), frozen.treeSha);
    }
  }
});

test('captured integration accepts a read-only review dependency without an artifact', requiresSandbox, async (t) => {
  const {
    controlRoot,
    store,
    runId,
    state,
    worker,
    integration,
  } = await startCapturedIntegration(t, 'integration-read-only-review', {
    'src/upstream.txt': 'upstream verified',
    'src/integrated.txt': 'integrated result',
  }, { includeReview: true });
  const finalizer = new CollabFinalizer({
    controlRoot,
    store,
    sessionEnd: collabSessionEnd,
  });
  const frozen = await finalizer.freezeFromRun({
    runId,
    nodeId: 'integration-node',
    resultId: integration.resultId,
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  assert.equal(state.run.blocked, null);
  assert.deepEqual(frozen.candidate.artifactDigests.map((item) => item.artifactId).sort(), [
    worker.artifactId,
    integration.artifactId,
  ].sort());
});

test('captured integration requires the exact upstream change before freezing', requiresSandbox, async (t) => {
  for (const [name, files] of [
    ['omits-upstream', { 'src/integrated.txt': 'integrated result' }],
    ['replaces-upstream', { 'src/upstream.txt': 'different content' }],
  ]) {
    await t.test(name, async (subtest) => {
      const { state } = await startCapturedIntegration(subtest, name, files);
      assert.equal(state.run.blocked?.code, 'integration_dependency_not_integrated');
      assert.equal(state.run.currentCandidateId ?? null, null);
      assert.deepEqual(state.run.candidates, []);
      assert.equal(state.finalize ?? null, null);
    });
  }
});

test('captured integration rejects a git tree with a stale result digest', requiresSandbox, async (t) => {
  const {
    controlRoot,
    store,
    runId,
    integration,
  } = await startCapturedIntegration(t, 'stale-result-digest', {
    'src/upstream.txt': 'upstream verified',
    'src/integrated.txt': 'integrated result',
  });
  const artifactPath = path.join(controlRoot, '.relay', 'collab', runId, 'artifacts.json');
  const artifactState = JSON.parse(readFileSync(artifactPath, 'utf8'));
  const artifact = artifactState.artifacts.find(
    (item) => item.artifactId === integration.artifactId,
  );
  assert.ok(artifact);
  artifact.ref.resultDigest = sha256('tampered accepted result');
  writeFileSync(artifactPath, `${JSON.stringify(artifactState, null, 2)}\n`, 'utf8');

  const finalizer = new CollabFinalizer({
    controlRoot,
    store,
    sessionEnd: collabSessionEnd,
  });
  const frozen = await finalizer.freezeFromRun({
    runId,
    nodeId: 'integration-node',
    resultId: integration.resultId,
  });
  assert.equal(frozen.status, 'paused', JSON.stringify(frozen));
  assert.equal(frozen.code, 'integration_artifact_binding_changed', JSON.stringify(frozen));
});

test('legacy git output artifacts remain freezable through finalize', async (t) => {
  const fixture = await setupManagedRun('legacy-git-artifact');
  const {
    controlRoot,
    executionRoot,
    store,
    runId,
  } = fixture;
  const baseSha = git(executionRoot, 'rev-parse', 'HEAD');
  const branch = git(executionRoot, 'branch', '--show-current');
  const controlBranch = git(controlRoot, 'branch', '--show-current');
  const created = await createSyntheticFencedCollabWorktreeManager({ controlRoot });
  assert.equal(created.ok, true, JSON.stringify(created));
  const workspace = await created.manager.createWriterWorktree({
    runId,
    nodeId: 'legacy-integration-node',
    baseSha,
    expectedBranch: controlBranch,
    expectedHead: baseSha,
    executionRoot,
    executionBranch: branch,
    writeScope: ['src/**'],
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
    grantVersion: 1,
  });
  assert.equal(workspace.ok, true, JSON.stringify(workspace));
  const writerRoot = workspace.worktree.absolutePath;
  await mkdir(path.join(writerRoot, 'src'), { recursive: true });
  await writeFile(
    path.join(writerRoot, 'src', 'legacy-integrated.txt'),
    'legacy integrated result\n',
    'utf8',
  );
  git(writerRoot, 'add', '--', 'src/legacy-integrated.txt');
  git(writerRoot, 'commit', '-m', 'legacy integration output');
  const commit = git(writerRoot, 'rev-parse', 'HEAD');
  const recorded = await created.manager.recordArtifact({
    runId,
    nodeId: 'legacy-integration-node',
    turnId: 'turn-legacy-integration',
    ref: {
      kind: 'git',
      source: 'output',
      object: commit,
      path: 'src/legacy-integrated.txt',
    },
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const artifact = recorded.artifact;

  await store.transact(runId, {}, (state) => {
    state.run.executionBranch = null;
    state.run.nodes = [{
      nodeId: 'legacy-integration-node',
      participantId: 'legacy-integrator',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: ['src/**'],
      status: 'completed',
    }];
    state.run.turns = [{
      turnId: 'turn-legacy-integration',
      nodeId: 'legacy-integration-node',
      participantId: 'legacy-integrator',
      nodeRevision: 1,
      attempt: 1,
      status: 'completed',
      resultId: 'result-legacy-integration',
    }];
    state.run.results = [{
      resultId: 'result-legacy-integration',
      runId,
      nodeId: 'legacy-integration-node',
      nodeRevision: 1,
      participantId: 'legacy-integrator',
      attempt: 1,
      turnId: 'turn-legacy-integration',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
      body: {
        artifactIds: [artifact.artifactId],
        candidateArtifactId: artifact.artifactId,
      },
    }];
    state.run.candidates = [];
    state.run.currentCandidateId = null;
    state.confirmation = null;
    return { state, events: [{ type: 'fixture_legacy_git_artifact' }] };
  });

  const finalizer = new CollabFinalizer({
    controlRoot,
    store,
    sessionEnd: collabSessionEnd,
  });
  const frozen = await finalizer.freezeFromRun({
    runId,
    nodeId: 'legacy-integration-node',
    resultId: 'result-legacy-integration',
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  assert.equal(frozen.candidate.source, 'integration_result');
  assert.equal(frozen.candidate.treeSha, artifact.ref.resolvedTree);
  assert.equal(frozen.candidate.expectedHead, baseSha);
});

test('expired_claim_fences_completion_and_ttl_takeover_rebinds_once', async () => {
  const fixture = await setupManagedRun('ttl-takeover', {
    files: { 'src/result.txt': 'ttl candidate\n' },
    claimOptions: { ttl_minutes: 0.000001 },
  });
  let fakeCalls = 0;
  const fakeFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      fakeCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'ttl fencing',
    requestId: 'finalize-ttl',
  };
  await freezeAndConfirm({
    finalizer: fakeFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const lockPath = path.join(fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`);
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  writeFileSync(lockPath, `${JSON.stringify({
    ...lock,
    acquiredAt: '2000-01-01T00:00:00.000Z',
  }, null, 2)}\n`, 'utf8');

  const fenced = await fakeFinalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(fenced.ok, false, JSON.stringify(fenced));
  assert.equal(fenced.status, 'paused');
  assert.equal(fenced.code, 'claim_expired');
  assert.equal(fakeCalls, 0);
  const committedTasks = git(
    fixture.controlRoot,
    'show',
    'HEAD:TASKS.md',
  );
  assert.doesNotMatch(
    committedTasks,
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );

  const takeoverFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const recovered = await takeoverFinalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    model: 'model-b',
    summary: 'ttl takeover publish',
    requestId: 'finalize-ttl-takeover',
    allowClaimTakeover: true,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(existsSync(lockPath), false);
  assert.match(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );
});

test('failed_control_commit_is_recovered_once', async () => {
  const fixture = await setupManagedRun('control-retry', {
    files: { 'src/result.txt': 'control retry\n' },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover one control commit',
    requestId: 'finalize-control-retry',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const codeHeadBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const commonDir = git(fixture.controlRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const objects = path.join(commonDir, 'objects');
  const branch = git(fixture.executionRoot, 'branch', '--show-current');
  const refPath = path.join(commonDir, 'refs', 'heads', ...branch.split('/'));
  const refDirectory = path.dirname(refPath);
  const refName = path.basename(refPath);
  let readOnly = false;
  const watcher = watch(refDirectory, (_eventType, filename) => {
    if (readOnly || (filename && filename.toString() !== refName)) return;
    if (git(fixture.executionRoot, 'rev-parse', 'HEAD') === codeHeadBefore) return;
    readOnly = true;
    chmodSync(objects, 0o555);
  });
  let failed;
  try {
    failed = await finalizer.finalize({
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: sha256('evidence'),
      ...finalizeRequest,
    });
  } finally {
    watcher.close();
    if (readOnly) chmodSync(objects, 0o755);
  }
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.notEqual(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codeHeadBefore);
  const codeHeadAfterFailure = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const committedTasks = git(
    fixture.controlRoot,
    'show',
    'HEAD:TASKS.md',
  );
  assert.doesNotMatch(
    committedTasks,
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );

  const recovered = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codeHeadAfterFailure);
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
  const tasks = readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8');
  assert.equal((tasks.match(new RegExp(`^- \\[x\\] ${fixture.task} `, 'gm')) || []).length, 1);
});

test('same_tree_branch_head_drift_is_rejected_before_marker_commit', async () => {
  const fixture = await setupManagedRun('same-tree-branch-drift', {
    files: { 'src/result.txt': 'branch head drift fixture\n' },
  });
  let driftedHead = null;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      const originalPrecommit = internal.finalize.precommitCheck;
      internal.finalize.precommitCheck = async () => {
        await originalPrecommit();
        if (driftedHead) return;
        const branch = git(fixture.executionRoot, 'branch', '--show-current');
        const head = git(fixture.executionRoot, 'rev-parse', 'HEAD');
        const tree = git(fixture.executionRoot, 'rev-parse', `${head}^{tree}`);
        driftedHead = git(
          fixture.executionRoot,
          'commit-tree',
          tree,
          '-p',
          head,
          '-m',
          'out-of-band same-tree drift',
        );
        git(
          fixture.executionRoot,
          'update-ref',
          `refs/heads/${branch}`,
          driftedHead,
          head,
        );
      };
      return collabSessionEnd(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'reject same-tree branch head drift before publishing',
    requestId: 'finalize-same-tree-branch-drift',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.status, 'effect_unknown', JSON.stringify(receipt));
  assert.equal(receipt.code, 'publish_failed');
  assert.match(receipt.error.message, /任务分支头在发布前变化/);
  assert.ok(driftedHead);
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), driftedHead);
  const recovered = await fixture.store.recover(fixture.runId);
  const marker = recovered.state.finalize?.publishIntent?.marker;
  assert.ok(marker, JSON.stringify(recovered.state.finalize));
  const markerCommits = git(
    fixture.executionRoot,
    'log',
    '--all',
    '--format=%H',
    '--fixed-strings',
    '--grep',
    marker,
  ).split('\n').filter(Boolean);
  assert.deepEqual(markerCommits, []);
});

test('published_git_evidence_recovers_when_process_dies_before_finalize_ledger', async () => {
  const fixture = await setupManagedRun('published-before-ledger', {
    files: { 'src/result.txt': 'published before ledger\n' },
  });
  let publishCalls = 0;
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      const result = await collabSessionEnd(args, internal);
      throw new Error(`simulated process loss after dual commit: ${result.isError}`);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover published commits before ledger',
    requestId: 'finalize-published-before-ledger',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const codeBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const controlBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  const interrupted = await interruptedFinalizer.finalize(request);
  assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
  const codePublished = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const controlPublished = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  assert.notEqual(codePublished, codeBefore);
  assert.notEqual(controlPublished, controlBefore);
  assert.equal(existsSync(path.join(
    fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`,
  )), false);
  const publishing = await fixture.store.recover(fixture.runId);
  assert.equal(publishing.state.finalize.status, 'published');
  assert.match(
    publishing.state.finalize.published.marker,
    /^relay-collab-finalize:/,
  );
  assert.match(
    git(fixture.executionRoot, 'show', '-s', '--format=%B', codePublished),
    new RegExp(publishing.state.finalize.published.marker),
  );
  assert.match(
    git(fixture.controlRoot, 'show', '-s', '--format=%B', controlPublished),
    new RegExp(publishing.state.finalize.published.marker),
  );

  const recoveredFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  });
  const recovered = await recoveredFinalizer.finalize(request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codePublished);
  assert.equal(git(fixture.controlRoot, 'rev-parse', 'HEAD'), controlPublished);
  assert.equal(publishCalls, 1);
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
});

test('published_commits_and_released_claim_recover_without_a_finalizer_ack', async () => {
  const fixture = await setupManagedRun('released-before-ledger', {
    files: { 'src/result.txt': 'released before finalizer ledger\n' },
  });
  let publishCalls = 0;
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      const result = await collabSessionEnd(args, {
        ...internal,
        finalize: {
          ...internal.finalize,
          onPublishEvidence: null,
        },
      });
      throw new Error(`simulated process loss after claim release: ${result.isError}`);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover released claim from exact Git receipts',
    requestId: 'finalize-released-before-ledger',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const interrupted = await interruptedFinalizer.finalize(request);
  assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
  assert.equal(existsSync(path.join(
    fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`,
  )), false);
  const pending = await fixture.store.recover(fixture.runId);
  assert.equal(pending.state.finalize.status, 'publishing');
  assert.equal(pending.state.finalize.published, null);

  const recovered = await new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  }).finalize(request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(publishCalls, 1);
  const completed = await fixture.store.recover(fixture.runId);
  assert.equal(completed.state.finalize.status, 'completed');
  assert.equal(completed.state.run.status, 'completed');
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
});

test('recovery_rejects_a_tampered_durable_git_receipt', async () => {
  const fixture = await setupManagedRun('tampered-git-receipt', {
    files: { 'src/result.txt': 'tampered receipt\n' },
  });
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      await collabSessionEnd(args, internal);
      throw new Error('simulated loss after durable publication evidence');
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'tampered publication receipt',
    requestId: 'finalize-tampered-git-receipt',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const controlBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  await interruptedFinalizer.finalize(request);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.finalize.published.controlSha = controlBefore;
    return { state, events: [{ type: 'fixture_tampered_control_receipt' }] };
  });

  const recovered = await new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  }).finalize(request);
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.match(recovered.code, /receipt|evidence|publish/i);
  const blocked = await fixture.store.recover(fixture.runId);
  assert.notEqual(blocked.state.finalize.status, 'completed');
  assert.notEqual(blocked.state.run.status, 'completed');
});

test('other_exit_does_not_publish_pending_completion', async () => {
  const root = await initRepository('other-exit');
  addTask(root, 'T911', 'pending collab task', 'fixture acceptance');
  addTask(root, 'T912', 'independent normal task', 'fixture acceptance');
  const pending = await claimManaged(root, 'T911', 'model-a');
  const independent = await claimManaged(root, 'T912', 'model-b');
  await mkdir(path.join(pending.executionRoot, 'src'), { recursive: true });
  await mkdir(path.join(independent.executionRoot, 'src'), { recursive: true });
  await writeFile(path.join(pending.executionRoot, 'src', 'pending.txt'), 'pending\n', 'utf8');
  await writeFile(path.join(independent.executionRoot, 'src', 'other.txt'), 'other\n', 'utf8');

  const controlRoot = await realpath(root);
  const runId = 'run-other-exit';
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await publishRootBinding({
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T911',
    initiatorId: 'initiator-1',
    deriveBinding: ({ controlRoot: control, task }) =>
      deriveManagedWorktreeBinding(control, task),
  });
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T911',
  });
  const finalizer = new CollabFinalizer({
    controlRoot,
    store,
    sessionEnd: async () => ({
      content: [{ type: 'text', text: 'simulated pre-publish failure' }],
      isError: true,
    }),
  });
  const finalizeRequest = {
    model: 'model-a',
    summary: 'pending collab completion',
    requestId: 'pending-finalize',
  };
  await freezeAndConfirm({
    finalizer,
    store,
    controlRoot,
    runId,
    finalizeRequest,
  });
  const pendingResult = await finalizer.finalize({
    runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(pendingResult.ok, false, JSON.stringify(pendingResult));

  const otherExit = await relaySessionEnd({
    root: independent.executionRoot,
    model: 'model-b',
    summary: 'independent task finishes normally',
    done_task: 'T912',
  });
  assert.equal(otherExit.isError, false, resultText(otherExit));
  const tasks = readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8');
  assert.match(tasks, /^- \[~\] T911 /m);
  assert.match(tasks, /^- \[x\] T912 /m);
  const log = readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8');
  assert.doesNotMatch(log, /task=T911 完成/);
  assert.match(log, /task=T912 完成/);
});

test('result_mode_writes_only_one_replayable_maintenance_summary', async () => {
  const participants = [{
    participantId: 'analyst',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'analyst',
    writeScope: [],
  }];
  const fixture = await setupResultRun('result-maintenance', { participants });
  const tasksBefore = readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const scheduler = new CollabScheduler({
    store: fixture.store,
    runtime: new FixtureSchedulerRuntime({
      controlRoot: fixture.controlRoot,
      store: fixture.store,
    }),
    adapters: {
      analyst: createSyntheticAdapter({
        adapterId: 'synthetic',
        script: async () => ({
          outcome: 'propose',
          body: {
            integration: true,
            resultRefs: [{ digest: sha256('analysis result') }],
            finalizeRequest: fixture.finalizeRequest,
          },
        }),
      }),
    },
    onResultAccepted: async ({ runId, nodeId }) => {
      const current = await fixture.store.recover(runId);
      const result = current.state.run.results.find(
        (item) => item.nodeId === nodeId && item.status === 'accepted',
      );
      return {
        integration: await finalizer.freezeFromRun({
          runId,
          nodeId,
          resultId: result.resultId,
          finalizeRequest: fixture.finalizeRequest,
        }),
      };
    },
  });
  const planned = await scheduler.plan({
    root: fixture.controlRoot,
    action: 'plan',
    runId: fixture.runId,
    expectedPlanRevision: 1,
    participants,
    nodes: [{
      nodeId: 'analysis-node',
      participantId: 'analyst',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
    }],
    requestId: 'plan-result-maintenance',
  });
  assert.equal(planned.status, 'completed', JSON.stringify(planned));
  const run = await scheduler.run(fixture.runId);
  assert.notEqual(run.status, 'completed', JSON.stringify(run));
  const candidate = (await fixture.store.recover(fixture.runId))
    .state.run.candidates.at(-1);
  assert.ok(candidate, 'accepted analysis result must produce a candidate');
  const confirmed = await scheduler.confirm({
    root: fixture.controlRoot,
    action: 'confirm',
    runId: fixture.runId,
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    decision: 'accept',
    requestId: 'confirm-result-maintenance',
  });
  assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed));
  const request = {
    runId: fixture.runId,
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    ...fixture.finalizeRequest,
  };
  const first = await finalizer.finalize(request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'completed');
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    tasksBefore,
  );
  const second = await finalizer.finalize(request);
  assert.equal(second.ok, true, JSON.stringify(second));
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(/result result-maintenance/g) || []).length, 1);
  const changed = git(
    fixture.controlRoot,
    'show',
    '--name-only',
    '--format=',
    'HEAD',
  ).split('\n').filter(Boolean);
  assert.deepEqual(changed, ['LOG.md']);
});

test('persistent_intent_boundaries_recover_without_duplicate_publish', async () => {
  for (const faultAt of [
    'beforeLedgerWrite',
    'afterAppendBeforeSync',
    'afterLedgerSync',
    'afterBoundaryBeforeAck',
  ]) {
    const queued = [faultAt];
    const faults = {
      nextFault: () => queued.shift() || null,
    };
    const fixture = await setupResultRun(`boundary-${faultAt}`);
    let publishCalls = 0;
    const finalizer = new CollabFinalizer({
      controlRoot: fixture.controlRoot,
      store: fixture.store,
      sessionEnd: async (args, internal) => {
        publishCalls += 1;
        return fakePublishResult(args, internal);
      },
    });
    const request = {
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: fixture.evidenceDigest,
      ...fixture.finalizeRequest,
    };
    await freezeAndConfirm({
      finalizer,
      store: fixture.store,
      controlRoot: fixture.controlRoot,
      runId: fixture.runId,
      finalizeRequest: fixture.finalizeRequest,
      evidenceDigest: fixture.evidenceDigest,
      resultRefs: [{ digest: sha256(`boundary ${faultAt} result`) }],
    });
    fixture.store.faults = faults;
    const interrupted = await finalizer.finalize(request);
    assert.equal(interrupted.ok, false, `${faultAt}: ${JSON.stringify(interrupted)}`);
    const recovered = await finalizer.finalize(request);
    assert.equal(recovered.ok, true, `${faultAt}: ${JSON.stringify(recovered)}`);
    assert.equal(publishCalls, 1, faultAt);
    const state = await fixture.store.recover(fixture.runId);
    assert.equal(state.state.finalize.status, 'completed', faultAt);
    const replay = await finalizer.finalize(request);
    assert.equal(replay.ok, true, faultAt);
    assert.equal(publishCalls, 1, faultAt);
  }
});

test('duplicate_confirmation_replays_the_same_confirmation_without_new_state', async () => {
  const fixture = await setupResultRun('duplicate-confirm');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  });
  await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('acceptance'),
    resultRefs: [{ digest: sha256('duplicate confirmation result') }],
    finalizeRequest: fixture.finalizeRequest,
  });
  const first = await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    requestId: 'confirm-first',
  });
  const second = await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    requestId: 'confirm-second',
  });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(second.status, 'completed', JSON.stringify(second));
  assert.equal(second.details.confirmedAt, first.details.confirmedAt);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.candidates[0].status, 'confirmed');
  assert.equal(recovered.state.confirmation.candidateId, 'candidate-1');
});

test('cancel_racing_publishing_returns_effect_unknown_and_publishes_once', async () => {
  const fixture = await setupResultRun('cancel-race');
  const finalizerRef = { current: null };
  let publishStarted;
  let releasePublish;
  const started = new Promise((resolve) => { publishStarted = resolve; });
  const release = new Promise((resolve) => { releasePublish = resolve; });
  let publishCalls = 0;
  finalizerRef.current = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      publishStarted();
      await release;
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer: finalizerRef.current,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancel race result') }],
  });
  const finalizing = finalizerRef.current.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  await started;
  const cancelled = await finalizerRef.current.cancel(fixture.runId, {
    requestId: 'cancel-during-publish',
  });
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.status, 'effect_unknown');
  releasePublish();
  const published = await finalizing;
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(publishCalls, 1);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.status, 'completed');
  assert.equal(recovered.state.finalize.status, 'completed');
  assert.equal(recovered.state.cancelled, false);
});

test('stable_finalize_id_is_shared_by_confirmation_publish_and_completion', async () => {
  const fixture = await setupResultRun('stable-id');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('stable result') }],
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  const expected = collabFinalizeId({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
  });
  assert.equal(receipt.details.finalizeId, expected);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.finalize.finalizeId, expected);
  assert.equal(
    recovered.state.finalize.published.finalizeId,
    expected,
  );
});

test('pre_acceptance_rejection_pauses_durably_and_retries_the_frozen_candidate', async () => {
  const fixture = await setupManagedRun('pre-acceptance-retry', {
    files: { 'src/result.txt': 'recoverable candidate\n' },
  });
  let reject = true;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: (args, internal) => collabSessionEnd(reject ? { ...args, summary: '' } : args, internal),
  });
  const finalizeRequest = {
    model: fixture.model, summary: 'retry acceptance', requestId: 'pre-acceptance-retry',
  };
  await freezeAndConfirm({ ...fixture, finalizer, finalizeRequest });
  const request = {
    runId: fixture.runId, candidateId: 'candidate-1', evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const snapshot = () => [
    git(fixture.controlRoot, 'rev-parse', 'HEAD'),
    git(fixture.executionRoot, 'rev-parse', 'HEAD'),
    ...['TASKS.md', 'LOG.md'].map((file) => readFileSync(path.join(fixture.controlRoot, file), 'utf8')),
  ];
  const before = snapshot();
  const first = await finalizer.finalize(request);
  assert.equal(first.status, 'paused', JSON.stringify(first));
  assert.equal(first.code, 'candidate_acceptance_failed');
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'paused');
  assert.equal(state.finalize.lastError.code, first.code);
  assert.equal(state.finalize.publishIntent.candidateId, request.candidateId);
  assert.deepEqual(snapshot(), before);
  reject = false;
  const retried = await finalizer.finalize(request);
  assert.equal(retried.status, 'completed', JSON.stringify(retried));
});

test('later_rejection_cannot_unlock_an_uncertain_publication', async () => {
  const fixture = await setupResultRun('prior-unknown');
  let attempts = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async () => {
      if (++attempts === 1) throw new Error('lost publication response');
      return {
        isError: true, content: [{ type: 'text', text: 'later rejection' }],
        details: { collabFinalizeErrorCode: 'candidate_command_failed' },
      };
    },
  });
  await freezeAndConfirm({
    ...fixture, finalizer, resultRefs: [{ digest: sha256('prior unknown result') }],
  });
  const request = {
    runId: fixture.runId, candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest, ...fixture.finalizeRequest,
  };
  assert.equal((await finalizer.finalize(request)).status, 'effect_unknown');
  assert.equal((await finalizer.finalize(request)).status, 'effect_unknown');
  assert.equal(attempts, 2);
  assert.equal((await finalizer.cancel(fixture.runId)).code, 'publish_in_progress');
});

test('result_maintenance_executes_scripts_test_from_captured_control_root', requiresSandbox, async () => {
  const fixture = await setupResultRun('result-scripts-test');
  await writeFile(
    path.join(fixture.controlRoot, 'package.json'),
    `${JSON.stringify({
      name: 'result-scripts-test',
      private: true,
      scripts: {
        test: 'node -e "process.exit(0)"',
      },
    }, null, 2)}\n`,
    'utf8',
  );
  git(fixture.controlRoot, 'add', 'package.json');
  git(fixture.controlRoot, 'commit', '-m', 'test: add result maintenance project test');
  const expectedSourceHead = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  const expectedSourceTree = git(fixture.controlRoot, 'rev-parse', 'HEAD^{tree}');

  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('result scripts test') }],
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  };

  const completed = await finalizer.finalize(request);
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'completed');
  assert.equal(state.finalize.acceptance.candidateId, 'candidate-1');
  assert.equal(state.finalize.acceptance.executed, 1);
  assert.equal(state.finalize.acceptance.sourceRoot, fixture.controlRoot);
  assert.equal(state.finalize.acceptance.sourceHead, expectedSourceHead);
  assert.equal(state.finalize.acceptance.sourceTree, expectedSourceTree);
  assert.match(state.finalize.acceptance.acceptanceDigest, /^[a-f0-9]{64}$/);
});

test('result_maintenance_red_scripts_test_blocks_publication_without_log_write', requiresSandbox, async () => {
  const fixture = await setupResultRun('result-red-scripts-test');
  await writeFile(
    path.join(fixture.controlRoot, 'package.json'),
    `${JSON.stringify({
      name: 'result-red-scripts-test',
      private: true,
      scripts: { test: 'node -e "process.exit(7)"' },
    }, null, 2)}\n`,
    'utf8',
  );
  git(fixture.controlRoot, 'add', 'package.json');
  git(fixture.controlRoot, 'commit', '-m', 'test: add failing result project test');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('red result scripts test') }],
  });
  const logBefore = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  const failed = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });

  assert.equal(failed.status, 'paused', JSON.stringify(failed));
  assert.equal(failed.code, 'candidate_command_failed', JSON.stringify(failed));
  assert.equal(readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8'), logBefore);
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'paused');
  assert.equal(state.finalize.acceptance, null);
  const cancelled = await finalizer.cancel(fixture.runId);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
});

test('auto_commit_disabled_result_finalize_pauses_without_duplicate_log_writes', async () => {
  const fixture = await setupResultRun('result-auto-commit-disabled');
  const manifestPath = path.join(fixture.controlRoot, '.relay', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...manifest, autoCommit: false }, null, 2)}\n`,
    'utf8',
  );
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('auto commit disabled result') }],
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  };
  const logBefore = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');

  const first = await finalizer.finalize(request);
  assert.equal(first.status, 'paused', JSON.stringify(first));
  assert.equal(first.code, 'auto_commit_disabled', JSON.stringify(first));
  const firstState = await fixture.store.recover(fixture.runId);
  assert.equal(firstState.state.finalize.status, 'paused');
  assert.equal(firstState.state.finalize.lastError.code, 'auto_commit_disabled');

  const retried = await finalizer.finalize(request);
  assert.equal(retried.status, 'paused', JSON.stringify(retried));
  assert.equal(retried.code, 'auto_commit_disabled', JSON.stringify(retried));
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8'),
    logBefore,
  );

  const cancelled = await finalizer.cancel(fixture.runId, {
    requestId: 'cancel-auto-commit-disabled',
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  const cancelledState = await fixture.store.recover(fixture.runId);
  assert.equal(cancelledState.state.finalize.status, 'cancelled');
  assert.equal(cancelledState.state.run.status, 'cancelled');
});

const prepareSupersededResultFinalize = async (tag) => {
  const fixture = await setupResultRun(tag);
  const firstEvidence = sha256(`${tag} candidate one`);
  const secondEvidence = sha256(`${tag} candidate two`);
  const firstRequest = {
    model: 'model-result',
    summary: `first ${tag}`,
    requestId: `${tag}-first`,
  };
  const secondRequest = {
    model: 'model-result',
    summary: `second ${tag}`,
    requestId: `${tag}-second`,
  };
  let failBeforeAcceptance = true;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => (
      failBeforeAcceptance
        ? {
            content: [{ type: 'text', text: 'fixture pre-acceptance failure' }],
            isError: true,
            details: { collabFinalizeErrorCode: 'candidate_acceptance_failed' },
          }
        : fakePublishResult(args, internal)
    ),
  });
  const firstFrozen = await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: firstEvidence,
    artifactDigests: [],
    acceptanceDigest: sha256(`${tag} first acceptance`),
    resultRefs: [{ digest: sha256(`${tag} first result`) }],
    finalizeRequest: firstRequest,
  });
  assert.equal(firstFrozen.ok, true, JSON.stringify(firstFrozen));
  assert.equal((await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: firstEvidence,
    requestId: `${tag}-confirm-first`,
  })).status, 'completed');
  const paused = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: firstEvidence,
    ...firstRequest,
  });
  assert.equal(paused.status, 'paused', JSON.stringify(paused));

  const secondFrozen = await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-2',
    evidenceDigest: secondEvidence,
    artifactDigests: [],
    acceptanceDigest: sha256(`${tag} second acceptance`),
    resultRefs: [{ digest: sha256(`${tag} second result`) }],
    finalizeRequest: secondRequest,
  });
  assert.equal(secondFrozen.ok, true, JSON.stringify(secondFrozen));
  assert.equal((await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-2',
    evidenceDigest: secondEvidence,
    requestId: `${tag}-confirm-second`,
  })).status, 'completed');
  failBeforeAcceptance = false;
  return {
    fixture,
    finalizer,
    firstRequest: {
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: firstEvidence,
      ...firstRequest,
    },
    secondRequest: {
      runId: fixture.runId,
      candidateId: 'candidate-2',
      evidenceDigest: secondEvidence,
      ...secondRequest,
    },
  };
};

test('old_finalize_retry_cannot_invalidate_the_new_current_candidate', async () => {
  const {
    fixture,
    finalizer,
    firstRequest,
  } = await prepareSupersededResultFinalize('superseded-protection');

  const retried = await finalizer.finalize(firstRequest);
  assert.equal(retried.status, 'paused', JSON.stringify(retried));
  assert.equal(retried.code, 'candidate_changed', JSON.stringify(retried));

  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.run.currentCandidateId, 'candidate-2');
  assert.equal(
    state.run.candidates.find((candidate) => candidate.candidateId === 'candidate-2').status,
    'confirmed',
  );
  assert.equal(state.confirmation.candidateId, 'candidate-2');
  assert.equal(state.finalize.status, 'invalidated');
  assert.equal(state.finalize.candidateId, 'candidate-1');
});

test('invalidated_finalize_intent_can_be_replaced_by_the_new_candidate', async () => {
  const {
    fixture,
    finalizer,
    firstRequest,
    secondRequest,
  } = await prepareSupersededResultFinalize('superseded-replacement');
  const invalidated = await finalizer.finalize(firstRequest);
  assert.equal(invalidated.code, 'candidate_changed', JSON.stringify(invalidated));
  assert.equal(
    (await fixture.store.recover(fixture.runId)).state.finalize.status,
    'invalidated',
  );

  const completed = await finalizer.finalize(secondRequest);
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'completed');
  assert.equal(state.finalize.candidateId, 'candidate-2');
  assert.equal(state.run.currentCandidateId, 'candidate-2');
});

test('paused_intent_is_replaced_directly_by_the_new_current_candidate', async () => {
  const {
    fixture,
    finalizer,
    secondRequest,
  } = await prepareSupersededResultFinalize('paused-direct-replacement');

  const completed = await finalizer.finalize(secondRequest);
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.finalize.status, 'completed');
  assert.equal(state.finalize.candidateId, 'candidate-2');
  assert.equal(state.run.currentCandidateId, 'candidate-2');
  assert.equal(state.confirmation.candidateId, 'candidate-2');
});

test('acceptance_binding_mismatch_pauses_before_log_and_allows_cancel', async (t) => {
  const cases = [
    {
      name: 'candidate_id',
      mode: 'result',
      mutate: (acceptance) => ({ ...acceptance, candidateId: 'candidate-other' }),
    },
    {
      name: 'acceptance_root',
      mode: 'result',
      mutate: (acceptance) => ({
        ...acceptance,
        acceptanceRoot: path.join(acceptance.acceptanceRoot, 'mismatch'),
      }),
    },
    {
      name: 'worktree_tree',
      mode: 'worktree',
      mutate: (acceptance) => ({ ...acceptance, treeSha: '0'.repeat(40) }),
    },
  ];
  for (const { name, mode, mutate } of cases) {
    await t.test(name, async () => {
      const fixture = mode === 'result'
        ? await setupResultRun(`acceptance-mismatch-${name}`)
        : await setupManagedRun(`acceptance-mismatch-${name}`, {
            files: { 'src/result.txt': 'acceptance binding\n' },
          });
      const finalizeRequest = mode === 'result'
        ? fixture.finalizeRequest
        : {
            model: fixture.model,
            summary: `reject ${name} acceptance mismatch`,
            requestId: `finalize-${name}`,
          };
      const finalizer = new CollabFinalizer({
        controlRoot: fixture.controlRoot,
        store: fixture.store,
        sessionEnd: async (args, internal) => {
          const recordAcceptance = internal.finalize.onAcceptance;
          internal.finalize.onAcceptance = (acceptance) => (
            recordAcceptance(mutate(acceptance))
          );
          return collabSessionEnd(args, internal);
        },
      });
      await freezeAndConfirm({
        finalizer,
        store: fixture.store,
        controlRoot: fixture.controlRoot,
        runId: fixture.runId,
        finalizeRequest,
        ...(mode === 'result'
          ? {
              evidenceDigest: fixture.evidenceDigest,
              resultRefs: [{ digest: sha256(`${name} result`) }],
            }
          : {}),
      });
      const logBefore = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
      const failed = await finalizer.finalize({
        runId: fixture.runId,
        candidateId: 'candidate-1',
        evidenceDigest: mode === 'result' ? fixture.evidenceDigest : sha256('evidence'),
        ...finalizeRequest,
      });

      assert.equal(failed.status, 'paused', JSON.stringify(failed));
      assert.equal(failed.code, 'candidate_changed', JSON.stringify(failed));
      assert.equal(readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8'), logBefore);
      const { state } = await fixture.store.recover(fixture.runId);
      assert.equal(state.finalize.status, 'paused');
      assert.equal(state.finalize.acceptance, null);
      assert.equal(state.finalize.lastError.code, 'candidate_changed');
      const cancelled = await finalizer.cancel(fixture.runId);
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    });
  }
});

test('auto_commit_enabled_retry_completes_and_replays_one_log_entry', async () => {
  const fixture = await setupResultRun('result-auto-commit-retry');
  const manifestPath = path.join(fixture.controlRoot, '.relay', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...manifest, autoCommit: false }, null, 2)}\n`,
    'utf8',
  );
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('auto commit retry result') }],
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  };
  const logBefore = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  const paused = await finalizer.finalize(request);
  assert.equal(paused.status, 'paused', JSON.stringify(paused));
  assert.equal(paused.code, 'auto_commit_disabled', JSON.stringify(paused));
  assert.equal(readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8'), logBefore);

  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...manifest, autoCommit: true }, null, 2)}\n`,
    'utf8',
  );
  const completed = await finalizer.finalize(request);
  assert.equal(completed.ok, true, JSON.stringify(completed));
  const replayed = await finalizer.finalize(request);
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(/result result-auto-commit-retry/g) || []).length, 1);
});

test('session_end_admission_makes_exact_store_writes_reentrant', async () => {
  const root = await initRepository('session-end-reentrant-store');
  let lock = null;
  try {
    const controlRoot = await realpath(root);
    const runId = 'run-session-end-reentrant-store';
    const store = new CollabStore({ controlRoot });
    await ensureBindingLedger(controlRoot);
    await store.initializeRun(runId, {
      run: { runId, controlRoot, planRevision: 0 },
      value: 0,
    });
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);

    const updated = await store.withSessionEndAdmission({
      controlRoot,
      lock,
    }, async () => store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    }));

    assert.equal(updated.value, 1);
    assert.equal((await lock.check()).held, true);
  } finally {
    if (lock?.ok) await lock.release().catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('session_end_admission_fails_closed_when_lock_is_lost_mid_callback', async () => {
  const root = await initRepository('session-end-lost-admission');
  let lock = null;
  try {
    const controlRoot = await realpath(root);
    const runId = 'run-session-end-lost-admission';
    const store = new CollabStore({ controlRoot });
    await ensureBindingLedger(controlRoot);
    await store.initializeRun(runId, {
      run: { runId, controlRoot, planRevision: 0 },
      value: 0,
    });
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);

    const failure = await store.withSessionEndAdmission({
      controlRoot,
      lock,
    }, async () => {
      await unlinkPromise(path.join(controlRoot, '.relay', 'relay.lock'));
      return store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      });
    }).catch((error) => error);

    assert.equal(failure?.code, 'collab_admission_busy', JSON.stringify(failure));
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.value, 0);
  } finally {
    if (lock?.ok) await lock.release().catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('session_end_admission_rejects_caller_authored_lock_handle', async () => {
  const root = await initRepository('session-end-caller-authored-lock');
  try {
    const controlRoot = await realpath(root);
    const runId = 'run-session-end-caller-authored-lock';
    const store = new CollabStore({ controlRoot });
    await ensureBindingLedger(controlRoot);
    await store.initializeRun(runId, {
      run: { runId, controlRoot, planRevision: 0 },
      value: 0,
    });
    const holder = 'session-end:model-a';
    const lockPath = path.join(controlRoot, '.relay', 'relay.lock');
    const fakeCheck = async () => ({ ok: true, held: true, holder });
    const fabricatedData = {
      ok: true,
      token: 'caller-authored-token',
      holder,
      relPath: path.join('.relay', 'relay.lock'),
      file: lockPath,
    };
    const fabricated = {
      ...fabricatedData,
      check: fakeCheck,
    };
    const variants = [
      ['plain', fabricated],
      ['clone', { ...structuredClone(fabricatedData), check: fakeCheck }],
      ['json', { ...JSON.parse(JSON.stringify(fabricatedData)), check: fakeCheck }],
    ];

    for (const [kind, untrusted] of variants) {
      const failure = await store.withSessionEndAdmission({
        controlRoot,
        lock: untrusted,
      }, async () => store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      })).catch((error) => error);

      assert.equal(
        failure?.code,
        'collab_admission_busy',
        `${kind}: ${JSON.stringify(failure)}`,
      );
      const recovered = await store.recover(runId);
      assert.equal(recovered.state.value, 0, kind);
    }
    assert.equal(existsSync(lockPath), false);
  } finally {
    await removeTemporaryRoot(root);
  }
});

test('session_end_admission_rejects_token_identical_inode_replacement', async () => {
  const root = await initRepository('session-end-replaced-inode');
  let lock = null;
  try {
    const controlRoot = await realpath(root);
    const runId = 'run-session-end-replaced-inode';
    const store = new CollabStore({ controlRoot });
    await ensureBindingLedger(controlRoot);
    await store.initializeRun(runId, {
      run: { runId, controlRoot, planRevision: 0 },
      value: 0,
    });
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);
    const lockPath = path.join(controlRoot, '.relay', 'relay.lock');
    const originalBytes = readFileSync(lockPath);
    const original = statSync(lockPath);
    const replacementPath = path.join(controlRoot, '.relay', 'relay.lock.replacement');
    writeFileSync(replacementPath, originalBytes, { mode: 0o600 });
    await unlinkPromise(lockPath);
    renameSync(replacementPath, lockPath);
    const replacement = statSync(lockPath);
    assert.notEqual(
      `${replacement.dev}:${replacement.ino}`,
      `${original.dev}:${original.ino}`,
    );
    assert.equal((await lock.check()).held, false);

    const failure = await store.withSessionEndAdmission({
      controlRoot,
      lock,
    }, async () => store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    })).catch((error) => error);

    assert.equal(failure?.code, 'collab_admission_busy', JSON.stringify(failure));
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.value, 0);
    assert.deepEqual(readFileSync(lockPath), originalBytes);
  } finally {
    if (lock?.ok) await lock.release().catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('session_end_lock_release_preserves_token_identical_inode_replacement', async () => {
  const root = await initRepository('session-end-preserve-replacement');
  let lock = null;
  try {
    const controlRoot = await realpath(root);
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);
    const lockPath = path.join(controlRoot, '.relay', 'relay.lock');
    const replacementBytes = readFileSync(lockPath);
    const original = statSync(lockPath);
    const replacementPath = path.join(controlRoot, '.relay', 'relay.lock.replacement');
    writeFileSync(replacementPath, replacementBytes, { mode: 0o600 });
    await unlinkPromise(lockPath);
    renameSync(replacementPath, lockPath);
    const replacement = statSync(lockPath);
    assert.notEqual(
      `${replacement.dev}:${replacement.ino}`,
      `${original.dev}:${original.ino}`,
    );

    const release = await lock.release();

    assert.equal(release.ok, false, JSON.stringify(release));
    assert.equal(release.released, false, JSON.stringify(release));
    assert.deepEqual(readFileSync(lockPath), replacementBytes);
  } finally {
    await removeTemporaryRoot(root);
  }
});

test('session_end_admission_rejects_low_level_file_lock_mint', async () => {
  const root = await initRepository('session-end-low-level-lock');
  let lock = null;
  try {
    const controlRoot = await realpath(root);
    const runId = 'run-session-end-low-level-lock';
    const store = new CollabStore({ controlRoot });
    await ensureBindingLedger(controlRoot);
    await store.initializeRun(runId, {
      run: { runId, controlRoot, planRevision: 0 },
      value: 0,
    });
    lock = await acquireFileLock(
      controlRoot,
      REPO_LOCK_REL,
      'session-end:model-a',
      { heartbeat: false },
    );
    assert.equal(lock.ok, true, lock.warning);

    const failure = await store.withSessionEndAdmission({
      controlRoot,
      lock,
    }, async () => store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    })).catch((error) => error);

    assert.equal(failure?.code, 'collab_admission_busy', JSON.stringify(failure));
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.value, 0);
  } finally {
    if (lock?.ok) await lock.release().catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('session_end_admission_blocks_competing_writer_between_acceptance_and_publish_evidence', {
  timeout: 30_000,
}, async () => {
  const fixture = await setupResultRun('session-end-competing-writer');
  let releaseCompetitor;
  const competitorGate = new Promise((resolve) => {
    releaseCompetitor = resolve;
  });
  const competitorOutcome = (async () => {
    await competitorGate;
    try {
      const updated = await fixture.store.transact(fixture.runId, {}, (state) => {
        state.run.competingMutation = true;
        return {
          state,
          events: [{ type: 'competing_writer_mutation' }],
        };
      });
      return { ok: true, updated };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  let acceptanceRecorded = false;
  let competitorStarted = false;
  let competitorResult = null;
  let publishObserved = false;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      const originalAcceptance = internal.finalize.onAcceptance;
      const originalPreflight = internal.finalize.preflight;
      const originalPublish = internal.finalize.onPublishEvidence;
      internal.finalize.onAcceptance = async (acceptance) => {
        await originalAcceptance(acceptance);
        acceptanceRecorded = true;
      };
      internal.finalize.preflight = async () => {
        await originalPreflight();
        if (!acceptanceRecorded || competitorStarted) return;
        competitorStarted = true;
        releaseCompetitor();
        competitorResult = await competitorOutcome;
      };
      internal.finalize.onPublishEvidence = async (evidence) => {
        const visible = await fixture.store.recover(fixture.runId);
        assert.equal(acceptanceRecorded, true);
        assert.equal(competitorStarted, true);
        assert.equal(competitorResult?.ok, false, JSON.stringify(competitorResult));
        assert.equal(
          competitorResult?.error?.code,
          'collab_admission_busy',
          JSON.stringify(competitorResult),
        );
        assert.equal(visible.state.run.competingMutation, undefined);
        publishObserved = true;
        await originalPublish(evidence);
      };
      return collabSessionEnd(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('session-end competing writer result') }],
  });
  const result = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(publishObserved, true);
  assert.equal(competitorResult?.ok, false, JSON.stringify(competitorResult));
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.competingMutation, undefined);
  assert.equal(recovered.state.finalize.status, 'completed', JSON.stringify(recovered.state.finalize));
});

test('repo_lock_acquisition_rejects_close_to_mint_replacement', async () => {
  const root = await initRepository('session-end-close-to-mint');
  const controlRoot = await realpath(root);
  const lockPath = path.join(controlRoot, REPO_LOCK_REL);
  const signalPath = path.join(controlRoot, '.relay', 'close-to-mint.signal');
  const goPath = path.join(controlRoot, '.relay', 'close-to-mint.go');
  const utilUrl = new URL('../src/util.mjs', import.meta.url).href;
  const childSource = `
    const { acquireRepoLock } = await import(${JSON.stringify(utilUrl)});
    try {
      const lock = await acquireRepoLock(
        ${JSON.stringify(controlRoot)},
        'session-end:model-a',
        { waitMs: 0 },
      );
      process.stdout.write(JSON.stringify({ ok: true, token: lock.token }));
    } catch (error) {
      process.stdout.write(JSON.stringify({
        ok: false,
        code: error?.code || null,
        message: error?.message || String(error),
      }));
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RELAY_TEST_HOOKS: '1',
      RELAY_TEST_LOCK_MINT_SIGNAL: signalPath,
      RELAY_TEST_LOCK_MINT_GO: goPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    await waitFor(() => existsSync(signalPath), { timeoutMs: 3_000 });
    const originalBytes = readFileSync(lockPath);
    const original = statSync(lockPath);
    const replacementPath = path.join(controlRoot, '.relay', 'close-to-mint.replacement');
    writeFileSync(replacementPath, originalBytes, { mode: 0o600 });
    await unlinkPromise(lockPath);
    renameSync(replacementPath, lockPath);
    const replacement = statSync(lockPath);
    assert.notEqual(
      `${replacement.dev}:${replacement.ino}`,
      `${original.dev}:${original.ino}`,
    );

    writeFileSync(goPath, 'go\n');
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(stderr, '');
    const result = JSON.parse(stdout);
    assert.equal(result.ok, false, `${JSON.stringify(result)} exit=${code}`);
    assert.match(result.message, /身份|inode|identity/i);
    assert.deepEqual(readFileSync(lockPath), originalBytes);
  } finally {
    if (child.exitCode == null) child.kill('SIGKILL');
    await removeTemporaryRoot(root);
  }
});

test('repo_lock_tokenless_same_holder_adoption_rejects_publication_replacement', async () => {
  const root = await initRepository('repo-tokenless-adoption-replacement');
  const controlRoot = await realpath(root);
  const lockPath = path.join(controlRoot, REPO_LOCK_REL);
  const signalPath = path.join(controlRoot, '.relay', 'adopt.signal');
  const goPath = path.join(controlRoot, '.relay', 'adopt.go');
  const holder = 'legacy-adopter';
  writeFileSync(
    lockPath,
    `${holder}\n${new Date().toISOString()}\n`,
    { mode: 0o600 },
  );
  const utilUrl = new URL('../src/util.mjs', import.meta.url).href;
  const childSource = `
    const { acquireFileLock } = await import(${JSON.stringify(utilUrl)});
    const holder = ${JSON.stringify(holder)};
    try {
      const lock = await acquireFileLock(
        ${JSON.stringify(controlRoot)},
        '.relay/relay.lock',
        holder,
        {
          sameHolder: (current) => current === holder,
          heartbeat: false,
        },
      );
      const verdict = await lock.check();
      const release = await lock.release();
      process.stdout.write(JSON.stringify({
        ok: true,
        held: verdict.held,
        token: lock.token,
        release,
      }));
    } catch (error) {
      process.stdout.write(JSON.stringify({
        ok: false,
        code: error?.code || null,
        message: error?.message || String(error),
      }));
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    env: {
      ...process.env,
      RELAY_TEST_HOOKS: '1',
      RELAY_TEST_LOCK_ADOPT_SIGNAL: signalPath,
      RELAY_TEST_LOCK_ADOPT_GO: goPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    await waitFor(() => existsSync(signalPath), { timeoutMs: 3_000 });
    const publishedBytes = readFileSync(lockPath);
    const publishedLock = JSON.parse(publishedBytes.toString('utf8'));
    assert.equal(publishedLock.holder, holder);
    assert.equal(typeof publishedLock.token, 'string');
    assert.notEqual(publishedLock.token, '');
    const published = statSync(lockPath);
    const replacementPath = path.join(controlRoot, '.relay', 'adopt.replacement');
    writeFileSync(replacementPath, publishedBytes, { mode: 0o600 });
    await unlinkPromise(lockPath);
    renameSync(replacementPath, lockPath);
    const replacement = statSync(lockPath);
    assert.notEqual(
      `${replacement.dev}:${replacement.ino}`,
      `${published.dev}:${published.ino}`,
    );

    writeFileSync(goPath, 'go\n');
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(stderr, '');
    const result = JSON.parse(stdout);
    assert.equal(result.ok, false, `${JSON.stringify(result)} exit=${code}`);
    assert.match(result.message, /身份|变化|inode|identity/i);
    assert.equal(existsSync(lockPath), true);
    assert.deepEqual(readFileSync(lockPath), publishedBytes);
    const preserved = statSync(lockPath);
    assert.equal(
      `${preserved.dev}:${preserved.ino}`,
      `${replacement.dev}:${replacement.ino}`,
    );
  } finally {
    if (child.exitCode == null) child.kill('SIGKILL');
    await removeTemporaryRoot(root);
  }
});

test('repo_release_file_lock_token_only_aliases_preserve_replacements', async () => {
  const root = await initRepository('repo-release-token-only');
  try {
    const controlRoot = await realpath(root);
    const lockPath = path.join(controlRoot, REPO_LOCK_REL);
    const spellings = [
      ['relative', REPO_LOCK_REL],
      ['absolute', lockPath],
      ['dot-prefixed', `./${REPO_LOCK_REL}`],
      ['normalized', `x/../${REPO_LOCK_REL}`],
    ];

    for (const [kind, spelling] of spellings) {
      const lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
      assert.equal(lock.ok, true, lock.warning);
      try {
        const replacementBytes = readFileSync(lockPath);
        const original = statSync(lockPath);
        const replacementPath = path.join(controlRoot, '.relay', `release-${kind}.replacement`);
        writeFileSync(replacementPath, replacementBytes, { mode: 0o600 });
        await unlinkPromise(lockPath);
        renameSync(replacementPath, lockPath);
        const replacement = statSync(lockPath);
        assert.notEqual(
          `${replacement.dev}:${replacement.ino}`,
          `${original.dev}:${original.ino}`,
        );

        const release = await releaseFileLock(controlRoot, spelling, lock.token);

        assert.equal(release.ok, false, `${kind}: ${JSON.stringify(release)}`);
        assert.equal(release.released, false, `${kind}: ${JSON.stringify(release)}`);
        assert.equal(existsSync(lockPath), true, kind);
        assert.deepEqual(readFileSync(lockPath), replacementBytes, kind);
        const preserved = statSync(lockPath);
        assert.equal(
          `${preserved.dev}:${preserved.ino}`,
          `${replacement.dev}:${replacement.ino}`,
          kind,
        );
      } finally {
        lock.stopHeartbeat();
        await unlinkPromise(lockPath).catch(() => {});
      }
    }
  } finally {
    await removeTemporaryRoot(root);
  }
});

const replaceRepoLockForAliasWitness = async (controlRoot, tag) => {
  const lockPath = path.join(controlRoot, REPO_LOCK_REL);
  const replacementBytes = readFileSync(lockPath);
  const original = statSync(lockPath);
  const replacementPath = path.join(controlRoot, '.relay', `alias-${tag}.replacement`);
  writeFileSync(replacementPath, replacementBytes, { mode: 0o600 });
  await unlinkPromise(lockPath);
  renameSync(replacementPath, lockPath);
  const replacement = statSync(lockPath);
  assert.notEqual(
    `${replacement.dev}:${replacement.ino}`,
    `${original.dev}:${original.ino}`,
    `${tag}: replacement must use a fresh inode`,
  );
  return { lockPath, replacementBytes, replacement };
};

const assertRepoLockReplacementPreserved = ({
  release,
  lockPath,
  replacementBytes,
  replacement,
  label,
}) => {
  assert.equal(release.ok, false, `${label}: ${JSON.stringify(release)}`);
  assert.equal(release.released, false, `${label}: ${JSON.stringify(release)}`);
  assert.equal(existsSync(lockPath), true, `${label}: lock path missing`);
  assert.deepEqual(readFileSync(lockPath), replacementBytes, `${label}: bytes changed`);
  const preserved = statSync(lockPath);
  assert.equal(
    `${preserved.dev}:${preserved.ino}`,
    `${replacement.dev}:${replacement.ino}`,
    `${label}: inode changed`,
  );
};

const createDirectoryAlias = (target, alias) => {
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
};

const isAliasUnavailableError = (error) =>
  ['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EXDEV'].includes(error?.code);

test('repo_release_file_lock_symlink_parent_preserves_replacement', async (t) => {
  const root = await initRepository('repo-release-symlink-parent');
  const controlRoot = await realpath(root);
  const aliasParent = path.join(controlRoot, 'relay-alias');
  try {
    try {
      createDirectoryAlias(path.join(controlRoot, '.relay'), aliasParent);
    } catch (error) {
      if (isAliasUnavailableError(error)) {
        t.skip(`本机无法创建符号链接父目录 (${error.code})`);
        return;
      }
      throw error;
    }
    const lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);
    try {
      const { lockPath, replacementBytes, replacement } =
        await replaceRepoLockForAliasWitness(controlRoot, 'symlink-parent');
      const release = await releaseFileLock(controlRoot, 'relay-alias/relay.lock', lock.token);
      assertRepoLockReplacementPreserved({
        release,
        lockPath,
        replacementBytes,
        replacement,
        label: 'symlink-parent',
      });
    } finally {
      lock.stopHeartbeat();
      await unlinkPromise(path.join(controlRoot, REPO_LOCK_REL)).catch(() => {});
    }
  } finally {
    await unlinkPromise(aliasParent).catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('repo_release_file_lock_symlink_root_preserves_replacement', async (t) => {
  const root = await initRepository('repo-release-symlink-root');
  const controlRoot = await realpath(root);
  const linkParent = tempRoot('repo-release-symlink-root-holder');
  const rootAlias = path.join(linkParent, 'repo-link');
  try {
    try {
      createDirectoryAlias(controlRoot, rootAlias);
    } catch (error) {
      if (isAliasUnavailableError(error)) {
        t.skip(`本机无法创建符号链接仓库根 (${error.code})`);
        return;
      }
      throw error;
    }
    const cases = [
      ['symlink-root-absolute', controlRoot, path.join(rootAlias, REPO_LOCK_REL)],
      ['symlink-root-param', rootAlias, path.join(controlRoot, REPO_LOCK_REL)],
    ];
    for (const [label, releaseRoot, relPath] of cases) {
      const lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
      assert.equal(lock.ok, true, lock.warning);
      try {
        const { lockPath, replacementBytes, replacement } =
          await replaceRepoLockForAliasWitness(controlRoot, label);
        const release = await releaseFileLock(releaseRoot, relPath, lock.token);
        assertRepoLockReplacementPreserved({
          release,
          lockPath,
          replacementBytes,
          replacement,
          label,
        });
      } finally {
        lock.stopHeartbeat();
        await unlinkPromise(path.join(controlRoot, REPO_LOCK_REL)).catch(() => {});
      }
    }
  } finally {
    await unlinkPromise(rootAlias).catch(() => {});
    await removeTemporaryRoot(linkParent);
    await removeTemporaryRoot(root);
  }
});

test('repo_release_file_lock_case_variant_preserves_replacement', async (t) => {
  const root = await initRepository('repo-release-case-variant');
  const controlRoot = await realpath(root);
  let lock = null;
  try {
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);
    if (!existsSync(path.join(controlRoot, '.RELAY', 'RELAY.LOCK'))) {
      t.skip('宿主文件系统区分大小写,无法构造大小写折叠别名');
      return;
    }
    const { lockPath, replacementBytes, replacement } =
      await replaceRepoLockForAliasWitness(controlRoot, 'case-variant');
    const release = await releaseFileLock(controlRoot, '.RELAY/RELAY.LOCK', lock.token);
    assertRepoLockReplacementPreserved({
      release,
      lockPath,
      replacementBytes,
      replacement,
      label: 'case-variant',
    });
  } finally {
    lock?.stopHeartbeat?.();
    await unlinkPromise(path.join(controlRoot, REPO_LOCK_REL)).catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('repo_release_file_lock_hardlink_identity_alias_preserves_lock', async (t) => {
  const root = await initRepository('repo-release-hardlink-alias');
  const controlRoot = await realpath(root);
  const lockPath = path.join(controlRoot, REPO_LOCK_REL);
  const aliasRel = path.join('.relay', 'relay.lock.hardlink');
  const aliasPath = path.join(controlRoot, aliasRel);
  let lock = null;
  try {
    lock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(lock.ok, true, lock.warning);
    const { replacementBytes, replacement } =
      await replaceRepoLockForAliasWitness(controlRoot, 'hardlink-alias');
    try {
      linkSync(lockPath, aliasPath);
    } catch (error) {
      if (isAliasUnavailableError(error)) {
        t.skip(`本机无法创建硬链接物理别名 (${error.code})`);
        return;
      }
      throw error;
    }
    const aliasBefore = statSync(aliasPath);
    assert.equal(
      `${aliasBefore.dev}:${aliasBefore.ino}`,
      `${replacement.dev}:${replacement.ino}`,
    );
    const release = await releaseFileLock(controlRoot, aliasRel, lock.token);
    assertRepoLockReplacementPreserved({
      release,
      lockPath,
      replacementBytes,
      replacement,
      label: 'hardlink-alias',
    });
    assert.equal(existsSync(aliasPath), true, 'hardlink-alias: alias removed');
    assert.deepEqual(readFileSync(aliasPath), replacementBytes, 'hardlink-alias: alias bytes changed');
  } finally {
    lock?.stopHeartbeat?.();
    await unlinkPromise(aliasPath).catch(() => {});
    await unlinkPromise(lockPath).catch(() => {});
    await removeTemporaryRoot(root);
  }
});

test('claim_lock_token_only_release_remains_available_beside_repo_lock', async () => {
  const root = await initRepository('claim-release-beside-repo-lock');
  const controlRoot = await realpath(root);
  const repoLockPath = path.join(controlRoot, REPO_LOCK_REL);
  const claimRel = path.join('.relay', 'claims', 'T088.lock');
  const claimPath = path.join(controlRoot, claimRel);
  let repoLock = null;
  try {
    repoLock = await acquireRepoLock(controlRoot, 'session-end:model-a');
    assert.equal(repoLock.ok, true, repoLock.warning);
    const repoStat = statSync(repoLockPath);
    const claimLock = await acquireFileLock(controlRoot, claimRel, 'model-a', { heartbeat: false });
    assert.equal(claimLock.ok, true, claimLock.warning);
    const claimBytes = readFileSync(claimPath);
    const claimReplacement = `${claimPath}.replacement`;
    writeFileSync(claimReplacement, claimBytes, { mode: 0o600 });
    await unlinkPromise(claimPath);
    renameSync(claimReplacement, claimPath);
    const replacedClaim = statSync(claimPath);
    const release = await releaseFileLock(controlRoot, claimRel, claimLock.token, '任务 T088 认领锁');
    assert.equal(release.ok, true, JSON.stringify(release));
    assert.equal(release.released, true, JSON.stringify(release));
    assert.equal(existsSync(claimPath), false, 'claim lock should be removed by token-only release');
    const repoPreserved = statSync(repoLockPath);
    assert.equal(
      `${repoPreserved.dev}:${repoPreserved.ino}`,
      `${repoStat.dev}:${repoStat.ino}`,
      'repo lock inode must remain untouched',
    );
    assert.notEqual(
      `${repoStat.dev}:${repoStat.ino}`,
      `${replacedClaim.dev}:${replacedClaim.ino}`,
    );
  } finally {
    repoLock?.stopHeartbeat?.();
    if (repoLock?.ok) await repoLock.release().catch(() => {});
    await unlinkPromise(claimPath).catch(() => {});
    await removeTemporaryRoot(root);
  }
});
